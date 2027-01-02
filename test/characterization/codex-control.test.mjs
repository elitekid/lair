// The Codex app-server control flow as the app runs it today: what the screen shows and what the fake codex reads on stdin.
// The [ctl=…] exchanges are in harness/talking-engines.mjs. They prove app behavior only, never a real connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexReceived, engineLog, pause, withChat } from './harness/talking-engines.mjs';

async function until(check, what, limit = 30_000) {
  for (const end = Date.now() + limit; ; await pause(20)) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, what);
  }
}

const lines = chat => codexReceived(chat.session.root).map(entry => entry.message);
const pids = chat => new Set(codexReceived(chat.session.root).map(entry => entry.pid));
const responsesTo = (read, id) => read.filter(message => !message.method && message.id === id);
const interrupts = read => read.filter(message => message.method === 'turn/interrupt').map(message => message.params);
const resultLine = (id, result) => ({ id, result });
const CANCEL_ELICITATION = { action: 'cancel', content: null, _meta: null };

/** What the engine read as the turn carrying this text. */
const engineTurn = (chat, mark) => until(() => engineLog(chat.session.root).find(entry => entry.text.includes(mark)), `엔진이 ${mark} 글을 읽지 않았어.`);
const threadOf = chat => lines(chat).find(message => message.method === 'turn/start').params.threadId;

const pendingApproval = (chat, sessionId, seen = []) => until(async () => {
  const turn = (await chat.state(sessionId)).turns.at(-1);
  const approval = turn?.approvals?.find(item => item.status === 'pending' && !seen.includes(item.id));
  return approval && { turn, approval };
}, '승인 카드가 열리지 않았어.');

const respond = (chat, sessionId, { turn, approval }, extra) => chat.must({ kind: 'respond-approval', sessionId, turnId: turn.id,
  attemptId: approval.attemptId, approvalId: approval.id, ...extra });

const statuses = turn => (turn.approvals ?? []).map(item => item.status);

/** One chat, one request playing the named exchange. */
const withControl = (name, fn) => withChat('codex', async chat => {
  const id = await chat.create();
  await chat.send(id, `[ctl=${name}]`);
  await fn(chat, id);
});

const onlyTurn = async (chat, sessionId) => {
  const { turns } = await chat.settled(sessionId);
  assert.equal(turns.length, 1);
  return turns[0];
};

// ---- Approvals ----

test('명령 승인은 허용이면 accept, 거절이면 decline 을 돌려준다', async () => {
  await withControl('approve-twice', async (chat, id) => {
    const first = await pendingApproval(chat, id);
    assert.deepEqual([first.turn.status, first.approval.kind, first.approval.command], ['waiting-approval', 'command', 'echo ctl-accept']);
    await respond(chat, id, first, { decision: 'accept' });
    const second = await pendingApproval(chat, id, [first.approval.id]);
    assert.equal(second.approval.command, 'echo ctl-decline');
    await respond(chat, id, second, { decision: 'decline' });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-accept'), [resultLine('ctl-accept', { decision: 'accept' })]);
    assert.deepEqual(responsesTo(read, 'ctl-decline'), [resultLine('ctl-decline', { decision: 'decline' })]);
  });
});

test('파일 변경 승인은 앞서 알린 변경 내용을 보여 주고 허용·거절을 그대로 돌려준다', async () => {
  await withControl('file-approvals', async (chat, id) => {
    const first = await pendingApproval(chat, id);
    assert.deepEqual([first.turn.status, first.approval.kind, first.approval.cwd], ['waiting-approval', 'file-change', chat.projectPath]);
    assert.equal(first.approval.details, `${join(chat.projectPath, 'ctl-accept.txt')}\n{"type":"add"}\n+ctl`);
    await respond(chat, id, first, { decision: 'accept' });
    const second = await pendingApproval(chat, id, [first.approval.id]);
    await respond(chat, id, second, { decision: 'decline' });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-accept'), [resultLine('ctl-accept', { decision: 'accept' })]);
    assert.deepEqual(responsesTo(read, 'ctl-decline'), [resultLine('ctl-decline', { decision: 'decline' })]);
  });
});

test('서버가 먼저 해결했다고 알린 승인과 도구 요청은 카드가 만료되고 답을 보내지 않는다', async () => {
  await withControl('resolved', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['expired', 'expired']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-resolved'), []);
    assert.deepEqual(responsesTo(read, 'ctl-resolved-elicit'), []);
    assert.deepEqual(interrupts(read), []);
  });
});

