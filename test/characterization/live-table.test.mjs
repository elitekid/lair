// The queue lives in the store's table, not on the conversation object. A change kept after a failed save
// must be carried by the next save and survive a killed app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { realpathSync, renameSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { readDelegationsRaw } from './harness/delegations.mjs';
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

// Finish a request whose result cannot be stored, then let writes work again. A few requests are accepted in that state.
async function holdResult(chat, session, start = id => chat.send(id, '<a0> [steps=2] [ms=50]')) {
  const id = session ?? await chat.create();
  const file = join(chat.session.directory, 'lair.sqlite');
  const db = new DatabaseSync(file);
  const triggers = ['turns', 'turn_details'].flatMap(table => ['INSERT', 'UPDATE'].map(op => ({ name: `no_${table}_${op}`, table, op })));
  try {
    for (const { name, table, op } of triggers) db.exec(`CREATE TRIGGER ${name} BEFORE ${op} ON ${table}
      WHEN json_extract(NEW.record, '$.status') = 'completed' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await start(id);
    for (const end = Date.now() + 30_000; ; await pause(50)) {
      if ((await chat.must({ kind: 'snapshot', sessionId: id })).storage.pendingResults === 1) break;
      assert.ok(Date.now() < end, 'no held result');
    }
    for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
  } finally { db.close(); }
  return { id, file };
}

async function moveProject(chat) {
  const moved = `${chat.projectPath}-moved`;
  renameSync(chat.projectPath, moved);
  const to = realpathSync(moved);
  const snapshot = await chat.must({ kind: 'snapshot' });
  const projectId = snapshot.projects.find(item => item.path === chat.projectPath).id;
  const plan = await chat.must({ kind: 'relocate-project', projectId, path: to, dryRun: true });
  await chat.must({ kind: 'relocate-project', projectId, path: to, expectFrom: plan.from, planId: plan.planId });
  return to;
}

function storedFolders(file, id) {
  const db = new DatabaseSync(file);
  try { return db.prepare('SELECT record FROM turns WHERE session_id=?').all(id).map(row => JSON.parse(String(row.record)).checkpoint?.dir); }
  finally { db.close(); }
}

// The retry must not write older records over what was accepted meanwhile:
// a tag is a change to the conversation, moving the project folder rewrites the finished turn itself.
test('결과 저장이 실패한 뒤 단 태그와 옮긴 프로젝트 위치는 저장을 다시 시도해도 남는다', async () => {
  await withChat('codex', async chat => {
    const { id, file } = await holdResult(chat);
    await chat.must({ kind: 'create-tag', name: 'kept', color: '#ff0000', sessionId: id });
    const { tagId } = await chat.state(id);
    assert.ok(tagId);
    const to = await moveProject(chat);
    const { storage } = await chat.must({ kind: 'retry-save' });
    assert.equal(storage.pendingResults, 0);
    await chat.session.crash();
    await chat.session.start();
    const state = await chat.state(id);
    assert.equal(state.tagId, tagId);
    assert.deepEqual(state.turns.map(turn => [turn.status, turn.persistenceError]), [['completed', undefined]]);
    assert.deepEqual(storedFolders(file, id), [to]);
  });
});

// A retry that stores the held turn and then stops (killed app, disk full again) must not leave the old folder behind.
test('프로젝트 위치를 옮긴 뒤 저장 재시도가 중간에 멈춰도 새 위치가 남는다', async () => {
  await withChat('codex', async chat => {
    const { id, file } = await holdResult(chat);
    const to = await moveProject(chat);
    const db = new DatabaseSync(file);
    try {
      for (const op of ['INSERT', 'UPDATE']) db.exec(`CREATE TRIGGER no_moved_${op} BEFORE ${op} ON turns
        WHEN json_extract(NEW.record, '$.checkpoint.dir') = '${to.replaceAll("'", "''")}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    } finally { db.close(); }
    await chat.session.raw({ kind: 'retry-save' });
    await chat.session.crash();
    await chat.session.start();
    assert.deepEqual(storedFolders(file, id), [to]);
  });
});

