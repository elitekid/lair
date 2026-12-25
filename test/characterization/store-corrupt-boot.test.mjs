// Save a note and close the store, then test header-only corruption, a committed WAL alone and a read-only database file.
// Record fatal errors or UI and note responses plus filenames across two startups. Only clear read-only mode before the second.
// chmod depends on the account running the test. Without an engine, recovery of turns interrupted by forced shutdown is excluded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { chmodSync, existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';

for (const mode of ['header', 'wal', 'readonly']) {
  test('S4 기동 ' + mode, async () => {
    await withSession(async session => {
      const file = join(session.directory, 'lair.sqlite');
      const note = await session.raw({ kind: 'note-save', id: null, body: '살아 있는 기록', expectedRevision: 0 });
      assert.ok(note.value?.id);
      const wal = mode === 'wal' ? readFileSync(file + '-wal') : null;
      await session.close();
      if (mode === 'header') writeFileSync(file, 'invalid sqlite!!', { flag: 'r+' });
      if (mode === 'wal') {
        assert.ok(wal.length > 32);
        for (const path of [file, file + '-shm']) if (existsSync(path)) unlinkSync(path);
        writeFileSync(file + '-wal', wal);
      }
      if (mode === 'readonly') chmodSync(file, 0o444);
      const files = () => readdirSync(session.directory).map(name =>
        session.normalizer.text(name).replace(/\d{8}-\d{6}|\d{13}/g, '<t>')).sort();
      const boot = async () => {
        try { await session.start(); }
        catch (error) {
          if (!error.message.startsWith('백엔드 기동 실패')) throw error;
          return { fatal: session.normalizer.text(error.message), files: files() };
        }
        const snapshot = await session.raw({ kind: 'snapshot' });
        const notes = await session.raw({ kind: 'notes-list' });
        const opened = files();
        await session.close();
        return session.normalizer.normalize({
          snapshot: snapshot.error ? snapshot : { sessions: snapshot.value.sessions, folders: snapshot.value.folders },
          notes, opened, closed: files(),
        });
      };
      const initial = files();
      let first;
      try { first = await boot(); }
      finally { if (mode === 'readonly' && existsSync(file)) chmodSync(file, 0o600); }
      // Windows opens the database again once it is writable, where the other recording keeps failing as read-only.
      const platform = mode === 'readonly' && process.platform === 'win32' ? '-win32' : '';
      checkBaseline('S4-corrupt-' + mode + platform, { initial, first, reopened: await boot() });
    });
  });
}
