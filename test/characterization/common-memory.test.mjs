// Register a workspace and project. Check empty and invalid list, list-log and read-revisions requests, then global and project add, sensitive content confirmation, limits and malformed inputs.
// Cover edit, move and delete (success, stale version, refusals), set-auto-save changes to snapshot commonMemoryStamp and restarting with candidates seeded in three sessions.
// Exercise list-candidates, candidate-save, candidate-dismiss and candidate-undo including blocks. Restart with auto-save markers for recoverAutoSave, undo, refusals and persistence.
// Most refusals return { ok:false, code } in value instead of the response error field. Assertions distinguish exceptions from returned refusals
// without annotating step names. Check code for returned refusals and use isRefusal when either form is possible.
// No engine runs, external connections or real logins. All files stay under the temporary root. Sensitive test values are synthetic.
//
// Implementation constraints
// - On startup clearStalePersistenceErrors removes turn.persistenceError unless archival is pending. Seeding the field cannot trigger 'unsaved-result',
//   so record actual behavior without asserting a block.
// - Set memoryOff to true in the sessions row record to disable memory for a session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const T3 = '33333333-3333-4333-8333-333333333333';
const T4 = '44444444-4444-4444-8444-444444444444';
const T5 = '55555555-5555-4555-8555-555555555555';
// Mask log timestamps in at before normalization because the harness key rules miss them.
const TIME_KEY = /(At|_at|Time)$|^at$/;
const FAKE_KEY = 'sk-FAKEFAKEFAKEFAKE0000';
const FAKE_TOKEN = 'ghp_FAKEFAKEFAKEFAKEFAKE';

// Omit only now from successful list and list-candidates comparisons because backend read times vary.
const withoutNow = ({ now, ...value }) => value;

const mask = (value) => {
  if (Array.isArray(value)) return value.map(mask);
  if (typeof value === 'string') return value.length > 300 ? `<${value.length} chars>` : value;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEY.test(key) && item !== undefined && item !== null ? '<time>' : mask(item)]));
  }
  return value;
};

