// Record approvals, refusals and settlement when restore leaves pendingTrash and the UI requests and reports trash moves. No fake engine.
// Create a workspace, non-Git proj directory and session. Stop the backend and use SessionStore and CheckpointVault to capture service-compatible checkpoints.
//   Start with a.txt and sub/w.txt only. Add x.txt, y.txt and z.txt and save a completed request with checkpoint fields key, dir, before and after.
//   Restore schedules all three additions for trash because the target lacks them. Restart the backend and record each exchange.
// Record restore-plan and restore-run including pendingTrash, stage and pending results.
//   Edit x.txt and observe project-files trash (restoreOp) rejection, then approvals for y.txt (trash fields) and z.txt.
//   Check refusals for the wrong directory, an unrelated path and a missing operation ID.
//   Send one restore-trashed request as the UI does, with unchanged trashed and reason for x, the desktop Korean rejection for y and trashed true for z.
//   Reread via restore-run with the same requestId (no separate query), repeat restore-trashed and retry trash after completion.
//   Check the session snapshot restore entry, stop the backend and read stage and results directly from SQLite restore_ops.
// Delete z.txt directly because the desktop main process handles real moves and trashed true means the file is already gone.
//   This keeps the settle-to-finish snapshot and subsequent file state realistic. Leave x.txt and y.txt in place.
// Alias operation and session IDs, keep { type, length, hex } for version hashes, check numeric dev and ino, hash equality against known content, size and type, and mask paths with <root>.
// Cover pendingTrash, results, checkTrash refusals (changed, wrong directory, unrelated file or no pending operation), approvals and restore-trashed messages for changes, move failures with reasons and success.
//   Check rereads, duplicate reports, retry rejection, session restore entries and stored operations.
// Exclude real moves, desktop dev, ino and content hash rechecks in src/desktop/main.ts, the two-minute timeout without notification and late reports updating unknown results and snapshots.
//   Also exclude unknown: true results, restore-ui.ts itself, phone and remote paths.
// Record response error and code. Assert only setup failures in checkpoints, planning or missing deletion candidates during execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const { SessionStore, CheckpointVault } = createRequire(import.meta.url)('../../dist/char/write-fixture.cjs');

const TURN = '22222222-2222-4222-8222-222222222222';
const NO_SUCH_OP = '99999999-9999-4999-8999-999999999999';
const REQUEST_ID = 'z4-restore-run-0001';
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
// Known contents of the three deletion targets in the pre-restore snapshot and post-request snapshot, used to verify approval hashes.
const CONTENT = { 'x.txt': 'x-original\n', 'y.txt': 'y-original\n', 'z.txt': 'z-original\n' };
const sha256 = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
// Korean desktopSystem.trash.changed message from src/desktop/main.ts for a failed check immediately before moving
const DESKTOP_CHANGED = '그사이 바뀌었습니다.';

