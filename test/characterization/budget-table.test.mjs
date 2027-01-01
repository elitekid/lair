import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { engineLog, marks, pause, withChat } from './harness/talking-engines.mjs';

const shortUnit = { tune: [['DEFAULT_BUDGET = { timeMinutes: 120', 'DEFAULT_BUDGET = { timeMinutes: 0.02']] };
const storedBudget = (db, id) => JSON.parse(db.prepare('SELECT record FROM sessions WHERE id=?').get(id).record).budget;

test('진행 중인 위임의 예산은 새 요청 접수가 거절되면 그대로이고 접수에 성공해야 늘어난다', async () => {
  await withChat('codex', async chat => {
    const sessionId = await chat.create();
    const limits = { timeMinutes: 30, delegations: 4, commands: 3, reviews: 2, checks: 1 };
    await chat.must({ kind: 'set-request-budget', limits });
    await chat.must({ kind: 'set-delegation', enabled: true });
    // Keep a finite budget open without a main turn so send goes through turn admission.
    await chat.must({ kind: 'delegate-direct', sessionId, clientRequestId: randomUUID(), mode: 'generate',
      target: { engine: 'codex' }, task: '<d1> [steps=200] [ms=60]' });
    const { budget } = await chat.state(sessionId);
    assert.equal(budget.state, 'open');
    assert.deepEqual(budget.limits, limits);
    const request = { kind: 'send', sessionId, requestId: randomUUID(), text: '<b1>', budgetSize: 2 };
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try {
      db.exec("CREATE TRIGGER reject_turn BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'reject turn'); END");
      const refused = await chat.session.raw(request);
      assert.match(refused.error, /reject turn/);
      assert.equal(refused.rejectedSend, true);
      const live = await chat.state(sessionId);
      assert.equal(live.turns.length, 0);
      assert.equal(live.budget.id, budget.id);
      assert.deepEqual(live.budget.limits, limits);
      assert.deepEqual(storedBudget(db, sessionId).limits, limits);
      db.exec('DROP TRIGGER reject_turn');
      await chat.must({ kind: 'retry-save' });
      const accepted = await chat.must(request);
      assert.deepEqual(accepted.session.turns.map(turn => turn.id), [request.requestId]);
      assert.equal(accepted.session.budget.id, budget.id);
      assert.equal(accepted.session.budget.limits.timeMinutes, limits.timeMinutes * 2);
      assert.deepEqual(storedBudget(db, sessionId).limits, accepted.session.budget.limits);
    } finally { db.close(); }
  });
});

async function haltRunning(chat, db) {
  const sessionId = await chat.create();
  await chat.must({ kind: 'send', sessionId, requestId: randomUUID(), text: '<b1> [steps=100] [ms=60]', budgetSize: 1 });
  const { turns, budget } = await chat.settled(sessionId);
  assert.deepEqual(marks(engineLog(chat.session.root), 'b'), [1]);
  assert.deepEqual(turns.map(turn => turn.status), ['interrupted']);
  assert.equal(budget.state, 'halted');
  assert.equal(budget.halt.reason, 'time');
  assert.ok(budget.used.activeMs >= budget.limits.timeMinutes * 60000);
  // The turn becomes terminal before its checkpoint and final save. Decide only after that save.
  const status = db.prepare("SELECT json_extract(record, '$.status') AS status FROM turns WHERE session_id=?");
  for (const end = Date.now() + 5000; status.get(sessionId).status !== 'interrupted'; ) {
    assert.ok(Date.now() < end, '중단된 요청이 저장되지 않았어.');
    await pause(30);
  }
  const { attention } = await chat.must({ kind: 'snapshot', sessionId });
  assert.ok(attention.some(item => item.kind === 'budget' && item.key === `budget:${budget.id}`));
  return { sessionId, budget };
}

