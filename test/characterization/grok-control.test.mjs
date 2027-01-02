// The Grok ACP control flow as the app runs it today: what the screen shows and what the fake grok reads on stdin.
// The [ctl=…] exchanges are in harness/rpc-engines.mjs. They prove app behavior only, never a real connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { received, until, withGrok } from './harness/rpc-engines.mjs';

const lines = chat => received(chat.session.root, 'grok').map(entry => entry.message);
const responsesTo = (read, id) => read.filter(message => !message.method && message.id === id);
const cancels = read => read.filter(message => message.method === 'session/cancel');
const resultLine = (id, result) => ({ jsonrpc: '2.0', id, result });
const selected = (id, optionId) => resultLine(id, { outcome: { outcome: 'selected', optionId } });
const cancelledLine = id => resultLine(id, { outcome: { outcome: 'cancelled' } });
const statuses = turn => (turn.approvals ?? []).map(item => item.status);
const activityOf = (turn, key) => (turn.activity ?? []).find(item => item.titleI18n?.key === key);

/** The session/prompt line the engine read. */
const prompted = chat => until(() => lines(chat).find(message => message.method === 'session/prompt'), '엔진이 요청을 읽지 않았어.');
const cancelLine = chat => ({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: lines(chat).find(message => message.method === 'session/prompt').params.sessionId } });

const pendingApproval = (chat, sessionId, seen = []) => until(async () => {
  const turn = (await chat.state(sessionId)).turns.at(-1);
  const approval = turn?.approvals?.find(item => item.status === 'pending' && !seen.includes(item.id));
  return approval && { turn, approval };
}, '승인 카드가 열리지 않았어.');

const respond = (chat, sessionId, { turn, approval }, decision) => chat.must({ kind: 'respond-approval', sessionId, turnId: turn.id,
  attemptId: approval.attemptId, approvalId: approval.id, decision });

/** One chat, one request playing the named exchange. */
const withControl = (name, fn, options) => withGrok(async chat => {
  const id = await chat.create();
  await chat.send(id, `[ctl=${name}]`);
  await fn(chat, id);
}, options);

const onlyTurn = async (chat, sessionId) => {
  const { turns } = await chat.settled(sessionId);
  assert.equal(turns.length, 1);
  return turns[0];
};

// ---- Approvals ----

test('허용은 allow_once, 거절은 reject_once 를 고르고, allow_once 가 없으면 묻지 않고 cancelled 로 답한다', async () => {
  await withControl('approve-twice', async (chat, id) => {
    const first = await pendingApproval(chat, id);
    assert.deepEqual([first.turn.status, first.approval.kind, first.approval.command, first.approval.cwd],
      ['waiting-approval', 'command', 'echo ctl-accept', chat.projectPath]);
    await respond(chat, id, first, 'accept');
    const second = await pendingApproval(chat, id, [first.approval.id]);
    assert.equal(second.approval.command, 'echo ctl-decline');
    await respond(chat, id, second, 'decline');
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    assert.deepEqual(['tool-ctl-accept', 'tool-ctl-decline'].map(call => turn.activity?.find(item => item.id === call)?.status), ['completed', 'declined']);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-accept'), [selected('ctl-accept', 'allow-once')]);
    assert.deepEqual(responsesTo(read, 'ctl-decline'), [selected('ctl-decline', 'reject-once')]);
    assert.deepEqual(responsesTo(read, 'ctl-forever'), [cancelledLine('ctl-forever')]);
    assert.deepEqual(cancels(read), []);
  });
});

// The engine layer asks the same way in every mode. The app answers the card itself.
test('전체 허용 대화는 카드를 기다리지 않고 allow_once 로 답한다', async () => {
  await withControl('one-approval', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn), turn.approvals?.[0]?.auto], ['completed', ['accepted'], true]);
    assert.deepEqual(responsesTo(lines(chat), 'ctl-accept'), [selected('ctl-accept', 'allow-once')]);
  }, { approval: 'full' });
});

// ---- Stop ----

test('승인을 기다리는 중에 중단하면 session/cancel 을 먼저 보내고 그 승인과 뒤늦은 승인에 cancelled 로 답한다', async () => {
  await withControl('stop-approval', async (chat, id) => {
    await pendingApproval(chat, id);
    await chat.must({ kind: 'stop', sessionId: id });
    await chat.must({ kind: 'stop', sessionId: id });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn), turn.errorI18n?.key], ['interrupted', ['expired'], 'wireEngine.stop.confirmed']);
    const read = lines(chat);
    assert.deepEqual(cancels(read), [cancelLine(chat)]);
    assert.deepEqual(responsesTo(read, 'ctl-waiting'), [cancelledLine('ctl-waiting')]);
    assert.deepEqual(responsesTo(read, 'ctl-late'), [cancelledLine('ctl-late')]);
    assert.ok(read.findIndex(message => message.method === 'session/cancel') < read.findIndex(message => !message.method && message.id === 'ctl-waiting'));
  });
});

test('중단 요청과 엇갈려 온 end_turn 은 완료로 남는다', async () => {
  await withControl('cross-stop', async (chat, id) => {
    await prompted(chat);
    await chat.must({ kind: 'stop', sessionId: id });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.reply, turn.error], ['completed', 'crossed', undefined]);
    assert.deepEqual(cancels(lines(chat)), [cancelLine(chat)]);
  });
});

test('중단 중에 온 cancelled 는 중단됨이 된다', async () => {
  await withControl('stop-cancelled', async (chat, id) => {
    await prompted(chat);
    await chat.must({ kind: 'stop', sessionId: id });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.errorI18n?.key], ['interrupted', 'wireEngine.stop.confirmed']);
    assert.deepEqual(cancels(lines(chat)), [cancelLine(chat)]);
  });
});

// Current behavior, not a wish: without a stop, cancelled ends as an ordinary completion.
test('중단하지 않았는데 온 cancelled 는 완료가 된다', async () => {
  await withControl('cancelled', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.reply, turn.error], ['completed', 'partial', undefined]);
    assert.equal(activityOf(turn, 'wireWork.activity.declinedEnd'), undefined);
    assert.deepEqual(cancels(lines(chat)), []);
  });
});

test('거절한 뒤에 온 cancelled 는 완료이고 거절 때문에 끝났다는 알림을 남긴다', async () => {
  await withControl('deny-then-cancelled', async (chat, id) => {
    await respond(chat, id, await pendingApproval(chat, id), 'decline');
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['declined']]);
    assert.equal(activityOf(turn, 'wireWork.activity.declinedEnd')?.status, 'completed');
    assert.deepEqual(responsesTo(lines(chat), 'ctl-decline'), [selected('ctl-decline', 'reject-once')]);
  });
});

// ---- Violation ----

test('승인 없이 도구가 실행되면 session/cancel 을 보내고 뒤에 end_turn 이 와도 실패한다', async () => {
  await withControl('violation', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.failure, statuses(turn), turn.errorI18n?.key, turn.errorI18n?.args?.tool],
      ['failed', 'other', [], 'wireEngine.failure.grokUnapprovedTool', 'run_terminal_command']);
    assert.match(turn.error, /run_terminal_command/);
    const notice = activityOf(turn, 'wireEngine.failure.grokUnapprovedTool');
    assert.deepEqual([notice?.kind, notice?.status], ['notice', 'failed']);
    assert.deepEqual(cancels(lines(chat)), [cancelLine(chat)]);
  });
});
