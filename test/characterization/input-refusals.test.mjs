// Record real backend errors, i18n and code for folder browsing, workspace lookup, site scope, direct delegation targets and common kind and length checks. Pair refusals with neighboring valid cases.
// No engines, external connections or git. Use missing session and folder UUIDs and nonexistent paths under session.root or absolute paths outside the workspace root. List only empty test directories.
// Record only { step: case name, response }. For response.value objects exceeding 2000 JSON characters, keep a summary with sorted top-level keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';
const REQ = '33333333-3333-4333-8333-333333333333';
// Nonexistent absolute path outside the app workspace root.
const OUT = '/lair-o1-outside/folder';

const sites = count => Array.from({ length: count }, (_, i) => `site${i}.example.com`);
// Build a dot-separated hostname of the requested length with labels up to 63 characters.
const host = length => {
  const labels = [];
  let left = length;
  while (left > 0) {
    const size = Math.min(63, left > 64 ? 63 : left);
    labels.push('a'.repeat(size));
    left -= size + 1;
  }
  return labels.join('.');
};

// Build cases after session creation because some paths use session.root.
function buildCases(root, empty) {
  const missing = join(root, 'o1-missing');
  const cases = [];
  const add = (label, request) => cases.push([label, request]);


  // 2. Browse another folder.
  const folder = extra => ({ kind: 'list-folder', root: empty, ...extra });
  add('list-folder-empty-valid', folder({}));
  add('list-folder-missing-absolute', { kind: 'list-folder', root: missing });
  add('list-folder-outside-absolute', { kind: 'list-folder', root: OUT });
  add('list-folder-root-relative', { kind: 'list-folder', root: 'rel' });
  add('list-folder-root-number', { kind: 'list-folder', root: 5 });
  add('list-folder-root-missing', { kind: 'list-folder' });
  add('list-folder-path-same-folder', folder({ path: empty }));
  add('list-folder-path-relative', folder({ path: 'rel' }));
  add('list-folder-path-number', folder({ path: 5 }));
  add('list-folder-query-missing', folder({ query: undefined }));
  add('list-folder-query-empty', folder({ query: '' }));
  add('list-folder-query-a', folder({ query: 'a' }));
  add('list-folder-query-200', folder({ query: 'q'.repeat(200) }));
  add('list-folder-query-201', folder({ query: 'q'.repeat(201) }));
  add('list-folder-query-number', folder({ query: 5 }));
  add('list-folder-query-null', folder({ query: null }));
  add('list-folder-query-array', folder({ query: [] }));

  // 3. Find a workspace with scope { sessionId } or { projectPath }. Missing session IDs pass validation but fail during handling.
  const files = (scope, query) => ({ kind: 'list-workspace-files', scope, query });
  const scope = { sessionId: SESSION };
  add('list-workspace-files-query-200', files(scope, 'q'.repeat(200)));
  add('list-workspace-files-query-201', files(scope, 'q'.repeat(201)));
  add('list-workspace-files-query-empty', files(scope, ''));
  add('list-workspace-files-query-number', files(scope, 5));
  add('list-workspace-files-query-null', files(scope, null));
  add('list-workspace-files-query-missing', { kind: 'list-workspace-files', scope });
  add('list-workspace-files-scope-missing', { kind: 'list-workspace-files', query: 'a' });
  add('list-workspace-files-session-not-uuid', files({ sessionId: 'not-a-uuid' }, 'a'));

  // 4. Site scope.
  const web = value => ({ kind: 'set-session-web', sessionId: SESSION, web: value });
  const create = value => ({ kind: 'create-session', projectPath: missing, engine: 'codex', model: 'char-model', web: value });
  const siteCases = [
    ['example', ['example.com']],
    ['number-item', [5]],
    ['empty-item', ['']],
    ['spaces-item', ['   ']],
    ['host-253', [host(253)]],
    ['host-254', [host(254)]],
    ['scheme', ['http://a.com']],
    ['path', ['a.com/x']],
    ['space-inside', ['a b.com']],
    ['wildcard', ['*.a.com']],
    ['double-dot', ['a..b']],
    ['leading-dash', ['-a.com']],
    ['ip', ['1.2.3.4']],
    ['not-list', 'a.com'],
    ['count-10', sites(10)],
    ['count-11', sites(11)],
    ['mixed-case-duplicate', ['Example.COM', 'example.com', ' B.com ']],
  ];
  for (const [label, value] of siteCases) add(`set-session-web-${label}`, web({ sites: value }));
  for (const [label, value] of [['empty-item', ['']], ['ip', ['1.2.3.4']], ['count-11', sites(11)]]) add(`create-session-web-${label}`, create({ sites: value }));

  // 5. Direct delegation targets.
  const direct = extra => ({ kind: 'delegate-direct', sessionId: SESSION, clientRequestId: REQ, task: 'x', ...extra });
  for (const [label, target] of [
    ['null', null],
    ['array', []],
    ['string', 'codex'],
    ['empty-object', {}],
    ['unknown-key', { foo: 'x' }],
    ['engine-number', { engine: 5 }],
    ['model-201', { model: 'm'.repeat(201) }],
    ['engine-unknown', { engine: 'nope' }],
    ['engine-spaces', { engine: '  ' }],
    ['engine-codex', { engine: 'codex' }],
    ['model-effort-account', { model: 'm', effort: 'high', account: 'default' }],
  ]) add(`delegate-direct-target-${label}`, direct({ target }));
  add('delegate-direct-target-missing', direct({}));

  // 6. Common format and length refusals.
  const long = 'a'.repeat(50001);
  add('common-kind-unknown', { kind: 'no-such-kind' });
  add('common-kind-unknown-text-50001', { kind: 'no-such-kind', text: long });
  add('common-kind-missing', { text: 'a' });
  add('common-kind-number', { kind: 5 });
  add('common-send-bad-session-id', { kind: 'send', sessionId: 'not-a-uuid', requestId: REQ, text: 'a' });
  add('common-send-bad-session-id-text-50001', { kind: 'send', sessionId: 'not-a-uuid', requestId: REQ, text: long });
  add('common-queue-edit-bad-item-text-50001', { kind: 'queue-edit', sessionId: SESSION, itemId: 'bad', text: long });
  add('common-branch-create-input-text-50001', { kind: 'branch-create', sessionId: SESSION, atTurnId: TURN, branchKind: 'rewind', requestId: REQ, input: { text: long } });
  return cases;
}

test('O1 입력 거절 문구', async () => {
  await withSession(async session => {
    const empty = join(session.root, 'o1-empty');
    mkdirSync(empty);
    const cases = buildCases(session.root, empty);
    assert.equal(new Set(cases.map(([label]) => label)).size, cases.length, '경우 이름이 겹쳐');

    for (const [label, request] of cases) {
      const answer = await session.call(label, request);
      assert.ok(answer && ('error' in answer || 'value' in answer), `${label} 은(는) 응답이 있어야 해`);
    }

    await session.close();
    // Keep only case names and results in the baseline. Omit long requests and summarize large values by top-level keys.
    const steps = session.steps.map(step => {
      const value = step.response?.value;
      const response = value && typeof value === 'object' && JSON.stringify(value).length > 2000
        ? { ...step.response, value: { '<큰 값 요약>': Object.keys(value).sort() } }
        : step.response;
      return { step: step.step, response };
    });
    assert.equal(steps.length, cases.length);
    checkBaseline('O1-input-refusals', { steps });
  });
});
