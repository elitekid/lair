// Record backend errors, codes and messages for rejected and just-valid inputs across 39 session execution, queue and delegation request types.
// Use missing session IDs for valid cases to distinguish downstream errors from paired validation rejections.
// Summarize object response values over 2000 JSON characters by sorted top-level keys. Preserve errors and smaller values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';
const REQ = '33333333-3333-4333-8333-333333333333';
const REQ2 = '33333333-3333-4333-8333-333333333334';
const ITEM = '44444444-4444-4444-8444-444444444444';
const DELEG = '55555555-5555-4555-8555-555555555555';
const ATTEMPT = '66666666-6666-4666-8666-666666666666';
const APPROVAL = '77777777-7777-4777-8777-777777777777';
const ATT = '88888888-8888-4888-8888-888888888888';
const ATT2 = '88888888-8888-4888-8888-888888888889';
const AT = '2026-10-16T00:00:00.000Z';

const uuids = count => Array.from({ length: count }, (_, i) => `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`);
const docs = count => Array.from({ length: count }, (_, i) => `/tmp/lair-i1-doc-${i}.md`);
const BAD = 'not-a-uuid';

const approval = extra => ({ kind: 'respond-approval', sessionId: SESSION, turnId: TURN, attemptId: ATTEMPT, approvalId: APPROVAL, decision: 'accept', ...extra });
const direct = extra => ({ kind: 'delegate-direct', sessionId: SESSION, clientRequestId: REQ, task: '조사', ...extra });
const change = extra => ({ kind: 'delegation-change', sessionId: SESSION, delegationId: DELEG, ...extra });
const restart = extra => ({ kind: 'restart-session', sessionId: SESSION, requestId: REQ, documents: [], ...extra });

