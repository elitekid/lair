// scripts/build-app-actions.mjs generates dist/backend/app-actions.json at build time.
// Load it asynchronously once on first use. Search entirely in memory without disk reads.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppActionChannel, AppActionOutcome, ScreenCommandAi } from '../shared/app-action-wire';
import { APP_ACTION_CHANNELS, SCREEN_COMMAND_ARGS_MAX_BYTES, SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_PREVIEW_ARG } from '../shared/app-action-wire';
import { ENGINE_TEXT, engineText, type EngineLanguage } from '../shared/engine-text';
import { t as appActionText } from '../shared/i18n/app-actions';
import { BOARD_CHANNELS } from '../shared/requests/boards';
import { NOTE_CHANNELS } from '../shared/requests/notes';
import { APP_SETTING_CHANNELS } from '../shared/requests/app-setting-actions';
import { HISTORY_CHANNELS } from '../shared/requests/history-actions';
import { REQUEST_POLICY } from '../shared/request-policy';
import { ENGINE_IDS } from '../shared/contracts';
import { LOCAL_MODEL_ACTIONS, LOCAL_MODELS_PUBLIC } from '../shared/engine-release-data';
import { isPublicEngine } from '../logic/engines';
import { actionFlags, actionPolicy, appActionEffect, CARDLESS_ACTIONS, describeAppAction, DESCRIBED_APP_ACTIONS, type AppActionEffect } from './app-action-descriptions';
import { APP_ACTION_ARGS_ENGLISH } from './app-action-args-english';
import type { createInput, CreateCheck, ExtraKey } from './app-action-create-session';
import { agentTools } from './agent-tools-native';
import { englishAppAction } from './app-action-english';

export interface AppActionEntry {
  /** channel.kind (e.g. request.rename-session, bridge.attachText) */
  name: string;
  channel: AppActionChannel;
  kind: string;
  /** JSON Schema-like arguments. For kinds with multiple branches such as first-run, variants lists conditions and required and optional fields per branch. */
  params: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    variants?: Array<{ when: Record<string, unknown>; required: string[]; optional: string[] }>;
  };
  /** Korean description from app-action-korean.ts, used only without a description override. */
  doc?: string;
  /**
   * Screen command AI grade from commands.ts (channel screen, name screen.<id>, kind command ID). Missing or unknown grades are closed.
   * Screen params include value arguments from screen-ai-commands.ts and optional sessionId for view commands.
   */
  ai?: ScreenCommandAi;
}

/** Look beside dist/backend/index.cjs or in build output when running from src/backend. */
const CATALOG_FILE = 'app-actions.json';
const CATALOG_PATHS = [join(__dirname, CATALOG_FILE), join(__dirname, '..', '..', 'dist', 'backend', CATALOG_FILE)];

let loading: Promise<readonly AppActionEntry[]> | undefined;
const indexes = new WeakMap<readonly AppActionEntry[], Map<string, AppActionEntry>>();

const isEntry = (value: unknown): value is AppActionEntry => {
  const item = value as Partial<AppActionEntry> | null;
  return !!item && typeof item.name === 'string' && typeof item.channel === 'string' && typeof item.kind === 'string'
    && !!item.params && typeof item.params === 'object' && !!item.params.properties;
};

async function readCatalog(): Promise<readonly AppActionEntry[]> {
  for (const path of CATALOG_PATHS) {
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(isEntry).filter(entry => LOCAL_MODELS_PUBLIC || !LOCAL_MODEL_ACTIONS.includes(entry.name)).map(releaseEntry);
    } catch {
      // Leave the catalog empty on corruption and warn below.
    }
    break;
  }
  console.warn('앱 동작 목록(app-actions.json)을 읽지 못해 빈 목록으로 둡니다. 빌드가 만들어 주는 파일입니다.');
  return [];
}

const engineOnly = (values: readonly unknown[]) => values.length > 0 && values.every(value => (ENGINE_IDS as readonly unknown[]).includes(value));
/** Once on load, remove hidden engines from engine-only enums, required lists and property groups keyed solely by engine name. */
function releaseShape(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map(releaseShape);
  if (!raw || typeof raw !== 'object') return raw;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((key === 'enum' || key === 'required') && Array.isArray(value) && engineOnly(value)) out[key] = value.filter(isPublicEngine);
    else if (key === 'properties' && value && typeof value === 'object' && engineOnly(Object.keys(value))) {
      out.properties = Object.fromEntries(Object.entries(value).filter(([name]) => isPublicEngine(name)).map(([name, item]) => [name, releaseShape(item)]));
    } else out[key] = releaseShape(value);
  }
  return out;
}
const releaseEntry = (entry: AppActionEntry): AppActionEntry => ({ ...entry, params: releaseShape(entry.params) as AppActionEntry['params'] });

/** Cache the generated catalog on first use. On failure warn once and cache an empty list. */
export function loadAppActionCatalog(): Promise<readonly AppActionEntry[]> {
  loading ??= readCatalog();
  return loading;
}

