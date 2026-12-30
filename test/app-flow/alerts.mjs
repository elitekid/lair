// Check conversation alerts in the running app: where they appear and that opening one keeps the enlarged view.
// Launches Electron with temporary data and the fake claude of the characterization tests, so it proves app behavior only.
// Build first (npm run build), then: node test/app-flow/alerts.mjs [--port 19495]. The main process inspector uses port + 100.
// Posix only, like the fake engine.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { installTalkingEngines } from '../characterization/harness/talking-engines.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const at = process.argv.indexOf('--port');
const port = at > 0 ? Number(process.argv[at + 1]) : 19495;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lair-alerts-')));
const data = path.join(root, 'data');
for (const name of ['data', 'work', 'home']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
installTalkingEngines(root);
// Skip the first run guide, which blocks sending.
const db = new DatabaseSync(path.join(data, 'lair.sqlite'));
db.exec('CREATE TABLE first_run (id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL)');
db.prepare('INSERT INTO first_run VALUES (1, ?)').run(JSON.stringify({ step: 3, finishedAt: '2026-01-01T00:00:00.000Z', finishedWith: 'existing' }));
db.close();

const env = { HOME: path.join(root, 'home'), PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8', LAIR_NEXT_TEST_HIDDEN: '1',
  // Keep the full approval consent out of the record shared with real installs.
  LAIR_NEXT_TEST_CONSENT_FILE: path.join(root, 'consent.json') };
for (const engine of ['claude', 'codex', 'grok', 'agy']) env[`LAIR_NEXT_${engine.toUpperCase()}_BIN`] = path.join(root, 'no-engine', engine);
const app = spawn(createRequire(import.meta.url)('electron'), [repoRoot, `--data-dir=${data}`, `--work-root=${path.join(root, 'work')}`,
  `--remote-debugging-port=${port}`, `--inspect=${port + 100}`, '--use-mock-keychain', '--password-store=basic',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'], { env, stdio: 'ignore' });

/** Evaluate in the first matching debugger target. */
async function connect(at, match) {
  for (let attempt = 0; attempt < 240; attempt += 1, await sleep(250)) {
    const list = await fetch(`http://127.0.0.1:${at}/json/list`).then(response => response.json()).catch(() => []);
    const target = list.find(match);
    if (!target) continue;
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    const waiting = new Map();
    socket.onmessage = event => { const reply = JSON.parse(event.data); waiting.get(reply.id)?.(reply); };
    let seq = 0;
    const evaluate = expression => new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, ({ result }) => (result.exceptionDetails ? reject(new Error(result.exceptionDetails.exception?.description)) : resolve(result.result.value)));
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true } }));
    });
    return { evaluate, close: () => socket.close() };
  }
  throw new Error(`No debugger target on port ${at}`);
}

/** Runs in the renderer. */
function helpers() {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const find = (selector, text) => [...document.querySelectorAll(selector)].find(element => element.textContent.trim().startsWith(text) && element.offsetParent);
  const wait = async fn => { for (let i = 0; i < 100; i += 1, await sleep(100)) { const value = fn(); if (value) return value; } throw new Error(`Timed out: ${fn}`); };
  const hosts = () => [...document.querySelectorAll('.pane-grid .pane-host')];
  const grid = () => document.querySelector('.pane-grid');
  const zoom = host => host.querySelector('[data-role="pane-bar"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  const ids = {};
  const click = async (selector, text) => { find(selector, text).click(); await sleep(600); };
  const send = name => window.lair.request({ kind: 'send', sessionId: ids[name], requestId: crypto.randomUUID(), text: `${name} [ms=300]`, attachmentIds: [] });
  const split = async () => { hosts()[0].querySelector('[data-pane-action="split"]').click(); await sleep(300); document.querySelector('.pane-split-pic').closest('button').click(); await sleep(600); };
  const set = async n => { [...document.querySelectorAll('#sidebar button')].filter(button => /^(Set|세트) \d/.test(button.textContent.trim()))[n - 1].click(); await sleep(700); };
  window.__alerts = {
    async seed() {
      await window.lair.request({ kind: 'set-notifications', os: false });
      await window.lair.request({ kind: 'set-approval-consent' });
      // A fresh app opens the work folder settings until the suggested folder is confirmed.
      (await wait(() => [...document.querySelectorAll('#settings-panel .btn-primary')].find(button => button.offsetParent && !button.disabled))).click();
      await sleep(800);
      document.getElementById('settings-panel-close').click();
      await sleep(500);
      if (document.getElementById('sidebar').classList.contains('hidden')) document.getElementById('sidebar-toggle').click();
      for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
        ids[name] = (await window.lair.request({ kind: 'create-session', noFolder: true, engine: 'claude', model: 'haiku' })).session.id;
        await send(name);
      }
      await wait(() => find('#sidebar *', 'delta'));
      await click('#sidebar *', 'alpha'); await split(); await click('#sidebar *', 'beta');
    },
    /** Fill the set the main process just created. */
    async seedSecondSet() {
      await click('#sidebar *', 'gamma'); await split();
    },
    /** Start in set 1 with both panes shown or the first one enlarged. */
    async prepare(enlarged) {
      document.querySelector('.set-peek-header .icon-btn')?.click(); await sleep(400);
      await set(1);
      if (grid().classList.contains('is-solo')) { zoom(hosts().find(host => host.getBoundingClientRect().width)); await sleep(400); }
      if (enlarged) { zoom(hosts()[0]); await sleep(400); }
    },
    /** Finish a turn in another conversation and return its alert. */
    async alert(name) {
      // An alert still up from an earlier step would be picked up instead of the new one.
      document.querySelector('.pane-alert')?.remove();
      await send(name);
      return wait(() => { const button = document.querySelector('.pane-alert button'); return button?.textContent.includes(name) ? button : null; });
    },
    async openAlert(name) { (await this.alert(name)).click(); await sleep(900); return this.view(); },
    async openBellRow(name) {
      await send(name); await sleep(2000);
      document.getElementById('attention-btn').click(); await sleep(400);
      [...document.querySelectorAll('.attention-row .attention-open')].find(row => row.textContent.includes(name)).click(); await sleep(900);
      return this.view();
    },
    /** Where the alert sits relative to the composer, and whether it moved the conversation. */
    async placement(name, draft = '') {
      const prompt = document.getElementById('prompt-input');
      const write = value => { prompt.value = value; prompt.dispatchEvent(new Event('input', { bubbles: true })); };
      write(draft); await sleep(400);
      const read = () => hosts().filter(host => host.getBoundingClientRect().width).map(host => {
        const box = host.querySelector('.chat-container').getBoundingClientRect();
        return [box.top, box.height];
      });
      const alert = (await this.alert(name)).getBoundingClientRect();
      const shown = read();
      const area = document.getElementById('input-area').getBoundingClientRect();
      const column = document.querySelector('.pane-grid .pane-host.focused').getBoundingClientRect();
      document.querySelector('.pane-alert').remove(); await sleep(100);
      const moved = JSON.stringify(read()) !== JSON.stringify(shown);
      write(''); await sleep(300);
      return { aboveComposer: alert.bottom <= area.top && area.top - alert.bottom <= 12,
        inColumn: alert.left >= column.left && alert.right <= column.right, moved };
    },
    id: name => ids[name],
    view() {
      const peek = document.querySelector('.set-peek-layer:not(.is-closing)');
      const shown = hosts().filter(host => host.getBoundingClientRect().width);
      return { enlarged: peek ? peek.classList.contains('is-full') : grid().classList.contains('is-solo'),
        title: (peek?.querySelector('.set-peek-header .pane-title') ?? shown.find(host => host.classList.contains('focused'))?.querySelector('[data-role="pane-title"]'))?.textContent.split(' ')[0] };
    },
  };
}

