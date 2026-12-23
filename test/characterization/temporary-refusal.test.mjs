// Check temporary session (temporary: true) creation and switching to engines that persist sessions on disk (grok and the ACP engine kiro).
// Also check terminal sessions and whether error text, code and i18n fields vary with UI language (ko and en).
// These checks cover createTemporary and set-session-model in src/backend/service.ts.
// Creation and switching run no engines. Avoid external connections, Git and networking and keep paths under box.root.
// For Z12-temporary-refusal, keep only { step: caseName, response }. Summarize success as { ok: true, engine, temporary } without session IDs.
// Keep { error, code, i18n } verbatim on rejection.
//
// Use the main process message { kind: 'ui-locale', locale, uiLanguage } to run ko then en on one backend.
//   1. Expect create-session with temporary: true to reject grok, kiro and codex with terminal: true and accept plain codex.
//   2. Expect set-session-model to reject switching that temporary codex session to grok or kiro. Failed switches leave codex in place for subsequent cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, startBackend } from './harness/scenario.mjs';
import { createNormalizer } from './harness/normalize.mjs';

const LOCALES = { ko: { locale: 'ko-KR', uiLanguage: 'ko' }, en: { locale: 'en-US', uiLanguage: 'en' } };
const REFUSED_ENGINES = ['grok', 'kiro'];

// Keep { error, code, i18n } on rejection and selected success fields without the session ID.
const shownOf = (response) => {
  if (response.error !== undefined) return { error: response.error, code: response.code ?? null, i18n: response.i18n ?? null };
  const session = response.value?.session;
  return { ok: true, engine: session?.engine ?? null, temporary: session?.temporary ?? null };
};

test('Z12 임시 대화 거절 글', async () => {
  const steps = [];
  const box = await makeSandbox();
  try {
    const normalizer = createNormalizer();
    for (const [path, label] of [[box.directory, '<dir>'], [box.root, '<root>']]) {
      normalizer.addLiteral(path, label);
      try { normalizer.addLiteral(realpathSync(path), label); } catch { /* Keep only the original path if missing. */ }
    }
    const backend = await startBackend({ directory: box.directory, home: box.home, root: box.root });
    try {
      const ask = (request) => backend.request(request);
      const must = async (request, label) => {
        const response = await ask(request);
        assert.equal(response.error, undefined, `${label}: ${response.error}`);
        return response.value;
      };
      const record = (label, shown) => steps.push({ step: label, response: normalizer.normalize(shown, label) });
      const setScreen = (language) => backend.post({ kind: 'ui-locale', ...LOCALES[language] });

      mkdirSync(join(box.root, 'work'));
      const work = realpathSync(join(box.root, 'work'));
      await must({ kind: 'set-workspace', path: work }, 'set-workspace');
      // Engines outside PUBLIC_ENGINE_IDS fail with engine-hidden when enabled. Record that response and subsequent creation and switching refusals.
      for (const engine of ['kiro']) record(`enable-${engine}`, shownOf(await ask({ kind: 'set-engine-enabled', engine, enabled: true })));
      await must({ kind: 'check-engine' }, 'check-engine');
      const create = (engine, extra) => ask({ kind: 'create-session', projectPath: work, engine, model: 'char-model', temporary: true, ...extra });

      const lap = async (screen) => {
        setScreen(screen);
        for (const engine of REFUSED_ENGINES) record(`create-screen-${screen}-${engine}-temporary`, shownOf(await create(engine)));
        record(`create-screen-${screen}-codex-temporary-terminal`, shownOf(await create('codex', { terminal: true })));
        const made = await create('codex');
        record(`create-screen-${screen}-codex-temporary`, shownOf(made));
        const id = made.value?.session?.id;
        assert.equal(typeof id, 'string', `codex 임시 대화 만들기(${screen})`);
        for (const engine of REFUSED_ENGINES) {
          record(`switch-screen-${screen}-temporary-to-${engine}`, shownOf(await ask({ kind: 'set-session-model', sessionId: id, model: 'char-model', engine })));
        }
      };
      await lap('ko');
      await lap('en');
    } finally { await backend.close(); }
  } finally { await box.remove(); }

  assert.equal(new Set(steps.map(step => step.step)).size, steps.length, '경우 이름이 겹쳐');
  checkBaseline('Z12-temporary-refusal', { steps });
});
