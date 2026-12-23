// Record whether each predefined kind and channel is allowed and reaches the backend for read-only and full-access remote devices.
// Observe only the gate entry point (dist/char/gate-entry.cjs) and backend worker port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { createGateHarness } from './harness/gate.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';

// [name, channel, arguments]. Mutating kinds safely target missing sessions in an empty directory.
const ITEMS = [
  ['view:snapshot', 'lair:request', [{ kind: 'snapshot' }]],
  ['view:list-prepared(관문 통과 뒤 입력 거절)','lair:request', [{ kind: 'list-prepared' }]],
  ['view:skills-off-list', 'lair:request', [{ kind: 'skills-off-list' }]],
  ['change:rename-session', 'lair:request', [{ kind: 'rename-session', sessionId: SESSION, title: '관문 시험' }]],
  ['change:set-session-pinned', 'lair:request', [{ kind: 'set-session-pinned', sessionId: SESSION, pinned: true }]],
  ['change:stop', 'lair:request', [{ kind: 'stop', sessionId: SESSION }]],
  ['not-allowed:unknown-kind', 'lair:request', [{ kind: 'no-such-kind' }]],
  ['misclassified:restore-plan', 'lair:request', [{ kind: 'restore-plan', sessionId: SESSION, turnId: TURN }]],
  ['misclassified:list-chat-folder-projects', 'lair:request', [{ kind: 'list-chat-folder-projects' }]],
  ['misclassified:inspect-imported-folders', 'lair:request', [{ kind: 'inspect-imported-folders' }]],
  ['notes-channel:view:notes-list', 'lair:notes-list', []],
  ['notes-channel:change:note-save', 'lair:note-save', [null, '관문 시험 메모', 0]],
  ['unknown-channel', 'lair:no-such-channel', []],
];

test('G1 관문 분류표', async () => {
  await withSession(async session => {
    const gate = createGateHarness({ backend: { request: session.raw }, dataDirectory: session.directory });
    const rows = [];
    for (const device of ['view-only', 'full']) {
      for (const [name, channel, args] of ITEMS) {
        const outcome = await gate.call(device, channel, structuredClone(args));
        // Track backend reachability to distinguish backend errors from gate refusals.
        rows.push({ device, item: name, channel, ...outcome });
      }
    }
    // Omit large response values such as snapshots and normalize only errors and reachability.
    const table = session.normalizer.normalize(rows, 'gate');
    assert.equal(table.length, ITEMS.length * 2);
    await session.close();
    checkBaseline('G1-gate', { table });
  });
});
