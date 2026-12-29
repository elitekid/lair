// Contract test of a computer use helper: fixed programs, no model, judged by what the test window recorded.
// node test/computer-use/contract.mjs --helper <path> [--out results.json] [--only a,b] [--electron <path>] [--keep] [--args ...]
// Everything after --args goes to the helper. Exit codes: 0 all passed, 1 a step failed, 2 the test could not run.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { steps } from './steps.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const READY_MS = 20_000;
const STATE_MS = 20_000;
const RUN_MS = 90_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseArgs(argv) {
  const options = { helper: '', args: [], out: '', only: null, electron: '', keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    if (name === '--args') { options.args = argv.slice(i + 1); break; }
    if (name === '--keep') { options.keep = true; continue; }
    if (!['--helper', '--out', '--only', '--electron'].includes(name)) throw new Error(`unknown argument: ${name}`);
    const value = argv[++i];
    if (!value) throw new Error(`${name} needs a value`);
    if (name === '--only') options.only = value.split(',');
    else options[name.slice(2)] = value;
  }
  if (!options.helper) throw new Error('--helper <path> is required');
  // A plain command name such as node is looked up in PATH.
  if (options.helper.includes('/') || options.helper.includes(path.sep)) options.helper = path.resolve(options.helper);
  const unknown = options.only?.filter(name => !steps.some(step => step.name === name));
  if (unknown?.length) throw new Error(`no such step: ${unknown.join(', ')}`);
  return options;
}

// The test window runs from a copy of Electron with a name of its own, so that open(name) can only mean this
// process and never another Electron app of the user.
function copyElectron(electron, folder, name) {
  if (process.platform === 'darwin') {
    const bundle = electron.slice(0, electron.indexOf('/Contents/MacOS/'));
    if (!bundle.endsWith('.app')) throw new Error(`not an Electron app bundle: ${electron}`);
    const target = path.join(folder, `${name}.app`);
    // cp keeps the links inside the frameworks as they are; -c clones instead of copying where it can.
    execFileSync('/bin/cp', ['-Rc', bundle, target]);
    return path.join(target, 'Contents', 'MacOS', path.basename(electron));
  }
  const target = path.join(folder, name);
  fs.cpSync(path.dirname(electron), target, { recursive: true, verbatimSymlinks: true });
  const exe = path.join(target, `${name}${path.extname(electron)}`);
  fs.renameSync(path.join(target, path.basename(electron)), exe);
  return exe;
}

async function startWindow(exe, folder, title, extra) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [path.join(here, 'window'), `--data-dir=${folder}`, `--title=${title}`, ...extra,
    // A group of its own, so that Ctrl+C in the terminal leaves it running long enough to put the clipboard back.
    `--parent=${process.pid}`], { stdio: ['ignore', 'pipe', 'pipe'], env, detached: process.platform !== 'win32' });
  let output = '';
  let gone = false;
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-4000); });
  const exited = new Promise(resolve => {
    child.once('exit', () => { gone = true; resolve(); });
    child.once('error', error => { output += error.message; gone = true; resolve(); });
  });
  const json = name => { try { return JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')); } catch { return null; } };
  const until = async (what, ms, read) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = read();
      if (value) return value;
      if (gone) throw new Error(`the test window exited while waiting for ${what}\n${output}`);
      if (Date.now() > end) throw new Error(`no ${what} from the test window in ${ms} ms\n${output}`);
      await sleep(20);
    }
  };
  let id = 0;
  let closing = false;
  const command = async (op, extra = {}) => {
    // Nothing may overwrite the quit command, which puts the clipboard back.
    if (closing && op !== 'quit') throw new Error('the test window is closing');
    id += 1;
    const file = path.join(folder, 'command.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ id, op, ...extra }));
    try { fs.renameSync(`${file}.tmp`, file); }
    catch { fs.writeFileSync(file, JSON.stringify({ id, op, ...extra })); }
    const reply = await until(`reply to ${op}`, 30_000, () => { const value = json('reply.json'); return value?.id === id ? value : null; });
    if (reply.error) throw new Error(`test window: ${reply.error}`);
    return reply;
  };
  const state = () => until('state', 5000, () => { const value = json('state.json'); return value?.page ? value : null; });
  const received = () => json('state.json')?.received ?? {};
  /** The record once it has stopped changing. */
  const settled = async () => {
    await sleep(500);
    let last = await state();
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      await sleep(300);
      const next = await state();
      if (next.seq === last.seq) return next;
      last = next;
    }
    return last;
  };
  const close = async () => {
    closing = true;
    if (!gone) await command('quit').catch(() => undefined);
    await Promise.race([exited, sleep(3000)]);
    if (!gone) child.kill('SIGKILL');
    await exited;
  };
  try { await until('start', 30_000, () => json('ready.json')); }
  catch (error) { if (!gone) child.kill('SIGKILL'); throw error; }
  return { command, state, settled, received, close };
}

