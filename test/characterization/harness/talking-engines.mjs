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

// [ctl=<name>] plays one control protocol exchange before the request's result (claude-control.test.mjs).
// From the first such prompt on, every line read from stdin is kept in <root>/claude-stdin.jsonl, earlier lines of that process included.
const CLAUDE_CONTROL = `
const early = [], inbox = [], watchers = [];
let recording = false, holdRules = false;
const record = line => fs.appendFileSync(path.join(root, 'claude-stdin.jsonl'), JSON.stringify({ pid: process.pid, line }) + '\\n');
function heard(line, message) {
  const text = message.type === 'user' ? textOf(message) : undefined;
  if (!recording && text?.includes('[ctl=')) { recording = true; early.splice(0).forEach(record); }
  if (recording) record(line); else early.push(line);
  if (text !== undefined) holdRules = /\\[ctl=(hold|late)-rules\\]/.test(text);
  inbox.push(message);
  for (const watcher of watchers.filter(item => item.match(message))) { watchers.splice(watchers.indexOf(watcher), 1); watcher.done(message); }
}
const next = match => new Promise(done => { const found = inbox.find(match); if (found) done(found); else watchers.push({ match, done }); });
const nth = async (match, count) => { await next(message => match(message) && inbox.filter(match).length >= count); return inbox.filter(match)[count - 1]; };
const responseTo = id => message => message.type === 'control_response' && message.response.request_id === id;
const requestOf = subtype => message => message.type === 'control_request' && message.request.subtype === subtype;
const request = (request_id, body) => out({ type: 'control_request', request_id, request: body });
const approve = (id, tool_name, input) => request(id, { subtype: 'can_use_tool', tool_name, input, tool_use_id: 'toolu_' + id });
// An unsupported request is answered by the app at once, so its answer marks how far the app has read.
async function probe() { const id = crypto.randomUUID(); request(id, { subtype: 'lair_probe' }); await next(responseTo(id)); }
// The second probe is written after the first answer, so whatever the earlier lines queued in the app has run.
async function drain() { await probe(); await probe(); }
function mcpTool(id, name, args) {
  request(id, { subtype: 'mcp_message', server_name: 'lair_app', message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  return next(responseTo(id));
}
const controls = {
  plain: async () => {},
  'approve-twice': async () => {
    for (const id of ['ctl-accept', 'ctl-decline']) { approve(id, 'Bash', { command: 'echo ' + id }); await next(responseTo(id)); }
    await drain();
  },
  'cancel-approval': async () => {
    approve('ctl-cancel', 'Bash', { command: 'echo ctl-cancel' });
    await drain();
    out({ type: 'control_cancel_request', request_id: 'ctl-cancel' });
    await drain();
  },
  // The app ends the run on the second copy and closes this input.
  duplicate: async () => {
    const send = () => approve('ctl-twice', 'Bash', { command: 'echo ctl-twice' });
    send();
    await drain();
    send();
    await new Promise(() => {});
  },
  question: async () => {
    approve('ctl-question', 'AskUserQuestion', { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false,
      options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }] });
    await next(responseTo('ctl-question'));
    await drain();
  },
  'stop-approval': async () => {
    approve('ctl-waiting', 'Bash', { command: 'echo ctl-waiting' });
    await next(requestOf('interrupt'));
    await drain();
  },
  // The cards below are used by approval-answer.test.mjs.
  // A question that is never answered by the app when the run stops.
  'stop-question': async () => {
    approve('ctl-question', 'AskUserQuestion', { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false,
      options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }] });
    await next(requestOf('interrupt'));
    await drain();
  },
  // The same shell command asked twice in one request.
  'same-command': async () => {
    for (const id of ['ctl-first', 'ctl-second']) { approve(id, 'Bash', { command: 'echo ctl-same' }); await next(responseTo(id)); }
    await drain();
  },
  // A tool that is neither a shell nor a file tool: the card is a command without the repeat mark.
  'other-tool': async () => {
    approve('ctl-other', 'CtlOther', { value: 'one' });
    await next(responseTo('ctl-other'));
    await drain();
  },
  // Two calls of one MCP tool through the app gateway.
  'mcp-twice': async () => {
    await mcpTool('ctl-find', 'mcp_find', { server: 'Ctl Echo', tool: 'echo' });
    for (const id of ['ctl-call-one', 'ctl-call-two']) await mcpTool(id, 'mcp_call', { server: 'Ctl Echo', tool: 'echo', arguments: {} });
    await drain();
  },
  // The result of the app tool is reported only after the app has answered one more request.
  'stop-tool': async () => {
    await mcpTool('ctl-find', 'mcp_find', { server: 'Ctl Hold', tool: 'hold' });
    const input = { server: 'Ctl Hold', tool: 'hold', arguments: {} };
    out({ type: 'assistant', uuid: crypto.randomUUID(), session_id: session, parent_tool_use_id: null, message: { id: 'msg_' + crypto.randomUUID(), role: 'assistant', model: 'haiku',
      content: [{ type: 'tool_use', id: 'toolu_ctl_hold', name: 'mcp__lair_app__mcp_call', input }] } });
    await mcpTool('ctl-call', 'mcp_call', input);
    await probe();
    out({ type: 'user', uuid: crypto.randomUUID(), session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ctl_hold', content: 'stopped' }] } });
    await next(requestOf('interrupt'));
    await drain();
  },
  // The two below are used by approval-route.test.mjs.
  // The test writes the tool calls to <root>/ctl-asks.json as [[id, tool, input], …]. Each is asked after the previous answer.
  asks: async () => {
    for (const [id, tool, input] of JSON.parse(fs.readFileSync(path.join(root, 'ctl-asks.json'), 'utf8'))) {
      approve(id, tool, input);
      await next(responseTo(id));
    }
    await drain();
  },
  // A command card whose run stays in stopping after the interrupt until the test writes <root>/ctl-release.
  'held-stop': async () => {
    approve('ctl-waiting', 'Bash', { command: 'echo ctl-waiting' });
    await next(requestOf('interrupt'));
    while (!fs.existsSync(path.join(root, 'ctl-release'))) await wait(10);
    await drain();
  },
  // The work was already finished when the interrupt arrived, so the result is an ordinary completed one.
  'cross-stop': async () => { await next(requestOf('interrupt')); stopped = false; },
  'hold-rules': async () => { await next(requestOf('get_context_usage')); },
  // Answer the earlier request's rule query and repeat its result while the next request runs.
  'late-rules': async () => {
    const old = await nth(requestOf('get_context_usage'), 1), current = await nth(requestOf('get_context_usage'), 2);
    const files = (asked, name) => out({ type: 'control_response', response: { subtype: 'success', request_id: asked.request_id,
      response: { memoryFiles: [{ path: path.join(root, name), type: 'Project' }] } } });
    files(old, 'stale.md');
    await drain();
    files(current, 'fresh.md');
    await drain();
    files(old, 'stale.md');
    await drain();
    const first = inbox.find(message => message.type === 'user').uuid;
    out({ type: 'result', subtype: 'success', is_error: false, result: 'stale', session_id: session, user_message_uuid: first, user_message_uuids: [first],
      usage: { input_tokens: 100, output_tokens: 10 }, terminal_reason: 'completed' });
  },
};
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
${CLAUDE_CONTROL}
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
    const control = /\\[ctl=([a-z-]+)\\]/.exec(mine.map(textOf).join(' '))?.[1];
    if (control) await controls[control]();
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
  heard(line, message);
  if (message.type === 'control_request') {
    const { subtype } = message.request;
    if (subtype === 'get_context_usage' && holdRules) return;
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

// [ctl=<name>] in a turn/start text plays one app-server control exchange in place of the usual turn (codex-control.test.mjs).
// From the first such turn on, every line read from stdin is kept in <root>/codex-stdin.jsonl, earlier lines of that process included.
const CODEX_CONTROL = `
const early = [], inbox = [], watchers = [];
let recording = false, lastTurn, lateSteer;
const record = line => fs.appendFileSync(path.join(root, 'codex-stdin.jsonl'), JSON.stringify({ pid: process.pid, line }) + '\\n');
function heard(line, message) {
  if (!recording && message.method === 'turn/start' && line.includes('[ctl=')) { recording = true; early.splice(0).forEach(record); }
  if (recording) record(line); else early.push(line);
  inbox.push(message);
  for (const watcher of watchers.filter(item => item.match(message))) { watchers.splice(watchers.indexOf(watcher), 1); watcher.done(message); }
}
const next = match => new Promise(done => { const found = inbox.find(match); if (found) done(found); else watchers.push({ match, done }); });
const responseTo = id => message => !message.method && message.id === id;
const interruptOf = turnId => message => message.method === 'turn/interrupt' && message.params.turnId === turnId;
const ask = (id, [method, params]) => out({ id, method, params });
async function answered(id, request) { ask(id, request); await next(responseTo(id)); }
// An unsupported request is answered by the app at once, so its answer marks how far the app has read.
const probe = () => answered(crypto.randomUUID(), ['lair/probe', {}]);
// The second probe is written after the first answer, so whatever the earlier lines queued in the app has run.
async function drain() { await probe(); await probe(); }

