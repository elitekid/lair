// Check errors for numeric note bodies, reads and deletes of missing IDs and other invalid fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

test('N5 잘못된 요청(메모)', async () => {
  await withSession(async session => {
    const cases = [
      ['save-body-number', { kind: 'note-save', id: null, body: 123, expectedRevision: 0 }],
      ['save-revision-string', { kind: 'note-save', id: null, body: '글', expectedRevision: '0' }],
      ['save-revision-negative', { kind: 'note-save', id: null, body: '글', expectedRevision: -1 }],
      ['save-new-with-revision', { kind: 'note-save', id: null, body: '글', expectedRevision: 3 }],
      ['save-missing-id', { kind: 'note-save', id: MISSING, body: '글', expectedRevision: 1 }],
      ['read-missing-id', { kind: 'note-read', id: MISSING }],
      ['read-empty-id', { kind: 'note-read', id: '' }],
      ['read-number-id', { kind: 'note-read', id: 7 }],
      ['delete-missing-id', { kind: 'note-delete', id: MISSING }],
      ['delete-empty-id', { kind: 'note-delete', id: '' }],
      ['search-number-query', { kind: 'notes-search', query: 5 }],
    ];
    for (const [label, request] of cases) await session.call(label, request);
    assert.deepStrictEqual(session.steps.find(step => step.step === 'save-body-number').response.error, '저장할 메모를 확인하세요.');
    await session.close();
    const rows = session.dump(['notes']);
    assert.deepStrictEqual(rows.notes, [], '잘못된 요청은 행을 만들지 않는다');
    session.assertTimes();
    checkBaseline('N5-invalid', { steps: session.steps, rows });
  });
});
