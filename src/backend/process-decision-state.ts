import type { StartChoiceAccount } from '../shared/start-choice';
import { LIMIT_REFRESH_MS, REQUEST_ONLY_WINDOW_IDS } from '../logic/limit-now';
import { RATING_HEADER as HEADER, RATING_ROW as ROW, type RatingBuffer, type StartCandidate, type StartPickInput, type StartVariant } from '../logic/start-pick';
import type { EngineId, EngineModel, RecoverySettings, Turn, TurnRecovery } from '../shared/contracts';
import { STORED_MODEL_FALLBACKS } from '../shared/engine-model';
import { processes } from './process-native';
import type { ProcessDecisions } from './process-native-accounts';

let handle: ProcessDecisions | undefined;
const empty = new Float64Array(0);
const field = (s = '') => Buffer.byteLength(s) + ':' + s;
function state(): ProcessDecisions {
  if (handle) return handle;
  const api = new (processes().ProcessDecisions)();
  api.replace(0, field() + field(), empty);
  api.replace(1, Object.entries(STORED_MODEL_FALLBACKS).flat().map(field).join(''), empty);
  api.replace(2, '', empty);
  api.replace(3, REQUEST_ONLY_WINDOW_IDS.map(field).join(''), empty);
  return handle = api;
}

let revision = 0;
// Conversation account rows confirmed ineligible for switching. Clear when the table changes.
let idleRow: Entry | undefined;

function tableChanged(): void {
  revision++;
  idleRow = undefined;
}
let next = 4;
const free: number[] = [];
function allocate(): number { return free.pop() ?? next++; }
function release(slot: number): void {
  state().replace(slot, '', empty);
  free.push(slot);
}

// Register strings only on first encounter in a request. Never reclaim IDs during a call.
const tokens = new Map<string, number>();
let tokenEpoch = 0;
let tokenSlots = new Float64Array(32);
let pending = '';
let pendingCount = 0;
function beginRequest(): void {
  if (tokens.size <= 4096) return;
  // Overwrite reclaimed IDs on the next registration.
  for (const index of tokens.values()) free.push(index);
  tokens.clear();
  tokenEpoch++;
  tableChanged();
}
function requestToken(s = ''): number {
  if (!s) return 0;
  const known = tokens.get(s);
  if (known !== undefined) return known;
  const index = allocate();
  queueFields(index, field(s) + field(s.toLowerCase()));
  tokens.set(s, index);
  return index;
}
function queueFields(index: number, fields: string): void {
  if (pendingCount === tokenSlots.length) {
    const larger = new Float64Array(pendingCount * 2);
    larger.set(tokenSlots);
    tokenSlots = larger;
  }
  tokenSlots[pendingCount++] = index;
  pending += field(fields);
}
function flushTokens(): void {
  if (!pendingCount) return;
  state().replaceTokens(tokenSlots, pending, pendingCount);
  pending = '';
  pendingCount = 0;
}
function runDecisions(data: Float64Array, groups: number, skip: number, output: number): number {
  if (!pendingCount) return state().decide(data, groups, skip);
  if (output + pendingCount > data.length) {
    flushTokens();
    return state().decide(data, groups, skip);
  }
  for (let i = 0; i < pendingCount; i++) data[output + i] = tokenSlots[i];
  const step = state().decideFresh(data, groups, skip, pending, pendingCount, output);
  pending = '';
  pendingCount = 0;
  return step;
}
function token(s = ''): number {
  const index = requestToken(s);
  flushTokens();
  return index;
}

interface ModelSlot { index: number; owners: number; source: readonly unknown[]; version?: string; last?: { id: string; result: number; mode?: number; engine?: string } }
interface Entry { identity?: StartChoiceAccount; engine: EngineId; index: number; attributes: number; position: number; info?: StartCandidate['info']; account?: string; models?: ModelSlot }
const registered = new WeakMap<readonly unknown[], ModelSlot>();
function releaseModels(slot: ModelSlot): void {
  if (--slot.owners) return;
  if (registered.get(slot.source) === slot) registered.delete(slot.source);
  release(slot.index);
}
function storeModels(previous: ModelSlot | undefined, source: readonly unknown[], text: string, version?: string): ModelSlot {
  if (previous) releaseModels(previous);
  const slot = { index: allocate(), owners: 1, source, version };
  state().replace(slot.index, text + field(version), empty);
  registered.set(source, slot);
  return slot;
}
// Keep only IDs in canonical order. Replace the array on account changes to preserve ordering for ongoing recovery.
const orderByEngine = new Map<EngineId, Entry[]>();
const orderedSlots = new Map<EngineId, Float64Array>();
function setOrder(engine: EngineId, rows: Entry[]): void {
  const slots = new Float64Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    rows[i].position = i;
    slots[i] = rows[i].index * 8;
  }
  scheduleRows.delete(engine);
  orderByEngine.set(engine, rows);
  orderedSlots.set(engine, slots);
}
const slotAccounts: (Entry | undefined)[] = [];
const accounts = new Map<EngineId, Map<string | undefined, Entry>>();
function entry(engine: EngineId, account?: string): Entry {
  const row = accounts.get(engine)?.get(account);
  if (!row) throw new Error('missing decision account slot');
  return row;
}

