import { LIMIT_REFRESH_MS, REQUEST_ONLY_WINDOW_IDS } from '../logic/limit-now';
import type { RatingBuffer, StartCandidate, StartPickInput, StartVariant } from '../logic/start-pick';
import type { EngineId, EngineModel, RecoverySettings, Turn, TurnRecovery } from '../shared/contracts';
import { STORED_MODEL_FALLBACKS } from '../shared/engine-model';
import { processes } from './process-native';
import type { ProcessDecisions } from './process-native-accounts';

let handle: ProcessDecisions | undefined;
const field = (s = '') => Buffer.byteLength(s) + ':' + s;
function state(): ProcessDecisions {
  return handle ??= new (processes().ProcessDecisions)(
    Object.entries(STORED_MODEL_FALLBACKS).flat().map(field).join(''), REQUEST_ONLY_WINDOW_IDS.map(field).join(''));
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
  state().replaceAccounts(rows.map(accountInput));
}

function accountInput(row: DecisionAccount) {
  const { text, values } = accountFields(row);
  const { limits, models } = row.info;
  return { text: text + field(row.name), values, models: models ? modelText(models) + field(row.version) : '',
    checking: !!limits?.checking, checked: Date.parse(limits?.checkedAt ?? ''), attempted: Date.parse(limits?.attemptedAt ?? '') };
}

export function updateDecisionAccount(row: DecisionAccount): void {
  state().upsertAccount(accountInput(row));
}

function accountFields(row: DecisionAccount) {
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
  return { text, values };
}

export function removeDecisionAccount(engine: EngineId, account?: string): void {
  state().removeAccount(engine, account ?? '');
}

export function decisionAccountSwitch(): boolean {
  return state().switchEnabled();
}

export function replaceDecisionSettings(settings: Pick<RecoverySettings, 'chatAccountSwitch' | 'order' | 'startFallback'>,
  scheduleEngine: EngineId | undefined, version: string): void {
  let text = field(version) + field(scheduleEngine);
  for (const step of settings.order) text += field(step.engine) + field(step.model) + field(step.account);
  state().replaceSettings(text, !!settings.chatAccountSwitch, !!settings.startFallback);
}

export function candidateBits(engine: EngineId, account?: string): number {
  return state().candidateBits(engine, account ?? '');
}

export function candidateRows(engine: EngineId, accounts: readonly string[], preferred: string | undefined, mode: number) {
  return state().candidates(engine, accounts, preferred ?? '', mode);
}

export function roleSingle(count: number, check: boolean, preferred: boolean): number {
  return state().roleSingle(count, check, preferred);
}

export function decideCandidate(engine: EngineId, account: string | undefined, model: string, effort: string | undefined,
  speed: string | undefined, now = Date.now()) {
  return state().pickSend(engine, account ?? '', model, effort ?? '', speed ?? '', now, LIMIT_REFRESH_MS);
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
  const { text, values } = accountFields({ engine, account, info, creditUse, metered: false });
  return state().readLimit(text, values, now, creditUse, mode);
}

export function decisionResetTime(engine: EngineId, account: string | undefined, now: number): number {
  return state().accountReset(engine, account ?? '', now);
}

export function scheduleCreditEngine(engine: EngineId): boolean {
  return state().creditEngine(engine);
}

const spending = ['clear', 'undecided', 'spends'] as const;
export function scheduleSpendState(engine: EngineId, account: string | undefined, now: number) {
  return spending[state().accountSpend(engine, account ?? '', now)];
}

export function decisionRemedy(engine: EngineId, account?: string): number {
  return (candidateBits(engine, account) >>> 10) & 3;
}

type EngineStep = EngineId | Pick<StartPickInput, 'engine'>;
export function decisionEngineOrder(engine: EngineId, order: readonly EngineStep[]) {
  return state().engineOrder(engine, order.map(step => typeof step === 'string' ? step : step.engine));
}

export function scheduleEngineOrder(override?: boolean) {
  return state().scheduleOrder(override === undefined ? -1 : Number(override));
}

export interface ScheduleGroup {
  engine: EngineId;
  preferred?: string;
  fixed: boolean;
  effort?: string;
  models: string[];
  fallback: boolean;
}

export function schedulePlan(first: EngineId, groups: ScheduleGroup[], tier: boolean, pinned: boolean, now: number) {
  let text = '';
  const fields = new Float64Array(groups.length * 2);
  for (const [i, group] of groups.entries()) {
    text += field(group.engine) + field(group.preferred) + field(group.effort);
    for (const model of group.models) text += field(model);
    fields[i * 2] = group.models.length;
    fields[i * 2 + 1] = Number(group.fixed) | (group.fallback ? 2 : 0);
  }
  return state().schedule(first, text, fields, tier, pinned, now);
}

export function recoveryPlan(exec: NonNullable<Turn['execution']>, order: RecoverySettings['order'],
  chain: TurnRecovery, now: number, quota: boolean) {
  let text = quota ? field(exec.engine) + field(exec.model) + field(exec.account?.id) + field() : '';
  for (const { engine, model, account } of order) {
    const held = chain.accounts[engine];
    text += field(engine) + field(model) + field(account) + field(held === undefined ? '' : '+' + (held ?? ''));
  }
  return state().recovery(text, order.length + Number(quota), chain.visited, quota, exec.effort ?? '', exec.speed ?? '', now);
}

export function decisionSnapshot(engine: EngineId, info: StartCandidate['info'], model: string, now: number) {
  const { text, values } = accountFields({ engine, info, creditUse: false, metered: false });
  return state().rateSnapshot(engine, model, now, text, values, info.models ? modelText(info.models) + field() : '');
}

function rate(inputs: readonly StartPickInput[] | readonly StartVariant[], plan: number, mode: number, excluded: readonly string[]) {
  let text = '';
  const fields = new Float64Array(inputs.length * 5);
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i];
    const input = 'input' in item ? item.input : item;
    const { engine, model, candidates, effort, speed, creditsAllowed } = input;
    text += field(engine) + field(model?.label) + field(model?.id) + field(effort) + field(speed);
    for (const row of candidates) {
      const flags = (row.preferred ? 4 : 0) | (row.unusable ? 1 : 0);
      text += field(flags + (row.account ?? ''));
    }
    fields[i * 5] = candidates.length;
    fields[i * 5 + 1] = 'input' in item ? (item.available ? -1 : -4) : plan;
    fields[i * 5 + 2] = mode | (input.checkSingleLimit ? 4096 : 0) | (input.single ?? 0)
      | (input.switchContext ?? 0) | (model ? 0 : 4);
    fields[i * 5 + 3] = creditsAllowed === 'schedule' ? 2 : Number(creditsAllowed);
    fields[i * 5 + 4] = input.now;
  }
  const data = state().rateGroups(text, fields, excluded);
  const step = data[data.length - 1];
  if (step === -5) throw new Error('missing decision account slot');
  return { data, step };
}

export function decideEngine(inputs: readonly StartPickInput[], engine: EngineId, tried: readonly EngineId[]) {
  const { data, step } = rate(inputs, -1, 0, [...tried, engine]);
  return { data, step, positions: data.subarray(-inputs.length - 1, -1) };
}

export function decisionRatings(input: StartPickInput | readonly StartVariant[], plan: number, mode: number): RatingBuffer {
  return rate('candidates' in input ? [input] : input, plan, mode, []);
}

export function decisionListedModel(models: readonly EngineModel[], engine: string, id: string, mode: number): number {
  let text = '';
  for (const model of models) text += field(model.id) + field(model.resolvedModel) + '0:0:0:0:';
  return state().listedModel(engine, id, mode, text);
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
