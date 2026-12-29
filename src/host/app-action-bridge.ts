import type { SettingsAppAction } from '../shared/requests/settings-compare';
import type { TransferAppAction } from '../shared/requests/transfer';
/**
 * Handle app actions in the main process after backend checks and approval.
 * Route each AppActionCall through the same gate and channels as UI requests and return an AppActionReply.
 * Inject functions from main.ts to keep this module independent of Electron and main.ts.
 */
import type { AppActionCall, AppActionChannel, AppActionReply, ScreenCommandArgs, ScreenCommandCall, ScreenCommandResult } from '../shared/app-action-wire';
import { APP_ACTION_CHANNELS, SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_PREVIEW_ARG } from '../shared/app-action-wire';
import { COMMAND_INFO, type CommandId } from '../shared/commands';
import { SCREEN_AI_COMMANDS, type ScreenAiCommand, type ScreenAiCommandId } from '../shared/screen-ai-commands';
import type { SentFrom, SentFromRoot } from '../shared/contracts';
import type { AiReadMark } from '../shared/core-types';
import type { IpcChannel } from '../shared/ipc-channels';
import { BOARD_CHANNELS } from '../shared/requests/boards';
import { turnUserText } from '../backend/handoff';
import { describeReceived, validId } from '../backend/inputs/common';
import { compactRewind } from '../backend/requests/ai-result';
import { NOTE_CHANNELS } from '../shared/requests/notes';
import { APP_SETTING_CHANNELS } from '../shared/requests/app-setting-actions';
import { HISTORY_CHANNELS } from '../shared/requests/history-actions';
import { wire, wireKo, wireOf, type WireText } from '../shared/i18n/wire';
import type { AppActionGateOptions, Origin } from './request-gate';
import { AI_SENDER_FIELD, type RemoteAiSender } from '../shared/core-types';

/** Allow only these UI bridge methods outside the request union for app actions. */
export type AppActionBridgeMethod = 'attachWorkspaceFiles' | 'attachFolderFiles' | 'attachText' | 'searchSessions' | 'sessionTurns';

/** Add sentFrom and appAction to the backend envelope and mark the device origin for remote calls. */
export interface AppActionBackendOptions { sentFrom: SentFrom; appAction: true; remote?: true; remoteBeforePost?: () => void; tempVisible?: true }

export interface AppActionBridgeDeps {
  getQuitting: () => boolean;
  /** Rebuild the root origin using current registry permissions. Return a refusal reason for missing, view-only or participant devices. */
  resolveOrigin: (root: SentFromRoot, callId: string) => Origin | { refused: string; refusedI18n?: WireText };
  /** Enforce pc-only, view-only and participant restrictions for this origin. Throw on denial and allow local windows through. */
  assertChannel: (origin: Origin, channel: string, args: unknown[]) => void;
  /** Use the same main.ts appRequest gate, origin fields and postprocessing as the UI's lair:request. */
  appRequest: (origin: Origin, request: unknown, appAction: AppActionGateOptions) => Promise<unknown>;
  callBackend: (request: unknown, options: AppActionBackendOptions) => Promise<unknown>;
  changesAction: (action: unknown, options: AppActionBackendOptions) => Promise<unknown>;
  projectFilesAction: (action: unknown, options: AppActionBackendOptions) => Promise<unknown>;
  /** Named backend note requests include forAi. Notify all local windows and remote connections on save or deletion. */
  notes: (origin: Origin, request: Record<string, unknown>) => Promise<unknown>;
  /** Backend capture board requests follow the same notification rules as notes. */
  boards: (origin: Origin, request: Record<string, unknown>) => Promise<unknown>;
  /** Named history requests include forAi. Draft saves notify all local windows and remote connections. Shorten only the AI response. */
  history: (origin: Origin, request: Record<string, unknown>) => Promise<unknown>;
  /**
   * Dispatch by kind to existing main process handlers for updates, themes, close behavior, capture shortcuts, diagnostics, old records, screen capture and output paths.
   * Use callerSessionId from the envelope (call.sessionId) for browser tab ownership checks and omitted session IDs. Model arguments cannot set it.
   */
  appSetting: (origin: Origin, request: Record<string, unknown>, callerSessionId: string, callerTurnId: string, signal?: AbortSignal) => Promise<unknown>;
  /**
   * Reuse UI IPC handlers (main.ts remote channel table and fileInputs). App actions rely on session approval without folder picker evidence.
   * BRIDGE_CHANNELS selects the channel. For attachments, append a marker so the backend envelope carries appAction and sentFrom.
   */
  runBridge: (channel: IpcChannel, origin: Origin, args: unknown[], sentFrom: SentFrom, attach: boolean) => Promise<unknown>;
  /** Combine local window options with bridge options. Remote calls also carry a remote flag and registry check (remoteBeforePost). */
  backendOptions: (origin: Origin, sentFrom: SentFrom) => AppActionBackendOptions;
  /**
   * Send to call.pageId alone when specified (reject a missing page with page-gone), otherwise to the front local window.
   * screen-command-wait.ts checks window state, manages pending calls and timeouts, and always resolves with a result.
   * The bridge checks for nonlocal senders before dispatch.
   */
  screenCommand: (call: ScreenCommandCall) => Promise<ScreenCommandResult>;
  /** Send a remote screen command only to the originating connection and await its reply. Always resolve with a result. */
  remoteScreenCommand: (call: ScreenCommandCall, target: RemoteScreenSender) => Promise<ScreenCommandResult>;
  /** Last sending connection for this session and device, including the originating guest page in protocol 31. Return null on a missing entry or device mismatch without substituting another connection. */
  remoteSender: (sessionId: string, deviceId?: string) => RemoteScreenSender | null;
  /** Last local page a user sent from in this session, or undefined for older requests that use the front window. */
  localPage: (sessionId: string) => number | undefined;
  /** Select and call another computer via src/desktop/targets/ai-computer-route.ts. */
  computers: {
    transfer?(owner: string, action: TransferAppAction): Promise<unknown>;
    settings?(owner: string, action: SettingsAppAction): Promise<unknown>;
    /** Page history.list-computers from offset, including supported incoming copy types and settings comparison support per computer. */
    listForAi?(offset: unknown): unknown;
    /** Resolve computer once per request. Omitted or 'local' selects this computer. Require one registered match otherwise and throw with appActionCode for missing or ambiguous names. */
    resolve(computer: unknown): AppActionComputer;
    /** Call the same channel on the registered connection. Use appActionCode for disconnection, version mismatch or unknown outcome. Preserve guest errors and codes for host refusals. */
    call(target: { hostId: string; name: string }, channel: IpcChannel, args: unknown[], mutate: boolean,
      options: { signal: AbortSignal; beforeSend(): void }): Promise<unknown>;
  };
}

