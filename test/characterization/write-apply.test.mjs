// Record applying a completed single-candidate write delegation to the original directory and undoing it without a fake engine.
// Create a workspace, project and session, then stop the backend. Capture service-compatible snapshots using SessionStore and CheckpointVault.
//   Use runWrite's out-of-chain baseline, createPlace from runAttempt for the copy and starting snapshot, captureAttempt format for results and collectChanges for changed files.
//   Set a.txt to 'two\n' and add c.txt with 'new\n' in the copy. Save a finishWrite-style completed delegation with one candidate copy and no outcome or operations.
//   Startup recovery leaves it unchanged because it is complete without operations or mainApply. Restart and record exchanges.
// Also seed two interrupted write delegations in the same session. D2 is running with three candidates. A1 changed a.txt and its worker PID has a mismatched start time, indicating exit.
//   A2 has an unchanged copy and no PID, leaving its outcome unknown. A3 is preparing without a copy. D3 is running with unchanged B1. Add an untracked copy under D2 with a fixed ID.
//   Add proj2 with a.txt 'one\n' and a second session with completed D4 and candidate C1 containing a.txt 'two\n'.
// For startup recovery, poll until D2 and D3 leave running, then record delegations, copy presence and pending deliveries.
//   Read the snapshot, edit the original a.txt and preview a conflict. Restore it, preview application, reproduce the version and try applying a stale version.
//   Apply the correct version, check responses and files, preview and read the delegation, then undo and check the response, files and delegation again.
//   Schedule application with modified proj2 a.txt for a conflict. Restore it and reschedule for success. Check mainApply and files after each leaves scheduled.
//   Stop the backend and read SQLite outcomes, operations and copy presence for D1 (stored-write) and statuses for D2, D3 and D4 (stored-others).
// Version hashes include variable checkpoint IDs. Keep only { type, length, hex } and omit PIDs and checkpoint hashes.
// Poll snapshots every 50 ms up to 200 times. On timeout, record the final state and fail the assertion at the end.
// Exclude real engine work on copies (runAttempt workers, cancellation and timeout), post-request checkpoints requiring engines and engine- or policy-scheduled application.
// Record response error and code. Only setup failures stop execution immediately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { readDelegationsRaw } from './harness/delegations.mjs';

const { SessionStore, CheckpointVault, collectChanges, createPlace, placeDir } = createRequire(import.meta.url)('../../dist/char/write-fixture.cjs');

const DELEGATION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '33333333-3333-4333-8333-333333333333';
// Use D2 (A1–A3), D3 (B1) and orphan copy X for startup recovery, plus a second session request and D4 (C1) for scheduled application.
const D2 = '44444444-4444-4444-8444-444444444444';
const D3 = '55555555-5555-4555-8555-555555555555';
const D4 = '66666666-6666-4666-8666-666666666666';
const A1 = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const A2 = 'aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const A3 = 'aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const B1 = 'bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const C1 = 'ccccccc1-cccc-4ccc-8ccc-ccccccccccc1';
const STRAY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const GONE_PID = 2_000_000_000;
const TURN2 = '77777777-7777-4777-8777-777777777777';
// Date fixtures one day before execution to avoid the seven-day candidate cleanup in delegation-write.ts expireUnapplied.
const BASE_TIME = Date.now() - 24 * 60 * 60_000;
const iso = (minute) => new Date(BASE_TIME + minute * 60_000).toISOString();

