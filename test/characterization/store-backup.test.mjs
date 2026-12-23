// Read session, folder, note and board copies and the backup-records manifest. Enumerate the destination because there is no list request.
// The characterization build checks inline, so temporarily bundle the real verification worker for the same copy. Submit the next backup alongside a note edit.
// Requests cannot interleave during synchronous copying. Check for either complete revision. Saving active turns requires an engine and is excluded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { dumpTables, sortDumpRows } from './harness/tables.mjs';

test('S1 기록 백업과 사본 검증', async () => {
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
    const { session: chat } = await ask({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' });
    const sessionId = chat.id;
    session.normalizer.text(sessionId);
    const folderId = (await ask({ kind: 'create-session-folder', name: '백업 폴더' })).folders.find(f => f.name === '백업 폴더').id;
    session.normalizer.text(folderId);
    await ask({ kind: 'move-session-folder', sessionId, folderId });
    const note = await ask({ kind: 'note-save', id: null, body: '원본', expectedRevision: 0 });
    const board = await ask({ kind: 'board-create', name: '백업 보드' });
    await ask({ kind: 'board-add-text', boardId: board.id, input: { text: '글 카드', x: 10, y: 20, w: 200, h: 100 } });
    const destination = join(session.root, 'copies');
    mkdirSync(destination);
    const request = { kind: 'backup-records', destination };
    const copy = await ask(request);
    const file = join(copy.path, 'lair.sqlite');
    const manifest = JSON.parse(readFileSync(join(copy.path, 'manifest.json'), 'utf8'));
    const rows = dumpTables(copy.path, ['sessions', 'session_folders', 'notes', 'boards', 'board_cards']);
    for (const row of [...rows.sessions, ...rows.session_folders]) row.record = JSON.parse(row.record);

    // Like the app bundle, the bundled file looks for native storage modules in ../documents/native.
    symlinkSync(fileURLToPath(new URL('../../dist/documents', import.meta.url)), join(session.root, 'documents'));
    await build({
      entryPoints: ['backup'].map(name => fileURLToPath(new URL('../../src/backend/' + name + '.ts', import.meta.url))),
      outdir: join(session.root, 'bundle'), outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'],
    });
    const { startCopyCheck } = createRequire(import.meta.url)(join(session.root, 'bundle', 'backup.cjs'));
    const { digest, integrity, copies, projectCopies } = await startCopyCheck(file);
    const tables = Object.fromEntries(Object.entries(digest.tables).map(([name, item]) => [name, item.rows]));
    checkBaseline('S1-records-backup', session.normalizer.normalize({
      request, response: { ...copy, path: '<backup>' }, exists: existsSync(file), rows: sortDumpRows(session.normalizer.normalize(rows)),
      format: manifest.format, ok: manifest.ok, files: manifest.files.map(item => item.path),
      integrity, copies, projectCopies, userVersion: digest.userVersion, tables,
      matchesManifest: JSON.stringify(digest.tables) === JSON.stringify(manifest.database.tables),
    }));

    const [second, write] = await Promise.all([
      ask(request), session.raw({ kind: 'note-save', id: note.id, body: '수정', expectedRevision: 1 }),
    ]);
    const saved = dumpTables(second.path, ['notes']).notes[0];
    const live = session.rawDump(['notes']).notes[0];
    const listing = readdirSync(destination).map(name => ({
      name: name.replace(/lair-backup-\d{8}-\d{6}(-\d+)?/, 'lair-backup-<t>'),
      entries: readdirSync(join(destination, name)).sort(),
    }));
    checkBaseline('S1-overlap', session.normalizer.normalize({
      listing, write, live, ok: second.ok, matchesSource: second.matchesSource,
      consistent: [rows.notes[0], live].some(row => JSON.stringify(row) === JSON.stringify(saved)),
    }));
  });
});
