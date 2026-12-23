// Record user-visible result, partialResult, write.attempts[].reply and partialReply for finished, delivered delegations.
// Moving text from SQLite sessions headers to files should preserve these observations. Avoid assuming specific outcomes.
//
// Without an engine, seed SQLite directly with one session, three completed turns and six delegations.
//   a. Delivered completed research with a deterministic 5000-character Korean and English result with newlines and a 600-character task (snapshot shows first 300).
//   b. Delivered failed check with no result, a 3000-character partialResult and a one-line error.
//   c. Delivered completed write with a 2000-character result, discarded write.outcome, a completed attempt with 4000-character reply and no partialReply and a failed attempt with 1500-character partialReply.
//      Include a steer with delivery: [c], status 'delivered' and text '' so store.ts readDelegations treats it as referenced during cleanup.
//   d. Undelivered completed research without deliveredTurnId and with a 1000-character result.
//   e. Delivered completed research with correctedAt, no correctionDeliveredTurnId (correction pending) and a 1000-character result.
//   f. Completed command with command and timeoutMinutes, no engine or model, absolute outputFile pointing to a real test file and an 800-character result.
//   All deliveredTurnId targets are completed turns. Shapes follow store.ts readDelegations, readWrite and readAttempt validation.
//
// Record without timestamps.
//   1. Capture snapshot id, status, hasResult, result presence, partialResult length (null if absent), task length and each attempt's reply and partialReply lengths.
//   2. Read task and result via read-delegation (service.readDelegation). For text over 200 characters keep length, first 16 sha256 characters and first 200 text characters.
//   3. Reopen the same data directory and repeat 1 and 2.
//   4. Run delete-session and undo-delete-session within the undo window and repeat 2.
// Omit raw SQLite headers because their representation intentionally changes. No external HTTP, engine runs or fake engines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { injectDelegations } from './harness/delegations.mjs';

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minute) => new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString();
const TURNS = { first: uid(701), second: uid(702), third: uid(703) };
const D = { research: uid(801), check: uid(802), write: uid(803), undelivered: uid(804), correction: uid(805), command: uid(806) };
const ATTEMPT_1 = uid(901);
const ATTEMPT_2 = uid(902);
const STEER = uid(951);

// Repeat Korean, English and newlines and truncate to exactly length characters. Different seeds yield distinct deterministic text.
const LINES = [
  '조사 결과를 정리한다.\n',
  'The quick brown fox jumps over the lazy dog.\n',
  '첫째, 저장된 값은 그대로 읽혀야 한다. ',
  'Second, the text must survive a restart. ',
  '\n\n셋째 줄바꿈 두 번 뒤의 문단이다.\n',
  'Line with trailing spaces   \n',
];
const makeText = (seed, length) => {
  let text = `[${seed}]\n`;
  for (let index = 0; text.length < length; index += 1) text += LINES[(index + seed.length) % LINES.length] + `(${index}) `;
  return text.slice(0, length);
};