test('I5 쓰기 위임 적용·되돌리기', async () => {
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
    // Preview paths, statuses, counts, blockers, errors and version shape
    const previewShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        items: (value.items ?? []).map(item => ({ path: item.path, action: item.action, state: item.state, reason: item.reason ?? null })),
        write: value.write ?? null, remove: value.remove ?? null, same: value.same ?? null, conflicts: value.conflicts ?? null,
        blocked: value.blocked ?? null, error: value.error ?? null, version: versionShape(value.version),
      };
    };
    // Apply and undo result types, messages, operation stages and per-file results without timestamps or checkpoint IDs
    const changeShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        outcome: value.outcome ?? null, message: value.message ?? null, parent: value.parent ?? null,
        op: value.op ? {
          kind: value.op.kind, stage: value.op.stage, by: value.op.by ?? null, error: value.op.error ?? null,
          hasUndoOf: value.op.undoOf !== undefined, hasBefore: value.op.beforeCheckpoint !== undefined, hasAfter: value.op.afterCheckpoint !== undefined,
          files: (value.op.files ?? []).map(file => ({ path: file.path, action: file.action, result: file.result, reason: file.reason ?? null, merged: file.merged ?? null })),
        } : null,
      };
    };
    const call = async (label, request, shownOf, shownRequest = request) => {
      const response = await session.raw(request);
      record(label, shownRequest, shownOf(response));
      return response;
    };
    // One session delegation in the snapshot with status, mode, write candidate states, changed files, blockers and outcome
    const delegationShape = (item) => item ? {
      id: item.id, mode: item.mode, status: item.status,
      write: item.write ? {
        attempts: (item.write.attempts ?? []).map(attempt => ({
          id: attempt.id, status: attempt.status, blocked: attempt.blocked ?? null, hasPlace: attempt.place !== undefined, placeRemoved: attempt.placeRemoved?.reason ?? null,
          files: attempt.files?.map(file => ({ path: file.path, kind: file.kind, added: file.added ?? null, removed: file.removed ?? null })) ?? null,
        })),
        outcome: item.write.outcome ? { kind: item.write.outcome.kind, attemptId: item.write.outcome.attemptId ?? null, by: item.write.outcome.by ?? null } : null,
        opCount: item.write.ops?.length ?? null,
      } : null,
    } : null;
    const snapshotDelegation = (label, sessionId) => call(label, { kind: 'snapshot', sessionId }, response => response.error !== undefined ? failure(response)
      : { delegation: delegationShape((response.value?.session?.delegations ?? []).find(item => item.id === DELEGATION)) });

    // 1. Create the workspace, non-Git proj directory and session.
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
    // Use proj2 with a.txt 'one\n' and a second session for user-scheduled application.
    mkdirSync(join(work, 'proj2'));
    const proj2 = realpathSync(join(work, 'proj2'));
    writeFileSync(join(proj2, 'a.txt'), 'one\n');
    must(await session.raw({ kind: 'add-project', path: proj2 }), 'add-project proj2');
    const sessionId2 = must(await session.raw({ kind: 'create-session', projectPath: proj2, engine: 'codex', model: 'char-model' }), 'create-session proj2').session?.id;
    assert.equal(typeof sessionId2, 'string', 'create-session proj2');
    // withSession already masks paths with <root> and <dir>. Both projects sit under <root>/work/. Aliases follow encounter order,
    // so preassign D1 session, delegation and candidate aliases to keep them stable even when recovery runs first.
    for (const id of [sessionId, DELEGATION, ATTEMPT]) session.normalizer.text(id);
    await session.close();

    // 2. Capture service-compatible snapshots and save a completed write delegation while the backend is stopped.
    // Populate copy directories during setup and check their presence after recovery.
    const placeDirs = {};
    const store = new SessionStore(session.directory, { upgrade: false });
    const vault = new CheckpointVault(session.directory, store);
    try {
      // Use runWrite's out-of-chain baseline snapshot keyed by the original directory.
      const taken = await vault.snapshot({ key: proj, dir: proj, sessionId, turnId: TURN, stage: 'op', opId: DELEGATION, opPhase: 'before', owner: 'outside', detached: true });
      assert.equal(taken.ok, true, `기준 스냅숏: ${taken.reason}`);
      const base = taken.record;
      // Use createPlace from runAttempt for the copy and initial snapshot. Outside Git, write baseline files into an empty directory.
      const made = await createPlace({ vault, dataDir: session.directory, root: proj, git: false, delegationId: DELEGATION, attemptId: ATTEMPT, sessionId, turnId: TURN, base });
      assert.equal(made.place.kind, 'copy', '사본 종류');
      // Simulate worker edits by changing a.txt and adding c.txt in the copy.
      writeFileSync(join(made.place.dir, 'a.txt'), 'two\n');
      writeFileSync(join(made.place.dir, 'c.txt'), 'new\n');
      // Match the captureAttempt result snapshot format.
      const after = await vault.snapshot({ key: made.place.dir, dir: made.place.dir, sessionId, turnId: TURN, stage: 'op', opId: ATTEMPT, opPhase: 'after' });
      assert.equal(after.ok, true, `결과 스냅숏: ${after.reason}`);
      const changes = await collectChanges(vault, made.start, after.record, '', made.place.dir);
      assert.equal(changes.blocked, undefined, `바뀐 파일 수집이 막혔어: ${changes.blocked}`);
      assert.deepEqual(changes.files.map(file => `${file.kind}:${file.path}`), ['modified:a.txt', 'added:c.txt'], '바뀐 파일');
      // Match finishWrite output with completed status and no outcome, operations or mainApply.
      const sessions = store.load();
      const target = sessions.get(sessionId);
      assert.ok(target, '대화가 있어야 해');
      target.turns.push({ id: TURN, prompt: '쓰기 위임 요청', status: 'completed', reply: '', progress: '', usage: null, createdAt: iso(1), completedAt: iso(2), attachments: [] });
      target.delegations = [{
        id: DELEGATION, turnId: TURN, mode: 'write', engine: 'claude', model: 'char-model', directory: proj, task: 'a.txt 를 고치고 c.txt 를 더해 줘',
        status: 'completed', createdAt: iso(1), completedAt: iso(2), result: '쓰기 위임 결과',
        write: {
          root: proj, git: false, scopeRel: '', startRel: '', attemptsRequested: 1, baseCheckpoint: base.id,
          attempts: [{ id: ATTEMPT, index: 1, engine: 'claude', model: 'char-model', status: 'completed', workerStarted: true, startedAt: iso(1), completedAt: iso(2),
            place: made.place, startCheckpoint: made.start.id, afterCheckpoint: after.record.id, files: changes.files }],
        },
      }];

      // Capture equivalent baseline snapshots, copies and initial snapshots for each additional delegation.
      const baseOf = async (dir, owner, turnId, delegationId) => {
        const got = await vault.snapshot({ key: dir, dir, sessionId: owner, turnId, stage: 'op', opId: delegationId, opPhase: 'before', owner: 'outside', detached: true });
        assert.equal(got.ok, true, `기준 스냅숏 ${delegationId}: ${got.reason}`);
        return got.record;
      };
      const placeOf = async (root, owner, turnId, delegationId, attemptId, baseRecord) => {
        const got = await createPlace({ vault, dataDir: session.directory, root, git: false, delegationId, attemptId, sessionId: owner, turnId, base: baseRecord });
        assert.equal(got.place.kind, 'copy', `사본 종류 ${attemptId}`);
        return got;
      };
      const attemptOf = (id, index, extra) => ({ id, index, engine: 'claude', model: 'char-model', startedAt: iso(3), ...extra });
      const runningWrite = (id, requested, baseRecord, attempts) => ({
        id, turnId: TURN, mode: 'write', engine: 'claude', model: 'char-model', directory: proj, task: '앱이 꺼져 멈춘 쓰기 위임',
        status: 'running', createdAt: iso(3), timeoutMinutes: 30, deadlineAt: iso(33),
        write: { root: proj, git: false, scopeRel: '', startRel: '', attemptsRequested: requested, baseCheckpoint: baseRecord.id, attempts },
      });

      // D2 has three candidates. GONE_PID exceeds valid process IDs on all platforms. The harness PATH lacks ps, so the worker start time is unavailable.
      // killStale checks liveness with signal 0. The missing PID yields 'gone' without terminating anything.
      // Using this test's PID would indicate a live process and unknown outcome. Windows differs because killStale always returns 'unknown'.
      const base2 = await baseOf(proj, sessionId, TURN, D2);
      const made1 = await placeOf(proj, sessionId, TURN, D2, A1, base2);
      writeFileSync(join(made1.place.dir, 'a.txt'), 'three\n');
      const made2 = await placeOf(proj, sessionId, TURN, D2, A2, base2);
      placeDirs.A1 = made1.place.dir;
      placeDirs.A2 = made2.place.dir;
      // D3 has one unchanged candidate. Recovery removes the copy because no files changed.
      const base3 = await baseOf(proj, sessionId, TURN, D3);
      const made3 = await placeOf(proj, sessionId, TURN, D3, B1, base3);
      placeDirs.B1 = made3.place.dir;
      target.delegations.push(
        runningWrite(D2, 3, base2, [
          attemptOf(A1, 1, { status: 'running', place: made1.place, startCheckpoint: made1.start.id, pid: GONE_PID, pidStartedAt: 1 }),
          attemptOf(A2, 2, { status: 'running', place: made2.place, startCheckpoint: made2.start.id }),
          attemptOf(A3, 3, { status: 'preparing' }),
        ]),
        runningWrite(D3, 1, base3, [attemptOf(B1, 1, { status: 'running', place: made3.place, startCheckpoint: made3.start.id, pid: GONE_PID, pidStartedAt: 1 })]),
      );
      // Orphan directory under D2 with no matching candidate record
      placeDirs.stray = placeDir(session.directory, D2, STRAY);
      mkdirSync(placeDirs.stray, { recursive: true });
      writeFileSync(join(placeDirs.stray, 'stray.txt'), 'stray\n');

      // D4 is a completed write delegation in the second session (proj2). Only the copy's a.txt changes to 'two\n', as in D1.
      const target2 = sessions.get(sessionId2);
      assert.ok(target2, '두 번째 대화가 있어야 해');
      const base4 = await baseOf(proj2, sessionId2, TURN2, D4);
      const made4 = await placeOf(proj2, sessionId2, TURN2, D4, C1, base4);
      writeFileSync(join(made4.place.dir, 'a.txt'), 'two\n');
      const after4 = await vault.snapshot({ key: made4.place.dir, dir: made4.place.dir, sessionId: sessionId2, turnId: TURN2, stage: 'op', opId: C1, opPhase: 'after' });
      assert.equal(after4.ok, true, `결과 스냅숏 D4: ${after4.reason}`);
      const changes4 = await collectChanges(vault, made4.start, after4.record, '', made4.place.dir);
      assert.equal(changes4.blocked, undefined, `바뀐 파일 수집이 막혔어 D4: ${changes4.blocked}`);
      assert.deepEqual(changes4.files.map(file => `${file.kind}:${file.path}`), ['modified:a.txt'], 'D4 바뀐 파일');
      target2.turns.push({ id: TURN2, prompt: '쓰기 위임 요청', status: 'completed', reply: '', progress: '', usage: null, createdAt: iso(1), completedAt: iso(2), attachments: [] });
      target2.delegations = [{
        id: D4, turnId: TURN2, mode: 'write', engine: 'claude', model: 'char-model', directory: proj2, task: 'a.txt 를 고쳐 줘',
        status: 'completed', createdAt: iso(1), completedAt: iso(2), result: '쓰기 위임 결과',
        write: {
          root: proj2, git: false, scopeRel: '', startRel: '', attemptsRequested: 1, baseCheckpoint: base4.id,
          attempts: [attemptOf(C1, 1, { status: 'completed', workerStarted: true, completedAt: iso(2), place: made4.place, startCheckpoint: made4.start.id, afterCheckpoint: after4.record.id, files: changes4.files })],
        },
      }];
      store.save(target);
      store.save(target2);
    } finally { store.close(); }

    // 3. Restart the backend and record each step.
    await session.start();
    const files = () => Object.fromEntries(['a.txt', 'b.txt', 'c.txt'].map(name => {
      try { return [name, readFileSync(join(proj, name), 'utf8')]; } catch { return [name, null]; }
    }));
    const view = { kind: 'delegation-view', action: 'apply', sessionId, delegationId: DELEGATION, attemptId: ATTEMPT };
    const change = (version) => ({ kind: 'delegation-change', action: 'apply', sessionId, delegationId: DELEGATION, attemptId: ATTEMPT, version });
    const versionOf = (response) => response.value?.version;

    // Poll snapshots every 50 ms up to 200 times until ready is true. On timeout return the last state with settled false.
    const stalled = [];
    const waitSnapshot = async (id, ready) => {
      let last;
      for (let tries = 0; tries < 200; tries += 1) {
        last = (await session.raw({ kind: 'snapshot', sessionId: id })).value?.session;
        if (last && ready(last)) return { settled: true, last };
        await new Promise(done => setTimeout(done, 50));
      }
      return { settled: false, last };
    };
    const itemOf = (state, id) => (state?.delegations ?? []).find(item => item.id === id);
    const applyShown = (item) => item?.mainApply ? { state: item.mainApply.state, detail: item.mainApply.detail ?? null, by: item.mainApply.by ?? null } : null;

    // 0. Wait for D2 and D3 to leave running, then record delegations, copy presence and pending deliveries.
    const recovery = await waitSnapshot(sessionId, state => [D2, D3].every(id => { const item = itemOf(state, id); return item && item.status !== 'running'; }));
    if (!recovery.settled) stalled.push('recovery');
    const recoveredShape = async (id) => {
      const item = itemOf(recovery.last, id);
      if (!item) return null;
      const read = await session.raw({ kind: 'read-delegation', sessionId, delegationId: id });
      return {
        id: item.id, status: item.status, hasError: item.error !== undefined,
        result: read.error !== undefined ? failure(read) : read.value?.result ?? null, resultTruncated: item.resultTruncated ?? null,
        attempts: (item.write?.attempts ?? []).map(attempt => ({
          id: attempt.id, status: attempt.status, error: attempt.error ?? null, blocked: attempt.blocked ?? null, filesError: attempt.filesError ?? null,
          resultUnknown: attempt.resultUnknown ?? null,
          files: attempt.files?.map(file => ({ path: file.path, kind: file.kind, added: file.added ?? null, removed: file.removed ?? null })) ?? null,
          hasPlace: attempt.place !== undefined, placeRemoved: attempt.placeRemoved?.reason ?? null, ignoredNew: attempt.ignoredNew ?? null,
        })),
      };
    };
    record('recovered-delegations', { kind: 'snapshot', sessionId, delegationIds: [D2, D3], result: 'read-delegation' }, { settled: recovery.settled, D2: await recoveredShape(D2), D3: await recoveredShape(D3) });
    record('recovered-places', { kind: 'fs', path: '<dir>/places' }, Object.fromEntries(Object.entries(placeDirs).map(([name, dir]) => [name, existsSync(dir)])));
    record('recovered-queue', { kind: 'snapshot', sessionId, field: 'queue' }, (recovery.last?.queue ?? []).filter(entry => (entry.delivery ?? []).some(id => id === D2 || id === D3))
      .map(entry => ({ kind: 'delivery', delegationIds: entry.delivery, state: entry.state, text: entry.text, heldReason: entry.heldReason ?? null })));

    // a. Delegations after recovery
    await snapshotDelegation('snapshot-before', sessionId);

    // b. Edit the original a.txt and preview its conflict.
    writeFileSync(join(proj, 'a.txt'), 'local\n');
    const viewConflict = await call('view-conflict', view, previewShown);
    const conflictVersion = versionOf(viewConflict);

    // c. Restore a.txt and reproduce the same preview version.
    writeFileSync(join(proj, 'a.txt'), 'one\n');
    const viewClean = await call('view-clean', view, previewShown);
    const cleanVersion = versionOf(viewClean);
    const viewAgain = await session.raw(view);
    record('view-clean-again', view, { sameVersion: versionOf(viewAgain) === cleanVersion, differsFromConflict: cleanVersion !== conflictVersion });

    // d. Try the stale conflict version and a well-formed but incorrect version.
    await call('change-stale-old-version', change(conflictVersion), changeShown, change('<충돌 때 판 번호>'));
    await call('change-stale-wrong-version', change('x'.repeat(64)), changeShown);
    record('files-after-stale', { kind: 'fs', path: '<proj>' }, files());

    // e. Apply the correct version.
    await call('change-apply', change(cleanVersion), changeShown, change('<미리보기 판 번호>'));
    record('files-after-apply', { kind: 'fs', path: '<proj>' }, files());

    // f. Check the preview and delegation after applying.
    await call('view-after-apply', view, previewShown);
    await snapshotDelegation('snapshot-after-apply', sessionId);

    // g. Undo application.
    await call('change-undo', { kind: 'delegation-change', action: 'undo', sessionId, delegationId: DELEGATION }, changeShown);
    record('files-after-undo', { kind: 'fs', path: '<proj>' }, files());
    await snapshotDelegation('snapshot-after-undo', sessionId);

    // g2. Schedule D4 in proj2 with a.txt edited for a conflict, then restore and reschedule for success. Execution follows the response, so wait until it leaves scheduled.
    const files2 = () => { try { return { 'a.txt': readFileSync(join(proj2, 'a.txt'), 'utf8') }; } catch { return { 'a.txt': null }; } };
    const schedule = { kind: 'delegation-change', action: 'schedule-apply', sessionId: sessionId2, delegationId: D4, attemptId: C1 };
    const left = state => itemOf(state, D4)?.mainApply?.state !== 'scheduled';
    writeFileSync(join(proj2, 'a.txt'), 'local\n');
    await call('schedule-apply-conflict', schedule, changeShown);
    const scheduledConflict = await waitSnapshot(sessionId2, left);
    if (!scheduledConflict.settled) stalled.push('schedule-apply-conflict');
    record('main-apply-conflict', { kind: 'snapshot', sessionId: sessionId2 }, { settled: scheduledConflict.settled, mainApply: applyShown(itemOf(scheduledConflict.last, D4)), files: files2() });
    writeFileSync(join(proj2, 'a.txt'), 'one\n');
    await call('schedule-apply-clean', schedule, changeShown);
    const scheduledClean = await waitSnapshot(sessionId2, left);
    if (!scheduledClean.settled) stalled.push('schedule-apply-clean');
    const cleanItem = itemOf(scheduledClean.last, D4);
    record('main-apply-clean', { kind: 'snapshot', sessionId: sessionId2 }, {
      settled: scheduledClean.settled, mainApply: applyShown(cleanItem),
      outcome: cleanItem?.write?.outcome ? { kind: cleanItem.write.outcome.kind, attemptId: cleanItem.write.outcome.attemptId ?? null, by: cleanItem.write.outcome.by ?? null } : null,
      files: files2(),
    });

    // h. Stop the backend and read delegation outcomes, operations and copy presence from SQLite.
    await session.close();
    {
      const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
        assert.ok(row, '대화 행이 있어야 해');
        const stored = readDelegationsRaw(db, sessionId).find(item => item.id === DELEGATION);
        const write = stored?.write;
        record('stored-write', { kind: 'sqlite', table: 'sessions' }, {
          status: stored?.status ?? null,
          outcome: write?.outcome ? { kind: write.outcome.kind, attemptId: write.outcome.attemptId ?? null, by: write.outcome.by ?? null, opIsListed: (write.ops ?? []).some(op => op.id === write.outcome.opId) } : null,
          ops: (write?.ops ?? []).map(op => ({
            kind: op.kind, stage: op.stage, attemptId: op.attemptId, by: op.by ?? null, undoesListedOp: op.undoOf === undefined ? null : (write.ops ?? []).some(other => other.id === op.undoOf),
            files: (op.files ?? []).map(file => ({ path: file.path, action: file.action, result: file.result, reason: file.reason ?? null })),
          })),
          attempts: (write?.attempts ?? []).map(attempt => ({ id: attempt.id, status: attempt.status, hasPlace: attempt.place !== undefined, placeRemoved: attempt.placeRemoved?.reason ?? null })),
        });
        // For recovered D2 and D3 and scheduled D4, check status, candidate copy presence, deletion reasons and main application schedule state.
        const storedOf = (id, delegationId) => {
          const found = db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
          assert.ok(found, `대화 행이 있어야 해: ${id}`);
          return readDelegationsRaw(db, id).find(item => item.id === delegationId);
        };
        record('stored-others', { kind: 'sqlite', table: 'sessions' }, [['D2', sessionId, D2], ['D3', sessionId, D3], ['D4', sessionId2, D4]].map(([name, owner, delegationId]) => {
          const other = storedOf(owner, delegationId);
          return {
            delegation: name, status: other?.status ?? null, mainApply: other?.mainApply?.state ?? null,
            attempts: (other?.write?.attempts ?? []).map(attempt => ({ id: attempt.id, status: attempt.status, hasPlace: attempt.place !== undefined, placeRemoved: attempt.placeRemoved?.reason ?? null })),
          };
        }));
      } finally { db.close(); }
    }

    assert.deepEqual(stalled, [], '기다림이 끝까지 안 풀린 단계');
    session.assertTimes();
    checkBaseline('I5-write-apply', { steps: session.steps });
  });
});
