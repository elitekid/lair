// In a fresh directory, check notes-list, empty notes-search results and automatic board creation by boards-list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

test('N1 빈 조회', async () => {
  await withSession(async session => {
    const list = await session.call('notes-list', { kind: 'notes-list' });
    const search = await session.call('notes-search', { kind: 'notes-search', query: '없는 글' });
    await session.call('boards-list', { kind: 'boards-list' });
    assert.deepStrictEqual(list, { value: [] });
    assert.deepStrictEqual(search, { value: [] });
    await session.close();
    const rows = session.dump(['notes', 'boards', 'board_cards']);
    session.assertTimes();
    checkBaseline('N1-empty', { steps: session.steps, rows });
  });
});
