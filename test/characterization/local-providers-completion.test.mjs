// Verify release builds with LOCAL_MODELS_PUBLIC=false reject local provider saves and checks without changing settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { checkBaseline, makeSandbox, startBackend } from './harness/scenario.mjs';
import { createNormalizer } from './harness/normalize.mjs';

const ACCOUNT_ID = /acc_[a-f\d]{16}/g;
const CLOSED_BASE = 'http://127.0.0.1:9';

const localSetting = (id, kind = 'ollama', enabled = true, baseUrl = CLOSED_BASE) => ({ id, kind, baseUrl, enabled });

function makeKit(box, getBackend) {
  const normalizer = createNormalizer();
  for (const [path, label] of [[box.directory, '<dir>'], [box.root, '<root>']]) {
    normalizer.addLiteral(path, label);
    try { normalizer.addLiteral(realpathSync(path), label); } catch { /* Keep only the original path if missing. */ }
  }
  const steps = [];
  const aliases = new Map();
  const aliasOf = (id) => { if (!aliases.has(id)) aliases.set(id, `<acc-${aliases.size + 1}>`); return aliases.get(id); };
  const prep = (value) => {
    if (Array.isArray(value)) return value.map(prep);
    if (typeof value === 'string') return value.replace(ACCOUNT_ID, aliasOf);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, prep(item)]));
    return value;
  };
  const show = (value, label) => normalizer.normalize(prep(value), label);
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  let genBase = 0;

  const isSnapshot = (value) => Boolean(value) && typeof value === 'object' && !value.rejected && value.engines && value.newChatDefault;
  // states controls inclusion of provider state, model count and detail presence. Omit machine-dependent default providers.
  const localOf = (snapshot, states) => ({
    custom: snapshot.localProviders.custom,
    providers: snapshot.localProviders.providers.map(provider => ({
      id: provider.id, kind: provider.kind, baseUrl: provider.baseUrl, enabled: provider.enabled,
      ...(states ? { state: provider.state, models: provider.models?.length ?? 0, hasDetail: provider.detail !== undefined } : {}),
    })),
  });
  const viewOf = (snapshot, states) => ({ localProviders: localOf(snapshot, states) });

  const call = async (label, request, { states = false } = {}) => {
    const response = await getBackend().request(request);
    const shown = 'value' in response && isSnapshot(response.value) ? { value: viewOf(response.value, states) } : response;
    steps.push({ step: label, request: show(request, `${label}.request`), response: show(shown, label) });
    return response;
  };
  const must = (response, label) => {
    assert.equal(response.error, undefined, `${label}: ${response.error}`);
    return response.value;
  };
  const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
  const note = (label, data) => steps.push({ step: label, note: show(data, label) });
  const raw = async () => must(await getBackend().request({ kind: 'snapshot' }), 'snapshot');
  const snapshotView = async (label, states = false) => viewOf(must(await call(label, { kind: 'snapshot' }, { states }), label), states);
  // Wait up to 10 seconds for all providers to leave checking and three consecutive samples to match before recording.
  const settle = async (label, states = true) => {
    let last = null;
    let same = 0;
    for (let waited = 0; waited <= 10_000; waited += 20) {
      const snapshot = must(await getBackend().request({ kind: 'snapshot' }), label);
      const detail = viewOf(snapshot, true);
      const text = JSON.stringify(detail);
      const busy = text.includes('"state":"checking"');
      if (!busy && text === last) same += 1; else same = 0;
      last = text;
      if (same >= 3) {
        const shown = states ? detail : viewOf(snapshot, false);
        steps.push({ step: label, state: show(shown, label) });
        return shown;
      }
      await sleep(20);
    }
    throw new Error(`${label}: 확인이 10초 안에 끝나지 않았어.\n${last}`);
  };
  return { steps, show, call, must, rejected, note, raw, snapshotView, settle };
}