// The report of a held child result starts its parent, which must not happen while the folder is still at the old path.
test('저장하지 못한 하위 결과가 있어도 프로젝트 위치를 옮긴 뒤 부모에게 전달된다', async () => {
  await withChat('codex', async chat => {
    const parent = await chat.create(), child = await chat.create();
    await chat.must({ kind: 'session-set-parent', sessionId: child, parentSessionId: parent });
    // A person's own text in a child is not reported to its parent, a scheduled run set to notify it is.
    await holdResult(chat, child, async sessionId => {
      const { schedules } = await chat.must({ kind: 'schedule-save', requestId: randomUUID(), schedule: { name: 'report', prompt: '<a0>', engine: 'codex', model: 'char-model',
        projectPath: chat.projectPath, chat: { kind: 'same', sessionId }, notifyParent: true, repeat: { kind: 'once', at: `${new Date().getFullYear() + 2}-06-15T09:00` } } });
      await chat.must({ kind: 'schedule-action', id: schedules.at(-1).id, action: 'run', requestId: randomUUID() });
    });
    assert.equal((await chat.state(parent)).turns.length, 0, 'the report must still be waiting for the save');
    await moveProject(chat);
    await pause(1000);
    const state = await chat.settled(parent);
    assert.deepEqual([(state.queue ?? []).map(item => item.state), state.turns.map(turn => turn.status)], [[], ['completed']]);
  });
});