/** Look up channel.kind using a name index built once per catalog. */
export function getAppAction(catalog: readonly AppActionEntry[], name: string): AppActionEntry | undefined {
  let index = indexes.get(catalog);
  if (!index) {
    index = new Map(catalog.map(entry => [entry.name, entry]));
    indexes.set(catalog, index);
  }
  return index.get(name);
}

/** Prefer overrides, then the first contract sentence, then the name. Outside Korean, try English overrides and app-action-english.ts before the sentence. */
export function appActionSummary(entry: AppActionEntry, language: EngineLanguage): string {
  const described = describeAppAction(entry.name, language);
  if (language === 'ko') return described ?? entry.doc ?? entry.name;
  return described ?? englishAppAction(entry.name) ?? entry.doc ?? entry.name;
}

const VIEW_NAME = /^(list|read|get|search|tree|locate|find|status|preview|quick|open)/;

/**
 * Estimate base without arguments from request-policy.ts access for requests (view maps to read), otherwise mirror readAction in src/host/request-gate.ts.
 * The host independently enforces its request gate at dispatch.
 */
export function defaultAppActionBase(entry: AppActionEntry): 'read' | 'change' {
  const { channel, kind } = entry;
  // Screen commands are graded separately (aj_grade) from data reads.
  if (channel === 'screen') return 'change';
  if (channel === 'request') return Object.hasOwn(REQUEST_POLICY, kind) && REQUEST_POLICY[kind as keyof typeof REQUEST_POLICY].access === 'view' ? 'read' : 'change';
  if (channel === 'bridge') return kind === 'searchSessions' || kind === 'sessionTurns' ? 'read' : 'change';
  // Map view to read and change to change from note and board channel tables without prefix guesses.
  if (channel === 'notes') return NOTE_CHANNELS[`lair:${kind}` as keyof typeof NOTE_CHANNELS] === 'view' ? 'read' : 'change';
  if (channel === 'boards') return BOARD_CHANNELS[`lair:${kind}` as keyof typeof BOARD_CHANNELS] === 'view' ? 'read' : 'change';
  // Apply the same view and change mapping to history and app settings effect tables.
  if (channel === 'history') return HISTORY_CHANNELS[`lair:${kind}` as keyof typeof HISTORY_CHANNELS] === 'view' ? 'read' : 'change';
  if (channel === 'app') return APP_SETTING_CHANNELS[`lair:${kind}` as keyof typeof APP_SETTING_CHANNELS] === 'view' ? 'read' : 'change';
  return VIEW_NAME.test(kind) || kind === 'check-ignored' || kind === 'scripts' || kind === 'exists' ? 'read' : 'change';
}

// Outcome classification

/** Map outcome values after applying action-specific decisions in aj_verdict. */
const OUTCOME_COMMON: Readonly<Record<string, AppActionOutcome>> = {
  done: 'done', applied: 'done', nothing: 'done', cleaned: 'done', undone: 'done', discarded: 'done', merged: 'done', synced: 'done', rechecked: 'done',
  written: 'done', trashed: 'done', updated: 'done', pass: 'done',
  scheduled: 'accepted', pending: 'accepted', accepted: 'accepted',
  blocked: 'blocked', stale: 'blocked', skipped: 'blocked', held: 'blocked', refused: 'blocked',
  conflict: 'conflict', 'sync-conflict': 'conflict',
  partial: 'partial', 'recovery-needed': 'partial',
  failed: 'failed', fail: 'failed', 'rolled-back': 'failed',
  unknown: 'unknown',
};

/** These ScreenCommandResult.ok:false codes indicate unmet preconditions because the app rejected execution before it began. */
const SCREEN_CODES: ReadonlySet<string> = new Set(['hidden', 'blocked', 'target-not-visible', 'not-ready', 'no-window', 'remote-denied', 'closed']);

/** Treat {partial:true, error} from these actions as partial success before applying generic error handling. */
const PARTIAL_APP_ACTIONS: ReadonlySet<string> = new Set([
  'app.remove-restore-leftover', 'app.remote-device-rename', 'app.remote-device-view-only', 'app.remote-device-revoke',
  'app.remote-screen-off', 'app.remote-screen-kick', 'app.remote-host-rename',
  'app.remote-tailscale-serve', 'app.remote-device-revoke-all',
]);

/** Actions whose pending card may raise a chat to full access. */
const RAISE_ACTIONS: ReadonlySet<string> = new Set(['request.set-session-approval', 'request.set-new-chat-approval', 'request.set-approval-consent',
  'request.quick-setup', 'request.settings-proposal', 'request.respond-approval', 'screen.chat-approval-full', 'app.records-restore']);
