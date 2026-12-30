/**
 * Route requests from a remote window to the connected computer (host) or handle them on the guest.
 * Explain unsupported operations. WebSocket code lives in remote-guest.cjs and only its types are used here.
 * ipc-register installs each remote handler once and passes the requesting page's fixed ctx and target connection.
 * Never read global getters for the current window, current connection or pinned host.
 * Keep state in maps keyed by hostId or by the requesting pageId.
 */
import { app, clipboard, ClipboardItem, dialog, MessageChannelMain, nativeImage, shell, type BrowserWindow, type MessagePortMain, type NativeImage, type WebContents } from 'electron';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { IpcChannel } from '../shared/ipc-channels';
import type { IpcRegister } from './ipc-register';
import { REQUEST_POLICY } from '../shared/request-policy';
import { NOTE_CHANNELS } from '../shared/requests/notes';
import { BOARD_CHANNELS, BOARD_THUMB_CHANNELS } from '../shared/requests/boards';
import { requestRaisedToChange } from '../logic/request-raise';
import { channelGroup } from '../host/request-gate';
import { registerGuestCanvas } from './canvas';
import { BOARD_WEB_UPLOAD_SOURCES } from '../shared/board-types';
import { ownedMessageBox } from './message-box';
import { clipboardPng, LARGE_FILE, type BuiltAttachment } from './file-input';
import { SAVE_CONFLICT, saveBytes } from '../backend/save-commit';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { pickNewFile } from './file-output';
import type { GuestConnection, GuestHost, GuestState } from './remote-guest';
import { REMOTE_BROWSER_ACTION_GROUPS } from '../shared/preview-bridge';
import { HOST_ADMIN_ACTIONS, type HostAdminKind } from '../shared/host-admin';
import { BOARD_IMAGE_MAX_BYTES, BOARD_IMAGE_MAX_PIXELS, BOARD_IMAGE_MAX_SIDE, BOARD_THUMB_MAX_BYTES } from '../shared/contracts';
import { REMOTE_BROWSER_VIEW_ACTIONS } from '../logic/remote-browser-actions';
import type { FileInfo, FilePreview, LairImportPreview, LairImportResult, RecordsBackup, RecordsPhase, RemoteBlocker, RemoteBrowserRequest, RemoteResolve, Snapshot, SpeechRunnerChoice,
  SpeechStatus } from '../shared/contracts';
import { backupMessage, importNothingDetail, importQuestion, importResultDetail, restoreQuestion, type BackupInspection } from './records-text';
import { SPEECH_LOCAL_KINDS } from '../shared/speech-types';
import type { SpeechRequest } from './speech';
import { SCREEN_CLIPBOARD_MAX } from '../remote/screen-protocol';
import { CHOOSE_EDITOR_ID } from '../shared/external-open';
import { t as desktopText } from '../shared/i18n/desktop';
import { t as systemText } from '../shared/i18n/desktop-system';
import { t } from '../shared/i18n/desktop-remote';
import { wireOf, type WireText } from '../shared/i18n/wire';
import { ATTACHMENTS_PER_REQUEST, TERMINAL_COPIES_PER_DROP, type AttachConfirmed } from '../shared/session-run';
import { GUEST_FEATURE_REMOTE_BROWSER_PAGE, guestChannelOrigin, GUEST_FEATURE_SOURCE_UPLOAD, REMOTE_BROWSER_GROUP_FEATURES, type RemoteHostEntry } from '../remote/shared';
import { parseScreenCommandCall } from '../logic/screen-command-call';
import type { ScreenCommandCall, ScreenCommandResult } from '../shared/app-action-wire';
import { DICTATION_RUNNER_VALUES } from '../shared/screen-ai-commands';
import type { ConnectionRegistry } from './targets/connection-registry';
import type { Send } from './targets/send';
import type { PageContext, WindowRegistry } from './targets/window-registry';

/** Build host capability requirements once from shared action groups. Allow null without a flag and block unlisted actions. */
const REMOTE_BROWSER_ACTION_FEATURE: ReadonlyMap<string, string | null> = new Map(Object.entries(REMOTE_BROWSER_ACTION_GROUPS)
  .map(([action, row]) => [action, row.group === 'base' ? null : REMOTE_BROWSER_GROUP_FEATURES[row.group]] as const));

/** Look up src/shared/request-policy.ts. hasOwn treats inherited names like 'constructor' as unknown and returns undefined. */
const requestPolicyOf = (request: unknown) => {
  const kind = String((request as { kind?: unknown })?.kind);
  return Object.hasOwn(REQUEST_POLICY, kind) ? REQUEST_POLICY[kind as keyof typeof REQUEST_POLICY] : undefined;
};

// Build this mutation-to-receipt mapping once for these 18 channels only. Autocomplete and skill lists differ.
const SHARED_CHANNEL_FORWARDS: Record<string, { mutate: boolean }> = Object.fromEntries(
  Object.entries({ ...NOTE_CHANNELS, ...BOARD_CHANNELS, ...BOARD_THUMB_CHANNELS }).map(([channel, access]) => [channel, { mutate: access === 'change' }]));

/** Forward unchanged to the host. Add a request ID for mutations so the receipt ledger processes them once. */
type ForwardSpec = { mutate: boolean | ((args: unknown[]) => boolean); long?: boolean | ((args: unknown[]) => boolean) };
const FORWARD: Record<string, ForwardSpec> = {
  // The table sets receipt and long wait flags. The host gate enforces read-only access.
  'lair:request': { mutate: ([request]) => requestRaisedToChange(request) || (requestPolicyOf(request)?.receipt ?? true), long: ([request]) => requestPolicyOf(request)?.long ?? false },
  'lair:save-draft': { mutate: true },
  // The 18 notes and capture board channels use no IDs for reads and deduplicate writes via the ledger. Use the host board.
  // Route lair:board-add-image and lair:board-attach-image through the upload handlers below.
  ...SHARED_CHANNEL_FORWARDS,
  'lair:session-state': { mutate: false },
  'lair:session-turns': { mutate: false },
  'lair:read-handoff': { mutate: false },
  'lair:read-compaction': { mutate: false },
  'lair:read-delegation': { mutate: false },
  'lair:read-delivery': { mutate: false },
  'lair:read-rule-file': { mutate: false },
  'lair:write-rule-file': { mutate: true },
  'lair:common-rules': { mutate: true },
  'lair:memory': { mutate: true },
  // Shared memory lists and candidates are reads per request-gate.ts readAction. Skip receipt IDs and ledger entries.
  'lair:common-memory': { mutate: args => channelGroup('lair:common-memory', args) !== 'view' },
  'lair:project-rules': { mutate: true },
  'lair:project-files': { mutate: true },
  'lair:changes': { mutate: true },
  'lair:search-sessions': { mutate: false },
  'lair:find-in-session': { mutate: false },
  'lair:build-diagnostics': { mutate: false, long: true },
  'lair:list-workspace-files': { mutate: false },
  'lair:list-session-files': { mutate: false },
  'lair:list-file-sessions': { mutate: false },
  'lair:remove-unused-files': { mutate: true },
  'lair:list-restore-leftovers': { mutate: false },
  'lair:remove-restore-leftover': { mutate: true },
  'lair:attach-text': { mutate: true },
  'lair:attach-workspace-files': { mutate: true, long: true },
  // Browse other folders in the file browser.
  'lair:list-folder': { mutate: false },
  'lair:attach-folder-files': { mutate: true, long: true },
  'lair:watch-workspace': { mutate: false },
  'lair:watch-file': { mutate: false },
  'lair:file-thumbnail': { mutate: false },
  // The host main process creates, closes, queries and lists terminals. Stream I/O over /lair/terminal.
  'lair:terminal-shells': { mutate: false },
  'lair:terminal-list': { mutate: false },
  'lair:terminal-status': { mutate: false },
  'lair:terminal-command': { mutate: false },
  'lair:terminal-create': { mutate: true },
  'lair:terminal-kill': { mutate: true },
} satisfies Partial<Record<IpcChannel, ForwardSpec>>;
/** FORWARD channels that also process replies on the guest. */
const CUSTOM = new Set(['lair:request', 'lair:build-diagnostics', 'lair:watch-workspace', 'lair:watch-file']);

interface Deps {
  dataDirectory: string;
  /** ipc-register registers each remote channel once. */
  remote: IpcRegister['remote'];
  /** Look up connections by host ID only for events outside requests, such as reconnects and speech updates. */
  connections: Pick<ConnectionRegistry, 'get' | 'list' | 'subscribe' | 'state' | 'has'>;
  pair: import('./update/pair-restart').PairRestart;
  /** Page registry access for dialog parents, pages viewing a host and page disposal. */
  registry: Pick<WindowRegistry, 'pages' | 'entry' | 'lastFocused' | 'onRemove'>;
  /** Send to the requesting page (toOwner) or all windows viewing the host (toTarget). */
  send: Pick<Send, 'toOwner' | 'toTarget'>;
  /** Open the login browser locally with the usual local URL validation. */
  openLogins(snapshot: Snapshot, request: { kind?: unknown; action?: unknown; engine?: unknown; accountId?: unknown }): Promise<void>;
  openLogFolder(): void;
  /** Always manage speech models locally and route dictation to the selected computer. */
  speech: { handle(request: SpeechRequest | null): Promise<unknown> };
  /** Get PNG bytes for a preview capture or selection crop from the requesting contents using the host file-input helper. */
  browserImage(contents: WebContents, source: { tabId: string } | { dataUrl: string }): Promise<Uint8Array>;
  /** Test OS permissions with a notification when enabling alerts. Return a rejection reason or an empty string. */
  confirmNotifications(): Promise<string>;
  /** After revocation or an unknown key, register again by address alone, password or link code and reconnect with the new key. */
  reregister(hostId: string, proof: { address: string; code?: string; password?: string }): Promise<void>;
  /** List hosts registered locally and indicate which one the requesting window is viewing. */
  hosts(currentHostId: string): Array<RemoteHostEntry & { current: boolean }>;
  /** Switch the requesting window to 'local' or a registered host ID in place without restarting the app. */
  switchTarget(ctx: PageContext, targetId: string): Promise<void>;
  /** Restart the app on that host only and reconnect. */
  reconnect(hostId: string): Promise<void>;
  /** Remove a local host registration unless it is the current target. */
  forget(hostId: string): Promise<void>;
  /** Change a registered host's endpoint. currentHostId identifies the host in the requesting window. */
  updateAddress(currentHostId: string, hostId: string, address: string, proof: { code?: string; password?: string; expectedHostId?: string }): Promise<void>;
  /** Register a new host unless already viewing it. Keep device keys out of the renderer. */
  register(currentHostId: string, params: unknown): Promise<{ hostId: string; hostName: string; shortId: string; address: string }>;
  log(line: string): void;
}

/** Guest OS notifications and dictation target are stored separately from host settings for each hostId. */
export interface GuestPrefs { notifications: boolean; dictation: SpeechRunnerChoice }
const DEFAULT_PREFS: GuestPrefs = { notifications: false, dictation: 'auto' };
function prefsPath(dataDir: string) { return join(dataDir, 'guest-prefs.json'); }
const isRunnerChoice = (value: unknown): value is SpeechRunnerChoice => (DICTATION_RUNNER_VALUES as readonly unknown[]).includes(value);
const prefsOfValue = (value: unknown): GuestPrefs | null => {
  if (!value || typeof value !== 'object') return null;
  const item = value as Partial<GuestPrefs>;
  return { notifications: item.notifications === true, dictation: isRunnerChoice(item.dictation) ? item.dictation : 'auto' };
};
/**
 * Format { default, hosts: { <hostId>: settings } }. On first read, use legacy { notifications, dictation } for all hosts.
 * Fall back to default when a host has no entry.
 */
