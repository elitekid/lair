// How answering approval and question cards behaves today (src/backend/approval-respond.ts): refusals and their order,
// duplicates, late answers, save failures, and what the fake claude reads on stdin.
// The [ctl=…] exchanges are in harness/talking-engines.mjs. They prove app behavior only, never a real connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claudeReceived, pause, withChat } from './harness/talking-engines.mjs';

// A new data folder gives the engine English instructions.
const DECLINED = 'The user declined this action. Do not retry the same action; proceed without it or ask the user.';
const INTERRUPT = { subtype: 'interrupt', cancel_queued: true };
const QUESTIONS = [{ question: 'Which one?', header: 'Pick', multiSelect: false,
  options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }];
const PICK_B = { 'Which one?': 'B' };

const NOT_FOUND = 'wireRequests.approval.notFound';
const ALREADY_HANDLED = 'wireRequests.approval.alreadyHandled';
const ANSWER_ALL = 'wireRequests.approval.answerAll';
const NOT_QUESTION = 'wireRequests.approval.notQuestion';
const NO_CANCEL_OR_CONTENT = 'wireRequests.approval.noCancelOrContent';
const OTHER_ANSWER = 'wireRequests.approval.otherAnswer';
const ALLOW_NOT_ALLOWED = 'wireWork.commandAllows.notAllowed';
const OTHER_CHOICE = 'wireWork.commandAllows.otherChoice';
const HANDOFF_NOT_ALLOWED = 'wireWork.handoffAgent.notAllowed';
const NO_CONSENT = 'wireWork.sessionApproval.noConsent';
const RAISE_KIND = 'wireWork.sessionApproval.raiseKind';

