// Record backend errors, codes and messages for invalid and just-valid inputs across 34 session settings, folder, project, workspace, data view, browser, onboarding and settings requests.
// Use missing session, folder, project, turn and data UUIDs to distinguish downstream errors from validation failures. Confine state changes to the test directory.
// Summarize object response values over 2000 JSON characters by sorted top-level keys. Preserve errors and smaller values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';
const FOLDER = '44444444-4444-4444-8444-444444444444';
const PROJECT = '55555555-5555-4555-8555-555555555555';
const SOURCE = '66666666-6666-4666-8666-666666666666';
const BAD = 'not-a-uuid';
const ACCOUNT = 'acc_0123456789abcdef';
const HASH = 'a'.repeat(64);

const uuids = count => Array.from({ length: count }, (_, i) => `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`);
const abs = length => '/' + 'a'.repeat(length - 1);

// Build the table after session setup because some paths use the test directory under session.root.
function buildTables(root, work, project) {
  const missing = join(root, 'h1-missing');
  const create = extra => ({ kind: 'create-session', projectPath: missing, engine: 'codex', model: 'char-model', ...extra });
  const model = extra => ({ kind: 'set-session-model', sessionId: SESSION, model: 'char-model', ...extra });
  const web = value => ({ kind: 'set-session-web', sessionId: SESSION, web: value });
  const folderPath = place => ({ kind: 'set-session-folder-path', folderId: FOLDER, place });
  const capture = extra => ({ kind: 'browser-capture', sessionId: SESSION, turnId: TURN, captureId: 'capture-0001', ...extra });
  const docView = extra => ({ kind: 'source-view', action: 'document', target: { projectId: PROJECT, sourceId: SOURCE }, view: { kind: 'docx' }, ...extra });
  const evidence = extra => ({ kind: 'source-view', action: 'evidence', sessionId: SESSION, turnId: TURN, s: 1, c: 1, ...extra });
  const recovery = extra => ({ kind: 'set-recovery', recovery: { autoResume: true, onLimit: 'stop', overloadFallback: false, order: [{ engine: 'codex', model: 'char-model' }], ...extra } });
  const mapItems = items => ({ kind: 'map-imported-folders', trust: false, items });
  const item = extra => ({ folderId: FOLDER, path: missing, ...extra });

  const CASES = [
    // New session
    ['create-session-project-path-missing', create({ projectPath: undefined })],
    ['create-session-project-path-number', create({ projectPath: 5 })],
    ['create-session-project-path-8193', create({ projectPath: abs(8193) })],
    ['create-session-isolation-array', create({ isolation: [] })],
    ['create-session-isolation-kind-zip', create({ isolation: { kind: 'zip' } })],
    ['create-session-isolation-copy-with-base', create({ isolation: { kind: 'copy', base: 'main' } })],
    ['create-session-isolation-base-256', create({ isolation: { kind: 'worktree', base: 'b'.repeat(256) } })],
    ['create-session-isolation-base-empty', create({ isolation: { kind: 'worktree', base: '' } })],
    ['create-session-isolation-extra-key', create({ isolation: { kind: 'worktree', extra: 1 } })],
    ['create-session-folder-id-bad', create({ folderId: BAD })],
    ['create-session-project-id-bad', create({ projectId: BAD })],
    ['create-session-engine-bad', create({ engine: 'nope' })],
    ['create-session-model-missing', create({ model: undefined })],
    ['create-session-model-leading-dash', create({ model: '-bad' })],
    ['create-session-model-129', create({ model: 'm'.repeat(129) })],
    ['create-session-account-bad', create({ account: 'x y/z' })],
    ['create-session-terminal-string', create({ terminal: 'yes' })],
    ['create-session-temporary-false', create({ temporary: false })],
    ['create-session-place-bad', create({ place: 'elsewhere' })],
    ['create-session-memory-off-string', create({ memoryOff: 'no' })],
    ['create-session-effort-empty', create({ effort: '' })],
    ['create-session-effort-41', create({ effort: 'e'.repeat(41) })],
    ['create-session-effort-strict-false', create({ effortStrict: false })],
    ['create-session-approval-field', create({ approval: 'on-request' })],
    ['create-session-approval-field-null', create({ approval: null })],
    ['create-session-approval-and-model-missing', create({ approval: 'on-request', model: undefined })],
    ['create-session-approval-and-web-array', create({ approval: 'on-request', web: [] })],
    ['create-session-web-array', create({ web: [] })],
    ['create-session-web-null', create({ web: null })],
    ['create-session-web-string', create({ web: 'example.com' })],
    ['create-session-web-off-false', create({ web: { off: false } })],
    ['create-session-web-sites-string', create({ web: { sites: '문자열' } })],
    ['create-session-web-sites-number-item', create({ web: { sites: [5] } })],
    // Session settings
    ['set-session-model-bad-session-id', model({ sessionId: BAD })],
    ['set-session-model-model-missing', model({ model: undefined })],
    ['set-session-model-model-number', model({ model: 5 })],
    ['set-session-model-model-129', model({ model: 'm'.repeat(129) })],
    ['set-session-model-engine-bad', model({ engine: 'nope' })],
    ['set-session-model-account-bad', model({ account: 'x y/z' })],
    ['set-session-model-account-number', model({ account: 5 })],
    ['set-session-model-effort-empty', model({ effort: '' })],
    ['set-session-model-effort-41', model({ effort: 'e'.repeat(41) })],
    ['set-session-sources-bad-session-id', { kind: 'set-session-sources', sessionId: BAD, off: true }],
    ['set-session-sources-off-string', { kind: 'set-session-sources', sessionId: SESSION, off: 'yes' }],
    ['set-session-sources-off-missing', { kind: 'set-session-sources', sessionId: SESSION }],
    ['set-session-web-bad-session-id', { ...web(null), sessionId: BAD }],
    ['set-session-web-missing', web(undefined)],
    ['set-session-web-array', web([])],
    ['set-session-web-string', web('example.com')],
    ['set-session-web-off-false', web({ off: false })],
    ['set-session-web-sites-string', web({ sites: 'x' })],
    ['set-session-web-sites-number-item', web({ sites: [5] })],
    ['set-session-memory-bad-session-id', { kind: 'set-session-memory', sessionId: BAD, off: true }],
    ['set-session-memory-off-string', { kind: 'set-session-memory', sessionId: SESSION, off: 'yes' }],
    ['set-session-memory-off-missing', { kind: 'set-session-memory', sessionId: SESSION }],
    ['set-session-effort-bad-session-id', { kind: 'set-session-effort', sessionId: BAD, effort: null }],
    ['set-session-effort-missing', { kind: 'set-session-effort', sessionId: SESSION }],
    ['set-session-effort-empty', { kind: 'set-session-effort', sessionId: SESSION, effort: '' }],
    ['set-session-effort-41', { kind: 'set-session-effort', sessionId: SESSION, effort: 'e'.repeat(41) }],
    ['set-session-effort-number', { kind: 'set-session-effort', sessionId: SESSION, effort: 5 }],
    ['rename-session-bad-session-id', { kind: 'rename-session', sessionId: BAD, title: '이름' }],
    ['rename-session-bad-session-id-and-bad-title', { kind: 'rename-session', sessionId: BAD, title: '   ' }],
    ['rename-session-title-missing', { kind: 'rename-session', sessionId: SESSION }],
    ['rename-session-title-number', { kind: 'rename-session', sessionId: SESSION, title: 5 }],
    ['rename-session-title-newline', { kind: 'rename-session', sessionId: SESSION, title: '첫 줄\n둘째 줄' }],
    ['rename-session-title-nul', { kind: 'rename-session', sessionId: SESSION, title: 'a\u0000b' }],
    ['rename-session-title-blank', { kind: 'rename-session', sessionId: SESSION, title: '   ' }],
    ['rename-session-title-81', { kind: 'rename-session', sessionId: SESSION, title: '가'.repeat(81) }],
    ['set-session-pinned-bad-session-id', { kind: 'set-session-pinned', sessionId: BAD, pinned: true }],
    ['set-session-pinned-pinned-string', { kind: 'set-session-pinned', sessionId: SESSION, pinned: 'yes' }],
    ['set-session-pinned-pinned-missing', { kind: 'set-session-pinned', sessionId: SESSION }],
    // Folders, projects and workspace
    ['create-session-folder-name-missing', { kind: 'create-session-folder' }],
    ['create-session-folder-name-number', { kind: 'create-session-folder', name: 5 }],
    ['create-session-folder-name-control', { kind: 'create-session-folder', name: '줄\n바꿈' }],
    ['create-session-folder-name-blank', { kind: 'create-session-folder', name: '   ' }],
    ['create-session-folder-name-61', { kind: 'create-session-folder', name: '가'.repeat(61) }],
    ['create-session-folder-place-bad', { kind: 'create-session-folder', name: '시험 폴더', place: 'old' }],
    ['create-session-folder-place-relative', { kind: 'create-session-folder', name: '시험 폴더', place: { path: 'relative/dir' } }],
    ['create-session-folder-place-bad-and-name-bad', { kind: 'create-session-folder', name: '   ', place: 'old' }],
    ['set-session-folder-path-bad-folder-id', { ...folderPath('new'), folderId: BAD }],
    ['set-session-folder-path-place-missing', folderPath(undefined)],
    ['set-session-folder-path-place-null', folderPath(null)],
    ['set-session-folder-path-place-array', folderPath([])],
    ['set-session-folder-path-place-bad-word', folderPath('old')],
    ['set-session-folder-path-place-relative', folderPath({ path: 'relative/dir' })],
    ['set-session-folder-path-place-path-8193', folderPath({ path: abs(8193) })],
    ['set-session-folder-path-place-trust-string', folderPath({ path: missing, trust: 'yes' })],
    ['set-folder-root-path-missing', { kind: 'set-folder-root' }],
    ['set-folder-root-path-relative', { kind: 'set-folder-root', path: 'relative/dir' }],
    ['set-folder-root-path-8193', { kind: 'set-folder-root', path: abs(8193) }],
    ['rename-session-folder-bad-folder-id', { kind: 'rename-session-folder', folderId: BAD, name: '이름' }],
    ['rename-session-folder-name-missing', { kind: 'rename-session-folder', folderId: FOLDER }],
    ['rename-session-folder-name-control', { kind: 'rename-session-folder', folderId: FOLDER, name: '탭\t이름' }],
    ['rename-session-folder-name-61', { kind: 'rename-session-folder', folderId: FOLDER, name: 'b'.repeat(61) }],
    ['rename-session-folder-name-blank', { kind: 'rename-session-folder', folderId: FOLDER, name: '   ' }],
    ['remove-session-folder-bad-folder-id', { kind: 'remove-session-folder', folderId: BAD }],
    ['remove-session-folder-folder-id-missing', { kind: 'remove-session-folder' }],
    ['move-session-folder-bad-session-id', { kind: 'move-session-folder', sessionId: BAD, folderId: null }],
    ['move-session-folder-folder-id-missing', { kind: 'move-session-folder', sessionId: SESSION }],
    ['move-session-folder-folder-id-bad', { kind: 'move-session-folder', sessionId: SESSION, folderId: BAD }],
    ['add-project-path-missing', { kind: 'add-project' }],
    ['add-project-path-number', { kind: 'add-project', path: 5 }],
    ['add-project-path-relative', { kind: 'add-project', path: 'relative/dir' }],
    ['add-project-path-8193', { kind: 'add-project', path: abs(8193) }],
    ['add-project-trust-string', { kind: 'add-project', path: missing, trust: 'yes' }],
    ['map-imported-folders-trust-missing', { kind: 'map-imported-folders', items: [] }],
    ['map-imported-folders-trust-string', { kind: 'map-imported-folders', trust: 'yes', items: [] }],
    ['map-imported-folders-items-missing', { kind: 'map-imported-folders', trust: false }],
    ['map-imported-folders-items-object', { kind: 'map-imported-folders', trust: false, items: {} }],
    ['map-imported-folders-items-101', mapItems(uuids(101).map(folderId => item({ folderId })))],
    ['map-imported-folders-item-null', mapItems([null])],
    ['map-imported-folders-item-string', mapItems(['x'])],
    ['map-imported-folders-item-folder-id-bad', mapItems([item({ folderId: BAD })])],
    ['map-imported-folders-item-create', mapItems([item({ create: true })])],
    ['map-imported-folders-item-path-missing', mapItems([{ folderId: FOLDER }])],
    ['map-imported-folders-item-path-relative', mapItems([item({ path: 'relative/dir' })])],
    ['map-imported-folders-item-path-8193', mapItems([item({ path: abs(8193) })])],
    ['remove-project-bad-project-id', { kind: 'remove-project', projectId: BAD }],
    ['remove-project-project-id-missing', { kind: 'remove-project' }],
    ['set-session-project-bad-session-id', { kind: 'set-session-project', sessionId: BAD, projectId: null }],
    ['set-session-project-project-id-missing', { kind: 'set-session-project', sessionId: SESSION }],
    ['set-session-project-project-id-bad', { kind: 'set-session-project', sessionId: SESSION, projectId: BAD }],
    ['relocate-session-bad-session-id', { kind: 'relocate-session', sessionId: BAD, projectPath: missing }],
    ['relocate-session-project-path-missing', { kind: 'relocate-session', sessionId: SESSION }],
    ['relocate-session-project-path-relative', { kind: 'relocate-session', sessionId: SESSION, projectPath: 'relative/dir' }],
    ['relocate-session-project-path-8193', { kind: 'relocate-session', sessionId: SESSION, projectPath: abs(8193) }],
    ['folder-status-path-missing', { kind: 'folder-status' }],
    ['folder-status-path-empty', { kind: 'folder-status', path: '' }],
    ['folder-status-path-relative', { kind: 'folder-status', path: 'relative/dir' }],
    ['folder-status-path-8193', { kind: 'folder-status', path: abs(8193) }],
    ['folder-status-path-nul', { kind: 'folder-status', path: '/tmp/lair-h1\u0000x' }],
    ['set-workspace-path-missing', { kind: 'set-workspace' }],
    ['set-workspace-path-number', { kind: 'set-workspace', path: 5 }],
    ['set-workspace-path-8193', { kind: 'set-workspace', path: abs(8193) }],
    // Data view and browser
    ['source-change-bad-project-id', { kind: 'source-change', action: 'remove', projectId: BAD, sourceId: SOURCE }],
    ['source-change-action-missing', { kind: 'source-change', projectId: PROJECT }],
    ['source-change-action-bad', { kind: 'source-change', action: 'drop', projectId: PROJECT, sourceId: SOURCE }],
    ['source-change-add-path-missing', { kind: 'source-change', action: 'add', projectId: PROJECT }],
    ['source-change-add-path-relative', { kind: 'source-change', action: 'add', projectId: PROJECT, path: 'relative/doc.md' }],
    ['source-change-add-path-empty', { kind: 'source-change', action: 'add', projectId: PROJECT, path: '' }],
    ['source-change-add-path-32769', { kind: 'source-change', action: 'add', projectId: PROJECT, path: abs(32769) }],
    ['source-change-add-path-nul', { kind: 'source-change', action: 'add', projectId: PROJECT, path: '/tmp/lair-h1\u0000x' }],
    ['source-change-remove-source-id-missing', { kind: 'source-change', action: 'remove', projectId: PROJECT }],
    ['source-change-reread-source-id-bad', { kind: 'source-change', action: 'reread', projectId: PROJECT, sourceId: BAD }],
    ['source-view-action-missing', { kind: 'source-view' }],
    ['source-view-action-bad', { kind: 'source-view', action: 'open', projectId: PROJECT }],
    ['source-view-list-project-id-bad', { kind: 'source-view', action: 'list', projectId: BAD }],
    ['source-view-list-project-id-missing', { kind: 'source-view', action: 'list' }],
    ['source-view-evidence-bad-session-id', evidence({ sessionId: BAD })],
    ['source-view-evidence-turn-id-missing', evidence({ turnId: undefined })],
    ['source-view-evidence-s-zero', evidence({ s: 0 })],
    ['source-view-evidence-s-fraction', evidence({ s: 1.5 })],
    ['source-view-evidence-c-zero', evidence({ c: 0 })],
    ['source-view-evidence-c-string', evidence({ c: '1' })],
    ['source-view-document-target-missing', docView({ target: undefined })],
    ['source-view-document-target-null', docView({ target: null })],
    ['source-view-document-target-empty', docView({ target: {} })],
    ['source-view-document-target-project-only', docView({ target: { projectId: PROJECT } })],
    ['source-view-document-view-missing', docView({ view: undefined })],
    ['source-view-document-view-null', docView({ view: null })],
    ['source-view-document-view-kind-bad', docView({ view: { kind: 'pdf' } })],
    ['source-view-document-sheet-row-zero', docView({ view: { kind: 'sheet', row: 0 } })],
    ['source-view-document-sheet-row-10000001', docView({ view: { kind: 'sheet', row: 10_000_001 } })],
    ['source-view-document-sheet-col-100001', docView({ view: { kind: 'sheet', col: 100_001 } })],
    ['source-view-document-sheet-rows-1001', docView({ view: { kind: 'sheet', rows: 1001 } })],
    ['source-view-document-sheet-cols-201', docView({ view: { kind: 'sheet', cols: 201 } })],
    ['source-view-document-sheet-name-201', docView({ view: { kind: 'sheet', sheet: 's'.repeat(201) } })],
    ['source-view-document-text-line-missing', docView({ view: { kind: 'text' } })],
    ['source-view-document-text-line-too-big', docView({ view: { kind: 'text', line: 2_000_000_001 } })],
    ['source-view-document-text-before-5001', docView({ view: { kind: 'text', line: 1, before: 5001 } })],
    ['source-view-document-text-after-zero', docView({ view: { kind: 'text', line: 1, after: 0 } })],
    ['source-view-document-expect-source-63', docView({ expectSource: 'a'.repeat(63) })],
    ['source-view-document-expect-source-upper', docView({ expectSource: 'A'.repeat(64) })],
    ['session-images-bad-session-id', { kind: 'session-images', sessionId: BAD }],
    ['session-images-session-id-missing', { kind: 'session-images' }],
    ['browser-stop-bad-session-id', { kind: 'browser-stop', sessionId: BAD, turnId: TURN }],
    ['browser-stop-turn-id-missing', { kind: 'browser-stop', sessionId: SESSION }],
    ['browser-stop-turn-id-bad', { kind: 'browser-stop', sessionId: SESSION, turnId: BAD }],
    ['browser-capture-bad-session-id', capture({ sessionId: BAD })],
    ['browser-capture-turn-id-missing', capture({ turnId: undefined })],
    ['browser-capture-capture-id-missing', capture({ captureId: undefined })],
    ['browser-capture-capture-id-7', capture({ captureId: 'abcdefg' })],
    ['browser-capture-capture-id-65', capture({ captureId: 'a'.repeat(65) })],
    ['browser-capture-capture-id-underscore', capture({ captureId: 'capture_0001' })],
    ['browser-capture-thumb-string', capture({ thumb: 'yes' })],
    // Onboarding and settings
    ['first-run-action-missing', { kind: 'first-run' }],
    ['first-run-action-bad', { kind: 'first-run', action: 'jump' }],
    ['first-run-go-step-4', { kind: 'first-run', action: 'go', step: 4 }],
    ['first-run-go-step-missing', { kind: 'first-run', action: 'go' }],
    ['first-run-go-step-string', { kind: 'first-run', action: 'go', step: '1' }],
    ['first-run-go-engine-bad', { kind: 'first-run', action: 'go', step: 1, engine: 'nope' }],
    ['first-run-trust-path-missing', { kind: 'first-run', action: 'trust' }],
    ['first-run-trust-path-8193', { kind: 'first-run', action: 'trust', path: 'a'.repeat(8193) }],
    ['first-run-skip-later-false', { kind: 'first-run', action: 'skip', later: false }],
    ['first-run-route-missing', { kind: 'first-run', action: 'route' }],
    ['first-run-route-bad', { kind: 'first-run', action: 'route', route: 'cloud' }],
    ['set-recovery-missing', { kind: 'set-recovery' }],
    ['set-recovery-null', { kind: 'set-recovery', recovery: null }],
    ['set-recovery-array', { kind: 'set-recovery', recovery: [] }],
    ['set-recovery-auto-resume-string', recovery({ autoResume: 'yes' })],
    ['set-recovery-on-limit-bad', recovery({ onLimit: 'never' })],
    ['set-recovery-order-4', recovery({ order: Array.from({ length: 4 }, () => ({ engine: 'codex', model: 'char-model' })) })],
    ['set-recovery-order-item-null', recovery({ order: [null] })],
    ['set-recovery-order-engine-bad', recovery({ order: [{ engine: 'nope', model: 'char-model' }] })],
    ['set-recovery-order-model-bad', recovery({ order: [{ engine: 'codex', model: '-bad' }] })],
    ['set-recovery-order-model-missing', recovery({ order: [{ engine: 'codex' }] })],
    ['set-recovery-order-account-bad', recovery({ order: [{ engine: 'codex', model: 'char-model', account: 'x y/z' }] })],
  ];

  // For valid neighbors, the third field names the paired rejection in CASES or is null for unpaired types.
  const order3 = Array.from({ length: 3 }, () => ({ engine: 'codex', model: 'char-model' }));
  const VALID = [
    // Register workspaces and projects only within the test directory.
    ['set-workspace-valid', { kind: 'set-workspace', path: work }, 'set-workspace-path-8193'],
    ['add-project-valid', { kind: 'add-project', path: project }, 'add-project-path-relative'],
    ['add-project-trust-true', { kind: 'add-project', path: project, trust: true }, 'add-project-trust-string'],
    ['add-project-path-missing-absolute', { kind: 'add-project', path: missing }, 'add-project-path-relative'],
    ['add-project-path-8192', { kind: 'add-project', path: abs(8192) }, 'add-project-path-8193'],
    ['inspect-imported-folders-plain', { kind: 'inspect-imported-folders' }, null],
    ['list-chat-folder-projects-plain', { kind: 'list-chat-folder-projects' }, null],
    // New session
    ['create-session-valid-project', { kind: 'create-session', projectPath: project, engine: 'codex', model: 'char-model' }, 'create-session-project-path-number'],
    ['create-session-web-sites', { kind: 'create-session', projectPath: project, engine: 'codex', model: 'char-model', web: { sites: ['example.com'] } }, 'create-session-web-sites-string'],
    ['create-session-isolation-copy', { kind: 'create-session', projectPath: project, engine: 'codex', model: 'char-model', isolation: { kind: 'copy' } }, 'create-session-isolation-copy-with-base'],
    ['create-session-project-path-8192', create({ projectPath: abs(8192) }), 'create-session-project-path-8193'],
    ['create-session-isolation-base-255', create({ isolation: { kind: 'worktree', base: 'b'.repeat(255) } }), 'create-session-isolation-base-256'],
    ['create-session-isolation-worktree-plain', create({ isolation: { kind: 'worktree' } }), 'create-session-isolation-extra-key'],
    ['create-session-folder-id-valid', create({ folderId: FOLDER }), 'create-session-folder-id-bad'],
    ['create-session-project-id-valid', create({ projectId: PROJECT }), 'create-session-project-id-bad'],
    ['create-session-engine-claude', create({ engine: 'claude' }), 'create-session-engine-bad'],
    ['create-session-model-128', create({ model: 'm'.repeat(128) }), 'create-session-model-129'],
    ['create-session-account-valid', create({ account: ACCOUNT }), 'create-session-account-bad'],
    ['create-session-account-default', create({ account: 'default' }), 'create-session-account-bad'],
    ['create-session-terminal-true', create({ terminal: true }), 'create-session-terminal-string'],
    ['create-session-temporary-true', create({ temporary: true }), 'create-session-temporary-false'],
    ['create-session-place-here', create({ place: 'here' }), 'create-session-place-bad'],
    ['create-session-memory-off-true', create({ memoryOff: true }), 'create-session-memory-off-string'],
    ['create-session-effort-null', create({ effort: null }), 'create-session-effort-empty'],
    ['create-session-effort-40', create({ effort: 'e'.repeat(40) }), 'create-session-effort-41'],
    ['create-session-effort-strict-true', create({ effortStrict: true }), 'create-session-effort-strict-false'],
    ['create-session-web-off-true', create({ web: { off: true } }), 'create-session-web-off-false'],
    ['create-session-web-sites-list', create({ web: { sites: ['example.com'] } }), 'create-session-web-sites-string'],
    ['create-session-web-empty-object', create({ web: {} }), 'create-session-web-array'],
    // Session settings
    ['set-session-model-valid', model({}), 'set-session-model-bad-session-id'],
    ['set-session-model-model-128', model({ model: 'm'.repeat(128) }), 'set-session-model-model-129'],
    ['set-session-model-engine-claude', model({ engine: 'claude' }), 'set-session-model-engine-bad'],
    ['set-session-model-account-null', model({ account: null }), 'set-session-model-account-bad'],
    ['set-session-model-account-valid', model({ account: ACCOUNT }), 'set-session-model-account-bad'],
    ['set-session-model-effort-null', model({ effort: null }), 'set-session-model-effort-empty'],
    ['set-session-model-effort-40', model({ effort: 'e'.repeat(40) }), 'set-session-model-effort-41'],
    ['set-session-sources-off-true', { kind: 'set-session-sources', sessionId: SESSION, off: true }, 'set-session-sources-off-string'],
    ['set-session-sources-off-false', { kind: 'set-session-sources', sessionId: SESSION, off: false }, 'set-session-sources-off-missing'],
    ['set-session-web-null', web(null), 'set-session-web-missing'],
    ['set-session-web-off-true', web({ off: true }), 'set-session-web-off-false'],
    ['set-session-web-sites-list', web({ sites: ['example.com'] }), 'set-session-web-sites-string'],
    ['set-session-web-empty-object', web({}), 'set-session-web-array'],
    ['set-session-memory-off-true', { kind: 'set-session-memory', sessionId: SESSION, off: true }, 'set-session-memory-off-string'],
    ['set-session-memory-off-false', { kind: 'set-session-memory', sessionId: SESSION, off: false }, 'set-session-memory-off-missing'],
    ['set-session-effort-null', { kind: 'set-session-effort', sessionId: SESSION, effort: null }, 'set-session-effort-missing'],
    ['set-session-effort-high', { kind: 'set-session-effort', sessionId: SESSION, effort: 'high' }, 'set-session-effort-empty'],
    ['set-session-effort-40', { kind: 'set-session-effort', sessionId: SESSION, effort: 'e'.repeat(40) }, 'set-session-effort-41'],
    ['rename-session-valid', { kind: 'rename-session', sessionId: SESSION, title: '새 이름' }, 'rename-session-bad-session-id'],
    ['rename-session-title-80', { kind: 'rename-session', sessionId: SESSION, title: '가'.repeat(80) }, 'rename-session-title-81'],
    ['rename-session-title-padded-80', { kind: 'rename-session', sessionId: SESSION, title: ' ' + '가'.repeat(80) + ' ' }, 'rename-session-title-81'],
    ['rename-session-title-one-char', { kind: 'rename-session', sessionId: SESSION, title: '가' }, 'rename-session-title-blank'],
    ['set-session-pinned-true', { kind: 'set-session-pinned', sessionId: SESSION, pinned: true }, 'set-session-pinned-pinned-string'],
    ['set-session-pinned-false', { kind: 'set-session-pinned', sessionId: SESSION, pinned: false }, 'set-session-pinned-pinned-missing'],
    // Folders and projects
    ['create-session-folder-valid', { kind: 'create-session-folder', name: '시험 폴더' }, 'create-session-folder-name-missing'],
    ['create-session-folder-name-60', { kind: 'create-session-folder', name: '나'.repeat(60) }, 'create-session-folder-name-61'],
    ['create-session-folder-name-padded', { kind: 'create-session-folder', name: '  시험 폴더 둘  ' }, 'create-session-folder-name-blank'],
    ['set-session-folder-path-new', folderPath('new'), 'set-session-folder-path-place-bad-word'],
    ['set-session-folder-path-absolute', folderPath({ path: missing }), 'set-session-folder-path-place-relative'],
    ['set-session-folder-path-trust-true', folderPath({ path: missing, trust: true }), 'set-session-folder-path-place-trust-string'],
    ['set-session-folder-path-8192', folderPath({ path: abs(8192) }), 'set-session-folder-path-place-path-8193'],
    ['rename-session-folder-valid', { kind: 'rename-session-folder', folderId: FOLDER, name: '이름' }, 'rename-session-folder-name-missing'],
    ['rename-session-folder-name-60', { kind: 'rename-session-folder', folderId: FOLDER, name: 'b'.repeat(60) }, 'rename-session-folder-name-61'],
    ['remove-session-folder-valid', { kind: 'remove-session-folder', folderId: FOLDER }, 'remove-session-folder-folder-id-missing'],
    ['move-session-folder-null', { kind: 'move-session-folder', sessionId: SESSION, folderId: null }, 'move-session-folder-folder-id-missing'],
    ['move-session-folder-folder', { kind: 'move-session-folder', sessionId: SESSION, folderId: FOLDER }, 'move-session-folder-folder-id-bad'],
    ['map-imported-folders-empty', mapItems([]), 'map-imported-folders-items-missing'],
    ['map-imported-folders-trust-true', { kind: 'map-imported-folders', trust: true, items: [] }, 'map-imported-folders-trust-string'],
    ['map-imported-folders-items-100', mapItems(uuids(100).map(folderId => item({ folderId }))), 'map-imported-folders-items-101'],
    ['map-imported-folders-item-valid', mapItems([item()]), 'map-imported-folders-item-create'],
    ['map-imported-folders-item-path-8192', mapItems([item({ path: abs(8192) })]), 'map-imported-folders-item-path-8193'],
    ['remove-project-valid', { kind: 'remove-project', projectId: PROJECT }, 'remove-project-bad-project-id'],
    ['set-session-project-null', { kind: 'set-session-project', sessionId: SESSION, projectId: null }, 'set-session-project-project-id-missing'],
    ['set-session-project-project', { kind: 'set-session-project', sessionId: SESSION, projectId: PROJECT }, 'set-session-project-project-id-bad'],
    ['relocate-session-valid', { kind: 'relocate-session', sessionId: SESSION, projectPath: missing }, 'relocate-session-project-path-relative'],
    ['relocate-session-project-path-8192', { kind: 'relocate-session', sessionId: SESSION, projectPath: abs(8192) }, 'relocate-session-project-path-8193'],
    ['folder-status-valid', { kind: 'folder-status', path: root }, 'folder-status-path-relative'],
    ['folder-status-missing-absolute', { kind: 'folder-status', path: missing }, 'folder-status-path-empty'],
    ['folder-status-path-8192', { kind: 'folder-status', path: abs(8192) }, 'folder-status-path-8193'],
    // Data view and browser
    ['source-change-add-valid', { kind: 'source-change', action: 'add', projectId: PROJECT, path: missing }, 'source-change-add-path-relative'],
    ['source-change-add-path-32768', { kind: 'source-change', action: 'add', projectId: PROJECT, path: abs(32768) }, 'source-change-add-path-32769'],
    ['source-change-remove-valid', { kind: 'source-change', action: 'remove', projectId: PROJECT, sourceId: SOURCE }, 'source-change-remove-source-id-missing'],
    ['source-change-reread-valid', { kind: 'source-change', action: 'reread', projectId: PROJECT, sourceId: SOURCE }, 'source-change-reread-source-id-bad'],
    ['source-view-list-valid', { kind: 'source-view', action: 'list', projectId: PROJECT }, 'source-view-list-project-id-bad'],
    ['source-view-evidence-valid', evidence({}), 'source-view-evidence-s-zero'],
    ['source-view-document-docx', docView({}), 'source-view-document-view-kind-bad'],
    ['source-view-document-target-session', docView({ target: { sessionId: SESSION } }), 'source-view-document-target-empty'],
    ['source-view-document-target-workspace', docView({ target: { workspacePath: missing } }), 'source-view-document-target-null'],
    ['source-view-document-sheet-limits', docView({ view: { kind: 'sheet', row: 10_000_000, col: 100_000, rows: 1000, cols: 200 } }), 'source-view-document-sheet-rows-1001'],
    ['source-view-document-sheet-row-one', docView({ view: { kind: 'sheet', row: 1 } }), 'source-view-document-sheet-row-zero'],
    ['source-view-document-sheet-name-200', docView({ view: { kind: 'sheet', sheet: 's'.repeat(200) } }), 'source-view-document-sheet-name-201'],
    ['source-view-document-text-line-max', docView({ view: { kind: 'text', line: 2_000_000_000, before: 5000, after: 5000 } }), 'source-view-document-text-line-too-big'],
    ['source-view-document-text-line-one', docView({ view: { kind: 'text', line: 1 } }), 'source-view-document-text-line-missing'],
    ['source-view-document-expect-source-64', docView({ expectSource: HASH }), 'source-view-document-expect-source-63'],
    ['session-images-valid', { kind: 'session-images', sessionId: SESSION }, 'session-images-bad-session-id'],
    ['browser-stop-valid', { kind: 'browser-stop', sessionId: SESSION, turnId: TURN }, 'browser-stop-turn-id-bad'],
    ['browser-capture-valid', capture({}), 'browser-capture-capture-id-7'],
    ['browser-capture-capture-id-8', capture({ captureId: 'abcdefgh' }), 'browser-capture-capture-id-7'],
    ['browser-capture-capture-id-64', capture({ captureId: 'a'.repeat(64) }), 'browser-capture-capture-id-65'],
    ['browser-capture-capture-id-dashes', capture({ captureId: 'ab-cd-ef-01' }), 'browser-capture-capture-id-underscore'],
    ['browser-capture-thumb-true', capture({ thumb: true }), 'browser-capture-thumb-string'],
    // Onboarding and settings. Test only rejections for go, trust, finish and skip because they substantially affect global state.
    ['first-run-route-null', { kind: 'first-run', action: 'route', route: null }, 'first-run-route-missing'],
    ['set-recovery-order-empty', recovery({ order: [] }), 'set-recovery-order-4'],
    ['set-recovery-order-3', recovery({ order: order3 }), 'set-recovery-order-4'],
    ['set-recovery-on-limit-wait', recovery({ onLimit: 'wait' }), 'set-recovery-on-limit-bad'],
    ['set-recovery-on-limit-fallback', recovery({ onLimit: 'fallback', overloadFallback: true }), 'set-recovery-on-limit-bad'],
    ['set-recovery-order-account-valid', recovery({ order: [{ engine: 'codex', model: 'char-model', account: ACCOUNT }] }), 'set-recovery-order-account-bad'],
    ['set-recovery-order-engine-claude', recovery({ order: [{ engine: 'claude', model: 'char-model' }] }), 'set-recovery-order-engine-bad'],
    ['set-recovery-valid', recovery({}), 'set-recovery-null'],
    ['set-recovery-overload-fallback-omitted', recovery({ overloadFallback: undefined }), 'set-recovery-null'],
    ['set-recovery-order-omitted', recovery({ order: undefined }), 'set-recovery-null'],
    ['set-recovery-empty-patch', { kind: 'set-recovery', recovery: {} }, 'set-recovery-null'],
  ];
  return { CASES, VALID };
}