/** Exempt reversible pairs and reads such as list-restore-leftovers from irreversible name matches. */
const REVERSIBLE_PAIR: ReadonlySet<string> = new Set(['boards.board-delete-cards', 'boards.board-restore-cards', 'app.list-restore-leftovers', 'app.records-restore-inspect']);
/** Strip model-supplied gate and origin fields. The main process derives origin, the channel and kind determine kind, and obsolete allowParent is ignored. */
export const STRIPPED_ARGS: ReadonlySet<string> = new Set(['by', 'byDevice', 'byFrom', 'remote', 'actor', 'sentFrom', 'kind', 'appAction', 'tempVisible', 'noApprovalMode', 'noElicitation', 'allowParent', 'planStepToken', 'budgetSize', 'omitMissingFolders', 'spoken']);
/** Check remote device status before approval to show how many devices will be revoked. */
const REVOKE_ALL = 'app.remote-device-revoke-all';

export const RESULT_BYTES = 4 * 1024;
/** Room for the largest page of history.read-delegation and its wrapper. */
const DELEGATION_RESULT_BYTES = 17 * 1024;

function judgeTables() {
  return { lean: resultFacts('', { ok: true }, false), outcomes: Object.entries(OUTCOME_COMMON).map(([name, value]) => ({ name, value })),
    blocked: [...SCREEN_CODES], partial: [...PARTIAL_APP_ACTIONS], cardless: [...CARDLESS_ACTIONS], raises: [...RAISE_ACTIONS],
    reversible: [...REVERSIBLE_PAIR], revoke: REVOKE_ALL, stripped: [...STRIPPED_ARGS], preview: SCREEN_PREVIEW_ARG, byteLimit: SCREEN_COMMAND_ARGS_MAX_BYTES,
    dataLimit: SCREEN_COMMAND_DATA_MAX_BYTES, resultBytes: RESULT_BYTES, delegationBytes: DELEGATION_RESULT_BYTES };
}

interface CheckIssue {
  issue: '' | 'reserved' | 'required' | 'unknown' | 'type' | 'length' | 'value' | 'bytes' | 'schema';
  field: string;
  position: number;
}

export interface ActionDecision extends CheckIssue {
  titleKo: string;
  titleEn: string;
  standalone: '' | 'read' | 'single';
  instruct: boolean;
  digest: string;
  targets: string[];
  page: '' | 'longValue' | 'whole' | 'report' | 'list';
  retry: boolean;
  guide: boolean;
  remote: boolean;
  limit: number;
  display: 'read' | 'view' | 'change';
  effect: AppActionEffect;
  grade: ScreenCommandAi | '';
  unknownOrigin: boolean;
  irreversible: boolean;
  tidy: boolean;
  undo: '' | 'setting' | 'same';
  ask: boolean;
  workspace: boolean;
  full: boolean;
  automatic: boolean;
  probe: '' | 'always' | 'override' | 'consent' | 'card' | 'revert' | 'apply';
  questions: string[];
  relation: '' | 'parentOnlyThis' | 'owner' | 'children' | 'detach';
  resolveParent: boolean;
  parentBy: boolean;
  here: boolean;
  userRules: boolean;
  creation: CreateCheck;
  follow: ExtraKey[];
  titleIssue: boolean;
  roles: ReadonlyMap<string, string>;
  details: string;
  createLines: string;
}

const stringValue = (v: unknown) => typeof v === 'string' ? v : '';
const boolValue = (v: unknown) => typeof v === 'boolean' ? String(v) : '';
const numberValue = (v: unknown) => typeof v === 'number' ? String(v) : '';
const arraySize = (v: unknown) => Array.isArray(v) ? v.length : 0;
const objectValue = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

const scalar = (value: unknown) => typeof value === 'number' ? String(value) : value !== null && typeof value === 'object' ? '' : JSON.stringify(value) ?? '';

