// Move a project on disk and update its path through relocate-project preview and confirmation.
// Seed real checkpoints, gaps and cleaned-up worktree history while stopped. Exclude scheduling during engine runs and actual Git worktree repairs.
// Block the late checkpoint_gaps update with a trigger from another connection, check rollback of earlier writes, release and retry.
// Test project-files rename success and failed favorite updates, reading disk and tables separately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sortDumpRows } from './harness/tables.mjs';

const { SessionStore, CheckpointVault } = createRequire(import.meta.url)('../../dist/char/write-fixture.cjs');
const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

test('S6 프로젝트 위치와 파일 즐겨찾기', async () => {
  await withSession(async session => {
    const ask = async request => {
      const result = await session.raw(request);
      assert.equal(result.error, undefined, request.kind + ' ' + result.error);
      return result.value;
    };
    const work = join(session.root, 'work');
    const projectPath = join(work, 'proj');
    mkdirSync(projectPath, { recursive: true });
    await ask({ kind: 'set-workspace', path: work });
    await ask({ kind: 'add-project', path: projectPath });
    const projectId = (await ask({ kind: 'snapshot' })).projects.find(p => p.path === projectPath).id;
    const { session: chat } = await ask({ kind: 'create-session', projectPath, projectId, engine: 'codex', model: 'char-model' });
    const sessionId = chat.id;
    session.normalizer.text(sessionId);
    session.normalizer.addLiteral(session.root.toLowerCase(), '<root>');
    const file = join(projectPath, 'one.txt');
    writeFileSync(file, '즐겨찾기');
    utimesSync(file, 1700000000, 1700000000);
    await ask({ kind: 'create-session-folder', name: '연결', place: { path: projectPath } });
    for (const scope of ['project', 'session']) {
      const value = await ask({ kind: 'set-file-favorite', sessionId, path: file, scope, on: true });
      session.normalizer.normalize(value);
    }
    await session.close();
    const store = new SessionStore(session.directory, { upgrade: false });
    try {
      const vault = new CheckpointVault(session.directory, store);
      const snap = await vault.snapshot({ key: projectPath, dir: projectPath, sessionId, turnId: uid(1), stage: 'before' });
      assert.ok(snap.ok, snap.reason);
      store.markCheckpointGap(projectPath);
      const createdAt = '2026-05-01T00:00:00.000Z';
      const target = store.load().get(sessionId);
      target.turns.push({
        id: uid(1), prompt: '파일 확인', status: 'completed', reply: '확인', progress: '', usage: null,
        createdAt, completedAt: createdAt, attachments: [],
        checkpoint: { key: projectPath, dir: projectPath, before: snap.record.id },
      });
      store.save(target);
      store.saveWorktree({
        id: uid(2), requestId: uid(3), projectId, kind: 'worktree', sourceRoot: projectPath,
        dir: join(projectPath, 'removed'), branch: 'old', baseRef: 'main', baseOid: '1'.repeat(40),
        stage: 'removed', sessionIds: [], createdAt, lastUsedAt: createdAt,
      });
    } finally { store.close(); }
    await session.start();

    const sql = statement => {
      const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try { db.exec('PRAGMA busy_timeout=3000; ' + statement); } finally { db.close(); }
    };
    const blocked = async (table, fn) => {
      sql("CREATE TRIGGER s6_block BEFORE UPDATE ON " + table + " BEGIN SELECT RAISE(ABORT, 's6 blocked'); END;");
      try { return await fn(); } finally { sql('DROP TRIGGER s6_block'); }
    };
    const state = async () => {
      const { session: current, folders, projects } = await ask({ kind: 'snapshot', sessionId });
      const view = session.normalizer.normalize({
        path: current?.projectPath, folders, projects: projects.map(({ id, path, name }) => ({ id, path, name })),
        favorites: await ask({ kind: 'file-favorites', sessionId }),
      });
      const dump = session.rawDump(['projects', 'sessions', 'turns', 'session_folders', 'worktrees', 'file_favorites',
        'checkpoints', 'checkpoint_gaps', 'restore_ops']);
      for (const items of Object.values(dump)) {
        for (const row of items) if (row.record) row.record = JSON.parse(row.record);
      }
      dump.checkpoints = dump.checkpoints.map(({ seq, id, key, repo, record }) => ({
        seq, id, key, repo, record: { key: record.key, dir: record.dir, stage: record.stage, sessionId: record.sessionId, turnId: record.turnId },
      }));
      dump.checkpoint_gaps = dump.checkpoint_gaps.map(({ key }) => ({ key }));
      const archives = [projectPath, join(work, 'moved')].map(key =>
        existsSync(join(session.directory, 'checkpoints', createHash('sha256').update(key).digest('hex').slice(0, 16))));
      return { view, archives, rows: sortDumpRows(session.normalizer.normalize(dump)) };
    };
    const before = await state();
    const path = join(work, 'moved');
    renameSync(projectPath, path);
    const request = { kind: 'relocate-project', projectId, path };
    const relocate = async () => {
      const { planId, ...plan } = await ask({ ...request, dryRun: true });
      assert.equal(typeof planId, 'string');
      const result = await session.raw({ ...request, expectFrom: plan.from, planId });
      return session.normalizer.normalize({ plan, response: result.error ? result : { ok: true }, state: await state() });
    };
    const failed = await blocked('checkpoint_gaps', relocate);
    const retried = await relocate();
    checkBaseline('S6-relocate', { before, failed, retried });

    const rename = async (from, to) => {
      const response = await session.raw({ kind: 'project-files', action: { kind: 'rename', folder: path, from, to } });
      return { response: session.normalizer.normalize(response), from: existsSync(join(path, from)),
        to: existsSync(join(path, to)), state: await state() };
    };
    const renamed = await rename('one.txt', 'two.txt');
    const followFailed = await blocked('file_favorites', () => rename('two.txt', 'three.txt'));
    await session.close();
    await session.start();
    checkBaseline('S6-favorites', { renamed, followFailed, reopened: await state() });
  });
});