function modelText(models: readonly EngineModel[]): string {
  let text = '';
  for (const model of models) {
    const named = model.labelI18n?.key === 'wireEngine.model.defaultNamed' ? model.labelI18n.args?.name : undefined;
    text += field(model.id) + field(model.resolvedModel) + field(model.label?.toLowerCase())
      + field(typeof named === 'string' ? '+' + named.toLowerCase() : '')
      + field(model.efforts ? '+' + model.efforts.map(item => field(item.value)).join('') : '')
      + field(model.speeds ? '+' + model.speeds.map(item => field(item.id)).join('') : '');
  }
  return text;
}

export interface DecisionAccount extends Omit<StartCandidate, 'preferred'> {
  name?: string;
  engine: EngineId;
  version?: string;
}

export function replaceDecisionAccounts(rows: readonly DecisionAccount[]): void {
  for (const [engine, list] of accounts) {
    for (const account of list.keys()) removeDecisionAccount(engine, account);
  }
  for (const row of rows) updateDecisionAccount(row);
}

export function updateDecisionAccount(row: DecisionAccount): void {
  const { engine, account, info } = row;
  let list = accounts.get(engine);
  if (!list) accounts.set(engine, list = new Map());
  let target = list.get(account);
  if (!target) {
    list.set(account, target = { engine, index: allocate(), account, attributes: 0, position: 0 });
    slotAccounts[target.index] = target;
    const order = orderByEngine.get(engine) ?? [];
    setOrder(engine, account === undefined ? [target, ...order] : [...order, target]);
  }
  const attributes = writeAccount(target.index, row);
  if ((target.attributes ^ attributes) & 1) scheduleRows.delete(engine);
  target.attributes = attributes;
  creditEngines.set(engine, !!(attributes & 512));
  target.info = info;
  target.identity = account === undefined ? {} : { id: account };
  if (row.name) target.identity.name = row.name;
  if (target.models?.source !== info.models || target.models?.version !== row.version) {
    replaceDecisionModels(engine, account, info.models, row.version);
  }
}

function writeAccount(index: number, row: DecisionAccount): number {
  const { engine, account, info, creditUse, metered, unusable } = row;
  const { limits } = info;
  const credits = limits?.credits;
  const windows = limits?.windows ?? [];
  const values = new Float64Array(3 + windows.length * 6);
  values[0] = Number(!!unusable) | (metered ? 2 : 0) | (creditUse ? 8 : 0) | (credits ? 16 : 0)
    | (credits?.unlimited ? 32 : 0) | (credits?.hasCredits ? 64 : 0) | (account === undefined ? 128 : 0);
  values[1] = Date.parse(info.limitResetsAt ?? '');
  values[2] = limits?.resetCredits?.available ?? NaN;
  let text = field(account) + field(engine) + field(info.state);
  let at = 3;
  for (const window of windows) {
    text += field(window.scope) + field(window.scope?.toLowerCase()) + field(window.id);
    at++; // The native layer fills the first column with the request-only window flag.
    values[at++] = window.usedPercent;
    values[at++] = Date.parse(window.checkedAt ?? '');
    values[at++] = window.minutes ?? NaN;
    values[at++] = Number(!!window.resetsAt);
    values[at++] = Date.parse(window.resetsAt ?? '');
  }
  tableChanged();
  return state().replace(index, text, values);
}

// Independent snapshots use the same native decision without touching canonical slots.
export function withDecisionSnapshot<T>(engine: EngineId, candidate: StartCandidate, read: (row: StartCandidate & { index: number }) => T): T {
  const index = allocate();
  let models: number | undefined;
  try {
    writeAccount(index, { engine, ...candidate });
    if (candidate.info.models) {
      models = allocate();
      state().replace(models, modelText(candidate.info.models), empty);
      state().bindModels(index, models);
    }
    return read({ ...candidate, index });
  } finally {
    if (models) {
      state().bindModels(index, 0);
      release(models);
    }
    release(index);
  }
}

export function removeDecisionAccount(engine: EngineId, account?: string): void {
  const list = accounts.get(engine);
  const target = list?.get(account);
  if (!target) return;
  tableChanged();
  state().bindModels(target.index, 0);
  release(target.index);
  if (target.models) releaseModels(target.models);
  list!.delete(account);
  slotAccounts[target.index] = undefined;
  setOrder(engine, orderByEngine.get(engine)!.filter(item => item !== target));
}

export function replaceDecisionModels(engine: EngineId, account: string | undefined,
  models: readonly EngineModel[] | undefined, version?: string): void {
  const target = entry(engine, account);
  if (models) {
    const shared = registered.get(models);
    if (shared && shared !== target.models && shared.version === version) {
      if (target.models) releaseModels(target.models);
      shared.owners++;
      target.models = shared;
    } else {
      target.models = storeModels(target.models, models, modelText(models), version);
    }
  } else if (target.models) {
    releaseModels(target.models);
    target.models = undefined;
  }
  tableChanged();
  state().bindModels(target.index, target.models?.index ?? 0);
}

