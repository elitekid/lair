// After reverting the approval simplification, the legacy MCP default allow survives migration from format 66 to 67.
// Use the real backend and SQLite. Save an allow server, close it, reset the format to 66 and reopen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { withSession } from './harness/scenario.mjs';

test('옛 MCP 기본값 allow 는 형식 67 이전 뒤에도 allow', async () => {
  // withSession already starts the backend. A second instance would hang on the data lock held by the first.
  await withSession(async session => {
    const server = { label: 'Char Allow', enabled: false, transport: { kind: 'stdio', command: '/nonexistent/lair-char-mcp', args: [] },
      env: [], headers: [], scope: { kind: 'all' }, engines: { claude: false, codex: false, grok: false }, defaultPolicy: 'allow' };
    const saved = await session.raw({ kind: 'mcp-save', server });
    assert.equal(saved.error, undefined);
    assert.equal(saved.value.mcp.servers[0].defaultPolicy, 'allow');
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const before = String(db.prepare('SELECT record FROM app_settings WHERE id=1').get().record);
      assert.match(before, /"defaultPolicy":"allow"/);
      db.exec('PRAGMA user_version=66');
    } finally { db.close(); }
    await session.start();
    const after = await session.raw({ kind: 'snapshot' });
    assert.equal(after.error, undefined);
    assert.deepStrictEqual(after.value.mcp.servers.map(item => item.defaultPolicy), ['allow']);
  });
});
