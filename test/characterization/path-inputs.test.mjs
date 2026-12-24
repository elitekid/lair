// Capture real backend acceptance and rejection of changes and project-files requests, list-session-files filters and remove-unused-files targets.
// Preserve behavior before moving the validators and rewriting them with valibot.
// Valid neighboring cases use missing directories outside the app root so validation stops before git, gh or remote access. Only test rejections for git-settings actions that run commands.
// Record only { step: caseName, response }. Summarize object values over 2000 JSON characters with their sorted top-level keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

// Missing absolute path outside the app root
const OUT = '/lair-j1-outside/folder';
const S = '11111111-1111-4111-8111-111111111111';
const T = '22222222-2222-4222-8222-222222222222';
const MISSING = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
const MISSING_ATT = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001';
const BAD = 'not-a-uuid';
const OID = 'a'.repeat(40);
const HASH = 'a'.repeat(64);
const TWO_MIB = 2 * 1024 * 1024;

const uuids = (count, ch = 'a') => Array.from({ length: count }, (_, i) => `${ch.repeat(8)}-${ch.repeat(4)}-4${ch.repeat(3)}-8${ch.repeat(3)}-${String(i).padStart(12, '0')}`);
const oids = count => Array.from({ length: count }, (_, i) => i.toString(16).padStart(40, '0'));
const names = (count, prefix) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
const absPath = length => '/' + 'a'.repeat(length - 1);
// Invalid text values. Use full on representative fields to include null, arrays and objects sharing the same branch.
const textBad = (max, empty = false, full = false) => [
  ['missing', undefined], ...(empty ? [] : [['empty', '']]),
  ['number', 5], ...(full ? [['null', null], ['array', []], ['object', {}]] : []),
  [`${max + 1}`, 'x'.repeat(max + 1)], ['nul', 'a\0b'],
];
const ID_BAD = [
  ['missing', undefined], ['bad', BAD], ['number', 5], ['nul', `${S}\0`], ['129', 'a'.repeat(129)],
];
const ID_BAD_FULL = [...ID_BAD, ['empty', ''], ['null', null], ['array', []], ['object', {}]];
const BOOL_BAD = [['string', 'true'], ['number', 1], ['null', null]];
const OID_BAD = [
  ['39', 'a'.repeat(39)], ['41', 'a'.repeat(41)], ['upper', 'A'.repeat(40)], ['non-hex', 'g'.repeat(40)], ['number', 5],
];
const FOLDER_BAD = [
  ['missing', undefined], ['empty', ''], ['number', 5], ['null', null], ['4097', absPath(4097)], ['nul', `${OUT}\0x`],
];
const REPLACE_MATCH_TEXT_PLUS = 10_001;

