// What still waits while a request runs, and what must not wait because of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertAllRead, engineLog, marks, pause, withChat } from './harness/talking-engines.mjs';

const later = () => ({ kind: 'once', at: `${new Date().getFullYear() + 2}-06-15T09:00` });

/** Save a schedule that continues the given chat. Return a function that runs it now. */
async function scheduleIn(chat, engine, sessionId, prompt, extra = {}) {
  const saved = await chat.must({ kind: 'schedule-save', requestId: randomUUID(), schedule: { name: '예약', prompt, projectPath: chat.projectPath, engine, model: 'char-model',
    repeat: later(), chat: { kind: 'same', sessionId }, ...extra } });
  const { id } = saved.schedules.find(item => item.prompt === prompt);
  return () => chat.must({ kind: 'schedule-action', id, action: 'run', requestId: randomUUID() });
}

/** Leave one item paused in the chat: the engine turns it down while compacting, then the person stops the request. */
async function leavePaused(chat, id, put) {
  await chat.send(id, '<a0> [compact] [steps=2] [ms=4000]');
  await pause(500);
  await put();
  await pause(500);
  await chat.must({ kind: 'stop', sessionId: id });
  const state = await chat.settled(id);
  assert.deepEqual(state.queue?.map(item => item.state), ['held']);
}

test('멈춰 둔 글이 있어도 새 글은 바로 들어간다', async () => {
  await withChat('codex', async chat => {
    const id = await chat.create();
    await leavePaused(chat, id, () => chat.send(id, '<h1>'));
    await chat.send(id, '<n1> [steps=20] [ms=60]');
    await pause(300);
    await chat.send(id, '<n2>');
    let state = await chat.settled(id);
    assert.deepEqual(marks(engineLog(chat.session.root), 'n'), [1, 2]);
    assert.deepEqual(state.turns.at(-1).steers.map(steer => [steer.text, steer.status]), [['<n2>', 'delivered']]);
    assert.deepEqual(marks(engineLog(chat.session.root), 'h'), []);
    assert.deepEqual(state.queue.map(item => [item.text, item.state]), [['<h1>', 'held']]);
    await chat.must({ kind: 'queue-resume', sessionId: id });
    state = await chat.settled(id);
    assert.deepEqual(marks(engineLog(chat.session.root), 'h'), [1]);
    assert.deepEqual(state.queue ?? [], []);
  });
});

test('멈춰 둔 앞 실행이 있어도 같은 예약의 다음 실행은 들어간다', async () => {
  await withChat('codex', async chat => {
    const id = await chat.create();
    const run = await scheduleIn(chat, 'codex', id, '<sch1>');
    await leavePaused(chat, id, run);
    await chat.send(id, '<n1> [steps=30] [ms=60]');
    await pause(400);
    await run();
    const state = await chat.settled(id);
    assert.deepEqual(marks(engineLog(chat.session.root), 'sch'), [1]);
    assert.deepEqual(state.turns.at(-1).steers.map(steer => steer.status), ['delivered']);
  });
});

test('대화 설정을 따르는 예약은 도중에 모델을 바꿔도 도는 요청에 들어간다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    const run = await scheduleIn(chat, 'claude', id, '<sch1>');
    await chat.send(id, '<n1> [steps=30] [ms=60]');
    await pause(400);
    await chat.must({ kind: 'set-session-model', sessionId: id, model: 'char-model-2' });
    await run();
    const state = await chat.settled(id);
    assert.equal(state.turns.length, 1);
    assert.deepEqual(marks(engineLog(chat.session.root), 'sch'), [1]);
    assertAllRead(state);
  });
});

test('횟수 상한을 넘긴 하위 결과도 도는 요청에는 들어가고, 쉬는 대화는 깨우지 않는다', async () => {
  await withChat('claude', async chat => {
    const parent = await chat.create();
    const child = (await chat.must({ kind: 'create-session', projectPath: chat.projectPath, engine: 'claude', model: 'char-model', parentSessionId: parent })).session.id;
    const run = await scheduleIn(chat, 'claude', child, '<c1>', { notifyParent: true });
    await chat.send(parent, '<p1> [steps=40] [ms=60]');
    await pause(300);
    await run();
    let state = await chat.settled(parent);
    assert.equal(state.turns.length, 1);
    assert.deepEqual(state.turns[0].steers?.map(steer => [steer.delivery?.length, steer.status]), [[1, 'delivered']]);
    assertAllRead(state);
    await run();
    for (const end = Date.now() + 10_000; Date.now() < end && !(state.queue ?? []).length; state = await chat.state(parent)) await pause(50);
    assert.equal(state.turns.length, 1);
    assert.deepEqual(state.queue.map(item => [item.state, item.chainHeld]), [['held', true]]);
  }, { tune: [['APP_ACTION_CHAIN_LIMIT = 100', 'APP_ACTION_CHAIN_LIMIT = 0']] });
});

