// Check sessions with active web search and nonempty web.sites on unsupported engines. capabilities.web.sites is 'none' for grok
// and absent for ACP engines such as kiro and opencode. Compare error text, code and i18n across ko and en for webRefusal in src/backend/service.ts.
// No engines, external connections, Git or networking. Creating and switching sessions do not launch engines. The harness sets missing executable paths,
//   so finishSend checks targetReady before startTurn, where webRefusal also precedes engine launch. Keep paths under box.root.
// For Z11-web-sites-refusal, keep { step: caseName, response }, summarizing success as { ok: true, … } without session IDs and preserving { error, code, i18n } on rejection.
//
// Use the main process message { kind: 'ui-locale', locale, uiLanguage } to run ko then en on one backend.
//   1. With web: { sites: ['example.com'] }, expect create-session to reject grok, kiro and opencode and accept claude and codex. Record actual responses.
//   2. Try grok with { off: true, sites } to bypass the site check and create temporary sessions with grok and kiro.
//      createTemporary rejects unsupported temporary sessions for ACP engines and grok before webRefusal. Record that response.
//   3. To test webRefusal in startTurn, create a claude session with a site restriction, switch to grok or kiro using set-session-model and send.
//      set-session-model skips site validation. After check-engine, missing engines may cause targetReady in finishSend to reject first.
//      Record whichever response occurs. No engine starts and site-specific rejections may appear only at creation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, makeSandbox, startBackend } from './harness/scenario.mjs';
import { createNormalizer } from './harness/normalize.mjs';

const LOCALES = { ko: { locale: 'ko-KR', uiLanguage: 'ko' }, en: { locale: 'en-US', uiLanguage: 'en' } };
const SITES = { sites: ['example.com'] };
const CREATE_ENGINES = ['grok', 'kiro', 'opencode', 'claude', 'codex'];
const SWITCH_ENGINES = ['grok', 'kiro'];
const requestUid = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

// Keep { error, code, i18n } on rejection and selected success fields without the session ID.
const shownOf = (response) => {
  if (response.error !== undefined) return { error: response.error, code: response.code ?? null, i18n: response.i18n ?? null };
  const session = response.value?.session;
  return { ok: true, engine: session?.engine ?? null, web: session?.web ?? null };
};

test('Z11 사이트 범위 거절 글', async () => {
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
      for (const engine of ['kiro', 'opencode']) record(`enable-${engine}`, shownOf(await ask({ kind: 'set-engine-enabled', engine, enabled: true })));
      await must({ kind: 'check-engine' }, 'check-engine');
      const create = (engine, extra) => ask({ kind: 'create-session', projectPath: work, engine, model: 'char-model', ...extra });

      let sendCount = 0;
      const lap = async (screen) => {
        setScreen(screen);
        for (const engine of CREATE_ENGINES) record(`create-screen-${screen}-${engine}-sites`, shownOf(await create(engine, { web: SITES })));
        record(`create-screen-${screen}-grok-off-and-sites`, shownOf(await create('grok', { web: { off: true, ...SITES } })));
        for (const engine of ['grok', 'kiro']) record(`create-screen-${screen}-${engine}-temporary-sites`, shownOf(await create(engine, { temporary: true, web: SITES })));

        const made = await create('claude', { web: SITES });
        const id = made.value?.session?.id;
        assert.equal(typeof id, 'string', `claude 대화 만들기(${screen})`);
        for (const engine of SWITCH_ENGINES) {
          record(`switch-screen-${screen}-${engine}`, shownOf(await ask({ kind: 'set-session-model', sessionId: id, model: 'char-model', engine })));
          sendCount += 1;
          const send = await ask({ kind: 'send', sessionId: id, requestId: requestUid(sendCount), text: 'z11 시험 요청' });
          record(`send-screen-${screen}-after-switch-${engine}`, send.error !== undefined ? shownOf(send) : { ok: true });
        }
      };
      await lap('ko');
      await lap('en');
    } finally { await backend.close(); }
  } finally { await box.remove(); }

  assert.equal(new Set(steps.map(step => step.step)).size, steps.length, '경우 이름이 겹쳐');
  checkBaseline('Z11-web-sites-refusal', { steps });
});
