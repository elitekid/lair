// Fake claude and codex respond only to installation, version and login checks. They generate no exchanges and require shebang support unavailable on win32.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CLAUDE_STUB = `#!/usr/bin/env node
if (process.argv[2] === '--version') console.log('2.1.300 (Claude Code)');
else process.stdin.once('data', () => console.log(JSON.stringify({ type: 'control_response',
  response: { request_id: 'lair-inspect', subtype: 'success', response: { account: { apiProvider: 'bedrock' }, models: [] } } })));
`;
const CODEX_STUB = `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('codex-cli 0.200.0'); process.exit(0); }
const answers = { initialize: {}, 'account/read': { account: null, requiresOpenaiAuth: false }, 'account/rateLimits/read': {}, 'model/list': { data: [] } };
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify(answers[method] ? { id, result: answers[method] } : { id, error: { code: -32601, message: 'no' } }));
});
`;

/** Install fakes at the harness engine paths (<root>/no-engine/<engine>) before starting the backend. */
export function installStubs(root) {
  const folder = join(root, 'no-engine');
  mkdirSync(folder, { recursive: true });
  for (const [name, text] of [['claude', CLAUDE_STUB], ['codex', CODEX_STUB]]) {
    writeFileSync(join(folder, name), text);
    chmodSync(join(folder, name), 0o755);
  }
}

/** Startup checks are asynchronous. Wait for both engines without recording the checks. */
export async function enginesReady(session) {
  const deadline = Date.now() + 20_000;
  let states;
  do {
    const { value } = await session.raw({ kind: 'snapshot' });
    states = [value?.engines?.claude?.state, value?.engines?.codex?.state];
    if (states.every(state => state === 'ready')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`가짜 엔진이 준비되지 않았어: ${states}`);
}
