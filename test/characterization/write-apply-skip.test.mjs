// Compare write delegation skips caused by conflicts and identical content without a fake engine.
// Record observed behavior without assertions to detect changes when decisions move from reason text to codes.
// Create a workspace, project and session and stop the backend. Use SessionStore, CheckpointVault, createPlace and collectChanges
//   to save baseline, initial and result snapshots and a completed write delegation with one candidate copy and no outcome or operations. Restart and record exchanges.
// In proj, start with a.txt 'one\n' and b.txt 'keep\n'. The candidate has 'two\n' and 'kept\n'. After restart, set a.txt to 'mine\n' for an unmergeable same-line conflict.
//   Call schedule-apply and wait until it leaves scheduled. Record mainApply, delegation outcome, copy directory presence and original files.
//   User scheduling also runs executeMainApply in service.ts (by auto), skipping conflicts and retaining the candidate copy.
// In proj2, a.txt, c.txt and d.txt start as 'one\n', 'old\n' and 'dee\n'. The candidate has 'two\n', 'new\n' and 'cand\n'. After restart set c.txt to 'new\n' (identical)
//   and d.txt to 'mine\n' (conflict). Preview with delegation-view and apply with delegation-change, both with skipConflicts. Record responses, originals, outcome and operation count.
// Record snapshot-before, schedule-apply-conflict, main-apply-skip, view-skip, change-apply-skip, files-after-apply-skip and snapshot-after-apply-skip.
//   After shutdown read stored-ops-schedule and stored-ops-direct from SQLite, including kind, stage, by, skipConflicts and sorted file fields except SHA, checkpoint IDs and times.
// Version hashes vary, so keep only { type, length, hex }. Omit checkpoint IDs, timestamps and PIDs.
// Poll snapshots every 50 ms up to 200 times. Record response errors and assert only setup failures.
// Exclude real engine work on copies and engine- or policy-scheduled application.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { readDelegationsRaw } from './harness/delegations.mjs';

const { SessionStore, CheckpointVault, collectChanges, createPlace } = createRequire(import.meta.url)('../../dist/char/write-fixture.cjs');

const D1 = '11111111-1111-4111-8111-111111111111';
const TURN1 = '22222222-2222-4222-8222-222222222222';
const ATTEMPT1 = '33333333-3333-4333-8333-333333333333';
const D2 = '44444444-4444-4444-8444-444444444444';
const TURN2 = '77777777-7777-4777-8777-777777777777';
const ATTEMPT2 = 'ccccccc1-cccc-4ccc-8ccc-ccccccccccc1';
// Date fixtures one day before execution to avoid the seven-day candidate cleanup in delegation-write.ts expireUnapplied.
const BASE_TIME = Date.now() - 24 * 60 * 60_000;
const iso = (minute) => new Date(BASE_TIME + minute * 60_000).toISOString();

