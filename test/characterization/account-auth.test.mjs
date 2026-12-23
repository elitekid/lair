// Test authentication, deletion and limits without installed engines using four Claude accounts, one Codex account and one Grok account.
// Exercise account-login (missing account, format errors, each action), engine-login (each action per engine) and check-limits (engine, extra and missing accounts, settled limits).
// Cover account-delete validation, missing accounts, invalid replacements, non-defaults, four default replacements, immediate deletion during checks, repeated deletion and directories.
// Check deletion and login refusals after engine login removal, then compare account fields after reopening the same data directory. Test both server and desktop entry points.
//
// Cover service.ts accountLogin, engineLogin, checkAccountLimits, checkLimits, deleteAccount (deleteReplacement and deleteAccountWork),
// engineLoginRemove and engineLoginRestore through check-limits, engine-login, account-login, account-delete, engine-login-remove and engine-login-restore.
// Include validation failures, IDs, names, provider settings, hasKey, newChatDefault.accounts, engineLogins and engine/account state, available, login status, usedBy and limit summaries.
// Omit full snapshots and machine-dependent detail, email, timestamps, raw limits and login errors. Keep login status and limit query activity, window count and error presence.
// Record state only after checks finish and three consecutive samples match (poll every 20 ms for up to 10 seconds). Responses include only account fields and login status.
// Exclude engine-dependent login, code submission, logout success notes, limit window values, usage-limit and ready-state deletion refusals.
// Chats and running tasks that block deletion require engines. Also exclude installingError and timing-dependent deletion/login lock races,
// the Codex lock for uncertain cleanup, the 20-second timeout, live engine login, networking and OAuth.
// The desktop test checks 'provider-accounts' notifications, key bundles and hasKey after provider account deletion.
// Map account IDs (acc_ plus 16 digits) to <acc-N> in discovery order. Record only fake key presence and length in baselines.
// The harness points engine executables at missing files under the temporary root. No engine runs and all files stay under that root.
//
// Implementation details in service.ts
// - At 3052, deletion of non-provider accounts awaits checkAccount(id, deleteToken) before checking state, even immediately after creation.
// - At 3014 and 3066, validate default replacements before locking and before removing the directory. The first check rejects 'default' for a removed engine login (3031).
// - At 3076, 'default' with an active engine login removes the field (delete chosen[engine]). A null replacement stores null.
// - At 3036, replacements must be different accounts on the same engine. The missing replacement message uses formal Korean,
//   while earlier refusals in the same request use informal Korean.
// - At 3012, the deletion lock message lacks the final period used elsewhere.
// - At 8006, check-limits ignores request.engine when account is supplied. A missing account leaves engine undefined and silently returns the snapshot without checking locks.
// - At 18845, check-limits rejects a null account during validation. Only undefined counts as omitted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, startBackend } from './harness/scenario.mjs';
import { createNormalizer } from './harness/normalize.mjs';

const ACCOUNT_ID = /acc_[a-f\d]{16}/g;
const MISSING_ACCOUNT = 'acc_0000000000000000';
const FAKE_KEY = 'fake-key-for-char-test';
const CLOSED_URL = 'http://127.0.0.1:9/v1';
const ACCOUNT_ACTIONS = ['start', 'open', 'submit', 'cancel', 'dismiss', 'logout'];
const ENGINE_ACTIONS = ['start', 'open', 'cancel', 'dismiss', 'logout'];
const WATCHED = /^(provider|secret)/;