test('시간 한도에 멈춘 요청을 카드에서 늘리면 같은 예산으로 이어 간다', async () => {
  await withChat('claude', async chat => {
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try {
      const { sessionId, budget } = await haltRunning(chat, db);
      const raised = await chat.must({ kind: 'budget-decide', sessionId, budgetId: budget.id, choice: 'extend' });
      assert.equal(raised.session.budget.state, 'open');
      assert.equal(raised.session.budget.halt, undefined);
      assert.equal(raised.session.budget.limits.timeMinutes, budget.limits.timeMinutes * 2);
      assert.equal(raised.session.budget.used.activeMs, budget.used.activeMs);
      assert.equal(raised.attention.some(item => item.kind === 'budget'), false);
      const state = await chat.settled(sessionId);
      assert.deepEqual(state.turns.map(turn => turn.status), ['interrupted', 'completed']);
      assert.deepEqual(state.turns[1].budget, { sessionId, budgetId: budget.id });
      assert.equal(state.budget.id, budget.id);
    } finally { db.close(); }
  }, shortUnit);
});

test('카드에서 끝내기를 저장하지 못해도 메모리에 남고 다시 저장하면 반영된다', async () => {
  await withChat('claude', async chat => {
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try {
      const { sessionId, budget } = await haltRunning(chat, db);
      db.exec(`CREATE TRIGGER reject_end BEFORE UPDATE ON sessions
        WHEN json_extract(NEW.record, '$.budget.ended.how') = 'user-end' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      const ended = await chat.must({ kind: 'budget-decide', sessionId, budgetId: budget.id, choice: 'end' });
      assert.ok(ended.storage.error);
      assert.equal(ended.attention.some(item => item.kind === 'budget'), false);
      const live = (await chat.state(sessionId)).budget;
      assert.equal(live.id, budget.id);
      assert.equal(live.state, 'closed');
      assert.equal(live.ended.how, 'user-end');
      assert.deepEqual(storedBudget(db, sessionId), budget);
      db.exec('DROP TRIGGER reject_end');
      await chat.must({ kind: 'retry-save' });
      assert.deepEqual(storedBudget(db, sessionId), live);
      assert.equal((await chat.state(sessionId)).turns.length, 1);
    } finally { db.close(); }
  }, shortUnit);
});

test('다른 대화에 맡긴 위임은 보낸 대화에 차감되고 재시작 후에도 사용량은 남고 실행 시작 시각은 사라진다', async () => {
  await withChat('codex', async chat => {
    const lender = await chat.create();
    const borrower = await chat.create();
    await chat.must({ kind: 'set-delegation', enabled: true });
    await chat.send(lender, '<l1> [steps=200] [ms=60]');
    // Let the sender finish its initial dispatch saves before charging it from another chat.
    for (const end = Date.now() + 5000; !marks(engineLog(chat.session.root), 'l').length; ) {
      assert.ok(Date.now() < end, '보낸 대화의 실행이 시작되지 않았어.');
      await pause(30);
    }
    const { budget, turns } = await chat.state(lender);
    assert.equal(budget.used.delegations, 0);
    // The app action's sender belongs on the worker envelope. Observe acceptance in the recipient's snapshot.
    chat.session.post({
      id: randomUUID(), appAction: true,
      sentFrom: { via: 'ai', sessionId: lender, turnId: turns[0].id, chainId: randomUUID(), chainCount: 1, root: { via: 'local' } },
      request: { kind: 'delegate-direct', sessionId: borrower, clientRequestId: randomUUID(), mode: 'generate', target: { engine: 'codex' }, task: '<d1>' },
    });
    for (const end = Date.now() + 5000; ; await pause(30)) {
      const item = (await chat.state(borrower)).delegations?.[0];
      if (item) {
        assert.equal(item.budgetOwner, lender);
        assert.equal(item.budgetId, budget.id);
        break;
      }
      assert.ok(Date.now() < end, '다른 대화에 맡긴 위임이 등록되지 않았어.');
    }
    assert.equal((await chat.state(lender)).budget.used.delegations, 1);
    await chat.session.crash();
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try {
      const saved = storedBudget(db, lender);
      assert.equal(saved.id, budget.id);
      assert.equal(saved.used.delegations, 1);
      assert.ok(saved.activeSince);
    } finally { db.close(); }
    await chat.session.start();
    const restored = (await chat.state(lender)).budget;
    assert.equal(restored.id, budget.id);
    assert.equal(restored.used.delegations, 1);
    assert.equal(restored.activeSince, undefined);
  });
});
