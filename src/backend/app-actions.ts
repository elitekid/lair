// Execute find_app_action and run_app_action for AI access to app features.
// service.ts wires dependencies. Keep classification order, search, the main process bridge, origin helpers and plan execution here.
// Search in memory. Avoid per-call snapshots, session and file listings, synchronous disk I/O and recurring timers.
import { autoApproves } from './session-approval';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { isWireText, wire, wireLocal, WireError, wireOf, type WireText } from '../shared/i18n/wire';
import type { EffectRecorder } from './automation/effect-gate';
import { AUTO_OUTPUT_HEAD_CHARS, type AutoGapRow } from './store-automation';
import { drawCardParts } from './app-action-change';
import type { AppActionBridgeMessage, AppActionCall, AppActionDisplay, AppActionDisplayEffect, AppActionOutcome, AppActionReply } from '../shared/app-action-wire';
import { APP_ACTION_CHANNELS, APP_ACTION_FAIL_CODES, APP_ACTION_CHAIN_EXTEND, APP_ACTION_CHAIN_LIMIT, APP_ACTION_DUP_WINDOW_MS, APP_ACTION_PLAN_MAX_BYTES, APP_ACTION_PLAN_MAX_STEPS, APP_ACTION_RECORDS_PER_TURN, SCREEN_COMMAND_ARGS_MAX_BYTES, SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_PREVIEW_ARG } from '../shared/app-action-wire';
import { personSent } from '../logic/send-cancel';
import { ENGINE_LABELS, type AppActionPlanCard, type AppActionRecord, type CommonMemory, type Approval, type ApprovalMode, type EngineId, type SentFrom, type SentFromRoot, type Session, type Turn, type WorktreeMergePreview } from '../shared/contracts';
import { APPROVAL_RANK, REMOTE_AI_TITLE_MAX } from '../shared/core-types';
import { BOARD_CLIP_MAX_MS } from '../shared/board-video';
import { ENGINE_TEXT, engineText, type EngineLanguage } from '../shared/engine-text';
import { SHELL_ACTIONS } from '../shared/app-action-coverage';
import { inputRedactor, visibleArgs, appActionCardTitle, appActionEffect, appActionHumanName, APP_ACTION_TOOL_NAMES, CARDLESS_ACTIONS, describeAppAction, PLAN_ALONE_ACTIONS, shellActionNotice, type AppActionEffect } from './app-action-descriptions';
import { APP_ACTION_ARGS_ENGLISH } from './app-action-args-english';
import { argLabelKey } from './app-action-arg-labels';
import { memoryWriteStop } from './memory-consent';
import { lastRulesScan } from './migrate/work-rules';
import { localExpiryText } from './expiry';
import { createSessionCardLines, createSessionLimitWarning, createSessionPlace, createSessionFollow, createSessionShapeProblem, fillCreateAccount, fillCreateEngine, createSessionParams, createSessionPrecheck, CREATE_SESSION, hasCreateExtras, resolveThisParent, stripCreateExtras, type AccountUse, type CreateFollowFailure, type CreateTagRow } from './app-action-create-session';
import { searchActions } from './app-action-search';
import { appActionSummary, defaultActions, defaultAppActionBase, foundAppAction, getAppAction, judgeAppActionOutcome, loadAppActionCatalog, screenGrade, type AppActionEntry } from './app-action-catalog';
import type { AppTool, ApprovalDecision } from './engine-contract';
import { describeReceived } from './inputs/common';
import { LOCAL_SCAN_PORTS, normalizeLocalUrl, redactScreenText } from './provider-accounts';
import type { ScheduleListResult, ScheduleLocalLog } from '../shared/schedules';
import { alignOffset, clipChars, compactRewind, fitListRows, fitSlice, largestFit, pageOf } from './requests/ai-result';
import { message } from './requests/common';
import { wireReason } from './wire-reason';
import { fillEditOmitted, joinCardLines, scheduleLinkDetails, scheduleSaveDetails, scheduleSaveProblem, taskImportDetails, PRECHECK_COMMAND_MAX, type CardParts } from './schedules';

export { actionTargetNames } from './app-action-names';

/** Approval card fields from Approval.appAction in contracts.ts. */
export type AppActionCard = NonNullable<Approval['appAction']>;

/** Result of one AppTool.call. */
type ToolResult = Awaited<ReturnType<AppTool['call']>>;

/**
 * Worktree inputs for a plan card. The service only reads and never throws. A problem blocks the step.
 * Only merge and base updates include preview and fingerprint. Light reads omit both.
 */
export interface AppActionMergeBasis {
  /** Worktree real path. */
  dir?: string;
  /** Original repository real path. */
  sourceRoot?: string;
  baseRef?: string;
  branch?: string;
  preview?: WorktreeMergePreview;
  /** Fingerprint of uncommitted worktree changes (worktrees.uncommittedFingerprint). */
  fingerprint?: string;
  problem?: string;
  /** Wire key for fixed app messages. Show problem verbatim when absent, including external or Git text. */
  problemI18n?: WireText;
}

/** Project registration checks return canonical path, name and registration status inside or outside the workspace. Use errorI18n for fixed messages, otherwise error. */
export type AppActionProjectBasis =
  | { path: string; name: string; registered: boolean }
  | { error: string; errorI18n?: WireText };

/** Only the service reads required by readAppActionMergeBasis. */
export interface AppActionMergeReads {
  /** Throw for missing worktree records or types that cannot merge. */
  record(): { dir: string; sourceRoot: string; baseRef?: string; branch?: string };
  /** Map running session IDs to actual working paths. */
  running(): Promise<Map<string, string>>;
  /** Reason a hold or active request blocks this directory, excluding own session. Return undefined if clear. */
  blocked(key: string, running: Map<string, string>, verb: 'merge' | 'clean' | 'syncBase' | 'recheck', own: ReadonlySet<string>): { text: string; i18n: WireText } | undefined;
  /** Reason a write delegation blocks a base update, if any. */
  delegationBlock(dir: string): { text: string; i18n: WireText } | undefined;
  preview(): Promise<WorktreeMergePreview>;
  fingerprint(dir: string): Promise<string>;
}

/**
 * For merge and base update cards, read the preview and uncommitted fingerprint. Match mergeChange hold checks except for the caller.
 * Never acquire a hold or throw. Report blockers in problem with problemI18n for fixed app text.
 */
export async function readAppActionMergeBasis(action: 'merge' | 'sync-base' | 'clean' | 'recheck', sessionId: string, light: boolean, reads: AppActionMergeReads): Promise<AppActionMergeBasis> {
  let record: ReturnType<AppActionMergeReads['record']>;
  try { record = reads.record(); }
  catch (error) { const i18n = wireOf(error); return { problem: message(error), ...(i18n ? { problemI18n: i18n } : {}) }; }
  const basis: AppActionMergeBasis = { dir: record.dir, sourceRoot: record.sourceRoot, baseRef: record.baseRef, branch: record.branch };
  const block = (found: { text: string; i18n: WireText } | undefined): void => {
    if (!found) return;
    basis.problem = found.text; basis.problemI18n = found.i18n;
  };
  try {
    const verb = action === 'merge' ? 'merge' : action === 'clean' ? 'clean' : action === 'sync-base' ? 'syncBase' : 'recheck';
    const keys = action === 'merge' ? [record.sourceRoot, record.dir] : [record.dir];
    const running = await reads.running();
    const own = new Set<string>([sessionId]);
    for (const key of keys) {
      block(reads.blocked(key, running, verb, own));
      if (basis.problem) break;
    }
    if (!basis.problem && action === 'sync-base') block(reads.delegationBlock(record.dir));
    if (!light && (action === 'merge' || action === 'sync-base')) {
      const [preview, fingerprint] = await Promise.all([reads.preview(), reads.fingerprint(record.dir)]);
      basis.preview = preview;
      basis.fingerprint = fingerprint;
      if (!basis.problem && preview.error) { basis.problem = preview.error; if (preview.errorI18n) basis.problemI18n = preview.errorI18n; }
      if (!basis.problem && action === 'merge' && preview.problems.length) {
        basis.problem = preview.problems.join(' ');
        const pieces = preview.problemsI18n;
        // Join reasons in array order with spaces in each language as in wireWork.worktree.mergeBlockedSource. Keep only raw text on mismatch.
        if (pieces && pieces.length === preview.problems.length) {
          const shown = pieces.map((item, index) => wireReason(new WireError(item, preview.problems[index])));
          const args = { lead: '', leadEn: '', reason: shown.map(item => item.reason).join(' '), reasonEn: shown.map(item => item.reasonEn).join(' ') };
          basis.problemI18n = pieces.length === 1 ? pieces[0] : wire('wireWork.worktree.mergeBlockedSource', args);
        }
      }
    }
  } catch (error) {
    if (basis.problem === undefined) { basis.problem = message(error); const i18n = wireOf(error); if (i18n) basis.problemI18n = i18n; }
  }
  return basis;
}

/** Service bindings. Use in-memory lookups except for worktree and path reads in plan steps. */
export interface AppActionHost {
  /** Recheck the setting on every call. */
  enabled(): boolean;
  /** User consent to app actions. Engine question responses still require a card. */
  consented(): boolean;
  recordEffect?: EffectRecorder;
  savedScheduleId?(requestId: string): string | undefined;
  runnerStatus?(): { enabledLocalTasks: number; lastGap: Pick<AutoGapRow, 'scheduleId' | 'fromAt' | 'toAt' | 'missed' | 'cause'> | null };
  /** Whether this request finished, stopped or moved to another attempt. */
  closed(session: Pick<Session, 'id'>, turn: Pick<Turn, 'id' | 'attemptId'>, signal: AbortSignal): boolean;
  /** Look up a conversation in memory. */
  session(id: string): Session | undefined;
  /** Conversations sharing this short ID, a few at most. */
  sessionsLike(id: string): Session[];
  /** Conversation instruction language. */
  /** Language for user-facing activity rows and approval cards. */
  textLanguageOf(session: Session): EngineLanguage;
  /** Language for model-facing descriptions and results. */
  engineLanguageOf(session: Session): EngineLanguage;
  /** Open a card and return its saved approval record and a promise for the reply or expiry. Throw if the record limit is exceeded. */
  open(session: Session, turn: Turn, signal: AbortSignal, card: AppActionCard, body: string, bodyI18n?: WireText): { approval: Approval; decision: Promise<ApprovalDecision> };
  /** Append, persist and notify a request activity unless its conversation was deleted. */
  record(session: Session, turn: Turn, record: AppActionRecord): void;
  /** Save and notify only this request's updated plan approval row without rebuilding previews or the full snapshot. */
  refresh(session: Session, turn: Turn): void;
  /**
   * Exempt the caller from merge hold checks only for the current plan step's matching session, worktree and action.
   * Register just before dispatch and call the returned cleanup afterward. The exemption expires on first use.
   */
  exemptMerge(session: Session, turn: Turn, worktreeId: string, action: 'merge' | 'sync-base' | 'clean' | 'recheck', token: string): () => void;
  /** Worktree card data. Light reads check only existence and holds, skipping previews and fingerprints. */
  mergeBasis(worktreeId: string, action: 'merge' | 'sync-base' | 'clean' | 'recheck', sessionId: string, light: boolean): Promise<AppActionMergeBasis>;
  /** Recheck worktree state immediately before execution. Return an empty object if missing. */
  mergeLive(worktreeId: string, withFingerprint: boolean): Promise<{ dir?: string; head?: string; fingerprint?: string }>;
  /** Check canonical path and registration status for project registration. */
  projectBasis(path: string): AppActionProjectBasis;
  /** Return current and proposed settings or undefined if unavailable. pin captures displayed values to override execution arguments. */
  /** Default card text and fromText/toText fallbacks to the UI language. Compare raw fragments when rechecking after approval. */
  change(name: string, args: Record<string, unknown>, language?: EngineLanguage): { from: CardParts; to: CardParts; fromText: string; toText: string; narrows?: boolean; denied?: 'no-consent'; pin?: Record<string, unknown>; details?: string } | undefined;
  /** Mask secrets such as keys in model output. */
  redact(text: string): string;
  /** Resolve note titles and board names only when showing the approval card's target. */
  names(name: string, args: Record<string, unknown>): string[];
  /** Charge what against the caller's budget. Return a refusal if paused or exceeded, otherwise undefined, including absent or open budgets. */
  chargeBudget(session: Session, turn: Turn, what: { delegations?: number }): { refuse?: string; refuseText?: string; refuseI18n?: WireText };
  /** Default new chat account from newChatDefault.accounts for this engine. null means unset and undefined means engine login. */
  newChatAccount(engine: EngineId): string | null | undefined;
  /** Read known account or engine login status only (ok, limited, logged-out or unusable for missing, blocked or removed logins). */
  accountUse(engine: EngineId, account: string | undefined): AccountUse;
  /** Enabled engines listing the model on the engine or an account, in ENGINE_IDS order as in ai_targets. Used when creation omits engine. */
  enginesWithModel(model: string): EngineId[];
  /** Default new chat engine or undefined if disabled. */
  newChatEngine(): EngineId | undefined;
}

/** Register a one-use exemption at key for host.exemptMerge. The returned cleanup removes only this exact marker. */
export function holdExempt<T>(map: Map<string, T>, key: string, token: T): () => void {
  map.set(key, token);
  return () => { if (map.get(key) === token) map.delete(key); };
}

type Send = (message: AppActionBridgeMessage) => void;

const FIND_LIMIT = 20;
const FIND_BYTES = 8 * 1024;
/** Map find guide topics named by compact app instructions to full sections in ENGINE_TEXT.appRules. */
const GUIDE_TOPICS = new Map<string, 'memory' | 'question' | 'newWork' | 'appActions' | 'subSessions' | 'processLifetime' | 'delegationGuide' | 'runAppActionGuide' | 'browserGuide'>([
  ['guide.memory', 'memory'], ['guide.questions', 'question'], ['guide.new-work', 'newWork'], ['guide.app-actions', 'appActions'],
  ['guide.sub-conversations', 'subSessions'], ['guide.server-lifetime', 'processLifetime'],
  ['guide.delegation', 'delegationGuide'], ['guide.run-app-action', 'runAppActionGuide'], ['guide.browser', 'browserGuide'],
]);
/** Exclude transfer reads from plans when the next call needs a returned ID or continuation offset. */
const PLAN_SINGLE_TRANSFER: ReadonlySet<string> = new Set(['request.transfer-notes-inspect', 'request.transfer-boards-inspect', 'request.transfer-sessions-inspect', 'request.transfer-pane-sets-inspect',
  'request.transfer-folder-retarget', 'request.transfer-preview', 'request.transfer-candidates', 'request.transfer-themes-inspect']);
const RESULT_BYTES = 4 * 1024;
const PLAN_RESULT_BYTES = 12 * 1024;
/** Room for the largest page of history.read-delegation (DELEGATION_PAGE_BYTES) and its wrapper. */
const DELEGATION_RESULT_BYTES = 17 * 1024;
/** Wait 10 minutes for merge or base updates and 2 minutes for other steps. On timeout report unknown without retrying. */
const REPLY_WAIT_MS = 120_000;
const MERGE_WAIT_MS = 600_000;
/** Maximum concurrent previews while building a plan card. */
const PREVIEW_CONCURRENCY = 2;
/** Completed plans retained in memory. */
const PLAN_KEEP = 50;
const DUP_KEEP = 200;
const SUMMARY_MAX = 300;
const CHANNELS = APP_ACTION_CHANNELS;
/** Actions omitted from the catalog in favor of shell commands. Return shell guidance instead of an unknown action error. */
const SHELL_NAMES: ReadonlySet<string> = new Set(SHELL_ACTIONS);
/** Actions whose pending card may raise a chat to full access. */
const RAISE_ACTIONS: ReadonlySet<string> = new Set(['request.set-session-approval', 'request.set-new-chat-approval', 'request.set-approval-consent',
  'request.quick-setup', 'request.settings-proposal', 'request.respond-approval', 'screen.chat-approval-full', 'app.records-restore']);
/** Exempt reversible pairs and reads such as list-restore-leftovers from irreversible name matches. */
const REVERSIBLE_PAIR: ReadonlySet<string> = new Set(['boards.board-delete-cards', 'boards.board-restore-cards', 'app.list-restore-leftovers', 'app.records-restore-inspect']);
/** Strip model-supplied gate and origin fields. The main process derives origin, the channel and kind determine kind, and obsolete allowParent is ignored. */
const STRIPPED_ARGS: ReadonlySet<string> = new Set(['by', 'byDevice', 'byFrom', 'remote', 'actor', 'sentFrom', 'kind', 'appAction', 'tempVisible', 'noApprovalMode', 'noElicitation', 'allowParent', 'planStepToken', 'budgetSize', 'omitMissingFolders']);
/**
 * Actions that start AI requests in this or another chat or edit queued text.
 * Apply chain counts, destination and duplicate checks and attach AI sentFrom. Include request.branch-create only with an initial prompt.
 */
const INSTRUCTING: ReadonlySet<string> = new Set([
  'request.send', 'request.prepare-send', 'request.repeat-turn',
  'request.queue-send', 'request.queue-resume', 'request.queue-edit', 'request.branch-create',
]);
/** Maximum chains tracked for cumulative counts. Evict oldest first. */
const CHAIN_KEEP = 500;
/** Conversation name count and next-message preview length on chain cards. */
const CHAIN_PATH_MAX = 8;
const CHAIN_NEXT_MAX = 120;
/** Approval argument summaries allow 300 characters per value and 2,000 total. Mask fields containing these words in their names with '***'. */
const DETAIL_VALUE_MAX = 300;
const DETAIL_MAX = 2000;
/** Keep new commands fully visible for approval. Skip DETAIL_MAX truncation and exclude them from abbreviated plan cards. */
const COMMAND_ACTIONS: ReadonlySet<string> = new Set(['request.schedule-save', 'request.task-action-set', 'request.task-import']);

/** Whether this moves another tool's user rules into memory. Project rules never carry commonEngines. */
function movesUserRules(name: string, args: Record<string, unknown>): boolean {
  return name === 'request.migrate-rules-apply' && args.commonEngines !== undefined && !(Array.isArray(args.commonEngines) && args.commonEngines.length === 0);
}

/** The reason these user rules cannot be saved: not found in the latest scan, or the text looks sensitive. */
function userRulesStop(args: Record<string, unknown>): WireText | undefined {
  const scan = lastRulesScan();
  const keys = Array.isArray(args.keys) ? args.keys : [];
  if (!scan || scan.scanId !== args.id || scan.rowId !== args.rowId || keys.some(key => !scan.candidates.some(item => item.key === key))) return wire('wireWork.appAction.memoryApplyNothing');
  return keys.some(key => scan.sensitive.has(key as string)) ? wire('wireWork.memory.sensitive') : undefined;
}
// tabKey(s), setKey and paneKey identify UI elements and can appear unmasked on cards.
const SECRET_KEY = /token|secret|password|apikey|(?<!tab|set|pane)key|auth|credential/i;
/** Depth of argument schemas in find results. Exact names have unlimited depth. */
const PARAM_DEPTH = 3;
const PARAM_DEPTH_FULL = 12;
const PARAM_LIST_MAX = 40;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Short ID format (6–35 hex digits or hyphens, shorter than a 36-character UUID). */
const SHORT_REF = /^[0-9a-f-]{6,35}$/i;
/** Apply the same short ID expansion and rejection rules to every session ID argument here. */
const SESSION_REF_FIELDS = ['sessionId', 'parentSessionId', 'sessionIds', 'targetSessionId', 'fromSessionId', 'terminalSessionId'] as const;
/** Leaving sessionId out of these means no particular conversation, as on screen: only create the tag, or list every conversation. */
const NO_DEFAULT_SESSION: ReadonlySet<string> = new Set(['request.create-tag', 'history.list-attention', 'history.list-session-files']);

/** Delegation and request ID arguments that take a short ID, looked up inside the target conversation. */
const INNER_REF_FIELDS = { delegationId: 'delegations', turnId: 'turns', turnIds: 'turns' } as const;
/** Candidates listed when a short ID matches several items. */
const REF_CANDIDATES_MAX = 5;

/** Prefer exact session IDs. On a miss, scan for a unique 6–35 character prefix and return undefined for zero or multiple matches. */
function resolveSessionRef(sessions: ReadonlyMap<string, Session>, id: string): Session | undefined {
  const exact = sessions.get(id);
  if (exact || !SHORT_REF.test(id)) return exact;
  const found = shortRefMatches(sessions.values(), id, 2);
  return found.length === 1 ? found[0] : undefined;
}

/** Items whose ID starts with this short ID, up to max. A full ID matches nothing here. */
function shortRefMatches<T extends { id: string }>(items: Iterable<T>, id: string, max = REF_CANDIDATES_MAX): T[] {
  const found: T[] = [];
  if (!SHORT_REF.test(id)) return found;
  const low = id.toLowerCase();
  for (const item of items) if (item.id.startsWith(low)) { found.push(item); if (found.length >= max) break; }
  return found;
}

/** Conversation lookups by full or short ID over the live conversation map. */
export const sessionRefs = (sessions: () => ReadonlyMap<string, Session>): Pick<AppActionHost, 'session' | 'sessionsLike'> => ({
  session: id => resolveSessionRef(sessions(), id),
  sessionsLike: id => shortRefMatches(sessions().values(), id),
});

/** Refuse a short ID shared by several items and list them. */
function ambiguousRef(field: string, candidates: { id: string; title?: string }[], language: EngineLanguage): Refusal {
  const detail = wire('wireWork.appAction.refAmbiguous', { field });
  const message = wireLocal(detail, '', language === 'ko' ? 'ko' : 'en');
  return { code: 'invalid', message, extra: { field, candidates }, display: { outcome: 'failed', detail: message, detailI18n: detail } };
}

/** Suggest real names ranked by shared name fragments for unknown actions. Return an empty list without matches. */
function nearActionNames(catalog: readonly AppActionEntry[], raw: string, max = 3): string[] {
  const words = raw.toLowerCase().split('.').slice(1).join('.').split(/[^a-z0-9]+/).filter(word => word.length >= 3);
  if (!words.length) return [];
  const area = raw.split('.')[0];
  return catalog.map(item => {
    const name = item.name.toLowerCase();
    return { name: item.name, score: words.filter(word => name.includes(word) || (word.length >= 5 && name.includes(word.slice(0, 4)))).length * 2 + (item.name.startsWith(`${area}.`) ? 1 : 0) };
  }).filter(item => item.score >= 2).sort((a, b) => b.score - a.score || a.name.length - b.name.length).slice(0, max).map(item => item.name);
}
/** Irreversible kind patterns such as deletion, merge and revert. Exclude undo-* recovery actions. */
const IRREVERSIBLE = /(^|-)(delete|remove|discard|restore|merge|clean|purge|clear|reset|overwrite)($|-)/;

/** Check remote device status before approval to show how many devices will be revoked. */
const REVOKE_ALL = 'app.remote-device-revoke-all';
/** Irreversible actions missed by kind patterns. */
const IRREVERSIBLE_NAMES: ReadonlySet<string> = new Set([REVOKE_ALL]);

/** Check explicit names or kind patterns with exceptions for reversible pairs. */
function isIrreversible(entry: AppActionEntry): boolean {
  return IRREVERSIBLE_NAMES.has(entry.name) || (IRREVERSIBLE.test(entry.kind) && !entry.kind.startsWith('undo') && !REVERSIBLE_PAIR.has(entry.name));
}

const tx = (language: EngineLanguage, ko: string, en: string): string => language === 'ko' ? ko : en;
/** Equivalent text for users (textLanguage) and models (language). */
const SAID = {
  alreadyRegistered: (language: EngineLanguage) => tx(language, '이미 등록돼 건너뜁니다', 'Already registered; skipped'),
  registeredMeantime: (language: EngineLanguage) => tx(language, '그 사이 이미 등록돼 건너뜁니다', 'Registered in the meantime; skipped'),
  registerProject: (language: EngineLanguage) => tx(language, '프로젝트 등록', 'Register project'),
  declined: (language: EngineLanguage) => tx(language, '사용자가 거절해 실행하지 않았습니다.', 'The user declined; nothing was run.'),
  planBlocked: (language: EngineLanguage, problems: string) => tx(language, `실행할 수 없는 단계가 있어 계획을 실행하지 않았습니다 — ${problems}`, `The plan was not run because some steps cannot run — ${problems}`),
  stepsBlocked: (language: EngineLanguage) => tx(language, '실행할 수 없는 단계가 있어 실행하지 않았습니다.', 'Some steps cannot run, so nothing was run.'),
  turnedOff: (language: EngineLanguage) => tx(language, '앱 기능 사용이 꺼져 멈췄습니다.', 'App actions were turned off; stopped.'),
  stepUnknown: (language: EngineLanguage) => tx(language, '이 단계가 실제로 실행됐는지 알 수 없습니다. 상태를 확인한 뒤 새로 요청하세요.', 'It is unknown whether this step actually ran. Check the state before asking again.'),
  abortedUnknown: (language: EngineLanguage) => tx(language, '요청이 멈춰 결과를 확인하지 못했습니다.', 'The request stopped; the result was not confirmed.'),
  unavailable: (language: EngineLanguage) => tx(language, '이 실행 환경에서는 앱 동작을 쓸 수 없습니다.', 'App actions are not available in this environment.'),
};
/** When displaying model messages to users, render the equivalent wire key in the UI language if languages differ. Otherwise or without a key, keep the message. */
const humanText = (message: string, i18n: WireText | undefined, language: EngineLanguage, textLanguage: EngineLanguage): string =>
  language === textLanguage || !i18n ? message : wireLocal(i18n, message, textLanguage === 'ko' ? 'ko' : 'en');
const clip = (value: string, max: number): string => value.length > max ? `${clipChars(value, Math.max(0, max - 1))}…` : value;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Sort JSON keys for deterministic plan IDs and fingerprints. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** Run fn on each item with at most limit concurrent calls, preserving result order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Request origins

function readRoot(value: unknown): SentFromRoot | undefined {
  if (!isRecord(value)) return undefined;
  if (value.via === 'local') return { via: 'local', ...(value.scheduled === true ? { scheduled: true as const } : {}), ...(value.remoteRun === true ? { remoteRun: true as const } : {}) };
  if (value.via === 'remote' && typeof value.deviceId === 'string' && value.deviceId.length > 0 && value.deviceId.length <= 200
    && (value.deviceName === undefined || (typeof value.deviceName === 'string' && value.deviceName.length <= 200))) {
    // Display marker for AI messages from another computer. Discard malformed markers without losing origin.
    const ai = isRecord(value.ai) ? { ...(typeof value.ai.sessionId === 'string' && value.ai.sessionId.length <= 120 ? { sessionId: value.ai.sessionId } : {}), ...(typeof value.ai.sessionTitle === 'string' && value.ai.sessionTitle.length <= REMOTE_AI_TITLE_MAX ? { sessionTitle: value.ai.sessionTitle } : {}) } : undefined;
    return { via: 'remote', deviceId: value.deviceId, ...(typeof value.deviceName === 'string' ? { deviceName: value.deviceName } : {}), ...(ai ? { ai } : {}) };
  }
  return undefined;
}

/** Read sentFrom from the envelope. Return undefined for invalid or unknown origins without assuming local. */
export function readSentFrom(value: unknown): SentFrom | undefined {
  if (isRecord(value) && value.via === 'ai') {
    const root = readRoot(value.root);
    const count = value.chainCount;
    if (!root || typeof value.sessionId !== 'string' || !ID.test(value.sessionId) || typeof value.turnId !== 'string' || !ID.test(value.turnId)
      || typeof value.chainId !== 'string' || !ID.test(value.chainId) || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 1e6
      || (value.sessionTitle !== undefined && !(typeof value.sessionTitle === 'string' && value.sessionTitle.length <= 500))) return undefined;
    return { via: 'ai', sessionId: value.sessionId, turnId: value.turnId, ...(typeof value.sessionTitle === 'string' ? { sessionTitle: value.sessionTitle } : {}),
      chainId: value.chainId, chainCount: count, root };
  }
  return readRoot(value);
}

/** Two unknown origins match. A single unknown prevents merging or injecting messages. */
export function sameSentFrom(a: SentFrom | undefined, b: SentFrom | undefined): boolean {
  if (!a || !b) return !a && !b;
  if (a.via !== b.via) return false;
  // On the same device, keep human messages and AI messages from different chat titles separate so queue merging cannot misattribute senders.
  if (a.via === 'remote' && b.via === 'remote') return a.deviceId === b.deviceId && Boolean(a.ai) === Boolean(b.ai) && a.ai?.sessionTitle === b.ai?.sessionTitle;
  if (a.via === 'ai' && b.via === 'ai') return a.sessionId === b.sessionId && a.turnId === b.turnId && a.chainId === b.chainId && a.chainCount === b.chainCount;
  // Separate scheduled runs from local user messages so injected text cannot route screen commands to the foreground window instead of the user's window.
  if (a.via === 'local' && b.via === 'local') return (a.scheduled === true) === (b.scheduled === true);
  return true;
}

