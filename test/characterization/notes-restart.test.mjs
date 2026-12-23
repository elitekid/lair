// Save a note, close and reopen the same directory, then compare the list, read result and rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, makeSandbox, untilClockMoves, withSession } from './harness/scenario.mjs';
import { createNormalizer } from './harness/normalize.mjs';
import { sortDumpRows } from './harness/tables.mjs';

const sortRaw = (dump) => sortDumpRows(dump);

test('N6 재기동 뒤 복구', async () => {
  const sandbox = await makeSandbox();
  const normalizer = createNormalizer();
  const t0 = Date.now();
  try {
    const first = await withSession(async session => {
      const a = await session.call('save-A', { kind: 'note-save', id: null, body: '남길 메모 A\n본문', expectedRevision: 0 });
      await untilClockMoves(a.value.updatedAt);
      const b = await session.call('save-B', { kind: 'note-save', id: null, body: '남길 메모 B\n본문', expectedRevision: 0 });
      await untilClockMoves(b.value.updatedAt);
      await session.call('update-A', { kind: 'note-save', id: a.value.id, body: '남길 메모 A 고침\n본문', expectedRevision: 1 });
      const list = await session.call('list-before-restart', { kind: 'notes-list' });
      const read = await session.call('read-before-restart', { kind: 'note-read', id: a.value.id });
      await session.close();
      // Sort normalized rows and check timestamps between t0 and now. Compare raw values separately in the same order.
      const rows = session.dump(['notes'], 'rows.before', t0);
      const rawRows = sortRaw(session.rawDump(['notes']));
      session.assertTimes(t0);
      return { id: a.value.id, list, read, rows, rawRows, steps: session.steps };
    }, { sandbox, normalizer });

    const second = await withSession(async session => {
      const list = await session.call('list-after-restart', { kind: 'notes-list' });
      const read = await session.call('read-after-restart', { kind: 'note-read', id: first.id });
      await session.close();
      const rows = session.dump(['notes'], 'rows.after', t0);
      const rawRows = sortRaw(session.rawDump(['notes']));
      session.assertTimes(t0);
      return { list, read, rows, rawRows, steps: session.steps };
    }, { sandbox, normalizer });

    // Raw values match exactly across restarts.
    assert.deepStrictEqual(second.list, first.list);
    assert.deepStrictEqual(second.read, first.read);
    assert.deepStrictEqual(second.rawRows, first.rawRows);
    assert.deepStrictEqual(second.rows, first.rows);

    checkBaseline('N6-restart', {
      before: first.steps,
      after: second.steps,
      rows: { before: first.rows, after: second.rows },
    });
  } finally {
    await sandbox.remove();
  }
});