// A stdio MCP server with one tool that answers every call.
const ECHO_SERVER = `const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') out({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ctl-echo', version: '1' } } });
  else if (method === 'tools/list') out({ jsonrpc: '2.0', id, result: { tools: [{ name: 'echo', description: 'Answers.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } });
  else if (method === 'tools/call') out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ctl-ran' }] } });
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
const responsesTo = (chat, id) => lines(chat).filter(message => message.type === 'control_response' && message.response.request_id === id);
const interrupts = chat => lines(chat).filter(message => message.type === 'control_request' && message.request.subtype === 'interrupt').map(message => message.request);
const answerLine = (id, response) => ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
const allowLine = (id, input) => answerLine(id, { behavior: 'allow', updatedInput: input });
const denyLine = id => answerLine(id, { behavior: 'deny', message: DECLINED });

const statuses = turn => (turn.approvals ?? []).map(item => item.status);
const lastTurn = async (chat, sessionId) => (await chat.state(sessionId)).turns.at(-1);
const turnAndCards = async (chat, sessionId) => {
  const turn = await lastTurn(chat, sessionId);
  return [turn.status, statuses(turn)];
};
const OPEN = ['waiting-approval', ['pending']];

const pendingApproval = (chat, sessionId, seen = []) => until(async () => {
  const turn = await lastTurn(chat, sessionId);
  const approval = turn?.approvals?.find(item => item.status === 'pending' && !seen.includes(item.id));
  return approval && { turn, approval };
}, '승인 카드가 열리지 않았어.');

const answerOf = (sessionId, { turn, approval }, extra) => ({ kind: 'respond-approval', sessionId, turnId: turn.id,
  attemptId: approval.attemptId, approvalId: approval.id, ...extra });
const respond = (chat, sessionId, card, extra) => chat.must(answerOf(sessionId, card, extra));

/** The answer is refused with this wire key. */
async function refused(chat, sessionId, card, extra, key) {
  const response = await chat.session.raw(answerOf(sessionId, card, extra));
  assert.equal(response.i18n?.key, key, `${JSON.stringify(extra)}: ${response.error ?? 'accepted'}`);
}

/** One chat, one request playing the named exchange, with its first card open. */
const withCard = (name, fn) => withChat('claude', async chat => {
  const id = await chat.create();
  await chat.send(id, `[ctl=${name}] [steps=0]`);
  await fn(chat, id, await pendingApproval(chat, id));
});

/** Make every save that stores an accepted card fail. Later saves of expired cards go through. */
function refuseAcceptedSaves(chat) {
  const sql = text => {
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try { db.exec(`PRAGMA busy_timeout=3000; ${text}`); } finally { db.close(); }
  };
  const triggers = ['turns', 'turn_details'].flatMap(table => ['INSERT', 'UPDATE'].map(op => ({ name: `refuse_${table}_${op}`, table, op })));
  for (const { name, table, op } of triggers) sql(`CREATE TRIGGER ${name} BEFORE ${op} ON ${table}
    WHEN instr(NEW.record, '"status":"accepted"') > 0 BEGIN SELECT RAISE(ABORT, 'answer save refused'); END`);
  return () => { for (const { name } of triggers) sql(`DROP TRIGGER ${name}`); };
}

/** Answer while saving fails, wait for the run to end, then clear the storage fault so the app can close. */
async function answerWithFailingSave(chat, sessionId, card, extra) {
  const release = refuseAcceptedSaves(chat);
  const response = await chat.session.raw(answerOf(sessionId, card, extra));
  const state = await chat.settled(sessionId);
  const { storage } = await chat.must({ kind: 'snapshot', sessionId });
  release();
  await chat.must({ kind: 'retry-save' });
  return { response, state, turn: state.turns.at(-1), storage };
}

// ---- Save failure ----

test('승인 저장이 실패하면 허용을 보내지 않고 실행을 멈추며 카드는 만료된다', async () => {
  await withCard('stop-approval', async (chat, id, card) => {
    const { response, turn, storage } = await answerWithFailingSave(chat, id, card, { decision: 'accept' });
    assert.equal(response.i18n?.key, 'wireRequests.approval.saveFailed', response.error);
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    assert.match(storage.error, /answer save refused/);
    assert.deepEqual(responsesTo(chat, 'ctl-waiting'), []);
    assert.deepEqual(interrupts(chat), [INTERRUPT]);
  });
});

test('질문의 답 저장이 실패하면 답을 보내지 않고 실행을 멈추며 카드는 만료된다', async () => {
  await withCard('stop-question', async (chat, id, card) => {
    const { response, turn, storage } = await answerWithFailingSave(chat, id, card, { decision: 'accept', answers: PICK_B });
    assert.equal(response.i18n?.key, 'wireRequests.approval.answerSaveFailed', response.error);
    assert.deepEqual([turn.status, statuses(turn), turn.approvals[0].answers], ['interrupted', ['expired'], undefined]);
    assert.match(storage.error, /answer save refused/);
    assert.deepEqual(responsesTo(chat, 'ctl-question'), []);
    assert.deepEqual(interrupts(chat), [INTERRUPT]);
  });
});

// ---- Duplicates ----

test('도는 중에 같은 답을 또 보내면 엔진에는 한 번만 가고, 반대 답은 이미 처리됨이다', async () => {
  await withCard('approve-twice', async (chat, id, first) => {
    await respond(chat, id, first, { decision: 'accept' });
    const second = await pendingApproval(chat, id, [first.approval.id]);
    await respond(chat, id, first, { decision: 'accept' });
    await refused(chat, id, first, { decision: 'decline' }, ALREADY_HANDLED);
    assert.deepEqual(await turnAndCards(chat, id), ['waiting-approval', ['accepted', 'pending']]);
    await respond(chat, id, second, { decision: 'decline' });
    await respond(chat, id, second, { decision: 'decline' });
    await refused(chat, id, second, { decision: 'accept' }, ALREADY_HANDLED);
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    assert.deepEqual(responsesTo(chat, 'ctl-accept'), [allowLine('ctl-accept', { command: 'echo ctl-accept' })]);
    assert.deepEqual(responsesTo(chat, 'ctl-decline'), [denyLine('ctl-decline')]);
  });
});

test('질문에 같은 답을 또 보내면 그대로 받고, 다른 답·빠진 답·거절은 갈라서 거절한다', async () => {
  await withCard('question', async (chat, id, card) => {
    await respond(chat, id, card, { decision: 'accept', answers: PICK_B });
    await respond(chat, id, card, { decision: 'accept', answers: PICK_B });
    await refused(chat, id, card, { decision: 'accept', answers: { 'Which one?': 'A' } }, OTHER_ANSWER);
    // The duplicate check runs before the "answer every question" check.
    await refused(chat, id, card, { decision: 'accept' }, OTHER_ANSWER);
    await refused(chat, id, card, { decision: 'decline' }, ALREADY_HANDLED);
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn), turn.approvals[0].answers], ['completed', ['accepted'], PICK_B]);
    assert.deepEqual(responsesTo(chat, 'ctl-question'), [allowLine('ctl-question', { questions: QUESTIONS, answers: PICK_B })]);
  });
});

// ---- Allow for this conversation ----

test('repeat 명령을 이 대화에서 계속 허용하면 같은 다음 명령은 session 으로 자동 허용된다', async () => {
  await withCard('same-command', async (chat, id, card) => {
    assert.deepEqual([card.approval.kind, card.approval.command, card.approval.repeat], ['command', 'echo ctl-same', { tool: 'bash' }]);
    await refused(chat, id, card, { decision: 'decline', allowFor: 'session' }, ALLOW_NOT_ALLOWED);
    assert.deepEqual(await turnAndCards(chat, id), OPEN);
    assert.deepEqual(responsesTo(chat, 'ctl-first'), []);
    await respond(chat, id, card, { decision: 'accept', allowFor: 'session' });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'accepted']]);
    assert.deepEqual(turn.approvals.map(item => [item.allowedFor, item.allowedBy, item.auto]),
      [['session', undefined, undefined], [undefined, 'session', true]]);
    const { items, total } = await chat.must({ kind: 'command-allows-list', sessionId: id });
    assert.equal(total, 1);
    assert.deepEqual([items[0].engine, items[0].tool, items[0].command, items[0].cwd], ['claude', 'bash', 'echo ctl-same', chat.projectPath]);
    await respond(chat, id, card, { decision: 'accept', allowFor: 'session' });
    await refused(chat, id, card, { decision: 'accept' }, OTHER_CHOICE);
    for (const call of ['ctl-first', 'ctl-second']) assert.deepEqual(responsesTo(chat, call), [allowLine(call, { command: 'echo ctl-same' })]);
  });
});

test('repeat 표지가 없는 카드는 이 대화에서 계속 허용으로 받지 않는다', async () => {
  await withCard('other-tool', async (chat, id, card) => {
    assert.deepEqual([card.approval.kind, card.approval.repeat], ['command', undefined]);
    await refused(chat, id, card, { decision: 'accept', allowFor: 'session' }, ALLOW_NOT_ALLOWED);
    assert.deepEqual(await turnAndCards(chat, id), OPEN);
    assert.deepEqual(responsesTo(chat, 'ctl-other'), []);
    assert.equal((await chat.must({ kind: 'command-allows-list', sessionId: id })).total, 0);
    await respond(chat, id, card, { decision: 'accept' });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted']]);
    assert.deepEqual(responsesTo(chat, 'ctl-other'), [allowLine('ctl-other', { value: 'one' })]);
  });
});

// ---- Raise to full access ----

test('전체 허용 동의 없이 올리기는 거절되고 카드는 열린 채이며, 허용한 뒤의 올리기는 다른 선택이다', async () => {
  await withCard('approve-twice', async (chat, id, first) => {
    const before = await chat.state(id);
    assert.equal(before.turns[0].execution.approval, 'ask');
    await refused(chat, id, first, { decision: 'accept', raiseToFull: true }, NO_CONSENT);
    const after = await chat.state(id);
    assert.deepEqual(await turnAndCards(chat, id), OPEN);
    assert.deepEqual([after.approvalOverride, after.turns[0].execution.approval, after.turns[0].approvals[0].raisedToFull],
      [before.approvalOverride, 'ask', undefined]);
    assert.deepEqual(responsesTo(chat, 'ctl-accept'), []);
    await respond(chat, id, first, { decision: 'accept' });
    const second = await pendingApproval(chat, id, [first.approval.id]);
    // The stored choice is compared before consent is checked.
    await refused(chat, id, first, { decision: 'accept', raiseToFull: true }, OTHER_CHOICE);
    await respond(chat, id, second, { decision: 'decline' });
    await chat.settled(id);
    assert.deepEqual(responsesTo(chat, 'ctl-accept'), [allowLine('ctl-accept', { command: 'echo ctl-accept' })]);
    assert.deepEqual(responsesTo(chat, 'ctl-decline'), [denyLine('ctl-decline')]);
  });
});

test('동의한 뒤의 올리기는 대화값·실행 승인 방식·카드 기록을 바꾸고 다음 명령을 자동 허용한다', async () => {
  await withCard('approve-twice', async (chat, id, card) => {
    await chat.must({ kind: 'set-approval-consent' });
    await respond(chat, id, card, { decision: 'accept', raiseToFull: true });
    const state = await chat.settled(id);
    const [turn] = state.turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'accepted']]);
    assert.deepEqual([state.approvalOverride, turn.execution.approval, turn.approvals[0].raisedToFull], ['full', 'full', { from: 'ask' }]);
    assert.deepEqual([turn.approvals[1].auto, turn.approvals[1].allowedBy], [true, undefined]);
    await respond(chat, id, card, { decision: 'accept', raiseToFull: true });
    assert.deepEqual(responsesTo(chat, 'ctl-accept'), [allowLine('ctl-accept', { command: 'echo ctl-accept' })]);
    assert.deepEqual(responsesTo(chat, 'ctl-decline'), [allowLine('ctl-decline', { command: 'echo ctl-decline' })]);
  });
});

test('올리기 저장이 실패하면 대화값·실행 승인 방식·카드 기록이 모두 그대로다', async () => {
  await withCard('stop-approval', async (chat, id, card) => {
    await chat.must({ kind: 'set-approval-consent' });
    const before = await chat.state(id);
    const { response, state, turn } = await answerWithFailingSave(chat, id, card, { decision: 'accept', raiseToFull: true });
    assert.equal(response.i18n?.key, 'wireRequests.approval.saveFailed', response.error);
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    assert.deepEqual([state.approvalOverride, turn.execution.approval, turn.approvals[0].raisedToFull], [before.approvalOverride, 'ask', undefined]);
    assert.notEqual(state.approvalOverride, 'full');
    assert.deepEqual(responsesTo(chat, 'ctl-waiting'), []);
    assert.deepEqual(interrupts(chat), [INTERRUPT]);
  });
});

// ---- Values that do not fit the card ----

test('질문은 빈 답·답 없음·취소·입력값을 거절하고 카드는 열린 채다', async () => {
  await withCard('question', async (chat, id, card) => {
    await refused(chat, id, card, { decision: 'accept', answers: {} }, ANSWER_ALL);
    await refused(chat, id, card, { decision: 'accept' }, ANSWER_ALL);
    await refused(chat, id, card, { decision: 'accept', answers: { 'Which one?': '  ' } }, ANSWER_ALL);
    await refused(chat, id, card, { decision: 'cancel' }, NO_CANCEL_OR_CONTENT);
    await refused(chat, id, card, { decision: 'accept', answers: PICK_B, content: { a: 'b' } }, NO_CANCEL_OR_CONTENT);
    // Missing answers are reported before the card kind is checked for raising.
    await refused(chat, id, card, { decision: 'accept', raiseToFull: true }, ANSWER_ALL);
    assert.deepEqual(await turnAndCards(chat, id), OPEN);
    assert.deepEqual(responsesTo(chat, 'ctl-question'), []);
    await respond(chat, id, card, { decision: 'accept', answers: PICK_B });
    await chat.settled(id);
    assert.deepEqual(responsesTo(chat, 'ctl-question'), [allowLine('ctl-question', { questions: QUESTIONS, answers: PICK_B })]);
  });
});

test('명령 카드는 답·입력값·취소를 거절하고 카드는 열린 채이며, 겹친 조건은 앞선 검사의 오류가 난다', async () => {
  await withCard('other-tool', async (chat, id, card) => {
    await refused(chat, id, card, { decision: 'accept', answers: PICK_B }, NOT_QUESTION);
    await refused(chat, id, card, { decision: 'accept', content: { a: 'b' } }, NO_CANCEL_OR_CONTENT);
    await refused(chat, id, card, { decision: 'cancel' }, NO_CANCEL_OR_CONTENT);
    await refused(chat, id, card, { decision: 'accept', allowFor: 'session', attemptId: randomUUID() }, NOT_FOUND);
    await refused(chat, id, card, { decision: 'accept', allowFor: 'session', handoff: 'agent' }, ALLOW_NOT_ALLOWED);
    await refused(chat, id, card, { decision: 'accept', handoff: 'agent', answers: PICK_B }, HANDOFF_NOT_ALLOWED);
    await refused(chat, id, card, { decision: 'cancel', answers: PICK_B }, NO_CANCEL_OR_CONTENT);
    assert.deepEqual(await turnAndCards(chat, id), OPEN);
    assert.deepEqual(responsesTo(chat, 'ctl-other'), []);
    await respond(chat, id, card, { decision: 'decline' });
    await chat.settled(id);
    // After handling: the same decision ignores stray answers, the opposite one reports them before the card state.
    await respond(chat, id, card, { decision: 'decline', answers: PICK_B });
    await refused(chat, id, card, { decision: 'accept', answers: PICK_B }, NOT_QUESTION);
    await refused(chat, id, card, { decision: 'cancel' }, NO_CANCEL_OR_CONTENT);
    assert.deepEqual(responsesTo(chat, 'ctl-other'), [denyLine('ctl-other')]);
  });
});

// ---- Late answers ----

test('중단한 뒤에 온 승인 답은 이미 처리됨이고 엔진은 답을 받지 않는다', async () => {
  await withCard('stop-approval', async (chat, id, card) => {
    await chat.must({ kind: 'stop', sessionId: id });
    await refused(chat, id, card, { decision: 'accept' }, ALREADY_HANDLED);
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    await refused(chat, id, card, { decision: 'accept' }, ALREADY_HANDLED);
    await refused(chat, id, card, { decision: 'decline' }, ALREADY_HANDLED);
    // The answer check runs before the card state check.
    await refused(chat, id, card, { decision: 'accept', answers: PICK_B }, NOT_QUESTION);
    assert.deepEqual(responsesTo(chat, 'ctl-waiting'), []);
    assert.deepEqual(interrupts(chat), [INTERRUPT]);
  });
});

test('중단한 뒤에 온 질문 답은 이미 처리됨이지만, 답이 빠졌으면 그 오류가 먼저다', async () => {
  await withCard('stop-question', async (chat, id, card) => {
    await chat.must({ kind: 'stop', sessionId: id });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    await refused(chat, id, card, { decision: 'accept', answers: PICK_B }, ALREADY_HANDLED);
    await refused(chat, id, card, { decision: 'decline' }, ALREADY_HANDLED);
    await refused(chat, id, card, { decision: 'accept' }, ANSWER_ALL);
    assert.deepEqual(responsesTo(chat, 'ctl-question'), []);
    assert.deepEqual(interrupts(chat), [INTERRUPT]);
  });
});

// ---- MCP tool cards ----

/** Register the echo server to ask before each call, and open the card of the first call. */
async function echoCard(chat) {
  const script = join(chat.session.root, 'ctl-echo.cjs');
  writeFileSync(script, ECHO_SERVER);
  const saved = await chat.must({ kind: 'mcp-save', server: { label: 'Ctl Echo', enabled: true, transport: { kind: 'stdio', command: process.execPath, args: [script] },
    env: [], headers: [], scope: { kind: 'all' }, engines: { claude: true, codex: false, grok: false }, defaultPolicy: 'ask' } });
  const serverId = saved.mcp.servers[0].id;
  const id = await chat.create();
  await chat.send(id, '[ctl=mcp-twice] [steps=0]');
  const card = await pendingApproval(chat, id);
  assert.deepEqual([card.approval.kind, card.approval.mcp.tool], ['mcp-tool', 'echo']);
  const tools = async () => (await chat.must({ kind: 'mcp-get', id: serverId })).tools;
  return { id, card, tools };
}

/** The tool result the engine read for one call, checked to be the only one. */
function toolResult(chat, call) {
  const [reply, ...more] = responsesTo(chat, call);
  assert.deepEqual(more, []);
  return reply.response.response.mcp_response.result;
}

test('이 컴퓨터에서 기억하기로 허용한 MCP 도구는 저장되고 다음 호출은 카드 없이 돈다', async () => {
  await withChat('claude', async chat => {
    const { id, card, tools } = await echoCard(chat);
    await refused(chat, id, card, { decision: 'accept', raiseToFull: true }, RAISE_KIND);
    await refused(chat, id, card, { decision: 'accept', allowFor: 'session' }, ALLOW_NOT_ALLOWED);
    assert.deepEqual(await turnAndCards(chat, id), OPEN);
    assert.deepEqual([await tools(), responsesTo(chat, 'ctl-call-one')], [{}, []]);
    await respond(chat, id, card, { decision: 'accept', remember: true });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn), turn.approvals[0].mcp.remember], ['completed', ['accepted'], true]);
    assert.equal((await tools()).echo?.policy, 'allow');
    for (const call of ['ctl-call-one', 'ctl-call-two']) {
      const result = toolResult(chat, call);
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.match(JSON.stringify(result), /ctl-ran/);
    }
  });
});

test('기기 번호가 붙은 답의 기억하기는 이번 호출만 허용하고 다음 호출은 다시 묻는다', async () => {
  await withChat('claude', async chat => {
    const { id, card, tools } = await echoCard(chat);
    await respond(chat, id, card, { decision: 'accept', remember: true, byDevice: randomUUID() });
    const second = await pendingApproval(chat, id, [card.approval.id]);
    assert.deepEqual([second.approval.kind, second.turn.approvals[0].mcp.remember], ['mcp-tool', undefined]);
    assert.deepEqual(await tools(), {});
    await respond(chat, id, second, { decision: 'decline' });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    const first = toolResult(chat, 'ctl-call-one');
    assert.notEqual(first.isError, true, JSON.stringify(first));
    assert.match(JSON.stringify(first), /ctl-ran/);
    const declined = toolResult(chat, 'ctl-call-two');
    assert.equal(declined.isError, true);
    assert.doesNotMatch(JSON.stringify(declined), /ctl-ran/);
    assert.deepEqual(await tools(), {});
  });
});
