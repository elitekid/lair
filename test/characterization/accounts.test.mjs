// Inspect initial account fields and create two extra Claude accounts and one Codex account. Reject duplicates, long names and unsupported engines.
// Exercise account-rename (extra account, engine login alias, collision, missing account) and set-default-account (extra, 'default', null, wrong engine, missing).
// Test engine-login-remove and restore with missing, cross-engine or unknown replacements, 'default' after removal, restoration and already active logins.
// Cover provider creation refusals, account-provider-update, account-provider-models and secret-store target 'provider' refusals.
// Reopen the same data directory and compare account fields.
//
// Cover service.ts execution and validation for account-create, account-rename, set-default-account, engine-login-remove, engine-login-restore, account-provider-update,
// account-provider-models and secret-store (provider). Capture per-engine account IDs, names, provider settings and hasKey,
// newChatDefault.accounts and engineLogins. Omit full snapshots and machine-dependent state, detail, limits and timestamps.
// The server harness (src/server/backend-worker.ts without previewBrowser) uses runtime.ts bindProviderBridge(undefined, true).
// The server rejects provider creation and immediately refuses secret-store provider. It emits neither 'provider-accounts' nor 'provider-key-store'.
// Record these refusals and the empty events array. With the backend closed, insert one provider account directly into app_settings
// (read through buildProviderConfig) to capture server refusals for account-provider-update and account-provider-models.
// Desktop-only paths include provider creation, model changes, key storage success and failure ('provider-key-store' to 'provider-key-stored'), shutdown during storage,
// the 20-second timeout, missing-key refusals in account-provider-models and successful network requests.
// Exclude machine-dependent account-login, engine-login and account-delete checks, engine execution and installation, networking and OAuth.
// The normalizer leaves account IDs (acc_ plus 16 digits) intact. Map them to <acc-N> in discovery order. Record only fake key presence and length.
// The harness points engine executables at missing files under the temporary root. No engine runs and all files stay under that root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, startBackend } from './harness/scenario.mjs';
import { createNormalizer } from './harness/normalize.mjs';

const ACCOUNT_ID = /acc_[a-f\d]{16}/g;
const MISSING_ACCOUNT = 'acc_0000000000000000';
const SEEDED_ACCOUNT = 'acc_0123456789abcdef';
const FAKE_KEY = 'fake-key-for-char-test';
const SEEDED_AT = '2026-05-01T00:00:00.000Z';
const CLOSED_URL = 'http://127.0.0.1:9/v1';
const LONG = (count) => '가'.repeat(count);

