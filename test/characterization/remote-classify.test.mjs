// Check argument-dependent remote classification for skill listings with refresh set to true, false or the string 'true'.
// Record gateway decisions and backend access for read-only and full-access devices.
// The gateway treats the string 'true' as a read and input validation rejects it. AI app effects previously classified it separately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { createGateHarness } from './harness/gate.mjs';

// [name, channel, arguments]
const ITEMS = [
  ['skills-list', 'lair:request', [{ kind: 'skills-list' }]],
  ['skills-list refresh=true', 'lair:request', [{ kind: 'skills-list', refresh: true }]],
  ['skills-list refresh=false', 'lair:request', [{ kind: 'skills-list', refresh: false }]],
  ["skills-list refresh='true'", 'lair:request', [{ kind: 'skills-list', refresh: 'true' }]],
  ['lair-custom-skills-list refresh=true', 'lair:request', [{ kind: 'lair-custom-skills-list', refresh: true }]],
];

test('Z8 인자에 따라 바뀌는 원격 분류', async () => {
  await withSession(async session => {
    const gate = createGateHarness({ backend: { request: session.raw }, dataDirectory: session.directory });
    const rows = [];
    for (const device of ['view-only', 'full']) {
      for (const [name, channel, args] of ITEMS) {
        const outcome = await gate.call(device, channel, structuredClone(args));
        rows.push({ device, item: name, channel, ...outcome });
      }
    }
    const table = session.normalizer.normalize(rows, 'gate');
    assert.equal(table.length, ITEMS.length * 2);
    await session.close();
    checkBaseline('Z8-remote-classify', { table });
  });
});
