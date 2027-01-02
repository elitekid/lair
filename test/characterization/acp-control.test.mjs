// The ACP request flow of src/backend/acp/engine.ts and rpc.ts as it is today: what the run returns and what the fake agent reads on stdin.
// ACP engines are outside PUBLIC_ENGINE_IDS, so the app refuses their requests with engine-hidden. runAcpSession is bundled and called directly.
// The [ctl=…] exchanges are in harness/rpc-engines.mjs. They prove engine layer behavior only, never a real connection.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { installAcpAgent, received, until } from './harness/rpc-engines.mjs';
import { makeSandbox } from './harness/scenario.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
// Beside the harness bundles, so native modules are found in ../documents/native as for the backend bundle.
const BUNDLE = join(REPO, 'dist', 'char', 'acp-control.cjs');
let api;

before(async () => {
  await build({
    stdin: { resolveDir: REPO, contents: `
      export { runAcpSession } from './src/backend/acp/engine';
      export { AGENTS } from './src/backend/acp/agents';
      export { EngineFailure, ExecutionUnknownError } from './src/backend/engine-contract';
    ` },
    outfile: BUNDLE, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'original-fs'], logLevel: 'warning',
  });
  api = createRequire(import.meta.url)(BUNDLE);
});
after(() => rmSync(BUNDLE, { force: true }));

/** One isolated project and fake agent. run() starts a request and resolves to { result } or { error }. */
async function withAgent(fn) {
  const sandbox = await makeSandbox();
  const controller = new AbortController();
  const running = [];
  try {
    const binary = installAcpAgent(sandbox.root);
    const projectPath = join(sandbox.root, 'proj');
    mkdirSync(projectPath);
    const events = [], asked = [];
    const lines = () => received(sandbox.root, 'acp').map(entry => entry.message);
    const run = (prompt, { approve = () => 'decline', ...input } = {}) => {
      const outcome = api.runAcpSession(api.AGENTS.kiro, binary, {
        requestId: randomUUID(), attemptId: randomUUID(), projectPath, model: 'default', approval: 'ask', prompt,
        instructionLanguage: 'en', textLanguage: 'en', signal: controller.signal,
        // The fake starts through /usr/bin/env node.
        ...(process.platform === 'win32' ? {} : { extraEnv: { PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) } }),
        onEvent: event => events.push(event),
        onApproval: request => { asked.push(request); return Promise.resolve().then(() => approve(request)); },
        ...input,
      }).then(result => ({ result }), error => ({ error }));
      running.push(outcome);
      return outcome;
    };
    await fn({ run, lines, events, asked, projectPath, stop: () => controller.abort() });
  } finally {
    controller.abort();
    await Promise.all(running);
    await sandbox.remove();
  }
}

const responsesTo = (read, id) => read.filter(message => !message.method && message.id === id);
const cancels = read => read.filter(message => message.method === 'session/cancel');
const promptOf = read => read.find(message => message.method === 'session/prompt');
const cancelLine = read => ({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: promptOf(read).params.sessionId } });
const resultLine = (id, result) => ({ jsonrpc: '2.0', id, result });
const selected = (id, optionId) => resultLine(id, { outcome: { outcome: 'selected', optionId } });
const cancelledLine = id => resultLine(id, { outcome: { outcome: 'cancelled' } });
const errorLine = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

const succeeded = outcome => {
  assert.equal(outcome.error, undefined, outcome.error?.stack);
  return outcome.result;
};
const interrupted = outcome => {
  assert.deepEqual([outcome.result, outcome.error?.name, outcome.error?.i18n?.key], [undefined, 'AbortError', 'wireEngine.stop.acp']);
};

// ---- Approvals ----

test('허용은 allow_once, 거절은 reject_once 를 고르고, cancel 결정은 cancelled 로 답한다', async () => {
  await withAgent(async ({ run, lines, asked, projectPath }) => {
    const decisions = { 'echo ctl-accept': 'accept', 'echo ctl-decline': 'decline', 'echo ctl-cancel': 'cancel' };
    const result = succeeded(await run('[ctl=approve-twice]', { approve: request => decisions[request.command] }));
    assert.equal(result.reply, 'done');
    const read = lines();
    assert.equal(result.threadId, promptOf(read).params.sessionId);
    assert.deepEqual(asked.map(item => [item.kind, item.command, item.cwd, item.itemId, item.reason]),
      ['ctl-accept', 'ctl-decline', 'ctl-cancel'].map(id => ['command', `echo ${id}`, projectPath, `tool-${id}`, 'Shell']));
    assert.deepEqual(responsesTo(read, 'ctl-accept'), [selected('ctl-accept', 'allow-once')]);
    assert.deepEqual(responsesTo(read, 'ctl-decline'), [selected('ctl-decline', 'reject-once')]);
    assert.deepEqual(responsesTo(read, 'ctl-cancel'), [cancelledLine('ctl-cancel')]);
  });
});