const CASES = [
  // Send, prepare and receipts
  ['send-bad-session-id', { kind: 'send', sessionId: BAD, requestId: REQ, text: '안녕' }],
  ['send-request-id-missing', { kind: 'send', sessionId: SESSION, text: '안녕' }],
  ['send-text-number', { kind: 'send', sessionId: SESSION, requestId: REQ, text: 5 }],
  ['send-text-50001', { kind: 'send', sessionId: SESSION, requestId: REQ, text: 'a'.repeat(50001) }],
  ['send-attachments-17', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '글', attachmentIds: uuids(17) }],
  ['send-attachments-duplicate', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '글', attachmentIds: [ATT, ATT] }],
  ['send-empty-text-no-attachment', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '   ' }],
  ['send-prepared-id-differs', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '글', preparedRequestId: REQ2 }],
  ['prepare-send-bad-session-id', { kind: 'prepare-send', sessionId: BAD, requestId: REQ, text: '안녕' }],
  ['prepare-send-text-50001', { kind: 'prepare-send', sessionId: SESSION, requestId: REQ, text: 'a'.repeat(50001) }],
  ['prepare-send-attachments-17', { kind: 'prepare-send', sessionId: SESSION, requestId: REQ, text: '글', attachmentIds: uuids(17) }],
  ['prepare-send-attachments-duplicate', { kind: 'prepare-send', sessionId: SESSION, requestId: REQ, text: '글', attachmentIds: [ATT, ATT] }],
  ['prepare-send-empty-text-no-attachment', { kind: 'prepare-send', sessionId: SESSION, requestId: REQ, text: '' }],
  ['request-receipt-bad-session-id', { kind: 'request-receipt', sessionId: BAD, requestId: REQ }],
  ['request-receipt-hash-63', { kind: 'request-receipt', sessionId: SESSION, requestId: REQ, expectedContentHash: 'a'.repeat(63) }],
  ['request-receipt-request-id-missing', { kind: 'request-receipt', sessionId: SESSION }],
  ['list-prepared-bad-session-id', { kind: 'list-prepared', sessionId: BAD }],
  ['list-prepared-session-id-missing', { kind: 'list-prepared' }],
  ['discard-prepared-zero-ids', { kind: 'discard-prepared', sessionId: SESSION, requestIds: [] }],
  ['discard-prepared-101-ids', { kind: 'discard-prepared', sessionId: SESSION, requestIds: uuids(101) }],
  ['discard-prepared-not-array', { kind: 'discard-prepared', sessionId: SESSION, requestIds: REQ }],
  ['dismiss-prepared-zero-ids', { kind: 'dismiss-prepared', sessionId: SESSION, requestIds: [] }],
  ['dismiss-prepared-bad-id', { kind: 'dismiss-prepared', sessionId: SESSION, requestIds: [BAD] }],
  ['repeat-turn-bad-session-id', { kind: 'repeat-turn', sessionId: BAD, turnId: TURN, requestId: REQ }],
  ['repeat-turn-turn-id-missing', { kind: 'repeat-turn', sessionId: SESSION, requestId: REQ }],
  ['repeat-turn-request-id-bad', { kind: 'repeat-turn', sessionId: SESSION, turnId: TURN, requestId: BAD }],
  // Approval, stopping and recovery
  ['respond-approval-bad-session-id', approval({ sessionId: BAD })],
  ['respond-approval-decision-bad', approval({ decision: 'maybe' })],
  ['respond-approval-scope-bad', approval({ scope: 'forever' })],
  ['respond-approval-content-array', approval({ content: [1] })],
  ['respond-approval-answers-5', approval({ answers: { a: '1', b: '2', c: '3', d: '4', e: '5' } })],
  ['respond-approval-by-81', approval({ by: 'b'.repeat(81) })],
  // Test one invalid and one of two valid answer source codes with missing sessions to distinguish downstream errors.
  ['respond-approval-by-from-bad', approval({ byFrom: 'pc' })],
  ['respond-approval-by-from-device', approval({ byFrom: 'device', byDevice: ITEM })],
  ['stop-bad-session-id', { kind: 'stop', sessionId: BAD }],
  ['stop-session-id-missing', { kind: 'stop' }],
  ['retry-save-unknown-field-kind-number', { kind: 5 }],
  ['resolve-unknown-bad-session-id', { kind: 'resolve-unknown', sessionId: BAD, turnId: TURN }],
  ['resolve-unknown-turn-id-missing', { kind: 'resolve-unknown', sessionId: SESSION }],
  ['recovery-now-bad-session-id', { kind: 'recovery-now', sessionId: BAD, turnId: TURN }],
  ['recovery-now-turn-id-bad', { kind: 'recovery-now', sessionId: SESSION, turnId: 5 }],
  ['recovery-cancel-bad-session-id', { kind: 'recovery-cancel', sessionId: BAD, turnId: TURN }],
  ['recovery-cancel-turn-id-missing', { kind: 'recovery-cancel', sessionId: SESSION }],
  ['continue-with-account-bad-session-id', { kind: 'continue-with-account', sessionId: BAD, turnId: TURN, account: null }],
  ['continue-with-account-account-bad', { kind: 'continue-with-account', sessionId: SESSION, turnId: TURN, account: 'x y/z' }],
  ['continue-with-account-account-missing', { kind: 'continue-with-account', sessionId: SESSION, turnId: TURN }],
  ['restart-session-bad-session-id', restart({ sessionId: BAD })],
  ['restart-session-documents-121', restart({ documents: docs(121) })],
  ['restart-session-document-relative', restart({ documents: ['relative/doc.md'] })],
  ['restart-session-document-4097', restart({ documents: ['/' + 'a'.repeat(4096)] })],
  ['restart-session-documents-missing', { kind: 'restart-session', sessionId: SESSION, requestId: REQ }],
  ['summarize-handoff-bad-session-id', { kind: 'summarize-handoff', sessionId: BAD, requestId: REQ }],
  ['summarize-handoff-request-id-missing', { kind: 'summarize-handoff', sessionId: SESSION }],
  ['compact-bad-session-id', { kind: 'compact', sessionId: BAD, requestId: REQ }],
  ['compact-draft-revision-negative', { kind: 'compact', sessionId: SESSION, requestId: REQ, draftRevision: -1 }],
  ['compact-draft-revision-fraction', { kind: 'compact', sessionId: SESSION, requestId: REQ, draftRevision: 1.5 }],
  ['terminal-signal-bad-session-id', { kind: 'terminal-signal', sessionId: BAD, signal: 'done' }],
  ['terminal-signal-signal-bad', { kind: 'terminal-signal', sessionId: SESSION, signal: 'exit' }],
  ['remove-attachment-bad-session-id', { kind: 'remove-attachment', sessionId: BAD, attachmentId: ATT }],
  ['remove-attachment-attachment-id-missing', { kind: 'remove-attachment', sessionId: SESSION }],
  // Status, queue, read state and deletion
  ['snapshot-bad-session-id', { kind: 'snapshot', sessionId: BAD }],
  ['snapshot-turn-limit-zero', { kind: 'snapshot', turnLimit: 0 }],
  ['snapshot-turn-limit-100001', { kind: 'snapshot', turnLimit: 100001 }],
  ['queue-edit-bad-session-id', { kind: 'queue-edit', sessionId: BAD, itemId: ITEM, text: '글' }],
  ['queue-edit-text-50001', { kind: 'queue-edit', sessionId: SESSION, itemId: ITEM, text: 'a'.repeat(50001) }],
  ['queue-edit-text-missing', { kind: 'queue-edit', sessionId: SESSION, itemId: ITEM }],
  ['queue-cancel-bad-session-id', { kind: 'queue-cancel', sessionId: BAD, itemId: ITEM }],
  ['queue-cancel-item-id-missing', { kind: 'queue-cancel', sessionId: SESSION }],
  ['queue-send-bad-session-id', { kind: 'queue-send', sessionId: BAD, itemId: ITEM }],
  ['queue-send-item-id-bad', { kind: 'queue-send', sessionId: SESSION, itemId: 7 }],
  ['queue-resume-bad-session-id', { kind: 'queue-resume', sessionId: BAD }],
  ['queue-resume-session-id-missing', { kind: 'queue-resume' }],
  ['queue-clear-bad-session-id', { kind: 'queue-clear', sessionId: BAD }],
  ['queue-clear-session-id-number', { kind: 'queue-clear', sessionId: 5 }],
  ['mark-seen-bad-session-id', { kind: 'mark-seen', sessionId: BAD, through: AT }],
  ['mark-seen-through-41', { kind: 'mark-seen', sessionId: SESSION, through: 'Fri Oct 16 2026 00:00:00 GMT+0000 (UTCxx)' }],
  ['mark-seen-through-not-date', { kind: 'mark-seen', sessionId: SESSION, through: 'yesterday' }],
  ['mark-seen-through-missing', { kind: 'mark-seen', sessionId: SESSION }],
  ['delete-session-bad-session-id', { kind: 'delete-session', sessionId: BAD }],
  ['delete-session-session-id-missing', { kind: 'delete-session' }],
  ['undo-delete-session-bad-session-id', { kind: 'undo-delete-session', sessionId: BAD }],
  ['undo-delete-session-session-id-number', { kind: 'undo-delete-session', sessionId: 5 }],
  ['end-temporary-bad-session-id', { kind: 'end-temporary', sessionId: BAD }],
  ['end-temporary-stop-false', { kind: 'end-temporary', sessionId: SESSION, stop: false }],
  // Delegation
  ['stop-delegation-bad-session-id', { kind: 'stop-delegation', sessionId: BAD, delegationId: DELEG }],
  ['stop-delegation-delegation-id-missing', { kind: 'stop-delegation', sessionId: SESSION }],
  ['delegation-approval-bad-session-id', { kind: 'delegation-approval', sessionId: BAD, delegationId: DELEG, approvalId: APPROVAL, decision: 'accept' }],
  ['delegation-approval-decision-bad', { kind: 'delegation-approval', sessionId: SESSION, delegationId: DELEG, approvalId: APPROVAL, decision: 'cancel' }],
  ['delegation-approval-approval-id-missing', { kind: 'delegation-approval', sessionId: SESSION, delegationId: DELEG, decision: 'accept' }],
  ['delegation-retry-bad-session-id', { kind: 'delegation-retry', sessionId: BAD, delegationId: DELEG }],
  ['delegation-retry-delegation-id-bad', { kind: 'delegation-retry', sessionId: SESSION, delegationId: BAD }],
  ['delegation-release-bad-session-id', { kind: 'delegation-release', sessionId: BAD, delegationId: DELEG }],
  ['delegation-release-delegation-id-missing', { kind: 'delegation-release', sessionId: SESSION }],
  ['delegate-direct-bad-session-id', direct({ sessionId: BAD })],
  ['delegate-direct-client-request-id-missing', { kind: 'delegate-direct', sessionId: SESSION, task: '조사' }],
  ['delegate-direct-task-number', direct({ task: 5 })],
  ['delegate-direct-task-20001', direct({ task: 'a'.repeat(20001) })],
  ['delegate-direct-folder-4097', direct({ folder: 'f'.repeat(4097) })],
  ['delegate-direct-role-bad', direct({ role: 'wizard' })],
  ['delegate-direct-target-engine-bad', direct({ target: { engine: 'nope' } })],
  ['delegate-direct-target-number', direct({ target: 5 })],
  ['delegation-view-action-undo', { kind: 'delegation-view', action: 'undo', sessionId: SESSION, delegationId: DELEG, attemptId: ATTEMPT }],
  ['delegation-view-bad-session-id', { kind: 'delegation-view', action: 'apply', sessionId: BAD, delegationId: DELEG, attemptId: ATTEMPT }],
  ['delegation-view-attempt-id-missing', { kind: 'delegation-view', action: 'apply', sessionId: SESSION, delegationId: DELEG }],
  ['delegation-change-bad-session-id', change({ sessionId: BAD, action: 'undo' })],
  ['delegation-change-action-bad', change({ action: 'explode' })],
  ['delegation-change-apply-version-201', change({ action: 'apply', attemptId: ATTEMPT, version: 'v'.repeat(201) })],
  ['delegation-change-apply-version-empty', change({ action: 'apply', attemptId: ATTEMPT, version: '' })],
  ['delegation-change-schedule-apply-attempt-missing', change({ action: 'schedule-apply' })],
];