const commandAsk = (id, turnId) => ['item/commandExecution/requestApproval', { threadId: thread, turnId, itemId: 'item-' + id, command: 'echo ' + id, cwd: process.cwd() }];
const fileAsk = (itemId, turnId) => ['item/fileChange/requestApproval', { threadId: thread, turnId, itemId }];
const permissionsAsk = turnId => ['item/permissions/requestApproval', { threadId: thread, turnId, itemId: 'permissions', permissions: { network: { enabled: true }, fileSystem: null } }];
const questionAsk = (turnId, isSecret = false) => ['item/tool/requestUserInput', { threadId: thread, turnId, itemId: 'ask', questions: [{ id: 'q1', header: 'Pick', question: 'Which one?', isSecret,
  options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }] }];
const elicitAsk = turnId => ['mcpServer/elicitation/request', { threadId: thread, turnId, serverName: 'ctl-server', mode: 'form', message: 'Your name?',
  requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } }];
const toolAsk = (turnId, tool) => ['item/tool/call', { threadId: thread, turnId, callId: 'call-' + tool, tool, arguments: {} }];

const say = (turnId, text) => notify('item/completed', { threadId: thread, turnId, item: { type: 'agentMessage', id: 'msg_' + turnId, text } });
const end = (turnId, status, error) => notify('turn/completed', { threadId: thread, turn: { id: turnId, status, items: [], error: error ?? null } });
const complete = (turnId, text) => { say(turnId, text); end(turnId, 'completed'); };
const errorEvent = (turnId, willRetry, message, codexErrorInfo) => notify('error', { threadId: thread, turnId, willRetry, error: { message, codexErrorInfo } });