/** Requests started solely by delegated or child results without user text or attachments have no user screen for commands. */
export function deliveryOnly(turn: Pick<Turn, 'delivery' | 'prompt' | 'attachments'>): boolean {
  return !!turn.delivery && !turn.prompt.trim() && !turn.attachments?.length;
}

/** Treat result-only requests as screenless until the user injects follow-up instructions. Bundled delegation results do not count. */
export function unattendedScreen(turn: Pick<Turn, 'delivery' | 'prompt' | 'attachments' | 'steers'>): boolean {
  return deliveryOnly(turn) && !turn.steers?.some(steer => !steer.delivery?.length && personSent(steer.sentFrom));
}

/** The memory written by an AI save or edit. The activity row keeps its id and revision for undo. */
function savedMemory(name: string, result: Record<string, unknown>): Pick<CommonMemory, 'id' | 'rev' | 'scope' | 'text'> | undefined {
  return name === 'common-memory.add' || name === 'common-memory.edit' ? result.memory as CommonMemory | undefined : undefined;
}

/** Take the stricter approval mode (ask < workspace < full) to prevent AI instructions from raising privileges. */
export function narrowerApproval(a: ApprovalMode, b: ApprovalMode): ApprovalMode {
  return APPROVAL_RANK[a] <= APPROVAL_RANK[b] ? a : b;
}

// Compact app action responses
// Handlers call snapshot() internally. Return a small marker only within this request's async flow.
// Scope it to the request via AsyncLocalStorage and disable it on completion. Use exit for background work such as run.

const leanStorage = new AsyncLocalStorage<{ on: boolean }>();
const LEAN = '__leanSnapshot';

/** Substitute a marker carrying only the session ID for snapshot(). */
export interface LeanSnapshot { [LEAN]: true; session: { id: string } | null }

export const leanScope = {
  /** Return the marker from snapshot() until fn completes, including in async flows created inside it. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const store = { on: true };
    return leanStorage.run(store, async () => { try { return await fn(); } finally { store.on = false; } });
  },
  /** Prevent background work such as run startup from inheriting the marker. */
  exit<T>(fn: () => T): T { return leanStorage.exit(fn); },
  active(): boolean { return leanStorage.getStore()?.on === true; },
  stub(sessionId?: string): LeanSnapshot { return { [LEAN]: true, session: sessionId ? { id: sessionId } : null }; },
};

// leanScope covers only local changes. Track AI calls separately so operations requiring human confirmation, such as resuming the same ID,
// recognize both remote and local AI callers. Clear the marker at request completion.
const aiCallStorage = new AsyncLocalStorage<{ on: boolean }>();

export const aiCallScope = {
  /** When on, active() stays true through fn and its async flows until completion. Otherwise call fn directly. */
  run<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
    if (!on) return fn();
    const store = { on: true };
    return aiCallStorage.run(store, async () => { try { return await fn(); } finally { store.on = false; } });
  },
  active(): boolean { return aiCallStorage.getStore()?.on === true; },
};

/** Compact app action result markers and pass through other values such as change lists. */
export function leanResultOf(result: unknown): unknown {
  if (!isRecord(result) || result[LEAN] !== true) return result;
  const { [LEAN]: _marker, session, ...rest } = result as Record<string, unknown> & { session: { id: string } | null };
  return { ok: true, ...(session?.id ? { sessionId: session.id } : {}), ...rest };
}

/**
 * Return the trimmed remote computer for request.send or undefined for omitted, empty or case-insensitive 'local' values.
 * Only 'local' denotes this machine. The main process (src/desktop/targets/ai-computer-route.ts) resolves host IDs and matches names against registered computers only.
 */
function remoteComputerOf(name: string, args: Record<string, unknown>): string | undefined {
  if (name !== 'request.send' || typeof args.computer !== 'string') return undefined;
  const computer = args.computer.trim();
  return computer && computer.toLowerCase() !== 'local' ? computer : undefined;
}

/** Check for a running turn in the target conversation before requesting a stop. */
function hadRunningTurn(target: Session | undefined): boolean {
  return target?.turns.some(turn => turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping') === true;
}

/**
 * Summarize successful request.send and request.stop replies from the main process for the model.
 * Read session state and scan the queue once without changing outcome classification. Pass other results through.
 * Send message in the conversation instruction language. Return a separate i18n wire key for the activity row in the UI language.
 */
function sendStopSummary(target: Session | undefined, name: string, args: Record<string, unknown>, fallbackId: string, result: unknown, language: EngineLanguage, wasRunning: boolean): { result: unknown; i18n?: WireText } {
  if (name !== 'request.send' && name !== 'request.stop') return { result };
  const sessionId = typeof args.sessionId === 'string' && args.sessionId ? args.sessionId : fallbackId;
  if (!target) return { result };
  const queue = target.queue ?? [];
  const count = (state: string): number => queue.filter(item => item.state === state).length;
  const pending = count('pending');
  const held = count('held');
  const waiting = count('waiting');
  const said = (i18n: WireText, summary: Record<string, unknown>): { result: unknown; i18n: WireText } =>
    ({ result: { ok: true, sessionId, ...summary, message: wireLocal(i18n, '', language === 'ko' ? 'ko' : 'en') }, i18n });
  if (name === 'request.stop') {
    // Use pre-stop wasRunning. By reply time the turn is already interrupted, but queued items become held only after cleanup.
    const stopped = wasRunning;
    const queueHeld = held > 0 || (stopped && pending > 0);
    const heldAfter = held + (stopped ? pending : 0);
    const i18n = stopped
      ? queueHeld ? wire('wireWork.appAction.stopDoneHeld', { count: heldAfter }) : wire('wireWork.appAction.stopDone')
      : held > 0 ? wire('wireWork.appAction.stopNoneHeld', { count: held }) : wire('wireWork.appAction.stopNone');
    return said(i18n, { stopped, queue: { pending, held, waiting }, queueHeld });
  }
  const requestId = typeof args.requestId === 'string' ? args.requestId : '';
  const item = requestId ? queue.find(entry => entry.id === requestId) : undefined;
  // The existing hold notice refers to separate queued items already held in this conversation.
  const withHeld = (base: WireText): WireText => held > 0
    ? wire('wireWork.appAction.sendWithHeld', { base: wireLocal(base, '', 'ko'), held, ...{ baseEn: wireLocal(base, '', 'en') } })
    : base;
  const heldCount = held > 0 ? { heldCount: held } : {};
  if (item) {
    const why = item.state === 'waiting' ? wire('wireWork.appAction.sendWaiting')
      : item.state === 'held' ? wire('wireWork.appAction.sendHeld')
        : wire('wireWork.appAction.sendPending', { place: queue.indexOf(item) + 1 });
    // A newly held item already counts toward held. Show only its message then, otherwise append the existing hold notice.
    return said(item.state === 'held' ? why : withHeld(why), { status: 'queued', queueItemId: item.id, queueState: item.state, queueLength: queue.length, ...heldCount });
  }
  const turn = requestId ? target.turns.find(entry => entry.id === requestId) : undefined;
  if (turn) return said(withHeld(wire('wireWork.appAction.sendStarted')), { status: 'started', turnId: turn.id, ...heldCount });
  const steered = requestId ? target.turns.find(entry => entry.steers?.some(steer => steer.id === requestId)) : undefined;
  if (steered) {
    const steerState = steered.steers?.find(steer => steer.id === requestId)?.status;
    const how = steerState === 'unknown' ? wire('wireWork.appAction.sendSteerUnknown')
      : steerState === 'accepted' || steerState === 'delivered' ? wire('wireWork.appAction.sendSteerAdded')
        : wire('wireWork.appAction.sendSteerSending');
    return said(withHeld(how), { status: 'steered', turnId: steered.id, ...(steerState ? { steerState } : {}), ...heldCount });
  }
  return said(withHeld(wire('wireWork.appAction.sendUnknown')), { status: 'unknown', ...heldCount });
}

// Search result text

/** Strip parenthesized document references from descriptions. */
export function withoutDocRefs(text: string): string {
  return text.replace(/\s*[（(]\s*(?:같은 문서|docs\/)[^）)]*[）)]/g, '').replace(/\s{2,}/g, ' ').trim();
}

/** Preserve nested required, items and variants. Beyond the depth limit, drop only deeper properties. */
function shapeParam(raw: unknown, depth: number, language: EngineLanguage): unknown {
  if (Array.isArray(raw)) return raw.slice(0, PARAM_LIST_MAX).map(item => isRecord(item) ? shapeParam(item, depth, language) : item);
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'description') {
      // For non-Korean instructions, look up the translation before stripping references and clipping. Fall back to the original.
      if (typeof value === 'string' && value) out.description = clip(withoutDocRefs(language === 'ko' ? value : (Object.hasOwn(APP_ACTION_ARGS_ENGLISH, value) ? APP_ACTION_ARGS_ENGLISH[value] : value)), 120);
    } else if (key === 'properties' && isRecord(value)) {
      if (depth > 0) out.properties = Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shapeParam(item, depth - 1, language)]));
    } else if (isRecord(value) || (Array.isArray(value) && value.some(isRecord))) {
      if (depth > 0) out[key] = shapeParam(value, depth - 1, language);
    } else {
      // Keep every enum value so the AI knows all allowed choices.
      out[key] = Array.isArray(value) && key !== 'enum' ? value.slice(0, PARAM_LIST_MAX) : value;
    }
  }
  return out;
}

/** The app supplies these fields and discards model values. */
const APP_FILLED: Readonly<Record<string, ReadonlySet<string>>> = { 'request.send': new Set(['requestId']), 'request.prepare-send': new Set(['requestId']), 'request.schedule-save': new Set(['requestId']) };

/**
 * Show the target for app.board-capture-screen and app.board-record, plus maximum duration and silent recording for video. app-action-names.ts supplies the board name.
 * Only the main process knows display and window names, so show IDs, coordinates and strips from the arguments.
 */
function captureCardDetails(args: Record<string, unknown>, record: boolean): CardParts {
  const target = isRecord(args.target) ? args.target : {};
  const id = (value: unknown): string => (typeof value === 'string' && value ? clip(value, 80) : '');
  const num = (value: unknown): string => (typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : '?');
  const display = id(target.displayId);
  // Map predefined strip directions to wireWork.appActionCard.captureStrip* key suffixes in wire-work.ts.
  const EDGE: Readonly<Record<string, string>> = { top: 'Top', bottom: 'Bottom', left: 'Left', right: 'Right' };
  const edge = typeof target.strip === 'string' && Object.hasOwn(EDGE, target.strip) ? EDGE[target.strip]! : undefined;
  const rect = isRecord(target.rect) ? target.rect : undefined;
  let line: WireText;
  if (target.kind === 'window') {
    line = wire('wireWork.appActionCard.captureWindow', { id: id(target.windowId) });
  } else if (target.kind === 'area') {
    if (edge) line = { key: `wireWork.appActionCard.captureStrip${edge}${display ? 'Display' : 'Primary'}`, ...(display ? { args: { display } } : {}) };
    else if (display) line = wire('wireWork.appActionCard.captureAreaDisplay', { display, x: num(rect?.x), y: num(rect?.y), width: num(rect?.width), height: num(rect?.height) });
    else line = wire('wireWork.appActionCard.captureAreaPrimary', { x: num(rect?.x), y: num(rect?.y), width: num(rect?.width), height: num(rect?.height) });
  } else {
    line = display ? wire('wireWork.appActionCard.captureWholeDisplay', { display }) : wire('wireWork.appActionCard.captureWholePrimary');
  }
  if (!record) return [line];
  const minutes = Math.round(BOARD_CLIP_MAX_MS / 60_000);
  return [line, '\n', wire('wireWork.appActionCard.captureRecordLimit', { minutes })];
}

/** Copy fragments, applying redact to literal strings and every string argument in wire text. */
function redactCardParts(parts: ReadonlyArray<string | WireText>, redact: (text: string) => string): CardParts {
  return parts.map(part => {
    if (typeof part === 'string') return redact(part);
    if (!part.args) return part;
    return { key: part.key, args: Object.fromEntries(Object.entries(part.args).map(([name, value]) => [name, typeof value === 'string' ? redact(value) : value])) };
  });
}

/** Split the fragment list at newline fragments. */
function splitCardLines(parts: ReadonlyArray<string | WireText>): CardParts[] {
  const lines: CardParts[] = [[]];
  for (const part of parts) {
    if (part === '\n') lines.push([]);
    else lines[lines.length - 1]!.push(part);
  }
  return lines;
}

/**
 * Show AI-selected save locations, directories, image files, tabs and accounts on approval cards for path and ID actions.
 * Only shorten the supplied paths. Return undefined for generic details when there are no displayable fields.
 */
function pathCardDetails(args: Record<string, unknown>, action: string): CardParts | undefined {
  const value = (field: string): string | undefined => (typeof args[field] === 'string' && args[field] ? clip(args[field] as string, 300) : undefined);
  const lines: CardParts[] = [];
  const destination = value('destination');
  if (destination && action === 'app.records-backup') {
    lines.push([wire('wireWork.appActionCard.pathBackupFolder', { path: destination })]);
  } else if (destination) {
    lines.push([wire('wireWork.appActionCard.pathSaveTo', { path: destination })]);
  }
  // Custom save details replace generic arguments. Show the destination and source identifier (capture ID, version, note ID or original path) together.
  const sourceTarget = isRecord(args.target) ? args.target : {};
  const ids: CardParts = [];
  // Map labels to wireWork.appActionCard.label.<name> and append clipped raw values.
  const part = (label: string, field: unknown): void => {
    if (typeof field !== 'string' || !field) return;
    if (ids.length) ids.push(', ');
    ids.push({ key: `wireWork.appActionCard.label.${label}` }, ' ', clip(field, 120));
  };
  switch (action) {
    case 'app.save-capture': part('captureId', args.captureId); part('turn', args.turnId); break;
    case 'app.save-file-copy':
      // Include all FileTarget source forms from src/shared/contracts.ts.
      part('workspaceFile', sourceTarget.workspacePath);
      part('resultFile', sourceTarget.resultPath);
      part('generatedImage', sourceTarget.generatedPath);
      part('replyImage', sourceTarget.replyImage);
      part('replyFile', Array.isArray(sourceTarget.entries) ? [sourceTarget.replyPath, ...sourceTarget.entries].join('/') : sourceTarget.replyPath);
      part('projectSource', sourceTarget.sourceId);
      part('attachmentId', sourceTarget.attachmentId);
      part('conversation', sourceTarget.sessionId);
      break;
    case 'app.save-version-copy': part('sourcePath', args.path); part('version', args.versionId); part('folder', args.folder); break;
    case 'app.export-session': part('conversation', args.sessionId); break;
    case 'app.note-export': part('noteId', args.id); break;
    case 'app.delegation-export': part('delegationId', args.delegationId); part('conversation', args.sessionId); break;
    case 'app.save-diagnostics': part('diagnosticsId', args.id); break;
    default: break;
  }
  if (ids.length) lines.push([wire('wireWork.appActionCard.pathSourceHead'), ...ids]);
  const image = action === 'app.board-add-image' ? value('path') : undefined;
  if (image) lines.push([wire('wireWork.appActionCard.pathPicture', { path: image })]);
  const folder = action === 'app.records-import' || action === 'app.records-import-inspect' ? value('folder') : undefined;
  if (folder) lines.push([wire('wireWork.appActionCard.pathImportFolder', { path: folder })]);
  const uploads = folder ? value('uploads') : undefined;
  if (uploads) lines.push([wire('wireWork.appActionCard.pathUploadsFolder', { path: uploads })]);
  const tab = action === 'app.browser-print' || action === 'app.browser-pdf' ? value('tabId') : undefined;
  if (tab) lines.push([wire('wireWork.appActionCard.pathBrowserTab', { tab })]);
  const account = action === 'app.provider-key-clear' ? value('accountId') : undefined;
  if (account) lines.push([wire('wireWork.appActionCard.pathAccountClear', { id: account })]);
  const secret = action === 'app.mcp-secret-clear' ? value('key') : undefined;
  if (secret) lines.push([wire('wireWork.appActionCard.pathSecretClear', { name: secret })]);
  return lines.length ? joinCardLines(lines) : undefined;
}

/** App actions displaying paths or IDs via pathCardDetails. */
const PATH_CARD_ACTIONS: readonly string[] = [
  'app.save-capture', 'app.save-file-copy', 'app.save-version-copy', 'app.export-session', 'app.note-export', 'app.delegation-export', 'app.save-diagnostics',
  'app.board-add-image', 'app.provider-key-clear', 'app.mcp-secret-clear', 'app.browser-print', 'app.browser-pdf', 'app.records-backup', 'app.records-import-inspect', 'app.records-import',
];

/** Use action-specific approval details when available, otherwise fall back to describeArgs. */
const CARD_DETAILS: Readonly<Record<string, (args: Record<string, unknown>, titleOf?: (sessionId: string) => string | undefined, caller?: Session) => CardParts | undefined>> = {
  'request.schedule-save': scheduleSaveDetails,
  'request.schedule-link': scheduleLinkDetails,
  // Show the command first, then the other arguments with generic labels and redaction.
  'request.task-action-set': args => {
    const { command, ...rest } = (args.settings ?? {}) as Record<string, unknown>;
    if (typeof command !== 'string') return undefined;
    return [`$ ${clipChars(command.trim(), PRECHECK_COMMAND_MAX)}`, '\n', ...describeArgs({ ...args, settings: rest }, '', () => undefined, new Set()) ?? []];
  },
  'request.task-import': taskImportDetails,
  // Explain the scope of access as in the initial settings consent dialog.
  'request.set-new-chat-approval': args => args.approval !== 'full' ? undefined
    : joinCardLines([[wire('wireWork.appActionCard.approvalFullWarn')], [wire('wireWork.appActionCard.approvalFullScope')], [wire('wireWork.appActionCard.approvalFullConsent')]]),
  'app.board-capture-screen': args => captureCardDetails(args, false),
  'app.board-record': args => captureCardDetails(args, true),
  ...Object.fromEntries(PATH_CARD_ACTIONS.map(action => [action, (args: Record<string, unknown>) => pathCardDetails(args, action)])),
  // Omit args.value from the card to protect the secret. app-action-names.ts supplies the target server name.
  'request.secret-store': () => [wire('wireWork.appActionCard.secretStore')],
  // Saves with login settings always require a card. Show name, URL, client ID, scope and preset since generic summaries mask auth by field name.
  'request.mcp-save': args => {
    const server = args.server !== null && typeof args.server === 'object' ? args.server as Record<string, unknown> : {};
    const auth = server.auth !== null && typeof server.auth === 'object' ? server.auth as Record<string, unknown> : undefined;
    if (!auth) return undefined;
    const transport = server.transport !== null && typeof server.transport === 'object' ? server.transport as Record<string, unknown> : {};
    const text = (value: unknown) => clip(typeof value === 'string' ? value : '', 200);
    const scopes = Array.isArray(auth.scopes) ? clip(auth.scopes.filter(item => typeof item === 'string').join(' '), 600) : '';
    return joinCardLines([
      [wire('wireWork.appActionCard.mcpName', { value: text(server.label) })],
      [wire('wireWork.appActionCard.mcpAddress', { value: text(transport.url) })],
      [text(auth.clientId) ? wire('wireWork.appActionCard.mcpClientId', { value: text(auth.clientId) }) : wire('wireWork.appActionCard.mcpClientIdAuto')],
      [scopes ? wire('wireWork.appActionCard.mcpScopes', { value: scopes }) : wire('wireWork.appActionCard.mcpScopesNone')],
      ...(auth.preset ? [[wire('wireWork.appActionCard.mcpPreset', { value: text(auth.preset) })]] : []),
      ...(auth.authServer ? [[wire('wireWork.appActionCard.mcpAuthServer', { value: text(auth.authServer) })]] : []),
      ...(auth.redirectHost ? [[wire('wireWork.appActionCard.mcpRedirectHost', { value: text(auth.redirectHost) })]] : []),
    ]);
  },
  // app-action-names.ts supplies the login server name. Phone and web requests return only the URL without opening a browser (requests/mcp.ts).
  'request.mcp-login': () => [wire('wireWork.appActionCard.mcpLogin')],
  // Show the local model host (the execution computer even under remote control, named as in transfer/package.ts), URL, engine, model and target conversation.
  'request.local-model-connect': (args, titleOf) => {
    const text = (value: unknown) => clip(typeof value === 'string' ? value : '', DETAIL_VALUE_MAX);
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
    const engine = typeof args.engine === 'string' ? args.engine : '';
    // Show the normalized URL to be checked, the raw input if normalization will reject the request, or scan ports if omitted.
    const address = args.baseUrl === undefined ? undefined : normalizeLocalUrl(args.baseUrl);
    return joinCardLines([
      [wire('wireWork.appActionCard.localConnectComputer', { value: hostname().replace(/\.local$/, '') })],
      [address === undefined ? wire('wireWork.appActionCard.localConnectScan', { value: LOCAL_SCAN_PORTS.join(', ') })
        : wire('wireWork.appActionCard.localConnectAddress', { value: 'error' in address ? text(args.baseUrl) : clip(address.url, DETAIL_VALUE_MAX) })],
      [wire('wireWork.appActionCard.localConnectEngine', { value: ENGINE_LABELS[engine as EngineId] ?? text(engine) })],
      [wire('wireWork.appActionCard.localConnectModel', { value: text(args.model) })],
      [sessionId ? wire('wireWork.appActionCard.localConnectChat', { value: clip(titleOf?.(sessionId)?.trim() || sessionId, DETAIL_VALUE_MAX) }) : wire('wireWork.appActionCard.localConnectNoChat')],
    ]);
  },
};
/** Resolve relative paths in attachment lists against the receiving conversation's workspace. */
const PATH_ARGS: Readonly<Record<string, string>> = { 'bridge.attachWorkspaceFiles': 'paths' };

/** Preserve type, enum, nested required and short descriptions within the depth limit, including variants. */
function compactParams(entry: AppActionEntry, language: EngineLanguage, depth = PARAM_DEPTH, variants = true): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  // Hide app-supplied fields such as send request IDs because model-generated IDs can fail validation on the first send.
  const hidden = APP_FILLED[entry.name];
  for (const [key, raw] of Object.entries(entry.params.properties)) if (!hidden?.has(key)) properties[key] = shapeParam(raw, depth, language);
  if (entry.name === CREATE_SESSION) Object.assign(properties, createSessionParams(language));
  const required = entry.params.required?.filter(key => !hidden?.has(key));
  return {
    properties,
    ...(required?.length ? { required } : {}),
    ...(variants && entry.params.variants?.length ? { variants: entry.params.variants } : {}),
  };
}

const exactTexts = new WeakMap<AppActionEntry, Map<EngineLanguage, string>>();
const itemTexts = new WeakMap<AppActionEntry, Map<EngineLanguage, string>>();

function renderAction(entry: AppActionEntry, language: EngineLanguage, depth = PARAM_DEPTH, variants = true): string {
  const { summary, effect } = foundAppAction(entry, language);
  return JSON.stringify({ name: entry.name, summary: clip(withoutDocRefs(summary), 400), effect,
    params: compactParams(entry, language, depth, variants) });
}

function listedAction(entry: AppActionEntry, language: EngineLanguage): string {
  let texts = itemTexts.get(entry);
  if (!texts) itemTexts.set(entry, texts = new Map());
  let text = texts.get(language);
  if (!text) texts.set(language, text = renderAction(entry, language));
  return text;
}

/** Listed action with fewer variants and levels when it alone would exceed a reply page. The default room leaves space for the other-channel hints. */
function shortAction(entry: AppActionEntry, language: EngineLanguage, room = FIND_BYTES - 720): string {
  const fits = (text: string) => Buffer.byteLength(text) <= room;
  const full = listedAction(entry, language);
  if (fits(full)) return full;
  const flat = renderAction(entry, language, PARAM_DEPTH, false);
  return fits(flat) ? flat : renderAction(entry, language, 1, false);
}

/**
 * Validate screen commands against generated params for required and unknown keys, types, finite numbers, string lengths and the 4,096-byte JSON limit.
 * Reject oversized values without truncating. Only view commands accept sessionId. Enforce static enums and minimum and maximum bounds here.
 * Screen handlers validate other allowed values from user settings and runtime lists.
 */
function screenArgProblem(entry: AppActionEntry, args: Record<string, unknown>, language: EngineLanguage): { message: string; i18n: WireText } | undefined {
  const known = entry.params.properties;
  // Reserve pre-approval preview arguments for backend use. Reject them from the model.
  if (args[SCREEN_PREVIEW_ARG] !== undefined) {
    return { message: tx(language, /* i18n-keep: App action result for the model only. */ `${SCREEN_PREVIEW_ARG} 칸은 앱이 쓰는 예약 칸이라 보낼 수 없습니다.`, `The field ${SCREEN_PREVIEW_ARG} is reserved for the app and cannot be sent.`),
      i18n: wire('wireWork.appAction.reservedField', { field: SCREEN_PREVIEW_ARG }) };
  }
  for (const key of entry.params.required ?? []) {
    if (args[key] === undefined) return { message: tx(language, /* i18n-keep: App action result for the model only. */ `필수 칸 ${key} 이(가) 없습니다.`, `The required field ${key} is missing.`), i18n: wire('wireWork.appAction.requiredField', { field: key }) };
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const spec = Object.hasOwn(known, key) ? known[key] : undefined;
    if (!isRecord(spec)) return { message: tx(language, /* i18n-keep: App action result for the model only. */ `이 화면 명령은 ${clip(key, 40)} 칸을 받지 않습니다.`, `This screen command does not take the field ${clip(key, 40)}.`),
      i18n: wire('wireWork.appAction.screenUnknownField', { field: clip(key, 40) }) };
    const type = spec.type;
    if (typeof value !== type || (typeof value === 'number' && !Number.isFinite(value))) {
      return { message: tx(language, /* i18n-keep: App action result for the model only. */ `${key} 의 형식이 올바르지 않습니다(${String(type)}${type === 'number' ? /* i18n-keep: App action result for the model only. */ ', 유한한 수' : ''} 이어야 합니다).`, `${key} has the wrong type (expected ${String(type)}${type === 'number' ? ', a finite number' : ''}).`),
        i18n: type === 'number' ? wire('wireWork.appAction.fieldTypeNumber', { field: key }) : wire('wireWork.appAction.fieldType', { field: key, type: String(type) }) };
    }
    if (typeof value === 'string' && typeof spec.maxLength === 'number' && value.length > spec.maxLength) {
      return { message: tx(language, /* i18n-keep: App action result for the model only. */ `${key} 이(가) ${spec.maxLength}자를 넘었습니다.`, `${key} is over ${spec.maxLength} characters.`),
        i18n: wire('wireWork.appAction.fieldTooLong', { field: key, max: spec.maxLength }) };
    }
    // Report allowed values and numeric ranges before screen dispatch so the model can correct its arguments immediately.
    const choices = Array.isArray(spec.enum) ? spec.enum : undefined;
    const low = typeof spec.minimum === 'number' ? spec.minimum : undefined;
    const high = typeof spec.maximum === 'number' ? spec.maximum : undefined;
    const outside = (choices !== undefined && !choices.includes(value))
      || (typeof value === 'number' && ((low !== undefined && value < low) || (high !== undefined && value > high)));
    if (outside) {
      const allowed = choices !== undefined ? choices.join(', ') : low !== undefined && high !== undefined ? `${low}..${high}` : low !== undefined ? `>= ${low}` : `<= ${high}`;
      return { message: tx(language, /* i18n-keep: App action result for the model only. */ `${key}의 값이 허용되지 않습니다. 허용: ${allowed}`, `${key} has a value that is not allowed. Allowed: ${allowed}`),
        i18n: wire('wireWork.appAction.fieldValue', { field: key, allowed }) };
    }
  }
  const { sessionId: _target, ...values } = args;
  if (Buffer.byteLength(JSON.stringify(values), 'utf8') > SCREEN_COMMAND_ARGS_MAX_BYTES) {
    return { message: tx(language, /* i18n-keep: App action result for the model only. */ `인자가 ${SCREEN_COMMAND_ARGS_MAX_BYTES}바이트를 넘었습니다.`, `The arguments are over ${SCREEN_COMMAND_ARGS_MAX_BYTES} bytes.`),
      i18n: wire('wireWork.appAction.argsTooLarge', { max: SCREEN_COMMAND_ARGS_MAX_BYTES }) };
  }
  return undefined;
}

/** Truncate to the UTF-8 byte limit, dropping any incomplete trailing character. */
function clipBytes(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) return text;
  return buffer.subarray(0, Math.max(0, bytes)).toString('utf8').replace(/�+$/, '');
}

/**
 * Fit model-facing JSON within the UTF-8 byte cap. Shorten further if escaping expands it beyond the limit.
 * Preserve fields such as outcome from extra during truncation.
 */
