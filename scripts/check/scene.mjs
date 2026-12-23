#!/usr/bin/env node
// Open a scene over CDP in a running test app without starting or stopping it.
// Usage: node scripts/check/scene.mjs <scene|list> --port <port> [--out <directory>] [--lang ko|en] [--size 1280x800]
//        [--reload] [--step-timeout 10] [--total-timeout 60] [--seed-timeout 300] [--host 127.0.0.1]
// Last line: RESULT ok <scene> <elapsed ms> <capture path> or RESULT fail <scene> <stage> <reason>. Exit 0/1. See scenes.mjs.
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SCENES } from './scenes.mjs';

class StageError extends Error {
  constructor(stage, message) { super(message); this.stage = stage; }
}

function parseArgs(argv) {
  const opts = { host: '127.0.0.1', stepTimeout: 10, totalTimeout: 60, seedTimeout: 300 };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { rest.push(arg); continue; }
    const key = arg.slice(2);
    if (key === 'reload') { opts.reload = true; continue; }
    const value = argv[i + 1];
    if (value === undefined) throw new StageError('args', `--${key} 값이 없다`);
    i += 1;
    if (key === 'port') opts.port = Number(value);
    else if (key === 'out') opts.out = value;
    else if (key === 'lang') opts.lang = value;
    else if (key === 'size') opts.size = value;
    else if (key === 'host') opts.host = value;
    else if (key === 'step-timeout') opts.stepTimeout = Number(value);
    else if (key === 'total-timeout') opts.totalTimeout = Number(value);
    else if (key === 'seed-timeout') opts.seedTimeout = Number(value);
    else throw new StageError('args', `모르는 옵션 --${key}`);
  }
  opts.scene = rest[0];
  return opts;
}

const clean = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** One CDP connection with per-call timeouts. */
class Cdp {
  constructor(socket) {
    this.socket = socket; this.nextId = 0; this.pending = new Map(); this.listeners = [];
    socket.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id); clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`)); else entry.resolve(message.result ?? {});
      } else for (const listener of this.listeners) listener(message);
    });
    socket.addEventListener('close', () => this.rejectAll('소켓이 닫혔다'));
    socket.addEventListener('error', () => this.rejectAll('소켓 오류'));
  }
  rejectAll(reason) {
    for (const [id, entry] of this.pending) { this.pending.delete(id); clearTimeout(entry.timer); entry.reject(new Error(`${entry.method}: ${reason}`)); }
  }
  on(listener) { this.listeners.push(listener); }
  send(method, params = {}, timeoutMs = 10000) {
    return new Promise((resolveCall, rejectCall) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); rejectCall(new Error(`${method}: ${Math.round(timeoutMs / 1000)}초 안에 답이 없다`)); }, timeoutMs);
      this.pending.set(id, { method, resolve: resolveCall, reject: rejectCall, timer });
      try { this.socket.send(JSON.stringify({ id, method, params })); } catch (reason) { this.pending.delete(id); clearTimeout(timer); rejectCall(reason); }
    });
  }
  close() { try { this.socket.close(); } catch { /* Already closed. */ } }
}

async function connect(opts, stepMs) {
  const base = `http://${opts.host}:${opts.port}`;
  const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(stepMs) });
  const list = await response.json();
  const page = list.find(item => item.type === 'page' && String(item.url).includes('renderer/index.html'));
  if (!page) throw new Error(`화면 페이지(renderer/index.html)가 CDP 목록에 없다(${list.length}개 대상)`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    // Close the socket and remove listeners on timeout or error so a late connection cannot keep the process alive.
    const onOpen = () => { clearTimeout(timer); cleanup(); done(); };
    const onError = () => giveUp('웹소켓 연결 실패');
    const cleanup = () => { socket.removeEventListener('open', onOpen); socket.removeEventListener('error', onError); };
    const giveUp = reason => { clearTimeout(timer); cleanup(); try { socket.close(); } catch { /* Already closed. */ } fail(new Error(reason)); };
    const timer = setTimeout(() => giveUp('웹소켓 연결 제한 시간'), stepMs);
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
  });
  return { cdp: new Cdp(socket), targetId: page.id };
}

