// Record how handleSendBeforeEngine detects repeated send IDs before engine readiness checks.
// Without trusted IDs, vary text and attachment IDs for a recorded request (TA), merged fragment (MB1), merged request (TB), queued request (Q1) and steering (SC1).
// Also record new IDs and preparedRequestId. Requests requiring execution fail readiness checks because there is no fake engine.
// Restart with hostContext, call prepare-send and discard-prepared, edit SQLite receipts and query request-receipt. Cover retries, changed text, discarded requests and mismatched receipts.
// Finally record retry-save storage without a pending result.
// Retrying an in-process save failure requires an actual execution result pending persistence, which needs an engine.
// Edit SQLite sessions, turns and request_receipts while stopped and restart. Keep response keys and statuses without timestamps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const TA = uid(101); const TB = uid(102); const TC = uid(103);
const MB1 = uid(111); const MB2 = uid(112);
const SC1 = uid(121);
const Q1 = uid(131);
const NEW_ID = uid(141);
const OTHER_ATTACHMENT = uid(151);
const R1 = uid(201); const R2 = uid(202); const R3 = uid(203);
const HOST_ID = '5c0a1f3e-8d2b-4a6c-9e47-0b1d2c3e4f50';

test('I3 같은 요청 번호 판정', async () => {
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

    let sessionId = '';
    const send = async (label, fields) => {
      const request = { kind: 'send', sessionId, ...fields };
      const response = await session.raw(request);
      const value = response.value;
      record(label, request, response.error !== undefined ? failure(response)
        : { accepted: true, turnCount: value?.session?.turns?.length ?? null, queueCount: value?.session?.queue?.length ?? 0 });
    };
    // Keep receipt status fields only, omitting timestamps and hashes.
    const receipt = async (label, requestId) => {
      const request = { kind: 'request-receipt', sessionId, requestId };
      const response = await session.raw(request);
      record(label, request, response.error !== undefined ? failure(response) : { state: response.value?.state ?? null });
    };

    // 1. Set up the session.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    sessionId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');

    // 2. Stop the backend and insert three turns and a queued request.
    const turnOf = (n, extra = {}) => ({ id: uid(n), prompt: '요청', status: 'completed', reply: '', progress: '', usage: null,
      createdAt: iso(n), completedAt: iso(n + 1), attachments: [], ...extra });
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
      assert.ok(row, '대화 행이 있어야 해');
      const queue = [{ id: Q1, text: '대기 요청', createdAt: iso(10), state: 'held' }];
      db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), queue }), sessionId);
      const turns = [
        { ...turnOf(1), id: TA, prompt: '첫 요청' },
        { ...turnOf(3), id: TB, prompt: '합친 요청',
          merged: [{ id: MB1, text: '합친 하나', createdAt: iso(3) }, { id: MB2, text: '합친 둘', createdAt: iso(4) }] },
        { ...turnOf(6), id: TC, prompt: '추가 지시를 받은 요청',
          steers: [{ id: SC1, text: '추가 지시', createdAt: iso(7), status: 'delivered' }] },
      ];
      turns.forEach((turn, position) => db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)')
        .run(sessionId, position, turn.id, JSON.stringify(turn)));
    } finally { db.close(); }
    await session.start();
    {
      const request = { kind: 'snapshot', sessionId };
      const value = must(await session.raw(request), 'snapshot-after-edit');
      record('state-after-edit', request, { turnCount: value.session?.turns?.length ?? null, queueCount: value.session?.queue?.length ?? 0 });
    }

    // 3. Regular request history without trusted IDs
    await send('plain-ta-same-text', { requestId: TA, text: '첫 요청' });
    await send('plain-ta-other-text', { requestId: TA, text: '다른 글' });
    await send('plain-ta-other-attachment', { requestId: TA, text: '첫 요청', attachmentIds: [OTHER_ATTACHMENT] });
    await send('plain-mb1-same-text', { requestId: MB1, text: '합친 하나' });
    await send('plain-mb1-other-text', { requestId: MB1, text: '다른 글' });
    await send('plain-tb-own-id', { requestId: TB, text: '합친 요청' });
    await send('plain-q1-same-text', { requestId: Q1, text: '대기 요청' });
    await send('plain-q1-other-text', { requestId: Q1, text: '다른 글' });
    await send('plain-sc1-same-text', { requestId: SC1, text: '추가 지시' });
    await send('plain-sc1-other-text', { requestId: SC1, text: '다른 글' });
    await send('plain-new-id', { requestId: NEW_ID, text: '새 요청' });
    await send('plain-prepared-request-id-no-host', { requestId: NEW_ID, text: '새 요청', preparedRequestId: R3 });

    // 4. Restart with trusted IDs for receipt checks.
    await session.close();
    await session.start({ hostContext: { hostId: HOST_ID, bootGeneration: 1 } });
    for (const [id, text] of [[R1, '접수 하나'], [R2, '접수 둘'], [R3, '접수 셋']]) {
      const request = { kind: 'prepare-send', sessionId, requestId: id, text };
      const response = await session.raw(request);
      record(`prepare-${text}`, request, response.error !== undefined ? failure(response)
        : { ok: true, hasSession: Boolean(response.value?.session) });
      assert.equal(response.error, undefined, `prepare-send ${text}: ${response.error}`);
    }
    {
      const request = { kind: 'discard-prepared', sessionId, requestIds: [R2] };
      const response = await session.raw(request);
      record('discard-r2', request, response.error !== undefined ? failure(response)
        : { results: (response.value?.results ?? []).map(item => ({ requestId: item.requestId ?? null, state: item.state ?? null, ok: item.ok ?? null })) });
      assert.equal(response.error, undefined, `discard-prepared: ${response.error}`);
    }
    await session.close();
    {
      const db2 = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const changed = db2.prepare('UPDATE request_receipts SET state=?, accepted_at=? WHERE host_id=? AND request_id=?')
          .run('accepted', iso(20), HOST_ID, R1);
        assert.equal(Number(changed.changes), 1, 'R1 접수 행이 있어야 해');
      } finally { db2.close(); }
    }
    await session.start({ hostContext: { hostId: HOST_ID, bootGeneration: 2 } });
    await receipt('receipt-r1', R1);
    await receipt('receipt-r2', R2);
    await receipt('receipt-r3', R3);
    await send('receipt-r1-same-text', { requestId: R1, text: '접수 하나' });
    await send('receipt-r1-other-text', { requestId: R1, text: '다른 글' });
    await send('receipt-r2-discarded-same-text', { requestId: R2, text: '접수 둘' });
    await send('receipt-r3-prepared-other-text', { requestId: R3, text: '다른 글', preparedRequestId: R3 });
    await send('receipt-r3-prepared-same-text', { requestId: R3, text: '접수 셋', preparedRequestId: R3 });
    await send('receipt-ta-same-text-with-host', { requestId: TA, text: '첫 요청' });

    // 5. Call retry-save without results pending persistence.
    {
      const request = { kind: 'retry-save' };
      const response = await session.raw(request);
      record('retry-save-empty', request, response.error !== undefined ? failure(response) : { storage: response.value?.storage ?? null });
    }

    await session.close();
    session.assertTimes();
    checkBaseline('I3-send-same-request', { steps: session.steps });
  });
});