function limited(value: unknown, bytes: number, extra: Record<string, unknown> = {}): string {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') <= bytes) return text;
  // Use only redacted results for standalone actions and plans. Preserve step paths and counts even if the overall plan is truncated.
  if (isRecord(value)) {
    const base = { ok: true, ...extra, truncated: true };
    const result = compactRewind(value.result, bytes - Buffer.byteLength(JSON.stringify({ ...base, result: {} })));
    if (result) return JSON.stringify({ ...base, result });
    if (Array.isArray(value.steps)) {
      const rewinds = value.steps.filter(step => isRecord(step) && step.action === 'request.restore-run' && isRecord(step.result) && Array.isArray(step.result.notRestored));
      if (rewinds.length) {
        const room = Math.floor((bytes - Buffer.byteLength(JSON.stringify(base)) - 16) / rewinds.length);
        const steps = rewinds.map(({ step, action, result }) => ({ step, action, result: compactRewind(result, room - 64) }));
        const summary = JSON.stringify({ ...base, steps });
        if (Buffer.byteLength(summary) <= bytes) return summary;
      }
    }
  }
  let budget = Math.max(0, Math.floor(bytes * 0.8) - 40);
  for (;;) {
    // If further shortening fails, drop the preview and return only retained fields within the limit.
    if (budget === 0) return JSON.stringify({ ok: true, ...extra, truncated: true });
    const out = JSON.stringify({ ok: true, ...extra, truncated: true, preview: clipBytes(text, budget) });
    if (Buffer.byteLength(out, 'utf8') <= bytes) return out;
    budget = Math.floor(budget * 0.8);
  }
}

/**
 * Redact strings and object keys in a copy before serialization to catch escaped secrets and avoid corrupting JSON.
 * JSON values are acyclic. Substitute '…' beyond depth 64.
 */
function redactValue(value: unknown, redact: (text: string) => string, depth = 0, redactKeys = true): unknown {
  if (depth > 64) return '…';
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(item => redactValue(item, redact, depth + 1, redactKeys));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      return [redactKeys ? redact(key) : key, redactValue(item, redact, depth + 1, redactKeys)];
    }));
  }
  return value;
}

/** Handle only fixed list and conversation search formats. Fall back when keys are masked or the shape differs. */
function fixedPage(value: unknown, outcome: unknown, redact: (text: string) => string) {
  if (!isRecord(value) || typeof outcome !== 'string') return;
  const keys = Object.keys(value);
  const key = Array.isArray(value.items) ? 'items' : 'sessions';
  const rows = value[key];
  const start = value.offset;
  const end = value.nextOffset ?? value.total;
  if (!Array.isArray(rows) || !rows.length || typeof start !== 'number' || !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end) || end !== start + rows.length) return;
  if (Object.hasOwn(value, 'nextOffset') && (keys.at(-1) !== 'nextOffset' || value.nextOffset !== end)) return;
  if (keys.some(k => k !== key && !['query', 'truncated', 'tookMs', 'skipped', 'offset', 'total', 'nextOffset'].includes(k))) return;
  if (['ok', 'outcome', 'result', 'nextOffset', ...keys].some(k => redact(k) !== k)) return;
  const page = { ...value, [key]: [] };
  delete page.nextOffset;
  for (const k of Object.keys(page)) {
    if (k === key) continue;
    const field = page[k];
    if (typeof field === 'object') return;
    if (typeof field === 'string') page[k] = redact(field);
  }
  const shown = { ok: true, outcome: redact(outcome), result: page };
  const base = JSON.stringify(shown);
  const at = base.indexOf(`"${key}":[]`) + key.length + 4;
  const tail = value.nextOffset === undefined ? '' : `,"nextOffset":${end}`;
  const fit = fitListRows(rows, row => redactValue(row, redact, 3), RESULT_BYTES - Buffer.byteLength(base), start, tail);
  if (!fit) return;
  page[key] = fit.kept;
  if (fit.tail) page.nextOffset = start + fit.kept.length;
  return { shown, text: base.slice(0, at) + fit.body + base.slice(at, -2) + fit.tail + '}}' };
}

/**
 * If redaction exceeds the limit, remove trailing items from the original list page and update nextOffset for the largest page that fits.
 * Do this here since handlers may lack the redaction registry and cannot predict size. Return undefined for non-pages or irreducible pages.
 * Never shorten string pages. Slicing raw secrets can leave unmasked prefixes, and terminal offsets may use units other than characters.
 */
function shrinkPage(replyResult: unknown, screen: boolean, args: Record<string, unknown>, outcome: unknown, redact: (text: string) => string): { result: unknown } | undefined {
  const holder = screen ? (isRecord(replyResult) ? replyResult.data : undefined) : replyResult;
  if (!isRecord(holder)) return undefined;
  const safe = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
  const start = safe(holder.offset) ? holder.offset : safe(args.offset) ? args.offset : 0;
  const end = [holder.nextOffset, holder.total].find(safe);
  if (end === undefined || end - start < 2) return undefined;
  const carriers = Object.keys(holder).filter(key => {
    const value = holder[key];
    return Array.isArray(value) && value.length === end - start;
  });
  if (carriers.length !== 1) return undefined;
  const key = carriers[0];
  const carrier = holder[key] as unknown[];
  const build = (count: number): { whole: unknown; shown: { result: unknown } } => {
    // Shortening leaves more items. Set an existing more flag to true so the AI continues.
    const page = { ...holder, [key]: carrier.slice(0, count), nextOffset: start + count, ...(typeof holder.more === 'boolean' ? { more: true } : {}) };
    const whole = screen ? { ...(replyResult as Record<string, unknown>), data: page } : page;
    return { whole, shown: redactValue({ ok: true, outcome, result: whole }, redact) as { result: unknown } };
  };
  const fits = (count: number): boolean => Buffer.byteLength(JSON.stringify(build(count).shown), 'utf8') <= RESULT_BYTES;
  const count = largestFit(carrier.length - 1, fits);
  const picked = build(count);
  return Buffer.byteLength(JSON.stringify(picked.shown), 'utf8') <= RESULT_BYTES ? picked.shown : undefined;
}

/** Reads forwarded verbatim in longValue by app-action-bridge.ts. */
const LONG_VALUE_ACTIONS: ReadonlySet<string> = new Set(['bridge.sessionTurns', 'request.snapshot']);

/**
 * Map actions to long result fields paginated as text from a character offset.
 * Dry run reports retain their UI shape unless over budget or an offset is supplied.
 */
const LONG_FIELD_ACTIONS: ReadonlyMap<string, string> = new Map([['request.task-dry-run-get', 'report']]);

/** Convert redacted longValue (JSON for objects) to a bounded text slice from offset. Return undefined if key is absent. Never pass unredacted values. */
function longValueText(shown: { result: unknown }, offset: unknown, key = 'longValue'): string | undefined {
  if (!isRecord(shown.result) || !Object.hasOwn(shown.result, key)) return undefined;
  const { [key]: longValue, ...head } = shown.result;
  const text = typeof longValue === 'string' ? longValue : JSON.stringify(longValue) ?? '';
  const from = alignOffset(text, typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? Math.min(offset, text.length) : 0);
  const build = (body: string, end: number) => ({ ...shown, result: { ...head, offset: from, end, textTotal: text.length, ...(end < text.length ? { nextOffset: end } : {}), text: body } });
  const { body, end } = fitSlice(text, from, build);
  return JSON.stringify(build(body, end));
}

/** Share engine-text.ts appRules.worktreeMergeGuide between search guide and preview nextStep. */
const MERGE_GUIDE_ACTIONS: ReadonlySet<string> = new Set(['request.worktree-merge', 'request.worktree-merge-view']);
const mergeGuide = (language: EngineLanguage): string => engineText(ENGINE_TEXT.appRules, language).worktreeMergeGuide();
/** Include appRules.taskScriptGuide from engine-text.ts only in guide for searches by this name. */
const TASK_GUIDE_ACTION = 'request.task-action-set';
const taskScriptGuide = (language: EngineLanguage): string => engineText(ENGINE_TEXT.appRules, language).taskScriptGuide();

/**
 * Bound the model-facing JSON reply and append merge instructions as nextStep when attach is true.
 * Redact the fixed app guide too, but exclude it from the cap so lengthy instructions survive.
 */
function limitedWithMergeNextStep(value: unknown, bytes: number, extra: Record<string, unknown>, language: EngineLanguage, attach: boolean, redact: (text: string) => string): string {
  const text = limited(value, bytes, extra);
  return attach ? JSON.stringify({ ...JSON.parse(text), nextStep: redact(mergeGuide(language)) }) : text;
}

/** Recursively copy arrays and objects, masking values under secret-like field names with '***'. */
function maskSecrets(value: unknown, depth = 0): unknown {
  if (depth > 6) return '…';
  if (Array.isArray(value)) return value.slice(0, 50).map(item => maskSecrets(item, depth + 1));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? '***' : maskSecrets(item, depth + 1)]));
}

/** Check this request for external site approvals, external page steps or web searches indicating AI web access. */
function sawExternal(turn: Turn): boolean {
  return turn.approvals?.some(item => item.kind === 'browser-origin' && item.status === 'accepted') === true
    || turn.browser?.steps?.some(step => step.noImage === 'external') === true
    || turn.activity?.some(item => item.kind === 'web-search') === true;
}

/** Summarize actual execution arguments as key-value rows on the approval card. Substitute titles for session IDs and cap at 2,000 characters. */
function describeArgs(args: Record<string, unknown>, selfId: string, titleOf: (id: string) => string | undefined, skip: ReadonlySet<string>): CardParts | undefined {
  // Each row contains a label, separator and value. Use wire fragments for app-action-arg-labels.ts entries and raw names otherwise. The renderer enforces DETAIL_MAX.
  const lines: CardParts[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (skip.has(key) || value === undefined) continue;
    const labelKey = argLabelKey(key);
    const label: string | WireText = labelKey ? { key: labelKey } : clip(key, 60);
    let shown: CardParts;
    if (SECRET_KEY.test(key)) shown = ['***'];
    else if ((key === 'sessionId' || key === 'sessionIds') && (typeof value === 'string' || Array.isArray(value))) {
      const ids = (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string');
      if (ids.includes(selfId)) {
        shown = [];
        ids.forEach((id, index) => {
          if (index) shown.push(', ');
          shown.push(id === selfId ? { key: 'wireWork.appActionCard.thisChat' } : clip(titleOf(id)?.trim() || id, DETAIL_VALUE_MAX));
        });
      } else shown = [clip(ids.map(id => titleOf(id)?.trim() || id).join(', '), DETAIL_VALUE_MAX)];
    } else if (key === 'expiresAt' && typeof value === 'string' && localExpiryText(value)) shown = [localExpiryText(value)!]; // Show local time on this computer without changing execution arguments.
    else shown = [clip(typeof value === 'string' ? value : JSON.stringify(maskSecrets(value)) ?? '', DETAIL_VALUE_MAX)];
    lines.push([label, ': ', ...shown]);
  }
  return lines.length ? joinCardLines(lines) : undefined;
}

/**
 * A branch starts a new AI run when input.send is an object, even an empty one, because it reruns the original request.
 * input.text without send only fills a draft and does not count as a run.
 */
function branchStartsRun(args: Record<string, unknown>): boolean {
  const input = args.input;
  return isRecord(input) && isRecord(input.send);
}

/** Detect duplicate instructions by text, then target ID (request, queue item or plan). Return undefined if neither exists. */
function dupMaterial(name: string, args: Record<string, unknown>): string | undefined {
  const str = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
  switch (name) {
    case 'request.send': case 'request.prepare-send': case 'request.queue-edit':
      return str(args.text) ? `${str(args.itemId)}\0${str(args.text)}` : undefined;
    case 'request.repeat-turn': return str(args.turnId) || undefined;
    case 'request.queue-send': return str(args.itemId) || undefined;
    case 'request.queue-resume': return 'resume';
    case 'request.branch-create': {
      const input = isRecord(args.input) ? args.input : {};
      const send = isRecord(input.send) ? input.send : {};
      return `${str(args.atTurnId)}\0${str(input.text)}\0${str(send.text)}\0${str(send.extra)}`;
    }
    default: return undefined;
  }
}

// Result text

/** Short outcome label. */
function outcomeLabel(outcome: AppActionOutcome, language: EngineLanguage): string {
  switch (outcome) {
    case 'done': return tx(language, '완료했습니다', 'Done');
    case 'accepted': return tx(language, '시작했습니다', 'Started');
    case 'blocked': return tx(language, '조건이 맞지 않아 바뀐 것이 없습니다', 'Conditions were not met; nothing changed');
    case 'conflict': return tx(language, '충돌했습니다', 'Conflict');
    case 'partial': return tx(language, '일부만 바뀌었습니다', 'Only partly changed');
    case 'failed': return tx(language, '실패했습니다', 'Failed');
    default: return tx(language, '결과를 확인하지 못했습니다', 'The result could not be confirmed');
  }
}

/** Summarize a step with outcome label, original message and conflict file count. The caller redacts secrets. */
function outcomeLine(outcome: AppActionOutcome, result: unknown, language: EngineLanguage): string {
  return clip([outcomeLabel(outcome, language), ...outcomeDetailParts(result, language)].join(' · '), 300);
}

/** Wire key when the activity detail contains only the result message without a conflict count. */
function outcomeDetailI18n(result: unknown): WireText | undefined {
  if (!isRecord(result) || typeof result.message !== 'string' || !result.message.trim() || !isWireText(result.messageI18n)) return undefined;
  return Array.isArray(result.conflicts) && result.conflicts.length ? undefined : result.messageI18n;
}

function outcomeDetailParts(result: unknown, language: EngineLanguage): string[] {
  const parts: string[] = [];
  if (isRecord(result)) {
    const text = typeof result.message === 'string' ? result.message : typeof result.error === 'string' ? result.error : typeof result.reason === 'string' ? result.reason : '';
    if (text.trim()) parts.push(clip(text.trim().replace(/\s+/g, ' '), 160));
    if (Array.isArray(result.conflicts) && result.conflicts.length) parts.push(tx(language, `충돌 파일 ${result.conflicts.length}개`, `${result.conflicts.length} conflicting files`));
  }
  return parts;
}

/** Activity detail omits the outcomeLine label, keeping message, error or reason plus conflict count. Return undefined if empty. */
function outcomeDetail(result: unknown, language: EngineLanguage): string | undefined {
  const text = clip(outcomeDetailParts(result, language).join(' · '), 300);
  return text || undefined;
}

/** Top-level app message fields and corresponding wire keys. */
const RESULT_NOTES = [['note', 'noteI18n'], ['notice', 'noticeI18n']] as const;

/**
 * Before limiting model output, render app messages in the conversation language and remove wire keys.
 * Change only keyed fields, preserving user content, filenames and external output.
 */
function drawResultNotes(result: unknown, language: EngineLanguage): unknown {
  if (!isRecord(result)) return result;
  let out = result;
  for (const [field, keyField] of RESULT_NOTES) {
    const i18n = out[keyField];
    if (!isWireText(i18n)) continue;
    const { [keyField]: _drawn, ...rest } = out;
    const given = rest[field];
    out = { ...rest, [field]: wireLocal(i18n, typeof given === 'string' ? given : '', language === 'ko' ? 'ko' : 'en') };
  }
  return out;
}

/** Return the original tool result or its prefix if oversized, preserving conflict files, commits and backup locations where possible. */
function keepResult(result: unknown, bytes: number, keyBytes: number): unknown {
  if (result === undefined) return undefined;
  if (isRecord(result) && result.kind === 'rewind' && Array.isArray(result.notRestored)) {
    if (Buffer.byteLength(JSON.stringify(result)) <= bytes) return result;
    return compactRewind(result, Math.max(RESULT_BYTES, bytes));
  }
  // Retain IDs, versions, kinds and counts in keys even for clipped or zero-budget results (successful steps from step 13 onward).
  if (bytes <= 0) return keyFields(result, keyBytes);
  const text = JSON.stringify(result);
  if (text === undefined || Buffer.byteLength(text, 'utf8') <= bytes) return result;
  const keys = keyFields(result, keyBytes);
  return { truncated: true, ...(keys ? { keys } : {}), preview: clipBytes(text, bytes) };
}

/** Always retain plan step IDs, paths, versions, kinds, verdicts and counts including …Lines fields such as memory.forget indexLines. */
const KEY_FIELD = /^(id|kind|path|from|to|name|version|revision|outcome|status|accepted|conflict|failed|moved|count|total|workFolder|workFolderPending)$|(Id|Version|Revision|Count|Lines)$/;

/**
 * Match the wire key for absent or finished delegations on stop. Tell only the AI which field was supplied and how to get the ID.
 */
function explainReply(name: string, args: Record<string, unknown>, reply: AppActionReply | 'aborted' | 'timeout'): AppActionReply | 'aborted' | 'timeout' {
  if (typeof reply === 'string' || reply.ok || name !== 'request.stop-delegation' || reply.messageI18n?.key !== 'wireWork.stop.delegationGone') return reply;
  const detail = wire('wireWork.aiResult.delegationGoneDetail', { sessionId: describeReceived(args.sessionId), delegationId: describeReceived(args.delegationId) });
  return { ...reply, message: wireLocal(detail, '', 'ko'), messageI18n: detail };
}

/** Copy short KEY_FIELD scalars in order up to the cap, descending three object levels and skipping arrays. Return undefined if empty. */
function keyFields(value: unknown, bytes: number, depth = 0): Record<string, unknown> | undefined {
  if (!isRecord(value) || depth > 3) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const kept = isRecord(item) ? keyFields(item, bytes, depth + 1)
      : KEY_FIELD.test(key) && (typeof item === 'number' || typeof item === 'boolean' || (typeof item === 'string' && item.length <= 300)) ? item : undefined;
    if (kept === undefined) continue;
    out[key] = kept;
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > bytes) { delete out[key]; break; }
  }
  return Object.keys(out).length ? out : undefined;
}

// Internal plan types

interface Refusal { code: string; message: string; extra?: Record<string, unknown>; display?: AppActionDisplay }

/** Reserve one instruction by incrementing the chain count and recording a duplicate key. Roll back if stopped before execution. */
interface Claim { sentFrom: SentFrom | undefined; dupKey?: string; chainId?: string; /** Destination conversation for budget checks on instructions that start runs. */ targetId?: string }
interface Admitted { args: Record<string, unknown>; generated: Set<string>; judged: { effect: AppActionEffect; reason?: string; place?: string }; view: boolean }

type MergeAction = 'merge' | 'sync-base' | 'clean' | 'recheck';

/** App default title when the AI omits a plan title. */
const planDefaultTitle = (language: EngineLanguage): string => tx(language, '앱 동작 계획', 'App action plan');

interface PlanStep {
  entry: AppActionEntry;
  args: Record<string, unknown>;
  generated: Set<string>;
  effect: AppActionEffect;
  title: string;
  /** Store bilingual activity titles as keys and arguments so language changes apply. */
  titleEn: string;
  titleKo: string;
  target?: string;
  preview: string[];
  /** Fragment lists for the first preview lines, used for card step previewI18n. */
  previewI18n?: CardParts[];
  irreversible: boolean;
  problem?: string;
  /** Select and update the fixed wire key with problem. Fall back to problem verbatim. */
  problemI18n?: WireText;
  /** Reason to skip execution (already registered). */
  skipped?: string;
  /** Engine-language skipped message for the tool response. */
  skippedEngine?: string;
  /** Tag ID resolved before creating a chat for title, tag and text follow-ups. Absent means no tag. */
  follow?: { tagId?: string };
  worktreeId?: string;
  mergeAction?: MergeAction;
  basis?: AppActionMergeBasis;
  /** Fingerprint of uncommitted changes when building the merge card. */
  expectFingerprint?: string;
  /** Canonical project registration path displayed on the card. recheckStep recomputes and compares it just before execution. */
  evidence?: string;
}

interface PlanEntry {
  id: string;
  turnId: string;
  state: 'waiting' | 'running' | 'done';
  /** Reuse the completed tool reply if the same plan arrives again. */
  result?: ToolResult;
  /** Retain the open approval ID and card copy for stop requests. Clear on completion. */
  approvalId?: string;
  live?: AppActionPlanCard;
  session?: Session;
  turn?: Turn;
  /** Cleanup needs only running status. Avoid retaining session copies replaced per request. */
  keep?: { session: Pick<Session, 'id'>; turn: Pick<Turn, 'id' | 'attemptId'> };
  /** Result body evicted under the retention limit. Remove the fingerprint entry when the request ends. */
  trimmed?: boolean;
}

/** Non-aborting signal for checking request completion based solely on whether the request is current. */
const NEVER_ABORTED = new AbortController().signal;

// Execution

export class AppActionRunner {
  private send: Send | null = null;
  private readonly waits = new Map<string, { finish(reply: AppActionReply): void; hideInput?: (text: string) => string }>();
  /** Map destination session plus NUL and text hash to send time (ms). Reject repeats within 30 seconds and prune on access without timers. */
  private readonly recent = new Map<string, number>();
  /** Track cumulative AI run starts per chainId independently of depth. Evict oldest entries above 500 without a timer. */
  private readonly chains = new Map<string, number>();
  /** Track each chainId limit separately from its count. Start at APP_ACTION_CHAIN_LIMIT and add APP_ACTION_CHAIN_EXTEND per accepted continuation. */
  private readonly limits = new Map<string, number>();
  /** Keep the most recent CHAIN_PATH_MAX conversation names per chainId for the chain card. */
  private readonly paths = new Map<string, string[]>();
  /** Calls on the same chainId share a pending continuation decision. */
  private readonly extending = new Map<string, Promise<boolean>>();
  /** In-memory state by planId. Keep only the latest PLAN_KEEP completed plans. */
  private readonly plans = new Map<string, PlanEntry>();

  constructor(private readonly host: AppActionHost) {}

  /** Child-result prechecks read the current chain limit, initially APP_ACTION_CHAIN_LIMIT plus any continuation grants. */
  chainLimitOf(chainId: string): number { return this.limits.get(chainId) ?? APP_ACTION_CHAIN_LIMIT; }

  /** Open a card and await response or expiry. Immediately pass the saved approval to onOpen so running plans can update their cards. */
  private async ask(session: Session, turn: Turn, signal: AbortSignal, card: AppActionCard, body: string, onOpen?: (approval: Approval) => void, bodyI18n?: WireText): Promise<'accepted' | 'declined' | 'closed'> {
    let opened: { approval: Approval; decision: Promise<ApprovalDecision> };
    try { opened = this.host.open(session, turn, signal, card, body, bodyI18n); }
    catch { return 'closed'; }
    onOpen?.(opened.approval);
    const decision = await opened.decision;
    return decision === 'accept' && opened.approval.status === 'accepted' ? 'accepted' : decision === 'decline' || opened.approval.status === 'declined' ? 'declined' : 'closed';
  }

  /** Fallback approval card title. See approvalBodyI18n for UI translations. */
  private approvalBody(language: EngineLanguage, title: string): string {
    return tx(language, `앱 동작 승인이 필요합니다 · ${title}`, `App action needs approval · ${title}`);
  }

  /** Approval notification body key. Look up the full name then final kind in the label dictionary. Fall back to title in both languages. */
  private approvalBodyI18n(action: string, title: string): WireText {
    const say = (language: 'ko' | 'en'): string => appActionHumanName(action, language) ?? title;
    return wire('wireWork.appAction.approvalBody', { action: say('ko'), ...{ actionEn: say('en') } });
  }

  /** Main process channel. The execution tool reports its absence on server builds. */
  bind(send: Send | null): void { this.send = send; }

  /** Deliver main process app-action-result messages to waiting calls. Discard late results without a waiter. */
  receive(data: unknown): void {
    if (!isRecord(data) || typeof data.id !== 'string' || typeof data.ok !== 'boolean') return;
    const pending = this.waits.get(data.id);
    if (!pending) return;
    const wait = pending.finish;
    const { hideInput } = pending;
    if (data.ok) {
      const result = hideInput ? redactValue(data.result, hideInput, 0, false) : data.result;
      wait({ id: data.id, ok: true, result });
      return;
    }
    const failureText = (text: string) => redactScreenText(hideInput ? hideInput(text) : text);
    const code = APP_ACTION_FAIL_CODES.find(item => item === data.code) ?? 'failed';
    // Handle screen truncation markers and redact before clipping errors to avoid exposing secret fragments at the boundary.
    // redactScreenText masks full and overlapping values together on the original text so fragments cannot survive.
    // Forward valid fixed error keys for plan cards in the current UI language. Apply the same redaction to string arguments and discard malformed keys.
    const messageI18n: WireText | undefined = isWireText(data.messageI18n)
      ? { key: data.messageI18n.key, ...(data.messageI18n.args ? { args: Object.fromEntries(Object.entries(data.messageI18n.args).map(([name, value]) => [name, typeof value === 'string' ? clip(failureText(value), 500) : value])) } : {}) }
      : undefined;
    // Drop structured failure data exceeding the success limit. Redact values like failure messages.
    let failData: Record<string, unknown> | undefined;
    if (isRecord(data.data)) {
      try {
        if (Buffer.byteLength(JSON.stringify(data.data), 'utf8') <= SCREEN_COMMAND_DATA_MAX_BYTES) failData = redactValue(data.data, failureText) as Record<string, unknown>;
      } catch { failData = undefined; }
    }
    wait({ id: data.id, ok: false, code, message: typeof data.message === 'string' ? clip(failureText(data.message), 500) : '', ...(messageI18n ? { messageI18n } : {}), ...(failData ? { data: failData } : {}) });
  }

  /**
   * Stop a running plan after its current step. Return false if no active plan matches the approval ID.
   * Set stopRequested on the card and notify the UI.
   */
  requestPlanStop(approvalId: string): boolean {
    for (const plan of this.plans.values()) {
      if (plan.approvalId !== approvalId || plan.state !== 'running' || !plan.live || !plan.session || !plan.turn) continue;
      if (!plan.live.stopRequested) {
        plan.live.stopRequested = true;
        this.host.refresh(plan.session, plan.turn);
      }
      return true;
    }
    return false;
  }

  /** Whether this request has a waiting or running plan. */
  private planBusy(turnId: string): boolean {
    for (const plan of this.plans.values()) if (plan.turnId === turnId && plan.state !== 'done') return true;
    return false;
  }

  /**
   * Evict completed plans oldest first above PLAN_KEEP. For live requests keep fingerprints and clear only result bodies
   * to prevent replay as new plans. Drop those entries during the next cleanup after request completion without a timer.
   */
  private trimPlans(): void {
    let finished = 0;
    for (const plan of this.plans.values()) if (plan.state === 'done' && !plan.trimmed) finished += 1;
    for (const [id, plan] of this.plans) {
      if (plan.state !== 'done') continue;
      const ended = !plan.keep || this.host.closed(plan.keep.session, plan.keep.turn, NEVER_ABORTED);
      if (plan.trimmed) {
        if (ended) this.plans.delete(id);
        continue;
      }
      if (finished <= PLAN_KEEP) continue;
      finished -= 1;
      if (ended) this.plans.delete(id);
      else { plan.result = undefined; plan.trimmed = true; }
    }
  }

  /** Provide both tools with descriptions and argument help in the conversation language. */
  tools(session: Session, turn: Turn, language: EngineLanguage): AppTool[] {
    const text = engineText(ENGINE_TEXT.appActionTools, language);
    return [
      { name: APP_ACTION_TOOL_NAMES.find, description: text.find.description,
        inputSchema: { type: 'object', properties: { query: { type: 'string', description: text.find.query },
          channel: { type: 'string', enum: [...CHANNELS], description: text.find.channel },
          offset: { type: 'number', description: text.find.offset } }, additionalProperties: false },
        annotations: { readOnlyHint: true },
        // Record invalid channel refusals in the UI language in activity while replying to the model in the conversation language.
        call: async args => this.find(args, language, (message, i18n) => {
          const said = humanText(message, i18n, language, this.host.textLanguageOf(session));
          this.reporters(session, turn, language).note(APP_ACTION_TOOL_NAMES.find, said, false, false, undefined, { outcome: 'failed', detail: clip(said, 300), detailI18n: i18n }, 'invalid');
        }) },
      { name: APP_ACTION_TOOL_NAMES.run, description: text.run.description,
        inputSchema: { type: 'object', properties: { name: { type: 'string', description: text.run.name },
          args: { type: 'object', description: text.run.args, additionalProperties: true }, sessionId: { type: 'string', description: text.run.sessionId },
          plan: { type: 'object', description: tx(language, '여러 단계 계획. 단계의 action 은 동작 이름, args 는 그 인자(화면·첨부 동작 제외). 실패 결과의 completedSteps 에는 호출 접수(accepted)까지만 된 단계도 들어간다.', 'Multi-step plan of backend request actions.'),
            properties: { title: { type: 'string' },
              steps: { type: 'array', items: { type: 'object', properties: { action: { type: 'string' }, args: { type: 'object', additionalProperties: true } }, required: ['action'], additionalProperties: false } } },
            required: ['steps'], additionalProperties: false } },
          additionalProperties: false },
        call: (args, signal) => this.run(session, turn, args, signal) },
    ];
  }