export let decisionAccountSwitch = false;

export function replaceDecisionSettings(settings: Pick<RecoverySettings, 'chatAccountSwitch' | 'order' | 'startFallback'>,
  scheduleEngine: EngineId | undefined, version: string): void {
  let text = field(version) + field(scheduleEngine);
  for (const step of settings.order) text += field(step.engine) + field(step.model) + field(step.account);
  tableChanged();
  decisionAccountSwitch = !!state().replace(2, text, Float64Array.of(Number(!!settings.chatAccountSwitch), Number(!!settings.startFallback)));
  scheduleOrder = readScheduleOrder(settings.order.length, 4);
  automaticOrder = readScheduleOrder(settings.order.length, 3);
}

export function candidateBits(engine: EngineId, account?: string): number {
  return accounts.get(engine)?.get(account)?.attributes ?? 1;
}

export function roleSingle(count: number, check: boolean, preferred: boolean): number {
  return state().roleSingle(count, check, preferred);
}

// Refresh send results only as needed on the next lookup.
let send = new Float64Array(64);
let sendRow: Entry | undefined;
let sendModel = '';
let sendEffort: string | undefined;
let sendSpeed: string | undefined;
let sendFlags = 0;
let sendRevision = -1;
// For native decisions with infinite expiry (send[11]), return the same result without reading the clock.
let sendForever = false;
let sendResult: {
  account?: string;
  from: StartChoiceAccount;
  to?: StartChoiceAccount;
  reason: 'limit' | 'model-limit';
  scope?: string;
  refresh: boolean;
} | undefined;

function refreshSend(row: Entry, now: number): void {
  const engine = row.engine;
  const slots = orderedSlots.get(engine)!;
  sendRevision = -1;
  beginRequest();
  const source = HEADER + 4;
  const base = source + slots.length;
  const size = base + ROW * slots.length;
  if (send.length < size) send = new Float64Array(size);
  send[0] = base;
  send[1] = slots.length;
  send[2] = row.position;
  send[3] = 128 | 96 | sendFlags;
  send[5] = requestToken(engine);
  send[6] = now;
  send[7] = 0;
  send[8] = requestToken(sendModel);
  send[9] = requestToken(sendEffort);
  send[10] = requestToken(sendSpeed);
  send[13] = source;
  const limits = row.info?.limits;
  send[14] = row.attributes | (limits?.checking ? 65536 : 0);
  send[15] = Date.parse(limits?.checkedAt ?? '');
  send[16] = Date.parse(limits?.attemptedAt ?? '');
  send[17] = LIMIT_REFRESH_MS;
  send.set(slots, source);
  const index = runDecisions(send, 1, 0, base);
  const target = index < 0 ? undefined : orderByEngine.get(engine)![index];
  sendResult = index === -1 ? undefined : {
    account: target?.account, from: row.identity!, to: target?.identity,
    reason: send[7] < 0 ? 'limit' : 'model-limit',
    scope: limits?.windows?.[send[7] - 1]?.scope, refresh: !!send[12],
  };
  sendForever = send[11] === Infinity;
  sendRevision = revision;
}

export function decideSend(engine: EngineId, account: string | undefined, model: string,
  effort: string | undefined, speed: string | undefined, now: number | undefined, fixed: boolean, recovery: boolean) {
  return sendCandidate(engine, account) ? decideCandidate(model, effort, speed, now, fixed, recovery) : undefined;
}

/** Check whether a conversation account row qualifies for switching. If false, stop before reading request fields. If true, call decideCandidate immediately. */
export function sendCandidate(engine: EngineId, account: string | undefined): boolean {
  // Exit here only for ineligible accounts. Keep candidate reuse and table lookup in findSend so callers can inline this function.
  const row = idleRow;
  return row !== undefined && row.engine === engine && row.account === account ? false : findSend(engine, account);
}

function findSend(engine: EngineId, account: string | undefined): boolean {
  if (sendRevision === revision && sendRow!.engine === engine && sendRow!.account === account) return true;
  const row = accounts.get(engine)?.get(account);
  const candidate = row !== undefined && (row.attributes & 256) !== 0;
  // Cache accounts excluded from possible limits by native registration to skip future table lookups. Reevaluate candidate rows.
  if (!candidate) {
    idleRow = row;
    return false;
  }
  sendRow = row;
  sendRevision = -1;
  return true;
}

/** Evaluate a row for which sendCandidate returned true. */
export function decideCandidate(model: string, effort: string | undefined, speed: string | undefined,
  now: number | undefined, fixed: boolean, recovery: boolean) {
  const flags = (fixed ? 256 : 0) | (recovery ? 8192 : 0);
  const same = flags === sendFlags && sendRevision === revision && model === sendModel && effort === sendEffort && speed === sendSpeed;
  if (same && now === undefined && sendForever) return sendResult;
  now ??= Date.now();
  if (!same || !(now >= send[6] && now < send[11])) {
    sendModel = model;
    sendEffort = effort;
    sendSpeed = speed;
    sendFlags = flags;
    refreshSend(sendRow!, now);
  }
  return sendResult;
}