test('Q1 공통 기억 요청', async () => {
  await withSession(async session => {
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
    assert.deepStrictEqual(empty.limits, { item: 500, scope: 2000 });
    assert.equal(empty.autoSave, false);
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
    codeOf(await cm('add-text-over-20000', { kind: 'add', scope: 'global', text: 'x'.repeat(20_001) }), 'invalid', 'add-text-over-20000');
    const sensitiveText = `임시 키는 ${FAKE_KEY} 이야`;
    const stopped = codeOf(await cm('add-sensitive-stop', { kind: 'add', scope: 'global', text: sensitiveText }), 'sensitive', 'add-sensitive-stop');
    assert.equal(typeof stopped.sensitive, 'string');
    codeOf(await cm('add-sensitive-confirm-string', { kind: 'add', scope: 'global', text: sensitiveText, confirmSensitive: 'true' }), 'sensitive', 'add-sensitive-confirm-string');
    const sensitive1 = okOf(await cm('add-sensitive-confirmed', { kind: 'add', scope: 'global', text: sensitiveText, confirmSensitive: true }), 'add-sensitive-confirmed').memory;
    // Record the exact response to adding identical text again.
    const again = await call('add-same-text-again', { kind: 'common-memory', action: { kind: 'add', scope: 'global', text: '답은 한국어로 해 줘' } });
    assert.equal(again.error, undefined);
    const over = await cm('add-item-over-500', { kind: 'add', scope: 'global', text: 'a'.repeat(501) });
    assert.equal(over.ok, false);
    await cm('add-item-exact-500-project', { kind: 'add', scope: 'project', projectId, text: 'b'.repeat(500) });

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

    // 5. Check set-auto-save and snapshot values.
    await stamp('stamp-after-edits');
    okOf(await cm('auto-save-on', { kind: 'set-auto-save', on: true }), 'auto-save-on');
    await stamp('stamp-after-auto-on');
    assert.equal(okOf(await cm('list-auto-on', { kind: 'list' }), 'list-auto-on').autoSave, true);
    okOf(await cm('auto-save-off', { kind: 'set-auto-save', on: false }), 'auto-save-off');
    await stamp('stamp-after-auto-off');
    assert.equal(okOf(await cm('list-auto-off', { kind: 'list' }), 'list-auto-off').autoSave, false);
    codeOf(await cm('auto-save-not-boolean', { kind: 'set-auto-save', on: 'yes' }), 'invalid', 'auto-save-not-boolean');
    codeOf(await cm('auto-save-missing', { kind: 'set-auto-save' }), 'invalid', 'auto-save-missing');

    // 6. Create project, non-project and memory-disabled sessions. Seed turn candidates and restart.
    const create = async (label, path) => {
      const response = must(await session.raw({ kind: 'create-session', projectPath: path, engine: 'codex', model: 'char-model' }), label);
      assert.equal(typeof response.session?.id, 'string');
      return response.session.id;
    };
    const sessionA = await create('create-session-a', projectPath);
    const sessionB = await create('create-session-b', work);
    const sessionC = await create('create-session-c', projectPath);
    await session.close();
    const turnRecord = (id, prompt, extra) => ({
      id, prompt, status: 'completed', reply: '', progress: '', usage: null, attachments: [],
      createdAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z', ...extra,
    });
    const insertTurn = (db, sessionId, position, turn) => db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(sessionId, position, turn.id, JSON.stringify(turn));
    let db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      insertTurn(db, sessionA, 0, turnRecord(T1, '후보 시험 요청 하나', { memoryCandidates: [
        { key: 'm1', scope: 'global', text: '답 끝에 요약 한 줄을 붙여 줘' },
        { key: 'm2', scope: 'project', projectId, text: '이 프로젝트는 린트를 먼저 돌려' },
        { key: 'm3', scope: 'global', text: `임시 토큰은 ${FAKE_TOKEN} 이야`, sensitive: '토큰처럼 보여' },
      ] }));
      insertTurn(db, sessionA, 1, turnRecord(T2, '저장 못 한 결과 시험', {
        persistenceError: '받은 결과의 저장이 끝나지 않았어. 저장 공간을 확인한 뒤 저장을 다시 시도해 줘.',
        memoryCandidates: [
          { key: 'm1', scope: 'global', text: '버릴 후보 글' },
          { key: 'm2', scope: 'global', text: '중복 확인용 기억' },
        ],
      }));
      insertTurn(db, sessionB, 0, turnRecord(T3, '프로젝트 밖 대화 후보', { memoryCandidates: [
        { key: 'm1', scope: 'global', text: '밖 대화의 전역 후보' },
        { key: 'm2', scope: 'project', text: '밖 대화의 프로젝트 후보' },
      ] }));
      insertTurn(db, sessionC, 0, turnRecord(T4, '대화 끔 후보', { memoryCandidates: [
        { key: 'm1', scope: 'global', text: '끈 대화의 첫 후보' },
        { key: 'm2', scope: 'global', text: '끈 대화의 둘째 후보' },
      ] }));
      const row = db.prepare('SELECT record FROM sessions WHERE id = ?').get(sessionC);
      assert.ok(row, '대화 행이 있어야 해');
      const sessionRecord = JSON.parse(row.record);
      sessionRecord.memoryOff = true;
      db.prepare('UPDATE sessions SET record = ? WHERE id = ?').run(JSON.stringify(sessionRecord), sessionC);
    } finally { db.close(); }
    await session.start();
    await stamp('stamp-after-restart-1');

    codeOf(await cm('cand-list-bad-session', { kind: 'list-candidates', sessionId: 'nope' }), 'invalid', 'cand-list-bad-session');
    codeOf(await cm('cand-list-session-missing', { kind: 'list-candidates' }), 'invalid', 'cand-list-session-missing');
    codeOf(await cm('cand-list-unknown-session', { kind: 'list-candidates', sessionId: MISSING }), 'not-found', 'cand-list-unknown-session');
    const listedA = okOf(await cm('cand-list-a', { kind: 'list-candidates', sessionId: sessionA }), 'cand-list-a');
    assert.equal(listedA.items.length, 5);
    assert.ok(listedA.items.every(item => item.turnId === T1 || item.turnId === T2));
    okOf(await cm('cand-list-b', { kind: 'list-candidates', sessionId: sessionB }), 'cand-list-b');
    const listedC = okOf(await cm('cand-list-c', { kind: 'list-candidates', sessionId: sessionC }), 'cand-list-c');
    assert.ok(listedC.items.every(item => item.blocked === 'session-off'));

    const target = (sessionId, turnId, key) => ({ sessionId, turnId, key });
    // Save globally, by project and with edits. Check sensitive content blocking and confirmation.
    const savedGlobal = okOf(await cm('cand-save-global', { kind: 'candidate-save', ...target(sessionA, T1, 'm1'), scope: 'global' }), 'cand-save-global').memory;
    assert.equal(savedGlobal.how, 'candidate');
    codeOf(await cm('cand-save-again', { kind: 'candidate-save', ...target(sessionA, T1, 'm1'), scope: 'global' }), 'invalid', 'cand-save-again');
    const savedProject = okOf(await cm('cand-save-project-edited', { kind: 'candidate-save', ...target(sessionA, T1, 'm2'), scope: 'project', text: '이 프로젝트는 린트와 테스트를 돌려' }), 'cand-save-project-edited').memory;
    assert.equal(savedProject.scope, 'project');
    assert.equal(savedProject.projectId, projectId);
    codeOf(await cm('cand-save-sensitive-stop', { kind: 'candidate-save', ...target(sessionA, T1, 'm3'), scope: 'global' }), 'sensitive', 'cand-save-sensitive-stop');
    okOf(await cm('cand-save-sensitive-confirmed', { kind: 'candidate-save', ...target(sessionA, T1, 'm3'), scope: 'global', confirmSensitive: true }), 'cand-save-sensitive-confirmed');
    codeOf(await cm('cand-save-unknown-key', { kind: 'candidate-save', ...target(sessionA, T1, 'm9'), scope: 'global' }), 'not-found', 'cand-save-unknown-key');
    codeOf(await cm('cand-save-unknown-turn', { kind: 'candidate-save', ...target(sessionA, MISSING, 'm1'), scope: 'global' }), 'not-found', 'cand-save-unknown-turn');
    codeOf(await cm('cand-save-unknown-session', { kind: 'candidate-save', ...target(MISSING, T1, 'm1'), scope: 'global' }), 'not-found', 'cand-save-unknown-session');
    codeOf(await cm('cand-save-bad-turn-id', { kind: 'candidate-save', sessionId: sessionA, turnId: 'nope', key: 'm1', scope: 'global' }), 'invalid', 'cand-save-bad-turn-id');
    codeOf(await cm('cand-save-key-not-string', { kind: 'candidate-save', sessionId: sessionA, turnId: T2, key: 1, scope: 'global' }), 'invalid', 'cand-save-key-not-string');
    codeOf(await cm('cand-save-scope-bad', { kind: 'candidate-save', ...target(sessionA, T2, 'm1'), scope: 'workspace' }), 'invalid', 'cand-save-scope-bad');
    codeOf(await cm('cand-save-text-blank', { kind: 'candidate-save', ...target(sessionA, T2, 'm1'), scope: 'global', text: '  ' }), 'invalid', 'cand-save-text-blank');
    // Text matching an existing memory.
    codeOf(await cm('cand-save-duplicate', { kind: 'candidate-save', ...target(sessionA, T2, 'm2'), scope: 'global' }), 'invalid', 'cand-save-duplicate');
    // Project candidate from a session outside the project.
    codeOf(await cm('cand-save-project-no-id', { kind: 'candidate-save', ...target(sessionB, T3, 'm2'), scope: 'project' }), 'invalid', 'cand-save-project-no-id');
    okOf(await cm('cand-save-outside-as-global', { kind: 'candidate-save', ...target(sessionB, T3, 'm2'), scope: 'global' }), 'cand-save-outside-as-global');
    // Dismiss.
    okOf(await cm('cand-dismiss-ok', { kind: 'candidate-dismiss', ...target(sessionA, T2, 'm1') }), 'cand-dismiss-ok');
    okOf(await cm('cand-dismiss-again', { kind: 'candidate-dismiss', ...target(sessionA, T2, 'm1') }), 'cand-dismiss-again');
    codeOf(await cm('cand-dismiss-saved', { kind: 'candidate-dismiss', ...target(sessionA, T1, 'm1') }), 'invalid', 'cand-dismiss-saved');
    codeOf(await cm('cand-dismiss-unknown', { kind: 'candidate-dismiss', ...target(sessionA, T2, 'm9') }), 'not-found', 'cand-dismiss-unknown');
    codeOf(await cm('cand-save-after-dismiss', { kind: 'candidate-save', ...target(sessionA, T2, 'm1'), scope: 'global' }), 'invalid', 'cand-save-after-dismiss');
    // Reject undo for manually saved candidates.
    codeOf(await cm('cand-undo-manual', { kind: 'candidate-undo', ...target(sessionA, T1, 'm1') }), 'invalid', 'cand-undo-manual');
    codeOf(await cm('cand-undo-dismissed', { kind: 'candidate-undo', ...target(sessionA, T2, 'm1') }), 'invalid', 'cand-undo-dismissed');
    codeOf(await cm('cand-undo-pending', { kind: 'candidate-undo', ...target(sessionB, T3, 'm1') }), 'invalid', 'cand-undo-pending');
    // With memory off, block save and allow dismiss.
    codeOf(await cm('cand-save-session-off', { kind: 'candidate-save', ...target(sessionC, T4, 'm1'), scope: 'global' }), 'blocked', 'cand-save-session-off');
    okOf(await cm('cand-dismiss-session-off', { kind: 'candidate-dismiss', ...target(sessionC, T4, 'm1') }), 'cand-dismiss-session-off');
    codeOf(await cm('cand-undo-session-off', { kind: 'candidate-undo', ...target(sessionC, T4, 'm1') }), 'invalid', 'cand-undo-session-off');
    codeOf(await cm('cand-save-session-off-2', { kind: 'candidate-save', ...target(sessionC, T4, 'm2'), scope: 'global' }), 'blocked', 'cand-save-session-off-2');
    // Record behavior for an unsaved result without assuming a block because startup clears persistenceError.
    okOf(await cm('cand-list-a-after', { kind: 'list-candidates', sessionId: sessionA }), 'cand-list-a-after');
    okOf(await cm('cand-list-b-after', { kind: 'list-candidates', sessionId: sessionB }), 'cand-list-b-after');
    okOf(await cm('cand-list-c-after', { kind: 'list-candidates', sessionId: sessionC }), 'cand-list-c-after');
    await stamp('stamp-after-candidates');
    okOf(await cm('list-after-candidates', { kind: 'list', sessionId: sessionA }), 'list-after-candidates');

    // 7. Close with auto-save enabled, insert a memoryAuto turn and restart to trigger recoverAutoSave.
    okOf(await cm('auto-save-on-again', { kind: 'set-auto-save', on: true }), 'auto-save-on-again');
    await session.close();
    db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      insertTurn(db, sessionA, 2, turnRecord(T5, '자동 저장 시험 요청', { memoryAuto: true, memoryCandidates: [
        { key: 'm1', scope: 'global', text: '자동으로 저장될 후보 글' },
        { key: 'm2', scope: 'global', text: `자동 저장이 건너뛸 키 ${FAKE_KEY}`, sensitive: '키처럼 보여' },
      ] }));
    } finally { db.close(); }
    await session.start();
    await stamp('stamp-after-restart-auto');
    const autoListed = okOf(await cm('auto-cand-list', { kind: 'list-candidates', sessionId: sessionA }), 'auto-cand-list');
    const autoSaved = autoListed.items.find(item => item.turnId === T5 && item.key === 'm1');
    const autoSkipped = autoListed.items.find(item => item.turnId === T5 && item.key === 'm2');
    assert.equal(autoSaved?.state, 'saved');
    assert.equal(autoSaved?.how, 'auto');
    assert.equal(autoSaved?.undoable, true);
    assert.equal(autoSkipped?.state, 'pending');
    assert.equal(autoSkipped?.autoSkipped, 'sensitive');
    const undone = okOf(await cm('auto-undo', { kind: 'candidate-undo', ...target(sessionA, T5, 'm1') }), 'auto-undo');
    assert.equal(typeof undone.removedId, 'string');
    codeOf(await cm('auto-undo-again', { kind: 'candidate-undo', ...target(sessionA, T5, 'm1') }), 'invalid', 'auto-undo-again');
    codeOf(await cm('auto-undo-skipped', { kind: 'candidate-undo', ...target(sessionA, T5, 'm2') }), 'invalid', 'auto-undo-skipped');
    okOf(await cm('auto-cand-list-after-undo', { kind: 'list-candidates', sessionId: sessionA }), 'auto-cand-list-after-undo');
    okOf(await cm('auto-log', { kind: 'list-log' }), 'auto-log');
    await stamp('stamp-after-auto-undo');

    // 8. Reject unknown actions and non-object inputs.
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

    // 9. Verify list and list-candidates remain unchanged after restart.
    const listBefore = must(await session.raw({ kind: 'common-memory', action: { kind: 'list', sessionId: sessionA } }), 'list-before-restart');
    const candidatesBefore = must(await session.raw({ kind: 'common-memory', action: { kind: 'list-candidates', sessionId: sessionA } }), 'cand-before-restart');
    await session.close();
    const settingsBefore = session.rawDump(['app_settings']);
    await session.start();
    const listAfter = must(await call('list-after-restart', { kind: 'common-memory', action: { kind: 'list', sessionId: sessionA } }), 'list-after-restart');
    const candidatesAfter = must(await call('cand-list-after-restart', { kind: 'common-memory', action: { kind: 'list-candidates', sessionId: sessionA } }), 'cand-list-after-restart');
    assert.deepStrictEqual(withoutNow(listAfter), withoutNow(listBefore));
    assert.deepStrictEqual(withoutNow(candidatesAfter), withoutNow(candidatesBefore));
    await stamp('stamp-after-restart-final');
    await session.close();
    const settingsAfter = session.rawDump(['app_settings']);
    const autoSaveSetting = (dump) => (dump.app_settings ?? []).map(row => JSON.parse(row.record).commonMemoryAutoSave ?? null);
    const tables = { beforeRestart: autoSaveSetting(settingsBefore), afterRestart: autoSaveSetting(settingsAfter) };
    assert.deepStrictEqual(tables.afterRestart, tables.beforeRestart);
    checkBaseline('Q1-common-memory', { steps: session.steps, tables: show(tables, 'tables') });
  });
});
