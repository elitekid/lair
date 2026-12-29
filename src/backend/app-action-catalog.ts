// scripts/build-app-actions.mjs generates dist/backend/app-actions.json at build time.
// Load it asynchronously once on first use. Search entirely in memory without disk reads.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppActionChannel, AppActionOutcome, ScreenCommandAi } from '../shared/app-action-wire';
import { APP_ACTION_CHANNELS } from '../shared/app-action-wire';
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
import { appActionEffect, describeAppAction, DESCRIBED_APP_ACTIONS } from './app-action-descriptions';
import { APP_ACTION_ARGS_ENGLISH } from './app-action-args-english';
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
 * Use only for search display. At execution the caller recomputes base through the gate.
 */
export function defaultAppActionBase(entry: AppActionEntry): 'read' | 'change' {
  const { channel, kind } = entry;
  // screenGrade classifies screen commands separately from data reads.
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

/** Return undefined outside screen and 'closed' for missing or unknown screen grades. */
export function screenGrade(entry: AppActionEntry): ScreenCommandAi | undefined {
  if (entry.channel !== 'screen') return undefined;
  return entry.ai === 'view' || entry.ai === 'setting' || entry.ai === 'read' || entry.ai === 'change' ? entry.ai : 'closed';
}

// Outcome classification

/** Map outcome values to verdicts. BY_ACTION takes precedence when the same word means different things across return contracts. */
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

/**
 * Detect failed moves in ProjectFilesResult. Return undefined to continue with other rules when relevant fields are absent.
 * For trash, trashed false means blocked. Approval alone without confirmation of the move means unknown.
 */
function judgeProjectFiles(name: string, record: Record<string, unknown>): AppActionOutcome | undefined {
  switch (name) {
    case 'project-files.trash':
      if (record.trashed === false) return 'blocked';
      return record.trashed !== true && 'trash' in record ? 'unknown' : undefined;
  }
}

/**
 * Detect board conflicts and skips. Return undefined if the relevant fields are absent.
 * Result budgets can truncate lists. Prefer total counts and fall back to list lengths.
 * With board-move conflicts, zero appliedCount means conflict. With board-attach skips, zero addedCount means failed. Otherwise each is partial.
 */
function judgeBoards(name: string, record: Record<string, unknown>): AppActionOutcome | undefined {
  const countOf = (count: unknown, list: unknown) => (typeof count === 'number' ? count : Array.isArray(list) ? list.length : 0);
  switch (name) {
    case 'boards.board-move':
      if (countOf(record.conflictCount, record.conflicts) <= 0) return undefined;
      return countOf(record.appliedCount, record.applied) > 0 ? 'partial' : 'conflict';
    case 'boards.board-attach':
      if (countOf(record.skippedCount, record.skipped) <= 0) return undefined;
      return countOf(record.addedCount, record.added) > 0 ? 'partial' : 'failed';
    default: return undefined;
  }
}

/**
 * Check history and settings failures or partial results before generic failed handling. Return undefined without relevant fields.
 * remove-unused-files with errors fails if removed is zero, otherwise it is partial. Enabling capture-shortcut-set without registration is partial because settings persisted.
 * Disabling succeeds. Unsupported set-close-behavior fails, while unsupported close-behavior reads are valid OS capability reports.
 */
function judgeHistoryApp(name: string, record: Record<string, unknown>): AppActionOutcome | undefined {
  switch (name) {
    case 'history.remove-unused-files': {
      const failedCount = typeof record.failedCount === 'number' ? record.failedCount : Array.isArray(record.failed) ? record.failed.length : 0;
      if (failedCount <= 0) return undefined;
      return typeof record.removed === 'number' && record.removed > 0 ? 'partial' : 'failed';
    }
    // enabled is the saved request value. With enabled false, no registration is expected, so return done.
    case 'app.capture-shortcut-set': {
      const video = record.record as { enabled?: unknown; registered?: unknown } | undefined;
      return (record.enabled === true && record.registered === false) || (video?.enabled === true && video.registered === false) ? 'partial' : undefined;
    }
    case 'app.set-close-behavior': return record.supported === false ? 'failed' : undefined;
    // Setting a link handler fails if the app is still not current, including failed or canSet false reads. Failed import rows imply partial or failed.
    case 'app.link-handler-set': return record.isDefault === false ? 'failed' : undefined;
    case 'app.records-import': {
      const failedCount = typeof record.failedCount === 'number' ? record.failedCount : 0;
      if (failedCount <= 0) return undefined;
      return typeof record.imported === 'number' && record.imported > 0 ? 'partial' : 'failed';
    }
    default: return undefined;
  }
}

/**
 * Detect version conflicts, partial writes and blocked saves. Return undefined without relevant fields.
 * project-rules.write and memory.write use save.kind 'conflict'. memory.forget uses the conflict field.
 * common-rules.save and resolve are blocked pending first-write consent since no files were written. Skipped or externally modified (drift) targets imply partial.
 * Both persist shared text and target records before writing files, including resolve adopt, so even all same or drift results can reflect saved changes.
 */
function judgeSaves(name: string, record: Record<string, unknown>): AppActionOutcome | undefined {
  switch (name) {
    case 'project-rules.write':
    case 'memory.write': return (record.save as { kind?: unknown } | undefined)?.kind === 'conflict' ? 'conflict' : undefined;
    case 'memory.forget': return record.conflict !== undefined && record.conflict !== null ? 'conflict' : undefined;
    case 'common-rules.save':
    case 'common-rules.resolve': {
      if (Array.isArray(record.consent) && record.consent.length > 0) return 'blocked';
      const actions = Array.isArray(record.results) ? record.results.map(item => (item as { action?: unknown } | null)?.action) : [];
      return actions.some(action => action === 'skipped' || action === 'drift') ? 'partial' : undefined;
    }
    default: return undefined;
  }
}

/** Treat {partial:true, error} from these actions as partial success before applying generic error handling. */
const PARTIAL_APP_ACTIONS: ReadonlySet<string> = new Set([
  'app.remove-restore-leftover', 'app.remote-device-rename', 'app.remote-device-view-only', 'app.remote-device-revoke',
  'app.remote-screen-off', 'app.remote-screen-kick', 'app.remote-host-rename',
  'app.remote-tailscale-serve', 'app.remote-device-revoke-all',
]);

/**
 * Read AppActionOutcome without mutating the result. Check screen commands, error or ok:false, then failed objects like changes.commit's {failed:{…}} (empty arrays pass).
 * Finally check outcome, treating unknown values as unknown and absent fields as done.
 */
export function judgeAppActionOutcome(name: string, result: unknown): AppActionOutcome {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return 'done';
  const record = result as Record<string, unknown>;
  if (name.startsWith('screen.')) {
    if (record.ok === false) {
      // Unverified results after dispatch are unknown and must not be retried. failed means execution failed fully or partially.
      if (record.code === 'unconfirmed') return 'unknown';
      return typeof record.code === 'string' && SCREEN_CODES.has(record.code) ? 'blocked' : 'failed';
    }
    return record.status === 'started' ? 'accepted' : 'done';
  }
  if (record.ok === false) return 'failed';
  // Settings copies report each item. An unconfirmed write may have been applied, and nothing was copied if every item was rejected.
  if (name === 'request.settings-apply-from' && Array.isArray(record.items)) {
    const items = record.items as ({ status?: unknown; reason?: unknown } | null)[];
    if (items.some(item => item?.reason === 'unconfirmed')) return 'unknown';
    if (items.length && items.every(item => item?.status === 'rejected')) return 'failed';
  }
  // Dry runs return only acceptance. Keep accepted until task-dry-run-get retrieves the result.
  if (name === 'request.task-dry-run' && record.status === 'accepted') return 'accepted';
  // Partial deletions also include error. Recognize partial success before the generic error rule.
  if (PARTIAL_APP_ACTIONS.has(name) && record.partial === true) return 'partial';
  if (typeof record.error === 'string' ? record.error.length > 0 : record.error !== undefined && record.error !== null && record.error !== false) return 'failed';
  if (name.startsWith('history.') || name.startsWith('app.')) {
    const verdict = judgeHistoryApp(name, record);
    if (verdict) return verdict;
  }
  const saveVerdict = judgeSaves(name, record);
  if (saveVerdict) return saveVerdict;
  const failed = record.failed;
  if (Array.isArray(failed) ? failed.length > 0 : failed !== null && typeof failed === 'object' && Object.keys(failed).length > 0) return 'failed';
  if (name.startsWith('project-files.')) {
    const verdict = judgeProjectFiles(name, record);
    if (verdict) return verdict;
  }
  if (name.startsWith('boards.')) {
    const verdict = judgeBoards(name, record);
    if (verdict) return verdict;
  }
  if ('outcome' in record) {
    const outcome = record.outcome;
    // For reset redemption only reset means done. Failed resets are failures and unverified results remain unknown.
    if (name === 'request.account-reset-credit') {
      if (outcome === 'reset') return 'done';
      return outcome === 'nothingToReset' || outcome === 'noCredit' || outcome === 'alreadyRedeemed' || outcome === 'unsupported' || outcome === 'busy' || outcome === 'unavailable' ? 'failed' : 'unknown';
    }
    // Treat nonstrings such as compound delegation results and unlisted values as unknown.
    return typeof outcome === 'string' ? OUTCOME_COMMON[outcome] ?? 'unknown' : 'unknown';
  }
  return 'done';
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

