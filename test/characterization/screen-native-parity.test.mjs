import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const file = new URL(`../../dist/documents/native/processes-${process.platform}-${process.arch}.node`, import.meta.url);

test('화면과 네이티브의 모델 조회 및 시작 한도 판정 일치', async t => {
  assert.ok(existsSync(file), `차등 시험에 필요한 네이티브 모듈이 없습니다. ${file.pathname}`);
  const screen = require('../../dist/char/screen-ratings.cjs');
  const native = require('../../dist/char/native-ratings.cjs');
  const api = native.processes();

  await t.test('직접 ID, 별칭, 저장 ID, 문맥과 계열의 모드별 우선순위', () => {
    const alias = { id: 'alias', resolvedModel: 'opus' };
    const opus = { id: 'opus' };
    const sonnet = { id: 'sonnet' };
    const cases = [
      [[], 'opus'],
      [[alias, opus], 'opus'],
      [[alias, { id: 'other', resolvedModel: 'opus' }], 'opus'],
      [[sonnet], 'claude-sonnet-5-5', 'sonnet'],
      [[{ id: 'new' }], 'old', 'new'],
      [[alias], 'opus[1m]'],
      [[alias, opus], 'opus[1M]'],
      [[opus, sonnet], 'opus[1m]', 'sonnet'],
      [[opus], 'opus[1m]', '', '', 'codex'],
      [[sonnet], 'old[1m]', '', 'sonnet'],
      [[opus], 'claude-opus-4-6'],
      [[opus], 'claude-opus-4-6[1m]'],
      [[opus], 'claude-opus-invalid'],
    ];
    for (const [models, id, fallback = '', baseFallback = '', engine = 'claude'] of cases) {
      const ids = models.map(item => item.id);
      const aliases = models.map(item => item.resolvedModel ?? '');
      for (const mode of [0, 1, 2, 3]) {
        assert.equal(screen.browserListedModelIndex(models, engine, id, fallback, baseFallback, mode),
          api.listedModelIndex(engine, id, ids, aliases, fallback, baseFallback, mode),
          JSON.stringify({ engine, models, id, mode, fallback, baseFallback }));
      }
    }
  });

  await t.test('계정과 모델의 차단 사유, 범위, 해제 시각', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    const at = minutes => new Date(now + minutes * 60_000).toISOString();
    const full = { id: 'weekly', usedPercent: 100, checkedAt: at(-1), resetsAt: at(60) };
    const scoped = { ...full, scope: 'Opus', resetsAt: at(120) };
    const ready = (...windows) => ({ state: 'ready', limits: { windows } });
    const cases = [
      ready(),
      ready({ ...full, usedPercent: 99 }),
      ready(full),
      ready(scoped),
      ready({ ...scoped, scope: 'Sonnet' }),
      ready(scoped, full),
      ready({ ...full, resetsAt: undefined }),
      ready({ ...scoped, resetsAt: undefined, checkedAt: at(-31) }),
      ready({ ...full, resetsAt: at(-1) }),
      ready({ ...full, resetsAt: at(0) }),
      { state: 'usage-limit' },
      { state: 'usage-limit', limitResetsAt: at(-1) },
      { state: 'usage-limit', limitResetsAt: at(30) },
      { ...ready(scoped), state: 'usage-limit', limitResetsAt: at(30) },
      { state: 'ready', limits: { windows: [full], credits: { hasCredits: true, unlimited: false } } },
      { state: 'ready', limits: { windows: [scoped], credits: { hasCredits: false, unlimited: true } } },
      { ...ready(scoped), models: [{ id: 'opus', label: 'Opus 4.6', resolvedModel: 'custom' }] },
      ready({ ...full, id: 'grok-free', minutes: 10, resetsAt: undefined }),
    ];
    for (const info of cases) {
      const model = info.models ? 'custom' : 'opus[1m]';
      const args = ['claude', info, model, now];
      assert.deepEqual(screen.browserStartLimit(...args), native.startLimit(...args), JSON.stringify(info));
    }
  });
});
