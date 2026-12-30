/** Web workspace window.lair bridge to host RPC at /lair/web/app. */
import { type AppCommand, type AppRequest, type AttentionEvent, type AttentionTarget, type BoardCard, type BoardChange, type BoardImageInput, type Diagnostics, type Draft, type FindAction,
  type LairBridge, type Note, type NoteChange, type NoteSearchHit, type NoteSummary, type PreparedChangeResult, type RequestReceiptView, type Snapshot, type SpeechStatus,
  type ConvColorDisplay, type UiThemePreference, type UiThemeState, type WebConnectionState, BOARD_THUMB_MAX_BYTES } from '../shared/contracts';
import { BOARD_WEB_UPLOAD_SOURCES } from '../shared/board-types';
import { SPEECH_LOCAL_CHANGES as speechChange } from '../shared/speech-types';
import { BOARD_CLIP_BUNDLE_MAX_BYTES, BOARD_FILE_VARIANTS } from '../shared/board-video';
import { CONVERSATION_COLOR_STRENGTHS, CONVERSATION_COLOR_STYLES, DEFAULT_CONVERSATION_COLOR_STRENGTH, type ConversationColorStrength, type ConversationColorStyle } from '../shared/conversation-color';
import { REMOTE_LIBRARY_EVENT_CHANNELS, type IpcChannel, type IpcEventChannel } from '../shared/ipc-channels';
import type { ChangeScope, ChangeStamp } from '../shared/change-stamp';
import { languageFromPreferred, resolveUiLanguage } from '../shared/i18n/core';
import { t as shellText } from '../shared/i18n/shell';
import { t } from '../shared/i18n/web';
import { storedUiLanguageSetting, UI_LANGUAGE_KEY } from './language';
import { GUEST_FEATURE_BROWSER_RECORD_EXPORT, GUEST_FEATURE_REMOTE_BROWSER_CHROME, GUEST_FEATURE_REMOTE_BROWSER_COPY, GUEST_FEATURE_REMOTE_BROWSER_LIBRARY, GUEST_FEATURE_REMOTE_BROWSER_LOGIN_OFFERS, GUEST_FEATURE_REMOTE_BROWSER_PAGE, GUEST_FEATURE_SOURCE_UPLOAD, GUEST_FEATURE_THEME_PACKAGE, GUEST_FEATURE_VERSION_COPY, shortHostId, WEB_CONTRACT, type RemoteConnection, type RemoteHostAction, type RemoteHostResult, type RemoteStatus } from '../remote/shared';
import { channelMutate, localizeCallError, WebAppSocket, WsCallError } from './ws-client';
import { wireLocal } from '../shared/i18n/wire';
import { SCREEN_COMMAND_WAIT_MS, SCREEN_COMMAND_WAITS_MAX, type ScreenCommandCall, type ScreenCommandResult } from '../shared/app-action-wire';
import { parseScreenCommandCall } from '../logic/screen-command-call';
import { isEngineOn } from '../logic/engines';
import type { EngineEnabled } from '../shared/engine-release-data';
import { createWebTerminalBridge } from './bridge-terminal';
import { createSystemBridge, type SystemBridge } from './bridge-system';
import { attachBrowserFiles, downloadFileTarget, downloadViaHost, fileAudioBytes, fileCanvasWeb, fileInfoWeb, fileMediaUrl, fileThumbnailUrl,
  clipboardImageFile, pasteBrowserImage, previewFileWeb, setCanvasInternetWeb, stageBrowserFiles, uploadSourceFile, type WebFileBridgeDeps } from './bridge-files';
import type { BrowserRecordExportBridge, SourceUploadBridge } from '../shared/web-gap-bridge';
import { createWebBrowser } from './bridge-browser';
import { WEB_CHROME_EVENT_CHANNELS } from './bridge-chrome';
import { createWebThemeBridge, type WebThemeBridge } from './bridge-theme';
import type { ThemeWriteBridge } from '../shared/ui-theme-types';
import { createVersionImageBridge } from './bridge-version-image';
import { openWebScreen, probeScreenCodecs } from './bridge-screen';
import { setPreparedActions, showPreparedRecovery } from './bridge-prepared';
import { guestBlockReason, guestMayChange } from '../renderer/view-only';
import { dataUrlBlob } from '../renderer/data-url';
import { guestLocalChannel, requestNeedsFull } from '../renderer/guest-request';
import { askUnsavedExit, collectUnsavedTexts } from './unsaved-exit';
import { currentGate, fetchFreshCsrf, judgeNetworkFailure, onGateChange, plainWebError, resetOutage, sessionRevoked, setSocketManagesBanner, webFetch, WebUiError } from './util';
import { removeStyleOverrides, sanitizeOverrides, validateOverrides } from '../logic/keybindings';
import type { KeybindingOverrides, KeybindingSetResult, KeybindingsBridge } from '../shared/keybindings';
import { MAC_KEYS } from '../renderer/mac-keys';
import { pickLocalFiles } from '../renderer/pick-files';

const KEYBINDINGS_KEY = 'lair.keybindings';

/**
 * Store shortcuts in this browser's localStorage under 'lair.keybindings'. Notify this tab immediately on save and other tabs via storage events.
 * Attach the storage handler on first subscription and remove it after the last. Use the renderer's MAC_KEYS check for macOS key labels.
 */
function createWebKeybindings(): KeybindingsBridge {
  const platform = { mac: MAC_KEYS, web: true };
  const listeners = new Set<(value: KeybindingOverrides) => void>();
  const read = (): KeybindingOverrides => {
    try {
      const text = localStorage.getItem(KEYBINDINGS_KEY);
      const raw: unknown = text ? JSON.parse(text) : null;
      if (removeStyleOverrides(raw)) {
        try { localStorage.setItem(KEYBINDINGS_KEY, JSON.stringify(raw)); } catch { /* Keep all other bindings in memory. */ }
      }
      return sanitizeOverrides(raw, platform);
    } catch { return sanitizeOverrides(null, platform); }
  };
  const notify = (value: KeybindingOverrides): void => { for (const listener of [...listeners]) listener(value); };
  const onStorage = (event: StorageEvent): void => { if (event.key === KEYBINDINGS_KEY || event.key === null) notify(read()); };
  return {
    get: async () => read(),
    set: async (next, base): Promise<KeybindingSetResult> => {
      const checked = validateOverrides(next, platform);
      if (!checked.ok) return checked;
      if (base && JSON.stringify(base) !== JSON.stringify(read())) return { ok: false, code: 'changed-meanwhile' };
      try { localStorage.setItem(KEYBINDINGS_KEY, JSON.stringify(checked.value)); }
      catch { return { ok: false, code: 'write-failed' }; }
      notify(checked.value);
      return checked;
    },
    subscribe: listener => {
      if (!listeners.size) window.addEventListener('storage', onStorage);
      listeners.add(listener);
      return () => { if (listeners.delete(listener) && !listeners.size) window.removeEventListener('storage', onStorage); };
    },
  };
}

export interface WebBridgeSession {
  changeCsrf: string;
  /** Device registration expiry and permissions from the session response for the connection card. */
  device?: { deviceId?: string; name?: string; permission?: string; webCredential?: { mode?: string; expiresAt?: string } };
  ws: { app: string; terminal: string; screen: string; protocol: string };
  host?: { id: string; name: string; build?: string; os?: string };
  /** Host-reported request route (tailscale, cloudflare, proxy or direct). Older hosts omit it. */
  tunnel?: string;
  /** Dedicated HTML canvas origin for this workspace (Tailscale or local development only). Otherwise isolate canvases with opaque origins. */
  canvasOrigin?: string | null;
  /** Value from the session response that the dedicated canvas origin probe must match. */
  canvasProbe?: string | null;
}

/** The web client has no local app to update. Host updates use remote.guest update actions. */
const rejectUpdate = () => Promise.reject(Object.assign(new WebUiError(t('web.unsupported.update')), { reasonKey: 'web.unsupported.update' })) as Promise<never>;

/** Write text to the browser clipboard for copyText and speechCopy. */
async function copyToClipboard(text: string): Promise<void> {
  if (typeof text !== 'string' || !text) throw new WebUiError(t('web.bridge.copyEmpty'));
  try { await navigator.clipboard.writeText(text); }
  catch (error) { throw new WebUiError(t('web.bridge.copyFailed', { reason: plainWebError(error, t('web.unsaved.copyBlocked')) })); }
}

/** Theme selection key read by theme-init.js before first paint. */
const THEME_KEY = 'lair-web-theme';
function storedTheme(): UiThemePreference {
  try { const value = localStorage.getItem(THEME_KEY); if (value === 'light' || value === 'dark') return value; } catch { /* Storage blocked. */ }
  return 'system';
}

/** Display style key read by theme-init.js before first paint. onThemeStorage follows changes from other tabs. */
const STYLE_KEY = 'lair-web-style';
function migrateStyle(): void {
  try { if (localStorage.getItem(STYLE_KEY) === 'line') localStorage.removeItem(STYLE_KEY); } catch { /* Storage blocked. */ }
}

/**
 * Store conversation colors as JSON {style, strength} for theme-init.js to read before first paint. Remove the key for defaults (header, medium).
 * Fall back to defaults for unknown values. onThemeStorage follows changes from other tabs.
 */