// These shape the turn/start response itself, so no turn/started is written for them unless they do it.
const starts = {
  // The response and the turn ID wait until the test writes <root>/ctl-release.
  'hold-turn': async ({ id, response, begin }) => {
    while (!fs.existsSync(path.join(root, 'ctl-release'))) await wait(10);
    setImmediate(async () => { begin(); await next(interruptOf(id)); end(id, 'interrupted'); });
    return response;
  },
  // The turn is over before turn/start is answered.
  'complete-first': ({ id, response, begin }) => { begin(); complete(id, 'early'); return response; },
  // The previous turn's completion is repeated before this turn's ID is known.
  'stale-completion': ({ previous, response }) => { end(previous, 'completed'); return response; },
};
// These run after turn/start is answered and turn/started is written. steer-* turns are ended by the turn/steer handler.
const controls = {
  plain: async ({ id, reply }) => complete(id, reply),
  'approve-twice': async ({ id }) => {
    for (const call of ['ctl-accept', 'ctl-decline']) await answered(call, commandAsk(call, id));
    await drain();
    complete(id, 'done');
  },
  'file-approvals': async ({ id }) => {
    for (const call of ['ctl-accept', 'ctl-decline']) {
      const item = { type: 'fileChange', id: 'patch-' + call, status: 'inProgress', changes: [{ path: path.join(process.cwd(), call + '.txt'), kind: { type: 'add' }, diff: '+ctl' }] };
      notify('item/started', { threadId: thread, turnId: id, item });
      await answered(call, fileAsk(item.id, id));
      notify('item/completed', { threadId: thread, turnId: id, item: { ...item, status: call === 'ctl-accept' ? 'completed' : 'declined' } });
    }
    await drain();
    complete(id, 'done');
  },
  resolved: async ({ id }) => {
    for (const [call, request] of [['ctl-resolved', commandAsk('ctl-resolved', id)], ['ctl-resolved-elicit', elicitAsk(id)]]) {
      ask(call, request);
      await drain();
      notify('serverRequest/resolved', { threadId: thread, requestId: call });
      await drain();
    }
    complete(id, 'done');
  },
  // The app ends the run on the second copy and closes this input.
  duplicate: async ({ id }) => {
    ask('ctl-twice', commandAsk('ctl-twice', id));
    await drain();
    ask('ctl-twice', commandAsk('ctl-twice', id));
  },
  permissions: async ({ id }) => {
    await answered('ctl-permissions', permissionsAsk(id));
    complete(id, 'done');
  },
  question: async ({ id }) => {
    await answered('ctl-question', questionAsk(id));
    await answered('ctl-question-declined', questionAsk(id));
    await answered('ctl-question-secret', questionAsk(id, true));
    await drain();
    complete(id, 'done');
  },
  // One byte of this line is not UTF-8. Node reads it as U+FFFD.
  'broken-bytes': async ({ id }) => {
    const [method, params] = questionAsk(id);
    params.questions[0].question = 'Which @?';
    const line = Buffer.from(JSON.stringify({ id: 'ctl-broken', method, params }) + '\\n');
    line[line.indexOf('@')] = 0xff;
    process.stdout.write(line);
    await next(responseTo('ctl-broken'));
    await drain();
    complete(id, 'done');
  },
  // A numeric request ID must come back as a number.
  elicit: async ({ id }) => {
    await answered(7, elicitAsk(id));
    await drain();
    complete(id, 'done');
  },
  // Two tool requests in a row, so the run stays open after the first answer (approval-route.test.mjs).
  'elicit-twice': async ({ id }) => {
    await answered(7, elicitAsk(id));
    await answered(8, elicitAsk(id));
    await drain();
    complete(id, 'done');
  },
  'elicit-left': async ({ id }) => {
    ask('ctl-left', elicitAsk(id));
    await drain();
    complete(id, 'done');
    // The answer to a request sent to the now idle connection marks that the app has read the completion.
    await answered('ctl-left-after', ['lair/probe', {}]);
  },
  'stop-approval': async ({ id }) => {
    ask('ctl-waiting', commandAsk('ctl-waiting', id));
    await next(interruptOf(id));
    ask('ctl-late-approval', commandAsk('ctl-late-approval', id));
    ask('ctl-late-question', questionAsk(id));
    ask('ctl-late-elicit', elicitAsk(id));
    await drain();
    end(id, 'interrupted');
  },
  'stop-elicit': async ({ id }) => {
    ask(9, elicitAsk(id));
    await next(interruptOf(id));
    await drain();
    end(id, 'interrupted');
  },
  // The work was already finished when the interrupt arrived, so the turn completes as usual.
  'cross-stop': async ({ id }) => { await next(interruptOf(id)); complete(id, 'crossed'); },
  idle: async ({ id }) => {
    complete(id, 'done');
    ask('idle-command', commandAsk('idle-command', id));
    ask('idle-file', fileAsk('patch-idle', id));
    ask('idle-permissions', permissionsAsk(id));
    ask('idle-tool', toolAsk(id, 'browser_open'));
    ask('idle-elicit', elicitAsk(id));
    ask('idle-question', questionAsk(id));
    ask('idle-unknown', ['lair/probe', {}]);
  },
  'app-tool': async ({ id }) => {
    await answered('ctl-tool-missing', toolAsk(id, 'ctl_missing'));
    await answered('ctl-tool-open', toolAsk(id, 'browser_open'));
    ask('ctl-tool-open', toolAsk(id, 'browser_open'));
    await drain();
    complete(id, 'done');
  },
  failed: async ({ id }) => end(id, 'failed', { message: 'ctl sandbox failed', codexErrorInfo: 'sandboxError' }),
  'final-error': async ({ id }) => { errorEvent(id, false, 'ctl context is full', 'contextWindowExceeded'); complete(id, 'partial'); },
  'passing-errors': async ({ id }) => {
    errorEvent(id, true, 'ctl retried', 'contextWindowExceeded');
    errorEvent(id, false, 'ctl not retained', 'unauthorized');
    complete(id, 'kept');
  },
  // Events of the previous turn arrive while this one runs on the same connection.
  'late-events': async ({ id, previous }) => {
    notify('item/agentMessage/delta', { threadId: thread, turnId: previous, itemId: 'msg_late', delta: 'stale delta' });
    say(previous, 'stale message');
    errorEvent(previous, false, 'ctl stale error', 'contextWindowExceeded');
    await answered('ctl-old-elicit', elicitAsk(previous));
    await drain();
    complete(id, 'two');
  },
  'late-completion': async ({ previous }) => end(previous, 'completed'),
  'late-approval': async ({ previous }) => ask('ctl-old-approval', commandAsk('ctl-old-approval', previous)),
};
function controlled(name, mine, previous, text) {
  mine.ctl = name;
  const id = mine.id, response = { turn: { id, status: 'inProgress', items: [], error: null } };
  const begin = () => notify('turn/started', { threadId: thread, turn: response.turn });
  if (starts[name]) return starts[name]({ id, previous, response, begin });
  const reply = /<say>([\\s\\S]*?)<\\/say>/.exec(text)?.[1] ?? 'done';
  setImmediate(async () => { begin(); await controls[name]?.({ id, previous, reply }); });
  return response;
}
// The completion is written before the answer to turn/steer, which is accepted, refused or withheld until the next turn starts.
function crossingSteer(params) {
  const mine = current;
  current = undefined;
  complete(mine.id, 'crossed');
  if (mine.ctl === 'steer-rejected') throw new Error('the turn has already completed');
  if (mine.ctl === 'steer-silent') return new Promise(done => { lateSteer = () => done({ turnId: mine.id }); });
  return { turnId: mine.id };
}
`;

// Codex refuses mid-run text while compacting ([compact] in the first text makes the first half of the run refuse).
const CODEX = `#!/usr/bin/env node
${COMMON}
if (process.argv[2] === '--version') { console.log('codex-cli 0.200.0'); process.exit(0); }
let thread, current;
const notify = (method, params) => out({ method, params });
${CODEX_CONTROL}
async function turn(params) {
  const id = crypto.randomUUID(), text = params.input.map(item => item.text ?? '').join('');
  const { steps, ms } = plan(text);
  current = { id, compacting: text.includes('[compact]'), stopped: false };
  const mine = current;
  log({ engine: 'codex', run: id, id: params.clientUserMessageId, text });
  lateSteer?.();
  lateSteer = undefined;
  const previous = lastTurn;
  lastTurn = id;
  const control = [...text.matchAll(/\\[ctl=([a-z-]+)\\]/g)].at(-1)?.[1];
  if (control) return controlled(control, mine, previous, text);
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
    if (current?.ctl?.startsWith('steer-')) return crossingSteer(params);
    if (!current || current.id !== params.expectedTurnId) throw new Error('no active turn to steer');
    if (current.compacting) throw new Error('cannot steer a compact turn');
    const text = params.input.map(item => item.text ?? '').join('');
    log({ engine: 'codex', run: current.id, id: params.clientUserMessageId, text });
    notify('item/completed', { threadId: thread, turnId: current.id, item: { type: 'userMessage', id: 'user_' + params.clientUserMessageId, clientId: params.clientUserMessageId, content: params.input } });
    return { turnId: current.id };
  },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line);
  heard(line, message);
  const { id, method, params } = message;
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

/** Stdin lines of the fake claude processes that saw a [ctl=…] prompt, parsed, in reading order per process. */
export function claudeReceived(root) {
  const file = join(root, 'claude-stdin.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const entry = JSON.parse(line);
    return { pid: entry.pid, message: JSON.parse(entry.line) };
  }) : [];
}

/** Stdin lines of the fake codex processes that saw a [ctl=…] turn, parsed, in reading order per process. */
export function codexReceived(root) {
  const file = join(root, 'codex-stdin.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const entry = JSON.parse(line);
    return { pid: entry.pid, message: JSON.parse(entry.line) };
  }) : [];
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
