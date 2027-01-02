// Engine thread bindings (session.engineThreads) and terminal provenance (session.externalThread), pinned from outside:
// request results, screen state, what the fake engines were given and the stored rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { enginesReady } from './harness/stub-engines.mjs';
import { engineLog, marks, pause, withChat } from './harness/talking-engines.mjs';

// ---- Additions to the installed fake engines. The harness stays as it is; only this file's sandbox copy changes. ----

// {cost:N} sets the cumulative cost Claude reports. {tokens:input,cacheRead,cacheWrite,output} sets its cumulative model usage.
// The last marker wins because handoff text quotes earlier prompts before the current one.
const CLAUDE_ADDITIONS = String.raw`const fork = process.argv.includes('--fork-session');
const resume = at > 0 ? process.argv[at + 1] : null;
const rewindAt = process.argv.includes('--resume-session-at') ? process.argv[process.argv.indexOf('--resume-session-at') + 1] : null;
const session = resume && !fork ? resume : crypto.randomUUID();
if (resume && fs.existsSync(path.join(root, 'lost-' + resume))) { fs.writeSync(2, 'No conversation found with session ID: ' + resume + '\n'); process.exit(1); }
function reported(messages) {
  const text = messages.map(textOf).join(' ');
  const last = name => [...text.matchAll(new RegExp('\\{' + name + ':([0-9.,]+)\\}', 'g'))].at(-1)?.[1].split(',').map(Number);
  const tokens = last('tokens');
  return { total_cost_usd: last('cost')?.[0] ?? 0, ...(tokens ? { modelUsage: { haiku: { inputTokens: tokens[0], cacheReadInputTokens: tokens[1], cacheCreationInputTokens: tokens[2], outputTokens: tokens[3] } } } : {}) };
}`;

const PATCHES = {
  claude: [
    ['const session = at > 0 ? process.argv[at + 1] : crypto.randomUUID();', CLAUDE_ADDITIONS],
    ["log({ engine: 'claude', run, id: message.uuid, text: textOf(message) });",
      "log({ engine: 'claude', run, id: message.uuid, text: textOf(message), session, resume, fork, rewindAt });"],
    ['usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0,', 'usage: { input_tokens: 1, output_tokens: 1 }, ...reported(mine),'],
  ],
  // opened says how the thread of this request was opened. It is null on a kept connection.
  codex: [
    ['let thread, current;', 'let thread, current, opened = null;'],
    ["log({ engine: 'codex', run: id, id: params.clientUserMessageId, text });",
      "log({ engine: 'codex', run: id, id: params.clientUserMessageId, text, thread: params.threadId, opened });\n  opened = null;"],
    ["'thread/start': () => { thread = crypto.randomUUID();", "'thread/start': () => { opened = { method: 'thread/start' }; thread = crypto.randomUUID();"],
    ["'thread/resume': params => { thread = params.threadId;", "'thread/resume': params => { opened = { method: 'thread/resume', threadId: params.threadId }; thread = params.threadId;"],
    ["'turn/start': turn,", "'turn/start': turn,\n  'thread/revert': params => { opened = { ...opened, revertedBefore: params.beforeTurnId }; return {}; },"],
  ],
};

function patchEngine(root, engine) {
  const file = join(root, 'no-engine', process.platform === 'win32' ? `${engine}.js` : engine);
  let text = readFileSync(file, 'utf8');
  for (const [from, to] of PATCHES[engine]) {
    assert.equal(text.split(from).length, 2, `가짜 엔진에 하나만 있어야 해: ${from}`);
    text = text.replace(from, () => to);
  }
  writeFileSync(file, text);
}

const withThread = (engine, fn) => withChat(engine, async chat => {
  patchEngine(chat.session.root, engine);
  await fn(chat);
});

// ---- Helpers ----

// The usage the fake reports for one result when no cumulative usage applies.
const RAW = { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, cacheWriteTokens: 0 };
const usage = (inputTokens, cachedInputTokens, outputTokens, cacheWriteTokens) => ({ inputTokens, cachedInputTokens, outputTokens, cacheWriteTokens });
const UNFINISHED = new Set(['running', 'waiting-approval', 'stopping']);

