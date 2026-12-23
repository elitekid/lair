// Record backend errors, codes and messages for invalid and just-valid inputs across 14 worktree preparation and merge, branch view/change/create, restore and copy requests.
// Use missing UUIDs and paths inside the test directory for valid neighbors to distinguish downstream errors from common validation rejections.
// Omit long requests and keep { step: caseName, response }. Summarize object response values over 2000 JSON characters by sorted top-level keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';
const OP = '33333333-3333-4333-8333-333333333333';
const WT = '44444444-4444-4444-8444-444444444444';
const DELEG = '55555555-5555-4555-8555-555555555555';
const ATTEMPT = '66666666-6666-4666-8666-666666666666';
const AFTER = '77777777-7777-4777-8777-777777777777';
const APPLY = '88888888-8888-4888-8888-888888888888';
const ATT = '99999999-9999-4999-8999-999999999999';
const BAD = 'not-a-uuid';
const REQ = 'req-00001';
const HASH = 'a'.repeat(64);
const STEP_TOKEN = 'abcdef01-2345-4789-8abc-def012345678';

const abs = length => '/' + 'a'.repeat(length - 1);
const uuids = count => Array.from({ length: count }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`);
// JSON omits undefined fields, so reuse this helper for missing fields.

function buildTables(root, source) {
  const inRoot = join(root, 't1-missing');
  const status = extra => ({ kind: 'worktree-status', worktreeId: WT, ...extra });
  const prepView = extra => ({ kind: 'worktree-prep-view', action: 'settings', sourceRoot: source, ...extra });
  const prep = extra => ({ kind: 'worktree-prep', action: 'save-command', sourceRoot: source, command: 'echo t1', ...extra });
  const mergeView = extra => ({ kind: 'worktree-merge-view', action: 'merge', worktreeId: WT, ...extra });
  const merge = extra => ({ kind: 'worktree-merge', action: 'merge', worktreeId: WT, method: 'squash', message: '합치기', expectHead: 'a'.repeat(40), ...extra });
  const mergeClean = extra => ({ kind: 'worktree-merge', action: 'clean', worktreeId: WT, discard: false, deleteBranch: false, ...extra });
  const bview = extra => ({ kind: 'branch-view', action: 'list', folder: source, ...extra });
  const bchange = extra => ({ kind: 'branch-change', action: 'create', folder: inRoot, name: 't1-branch', ...extra });
  const create = extra => ({ kind: 'branch-create', sessionId: SESSION, atTurnId: TURN, branchKind: 'rewind', requestId: REQ, ...extra });
  const compare = extra => create({ branchKind: 'compare', ...extra });
  const edit = extra => create({ branchKind: 'edit', ...extra });
  const regen = extra => create({ branchKind: 'regenerate', ...extra });
  const plan = extra => ({ kind: 'restore-plan', sessionId: SESSION, turnId: TURN, ...extra });
  const run = extra => ({ kind: 'restore-run', sessionId: SESSION, turnId: TURN, requestId: REQ, planHash: HASH, overwrite: [], ...extra });
  const undo = extra => ({ kind: 'restore-undo', sessionId: SESSION, opId: OP, requestId: REQ, planHash: HASH, overwrite: [], ...extra });
  const trashed = extra => ({ kind: 'restore-trashed', opId: OP, results: [], ...extra });
  const copyView = extra => ({ kind: 'copy-view', action: 'apply', worktreeId: WT, ...extra });
  const copyApply = extra => ({ kind: 'copy-change', action: 'apply', worktreeId: WT, expect: HASH, ...extra });
  const copyClean = extra => ({ kind: 'copy-change', action: 'clean', worktreeId: WT, discard: true, ...extra });
  const sendOf = (kind, send, extra) => create({ branchKind: kind, input: { send }, ...extra });
  const item = extra => ({ path: 'a.txt', trashed: true, ...extra });
  const wrongTypes = [['number', 5], ['null', null], ['array', []], ['object', {}]];

  const CASES = [];
  const add = (label, request) => CASES.push([label, request]);
  // JSON serialization omits undefined values.
  for (const [kindLabel, build, field] of [
    ['worktree-status', status, 'worktreeId'], ['worktree-merge-view', mergeView, 'worktreeId'], ['worktree-merge', merge, 'worktreeId'],
    ['copy-view', copyView, 'worktreeId'], ['copy-change', copyApply, 'worktreeId'],
  ]) {
    add(`${kindLabel}-${field}-missing`, build({ [field]: undefined }));
    add(`${kindLabel}-${field}-bad`, build({ [field]: BAD }));
    for (const [name, value] of wrongTypes) add(`${kindLabel}-${field}-${name}`, build({ [field]: value }));
  }
  // worktree-prep-view
  add('worktree-prep-view-action-missing', prepView({ action: undefined }));
  add('worktree-prep-view-action-bad', prepView({ action: 'open' }));
  add('worktree-prep-view-settings-source-missing', prepView({ sourceRoot: undefined }));
  add('worktree-prep-view-settings-source-empty', prepView({ sourceRoot: '' }));
  add('worktree-prep-view-settings-source-number', prepView({ sourceRoot: 5 }));
  add('worktree-prep-view-settings-source-null', prepView({ sourceRoot: null }));
  add('worktree-prep-view-settings-source-8193', prepView({ sourceRoot: abs(8193) }));
  add('worktree-prep-view-settings-source-nul', prepView({ sourceRoot: `${source}\0x` }));
  add('worktree-prep-view-preview-source-missing', prepView({ action: 'preview', sourceRoot: undefined }));
  add('worktree-prep-view-preview-source-empty', prepView({ action: 'preview', sourceRoot: '' }));
  add('worktree-prep-view-preview-source-8193', prepView({ action: 'preview', sourceRoot: abs(8193) }));
  add('worktree-prep-view-preview-source-nul', prepView({ action: 'preview', sourceRoot: `${source}\0x` }));
  add('worktree-prep-view-output-worktree-missing', { kind: 'worktree-prep-view', action: 'output' });
  add('worktree-prep-view-output-worktree-bad', { kind: 'worktree-prep-view', action: 'output', worktreeId: BAD });
  add('worktree-prep-view-output-worktree-number', { kind: 'worktree-prep-view', action: 'output', worktreeId: 5 });
  add('worktree-prep-view-env-cwd-missing', { kind: 'worktree-prep-view', action: 'env' });
  add('worktree-prep-view-env-cwd-empty', { kind: 'worktree-prep-view', action: 'env', cwd: '' });
  add('worktree-prep-view-env-cwd-8193', { kind: 'worktree-prep-view', action: 'env', cwd: abs(8193) });
  add('worktree-prep-view-env-cwd-nul', { kind: 'worktree-prep-view', action: 'env', cwd: `${source}\0x` });
  add('worktree-prep-view-env-with-source-only', { kind: 'worktree-prep-view', action: 'env', sourceRoot: source });
  // worktree-prep
  add('worktree-prep-action-missing', prep({ action: undefined }));
  add('worktree-prep-action-bad', prep({ action: 'run' }));
  add('worktree-prep-save-source-missing', prep({ sourceRoot: undefined }));
  add('worktree-prep-save-source-empty', prep({ sourceRoot: '' }));
  add('worktree-prep-save-source-8193', prep({ sourceRoot: abs(8193) }));
  add('worktree-prep-save-source-nul', prep({ sourceRoot: `${source}\0x` }));
  add('worktree-prep-save-command-missing', prep({ command: undefined }));
  add('worktree-prep-save-command-number', prep({ command: 5 }));
  add('worktree-prep-save-command-null', prep({ command: null }));
  add('worktree-prep-save-command-10001', prep({ command: 'c'.repeat(10_001) }));
  add('worktree-prep-save-command-nul', prep({ command: 'echo\0x' }));
  add('worktree-prep-approve-source-missing', prep({ action: 'approve', command: undefined, sourceRoot: undefined, hash: HASH }));
  add('worktree-prep-approve-source-8193', prep({ action: 'approve', command: undefined, sourceRoot: abs(8193), hash: HASH }));
  add('worktree-prep-approve-hash-missing', prep({ action: 'approve', command: undefined }));
  add('worktree-prep-approve-hash-63', prep({ action: 'approve', command: undefined, hash: 'a'.repeat(63) }));
  add('worktree-prep-approve-hash-65', prep({ action: 'approve', command: undefined, hash: 'a'.repeat(65) }));
  add('worktree-prep-approve-hash-upper', prep({ action: 'approve', command: undefined, hash: 'A'.repeat(64) }));
  add('worktree-prep-approve-hash-non-hex', prep({ action: 'approve', command: undefined, hash: 'g'.repeat(64) }));
  add('worktree-prep-approve-hash-number', prep({ action: 'approve', command: undefined, hash: 5 }));
  add('worktree-prep-rerun-worktree-missing', { kind: 'worktree-prep', action: 'rerun' });
  add('worktree-prep-rerun-worktree-bad', { kind: 'worktree-prep', action: 'rerun', worktreeId: BAD });
  add('worktree-prep-skip-worktree-missing', { kind: 'worktree-prep', action: 'skip' });
  add('worktree-prep-skip-worktree-null', { kind: 'worktree-prep', action: 'skip', worktreeId: null });
  // worktree-merge-view
  add('worktree-merge-view-action-missing', mergeView({ action: undefined }));
  add('worktree-merge-view-action-bad', mergeView({ action: 'sync-base' }));
  // worktree-merge
  add('worktree-merge-action-missing', merge({ action: undefined }));
  add('worktree-merge-action-bad', merge({ action: 'push' }));
  add('worktree-merge-merge-method-missing', merge({ method: undefined }));
  add('worktree-merge-merge-method-bad', merge({ method: 'rebase' }));
  add('worktree-merge-merge-message-missing', merge({ message: undefined }));
  add('worktree-merge-merge-message-number', merge({ message: 5 }));
  add('worktree-merge-merge-message-4001', merge({ message: 'm'.repeat(4001) }));
  add('worktree-merge-merge-message-nul', merge({ message: 'a\0b' }));
  add('worktree-merge-merge-expect-head-missing', merge({ expectHead: undefined }));
  add('worktree-merge-merge-expect-head-number', merge({ expectHead: 5 }));
  add('worktree-merge-merge-expect-head-39', merge({ expectHead: 'a'.repeat(39) }));
  add('worktree-merge-merge-expect-head-65', merge({ expectHead: 'a'.repeat(65) }));
  add('worktree-merge-merge-expect-head-non-hex', merge({ expectHead: 'g'.repeat(40) }));
  add('worktree-merge-clean-discard-missing', mergeClean({ discard: undefined }));
  add('worktree-merge-clean-discard-string', mergeClean({ discard: 'false' }));
  add('worktree-merge-clean-delete-branch-missing', mergeClean({ deleteBranch: undefined }));
  add('worktree-merge-clean-delete-branch-number', mergeClean({ deleteBranch: 0 }));
  // branch-view
  add('branch-view-action-missing', bview({ action: undefined }));
  add('branch-view-action-bad', bview({ action: 'tree' }));
  add('branch-view-list-folder-missing', bview({ folder: undefined }));
  add('branch-view-list-folder-empty', bview({ folder: '' }));
  add('branch-view-list-folder-number', bview({ folder: 5 }));
  add('branch-view-list-folder-8193', bview({ folder: abs(8193) }));
  add('branch-view-list-folder-nul', bview({ folder: `${source}\0x` }));
  add('branch-view-base-files-worktree-missing', { kind: 'branch-view', action: 'base-files' });
  add('branch-view-base-files-worktree-bad', { kind: 'branch-view', action: 'base-files', worktreeId: BAD });
  add('branch-view-base-file-worktree-bad', { kind: 'branch-view', action: 'base-file', worktreeId: BAD, path: 'a.txt' });
  add('branch-view-base-file-path-missing', { kind: 'branch-view', action: 'base-file', worktreeId: WT });
  add('branch-view-base-file-path-empty', { kind: 'branch-view', action: 'base-file', worktreeId: WT, path: '' });
  add('branch-view-base-file-path-number', { kind: 'branch-view', action: 'base-file', worktreeId: WT, path: 5 });
  add('branch-view-base-file-path-4097', { kind: 'branch-view', action: 'base-file', worktreeId: WT, path: 'p'.repeat(4097) });
  add('branch-view-compare-files-session-missing', { kind: 'branch-view', action: 'compare-files' });
  add('branch-view-compare-files-session-bad', { kind: 'branch-view', action: 'compare-files', sessionId: BAD });
  add('branch-view-compare-files-turn-bad', { kind: 'branch-view', action: 'compare-files', sessionId: SESSION, turnId: BAD });
  add('branch-view-compare-files-turn-null', { kind: 'branch-view', action: 'compare-files', sessionId: SESSION, turnId: null });
  add('branch-view-compare-file-session-bad', { kind: 'branch-view', action: 'compare-file', sessionId: BAD, after: AFTER, path: 'a.txt' });
  add('branch-view-compare-file-after-missing', { kind: 'branch-view', action: 'compare-file', sessionId: SESSION, path: 'a.txt' });
  add('branch-view-compare-file-after-bad', { kind: 'branch-view', action: 'compare-file', sessionId: SESSION, after: BAD, path: 'a.txt' });
  add('branch-view-compare-file-path-missing', { kind: 'branch-view', action: 'compare-file', sessionId: SESSION, after: AFTER });
  add('branch-view-compare-file-path-empty', { kind: 'branch-view', action: 'compare-file', sessionId: SESSION, after: AFTER, path: '' });
  add('branch-view-compare-file-path-4097', { kind: 'branch-view', action: 'compare-file', sessionId: SESSION, after: AFTER, path: 'p'.repeat(4097) });
  add('branch-view-delegation-files-session-bad', { kind: 'branch-view', action: 'delegation-files', sessionId: BAD, delegationId: DELEG, attemptId: ATTEMPT });
  add('branch-view-delegation-files-delegation-missing', { kind: 'branch-view', action: 'delegation-files', sessionId: SESSION, attemptId: ATTEMPT });
  add('branch-view-delegation-files-attempt-bad', { kind: 'branch-view', action: 'delegation-files', sessionId: SESSION, delegationId: DELEG, attemptId: BAD });
  add('branch-view-delegation-file-session-bad', { kind: 'branch-view', action: 'delegation-file', sessionId: BAD, delegationId: DELEG, attemptId: ATTEMPT, path: 'a.txt' });
  add('branch-view-delegation-file-delegation-bad', { kind: 'branch-view', action: 'delegation-file', sessionId: SESSION, delegationId: BAD, attemptId: ATTEMPT, path: 'a.txt' });
  add('branch-view-delegation-file-attempt-missing', { kind: 'branch-view', action: 'delegation-file', sessionId: SESSION, delegationId: DELEG, path: 'a.txt' });
  add('branch-view-delegation-file-path-empty', { kind: 'branch-view', action: 'delegation-file', sessionId: SESSION, delegationId: DELEG, attemptId: ATTEMPT, path: '' });
  add('branch-view-delegation-file-path-4097', { kind: 'branch-view', action: 'delegation-file', sessionId: SESSION, delegationId: DELEG, attemptId: ATTEMPT, path: 'p'.repeat(4097) });
  // branch-change
  add('branch-change-action-missing', bchange({ action: undefined }));
  add('branch-change-action-bad', bchange({ action: 'delete' }));
  add('branch-change-folder-missing', bchange({ folder: undefined }));
  add('branch-change-folder-empty', bchange({ folder: '' }));
  add('branch-change-folder-8193', bchange({ folder: abs(8193) }));
  add('branch-change-folder-nul', bchange({ folder: `${inRoot}\0x` }));
  add('branch-change-name-missing', bchange({ name: undefined }));
  add('branch-change-name-number', bchange({ name: 5 }));
  add('branch-change-name-null', bchange({ name: null }));
  add('branch-change-name-301', bchange({ name: 'n'.repeat(301) }));
  add('branch-change-switch-name-301', bchange({ action: 'switch', name: 'n'.repeat(301) }));
  add('branch-change-rename-from-number', bchange({ action: 'rename', from: 5 }));
  add('branch-change-rename-from-null', bchange({ action: 'rename', from: null }));
  add('branch-change-rename-from-301', bchange({ action: 'rename', from: 'f'.repeat(301) }));
  // Shared branch-create fields
  add('branch-create-session-missing', create({ sessionId: undefined }));
  add('branch-create-session-bad', create({ sessionId: BAD }));
  add('branch-create-at-turn-missing', create({ atTurnId: undefined }));
  add('branch-create-at-turn-bad', create({ atTurnId: BAD }));
  add('branch-create-branch-kind-missing', create({ branchKind: undefined }));
  add('branch-create-branch-kind-bad', create({ branchKind: 'merge' }));
  add('branch-create-branch-kind-number', create({ branchKind: 5 }));
  add('branch-create-request-id-missing', create({ requestId: undefined }));
  add('branch-create-request-id-number', create({ requestId: 5 }));
  add('branch-create-request-id-7', create({ requestId: 'a'.repeat(7) }));
  add('branch-create-request-id-201', create({ requestId: 'a'.repeat(201) }));
  add('branch-create-request-id-space', create({ requestId: 'req 00001' }));
  add('branch-create-request-id-slash', create({ requestId: 'req/00001' }));
  add('branch-create-start-op-bad', create({ startOp: BAD }));
  add('branch-create-start-op-null', create({ startOp: null }));
  add('branch-create-engine-bad', compare({ engine: 'nope' }));
  add('branch-create-engine-null', compare({ engine: null }));
  add('branch-create-model-bad', compare({ model: '-bad' }));
  add('branch-create-model-129', compare({ model: 'm'.repeat(129) }));
  add('branch-create-model-number', compare({ model: 5 }));
  add('branch-create-effort-empty', compare({ effort: '' }));
  add('branch-create-effort-41', compare({ effort: 'e'.repeat(41) }));
  add('branch-create-effort-number', compare({ effort: 5 }));
  // Supplying engine, model and effort outside comparison mode
  for (const kind of ['rewind', 'edit', 'regenerate']) {
    add(`branch-create-${kind}-with-engine`, create({ branchKind: kind, engine: 'codex' }));
    add(`branch-create-${kind}-with-model`, create({ branchKind: kind, model: 'char-model' }));
    add(`branch-create-${kind}-with-effort`, create({ branchKind: kind, effort: 'high' }));
    add(`branch-create-${kind}-with-effort-null`, create({ branchKind: kind, effort: null }));
  }
  // input
  add('branch-create-input-array', create({ input: [] }));
  add('branch-create-input-null', create({ input: null }));
  add('branch-create-input-string', create({ input: '글' }));
  add('branch-create-input-text-number', create({ input: { text: 5 } }));
  add('branch-create-input-text-50001', create({ input: { text: 't'.repeat(50_001) } }));
  add('branch-create-input-attachments-string', create({ input: { attachments: 'yes' } }));
  add('branch-create-input-attachments-number', create({ input: { attachments: 1 } }));
  add('branch-create-input-send-and-text', edit({ input: { text: '글', send: {} } }));
  add('branch-create-input-send-and-attachments', edit({ input: { attachments: true, send: {} } }));
  add('branch-create-input-send-array', edit({ input: { send: [] } }));
  add('branch-create-input-send-null', edit({ input: { send: null } }));
  add('branch-create-input-send-string', edit({ input: { send: 'now' } }));
  add('branch-create-rewind-send', sendOf('rewind', {}));
  add('branch-create-send-allow-missing-false', sendOf('edit', { allowMissing: false }));
  add('branch-create-send-check-false', sendOf('edit', { check: false }));
  add('branch-create-send-text-number', sendOf('edit', { text: 5 }));
  add('branch-create-send-text-50001', sendOf('edit', { text: 't'.repeat(50_001) }));
  add('branch-create-send-extra-number', sendOf('edit', { extra: 5 }));
  add('branch-create-send-extra-50001', sendOf('edit', { extra: 'x'.repeat(50_001) }));
  add('branch-create-send-attachment-ids-string', sendOf('edit', { attachmentIds: ATT }));
  add('branch-create-send-attachment-ids-101', sendOf('edit', { attachmentIds: uuids(101) }));
  add('branch-create-send-attachment-ids-bad-item', sendOf('edit', { attachmentIds: [BAD] }));
  add('branch-create-send-attachment-ids-number-item', sendOf('edit', { attachmentIds: [5] }));
  add('branch-create-regenerate-send-text', sendOf('regenerate', { text: '글' }));
  add('branch-create-regenerate-send-extra', sendOf('regenerate', { extra: '추가' }));
  add('branch-create-regenerate-send-attachment-ids', sendOf('regenerate', { attachmentIds: [ATT] }));
  add('branch-create-regenerate-send-attachment-ids-empty', sendOf('regenerate', { attachmentIds: [] }));
  add('branch-create-compare-send-text', sendOf('compare', { text: '글' }));
  add('branch-create-compare-send-extra', sendOf('compare', { extra: '추가' }));
  add('branch-create-compare-send-attachment-ids', sendOf('compare', { attachmentIds: [ATT] }));
  add('branch-create-compare-send-check-false', sendOf('compare', { check: false }));
  // restore-plan
  add('restore-plan-session-missing', plan({ sessionId: undefined }));
  add('restore-plan-session-bad', plan({ sessionId: BAD }));
  add('restore-plan-zero-ids', plan({ turnId: undefined }));
  add('restore-plan-turn-and-op', plan({ opId: OP }));
  add('restore-plan-turn-and-apply', plan({ applyTurnId: APPLY }));
  add('restore-plan-op-and-apply', plan({ turnId: undefined, opId: OP, applyTurnId: APPLY }));
  add('restore-plan-three-ids', plan({ opId: OP, applyTurnId: APPLY }));
  add('restore-plan-turn-bad', plan({ turnId: BAD }));
  add('restore-plan-op-bad', plan({ turnId: undefined, opId: BAD }));
  add('restore-plan-apply-bad', plan({ turnId: undefined, applyTurnId: BAD }));
  add('restore-plan-turn-null', plan({ turnId: null }));
  add('restore-plan-op-number', plan({ turnId: undefined, opId: 5 }));
  // Shared restore-run and restore-undo fields
  for (const [name, build, idField] of [['restore-run', run, 'turnId'], ['restore-undo', undo, 'opId']]) {
    add(`${name}-session-missing`, build({ sessionId: undefined }));
    add(`${name}-session-bad`, build({ sessionId: BAD }));
    add(`${name}-${idField}-missing`, build({ [idField]: undefined }));
    add(`${name}-${idField}-bad`, build({ [idField]: BAD }));
    add(`${name}-request-id-missing`, build({ requestId: undefined }));
    add(`${name}-request-id-number`, build({ requestId: 5 }));
    add(`${name}-request-id-7`, build({ requestId: 'a'.repeat(7) }));
    add(`${name}-request-id-201`, build({ requestId: 'a'.repeat(201) }));
    add(`${name}-request-id-space`, build({ requestId: 'req 00001' }));
    add(`${name}-plan-hash-missing`, build({ planHash: undefined }));
    add(`${name}-plan-hash-number`, build({ planHash: 5 }));
    add(`${name}-plan-hash-63`, build({ planHash: 'a'.repeat(63) }));
    add(`${name}-plan-hash-65`, build({ planHash: 'a'.repeat(65) }));
    add(`${name}-plan-hash-upper`, build({ planHash: 'A'.repeat(64) }));
    add(`${name}-overwrite-missing`, build({ overwrite: undefined }));
    add(`${name}-overwrite-string`, build({ overwrite: 'a.txt' }));
    add(`${name}-overwrite-null`, build({ overwrite: null }));
    add(`${name}-overwrite-object`, build({ overwrite: {} }));
    add(`${name}-overwrite-5001`, build({ overwrite: Array.from({ length: 5001 }, (_, i) => `f${i}`) }));
    add(`${name}-overwrite-item-empty`, build({ overwrite: [''] }));
    add(`${name}-overwrite-item-nul`, build({ overwrite: ['a\0b'] }));
    add(`${name}-overwrite-item-number`, build({ overwrite: [5] }));
    add(`${name}-overwrite-item-4097`, build({ overwrite: ['p'.repeat(4097)] }));
  }
  add('restore-run-apply-false', run({ apply: false }));
  add('restore-run-apply-string', run({ apply: 'true' }));
  add('restore-run-apply-number', run({ apply: 1 }));
  // restore-trashed
  add('restore-trashed-op-missing', trashed({ opId: undefined }));
  add('restore-trashed-op-bad', trashed({ opId: BAD }));
  add('restore-trashed-results-missing', trashed({ results: undefined }));
  add('restore-trashed-results-null', trashed({ results: null }));
  add('restore-trashed-results-object', trashed({ results: {} }));
  add('restore-trashed-results-5001', trashed({ results: Array.from({ length: 5001 }, (_, i) => ({ path: `f${i}`, trashed: true })) }));
  add('restore-trashed-item-null', trashed({ results: [null] }));
  add('restore-trashed-item-string', trashed({ results: ['a.txt'] }));
  add('restore-trashed-item-path-missing', trashed({ results: [{ trashed: true }] }));
  add('restore-trashed-item-path-number', trashed({ results: [item({ path: 5 })] }));
  add('restore-trashed-item-path-4097', trashed({ results: [item({ path: 'p'.repeat(4097) })] }));
  add('restore-trashed-item-trashed-missing', trashed({ results: [{ path: 'a.txt' }] }));
  add('restore-trashed-item-trashed-string', trashed({ results: [item({ trashed: 'true' })] }));
  add('restore-trashed-item-trashed-number', trashed({ results: [item({ trashed: 1 })] }));
  add('restore-trashed-item-unknown-false', trashed({ results: [item({ unknown: false })] }));
  add('restore-trashed-item-unknown-string', trashed({ results: [item({ unknown: 'true' })] }));
  add('restore-trashed-item-reason-number', trashed({ results: [item({ reason: 5 })] }));
  add('restore-trashed-item-reason-null', trashed({ results: [item({ reason: null })] }));
  add('restore-trashed-second-item-bad', trashed({ results: [item(), null] }));
  // copy-view / copy-change
  add('copy-view-action-missing', copyView({ action: undefined }));
  add('copy-view-action-bad', copyView({ action: 'discard' }));
  add('copy-change-action-missing', copyApply({ action: undefined }));
  add('copy-change-action-bad', copyApply({ action: 'merge' }));
  add('copy-change-apply-expect-missing', copyApply({ expect: undefined }));
  add('copy-change-apply-expect-number', copyApply({ expect: 5 }));
  add('copy-change-apply-expect-63', copyApply({ expect: 'a'.repeat(63) }));
  add('copy-change-apply-expect-65', copyApply({ expect: 'a'.repeat(65) }));
  add('copy-change-apply-expect-upper', copyApply({ expect: 'A'.repeat(64) }));
  add('copy-change-clean-discard-missing', copyClean({ discard: undefined }));
  add('copy-change-clean-discard-string', copyClean({ discard: 'true' }));
  add('copy-change-clean-discard-number', copyClean({ discard: 1 }));
  add('copy-change-clean-discard-null', copyClean({ discard: null }));

  // Valid neighbors use missing UUIDs and test directory paths. Only worktree-prep save-command and approve and branch-change alter state.
  const VALID = [];
  const ok = (label, request) => VALID.push([label, request]);
  ok('worktree-status-valid', status({}));
  ok('worktree-prep-view-settings', prepView({}));
  ok('worktree-prep-view-preview', prepView({ action: 'preview' }));
  ok('worktree-prep-view-settings-path-8192', prepView({ sourceRoot: abs(8192) }));
  ok('worktree-prep-view-output', { kind: 'worktree-prep-view', action: 'output', worktreeId: WT });
  ok('worktree-prep-view-env', { kind: 'worktree-prep-view', action: 'env', cwd: source });
  ok('worktree-prep-view-env-cwd-8192', { kind: 'worktree-prep-view', action: 'env', cwd: abs(8192) });
  ok('worktree-prep-save-command', prep({}));
  ok('worktree-prep-save-command-empty', prep({ command: '' }));
  ok('worktree-prep-save-command-10000', prep({ command: 'c'.repeat(10_000) }));
  ok('worktree-prep-approve', prep({ action: 'approve', command: undefined, hash: HASH }));
  ok('worktree-prep-rerun', { kind: 'worktree-prep', action: 'rerun', worktreeId: WT });
  ok('worktree-prep-skip', { kind: 'worktree-prep', action: 'skip', worktreeId: WT });
  ok('worktree-merge-view-merge', mergeView({}));
  ok('worktree-merge-view-clean', mergeView({ action: 'clean' }));
  ok('worktree-merge-merge-squash', merge({}));
  ok('worktree-merge-merge-merge-method', merge({ method: 'merge' }));
  ok('worktree-merge-merge-message-empty', merge({ message: '' }));
  ok('worktree-merge-merge-message-4000', merge({ message: 'm'.repeat(4000) }));
  ok('worktree-merge-merge-expect-head-64', merge({ expectHead: 'a'.repeat(64) }));
  ok('worktree-merge-merge-expect-head-upper-40', merge({ expectHead: 'A'.repeat(40) }));
  ok('worktree-merge-merge-allow-parent-true', merge({ allowParent: true }));
  ok('worktree-merge-merge-allow-parent-false', merge({ allowParent: false }));
  ok('worktree-merge-merge-step-token', merge({ planStepToken: STEP_TOKEN }));
  ok('worktree-merge-merge-step-token-upper', merge({ planStepToken: STEP_TOKEN.toUpperCase() }));
  ok('worktree-merge-merge-step-token-35', merge({ planStepToken: STEP_TOKEN.slice(0, 35) }));
  ok('worktree-merge-merge-step-token-37', merge({ planStepToken: `${STEP_TOKEN}0` }));
  ok('worktree-merge-merge-step-token-number', merge({ planStepToken: 5 }));
  ok('worktree-merge-sync-base', { kind: 'worktree-merge', action: 'sync-base', worktreeId: WT });
  ok('worktree-merge-sync-base-allow-parent', { kind: 'worktree-merge', action: 'sync-base', worktreeId: WT, allowParent: true });
  ok('worktree-merge-recheck', { kind: 'worktree-merge', action: 'recheck', worktreeId: WT });
  ok('worktree-merge-recheck-step-token', { kind: 'worktree-merge', action: 'recheck', worktreeId: WT, planStepToken: STEP_TOKEN });
  ok('worktree-merge-clean', mergeClean({}));
  ok('worktree-merge-clean-discard-delete', mergeClean({ discard: true, deleteBranch: true }));
  ok('worktree-merge-clean-allow-parent', mergeClean({ allowParent: true }));
  ok('branch-view-list', bview({}));
  ok('branch-view-list-folder-8192', bview({ folder: abs(8192) }));
  ok('branch-view-base-files', { kind: 'branch-view', action: 'base-files', worktreeId: WT });
  ok('branch-view-base-file', { kind: 'branch-view', action: 'base-file', worktreeId: WT, path: 'a.txt' });
  ok('branch-view-base-file-path-4096', { kind: 'branch-view', action: 'base-file', worktreeId: WT, path: 'p'.repeat(4096) });
  ok('branch-view-compare-files', { kind: 'branch-view', action: 'compare-files', sessionId: SESSION });
  ok('branch-view-compare-files-turn', { kind: 'branch-view', action: 'compare-files', sessionId: SESSION, turnId: TURN });
  ok('branch-view-compare-file', { kind: 'branch-view', action: 'compare-file', sessionId: SESSION, after: AFTER, path: 'a.txt' });
  ok('branch-view-compare-file-path-4096', { kind: 'branch-view', action: 'compare-file', sessionId: SESSION, after: AFTER, path: 'p'.repeat(4096) });
  ok('branch-view-delegation-files', { kind: 'branch-view', action: 'delegation-files', sessionId: SESSION, delegationId: DELEG, attemptId: ATTEMPT });
  ok('branch-view-delegation-file', { kind: 'branch-view', action: 'delegation-file', sessionId: SESSION, delegationId: DELEG, attemptId: ATTEMPT, path: 'a.txt' });
  ok('branch-change-create', bchange({}));
  ok('branch-change-create-name-empty', bchange({ name: '' }));
  ok('branch-change-create-name-300', bchange({ name: 'n'.repeat(300) }));
  ok('branch-change-create-allow-parent-true', bchange({ allowParent: true }));
  ok('branch-change-create-allow-parent-false', bchange({ allowParent: false }));
  ok('branch-change-switch', bchange({ action: 'switch' }));
  ok('branch-change-switch-allow-parent', bchange({ action: 'switch', allowParent: true }));
  ok('branch-change-rename', bchange({ action: 'rename' }));
  ok('branch-change-rename-from', bchange({ action: 'rename', from: 'old-name' }));
  ok('branch-change-rename-from-300', bchange({ action: 'rename', from: 'f'.repeat(300) }));
  ok('branch-change-rename-allow-parent', bchange({ action: 'rename', from: 'old-name', allowParent: true }));
  ok('branch-create-rewind', create({}));
  ok('branch-create-rewind-start-op', create({ startOp: OP }));
  ok('branch-create-rewind-request-id-8', create({ requestId: 'a'.repeat(8) }));
  ok('branch-create-rewind-request-id-200', create({ requestId: 'a'.repeat(200) }));
  ok('branch-create-rewind-request-id-chars', create({ requestId: 'Req.00_01-A' }));
  ok('branch-create-rewind-input-empty', create({ input: {} }));
  ok('branch-create-rewind-input-text', create({ input: { text: '글' } }));
  ok('branch-create-rewind-input-text-50000', create({ input: { text: 't'.repeat(50_000) } }));
  ok('branch-create-rewind-input-attachments-true', create({ input: { attachments: true } }));
  ok('branch-create-rewind-input-attachments-false', create({ input: { attachments: false } }));
  ok('branch-create-rewind-input-text-attachments', create({ input: { text: '글', attachments: true } }));
  ok('branch-create-edit', edit({}));
  ok('branch-create-edit-send-empty', sendOf('edit', {}));
  ok('branch-create-edit-send-text', sendOf('edit', { text: '고친 글' }));
  ok('branch-create-edit-send-text-50000', sendOf('edit', { text: 't'.repeat(50_000) }));
  ok('branch-create-edit-send-extra', sendOf('edit', { text: '고친 글', extra: '추가' }));
  ok('branch-create-edit-send-attachment-ids', sendOf('edit', { attachmentIds: [ATT] }));
  ok('branch-create-edit-send-attachment-ids-empty', sendOf('edit', { attachmentIds: [] }));
  ok('branch-create-edit-send-attachment-ids-100', sendOf('edit', { attachmentIds: uuids(100) }));
  ok('branch-create-edit-send-all-flags', sendOf('edit', { text: '글', allowMissing: true, check: true }));
  ok('branch-create-regenerate', regen({}));
  ok('branch-create-regenerate-send-empty', sendOf('regenerate', {}));
  ok('branch-create-regenerate-send-flags', sendOf('regenerate', { allowMissing: true, check: true }));
  ok('branch-create-compare', compare({}));
  ok('branch-create-compare-engine-codex', compare({ engine: 'codex' }));
  ok('branch-create-compare-engine-claude', compare({ engine: 'claude' }));
  ok('branch-create-compare-model', compare({ model: 'char-model' }));
  ok('branch-create-compare-model-128', compare({ model: 'm'.repeat(128) }));
  ok('branch-create-compare-effort-high', compare({ effort: 'high' }));
  ok('branch-create-compare-effort-null', compare({ effort: null }));
  ok('branch-create-compare-effort-40', compare({ effort: 'e'.repeat(40) }));
  ok('branch-create-compare-all', compare({ engine: 'codex', model: 'char-model', effort: 'high', startOp: OP }));
  ok('branch-create-compare-send-empty', sendOf('compare', {}));
  ok('branch-create-compare-send-flags', sendOf('compare', { allowMissing: true, check: true }));
  ok('branch-create-compare-send-with-model', sendOf('compare', { check: true }, { engine: 'codex', model: 'char-model', effort: null }));
  ok('restore-plan-turn', plan({}));
  ok('restore-plan-op', plan({ turnId: undefined, opId: OP }));
  ok('restore-plan-apply-turn', plan({ turnId: undefined, applyTurnId: APPLY }));
  ok('restore-run-plain', run({}));
  ok('restore-run-apply-true', run({ apply: true }));
  ok('restore-run-allow-parent-true', run({ allowParent: true }));
  ok('restore-run-allow-parent-false', run({ allowParent: false }));
  ok('restore-run-request-id-8', run({ requestId: 'a'.repeat(8) }));
  ok('restore-run-request-id-200', run({ requestId: 'a'.repeat(200) }));
  ok('restore-run-overwrite-items', run({ overwrite: ['a.txt', 'dir/b.txt'] }));
  ok('restore-run-overwrite-5000', run({ overwrite: Array.from({ length: 5000 }, (_, i) => `f${i}`) }));
  ok('restore-run-overwrite-item-4096', run({ overwrite: ['p'.repeat(4096)] }));
  ok('restore-undo-plain', undo({}));
  ok('restore-undo-allow-parent-true', undo({ allowParent: true }));
  ok('restore-undo-overwrite-items', undo({ overwrite: ['a.txt'] }));
  ok('restore-trashed-empty', trashed({}));
  ok('restore-trashed-item', trashed({ results: [item()] }));
  ok('restore-trashed-item-not-trashed', trashed({ results: [item({ trashed: false })] }));
  ok('restore-trashed-item-unknown-true', trashed({ results: [item({ trashed: false, unknown: true })] }));
  ok('restore-trashed-item-path-empty', trashed({ results: [item({ path: '' })] }));
  ok('restore-trashed-item-path-4096', trashed({ results: [item({ path: 'p'.repeat(4096) })] }));
  ok('restore-trashed-item-reason-600', trashed({ results: [item({ trashed: false, reason: 'r'.repeat(600) })] }));
  ok('restore-trashed-results-5000', trashed({ results: Array.from({ length: 5000 }, (_, i) => ({ path: `f${i}`, trashed: true })) }));
  ok('copy-view-apply', copyView({}));
  ok('copy-view-clean', copyView({ action: 'clean' }));
  ok('copy-change-apply', copyApply({}));
  ok('copy-change-apply-allow-parent-true', copyApply({ allowParent: true }));
  ok('copy-change-apply-allow-parent-false', copyApply({ allowParent: false }));
  ok('copy-change-clean-discard-true', copyClean({}));
  ok('copy-change-clean-discard-false', copyClean({ discard: false }));
  ok('copy-change-clean-allow-parent', copyClean({ allowParent: true }));
  return { CASES, VALID };
}

test('T1 작업트리·갈래·되돌리기·복사본 입력 검사', async () => {
  await withSession(async session => {
    const work = join(session.root, 't1-work');
    mkdirSync(work);
    const source = realpathSync(work);
    const { CASES, VALID } = buildTables(session.root, source);
    assert.ok(CASES.length >= 200);
    assert.equal(new Set(CASES.map(([label]) => label)).size, CASES.length);
    assert.equal(new Set(VALID.map(([label]) => label)).size, VALID.length);

    // Compare valid neighbors against the common rejection for an unmatched request.
    const common = await session.raw({ kind: 'worktree-status' });
    assert.ok(common && 'error' in common, '공통 거절이 와야 해');
    // Malformed requests and text exceeding 50,000 characters now have distinct rejection messages. They previously shared one.
    const commonLong = await session.raw({ kind: 'worktree-status', text: 'a'.repeat(50_001) });
    assert.ok(commonLong && 'error' in commonLong, '글 한도 공통 거절이 와야 해');
    const isCommon = answer => [common, commonLong].some(ref => answer.error === ref.error && answer.code === ref.code);

    let rejectedCount = 0;
    for (const [label, request] of CASES) {
      const answer = await session.call(label, request);
      assert.ok(answer && 'error' in answer, `${label} 은(는) 거절돼야 해`);
      assert.ok(isCommon(answer), `${label} 은(는) 공통 거절이어야 해`);
      rejectedCount += 1;
    }
    for (const [label, request] of VALID) {
      const answer = await session.call(label, request);
      assert.ok(!('error' in answer) || !isCommon(answer), `${label} 이(가) 공통 입력 검사 거절로 보여`);
    }

    await session.close();
    // Keep case names and results, omitting long requests and summarizing large state values by top-level keys.
    const steps = session.steps.map(step => {
      const value = step.response?.value;
      const response = value && typeof value === 'object' && JSON.stringify(value).length > 2000
        ? { ...step.response, value: { '<큰 값 요약>': Object.keys(value).sort() } }
        : step.response;
      return { step: step.step, response };
    });
    assert.equal(rejectedCount, CASES.length);
    checkBaseline('T1-worktree-rewind-input', { steps });
  });
});