interface PrefsFile { default: GuestPrefs; hosts: Record<string, GuestPrefs> }
/** Preference files that could not be read in full during this run. They are never written again until restart. */
const unreadablePrefs = new Set<string>();
function readPrefsFile(dataDir: string): PrefsFile {
  const path = prefsPath(dataDir);
  const keepFile = (): void => { new StoredFileUnreadableError(path); unreadablePrefs.add(path); };
  try {
    const value = readStoredJson(path) as ({ default?: unknown; hosts?: unknown } & Partial<GuestPrefs>) | null | undefined;
    if (value === undefined) return { default: DEFAULT_PREFS, hosts: {} };
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      keepFile();
      return { default: DEFAULT_PREFS, hosts: {} };
    }
    const hosts: Record<string, GuestPrefs> = {};
    if (value.hosts !== undefined) {
      if (!value.hosts || typeof value.hosts !== 'object' || Array.isArray(value.hosts)) keepFile();
      else for (const [hostId, item] of Object.entries(value.hosts as Record<string, unknown>)) {
        const prefs = prefsOfValue(item);
        if (prefs) hosts[hostId] = prefs;
        else keepFile();
      }
    }
    const isNew = value.default !== undefined || value.hosts !== undefined;
    if (value.default !== undefined && !prefsOfValue(value.default)) keepFile();
    return { default: (isNew ? prefsOfValue(value.default) : prefsOfValue(value)) ?? DEFAULT_PREFS, hosts };
  } catch {
    unreadablePrefs.add(path);
    return { default: DEFAULT_PREFS, hosts: {} };
  }
}
/**
 * Read once per data directory on first use and write only on changes to avoid parsing JSON and normalizing all hosts per request.
 * This process's writeGuestPrefs is the sole writer, so the in-memory value is authoritative.
 */
const prefsCache = new Map<string, PrefsFile>();
function prefsFile(dataDir: string): PrefsFile {
  let file = prefsCache.get(dataDir);
  if (!file) { file = readPrefsFile(dataDir); prefsCache.set(dataDir, file); }
  return file;
}
export function readGuestPrefs(dataDir: string, hostId: string): GuestPrefs {
  const file = prefsFile(dataDir);
  return file.hosts[hostId] ?? file.default;
}
function writeGuestPrefs(dataDir: string, hostId: string, prefs: GuestPrefs) {
  const file = prefsFile(dataDir);
  const next: PrefsFile = { default: file.default, hosts: { ...file.hosts, [hostId]: prefs } };
  if (unreadablePrefs.has(prefsPath(dataDir))) throw new StoredFileUnreadableError(prefsPath(dataDir));
  writeFileSync(prefsPath(dataDir), JSON.stringify(next), { mode: 0o600 });
  prefsCache.set(dataDir, next);
}

function patchSnapshot(value: unknown, prefs: GuestPrefs): unknown {
  const snapshot = value as Snapshot | null;
  if (snapshot && typeof snapshot === 'object' && snapshot.notifications) {
    // Preserve the connected computer's value in host before overriding it.
    const host = snapshot.notifications.host ?? { os: snapshot.notifications.os, problem: snapshot.notifications.problem };
    snapshot.notifications = { ...snapshot.notifications, os: prefs.notifications, problem: undefined, host };
  }
  return value;
}

/** Strip Electron's error prefix but keep rejection codes to decide whether to keep waiting after disconnects or unknown outcomes. */
function plainError(error: unknown): Error {
  const plain = new Error(error instanceof Error ? error.message : String(error));
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') (plain as Error & { code?: string }).code = code;
  // Pass the host's localized message key through to the local UI. ipc-errors adds the marker.
  const i18n = wireOf(error);
  if (i18n) (plain as Error & { i18n?: WireText }).i18n = i18n;
  return plain;
}

export interface GuestIpc {
  /** Resolve a lair-media ID from a window viewing this host to a host file target, if known. */
  mediaTarget(hostId: string, token: string): unknown;
  /** Restore each page's last watch on reconnect. Restarts or long outages may clear host subscriptions. */
  resubscribe(hostId: string): void;
  /** Resend combined speech status to windows viewing this host. A null hostId targets all connected hosts. Refresh on host updates. */
  speechChanged(hostId: string | null, host?: boolean): void;
  /** Prompt before quitting during a host download to avoid leaving a partial local file. */
  isSaving(): boolean;
  /** On initial connection or reconnect, check pending restore results and publish refreshed dictation status. */
  connected(hostId: string): void;
  /** On disconnect, clear host state and terminal and remote screen streams for pages viewing that host. */
  closeHost(hostId: string): void;
  restartFailed(hostId: string): void;
  /** Attach text from this window (an @tab copy) to the requesting page's host conversation. Show progress on that page. */
  attachBuilt(ctx: PageContext, connection: GuestConnection, sessionId: unknown, make: (state: Snapshot) => Promise<BuiltAttachment>): Promise<{ snapshot: Snapshot; attachmentId: string | null }>;
  /** Unsubscribe from page disposal and close all streams on exit. */
  dispose(): void;
}

/**
 * Persist pending restores across restarts. The host echoes the ID in its result
 * so an earlier restore cannot be mistaken for the current one.
 */
interface RestoreWait { hostId: string; id: string; askedAt: number }
/** Track pending restores independently so requesting one on another host preserves earlier requests. */
function restoreWaitPath(dataDir: string, hostId: string) { return join(dataDir, `guest-restore-${hostId.replace(/[^0-9a-f-]/gi, '')}.json`); }
function readRestoreWait(dataDir: string, hostId: string): RestoreWait | null {
  try {
    const value = JSON.parse(readFileSync(restoreWaitPath(dataDir, hostId), 'utf8')) as Partial<RestoreWait>;
    return value.hostId === hostId && typeof value.id === 'string' && typeof value.askedAt === 'number' ? value as RestoreWait : null;
  } catch { return null; }
}
function writeRestoreWait(dataDir: string, value: RestoreWait): void {
  writeFileSync(restoreWaitPath(dataDir, value.hostId), JSON.stringify(value), { mode: 0o600 });
}
/** Clear only the matching ID in case a newer restore has started. */
function clearRestoreWait(dataDir: string, hostId: string, id: string): void {
  if (readRestoreWait(dataDir, hostId)?.id === id) rmSync(restoreWaitPath(dataDir, hostId), { force: true });
}

/** Discard per-host state when the connection closes. */
interface HostScope {
  hostSpeech: { at: number; status: SpeechStatus | null } | null;
  /** Count active dictation preparations and conversions. Block target changes until done so validation and dispatch agree. */
  dictating: number;
  loginWaits: Map<string, number>;
  /** File download IDs. */
  mediaTargets: Map<string, { target: string; media: string }>;
  /** Cache host-generated diagnostic text for the local save dialog. */
  diagnostics: Map<string, string>;
}

/** Discard pageId state on close or switch without disturbing other pages' ports, streams or progress. */
interface PageScope {
  ctx: PageContext;
  speechRunner?: 'this' | 'host';
  /** Remember the last watch subscription and restore it on reconnect. */
  watches: Map<string, unknown>;
  /** Attachment, terminal copy and save progress. */
  attaching: boolean;
  copying: boolean;
  saving: boolean;
  /** History operation progress. */
  recordsRunning: boolean;
  recordsPhaseNow: RecordsPhase | null;
  /** Use the pending remote:restore ID to clear progress before checkRestore shows its result after a disconnect. */
  restoreRunning: string | null;
  flowDone: Promise<void>;
  endFlow: (() => void) | null;
  restoreNotice: Promise<unknown> | null;
  /** Terminal streams. */
  attached: Map<string, boolean>;
  sizes: Map<string, { cols: unknown; rows: unknown }>;
  terminalColors: unknown;
  terminalPort: MessagePortMain | null;
  terminalStream: ReturnType<GuestConnection['terminalStream']> | null;
  /** Remote screen streams. */
  screenPort: MessagePortMain | null;
  screenStream: ReturnType<GuestConnection['screenStream']> | null;
}