// A restart runs an engine, clears the thread and sends the next text, all on top of a result that is not stored yet.
test('결과 저장이 실패하면 예약한 새로 시작은 하지 않고 건너뛴다', async () => {
  await withChat('claude', async chat => {
    const id = await chat.create();
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    const triggers = ['turns', 'turn_details'].flatMap(table => ['INSERT', 'UPDATE'].map(op => ({ name: `no_${table}_${op}`, table, op })));
    try {
      // Only the result write fails: later writes, which change the suggestion's state, go through.
      for (const { name, table, op } of triggers) db.exec(`CREATE TRIGGER ${name} BEFORE ${op} ON ${table}
        WHEN json_extract(NEW.record, '$.status') = 'completed' AND json_extract(NEW.record, '$.restartAsk.state') = 'pending' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      await chat.send(id, '<a0> [fresh=<n1>]');
      for (const end = Date.now() + 30_000; ; await pause(50)) {
        if ((await chat.must({ kind: 'snapshot', sessionId: id })).storage.pendingResults === 1) break;
        assert.ok(Date.now() < end, 'no held result');
      }
      await pause(1500);
      const state = await chat.state(id);
      const sent = engineLog(chat.session.root).filter(entry => entry.engine === 'claude' && entry.run);
      for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
      await chat.must({ kind: 'retry-save' });
      assert.deepEqual([state.turns.length, state.turns[0].restartAsk?.state, (state.compactions ?? []).length, sent.length], [1, 'skipped', 0, 1]);
    } finally { db.close(); }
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

const workerRequests = chat => engineLog(chat.session.root).filter(entry => entry.id?.startsWith('worker-'));

const direct = (sessionId, task) => ({
  kind: 'delegate-direct', sessionId, clientRequestId: randomUUID(), mode: 'generate', target: { engine: 'codex' }, task,
});

async function completedDelegation(chat, sessionId, task) {
  await chat.must({ kind: 'set-delegation', enabled: true });
  await chat.must(direct(sessionId, task));
  for (const end = Date.now() + 30_000; ; ) {
    const item = (await chat.state(sessionId)).delegations?.find(row => row.task === task);
    assert.ok(item);
    if (item.status !== 'running') {
      assert.equal(item.status, 'completed', item.error);
      return item;
    }
    if (Date.now() >= end) assert.fail('위임이 끝나지 않았어.');
    await pause(50);
  }
}

test('위임 완료 저장이 실패해도 다음 저장과 재시작 뒤에 같은 실행과 답이 남는다', async () => {
  await withChat('codex', async chat => {
    const sessionId = await chat.create();
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    let id, runId;
    try {
      db.exec(`CREATE TRIGGER reject_finish BEFORE INSERT ON delegations
        WHEN json_extract(NEW.record, '$.status') = 'completed' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      const item = await completedDelegation(chat, sessionId, '<d1> [steps=1] [ms=50]');
      id = item.id;
      assert.equal(item.hasResult, true);
      const [started] = readDelegationsRaw(db, sessionId);
      assert.equal(started.status, 'running');
      assert.equal(started.runs.length, 1);
      runId = started.runs[0].id;
      assert.ok(runId);
      db.exec('DROP TRIGGER reject_finish');
      await chat.must({ kind: 'retry-save' });
      const [saved] = readDelegationsRaw(db, sessionId);
      assert.equal(saved.status, 'completed');
      assert.deepEqual(saved.runs.map(run => run.id), [runId]);
      for (const key of ['progress', 'pendingApproval', 'applyWaiting', 'hasResult']) assert.equal(key in saved, false);
    } finally { db.close(); }
    await chat.session.crash();
    await chat.session.start();
    const state = await chat.state(sessionId);
    assert.deepEqual(state.delegations.map(item => [item.id, item.status]), [[id, 'completed']]);
    const reopened = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try { assert.deepEqual(readDelegationsRaw(reopened, sessionId)[0].runs.map(run => run.id), [runId]); }
    finally { reopened.close(); }
    const body = await chat.must({ kind: 'read-delegation', sessionId, delegationId: id });
    assert.equal(body.result, 'done');
    assert.deepEqual(marks(workerRequests(chat), 'd'), [1]);
  });
});

test('처음 저장하지 못한 위임은 다음 저장에도 생기지 않고 실행되지 않는다', async () => {
  await withChat('codex', async chat => {
    const sessionId = await chat.create();
    await chat.must({ kind: 'set-delegation', enabled: true });
    const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
    try {
      db.exec("CREATE TRIGGER reject_start BEFORE INSERT ON delegations BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const response = await chat.session.raw(direct(sessionId, '<d2>'));
      assert.match(response.error, /disk full/);
      assert.deepEqual((await chat.state(sessionId)).delegations ?? [], []);
      db.exec('DROP TRIGGER reject_start');
      await chat.must({ kind: 'retry-save' });
      assert.deepEqual(readDelegationsRaw(db, sessionId), []);
      assert.deepEqual(marks(workerRequests(chat), 'd'), []);
    } finally { db.close(); }
  });
});

test('휴지통에 둔 대화를 재시작 후 복원해도 위임과 답을 읽을 수 있다', async () => {
  await withChat('codex', async chat => {
    const sessionId = await chat.create();
    const item = await completedDelegation(chat, sessionId, '<d3>');
    await chat.settled(sessionId);
    // The delivery turn reads as completed a moment before its run is released.
    for (const end = Date.now() + 30_000; ; await pause(50)) {
      const { error } = await chat.session.raw({ kind: 'delete-session', sessionId });
      if (!error) break;
      assert.ok(Date.now() < end, error);
    }
    await chat.session.crash();
    const { SessionStore, delegationsOf } = createRequire(import.meta.url)('../../dist/char/write-fixture.cjs');
    const store = new SessionStore(chat.session.directory, { upgrade: false });
    try {
      store.load();
      const trashed = store.trash.sessions.get(sessionId);
      assert.ok(trashed);
      assert.equal(Object.hasOwn(trashed, 'delegations'), false);
      assert.deepEqual(delegationsOf(trashed).map(row => row.id), [item.id]);
    } finally { store.close(); }
    await chat.session.start();
    await chat.must({ kind: 'undo-delete-session', sessionId });
    assert.deepEqual((await chat.state(sessionId)).delegations.map(row => row.id), [item.id]);
    const body = await chat.must({ kind: 'read-delegation', sessionId, delegationId: item.id });
    assert.equal(body.task, item.task);
    assert.equal(body.result, 'done');
  });
});
