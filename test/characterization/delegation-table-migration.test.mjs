// Verify user-visible delegations after reopening format 39 data with a delegations array in session header JSON.
// Reading headers directly in format 39 and migrating to a dedicated table on reopen should yield identical records.
//
// Seed SQLite directly because creating delegations requires an engine.
//   1) Create a workspace, project and sessions A and B through the backend. Close it and construct format 39 data directly.
//      Insert delegations into header JSON, run DROP TABLE IF EXISTS delegations and set PRAGMA user_version=39.
//   2) Session A has four completed turns (the first steer references two delegations), one queued delivery referencing two delegations and 63 delegations in array order.
//      Eight exceptions precede the latest 50.
//        0 is an old undelivered completed delegation referenced by the queue. A steer references old completed delegation 1.
//        2 is completed with deliveryWait:true. Write delegation 3 has no outcome.
//        4 is an applied write with a written apply entry in write.ops and no undo.
//        5 is the queued followupOf target. A steer references follow-up 6 with followupOf, followupCount and delivery.attempts.
//        7 is running and changes during startup recovery.
//      Then 55 ordinary finished delegations have IDs permuted by 37 and createdAt by 23 to differ from array order. Keeping the latest 50 drops the first five.
//      Session B has four finished delegations with IDs out of array order.
//   All deliveredTurnId targets are completed turns. Shapes follow store.ts readDelegations, readWrite, readAttempt and validQueue validation.
//
// Record user-visible fields without timestamps.
//   1. Capture ordered snapshot IDs per session with status, deliveryWait and followupOf. Poll up to 5 seconds for two matching samples because running recovery is asynchronous.
//   2. Use read-delegation for the first and nextOffset chunks of a 12,000-character result, earlier exceptions and removed delegations (record any error).
//   3. Restart the backend and repeat 1 and 2.
//   4. Run delete-session and undo-delete-session for A, restart and repeat 1 and 2.
// Omit store.readCheckpointDelegation because existing scenarios lack an app request path to check checkpoint retention.
//
// Only when sqlite_master lists delegations, assert outside the baseline that user_version exceeds 39, all headers omit delegations,
// table IDs match the session view without duplicates and seq order matches display order.
// No external HTTP, engine execution or fake engines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { hasDelegationTable } from './harness/delegations.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const TURNS_A = [uid(3001), uid(3002), uid(3003), uid(3004)];
const TURN_B = uid(3101);
const STEER = uid(3501);
const QUEUE = uid(3601);
const ATTEMPT_NONE = uid(5001);
const ATTEMPT_APPLIED = uid(5002);
const OP = uid(5101);
const E = {
  queued: uid(1001), steered: uid(1002), wait: uid(1003), writePending: uid(1004), writeApplied: uid(1005),
  followParent: uid(1006), followChild: uid(1007), running: uid(1008),
};
const NORMAL_COUNT = 55;
const normalId = (index) => uid(2000 + ((index * 37) % NORMAL_COUNT));
const LONG_INDEX = 30;
const LONG_LENGTH = 12000;
const B_IDS = [uid(4003), uid(4001), uid(4004), uid(4002)];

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

