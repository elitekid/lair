// Choose an account on the same engine for a new chat, subchat, delegation or scheduled run.
// Switch only when the preferred account is blocked. To respect usage terms, never distribute work by remaining quota.
// Use only available limit data and the supplied now value without querying account status.
import type { EngineId, EngineInfo } from '../shared/contracts';
import type { StartChoiceReason } from '../shared/start-choice';
import type { ScopeModel } from './limit-scope';

// agy also reports regular logins as 'other'. Treat 'other' as metered only for Claude external provider logins.
export function meteredAuth(engine: EngineId, kind: NonNullable<EngineInfo['account']>['kind'] | undefined): boolean {
  return kind === 'api-key' || kind === 'bedrock' || (kind === 'other' && engine === 'claude');
}

export interface StartCandidate {
  /** Omitted for engine login. */
  account?: string;
  info: Pick<EngineInfo, 'state' | 'limitResetsAt' | 'limits' | 'models'>;
  /** Whether the user enabled credit spending for this account. */
  creditUse: boolean;
  /** Metered connection via API key, Bedrock or external provider. */
  metered: boolean;
  /** Preferred account (at most one). */
  preferred: boolean;
  /** Caller-confirmed unavailable state, such as login required or deletion in progress. */
  unusable?: boolean;
}

export type StartPickReason = StartChoiceReason;

export interface StartPickInput {
  engine: EngineId;
  model?: ScopeModel;
  /** Check effort only when explicitly specified. */
  effort?: string;
  /** Check speed only when explicitly specified. */
  speed?: string;
  candidates: StartCandidate[];
  /** Check limits even for a single candidate when another engine can take over. */
  checkSingleLimit?: boolean;
  /** Single-candidate selection flags (32768 enabled, 65536 no accounts, 131072 one account, 262144 engine login blocked). */
  single?: number;
  /** Start or send operation subject to account switching settings. */
  switchContext?: 32 | 96;
  /** Scheduled runs allow credit-enabled accounts with unknown balances. true requires a balance check. */
  creditsAllowed: boolean | 'schedule';
  now: number;
}

export interface StartPick {
  /** Selected account, omitted for engine login. If blocked, retain the preferred account or the first candidate if none is preferred. */
  account?: string;
  switched?: { fromAccount?: string; reason: StartPickReason; scope?: string; credit?: true };
  /** With no preference, selected a credit-enabled account at its limit. */
  credit?: true;
  /** All eligible candidates are blocked. */
  blocked?: true;
  /** Earliest unblock time in ISO format, only when blocked and known. */
  resetAt?: string;
  /** Only when blocked, the selected account's reason (model-limit and scope for a model-specific window). */
  blockedBy?: { reason: 'limit' | 'model-limit'; scope?: string };
  /** For a single candidate, retry with checkSingleLimit only if handoff is possible. */
  single?: true;
}

// The first header field gives the result offset. Row fields are attributes, selection index, decision, rank, time and scope.
export const RATING_HEADER = 14;
export const RATING_ROW = 6;
export interface RatingBuffer {
  data: Float64Array;
  step: number;
}
export interface StartVariant {
  input: StartPickInput;
  available?: boolean;
}
const EXCLUDED = 1;
const NO_MODEL = 2;
const LIMITED = 4;
const CREDIT = 16;
const LIMIT = 32;
const MODEL_LIMIT = 64;
const BLOCKED = LIMIT | MODEL_LIMIT;

interface RatingOptions {
  /** Check account limits for confirmed schedule targets even if the model disappears from the list. */
  fixedModel?: boolean;
  failedPreferred?: boolean;
}

type RateStartAccounts = (input: StartPickInput | readonly StartVariant[], plan: number, mode: number) => RatingBuffer;

// The UI imports only this signature. UI and native differential tests call it with independent inputs.
export let startLimit: (engine: EngineId, info: StartCandidate['info'], model: string, now: number) => ReturnType<typeof accountLimit>;

type Snapshot = (engine: EngineId, info: StartCandidate['info'], model: string, now: number) => Float64Array;
let rateStartAccounts: RateStartAccounts;
export function bindStartAccountRatings(rate: RateStartAccounts, snapshot: Snapshot): void {
  rateStartAccounts = rate;
  startLimit = (engine, info, model, now) => readLimit({ info, preferred: true, metered: false, creditUse: false },
    snapshot(engine, info, model, now));
}

interface SelectionOptions extends RatingOptions {
  /** Action guidance considers only per-model limits, ignoring explicit effort and speed. Preserve input order. */
  limited?: Map<string | undefined, StartCandidate>;
}

function scopeAt(candidate: StartCandidate, window: number): string | undefined {
  return window ? candidate.info.limits?.windows?.[window - 1]?.scope || undefined : undefined;
}

export function accountLimit(engine: EngineId, candidate: StartCandidate, model: string, now: number) {
  const { data } = rateStartAccounts({ engine, model: { id: model }, now, creditsAllowed: false, candidates: [candidate] }, -3, 1);
  return readLimit(candidate, data);
}

