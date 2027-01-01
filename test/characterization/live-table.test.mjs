// The queue lives in the store's table, not on the conversation object. A change kept after a failed save
// must be carried by the next save and survive a killed app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { engineLog, marks, pause, withChat } from './harness/talking-engines.mjs';

const queueOf = state => (state.queue ?? []).map(item => [item.text, item.state]);

test('저장하지 못한 채 멈춰 둔 글은 다음 저장에 실리고 앱이 죽었다 켜져도 남는다', async () => {
  await withChat('codex', async chat => {
    const id = await chat.create();
    await chat.send(id, '<a0> [compact] [steps=2] [ms=4000]');
    await pause(500);
    await chat.send(id, '<h1>');
    await pause(500);
    const file = join(chat.session.directory, 'lair.sqlite');
    const stored = () => {
      const db = new DatabaseSync(file);
      try { return JSON.parse(String(db.prepare('SELECT record FROM sessions WHERE id=?').get(id).record)).queue ?? []; }
      finally { db.close(); }
    };
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TRIGGER no_session_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const stop = await chat.session.raw({ kind: 'stop', sessionId: id });
      await pause(8000);
      // The hold stays in memory while nothing can be written.
      assert.deepEqual(queueOf(await chat.state(id)), [['<h1>', 'held']]);
      assert.notDeepEqual(stored().map(item => item.state), ['held']);
      db.exec('DROP TRIGGER no_session_update');
    } finally { db.close(); }
    await chat.session.raw({ kind: 'retry-save' });
    await chat.send(id, '<n1> [steps=2] [ms=50]');
    const state = await chat.settled(id);
    assert.deepEqual(marks(engineLog(chat.session.root), 'n'), [1]);
    assert.deepEqual(marks(engineLog(chat.session.root), 'h'), []);
    assert.deepEqual(queueOf(state), [['<h1>', 'held']]);
    assert.deepEqual(stored().map(item => [item.text, item.state]), [['<h1>', 'held']]);
    await chat.session.crash();
    await chat.session.start();
    assert.deepEqual(queueOf(await chat.state(id)), [['<h1>', 'held']]);
  });
});
