// Check core flows in the running app.
// Launch Electron with fresh temporary data and observe via CDP only. Check startup and queries, a short live request and save, then persistence after restart.
// Run npm run test:app-flow -- --port 19495 (optional flags --engine claude --model haiku --keep --out results.json).
// --app <Lair.app, or the Linux executable or AppImage> checks a packaged app instead of the built repository.
// Use the local engine login and one real model request. Observe externally without modifying src.
// Exit codes are 0 for success (including inconclusive checks), 1 for failures, 2 for script errors and 3 for skipping flow 2 without failures.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RESERVED_PORTS = [47881, 47882, 47885];
const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'unknown']);
const KEY_NEEDS = 'wireEngine.provider.needsKey';
const KEY_WAIT = 'wireEngine.provider.keyWaitRestart';
const ACCOUNT_NAME = 'lair-app-flow';

// Project sessions, the last turn, engine states and provider accounts in the renderer to reduce response size.
const VIEW = `s => {
  s = s || {};
  const turns = (s.session && s.session.turns) || [];
  const last = turns[turns.length - 1];
  return {
    dataDir: s.about ? s.about.dataDir : null,
    sessionIds: (s.sessions || []).map(x => x.id),
    sessionId: s.session ? s.session.id : null,
    engines: Object.fromEntries(Object.entries(s.engines || {}).map(([id, e]) => [id, {
      state: e.state,
      detailKey: e.detailI18n ? e.detailI18n.key : null,
      models: (e.models || []).map(m => m.id),
      accounts: (e.accounts || []).map(a => ({ id: a.id, name: a.name, state: a.state, detailKey: a.detailI18n ? a.detailI18n.key : null })),
    }])),
    turnCount: turns.length,
    turn: last ? {
      id: last.id, status: last.status,
      completedAt: last.completedAt === undefined ? null : last.completedAt,
      persistenceError: last.persistenceError === undefined ? null : last.persistenceError,
      reply: last.reply, usage: last.usage === undefined ? null : last.usage,
      appActions: (last.appActions || []).map(r => ({ action: r.action, ok: r.ok })),
      activity: (last.activity || []).filter(a => a.kind === 'tool').map(a => ({ status: a.status, title: a.title })),
    } : null,
  };
}`;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { port: 19495, engine: 'claude', model: null, keep: false, out: null, app: null };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--keep') { opts.keep = true; continue; }
    const eq = raw.indexOf('=');
    const name = eq > 0 ? raw.slice(0, eq) : raw;
    if (!['--port', '--engine', '--model', '--out', '--app'].includes(name)) throw new UsageError(`알 수 없는 인자: ${raw}`);
    const value = eq > 0 ? raw.slice(eq + 1) : argv[++i];
    if (!value) throw new UsageError(`${name} 값이 없어`);
    if (name === '--port') {
      if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) throw new UsageError(`포트가 올바르지 않아: ${value}`);
      opts.port = Number(value);
      if (RESERVED_PORTS.includes(opts.port)) throw new UsageError(`쓰지 않는 포트야: ${opts.port}`);
    } else if (name === '--engine') opts.engine = value;
    else if (name === '--model') opts.model = value;
    else if (name === '--app') opts.app = path.resolve(value);
    else opts.out = path.resolve(value);
  }
  return opts;
}

let opts;
try { opts = parseArgs(process.argv.slice(2)); } catch (error) {
  console.error(error instanceof UsageError ? error.message : String(error));
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outPath = opts.out ?? path.join(os.tmpdir(), `lair-app-flow-${stamp}.json`);
const logPath = `${outPath.replace(/\.json$/i, '')}.log`;
// Create temporary paths inside the main try block so even earlier exceptions trigger cleanup.
let root = null;
let data = null;
let work = null;
let project = null;
let electronPath = null;
let appEntry = null;
let appArgs = null;
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;

const items = [];
const handles = [];
const ctx = { flow2Skipped: false, scriptError: false };
let current = null;

function note(flow, name, ok, detail = '') {
  items.push({ flow, name, ok, detail: String(detail) });
  try { fs.writeFileSync(outPath, JSON.stringify(items, null, 2)); } catch { /* Only the final summary remains if writing fails. */ }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Bound the wait and clear the timer on completion. */
async function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), ms); });
  try { return await Promise.race([promise.then(() => ({ timedOut: false })), limit]); } finally { clearTimeout(timer); }
}