test('영구 선택지만 있으면 허용은 cancelled, 거절은 reject_always 를 고른다', async () => {
  await withAgent(async ({ run, lines }) => {
    succeeded(await run('[ctl=always-only]', { approve: request => request.command === 'echo ctl-accept' ? 'accept' : 'decline' }));
    assert.deepEqual(responsesTo(lines(), 'ctl-accept'), [cancelledLine('ctl-accept')]);
    assert.deepEqual(responsesTo(lines(), 'ctl-decline'), [selected('ctl-decline', 'reject-always')]);
  });
});

test('파일을 바꾸는 종류는 명령 없이 file-change 로 묻는다', async () => {
  await withAgent(async ({ run, lines, asked }) => {
    succeeded(await run('[ctl=edit]', { approve: () => 'accept' }));
    assert.deepEqual(asked.map(item => [item.kind, item.command]), [['file-change', undefined]]);
    assert.match(asked[0].details, /outside\.txt/);
    assert.deepEqual(responsesTo(lines(), 'ctl-edit'), [selected('ctl-edit', 'allow-once')]);
  });
});

// The engine layer does not read the approval mode. Automatic approval under full access is the runner's.
test('전체 허용 요청도 엔진 층은 승인 콜백에 묻고 그 답을 돌려준다', async () => {
  await withAgent(async ({ run, lines, asked }) => {
    succeeded(await run('[ctl=one-approval]', { approval: 'full' }));
    assert.equal(asked.length, 1);
    assert.deepEqual(responsesTo(lines(), 'ctl-accept'), [selected('ctl-accept', 'reject-once')]);
  });
});

test('읽기와 검색은 작업 폴더 밖이어도 묻지 않고 허용하며, 앞선 알림의 종류도 따른다', async () => {
  await withAgent(async ({ run, lines, asked }) => {
    succeeded(await run('[ctl=auto-read]'));
    assert.deepEqual(asked, []);
    for (const id of ['ctl-read', 'ctl-search', 'ctl-earlier']) assert.deepEqual(responsesTo(lines(), id), [selected(id, 'allow-once')]);
  });
});

test('이 요청에 연 앱 도구는 묻지 않고 허용하고, 이름이 다르면 묻는다', async () => {
  await withAgent(async ({ run, lines, asked }) => {
    const delegate = { name: 'delegate', description: 'ctl', inputSchema: { type: 'object', properties: {} }, call: async () => ({ text: '' }) };
    succeeded(await run('[ctl=app-tool]', { appTools: [delegate] }));
    const read = lines();
    assert.deepEqual(read.find(message => message.method === 'session/new').params.mcpServers.map(server => [server.type, server.name]), [['http', 'lair_app']]);
    assert.deepEqual(asked.map(item => item.itemId), ['tool-ctl-lookalike']);
    assert.deepEqual(responsesTo(read, 'ctl-app'), [selected('ctl-app', 'allow-once')]);
    assert.deepEqual(responsesTo(read, 'ctl-identity'), [selected('ctl-identity', 'allow-once')]);
    assert.deepEqual(responsesTo(read, 'ctl-lookalike'), [selected('ctl-lookalike', 'reject-once')]);
  });
});

test('다른 대화의 승인은 cancelled, 지원하지 않는 요청은 -32601 로 답하고 실행은 이어 간다', async () => {
  await withAgent(async ({ run, lines, asked }) => {
    assert.equal(succeeded(await run('[ctl=guards]')).reply, 'done');
    assert.deepEqual(asked, []);
    const read = lines();
    assert.deepEqual(responsesTo(read, 'ctl-foreign'), [cancelledLine('ctl-foreign')]);
    for (const id of ['ctl-terminal', 'ctl-file']) assert.deepEqual(responsesTo(read, id), [errorLine(id, -32601, '지원하지 않는 엔진 요청입니다.')]);
  });
});

