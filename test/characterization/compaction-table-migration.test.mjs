// Verify user-visible compaction history after reopening format 49 data with a compactions array in session header JSON.
// Reading headers directly and migrating to session_compactions on reopen should yield identical records.
//
// Seed SQLite directly because generating compactions requires an engine.
//   1) Create a workspace, project and sessions A and B through the backend. Close it and construct format 49 data directly.
//      Insert compactions into header JSON, run DROP TABLE IF EXISTS session_compactions and set PRAGMA user_version=49.
//      Insert four completed turns and matching empty format 49 turn_details rows via syncTurnDetails in harness/tables.mjs.
//   2) Session A has four completed turns and 53 compactions, oldest first. Permute IDs by steps of 17 and createdAt by 23 to differ from array order.
//        0 and 1 are old summaries outside the latest 50.
//        10 has a 20,000-character summary, 11 a restart marker, 12 usage and 13 a short summary.
//        20 has a non-UUID id and is filtered on read.
//        40 is a running engine compaction modified by startup recovery.
//        Remaining engine compactions omit kind, include threadId, alternate completed and failed and cycle afterTurnId through turns.
//      Keeping the latest 50 of 52 valid entries drops the first two.
//      Session B has three engine compactions with IDs out of array order.
//   Shapes follow store.ts readCompactions validation.
//
// Record user-visible fields without timestamps.
//   1. Capture ordered snapshot IDs per session with kind, status, afterTurnId, hasSummary and summaryChars. Poll up to 5 seconds for two matching samples because running recovery is asynchronous.
//   2. Use read-compaction for long (length, hash, first 120 characters), short, evicted (first error line on failure) and session B entries.
//   3. Restart the backend and repeat 1 and 2.
//   4. Run delete-session and undo-delete-session for A, restart and repeat 1 and 2.
//
// Only when sqlite_master lists session_compactions, assert outside the baseline that user_version exceeds 49, all headers omit compactions,
// table IDs match the session view without duplicates and seq order matches display order.
// No external HTTP, engine execution or fake engines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { hasCompactionTable } from './harness/compactions.mjs';
import { syncTurnDetails } from './harness/tables.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const TURNS_A = [uid(3001), uid(3002), uid(3003), uid(3004)];
const TURN_B = uid(3101);
const TOTAL_A = 53;
const compactionId = (index) => uid(6000 + ((index * 17) % TOTAL_A));
const MALFORMED_INDEX = 20;
const LONG_INDEX = 10;
const RESTART_INDEX = 11;
const USAGE_INDEX = 12;
const SHORT_INDEX = 13;
const RUNNING_INDEX = 40;
const PRUNED_INDEX = 0;
const LONG_LENGTH = 20000;
const B_IDS = [uid(7003), uid(7001), uid(7002)];

// Repeat Korean, English and newlines deterministically and truncate to exactly length characters.
const LINES = [
  '조사 결과를 정리한다.\n',
  'The quick brown fox jumps over the lazy dog.\n',
  '첫째, 저장된 값은 그대로 읽혀야 한다. ',
  'Second, the text must survive a restart. ',
  '\n\n셋째 줄바꿈 두 번 뒤의 문단이다.\n',
];
const makeText = (seed, length) => {
  let text = `[${seed}]\n`;
  for (let index = 0; text.length < length; index += 1) text += LINES[(index + seed.length) % LINES.length] + `(${index}) `;
  return text.slice(0, length);
};