/** Poll fn until it returns {done, value}. */
async function pollUntil(fn, timeoutMs, intervalMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const step = await fn();
    if (step.done) return { done: true, value: step.value };
    if (Date.now() >= end) return { done: false, value: step.value };
    await sleep(intervalMs);
  }
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

const message = error => (error instanceof Error ? error.message : String(error)).slice(0, 400);

/** Run one check. fn returns {ok, detail}. Record exceptions as failures. */
async function check(flow, name, fn) {
  try {
    const result = await fn();
    note(flow, name, result.ok, result.detail ?? '');
    return result;
  } catch (error) {
    note(flow, name, false, `예외: ${message(error)}`);
    return { ok: false, detail: message(error) };
  }
}

function launch(args) {
  if (interrupted || cleanupPromise) throw new Error('중단·정리 중이라 새 프로세스를 띄우지 않음');
  const logFd = fs.openSync(logPath, 'a');
  let child;
  try { child = spawn(electronPath, args, { shell: false, stdio: ['ignore', logFd, logFd], env: childEnv, windowsHide: true }); } finally { fs.closeSync(logFd); }
  const handle = { child, exited: false, code: null, spawnError: null };
  handle.exit = new Promise(resolve => {
    child.once('error', error => { handle.spawnError = error; if (!handle.exited) { handle.exited = true; resolve(); } });
    child.once('exit', code => { handle.exited = true; handle.code = code; resolve(); });
  });
  handles.push(handle);
  return handle;
}

/** Allow 60 seconds each for --lair-quit to exit with code 0 and the original child to exit. */
async function quitApp(flow, label) {
  const app = current;
  const quit = launch([...appEntry, `--data-dir=${data}`, `--work-root=${work}`, '--lair-quit', '--use-mock-keychain', '--password-store=basic']);
  const [quitWait, appWait] = await Promise.all([withTimeout(quit.exit, 60000), withTimeout(app.exit, 60000)]);
  if (quitWait.timedOut && !quit.exited) { try { quit.child.kill(); } catch { /* Already exited. */ } }
  note(flow, `${label} 종료 요청 코드`, !quitWait.timedOut && quit.code === 0, quitWait.timedOut ? '60초 안에 안 끝남' : `code=${quit.code}`);
  note(flow, `${label} 앱 프로세스 종료`, !appWait.timedOut && app.exited, appWait.timedOut ? '60초 안에 안 끝남' : `code=${app.code}`);
  return quit.code === 0 && app.exited;
}