test('같은 번호의 승인 요청이 다시 오면 답 없이 끝내고 결과를 확인 필요로 둔다', async () => {
  await withControl('duplicate', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['unknown', ['expired']]);
    assert.match(turn.error, /같은 Codex 승인 요청이 다시 도착했어/);
    assert.equal(turn.errorI18n?.key, 'wireEngine.codex.endUnknown');
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-twice'), []);
    assert.deepEqual(interrupts(read), []);
  });
});

test('전체 허용이 아닌 대화의 추가 권한 요청은 지원하지 않는 요청으로 답한다', async () => {
  await withControl('permissions', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', []]);
    const [reply, ...more] = responsesTo(lines(chat), 'ctl-permissions');
    assert.deepEqual(more, []);
    assert.equal(reply.result, undefined);
    assert.equal(reply.error.code, -32601);
    assert.match(reply.error.message, /item\/permissions\/requestApproval/);
  });
});

test('전체 허용 대화의 추가 권한 요청은 빈 값을 뺀 요청 그대로 이번 턴에 허용한다', async () => {
  await withChat('codex', async chat => {
    await chat.must({ kind: 'set-new-chat-approval', approval: 'full', consent: true, by: 'ctl' });
    const id = await chat.create();
    await chat.send(id, '[ctl=permissions]');
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', []]);
    assert.deepEqual(responsesTo(lines(chat), 'ctl-permissions'),
      [resultLine('ctl-permissions', { permissions: { network: { enabled: true } }, scope: 'turn' })]);
  });
});

// ---- Questions and tool prompts ----

test('질문은 답을 질문 번호에 붙여 돌려주고, 답하지 않으면 빈 답을, 비밀 입력은 오류를 돌려준다', async () => {
  await withControl('question', async (chat, id) => {
    const first = await pendingApproval(chat, id);
    assert.deepEqual([first.turn.status, first.approval.kind], ['waiting-approval', 'question']);
    assert.deepEqual(first.approval.questions, [{ question: 'Which one?', header: 'Pick', multiSelect: false,
      options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }]);
    await respond(chat, id, first, { decision: 'accept', answers: { 'Which one?': 'B' } });
    const second = await pendingApproval(chat, id, [first.approval.id]);
    await respond(chat, id, second, { decision: 'decline' });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted', 'declined']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-question'), [resultLine('ctl-question', { answers: { q1: { answers: ['B'] } } })]);
    assert.deepEqual(responsesTo(read, 'ctl-question-declined'), [resultLine('ctl-question-declined', { answers: {} })]);
    const [secret] = responsesTo(read, 'ctl-question-secret');
    assert.equal(secret.error.code, -32601);
    assert.match(secret.error.message, /item\/tool\/requestUserInput/);
  });
});

test('글자가 깨진 서버 요청도 U+FFFD 로 읽어 카드를 열고 답한다', async () => {
  await withControl('broken-bytes', async (chat, id) => {
    const asked = await pendingApproval(chat, id);
    assert.equal(asked.approval.questions[0].question, 'Which \uFFFD?');
    await respond(chat, id, asked, { decision: 'decline' });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['declined']]);
    assert.deepEqual(responsesTo(lines(chat), 'ctl-broken'), [resultLine('ctl-broken', { answers: {} })]);
  });
});

test('도구 요청을 수락하면 입력값을 붙여 돌려주고 숫자 요청 번호를 유지한다', async () => {
  await withControl('elicit', async (chat, id) => {
    const asked = await pendingApproval(chat, id);
    assert.deepEqual([asked.turn.status, asked.approval.kind], ['waiting-approval', 'elicitation']);
    const { elicitation } = asked.approval;
    assert.deepEqual([elicitation.serverName, elicitation.mode, elicitation.message, elicitation.fields.map(field => field.name)],
      ['ctl-server', 'form', 'Your name?', ['name']]);
    await respond(chat, id, asked, { decision: 'accept', content: { name: 'lair' } });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['accepted']]);
    assert.deepEqual(responsesTo(lines(chat), 7), [resultLine(7, { action: 'accept', content: { name: 'lair' }, _meta: null })]);
  });
});

