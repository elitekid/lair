// Seed four held entries to track queue-resume, drain and queue-send.
// Insert a held reason, a plain entry, a result referencing a missing delegation and an AI continuation into SQLite. Restart and record the snapshot queue.
// Record the queue from queue-resume and the next snapshot, queue-send for the first remaining entry (error, code, i18n and rejectedSend on failure) and SQLite after shutdown.
// Keep id, text, state, heldReason, heldReasonI18n, delivery, continuation and heldFor without timestamps. Observe whether an unavailable engine returns entries to held.
// No fake engine. Starting a request from drain requires a ready engine, and checking undelivered results requires a delegation record.
// For validQueue in store.ts, use a uid string for continuation instead of a boolean. delivery holds 1 to 50 IDs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const Q1 = uid(131); const Q2 = uid(132); const Q3 = uid(133); const Q4 = uid(134);
const MISSING_DELEGATION = uid(301);
const CONTINUATION_ID = uid(311);

test('I6 대기열 멈춤', async () => {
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
    // Keep selected fields only, using null for missing values and omitting timestamps.
    const shownQueue = (queue) => (queue ?? []).map(item => ({
      id: item.id ?? null,
      text: item.text ?? null,
      state: item.state ?? null,
      heldReason: item.heldReason ?? null,
      heldReasonI18n: item.heldReasonI18n ? { key: item.heldReasonI18n.key ?? null, args: item.heldReasonI18n.args ?? null } : null,
      delivery: item.delivery ?? null,
      continuation: item.continuation ?? null,
      heldFor: item.heldFor ?? null,
    }));

    let sessionId = '';

    // 1. Set up the queue.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    sessionId = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session').session?.id;
    assert.equal(typeof sessionId, 'string', 'create-session');

    // 2. Stop the backend and insert four held entries.
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
      assert.ok(row, '대화 행이 있어야 해');
      const queue = [
        { id: Q1, text: '첫 대기', createdAt: iso(10), state: 'held', heldReason: '중지해서 멈춰 뒀어.', heldReasonI18n: { key: 'wireWork.held.stopped' } },
        { id: Q2, text: '둘째 대기', createdAt: iso(11), state: 'held' },
        { id: Q3, text: '', createdAt: iso(12), state: 'held', delivery: [MISSING_DELEGATION] },
        { id: Q4, text: '이어 갈 지시', createdAt: iso(13), state: 'held', continuation: CONTINUATION_ID },
      ];
      db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), queue }), sessionId);
    } finally { db.close(); }

    // 3. Restart and record the queue.
    await session.start();
    {
      const request = { kind: 'snapshot', sessionId };
      const value = must(await session.raw(request), 'snapshot-after-edit');
      record('queue-after-edit', request, { queue: shownQueue(value.session?.queue) });
    }

    // 4. Record the queues from queue-resume and the next snapshot.
    let remaining = [];
    {
      const request = { kind: 'queue-resume', sessionId };
      const response = await session.raw(request);
      if (response.error !== undefined) record('queue-resume', request, failure(response));
      else {
        remaining = response.value?.session?.queue ?? [];
        record('queue-resume', request, { queue: shownQueue(remaining) });
      }
    }
    {
      const request = { kind: 'snapshot', sessionId };
      const value = must(await session.raw(request), 'snapshot-after-resume');
      record('queue-after-resume', request, { queue: shownQueue(value.session?.queue) });
      remaining = value.session?.queue ?? remaining;
    }

    // 5. Call queue-send with the first remaining ID or Q1 if empty and record the response.
    {
      const itemId = remaining[0]?.id ?? Q1;
      const request = { kind: 'queue-send', sessionId, itemId };
      const response = await session.raw(request);
      record('queue-send-first', request, response.error !== undefined ? failure(response)
        : { queue: shownQueue(response.value?.session?.queue) });
    }

    // 6. Stop the backend and read the SQLite queue.
    await session.close();
    {
      const db2 = new DatabaseSync(join(session.directory, 'lair.sqlite'));
      try {
        const row = db2.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
        assert.ok(row, '대화 행이 있어야 해');
        const stored = JSON.parse(String(row.record));
        session.steps.push({
          step: 'stored-queue',
          request: session.normalizer.normalize({ table: 'sessions', sessionId }, 'stored-queue.request'),
          response: session.normalizer.normalize({ queue: shownQueue(stored.queue) }, 'stored-queue'),
        });
      } finally { db2.close(); }
    }

    // 7. Check timestamps and baseline.
    session.assertTimes();
    checkBaseline('I6-queue-drain', { steps: session.steps });
  });
});
