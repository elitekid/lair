// How the backend decides approvals today: live tool-prompt answers (approval-respond.ts respondElicitation), which requests open a
// card (approval-route.ts requestApproval) and what stop leaves behind (service.ts stop).
// The [ctl=…] exchanges are in harness/talking-engines.mjs. They prove app behavior only, never a real connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claudeReceived, codexReceived, pause, withChat } from './harness/talking-engines.mjs';

// A new data folder gives the engine English instructions.
const DECLINED = 'The user declined this action. Do not retry the same action; proceed without it or ask the user.';
const INTERRUPT = { subtype: 'interrupt', cancel_queued: true };
const INSTALL = ['앱이나 패키지를 이 컴퓨터에 설치하는 명령이라 확인을 받습니다.', 'wireExtra.approval.confirmInstall'];
const FORCE_QUIT = ['다른 앱을 강제로 닫는 명령이라 확인을 받습니다.', 'wireExtra.approval.confirmForceQuit'];
const CONFIRMED = [['npm install -g ctl-pkg', INSTALL], ['brew install ctl-pkg', INSTALL], ['pkill ctl-app', FORCE_QUIT]];

const ALREADY_ANSWERED = 'wireRequests.service.alreadyAnswered';
const ALREADY_HANDLED = 'wireRequests.service.requestAlreadyHandled';
const BAD_FIELDS = 'wireWork.elicit.reject.fields';

async function until(check, what, limit = 30_000) {
  for (const end = Date.now() + limit; ; await pause(20)) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, what);
  }
}

const lastTurn = async (chat, sessionId) => (await chat.state(sessionId)).turns.at(-1);
const statuses = turn => (turn.approvals ?? []).map(item => item.status);
const turnAndCards = async (chat, sessionId) => {
  const turn = await lastTurn(chat, sessionId);
  return [turn.status, statuses(turn)];
};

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

// ---- Live tool-prompt answers (fake codex) ----

const ACCEPT = { decision: 'accept', content: { name: 'lair' } };
const codexRead = chat => codexReceived(chat.session.root).map(entry => entry.message);
const repliesTo = (chat, id) => codexRead(chat).filter(message => !message.method && message.id === id);
const codexInterrupts = chat => codexRead(chat).filter(message => message.method === 'turn/interrupt');
const reply = (id, action, content = null) => ({ id, result: { action, content, _meta: null } });

/** One codex chat playing the named exchange, with its first tool prompt open. */
const withPrompt = (name, fn) => withChat('codex', async chat => {
  const id = await chat.create();
  await chat.send(id, `[ctl=${name}]`);
  await fn(chat, id, await pendingApproval(chat, id));
});

test('도는 중에 도구 요청에 같은 답을 또 보내면 엔진에는 한 번만 가고, 다른 답은 이미 답했다고 거절한다', async () => {
  await withPrompt('elicit-twice', async (chat, id, first) => {
    await respond(chat, id, first, ACCEPT);
    const second = await pendingApproval(chat, id, [first.approval.id]);
    await respond(chat, id, first, ACCEPT);
    await refused(chat, id, first, { decision: 'accept', content: { name: 'other' } }, ALREADY_ANSWERED);
    await refused(chat, id, first, { decision: 'decline' }, ALREADY_ANSWERED);
    assert.deepEqual(await turnAndCards(chat, id), ['waiting-approval', ['accepted', 'pending']]);
    await respond(chat, id, second, { decision: 'decline' });
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    assert.deepEqual([turn.approvals[0].action, turn.approvals[0].content], ['accept', { name: 'lair' }]);
    assert.deepEqual(repliesTo(chat, 7), [reply(7, 'accept', { name: 'lair' })]);
    assert.deepEqual(repliesTo(chat, 8), [reply(8, 'decline')]);
  });
});