// Both entry points exercise malformed local provider values, then valid saves, clearing and checks. Release builds reject all requests.
async function localProviderFlow(kit) {
  const { call, rejected } = kit;
  const base = localSetting('char-closed');
  rejected(await call('reject-local-missing', { kind: 'set-local-providers' }), 'reject-local-missing');
  rejected(await call('reject-local-not-array', { kind: 'set-local-providers', providers: 'ollama' }), 'reject-local-not-array');
  rejected(await call('reject-local-over-8', { kind: 'set-local-providers', providers: Array.from({ length: 9 }, (_, index) => localSetting(`char-${index}`)) }), 'reject-local-over-8');
  rejected(await call('reject-local-id-upper', { kind: 'set-local-providers', providers: [localSetting('Char')] }), 'reject-local-id-upper');
  rejected(await call('reject-local-id-duplicate', { kind: 'set-local-providers', providers: [base, base] }), 'reject-local-id-duplicate');
  rejected(await call('reject-local-kind', { kind: 'set-local-providers', providers: [localSetting('char-kind', 'nope')] }), 'reject-local-kind');
  rejected(await call('reject-local-enabled', { kind: 'set-local-providers', providers: [{ ...base, enabled: 'yes' }] }), 'reject-local-enabled');
  rejected(await call('reject-local-address-shape', { kind: 'set-local-providers', providers: [localSetting('char-addr', 'ollama', true, 'not a url')] }), 'reject-local-address-shape');
  rejected(await call('reject-local-address-scheme', { kind: 'set-local-providers', providers: [localSetting('char-addr', 'ollama', true, 'ftp://127.0.0.1:9')] }), 'reject-local-address-scheme');
  rejected(await call('reject-local-address-path', { kind: 'set-local-providers', providers: [localSetting('char-addr', 'ollama', true, `${CLOSED_BASE}/api`)] }), 'reject-local-address-path');
  rejected(await call('reject-local-address-user', { kind: 'set-local-providers', providers: [localSetting('char-addr', 'ollama', true, 'http://user@127.0.0.1:9')] }), 'reject-local-address-user');
  await kit.snapshotView('state-after-local-rejections');

  // With LOCAL_MODELS_PUBLIC=false, valid saves, clearing and checks also return engine-hidden and leave providers unchanged.
  // Restore save and check coverage when local models become available again.
  rejected(await call('set-local-closed', { kind: 'set-local-providers', providers: [base, localSetting('char-off', 'ollama', false)] }), 'set-local-closed');
  rejected(await call('set-local-empty', { kind: 'set-local-providers', providers: [] }), 'set-local-empty');
  rejected(await call('set-local-null', { kind: 'set-local-providers', providers: null }), 'set-local-null');
  rejected(await call('check-local', { kind: 'check-local-providers' }), 'check-local');
  await kit.snapshotView('state-after-local-closed');
}

test('P1 로컬 공급처 확인 서버판 입구', async () => {
  const box = await makeSandbox();
  let backend = null;
  const kit = makeKit(box, () => backend);
  const { steps, must, note } = kit;
  let failed = false;
  try {
    backend = await startBackend({ directory: box.directory, home: box.home, root: box.root });
    const initial = must(await backend.request({ kind: 'snapshot' }), 'snapshot-initial');
    note('snapshot-initial', { custom: initial.localProviders.custom, providerIds: initial.localProviders.providers.map(item => item.id) });
    await localProviderFlow(kit);

    checkBaseline('P1-local-completion', { steps });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { if (backend) await backend.close(); } catch (error) { if (!failed) throw error; } finally { await box.remove(); }
  }
});

test('P1 로컬 공급처 확인 데스크톱 입구', async () => {
  const box = await makeSandbox();
  let backend = null;
  const start = async () => { backend = await startBackend({ directory: box.directory, home: box.home, root: box.root, desktop: true }); };
  const kit = makeKit(box, () => backend);
  const { steps, settle } = kit;
  let failed = false;
  try {
    await start();
    // 6. Local providers.
    await localProviderFlow(kit);

    // 7. Reopen the same data directory and check persisted settings. Exclude in-memory generation and check results.
    const stored = (view) => ({
      localProviders: { custom: view.localProviders.custom, providers: view.localProviders.providers.map(({ id, kind, baseUrl, enabled }) => ({ id, kind, baseUrl, enabled })) },
    });
    const before = await kit.snapshotView('state-before-restart');
    await backend.close();
    await start();
    await settle('state-after-restart-settled', false);
    const after = await kit.snapshotView('state-after-restart');
    assert.deepEqual(stored(after), stored(before), '재기동 뒤 설정 칸이 같아야 해');
    checkBaseline('P1-local-completion-desktop', { steps });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { if (backend) await backend.close(); } catch (error) { if (!failed) throw error; } finally { await box.remove(); }
  }
});