// Shared recorder for both tests. getBackend returns the current backend, which changes on restart.
function makeKit(box, getBackend) {
  const normalizer = createNormalizer();
  for (const [path, label] of [[box.directory, '<dir>'], [box.root, '<root>']]) {
    normalizer.addLiteral(path, label);
    try { normalizer.addLiteral(realpathSync(path), label); } catch { /* Keep only the original path if missing. */ }
  }
  const steps = [];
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
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  const isSnapshot = (value) => Boolean(value) && typeof value === 'object' && !value.rejected && value.engines && value.newChatDefault;
  const limitsOf = (limits) => limits ? { checking: Boolean(limits.checking), windows: limits.windows?.length ?? 0, hasError: limits.error !== undefined } : null;
  // Record only account fields and login status in responses because state and limits may still change.
  const stateOf = (snapshot) => {
    const accounts = {};
    const logins = {};
    for (const [engine, info] of Object.entries(snapshot.engines)) {
      if (info.login) logins[engine] = info.login.state ?? null;
      if (!info.accounts?.length) continue;
      accounts[engine] = info.accounts.map(account => ({
        id: account.id, name: account.name, provider: account.provider ?? null,
        hasKey: account.hasKey ?? null, providerInvalid: account.providerInvalid ?? null,
        loginState: account.login?.state ?? null,
      }));
    }
    return { accounts, newChatAccounts: snapshot.newChatDefault.accounts ?? {}, engineLogins: snapshot.engineLogins ?? null, engineLoginStates: logins };
  };
  // Settled state excludes timestamps, detail and raw text.
  const detailOf = (snapshot) => {
    const engines = {};
    for (const [engine, info] of Object.entries(snapshot.engines)) {
      engines[engine] = {
        state: info.state, available: info.available, login: info.login?.state ?? null, limits: limitsOf(info.limits),
        accounts: (info.accounts ?? []).map(account => ({
          name: account.name, state: account.state, available: account.available, login: account.login?.state ?? null,
          usedBy: account.usedBy, authBusy: account.authBusy ?? false, hasKey: account.hasKey ?? null, limits: limitsOf(account.limits),
        })),
      };
    }
    return engines;
  };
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

  const call = async (label, request, options) => {
    const backend = getBackend();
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
  const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
  const note = (label, data) => steps.push({ step: label, note: show(data, label) });
  const idOf = (snapshot, engine, name) => {
    const found = snapshot.engines[engine]?.accounts?.find(item => item.name === name);
    assert.ok(found, `${engine} 계정 ${name} 이 스냅숏에 있어야 해`);
    return found.id;
  };
  const snapshotState = async (label) => stateOf(must(await call(label, { kind: 'snapshot' }), label));
  const makeAccount = async (label, engine, name) => {
    const response = await call(label, { kind: 'account-create', engine, name });
    return response.error === undefined ? idOf(response.value, engine, name) : null;
  };
  // Wait up to 10 seconds for checks and limit queries to finish and three consecutive samples to match before recording.
  const settle = async (label) => {
    let last = null;
    let same = 0;
    for (let waited = 0; waited <= 10_000; waited += 20) {
      const response = await getBackend().request({ kind: 'snapshot' });
      const detail = detailOf(must(response, label));
      const text = JSON.stringify(detail);
      const busy = text.includes('"state":"checking"') || text.includes('"checking":true');
      if (!busy && text === last) same += 1; else same = 0;
      last = text;
      if (same >= 3) { steps.push({ step: label, state: show(detail, label) }); return detail; }
      await sleep(20);
    }
    throw new Error(`${label}: 상태가 10초 안에 안정되지 않았어.\n${last}`);
  };
  const waitForEvent = async (kind) => {
    for (let waited = 0; waited <= 5000; waited += 20) {
      const found = getBackend().events.find(item => item?.kind === kind);
      if (found) return found;
      await sleep(20);
    }
    throw new Error(`${kind} 메시지가 5초 안에 오지 않았어.`);
  };
  return { steps, show, call, must, rejected, note, idOf, snapshotState, makeAccount, settle, waitForEvent, eventView };
}

test('K2 계정 인증·삭제·한도', async () => {
  const box = await makeSandbox();
  let backend = null;
  const start = async () => { backend = await startBackend({ directory: box.directory, home: box.home, root: box.root }); };
  const kit = makeKit(box, () => backend);
  const { steps, call, must, rejected, note, snapshotState, makeAccount, settle } = kit;
  const homeExists = (engine, id) => existsSync(join(box.directory, 'engine-homes', engine, id));
  let failed = false;
  try {
    await start();
    await settle('state-initial');

    // 1. Create accounts even without installed engines.
    const claudeA = await makeAccount('create-claude-a', 'claude', '가 계정');
    const claudeB = await makeAccount('create-claude-b', 'claude', '나 계정');
    const claudeC = await makeAccount('create-claude-c', 'claude', '다 계정');
    const codexX = await makeAccount('create-codex-x', 'codex', '코덱스 계정');
    const grokG = await makeAccount('create-grok-g', 'grok', '그록 계정');
    for (const [id, label] of [[claudeA, 'claude-a'], [claudeB, 'claude-b'], [claudeC, 'claude-c'], [codexX, 'codex-x']]) assert.ok(id, `${label} 를 만들어야 해`);
    await settle('state-after-create');

    // 2. Exercise account-login with a missing account, invalid formats and each action.
    for (const action of ACCOUNT_ACTIONS) {
      rejected(await call(`login-missing-${action}`, { kind: 'account-login', accountId: MISSING_ACCOUNT, action }), `login-missing-${action}`);
    }
    rejected(await call('reject-login-action-unknown', { kind: 'account-login', accountId: claudeA, action: 'nope' }), 'reject-login-action-unknown');
    rejected(await call('reject-login-action-missing', { kind: 'account-login', accountId: claudeA }), 'reject-login-action-missing');
    rejected(await call('reject-login-code-not-string', { kind: 'account-login', accountId: claudeA, action: 'submit', code: 7 }), 'reject-login-code-not-string');
    rejected(await call('reject-login-code-2001', { kind: 'account-login', accountId: claudeA, action: 'submit', code: 'c'.repeat(2001) }), 'reject-login-code-2001');
    rejected(await call('reject-login-account-shape', { kind: 'account-login', accountId: 'acc_short', action: 'start' }), 'reject-login-account-shape');
    rejected(await call('reject-login-account-default', { kind: 'account-login', accountId: 'default', action: 'start' }), 'reject-login-account-default');
    // No login for an extra Claude account.
    for (const [label, request] of [
      ['login-claude-open-without-login', { action: 'open' }],
      ['login-claude-submit-without-login', { action: 'submit' }],
      ['login-claude-submit-code-without-login', { action: 'submit', code: 'abc-123' }],
      ['login-claude-cancel-without-login', { action: 'cancel' }],
      ['login-claude-dismiss-without-login', { action: 'dismiss' }],
    ]) await call(label, { kind: 'account-login', accountId: claudeA, ...request });
    await call('login-claude-logout-no-engine', { kind: 'account-login', accountId: claudeA, action: 'logout' });
    await settle('state-after-claude-logout');
    await call('login-claude-start-no-engine', { kind: 'account-login', accountId: claudeA, action: 'start' });
    await settle('state-after-claude-start');
    // Each action after startup fails.
    for (const [label, request] of [
      ['login-claude-open-after-failed-start', { action: 'open' }],
      ['login-claude-submit-code-after-failed-start', { action: 'submit', code: 'abc-123' }],
      ['login-claude-logout-after-failed-start', { action: 'logout' }],
      ['login-claude-dismiss-after-failed-start', { action: 'dismiss' }],
      ['login-claude-cancel-after-dismiss', { action: 'cancel' }],
    ]) await call(label, { kind: 'account-login', accountId: claudeA, ...request });
    await settle('state-after-claude-login-actions');
    // Accounts on other engines.
    for (const [engine, id] of [['codex', codexX], ['grok', grokG]]) {
      if (!id) continue;
      for (const action of ['start', 'dismiss', 'logout']) {
        await call(`login-${engine}-${action}-no-engine`, { kind: 'account-login', accountId: id, action });
        if (action === 'start') await settle(`state-after-${engine}-start`);
      }
      await settle(`state-after-${engine}-login-actions`);
    }

    // 3. Exercise each engine-login action per engine. Only grok uses app-managed engine login.
    for (const engine of ['claude', 'codex', 'grok', 'opencode', 'kiro']) {
      for (const action of ['open', 'cancel', 'dismiss', 'start']) {
        await call(`engine-login-${engine}-${action}`, { kind: 'engine-login', engine, action });
        if (action === 'start') await settle(`state-after-engine-login-${engine}-start`);
      }
      for (const action of ['open', 'dismiss', 'logout']) {
        await call(`engine-login-${engine}-${action}-after-start`, { kind: 'engine-login', engine, action });
      }
      await settle(`state-after-engine-login-${engine}`);
    }
    rejected(await call('reject-engine-login-submit', { kind: 'engine-login', engine: 'grok', action: 'submit' }), 'reject-engine-login-submit');
    rejected(await call('reject-engine-login-action-unknown', { kind: 'engine-login', engine: 'grok', action: 'nope' }), 'reject-engine-login-action-unknown');
    rejected(await call('reject-engine-login-engine-unknown', { kind: 'engine-login', engine: 'nope', action: 'start' }), 'reject-engine-login-engine-unknown');

    // 4. Run check-limits for engines, extra accounts and missing accounts, then capture settled limits and state.
    for (const engine of ['claude', 'codex', 'grok']) await call(`check-limits-${engine}`, { kind: 'check-limits', engine });
    await settle('state-after-check-limits-engines');
    for (const [label, id, engine] of [['claude-a', claudeA, 'claude'], ['codex-x', codexX, 'codex'], ['grok-g', grokG, 'grok']]) {
      if (!id) continue;
      await call(`check-limits-account-${label}`, { kind: 'check-limits', engine, account: id });
    }
    await call('check-limits-account-missing', { kind: 'check-limits', engine: 'claude', account: MISSING_ACCOUNT });
    await call('check-limits-account-other-engine', { kind: 'check-limits', engine: 'codex', account: claudeA });
    await settle('state-after-check-limits-accounts');
    rejected(await call('reject-check-limits-engine-unknown', { kind: 'check-limits', engine: 'nope' }), 'reject-check-limits-engine-unknown');
    rejected(await call('reject-check-limits-account-shape', { kind: 'check-limits', engine: 'claude', account: 'acc_short' }), 'reject-check-limits-account-shape');
    rejected(await call('reject-check-limits-account-null', { kind: 'check-limits', engine: 'claude', account: null }), 'reject-check-limits-account-null');
    rejected(await call('reject-check-limits-engine-missing', { kind: 'check-limits' }), 'reject-check-limits-engine-missing');

    // 5. Check account-delete validation and missing accounts. Ignore replacements for non-default accounts.
    rejected(await call('reject-delete-account-shape', { kind: 'account-delete', accountId: 'acc_short' }), 'reject-delete-account-shape');
    rejected(await call('reject-delete-account-default', { kind: 'account-delete', accountId: 'default' }), 'reject-delete-account-default');
    rejected(await call('reject-delete-replacement-shape', { kind: 'account-delete', accountId: claudeC, replacement: 'acc_short' }), 'reject-delete-replacement-shape');
    rejected(await call('reject-delete-replacement-number', { kind: 'account-delete', accountId: claudeC, replacement: 7 }), 'reject-delete-replacement-number');
    rejected(await call('reject-delete-replacement-text', { kind: 'account-delete', accountId: claudeC, replacement: 'nope' }), 'reject-delete-replacement-text');
    rejected(await call('delete-missing', { kind: 'account-delete', accountId: MISSING_ACCOUNT }), 'delete-missing');
    rejected(await call('delete-missing-with-default', { kind: 'account-delete', accountId: MISSING_ACCOUNT, replacement: 'default' }), 'delete-missing-with-default');
    await settle('state-before-delete');

    // 6. Delete a non-default account, ignoring the replacement and removing its directory.
    const existedBefore = homeExists('claude', claudeC);
    await call('delete-not-default-replacement-other-engine', { kind: 'account-delete', accountId: claudeC, replacement: codexX });
    note('claude-c-home', { existedBefore, existsAfter: homeExists('claude', claudeC) });
    // Record the first result without asserting success because account state may block deletion without an engine.
    await call('delete-again-after-delete', { kind: 'account-delete', accountId: claudeC });
    await call('login-after-delete', { kind: 'account-login', accountId: claudeC, action: 'start' });
    await call('check-limits-after-delete', { kind: 'check-limits', engine: 'claude', account: claudeC });
    await call('delete-codex-not-default', { kind: 'account-delete', accountId: codexX });
    note('codex-x-home-after-delete', { existsAfter: homeExists('codex', codexX) });
    await settle('state-after-delete-not-default');

    // 7. Immediate deletion waits for the engine check. The response should omit the account and no checks should remain pending.
    const claudeD = await makeAccount('create-claude-d', 'claude', '라 계정');
    assert.ok(claudeD, 'claude-d 를 만들어야 해');
    await call('delete-right-after-create', { kind: 'account-delete', accountId: claudeD, replacement: 'default' });
    note('claude-d-home', { existsAfter: homeExists('claude', claudeD) });
    await settle('state-after-delete-right-after-create');

    // 8. Delete a default account. Reject missing or invalid replacements, then use another account on the same engine.
    await call('default-to-claude-a', { kind: 'set-default-account', engine: 'claude', account: claudeA });
    rejected(await call('reject-delete-default-without-replacement', { kind: 'account-delete', accountId: claudeA }), 'reject-delete-default-without-replacement');
    rejected(await call('reject-delete-default-replacement-other-engine', { kind: 'account-delete', accountId: claudeA, replacement: codexX }), 'reject-delete-default-replacement-other-engine');
    rejected(await call('reject-delete-default-replacement-missing', { kind: 'account-delete', accountId: claudeA, replacement: MISSING_ACCOUNT }), 'reject-delete-default-replacement-missing');
    rejected(await call('reject-delete-default-replacement-self', { kind: 'account-delete', accountId: claudeA, replacement: claudeA }), 'reject-delete-default-replacement-self');
    await snapshotState('state-after-default-delete-rejections');
    await call('delete-default-replacement-same-engine', { kind: 'account-delete', accountId: claudeA, replacement: claudeB });
    await settle('state-after-delete-default-replaced');
    // The replacement is now the default. Delete it with no default (null).
    await call('delete-default-replacement-null', { kind: 'account-delete', accountId: claudeB, replacement: null });
    await snapshotState('state-after-delete-default-null');
    // Using 'default' (engine login) removes the default field itself.
    const claudeE = await makeAccount('create-claude-e', 'claude', '마 계정');
    assert.ok(claudeE, 'claude-e 를 만들어야 해');
    await call('default-to-claude-e', { kind: 'set-default-account', engine: 'claude', account: claudeE });
    await call('delete-default-replacement-default', { kind: 'account-delete', accountId: claudeE, replacement: 'default' });
    await settle('state-after-delete-default-engine-login');

    // 9. Check how removing an engine login affects deletion and login.
    const claudeF = await makeAccount('create-claude-f', 'claude', '바 계정');
    const claudeG2 = await makeAccount('create-claude-g', 'claude', '사 계정');
    assert.ok(claudeF && claudeG2, 'claude-f·g 를 만들어야 해');
    await call('default-to-claude-f', { kind: 'set-default-account', engine: 'claude', account: claudeF });
    await call('remove-claude-login', { kind: 'engine-login-remove', engine: 'claude' });
    rejected(await call('reject-delete-default-replacement-default-while-removed', { kind: 'account-delete', accountId: claudeF, replacement: 'default' }), 'reject-delete-default-replacement-default-while-removed');
    await call('delete-claude-not-default-while-removed', { kind: 'account-delete', accountId: claudeG2, replacement: 'default' });
    await call('delete-default-replacement-null-while-removed', { kind: 'account-delete', accountId: claudeF, replacement: null });
    await call('restore-claude-login', { kind: 'engine-login-restore', engine: 'claude' });
    await settle('state-after-claude-remove-restore');
    if (grokG) {
      await call('default-to-grok-g', { kind: 'set-default-account', engine: 'grok', account: grokG });
      await call('remove-grok-login', { kind: 'engine-login-remove', engine: 'grok' });
      for (const action of ENGINE_ACTIONS) await call(`engine-login-grok-${action}-while-removed`, { kind: 'engine-login', engine: 'grok', action });
      rejected(await call('reject-remove-grok-login-while-removed-delete-default', { kind: 'account-delete', accountId: grokG, replacement: 'default' }), 'reject-remove-grok-login-while-removed-delete-default');
      await call('delete-grok-default-null-while-removed', { kind: 'account-delete', accountId: grokG, replacement: null });
      await call('restore-grok-login', { kind: 'engine-login-restore', engine: 'grok' });
      await call('engine-login-grok-start-after-restore', { kind: 'engine-login', engine: 'grok', action: 'start' });
      await settle('state-after-grok-remove-restore');
    }

    // 10. Reopen the same data directory and verify account fields persist.
    const before = await snapshotState('state-before-restart');
    await backend.close();
    await start();
    const after = await snapshotState('state-after-restart');
    // In-memory login status, including failures, disappears on restart. Compare only persisted account fields and retain both stages in the baseline.
    const stored = (view) => ({ ...view, engineLoginStates: undefined,
      accounts: Object.fromEntries(Object.entries(view.accounts).map(([engine, list]) => [engine, list.map(({ loginState: _login, ...rest }) => rest)])) });
    assert.deepEqual(stored(after), stored(before), '재기동 뒤 계정 칸이 같아야 해');

    assert.ok(steps.length >= 100 && steps.length <= 260, `단계 수: ${steps.length}`);
    checkBaseline('K2-account-auth', { steps });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { if (backend) await backend.close(); } catch (error) { if (!failed) throw error; } finally { await box.remove(); }
  }
});

// Desktop authentication, deletion and limits. Check notifications, key bundles and hasKey after deleting provider accounts.
// Provider deletion removes the directory without checking engine state (service.ts:3051). Login and limits do not apply (service.ts:2830, 2784).
test('K2 계정 인증·삭제·한도 데스크톱 입구', async () => {
  const box = await makeSandbox();
  let backend = null;
  const start = async () => { backend = await startBackend({ directory: box.directory, home: box.home, root: box.root, desktop: true }); };
  const kit = makeKit(box, () => backend);
  const { steps, show, call, must, rejected, note, snapshotState, makeAccount, settle, eventView } = kit;
  const provider = (name, needsKey = true) => ({ kind: 'account-create', engine: 'claude', name,
    provider: { kind: 'custom', baseUrl: CLOSED_URL, models: ['char-model'], needsKey } });
  let failed = false;
  try {
    await start();
    const startEvents = backend.events.splice(0).filter(item => WATCHED.test(String(item?.kind ?? ''))).map(eventView);
    steps.push({ step: 'events-after-start', events: show(startEvents, 'events-after-start') });
    backend.post({ kind: 'provider-keys', keys: {} });
    note('post-provider-keys-empty', { posted: 'provider-keys', keys: 0 });
    await settle('state-initial');

    // 1. Two provider accounts and one regular account.
    const createdP = must(await call('create-provider-p', provider('연결 하나')), 'create-provider-p');
    const providerP = kit.idOf(createdP, 'claude', '연결 하나');
    const createdR = must(await call('create-provider-r', provider('연결 둘')), 'create-provider-r');
    const providerR = kit.idOf(createdR, 'claude', '연결 둘');
    const plain = await makeAccount('create-plain', 'claude', '일반 계정');
    assert.ok(plain, '일반 계정을 만들어야 해');
    backend.post({ kind: 'provider-keys', keys: { [providerP]: FAKE_KEY, [providerR]: FAKE_KEY } });
    note('post-provider-keys-both', { posted: 'provider-keys', accounts: [providerP, providerR], keyLength: FAKE_KEY.length });
    await settle('state-with-keys');

    // 2. Login and limits do not apply to provider accounts.
    for (const action of ['start', 'open', 'submit', 'cancel', 'dismiss', 'logout']) {
      await call(`login-provider-${action}`, { kind: 'account-login', accountId: providerP, action, ...(action === 'submit' ? { code: 'abc-123' } : {}) });
    }
    await call('check-limits-provider', { kind: 'check-limits', engine: 'claude', account: providerP });
    await settle('state-after-provider-login-limits');

    // 3. Reject deletion of the default provider account without a replacement, then supply one and check notifications and hasKey.
    await call('default-to-provider-p', { kind: 'set-default-account', engine: 'claude', account: providerP });
    rejected(await call('reject-delete-provider-default-without-replacement', { kind: 'account-delete', accountId: providerP }), 'reject-delete-provider-default-without-replacement');
    await call('delete-provider-default-replacement-r', { kind: 'account-delete', accountId: providerP, replacement: providerR });
    await settle('state-after-delete-provider-p');
    // Only a new bundle from the main process updates in-memory keys. Resending a stale key cannot restore a deleted account.
    backend.post({ kind: 'provider-keys', keys: { [providerP]: FAKE_KEY, [providerR]: FAKE_KEY } });
    note('post-provider-keys-with-deleted-account', { posted: 'provider-keys', accounts: [providerP, providerR], keyLength: FAKE_KEY.length });
    await snapshotState('state-after-stale-keys');
    backend.post({ kind: 'provider-keys', keys: { [providerR]: FAKE_KEY } });
    note('post-provider-keys-r-only', { posted: 'provider-keys', accounts: [providerR], keyLength: FAKE_KEY.length });
    await settle('state-after-keys-r-only');
    rejected(await call('reject-secret-store-deleted-provider', { kind: 'secret-store', target: 'provider', accountId: providerP, value: FAKE_KEY }), 'reject-secret-store-deleted-provider');
    rejected(await call('delete-provider-again', { kind: 'account-delete', accountId: providerP }), 'delete-provider-again');

    // 4. Cover clearing the default, replacing it with engine login and regular accounts.
    await call('delete-provider-r-default-null', { kind: 'account-delete', accountId: providerR, replacement: null });
    backend.post({ kind: 'provider-keys', keys: {} });
    note('post-provider-keys-cleared', { posted: 'provider-keys', keys: 0 });
    await settle('state-after-delete-provider-r');
    const createdS = must(await call('create-provider-s', provider('연결 셋', false)), 'create-provider-s');
    const providerS = kit.idOf(createdS, 'claude', '연결 셋');
    await call('default-to-provider-s', { kind: 'set-default-account', engine: 'claude', account: providerS });
    await call('delete-provider-s-replacement-default', { kind: 'account-delete', accountId: providerS, replacement: 'default' });
    await call('delete-plain-account', { kind: 'account-delete', accountId: plain });
    await settle('state-after-delete-all');

    // 5. Reopen the same data directory.
    const before = await snapshotState('state-before-restart');
    await backend.close();
    await start();
    backend.post({ kind: 'provider-keys', keys: {} });
    const restartEvents = backend.events.splice(0).filter(item => WATCHED.test(String(item?.kind ?? ''))).map(eventView);
    steps.push({ step: 'events-after-restart', events: show(restartEvents, 'events-after-restart') });
    const after = await snapshotState('state-after-restart');
    assert.deepEqual(after, before, '재기동 뒤 계정 칸이 같아야 해');

    assert.ok(steps.length >= 25 && steps.length <= 90, `단계 수: ${steps.length}`);
    checkBaseline('K2-account-auth-desktop', { steps });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { if (backend) await backend.close(); } catch (error) { if (!failed) throw error; } finally { await box.remove(); }
  }
});
