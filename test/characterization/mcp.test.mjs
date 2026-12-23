// Register a workspace and project, toggle personal Claude and Codex MCP settings, then exercise
// mcp-save (command and URL servers, rejection and editing), mcp-get, mcp-set-enabled, mcp-set-policy, mcp-calls and mcp-oauth-port.
// Cover login, secrets, testing and import paths that finish before external access.
// Check persistence across restart and mcp-delete.
// Avoid outbound calls with a missing command path, a stored-only .invalid URL and mcp-test requests with missing IDs or empty secrets.
// The server harness lacks desktop secret storage, so login and secret saves fail.
// Ports vary between runs. Record range and equality checks and keep only MCP fields from snapshots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TIME_KEY = /(At|_at|Time)$/;
const DUMMY = 'lair-char-dummy-value';
const inPortRange = (port) => Number.isInteger(port) && port >= 1024 && port <= 65535;

// Replace timestamp values in all responses to keep the baseline stable.
const stripTimes = (value) => Array.isArray(value)
  ? value.map(stripTimes)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEY.test(key) && item !== undefined ? '<time>' : stripTimes(item)]))
    : value;

// Extract MCP fields from the snapshot and replace the port with a range check.
const mcpState = (snapshot) => ({
  claudeUserMcp: snapshot.claudeUserMcp,
  codexUserMcp: snapshot.mcp.codexUserMcp,
  secretsAvailable: snapshot.mcp.secretsAvailable ?? null,
  oauthPort: snapshot.mcp.oauthPort === undefined ? null : inPortRange(snapshot.mcp.oauthPort) ? '<port>' : '<bad-port>',
  servers: stripTimes(snapshot.mcp.servers),
});
// Keep the exact port for comparison across restarts.
const rawState = (snapshot) => ({ ...mcpState(snapshot), port: snapshot.mcp.oauthPort ?? null });
const isSnapshot = (value) => value && typeof value === 'object' && !value.rejected && value.mcp && Array.isArray(value.mcp.servers);

// Extract MCP fields from the app_settings row and check the port range.
const settingsView = (dump) => (dump.app_settings ?? []).map(row => {
  const record = JSON.parse(row.record);
  return {
    claudeUserMcp: record.claudeUserMcp ?? null,
    codexUserMcp: record.codexUserMcp ?? null,
    mcpServers: stripTimes(record.mcpServers ?? null),
    mcpOAuthPort: record.mcpOAuthPort === undefined ? null : inPortRange(record.mcpOAuthPort) ? '<port>' : '<bad-port>',
  };
});