/** Resolve computer to this machine or a registered host ID and display name. */
export type AppActionComputer = { local: true } | { local: false; hostId: string; name: string };

/** Route the reply to one remote connection and, if pageId is present, only that guest page (protocol 31). */
export interface RemoteScreenSender { deviceId: string; connectionId: string; doorInstanceId: string; pageId?: number }

const CHANNELS = new Set<string>(APP_ACTION_CHANNELS);
/** Expected shape shown when a conversation or request ID is not the full one. */
const FULL_ID = 'UUID string(36)';
/** Named backend requests require a 'lair:<kind>' effect table entry and dispatch to the matching deps handler. */
type DomainChannel = 'notes' | 'boards' | 'history' | 'app';
const DOMAIN_TABLES: Record<DomainChannel, Record<string, unknown>> = { notes: NOTE_CHANNELS, boards: BOARD_CHANNELS, history: HISTORY_CHANNELS, app: APP_SETTING_CHANNELS };
/** Validate the ID in 'screen.<id>'. The screenCommand implementation checks table membership separately. */
const SCREEN_COMMAND_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Strip gate fields from the body so model arguments cannot supply origin, participant or permission metadata. */
const GATE_FIELDS = new Set(['kind', 'remote', 'tempVisible', 'projection', 'by', 'byDevice', 'byFrom', 'actor', 'sentFrom', 'appAction', 'remoteDevice', 'remoteOutsideOk', 'subscriber', 'forAi', 'liveOnly']);
/**
 * Send the calling session and turn in the envelope via 'ai'. Handlers use this trusted metadata instead of model arguments
 * to identify app actions (schedule-save) and the calling session and turn (schedule-finish).
 * schedule-action charges immediate runs to the calling turn's budget.
 * session-set-parent needs the caller to recheck AI restrictions just before saving and record the actor as 'ai'.
 * relocate-session defers a move until the turn ends when targeting its own session.
 * relocate-project and rename-project defer until completion if the calling turn runs in that project and is the only blocker.
 * set-workspace excludes only the caller when checking for running turns.
 * delegate-direct and delegation-retry cap direct delegation approvals at the caller's permissions and propagate AI origin to result turns.
 * Script task changes record the AI actor in the effect log.
 * respond-approval records the responding AI session in the approval history.
 */
const CALLER_SENT_FROM_KINDS = new Set(['schedule-save', 'schedule-link', 'schedule-finish', 'schedule-action', 'session-set-parent', 'report-to-parent', 'relocate-session', 'relocate-project', 'rename-project', 'set-workspace', 'delegate-direct', 'delegation-retry',
  'task-action-set', 'task-dry-run', 'task-run-retry', 'task-resume', 'task-handoff-show', 'task-wait-answer', 'task-export', 'task-import', 'respond-approval']);

/** Pass results through up to this UTF-8 byte limit. Above it, return only the size. */
const RESULT_PASS_LIMIT = 1024 * 1024;
/** Channel names for remote policy checks. Outside 'request' and 'bridge', prefix the name with 'lair:'. */
const BRIDGE_CHANNELS: Record<AppActionBridgeMethod, IpcChannel> = {
  attachWorkspaceFiles: 'lair:attach-workspace-files', attachFolderFiles: 'lair:attach-folder-files', attachText: 'lair:attach-text',
  searchSessions: 'lair:search-sessions', sessionTurns: 'lair:session-turns',
};
const REMOTE_REFUSAL_CODES = new Set(['view-only', 'pc-only', 'unknown-action', 'registry-blocked', 'not-registered', 'device-expired', 'device-revoked', 'rejected']);
/** Preserve these appActionCode values, messages and wire keys from cross-computer handlers in model results. Map other codes to failed. */
const PASS_CODES: ReadonlySet<string> = new Set<Failure['code']>(['computer-not-found', 'computer-disconnected', 'computer-version-mismatch', 'remote-denied', 'unconfirmed', 'invalid']);
/**
 * Route cross-computer copy actions directly to computers.transfer, bypassing backend requests.
 * Require exactly the TransferAppAction kinds so missing or extra keys cause a type error.
 */
const TRANSFER_APP_KINDS: Readonly<Record<TransferAppAction['kind'], true>> = {
  'transfer-notes-inspect': true, 'transfer-notes': true, 'transfer-boards-inspect': true, 'transfer-boards': true, 'transfer-sessions-inspect': true, 'transfer-sessions': true,
  'transfer-pane-sets-inspect': true, 'transfer-pane-sets': true, 'transfer-folder-inspect': true, 'transfer-folder': true, 'transfer-skills-inspect': true, 'transfer-skills': true,
  'transfer-themes-inspect': true, 'transfer-themes': true,
  'transfer-mcp-inspect': true, 'transfer-mcp': true, 'transfer-undo-copy': true, 'transfer-cancel': true, 'transfer-folder-retarget': true, 'transfer-preview': true, 'transfer-candidates': true,
};
/** These two read methods accept computer and use the same channel on the selected remote connection. */
const COMPUTER_BRIDGE: ReadonlySet<AppActionBridgeMethod> = new Set<AppActionBridgeMethod>(['searchSessions', 'sessionTurns']);

const MESSAGES = {
  closed: '요청 관문이 허용하지 않는 동작입니다.',
  'remote-denied': '이 기기의 권한으로는 할 수 없는 동작입니다.',
  'needs-pick': '폴더 선택이 필요합니다. 화면에서 직접 고르세요.',
  invalid: '앱 동작 호출의 모양이 맞지 않습니다.',
  'screen-no-sender': /* i18n-keep: App action result shown only to the model */ '요청을 보낸 화면을 찾지 못했습니다. 그 화면이 닫혔거나 다시 연결됐습니다.',
} as const;
/** Wire keys for the first four MESSAGES entries let the card use the current UI language. */
const FIXED_WIRE = {
  closed: wire('wireDoor.appAction.closed'),
  'remote-denied': wire('wireDoor.appAction.remoteDenied'),
  'needs-pick': wire('wireDoor.appAction.needsPick'),
  invalid: wire('wireDoor.appAction.invalid'),
} as const;
const FAILED_WIRE = wire('wireDoor.appAction.failed');

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const readRoot = (value: unknown): SentFromRoot | undefined => {
  if (!isRecord(value)) return undefined;
  if (value.via === 'local') return { via: 'local', ...(value.scheduled === true ? { scheduled: true as const } : {}), ...(value.remoteRun === true ? { remoteRun: true as const } : {}) };
  if (value.via === 'remote' && typeof value.deviceId === 'string' && value.deviceId) {
    return { via: 'remote', deviceId: value.deviceId, ...(typeof value.deviceName === 'string' ? { deviceName: value.deviceName } : {}) };
  }
  return undefined;
};