async function findMainWindow(app) {
  const end = Date.now() + 60000;
  for (;;) {
    if (app.exited) throw new Error(`앱이 먼저 끝남(code=${app.code}${app.spawnError ? `, ${message(app.spawnError)}` : ''})`);
    try {
      const response = await fetch(`http://127.0.0.1:${opts.port}/json/list`, { signal: AbortSignal.timeout(2000) });
      const list = await response.json();
      const target = Array.isArray(list) ? list.find(item => item.type === 'page' && typeof item.url === 'string'
        && item.url.startsWith('file://') && item.url.includes('renderer/index.html') && item.webSocketDebuggerUrl) : null;
      if (target) return target.webSocketDebuggerUrl;
    } catch { /* Not open yet. */ }
    if (Date.now() >= end) throw new Error('메인 창 대상을 60초 안에 찾지 못함');
    await sleep(250);
  }
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let seq = 0;
    const pending = new Map();
    const failAll = error => { for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); } pending.clear(); };
    const opening = setTimeout(() => { reject(new Error('CDP 연결 시간 초과')); try { ws.close(); } catch { /* Already closed. */ } }, 15000);
    ws.addEventListener('open', () => {
      clearTimeout(opening);
      resolve({
        send(method, params, timeoutMs = 60000) {
          return new Promise((res, rej) => {
            seq += 1;
            const id = seq;
            const timer = setTimeout(() => { pending.delete(id); rej(new Error(`CDP 응답 시간 초과: ${method}`)); }, timeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() { try { ws.close(); } catch { /* Already closed. */ } },
      });
    });
    ws.addEventListener('message', event => {
      let body;
      try { body = JSON.parse(String(event.data)); } catch { return; }
      const entry = pending.get(body.id);
      if (!entry) return;
      pending.delete(body.id);
      clearTimeout(entry.timer);
      if (body.error) entry.reject(new Error(body.error.message ?? 'CDP 오류')); else entry.resolve(body.result);
    });
    ws.addEventListener('error', () => { clearTimeout(opening); const error = new Error('CDP 소켓 오류'); failAll(error); reject(error); });
    ws.addEventListener('close', () => { clearTimeout(opening); failAll(new Error('CDP 연결이 닫힘')); });
  });
}

/**
 * Attach to the main window, wait for window.lair, verify the data directory, pass ev to fn and disconnect on completion.
 * Throw before calling fn if reading snapshot.about.dataDir fails or it differs from our temporary data path. This protects other instances.
 * gate = { flow, name, onReady }. Record the result under name if provided, otherwise just throw on failure. Call onReady as soon as window.lair appears.
 */
async function withWindow(gate, fn) {
  const url = await findMainWindow(current);
  const cdp = await openSocket(url);
  const ev = async (expression, timeoutMs = 60000) => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '식 계산 오류');
    return result.result.value;
  };
  try {
    const ready = await pollUntil(async () => {
      try { return { done: (await ev('typeof window.lair', 5000)) === 'object' }; } catch { return { done: false }; }
    }, 60000, 250);
    if (!ready.done) throw new Error('window.lair 가 60초 안에 생기지 않음');
    if (gate.onReady) gate.onReady();
    let dataDir = null;
    let gateError = null;
    try { dataDir = (await view(ev, { kind: 'snapshot' })).dataDir; } catch (error) { gateError = message(error); }
    const matched = gateError === null && sameDir(dataDir, data);
    const detail = gateError === null ? `dataDir=${dataDir}` : `조회 실패: ${gateError}`;
    if (gate.name) note(gate.flow, gate.name, matched, detail);
    if (!matched) throw new Error(`데이터 폴더 관문 불일치: 다른 앱에 붙었을 수 있어 흐름을 중단함(${detail})`);
    if (ctx.dataDir === undefined) ctx.dataDir = dataDir;
    return await fn(ev);
  } finally { cdp.close(); }
}

const view = (ev, request, timeoutMs) => ev(`window.lair.request(${JSON.stringify(request)}).then(${VIEW})`, timeoutMs);

const sameDir = (a, b) => {
  if (!a || !b) return false;
  const norm = value => { let real = value; try { real = fs.realpathSync.native(value); } catch { /* Path missing. */ } return process.platform === 'win32' ? path.resolve(real).toLowerCase() : path.resolve(real); };
  return norm(a) === norm(b);
};

/** Wait up to 30 seconds for the provider account to leave checking before reading its state. */
async function accountVerdict(ev) {
  const found = await pollUntil(async () => {
    const v = await view(ev, { kind: 'snapshot' });
    const engine = v.engines[opts.engine];
    const account = engine?.accounts.find(item => item.name === ACCOUNT_NAME);
    return { done: Boolean(account) && account.state !== 'checking', value: { engine, account } };
  }, 30000, 500);
  const { engine, account } = found.value;
  if (!account) return { ok: false, detail: '연결 계정이 목록에 없음' };
  if (!found.done) return { ok: null, detail: '30초 안에 판정이 끝나지 않음(checking)' };
  if (account.state === 'missing' || engine.state === 'missing') return { ok: null, detail: `엔진 없음(account=${account.state}, engine=${engine.state})` };
  if (account.state === 'login-required' && account.detailKey === KEY_NEEDS) return { ok: true, detail: `state=${account.state}, key=${account.detailKey}`, accountId: account.id };
  if (account.detailKey === KEY_WAIT) return { ok: false, detail: `키 묶음 다리 끊김: state=${account.state}, key=${account.detailKey}` };
  return { ok: false, detail: `state=${account.state}, key=${account.detailKey}` };
}