test('M1 MCP 설정·인증·중계', async () => {
  await withSession(async session => {
    // Record as in session.call, keeping only MCP fields for snapshots. Mask only timestamps in errors, rejections and other responses.
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      const shown = 'value' in response && isSnapshot(response.value) ? { value: mcpState(response.value) } : stripTimes(response);
      session.steps.push({
        step: label,
        request: session.normalizer.normalize(request, `${label}.request`),
        response: session.normalizer.normalize(shown, label),
      });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    const idOf = (snapshot, label) => {
      const found = snapshot.mcp.servers.find(item => item.label === label);
      assert.ok(found, `${label} 서버가 목록에 있어야 해`);
      return found.id;
    };
    const summaryOf = (snapshot, id) => snapshot.mcp.servers.find(item => item.id === id);

    // 1. Record initial state, set the workspace and register a project under it for project-scoped servers and scopeLabel.
    must(await call('snapshot-initial', { kind: 'snapshot' }), 'snapshot-initial');
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await call('set-workspace', { kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    const added = must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const project = added.projects.find(item => item.path === projectPath);
    assert.ok(project, '프로젝트가 스냅숏에 있어야 해');
    const projectId = project.id;

    // 2. Toggle personal Claude Code MCP on then off and Codex user MCP off then on.
    assert.equal(must(await call('claude-user-mcp-on', { kind: 'set-claude-user-mcp', enabled: true }), 'claude-user-mcp-on').claudeUserMcp, true);
    assert.equal(must(await call('claude-user-mcp-off', { kind: 'set-claude-user-mcp', enabled: false }), 'claude-user-mcp-off').claudeUserMcp, false);
    assert.equal(must(await call('codex-user-mcp-off', { kind: 'set-codex-user-mcp', enabled: false }), 'codex-user-mcp-off').mcp.codexUserMcp, false);
    assert.equal(must(await call('codex-user-mcp-on', { kind: 'set-codex-user-mcp', enabled: true }), 'codex-user-mcp-on').mcp.codexUserMcp, true);
    rejected(await call('claude-user-mcp-not-boolean', { kind: 'set-claude-user-mcp', enabled: 'yes' }), 'claude-user-mcp-not-boolean');
    rejected(await call('codex-user-mcp-missing', { kind: 'set-codex-user-mcp' }), 'codex-user-mcp-missing');

    // 3. Save a command server with a missing path and secret names only, plus a project-scoped URL server for storage only.
    const stdioLabel = 'Char Stdio';
    const stdioInput = {
      label: stdioLabel,
      enabled: true,
      transport: { kind: 'stdio', command: '/nonexistent/lair-char-mcp', args: ['--char'] },
      env: [{ name: 'CHAR_MODE', value: 'plain', secret: false }, { name: 'CHAR_TOKEN', secret: true }],
      headers: [],
      scope: { kind: 'all' },
      engines: { claude: true, codex: true, grok: false },
      defaultPolicy: 'ask',
    };
    const afterStdio = must(await call('save-stdio', { kind: 'mcp-save', server: stdioInput }), 'save-stdio');
    assert.equal(afterStdio.mcp.servers.length, 1);
    const stdioId = idOf(afterStdio, stdioLabel);
    assert.equal(summaryOf(afterStdio, stdioId).needsSecret, true);

    const remoteLabel = 'Char Remote';
    const remoteInput = {
      label: remoteLabel,
      enabled: false,
      transport: { kind: 'http', url: 'https://lair-char.invalid/mcp' },
      env: [],
      headers: [{ name: 'X-Char-Mode', value: 'plain', secret: false }],
      scope: { kind: 'project', projectId },
      engines: { claude: false, codex: true, grok: false },
      defaultPolicy: 'deny',
    };
    const afterRemote = must(await call('save-remote', { kind: 'mcp-save', server: remoteInput }), 'save-remote');
    assert.equal(afterRemote.mcp.servers.length, 2);
    const remoteId = idOf(afterRemote, remoteLabel);
    assert.equal(summaryOf(afterRemote, remoteId).transportKind, 'http');

    // 4. mcp-save rejects name and engine name collisions and malformed input before saving. The next snapshot shows an unchanged list.
    const saveRefused = [
      ['save-duplicate-label', { ...stdioInput }],
      ['save-duplicate-slug', { ...stdioInput, label: 'Char Other', slug: 'char_stdio' }],
      ['save-bad-slug', { ...stdioInput, label: 'Char Slug', slug: 'Bad-Slug' }],
      ['save-reserved-slug', { ...stdioInput, label: 'Char App', slug: 'app' }],
      ['save-empty-label', { ...stdioInput, label: '   ' }],
      ['save-long-label', { ...stdioInput, label: 'x'.repeat(41) }],
      ['save-http-with-query', { ...remoteInput, label: 'Char Query', transport: { kind: 'http', url: 'https://lair-char.invalid/mcp?x=1' } }],
      ['save-http-ftp', { ...remoteInput, label: 'Char Ftp', transport: { kind: 'http', url: 'ftp://lair-char.invalid/mcp' } }],
      ['save-bad-transport-kind', { ...stdioInput, label: 'Char Ws', transport: { kind: 'ws', url: 'wss://lair-char.invalid/mcp' } }],
      ['save-stdio-empty-command', { ...stdioInput, label: 'Char Empty', transport: { kind: 'stdio', command: '  ', args: [] } }],
      ['save-stdio-cwd-missing', { ...stdioInput, label: 'Char Cwd', transport: { kind: 'stdio', command: '/nonexistent/lair-char-mcp', args: [], cwd: join(session.root, 'no-such-dir') } }],
      ['save-http-with-env', { ...remoteInput, label: 'Char Env', env: [{ name: 'CHAR_MODE', value: '1', secret: false }] }],
      ['save-stdio-with-headers', { ...stdioInput, label: 'Char Headers', headers: [{ name: 'X-Char-Mode', value: '1', secret: false }] }],
      ['save-forbidden-header', { ...remoteInput, label: 'Char Header', headers: [{ name: 'Content-Type', value: 'x', secret: false }] }],
      ['save-bad-env-name', { ...stdioInput, label: 'Char EnvName', env: [{ name: '1BAD', value: 'x', secret: false }] }],
      ['save-duplicate-env-name', { ...stdioInput, label: 'Char EnvTwice', env: [{ name: 'CHAR_MODE', value: '1', secret: false }, { name: 'CHAR_MODE', value: '2', secret: false }] }],
      ['save-missing-project-scope', { ...stdioInput, label: 'Char Scope', scope: { kind: 'project', projectId: MISSING } }],
      ['save-bad-default-policy', { ...stdioInput, label: 'Char Policy', defaultPolicy: 'maybe' }],
      ['save-unknown-id', { ...stdioInput, label: 'Char Unknown', id: 'nope' }],
      ['save-stdio-with-auth', { ...stdioInput, label: 'Char Auth', auth: {} }],
      ['save-auth-with-authorization-header', { ...remoteInput, label: 'Char AuthHeader', headers: [{ name: 'Authorization', value: 'x', secret: false }], auth: {} }],
    ];
    for (const [label, server] of saveRefused) rejected(await call(label, { kind: 'mcp-save', server }), label);
    rejected(await call('save-server-not-object', { kind: 'mcp-save', server: 'x' }), 'save-server-not-object');
    rejected(await call('save-server-missing', { kind: 'mcp-save' }), 'save-server-missing');
    const afterRefused = must(await call('snapshot-after-save-rejections', { kind: 'snapshot' }), 'snapshot-after-save-rejections');
    assert.equal(afterRefused.mcp.servers.length, 2);

    // 5. Identical execution settings preserve revision. Changing arguments increments it.
    const sameLaunch = must(await call('save-stdio-same-launch', { kind: 'mcp-save', server: { ...stdioInput, id: stdioId, defaultPolicy: 'allow' } }), 'save-stdio-same-launch');
    assert.equal(summaryOf(sameLaunch, stdioId).revision, 1);
    const newArgs = must(await call('save-stdio-new-args', { kind: 'mcp-save', server: { ...stdioInput, id: stdioId, defaultPolicy: 'ask', transport: { kind: 'stdio', command: '/nonexistent/lair-char-mcp', args: ['--char', '--again'] } } }), 'save-stdio-new-args');
    assert.equal(summaryOf(newArgs, stdioId).revision, 2);
    rejected(await call('save-stdio-rename-to-remote-label', { kind: 'mcp-save', server: { ...stdioInput, id: stdioId, label: remoteLabel } }), 'save-stdio-rename-to-remote-label');

    // 6. mcp-get exposes only hasSecret for secret fields.
    must(await call('get-stdio', { kind: 'mcp-get', id: stdioId }), 'get-stdio');
    must(await call('get-remote', { kind: 'mcp-get', id: remoteId }), 'get-remote');
    rejected(await call('get-missing', { kind: 'mcp-get', id: MISSING }), 'get-missing');
    rejected(await call('get-empty-id', { kind: 'mcp-get', id: '' }), 'get-empty-id');
    rejected(await call('get-long-id', { kind: 'mcp-get', id: 'a'.repeat(65) }), 'get-long-id');

    // 7. Toggle mcp-set-enabled off and on.
    assert.equal(summaryOf(must(await call('enabled-off', { kind: 'mcp-set-enabled', id: stdioId, enabled: false }), 'enabled-off'), stdioId).enabled, false);
    assert.equal(summaryOf(must(await call('enabled-on', { kind: 'mcp-set-enabled', id: stdioId, enabled: true }), 'enabled-on'), stdioId).enabled, true);
    rejected(await call('enabled-missing', { kind: 'mcp-set-enabled', id: MISSING, enabled: true }), 'enabled-missing');
    rejected(await call('enabled-not-boolean', { kind: 'mcp-set-enabled', id: stdioId, enabled: 'yes' }), 'enabled-not-boolean');

    // 8. Check mcp-set-policy defaults, tool ask, deny and removal, and rejection of allow without a test.
    assert.equal(summaryOf(must(await call('policy-default-deny', { kind: 'mcp-set-policy', id: stdioId, defaultPolicy: 'deny' }), 'policy-default-deny'), stdioId).defaultPolicy, 'deny');
    must(await call('policy-tool-ask', { kind: 'mcp-set-policy', id: stdioId, tool: 'char_tool', policy: 'ask' }), 'policy-tool-ask');
    must(await call('policy-tool-deny', { kind: 'mcp-set-policy', id: stdioId, tool: 'char_other', policy: 'deny' }), 'policy-tool-deny');
    const cleared = must(await call('policy-tool-clear', { kind: 'mcp-set-policy', id: stdioId, tool: 'char_tool', policy: null }), 'policy-tool-clear');
    assert.deepStrictEqual(Object.keys(summaryOf(cleared, stdioId).tools), ['char_other']);
    rejected(await call('policy-tool-allow-untested', { kind: 'mcp-set-policy', id: stdioId, tool: 'char_other', policy: 'allow' }), 'policy-tool-allow-untested');
    must(await call('policy-default-allow', { kind: 'mcp-set-policy', id: stdioId, defaultPolicy: 'allow' }), 'policy-default-allow');
    const policyRefused = [
      ['policy-missing-id', { kind: 'mcp-set-policy', id: MISSING, defaultPolicy: 'ask' }],
      ['policy-bad-default', { kind: 'mcp-set-policy', id: stdioId, defaultPolicy: 'maybe' }],
      ['policy-bad-tool-policy', { kind: 'mcp-set-policy', id: stdioId, tool: 'char_tool', policy: 'maybe' }],
      ['policy-empty-tool', { kind: 'mcp-set-policy', id: stdioId, tool: '', policy: 'ask' }],
      ['policy-long-tool', { kind: 'mcp-set-policy', id: stdioId, tool: 'x'.repeat(129), policy: 'ask' }],
    ];
    for (const [label, request] of policyRefused) rejected(await call(label, request), label);

    // 9. mcp-calls has no history because no session has called a tool.
    assert.deepStrictEqual(must(await call('calls-empty', { kind: 'mcp-calls', id: stdioId }), 'calls-empty').calls, []);
    must(await call('calls-limit-5', { kind: 'mcp-calls', id: remoteId, limit: 5 }), 'calls-limit-5');
    rejected(await call('calls-missing', { kind: 'mcp-calls', id: MISSING }), 'calls-missing');
    rejected(await call('calls-limit-0', { kind: 'mcp-calls', id: stdioId, limit: 0 }), 'calls-limit-0');
    rejected(await call('calls-limit-101', { kind: 'mcp-calls', id: stdioId, limit: 101 }), 'calls-limit-101');

    // 10. mcp-oauth-port binds briefly to 127.0.0.1:0 and saves a free port. Record only range and equality checks.
    const portFirst = must(await session.raw({ kind: 'mcp-oauth-port' }), 'oauth-port').port;
    const portSecond = must(await session.raw({ kind: 'mcp-oauth-port' }), 'oauth-port-again').port;
    session.steps.push({
      step: 'oauth-port',
      request: { kind: 'mcp-oauth-port' },
      response: { value: { inRange: inPortRange(portFirst), againSame: portSecond === portFirst } },
    });
    assert.equal(inPortRange(portFirst), true);
    assert.equal(portSecond, portFirst);
    const withPort = must(await session.raw({ kind: 'snapshot' }), 'snapshot-after-port');
    assert.equal(withPort.mcp.oauthPort, portFirst);
    rejected(await call('oauth-port-change-not-boolean', { kind: 'mcp-oauth-port', change: 'yes' }), 'oauth-port-change-not-boolean');


    // 12. Login, secrets and tests either do nothing or fail before external access due to missing IDs, no active login, unavailable secure storage or empty secrets.
    must(await call('login-cancel-no-login', { kind: 'mcp-login-cancel', id: stdioId }), 'login-cancel-no-login');
    rejected(await call('login-cancel-missing', { kind: 'mcp-login-cancel', id: MISSING }), 'login-cancel-missing');
    rejected(await call('login-finish-not-waiting', { kind: 'mcp-login-finish', id: stdioId, url: 'http://127.0.0.1:1/oauth/callback?state=char' }), 'login-finish-not-waiting');
    rejected(await call('login-finish-empty-url', { kind: 'mcp-login-finish', id: stdioId, url: '' }), 'login-finish-empty-url');
    rejected(await call('login-local', { kind: 'mcp-login', id: remoteId }, { remote: false }), 'login-local');
    rejected(await call('login-remote', { kind: 'mcp-login', id: remoteId }, { remote: true }), 'login-remote');
    rejected(await call('login-missing', { kind: 'mcp-login', id: MISSING }), 'login-missing');
    rejected(await call('logout-not-oauth', { kind: 'mcp-logout', id: stdioId }), 'logout-not-oauth');
    rejected(await call('logout-missing', { kind: 'mcp-logout', id: MISSING }), 'logout-missing');
    rejected(await call('secret-store-mcp-env', { kind: 'secret-store', target: 'mcp', key: `${stdioId}/env/CHAR_TOKEN`, value: DUMMY }), 'secret-store-mcp-env');
    rejected(await call('secret-store-mcp-bad-key', { kind: 'secret-store', target: 'mcp', key: 'not a key', value: DUMMY }), 'secret-store-mcp-bad-key');
    rejected(await call('test-missing', { kind: 'mcp-test', id: MISSING }), 'test-missing');
    rejected(await call('test-secret-empty', { kind: 'mcp-test', id: stdioId }), 'test-secret-empty');
    rejected(await call('test-long-id', { kind: 'mcp-test', id: 'a'.repeat(65) }), 'test-long-id');

    // 13. The isolated home lacks Claude and Codex settings and the Codex executable is missing. Import returns no candidates and one Codex lookup error.
    const scan = must(await call('import-scan', { kind: 'mcp-import-scan' }), 'import-scan');
    assert.deepStrictEqual(scan.candidates, []);
    must(await call('import-scan-project', { kind: 'mcp-import-scan', projectId }), 'import-scan-project');
    await call('import-scan-missing-project', { kind: 'mcp-import-scan', projectId: MISSING });
    rejected(await call('import-missing-key', { kind: 'mcp-import', keys: ['claude-user::lair-char-none'] }), 'import-missing-key');
    rejected(await call('import-empty-keys', { kind: 'mcp-import', keys: [] }), 'import-empty-keys');


    // 15. Restarting with the same data directory preserves both servers, policies, port and user MCP settings.
    must(await call('claude-user-mcp-on-again', { kind: 'set-claude-user-mcp', enabled: true }), 'claude-user-mcp-on-again');
    must(await call('codex-user-mcp-off-again', { kind: 'set-codex-user-mcp', enabled: false }), 'codex-user-mcp-off-again');
    const beforeRestart = rawState(must(await call('snapshot-before-restart', { kind: 'snapshot' }), 'snapshot-before-restart'));
    assert.equal(beforeRestart.servers.length, 2);
    await session.close();
    const tablesBeforeRestart = session.rawDump(['app_settings', 'mcp_calls']);
    await session.start();
    const afterRestart = rawState(must(await call('snapshot-after-restart', { kind: 'snapshot' }), 'snapshot-after-restart'));
    assert.deepStrictEqual(afterRestart, beforeRestart);
    must(await call('get-stdio-after-restart', { kind: 'mcp-get', id: stdioId }), 'get-stdio-after-restart');
    await session.close();
    const tablesAfterRestart = session.rawDump(['app_settings', 'mcp_calls']);
    await session.start();

    // 16. Delete servers individually. Repeated deletion and reads of deleted servers fail.
    must(await call('delete-remote', { kind: 'mcp-delete', id: remoteId }), 'delete-remote');
    const afterDelete = must(await call('delete-stdio', { kind: 'mcp-delete', id: stdioId }), 'delete-stdio');
    assert.deepStrictEqual(afterDelete.mcp.servers, []);
    rejected(await call('delete-again', { kind: 'mcp-delete', id: stdioId }), 'delete-again');
    rejected(await call('calls-after-delete', { kind: 'mcp-calls', id: stdioId }), 'calls-after-delete');
    rejected(await call('get-after-delete', { kind: 'mcp-get', id: stdioId }), 'get-after-delete');
    must(await call('snapshot-final', { kind: 'snapshot' }), 'snapshot-final');

    await session.close();
    const tablesFinal = session.rawDump(['app_settings', 'mcp_calls']);
    session.assertTimes();
    const tables = {
      beforeRestart: { settings: settingsView(tablesBeforeRestart), mcpCalls: tablesBeforeRestart.mcp_calls },
      afterRestart: { settings: settingsView(tablesAfterRestart), mcpCalls: tablesAfterRestart.mcp_calls },
      final: { settings: settingsView(tablesFinal), mcpCalls: tablesFinal.mcp_calls },
    };
    checkBaseline('M1-mcp', { steps: session.steps, tables: session.normalizer.normalize(tables, 'tables') });
  });
});
