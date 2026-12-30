import { type HostPickPurpose, type SentFrom } from '../shared/contracts';
import { AI_SENDER_FIELD, REMOTE_AI_TITLE_MAX, type RemoteAiSender } from '../shared/core-types';
import { REMOTE_BROWSER_VIEW_ACTIONS } from '../logic/remote-browser-actions';
import { guestPageNumberOf } from './guest-page-number';
import type { RegistryAuthContext } from '../remote/shared';
import type { IpcChannel } from '../shared/ipc-channels';
import { REMOTE_APP_COMMAND_REPLY, type RemoteRequestChannel } from '../shared/remote-channels';
import { LEGACY_LOCAL_ANSWER } from '../logic/answered-source';
import type { AnsweredFrom, AnswerOriginMark } from '../shared/approval';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { SESSION_EDIT_KINDS } from '../shared/change-stamp';
import { REQUEST_POLICY, type RequestPolicy } from '../shared/request-policy';
import { changesRaisedToChange, requestRaisedToChange } from '../logic/request-raise';
import { NOTE_CHANNELS } from '../shared/requests/notes';
import { BOARD_CHANNELS, BOARD_THUMB_CHANNELS } from '../shared/requests/boards';
import { APP_SETTING_CHANNELS, CAPTURE_APP_CHANNELS, OUTPUT_APP_CHANNELS, RESTORE_LEFTOVER_CHANNELS } from '../shared/requests/app-setting-actions';
import { HISTORY_CHANNELS } from '../shared/requests/history-actions';
import type { ArchiveView } from '../shared/requests/archive';
import { HOST_ADMIN_ACTIONS, type HostAdminKind } from '../shared/host-admin';

/** Request origins and gate refusals. */
/** Let deps construct the error and preserve its message when adding the i18n wire key. */
function gateRefusal(deps: { remoteRefusal: (code: string, message: string, detail?: unknown) => Error }, code: string, i18n: WireText, message: string): Error {
  return Object.assign(deps.remoteRefusal(code, message), { i18n });
}

export type Origin = {
  kind: 'window';
  /** Only window IPC lair:request supplies the local page ID. AI screen commands target that page, falling back to the front window for older requests without IDs. */
  pageId?: number;
} | {
  kind: 'remote';
  deviceId: string;
  deviceName: string;
  permission: 'full' | 'view-only';
  deviceKind: 'phone' | 'desktop';
  ctx: RegistryAuthContext;
  doorInstanceId: string;
  /** The gateway assigns this ID per connection. Devices cannot supply it and requests without a connection omit it. */
  connectionId?: string;
  /** Originating guest page ID from protocol 31. The gate extracts originPage from lair:request. Older requests omit it. */
  pageId?: number;
  requestId: string;
  accept: () => void;
  /** Temporary sessions require full access, a non-participant, a non-phone device and remote-temp support. The gateway sets this per connection and the gate rechecks it independently of client input. */
  tempVisible?: true;
};

export type PickPurpose = HostPickPurpose | 'trust';
export type Group = 'view' | 'change' | 'read-mark' | 'pc-look';

// browser-capture is a view and browser-stop defaults to a change. View-only guests can capture, and full-access guests can also stop the browser.
// Derive classifications once at module load from src/shared/request-policy.ts.
const kindsWhere = (pick: (policy: RequestPolicy) => boolean): Set<string> => new Set(Object.entries(REQUEST_POLICY).filter(([, policy]) => pick(policy)).map(([kind]) => kind));
export const VIEW_KINDS = kindsWhere(policy => policy.access === 'view');
export const READ_MARK_KINDS = kindsWhere(policy => policy.access === 'read-mark');
export const INTERNAL_READ_CHANNELS = new Set(['remote:last-restore', 'lair:terminal-list', 'lair:terminal-status', 'remote:pc-presence']);

// The general gate accepts direct table entries plus the internal requests below. participant-key has a dedicated route.
// board-add-image is outside AppRequest and its table. Only the gateway can submit it when finalizing a board upload. It blocks direct device calls.
// The same applies to board-add-clip (purpose 'board', part 'clip') and source-add-upload (purpose 'source').
const INTERNAL_APP_COMMAND_KINDS = ['board-add-image', 'board-add-clip', 'source-add-upload'];
const ALLOWED_APP_COMMAND_KINDS = kindsWhere(policy => policy.direct);
for (const kind of INTERNAL_APP_COMMAND_KINDS) ALLOWED_APP_COMMAND_KINDS.add(kind);

/** For requests that create turns, the gate derives sentFrom from the origin and adds it to the envelope. */
// Plan approval, queue edits, queue restarts and branch creation also carry the window or remote origin.
const SENT_FROM_KINDS = kindsWhere(policy => policy.sentFrom);

/** Always extract and remove aiSender. Use it only on remote sends. Ignore malformed display titles without rejecting the request. */
const takeAiSender = (candidate: Record<string, unknown>): RemoteAiSender | undefined => {
  const value = candidate[AI_SENDER_FIELD];
  delete candidate[AI_SENDER_FIELD];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const title = (value as { sessionTitle?: unknown }).sessionTitle;
  const clipped = typeof title === 'string' ? title.trim().slice(0, REMOTE_AI_TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '') : '';
  const sessionId = (value as { sessionId?: unknown }).sessionId;
  return { ...(clipped ? { sessionTitle: clipped } : {}), ...(typeof sessionId === 'string' && /^[\w-]{1,120}$/.test(sessionId) ? { sessionId } : {}) };
};

/**
 * Options for UI requests issued by the AI through app tools in a session.
 * Like other changes, these requests follow the session's approval mode
 * and approval card flow without requiring evidence of folder selection.
 */
export interface AppActionGateOptions {
  sentFrom: SentFrom;
}

