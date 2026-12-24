// Register a workspace and project. Check empty and invalid list, list-log and read-revisions requests, then global and project add, sensitive content confirmation, limits and malformed inputs.
// Cover edit, move and delete (success, stale version, refusals), engine choice, turning an item off and naming it, and persistence.
// Older clients get an empty suggestion list, their other suggestion actions are refused, and suggestions left in old records are not saved at startup.
// Most refusals return { ok:false, code } in value instead of the response error field. Assertions distinguish exceptions from returned refusals
// without annotating step names. Check code for returned refusals and use isRefusal when either form is possible.
// Fake engines answer only the installation and login checks. No engine runs, external connections or real logins. All files stay under the temporary root. Sensitive test values are synthetic.
//
// Implementation constraints
// - Seed old suggestion records directly in the turns table because no current request creates them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, withSession } from './harness/scenario.mjs';
import { enginesReady, installStubs } from './harness/stub-engines.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const T1 = '11111111-1111-4111-8111-111111111111';
// Mask log timestamps in at before normalization because the harness key rules miss them.
const TIME_KEY = /(At|_at|Time)$|^at$/;
const FAKE_KEY = 'sk-FAKEFAKEFAKEFAKE0000';
const FAKE_TOKEN = 'ghp_FAKEFAKEFAKEFAKEFAKE';

// Omit only now from successful list comparisons because backend read times vary.
const withoutNow = ({ now, ...value }) => value;

const mask = (value) => {
  if (Array.isArray(value)) return value.map(mask);
  if (typeof value === 'string') return value.length > 300 ? `<${value.length} chars>` : value;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEY.test(key) && item !== undefined && item !== null ? '<time>' : mask(item)]));
  }
  return value;
};

test('Q1 공통 기억 요청', { skip: process.platform === 'win32' && '가짜 엔진이 셔뱅 스크립트라 win32 에서는 돌지 않는다' }, async () => {
  const sandbox = await makeSandbox();
  installStubs(sandbox.root);
  try { await scenario(sandbox); }
  finally { await sandbox.remove(); }
});

