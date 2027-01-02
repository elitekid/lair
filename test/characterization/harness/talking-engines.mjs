// Fake claude and codex that hold whole conversations, for ordering and concurrency of text arriving mid-request.
// Message states, echoes and results follow a recorded Claude Code 2.1.358 run: next-priority messages are read after a tool batch,
// leftovers start another turn on the same process, and a result lists at most 64 message IDs.
// Every message an engine reads is appended to <root>/engine-log.jsonl. These fakes prove app behavior only, never a real connection.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { WORKER_FILE } from './backend.mjs';
import { makeSandbox, withSession } from './scenario.mjs';
import { enginesReady } from './stub-engines.mjs';

const COMMON = `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = path.dirname(path.dirname(fs.realpathSync(process.argv[1])));
const log = entry => fs.appendFileSync(path.join(root, 'engine-log.jsonl'), JSON.stringify({ ...entry, pid: process.pid }) + '\\n');
const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
const wait = ms => new Promise(done => setTimeout(done, ms));
// [outlive] keeps the engine working after its input closes, like one left behind by a killed app. It also runs a command in a group of its own.
let outlive = false;
const sleeper = process.platform === 'win32' ? [process.execPath, ['-e', 'setTimeout(()=>{},300000)']] : ['/bin/sleep', ['300']];
const stay = () => { outlive = true; log({ command: require('node:child_process').spawn(...sleeper, { detached: true, stdio: 'ignore' }).pid, text: '' }); };
process.stdout.on('error', () => {});
const closed = () => { if (!outlive) process.exit(0); };
// [steps=N] tool batches, [ms=N] each.
const plan = text => (text.includes('[outlive]') && stay(), { steps: Number(/\\[steps=(\\d+)\\]/.exec(text)?.[1] ?? 1), ms: Number(/\\[ms=(\\d+)\\]/.exec(text)?.[1] ?? 20) });
`;

const CLAUDE = `#!/usr/bin/env node
${COMMON}
if (process.argv[2] === '--version') { console.log('2.1.358 (Claude Code)'); process.exit(0); }
const at = process.argv.indexOf('--resume');
const session = at > 0 ? process.argv[at + 1] : crypto.randomUUID();
let waiting = [], busy = false, stopped = false;
const life = (uuid, state) => out({ type: 'command_lifecycle', command_uuid: uuid, state, session_id: session });
const textOf = message => message.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
function read(batch, run) {
  for (const message of batch) {
    life(message.uuid, 'started');
    out({ ...message, isReplay: true, session_id: session });
    log({ engine: 'claude', run, id: message.uuid, text: textOf(message) });
  }
}
// A message holding <say>…</say> is answered with that text.
const said = messages => /<say>([\\s\\S]*?)<\\/say>/.exec(messages.map(textOf).join(' '))?.[1];
const answered = new Map();
function appTool(name, args) {
  const request_id = crypto.randomUUID();
  out({ type: 'control_request', request_id, request: { subtype: 'mcp_message', server_name: 'lair_app', message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } } });
  return new Promise(done => answered.set(request_id, done));
}
async function turns() {
  if (busy) return;
  busy = true;
  while (waiting.length) {
    const run = crypto.randomUUID();
    stopped = false;
    out({ type: 'system', subtype: 'init', session_id: session, model: 'haiku', tools: [] });
    const mine = waiting.splice(0);
    read(mine, run);
    const { steps, ms } = plan(mine.map(textOf).join(' '));
    // [fresh=<text>] asks the app to start afresh after this request and send <text> first.
    const fresh = /\\[fresh=([^\\]]*)\\]/.exec(mine.map(textOf).join(' '))?.[1];
    if (fresh !== undefined) await appTool('restart_and_continue', { kind: 'user_asked', next: fresh });
    for (let step = 0; step < steps && !stopped; step++) {
      const id = 'toolu_' + crypto.randomUUID();
      out({ type: 'assistant', uuid: crypto.randomUUID(), session_id: session, parent_tool_use_id: null, message: { id: 'msg_' + crypto.randomUUID(), role: 'assistant', model: 'haiku',
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep' } }] } });
      await wait(ms);
      if (stopped) break;
      out({ type: 'user', uuid: crypto.randomUUID(), session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
      const more = waiting.splice(0);
      read(more, run);
      mine.push(...more);
    }
    if (!stopped) await wait(Math.min(ms, 20));
    const ids = mine.map(message => message.uuid).slice(0, 64);
    out({ type: 'result', subtype: stopped ? 'error_during_execution' : 'success', is_error: stopped, result: stopped ? undefined : said(mine) ?? 'done ' + mine.length, session_id: session,
      user_message_uuid: ids[0], user_message_uuids: ids, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, ...(stopped ? {} : { terminal_reason: 'completed' }) });
    for (const message of mine) life(message.uuid, stopped ? 'cancelled' : 'completed');
  }
  busy = false;
}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    const { subtype } = message.request;
    if (subtype === 'interrupt') { stopped = true; for (const item of waiting.splice(0)) life(item.uuid, 'cancelled'); }
    out({ type: 'control_response', response: { request_id: message.request_id, subtype: 'success', response: subtype === 'initialize' ? { account: { apiProvider: 'bedrock' }, models: [] } : subtype === 'interrupt' ? { still_queued: [] } : {} } });
  } else if (message.type === 'control_response') {
    log({ engine: 'claude', answer: message.response.response, text: '' });
    answered.get(message.response.request_id)?.();
  } else if (message.type === 'user') {
    life(message.uuid, 'queued');
    waiting.push(message);
    void turns();
  }
}).on('close', closed);
`;