async function flow1() {
  const gate = {
    flow: 1,
    name: '데이터 폴더 일치(주 프로세스↔백엔드 왕복)',
    onReady: () => note(1, '메인 창·window.lair', true, `port=${opts.port}`),
  };
  await withWindow(gate, async ev => {
    await check(1, '메모 목록 처음엔 비어 있음', async () => {
      const list = await ev('window.lair.listNotes()');
      return { ok: Array.isArray(list) && list.length === 0, detail: `count=${Array.isArray(list) ? list.length : 'not-array'}` };
    });
    await check(1, '메모 저장 뒤 목록에 있음', async () => {
      const saved = await ev(`window.lair.saveNote(null, ${JSON.stringify('lair-app-flow note')}, 0)`);
      ctx.noteId = saved.id;
      ctx.noteRevision = saved.revision;
      const list = await ev('window.lair.listNotes()');
      const row = Array.isArray(list) ? list.find(item => item.id === saved.id) : null;
      if (row) ctx.noteRevision = row.revision;
      return { ok: Boolean(row), detail: `id=${saved.id}, revision=${row?.revision}` };
    });
    await check(1, '공급처 키 저장소 상태', async () => {
      const status = await ev('window.lair.providerKey.status()');
      return { ok: Boolean(status) && typeof status === 'object' && typeof status.available === 'boolean', detail: `available=${status?.available}` };
    });
    await check(1, '키 필요 연결 계정 판정(키 묶음 다리)', async () => {
      const request = { kind: 'account-create', engine: opts.engine, name: ACCOUNT_NAME, provider: { kind: 'api-key', models: [], needsKey: true } };
      await view(ev, request);
      const verdict = await accountVerdict(ev);
      ctx.accountId = verdict.accountId;
      return verdict;
    });
    await check(1, '미리보기 브라우저 탭 목록', async () => {
      const tabs = await ev(`window.lair.browser.tabs(${JSON.stringify(project)})`);
      return { ok: Array.isArray(tabs), detail: `count=${Array.isArray(tabs) ? tabs.length : 'not-array'}` };
    });
  });
}

const pickTurn = v => ({ id: v.turn.id, status: v.turn.status, completedAt: v.turn.completedAt, usage: v.turn.usage, reply: v.turn.reply });

async function settle(ev, sessionId) {
  // Stop the request and wait for completion to avoid a confirmation dialog on exit.
  try { await view(ev, { kind: 'stop', sessionId }); } catch { /* Already finished. */ }
  await pollUntil(async () => {
    const v = await view(ev, { kind: 'snapshot', sessionId });
    return { done: !v.turn || TERMINAL.has(v.turn.status) };
  }, 30000, 1000);
}