  /** Filter the catalog loaded asynchronously once and return names, descriptions, effects and argument schemas as compact JSON. */
  async find(args: Record<string, unknown>, language: EngineLanguage, refused?: (message: string, i18n: WireText) => void): Promise<ToolResult> {
    const query = typeof args.query === 'string' ? clipChars(args.query, 200) : '';
    const channel = args.channel;
    if (channel !== undefined && (typeof channel !== 'string' || !(CHANNELS as readonly string[]).includes(channel))) {
      const message = tx(language, `channel 은 ${CHANNELS.join(', ')} 중 하나여야 합니다.`, `channel must be one of ${CHANNELS.join(', ')}.`);
      refused?.(message, wire('wireWork.appAction.findChannelInvalid', { channels: CHANNELS.join(', ') }));
      return { text: message, isError: true };
    }
    const offset = typeof args.offset === 'number' && Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
    // Exact guide topics return the full app instruction section regardless of channel.
    const topic = query.trim();
    const section = offset === 0 ? GUIDE_TOPICS.get(topic) : undefined;
    if (section) return { text: JSON.stringify({ topic, guide: engineText(ENGINE_TEXT.appRules, language)[section]() }) };
    const catalog = await loadAppActionCatalog();
    // For exact action names return only that schema at unlimited depth within 8 KB.
    // Route offset > 0 through normal search. Exact results have a single page with matched equal to 1.
    const exactEntry = offset === 0 ? getAppAction(catalog, query.trim()) : undefined;
    if (exactEntry && (!channel || exactEntry.channel === channel)) {
      const cacheable = !MERGE_GUIDE_ACTIONS.has(exactEntry.name) && exactEntry.name !== TASK_GUIDE_ACTION;
      const cached = cacheable && exactTexts.get(exactEntry)?.get(language);
      if (cached) return { text: cached };
      const { effect, summary } = foundAppAction(exactEntry, language);
      const head = { name: exactEntry.name, summary: clip(withoutDocRefs(summary), 400), effect };
      // Keep the fixed guide separate from the 400-character summary and outside the 8 KB cap. Limit only remaining fields such as argument schemas.
      const guide = MERGE_GUIDE_ACTIONS.has(exactEntry.name) ? mergeGuide(language) : exactEntry.name === TASK_GUIDE_ACTION ? taskScriptGuide(language) : undefined;
      const shapes: Array<[number, boolean]> = [[PARAM_DEPTH_FULL, true], [PARAM_DEPTH, true], [PARAM_DEPTH, false], [1, false]];
      for (const [index, [depth, variants]] of shapes.entries()) {
        const found = { actions: [{ ...head, params: compactParams(exactEntry, language, depth, variants) }], matched: 1, ...(index > 0 ? { truncated: true } : {}), total: catalog.length };
        const text = JSON.stringify(found);
        if (Buffer.byteLength(text, 'utf8') > FIND_BYTES) continue;
        if (guide !== undefined) return { text: JSON.stringify({ ...found, guide }) };
        let texts = exactTexts.get(exactEntry);
        if (!texts) exactTexts.set(exactEntry, texts = new Map());
        texts.set(language, text);
        return { text };
      }
      return { text: JSON.stringify({ ...JSON.parse(limited({ actions: [{ ...head, params: compactParams(exactEntry, language, 0, false) }], matched: 1, truncated: true }, FIND_BYTES)), guide }) };
    }
    const budget = FIND_BYTES - 120;
    if (topic) return { text: searchActions(catalog, topic, channel ?? '', offset, language, listedAction, shortAction, FIND_LIMIT, budget) };
    const listed = defaultActions(catalog);
    const matches = channel ? listed.filter(entry => entry.channel === channel) : listed;
    let size = 2;
    const items: string[] = [];
    for (const entry of matches.slice(offset, offset + FIND_LIMIT)) {
      const item = items.length ? listedAction(entry, language) : shortAction(entry, language, budget - size - 1);
      const bytes = Buffer.byteLength(item) + 1;
      if (size + bytes > budget) break;
      items.push(item);
      size += bytes;
    }
    const next = offset + items.length;
    const more = next < matches.length ? `,"truncated":true,"nextOffset":${next}` : '';
    return { text: `{"actions":[${items.join(',')}],"matched":${matches.length}${more},"total":${catalog.length}}` };
  }

  /** Whether the AI's action can raise access to full. These need a card whatever the mode or consent. */
  private raisesToFull(name: string, args: Record<string, unknown>): boolean {
    const target = typeof args.sessionId === 'string' ? this.host.session(args.sessionId) : undefined;
    switch (name) {
      case 'screen.chat-approval-full': return true;
      // A backup carries its own approval settings, which may be full.
      case 'app.records-restore': return true;
      // Clearing an override (null) falls back to settings, which may be full.
      case 'request.set-session-approval': return args.approval !== 'ask' && args.approval !== 'workspace' && target?.approvalOverride !== 'full';
      case 'request.set-new-chat-approval': return args.approval === 'full' || (args.consent === true && !this.host.consented());
      case 'request.set-approval-consent': return args.on !== false && !this.host.consented();
      case 'request.quick-setup': return (args.answers as { workStyle?: unknown } | undefined)?.workStyle === 'autonomous';
      case 'request.settings-proposal': {
        if (args.action === 'decline') return false;
        const picked = Array.isArray(args.items) ? args.items : [];
        const items = target?.settingsProposals?.find(item => item.id === args.proposalId)?.items ?? [];
        return items.some((item, index) => item.id === 'approval'
          && (args.action === 'revert' ? item.before === 'full' : item.to === 'full' && picked.includes(index)));
      }
      // Accepting another chat's card that raises access is raising it too.
      case 'request.respond-approval': {
        if (args.decision !== 'accept') return false;
        if (args.raiseToFull === true) return true;
        const card = target?.turns.find(turn => turn.id === args.turnId)?.approvals?.find(item => item.id === args.approvalId)?.appAction;
        return card !== undefined && [card.action, ...card.plan?.steps.map(step => step.action) ?? []].some(action => RAISE_ACTIONS.has(action));
      }
      default: return false;
    }
  }

  /** Apply identical approval card rules to single actions and plan steps. */
  private needsApprovalCard({ entry, args, effect }: Pick<PlanStep, 'entry' | 'args' | 'effect'>, mode: ApprovalMode, autoApprove: boolean): boolean {
    if (entry.name === 'request.respond-approval' && typeof args.sessionId === 'string') {
      const targetTurn = this.host.session(args.sessionId)?.turns.find(turn => turn.id === args.turnId);
      const approval = targetTurn?.approvals?.find(item => item.id === args.approvalId && item.attemptId === args.attemptId);
      if (approval?.kind === 'question' || approval?.kind === 'elicitation') return true;
    }
    if (this.raisesToFull(entry.name, args)) return true;
    return !(autoApprove || effect === 'read' || screenGrade(entry) === 'view' ||
      (mode === 'workspace' && effect === 'low') || CARDLESS_ACTIONS.has(entry.name) ||
      // The destination computer handles the run's approvals; only an 'ask' chat confirms the send here first.
      (mode !== 'ask' && remoteComputerOf(entry.name, args) !== undefined));
  }