const limitModes = { limitedNow: 0, blocksPicked: 1, blocksNoCredits: 2, canUseCredits: 3 } as const;

export function decisionLimit(engine: EngineId, account: string | undefined, info: StartCandidate['info'],
  mode: keyof typeof limitModes, creditUse = false, now = Date.now()): boolean {
  return !!readLimit(engine, account, info, limitModes[mode], creditUse, now);
}

export function decisionRoleLimit(engine: EngineId, account: string | undefined, info: StartCandidate['info'], now: number): number {
  return readLimit(engine, account, info, 4, false, now);
}

function readLimit(engine: EngineId, account: string | undefined, info: StartCandidate['info'],
  mode: number, creditUse: boolean, now: number): number {
  const row = accounts.get(engine)?.get(account);
  if (row && row.info === info) return state().limitBlocks(row.index, now, creditUse, mode);
  // Test limits or separate copies may differ from canonical data. Skip model registration because only limits are read.
  const candidate: StartCandidate = { account, info: { state: info.state, limits: info.limits, limitResetsAt: info.limitResetsAt },
    preferred: false, metered: false, creditUse };
  return withDecisionSnapshot(engine, candidate, row => state().limitBlocks(row.index, now, creditUse, mode));
}

export function decisionResetTime(engine: EngineId, account: string | undefined, now: number): number {
  const row = accounts.get(engine)?.get(account);
  return row ? state().resetTime(row.index, now) : NaN;
}

const creditEngines = new Map<EngineId, boolean>();
export function scheduleCreditEngine(engine: EngineId): boolean {
  const cached = creditEngines.get(engine);
  if (cached !== undefined) return cached;
  const result = state().scheduleEngine(token(engine));
  creditEngines.set(engine, result);
  return result;
}

const spending = ['clear', 'undecided', 'spends'] as const;
export function scheduleSpendState(engine: EngineId, account: string | undefined, now: number) {
  const row = accounts.get(engine)?.get(account || undefined);
  return spending[state().spendState(token(engine), row?.index ?? 0, now)];
}

export function decisionRemedy(engine: EngineId, account?: string): number {
  return (candidateBits(engine, account) >>> 10) & 3;
}

export function remedyAccount(code: number, version: number) {
  if (version !== revision) throw new Error('stale remedy table');
  return slotAccounts[Math.floor(code / 4)]!;
}

type EngineStep = EngineId | Pick<StartPickInput, 'engine'>;
function engineName(step: EngineStep): EngineId {
  return typeof step === 'string' ? step : step.engine;
}

let lastOrder: { engine: EngineId; names: EngineId[]; result: Float64Array } | undefined;
export function decisionEngineOrder(engine: EngineId, order: readonly EngineStep[]): Float64Array {
  if (lastOrder?.engine === engine && lastOrder.names.length === order.length) {
    let i = 0;
    while (i < order.length && lastOrder.names[i] === engineName(order[i])) i++;
    if (i === order.length) return lastOrder.result;
  }
  beginRequest();
  const names = order.map(engineName);
  const count = names.length + 1;
  const data = new Float64Array(count * 2);
  for (let i = 0; i < count; i++) {
    data[i * 2] = i;
    data[i * 2 + 1] = requestToken(i ? names[i - 1] : engine);
  }
  flushTokens();
  positionsEpoch = -1;
  const groups = state().enginePositions(data, count, count, 1);
  if (groups === 0xffffffff) throw new Error('invalid engine positions');
  const result = data.slice(0, groups);
  lastOrder = { engine, names, result };
  return result;
}

// Deduplicate steps on settings changes. Exclude the starting engine at decision time.
let scheduleOrder: Float64Array = empty;
let automaticOrder: Float64Array = empty;
function readScheduleOrder(count: number, mode: number): Float64Array {
  const data = new Float64Array(count * 2);
  return data.subarray(0, state().steps(data, 0, mode, 0));
}
export function scheduleEngineOrder(override?: boolean): Float64Array {
  return override === undefined ? automaticOrder : override ? scheduleOrder : empty;
}

interface ScheduleRows {
  rows: Entry[];
  slots: Float64Array;
  positions: Map<string | undefined, number>;
}
const scheduleRows = new Map<EngineId, ScheduleRows>();
function availableRows(engine: EngineId): ScheduleRows {
  let result = scheduleRows.get(engine);
  if (result) return result;
  const rows: Entry[] = [];
  const positions = new Map<string | undefined, number>();
  for (const row of orderByEngine.get(engine) ?? noRows) {
    if (row.attributes & 1) continue;
    positions.set(row.account, rows.length);
    rows.push(row);
  }
  const slots = new Float64Array(rows.length);
  for (let i = 0; i < rows.length; i++) slots[i] = rows[i].index * 8;
  result = { rows, slots, positions };
  scheduleRows.set(engine, result);
  return result;
}