test('Z4 되돌리기 휴지통 거절', async () => {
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
    const hashShape = (hash) => ({ type: typeof hash, length: typeof hash === 'string' ? hash.length : null, hex: typeof hash === 'string' && /^[0-9a-f]+$/.test(hash) });
    const call = async (label, request, shownOf, shownRequest = request) => {
      const response = await session.raw(request);
      record(label, shownRequest, shownOf(response));
      return response;
    };
    // Plan items and version hash shape
    const planShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        ok: value.ok, reason: value.reason ?? null, kind: value.kind, hasTurnId: value.turnId !== undefined, hash: hashShape(value.hash),
        items: (value.items ?? []).map(item => ({ path: item.path, group: item.group, wouldDo: item.wouldDo ?? null, reason: item.reason ?? null })),
        otherSessions: value.otherSessions ?? null,
      };
    };
    // Stage, counts, per-file results and deletion list for execution, settlement and rereads
    const runShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      return {
        opId: value.opId, kind: value.kind, stage: value.stage, wrote: value.wrote, trashed: value.trashed, skipped: value.skipped, unknown: value.unknown ?? null,
        error: value.error ?? null, results: (value.results ?? []).map(item => ({ path: item.path, action: item.action, outcome: item.outcome, reason: item.reason ?? null })),
        pendingTrash: value.pendingTrash ?? null,
      };
    };
    // project-files trash returns trashed and reason on refusal or approval fields on success (only shapes for dev, ino and hash).
    const trashShown = (response) => {
      if (response.error !== undefined) return failure(response);
      const value = response.value ?? {};
      const trash = value.trash;
      return {
        keys: Object.keys(value).sort(), trashed: value.trashed ?? null, reason: value.reason ?? null,
        trash: trash ? {
          abs: trash.abs, parentReal: trash.parentReal, devIsNumber: typeof trash.dev === 'number', inoIsNumber: typeof trash.ino === 'number',
          expect: trash.expect ? { size: trash.expect.size, kind: trash.expect.kind, sha256Shape: hashShape(trash.expect.sha256) } : null,
        } : null,
      };
    };
    const trashRequest = (folder, path, restoreOp) => ({ kind: 'project-files', action: { kind: 'trash', folder, path, ...(restoreOp !== undefined ? { restoreOp } : {}) } });

    // 1. Create the workspace, non-Git proj directory and session.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const proj = realpathSync(join(work, 'proj'));
    mkdirSync(join(proj, 'sub'));
    writeFileSync(join(proj, 'a.txt'), 'keep\n');
    writeFileSync(join(proj, 'sub', 'w.txt'), 'sub-keep\n');
    must(await session.raw({ kind: 'add-project', path: proj }), 'add-project');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath: proj, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    // Aliases follow encounter order. Assign session and request aliases first in a consistent order.
    for (const id of [sessionId, TURN]) session.normalizer.text(id);
    await session.close();

    // 2. With the backend stopped, capture service-compatible before and after checkpoints and save the request in the session.
    const store = new SessionStore(session.directory, { upgrade: false });
    const vault = new CheckpointVault(session.directory, store);
    try {
      const before = await vault.snapshot({ key: proj, dir: proj, sessionId, turnId: TURN, stage: 'before' });
      assert.equal(before.ok, true, `앞 스냅숏: ${before.reason}`);
      for (const [name, text] of Object.entries(CONTENT)) writeFileSync(join(proj, name), text);
      const after = await vault.snapshot({ key: proj, dir: proj, sessionId, turnId: TURN, stage: 'after' });
      assert.equal(after.ok, true, `뒤 스냅숏: ${after.reason}`);
      assert.deepEqual(after.record.changes.map(change => `${change.status[0]}:${change.path}`).sort(), ['A:x.txt', 'A:y.txt', 'A:z.txt'], '요청이 더한 파일');
      const sessions = store.load();
      const target = sessions.get(sessionId);
      assert.ok(target, '대화가 있어야 해');
      target.turns.push({
        id: TURN, prompt: '파일 셋을 더해 줘', status: 'completed', reply: '', progress: '', usage: null, createdAt: iso(1), completedAt: iso(2), attachments: [],
        checkpoint: { key: proj, dir: proj, before: before.record.id, after: after.record.id },
      });
      store.save(target);
    } finally { store.close(); }

    // 3. Restart the backend and record each step.
    await session.start();
    const filesNow = () => Object.fromEntries(['a.txt', 'x.txt', 'y.txt', 'z.txt'].map(name => {
      try { return [name, readFileSync(join(proj, name), 'utf8')]; } catch { return [name, null]; }
    }));

    // a. Plan deletions for the three files absent from the pre-request target but present now.
    const plan = await call('plan', { kind: 'restore-plan', sessionId, turnId: TURN }, planShown);
    const planValue = must(plan, 'restore-plan');
    assert.equal(planValue.ok, true, `계획: ${planValue.reason}`);
    assert.deepEqual(planValue.items.map(item => `${item.group}:${item.path}`), ['trash:x.txt', 'trash:y.txt', 'trash:z.txt'], '계획의 지움 항목');

    // b. Execution returns writing with pendingTrash and pending deletions, holding the lock until trash results arrive.
    const runRequest = { kind: 'restore-run', sessionId, turnId: TURN, requestId: REQUEST_ID, planHash: planValue.hash, overwrite: [] };
    const run = await call('run', runRequest, runShown, { ...runRequest, planHash: '<계획 판 해시>' });
    const runValue = must(run, 'restore-run');
    assert.ok(runValue.pendingTrash?.length, `지울 파일이 pendingTrash 로 나와야 해: ${JSON.stringify(runValue)}`);
    const opId = runValue.opId;
    const folder = runValue.pendingTrash[0].folder;
    record('files-after-run', { kind: 'fs', path: '<proj>' }, filesNow());

    // c. Edit x.txt after execution. Its contents differ from the pre-restore snapshot, so reuse the refusal's trashed and reason as the UI result.
    writeFileSync(join(proj, 'x.txt'), 'x-changed-after-run\n');
    const refusedX = await call('trash-x-changed', trashRequest(folder, 'x.txt', opId), trashShown);
    const resultX = { path: 'x.txt', trashed: refusedX.value?.trashed === true, ...(refusedX.value?.reason !== undefined ? { reason: refusedX.value.reason } : {}) };

    // d. Unchanged y.txt passes. Compare the approved content hash with the known hash.
    const approvedY = await session.raw(trashRequest(folder, 'y.txt', opId));
    const expectY = approvedY.value?.trash?.expect;
    record('trash-y-approved', trashRequest(folder, 'y.txt', opId), {
      ...trashShown(approvedY),
      expectMatchesContent: expectY ? expectY.sha256 === sha256(CONTENT['y.txt']) && expectY.size === Buffer.byteLength(CONTENT['y.txt']) : null,
    });
    // Simulate a desktop refusal during the final check before moving.
    const resultY = { path: 'y.txt', trashed: false, reason: DESKTOP_CHANGED };

    // e. z.txt passes. Delete it directly to match the successful move reported by the UI.
    const approvedZ = await session.raw(trashRequest(folder, 'z.txt', opId));
    const expectZ = approvedZ.value?.trash?.expect;
    record('trash-z-approved', trashRequest(folder, 'z.txt', opId), {
      ...trashShown(approvedZ),
      expectMatchesContent: expectZ ? expectZ.sha256 === sha256(CONTENT['z.txt']) && expectZ.size === Buffer.byteLength(CONTENT['z.txt']) : null,
    });
    rmSync(join(proj, 'z.txt'));
    const resultZ = { path: 'z.txt', trashed: true };

    // f. Check other refusals for the wrong directory, an unrelated file and a missing operation ID with no pending work.
    await call('trash-other-folder', trashRequest(join(proj, 'sub'), 'w.txt', opId), trashShown);
    await call('trash-not-pending-file', trashRequest(folder, 'a.txt', opId), trashShown);
    await call('trash-unknown-op', trashRequest(folder, 'y.txt', NO_SUCH_OP), trashShown);

    // g. Submit all three results in one restore-trashed request as the UI does.
    const settleRequest = { kind: 'restore-trashed', opId, results: [resultX, resultY, resultZ] };
    await call('restore-trashed', settleRequest, runShown);
    record('files-after-settle', { kind: 'fs', path: '<proj>' }, filesNow());

    // h. Repeating restore-run with the same requestId returns the stored result without pendingTrash.
    await call('run-again-same-request', runRequest, runShown, { ...runRequest, planHash: '<계획 판 해시>' });
    // Duplicate reports leave the completed operation unchanged because no results are unknown.
    await call('restore-trashed-again', { kind: 'restore-trashed', opId, results: [{ path: 'y.txt', trashed: true }] }, runShown);
    // Further trash requests fail because the operation is no longer pending.
    await call('trash-after-done', trashRequest(folder, 'y.txt', opId), trashShown);
    const state = (await session.raw({ kind: 'snapshot', sessionId })).value?.session;
    record('snapshot-restores', { kind: 'snapshot', sessionId, field: 'restores' }, (state?.restores ?? []).map(mark => ({
      id: mark.id, kind: mark.kind, stage: mark.stage, wrote: mark.wrote, trashed: mark.trashed, skipped: mark.skipped, unknown: mark.unknown ?? null,
    })));

    // i. Stop the backend and read the operation from SQLite restore_ops.
    await session.close();
    {
      const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const rows = db.prepare('SELECT request_id, session_id, stage, record FROM restore_ops ORDER BY seq').all();
        assert.ok(rows.length >= 1, '작업 기록 행이 있어야 해');
        record('stored-restore-ops', { kind: 'sqlite', table: 'restore_ops' }, rows.map(row => {
          const stored = JSON.parse(String(row.record));
          return {
            id: stored.id, requestId: row.request_id, rowStage: row.stage, kind: stored.kind, stage: stored.stage, error: stored.error ?? null,
            hasBefore: stored.before !== undefined, hasAfter: stored.after !== undefined, hasLate: stored.late !== undefined, targetIsCheckpoint: typeof stored.target === 'string',
            results: (stored.results ?? []).map(item => ({ path: item.path, action: item.action, outcome: item.outcome, reason: item.reason ?? null })),
          };
        }));
      } finally { db.close(); }
    }
    record('files-final', { kind: 'fs', path: '<proj>' }, { ...filesNow(), zExists: existsSync(join(proj, 'z.txt')) });

    session.assertTimes();
    checkBaseline('Z4-restore-trash-refusal', { steps: session.steps });
  });
});