function withDb(chat, fn) {
  const db = new DatabaseSync(join(chat.session.directory, 'lair.sqlite'));
  try { return fn(db); }
  finally { db.close(); }
}
const storedHead = (chat, sessionId) => withDb(chat, db => {
  const row = db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId);
  return row && JSON.parse(String(row.record));
});
const storedTurn = (chat, turnId) => withDb(chat, db => {
  const row = db.prepare('SELECT record FROM turns WHERE id=?').get(turnId);
  return row && JSON.parse(String(row.record));
});
const binding = (chat, sessionId, engine = 'claude') => storedHead(chat, sessionId).engineThreads?.[engine];
/** The parts of a binding this file pins. sentContext is checked on its own. */
const bound = item => item && Object.fromEntries(['threadId', 'lastTurnId', 'lastEffort', 'costTotalUsd', 'usageTotal', 'fork', 'rewind']
  .filter(key => item[key] !== undefined).map(key => [key, item[key]]));

async function until(check, what, limit = 30_000) {
  for (const end = Date.now() + limit; ; await pause(30)) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, what);
  }
}

/** A turn turns terminal on screen before its last save, so wait for the stored row. */
async function finished(chat, sessionId, turnId, status = 'completed') {
  const stored = await until(() => {
    const turn = storedTurn(chat, turnId);
    return turn && !UNFINISHED.has(turn.status) ? turn : undefined;
  }, `요청의 끝이 저장되지 않았어: ${turnId}`);
  assert.equal(stored.status, status, stored.error);
  return (await chat.state(sessionId)).turns.find(turn => turn.id === turnId);
}

async function run(chat, sessionId, text) {
  const id = await chat.send(sessionId, text);
  return { id, turn: await finished(chat, sessionId, id) };
}

/** What the engine read for the first time with this mark. Later handoffs may quote it again. */
const received = (chat, mark) => {
  const entry = engineLog(chat.session.root).find(item => item.engine && item.text.includes(mark));
  assert.ok(entry, `엔진이 ${mark} 글을 받지 않았어.`);
  return entry;
};

/** Kill the app and open it again, which also drops every kept engine connection. */
async function reopen(chat, whileClosed) {
  await chat.session.crash();
  whileClosed?.();
  await chat.session.start();
  await enginesReady(chat.session);
}

function editHead(chat, sessionId, edit) {
  withDb(chat, db => {
    const head = JSON.parse(String(db.prepare('SELECT record FROM sessions WHERE id=?').get(sessionId).record));
    edit(head);
    db.prepare('UPDATE sessions SET record=? WHERE id=?').run(JSON.stringify(head), sessionId);
  });
}