test('K1 계정 요청', async () => {
  const box = await makeSandbox();
  const normalizer = createNormalizer();
  for (const [path, label] of [[box.directory, '<dir>'], [box.root, '<root>']]) {
    normalizer.addLiteral(path, label);
    try { normalizer.addLiteral(realpathSync(path), label); } catch { /* Keep only the original path if missing. */ }
  }
  let backend = null;
  const steps = [];
  const start = async () => { backend = await startBackend({ directory: box.directory, home: box.home, root: box.root }); };
  let failed = false;
  try {
    await start();

    // Assign account aliases in discovery order and apply them to all string values before recording. Leave property names intact.
    const aliases = new Map();
    const aliasOf = (id) => { if (!aliases.has(id)) aliases.set(id, `<acc-${aliases.size + 1}>`); return aliases.get(id); };
    const scrub = (text) => text.split(FAKE_KEY).join('<fake-key>').replace(ACCOUNT_ID, aliasOf);
    const prep = (value) => {
      if (Array.isArray(value)) return value.map(prep);
      if (typeof value === 'string') return scrub(value);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, prep(item)]));
      return value;
    };
    const show = (value, label) => normalizer.normalize(prep(value), label);

    // Extract only account fields. Omit state, descriptions, limits and timestamps.
    const isSnapshot = (value) => Boolean(value) && typeof value === 'object' && !value.rejected && value.engines && value.newChatDefault;
    const stateOf = (snapshot) => {
      const accounts = {};
      for (const [engine, info] of Object.entries(snapshot.engines)) {
        if (!info.accounts?.length) continue;
        accounts[engine] = info.accounts.map(account => ({
          id: account.id, name: account.name, provider: account.provider ?? null,
          hasKey: account.hasKey ?? null, providerInvalid: account.providerInvalid ?? null,
        }));
      }
      return { accounts, newChatAccounts: snapshot.newChatDefault.accounts ?? {}, engineLogins: snapshot.engineLogins ?? null };
    };
    // Record only secret presence and length in baselines.
    const requestView = (request) => {
      if (request?.kind !== 'secret-store' || !('value' in request)) return request;
      const value = request.value;
      return { ...request, value: typeof value === 'string' ? { present: value.length > 0, length: value.length } : { type: typeof value } };
    };
    const eventView = (event) => {
      if (!event || typeof event !== 'object' || !('value' in event)) return event;
      const value = event.value;
      return { ...event, value: typeof value === 'string' ? { present: value.length > 0, length: value.length } : { type: typeof value } };
    };
    const WATCHED = /^(provider|secret)/;

    // Record each response (account fields or error and code) with intervening provider and secret events.
    const call = async (label, request, options) => {
      backend.events.splice(0);
      const response = await backend.request(request, options);
      const events = backend.events.splice(0).filter(item => WATCHED.test(String(item?.kind ?? ''))).map(eventView);
      const shown = 'value' in response && isSnapshot(response.value) ? { value: stateOf(response.value) } : response;
      steps.push({ step: label, request: show(requestView(request), `${label}.request`), response: show(shown, label), events: show(events, `${label}.events`) });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    // Refusals must include an error.
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    const note = (label, data) => steps.push({ step: label, note: show(data, label) });
    const idOf = (snapshot, engine, name) => {
      const found = snapshot.engines[engine]?.accounts?.find(item => item.name === name);
      assert.ok(found, `${engine} 계정 ${name} 이 스냅숏에 있어야 해`);
      return found.id;
    };
    const snapshotState = async (label) => stateOf(must(await call(label, { kind: 'snapshot' }), label));

    // 1. Initial state.
    const initial = await snapshotState('snapshot-initial');
    assert.deepEqual(initial.accounts, {});

    // 2. Extra account creation and refusals.
    const created1 = must(await call('create-claude-account', { kind: 'account-create', engine: 'claude', name: '시험 계정' }), 'create-claude-account');
    const acc1 = idOf(created1, 'claude', '시험 계정');
    assert.match(acc1, /^acc_[a-f\d]{16}$/);
    rejected(await call('reject-create-duplicate-name', { kind: 'account-create', engine: 'claude', name: '시험 계정' }), 'reject-create-duplicate-name');
    rejected(await call('reject-create-duplicate-name-padded', { kind: 'account-create', engine: 'claude', name: '  시험 계정  ' }), 'reject-create-duplicate-name-padded');
    rejected(await call('reject-create-name-201', { kind: 'account-create', engine: 'claude', name: LONG(201) }), 'reject-create-name-201');
    rejected(await call('reject-create-name-41', { kind: 'account-create', engine: 'claude', name: LONG(41) }), 'reject-create-name-41');
    rejected(await call('reject-create-name-blank', { kind: 'account-create', engine: 'claude', name: '   ' }), 'reject-create-name-blank');
    rejected(await call('reject-create-name-not-string', { kind: 'account-create', engine: 'claude', name: 7 }), 'reject-create-name-not-string');
    rejected(await call('reject-create-engine-opencode', { kind: 'account-create', engine: 'opencode', name: '시험 계정' }), 'reject-create-engine-opencode');
    rejected(await call('reject-create-engine-kiro', { kind: 'account-create', engine: 'kiro', name: '시험 계정' }), 'reject-create-engine-kiro');
    rejected(await call('reject-create-engine-unknown', { kind: 'account-create', engine: 'nope', name: '시험 계정' }), 'reject-create-engine-unknown');
    const created2 = must(await call('create-claude-account-second', { kind: 'account-create', engine: 'claude', name: '두번째 계정' }), 'create-claude-account-second');
    const acc2 = idOf(created2, 'claude', '두번째 계정');
    const created3 = must(await call('create-codex-account', { kind: 'account-create', engine: 'codex', name: '코덱스 계정' }), 'create-codex-account');
    const accCodex = idOf(created3, 'codex', '코덱스 계정');
    // Different engines can reuse a name.
    must(await call('create-codex-account-same-name', { kind: 'account-create', engine: 'codex', name: '시험 계정' }), 'create-codex-account-same-name');

    // 3. Renaming.
    must(await call('rename-account', { kind: 'account-rename', engine: 'claude', account: acc1, name: '이름 바뀐 계정' }), 'rename-account');
    must(await call('rename-account-same-padded', { kind: 'account-rename', engine: 'claude', account: acc1, name: '  이름 바뀐 계정  ' }), 'rename-account-same-padded');
    rejected(await call('reject-rename-conflict-account', { kind: 'account-rename', engine: 'claude', account: acc1, name: '두번째 계정' }), 'reject-rename-conflict-account');
    must(await call('rename-engine-login-alias', { kind: 'account-rename', engine: 'claude', account: 'default', name: '내 로그인' }), 'rename-engine-login-alias');
    rejected(await call('reject-rename-engine-login-conflict-account', { kind: 'account-rename', engine: 'claude', account: 'default', name: '이름 바뀐 계정' }), 'reject-rename-engine-login-conflict-account');
    rejected(await call('reject-rename-account-conflict-engine-login', { kind: 'account-rename', engine: 'claude', account: acc1, name: '내 로그인' }), 'reject-rename-account-conflict-engine-login');
    rejected(await call('reject-rename-engine-login-name-41', { kind: 'account-rename', engine: 'claude', account: 'default', name: LONG(41) }), 'reject-rename-engine-login-name-41');
    rejected(await call('reject-rename-name-201', { kind: 'account-rename', engine: 'claude', account: acc1, name: LONG(201) }), 'reject-rename-name-201');
    rejected(await call('reject-rename-missing-account', { kind: 'account-rename', engine: 'claude', account: MISSING_ACCOUNT, name: '없는 계정' }), 'reject-rename-missing-account');
    rejected(await call('reject-rename-other-engine-account', { kind: 'account-rename', engine: 'claude', account: accCodex, name: '다른 엔진' }), 'reject-rename-other-engine-account');
    rejected(await call('reject-rename-account-id-shape', { kind: 'account-rename', engine: 'claude', account: 'acc_short', name: '모양 틀림' }), 'reject-rename-account-id-shape');

    // 4. Default account for new chats.
    must(await call('default-to-account', { kind: 'set-default-account', engine: 'claude', account: acc1 }), 'default-to-account');
    must(await call('default-to-engine-login', { kind: 'set-default-account', engine: 'claude', account: 'default' }), 'default-to-engine-login');
    must(await call('default-to-none', { kind: 'set-default-account', engine: 'claude', account: null }), 'default-to-none');
    rejected(await call('reject-default-other-engine-account', { kind: 'set-default-account', engine: 'claude', account: accCodex }), 'reject-default-other-engine-account');
    rejected(await call('reject-default-missing-account', { kind: 'set-default-account', engine: 'claude', account: MISSING_ACCOUNT }), 'reject-default-missing-account');
    rejected(await call('reject-default-account-shape', { kind: 'set-default-account', engine: 'claude', account: 'acc_short' }), 'reject-default-account-shape');
    rejected(await call('reject-default-account-undefined', { kind: 'set-default-account', engine: 'claude' }), 'reject-default-account-undefined');
    must(await call('default-codex-to-account', { kind: 'set-default-account', engine: 'codex', account: accCodex }), 'default-codex-to-account');
    must(await call('default-back-to-engine-login', { kind: 'set-default-account', engine: 'claude', account: 'default' }), 'default-back-to-engine-login');
    must(await call('default-codex-back-to-engine-login', { kind: 'set-default-account', engine: 'codex', account: 'default' }), 'default-codex-back-to-engine-login');

    // 5. Remove and restore engine login. Removal requires a replacement when engine login is the new chat default.
    rejected(await call('reject-remove-without-replacement', { kind: 'engine-login-remove', engine: 'claude' }), 'reject-remove-without-replacement');
    rejected(await call('reject-remove-replacement-other-engine', { kind: 'engine-login-remove', engine: 'claude', replacement: accCodex }), 'reject-remove-replacement-other-engine');
    rejected(await call('reject-remove-replacement-missing', { kind: 'engine-login-remove', engine: 'claude', replacement: MISSING_ACCOUNT }), 'reject-remove-replacement-missing');
    rejected(await call('reject-remove-replacement-shape', { kind: 'engine-login-remove', engine: 'claude', replacement: 'default' }), 'reject-remove-replacement-shape');
    must(await call('remove-with-replacement', { kind: 'engine-login-remove', engine: 'claude', replacement: acc1 }), 'remove-with-replacement');
    must(await call('remove-again-is-noop', { kind: 'engine-login-remove', engine: 'claude' }), 'remove-again-is-noop');
    rejected(await call('reject-default-engine-login-while-removed', { kind: 'set-default-account', engine: 'claude', account: 'default' }), 'reject-default-engine-login-while-removed');
    must(await call('default-to-account-while-removed', { kind: 'set-default-account', engine: 'claude', account: acc2 }), 'default-to-account-while-removed');
    must(await call('restore', { kind: 'engine-login-restore', engine: 'claude' }), 'restore');
    must(await call('restore-again-is-noop', { kind: 'engine-login-restore', engine: 'claude' }), 'restore-again-is-noop');
    must(await call('restore-never-removed-engine-is-noop', { kind: 'engine-login-restore', engine: 'codex' }), 'restore-never-removed-engine-is-noop');
    must(await call('default-to-engine-login-after-restore', { kind: 'set-default-account', engine: 'claude', account: 'default' }), 'default-to-engine-login-after-restore');
    must(await call('remove-with-replacement-none', { kind: 'engine-login-remove', engine: 'claude', replacement: null }), 'remove-with-replacement-none');
    must(await call('restore-after-none', { kind: 'engine-login-restore', engine: 'claude' }), 'restore-after-none');
    // Restoration rejects alias collisions with extra accounts while marked removed. Write validation prevents creating this collision, so skip it.
    must(await call('default-to-second-account', { kind: 'set-default-account', engine: 'claude', account: acc2 }), 'default-to-second-account');
    rejected(await call('reject-restore-engine-shape', { kind: 'engine-login-restore', engine: 'nope' }), 'reject-restore-engine-shape');

    // 6. The server entry point cannot create provider accounts.
    backend.post({ kind: 'provider-keys', keys: {} });
    note('post-provider-keys-empty', { posted: 'provider-keys', keys: 0 });
    rejected(await call('reject-create-provider-custom', { kind: 'account-create', engine: 'claude', name: '연결 계정',
      provider: { kind: 'custom', baseUrl: CLOSED_URL, models: ['char-model'], needsKey: true } }), 'reject-create-provider-custom');
    rejected(await call('reject-create-provider-local', { kind: 'account-create', engine: 'codex', name: '이 컴퓨터 모델',
      provider: { kind: 'local', baseUrl: 'http://127.0.0.1:9', models: ['char-model'] } }), 'reject-create-provider-local');
    rejected(await call('reject-create-provider-api-key', { kind: 'account-create', engine: 'claude', name: '키 계정', provider: { kind: 'api-key' } }), 'reject-create-provider-api-key');
    rejected(await call('reject-create-provider-not-object', { kind: 'account-create', engine: 'claude', name: '연결 계정', provider: 'custom' }), 'reject-create-provider-not-object');
    rejected(await call('reject-create-provider-null', { kind: 'account-create', engine: 'claude', name: '연결 계정', provider: null }), 'reject-create-provider-null');
    // Name validation precedes the server refusal.
    rejected(await call('reject-create-provider-duplicate-name', { kind: 'account-create', engine: 'claude', name: '두번째 계정',
      provider: { kind: 'custom', baseUrl: CLOSED_URL, models: [], needsKey: false } }), 'reject-create-provider-duplicate-name');
    await snapshotState('state-after-provider-create-rejections');

    // Provider requests on a regular extra account.
    rejected(await call('reject-update-not-provider-account', { kind: 'account-provider-update', accountId: acc2, models: ['char-model'] }), 'reject-update-not-provider-account');
    rejected(await call('reject-update-missing-account', { kind: 'account-provider-update', accountId: MISSING_ACCOUNT, models: ['char-model'] }), 'reject-update-missing-account');
    rejected(await call('reject-update-needs-key-shape', { kind: 'account-provider-update', accountId: acc2, needsKey: 'yes' }), 'reject-update-needs-key-shape');
    rejected(await call('reject-update-models-shape', { kind: 'account-provider-update', accountId: acc2, models: [1] }), 'reject-update-models-shape');
    rejected(await call('reject-update-models-65', { kind: 'account-provider-update', accountId: acc2, models: Array.from({ length: 65 }, (_, index) => `m${index}`) }), 'reject-update-models-65');
    rejected(await call('reject-update-account-shape', { kind: 'account-provider-update', accountId: 'acc_short' }), 'reject-update-account-shape');
    rejected(await call('reject-models-not-provider-account', { kind: 'account-provider-models', accountId: acc2 }), 'reject-models-not-provider-account');
    rejected(await call('reject-models-missing-account', { kind: 'account-provider-models', accountId: MISSING_ACCOUNT }), 'reject-models-missing-account');
    rejected(await call('reject-models-account-shape', { kind: 'account-provider-models', accountId: 'nope' }), 'reject-models-account-shape');

    // Insert a provider account directly into storage while closed and reopen the same data directory.
    await backend.close();
    const db = new DatabaseSync(join(box.directory, 'lair.sqlite'));
    try {
      const row = db.prepare('SELECT record FROM app_settings WHERE id=1').get();
      assert.ok(row, 'app_settings 행이 있어야 해');
      const record = JSON.parse(row.record);
      record.accounts = [...(record.accounts ?? []), { id: SEEDED_ACCOUNT, engine: 'claude', name: '연결 계정', createdAt: SEEDED_AT,
        provider: { kind: 'custom', baseUrl: CLOSED_URL, models: ['char-model'], needsKey: true, auth: 'bearer' } }];
      db.prepare('UPDATE app_settings SET record=? WHERE id=1').run(JSON.stringify(record));
    } finally { db.close(); }
    await start();
    const seeded = await snapshotState('state-after-seed-provider-account');
    assert.ok(seeded.accounts.claude.some(account => account.id === SEEDED_ACCOUNT && account.provider?.kind === 'custom'), '연결 계정이 읽혀야 해');

    rejected(await call('reject-update-provider-server-edition', { kind: 'account-provider-update', accountId: SEEDED_ACCOUNT, models: ['char-model', 'second-model'] }), 'reject-update-provider-server-edition');
    rejected(await call('reject-update-provider-needs-key-server-edition', { kind: 'account-provider-update', accountId: SEEDED_ACCOUNT, needsKey: false }), 'reject-update-provider-needs-key-server-edition');
    rejected(await call('reject-models-provider-server-edition', { kind: 'account-provider-models', accountId: SEEDED_ACCOUNT }), 'reject-models-provider-server-edition');
    rejected(await call('reject-rename-provider-account-conflict', { kind: 'account-rename', engine: 'claude', account: SEEDED_ACCOUNT, name: '이름 바뀐 계정' }), 'reject-rename-provider-account-conflict');
    must(await call('rename-provider-account', { kind: 'account-rename', engine: 'claude', account: SEEDED_ACCOUNT, name: '바뀐 연결 계정' }), 'rename-provider-account');
    must(await call('default-to-provider-account', { kind: 'set-default-account', engine: 'claude', account: SEEDED_ACCOUNT }), 'default-to-provider-account');
    must(await call('default-back-to-second-account', { kind: 'set-default-account', engine: 'claude', account: acc2 }), 'default-back-to-second-account');

    // 7. The server immediately rejects secret-store provider without emitting 'provider-key-store'.
    rejected(await call('reject-secret-store-provider-server-edition', { kind: 'secret-store', target: 'provider', accountId: SEEDED_ACCOUNT, value: FAKE_KEY }), 'reject-secret-store-provider-server-edition');
    rejected(await call('reject-secret-store-provider-clear-server-edition', { kind: 'secret-store', target: 'provider', accountId: SEEDED_ACCOUNT, value: '' }), 'reject-secret-store-provider-clear-server-edition');
    rejected(await call('reject-secret-store-not-provider-account', { kind: 'secret-store', target: 'provider', accountId: acc2, value: FAKE_KEY }), 'reject-secret-store-not-provider-account');
    rejected(await call('reject-secret-store-missing-account', { kind: 'secret-store', target: 'provider', accountId: MISSING_ACCOUNT, value: FAKE_KEY }), 'reject-secret-store-missing-account');
    rejected(await call('reject-secret-store-value-not-string', { kind: 'secret-store', target: 'provider', accountId: SEEDED_ACCOUNT, value: 7 }), 'reject-secret-store-value-not-string');
    rejected(await call('reject-secret-store-value-blank', { kind: 'secret-store', target: 'provider', accountId: SEEDED_ACCOUNT, value: '   ' }), 'reject-secret-store-value-blank');
    rejected(await call('reject-secret-store-value-control', { kind: 'secret-store', target: 'provider', accountId: SEEDED_ACCOUNT, value: 'bad\nkey' }), 'reject-secret-store-value-control');
    rejected(await call('reject-secret-store-value-too-long', { kind: 'secret-store', target: 'provider', accountId: SEEDED_ACCOUNT, value: 'k'.repeat(4097) }), 'reject-secret-store-value-too-long');
    rejected(await call('reject-secret-store-account-shape', { kind: 'secret-store', target: 'provider', accountId: 'nope', value: FAKE_KEY }), 'reject-secret-store-account-shape');
    // A storage result from the main process has no effect without a pending request. The next request should succeed normally.
    backend.post({ kind: 'provider-key-stored', id: 'no-such-request', ok: true });
    backend.post({ kind: 'provider-key-stored', id: 'no-such-request', ok: false, error: '시험 실패' });
    note('post-provider-key-stored-without-waiter', { posted: 'provider-key-stored', ids: ['no-such-request', 'no-such-request'] });
    await snapshotState('state-after-key-stored-without-waiter');

    // 8. Skip shutdown during storage because the server never starts waiting.

    // 9. Reopen the same data directory and verify account fields persist.
    const before = await snapshotState('state-before-restart');
    await backend.close();
    await start();
    const after = await snapshotState('state-after-restart');
    assert.deepEqual(after, before, '재기동 뒤 계정 칸이 같아야 해');

    assert.ok(steps.length >= 80 && steps.length <= 140, `단계 수: ${steps.length}`);
    checkBaseline('K1-accounts', { steps });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { if (backend) await backend.close(); } catch (error) { if (!failed) throw error; } finally { await box.remove(); }
  }
});

