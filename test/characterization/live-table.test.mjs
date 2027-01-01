// The queue lives in the store's table, not on the conversation object. A change kept after a failed save
// must be carried by the next save and survive a killed app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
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

// A turn built from queued entries must own its attachments: moving the project rewrites their paths in place.
test('대기열에서 시작한 요청의 첨부가 있어도 프로젝트 위치를 바꿀 수 있다', async () => {
  await withChat('codex', async chat => {
    const id = await chat.create();
    const file = join(chat.projectPath, 'one.txt');
    writeFileSync(file, 'one');
    await chat.send(id, '<a0> [compact] [steps=2] [ms=2000]');
    await pause(500);
    const [attachment] = (await chat.must({ kind: 'import-files', sessionId: id, paths: [file] })).session.pendingAttachments;
    await chat.must({ kind: 'send', sessionId: id, requestId: randomUUID(), text: '<h1>', attachmentIds: [attachment.id] });
    await pause(500);
    await chat.must({ kind: 'stop', sessionId: id });
    await chat.settled(id);
    await chat.must({ kind: 'queue-resume', sessionId: id });
    const state = await chat.settled(id);
    assert.equal(state.turns.length, 2, '첨부한 글이 대기열에서 새 요청으로 시작해야 해');
    assert.equal(state.turns[1].attachments[0].mode, 'reference');
    const snapshot = await chat.must({ kind: 'snapshot', sessionId: id });
    const projectId = snapshot.projects.find(project => project.path === chat.projectPath).id;
    const moved = join(dirname(chat.projectPath), 'moved');
    renameSync(chat.projectPath, moved);
    const request = { kind: 'relocate-project', projectId, path: moved };
    const plan = await chat.must({ ...request, dryRun: true });
    await chat.must({ ...request, expectFrom: plan.from, planId: plan.planId });
    assert.equal((await chat.state(id)).turns[1].attachments[0].path, join(moved, 'one.txt'));
  });
});
