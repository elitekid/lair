// Check the note-save response and notes row for a new note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

test('N2 생성', async () => {
  await withSession(async session => {
    const saved = await session.call('note-save-new', { kind: 'note-save', id: null, body: '첫 메모 제목\n둘째 줄 본문', expectedRevision: 0 });
    assert.equal(typeof saved.value?.id, 'string');
    assert.equal(saved.value.revision, 1);
    assert.equal(saved.value.createdAt, saved.value.updatedAt);
    await session.call('notes-list', { kind: 'notes-list' });
    await session.close();
    const rows = session.dump(['notes']);
    session.assertTimes();
    checkBaseline('N2-create', { steps: session.steps, rows });
  });
});