// Only stop replies cancel today. An ordinary completion expires the card without a reply.
test('답하지 않은 도구 요청을 두고 턴이 끝나면 카드는 만료되고 답을 보내지 않는다', async () => {
  await withControl('elicit-left', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', ['expired']]);
    await until(() => responsesTo(lines(chat), 'ctl-left-after').length, '완료 뒤 요청에 답이 없어.');
    assert.deepEqual(responsesTo(lines(chat), 'ctl-left'), []);
  });
});

// ---- Stop ----

test('턴 번호를 알기 전에 중단하면 번호를 알게 된 뒤에 한 번 interrupt 를 보낸다', async () => {
  await withControl('hold-turn', async (chat, id) => {
    const run = await engineTurn(chat, '[ctl=hold-turn]');
    await chat.must({ kind: 'stop', sessionId: id });
    assert.equal((await chat.state(id)).turns[0].status, 'stopping');
    writeFileSync(join(chat.session.root, 'ctl-release'), '');
    const turn = await onlyTurn(chat, id);
    assert.equal(turn.status, 'interrupted');
    assert.deepEqual(interrupts(lines(chat)), [{ threadId: threadOf(chat), turnId: run.run }]);
  });
});

test('승인을 기다리는 중에 중단하면 그 승인에는 답하지 않고, 중단 뒤에 온 요청은 바로 거둔다', async () => {
  await withControl('stop-approval', async (chat, id) => {
    await pendingApproval(chat, id);
    await chat.must({ kind: 'stop', sessionId: id });
    await chat.must({ kind: 'stop', sessionId: id });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    const run = await engineTurn(chat, '[ctl=stop-approval]');
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 'ctl-waiting'), []);
    assert.deepEqual(responsesTo(read, 'ctl-late-approval'), [resultLine('ctl-late-approval', { decision: 'cancel' })]);
    assert.deepEqual(responsesTo(read, 'ctl-late-question'), [resultLine('ctl-late-question', { answers: {} })]);
    assert.deepEqual(responsesTo(read, 'ctl-late-elicit'), [resultLine('ctl-late-elicit', CANCEL_ELICITATION)]);
    assert.deepEqual(interrupts(read), [{ threadId: threadOf(chat), turnId: run.run }]);
  });
});

test('도구 요청을 기다리는 중에 중단하면 cancel 을 먼저 답하고 interrupt 를 보낸다', async () => {
  await withControl('stop-elicit', async (chat, id) => {
    await pendingApproval(chat, id);
    await chat.must({ kind: 'stop', sessionId: id });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['interrupted', ['expired']]);
    const read = lines(chat);
    assert.deepEqual(responsesTo(read, 9), [resultLine(9, CANCEL_ELICITATION)]);
    assert.equal(interrupts(read).length, 1);
    assert.ok(read.findIndex(message => !message.method && message.id === 9) < read.findIndex(message => message.method === 'turn/interrupt'));
  });
});

test('중단 요청과 엇갈려 온 완료는 완료로 남는다', async () => {
  await withControl('cross-stop', async (chat, id) => {
    await engineTurn(chat, '[ctl=cross-stop]');
    await chat.must({ kind: 'stop', sessionId: id });
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.reply], ['completed', 'crossed']);
    assert.equal(interrupts(lines(chat)).length, 1);
  });
});

// ---- Completion while a steer is outstanding ----

/** Send a second text into a turn that completes only once that text reaches the engine. */
async function steerAcross(chat, mode) {
  const id = await chat.create();
  await chat.send(id, `[ctl=${mode}]`);
  const run = await engineTurn(chat, `[ctl=${mode}]`);
  await chat.send(id, '<c1>');
  await until(() => lines(chat).some(message => message.method === 'turn/steer'), '추가 지시가 엔진에 가지 않았어.');
  const steer = lines(chat).find(message => message.method === 'turn/steer');
  assert.equal(steer.params.expectedTurnId, run.run);
  return id;
}
const steersOf = turn => (turn.steers ?? []).map(steer => [steer.text, steer.status]);

test('완료가 먼저 와도 steer 수락 답을 기다렸다가 완료로 끝낸다', async () => {
  await withChat('codex', async chat => {
    const id = await steerAcross(chat, 'steer-accepted');
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.reply, steersOf(turn)], ['completed', 'crossed', [['<c1>', 'accepted']]]);
  });
});