async function flow2() {
  const engineId = opts.engine;
  await withWindow({ flow: 2, name: null, onReady: null }, async ev => {
    const waited = await pollUntil(async () => {
      const v = await view(ev, { kind: 'snapshot' });
      const engine = v.engines[engineId];
      return { done: Boolean(engine) && engine.state !== 'checking', value: engine };
    }, 90000, 1000);
    const engine = waited.value;
    let skip = null;
    if (!engine) skip = `엔진 정보 없음: ${engineId}`;
    else if (!waited.done) skip = '엔진 확인이 90초 안에 끝나지 않음';
    else if (engine.state !== 'ready') skip = `엔진 상태 ${engine.state}`;
    const model = opts.model ?? (engine?.models.includes('haiku') ? 'haiku' : null);
    if (!skip && !model) skip = "모델 목록에 id 'haiku' 없음(--model 로 지정)";
    if (skip) {
      ctx.flow2Skipped = true;
      note(2, '흐름 2 건너뜀', null, skip);
      return;
    }

    // With fresh data, trust the suggested workspace (--work-root) and complete onboarding as a user would before creating a chat.
    let workspace = null;
    const trusted = await check(2, '작업 폴더 신뢰·시작 안내 마침', async () => {
      const first = await ev('window.lair.request({kind:"snapshot"}).then(s => s.workspace)');
      let s = await ev(`window.lair.request(${JSON.stringify({ kind: 'first-run', action: 'trust', path: first.suggestedPath })}).then(s => ({ workspace: s.workspace.path, ready: s.firstRun.ready }))`);
      let how = 'finish';
      try { await ev('window.lair.request({kind:"first-run",action:"finish"})'); } catch {
        how = 'skip';
        await ev('window.lair.request({kind:"first-run",action:"skip"})');
      }
      // Fresh installs default to full access and reject sends without consent. Limit approval to the workspace without granting consent.
      await ev('window.lair.request({kind:"set-new-chat-approval",approval:"workspace"})');
      workspace = s.workspace;
      return { ok: typeof workspace === 'string' && workspace.length > 0, detail: `workspace=${workspace}, ready=${s.ready}, ${how}, approval=workspace` };
    });
    if (!trusted.ok) return;

    let sessionId = null;
    const created = await check(2, '대화 만들기', async () => {
      const v = await view(ev, { kind: 'create-session', projectPath: workspace, engine: engineId, model, effort: null });
      sessionId = v.sessionId;
      return { ok: typeof sessionId === 'string' && sessionId.length > 0, detail: `engine=${engineId}, model=${model}, sessionId=${sessionId}` };
    });
    if (!created.ok) return;
    ctx.sessionId = sessionId;

    const text = "Lair 앱 도구 mcp__lair_app__browser_list 를 한 번 부르고, mcp__lair_app__run_app_action 으로 name 'bridge.searchSessions', args {query:'lair-app-flow'} 를 한 번 부른 뒤 OK 한 단어로만 답해.";
    const sent = await check(2, '요청 보내기', async () => {
      await view(ev, { kind: 'send', sessionId, requestId: randomUUID(), text });
      return { ok: true, detail: 'send 접수' };
    });
    if (!sent.ok) return;

    let approvalStopped = false;
    const finished = await pollUntil(async () => {
      const v = await view(ev, { kind: 'snapshot', sessionId });
      if (v.turn?.status === 'waiting-approval') { approvalStopped = true; return { done: true, value: v }; }
      return { done: Boolean(v.turn) && TERMINAL.has(v.turn.status), value: v };
    }, 180000, 1000);
    const last = finished.value;
    if (approvalStopped) {
      await settle(ev, sessionId);
      note(2, '요청 끝남', false, 'waiting-approval: 사람 승인이 필요해 stop 을 보냄');
      return;
    }
    if (!finished.done || !last.turn) {
      await settle(ev, sessionId);
      note(2, '요청 끝남', false, `180초 안에 끝나지 않음(status=${last.turn?.status ?? 'no-turn'})`);
      return;
    }
    note(2, '요청 끝남', true, `status=${last.turn.status}`);
    const turn = last.turn;
    ctx.turn = pickTurn(last);

    const problems = [];
    if (turn.status !== 'completed') problems.push(`status=${turn.status}`);
    if (typeof turn.completedAt !== 'string' || !turn.completedAt) problems.push('completedAt 없음');
    if (turn.persistenceError !== null && turn.persistenceError !== '') problems.push('persistenceError 있음');
    if (typeof turn.reply !== 'string' || !turn.reply.trim()) problems.push('reply 비어 있음');
    note(2, '확정 계약', problems.length === 0, problems.length ? problems.join(', ') : 'completed, completedAt, persistenceError 없음, reply 있음');

    const usage = turn.usage;
    const positive = value => Number.isInteger(value) && value > 0;
    if (!usage || typeof usage !== 'object') note(2, '사용량', null, '엔진이 사용량을 알리지 않음');
    else note(2, '사용량', positive(usage.inputTokens) && positive(usage.outputTokens), `input=${usage.inputTokens}, output=${usage.outputTokens}`);

    await check(2, '다시 조회해도 같음', async () => {
      const again = await view(ev, { kind: 'snapshot', sessionId });
      if (!again.turn) return { ok: false, detail: 'turn 없음' };
      return { ok: stable(pickTurn(again)) === stable(ctx.turn), detail: `id=${again.turn.id}` };
    });

    // Check the bridge using structured fields only (activity.kind, status, tool name in title, appActions.action and ok).
    // Claude records MCP titles as '<server>.<tool>', e.g. lair_app.browser_list (src/backend/claude-activity.ts:263).
    const isTool = (title, toolName) => typeof title === 'string'
      && (title === toolName || title.endsWith(`__${toolName}`) || title === `lair_app.${toolName}`);
    const badStatus = new Set(['failed', 'declined']);
    const statusJudge = (found, label) => {
      const detail = `${label}: ${found.map(item => `status=${item.status}`).join(', ')}`;
      if (found.some(item => badStatus.has(item.status))) return { ok: false, detail };
      if (found.some(item => item.status !== 'completed')) return { ok: false, detail };
      return { ok: true, detail };
    };
    const browserTools = turn.activity.filter(item => isTool(item.title, 'browser_list'));
    if (browserTools.length === 0) note(2, '브라우저 다리 도구 호출', null, `browser_list 호출 기록 없음(tool=${turn.activity.length})`);
    else { const r = statusJudge(browserTools, 'browser_list'); note(2, '브라우저 다리 도구 호출', r.ok, r.detail); }

    const records = turn.appActions.filter(rec => rec.action === 'bridge.searchSessions');
    const runTools = turn.activity.filter(item => isTool(item.title, 'run_app_action'));
    // Require both a successful target action (ok true) and completed status for every run_app_action tool record.
    // Observed failures take precedence. Evidence from only one source leaves the bridge check inconclusive.
    const recordDetail = `action=bridge.searchSessions: ${records.length ? records.map(rec => `ok=${rec.ok}`).join(', ') : '없음'}`;
    const run = runTools.length ? statusJudge(runTools, 'run_app_action') : null;
    const appDetail = `${recordDetail}; ${run ? run.detail : 'run_app_action: 없음'}`;
    if (records.some(rec => rec.ok !== true) || (run && !run.ok)) note(2, '앱 동작 다리 호출', false, appDetail);
    else if (records.length && run) note(2, '앱 동작 다리 호출', true, appDetail);
    else note(2, '앱 동작 다리 호출', null, `${appDetail}(appActions=${turn.appActions.length}, tool=${turn.activity.length})`);
  });
}