function readLimit(candidate: StartCandidate, data: Float64Array) {
  const base = data[0];
  const flags = data[base + 2];
  if (!(flags & BLOCKED)) return undefined;
  const reason: 'limit' | 'model-limit' = flags & MODEL_LIMIT ? 'model-limit' : 'limit';
  const reset = data[base + 4];
  return { reason, scope: flags & MODEL_LIMIT ? scopeAt(candidate, data[base + 5]) : undefined,
    resetAt: Number.isNaN(reset) ? undefined : reset };
}

export function fixedScheduleLimit(engine: EngineId, model: string, now: number, candidate: StartCandidate) {
  const { data } = rateStartAccounts({ engine, model: { id: model }, now, creditsAllowed: 'schedule', candidates: [candidate] }, -3, 1);
  const base = data[0];
  const flags = data[base + 2];
  if (!(flags & BLOCKED) || (flags & (EXCLUDED | CREDIT))) return undefined;
  const reason: 'limit' | 'model-limit' = flags & MODEL_LIMIT ? 'model-limit' : 'limit';
  const reset = data[base + 4];
  return {
    reason,
    scope: flags & MODEL_LIMIT ? scopeAt(candidate, data[base + 5]) : undefined,
    resetAt: Number.isNaN(reset) ? undefined : new Date(reset).toISOString(),
    limited: !!(flags & LIMITED),
  };
}

export function pickStartAccount(input: StartPickInput): StartPick {
  const { data } = rateStartAccounts(input, -4, 0);
  return readStartPick(input.candidates, false, undefined, data, data[0])!;
}

export function pickAvailableStartAccount(input: StartPickInput, options?: SelectionOptions): StartPick | undefined {
  const mode = (options?.fixedModel ? 1 : 0) | (options?.failedPreferred ? 2 : 0);
  const { data } = rateStartAccounts(input, -1, mode);
  return readStartPick(input.candidates, true, options?.limited, data, data[0]);
}

export function pickStartVariants(variants: StartVariant[]): (StartPick | undefined)[] {
  if (!variants.length) return [];
  if (variants.length === 1) {
    const { input, available } = variants[0];
    return [available ? pickAvailableStartAccount(input) : pickStartAccount(input)];
  }
  const { data } = rateStartAccounts(variants, -1, 0);
  const results = new Array<StartPick | undefined>(variants.length);
  for (let i = 0; i < variants.length; i++) {
    const { input, available } = variants[i];
    const base = data[i * RATING_HEADER];
    results[i] = readStartPick(input.candidates, !!available, undefined, data, base);
  }
  return results;
}

function readStartPick(candidates: StartCandidate[], requireAvailable: boolean,
  limited: SelectionOptions['limited'], out: Float64Array, base: number): StartPick | undefined {
  const preferredIndex = out[base + 1];
  const mine = preferredIndex < 0 ? undefined : candidates[preferredIndex];
  // With no preference, use the first candidate's reason when all are blocked, even if that candidate was excluded.
  const fallbackIndex = base + (preferredIndex < 0 ? 0 : preferredIndex * RATING_ROW);
  const fallbackFlags = out[fallbackIndex + 2];
  const resultCode = out[fallbackIndex + 3];
  if (resultCode === -5) return { single: true };
  if (resultCode === -3) return { account: mine!.account };
  if (limited) {
    for (let index = 0; index < candidates.length; index++) {
      if (out[base + index * RATING_ROW + 2] & LIMITED) limited.set(candidates[index].account, candidates[index]);
    }
  }
  if (resultCode === -4) return { account: mine!.account };
  const noModel = fallbackFlags & NO_MODEL;
  const fallbackReason = fallbackFlags & MODEL_LIMIT ? 'model-limit' : fallbackFlags & LIMIT ? 'limit' : undefined;
  const fallbackScope = fallbackFlags & MODEL_LIMIT ? scopeAt(mine ?? candidates[0], out[fallbackIndex + 5]) : undefined;
  if (resultCode < 0) {
    const account = (mine ?? candidates[0])?.account;
    if (resultCode === -1) return requireAvailable ? undefined : { account };
    const earliest = out[fallbackIndex + 4];
    const result: StartPick = { account, blocked: true };
    if (Number.isFinite(earliest)) result.resetAt = new Date(earliest).toISOString();
    if (fallbackReason) {
      result.blockedBy = fallbackScope ? { reason: fallbackReason, scope: fallbackScope } : { reason: fallbackReason };
    }

    return result;
  }
  const account = candidates[Math.floor(resultCode / 2)].account;
  const credit = resultCode % 2 === 1;
  if (!mine) return credit ? { account, credit: true } : { account };
  const reason: StartPickReason = noModel ? 'no-model' : fallbackReason!;
  const switched: NonNullable<StartPick['switched']> = { fromAccount: mine.account, reason };
  if (!noModel && fallbackScope) switched.scope = fallbackScope;
  if (credit) switched.credit = true;
  return { account, switched };
}
