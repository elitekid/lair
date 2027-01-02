// What the app does today over the life of an engine process on the three launch paths: ACP (acp/rpc.ts), Grok chat
// (grok-acp.ts) and agy (agy-engine.ts through launchAgy). The engine layers are bundled and called directly, as in
// acp-control.test.mjs. The fake proves app behavior only, never a real connection.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { install, until } from './harness/rpc-engines.mjs';
import { makeSandbox } from './harness/scenario.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
// Beside the harness bundles, so native modules are found in ../documents/native as for the backend bundle.
const BUNDLE = join(REPO, 'dist', 'char', 'engine-process.cjs');
const WINDOWS = process.platform === 'win32';
const LIMIT = { timeout: 60_000 };
let api;

before(async () => {
  await build({
    stdin: { resolveDir: REPO, contents: `
      export { runAcpSession } from './src/backend/acp/engine';
      export { AGENTS } from './src/backend/acp/agents';
      export { runGrokAcp } from './src/backend/grok-acp';
      export { createAgyEngine } from './src/backend/agy-engine';
      export { ExecutionUnknownError } from './src/backend/engine-contract';
      export { closeEngineProcess } from './src/backend/acp/rpc';
      export { terminateProcessTree } from './src/backend/process-tree';
    ` },
    outfile: BUNDLE, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'original-fs'], logLevel: 'warning',
  });
  api = createRequire(import.meta.url)(BUNDLE);
});
after(() => rmSync(BUNDLE, { force: true }));

// Both functions are also copied into the fake. Line i of the large reply has multi-byte characters that pipe reads split.
const piece = i => `[${i}]${'한글🙂'.repeat(200)};`;
const flood = () => `STDERR-START\n${`${'x'.repeat(80)}\n`.repeat(2000)}STDERR-END\n`;
const LARGE = Array.from({ length: 2000 }, (_, i) => piece(i)).join('');