test('I9 위임 글 보관', async () => {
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
    // Keep text up to 200 characters in full. Otherwise record length, first 16 hash characters and first 200 text characters.
    const brief = (text) => (typeof text !== 'string' ? null
      : text.length <= 200 ? text
        : { length: text.length, sha256: createHash('sha256').update(text).digest('hex').slice(0, 16), head: text.slice(0, 200) });

    // Register aliases in fixed order so response order cannot affect numbering.
    for (const id of [...Object.values(TURNS), ...Object.values(D), ATTEMPT_1, ATTEMPT_2, STEER]) session.normalizer.text(id);

    // Selected snapshot fields per delegation (record 1).
    const shownDelegations = (delegations) => Object.entries(D).map(([name, id]) => {
      const item = (delegations ?? []).find(entry => entry.id === id);
      return item ? {
        name, id: item.id, status: item.status ?? null, hasResult: item.hasResult ?? null, resultField: 'result' in item,
        partialResultLength: typeof item.partialResult === 'string' ? item.partialResult.length : null,
        taskLength: item.task.length,
        attempts: (item.write?.attempts ?? []).map(attempt => ({
          id: attempt.id, status: attempt.status ?? null,
          replyLength: typeof attempt.reply === 'string' ? attempt.reply.length : null,
          partialReplyLength: typeof attempt.partialReply === 'string' ? attempt.partialReply.length : null,
        })),
      } : { name, id, missing: true };
    });
    // Capture task and result from read-delegation or record errors (record 2).
    const readAll = async (label, sessionId) => {
      const shown = [];
      for (const [name, id] of Object.entries(D)) {
        const response = await session.raw({ kind: 'read-delegation', sessionId, delegationId: id });
        shown.push('error' in response && response.error !== undefined
          ? { name, id, error: String(response.error).split('\n')[0] }
          : { name, id, task: brief(response.value?.task), result: brief(response.value?.result) });
      }
      record(label, { kind: 'read-delegation', sessionId, delegationIds: Object.values(D) }, { delegations: shown });
    };
    const snapshotAll = async (label, sessionId) => {
      const request = { kind: 'snapshot', sessionId };
      const value = must(await session.raw(request), `${label}-snapshot`);
      record(label, request, { delegations: shownDelegations(value.session?.delegations) });
    };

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

    // 2. Close the backend and seed turns and delegations in SQLite.
    await session.close();
    const outDir = join(session.directory, 'char-delegation');
    mkdirSync(outDir, { recursive: true });
    const outputFile = join(outDir, 'command.out');
    writeFileSync(outputFile, 'command output\n');

    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
      assert.ok(row, '대화 행이 있어야 해');
      const turn = (id, position, extra = {}) => ({
        id, prompt: `요청 ${position}`, status: 'completed', reply: `답 ${position}`, progress: '', usage: null, createdAt: iso(1 + position),
        attachments: [], dispatch: 'sent', dispatchedAt: iso(2 + position), completedAt: iso(3 + position), ...extra,
      });
      // Reference c in the first turn's steer to prevent cleanup. Delivery requires empty text.
      const turns = [
        turn(TURNS.first, 0, { steers: [{ id: STEER, text: '', createdAt: iso(4), status: 'delivered', delivery: [D.write] }] }),
        turn(TURNS.second, 1),
        turn(TURNS.third, 2),
      ];
      const insert = db.prepare('INSERT INTO turns (session_id, position, id, record) VALUES (?, ?, ?, ?)');
      turns.forEach((item, position) => insert.run(sessionId, position, item.id, JSON.stringify(item)));
      // From format 49 each turn requires a turn_details row (store-turn-details.ts). Use an empty object when no fields split off.
      const detail = db.prepare('INSERT INTO turn_details (session_id, position, id, record) VALUES (?, ?, ?, ?)');
      turns.forEach((item, position) => detail.run(sessionId, position, item.id, '{}'));

      const engineWorker = (id, mode, task, extra) => ({
        id, turnId: TURNS.first, mode, engine: 'codex', model: 'char-model', directory: projectPath, task,
        status: 'completed', createdAt: iso(10), completedAt: iso(11), timeoutMinutes: 30, ...extra,
      });
      const delegations = [
        engineWorker(D.research, 'research', makeText('task-a', 600), { result: makeText('result-a', 5000), deliveredTurnId: TURNS.second }),
        engineWorker(D.check, 'check', '확인 작업', {
          status: 'failed', partialResult: makeText('partial-b', 3000), error: '확인 도중 엔진이 멈췄어.', deliveredTurnId: TURNS.second,
        }),
        {
          id: D.write, turnId: TURNS.first, mode: 'write', engine: 'claude', model: 'char-model', directory: projectPath, task: '쓰기 위임',
          status: 'completed', createdAt: iso(10), completedAt: iso(12), result: makeText('result-c', 2000), deliveredTurnId: TURNS.third,
          write: {
            root: projectPath, git: false, scopeRel: '', startRel: '', attemptsRequested: 2,
            outcome: { kind: 'discarded', at: iso(13) },
            attempts: [
              { id: ATTEMPT_1, index: 1, engine: 'claude', model: 'char-model', status: 'completed', startedAt: iso(10), completedAt: iso(11), reply: makeText('reply-c1', 4000) },
              { id: ATTEMPT_2, index: 2, engine: 'claude', model: 'char-model', status: 'failed', startedAt: iso(10), completedAt: iso(12), error: '후보가 멈췄어.', partialReply: makeText('partial-c2', 1500) },
            ],
          },
        },
        engineWorker(D.undelivered, 'research', '전달 전 조사', { result: makeText('result-d', 1000) }),
        engineWorker(D.correction, 'research', '정정 대기 조사', { result: makeText('result-e', 1000), deliveredTurnId: TURNS.second, correctedAt: iso(14) }),
        {
          id: D.command, turnId: TURNS.first, mode: 'command', directory: projectPath, task: '명령 실행', command: 'echo done', timeoutMinutes: 5,
          status: 'completed', createdAt: iso(10), completedAt: iso(11), outputFile, exitCode: 0, result: makeText('result-f', 800), deliveredTurnId: TURNS.third,
        },
      ];
      injectDelegations(db, sessionId, delegations);
    } finally { db.close(); }

    // 3. Capture 1 and 2 after initial startup.
    await session.start();
    await snapshotAll('boot-snapshot', sessionId);
    await readAll('boot-read', sessionId);

    // 4. Reopen the same data directory and repeat 1 and 2.
    await session.close();
    await session.start();
    await snapshotAll('reopen-snapshot', sessionId);
    await readAll('reopen-read', sessionId);

    // 5. Delete the session, restore within the undo window and repeat 2.
    must(await session.raw({ kind: 'delete-session', sessionId }), 'delete-session');
    must(await session.raw({ kind: 'undo-delete-session', sessionId }), 'undo-delete-session');
    await readAll('undo-read', sessionId);

    // 6. Check timestamps and baseline.
    session.assertTimes();
    checkBaseline('I9-delegation-archive', { steps: session.steps });
  });
});
