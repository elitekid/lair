// The Claude stream-json control protocol as the app speaks it today: what the screen shows and what the fake claude reads on stdin.
// The [ctl=…] exchanges are in harness/talking-engines.mjs. They prove app behavior only, never a real connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeReceived, engineLog, pause, withChat } from './harness/talking-engines.mjs';

// A new data folder gives the engine English instructions.
const DECLINED = 'The user declined this action. Do not retry the same action; proceed without it or ask the user.';

// A stdio MCP server that lists one tool and never answers its call. The marker file tells that the call arrived.
const HOLD_SERVER = `const fs = require('node:fs');
const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') out({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ctl-hold', version: '1' } } });
  else if (method === 'tools/list') out({ jsonrpc: '2.0', id, result: { tools: [{ name: 'hold', description: 'Never answers.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } });
  else if (method === 'tools/call') fs.writeFileSync(process.argv[2], 'called');
}).on('close', () => process.exit(0));
`;

async function until(check, what, limit = 30_000) {
  for (const end = Date.now() + limit; ; await pause(20)) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, what);
  }
}

const lines = chat => claudeReceived(chat.session.root).map(entry => entry.message);
const responsesTo = (read, id) => read.filter(message => message.type === 'control_response' && message.response.request_id === id);
const interrupts = read => read.filter(message => message.type === 'control_request' && message.request.subtype === 'interrupt').map(message => message.request);
const INTERRUPT = { subtype: 'interrupt', cancel_queued: true };
const answerLine = (id, response) => ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });

const pendingApproval = (chat, sessionId, seen = []) => until(async () => {
  const turn = (await chat.state(sessionId)).turns.at(-1);
  const approval = turn?.approvals?.find(item => item.status === 'pending' && !seen.includes(item.id));
  return approval && { turn, approval };
}, '승인 카드가 열리지 않았어.');

const respond = (chat, sessionId, { turn, approval }, extra) => chat.must({ kind: 'respond-approval', sessionId, turnId: turn.id,
  attemptId: approval.attemptId, approvalId: approval.id, ...extra });

const statuses = turn => (turn.approvals ?? []).map(item => item.status);

test('승인하면 원래 입력으로 허용하고, 거절하면 거절 글을 돌려준다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=approve-twice] [steps=0]');
    const first = await pendingApproval(chat, id);
    assert.deepEqual([first.turn.status, first.approval.kind, first.approval.command], ['waiting-approval', 'command', 'echo ctl-accept']);
    await respond(chat, id, first, { decision: 'accept' });
    const second = await pendingApproval(chat, id, [first.approval.id]);
    assert.equal(second.approval.command, 'echo ctl-decline');
    await respond(chat, id, second, { decision: 'decline' });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-accept'), [answerLine('ctl-accept', { behavior: 'allow', updatedInput: { command: 'echo ctl-accept' } })]);
    assert.deepEqual(responsesTo(read, 'ctl-decline'), [answerLine('ctl-decline', { behavior: 'deny', message: DECLINED })]);
  });
});

test('엔진이 승인 요청을 거두면 카드는 만료되고 아무 답도 보내지 않은 채 이어 간다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=cancel-approval] [steps=0]');
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['expired']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-cancel'), []);
    assert.deepEqual(interrupts(read), []);
  });
});

test('같은 번호의 승인 요청이 다시 오면 답 없이 끝내고 결과를 확인 필요로 둔다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=duplicate] [steps=0]');
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['unknown', ['expired']]);
    assert.match(turn.error, /같은 Claude 승인 요청이 다시 도착했어/);
    assert.equal(turn.errorI18n?.key, 'wireEngine.claude.endUnknown');
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-twice'), []);
    assert.deepEqual(interrupts(read), []);
  });
});

test('질문에 답하면 원래 질문에 답을 붙여 허용한다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=question] [steps=0]');
    const asked = await pendingApproval(chat, id);
    const questions = [{ question: 'Which one?', header: 'Pick', multiSelect: false,
      options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }];
    assert.deepEqual([asked.turn.status, asked.approval.kind], ['waiting-approval', 'question']);
    assert.deepEqual(asked.approval.questions, questions);
    await respond(chat, id, asked, { decision: 'accept', answers: { 'Which one?': 'B' } });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted']]);
    assert.deepEqual(responsesTo(lines(chat), 'ctl-question'),
      [answerLine('ctl-question', { behavior: 'allow', updatedInput: { questions, answers: { 'Which one?': 'B' } } })]);
  });
});

test('승인을 기다리는 중에 중단하면 승인은 만료되고 중단 요청은 한 번만 간다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=stop-approval] [steps=0]');
    await pendingApproval(chat, id);
    await chat.must({ kind: 'stop', sessionId: id });
    await chat.must({ kind: 'stop', sessionId: id });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-waiting'), []);
    assert.deepEqual(interrupts(read), [INTERRUPT]);
  });
});

