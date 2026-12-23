// Without engine CLIs, check skill-translate-plan targets and blocked codes and skill-translate-run cancellation, stale lists,
// missing descriptions (nothing) and validation. Exclude paths that invoke engines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// Replace ISO timestamps named at in skill lists and translation records with <t> because the harness skips them.
const scrubAt = (value) => {
  if (Array.isArray(value)) return value.map(scrubAt);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'at' && typeof item === 'string') {
        assert.match(item, ISO, 'at 은 ISO 시각이어야 해');
        out[key] = '<t>';
      } else out[key] = scrubAt(item);
    }
    return out;
  }
  return value;
};

test('S2 스킬 설명 번역', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      session.steps.push({
        step: label,
        request: session.normalizer.normalize(request, `${label}.request`),
        response: session.normalizer.normalize(scrubAt(response), label),
      });
      return response;
    };

    // Get the list ID despite collection failures and an empty list.
    const listed = must(await call('list', { kind: 'skills-list' }), 'list');
    const listId = listed.listId;
    assert.equal(typeof listId, 'string');
    assert.deepStrictEqual(listed.skills, []);

    // Record target and fingerprint or a blocked code depending on delegation settings and engine state.
    const planKo = must(await call('plan-ko', { kind: 'skill-translate-plan', listId, language: 'ko' }), 'plan-ko');
    must(await call('plan-en', { kind: 'skill-translate-plan', listId, language: 'en' }), 'plan-en');
    assert.equal(planKo.missing, 0, '빈 목록이라 번역할 설명이 없다');
    // Planning with a missing list ID returns missing 0 without an error.
    must(await call('plan-missing-list', { kind: 'skill-translate-plan', listId: 'no-such-list', language: 'ko' }), 'plan-missing-list');

    // Exercise cancellation, stale lists and missing descriptions before engine invocation.
    const stopped = must(await call('run-stop', { kind: 'skill-translate-run', listId, language: 'ko', stop: true }), 'run-stop');
    assert.equal(stopped.code, 'stopped');
    const stale = must(await call('run-missing-list', { kind: 'skill-translate-run', listId: 'no-such-list', language: 'ko' }), 'run-missing-list');
    assert.equal(stale.code, 'list-stale');
    const nothing = must(await call('run-nothing', { kind: 'skill-translate-run', listId, language: 'ko' }), 'run-nothing');
    assert.equal(nothing.code, 'nothing');
    must(await call('run-nothing-en', { kind: 'skill-translate-run', listId, language: 'en' }), 'run-nothing-en');
    // Validation drops malformed target and fingerprint fields and proceeds. No descriptions remain, so the result is nothing.
    must(await call('run-bad-target-engine', { kind: 'skill-translate-run', listId, language: 'ko', target: { engine: 'nope', model: 'm' } }), 'run-bad-target-engine');
    must(await call('run-long-fingerprint', { kind: 'skill-translate-run', listId, language: 'ko', fingerprint: 'f'.repeat(801) }), 'run-long-fingerprint');
    must(await call('run-with-target', { kind: 'skill-translate-run', listId, language: 'ko', target: { engine: 'claude', model: 'char-model' }, fingerprint: 'claude|char-model||' }), 'run-with-target');

    // Input rejections
    const cases = [
      ['plan-bad-language', { kind: 'skill-translate-plan', listId, language: 'fr' }],
      ['plan-no-language', { kind: 'skill-translate-plan', listId }],
      ['plan-bad-list-id', { kind: 'skill-translate-plan', listId: 'bad id!', language: 'ko' }],
      ['plan-list-id-65', { kind: 'skill-translate-plan', listId: 'a'.repeat(65), language: 'ko' }],
      ['plan-number-list-id', { kind: 'skill-translate-plan', listId: 5, language: 'ko' }],
      ['run-bad-language', { kind: 'skill-translate-run', listId, language: 'fr' }],
      ['run-no-language', { kind: 'skill-translate-run', listId }],
      ['run-bad-list-id', { kind: 'skill-translate-run', listId: '', language: 'ko' }],
      ['run-stop-not-boolean', { kind: 'skill-translate-run', listId, language: 'ko', stop: 'yes' }],
    ];
    for (const [label, request] of cases) await call(label, request);

    await session.close();
    session.assertTimes();
    checkBaseline('S2-skills-translate', { steps: session.steps });
  });
});
