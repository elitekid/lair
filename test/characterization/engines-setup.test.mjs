// Test six engine setup requests with all engine executable paths isolated to missing files.
// Exercise check-engine (one or all), engine-path (environment override refusal), engine-install (unusable configured path blocks installer launch),
// engine-update (no installation), both cancellations (unknown job returns snapshot), validation failures and remote calls.
// Perform no real installs or updates. Record only deterministic engine fields from snapshot responses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

// Omit checkedAt, accounts, limits and model lists from the deterministic engine projection.
const pick = (info) => ({
  state: info.state,
  available: info.available,
  detail: info.detail,
  explicitUnusable: info.locate?.explicitUnusable ?? null,
  hideInstall: info.locate?.hideInstall ?? null,
  hasInstall: info.install !== undefined,
  hasUpdate: info.update !== undefined,
  hasSource: info.source !== undefined,
  binaryFrom: info.binaryPath?.from ?? null,
});
const enginesOf = (snapshot) => Object.fromEntries(Object.keys(snapshot.engines).sort().map(id => [id, pick(snapshot.engines[id])]));

test('E1 엔진 설치·갱신', async () => {
  await withSession(async session => {
    // Record like session.call, keeping only engine fields for snapshots and preserving errors and refusals in full.
    const call = async (label, request, options, only) => {
      const response = await session.raw(request, options);
      const value = response.value;
      const shown = value && typeof value === 'object' && value.engines && !value.rejected
        ? { value: { engines: enginesOf(value), ...(value.warning ? { warning: value.warning.reason } : {}) } }
        : response;
      if (only) shown.value = { engines: Object.fromEntries(only.map(id => [id, shown.value.engines[id]])) };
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
    const rejectedWith = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      assert.equal(response.value.rejected, true, `${label}: 거절 응답이어야 해`);
    };

    // Run check-engine for one engine and all engines. Isolation prevents actual execution.
    const one = must(await call('check-codex', { kind: 'check-engine', engine: 'codex' }), 'check-codex');
    assert.ok(one.engines.codex, '엔진 표에 codex 가 있어야 해');
    const all = must(await call('check-all', { kind: 'check-engine' }), 'check-all');
    assert.ok(Object.keys(all.engines).length >= 3);

    // Environment overrides cause engine-path to reject both setting and resetting paths with env-locked.
    rejectedWith(await call('path-set', { kind: 'engine-path', engine: 'codex', path: '/opt/lair-char/codex' }), 'path-set');
    rejectedWith(await call('path-null', { kind: 'engine-path', engine: 'codex', path: null }), 'path-null');
    rejectedWith(await call('path-relative', { kind: 'engine-path', engine: 'claude', path: 'bin/claude' }), 'path-relative');
    // 4096 characters pass validation and reach env-locked. Validation rejects 4097 below.
    rejectedWith(await call('path-4096', { kind: 'engine-path', engine: 'codex', path: `/${'a'.repeat(4095)}` }), 'path-4096');

    // engine-install checks state and rejects an unusable configured path before launching the installer.
    const install = await call('install-codex', { kind: 'engine-install', engine: 'codex' });
    assert.notEqual(install.error, undefined);

    // engine-update rejects a missing installation (source).
    const update = await call('update-codex', { kind: 'engine-update', engine: 'codex' });
    assert.notEqual(update.error, undefined);

    // Cancelling a valid but unknown job ID returns a snapshot for that engine without changing anything.
    must(await call('install-cancel-missing-job', { kind: 'engine-install-cancel', engine: 'codex', jobId: MISSING }, undefined, ['codex']), 'install-cancel-missing-job');
    must(await call('update-cancel-missing-job', { kind: 'engine-update-cancel', engine: 'claude', jobId: MISSING }, undefined, ['claude']), 'update-cancel-missing-job');

    // Input validation failures.
    const cases = [
      ['check-bad-engine', { kind: 'check-engine', engine: 'no-such-engine' }],
      ['check-number-engine', { kind: 'check-engine', engine: 7 }],
      ['path-number', { kind: 'engine-path', engine: 'codex', path: 5 }],
      ['path-4097', { kind: 'engine-path', engine: 'codex', path: `/${'a'.repeat(4096)}` }],
      ['path-nul', { kind: 'engine-path', engine: 'codex', path: '/opt/codex\0x' }],
      ['path-missing', { kind: 'engine-path', engine: 'codex' }],
      ['path-bad-engine', { kind: 'engine-path', engine: 'no-such-engine', path: '/opt/x' }],
      ['install-bad-engine', { kind: 'engine-install', engine: 'no-such-engine' }],
      ['install-missing-engine', { kind: 'engine-install' }],
      ['install-cancel-bad-job', { kind: 'engine-install-cancel', engine: 'codex', jobId: 'nope' }],
      ['install-cancel-number-job', { kind: 'engine-install-cancel', engine: 'codex', jobId: 5 }],
      ['install-cancel-bad-engine', { kind: 'engine-install-cancel', engine: 'no-such-engine', jobId: MISSING }],
      ['update-bad-engine', { kind: 'engine-update', engine: 'no-such-engine' }],
      ['update-cancel-bad-job', { kind: 'engine-update-cancel', engine: 'codex', jobId: 'nope' }],
      ['update-cancel-missing-job-id', { kind: 'engine-update-cancel', engine: 'codex' }],
      ['update-cancel-bad-engine', { kind: 'engine-update-cancel', engine: 'no-such-engine', jobId: MISSING }],
    ];
    for (const [label, request] of cases) {
      const response = await call(label, request);
      assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    }

    // Record acceptance and refusal shapes for the same requests via the remote path.
    await call('remote-check-codex', { kind: 'check-engine', engine: 'codex' }, { remote: true });
    await call('remote-path-set', { kind: 'engine-path', engine: 'codex', path: '/opt/lair-char/codex' }, { remote: true });
    await call('remote-install', { kind: 'engine-install', engine: 'codex' }, { remote: true });
    await call('remote-update', { kind: 'engine-update', engine: 'codex' }, { remote: true });
    await call('remote-install-cancel', { kind: 'engine-install-cancel', engine: 'codex', jobId: MISSING }, { remote: true }, null);
    await call('remote-update-cancel', { kind: 'engine-update-cancel', engine: 'codex', jobId: MISSING }, { remote: true }, null);

    await session.close();
    session.assertTimes();
    checkBaseline('E1-engines-setup', { steps: session.steps });
  });
});