test('형식에 안 맞는 도구 요청 답과 answers 가 붙은 답은 거절되고 카드는 열린 채다', async () => {
  await withPrompt('elicit', async (chat, id, card) => {
    await refused(chat, id, card, { ...ACCEPT, answers: { a: 'b' } }, 'wireRequests.approval.notQuestion');
    await refused(chat, id, card, { decision: 'accept' }, BAD_FIELDS);
    await refused(chat, id, card, { decision: 'accept', content: {} }, BAD_FIELDS);
    await refused(chat, id, card, { decision: 'accept', content: { name: 5 } }, BAD_FIELDS);
    await refused(chat, id, card, { decision: 'accept', content: { name: 'lair', extra: 'x' } }, BAD_FIELDS);
    assert.deepEqual(await turnAndCards(chat, id), ['waiting-approval', ['pending']]);
    assert.deepEqual(repliesTo(chat, 7), []);
    await respond(chat, id, card, ACCEPT);
    await chat.settled(id);
    assert.deepEqual(repliesTo(chat, 7), [reply(7, 'accept', { name: 'lair' })]);
  });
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

// stop-elicit ends the turn only after the interrupt, so the outcome of a stop does not race the turn's own completion.
test('도구 요청의 답 저장이 실패하면 수락을 보내지 않고 실행을 멈추며 카드는 만료된다', async () => {
  await withPrompt('stop-elicit', async (chat, id, card) => {
    const release = refuseAcceptedSaves(chat);
    const response = await chat.session.raw(answerOf(id, card, ACCEPT));
    const [turn] = (await chat.settled(id)).turns;
    const { storage } = await chat.must({ kind: 'snapshot', sessionId: id });
    release();
    await chat.must({ kind: 'retry-save' });
    assert.equal(response.i18n?.key, 'wireRequests.service.toolAnswerSaveFailed', response.error);
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    assert.deepEqual([turn.approvals[0].action, turn.approvals[0].content], [undefined, undefined]);
    assert.match(storage.error, /answer save refused/);
    assert.deepEqual(repliesTo(chat, 9), [reply(9, 'cancel')]);
    assert.equal(codexInterrupts(chat).length, 1);
  });
});

test('중단한 뒤에 온 도구 요청 답은 이미 처리됨이고 엔진은 수락을 받지 않는다', async () => {
  await withPrompt('stop-elicit', async (chat, id, card) => {
    await chat.must({ kind: 'stop', sessionId: id });
    await refused(chat, id, card, ACCEPT, ALREADY_HANDLED);
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    await refused(chat, id, card, ACCEPT, ALREADY_HANDLED);
    await refused(chat, id, card, { decision: 'decline' }, ALREADY_HANDLED);
    assert.deepEqual(repliesTo(chat, 9), [reply(9, 'cancel')]);
  });
});

// ---- Approval routing (fake claude) ----

const claudeRead = chat => claudeReceived(chat.session.root).map(entry => entry.message);
const responsesTo = (chat, id) => claudeRead(chat).filter(message => message.type === 'control_response' && message.response.request_id === id);
const interrupts = chat => claudeRead(chat).filter(message => message.type === 'control_request' && message.request.subtype === 'interrupt').map(message => message.request);
const answerLine = (id, response) => ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
const allowed = ([id, , input]) => answerLine(id, { behavior: 'allow', updatedInput: input });
const denied = ([id]) => answerLine(id, { behavior: 'deny', message: DECLINED });
const assertRead = (chat, call, line) => assert.deepEqual(responsesTo(chat, call[0]), [line(call)]);

const bash = (id, command) => [id, 'Bash', { command }];
const write = (id, path, extra = {}) => [id, 'Write', { file_path: path, content: 'ctl', ...extra }];
const outcome = item => [item.status, item.auto, item.allowedBy, item.reasonI18n?.key];
const AUTO = ['accepted', true, undefined, undefined];
const AUTO_SESSION = ['accepted', true, 'session', undefined];

/** One claude chat in this approval mode, whose request asks for these tool calls one after another. */
const withAsks = (mode, calls, fn) => withChat('claude', async chat => {
  const id = await chat.create();
  if (mode === 'full') await chat.must({ kind: 'set-approval-consent' });
  await chat.must({ kind: 'set-session-approval', sessionId: id, approval: mode });
  const asks = calls(chat.projectPath);
  writeFileSync(join(chat.session.root, 'ctl-asks.json'), JSON.stringify(asks));
  await chat.send(id, '[ctl=asks] [steps=0]');
  await fn(chat, id, asks);
});

/** The finished turn, checked to have run in this mode. */
async function finished(chat, id, mode) {
  const [turn] = (await chat.settled(id)).turns;
  assert.deepEqual([turn.status, turn.execution.approval], ['completed', mode]);
  return turn;
}

/** Answer each next card in order and return the cards as they looked while open. */
async function answerCards(chat, id, answers) {
  const seen = [], cards = [];
  for (const extra of answers) {
    const card = await pendingApproval(chat, id, seen);
    seen.push(card.approval.id);
    cards.push(card.approval);
    await respond(chat, id, card, extra);
  }
  return cards;
}

const ACCEPTED = { decision: 'accept' };
const DECLINE = { decision: 'decline' };

// confirmKind looks only at command requests, so a Write holding an install command is judged as a file change.
const confirmCalls = project => [...CONFIRMED.map(([command], index) => bash(`ctl-confirm-${index}`, command)),
  ['ctl-file', 'Write', { file_path: join(project, 'ctl.sh'), content: 'npm install -g ctl-pkg\n' }]];
const confirmShape = card => [card.kind, card.command, card.reason, card.reasonI18n?.key];
const confirmShapes = CONFIRMED.map(([command, reason]) => ['command', command, ...reason]);

test('ask 방식은 설치·강제 종료 명령에 그 이유를 단 카드를, 작업 폴더 안 파일 변경에도 카드를 연다', async () => {
  await withAsks('ask', confirmCalls, async (chat, id, asks) => {
    const cards = await answerCards(chat, id, [DECLINE, DECLINE, DECLINE, ACCEPTED]);
    assert.deepEqual(cards.map(confirmShape), [...confirmShapes, ['file-change', undefined, undefined, undefined]]);
    const turn = await finished(chat, id, 'ask');
    assert.deepEqual(turn.approvals.map(item => [item.status, item.auto]),
      [['declined', undefined], ['declined', undefined], ['declined', undefined], ['accepted', undefined]]);
    for (const call of asks.slice(0, 3)) assertRead(chat, call, denied);
    assertRead(chat, asks[3], allowed);
  });
});

test('workspace 방식도 설치·강제 종료 명령은 카드를 열고, 안의 파일 변경은 내용에 설치 명령이 있어도 자동 허용한다', async () => {
  await withAsks('workspace', confirmCalls, async (chat, id, asks) => {
    const cards = await answerCards(chat, id, [DECLINE, DECLINE, DECLINE]);
    assert.deepEqual(cards.map(confirmShape), confirmShapes);
    const turn = await finished(chat, id, 'workspace');
    assert.deepEqual(turn.approvals.map(item => item.status), ['declined', 'declined', 'declined', 'accepted']);
    assert.deepEqual(outcome(turn.approvals[3]), AUTO);
    for (const call of asks.slice(0, 3)) assertRead(chat, call, denied);
    assertRead(chat, asks[3], allowed);
  });
});

test('full 방식은 설치·강제 종료 명령도 이유 없이 자동 허용하고 allowedBy 를 남기지 않는다', async () => {
  await withAsks('full', () => CONFIRMED.map(([command], index) => bash(`ctl-full-${index}`, command)), async (chat, id, asks) => {
    const turn = await finished(chat, id, 'full');
    assert.deepEqual(turn.approvals.map(outcome), [AUTO, AUTO, AUTO]);
    assert.deepEqual(turn.approvals.map(item => [item.reason, item.command]), CONFIRMED.map(([command]) => [undefined, command]));
    for (const call of asks) assertRead(chat, call, allowed);
  });
});

test('이 대화에서 허용한 설치 명령은 다음에 session 으로 자동 허용한다', async () => {
  const calls = () => [bash('ctl-one', 'npm install -g ctl-pkg'), bash('ctl-two', 'npm install -g ctl-pkg')];
  await withAsks('ask', calls, async (chat, id, asks) => {
    const [card] = await answerCards(chat, id, [{ decision: 'accept', allowFor: 'session' }]);
    assert.deepEqual([card.repeat, card.reasonI18n?.key], [{ tool: 'bash' }, INSTALL[1]]);
    const turn = await finished(chat, id, 'ask');
    assert.deepEqual(turn.approvals.map(outcome), [['accepted', undefined, undefined, INSTALL[1]], AUTO_SESSION]);
    assert.equal(turn.approvals[1].reason, undefined);
    for (const call of asks) assertRead(chat, call, allowed);
  });
});

test('workspace 방식의 대상 없는 명령은 카드를 열고, 이 대화에서 허용한 뒤에는 session 으로 자동 허용한다', async () => {
  const calls = () => ['ctl-one', 'ctl-two', 'ctl-three'].map(call => bash(call, 'echo ctl-same'));
  await withAsks('workspace', calls, async (chat, id, asks) => {
    await answerCards(chat, id, [ACCEPTED, { decision: 'accept', allowFor: 'session' }]);
    const turn = await finished(chat, id, 'workspace');
    assert.deepEqual(turn.approvals.map(outcome),
      [['accepted', undefined, undefined, undefined], ['accepted', undefined, undefined, undefined], AUTO_SESSION]);
    for (const call of asks) assertRead(chat, call, allowed);
  });
});

test('workspace 방식의 파일 변경은 안이면 자동 허용, .git 아래면 카드 없이 거절, 밖이면 카드다', async () => {
  const calls = project => [write('ctl-inside', join(project, 'ctl.txt')), write('ctl-git', join(project, '.git', 'config')),
    write('ctl-outside', join(dirname(project), 'ctl-outside.txt'))];
  await withAsks('workspace', calls, async (chat, id, asks) => {
    const [card] = await answerCards(chat, id, [DECLINE]);
    assert.deepEqual([card.kind, card.reasonI18n?.key], ['file-change', 'wireExtra.approval.outsideFile']);
    const turn = await finished(chat, id, 'workspace');
    assert.deepEqual(turn.approvals.map(outcome), [AUTO, ['declined', undefined, undefined, 'wireExtra.approval.outsideFile']]);
    assert.equal(turn.approvals[0].kind, 'file-change');
    assertRead(chat, asks[0], allowed);
    assertRead(chat, asks[1], denied);
    assertRead(chat, asks[2], denied);
  });
});

test('모르는 입력 칸이 붙은 Write·Edit 는 안이어도 카드를 열고, NotebookEdit 는 안이면 자동 허용한다', async () => {
  const calls = project => [
    write('ctl-write', join(project, 'ctl.txt'), { ctl_extra: 'x' }),
    ['ctl-edit', 'Edit', { file_path: join(project, 'ctl.txt'), old_string: 'a', new_string: 'b', ctl_extra: 'x' }],
    ['ctl-notebook', 'NotebookEdit', { notebook_path: join(project, 'ctl.ipynb'), new_source: 'x = 1', ctl_extra: 'x' }],
  ];
  await withAsks('workspace', calls, async (chat, id, asks) => {
    const cards = await answerCards(chat, id, [ACCEPTED, DECLINE]);
    assert.deepEqual(cards.map(card => [card.kind, card.reasonI18n?.key]), [['file-change', undefined], ['file-change', undefined]]);
    const turn = await finished(chat, id, 'workspace');
    assert.deepEqual(turn.approvals.map(item => [item.status, item.auto]),
      [['accepted', undefined], ['declined', undefined], ['accepted', true]]);
    assertRead(chat, asks[0], allowed);
    assertRead(chat, asks[1], denied);
    assertRead(chat, asks[2], allowed);
  });
});

// ---- Stop ----

test('명령 카드를 두고 중단하면 카드는 만료되고 허용 없이 중단되며, 중단 중의 두 번째 중단은 기록을 바꾸지 않는다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=held-stop] [steps=0]');
    await pendingApproval(chat, id);
    await chat.must({ kind: 'stop', sessionId: id });
    await until(() => interrupts(chat).length, '엔진이 interrupt 를 읽지 않았어.');
    const stopping = await lastTurn(chat, id);
    assert.deepEqual([stopping.status, statuses(stopping)], ['stopping', ['expired']]);
    assert.ok(stopping.stopRequestedAt && stopping.approvals[0].resolvedAt);
    await chat.must({ kind: 'stop', sessionId: id });
    assert.deepEqual(await lastTurn(chat, id), stopping);
    writeFileSync(join(chat.session.root, 'ctl-release'), '');
    const [turn] = (await chat.settled(id)).turns;
    assert.deepEqual([turn.status, statuses(turn), turn.stopRequestedAt], ['interrupted', ['expired'], stopping.stopRequestedAt]);
    assert.deepEqual([turn.approvals[0].auto, turn.approvals[0].allowedBy], [undefined, undefined]);
    assert.deepEqual(responsesTo(chat, 'ctl-waiting'), []);
    assert.deepEqual(interrupts(chat), [INTERRUPT]);
  });
});

test('턴이 끝난 뒤의 중단은 턴 기록을 바꾸지 않는다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '[ctl=plain] [steps=0]');
    await chat.settled(id);
    await pause(300);
    const before = await lastTurn(chat, id);
    assert.deepEqual([before.status, before.stopRequestedAt], ['completed', undefined]);
    await chat.must({ kind: 'stop', sessionId: id });
    await pause(300);
    assert.deepEqual(await lastTurn(chat, id), before);
    assert.deepEqual(interrupts(chat), []);
  });
});