// Trim large responses such as Snapshot in the renderer before sending them over CDP.
const SLIM = `(v => v && typeof v === 'object' ? ({
  finished: v.firstRun?.finished || v.firstRun?.later, ready: v.firstRun?.ready, workspace: v.workspace?.path ?? null, suggested: v.workspace?.suggestedPath ?? null, sessionId: v.session?.id ?? null,
  sessions: Array.isArray(v.sessions) ? v.sessions.map(s => ({ id: s.id, title: s.title, parentId: s.parentId })) : undefined,
  engines: v.engines ? Object.fromEntries(Object.entries(v.engines).map(([k, e]) => [k, { available: e.available, model: e.defaultModel || (e.models && e.models[0] && e.models[0].id) || '' }])) : undefined,
}) : null)`;

async function main() {
  const startedAt = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.scene) throw new StageError('args', '장면 이름이 없다(list 로 목록을 본다)');
  if (opts.scene === 'list') {
    for (const [name, scene] of Object.entries(SCENES)) console.log(`${name}\t${scene.desc}`);
    console.log(`RESULT ok list ${Date.now() - startedAt} -`);
    return 0;
  }
  const scene = SCENES[opts.scene];
  if (!scene) throw new StageError('args', `모르는 장면 ${opts.scene}`);
  if (!Number.isInteger(opts.port) || opts.port <= 0) throw new StageError('args', '--port <포트> 가 필요하다');
  if (opts.lang && opts.lang !== 'ko' && opts.lang !== 'en') throw new StageError('args', '--lang 은 ko 또는 en');
  const size = opts.size ? /^(\d{3,5})x(\d{3,5})$/.exec(opts.size) : null;
  if (opts.size && !size) throw new StageError('args', '--size 는 1280x800 꼴');
  const stepMs = Math.max(1, opts.stepTimeout) * 1000;

  let stage = 'connect';
  let cdp = null;
  let deadline = startedAt + Math.max(1, opts.totalTimeout) * 1000;
  const errors = [];
  let hardTimer = null;
  const printConsole = () => console.log(`CONSOLE errors=${errors.length}${errors.length ? ` first=${errors.slice(0, 3).map(clean).join(' | ')}` : ''}`);
  const armHard = () => {
    if (hardTimer) clearTimeout(hardTimer);
    hardTimer = setTimeout(() => {
      printConsole();
      process.stdout.write(`RESULT fail ${opts.scene} ${stage} 전체 제한 시간(${Math.round((deadline - startedAt) / 1000)}초) 초과\n`, () => process.exit(1));
      cdp?.close();
    }, Math.max(1, deadline - Date.now()));
  };
  armHard();
  // Extend the overall timeout once, only when seeding new data.
  const extendDeadline = () => { deadline = Date.now() + Math.max(1, opts.seedTimeout) * 1000; armHard(); };

  try {
    const connection = await connect(opts, stepMs);
    cdp = connection.cdp;
    cdp.on(message => {
      if (message.method === 'Runtime.exceptionThrown') errors.push(`exception: ${message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || '?'}`);
      else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(`console.error: ${(message.params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' ')}`);
      else if (message.method === 'Log.entryAdded' && message.params.entry?.level === 'error') errors.push(`log: ${message.params.entry.text}`);
    });

    const evaluate = async (expression, ms = stepMs) => {
      const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, ms);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] || result.exceptionDetails.text || '평가 오류');
      return result.result?.value;
    };
    /** Wait for a truthy condition until timeout. Retry evaluation errors during renderer reloads. */
    const waitExpr = async (expression, label, ms = stepMs) => {
      const end = Date.now() + ms;
      let last = '';
      while (Date.now() < end) {
        try { if (await evaluate(`Boolean(${expression})`, Math.min(3000, Math.max(500, end - Date.now())))) return; } catch (reason) { last = reason.message; }
        await sleep(100);
      }
      throw new Error(`${label} 기다림 ${Math.round(ms / 1000)}초 초과${last ? `(마지막 오류: ${clean(last)})` : ''}`);
    };
    const visible = selector => `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return e && e.getClientRects().length > 0; })()`;
    const ctx = {
      vars: {},
      evaluate,
      waitExpr,
      waitFor: (selector, ms) => waitExpr(visible(selector), `선택자 ${selector}`, ms),
      async click(selector) {
        await this.waitFor(selector);
        const ok = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) return false; e.click(); return true; })()`);
        if (!ok) throw new Error(`누를 수 없다: ${selector}`);
      },
      async request(request) {
        return evaluate(`window.lair.request(${JSON.stringify(request)}).then(${SLIM})`);
      },
      snapshot() { return this.request({ kind: 'snapshot' }); },
      /** Create missing sessions by title and return a title-to-ID map. Pass [{title, parent?: parent title}] with parents first. */
      async ensureSessions(items) {
        const snapshot = await this.snapshot();
        const byTitle = new Map(snapshot.sessions.map(item => [item.title, item.id]));
        const known = new Set(snapshot.sessions.map(item => item.id));
        const missing = items.filter(item => !byTitle.has(item.title));
        if (missing.length) {
          extendDeadline();
          // Seed sessions send no engine requests. Use always-enabled Claude because disabled engines reject creation.
          const engine = 'claude';
          const model = snapshot.engines?.[engine]?.model || '';
          for (const item of missing) {
            const parentId = item.parent ? byTitle.get(item.parent) : undefined;
            if (item.parent && !parentId) throw new Error(`부모 ${item.parent} 가 없다`);
            const created = await this.request({ kind: 'create-session', projectPath: this.workspace, engine, model, place: 'here', ...(parentId ? { parentSessionId: parentId } : {}) });
            let id = created.sessionId;
            if (!id || known.has(id)) id = (created.sessions || []).find(entry => !known.has(entry.id))?.id;
            if (!id) throw new Error(`대화 만들기 응답에 새 번호가 없다(${item.title})`);
            known.add(id);
            await this.request({ kind: 'rename-session', sessionId: id, title: item.title });
            byTitle.set(item.title, id);
          }
        }
        return Object.fromEntries(items.map(item => [item.title, byTitle.get(item.title)]));
      },
    };

    stage = 'attach';
    if (opts.reload) {
      // Clear and bypass the cache after replacing the renderer bundle because location.reload() can reuse stale app.js.
      await cdp.send('Network.enable', {}, stepMs);
      await cdp.send('Network.clearBrowserCache', {}, stepMs);
      await cdp.send('Page.reload', { ignoreCache: true }, stepMs);
      await sleep(500);
    }
    await waitExpr("typeof window.lair?.request === 'function' && document.readyState !== 'loading'", '화면 준비');
    await cdp.send('Runtime.enable', {}, stepMs);
    await cdp.send('Log.enable', {}, stepMs);

    stage = 'prepare';
    let snapshot = await ctx.snapshot();
    if (!snapshot?.finished) {
      // Before first run, workspace.path is empty and only suggestedPath (--work-root) is available.
      const root = snapshot.workspace ?? snapshot.suggested;
      if (!root) throw new Error('작업 루트(snapshot.workspace.path·suggestedPath)가 없다');
      await ctx.request({ kind: 'first-run', action: 'route', route: 'local' });
      await ctx.request({ kind: 'first-run', action: 'trust', path: root });
      // Omit blanket consent. Only a person may grant it because it persists per OS user.
      await ctx.request({ kind: 'set-new-chat-approval', approval: 'full' });
      // Finishing setup requires an engine login. Choose Later because scenes send no engine requests.
      try { await ctx.request({ kind: 'first-run', action: 'go', step: 2, engine: 'claude' }); await ctx.request({ kind: 'first-run', action: 'finish' }); } catch { await ctx.request({ kind: 'first-run', action: 'skip', later: true }); }
      snapshot = await ctx.snapshot();
      if (!snapshot?.finished) throw new Error('첫 실행을 끝냈지만 firstRun.finished·later 가 거짓이다');
    }
    ctx.workspace = snapshot.workspace;
    if (!ctx.workspace) throw new Error('작업 루트가 없다');

    stage = 'lang';
    if (opts.lang) {
      const current = await evaluate('window.lair.uiLanguage');
      if (current !== opts.lang) {
        await evaluate(`window.lair.setUiLanguage(${JSON.stringify(opts.lang)}).then(r => ({ applied: r && r.applied }))`);
        // The main process reloads the renderer after the reply. Wait for preload to expose the new language.
        await waitExpr(`window.lair && window.lair.uiLanguage === ${JSON.stringify(opts.lang)} && document.readyState === 'complete' && document.getElementById('app')`, `화면 언어 ${opts.lang} 적용(다시 불러오기)`);
        await waitExpr("typeof window.lair.request === 'function'", '화면 다시 준비');
      }
    }
    const lang = await evaluate('window.lair.uiLanguage');

    stage = 'size';
    if (size) {
      const width = Number(size[1]); const height = Number(size[2]);
      try {
        const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: connection.targetId }, stepMs);
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, stepMs);
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width, height } }, stepMs);
        await sleep(300);
      } catch { /* Fall back to Emulation below if the actual window cannot be resized. */ }
      const inner = await evaluate('({ w: window.innerWidth, h: window.innerHeight })');
      if (inner.w !== width || inner.h !== height) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, stepMs);
        await sleep(300);
      }
    }

    // Count console errors only during the scene.
    errors.length = 0;

    stage = 'reset';
    await evaluate(`(() => { const panel = document.getElementById('settings-panel'); if (panel && !panel.classList.contains('hidden')) document.getElementById('settings-panel-close')?.click(); return true; })()`);

    stage = 'seed';
    if (scene.seed) await scene.seed(ctx);

    for (const step of scene.steps) {
      stage = `scene:${step.name}`;
      if (step.request) await ctx.request(typeof step.request === 'function' ? step.request(ctx) : step.request);
      if (step.click) await ctx.click(step.click);
      if (step.wait) await ctx.waitFor(typeof step.wait === 'function' ? step.wait(ctx) : step.wait);
      if (step.waitExpr) await waitExpr(typeof step.waitExpr === 'function' ? step.waitExpr(ctx) : step.waitExpr, step.name);
      if (step.run) await step.run(ctx);
    }

    stage = 'capture';
    let clip;
    const clipSelector = typeof scene.clip === 'function' ? scene.clip(ctx) : scene.clip;
    if (clipSelector) {
      const box = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(clipSelector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; })()`);
      if (!box || box.width < 1 || box.height < 1) throw new Error(`캡처 영역 ${clipSelector} 가 보이지 않는다`);
      clip = { ...box, scale: 1 };
    }
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) }, stepMs);
    const outDir = resolve(opts.out || join(tmpdir(), 'lair-scene'));
    await mkdir(outDir, { recursive: true });
    const file = join(outDir, `${opts.scene}-${lang}.png`);
    await writeFile(file, Buffer.from(shot.data, 'base64'));

    printConsole();
    console.log(`RESULT ok ${opts.scene} ${Date.now() - startedAt} ${file}`);
    return 0;
  } catch (reason) {
    printConsole();
    console.log(`RESULT fail ${opts.scene} ${reason instanceof StageError ? reason.stage : stage} ${clean(reason?.message || reason)}`);
    return 1;
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
    cdp?.close();
  }
}

main().then(code => { process.exitCode = code; }, reason => {
  const scene = process.argv[2] || '-';
  console.log(`RESULT fail ${scene} ${reason instanceof StageError ? reason.stage : 'args'} ${clean(reason?.message || reason)}`);
  process.exitCode = 1;
});
