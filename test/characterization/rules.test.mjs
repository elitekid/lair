// Register a workspace and project. Exercise project-rules listing, reading, writing, conflicts and rejections, then common-rules reads, saves, updates,
// engine toggles and rejections. Create a session, seed rule history, restart, test read-rule-file, write-rule-file and memory list/read/write/forget, then check persistence.
// AI instructions target enabled, signed-in engines. Fake claude and codex respond only to installation, version and login checks. They generate no exchanges and require shebang support unavailable on win32.
// No real engines, external access or login. The harness keeps all files and HOME under a temporary root.
// Alias 64-character SHA-256 versions as <version-N> in encounter order and empty files as <empty-version>. Use <time> and <N chars> for timestamps and long text.
// Exclude the instruction symlink pointing outside the project from the baseline because win32 may prevent creation.
// Assert it separately when creation succeeds outside win32, then remove it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TURN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TIME_KEY = /(At|_at|Time)$/;
const EMPTY_VERSION = createHash('sha256').update('').digest('hex');
const OUTSIDE_LINK_LOCK = '프로젝트 폴더 밖 파일을 가리키는 링크라 읽기만 해.';
const BLOCK_START = '<!-- lair:rules:start v1 hash=000000000000 -->';
const BLOCK_END = '<!-- lair:rules:end -->';

const versionNames = new Map([[EMPTY_VERSION, '<empty-version>']]);
const maskText = (text) => text.replace(/[a-f\d]{64}/g, hash => {
  if (!versionNames.has(hash)) versionNames.set(hash, `<version-${versionNames.size}>`);
  return versionNames.get(hash);
});
// Mask timestamps, version hashes and long text in the baseline.
const mask = (value) => {
  if (Array.isArray(value)) return value.map(mask);
  if (typeof value === 'string') return value.length > 300 ? `<${value.length} chars>` : maskText(value);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEY.test(key) && item !== undefined && item !== null ? '<time>' : mask(item)]));
  }
  return value;
};

const CLAUDE_STUB = `#!/usr/bin/env node
if (process.argv[2] === '--version') console.log('2.1.300 (Claude Code)');
else process.stdin.once('data', () => console.log(JSON.stringify({ type: 'control_response',
  response: { request_id: 'lair-inspect', subtype: 'success', response: { account: { apiProvider: 'bedrock' }, models: [] } } })));
`;
const CODEX_STUB = `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('codex-cli 0.200.0'); process.exit(0); }
const answers = { initialize: {}, 'account/read': { account: null, requiresOpenaiAuth: false }, 'account/rateLimits/read': {}, 'model/list': { data: [] } };
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify(answers[method] ? { id, result: answers[method] } : { id, error: { code: -32601, message: 'no' } }));
});
`;

/** Install fakes at the harness engine paths (<root>/no-engine/<engine>) before starting the backend. */
function installStubs(root) {
  const folder = join(root, 'no-engine');
  mkdirSync(folder, { recursive: true });
  for (const [name, text] of [['claude', CLAUDE_STUB], ['codex', CODEX_STUB]]) {
    writeFileSync(join(folder, name), text);
    chmodSync(join(folder, name), 0o755);
  }
}