test('I12 압축 기록 표 이전', async () => {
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
    // Keep up to 120 characters in full. For longer text record length, the first 16 hash characters and the first 120 text characters.
    const brief = (text) => (typeof text !== 'string' ? null
      : text.length <= 120 ? text
        : { length: text.length, sha256: createHash('sha256').update(text).digest('hex').slice(0, 16), head: text.slice(0, 120) });
    const viewOf = (compactions) => (compactions ?? []).map(item => ({
      id: item.id, kind: item.kind ?? null, status: item.status ?? null, afterTurnId: item.afterTurnId ?? null,
      hasSummary: item.hasSummary ?? null, summaryChars: item.summaryChars ?? null,
    }));

    // Register aliases in fixed order so response order cannot affect numbering.
    const idsA = Array.from({ length: TOTAL_A }, (_, index) => (index === MALFORMED_INDEX ? 'not-a-uuid' : compactionId(index)));
    for (const id of [...TURNS_A, TURN_B, ...idsA.filter(id => id !== 'not-a-uuid'), ...B_IDS]) session.normalizer.text(id);

    // 1. Set up a workspace, project and two sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const sessionA = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session-a').session?.id;
    assert.equal(typeof sessionA, 'string', 'create-session-a');
    const sessionB = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model' }), 'create-session-b').session?.id;
    assert.equal(typeof sessionB, 'string', 'create-session-b');
    session.normalizer.text(sessionA);
    session.normalizer.text(sessionB);

    // 2. Close the backend and construct legacy format 49 data.
    await session.close();
    const dbPath = join(session.directory, 'lair.sqlite');
    const engineItem = (id, index, extra = {}) => ({
      id, engine: index % 2 === 0 ? 'codex' : 'claude', threadId: `thread-${index}`, model: 'char-model', afterTurnId: TURNS_A[index % 4],
      status: index % 2 === 0 ? 'completed' : 'failed', createdAt: iso((index * 23) % TOTAL_A), completedAt: iso(((index * 23) % TOTAL_A) + 1),
      ...(index % 2 === 0 ? { preTokens: 9000 + index, postTokens: 1200 + index, durationMs: 3000 + index, summary: `엔진 요약 ${index}` } : { error: `압축 실패 ${index}` }),
      ...extra,
    });
    const summaryItem = (id, index, extra = {}) => ({
      id, kind: 'summary', engine: index % 2 === 0 ? 'codex' : 'claude', model: 'char-model', afterTurnId: TURNS_A[index % 4],
      status: 'completed', createdAt: iso((index * 23) % TOTAL_A), completedAt: iso(((index * 23) % TOTAL_A) + 1),
      source: 'record', coversTurnId: TURNS_A[index % 4], inputTurns: 3, skippedTurns: 0, summary: `넘길 요약 ${index}`,
      ...extra,
    });
    const listA = idsA.map((id, index) => {
      if (index === MALFORMED_INDEX) return engineItem(id, index);
      if (index === PRUNED_INDEX || index === 1) return summaryItem(id, index, { summary: `밀려 빠질 요약 ${index}` });
      if (index === LONG_INDEX) return summaryItem(id, index, { summary: makeText('long-summary', LONG_LENGTH) });
      if (index === RESTART_INDEX) {
        return summaryItem(id, index, {
          threadId: `thread-${index}`,
          restart: { documents: [{ name: 'notes.md', path: join(projectPath, 'notes.md'), source: 'project' }], reason: '새로 시작 시험', next: '이어서 계속해 줘' },
        });
      }
      if (index === USAGE_INDEX) return summaryItem(id, index, { usage: { inputTokens: 1200, cachedInputTokens: 300, outputTokens: 450 }, costUsd: 0.0123 });
      if (index === SHORT_INDEX) return summaryItem(id, index, { summary: '짧은 요약 글' });
      if (index === RUNNING_INDEX) return engineItem(id, index, { status: 'running', completedAt: undefined, summary: undefined, error: undefined, preTokens: undefined, postTokens: undefined, durationMs: undefined });
      return engineItem(id, index);
    });
    const listB = B_IDS.map((id, index) => engineItem(id, index, { afterTurnId: TURN_B, summary: `둘째 대화 요약 ${index}`, status: 'completed', error: undefined }));
    {
      const db = new DatabaseSync(dbPath);
      try {
        const turn = (id, position) => ({
          id, prompt: `요청 ${position}`, status: 'completed', reply: `답 ${position}`, progress: '', usage: null, createdAt: iso(1 + position),
          attachments: [], dispatch: 'sent', dispatchedAt: iso(2 + position), completedAt: iso(3 + position),
        });
        const insert = db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)');
        TURNS_A.forEach((id, position) => insert.run(sessionA, position, id, JSON.stringify(turn(id, position))));
        insert.run(sessionB, 0, TURN_B, JSON.stringify(turn(TURN_B, 0)));
        syncTurnDetails(db);
        // For format 49, embed compactions in header JSON, drop the table and set the version to 49.
        db.exec('DROP TABLE IF EXISTS session_compactions');
        for (const [id, list] of [[sessionA, listA], [sessionB, listB]]) {
          const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
          assert.ok(row, '대화 행이 있어야 해');
          db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), compactions: list }), id);
        }
        db.exec('PRAGMA user_version=49');
      } finally { db.close(); }
    }

    // Poll for two matching consecutive compaction samples for up to 5 seconds.
    const settledView = async (label, sessionId) => {
      const request = { kind: 'snapshot', sessionId };
      let previous = JSON.stringify(viewOf(must(await session.raw(request), `${label}-first`).session?.compactions));
      const deadline = Date.now() + 5000;
      let last = JSON.parse(previous);
      while (Date.now() < deadline) {
        await sleep(100);
        last = viewOf(must(await session.raw(request), `${label}-poll`).session?.compactions);
        const current = JSON.stringify(last);
        if (current === previous) break;
        previous = current;
      }
      return last;
    };
    const showViews = async (label) => {
      const shown = {};
      for (const [name, sessionId] of [['A', sessionA], ['B', sessionB]]) {
        const view = await settledView(`${label}-${name}`, sessionId);
        shown[name] = view;
        record(`${label}-view-${name}`, { kind: 'snapshot', sessionId }, { count: view.length, compactions: view });
      }
      return shown;
    };
    // Read long, short, evicted and other-session summaries via read-compaction.
    const readAll = async (label) => {
      const read = async (sessionId, id) => {
        const response = await session.raw({ kind: 'read-compaction', sessionId, compactionId: id });
        return 'error' in response && response.error !== undefined
          ? { error: String(response.error).split('\n')[0] }
          : { text: brief(response.value?.text) };
      };
      const shown = {
        long: await read(sessionA, compactionId(LONG_INDEX)),
        short: await read(sessionA, compactionId(SHORT_INDEX)),
        pruned: await read(sessionA, compactionId(PRUNED_INDEX)),
        otherSession: await read(sessionB, B_IDS[0]),
      };
      record(label, { kind: 'read-compaction', sessionId: sessionA, compactionIds: [compactionId(LONG_INDEX), compactionId(SHORT_INDEX), compactionId(PRUNED_INDEX), B_IDS[0]] }, shown);
    };
    // With the backend closed and table present, check version, header fields, row IDs and seq order.
    const assertTable = (label, views) => {
      const db = new DatabaseSync(dbPath);
      try {
        if (!hasCompactionTable(db)) return;
        const version = Number(db.prepare('PRAGMA user_version').get().user_version);
        assert.ok(version > 49, `${label}: user_version ${version} 이 49 보다 커야 해`);
        for (const [name, sessionId] of [['A', sessionA], ['B', sessionB]]) {
          const head = JSON.parse(String(db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId).record));
          assert.equal('compactions' in head, false, `${label}: 대화 ${name} 머리에 compactions 칸이 없어야 해`);
          const ids = db.prepare('SELECT id FROM session_compactions WHERE session_id=? ORDER BY seq').all(sessionId).map(row => String(row.id));
          const shown = views[name].map(item => item.id);
          assert.equal(new Set(ids).size, ids.length, `${label}: 대화 ${name} 표에 같은 번호의 행이 겹쳐`);
          assert.deepEqual([...new Set(ids)].sort(), [...new Set(shown)].sort(), `${label}: 대화 ${name} 표 행 번호 집합이 대화 보기와 같아야 해`);
          assert.deepEqual(ids, shown, `${label}: 대화 ${name} seq 순서가 대화 보기 순서와 같아야 해`);
        }
      } finally { db.close(); }
    };

    // 3. Capture 1 and 2 after initial startup and any migration.
    await session.start();
    const boot = await showViews('boot');
    await readAll('boot-read');

    // 4. Repeat 1 and 2 after restarting. The second startup should change nothing.
    await session.close();
    assertTable('boot', boot);
    await session.start();
    const reopen = await showViews('reopen');
    await readAll('reopen-read');
    assert.deepEqual(reopen.B, boot.B, '두 번째 기동에서 대화 B 의 압축 기록이 그대로여야 해');
    // Exclude the previously running compaction modified by first-start recovery.
    const withoutRunning = (view) => view.filter(item => item.id !== compactionId(RUNNING_INDEX));
    assert.deepEqual(withoutRunning(reopen.A), withoutRunning(boot.A), '두 번째 기동에서 대화 A 의 압축 번호·순서·상태가 그대로여야 해');

    // 5. Delete A, restore within the undo window, restart and repeat 1 and 2.
    must(await session.raw({ kind: 'delete-session', sessionId: sessionA }), 'delete-session');
    must(await session.raw({ kind: 'undo-delete-session', sessionId: sessionA }), 'undo-delete-session');
    await session.close();
    await session.start();
    const undone = await showViews('undo');
    await readAll('undo-read');
    assert.deepEqual(undone.B, boot.B, '삭제 취소 뒤 대화 B 의 압축 기록이 그대로여야 해');
    assert.deepEqual(withoutRunning(undone.A), withoutRunning(reopen.A), '삭제 취소 뒤 대화 A 의 압축 번호·순서·상태가 그대로여야 해');
    await session.close();
    assertTable('undo', undone);

    // 6. Check timestamps and baseline.
    session.assertTimes();
    checkBaseline('I12-compaction-table-migration', { steps: session.steps });
  });
});