export function registerGuestIpc(deps: Deps): GuestIpc {
  const hostScopes = new Map<string, HostScope>();
  const pageScopes = new Map<number, PageScope>();
  const hostScope = (hostId: string): HostScope => {
    let scope = hostScopes.get(hostId);
    if (!scope) {
      scope = { hostSpeech: null, dictating: 0, loginWaits: new Map(), mediaTargets: new Map(), diagnostics: new Map() };
      hostScopes.set(hostId, scope);
    }
    return scope;
  };
  const pageScope = (ctx: PageContext): PageScope => {
    let scope = pageScopes.get(ctx.pageId);
    if (!scope) {
      scope = { ctx, watches: new Map(), attaching: false, copying: false, saving: false, recordsRunning: false, recordsPhaseNow: null, restoreRunning: null,
        flowDone: Promise.resolve(), endFlow: null, restoreNotice: null, attached: new Map(), sizes: new Map(), terminalColors: null, terminalPort: null,
        terminalStream: null, screenPort: null, screenStream: null };
      pageScopes.set(ctx.pageId, scope);
    }
    return scope;
  };

  /** Parent window for save and confirmation dialogs, or null after page disposal. */
  const ownerOf = (ctx: PageContext): BrowserWindow | null => deps.registry.entry(ctx)?.window ?? null;
  /** Check page liveness after async steps just before local clipboard or port operations. */
  const pageLive = (ctx: PageContext): boolean => deps.registry.entry(ctx) !== null;
  const requirePage = (ctx: PageContext): void => { if (!pageLive(ctx)) throw new Error(systemText('desktopSystem.fileInput.windowClosed')); };
  const prefsOf = (ctx: PageContext): GuestPrefs => readGuestPrefs(deps.dataDirectory, ctx.targetId);

  const forward = async (connection: GuestConnection, channel: string, args: unknown[]): Promise<unknown> => {
    const spec = FORWARD[channel];
    const mutate = typeof spec.mutate === 'function' ? spec.mutate(args) : spec.mutate;
    const long = typeof spec.long === 'function' ? spec.long(args) : Boolean(spec.long);
    // Encode thumbnail WebP as base64 only in transit. The host restores bytes in src/desktop/board.ts.
    if (Object.hasOwn(BOARD_THUMB_CHANNELS, channel)) {
      const thumb = bytesOf(args[2], BOARD_THUMB_MAX_BYTES);
      if (!thumb) throw new Error(t('desktopRemote.mode.badBrowserImage'));
      args = [args[0], args[1], thumb.toString('base64')];
    }
    try { return await connection.call(channel, args, { mutate, long }); }
    catch (error) { throw plainError(error); }
  };
  for (const channel of Object.keys(FORWARD) as IpcChannel[]) {
    if (CUSTOM.has(channel)) continue;
    deps.remote(channel, async (_ctx, connection, _event, ...args: unknown[]) => forward(connection, channel, args));
  }

  // Manage models and text cleanup locally. Route dictation status, languages, preparation and conversion to one computer.
  // Auto prefers a ready local model, then a ready host model. Cache host status for 10 seconds and refresh on updates.
  // Save the dictation target separately for each host.
  const readHostSpeech = async (hostId: string, connection: GuestConnection, fresh = false): Promise<SpeechStatus | null> => {
    const scope = hostScope(hostId);
    if (!fresh && scope.hostSpeech && Date.now() - scope.hostSpeech.at < 10_000) return scope.hostSpeech.status;
    const status = await connection.call('remote:speech', [{ kind: 'status' }], { mutate: false }).catch(() => null) as SpeechStatus | null;
    scope.hostSpeech = { at: Date.now(), status };
    return status;
  };
  const speechState = async (hostId: string, connection: GuestConnection, fresh = false): Promise<{ where: 'this' | 'host'; status: SpeechStatus }> => {
    const local = await deps.speech.handle({ kind: 'status' }) as SpeechStatus;
    const choice = readGuestPrefs(deps.dataDirectory, hostId).dictation;
    const host = choice === 'this' ? null : await readHostSpeech(hostId, connection, fresh);
    const localReady = local.available && local.state === 'ready';
    const hostReady = Boolean(host?.available && host.state === 'ready');
    const where: 'this' | 'host' = choice === 'this' ? 'this' : choice === 'host' ? 'host' : localReady ? 'this' : hostReady ? 'host' : 'this';
    const hostState = choice === 'this' ? undefined : !host ? 'unknown' as const : !host.available ? 'unavailable' as const : host.state;
    return { where, status: { ...local, available: local.available || hostReady, language: where === 'host' && host ? host.language : local.language,
      runner: { choice, where, hostName: connection.state.hostName, ready: where === 'host' ? hostReady : localReady, ...(hostState ? { hostState } : {}) } } };
  };
  /**
   * Recompute if the dictation target changes while waiting for host status. A late result must not
   * overwrite the new status or language target. If changes exhaust the retry limit, return null.
   * Drop notifications or fail requests on null. Never await between comparison and dispatch or invocation.
   */
  const currentSpeechState = async (hostId: string, connection: GuestConnection, fresh = false): Promise<{ where: 'this' | 'host'; status: SpeechStatus } | null> => {
    let state = await speechState(hostId, connection, fresh);
    for (let tries = 0; state.status.runner?.choice !== readGuestPrefs(deps.dataDirectory, hostId).dictation; tries++) {
      if (tries >= 10) return null;
      state = await speechState(hostId, connection, true);
    }
    return state;
  };
  const speechNow = async (hostId: string, connection: GuestConnection, fresh = false): Promise<{ where: 'this' | 'host'; status: SpeechStatus }> => {
    const state = await currentSpeechState(hostId, connection, fresh);
    if (!state) throw new Error(t('desktopRemote.mode.speechMoving'));
    return state;
  };
  const publishSpeech = async (connection: GuestConnection, fresh = false): Promise<void> => {
    const hostId = connection.state.hostId;
    const state = await currentSpeechState(hostId, connection, fresh);
    if (!state) return;
    deps.send.toTarget(hostId, 'lair:speech-status', [state.status]);
  };
  const counted = async <T>(scope: HostScope, run: Promise<T>): Promise<T> => { try { return await run; } finally { scope.dictating--; } };
  deps.remote('lair:speech', async (ctx, connection, _event, request: SpeechRequest | null) => {
    const hostId = ctx.targetId;
    const scope = hostScope(hostId);
    const kind = request?.kind;
    if (SPEECH_LOCAL_KINDS.has(kind)) { await deps.speech.handle(request); return (await speechNow(hostId, connection)).status; }
    if (kind === 'copy') return deps.speech.handle(request);
    if (kind === 'status') return (await speechNow(hostId, connection)).status;
    if (kind === 'set-runner') {
      const choice = request?.choice;
      if (!isRunnerChoice(choice)) throw new Error(t('desktopRemote.mode.speechCheck'));
      if (scope.dictating) throw new Error(t('desktopRemote.mode.speechSwitchBusy'));
      writeGuestPrefs(deps.dataDirectory, hostId, { ...readGuestPrefs(deps.dataDirectory, hostId), dictation: choice });
      return (await speechNow(hostId, connection, true)).status;
    }
    if (kind !== 'prepare' && kind !== 'transcribe' && kind !== 'set-language') throw new Error(t('desktopRemote.mode.badSpeech'));
    // Invoke immediately using the saved target. Count preparations and conversions to block target changes until completion.
    const state = await speechNow(hostId, connection);
    const page = pageScope(ctx);
    if (kind === 'prepare') page.speechRunner = state.where;
    const where = kind === 'transcribe' ? page.speechRunner ?? state.where : state.where;
    const dictation = kind === 'prepare' || kind === 'transcribe';
    // Send partial results only to the requesting page. lair:speech-status broadcasts to all pages.
    const partialId = kind === 'transcribe' && request?.partial === true && typeof request.id === 'string' && request.id.length <= 100 ? request.id : null;
    const onPartial = partialId === null ? undefined : (text: string): void => { deps.send.toOwner(ctx, 'lair:speech-partial', { id: partialId, text }); };
    if (where === 'this') {
      if (dictation) { scope.dictating++; return counted(scope, deps.speech.handle({ ...request, source: `page:${ctx.pageId}`, onPartial })); }
      const value = await deps.speech.handle(request);
      return kind === 'set-language' ? (await speechNow(hostId, connection)).status : value;
    }
    try {
      if (kind === 'transcribe') { scope.dictating++; return await counted(scope, connection.dictate(request?.pcm, request?.prompt, onPartial)); }
      if (kind === 'prepare') { scope.dictating++; await counted(scope, connection.call('remote:speech', [{ kind: 'prepare' }], { mutate: false, long: true })); return undefined; }
      if (kind === 'set-language') {
        await connection.call('remote:speech', [{ kind: 'set-language', language: request?.language }], { mutate: true });
        return (await speechNow(hostId, connection, true)).status;
      }
    } catch (error) { throw plainError(error); }
    throw new Error(t('desktopRemote.mode.badSpeech'));
  });
  // Remember each requesting page's last subscription and restore it on reconnect (remote protocol 31).
  // Pass pageId second so the host tracks watches by device and ID, keeping windows on the same host independent.
  // Older hosts ignore the second argument and still support only one subscription per device.
  for (const channel of ['lair:watch-workspace', 'lair:watch-file'] as const) {
    deps.remote(channel, async (ctx, connection, _event, value: unknown) => {
      pageScope(ctx).watches.set(channel, value ?? null);
      return forward(connection, channel, [value ?? null, ctx.pageId]);
    });
  }
  const openStartedLogins = async (hostId: string, snapshot: Snapshot): Promise<void> => {
    const loginWaits = hostScope(hostId).loginWaits;
    for (const [key, until] of loginWaits) {
      if (Date.now() > until) { loginWaits.delete(key); continue; }
      const [kind, id] = key.split(':') as [string, string];
      const engines = Object.values(snapshot.engines ?? {});
      const view = kind === 'engine' ? snapshot.engines?.[id as keyof Snapshot['engines']]?.login
        : engines.flatMap(info => info?.accounts ?? []).find(item => item.id === id)?.login;
      if (!view) continue;
      if (view.state === 'failed') { loginWaits.delete(key); continue; }
      if (typeof view.url !== 'string') continue;
      loginWaits.delete(key);
      await deps.openLogins(snapshot, kind === 'engine' ? { kind: 'engine-login', engine: id } : { kind: 'account-login', accountId: id });
    }
  };
  deps.remote('lair:request', async (ctx, connection, _event, request: unknown) => {
    const hostId = ctx.targetId;
    const candidate = (request ?? {}) as { kind?: unknown; os?: unknown; action?: unknown; engine?: unknown; accountId?: unknown; target?: unknown };
    const prefs = prefsOf(ctx);
    // Remote windows change guest notifications unless target is host, which follows the normal path below.
    if (candidate.kind === 'set-notifications' && candidate.target !== 'host') {
      const enabled = candidate.os === true;
      if (prefs.notifications !== enabled) {
        writeGuestPrefs(deps.dataDirectory, hostId, { ...prefs, notifications: enabled });
        deps.send.toTarget(hostId, 'lair:changed', [null], { except: ctx });
      }
      const snapshot = patchSnapshot(await forward(connection, 'lair:request', [{ kind: 'snapshot' }]), prefsOf(ctx)) as Snapshot;
      // Check local OS notification permission on enable, as for local notifications.
      if (candidate.os === true && snapshot?.notifications) {
        const problem = await deps.confirmNotifications();
        if (problem) snapshot.notifications.problem = problem;
      }
      return snapshot;
    }
    // Remote windows skip terminal status signals and forward first-run setup to the host.
    if (candidate.kind === 'terminal-signal') return patchSnapshot(await forward(connection, 'lair:request', [{ kind: 'snapshot' }]), prefs);
    // Remote protocol 31 adds optional originPage to the body. The host gate extracts it into request metadata
    // to route AI screen commands back to this page. Older hosts or missing IDs use the last focused page.
    const body = request !== null && typeof request === 'object' && !Array.isArray(request) ? { ...request, originPage: ctx.pageId } : request;
    const result = patchSnapshot(await forward(connection, 'lair:request', [body]), prefsOf(ctx));
    if ((candidate.kind === 'engine-login' || candidate.kind === 'account-login') && candidate.action === 'open') {
      await deps.openLogins(result as Snapshot, candidate);
    }
    // Open a locally initiated login URL once in the local browser when the initial reply or a later listing supplies it.
    const loginWaits = hostScope(hostId).loginWaits;
    if (candidate.action === 'start' && candidate.kind === 'engine-login' && typeof candidate.engine === 'string') loginWaits.set(`engine:${candidate.engine}`, Date.now() + 180_000);
    if (candidate.action === 'start' && candidate.kind === 'account-login' && typeof candidate.accountId === 'string') loginWaits.set(`account:${candidate.accountId}`, Date.now() + 180_000);
    if (loginWaits.size && result && typeof result === 'object' && 'engines' in (result as object)) {
      // Propagate open failures to the login request itself. For later queries, log the failure and preserve the reply.
      const loginRequest = candidate.kind === 'engine-login' || candidate.kind === 'account-login';
      try { await openStartedLogins(hostId, result as Snapshot); }
      catch (error) { if (loginRequest) throw error; deps.log(`로그인 주소를 열지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
    }
    return result;
  });
  // List and open editors on the connected computer.
  deps.remote('lair:editors', async (_ctx, connection) => {
    try { return await connection.call('remote:editors', [], { mutate: false }); }
    catch (error) { throw plainError(error); }
  });
  deps.remote('lair:open-in-editor', async (_ctx, connection, _event, request: unknown) => {
    // Reject app selection locally because the picker would open on the host screen.
    if ((request as { editor?: unknown } | null)?.editor === CHOOSE_EDITOR_ID) throw new Error(desktopText('desktop.editor.chooseNotRemote'));
    try { await connection.call('remote:open-in-editor', [request], { mutate: true }); }
    catch (error) { throw plainError(error); }
  });
  const ask = (ctx: PageContext, options: Electron.MessageBoxOptions) => ownedMessageBox(options, ownerOf(ctx));
  /**
   * Show host blockers. Ask for overrides only if all are overridable (running terminals, unsaved text, temporary chats).
   * Return the overrides or null on cancellation or a hard block. Rethrow unrelated errors.
   */
  const resolveBlockers = async (ctx: PageContext, what: 'restart' | 'restore', error: unknown, resolve: RemoteResolve): Promise<RemoteResolve | null> => {
    const refusal = error as { code?: unknown; detail?: { blockers?: unknown } } | null;
    const blockers = refusal?.detail?.blockers;
    if (refusal?.code !== 'pc-blocked' || !Array.isArray(blockers)) throw plainError(error);
    const detail = (blockers as RemoteBlocker[]).map(blockerLine).join('\n');
    if (!(blockers as RemoteBlocker[]).every(item => item.kind === 'busy-terminals' || item.kind === 'unsaved' || item.kind === 'temporary')) {
      await ask(ctx, { type: 'info', message: what === 'restart' ? t('desktopRemote.mode.cannotRestart') : t('desktopRemote.mode.cannotRestore'), detail, buttons: [t('desktopRemote.mode.ok')] });
      return null;
    }
    const answer = await ask(ctx, { type: 'warning', message: what === 'restart' ? t('desktopRemote.mode.handOverRestart') : t('desktopRemote.mode.handOverRestore'), detail, buttons: [t('desktopRemote.mode.back'), t('desktopRemote.mode.handOverContinue')], defaultId: 0, cancelId: 0 });
    if (answer.response !== 1) return null;
    return { ...resolve, ...((blockers as RemoteBlocker[]).some(item => item.kind === 'busy-terminals') ? { closeTerminals: true } : {}),
      ...((blockers as RemoteBlocker[]).some(item => item.kind === 'unsaved') ? { discardUnsaved: true } : {}),
      ...((blockers as RemoteBlocker[]).some(item => item.kind === 'temporary') ? { endTemporary: true } : {}) };
  };
  /** Retry with overrides until completion or return null on cancellation. */
  const withBlockers = async (ctx: PageContext, what: 'restart' | 'restore', run: (resolve: RemoteResolve) => Promise<unknown>): Promise<unknown> => {
    let resolve: RemoteResolve = {};
    for (;;) {
      try { return await run(resolve); }
      catch (error) {
        const next = await resolveBlockers(ctx, what, error, resolve);
        if (!next) return null;
        resolve = next;
      }
    }
  };
  // Restart the host from a remote window. Confirm listed blockers here and reconnect automatically when the host returns.
  deps.remote('lair:restart', async (ctx, connection) => {
    await withBlockers(ctx, 'restart', resolve => connection.call('remote:restart', [{ resolve }], { mutate: true }));
  });
  // For history backup, restore and production Lair import, pick host folders in the UI and show native confirmations and results here.
  // Progress belongs to the requesting page. The lock prevents overlapping operations after a reload.
  const sendRecordsPhase = (page: PageScope, phase: RecordsPhase): void => {
    page.recordsPhaseNow = phase.active ? phase : null;
    deps.send.toOwner(page.ctx, 'lair:records-phase', phase);
  };
  // Start the interval when work calls open, after confirmation dialogs.
  const recordsWait = async <T>(page: PageScope, kind: RecordsPhase['kind'], step: 'inspect' | 'run', work: (open: () => void) => Promise<T>): Promise<T> => {
    let opened = false;
    const open = (): void => {
      if (opened) return;
      opened = true;
      sendRecordsPhase(page, { kind, step, active: true });
    };
    try { return await work(open); } finally { if (opened) sendRecordsPhase(page, { kind, step: null, active: true }); }
  };
  const records = async (ctx: PageContext, page: PageScope, value: { kind?: unknown; path?: unknown; folder?: unknown; uploads?: unknown }, connection: GuestConnection): Promise<unknown> => {
    const kind = value.kind;
    if (kind !== 'backup' && kind !== 'restore' && kind !== 'import') throw new Error(t('desktopRemote.mode.notAllowed'));
    // Wait for the previous operation so a reconnect result dialog during attachment folder selection cannot drop the second request. The UI blocks duplicate starts.
    while (page.recordsRunning) await page.flowDone;
    page.recordsRunning = true;
    page.flowDone = new Promise<void>(done => { page.endFlow = done; });
    sendRecordsPhase(page, { kind, step: null, active: true });
    try {
      if (kind === 'backup') {
        const result = await recordsWait(page, 'backup', 'run', open => connection.call('remote:backup', [{ path: value.path }], { mutate: true, long: true, beforeSend: open })) as RecordsBackup;
        await ask(ctx, { ...backupMessage(result), buttons: [t('desktopRemote.mode.ok')] });
        return null;
      }
      if (kind === 'restore') {
        const { backup, currentSessions } = await recordsWait(page, 'restore', 'inspect', open => { open(); return connection.call('remote:restore-inspect', [{ path: value.path }], { mutate: false, long: true }); }) as { backup: BackupInspection; currentSessions: number };
        const answer = await ask(ctx, { type: 'warning', buttons: [t('desktopRemote.mode.restoreAndRestart'), t('desktopRemote.mode.cancel')], defaultId: 1, cancelId: 1,
          message: t('desktopRemote.mode.restoreTitle'), detail: restoreQuestion(backup, currentSessions) });
        if (answer.response !== 0) return null;
        // Persist before sending so reconnect can query the result after a host restart, lost reply or local app restart.
        const restoreId = randomUUID();
        const hostId = ctx.targetId;
        writeRestoreWait(deps.dataDirectory, { hostId, id: restoreId, askedAt: Date.now() });
        let started = false;
        try {
          started = Boolean(await withBlockers(ctx, 'restore', resolve => {
            page.restoreRunning = restoreId;
            return recordsWait(page, 'restore', 'run', open => connection.call('remote:restore', [{ path: value.path, confirmed: true, resolve, restoreId }], { mutate: true, long: true, beforeSend: open }));
          }));
        }
        catch (error) {
          // Keep waiting on disconnect or unknown outcome because the host may have restored successfully.
          const code = (error as { code?: unknown } | null)?.code;
          if (code !== 'unknown' && code !== 'disconnected' && code !== 'timeout') clearRestoreWait(deps.dataDirectory, hostId, restoreId);
          throw error;
        }
        finally { if (page.restoreRunning === restoreId) page.restoreRunning = null; }
        if (!started) clearRestoreWait(deps.dataDirectory, hostId, restoreId);
        return null;
      }
      const uploads = typeof value.uploads === 'string' ? value.uploads : undefined;
      const preview = await recordsWait(page, 'import', 'inspect', open => { open(); return connection.call('remote:import-inspect', [{ folder: value.folder, ...(uploads ? { uploads } : {}) }], { mutate: false, long: true }); }) as LairImportPreview;
      if (!preview.fresh) { await ask(ctx, { type: 'info', buttons: [t('desktopRemote.mode.ok')], message: t('desktopRemote.mode.nothingToImport'), detail: importNothingDetail(preview) }); return null; }
      // Ask again for actual attachments in the production Lair store's data/uploads. The UI retries after selection as for local imports.
      if (preview.attachments.total && !('uploads' in value)) {
        const pick = await ask(ctx, { type: 'question', buttons: [t('desktopRemote.mode.pickUploads'), t('desktopRemote.mode.keepNamesOnly'), t('desktopRemote.mode.cancel')], defaultId: 0, cancelId: 2,
          message: t('desktopRemote.mode.attachmentsFound', { count: preview.attachments.total }), detail: t('desktopRemote.mode.attachmentsDetail') });
        if (pick.response === 0) return { needUploads: true };
        if (pick.response !== 1) return null;
      }
      const answer = await ask(ctx, { type: 'question', buttons: [t('desktopRemote.mode.importButton'), t('desktopRemote.mode.cancel')], defaultId: 0, cancelId: 1,
        message: t('desktopRemote.mode.importConfirm', { count: preview.fresh }), detail: importQuestion(preview) });
      if (answer.response !== 0) return null;
      const result = await recordsWait(page, 'import', 'run', open => connection.call('remote:import-run', [{ folder: value.folder, ...(uploads ? { uploads } : {}), confirmed: true }], { mutate: true, long: true, beforeSend: open })) as LairImportResult;
      await ask(ctx, { type: result.failed.length ? 'warning' : 'info', buttons: [t('desktopRemote.mode.ok')], message: t('desktopRemote.mode.imported', { count: result.imported }), detail: importResultDetail(result) });
      return null;
    } finally {
      // Hold the lock until this restore's result dialog closes.
      if (page.restoreNotice) await page.restoreNotice.catch(() => undefined);
      page.recordsRunning = false;
      sendRecordsPhase(page, { kind, step: null, active: false });
      const end = page.endFlow;
      page.endFlow = null;
      end?.();
    }
  };
  /** Check pending restores on each connection. Show results on the originating page or the last page viewing that host. */
  const checkRestore = async (connection: GuestConnection): Promise<void> => {
    const hostId = connection.state.hostId;
    const wait = readRestoreWait(deps.dataDirectory, hostId);
    if (!wait) return;
    // The host retains results for 24 hours, so discard older pending restores.
    if (Date.now() - wait.askedAt > 86_400_000) { clearRestoreWait(deps.dataDirectory, hostId, wait.id); return; }
    const running = deps.registry.pages(hostId).find(item => pageScope(item.ctx).restoreRunning === wait.id);
    const shownOn = running ?? deps.registry.lastFocused(hostId);
    if (!shownOn) return;
    const ctx = shownOn.ctx;
    const page = pageScope(ctx);
    const result = await connection.call('remote:last-restore', [], { mutate: false }).catch(() => null) as { ok: boolean; message: string; at: string; id?: string } | null;
    // Match only this restore. For older hosts without IDs, allow 5 minutes of clock skew when comparing timestamps.
    if (!result || (typeof result.id === 'string' ? result.id !== wait.id : Date.parse(result.at) < wait.askedAt - 300_000)) return;
    clearRestoreWait(deps.dataDirectory, hostId, wait.id);
    const shown = () => ask(ctx, { type: result.ok ? 'info' : 'warning', buttons: [t('desktopRemote.mode.ok')], message: result.ok ? t('desktopRemote.mode.restored') : t('desktopRemote.mode.restoreFailed'), detail: result.message });
    // If the original request is still running after disconnect, it owns the lock and its finally waits for this dialog.
    if (page.restoreRunning === wait.id) {
      sendRecordsPhase(page, { kind: 'restore', step: null, active: true });
      page.restoreNotice = shown();
      try { await page.restoreNotice; } finally { page.restoreNotice = null; }
      return;
    }
    // Wait for other history operations before acquiring the lock and opening the result dialog.
    while (page.recordsRunning) await page.flowDone;
    page.recordsRunning = true;
    page.flowDone = new Promise<void>(done => { page.endFlow = done; });
    sendRecordsPhase(page, { kind: 'restore', step: null, active: true });
    try { await shown(); }
    finally {
      page.recordsRunning = false;
      sendRecordsPhase(page, { kind: 'restore', step: null, active: false });
      const end = page.endFlow;
      page.endFlow = null;
      end?.();
    }
  };
  // Upload local files for host attachment. Confirm files over 100 MiB here before upload and show progress on the requesting page.
  const uploadAndAttach = async (ctx: PageContext, connection: GuestConnection, sessionId: unknown, values: unknown): Promise<unknown> => {
    const page = pageScope(ctx);
    if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error(t('desktopRemote.mode.badSession'));
    if (!Array.isArray(values) || values.length < 1 || values.length > ATTACHMENTS_PER_REQUEST || !values.every(path => typeof path === 'string' && isAbsolute(path))) {
      throw new Error(t('desktopRemote.mode.attachCount', { max: ATTACHMENTS_PER_REQUEST }));
    }
    if (page.attaching) throw new Error(t('desktopRemote.mode.attachBusy'));
    page.attaching = true;
    try {
      const files: Array<{ path: string; name: string; size: number }> = [];
      for (const value of values as string[]) {
        const path = await realpath(value);
        const info = await lstat(path);
        if (!info.isFile()) throw new Error(t('desktopRemote.mode.attachFolder'));
        files.push({ path, name: basename(path), size: info.size });
      }
      if (files.some(file => file.size >= LARGE_FILE)) {
        const options = { type: 'question' as const, message: t('desktopRemote.mode.largeTitle'), detail: t('desktopRemote.mode.largeAttachDetail'),
          buttons: [t('desktopRemote.mode.cancel'), t('desktopRemote.mode.uploadContinue')], defaultId: 0, cancelId: 0 };
        const answer = await ownedMessageBox(options, ownerOf(ctx));
        if (answer.response !== 1) return null;
      }
      // Resume and commit each upload separately. On later failure, return already attached IDs along with the reason.
      const attachmentIds: string[] = [];
      for (const file of files) {
        try { attachmentIds.push(await connection.uploadFile(file.path, file.name, file.size, sessionId)); }
        catch (error) { if (!attachmentIds.length) throw error; return { attachmentIds, failed: plainError(error).message } satisfies AttachConfirmed; }
      }
      // Return committed IDs (null on cancel). The UI refreshes the list and sends queued messages only once all IDs appear.
      return { attachmentIds } satisfies AttachConfirmed;
    } catch (error) {
      throw plainError(error);
    }
    finally { page.attaching = false; }
  };
  /** Parent the file picker to the requesting page's window. */
  const chooseFiles = async (ctx: PageContext): Promise<string[] | null> => {
    const owner = ownerOf(ctx);
    const options: Electron.OpenDialogOptions = { title: t('desktopRemote.mode.chooseFilesTitle'), properties: ['openFile', 'multiSelections'] };
    const selected = owner && !owner.isDestroyed() ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    return selected.canceled || !selected.filePaths.length ? null : selected.filePaths;
  };
  deps.remote('lair:choose-files', async (ctx, connection, _event, sessionId: unknown) => {
    const chosen = await chooseFiles(ctx);
    return chosen ? uploadAndAttach(ctx, connection, sessionId, chosen) : null;
  });
  deps.remote('lair:drop-files', async (ctx, connection, _event, sessionId: unknown, paths: unknown) => uploadAndAttach(ctx, connection, sessionId, paths));
  deps.remote('lair:paste-image', async (ctx, connection, _event, sessionId: unknown) => {
    const bytes = await clipboardPng();
    requirePage(ctx);
    const folder = await mkdtemp(join(tmpdir(), 'lair-paste-'));
    const path = join(folder, `${t('desktopRemote.mode.pastedImage', { stamp: new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') })}.png`);
    try { await writeFile(path, bytes, { mode: 0o600 }); return await uploadAndAttach(ctx, connection, sessionId, [path]); }
    finally { await rm(folder, { recursive: true, force: true }).catch(() => undefined); }
  });
  // Upload preview captures and selection crops as PNGs from the local browser, like pasted images.
  deps.remote('lair:browser-attach-image', async (ctx, connection, event, sessionId: unknown, source: unknown) => {
    const item = source as { tabId?: unknown; dataUrl?: unknown; name?: unknown } | null;
    if (item?.name !== undefined && typeof item.name !== 'string') throw new Error(t('desktopRemote.mode.badImageName'));
    const request = typeof item?.tabId === 'string' ? { tabId: item.tabId } : typeof item?.dataUrl === 'string' ? { dataUrl: item.dataUrl } : null;
    if (!request) throw new Error(t('desktopRemote.mode.badBrowserImage'));
    const bytes = await deps.browserImage(event.sender, request);
    requirePage(ctx);
    const name = typeof item?.name === 'string' && item.name.length <= 80 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/.test(item.name) ? item.name : `browser-${Date.now()}.png`;
    const folder = await mkdtemp(join(tmpdir(), 'lair-browser-'));
    const path = join(folder, name);
    try {
      await writeFile(path, bytes, { mode: 0o600 });
      return await uploadAndAttach(ctx, connection, sessionId, [path]);
    }
    finally { await rm(folder, { recursive: true, force: true }).catch(() => undefined); }
  });
  // createRemoteBoardHandler in board.ts routes lair-board URLs to the host.
  // targets/target-sessions.ts binds the handler to the target session. Only image uploads belong here.
  function bytesOf(value: unknown, max: number): Buffer | null {
    if (!(value instanceof Uint8Array) || value.byteLength < 1 || value.byteLength > max) return null;
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  const uploadSource = (raw: unknown): raw is (typeof BOARD_WEB_UPLOAD_SOURCES)[number] => (BOARD_WEB_UPLOAD_SOURCES as readonly unknown[]).includes(raw);
  const finite = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e7 ? value : undefined);
  // Upload the original PNG and WebP thumbnail separately with purpose 'board'. Return the host-created card to this window.
  deps.remote('lair:board-add-image', async (_ctx, connection, _event, boardId: unknown, input: unknown) => {
    const value = (input ?? {}) as { original?: unknown; thumb?: unknown; pxW?: unknown; pxH?: unknown; source?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown };
    const original = bytesOf(value.original, BOARD_IMAGE_MAX_BYTES);
    const thumb = value.thumb === null || value.thumb === undefined ? null : bytesOf(value.thumb, BOARD_THUMB_MAX_BYTES);
    const side = (raw: unknown): raw is number => typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= BOARD_IMAGE_MAX_SIDE;
    if (typeof boardId !== 'string' || !/^[0-9a-f-]{36}$/i.test(boardId) || !original || (value.thumb != null && !thumb)
      || !side(value.pxW) || !side(value.pxH) || value.pxW * value.pxH > BOARD_IMAGE_MAX_PIXELS || !uploadSource(value.source)) {
      throw new Error(t('desktopRemote.mode.badBrowserImage'));
    }
    const x = finite(value.x); const y = finite(value.y); const w = finite(value.w); const h = finite(value.h);
    try {
      return await connection.uploadBoardImage(boardId, { original, thumb, pxW: value.pxW, pxH: value.pxH, source: value.source,
        ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}), ...(w !== undefined && w > 0 ? { w } : {}), ...(h !== undefined && h > 0 ? { h } : {}) });
    } catch (error) { throw plainError(error); }
  });
  // boardAttachImage has no path for composites or resized copies. Upload bytes for the same host checks as pasted images.
  deps.remote('lair:board-attach-image', async (ctx, connection, _event, sessionId: unknown, bytes: unknown, name: unknown) => {
    if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error(t('desktopRemote.mode.badSession'));
    const png = bytesOf(bytes, 20 * 1024 * 1024);
    if (!png) throw new Error(t('desktopRemote.mode.badBrowserImage'));
    const fileName = typeof name === 'string' && /^[^\\/:*?"<>|\u0000-\u001f.][^\\/:*?"<>|\u0000-\u001f]{0,119}$/.test(name) ? name : `board-${Date.now()}.png`;
    const page = pageScope(ctx);
    if (page.attaching) throw new Error(t('desktopRemote.mode.attachBusy'));
    page.attaching = true;
    try {
      const id = await connection.uploadBytes(png, fileName, sessionId);
      return { attachmentIds: [id] } satisfies AttachConfirmed;
    } catch (error) { throw plainError(error); }
    finally { page.attaching = false; }
  });
  // Build @tab text from a host snapshot, call attach-text and compare attachment IDs before and after to find the new one.
  // Bind to the requesting page's connection without overriding the global executor.
  const attachBuilt: GuestIpc['attachBuilt'] = async (ctx, connection, sessionId, make) => {
    if (typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error(t('desktopRemote.mode.badSession'));
    const page = pageScope(ctx);
    if (page.attaching) throw new Error(t('desktopRemote.mode.attachBusy'));
    page.attaching = true;
    try {
      const prefs = prefsOf(ctx);
      const state = patchSnapshot(await forward(connection, 'lair:request', [{ kind: 'snapshot', sessionId }]), prefs) as Snapshot;
      if (!state.session || state.session.id !== sessionId) throw new Error(t('desktopRemote.mode.badSession'));
      const before = new Set(state.session.pendingAttachments?.map(item => item.id) ?? []);
      const built = await make(state);
      const snapshot = patchSnapshot(await forward(connection, 'lair:attach-text', [sessionId, built.name, built.text]), prefs) as Snapshot;
      // As on the host, accept an ID only when exactly one new attachment matches the generated filename.
      const added = (snapshot.session?.pendingAttachments ?? []).filter(item => !before.has(item.id) && item.name === built.name);
      return { snapshot, attachmentId: added.length === 1 ? added[0].id : null };
    } finally { page.attaching = false; }
  };
  // Map host-verified targets to per-host guest IDs in lair-media URLs and fetch via /lair/file.
  // targets/target-sessions.ts registers the forwarding protocol per session using mediaTarget.
  const mediaAddress = (hostId: string, target: unknown, media: string): string => {
    const mediaTargets = hostScope(hostId).mediaTargets;
    const key = JSON.stringify(target);
    for (const [token, entry] of mediaTargets) {
      if (entry.target !== key || entry.media !== media) continue;
      mediaTargets.delete(token);
      mediaTargets.set(token, entry);
      return `lair-media://v/${token}`;
    }
    const token = randomUUID();
    mediaTargets.set(token, { target: key, media });
    while (mediaTargets.size > 512) mediaTargets.delete(mediaTargets.keys().next().value!);
    return `lair-media://v/${token}`;
  };
  const entryOf = (hostId: string, address: unknown) => typeof address === 'string' && address.startsWith('lair-media://v/') ? hostScope(hostId).mediaTargets.get(address.slice('lair-media://v/'.length)) : undefined;
  deps.remote('lair:file-media', async (ctx, connection, _event, target: unknown) => {
    const value = await connection.call('lair:file-media', [target], { mutate: false }).catch(() => null) as { media?: unknown } | null;
    return typeof value?.media === 'string' ? mediaAddress(ctx.targetId, target, value.media) : null;
  });
  // The host omits preview data URLs. Fetch images via the same ID route.
  deps.remote('lair:preview-file', async (ctx, connection, _event, target: unknown) => {
    let preview: (FilePreview & { remoteImage?: boolean }) | null;
    try { preview = await connection.call('lair:preview-file', [target], { mutate: false, long: true }) as typeof preview; }
    catch (error) { throw plainError(error); }
    if (!preview || preview.kind !== 'image' || !preview.remoteImage) return preview;
    const { remoteImage: _remoteImage, ...rest } = preview;
    return { ...rest, dataUrl: mediaAddress(ctx.targetId, target, 'image') };
  });
  // Fetch waveform audio only by a guest-issued audio ID and reject files over 64 MiB.
  deps.remote('lair:file-audio-data', async (ctx, connection, _event, address: unknown) => {
    const entry = entryOf(ctx.targetId, address);
    if (!entry || entry.media !== 'audio') return null;
    try {
      const response = await connection.fetchFile(JSON.parse(entry.target), null);
      if (response.statusCode !== 200) { response.resume(); return null; }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) { size += (chunk as Buffer).length; if (size > 64 * 1024 * 1024) { response.destroy(); return null; } chunks.push(chunk as Buffer); }
      return Buffer.concat(chunks);
    } catch { return null; }
  });
  // Cache host-generated diagnostic text on the guest and save through the guest dialog.
  deps.remote('lair:build-diagnostics', async (ctx, connection, _event, sections: unknown) => {
    const diagnostics = hostScope(ctx.targetId).diagnostics;
    const value = await forward(connection, 'lair:build-diagnostics', [sections]) as { id?: unknown; text?: unknown } | null;
    if (typeof value?.id === 'string' && typeof value.text === 'string') {
      diagnostics.set(value.id, value.text);
      while (diagnostics.size > 8) diagnostics.delete(diagnostics.keys().next().value!);
    }
    return value;
  });
  // Stream host bytes to a new file chosen on the guest for copies, chat exports, diagnostics and host logs.
  // The requesting page owns save progress and its window parents the dialog.
  const exclusiveSave = async <T>(ctx: PageContext, connection: GuestConnection, work: (connection: GuestConnection) => Promise<T>): Promise<T> => {
    const page = pageScope(ctx);
    if (page.saving) throw new Error(t('desktopRemote.mode.savingBusy'));
    page.saving = true;
    try { return await work(connection); }
    catch (error) { throw plainError(error); }
    finally { page.saving = false; }
  };
  const downloads = (name: string) => join(app.getPath('downloads'), name);
  deps.remote('lair:save-file-copy', async (ctx, connection, _event, target: unknown) => {
    return exclusiveSave(ctx, connection, async current => {
      const info = await current.call('remote:file-info', [target], { mutate: false }) as FileInfo | null;
      if (!info || typeof info.name !== 'string' || !Number.isSafeInteger(info.size)) throw new Error(t('desktopRemote.mode.badFileInfo'));
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.copyTitle'), buttonLabel: t('desktopRemote.mode.copyButton'), defaultPath: downloads(safeName(info.name, 'lair-copy')),
        message: t('desktopRemote.mode.copyMessage') });
      if (!destination) return null;
      return current.receiveTo((range, ifRange) => current.fetchFile(target, range, ifRange), destination.path, destination.target);
    });
  });
  // Call remote:file-info directly for result card metadata (fileInfo). Return null on failure.
  deps.remote('lair:file-info', async (_ctx, connection, _event, target: unknown) => connection.call('remote:file-info', [target], { mutate: false }).catch(() => null));
  // Copy only host-confirmed image previews to the local clipboard using the save-copy stream, capped at 20 MiB.
  // Return false for non-images or failed downloads so the UI reports failure. Check page liveness just before writing.
  deps.remote('lair:copy-image', async (ctx, connection, _event, target: unknown): Promise<boolean> => {
    try {
      const preview = await connection.call('lair:preview-file', [target], { mutate: false, long: true }) as FilePreview | null;
      if (preview?.kind !== 'image') return false;
      let image: NativeImage;
      // Prefer the host's PNG rendering of SVG. Fetch the original only for raster images without a data URL.
      if (typeof preview.dataUrl === 'string' && preview.dataUrl.startsWith('data:image/png;base64,')) image = nativeImage.createFromDataURL(preview.dataUrl);
      else {
        const response = await connection.fetchFile(target, null);
        if (response.statusCode !== 200) { response.resume(); return false; }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += (chunk as Buffer).length;
          if (size > 20 * 1024 * 1024) { response.destroy(); return false; }
          chunks.push(chunk as Buffer);
        }
        image = nativeImage.createFromBuffer(Buffer.concat(chunks));
      }
      if (image.isEmpty() || !pageLive(ctx)) return false;
      // Electron 44 writes PNG via ClipboardItem only, matching the read API in file-input.ts.
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
      return true;
    } catch { return false; }
  });
  // Keep the host browser-capture dataUrl only for this evidence capture copy or save call.
  const captureRefOf = (value: unknown): { sessionId: string; turnId: string; captureId: string } | null => {
    const ref = value as { sessionId?: unknown; turnId?: unknown; captureId?: unknown } | null;
    const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
    if (!ref || typeof ref.sessionId !== 'string' || !uuid.test(ref.sessionId) || typeof ref.turnId !== 'string' || !uuid.test(ref.turnId)
      || typeof ref.captureId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(ref.captureId)) return null;
    return { sessionId: ref.sessionId, turnId: ref.turnId, captureId: ref.captureId };
  };
  const captureDataUrl = async (connection: GuestConnection, ref: { sessionId: string; turnId: string; captureId: string }): Promise<string | null> => {
    const result = await connection.call('lair:request', [{ kind: 'browser-capture', ...ref }], { mutate: false }) as { dataUrl?: unknown } | null;
    return typeof result?.dataUrl === 'string' && result.dataUrl.startsWith('data:image/') ? result.dataUrl : null;
  };
  deps.remote('lair:copy-capture', async (ctx, connection, _event, value: unknown): Promise<boolean> => {
    const ref = captureRefOf(value);
    if (!ref) return false;
    try {
      const dataUrl = await captureDataUrl(connection, ref);
      if (!dataUrl) return false;
      const image = nativeImage.createFromDataURL(dataUrl);
      if (image.isEmpty() || !pageLive(ctx)) return false;
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
      return true;
    } catch { return false; }
  });
  deps.remote('lair:save-capture', async (ctx, connection, _event, value: unknown, suggestedName: unknown) => {
    const ref = captureRefOf(value);
    if (!ref) throw new Error(t('desktopRemote.mode.badFileInfo'));
    return exclusiveSave(ctx, connection, async current => {
      const dataUrl = await captureDataUrl(current, ref);
      const marker = dataUrl ? dataUrl.indexOf(';base64,') : -1;
      if (!dataUrl || marker < 0) throw new Error(t('desktopRemote.mode.badFileInfo'));
      const bytes = Buffer.from(dataUrl.slice(marker + 8), 'base64');
      if (bytes.byteLength === 0 || bytes.byteLength > 20 * 1024 * 1024) throw new Error(t('desktopRemote.mode.badFileInfo'));
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.copyTitle'), buttonLabel: t('desktopRemote.mode.copyButton'),
        defaultPath: downloads(safeName(suggestedName, 'lair-capture.jpg')), message: t('desktopRemote.mode.copyMessage') });
      if (!destination) return null;
      await saveBytes(destination.path, bytes, destination.target);
      return { path: destination.path, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
  });
  deps.remote('lair:export-session', async (ctx, connection, _event, sessionId: unknown) => {
    return exclusiveSave(ctx, connection, async current => {
      const made = await current.call('remote:export-session', [sessionId], { mutate: false, long: true }) as { downloadId: string; name: string };
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.exportTitle'), buttonLabel: t('desktopRemote.mode.exportButton'), defaultPath: downloads(safeName(made.name, 'lair-conversation.md')),
        filters: [{ name: 'Markdown', extensions: ['md'] }], message: t('desktopRemote.mode.exportMessage') });
      if (!destination) return null;
      return current.receiveTo((range, ifRange) => current.fetchDownload(made.downloadId, range, ifRange), destination.path, destination.target);
    });
  });
  deps.remote('lair:delegation-export', async (ctx, connection, _event, sessionId: unknown, delegationId: unknown) => {
    return exclusiveSave(ctx, connection, async current => {
      const made = await current.call('remote:export-delegation', [sessionId, delegationId], { mutate: false, long: true }) as { downloadId: string; name: string };
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.delegationExportTitle'), buttonLabel: t('desktopRemote.mode.exportButton'), defaultPath: downloads(safeName(made.name, 'lair-delegation.md')),
        filters: [{ name: 'Markdown', extensions: ['md'] }], message: t('desktopRemote.mode.delegationExportMessage') });
      if (!destination) return null;
      return current.receiveTo((range, ifRange) => current.fetchDownload(made.downloadId, range, ifRange), destination.path, destination.target);
    });
  });
  // Export notes like conversations.
  deps.remote('lair:note-export', async (ctx, connection, _event, id: unknown) => {
    return exclusiveSave(ctx, connection, async current => {
      const made = await current.call('remote:export-note', [id], { mutate: false, long: true }) as { downloadId: string; name: string };
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.noteExportTitle'), buttonLabel: t('desktopRemote.mode.exportButton'), defaultPath: downloads(safeName(made.name, 'lair-note.md')),
        filters: [{ name: 'Markdown', extensions: ['md'] }], message: t('desktopRemote.mode.noteExportMessage') });
      if (!destination) return null;
      return current.receiveTo((range, ifRange) => current.fetchDownload(made.downloadId, range, ifRange), destination.path, destination.target);
    });
  });
  // Save the selected file version using the conversation export flow.
  deps.remote('lair:save-version-copy', async (ctx, connection, _event, folder: unknown, path: unknown, id: unknown) => {
    return exclusiveSave(ctx, connection, async current => {
      const made = await current.call('remote:version-copy', [{ folder, path, id }], { mutate: false, long: true }) as { downloadId: string; name: string };
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.copyTitle'), buttonLabel: t('desktopRemote.mode.copyButton'), defaultPath: downloads(safeName(made.name, 'lair-version-copy')),
        message: t('desktopRemote.mode.copyMessage') });
      if (!destination) return null;
      return current.receiveTo((range, ifRange) => current.fetchDownload(made.downloadId, range, ifRange), destination.path, destination.target);
    });
  });
  deps.remote('lair:save-diagnostics', async (ctx, connection, _event, id: unknown) => {
    const text = typeof id === 'string' ? hostScope(ctx.targetId).diagnostics.get(id) : undefined;
    if (!text) throw new Error(t('desktopRemote.mode.diagRegenerate'));
    return exclusiveSave(ctx, connection, async () => {
      const now = new Date();
      const pad = (value: number) => String(value).padStart(2, '0');
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.diagTitle'), buttonLabel: t('desktopRemote.mode.diagButton'),
        defaultPath: downloads(`lair-diagnostics-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.md`),
        filters: [{ name: 'Markdown', extensions: ['md'] }], message: t('desktopRemote.mode.diagMessage') });
      if (!destination) return null;
      const bytes = Buffer.from(text, 'utf8');
      await saveBytes(destination.path, bytes, destination.target, 0o644);
      return { path: destination.path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
  });
  deps.remote('lair:copy-text', async (_ctx, _connection, _event, text: unknown) => {
    if (typeof text !== 'string' || text.length > 2_000_000) throw new Error(t('desktopRemote.mode.badCopyText'));
    clipboard.writeText(text);
  });
  // Open local logs or download a copy of host logs via logs.download.
  // Settings specifies the log target. Prompt when omitted.
  deps.remote('lair:open-log-folder', async (ctx, connection, _event, which: unknown) => {
    const hostName = connection.state.hostName;
    let choice = which === 'this' ? 1 : which === 'host' ? 2 : 0;
    if (!choice) {
      const options = { type: 'question' as const, message: t('desktopRemote.mode.logQuestion'), detail: t('desktopRemote.mode.logDetail', { host: hostName }),
        buttons: [t('desktopRemote.mode.cancel'), t('desktopRemote.mode.logOpenLocal'), t('desktopRemote.mode.logFetchHost')], defaultId: 1, cancelId: 0 };
      choice = (await ownedMessageBox(options, ownerOf(ctx))).response;
    }
    if (choice === 1) { deps.openLogFolder(); return; }
    if (choice !== 2) return;
    await exclusiveSave(ctx, connection, async current => {
      const made = await current.call('remote:logs', [{ kind: 'download', name: 'lair.log' }], { mutate: false, long: true }) as { downloadId: string };
      const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.logFetchHost'), buttonLabel: t('desktopRemote.mode.logSaveButton'), defaultPath: downloads(`lair-host-${safeName(hostName, 'host')}.log`),
        message: t('desktopRemote.mode.logSaveMessage') });
      if (!destination) return;
      const saved = await current.receiveTo((range, ifRange) => current.fetchDownload(made.downloadId, range, ifRange), destination.path, destination.target);
      shell.showItemInFolder(saved.path);
    });
  });
  // Open terminal links in the local browser with the same web-only URL checks as local links.
  deps.remote('lair:open-link', async (_ctx, _connection, _event, url: unknown) => {
    if (typeof url !== 'string' || url.length > 4096 || !/^https?:\/\/[^\s]+$/i.test(url)) throw new Error(t('desktopRemote.mode.webOnly'));
    await shell.openExternal(url);
  });

  /** Transfer one port to the requesting page. If gone or transfer fails, close both ports and return false. */
  const handOver = (ctx: PageContext, channel: 'lair:terminal-port' | 'lair:screen-port', keep: MessagePortMain, give: MessagePortMain): boolean => {
    try {
      const entry = deps.registry.entry(ctx);
      if (!entry) throw new Error('page gone');
      entry.contents.postMessage(channel, null, [give]);
      return true;
    } catch {
      keep.close();
      try { give.close(); } catch { /* Already transferred or closed. */ }
      return false;
    }
  };

  // Connect the renderer to /lair/terminal over WebSocket on request. Reattach to previous terminals on reconnect
  // and sync from snapshots. Drop offline input and notify the UI when the host terminal helper exits (reset).
  // Scope streams and ports to each connection and page. A new connect closes only that page's previous port.
  const openTerminalStream = (page: PageScope, connection: GuestConnection): void => {
    if (page.terminalStream) return;
    const stream = connection.terminalStream({
      log: deps.log,
      onOpen: () => {
        if (page.terminalColors) stream.send({ t: 'colors', colors: page.terminalColors });
        for (const [id, visible] of page.attached) {
          stream.send({ t: 'attach', id, visible });
          const size = page.sizes.get(id);
          if (size) stream.send({ t: 'resize', id, ...size });
        }
      },
      onMessage: message => {
        if (message.t === 'reset') {
          page.attached.clear();
          page.sizes.clear();
          deps.send.toOwner(page.ctx, 'lair:terminal-reset');
          return;
        }
        if (message.t === 'gone' && typeof message.id === 'string') { page.attached.delete(message.id); page.sizes.delete(message.id); }
        try { page.terminalPort?.postMessage(message); } catch { /* Renderer closing. */ }
      },
    });
    page.terminalStream = stream;
    stream.start();
  };
  deps.remote('lair:terminal-connect', (ctx, connection) => {
    const page = pageScope(ctx);
    const previous = page.terminalPort;
    page.terminalPort = null;
    previous?.close();
    for (const id of page.attached.keys()) page.terminalStream?.send({ t: 'detach', id });
    page.attached.clear();
    page.sizes.clear();
    const { port1, port2 } = new MessageChannelMain();
    page.terminalPort = port1;
    port1.on('message', ({ data }) => {
      const message = data as { t?: unknown; id?: unknown; visible?: unknown; colors?: unknown; cols?: unknown; rows?: unknown } | null;
      if (!message || typeof message !== 'object') return;
      if (message.t === 'attach' && typeof message.id === 'string') page.attached.set(message.id, message.visible === true);
      else if (message.t === 'detach' && typeof message.id === 'string') { page.attached.delete(message.id); page.sizes.delete(message.id); }
      else if (message.t === 'resize' && typeof message.id === 'string') page.sizes.set(message.id, { cols: message.cols, rows: message.rows });
      else if (message.t === 'visible' && typeof message.id === 'string' && page.attached.has(message.id)) page.attached.set(message.id, message.visible === true);
      else if (message.t === 'colors') page.terminalColors = message.colors;
      // Drop while disconnected. Replay the attach and visibility state recorded above on reconnect.
      page.terminalStream?.send(message);
    });
    port1.on('close', () => {
      if (page.terminalPort !== port1) return;
      page.terminalPort = null;
      for (const id of page.attached.keys()) page.terminalStream?.send({ t: 'detach', id });
      page.attached.clear();
      page.sizes.clear();
    });
    port1.start();
    openTerminalStream(page, connection);
    handOver(ctx, 'lair:terminal-port', port1, port2);
  });
  /** Close only this page's terminal stream and port on disposal or disconnect. */
  const closeTerminal = (page: PageScope): void => {
    const port = page.terminalPort;
    page.terminalPort = null;
    port?.close();
    page.terminalStream?.stop();
    page.terminalStream = null;
    page.attached.clear();
    page.sizes.clear();
  };
  // Upload dropped local files as terminal copies and return host paths. Never insert guest paths into a host shell.
  // Shared by lair:terminal-copies and multi-chat staging. Return null if large-file confirmation is canceled.
  const copyToHost = async (ctx: PageContext, connection: GuestConnection, values: unknown): Promise<string[] | null> => {
    const page = pageScope(ctx);
    if (!Array.isArray(values) || values.length < 1 || values.length > TERMINAL_COPIES_PER_DROP || !values.every(path => typeof path === 'string' && isAbsolute(path))) {
      throw new Error(t('desktopRemote.mode.dropCount', { max: TERMINAL_COPIES_PER_DROP }));
    }
    if (page.copying) throw new Error(t('desktopRemote.mode.dropBusy'));
    page.copying = true;
    try {
      const files: Array<{ path: string; name: string; size: number }> = [];
      for (const value of values as string[]) {
        const path = await realpath(value);
        const info = await lstat(path);
        if (!info.isFile()) throw new Error(t('desktopRemote.mode.dropFolder'));
        files.push({ path, name: basename(path), size: info.size });
      }
      if (files.some(file => file.size >= LARGE_FILE)) {
        const answer = await ask(ctx, { type: 'question', message: t('desktopRemote.mode.largeTitle'), detail: t('desktopRemote.mode.largeDropDetail'),
          buttons: [t('desktopRemote.mode.cancel'), t('desktopRemote.mode.uploadContinue')], defaultId: 0, cancelId: 0 });
        if (answer.response !== 1) return null;
      }
      const paths: string[] = [];
      for (const file of files) paths.push(await connection.uploadTerminalCopy(file.path, file.name, file.size));
      return paths;
    } catch (error) { throw plainError(error); }
    finally { page.copying = false; }
  };
  deps.remote('lair:terminal-copies', async (ctx, connection, _event, values: unknown) => copyToHost(ctx, connection, values));
  // Upload selected files, dropped paths and pasted images as host terminal copies for multi-chat staging,
  // then call multi-stage-add. Reuse lair:terminal-copies confirmation. Upload and request gates check phone permissions.
  deps.remote('lair:stage-files', async (ctx, connection, _event, stageId: unknown, method: unknown, values: unknown) => {
    if (typeof stageId !== 'string' || !/^[0-9a-f-]{36}$/i.test(stageId)) throw new Error(t('desktopRemote.mode.badSession'));
    let copies: string[] | null;
    if (method === 'choose') {
      const chosen = await chooseFiles(ctx);
      if (!chosen) return null;
      copies = await copyToHost(ctx, connection, chosen);
    } else if (method === 'paste') {
      const bytes = await clipboardPng();
      requirePage(ctx);
      const folder = await mkdtemp(join(tmpdir(), 'lair-paste-'));
      const path = join(folder, `${t('desktopRemote.mode.pastedImage', { stamp: new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') })}.png`);
      try { await writeFile(path, bytes, { mode: 0o600 }); copies = await copyToHost(ctx, connection, [path]); }
      finally { await rm(folder, { recursive: true, force: true }).catch(() => undefined); }
    } else if (method === 'drop') copies = await copyToHost(ctx, connection, values);
    else throw new Error(t('desktopRemote.mode.badSession'));
    if (!copies) return null;
    return await forward(connection, 'lair:request', [{ kind: 'multi-stage-add', stageId, paths: copies }]);
  });
  // Connect to /lair/screen via WebSocket on demand and forward chunks immediately without buffering.
  // Transfer clipboard text only on user action. For paste, set the host clipboard before the UI sends the shortcut.
  // Copy retrieves host text into the local clipboard. The renderer never reads the clipboard directly.
  // Scope ports and streams by connection and requesting page. A new connect closes only this page's prior pair.
  const closeScreen = (page: PageScope): void => {
    const port = page.screenPort;
    page.screenPort = null;
    port?.close();
    page.screenStream?.stop();
    page.screenStream = null;
  };
  deps.remote('lair:screen-connect', (ctx, connection) => {
    const page = pageScope(ctx);
    closeScreen(page);
    const { port1, port2 } = new MessageChannelMain();
    page.screenPort = port1;
    /** Send messages or access the clipboard only while this page is live and still owns the port. */
    const current = (): boolean => page.screenPort === port1 && pageLive(ctx);
    const post = (message: unknown) => { if (page.screenPort === port1) { try { port1.postMessage(message); } catch { /* Renderer closing. */ } } };
    const stream = connection.screenStream({
      log: deps.log,
      onOpen: () => post({ t: 'open' }),
      onJson: (message, bytes) => {
        if (message.t === 'clipboard') {
          const text = typeof message.text === 'string' ? message.text : '';
          if (!current()) return;
          void clipboard.writeText(text).then(() => post({ t: 'clipboard-done', length: text.length }), () => post({ t: 'clipboard-done', length: -1 }));
          return;
        }
        post({ ...message, bytes });
      },
      // Copy only this slice because chunks may share a connection buffer.
      onBinary: data => post({ t: 'frame', data: new Uint8Array(data) }),
      onClosed: info => post({ t: 'closed', ...info }),
    });
    page.screenStream = stream;
    stream.start();
    port1.on('message', ({ data }) => {
      const message = data as { t?: unknown; id?: unknown; text?: unknown } | null;
      if (!message || typeof message !== 'object' || !current() || page.screenStream !== stream) return;
      if (message.t === 'guest-log') {
        if (typeof message.text === 'string') deps.log(message.text.slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''));
        return;
      }
      if (message.t === 'paste') {
        void clipboard.readText().then(text => {
          // Skip host input if the page closed or changed ports during the clipboard read.
          if (!current() || page.screenStream !== stream) return;
          if (text.length > SCREEN_CLIPBOARD_MAX) { post({ t: 'paste-done', id: message.id, ok: false, message: t('desktopRemote.mode.clipboardTooLong') }); return; }
          post({ t: 'paste-done', id: message.id, ok: stream.send({ t: 'clipboard-set', text }), empty: !text });
        }, () => post({ t: 'paste-done', id: message.id, ok: false, message: t('desktopRemote.mode.clipboardUnreadable') }));
        return;
      }
      if (message.t === 'reconnect') { stream.restart(); return; }
      stream.send(message);
    });
    port1.on('close', () => {
      if (page.screenPort !== port1) return;
      page.screenPort = null;
      page.screenStream?.stop();
      page.screenStream = null;
    });
    port1.start();
    handOver(ctx, 'lair:screen-port', port1, port2);
  });
  // Remote connection settings and readiness checks are host-window only. Forward only HOST_ADMIN_ACTIONS when the host advertises 'host-admin'.
  deps.remote('lair:remote-host', async (ctx, connection, _event, action: unknown) => {
    const kind = (action as { kind?: unknown } | null)?.kind;
    if (typeof kind !== 'string' || !Object.hasOwn(HOST_ADMIN_ACTIONS, kind)) throw new Error(t('desktopRemote.mode.hostSettingsLocked'));
    if (!(connection.state.hostFeatures ?? []).includes('host-admin')) throw new Error(t('desktopRemote.mode.hostSettingsLocked'));
    try {
      return await connection.call('remote:host-admin', [action], { mutate: HOST_ADMIN_ACTIONS[kind as HostAdminKind] === 'change' });
    } catch (error) { throw plainError(error); }
  });
  // Exclude the host currently viewed when adding a host in local remote settings.
  deps.remote('lair:remote-connect', async (ctx, _connection, _event, params: unknown) => {
    try { return await deps.register(ctx.targetId, params); } catch (error) { throw plainError(error); }
  });
  // On reload, query this page's history operation once. main.ts handles local windows.
  deps.remote('lair:records-phase', async ctx => pageScope(ctx).recordsPhaseNow);
  deps.remote('lair:remote-guest', async (ctx, connection, _event, action: unknown) => {
    const value = (action ?? {}) as { kind?: unknown; action?: unknown; args?: unknown };
    const hostId = ctx.targetId;
    if (value.kind === 'state') return connection.state;
    // Switch this window back to local in place, keeping connections open without restarting.
    if (value.kind === 'use-local') { try { await deps.switchTarget(ctx, 'local'); return null; } catch (error) { throw plainError(error); } }
    // List and switch registered hosts entirely in the local main process.
    if (value.kind === 'hosts') return deps.hosts(hostId);
    if (value.kind === 'switch' && typeof (value as { hostId?: unknown }).hostId === 'string') {
      const target = (value as { hostId: string }).hostId;
      if (target === hostId) throw new Error(t('desktopRemote.mode.alreadyCurrent'));
      try { await deps.switchTarget(ctx, target); return null; } catch (error) { throw plainError(error); }
    }
    if (value.kind === 'reconnect') { try { await deps.reconnect(hostId); return null; } catch (error) { throw plainError(error); } }
    if (value.kind === 'forget' && typeof (value as { hostId?: unknown }).hostId === 'string') {
      try { await deps.forget((value as { hostId: string }).hostId); return null; } catch (error) { throw plainError(error); }
    }
    if (value.kind === 'update-address' && typeof (value as { hostId?: unknown }).hostId === 'string' && typeof (value as { address?: unknown }).address === 'string') {
      const item = value as { hostId: string; address: string; code?: unknown; password?: unknown; expectedHostId?: unknown };
      if (!guestChannelOrigin(item.address)) throw new Error(t('desktopRemote.mode.hostAddress'));
      if ((item.code !== undefined && typeof item.code !== 'string') || (item.password !== undefined && typeof item.password !== 'string')
        || (item.expectedHostId !== undefined && typeof item.expectedHostId !== 'string')) throw new Error(t('desktopRemote.mode.badChangeAddress'));
      try {
        await deps.updateAddress(hostId, item.hostId, item.address, { code: item.code as string | undefined, password: item.password as string | undefined,
          expectedHostId: item.expectedHostId as string | undefined });
        return null;
      } catch (error) { throw plainError(error); }
    }
    if (value.kind === 'reregister') {
      const { address, code, password } = value as { address?: unknown; code?: unknown; password?: unknown };
      if (typeof address !== 'string' || !guestChannelOrigin(address)) throw new Error(t('desktopRemote.mode.hostAddress'));
      if ((code !== undefined && typeof code !== 'string') || (password !== undefined && typeof password !== 'string')) throw new Error(t('desktopRemote.mode.badReregister'));
      try { await deps.reregister(hostId, { address, code: code as string | undefined, password: password as string | undefined }); return null; }
      catch (error) { throw plainError(error); }
    }
    // Browse and select host folders. Use a request ID to process selection once.
    if (value.kind === 'browse' || value.kind === 'pick') {
      const { path, purpose, hidden } = value as { path?: unknown; purpose?: unknown; hidden?: unknown };
      const argument = value.kind === 'browse' && hidden === true ? { path, purpose, hidden: true } : { path, purpose };
      try { return await connection.call(`remote:${value.kind}`, [argument], { mutate: value.kind === 'pick' }); }
      catch (error) { throw plainError(error); }
    }
    if (value.kind === 'backup' || value.kind === 'restore' || value.kind === 'import') {
      try { return await records(ctx, pageScope(ctx), value as { kind: string }, connection); }
      catch (error) { throw plainError(error); }
    }
    // Host app updates retry apply with blocker overrides just like remote restart.
    if (value.kind === 'pair-cancel') return deps.pair.cancel(hostId);
    if (value.kind === 'pair-restart' && 'build' in value && typeof value.build === 'string') {
      const fromResult = 'fromResult' in value && typeof value.fromResult === 'string' ? value.fromResult : '';
      return deps.pair.start(hostId, deps.connections, value.build, fromResult,
        () => withBlockers(ctx, 'restart', resolve => connection.call('remote:update-apply', [{ resolve }], { mutate: true })),
        async () => deps.connections.get(hostId)?.call('remote:update', [{ action: 'status' }], { mutate: false }));
    }
    if (value.kind === 'update') {
      const { action, on } = value as { action?: unknown; on?: unknown };
      try {
        if (action === 'apply') return await withBlockers(ctx, 'restart', resolve => connection.call('remote:update-apply', [{ resolve }], { mutate: true }));
        if (action !== 'status' && action !== 'check' && action !== 'download' && action !== 'cancel' && action !== 'auto' && action !== 'folder') throw new Error(t('desktopRemote.mode.notAllowed'));
        return await connection.call('remote:update', [{ action, on }], { mutate: action !== 'status', long: action === 'check' || action === 'download' });
      } catch (error) { throw plainError(error); }
    }
    // The host revalidates browser panel values in main.ts 'remote:browser'.
    if (value.kind === 'browser') {
      const request = (value as { request?: unknown }).request as RemoteBrowserRequest | undefined;
      const action = request?.action;
      try {
        // Always forward basic actions. Require advertised capabilities for page, copy, library and login groups.
        const need = typeof action === 'string' ? REMOTE_BROWSER_ACTION_FEATURE.get(action) : undefined;
        if (typeof action !== 'string' || need === undefined || (need !== null && !(connection.state.hostFeatures ?? []).includes(need))) throw new Error(t('desktopRemote.mode.notAllowed'));
        // Save completed downloads, PDFs and library files to local Downloads. All three return {downloadId,name}.
        if (action === 'download-fetch' || action === 'pdf' || action === 'download-receive') {
          return await exclusiveSave(ctx, connection, async current => saveMadeDownload(current, await current.call('remote:browser', [request], { mutate: true, long: true })));
        }
        return await connection.call('remote:browser', [request], { mutate: !REMOTE_BROWSER_VIEW_ACTIONS.has(action) });
      } catch (error) { throw plainError(error); }
    }
    // To print a host tab, download the host-generated PDF to local Downloads and open the default PDF app for printing.
    if (value.kind === 'browser-print') {
      const tabId = (value as { tabId?: unknown }).tabId;
      if (typeof tabId !== 'string' || !tabId || tabId.length > 200 || !(connection.state.hostFeatures ?? []).includes(GUEST_FEATURE_REMOTE_BROWSER_PAGE)) throw new Error(t('desktopRemote.mode.notAllowed'));
      try {
        const saved = await exclusiveSave(ctx, connection, async current => saveMadeDownload(current, await current.call('remote:browser', [{ action: 'pdf', tabId }], { mutate: true, long: true })));
        const failure = await shell.openPath(saved.path);
        if (failure) throw new Error(t('desktopRemote.mode.printOpenFailed', { message: failure }));
        return saved;
      } catch (error) { throw plainError(error); }
    }
    // Upload multiple local files as host project materials under the attachment lock. Return the final list or null on cancel or empty selection.
    if (value.kind === 'source-upload') {
      const projectId = (value as { projectId?: unknown }).projectId;
      if (!(connection.state.hostFeatures ?? []).includes(GUEST_FEATURE_SOURCE_UPLOAD) || typeof projectId !== 'string' || !projectId || projectId.length > 200) throw new Error(t('desktopRemote.mode.notAllowed'));
      const page = pageScope(ctx);
      if (page.attaching) throw new Error(t('desktopRemote.mode.attachBusy'));
      page.attaching = true;
      try {
        const chosen = await chooseFiles(ctx);
        if (!chosen) return null;
        const files: Array<{ path: string; name: string; size: number }> = [];
        for (const picked of chosen) {
          const path = await realpath(picked);
          const info = await lstat(path);
          if (!info.isFile()) throw new Error(t('desktopRemote.mode.attachFolder'));
          files.push({ path, name: basename(path), size: info.size });
        }
        if (files.some(file => file.size >= LARGE_FILE)) {
          const answer = await ownedMessageBox({ type: 'question' as const, message: t('desktopRemote.mode.largeTitle'), detail: t('desktopRemote.mode.largeAttachDetail'),
            buttons: [t('desktopRemote.mode.cancel'), t('desktopRemote.mode.uploadContinue')], defaultId: 0, cancelId: 0 }, ownerOf(ctx));
          if (answer.response !== 1) return null;
        }
        let list: unknown = null;
        for (const file of files) list = await connection.uploadSourceFile(file.path, file.name, file.size, projectId);
        return list;
      } catch (error) { throw plainError(error); }
      finally { page.attaching = false; }
    }
    // Export browser action history to a new file via the local save dialog and return the saved name.
    if (value.kind === 'export-browser-record') {
      const { sessionId, turnId } = value as { sessionId?: unknown; turnId?: unknown };
      if (typeof sessionId !== 'string' || typeof turnId !== 'string') throw new Error(t('desktopRemote.mode.badSession'));
      return exclusiveSave(ctx, connection, async current => {
        const made = await current.call('remote:export-browser-record', [sessionId, turnId], { mutate: false, long: true }) as { downloadId: string; name: string };
        const destination = await pickNewFile(ownerOf(ctx), { title: t('desktopRemote.mode.browserRecordTitle'), buttonLabel: t('desktopRemote.mode.exportButton'), defaultPath: downloads(safeName(made.name, 'browser-record.html')),
          filters: [{ name: 'HTML', extensions: ['html'] }], message: t('desktopRemote.mode.browserRecordMessage') });
        if (!destination) return null;
        const saved = await current.receiveTo((range, ifRange) => current.fetchDownload(made.downloadId, range, ifRange), destination.path, destination.target);
        return basename(saved.path);
      });
    }
    // Remote device actions cover listing, renaming, revoking and disabling remote access.
    if (value.kind === 'door' && typeof value.action === 'string' && /^(device\.(list|rename|rename-other|lower-permission|revoke)|remote\.disable)$/.test(value.action)) {
      const read = value.action === 'device.list';
      try { return await connection.call(`door:${value.action}`, [value.args ?? {}], { mutate: !read }); }
      catch (error) { throw plainError(error); }
    }
    throw new Error(t('desktopRemote.mode.notAllowed'));
  });
  // Bind HTML canvas forwarding to the requesting page's connection. Apply local frame guards and isolation in this window.
  registerGuestCanvas({ remote: deps.remote,
    open: async (connection, target) => await connection.call('lair:file-canvas', [target], { mutate: false }) as { canvasId?: unknown; entry?: unknown } | null,
    internet: (connection, canvasId, on) => connection.call('lair:canvas-internet', [canvasId, on], { mutate: false }) });

  /** Clear all streams, ports and watches for this page. */
  const disposePage = (page: PageScope): void => {
    closeTerminal(page);
    closeScreen(page);
    page.watches.clear();
  };
  // Close only the affected page's resources on window close or switch. dispose unsubscribes on exit.
  const offRemove = deps.registry.onRemove(ctx => {
    const page = pageScopes.get(ctx.pageId);
    if (!page) return;
    pageScopes.delete(ctx.pageId);
    // Unsubscribe only the removed page on remote protocol 31. Other pages keep their watches. Offline cleanup runs on host connection or device teardown.
    const connection = deps.connections.get(ctx.targetId);
    if (connection) {
      for (const [channel, value] of page.watches) {
        if (value === null) continue;
        void forward(connection, channel, [null, ctx.pageId]).catch(() => undefined);
      }
    }
    disposePage(page);
  });

  return {
    mediaTarget: (hostId, token) => { const entry = hostScopes.get(hostId)?.mediaTargets.get(token); return entry ? JSON.parse(entry.target) : undefined; },
    speechChanged: (hostId, host) => {
      const targets = new Set(deps.registry.pages(hostId ?? undefined).map(page => page.ctx.targetId));
      for (const target of targets) {
        const connection = deps.connections.get(target);
        if (connection) void publishSpeech(connection, host === true).catch(() => undefined);
      }
    },
    isSaving: () => [...pageScopes.values()].some(page => page.saving),
    // On each connection check restore results and refresh host dictation status before notifying the UI, as in src/web/bridge.ts.
    connected: hostId => {
      const connection = deps.connections.get(hostId);
      if (!connection) return;
      void checkRestore(connection).catch(() => undefined);
      void publishSpeech(connection, true).catch(() => undefined);
    },
    resubscribe: hostId => {
      const connection = deps.connections.get(hostId);
      if (!connection) return;
      for (const { ctx } of deps.registry.pages(hostId)) {
        for (const [channel, value] of pageScope(ctx).watches) {
          if (value === null) continue;
          void forward(connection, channel, [value, ctx.pageId]).catch(error => deps.log(`감시 다시 걸기 실패 · ${channel} · ${error instanceof Error ? error.message : String(error)}`));
        }
      }
    },
    restartFailed: deps.pair.hostFailed,
    closeHost: hostId => {
      for (const page of pageScopes.values()) if (page.ctx.targetId === hostId) { closeTerminal(page); closeScreen(page); }
      hostScopes.delete(hostId);
    },
    attachBuilt,
    dispose: () => {
      deps.pair.dispose();
      offRemove();
      for (const page of pageScopes.values()) disposePage(page);
      pageScopes.clear();
      hostScopes.clear();
    },
  };
}