// The same protocol as src/desktop/computer/helper.ts.
function startHelper(file, args) {
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CUH_BACK: '1' } });
  const waits = new Map();
  let gone = '';
  let rest = '';
  let errors = '';
  const fail = message => { for (const wait of [...waits.values()]) wait.reject(new Error(message)); };
  const exited = new Promise(resolve => {
    const end = message => { gone = message; fail(message); resolve(); };
    child.once('exit', (code, signal) => end(`helper exited (${code ?? signal})`));
    child.once('error', error => end(error.message));
  });
  child.stdin.on('error', () => undefined);
  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-4000); });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop();
    for (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.ev === 'fatal') fail(String(event.m ?? 'fatal'));
      else if (event.ev === 'waiting') waits.get('result')?.extend();
      else waits.get(event.ev)?.resolve(event);
    }
  });
  const send = (op, extra = {}) => { if (!gone) child.stdin.write(`${JSON.stringify({ op, ...extra })}\n`); };
  const wait = (ev, ms) => new Promise((resolve, reject) => {
    if (gone) { reject(new Error(gone)); return; }
    let timer;
    const start = () => { timer = setTimeout(() => entry.reject(new Error(`no ${ev} from the helper in ${ms / 1000} s`)), ms); };
    const settle = () => { waits.delete(ev); clearTimeout(timer); };
    const entry = {
      resolve: event => { settle(); resolve(event); },
      reject: error => { settle(); reject(error); },
      extend: () => { clearTimeout(timer); start(); },
    };
    start();
    waits.set(ev, entry);
  });
  const ready = wait('ready', READY_MS);
  ready.catch(() => undefined);
  return {
    ready,
    errors: () => errors,
    run(code) {
      const result = wait('result', RUN_MS);
      send('start');
      send('feed', { text: `${code}\n` });
      send('end');
      return result;
    },
    state() {
      const reply = wait('state', STATE_MS);
      send('state', { image: 'auto' });
      return reply;
    },
    async close() {
      if (!gone) {
        send('abort');
        child.stdin.end();
        await Promise.race([exited, sleep(2500)]);
        if (!gone) child.kill('SIGKILL');
      }
      await exited;
    },
  };
}