export interface ScheduleGroup {
  engine: EngineId;
  preferred?: string;
  fixed: boolean;
  effort?: string;
  models: string[];
  fallback: boolean;
  head: number;
  rows?: Entry[];
  position?: number;
  revision?: number;
}

export interface ScheduleBuffer {
  groups: ScheduleGroup[];
  count: number;
  data: Float64Array;
}
export function schedulePlan(first: EngineId, buffer: ScheduleBuffer, tier: boolean, now: number) {
  beginRequest();
  let count = 0;
  let slots = 0;
  let width = 0;
  for (let k = 0; k < buffer.count; k++) {
    const group = buffer.groups[k];
    group.head = count * HEADER;
    count += group.models.length;
    const n = group.fixed ? 1 : availableRows(group.engine).rows.length;
    slots += n * 2;
    width = Math.max(width, n);
  }
  let source = count * HEADER;
  const base = source + slots + 1;
  const size = base + Math.max(width * ROW, count + 2 * buffer.count + 1) + 1;
  if (buffer.data.length < size) buffer.data = new Float64Array(size);
  const data = buffer.data;
  data[data.length - 1] = revision;
  data[base - 1] = requestToken(first);
  for (let k = 0; k < buffer.count; k++) {
    const group = buffer.groups[k];
    const { engine, fixed, preferred, head, models, effort, fallback } = group;
    const list = availableRows(engine);
    const index = list.positions.get(preferred) ?? -1;
    group.rows = list.rows;
    group.position = index;
    group.revision = revision;
    const n = fixed ? Number(index >= 0) : list.rows.length;
    if (fixed && n) data[source] = list.slots[index];
    else if (!fixed) data.set(list.slots, source);
    for (let i = 0; i < models.length; i++) {
      const g = head + i * HEADER;
      data[g] = base;
      data[g + 1] = n;
      data[g + 2] = fixed ? 0 : index;
      data[g + 3] = 512 | (fallback ? 2048 : 0) | (fallback && !tier ? 1024 : 0);
      data[g + 4] = 2;
      data[g + 5] = requestToken(engine);
      data[g + 6] = now;
      data[g + 7] = 0;
      data[g + 8] = requestToken(models[i]);
      data[g + 9] = requestToken(effort);
      data[g + 10] = 0;
      data[g + 11] = 0;
      data[g + 12] = head;
      data[g + 13] = source;
    }
    source += n * 2;
  }
  return runDecisions(data, count, 0, base);
}

export function scheduleRow(data: Float64Array, group: ScheduleGroup, index: number) {
  if (group.revision !== data[data.length - 1]) throw new Error('stale schedule rows');
  return group.rows![group.fixed ? group.position! : index];
}

function writeVisited(data: Float64Array, at: number, visited: readonly string[]): void {
  data[at] = visited.length;
  for (let i = 0; i < visited.length; i++) data[at + 1 + i] = requestToken(visited[i]);
}

const overload = { data: empty, busy: false };
export function overloadPlan(order: RecoverySettings['order'], chain: TurnRecovery, now: number) {
  beginRequest();
  const pinned = chain.accounts;
  const size = order.length * 3 + 1 + chain.visited.length;
  const buffer = overload.busy ? { data: empty, busy: false } : overload;
  if (buffer.data.length < size) buffer.data = new Float64Array(size);
  const data = buffer.data;
  for (let i = 0; i < order.length; i++) {
    const { engine, account } = order[i];
    const held = pinned[engine];
    data[order.length * 2 + i] = requestToken(order[i].model);
    data[i] = Number(held !== undefined);
    data[order.length + i] = accounts.get(engine)?.get(held === undefined ? account : held ?? undefined)?.index ?? 0;
  }
  writeVisited(data, order.length * 3, chain.visited);
  flushTokens();
  state().steps(data, order.length, 1, now);
  buffer.busy = true;
  return buffer;
}

// Place headers and original slots first in the output. Native code changes only subsequent rows.
interface RequestBuffer extends RatingBuffer {
  revision: number;
  groups: number;
  skip: number;
  length: number;
}
function newBuffer(): RequestBuffer {
  return { data: new Float64Array(256), step: -1, revision: -1, groups: 0, skip: 0, length: 0 };
}
const ratings = newBuffer();
const engines = newBuffer();
// Compare primitive values because engine inputs may mutate in place.
const engineAccounts: (string | undefined)[] = [];
const engineIndices: (number | undefined)[] = [];
const noEngines: readonly EngineId[] = [];
const engineFields: (string | undefined)[] = [];

function requestFlags(input: StartPickInput, mode: number): number {
  return mode | (input.checkSingleLimit ? 4096 : 0) | (input.single ?? 0) | (input.switchContext ?? 0) | (input.model ? 0 : 4);
}

function creditMode(value: StartPickInput['creditsAllowed']): number {
  return value === 'schedule' ? 2 : Number(value);
}