const CONV_COLOR_KEY = 'lair-web-conv-color';
const DEFAULT_CONV_COLOR: ConvColorDisplay = { style: CONVERSATION_COLOR_STYLES[0], strength: DEFAULT_CONVERSATION_COLOR_STRENGTH };
function readConvColor(style: unknown, strength: unknown): ConvColorDisplay {
  return {
    style: (CONVERSATION_COLOR_STYLES as readonly unknown[]).includes(style) ? style as ConversationColorStyle : DEFAULT_CONV_COLOR.style,
    strength: (CONVERSATION_COLOR_STRENGTHS as readonly unknown[]).includes(strength) ? strength as ConversationColorStrength : DEFAULT_CONV_COLOR.strength,
  };
}
function storedConvColor(): ConvColorDisplay {
  try {
    const saved = JSON.parse(localStorage.getItem(CONV_COLOR_KEY) ?? 'null') as { style?: unknown; strength?: unknown } | null;
    if (saved) {
      const display = readConvColor(saved.style, saved.strength);
      if (saved.style === 'accent' || saved.style === 'gradient') {
        try { localStorage.setItem(CONV_COLOR_KEY, JSON.stringify({ ...saved, style: display.style })); } catch { /* Keep the normalized display. */ }
      }
      return display;
    }
  } catch { /* Storage blocked or value corrupt. */ }
  return DEFAULT_CONV_COLOR;
}

/** Translate unsupported web action reasons with t() at use time using web.unsupported.<code> keys. */
const UNSUPPORTED_CODES = new Set(['records', 'openLogFolder', 'chooseFolder', 'chooseEngineBinary', 'providerKey', 'mcpSecret', 'screenNode', 'screenFailed', 'screenPermission', 'screenBrowser', 'quitApp', 'closeWindow']);
const unsupportedText = (code: string): string => (UNSUPPORTED_CODES.has(code) ? t(`web.unsupported.${code}` as 'web.unsupported.update') : code);

let offline = false;
const draftDirty = new Map<string, boolean>();
const diagnosticsTexts = new Map<string, string>();
let prepareCloseRun: (() => Promise<void>) | null = null;
/** Connection permissions and phase, populated when the bridge starts. The web client remains a remote guest even without a value. */

let gateNow: () => Pick<RemoteConnection, 'permission' | 'phase'> = () => ({ permission: null, phase: 'connecting' });

/** Track approval to discard unsaved text on exit. Suppress the browser warning only for the final approved reload. Keep text and save safeguards intact. */
let leaveApproved = false;
/** Snapshot unsaved text at approval for comparison just before navigation. */
let approvedSignature: string | null = null;
function unsavedSignature(): string { return JSON.stringify([collectUnsavedTexts(), hasUnsavedDrafts()]); }
/** Track user logout in progress or completed. Avoid duplicate prompts on revocation and start logout here only if the host revoked first. */
let logoutActive = false;
export function setLogoutActive(active: boolean): void { logoutActive = active; }
/** A revoked WebSocket message means the host removed this device. Unlike a disconnect, this requires exiting without a logout request that would return 401. */
let hostReleased = false;
export function isHostReleased(): boolean { return hostReleased; }
export function clearLeaveApproval(): void { leaveApproved = false; approvedSignature = null; }

/** Prompt again if text changed after approval. Throw on going back. After approval, suppress the warning only at navigation in finishLeave. */
export async function confirmLeaveUnchanged(): Promise<void> {
  // The baseline includes the case of no unsaved text. Null means no approval, so ask again using current state.
  if (approvedSignature !== null && approvedSignature === unsavedSignature()) return;
  const texts = collectUnsavedTexts();
  if (!texts.length && !hasUnsavedDrafts()) { approvedSignature = unsavedSignature(); return; }
  if (await askUnsavedExit(texts, guestMayChange(gateNow()), hostReleased) === 'back') throw new WebUiError(t('web.unsaved.notLeft'));
  approvedSignature = unsavedSignature();
}

/** Call only just before the approved reload. Reconfirm changed text, then immediately suppress the warning. */
export async function finishLeave(): Promise<void> {
  await confirmLeaveUnchanged();
  if (approvedSignature !== null) leaveApproved = true;
}

export async function runPrepareClose(): Promise<void> {
  clearLeaveApproval();
  // The renderer stops waiting if the connection drops or permissions shrink during save. Recheck current state below.
  let failure: unknown = null;
  try { if (prepareCloseRun) await prepareCloseRun(); }
  catch (error) { if (error instanceof Error && /^LAIR_(SEND_PENDING|CLOSE_UNCONFIRMED):/.test(error.message)) throw error; failure = error; }
  const open = guestMayChange(gateNow());
  const texts = collectUnsavedTexts();
  if (texts.length || (!open && hasUnsavedDrafts())) {
    // Offer copy, discard or return for unsaved text from read-only mode, reconnection, a new conversation or terminal input.
    if (await askUnsavedExit(texts, open, hostReleased) === 'back') throw new WebUiError(t('web.unsaved.notLeft'));
    approvedSignature = unsavedSignature();
    return;
  }
  if (open && failure) throw failure;
  // Defer logout while dirty even if a renderer listener swallowed a draft save failure.
  if (hasUnsavedDrafts()) throw new WebUiError(t('web.unsaved.draftsPending'));
  approvedSignature = unsavedSignature();
}

/** Reject unsupported web features with a localized reason in a Promise so synchronous exceptions cannot interrupt UI initialization. */
function reject(code: string): Promise<never> {
  const message = unsupportedText(code);
  const error = new Error(message);
  error.name = 'LairWebUnsupported';
  return Promise.reject(error);
}

/**
 * Guard host mutations. Reject with a localized connection error when disconnected, otherwise explain any lack of confirmed full access.
 * Skip permission checks for `local` guest actions and host-authorized selections. The host checks device management requests itself.
 */
function guardMutate(connected: boolean, local = false): void {
  if (!connected || offline) throw new WebUiError(offline ? t('web.bridge.notConnectedKept') : t('web.bridge.notConnected'));
  if (local) return;
  const reason = guestBlockReason(gateNow());
  if (reason) throw new Error(reason);
}

/**
 * Upload the capture board thumbnail (WebP) and original (PNG) separately with purpose 'board'.
 * Finalize the original with card position, pixel dimensions, source and thumbnail upload ID to create the card. Send raw chunks without base64 or JSON.
 */
function boardUploadKit() {
  const send = async (path: string, init: RequestInit): Promise<Response> => {
    // As with web uploads, obtain a fresh CSRF token for each mutation and use it only once.
    const csrf = await fetchFreshCsrf();
    return webFetch(path, { credentials: 'same-origin', ...init, headers: { 'x-lair-web': WEB_CONTRACT, ...(init.headers ?? {}), 'x-lair-web-csrf': csrf } });
  };
  const fail = async (response: Response): Promise<never> => {
    const body = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
    throw new WebUiError(typeof body?.error?.message === 'string' ? body.error.message : t('web.files.uploadUnavailable'));
  };
  const open = async (bytes: Uint8Array | Blob, part: 'original' | 'thumb' | 'clip'): Promise<string> => {
    const blob = bytes instanceof Blob ? bytes : new Blob([bytes as BlobPart]);
    const start = await send('/lair/web/upload', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'board', part, size: blob.size }) });
    if (!start.ok) return fail(start);
    const started = await start.json() as { uploadId: string; chunkSize?: number };
    const chunk = Math.min(8 * 1024 * 1024, Math.max(64 * 1024, Number(started.chunkSize) || 1024 * 1024));
    try {
      let offset = 0;
      while (offset < blob.size) {
        const put = await send(`/lair/web/upload/${started.uploadId}?offset=${offset}`, { method: 'PUT', body: blob.slice(offset, offset + chunk) });
        if (!put.ok) throw new WebUiError(t('web.files.uploadInterrupted'));
        offset = (await put.json() as { received: number }).received;
      }
    } catch (error) {
      void send(`/lair/web/upload/${started.uploadId}`, { method: 'DELETE' }).catch(() => undefined);
      throw error;
    }
    return started.uploadId;
  };
  const cancel = (uploadId: string | null) => { if (uploadId) void send(`/lair/web/upload/${uploadId}`, { method: 'DELETE' }).catch(() => undefined); };
  return { send, fail, open, cancel };
}

async function uploadBoardImage(boardId: string, input: BoardImageInput): Promise<BoardCard> {
  if (!(BOARD_WEB_UPLOAD_SOURCES as readonly string[]).includes(input.source)) throw new WebUiError(t('web.files.badReply'));
  const { send, fail, open, cancel } = boardUploadKit();
  let thumbId: string | null = null;
  let originalId: string | null = null;
  try {
    if (input.thumb && input.thumb.byteLength > 0) {
      thumbId = await open(input.thumb, 'thumb');
      const done = await send(`/lair/web/upload/${thumbId}/commit`, { method: 'POST' });
      if (!done.ok) return await fail(done);
    }
    originalId = await open(input.original, 'original');
    const commit = await send(`/lair/web/upload/${originalId}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ boardId, pxW: input.pxW, pxH: input.pxH, source: input.source, thumbUploadId: thumbId,
        ...(input.x !== undefined ? { x: input.x } : {}), ...(input.y !== undefined ? { y: input.y } : {}),
        ...(input.w !== undefined ? { w: input.w } : {}), ...(input.h !== undefined ? { h: input.h } : {}) }) });
    if (!commit.ok) return await fail(commit);
    const card = await commit.json() as BoardCard;
    if (typeof card?.id !== 'string') throw new WebUiError(t('web.files.badReply'));
    // The host removes temporary files on successful finalization. Cancel only failed uploads.
    return card;
  } catch (error) {
    cancel(thumbId);
    cancel(originalId);
    throw error;
  }
}

/** Upload one chunked video as part 'clip'. Pass boardId at finalization to receive the card. */
async function uploadBoardClip(boardId: string, bundle: Blob): Promise<BoardCard> {
  const { send, fail, open, cancel } = boardUploadKit();
  if (!(bundle instanceof Blob) || bundle.size <= 0 || bundle.size > BOARD_CLIP_BUNDLE_MAX_BYTES) throw new WebUiError(t('web.files.badReply'));
  let uploadId: string | null = null;
  try {
    uploadId = await open(bundle, 'clip');
    const commit = await send(`/lair/web/upload/${uploadId}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boardId }) });
    if (!commit.ok) return await fail(commit);
    const card = await commit.json() as BoardCard;
    if (typeof card?.id !== 'string') throw new WebUiError(t('web.files.badReply'));
    return card;
  } catch (error) {
    cancel(uploadId);
    throw error;
  }
}

