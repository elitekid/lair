// Without engine CLIs, check skills-list collection failures for three engines, an empty list and remote reads before and after caching.
// Check stale list errors for skill-read and skill-set-off, skills-off-list, skills-off-restore and validation failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// Replace the ISO timestamp at with <t> because harness normalization matches keys ending in At, _at or Time.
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

test('S1 스킬 목록', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    // Record like session.call after replacing at.
    const call = async (label, request, options) => {
      const response = await session.raw(request, options);
      session.steps.push({
        step: label,
        request: session.normalizer.normalize(request, `${label}.request`),
        response: session.normalizer.normalize(scrubAt(response), label),
      });
      return response;
    };

    // Remote requests fail before the first list read populates the cache.
    const emptyCache = await call('remote-list-cache-empty', { kind: 'skills-list' }, { remote: true });
    assert.notEqual(emptyCache.error, undefined);

    // Local collection fails for all three engines without CLIs and returns an empty list.
    const listed = must(await call('list', { kind: 'skills-list' }), 'list');
    assert.equal(typeof listed.listId, 'string');
    assert.deepStrictEqual(listed.skills, []);
    const refreshed = must(await call('list-refresh', { kind: 'skills-list', refresh: true }), 'list-refresh');
    assert.notEqual(refreshed.listId, listed.listId, '새로 읽으면 목록 번호가 바뀐다');
    must(await call('list-language-ko', { kind: 'skills-list', language: 'ko' }), 'list-language-ko');

    // Remote reads return the last cached list unless refresh requests a fresh read.
    const cached = must(await call('remote-list-cached', { kind: 'skills-list' }, { remote: true }), 'remote-list-cached');
    assert.equal(cached.cached, true);
    assert.equal(cached.cwd, undefined, '원격 사본에는 경로가 없다');

    // Reading or disabling a missing row or using a missing list ID yields a stale list error.
    const cases = [
      ['read-missing-id', { kind: 'skill-read', listId: refreshed.listId, id: 'no-such-skill' }],
      ['read-missing-list', { kind: 'skill-read', listId: 'no-such-list', id: 'no-such-skill' }],
      ['read-bad-list-id', { kind: 'skill-read', listId: 'bad id!', id: 'x' }],
      ['read-empty-id', { kind: 'skill-read', listId: refreshed.listId, id: '' }],
      ['read-number-id', { kind: 'skill-read', listId: refreshed.listId, id: 7 }],
      ['set-off-missing-id', { kind: 'skill-set-off', listId: refreshed.listId, id: 'no-such-skill', engine: 'claude', off: true }],
      ['set-off-missing-list', { kind: 'skill-set-off', listId: 'no-such-list', id: 'no-such-skill', engine: 'codex', off: false }],
      ['set-off-bad-engine', { kind: 'skill-set-off', listId: refreshed.listId, id: 'x', engine: 'gemini', off: true }],
      ['set-off-off-not-boolean', { kind: 'skill-set-off', listId: refreshed.listId, id: 'x', engine: 'claude', off: 'yes' }],
      ['set-off-bad-language', { kind: 'skill-set-off', listId: refreshed.listId, id: 'x', engine: 'claude', off: true, language: 'fr' }],
      // Skills disabled in Lair
      ['off-list', { kind: 'skills-off-list' }],
      ['off-restore-missing-key', { kind: 'skills-off-restore', engine: 'claude', key: 'no-such-key' }],
      ['off-restore-key-4096', { kind: 'skills-off-restore', engine: 'grok', key: 'k'.repeat(4096) }],
      ['off-restore-key-4097', { kind: 'skills-off-restore', engine: 'claude', key: 'k'.repeat(4097) }],
      ['off-restore-empty-key', { kind: 'skills-off-restore', engine: 'claude', key: '' }],
      ['off-restore-number-key', { kind: 'skills-off-restore', engine: 'claude', key: 5 }],
      ['off-restore-bad-engine', { kind: 'skills-off-restore', engine: 'gemini', key: 'x' }],
      ['off-restore-missing-engine', { kind: 'skills-off-restore', key: 'x' }],
      ['off-list-again', { kind: 'skills-off-list' }],
      // Validate list request inputs.
      ['list-bad-language', { kind: 'skills-list', language: 'fr' }],
      ['list-bad-project-id', { kind: 'skills-list', projectId: 'not-a-uuid' }],
      ['list-number-project-id', { kind: 'skills-list', projectId: 5 }],
      ['list-missing-project', { kind: 'skills-list', projectId: MISSING }],
      ['list-refresh-not-boolean', { kind: 'skills-list', refresh: 'yes' }],
    ];
    for (const [label, request] of cases) await call(label, request);

    const byLabel = Object.fromEntries(session.steps.map(step => [step.step, step.response]));
    assert.equal(byLabel['off-list'].value.length, 0);
    assert.notEqual(byLabel['read-missing-id'].error, undefined);

    await session.close();
    session.assertTimes();
    checkBaseline('S1-skills-list', { steps: session.steps });
  });
});
