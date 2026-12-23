// Bundle the main process restore.ts temporarily to invoke real restore inspection, preparation and application.
// Use real backend requests for maintenance and pre-restore backup. Reject corrupt headers, mismatched DB versions and future versions, then apply a valid copy and reopen.
// Without an active engine or app window, exclude maintenance refusal during execution and UI restart scheduling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dumpTables, sortDumpRows } from './harness/tables.mjs';

test('S2 기록 복원과 사본 거절', async () => {
  await withSession(async session => {
    // Like the app bundle, the bundled file looks for native storage modules in ../documents/native.
    symlinkSync(fileURLToPath(new URL('../../dist/documents', import.meta.url)), join(session.root, 'documents'));
    await build({
      entryPoints: ['restore'].map(name => fileURLToPath(new URL('../../src/backend/' + name + '.ts', import.meta.url))),
      outdir: join(session.root, 'bundle'), outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'],
    });
    const restore = createRequire(import.meta.url)(join(session.root, 'bundle', 'restore.cjs'));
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
    const { session: chat } = await ask({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' });
    const sessionId = chat.id;
    session.normalizer.text(sessionId);
    const destination = join(session.root, 'copies');
    mkdirSync(destination);
    const request = { kind: 'backup-records', destination };
    const rows = names => {
      const dump = session.rawDump(names);
      for (const items of Object.values(dump)) {
        for (const row of items) if (row.record) row.record = JSON.parse(row.record);
      }
      return sortDumpRows(session.normalizer.normalize(dump));
    };
    const view = async () => {
      const { session: current, sessions, folders, projects, sessionsComplete } = await ask({ kind: 'snapshot', sessionId });
      // The policy version hash includes random session and project IDs.
      const publicFields = ({ rolePolicyRevision, ...item }) => item;
      return session.normalizer.normalize({
        session: current && publicFields(current), sessions, folders, projects: projects.map(publicFields), sessionsComplete,
      });
    };
    const note = await ask({ kind: 'note-save', id: null, body: '백업 시점', expectedRevision: 0 });
    await ask({ kind: 'rename-session', sessionId, title: '백업 제목' });
    const { path } = await ask(request);
    await ask({ kind: 'rename-session', sessionId, title: '바뀐 제목' });
    await ask({ kind: 'note-save', id: note.id, body: '바뀐 본문', expectedRevision: 1 });
    const dataDirectory = session.directory;
    const rejected = {};
    for (const type of ['header', 'mismatch', 'future']) {
      const dir = join(session.root, type);
      cpSync(path, dir, { recursive: true });
      const file = join(dir, 'lair.sqlite');
      if (type === 'header') writeFileSync(file, 'broken header', { flag: 'r+' });
      else {
        const db = new DatabaseSync(file);
        try { db.exec('PRAGMA user_version=9999'); } finally { db.close(); }
        if (type === 'future') {
          const manifest = join(dir, 'manifest.json');
          const value = JSON.parse(readFileSync(manifest, 'utf8'));
          value.database.userVersion = 9999;
          writeFileSync(manifest, JSON.stringify(value));
        }
      }
      try {
        await restore.inspectRecordsBackup(dir, dataDirectory);
        rejected[type] = { accepted: true };
      } catch (error) {
        rejected[type] = { error: error.message, code: error.code, key: error.i18n?.key };
      }
    }
    const tables = ['sessions', 'notes'];
    checkBaseline('S2-rejections', session.normalizer.normalize({ rejected, live: rows(tables) }));

    const { sessions, folders, missingAttachments, userVersion } = await restore.inspectRecordsBackup(path, dataDirectory);
    const plan = await restore.prepareLiveRestore({
      dataDirectory, path, restoreId: '22222222-2222-4222-8222-222222222222', call: ask,
    });
    await session.close();
    const before = dumpTables(plan.preRestoreBackup, ['notes']);
    const result = await restore.applyRestorePlan(dataDirectory);
    await session.start();
    await session.call('restored-note', { kind: 'note-read', id: note.id });
    checkBaseline('S2-records-restore', {
      inspection: { sessions, folders, missingAttachments, userVersion },
      before: session.normalizer.normalize(before), selected: plan.backupPath === path,
      applied: { ok: result?.ok, outcome: result?.outcome, key: result?.messageI18n?.key, sameId: result?.id === plan.restoreId },
      pending: existsSync(join(dataDirectory, 'restore-plan.json')), view: await view(), rows: rows(tables), steps: session.steps,
    });
  });
});