async function flow3() {
  if (!(await quitApp(3, '1차'))) { ctx.scriptError = true; note(3, '재기동 중단', false, '앱이 꺼지지 않아 재기동하지 않음'); return; }

  await check(3, 'sqlite 의 turn 이 흐름 2 값과 같음', async () => {
    if (!ctx.turn) return { ok: null, detail: '흐름 2 의 turn 값 없음' };
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(ctx.dataDir || data, 'lair.sqlite'), { readOnly: true });
    let row;
    try { row = db.prepare('SELECT record FROM turns WHERE session_id = ? AND id = ?').get(ctx.sessionId, ctx.turn.id); } finally { db.close(); }
    if (!row) return { ok: false, detail: 'turns 표에 그 turn 없음' };
    const record = JSON.parse(row.record);
    const same = record.status === ctx.turn.status && stable(record.usage ?? null) === stable(ctx.turn.usage ?? null);
    return { ok: same, detail: `status=${record.status}` };
  });

  current = launch(appArgs);
  await withWindow({ flow: 3, name: '재기동 뒤 데이터 폴더 일치', onReady: null }, async ev => {
    if (ctx.sessionId && ctx.turn) {
      await check(3, '재기동 뒤 대화·turn 같음', async () => {
        const v = await view(ev, { kind: 'snapshot', sessionId: ctx.sessionId });
        if (!v.sessionIds.includes(ctx.sessionId) || v.sessionId !== ctx.sessionId) return { ok: false, detail: '대화 없음' };
        if (!v.turn) return { ok: false, detail: 'turn 없음' };
        return { ok: stable(pickTurn(v)) === stable(ctx.turn), detail: `id=${v.turn.id}, status=${v.turn.status}` };
      });
    } else note(3, '재기동 뒤 대화·turn 같음', null, '흐름 2 의 값 없음');
    await check(3, '재기동 뒤 메모 같음', async () => {
      if (!ctx.noteId) return { ok: null, detail: '흐름 1 의 메모 값 없음' };
      const list = await ev('window.lair.listNotes()');
      const row = Array.isArray(list) ? list.find(item => item.id === ctx.noteId) : null;
      return { ok: Boolean(row) && row.revision === ctx.noteRevision, detail: `id=${ctx.noteId}, revision=${row?.revision}/${ctx.noteRevision}` };
    });
    await check(3, '재기동 뒤 연결 계정 판정', async () => {
      const verdict = await accountVerdict(ev);
      return { ok: verdict.ok, detail: verdict.detail };
    });
  });

  await quitApp(3, '2차');
}