function hasUnsavedDrafts(): boolean {
  return [...draftDirty.values()].some(Boolean);
}

export function createWebBridge(session: WebBridgeSession, onLogout: () => Promise<void>): LairBridge {
  const changedListeners = new Set<(sessionId?: string, change?: ChangeStamp, scope?: ChangeScope) => void>();
  const gitChangedListeners = new Set<() => void>();
  const draftListeners = new Set<(sessionId: string, draft: Draft) => void>();
  const notesChangedListeners = new Set<(change: NoteChange) => void>();
  const boardsChangedListeners = new Set<(change: BoardChange) => void>();
  const fileChangedListeners = new Set<(path: string) => void>();
  const workspaceListeners = new Set<(stopped: boolean) => void>();
  const errorListeners = new Set<(message: string, unavailable: boolean) => void>();
  const openTargetListeners = new Set<(target: AttentionTarget) => void>();
  const attentionListeners = new Set<(event: AttentionEvent) => void>();
  const findListeners = new Set<(action: FindAction) => void>();
  const diagnosticsListeners = new Set<() => void>();
  const commandListeners = new Set<(command: AppCommand) => void>();
  const prepareCloseListeners = new Set<() => Promise<void>>();
  const speechListeners = new Set<(status: SpeechStatus) => void>();
  const canvasBlockedListeners = new Set<(event: { token: string; url: string }) => void>();
  const windowStateListeners = new Set<(state: { fullscreen: boolean }) => void>();
  const themeListeners = new Set<(theme: UiThemeState) => void>();
  const remoteEventListeners = new Set<(channel: string, value: unknown) => void>();
  /** Keep browser pane changes and handshakes separate because maybeRecover checks the size of remoteEventListeners. */
  const browserEventListeners = new Set<(channel: string, args: unknown[]) => void>();
  /** Chrome tab viewer events and handshakes. Separate frequent events such as frames from relay subscriptions. */
  const chromeEventListeners = new Set<(channel: string, args: unknown[]) => void>();
  const connectionListeners = new Set<(state: RemoteConnection) => void>();
  const hostStatusListeners = new Set<(status: RemoteStatus) => void>();

  let helloSeen = false;
  /** Whether this connection has fetched requests for review. Reset on each new hello. */
  let recoveredHello = false;
  /** Active review list fetch or null, and whether another request during the fetch requires one more pass. */
  let preparedRefresh: Promise<void> | null = null;
  let preparedAgain = false;
  let hostPlatformValue = session.host?.os ?? 'linux';
  let screenCapable = typeof VideoDecoder !== 'undefined';
  let hostFeatures: unknown = null;
  let themePref: UiThemePreference = storedTheme();
  migrateStyle();
  let convColorPref: ConvColorDisplay = storedConvColor();
  let effectiveTheme: 'light' | 'dark' = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';

  const connectionState: RemoteConnection = {
    phase: 'connected',
    hostId: session.host?.id ?? '',
    hostName: session.host?.name ?? t('web.hostComputer'),
    shortId: session.host?.id ? shortHostId(session.host.id) : '',
    address: location.origin,
    // Use only session values reported by the host. Leave missing values from older hosts empty for a neutral panel label.
    tunnel: (session.tunnel === 'tailscale' || session.tunnel === 'cloudflare' || session.tunnel === 'proxy' || session.tunnel === 'direct' ? session.tunnel : '') as RemoteConnection['tunnel'],
    detail: null,
    permission: null,
    hostPlatform: hostPlatformValue,
    deviceName: session.device?.name || t('web.browser'),
    ...(session.device?.deviceId ? { deviceId: session.device.deviceId } : {}),
    since: new Date().toISOString(),
    hostVersion: '',
    hostBuild: session.host?.build ?? '',
  };

  gateNow = () => connectionState;

  // State for src/renderer/web-connection.ts. Keep unknown fields null or unknown to avoid implying success.
  const webState: WebConnectionState = {
    address: location.origin,
    secure: location.protocol === 'https:',
    tunnel: connectionState.tunnel,
    gate: currentGate(),
    register: { at: new Date().toISOString(), expiresAt: session.device?.webCredential?.expiresAt ?? '', permission: session.device?.permission ?? '' },
    contract: null,
    socket: 'connecting',
    runnerAt: null,
    screenVideo: 'unknown',
    engines: null,
  };
  const webListeners = new Set<(state: WebConnectionState) => void>();
  const updateWeb = (patch: Partial<WebConnectionState>) => {
    Object.assign(webState, patch);
    for (const listener of webListeners) listener({ ...webState });
  };
  onGateChange(gate => updateWeb({ gate }));
  let screenSeen = false;
  void probeScreenCodecs().then(result => updateWeb({ screenVideo: screenSeen ? 'seen' : result }));
  window.addEventListener('lair-screen-video-seen', () => { screenSeen = true; updateWeb({ screenVideo: 'seen' }); });
  const engineStateText = (state: string | undefined): string => {
    const key = `web.engine.${state ?? 'unknown'}`;
    return t.has(key) ? t(key as 'web.engine.unknown') : t('web.engine.unknown');
  };
  const noteEngines = <T,>(result: T): T => {
    const engines = (result as { engines?: Record<string, { available?: unknown; state?: string }> } | null)?.engines;
    if (engines && typeof engines === 'object') {
      const entries = Object.entries(engines);
      // Ignore entries without engine runtime state, such as engines ({ ok, count }) in a skills list response.
      if (!entries.some(([, info]) => typeof info?.state === 'string')) return result;
      const enabled = (result as { engineEnabled?: EngineEnabled }).engineEnabled; // Only snapshots carry the engine enablement map.
      const shown = entries.filter(([id]) => isEngineOn(id, enabled)); // Exclude disabled engines from counts.
      const notReady = shown.filter(([, info]) => info?.state !== 'ready');
      updateWeb({ engines: { ready: shown.length - notReady.length, total: shown.length,
        detail: notReady.map(([id, info]) => `${id} ${engineStateText(info?.state)}`).join(' · ') } });
    }
    return result;
  };

  // Leave inputs to the renderer, which checks view-only.ts on every render.
  const applyPermission = (permission: unknown) => {
    if (permission !== 'full' && permission !== 'view-only') return;
    connectionState.permission = permission;
    if (webState.register) updateWeb({ register: { ...webState.register, permission } });
    document.documentElement.classList.toggle('lair-web-view-only', permission === 'view-only');
    for (const listener of connectionListeners) listener({ ...connectionState });
  };

  const applyTheme = () => {
    const effective = themePref === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : themePref;
    effectiveTheme = effective;
    // Set html and body alike because color tokens are declared on each element and body wins on mismatch.
    document.documentElement.dataset.theme = effective;
    document.body.dataset.theme = effective;
    document.documentElement.dataset.uiStyle = 'main';
    document.body.dataset.uiStyle = 'main';
    // Always set conversation colors (defaults header and medium). CSS switches presentation through these two attributes.
    document.documentElement.dataset.convColorStyle = convColorPref.style;
    document.documentElement.dataset.convColorStrength = convColorPref.strength;
    const state = themeState();
    for (const listener of themeListeners) listener(state);
  };
  const themeState = (): UiThemeState => ({ preference: themePref, effective: effectiveTheme, style: 'main', convColor: convColorPref });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (themePref === 'system') applyTheme(); });
  applyTheme();
  // Follow other tabs and migrate only values written by older clients.
  const onThemeStorage = (event: StorageEvent): void => {
    if (event.storageArea !== localStorage || (event.key !== null && event.key !== THEME_KEY && event.key !== STYLE_KEY && event.key !== CONV_COLOR_KEY)) return;
    const theme = storedTheme();
    migrateStyle();
    const convColor = storedConvColor();
    if (theme === themePref && convColor.style === convColorPref.style && convColor.strength === convColorPref.strength) return;
    themePref = theme;
    convColorPref = convColor;
    applyTheme();
  };
  window.addEventListener('storage', onThemeStorage);
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    window.removeEventListener('storage', onThemeStorage);
    window.removeEventListener('pageshow', onPageShow);
  });

  let bridge!: LairBridge;
  /** Create restart, history, update and dictation helpers (bridge-system.ts) once the call function exists. */
  let system: SystemBridge | undefined;
  /** Create the host custom theme reader (bridge-theme.ts) once the call function exists. */
  let hostTheme: WebThemeBridge | undefined;
  const ws = new WebAppSocket(session.ws.app, {
    onHello(hello) {
      hostPlatformValue = hello.hostPlatform ?? hello.pc?.os ?? hostPlatformValue;
      if (bridge) bridge.hostPlatform = hostPlatformValue;
      offline = false;
      helloSeen = true;
      recoveredHello = false;
      hostFeatures = hello.features;
      document.documentElement.classList.remove('lair-web-offline');
      resetOutage();
      updateWeb({ contract: ws.protocol === WEB_CONTRACT, socket: 'connected' });
      connectionState.hostName = hello.pc?.name ?? connectionState.hostName;
      connectionState.shortId = hello.pc?.id ? shortHostId(hello.pc.id) : connectionState.shortId;
      connectionState.hostPlatform = hostPlatformValue;
      connectionState.hostBuild = hello.hostBuild ?? connectionState.hostBuild;
      connectionState.hostVersion = hello.pc?.appVersion ?? connectionState.hostVersion;
      connectionState.hostProtocol = typeof hello.remote?.version === 'number' ? hello.remote.version : undefined;
      connectionState.hostDeviceAdmin = hello.remote?.deviceAdmin === true;
      connectionState.phase = 'connected';
      applyPermission(hello.device?.permission);
      for (const listener of connectionListeners) listener({ ...connectionState });
      remoteEventListeners.forEach(listener => listener('remote:hello', hello));
      [...browserEventListeners].forEach(listener => listener('remote:hello', [hello]));
      [...chromeEventListeners].forEach(listener => listener('remote:hello', [hello]));
      maybeRecover();
      replayWatches();
      // Check pending restore results on every connection and reconnection.
      void system?.checkRestore().catch(() => undefined);
      // The first dictation check may have failed before connection. Retry on hello so the microphone does not stay hidden.
      void system?.speechStatus().then(status => speechListeners.forEach(listener => listener(status)), () => undefined);
      hostTheme?.refresh();
    },
    onEvent(channel, args) {
      // Route connection-specific Chrome tab events only to the viewer, bypassing the remote news list.
      if (WEB_CHROME_EVENT_CHANNELS.has(channel)) { chromeEventListeners.forEach(listener => listener(channel, args)); return; }
      if (channel === 'remote:theme-changed') { hostTheme?.refresh(); return; }
      // Host restarts include updates initiated here or elsewhere. bridge-system shows one toast and skips the remote news list.
      if (channel === 'remote:restarting') { system?.hostRestarting(); return; }
      if (REMOTE_LIBRARY_EVENT_CHANNELS.includes(channel as IpcEventChannel)) {
        [...browserEventListeners].forEach(listener => listener(channel, args));
      }
      if (channel === 'remote:permission') {
        applyPermission(args[0]);
        chromeEventListeners.forEach(listener => listener(channel, args));
        // Permissions affect visible targets such as temporary conversation backgrounds. Reload host theme targets with the new permissions.
        hostTheme?.refresh();
      }
      // Refresh changed host dictation state and notify subscribers.
      if (channel === 'remote:speech-status') void system?.speechStatus().then(status => speechListeners.forEach(listener => listener(status)), () => undefined);
      if (channel === 'lair:changed') {
        // Validate the backend change sequence in the second argument using the preload rules.
        const change = args[1] as { changeEpoch?: unknown; changeSeq?: unknown } | null | undefined;
        const stamp = typeof change?.changeEpoch === 'string' && Number.isInteger(change.changeSeq) ? { changeEpoch: change.changeEpoch, changeSeq: change.changeSeq as number } : undefined;
        changedListeners.forEach(listener => listener(typeof args[0] === 'string' ? args[0] : undefined, stamp, args[2] === 'pane-sets' ? 'pane-sets' : args[2] === 'schedules' ? 'schedules' : undefined));
      } else if (channel === 'lair:git-changed') gitChangedListeners.forEach(listener => listener());
      else if (channel === 'lair:draft-changed' && typeof args[0] === 'string' && args[1] && typeof (args[1] as Draft).text === 'string') {
        draftListeners.forEach(listener => listener(args[0] as string, args[1] as Draft));
      } else if (channel === 'lair:notes-changed' && args[0] && typeof args[0] === 'object') {
        const change = args[0] as NoteChange;
        if ((change.kind === 'saved' && change.note && typeof change.note.id === 'string') || (change.kind === 'deleted' && typeof change.id === 'string')) {
          notesChangedListeners.forEach(listener => listener(change));
        }
      } else if (channel === 'lair:boards-changed' && args[0] && typeof args[0] === 'object') {
        const change = args[0] as BoardChange;
        if (change.boardId === null || typeof change.boardId === 'string') boardsChangedListeners.forEach(listener => listener(change));
      } else if (channel === 'lair:file-changed' && typeof args[0] === 'string') fileChangedListeners.forEach(listener => listener(args[0] as string));
      else if (channel === 'lair:workspace-changed') workspaceListeners.forEach(listener => listener(args[0] === true));
      else if (channel === 'lair:error') errorListeners.forEach(listener => listener(wireLocal(args[2], String(args[0] ?? '')), args[1] === true));
      else if (channel === 'lair:attention' && args[0] && typeof (args[0] as AttentionEvent).sessionId === 'string') {
        attentionListeners.forEach(listener => listener(args[0] as AttentionEvent));
      } else if (channel === 'lair:app-command') receiveAppCommand(args[0]);
      else remoteEventListeners.forEach(listener => listener(channel, args));
    },
    onPhase(phase) {
      offline = phase !== 'connected';
      updateWeb({ socket: phase, ...(phase !== 'connected' ? { contract: null } : {}) });
      if (phase === 'revoked') {
        // Host revocation disables input and starts exit without a disconnect banner or connection failure dialog.
        hostReleased = true;
        // Clear any reconnect banner because revocation ends access.
        document.documentElement.classList.remove('lair-web-offline');
        // Mark the phase revoked so the pill and details stay accurate even if the user returns from the unsaved text prompt.
        connectionState.phase = 'revoked';
        connectionState.permission = null;
        for (const listener of connectionListeners) listener({ ...connectionState });
        if (!logoutActive) void onLogout();
        return;
      }
      document.documentElement.classList.toggle('lair-web-offline', offline);
      connectionState.phase = phase === 'connected' ? 'connected' : phase === 'reconnecting' ? 'reconnecting' : 'connecting';
      // Permissions may have changed while offline. Clear them until the next hello confirms access.
      if (phase !== 'connected') connectionState.permission = null;
      for (const listener of connectionListeners) listener({ ...connectionState });
    },
    async checkRevoked() {
      // Require a 401 with a host credential error code for revocation. Exclude missing web URL (503), origin mismatch (403), proxy and network errors.
      return sessionRevoked();
    },
    onLog() { /* Intentionally silent. */ },
    onRunnerOk() { updateWeb({ runnerAt: new Date().toISOString() }); },
    // After consecutive open failures, check external login once per outage to update the banner.
    onRepeatedFailure() { void judgeNetworkFailure(); },
    refuse(channel, args, mutate) {
      if (guestLocalChannel(channel)) return '';
      return mutate || requestNeedsFull(channel, args, false) ? guestBlockReason(gateNow()) : '';
    },
    confirmRepeat(channel) {
      return Promise.resolve(window.confirm(t('web.bridge.confirmRepeat', { channel })));
    },
  });
  // Show unhandled unsupported-action rejections as localized notices instead of console errors.
  window.addEventListener('unhandledrejection', event => {
    const reason = event.reason as Error | undefined;
    if (reason?.name !== 'LairWebUnsupported') return;
    event.preventDefault();
    errorListeners.forEach(listener => listener(reason.message, false));
  });
  setSocketManagesBanner(true);
  ws.start();

  const call = (channel: string, args: unknown[], override?: { mutate: boolean; long?: boolean; beforeSend?: () => void }) => {
    const options = override ? { long: false, ...override } : channelMutate(channel, args);
    // Check permissions by host channel and subaction classification. Use the caller's mutate flag only for unlisted channels.
    try {
      if (options.mutate || requestNeedsFull(channel, args, false)) guardMutate(ws.connected, guestLocalChannel(channel));
    } catch (error) {
      return Promise.reject(error);
    }
    return ws.call(channel, args, options).catch(error => { throw localizeCallError(error); });
  };
  const webTheme = createWebThemeBridge({
    call, hostId: () => session.host?.id ?? '',
    canUsePackage: () => connectionState.permission === 'full'
      && Array.isArray(hostFeatures) && hostFeatures.includes(GUEST_FEATURE_THEME_PACKAGE),
    pickPackage: async () => (await pickLocalFiles(false, '.lairtheme'))[0],
  });
  hostTheme = webTheme;
  // On bfcache restore, refresh missed theme changes once for open connections with a completed handshake and no participant role. See pagehide for cleanup.
  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted && helloSeen && ws.connected) webTheme.refresh();
  };
  window.addEventListener('pageshow', onPageShow);

  // As in guest-mode.ts, remember the latest watch per channel and reapply on every hello. Resolve preconnection calls with results from the next hello.
  const watches = new Map<string, unknown>();
  // After 10s fail preconnection waits so the file browser can show an error. Restore remembered watches on reconnect.
  const watchWaiters = new Map<string, { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }>();
  const releaseWaiter = (channel: string, ok: boolean) => {
    const waiter = watchWaiters.get(channel);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    watchWaiters.delete(channel);
    waiter.resolve(ok);
  };
  const watch = (channel: IpcChannel, value: unknown): Promise<boolean> => {
    watches.set(channel, value ?? null);
    releaseWaiter(channel, false);
    if (ws.connected) return call(channel, [value ?? null], { mutate: false }) as Promise<boolean>;
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        if (watchWaiters.get(channel)?.timer === timer) releaseWaiter(channel, false);
      }, 10000);
      watchWaiters.set(channel, { resolve, timer });
    });
  };
  const replayWatches = () => {
    watches.forEach((value, channel) => {
      const waiter = watchWaiters.get(channel);
      if (waiter) { clearTimeout(waiter.timer); watchWaiters.delete(channel); }
      void call(channel, [value], { mutate: false }).then(ok => waiter?.resolve(Boolean(ok)), () => waiter?.resolve(false));
    });
  };

  const fileDeps: WebFileBridgeDeps = { call, connected: () => ws.connected, canvasOrigin: session.canvasOrigin ?? null, canvasProbe: session.canvasProbe ?? null };
  const hostFeatureList = (): string[] | null => (Array.isArray(hostFeatures) ? hostFeatures.filter((item): item is string => typeof item === 'string') : null);
  const versionImage = createVersionImageBridge(fileDeps);
  system = createSystemBridge({ call, hostId: () => session.host?.id ?? '', hostName: () => connectionState.hostName, features: hostFeatureList });
  const systemBridge = system;

  // Open the row's conversation. Restore only unsent waiting items to the composer, including attachments without text. Never send automatically.
  const openPreparedItem = (item: RequestReceiptView) => {
    remoteEventListeners.forEach(listener => listener('lair:open-session', item.sessionId));
    if (item.state === 'prepared') remoteEventListeners.forEach(listener => listener('lair:prepared-hint', item));
  };

  /**
   * Refresh with one list-prepared-all call on reconnect, dialog open, discard, removal or send response. No timer.
   * If requested during a fetch, run once more after it finishes.
   */
  const refreshPrepared = (): Promise<void> => {
    if (preparedRefresh) { preparedAgain = true; return preparedRefresh; }
    const run = async () => {
      try {
        do {
          preparedAgain = false;
          await recoverPrepared(call, openPreparedItem);
        } while (preparedAgain);
      } finally { preparedRefresh = null; }
    };
    preparedRefresh = run();
    return preparedRefresh;
  };
  setPreparedActions({
    change: (kind, sessionId, requestIds) => call('lair:request', [{ kind, sessionId, requestIds }], { mutate: true }) as Promise<PreparedChangeResult>,
    refresh: refreshPrepared,
  });

  // Fetch once per connection after hello and renderer subscription. Retry failures on the next subscription or hello.
  const maybeRecover = () => {
    if (recoveredHello || !helloSeen || !ws.connected || remoteEventListeners.size === 0) return;
    recoveredHello = true;
    void refreshPrepared().catch(() => { recoveredHello = false; });
  };

  const forwardRequest = async (request: AppRequest): Promise<Snapshot | RequestReceiptView | RequestReceiptView[]> => {
    // Refresh the host list after any send outcome. A response alone cannot establish successful execution.
    try { return await forwardRequestCore(request); }
    finally { if (request.kind === 'send') void refreshPrepared().catch(() => undefined); }
  };

  // Map conversation IDs to attempts awaiting send. Once sent is true, forward stop only to the backend without marking cancellation.
  const sendWaits = new Map<string, { cancelled: boolean; sent: boolean }>();

  const forwardRequestCore = async (request: AppRequest): Promise<Snapshot | RequestReceiptView | RequestReceiptView[]> => {
    // Forward first-run actions to the host too. The host gateway blocks read-only clients.
    if ((request as { kind?: string }).kind === 'terminal-signal') {
      return call('lair:request', [{ kind: 'snapshot' }], { mutate: false }) as Promise<Snapshot>;
    }
    // Track attempts by conversation until dispatch. A stop for the same conversation marks the attempt canceled.
    if (request.kind === 'stop') {
      const waiting = sendWaits.get(request.sessionId);
      if (waiting && !waiting.sent) waiting.cancelled = true;
      return call('lair:request', [request], channelMutate('lair:request', [request])) as Promise<Snapshot>;
    }
    if (request.kind === 'send' && !request.preparedRequestId) {
      guardMutate(ws.connected);
      const wait: { cancelled: boolean; sent: boolean } = { cancelled: false, sent: false };
      sendWaits.set(request.sessionId, wait);
      try { return await sendPrepared(request, wait); }
      finally { if (sendWaits.get(request.sessionId) === wait) sendWaits.delete(request.sessionId); }
    }
    return call('lair:request', [request], channelMutate('lair:request', [request])) as Promise<Snapshot | RequestReceiptView | RequestReceiptView[]>;
  };

  /** Run prepare-send before web sends. Check cancellation after each await and use discard-prepared if preparation completed. */
  const sendPrepared = async (request: Extract<AppRequest, { kind: 'send' }>, wait: { cancelled: boolean; sent: boolean }): Promise<Snapshot> => {
    // On cancellation discard any newly created or existing prepared receipt and reject definitively without issuing send.
    let prepared = false;
    const cancelCheck = async (): Promise<void> => {
      if (!wait.cancelled) return;
      if (prepared) await call('lair:request', [{ kind: 'discard-prepared', sessionId: request.sessionId, requestIds: [request.requestId] }], { mutate: true }).catch(() => undefined);
      throw new Error(`LAIR_SEND_REJECTED:LAIR_CODE:send-cancelled:${shellText('shell.send.cancelledBeforeSend')}`);
    };
    const receiptOf = (expectedContentHash?: string) => call('lair:request', [{ kind: 'request-receipt', sessionId: request.sessionId, requestId: request.requestId,
      ...(expectedContentHash ? { expectedContentHash } : {}) }], { mutate: false }) as Promise<RequestReceiptView>;
    const receipt = await receiptOf();
    // Record an existing prepared receipt before checking cancellation so it can be discarded.
    if (receipt.state === 'prepared') prepared = true;
    await cancelCheck();
    if (receipt.state === 'absent') {
      await call('lair:request', [{ kind: 'prepare-send', sessionId: request.sessionId, requestId: request.requestId, text: request.text,
        attachmentIds: request.attachmentIds, draftRevision: request.draftRevision }], { mutate: true });
      prepared = true;
      await cancelCheck();
      const made = await receiptOf();
      await cancelCheck();
      if (made.state === 'absent' || made.state === 'content-mismatch') throw new Error(`LAIR_SEND_REJECTED:${t('web.bridge.receiptMismatch')}`);
      if (made.contentHash) {
        const check = await receiptOf(made.contentHash);
        await cancelCheck();
        if (check.state === 'content-mismatch') throw new Error(`LAIR_SEND_REJECTED:${t('web.bridge.receiptChanged')}`);
      }
    } else if (receipt.state === 'content-mismatch') {
      throw new Error(`LAIR_SEND_REJECTED:${t('web.bridge.receiptMismatch')}`);
    } else if (receipt.state === 'prepared') prepared = true;
    const latest = await receiptOf();
    await cancelCheck();
    if (latest.state !== 'prepared' && latest.state !== 'accepted' && latest.state !== 'queued' && latest.state !== 'dispatching'
      && latest.state !== 'running' && latest.state !== 'completed' && latest.state !== 'held' && latest.state !== 'unknown' && latest.state !== 'persist-pending') {
      throw new Error(`LAIR_SEND_REJECTED:${t('web.bridge.receiptUnconfirmed')}`);
    }
    if (latest.state !== 'prepared') {
      return call('lair:request', [{ kind: 'snapshot', sessionId: request.sessionId }], { mutate: false }) as Promise<Snapshot>;
    }
    if (latest.contentHash) {
      const check = await receiptOf(latest.contentHash);
      await cancelCheck();
      if (check.state === 'content-mismatch') throw new Error(`LAIR_SEND_REJECTED:${t('web.bridge.receiptChanged')}`);
    }
    // Dispatch without awaiting after the final check. Subsequent stop requests go directly to the backend.
    wait.sent = true;
    return call('lair:request', [{ ...request, preparedRequestId: request.requestId }], { mutate: true, long: true }) as Promise<Snapshot>;
  };

  // The UI executor handles and answers host AI screen commands for requests originating in this web view.
  // Count calls until reply transmission completes. Reply not-ready immediately above the limit and wait for replies before reloading on language changes.
  const appCommandListeners = new Set<(call: ScreenCommandCall) => void>();
  const unansweredCommands = new Set<string>();
  const overflowReplies = new Set<Promise<void>>();
  const commandIdleWaiters = new Set<() => void>();
  const notifyCommandIdle = () => {
    if (unansweredCommands.size || overflowReplies.size) return;
    for (const wake of [...commandIdleWaiters]) wake();
  };
  const sendCommandReply = (callId: string, result: ScreenCommandResult): Promise<void> =>
    (call('remote:app-command-reply', [callId, result], { mutate: false }) as Promise<unknown>).then(() => undefined, () => undefined);
  const replyAppCommand = (callId: string, result: ScreenCommandResult): Promise<void> =>
    sendCommandReply(callId, result).finally(() => { unansweredCommands.delete(callId); notifyCommandIdle(); });
  function receiveAppCommand(value: unknown): void {
    const accepted = parseScreenCommandCall(value);
    if (!accepted) return;
    if (!appCommandListeners.size || unansweredCommands.has(accepted.callId) || unansweredCommands.size >= SCREEN_COMMAND_WAITS_MAX) {
      const sending = sendCommandReply(accepted.callId, { ok: false, code: 'not-ready', message: 'screen command listener is not ready' })
        .finally(() => { overflowReplies.delete(sending); notifyCommandIdle(); });
      overflowReplies.add(sending);
      return;
    }
    // Forward commands even in hidden tabs. Set windowHidden from this tab's visibility.
    const { windowHidden: _foreignHidden, ...received } = accepted;
    const hidden = document.hidden;
    const delivered: ScreenCommandCall = hidden ? { ...received, windowHidden: true } : received;
    unansweredCommands.add(delivered.callId);
    for (const listener of appCommandListeners) listener(delivered);
  }
  const onAppCommand = (listener: (call: ScreenCommandCall) => void): (() => void) => {
    appCommandListeners.add(listener);
    return () => { appCommandListeners.delete(listener); };
  };
  /** Wait for pending screen command replies up to SCREEN_COMMAND_WAIT_MS. Clear the timer on completion. */
  const waitCommandReplies = (): Promise<void> => {
    if (!unansweredCommands.size && !overflowReplies.size) return Promise.resolve();
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); commandIdleWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, SCREEN_COMMAND_WAIT_MS);
      commandIdleWaiters.add(done);
    });
  };

  const uiLanguageSetting = storedUiLanguageSetting();
  bridge = {
    uiLanguage: resolveUiLanguage(uiLanguageSetting, navigator.languages),
    uiLanguageSetting,
    uiLanguageSystem: languageFromPreferred(navigator.languages),
    // Change only this browser's preference. After saving, reload if exit preparation succeeds (save drafts and check unsaved text).
    setUiLanguage: async setting => {
      try { if (setting === 'system') localStorage.removeItem(UI_LANGUAGE_KEY); else localStorage.setItem(UI_LANGUAGE_KEY, setting); }
      // Throw on save failure so the panel restores the previous choice and displays the error. Only a successful save followed by denied exit sets applied to false.
      catch { throw Object.assign(new Error(shellText('shell.language.failed')), { reasonKey: 'shell.language.failed' }); }
      try { await runPrepareClose(); await finishLeave(); }
      catch (error) {
        // Preserve the reason if saving UI state failed.
        const held = error instanceof Error ? /^LAIR_CLOSE_UNCONFIRMED:\s*([\s\S]*)$/.exec(error.message)?.[1] : undefined;
        return { applied: false, reload: false, message: held || shellText('shell.language.savedNotApplied') };
      }
      // A screen command that triggered this save replies after this function returns. Return first, then reload once all outstanding replies finish sending.
      void waitCommandReplies().then(() => location.reload());
      return { applied: true, reload: true };
    },
    keybindings: createWebKeybindings(),
    webConnection: { get: () => ({ ...webState }), subscribe: listener => { webListeners.add(listener); return () => webListeners.delete(listener); } },
    request: ((request: AppRequest) => forwardRequest(request).then(noteEngines)) as LairBridge['request'],
    // The browser captures microphone audio. The host handles dictation models and transcription (bridge-system.ts).
    speechStatus: () => systemBridge.speechStatus(),
    speechSetModel: model => systemBridge.speechChange({ kind: speechChange.model, model }),
    speechSetTidy: tidy => systemBridge.speechChange({ kind: speechChange.tidy, tidy }),
    speechSetWords: words => systemBridge.speechChange({ kind: speechChange.words, words }),
    speechDownload: model => systemBridge.speechChange({ kind: speechChange.download, model }),
    speechCancelDownload: model => systemBridge.speechChange({ kind: speechChange.cancel, model }),
    speechSetRunner: choice => systemBridge.speechSetRunner(choice),
    // Realtime voice needs the computer's own window.
    live: (() => reject('providerKey')) as LairBridge['live'],
    onLive: () => () => {},
    speechDelete: model => systemBridge.speechChange({ kind: speechChange.delete, model }),
    providerKey: {
      status: () => Promise.resolve({ available: false, reason: t('web.unsupported.providerKey') }),
      set: () => reject('providerKey'),
      clear: () => reject('providerKey'),
    },
    mcpSecret: {
      status: () => Promise.resolve({ available: false, reason: t('web.unsupported.mcpSecret') }),
      set: () => reject('mcpSecret'),
      clear: () => reject('mcpSecret'),
    },
    speechSetLanguage: language => systemBridge.speechChange({ kind: 'set-language', language }),
    speechPrepare: () => systemBridge.speechPrepare(),
    speechTranscribe: (pcm, prompt, onPartial) => systemBridge.speechTranscribe(pcm, prompt, onPartial),
    // Reuse the copy helper for transcripts. Reject on failure so the UI keeps the text in the modal.
    speechCopy: copyToClipboard,
    onSpeechStatus: listener => { speechListeners.add(listener); return () => speechListeners.delete(listener); },
    chooseFolder: () => reject('chooseFolder'),
    // The engine executable picker is desktop-only. The web UI accepts a pasted path.
    chooseEngineBinary: () => reject('chooseEngineBinary'),
    chooseFiles: async sessionId => { guardMutate(ws.connected); return attachBrowserFiles(sessionId, await pickLocalFiles(true), fileDeps); },
    dropFiles: async (sessionId, files) => { guardMutate(ws.connected); return attachBrowserFiles(sessionId, files, fileDeps); },
    pasteImage: async (sessionId, files) => { guardMutate(ws.connected); return files?.length ? attachBrowserFiles(sessionId, files, fileDeps) : pasteBrowserImage(sessionId, fileDeps); },
    // Stage multi-conversation sends from the file picker, dropped Files or pasted clipboard images.
    stageFiles: async (stageId, method, files) => {
      guardMutate(ws.connected);
      return stageBrowserFiles(stageId, method === 'choose' ? await pickLocalFiles(true) : method === 'paste' ? (files?.length ? files : [await clipboardImageFile()]) : files ?? [], fileDeps);
    },
    attachText: (sessionId, name, text) => call('lair:attach-text', [sessionId, name, text], { mutate: true }) as Promise<Snapshot | null>,
    saveDraft: (sessionId, text, expectedRevision) => call('lair:save-draft', [sessionId, text, expectedRevision], { mutate: true }) as Promise<Draft>,
    listNotes: () => call('lair:notes-list', []) as Promise<NoteSummary[]>,
    readNote: id => call('lair:note-read', [id]) as Promise<Note | null>,
    // As in saveDraft, propagate 'LAIR_NOTE_CONFLICT:' + JSON unchanged for the UI to parse.
    saveNote: (id, body, expectedRevision) => call('lair:note-save', [id, body, expectedRevision]) as Promise<Note>,
    deleteNote: id => call('lair:note-delete', [id]).then(() => undefined),
    searchNotes: query => call('lair:notes-search', [query]) as Promise<NoteSearchHit[]>,
    // The web capture board lacks optional screen, window and Lair browser capture and drag-out methods.
    // call classifies reads and mutations using the host gateway table in src/shared/requests.
    listBoards: language => call('lair:boards-list', [language ?? bridge.uiLanguage]) as Promise<import('../shared/contracts').BoardSummary[]>,
    readBoard: boardId => call('lair:board-read', [boardId]) as Promise<import('../shared/contracts').Board | null>,
    createBoard: (name, language) => call('lair:board-create', [name, language ?? bridge.uiLanguage]) as Promise<import('../shared/contracts').BoardSummary>,
    renameBoard: (boardId, name) => call('lair:board-rename', [boardId, name]).then(() => undefined),
    duplicateBoard: (boardId, language) => call('lair:board-duplicate', [boardId, language ?? bridge.uiLanguage]).then(() => undefined),
    deleteBoard: boardId => call('lair:board-delete', [boardId]).then(() => undefined),
    addBoardText: (boardId, input) => call('lair:board-add-text', [boardId, input]) as Promise<BoardCard>,
    addBoardImage: async (boardId, input) => { guardMutate(ws.connected); return uploadBoardImage(boardId, input); },
    boardAddClip: async (boardId, bundle) => { guardMutate(ws.connected); return uploadBoardClip(boardId, bundle); },
    // Encode WebP thumbnails as base64 only for remote transport. The host restores bytes. Convert in 8KB chunks to avoid spreading large arrays.
    setBoardThumb: (cardId, version, bytes) => {
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > BOARD_THUMB_MAX_BYTES) return Promise.reject(new Error('invalid thumb'));
      let binary = '';
      for (let at = 0; at < bytes.byteLength; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
      return call('lair:board-set-thumb', [cardId, version, btoa(binary)]) as Promise<BoardCard>;
    },
    moveBoardCards: (boardId, cards) => call('lair:board-move', [boardId, cards]) as Promise<import('../shared/contracts').BoardMoveResult>,
    saveBoardText: (cardId, text) => call('lair:board-save-text', [cardId, text]) as Promise<BoardCard>,
    deleteBoardCards: (boardId, cardIds) => call('lair:board-delete-cards', [boardId, cardIds]) as Promise<{ revision: number }>,
    restoreBoardCards: (boardId, cardIds) => call('lair:board-restore-cards', [boardId, cardIds]) as Promise<BoardCard[]>,
    transferBoardCards: (fromBoardId, toBoardId, cardIds) => call('lair:board-transfer', [fromBoardId, toBoardId, cardIds]) as Promise<{ revision: number }>,
    boardAttach: (sessionId, cardIds) => call('lair:board-attach', [sessionId, cardIds]) as Promise<import('../shared/contracts').BoardAttachResult>,
    // This image has no file path. Pass a File to attachBrowserFiles for conversation upload.
    boardAttachImage: async (sessionId, png, name) => {
      guardMutate(ws.connected);
      await attachBrowserFiles(sessionId, [new File([png as BlobPart], name, { type: 'image/png' })], fileDeps);
      return null;
    },
    // Fetch images with cookie-authenticated GETs under /lair/web/board/… and cache the unchanging files as immutable.
    boardImageUrl: (cardId, version, size) => `/lair/web/board/${encodeURIComponent(cardId)}/${Math.trunc(version)}/${Object.prototype.hasOwnProperty.call(BOARD_FILE_VARIANTS, size) ? size : 'original'}`,
    onBoardsChanged: listener => { boardsChangedListeners.add(listener); return () => boardsChangedListeners.delete(listener); },
    onPrepareClose: listener => { prepareCloseListeners.add(listener); return () => prepareCloseListeners.delete(listener); },
    onGitChanged: listener => { gitChangedListeners.add(listener); return () => gitChangedListeners.delete(listener); },
    previewFile: target => previewFileWeb(target, fileDeps),
    fileThumbnail: target => fileThumbnailUrl(target, fileDeps),
    fileInfo: target => fileInfoWeb(target, fileDeps),
    fileMedia: target => fileMediaUrl(target, fileDeps),
    fileAudioData: url => fileAudioBytes(url, fileDeps),
    fileCanvas: target => fileCanvasWeb(target, fileDeps),
    setCanvasInternet: (url, on) => setCanvasInternetWeb(url, on, fileDeps),
    onCanvasBlocked: listener => { canvasBlockedListeners.add(listener); return () => canvasBlockedListeners.delete(listener); },
    readHandoff: (sessionId, turnId) => call('lair:read-handoff', [sessionId, turnId], { mutate: false }) as Promise<{ text: string }>,
    readCompaction: (sessionId, compactionId) => call('lair:read-compaction', [sessionId, compactionId], { mutate: false }) as Promise<{ text: string }>,
    readDelegation: (sessionId, delegationId) => call('lair:read-delegation', [sessionId, delegationId], { mutate: false }) as Promise<{ task: string; result: string; partialResult?: string; missing?: true; activity?: import('../shared/contracts').DelegationActivity[] }>,
    readDelivery: (sessionId, turnId) => call('lair:read-delivery', [sessionId, turnId], { mutate: false }) as Promise<{ text: string }>,
    readRuleFile: (sessionId, turnId, path) => call('lair:read-rule-file', [sessionId, turnId, path], { mutate: false }) as Promise<import('../shared/contracts').RuleFileView>,
    writeRuleFile: (sessionId, turnId, path, version, text) => call('lair:write-rule-file', [sessionId, turnId, path, version, text], { mutate: true }) as Promise<import('../shared/contracts').RuleFileSave>,
    commonRules: action => call('lair:common-rules', [action]) as Promise<import('../shared/contracts').CommonRulesView>,
    memory: action => call('lair:memory', [action]) as Promise<import('../shared/contracts').MemoryResult>,
    commonMemory: action => call('lair:common-memory', [action]) as Promise<import('../shared/contracts').CommonMemoryResult>,
    projectRules: action => call('lair:project-rules', [action]) as Promise<import('../shared/contracts').ProjectRulesResult>,
    // Use copy URLs only for image versions to avoid large data URLs over WebSocket. Keep the original remote call for hosts without the feature.
    changes: action => (action.kind === 'read-file-version-image' && hostFeatureList()?.includes(GUEST_FEATURE_VERSION_COPY)
      ? versionImage(action) : call('lair:changes', [action]) as Promise<import('../shared/contracts').ChangesResult>),
    editors: () => call('remote:editors', [], { mutate: false }) as Promise<import('../shared/contracts').ExternalEditor[]>,
    openInEditor: request => call('remote:open-in-editor', [request], { mutate: true }).then(() => undefined),
    projectFiles: action => call('lair:project-files', [action]) as Promise<import('../shared/contracts').ProjectFilesResult>,
    saveFileCopy: target => downloadFileTarget(target, fileDeps),
    // The main process cannot write to the web user's system clipboard. The renderer copies via the browser's ClipboardItem.
    copyImage: async () => false,
    copyCapture: async () => false,
    // Request the original capture as a JPEG data URL and hand it to the browser for download. Retain the URL only for this call.
    saveCapture: async (ref, suggestedName) => {
      if (!ref || typeof ref.sessionId !== 'string' || typeof ref.turnId !== 'string' || typeof ref.captureId !== 'string' || typeof suggestedName !== 'string') {
        throw new WebUiError(t('web.bridge.copyFailed', { reason: '' }));
      }
      const { dataUrl } = await call('lair:request', [{ kind: 'browser-capture', sessionId: ref.sessionId, turnId: ref.turnId, captureId: ref.captureId }], { mutate: false }) as { dataUrl?: unknown };
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) throw new WebUiError(t('web.bridge.copyFailed', { reason: '' }));
      // The page's connect-src CSP blocks fetch(data:). Convert directly to a Blob.
      const blob = dataUrlBlob(dataUrl);
      if (!blob) throw new WebUiError(t('web.bridge.copyFailed', { reason: '' }));
      const url = URL.createObjectURL(blob);
      const name = suggestedName.replace(/[\\/\u0000-\u001f\u007f:]/g, '_') || 'capture.jpg';
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      anchor.click();
      URL.revokeObjectURL(url);
      return { path: name, size: blob.size, sha256: '' };
    },
    saveVersionCopy: (folder, path, id) => downloadViaHost(call, 'remote:version-copy', [{ folder, path, id }], 'lair-version-copy'),
    exportSession: sessionId => downloadViaHost(call, 'remote:export-session', [sessionId], 'lair-conversation.md'),
    exportDelegation: (sessionId, delegationId) => downloadViaHost(call, 'remote:export-delegation', [sessionId, delegationId], 'lair-delegation.md'),
    exportNote: id => downloadViaHost(call, 'remote:export-note', [id], 'lair-note.md'),
    buildDiagnostics: async sections => {
      const result = await call('lair:build-diagnostics', [sections], { mutate: false, long: true }) as Diagnostics;
      diagnosticsTexts.set(result.id, result.text);
      return result;
    },
    saveDiagnostics: async id => {
      const text = diagnosticsTexts.get(id);
      if (!text) throw new WebUiError(t('web.bridge.diagnosticsMissing'));
      const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const name = `lair-diagnostics-${id}.md`;
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      anchor.click();
      URL.revokeObjectURL(url);
      return { path: name, size: text.length, sha256: '' };
    },
    // Download host logs in the browser. Local device logs are unavailable on the web.
    openLogFolder: which => {
      if (which !== 'host') return reject('openLogFolder');
      return downloadViaHost(call, 'remote:logs', [{ kind: 'download', name: 'lair.log' }], 'lair.log').then(() => undefined);
    },
    records: () => reject('records'),
    copyText: copyToClipboard,
    listWorkspaceFiles: (scope, query) => call('lair:list-workspace-files', [scope, query], { mutate: false }) as Promise<import('../shared/contracts').WorkspaceListing>,
    watchWorkspace: scope => watch('lair:watch-workspace', scope),
    watchFile: target => watch('lair:watch-file', target),
    listSessionFiles: (sessionId, filter) => call('lair:list-session-files', [sessionId, filter], { mutate: false }) as Promise<import('../shared/contracts').SessionFileList>,
    removeUnusedFiles: targets => call('lair:remove-unused-files', [targets], { mutate: true }) as Promise<import('../shared/contracts').UnusedCleanup>,
    listRestoreLeftovers: () => call('lair:list-restore-leftovers', [], { mutate: false }) as Promise<import('../shared/contracts').RestoreLeftover[]>,
    removeRestoreLeftover: name => call('lair:remove-restore-leftover', [name], { mutate: true }) as Promise<{ bytes: number }>,
    listFileSessions: () => call('lair:list-file-sessions', [], { mutate: false }) as Promise<import('../shared/contracts').SessionFileCount[]>,
    // Use host actions directly. The host gateway rejects mutations from read-only devices and the UI shows its message.
    attachWorkspaceFiles: (sessionId, paths) => call('lair:attach-workspace-files', [sessionId, paths], { mutate: true, long: true }) as Promise<Snapshot>,
    listFolder: request => call('lair:list-folder', [request], { mutate: false }) as Promise<import('../shared/contracts').FolderListing>,
    attachFolderFiles: (sessionId, root, paths) => call('lair:attach-folder-files', [sessionId, root, paths], { mutate: true, long: true }) as Promise<Snapshot>,
    sessionState: (sessionId, turnLimit, known, records, recordScope) => call('lair:session-state', recordScope !== undefined ? [sessionId, turnLimit, known, records, recordScope] : known === undefined ? [sessionId, turnLimit] : records === undefined ? [sessionId, turnLimit, known] : [sessionId, turnLimit, known, records], { mutate: false }) as Promise<import('../shared/contracts').SessionState>,
    sessionTurns: ((sessionId: string, turnIds: string[], withRecords?: true) => call('lair:session-turns', withRecords === undefined ? [sessionId, turnIds] : [sessionId, turnIds, withRecords], { mutate: false })) as import('../shared/contracts').LairBridge['sessionTurns'],
    restart: () => systemBridge.restart(),
    onChanged: listener => { changedListeners.add(listener); return () => changedListeners.delete(listener); },
    onWorkspaceChanged: listener => { workspaceListeners.add(listener); return () => workspaceListeners.delete(listener); },
    onFileChanged: listener => { fileChangedListeners.add(listener); return () => fileChangedListeners.delete(listener); },
    onBackendError: listener => { errorListeners.add(listener); return () => errorListeners.delete(listener); },
    onOpenTarget: listener => { openTargetListeners.add(listener); return () => openTargetListeners.delete(listener); },
    // Prefilling the composer from commands or links is desktop-only. The web UI neither receives nor advertises it.
    onPrefillNew: () => () => undefined,
    cliReady: () => undefined,
    cliTicketDone: () => undefined,
    onAttention: listener => { attentionListeners.add(listener); return () => attentionListeners.delete(listener); },
    onFind: listener => { findListeners.add(listener); return () => findListeners.delete(listener); },
    onShowDiagnostics: listener => { diagnosticsListeners.add(listener); return () => diagnosticsListeners.delete(listener); },
    // The web UI lacks the main process import result dialog and receives no corresponding signal.
    onShowImportedFolders: () => () => undefined,
    onRecordsPhase: listener => systemBridge.onRecordsPhase(listener),
    platform: navigator.platform || 'browser',
    hostPlatform: hostPlatformValue,
    onDraftChanged: listener => { draftListeners.add(listener); return () => draftListeners.delete(listener); },
    onNotesChanged: listener => { notesChangedListeners.add(listener); return () => notesChangedListeners.delete(listener); },
    onWindowState: listener => { windowStateListeners.add(listener); return () => windowStateListeners.delete(listener); },
    onCommand: listener => { commandListeners.add(listener); return () => commandListeners.delete(listener); },
    closeWindow: () => { /* The browser closes tabs. */ },
    setWindowButtonsHidden: () => { /* No window controls on the web. */ },
    runMenuCommand: () => { /* The web palette has no main process commands. */ },
    quitApp: () => { window.alert(t('web.unsupported.quitApp')); },
    appInfo: { version: 'web', build: 'web', packaged: false },
    theme: {
      get: () => Promise.resolve(themeState()),
      set: preference => { themePref = preference; try { if (themePref === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, themePref); } catch { /* Storage blocked. */ } applyTheme(); return Promise.resolve(themeState()); },
      setConvColor: display => {
        convColorPref = readConvColor(display?.style, display?.strength);
        try {
          if (convColorPref.style === DEFAULT_CONV_COLOR.style && convColorPref.strength === DEFAULT_CONV_COLOR.strength) localStorage.removeItem(CONV_COLOR_KEY);
          else localStorage.setItem(CONV_COLOR_KEY, JSON.stringify(convColorPref));
        } catch { /* Storage blocked. */ }
        applyTheme();
        return Promise.resolve(themeState());
      },
      onChange: listener => { themeListeners.add(listener); return () => themeListeners.delete(listener); },
      custom: webTheme.custom,
    },
    update: {
      status: () => Promise.resolve(null),
      check: () => rejectUpdate(),
      download: () => rejectUpdate(),
      cancel: () => rejectUpdate(),
      apply: () => rejectUpdate(),
      setAutoCheck: () => rejectUpdate(),
      openFolder: () => rejectUpdate(),
      onStatus: () => () => undefined,
    },
    closeBehavior: { get: () => Promise.resolve(null), set: () => Promise.resolve(null) },
    // View and control host browser tabs through images. The panel renders only with remote-browser support.
    browser: createWebBrowser({
      call,
      enabled: () => (hostFeatureList()?.includes('remote-browser') ?? false),
      page: () => hostFeatureList()?.includes(GUEST_FEATURE_REMOTE_BROWSER_PAGE) ?? false,
      copy: () => hostFeatureList()?.includes(GUEST_FEATURE_REMOTE_BROWSER_COPY) ?? false,
      library: () => hostFeatureList()?.includes(GUEST_FEATURE_REMOTE_BROWSER_LIBRARY) ?? false,
      login: () => hostFeatureList()?.includes(GUEST_FEATURE_REMOTE_BROWSER_LOGIN_OFFERS) ?? false,
      events: listener => { browserEventListeners.add(listener); return () => { browserEventListeners.delete(listener); }; },
      // Always expose the Chrome extension tab bridge. Open it only for nonparticipants with remote-browser-chrome, otherwise hide the pane.
      chrome: {
        enabled: () => (hostFeatureList()?.includes(GUEST_FEATURE_REMOTE_BROWSER_CHROME) ?? false),
        events: listener => { chromeEventListeners.add(listener); return () => { chromeEventListeners.delete(listener); }; },
      },
    }),
    terminal: createWebTerminalBridge(call, session.ws.terminal, () => (offline ? t('web.bridge.terminalOffline') : guestBlockReason(connectionState))),
    remote: {
      mode: 'remote',
      hostId: session.host?.id ?? null,
      host: (_action: RemoteHostAction) => Promise.reject(new WebUiError(t('web.unsupported.hostSettings'))) as Promise<RemoteHostResult>,
      onHostStatus: listener => { hostStatusListeners.add(listener); return () => hostStatusListeners.delete(listener); },
      connect: () => Promise.reject(new WebUiError(t('web.unsupported.alreadyConnected'))),
      // Web clients cannot open SSH tunnels. Reject connection and listener actions and expect no status events.
      sshConnect: () => Promise.reject(new WebUiError(t('web.unsupported.action'))),
      ssh: () => Promise.reject(new WebUiError(t('web.unsupported.action'))),
      onSshState: () => () => undefined,
      // Web clients cannot run Cloudflare tunnels either. Reject actions and expect no status events.
      cloudflare: () => Promise.reject(new WebUiError(t('web.unsupported.action'))),
      onCloudflareState: () => () => undefined,
      hostFeatures: () => Promise.resolve(Array.isArray(hostFeatures) ? hostFeatures.filter((item): item is string => typeof item === 'string') : null),
      guest: async action => {
        // History backup, restore and import reuse the host folder picker and show confirmations and results in UI dialogs.
        if (action.kind === 'backup' || action.kind === 'restore' || action.kind === 'import') return systemBridge.records(action);
        // For host updates requiring restart, the bridge handles blocker overrides and notices.
        if (action.kind === 'update') return systemBridge.update({ action: action.action, ...(action.on === undefined ? {} : { on: action.on }) });
        if (action.kind === 'browse') return call('remote:browse', [{ purpose: action.purpose, ...(action.path ? { path: action.path } : {}), ...(action.hidden === true ? { hidden: true } : {}) }], { mutate: false });
        if (action.kind === 'pick') return call('remote:pick', [{ path: action.path, purpose: action.purpose }], { mutate: true });
        // Route device listing, renaming, permissions and revocation to existing host actions. Codes, passwords and disabling remote access require local host interaction.
        if (action.kind === 'door' && typeof action.action === 'string' && /^device\.(list|rename|rename-other|lower-permission|revoke)$/.test(action.action)) {
          return call(`door:${action.action}`, [action.args ?? {}], { mutate: action.action !== 'device.list' });
        }
        throw new WebUiError(t('web.unsupported.action'));
      },
      onConnection: listener => { connectionListeners.add(listener); listener({ ...connectionState }); return () => connectionListeners.delete(listener); },
      onEvent: listener => { remoteEventListeners.add(listener); queueMicrotask(maybeRecover); return () => remoteEventListeners.delete(listener); },
      screen: () => openWebScreen(session.ws.screen, () => screenCapable, () => {
        // Browsers cannot read host rejection codes. Network and proxy failures look identical.
        // Cite permissions only for confirmed read-only access. Unknown access (null) and all other cases get a generic connection failure.
        const reason = !screenCapable ? t('web.unsupported.screenBrowser')
          : connectionState.permission === 'view-only' ? t('web.unsupported.screenPermission')
            : Array.isArray(hostFeatures) && !hostFeatures.includes('screen-settings') ? t('web.unsupported.screenNode')
              : t('web.unsupported.screenFailed');
        errorListeners.forEach(listener => listener(reason, false));
        // Close the open screen frame so it cannot stay stuck connecting.
        window.dispatchEvent(new CustomEvent('lair-screen-refused'));
      }),
    },
    searchSessions: query => call('lair:search-sessions', [query], { mutate: false }) as Promise<import('../shared/contracts').SearchResult>,
    findInSession: (sessionId, query) => call('lair:find-in-session', [sessionId, query], { mutate: false }) as Promise<import('../shared/contracts').FindResult>,
  };

  prepareCloseRun = async () => {
    for (const listener of prepareCloseListeners) await listener();
  };

  // Replace all markers with the renderer draft cache's current list of unsaved drafts.
  window.addEventListener('lair-drafts-unsaved', event => {
    const ids = (event as CustomEvent<{ ids?: unknown }>).detail?.ids;
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) return;
    draftDirty.clear();
    for (const id of ids as string[]) draftDirty.set(id, true);
  });

  window.addEventListener('beforeunload', event => {
    // Include new text without a session and drafts in other conversations. Use only the browser's native warning.
    if (leaveApproved) return;
    if (hasUnsavedDrafts() || collectUnsavedTexts().length) { event.preventDefault(); event.returnValue = ''; }
  });

  // Read feature flags through getters on every access because they arrive after connection. Hide methods for hosts that omit the flags.
  Object.defineProperties(bridge, {
    uploadSourceFile: { enumerable: true, get: (): SourceUploadBridge['uploadSourceFile'] => (hostFeatureList()?.includes(GUEST_FEATURE_SOURCE_UPLOAD) ? uploadSourceFile : undefined) },
    exportBrowserRecord: { enumerable: true, get: (): BrowserRecordExportBridge['exportBrowserRecord'] => (hostFeatureList()?.includes(GUEST_FEATURE_BROWSER_RECORD_EXPORT)
      ? (sessionId, turnId) => downloadViaHost(call, 'remote:export-browser-record', [sessionId, turnId], 'browser-record.html').then(made => made?.path ?? null)
      : undefined) },
  });

  maybeRecover();
  // Screen commands sit outside LairBridge. The renderer accesses them through a narrow type using desktop preload names. Omit chooseFolders.
  // Match desktop preload's themeWrite (ThemeWriteBridge). Convert browser epoch deadlines to remaining milliseconds before sending via the same request path.
  const themeWrite: ThemeWriteBridge = { request: (request, deadline) => webTheme.write(request, typeof deadline === 'number' ? deadline : undefined) };
  return Object.assign(bridge, { onAppCommand, replyAppCommand, themeWrite });
}

/** Fetch all uncleared prepared sends from the host at once. Report even an empty list so the UI clears its cache, counts and dialog. */
async function recoverPrepared(call: (channel: string, args: unknown[], options?: { mutate: boolean; long?: boolean }) => Promise<unknown>, onOpen: (item: RequestReceiptView) => void): Promise<void> {
  const list = await call('lair:request', [{ kind: 'list-prepared-all' }], { mutate: false });
  const items = Array.isArray(list) ? list as RequestReceiptView[] : [];
  const titles = new Map<string, string>();
  for (const item of items) titles.set(item.sessionId, item.title ?? '');
  showPreparedRecovery(items, titles, onOpen);
}

export { WsCallError };