async function scenario(sandbox) {
  await withSession(async session => {
    await enginesReady(session);
    const show = (value, label) => session.normalizer.normalize(mask(value), label);
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      session.steps.push({ step: label, request: show(request, `${label}.request`), response: show(response.value?.now === undefined ? response : { ...response, value: withoutNow(response.value) }, label) });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    // Expect value to contain { ok, ... } with no response error field.
    const cm = async (label, action) => must(await call(label, { kind: 'common-memory', action }), label);
    const okOf = (value, label) => { assert.equal(value.ok, true, `${label}: ${JSON.stringify(value)}`); return value; };
    const codeOf = (value, expected, label) => {
      assert.equal(value.ok, false, `${label}: 거절돼야 해 ${JSON.stringify(value)}`);
      assert.equal(value.code, expected, `${label}: ${JSON.stringify(value)}`);
      return value;
    };
    // Accept either an exception or { ok:false } as a refusal.
    const isRefusal = (response) => response.error !== undefined || response.value?.ok === false;
    const stamp = async (label) => {
      const snapshot = must(await session.raw({ kind: 'snapshot' }), label);
      const value = snapshot.commonMemoryStamp ?? null;
      session.steps.push({ step: label, commonMemoryStamp: value });
      return value;
    };

    // 1. Setup.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    const added = must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const project = added.projects.find(item => item.path === projectPath);
    assert.ok(project, '프로젝트가 스냅숏에 있어야 해');
    const projectId = project.id;
    await stamp('stamp-initial');

    // 2. Empty reads and malformed requests.
    const empty = okOf(await cm('list-empty', { kind: 'list' }), 'list-empty');
    assert.deepStrictEqual(empty.memories, []);
    assert.deepStrictEqual(empty.limits, { item: 32768, scope: 40000 });
    okOf(await cm('list-session-unknown', { kind: 'list', sessionId: MISSING }), 'list-session-unknown');
    codeOf(await cm('list-session-bad-shape', { kind: 'list', sessionId: 'nope' }), 'invalid', 'list-session-bad-shape');
    codeOf(await cm('list-session-not-string', { kind: 'list', sessionId: 7 }), 'invalid', 'list-session-not-string');
    const logEmpty = okOf(await cm('log-default', { kind: 'list-log' }), 'log-default');
    assert.deepStrictEqual(logEmpty.entries, []);
    codeOf(await cm('log-limit-0', { kind: 'list-log', limit: 0 }), 'invalid', 'log-limit-0');
    codeOf(await cm('log-limit-5001', { kind: 'list-log', limit: 5001 }), 'invalid', 'log-limit-5001');
    codeOf(await cm('log-limit-fraction', { kind: 'list-log', limit: 1.5 }), 'invalid', 'log-limit-fraction');
    codeOf(await cm('log-limit-string', { kind: 'list-log', limit: '5' }), 'invalid', 'log-limit-string');
    okOf(await cm('log-limit-1', { kind: 'list-log', limit: 1 }), 'log-limit-1');
    okOf(await cm('log-limit-5000', { kind: 'list-log', limit: 5000 }), 'log-limit-5000');
    codeOf(await cm('rev-items-missing', { kind: 'read-revisions' }), 'invalid', 'rev-items-missing');
    codeOf(await cm('rev-items-not-array', { kind: 'read-revisions', items: 'x' }), 'invalid', 'rev-items-not-array');
    codeOf(await cm('rev-item-bad-id', { kind: 'read-revisions', items: [{ id: 'nope', rev: 1 }] }), 'invalid', 'rev-item-bad-id');
    codeOf(await cm('rev-item-rev-0', { kind: 'read-revisions', items: [{ id: MISSING, rev: 0 }] }), 'invalid', 'rev-item-rev-0');
    codeOf(await cm('rev-item-rev-fraction', { kind: 'read-revisions', items: [{ id: MISSING, rev: 1.5 }] }), 'invalid', 'rev-item-rev-fraction');
    codeOf(await cm('rev-item-null', { kind: 'read-revisions', items: [null] }), 'invalid', 'rev-item-null');
    codeOf(await cm('rev-items-over-500', { kind: 'read-revisions', items: Array.from({ length: 501 }, () => ({ id: MISSING, rev: 1 })) }), 'invalid', 'rev-items-over-500');
    const revEmpty = okOf(await cm('rev-empty', { kind: 'read-revisions', items: [] }), 'rev-empty');
    assert.deepStrictEqual(revEmpty.items, []);
    okOf(await cm('rev-unknown-id', { kind: 'read-revisions', items: [{ id: MISSING, rev: 1 }] }), 'rev-unknown-id');

    // 3. Add entries.
    const global1 = okOf(await cm('add-global', { kind: 'add', scope: 'global', text: '답은 한국어로 해 줘' }), 'add-global').memory;
    assert.equal(global1.rev, 1);
    assert.equal(global1.how, 'manual');
    const dup = okOf(await cm('add-global-dup-base', { kind: 'add', scope: 'global', text: '중복 확인용 기억' }), 'add-global-dup-base').memory;
    const proj1 = okOf(await cm('add-project', { kind: 'add', scope: 'project', projectId, text: '이 프로젝트는 테스트를 먼저 돌려' }), 'add-project').memory;
    assert.equal(proj1.projectId, projectId);
    codeOf(await cm('add-project-id-missing', { kind: 'add', scope: 'project', text: '프로젝트 번호 없음' }), 'invalid', 'add-project-id-missing');
    codeOf(await cm('add-project-unregistered', { kind: 'add', scope: 'project', projectId: MISSING, text: '등록 안 된 프로젝트' }), 'invalid', 'add-project-unregistered');
    codeOf(await cm('add-project-bad-id', { kind: 'add', scope: 'project', projectId: 'nope', text: '번호 모양 틀림' }), 'invalid', 'add-project-bad-id');
    codeOf(await cm('add-scope-bad', { kind: 'add', scope: 'workspace', text: '범위 틀림' }), 'invalid', 'add-scope-bad');
    codeOf(await cm('add-scope-missing', { kind: 'add', text: '범위 없음' }), 'invalid', 'add-scope-missing');
    codeOf(await cm('add-text-not-string', { kind: 'add', scope: 'global', text: 1 }), 'invalid', 'add-text-not-string');
    codeOf(await cm('add-text-blank', { kind: 'add', scope: 'global', text: ' \n\t ' }), 'invalid', 'add-text-blank');
    codeOf(await cm('add-text-over-item', { kind: 'add', scope: 'global', text: 'x'.repeat(32_769) }), 'limit', 'add-text-over-item');
    const sensitiveText = `임시 키는 ${FAKE_KEY} 이야`;
    const stopped = codeOf(await cm('add-sensitive-stop', { kind: 'add', scope: 'global', text: sensitiveText }), 'sensitive', 'add-sensitive-stop');
    assert.equal(typeof stopped.sensitive, 'string');
    codeOf(await cm('add-sensitive-confirm-string', { kind: 'add', scope: 'global', text: sensitiveText, confirmSensitive: 'true' }), 'sensitive', 'add-sensitive-confirm-string');
    const sensitive1 = okOf(await cm('add-sensitive-confirmed', { kind: 'add', scope: 'global', text: sensitiveText, confirmSensitive: true }), 'add-sensitive-confirmed').memory;
    // Record the exact response to adding identical text again.
    const again = await call('add-same-text-again', { kind: 'common-memory', action: { kind: 'add', scope: 'global', text: '답은 한국어로 해 줘' } });
    assert.equal(again.error, undefined);
    const long = okOf(await cm('add-item-exact-limit-project', { kind: 'add', scope: 'project', projectId, text: 'b'.repeat(32_768) }), 'add-item-exact-limit-project').memory;
    codeOf(await cm('add-over-scope', { kind: 'add', scope: 'project', projectId, text: 'a'.repeat(8_000) }), 'limit', 'add-over-scope');
    okOf(await cm('delete-long', { kind: 'delete', id: long.id, rev: long.rev }), 'delete-long');

    // 4. Edit, move and delete.
    const edited = okOf(await cm('edit-ok', { kind: 'edit', id: global1.id, rev: global1.rev, text: '답은 한국어로 짧게 해 줘' }), 'edit-ok').memory;
    assert.equal(edited.rev, 2);
    const staleEdit = await cm('edit-stale', { kind: 'edit', id: global1.id, rev: global1.rev, text: '낡은 판으로 고침' });
    assert.equal(staleEdit.ok, false);
    assert.equal(staleEdit.code, 'stale');
    codeOf(await cm('edit-bad-id', { kind: 'edit', id: 'nope', rev: 1, text: 'x' }), 'invalid', 'edit-bad-id');
    codeOf(await cm('edit-rev-0', { kind: 'edit', id: global1.id, rev: 0, text: 'x' }), 'invalid', 'edit-rev-0');
    codeOf(await cm('edit-text-blank', { kind: 'edit', id: global1.id, rev: 2, text: '   ' }), 'invalid', 'edit-text-blank');
    codeOf(await cm('edit-sensitive-stop', { kind: 'edit', id: global1.id, rev: 2, text: `토큰: ${FAKE_TOKEN}` }), 'sensitive', 'edit-sensitive-stop');
    await cm('edit-unknown-id', { kind: 'edit', id: MISSING, rev: 1, text: '없는 기억' });
    const toProject = okOf(await cm('move-global-to-project', { kind: 'move', id: global1.id, rev: edited.rev, scope: 'project', projectId }), 'move-global-to-project').memory;
    assert.equal(toProject.scope, 'project');
    assert.equal(toProject.rev, 3);
    const staleMove = await cm('move-stale', { kind: 'move', id: global1.id, rev: edited.rev, scope: 'global' });
    assert.equal(staleMove.ok, false);
    assert.equal(staleMove.code, 'stale');
    codeOf(await cm('move-project-unregistered', { kind: 'move', id: global1.id, rev: toProject.rev, scope: 'project', projectId: MISSING }), 'invalid', 'move-project-unregistered');
    codeOf(await cm('move-project-id-missing', { kind: 'move', id: global1.id, rev: toProject.rev, scope: 'project' }), 'invalid', 'move-project-id-missing');
    codeOf(await cm('move-scope-bad', { kind: 'move', id: global1.id, rev: toProject.rev, scope: 'workspace' }), 'invalid', 'move-scope-bad');
    const toGlobal = okOf(await cm('move-project-to-global', { kind: 'move', id: global1.id, rev: toProject.rev, scope: 'global' }), 'move-project-to-global').memory;
    assert.equal(toGlobal.scope, 'global');
    await cm('list-after-moves', { kind: 'list', sessionId: MISSING });
    const removed = okOf(await cm('delete-ok', { kind: 'delete', id: proj1.id, rev: proj1.rev }), 'delete-ok');
    assert.equal(removed.removedId, proj1.id);
    const staleDelete = await cm('delete-stale', { kind: 'delete', id: sensitive1.id, rev: 99 });
    assert.equal(staleDelete.ok, false);
    await cm('delete-again', { kind: 'delete', id: proj1.id, rev: proj1.rev });
    codeOf(await cm('delete-bad-id', { kind: 'delete', id: 'nope', rev: 1 }), 'invalid', 'delete-bad-id');
    codeOf(await cm('delete-rev-missing', { kind: 'delete', id: proj1.id }), 'invalid', 'delete-rev-missing');
    okOf(await cm('list-after-delete', { kind: 'list' }), 'list-after-delete');
    okOf(await cm('log-after-edits', { kind: 'list-log' }), 'log-after-edits');
    okOf(await cm('log-limit-2', { kind: 'list-log', limit: 2 }), 'log-limit-2');
    okOf(await cm('rev-global1', { kind: 'read-revisions', items: [{ id: global1.id, rev: 1 }, { id: global1.id, rev: 2 }, { id: global1.id, rev: 4 }, { id: global1.id, rev: 99 }] }), 'rev-global1');
    okOf(await cm('rev-deleted', { kind: 'read-revisions', items: [{ id: proj1.id, rev: 1 }] }), 'rev-deleted');

    // 5. Choose engines, turn an item off and name it.
    await stamp('stamp-after-edits');
    const chosen = okOf(await cm('add-engines', { kind: 'add', scope: 'global', text: '이 엔진에만 붙는 기억', engines: ['codex'], title: '코덱스 전용' }), 'add-engines').memory;
    assert.deepStrictEqual(chosen.engines, ['codex']);
    codeOf(await cm('add-engines-unknown', { kind: 'add', scope: 'global', text: '모르는 엔진', engines: ['nope'] }), 'invalid', 'add-engines-unknown');
    const off = okOf(await cm('edit-turn-off', { kind: 'edit', id: chosen.id, rev: chosen.rev, enabled: false }), 'edit-turn-off').memory;
    assert.equal(off.enabled, false);
    assert.equal(off.text, chosen.text);
    assert.deepStrictEqual(off.engines, ['codex']);
    const every = okOf(await cm('edit-all-engines', { kind: 'edit', id: chosen.id, rev: off.rev, enabled: true, engines: null }), 'edit-all-engines').memory;
    assert.equal(every.engines, undefined);
    okOf(await cm('list-after-engines', { kind: 'list' }), 'list-after-engines');

    // 6. Refuse suggestion actions and leave old suggestion records unsaved after a restart.
    const oldList = okOf(await cm('old-list-candidates', { kind: 'list-candidates' }), 'old-list-candidates');
    assert.deepStrictEqual(oldList.items, []);
    for (const kind of ['set-auto-save', 'candidate-save', 'candidate-dismiss', 'candidate-undo']) {
      assert.ok(isRefusal(await call(`old-${kind}`, { kind: 'common-memory', action: { kind } })), `${kind}: 거절돼야 해`);
    }
    const created = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session');
    const sessionA = created.session.id;
    const beforeSeed = okOf(must(await session.raw({ kind: 'common-memory', action: { kind: 'list', sessionId: sessionA } }), 'list-before-seed'), 'list-before-seed');
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const turn = { id: T1, prompt: '후보가 남은 옛 요청', status: 'completed', reply: '', progress: '', usage: null, attachments: [],
        createdAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z', memoryAuto: true,
        memoryCandidates: [{ key: 'm1', scope: 'global', text: '저장되면 안 되는 옛 후보' }] };
      db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(sessionA, 0, turn.id, JSON.stringify(turn));
    } finally { db.close(); }
    await session.start();
    await enginesReady(session);
    const afterSeed = okOf(await cm('list-after-old-suggestion', { kind: 'list', sessionId: sessionA }), 'list-after-old-suggestion');
    assert.deepStrictEqual(afterSeed.memories, beforeSeed.memories);

    // 7. Reject unknown actions and non-object inputs.
    codeOf(await cm('bad-kind', { kind: 'purge' }), 'invalid', 'bad-kind');
    codeOf(await cm('kind-missing', {}), 'invalid', 'kind-missing');
    const notObjects = [
      ['action-string', 'list'],
      ['action-null', null],
      ['action-number', 7],
      ['action-array', []],
    ];
    for (const [label, action] of notObjects) {
      const response = await call(label, { kind: 'common-memory', action });
      assert.ok(isRefusal(response), `${label}: 거절돼야 해`);
    }
    const noAction = await call('action-missing', { kind: 'common-memory' });
    assert.ok(isRefusal(noAction), 'action-missing: 거절돼야 해');

    // 8. Verify list remains unchanged after restart.
    const listBefore = must(await session.raw({ kind: 'common-memory', action: { kind: 'list', sessionId: sessionA } }), 'list-before-restart');
    await session.close();
    await session.start();
    await enginesReady(session);
    const listAfter = must(await call('list-after-restart', { kind: 'common-memory', action: { kind: 'list', sessionId: sessionA } }), 'list-after-restart');
    assert.deepStrictEqual(withoutNow(listAfter), withoutNow(listBefore));
    await stamp('stamp-after-restart-final');
    checkBaseline('Q1-common-memory', { steps: session.steps });
  }, { sandbox });
}