/** Return undefined for invalid senders without assuming local origin. An AI root must be a local or remote user origin. */
const readSentFrom = (value: unknown): SentFrom | undefined => {
  if (isRecord(value) && value.via === 'ai') {
    const root = readRoot(value.root);
    if (!root || typeof value.sessionId !== 'string' || typeof value.turnId !== 'string' || typeof value.chainId !== 'string'
      || typeof value.chainCount !== 'number' || !Number.isInteger(value.chainCount)) return undefined;
    return { via: 'ai', sessionId: value.sessionId, turnId: value.turnId, chainId: value.chainId, chainCount: value.chainCount, root,
      ...(typeof value.sessionTitle === 'string' ? { sessionTitle: value.sessionTitle } : {}) };
  }
  return readRoot(value);
};

/**
 * Use call.sessionId and call.turnId as the sender while preserving the original chain and the user root used for permissions.
 * The backend supplies these IDs from its own session and turn. A user-initiated turn starts with one AI hop.
 * The backend's readSentFrom in app-actions.ts discards AI chains shorter than one hop, so sending zero prevents completion.
 */
const callerSentFrom = (call: AppActionCall): SentFrom => {
  const from = call.sentFrom;
  return { via: 'ai', sessionId: call.sessionId, turnId: call.turnId, chainId: from.via === 'ai' ? from.chainId : call.turnId, chainCount: from.via === 'ai' ? from.chainCount : 1,
    root: from.via === 'ai' ? from.root : from };
};

/** Strip gate fields from model arguments and reject the __proto__ field. */
const withoutGateFields = (args: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(args)) if (!GATE_FIELDS.has(name) && name !== '__proto__') out[name] = value;
  return out;
};

/**
 * Pass through up to 1 MiB and report only the size above that. Only the backend has the redaction registry.
 * Truncating here could expose a secret prefix, so let the backend redact before truncation.
 */
const trimResult = (value: unknown): unknown => {
  // Keep longValue regardless of size. The backend redacts it before serving consecutive 4 KiB pages.
  if (isRecord(value) && Object.hasOwn(value, 'longValue')) return value;
  if (typeof value === 'string') {
    const size = Buffer.byteLength(value, 'utf8');
    return size > RESULT_PASS_LIMIT ? { truncated: true, size } : value;
  }
  if (value !== null && typeof value === 'object') {
    let text: string | undefined;
    try { text = JSON.stringify(value); } catch { return '[결과를 글로 바꾸지 못했습니다]'; }
    if (text !== undefined) {
      const size = Buffer.byteLength(text, 'utf8');
      if (size > RESULT_PASS_LIMIT) return compactRewind(value, RESULT_PASS_LIMIT) ?? { truncated: true, size };
    }
  }
  return value;
};

/** Omit internal bookkeeping from AI reads. Keep user text, answers, status, activity, attachments and output files. */
const LEDGER_TURN_KEYS: ReadonlySet<string> = new Set(['rules', 'checkpoint', 'execution', 'evidence', 'chatRefs', 'handoff', 'context', 'engineModels', 'answerLanguage', 'nativeAgents', 'browser', 'sentFrom', 'merged', 'attemptId', 'engineTurnId']);

/** Replace long activity detail and title fields with detailChars and titleChars. Fetch the full entry by activityId. */
const slimLine = (line: unknown): unknown => {
  if (!isRecord(line)) return line;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(line)) if (!key.endsWith('I18n') && !['noteId', 'startedAt', 'completedAt', 'titleCut', 'asksUser', 'truncated'].includes(key)) rest[key] = value;
  // Omit long values entirely to avoid exposing a secret prefix before backend redaction.
  for (const key of ['detail', 'title']) {
    const value = rest[key];
    if (typeof value === 'string' && value.length > 80) { delete rest[key]; rest[`${key}Chars`] = value.length; }
  }
  return rest;
};

const isPosition = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** Limit items per batch to avoid the 1 MiB cap. The backend may trim the page further to fit. */
const AI_LIST_MAX = 200;

/** Accept either activityOffset or activityId only when turnIds specifies a single turn. */
const activityArgsOk = (body: Record<string, unknown>): boolean => Array.isArray(body.turnIds) && body.turnIds.length === 1
  && (body.activityId === undefined ? isPosition(body.activityOffset) : body.activityOffset === undefined && typeof body.activityId === 'string' && body.activityId !== '');

/** Match history.read-turn prompt and answer text even across computers. The backend redacts before truncation. Return undefined for missing turns or invalid arguments. */
const partResult = (result: unknown, body: Record<string, unknown>): Record<string, unknown> | undefined => {
  const turn = Array.isArray(result) ? result[0] : undefined;
  const { part } = body;
  if (!isRecord(turn)) return undefined;
  const text = part === 'answer' ? turn.reply ?? '' : part === 'prompt' ? turnUserText(turn as unknown as Parameters<typeof turnUserText>[0]) : undefined;
  if (text === undefined) return undefined;
  return { turnId: turn.id, part, status: turn.status, longValue: text };
};

/** Read a page of activity by activityOffset or a full entry by activityId (backend redaction precedes truncation). Return undefined for missing turns or entries. */
const activityResult = (result: unknown, body: Record<string, unknown>): Record<string, unknown> | undefined => {
  const turn = Array.isArray(result) ? result[0] : undefined;
  if (!isRecord(turn)) return undefined;
  const lines = Array.isArray(turn.activity) ? turn.activity : [];
  if (body.activityId !== undefined) {
    const line = lines.find(item => isRecord(item) && item.id === body.activityId);
    return isRecord(line) ? { turnId: turn.id, activityId: line.id, longValue: { title: line.title, detail: line.detail, imagePath: line.imagePath } } : undefined;
  }
  const from = Math.min(body.activityOffset as number, lines.length);
  // If even a compact entry exceeds a page (e.g. a long image path), send just its ID so pagination advances. Read it by activityId.
  const activity = lines.slice(from, from + AI_LIST_MAX).map(slimLine).map(line => (isRecord(line) && jsonBytes(line) > SNAPSHOT_ITEM_BYTES ? { tooLarge: true, id: line.id, kind: line.kind, status: line.status } : line));
  const end = from + activity.length;
  // Specify where to pass nextOffset because activity paging uses a different argument from turn paging.
  return { turnId: turn.id, activity, offset: from, total: lines.length, continueWith: 'activityOffset', ...(end < lines.length ? { nextOffset: end } : {}) };
};

/** Fetch oversized entries separately via item so an entry larger than the page cannot stall pagination. */
const SNAPSHOT_ITEM_BYTES = 2500;
/** Exclude the backend's refresh marker from the index because it is not a readable field. */
const SNAPSHOT_MARKS: ReadonlySet<string> = new Set(['sessionsComplete', 'changeEpoch', 'changeSeq']);
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');

/**
 * For AI request.snapshot reads, omit part to list field names. Page arrays from offset and pass other fields or individual items through
 * longValue so the backend redacts before slicing at the character offset. Return undefined for invalid arguments.
 */