function actionSchema(entry?: AppActionEntry, generated?: ReadonlySet<string>) {
  const params = entry?.params;
  return {
    fields: Object.entries(params?.properties ?? {}).flatMap(([name, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const spec = value as Record<string, unknown>;
      return [{
        name, scalar: stringValue(spec.type), types: (Array.isArray(spec.type) ? spec.type : [spec.type]).filter((v): v is string => typeof v === 'string'),
        choices: Array.isArray(spec.enum) ? spec.enum.map(scalar) : [], enumerated: Array.isArray(spec.enum),
        maximum: numberValue(spec.maximum), minimum: numberValue(spec.minimum), limit: numberValue(spec.maxLength),
      }];
    }),
    required: params?.required ?? [],
    variants: (params?.variants ?? []).map(({ when, required }) => ({
      tests: Object.entries(when).map(([name, value]) => ({ name, value: scalar(value) })), required,
    })),
    generated: [...generated ?? []],
  };
}
const emptySchema = actionSchema();
const slots = new WeakMap<AppActionEntry, number>();
let nextSlot = 0;

function checkInput(entry: AppActionEntry | undefined, args: Record<string, unknown>, generated: ReadonlySet<string>, standalone = false) {
  const slot = entry ? standalone ? -2 : slots.get(entry) ?? nextSlot : -1;
  const schema = slot === -2 || slot === nextSlot ? actionSchema(entry, generated) : emptySchema;
  const values = entry ? Object.entries(args).flatMap(([name, value]) => value === undefined ? [] : [{
    name, tag: entry.channel === 'screen' ? typeof value : value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value,
    raw: scalar(value), units: stringValue(value).length, integer: Number.isInteger(value), finite: typeof value !== 'number' || Number.isFinite(value),
  }]) : [];
  return { slot, schema, values };
}

function checked<T extends CheckIssue>(entry: AppActionEntry | undefined, input: ReturnType<typeof checkInput>, reply: T): T {
  if (reply.issue === 'schema') throw new Error('App action schema slot mismatch');
  if (entry && input.slot === nextSlot) slots.set(entry, nextSlot++);
  // Native UTF-8 conversion cannot round-trip a lone UTF-16 surrogate in an unknown key.
  if (reply.position >= 0) reply.field = input.values[reply.position].name;
  return reply;
}

// The order of these fields is also the duplicate-key wire format.
const INSTRUCTIONS = new Map<string, [string, string[]]>([
  ['request.send', ['text', ['itemId', 'text']]], ['request.prepare-send', ['text', ['itemId', 'text']]],
  ['request.queue-edit', ['text', ['itemId', 'text']]], ['request.repeat-turn', ['id', ['turnId']]],
  ['request.queue-send', ['id', ['itemId']]], ['request.queue-resume', ['resume', []]],
  ['request.branch-create', ['branch', ['atTurnId', 'input.text', 'input.send.text', 'input.send.extra']]],
]);
export const instructionAction = (name: string) => INSTRUCTIONS.has(name);
const actionTitles = new WeakMap<AppActionEntry, { titleKo: string; titleEn: string }>();

function admissionFacts(entry: AppActionEntry, args: Record<string, unknown>, base: AppActionEffect, slot: number,
  self: string, origin: boolean, remote: boolean, ids: unknown[]) {
  const { name, kind, channel } = entry;
  const { sessionId } = args;
  let bytes = 0;
  if (channel === 'screen') {
    const { sessionId: _target, ...values } = args;
    bytes = Buffer.byteLength(JSON.stringify(values));
  }
  const instruction = INSTRUCTIONS.get(name);
  const send = objectValue(args.input).send;
  const knownTitle = actionTitles.has(entry);
  return {
    name, kind, channel, ai: stringValue(entry.ai), base, origin, slot,
    ko: knownTitle ? '' : appActionSummary(entry, 'ko'), en: knownTitle ? '' : appActionSummary(entry, 'en'),
    instruction: instruction?.[0] ?? '', send: !!send && typeof send === 'object' && !Array.isArray(send),
    parts: instruction?.[1].map(path => stringValue(path.split('.').reduce<unknown>((value, key) => objectValue(value)[key], args))) ?? [],
    targets: ids.map(id => typeof id === 'string' && id !== self), offset: Object.hasOwn(entry.params.properties, 'offset'),
    bytes,
    remote, approval: stringValue(args.approval), consent: args.consent === true, on: boolValue(args.on),
    style: stringValue(objectValue(args.answers).workStyle), action: stringValue(args.action),
    decision: stringValue(args.decision), raise: args.raiseToFull === true,
    parent: args.parentSessionId !== undefined, ownParent: args.parentSessionId === self, thisParent: args.parentSessionId === 'this',
    path: typeof args.projectPath === 'string', place: args.place !== undefined, folderless: args.noFolder === true,
    otherSession: typeof sessionId === 'string' && sessionId !== self, projectRules: args.commonEngines === undefined,
    commonCount: Array.isArray(args.commonEngines) ? args.commonEngines.length : -1,
  };
}

// Only key names cross here. The original values are formatted after visibleArgs and live title lookup.
function argumentKeys(args: Record<string, unknown>): string[] {
  const names = new Set<string>();
  function visit(value: unknown, depth: number): void {
    if (depth > 6 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (let i = 0; i < Math.min(50, value.length); i++) visit(value[i], depth + 1);
    } else {
      for (const [key, child] of Object.entries(value)) { names.add(key); visit(child, depth + 1); }
    }
  }
  visit(args, -1);
  return [...names];
}

export type CardDecision = Pick<ActionDecision, 'roles' | 'details' | 'createLines'>;
type NativeCard = Omit<CardDecision, 'roles'> & { roles: string[] };

export function judgeCard(name: string, args: Record<string, unknown>, cards: CardInput, create: ReturnType<typeof createInput>): CardDecision {
  const keys = argumentKeys(args);
  const reply = judgeApi().ajCard(name, cards, create, keys);
  return { ...reply, roles: new Map(keys.map((key, index) => [key, reply.roles[index]])) };
}

export interface CardInput {
  paths: Record<string, string>[];
  captures: Record<string, string | boolean | number>[];
  logins: Record<string, string>[];
  approval: string;
}

// The state is local to one AppActionRunner. The global rule cache below is
// used by catalog and plan callers only.
export interface ActionState { readonly __run: unique symbol }
export interface ActionOrigin {
  chain: string; prefix: string; inherited: number; parent: string; here: string; there: string;
  missing: boolean; temporary: boolean; own: boolean;
}
interface RunStart {
  state: ActionState;
  origin: ActionOrigin;
  input: { explicit: boolean; engine: string; hasModel: boolean; parent: string; hasParent: boolean; fallback: string; owners: string[];
    now: number; closed: boolean; turn: string; child: boolean; edit: boolean; hasId: boolean; ko: boolean; foreignOwner: boolean; missingSession: boolean };
  access: { mode: string; automatic: boolean; consent: boolean; elevated: boolean; question: string; actions: string[];
    proposals: { id: string; before: string; after: string }[]; picked: string[] };
}
export interface ActionEvent {
  uses: string[]; login: string;
  answer: string; closed: boolean; enabled: boolean; now: number; here: string;
  shown: string; current: string; empty: boolean; denied: boolean; invalid: boolean; detail: boolean;
  devices: string; door: string; unavailable: boolean; tag: string; folded: string; tags: { id: string; name: string; display: string }[];
}
export interface ActionJobs {
  jobs: string[]; count: number; bound: number; trail: string[];
  index?: number; step?: ExtraKey; code?: string; outcome?: AppActionOutcome; success?: boolean;
  recorded?: ResultDecision['recorded']; list?: ResultDecision['list']; text?: string; hint?: string; guide?: boolean;
}
type NativeAdmission = Omit<ActionDecision, 'roles' | 'targets'> & {
  roles: string[]; targets: number[]; engineChoice: number; run: number; jobs: string[]; count: number; bound: number; trail: string[];
};
export interface QueueDecision {
  key: string; pending: number; held: number; waiting: number; count: number; place: number;
  queued: number; turn: number; steer: number; wrap: boolean; queueHeld: boolean; stopped: boolean;
}
interface QueuePair { name: string; value: string }
interface PlanRaw {
  object: boolean; known: boolean; shell: boolean; name: string; channel: string; alone: boolean;
  command: boolean; args: boolean; remote: boolean; project: boolean; common: number;
}
interface PlanSpec extends Pick<ActionDecision, 'effect' | 'instruct' | 'digest' | 'creation' | 'follow' | 'ask' | 'workspace' |
  'full' | 'automatic' | 'probe' | 'questions' | 'irreversible' | 'guide'> {
  name: string; target: boolean; path: boolean; action: string; tree: string; valid: boolean;
  method: string; units: number; nul: boolean;
}
export interface PlanEvent {
  answer: string; stopped: boolean; closed: boolean; enabled: boolean; automatic: boolean; now: number; present: boolean; origin: ActionOrigin;
  path: string; registered: boolean; dir: boolean; head: string; fingerprint: string; approval: string;
  tag: string; folded: string; tags: ActionEvent['tags']; human: boolean;
}
export interface PlanJobs {
  run: number; id: string; jobs: string[]; indices: number[]; text: string; error: boolean;
  count: number; bound: number; trail: string[]; added: number; skipped: number; irreversible: boolean;
  previews: number[]; light: number[]; fingerprint: boolean; later: boolean; head: string;
  recorded: ResultDecision['recorded']; code: string; outcome: AppActionOutcome; child: number; part: ExtraKey; compact: boolean;
  reason: string; failed: number; overall: AppActionOutcome; read: boolean; guide: boolean; accepted: number;
  left: string; dirty: boolean; completed: number[]; statuses: ('done' | 'failed' | 'skipped' | 'not-run')[]; outcomes: AppActionOutcome[]; small: number[];
}
interface RunApi {
  aaQueue(state: ActionState, run: number, found: boolean, previous: string[], request: string, queue: QueuePair[], turns: { id: string; steers: QueuePair[] }[]): ActionJobs & QueueDecision;
  aaNew(tables: ReturnType<typeof judgeTables>, initial: number, extend: number, window: number): ActionState;
  aaStart(state: ActionState, input: RunStart['input'], origin: ActionOrigin, access: RunStart['access'],
    ask: ReturnType<typeof admissionFacts>, flags: ReturnType<typeof actionFlags>, create: ReturnType<typeof createInput>,
    cards: CardInput, keys: string[], schema: ReturnType<typeof actionSchema>, args: ReturnType<typeof checkInput>['values']): NativeAdmission;
  aaResume(state: ActionState, run: number, access: RunStart['access'], closed: boolean, now: number): ActionJobs;
  aaNext(state: ActionState, run: number, event: ActionEvent): ActionJobs;
  aaReply(state: ActionState, run: number, reply: { answer: string; sent: boolean; created: boolean; delegationGone: boolean; masked: string },
    result: ReturnType<typeof resultFacts>, page: ReturnType<typeof pageFacts>): ActionJobs;
  aaAbandon(state: ActionState, run: number): boolean;
  aaExtend(state: ActionState, chain: string, shown: number, accepted: boolean, closed: boolean): boolean;
  aaLimit(state: ActionState, chain: string): number;
  apOutline(size: number, combined: boolean, session: boolean, limit: number, bytes: number, maximum: number, raw: PlanRaw[]): { issue: string; checks: string[] };
  apStart(state: ActionState, turn: string, spelling: string, specs: PlanSpec[]): PlanJobs;
  apProjects(state: ActionState, run: number, paths: { ok: boolean; path: string; registered: boolean; problem: boolean }[]): PlanJobs;
  apReady(state: ActionState, run: number, mode: string, automatic: boolean, closed: boolean, knownOrigin: boolean,
    bases: { found: boolean; problem: boolean; preview: boolean; error: boolean; head: string; fingerprint: string; dirty: boolean }[]): PlanJobs;
  apProbe(state: ActionState, run: number, access: RunStart['access']): PlanJobs;
  apNext(state: ActionState, run: number, event: PlanEvent): PlanJobs;
  apReply(state: ActionState, run: number, answer: string, sent: boolean, created: boolean, result: ReturnType<typeof resultFacts>): PlanJobs;
  apQueue(state: ActionState, run: number, found: boolean, previous: string[], request: string, queue: QueuePair[], turns: { id: string; steers: QueuePair[] }[]): PlanJobs & QueueDecision;
  apStop(state: ActionState, approval: string): string;
  apAbandon(state: ActionState, run: number): boolean;
  apFinish(state: ActionState, run: number, text: string, error: boolean, closed: boolean[], keep: number): string[];
}
export const runApi = () => agentTools() as unknown as RunApi;
export const newActionState = (initial: number, extend: number, window: number) => runApi().aaNew(judgeTables(), initial, extend, window);

export function actionReply(state: ActionState, run: number, name: string, result: unknown, screen: boolean, reply: Parameters<RunApi['aaReply']>[2]) {
  const data = objectValue(result);
  return runApi().aaReply(state, run, reply, resultFacts(name, data, screen), pageFacts(data));
}

export function planReply(state: ActionState, run: number, name: string, answer: string, sent: boolean, result: unknown) {
  const data = objectValue(result);
  return runApi().apReply(state, run, answer, sent, typeof data.sessionId === 'string', resultFacts(name, data, false));
}

export function judgeAdmission(entry: AppActionEntry, args: Record<string, unknown>, self: string, origin: boolean,
  remote: boolean, plan: boolean, generated: ReadonlySet<string>, create: ReturnType<typeof createInput>, cards: CardInput, single?: RunStart) {
  const policy = actionPolicy(entry.name, defaultAppActionBase(entry), args);
  const validate = entry.channel === 'screen' || plan ? entry : undefined;
  const input = checkInput(validate, args, generated, !!single);
  const ids = [args.sessionId, ...(Array.isArray(args.sessionIds) ? args.sessionIds : [])];
  const facts = admissionFacts(entry, args, policy.effect, input.slot, self, origin, remote, ids);
  const keys = argumentKeys(args);
  const raw = checked(single ? undefined : validate, input, single
    ? runApi().aaStart(single.state, single.input, single.origin, single.access, facts, actionFlags(args), create, cards, keys, input.schema, input.values)
    : judgeApi().ajAdmit(rules(), facts, actionFlags(args), create, cards, keys, input.schema, input.values));
  const titles = actionTitles.get(entry) ?? { titleKo: raw.titleKo, titleEn: raw.titleEn };
  actionTitles.set(entry, titles);

  const decision: ActionDecision = { ...raw, ...titles, targets: raw.targets.map(index => ids[index] as string), roles: new Map(keys.map((key, index) => [key, raw.roles[index]])) };
  return { decision, closed: policy.closed, engineChoice: raw.engineChoice, run: raw.run, first: { jobs: raw.jobs, count: raw.count, bound: raw.bound, trail: raw.trail } };
}

export function judgeFilledParams(entry: AppActionEntry, args: Record<string, unknown>, generated: ReadonlySet<string>): CheckIssue {
  const input = checkInput(entry, args, generated);
  return checked(entry, input, judgeApi().ajParams(rules(), input.slot, input.schema, input.values));
}

interface JudgeState { readonly __judge: unique symbol }
interface JudgeApi {
  ajAdmit(state: JudgeState, ask: ReturnType<typeof admissionFacts>, flags: ReturnType<typeof actionFlags>, create: ReturnType<typeof createInput>,
    cards: CardInput, keys: string[], schema: ReturnType<typeof actionSchema>, args: ReturnType<typeof checkInput>['values']): NativeAdmission;
  ajCard(name: string, cards: CardInput, create: ReturnType<typeof createInput>, keys: string[]): NativeCard;
  ajParams(state: JudgeState, slot: number, schema: ReturnType<typeof actionSchema>, args: ReturnType<typeof checkInput>['values']): CheckIssue;
  ajRulesNew(tables: ReturnType<typeof judgeTables>): JudgeState;
  aaInvalid(state: JudgeState, multiple: boolean, known: boolean, shell: boolean, raw: string, lower: string, names: { name: string; value: string }[], max: number):
    { issue: 'usePlan' | 'shellAction' | 'argsObjectSingle' | 'unknown'; near: string[] };
}
const judgeApi = () => agentTools() as unknown as JudgeApi;
let judgeState: JudgeState | undefined;
const rules = () => judgeState ??= judgeApi().ajRulesNew(judgeTables());

// Preserve absent vs null, explicit false and empty arrays. Pass counts without copying files or large page bodies.
function resultFacts(name: string, r: Record<string, unknown>, screen: boolean) {
  const video = objectValue(r.record);
  return {
    dataBytes: screen && r.data !== undefined ? Buffer.byteLength(JSON.stringify(r.data) ?? '') : 0,
    ok: boolValue(r.ok), code: stringValue(r.code), status: stringValue(r.status), partial: r.partial === true,
    error: r.error === null ? 'null' : boolValue(r.error) || typeof r.error, errorSize: stringValue(r.error).length,
    failed: arraySize(r.failed), failedKeys: Object.keys(objectValue(r.failed)).length,
    outcome: stringValue(r.outcome), reported: 'outcome' in r, trash: 'trash' in r, trashed: boolValue(r.trashed),
    conflict: r.conflict != null, save: stringValue(objectValue(r.save).kind), consent: arraySize(r.consent),
    actions: Array.isArray(r.results) && name.startsWith('common-rules.') ? r.results.map(item => stringValue(item?.action)) : [],
    items: Array.isArray(r.items) && name === 'request.settings-apply-from'
      ? r.items.map(item => ({ name: stringValue(item?.status), value: stringValue(item?.reason) })) : [],
    enabled: r.enabled === true, registered: boolValue(r.registered), video: video.enabled === true, videoRegistered: boolValue(video.registered),
    supported: boolValue(r.supported), current: boolValue(r.isDefault), failures: numberValue(r.failedCount),
    removed: numberValue(r.removed), imported: numberValue(r.imported),
    conflicts: arraySize(r.conflicts), conflictCount: numberValue(r.conflictCount), applied: arraySize(r.applied), appliedCount: numberValue(r.appliedCount),
    skipped: arraySize(r.skipped), skippedCount: numberValue(r.skippedCount), added: arraySize(r.added), addedCount: numberValue(r.addedCount),
  };
}

function pageFacts(r: Record<string, unknown>) {
  const end = r.nextOffset ?? r.total;
  const safe = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
  const valid = safe(r.offset) && safe(end);
  return {
    keys: valid ? Object.keys(r) : [], items: Array.isArray(r.items) ? r.items.length : -1,
    sessions: Array.isArray(r.sessions) ? r.sessions.length : -1, start: safe(r.offset) ? r.offset : 0, end: safe(end) ? end : 0,
    valid, next: Object.hasOwn(r, 'nextOffset'), numeric: safe(r.nextOffset),
  };
}

export interface ResultDecision {
  outcome: AppActionOutcome;
  list: '' | 'items' | 'sessions';
  oversized: boolean;
  success: boolean;
  recorded: 'done' | 'unknown' | 'failed';
}

let candidates: readonly AppActionEntry[] | undefined;
export function nearActionNames(catalog: readonly AppActionEntry[], raw: string, max = 3): string[] {
  return invalidAction(catalog, raw, false, false, false, max).near;
}

export function invalidAction(catalog: readonly AppActionEntry[], raw: string, multiple: boolean, known: boolean, shell: boolean, max = 3) {
  const names = candidates === catalog ? [] : catalog.map(({ name }) => ({ name, value: name.toLowerCase() }));
  const result = judgeApi().aaInvalid(rules(), multiple, known, shell, raw, raw.toLowerCase(), names, catalog.length ? max : 0);
  if (catalog.length) candidates = catalog;
  return result;
}

// The same catalog promise backs run and find. Resolve guide bodies directly from ENGINE_TEXT.
const CHANNEL_RANK: Record<AppActionChannel, number> = { request: 0, changes: 1, bridge: 2, 'project-files': 3, 'common-memory': 4, memory: 5, 'common-rules': 6, 'project-rules': 7, notes: 10, boards: 11, history: 12, app: 13, screen: 14 };
const GUIDE_TOPICS = {
  'guide.memory': 'memory', 'guide.questions': 'question', 'guide.new-work': 'newWork', 'guide.app-actions': 'appActions',
  'guide.sub-conversations': 'subSessions', 'guide.server-lifetime': 'processLifetime', 'guide.delegation': 'delegationGuide',
  'guide.run-app-action': 'runAppActionGuide', 'guide.browser': 'browserGuide',
} as const;
type Guide = typeof GUIDE_TOPICS[keyof typeof GUIDE_TOPICS] | 'worktreeMergeGuide' | 'taskScriptGuide';
interface Finder { readonly __appFind: unique symbol }
interface FindAsk { topic: string; lower: string; scoped: boolean; channel: string; offset: number; language: string }
interface FindName { name: string; channel: string; desc: boolean }
interface FindRow { id: number; ko: string; en: string; ai: string; effect: string; params: string; hidden: string[]; extraKo: string; extraEn: string }
interface FindField { lower: string; text: string; keys: string }
interface FindPair { name: string; value: string }
interface FindReply { need: number; ids: number[]; labels: boolean; text: string; guide: Guide | ''; reuse: boolean }
interface FindNative {
  appFindNew(channels: { name: string; rank: number }[], topics: FindPair[], ko: string, en: string): Finder;
  appFind(state: Finder, ask: FindAsk, loaded: boolean, names: FindName[], rows: FindRow[], fields: FindField[], labels: FindPair[]): FindReply;
}

let finder: Finder | undefined;
let catalogData: readonly AppActionEntry[] | undefined;
// Pruv marks only exact names, guide keys and initial default pages. Never retain free-form queries.
const direct = new Map<string, Pick<FindReply, 'text' | 'guide'>>();

function findText({ text, guide }: Pick<FindReply, 'text' | 'guide'>, language: EngineLanguage): string {
  if (!guide) return text;
  const body = engineText(ENGINE_TEXT.appRules, language)[guide]();
  return text.slice(0, -1) + ',"guide":' + JSON.stringify(body) + '}';
}

function findField(entry: AppActionEntry): FindField {
  return {
    lower: entry.name.toLowerCase(),
    text: [describeAppAction(entry.name, 'ko'), describeAppAction(entry.name, 'en'), englishAppAction(entry.name), entry.doc].filter(Boolean).join(' ').toLowerCase(),
    keys: Object.keys(entry.params.properties).map(key => key.toLowerCase()).join('\0'),
  };
}

/** Cold calls supply only the data requested by Pruv. A warm lookup takes one synchronous call. */
export async function findAppAction(query: string, channel: unknown, offset: unknown, language: EngineLanguage,
  hidden: Readonly<Record<string, ReadonlySet<string>>>, create: string, extra: (language: EngineLanguage) => Record<string, unknown>): Promise<string | undefined> {
  // Clip in UTF-16 before replacing malformed input, then use JS case folding (including contextual sigma).
  const topic = query.trim().replace(/[\0\uD800-\uDFFF]/gu, '\uFFFD');
  const ask = { topic, lower: topic.toLowerCase(), language, scoped: channel !== undefined,
    channel: typeof channel === 'string' ? channel.replace(/[\0\uD800-\uDFFF]/gu, '\uFFFD') : '',
    offset: typeof offset === 'number' && Number.isSafeInteger(offset) ? offset : 0 };
  const key = ask.offset === 0 ? JSON.stringify([language, ask.scoped, ask.channel, topic]) : '';
  const cached = key && direct.get(key);
  if (cached) return findText(cached, language);
  const api = agentTools() as unknown as FindNative;
  const state = finder ??= api.appFindNew(APP_ACTION_CHANNELS.map(name => ({ name, rank: CHANNEL_RANK[name] })),
    Object.entries(GUIDE_TOPICS).map(([name, value]) => ({ name, value })),
    appActionText.in('ko', 'appActions.tools.paneSetRequest'), appActionText.in('en', 'appActions.tools.paneSetRequest'));
  // Include names on the first catalog call. Let Pruv handle possible refusals and guides before any I/O.
  let reply = !catalogData && (!ask.scoped || Object.hasOwn(CHANNEL_RANK, ask.channel)) && !Object.hasOwn(GUIDE_TOPICS, topic)
    ? undefined : api.appFind(state, ask, false, [], [], [], []);
  if (!reply || reply.need === 1) {
    const catalog = await loadAppActionCatalog();
    // Concurrent first calls share the load. Supply all requested data synchronously after it resolves.
    const names = catalogData ? [] : catalog.map(({ name, channel }) => ({ name, channel, desc: DESCRIBED_APP_ACTIONS.has(name) }));
    reply = api.appFind(state, ask, true, names, [], [], []);
    catalogData = catalog;
  }
  if (reply.need === 2 || reply.need === 3) {
    const catalog = catalogData!;
    const rows = reply.ids.map(id => {
      const entry = catalog[id];
      return { id, ko: appActionSummary(entry, 'ko'), en: appActionSummary(entry, 'en'), ai: typeof entry.ai === 'string' ? entry.ai : '',
        effect: appActionEffect(entry.name, {}, defaultAppActionBase(entry)).effect,
        params: JSON.stringify(entry.params), hidden: Array.from(hidden[entry.name] ?? []),
        extraKo: entry.name === create ? JSON.stringify(extra('ko')) : '', extraEn: entry.name === create ? JSON.stringify(extra('en')) : '' };
    });
    reply = api.appFind(state, ask, false, [], rows, reply.need === 3 ? catalog.map(findField) : [],
      reply.labels ? Object.entries(APP_ACTION_ARGS_ENGLISH).map(([name, value]) => ({ name, value })) : []);
  }
  if (reply.need === 4) return undefined;
  if (reply.need !== 0) throw new Error('No action entry fits the reply.');
  if (key && reply.reuse) direct.set(key, { text: reply.text, guide: reply.guide });
  return findText(reply, language);
}