// Codex refuses mid-run text while compacting ([compact] in the first text makes the first half of the run refuse).
const CODEX = `#!/usr/bin/env node
${COMMON}
if (process.argv[2] === '--version') { console.log('codex-cli 0.200.0'); process.exit(0); }
let thread, current;
const notify = (method, params) => out({ method, params });
async function turn(params) {
  const id = crypto.randomUUID(), text = params.input.map(item => item.text ?? '').join('');
  const { steps, ms } = plan(text);
  current = { id, compacting: text.includes('[compact]'), stopped: false };
  const mine = current;
  log({ engine: 'codex', run: id, id: params.clientUserMessageId, text });
  setImmediate(async () => {
    notify('turn/started', { threadId: thread, turn: { id, status: 'inProgress', items: [], error: null } });
    for (let step = 0; step < steps && !mine.stopped; step++) {
      if (step >= steps / 2) mine.compacting = false;
      const item = { type: 'commandExecution', id: 'call_' + step + '_' + id, command: 'sleep', cwd: process.cwd(), status: 'inProgress', commandActions: [] };
      notify('item/started', { threadId: thread, turnId: id, item });
      await wait(ms);
      notify('item/completed', { threadId: thread, turnId: id, item: { ...item, status: 'completed', aggregatedOutput: 'ok', exitCode: 0, durationMs: ms } });
    }
    current = undefined;
    if (!mine.stopped) notify('item/completed', { threadId: thread, turnId: id, item: { type: 'agentMessage', id: 'msg_' + id, text: 'done' } });
    notify('turn/completed', { threadId: thread, turn: { id, status: mine.stopped ? 'interrupted' : 'completed', items: [], error: null } });
  });
  return { turn: { id, status: 'inProgress', items: [], error: null } };
}
const answers = {
  initialize: () => ({ userAgent: 'fake' }), 'account/read': () => ({ account: null, requiresOpenaiAuth: false }), 'account/rateLimits/read': () => ({}), 'model/list': () => ({ data: [] }),
  'config/read': () => ({ config: {}, origins: {} }), 'mcpServerStatus/list': () => ({ data: [] }), 'thread/inject_items': () => ({}),
  'thread/start': () => { thread = crypto.randomUUID(); return { thread: { id: thread }, model: 'char-model' }; },
  'thread/resume': params => { thread = params.threadId; return { thread: { id: thread }, model: 'char-model' }; },
  'turn/start': turn,
  'turn/interrupt': () => { if (current) current.stopped = true; return {}; },
  'turn/steer': params => {
    if (!current || current.id !== params.expectedTurnId) throw new Error('no active turn to steer');
    if (current.compacting) throw new Error('cannot steer a compact turn');
    const text = params.input.map(item => item.text ?? '').join('');
    log({ engine: 'codex', run: current.id, id: params.clientUserMessageId, text });
    notify('item/completed', { threadId: thread, turnId: current.id, item: { type: 'userMessage', id: 'user_' + params.clientUserMessageId, clientId: params.clientUserMessageId, content: params.input } });
    return { turnId: current.id };
  },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  if (!answers[method]) { out({ id, error: { code: -32601, message: 'no' } }); return; }
  try { out({ id, result: await answers[method](params) }); }
  catch (error) { out({ id, error: { code: -32600, message: error.message } }); }
}).on('close', closed);
`;

