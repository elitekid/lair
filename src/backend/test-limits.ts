// Development-only limit simulation exercises real backend account selection and all-blocked notices without consuming actual quotas.
// List engines separated by commas as in LAIR_NEXT_TEST_LIMITS="claude,codex+credits". Treat every startup candidate (engine login and additional accounts)
// as using 100% of the five-hour window with a reset in two hours. '+credits' simulates available credits. Always disabled for LAIR_NEXT_PACKAGED=1.
import type { EngineId, EngineInfo } from '../shared/contracts';

type LimitInfo = Pick<EngineInfo, 'state' | 'limitResetsAt' | 'limits' | 'models'>;

const RESET_MS = 2 * 3600_000;
let parsed: Map<string, { credits: boolean }> | undefined;

function testEngines(): Map<string, { credits: boolean }> {
  if (parsed) return parsed;
  parsed = new Map();
  const raw = process.env.LAIR_NEXT_PACKAGED === '1' ? '' : process.env.LAIR_NEXT_TEST_LIMITS ?? '';
  for (const part of raw.split(',').map(item => item.trim()).filter(Boolean)) {
    const [engine, flag] = part.split('+');
    parsed.set(engine, { credits: flag === 'credits' });
  }
  return parsed;
}

/** Return blocked limit information for simulated engines and the original information otherwise. */
export function withTestLimits<T extends LimitInfo>(engine: EngineId, info: T, now?: number): T {
  const test = testEngines().get(engine);
  if (!test) return info;
  if (now === undefined) now = Date.now();
  const resetsAt = new Date(Math.ceil((now + RESET_MS) / 60_000) * 60_000).toISOString();
  const checkedAt = new Date(now).toISOString();
  // Use usage-limit like a real capped account. Delegation checks (isLimitedNow) inspect this status instead of the window.
  return { ...info, state: 'usage-limit', limitResetsAt: resetsAt,
    limits: { windows: [{ id: 'five_hour', minutes: 300, usedPercent: 100, resetsAt, checkedAt }], checkedAt,
      ...(test.credits ? { credits: { hasCredits: true, unlimited: false, balance: '10' } } : {}) } };
}