// Changes cases must match the common rejection for invalid inputs and differ for valid neighbors.
function changesCases() {
  const reject = [];
  const ok = [];
  const R = (label, action) => reject.push([`ch-${label}`, { kind: 'changes', action }]);
  const N = (label, action) => ok.push([`ch-${label}`, { kind: 'changes', action }]);
  const fa = (kind, extra) => ({ kind, folder: OUT, ...extra });
  const rejectEach = (name, build, field, variants) => { for (const [k, v] of variants) R(`${name}-${field}-${k}`, build({ [field]: v })); };

  // Request shape
  reject.push(['ch-action-missing', { kind: 'changes' }]);
  R('action-null', null);
  R('action-array', []);
  R('action-string', 'list');
  R('action-number', 5);
  R('action-empty', {});
  R('kind-missing', { folder: OUT });
  R('kind-unknown', fa('no-such-kind', {}));
  R('kind-number', fa(5, {}));
  R('kind-null', fa(null, {}));
  R('kind-upper', fa('LIST', {}));

  // Actions without directories for browser history, generated images and archived attachments
  const sbr = e => ({ kind: 'save-browser-record', sessionId: S, turnId: T, ...e });
  rejectEach('save-browser-record', sbr, 'sessionId', ID_BAD_FULL);
  rejectEach('save-browser-record', sbr, 'turnId', ID_BAD);
  N('save-browser-record-valid', sbr({}));
  N('save-browser-record-session-upper', sbr({ sessionId: S.toUpperCase() }));
  R('save-browser-record-ids-128', sbr({ sessionId: 'a'.repeat(128) }));
  const sgi = e => ({ kind: 'save-generated-image', sessionId: S, turnId: T, path: 'a.png', ...e });
  for (const field of ['sessionId', 'turnId']) rejectEach('save-generated-image', sgi, field, ID_BAD);
  rejectEach('save-generated-image', sgi, 'path', textBad(4096));
  N('save-generated-image-valid', sgi({}));
  N('save-generated-image-path-4096', sgi({ path: 'p'.repeat(4096) }));
  const gat = e => ({ kind: 'generated-attach', sessionId: S, turnId: T, path: 'a.png', targetSessionId: MISSING, ...e });
  for (const field of ['sessionId', 'turnId', 'targetSessionId']) rejectEach('generated-attach', gat, field, ID_BAD);
  rejectEach('generated-attach', gat, 'path', textBad(4096));
  N('generated-attach-valid', gat({}));
  N('generated-attach-path-4096', gat({ path: 'p'.repeat(4096) }));
  const aat = e => ({ kind: 'attachment-attach', sessionId: S, attachmentId: MISSING_ATT, targetSessionId: MISSING, ...e });
  for (const field of ['sessionId', 'attachmentId', 'targetSessionId']) rejectEach('attachment-attach', aat, field, ID_BAD);
  N('attachment-attach-valid', aat({}));
  N('attachment-attach-upper', aat({ attachmentId: MISSING_ATT.toUpperCase() }));


  // Git settings accept an optional directory. Supply only external paths when present.
  const rgs = e => fa('read-git-settings', e);
  for (const [k, v] of [['empty', ''], ['number', 5], ['null', null], ['array', []], ['4097', absPath(4097)], ['nul', `${OUT}\0x`]]) R(`read-git-settings-folder-${k}`, rgs({ folder: v }));
  rejectEach('read-git-settings', rgs, 'refresh', BOOL_BAD);
  rejectEach('read-git-settings', rgs, 'part', [['all', 'all'], ['upper', 'Local'], ['number', 5], ['null', null], ['empty', '']]);
  N('read-git-settings-folder', rgs({}));
  N('read-git-settings-folder-4096', rgs({ folder: absPath(4096) }));
  N('read-git-settings-refresh-true', rgs({ refresh: true }));
  N('read-git-settings-refresh-false', rgs({ refresh: false }));
  N('read-git-settings-part-local', rgs({ part: 'local' }));
  N('read-git-settings-part-services', rgs({ part: 'services' }));
  const gsa = e => ({ kind: 'git-settings-author', scope: 'global', name: 'n', email: 'e@example.invalid', ...e });
  rejectEach('git-settings-author', gsa, 'scope', [['missing', undefined], ['system', 'system'], ['upper', 'Global'], ['number', 5], ['null', null]]);
  rejectEach('git-settings-author', gsa, 'name', [['number', 5], ['null', null], ['array', []], ['4097', 'n'.repeat(4097)], ['nul', 'a\0b']]);
  rejectEach('git-settings-author', gsa, 'email', [['number', 5], ['null', null], ['4097', 'e'.repeat(4097)], ['nul', 'a\0b']]);
  rejectEach('git-settings-author', gsa, 'clear', BOOL_BAD);
  R('git-settings-author-local-folder-missing', gsa({ scope: 'local' }));
  R('git-settings-author-local-folder-empty', gsa({ scope: 'local', folder: '' }));
  R('git-settings-author-local-folder-number', gsa({ scope: 'local', folder: 5 }));
  R('git-settings-author-local-folder-4097', gsa({ scope: 'local', folder: absPath(4097) }));
  R('git-settings-author-local-folder-nul', gsa({ scope: 'local', folder: `${OUT}\0x` }));
  R('git-settings-author-local-name-number', gsa({ scope: 'local', folder: OUT, name: 5 }));
  N('git-settings-author-local-folder', gsa({ scope: 'local', folder: OUT }));
  N('git-settings-author-local-name-only', { kind: 'git-settings-author', scope: 'local', folder: OUT, name: 'n' });
  N('git-settings-author-local-empty-values', gsa({ scope: 'local', folder: OUT, name: '', email: '' }));
  N('git-settings-author-local-clear', { kind: 'git-settings-author', scope: 'local', folder: OUT, clear: true });
  N('git-settings-author-local-name-4096', gsa({ scope: 'local', folder: OUT, name: 'n'.repeat(4096) }));
  const ghAcc = e => ({ kind: 'git-settings-gh', op: 'switch', host: 'github.com', user: 'u', ...e });
  rejectEach('git-settings-gh', ghAcc, 'op', [['missing', undefined], ['login', 'login'], ['upper', 'Switch'], ['number', 5], ['null', null]]);
  rejectEach('git-settings-gh', ghAcc, 'host', textBad(253));
  rejectEach('git-settings-gh', ghAcc, 'user', textBad(100));
  const gsc = e => ({ kind: 'git-settings-check', host: 'github.com', ...e });
  rejectEach('git-settings-check', gsc, 'host', textBad(253));
  const gsi = e => ({ kind: 'git-settings-install', tool: 'git', ...e });
  rejectEach('git-settings-install', gsi, 'tool', [['missing', undefined], ['npm', 'npm'], ['upper', 'GIT'], ['number', 5], ['null', null]]);
  const gsl = e => ({ kind: 'git-settings-gh-link', host: 'github.com', ...e });
  rejectEach('git-settings-gh-link', gsl, 'host', textBad(253));
  rejectEach('git-settings-gh-link', gsl, 'undo', BOOL_BAD);

  // Directory field
  const folderBodies = {
    list: {}, commit: { message: 'm' }, read: { path: 'a.txt', group: 'staged' }, 'list-history': { skip: 0 },
    'pr-create': { base: 'main', title: 't', body: 'b', draft: false, expect: { headRepo: 'o/r', headBranch: 'feat', headOid: OID } },
  };
  for (const [kind, body] of Object.entries(folderBodies)) {
    if (kind === 'list' || kind === 'list-history' || kind === 'pr-create') {
      for (const [k, v] of FOLDER_BAD) R(`${kind}-folder-${k}`, { kind, ...body, folder: v });
    } else R(`${kind}-folder-missing`, { kind, ...body, folder: undefined });
    N(`${kind}-valid`, fa(kind, body));
  }
  R('list-folder-array', { kind: 'list', folder: [] });
  R('list-folder-object', { kind: 'list', folder: {} });
  N('list-folder-4096', fa('list', { folder: absPath(4096) }));
  N('list-extra-field', fa('list', { extra: 1 }));
  for (const kind of ['list-marks', 'unstage-all', 'read-remote', 'fetch', 'push', 'stage-all']) N(`${kind}-valid`, fa(kind, {}));


  // stage-all versions
  const versionsOf = count => Object.fromEntries(names(count, 'f').map(path => [path, '']));
  const sav = e => fa('stage-all', e);
  N('stage-all-versions-empty', sav({ versions: {} }));
  N('stage-all-versions-one', sav({ versions: { 'a.txt': HASH } }));
  N('stage-all-versions-empty-version', sav({ versions: { 'a.txt': '' } }));
  N('stage-all-versions-digits', sav({ versions: { 'a.txt': '1'.repeat(64) } }));
  N('stage-all-versions-5000', sav({ versions: versionsOf(5000) }));
  N('stage-all-versions-path-4096', sav({ versions: { ['p'.repeat(4096)]: HASH } }));
  R('stage-all-versions-5001', sav({ versions: versionsOf(5001) }));
  R('stage-all-versions-null', sav({ versions: null }));
  R('stage-all-versions-array', sav({ versions: [] }));
  R('stage-all-versions-array-pairs', sav({ versions: [['a.txt', HASH]] }));
  R('stage-all-versions-string', sav({ versions: 'a' }));
  R('stage-all-versions-number', sav({ versions: 5 }));
  R('stage-all-versions-path-empty', sav({ versions: { '': HASH } }));
  R('stage-all-versions-path-4097', sav({ versions: { ['p'.repeat(4097)]: HASH } }));
  R('stage-all-versions-path-nul', sav({ versions: { 'a\0b': HASH } }));
  R('stage-all-versions-value-number', sav({ versions: { 'a.txt': 5 } }));
  R('stage-all-versions-value-null', sav({ versions: { 'a.txt': null } }));
  R('stage-all-versions-value-63', sav({ versions: { 'a.txt': 'a'.repeat(63) } }));
  R('stage-all-versions-value-65', sav({ versions: { 'a.txt': 'a'.repeat(65) } }));
  R('stage-all-versions-value-upper', sav({ versions: { 'a.txt': 'A'.repeat(64) } }));
  R('stage-all-versions-value-non-hex', sav({ versions: { 'a.txt': 'g'.repeat(64) } }));

  // list-history
  const lh = e => fa('list-history', { skip: 0, ...e });
  for (const [k, v] of [['missing', undefined], ['-1', -1], ['10000001', 10_000_001], ['1.5', 1.5], ['string', '0'], ['null', null], ['nan-string', 'x']]) R(`list-history-skip-${k}`, lh({ skip: v }));
  for (const [k, v] of OID_BAD) R(`list-history-oid-${k}`, lh({ oid: v }));
  R('list-history-oid-empty', lh({ oid: '' }));
  rejectEach('list-history', lh, 'scope', [['all-upper', 'ALL'], ['other', 'branch'], ['number', 5], ['null', null], ['empty', '']]);
  rejectEach('list-history', lh, 'tips', [['empty', []], ['2001', oids(2001)], ['bad-item', [BAD]], ['number-item', [5]], ['null-item', [null]], ['string', OID], ['null', null], ['object', {}]]);
  rejectEach('list-history', lh, 'base', [['empty', ''], ['256', 'b'.repeat(256)], ['nul', 'a\0b'], ['number', 5], ['null', null]]);
  rejectEach('list-history', lh, 'probe', BOOL_BAD);
  N('list-history-skip-0', lh({}));
  N('list-history-skip-5', lh({ skip: 5 }));
  N('list-history-skip-10000000', lh({ skip: 10_000_000 }));
  N('list-history-oid-40', lh({ oid: OID }));
  N('list-history-oid-64', lh({ oid: HASH }));
  for (const scope of ['head', 'related', 'all']) N(`list-history-scope-${scope}`, lh({ scope }));
  N('list-history-tips-1', lh({ tips: oids(1) }));
  N('list-history-tips-2000', lh({ tips: oids(2000) }));
  N('list-history-tips-mixed-40-64', lh({ tips: [OID, HASH] }));
  N('list-history-base-255', lh({ base: 'b'.repeat(255) }));
  N('list-history-probe-true', lh({ probe: true }));
  N('list-history-probe-false', lh({ probe: false }));

  // Read a commit
  const rc = e => fa('read-commit', { oid: OID, ...e });
  R('read-commit-oid-missing', rc({ oid: undefined }));
  for (const [k, v] of OID_BAD) { R(`read-commit-oid-${k}`, rc({ oid: v })); R(`read-commit-parent-${k}`, rc({ parent: v })); }
  N('read-commit-oid-64', rc({ oid: HASH }));
  N('read-commit-parent-40', rc({ parent: OID }));
  N('read-commit-parent-64', rc({ parent: HASH }));
  const rcf = e => fa('read-commit-file', { oid: OID, path: 'a.txt', ...e });
  rejectEach('read-commit-file', rcf, 'path', textBad(4096));
  rejectEach('read-commit-file', rcf, 'oldPath', [['empty', ''], ['4097', 'x'.repeat(4097)], ['nul', 'a\0b'], ['number', 5], ['null', null]]);
  R('read-commit-file-oid-missing', rcf({ oid: undefined }));
  R('read-commit-file-oid-39', rcf({ oid: 'a'.repeat(39) }));
  R('read-commit-file-parent-bad', rcf({ parent: BAD }));
  N('read-commit-file-valid', rcf({}));
  N('read-commit-file-path-4096', rcf({ path: 'p'.repeat(4096) }));
  N('read-commit-file-old-path', rcf({ oldPath: 'b.txt' }));
  N('read-commit-file-old-path-4096', rcf({ oldPath: 'p'.repeat(4096) }));
  N('read-commit-file-parent', rcf({ parent: OID }));

  // Read from GitHub
  const rg = e => fa('read-github', e);
  rejectEach('read-github', rg, 'refresh', BOOL_BAD);
  rejectEach('read-github', rg, 'seen', BOOL_BAD);
  N('read-github-refresh-true', rg({ refresh: true }));
  N('read-github-refresh-false', rg({ refresh: false }));
  N('read-github-seen-true', rg({ seen: true }));
  N('read-github-both', rg({ refresh: true, seen: false }));
  const rpd = e => fa('read-pr-draft', e);
  rejectEach('read-pr-draft', rpd, 'base', [['empty', ''], ['256', 'b'.repeat(256)], ['nul', 'a\0b'], ['number', 5], ['null', null]]);
  rejectEach('read-pr-draft', rpd, 'sessionId', [['empty', ''], ['129', 'a'.repeat(129)], ['nul', 'a\0b'], ['number', 5], ['null', null]]);
  N('read-pr-draft-base', rpd({ base: 'main' }));
  N('read-pr-draft-base-255', rpd({ base: 'b'.repeat(255) }));
  N('read-pr-draft-session', rpd({ sessionId: S }));
  N('read-pr-draft-session-128', rpd({ sessionId: 'a'.repeat(128) }));
  N('read-pr-draft-both', rpd({ base: 'main', sessionId: S }));
  const ris = e => fa('read-issues', e);
  rejectEach('read-issues', ris, 'search', [['number', 5], ['null', null], ['array', []], ['2001', 's'.repeat(2001)], ['nul', 'a\0b']]);
  N('read-issues-search', ris({ search: 'bug' }));
  N('read-issues-search-empty', ris({ search: '' }));
  N('read-issues-search-2000', ris({ search: 's'.repeat(2000) }));

  // Number field (1 to 2147483647)
  const numberBad = [['missing', undefined], ['0', 0], ['-1', -1], ['1.5', 1.5], ['2147483648', 2_147_483_648], ['string', '5'], ['null', null], ['nan-string', 'x']];
  for (const [k, v] of numberBad) R(`read-issue-number-${k}`, fa('read-issue', { number: v }));
  for (const n of [1, 2, 2_147_483_647]) N(`read-issue-number-${n}`, fa('read-issue', { number: n }));
  R('read-pr-reviews-number-missing', fa('read-pr-reviews', {}));
  R('read-pr-reviews-number-0', fa('read-pr-reviews', { number: 0 }));
  R('read-pr-reviews-number-2147483648', fa('read-pr-reviews', { number: 2_147_483_648 }));
  N('read-pr-reviews-number-1', fa('read-pr-reviews', { number: 1 }));
  N('read-pr-reviews-number-2147483647', fa('read-pr-reviews', { number: 2_147_483_647 }));
  const li = e => fa('link-issue', { sessionId: S, number: 1, ...e });
  rejectEach('link-issue', li, 'sessionId', textBad(128));
  for (const [k, v] of numberBad) R(`link-issue-number-${k}`, li({ number: v }));
  N('link-issue-valid', li({}));
  N('link-issue-session-not-uuid', li({ sessionId: BAD }));
  N('link-issue-number-max', li({ number: 2_147_483_647 }));
  const rcl = e => fa('read-check-log', { number: 1, runId: '123', jobId: '456', ...e });
  for (const [k, v] of numberBad) R(`read-check-log-number-${k}`, rcl({ number: v }));
  for (const field of ['runId', 'jobId']) {
    for (const [k, v] of [['missing', undefined], ['empty', ''], ['number', 5], ['null', null], ['21', '1'.repeat(21)], ['letters', 'abc'], ['trailing-letter', '12a'], ['trailing-newline', '12\n'], ['negative', '-1'], ['space', '1 2']]) R(`read-check-log-${field}-${k}`, rcl({ [field]: v }));
  }
  N('read-check-log-valid', rcl({}));
  N('read-check-log-run-20', rcl({ runId: '1'.repeat(20) }));
  N('read-check-log-job-20', rcl({ jobId: '1'.repeat(20) }));
  N('read-check-log-leading-zeros', rcl({ runId: '007', jobId: '000' }));

  // Create a PR
  const prc = e => fa('pr-create', { base: 'main', title: 't', body: 'b', draft: false, expect: { headRepo: 'o/r', headBranch: 'feat', headOid: OID }, ...e });
  const expectOf = e => ({ headRepo: 'o/r', headBranch: 'feat', headOid: OID, ...e });
  rejectEach('pr-create', prc, 'base', textBad(255));
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['4097', 't'.repeat(4097)]]) R(`pr-create-title-${k}`, prc({ title: v }));
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['65537', 'b'.repeat(65_537)]]) R(`pr-create-body-${k}`, prc({ body: v }));
  rejectEach('pr-create', prc, 'draft', [['missing', undefined], ...BOOL_BAD]);
  rejectEach('pr-create', prc, 'sessionId', [['empty', ''], ['129', 'a'.repeat(129)], ['nul', 'a\0b'], ['number', 5], ['null', null]]);
  for (const [k, v] of [['missing', undefined], ['null', null], ['array', []], ['string', 'x'], ['number', 5], ['empty', {}]]) R(`pr-create-expect-${k}`, prc({ expect: v }));
  for (const field of ['headRepo', 'headBranch']) {
    for (const [k, v] of [['missing', undefined], ['empty', ''], ['number', 5], ['513', 'x'.repeat(513)], ['newline', 'a\nb'], ['cr', 'a\rb'], ['nul', 'a\0b']]) R(`pr-create-${field}-${k}`, prc({ expect: expectOf({ [field]: v }) }));
  }
  for (const [k, v] of [['missing', undefined], ['39', 'a'.repeat(39)], ['41', 'a'.repeat(41)], ['63', 'a'.repeat(63)], ['number', 5], ['non-hex', 'g'.repeat(40)]]) R(`pr-create-head-oid-${k}`, prc({ expect: expectOf({ headOid: v }) }));
  N('pr-create-draft-true', prc({ draft: true }));
  N('pr-create-title-empty', prc({ title: '' }));
  N('pr-create-title-4096', prc({ title: 't'.repeat(4096) }));
  N('pr-create-body-empty', prc({ body: '' }));
  N('pr-create-body-65536', prc({ body: 'b'.repeat(65_536) }));
  N('pr-create-base-255', prc({ base: 'b'.repeat(255) }));
  N('pr-create-session', prc({ sessionId: S }));
  N('pr-create-head-oid-64', prc({ expect: expectOf({ headOid: HASH }) }));
  N('pr-create-head-oid-upper', prc({ expect: expectOf({ headOid: 'A'.repeat(40) }) }));
  N('pr-create-head-repo-512', prc({ expect: expectOf({ headRepo: 'r'.repeat(512) }) }));
  N('pr-create-head-branch-512', prc({ expect: expectOf({ headBranch: 'b'.repeat(512) }) }));
  N('pr-create-expect-extra-field', prc({ expect: expectOf({ extra: 1 }) }));

  // Artifact version
  rejectEach('list-file-versions', e => fa('list-file-versions', e), 'path', textBad(4096));
  N('list-file-versions-path', fa('list-file-versions', { path: 'a.txt' }));
  N('list-file-versions-path-4096', fa('list-file-versions', { path: 'p'.repeat(4096) }));
  R('list-file-history-path-missing', fa('list-file-history', {}));
  R('list-file-history-path-4097', fa('list-file-history', { path: 'x'.repeat(4097) }));
  N('list-file-history-path', fa('list-file-history', { path: 'a.txt' }));
  const rfv = e => fa('read-file-version', { path: 'a.txt', id: 'now', ...e });
  rejectEach('read-file-version', rfv, 'path', textBad(4096));
  rejectEach('read-file-version', rfv, 'id', textBad(128));
  rejectEach('read-file-version', rfv, 'base', [['empty', ''], ['129', 'b'.repeat(129)], ['nul', 'a\0b'], ['number', 5], ['null', null]]);
  N('read-file-version-valid', rfv({}));
  N('read-file-version-id-128', rfv({ id: 'i'.repeat(128) }));
  N('read-file-version-base', rfv({ base: 'base-1' }));
  N('read-file-version-base-128', rfv({ base: 'b'.repeat(128) }));
  N('read-file-version-path-4096', rfv({ path: 'p'.repeat(4096) }));
  R('read-file-version-image-id-missing', fa('read-file-version-image', { path: 'a.txt' }));
  R('read-file-version-image-path-missing', fa('read-file-version-image', { id: 'now' }));
  R('read-file-version-image-base-empty', fa('read-file-version-image', { path: 'a.txt', id: 'now', base: '' }));
  N('read-file-version-image-valid', fa('read-file-version-image', { path: 'a.txt', id: 'now' }));
  N('read-file-version-image-base', fa('read-file-version-image', { path: 'a.txt', id: 'now', base: 'base-1' }));
  const va = e => fa('version-attach', { path: 'a.txt', id: 'now', sessionId: S, ...e });
  rejectEach('version-attach', va, 'path', textBad(4096));
  rejectEach('version-attach', va, 'id', textBad(128));
  rejectEach('version-attach', va, 'sessionId', ID_BAD);
  N('version-attach-valid', va({}));
  N('version-attach-session-upper', va({ sessionId: S.toUpperCase() }));

  // Remote operations (push target and pull expect)
  const target = e => ({ remote: 'origin', branch: 'main', oid: OID, urls: ['https://example.invalid/r.git'], ...e });
  const push = e => fa('push', e);
  for (const [k, v] of [['null', null], ['number', 5], ['string', 'origin'], ['array', []], ['true', true]]) R(`push-target-${k}`, push({ target: v }));
  R('push-target-empty-object', push({ target: {} }));
  for (const [k, v] of [['missing', undefined], ['empty', ''], ['number', 5], ['null', null], ['256', 'r'.repeat(256)], ['newline', 'a\nb'], ['cr', 'a\rb'], ['nul', 'a\0b'], ['dash', '-origin'], ['dash-only', '-']]) R(`push-target-remote-${k}`, push({ target: target({ remote: v }) }));
  for (const [k, v] of [['missing', undefined], ['empty', ''], ['number', 5], ['null', null], ['256', 'b'.repeat(256)], ['newline', 'a\nb'], ['nul', 'a\0b']]) R(`push-target-branch-${k}`, push({ target: target({ branch: v }) }));
  R('push-target-oid-missing', push({ target: target({ oid: undefined }) }));
  for (const [k, v] of OID_BAD) R(`push-target-oid-${k}`, push({ target: target({ oid: v }) }));
  for (const [k, v] of [['missing', undefined], ['null', null], ['string', 'https://example.invalid/r.git'], ['object', {}], ['33', names(33, 'https://example.invalid/').map(url => `${url}.git`)]]) R(`push-target-urls-${k}`, push({ target: target({ urls: v }) }));
  for (const [k, v] of [['empty', ''], ['4097', 'u'.repeat(4097)], ['nul', 'a\0b'], ['number', 5], ['null', null], ['newline', 'a\nb']]) R(`push-target-url-item-${k}`, push({ target: target({ urls: [v] }) }));
  R('push-target-second-url-bad', push({ target: target({ urls: ['https://example.invalid/r.git', ''] }) }));
  N('push-target-valid', push({ target: target({}) }));
  N('push-target-urls-empty', push({ target: target({ urls: [] }) }));
  N('push-target-urls-32', push({ target: target({ urls: names(32, 'https://example.invalid/').map(url => `${url}.git`) }) }));
  N('push-target-url-4096', push({ target: target({ urls: ['u'.repeat(4096)] }) }));
  N('push-target-remote-255', push({ target: target({ remote: 'r'.repeat(255) }) }));
  N('push-target-remote-with-space', push({ target: target({ remote: 'my origin' }) }));
  N('push-target-branch-255', push({ target: target({ branch: 'b'.repeat(255) }) }));
  N('push-target-oid-64', push({ target: target({ oid: HASH }) }));
  const pull = e => fa('pull', e);
  for (const [k, v] of [['missing', undefined], ['null', null], ['array', []], ['string', 'x'], ['number', 5], ['empty', {}]]) R(`pull-expect-${k}`, pull({ expect: v }));
  R('pull-expect-head-missing', pull({ expect: { upstream: OID } }));
  R('pull-expect-upstream-missing', pull({ expect: { head: OID } }));
  for (const [k, v] of OID_BAD) { R(`pull-expect-head-${k}`, pull({ expect: { head: v, upstream: OID } })); R(`pull-expect-upstream-${k}`, pull({ expect: { head: OID, upstream: v } })); }
  N('pull-expect-valid', pull({ expect: { head: OID, upstream: OID } }));
  N('pull-expect-64', pull({ expect: { head: HASH, upstream: HASH } }));
  N('pull-expect-mixed-40-64', pull({ expect: { head: OID, upstream: HASH } }));

  // Check ignored files and commit
  const ci = e => fa('check-ignored', { paths: ['a.txt'], ...e });
  for (const [k, v] of [['missing', undefined], ['string', 'a.txt'], ['null', null], ['object', {}], ['201', names(201, 'p')]]) R(`check-ignored-paths-${k}`, ci({ paths: v }));
  for (const [k, v] of [['empty', ''], ['4097', 'x'.repeat(4097)], ['nul', 'a\0b'], ['number', 5], ['null', null], ['array', []]]) R(`check-ignored-item-${k}`, ci({ paths: [v] }));
  R('check-ignored-second-item-bad', ci({ paths: ['a.txt', ''] }));
  N('check-ignored-empty', ci({ paths: [] }));
  N('check-ignored-one', ci({}));
  N('check-ignored-200', ci({ paths: names(200, 'p') }));
  N('check-ignored-item-4096', ci({ paths: ['p'.repeat(4096)] }));
  const cm = e => fa('commit', { message: 'm', ...e });
  for (const [k, v] of [['missing', undefined], ['empty', ''], ['spaces', '   '], ['newlines', '\n\n'], ['number', 5], ['null', null], ['array', []], ['20001', 'm'.repeat(20_001)], ['nul', 'a\0b']]) R(`commit-message-${k}`, cm({ message: v }));
  N('commit-message-short', cm({}));
  N('commit-message-padded', cm({ message: '  m  ' }));
  N('commit-message-multiline', cm({ message: '제목\n\n본문' }));
  N('commit-message-20000', cm({ message: 'm'.repeat(20_000) }));

  // Actions accepting paths
  const rd = e => fa('read', { path: 'a.txt', group: 'staged', ...e });
  rejectEach('read', rd, 'path', textBad(4096));
  rejectEach('read', rd, 'group', [['missing', undefined], ['both', 'both'], ['upper', 'Staged'], ['number', 5], ['null', null], ['empty', '']]);
  N('read-staged', rd({}));
  N('read-unstaged', rd({ group: 'unstaged' }));
  N('read-path-4096', rd({ path: 'p'.repeat(4096) }));
  rejectEach('locate', e => fa('locate', e), 'path', textBad(4096));
  N('locate-path', fa('locate', { path: 'a.txt' }));
  N('locate-path-4096', fa('locate', { path: 'p'.repeat(4096) }));
  for (const kind of ['unstage-file', 'revert-file']) {
    R(`${kind}-path-missing`, fa(kind, {}));
    R(`${kind}-path-empty`, fa(kind, { path: '' }));
    N(`${kind}-path`, fa(kind, { path: 'a.txt' }));
  }
  const sf = e => fa('stage-file', { path: 'a.txt', ...e });
  rejectEach('stage-file', sf, 'path', textBad(4096));
  for (const [k, v] of [['null', null], ['number', 5], ['63', 'a'.repeat(63)], ['65', 'a'.repeat(65)], ['upper', 'A'.repeat(64)], ['non-hex', 'g'.repeat(64)], ['trailing-newline', `${HASH}\n`], ['short', 'abc'], ['40', 'a'.repeat(40)], ['array', []], ['object', {}]]) R(`stage-file-version-${k}`, sf({ version: v }));
  N('stage-file-no-version', sf({}));
  N('stage-file-version-empty', sf({ version: '' }));
  N('stage-file-version-64', sf({ version: HASH }));
  N('stage-file-version-64-digits', sf({ version: '1'.repeat(64) }));
  N('stage-file-path-4096', sf({ path: 'p'.repeat(4096) }));
  for (const kind of ['write-index', 'write-file']) {
    const build = e => fa(kind, { path: 'a.txt', text: '글', version: OID, ...e });
    R(`${kind}-path-missing`, build({ path: undefined }));
    R(`${kind}-path-4097`, build({ path: 'x'.repeat(4097) }));
    for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['two-mib-plus-1', 't'.repeat(TWO_MIB + 1)]]) R(`${kind}-text-${k}`, build({ text: v }));
    for (const [k, v] of [['missing', undefined], ['empty', ''], ['39', 'a'.repeat(39)], ['65', 'a'.repeat(65)], ['upper', 'A'.repeat(40)], ['number', 5], ['trailing-newline', `${OID}\n`]]) R(`${kind}-version-${k}`, build({ version: v }));
    N(`${kind}-valid`, build({}));
    N(`${kind}-text-empty`, build({ text: '' }));
    N(`${kind}-version-64`, build({ version: HASH }));
    N(`${kind}-version-50`, build({ version: 'a'.repeat(50) }));
    N(`${kind}-version-digits`, build({ version: '1'.repeat(40) }));
  }
  N('write-file-text-two-mib', fa('write-file', { path: 'a.txt', text: 't'.repeat(TWO_MIB), version: OID }));
  return { reject, ok };
}

