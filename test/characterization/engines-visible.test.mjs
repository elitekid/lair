// Check engine visibility after status checks finish with all executable paths pointing to missing files.
// Submit each engine as a quick setup answer. Record visible engines. Uninstalled ACP engines disappear while Codex, Claude, agy and Grok always remain visible.
// Omit the timing-dependent checking state because the harness cannot reproduce it reliably.
// Capture only refusal status and error or refusal text because accepted snapshots contain variable fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const ENGINES = ['codex', 'claude', 'grok', 'agy', 'opencode', 'kiro', 'qwen', 'gemini'];

test('E2 엔진 보임', async () => {
  await withSession(async session => {
    const record = (label, request, shown) => session.steps.push({
      step: label,
      request: session.normalizer.normalize(request, `${label}.request`),
      response: session.normalizer.normalize(shown, label),
    });

    // State settles after checks without running any engines in isolation.
    const checked = await session.raw({ kind: 'check-engine' });
    assert.equal(checked.error, undefined, `check-all: ${checked.error}`);
    const states = Object.fromEntries(Object.keys(checked.value.engines).sort().map(id => [id, checked.value.engines[id].state]));
    record('check-all', { kind: 'check-engine' }, { states });

    for (const engine of ENGINES) {
      const request = { kind: 'quick-setup', answers: { engine } };
      const response = await session.raw(request);
      const value = response.value;
      const shown = response.error !== undefined ? { error: response.error, ...(response.errorI18n ? { errorI18n: response.errorI18n } : {}) }
        : value && typeof value === 'object' && value.rejected ? { rejected: true, reason: value.reason ?? null, reasonI18n: value.reasonI18n ?? null, code: value.code ?? null }
          : { accepted: true };
      record(`quick-setup-${engine}`, request, shown);
    }

    await session.close();
    session.assertTimes();
    checkBaseline('E2-engines-visible', { steps: session.steps });
  });
});