function blockerLine(item: RemoteBlocker): string {
  switch (item.kind) {
    case 'active-work': return t('desktopRemote.mode.blockActiveWork', { count: item.count });
    case 'storage-error': return t('desktopRemote.mode.blockStorageError', { message: item.message });
    case 'copy-saving': return t('desktopRemote.mode.blockCopySaving');
    case 'send-pending': return t('desktopRemote.mode.blockSendPending');
    case 'busy-terminals': {
      const names = [...new Set(item.items.map(entry => entry.program).filter(Boolean))].slice(0, 3).join(', ');
      return t('desktopRemote.mode.blockBusyTerminals', { count: item.items.length, names: names || t('desktopRemote.mode.blockProgram') });
    }
    case 'unsaved': return t('desktopRemote.mode.blockUnsaved', { names: item.items.map(entry => entry.name).slice(0, 5).join(', ') });
    case 'temporary': return t('desktopRemote.mode.blockTemporary', { count: item.count });
  }
}

function safeName(value: unknown, fallback: string): string {
  // Replace forbidden characters, trailing dots and spaces and reserved names for Windows compatibility.
  let name = typeof value === 'string' ? basename(value).replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').slice(0, 200).replace(/[. ]+$/, '') : '';
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(name.split('.')[0].replace(/ +$/, ''))) name = `_${name}`;
  return !name || name === '.' || name === '..' ? fallback : name;
}