// Candidates after the last success cannot affect the result. Compare failed versions through the end.
function sameEngineRequest(inputs: readonly StartPickInput[], prefix: number): boolean {
  if (engines.revision !== revision || engines.skip !== prefix || selection.data !== engines.data) return false;
  const { data, positions, step } = selection;
  const groups = step < 0 ? selection.groups : step + 1;
  const count = step < 0 ? inputs.length : positions[step] + 1;
  if (step < 0 ? inputs.length + prefix !== engineNames.length : inputs.length < count) return false;
  for (let i = 0; i < count; i++) {
    if (inputs[i].engine !== engineNames[prefix + i]) return false;
  }
  for (let i = 0; i < groups; i++) {
    const input = inputs[positions[i]];
    const { candidates, model, now } = input;
    const g = prefix + i * HEADER;
    const key = i * 4;
    if (data[g + 1] !== candidates.length || data[g + 3] !== requestFlags(input, 16384)
      || data[g + 4] !== creditMode(input.creditsAllowed) || !(now >= data[g + 12] && now < data[g + 11])
      || engineFields[key] !== model?.label || engineFields[key + 1] !== model?.id
      || engineFields[key + 2] !== input.effort || engineFields[key + 3] !== input.speed) return false;
    const source = data[g + 13];
    for (let j = 0; j < candidates.length; j++) {
      const candidate = candidates[j] as StartCandidate & { index?: number };
      const at = source + j;
      if (engineAccounts[at] !== candidate.account || engineIndices[at] !== candidate.index
        || (data[at] & 5) !== ((candidate.preferred ? 4 : 0) | (candidate.unusable ? 1 : 0))) return false;
    }
  }
  return true;
}

function decide(single: StartPickInput | undefined, variants: readonly StartVariant[] | undefined,
  inputs: readonly StartPickInput[] | undefined, plan: number, mode: number,
  origin?: EngineId, excluded: readonly EngineId[] = noEngines): RequestBuffer {
  if (!inputs) beginRequest();
  const skip = excluded.length + Number(origin !== undefined);
  const groups = variants?.length ?? (inputs ? selection.groups : 1);
  let source = skip + groups * HEADER;
  let cells = 0;
  if (single) cells = single.candidates.length * groups;
  else for (let i = 0; i < groups; i++) cells += Math.max(1, (variants ? variants[i].input : inputs![selection.positions[i]]).candidates.length);
  const start = source + cells;
  const size = start + Math.max(cells * ROW, skip + groups * 5);
  const shared = inputs ? engines : ratings;
  const buffer = size > 65536 ? newBuffer() : shared;
  let hit = !inputs && buffer.revision === revision && buffer.groups === groups && buffer.skip === skip && buffer.length === size;
  buffer.revision = -1;
  if (buffer.data.length < size) buffer.data = new Float64Array(size);
  const data = buffer.data;
  for (let i = 0; i < skip; i++) data[i] = requestToken(i < excluded.length ? excluded[i] : origin);
  let base = start;
  let previous: StartPickInput | undefined;
  let offset = source;
  for (let i = 0; i < groups; i++) {
    const variant = variants?.[i];
    const input = single ?? variant?.input ?? inputs![selection.positions[i]];
    const { candidates, engine, model, effort, speed, creditsAllowed, now } = input;
    const g = skip + i * HEADER;
    const n = candidates.length;
    const engineId = requestToken(engine);
    if (!previous || previous.candidates !== candidates || previous.engine !== engine) {
      offset = source;
      const reuse = inputs && buffer === engines;
      const list = accounts.get(engine);
      for (let j = 0; j < n; j++) {
        const candidate = candidates[j] as StartCandidate & { index?: number };
        const slot = candidate.index ?? list?.get(candidate.account)?.index ?? 0;
        if (reuse) {
          engineAccounts[source] = candidate.account;
          engineIndices[source] = candidate.index;
        }
        const value = slot * 8 + (candidate.preferred ? 4 : 0) + (candidate.unusable ? 1 : 0);
        if (data[source] !== value) hit = false;
        data[source++] = value;
      }
    }
    if (inputs && buffer === engines) {
      const key = i * 4;
      engineFields[key] = model?.label;
      engineFields[key + 1] = model?.id;
      engineFields[key + 2] = effort;
      engineFields[key + 3] = speed;
    }
    previous = input;
    const preference = variant ? (variant.available ? -1 : -4) : plan;
    const flags = requestFlags(input, inputs ? 16384 : mode);
    const credits = creditMode(creditsAllowed);
    const label = requestToken(model?.label);
    const id = requestToken(model?.id);
    const strength = requestToken(effort);
    const pace = requestToken(speed);
    const sameTime = data[g + 6] === now;
    if (hit && (data[g] !== base || data[g + 1] !== n || data[g + 2] !== preference || data[g + 3] !== flags
      || data[g + 4] !== credits || data[g + 5] !== engineId || !sameTime || data[g + 7] !== label
      || data[g + 8] !== id || data[g + 9] !== strength || data[g + 10] !== pace || data[g + 13] !== offset)) hit = false;
    data[g] = base;
    data[g + 1] = n;
    data[g + 2] = preference;
    data[g + 3] = flags;
    data[g + 4] = credits;
    data[g + 5] = engineId;
    data[g + 6] = now;
    data[g + 7] = label;
    data[g + 8] = id;
    data[g + 9] = strength;
    data[g + 10] = pace;
    if (inputs) {
      data[g + 12] = now;
      data[g + 11] = Infinity;
    }
    data[g + 13] = offset;
    base += Math.max(1, n) * ROW;
  }
  if (!hit) buffer.step = runDecisions(data, groups, skip, start);
  if (buffer.step === -5) throw new Error('missing decision account slot');
  buffer.revision = revision;
  buffer.groups = groups;
  buffer.skip = skip;
  buffer.length = size;
  return buffer;
}