// Use the desktop entry point (previewBrowser: true) for provider flows rejected by the server above.
// Cover provider creation, model and key requirement changes, renaming, 'provider-accounts' notifications, key storage ('provider-key-store' to 'provider-key-stored')
// success and failure, shutdown during storage and account fields after reopening the same data directory. Record only key presence and length.
// Exclude account-provider-models network success (real requests target a closed address), the 20-second timeout, engine login, execution and installation.
test('K1 계정 요청 데스크톱 입구', async () => {
  const box = await makeSandbox();
  const normalizer = createNormalizer();
  for (const [path, label] of [[box.directory, '<dir>'], [box.root, '<root>']]) {
    normalizer.addLiteral(path, label);
    try { normalizer.addLiteral(realpathSync(path), label); } catch { /* Keep only the original path if missing. */ }
  }
  let backend = null;
  const steps = [];
  const start = async () => { backend = await startBackend({ directory: box.directory, home: box.home, root: box.root, desktop: true }); };
  let failed = false;
  try {
    await start();

    // Assign account aliases in discovery order and apply them to all string values before recording. Leave property names intact.
    const aliases = new Map();
    const aliasOf = (id) => { if (!aliases.has(id)) aliases.set(id, `<acc-${aliases.size + 1}>`); return aliases.get(id); };
    const scrub = (text) => text.split(FAKE_KEY).join('<fake-key>').replace(ACCOUNT_ID, aliasOf);
    const prep = (value) => {
      if (Array.isArray(value)) return value.map(prep);
      if (typeof value === 'string') return scrub(value);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, prep(item)]));
      return value;
    };
    const show = (value, label) => normalizer.normalize(prep(value), label);

    // Extract only account fields. Omit state, descriptions, limits and timestamps.
    const isSnapshot = (value) => Boolean(value) && typeof value === 'object' && !value.rejected && value.engines && value.newChatDefault;
    const stateOf = (snapshot) => {
      const accounts = {};
      for (const [engine, info] of Object.entries(snapshot.engines)) {
        if (!info.accounts?.length) continue;
        accounts[engine] = info.accounts.map(account => ({
          id: account.id, name: account.name, provider: account.provider ?? null,
          hasKey: account.hasKey ?? null, providerInvalid: account.providerInvalid ?? null,
        }));
      }
      return { accounts, newChatAccounts: snapshot.newChatDefault.accounts ?? {}, engineLogins: snapshot.engineLogins ?? null };
    };
    // Record only secret presence and length in baselines.
    const requestView = (request) => {
      if (request?.kind !== 'secret-store' || !('value' in request)) return request;
      const value = request.value;
      return { ...request, value: typeof value === 'string' ? { present: value.length > 0, length: value.length } : { type: typeof value } };
    };
    const eventView = (event) => {
      if (!event || typeof event !== 'object' || !('value' in event)) return event;
      const value = event.value;
      return { ...event, value: typeof value === 'string' ? { present: value.length > 0, length: value.length } : { type: typeof value } };
    };
    const WATCHED = /^(provider|secret)/;

    // After the response, record intervening provider and secret events together. Filter out desktop browser, app action and sync key messages.
    const record = (label, request, response) => {
      const events = backend.events.splice(0).filter(item => WATCHED.test(String(item?.kind ?? ''))).map(eventView);
      const shown = 'value' in response && isSnapshot(response.value) ? { value: stateOf(response.value) } : response;
      steps.push({ step: label, request: show(requestView(request), `${label}.request`), response: show(shown, label), events: show(events, `${label}.events`) });
    };
    const call = async (label, request, options) => {
      backend.events.splice(0);
      const response = await backend.request(request, options);
      record(label, request, response);
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    // Refusals must include an error.
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    const note = (label, data) => steps.push({ step: label, note: show(data, label) });
    const idOf = (snapshot, engine, name) => {
      const found = snapshot.engines[engine]?.accounts?.find(item => item.name === name);
      assert.ok(found, `${engine} 계정 ${name} 이 스냅숏에 있어야 해`);
      return found.id;
    };
    const snapshotState = async (label) => stateOf(must(await call(label, { kind: 'snapshot' }), label));
    // Poll every 20 ms for up to 5 seconds. Leave events in the array for the next recording.
    const waitForEvent = async (kind) => {
      for (let waited = 0; waited <= 5000; waited += 20) {
        const found = backend.events.find(item => item?.kind === kind);
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error(`${kind} 메시지가 5초 안에 오지 않았어.`);
    };
    // Keep the request promise pending until 'provider-key-store' arrives. Reply with the matching ID and record the resolved response.
    const storeKey = async (label, accountId, answer) => {
      backend.events.splice(0);
      const request = { kind: 'secret-store', target: 'provider', accountId, value: FAKE_KEY };
      const promise = backend.request(request);
      promise.catch(() => { /* Prevent unhandled rejections if waiting fails. The await below still receives the error. */ });
      const stored = await waitForEvent('provider-key-store');
      assert.equal(typeof stored.id, 'string');
      backend.post({ kind: 'provider-key-stored', id: stored.id, ...answer });
      const response = await promise;
      record(label, request, response);
      note(`${label}-posted`, { posted: 'provider-key-stored', id: stored.id, ...answer });
      return response;
    };

    // 1. During initialization, announceProviderAccounts emits an empty list because there are no accounts yet.
    const startEvents = backend.events.splice(0).filter(item => WATCHED.test(String(item?.kind ?? ''))).map(eventView);
    steps.push({ step: 'events-after-start', events: show(startEvents, 'events-after-start') });
    // Desktop runtime.ts leaves keys locked at startup. Send an empty bundle as the main process would.
    backend.post({ kind: 'provider-keys', keys: {} });
    note('post-provider-keys-empty', { posted: 'provider-keys', keys: 0 });
    const initial = await snapshotState('snapshot-initial');
    assert.deepEqual(initial.accounts, {});

    // 2. Create a Claude provider account with a custom URL and a regular extra account on the same engine.
    const createdProvider = must(await call('create-claude-provider-account', { kind: 'account-create', engine: 'claude', name: '연결 계정',
      provider: { kind: 'custom', baseUrl: CLOSED_URL, models: ['char-model'], needsKey: true } }), 'create-claude-provider-account');
    const accProvider = idOf(createdProvider, 'claude', '연결 계정');
    assert.match(accProvider, /^acc_[a-f\d]{16}$/);
    const createdPlain = must(await call('create-claude-plain-account', { kind: 'account-create', engine: 'claude', name: '일반 계정' }), 'create-claude-plain-account');
    const accPlain = idOf(createdPlain, 'claude', '일반 계정');

    // 3. Test account-provider-update model lists, mutable custom key requirements and refusals for regular or missing accounts.
    must(await call('update-provider-models', { kind: 'account-provider-update', accountId: accProvider, models: ['char-model', 'second-model'] }), 'update-provider-models');
    rejected(await call('reject-update-plain-account', { kind: 'account-provider-update', accountId: accPlain, models: ['char-model'] }), 'reject-update-plain-account');
    rejected(await call('reject-update-missing-account', { kind: 'account-provider-update', accountId: MISSING_ACCOUNT, models: ['char-model'] }), 'reject-update-missing-account');
    rejected(await call('reject-update-models-duplicate', { kind: 'account-provider-update', accountId: accProvider, models: ['char-model', 'char-model'] }), 'reject-update-models-duplicate');

    // 4. account-provider-models rejects missing required keys in memory before network access. Skip network success.
    rejected(await call('reject-models-needs-key', { kind: 'account-provider-models', accountId: accProvider }), 'reject-models-needs-key');
    rejected(await call('reject-models-plain-account', { kind: 'account-provider-models', accountId: accPlain }), 'reject-models-plain-account');
    must(await call('update-provider-needs-key-false', { kind: 'account-provider-update', accountId: accProvider, needsKey: false }), 'update-provider-needs-key-false');
    must(await call('update-provider-needs-key-true', { kind: 'account-provider-update', accountId: accProvider, needsKey: true }), 'update-provider-needs-key-true');

    // 5. Renaming a provider account announces the ID list again.
    must(await call('rename-provider-account', { kind: 'account-rename', engine: 'claude', account: accProvider, name: '바뀐 연결 계정' }), 'rename-provider-account');
    rejected(await call('reject-rename-provider-account-conflict', { kind: 'account-rename', engine: 'claude', account: accProvider, name: '일반 계정' }), 'reject-rename-provider-account-conflict');

    // 6. Test key storage success and failure. Response hasKey reflects the backend's in-memory key bundle.
    // Successful storage alone leaves memory unchanged. The main process must send the account key via 'provider-keys' to update hasKey.
    must(await storeKey('secret-store-provider-ok', accProvider, { ok: true }), 'secret-store-provider-ok');
    await snapshotState('state-after-key-stored-ok');
    backend.post({ kind: 'provider-keys', keys: { [accProvider]: FAKE_KEY } });
    note('post-provider-keys-with-key', { posted: 'provider-keys', accounts: [accProvider], keyLength: FAKE_KEY.length });
    await snapshotState('state-after-provider-keys-with-key');
    rejected(await storeKey('secret-store-provider-failed', accProvider, { ok: false, error: '시험 실패' }), 'secret-store-provider-failed');
    backend.post({ kind: 'provider-keys', keys: {} });
    note('post-provider-keys-cleared', { posted: 'provider-keys', keys: 0 });
    await snapshotState('state-after-provider-keys-cleared');

    // 7. Reject regular accounts, missing accounts and malformed values without emitting 'provider-key-store'.
    rejected(await call('reject-secret-store-plain-account', { kind: 'secret-store', target: 'provider', accountId: accPlain, value: FAKE_KEY }), 'reject-secret-store-plain-account');
    rejected(await call('reject-secret-store-missing-account', { kind: 'secret-store', target: 'provider', accountId: MISSING_ACCOUNT, value: FAKE_KEY }), 'reject-secret-store-missing-account');
    rejected(await call('reject-secret-store-value-not-string', { kind: 'secret-store', target: 'provider', accountId: accProvider, value: 7 }), 'reject-secret-store-value-not-string');
    rejected(await call('reject-secret-store-value-blank', { kind: 'secret-store', target: 'provider', accountId: accProvider, value: '   ' }), 'reject-secret-store-value-blank');

    // 8. During pending storage, service.closeMcp sends a shutdown error on the same port before the close response.
    // Port ordering and subsequent worker exit make the message stable. Record it and fail if worker exit settles the promise instead.
    const before = await snapshotState('state-before-close');
    backend.events.splice(0);
    const closingRequest = { kind: 'secret-store', target: 'provider', accountId: accProvider, value: FAKE_KEY };
    const waiting = backend.request(closingRequest).then(response => ({ response }), error => ({ thrown: error instanceof Error ? error.message : String(error) }));
    await waitForEvent('provider-key-store');
    const closing = backend.close();
    const outcome = await waiting;
    await closing;
    assert.equal(outcome.thrown, undefined, `대기 중 요청이 하니스 오류로 끝났어: ${outcome.thrown}`);
    rejected(outcome.response, 'secret-store-provider-pending-at-close');
    record('secret-store-provider-pending-at-close', closingRequest, outcome.response);

    // 9. Reopen the same desktop data directory and verify names, defaults and provider settings persist.
    await start();
    backend.post({ kind: 'provider-keys', keys: {} });
    const restartEvents = backend.events.splice(0).filter(item => WATCHED.test(String(item?.kind ?? ''))).map(eventView);
    steps.push({ step: 'events-after-restart', events: show(restartEvents, 'events-after-restart') });
    const after = await snapshotState('state-after-restart');
    assert.deepEqual(after, before, '재기동 뒤 계정 칸이 같아야 해');

    assert.ok(steps.length >= 25 && steps.length <= 80, `단계 수: ${steps.length}`);
    checkBaseline('K1-accounts-desktop', { steps });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { if (backend) await backend.close(); } catch (error) { if (!failed) throw error; } finally { await box.remove(); }
  }
});