// Project file request cases
function filesCases() {
  const reject = [];
  const ok = [];
  const R = (label, action) => reject.push([`pf-${label}`, { kind: 'project-files', action }]);
  const N = (label, action) => ok.push([`pf-${label}`, { kind: 'project-files', action }]);
  const fa = (kind, extra) => ({ kind, folder: OUT, ...extra });
  const rejectEach = (name, build, field, variants) => { for (const [k, v] of variants) R(`${name}-${field}-${k}`, build({ [field]: v })); };

  reject.push(['pf-action-missing', { kind: 'project-files' }]);
  R('action-null', null);
  R('action-array', []);
  R('action-string', 'list-dir');
  R('action-number', 5);
  R('action-empty', {});
  R('kind-missing', { folder: OUT });
  R('kind-unknown', fa('no-such-kind', {}));
  R('kind-number', fa(5, {}));
  R('kind-null', fa(null, {}));
  R('kind-upper', fa('SCRIPTS', {}));
  R('kind-changes-kind', fa('list', {}));

  // Directory field
  for (const [kind, body] of [['scripts', {}], ['list-dir', { path: '' }], ['read-text', { path: 'a.txt' }], ['exists', { paths: [] }]]) {
    for (const [k, v] of FOLDER_BAD) R(`${kind}-folder-${k}`, { kind, ...body, folder: v });
  }
  N('scripts-valid', fa('scripts', {}));
  N('scripts-folder-4096', fa('scripts', { folder: absPath(4096) }));
  N('scripts-extra-field', fa('scripts', { extra: 1 }));

  // List, read and locate
  const ld = e => fa('list-dir', { path: 'src', ...e });
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['array', []], ['object', {}], ['4097', 'x'.repeat(4097)], ['nul', 'a\0b']]) R(`list-dir-path-${k}`, ld({ path: v }));
  N('list-dir-path', ld({}));
  N('list-dir-path-empty', ld({ path: '' }));
  N('list-dir-path-4096', ld({ path: 'p'.repeat(4096) }));
  const rt = e => fa('read-text', { path: 'a.txt', ...e });
  rejectEach('read-text', rt, 'path', textBad(4096));
  N('read-text-path', rt({}));
  N('read-text-path-4096', rt({ path: 'p'.repeat(4096) }));
  const lc = e => fa('locate', { path: 'a.txt', ...e });
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['array', []], ['4097', 'x'.repeat(4097)], ['nul', 'a\0b']]) R(`locate-path-${k}`, lc({ path: v }));
  N('locate-path', lc({}));
  N('locate-path-empty', lc({ path: '' }));
  N('locate-path-4096', lc({ path: 'p'.repeat(4096) }));

  // Save
  const wt = e => fa('write-text', { path: 'a.txt', text: '글', version: HASH, ...e });
  rejectEach('write-text', wt, 'path', textBad(4096));
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['array', []], ['two-mib-plus-1', 't'.repeat(TWO_MIB + 1)]]) R(`write-text-text-${k}`, wt({ text: v }));
  for (const [k, v] of [['missing', undefined], ['empty', ''], ['40', 'a'.repeat(40)], ['63', 'a'.repeat(63)], ['65', 'a'.repeat(65)], ['upper', 'A'.repeat(64)], ['non-hex', 'g'.repeat(64)], ['number', 5], ['null', null], ['trailing-newline', `${HASH}\n`]]) R(`write-text-version-${k}`, wt({ version: v }));
  N('write-text-valid', wt({}));
  N('write-text-text-empty', wt({ text: '' }));
  N('write-text-text-two-mib', wt({ text: 't'.repeat(TWO_MIB) }));
  N('write-text-version-digits', wt({ version: '1'.repeat(64) }));
  N('write-text-path-4096', wt({ path: 'p'.repeat(4096) }));

  // Search include and exclude fields accept empty strings and whitespace up to 2000 characters.
  const search = e => fa('search', { query: 'needle', ...e });
  rejectEach('search', search, 'query', textBad(1000));
  for (const field of ['include', 'exclude']) {
    for (const [k, v] of [['number', 5], ['null', null], ['array', []], ['object', {}], ['true', true], ['2001', 'g'.repeat(2001)], ['nul', 'a\0b']]) R(`search-${field}-${k}`, search({ [field]: v }));
    N(`search-${field}-empty`, search({ [field]: '' }));
    N(`search-${field}-spaces`, search({ [field]: '   ' }));
    N(`search-${field}-glob`, search({ [field]: '*.ts, src/**' }));
    N(`search-${field}-2000`, search({ [field]: 'g'.repeat(2000) }));
  }
  R('search-include-ok-exclude-bad', search({ include: '*.ts', exclude: 5 }));
  N('search-valid', search({}));
  N('search-query-1000', search({ query: 'q'.repeat(1000) }));
  N('search-case-sensitive-true', search({ caseSensitive: true }));
  N('search-regex-true', search({ regex: true }));
  N('search-case-sensitive-string', search({ caseSensitive: 'yes' }));
  N('search-regex-number', search({ regex: 1 }));
  N('search-include-exclude', search({ include: '*.ts', exclude: 'dist' }));
  for (const [k, v] of [['999', 999], ['1000', 1000], ['2000', 2000], ['8000', 8000], ['8001', 8001], ['1.5', 1.5], ['string', '2000'], ['null', null], ['negative', -1], ['zero', 0]]) N(`search-budget-${k}`, search({ budgetMs: v }));

  // Quick open
  const qo = e => fa('quick-open', { query: 'main', ...e });
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['array', []], ['201', 'q'.repeat(201)], ['nul', 'a\0b']]) R(`quick-open-query-${k}`, qo({ query: v }));
  N('quick-open-valid', qo({}));
  N('quick-open-query-empty', qo({ query: '' }));
  N('quick-open-query-200', qo({ query: 'q'.repeat(200) }));
  N('quick-open-folders-true', qo({ folders: true }));
  N('quick-open-folders-string', qo({ folders: 'true' }));
  for (const [k, v] of [['999', 999], ['1000', 1000], ['8000', 8000], ['8001', 8001], ['1.5', 1.5]]) N(`quick-open-budget-${k}`, qo({ budgetMs: v }));

  // Create, rename and trash
  const cr = e => fa('create', { path: 'new.txt', dir: false, ...e });
  rejectEach('create', cr, 'path', textBad(4096));
  rejectEach('create', cr, 'dir', [['missing', undefined], ...BOOL_BAD]);
  N('create-file', cr({}));
  N('create-dir', cr({ dir: true }));
  N('create-path-4096', cr({ path: 'p'.repeat(4096) }));
  const rn = e => fa('rename', { from: 'a.txt', to: 'b.txt', ...e });
  rejectEach('rename', rn, 'from', textBad(4096));
  rejectEach('rename', rn, 'to', textBad(4096));
  N('rename-valid', rn({}));
  N('rename-from-4096', rn({ from: 'p'.repeat(4096) }));
  N('rename-to-4096', rn({ to: 'p'.repeat(4096) }));
  const tr = e => fa('trash', { path: 'a.txt', ...e });
  rejectEach('trash', tr, 'path', textBad(4096));
  for (const [k, v] of [['bad', BAD], ['empty', ''], ['number', 5], ['null', null], ['array', []], ['nul', `${S}\0`]]) R(`trash-restore-op-${k}`, tr({ restoreOp: v }));
  N('trash-valid', tr({}));
  N('trash-restore-op', tr({ restoreOp: S }));
  N('trash-restore-op-upper', tr({ restoreOp: S.toUpperCase() }));
  N('trash-path-4096', tr({ path: 'p'.repeat(4096) }));

  // Preview and apply replacements
  const rp = e => fa('replace', { mode: 'preview', query: 'q', replacement: 'r', ...e });
  rejectEach('replace', rp, 'mode', [['missing', undefined], ['other', 'run'], ['upper', 'Preview'], ['number', 5], ['null', null]]);
  rejectEach('replace', rp, 'query', textBad(1000));
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['array', []], ['10001', 'r'.repeat(10_001)], ['nul', 'a\0b']]) R(`replace-replacement-${k}`, rp({ replacement: v }));
  for (const field of ['include', 'exclude']) {
    for (const [k, v] of [['number', 5], ['null', null], ['2001', 'g'.repeat(2001)], ['nul', 'a\0b']]) R(`replace-${field}-${k}`, rp({ [field]: v }));
    N(`replace-${field}-empty`, rp({ [field]: '' }));
    N(`replace-${field}-spaces`, rp({ [field]: '  ' }));
    N(`replace-${field}-2000`, rp({ [field]: 'g'.repeat(2000) }));
  }
  N('replace-preview-valid', rp({}));
  N('replace-preview-replacement-empty', rp({ replacement: '' }));
  N('replace-preview-replacement-10000', rp({ replacement: 'r'.repeat(10_000) }));
  N('replace-preview-query-1000', rp({ query: 'q'.repeat(1000) }));
  N('replace-preview-regex', rp({ regex: true, caseSensitive: true }));
  N('replace-preview-include-exclude', rp({ include: '*.ts', exclude: 'dist' }));
  N('replace-preview-targets-ignored', rp({ targets: 5 }));

  const match = e => ({ line: 1, start: 0, end: 1, text: 'x', ...e });
  const target = e => ({ path: 'a.txt', version: HASH, matches: [match()], ...e });
  const apply = e => rp({ mode: 'apply', targets: [target()], ...e });
  for (const [k, v] of [['missing', undefined], ['null', null], ['object', {}], ['string', 'a'], ['number', 5], ['2001', Array.from({ length: 2001 }, (_, i) => ({ path: `f${i}`, version: HASH, matches: [] }))]]) R(`replace-apply-targets-${k}`, apply({ targets: v }));
  for (const [k, v] of [['null', null], ['string', 'a.txt'], ['number', 5], ['array', []], ['empty', {}]]) R(`replace-apply-target-item-${k}`, apply({ targets: [v] }));
  for (const [k, v] of textBad(4096)) R(`replace-apply-target-path-${k}`, apply({ targets: [target({ path: v })] }));
  for (const [k, v] of [['missing', undefined], ['empty', ''], ['63', 'a'.repeat(63)], ['65', 'a'.repeat(65)], ['upper', 'A'.repeat(64)], ['non-hex', 'g'.repeat(64)], ['number', 5], ['null', null]]) R(`replace-apply-target-version-${k}`, apply({ targets: [target({ version: v })] }));
  for (const [k, v] of [['missing', undefined], ['null', null], ['object', {}], ['string', 'a'], ['number', 5]]) R(`replace-apply-target-matches-${k}`, apply({ targets: [target({ matches: v })] }));
  R('replace-apply-second-target-bad', apply({ targets: [target(), null] }));
  R('replace-apply-matches-total-20001', apply({ targets: [target({ matches: Array.from({ length: 20_001 }, (_, i) => match({ line: i + 1 })) })] }));
  for (const [k, v] of [['null', null], ['string', 'x'], ['number', 5], ['array', []]]) R(`replace-apply-match-item-${k}`, apply({ targets: [target({ matches: [v] })] }));
  for (const [k, v] of [['missing', undefined], ['0', 0], ['-1', -1], ['1.5', 1.5], ['string', '1'], ['null', null], ['unsafe', 2 ** 53]]) R(`replace-apply-match-line-${k}`, apply({ targets: [target({ matches: [match({ line: v })] })] }));
  for (const field of ['start', 'end']) {
    for (const [k, v] of [['missing', undefined], ['-1', -1], ['1.5', 1.5], ['string', '1'], ['null', null], ['unsafe', 2 ** 53]]) R(`replace-apply-match-${field}-${k}`, apply({ targets: [target({ matches: [match({ [field]: v })] })] }));
  }
  R('replace-apply-match-end-before-start', apply({ targets: [target({ matches: [match({ start: 5, end: 4 })] })] }));
  for (const [k, v] of [['missing', undefined], ['number', 5], ['null', null], ['array', []], [`${REPLACE_MATCH_TEXT_PLUS}`, 'x'.repeat(REPLACE_MATCH_TEXT_PLUS)], ['nul', 'a\0b']]) R(`replace-apply-match-text-${k}`, apply({ targets: [target({ matches: [match({ text: v })] })] }));
  R('replace-apply-second-match-bad', apply({ targets: [target({ matches: [match(), match({ line: 0 })] })] }));
  N('replace-apply-valid', apply({}));
  N('replace-apply-targets-empty', apply({ targets: [] }));
  N('replace-apply-matches-empty', apply({ targets: [target({ matches: [] })] }));
  N('replace-apply-version-digits', apply({ targets: [target({ version: '1'.repeat(64) })] }));
  N('replace-apply-path-4096', apply({ targets: [target({ path: 'p'.repeat(4096) })] }));
  N('replace-apply-match-line-large', apply({ targets: [target({ matches: [match({ line: 2 ** 31 })] })] }));
  N('replace-apply-match-line-max-safe', apply({ targets: [target({ matches: [match({ line: Number.MAX_SAFE_INTEGER })] })] }));
  N('replace-apply-match-start-end-zero', apply({ targets: [target({ matches: [match({ start: 0, end: 0 })] })] }));
  N('replace-apply-match-start-end-equal', apply({ targets: [target({ matches: [match({ start: 5, end: 5 })] })] }));
  N('replace-apply-match-text-empty', apply({ targets: [target({ matches: [match({ text: '' })] })] }));
  N('replace-apply-match-text-10000', apply({ targets: [target({ matches: [match({ text: 'x'.repeat(10_000) })] })] }));
  N('replace-apply-match-text-newline', apply({ targets: [target({ matches: [match({ text: 'a\nb' })] })] }));
  N('replace-apply-two-targets', apply({ targets: [target(), target({ path: 'b.txt' })] }));
  N('replace-apply-regex', apply({ regex: true, caseSensitive: true, include: '*.ts' }));

  // Check existence
  const ex = e => fa('exists', { paths: ['a.txt'], ...e });
  for (const [k, v] of [['missing', undefined], ['string', 'a.txt'], ['null', null], ['object', {}], ['21', names(21, 'p')]]) R(`exists-paths-${k}`, ex({ paths: v }));
  for (const [k, v] of [['empty', ''], ['4097', 'x'.repeat(4097)], ['nul', 'a\0b'], ['number', 5], ['null', null], ['array', []]]) R(`exists-item-${k}`, ex({ paths: [v] }));
  R('exists-second-item-bad', ex({ paths: ['a.txt', ''] }));
  N('exists-empty', ex({ paths: [] }));
  N('exists-one', ex({}));
  N('exists-20', ex({ paths: names(20, 'p') }));
  N('exists-item-4096', ex({ paths: ['p'.repeat(4096)] }));
  return { reject, ok };
}

