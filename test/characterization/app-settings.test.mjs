// Check initial settings, set-notifications, removed set-tool-ask, set-app-actions (only off persists), set-auto-compact, removed set-auto-restart and set-answer-language (default omitted).
// Exercise set-new-chat-default (engine, model, supported and unsupported effort, effortStrict, missing and null accounts) and set-new-chat-approval (ask, repeat, full with consent, repeat consent).
// Repeat set-approval-consent, reject invalid values, test remote access, grant and repeat consent in a fresh session and check persistence after restart.
// Capture only notifications, approvalConsented, newChatDefault, answerLanguage, autoCompactTokens, autoCompact (phone projection) and appActionsEnabled.
// Approval mode subsumes tool prompts and automatic restarts. Keep their old keys in STORED_KEYS to verify their absence.
// Snapshots omit quickSetup. Automatic compaction uses autoCompactTokens (stored 0 disables it) and accepts legacy phone percentages.
// Close the backend and read app_settings for stored-* steps, including quickSetup.answered, approvalConsent, newChat and key presence.
// No engine runs, external connections or real logins. The harness keeps all files and HOME under the temporary root.
// Replace at, …At, …_at and …Time values with <time>. Preserve by in consent records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING_ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UNKNOWN_ACCOUNT = 'acc_0000000000000000';
const TIME_KEY = /^at$|(At|_at|Time)$/;
const STORED_KEYS = ['osNotifications', 'toolAsk', 'appActionsEnabled', 'autoCompactTokens', 'autoRestart', 'answerLanguage', 'newChat', 'approvalConsent', 'quickSetup'];

// Mask timestamps in baselines.
const mask = (value) => {
  if (Array.isArray(value)) return value.map(mask);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEY.test(key) && item !== undefined && item !== null ? '<time>' : mask(item)]));
  }
  return value;
};

// Extract only settings from the snapshot.
const view = (snapshot) => ({
  notifications: snapshot.notifications,
  approvalConsented: snapshot.approvalConsented,
  newChatDefault: snapshot.newChatDefault,
  answerLanguage: snapshot.answerLanguage,
  autoCompactTokens: snapshot.autoCompactTokens,
  autoCompact: snapshot.autoCompact,
  appActionsEnabled: snapshot.appActionsEnabled,
});

const storedOf = (dump) => (dump.app_settings ?? []).map(row => {
  const record = JSON.parse(row.record);
  return Object.fromEntries(STORED_KEYS.filter(key => key in record).map(key => [key, record[key]]));
});