test('I11 위임 기록 표 이전', async () => {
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
    const viewOf = (delegations) => (delegations ?? []).map(item => ({
      id: item.id, status: item.status ?? null, deliveryWait: item.deliveryWait ?? null, followupOf: item.followupOf ?? null,
    }));

    // Register aliases in fixed order so response order cannot affect numbering.
    const normalIds = Array.from({ length: NORMAL_COUNT }, (_, index) => normalId(index));
    for (const id of [...TURNS_A, TURN_B, STEER, QUEUE, ATTEMPT_NONE, ATTEMPT_APPLIED, OP, ...Object.values(E), ...normalIds, ...B_IDS]) session.normalizer.text(id);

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

    // 2. Close the backend and construct legacy format 39 data.
    await session.close();
    const dbPath = join(session.directory, 'lair.sqlite');
    const worker = (id, mode, task, extra = {}) => ({
      id, turnId: TURNS_A[0], mode, engine: 'codex', model: 'char-model', directory: projectPath, task,
      status: 'completed', createdAt: iso(10), completedAt: iso(11), timeoutMinutes: 30, ...extra,
    });
    const writeDelegation = (id, attemptId, extra = {}, writeExtra = {}) => ({
      id, turnId: TURNS_A[0], mode: 'write', engine: 'claude', model: 'char-model', directory: projectPath, task: '쓰기 위임',
      status: 'completed', createdAt: iso(10), completedAt: iso(12), result: '쓰기 위임 결과', deliveredTurnId: TURNS_A[1],
      write: {
        root: projectPath, git: false, scopeRel: '', startRel: '', attemptsRequested: 1,
        attempts: [{ id: attemptId, index: 1, engine: 'claude', model: 'char-model', status: 'completed', startedAt: iso(10), completedAt: iso(11), reply: '후보 답' }],
        ...writeExtra,
      },
      ...extra,
    });
    const exceptions = [
      worker(E.queued, 'research', '대기가 가리키는 조사', { result: '대기 결과', createdAt: iso(50) }),
      worker(E.steered, 'research', '추가 지시가 가리키는 조사', { result: '추가 지시 결과', deliveredTurnId: TURNS_A[1], createdAt: iso(49) }),
      worker(E.wait, 'check', '묶음 대기 확인', { result: '묶음 대기 결과', deliveryWait: true, createdAt: iso(48) }),
      writeDelegation(E.writePending, ATTEMPT_NONE, { createdAt: iso(47) }),
      writeDelegation(E.writeApplied, ATTEMPT_APPLIED, { createdAt: iso(46) }, {
        ops: [{
          id: OP, kind: 'apply', attemptId: ATTEMPT_APPLIED, stage: 'done', startedAt: iso(12), completedAt: iso(13), by: 'user',
          files: [{ path: 'a.txt', action: 'write', result: 'written' }],
        }],
        outcome: { kind: 'applied', attemptId: ATTEMPT_APPLIED, opId: OP, at: iso(13), by: 'user' },
      }),
      worker(E.followParent, 'research', '이어 맡길 원래 조사', { result: '원래 조사 결과', deliveredTurnId: TURNS_A[1], createdAt: iso(45) }),
      worker(E.followChild, 'research', '이어 맡긴 조사', {
        result: '이어 맡긴 결과', deliveredTurnId: TURNS_A[2], createdAt: iso(44), followupOf: E.followParent, followupCount: 1,
        delivery: { attempts: [{ via: 'turn', turnId: TURNS_A[2], at: iso(15), state: 'accepted' }] },
      }),
      worker(E.running, 'research', '앱이 꺼져 멈춘 조사', { status: 'running', completedAt: undefined, createdAt: iso(43) }),
    ];
    const normals = normalIds.map((id, index) => worker(id, ['research', 'check', 'generate'][index % 3], `일반 위임 ${index}`, {
      result: index === LONG_INDEX ? makeText('long-result', LONG_LENGTH) : `일반 결과 ${index}`,
      deliveredTurnId: TURNS_A[1 + (index % 3)], createdAt: iso(1 + ((index * 23) % NORMAL_COUNT)), completedAt: iso(2 + ((index * 23) % NORMAL_COUNT)),
    }));
    const listA = [...exceptions, ...normals];
    const listB = B_IDS.map((id, index) => worker(id, 'research', `둘째 대화 위임 ${index}`, {
      turnId: TURN_B, result: `둘째 결과 ${index}`, deliveredTurnId: TURN_B, createdAt: iso(20 - index), completedAt: iso(21 - index),
    }));
    {
      const db = new DatabaseSync(dbPath);
      try {
        const turn = (id, position, extra = {}) => ({
          id, prompt: `요청 ${position}`, status: 'completed', reply: `답 ${position}`, progress: '', usage: null, createdAt: iso(1 + position),
          attachments: [], dispatch: 'sent', dispatchedAt: iso(2 + position), completedAt: iso(3 + position), ...extra,
        });
        const turnsA = TURNS_A.map((id, position) => turn(id, position, position === 0
          ? { steers: [{ id: STEER, text: '', createdAt: iso(4), status: 'delivered', delivery: [E.steered, E.followChild] }] } : {}));
        const insert = db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)');
        turnsA.forEach((item, position) => insert.run(sessionA, position, item.id, JSON.stringify(item)));
        insert.run(sessionB, 0, TURN_B, JSON.stringify(turn(TURN_B, 0)));
        const queue = [{ id: QUEUE, text: '', createdAt: iso(30), state: 'held', delivery: [E.queued, E.followParent] }];
        // For format 39, embed delegations in header JSON, drop the table and set the version to 39.
        db.exec('DROP TABLE IF EXISTS delegations');
        for (const [id, list, extra] of [[sessionA, listA, { queue }], [sessionB, listB, {}]]) {
          const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(id);
          assert.ok(row, '대화 행이 있어야 해');
          db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(String(row.record)), ...extra, delegations: list }), id);
        }
        db.exec('PRAGMA user_version=39');
      } finally { db.close(); }
    }

    // Poll for two matching consecutive delegation samples for up to 5 seconds.
    const settledView = async (label, sessionId) => {
      const request = { kind: 'snapshot', sessionId };
      let previous = JSON.stringify(viewOf(must(await session.raw(request), `${label}-first`).session?.delegations));
      const deadline = Date.now() + 5000;
      let last = JSON.parse(previous);
      while (Date.now() < deadline) {
        await sleep(100);
        last = viewOf(must(await session.raw(request), `${label}-poll`).session?.delegations);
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
        record(`${label}-view-${name}`, { kind: 'snapshot', sessionId }, { count: view.length, delegations: view });
      }
      return shown;
    };
    // Use read-delegation for long paginated results, earlier exceptions and removed delegations.
    const readAll = async (label) => {
      const read = async (sessionId, delegationId, extra = {}) => {
        const response = await session.raw({ kind: 'read-delegation', sessionId, delegationId, ...extra });
        return 'error' in response && response.error !== undefined
          ? { error: String(response.error).split('\n')[0] }
          : { task: brief(response.value?.task), result: brief(response.value?.result), nextOffset: response.value?.nextOffset ?? null };
      };
      const longId = normalId(LONG_INDEX);
      const first = await read(sessionA, longId);
      const shown = { long: first };
      if (typeof first.nextOffset === 'number') shown.longNext = await read(sessionA, longId, { offset: first.nextOffset });
      // The AI app action path (forAi) requires nextOffset on the first page to fetch the next. The UI path returns full text.
      const page = async (offset) => {
        const value = must(await session.raw({ kind: 'read-delegation', sessionId: sessionA, delegationId: longId, forAi: true, ...(offset === undefined ? {} : { offset }) }), 'read-delegation-ai');
        return { offset: value.offset ?? null, end: value.end ?? null, total: value.total ?? null, nextOffset: value.nextOffset ?? null, resultLength: value.resultLength ?? null, text: brief(value.text) };
      };
      shown.aiFirst = await page();
      assert.equal(typeof shown.aiFirst.nextOffset, 'number', 'AI 쪽 읽기 첫 쪽에 nextOffset 이 있어야 해');
      shown.aiNext = await page(shown.aiFirst.nextOffset);
      shown.queued = await read(sessionA, E.queued);
      shown.writeApplied = await read(sessionA, E.writeApplied);
      shown.followChild = await read(sessionA, E.followChild);
      shown.pruned = await read(sessionA, normalId(0));
      shown.otherSession = await read(sessionB, B_IDS[0]);
      record(label, { kind: 'read-delegation', sessionId: sessionA, delegationIds: [longId, E.queued, E.writeApplied, E.followChild, normalId(0)] }, shown);
    };
    // With the backend closed and table present, check version, header fields, row IDs and seq order.
    const assertTable = (label, views) => {
      const db = new DatabaseSync(dbPath);
      try {
        if (!hasDelegationTable(db)) return;
        const version = Number(db.prepare('PRAGMA user_version').get().user_version);
        assert.ok(version > 39, `${label}: user_version ${version} 이 39 보다 커야 해`);
        for (const [name, sessionId] of [['A', sessionA], ['B', sessionB]]) {
          const head = JSON.parse(String(db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId).record));
          assert.equal('delegations' in head, false, `${label}: 대화 ${name} 머리에 delegations 칸이 없어야 해`);
          const ids = db.prepare('SELECT id FROM delegations WHERE session_id=? ORDER BY seq').all(sessionId).map(row => String(row.id));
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
    assert.deepEqual(reopen.B, boot.B, '두 번째 기동에서 대화 B 의 위임이 그대로여야 해');
    // Exclude the previously running delegation modified by first-start recovery.
    const withoutRunning = (view) => view.filter(item => item.id !== E.running);
    assert.deepEqual(withoutRunning(reopen.A), withoutRunning(boot.A), '두 번째 기동에서 대화 A 의 위임 번호·순서·상태가 그대로여야 해');

    // 5. Delete A, restore within the undo window, restart and repeat 1 and 2.
    must(await session.raw({ kind: 'delete-session', sessionId: sessionA }), 'delete-session');
    must(await session.raw({ kind: 'undo-delete-session', sessionId: sessionA }), 'undo-delete-session');
    await session.close();
    await session.start();
    const undone = await showViews('undo');
    await readAll('undo-read');
    assert.deepEqual(undone.B, boot.B, '삭제 취소 뒤 대화 B 의 위임이 그대로여야 해');
    assert.deepEqual(withoutRunning(undone.A), withoutRunning(reopen.A), '삭제 취소 뒤 대화 A 의 위임 번호·순서·상태가 그대로여야 해');
    await session.close();
    assertTable('undo', undone);

    // 6. Check timestamps and baseline.
    session.assertTimes();
    checkBaseline('I11-delegation-table-migration', { steps: session.steps });
  });
});
