// Fake Grok and fake ACP agent CLIs speaking JSON-RPC over stdio (grok-control.test.mjs and acp-control.test.mjs).
// A prompt carrying [ctl=<name>] plays one control exchange before the prompt is answered.
// These fakes prove app behavior only, never a real connection.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WORKER_FILE } from './backend.mjs';
import { makeSandbox, withSession } from './scenario.mjs';
import { pause } from './talking-engines.mjs';

const COMMON = `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = path.dirname(path.dirname(fs.realpathSync(process.argv[1])));
const out = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const inbox = [], watchers = [];
function heard(message) {
  inbox.push(message);
  for (const watcher of watchers.filter(item => item.match(message))) { watchers.splice(watchers.indexOf(watcher), 1); watcher.done(message); }
}
const next = match => new Promise(done => { const found = inbox.find(match); if (found) done(found); else watchers.push({ match, done }); });
const responseTo = id => message => !message.method && message.id === id;
const cancelled = message => message.method === 'session/cancel';
let session;
const update = body => out({ method: 'session/update', params: { sessionId: session, update: body } });
const say = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const OPTIONS = [{ optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }, { optionId: 'reject-always', name: 'Always reject', kind: 'reject_always' }];
function ask(id, toolCall, options = OPTIONS, sessionId = session) {
  out({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
  return next(responseTo(id));
}
const mark = (text, name) => [...text.matchAll(new RegExp('\\\\[' + name + '=([a-z_-]+)\\\\]', 'g'))].at(-1)?.[1];
const promptText = params => params.prompt.map(block => block.text ?? '').join('');
process.stdout.on('error', () => {});
function serve(answers, record) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
    const message = JSON.parse(line);
    record(line, message);
    heard(message);
    const { id, method, params } = message;
    if (id === undefined || !method) return;
    if (!answers[method]) { out({ id, error: { code: -32601, message: 'no' } }); return; }
    try { out({ id, result: await answers[method](params) }); }
    catch (error) { out({ id, error: { code: -32000, message: error.message } }); }
  }).on('close', () => process.exit(0));
}
`;

// Only processes that read a [ctl=…] prompt are kept in <root>/grok-stdin.jsonl, their earlier lines included.
// Status checks and usage reads start other processes of this file.
const GROK = `#!/usr/bin/env node
${COMMON}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('grok 1.0.46'); process.exit(0); }
if (args.includes('models')) { console.log('* char-model (default)'); process.exit(0); }
if (!args.includes('stdio')) process.exit(1);
const early = [];
let recording = false;
const keep = line => fs.appendFileSync(path.join(root, 'grok-stdin.jsonl'), JSON.stringify({ pid: process.pid, line }) + '\\n');
function record(line, message) {
  if (!recording && message.method === 'session/prompt' && line.includes('[ctl=')) { recording = true; early.splice(0).forEach(keep); }
  if (recording) keep(line); else early.push(line);
}
const meta = { 'x.ai/tool': { name: 'run_terminal_command' } };
const tool = (sessionUpdate, toolCallId, status, command) => update({ sessionUpdate, toolCallId, status, kind: 'execute', rawInput: { command }, _meta: meta });
const callOf = id => ({ toolCallId: 'tool-' + id, kind: 'execute', rawInput: { command: 'echo ' + id }, _meta: meta });
// One call that asks first and then reports how it ended.
async function permitted(id) {
  tool('tool_call', 'tool-' + id, 'pending', 'echo ' + id);
  const reply = await ask(id, callOf(id));
  tool('tool_call_update', 'tool-' + id, reply.result.outcome.optionId === 'allow-once' ? 'completed' : 'failed', 'echo ' + id);
}
const end = stopReason => ({ stopReason });
const controls = {
  'approve-twice': async () => {
    await permitted('ctl-accept');
    await permitted('ctl-decline');
    await ask('ctl-forever', callOf('ctl-forever'), [OPTIONS[0], OPTIONS[2]]);
    return end('end_turn');
  },
  'one-approval': async () => { await permitted('ctl-accept'); return end('end_turn'); },
  'deny-then-cancelled': async () => { await permitted('ctl-decline'); return end('cancelled'); },
  cancelled: async () => { say('partial'); return end('cancelled'); },
  'stop-approval': async () => {
    const waiting = ask('ctl-waiting', callOf('ctl-waiting'));
    await next(cancelled);
    await ask('ctl-late', callOf('ctl-late'));
    await waiting;
    return end('cancelled');
  },
  // The work was already finished when the cancel arrived.
  'cross-stop': async () => { await next(cancelled); say('crossed'); return end('end_turn'); },
  'stop-cancelled': async () => { await next(cancelled); return end('cancelled'); },
  // A tool that needs approval runs without asking. The answer after the cancel is an ordinary end_turn.
  violation: async () => {
    tool('tool_call', 'tool-unasked', 'in_progress', 'echo unasked');
    await next(cancelled);
    return end('end_turn');
  },
};
const state = () => ({ models: { currentModelId: 'char-model', availableModels: [{ modelId: 'char-model', name: 'Char Model' }] } });
serve({
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, _meta: { modelState: state().models } }),
  'session/new': () => { session = crypto.randomUUID(); return { sessionId: session, ...state() }; },
  'session/load': params => { session = params.sessionId; return state(); },
  'session/set_model': () => ({}),
  'session/set_mode': () => ({}),
  'session/prompt': params => {
    const control = mark(promptText(params), 'ctl');
    return control ? controls[control]() : end('end_turn');
  },
}, record);
`;