// For valid neighbors, the third field names the paired rejection in CASES.
const VALID = [
  ['send-text-50000', { kind: 'send', sessionId: SESSION, requestId: REQ, text: 'a'.repeat(50000) }, 'send-text-50001'],
  ['send-attachments-16', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '글', attachmentIds: uuids(16) }, 'send-attachments-17'],
  ['send-attachments-distinct-two', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '글', attachmentIds: [ATT, ATT2] }, 'send-attachments-duplicate'],
  ['send-empty-text-one-attachment', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '', attachmentIds: [ATT] }, 'send-empty-text-no-attachment'],
  ['send-prepared-id-same', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '글', preparedRequestId: REQ }, 'send-prepared-id-differs'],
  ['send-valid-ids', { kind: 'send', sessionId: SESSION, requestId: REQ, text: '안녕' }, 'send-bad-session-id'],
  ['prepare-send-text-50000', { kind: 'prepare-send', sessionId: SESSION, requestId: REQ, text: 'a'.repeat(50000) }, 'prepare-send-text-50001'],
  ['prepare-send-attachments-16', { kind: 'prepare-send', sessionId: SESSION, requestId: REQ, text: '글', attachmentIds: uuids(16) }, 'prepare-send-attachments-17'],
  ['prepare-send-empty-text-one-attachment', { kind: 'prepare-send', sessionId: SESSION, requestId: REQ, text: '', attachmentIds: [ATT] }, 'prepare-send-empty-text-no-attachment'],
  ['request-receipt-hash-64', { kind: 'request-receipt', sessionId: SESSION, requestId: REQ, expectedContentHash: 'a'.repeat(64) }, 'request-receipt-hash-63'],
  ['request-receipt-plain', { kind: 'request-receipt', sessionId: SESSION, requestId: REQ }, 'request-receipt-bad-session-id'],
  ['list-prepared-valid', { kind: 'list-prepared', sessionId: SESSION }, 'list-prepared-bad-session-id'],
  ['list-prepared-all-plain', { kind: 'list-prepared-all' }, 'list-prepared-bad-session-id'],
  ['discard-prepared-one-id', { kind: 'discard-prepared', sessionId: SESSION, requestIds: [REQ] }, 'discard-prepared-zero-ids'],
  ['discard-prepared-100-ids', { kind: 'discard-prepared', sessionId: SESSION, requestIds: uuids(100) }, 'discard-prepared-101-ids'],
  ['discard-prepared-100-with-duplicate', { kind: 'discard-prepared', sessionId: SESSION, requestIds: [...uuids(99), uuids(1)[0]] }, 'discard-prepared-101-ids'],
  ['dismiss-prepared-one-id', { kind: 'dismiss-prepared', sessionId: SESSION, requestIds: [REQ] }, 'dismiss-prepared-zero-ids'],
  ['repeat-turn-valid', { kind: 'repeat-turn', sessionId: SESSION, turnId: TURN, requestId: REQ }, 'repeat-turn-bad-session-id'],
  ['respond-approval-answers-4', approval({ answers: { a: '1', b: '2', c: '3', d: '4' } }), 'respond-approval-answers-5'],
  ['respond-approval-by-80', approval({ by: 'b'.repeat(80) }), 'respond-approval-by-81'],
  ['respond-approval-content-object', approval({ content: { a: 1 } }), 'respond-approval-content-array'],
  ['respond-approval-scope-project', approval({ scope: 'project' }), 'respond-approval-scope-bad'],
  ['respond-approval-decision-cancel', approval({ decision: 'cancel' }), 'respond-approval-decision-bad'],
  ['stop-valid', { kind: 'stop', sessionId: SESSION }, 'stop-bad-session-id'],
  ['retry-save-plain', { kind: 'retry-save' }, 'retry-save-unknown-field-kind-number'],
  ['resolve-unknown-valid', { kind: 'resolve-unknown', sessionId: SESSION, turnId: TURN }, 'resolve-unknown-turn-id-missing'],
  ['recovery-now-valid', { kind: 'recovery-now', sessionId: SESSION, turnId: TURN }, 'recovery-now-turn-id-bad'],
  ['recovery-cancel-valid', { kind: 'recovery-cancel', sessionId: SESSION, turnId: TURN }, 'recovery-cancel-turn-id-missing'],
  ['continue-with-account-null', { kind: 'continue-with-account', sessionId: SESSION, turnId: TURN, account: null }, 'continue-with-account-account-missing'],
  ['continue-with-account-named', { kind: 'continue-with-account', sessionId: SESSION, turnId: TURN, account: 'acc_0123456789abcdef' }, 'continue-with-account-account-bad'],
  ['restart-session-documents-120', restart({ documents: docs(120) }), 'restart-session-documents-121'],
  ['restart-session-document-absolute', restart({ documents: ['/tmp/lair-i1-doc.md'] }), 'restart-session-document-relative'],
  ['restart-session-document-4096', restart({ documents: ['/' + 'a'.repeat(4095)] }), 'restart-session-document-4097'],
  ['summarize-handoff-valid', { kind: 'summarize-handoff', sessionId: SESSION, requestId: REQ }, 'summarize-handoff-request-id-missing'],
  ['compact-draft-revision-0', { kind: 'compact', sessionId: SESSION, requestId: REQ, draftRevision: 0 }, 'compact-draft-revision-negative'],
  ['compact-draft-revision-omitted', { kind: 'compact', sessionId: SESSION, requestId: REQ }, 'compact-draft-revision-fraction'],
  ['terminal-signal-done', { kind: 'terminal-signal', sessionId: SESSION, signal: 'done' }, 'terminal-signal-signal-bad'],
  ['remove-attachment-valid', { kind: 'remove-attachment', sessionId: SESSION, attachmentId: ATT }, 'remove-attachment-attachment-id-missing'],
  ['snapshot-plain', { kind: 'snapshot' }, 'snapshot-turn-limit-zero'],
  ['snapshot-turn-limit-100000', { kind: 'snapshot', turnLimit: 100000 }, 'snapshot-turn-limit-100001'],
  ['queue-edit-text-50000', { kind: 'queue-edit', sessionId: SESSION, itemId: ITEM, text: 'a'.repeat(50000) }, 'queue-edit-text-50001'],
  ['queue-cancel-valid', { kind: 'queue-cancel', sessionId: SESSION, itemId: ITEM }, 'queue-cancel-item-id-missing'],
  ['queue-send-valid', { kind: 'queue-send', sessionId: SESSION, itemId: ITEM }, 'queue-send-item-id-bad'],
  ['queue-resume-valid', { kind: 'queue-resume', sessionId: SESSION }, 'queue-resume-bad-session-id'],
  ['queue-clear-valid', { kind: 'queue-clear', sessionId: SESSION }, 'queue-clear-bad-session-id'],
  ['mark-seen-iso-time', { kind: 'mark-seen', sessionId: SESSION, through: AT }, 'mark-seen-through-not-date'],
  ['mark-seen-through-40', { kind: 'mark-seen', sessionId: SESSION, through: 'Fri Oct 16 2026 00:00:00 GMT+0000 (UTCx)' }, 'mark-seen-through-41'],
  ['mark-all-seen-plain', { kind: 'mark-all-seen' }, 'mark-seen-through-missing'],
  ['delete-session-valid', { kind: 'delete-session', sessionId: SESSION }, 'delete-session-bad-session-id'],
  ['undo-delete-session-valid', { kind: 'undo-delete-session', sessionId: SESSION }, 'undo-delete-session-bad-session-id'],
  ['end-temporary-stop-true', { kind: 'end-temporary', sessionId: SESSION, stop: true }, 'end-temporary-stop-false'],
  ['end-temporary-plain', { kind: 'end-temporary', sessionId: SESSION }, 'end-temporary-stop-false'],
  ['stop-delegation-valid', { kind: 'stop-delegation', sessionId: SESSION, delegationId: DELEG }, 'stop-delegation-delegation-id-missing'],
  ['delegation-approval-decline', { kind: 'delegation-approval', sessionId: SESSION, delegationId: DELEG, approvalId: APPROVAL, decision: 'decline' }, 'delegation-approval-decision-bad'],
  ['delegation-retry-valid', { kind: 'delegation-retry', sessionId: SESSION, delegationId: DELEG }, 'delegation-retry-delegation-id-bad'],
  ['delegation-release-valid', { kind: 'delegation-release', sessionId: SESSION, delegationId: DELEG }, 'delegation-release-delegation-id-missing'],
  ['delegate-direct-task-20000', direct({ task: 'a'.repeat(20000) }), 'delegate-direct-task-20001'],
  ['delegate-direct-folder-4096', direct({ folder: 'f'.repeat(4096) }), 'delegate-direct-folder-4097'],
  ['delegate-direct-role-research', direct({ role: 'research' }), 'delegate-direct-role-bad'],
  ['delegate-direct-target-engine-claude', direct({ target: { engine: 'claude' } }), 'delegate-direct-target-engine-bad'],
  ['delegation-view-apply', { kind: 'delegation-view', action: 'apply', sessionId: SESSION, delegationId: DELEG, attemptId: ATTEMPT }, 'delegation-view-action-undo'],
  ['delegation-change-apply', change({ action: 'apply', attemptId: ATTEMPT, version: 'v1' }), 'delegation-change-apply-version-empty'],
  ['delegation-change-apply-version-200', change({ action: 'apply', attemptId: ATTEMPT, version: 'v'.repeat(200) }), 'delegation-change-apply-version-201'],
  ['delegation-change-undo', change({ action: 'undo' }), 'delegation-change-action-bad'],
  ['delegation-change-discard', change({ action: 'discard' }), 'delegation-change-action-bad'],
  ['delegation-change-cancel-schedule', change({ action: 'cancel-schedule' }), 'delegation-change-action-bad'],
  ['delegation-change-schedule-apply', change({ action: 'schedule-apply', attemptId: ATTEMPT }), 'delegation-change-schedule-apply-attempt-missing'],
];