test('승인 콜백이 실패하면 그 글을 -32603 오류로 돌려주고 실행은 이어 간다', async () => {
  await withAgent(async ({ run, lines }) => {
    const result = succeeded(await run('[ctl=one-approval]', { approve: () => { throw new Error('ctl approval failed'); } }));
    assert.equal(result.reply, 'done');
    assert.deepEqual(responsesTo(lines(), 'ctl-accept'), [errorLine('ctl-accept', -32603, 'ctl approval failed')]);
  });
});

// ---- Stop ----

test('승인 카드가 열린 동안 중단하면 뒤에 허용해도 cancelled 로 답하고, end_turn 이 와도 중단됨이다', async () => {
  await withAgent(async ({ run, lines, asked, stop }) => {
    let allow;
    const outcome = run('[ctl=stop-approval] [then=end_turn]', { approve: () => new Promise(resolve => { allow = resolve; }) });
    await until(() => allow, '승인 콜백이 불리지 않았어.');
    stop();
    assert.equal(asked[0].signal.aborted, true);
    allow('accept');
    interrupted(await outcome);
    const read = lines();
    assert.equal(asked.length, 1);
    assert.deepEqual(cancels(read), [cancelLine(read)]);
    assert.deepEqual(responsesTo(read, 'ctl-waiting'), [cancelledLine('ctl-waiting')]);
    assert.deepEqual(responsesTo(read, 'ctl-late'), [cancelledLine('ctl-late')]);
    assert.ok(read.findIndex(message => message.method === 'session/cancel') < read.findIndex(message => !message.method && message.id === 'ctl-waiting'));
  });
});

/** Stop once the agent has read the prompt, then let it answer as named. */
async function stoppedThen(then, check) {
  await withAgent(async ({ run, lines, stop }) => {
    const outcome = run(`[ctl=stop] [then=${then}]`);
    await until(() => promptOf(lines()), '엔진이 요청을 읽지 않았어.');
    stop();
    check(await outcome);
    assert.deepEqual(cancels(lines()), [cancelLine(lines())]);
  });
}

for (const then of ['end_turn', 'cancelled', 'max_tokens', 'refusal', 'error']) {
  test(`중단 뒤에 온 ${then} 답은 중단됨이다`, () => stoppedThen(then, interrupted));
}

// The app waits 5 seconds for the answer, so this one takes that long.
test('중단 뒤에 답이 없으면 5초 뒤 중단됨으로 끝낸다', () => stoppedThen('silent', interrupted));

// Current behavior: a lost connection stays unknown even after a stop.
test('중단 뒤에 답 없이 엔진이 끝나면 중단됨이 아니라 결과 확인 필요다', () => stoppedThen('exit', outcome => {
  assert.ok(outcome.error instanceof api.ExecutionUnknownError, outcome.error?.stack);
  assert.equal(outcome.error.i18n?.key, 'wireEngine.acp.unknownResult');
}));

// ---- Stop reasons ----

for (const then of ['end_turn', 'none', 'something_new']) {
  test(`stopReason ${then} 은 답을 담아 성공한다`, async () => {
    await withAgent(async ({ run, lines }) => {
      const result = succeeded(await run(`[ctl=end] [then=${then}]`));
      assert.deepEqual([result.reply, result.usage], ['answer', null]);
      assert.deepEqual(cancels(lines()), []);
    });
  });
}

for (const [then, failure, key] of [
  ['max_tokens', 'context-window', 'wireEngine.failure.acpLengthLimit'],
  ['max_turn_requests', 'context-window', 'wireEngine.failure.acpLengthLimit'],
  ['refusal', 'policy', 'wireEngine.failure.acpRefused'],
  ['cancelled', 'other', 'wireEngine.failure.acpCancelled'],
]) {
  test(`stopReason ${then} 은 ${failure} 실패다`, async () => {
    await withAgent(async ({ run, lines }) => {
      const { error } = await run(`[ctl=end] [then=${then}]`);
      assert.ok(error instanceof api.EngineFailure, error?.stack);
      assert.deepEqual([error.failure, error.i18n?.key], [failure, key]);
      assert.deepEqual(cancels(lines()), []);
    });
  });
}