const snapshotPart = (result: unknown, ask: { part: unknown; item: unknown; offset: unknown }): unknown => {
  if (!isRecord(result)) return result;
  const { part, item } = ask;
  if (part === undefined) {
    if (item !== undefined) return undefined;
    return { parts: Object.entries(result).filter(([key, value]) => value !== undefined && !SNAPSHOT_MARKS.has(key))
      .map(([key, value]) => (Array.isArray(value) ? { part: key, count: value.length } : { part: key, bytes: jsonBytes(value) })) };
  }
  if (typeof part !== 'string') return undefined;
  const value = Object.hasOwn(result, part) ? result[part] : undefined;
  if (item !== undefined) {
    return Array.isArray(value) && isPosition(item) && item < value.length ? { part, item, total: value.length, longValue: value[item] } : undefined;
  }
  if (value === undefined) return { part, present: false };
  if (!Array.isArray(value)) return { part, longValue: value };
  const from = Math.min(isPosition(ask.offset) ? ask.offset : 0, value.length);
  const items = value.slice(from, from + AI_LIST_MAX).map((entry, index) => {
    const bytes = jsonBytes(entry);
    return bytes > SNAPSHOT_ITEM_BYTES ? { tooLarge: true, item: from + index, bytes, ...(isRecord(entry) && typeof entry.id === 'string' ? { id: entry.id } : {}) } : entry;
  });
  const end = from + items.length;
  return { part, items, offset: from, total: value.length, ...(end < value.length ? { nextOffset: end } : {}) };
};