test('I1 대화 실행 입력 검사', async () => {
  await withSession(async session => {
    const rejected = new Map();
    for (const [label, request] of CASES) rejected.set(label, await session.call(label, request));
    assert.ok(CASES.length >= 80);
    assert.equal(new Set(CASES.map(([label]) => label)).size, CASES.length);

    for (const [label, request, pairedWith] of VALID) {
      const answer = await session.call(label, request);
      const paired = rejected.get(pairedWith);
      assert.ok(paired && 'error' in paired, `${pairedWith} 는 거절돼야 해`);
      // Validation passes for a value or an error distinguishable from the paired rejection by message or code.
      assert.ok(!('error' in answer) || answer.error !== paired.error || answer.code !== paired.code,
        `${label} 이(가) ${pairedWith} 와 같은 입력 검사 거절로 보여`);
    }

    await session.close();
    // Keep validation results and summarize state over 2000 JSON characters by top-level keys.
    const steps = session.steps.map(step => {
      const value = step.response?.value;
      if (value && typeof value === 'object' && JSON.stringify(value).length > 2000) {
        return { ...step, response: { ...step.response, value: { '<큰 값 요약>': Object.keys(value).sort() } } };
      }
      return step;
    });
    checkBaseline('I1-session-run-input', { steps });
  });
});