/**
 * Save host downloads ({downloadId,name}) to local Downloads for download-fetch, pdf, download-receive and audit exports.
 * Call inside exclusiveSave. Choose a unique name without prompting and force create to prevent overwrites.
 */
async function saveMadeDownload(current: GuestConnection, answer: unknown): Promise<{ name: string; path: string }> {
  const made = answer as { downloadId?: unknown; name?: unknown } | null;
  if (typeof made?.downloadId !== 'string') throw new Error(t('desktopRemote.mode.notAllowed'));
  const downloadId = made.downloadId;
  const name = safeName(made.name, 'download');
  const dot = extname(name);
  const stem = dot ? name.slice(0, -dot.length) : name;
  for (let index = 0; index < 100; index += 1) {
    const destination = join(await realpath(app.getPath('downloads')), index ? `${stem} (${index})${dot}` : name);
    try {
      const saved = await current.receiveTo((range, ifRange) => current.fetchDownload(downloadId, range, ifRange), destination, { mode: 'create' });
      return { name: basename(saved.path), path: saved.path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== SAVE_CONFLICT || index === 99) throw error;
    }
  }
  throw new Error(t('desktopRemote.mode.notAllowed'));
}

/**
 * Run host AI screen commands in a local window and reply to the host.
 * Drop malformed values without a usable callId. Use the existing window wait so afterScreenReplies delays reload after saving the UI language.
 * If the document confirms after unconfirmed, invoke run's second argument once to send lateReply with the same callId.
 */
