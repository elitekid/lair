// For secret-store target 'mcp', cover UI keys (environment, headers, OAuth client-secret and issue tokens), backend-only keys,
// malformed keys and value limits (8 KB for environment, 16 KB for OAuth). Distinguish input rejection from unavailable server secret storage.
// OAuth token and client keys match the general format but must fail UI input validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const ID = 'srv-1';
const VALUE = 'lair-char-dummy-value';

// [name, key, value]
const ITEMS = [
  ['env', `${ID}/env/CHAR_TOKEN`, VALUE],
  ['header', `${ID}/header/Authorization`, VALUE],
  ['oauth client-secret', `${ID}/oauth/client-secret`, VALUE],
  ['oauth token', `${ID}/oauth/token`, VALUE],
  ['oauth client', `${ID}/oauth/client`, VALUE],
  ['oauth other', `${ID}/oauth/other`, VALUE],
  ['issue github', 'issue/github/token', VALUE],
  ['env empty name', `${ID}/env/`, VALUE],
  ['env slash name', `${ID}/env/a/b`, VALUE],
  ['long server id', `${'x'.repeat(65)}/env/A`, VALUE],
  ['not string', 42, VALUE],
  ['env value 8192', `${ID}/env/A`, 'a'.repeat(8192)],
  ['env value 8193', `${ID}/env/A`, 'a'.repeat(8193)],
  ['oauth value 16384', `${ID}/oauth/client-secret`, 'a'.repeat(16384)],
  ['oauth value 16385', `${ID}/oauth/client-secret`, 'a'.repeat(16385)],
  ['value newline', `${ID}/env/A`, 'a\nb'],
  ['value empty', `${ID}/env/A`, ''],
];

test('Z9 MCP 비밀 넣기 키·값 모양', async () => {
  await withSession(async session => {
    const rows = [];
    for (const [name, key, value] of ITEMS) {
      const response = await session.raw({ kind: 'secret-store', target: 'mcp', key, value });
      rows.push({ item: name, ...('error' in response ? { error: response.error, ...(response.i18n ? { i18n: response.i18n } : {}), ...(response.code ? { code: response.code } : {}) } : { ok: true }) });
    }
    const table = session.normalizer.normalize(rows, 'secrets');
    assert.equal(table.length, ITEMS.length);
    await session.close();
    checkBaseline('Z9-mcp-secret-keys', { table });
  });
});