// For rejected file filters, check only for an error. Record other results verbatim.
function sessionFileCases() {
  const reject = [];
  const record = [];
  const cases = (list, label, sessionId, filter) => list.push([`sf-${label}`, { kind: 'list-session-files', sessionId, filter }]);
  const R = (label, filter, sessionId = null) => cases(reject, label, sessionId, filter);
  const N = (label, filter, sessionId = null) => cases(record, label, sessionId, filter);

  for (const [k, v] of [['number', 5], ['null', null], ['array', []], ['object', {}], ['true', true], ['201', 'q'.repeat(201)]]) R(`query-${k}`, { query: v });
  for (const [k, v] of [['file', 'file'], ['upper', 'ATTACHMENT'], ['number', 5], ['null', null], ['true', true], ['array', []]]) R(`source-${k}`, { source: v });
  for (const [k, v] of [['number', 5], ['null', null], ['array', []], ['true', true], ['21', 'k'.repeat(21)]]) R(`kind-${k}`, { kind: v });
  for (const field of ['hideBroken', 'unused', 'forRestart']) {
    for (const [k, v] of [['string', 'true'], ['number-1', 1], ['number-0', 0], ['null', null], ['array', []], ['object', {}]]) R(`${field}-${k}`, { [field]: v });
  }
  R('for-restart-session-null', { forRestart: true }, null);
  cases(reject, 'for-restart-session-undefined', undefined, { forRestart: true });
  R('for-restart-session-number', { forRestart: true }, 5);
  R('for-restart-unused-with-session', { forRestart: true, unused: true }, MISSING);
  R('for-restart-unused-session-null', { forRestart: true, unused: true }, null);
  for (const [k, v] of [['bad', BAD], ['empty', ''], ['number', 5], ['array', []], ['object', {}], ['true', true], ['nul', `${MISSING}\0`], ['short', MISSING.slice(0, 35)]]) R(`session-${k}`, {}, v);
  R('query-201-with-session', { query: 'q'.repeat(201) }, MISSING);
  R('query-bad-and-source-bad', { query: 5, source: 'x' });

  N('empty-filter', {});
  N('query-text', { query: 'a.txt' });
  N('query-padded', { query: '  pad  ' });
  N('query-empty', { query: '' });
  N('query-200', { query: 'q'.repeat(200) });
  N('query-nul', { query: 'a\0b' });
  for (const source of ['', 'attachment', 'result']) N(`source-${source || 'empty'}`, { source });
  N('kind-text', { kind: 'image' });
  N('kind-empty', { kind: '' });
  N('kind-20', { kind: 'k'.repeat(20) });
  N('hide-broken-true', { hideBroken: true });
  N('hide-broken-false', { hideBroken: false });
  N('unused-false', { unused: false });
  N('for-restart-false', { forRestart: false });
  N('since-empty', { since: '' });
  N('since-text', { since: 'abcdef0123456789' });
  N('since-200', { since: 's'.repeat(200) });
  N('since-201', { since: 's'.repeat(201) });
  N('since-number', { since: 5 });
  N('since-null', { since: null });
  N('since-object', { since: {} });
  N('all-fields', { query: 'q', source: 'result', kind: 'image', hideBroken: true, unused: false, forRestart: false, since: 'abc' });
  N('extra-field', { extra: 1 });
  cases(record, 'filter-null', null, null);
  cases(record, 'filter-missing', null, undefined);
  cases(record, 'filter-array', null, []);
  cases(record, 'filter-number', null, 5);
  cases(record, 'filter-string', null, 'query');
  cases(record, 'filter-true', null, true);
  cases(record, 'session-undefined', undefined, {});
  N('session-missing-uuid', {}, MISSING);
  N('session-missing-uuid-upper', {}, MISSING.toUpperCase());
  N('session-missing-uuid-query', { query: 'a' }, MISSING);
  N('for-restart-true-missing-session', { forRestart: true }, MISSING);
  N('unused-true', { unused: true }, null);
  cases(record, 'unused-true-session-undefined', undefined, { unused: true });
  N('unused-true-session-missing', { unused: true }, MISSING);
  N('unused-true-session-bad', { unused: true }, BAD);
  N('unused-true-with-query', { unused: true, query: 'a' }, null);
  N('unused-true-with-since', { unused: true, since: 'abc' }, null);
  return { reject, record };
}