for (const [name, budgetSize] of [['예산을 정하지 않은', undefined], ['예산이 끝나 멈춘', 1]]) {
  test(`${name} 요청이 2시간을 넘긴 뒤 온 글도 바로 읽는다`, async () => {
    await withChat('claude', async chat => {
      const id = await chat.create();
      await chat.must({ kind: 'send', sessionId: id, requestId: randomUUID(), text: '<b0> [steps=100] [ms=60]', ...(budgetSize ? { budgetSize } : {}) });
      for (const end = Date.now() + 1500; Date.now() < end;) {
        await pause(20);
        if ((await chat.state(id)).budget?.state === 'halted') break;
      }
      const { budget } = await chat.state(id);
      assert.equal(budget.state, budgetSize ? 'halted' : 'open');
      await chat.must({ kind: 'send', sessionId: id, requestId: randomUUID(), text: '<b1>', budgetSize: 'unlimited' });
      let state = await chat.settled(id);
      // Without a halt the first run outlasts its segment, and the app then opens a second run by itself.
      // Wait for that run: nothing runs or waits in the queue while it is being prepared, and closing is refused then.
      for (const end = Date.now() + 10_000; state.turns.length < 2 && Date.now() < end; state = await chat.settled(id)) await pause(50);
      assert.deepEqual(marks(engineLog(chat.session.root), 'b'), [0, 1]);
      assert.deepEqual(state.queue ?? [], []);
      assert.equal(state.turns.length, 2);
      if (!budgetSize) assert.deepEqual(state.turns[0].steers?.map(steer => steer.text), ['<b1>']);
    }, { tune: [['DEFAULT_BUDGET = { timeMinutes: 120', 'DEFAULT_BUDGET = { timeMinutes: 0.01']] });
  });
}

test('저장하지 못해 거절된 글은 보냈다고 하지 않고, 저장할 수 있게 되면 같은 글을 한 번만 넣는다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    await chat.send(id, '<w0> [steps=150] [ms=100]');
    await pause(500);
    const requestId = randomUUID();
    const send = () => chat.session.raw({ kind: 'send', sessionId: id, requestId, text: '<w1>' });
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    let refused;
    try {
      db.exec("CREATE TRIGGER no_session_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      refused = await send();
      db.exec('DROP TRIGGER no_session_update');
    } finally { db.close(); }
    assert.ok(refused.error);
    // The composer clears a draft only after acceptance and unlocks it on this mark.
    assert.equal(refused.rejectedSend, true);
    assert.deepEqual((await chat.state(id)).turns[0].steers ?? [], []);
    await chat.session.raw({ kind: 'retry-save' });
    const again = await send();
    assert.equal(again.error, undefined, again.error);
    const state = await chat.settled(id);
    assert.deepEqual(marks(engineLog(chat.session.root), 'w'), [0, 1]);
    assertAllRead(state);
  });
});

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The engine outlives the killed app here, as a detached engine does.
// Not on Windows: the engine and its detached command both end with the app there (job objects).
for (const [engine, how] of [['claude', '새 글'], ['codex', '예약']]) {
  test(`일하는 도중 앱이 꺼졌다 켜져도 ${how}은 바로 시작하고, 앞 일은 다시 돌리지 않는다 (${engine})`, async () => {
    await withChat(engine, async chat => {
      const id = await chat.create();
      const run = await scheduleIn(chat, engine, id, '<k1>');
      await chat.send(id, '<k0> [outlive] [steps=600] [ms=100]');
      await pause(1500);
      // A fake engine can take longer than that to start, and on Windows to die with the app.
      const started = () => engineLog(chat.session.root).find(entry => entry.command);
      for (const end = Date.now() + 10_000; !started() && Date.now() < end;) await pause(50);
      const { pid, command } = started();
      const windows = process.platform === 'win32';
      try {
        await chat.session.crash();
        await pause(300);
        for (const end = Date.now() + 10_000; windows && alive(pid) && Date.now() < end;) await pause(50);
        for (const end = Date.now() + 10_000; windows && alive(command) && Date.now() < end;) await pause(50);
        assert.deepEqual([pid, command].map(alive), [!windows, !windows]);
        await chat.session.start();
        assert.deepEqual((await chat.state(id)).turns.map(turn => turn.status), ['unknown']);
        await (how === '예약' ? run() : chat.send(id, '<k1>'));
        for (const end = Date.now() + 10_000; Date.now() < end && (await chat.state(id)).turns.length < 2;) await pause(50);
        let state = await chat.settled(id);
        assert.deepEqual([pid, command].map(alive), [false, false]);
        await chat.send(id, '<k2>');
        state = await chat.settled(id);
        const log = engineLog(chat.session.root).filter(entry => !entry.command);
        assert.deepEqual(state.turns.map(turn => turn.status), ['unknown', 'completed', 'completed']);
        assert.equal(state.turns[0].unknownResolvedAt, undefined);
        assert.deepEqual(marks(log, 'k'), [0, 1, 2]);
        assert.deepEqual(log.map(entry => /도중에 끊겼다|broke off midway/.test(entry.text)), [false, true, false]);
        assert.deepEqual(state.queue ?? [], []);
        // An engine that ended normally leaves no record behind.
        await chat.session.close();
        assert.deepEqual(readdirSync(join(chat.session.directory, 'engine-live')), []);
      } finally {
        // Ended before the test folder is removed, because it would hold it.
        if (windows && alive(command)) process.kill(command);
      }
    });
  });
}