test('앱 도구가 도는 중에 중단하면 도구 답을 보내고 결과가 보고된 뒤에 중단을 요청한다', async () => {
  await withChat('claude', async chat => {
    const script = join(chat.session.root, 'ctl-hold.cjs');
    const called = join(chat.session.root, 'ctl-hold-called');
    writeFileSync(script, HOLD_SERVER);
    await chat.must({ kind: 'mcp-save', server: { label: 'Ctl Hold', enabled: true, transport: { kind: 'stdio', command: process.execPath, args: [script, called] },
      env: [], headers: [], scope: { kind: 'all' }, engines: { claude: true, codex: false, grok: false }, defaultPolicy: 'allow' } });
    const id = await chat.create();
    await chat.send(id, '[ctl=stop-tool] [steps=0]');
    await until(() => existsSync(called), 'MCP 서버가 도구 호출을 받지 않았어.');
    const found = responsesTo(lines(chat), 'ctl-find');
    assert.equal(found.length, 1);
    assert.notEqual(found[0].response.response.mcp_response.result.isError, true, JSON.stringify(found[0]));
    assert.deepEqual(responsesTo(lines(chat), 'ctl-call'), []);
    await chat.must({ kind: 'stop', sessionId: id });
    const [turn] = (await chat.settled(id)).turns;
    assert.equal(turn.status, 'interrupted');
    const read = lines(chat);
    const [reply, ...more] = responsesTo(read, 'ctl-call');
    assert.deepEqual(more, []);
    assert.equal(reply.response.response.mcp_response.result.isError, true);
    // The answer to the fake's extra request sits between the tool answer and the interrupt: the app waited for the tool result.
    const [waited, interrupt] = read.slice(read.indexOf(reply) + 1);
    assert.equal(waited.response?.subtype, 'error');
    assert.deepEqual(interrupt.request, INTERRUPT);
    assert.deepEqual(interrupts(read), [INTERRUPT]);
  });
});

test('결과를 받은 직후의 중단은 아무것도 보내지 않고 완료를 남긴다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=plain] <say>one</say> [steps=0]');
    await until(async () => (await chat.state(id)).turns[0]?.status === 'completed', '첫 요청이 끝나지 않았어.');
    await chat.must({ kind: 'stop', sessionId: id });
    // A later request's lines would follow any interrupt on the same input.
    await chat.send(id, '[ctl=plain] <say>two</say> [steps=0]');
    await until(async () => (await chat.state(id)).turns[1]?.status === 'completed', '다음 요청이 끝나지 않았어.');
    const state = await chat.settled(id);
    assert.deepEqual(state.turns.map(turn => [turn.status, turn.reply]), [['completed', 'one'], ['completed', 'two']]);
    const read = claudeReceived(chat.session.root);
    assert.equal(new Set(read.map(entry => entry.pid)).size, 1);
    assert.deepEqual(interrupts(lines(chat)), []);
  });
});

test('중단 요청과 엇갈려 온 완료 결과는 완료로 남는다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=cross-stop] <say>crossed</say> [steps=0]');
    await until(() => engineLog(chat.session.root).some(entry => entry.text.includes('[ctl=cross-stop]')), '엔진이 글을 읽지 않았어.');
    await chat.must({ kind: 'stop', sessionId: id });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, turn.reply], ['completed', 'crossed']);
    assert.deepEqual(interrupts(lines(chat)), [INTERRUPT]);
  });
});

test('앞 요청의 늦은 응답과 되풀이된 결과는 다음 요청에 쓰지 않는다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=hold-rules] <say>one</say> [steps=0]');
    await chat.settled(id);
    await chat.send(id, '[ctl=late-rules] <say>two</say> [steps=0]');
    await until(async () => (await chat.state(id)).turns[1]?.status === 'completed', '다음 요청이 끝나지 않았어.');
    const [first, second] = (await chat.settled(id)).turns;
    assert.equal(new Set(claudeReceived(chat.session.root).map(entry => entry.pid)).size, 1);
    assert.deepEqual([first.status, first.reply, first.rules?.files], ['completed', 'one', undefined]);
    assert.deepEqual([second.status, second.reply], ['completed', 'two']);
    assert.deepEqual(second.rules?.files, [{ path: join(chat.session.root, 'fresh.md'), kind: 'project' }]);
    // The repeated result's tokens are still counted in the running request.
    assert.deepEqual(second.usage, { inputTokens: 101, cachedInputTokens: 0, outputTokens: 11, cacheWriteTokens: 0 });
  });
});
