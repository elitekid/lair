// Text arriving while a request runs goes to its engine at once, in arrival order, exactly once.
// Fake engines record what they read (harness/talking-engines.mjs), so each case compares what was sent with what was read.
// LAIR_CHAR_STEER_ROUNDS multiplies the repeated cases for a bulk run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { assertAllRead, engineLog, marks, pause, upTo, withChat } from './harness/talking-engines.mjs';

const ROUNDS = Number(process.env.LAIR_CHAR_STEER_ROUNDS ?? 1);

// A stop before the engine reads the first text drops the whole turn, and a fake engine can take longer than a fixed pause to start.
async function engineRead(chat, n) {
  for (const end = Date.now() + 10_000; !marks(engineLog(chat.session.root), 'k').includes(n); await pause(20)) assert.ok(Date.now() < end, `엔진이 <k${n}> 을 읽지 않았어`);
}

for (const engine of ['claude', 'codex']) {
  test(`${engine}: 한 차례에 150개를 넣어도 순서대로 한 번씩 읽는다`, async () => {
    await withChat(engine, async chat => {
      const id = await chat.create();
      await chat.send(id, '<m0> [steps=40] [ms=60]');
      await Promise.all(upTo(150).slice(1).map(n => chat.send(id, `<m${n}>`)));
      const state = await chat.settled(id);
      assertAllRead(state);
      assert.deepEqual(marks(engineLog(chat.session.root), 'm'), upTo(150));
      assert.equal(state.turns.length, 1);
    });
  });

  test(`${engine}: 짧은 차례가 끝나고 시작되는 사이에 계속 도착해도 빠짐·중복이 없다`, async () => {
    await withChat(engine, async chat => {
      const chats = await Promise.all([1, 2, 3].map(() => chat.create()));
      const count = 80 * ROUNDS;
      await Promise.all(chats.map(async (id, lane) => {
        // Uneven gaps make messages land while starting, working, finishing and between requests.
        for (let n = 0; n < count; n++) { await chat.send(id, `<l${lane}${String(n).padStart(4, '0')}> [ms=5]`); await pause((n * 7919 + lane * 13) % 45); }
      }));
      const states = await Promise.all(chats.map(id => chat.settled(id)));
      const log = engineLog(chat.session.root);
      states.forEach((state, lane) => {
        assert.deepEqual(marks(log, `l${lane}`), upTo(count));
        assertAllRead(state);
      });
    });
  });

  test(`${engine}: 여러 곳에서 동시에 보내도 접수한 순서대로 한 번씩 읽는다`, async () => {
    await withChat(engine, async chat => {
      const id = await chat.create();
      await chat.send(id, `<start0> [steps=${100 * ROUNDS}] [ms=60]`);
      const sources = [undefined, { remote: true }];
      await Promise.all(upTo(60 * ROUNDS).map(n => chat.send(id, `<s${n}>`, sources[n % 2])));
      const state = await chat.settled(id, 60_000);
      assertAllRead(state);
      const read = marks(engineLog(chat.session.root), 's');
      assert.deepEqual([...read].sort((a, b) => a - b), upTo(60 * ROUNDS));
      assert.deepEqual(state.turns.flatMap(turn => (turn.steers ?? []).map(steer => Number(/<s(\d+)>/.exec(steer.text)[1]))), read);
    });
  });

  test(`${engine}: 중단하면 읽지 않은 글이 저절로 다시 들어가지 않는다`, async () => {
    await withChat(engine, async chat => {
      const id = await chat.create();
      await chat.send(id, '<k0> [steps=4] [ms=1500]');
      await engineRead(chat, 0);
      await Promise.all([1, 2, 3].map(n => chat.send(id, `<k${n}>`)));
      await chat.must({ kind: 'stop', sessionId: id });
      await chat.settled(id);
      await pause(300);
      const read = marks(engineLog(chat.session.root), 'k');
      assert.equal(new Set(read).size, read.length, `두 번 읽었어: ${read}`);
      const state = await chat.state(id);
      assert.equal(state.turns.length, 1);
      // Each message is either read, marked cancelled or kept in the paused queue.
      const shown = [...(state.turns[0].steers ?? []), ...(state.queue ?? [])].map(item => item.text).sort();
      assert.deepEqual(shown, ['<k1>', '<k2>', '<k3>']);
      await chat.send(id, '<k9> [steps=2] [ms=1500]');
      await engineRead(chat, 9);
      // Text sent while the stop is still finishing is new work, not part of what was stopped.
      await Promise.all([chat.must({ kind: 'stop', sessionId: id }).then(() => chat.send(id, '<z1>'))]);
      await chat.settled(id);
      assert.deepEqual(marks(engineLog(chat.session.root), 'z'), [1]);
      assert.equal(marks(engineLog(chat.session.root), 'k').filter(n => n === 9).length, 1);
    });
  });

  test(`${engine}: 예약이 바쁜 대화에 바로 들어가고, 같은 예약의 앞 실행이 도는 동안은 기다린다`, async () => {
    await withChat(engine, async chat => {
      const id = await chat.create();
      const year = new Date().getFullYear() + 2;
      const saved = await chat.must({ kind: 'schedule-save', requestId: randomUUID(), schedule: { name: '예약', prompt: '<sch1>', projectPath: chat.projectPath, engine, model: 'char-model',
        repeat: { kind: 'once', at: `${year}-06-15T09:00` }, chat: { kind: 'same', sessionId: id } } });
      const schedule = saved.schedules.find(item => item.name === '예약');
      await chat.send(id, '<u0> [steps=30] [ms=100]');
      await pause(400);
      await chat.must({ kind: 'schedule-action', id: schedule.id, action: 'run', requestId: randomUUID() });
      await pause(600);
      await chat.must({ kind: 'schedule-action', id: schedule.id, action: 'run', requestId: randomUUID() });
      const state = await chat.settled(id);
      assert.deepEqual(marks(engineLog(chat.session.root), 'sch'), [1]);
      assert.equal(state.turns.length, 1);
      assertAllRead(state);
      const { schedules } = await chat.must({ kind: 'schedule-list', id: schedule.id });
      assert.equal(schedules[0].runs.filter(run => run.phase === 'started').length, 1);
      assert.ok(schedules[0].deferred);
    });
  });
}

test('codex: 압축 중이라 거절당한 글을 받을 수 있게 되면 순서대로 다시 넣는다', async () => {
  await withChat('codex', async chat => {
    const id = await chat.create();
    await chat.send(id, '<r0> [compact] [steps=20] [ms=100]');
    await pause(300);
    for (const n of [1, 2, 3, 4, 5]) await chat.send(id, `<r${n}>`);
    const state = await chat.settled(id);
    assert.deepEqual(marks(engineLog(chat.session.root), 'r'), [0, 1, 2, 3, 4, 5]);
    assert.equal(state.turns.length, 1);
    assertAllRead(state);
  });
});
