// Check the response and row for a valid revision and the conflict containing the current note for a stale revision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, untilClockMoves, withSession } from './harness/scenario.mjs';

test('N3 수정·충돌', async () => {
  await withSession(async session => {
    const created = await session.call('create', { kind: 'note-save', id: null, body: '원래 제목\n원래 본문', expectedRevision: 0 });
    const id = created.value.id;
    await untilClockMoves(created.value.updatedAt);
    const updated = await session.call('update-right-revision', { kind: 'note-save', id, body: '고친 제목\n고친 본문', expectedRevision: 1 });
    assert.equal(updated.value.revision, 2);
    assert.ok(updated.value.updatedAt > created.value.updatedAt);
    // Saving different text with stale revision 1 causes a conflict.
    const conflict = await session.call('update-stale-revision', { kind: 'note-save', id, body: '늦게 온 글', expectedRevision: 1 });
    assert.ok(conflict.error?.startsWith('LAIR_NOTE_CONFLICT:'));
    // Retrying after a lost response with identical text and a stale revision returns the current note without writing.
    await session.call('replay-same-body', { kind: 'note-save', id, body: '고친 제목\n고친 본문', expectedRevision: 1 });
    await session.call('read', { kind: 'note-read', id });
    await session.close();
    const rows = session.dump(['notes']);
    session.assertTimes();
    checkBaseline('N3-update-conflict', { steps: session.steps, rows });
  });
});