export function relayAppCommand(value: unknown, deps: {
  run(call: ScreenCommandCall, onLate: (result: ScreenCommandResult) => void): Promise<ScreenCommandResult>;
  reply(callId: string, result: ScreenCommandResult): Promise<unknown>;
  lateReply(callId: string, result: ScreenCommandResult): Promise<unknown>;
  log(line: string): void;
}): void {
  const parsed = parseScreenCommandCall(value);
  if (!parsed) { deps.log('원격 화면 명령 · 모양이 맞지 않아 버림'); return; }
  // Remote protocol 31 targets the originating guest pageId. Read it from the raw request because validation strips this optional field.
  // Without an ID, use the last focused page viewing that host.
  const rawPage = (value as { pageId?: unknown }).pageId;
  const call: ScreenCommandCall = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage >= 1 ? { ...parsed, pageId: rawPage } : parsed;
  const onLate = (result: ScreenCommandResult): void => {
    void deps.lateReply(call.callId, result).catch(error => {
      deps.log(`원격 화면 명령 · 늦은 답을 보내지 못함 · ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  void deps.run(call, onLate).then(result => deps.reply(call.callId, result)).catch(error => {
    deps.log(`원격 화면 명령 · 답을 보내지 못함 · ${error instanceof Error ? error.message : String(error)}`);
  });
}

export function guestWindowArguments(host: GuestHost | null, state: GuestState | null): string[] {
  // Namespace screen storage by host ID so remote conversation IDs cannot overwrite the local layout.
  return host ? ['--lair-remote-mode=remote', `--lair-remote-host=${host.hostId}`, `--lair-host-platform=${state?.hostPlatform ?? host.hostPlatform}`] : [`--lair-host-platform=${process.platform}`];
}

export function guestConfigExists(dataDir: string): boolean { return existsSync(join(dataDir, 'remote-client.json')); }
export const guestAppVersion = () => app.getVersion();