test('I10 쓰기 위임 적용에서 건너뛴 파일', async () => {
  await withSession(async session => {
    const record = (label, request, shown) => session.steps.push({
      step: label,
      request: session.normalizer.normalize(request, `${label}.request`),
      response: session.normalizer.normalize(shown, label),
    });
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const failure = (response) => ({ error: response.error, code: response.code ?? null, i18n: response.i18n ?? null });
    const versionShape = (version) => ({ type: typeof version, length: typeof version === 'string' ? version.length : null, hex: typeof version === 'string' && /^[0-9a-f]+$/.test(version) });
    const previewShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        items: (value.items ?? []).map(item => ({ path: item.path, action: item.action, state: item.state, reason: item.reason ?? null })),
        write: value.write ?? null, remove: value.remove ?? null, same: value.same ?? null, conflicts: value.conflicts ?? null,
        blocked: value.blocked ?? null, error: value.error ?? null, version: versionShape(value.version),
      };
    };
    const changeShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        outcome: value.outcome ?? null, message: value.message ?? null, parent: value.parent ?? null,
        op: value.op ? {
          kind: value.op.kind, stage: value.op.stage, by: value.op.by ?? null, error: value.op.error ?? null,
          files: (value.op.files ?? []).map(file => ({ path: file.path, action: file.action, result: file.result, reason: file.reason ?? null, merged: file.merged ?? null })),
        } : null,
      };
    };
    const call = async (label, request, shownOf, shownRequest = request) => {
      const response = await session.raw(request);
      record(label, shownRequest, shownOf(response));
      return response;
    };
    const itemOf = (state, id) => (state?.delegations ?? []).find(item => item.id === id);
    const applyShown = (item) => item?.mainApply ? { state: item.mainApply.state, detail: item.mainApply.detail ?? null, by: item.mainApply.by ?? null } : null;
    const outcomeShown = (item) => item?.write?.outcome ? { kind: item.write.outcome.kind, attemptId: item.write.outcome.attemptId ?? null, by: item.write.outcome.by ?? null } : null;
    // Sort all operation file keys except SHA, checkpoint IDs and timestamps.
    const fileCells = (file) => Object.fromEntries(Object.keys(file).filter(key => !/sha|checkpoint|At$/i.test(key)).sort().map(key => [key, file[key]]));

    // 1. Set up the workspace, original directories proj and proj2 and two sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const proj = realpathSync(join(work, 'proj'));
    writeFileSync(join(proj, 'a.txt'), 'one\n');
    writeFileSync(join(proj, 'b.txt'), 'keep\n');
    must(await session.raw({ kind: 'add-project', path: proj }), 'add-project');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath: proj, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    mkdirSync(join(work, 'proj2'));
    const proj2 = realpathSync(join(work, 'proj2'));
    writeFileSync(join(proj2, 'a.txt'), 'one\n');
    writeFileSync(join(proj2, 'c.txt'), 'old\n');
    writeFileSync(join(proj2, 'd.txt'), 'dee\n');
    must(await session.raw({ kind: 'add-project', path: proj2 }), 'add-project proj2');
    const sessionId2 = must(await session.raw({ kind: 'create-session', projectPath: proj2, engine: 'codex', model: 'char-model' }), 'create-session proj2').session?.id;
    assert.equal(typeof sessionId2, 'string', 'create-session proj2');
    // Fix aliases independently of step order.
    for (const id of [sessionId, D1, ATTEMPT1, sessionId2, D2, ATTEMPT2]) session.normalizer.text(id);
    await session.close();

    // 2. Store two completed write delegations while the backend is stopped.
    const placeDirs = {};
    const store = new SessionStore(session.directory, { upgrade: false });
    const vault = new CheckpointVault(session.directory, store);
    try {
      const sessions = store.load();
      const build = async ({ owner, root, turnId, delegationId, attemptId, edits, expected }) => {
        const target = sessions.get(owner);
        assert.ok(target, `대화가 있어야 해: ${delegationId}`);
        const taken = await vault.snapshot({ key: root, dir: root, sessionId: owner, turnId, stage: 'op', opId: delegationId, opPhase: 'before', owner: 'outside', detached: true });
        assert.equal(taken.ok, true, `기준 스냅숏 ${delegationId}: ${taken.reason}`);
        const base = taken.record;
        const made = await createPlace({ vault, dataDir: session.directory, root, git: false, delegationId, attemptId, sessionId: owner, turnId, base });
        assert.equal(made.place.kind, 'copy', `사본 종류 ${delegationId}`);
        for (const [name, text] of Object.entries(edits)) writeFileSync(join(made.place.dir, name), text);
        const after = await vault.snapshot({ key: made.place.dir, dir: made.place.dir, sessionId: owner, turnId, stage: 'op', opId: attemptId, opPhase: 'after' });
        assert.equal(after.ok, true, `결과 스냅숏 ${delegationId}: ${after.reason}`);
        const changes = await collectChanges(vault, made.start, after.record, '', made.place.dir);
        assert.equal(changes.blocked, undefined, `바뀐 파일 수집이 막혔어 ${delegationId}: ${changes.blocked}`);
        assert.deepEqual(changes.files.map(file => `${file.kind}:${file.path}`).sort(), expected, `바뀐 파일 ${delegationId}`);
        target.turns.push({ id: turnId, prompt: '쓰기 위임 요청', status: 'completed', reply: '', progress: '', usage: null, createdAt: iso(1), completedAt: iso(2), attachments: [] });
        target.delegations = [{
          id: delegationId, turnId, mode: 'write', engine: 'claude', model: 'char-model', directory: root, task: '파일을 고쳐 줘',
          status: 'completed', createdAt: iso(1), completedAt: iso(2), result: '쓰기 위임 결과',
          write: {
            root, git: false, scopeRel: '', startRel: '', attemptsRequested: 1, baseCheckpoint: base.id,
            attempts: [{ id: attemptId, index: 1, engine: 'claude', model: 'char-model', status: 'completed', workerStarted: true, startedAt: iso(1), completedAt: iso(2),
              place: made.place, startCheckpoint: made.start.id, afterCheckpoint: after.record.id, files: changes.files }],
          },
        }];
        store.save(target);
        return made.place.dir;
      };
      placeDirs.D1 = await build({ owner: sessionId, root: proj, turnId: TURN1, delegationId: D1, attemptId: ATTEMPT1, edits: { 'a.txt': 'two\n', 'b.txt': 'kept\n' }, expected: ['modified:a.txt', 'modified:b.txt'] });
      placeDirs.D2 = await build({ owner: sessionId2, root: proj2, turnId: TURN2, delegationId: D2, attemptId: ATTEMPT2, edits: { 'a.txt': 'two\n', 'c.txt': 'new\n', 'd.txt': 'cand\n' }, expected: ['modified:a.txt', 'modified:c.txt', 'modified:d.txt'] });
    } finally { store.close(); }

    // 3. Restart the backend and record each step.
    await session.start();
    const readFiles = (dir, names) => Object.fromEntries(names.map(name => {
      try { return [name, readFileSync(join(dir, name), 'utf8')]; } catch { return [name, null]; }
    }));
    const waitSnapshot = async (id, ready) => {
      let last;
      for (let tries = 0; tries < 200; tries += 1) {
        last = (await session.raw({ kind: 'snapshot', sessionId: id })).value?.session;
        if (last && ready(last)) return { settled: true, last };
        await new Promise(done => setTimeout(done, 50));
      }
      return { settled: false, last };
    };
    const stalled = [];
    const delegationShape = (item) => item ? {
      id: item.id, status: item.status,
      write: item.write ? {
        attempts: (item.write.attempts ?? []).map(attempt => ({ id: attempt.id, status: attempt.status, hasPlace: attempt.place !== undefined, placeRemoved: attempt.placeRemoved?.reason ?? null })),
        outcome: outcomeShown(item), opCount: item.write.ops?.length ?? null,
      } : null,
    } : null;
    const snapshotDelegation = (label, owner, delegationId) => call(label, { kind: 'snapshot', sessionId: owner }, response => response.error !== undefined ? failure(response)
      : { delegation: delegationShape(itemOf(response.value?.session, delegationId)) });

    await snapshotDelegation('snapshot-before', sessionId, D1);

    // Case 1. User-scheduled apply with conflicting a.txt and clean b.txt
    writeFileSync(join(proj, 'a.txt'), 'mine\n');
    const schedule = { kind: 'delegation-change', action: 'schedule-apply', sessionId, delegationId: D1, attemptId: ATTEMPT1 };
    await call('schedule-apply-conflict', schedule, changeShown);
    const scheduled = await waitSnapshot(sessionId, state => itemOf(state, D1)?.mainApply?.state !== 'scheduled');
    if (!scheduled.settled) stalled.push('schedule-apply-conflict');
    const scheduledItem = itemOf(scheduled.last, D1);
    record('main-apply-skip', { kind: 'snapshot', sessionId }, {
      settled: scheduled.settled, mainApply: applyShown(scheduledItem), outcome: outcomeShown(scheduledItem),
      placeExists: existsSync(placeDirs.D1), files: readFiles(proj, ['a.txt', 'b.txt']),
    });

    // Case 2. Direct apply with skipConflicts, identical c.txt, conflicting d.txt and clean a.txt
    writeFileSync(join(proj2, 'c.txt'), 'new\n');
    writeFileSync(join(proj2, 'd.txt'), 'mine\n');
    const view = { kind: 'delegation-view', action: 'apply', sessionId: sessionId2, delegationId: D2, attemptId: ATTEMPT2, skipConflicts: true };
    const viewed = await call('view-skip', view, previewShown);
    const change = (version) => ({ kind: 'delegation-change', action: 'apply', sessionId: sessionId2, delegationId: D2, attemptId: ATTEMPT2, version, skipConflicts: true });
    await call('change-apply-skip', change(viewed.value?.version), changeShown, change('<미리보기 판 번호>'));
    record('files-after-apply-skip', { kind: 'fs', path: '<proj2>' }, readFiles(proj2, ['a.txt', 'c.txt', 'd.txt']));
    await snapshotDelegation('snapshot-after-apply-skip', sessionId2, D2);

    // 4. Stop the backend and read operations for both delegations from SQLite.
    await session.close();
    {
      const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const opsOf = (owner, delegationId) => {
          const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(owner);
          assert.ok(row, `대화 행이 있어야 해: ${owner}`);
          const stored = readDelegationsRaw(db, owner).find(item => item.id === delegationId);
          return {
            status: stored?.status ?? null, outcome: outcomeShown(stored), mainApply: stored?.mainApply?.state ?? null,
            ops: (stored?.write?.ops ?? []).map(op => ({
              kind: op.kind, stage: op.stage, by: op.by ?? null, skipConflicts: op.skipConflicts ?? null,
              files: (op.files ?? []).map(fileCells),
            })),
          };
        };
        record('stored-ops-schedule', { kind: 'sqlite', table: 'sessions', delegation: 'D1' }, opsOf(sessionId, D1));
        record('stored-ops-direct', { kind: 'sqlite', table: 'sessions', delegation: 'D2' }, opsOf(sessionId2, D2));
      } finally { db.close(); }
    }

    assert.deepEqual(stalled, [], '기다림이 끝까지 안 풀린 단계');
    session.assertTimes();
    checkBaseline('I10-write-apply-skip', { steps: session.steps });
  });
});