/** Registered project and session ID format, matching identifier in src/backend/requests/common.ts. */
const PROJECT_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
function checkSessionProject(candidate: { kind?: unknown } | null) {
  // Limit project membership requests to the target session ID and a project ID (string or null). The backend rejects unknown IDs.
  if (candidate?.kind === 'set-session-project') {
    const fields = candidate as { sessionId?: unknown; projectId?: unknown };
    if (Object.keys(candidate).some(key => key !== 'kind' && key !== 'sessionId' && key !== 'projectId')
      || typeof fields.sessionId !== 'string' || !PROJECT_ID.test(fields.sessionId) || (fields.projectId !== null && !(typeof fields.projectId === 'string' && PROJECT_ID.test(fields.projectId)))) {
      throw new WireError(wire('wireDoor.gate.projectShape'));
    }
  }
}

type GroupSpec = Group | ((args: unknown[]) => Group);
type RemoteChannelKey = IpcChannel | RemoteRequestChannel;

const kindOfAction = (action: unknown): string => String((action as { kind?: unknown } | null)?.kind ?? '');
/** Resuming an external terminal engine session reads private local history, so even a view requires full remote access. */
const ENGINE_IMPORT_KINDS = new Set(['engine-import-sources', 'engine-import-list', 'engine-import-open']);
/** The four work discovery requests read the same external history (folders, counts and branches) and share outsideRecordsRefused with engine-import. */
const MIGRATE_KINDS = new Set([
  'migrate-scan-start', 'migrate-scan-read', 'migrate-scan-continue', 'migrate-scan-cancel',
  'migrate-scan-main', 'migrate-work-threads', 'migrate-work-checkup', 'migrate-work-rule', 'migrate-work-run', 'migrate-first-work', 'migrate-suggest-add', 'migrate-run-read', 'migrate-run-cancel', 'migrate-history',
  'migrate-mcp-scan', 'migrate-mcp-import', 'migrate-rules-scan', 'migrate-rules-preview', 'migrate-rules-apply',
  'migrate-memory-scan', 'migrate-memory-paste', 'migrate-memory-apply',
  'migrate-archive-sources', 'migrate-archive-conversations', 'migrate-archive-read', 'migrate-archive-import', 'migrate-archive-resume', 'migrate-archive-delete', 'migrate-archive-stop',
  'migrate-undo-preview', 'migrate-undo-run',
  'import-summary-preview', 'import-summary-start', 'import-summary-decide',
  'import-card-folder',
]);
/** View-only and participant devices cannot read external history. */
const outsideRecordsRefused = (origin: Origin & { kind: 'remote' }): boolean => origin.permission !== 'full';

export function classifyAppRequestKind(kind: string): Group {
  return VIEW_KINDS.has(kind) ? 'view' : READ_MARK_KINDS.has(kind) ? 'read-mark' : 'change';
}

export function readAction(action: unknown): Group {
  // check-ignored only reads Git ignore status for display.
  // read-git-settings is a view by prefix. The pattern below leaves git-settings-author, git-settings-gh, git-settings-install and git-settings-gh-link as changes. Full access permits installation and linking, but the participant allowlist excludes them.
  const kind = String((action as { kind?: unknown })?.kind ?? '');
  // Listing scripts, checking terminal paths and previewing replacements are reads. Applying replacements is a change.
  if (kind === 'scripts' || kind === 'exists') return 'view';
  if (kind === 'replace' && (action as { mode?: unknown }).mode === 'preview') return 'view';
  return /^(list|read|get|search|tree|locate|find|status|preview|quick|open)/.test(kind) || kind === 'check-ignored' ? 'view' : 'change';
}

/** Map AI action effects to remote grades here. Reads use the supplied view grade and writes use change. The table describes only effects. */
const gradesOf = <T extends Record<string, 'view' | 'change'>>(table: T, view: Group): { [K in keyof T]: Group } =>
  Object.fromEntries(Object.entries(table).map(([channel, effect]) => [channel, effect === 'view' ? view : 'change'])) as { [K in keyof T]: Group };