// One script for all three protocols. FAKE_CASE picks the behavior, played when the request named by FAKE_AT arrives.
// agy reads nothing and plays at once.
const FAKE = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const piece = ${piece};
const flood = ${flood};
const { FAKE_CASE: name, FAKE_AT: at = 'session/prompt', FAKE_DIR: dir } = process.env;
const note = (file, value = '') => fs.writeFileSync(path.join(dir, file), String(value));
note('engine.pid', process.pid);
setTimeout(() => process.exit(1), 60_000).unref();
process.stdout.on('error', () => {});
const print = (value, done) => process.stdout.write(JSON.stringify(value) + '\n', done);
function start(code, stdout = 'ignore') {
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', stdout, 'ignore'] });
  note('child.pid', child.pid);
  child.unref();
}
const fail = (text, then = () => process.exit(7)) => process.stderr.write(text, then);
const LINES = 'first stderr line\nsecond stderr line\n';
function play(say, answer) {
  if (name === 'exit') fail(LINES);
  else if (name === 'sigkill') fail(LINES, () => process.kill(process.pid, 'SIGKILL'));
  else if (name === 'flood') fail(flood());
  else if (name === 'holder') {
    // The child keeps the engine's stdout open and leaves a mark only if it lives to its own end.
    start('setTimeout(() => require("node:fs").writeFileSync(' + JSON.stringify(path.join(dir, 'held-to-end')) + ', ""), 3000)', 'inherit');
    fail(LINES);
  } else if (name === 'stubborn') {
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    note('waiting');
  } else if (name === 'large') {
    for (let i = 0; i < 2000; i++) say(piece(i));
    answer();
  } else {
    // The 'group' engine outlives its input, so only the app can end it and its child.
    if (name === 'group') { start('setTimeout(() => {}, 60_000)'); setInterval(() => {}, 1000); }
    say('the full ');
    say('reply');
    answer(name === 'final' ? () => process.exit(0) : undefined);
  }
}
const session = '00000000-0000-4000-8000-000000000001';
if (process.argv.includes('stream-json')) {
  print({ type: 'init', conversation_id: 'fake-conversation', model: 'fake' });
  play(text => print({ type: 'step_update', step_type: 'agent_response', step_id: 'answer', text_delta: text }),
    done => print({ type: 'result', status: 'SUCCESS' }, done));
} else {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.id === undefined || !message.method) return;
    const reply = (result, done) => print({ jsonrpc: '2.0', id: message.id, result }, done);
    const say = text => print({ jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: session, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    if (message.method === at) play(say, done => reply({ stopReason: 'end_turn' }, done));
    else reply(message.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId: session });
  });
}
`;

const LAUNCH = {
  acp: (binary, input) => api.runAcpSession(api.AGENTS.kiro, binary, input),
  // An empty GROK_HOME keeps the run from looking for a usage file.
  grok: (binary, input) => api.runGrokAcp(input, binary, { ...process.env, GROK_HOME: '' }),
  agy: (binary, input, box) => {
    process.env.LAIR_NEXT_AGY_BIN = binary;
    return api.createAgyEngine({ dataDir: box.directory }).run(input);
  },
};
const PATHS = Object.keys(LAUNCH);

function bounded(promise, ms = 30_000) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('요청이 끝나지 않았어.')), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };

/** One request on one launch path against the fake. Processes the fake recorded are killed afterwards, pass or fail. */
async function withEngine(path, name, fn, { at, prompt = 'hello' } = {}) {
  const box = await makeSandbox();
  const controller = new AbortController();
  const has = file => existsSync(join(box.root, file));
  const pidIn = file => has(file) ? Number(readFileSync(join(box.root, file), 'utf8')) : undefined;
  const previousBin = process.env.LAIR_NEXT_AGY_BIN;
  let outcome;
  try {
    const binary = install(box.root, path === 'acp' ? 'kiro' : path, FAKE);
    const projectPath = join(box.root, 'proj');
    mkdirSync(projectPath);
    const extraEnv = { FAKE_CASE: name, FAKE_DIR: box.root, ...(at ? { FAKE_AT: at } : {}),
      // The fake starts through /usr/bin/env node.
      ...(WINDOWS ? {} : { PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) }) };
    const input = { requestId: randomUUID(), attemptId: randomUUID(), projectPath, model: 'default', approval: 'full', prompt,
      instructionLanguage: 'en', textLanguage: 'en', signal: controller.signal, extraEnv, onEvent: () => {}, onApproval: async () => 'decline' };
    outcome = LAUNCH[path](binary, input, box).then(result => ({ result }), error => ({ error }));
    await fn({
      done: () => bounded(outcome),
      stop: () => controller.abort(),
      has,
      waiting: () => until(() => has('waiting'), '엔진이 요청을 받지 않았어.', 20_000),
      gone: async file => {
        const pid = pidIn(file);
        assert.ok(pid, `${file} 이 없어.`);
        await until(() => !alive(pid), `${file} 프로세스가 남아 있어.`, 10_000);
      },
    });
  } finally {
    controller.abort();
    for (const file of ['engine.pid', 'child.pid']) {
      const pid = pidIn(file);
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
    if (outcome) await bounded(outcome, 15_000).catch(() => {});
    if (previousBin === undefined) delete process.env.LAIR_NEXT_AGY_BIN; else process.env.LAIR_NEXT_AGY_BIN = previousBin;
    await box.remove();
  }
}

const replied = (outcome, reply) => {
  assert.equal(outcome.error, undefined, outcome.error?.stack);
  // Compare without printing megabytes on failure.
  assert.equal(outcome.result.reply.length, reply.length);
  assert.ok(outcome.result.reply === reply, '답 글이 달라.');
};

const DIAGNOSTIC_KEY = { acp: 'wireEngine.acp.exitedBeforeReply', grok: 'wireEngine.grok.exitedMidRequest', agy: 'wireEngine.failure.agyNoResult' };
/** Check the failure that names the exit, and return the stderr text it carries. */
function diagnosed(path, { error }, exit) {
  assert.equal(error?.i18n?.key, DIAGNOSTIC_KEY[path], error?.stack);
  assert.equal(error instanceof api.ExecutionUnknownError, path === 'grok');
  const { args } = error.i18n;
  assert.equal(path === 'agy' ? args.code : args.exit, exit);
  return path === 'acp' ? args.stderr : args.tail;
}
// Each path shapes the same two stderr lines differently.
const KEPT = {
  acp: 'first stderr line\nsecond stderr line\n',
  grok: ' first stderr line second stderr line',
  agy: '\nfirst stderr line\nsecond stderr line',
};
// ACP carries exit diagnostics only before the prompt is sent, so its fake ends while the session opens.
const EARLY = { acp: { at: 'session/new' } };
/** Once ACP has sent the prompt, a lost engine is an unknown result without exit code or stderr. */
const unknown = ({ error }) => {
  assert.ok(error instanceof api.ExecutionUnknownError, error?.stack);
  assert.deepEqual([error.i18n?.key, error.i18n?.args?.exit, error.i18n?.args?.stderr], ['wireEngine.acp.unknownResult', undefined, undefined]);
};

// ---- 1, 2: the engine ends before answering ----

for (const [name, exit, what, skip] of [['exit', '7', '종료 코드 7', false], ['sigkill', 'SIGKILL', 'SIGKILL', WINDOWS]]) {
  for (const path of PATHS) {
    test(`${path}: 답하기 전에 ${what} 로 끝나면 실패에 그 값과 stderr 끝부분이 담긴다`, { ...LIMIT, skip }, () => withEngine(path, name, async ({ done, gone }) => {
      assert.equal(diagnosed(path, await done(), exit), KEPT[path]);
      await gone('engine.pid');
    }, EARLY[path]));
  }
  test(`acp: 요청을 보낸 뒤 ${what} 로 끝나면 진단 없이 결과 확인 필요다`, { ...LIMIT, skip }, () => withEngine('acp', name, async ({ done }) => {
    unknown(await done());
  }));
}

// agy takes the prompt as an argument, so a very long one does not start.
test('agy: 명령줄 한도를 넘는 긴 글은 그 까닭을 담아 실패한다', LIMIT, () => withEngine('agy', 'final', async ({ done, has }) => {
  const { error } = await done();
  assert.match(String(error?.code ?? error?.message), WINDOWS ? /ENAMETOOLONG/ : /E2BIG/);
  assert.equal(has('engine.pid'), false);
}, { prompt: 'x'.repeat(2_000_000) }));

// ---- 3, 4: the reply arrives whole ----

for (const path of PATHS) {
  test(`${path}: 마지막 답을 쓰고 바로 끝나도 답 전체로 성공한다`, LIMIT, () => withEngine(path, 'final', async ({ done, gone }) => {
    replied(await done(), 'the full reply');
    await gone('engine.pid');
  }));

  test(`${path}: 약 4MB 의 여러 바이트 글자 답이 그대로 도착한다`, LIMIT, () => withEngine(path, 'large', async ({ done }) => {
    assert.ok(Buffer.byteLength(LARGE) > 4_000_000);
    replied(await done(), LARGE);
  }));
}

// ---- 5: stop an engine that ignores SIGTERM and the cancel (agy has no cancel message) ----

for (const [path, key] of [['acp', 'wireEngine.stop.acp'], ['grok', 'wireEngine.stop.confirmed'], ['agy', 'wireEngine.stop.agy']]) {
  test(`${path}: SIGTERM 과 취소를 무시하는 엔진을 중지하면 중단됨이고 프로세스가 남지 않는다`, LIMIT, () => withEngine(path, 'stubborn', async ({ done, stop, waiting, gone }) => {
    await waiting();
    stop();
    const { result, error } = await done();
    assert.deepEqual([result, error?.name, error?.i18n?.key], [undefined, 'AbortError', key]);
    await gone('engine.pid');
  }));
}

// ---- 6: nothing in the engine's process group outlives a completed run ----

// agy is left out: this case is about the two long-lived chat engines. agy ends by itself after its result.
for (const path of ['acp', 'grok']) {
  test(`${path}: 정상 완료 뒤 엔진과 같은 그룹의 자식이 모두 사라진다`, { ...LIMIT, skip: WINDOWS }, () => withEngine(path, 'group', async ({ done, gone }) => {
    replied(await done(), 'the full reply');
    await gone('engine.pid');
    await gone('child.pid');
  }));
}

// ---- 7: a child of the ended engine still holds its stdout ----

// Every path ends the child when the engine exits: reaping a native engine process ends its group.
for (const path of PATHS) {
  test(`${path}: 자식이 stdout 을 잡은 채 엔진이 끝나도 종료 진단으로 실패하고 멈추지 않는다`, LIMIT, () => withEngine(path, 'holder', async ({ done, gone, has }) => {
    assert.equal(diagnosed(path, await done(), '7'), KEPT[path]);
    await gone('child.pid');
    if (!WINDOWS) assert.equal(has('held-to-end'), false);
  }, EARLY[path]));
}

test('acp: 요청을 보낸 뒤 자식이 stdout 을 잡은 채 끝나도 결과 확인 필요로 끝난다', LIMIT, () => withEngine('acp', 'holder', async ({ done, gone }) => {
  unknown(await done());
  await gone('child.pid');
}));

// ---- 8: long stderr before a failing exit ----

const LINE = 'x'.repeat(80);
const TAIL = {
  acp: flood().slice(-4096),
  grok: ` ${LINE} ${LINE} STDERR-END`,
  agy: `\n${LINE}\n${LINE}\nSTDERR-END`,
};

for (const path of PATHS) {
  test(`${path}: 100KB 넘는 stderr 는 끝부분만 실패에 담기고 요청이 끝난다`, LIMIT, () => withEngine(path, 'flood', async ({ done, gone }) => {
    assert.ok(flood().length > 100_000);
    assert.equal(diagnosed(path, await done(), '7'), TAIL[path]);
    await gone('engine.pid');
  }, EARLY[path]));
}

// Starts a group leader that exits at once, then blocks so that the leader stays unreaped.
const HOLD = `const child = require('node:child_process').spawn('/bin/sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
require('node:fs').writeSync(1, String(child.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);`;
const unreaped = { exitCode: null, signalCode: null, once() {} };
const CLEANUPS = {
  'engine group close': pid => api.closeEngineProcess({ pid, ...unreaped }),
  'process tree end': pid => api.terminateProcessTree(pid, { owned: () => true }),
};

// macOS answers EPERM, not ESRCH, for a group that holds only unreaped processes.
for (const [name, cleanup] of Object.entries(CLEANUPS)) {
  test(`${name} waits for a leader that has exited but is not reaped`, { ...LIMIT, skip: WINDOWS }, async () => {
    const parent = spawn(process.execPath, ['-e', HOLD], { stdio: ['ignore', 'pipe', 'ignore'] });
    let release;
    try {
      const pid = Number(await once(parent.stdout, 'data'));
      await until(() => execFileSync('ps', ['-o', 'stat=', '-p', String(pid)]).toString().trim().startsWith('Z'), '자식이 끝나지 않았어.', 10_000);
      release = setTimeout(() => parent.kill('SIGKILL'), 500);
      assert.deepEqual(await cleanup(pid), { reaped: true });
    } finally {
      clearTimeout(release);
      parent.kill('SIGKILL');
    }
  });
}
