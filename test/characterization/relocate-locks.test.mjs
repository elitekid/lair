// Check transaction locks and ordering for relocate-project.
// Open lair.sqlite through node:sqlite in a child Node process.
// Two SQLite copies in one process cannot see each other's POSIX locks.
// In production, only separate processes open additional connections while the backend runs.
//  1. Relocation succeeds during a read transaction. The reader sees the old path until it closes the transaction.
//  2. A write transaction (BEGIN IMMEDIATE) blocks relocation without changing any stored fields.
//     Release the lock, preview again and confirm successfully.
//  3. Cache invalidation makes the new path visible in snapshots immediately after confirmation without restarting.
//  4. A normal save (favoriting) succeeds. After restart, integrity_check reports ok and the new path persists.
// Record deterministic plan, result and table fields. Record only rejection status since error messages vary by storage implementation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const HOLDER = `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1]);
process.on('message', ({ op, sql, id }) => {
  if (op === 'close') { db.close(); process.disconnect(); return; }
  let value;
  try { if (op === 'exec') db.exec(sql); else value = db.prepare(sql).get(id); } catch (error) { value = { error: String(error) }; }
  process.send({ value });
});
process.send({ ready: true });`;

// Use one connection in another process and await each response.
function otherProcess(file) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', HOLDER, file], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let pending = new Promise(done => child.once('message', done));
  const call = async (message) => {
    await pending;
    pending = new Promise(done => child.once('message', done));
    child.send(message);
    return (await pending).value;
  };
  return {
    exec: sql => call({ op: 'exec', sql }),
    get: (sql, id) => call({ op: 'get', sql, id }),
    close: async () => {
      await pending;
      const exited = new Promise(done => child.once('exit', done));
      child.send({ op: 'close' });
      await exited;
    },
  };
}

test('L1 프로젝트 위치 바꾸기 잠금·순서', async () => {
  await withSession(async session => {
    const record = [];
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const dbFile = join(session.directory, 'lair.sqlite');
    const norm = (value, label) => session.normalizer.normalize(value, label, { before: 0, after: Date.now() });
    const planView = (plan) => ({ from: plan.from, to: plan.to, oldExists: plan.oldExists, counts: plan.counts, blocks: plan.blocks, sessions: plan.sessionIds.length });
    const rows = () => {
      const dump = session.rawDump(['projects', 'sessions', 'file_favorites']);
      return {
        projects: dump.projects.map(row => JSON.parse(row.record).path).sort(),
        sessions: dump.sessions.map(row => JSON.parse(row.record).projectPath).sort(),
        favorites: dump.file_favorites.map(row => row.path).sort(),
      };
    };
    const step = (label, value) => record.push({ step: label, value: norm(value, label) });

    // 1. Create a workspace, project, session and one favorite file in the session.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const p1 = realpathSync(join(work, 'proj'));
    writeFileSync(join(p1, 'a.txt'), 'a\n');
    const added = must(await session.raw({ kind: 'add-project', path: p1 }), 'add-project');
    const projectId = added.projects.find(item => item.path === p1).id;
    const created = must(await session.raw({ kind: 'create-session', projectPath: p1, engine: 'codex', model: 'char-model' }), 'create-session');
    const sessionId = created.session?.id ?? created.sessions?.find(item => item.projectPath === p1)?.id;
    assert.ok(sessionId, '대화가 만들어져야 해');
    must(await session.raw({ kind: 'set-file-favorite', sessionId, path: join(p1, 'a.txt'), on: true }), 'favorite-a');
    step('rows-initial', rows());

    const relocate = async (label, to) => {
      const plan = must(await session.raw({ kind: 'relocate-project', projectId, path: to, dryRun: true }), `${label}-plan`);
      step(`${label}-plan`, planView(plan));
      return plan;
    };
    const confirm = (plan, to) => session.raw({ kind: 'relocate-project', projectId, path: to, expectFrom: plan.from, planId: plan.planId });

    // 2. Confirm during another reader's transaction. The reader sees the old path until the transaction ends, then the new path.
    const p2 = join(work, 'proj2');
    renameSync(p1, p2);
    const plan2 = await relocate('read-held', p2);
    const reader = otherProcess(dbFile);
    try {
      await reader.exec('BEGIN;');
      const before = await reader.get('SELECT record FROM projects WHERE id=?', projectId);
      const done = await confirm(plan2, p2);
      step('read-held-confirm', { rejected: done.error !== undefined });
      const during = await reader.get('SELECT record FROM projects WHERE id=?', projectId);
      await reader.exec('COMMIT;');
      const after = await reader.get('SELECT record FROM projects WHERE id=?', projectId);
      step('read-held-reader', { before: JSON.parse(before.record).path, during: JSON.parse(during.record).path, after: JSON.parse(after.record).path });
    } finally {
      await reader.close();
    }
    step('rows-after-read-held', rows());

    // 3. Another writer blocks confirmation without changes. Retry successfully after release.
    const p3 = join(work, 'proj3');
    renameSync(p2, p3);
    const plan3 = await relocate('write-held', p3);
    const writer = otherProcess(dbFile);
    try {
      await writer.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE;');
      const refused = await confirm(plan3, p3);
      step('write-held-confirm', { rejected: refused.error !== undefined });
      await writer.exec('ROLLBACK;');
    } finally {
      await writer.close();
    }
    step('rows-after-write-held', rows());
    const plan3b = await relocate('retry', p3);
    const retried = await confirm(plan3b, p3);
    step('retry-confirm', { rejected: retried.error !== undefined });
    step('rows-after-retry', rows());
    const fresh = must(await session.raw({ kind: 'snapshot' }), 'snapshot-after-retry');
    step('snapshot-after-retry', { path: fresh.projects?.find(item => item.id === projectId)?.path, session: fresh.sessions?.find(item => item.id === sessionId)?.projectPath });

    // 4. Check normal backend saves after relocation.
    writeFileSync(join(p3, 'b.txt'), 'b\n');
    must(await session.raw({ kind: 'set-file-favorite', sessionId, path: join(p3, 'b.txt'), on: true }), 'favorite-b');
    const favorites = async (label) => {
      const listed = must(await session.raw({ kind: 'file-favorites', sessionId }), label);
      step(label, listed.session.map(item => item.path).sort());
    };
    await favorites('favorites-listed');

    // 5. Favorites should track project file renames. With another write transaction open, only the file changes.
    must(await session.raw({ kind: 'project-files', action: { kind: 'rename', folder: p3, from: 'a.txt', to: 'c.txt' } }), 'rename-a');
    await favorites('favorites-after-rename');
    const holder = otherProcess(dbFile);
    try {
      await holder.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE;');
      const renamed = await session.raw({ kind: 'project-files', action: { kind: 'rename', folder: p3, from: 'c.txt', to: 'd.txt' } });
      step('rename-write-held', { rejected: renamed.error !== undefined });
      await holder.exec('ROLLBACK;');
    } finally {
      await holder.close();
    }
    await favorites('favorites-after-held-rename');

    // 6. Check integrity and paths after restart.
    await session.close();
    const check = new DatabaseSync(dbFile, { readOnly: true });
    try {
      step('integrity', check.prepare('PRAGMA integrity_check').get());
    } finally {
      check.close();
    }
    await session.start();
    const snapshot = must(await session.raw({ kind: 'snapshot' }), 'snapshot');
    step('restart-project', { path: snapshot.projects?.find(item => item.id === projectId)?.path, session: snapshot.sessions?.find(item => item.id === sessionId)?.projectPath });
    step('rows-after-restart', rows());

    checkBaseline('L1-relocate-locks', record);
  });
});
