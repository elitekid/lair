// Exercise delegation policy, the settings assistant and quick setup in src/backend/service.ts with a real backend process and SQLite.
// Record the W1-delegation-settings baseline before changing the implementation.
//
// Coverage
//   1. Exercise set-delegation from initial state through enabling without changing engines, disabling, accepting COMMAND_CONSENT_VERSION and rejecting outdated or disabled consent.
//      Reject engine changes without a model. Test engine and model, model alone, scripts (duplicates, extensions, blank names, whitespace, count, clearing and omitted fields) and persisted app_settings delegation.
//   2. Save and clear (null) global, project and session set-role-policy values. Test matching and stale expectedRevision, missing projects or sessions, temporary sessions and malformed inputs.
//      Record only whether the revision matches the previous step because it is a hash.
//   3. Run quick-setup in three fresh sandboxes (all answers, individual answers, skip). Cover five answers fields, remote, repeats, malformed requests and skip.
//   4. Test open-settings-assistant without a source, from regular and assistant sessions, reuse (session count) and missing, malformed or temporary session refusals.
//   5. Close the backend, seed settingsProposals in the assistant's sessions record and restart for settings-proposal.
//      Exercise single and multiple apply, decline, revert, stale values, missing targets, multiple caution items, open actions, invalid indices, unavailable values and stale reverts.
//   6. Restart with applyingAt on three items (to matches, differs or target missing) and check applied or pending states from recoverSettingsProposals.
//   7. Reject unknown proposalId, non-assistant, missing and temporary sessions and malformed requests.
//   8. Verify relevant app_settings, projects and sessions fields persist after restart.
// Harness constraints
// - No engines are installed, so applying new-chat-model yields problem unavailable.
//   To test revert, change the setting via set-new-chat-default first and seed an applied item directly.
//   Results can vary during engine checks. On each startup poll snapshot engines every 50 ms for up to 10 seconds until all leave checking.
// - fillPreset populates targets only with selectable worker models. Omit variable targets and keep preset, role use and rules.
// - Cannot test assistant refusal with a stored null default account because set-new-chat-default removes the field for null.
// - Skip the 256 KB delegation policy limit to avoid oversized request logs. Check 2001-character notes and malformed inputs.
// - Temporary sessions live only in memory and disappear on restart. Create them immediately before use.
// - Since .mjs cannot import .ts here, extract COMMAND_CONSENT_VERSION from src/shared/contracts.ts as text and fail if missing.
// - Seed risk values directly for apply requests. Calculating risk via propose_settings requires an engine and is outside coverage.
// No engine runs, logins or external connections. All files stay under the temporary root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BAD_ID = 'nope';
const TURN = '99999999-9999-4999-8999-999999999999';
const uid = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const PROPOSAL = Object.fromEntries(['1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b'].map(key => [key, uid(key)]));
const SEED_TIME = '2026-01-01T00:00:00.000Z';
const TIME_KEY = /(At|_at|Time)$|^at$/;
const STORED_KEYS = ['delegation', 'quickSetup', 'newChat', 'answerLanguage', 'approvalConsent', 'osNotifications', 'toolAsk', 'autoRestart', 'autoCompactPercent'];

const mask = (value) => {
  if (Array.isArray(value)) return value.map(mask);
  if (typeof value === 'string') return value.length > 300 ? `<${value.length} chars>` : value;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEY.test(key) && item !== undefined && item !== null ? '<time>' : mask(item)]));
  }
  return value;
};
const sleep = (ms) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

// Keep preset, role use and rules because targets may vary in the harness.
const policySummary = (policy) => (policy && typeof policy === 'object' ? {
  preset: policy.preset ?? null,
  uses: Object.fromEntries(Object.entries(policy.roles ?? {}).map(([role, entry]) => [role, entry?.use ?? null])),
  rules: policy.rules ?? {},
} : null);

// Wait up to 10 seconds for engine checks to finish.
const settle = async (target) => {
  for (let index = 0; index < 200; index++) {
    const response = await target.raw({ kind: 'snapshot' });
    const engines = response.value?.engines ?? {};
    if (!Object.values(engines).some(engine => engine?.state === 'checking')) return;
    await sleep(50);
  }
};

const proposalOf = (id, items, extra = {}) => ({ id, turnId: TURN, createdAt: SEED_TIME, items, ...extra });
const itemOf = (id, fields = {}) => ({ id, reason: `${id} 시험`, risk: 'normal', state: 'pending', ...fields });

