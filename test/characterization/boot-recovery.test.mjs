// Seed SQLite with turns, delegations and queued items left at shutdown, restart the backend and record startup recovery changes.
// Seed five turns rows covering running+pending, running+sent, waiting-approval(sent), stopping(sent) and a completed control.
// Session record delegations include three commands (completed result file, disconnect result file, no file and missing PID), one research engine worker,
// exit notification (interrupted, app-exit, restartNotice), correction notification (deliveredTurnId and correctedAt), correction marker removal (correctedAt alone)
// and two scheduled main applications. On boot, 'main' stays and runs, while 'user' becomes 'auto', runs and fails.
// After restart, checkUnknownCommands may update reasons asynchronously. Poll briefly until two consecutive delegation samples match, up to 5 seconds.
// Record turn id, status, progress, progressI18n key, error, errorI18n key, interruption, dispatch, session lock reason, selected delegation fields without timestamps and shownQueue.
// Close the idle backend and reread the same SQLite fields to check persistence. Record observed behavior without assuming an outcome.
// Without a fake engine or send requests, this test omits draining recovered queue items into real turns.
// write-apply.test.mjs covers running write delegation recovery, including resuming operations and candidates.
// In store.ts, readDelegations and validQueue enforce storage shapes. Only mode 'write' retains mainApply on load.
// Use completed write delegations with minimal write fields (root, git, scopeRel, startRel, attemptsRequested and one attempt) for both schedules to bypass write recovery.
// Commands require command, timeoutMinutes and an absolute outputFile and exclude engine and model. Engine workers require engine and model (MODEL_NAME).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { injectDelegations, readDelegationsRaw } from './harness/delegations.mjs';
import { syncTurnDetails } from './harness/tables.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const GONE_PID = 2147483000;
const TURNS = { pending: uid(401), sent: uid(402), approval: uid(403), stopping: uid(404), done: uid(405) };
const D = {
  cmdDone: uid(501), cmdDisconnect: uid(502), cmdGone: uid(503), worker: uid(504), exitNotice: uid(505),
  correctNotice: uid(506), correctClear: uid(507), applyMain: uid(508), applyUser: uid(509),
};
const DELIVERED_TURN = uid(411);
const ATTEMPT_A = uid(601);
const ATTEMPT_B = uid(602);
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('I7 기동 복구', async () => {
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
    const wireShown = (wire) => (wire ? { key: wire.key ?? null, args: wire.args ?? null } : null);
    const keyOf = (wire) => wire?.key ?? null;
    // Record selected turn fields, using null for missing values.
    const shownTurns = (turns) => Object.values(TURNS).map(id => {
      const turn = (turns ?? []).find(item => item.id === id);
      return turn ? {
        id: turn.id, status: turn.status ?? null, progress: turn.progress ?? null, progressI18n: keyOf(turn.progressI18n),
        error: turn.error ?? null, errorI18n: keyOf(turn.errorI18n), interruption: turn.interruption ?? null, dispatch: turn.dispatch ?? null,
      } : { id, missing: true };
    });
    // Record selected delegation fields without timestamps. Keep only a boolean for correction status.
    const shownDelegations = (delegations) => Object.values(D).map(id => {
      const item = (delegations ?? []).find(entry => entry.id === id);
      return item ? {
        id: item.id, mode: item.mode ?? null, status: item.status ?? null, interruption: item.interruption ?? null,
        unknownReason: item.unknownReason ?? null, unknownReasonI18n: wireShown(item.unknownReasonI18n), unknownProcess: item.unknownProcess ?? null,
        restartNotice: item.restartNotice ?? null, restartQueued: item.restartQueued ?? null, hasCorrection: item.correctedAt !== undefined,
        mainApply: item.mainApply ? { state: item.mainApply.state ?? null, by: item.mainApply.by ?? null, attempt: item.mainApply.attempt ?? null } : null,
        result: item.result ?? null, exitCode: item.exitCode ?? null,
      } : { id, missing: true };
    });
    const shownQueue = (queue) => (queue ?? []).map(item => ({
      text: item.text ?? null,
      state: item.state ?? null,
      heldReason: item.heldReason ?? null,
      heldReasonI18n: wireShown(item.heldReasonI18n),
      delivery: item.delivery ? [...item.delivery].sort() : null,
    }));

    // Register turn and delegation aliases in fixed order so response order cannot affect numbering.
    for (const id of [...Object.values(TURNS), ...Object.values(D), DELIVERED_TURN, ATTEMPT_A, ATTEMPT_B]) session.normalizer.text(id);

    // 1. Setup.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    session.normalizer.text(sessionId);

    // 2. Close the backend and edit SQLite.
    await session.close();
    const outDir = join(session.directory, 'char-cmd');
    mkdirSync(outDir, { recursive: true });
    const output = (name) => join(outDir, name);
    const supervisor = { pid: GONE_PID };
    const command = (id, name, extra = {}) => ({
      id, turnId: TURNS.sent, mode: 'command', directory: projectPath, task: `명령 ${name}`, command: `echo ${name}`, timeoutMinutes: 5,
      status: 'running', createdAt: iso(10), outputFile: output(`${name}.out`), supervisor, ...extra,
    });
    const resultFile = (id, extra) => ({ code: 0, signal: null, reaped: true, truncated: false, finishedAt: iso(20), stopReason: null, tail: '끝', delegationId: id, attempt: 1, ...extra });
    const writeResult = (item, body) => writeFileSync(`${item.outputFile}.result.json`, JSON.stringify(body));
    const worker = (id, extra = {}) => ({
      id, turnId: TURNS.sent, mode: 'research', engine: 'codex', model: 'char-model', directory: projectPath, task: '조사 작업',
      status: 'running', createdAt: iso(11), timeoutMinutes: 30, ...extra,
    });
    const writeDelegation = (id, attemptId, mainApply) => ({
      id, turnId: TURNS.done, mode: 'write', engine: 'claude', model: 'char-model', directory: projectPath, task: '쓰기 위임',
      status: 'completed', createdAt: iso(12), completedAt: iso(13), result: '쓰기 위임 결과', deliveredTurnId: DELIVERED_TURN,
      write: { root: projectPath, git: false, scopeRel: '', startRel: '', attemptsRequested: 1,
        attempts: [{ id: attemptId, index: 1, engine: 'claude', model: 'char-model', status: 'completed', startedAt: iso(12), completedAt: iso(13) }] },
      mainApply,
    });
    const cmdDone = command(D.cmdDone, 'done', { attempt: 1 });
    const cmdDisconnect = command(D.cmdDisconnect, 'disconnect', { attempt: 1 });
    const cmdGone = command(D.cmdGone, 'gone');
    writeResult(cmdDone, resultFile(D.cmdDone));
    writeResult(cmdDisconnect, resultFile(D.cmdDisconnect, { code: null, signal: 'SIGHUP', stopReason: 'disconnect', tail: '' }));

    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
      assert.ok(row, '대화 행이 있어야 해');
      const turn = (id, status, extra = {}) => ({ id, prompt: `요청 ${status}`, status, reply: '', progress: '', usage: null, createdAt: iso(1), attachments: [], ...extra });
      const turns = [
        turn(TURNS.pending, 'running', { dispatch: 'pending' }),
        turn(TURNS.sent, 'running', { dispatch: 'sent', dispatchedAt: iso(2) }),
        turn(TURNS.approval, 'waiting-approval', { dispatch: 'sent', dispatchedAt: iso(3) }),
        turn(TURNS.stopping, 'stopping', { dispatch: 'sent', dispatchedAt: iso(4) }),
        turn(TURNS.done, 'completed', { dispatch: 'sent', dispatchedAt: iso(5), completedAt: iso(6), reply: '끝난 답' }),
      ];
      const insert = db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)');
      turns.forEach((item, position) => insert.run(sessionId, position, item.id, JSON.stringify(item)));
      syncTurnDetails(db);
      const delegations = [
        cmdDone, cmdDisconnect, cmdGone,
        worker(D.worker),
        worker(D.exitNotice, { status: 'interrupted', interruption: 'app-exit', restartNotice: true, completedAt: iso(14) }),
        worker(D.correctNotice, { status: 'completed', result: '정정 결과', completedAt: iso(15), deliveredTurnId: DELIVERED_TURN, correctedAt: iso(16) }),
        worker(D.correctClear, { status: 'completed', result: '거둘 결과', completedAt: iso(17), correctedAt: iso(18) }),
        writeDelegation(D.applyMain, ATTEMPT_A, { attempt: 1, at: iso(19), state: 'scheduled', by: 'main' }),
        writeDelegation(D.applyUser, ATTEMPT_B, { attempt: 1, at: iso(19), state: 'scheduled', by: 'user' }),
      ];
      injectDelegations(db, sessionId, delegations);
    } finally { db.close(); }

    // 3. Restart and poll for two matching consecutive delegation samples before recording (5-second limit).
    await session.start();
    const request = { kind: 'snapshot', sessionId };
    let value = must(await session.raw(request), 'snapshot-first');
    let settled = false;
    {
      let previous = JSON.stringify(shownDelegations(value.session?.delegations));
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        await sleep(100);
        value = must(await session.raw(request), 'snapshot-poll');
        const current = JSON.stringify(shownDelegations(value.session?.delegations));
        if (current === previous) { settled = true; break; }
        previous = current;
      }
    }
    const summary = (value.sessions ?? []).find(item => item.id === sessionId);
    record('boot-turns', request, {
      sessionLockReason: value.sessionLockReason ?? null,
      summary: summary ? { lockedReason: summary.lockedReason ?? null, lockedReasonI18n: wireShown(summary.lockedReasonI18n) } : null,
      turns: shownTurns(value.session?.turns),
    });
    record('boot-delegations', request, { settled, delegations: shownDelegations(value.session?.delegations) });
    record('boot-queue', request, { queue: shownQueue(value.session?.queue) });

    // 4. Read the same SQLite fields after idle shutdown.
    await session.close();
    {
      const db2 = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const row = db2.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
        assert.ok(row, '대화 행이 있어야 해');
        const stored = JSON.parse(String(row.record));
        const turnRows = db2.prepare('SELECT record FROM turns WHERE session_id=? ORDER BY position').all(sessionId).map(item => JSON.parse(String(item.record)));
        const storedRequest = { table: 'sessions,turns', sessionId };
        record('stored-turns', storedRequest, { turns: shownTurns(turnRows) });
        record('stored-delegations', storedRequest, { delegations: shownDelegations(readDelegationsRaw(db2, sessionId)) });
        record('stored-queue', storedRequest, { queue: shownQueue(stored.queue) });
      } finally { db2.close(); }
    }

    // 5. Check timestamps and baseline.
    session.assertTimes();
    checkBaseline('I7-boot-recovery', { steps: session.steps });
  });
});