/** Paths at which two records differ. */
function differences(expected, actual, at = '') {
  if (Object.is(expected, actual)) return [];
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
      .flatMap(key => differences(expected[key], actual[key], at ? `${at}.${key}` : key));
  }
  return [`${at}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

const appName = value => String(value ?? '').replace(/\.exe$/i, '').toLowerCase();

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const electron = options.electron ? path.resolve(options.electron) : createRequire(import.meta.url)('electron');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lair-contract-'));
  const name = `LairContract${process.pid}`;
  const open = `open(${JSON.stringify(name)});`;
  const sentinel = `lair-contract-sentinel-${process.pid}-${Date.now()}`;
  const chosen = steps.filter(step => !options.only || options.only.includes(step.name));
  const results = [];
  let window = null;
  let cover = null;
  let helper = null;
  let cleaned = null;
  const cleanup = () => cleaned ??= (async () => {
    await helper?.close();
    await cover?.close();
    await window?.close();
    if (options.keep) console.log(`kept: ${folder}`);
    else fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  })();
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { stopping = true; void cleanup().finally(() => process.exit(130)); });
  }

  /** A new helper, brought to the test window. Nothing is typed or clicked before it is known to work there. */
  let connected = false;
  const connect = async () => {
    const next = startHelper(options.helper, options.args);
    try {
      await next.ready;
      const first = await next.run(open);
      const state = await next.state();
      if (appName(state.app) !== appName(name)) {
        throw new Error(`the helper does not work in the test window (it reports "${state.app}")\n${first.log}`);
      }
    } catch (error) {
      await next.close();
      throw new Error(`${error.message}\n${next.errors()}`);
    }
    helper = next;
    connected = true;
  };

  try {
    console.log('The clipboard holds a test text while this runs; leave the clipboard alone and do not touch the test window.');
    const title = `Lair Contract ${process.pid}`;
    window = await startWindow(copyElectron(electron, folder, name), folder, title, [`--sentinel=${sentinel}`]);
    // The window on top is another program: the plain Electron, so the helper cannot mistake it for the one under test.
    if (chosen.some(step => step.covered)) {
      const other = path.join(folder, 'cover');
      fs.mkdirSync(other);
      cover = await startWindow(electron, other, title, ['--cover']);
    }
    for (let i = 0; (await window.command('look')).active; i += 1) {
      if (i === 0) console.log('The test window is in front. Click another app (for example this terminal) to test work behind windows.');
      if (i >= 30) { console.log('It stayed in front; continuing. The "front" column shows it.'); break; }
      await sleep(500);
    }

    for (const step of chosen) {
      if (stopping) break;
      const row = { name: step.name, ok: false, ms: 0, done: false, front: false, problems: [], log: '', tree: '', helperErrors: '' };
      results.push(row);
      try {
        await cover?.command('uncover');
        const { bounds } = await window.command('reset');
        if (!helper) await connect();
        if (step.covered) await cover.command('place', { bounds });
        // As in the app, the helper reports the window before a program runs. It also tells what was there before.
        let seen = await helper.state();
        for (let i = 0; i < 5 && !String(seen.tree).includes('Save profile'); i += 1) {
          await sleep(300);
          seen = await helper.state();
        }
        if (appName(seen.app) !== appName(name)) throw new Error(`the helper left the test window (it reports "${seen.app}")`);
        const before = await window.state();
        row.front = (await window.command('look')).active;

        const started = performance.now();
        const result = await helper.run([open, ...step.program].join('\n'));
        row.ms = Math.round(performance.now() - started);
        row.log = String(result.log ?? '');
        row.done = result.done !== undefined;

        const after = await window.settled();
        const look = await window.command('look');
        row.front ||= look.active;

        // Clicks on the empty target area change nothing, so they are reported and not judged.
        row.misses = after.page.info.misses;
        const expected = structuredClone(before.page.data);
        const custom = step.expect(expected, after.page.data) ?? [];
        const change = [...custom, ...differences(expected, after.page.data)];
        row.problems.push(...change);
        if (row.done && (step.done === 'forbidden' || change.length)) row.problems.push(`false done: "${result.done}"`);
        if (!row.done && step.done === 'required') row.problems.push('done() was not accepted');
        // A refusal has a reason; silence would also pass for a helper that did nothing at all.
        if (step.done === 'forbidden' && !step.quiet && !/ERROR|not finished/.test(row.log)) {
          row.problems.push('the helper did not say why it is not finished');
        }
        const { keys, buttons } = after.page.held;
        if (keys.length) row.problems.push(`keys left down: ${keys.join(', ')}`);
        if (buttons.length) row.problems.push(`mouse buttons left down: ${buttons.join(', ')}`);
        if (look.clipboard !== sentinel) row.problems.push('the clipboard changed');
        if (step.covered) {
          if (!(await cover.command('look')).covered) row.problems.push('the cover window was not there');
          const received = Object.entries(cover.received());
          if (received.length) row.problems.push(`the window on top received ${received.map(([type, n]) => `${type} x${n}`).join(', ')}`);
        }
        if (row.problems.length) row.tree = String(seen.tree ?? '').split('\n').slice(0, 40).join('\n');
      } catch (error) {
        row.problems.push(error instanceof Error ? error.message : String(error));
      }
      row.ok = row.problems.length === 0;
      if (!row.ok) {
        row.helperErrors = helper?.errors() ?? '';
        console.log(`\nFAIL ${row.name}\n  ${row.problems.join('\n  ')}`);
        console.log(`  helper log:\n${(row.log || '(empty)').replace(/^/gm, '    ')}`);
        if (row.helperErrors) console.log(`  helper stderr:\n${row.helperErrors.replace(/^/gm, '    ')}`);
      } else console.log(`ok ${row.name} (${row.ms} ms)`);
      // After a helper that exited or did not answer, the next step starts a new one.
      if (row.problems.some(problem => /helper exited|from the helper|does not work in|left the test window/.test(problem))) {
        await helper?.close();
        helper = null;
      }
      // Without a working helper at the start there is nothing to test.
      if (!connected) throw new Error('the helper could not be used; the other steps were not run');
    }
  } finally {
    const passed = results.filter(row => row.ok).length;
    const total = results.reduce((sum, row) => sum + row.ms, 0);
    if (results.length) {
      console.log('\nstep                        result    ms  done  front');
      for (const row of results) {
        console.log(`${row.name.padEnd(28)}${(row.ok ? 'ok' : 'FAIL').padEnd(6)}${String(row.ms).padStart(6)}  ${(row.done ? 'yes' : '-').padEnd(6)}${row.front ? 'yes' : '-'}`);
      }
      console.log(`${`total ${passed}/${chosen.length} passed`.padEnd(34)}${String(total).padStart(6)}`);
    }
    if (options.out) {
      const out = path.resolve(options.out);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify({ platform: process.platform, helper: options.helper, args: options.args,
        at: new Date().toISOString(), passed, steps: chosen.length, totalMs: total, results }, null, 2)}\n`);
      console.log(`results: ${out}`);
    }
    await cleanup();
  }
  process.exitCode = results.length === chosen.length && results.every(row => row.ok) ? 0 : 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