// Engine arrays may mutate in place. When the first step position matches, read models and candidates only there.
const engineNames: EngineId[] = [];
const selection: { data: Float64Array; step: number; positions: Float64Array; groups: number } = { data: empty, step: -1, positions: empty, groups: 0 };
let positionsEpoch = -1;
let previousPrefix = 0;

// Role paths also prepend attempted engines. If the order retained by native code is a subsequence,
// reuse input positions and skip only engines omitted during candidate generation.
// This assumes rating.pruv engine_positions removes only starting, attempted and duplicate engines. Update this shortcut if exclusions change.
function filteredOrder(inputs: readonly StartPickInput[], engine: EngineId, tried: readonly EngineId[]): boolean {
  if (lastOrder?.engine !== engine) return false;
  const { names, result } = lastOrder;
  for (let i = 0; i < tried.length; i++) if (names[i] !== tried[i]) return false;
  let next = 0;
  for (const index of result) {
    if (index >= tried.length && inputs[next]?.engine === names[index]) next++;
  }
  return next === inputs.length;
}

function updatePositions(inputs: readonly StartPickInput[], engine: EngineId, tried: readonly EngineId[]) {
  const prefix = tried.length + 1;
  const count = prefix + inputs.length;
  if (selection.positions.length < count * 2) selection.positions = new Float64Array(count * 2);
  const positions = selection.positions;
  if (filteredOrder(inputs, engine, tried)) {
    for (let i = 0; i < tried.length; i++) engineNames[i] = tried[i];
    engineNames[tried.length] = engine;
    for (let i = 0; i < inputs.length; i++) {
      engineNames[prefix + i] = inputs[i].engine;
      positions[i] = i;
    }
    engineNames.length = count;
    previousPrefix = prefix;
    selection.groups = inputs.length;
    positionsEpoch = -1;
    engines.revision = -1;
    return;
  }
  const reset = positionsEpoch !== tokenEpoch;
  let changes = 0;
  for (let i = 0; i < count; i++) {
    const id = i >= prefix ? engineName(inputs[i - prefix]) : i === tried.length ? engine : tried[i];
    if (!reset && engineNames[i] === id) continue;
    engineNames[i] = id;
    positions[changes++] = i;
    positions[changes++] = requestToken(id);
  }
  if (changes || previousPrefix !== prefix || engineNames.length !== count) {
    positionsEpoch = -1;
    engines.revision = -1;
    flushTokens();
    const groups = state().enginePositions(positions, changes / 2, count, prefix);
    if (groups === 0xffffffff) throw new Error('invalid engine positions');
    selection.groups = groups;
    engineNames.length = count;
    positionsEpoch = tokenEpoch;
    previousPrefix = prefix;
  }
}

export function decideEngine(inputs: readonly StartPickInput[], engine: EngineId, tried: readonly EngineId[]) {
  beginRequest();
  const prefix = tried.length + 1;
  if (previousPrefix === prefix && engineNames[tried.length] === engine) {
    let i = 0;
    while (i < tried.length && engineNames[i] === tried[i]) i++;
    if (i === tried.length && sameEngineRequest(inputs, prefix)) return selection;
  }
  updatePositions(inputs, engine, tried);
  const result = decide(undefined, undefined, inputs, -1, 0, engine, tried);
  selection.data = result.data;
  selection.step = result.step;
  return selection;
}

export function decisionRatings(input: StartPickInput | readonly StartVariant[], plan: number, mode: number): RatingBuffer {
  return 'candidates' in input ? decide(input, undefined, undefined, plan, mode)
    : decide(undefined, input, undefined, plan, mode);
}

function recoveryBuffer(data: Float64Array) {
  return { data, rows: [] as Entry[][], busy: false, revision: -1, keys: [] as unknown[], visited: [] as string[] };
}
const recovery = recoveryBuffer(new Float64Array(256));
const noRows: Entry[] = [];

