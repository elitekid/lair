import type { EngineCredits, EngineInfo, EngineLimits, EngineResetCredits, LimitWindow } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import { processes } from './process-native';

type RecordValue = Record<string, unknown>;

function object(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

const MAX_WINDOWS = 12;

function numeric(value: unknown): number {
  return typeof value === 'number' ? value : NaN;
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function booleanField(value: unknown): number {
  return typeof value === 'boolean' ? Number(value) : NaN;
}

// Avoid rebuilding reset time strings for repeated responses.
const resetTimes: number[] = [];
const resetStrings: string[] = [];

function iso(at: number, slot = MAX_WINDOWS + 3): string | undefined {
  if (Number.isNaN(at)) return undefined;
  if (resetTimes[slot] === at) return resetStrings[slot];
  const value = new Date(at).toISOString();
  resetTimes[slot] = at;
  resetStrings[slot] = value;
  return value;
}

/** Date and time parts in the specified zone. Unknown zones yield nothing. Omitted zone uses local time. */
function zoneFormat(zone: string | undefined): Intl.DateTimeFormat | undefined {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric' });
  } catch { return undefined; }
}

function wallClock(format: Intl.DateTimeFormat, at: number): number[] {
  const parts = new Map<string, number>();
  for (const part of format.formatToParts(at)) parts.set(part.type, Number(part.value));
  return ['year', 'month', 'day', 'hour', 'minute'].map(key => parts.get(key) ?? NaN);
}

// phase identifies the library operation requested by Pruv. Cache the zone and today's date for one response only.
function wallTime() {
  let zones: Map<string, { format: Intl.DateTimeFormat; today?: number[] }> | undefined;
  return (zone: string, phase: number, at: number) => {
    zones ??= new Map();
    let clock = zones.get(zone);
    if (!clock) {
      const format = zoneFormat(zone || undefined);
      if (!format) return [];
      clock = { format };
      zones.set(zone, clock);
    }
    if (phase === 1 && clock.today) return clock.today;
    const shown = wallClock(clock.format, at);
    if (phase === 3) return shown;
    return clock.today = shown;
  };
}

export function parseResetText(text: string, now = new Date()): string | undefined {
  return iso(processes().limitResetTime(text, now.getTime(), wallTime()));
}

const OUTPUT = 1 + MAX_WINDOWS * 7;

// Replace embedded newlines with NUL, which no valid token contains.
function token(value: string): string {
  return value.includes('\n') ? value.replaceAll('\n', '\0') : value;
}

// Accessors may reenter. Return borrowed arrays only after reconstructing the result.
const events: (Float64Array | undefined)[] = [];
const updates: (Float64Array | undefined)[] = [];
const USAGE_CLOCK = 1 + MAX_WINDOWS * 10;
let usageBuffer: Float64Array | undefined;
let usageText: string | undefined;
let agyBuffer: Float64Array | undefined;
let periodBuffer: Float64Array | undefined;

const windowIds = ['five_hour', 'seven_day', 'grok-period'];

// ID, minutes, utilization, reset time, display kind, scope length and display text length.
function unpack(numbers: Float64Array, text: string, checkedAt: string): LimitWindow[] {
  const windows = new Array<LimitWindow>(numbers[0]);
  for (let i = 1, j = 0, n = 0; n < windows.length; i += 7, n++) {
    const row: LimitWindow = { id: windowIds[numbers[i]], usedPercent: numbers[i+2], checkedAt };
    // Missing scope uses -1. A whitespace-only Claude scope is an empty string.
    const scopeLength = numbers[i+5];
    if (scopeLength >= 0) {
      row.scope = text.slice(j, j + scopeLength);
      j += scopeLength;
    }
    if (numbers[i+1]) row.minutes = numbers[i+1];
    const at = iso(numbers[i+3], n);
    if (at) row.resetsAt = at;
    const kind = numbers[i+4];
    if (kind === 3) row.resetsText = text.slice(j, j + numbers[i+6]);
    else if (kind === 1) {
      row.label = '월간';
      row.labelI18n = wire('wireEngine.limit.window.monthly');
    } else if (kind === 2) {
      row.label = '기간 모름';
      row.labelI18n = wire('wireEngine.limit.window.periodUnknown');
    } else if (kind === 4) {
      const label = text.slice(j, j + numbers[i+6]);
      if (label) row.label = label;
    }
    j += numbers[i+6];
    windows[n] = row;
  }
  return windows;
}

export function parseClaudeUsage(text: string, now = new Date()): LimitWindow[] {
  const checkedAt = checkedIso(now);
  const rows = usageBuffer ?? new Float64Array(USAGE_CLOCK + 1);
  const reuse = usageBuffer && usageText === text;
  usageBuffer = undefined;
  usageText = undefined;
  if (!reuse) processes().limitUsageWindowsInto(text, MAX_WINDOWS, now.getTime(), wallTime(), rows);
  const windows = new Array<LimitWindow>(rows[0]);
  for (let i = 0, p = 1; i < windows.length; i++, p += 10) {
    const row: LimitWindow = { id: windowIds[rows[p]], usedPercent: rows[p+2], checkedAt, minutes: rows[p+1] };
    if (rows[p+4] >= 0) row.scope = text.slice(rows[p+4], rows[p+5]);
    const at = iso(rows[p+3], i);
    if (at) row.resetsAt = at;
    else if (rows[p+6] >= 0) row.resetsText = text.slice(rows[p+6], rows[p+7]);
    windows[i] = row;
  }
  // Reuse tables for identical input only if they needed neither the zone nor today's date.
  usageText = !rows[USAGE_CLOCK] && text.length <= 20_000 ? text : undefined;
  usageBuffer = rows;
  return windows;
}

export function claudeEventWindows(value: unknown, now = new Date()): LimitWindow[] {
  const checkedAt = checkedIso(now);
  const entries = object(value);
  const keys = Object.keys(entries ?? {});
  const size = keys.length;
  const rows = events[size] ?? new Float64Array(OUTPUT + size * 2);
  if (size <= 64) events[size] = undefined;
  let fields = '';
  for (let i = 0; i < keys.length; i++) {
    const entry = object(entries?.[keys[i]]);
    fields += token(keys[i]) + '\n';
    rows[OUTPUT+2*i] = numeric(entry?.utilization);
    rows[OUTPUT+2*i+1] = numeric(entry?.resetsAt);
  }
  const text = processes().limitEventWindowsInto(fields, rows, size * 2);
  const windows = unpack(rows, text, checkedAt);
  if (size <= 64) events[size] = rows;
  return windows;
}

const codexIds = ['primary', 'secondary'];

function codexWindow(rows: Float64Array, i: number, checkedAt: string): LimitWindow | undefined {
  const usedPercent = rows[3*i];
  if (Number.isNaN(usedPercent)) return undefined;
  const row: LimitWindow = { id: codexIds[i], usedPercent, checkedAt };
  if (rows[3*i+2]) row.minutes = rows[3*i+2];
  const at = iso(rows[3*i+1], MAX_WINDOWS + i);
  if (at) row.resetsAt = at;
  return row;
}

// Queries include reset credits alongside rateLimits. Events carry only the snapshot.
export function codexLimitUpdate(snapshot: RecordValue, resetValue?: unknown, now = new Date()) {
  const reset = object(resetValue);
  const items = Array.isArray(reset?.credits) ? reset.credits : undefined;
  const count = items?.length ?? 0;
  const rows = updates[count] ?? new Float64Array(10 + count * 2);
  if (count <= 64) updates[count] = undefined;
  for (let i = 0; i < 2; i++) {
    const entry = object(snapshot[codexIds[i]]);
    rows[3*i] = numeric(entry?.usedPercent);
    rows[3*i+1] = numeric(entry?.resetsAt);
    rows[3*i+2] = numeric(entry?.windowDurationMins);
  }
  const credit = object(snapshot.credits);
  rows[6] = booleanField(credit?.hasCredits);
  rows[7] = booleanField(credit?.unlimited);
  rows[8] = numeric(reset?.availableCount);
  let fields = stringField(credit?.balance);
  rows[9] = fields.length;
  if (count) fields += '\n';
  // Serialize the two repeated pairs only once. Native code checks validity.
  let firstStatus: string | undefined, firstType: string | undefined;
  let secondStatus: string | undefined, secondType: string | undefined;
  for (let i = 0; i < count; i++) {
    const item = object(items![i]);
    const status = stringField(item?.status);
    const type = stringField(item?.resetType);
    let slot: number;
    if (status === firstStatus && type === firstType) slot = 2;
    else if (status === secondStatus && type === secondType) slot = 3;
    else {
      fields += token(status) + '\n' + token(type) + '\n';
      if (firstStatus === undefined) {
        firstStatus = status;
        firstType = type;
        slot = 4;
      } else {
        secondStatus = status;
        secondType = type;
        slot = 5;
      }
    }
    rows[10+2*i] = slot;
    // Combining with undefined as in item?.expiresAt boxes each large timestamp.
    rows[11+2*i] = NaN;
    if (item) {
      const expiresAt = item.expiresAt;
      if (typeof expiresAt === 'number') rows[11+2*i] = expiresAt;
    }
  }
  const balance = processes().limitCodexUpdateInto(rows, rows.length, fields);
  const checkedAt = checkedIso(now);
  const primary = codexWindow(rows, 0, checkedAt);
  const secondary = codexWindow(rows, 1, checkedAt);
  // Pushing into an empty array allocates 17 slots.
  const windows = primary ? secondary ? [primary, secondary] : [primary] : secondary ? [secondary] : [];
  const credits: EngineCredits | undefined = balance == null ? undefined : { hasCredits: !!rows[6], unlimited: !!rows[7] };
  if (credits && balance) credits.balance = balance;
  const earliestExpiresAt = iso(rows[9], MAX_WINDOWS + 2);
  const resetCredits: EngineResetCredits | undefined = Number.isNaN(rows[8]) ? undefined : { available: rows[8] };
  if (resetCredits && earliestExpiresAt) resetCredits.earliestExpiresAt = earliestExpiresAt;
  if (count <= 64) updates[count] = rows;
  return { windows, credits, resetCredits };
}

let lastCheckedMs = NaN;
let lastCheckedIso = '';

function checkedIso(now: Date | number): string {
  if (typeof now === 'number') return now === lastCheckedMs ? lastCheckedIso : checkedIso(new Date(now));
  if (now.getTime !== Date.prototype.getTime || now.toISOString !== Date.prototype.toISOString) return now.toISOString();
  const ms = now.getTime();
  if (ms === lastCheckedMs) return lastCheckedIso;
  const iso = now.toISOString();
  lastCheckedMs = ms;
  lastCheckedIso = iso;
  return iso;
}

export { REQUEST_ONLY_WINDOW_IDS } from '../logic/limit-now';

/** Full queries replace all engine windows except unexpired request-only ones. Mid-request events replace only supplied windows. */
export function mergeLimits(previous: EngineLimits | undefined, windows: LimitWindow[], full: boolean, now = new Date()): EngineLimits {
  return mergeLimitEvent(previous, windows, full, now).limits;
}

export function mergeLimitEvent(previous: EngineLimits | undefined, windows: LimitWindow[], full: boolean,
  now: Date | number = Date.now(), clearMode = 0): { limits: EngineLimits; liveEvidence: boolean } {
  return mergeWindowData(previous, windows, full, now, clearMode);
}

let actions: Float64Array | undefined;
function fieldActions(): Float64Array {
  if (actions) return actions;
  const rows = new Float64Array(12);
  if (processes().limitInspectWindowsInto('', rows, rows.length, 0, -2) !== rows.length) {
    throw new Error('processes.limitInspectWindowsInto invalid input');
  }
  return actions = rows;
}

function mergedLimits(previous: EngineLimits | undefined, windows: LimitWindow[], now: Date | number, replaceCredits: boolean): EngineLimits {
  if (!previous) return { windows, checkedAt: checkedIso(now) };
  const hasError = 'error' in previous || 'errorI18n' in previous;
  const present = replaceCredits && !hasError && ('credits' in previous || 'resetCredits' in previous);
  const action = fieldActions()[Number(replaceCredits) + 2 * Number(hasError) + 4 * Number(present)];
  let limits: EngineLimits;
  if (action === 2) {
    const { error: _error, errorI18n: _errorI18n, credits: _credits, resetCredits: _resetCredits, ...rest } = previous;
    limits = rest;
  } else if (action === 1) {
    const { error: _error, errorI18n: _errorI18n, ...rest } = previous;
    limits = rest;
  } else {
    return { ...previous, windows, checkedAt: checkedIso(now) };
  }
  limits.windows = windows;
  limits.checkedAt = checkedIso(now);
  return limits;
}

// Like allowedResults, a new window array signals a new version. Queries always produce independent results.
let nextWindowRevision = 1;
const windowRevisions = new WeakMap<LimitWindow[], number>();
function windowRevision(windows?: LimitWindow[]): number {
  if (!windows) return 0;
  let revision = windowRevisions.get(windows);
  if (revision === undefined) {
    revision = nextWindowRevision++;
    windowRevisions.set(windows, revision);
  }
  return revision;
}

function planBuffers(size: number, retain: boolean) {
  return {
    scopes: new Array<string>(size),
    stamps: new Array<string>(size),
    meta: new Float64Array(size * 5),
    ids: new Array<string>(size),
    fields: new Array<LimitWindow>(retain ? size : 0),
    evidence: new Float64Array(size * 4),
    plan: new Float64Array(MAX_WINDOWS + 3),
    incomingRevision: -1, priorRevision: -1, windows: undefined as LimitWindow[] | undefined,
    added: 0, full: false, clearMode: 0, at: NaN, used: 0,
  };
}

// Keep one set per aggregate. Events reuse both decision columns and the last merged array.
const plans = new Array<ReturnType<typeof planBuffers> | undefined>(MAX_WINDOWS * 2 + 1);

function mergeWindowData(previous: EngineLimits | undefined, incoming: LimitWindow[], full: boolean, now: Date | number, clearMode: number):
  { limits: EngineLimits; liveEvidence: boolean };
function mergeWindowData(previous: EngineLimits | undefined, incoming: LimitWindow[], full: boolean, now: Date | number, clearMode: number,
  query: EngineInfo): { limits: EngineLimits; state: EngineInfo['state'] };
function mergeWindowData(previous: EngineLimits | undefined, incoming: LimitWindow[], full: boolean, now: Date | number, clearMode: number,
  query?: EngineInfo) {
  const prior = previous?.windows;
  const added = Math.min(incoming.length, MAX_WINDOWS);
  const size = added + (prior?.length ?? 0);
  // Prevent buffer reuse on accessor reentry from input reading through original window reconstruction. Discard on exception.
  let retain = size < plans.length;
  const batch = (retain ? plans[size] : undefined) ?? planBuffers(size, retain);
  if (retain) plans[size] = undefined;
  const { scopes, stamps, meta, ids, fields, evidence, plan } = batch;
  let same = batch.used > 0 && batch.added === added && batch.full === full && batch.clearMode === clearMode;
  const at = typeof now === 'number' ? now : now.getTime();
  const incomingRevision = !query && retain ? windowRevision(incoming) : -1;
  const priorRevision = !query && retain ? windowRevision(prior) : -1;
  const sameIncoming = incomingRevision >= 0 && incomingRevision === batch.incomingRevision && added === batch.added;
  const samePrior = priorRevision >= 0 && priorRevision === batch.priorRevision && added === batch.added;
  const validTime = at === batch.at || (at > batch.at && at < plan[2]);
  if (same && sameIncoming && samePrior && validTime && batch.windows) {
    const limits = mergedLimits(previous, batch.windows, now, false);
    plans[size] = batch;
    return { limits, liveEvidence: plan[1] === 1 };
  }
  // Skip repacking time, usage and scope when Pruv selects all new windows unchanged for a query.
  if (query && same && plan[1] < 0) {
    if (plan[1] === -2) {
      for (let i = 0; i < size; i++) {
        if (ids[i] !== (i < added ? incoming[i] : prior![i - added]).id) {
          same = false;
          break;
        }
      }
    }
    if (same) {
      const limits = mergedLimits(previous, incoming.slice(0, added), now, true);
      const state = plan[0] === 1 ? 'ready' as const : query.state;
      plans[size] = batch;
      return { limits, state };
    }
  }
  // Even old windows displaced by the cap matter when detecting loss of request-only evidence.
  const end = samePrior ? added : size;
  for (let i = sameIncoming ? added : 0; i < end; i++) {
    const window = i < added ? incoming[i] : prior![i - added];
    const { id, scope, minutes, usedPercent } = window;
    const old = fields[i];
    const sameKey = old && old.id === id && old.scope === scope;
    const sample = sameKey ? old : { id, scope, checkedAt: '', minutes, usedPercent };
    const checkedAt = window.checkedAt;
    const offset = i * 4;
    const sameCheck = sameKey && old.checkedAt === checkedAt;
    if (sameCheck && old.minutes === minutes && old.usedPercent === usedPercent) continue;

    same = false;
    if (!sameKey) {
      ids[i] = id;
      scopes[i] = scope?.toLowerCase() ?? '';
      meta[i * 5] = typeof id === 'string' ? id.length : NaN;
      meta[i * 5 + 1] = scope === undefined ? 0 : typeof scope === 'string' ? scope.length : NaN;
    }
    if (!sameCheck) evidence[offset + 1] = Date.parse(checkedAt);
    evidence[offset + 2] = typeof minutes === 'number' ? minutes : NaN;
    evidence[offset + 3] = usedPercent;
    stamps[i] = stringField(checkedAt);
    meta[i * 5 + 2] = evidence[offset + 1];
    meta[i * 5 + 3] = minutes === undefined ? 0 : numeric(minutes);
    meta[i * 5 + 4] = numeric(usedPercent);
    if (retain) {
      sample.checkedAt = checkedAt;
      sample.minutes = minutes;
      sample.usedPercent = usedPercent;
      fields[i] = sample;
    }
  }
  if (!same || !validTime) {
    const result = processes().limitMergeInto(ids, scopes, stamps, meta, evidence, added, full, at, clearMode, plan);
    if (result < 0) retain = false;
    const used = Math.abs(result);
    if (!Number.isInteger(used) || used < 3 || used > plan.length || used > size + 3) {
      throw new Error('processes.limitWindowPlanInto invalid input');
    }
    batch.used = used;
    batch.added = added;
    batch.full = full;
    batch.clearMode = clearMode;
  }
  batch.at = at;
  const windows = new Array<LimitWindow>(batch.used - 3);
  for (let i = 3; i < batch.used; i++) {
    const index = plan[i];
    windows[i - 3] = index < added ? incoming[index] : prior![index - added];
  }
  const limits = mergedLimits(previous, windows, now, !!query);
  const liveEvidence = plan[1] === 1;
  if (retain) {
    batch.incomingRevision = incomingRevision;
    batch.priorRevision = priorRevision;
    batch.windows = query ? undefined : windows;
    plans[size] = batch;
  }
  if (!query) return { limits, liveEvidence };
  return { limits, state: plan[0] === 1 ? 'ready' : query.state };
}

/**
 * Apply full query limits and status. If usage-limit had no release time and depended solely on request-only windows removed
 * by the query after expiry, set ready to match isLimitedNow's earlier release. Preserve all other states.
 */
export function queriedLimitsInfo(info: EngineInfo, windows: LimitWindow[], credits?: EngineCredits, resetCredits?: EngineResetCredits, now = new Date()): Pick<EngineInfo, 'limits' | 'state'> {
  // Full queries replace credits and reset credits entirely. Clear omitted values because older Codex versions lack them.
  const mode = fieldActions()[8 + Number(info.state === 'usage-limit') + 2 * Number(!!info.limitResetsAt)];
  const result = mergeWindowData(info.limits, windows, true, now, mode, info);
  if (credits) result.limits.credits = credits;
  if (resetCredits) result.limits.resetCredits = resetCredits;
  return result;
}

function inspection(size: number) {
  return {
    rows: new Float64Array(2 + size * 4),
    stamps: new Array<string>(size),
    fields: new Array<Pick<LimitWindow, 'id' | 'checkedAt' | 'minutes' | 'usedPercent'>>(size),
    ids: '', at: NaN, mode: -1, used: 0, retain: false, flags: 0, idsOnly: false,
  };
}

const checks: (ReturnType<typeof inspection> | undefined)[] = [];
const allowed: typeof checks = [];

/** Previous decision when Pruv needs only the ID, or -1 if reevaluation is required. */
function knownFlags(first: LimitWindow[] | undefined, second: LimitWindow[] | undefined, now: number, mode: number): number {
  const count = first?.length ?? 0;
  const size = count + (first === second ? 0 : second?.length ?? 0);
  const saved = checks[size];
  if (!saved?.idsOnly || saved.mode !== mode || !(now >= saved.at && now < saved.rows[1])) return -1;
  const known = saved.fields;
  for (let i = 0; i < count; i++) if (first![i].id !== known[i].id) return -1;
  for (let i = count; i < size; i++) if (second![i - count].id !== known[i].id) return -1;
  return saved.flags;
}

// Retain no original input. Reevaluate even identical values on clock rollback or at Pruv's deadline.
function inspectWindows(pool: typeof checks, first: LimitWindow[] | undefined, second: LimitWindow[] | undefined, now: number, mode: number) {
  const count = first?.length ?? 0;
  const size = count + (first === second ? 0 : second?.length ?? 0);
  const saved = pool[size];
  let same = saved !== undefined && saved.mode === mode && now >= saved.at && now < saved.rows[1];
  let retain = size <= MAX_WINDOWS * 2;
  const batch = saved ?? inspection(size);
  if (retain) pool[size] = undefined;
  const { rows, fields } = batch;
  let changedIds = false;
  for (let i = 0; i < size; i++) {
    const window = i < count ? first![i] : second![i - count];
    const { id, checkedAt, minutes, usedPercent } = window;
    const old = fields[i];
    if (old && old.id === id && old.checkedAt === checkedAt && old.minutes === minutes && old.usedPercent === usedPercent) continue;
    same = false;
    const offset = 2 + size + i * 3;
    if (!old || old.id !== id) changedIds = true;
    if (!old || old.checkedAt !== checkedAt) rows[offset] = Date.parse(checkedAt);
    rows[offset+1] = numeric(minutes);
    rows[offset+2] = usedPercent;
    if (old) {
      old.id = id;
      old.checkedAt = checkedAt;
      old.minutes = minutes;
      old.usedPercent = usedPercent;
    } else fields[i] = { id, checkedAt, minutes, usedPercent };
    batch.stamps[i] = stringField(checkedAt);
  }
  if (!same) {
    if (changedIds) {
      let ids = '';
      for (let i = 0; i < size; i++) ids += token(fields[i].id) + '\n';
      batch.ids = ids;
    }
    if (retain) {
      for (let i = 0; i < size; i++) {
        const { id, minutes, usedPercent } = fields[i];
        rows[i + 2] = typeof usedPercent === 'number' && (minutes === undefined || typeof minutes === 'number') ? id.length : NaN;
      }
    }
    const signed = processes().limitInspectWindowsInto(batch.ids, rows, rows.length, now, mode, retain ? batch.stamps : undefined);
    const used = Math.abs(signed);
    if (signed < 0) retain = false;
    if (used < 2 || used > size + 2) throw new Error('processes.limitInspectWindowsInto invalid input');
    batch.mode = mode;
    batch.used = used;
    batch.at = now;
    batch.flags = rows[0] | 0;
    batch.idsOnly = rows[2] === -1;
  }
  batch.retain = retain;
  if (retain && pool === checks) pool[size] = batch;
  return batch;
}

function filteredLimits(limits: EngineLimits | undefined, batch: ReturnType<typeof inspection>) {
  const count = batch.used - 2;
  let result = limits;
  if (limits && count !== limits.windows.length) {
    const kept = new Array<LimitWindow>(count);
    for (let i = 0; i < count; i++) kept[i] = limits.windows[batch.rows[i+2]];
    result = { ...limits, windows: kept };
  }
  if (batch.retain) allowed[batch.fields.length] = batch;
  return result;
}

// Window arrays are immutable. Reuse the decision for the same array until Pruv's reevaluation time.
type Allowed = { limits: EngineLimits | undefined; liveEvidence: boolean };
const allowedResults = new WeakMap<LimitWindow[], { source: EngineLimits; mode: number; at: number; until: number; result: Allowed }>();

export function allowedLimits(limits: EngineLimits | undefined, limited: boolean, now = Date.now()): Allowed {
  const mode = limited ? 1 : 0;
  const cached = limits && allowedResults.get(limits.windows);
  if (cached && cached.source === limits && cached.mode === mode && now >= cached.at && now < cached.until) return cached.result;
  const batch = inspectWindows(allowed, limits?.windows, undefined, now, mode);
  const result = { limits: filteredLimits(limits, batch), liveEvidence: !!(batch.rows[0] & 1) };
  if (limits) allowedResults.set(limits.windows, { source: limits, mode, at: now, until: batch.rows[1], result });
  return result;
}

/** Merge earlier query metadata for the default engine. Use new limits directly for accounts. */
export function checkedLimitsInfo(info: EngineInfo, previous: EngineLimits | undefined, engine: boolean, now = Date.now()): EngineInfo {
  const current = info.limits;
  const ready = info.state === 'ready';
  const mode = 2 | (current ? 4 : 0) | (previous ? 8 : 0) | (engine ? 16 : 0) | (ready ? 32 : 0)
    | (current?.credits ? 2048 : 0) | (current?.resetCredits ? 4096 : 0);
  const first = ready ? previous?.windows : undefined;
  const second = ready ? current?.windows : undefined;
  let flags = knownFlags(first, second, now, mode);
  if (flags < 0) flags = inspectWindows(checks, first, second, now, mode).flags;
  if (!flags) return info;
  const state = flags & 1 ? 'usage-limit' : info.state;
  if (flags & 2) return { ...info, limits: previous, state };
  if ((flags & 4) && current) {
    const merged = { ...previous, ...current };
    if (!('error' in merged || 'credits' in merged || 'resetCredits' in merged || (flags & 24))) {
      return { ...info, limits: merged, state };
    }
    const { error: _error, credits: _credits, resetCredits: _resetCredits, ...limits } = merged;
    const result: EngineLimits = limits;
    if (flags & 8) result.credits = current.credits;
    if (flags & 16) result.resetCredits = current.resetCredits;
    return { ...info, limits: result, state };
  }
  return { ...info, state };
}

const grokRow = new Float64Array(2);
let lastGrokText: string | undefined;
let grokFound = false;

/**
 * Parse Grok's free 24-hour rolling window only if the error contains both `rolling N-hour window` and
 * `(actual/limit): A/B`. Otherwise produce nothing, never zero or an estimate. Set neither a release time nor a model restriction.
 */
export function grokLimitTextWindows(text: string, now = new Date()): LimitWindow[] {
  if (text !== lastGrokText) {
    grokFound = processes().limitGrokTextInto(text, grokRow);
    lastGrokText = text.length <= 8192 ? text : undefined;
  }
  if (!grokFound) return [];
  const minutes = grokRow[0], usedPercent = grokRow[1];
  return [{ id: 'grok-free', usedPercent, checkedAt: checkedIso(now), ...(minutes ? { minutes } : {}) }];
}

export function grokBillingWindows(value: unknown, now = new Date()): LimitWindow[] {
  const config = object(object(value)?.config);
  const period = object(config?.currentPeriod);
  const rows = periodBuffer ?? new Float64Array(8);
  periodBuffer = undefined;
  const text = processes().limitGrokPeriodInto(numeric(config?.creditUsagePercent), stringField(period?.type),
    Date.parse(stringField(period?.end)), rows);
  if (!rows[0]) throw new WireError(wire('wireEngine.limit.grokUsageMissing'), '사용량 모름 · 응답에 사용 비율 없음');
  const windows = unpack(rows, text, checkedIso(now));
  periodBuffer = rows;
  return windows;
}

export function agyUsageWindows(value: unknown, now = new Date()): LimitWindow[] {
  const response = object(value);
  const command = object(response?.command);
  const groups = object(command?.data)?.groups;
  let fields = '';
  let rows = agyBuffer ?? new Float64Array(OUTPUT + 24);
  agyBuffer = undefined;
  let used = OUTPUT;
  if (Array.isArray(groups)) {
    for (const raw of groups) {
      const group = object(raw);
      if (!Array.isArray(group?.buckets)) continue;
      for (const item of group.buckets) {
        const bucket = object(item);
        const name = stringField(group.name);
        fields += name + '\n' + token(stringField(bucket?.window)) + '\n';
        if (used === rows.length) {
          const larger = new Float64Array(OUTPUT + (used - OUTPUT) * 2);
          larger.set(rows);
          rows = larger;
        }
        rows[used++] = numeric(bucket?.remaining_fraction);
        rows[used++] = Date.parse(stringField(bucket?.reset_time));
        rows[used++] = name.length;
      }
    }
  }
  fields = token(stringField(response?.status)) + '\n' + token(stringField(command?.name)) + '\n' + fields;
  const text = processes().limitAgyWindowsInto(fields, rows, rows.length, used - OUTPUT);
  if (!rows[0]) throw new WireError(wire('wireEngine.limit.agyQuotaMissing'), '사용량 모름 · agy 한도 출력을 읽지 못함');
  const windows = unpack(rows, text, checkedIso(now));
  if (rows.length <= OUTPUT + 384) agyBuffer = rows;
  return windows;
}