// Every line is kept in <root>/acp-stdin.jsonl.
const AGENT = `#!/usr/bin/env node
${COMMON}
const record = line => fs.appendFileSync(path.join(root, 'acp-stdin.jsonl'), JSON.stringify({ pid: process.pid, line }) + '\\n');
const shell = id => ({ toolCallId: 'tool-' + id, kind: 'execute', title: 'Shell', rawInput: { command: 'echo ' + id } });
const call = (id, extra) => ({ toolCallId: 'tool-' + id, ...extra });
// How the prompt is answered, chosen by [then=<how>].
function finish(then) {
  if (then === 'exit') process.exit(0);
  if (then === 'silent') return new Promise(() => {});
  if (then === 'error') throw new Error('ctl prompt failed');
  return then === 'none' ? {} : { stopReason: then };
}
const done = () => { say('done'); return { stopReason: 'end_turn' }; };
const controls = {
  'approve-twice': async () => {
    await ask('ctl-accept', shell('ctl-accept'));
    await ask('ctl-decline', shell('ctl-decline'));
    await ask('ctl-cancel', shell('ctl-cancel'));
    return done();
  },
  'one-approval': async () => { await ask('ctl-accept', shell('ctl-accept')); return done(); },
  'always-only': async () => {
    const always = [OPTIONS[0], OPTIONS[3]];
    await ask('ctl-accept', shell('ctl-accept'), always);
    await ask('ctl-decline', shell('ctl-decline'), always);
    return done();
  },
  edit: async () => {
    await ask('ctl-edit', call('ctl-edit', { kind: 'edit', title: 'Edit a file', locations: [{ path: '/ctl/outside.txt' }], rawInput: { path: '/ctl/outside.txt' } }));
    return done();
  },
  'auto-read': async () => {
    await ask('ctl-read', call('ctl-read', { kind: 'read', title: 'Read', locations: [{ path: '/ctl/outside.txt' }] }));
    await ask('ctl-search', call('ctl-search', { kind: 'search', title: 'Search' }));
    // The kind arrives only in the earlier notification.
    update({ sessionUpdate: 'tool_call', toolCallId: 'tool-ctl-earlier', kind: 'read', title: 'Read', status: 'pending' });
    await ask('ctl-earlier', call('ctl-earlier', { title: 'Read' }));
    return done();
  },
  'app-tool': async () => {
    await ask('ctl-app', call('ctl-app', { title: 'mcp__lair_app__delegate', rawInput: {} }));
    out({ id: 'ctl-identity', method: 'session/request_permission', params: { sessionId: session, toolCall: call('ctl-identity', { title: 'Tool', rawInput: {} }), options: OPTIONS,
      _meta: { mcpToolIdentity: { serverName: 'lair_app', toolName: 'delegate' } } } });
    await next(responseTo('ctl-identity'));
    await ask('ctl-lookalike', call('ctl-lookalike', { title: 'mcp__lair_app__delegate_extra', rawInput: {} }));
    return done();
  },
  guards: async () => {
    await ask('ctl-foreign', shell('ctl-foreign'), OPTIONS, 'another-session');
    for (const [id, method] of [['ctl-terminal', 'terminal/create'], ['ctl-file', 'fs/read_text_file']]) {
      out({ id, method, params: { sessionId: session, path: 'a.txt' } });
      await next(responseTo(id));
    }
    return done();
  },
  'stop-approval': async text => {
    const waiting = ask('ctl-waiting', shell('ctl-waiting'));
    await next(cancelled);
    await ask('ctl-late', shell('ctl-late'));
    await waiting;
    return finish(mark(text, 'then'));
  },
  stop: async text => { await next(cancelled); return finish(mark(text, 'then')); },
  end: async text => { say('answer'); return finish(mark(text, 'then')); },
};
const state = () => ({ modes: { currentModeId: 'kiro_default', availableModes: [{ id: 'kiro_default' }] } });
serve({
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: {} } }),
  'session/new': () => { session = 'acp-' + crypto.randomUUID(); return { sessionId: session, ...state() }; },
  'session/load': params => { session = params.sessionId; return state(); },
  'session/set_model': () => ({}),
  'session/set_mode': () => ({}),
  'session/set_config_option': () => ({}),
  'session/prompt': params => {
    const text = promptText(params), control = mark(text, 'ctl');
    return control ? controls[control](text) : done();
  },
}, record);
`;

