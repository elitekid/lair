import { UPDATE_WHY_PARAMS } from '../shared/app-update';

// Generated Pruv table. native/build.mjs checks every combination.
const whyStep = '0000000011000002';
const whyArg = '00021111';

const MAX_DEPTH = 3;

/** Callers adapt their translation functions to this signature because each dictionary has a narrower key type. */
export type WhyText =(key: string, params?: Record<string, string>) => string;

/**
 * Validate the update helper's entire result file reason code (why) before translating it with the caller's dictionary.
 * Return undefined on any mismatch to avoid partial translations. The caller falls back to reason text for unknown or newer helper codes.
 */
export function updateWhyText(why: unknown, text: WhyText): string | undefined {
  const steps: { code: string; params: Record<string, string> }[] = [];
  for (;;) {
    if (typeof why !== 'object' || why === null || Array.isArray(why)) return undefined;
    const { code: recorded, args, inner } = why as { code?: unknown; args?: unknown; inner?: unknown };
    // Older Linux helpers also used sandboxMove for recovery failures and attached a nested reason only in that case.
    const code = recorded === 'sandboxMove' && inner !== undefined ? 'sandboxRestore' : recorded;
    const known = typeof code === 'string' && Object.hasOwn(UPDATE_WHY_PARAMS, code);
    const names: readonly string[] = known ? UPDATE_WHY_PARAMS[code as keyof typeof UPDATE_WHY_PARAMS] : [];
    const step = whyStep[Number(known) * 8 + Number(names.includes('r')) * 4 + Number(inner !== undefined) * 2 +
      Number(steps.length + 1 < MAX_DEPTH)];
    if (step === '0') return undefined;
    const params: Record<string, string> = {};
    for (const name of names) {
      const own = name !== 'r' && typeof args === 'object' && args !== null && !Array.isArray(args) && Object.hasOwn(args, name);
      const value = own ? (args as Record<string, unknown>)[name] : undefined;
      const action = whyArg[Number(name === 'r') * 4 + Number(own) * 2 + Number(typeof value === 'string')];
      if (action === '0') return undefined;
      if (action === '2') params[name] = value as string;
    }
    steps.push({ code: code as string, params });
    if (step === '1') break;
    why = inner;
  }
  let result: string | undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    const { code, params } = steps[i];
    if (result !== undefined) params.r = result;
    result = text(`settingsPanels.update.why.${code}`, params);
    if (result === undefined) return undefined;
  }
  return result;
}