let failed = 0;
const expect = (label, actual, wanted) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` ${JSON.stringify(actual)}`}`);
};

let page, main;
try {
  page = await connect(port, target => target.type === 'page' && target.url.includes('renderer/index.html'));
  main = await connect(port + 100, target => target.type === 'node');
  for (let i = 0; i < 100 && !(await page.evaluate('Boolean(window.lair && document.querySelector(".pane-grid"))')); i += 1) await sleep(200);
  await sleep(1000);
  // Move the window off screen so it stays out of the way. It is then never in front, and the app would not hand it alerts.
  await main.evaluate(`for (const window of process.mainModule.require('electron').BrowserWindow.getAllWindows()) {
    window.setPosition(-4000, 40);
    window.blur();
    Object.assign(window, { isFocused: () => true, isVisible: () => true });
  }`);
  const run = expression => page.evaluate(`__alerts.${expression}`);
  await page.evaluate(`(${helpers})()`);
  const send = (channel, value) => main.evaluate(`process.mainModule.require('electron').webContents.getAllWebContents().find(contents => contents.getURL().includes('renderer/index.html')).send('${channel}', ${JSON.stringify(value)})`);
  await run('seed()');
  await send('lair:command', 'pane-set-new');
  await sleep(800);
  await run('seedSecondSet()');
  const step = async (label, enlarged, action, wanted) => { await run(`prepare(${enlarged})`); expect(label, await run(action), wanted); };
  const above = { aboveComposer: true, inColumn: true, moved: false };
  await step('alert sits just above the composer', false, "placement('gamma')", above);
  await step('alert stays above a multi-line input', false, "placement('gamma', 'one\\ntwo\\nthree\\nfour')", above);
  await step('enlarged, alert sits just above the composer', true, "placement('gamma')", above);
  await step('enlarged, alert, other set', true, "openAlert('gamma')", { enlarged: true, title: 'gamma' });
  await step('enlarged, alert, same set', true, "openAlert('beta')", { enlarged: true, title: 'beta' });
  await step('enlarged, alert, no set', true, "openAlert('delta')", { enlarged: true, title: 'delta' });
  await step('enlarged, bell row, other set', true, "openBellRow('gamma')", { enlarged: true, title: 'gamma' });
  await step('two panes, alert, other set', false, "openAlert('gamma')", { enlarged: false, title: 'gamma' });
  await step('two panes, alert, no set', false, "openAlert('delta')", { enlarged: false, title: 'delta' });
  // The last step of an OS notification click in the main process.
  await run('prepare(true)');
  const target = { sessionId: await run("id('gamma')"), kind: 'result' };
  await send('lair:open-target', target);
  await sleep(1200);
  expect('enlarged, OS notification, other set', await run('view()'), { enlarged: true, title: 'gamma' });
} catch (error) {
  failed += 1;
  console.error(error);
} finally {
  page?.close();
  main?.close();
  app.kill();
  await new Promise(resolve => (app.exitCode === null && app.signalCode === null ? app.once('exit', resolve) : resolve()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