const REMOTE_CHANNEL_GROUPS: Record<string, GroupSpec> = {
  // src/logic/request-raise.ts handles argument-dependent changes such as refresh on skills-list.
  'lair:request': ([request]) => {
    const candidate = request as { kind?: unknown } | null;
    if (requestRaisedToChange(request)) return 'change';
    return classifyAppRequestKind(String(candidate?.kind ?? ''));
  },
  // Notes and capture boards use src/shared/requests. The participant allowlist excludes the owner's private notes and the app-wide board.
  // Adding images goes through the upload route (purpose 'board') outside the table.
  ...NOTE_CHANNELS,
  ...BOARD_CHANNELS,
  ...BOARD_THUMB_CHANNELS,
  // Draft saves, history reads, file lists, unused copy removal and post-restore history use the same tables as AI action effects.
  // Expanding APP_SETTING_CHANNELS here would expose update status, shortcuts and close behavior to remote users.
  // Only AI app actions map these settings to remote grades through AI_APP_CHANNEL_GRADES below.
  // Of seven capture and recording actions, listing screens and windows requires pc-look. The rest are changes, as are save, copy, print, import, backup, delete and disabling remote access. Import preview is a view.
  // Devices cannot call these channels directly because lookupChannel has no handlers for them. Only assertAppActionChannel uses them to classify remote AI actions.
  ...gradesOf(CAPTURE_APP_CHANNELS, 'pc-look'),
  ...gradesOf(OUTPUT_APP_CHANNELS, 'view'),
  // Import preview reads host folders, so override its view effect with pc-look after spreading the table.
  ...{ 'lair:records-import-inspect': 'pc-look' as Group, 'lair:records-result': 'pc-look' as Group, 'lair:records-restore-inspect': 'pc-look' as Group },
  ...HISTORY_CHANNELS,
  ...RESTORE_LEFTOVER_CHANNELS,
  'lair:session-turns': 'view',
  'lair:read-rule-file': 'view',
  'lair:write-rule-file': 'change',
  'lair:common-rules': ([action]) => readAction(action),
  'lair:memory': ([action]) => readAction(action),
  'lair:common-memory': ([action]) => readAction(action),
  'lair:project-rules': ([action]) => readAction(action),
  'lair:project-files': ([action]) => readAction(action),
  'lair:changes': ([action]) => (changesRaisedToChange(action) ? 'change' : readAction(action)),
  'lair:search-sessions': 'view',
  // Diagnostics are AI reads but require pc-look remotely, so keep a gate-specific entry.
  'lair:build-diagnostics': 'pc-look',
  'lair:list-workspace-files': 'view',
  'lair:attach-text': 'change',
  'lair:preview-file': 'view',
  'lair:file-thumbnail': 'view',
  'lair:file-media': 'view',
  'remote:file-info': 'view',
  'remote:speech': ([request]) => ((request as { kind?: unknown } | undefined)?.kind === 'status' ? 'view' : 'change'),
  'internal:dictation': 'change',
  'lair:file-canvas': 'view',
  'lair:canvas-internet': 'view',
  'internal:canvas-source': 'view',
  'internal:file-source': 'view',
  'internal:commit-upload': 'change',
  'remote:export-session': 'view',
  'remote:export-delegation': 'view',
  'remote:export-note': 'view',
  'remote:export-browser-record': 'view',
  // View-only devices may list host editor names. The UI disables the entries.
  'remote:editors': 'view',
  // Launching a host editor is a change.
  'remote:open-in-editor': 'change',
  // Downloading a version copy requires read access, like exporting a session.
  'remote:version-copy': 'view',
  // Classify guest host settings via src/shared/host-admin.ts. Unknown actions default to change and the handler rejects them. Participants have no access.
  'remote:host-admin': ([action]) => { const kind = kindOfAction(action); return Object.prototype.hasOwnProperty.call(HOST_ADMIN_ACTIONS, kind) && HOST_ADMIN_ACTIONS[kind as HostAdminKind] === 'view' ? 'view' : 'change'; },
  'remote:screen-settings': ([value]) => ((value as { kind?: unknown } | undefined)?.kind === 'set' ? 'change' : 'view'),
  'remote:save-file': 'change',
  'remote:export-session-to': 'change',
  'remote:save-diagnostics': 'change',
  'remote:attach-pc-files': 'change',
  'remote:logs': 'pc-look',
  'remote:restart': 'change',
  // Only checking host app update status is a view. All other update operations are changes.
  'remote:update': ([request]) => ((request as { action?: unknown } | undefined)?.action === 'status' ? 'view' : 'change'),
  'remote:update-apply': 'change',
  // Remote browser views cover only tab lists, images, console output, candidates and ending the view. All other actions are changes. Participants are excluded.
  'remote:browser': ([request]) => (REMOTE_BROWSER_VIEW_ACTIONS.has(String((request as { action?: unknown } | undefined)?.action)) ? 'view' : 'change'),
  'remote:backup': 'change',
  'remote:restore-inspect': 'change',
  'remote:restore': 'change',
  'remote:last-restore': 'view',
  'remote:import-inspect': 'change',
  'remote:import-run': 'change',
  'remote:browse': 'pc-look',
  'remote:pick': 'change',
  'lair:watch-workspace': 'view',
  'lair:watch-file': 'view',
  'lair:attach-workspace-files': 'change',
  // Listing other folders requires pc-look like host browsing. Attaching is a change. Participants are excluded.
  'lair:list-folder': 'pc-look',
  'lair:attach-folder-files': 'change',
  'lair:terminal-shells': 'view',
  'lair:terminal-list': 'view',
  'lair:terminal-status': 'view',
  'remote:pc-presence': 'view',
  // The guest main process fetches staged theme assets internally. Editing themes requires full access and the handler rejects participants.
  'remote:theme-asset-read': 'change',
  // Authenticated web devices can read host themes, including a snapshot based on the viewer's active theme. The handler rejects participants.
  'remote:theme-read': 'view',
  // Selecting, creating, editing or deleting themes requires a trusted web device with settings access. The handler rejects participants.
  'remote:theme-transfer': 'change',
  'remote:theme-request': 'change',
  'remote:theme-package': 'change',
  // Screen command replies request no changes. Match the pending device, connection and gateway instance on receipt. Participants are excluded.
  [REMOTE_APP_COMMAND_REPLY]: 'view',
  'lair:terminal-command': 'view',
  'lair:terminal-create': 'change',
  'lair:terminal-kill': 'change',
} satisfies Record<RemoteRequestChannel, GroupSpec> & Partial<Record<RemoteChannelKey, GroupSpec>>;

/** Build remote grades for settings once at module load. AI actions consult these only for channels absent from REMOTE_CHANNEL_GROUPS. */
const AI_APP_CHANNEL_GRADES: Record<string, Group> = gradesOf(APP_SETTING_CHANNELS, 'view');

type RemoteOrigin = Origin & { kind: 'remote' };
/** Both remote:speech and AI actions restrict remote speech model changes and tests to phones and trusted web devices. Desktop guests use their own models. */
export const speechModelOwner = (origin: RemoteOrigin): boolean => origin.deviceKind === 'phone' || origin.ctx.webTrusted === true;
/**
 * Even with full access, allow these AI actions only when the predicate permits the device to perform the equivalent user action.
 * Unlisted actions follow the grades above. Only pushEnabled is supported because remote:host-admin does not forward sleep prevention.
 */
const AI_APP_REMOTE_ONLY_IF: Record<string, (origin: RemoteOrigin, request: unknown) => boolean> = {
  'lair:dictation-model-download': speechModelOwner,
  'lair:dictation-model-delete': speechModelOwner,
  'lair:dictation-model-cancel': speechModelOwner,
  'lair:dictation-model-select': speechModelOwner,
  'lair:dictation-model-test': speechModelOwner,
  'lair:dictation-settings': speechModelOwner,
  'lair:remote-host-options': (_origin, request) => (request as { preventSleep?: unknown } | undefined)?.preventSleep === undefined,
  'lair:remote-check': () => false,
  'lair:remote-host-forget': () => false,
  'lair:remote-ssh-public-key': () => false,
  'lair:remote-ssh-key-create': () => false,
  'lair:remote-open-permission-settings': () => false,
  // Like direct phone controls, enabling remote access is pc-only (src/remote/phone.ts). Block remote calls to avoid recording them as host window actions.
  'lair:remote-enable': () => false,
};