test('A1 단순 앱 설정 요청', async () => {
  await withSession(async session => {
    const show = (value, label) => session.normalizer.normalize(mask(value), label);
    // Send requests to target and append all steps, including fresh session steps, to the outer session log.
    const caller = (target, prefix = '') => async (label, request, options) => {
      const response = await target.raw(request, options);
      const shown = response.value && typeof response.value === 'object' && 'appActionsEnabled' in response.value ? { value: view(response.value) } : response;
      session.steps.push({ step: `${prefix}${label}`, request: show(request, `${prefix}${label}.request`), response: show(shown, `${prefix}${label}`) });
      return response;
    };
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const rejected = (response, label) => assert.notEqual(response.error, undefined, `${label}: 거절돼야 해`);
    // Close the backend, read app_settings and restart. Return stored values before normalization.
    const stored = async (target, label, prefix = '') => {
      await target.close();
      const rows = storedOf(target.rawDump(['app_settings']));
      await target.start();
      session.steps.push({ step: `${prefix}${label}`, stored: show(rows, `${prefix}${label}`) });
      return rows;
    };

    const call = caller(session);
    const snap = async (label) => must(await call(label, { kind: 'snapshot' }), label);

    // 1. Initial state.
    const first = await snap('initial-settings');
    await stored(session, 'stored-initial');

    // 2. Notifications.
    must(await call('notifications-true', { kind: 'set-notifications', os: true }), 'notifications-true');
    must(await call('notifications-false', { kind: 'set-notifications', os: false }), 'notifications-false');
    rejected(await call('notifications-not-boolean', { kind: 'set-notifications', os: 'yes' }), 'notifications-not-boolean');
    await stored(session, 'stored-notifications');

    // 3. Reject the removed tool prompt request.
    rejected(await call('tool-ask-removed', { kind: 'set-tool-ask', mode: 'ask' }), 'tool-ask-removed');

    // 4. Persist app actions only when disabled.
    must(await call('app-actions-false', { kind: 'set-app-actions', enabled: false }), 'app-actions-false');
    await stored(session, 'stored-app-actions-false');
    must(await call('app-actions-true', { kind: 'set-app-actions', enabled: true }), 'app-actions-true');
    await stored(session, 'stored-app-actions-true');

    // 5. Automatic context compaction.
    must(await call('auto-compact-250000', { kind: 'set-auto-compact', tokens: 250000 }), 'auto-compact-250000');
    await stored(session, 'stored-auto-compact-250000');
    must(await call('auto-compact-150000', { kind: 'set-auto-compact', tokens: 150000 }), 'auto-compact-150000');
    must(await call('auto-compact-null', { kind: 'set-auto-compact', tokens: null }), 'auto-compact-null');
    await stored(session, 'stored-auto-compact-null');
    // Legacy phone value (percent 70 maps to 250,000 tokens).
    must(await call('auto-compact-phone-70', { kind: 'set-auto-compact', percent: 70 }), 'auto-compact-phone-70');
    await stored(session, 'stored-auto-compact-phone-70');
    must(await call('auto-compact-175000', { kind: 'set-auto-compact', tokens: 175000 }), 'auto-compact-175000');
    await stored(session, 'stored-auto-compact-175000');
    rejected(await call('auto-compact-49999', { kind: 'set-auto-compact', tokens: 49999 }), 'auto-compact-49999');
    rejected(await call('auto-compact-phone-60', { kind: 'set-auto-compact', percent: 60 }), 'auto-compact-phone-60');
    rejected(await call('auto-compact-string', { kind: 'set-auto-compact', tokens: '150000' }), 'auto-compact-string');
    rejected(await call('auto-compact-missing', { kind: 'set-auto-compact' }), 'auto-compact-missing');

    // 6. Reject the removed automatic restart request.
    rejected(await call('auto-restart-removed', { kind: 'set-auto-restart', enabled: false }), 'auto-restart-removed');

    // 7. Omit the default answer language (screen) from storage.
    must(await call('answer-language-en', { kind: 'set-answer-language', value: 'en' }), 'answer-language-en');
    await stored(session, 'stored-answer-language-en');
    must(await call('answer-language-screen', { kind: 'set-answer-language', value: 'screen' }), 'answer-language-screen');
    await stored(session, 'stored-answer-language-screen');
    rejected(await call('answer-language-unknown', { kind: 'set-answer-language', value: 'xx' }), 'answer-language-unknown');
    rejected(await call('answer-language-missing', { kind: 'set-answer-language' }), 'answer-language-missing');

    // 8. Choose new chat defaults from initial snapshot engines and models, preferring models that advertise effort.
    const engines = first.engines ?? {};
    const ids = Object.keys(engines);
    let engine = null;
    let model = null;
    let effort = null;
    for (const id of ids) {
      const found = (engines[id].models ?? []).find(item => Array.isArray(item.efforts) && item.efforts.length > 0);
      if (found) { engine = id; model = found.id; effort = found.efforts[0].value; break; }
    }
    if (!engine) {
      engine = ids.includes('codex') ? 'codex' : ids[0];
      model = first.newChatDefault.models[engine];
    }
    session.steps.push({ step: 'picked-engine-model', engine, model, effort, engines: ids });
    must(await call('default-engine-model', { kind: 'set-new-chat-default', engine, model }), 'default-engine-model');
    await stored(session, 'stored-default-engine-model');
    if (effort !== null) {
      must(await call('default-effort-supported', { kind: 'set-new-chat-default', engine, model, effort }), 'default-effort-supported');
      await stored(session, 'stored-default-effort-supported');
      must(await call('default-effort-supported-strict', { kind: 'set-new-chat-default', engine, model, effort, effortStrict: true }), 'default-effort-supported-strict');
    }
    // Clear unsupported effort before saving unless strict mode requires rejection.
    must(await call('default-effort-unsupported', { kind: 'set-new-chat-default', engine, model, effort: 'zz-unsupported' }), 'default-effort-unsupported');
    rejected(await call('default-effort-unsupported-strict', { kind: 'set-new-chat-default', engine, model, effort: 'zz-unsupported', effortStrict: true }), 'default-effort-unsupported-strict');
    must(await call('default-effort-null', { kind: 'set-new-chat-default', engine, model, effort: null }), 'default-effort-null');
    rejected(await call('default-account-missing', { kind: 'set-new-chat-default', engine, model, account: MISSING_ACCOUNT }), 'default-account-missing');
    // A well-formed missing account passes format checks but fails account validation (unavailable or wrong engine).
    rejected(await call('default-account-unknown', { kind: 'set-new-chat-default', engine, model, account: UNKNOWN_ACCOUNT }), 'default-account-unknown');
    must(await call('default-account-null', { kind: 'set-new-chat-default', engine, model, account: null }), 'default-account-null');
    await stored(session, 'stored-default-account-null');
    rejected(await call('default-engine-unknown', { kind: 'set-new-chat-default', engine: 'nope', model }), 'default-engine-unknown');
    rejected(await call('default-model-bad', { kind: 'set-new-chat-default', engine, model: '!bad model' }), 'default-model-bad');
    rejected(await call('default-effort-empty', { kind: 'set-new-chat-default', engine, model, effort: '' }), 'default-effort-empty');
    rejected(await call('default-strict-false', { kind: 'set-new-chat-default', engine, model, effortStrict: false }), 'default-strict-false');

    // 9. New chat approval goes from ask to repeated ask to full with consent. Repeated consent preserves by and at.
    must(await call('approval-ask', { kind: 'set-new-chat-approval', approval: 'ask' }), 'approval-ask');
    await stored(session, 'stored-approval-ask');
    must(await call('approval-ask-again', { kind: 'set-new-chat-approval', approval: 'ask' }), 'approval-ask-again');
    must(await call('approval-full-consent', { kind: 'set-new-chat-approval', approval: 'full', consent: true, by: '시험 사용자' }), 'approval-full-consent');
    const consented = await stored(session, 'stored-approval-full-consent');
    must(await call('approval-full-consent-again', { kind: 'set-new-chat-approval', approval: 'full', consent: true, by: '다른 사용자' }), 'approval-full-consent-again');
    const consentedAgain = await stored(session, 'stored-approval-full-consent-again');
    assert.deepStrictEqual(consentedAgain[0]?.approvalConsent, consented[0]?.approvalConsent, '다시 동의해도 by·at 이 안 바뀌어야 해');
    must(await call('approval-workspace', { kind: 'set-new-chat-approval', approval: 'workspace' }), 'approval-workspace');
    rejected(await call('approval-unknown', { kind: 'set-new-chat-approval', approval: 'always' }), 'approval-unknown');
    rejected(await call('approval-missing', { kind: 'set-new-chat-approval' }), 'approval-missing');

    // 10. Request approval consent again after granting it.
    must(await call('consent-already', { kind: 'set-approval-consent', by: '또 다른 사용자' }), 'consent-already');
    const consentKept = await stored(session, 'stored-consent-already');
    assert.deepStrictEqual(consentKept[0]?.approvalConsent, consented[0]?.approvalConsent, '이미 있는 동의는 안 바뀌어야 해');

    // 11. Record current remote behavior.
    const remote = { remote: true };
    await call('remote-answer-language-ko', { kind: 'set-answer-language', value: 'ko' }, remote);
    await call('remote-answer-language-unknown', { kind: 'set-answer-language', value: 'xx' }, remote);
    await call('remote-approval-ask', { kind: 'set-new-chat-approval', approval: 'ask' }, remote);
    await stored(session, 'stored-remote');

    // 12. In a fresh session call set-approval-consent before consent exists, then repeat.
    await withSession(async fresh => {
      const freshCall = caller(fresh, 'fresh-');
      const freshStored = (label) => stored(fresh, label, 'fresh-');
      await freshStored('stored-initial');
      must(await freshCall('consent-first', { kind: 'set-approval-consent', by: '첫 사용자' }), 'fresh-consent-first');
      const created = await freshStored('stored-consent-first');
      assert.ok(created[0]?.approvalConsent, '동의 기록이 생겨야 해');
      must(await freshCall('consent-second', { kind: 'set-approval-consent', by: '둘째 사용자' }), 'fresh-consent-second');
      const kept = await freshStored('stored-consent-second');
      assert.deepStrictEqual(kept[0]?.approvalConsent, created[0]?.approvalConsent, '이미 있는 동의는 안 바뀌어야 해');
      must(await freshCall('consent-no-by', { kind: 'set-approval-consent' }), 'fresh-consent-no-by');
      must(await freshCall('approval-full-after-consent', { kind: 'set-new-chat-approval', approval: 'full', consent: true }), 'fresh-approval-full-after-consent');
      await freshStored('stored-approval-full-after-consent');
    });
    // An empty by on first consent defaults to the local computer label.
    await withSession(async fresh => {
      const freshCall = caller(fresh, 'fresh-nobody-');
      must(await freshCall('consent-no-by', { kind: 'set-approval-consent' }), 'fresh-nobody-consent-no-by');
      await stored(fresh, 'stored-consent-no-by', 'fresh-nobody-');
    });

    // 13. Verify persisted settings after restart.
    const beforeRestart = view(await snap('before-restart'));
    await session.close();
    await session.start();
    const afterRestart = await snap('after-restart');
    assert.deepStrictEqual(view(afterRestart), beforeRestart);
    await stored(session, 'stored-after-restart');

    checkBaseline('A1-app-settings', { steps: session.steps });
  });
});