test('완료와 엇갈려 거절된 steer 글은 대기로 돌아가 다음 요청이 된다', async () => {
  await withChat('codex', async chat => {
    const id = await steerAcross(chat, 'steer-rejected');
    await until(async () => {
      const { turns } = await chat.state(id);
      return turns.length === 2 && turns[1].status === 'completed';
    }, '거절된 글이 다음 요청으로 돌지 않았어.');
    const state = await chat.settled(id);
    assert.deepEqual(state.turns.map(turn => [turn.status, steersOf(turn)]), [['completed', []], ['completed', []]]);
    assert.equal(state.turns[0].reply, 'crossed');
    assert.deepEqual(state.queue ?? [], []);
    assert.equal(engineLog(chat.session.root).filter(entry => entry.text.includes('<c1>')).length, 1);
  });
});

// The app waits 5 seconds for the answer, so this one takes that long.
test('steer 답이 5초 안에 없으면 전달 여부를 모름으로 두고 완료하며, 늦은 답은 다음 요청에 영향이 없다', async () => {
  await withChat('codex', async chat => {
    const id = await steerAcross(chat, 'steer-silent');
    const first = await onlyTurn(chat, id);
    assert.deepEqual([first.status, first.reply, steersOf(first)], ['completed', 'crossed', [['<c1>', 'unknown']]]);
    await chat.send(id, '[ctl=plain] <say>after</say>');
    await until(async () => (await chat.state(id)).turns[1]?.status === 'completed', '다음 요청이 끝나지 않았어.');
    const state = await chat.settled(id);
    assert.deepEqual(state.turns.map(turn => [turn.status, turn.reply]), [['completed', 'crossed'], ['completed', 'after']]);
    assert.deepEqual(steersOf(state.turns[0]), [['<c1>', 'unknown']]);
    assert.equal(pids(chat).size, 1);
  });
});

// ---- Connection reuse ----

/** A finished first request, then the named exchange on the kept connection. */
async function secondRequest(chat, text) {
  const id = await chat.create();
  await chat.send(id, '[ctl=plain] <say>one</say>');
  await until(async () => (await chat.state(id)).turns[0]?.status === 'completed', '첫 요청이 끝나지 않았어.');
  await chat.settled(id);
  await chat.send(id, text);
  await until(async () => {
    const turn = (await chat.state(id)).turns[1];
    return turn && !['running', 'waiting-approval', 'stopping'].includes(turn.status);
  }, '다음 요청이 끝나지 않았어.');
  const state = await chat.settled(id);
  assert.equal(state.turns.length, 2);
  assert.equal(pids(chat).size, 1);
  return state.turns;
}

test('turn/start 답보다 완료가 먼저 와도 완료하고, 늦은 답을 둔 채 연결을 다시 쓴다', async () => {
  await withControl('complete-first', async (chat, id) => {
    const first = await onlyTurn(chat, id);
    assert.deepEqual([first.status, first.reply], ['completed', 'early']);
    await chat.send(id, '[ctl=plain] <say>next</say>');
    await until(async () => (await chat.state(id)).turns[1]?.status === 'completed', '다음 요청이 끝나지 않았어.');
    const state = await chat.settled(id);
    assert.deepEqual(state.turns.map(turn => [turn.status, turn.reply]), [['completed', 'early'], ['completed', 'next']]);
    assert.equal(pids(chat).size, 1);
  });
});

test('다시 쓴 연결에서 앞 턴의 늦은 조각·메시지·오류는 버리고 앞 턴의 도구 요청은 취소한다', async () => {
  await withChat('codex', async chat => {
    const [first, second] = await secondRequest(chat, '[ctl=late-events]');
    assert.deepEqual([first.status, first.reply], ['completed', 'one']);
    assert.deepEqual([second.status, second.reply, statuses(second)], ['completed', 'two', []]);
    assert.deepEqual(responsesTo(lines(chat), 'ctl-old-elicit'), [resultLine('ctl-old-elicit', CANCEL_ELICITATION)]);
  });
});

test('턴 번호를 안 뒤에 앞 턴의 완료가 오면 결과를 확인 필요로 둔다', async () => {
  await withChat('codex', async chat => {
    const [, second] = await secondRequest(chat, '[ctl=late-completion]');
    assert.equal(second.status, 'unknown');
    assert.match(second.error, /실행 번호가 달라/);
    assert.equal(second.errorI18n?.key, 'wireEngine.codex.endUnknown');
  });
});