/** Clean up once. Kill only our children (handles), wait up to 10 seconds per exit and remove temporary data unless --keep is set. */
async function cleanupRun() {
  const live = handles.filter(handle => !handle.exited);
  for (const handle of live) { try { handle.child.kill(); } catch { /* Already exited. */ } }
  await Promise.all(live.map(handle => withTimeout(handle.exit, 10000)));
  const stuck = handles.filter(handle => !handle.exited);
  if (stuck.length > 0) {
    ctx.scriptError = true;
    note(0, '정리: 자식 프로세스가 10초 안에 안 끝남', false, `pid=${stuck.map(handle => handle.child.pid).join(',')}`);
  }
  if (!root) return;
  if (opts.keep) { console.log(`임시 폴더 남김: ${root}`); return; }
  if (stuck.length > 0) { console.log(`앱이 남아 있어 임시 폴더를 지우지 않음: ${root}`); return; }
  // Retry longer on Windows because CLI updaters can hold the engine home for tens of seconds (27 seconds for agy --bg-updater).
  const retry = process.platform === 'win32' ? { maxRetries: 12, retryDelay: 400 } : { maxRetries: 5, retryDelay: 200 };
  try { fs.rmSync(root, { recursive: true, force: true, ...retry }); } catch (error) {
    ctx.scriptError = true;
    note(0, '정리: 임시 폴더 삭제 실패', false, `${root}: ${message(error)}`);
    console.log(`임시 폴더를 지우지 못함: ${root}`);
  }
}

let cleanupPromise = null;
const cleanup = () => { cleanupPromise ??= cleanupRun(); return cleanupPromise; };

function summarize() {
  const label = { true: '통과', false: '실패', null: '확인못함' };
  for (const item of items) console.log(`[${label[String(item.ok)]}] 흐름${item.flow} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
  const pass = items.filter(item => item.ok === true).length;
  const fail = items.filter(item => item.ok === false).length;
  const unknown = items.filter(item => item.ok === null).length;
  console.log(`통과 ${pass} / 실패 ${fail} / 확인못함 ${unknown}`);
  console.log(`결과: ${outPath}`);
  console.log(`앱 로그: ${logPath}`);
  return fail;
}

// On SIGINT, kill our children, wait up to 10 seconds each, remove temporary data and exit with code 2. Ignore repeated signals during cleanup.
let interrupted = false;
function onSigint() {
  if (interrupted) return;
  interrupted = true;
  ctx.scriptError = true;
  note(0, '중단(SIGINT)', false, '정리 뒤 종료 코드 2');
  cleanup().then(() => { summarize(); process.exit(2); }, () => process.exit(2));
}
process.on('SIGINT', onSigint);

async function main() {
  const guard = async (name, fn) => {
    try { await fn(); } catch (error) { ctx.scriptError = true; note(0, `${name} 실행 오류`, false, message(error)); }
  };
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lair-app-flow-'));
    data = path.join(root, 'data');
    work = path.join(root, 'work');
    project = path.join(work, 'project');
    electronPath = opts.app ? (process.platform === 'darwin' ? path.join(opts.app, 'Contents', 'MacOS', 'Lair') : opts.app) : createRequire(import.meta.url)('electron');
    appEntry = opts.app ? [] : [repoRoot];
    appArgs = [...appEntry, `--data-dir=${data}`, `--work-root=${work}`, `--remote-debugging-port=${opts.port}`, '--use-mock-keychain', '--password-store=basic'];
    // The app requires data directory mode 0700 and leaves existing permissions unchanged.
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(data, 0o700);
    fs.mkdirSync(project, { recursive: true });
    note(0, '준비', true, `root=${root}`);
    if (interrupted) return;
    current = launch(appArgs);
    await guard('흐름 1', flow1);
    if (!ctx.scriptError) {
      await guard('흐름 2', flow2);
      await guard('흐름 3', flow3);
    }
  } finally {
    await cleanup();
  }
}

let code = 2;
try {
  await main();
  const fail = summarize();
  code = interrupted || ctx.scriptError ? 2 : fail > 0 ? 1 : ctx.flow2Skipped ? 3 : 0;
} catch (error) {
  console.error(`스크립트 오류: ${message(error)}`);
  summarize();
  code = 2;
}
process.off('SIGINT', onSigint);
process.exit(code);