export function channelGroup(channel: string, args: unknown[]): Group | undefined {
  if (!Object.prototype.hasOwnProperty.call(REMOTE_CHANNEL_GROUPS, channel)) return undefined;
  const spec = REMOTE_CHANNEL_GROUPS[channel];
  return typeof spec === 'function' ? spec(args) : spec;
}

export function isRegisteredRemoteChannel(channel: string): boolean {
  return Object.prototype.hasOwnProperty.call(REMOTE_CHANNEL_GROUPS, channel);
}

export interface RemoteDoorEpoch {
  doorInstanceId: string;
  registryEpoch: number;
  cleanupBarrier: { cleanupId: string; staleEpoch: number } | null;
  cleanupDone: Set<string>;
}

export interface RemoteRequestFromDoor {
  id: string;
  deviceId: string;
  deviceName: string;
  permission: 'full' | 'view-only';
  deviceKind: 'phone' | 'desktop';
  channel: string;
  args: unknown[];
  registryEpoch: number;
  doorInstanceId: string;
  requestInstanceId: string;
  ctx: RegistryAuthContext;
  /** Gateway-assigned ID of the connection that sent this request. */
  connectionId?: string;
  /** The gateway derives temporary session support from advertised capabilities. Defaults to false. */
  tempVisible?: true;
}

type Snapshot = { workspace: { path: string | null; suggestedPath?: string | null }; projects: Array<{ id: string; path: string; folders?: Array<{ path: string }> }>; sessions: Array<{ projectPath: string }>;
  folders: Array<{ id: string; path?: string }> };

export interface RequestGateDeps {
  getQuitting: () => boolean;
  getRemoteTransition: () => boolean;
  getBackendFailure: () => string | null | undefined;
  /** Only the gate and app action bridge set sentFrom and appAction on the envelope. Keep both out of the request body. */
  callBackend: (request: unknown, options?: { remoteBeforePost?: () => void; remote?: true; tempVisible?: true; sentFrom?: SentFrom; appAction?: true }) => Promise<unknown>;
  remoteRefusal: (code: string, message: string, detail?: unknown) => Error;
  assertRemoteRegistryContext: (ctx: RegistryAuthContext, doorInstanceId?: string, options?: { channel?: string; allowInternalRead?: boolean }) => void;
  picked: (origin: Origin, path: string, purpose: PickPurpose) => boolean;
  getSelectedFolders: () => Iterable<string>;
  insideFolder: (path: string, folder: string) => boolean;
  workspaceOrProjectFolder: (path: string) => Promise<boolean>;
  getRemoteDoorInstanceId: () => string;
  doorEpochState: (instanceId?: string) => RemoteDoorEpoch | null;
  isInternalReadContext: (ctx: RegistryAuthContext) => boolean;
  lookupChannel: (channel: string) => { run: (origin: Origin, args: unknown[]) => Promise<unknown> } | undefined;
}

/** Cap remembered senders and evict the oldest first without a timer. */
const SENDERS_MAX = 256;
type RemoteSender = { deviceId: string; connectionId: string; doorInstanceId: string; pageId?: number };