// Targets for removing unused copies
function unusedCases() {
  const reject = [];
  const record = [];
  const cases = (list, label, targets) => list.push([`un-${label}`, { kind: 'remove-unused-files', targets }]);
  const R = (label, targets) => cases(reject, label, targets);
  const N = (label, targets) => cases(record, label, targets);
  const item = e => ({ sessionId: MISSING, attachmentId: MISSING_ATT, name: 'a.txt', ...e });
  const pairs = count => {
    const attachments = uuids(count, 'b');
    return uuids(count).map((sessionId, i) => ({ sessionId, attachmentId: attachments[i], name: `n${i}.txt` }));
  };

  cases(reject, 'targets-missing', undefined);
  R('targets-null', null);
  R('targets-empty', []);
  R('targets-object', {});
  R('targets-string', 'a');
  R('targets-number', 5);
  R('targets-item-as-object', item());
  R('targets-501', pairs(501));
  for (const field of ['sessionId', 'attachmentId']) {
    for (const [k, v] of [['missing', undefined], ['bad', BAD], ['empty', ''], ['number', 5], ['null', null], ['array', []], ['object', {}], ['nul', `${MISSING}\0`], ['short', MISSING.slice(0, 35)]]) R(`${field}-${k}`, [item({ [field]: v })]);
  }
  for (const [k, v] of [['missing', undefined], ['empty', ''], ['number', 5], ['null', null], ['array', []], ['object', {}], ['256', 'n'.repeat(256)]]) R(`name-${k}`, [item({ name: v })]);
  for (const [k, v] of [['null', null], ['array', []], ['string', 'a'], ['number', 5], ['empty-object', {}], ['true', true]]) R(`item-${k}`, [v]);
  R('second-item-bad', [item(), item({ attachmentId: BAD })]);
  R('second-item-null', [item(), null]);
  R('first-item-bad-second-ok', [item({ name: '' }), item({ sessionId: uuids(1)[0] })]);
  R('501-with-duplicates', [...pairs(250), ...pairs(251)]);

  N('one', [item()]);
  N('name-1', [item({ name: 'a' })]);
  N('name-255', [item({ name: 'n'.repeat(255) })]);
  N('session-upper', [item({ sessionId: MISSING.toUpperCase() })]);
  N('attachment-upper', [item({ attachmentId: MISSING_ATT.toUpperCase() })]);
  N('two-different', pairs(2));
  N('exact-duplicate', [item(), item()]);
  N('case-duplicate', [item(), item({ sessionId: MISSING.toUpperCase(), attachmentId: MISSING_ATT.toUpperCase() })]);
  N('case-duplicate-session-only', [item(), item({ sessionId: MISSING.toUpperCase() })]);
  N('duplicate-different-name', [item(), item({ name: 'b.txt' })]);
  N('500', pairs(500));
  N('500-with-duplicates', [...pairs(250), ...pairs(250)]);
  N('extra-field', [{ ...item(), extra: 1 }]);
  return { reject, record };
}