/** Install the talking fakes at the harness engine paths before the backend starts. */
export function installTalkingEngines(root) {
  const folder = join(root, 'no-engine');
  mkdirSync(folder, { recursive: true });
  for (const [name, text] of [['claude', CLAUDE], ['codex', CODEX]]) {
    // On Windows <name>.exe is the launcher (fake-engine.rs), which runs <name>.js beside it.
    if (process.platform === 'win32') {
      writeFileSync(join(folder, `${name}.js`), text);
      copyFileSync(join(dirname(WORKER_FILE), 'fake-engine.exe'), join(folder, `${name}.exe`));
    } else {
      writeFileSync(join(folder, name), text);
      chmodSync(join(folder, name), 0o755);
    }
  }
}

/** Everything the engines read so far, in reading order. */
export function engineLog(root) {
  const file = join(root, 'engine-log.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const RUNNING = new Set(['running', 'waiting-approval', 'stopping']);

/** Copy the backend bundle with some of its number constants changed, to reach limits that would otherwise take hours. */
function tunedWorker(root, tune) {
  let text = readFileSync(WORKER_FILE, 'utf8');
  for (const [from, to] of tune) {
    assert.equal(text.split(from).length, 2, `번들에 하나만 있어야 해: ${from}`);
    text = text.replace(from, to);
  }
  // Native modules are found from the bundle's own folder.
  const file = join(dirname(WORKER_FILE), `tuned-${basename(root)}.cjs`);
  writeFileSync(file, text);
  return file;
}

/** One isolated app with a chat on the given engine. */
export async function withChat(engine, fn, { tune } = {}) {
  const sandbox = await makeSandbox();
  if (tune) sandbox.workerFile = tunedWorker(sandbox.root, tune);
  installTalkingEngines(sandbox.root);
  try {
    await withSession(async session => {
      const must = async (request, options) => {
        const response = await session.raw(request, options);
        assert.equal(response.error, undefined, `${request.kind}: ${response.error}`);
        return response.value;
      };
      await enginesReady(session);
      await must({ kind: 'set-new-chat-approval', approval: 'ask' });
      mkdirSync(join(session.root, 'work', 'proj'), { recursive: true });
      const work = realpathSync(join(session.root, 'work'));
      await must({ kind: 'set-workspace', path: work });
      const projectPath = join(work, 'proj');
      await must({ kind: 'add-project', path: projectPath });
      const chat = {
        session, must, projectPath,
        create: async () => (await must({ kind: 'create-session', projectPath, engine, model: 'char-model' })).session.id,
        send: (sessionId, text, options) => { const requestId = randomUUID(); return must({ kind: 'send', sessionId, requestId, text }, options).then(() => requestId); },
        state: async sessionId => (await must({ kind: 'snapshot', sessionId })).session,
        /** Wait until nothing runs and nothing is about to start. */
        settled: async (sessionId, limit = 30_000) => {
          for (const end = Date.now() + limit; ;) {
            const now = await chat.state(sessionId);
            if (!now.turns.some(turn => RUNNING.has(turn.status)) && !(now.queue ?? []).some(item => item.state === 'pending')) return now;
            if (Date.now() > end) assert.fail(`끝나지 않았어: ${JSON.stringify({ turns: now.turns.map(turn => [turn.status, turn.error, turn.steers?.map(steer => steer.status)]), queue: now.queue?.map(item => item.state) }).slice(0, 2000)}`);
            await pause(50);
          }
        },
      };
      await fn(chat);
    }, { sandbox });
  } finally { if (sandbox.workerFile) rmSync(sandbox.workerFile); await sandbox.remove(); }
}

/** Numbered markers in reading order. Text joined into one request still shows each marker. */
export const marks = (log, prefix) => log.flatMap(entry => [...entry.text.matchAll(new RegExp(`<${prefix}(\\d+)>`, 'g'))].map(match => Number(match[1])));
export const upTo = count => Array.from({ length: count }, (_, index) => index);

/** Every message this chat accepted was read by the engine, and its record says so. */
export function assertAllRead(state) {
  for (const turn of state.turns) {
    assert.equal(turn.status, 'completed', turn.error);
    for (const steer of turn.steers ?? []) assert.equal(steer.status, 'delivered', JSON.stringify(steer));
  }
  assert.deepEqual((state.queue ?? []).map(item => [item.text, item.state, item.heldReason]), []);
}