test('앞 턴의 늦은 승인 요청이 오면 답 없이 결과를 확인 필요로 둔다', async () => {
  await withChat('codex', async chat => {
    const [, second] = await secondRequest(chat, '[ctl=late-approval]');
    assert.deepEqual([second.status, statuses(second)], ['unknown', []]);
    assert.match(second.error, /현재 대화와 실행에 연결할 수 없어/);
    assert.deepEqual(responsesTo(lines(chat), 'ctl-old-approval'), []);
  });
});

// Current behavior, not a wish: before the new turn ID is known, a repeated completion of the previous turn completes the new request.
test('새 턴 번호를 알기 전에 앞 턴의 완료가 오면 새 요청이 빈 답으로 완료된다', async () => {
  await withChat('codex', async chat => {
    const [first, second] = await secondRequest(chat, '[ctl=stale-completion]');
    assert.deepEqual([second.status, second.reply], ['completed', '']);
    assert.ok(first.engineTurnId);
    assert.equal(second.engineTurnId, first.engineTurnId);
  });
});

// ---- Idle connection ----

test('턴이 끝난 연결에 온 서버 요청은 종류별로 거두는 답을 한다', async () => {
  await withControl('idle', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, statuses(turn)], ['completed', []]);
    await until(() => responsesTo(lines(chat), 'idle-unknown').length, '쉬는 연결의 요청에 답이 없어.');
    const read = lines(chat);
    const replies = ['idle-command', 'idle-file', 'idle-permissions', 'idle-tool', 'idle-elicit', 'idle-question'].map(call => responsesTo(read, call));
    assert.deepEqual(replies, [
      [resultLine('idle-command', { decision: 'cancel' })],
      [resultLine('idle-file', { decision: 'cancel' })],
      [resultLine('idle-permissions', { permissions: {}, scope: 'turn' })],
      [resultLine('idle-tool', { contentItems: [{ type: 'inputText', text: '요청이 끝나 도구를 쓰지 못했어.' }], success: false })],
      [resultLine('idle-elicit', CANCEL_ELICITATION)],
      [resultLine('idle-question', { answers: {} })],
    ]);
    assert.equal(responsesTo(read, 'idle-unknown')[0].error.code, -32601);
  });
});

// ---- App tools (dynamic tools) ----

test('dynamic tool 호출은 없는 도구와 잘못된 입력에 실패를 답하고 같은 번호는 한 번만 답한다', async () => {
  await withControl('app-tool', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.equal(turn.status, 'completed', turn.error);
    const read = lines(chat);
    const started = read.find(message => message.method === 'thread/start');
    assert.ok(started.params.dynamicTools.some(tool => tool.name === 'browser_open'), '브라우저 도구가 dynamicTools 로 가야 해');
    assert.deepEqual(responsesTo(read, 'ctl-tool-missing'),
      [resultLine('ctl-tool-missing', { contentItems: [{ type: 'inputText', text: '이 요청에서는 이 도구를 쓸 수 없어.' }], success: false })]);
    const [opened, ...more] = responsesTo(read, 'ctl-tool-open');
    assert.deepEqual(more, []);
    assert.equal(opened.result.success, false);
    assert.equal(opened.result.contentItems[0].type, 'inputText');
    assert.ok(opened.result.contentItems[0].text);
  });
});

// ---- Failures ----

test('실패한 턴은 엔진의 이유와 분류로 실패한다', async () => {
  await withControl('failed', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.failure], ['failed', 'sandbox']);
    assert.match(turn.error, /ctl sandbox failed/);
  });
});

test('다시 시도하지 않는 오류가 있으면 완료 상태가 와도 그 오류로 실패한다', async () => {
  await withControl('final-error', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.failure, turn.reply], ['failed', 'context-window', 'partial']);
    assert.match(turn.error, /ctl context is full/);
  });
});

test('다시 시도하는 오류와 남기지 않는 분류의 오류는 완료를 바꾸지 않는다', async () => {
  await withControl('passing-errors', async (chat, id) => {
    const turn = await onlyTurn(chat, id);
    assert.deepEqual([turn.status, turn.reply, turn.failure], ['completed', 'kept', undefined]);
  });
});