test('J1 경로·입력 모양 검사: 변경 보기·프로젝트 파일·파일함 거름·미사용 사본 지우기', async () => {
  await withSession(async session => {
    const changes = changesCases();
    const files = filesCases();
    const listed = sessionFileCases();
    const unused = unusedCases();
    const groups = [changes.reject, changes.ok, files.reject, files.ok, listed.reject, listed.record, unused.reject, unused.record];
    const labels = groups.flatMap(group => group.map(([label]) => label));
    assert.equal(new Set(labels).size, labels.length, '경우 이름이 겹쳐');
    assert.ok(labels.length >= 300);

    // Use an unmatched action as the common rejection. Invalid cases must match it and valid neighbors must differ.
    const changesCommon = await session.raw({ kind: 'changes', action: {} });
    assert.ok(changesCommon && 'error' in changesCommon, '변경 보기 공통 거절이 와야 해');
    const filesCommon = await session.raw({ kind: 'project-files', action: {} });
    assert.ok(filesCommon && 'error' in filesCommon, '프로젝트 파일 공통 거절이 와야 해');
    assert.notEqual(changesCommon.error, filesCommon.error);

    const sameAs = (common, answer) => 'error' in answer && answer.error === common.error && answer.code === common.code;
    let rejected = 0;
    for (const [label, request] of changes.reject) {
      const answer = await session.call(label, request);
      assert.ok(answer && sameAs(changesCommon, answer), `${label} 은(는) 공통 거절이어야 해`);
      rejected += 1;
    }
    for (const [label, request] of changes.ok) {
      const answer = await session.call(label, request);
      assert.ok(answer && !sameAs(changesCommon, answer), `${label} 이(가) 공통 입력 검사 거절로 보여`);
    }
    for (const [label, request] of files.reject) {
      const answer = await session.call(label, request);
      assert.ok(answer && sameAs(filesCommon, answer), `${label} 은(는) 공통 거절이어야 해`);
      rejected += 1;
    }
    for (const [label, request] of files.ok) {
      const answer = await session.call(label, request);
      assert.ok(answer && !sameAs(filesCommon, answer), `${label} 이(가) 공통 입력 검사 거절로 보여`);
    }
    // File filter and unused copy messages vary by field. Check only for errors on rejection and record other results.
    for (const [label, request] of [...listed.reject, ...unused.reject]) {
      const answer = await session.call(label, request);
      assert.ok(answer && 'error' in answer, `${label} 은(는) 거절돼야 해`);
      rejected += 1;
    }
    for (const [label, request] of [...listed.record, ...unused.record]) {
      const answer = await session.call(label, request);
      assert.ok(answer && ('error' in answer || 'value' in answer), `${label} 은(는) 응답이 있어야 해`);
    }

    await session.close();
    // Omit long requests from the baseline. Keep case names and results, summarizing large values by top-level keys.
    const steps = session.steps.map(step => {
      let value = step.response?.value;
      // Replace the variable file listing timestamp (at) because the harness does not recognize it as a timestamp.
      if (value && typeof value === 'object' && typeof value.at === 'string') {
        assert.ok(!Number.isNaN(Date.parse(value.at)), `${step.step} 의 at 이 시각이 아니야`);
        value = { ...value, at: '<시각>' };
        step = { ...step, response: { ...step.response, value } };
      }
      // The all-conversations stamp carries the search index revision, which starts from the clock.
      if (value && typeof value === 'object' && typeof value.stamp === 'string') {
        assert.match(value.stamp, /^[0-9a-f]{16}$/);
        value = { ...value, stamp: '<stamp>' };
        step = { ...step, response: { ...step.response, value } };
      }
      const response = value && typeof value === 'object' && JSON.stringify(value).length > 2000
        ? { ...step.response, value: { '<큰 값 요약>': Object.keys(value).sort() } }
        : step.response;
      return { step: step.step, response };
    });
    assert.equal(steps.length, labels.length);
    assert.equal(new Set(steps.map(step => step.step)).size, steps.length);
    assert.ok(rejected > 0);
    checkBaseline('J1-path-inputs', { steps });
  });
});