// An 8192-character path fails with ENAMETOOLONG in the recording but with ENOENT on Windows, where the product reports a missing folder.
function windowsLongPath(expected) {
  for (const [label, name] of [['add-project-path-8192', '프로젝트 폴더'], ['create-session-project-path-8192', '이 대화의 작업 폴더']]) {
    const { response } = expected.steps.find(entry => entry.step === label);
    const { path } = response.i18n.args;
    response.code = 'folder-missing';
    response.error = `${name}를 찾을 수 없어(${path}). 지워졌거나 옮겨졌거나 이름이 바뀌었을 수 있고, 외장 디스크라면 연결이 끊겼을 수 있어.`;
    response.i18n = { key: 'wireWork.folder.generic.missing', args: { path } };
  }
  return expected;
}

test('H1 대화별 설정·폴더·자료 입력 검사', async () => {
  await withSession(async session => {
    const work = join(session.root, 'h1-work');
    mkdirSync(work);
    const workReal = realpathSync(work);
    const proj = join(workReal, 'proj');
    mkdirSync(proj);
    const { CASES, VALID } = buildTables(session.root, workReal, realpathSync(proj));

    const rejected = new Map();
    for (const [label, request] of CASES) rejected.set(label, await session.call(label, request));
    assert.ok(CASES.length >= 100);
    assert.equal(new Set(CASES.map(([label]) => label)).size, CASES.length);
    assert.equal(new Set(VALID.map(([label]) => label)).size, VALID.length);

    for (const [label, request, pairedWith] of VALID) {
      const answer = await session.call(label, request);
      if (pairedWith === null) continue;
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
    checkBaseline('H1-session-settings-input', { steps }, process.platform === 'win32' ? windowsLongPath : undefined);
  });
});