/** Install one fake at the harness engine path and return the path that starts it. */
export function install(root, name, text) {
  const folder = join(root, 'no-engine');
  mkdirSync(folder, { recursive: true });
  // On Windows <name>.exe is the launcher (fake-engine.rs), which runs <name>.js beside it.
  if (process.platform === 'win32') {
    writeFileSync(join(folder, `${name}.js`), text);
    copyFileSync(join(dirname(WORKER_FILE), 'fake-engine.exe'), join(folder, `${name}.exe`));
    return join(folder, `${name}.exe`);
  }
  writeFileSync(join(folder, name), text);
  chmodSync(join(folder, name), 0o755);
  return join(folder, name);
}

/** The fake ACP agent, installed as kiro. */
export const installAcpAgent = root => install(root, 'kiro', AGENT);

/** Stdin lines the named fake kept, parsed, in reading order per process. */
export function received(root, engine) {
  const file = join(root, `${engine}-stdin.jsonl`);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const entry = JSON.parse(line);
    return { pid: entry.pid, message: JSON.parse(entry.line) };
  }) : [];
}

export async function until(check, what, limit = 30_000) {
  for (const end = Date.now() + limit; ; await pause(20)) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, what);
  }
}

const RUNNING = new Set(['running', 'waiting-approval', 'stopping']);

/** One isolated app with the fake grok, ready for a chat. */
export async function withGrok(fn, { approval = 'ask' } = {}) {
  const sandbox = await makeSandbox();
  install(sandbox.root, 'grok', GROK);
  try {
    await withSession(async session => {
      const must = async request => {
        const response = await session.raw(request);
        assert.equal(response.error, undefined, `${request.kind}: ${response.error}`);
        return response.value;
      };
      let grok;
      await until(async () => (grok = (await session.raw({ kind: 'snapshot' })).value?.engines?.grok)?.state === 'ready', '가짜 grok 이 준비되지 않았어.', 20_000)
        .catch(error => assert.fail(`${error.message} ${grok?.state} ${grok?.detail}`));
      await must(approval === 'full' ? { kind: 'set-new-chat-approval', approval, consent: true, by: 'ctl' } : { kind: 'set-new-chat-approval', approval });
      mkdirSync(join(session.root, 'work', 'proj'), { recursive: true });
      const work = realpathSync(join(session.root, 'work'));
      await must({ kind: 'set-workspace', path: work });
      const projectPath = join(work, 'proj');
      await must({ kind: 'add-project', path: projectPath });
      const chat = {
        session, must, projectPath,
        create: async () => (await must({ kind: 'create-session', projectPath, engine: 'grok', model: 'char-model' })).session.id,
        send: (sessionId, text) => must({ kind: 'send', sessionId, requestId: randomUUID(), text }),
        state: async sessionId => (await must({ kind: 'snapshot', sessionId })).session,
        /** Wait until nothing runs and nothing is about to start. */
        settled: async sessionId => {
          let now;
          await until(async () => {
            now = await chat.state(sessionId);
            return !now.turns.some(turn => RUNNING.has(turn.status)) && !(now.queue ?? []).some(item => item.state === 'pending');
          }, '요청이 끝나지 않았어.').catch(error => assert.fail(`${error.message} ${JSON.stringify(now?.turns.map(turn => [turn.status, turn.error])).slice(0, 2000)}`));
          return now;
        },
      };
      await fn(chat);
    }, { sandbox });
  } finally { await sandbox.remove(); }
}