test('W1 위임·설정 도우미·빠른 설정', async () => {
  const consentMatch = /export const COMMAND_CONSENT_VERSION = (\d+)/.exec(readFileSync(resolve(HERE, '..', '..', 'src', 'shared', 'contracts.ts'), 'utf8'));
  assert.ok(consentMatch, 'contracts.ts 에서 COMMAND_CONSENT_VERSION 을 찾을 수 없어');
  const CONSENT = Number(consentMatch[1]);

  await withSession(async session => {
    // Map variable session and project IDs to names for recording.
    const nameOf = new Map();
    const show = (value, label) => session.normalizer.normalize(mask(value), label);
    const named = (id) => (typeof id === 'string' ? nameOf.get(id) ?? id : id);
    const listKey = (item) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(item.name)) ? `~${item.temporary}${item.settingsAssistant}` : String(item.name);

    const proposalItemView = (item) => ({
      id: item.id, state: item.state, risk: item.risk,
      ...(item.target ? { target: Object.fromEntries(Object.entries(item.target).map(([key, value]) => [key, named(value)])) } : {}),
      from: item.from, to: item.to, before: item.before, actual: item.actual,
      problem: item.problem, detail: item.detail, needs: item.needs, applyingAt: item.applyingAt, at: item.at,
      beforeRecord: item.beforeRecord === undefined ? 'absent' : item.beforeRecord === null ? 'null' : 'object',
      keys: { from: item.fromKey !== undefined, actual: item.actualKey !== undefined },
    });
    const proposalView = (proposal) => ({ id: proposal.id, note: proposal.note, createdAt: proposal.createdAt, revertedAt: proposal.revertedAt, items: (proposal.items ?? []).map(proposalItemView) });
    const delegationView = (d) => (d ? {
      enabled: d.enabled, engine: d.engine, model: d.model, commandConsentVersion: d.commandConsentVersion ?? null, shellScripts: d.shellScripts ?? [],
      policy: policySummary(d.policy), policyInvalid: d.policyInvalid ?? false, policyState: d.policyState ?? null, hasRevision: typeof d.policyRevision === 'string',
    } : null);
    const sessionView = (s) => (s ? {
      name: named(s.id), engine: s.engine, model: s.model, mode: s.mode ?? null,
      settingsAssistant: s.settingsAssistant ? { from: s.settingsAssistant.fromSessionId ? named(s.settingsAssistant.fromSessionId) : null } : null,
      rolePolicy: policySummary(s.rolePolicy), rolePolicyState: s.rolePolicyState ?? null, hasRevision: typeof s.rolePolicyRevision === 'string',
      proposals: s.settingsProposals ? s.settingsProposals.map(proposalView) : null,
    } : null);
    // Extract only snapshot fields under test.
    const snapshotView = (s) => ({
      delegation: delegationView(s.delegation),
      newChat: { engine: s.newChatDefault?.engine, model: s.newChatDefault?.model, saved: s.newChatDefault?.saved, approval: s.newChatDefault?.approval, accounts: s.newChatDefault?.accounts },
      answerLanguage: s.answerLanguage, approvalConsented: s.approvalConsented, notifications: s.notifications?.os,
      projects: (s.projects ?? []).filter(project => nameOf.has(project.id)).map(project => ({
        name: named(project.id), rolePolicy: policySummary(project.rolePolicy), rolePolicyState: project.rolePolicyState ?? null, hasRevision: typeof project.rolePolicyRevision === 'string',
      })),
      sessions: (s.sessions ?? []).map(item => ({ name: named(item.id), settingsAssistant: item.settingsAssistant === true, temporary: item.temporary === true }))
        // Unnamed sessions use variable IDs. Sort them by kind after named sessions.
        .sort((a, b) => listKey(a).localeCompare(listKey(b))),
      session: sessionView(s.session),
    });
    const shape = (response) => {
      const value = response?.value;
      if (value && typeof value === 'object' && 'answerLanguage' in value && 'delegation' in value) return { value: snapshotView(value) };
      return response;
    };
    // Mask hash-shaped expectedRevision values because they include variable IDs. The compare step records equality.
    const hideRevision = (request) => typeof request?.expectedRevision === 'string' && /^[0-9a-f]{32}$/.test(request.expectedRevision) ? { ...request, expectedRevision: '<revision>' } : request;
    const record = (label, request, response) => session.steps.push({ step: label, request: show(hideRevision(request), `${label}.request`), response: show(shape(response), label) });
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      record(label, request, response);
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    const note = (step, fields) => session.steps.push({ step, ...fields });

    // Capture relevant app_settings fields, named project and session policies and assistant and proposal fields.
    const storedOf = (dump) => (dump.app_settings ?? []).map(row => {
      const settings = JSON.parse(row.record);
      return Object.fromEntries(STORED_KEYS.filter(key => key in settings).map(key => [key, key === 'delegation'
        ? { ...settings.delegation, ...('policy' in settings.delegation ? { policy: policySummary(settings.delegation.policy) } : {}) }
        : settings[key]]));
    });
    const storedState = (dump) => {
      const projects = {}, sessions = {};
      for (const [id, name] of nameOf) {
        const projectRow = (dump.projects ?? []).find(row => row.id === id);
        if (projectRow) projects[name] = { rolePolicy: policySummary(JSON.parse(projectRow.record).rolePolicy) };
        const sessionRow = (dump.sessions ?? []).find(row => row.id === id);
        if (sessionRow) {
          const stored = JSON.parse(sessionRow.record);
          sessions[name] = {
            settingsAssistant: stored.settingsAssistant ? { from: stored.settingsAssistant.fromSessionId ? named(stored.settingsAssistant.fromSessionId) : null } : null,
            rolePolicy: policySummary(stored.rolePolicy),
            proposals: stored.settingsProposals ? stored.settingsProposals.map(proposalView) : null,
          };
        }
      }
      return { settings: storedOf(dump), projects, sessions };
    };
    // Close the backend and read stored values. If edit is supplied, modify sessions before restart.
    const reopen = async (label, edit) => {
      await session.close();
      const dump = session.rawDump(['app_settings', 'projects', 'sessions']);
      if (edit) {
        const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
        try { edit(db); } finally { db.close(); }
      }
      await session.start();
      await settle(session);
      const state = storedState(dump);
      if (label) session.steps.push({ step: label, stored: show(state, label) });
      return state;
    };
    const seed = (db, sessionId, proposals) => {
      const row = db.prepare('SELECT record FROM sessions WHERE id = ?').get(sessionId);
      assert.ok(row, '대화 행이 있어야 해');
      const stored = JSON.parse(row.record);
      stored.settingsProposals = [...(stored.settingsProposals ?? []), ...proposals];
      db.prepare('UPDATE sessions SET record = ? WHERE id = ?').run(JSON.stringify(stored), sessionId);
    };
    const snap = async (label, sessionId) => must(await call(label, sessionId ? { kind: 'snapshot', sessionId } : { kind: 'snapshot' }), label);
    const revisions = async (sessionId, projectId) => {
      const value = must(await session.raw({ kind: 'snapshot', sessionId }), 'revisions');
      return { global: value.delegation.policyRevision, project: value.projects.find(project => project.id === projectId)?.rolePolicyRevision, session: value.session?.rolePolicyRevision };
    };
    const compare = (step, before, after) => note(step, Object.fromEntries(['global', 'project', 'session'].map(layer => [layer, before[layer] === after[layer] ? 'same' : 'different'])));
    const createSession = async (label, projectPath, extra = {}) => {
      const value = must(await session.raw({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model', ...extra }), label);
      assert.equal(typeof value.session?.id, 'string');
      return value.session.id;
    };

    await settle(session);

    // 0. Set up a workspace root, project and two sessions.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    const added = must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const projectId = added.projects.find(item => item.path === projectPath)?.id;
    assert.equal(typeof projectId, 'string');
    nameOf.set(projectId, 'proj');
    const S = await createSession('create-session-s', projectPath);
    nameOf.set(S, 'S');
    const S2 = await createSession('create-session-s2', work);
    nameOf.set(S2, 'S2');
    const first = await snap('initial');
    const engine0 = first.newChatDefault.engine;
    const model0 = first.newChatDefault.models[engine0];
    await reopen('stored-initial');

    // 1. Delegation.
    const delegate = (label, request) => call(label, { kind: 'set-delegation', ...request });
    must(await delegate('delegation-on', { enabled: true }), 'delegation-on');
    await reopen('stored-delegation-on');
    must(await delegate('delegation-off', { enabled: false }), 'delegation-off');
    must(await delegate('delegation-on-accept', { enabled: true, acceptCommandConsent: CONSENT }), 'delegation-on-accept');
    await reopen('stored-delegation-accept');
    rejected(await delegate('delegation-off-accept', { enabled: false, acceptCommandConsent: CONSENT }), 'delegation-off-accept');
    rejected(await delegate('delegation-accept-old', { enabled: true, acceptCommandConsent: CONSENT - 1 }), 'delegation-accept-old');
    rejected(await delegate('delegation-accept-new', { enabled: true, acceptCommandConsent: CONSENT + 1 }), 'delegation-accept-new');
    rejected(await delegate('delegation-engine-no-model', { enabled: true, engine: 'codex' }), 'delegation-engine-no-model');
    // Both requests should fail because default targets were removed and new values trigger delegation-target-removed.
    rejected(await delegate('delegation-engine-model', { enabled: true, engine: 'codex', model: 'char-model' }), 'delegation-engine-model');
    rejected(await delegate('delegation-model-only', { enabled: true, model: 'char-model-2' }), 'delegation-model-only');
    await reopen('stored-delegation-engine');
    rejected(await delegate('delegation-engine-unknown', { enabled: true, engine: 'nope', model: 'char-model' }), 'delegation-engine-unknown');
    rejected(await delegate('delegation-model-bad', { enabled: true, model: '!bad model' }), 'delegation-model-bad');
    rejected(await delegate('delegation-enabled-not-boolean', { enabled: 'yes' }), 'delegation-enabled-not-boolean');
    rejected(await call('delegation-enabled-missing', { kind: 'set-delegation' }), 'delegation-enabled-missing');
    // Validate surrounding whitespace, empty or invalid names, count and format. Keep the first script per lowercase extensionless key.
    rejected(await delegate('scripts-padded', { enabled: true, shellScripts: [' build.sh '] }), 'scripts-padded');
    rejected(await delegate('scripts-empty-name', { enabled: true, shellScripts: [''] }), 'scripts-empty-name');
    rejected(await delegate('scripts-dots-only', { enabled: true, shellScripts: ['..'] }), 'scripts-dots-only');
    rejected(await delegate('scripts-leading-dot', { enabled: true, shellScripts: ['.hidden'] }), 'scripts-leading-dot');
    rejected(await delegate('scripts-slash', { enabled: true, shellScripts: ['a/b'] }), 'scripts-slash');
    rejected(await delegate('scripts-too-long', { enabled: true, shellScripts: ['a'.repeat(65)] }), 'scripts-too-long');
    rejected(await delegate('scripts-over-20', { enabled: true, shellScripts: Array.from({ length: 21 }, (_, index) => `s${index}`) }), 'scripts-over-20');
    rejected(await delegate('scripts-not-array', { enabled: true, shellScripts: 'build' }), 'scripts-not-array');
    rejected(await delegate('scripts-not-string', { enabled: true, shellScripts: [1] }), 'scripts-not-string');
    must(await delegate('scripts-overlap', { enabled: true, shellScripts: ['build.sh', 'Build', 'test', 'build.ps1', 'TEST.cmd', 'lint'] }), 'scripts-overlap');
    await reopen('stored-scripts-overlap');
    must(await delegate('scripts-kept-when-absent', { enabled: false }), 'scripts-kept-when-absent');
    must(await delegate('scripts-exactly-20', { enabled: false, shellScripts: Array.from({ length: 20 }, (_, index) => `s${index}`) }), 'scripts-exactly-20');
    must(await delegate('scripts-clear', { enabled: false, shellScripts: [] }), 'scripts-clear');
    await reopen('stored-scripts-clear');

    // 2. Role policies.
    const POLICY_A = { roles: { research: { use: 'main' } }, rules: { frequency: 'low' } };
    const POLICY_B = { preset: 'custom', roles: { implement: { use: 'off' } }, rules: { frequency: 'high', allowWrite: false } };
    const setPolicy = (label, request) => call(label, { kind: 'set-role-policy', ...request });
    const r0 = await revisions(S, projectId);
    assert.equal(typeof r0.global, 'string');
    assert.equal(typeof r0.project, 'string');
    assert.equal(typeof r0.session, 'string');
    // Global scope.
    must(await setPolicy('policy-global-set', { scope: 'global', policy: POLICY_A }), 'policy-global-set');
    const r1 = await revisions(S, projectId);
    compare('rev-global-set', r0, r1);
    must(await setPolicy('policy-global-expected-match', { scope: 'global', policy: POLICY_B, expectedRevision: r1.global }), 'policy-global-expected-match');
    const r2 = await revisions(S, projectId);
    compare('rev-global-expected-match', r1, r2);
    rejected(await setPolicy('policy-global-expected-stale', { scope: 'global', policy: POLICY_A, expectedRevision: r1.global }), 'policy-global-expected-stale');
    compare('rev-global-after-conflict', r2, await revisions(S, projectId));
    rejected(await setPolicy('policy-global-expected-wrong', { scope: 'global', policy: POLICY_A, expectedRevision: 'wrong' }), 'policy-global-expected-wrong');
    rejected(await setPolicy('policy-global-expected-number', { scope: 'global', policy: POLICY_A, expectedRevision: 5 }), 'policy-global-expected-number');
    rejected(await setPolicy('policy-global-expected-long', { scope: 'global', policy: POLICY_A, expectedRevision: 'r'.repeat(129) }), 'policy-global-expected-long');
    await reopen('stored-policy-global-b');
    // Reloading raw policy into memory changes the revision even for the same policy. Record this and clear it using the reloaded revision.
    const r2b = await revisions(S, projectId);
    compare('rev-global-after-reopen', r2, r2b);
    must(await setPolicy('policy-global-clear-expected', { scope: 'global', policy: null, expectedRevision: r2b.global }), 'policy-global-clear-expected');
    compare('rev-global-cleared-vs-start', r0, await revisions(S, projectId));
    must(await setPolicy('policy-global-clear-again', { scope: 'global', policy: null }), 'policy-global-clear-again');
    await reopen('stored-policy-global-cleared');
    // Malformed inputs.
    rejected(await setPolicy('policy-shape-empty-object', { scope: 'global', policy: {} }), 'policy-shape-empty-object');
    rejected(await setPolicy('policy-shape-string', { scope: 'global', policy: 'x' }), 'policy-shape-string');
    rejected(await setPolicy('policy-shape-missing', { scope: 'global' }), 'policy-shape-missing');
    rejected(await setPolicy('policy-shape-unknown-role', { scope: 'global', policy: { roles: { nobody: { use: 'main' } }, rules: {} } }), 'policy-shape-unknown-role');
    rejected(await setPolicy('policy-shape-unknown-key', { scope: 'global', policy: { roles: {}, rules: {}, extra: 1 } }), 'policy-shape-unknown-key');
    rejected(await setPolicy('policy-shape-bad-frequency', { scope: 'global', policy: { roles: {}, rules: { frequency: 'often' } } }), 'policy-shape-bad-frequency');
    rejected(await setPolicy('policy-shape-notes-2001', { scope: 'global', policy: { roles: {}, rules: { notes: 'x'.repeat(2001) } } }), 'policy-shape-notes-2001');
    rejected(await setPolicy('policy-scope-bad', { scope: 'workspace', policy: null }), 'policy-scope-bad');
    rejected(await setPolicy('policy-project-id-missing', { scope: 'project', policy: null }), 'policy-project-id-missing');
    rejected(await setPolicy('policy-session-id-missing', { scope: 'session', policy: null }), 'policy-session-id-missing');
    rejected(await setPolicy('policy-project-id-bad', { scope: 'project', projectId: BAD_ID, policy: null }), 'policy-project-id-bad');
    // Project scope.
    const p0 = await revisions(S, projectId);
    must(await setPolicy('policy-project-set', { scope: 'project', projectId, policy: POLICY_A }), 'policy-project-set');
    const p1 = await revisions(S, projectId);
    compare('rev-project-set', p0, p1);
    must(await setPolicy('policy-project-expected-match', { scope: 'project', projectId, policy: POLICY_B, expectedRevision: p1.project }), 'policy-project-expected-match');
    const p2 = await revisions(S, projectId);
    rejected(await setPolicy('policy-project-expected-stale', { scope: 'project', projectId, policy: POLICY_A, expectedRevision: p1.project }), 'policy-project-expected-stale');
    compare('rev-project-after-conflict', p2, await revisions(S, projectId));
    rejected(await setPolicy('policy-project-missing', { scope: 'project', projectId: MISSING, policy: POLICY_A }), 'policy-project-missing');
    rejected(await setPolicy('policy-project-missing-expected', { scope: 'project', projectId: MISSING, policy: null, expectedRevision: p2.project }), 'policy-project-missing-expected');
    await reopen('stored-policy-project-b');
    must(await setPolicy('policy-project-clear', { scope: 'project', projectId, policy: null }), 'policy-project-clear');
    await reopen('stored-policy-project-cleared');
    // Session scope.
    const s0 = await revisions(S, projectId);
    must(await setPolicy('policy-session-set', { scope: 'session', sessionId: S, policy: POLICY_A }), 'policy-session-set');
    const s1 = await revisions(S, projectId);
    compare('rev-session-set', s0, s1);
    must(await setPolicy('policy-session-expected-match', { scope: 'session', sessionId: S, policy: POLICY_B, expectedRevision: s1.session }), 'policy-session-expected-match');
    const s2 = await revisions(S, projectId);
    rejected(await setPolicy('policy-session-expected-stale', { scope: 'session', sessionId: S, policy: POLICY_A, expectedRevision: s1.session }), 'policy-session-expected-stale');
    compare('rev-session-after-conflict', s2, await revisions(S, projectId));
    rejected(await setPolicy('policy-session-missing', { scope: 'session', sessionId: MISSING, policy: POLICY_A }), 'policy-session-missing');
    await reopen('stored-policy-session-b');
    must(await setPolicy('policy-session-clear', { scope: 'session', sessionId: S, policy: null }), 'policy-session-clear');
    // Use temporary sessions immediately because they disappear on restart.
    const temporary = await createSession('create-temporary', projectPath, { temporary: true });
    nameOf.set(temporary, 'T');
    rejected(await setPolicy('policy-session-temporary', { scope: 'session', sessionId: temporary, policy: POLICY_A }), 'policy-session-temporary');
    nameOf.delete(temporary);
    await reopen('stored-policy-session-cleared');

    // 4. Open the assistant session. Step 3 uses fresh sandboxes below.
    // Name new sessions before recording and mark already named sessions as reused.
    const open = async (label, name, fromSessionId, options) => {
      const request = fromSessionId === undefined ? { kind: 'open-settings-assistant' } : { kind: 'open-settings-assistant', fromSessionId };
      const response = await session.raw(request, options);
      const id = response.value?.session?.id;
      let identity = null;
      if (typeof id === 'string') {
        const known = nameOf.get(id);
        if (known) identity = `reused:${known}`;
        else { nameOf.set(id, name); identity = `new:${name}`; }
      }
      record(label, request, response);
      note(`${label}-identity`, { identity });
      return response;
    };
    must(await open('open-a0', 'A0'), 'open-a0');
    must(await open('open-a0-again', 'A0-again'), 'open-a0-again');
    must(await open('open-a1-from-s', 'A1', S), 'open-a1-from-s');
    must(await open('open-a1-again', 'A1-again', S), 'open-a1-again');
    const a1 = [...nameOf].find(([, name]) => name === 'A1')?.[0];
    const a0 = [...nameOf].find(([, name]) => name === 'A0')?.[0];
    assert.equal(typeof a1, 'string');
    assert.equal(typeof a0, 'string');
    must(await open('open-from-assistant-a1', 'A1-from-a1', a1), 'open-from-assistant-a1');
    must(await open('open-from-assistant-a0', 'A0-from-a0', a0), 'open-from-assistant-a0');
    must(await open('open-a2-from-s2', 'A2', S2), 'open-a2-from-s2');
    const a2 = [...nameOf].find(([, name]) => name === 'A2')?.[0];
    rejected(await open('open-missing', 'X', MISSING), 'open-missing');
    rejected(await open('open-bad-id', 'X', BAD_ID), 'open-bad-id');
    rejected(await open('open-id-number', 'X', 7), 'open-id-number');
    const temporary2 = await createSession('create-temporary-2', projectPath, { temporary: true });
    nameOf.set(temporary2, 'T');
    rejected(await open('open-from-temporary', 'X', temporary2), 'open-from-temporary');
    nameOf.delete(temporary2);
    await call('open-from-s-remote', { kind: 'open-settings-assistant', fromSessionId: S }, { remote: true });
    await snap('sessions-after-open');
    await reopen('stored-assistants');

    // 5. Read current settings for proposals to avoid stale values.
    must(await call('notifications-off', { kind: 'set-notifications', os: false }), 'notifications-off');
    const base = await session.raw({ kind: 'snapshot' }).then(response => must(response, 'base'));
    // Keep legacy tool prompt and automatic restart proposals to verify removed settings resolve to 'unavailable'.
    const toolAskFrom = 'auto', toolAskTo = 'ask';
    const restartFrom = true;
    const approvalFrom = base.newChatDefault.approval, approvalTo = approvalFrom === 'ask' ? 'workspace' : 'ask';
    const newModelFrom = `${engine0}/${model0}`, newModelTo = `${engine0}/char-model-b`;
    note('seed-base', { toolAskFrom, toolAskTo, restartFrom, approvalFrom, approvalTo, notificationsOff: base.notifications.os === false, newModelFrom, newModelTo });

    const seedA1 = [
      // P1 covers four ordinary items applied individually and together, then reverted.
      proposalOf(PROPOSAL['1'], [
        itemOf('answer-language', { from: 'screen', to: 'ko' }),
        itemOf('auto-restart', { from: restartFrom, to: !restartFrom }),
        itemOf('notifications', { from: false, to: true }),
        itemOf('tool-ask', { from: toolAskFrom, to: toolAskTo }),
      ], { note: '일반 항목 넷' }),
      // P2 covers decline.
      proposalOf(PROPOSAL['2'], [
        itemOf('auto-compact', { from: 'off', to: '50' }),
        itemOf('approval', { from: approvalFrom, to: approvalTo }),
      ]),
      // P3 covers stale values and open actions.
      proposalOf(PROPOSAL['3'], [
        itemOf('answer-language', { from: 'en', to: 'ja' }),
        itemOf('theme'),
      ]),
      // P4 targets a missing object.
      proposalOf(PROPOSAL['4'], [
        itemOf('session-delegation-preset', { risk: 'caution', from: 'none', to: 'save', fromKey: 'null', target: { sessionId: MISSING } }),
        itemOf('project-delegation-preset', { risk: 'caution', from: 'none', to: 'save', fromKey: 'null', target: { projectId: MISSING } }),
      ]),
      // P5 has two caution items for global delegation enablement and global preset.
      proposalOf(PROPOSAL['5'], [
        itemOf('delegation', { risk: 'caution', from: false, to: true }),
        itemOf('delegation-preset', { risk: 'caution', from: 'none', to: 'balanced', fromKey: 'null' }),
      ]),
      // P6 covers project and session presets.
      proposalOf(PROPOSAL['6'], [
        itemOf('project-delegation-preset', { risk: 'caution', from: 'none', to: 'save', fromKey: 'null', target: { projectId } }),
        itemOf('session-delegation-preset', { risk: 'caution', from: 'none', to: 'best', fromKey: 'null', target: { sessionId: S } }),
        itemOf('delegation-preset', { risk: 'caution', from: 'none', to: 'best', fromKey: '{"x":1}' }),
      ]),
      // P7 covers approval mode and an unavailable new chat model.
      proposalOf(PROPOSAL['7'], [
        itemOf('approval', { from: approvalFrom, to: approvalTo }),
        itemOf('new-chat-model', { risk: 'caution', from: newModelFrom, to: newModelTo }),
      ]),
      // P8 seeds an applied new chat model for revert. Change the actual setting first below.
      proposalOf(PROPOSAL['8'], [
        itemOf('new-chat-model', { risk: 'caution', state: 'applied', from: newModelFrom, to: newModelTo, before: newModelFrom, actual: newModelTo, beforeRecord: null }),
      ]),
      // P9 blocks stale revert because the current value is ko or screen while actual is en.
      proposalOf(PROPOSAL['9'], [
        itemOf('answer-language', { state: 'applied', from: 'screen', to: 'en', before: 'screen', actual: 'en' }),
      ]),
    ];
    const seedS = [proposalOf(PROPOSAL['a'], [itemOf('answer-language', { from: 'screen', to: 'ko' })])];
    const stateBeforeSeed = await reopen(null, db => { seed(db, a1, seedA1); seed(db, S, seedS); });
    note('seeded', { assistantProposals: seedA1.length, settingsHadProposals: stateBeforeSeed.sessions.A1?.proposals?.length ?? 0 });
    await reopen('stored-seeded');

    const act = (label, proposalId, action, extra = {}, sessionId = a1, options) =>
      call(label, { kind: 'settings-proposal', sessionId, proposalId, action, ...extra }, options);
    // Reject malformed requests. P3 is pending, limiting the impact of accidental acceptance.
    for (const [label, request] of [
      ['shape-items-empty', { action: 'apply', items: [] }],
      ['shape-items-duplicate', { action: 'apply', items: [0, 0] }],
      ['shape-items-over-range', { action: 'apply', items: [12] }],
      ['shape-items-negative', { action: 'apply', items: [-1] }],
      ['shape-items-string', { action: 'apply', items: ['0'] }],
      ['shape-items-over-12', { action: 'apply', items: Array.from({ length: 13 }, (_, index) => index) }],
      ['shape-apply-without-items', { action: 'apply' }],
      ['shape-action-unknown', { action: 'nope' }],
      ['shape-by-long', { action: 'apply', items: [0], by: 'b'.repeat(81) }],
      ['shape-remote-device-bad', { action: 'apply', items: [0], remoteDevice: 'tv' }],
    ]) rejected(await call(label, { kind: 'settings-proposal', sessionId: a1, proposalId: PROPOSAL['3'], ...request }), label);
    rejected(await call('shape-session-bad', { kind: 'settings-proposal', sessionId: BAD_ID, proposalId: PROPOSAL['3'], action: 'decline' }), 'shape-session-bad');
    rejected(await call('shape-proposal-bad', { kind: 'settings-proposal', sessionId: a1, proposalId: BAD_ID, action: 'decline' }), 'shape-proposal-bad');
    // P1 applies one item and then several.
    await snap('before-apply');
    must(await act('p1-apply-one', PROPOSAL['1'], 'apply', { items: [0] }), 'p1-apply-one');
    must(await act('p1-apply-one-again', PROPOSAL['1'], 'apply', { items: [0] }), 'p1-apply-one-again');
    must(await act('p1-apply-three', PROPOSAL['1'], 'apply', { items: [1, 2, 3] }), 'p1-apply-three');
    await reopen('stored-after-p1-apply');
    // P2 declines items. Applying or reverting declined items has no effect.
    must(await act('p2-decline', PROPOSAL['2'], 'decline'), 'p2-decline');
    must(await act('p2-apply-declined', PROPOSAL['2'], 'apply', { items: [0] }), 'p2-apply-declined');
    must(await act('p2-revert-declined', PROPOSAL['2'], 'revert'), 'p2-revert-declined');
    // P3 checks stale values, open actions and out-of-range indices.
    must(await act('p3-apply-stale', PROPOSAL['3'], 'apply', { items: [0] }), 'p3-apply-stale');
    must(await act('p3-apply-open', PROPOSAL['3'], 'apply', { items: [1] }), 'p3-apply-open');
    rejected(await act('p3-apply-out-of-range', PROPOSAL['3'], 'apply', { items: [5] }), 'p3-apply-out-of-range');
    // P4 checks a missing target.
    must(await act('p4-apply-missing-session', PROPOSAL['4'], 'apply', { items: [0] }), 'p4-apply-missing-session');
    must(await act('p4-apply-missing-project', PROPOSAL['4'], 'apply', { items: [1] }), 'p4-apply-missing-project');
    // P5 rejects multiple caution items, applies them individually and reverts.
    rejected(await act('p5-apply-two-caution', PROPOSAL['5'], 'apply', { items: [0, 1] }), 'p5-apply-two-caution');
    must(await act('p5-apply-delegation', PROPOSAL['5'], 'apply', { items: [0] }), 'p5-apply-delegation');
    must(await act('p5-apply-preset', PROPOSAL['5'], 'apply', { items: [1] }), 'p5-apply-preset');
    await reopen('stored-after-p5-apply');
    must(await act('p5-revert', PROPOSAL['5'], 'revert'), 'p5-revert');
    await reopen('stored-after-p5-revert');
    // P6 checks project and session presets, an invalid key (stale) and revert.
    must(await act('p6-apply-project', PROPOSAL['6'], 'apply', { items: [0] }), 'p6-apply-project');
    must(await act('p6-apply-session', PROPOSAL['6'], 'apply', { items: [1] }), 'p6-apply-session');
    must(await act('p6-apply-wrong-key', PROPOSAL['6'], 'apply', { items: [2] }), 'p6-apply-wrong-key');
    await reopen('stored-after-p6-apply');
    must(await act('p6-revert', PROPOSAL['6'], 'revert'), 'p6-revert');
    await reopen('stored-after-p6-revert');
    // P7 applies approval mode and checks an unavailable new chat model.
    must(await act('p7-apply-approval', PROPOSAL['7'], 'apply', { items: [0], by: '시험 사용자' }), 'p7-apply-approval');
    must(await act('p7-apply-new-chat-model', PROPOSAL['7'], 'apply', { items: [1] }), 'p7-apply-new-chat-model');
    // P8 reverts the new chat model after changing the actual setting while preserving approval mode.
    must(await call('p8-set-new-chat-default', { kind: 'set-new-chat-default', engine: engine0, model: 'char-model-b' }), 'p8-set-new-chat-default');
    await reopen('stored-before-p8-revert');
    must(await act('p8-revert', PROPOSAL['8'], 'revert'), 'p8-revert');
    await reopen('stored-after-p8-revert');
    // P9 blocks a stale revert.
    must(await act('p9-revert-stale', PROPOSAL['9'], 'revert'), 'p9-revert-stale');
    // Revert P1 and check that original settings return.
    must(await act('p1-revert', PROPOSAL['1'], 'revert'), 'p1-revert');
    const afterP1Revert = await snap('after-p1-revert');
    note('settings-restored', {
      answerLanguage: afterP1Revert.answerLanguage, notifications: afterP1Revert.notifications.os === false,
    });

    // 7. Unknown proposalId and non-assistant, missing or temporary sessions.
    rejected(await act('refuse-proposal-unknown', MISSING, 'apply', { items: [0] }), 'refuse-proposal-unknown');
    rejected(await act('refuse-decline-unknown', MISSING, 'decline'), 'refuse-decline-unknown');
    rejected(await act('refuse-revert-unknown', MISSING, 'revert'), 'refuse-revert-unknown');
    rejected(await act('refuse-not-assistant', PROPOSAL['a'], 'apply', { items: [0] }, S), 'refuse-not-assistant');
    rejected(await act('refuse-assistant-without-proposal', PROPOSAL['1'], 'decline', {}, a2), 'refuse-assistant-without-proposal');
    rejected(await act('refuse-session-missing', PROPOSAL['1'], 'decline', {}, MISSING), 'refuse-session-missing');
    const temporary3 = await createSession('create-temporary-3', projectPath, { temporary: true });
    rejected(await act('refuse-temporary', PROPOSAL['1'], 'decline', {}, temporary3), 'refuse-temporary');
    await call('remote-p2-decline', { kind: 'settings-proposal', sessionId: a1, proposalId: PROPOSAL['2'], action: 'decline', remoteDevice: 'phone' }, { remote: true });

    // 6. Seed three items with applyingAt and restart to finalize them.
    const nowValues = await snap('before-recover');
    const recoverItems = [
      // Legacy items for removed settings become unavailable during startup recovery.
      itemOf('auto-restart', { from: true, to: false, before: true, applyingAt: SEED_TIME }),
      itemOf('notifications', { from: nowValues.notifications.os, to: !nowValues.notifications.os, before: nowValues.notifications.os, applyingAt: SEED_TIME }),
      itemOf('session-delegation-preset', { risk: 'caution', from: 'none', to: 'none', before: 'none', applyingAt: SEED_TIME, target: { sessionId: MISSING } }),
    ];
    await reopen(null, db => seed(db, a1, [proposalOf(PROPOSAL['b'], recoverItems)]));
    const recovered = must(await call('after-recover', { kind: 'snapshot', sessionId: a1 }), 'after-recover');
    const recoveredProposal = recovered.session?.settingsProposals?.find(proposal => proposal.id === PROPOSAL['b']);
    note('recovered-states', { states: recoveredProposal?.items.map(item => ({ id: item.id, state: item.state, hasApplyingAt: item.applyingAt !== undefined })) ?? null });
    await reopen('stored-after-recover');

    // 8. Verify stored values persist after restart.
    const viewBefore = snapshotView(must(await session.raw({ kind: 'snapshot', sessionId: a1 }), 'before-final-restart'));
    const stateBefore = await reopen('stored-final-before');
    const viewAfter = snapshotView(must(await call('after-final-restart', { kind: 'snapshot', sessionId: a1 }), 'after-final-restart'));
    assert.deepStrictEqual(viewAfter, viewBefore);
    const stateAfter = await reopen('stored-final-after');
    assert.deepStrictEqual(stateAfter, stateBefore);

    // 3. Run quick setup in fresh sandboxes to isolate questionnaire state from other steps.
    const quickSetupStored = async (target, label) => {
      await target.close();
      const rows = storedOf(target.rawDump(['app_settings']));
      await target.start();
      await settle(target);
      session.steps.push({ step: label, stored: show(rows, label) });
      return rows;
    };
    const quickOn = (target, prefix) => async (label, request, options) => {
      const response = await target.raw(request, options);
      record(`${prefix}${label}`, request, response);
      return response;
    };
    // Answer work mode, engine, delegation preset, answer language and remote together.
    await withSession(async fresh => {
      await settle(fresh);
      const qs = quickOn(fresh, 'qs-all-');
      await qs('initial', { kind: 'snapshot' });
      await quickSetupStored(fresh, 'qs-all-stored-initial');
      await qs('answers', { kind: 'quick-setup', by: '시험 사용자', answers: { workStyle: 'review', engine: 'codex', delegationPreset: 'balanced', answerLanguage: 'en', remote: true } });
      const once = await quickSetupStored(fresh, 'qs-all-stored-answers');
      await qs('answers-resend', { kind: 'quick-setup', by: '다른 사용자', answers: { workStyle: 'autonomous', engine: 'codex', delegationPreset: 'best', answerLanguage: 'ko', remote: false } });
      const twice = await quickSetupStored(fresh, 'qs-all-stored-resend');
      note('qs-all-resend-ignored', { unchanged: JSON.stringify(once) === JSON.stringify(twice) });
    });
    // Answer one field at a time.
    await withSession(async fresh => {
      await settle(fresh);
      const qs = quickOn(fresh, 'qs-each-');
      await qs('initial', { kind: 'snapshot' });
      await qs('work-style-autonomous', { kind: 'quick-setup', by: '시험 사용자', answers: { workStyle: 'autonomous' } });
      await quickSetupStored(fresh, 'qs-each-stored-work-style');
      await qs('engine', { kind: 'quick-setup', answers: { engine: 'codex' } });
      await quickSetupStored(fresh, 'qs-each-stored-engine');
      await qs('delegation-preset-none', { kind: 'quick-setup', answers: { delegationPreset: 'none' } });
      await quickSetupStored(fresh, 'qs-each-stored-delegation-preset');
      await qs('answer-language-ja', { kind: 'quick-setup', answers: { answerLanguage: 'ja' } });
      await quickSetupStored(fresh, 'qs-each-stored-answer-language');
      await qs('remote-false', { kind: 'quick-setup', answers: { remote: false } });
      await quickSetupStored(fresh, 'qs-each-stored-remote');
      await qs('answers-empty', { kind: 'quick-setup', answers: {} });
      await qs('answers-omitted', { kind: 'quick-setup' });
      await qs('answer-language-resend-remote', { kind: 'quick-setup', answers: { answerLanguage: 'zh' } }, { remote: true });
      await quickSetupStored(fresh, 'qs-each-stored-resend');
    });
    // Malformed requests and skip.
    await withSession(async fresh => {
      await settle(fresh);
      const qs = quickOn(fresh, 'qs-skip-');
      const bad = async (label, request) => rejected(await qs(label, request), `qs-skip-${label}`);
      await bad('answers-array', { kind: 'quick-setup', answers: [] });
      await bad('answers-string', { kind: 'quick-setup', answers: 'x' });
      await bad('answers-null', { kind: 'quick-setup', answers: null });
      await bad('work-style-bad', { kind: 'quick-setup', answers: { workStyle: 'x' } });
      await bad('engine-unknown', { kind: 'quick-setup', answers: { engine: 'nope' } });
      await bad('delegation-preset-bad', { kind: 'quick-setup', answers: { delegationPreset: 'custom' } });
      await bad('remote-string', { kind: 'quick-setup', answers: { remote: 'yes' } });
      await bad('answer-language-bad', { kind: 'quick-setup', answers: { answerLanguage: 'xx' } });
      await bad('key-unknown', { kind: 'quick-setup', answers: { foo: 1 } });
      await bad('skip-string', { kind: 'quick-setup', skip: 'yes' });
      await quickSetupStored(fresh, 'qs-skip-stored-after-rejections');
      await qs('remote-true-via-remote', { kind: 'quick-setup', answers: { remote: true } }, { remote: true });
      await quickSetupStored(fresh, 'qs-skip-stored-remote');
      await qs('skip-false', { kind: 'quick-setup', skip: false });
      await qs('skip', { kind: 'quick-setup', skip: true });
      const skipped = await quickSetupStored(fresh, 'qs-skip-stored-skipped');
      await qs('answers-after-skip', { kind: 'quick-setup', answers: { workStyle: 'review', answerLanguage: 'en' } });
      const after = await quickSetupStored(fresh, 'qs-skip-stored-after-skip');
      note('qs-skip-answers-ignored', { unchanged: JSON.stringify(skipped) === JSON.stringify(after) });
    });

    checkBaseline('W1-delegation-settings', { steps: session.steps });
  });
});

test('W2 없어진 화면 역할이 남은 옛 정책과 옛 화면 하위 대화', async () => {
  await withSession(async session => {
    const must = async (request) => {
      const response = await session.raw(request);
      assert.equal(response.error, undefined, `${request.kind}: ${response.error}`);
      return response.value;
    };
    await settle(session);
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    await must({ kind: 'set-workspace', path: work });
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    const projectId = (await must({ kind: 'add-project', path: projectPath })).projects.find(item => item.path === projectPath).id;
    const create = async (extra = {}) => (await must({ kind: 'create-session', projectPath, engine: 'codex', model: 'char-model', ...extra })).session.id;
    const parent = await create();
    const child = await create({ parentSessionId: parent });
    const scopes = [{ scope: 'global' }, { scope: 'project', projectId }, { scope: 'session', sessionId: parent }];
    await must({ kind: 'set-delegation', enabled: true });
    for (const target of scopes) await must({ kind: 'set-role-policy', ...target, policy: { roles: { research: { use: 'main' } }, rules: {} } });

    // Write what earlier versions stored: a screen role in every policy layer and a screen mark on the child.
    await session.close();
    const db = new DatabaseSync(join(session.directory, 'lair.sqlite'));
    try {
      const edit = (table, id, change) => {
        const row = db.prepare(`SELECT rowid AS key, record FROM ${table}${id ? ' WHERE id = ?' : ''}`).get(...(id ? [id] : []));
        const record = JSON.parse(row.record);
        change(record);
        db.prepare(`UPDATE ${table} SET record = ? WHERE rowid = ?`).run(JSON.stringify(record), row.key);
      };
      edit('app_settings', null, record => { record.delegation.policy.roles.screen = { use: 'main', targets: null }; });
      edit('projects', projectId, record => { record.rolePolicy.roles.screen = { use: 'delegate', targets: [{ engine: 'gemini', model: 'old-model' }] }; });
      edit('sessions', parent, record => { record.rolePolicy.roles.screen = { use: 'delegate', first: { engine: 'codex', model: 'char-model' } }; });
      edit('sessions', child, record => { record.parent.role = 'screen'; });
    } finally { db.close(); }
    await session.start();
    await settle(session);

    const check = async () => {
      const value = await must({ kind: 'snapshot', sessionId: parent });
      const project = value.projects.find(item => item.id === projectId);
      assert.ok(!value.delegation.policyInvalid);
      assert.equal(value.delegation.policyState, undefined);
      assert.equal(project.rolePolicyState, undefined);
      assert.equal(value.session.rolePolicyState, undefined);
      for (const policy of [value.delegation.policy, project.rolePolicy, value.session.rolePolicy]) {
        assert.deepStrictEqual(Object.keys(policy.roles), ['research']);
      }
      const listed = value.sessions.find(item => item.id === child);
      assert.equal(listed.parentId, parent);
      assert.equal(listed.parentRole, undefined);
      return [value.delegation.policy, project.rolePolicy, value.session.rolePolicy];
    };
    const policies = await check();
    for (const [index, target] of scopes.entries()) await must({ kind: 'set-role-policy', ...target, policy: policies[index] });
    const rejected = await session.raw({ kind: 'set-role-policy', scope: 'global', policy: { roles: { screen: { use: 'main' } }, rules: {} } });
    assert.notEqual(rejected.error, undefined);
    await must({ kind: 'rename-session', sessionId: child, title: '옛 화면 작업' });
    await session.close();
    await session.start();
    await settle(session);
    await check();
  });
});