  /** Bind helpers for activity rows, refusals and common short replies to this request. */
  private reporters(session: Session, turn: Turn, language: EngineLanguage) {
    const note = (action: string, summary: string, ok: boolean, auto: boolean, undo?: AppActionRecord['undo'], display?: AppActionDisplay, code?: string): void => {
      const record: AppActionRecord = { id: randomUUID(), action: clip(action, 200), summary: clip(summary, SUMMARY_MAX), at: new Date().toISOString(), ok, auto,
        ...(undo ? { undo } : {}), ...(display ? { display } : {}), ...(code ? { code: clip(code, 60) } : {}) };
      this.host.record(session, turn, record);
    };
    // Return message to the model. Record summary in the text language or fall back to the display wire key for activity.
    const refuse = (code: string, message: string, action: string, extra: Record<string, unknown> = {}, display?: AppActionDisplay, summary?: string): ToolResult => {
      const said = summary ?? humanText(message, display?.detailI18n, language, this.host.textLanguageOf(session));
      note(action, `${said}`, false, false, undefined, display && said !== message ? { ...display, detail: clip(said, 300) } : display, code);
      return { text: JSON.stringify({ ok: false, code, message, ...extra }), isError: true };
    };
    const ended = (): ToolResult => ({ text: tx(language, '요청이 이미 끝났거나 멈춰 실행하지 않았습니다.', 'The request already ended or was stopped; nothing was run.'), isError: true });
    const off = (action: string): ToolResult => {
      const message = tx(language, '앱 기능 사용이 꺼져 있어 실행하지 않았습니다.', 'App actions are turned off; nothing was run.');
      return refuse('off', message, action, {}, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.disabled') });
    };
    return { note, refuse, ended, off };
  }

  /**
   * Strip gate and origin fields, default the target to this conversation and supply a send request ID.
   * Check closure, unknown origin and AI-request permission changes in order. Return refusal reasons synchronously so all steps can be checked before any change.
   */
  private admit(session: Session, turn: Turn, entry: AppActionEntry, rawArgs: Record<string, unknown>, sessionIdArg: unknown, language: EngineLanguage): Admitted | { refuse: Refusal } {
    const args: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawArgs)) if (!STRIPPED_ARGS.has(key)) args[key] = value;
    // Models often name the conversation to open in sessionId. Their own ID there still means the caller.
    if (entry.name === 'screen.pane-open-session' && args.targetSessionId === undefined && typeof args.sessionId === 'string' && this.host.session(args.sessionId)?.id !== session.id) {
      args.targetSessionId = args.sessionId;
      delete args.sessionId;
    }
    // Skip the session ID default where leaving it out means something else: another settings level, a new chat rule preview or NO_DEFAULT_SESSION.
    const layerOther = (entry.name === 'request.file-favorites' && args.projectId !== undefined) || (entry.name === 'request.auto-compact-read' && args.scope !== 'session') || (entry.name === 'request.set-auto-compact-override' && args.projectId !== undefined)
      || (entry.name === 'common-rules.read' && args.newChat !== undefined && !sessionIdArg)
      || (NO_DEFAULT_SESSION.has(entry.name) && !sessionIdArg);
    if ('sessionId' in entry.params.properties && args.sessionId === undefined && !layerOther) {
      args.sessionId = typeof sessionIdArg === 'string' && sessionIdArg ? sessionIdArg : session.id;
    }
    // An AI rarely knows project IDs, so a project memory without one belongs to the calling conversation's project.
    if ((entry.name === 'common-memory.add' || entry.name === 'common-memory.move') && args.scope === 'project' && args.projectId === undefined && session.projectId) args.projectId = session.projectId;
    // Expand unique short session IDs. Leave unresolved IDs for missing destination rejection.
    const remote = typeof args.computer === 'string' && args.computer.trim() !== '' && args.computer.trim().toLowerCase() !== 'local';
    const full = (id: unknown): unknown => typeof id === 'string' && !remote ? this.host.session(id)?.id ?? id : id;
    for (const field of SESSION_REF_FIELDS) {
      const given = args[field];
      if (Array.isArray(given)) args[field] = given.map(full);
      else if (given !== undefined) args[field] = full(given);
    }
    // Expand scheduled chat links in chat.sessionId and schedule.chat.sessionId too.
    const chatHolder = (holder: Record<string, unknown>): void => {
      const chat = holder.chat;
      if (isRecord(chat) && typeof chat.sessionId === 'string') holder.chat = { ...chat, sessionId: full(chat.sessionId) };
    };
    if (isRecord(args.schedule)) { const copy = { ...args.schedule }; chatHolder(copy); args.schedule = copy; }
    chatHolder(args);
    // Reject missing or ambiguous short IDs for every action so operations such as stop cannot silently do nothing.
    if (!remote) {
      for (const field of SESSION_REF_FIELDS) {
        const given = args[field];
        const unresolved = (Array.isArray(given) ? given : [given]).find((id): id is string => typeof id === 'string' && SHORT_REF.test(id));
        if (unresolved === undefined) continue;
        const alike = this.host.sessionsLike(unresolved);
        if (alike.length > 1) return { refuse: ambiguousRef(field, alike.map(item => ({ id: item.id, title: clip(item.title, 80) })), language) };
        const detail = wire('wireWork.appAction.receiverNotFoundDetail', { field, received: describeReceived(unresolved) });
        const message = wireLocal(detail, '', language === 'ko' ? 'ko' : 'en');
        return { refuse: { code: 'invalid', message, extra: { field }, display: { outcome: 'failed', detail: message, detailI18n: detail } } };
      }
    }
    // Expand short delegation and request IDs the same way. Leave unmatched ones for the action's own not-found reply.
    const owner = remote ? undefined : typeof args.sessionId === 'string' ? this.host.session(args.sessionId) : session;
    for (const [field, list] of Object.entries(INNER_REF_FIELDS)) {
      const given = args[field];
      if (!owner || given === undefined || !(field in entry.params.properties)) continue;
      const items: readonly { id: string }[] = owner[list] ?? [];
      const ids = Array.isArray(given) ? [...given] : [given];
      for (const [index, id] of ids.entries()) {
        const alike = typeof id === 'string' ? shortRefMatches(items, id) : [];
        if (alike.length > 1) return { refuse: ambiguousRef(field, alike.map(item => ({ id: item.id })), language) };
        if (alike.length) ids[index] = alike[0].id;
      }
      args[field] = Array.isArray(given) ? ids : ids[0];
    }
    const generated = new Set<string>();
    // Always generate request IDs in the app because model values may fail format checks.
    for (const key of APP_FILLED[entry.name] ?? []) { args[key] = randomUUID(); generated.add(key); }
    // Resolve relative attachments against the destination workspace. Execution still checks for paths outside it.
    const pathKey = PATH_ARGS[entry.name];
    if (pathKey && Array.isArray(args[pathKey])) {
      const base = (typeof args.sessionId === 'string' ? this.host.session(args.sessionId) : session)?.projectPath;
      if (base) args[pathKey] = (args[pathKey] as unknown[]).map(item => typeof item === 'string' && item && !isAbsolute(item) ? resolve(base, item) : item);
    }
    // Check closure. Allow only view, setting, read and change screen grades. Unknown grades are closed.
    const grade = screenGrade(entry);
    const judged: Admitted['judged'] = grade
      ? grade === 'closed'
        ? { effect: 'closed', reason: tx(language, '이 화면 명령은 AI 가 쓸 수 없습니다.', 'The AI may not use this screen command.') }
        : { effect: grade === 'read' ? 'read' : grade === 'change' ? 'change' : 'low' }
      : appActionEffect(entry.name, args, defaultAppActionBase(entry), language);
    if (judged.effect === 'closed') {
      const place = judged.place;
      const message = `${judged.reason ?? ''}${place ? tx(language, ` 사용자가 직접 하세요: ${place}`, ` The user does this in: ${place}`) : ''}`.trim();
      let closedI18n: WireText;
      if (grade === 'closed') closedI18n = wire('wireWork.appAction.screenClosed');
      else {
        const inKo = appActionEffect(entry.name, args, defaultAppActionBase(entry), 'ko');
        const inEn = appActionEffect(entry.name, args, defaultAppActionBase(entry), 'en');
        const reasons = { reason: inKo.reason ?? '', reasonEn: inEn.reason ?? '', place: inKo.place ?? '', placeEn: inEn.place ?? inKo.place ?? '' };
        closedI18n = inKo.place ? wire('wireWork.appAction.closedReasonAt', reasons) : wire('wireWork.appAction.closedReason', reasons);
      }
      return { refuse: { code: 'closed', message, ...(place ? { extra: { place } } : {}), display: { outcome: 'failed', detail: message, detailI18n: closedI18n } } };
    }
    // Use the same approval mode and consent for risky browser actions and blocked navigation as for users. Record the actor with the effect.
    // Validate screen arguments against the table before reaching the main process or UI.
    const problem = grade ? screenArgProblem(entry, args, language) : undefined;
    if (problem) return { refuse: { code: 'invalid', message: problem.message, display: { outcome: 'failed', detail: clip(problem.message, 300), detailI18n: problem.i18n } } };
    // Allow only reads for unknown origins such as older turns without sentFrom. Never assume local.
    if (!turn.sentFrom && judged.effect !== 'read') {
      const message = tx(language, '출처를 알 수 없는 요청이라 앱 기능을 바꿀 수 없습니다', 'The request origin is unknown, so app features cannot be changed.');
      return { refuse: { code: 'closed', message, display: { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.originUnknown') } } };
    }
    const userRules = movesUserRules(entry.name, args);
    if (entry.name === 'request.migrate-memory-apply' || userRules) {
      const stop = memoryWriteStop(session, turn, id => this.host.session(id));
      const reason = stop?.errorI18n ?? (userRules ? userRulesStop(args) : undefined);
      if (reason) {
        const message = wireLocal(reason, stop?.error ?? reason.key, language === 'ko' ? 'ko' : 'en');
        return { refuse: { code: 'closed', message, display: { outcome: 'failed', detail: message, detailI18n: reason } } };
      }
      // Only a person can confirm sensitive text, so drop a confirmation written by the model.
      if (Array.isArray(args.items)) args.items = args.items.map(item => isRecord(item) ? { ...item, confirmSensitive: undefined } : item);
    }
    // AI-initiated requests follow the same approval mode as human requests. Keep the actor in the record.
    // Only the caller can be the parent. Only the caller or a direct child can be detached.
    resolveThisParent(entry.name, args, session.id);
    // Infer engine before account. Use the model's engine when specified, otherwise the parent or new chat default.
    // Reject creation if model ownership cannot be resolved or the supplied engine conflicts.
    const engineProblem = fillCreateEngine(entry.name, args, language, { parent: id => this.host.session(id), enginesWithModel: model => this.host.enginesWithModel(model), newChatEngine: () => this.host.newChatEngine() });
    if (engineProblem) return { refuse: { code: 'invalid', message: engineProblem.message, display: { outcome: 'failed', detail: clip(engineProblem.message, 300), detailI18n: engineProblem.i18n } } };
    // Fill omitted accounts from the parent then the new chat default before building the approval summary.
    fillCreateAccount(entry.name, args, { parent: id => { const parent = this.host.session(id); return parent && { engine: parent.engine, account: parent.account }; }, newChatAccount: engine => this.host.newChatAccount(engine), use: (engine, account) => this.host.accountUse(engine, account) });
    const relation = this.childRelation(session, entry, args);
    if (relation) {
      const message = wireLocal(relation, '', language === 'ko' ? 'ko' : 'en');
      return { refuse: { code: 'invalid', message, display: { outcome: 'failed', detail: message, detailI18n: relation } } };
    }
    // Default place to the AI-specified child chat directory. Otherwise specifying the app workspace root would open a new chat subdirectory.
    if (entry.name === CREATE_SESSION && args.parentSessionId !== undefined && typeof args.projectPath === 'string' && args.place === undefined && args.noFolder !== true) args.place = 'here';
    return { args, generated, judged, view: grade === 'view' };
  }

  /** create-session accepts only the caller as parent and sets parentBy to 'ai'. Limit detach to caller or direct children. Allow session-set-parent only for parentless or direct children with caller as parent. Child lists need an existing conversation. Return refusal reasons. */
  private childRelation(session: Session, entry: AppActionEntry, args: Record<string, unknown>): WireText | undefined {
    if (entry.name === 'request.create-session' && args.parentSessionId !== undefined) {
      if (args.parentSessionId !== session.id) return wire('wireWork.appAction.parentOnlyThis');
      args.parentBy = 'ai';
    }
    if (entry.name === 'request.session-set-parent') {
      if (args.parentSessionId !== session.id) return wire('wireWork.appAction.parentOnlyThis');
      const owner = typeof args.sessionId === 'string' ? this.host.session(args.sessionId)?.parent?.sessionId : undefined;
      if (owner !== undefined && owner !== session.id) return wire('wireWork.appAction.attachOnlyFree');
    }
    // The backend answers a missing conversation with a bare not-found, so say here what to do instead.
    if (entry.name === 'request.session-children' && typeof args.sessionId === 'string' && !this.host.session(args.sessionId)) return wire('wireWork.aiResult.chatNotFoundDetail', { field: 'sessionId', received: describeReceived(args.sessionId) });
    const foreign = typeof args.sessionId === 'string' && args.sessionId !== session.id && this.host.session(args.sessionId)?.parent?.sessionId !== session.id;
    if (foreign && entry.name === 'request.session-detach-parent') return wire('wireWork.appAction.detachOnlyOwn');
    return undefined;
  }

  /**
   * Precheck plan argument schemas using catalog params.required shared by all variants and top-level field types.
   * Skip app-generated or removed fields. Return the first invalid name and reason, or undefined on success.
   */
  private paramProblem(entry: AppActionEntry, args: Record<string, unknown>, language: EngineLanguage): { field: string; expected: string; message: string; i18n: WireText } | undefined {
    const skip = APP_FILLED[entry.name];
    const declared = (field: string): string => {
      const raw = entry.params.properties[field];
      const type = isRecord(raw) ? raw.type : undefined;
      return typeof type === 'string' ? type : Array.isArray(type) ? type.join('|') : 'required';
    };
    // Distinguish argument names like request.worktree-merge args.action from the step's action name. Include allowed choices when fixed.
    const missing = (field: string): { field: string; expected: string; message: string; i18n: WireText } => {
      const raw = entry.params.properties[field];
      const values = isRecord(raw) && Array.isArray(raw.enum) ? raw.enum.filter((item): item is string | number => typeof item === 'string' || typeof item === 'number').join('·') : '';
      return { field, expected: declared(field), message: values
        ? tx(language, /* i18n-keep: App action result for the model only. */ `필수 칸 args.${field} 이(가) 없습니다. 단계의 action(동작 이름)이 아니라 이 동작의 args 안에 ${field} 를 넣으세요(${values} 중 하나).`, `The required field args.${field} is missing. It goes inside this action's args, not the step's action name (one of ${values}).`)
        : tx(language, /* i18n-keep: App action result for the model only. */ `필수 칸 args.${field} 이(가) 없습니다. 단계의 action(동작 이름)이 아니라 이 동작의 args 안에 넣으세요.`, `The required field args.${field} is missing. Put it inside this action's args, not in the step's action name.`),
        i18n: wire(values ? 'wireWork.appAction.requiredArgsFieldValues' : 'wireWork.appAction.requiredArgsField', { field, values }) };
    };
    for (const field of entry.params.required ?? []) {
      if (skip?.has(field) || STRIPPED_ARGS.has(field)) continue;
      if (args[field] === undefined) return missing(field);
    }
    // Also check required fields of variants whose when conditions match, such as targets for replace apply.
    const variant = entry.params.variants?.find(item => Object.entries(item.when).every(([key, value]) => args[key] === value));
    for (const field of variant?.required ?? []) {
      if (skip?.has(field) || STRIPPED_ARGS.has(field)) continue;
      if (args[field] === undefined) return missing(field);
    }
    for (const [field, value] of Object.entries(args)) {
      if (value === undefined) continue;
      const raw = entry.params.properties[field];
      const type = isRecord(raw) ? raw.type : undefined;
      const types = typeof type === 'string' ? [type] : Array.isArray(type) ? type.filter((item): item is string => typeof item === 'string') : [];
      if (!types.length) continue;
      const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
      if (types.includes(actual) || (actual === 'integer' && types.includes('number'))) continue;
      if (!types.every(item => ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'].includes(item))) continue;
      return { field, expected: types.join('|'), message: tx(language, `${field} 의 형식이 올바르지 않습니다(${types.join('|')} 이어야 합니다).`,`${field} has the wrong type (expected ${types.join('|')}).`), i18n: wire('wireWork.appAction.fieldType', { field, type: types.join('|') }) };
    }
    return undefined;
  }

  /**
   * Read destination, chain and duplicate check inputs without mutation. Return undefined for non-instruction actions.
   * Skip local destination lookup for remote sends. Track chains and duplicate keys locally since session IDs are unique across computers.
   */
  private instructInfo(session: Session, turn: Turn, entry: AppActionEntry, args: Record<string, unknown>, language: EngineLanguage):
    undefined | { refuse: Refusal } | { targetId: string; target?: Session; targetTitle: string; remote?: string; from: SentFrom; chainId: string; root: SentFromRoot; dupKey?: string } {
    if (!(INSTRUCTING.has(entry.name) && (entry.name !== 'request.branch-create' || branchStartsRun(args)))) return undefined;
    const targetId = typeof args.sessionId === 'string' ? args.sessionId : session.id;
    const remote = remoteComputerOf(entry.name, args);
    const target = remote ? undefined : targetId === session.id ? session : this.host.session(targetId);
    if (!remote && !target) {
      const detail = wire('wireWork.appAction.receiverNotFoundDetail', { field: 'sessionId', received: describeReceived(targetId) });
      const message = wireLocal(detail, '', language === 'ko' ? 'ko' : 'en');
      return { refuse: { code: 'invalid', message, extra: { field: 'sessionId' }, display: { outcome: 'failed', detail: message, detailI18n: detail } } };
    }
    if (target && (target.temporary)) {
      const message = tx(language, '임시 대화에는 지시를 보낼 수 없습니다.', 'Instructions cannot be sent to temporary conversations.');
      return { refuse: { code: 'closed', message, display: { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.closedTemporary') } } };
    }
    const from = turn.sentFrom;
    if (!from) {
      const message = tx(language, '출처를 알 수 없는 요청이라 앱 기능을 바꿀 수 없습니다', 'The request origin is unknown, so app features cannot be changed.');
      return { refuse: { code: 'closed', message, display: { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.originUnknown') } } };
    }
    const chainId = from.via === 'ai' ? from.chainId : turn.id;
    const root: SentFromRoot = from.via === 'ai' ? from.root : from;
    const material = dupMaterial(entry.name, args);
    // Omit computer from duplicate keys so alternating host names and IDs still match the same globally unique session ID.
    return { targetId, ...(target ? { target } : {}), targetTitle: target ? target.title.trim() || target.id : targetId, ...(remote ? { remote } : {}), from, chainId, root,
      ...(material ? { dupKey: `${targetId}\0${entry.name}\0${createHash('sha256').update(material).digest('hex')}` } : {}) };
  }

  /** Use the larger cumulative chain count if another conversation has advanced it. */
  private chainCountOf(chainId: string, from: SentFrom): number {
    return Math.max(this.chains.get(chainId) ?? 0, from.via === 'ai' ? from.chainCount : 0);
  }

  /**
   * Reserve a send after destination, duplicate and cumulative limit checks. At the limit ask to continue only without full access or app consent, then increment.
   * Return only origin for other actions. Undo the reservation with unclaim if stopped before execution.
   */
  private async claim(session: Session, turn: Turn, entry: AppActionEntry, args: Record<string, unknown>, language: EngineLanguage, signal: AbortSignal, hide?: (text: string) => string): Promise<{ refuse: Refusal } | { claim: Claim }> {
    const info = this.instructInfo(session, turn, entry, args, language);
    if (!info) return { claim: { sentFrom: turn.sentFrom } };
    if ('refuse' in info) return info;
    // Reject duplicates before incrementing so refused sends consume no chain allowance.
    if (info.dupKey && this.duplicate(info.dupKey)) {
      const message = tx(language, '같은 대화에 같은 글을 30초 안에 다시 보낼 수 없습니다.', 'The same text cannot be sent to the same conversation again within 30 seconds.');
      return { refuse: { code: 'duplicate', message, display: { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.duplicateSend') } } };
    }
    const { chainId, from } = info;
    const chainLimitRefusal = (limit: number): { refuse: Refusal } => {
      const message = tx(language, `AI끼리 이어진 지시가 ${limit}번을 넘어 보내지 않았습니다. 사용자가 직접 이어서 보내야 합니다.`,
        `AI-to-AI instructions exceeded ${limit} in one chain; not sent. The user has to continue.`);
      return { refuse: { code: 'chain-limit', message, display: { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.chainLimit', { limit }) } } };
    };
    let limit = this.limits.get(chainId) ?? APP_ACTION_CHAIN_LIMIT;
    let chainCount = this.chainCountOf(chainId, from) + 1;
    if (chainCount > limit && !autoApproves(session, turn.execution?.approval, this.host.consented())) {
      // Remote sends have no confirmation card. Reject at the chain limit without offering continuation.
      if (!info.target) return chainLimitRefusal(limit);
      // Share one pending continuation card per chain at the limit. Stop waiting when this call's attempt ends.
      const accepted = await this.waitOrAbort(this.askExtend(session, turn, signal, info.target, from, chainId, chainCount - 1, limit, args, language, hide), signal);
      if (!accepted || this.host.closed(session, turn, signal)) return chainLimitRefusal(limit);
      limit = this.limits.get(chainId) ?? limit;
      chainCount = this.chainCountOf(chainId, from) + 1;
      if (chainCount > limit) return chainLimitRefusal(limit);
    }
    this.chains.delete(chainId);
    this.chains.set(chainId, chainCount);
    const names = this.paths.get(chainId) ?? (from.via === 'ai' && from.sessionTitle ? [clip(from.sessionTitle, 60)] : []);
    const here = clip(session.title.trim() || session.id, 60);
    const trail = [...names];
    if (trail[trail.length - 1] !== here) trail.push(here);
    const there = clip(info.targetTitle, 60);
    if (trail[trail.length - 1] !== there) trail.push(there);
    this.paths.delete(chainId);
    this.paths.set(chainId, trail.slice(-CHAIN_PATH_MAX));
    while (this.chains.size > CHAIN_KEEP) this.chains.delete(this.chains.keys().next().value as string);
    while (this.paths.size > CHAIN_KEEP) this.paths.delete(this.paths.keys().next().value as string);
    while (this.limits.size > CHAIN_KEEP) this.limits.delete(this.limits.keys().next().value as string);
    return { claim: { sentFrom: { via: 'ai', sessionId: session.id, turnId: turn.id, sessionTitle: clip(session.title, 120), chainId, chainCount, root: info.root },
      chainId, targetId: info.targetId, ...(info.dupKey ? { dupKey: info.dupKey } : {}) } };
  }

  /**
   * Check the budget for single actions and plan steps just before dispatching run-starting instructions (INSTRUCTING) to the main process.
   * Charge one delegation to the caller for another chat. For self-sends check only for a pause. Any refusal prevents dispatch.
   * Destination requests inherit the sender's budget except parent-to-child requests, which use the child's budget (budget-wiring.ts startRef).
   * Defer request.schedule-action run to requests/schedules.ts, which checks the caller's budget reference for pauses and charges one delegation.
   */
  private budgetGate(session: Session, turn: Turn, claim: Claim, _entry: AppActionEntry, _args: Record<string, unknown>): { refuse?: string; refuseText?: string; refuseI18n?: WireText } {
    if (claim.targetId === undefined) return {};
    return this.host.chargeBudget(session, turn, claim.targetId === session.id ? {} : { delegations: 1 });
  }

  /** Roll back the chain increment. Set forgetDup to remove the duplicate record when non-execution is confirmed. */
  private unclaim(claim: Claim, forgetDup: boolean): void {
    if (claim.chainId !== undefined) {
      const now = this.chains.get(claim.chainId);
      if (now !== undefined && now > 0) this.chains.set(claim.chainId, now - 1);
      claim.chainId = undefined;
    }
    if (forgetDup && claim.dupKey) this.recent.delete(claim.dupKey);
  }

  /** Open one continuation card per chain and extend the limit once on acceptance. Return false on refusal, cancellation or attempt end. */
  private askExtend(session: Session, turn: Turn, signal: AbortSignal, target: Session, from: SentFrom, chainId: string, count: number, limit: number,
    args: Record<string, unknown>, language: EngineLanguage, hide?: (text: string) => string): Promise<boolean> {
    const pending = this.extending.get(chainId);
    if (pending) return pending;
    const run = (async (): Promise<boolean> => {
      const names = [...(this.paths.get(chainId) ?? (from.via === 'ai' && from.sessionTitle ? [clip(from.sessionTitle, 60)] : []))];
      const here = clip(session.title.trim() || session.id, 60);
      if (names[names.length - 1] !== here) names.push(here);
      const there = clip(target.title.trim() || target.id, 60);
      if (names[names.length - 1] !== there) names.push(there);
      const inputText = isRecord(args.input) ? args.input.text : undefined;
      const text = typeof args.text === 'string' ? args.text.trim() : typeof inputText === 'string' ? inputText.trim() : '';
      const shownIn = this.host.textLanguageOf(session);
      // Apply the plan's hide function to names and the next message, including provider key masking.
      const hidden = hide ?? ((value: string): string => this.host.redact(value));
      const card: AppActionCard = { action: 'chain.continue', title: clip(tx(shownIn, 'AI 간 지시가 한도에 도달했습니다. 계속할까요?', 'AI-to-AI instructions reached the limit. Continue?'), 500),
        chain: { count, limit, extend: APP_ACTION_CHAIN_EXTEND, path: names.slice(-CHAIN_PATH_MAX).map(hidden),
          ...(text ? { next: clip(hidden(text), CHAIN_NEXT_MAX) } : {}) } };
      const answer = await this.ask(session, turn, signal, card, tx(shownIn, `AI 간 지시 한도에 도달했습니다 · ${count}번째`, `AI-to-AI instruction limit reached · #${count}`), undefined, wire('wireWork.appAction.chainBody', { count }));
      if (answer !== 'accepted' || this.host.closed(session, turn, signal)) return false;
      // Skip extension if another path already raised the same limit.
      const now = this.limits.get(chainId) ?? APP_ACTION_CHAIN_LIMIT;
      if (now <= limit) {
        this.limits.delete(chainId);
        this.limits.set(chainId, now + APP_ACTION_CHAIN_EXTEND);
      }
      return true;
    })().catch(() => false).finally(() => { this.extending.delete(chainId); });
    this.extending.set(chainId, run);
    return run;
  }

  /** On cancellation, stop waiting for this attempt only and return false. */
  private waitOrAbort(wait: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise(resolvePromise => {
      const onAbort = (): void => resolvePromise(false);
      signal.addEventListener('abort', onAbort, { once: true });
      void wait.then(value => { signal.removeEventListener('abort', onAbort); resolvePromise(value); });
    });
  }

  /**
   * Before approval, preview a change-grade screen command once with reserved preview:true to obtain data.summary capped at 300 characters.
   * The screen handler only validates the target. Return the optional summary on success or the original failure or interruption result.
   */
  private async screenPreview(session: Session, turn: Turn, entry: AppActionEntry, args: Record<string, unknown>, signal: AbortSignal, language: EngineLanguage,
    done: (message: string) => string, note: (action: string, summary: string, ok: boolean, auto: boolean, undo?: AppActionRecord['undo'], display?: AppActionDisplay, code?: string) => void,
    effect: AppActionDisplayEffect, previewId: string, unattended: boolean): Promise<string | ToolResult | undefined> {
    const call: AppActionCall = { id: previewId, sessionId: session.id, turnId: turn.id, channel: entry.channel, kind: entry.kind,
      args: { ...args, [SCREEN_PREVIEW_ARG]: true }, sentFrom: turn.sentFrom ?? { via: 'local' }, ...(unattended ? { unattended: true as const } : {}) };
    const reply = await this.exchange(call, signal, REPLY_WAIT_MS);
    if (reply === 'aborted') return { text: tx(language, /* i18n-keep: App action result for the model only. */ '요청이 이미 끝났거나 멈춰 실행하지 않았습니다.', 'The request already ended or was stopped; nothing was run.'), isError: true };
    // The preview ID is the main process callId ledger key. Include it for later screen.call-result lookup if no reply arrives.
    const textLanguage = this.host.textLanguageOf(session);
    if (reply === 'timeout') {
      const late = wire('wireWork.appAction.previewTimeout');
      const lateText = wireLocal(late, '', textLanguage === 'ko' ? 'ko' : 'en');
      note(entry.name, done(lateText), false, false, undefined, { effect, outcome: 'failed', detail: lateText, detailI18n: late });
      return { text: JSON.stringify({ ok: false, outcome: 'unknown', code: 'timeout', message: tx(language, /* i18n-keep: App action result for the model only. */ '앱이 120초 안에 미리보기에 답하지 않았습니다. 아무것도 실행하지 않았습니다.', 'The app did not answer the preview within 120 seconds; nothing was run.'), data: { callId: previewId } }), isError: true };
    }
    if (!reply.ok) {
      const unconfirmed = entry.channel === 'screen' && reply.code === 'unconfirmed';
      // Include IDs only for unverified previews. Forward rejection data (tabs, lookupAction, nextOffset) as on the path without approval.
      const asked = unconfirmed ? { data: { ...reply.data, callId: previewId } } : reply.data ? { data: reply.data } : {};
      const failText = wireLocal(reply.messageI18n, reply.message, language === 'ko' ? 'ko' : 'en');
      const seenText = wireLocal(reply.messageI18n, reply.message, textLanguage === 'ko' ? 'ko' : 'en');
      note(entry.name, done(seenText || reply.code), false, false, undefined, {
        effect,
        outcome: unconfirmed ? 'unknown' : 'failed',
        detail: clip(seenText || reply.code, 300),
        ...(reply.message && reply.messageI18n ? { detailI18n: reply.messageI18n } : {}),
      }, reply.code);
      return { text: JSON.stringify(redactValue({ ok: false, code: reply.code, message: failText, ...asked }, text => this.host.redact(text))), isError: true };
    }
    const data = isRecord(reply.result) && isRecord(reply.result.data) ? reply.result.data : undefined;
    // Process screen truncation markers and redact before clipping the summary.
    // redactScreenText masks full and overlapping values together on the original text to avoid leaving fragments.
    return typeof data?.summary === 'string' && data.summary ? clip(redactScreenText(data.summary), DETAIL_VALUE_MAX) : undefined;
  }

  /**
   * Preview revocation once with reserved preview:true through the same origin and gate. The handler only counts devices.
   * Return card lines if devices can be revoked, otherwise a direct result without a card for disabled access, no devices or lookup failure.
   */
  private async revokeAllPreview(session: Session, turn: Turn, entry: AppActionEntry, args: Record<string, unknown>, sentFrom: SentFrom, signal: AbortSignal, language: EngineLanguage,
    done: (message: string) => string, note: (action: string, summary: string, ok: boolean, auto: boolean, undo?: AppActionRecord['undo'], display?: AppActionDisplay, code?: string) => void,
    expected?: { devices: number },
  ): Promise<{ lines: CardParts; counts: { devices: number } } | { result: ToolResult }> {
    const shownIn = language === 'ko' ? 'ko' : 'en';
    const call: AppActionCall = { id: randomUUID(), sessionId: session.id, turnId: turn.id, channel: entry.channel, kind: entry.kind,
      args: { ...args, [SCREEN_PREVIEW_ARG]: true }, sentFrom };
    const reply = await this.exchange(call, signal, REPLY_WAIT_MS);
    if (reply === 'aborted') return { result: { text: tx(language, /* i18n-keep: App action result for the model only. */ '요청이 이미 끝났거나 멈춰 실행하지 않았습니다.', 'The request already ended or was stopped; nothing was run.'), isError: true } };
    const textLanguage = this.host.textLanguageOf(session);
    const failed = (code: string, message: string, i18n?: WireText): { result: ToolResult } => {
      const said = humanText(message, i18n, language, textLanguage) || code;
      note(entry.name, done(said), false, false, undefined, { effect: 'change', outcome: 'failed', detail: clip(said, 300), ...(i18n ? { detailI18n: i18n } : {}) }, code);
      return { result: { text: JSON.stringify(redactValue({ ok: false, code, message }, text => this.host.redact(text))), isError: true } };
    };
    const unread = wire('wireWork.appAction.revokeAllUnread');
    if (reply === 'timeout') return failed('timeout', wireLocal(unread, '', shownIn), unread);
    if (!reply.ok) return failed(reply.code, wireLocal(reply.messageI18n, reply.message, shownIn), reply.message ? reply.messageI18n : undefined);
    const found = isRecord(reply.result) ? reply.result : {};
    const nothing = (outcome: 'done' | 'blocked', result: Record<string, unknown>, i18n: WireText): { result: ToolResult } => {
      const message = wireLocal(i18n, '', shownIn);
      const said = humanText(message, i18n, language, textLanguage);
      note(entry.name, done(said), outcome === 'done', false, undefined, { effect: 'change', outcome, detail: clip(said, 300), detailI18n: i18n });
      return { result: { text: JSON.stringify({ ok: true, outcome, result: { ...result, message } }) } };
    };
    // Distinguish disabled remote access (off) from unknown counts during startup, blocking or failure.
    if (found.code === 'unavailable') return nothing('blocked', { code: 'unavailable', door: found.door },
      wire(found.door === 'off' ? 'wireWork.appAction.revokeAllDoorOff' : found.door === 'starting' ? 'wireWork.appAction.revokeAllStarting' : 'wireWork.appAction.revokeAllDoorUnready'));
    const { devices } = found;
    if (typeof devices !== 'number') return failed('failed', wireLocal(unread, '', shownIn), unread);
    if (expected && (devices !== expected.devices)) {
      const changed = wire('wireWork.appAction.revokeAllChanged');
      return failed('changed', wireLocal(changed, '', shownIn), changed);
    }
    if (!devices) return nothing('done', { revoked: 0 }, wire('wireWork.appAction.revokeAllNothing'));
    return { lines: [wire('wireWork.appActionCard.revokeAllCounts', { devices })], counts: { devices } };
  }

  /**
   * Check enablement and request status, validate the name and arguments, fill defaults, then check closure and AI permission changes.
   * Validate destination, chain and duplicates before approval. Recheck after waiting, dispatch to the main process, then classify and record.
   * On rejection skip execution, return a brief reason and log activity with ok:false. runPlan prechecks each step in the same order.
   */
  async run(session: Session, turn: Turn, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const language = this.host.engineLanguageOf(session);
    const textLanguage = this.host.textLanguageOf(session);
    const { note, refuse, ended, off } = this.reporters(session, turn, language);

    // Skip execution if disabled or the request has ended.
    const rawName = typeof input.name === 'string' ? input.name : '';
    const planned = input.plan !== undefined;
    if (!this.host.enabled()) return off(rawName || (planned ? 'plan' : 'run_app_action'));
    if (this.host.closed(session, turn, signal)) return ended();
    // Reject server builds without a main process channel before approval so even calls with known origins cannot fail only after a card.
    if (!this.send) {
      const message = tx(language, '이 실행 환경에서는 앱 동작을 쓸 수 없습니다', 'App actions are not available in this environment.');
      return refuse('unavailable', message, rawName || (planned ? 'plan' : 'run_app_action'), {}, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.unavailable') });
    }

    // Validate name and argument shape.
    const catalog = await loadAppActionCatalog();
    if (!this.host.enabled()) return off(rawName || (planned ? 'plan' : 'run_app_action'));
    if (this.host.closed(session, turn, signal)) return ended();
    if (planned) return await this.runPlan(session, turn, input, signal, language, catalog);
    const bad = (message: string, i18n: WireText): ToolResult => refuse('invalid', message, rawName || 'run_app_action', {}, { outcome: 'failed', detail: message, detailI18n: i18n });
    if (Array.isArray(input.name) || Array.isArray(input.actions) || Array.isArray(input.steps)) {
      return bad(tx(language, '여러 단계는 plan {title, steps:[{action, args}]} 로 보내세요. name 에는 동작 이름 하나만 씁니다.', 'Send several steps as plan {title, steps:[{action, args}]}. name takes a single action name.'), wire('wireWork.appAction.usePlan'));
    }
    const entry = typeof input.name === 'string' ? getAppAction(catalog, input.name) : undefined;
    if (!entry && SHELL_NAMES.has(rawName)) return bad(shellActionNotice(language), wire('wireWork.appAction.shellAction'));
    if (!entry) {
      const near = nearActionNames(catalog, rawName).join(', ');
      if (near) return bad(tx(language, /* i18n-keep: App action result for the model only. */ `알 수 없는 동작 이름입니다: ${clip(rawName, 80)}. 비슷한 이름: ${near}. 이름이 확실하지 않으면 find_app_action 으로 찾으세요.`, `Unknown action name: ${clip(rawName, 80)}. Similar names: ${near}. If unsure, look it up with find_app_action.`), wire('wireWork.appAction.unknownActionNear', { name: clip(rawName, 80), near }));
      return bad(tx(language, `알 수 없는 동작 이름입니다: ${clip(rawName, 80)}. find_app_action 으로 이름을 찾으세요.`, `Unknown action name: ${clip(rawName, 80)}. Use find_app_action to look it up.`), wire('wireWork.appAction.unknownActionFind', { name: clip(rawName, 80) }));
    }
    const rawArgs = input.args === undefined ? {} : input.args;
    if (!isRecord(rawArgs)) return bad(tx(language, 'args 는 객체여야 합니다. 동작은 하나씩 실행하세요.', 'args must be an object. Run one action at a time.'), wire('wireWork.appAction.argsObjectSingle'));

    // Fill arguments and check closure, origin, mode and permission changes.
    const admitted = this.admit(session, turn, entry, rawArgs, input.sessionId, language);
    if ('refuse' in admitted) return refuse(admitted.refuse.code, admitted.refuse.message, entry.name, admitted.refuse.extra, admitted.refuse.display);
    const { args, generated, judged, view } = admitted;
    // Strip model-supplied preview flags. Only the app can request a lookup in place of execution.
    if (entry.name === REVOKE_ALL) delete args[SCREEN_PREVIEW_ARG];
    const title = clip(withoutDocRefs(describeAppAction(entry.name, textLanguage) ?? appActionSummary(entry, textLanguage)), 80);
    const done =(message: string): string => `${title} · ${message}`;
    // Distinguish reads, screen view commands and other changes in activity.
    const effect: AppActionDisplayEffect = judged.effect === 'read' ? 'read' : view ? 'view' : 'change';
    // While a plan waits or runs, block other changes for this request but allow reads.
    if (judged.effect !== 'read' && this.planBusy(turn.id)) {
      const message = tx(language, '이 요청의 계획이 대기·실행 중이라 다른 바꾸기를 실행하지 않았습니다. 계획이 끝난 뒤 다시 요청하세요.',
        'A plan of this request is waiting or running, so no other change was run. Try again after it ends.');
      return refuse('plan-running', message, entry.name, {}, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.planRunningOther') });
    }
    // Before creating a chat, validate title, tag and text and check tag existence in app-action-create-session.ts.
    const precheck = hasCreateExtras(entry.name, args) ? await createSessionPrecheck(args, language, () => this.readTags(session, turn, signal)) : undefined;
    if (precheck && !precheck.ok) return refuse('invalid', precheck.message, entry.name, {}, { outcome: 'failed', detail: clip(precheck.message, 300), detailI18n: precheck.i18n });
    // Validate chat creation input before the approval card.
    const shape = createSessionShapeProblem(entry.name, args, language, text => this.host.redact(text));
    if (shape) return refuse('invalid', shape.message, entry.name, { field: shape.path, expected: shape.expected }, { outcome: 'failed', detail: clip(shape.message, 300), detailI18n: shape.i18n });
    if (this.host.closed(session, turn, signal)) return ended();

    // Check destination, chain and duplicates for instructions to any chat including this one. Only reads reach here with unknown origin.
    const targets: string[] = [];
    // Approval settings are global. Omit any model-supplied session ID from the card target.
    if (typeof args.sessionId === 'string' && args.sessionId !== session.id && entry.name !== 'request.set-new-chat-approval') targets.push(args.sessionId);
    if (Array.isArray(args.sessionIds)) for (const id of args.sessionIds) if (typeof id === 'string' && id !== session.id && targets.length < 10) targets.push(id);
    const claimed = await this.claim(session, turn, entry, args, language, signal);
    if ('refuse' in claimed) return refuse(claimed.refuse.code, claimed.refuse.message, entry.name, claimed.refuse.extra, claimed.refuse.display);
    const claim = claimed.claim;
    if (this.host.closed(session, turn, signal)) { this.unclaim(claim, false); return ended(); }

    // Apply the same card requirements as for plan steps.
    const mode: ApprovalMode = turn.execution?.approval ?? 'ask';
    // Remote sends remain changes and skip local cards outside 'ask' chats. The destination computer handles approvals and questions.
    const remoteSend = remoteComputerOf(entry.name, args) !== undefined;
    const auto = !this.needsApprovalCard({ entry, args, effect: judged.effect }, mode, autoApproves(session, mode, this.host.consented()));
    // Pin values read at card creation (or now without a card) over any matching model arguments at execution.
    let pin: Record<string, unknown> | undefined;
    // After approval pass the preview call ID in a reserved field to route the command only to the previewed window.
    // Separate IDs per call keep overlapping previews of the same command within a turn from overwriting each other's window.
    let previewedScreen: string | undefined;
    // Revoke all devices only if the count matches the approved card.
    let approvedRevoke: { devices: number } | undefined;
    // Keep the preview's screenless classification after approval so user input during the wait cannot change the selected window.
    let previewUnattended = false;
    // Save the original value fragments as JSON to detect changes after approval independently of UI language.
    let shownFrom: string | undefined;
    // Keep saved values from schedule prechecks to populate omitted fields on edit cards.
    let scheduleBefore: (Omit<ScheduleListResult['schedules'][number], 'script' | 'local'> & { script?: unknown; local?: unknown }) | undefined;
    // Build the same card before asking and after a parent directory refusal if no previous card was shown.
    const buildCard = (preview?: string): { card: AppActionCard; pin?: Record<string, unknown> } => {
      const card: AppActionCard = { action: entry.name, title: clip(appActionCardTitle(entry.name, textLanguage), 500) };
      const hideInput = inputRedactor([{ name: entry.name, args }]);
      const redact = (text: string) => this.host.redact(hideInput ? hideInput(text) : text);
      const cardArgs = visibleArgs(entry.name, args, hideInput);
      const names = [...new Set([...targets.map(id => clip(redact(this.host.session(id)?.title.trim() || id), 200)), ...this.host.names(entry.name, cardArgs).map(item => clip(redact(item), 200))])].slice(0, 10);
      if (names.length) card.targets = names;
      const change = this.host.change(entry.name, cardArgs);
      if (change) {
        // Render fallback text for older clients and phones in the current language. Include fragments for relocalization if both fit. Leave changed values visible.
        card.change = { from: clip(change.fromText, 2000), to: clip(change.toText, 2000) };
        if (change.fromText.length <= 2000 && change.toText.length <= 2000) { card.change.fromI18n = change.from; card.change.toI18n = change.to; }
        shownFrom = JSON.stringify(change.from);
      }
      // Show actual execution arguments, masking secret fields and omitting the app-generated request ID.
      // Prefer decision details from the comparison over a generic argument summary.
      // For chat creation keep location, engine, worktree and parent in the summary. Append name, tag and first message separately without duplication.
      const createLines = !change?.details && entry.name === CREATE_SESSION ? createSessionCardLines(args) : undefined;
      const argsSummary = (skip: ReadonlySet<string>): CardParts | undefined => describeArgs(cardArgs, session.id, id => this.host.session(id)?.title, skip);
      const createSummary = createLines ? argsSummary(new Set([...generated, 'title', 'tag', 'text'])) : undefined;
      // Flatten the creation summary and the three extra rows into one fragment list.
      const detailParts = change?.details ? undefined : createLines ? (createSummary ? [...createLines, '\n', ...createSummary] : createLines) : CARD_DETAILS[entry.name]?.(scheduleBefore ? { ...cardArgs, schedule: fillEditOmitted(cardArgs.schedule, scheduleBefore) } : cardArgs, id => this.host.session(id)?.title, session);
      const described = change?.details || detailParts ? undefined : argsSummary(generated);
      // Start with screen previews and comparison text already rendered, then append action-specific fragments or generic arguments separated by newline fragments.
      const shownParts: CardParts = [];
      for (const line of [change?.details, preview]) if (line) shownParts.push(...(shownParts.length ? ['\n', line] : [line]));
      const bodyParts: CardParts = detailParts ?? described ?? [];
      if (bodyParts.length) shownParts.push(...(shownParts.length ? ['\n', ...bodyParts] : bodyParts));
      if (shownParts.length) {
        const redactedText = redact(drawCardParts(shownParts, textLanguage));
        card.details = COMMAND_ACTIONS.has(entry.name) ? redactedText : clip(redactedText, DETAIL_MAX);
        // Include fragments only for custom or generic argument rows. Fall back to details if text exceeds the cap or per-fragment redaction differs from whole-text redaction.
        if ((detailParts || described) && redactedText.length <= DETAIL_MAX) {
          const safeParts = redactCardParts(shownParts, redact);
          if (drawCardParts(safeParts, textLanguage) === redactedText) card.detailsI18n = safeParts;
        }
      }
      // To undo settings, change them back. Repeat the action for chat names, favorites, folders, projects and read status.
      const tidy = entry.channel === 'request' && ['rename-session', 'set-session-pinned', 'set-file-favorite', 'move-session-folder', 'reorder-session-folders', 'set-session-project', 'mark-seen'].includes(entry.kind);
      // Omit reversal advice for full access because it clears per-chat overrides.
      const undo = entry.kind.startsWith('set-') && entry.channel === 'request' && !(entry.kind === 'set-new-chat-approval' && args.approval === 'full') ? tx(textLanguage, '같은 설정을 다시 바꾸면 됩니다.', 'Change the same setting back.')
        : tidy ? tx(textLanguage,'같은 동작으로 다시 바꾸면 됩니다.', 'Run the same action again to change it back.') : undefined;
      if (undo) {
        card.undo = clip(undo, 1000);
        card.undoI18n = wire(tidy ? 'wireWork.appActionCard.undoSame' : 'wireWork.appActionCard.undoSetting');
      }
      if (isIrreversible(entry)) card.irreversible = true;
      if (sawExternal(turn)) card.external = true;
      return { card, pin: change?.pin };
    };
    if (auto) pin = judged.effect === 'read' ? undefined : this.host.change(entry.name, args)?.pin;
    else {
      // Preview change-grade screen commands once for a target summary. Return preview failures directly without showing a card.
      let preview: string | undefined;
      if (entry.channel === 'screen' && screenGrade(entry) === 'change') {
        const previewId = randomUUID();
        previewUnattended = unattendedScreen(turn);
        const previewed = await this.screenPreview(session, turn, entry, args, signal, language, done, note, effect, previewId, previewUnattended);
        if (typeof previewed !== 'string' && previewed !== undefined) { this.unclaim(claim, true); return previewed; }
        preview = previewed;
        previewedScreen = previewId;
      }
      // Check shared schedule save validation before displaying a card to avoid asking for approval of invalid inputs.
      let invalid: WireText | undefined;
      if (entry.name === 'request.schedule-save') {
        let existing: (Omit<ScheduleListResult['schedules'][number], 'script' | 'local'> & { script?: unknown; local?: unknown }) | undefined;
        if (typeof args.id === 'string') {
          // Read only this schedule to avoid the 1 MiB list limit. Fetch script and local task details (command, URL and wake trigger) separately to match execution defaults.
          const read = async (kind: 'schedule-list' | 'schedule-precheck-get', callArgs: Record<string, unknown>) => {
            const reply = await this.exchange({ id: randomUUID(), sessionId: session.id, turnId: turn.id, channel: 'request',
              kind, args: callArgs, sentFrom: claim.sentFrom ?? { via: 'local' } }, signal, REPLY_WAIT_MS);
            return reply !== 'aborted' && reply !== 'timeout' && reply.ok && isRecord(reply.result) ? reply.result : undefined;
          };
          const listed = await read('schedule-list', { id: args.id });
          if (this.host.closed(session, turn, signal)) { this.unclaim(claim, false); return ended(); }
          if (listed && Array.isArray(listed.schedules)) {
            existing = (listed as unknown as ScheduleListResult).schedules.find(item => item.id === args.id);
            if (!existing) invalid = wire('wireGithub.schedule.notFound');
          }
          if (existing && (existing.script || existing.local)) {
            const detail = await read('schedule-precheck-get', { id: args.id });
            if (this.host.closed(session, turn, signal)) { this.unclaim(claim, false); return ended(); }
            // If details are unavailable, leave validation to execution since omitted values cannot be filled.
            existing = detail ? { ...existing, script: detail.script, local: detail.local } : undefined;
          }
        }
        scheduleBefore = existing;
        if (args.id === undefined || existing) invalid ??= scheduleSaveProblem(args, existing);
      }
      if (invalid) { this.unclaim(claim, true); const said = wireLocal(invalid, '', language === 'ko' ? 'ko' : 'en'); return refuse('invalid', said, entry.name, {}, { effect, outcome: 'failed', detail: said, detailI18n: invalid }); }
      // Even user requests require request.set-approval-consent before full chat access. Return the refusal before displaying a card.
      if (this.host.change(entry.name, args)?.denied === 'no-consent') {
        this.unclaim(claim, true);
        const said = wireLocal(wire('wireWork.sessionApproval.noConsent'), '', language === 'ko' ? 'ko' : 'en');
        return refuse('invalid', said, entry.name, {}, { effect, outcome: 'failed', detail: said, detailI18n: wire('wireWork.sessionApproval.noConsent') });
      }
      let revoke: { lines: CardParts; counts: { devices: number } } | undefined;
      if (entry.name === REVOKE_ALL) {
        const checked = await this.revokeAllPreview(session, turn, entry, args, claim.sentFrom ?? { via: 'local' }, signal, language, done, note);
        if ('result' in checked) { this.unclaim(claim, true); return checked.result; }
        if (this.host.closed(session, turn, signal)) { this.unclaim(claim, false); return ended(); }
        revoke = checked;
        approvedRevoke = checked.counts;
      }
      const built = buildCard(preview);
      // Use the queried device count, ignoring model input. app-action-approval.ts keeps this description expanded.
      if (revoke) { built.card.details = drawCardParts(revoke.lines, textLanguage); built.card.detailsI18n = revoke.lines; }
      // If the latest scan cannot supply any memory entries for this row, reject before displaying a card that would fail after approval.
      if (entry.name === 'request.migrate-memory-apply' && Array.isArray(built.pin?.items) && built.pin.items.length === 0) {
        this.unclaim(claim, true);
        const said = tx(language, /* i18n-keep: Model reply paired with detailI18n. */ '올릴 기억을 찾지 못했습니다. 그 줄을 다시 훑은 뒤 올리십시오.', 'No memories to add were found. Scan that row again, then add them.');
        return refuse('invalid', said, entry.name, {}, { effect, outcome: 'failed', detail: said, detailI18n: wire('wireWork.appAction.memoryApplyNothing') });
      }
      const card = built.card;
      pin = built.pin;
      const answer = await this.ask(session, turn, signal, card, this.approvalBody(textLanguage, card.title), undefined, this.approvalBodyI18n(entry.name, card.title));
      // After waiting, recheck the same request and setting. Skip execution on refusal or expiry.
      if (answer === 'declined') {
        this.unclaim(claim, false);
        const message = SAID.declined(language);
        return refuse('declined', message, entry.name, {}, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.declined') });
      }
      if (answer !== 'accepted' || this.host.closed(session, turn, signal)) { this.unclaim(claim, false); return ended(); }
      if (!this.host.enabled()) { this.unclaim(claim, false); return off(entry.name); }
      // Reread current values as when building the card. Stop if any displayed value changed.
      if (card.change) {
        // Compare raw fragments so switching the UI language during approval leaves equal values unchanged.
        const now = this.host.change(entry.name, args);
        if (!now || JSON.stringify(now.from) !== shownFrom) {
          this.unclaim(claim, false);
          const message = tx(language, '카드를 연 뒤 값이 바뀌어 실행하지 않았습니다. 다시 요청하세요', 'The value changed after the card was opened, so nothing was run. Request again.');
          return refuse('changed', message, entry.name, {}, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.changedAfterCard') });
        }
      }
      // Recount devices just before revoking all and stop on a mismatch with the card.
      if (revoke) {
        const again = await this.revokeAllPreview(session, turn, entry, args, claim.sentFrom ?? { via: 'local' }, signal, language, done, note, revoke.counts);
        if ('result' in again) { this.unclaim(claim, false); return again.result; }
        if (this.host.closed(session, turn, signal)) { this.unclaim(claim, false); return ended(); }
        if (!this.host.enabled()) { this.unclaim(claim, false); return off(entry.name); }
      }
    }
    if (claim.dupKey && this.duplicate(claim.dupKey, true)) {
      this.unclaim(claim, false);
      const message = tx(language, '같은 대화에 같은 글을 30초 안에 다시 보낼 수 없습니다.', 'The same text cannot be sent to the same conversation again within 30 seconds.');
      return refuse('duplicate', message, entry.name, {}, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.duplicateSend') });
    }
    const overBudget = this.budgetGate(session, turn, claim, entry, args);
    if (overBudget.refuse) {
      this.unclaim(claim, true);
      return refuse('budget', overBudget.refuse, entry.name, {}, overBudget.refuseI18n ? { outcome: 'failed', detail: overBudget.refuse, detailI18n: overBudget.refuseI18n } : undefined, overBudget.refuseText);
    }

    // Dispatch to the main process and await a matching ID. Missing channels were rejected earlier.
    // Only reads from unknown origins in old records reach this point. Run them locally since they cannot increase permissions.
    const call: AppActionCall = { id: randomUUID(), sessionId: session.id, turnId: turn.id, channel: entry.channel, kind: entry.kind, args: { ...stripCreateExtras(entry.name, pin ? { ...args, ...pin } : args), ...(previewedScreen ? { [SCREEN_PREVIEW_ARG]: previewedScreen } : {}), ...(approvedRevoke ? { approved: approvedRevoke } : {}) }, sentFrom: claim.sentFrom ?? { via: 'local' },
      ...(entry.channel === 'screen' && (previewedScreen ? previewUnattended : unattendedScreen(turn)) ? { unattended: true as const } : {}) };
    const summaryId = typeof args.sessionId === 'string' && args.sessionId ? args.sessionId : session.id;
    const stopWasRunning = entry.name === 'request.stop' && hadRunningTurn(this.host.session(summaryId));
    const reply = explainReply(entry.name, args, await this.executeAction(call, signal, REPLY_WAIT_MS, entry, judged.effect, view, turn));

    // Classify and record activity, then return compact JSON. For single actions add outcome while preserving ok.
    if (reply === 'aborted') return ended();
    if (reply === 'timeout') {
      const late = tx(textLanguage, '앱이 제때 답하지 않아 결과를 확인하지 못했습니다', 'The app did not answer in time');
      note(entry.name, done(late), false, auto, undefined, { effect, outcome: 'unknown', detail: clip(late, 300) });
      // Include call.id for non-read screen commands so screen.call-result can query the main process ledger later.
      const asked = entry.channel === 'screen' && effect !== 'read' ? { data: { callId: call.id } } : {};
      return { text: JSON.stringify({ ok: false, outcome: 'unknown', code: 'timeout', message: tx(language, '앱이 120초 안에 답하지 않아 결과를 확인하지 못했습니다. 실행됐는지 알 수 없습니다.', 'The app did not answer within 120 seconds; whether it ran is unknown.'), ...asked }), isError: true };
    }
    if (!reply.ok) {
      // Mark unverified screen commands, remote sends and changes that may still finish as unknown after dispatch to prevent retries.
      const unconfirmed = reply.code === 'unconfirmed';
      // The main process confirmed no execution. Restore the chain count and remove the duplicate record to allow retries.
      // Keep both records for unknown outcomes because execution may have occurred.
      if (!unconfirmed) this.unclaim(claim, true);
      const failText = wireLocal(reply.messageI18n, reply.message, language === 'ko' ? 'ko' : 'en');
      const seenText = wireLocal(reply.messageI18n, reply.message, textLanguage === 'ko' ? 'ko' : 'en');
      note(entry.name, done(seenText || reply.code), false, auto, undefined, {
        effect,
        outcome: unconfirmed ? 'unknown' : 'failed',
        detail: clip(seenText || reply.code, 300),
        ...(reply.message && reply.messageI18n ? { detailI18n: reply.messageI18n } : {}),
      }, reply.code);
      return { text: JSON.stringify(redactValue({ ok: false, ...(unconfirmed ? { outcome: 'unknown' } : {}), code: reply.code, message: failText, ...(unconfirmed ? { hint: entry.channel === 'screen' || remoteSend ? tx(language, /* i18n-keep: App action result for the model only. */ '다시 보내지 마세요. data.callId 가 있으면 screen.call-result 로 확인하세요.', 'Do not send again. If data.callId is present, check with screen.call-result.')
        : tx(language, /* i18n-keep: App action result for the model only. */ '이미 끝났을 수 있습니다. 다시 부르지 말고 먼저 상태를 확인하세요.', 'It may already have finished. Do not call it again; check the state first.') } : {}), ...(reply.data ? { data: reply.data } : {}) }, text => this.host.redact(text))), isError: true };
    }
    // Forward screen data verbatim. Enforce the main process limit again, omitting data and returning failure above 3,000 bytes.
    if (entry.channel === 'screen' && isRecord(reply.result) && reply.result.data !== undefined
      && Buffer.byteLength(JSON.stringify(reply.result.data) ?? '', 'utf8') > SCREEN_COMMAND_DATA_MAX_BYTES) {
      const message = tx(language, /* i18n-keep: App action result for the model only. */ '화면 결과가 너무 커서 싣지 못했습니다.', 'The screen result was too large to include.');
      const said = humanText(message, wire('wireWork.appAction.screenResultTooBig'), language, textLanguage);
      note(entry.name, done(said), false, auto, undefined, { effect, outcome: 'failed', detail: clip(said, 300), detailI18n: wire('wireWork.appAction.screenResultTooBig') });
      return { text: JSON.stringify({ ok: false, outcome: 'failed', code: 'failed', message }), isError: true };
    }
    // Forward remote send results verbatim without summarizing from a local conversation.
    const summaryTarget = !remoteSend && (entry.name === 'request.send' || entry.name === 'request.stop') ? this.host.session(summaryId) : undefined;
    const summarized = sendStopSummary(summaryTarget, entry.name, args, session.id, reply.result, language, stopWasRunning);
    let replyResult = drawResultNotes(summarized.result, language);
    let outcome = judgeAppActionOutcome(entry.name, replyResult);
    let okRecord = outcome === 'done' || outcome === 'accepted';
    // After creation apply name, tag and first message in order. Keep the chat on failure and report partial or unknown with the failed and unattempted steps.
    const createdId = isRecord(replyResult) && typeof replyResult.sessionId === 'string' ? replyResult.sessionId : undefined;
    let followFailure: CreateFollowFailure | undefined;
    const madeId = entry.name === CREATE_SESSION && okRecord ? createdId : undefined;
    if (precheck && okRecord && createdId) {
      const followed = await createSessionFollow(createdId, args, precheck.ok ? precheck.tagId : undefined, language, (name, stepArgs) => this.followStep(session, turn, catalog, name, stepArgs, signal, language));
      replyResult = { ...(replyResult as Record<string, unknown>), ...followed.result };
      followFailure = followed.failure;
      if (followFailure) { outcome = followFailure.unknown ? 'unknown' : 'partial'; okRecord = false; }
    }
    // Read placement and workspace after sending the first message because sending may determine the chat directory.
    if (madeId) replyResult = { ...(replyResult as Record<string, unknown>), ...createSessionPlace(this.host.session(madeId)) };
    // Check warnings against the actual account selected at creation since automatic selection may switch accounts.
    const made = okRecord && createdId ? this.host.session(createdId) : undefined;
    const madeArgs = made ? { ...args, engine: made.engine, account: made.account } : args;
    const limitWarning = okRecord && createdId ? createSessionLimitWarning(entry.name, madeArgs, language, (engine, account) => this.host.accountUse(engine, account)) : undefined;
    if (limitWarning) replyResult = { ...(replyResult as Record<string, unknown>), warning: limitWarning };
    const saved = okRecord && isRecord(reply.result) ? savedMemory(entry.name, reply.result) : undefined;
    const undo: AppActionRecord['undo'] = saved ? { kind: 'memory', id: saved.id, rev: saved.rev, scope: saved.scope }
      : entry.channel === 'screen' && isRecord(reply.result) && typeof reply.result.undo === 'string' && reply.result.undo ? { kind: 'layout', id: clip(reply.result.undo, 200) } : undefined;
    // Use original results for classification and rollback. Redact a copy before clipping for the model.
    // Mask secret fragments beside screen truncation markers and remove the markers.
    // redactScreenText handles full and overlapping values together on the original text to prevent leaks.
    const redact = (text: string): string => (entry.channel === 'screen' ? redactScreenText(text) : this.host.redact(text));
    const takesOffset = Object.prototype.hasOwnProperty.call(entry.params.properties, 'offset');
    const page = takesOffset && entry.channel !== 'screen' && !LONG_VALUE_ACTIONS.has(entry.name)
      && !LONG_FIELD_ACTIONS.has(entry.name) && entry.name !== 'request.migrate-rules-preview'
      ? fixedPage(replyResult, outcome, redact) : undefined;
    let shown = page?.shown ?? redactValue({ ok: true, outcome, result: replyResult ?? null }, redact) as { result: unknown };
    const attachGuide = entry.name === 'request.worktree-merge-view' && okRecord && args.action === 'merge';
    // Return this text unchanged within the limit, matching limited. Shrink oversized pages only if offset is supported to avoid repeating the same prefix.
    let fitText = page?.text;
    const resultBytes = entry.name === 'history.read-delegation' ? DELEGATION_RESULT_BYTES : RESULT_BYTES;
    if (!attachGuide && !page) {
      let text = (LONG_VALUE_ACTIONS.has(entry.name) ? longValueText(shown, args.offset) : undefined) ?? JSON.stringify(shown);
      if (entry.name === 'request.migrate-rules-preview' && (args.offset !== undefined || Buffer.byteLength(text, 'utf8') > RESULT_BYTES)) {
        text = longValueText({ ...shown, result: { longValue: shown.result } }, args.offset) ?? text;
      }
      // For oversized results or explicit offsets, slice long fields as text and provide nextOffset.
      const longField = LONG_FIELD_ACTIONS.get(entry.name);
      if (longField && (args.offset !== undefined || Buffer.byteLength(text, 'utf8') > RESULT_BYTES)) text = longValueText(shown, args.offset, longField) ?? text;
      if (Buffer.byteLength(text, 'utf8') <= resultBytes) fitText = text;
      else if (takesOffset) shown = shrinkPage(replyResult, entry.channel === 'screen', args, outcome, redact) ?? shown;
    }
    // If a follow-up stops, render activity with a UI wire key, preferring the main process key over model text.
    // Render other activity languages from the original. Reuse redacted fixed lists since they have no translatable guidance fields.
    const seen = page || textLanguage === language ? shown.result
      : redactValue(drawResultNotes(sendStopSummary(summaryTarget, entry.name, args, session.id, reply.result, textLanguage, stopWasRunning).result, textLanguage), redact);
    // A saved memory shows its own text in the saved line, so no translated detail is attached.
    const detail = saved ? clip(this.host.redact(saved.text), 300) : followFailure ? clip(wireLocal(followFailure.i18n, '', textLanguage === 'ko' ? 'ko' : 'en'), 300) || outcomeDetail(seen, textLanguage) : outcomeDetail(seen, textLanguage);
    const detailI18n = saved ? undefined : followFailure ? followFailure.i18n : detail ? summarized.i18n ?? outcomeDetailI18n(shown.result) : undefined;
    note(entry.name, done(followFailure && detail ? `${outcomeLabel(outcome, textLanguage)} · ${detail}` : outcomeLine(outcome, seen, textLanguage)), okRecord, auto, undo, { effect, outcome, ...(detail ? { detail } : {}), ...(detailI18n ? { detailI18n } : {}) });
    // For reads without offset support, suggest narrower arguments when clipped because the remainder is inaccessible. limited adds extra only on truncation.
    // Restrict retry guidance to reads to avoid repeating changes.
    const hint = takesOffset || effect !== 'read' ? {} : { hint: tx(language, /* i18n-keep: App action result for the model only. */ '결과가 잘렸습니다. 인자를 좁혀(대상 수를 줄여) 다시 부르세요.', 'The result was cut off. Call again with narrower arguments (fewer targets).') };
    return { text: fitText ?? limitedWithMergeNextStep(shown, resultBytes, { outcome, ...hint }, language, attachGuide, redact) };
  }

  // Plans

  /**
   * Precheck every run_app_action plan step before any change. Reject the entire plan on any blocker. Approval mode determines whether to show one card or none.
   * Execute in order until a non-done outcome. For repeated fingerprints of request, attempt and normalized steps, return the existing status or result without replay.
   */
  private async runPlan(session: Session, turn: Turn, input: Record<string, unknown>, signal: AbortSignal, language: EngineLanguage, catalog: readonly AppActionEntry[]): Promise<ToolResult> {
    const { refuse } = this.reporters(session, turn, language);
    const bad = (message: string, i18n: WireText, extra: Record<string, unknown> = {}): ToolResult => refuse('invalid', message, 'plan', extra, { outcome: 'failed', detail: message, detailI18n: i18n });
    const plan = input.plan;
    if (!isRecord(plan) || !Array.isArray(plan.steps) || plan.steps.length === 0) {
      return bad(tx(language, 'plan 은 {title, steps:[{action, args}]} 꼴이어야 하고 단계가 하나 이상 있어야 합니다.', 'plan must look like {title, steps:[{action, args}]} with at least one step.'), wire('wireWork.appAction.planShape'),
        { path: 'plan.steps', expected: '[{action, args}]', completedSteps: [] });
    }
    if (input.name !== undefined || input.args !== undefined) {
      return bad(tx(language, 'plan 은 name·args 와 함께 쓸 수 없습니다.', 'plan cannot be combined with name or args.'), wire('wireWork.appAction.planExclusive'));
    }
    if (input.sessionId !== undefined) {
      { const i18n = wire('wireWork.appAction.planSessionId'); return bad(wireLocal(i18n, '', language === 'ko' ? 'ko' : 'en'), i18n); }
    }
    if (plan.steps.length > APP_ACTION_PLAN_MAX_STEPS) {
      return bad(tx(language, `계획은 ${APP_ACTION_PLAN_MAX_STEPS}단계까지입니다. 나눠서 보내세요.`, `A plan has at most ${APP_ACTION_PLAN_MAX_STEPS} steps. Split it.`), wire('wireWork.appAction.planStepsMax', { max: APP_ACTION_PLAN_MAX_STEPS }));
    }
    if (Buffer.byteLength(JSON.stringify(plan), 'utf8') > APP_ACTION_PLAN_MAX_BYTES) {
      return bad(tx(language, `계획 내용이 ${APP_ACTION_PLAN_MAX_BYTES / 1024}KB 를 넘었습니다. 나눠서 보내세요.`, `The plan is over ${APP_ACTION_PLAN_MAX_BYTES / 1024}KB. Split it.`), wire('wireWork.appAction.planBytesMax', { max: APP_ACTION_PLAN_MAX_BYTES / 1024 }));
    }
    const textLanguage = this.host.textLanguageOf(session);
    const hide = inputRedactor(plan.steps);
    const redactPlan = (text: string) => this.host.redact(hide ? hide(text) : text);
    const givenTitle = typeof plan.title === 'string' && plan.title.trim() ? redactPlan(plan.title).trim() : undefined;
    const planTitle = clip((givenTitle ?? planDefaultTitle(textLanguage)).replace(/\s+/g, ' '), 120);

    // Check each step's name, arguments, closure, origin, mode and permission changes. Report the first blocked step and reject the entire plan.
    const steps: PlanStep[] = [];
    for (const [index, raw] of plan.steps.entries()) {
      const n = index + 1;
      const actionName = !isRecord(raw) ? '' : typeof raw.action === 'string' ? raw.action : typeof raw.name === 'string' ? raw.name : '';
      const stepPath = `plan.steps[${index}]`;
      // Precheck failures have empty completedSteps. Index path from zero and step from one.
      const stop = (code: string, message: string, extra: Record<string, unknown> = {}, inner?: WireText): ToolResult => {
        const said = tx(language, `${n}번째 단계: `, `Step ${n}: `) + redactPlan(message);
        // Use a variable to preserve reasonEn for English without triggering excess property checks on a fresh literal.
        const reasons = inner ? { n, reason: redactPlan(wireLocal(inner, '', 'ko')), reasonEn: redactPlan(wireLocal(inner, '', 'en')) } : undefined;
        return refuse(code, said, 'plan', { step: n, ...(actionName ? { action: clip(redactPlan(actionName), 80) } : {}), path: stepPath, completedSteps: [], ...redactValue(extra, redactPlan) as Record<string, unknown> }, reasons ? { outcome: 'failed', detail: said, detailI18n: wire('wireWork.appAction.planStep', reasons) } : undefined);
      };
      if (!isRecord(raw)) return stop('invalid', tx(language, '단계는 {action, args} 객체여야 합니다.', 'A step must be an {action, args} object.'), { expected: '{action, args}' }, wire('wireWork.appAction.stepObject'));
      const entry = actionName ? getAppAction(catalog, actionName) : undefined;
      if (!entry && SHELL_NAMES.has(actionName)) return stop('invalid', shellActionNotice(language), undefined, wire('wireWork.appAction.shellAction'));
      if (!entry) {
        const near = nearActionNames(catalog, actionName).join(', ');
        const shownName = clip(redactPlan(actionName), 80);
        if (near) return stop('invalid', tx(language, /* i18n-keep: App action result for the model only. */ `알 수 없는 동작 이름입니다: ${shownName}. 비슷한 이름: ${near}.`, `Unknown action name: ${shownName}. Similar names: ${near}.`), { path: `${stepPath}.action` }, wire('wireWork.appAction.unknownActionNearStep', { name: shownName, near }));
        return stop('invalid', tx(language, `알 수 없는 동작 이름입니다: ${shownName}.`, `Unknown action name: ${shownName}.`), { path: `${stepPath}.action` }, wire('wireWork.appAction.unknownAction', { name: shownName }));
      }
      if (entry.channel === 'screen' || entry.channel === 'bridge') {
        return stop('invalid', tx(language, '화면 명령과 첨부 동작은 계획에 넣을 수 없습니다. 따로 실행하세요.', 'Screen commands and attach actions cannot be part of a plan. Run them separately.'), undefined, wire('wireWork.appAction.planScreenForbidden'));
      }
      // Exclude PLAN_ALONE_ACTIONS and automatic execution registration separately from CARDLESS_ACTIONS. Script task actions can appear in plans.
      if (PLAN_ALONE_ACTIONS.has(entry.name) || (isRecord(raw.args) && movesUserRules(entry.name, raw.args)) || entry.name === 'app.runner-register'
        || (COMMAND_ACTIONS.has(entry.name) && !autoApproves(session, turn.execution?.approval, this.host.consented()))) {
        return stop('invalid', tx(language, `${entry.name} 은 계획에 넣을 수 없습니다. 따로 실행하세요.`, `${entry.name} cannot be part of a plan. Run it on its own.`), undefined, wire('wireWork.appAction.planActionForbidden', { action: entry.name }));
      }
      // Exclude workspace moves because they pin the source path and project at card creation.
      if (entry.name === 'request.relocate-session') {
        return stop('invalid', tx(language, /* i18n-keep: App action result for the model only. */ '작업 폴더 옮기기는 계획에 넣을 수 없습니다. 단독으로 부르세요.',
          'Moving a work folder cannot be part of a plan. Call it on its own.'), undefined, wire('wireWork.appAction.planRelocateForbidden'));
      }
      // Exclude update downloads because they return before completion and later steps cannot rely on the download.
      if (entry.name === 'app.update-download') {
        return stop('invalid', tx(language, /* i18n-keep: App action result for the model only. */ `${entry.name} 은 계획에 넣을 수 없습니다. 따로 부르세요.`,
          `${entry.name} cannot be part of a plan. Call it on its own.`), undefined, wire('wireWork.appAction.planActionForbidden', { action: entry.name }));
      }
      const rawArgs = raw.args === undefined ? {} : raw.args;
      if (!isRecord(rawArgs)) return stop('invalid', tx(language, 'args 는 객체여야 합니다.', 'args must be an object.'), { path: `${stepPath}.args`, expected: 'object' }, wire('wireWork.appAction.argsObject'));
      // Remote sends run alone. Reject them in plans to keep approval and unknown outcome handling consistent.
      if (remoteComputerOf(entry.name, rawArgs)) {
        return stop('invalid', tx(language, /* i18n-keep: App action result for the model only. */ 'request.send (computer) 은 계획에 넣을 수 없습니다. 따로 부르세요.',
          'request.send (computer) cannot be part of a plan. Call it on its own.'), undefined, wire('wireWork.appAction.planActionForbidden', { action: 'request.send (computer)' }));
      }
      const admitted = this.admit(session, turn, entry, rawArgs, undefined, language);
      if ('refuse' in admitted) return stop(admitted.refuse.code, admitted.refuse.message, admitted.refuse.extra, admitted.refuse.display?.detailI18n);
      // As in standalone creation, apply name, tag and first message after creation. Validate input and tag existence before execution.
      // Defer tag lookup until after checking for repeated plans in phase 3 so a renamed tag cannot replace an earlier success with failure.
      const createFollowTag: PlanStep['follow'] = hasCreateExtras(entry.name, admitted.args) ? {} : undefined;
      // Require standalone reads for notes, boards, history, diagnostics and legacy records because successful plan outputs are capped at 256 bytes.
      if (admitted.judged.effect === 'read' && (entry.channel === 'notes' || entry.channel === 'boards' || entry.channel === 'history'
        || entry.name === 'app.build-diagnostics' || entry.name === 'app.list-restore-leftovers' || entry.name === 'app.remote-devices')) {
        return stop('invalid', tx(language, '메모·보드·대화 기록 읽기와 진단·옛 기록 목록·원격 기기 목록은 계획에 넣을 수 없습니다. 읽기는 단일 호출로 하세요.',
          'Note, board and history reads, diagnostics, the old-records list and the remote device list cannot be part of a plan. Read with a single call.'), undefined, wire('wireWork.appAction.planReadForbidden'));
      }
      // Require standalone transfer preview and candidate reads to preserve packageId, nextOffset and previewRevision beyond the 256-byte plan cap.
      if (PLAN_SINGLE_TRANSFER.has(entry.name) || entry.name === 'request.snapshot' || entry.name === 'request.migrate-rules-preview') {
        return stop('invalid', tx(language, /* i18n-keep: App action result for the model only. */ `${entry.name} 은 계획에 넣을 수 없습니다. 결과를 이어 쓸 수 있게 단독으로 부르세요.`,
          `${entry.name} cannot be part of a plan. Call it on its own so its result can be used.`), undefined, wire('wireWork.appAction.planActionForbidden', { action: entry.name }));
      }
      // Reject the entire plan before approval or execution if any step lacks required fields or has invalid top-level types.
      const wrong = this.paramProblem(entry, admitted.args, language);
      if (wrong) return stop('invalid', wrong.message, { field: wrong.field, path: `${stepPath}.args.${wrong.field}`, expected: wrong.expected }, wrong.i18n);
      const shape = createSessionShapeProblem(entry.name, admitted.args, language, redactPlan);
      if (shape) return stop('invalid', shape.message, { field: shape.path, path: `${stepPath}.args.${shape.path}`, expected: shape.expected }, shape.i18n);
      // Show destination title and actual arguments per step. Mask secret fields and omit app-generated request IDs.
      const ids = [admitted.args.sessionId, ...(Array.isArray(admitted.args.sessionIds) ? admitted.args.sessionIds : [])]
        .filter((id): id is string => typeof id === 'string' && id !== session.id).slice(0, 10);
      // Fall back to generic argument fragments with localized field labels.
      const cardArgs = visibleArgs(entry.name, admitted.args, redactPlan);
      const titleOf = (id: string) => redactPlan(this.host.session(id)?.title ?? id);
      const actionParts = CARD_DETAILS[entry.name]?.(cardArgs, titleOf, session);
      // As on standalone creation cards, append name, tag and first message after the summary and exclude them from it.
      const createLines = !actionParts && entry.name === CREATE_SESSION ? createSessionCardLines(cardArgs) : undefined;
      const createSummary = createLines ? describeArgs(cardArgs, session.id, titleOf, new Set([...admitted.generated, 'title', 'tag', 'text'])) : undefined;
      const detailParts = actionParts ?? (createLines ? (createSummary ? [...createLines, '\n', ...createSummary] : createLines) : describeArgs(cardArgs, session.id, titleOf, admitted.generated));
      // Render preview by newline fragments and include the first six lines in previewI18n. Omit fragments if embedded newlines break alignment or DETAIL_MAX clips the text.
      const partLines = detailParts ? splitCardLines(detailParts) : undefined;
      const lineTexts = partLines?.map(line => drawCardParts(line, textLanguage));
      const joined = lineTexts?.join('\n');
      // Limit combined generic arguments to DETAIL_MAX and omit fragments on truncation. Keep action-specific fragments uncut.
      const general = !actionParts && joined !== undefined && joined.length > DETAIL_MAX;
      const aligned = lineTexts !== undefined && lineTexts.every(text => !text.includes('\n')) && !general;
      // Reuse rendered lines to avoid rendering the same fragments twice.
      const details = joined !== undefined && general ? clip(joined, DETAIL_MAX) : joined;
      steps.push({ entry, ...(createFollowTag ? { follow: createFollowTag } : {}), args: admitted.args, generated: admitted.generated, effect: admitted.judged.effect,
        title: this.stepTitle(entry, admitted.args, textLanguage),
        titleEn: this.stepTitle(entry, admitted.args, 'en'),
        titleKo: this.stepTitle(entry, admitted.args, 'ko'),
        irreversible: isIrreversible(entry),
        ...(ids.length ? { target: ids.map(id => clip(redactPlan(this.host.session(id)?.title.trim() || id), 120)).join(', ') } : {}),
        preview: details ? details.split('\n').slice(0, 6) : [],
        ...(aligned && partLines ? { previewI18n: partLines.slice(0, 6) } : {}) });
    }

    // Fingerprint request, attempt and normalized steps for plan ID. Return existing pending or running status or the completed result.
    const planId = createHash('sha256').update(stable([session.id, turn.id, turn.attemptId ?? '',
      steps.map(step => [step.entry.name, Object.fromEntries(Object.entries(step.args).filter(([key]) => !step.generated.has(key)))])])).digest('hex').slice(0, 24);
    // Check for repeats or other active plans again just before registration after async tag reads and merge previews to prevent concurrent duplicate runs.
    const already = (): ToolResult | undefined => {
      const known = this.plans.get(planId);
      if (known) {
        if (known.state === 'done' && known.result) {
          let text = known.result.text;
          try { const parsed: unknown = JSON.parse(text); if (isRecord(parsed)) text = JSON.stringify({ ...parsed, reused: true }); } catch { /* Keep the original text. */ }
          return { text, ...(known.result.isError ? { isError: true } : {}) };
        }
        if (known.state === 'done') {
          return { text: JSON.stringify({ ok: false, outcome: 'unknown', planId, reused: true, message: tx(language, '같은 계획이 이미 실행됐습니다(결과 본문은 보관 한도를 넘어 비웠습니다). 다시 실행하지 않았습니다. 바뀐 상태를 확인하고 새로 요청하세요.',
            'The same plan already ran (its result body was dropped over the keep limit). Not run again. Check the state and request anew.') }), isError: true };
        }
        return { text: JSON.stringify({ ok: true, planId, state: known.live?.state ?? known.state, message: tx(language, '같은 계획이 이미 대기·실행 중입니다. 끝나면 결과가 그 호출의 답으로 옵니다. 다시 실행하지 않았습니다.',
          'The same plan is already waiting or running; its result arrives as that call\'s answer. Not run again.') }) };
      }
      if (this.planBusy(turn.id)) {
        const message = tx(language, '이 요청의 다른 계획이 대기·실행 중이라 실행하지 않았습니다.', 'Another plan of this request is waiting or running; nothing was run.');
        return refuse('plan-running', message, 'plan', {}, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.planRunningAnother') });
      }
      return undefined;
    };
    const reused = already();
    if (reused) return reused;

    // Check destinations, duplicates and projected chain totals across instruction steps before any change.
    let planned = 0;
    const dupKeys = new Set<string>();
    let tagRows: Promise<readonly CreateTagRow[] | undefined> | undefined;
    for (const [index, step] of steps.entries()) {
      const n = index + 1;
      const stop = (code: string, message: string, inner?: WireText): ToolResult => {
        const said = tx(language, `${n}번째 단계: `, `Step ${n}: `) + redactPlan(message);
        const reasons = inner ? { n, reason: redactPlan(wireLocal(inner, '', 'ko')), reasonEn: redactPlan(wireLocal(inner, '', 'en')) } : undefined;
        return refuse(code, said, 'plan', { step: n, action: step.entry.name, path: `plan.steps[${index}]`, completedSteps: [] }, reasons ?{ outcome: 'failed', detail: said, detailI18n: wire('wireWork.appAction.planStep', reasons) } : undefined);
      };
      // Validate creation title, tag and text with one tag list read per plan.
      if (step.follow) {
        const pre = await createSessionPrecheck(step.args, language, () => tagRows ??= this.readTags(session, turn, signal));
        if (!pre.ok) return stop('invalid', pre.message, pre.i18n);
        step.follow = { tagId: pre.tagId };
      }
      const info = this.instructInfo(session, turn, step.entry, step.args, language);
      // A first message on creation adds one request.send to the same chain.
      const sentBy = turn.sentFrom;
      const followsSend = step.follow !== undefined && typeof step.args.text === 'string' && sentBy !== undefined;
      if (!info && !followsSend) continue;
      if (info && 'refuse' in info) return stop(info.refuse.code, info.refuse.message, info.refuse.display?.detailI18n);
      if (info?.dupKey && (this.duplicate(info.dupKey) || dupKeys.has(info.dupKey))) {
        return stop('duplicate', tx(language, '같은 대화에 같은 글을 30초 안에 다시 보낼 수 없습니다.', 'The same text cannot be sent to the same conversation again within 30 seconds.'), wire('wireWork.appAction.duplicateSend'));
      }
      if (info?.dupKey) dupKeys.add(info.dupKey);
      planned += 1;
      const chain = info ? { chainId: info.chainId, from: info.from } : { chainId: sentBy!.via === 'ai' ? sentBy!.chainId : turn.id, from: sentBy! };
      const limit = this.limits.get(chain.chainId) ?? APP_ACTION_CHAIN_LIMIT;
      if (this.chainCountOf(chain.chainId, chain.from) + planned > limit && !autoApproves(session, turn.execution?.approval, this.host.consented())) {
        return stop('chain-limit', tx(language, `AI끼리 이어진 지시가 ${limit}번을 넘어 계획을 실행하지 않았습니다.`, `AI-to-AI instructions would exceed ${limit} in one chain; the plan was not run.`), wire('wireWork.appAction.planChainLimit', { limit }));
      }
    }

    // Prepare each step synchronously by checking project registration paths and preparing worktree merge arguments.
    const seenPaths = new Set<string>();
    const kept: PlanStep[] = [];
    let addCount = 0;
    let addSkipped = 0;
    for (const step of steps) {
      if (step.entry.name === 'request.add-project') {
        const path = typeof step.args.path === 'string' ? step.args.path : '';
        if (!path) { step.problem = tx(language, '등록할 폴더 경로(path)가 없습니다.', 'The folder path to register is missing.'); step.problemI18n = wire('wireWork.appAction.projectPathMissing'); kept.push(step); continue; }
        const basis = this.host.projectBasis(path);
        if ('error' in basis) { step.problem = basis.error; step.problemI18n = basis.errorI18n; step.target = path; kept.push(step); continue; }
        step.args.path = basis.path;
        step.evidence = basis.path;
        step.target = `${basis.name} · ${basis.path}`;
        step.title = SAID.registerProject(textLanguage);
        step.preview = [tx(textLanguage, `경로 ${basis.path}`, `Path ${basis.path}`), tx(textLanguage, `이름 ${basis.name}`, `Name ${basis.name}`)];
        if (basis.registered || seenPaths.has(basis.path)) {
          step.skipped = SAID.alreadyRegistered(textLanguage);
          step.skippedEngine = SAID.alreadyRegistered(language);
          step.preview.push(step.skipped);
          addSkipped += 1;
        }
        seenPaths.add(basis.path);
        addCount += 1;
        kept.push(step);
        continue;
      }
      if (step.entry.name === 'request.worktree-merge') {
        const action = step.args.action;
        const worktreeId = step.args.worktreeId;
        if (action !== 'merge' && action !== 'sync-base' && action !== 'clean' && action !== 'recheck') {
          step.problem = tx(language, 'action 은 merge·sync-base·clean·recheck 중 하나여야 합니다.', 'action must be one of merge, sync-base, clean, recheck.');
          step.problemI18n = wire('wireWork.appAction.mergeActionInvalid');
        } else if (typeof worktreeId !== 'string' || !ID.test(worktreeId) || SHORT_REF.test(worktreeId)) {
          step.problem = tx(language, /* i18n-keep: App action result for the model only. */ 'worktreeId 가 없거나 올바르지 않습니다. 줄임 번호는 안 되고 36자 전체 작업트리 번호를 쓰세요(history.list-worktrees 로 찾기).', 'worktreeId is missing or invalid. A shortened id does not work; use the full 36-character worktree id (find it with history.list-worktrees).');
          step.problemI18n = wire('wireWork.appAction.worktreeIdInvalid');
        } else {
          step.mergeAction = action;
          step.worktreeId = worktreeId;
        }
        // Only merge and cleanup are irreversible. Base updates and recovery checks are reversible.
        step.irreversible = action === 'merge' || action === 'clean';
      }
      kept.push(step);
    }
    const raced = already();
    if (raced) return raced;
    // Register plan state for repeated plans and other change calls. Close it in finally.
    const state: PlanEntry = { id: planId, turnId: turn.id, state: 'waiting', session, turn };
    this.plans.set(planId, state);
    let result: ToolResult;
    try {
      result = await this.drivePlan(session, turn, signal, language, planId, planTitle, kept, state, { hide, redactPlan, addCount, addSkipped, givenTitle: givenTitle !== undefined, catalog });
    } catch (error) {
      result = { text: JSON.stringify({ ok: false, code: 'failed', planId, message: tx(language, `계획을 실행하지 못했습니다: ${error instanceof Error ? clip(redactPlan(error.message), 200) : 'error'}`,
        `The plan could not be run: ${error instanceof Error ? clip(redactPlan(error.message), 200) : 'error'}`) }), isError: true };
    }
    state.state = 'done';
    state.result = result;
    state.keep = { session: { id: session.id }, turn: { id: turn.id, attemptId: turn.attemptId } };
    state.approvalId = undefined;
    state.live = undefined;
    state.session = undefined;
    state.turn = undefined;
    this.trimPlans();
    return result;
  }

  /** Use action-specific worktree merge titles and dictionary names for other plan steps. */
  private stepTitle(entry: AppActionEntry, args: Record<string, unknown>, language: EngineLanguage): string {
    if (entry.name === 'request.worktree-merge') {
      switch (args.action) {
        case 'merge': return tx(language, '작업트리 합치기', 'Merge worktree');
        case 'sync-base': return tx(language, '기준 받기', 'Pull base');
        case 'clean': return tx(language, '작업트리 정리', 'Clean up worktree');
        case 'recheck': return tx(language, '합치기 복구 다시 확인', 'Recheck merge recovery');
        default: break;
      }
    }
    return clip(appActionCardTitle(entry.name, language), 60);
  }

  /** After runPlan validates steps and registers state, build the plan card, request approval if needed and execute sequentially to produce the tool reply. */
  private async drivePlan(session: Session, turn: Turn, signal: AbortSignal, language: EngineLanguage, planId: string, planTitle: string, steps: PlanStep[],
    state: PlanEntry, extra: { hide?: (text: string) => string; redactPlan: (text: string) => string; addCount: number; addSkipped: number; givenTitle: boolean; catalog: readonly AppActionEntry[] }): Promise<ToolResult> {
    const { note, refuse, ended, off } = this.reporters(session, turn, language);
    const textLanguage = this.host.textLanguageOf(session);
    const origin = turn.sentFrom;
    const mode = turn.execution?.approval ?? 'ask';
    const autoApprovePlan = autoApproves(session, mode, this.host.consented());

    // Read worktree previews, fingerprints and holds two at a time, excluding the caller from holds. Skip base update previews after a planned merge of the same worktree.
    const mergeSteps = steps.filter(step => step.mergeAction && step.worktreeId && !step.problem);
    const mergedBefore = new Set<string>();
    const lightFlags = mergeSteps.map(step => {
      const light = step.mergeAction === 'sync-base' && mergedBefore.has(step.worktreeId!);
      if (step.mergeAction === 'merge') mergedBefore.add(step.worktreeId!);
      return light;
    });
    if (mergeSteps.length) {
      const bases = await mapLimit(mergeSteps.map((step, index) => ({ step, light: lightFlags[index] })), PREVIEW_CONCURRENCY, async ({ step, light }) => {
        if (signal.aborted) return undefined;
        return await this.host.mergeBasis(step.worktreeId!, step.mergeAction!, session.id, light);
      });
      if (signal.aborted || this.host.closed(session, turn, signal)) return ended();
      for (const [index, step] of mergeSteps.entries()) this.prepareMergeStep(step, bases[index], language, textLanguage, extra.redactPlan);
    }
    // Use the text language for card titles and problems and the engine language for tool replies.
    const engineTitle = (step: PlanStep): string => textLanguage === language ? step.title
      : step.entry.name === 'request.add-project' && step.evidence !== undefined ? SAID.registerProject(language)
        : language === 'ko' ? step.titleKo : step.titleEn;
    // When a plan updates the base and merges the same worktree, initialize expectHead from the preview head and update it during execution.
    const expectedHead = new Map<string, string>();
    for (const step of mergeSteps) {
      const head = step.basis?.preview?.head;
      if (head && !expectedHead.has(step.worktreeId!)) expectedHead.set(step.worktreeId!, head);
    }
    // Track expected uncommitted fingerprints per worktree from card creation, refreshing immediately after any earlier step modifies it.
    const expectedFingerprint = new Map<string, string>();
    for (const step of mergeSteps) {
      if (step.mergeAction === 'merge' && step.expectFingerprint !== undefined && !expectedFingerprint.has(step.worktreeId!)) expectedFingerprint.set(step.worktreeId!, step.expectFingerprint);
    }

    // Show one card row per step. Any problem blocks approval.
    const cards = steps.map(step => {
      const shownPreview = step.preview.map(line => clip(extra.redactPlan(line), 300));
      // Include redacted fragments only when they render exactly like the redacted preview line clipped to 300 characters. Otherwise display preview.
      const previewI18n = step.previewI18n?.map(line => redactCardParts(line, extra.redactPlan));
      const keepI18n = previewI18n !== undefined && previewI18n.length === shownPreview.length && previewI18n.every((line, index) => drawCardParts(line, textLanguage) === shownPreview[index]);
      const problem = step.problem ? humanText(step.problem, step.problemI18n, language, textLanguage) : undefined;
      return {
        action: step.entry.name, title: step.title,
        ...(step.target ? { target: extra.redactPlan(step.target) } : {}),
        ...(step.preview.length ? { preview: shownPreview } : {}),
        ...(keepI18n && previewI18n ? { previewI18n } : {}),
        ...(step.irreversible ? { irreversible: true } : {}),
        ...(problem ? { problem: clip(extra.redactPlan(problem), 300) } : {}),
        // Omit the wire key if masking or clipping changed the text so localization cannot restore the original.
        ...(problem && step.problemI18n && clip(extra.redactPlan(problem), 300) === problem ? { problemI18n: step.problemI18n } : {}),
        status: step.skipped ? 'skipped' as const : 'pending' as const,
        ...(step.skipped ? { result: step.skipped } : {}),
      };
    });
    const problems = steps.flatMap((step, index) => step.problem ? [{ n: index + 1, problem: extra.redactPlan(step.problem), problemI18n: step.problemI18n && extra.redactPlan(step.problem) === step.problem ? step.problemI18n : undefined }] : []);
    const [blockedKo, blockedEn] = (['ko', 'en'] as const).map(lang => clip(problems.map(item => `${item.n}. ${this.stepTitle(steps[item.n - 1].entry, steps[item.n - 1].args, lang)}: ${clip(item.problemI18n ? wireLocal(item.problemI18n, item.problem, lang) : item.problem, 160)}`).join(' / '), 300));
    const blockedReasons = problems.length && problems.every(item => item.problemI18n) ? { reason: blockedKo, reasonEn: blockedEn } : undefined;
    const planCard: AppActionPlanCard = { id: planId, title: planTitle, steps: cards, state: 'waiting' };

    // Ask once for the whole plan if any step requires approval. Preserve display rules for blocked plans.
    const needCard = steps.some(step => this.needsApprovalCard(step, mode, autoApprovePlan)) ||
      (!autoApprovePlan && problems.length > 0);
    const stepName = (n: number): string => `${n}. ${engineTitle(steps[n - 1])}`;
    // List blocked steps in the activity language for refusals without wire keys.
    const shownProblems = (): string => problems.map(item => `${item.n}. ${steps[item.n - 1].title}: ${clip(humanText(item.problem, steps[item.n - 1].problemI18n, language, textLanguage), 160)}`).join(' / ');

    if (problems.length && autoApprovePlan) {
      this.setAll(planCard, 'not-run');
      planCard.state = 'rejected';
      const message = SAID.planBlocked(language, problems.map(item => `${stepName(item.n)}: ${clip(item.problem, 160)}`).join(' / '));
      const said = textLanguage === language ? message : SAID.planBlocked(textLanguage, shownProblems());
      return refuse('blocked', message, 'plan', { planId, problems: problems.map(item => ({ step: item.n, message: clip(item.problem, 300) })) }, { outcome: 'failed', detail: message, ...(blockedReasons ? { detailI18n: wire('wireWork.appAction.planBlocked', blockedReasons) } : {}) }, said);
    }

    let live: AppActionPlanCard = planCard;
    let cardShown = false;
    if (needCard) {
      const card: AppActionCard = { action: 'plan', title: clip(planTitle, 500), plan: planCard };
      if (steps.some(step => step.irreversible)) card.irreversible = true;
      if (sawExternal(turn)) card.external = true;
      // Resolve note titles and board names only when displaying the card and append them to step targets.
      steps.forEach((step, index) => {
        const named = this.host.names(step.entry.name, visibleArgs(step.entry.name, step.args));
        if (named.length) cards[index].target = clip([...(cards[index].target ? [cards[index].target] : []), ...named.map(extra.redactPlan)].join(', '), 120);
      });
      if (extra.addCount) {
        const summary = extra.addSkipped
          ? wire('wireWork.appActionCard.planRegisterProjectsSkipped', { count: extra.addCount, skipped: extra.addSkipped })
          : wire('wireWork.appActionCard.planRegisterProjects', { count: extra.addCount });
        card.details = clip(drawCardParts([summary], textLanguage), DETAIL_MAX);
        card.detailsI18n = [summary];
      }
      state.state = 'waiting';
      const answer = await this.ask(session, turn, signal, card, tx(textLanguage, `앱 동작 계획 승인이 필요합니다 · ${planTitle} (${steps.length}단계)`, `App action plan needs approval · ${planTitle} (${steps.length} steps)`),
        approval => {
          if (approval.appAction?.plan) live = approval.appAction.plan;
          state.approvalId = approval.id;
          state.live = live;
        }, wire('wireWork.appAction.planBody', { title: planTitle, count: steps.length }));
      cardShown = true;
      if (answer !== 'accepted') {
        this.setAll(live, 'not-run');
        live.state = 'rejected';
        live.summary = answer === 'declined' ? SAID.declined(textLanguage) : tx(textLanguage, '요청이 끝나 실행하지 않았습니다.', 'The request ended; nothing was run.');
        this.host.refresh(session, turn);
        const message = SAID.declined(language);
        return answer === 'declined' ? refuse('declined', message, 'plan', { planId }, { outcome: 'failed', detail: message, detailI18n: wire('wireWork.appAction.declined') }, live.summary) : ended();
      }
      // After waiting, recheck that this request is active, the setting remains enabled, origin is unchanged and no steps are blocked.
      if (this.host.closed(session, turn, signal)) { this.setAll(live, 'not-run'); live.state = 'rejected'; this.host.refresh(session, turn); return ended(); }
      if (!this.host.enabled()) { this.setAll(live, 'not-run'); live.state = 'rejected'; this.host.refresh(session, turn); return off('plan'); }
      if (problems.length) {
        this.setAll(live, 'not-run');
        live.state = 'rejected';
        live.summary = SAID.stepsBlocked(textLanguage);
        this.host.refresh(session, turn);
        const message = `${SAID.stepsBlocked(language)} ${problems.map(item => `${stepName(item.n)}: ${clip(item.problem, 160)}`).join(' / ')}`;
        const said = textLanguage === language ? message : `${live.summary} ${shownProblems()}`;
        return refuse('blocked', message, 'plan', { planId, problems: problems.map(item => ({ step: item.n, message: clip(item.problem, 300) })) }, { outcome: 'failed', detail: message, ...(blockedReasons ? { detailI18n: wire('wireWork.appAction.planBlockedAfterApproval', blockedReasons) } : {}) }, said);
      }
    }
    live.state = 'running';
    state.state = 'running';
    if (cardShown) this.host.refresh(session, turn);

    // Sequential execution
    const outcomes: Array<{ outcome: AppActionOutcome; line: string; result?: unknown; code?: string }> = [];
    const redact = extra.redactPlan;
    const displayResult = (value: unknown) => extra.hide ? redactValue(value, extra.hide, 0, false) : value;
    // redactScreenText masks complete and overlapping values together on the original text to prevent leaking fragments.
    const redactScreen = (text: string): string => redactScreenText(text);
    let stopReason: 'user' | 'failure' | 'aborted' | undefined;
    let failedAt = -1;
    let leftover: string | undefined;
    // Step message when app feature access is disabled.
    const offLine = SAID.turnedOff(language);
    const offShown = SAID.turnedOff(textLanguage);
    for (const [index, step] of steps.entries()) {
      const card = live.steps[index];
      if (live.stopRequested) { stopReason = 'user'; break; }
      if (signal.aborted || this.host.closed(session, turn, signal)) { stopReason = 'aborted'; break; }
      // Use line for the tool reply and shownLine for the card.
      const fail = (outcome: AppActionOutcome, line: string, result?: unknown, code?: string, lineI18n?: WireText, shownLine = humanText(line, lineI18n, language, textLanguage)): void => {
        card.status = 'failed';
        card.result = clip(extra.redactPlan(shownLine), 300);
        // Omit the wire key when redaction or clipping changed the text so localization cannot restore the original.
        if (lineI18n && card.result === shownLine) card.resultI18n = lineI18n;
        outcomes[index] = { outcome, line, ...(result !== undefined ? { result } : {}), ...(code ? { code } : {}) };
        failedAt = index;
        stopReason = 'failure';
        if (cardShown) this.host.refresh(session, turn);
      };
      if (!this.host.enabled()) { fail('blocked', offLine, undefined, 'off', undefined, offShown); break; }
      // A human reply during a delegation result turn can change unknown origin to human without narrowing permissions. Continue since only reads passed prechecks.
      const adopted = !origin && (turn.sentFrom?.via === 'local' || turn.sentFrom?.via === 'remote');
      if (!adopted && !sameSentFrom(turn.sentFrom, origin)) { fail('blocked', tx(language, '요청의 출처가 바뀌어 멈췄습니다.', 'The request origin changed; stopped.'), undefined, undefined, wire('wireWork.appAction.planOriginChanged')); break; }
      // Recheck expected values immediately before execution.
      const why = await this.recheckStep(step, language, textLanguage, expectedHead, expectedFingerprint);
      if (signal.aborted || this.host.closed(session, turn, signal)) { stopReason = 'aborted'; break; }
      if (why) { fail('blocked', why.message, undefined, undefined, undefined, why.shown); break; }
      if (step.skipped) {
        card.status = 'skipped';
        card.result = step.skipped;
        outcomes[index] = { outcome: 'done', line: step.skippedEngine ?? step.skipped };
        if (cardShown) this.host.refresh(session, turn);
        continue;
      }
      card.status = 'running';
      if (cardShown) this.host.refresh(session, turn);
      const claimed = await this.claim(session, turn, step.entry, step.args, language, signal, extra.redactPlan);
      if ('refuse' in claimed) { fail('blocked', claimed.refuse.message, undefined, claimed.refuse.code, claimed.refuse.display?.detailI18n); break; }
      const claim = claimed.claim;
      if (claim.dupKey && this.duplicate(claim.dupKey, true)) {
        this.unclaim(claim, false);
        fail('blocked', tx(language, '같은 대화에 같은 글을 30초 안에 다시 보낼 수 없어 멈췄습니다.', 'The same text cannot be sent again within 30 seconds; stopped.'), undefined, 'duplicate', wire('wireWork.appAction.planDuplicateStopped'));
        break;
      }
      if (!this.send) { this.unclaim(claim, false); fail('failed', SAID.unavailable(language), undefined, 'unavailable', undefined, SAID.unavailable(textLanguage)); break; }
      const overBudget = this.budgetGate(session, turn, claim, step.entry, step.args);
      if (overBudget.refuse) { this.unclaim(claim, true); fail('blocked', overBudget.refuse, undefined, 'budget', overBudget.refuseI18n, overBudget.refuseText); break; }
      // Pass a one-use planStepToken with this merge call. STRIPPED_ARGS removes any model-supplied token.
      const stepToken = step.worktreeId && step.mergeAction ? randomUUID() : undefined;
      const call: AppActionCall = { id: randomUUID(), sessionId: session.id, turnId: turn.id, channel: step.entry.channel, kind: step.entry.kind,
        args: { ...stripCreateExtras(step.entry.name, step.args), ...(stepToken ? { planStepToken: stepToken } : {}) },
        sentFrom: claim.sentFrom ?? { via: 'local' } };
      const wait = step.mergeAction === 'merge' || step.mergeAction === 'sync-base' ? MERGE_WAIT_MS : REPLY_WAIT_MS;
      // Register the merge hold exemption only during dispatch for the matching token. Release on reply, interruption or timeout. Never register while awaiting approval.
      const releaseExempt = stepToken ? this.host.exemptMerge(session, turn, step.worktreeId!, step.mergeAction!, stepToken) : undefined;
      let reply: AppActionReply | 'aborted' | 'timeout';
      const summaryId = typeof step.args.sessionId === 'string' && step.args.sessionId ? step.args.sessionId : session.id;
      const stopWasRunning = step.entry.name === 'request.stop' && hadRunningTurn(this.host.session(summaryId));
      try { reply = explainReply(step.entry.name, step.args, await this.executeAction(call, signal, wait, step.entry, step.effect, false, turn, extra.hide)); }
      finally { releaseExempt?.(); }
      if (reply === 'aborted') { stopReason = 'aborted'; card.status = 'failed'; card.result = SAID.abortedUnknown(textLanguage); outcomes[index] = { outcome: 'unknown', line: SAID.abortedUnknown(language) }; failedAt = index; break; }
      if (reply === 'timeout') {
        // Execution is uncertain after timeout. Stop without retrying.
        fail('unknown', tx(language, `앱이 ${Math.round(wait / 60_000)}분 안에 답하지 않아 결과를 확인하지 못했습니다. 다시 실행하지 않았습니다.`, `The app did not answer within ${Math.round(wait / 60_000)} min; the result is unknown and it was not run again.`), undefined, 'timeout', wire('wireWork.appAction.planStepTimeout', { minutes: Math.round(wait / 60_000) }));
        leftover = SAID.stepUnknown(language);
        break;
      }
      if (!reply.ok) {
        const unconfirmed = reply.code === 'unconfirmed';
        if (!unconfirmed) this.unclaim(claim, true);
        else leftover = SAID.stepUnknown(language);
        const failText = wireLocal(reply.messageI18n, reply.message, language === 'ko' ? 'ko' : 'en');
        const seenText = wireLocal(reply.messageI18n, reply.message, textLanguage === 'ko' ? 'ko' : 'en');
        fail(unconfirmed ? 'unknown' : reply.code === 'failed' ? 'failed' : 'blocked', failText || reply.code, reply.data ? { data: reply.data } : undefined, reply.code, reply.message ? reply.messageI18n : undefined, seenText || reply.code);
        break;
      }
      const summaryTarget = remoteComputerOf(step.entry.name, step.args) === undefined && (step.entry.name === 'request.send' || step.entry.name === 'request.stop') ? this.host.session(summaryId) : undefined;
      const drawn = drawResultNotes(sendStopSummary(summaryTarget, step.entry.name, step.args, session.id, reply.result, language, stopWasRunning).result, language);
      let outcome = judgeAppActionOutcome(step.entry.name, drawn);
      // Include placement and workspace for creation steps as for standalone calls.
      let replyResult = step.entry.name === CREATE_SESSION && (outcome === 'done' || outcome === 'accepted') && isRecord(drawn) && typeof drawn.sessionId === 'string'
        ? { ...drawn, ...createSessionPlace(this.host.session(drawn.sessionId)) } : drawn;
      // After creation apply name, tag and first message. On failure keep the chat and mark this step stopped as in standalone calls.
      let followFailure: CreateFollowFailure | undefined;
      let followRan = false;
      if (step.follow && (outcome === 'done' || outcome === 'accepted') && isRecord(drawn) && typeof drawn.sessionId === 'string') {
        const followed = await createSessionFollow(drawn.sessionId, step.args, step.follow.tagId, language, (name, stepArgs) => this.followStep(session, turn, extra.catalog, name, stepArgs, signal, language, extra.redactPlan));
        const { workFolderPending: _stale, ...beforePlace } = replyResult as Record<string, unknown>;
        replyResult = { ...beforePlace, ...followed.result, ...createSessionPlace(this.host.session(drawn.sessionId)) };
        followFailure = followed.failure;
        followRan = true;
        if (followFailure) outcome = followFailure.unknown ? 'unknown' : 'partial';
      }
      // Redact once before clipping to avoid exposing secret prefixes. Reuse the result for the summary and stored output.
      const shown = redactValue(displayResult(replyResult), step.entry.channel === 'screen' ? redactScreen : text => this.host.redact(text));
      const line = outcomeLine(outcome, shown, language);
      const seen = textLanguage === language || followRan ? shown : redactValue(drawResultNotes(sendStopSummary(summaryTarget, step.entry.name, step.args, session.id, reply.result, textLanguage, stopWasRunning).result, textLanguage), step.entry.channel === 'screen' ? redactScreen : redact);
      // Show localized failure text on follow-up failure cards. Keep engine-language recovery advice in message for the model.
      const followDetail = followFailure ? clip(wireLocal(followFailure.i18n, '', textLanguage === 'ko' ? 'ko' : 'en'), 300) : '';
      const shownLine = followFailure && followDetail ? `${outcomeLabel(outcome, textLanguage)} · ${followDetail}` : outcomeLine(outcome, seen, textLanguage);
      if (outcome === 'done' || outcome === 'accepted') {
        card.status = 'done';
        card.result = clip(shownLine, 300);
        // The row already includes the send or stop message. Store a compact copy without message to avoid truncation.
        const kept = (step.entry.name === 'request.send' || step.entry.name === 'request.stop') && isRecord(shown)
          ? Object.fromEntries(Object.entries(shown).filter(([key]) => key !== 'message'))
          : shown;
        outcomes[index] = { outcome, line, result: kept };
        if (step.worktreeId && step.mergeAction !== 'clean') {
          // Refresh expected HEAD and fingerprint once after an approved step changes this worktree. Read the fingerprint only for a later merge.
          const wt = step.worktreeId;
          const laterMerge = steps.slice(index + 1).some(next => next.worktreeId === wt && next.mergeAction === 'merge' && !next.problem);
          const after = await this.host.mergeLive(wt, laterMerge);
          if (after.head) expectedHead.set(wt, after.head);
          // On read failure expect an empty string so a fingerprint mismatch stops the later merge.
          if (laterMerge) expectedFingerprint.set(wt, after.fingerprint ?? '');
        }
        if (cardShown) this.host.refresh(session, turn);
        continue;
      }
      fail(outcome, line, shown, undefined, undefined, shownLine);
      leftover = this.leftoverLine(step, outcome, reply.result, language);
      break;
    }

    // Finalize the plan
    for (let index = 0; index < live.steps.length; index += 1) {
      if (live.steps[index].status === 'pending' || live.steps[index].status === 'running') live.steps[index].status = 'not-run';
    }
    const doneCount = live.steps.filter(card => card.status === 'done').length;
    const skippedCount = live.steps.filter(card => card.status === 'skipped').length;
    const total = steps.length;
    const allOk = !stopReason && failedAt < 0;
    live.state = allOk ? 'finished' : 'stopped';
    const failedStep = failedAt >= 0 ? failedAt + 1 : undefined;
    const acceptedCount = outcomes.filter(item => item?.outcome === 'accepted').length;
    const summaryIn = (said: EngineLanguage): string => {
      const acceptedNote = acceptedCount ? ` ${wireLocal(wire('wireWork.appAction.planAcceptedNote', { count: acceptedCount }), '', said === 'ko' ? 'ko' : 'en')}` : '';
      return (allOk
        ? tx(said, `${total}단계를 모두 마쳤습니다${skippedCount ? ` (건너뜀 ${skippedCount})` : ''}.`, `All ${total} steps finished${skippedCount ? ` (${skippedCount} skipped)` : ''}.`)
        : stopReason === 'user'
          ? tx(said, `멈추기를 눌러 ${doneCount}단계를 마치고 멈췄습니다. 남은 단계는 실행하지 않았습니다.`, `Stopped on request after ${doneCount} step(s). The remaining steps were not run.`)
          : stopReason === 'aborted'
            ? tx(said, `요청이 멈춰 ${doneCount}단계까지 실행했습니다.`, `The request stopped after ${doneCount} step(s).`)
            : tx(said, `${failedStep}번째 단계에서 멈췄습니다. ${doneCount}단계 완료, 나머지는 실행하지 않았습니다.`, `Stopped at step ${failedStep}. ${doneCount} step(s) done; the rest were not run.`)) + acceptedNote;
    };
    const summary = summaryIn(language);
    const shownSummary = summaryIn(textLanguage);
    live.summary = clip(shownSummary, 500);
    if (cardShown) this.host.refresh(session, turn);

    const overall: AppActionOutcome = allOk ? 'done'
      : failedAt >= 0 && doneCount === 0 ? outcomes[failedAt]?.outcome ?? 'failed'
        : failedAt >= 0 && outcomes[failedAt]?.outcome === 'unknown' ? 'unknown' : 'partial';
    const auto = !cardShown;
    const names = steps.map((step, index) => `${index + 1}. ${step.titleKo}`).join(', ');
    const namesEn = steps.map((step, index) => `${index + 1}. ${step.titleEn}`).join(', ');
    // Mark activity as 'read' only if every step is a read, otherwise 'change'.
    const planEffect: AppActionDisplayEffect = steps.every(step => step.effect === 'read') ? 'read' : 'change';
    // Store activity keys and arguments for language changes. Preserve AI titles and include Korean and English arguments for default titles and step names.
    const titleArgs = extra.givenTitle ? { title: planTitle, titleEn: planTitle } : { title: planDefaultTitle('ko'), titleEn: planDefaultTitle('en') };
    const namesArgs = { names, namesEn };
    const planLine = allOk
      ? skippedCount ? wire('wireWork.appAction.planLineAllSkipped', { ...titleArgs, total, skipped: skippedCount, ...namesArgs }) : wire('wireWork.appAction.planLineAll', { ...titleArgs, total, ...namesArgs })
      : stopReason === 'user' ? wire('wireWork.appAction.planLineUser', { ...titleArgs, done: doneCount })
        : stopReason === 'aborted' ? wire('wireWork.appAction.planLineAborted', { ...titleArgs, done: doneCount })
          : wire('wireWork.appAction.planLineStopped', { ...titleArgs, step: failedStep ?? 0, done: doneCount });
    const planLineText = allOk ? `${planTitle} · ${shownSummary} ${steps.map((step, index) => `${index + 1}. ${step.title}`).join(', ')}` : `${planTitle} · ${shownSummary}`;
    // Save matching detail text because readAppActionDisplay preserves detailI18n only alongside detail.
    note('plan', planLineText, allOk, auto, undefined, { effect: planEffect, detail: clip(planLineText, 300), detailI18n: planLine });
    if (stopReason === 'aborted' && failedAt < 0) return ended();

    // Report completed, failed and unexecuted steps, remaining state after failure and original results including conflict files, commits and backup locations.
    const rows = live.steps.map((card, index) => {
      const outcome = outcomes[index];
      const keepFull = index === failedAt;
      const action = steps[index].entry.name;
      // Include compact send and stop summaries verbatim regardless of the byte cap.
      const smallSummary = (action === 'request.send' || action === 'request.stop' || (action === CREATE_SESSION && steps[index].follow !== undefined && total <= 6)) && outcome?.result !== undefined;
      // card.result uses the UI text language. Supply engine-language text in the tool reply when the languages differ.
      const message = textLanguage === language || !card.result ? card.result : steps[index].skippedEngine ?? (outcome ? clip(redact(outcome.line), 300) : card.result);
      return { step: index + 1, action: steps[index].entry.name, title: engineTitle(steps[index]), status: card.status,
        ...(outcome ? { outcome: outcome.outcome } : {}),
        ...(message && !(smallSummary && (keepFull || card.status === 'done')) ? { message } : {}),
        ...(outcome?.code ? { code: outcome.code } : {}),
        ...(outcome?.result !== undefined && (keepFull || card.status === 'done') ? { result: smallSummary ? outcome.result : keepResult(outcome.result, keepFull ? 2048 : total > 12 ? 0 : 256, keepFull ? 512 : total > 12 ? 160 : 384) } : {}) };
    });
    // Count completed or accepted steps, excluding timeouts, interruptions and skips.
    const completedSteps = live.steps.flatMap((card, index) => card.status === 'done' ? [index + 1] : []);
    const answer = {
      ok: allOk, outcome: overall, planId, state: live.state, message: summary,
      ...(failedStep ? { failedStep, failedAction: steps[failedAt].entry.name } : {}),
      ...(allOk ? {} : { completedSteps }),
      ...(leftover ? { left: leftover } : {}),
      steps: rows,
    };
    const viewDone = steps.some((step, index) => step.entry.name === 'request.worktree-merge-view' && step.args.action === 'merge' && live.steps[index].status === 'done') && !steps.some(step => step.entry.name === 'request.worktree-merge');
    const planText = limitedWithMergeNextStep(redactValue(displayResult(answer), text => this.host.redact(text)), PLAN_RESULT_BYTES, { outcome: overall, planId, ok: allOk, ...(allOk ? {} : { completedSteps }) }, language, viewDone, redact);
    return { text: planText, ...(allOk ? {} : { isError: true }) };
  }

  /** Update all plan step statuses together, preserving skipped steps. */
  private setAll(card: AppActionPlanCard, status: 'not-run'): void {
    for (const step of card.steps) if (step.status === 'pending' || step.status === 'running') step.status = status;
  }

  /** Populate worktree preview lines, real path, base branch and expected fingerprint. Fill missing merge and cleanup arguments. */
  private prepareMergeStep(step: PlanStep, basis: AppActionMergeBasis | undefined, language: EngineLanguage, textLanguage: EngineLanguage, redact: (text: string) => string): void {
    step.basis = basis;
    if (!basis) { step.problem = tx(language, '작업트리를 확인하지 못했습니다.', 'The worktree could not be checked.'); step.problemI18n = wire('wireWork.appAction.worktreeCheckFailed'); return; }
    if (basis.problem) { step.problem = basis.problem; step.problemI18n = basis.problemI18n; }
    const dir = basis.dir ?? '';
    step.target = [basis.branch, dir].filter(Boolean).join(' · ') || undefined;
    const preview = basis.preview;
    const action = step.mergeAction!;
    const lines: string[] = [];
    if (action === 'merge') {
      const method = step.args.method === 'merge' ? 'merge' : 'squash';
      if (step.args.method !== undefined && step.args.method !== 'squash' && step.args.method !== 'merge') {
        if (!step.problem) { step.problem = tx(language, 'method 는 squash 나 merge 여야 합니다.', 'method must be squash or merge.'); step.problemI18n = wire('wireWork.appAction.mergeMethodInvalid'); }
      }
      const given = typeof step.args.message === 'string' ? step.args.message.trim() : '';
      if (given && (given.length > 4000 || given.includes('\0')) && !step.problem) { step.problem = tx(language, '커밋 글은 4000자 이하여야 합니다.', 'The commit message must be 4000 characters or fewer.'); step.problemI18n = wire('wireWork.appAction.commitMessageTooLong'); }
      step.args.method = method;
      if (preview && !preview.error) {
        const message = given || preview.message;
        step.args.message = message;
        step.args.expectHead = preview.head;
        step.expectFingerprint = basis.fingerprint;
        lines.push(tx(textLanguage, `기준 ${preview.base}${preview.sourceBranch ? ` · 원본 브랜치 ${preview.sourceBranch}` : ''}`, `Base ${preview.base}${preview.sourceBranch ? ` · source branch ${preview.sourceBranch}` : ''}`));
        lines.push(tx(textLanguage, `커밋된 변경 중 바뀔 파일 ${preview.files.length + preview.dropped}개(커밋 안 한 변경 제외) · 작업트리 앞섬 ${preview.ahead}개 · 기준에 뒤처짐 ${preview.behind}개`,
          `${preview.files.length + preview.dropped} file(s) changed by commits (uncommitted changes excluded) · ${preview.ahead} ahead · ${preview.behind} behind`));
        if (preview.dirty > 0) {
          lines.push(tx(textLanguage, `커밋 안 한 변경 ${preview.dirty}개는 합치기 전에 같은 글로 작업트리에 자동 커밋합니다`, `${preview.dirty} uncommitted change(s) are auto-committed in the worktree first with the same message`));
        }
        lines.push(tx(textLanguage, `방식 ${method === 'merge' ? '병합 커밋(merge)' : '하나로 합치기(squash)'} · 커밋 글 ${clip(redact(message), 120)}`,
          `Method ${method === 'merge' ? 'merge commit' : 'squash'} · message ${clip(redact(message), 120)}`));
        lines.push(tx(textLanguage, `작업트리 ${dir} → 원본 ${basis.sourceRoot ?? ''}`, `Worktree ${dir} → source ${basis.sourceRoot ?? ''}`));
        lines.push(tx(textLanguage, '충돌 여부는 실행해 봐야 알 수 있습니다. 충돌하면 원본은 합치기 전 상태로 돌려 놓고 멈춥니다.', 'Conflicts are only known when it runs. On conflict the source is restored and the plan stops.'));
      } else if (preview?.error && step.problem === undefined) { step.problem = preview.error; step.problemI18n = preview.errorI18n; }
    } else if (action === 'sync-base') {
      if (preview && !preview.error) {
        lines.push(tx(textLanguage, `기준 ${preview.base} 에서 뒤처진 커밋 ${preview.behind}개를 작업트리로 받습니다 · 작업트리 앞섬 ${preview.ahead}개`,
          `Pulls ${preview.behind} commit(s) from ${preview.base} into the worktree · ${preview.ahead} ahead`));
        lines.push(tx(textLanguage, `기대하는 작업트리 HEAD ${redact(preview.head).slice(0, 12)}`, `Expected worktree HEAD ${redact(preview.head).slice(0, 12)}`));
      } else if (preview?.error) { if (step.problem === undefined) { step.problem = preview.error; step.problemI18n = preview.errorI18n; } }
      else lines.push(tx(textLanguage, '앞 단계가 합친 작업트리의 HEAD 를 기대값으로 기준을 받습니다.', 'Pulls the base, expecting the HEAD left by the earlier merge step.'));
      lines.push(tx(textLanguage, '충돌하면 그 작업트리에 충돌이 남고 계획이 멈춥니다.', 'On conflict the conflict stays in that worktree and the plan stops.'));
    } else if (action === 'clean') {
      const discard = step.args.discard === true;
      const deleteBranch = step.args.deleteBranch === true;
      step.args.discard = discard;
      step.args.deleteBranch = deleteBranch;
      lines.push(tx(textLanguage, `작업트리를 정리합니다${discard ? ' · 합치지 않은 변경은 버립니다' : ''}${deleteBranch ? ' · 브랜치도 지웁니다' : ''}`,
        `Cleans up the worktree${discard ? ' · discards unmerged changes' : ''}${deleteBranch ? ' · deletes the branch' : ''}`));
    } else {
      lines.push(tx(textLanguage, '중단된 합치기의 상태를 다시 확인합니다.', 'Rechecks the state of an interrupted merge.'));
    }
    step.preview = lines;
  }

  /**
   * Reread expected values just before execution. Return a stop reason on any mismatch.
   * Check canonical path and existing registration for projects. Check worktree existence and HEAD, plus uncommitted fingerprints for every merge.
   * Use values refreshed immediately after an earlier worktree change so subsequent user edits stop execution on fingerprint mismatch.
   */
  private async recheckStep(step: PlanStep, language: EngineLanguage, textLanguage: EngineLanguage, expectedHead: Map<string, string>, expectedFingerprint: Map<string, string>): Promise<{ message: string; shown: string } | undefined> {
    const why = (ko: string, en: string): { message: string; shown: string } => ({ message: tx(language, ko, en), shown: tx(textLanguage, ko, en) });
    if (step.evidence !== undefined && !step.skipped) {
      const now = this.host.projectBasis(String(step.args.path));
      if (!('path' in now) || now.path !== step.evidence) return why('폴더 경로가 카드와 달라져 멈췄습니다.', 'The folder path changed since the card; stopped.');
      if (now.registered) {
        step.skipped = SAID.registeredMeantime(textLanguage);
        step.skippedEngine = SAID.registeredMeantime(language);
      }
      return undefined;
    }
    if (step.worktreeId && step.mergeAction) {
      const expectFingerprint = step.mergeAction === 'merge' ? expectedFingerprint.get(step.worktreeId) ?? step.expectFingerprint : undefined;
      const live = await this.host.mergeLive(step.worktreeId, expectFingerprint !== undefined);
      if (!live.dir) return why('작업트리를 찾지 못해 멈췄습니다.', 'The worktree was not found; stopped.');
      // Cleanup and rechecks need no worktree HEAD so records can be cleaned up even after directory removal.
      if (!live.head && (step.mergeAction === 'merge' || step.mergeAction === 'sync-base')) return why('작업트리의 HEAD 를 읽지 못해 멈췄습니다.','The worktree HEAD could not be read; stopped.');
      const expect = expectedHead.get(step.worktreeId);
      if (expect && live.head !== expect) return why('작업트리의 HEAD 가 카드에 보인 것과 달라져 멈췄습니다. 새로 요청하세요.', 'The worktree HEAD differs from what the card showed; stopped. Request again.');
      if (step.mergeAction === 'merge') {
        if (expectFingerprint !== undefined && live.fingerprint !== expectFingerprint) {
          return why('커밋 안 한 변경이 카드를 만든 뒤 바뀌어 멈췄습니다. 새로 요청하세요.', 'Uncommitted changes changed after the card was made; stopped. Request again.');
        }
        // Expect the resulting HEAD if an earlier base update changed this worktree.
        step.args.expectHead = expect ?? live.head;
      }
    }
    return undefined;
  }

  /** Summarize remaining state after failure in one line. Include the original result separately in the tool reply. */
  private leftoverLine(step: PlanStep, outcome: AppActionOutcome, result: unknown, language: EngineLanguage): string | undefined {
    if (step.mergeAction === 'merge') {
      const dirty = step.basis?.preview?.dirty ?? 0;
      const kept = dirty > 0 ? tx(language, ' 합치기 전 자동 커밋은 작업트리에 남아 있을 수 있습니다.', ' The automatic commit made in the worktree before merging may remain.') : '';
      if (outcome === 'partial') return tx(language, `원본에 복구가 필요합니다. 결과의 status 를 확인하세요.${kept}`, `The source needs recovery; see status in the result.${kept}`);
      return tx(language, `원본은 합치기 전 상태로 돌렸습니다.${kept}`, `The source was restored to its state before merging.${kept}`);
    }
    if (step.mergeAction === 'sync-base') {
      return outcome === 'conflict'
        ? tx(language, '기준 받기 충돌이 그 작업트리에 남아 있습니다. 충돌을 풀고 커밋해야 합니다.', 'The sync conflict remains in that worktree; resolve and commit it.')
        : tx(language, '그 작업트리는 기준 받기 전 상태입니다.', 'That worktree is in its state before syncing.');
    }
    if (step.entry.name === 'request.copy-change' && isRecord(result) && typeof result.backupDir === 'string') {
      return tx(language, `이미 쓴 파일은 그대로 남고 백업은 ${result.backupDir} 에 있습니다.`, `Files already written stay; the backup is at ${result.backupDir}.`);
    }
    return undefined;
  }

  /** Detect repeated text to the same chat within 30 seconds. Record the current time if mark is set and prune stale entries here. */
  private duplicate(key: string, mark = false): boolean {
    const now = Date.now();
    for (const [item, at] of this.recent) if (now - at > APP_ACTION_DUP_WINDOW_MS) this.recent.delete(item);
    const hit = this.recent.has(key);
    if (mark && !hit) {
      while (this.recent.size >= DUP_KEEP) this.recent.delete(this.recent.keys().next().value as string);
      this.recent.set(key, now);
    }
    return hit;
  }

  /** Read chat tags via main process history.list-tags without approval or activity. Return undefined on failure. */
  private async readTags(session: Session, turn: Turn, signal: AbortSignal): Promise<readonly CreateTagRow[] | undefined> {
    if (!this.send) return undefined;
    const reply = await this.exchange({ id: randomUUID(), sessionId: session.id, turnId: turn.id, channel: 'history', kind: 'list-tags', args: {}, sentFrom: turn.sentFrom ?? { via: 'local' } }, signal, REPLY_WAIT_MS);
    if (reply === 'aborted' || reply === 'timeout' || !reply.ok || !isRecord(reply.result) || !Array.isArray(reply.result.tags)) return undefined;
    return reply.result.tags.filter(isRecord).filter(item => typeof item.id === 'string').map(item => ({ id: item.id as string,
      ...(typeof item.name === 'string' ? { name: item.name } : {}), ...(typeof item.displayName === 'string' ? { displayName: item.displayName } : {}) }));
  }

  /**
   * Run one creation follow-up (name, tag or first message) through the standalone path from admit through claim, duplicate, budgetGate and exchange.
   * Skip approval because create-session already displayed these values. Return the failure reason or report uncertain execution on timeout.
   */
  private async followStep(session: Session, turn: Turn, catalog: readonly AppActionEntry[], name: string, args: Record<string, unknown>, signal: AbortSignal, language: EngineLanguage, hide?: (text: string) => string): Promise<{ ok: true; result: unknown } | { ok: false; message: string; unknown?: true; i18n?: WireText }> {
    const entry = getAppAction(catalog, name);
    const fail = (message: string, extra: { unknown?: true; i18n?: WireText } = {}): { ok: false; message: string; unknown?: true; i18n?: WireText } => ({ ok: false, message, ...extra });
    if (!entry) return fail(tx(language, /* i18n-keep: App action result for the model only. */ `알 수 없는 동작 이름입니다: ${name}`, `Unknown action name: ${name}`));
    if (!this.host.enabled() || this.host.closed(session, turn, signal)) return fail(tx(language, /* i18n-keep: App action result for the model only. */ '요청이 끝났거나 앱 기능이 꺼져 실행하지 않았습니다.', 'The request ended or app actions were turned off; not run.'));
    const admitted = this.admit(session, turn, entry, args, undefined, language);
    if ('refuse' in admitted) return fail(admitted.refuse.message, { i18n: admitted.refuse.display?.detailI18n });
    const claimed = await this.claim(session, turn, entry, admitted.args, language, signal, hide);
    if ('refuse' in claimed) return fail(claimed.refuse.message, { i18n: claimed.refuse.display?.detailI18n });
    const claim = claimed.claim;
    if (claim.dupKey && this.duplicate(claim.dupKey, true)) { this.unclaim(claim, false); return fail(tx(language, /* i18n-keep: App action result for the model only. */ '같은 대화에 같은 글을 30초 안에 다시 보낼 수 없습니다.', 'The same text cannot be sent to the same conversation again within 30 seconds.'), { i18n: wire('wireWork.appAction.duplicateSend') }); }
    const over = this.budgetGate(session, turn, claim, entry, admitted.args);
    if (over.refuse) { this.unclaim(claim, true); return fail(over.refuse); }
    const call: AppActionCall = { id: randomUUID(), sessionId: session.id, turnId: turn.id, channel: entry.channel, kind: entry.kind, args: admitted.args, sentFrom: claim.sentFrom ?? { via: 'local' } };
    const reply = await this.executeAction(call, signal, REPLY_WAIT_MS, entry, admitted.judged.effect, admitted.view, turn);
    const { note } = this.reporters(session, turn, language);
    const textLanguage = this.host.textLanguageOf(session);
    const label = clip(withoutDocRefs(describeAppAction(entry.name, textLanguage) ?? appActionSummary(entry, textLanguage)), 80);
    if (reply === 'aborted') return fail(SAID.abortedUnknown(language), { unknown: true }); // Cancellation after dispatch may still mean the action ran.
    if (reply === 'timeout') return fail(tx(language, /* i18n-keep: App action result for the model only. */ '앱이 제때 답하지 않아 실행됐는지 알 수 없습니다. 상태를 확인한 뒤 필요할 때만 다시 하세요.', 'The app did not answer in time; it is unknown whether it ran. Check the state before redoing it.'), { unknown: true });
    if (!reply.ok) {
      const unconfirmed = reply.code === 'unconfirmed';
      if (!unconfirmed) this.unclaim(claim, true);
      const failText = wireLocal(reply.messageI18n, reply.message, language === 'ko' ? 'ko' : 'en') || reply.code;
      const failI18n = reply.message && isWireText(reply.messageI18n) ? reply.messageI18n : undefined;
      const seenText = wireLocal(reply.messageI18n, reply.message, textLanguage === 'ko' ? 'ko' : 'en') || reply.code;
      note(entry.name, `${label} · ${seenText}`, false, true, undefined, { effect: 'change', outcome: unconfirmed ? 'unknown' : 'failed', detail: clip(seenText, 300), ...(failI18n ? { detailI18n: failI18n } : {}) });
      return fail(this.host.redact(clip(failText, 300)), { ...(failI18n ? { i18n: failI18n } : {}), ...(unconfirmed ? { unknown: true } : {}) });
    }
    const { result, i18n } = sendStopSummary(this.host.session(String(admitted.args.sessionId)), entry.name, admitted.args, session.id, reply.result, language, false);
    const outcome = judgeAppActionOutcome(entry.name, result);
    const ok = outcome === 'done' || outcome === 'accepted';
    // Include send guidance in activity detail with a wire key as for standalone request.send. Name and tag steps have no guidance.
    const seen = textLanguage === language ? result : sendStopSummary(this.host.session(String(admitted.args.sessionId)), entry.name, admitted.args, session.id, reply.result, textLanguage, false).result;
    note(entry.name, `${label} · ${outcomeLine(outcome, seen, textLanguage)}`, ok, true, undefined, { effect: 'change', outcome, ...(i18n ? { detail: outcomeDetail(seen, textLanguage), detailI18n: i18n } : {}) });
    return ok ? { ok: true, result } : fail(this.host.redact(clip(outcomeLine(outcome, result, language), 300)));
  }

  private async executeAction(call: AppActionCall, signal: AbortSignal, wait: number, entry: AppActionEntry,
    effect: AppActionEffect, view: boolean, turn: Turn, hide?: (text: string) => string): Promise<AppActionReply | 'aborted' | 'timeout'> {
    if (signal.aborted) return 'aborted';
    const answered = await this.exchange(call, signal, wait, hide);
    // A read that timed out changed nothing, so it is a plain failure that can be retried.
    const reply = typeof answered !== 'string' && !answered.ok && answered.code === 'unconfirmed' && effect === 'read' && entry.channel !== 'screen'
      ? { ...answered, code: 'failed' as const } : answered;
    if (!view && (effect === 'low' || effect === 'change')) {
      const outcome = typeof reply === 'string' || (!reply.ok && reply.code === 'unconfirmed') ? 'unknown'
        : reply.ok ? judgeAppActionOutcome(entry.name, reply.result) : 'failed';
      const args = visibleArgs(entry.name, call.args, hide);
      const schedule = isRecord(args.schedule) ? args.schedule : undefined;
      const repeat = isRecord(schedule?.repeat) ? schedule.repeat : undefined;
      const local = isRecord(schedule?.local) ? schedule.local : undefined;
      const targetId = [args.id, args.sessionId, args.scheduleId, args.projectId, args.boardId, args.tabId]
        .find((value): value is string => typeof value === 'string' && ID.test(value));
      const savedId = entry.name === 'request.schedule-save' && typeof args.requestId === 'string'
        ? this.host.savedScheduleId?.(args.requestId) : undefined;
      this.host.recordEffect?.({
        actor: { kind: 'ai', sessionId: call.sessionId, turnId: call.turnId, engine: turn.execution?.engine },
        action: entry.name, target: savedId ?? (targetId ? this.host.redact(targetId) : schedule ? 'schedule' : call.channel),
        args: schedule ? { repeatKind: repeat?.kind, seconds: repeat?.seconds, timeoutSeconds: local?.timeoutSeconds, hasPrecheck: Boolean(schedule.precheck) } : args,
        result: outcome === 'done' || outcome === 'accepted' ? 'done' : outcome === 'unknown' || outcome === 'partial' ? 'unknown' : 'failed',
        effectKey: call.id,
      });
    }
    if (entry.name === 'request.schedule-local-log' && typeof reply !== 'string' && reply.ok) {
      const log = reply.result as ScheduleLocalLog;
      if (Array.isArray(log?.items)) {
        const items = log.items.map(item => item.kind === 'run' ? { ...item, outputHead: this.host.redact(item.outputHead) } : item);
        const page = pageOf(items, 0, (item, chars) => item.kind === 'run' ? { ...item, outputHead: clipChars(item.outputHead, chars) } : item, AUTO_OUTPUT_HEAD_CHARS);
        const offset = typeof call.args.offset === 'number' ? call.args.offset : 0;
        const nextOffset = page.nextOffset === undefined ? log.nextOffset : offset + page.nextOffset;
        return { ...reply, result: { items: page.items, ...(nextOffset === undefined ? {} : { nextOffset }) } };
      }
    }
    if (entry.name === 'app.runner-status' && typeof reply !== 'string' && reply.ok && isRecord(reply.result) && this.host.runnerStatus) {
      try {
        return { ...reply, result: { ...reply.result, ...this.host.runnerStatus() } };
      } catch {
        const messageI18n = wire('wireWork.schedule.runnerStatusFailed');
        return { id: call.id, ok: false, code: 'failed', message: wireLocal(messageI18n, '', 'ko'), messageI18n };
      }
    }
    return reply;
  }

  /** Send the call and await a matching ID until cancellation or waitMs timeout. Clear the timer immediately on completion. */
  private exchange(call: AppActionCall, signal: AbortSignal, waitMs: number, hideInput = inputRedactor([{ name: `${call.channel}.${call.kind}`, args: call.args }])): Promise<AppActionReply | 'aborted' | 'timeout'> {
    return new Promise(resolvePromise => {
      if (signal.aborted) { resolvePromise('aborted'); return; }
      let timer: NodeJS.Timeout | undefined;
      const finish = (value: AppActionReply | 'aborted' | 'timeout'): void => {
        if (!this.waits.delete(call.id)) return;
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      };
      const stop = (reason: 'aborted' | 'timeout'): void => {
        if ((call.args.computer && (call.channel === 'bridge' || call.channel === 'request'))
          || (call.channel === 'app' && call.kind === 'remote-answer' && call.args.allow === true)) {
          try { this.send?.({ kind: 'app-action-cancel', id: call.id }); } catch { /* Execution channel closed. */ }
        }
        finish(reason);
      };
      const onAbort = (): void => stop('aborted');
      this.waits.set(call.id, { finish, hideInput });
      timer = setTimeout(() => stop('timeout'), waitMs);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      try { this.send!({ kind: 'app-action-call', call }); }
      catch { finish({ id: call.id, ok: false, code: 'failed', message: 'send failed' }); }
    });
  }
}

/** Append request activity, dropping oldest entries beyond 50. */
export function appendAppActionRecord(turn: Turn, record: AppActionRecord): void {
  const list = [...(turn.appActions ?? []), record];
  turn.appActions = list.length > APP_ACTION_RECORDS_PER_TURN ? list.slice(list.length - APP_ACTION_RECORDS_PER_TURN) : list;
}

/** Record and save app action activity unless the conversation was already deleted, possibly by the action itself. */
export function recordAppActionActivity(session: Session, turn: Turn, record: AppActionRecord, deps: {
  hasSession(id: string): boolean;
  saveTurn(session: Session, turnId: string): void;
  reportError(text: string): void;
  changed(sessionId: string): void;
}): void {
  if (!deps.hasSession(session.id)) return;
  appendAppActionRecord(turn, record);
  // Save only this request row to avoid serializing the entire conversation.
  try { deps.saveTurn(session, turn.id); }
  catch (error) { deps.reportError(`앱 동작 기록을 저장하지 못했습니다. ${message(error)}`); }
  deps.changed(session.id);
}