/** Page session searches and turn reads from offset. The backend can trim oversized pages and add nextOffset. Preserve unrecognized result shapes. */
const pageBridgeResult = (method: AppActionBridgeMethod, result: unknown, offset: unknown): unknown => {
  const from = typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  // The backend skips offset entries and returns up to 50. Use nextOffset when the page hits the cap (truncated).
  // Older hosts omit skipped and always start at zero. Slice their results locally and stop pagination there.
  if (method === 'searchSessions' && isRecord(result) && Array.isArray(result.sessions) && from > 0 && result.skipped !== from) {
    return { ...result, sessions: result.sessions.slice(from), offset: from, ...(result.truncated === true ? {} : { total: result.sessions.length }) };
  }
  if (method === 'searchSessions' && isRecord(result) && Array.isArray(result.sessions)) { const end = from + result.sessions.length; return { ...result, offset: from, ...(result.truncated === true ? (result.sessions.length > 0 ? { nextOffset: end } : {}) : result.sessions.length > 0 ? { total: end } : {}) }; }
  // Fit each AI turn in 4 KiB by omitting rules, checkpoints, execution records, evidence and raw actions. Keep compact activity details and action names, outcomes and codes.
  const slim = (turn: unknown): unknown => {
    if (!isRecord(turn)) return turn;
    const thin: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(turn)) if (!LEDGER_TURN_KEYS.has(key) && !key.endsWith('I18n')) thin[key] = value;
    const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}…` : text);
    // Limit activity to the first 12 entries within 2.4 KB and report activityTotal so each turn fits a page and pagination advances. Activity titles already include approval commands.
    if (Array.isArray(turn.activity)) {
      let used = 0;
      thin.activity = turn.activity.slice(0, 12).map(slimLine).filter(line => (used += JSON.stringify(line).length) <= 2400);
      if (turn.activity.length > (thin.activity as unknown[]).length) thin.activityTotal = turn.activity.length;
    }
    delete thin.approvals;
    if (Array.isArray(turn.appActions)) thin.appActions = turn.appActions.map(item => isRecord(item) ? { action: item.action, ok: item.ok, ...(item.code !== undefined ? { code: item.code } : {}), summary: item.summary } : item);
    return thin;
  };
  if (method === 'sessionTurns' && Array.isArray(result)) return { turns: result.slice(from).map(slim), offset: from, total: result.length };
  return result;
};


/**
 * For AI request.delegation-change replies, keep IDs, outcomes and text. Drop per-file op records before trimResult so a large operation cannot cost the entire result at 1 MiB.
 * Scheduled changes are pending, so check specifies a read to verify them. The backend uses messageI18n for localized activity. Leave UI lair:request replies unchanged.
 */
const delegationChangeSummary = (body: Record<string, unknown>, result: unknown): unknown => {
  if (!isRecord(result) || typeof result.outcome !== 'string') return result;
  const { sessionId, delegationId } = body;
  const op = isRecord(result.op) ? result.op : undefined;
  const attemptId = op?.attemptId ?? (body.action === 'apply' || body.action === 'schedule-apply' ? body.attemptId : undefined);
  return { sessionId, delegationId, ...(attemptId !== undefined ? { attemptId } : {}), outcome: result.outcome, message: result.message,
    ...(result.messageI18n ? { messageI18n: result.messageI18n } : {}), ...(op ? { opId: op.id } : {}),
    ...(result.outcome === 'scheduled' ? { check: { action: 'history.list-delegations', args: { sessionId, delegationId } } } : {}) };
};

/** Return only attachment IDs, names and sizes from the snapshot. Sending requires the IDs. */
const attachSummary = (sessionId: string, value: unknown): unknown => {
  if (value === null || value === undefined) return { sessionId, attached: false };
  // App action envelopes already receive a compact backend reply ({ ok: true, sessionId, attachments }). Use it unchanged.
  if (isRecord(value) && value.ok === true && Array.isArray(value.attachments)) return value;
  const holder = value as { session?: { pendingAttachments?: unknown }; pendingAttachments?: unknown };
  const list = holder.session?.pendingAttachments ?? holder.pendingAttachments;
  if (!Array.isArray(list)) return { sessionId, attached: true };
  return { sessionId, attachments: list.filter(isRecord).map(item => ({ id: item.id, name: item.name, size: item.size, mode: item.mode })) };
};

/**
 * Extract only the submitted request's status from the other computer's UI snapshot to keep unrelated sessions out of model input.
 * Report started with turnId, queued with queueItemId and queueState, or sent when accepted but placement is unknown.
 * The session exists only on the other computer. Read its state via bridge.sessionTurns {computer} and skip local session summaries.
 */
function remoteSendResult(computer: string, sessionId: string, requestId: string, result: unknown): Record<string, unknown> {
  const base = { ok: true, computer, sessionId, requestId };
  const session = isRecord(result) && isRecord(result.session) ? result.session : undefined;
  if (!session || session.id !== sessionId) return { ...base, status: 'sent' };
  if (Array.isArray(session.turns) && session.turns.some(turn => isRecord(turn) && turn.id === requestId)) return { ...base, status: 'started', turnId: requestId };
  const queued = Array.isArray(session.queue) ? session.queue.find(item => isRecord(item) && item.id === requestId) : undefined;
  if (isRecord(queued)) return { ...base, status: 'queued', queueItemId: requestId, ...(typeof queued.state === 'string' ? { queueState: queued.state } : {}) };
  return { ...base, status: 'sent' };
}

/** Add a lookup ID to unconfirmed or started screen command data. Keep only the ID if oversized because the backend drops oversized data entirely. */
const withCallId = (data: Record<string, unknown> | undefined, callId: string): Record<string, unknown> => {
  const merged = { ...data, callId };
  return Buffer.byteLength(JSON.stringify(merged), 'utf8') <= SCREEN_COMMAND_DATA_MAX_BYTES ? merged : { callId };
};

/** Use generic text on overflow. Truncation here could expose a secret prefix before the backend redacts and truncates. */
const FAILURE_MESSAGE_MAX = 64 * 1024;

type Failure = Extract<AppActionReply, { ok: false }>;

export function createAppActionBridge(deps: AppActionBridgeDeps) {
  /** Default to fixed text and its wire key when message is absent. Only app-generated text carries i18n keys. Forward external text as message alone. */
  const fail = (id: string, code: Failure['code'], message?: string, i18n?: WireText, data?: Record<string, unknown>): Failure => {
    const fixed = message === undefined ? (code in FIXED_WIRE ? FIXED_WIRE[code as keyof typeof FIXED_WIRE] : FAILED_WIRE) : i18n;
    return { id, ok: false, code, message: message ?? (code in MESSAGES ? MESSAGES[code as keyof typeof MESSAGES] : '앱 동작을 실행하지 못했습니다.'), ...(fixed ? { messageI18n: fixed } : {}), ...(data ? { data } : {}) };
  };

  /** Classify errors for the AI in order of precedence. Check gate appActionCode, cross-computer appActionCode with its message and key, remote refusal codes, then failed. */
  const failure = (id: string, error: unknown): Failure => {
    const tagged = error !== null && typeof error === 'object' ? error as { appActionCode?: unknown; code?: unknown; unconfirmed?: unknown } : {};
    if (tagged.appActionCode === 'closed') return fail(id, tagged.appActionCode);
    // A local request that timed out may still finish.
    if (tagged.unconfirmed === true && error instanceof Error) return fail(id, 'unconfirmed', error.message, wireOf(error));
    if (typeof tagged.appActionCode === 'string' && PASS_CODES.has(tagged.appActionCode) && error instanceof Error && error.message.length <= FAILURE_MESSAGE_MAX) {
      return fail(id, tagged.appActionCode as Failure['code'], error.message, wireOf(error));
    }
    // Group gate and credential refusals under remote-denied. Preserve reasons and wire keys to distinguish expiry, changed credentials and unsupported operations.
    if (typeof tagged.code === 'string' && REMOTE_REFUSAL_CODES.has(tagged.code)) {
      return error instanceof Error && error.message.length <= FAILURE_MESSAGE_MAX ? fail(id, 'remote-denied', error.message, wireOf(error)) : fail(id, 'remote-denied');
    }
    const message = error instanceof Error ? error.message : String(error);
    return message.length > FAILURE_MESSAGE_MAX ? fail(id, 'failed') : fail(id, 'failed', message, wireOf(error));
  };

  /**
   * Report rules-conflict on shared rule saves and rollbacks as a version conflict. Read the current version from the error's i18n.args.
   * Return undefined for unrelated calls, other errors or unreadable versions to retain normal failure handling. Desktop, web and phone callers still receive WireError outside this bridge.
   */
  const rulesConflict = (call: AppActionCall, error: unknown): AppActionReply | undefined => {
    if (call.channel !== 'common-rules' || (call.kind !== 'save' && call.kind !== 'resolve')) return undefined;
    if ((error as { code?: unknown } | null | undefined)?.code !== 'rules-conflict') return undefined;
    const { scope, revision } = wireOf(error)?.args ?? {};
    if (typeof scope !== 'string' || typeof revision !== 'number') return undefined;
    return { id: call.id, ok: true, result: { outcome: 'conflict', scope, revision } };
  };

  const cancellableCalls = new Map<string, AbortController>();
  const callComputer = async (call: AppActionCall, target: { hostId: string; name: string }, channel: IpcChannel, args: unknown[], mutate: boolean): Promise<unknown> => {
    const abort = new AbortController();
    cancellableCalls.set(call.id, abort);
    const beforeSend = (): void => {
      abort.signal.throwIfAborted();
      if (deps.getQuitting()) {
        const i18n = wire('wireDoor.appAction.quitting');
        throw Object.assign(new Error(wireKo(i18n)), { i18n });
      }
      // Device permissions can change while waiting for connection or resend confirmation.
      const root = call.sentFrom.via === 'ai' ? call.sentFrom.root : call.sentFrom;
      const origin = deps.resolveOrigin(root, call.id);
      if ('refused' in origin) throw Object.assign(new Error(origin.refused), { appActionCode: 'remote-denied', i18n: origin.refusedI18n });
      deps.assertChannel(origin, channel, args);
    };
    try { return await deps.computers.call(target, channel, args, mutate, { signal: abort.signal, beforeSend }); }
    finally { cancellableCalls.delete(call.id); }
  };

  /**
   * Send request.send to another computer without prompting via the same lair:request channel as a full-access guest user.
   * The destination handles approvals and questions. Reject local attachment IDs. Return unconfirmed on unknown outcomes without resending.
   * Include the AI marker and sending session title in aiSender so the recipient sees the source above the message.
   */
  const sendToComputer = async (call: AppActionCall, target: { hostId: string; name: string }, body: Record<string, unknown>): Promise<unknown> => {
    const { id, sentFrom: from } = call;
    const attachments = body.attachmentIds;
    if (attachments !== undefined && !(Array.isArray(attachments) && attachments.length === 0)) {
      const noAttach = wire('wireDoor.appAction.computerNoAttach');
      return fail(id, 'invalid', wireKo(noAttach), noAttach);
    }
    const { sessionId, requestId, text, requestTitle } = body;
    if (typeof sessionId !== 'string' || typeof requestId !== 'string' || typeof text !== 'string') return fail(id, 'invalid');
    // Short IDs are expanded only for this computer. The other one would refuse them without saying why.
    if (!validId(sessionId)) {
      const shortId = wire('wireWork.aiResult.sessionTurnsArg', { field: 'sessionId', expected: FULL_ID, received: describeReceived(sessionId) });
      return fail(id, 'invalid', wireKo(shortId), shortId);
    }
    const aiSender: RemoteAiSender = from.via === 'ai' ? { sessionId: from.sessionId, sessionTitle: from.sessionTitle } : {};
    const result = await callComputer(call, target, 'lair:request', [{ kind: 'send', sessionId, requestId, text, ...(typeof requestTitle === 'string' ? { requestTitle } : {}), [AI_SENDER_FIELD]: aiSender }], true);
    return remoteSendResult(target.name, sessionId, requestId, result);
  };

  const run = async (call: AppActionCall, origin: Origin): Promise<unknown> => {
    const options = deps.backendOptions(origin, call.sentFrom);
    const args = call.args;
    const body = withoutGateFields(args);
    switch (call.channel as AppActionChannel) {
      case 'request': {
        if (Object.hasOwn(TRANSFER_APP_KINDS, call.kind)) {
          if (!deps.computers.transfer) throw new Error('remote-denied');
          deps.assertChannel(origin, 'lair:request', [{ ...body, kind: call.kind }]);
          return deps.computers.transfer(`ai:${call.sessionId}`, { ...body, kind: call.kind } as TransferAppAction);
        }
        if (call.kind === 'settings-compare' || call.kind === 'settings-apply-from') {
          if (!deps.computers.settings) throw new Error('remote-denied');
          deps.assertChannel(origin, 'lair:request', [{ ...body, kind: call.kind }]);
          return deps.computers.settings(`ai:${call.sessionId}`, { ...body, kind: call.kind } as SettingsAppAction);
        }
        // Remove the AI-only computer field from the send body and route to the selected computer's session.
        const target = call.kind === 'send' ? deps.computers.resolve(body.computer) : undefined;
        if (call.kind === 'send') delete body.computer;
        // Shared list offset is AI-only (generator AI_ONLY_PARAMS). Strip it from the body and paginate the result here.
        // Snapshot part, item and offset are also AI-only. UI and internal snapshot calls bypass this route.
        const snapshotAsk = call.kind === 'snapshot' ? { part: body.part, item: body.item, offset: body.offset } : undefined;
        if (snapshotAsk) { delete body.part; delete body.item; delete body.offset; }
        // Apply UI gate classifications, remote rules and validation. App actions skip folder picker evidence.
        const request = { ...body, kind: call.kind };
        deps.assertChannel(origin, 'lair:request', [request]);
        if (target && !target.local) return sendToComputer(call, target, body);
        const result = await deps.appRequest(origin, request, { sentFrom: CALLER_SENT_FROM_KINDS.has(call.kind) ? callerSentFrom(call) : call.sentFrom });
        if (snapshotAsk) return snapshotPart(result, snapshotAsk) ?? fail(call.id, 'invalid');
        if (call.kind === 'delegation-change') return delegationChangeSummary(body, result);
        return result;
      }
      case 'changes': {
        // Mark only inspection log reads for AI. withoutGateFields already stripped any model-supplied forAi.
        const action = { ...body, kind: call.kind, ...(call.kind === 'read-check-log' ? { forAi: true } : {}) };
        deps.assertChannel(origin, 'lair:changes', [action]);
        return deps.changesAction(action, options);
      }
      case 'project-files': {
        const action = { ...body, kind: call.kind };
        deps.assertChannel(origin, 'lair:project-files', [action]);
        return deps.projectFilesAction(action, options);
      }
      case 'common-rules':
      case 'memory':
      case 'common-memory':
      case 'project-rules': {
        // Paginate rule and memory reads and lists only for AI calls. withoutGateFields already stripped any model-supplied forAi.
        const action = { ...body, kind: call.kind, forAi: true,
          ...((call.channel === 'common-memory' || call.channel === 'common-rules') && (call.kind === 'add' || call.kind === 'edit' || call.kind === 'save')
            ? { aiSource: { sessionId: call.sessionId, turnId: call.turnId } } : {}) };
        deps.assertChannel(origin, `lair:${call.channel}`, [action]);
        return deps.callBackend({ kind: call.channel, action }, options);
      }
      case 'notes':
      case 'boards':
      case 'history':
      case 'app': {
        // Forward named backend requests unchanged except for forAi, set only here. Look up effects and remote rules by 'lair:<kind>'.
        // The gate uses AI-specific grades for remote settings calls and rejects view-only devices and participants.
        const channel = call.channel as DomainChannel;
        if (!Object.prototype.hasOwnProperty.call(DOMAIN_TABLES[channel], `lair:${call.kind}`)) return fail(call.id, 'invalid');
        const request = { ...body, kind: call.kind, forAi: true };
        deps.assertChannel(origin, `lair:${call.kind}`, [request]);
        // The main process lists computers. Prefer copy and settings comparison capabilities from the coordinator, falling back to the basic history list.
        if (channel === 'history' && call.kind === 'list-computers' && deps.computers.listForAi) return deps.computers.listForAi(body.offset);
        // Dispatch only to the channel's handler to keep other domains isolated.
        if (channel === 'notes') return deps.notes(origin, request);
        if (channel === 'boards') return deps.boards(origin, request);
        if (channel === 'history') return deps.history(origin, request);
        if (call.kind === 'remote-answer' && body.allow === true) {
          const abort = new AbortController();
          cancellableCalls.set(call.id, abort);
          try { return await deps.appSetting(origin, request, call.sessionId, call.turnId, abort.signal); }
          finally { cancellableCalls.delete(call.id); }
        }
        return deps.appSetting(origin, request, call.sessionId, call.turnId);
      }
      case 'bridge': {
        if (!Object.prototype.hasOwnProperty.call(BRIDGE_CHANNELS, call.kind)) return fail(call.id, 'invalid');
        const method = call.kind as AppActionBridgeMethod;
        // Session searches and turn reads accept a remote computer. Omit computer or use 'local' for this machine.
        const target = COMPUTER_BRIDGE.has(method) ? deps.computers.resolve(body.computer) : undefined;
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : call.sessionId;
        let list: unknown[];
        if (method === 'attachWorkspaceFiles') list = [sessionId, body.paths];
        else if (method === 'attachFolderFiles') list = [sessionId, body.root, body.paths];
        else if (method === 'attachText') list = [sessionId, body.name, body.text];
        else if (method === 'searchSessions') list = [body.query, typeof body.offset === 'number' && Number.isSafeInteger(body.offset) && body.offset > 0 ? body.offset : 0, { ai: true } satisfies AiReadMark];
        else list = [sessionId, body.turnIds, { ai: true, part: body.part, activityId: body.activityId, activityOffset: body.activityOffset } satisfies AiReadMark];
        const byPart = method === 'sessionTurns' && body.part !== undefined;
        const byActivity = method === 'sessionTurns' && !byPart && (body.activityOffset !== undefined || body.activityId !== undefined);
        // Reject invalid arguments before reading turns or transmitting a remote request.
        const partArgsBad = byPart && (!Array.isArray(body.turnIds) || body.turnIds.length !== 1 || body.activityOffset !== undefined || body.activityId !== undefined);
        // Report only the invalid field and the received type and length. Never echo the value.
        const wrong = (text: WireText): Failure => fail(call.id, 'invalid', wireKo(text), text);
        const badArg = (field: string, expected: string, value: unknown = body[field]): Failure => wrong(wire('wireWork.aiResult.sessionTurnsArg', { field, expected, received: describeReceived(value) }));
        const missing = (field: string): Failure => wrong(wire('wireWork.aiResult.sessionTurnsMissing', { field, received: describeReceived(body[field]) }));
        // An incorrect session ID can also yield empty results, so avoid attributing them solely to turnIds.
        const noTurns = (): Failure => wrong(wire('wireWork.aiResult.sessionTurnsNone', { received: describeReceived(body.turnIds) }));
        const oneTurn = Array.isArray(body.turnIds) && body.turnIds.length === 1;
        if ((partArgsBad || (byActivity && !activityArgsOk(body))) && !oneTurn) return badArg('turnIds', 'array(1)');
        if (partArgsBad) return badArg(body.activityId !== undefined ? 'activityId' : 'activityOffset', 'undefined (with part)');
        if (byActivity && !activityArgsOk(body)) {
          if (body.activityId === undefined) return badArg('activityOffset', 'integer >= 0');
          return body.activityOffset !== undefined ? badArg('activityOffset', 'undefined (with activityId)') : badArg('activityId', 'non-empty string');
        }
        if (byPart && body.part !== 'prompt' && body.part !== 'answer') return badArg('part', '"prompt" | "answer"');
        // Name the bad ID here. The turn read itself only answers that the request is invalid.
        if (method === 'sessionTurns' && !validId(sessionId)) return badArg('sessionId', FULL_ID, sessionId);
        if (method === 'sessionTurns' && Array.isArray(body.turnIds)) {
          const index = body.turnIds.findIndex(id => !validId(id));
          if (index >= 0) return badArg(`turnIds[${index}]`, FULL_ID, body.turnIds[index]);
        }
        const shaped = (value: unknown): unknown => (byPart ? partResult(value, body) ?? noTurns()
          : byActivity ? activityResult(value, body) ?? (body.activityId !== undefined && Array.isArray(value) && value.length > 0 ? missing('activityId') : noTurns()) : pageBridgeResult(method, value, body.offset));
        deps.assertChannel(origin, BRIDGE_CHANNELS[method], list);
        if (target && !target.local) return shaped(await callComputer(call, target, BRIDGE_CHANNELS[method], list, false));
        const attach = method === 'attachWorkspaceFiles' || method === 'attachFolderFiles' || method === 'attachText';
        const result = await deps.runBridge(BRIDGE_CHANNELS[method], origin, list, call.sentFrom, attach);
        return attach ? attachSummary(sessionId, result) : shaped(result);
      }
      case 'screen':
        // handle dispatches screen commands earlier. Reaching this branch means the request is malformed.
        return fail(call.id, 'invalid');
    }
  };

  /**
   * By default, route local screen commands to the sending page or the front window for legacy requests without a page.
   * Route remote commands to the originating connection alone.
   * Reads and views may follow the last remote sender for the calling session because the user may have switched screens.
   * Changes and settings follow the original route so preview and execution share a screen. Phone requests use the local front window. Return an AppActionReply.
   * AI sends (child results, delegation results and AI instructions) use the local front window for all grades, pinned at approval preview, regardless of remembered pages or remote connections.
   */
  const screen = async (call: AppActionCall): Promise<AppActionReply> => {
    const root = call.sentFrom.via === 'ai' ? call.sentFrom.root : call.sentFrom;
    // The backend sends the command kind without 'screen.'. Accept prefixed IDs too.
    const id = call.kind.startsWith('screen.') ? call.kind.slice('screen.'.length) : call.kind;
    if (!SCREEN_COMMAND_ID.test(id)) return fail(call.id, 'invalid');
    // Views use args.sessionId or the caller, with callerOnly always using the caller. Settings and changes require the caller to be visible. Reads pass the caller without pane checks or focus changes.
    const grade = Object.hasOwn(SCREEN_AI_COMMANDS, id) ? SCREEN_AI_COMMANDS[id as ScreenAiCommandId].ai : Object.hasOwn(COMMAND_INFO, id) ? COMMAND_INFO[id as CommandId].ai : undefined;
    // Recheck the remote root in the registry even when following the latest screen. Reject a disabled gateway, revoked device, participant or lack of full access.
    let rootTarget: RemoteScreenSender | undefined;
    // AI sends such as child results, delegation results and AI instructions may have no remembered user screen in the sending session.
    // Route all grades to the front local window and return no-window only if it is absent.
    // Local scheduled runs also lack a sending page. Any remembered page belongs to an earlier user request.
    // Unattended turns containing only delegation or child results lack a user screen even when they inherit the delegating user's origin.
    const aiSent = call.sentFrom.via === 'ai' || (call.sentFrom.via === 'local' && call.sentFrom.scheduled === true) || call.unattended === true;
    // Use the local front window for requests without a user screen and for phones, whose different Lair UI cannot receive these commands.
    // Front-window execution uses local privileges, so remote origins must be full-access owner devices. Pin execution to the approval preview window.
    let frontRoot = root.via === 'local' && aiSent;
    if (root.via === 'remote') {
      const origin = deps.resolveOrigin(root, call.id);
      if ('refused' in origin) return fail(call.id, 'remote-denied', origin.refused, origin.refusedI18n);
      if (origin.kind !== 'remote') return fail(call.id, 'remote-denied');
      // Without a user screen, ignore sender history. A new entry during approval could redirect execution away from the preview window.
      const sender = origin.deviceKind === 'phone' || aiSent ? null : deps.remoteSender(call.sessionId, origin.deviceId);
      if (sender) rootTarget = { deviceId: origin.deviceId, connectionId: sender.connectionId, doorInstanceId: sender.doorInstanceId, ...(sender.pageId !== undefined ? { pageId: sender.pageId } : {}) };
      else if (origin.deviceKind === 'phone' || aiSent) {
        if (origin.permission !== 'full') return fail(call.id, 'remote-denied');
        frontRoot = true;
      }
    }
    // Resolve interrupted calls directly from pending state in the main process via screenCommand. The wait handler never forwards this lookup to a screen.
    if (id === 'call-result') {
      const asked = call.args.callId;
      if (typeof asked !== 'string' || !asked || asked.length > SCREEN_AI_COMMANDS['call-result'].args.callId.max) return fail(call.id, 'invalid');
      const found = await deps.screenCommand({ callId: call.id, command: id, sessionId: call.sessionId, args: { callId: asked } });
      return found.ok ? { id: call.id, ok: true, result: found } : fail(call.id, found.code, found.message, found.messageI18n);
    }
    // Use the local sending page for user requests. Legacy requests without page IDs use the front window.
    const rootPage = root.via === 'local' && !aiSent ? deps.localPage(call.sessionId) : undefined;
    // A local send clears the calling session's remote entry, so any remaining entry identifies the last remote user screen.
    // Recheck that device in the registry. Revert to the original route for phones or denied devices.
    // Changes and settings without a user screen stay pinned to the front window because the last connection may change during approval.
    let remoteTarget: RemoteScreenSender | undefined;
    // Without a user screen, keep reads and views on the same local computer as changes and settings. Ignore the last remote connection.
    // Otherwise sidebar, file collection and review reads could target a different machine, and theme-read targetId would always yield target-changed.
    // Pane-dependent views could also miss the window that opened the pane. Select the local front window per call, pinning only preview and execution together.
    const last = !aiSent && (grade === 'view' || grade === 'read') ? deps.remoteSender(call.sessionId) : null;
    if (last) {
      const origin = deps.resolveOrigin({ via: 'remote', deviceId: last.deviceId }, call.id);
      if (!('refused' in origin) && origin.kind === 'remote' && origin.deviceKind !== 'phone') {
        remoteTarget = { deviceId: origin.deviceId, connectionId: last.connectionId, doorInstanceId: last.doorInstanceId, ...(last.pageId !== undefined ? { pageId: last.pageId } : {}) };
      }
    }
    const viaLast = remoteTarget !== undefined;
    if (!remoteTarget && root.via === 'remote' && !frontRoot) {
      if (!rootTarget) return fail(call.id, 'no-window', MESSAGES['screen-no-sender'], wire('wireDoor.appAction.screenNoSender'));
      remoteTarget = rootTarget;
    }
    const { sessionId: targetId, [SCREEN_PREVIEW_ARG]: previewMark, ...rest } = call.args;
    const args: ScreenCommandArgs = previewMark === true ? { [SCREEN_PREVIEW_ARG]: true } : {};
    for (const [key, value] of Object.entries(rest)) {
      if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) args[key] = value;
    }
    const callerOnly = Object.hasOwn(SCREEN_AI_COMMANDS, id) && (SCREEN_AI_COMMANDS[id as ScreenAiCommandId] as ScreenAiCommand).callerOnly === true;
    const sessionId = grade === 'view' && !callerOnly && typeof targetId === 'string' && targetId ? targetId : call.sessionId;
    let result: ScreenCommandResult;
    try {
      const screenCall: ScreenCommandCall = { callId: call.id, command: id, ...(sessionId ? { sessionId } : {}), ...(sessionId !== call.sessionId ? { callerSessionId: call.sessionId } : {}), ...(Object.keys(args).length ? { args } : {}) };
      // Only local calls carry the local page ID. Remote connections have their own guest page IDs. Reject a missing page without redirecting to the front window.
      // Phones and requests without a user screen lack a sending page. When the reserved preview argument is true, remember the front window by preview call ID.
      // Execution has a separate call ID and passes the preview ID in the reserved argument to target only that window.
      const localCall: ScreenCommandCall = rootPage !== undefined ? { ...screenCall, pageId: rootPage }
        : frontRoot && previewMark === true ? { ...screenCall, pinKey: call.id }
        : frontRoot && typeof previewMark === 'string' ? { ...screenCall, pinKey: previewMark, pinOnly: true } : screenCall;
      result = await (remoteTarget ? deps.remoteScreenCommand(screenCall, remoteTarget) : deps.screenCommand(localCall));
      // If the last remote connection was unreachable, the command never ran. Retry once on the original screen.
      // If the remote page closed, retry only on a known local sending page. Never redirect to the front window in that case.
      if (viaLast && !result.ok && result.code === 'no-window' && (result.reason !== 'page-gone' || rootPage !== undefined)) {
        if (root.via === 'local') result = await deps.screenCommand(localCall);
        else if (frontRoot) {
          // Phone permissions may have changed while awaiting a remote reply. Recheck the registry before using the front window.
          const again = deps.resolveOrigin(root, call.id);
          if ('refused' in again) return fail(call.id, 'remote-denied', again.refused, again.refusedI18n);
          if (again.kind !== 'remote' || again.permission !== 'full') return fail(call.id, 'remote-denied');
          result = await deps.screenCommand(localCall);
        }
        else if (rootTarget && rootTarget.connectionId !== remoteTarget?.connectionId) result = await deps.remoteScreenCommand(screenCall, rootTarget);
      }
    } catch (error) {
      return failure(call.id, error);
    }
    // Include the call ID for changes that have only started, such as switching computers, so screen.call-result can retrieve the final outcome.
    if (result.ok) return { id: call.id, ok: true, result: result.status === 'started' && grade !== 'read' ? { ...result, data: withCallId(result.data, call.id) } : result };
    const data = result.code === 'unconfirmed' && grade !== 'read' && previewMark !== true ? withCallId(result.data, call.id) : result.data;
    return fail(call.id, result.code, result.message, result.messageI18n, data);
  };

  const handle = async (message: unknown): Promise<AppActionReply> => {
    const id = isRecord(message) && typeof message.id === 'string' ? message.id : '';
    if (!isRecord(message) || !id) return fail(id, 'invalid');
    const sentFrom = readSentFrom(message.sentFrom);
    if (typeof message.channel !== 'string' || !CHANNELS.has(message.channel) || typeof message.kind !== 'string' || !message.kind || message.kind.length > 100
      || !isRecord(message.args) || !sentFrom || typeof message.sessionId !== 'string' || typeof message.turnId !== 'string') return fail(id, 'invalid');
    if (deps.getQuitting()) return fail(id, 'failed', '앱이 종료 중이라 실행하지 않았습니다.', wire('wireDoor.appAction.quitting'));
    const call: AppActionCall = { id, sessionId: message.sessionId, turnId: message.turnId, channel: message.channel as AppActionChannel,
      kind: message.kind, args: message.args, sentFrom, ...(message.unattended === true ? { unattended: true as const } : {}) };
    if (call.channel === 'screen') return screen(call);
    // Authorize AI sends against the chain's user root. Resolve current registry permissions instead of trusting the call.
    const root = sentFrom.via === 'ai' ? sentFrom.root : sentFrom;
    const origin = deps.resolveOrigin(root, id);
    if ('refused' in origin) return fail(id, 'remote-denied', origin.refused, origin.refusedI18n);
    try {
      const result = await run(call, origin);
      // Preserve failures returned directly by run, such as missing selections or malformed requests.
      if (isRecord(result) && result.ok === false && typeof result.code === 'string' && result.id === id) return result as unknown as Failure;
      return { id, ok: true, result: trimResult(result) };
    } catch (error) {
      return rulesConflict(call, error) ?? failure(id, error);
    }
  };

  function handleMessage(message: { kind: string; id?: string; call?: unknown }, reply: (result: AppActionReply) => void): void {
    if (message.kind === 'app-action-cancel') {
      if (message.id) cancellableCalls.get(message.id)?.abort();
    } else {
      void handle(message.call).then(reply);
    }
  }

  return { handle, handleMessage };
}