/** Startup checks are asynchronous. Wait for both engines without recording the checks. */
async function enginesReady(session) {
  const deadline = Date.now() + 20_000;
  let states;
  do {
    const { value } = await session.raw({ kind: 'snapshot' });
    states = [value?.engines?.claude?.state, value?.engines?.codex?.state];
    if (states.every(state => state === 'ready')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`가짜 엔진이 준비되지 않았어: ${states}`);
}

test('U1 규칙·기억 요청', { skip: process.platform === 'win32' && '가짜 엔진이 셔뱅 스크립트라 win32 에서는 돌지 않는다' }, async () => {
  const sandbox = await makeSandbox();
  installStubs(sandbox.root);
  try { await scenario(sandbox); }
  finally { await sandbox.remove(); }
});

async function scenario(sandbox) {
  await withSession(async session => {
    await enginesReady(session);
    const show = (value, label) => session.normalizer.normalize(mask(value), label);
    // Track the last revision read per common rule scope for expectedRevision on saves and restores.
    const revisions = {};
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      session.steps.push({ step: label, request: show(request, `${label}.request`), response: show(response, label) });
      if (request.kind === 'common-rules' && response.value?.scopes) {
        for (const [scope, view] of Object.entries(response.value.scopes)) revisions[scope] = view.revision;
      }
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    // Record file contents with filename labels only, omitting paths.
    const disk = (label, path) => {
      const exists = existsSync(path);
      session.steps.push({ step: label, disk: { exists, text: exists ? show(readFileSync(path, 'utf8'), label) : null } });
    };
    const rules = (action, extra = {}) => ({ kind: 'project-rules', action, ...extra });
    const home = join(session.root, 'home');

    // 1. Register a project under the app workspace.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    const added = must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const project = added.projects.find(item => item.path === projectPath);
    assert.ok(project, '프로젝트가 스냅숏에 있어야 해');
    const projectId = project.id;

    // 2. project-rules
    const listEmpty = must(await call('pr-list-empty', rules({ kind: 'list', projectId })), 'pr-list-empty');
    assert.deepStrictEqual(listEmpty.files.map(item => item.name), ['CLAUDE.md', 'AGENTS.md']);
    const missingClaude = must(await call('pr-read-claude-missing', rules({ kind: 'read', projectId, name: 'CLAUDE.md' })), 'pr-read-claude-missing');
    assert.equal(missingClaude.view.version, EMPTY_VERSION);
    await call('pr-read-agents-missing', rules({ kind: 'read', projectId, name: 'AGENTS.md' }));
    await call('pr-read-local-missing', rules({ kind: 'read', projectId, name: 'CLAUDE.local.md' }));
    await call('pr-read-nested-missing', rules({ kind: 'read', projectId, name: '.claude/CLAUDE.md' }));
    await call('pr-write-local-missing', rules({ kind: 'write', projectId, name: 'CLAUDE.local.md', version: EMPTY_VERSION, text: '로컬 규칙\n' }));
    must(await call('pr-write-claude-create', rules({ kind: 'write', projectId, name: 'CLAUDE.md', version: EMPTY_VERSION, text: '# 프로젝트 규칙\n처음 글\n' })), 'pr-write-claude-create');
    disk('disk-proj-claude-created', join(projectPath, 'CLAUDE.md'));
    const readClaude = must(await call('pr-read-claude', rules({ kind: 'read', projectId, name: 'CLAUDE.md' })), 'pr-read-claude');
    must(await call('pr-write-claude-stale', rules({ kind: 'write', projectId, name: 'CLAUDE.md', version: EMPTY_VERSION, text: '옛 판으로 고친 글\n' })), 'pr-write-claude-stale');
    disk('disk-proj-claude-after-stale', join(projectPath, 'CLAUDE.md'));
    must(await call('pr-write-claude-save', rules({ kind: 'write', projectId, name: 'CLAUDE.md', version: readClaude.view.version, text: '# 프로젝트 규칙\n고친 글\n' })), 'pr-write-claude-save');
    disk('disk-proj-claude-saved', join(projectPath, 'CLAUDE.md'));
    must(await call('pr-read-claude-after-save', rules({ kind: 'read', projectId, name: 'CLAUDE.md' })), 'pr-read-claude-after-save');
    must(await call('pr-write-agents-create', rules({ kind: 'write', projectId, name: 'AGENTS.md', version: EMPTY_VERSION, text: '# 에이전트 규칙\n' })), 'pr-write-agents-create');
    must(await call('pr-read-agents', rules({ kind: 'read', projectId, name: 'AGENTS.md' })), 'pr-read-agents');
    // Saving a missing file with a nonempty version returns a conflict.
    const staleVersion = readClaude.view.version;
    await call('pr-write-agents-override-stale', rules({ kind: 'write', projectId, name: 'AGENTS.override.md', version: staleVersion, text: 'x\n' }));
    await call('pr-write-agents-override-missing', rules({ kind: 'write', projectId, name: 'AGENTS.override.md', version: EMPTY_VERSION, text: 'x\n' }));
    await call('pr-write-nested-no-folder', rules({ kind: 'write', projectId, name: '.claude/CLAUDE.md', version: EMPTY_VERSION, text: 'x\n' }));
    must(await call('pr-list-after', rules({ kind: 'list', projectId })), 'pr-list-after');

    // Common rules attach to requests without editing engine files, so marker text is valid user content. Check invalid names, IDs and shapes.
    const currentClaude = must(await session.raw(rules({ kind: 'read', projectId, name: 'CLAUDE.md' })), 'current-claude').view;
    must(await call('pr-write-block-marker', rules({ kind: 'write', projectId, name: 'CLAUDE.md', version: currentClaude.version, text: `${BLOCK_START}\n끼워 넣은 글\n${BLOCK_END}\n` })), 'pr-write-block-marker');
    const refused = [
      ['pr-bad-name', rules({ kind: 'read', projectId, name: 'README.md' })],
      ['pr-name-traversal', rules({ kind: 'read', projectId, name: '../CLAUDE.md' })],
      ['pr-name-missing', rules({ kind: 'read', projectId })],
      ['pr-bad-project-id', rules({ kind: 'list', projectId: 'not-a-uuid' })],
      ['pr-project-id-missing', rules({ kind: 'list' })],
      ['pr-unknown-project', rules({ kind: 'list', projectId: MISSING })],
      ['pr-unknown-project-read', rules({ kind: 'read', projectId: MISSING, name: 'CLAUDE.md' })],
      ['pr-bad-kind', rules({ kind: 'delete', projectId, name: 'CLAUDE.md' })],
      ['pr-write-bad-version', rules({ kind: 'write', projectId, name: 'CLAUDE.md', version: 'abc', text: 'x' })],
      ['pr-write-text-not-string', rules({ kind: 'write', projectId, name: 'CLAUDE.md', version: currentClaude.version, text: 1 })],
      ['pr-write-too-long', rules({ kind: 'write', projectId, name: 'CLAUDE.md', version: currentClaude.version, text: 'x'.repeat(2 * 1024 * 1024 + 1) })],
      ['pr-action-not-object', rules('list')],
      ['pr-action-missing', { kind: 'project-rules' }],
    ];
    for (const [label, request] of refused) rejected(await call(label, request), label);


    // Outside the baseline, link CLAUDE.local.md to a file outside the project.
    if (process.platform !== 'win32') {
      const outside = join(session.root, 'outside-rules.md');
      writeFileSync(outside, '프로젝트 밖 글\n');
      const linkPath = join(projectPath, 'CLAUDE.local.md');
      let made = false;
      try { symlinkSync(outside, linkPath); made = true; } catch { /* Skip this step if symlink creation fails. */ }
      if (made) {
        try {
          const listed = must(await session.raw(rules({ kind: 'list', projectId })), 'link-list');
          const item = listed.files.find(file => file.name === 'CLAUDE.local.md');
          assert.ok(item, '링크 지시 파일이 목록에 있어야 해');
          assert.equal(item.link, realpathSync(outside));
          const view = must(await session.raw(rules({ kind: 'read', projectId, name: 'CLAUDE.local.md' })), 'link-read').view;
          assert.equal(view.editable, false);
          assert.equal(view.lock, OUTSIDE_LINK_LOCK);
          const write = await session.raw(rules({ kind: 'write', projectId, name: 'CLAUDE.local.md', version: view.version, text: '바꾼 글\n' }));
          assert.equal(write.error, OUTSIDE_LINK_LOCK);
          assert.equal(readFileSync(outside, 'utf8'), '프로젝트 밖 글\n');
        } finally { unlinkSync(linkPath); }
      }
    }

    // 3. common-rules
    const readCommon = { kind: 'common-rules', action: { kind: 'read' } };
    must(await call('cr-read-initial', readCommon), 'cr-read-initial');
    mkdirSync(join(home, '.claude'), { recursive: true });
    must(await call('cr-read-with-claude-dir', readCommon), 'cr-read-with-claude-dir');
    // save and resolve require a revision. Default to the last one read for this scope.
    const common = (action) => ({ kind: 'common-rules', action: action && typeof action === 'object' && (action.kind === 'save' || action.kind === 'resolve')
      && !('expectedRevision' in action) ? { ...action, expectedRevision: revisions[action.scope] ?? 0 } : action });
    // Common rules are stored as blocks attached to requests. No engine file writes, write permissions or external edit resolution are involved.
    const untouched = (label) => {
      for (const name of ['CLAUDE.md', 'AGENTS.md']) assert.equal(existsSync(join(work, name)), false, `${label}: ${name} 을 만들지 않아야 해`);
    };
    const save = (scope, text, engines, extra = {}) => common({ kind: 'save', scope, text, engines, ...extra });
    const saveBlocks = (scope, blocks, extra = {}) => common({ kind: 'save', scope, blocks, ...extra });
    const first = '공통 규칙 하나\n둘째 줄';
    must(await call('cr-save-first', save('workspace', first, ['claude', 'codex'])), 'cr-save-first');
    untouched('cr-save-first');
    must(await call('cr-save-same', save('workspace', first, ['claude', 'codex'])), 'cr-save-same');
    must(await call('cr-save-update', save('workspace', '공통 규칙 둘', ['claude', 'codex'])), 'cr-save-update');
    must(await call('cr-read-update', readCommon), 'cr-read-update');
    must(await call('cr-save-blocks', saveBlocks('workspace', [
      { text: '첫 블록', engines: ['claude'] },
      { title: '끈 블록', text: '둘째 블록', engines: ['codex'], enabled: false },
      { text: '끈 claude 블록', engines: ['claude'], enabled: false },
    ])), 'cr-save-blocks');
    must(await call('cr-read-blocks', readCommon), 'cr-read-blocks');
    // Attach saved blocks to matching engine requests, excluding disabled blocks, other engines and blocks without targets.
    const attached = async () => (await session.raw({ kind: 'common-rules', action: { kind: 'read', engine: 'claude', newChat: { projectPath: work } } })).value.preview.ruleText;
    const claudeText = await attached();
    assert.ok(claudeText.includes('첫 블록') && !claudeText.includes('둘째 블록') && !claudeText.includes('끈 claude 블록'), `요청에 붙는 글을 확인해 줘: ${claudeText}`);
    // Legacy single-text saves update only the first block.
    const kept = must(await call('cr-save-text-over-blocks', save('workspace', '첫 블록 고침', ['claude'])), 'cr-save-text-over-blocks').scopes.workspace.blocks;
    assert.deepStrictEqual(kept.map(block => block.text), ['첫 블록 고침', '둘째 블록', '끈 claude 블록']);
    must(await call('cr-save-blocks-empty', saveBlocks('workspace', [])), 'cr-save-blocks-empty');
    must(await call('cr-save-engines-off', save('workspace', '대상 없는 글', [])), 'cr-save-engines-off');
    assert.ok(!(await attached()).includes('대상 없는 글'), '대상 없는 블록은 요청에 붙지 않아야 해');
    const last = '공통 규칙 마지막';
    must(await call('cr-save-claude-only', save('workspace', last, ['claude'])), 'cr-save-claude-only');
    must(await call('cr-read-final', readCommon), 'cr-read-final');
    untouched('cr-read-final');

    const crRefused = [
      ['cr-save-too-long', save('workspace', 'x'.repeat(32 * 1024 + 1), ['claude'])],
      ['cr-save-end-marker', save('workspace', `앞\n${BLOCK_END}\n뒤`, ['claude'])],
      ['cr-save-start-marker', save('workspace', `앞\n${BLOCK_START}\n뒤`, ['claude'])],
      ['cr-save-unknown-engine', save('workspace', 'x', ['nope'])],
      ['cr-save-engines-not-array', save('workspace', 'x', 'claude')],
      ['cr-save-text-not-string', save('workspace', 1, ['claude'])],
      ['cr-save-bad-scope', save('project', 'x', ['claude'])],
      ['cr-save-scope-missing', common({ kind: 'save', text: 'x', engines: ['claude'] })],
      ['cr-save-blocks-and-text', saveBlocks('workspace', [], { text: 'x' })],
      ['cr-resolve-removed', common({ kind: 'resolve', scope: 'workspace', path: join(work, 'CLAUDE.md'), mode: 'restore' })],
      ['cr-bad-kind', common({ kind: 'delete', scope: 'workspace' })],
      ['cr-action-not-object', common('read-all')],
    ];
    for (const [label, request] of crRefused) rejected(await call(label, request), label);
    // Accept exactly 32 KiB of text.
    must(await call('cr-save-limit-exact', save('workspace', 'y'.repeat(32 * 1024), [])), 'cr-save-limit-exact');
    must(await call('cr-save-back-to-last', save('workspace', last, ['claude'])), 'cr-save-back-to-last');

    // 3-1. Reject stale revisions without changing text or revision, reject missing revisions and flag the later of two saves from the same revision.
    const errorOf = (response) => String(response.error ?? '');
    const current = must(await call('cr-rev-read', readCommon), 'cr-rev-read').scopes.workspace;
    assert.ok(current.revision >= 2, '앞 단계에서 저장을 여러 번 해서 판이 올라 있어야 해');
    for (const [label, request] of [
      ['cr-rev-save-stale', save('workspace', '옛 화면에서 고친 글', ['claude'], { expectedRevision: current.revision - 1 })],
      ['cr-rev-blocks-stale', saveBlocks('workspace', [], { expectedRevision: current.revision + 1 })],
    ]) {
      const stale = await call(label, request);
      assert.ok(stale.code === 'rules-conflict' && stale.i18n?.args?.revision === current.revision, `${label}: 옛 판은 충돌로 거절돼야 해: ${errorOf(stale)}`);
    }
    const after = must(await call('cr-rev-read-after-conflict', readCommon), 'cr-rev-read-after-conflict').scopes.workspace;
    assert.equal(after.text, current.text, '거절된 저장은 글을 바꾸지 않아야 해');
    assert.equal(after.revision, current.revision, '거절된 저장은 판을 올리지 않아야 해');
    for (const [label, action] of [
      ['cr-rev-save-missing', { kind: 'save', scope: 'workspace', text: 'x', engines: ['claude'] }],
      ['cr-rev-save-negative', { kind: 'save', scope: 'workspace', text: 'x', engines: ['claude'], expectedRevision: -1 }],
      ['cr-rev-save-fraction', { kind: 'save', scope: 'workspace', text: 'x', engines: ['claude'], expectedRevision: 1.5 }],
      ['cr-rev-save-string', { kind: 'save', scope: 'workspace', text: 'x', engines: ['claude'], expectedRevision: '3' }],
      ['cr-rev-blocks-missing', { kind: 'save', scope: 'workspace', blocks: [] }],
    ]) {
      const refusal = await call(label, { kind: 'common-rules', action });
      assert.ok(refusal.code === 'rules-revision-required', `${label}: 판이 없거나 틀리면 거절돼야 해: ${errorOf(refusal)}`);
    }
    const userBase = must(await call('cr-rev-user-read', readCommon), 'cr-rev-user-read').scopes.user.revision;
    const moved = must(await call('cr-rev-user-save-other-window', save('user', '다른 화면이 고친 글', ['claude'], { expectedRevision: userBase })), 'cr-rev-user-save-other-window').scopes.user.revision;
    assert.notEqual(moved, userBase, '저장은 판을 바꿔야 해');
    const interleaved = await call('cr-rev-user-save-late', save('user', '사용자 범위 글', ['claude'], { expectedRevision: userBase }));
    assert.ok(interleaved.code === 'rules-conflict' && interleaved.i18n?.args?.revision === moved, `끼어든 저장 뒤 늦은 저장은 충돌이어야 해: ${errorOf(interleaved)}`);
    const userAfter = must(await call('cr-rev-user-read-after', readCommon), 'cr-rev-user-read-after').scopes.user;
    assert.equal(userAfter.text, '다른 화면이 고친 글', '충돌한 요청은 끼어든 저장을 덮지 않아야 해');
    assert.equal(userAfter.revision, moved);
    must(await call('cr-rev-user-clean', save('user', '', [])), 'cr-rev-user-clean');

    // 4a. Create one session without running an engine to test missing session and request history.
    const created = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session');
    const sessionId = created.session?.id;
    assert.equal(typeof sessionId, 'string');
    const userRules = join(session.root, 'user-rules', 'CLAUDE.md');
    const elsewhere = join(session.root, 'elsewhere', 'CLAUDE.md');
    const memoryDir = join(session.root, 'memory');
    const projectClaude = join(projectPath, 'CLAUDE.md');
    const missingRule = join(projectPath, 'gone.md');
    const unreported = join(session.root, 'unreported.md');
    const readRule = (label, sid, tid, path) => call(label, { kind: 'read-rule-file', sessionId: sid, turnId: tid, path });
    const writeRule = (label, sid, tid, path, version, text) => call(label, { kind: 'write-rule-file', sessionId: sid, turnId: tid, path, version, text });
    const mem = (label, action) => call(label, { kind: 'memory', action });
    const noRecord = [
      await readRule('rf-read-no-turn', sessionId, TURN_ID, projectClaude),
      await readRule('rf-read-no-session', MISSING, TURN_ID, projectClaude),
      await readRule('rf-read-bad-session-id', 'nope', TURN_ID, projectClaude),
      await readRule('rf-read-relative-path', sessionId, TURN_ID, 'CLAUDE.md'),
      await readRule('rf-read-path-not-string', sessionId, TURN_ID, 7),
      await writeRule('rf-write-no-turn', sessionId, TURN_ID, projectClaude, EMPTY_VERSION, 'x'),
      await writeRule('rf-write-bad-version-no-turn', sessionId, TURN_ID, projectClaude, 'abc', 'x'),
      await mem('mem-list-no-turn', { kind: 'list', sessionId, turnId: TURN_ID }),
      await mem('mem-list-no-session', { kind: 'list', sessionId: MISSING, turnId: TURN_ID }),
      await mem('mem-list-bad-ids', { kind: 'list', sessionId: 'nope', turnId: 'nope' }),
      await mem('mem-read-bad-name', { kind: 'read', sessionId, turnId: TURN_ID, name: 'note.txt' }),
      await mem('mem-read-name-traversal', { kind: 'read', sessionId, turnId: TURN_ID, name: '../note.md' }),
      await mem('mem-read-hidden-name', { kind: 'read', sessionId, turnId: TURN_ID, name: '.hidden.md' }),
      await mem('mem-write-bad-version', { kind: 'write', sessionId, turnId: TURN_ID, name: 'note.md', version: 'abc', text: 'x' }),
      await mem('mem-write-text-missing', { kind: 'write', sessionId, turnId: TURN_ID, name: 'note.md', version: EMPTY_VERSION }),
      await mem('mem-bad-kind', { kind: 'delete', sessionId, turnId: TURN_ID, name: 'note.md' }),
      await mem('mem-action-not-object', 'list'),
    ];
    for (const response of noRecord) assert.notEqual(response.error, undefined);

    // 4b. Seed engine rule history in a request row and restart. In store.ts, readResult requires app to retain rules and valid shapes for files and memoryDir.
    mkdirSync(join(session.root, 'user-rules'));
    mkdirSync(join(session.root, 'elsewhere'));
    mkdirSync(join(memoryDir, 'sub'), { recursive: true });
    writeFileSync(userRules, '사용자 규칙\n');
    writeFileSync(elsewhere, '작업 폴더 밖 규칙\n');
    writeFileSync(join(memoryDir, 'MEMORY.md'), '# 기억 색인\n- [노트](note.md) — 노트 설명\n- [다른](other.md) — 다른 설명\n');
    writeFileSync(join(memoryDir, 'note.md'), '---\ntype: user\ndescription: 노트 설명\n---\n노트 본문\n');
    writeFileSync(join(memoryDir, 'other.md'), '다른 기억 본문\n');
    writeFileSync(join(memoryDir, 'readme.txt'), '이름이 .md 가 아님\n');
    writeFileSync(join(memoryDir, '.hidden.md'), '숨은 이름\n');
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const turn = {
        id: TURN_ID, prompt: '규칙 시험 요청', status: 'completed', reply: '', progress: '', usage: null, attachments: [],
        createdAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z',
        rules: {
          app: { version: '0123456789ab', chars: 10 },
          files: [{ path: projectClaude, kind: 'project' }, { path: userRules, kind: 'user' }, { path: elsewhere, kind: 'project' }, { path: missingRule, kind: 'project' }],
          memoryDir,
        },
      };
      db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(sessionId, 0, TURN_ID, JSON.stringify(turn));
    } finally { db.close(); }
    await session.start();
    await enginesReady(session);

    // read-rule-file
    const projectView = must(await readRule('rf-read-project', sessionId, TURN_ID, projectClaude), 'rf-read-project');
    assert.equal(projectView.editable, true);
    must(await readRule('rf-read-user', sessionId, TURN_ID, userRules), 'rf-read-user');
    must(await readRule('rf-read-outside', sessionId, TURN_ID, elsewhere), 'rf-read-outside');
    await readRule('rf-read-missing-file', sessionId, TURN_ID, missingRule);
    await readRule('rf-read-unreported', sessionId, TURN_ID, unreported);
    await readRule('rf-read-other-turn', sessionId, MISSING, projectClaude);
    await readRule('rf-read-relative-path-2', sessionId, TURN_ID, 'CLAUDE.md');
    // write-rule-file
    const conflict = must(await writeRule('rf-write-project-stale', sessionId, TURN_ID, projectClaude, EMPTY_VERSION, '옛 판으로 쓴 글\n'), 'rf-write-project-stale');
    assert.equal(conflict.kind, 'conflict');
    disk('disk-rf-project-after-stale', projectClaude);
    await writeRule('rf-write-project-block', sessionId, TURN_ID, projectClaude, projectView.version, `${BLOCK_START}\n끼워 넣은 글\n${BLOCK_END}\n`);
    const saved = must(await writeRule('rf-write-project-save', sessionId, TURN_ID, projectClaude, projectView.version, '# 프로젝트 규칙\n요청 기록으로 고친 글\n'), 'rf-write-project-save');
    assert.equal(saved.kind, 'saved');
    disk('disk-rf-project-saved', projectClaude);
    const userView = must(await session.raw({ kind: 'read-rule-file', sessionId, turnId: TURN_ID, path: userRules }), 'user-view');
    const outsideView = must(await session.raw({ kind: 'read-rule-file', sessionId, turnId: TURN_ID, path: elsewhere }), 'outside-view');
    await writeRule('rf-write-user', sessionId, TURN_ID, userRules, userView.version, '바꾼 사용자 규칙\n');
    await writeRule('rf-write-outside', sessionId, TURN_ID, elsewhere, outsideView.version, '바꾼 밖 규칙\n');
    await writeRule('rf-write-missing-file', sessionId, TURN_ID, missingRule, EMPTY_VERSION, 'x');
    await writeRule('rf-write-unreported', sessionId, TURN_ID, unreported, EMPTY_VERSION, 'x');
    await writeRule('rf-write-bad-version', sessionId, TURN_ID, projectClaude, 'abc', 'x');
    await writeRule('rf-write-text-not-string', sessionId, TURN_ID, projectClaude, projectView.version, 1);
    disk('disk-rf-user-unchanged', userRules);
    disk('disk-rf-outside-unchanged', elsewhere);

    // memory
    const listed = must(await mem('mem-list', { kind: 'list', sessionId, turnId: TURN_ID }), 'mem-list');
    assert.deepStrictEqual(listed.folder.files.map(item => item.name), ['MEMORY.md', 'note.md', 'other.md']);
    const note = must(await mem('mem-read-note', { kind: 'read', sessionId, turnId: TURN_ID, name: 'note.md' }), 'mem-read-note');
    must(await mem('mem-read-index', { kind: 'read', sessionId, turnId: TURN_ID, name: 'MEMORY.md' }), 'mem-read-index');
    await mem('mem-read-missing', { kind: 'read', sessionId, turnId: TURN_ID, name: 'nope.md' });
    await mem('mem-read-subfolder-name', { kind: 'read', sessionId, turnId: TURN_ID, name: 'sub' });
    const memConflict = must(await mem('mem-write-stale', { kind: 'write', sessionId, turnId: TURN_ID, name: 'note.md', version: EMPTY_VERSION, text: '옛 판으로 쓴 기억\n' }), 'mem-write-stale');
    assert.equal(memConflict.save.kind, 'conflict');
    const memSaved = must(await mem('mem-write-save', { kind: 'write', sessionId, turnId: TURN_ID, name: 'note.md', version: note.view.version,
      text: '---\ntype: user\ndescription: 고친 설명\n---\n고친 본문\n' }), 'mem-write-save');
    assert.equal(memSaved.save.kind, 'saved');
    disk('disk-mem-note-saved', join(memoryDir, 'note.md'));
    must(await mem('mem-list-after-write', { kind: 'list', sessionId, turnId: TURN_ID }), 'mem-list-after-write');
    await mem('mem-forget-index', { kind: 'forget', sessionId, turnId: TURN_ID, name: 'MEMORY.md', version: EMPTY_VERSION });
    const forgotStale = must(await mem('mem-forget-other-stale', { kind: 'forget', sessionId, turnId: TURN_ID, name: 'other.md', version: EMPTY_VERSION }), 'mem-forget-other-stale');
    assert.notEqual(forgotStale.conflict, undefined);
    disk('disk-mem-index-after-stale-forget', join(memoryDir, 'MEMORY.md'));
    const noteAfter = must(await session.raw({ kind: 'memory', action: { kind: 'read', sessionId, turnId: TURN_ID, name: 'note.md' } }), 'note-after').view;
    const forgot = must(await mem('mem-forget-note', { kind: 'forget', sessionId, turnId: TURN_ID, name: 'note.md', version: noteAfter.version }), 'mem-forget-note');
    assert.equal(forgot.forgot.indexLines, 1);
    disk('disk-mem-note-forgotten', join(memoryDir, 'note.md'));
    disk('disk-mem-index-after-forget', join(memoryDir, 'MEMORY.md'));
    must(await mem('mem-list-after-forget', { kind: 'list', sessionId, turnId: TURN_ID }), 'mem-list-after-forget');
    await mem('mem-forget-again', { kind: 'forget', sessionId, turnId: TURN_ID, name: 'note.md', version: noteAfter.version });

    // 5. Restart with the same data directory and check common rule text, engines and targets.
    const beforeRestart = must(await session.raw(readCommon), 'common-before-restart');
    const savedRevisions = { user: beforeRestart.scopes.user.revision, workspace: beforeRestart.scopes.workspace.revision };
    assert.deepStrictEqual(savedRevisions, { user: revisions.user, workspace: revisions.workspace }, '재기동 전 판은 마지막으로 읽은 판과 같아야 해');
    await session.close();
    const tablesBefore = session.rawDump(['app_settings', 'turns']);
    await session.start();
    await enginesReady(session);
    const afterRestart = must(await call('cr-read-after-restart', readCommon), 'cr-read-after-restart');
    assert.deepStrictEqual(afterRestart, beforeRestart);
    // Revisions survive restarts so older clients retain their revision instead of restarting at zero.
    assert.deepStrictEqual({ user: afterRestart.scopes.user.revision, workspace: afterRestart.scopes.workspace.revision }, savedRevisions);
    must(await mem('mem-list-after-restart', { kind: 'list', sessionId, turnId: TURN_ID }), 'mem-list-after-restart');
    await session.close();
    const tablesAfter = session.rawDump(['app_settings', 'turns']);

    const settingsView = (dump) => (dump.app_settings ?? []).map(row => {
      const record = JSON.parse(row.record);
      return { commonRules: record.commonRules ?? null, ruleTargets: record.ruleTargets ?? null };
    });
    const turnsView = (dump) => (dump.turns ?? []).map(row => ({ position: row.position, rules: JSON.parse(row.record).rules ?? null }));
    const tables = {
      beforeRestart: { settings: settingsView(tablesBefore), turns: turnsView(tablesBefore) },
      afterRestart: { settings: settingsView(tablesAfter), turns: turnsView(tablesAfter) },
    };
    assert.deepStrictEqual(tables.afterRestart, tables.beforeRestart);
    checkBaseline('U1-rules', { steps: session.steps, tables: show(tables, 'tables') });
  }, { sandbox });
}