export function createRequestGate(deps: RequestGateDeps) {
  /** Map session IDs to the last remote connection to send a request. Use Map insertion order for eviction. */
  const senders = new Map<string, RemoteSender>();
  const rememberSender = (sessionId: string, origin: Origin & { kind: 'remote' }): void => {
    if (!origin.connectionId) return;
    senders.delete(sessionId);
    senders.set(sessionId, { deviceId: origin.deviceId, connectionId: origin.connectionId, doorInstanceId: origin.doorInstanceId, ...(origin.pageId !== undefined ? { pageId: origin.pageId } : {}) });
    while (senders.size > SENDERS_MAX) {
      const oldest = senders.keys().next();
      if (oldest.done) break;
      senders.delete(oldest.value);
    }
  };
  /** Return the latest remote sender for the session. If a device ID is given, return null on mismatch to avoid selecting another device's connection. */
  const remoteSender = (sessionId: string, deviceId?: string): RemoteSender | null => {
    const found = senders.get(sessionId);
    if (!found) return null;
    if (deviceId !== undefined && found.deviceId !== deviceId) return null;
    return { deviceId: found.deviceId, connectionId: found.connectionId, doorInstanceId: found.doorInstanceId, ...(found.pageId !== undefined ? { pageId: found.pageId } : {}) };
  };
  /**
   * Track the last local page from which a user sent a request per session, mirroring pageId in remote senders.
   * Clear it for requests without a page ID to preserve front-window routing. Use the same limit and oldest-first eviction as senders.
   */
  const localPages = new Map<string, number>();
  const rememberLocalPage = (sessionId: string, pageId: number | undefined): void => {
    localPages.delete(sessionId);
    if (pageId === undefined) return;
    localPages.set(sessionId, pageId);
    while (localPages.size > SENDERS_MAX) {
      const oldest = localPages.keys().next();
      if (oldest.done) break;
      localPages.delete(oldest.value);
    }
  };
  /** Last local page from which a user sent a request to this session, or undefined for legacy front-window routing. */
  const localPage = (sessionId: string): number | undefined => localPages.get(sessionId);
  const appRequest = async (origin: Origin, request: unknown, appAction?: AppActionGateOptions): Promise<unknown> => {
    if (deps.getQuitting()) throw new WireError(wire('wireDoor.gate.quitting'), '종료를 준비하고 있어. 잠시 기다려 줘.');
    const candidate = request as { kind?: unknown; projectPath?: unknown; path?: unknown; action?: unknown } | null;
    // Sender metadata belongs only on the envelope. Always strip untrusted values from window and device request bodies.
    if (candidate && typeof candidate === 'object') delete (candidate as { sentFrom?: unknown }).sentFrom;
    // Accept AI sender metadata only on sends from another desktop Lair app. Strip it elsewhere so phone and web messages cannot become reports to a parent session.
    const aiSender = candidate && typeof candidate === 'object' ? takeAiSender(candidate as Record<string, unknown>) : undefined;
    // App actions rely on session approval and approval cards, so they bypass folder picker checks.
    // For add-project, approval covers trust and broad scope confirmations. Fill trust and broad for app actions and preserve UI values for user requests.
    if (appAction && candidate?.kind === 'add-project') Object.assign(candidate, { trust: true, broad: true });
    const pickedBy = (path: string, purpose: PickPurpose): boolean => appAction !== undefined || deps.picked(origin, path, purpose);
    // Read a snapshot to check exceptions. pickedBy accepts string paths for app actions, so only malformed non-string paths for set-workspace or initial trust reach the same checks as user requests.
    const readState = async (): Promise<{
      workspace: string | null; suggestedPath: string | null | undefined; projects: string[]; sessionFolders: string[]; folders: Array<{ id: string; path?: string }>;
    }> => {
      const state = await deps.callBackend({ kind: 'snapshot' }) as Snapshot;
      return {
        workspace: state.workspace.path, suggestedPath: state.workspace.suggestedPath, projects: state.projects.map(project => project.path),
        sessionFolders: state.sessions.map(session => session.projectPath), folders: state.folders,
      };
    };
    if (candidate?.kind === 'respond-approval') {
      (candidate as { by?: string }).by = origin.kind === 'remote' ? origin.deviceName : LEGACY_LOCAL_ANSWER;
      // Always replace the UI value with the origin code so reply attribution is independent of message text.
      (candidate as { byFrom?: AnsweredFrom }).byFrom = origin.kind === 'remote' ? 'device' : 'local';
      if (origin.kind === 'remote') (candidate as { byDevice?: string }).byDevice = origin.deviceId;
      else delete (candidate as { byDevice?: string }).byDevice;
      // Only local Lair windows can grant ongoing tool access. Remote approval covers this call alone.
      if (origin.kind === 'remote') delete (candidate as { remember?: true }).remember;
    }
    if (candidate?.kind === 'set-approval-consent' || candidate?.kind === 'set-new-chat-approval' || candidate?.kind === 'quick-setup') (candidate as { by?: string }).by = origin.kind === 'remote' ? origin.deviceName : '이 컴퓨터';
    if (candidate?.kind === 'settings-proposal') {
      // Derive the origin at the gate because UI values are untrusted.
      const proposal = candidate as { by?: string; remoteDevice?: 'phone' | 'other' };
      proposal.by = origin.kind === 'remote' ? origin.deviceName : '이 컴퓨터';
      delete proposal.remoteDevice;
      if (origin.kind === 'remote') proposal.remoteDevice = origin.deviceKind === 'phone' ? 'phone' : 'other';
    }
    if (origin.kind === 'remote') {
      // The owner's full-access remote devices can complete setup and questionnaires. The grades below exclude view-only devices and participants.
      // Full-access owners can also use code completion, local providers and engine installation remotely.
      // They can change the connected computer's notifications via target host. The same restrictions apply below.
      if (candidate?.kind === 'set-notifications' && origin.deviceKind !== 'phone' && (candidate as { target?: unknown }).target !== 'host') throw gateRefusal(deps, 'pc-only', wire('wireRemote.refuse.pcOnlyNotifications'), '알림 설정은 이 컴퓨터의 앱 설정이야.');
      // Full-access owners can configure worktree preparation, scheduled preflight checks and session folder cleanup remotely. Change grades and the allowlist exclude view-only devices and participants.
      // Only full-access non-participant, non-phone connections advertising remote-temp and AI actions with local privileges can create or end temporary sessions. Reject other clients, including older windows.
      if ((candidate?.kind === 'end-temporary' || (candidate?.kind === 'create-session' && (candidate as { temporary?: unknown }).temporary)) && !origin.tempVisible) {
        throw gateRefusal(deps, 'pc-only', wire('wireRemote.refuse.pcOnlyTempChat'), '임시 대화는 이 컴퓨터의 Lair 창에서만 다룰 수 있어.');
      }
      // Reject view-only devices, participants and phones. Full-access remote desktops can read only within this host's default source.
      if (typeof candidate?.kind === 'string' && (ENGINE_IMPORT_KINDS.has(candidate.kind) || MIGRATE_KINDS.has(candidate.kind)) && outsideRecordsRefused(origin)) {
        if (MIGRATE_KINDS.has(candidate.kind)) throw gateRefusal(deps, 'pc-only', wire('wireRemote.refuse.pcOnlyMigrate'), '쓰던 작업 찾기는 전체 권한으로 연결한 기기에서만 쓸 수 있어.');
        throw gateRefusal(deps, 'pc-only', wire('wireRemote.refuse.pcOnlyEngineImport'), '터미널 대화 이어 열기는 전체 권한으로 연결한 기기에서만 쓸 수 있어.');
      }
      if (candidate?.kind === 'terminal-signal') throw gateRefusal(deps, 'rejected', wire('wireRemote.refuse.terminalSignal'), '원격 창은 터미널 상태 신호를 보내지 않아.');
      // Full-access owners can manage connected accounts, MCP, skills and issue sources remotely.
      // Raw preflight commands and script task settings require full access without participant status, including on phones, regardless of temporary session support. Repeat the check in case the change grade is relaxed.
      // The same restriction covers local task history output previews because they contain command results.
      // It also covers raw script task events, trial run results and run history snapshots.
      if ((candidate?.kind === 'schedule-precheck-get' || candidate?.kind === 'schedule-local-log' || candidate?.kind === 'list-effects'
        || candidate?.kind === 'task-state-detail-get' || candidate?.kind === 'task-dry-run-get' || candidate?.kind === 'task-shot-get')
        && (origin.permission !== 'full')) throw gateRefusal(deps, 'view-only', wire('wireRemote.refuse.viewOnly'), '이 기기는 보기만 할 수 있어.');
    }
    const trusting = candidate?.kind === 'first-run' && candidate.action === 'trust';
    // Remote pickers lack a trust purpose. Accept a workspace path explicitly selected in the host folder browser.
    const trustPurpose = origin.kind === 'remote' ? 'workspace' : 'trust';
    if ((candidate?.kind === 'set-workspace' || trusting)
      && (typeof candidate.path !== 'string' || !pickedBy(candidate.path, trusting ? trustPurpose : 'workspace'))) {
      const state = await readState();
      const current = trusting && state.workspace !== null && candidate.path === state.workspace;
      if (!current && (state.workspace || candidate.path !== state.suggestedPath)) {
        throw new WireError(wire('wireDoor.gate.chooseWorkFolder'), '먼저 작업 폴더를 선택해 줘.');
      }
    }
    // Folderless creation and noFolder moves skip selection checks only when no path is supplied.
    const noFolderPathless = (candidate as { noFolder?: unknown; projectPath?: unknown } | undefined)?.noFolder === true && (candidate as { projectPath?: unknown }).projectPath === undefined;
    if (candidate?.kind === 'create-session' && !noFolderPathless && !pickedBy(String(candidate.projectPath), 'new-chat')) {
      const state = await readState();
      // When opening a session from a folder, require the supplied path to match the host's saved path for that folder.
      // Downstream checks still apply.
      const folderId = (candidate as { folderId?: unknown }).folderId;
      const folder = typeof folderId === 'string' ? state.folders.find(item => item.id === folderId) : undefined;
      const fromFolder = folder?.path !== undefined && folder.path === candidate.projectPath;
      if (!fromFolder && (!state.workspace || (candidate.projectPath !== state.workspace
        && !state.projects.includes(String(candidate.projectPath))
        && !state.sessionFolders.includes(String(candidate.projectPath))))) {
        throw new WireError(wire('wireDoor.gate.chooseWorkFolder'), '먼저 작업 폴더를 선택해 줘.');
      }
    }
    // As with add-project, folder requests carrying paths require a selection from this run's picker or the remote host folder browser.
    const placePaths: string[] = [];
    if (candidate?.kind === 'create-session-folder' || candidate?.kind === 'set-session-folder-path') {
      const place = (candidate as { place?: unknown }).place as { path?: unknown } | string | undefined;
      if (place !== undefined && place !== 'new') placePaths.push(typeof place === 'object' && place !== null ? String(place.path) : '');
    }
    if (candidate?.kind === 'map-imported-folders' && Array.isArray((candidate as { items?: unknown }).items)) {
      for (const item of (candidate as { items: Array<{ path?: unknown }> }).items) {
        if (item && typeof item === 'object') placePaths.push(String(item.path));
      }
    }
    if (placePaths.some(path => !pickedBy(path, 'project'))) {
      const state = await readState();
      // User requests may use registered project paths from the folder selection sheet without separate picker evidence.
      const sheetKind = !appAction && (candidate?.kind === 'create-session-folder' || candidate?.kind === 'set-session-folder-path');
      if (placePaths.some(path => !pickedBy(path, 'project')
        && !(sheetKind && state.projects.includes(path))
        && (!state.workspace || (path !== state.workspace && !state.sessionFolders.includes(path))))) {
        throw new WireError(wire('wireDoor.gate.choosePlace'));
      }
    }
    if (candidate?.kind === 'set-folder-root' && !pickedBy(String(candidate.path), 'folder-root')) {
      throw new WireError(wire('wireDoor.gate.chooseFolderRoot'));
    }
    // User-selected output and new worktree locations each require a folder-root pick. Clearing a location with null or an empty string needs none.
    if (candidate?.kind === 'set-save-locations' && [(candidate as { outputRoot?: unknown }).outputRoot, (candidate as { worktreeRoot?: unknown }).worktreeRoot].some(path => typeof path === 'string' && path && !pickedBy(path, 'folder-root'))) {
      throw new WireError(wire('wireDoor.gate.chooseFolderRoot'));
    }
    // set-archive always carries the folder. Require a folder-root pick unless it is the folder already in use.
    const archiveFolder = candidate?.kind === 'set-archive' ? (candidate as { folder?: unknown }).folder : undefined;
    if (typeof archiveFolder === 'string' && !pickedBy(archiveFolder, 'folder-root')
      && (await deps.callBackend({ kind: 'read-archive' }) as ArchiveView).folder !== archiveFolder) {
      throw new WireError(wire('wireDoor.gate.chooseFolderRoot'));
    }
    if (candidate?.kind === 'add-project' && !pickedBy(String(candidate.path), 'project')) {
      const state = await readState();
      if (!state.workspace || (candidate.path !== state.workspace && !state.sessionFolders.includes(String(candidate.path)))) {
        throw new WireError(wire('wireDoor.gate.chooseProject'));
      }
    }
    // Project moves require a project pick matching the new path for both user preview and confirmation. Confirmation reuses the preview selection.
    // AI actions rely on an approval card with pinned expectFrom and backend validation, bypassing the picker.
    if (candidate?.kind === 'relocate-project' && !appAction && !pickedBy(String(candidate.path), 'project')) {
      throw new WireError(wire('wireDoor.gate.chooseProject'));
    }
    // Only desktop guest and web user requests need picker evidence for newly added project folders. Saved paths and registered project defaults are exempt.
    // AI actions use approval cards, session approval and backend validation via validateProjectFolders without picker evidence.
    if (candidate?.kind === 'set-project-folders' && origin.kind === 'remote' && !appAction && Array.isArray((candidate as { folders?: unknown }).folders)) {
      const unpicked = ((candidate as { folders: unknown[] }).folders).map(String).filter(path => !pickedBy(path, 'project'));
      if (unpicked.length) {
        const projectId = (candidate as { projectId?: unknown }).projectId;
        const projects = (await deps.callBackend({ kind: 'snapshot' }) as Snapshot).projects;
        const saved = (projects.find(project => project.id === projectId)?.folders ?? []).map(folder => folder.path);
        if (unpicked.some(path => !saved.includes(path) && !projects.some(project => project.path === path))) throw new WireError(wire('wireDoor.gate.chooseProject'));
      }
    }
    // Remote users previewing broad scope via inspect-folder-scope need the same evidence as for extra folders. Accept picks, workspace roots, existing session paths, registered projects and saved extra folders.
    // Withhold canonical paths and existence information without evidence. AI actions bypass this picker check.
    if (candidate?.kind === 'inspect-folder-scope' && origin.kind === 'remote' && !appAction && !pickedBy(String(candidate.path), 'project')) {
      const path = String(candidate.path);
      const state = await readState();
      if (path !== state.workspace && !state.sessionFolders.includes(path) && !state.projects.includes(path)) {
        const projects = (await deps.callBackend({ kind: 'snapshot' }) as Snapshot).projects;
        if (!projects.some(project => project.folders?.some(folder => folder.path === path))) throw new WireError(wire('wireDoor.gate.chooseProject'));
      }
    }
    // undoOf and AI action envelopes skip selection checks. The backend checks history and restricts targets to the app workspace or registered projects.
    const relocateUndo = typeof (candidate as { undoOf?: unknown } | undefined)?.undoOf === 'string';
    if (candidate?.kind === 'relocate-session' && !appAction && !relocateUndo && !noFolderPathless && !pickedBy(String(candidate.projectPath), 'relocate')) {
      const state = await readState();
      if (!state.workspace || candidate.projectPath !== state.workspace) {
        throw new WireError(wire('wireDoor.gate.chooseRelocate'));
      }
    }
    if (candidate?.kind === 'lair-custom-skill-register') {
      const folder = (candidate as { sourceFolder?: unknown }).sourceFolder;
      if (typeof folder !== 'string' || !pickedBy(folder, 'custom-skill')) {
        throw new WireError(wire('wireDoor.gate.chooseSkillFolder'));
      }
    }
    // Accept transfer batches only from local windows. AI plans and connected devices still undergo per-item permission checks.
    if (candidate?.kind === 'session-edits' && origin.kind === 'window' && !appAction) {
      const items = (candidate as { items?: unknown }).items;
      if (!Array.isArray(items) || !items.length || !SESSION_EDIT_KINDS.includes(items[0]?.kind)
        || !ALLOWED_APP_COMMAND_KINDS.has(items[0].kind)) throw new WireError(wire('wireDoor.gate.notAllowed'));
      for (const item of items) {
        if (item?.kind !== items[0].kind) throw new WireError(wire('wireDoor.gate.notAllowed'));
        checkSessionProject(item);
      }
      return deps.callBackend(request);
    }
    checkSessionProject(candidate);
    // Check the project ID format for new sessions here. The backend verifies registration.
    if (candidate?.kind === 'create-session' && (candidate as { projectId?: unknown }).projectId !== undefined) {
      const projectId = (candidate as { projectId?: unknown }).projectId;
      if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) throw new WireError(wire('wireDoor.gate.newChatProjectShape'));
    }
    if (!candidate || !ALLOWED_APP_COMMAND_KINDS.has(String(candidate.kind))) {
      const refusal = new WireError(wire('wireDoor.gate.notAllowed'));
      throw appAction ? Object.assign(refusal, { appActionCode: 'closed' as const }) : refusal;
    }
    if (origin.kind === 'remote') deps.assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId);
    const base = origin.kind === 'remote' ? { remoteBeforePost: backendBeforePost(origin), remote: true as const, ...(origin.tempVisible ? { tempVisible: true as const } : {}) } : undefined;
    // Derive the sender from the gate's origin. For app actions, preserve the supplied origin chain and root and request a compact result.
    const sentFrom: SentFrom | undefined = appAction?.sentFrom ?? (SENT_FROM_KINDS.has(String(candidate.kind))
      ? (origin.kind === 'remote' ? { via: 'remote', deviceId: origin.deviceId, deviceName: origin.deviceName, ...(aiSender && candidate.kind === 'send' && origin.deviceKind === 'desktop' && !origin.ctx.webTrusted ? { ai: aiSender } : {}) } : { via: 'local' }) : undefined);
    if (!sentFrom && !appAction) return deps.callBackend(request, base);
    const result = await deps.callBackend(request, { ...(base ?? {}), ...(sentFrom ? { sentFrom } : {}), ...(appAction ? { appAction: true as const } : {}) });
    // Only after accepting a user request, remember its device, connection and gateway instance for the executing session. Clear remote state for local sends.
    // Rejections throw before this point so they cannot redirect screen commands for an active turn.
    // The backend returns immediately after scheduling, even for folder waits and follow-ups, so this record precedes screen commands.
    // If a branch or new session runs elsewhere, also record the session ID from the returned UI state.
    // For local windows, replace remote state with the sending page so commands return there.
    const note = (sessionId: string): void => {
      if (origin.kind === 'remote') rememberSender(sessionId, origin);
      else { senders.delete(sessionId); rememberLocalPage(sessionId, origin.pageId); }
    };
    if (candidate.kind === 'respond-approval') {
      // Remember only the reply that first sets the origin. Updating it on every approval would redirect an existing turn's screen commands.
      // Always remove originAdopted regardless of its value to keep it out of the UI.
      let adopted = false;
      if (result && typeof result === 'object') {
        adopted = (result as AnswerOriginMark).originAdopted === true;
        delete (result as AnswerOriginMark).originAdopted;
      }
      const answered = (candidate as { sessionId?: unknown }).sessionId;
      if (adopted && !appAction && typeof answered === 'string') note(answered);
      return result;
    }
    // For immediate schedule runs, forward the sender only to the backend. The result may show a pinned or recent session unrelated to the run.
    if (!appAction && sentFrom && candidate.kind !== 'schedule-action') {
      const requested = (candidate as { sessionId?: unknown }).sessionId;
      const shown = (result as { session?: { id?: unknown } } | null)?.session?.id;
      if (typeof requested === 'string') note(requested);
      if (typeof shown === 'string' && shown !== requested) note(shown);
    }
    return result;
  };

  /**
   * Remote requests and app actions share channel restrictions for local-only operations (even with full access) and view-only devices.
   * Callers separately block participant devices.
   */
  const assertRemoteChannelRules = (origin: Origin & { kind: 'remote' }, channel: string, args: unknown[], group: Group): void => {
    if (origin.permission !== 'full' && group !== 'view') throw gateRefusal(deps, 'view-only', wire('wireRemote.refuse.viewOnly'), '이 기기는 보기만 할 수 있어.');
  };

  /**
   * Apply remote rules to lair:* channels invoked by app actions.
   * Rebuild remote origins from the registry at call time. Reject participants, unknown channels and view-only devices. Allow local windows through.
   */
  const assertAppActionChannel = (origin: Origin, channel: string, args: unknown[]): void => {
    if (origin.kind !== 'remote') return;
    deps.assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId);
    const group = channelGroup(channel, args) ?? (Object.prototype.hasOwnProperty.call(AI_APP_CHANNEL_GRADES, channel) ? AI_APP_CHANNEL_GRADES[channel] : undefined);
    if (group === undefined) throw gateRefusal(deps, 'unknown-action', wire('wireDoor.appAction.originUnsupported'), '이 동작은 다른 기기에서 시작한 요청으로는 쓸 수 없습니다.');
    assertRemoteChannelRules(origin, channel, args, group);
    if (Object.hasOwn(AI_APP_REMOTE_ONLY_IF, channel) && !AI_APP_REMOTE_ONLY_IF[channel]!(origin, args[0])) {
      throw gateRefusal(deps, 'pc-only', wire('wireDoor.appAction.originUnsupported'), '이 동작은 다른 기기에서 시작한 요청으로는 쓸 수 없습니다.');
    }
  };

  const backendBeforePost = (origin: Origin): (() => void) | undefined => {
    if (origin.kind !== 'remote') return undefined;
    return () => {
      deps.assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId);
      // Never act under a stale role if participant membership or role changed after admission.
      origin.accept();
    };
  };

  const terminalFolderAllowed = async (origin: Origin, path: string): Promise<boolean> => {
    if (origin.kind === 'window') {
      for (const folder of deps.getSelectedFolders()) if (deps.insideFolder(path, folder)) return true;
    } else if (deps.picked(origin, path, 'terminal')) return true;
    return deps.workspaceOrProjectFolder(path);
  };

  const terminalBeforeSend = (origin: Origin): () => void => () => {
    if (origin.kind === 'remote') deps.assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId);
  };

  const isPlainRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
  const remoteRequest = async (request: RemoteRequestFromDoor, accept: () => void): Promise<unknown> => {
    if (deps.getQuitting()) throw gateRefusal(deps, 'rejected', wire('wireRemote.refuse.quitPreparing'), '연결한 컴퓨터가 종료를 준비하고 있어.');
    if (deps.getRemoteTransition()) throw gateRefusal(deps, 'rejected', wire('wireRemote.refuse.restartPreparing'), '연결한 컴퓨터가 다시 시작을 준비하고 있어.');
    const backendFailure = deps.getBackendFailure();
    if (backendFailure && request.channel !== 'remote:restart') throw deps.remoteRefusal('rejected', backendFailure);
    if (request.doorInstanceId !== deps.getRemoteDoorInstanceId()) throw gateRefusal(deps, 'registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
    const doorState = deps.doorEpochState(request.doorInstanceId);
    if (!doorState) throw gateRefusal(deps, 'registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
    doorState.registryEpoch = Math.max(doorState.registryEpoch, request.registryEpoch);
    const internalRead = deps.isInternalReadContext(request.ctx);
    deps.assertRemoteRegistryContext(request.ctx, request.doorInstanceId, { channel: request.channel, allowInternalRead: internalRead });
    const spec = deps.lookupChannel(request.channel);
    const group = channelGroup(request.channel, Array.isArray(request.args) ? request.args : []);
    if (!spec || group === undefined) throw gateRefusal(deps, 'unknown-action', wire('wireRemote.refuse.unknownAction'), '연결한 컴퓨터의 Lair 앱이 모르는 창구야. 앱 버전을 확인해 줘.');
    const args = Array.isArray(request.args) ? request.args : [];
    // Strip untrusted sender fields from the device's request body. The gate derives the envelope sender from the device origin.
    const firstArg = args[0];
    if (isPlainRecord(firstArg)) delete firstArg.sentFrom;
    // Accept guest page IDs (protocol 31) only via originPage in lair:request. Move it to the origin to keep it out of backend and model arguments. Ignore malformed IDs.
    let pageId: number | undefined;
    if (request.channel === 'lair:request' && isPlainRecord(firstArg) && 'originPage' in firstArg) {
      pageId = guestPageNumberOf(firstArg.originPage);
      delete firstArg.originPage;
    }
    const origin: Origin = {
      kind: 'remote', deviceId: request.deviceId, deviceName: request.deviceName, permission: request.permission,
      deviceKind: request.deviceKind, ctx: request.ctx, doorInstanceId: request.doorInstanceId, requestId: request.id, accept,
      ...(request.connectionId ? { connectionId: request.connectionId } : {}),
      ...(pageId !== undefined ? { pageId } : {}),
      // Use the gateway's temporary session flag but recheck eligibility at the gate.
      ...(request.tempVisible === true && request.permission === 'full' && request.deviceKind !== 'phone' ? { tempVisible: true as const } : {}),
    };
    // Participant policy supersedes permission. Keep the internal read context unavailable to participants.
    assertRemoteChannelRules(origin as Origin & { kind: 'remote' }, request.channel, args, group);
    if (internalRead) accept();
    return spec.run(origin, args);
  };

  return { appRequest, remoteRequest, backendBeforePost, terminalFolderAllowed, terminalBeforeSend, assertAppActionChannel, remoteSender, localPage };
}