// Read rows in their initial order even if callbacks delete accounts or reenter recovery.
export function recoveryPlan(exec: NonNullable<Turn['execution']>, order: RecoverySettings['order'],
  chain: TurnRecovery, now: number) {
  const pinned = chain.accounts;
  const buffer = recovery.busy ? recoveryBuffer(empty) : recovery;
  const groups = order.length + 1;
  const keys = buffer.keys;
  let hit = buffer.revision === revision && keys.length === groups * 4 + 2 && sameNames(buffer.visited, chain.visited)
    && keys[0] === exec.effort && keys[1] === exec.speed;
  buffer.revision = -1;
  keys[0] = exec.effort;
  keys[1] = exec.speed;
  keys.length = groups * 4 + 2;
  let size = groups * HEADER + 1 + chain.visited.length;
  for (let i = 0; i < groups; i++) {
    const step = i ? order[i - 1] : undefined;
    const { engine, model } = step ?? exec;
    const account = step ? step.account : exec.account?.id;
    const held = step ? pinned[engine] : undefined;
    const k = 2 + i * 4;
    const g = i * HEADER;
    const rows = orderByEngine.get(engine) ?? noRows;
    if (hit && (keys[k] !== engine || keys[k + 1] !== model || keys[k + 2] !== account || keys[k + 3] !== held
      || !(now >= buffer.data[g + 6] && (!rows.length || now < buffer.data[g + 11])))) hit = false;
    keys[k] = engine;
    keys[k + 1] = model;
    keys[k + 2] = account;
    keys[k + 3] = held;
    buffer.rows[i] = rows;
    size += rows.length * (ROW + 1);
  }
  if (hit) {
    buffer.revision = revision;
    buffer.busy = true;
    return buffer;
  }
  beginRequest();
  buffer.visited.length = chain.visited.length;
  for (let i = 0; i < chain.visited.length; i++) buffer.visited[i] = chain.visited[i];
  if (buffer.data.length < size) buffer.data = new Float64Array(size);
  const data = buffer.data;
  writeVisited(data, groups * HEADER, chain.visited);
  let next = groups * HEADER + 1 + chain.visited.length;
  for (let i = 0; i < groups; i++) {
    const step = i ? order[i - 1] : undefined;
    const { engine, model } = step ?? exec;
    const held = step ? pinned[engine] : undefined;
    const n = buffer.rows[i].length;
    const g = i * HEADER;
    data[g + 13] = next;
    if (n) data.set(orderedSlots.get(engine)!, next);
    next += n;
    data[g] = next;
    data[g + 1] = n;
    data[g + 2] = -2;
    data[g + 3] = step ? 8 : 10;
    data[g + 4] = 1;
    data[g + 5] = requestToken(engine);
    data[g + 6] = now;
    data[g + 7] = 0;
    data[g + 8] = requestToken(model);
    data[g + 9] = step ? 0 : requestToken(exec.effort ?? undefined);
    data[g + 10] = step ? 0 : requestToken(exec.speed);
    data[g + 11] = requestToken(step ? step.account : exec.account?.id);
    data[g + 12] = held === undefined ? -1 : requestToken(held ?? '');
    next += n * ROW;
  }
  runDecisions(data, groups, 0, size);
  buffer.revision = revision;
  buffer.busy = true;
  return buffer;
}

function sameNames(source: readonly unknown[], names: readonly string[]): boolean {
  if (source.length !== names.length) return false;
  for (let i = 0; i < names.length; i++) {
    if (source[i] !== names[i]) return false;
  }
  return true;
}

// Emergency and lookup-only lists borrow just one temporary slot.
let transient: number | undefined;
let previousColumns: readonly string[] | undefined;
export function registeredSelection(models: readonly EngineModel[], engine: string, id: string, mode: number): number | undefined {
  const slot = registered.get(models);
  if (!slot) return undefined;
  const { last } = slot;
  if (last && last.id === id && last.mode === mode && last.engine === engine) return last.result;
  beginRequest();
  const result = state().modelChoice(slot.index, token(engine), token(id), mode);
  slot.last = { engine, id, mode, result };
  return result;
}

export function decisionListedModel(engine: string, id: string, mode: number,
  columns: readonly string[], aliases: readonly string[], changed: boolean): number {
  beginRequest();
  transient ??= allocate();
  if (changed || previousColumns !== columns) {
    let text = '';
    for (let i = 0; i < columns.length; i++) text += field(columns[i]) + field(aliases[i]) + '0:0:0:0:';
    state().replace(transient, text, empty);
    previousColumns = columns;
  }
  return state().modelChoice(transient, token(engine), token(id), mode);
}

// Cleanup finishing after deletion must never restore the account.
let source: ((engine: EngineId, account?: string) => DecisionAccount) | undefined;
let engineOf: ((id: string) => EngineId | undefined) | undefined;
export function bindDecisionSource(read: NonNullable<typeof source>, lookup: NonNullable<typeof engineOf>): void {
  source = read;
  engineOf = lookup;
}

export function refreshDecisionAccount(id: string): void {
  const engine = engineOf?.(id);
  if (engine && source) updateDecisionAccount(source(engine, id));
}

export function refreshDecisionLogin(engine: EngineId): void {
  if (source) updateDecisionAccount(source(engine));
}
