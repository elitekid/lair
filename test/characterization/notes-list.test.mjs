// Create three notes with distinct timestamps and check list order, search results and the list after deletion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, untilClockMoves, withSession } from './harness/scenario.mjs';

test('N4 목록 반영', async () => {
  await withSession(async session => {
    const saved = [];
    for (const [label, body] of [['A', '메모 A 사과\n첫째'], ['B', '메모 B 바나나 사과\n둘째'], ['C', '메모 C 포도\n셋째']]) {
      const note = await session.call(`save-${label}`, { kind: 'note-save', id: null, body, expectedRevision: 0 });
      saved.push(note.value);
      await untilClockMoves(note.value.updatedAt);
    }
    const list = await session.call('list', { kind: 'notes-list' });
    // Most recently edited first (C, B, A).
    assert.deepStrictEqual(list.value.map(note => note.id), [saved[2].id, saved[1].id, saved[0].id]);
    await session.call('search-apple', { kind: 'notes-search', query: '사과' });
    await session.call('search-none', { kind: 'notes-search', query: '없는말' });
    const removed = await session.call('delete-B', { kind: 'note-delete', id: saved[1].id });
    assert.deepStrictEqual(removed, { value: null });
    await session.call('list-after-delete', { kind: 'notes-list' });
    await session.close();
    const rows = session.dump(['notes']);
    session.assertTimes();
    checkBaseline('N4-list', { steps: session.steps, rows });
  });
});
