// Record stop and stop-delegation responses on paths that need no engine.
// 1. Stop an idle session and check turn count. 2. Stop a valid but missing session ID. 3. Reject stop-delegation for a missing ID.
// 4. Seed a completed delegation, check rejections with matching and different session IDs and record its state and survival across restart.
// 5. Send with an attachment and immediately stop. Record both responses, turn count and whether a fresh send fails readiness checks without cancellation.
// Without an engine, exclude active stops (stopping, approval expiry and browser cancellation), pre-send withdrawal after readiness and live delegation cancellation requiring delegationRuns.
// Step 5 is timing-sensitive. In repeated runs the engine readiness failure preceded the cancellation flag,
// so the overlapping send failed on the configured executable path and stop had no effect. Pre-send cancellation remains untested here.
// Edit SQLite sessions and turns while stopped and restart. Store delegations and pendingAttachments in sessions.record.
// Keep only response keys, statuses and counts, omitting timestamps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { injectDelegations, readDelegationsRaw } from './harness/delegations.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const MISSING_SESSION = uid(900);
const MISSING_DELEGATION = uid(402);
const DELEGATION = uid(401);
const TURN = uid(301);
const ATTACHMENT = uid(351);
const SEND_1 = uid(501); const SEND_2 = uid(502);

test('I4 중단 요청(엔진 없는 길)', async () => {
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
    const failure = (response) => ({ error: response.error, code: response.code ?? null, i18n: response.i18n ?? null, rejectedSend: response.rejectedSend ?? null });
    const shownOf = (response) => response.error !== undefined ? failure(response) : {
      accepted: true,
      turnCount: response.value?.session?.turns?.length ?? null,
      queueCount: response.value?.session?.queue?.length ?? 0,
      pendingAttachmentCount: response.value?.session?.pendingAttachments?.length ?? 0,
      delegations: (response.value?.session?.delegations ?? []).map(item => ({ id: item.id, mode: item.mode, status: item.status })),
    };
    const call = async (label, request) => {
      const response = await session.raw(request);
      record(label, request, shownOf(response));
      return response;
    };

    // Set up a workspace, project and two sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const sessionId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');
    const otherId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session-other').session?.id;
    assert.equal(typeof otherId, 'string', 'create-session-other');

    // 1. Stop an idle session.
    await call('stop-idle', { kind: 'stop', sessionId });
    await call('snapshot-after-stop-idle', { kind: 'snapshot', sessionId });

    // 2. Stop a missing session ID.
    await call('stop-missing-session', { kind: 'stop', sessionId: MISSING_SESSION });

    // 3. Call stop-delegation with a missing ID.
    await call('stop-delegation-missing', { kind: 'stop-delegation', sessionId, delegationId: MISSING_DELEGATION });

    // Prepare steps 4 and 5 by stopping the backend and adding a completed delegation, one turn and one pending attachment to the first session.
    const attachedPath = join(work, 'proj', '자료.txt');
    const body = '첨부할 자료\n';
    writeFileSync(attachedPath, body);
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      assert.ok(db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId), '대화 행이 있어야 해');
      const delegation = { id: DELEGATION, turnId: TURN, mode: 'research', engine: 'codex', model: 'char-model', directory: projectPath,
        task: '조사해 줘', status: 'completed', createdAt: iso(1), completedAt: iso(2), result: '조사 결과' };
      const pendingAttachments = [{ id: ATTACHMENT, name: '자료.txt', path: realpathSync(attachedPath), mode: 'reference', size: Buffer.byteLength(body), createdAt: iso(3) }];
      injectDelegations(db, sessionId, [delegation]);
      const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
      db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), pendingAttachments }), sessionId);
      const turn = { id: TURN, prompt: '조사 요청', status: 'completed', reply: '', progress: '', usage: null, createdAt: iso(1), completedAt: iso(2), attachments: [] };
      db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)').run(sessionId, 0, TURN, JSON.stringify(turn));
    } finally { db.close(); }
    await session.start();
    await call('state-after-edit', { kind: 'snapshot', sessionId });

    // 4. Try stopping a completed delegation with matching and different session IDs, then check its state.
    await call('stop-delegation-completed-same-session', { kind: 'stop-delegation', sessionId, delegationId: DELEGATION });
    await call('stop-delegation-completed-other-session', { kind: 'stop-delegation', sessionId: otherId, delegationId: DELEGATION });
    await call('snapshot-after-stop-delegation', { kind: 'snapshot', sessionId });
    await call('stop-after-delegation-attempts', { kind: 'stop', sessionId });

    // 5. Try canceling during preparation by sending stop without waiting for the send response.
    {
      const sendRequest = { kind: 'send', sessionId, requestId: SEND_1, text: '첨부를 보낼게', attachmentIds: [ATTACHMENT] };
      const stopRequest = { kind: 'stop', sessionId };
      const sending = session.raw(sendRequest);
      const stopping = session.raw(stopRequest);
      const [sendResponse, stopResponse] = await Promise.all([sending, stopping]);
      record('overlap-send-with-attachment', sendRequest, shownOf(sendResponse));
      record('overlap-stop', stopRequest, shownOf(stopResponse));
    }
    await call('snapshot-after-overlap', { kind: 'snapshot', sessionId });
    await call('send-new-request-after-stop', { kind: 'send', sessionId, requestId: SEND_2, text: '다시 보낼게' });
    await call('snapshot-after-second-send', { kind: 'snapshot', sessionId });

    // Check that the delegation state is also unchanged in SQLite.
    await session.close();
    {
      const db2 = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const stored = readDelegationsRaw(db2, sessionId).map(item => ({ id: item.id, status: item.status, stopReason: item.stopReason ?? null }));
        record('stored-delegations', { kind: 'sqlite', table: 'sessions' }, { delegations: stored });
      } finally { db2.close(); }
    }

    session.assertTimes();
    checkBaseline('I4-stop-paths', { steps: session.steps });
  });
});