/** Refuse every save of this turn's row that matches the condition. */
function refuseTurnSave(chat, turnId, condition) {
  withDb(chat, db => {
    for (const [name, when] of [['reject_insert', 'INSERT'], ['reject_update', 'UPDATE']]) {
      db.exec(`CREATE TRIGGER ${name} BEFORE ${when} ON turns WHEN NEW.id = '${turnId}' AND ${condition} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    }
  });
}
const allowTurnSave = chat => withDb(chat, db => { db.exec('DROP TRIGGER reject_insert'); db.exec('DROP TRIGGER reject_update'); });

const FIRST = '{cost:5}{tokens:100,20,10,30}';
const FIRST_USAGE = usage(130, 20, 30, 10);
const SECOND = '{cost:8}{tokens:150,50,15,45}';
const SECOND_TOTAL = usage(215, 50, 45, 15);
const SECOND_SHARE = usage(85, 30, 15, 5);

// ---- 1. Binding and resume ----

test('Claude 는 첫 요청이 알린 대화 번호를 저장하고 재시작 뒤에도 그 대화로 이어 가며 같은 기억 글을 다시 보내지 않는다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    await chat.must({ kind: 'common-memory', action: { kind: 'add', scope: 'global', text: 'char-memory-token' } });
    const first = await run(chat, id, '<p1>');
    const a = received(chat, '<p1>');
    assert.equal(a.resume, null);
    assert.match(a.text, /char-memory-token/);
    const saved = binding(chat, id);
    assert.equal(saved.threadId, a.session);
    assert.equal(saved.lastTurnId, first.id);
    assert.equal(saved.lastEffort, null);
    assert.equal(typeof saved.sentContext?.memory, 'string');
    assert.equal('engineThreadId' in storedHead(chat, id), false);

    await reopen(chat);
    const second = await run(chat, id, '<p2>');
    const b = received(chat, '<p2>');
    assert.equal(b.resume, a.session);
    assert.equal(b.fork, false);
    assert.equal(b.rewindAt, null);
    assert.doesNotMatch(b.text, /char-memory-token/);
    assert.equal(second.turn.handoff, undefined);
    assert.equal(binding(chat, id).threadId, a.session);
    assert.equal(binding(chat, id).lastTurnId, second.id);
    assert.deepEqual(binding(chat, id).sentContext, saved.sentContext);
  });
});

test('Codex 는 첫 요청의 thread 를 저장하고 이어 쓰기와 재시작 뒤 resume 에 같은 번호를 쓴다', async () => {
  await withThread('codex', async chat => {
    const id = await chat.create();
    const first = await run(chat, id, '<p1>');
    const a = received(chat, '<p1>');
    assert.equal(a.opened?.method, 'thread/start');
    assert.equal(binding(chat, id, 'codex').threadId, a.thread);
    assert.equal(binding(chat, id, 'codex').lastTurnId, first.id);

    const second = await run(chat, id, '<p2>');
    assert.equal(received(chat, '<p2>').thread, a.thread);
    assert.equal(binding(chat, id, 'codex').lastTurnId, second.id);

    await reopen(chat);
    const third = await run(chat, id, '<p3>');
    const c = received(chat, '<p3>');
    assert.deepEqual(c.opened, { method: 'thread/resume', threadId: a.thread });
    assert.equal(c.thread, a.thread);
    assert.equal(third.turn.handoff, undefined);
    assert.equal(binding(chat, id, 'codex').threadId, a.thread);
    assert.equal(binding(chat, id, 'codex').lastTurnId, third.id);
  });
});

// ---- 2. Request share of cumulative cost and usage ----

test('누적 비용과 사용량에서 요청 몫을 내고 새 대화는 0부터, 줄어든 값은 몫을 비운다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    const first = await run(chat, id, `<p1> ${FIRST}`);
    const thread = received(chat, '<p1>').session;
    assert.equal(first.turn.costUsd, 5);
    assert.deepEqual(first.turn.usage, FIRST_USAGE);
    assert.deepEqual(bound(binding(chat, id)), { threadId: thread, lastTurnId: first.id, lastEffort: null, costTotalUsd: 5, usageTotal: FIRST_USAGE });

    const second = await run(chat, id, `<p2> ${SECOND}`);
    assert.equal(received(chat, '<p2>').session, thread);
    assert.equal(second.turn.costUsd, 3);
    assert.deepEqual(second.turn.usage, SECOND_SHARE);
    assert.deepEqual(bound(binding(chat, id)), { threadId: thread, lastTurnId: second.id, lastEffort: null, costTotalUsd: 8, usageTotal: SECOND_TOTAL });

    // Both totals went down: no cost, and the usage stays what the result itself reported.
    const third = await run(chat, id, '<p3> {cost:2}{tokens:40,0,0,10}');
    assert.equal(third.turn.costUsd, undefined);
    assert.deepEqual(third.turn.usage, RAW);
    assert.equal(binding(chat, id).costTotalUsd, 2);
    assert.deepEqual(binding(chat, id).usageTotal, usage(40, 0, 10, 0));

    const fourth = await run(chat, id, '<p4> {cost:2.5}{tokens:60,0,0,15}');
    assert.equal(fourth.turn.costUsd, 0.5);
    assert.deepEqual(fourth.turn.usage, usage(20, 0, 5, 0));
    assert.equal(storedTurn(chat, fourth.id).costUsd, 0.5);
    assert.deepEqual(storedTurn(chat, fourth.id).usage, usage(20, 0, 5, 0));
  });
});

test('이어 쓸 대화를 잃으면 새 대화에 넘기고 비용과 사용량을 0부터 센다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    await run(chat, id, `<p1> ${FIRST}`);
    const lost = received(chat, '<p1>').session;
    await reopen(chat, () => writeFileSync(join(chat.session.root, `lost-${lost}`), ''));
    const second = await run(chat, id, '<p2> {cost:2}{tokens:40,0,0,10}');
    const b = received(chat, '<p2>');
    assert.equal(b.resume, null);
    assert.notEqual(b.session, lost);
    assert.equal(second.turn.handoff?.recovered, true);
    assert.equal(second.turn.costUsd, 2);
    assert.deepEqual(second.turn.usage, usage(40, 0, 10, 0));
    assert.deepEqual(bound(binding(chat, id)), { threadId: b.session, lastTurnId: second.id, lastEffort: null, costTotalUsd: 2, usageTotal: usage(40, 0, 10, 0) });
  });
});

// The fork binding and provenance are written into the stored row: a real import needs terminal transcripts.
test('가져온 대화의 분기 바인딩은 fork 로 한 번 이어 가고 새 번호를 forks 에 남기며 원본 대비 비용은 비운다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    await run(chat, id, `<p1> ${FIRST}`);
    const source = received(chat, '<p1>').session;
    const origin = { engine: 'claude', source: 'char', thread: source, mode: 'fork', importedAt: new Date().toISOString() };
    await reopen(chat, () => editHead(chat, id, head => {
      head.engineThreads.claude.fork = true;
      head.externalThread = origin;
    }));
    assert.deepEqual((await chat.state(id)).externalThread, origin);

    const second = await run(chat, id, `<p2> ${SECOND}`);
    const b = received(chat, '<p2>');
    assert.equal(b.resume, source);
    assert.equal(b.fork, true);
    assert.notEqual(b.session, source);
    assert.equal(second.turn.costUsd, undefined);
    assert.deepEqual(second.turn.usage, RAW);
    assert.deepEqual(bound(binding(chat, id)), { threadId: b.session, lastTurnId: second.id, lastEffort: null, costTotalUsd: 8, usageTotal: SECOND_TOTAL });
    assert.deepEqual(storedHead(chat, id).externalThread, { ...origin, forks: [b.session] });
    assert.deepEqual((await chat.state(id)).externalThread, { ...origin, forks: [b.session] });

    await reopen(chat);
    const third = await run(chat, id, '<p3> {cost:9}{tokens:160,50,15,50}');
    const c = received(chat, '<p3>');
    assert.equal(c.resume, b.session);
    assert.equal(c.fork, false);
    assert.equal(third.turn.costUsd, 1);
    assert.deepEqual(third.turn.usage, usage(10, 0, 5, 0));
    assert.deepEqual(storedHead(chat, id).externalThread.forks, [b.session]);
  });
});

// ---- 3. Failed end save ----

async function failEndSave(chat) {
  const id = await chat.create();
  const first = await run(chat, id, `<p1> ${FIRST}`);
  const thread = received(chat, '<p1>').session;
  // The client picks the request ID, so the trigger can name the turn before it exists.
  const requestId = randomUUID();
  refuseTurnSave(chat, requestId, "json_extract(NEW.record, '$.status') = 'completed'");
  await chat.must({ kind: 'send', sessionId: id, requestId, text: `<p2> ${SECOND}` });
  await until(async () => (await chat.must({ kind: 'snapshot', sessionId: id })).storage.pendingResults === 1, '결과가 보관되지 않았어.');
  const live = (await chat.state(id)).turns.find(turn => turn.id === requestId);
  assert.equal(live.status, 'completed');
  assert.equal(live.costUsd, 3);
  assert.deepEqual(live.usage, SECOND_SHARE);
  assert.notEqual(storedTurn(chat, requestId).status, 'completed');
  return { id, first, thread, requestId };
}

test('끝 저장이 실패해도 다시 저장하면 같은 비용·사용량·바인딩이 남고 AI 를 다시 실행하지 않는다', async () => {
  await withThread('claude', async chat => {
    const { id, thread, requestId } = await failEndSave(chat);
    allowTurnSave(chat);
    const { storage } = await chat.must({ kind: 'retry-save' });
    assert.equal(storage.pendingResults, 0);
    const expected = { threadId: thread, lastTurnId: requestId, lastEffort: null, costTotalUsd: 8, usageTotal: SECOND_TOTAL };
    assert.deepEqual(bound(binding(chat, id)), expected);
    assert.equal(storedTurn(chat, requestId).costUsd, 3);
    assert.deepEqual(storedTurn(chat, requestId).usage, SECOND_SHARE);
    assert.deepEqual(marks(engineLog(chat.session.root), 'p'), [1, 2]);

    await reopen(chat);
    const restored = (await chat.state(id)).turns.find(turn => turn.id === requestId);
    assert.equal(restored.costUsd, 3);
    assert.deepEqual(restored.usage, SECOND_SHARE);
    assert.deepEqual(bound(binding(chat, id)), expected);
    assert.deepEqual(marks(engineLog(chat.session.root), 'p'), [1, 2]);
  });
});

test('끝 저장에 실패한 채 앱이 죽으면 보관 파일로 비용과 바인딩을 되살리고 누적 사용량 기준은 버린다', async () => {
  await withThread('claude', async chat => {
    const { id, thread, requestId } = await failEndSave(chat);
    await reopen(chat, () => allowTurnSave(chat));
    const restored = (await chat.state(id)).turns.find(turn => turn.id === requestId);
    assert.equal(restored.status, 'completed');
    assert.equal(restored.costUsd, 3);
    assert.deepEqual(restored.usage, SECOND_SHARE);
    assert.deepEqual(bound(binding(chat, id)), { threadId: thread, lastTurnId: requestId, lastEffort: null, costTotalUsd: 8 });
    assert.deepEqual(marks(engineLog(chat.session.root), 'p'), [1, 2]);

    const third = await run(chat, id, '<p3> {cost:9}{tokens:160,50,15,50}');
    assert.equal(received(chat, '<p3>').resume, thread);
    assert.equal(third.turn.costUsd, 1);
    assert.deepEqual(third.turn.usage, RAW);
    assert.deepEqual(binding(chat, id).usageTotal, usage(225, 50, 50, 15));
  });
});

// ---- 4. Failed dispatch save ----

test('보내기 저장이 실패하면 엔진에 보내지 않고 바인딩은 그대로다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    await run(chat, id, `<p1> ${FIRST}`);
    const thread = received(chat, '<p1>').session;
    const before = binding(chat, id);
    const requestId = randomUUID();
    refuseTurnSave(chat, requestId, "json_extract(NEW.record, '$.dispatch') = 'sent'");
    await chat.must({ kind: 'send', sessionId: id, requestId, text: `<p2> ${SECOND}` });
    const failed = await finished(chat, id, requestId, 'failed');
    assert.match(failed.error, /disk full/);
    assert.notEqual(failed.dispatch, 'sent');
    assert.equal(failed.costUsd, undefined);
    assert.deepEqual(marks(engineLog(chat.session.root), 'p'), [1]);
    assert.deepEqual(binding(chat, id), before);
    allowTurnSave(chat);
    await chat.must({ kind: 'retry-save' });
    assert.deepEqual(binding(chat, id), before);

    await reopen(chat);
    assert.deepEqual(binding(chat, id), before);
    const third = await run(chat, id, `<p3> ${SECOND}`);
    assert.equal(received(chat, '<p3>').resume, thread);
    assert.equal(third.turn.costUsd, 3);
    assert.deepEqual(third.turn.usage, SECOND_SHARE);
  });
});

// ---- 5. Killed while running ----

test('첫 요청이 도는 중에 앱이 죽어도 알려 온 대화 번호가 남아 그 대화로 이어 간다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    const requestId = await chat.send(id, '<p1> [steps=100] [ms=100]');
    const saved = await until(() => {
      const item = binding(chat, id);
      return item?.threadId && marks(engineLog(chat.session.root), 'p').length ? item : undefined;
    }, '실행 중에 바인딩이 저장되지 않았어.');
    assert.equal(saved.threadId, received(chat, '<p1>').session);
    assert.equal(saved.lastTurnId, requestId);

    await reopen(chat);
    assert.deepEqual(bound(binding(chat, id)), bound(saved));
    assert.notEqual((await chat.state(id)).turns[0].status, 'completed');
    await run(chat, id, '<p2>');
    assert.equal(received(chat, '<p2>').resume, saved.threadId);
  });
});

// ---- 6. Temporary chats ----

for (const engine of ['claude', 'codex']) {
  test(`${engine} 임시 대화는 대화 번호를 묶지 않고 대화 행을 남기지 않는다`, async () => {
    await withThread(engine, async chat => {
      const { session } = await chat.must({ kind: 'create-session', projectPath: chat.projectPath, engine, model: 'char-model', temporary: true });
      const id = session.id;
      const ask = async text => {
        const requestId = await chat.send(id, text);
        const state = await chat.settled(id);
        const turn = state.turns.find(item => item.id === requestId);
        assert.equal(turn?.status, 'completed', turn?.error);
        // Dispatch still marks the slot in memory. No thread ID is ever bound.
        assert.deepEqual(state.engineThreads?.[engine], { lastTurnId: requestId, lastEffort: null });
        return turn;
      };
      const first = await ask(`<p1> ${FIRST}`);
      const second = await ask(`<p2> ${SECOND}`);
      const a = received(chat, '<p1>'), b = received(chat, '<p2>');
      if (engine === 'claude') {
        assert.deepEqual([a.resume, b.resume], [null, null]);
        assert.notEqual(a.session, b.session);
        // Every request starts from zero, so each share is the whole reported total.
        assert.deepEqual([first.costUsd, second.costUsd], [5, 8]);
        assert.deepEqual([first.usage, second.usage], [FIRST_USAGE, SECOND_TOTAL]);
      } else {
        assert.deepEqual([a.opened?.method, b.opened?.method], ['thread/start', 'thread/start']);
        assert.notEqual(a.thread, b.thread);
      }
      assert.equal(storedHead(chat, id), undefined);
      assert.equal(storedTurn(chat, first.id), undefined);
    });
  });
}

// ---- 7. Requests that clear or rewind a binding ----

test('Claude 의 마지막 글을 취소하면 앞 요청 자리로 되감게 남기고 다음 요청이 한 번 적용한다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    const first = await run(chat, id, `<p1> ${FIRST}`);
    const thread = received(chat, '<p1>').session;
    const second = await run(chat, id, `<p2> ${SECOND}`);
    const end = storedTurn(chat, first.id).engineEndId;
    assert.ok(end);
    await chat.must({ kind: 'send-cancel', sessionId: id, turnId: second.id });
    assert.deepEqual((await chat.state(id)).turns.map(turn => turn.id), [first.id]);
    // The cumulative totals stay at the canceled request, and the delivered block record goes.
    const rewound = binding(chat, id);
    assert.deepEqual(bound(rewound), { threadId: thread, lastTurnId: first.id, lastEffort: null, costTotalUsd: 8, usageTotal: SECOND_TOTAL, rewind: { messageId: end } });
    assert.equal(rewound.sentContext, undefined);

    const third = await run(chat, id, '<p3> {cost:9}{tokens:160,50,15,50}');
    const c = received(chat, '<p3>');
    assert.equal(c.resume, thread);
    assert.equal(c.rewindAt, end);
    assert.equal(third.turn.costUsd, 1);
    assert.deepEqual(third.turn.usage, usage(10, 0, 5, 0));
    assert.equal(binding(chat, id).rewind, undefined);
    assert.equal(binding(chat, id).lastTurnId, third.id);
  });
});

test('하나뿐인 글을 취소하면 바인딩을 비우고 다음 요청은 새 대화에서 0부터 센다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    const first = await run(chat, id, `<p1> ${FIRST}`);
    const thread = received(chat, '<p1>').session;
    await chat.must({ kind: 'send-cancel', sessionId: id, turnId: first.id });
    assert.deepEqual((await chat.state(id)).turns, []);
    assert.equal(binding(chat, id), undefined);

    const second = await run(chat, id, '<p2> {cost:2}{tokens:40,0,0,10}');
    const b = received(chat, '<p2>');
    assert.equal(b.resume, null);
    assert.notEqual(b.session, thread);
    assert.equal(second.turn.costUsd, 2);
    assert.deepEqual(second.turn.usage, usage(40, 0, 10, 0));
  });
});

test('Codex 의 마지막 글을 취소하면 그 turn 앞으로 되돌리게 남기고 다음 요청이 한 번 적용한다', async () => {
  await withThread('codex', async chat => {
    const id = await chat.create();
    const first = await run(chat, id, '<p1>');
    const thread = received(chat, '<p1>').thread;
    const second = await run(chat, id, '<p2>');
    const removed = storedTurn(chat, second.id).engineTurnId;
    assert.ok(removed);
    await chat.must({ kind: 'send-cancel', sessionId: id, turnId: second.id });
    assert.deepEqual(bound(binding(chat, id, 'codex')), { threadId: thread, lastTurnId: first.id, lastEffort: null, rewind: { beforeTurnId: removed } });

    const third = await run(chat, id, '<p3>');
    const c = received(chat, '<p3>');
    assert.deepEqual(c.opened, { method: 'thread/resume', threadId: thread, revertedBefore: removed });
    assert.equal(c.thread, thread);
    assert.equal(binding(chat, id, 'codex').rewind, undefined);
    assert.equal(binding(chat, id, 'codex').lastTurnId, third.id);
  });
});

test('새로 시작하면 원래 대화를 분기해 요약한 뒤 바인딩을 비우고 다음 요청은 새 대화에서 0부터 센다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    await run(chat, id, `<p1> ${FIRST}`);
    const thread = received(chat, '<p1>').session;
    const requestId = randomUUID();
    await chat.must({ kind: 'restart-session', sessionId: id, requestId, documents: [] });
    const record = await until(async () => {
      const item = (await chat.state(id)).compactions?.find(row => row.id === requestId);
      return item && item.status !== 'running' ? item : undefined;
    }, '새로 시작의 요약이 끝나지 않았어.');
    assert.equal(record.status, 'completed', record.error);
    assert.ok(engineLog(chat.session.root).some(entry => entry.resume === thread && entry.fork), '원래 대화를 분기해 요약해야 해');
    assert.equal(storedHead(chat, id).engineThreads, undefined);

    const second = await run(chat, id, '<p2> {cost:2}{tokens:40,0,0,10}');
    const b = received(chat, '<p2>');
    assert.equal(b.resume, null);
    assert.notEqual(b.session, thread);
    assert.equal(second.turn.costUsd, 2);
    assert.deepEqual(second.turn.usage, usage(40, 0, 10, 0));
    assert.deepEqual(bound(binding(chat, id)), { threadId: b.session, lastTurnId: second.id, lastEffort: null, costTotalUsd: 2, usageTotal: usage(40, 0, 10, 0) });
  });
});

// ---- Records from before engineThreads ----

test('옛 engineThreadId 기록은 읽을 때 바인딩이 되어 그 대화로 이어 간다', async () => {
  await withThread('claude', async chat => {
    const id = await chat.create();
    await run(chat, id, `<p1> ${FIRST}`);
    const thread = received(chat, '<p1>').session;
    await reopen(chat, () => editHead(chat, id, head => {
      delete head.engineThreads;
      head.engineThreadId = thread;
    }));
    const state = await chat.state(id);
    assert.equal('engineThreadId' in state, false);

    // The old record has no cumulative baseline, so this request gets no share.
    const second = await run(chat, id, `<p2> ${SECOND}`);
    assert.equal(received(chat, '<p2>').resume, thread);
    // The last request counts as already received, so nothing is handed over again.
    assert.equal(second.turn.handoff, undefined);
    assert.equal(second.turn.costUsd, undefined);
    assert.deepEqual(second.turn.usage, RAW);
    assert.equal('engineThreadId' in storedHead(chat, id), false);
    assert.deepEqual(bound(binding(chat, id)), { threadId: thread, lastTurnId: second.id, lastEffort: null, costTotalUsd: 8, usageTotal: SECOND_TOTAL });
  });
});
