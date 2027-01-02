/**
 * The main process starts this helper only when the remote gateway is enabled.
 * Two 127.0.0.1 ports (Tailscale and Cloudflare) receive HTTP and WebSocket traffic behind HTTPS.
 * Register via pairing code (phone QR or link), Tailscale owner address or Cloudflare password, then connect with device keys.
 * The public Cloudflare port does not check Access assertions.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, open as openFile, readdir, readFile, rename, rm, stat, utimes, writeFile, type FileHandle } from 'node:fs/promises';
import { constants, createReadStream, existsSync, readFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { connect as netConnect, isIPv4, type Socket } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { createDoor, Refusal, type Effect } from './door';
import { readTailscaleOwner } from './tailscale-cli';
import { deviceView, registryLoad, registryWrite, sameHash, type DeviceRecord } from './registry';
import { ReceiptStore, RESULT_STORE_LIMIT } from './receipt-store';
import { deleteBoardPlay, deleteBoardPlayDevice, findBoardPlay, issueBoardPlay, touchBoardPlay } from './board-play';
import { checkPortOwner, PortOwnerError } from './port-owner';
import { listenFailed, reachableWebOrigins } from './reachable';
import { buildSshLinkPairs } from './ssh-route';
import { readPeerResources } from './resource-hardware';
import type { SystemResourcesRequest } from '../shared/requests/system-resources';
import { GUEST_FEATURE_START_PICK } from './shared';
import { DEFAULT_CLOUDFLARE_PORT, DEFAULT_TAILSCALE_PORT, REMOTE_MIN_VERSION, REMOTE_VERSION, GUEST_FEATURE_THEME_PACKAGE, RUNTIME_SERVER_UNSUPPORTED_FEATURES, WEB_CONTRACT, WEB_GRANT_MS,
  runtimeChannelBlocked, sshHttpMode, WEB_CANVAS_PING_PATH, effectiveWebOrigins,
  type DevicePermission, type DoorInbound, type DoorOutbound, type HostOp, type RegistryAuthContext, type RegistryDeviceLiveAuth, type RegistryEpochDeviceSnapshot, type RemoteSettings,
  type RemoteStatus, type Tunnel, webOpenUrl } from './shared';
import { CANVAS_STYLE_SCAN, canvasStyleFor, canvasStyleOffset } from '../backend/canvas-scrollbar';
import { linkNew } from '../backend/link-new';
import { THEME_PACKAGE, type ThemePackageInspectResult } from '../shared/theme-catalog';
import { DESKTOP_CANVAS_SANDBOX } from '../shared/desktop-canvas';
import { loadWebStaticRoot, serveWebStatic, type WebStaticRoot } from './web-static';
import { TERMINAL_ID, type TerminalPortInbound } from '../shared/terminal-protocol';
import { CHROME_EVENT_CHANNELS } from '../shared/browser-chrome';
import { SCREEN_CLIPBOARD_MAX, SCREEN_CLOSE, SCREEN_FRAME_KIND, SCREEN_HEADER, SCREEN_TEXT_MAX, type CaptureIn, type CaptureOut, type ScreenDoorIn, type ScreenDoorOut, type ScreenInput,
  type ScreenState, type ScreenWireIn, type ScreenWireOut } from './screen-protocol';
import { ACTIONS as PHONE_ACTIONS, CONTRACT_ACCEPTS, DEFAULTS as PHONE_DEFAULTS, HEADERS as PHONE_HEADERS } from './phone-contract';
import { contractAccepted, createPhone, PHONE_FEATURES, PhoneJson, withoutMemoryExpiry } from './phone';
import { webStaticAccess } from './web-static';
import { deviceRefusal, type DeviceRefusal } from './refusal';
import { closeRefusedPhoneScreen, phoneScreenRefusal } from './phone-screen';
import { isWireText, wire, WireError, wireKo, wireOf, type WireText } from '../shared/i18n/wire';
import { channelGroup } from '../host/request-gate';
import { openThemeFile, themeFileTarget, themeVideoTarget } from '../host/theme-file';
import { openThemeScene, sceneTables } from '../host/theme-scene-file';
import { sceneCsp, themeStreamPlan, withSceneTail } from '../host/theme-stream';
import { isThemeId } from '../logic/theme-values';
import { DOOR_ACTIONS } from '../shared/remote-channels';
import { SCREEN_AI_COMMANDS, type ScreenAiArg, type ScreenAiCommandId } from '../shared/screen-ai-commands';
import { ATTACHMENTS_PER_REQUEST, PANES_MAX } from '../shared/session-run';
import { PhoneEvents, type EventConn } from './phone-events';
import { CHANGED_PACE_MS, GLOBAL_CHANGED_PACE_MS, createChangedPacer } from './changed-pacer';
import { createPush } from './phone-push';
import { answerBytes, answerObject, sourceInput } from './phone-shapes';
import { GUEST_FEATURE_APP_ACTIONS, GUEST_FEATURE_APP_ACTIONS_V2, GUEST_FEATURE_HANDOFF_AGENT, GUEST_FEATURE_SUB_SESSION_FREE, GUEST_FEATURE_APP_COMMANDS, GUEST_FEATURE_APP_COMMANDS_V2, GUEST_FEATURE_APP_COMMANDS_V3, GUEST_FEATURE_APP_COMMANDS_V4, GUEST_FEATURE_APP_COMMANDS_V5, GUEST_FEATURE_APP_COMMANDS_V6, GUEST_FEATURE_APP_COMMANDS_V7, GUEST_FEATURE_APP_COMMANDS_V8, GUEST_FEATURE_APP_COMMANDS_V9, GUEST_FEATURE_APPROVAL_MODE,GUEST_FEATURE_CHAT_FOLDER, GUEST_FEATURE_DELEGATION_ACCOUNTS, GUEST_FEATURE_ROLE_TARGETS, GUEST_FEATURE_ELICITATION, GUEST_FEATURE_ASYNC_QUESTIONS, GUEST_FEATURE_ENGINE_UPDATE, GUEST_FEATURE_GIT_SETTINGS, GUEST_FEATURE_GIT_SETTINGS_ACTIONS, GUEST_FEATURE_GITHUB_ISSUES, GUEST_FEATURE_GITHUB_PR,GUEST_FEATURE_GITHUB_PR_CREATE, GUEST_FEATURE_MCP_SKILLS_MINIMAL, GUEST_FEATURE_MEMORY_EXPIRY, GUEST_FEATURE_SKILLS_GLOBAL, GUEST_FEATURE_MIGRATE_SCAN, GUEST_FEATURE_REMOTE_ACCOUNTS, GUEST_FEATURE_REMOTE_BROWSER, GUEST_FEATURE_REMOTE_BROWSER_PAGE, GUEST_FEATURE_REMOTE_BROWSER_COPY, GUEST_FEATURE_REMOTE_BROWSER_LIBRARY, GUEST_FEATURE_REMOTE_BROWSER_LOGIN_OFFERS, GUEST_FEATURE_REMOTE_BROWSER_CHROME, GUEST_FEATURE_REMOTE_BROWSER_CHROME_DESKTOP, GUEST_FEATURE_SOURCE_UPLOAD,GUEST_FEATURE_BROWSER_RECORD_EXPORT, GUEST_FEATURE_REMOTE_NOTIFY, GUEST_FEATURE_BROWSE_HIDDEN, GUEST_FEATURE_REMOTE_EDITOR, GUEST_FEATURE_BROWSER_OPEN, GUEST_FEATURE_VERSION_COPY, GUEST_FEATURE_OTHER_FOLDER, GUEST_FEATURE_COMMAND_ALLOWS, GUEST_FEATURE_SESSION_APPROVAL, GUEST_FEATURE_AUTO_COMPACT_LAYERS, GUEST_FEATURE_AUTO_COMPACT_FREE, GUEST_FEATURE_MEMORY_OPTIONS, GUEST_FEATURE_DUPLICATE_CHAT, GUEST_FEATURE_OUTPUT_FOLDER, GUEST_FEATURE_SAVE_LOCATIONS, GUEST_FEATURE_HOST_ADMIN, GUEST_FEATURE_REMOTE_TEMP, GUEST_FEATURE_REMOTE_TOOLS, GUEST_FEATURE_REMOTE_UPDATE, GUEST_FEATURE_REPLY_PARTS, GUEST_FEATURE_REPLY_PATH_CHECK, GUEST_FEATURE_SESSION_PROJECT, GUEST_FEATURES_HEADER, GUEST_FEATURES_QUERY, type RemoteMeta } from './shared';
import { replyParts } from './reply-parts';
import { BOARD_IMAGE_MAX_BYTES, BOARD_IMAGE_MAX_PIXELS, BOARD_IMAGE_MAX_SIDE, BOARD_THUMB_MAX_BYTES, type AttentionEvent, type BoardCard, type BoardChange, type CommonMemoryResult, type Draft, type ProjectSourceList } from '../shared/contracts';
import { BOARD_WEB_UPLOAD_SOURCES } from '../shared/board-types';
import { BOARD_CLIP_BUNDLE_MAX_BYTES, BOARD_FILE_VARIANTS, type BoardFileVariant } from '../shared/board-video';
import { DOC_FILE_BYTES } from '../shared/document-limits';

export interface DoorPort {
  postMessage(message: unknown): void;
  onMessage(callback: (data: unknown) => void): void;
  onClose(callback: () => void): void;
  start(): void;
  close(): void;
}

export interface ParentPort {
  postMessage(message: unknown, transfer?: DoorPort[]): void;
  onMessage(callback: (data: unknown, transfer?: DoorPort[]) => void): void;
}

export interface RemoteRuntimeStartOptions {
  port: ParentPort;
  /** Fallback path for static assets such as Electron dist/web. */
  webRoot?: string;
  /** Handshake features default to PHONE_FEATURES. Node servers normally omit RUNTIME_SERVER_UNSUPPORTED_FEATURES. */
  runtimeFeatures?: string[];
  onShutdown: () => void;
}

let parentPort: ParentPort;
let shutdownHook: () => void;
let fallbackWebRoot: string | undefined;
const send = (message: DoorOutbound) => parentPort.postMessage(message);
const log = (line: string) => send({ kind: 'log', line });

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let dataDir = '';
let appVersion = '';
/** Host build number recorded at packaging, or dev during development. Included in desktop client handshakes. */
let appBuild = '';
let hostOs = process.platform;
let packaged = false;
let settings: RemoteSettings;
/** Main process reports app-owned ports that preview routes always reject. */
let appPorts: number[] = [];
/** SSH link fields supplied by main during init. Used only in SSH mode. */
let sshLinkSource: { routes: Array<{ user: string; host: string; port: number }>; hostKey: string | null } | null = null;
let door: ReturnType<typeof createDoor>;
let startFailure: RemoteStatus['blocked'] = null;
// Desktop may still be collecting SSH link information when these updates arrive.
const beforeInit: DoorInbound[] = [];
let controlLocked = false;
/** Main signals pending remote restart or restore. Block terminal input during preparation. */
let transition = false;
/** In-memory approvals-v2 support from phone handshakes. Ignore stale registry epochs or key hashes without changing storage format. */
const phoneApprovalsV2 = new Map<string, { supported: boolean; recordScope: boolean; elicitation: boolean; browser: boolean; memoryExpiry: boolean; registryEpoch: number; keyHash: string }>();
/** Gateway instance ID changes on restart to distinguish reused epoch zero. */
let doorInstanceId = randomUUID();
type PendingExecution = 'queued' | 'sent' | 'cancel-pending' | 'host-accepted' | 'settled';
type PendingDelivery = 'live' | 'stale';
type RegistryCleanupTask =
  | { kind: 'app'; client: AppClient }
  | { kind: 'terminal'; deviceId: string; run: () => Promise<void> }
  | { kind: 'screen'; session: number; deviceId: string; epoch: number }
  | { kind: 'phone'; run: () => Promise<void> }
  | { kind: 'host-cache'; cleanupId: string; epoch: number; devices: RegistryEpochDeviceSnapshot[] };

// Only TS can retain sockets, cleanup closures and the pre-replacement host snapshot.
const cleanupTasks = new Map<string, RegistryCleanupTask>();
let cleanupDevices: RegistryEpochDeviceSnapshot[] = [];
/** Wait for host display cleanup acknowledgement after screen-close, input release and screen-cleanup-done. */
let screenCleanupWait: { session: number; resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null = null;
/** Track screen-cleanup-done and late ACKs during registry reset. Retries for the same session succeed immediately. Clear when reset finishes. */
const screenCleanupCompleted = new Set<number>();
const SOCKET_TERMINATE_MS = 5000;
/** Host cache cleanup ACKs are idempotent by cleanupId and epoch. Track barriers and completion per doorInstanceId. */
const HOST_CLEANUP_MS = 30_000;
/** Gateway identity for internal main-process reads of terminal lists and restore results only. */
const DOOR_DEVICE: DeviceRecord = { id: '00000000-0000-4000-8000-000000000000', name: '원격 문', kind: 'phone', os: '', appVersion: '', keyHash: '',
  permission: 'view-only', registeredAt: '', identity: null, tunnel: null, via: 'code', revokedAt: null };
const servers: Server[] = [];
const listeningText: Record<Tunnel, WireText | null> = { tailscale: null, cloudflare: null };
/** Last connection. Only newly accepted connections get acceptedAt. Treat unmarked legacy records as advisory. */
let seen: Record<string, { lastSeenAt?: string; lastTunnel?: Tunnel; acceptedAt?: string }> = {};
let seenTimer: NodeJS.Timeout | null = null;

const MAX_BODY = 64 * 1024;
/** Body limit for /lair/call actions. Registration, handshake, upload start and dictation retain MAX_BODY. */
const CALL_MAX_BODY = 8 * 1024 * 1024;
let webStaticRoot: WebStaticRoot | null = null;
let runtimeFeatureList: string[] | null = null;
const verifiedWebRequests = new WeakMap<IncomingMessage, { deviceId: string; ctx: RegistryAuthContext; tunnel: Tunnel }>();
interface WebCanvasGrant {
  grantId: string;
  deviceId: string;
  keyHash: string;
  registryEpoch: number;
  permission: DevicePermission;
  canvasId: string;
  parentOrigin: string;
  expiresAt: number;
  issuedAt: number;
}
// Extend expiry during use up to 12 hours after issuance.
const WEB_CANVAS_GRANT_MAX_MS = 12 * 60 * 60_000;
const webCanvasGrants =new Map<string, WebCanvasGrant>();
const webSceneGrants = new Map<string, { ctx: RegistryAuthContext; themeId: string; parentOrigin: string; expiresAt: number }>();
let themeScenes: ReturnType<typeof sceneTables> | undefined;
interface WebMediaToken { deviceId: string; keyHash: string; registryEpoch: number; target: unknown; media: string; expiresAt: number }
const webMediaTokens = new Map<string, WebMediaToken>();

// ---------------------------------------------------------------------------
// Rejections
// ---------------------------------------------------------------------------

/** Attach an i18n wire key while preserving the rejection message. */
const refuseWire = (status: number, code: string, i18n: WireText, message: string, detail?: unknown) => new Refusal(status, code, message, detail, i18n);

function reply(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  replyJson(response, status, JSON.stringify(body));
}

function replyJson(response: ServerResponse, status: number, text: string | Buffer): void {
  if (response.headersSent) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

/**
 * Upload and dictation successes outside the action envelope use phone contract shapes such as UploadStartResponse or the desktop v1 { ok, result } envelope.
 * Return an empty object to phones when no result exists.
 */
function replyData(response: ServerResponse, device: DeviceRecord, value: unknown): void {
  if (device.kind === 'phone') reply(response, 200, value ?? {});
  else reply(response, 200, { ok: true, result: value });
}

function replyWeb(response: ServerResponse, value: unknown): void {
  reply(response, 200, value ?? {});
}

function purgeWebGrants(deviceId?: string): void {
  if (!deviceId) { webCanvasGrants.clear(); webSceneGrants.clear(); webMediaTokens.clear(); return; }
  for (const [id, item] of webSceneGrants) if (item.ctx.deviceId === deviceId) webSceneGrants.delete(id);
  for (const [id, item] of webCanvasGrants) if (item.deviceId === deviceId) webCanvasGrants.delete(id);
  for (const [id, item] of webMediaTokens) if (item.deviceId === deviceId) webMediaTokens.delete(id);
}

async function webHttpAuth(tunnel: Tunnel, request: IncomingMessage, opts?: { media?: boolean; fontMedia?: boolean; mutation?: boolean; uploadId?: string }) {
  const kind = opts?.uploadId !== undefined ? 7 : opts?.mutation ? 4 : opts?.media ? (opts.fontMedia ? 6 : 5) : 3;
  const auth = await door.auth(kind, tunnel, request, opts?.uploadId);
  if (auth.touch) touch(auth.device.id, tunnel);
  verifiedWebRequests.set(request, { deviceId: auth.device.id, ctx: auth.ctx, tunnel });
  return auth;
}

function webFileTargetOf(url: URL, ctx: RegistryAuthContext): unknown {
  const rawM = url.searchParams.get('m');
  if (rawM && /^[0-9a-f-]{36}$/i.test(rawM)) {
    const entry = webMediaTokens.get(rawM.toLowerCase());
    if (!entry || entry.expiresAt <= Date.now() || entry.deviceId !== ctx.deviceId || entry.keyHash !== ctx.keyHash || entry.registryEpoch !== ctx.registryEpoch) {
      throw refuseWire(404, 'not-found', wire('wireDoor.refuse.fileNotFound'), '파일을 찾지 못했어.');
    }
    return entry.target;
  }
  if (url.searchParams.get('t')) return fileTargetOf(url);
  throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.fileTargetInvalid'), '파일 대상이 올바르지 않아.');
}

function issueWebCanvasGrant(device: DeviceRecord, ctx: RegistryAuthContext, parentOrigin: string, canvasId: string): { grantId: string; expiresAt: string } {
  const grantId = randomBytes(24).toString('base64url');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + WEB_GRANT_MS;
  webCanvasGrants.set(grantId, { grantId, deviceId: device.id, keyHash: ctx.keyHash, registryEpoch: ctx.registryEpoch, permission: device.permission,
    canvasId, parentOrigin, expiresAt, issuedAt });
  while (webCanvasGrants.size > 512) {
    const first = webCanvasGrants.keys().next().value;
    if (first === undefined) break;
    webCanvasGrants.delete(first);
  }
  return { grantId, expiresAt: new Date(expiresAt).toISOString() };
}

/**
 * Scope connect-src and frame-src to the grant directory. With internet enabled, add https: and wss: as on desktop canvases.
 * Only dedicated canvas requests supply canvasOrigin. Multiple canvases share it, so allow just the grant directory instead of 'self'.
 * Allow same-origin nested frames and storage only there because the workspace is separate. Keep workspace-origin canvases opaque.
 */
function grantCanvasCsp(parentOrigin: string, grantId: string, internet: boolean, canvasOrigin: string | null): string {
  const net = internet ? ' https: wss:' : '';
  const folder = `${canvasOrigin ?? parentOrigin}/lair/web/grant/${grantId}/`;
  const own = canvasOrigin ? folder : "'self'";
  // Add the canvas origin to frame-ancestors so other files on that origin can contain nested frames.
  const ancestors = canvasOrigin ? `${parentOrigin} ${canvasOrigin}` : parentOrigin;
  return `default-src 'none'; script-src ${own} 'unsafe-inline'${net}; style-src ${own} 'unsafe-inline'${net}; img-src ${own} data: blob:${net}; font-src ${own} data:${net}; media-src ${own} blob:${net}; connect-src ${folder} data: blob:${net}; frame-src ${folder} data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors ${ancestors}; sandbox ${canvasOrigin ? DESKTOP_CANVAS_SANDBOX : 'allow-scripts'}`;
}

/** Canvas path by grant ID on workspace and dedicated origins. Default to the grant's index.html. */
function webGrantPath(path: string): { id: string; subpath: string } | null {
  const match = /^\/lair\/web\/grant\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(path);
  return match ? { id: match[1], subpath: match[2] && match[2].length > 1 ? match[2] : '/index.html' } : null;
}

function failure(response: ServerResponse, id: string | undefined, error: unknown): void {
  if (error instanceof HttpInflightAbort || error instanceof UploadInflightAbort) return;
  if (error instanceof Refusal) {
    reply(response, error.status, { ...(id ? { id } : {}), ok: false, error: { code: error.code, message: error.message, ...(error.detail === undefined ? {} : { detail: error.detail }), ...(error.i18n ? { i18n: error.i18n } : {}) } });
    return;
  }
  log(`원격 문 오류 · ${error instanceof Error ? error.stack || error.message : String(error)}`);
  reply(response, 500, { ...(id ? { id } : {}), ok: false, error: { code: 'internal', message: '원격 문에서 처리하지 못했어.', i18n: wire('wireDoor.refuse.doorFailed') } });
}

async function readBody(request: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > max) throw refuseWire(413, 'too-large', wire('wireDoor.refuse.requestTooLarge'), '요청이 너무 커.', { max });
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); }
  catch { throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.bodyUnreadable'), '요청 본문을 읽지 못했어.'); }
}

// ---------------------------------------------------------------------------
// Send a single host OS notification for new registrations and remote shutdown by another device. Keep no security log.
// pushStatus handles device lists and used code indicators.
// ---------------------------------------------------------------------------

function notifyHost(text: string): void {
  send({ kind: 'notify', text });
}

// ---------------------------------------------------------------------------
// Last connection (unsigned, advisory)
// ---------------------------------------------------------------------------

function seenPath() { return join(dataDir, 'remote', 'seen.json'); }

/** True while seen.json exists but cannot be read. No save is scheduled until a read succeeds. */
let seenUnread = false;

async function loadSeen(): Promise<void> {
  let text: string;
  try { text = await readFile(seenPath(), 'utf8'); }
  catch (error) { seenUnread = (error as NodeJS.ErrnoException).code !== 'ENOENT'; return; }
  seenUnread = false;
  // Entries recorded while unreadable win over the saved ones. A broken file is replaced on the next save.
  try { seen = { ...JSON.parse(text), ...seen }; } catch { /* Keep what is in memory. */ }
}

/** Last time connection history was reported to the host and the next scheduled update. */
let seenPushAt = 0;
let seenPushTimer: NodeJS.Timeout | null = null;
function pushSeen(): void {
  seenPushAt = Date.now();
  if (seenPushTimer) { clearTimeout(seenPushTimer); seenPushTimer = null; }
  pushStatus();
}

/**
 * Record connections passing version checks and their messages and requests. Notify immediately on first contact or after over a minute of inactivity.
 * Otherwise notify at least a minute after the last update, immediately if already due. Host status line four stays within one minute.
 */
function touch(deviceId: string, tunnel: Tunnel): void {
  const now = Date.now();
  const before = Date.parse(seen[deviceId]?.acceptedAt ?? '') || 0;
  const at = new Date(now).toISOString();
  seen[deviceId] = { ...seen[deviceId], lastSeenAt: at, lastTunnel: tunnel, acceptedAt: at };
  if (now - before > 60_000 || now - seenPushAt >= 60_000) pushSeen();
  else if (!seenPushTimer) seenPushTimer = setTimeout(pushSeen, seenPushAt + 60_000 - now);
  if (seenTimer) return;
  // Leave the timer unset so shutdown does not write either. A later touch saves once the read succeeds.
  if (seenUnread) { void loadSeen(); return; }
  seenTimer = setTimeout(() => {
    seenTimer = null;
    void writeFile(seenPath(), JSON.stringify(seen), { mode: 0o600 }).catch(() => undefined);
  }, 3000);
}

// ---------------------------------------------------------------------------
// Status updates
// ---------------------------------------------------------------------------

function status(): RemoteStatus {
  const view = door?.view();
  const blocked = startFailure ?? view?.blocked ?? null;
  const devices = door?.devices ?? [];
  return {
    state: blocked ? 'blocked' : view?.ready ? 'on' : 'starting',
    problem: blocked ? blocked.detail : null,
    settings,
    devices: devices.map(device => deviceView(device, seen[device.id])),
    listening: {
      tailscale: listeningText.tailscale ? wireKo(listeningText.tailscale) : null,
      cloudflare: listeningText.cloudflare ? wireKo(listeningText.cloudflare) : null,
    },
    listeningI18n: { ...listeningText },
    requests: view?.requests ?? [],
    pairing: view?.pairing ?? null,
    controlLocked: view?.controlLocked ?? controlLocked,
    blocked,
    // Host main process fills permissions and unattended status via RemoteHost.setStatus.
    screen: { viewer: screenViewer?.device.name ?? null, screenPermission: 'unknown', inputPermission: false },
    host: { openAtLogin: false, loginMethod: 'none', launchedByAgent: false, preventSleep: settings.host?.preventSleep !== false, blocking: 'none', fileVault: 'unknown', autoLogin: 'unknown' },
    lastAccess: lastAccess(devices),
    // Main supplies password file time and acknowledgement. Report only presence here and omit the verifier.
    password: { set: view?.password?.set ?? false, setAt: null, applied: true },
    webOrigins: webOriginList(),
    connected: lastConnected = connectedCount(),
    webCleanup: view?.webCleanup ?? { settled: null, pending: [] },
  };
}


/** Available web origins using the same resolveWebBindings calculation as web authentication. Empty on failure. */
function webOriginList(): string[] {
  return effectiveWebOrigins(settings, packaged);
}

// ---------------------------------------------------------------------------
// Web origin IDs, live connections and stale record cleanup
// ---------------------------------------------------------------------------

// A settings change can race the final WebSocket upgrade callback.
let webLinks: Map<string, number> | undefined;
function webLinkValid(origin: string | undefined, originId: number | undefined): boolean {
  return !webLinks || (!!origin && !!originId && webLinks.get(origin) === originId);
}

/**
 * Close web connections with invalid origins or changed IDs. Mark stale and closing to stop forwarding input and output first.
 * handleAppMessage, handleTerminalMessage and handleScreenMessage check those flags to ignore messages during close.
 */
function closeStaleWebLinks(): void {
  for (const client of appClients) {
    if (client.kind !== 'webtrusted' || webLinkValid(client.webOrigin, client.webOriginId)) continue;
    client.stale = true;
    try { client.socket.send(JSON.stringify({ t: 'bye', reason: 'origin-changed' })); } catch { /* Already disconnected */ }
    try { client.socket.close(4003, 'origin-changed'); } catch { /* Already disconnected */ }
    scheduleSocketTerminate(client.socket);
  }
  for (const client of terminalClients.values()) {
    if (!client.webOrigin || webLinkValid(client.webOrigin, client.webOriginId)) continue;
    client.stale = true;
    client.closing = true;
    try { client.socket.close(4003, 'origin-changed'); } catch { /* Already disconnected */ }
    scheduleSocketTerminate(client.socket);
  }
  if (screenViewer?.webOrigin && !webLinkValid(screenViewer.webOrigin, screenViewer.webOriginId)) closeScreenViewer(screenViewer, SCREEN_CLOSE.stale, 'origin-changed');
  noteConnections();
}

/** Latest marked, accepted connection among devices still registered. */
function lastAccess(devices: readonly DeviceRecord[]): RemoteStatus['lastAccess'] {
  let best: RemoteStatus['lastAccess'] = null;
  for (const device of devices) {
    const record = seen[device.id];
    if (device.revokedAt || !record?.acceptedAt) continue;
    if (!best || record.acceptedAt > best.at) best = { deviceId: device.id, name: device.name, kind: device.kind, at: record.acceptedAt, tunnel: record.lastTunnel ?? null };
  }
  return best;
}

let statusTimer: NodeJS.Timeout | null = null;
function pushStatus(): void {
  if (doorClosing || statusTimer) return;
  statusTimer = setTimeout(() => { statusTimer = null; send({ kind: 'status', status: status() }); }, 50);
}

/** App and terminal freshness window since last receipt, matching the phone watchdog timeout. */
const CONNECTED_FRESH_MS = 75_000;
const CONNECTED_RECOUNT_MS = 30_000;
/** Last reported connection count */
let lastConnected = 0;
let connectedTimer: NodeJS.Timeout | null = null;
/** Gateway shutdown received. Clear on next init. */
let doorClosing = false;

function stopConnectedTimer(): void {
  if (!connectedTimer) return;
  clearInterval(connectedTimer);
  connectedTimer = null;
}

/** Count distinct connected device IDs. Include only fresh app and terminal connections in the current registry epoch. */
function connectedCount(): number {
  const now = Date.now();
  const ids = new Set<string>();
  for (const client of appClients) {
    if (client.regEpoch === door.epoch && !client.stale && now - client.lastInAt <= CONNECTED_FRESH_MS) ids.add(client.device.id);
  }
  for (const client of terminalClients.values()) {
    if (client.regEpoch === door.epoch && !client.stale && !client.closing && now - client.lastInAt <= CONNECTED_FRESH_MS) ids.add(client.device.id);
  }
  for (const id of phoneEvents.connectedDeviceIds()) ids.add(id);
  for (const entry of previewTunnels) ids.add(entry.device.id);
  if (screenViewer) ids.add(screenViewer.device.id);
  return ids.size;
}

/** Report only changed connection counts. Recount every 30 s while app or terminal connections exist. */
function noteConnections(): void {
  // Skip recounting on individual closes during gateway shutdown to avoid restarting timers or sending late status.
  if (doorClosing) return;
  if (connectedCount() !== lastConnected) pushStatus();
  if (!connectedTimer && (appClients.size || terminalClients.size)) {
    connectedTimer = setInterval(() => {
      if (!appClients.size && !terminalClients.size) {
        stopConnectedTimer();
        return;
      }
      noteConnections();
    }, CONNECTED_RECOUNT_MS);
    connectedTimer.unref();
  }
}

function doorConfig() {
  const failed = listenFailed(listeningText);
  const sshPairs = sshHttpMode(settings) && sshLinkSource ? buildSshLinkPairs({
    ...sshLinkSource, externalPort: settings.cloudflare.port, tailscalePort: settings.tailscale.port,
  }) : [];
  return { settings, sshPairs, tsFailed: failed.tailscale, cfFailed: failed.cloudflare };
}

/** Internal read-only context for terminal lists and restore results. Use only with DOOR_DEVICE askMain. */
const DOOR_INTERNAL_READ_CTX: RegistryAuthContext = { registryEpoch: -1, deviceId: '00000000-0000-4000-8000-000000000000', keyHash: '', permission: 'view-only' };

function isInternalReadContext(ctx: RegistryAuthContext): boolean {
  return ctx.registryEpoch === DOOR_INTERNAL_READ_CTX.registryEpoch && ctx.deviceId === DOOR_INTERNAL_READ_CTX.deviceId && ctx.keyHash === DOOR_INTERNAL_READ_CTX.keyHash;
}

function authContextFrom(device: DeviceRecord, epoch = door.epoch): RegistryAuthContext {
  return { registryEpoch: epoch, deviceId: device.id, keyHash: device.keyHash, permission: device.permission };
}

function assertLiveWebDevice(ctx: RegistryAuthContext): void {
  const current = door.check(ctx);
  if (current.permission !== ctx.permission) throw refuseWire(401, 'not-registered', wire('wireDoor.refuse.devicePermissionChanged'), '기기 권한이 바뀌었어.');
}

/** Check reset, epoch, registration, key, revocation and permissions against the current registry. Never reread epoch after await. */
function assertRegistryContext(ctx: RegistryAuthContext, options?: { allowInternalRead?: boolean }): DeviceRecord {
  if (isInternalReadContext(ctx)) {
    if (!options?.allowInternalRead) throw refuseWire(403, 'internal', wire('wireDoor.refuse.internalReadContext'), '내부 읽기를 허용하지 않아.');
    return DOOR_DEVICE;
  }
  return door.check(ctx);
}

/** Avoid appending JSON when registry cancellation aborts a stream after headers. */
class HttpInflightAbort extends Error {
  constructor() { super('http-inflight-abort'); }
}

/** Avoid appending JSON when reset or client disconnect interrupts a chunk body. */
class UploadInflightAbort extends Error {
  constructor(readonly reason: 'client-close' | 'registry-reset' = 'client-close') { super('upload-inflight-abort'); }
}

/** The heavy thumbnail queue distinguishes stale registry context from missing data. */
const THUMB_STALE = Symbol('thumb-stale');

class ThumbWriteStale extends Error {
  constructor() { super('thumb-write-stale'); }
}

class ThumbGuardBlocked extends Error {
  constructor(readonly result: typeof THUMB_STALE | 'inflight-abort') { super('thumb-guard-blocked'); }
}

interface HttpInflightEntry {
  response: ServerResponse;
  ctx: RegistryAuthContext;
  generation: number;
  headersSent: boolean;
  cancelled: boolean;
  stream?: Readable;
  /** Hold only until createReadStream. Set to undefined on transfer to the stream. */
  handle?: FileHandle;
}

const httpInflight = new Set<HttpInflightEntry>();
/** Increment at reset start to invalidate in-flight HTTP requests. */
let httpGeneration = 0;

function httpInflightFinished(response: ServerResponse): boolean {
  return response.writableFinished || response.destroyed;
}

function httpRegistryBlockedRefusal(): Refusal {
  if (door.phase) {
    return refuseWire(503, 'registry-blocked', wire(door.phase === 3 ? 'wireDoor.refuse.registryCleanupFailed' : 'wireDoor.refuse.registryRebuilding'), door.phase === 3
      ? '등록부를 새로 만든 뒤 연결 정리가 끝나지 않았어. 연결한 컴퓨터 화면에서 등록부 새로 만들기를 다시 눌러 줘.'
      : '등록부를 새로 만드는 중이야. 잠시 뒤 다시 해 줘.');
  }
  return refuseWire(503, 'registry-blocked', wire('wireDoor.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
}

/** Normalize stale HTTP contexts to registry-blocked or not-registered. Preserve confirmed device-revoked errors and leave shared assertRegistryContext unchanged. */
function normalizeHttpRegistryRefusal(error: unknown, ctx: RegistryAuthContext): Refusal {
  if (error instanceof Refusal) {
    if (error.status === 500 || error.code === 'registry-blocked' || error.code === 'not-registered') return error;
    if (error.code === 'device-revoked') {
      if (!door.phase && ctx.registryEpoch === door.epoch) {
        const device = door.devices.find(item => item.id === ctx.deviceId);
        if (device?.revokedAt && sameHash(device.keyHash, ctx.keyHash)) return error;
      }
      return refuseWire(401, 'not-registered', wire('wireDoor.refuse.deviceUnknown'), '연결한 컴퓨터가 모르는 기기야. 다시 등록해 줘.');
    }
    if (error.code === 'no-key') return refuseWire(401, 'not-registered', wire('wireDoor.refuse.deviceUnknown'), '연결한 컴퓨터가 모르는 기기야. 다시 등록해 줘.');
    if (door.phase || ctx.registryEpoch !== door.epoch) return httpRegistryBlockedRefusal();
    return error;
  }
  if (door.phase || registryContextStale(ctx)) return httpRegistryBlockedRefusal();
  return refuseWire(500, 'internal', wire('wireDoor.refuse.doorFailed'), '원격 문에서 처리하지 못했어.');
}

function refusalForHttpInflightAbort(ctx: RegistryAuthContext): Refusal {
  try { assertRegistryContext(ctx); }
  catch (error) { return normalizeHttpRegistryRefusal(error, ctx); }
  return httpRegistryBlockedRefusal();
}

function beginHttpInflight(response: ServerResponse, ctx: RegistryAuthContext): HttpInflightEntry {
  const entry: HttpInflightEntry = { response, ctx, generation: httpGeneration, headersSent: false, cancelled: false };
  httpInflight.add(entry);
  const release = () => { httpInflight.delete(entry); };
  response.once('finish', release);
  response.once('close', () => {
    if (!entry.cancelled) {
      entry.cancelled = true;
      entry.stream?.destroy();
      void entry.handle?.close().catch(() => undefined);
      entry.handle = undefined;
    }
    release();
  });
  return entry;
}

function abortHttpInflightEntry(entry: HttpInflightEntry): void {
  if (entry.cancelled) return;
  entry.cancelled = true;
  const headersSent = entry.response.headersSent || entry.headersSent;
  if (!headersSent) {
    if (!httpInflightFinished(entry.response)) failure(entry.response, undefined, refusalForHttpInflightAbort(entry.ctx));
  } else if (!httpInflightFinished(entry.response)) {
    entry.stream?.destroy();
    entry.response.destroy();
  } else {
    entry.stream?.destroy();
  }
  void entry.handle?.close().catch(() => undefined);
  entry.handle = undefined;
  httpInflight.delete(entry);
}

function invalidateHttpInflightOnReset(): void {
  httpGeneration++;
  for (const entry of [...httpInflight]) abortHttpInflightEntry(entry);
}

function abortStaleHttpInflight(): void {
  for (const entry of [...httpInflight]) {
    if (entry.ctx.registryEpoch === door.epoch && entry.generation === httpGeneration) continue;
    abortHttpInflightEntry(entry);
  }
}

function registryContextStale(ctx: RegistryAuthContext): boolean {
  try { assertRegistryContext(ctx); return false; }
  catch { return true; }
}

/** Check staleness and client closure on thumbnail disk reads and heavy operations. */
type ThumbAccessGuard = () => false | typeof THUMB_STALE | 'inflight-abort';

/** allowLateCache permits late cache writes when writableFinished after a 204 timeout. */
function thumbInflightAborted(inflight: HttpInflightEntry, allowLateCache: boolean): boolean {
  if (inflight.generation !== httpGeneration) return true;
  if (allowLateCache && inflight.response.writableFinished) return false;
  if (inflight.cancelled) return true;
  const res = inflight.response;
  return res.destroyed && !res.writableFinished;
}

function makeThumbAccessGuard(ctx: RegistryAuthContext, inflight: HttpInflightEntry, allowLateCache: boolean): ThumbAccessGuard {
  return () => {
    if (registryContextStale(ctx)) return THUMB_STALE;
    if (thumbInflightAborted(inflight, allowLateCache)) return 'inflight-abort';
    return false;
  };
}

function ensureHttpInflightActive(inflight: HttpInflightEntry): void {
  if (inflight.cancelled || inflight.generation !== httpGeneration || httpInflightFinished(inflight.response)) throw new HttpInflightAbort();
}

/** Staleness takes precedence over 404 and existing errors even on rejection. */
function prioritizeHttpRegistryError(ctx: RegistryAuthContext, inflight: HttpInflightEntry, error: unknown): void {
  if (error instanceof HttpInflightAbort) throw error;
  if (!door.phase && !registryContextStale(ctx)) return;
  try { guardRegistryHttp(ctx, inflight); }
  catch (guardError) {
    if (guardError instanceof HttpInflightAbort) throw guardError;
    throw normalizeHttpRegistryRefusal(guardError, ctx);
  }
}

/** Recheck registry context after awaits and before writeHead for HTTP files, downloads, canvases and thumbnails. */
function guardRegistryHttp(ctx: RegistryAuthContext, inflight: HttpInflightEntry): void {
  ensureHttpInflightActive(inflight);
  try {
    assertRegistryContext(ctx);
  } catch (error) {
    const httpError = normalizeHttpRegistryRefusal(error, ctx);
    if (inflight.response.headersSent || inflight.headersSent) {
      abortHttpInflightEntry(inflight);
      throw new HttpInflightAbort();
    }
    throw httpError;
  }
}

function hostCleanupKey(cleanupId: string, epoch: number): string { return `${cleanupId}:${epoch}`; }

type HostCleanupBarrier = { cleanupId: string; epoch: number; resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type HostCleanupInstance = { barrier: HostCleanupBarrier | null; completed: Set<string> };
const hostCleanupByInstance = new Map<string, HostCleanupInstance>();

function hostCleanupState(instanceId: string): HostCleanupInstance {
  let state = hostCleanupByInstance.get(instanceId);
  if (!state) {
    state = { barrier: null, completed: new Set() };
    hostCleanupByInstance.set(instanceId, state);
  }
  return state;
}

function finishHostCleanupWait(cleanupId: string, epoch: number, ok: boolean, instanceId: string): void {
  const key = hostCleanupKey(cleanupId, epoch);
  const state = hostCleanupByInstance.get(instanceId);
  if (!state) return;
  if (ok) state.completed.add(key);
  const wait = state.barrier;
  if (!wait || wait.cleanupId !== cleanupId || wait.epoch !== epoch) return;
  clearTimeout(wait.timer);
  state.barrier = null;
  if (ok) wait.resolve();
  else wait.reject(new Error(`registry-epoch-cleanup-failed:${cleanupId}`));
}

function waitHostCleanupAck(cleanupId: string, epoch: number, instanceId: string): Promise<void> {
  const state = hostCleanupState(instanceId);
  if (state.completed.has(hostCleanupKey(cleanupId, epoch))) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (state.barrier) state.barrier.reject(new Error('host-cleanup-superseded'));
    const timer = setTimeout(() => finishHostCleanupWait(cleanupId, epoch, false, instanceId), HOST_CLEANUP_MS);
    timer.unref();
    state.barrier = { cleanupId, epoch, resolve, reject, timer };
  });
}

type ResetBarrierWait = { barrierId: string; resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
let resetBarrierWait: ResetBarrierWait | null = null;

function finishResetBarrierWait(barrierId: string, instanceId: string): void {
  const wait = resetBarrierWait;
  if (!wait || wait.barrierId !== barrierId || instanceId !== doorInstanceId) return;
  clearTimeout(wait.timer);
  resetBarrierWait = null;
  wait.resolve();
}

/** Establish the host remoteBeforePost barrier immediately after reset starts. */
async function establishHostResetBarrier(barrierId: string, staleEpoch: number): Promise<void> {
  const capturedInstance = doorInstanceId;
  return new Promise((resolve, reject) => {
    if (resetBarrierWait) resetBarrierWait.reject(new Error('reset-barrier-superseded'));
    const timer = setTimeout(() => {
      if (resetBarrierWait?.barrierId === barrierId) resetBarrierWait = null;
      reject(new Error('registry-reset-barrier-timeout'));
    }, HOST_CLEANUP_MS);
    timer.unref();
    resetBarrierWait = { barrierId, resolve, reject, timer };
    send({ kind: 'registry-reset-barrier', barrierId, staleEpoch, doorInstanceId: capturedInstance });
  });
}

/** Collect registry and HTTP-only device records just before replaceBroken. Reuse the list on retries. */
function captureRegistryDeviceSnapshot(): RegistryEpochDeviceSnapshot[] {
  const ids = new Set<string>();
  for (const device of door.devices) if (!device.revokedAt) ids.add(device.id);
  for (const deviceId of Object.keys(seen)) ids.add(deviceId);
  return [...ids].map(deviceId => ({ deviceId }));
}

function sendDeviceGone(deviceId: string, epoch: number, instanceId = doorInstanceId): void {
  phoneApprovalsV2.delete(deviceId);
  send({ kind: 'device-gone', deviceId, registryEpoch: epoch, doorInstanceId: instanceId });
}

interface GoneTimerEntry { epoch: number; token: number; doorInstanceId: string; timer: NodeJS.Timeout }
interface PendingAppItem {
  client?: AppClient;
  tracked: boolean;
  preserveResult: boolean;
  deviceId: string;
  id: string;
  ctx: RegistryAuthContext;
  doorInstanceId: string;
  requestInstanceId: string;
  execution: PendingExecution;
  delivery: PendingDelivery;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout | null;
  /** Destination for partial dictation results (app-partial). */
  onPartial?: (text: string) => void;
}
interface AppClient { socket: WebSocket; device: DeviceRecord; authCtx: RegistryAuthContext; tunnel: Tunnel; regEpoch: number; stale?: boolean; kind: 'app' | 'webtrusted'; webOrigin?: string; webOriginId?: number;
  /** Last received message time. Count only connections within CONNECTED_FRESH_MS. */
  lastInAt: number;
  /** Without advertised elicitation support, omit tool question approvals. */
  elicitation?: boolean;
  /** Without async-questions, omit structured questions and append their text to the reply. */
  asyncQuestions?: boolean;
  /** Without approval-mode, mark send requests with noApprovalMode. */
  approvalMode?: boolean;
  /** Without session-project, block mutations and prompt a client update. */
  sessionProject?: boolean;
  /** Without delegation-accounts, reject set-role-policy before saving and prompt an update because older presets may omit default delegation accounts. */
  delegationAccounts?: boolean;
  roleTargets?: boolean;
  /** Without chat-folder, treat session creation without a location as place 'here' to retain the folder. */
  chatFolder?: boolean;
  /** Without engine-update, omit engine update and wait progress. */
  engineUpdate?: boolean;
  /** Without memory-expiry, omit expired shared memories because older views display them as active. */
  memoryExpiry?: boolean;
  /** Temporary views require remote-temp, full access and a non-phone device. */
  remoteTemp?: boolean;
  /** Without app-actions, omit app-action approvals and reject replies to them. */
  appActions?: boolean;
  /** Without app-actions-v2, omit plan and chain.continue approvals and reject their replies. */
  appActionsV2?: boolean;
  /** Send AI UI commands (lair:app-command) only to connections advertising app-commands. */
  appCommands?: boolean;
  /** Require app-commands-v2 for UI commands carrying since 2 arguments. */
  appCommandsV2?: boolean;
  /** Require app-commands-v3 for commands carrying since 3 arguments. */
  appCommandsV3?: boolean;
  /** Require app-commands-v4 for since 4 pane set arguments. */
  appCommandsV4?: boolean;
  /** Require app-commands-v5 for commands carrying since 5 arguments. */
  appCommandsV5?: boolean;
  /** Require app-commands-v6 for since 6 set key selection and targeted pane opening. */
  appCommandsV6?: boolean;
  /** Require app-commands-v7 for since 7 terminal target sessions and individual folder collapse queries. */
  appCommandsV7?: boolean;
  /** Require app-commands-v8 for since 8 window background video arguments. */
  appCommandsV8?: boolean;
  appCommandsV9?: boolean;
  /** Without reply-parts, send even large responses whole. */
  replyParts?: boolean;
  /** Gateway-assigned connection ID passed via app-request as Origin.connectionId to target UI commands to this connection. Never supplied by devices. */
  connectionId: string;
  /** Track omitted approval IDs (all without v1, plan and chain only without v2). Reject respond-approval targeting them. */
  hiddenAppApprovals?: Set<string>;
  }

/** Check the live credential because connection-time copies miss rekeys and downgrades. */
function tempVisibleClient(client: AppClient | undefined): boolean {
  if (!client?.remoteTemp) return false;
  try {
    const device = door.check(client.authCtx);
    return device.permission === 'full' && device.kind !== 'phone';
  } catch { return false; }
}

/** For HTTP downloads, upload commits and thumbnails without a connection object, require an open app connection advertising remote-temp and current registry eligibility. Ignore device claims. */
function tempVisibleDevice(deviceId: string): boolean {
  for (const client of appClients) {
    if (client.authCtx.deviceId === deviceId && !client.stale && tempVisibleClient(client)) return true;
  }
  return false;
}

/** HTTP channels requiring temporary access checks even without an app-request connection object. handleTheme calls remote:theme-read for web image checks. */
const TEMP_HTTP_CHANNELS = new Set(['internal:file-source', 'internal:commit-upload', 'lair:file-thumbnail', 'remote:theme-read']);

/** Check advertised elicitation support in headers or web query parameters. */
function announcesElicitation(request: { headers: Record<string, string | string[] | undefined>; url?: string }, feature = GUEST_FEATURE_ELICITATION): boolean {
  const header = request.headers[GUEST_FEATURES_HEADER];
  const text = Array.isArray(header) ? header.join(',') : header ?? '';
  let query = '';
  try { query = new URL(request.url ?? '', 'http://localhost').searchParams.get(GUEST_FEATURES_QUERY) ?? ''; } catch { /* No query */ }
  return [...text.split(','), ...query.split(',')].some(item => item.trim() === feature);
}

/**
 * For clients without engine-update, omit engine install when its action is update or its stage is waiting.
 * Unknown stages throw on older clients. Leave new fields such as source, latest and update because older clients ignore them.
 */
function withoutEngineUpdate(client: AppClient, text: string): string {
  if (client.engineUpdate || !text.includes('"install"')) return text;
  let changed = false;
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'engines' && item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const engines: Record<string, unknown> = {};
        for (const [name, info] of Object.entries(item)) {
          const install = info !== null && typeof info === 'object' ? (info as { install?: unknown }).install : undefined;
          const hide = install !== null && typeof install === 'object'
            && ((install as { action?: unknown }).action === 'update' || (install as { phase?: unknown }).phase === 'waiting');
          if (hide) {
            const { install: _install, ...rest } = info as Record<string, unknown>;
            engines[name] = walk(rest);
            changed = true;
          } else engines[name] = walk(info);
        }
        out[key] = engines;
      } else out[key] = walk(item);
    }
    return out;
  };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return text; }
  const result = walk(parsed);
  return changed ? JSON.stringify(result) : text;
}

/** Adapt outbound text to advertised connection features. */
function forClient(client: AppClient, text: string): string {
  return withoutAppAction(client, withoutAsyncQuestions(client, withoutEngineUpdate(client, withoutElicitation(client, text))));
}

/**
 * Remove app-action approvals for clients without app-actions and record omitted IDs on the connection
 * to reject matching respond-approval requests. Unknown card kinds disrupt older reply flows.
 */
function withoutAppAction(client: AppClient, text: string): string {
  // v2 clients see every app action. Otherwise reparse only marked messages, checking for plan or chain terms for v1-only clients.
  // Parse and serialize once per message instead of separately per approval.
  if (client.appActionsV2 || !text.includes('"app-action"')) return text;
  const single = client.appActions === true;
  if (single && !text.includes('"plan"') && !text.includes('"chain.continue"')) return text;
  let changed = false;
  // App action IDs appear only in approvals arrays and the singular approval field of attention items.
  // No other field exposes these IDs to the client, so IDs evicted at the 512 limit cannot be reused.
  // If another field exposes an ID, remove that field and record the ID as below.
  // Preserve single actions for v1-only connections while removing plan and chain.continue.
  const isAppAction = (entry: unknown): boolean => {
    if (entry === null || typeof entry !== 'object' || (entry as { kind?: unknown }).kind !== 'app-action') return false;
    if (!single) return true;
    const action = (entry as { appAction?: { action?: unknown } | null }).appAction?.action;
    return action === 'plan' || action === 'chain.continue';
  };
  const hide =(entry: unknown): void => {
    changed = true;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== 'string') return;
    const hidden = client.hiddenAppApprovals ??= new Set<string>();
    hidden.add(id);
    if (hidden.size > 512) hidden.delete(hidden.values().next().value as string);
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'approvals' && Array.isArray(item)) {
        const kept = item.filter(entry => {
          const hidden = isAppAction(entry);
          if (hidden) hide(entry);
          return !hidden;
        });
        out[key] = kept.map(walk);
      } else if (key === 'approval' && isAppAction(item)) {
        // Preserve the attention item and remove only its approval field.
        hide(item);
      } else out[key] = walk(item);
    }
    return out;
  };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return text; }
  const result = walk(parsed);
  return changed ? JSON.stringify(result) : text;
}

/**
 * For clients without async-questions, remove asyncQuestions and append question text or a fallback built from titles and options to the turn reply.
 * Reparse only marked messages to keep questions visible.
 */
function withoutAsyncQuestions(client: AppClient, text: string): string {
  if (client.asyncQuestions || !text.includes('"asyncQuestions"')) return text;
  let changed = false;
  const questionText = (entry: unknown): string => {
    const item = entry !== null && typeof entry === 'object' ? entry as { text?: unknown; questions?: unknown } : {};
    if (typeof item.text === 'string' && item.text.trim()) return item.text;
    if (!Array.isArray(item.questions)) return '';
    return item.questions.map(question => {
      const q = question !== null && typeof question === 'object' ? question as { title?: unknown; options?: unknown } : {};
      const title = typeof q.title === 'string' ? q.title : '';
      const options = Array.isArray(q.options) ? q.options.filter((option): option is string => typeof option === 'string') : [];
      return [title, ...options.map(option => `- ${option}`)].filter(Boolean).join('\n');
    }).filter(Boolean).join('\n\n');
  };
  // Mutate freshly parsed values in place without cloning. Skip primitive leaves such as strings and numbers.
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    const source = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(source)) if (key !== 'asyncQuestions' && item !== null && typeof item === 'object') walk(item);
    if (!Array.isArray(source.asyncQuestions)) return;
    changed = true;
    const extra = source.asyncQuestions.map(questionText).filter(Boolean).join('\n\n');
    delete source.asyncQuestions;
    if (extra) {
      const reply = typeof source.reply === 'string' ? source.reply : '';
      source.reply = reply ? `${reply}\n\n${extra}` : extra;
    }
  };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return text; }
  walk(parsed);
  return changed ? JSON.stringify(parsed) : text;
}

/**
 * Omit tool question approvals for clients without elicitation.
 * Reparse only marked messages to leave ordinary text untouched.
 */
function withoutElicitation(client: AppClient, text: string): string {
  if (client.elicitation || !text.includes('"elicitation"')) return text;
  let changed = false;
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'approvals' && Array.isArray(item)) {
        const kept = item.filter(entry => {
          const hide = entry !== null && typeof entry === 'object' && (entry as { kind?: unknown }).kind === 'elicitation';
          if (hide) changed = true;
          return !hide;
        });
        out[key] = kept.map(walk);
      } else out[key] = walk(item);
    }
    return out;
  };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return text; }
  const result = walk(parsed);
  return changed ? JSON.stringify(result) : text;
}
const DEVICE_GONE_MS = 120_000;
const goneTimers = new Map<string, GoneTimerEntry>();
const appClients = new Set<AppClient>();
/** Index authenticated web app connections by ID to avoid scanning all connections per Chrome frame. Remove entries on close. */
const webClientsById = new Map<string, AppClient>();
const pendingApp = new Map<string, PendingAppItem>();

function clearPendingAppTimer(pending: PendingAppItem): void {
  if (pending.timer) { clearTimeout(pending.timer); pending.timer = null; }
}

function cancelGoneTimer(deviceId: string): void {
  const pending = goneTimers.get(deviceId);
  if (pending) { clearTimeout(pending.timer); goneTimers.delete(deviceId); }
}

function cancelAllGoneTimersExceptEpoch(epoch: number): void {
  for (const [deviceId, entry] of goneTimers) {
    if (entry.epoch !== epoch) { clearTimeout(entry.timer); goneTimers.delete(deviceId); }
  }
}

let goneTokenSeq = 0;

function scheduleDeviceGone(deviceId: string, epoch: number): void {
  if (epoch !== door.epoch) return;
  cancelGoneTimer(deviceId);
  const token = ++goneTokenSeq;
  const capturedInstance = doorInstanceId;
  const timer = setTimeout(() => {
    const current = goneTimers.get(deviceId);
    if (!current || current.token !== token || current.epoch !== epoch) return;
    goneTimers.delete(deviceId);
    if ([...appClients].some(item => item.device.id === deviceId)) return;
    sendDeviceGone(deviceId, epoch, capturedInstance);
  }, DEVICE_GONE_MS);
  timer.unref();
  goneTimers.set(deviceId, { epoch, token, doorInstanceId: capturedInstance, timer });
}

function rejectQueuedPendingApp(): void {
  for (const [id, item] of pendingApp) {
    if (item.execution !== 'queued') continue;
    if (item.timer) clearTimeout(item.timer);
    pendingApp.delete(id);
    item.reject(refuseWire(503, 'registry-blocked', wire('wireDoor.refuse.registryRebuilding'), '등록부를 새로 만드는 중이야. 잠시 뒤 다시 해 줘.'));
  }
}

function markPendingAppDeliveryStale(client?: AppClient): void {
  if (!client) return;
  for (const item of pendingApp.values()) {
    if (item.client !== client) continue;
    item.client = undefined;
    item.delivery = 'stale';
  }
}

function scheduleSocketTerminate(socket: WebSocket): void {
  const timer = setTimeout(() => {
    if (socket.readyState !== WebSocket.CLOSED) {
      try { socket.terminate(); } catch { /* Already disconnected */ }
    }
  }, SOCKET_TERMINATE_MS);
  timer.unref();
  socket.once('close', () => clearTimeout(timer));
}

function finishScreenCleanupWait(session: number): void {
  if (door.phase) screenCleanupCompleted.add(session);
  const wait = screenCleanupWait;
  if (!wait || wait.session !== session) return;
  clearTimeout(wait.timer);
  screenCleanupWait = null;
  wait.resolve();
}

function failScreenCleanupWait(session: number, error: Error): void {
  const wait = screenCleanupWait;
  if (!wait || wait.session !== session) return;
  clearTimeout(wait.timer);
  screenCleanupWait = null;
  wait.reject(error);
}

function waitScreenHostCleanup(session: number, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (screenCleanupWait) screenCleanupWait.reject(new Error('screen-cleanup-superseded'));
    const timer = setTimeout(() => failScreenCleanupWait(session, new Error(`screen-close-timeout:${session}`)), timeoutMs);
    timer.unref();
    screenCleanupWait = { session, resolve, reject, timer };
  });
}

function invalidateStaleRegistryConnections(): RegistryCleanupTask[] {
  const tasks: RegistryCleanupTask[] = [];
  for (const client of appClients) {
    if (client.regEpoch === door.epoch) continue;
    client.stale = true;
    tasks.push({ kind: 'app', client });
  }
  for (const [v, client] of terminalClients) {
    if (client.regEpoch === door.epoch) continue;
    client.stale = true;
    const capturedV = v;
    const capturedClient = client;
    const capturedDeviceId = client.device.id;
    let goneSent = false;
    tasks.push({
      kind: 'terminal',
      deviceId: capturedDeviceId,
      run: async () => {
        if (capturedClient.regEpoch === door.epoch || !capturedClient.stale) return;
        terminalClients.delete(capturedV);
        noteConnections();
        terminalPort?.postMessage({ t: 'gone', v: capturedV });
        try { capturedClient.socket.close(4001, 'registry-reset'); } catch { /* Already disconnected */ }
        scheduleSocketTerminate(capturedClient.socket);
        if (goneSent) return;
        goneSent = true;
        cancelGoneTimer(capturedDeviceId);
        sendDeviceGone(capturedDeviceId, capturedClient.regEpoch, doorInstanceId);
      },
    });
  }
  const viewer = screenViewer;
  if (viewer && viewer.regEpoch !== door.epoch) tasks.push({ kind: 'screen', session: viewer.session, deviceId: viewer.device.id, epoch: viewer.regEpoch });
  tasks.push(...phoneEvents.collectRegistryResetTasks(scheduleSocketTerminate));
  const staleEpoch = door.epoch > 0 ? door.epoch - 1 : 0;
  const devices = cleanupDevices;
  tasks.push({ kind: 'host-cache', cleanupId: randomUUID(), epoch: staleEpoch, devices });
  cancelAllGoneTimersExceptEpoch(door.epoch);
  rejectQueuedPendingApp();
  abortStaleHttpInflight();
  abortStaleUploadInflight();
  return tasks;
}

async function runRegistryCleanupTask(task: RegistryCleanupTask): Promise<void> {
  switch (task.kind) {
    case 'app': {
      const client = task.client;
      if (!client.stale || client.regEpoch === door.epoch) return;
      appClients.delete(client);
      noteConnections();
      for (const item of pendingApp.values()) if (item.client === client) { item.client = undefined; item.delivery = 'stale'; }
      try { client.socket.close(4001, 'registry-reset'); } catch { /* Already disconnected */ }
      scheduleSocketTerminate(client.socket);
      cancelGoneTimer(client.device.id);
      sendDeviceGone(client.device.id, client.regEpoch, doorInstanceId);
      return;
    }
    case 'terminal':
      await task.run();
      return;
    case 'screen': {
      if (screenCleanupCompleted.has(task.session)) return;
      const viewer = screenViewer;
      if (viewer && viewer.session === task.session && viewer.regEpoch !== door.epoch) {
        const wait = waitScreenHostCleanup(viewer.session);
        closeScreenViewer(viewer, SCREEN_CLOSE.revoked, 'registry-reset');
        await wait;
      } else {
        send({ kind: 'screen-close', session: task.session });
        await waitScreenHostCleanup(task.session);
      }
      cancelGoneTimer(task.deviceId);
      sendDeviceGone(task.deviceId, task.epoch, doorInstanceId);
      return;
    }
    case 'phone':
      await task.run();
      return;
    case 'host-cache': {
      const capturedInstance = doorInstanceId;
      const state = hostCleanupState(capturedInstance);
      if (state.completed.has(hostCleanupKey(task.cleanupId, task.epoch))) return;
      const wait = waitHostCleanupAck(task.cleanupId, task.epoch, capturedInstance);
      send({ kind: 'registry-epoch-cleanup', cleanupId: task.cleanupId, epoch: task.epoch, doorInstanceId: capturedInstance, devices: task.devices });
      await wait;
      if (doorInstanceId !== capturedInstance) throw new Error('registry-epoch-cleanup-superseded');
      return;
    }
  }
}

async function cleanupRegistryEpochConnections(ids: string[] | null): Promise<string[]> {
  if (ids === null) {
    cleanupTasks.clear();
    for (const task of invalidateStaleRegistryConnections()) cleanupTasks.set(randomUUID(), task);
    ids = [...cleanupTasks.keys()];
  }
  const results = await Promise.allSettled(ids.map(async id => {
    await runRegistryCleanupTask(cleanupTasks.get(id)!);
    cleanupTasks.delete(id);
  }));
  return ids.filter((_, i) => results[i].status === 'rejected');
}

async function authenticate(tunnel: Tunnel, request: IncomingMessage, contract = false, record = true) {
  const grant = await door.auth(contract ? 2 : 1, tunnel, request);
  if (record && grant.touch) touch(grant.device.id, tunnel);
  return grant;
}

function uuid(value: unknown, what = '요청 번호', subject: 'request' | 'session' | 'project' = 'request'): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw refuseWire(400, 'invalid-args', wire(subject === 'request' ? 'wireDoor.refuse.requestIdInvalid' : subject === 'session' ? 'wireDoor.refuse.sessionIdInvalid' : 'wireDoor.refuse.projectIdInvalid'), `${what}가 올바르지 않아.`);
  return value.toLowerCase();
}

function canChange(device: DeviceRecord): void {
  if (device.permission !== 'full') throw refuseWire(403, 'view-only', wire('wireDoor.refuse.viewOnly'), '이 기기는 보기만 할 수 있어.');
}

// ---------------------------------------------------------------------------
// Handshake and registration
// ---------------------------------------------------------------------------

interface ClientInfo {
  deviceName: string;
  kind: 'phone' | 'desktop';
  os: { name: string; version: string };
  app: { version: string; build: string };
  accepts: { min: number; max: number };
  remote: { version: number; min: number } | null;
  /** Keep only known string features in phone handshakes. Treat non-arrays as empty. */
  features: string[];
}

/**
 * helloFor adds these flags to PHONE_FEATURES via runtimeFeatures() for all device types including phones.
 * Phones treat only names in their schema FEATURES as contractual.
 */
const HOST_ONLY_FEATURES = [GUEST_FEATURE_START_PICK, GUEST_FEATURE_THEME_PACKAGE, 'transfer', 'transfer-sessions', 'transfer-folder', 'transfer-pane-sets', 'settings-compare', 'transfer-skills', 'transfer-skill-candidates', 'transfer-mcp', 'transfer-themes', 'project-edit', 'project-trash', 'preview-tunnel', GUEST_FEATURE_GITHUB_PR, GUEST_FEATURE_GITHUB_PR_CREATE, GUEST_FEATURE_GITHUB_ISSUES, GUEST_FEATURE_GIT_SETTINGS, GUEST_FEATURE_GIT_SETTINGS_ACTIONS, GUEST_FEATURE_CHAT_FOLDER, GUEST_FEATURE_ENGINE_UPDATE, GUEST_FEATURE_REMOTE_TOOLS, GUEST_FEATURE_REMOTE_ACCOUNTS, GUEST_FEATURE_REMOTE_TEMP, GUEST_FEATURE_REMOTE_UPDATE, GUEST_FEATURE_REMOTE_BROWSER, GUEST_FEATURE_REMOTE_BROWSER_PAGE, GUEST_FEATURE_REMOTE_BROWSER_COPY, GUEST_FEATURE_REMOTE_BROWSER_LIBRARY, GUEST_FEATURE_REMOTE_BROWSER_LOGIN_OFFERS, GUEST_FEATURE_REMOTE_BROWSER_CHROME, GUEST_FEATURE_SOURCE_UPLOAD,GUEST_FEATURE_BROWSER_RECORD_EXPORT, GUEST_FEATURE_REMOTE_NOTIFY, GUEST_FEATURE_BROWSE_HIDDEN, GUEST_FEATURE_REMOTE_EDITOR, GUEST_FEATURE_BROWSER_OPEN, GUEST_FEATURE_REPLY_PATH_CHECK, GUEST_FEATURE_VERSION_COPY, GUEST_FEATURE_MCP_SKILLS_MINIMAL, GUEST_FEATURE_SKILLS_GLOBAL, GUEST_FEATURE_MIGRATE_SCAN, GUEST_FEATURE_OTHER_FOLDER, GUEST_FEATURE_COMMAND_ALLOWS, GUEST_FEATURE_SESSION_APPROVAL, GUEST_FEATURE_DUPLICATE_CHAT, GUEST_FEATURE_OUTPUT_FOLDER, GUEST_FEATURE_SAVE_LOCATIONS, GUEST_FEATURE_HOST_ADMIN,
  // AI app actions (app-action approvals and set-app-actions).
  GUEST_FEATURE_APP_ACTIONS, GUEST_FEATURE_APP_ACTIONS_V2,
  // Resume AI control after handoff.
  GUEST_FEATURE_HANDOFF_AGENT,
  // Shared memory expiresAt support. Older hosts lack this flag.
  GUEST_FEATURE_MEMORY_EXPIRY,
  // The 200k auto-compaction threshold and scoped overrides. Older hosts lack this flag.
  GUEST_FEATURE_AUTO_COMPACT_LAYERS,
  // Desktop client Chrome tabs. Append new flags because clients read only the first 200.
  GUEST_FEATURE_REMOTE_BROWSER_CHROME_DESKTOP,
  // Free entry of auto-compaction thresholds.
  GUEST_FEATURE_AUTO_COMPACT_FREE,
  // Memory name, target engines and on/off state.
  GUEST_FEATURE_MEMORY_OPTIONS,
  // Any concurrent sub-chat number or no limit.
  GUEST_FEATURE_SUB_SESSION_FREE];

function defaultRuntimeFeatures(): string[] {
  // Desktop and phone lists both include command-allows and session-approval. Advertise each only once.
  const all = [...new Set([...PHONE_FEATURES, ...HOST_ONLY_FEATURES])];
  if (process.versions.electron) return all;
  const hidden = new Set<string>(RUNTIME_SERVER_UNSUPPORTED_FEATURES);
  return all.filter(item => !hidden.has(item));
}

function runtimeFeatures(): string[] {
  if (runtimeFeatureList) return [...runtimeFeatureList];
  return defaultRuntimeFeatures();
}

/** Clear only when startRemoteRuntime changes runtimeFeatureList. */
let runtimeFeatureSetCache: Set<string> | null = null;

function runtimeFeatureSet(): Set<string> {
  runtimeFeatureSetCache ??= new Set(runtimeFeatures());
  return runtimeFeatureSetCache;
}

/**
 * Phone display access has a separate contract, so testing PHONE_FEATURES for the absent 'screen' flag would always reject browser viewers.
 * Allow capture on Electron hosts and exclude headless Node servers.
 */
function webScreenSupported(): boolean {
  return Boolean(process.versions.electron);
}

function guardRuntimeFeature(channel: string): void {
  if (runtimeChannelBlocked(channel, runtimeFeatureSet())) throw refuseWire(403, 'unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
}

function helloFor(device: DeviceRecord, info: ClientInfo | null, web = false) {
  const screenRefusal = device.kind === 'phone' ? phoneScreenRefusal(device, Boolean(settings.screen?.enabled), webScreenSupported()) : null;
  return {
    contract: Math.min(CONTRACT_ACCEPTS.max, info?.accepts.max ?? CONTRACT_ACCEPTS.max),
    pc: { id: settings.hostId, name: settings.hostName, os: hostOs, appVersion },
    // Supported phone features and limits, including desktop client limit names.
    // Advertise remote-screen per phone only with full access and the setting enabled (phone-screen.ts).
    features: device.kind === 'phone' && !screenRefusal ? [...runtimeFeatures(), 'remote-screen'] : runtimeFeatures(),
    ...(screenRefusal ? { remoteScreenBlocked: screenRefusal } : {}),
    device: { deviceId: device.id, name: device.name, permission: device.permission },
    limits: { uploadFileBytes: UPLOAD_LIMIT, uploadFilesPerSend: ATTACHMENTS_PER_REQUEST, dictationMaxBytes: DICTATION_MAX, dictationPartial: 1, dictationAppend: 1, dictationPreviewMs: 750, openTurnsMax: 30,
      watchManyMax: PANES_MAX,
      uploadMaxBytes: UPLOAD_LIMIT, uploadChunkBytes: UPLOAD_CHUNK, attachmentsPerRequest: ATTACHMENTS_PER_REQUEST },
    addresses: settings.addresses,
    push: { pcEnabled: pushEnabled(), registered: false },
    now: new Date().toISOString(),
    // Additional desktop client fields.
    remote: { version: REMOTE_VERSION, min: REMOTE_MIN_VERSION, deviceAdmin: true },
    hostPlatform: hostOs,
    hostBuild: appBuild,
    // No security warnings. Preserve the contract with an empty list.
    warnings: [],
  };
}

type RequestKind = 'register' | 'hello' | 'bootstrap' | 'web-register' | 'session' | 'logout';
type DoorReply =
  | { http: { status: number; cookies?: string[]; body: Record<string, unknown> } }
  | { app: { key: string; device: string | DeviceRecord; info: ClientInfo; epoch: number; hash: string; phone: boolean } };

interface RequestInput { request: IncomingMessage; push?: unknown }
const requestInputs = new Map<number, RequestInput>();

async function handleDoorRequest(kind: RequestKind, tunnel: Tunnel, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const input: RequestInput = { request };
  let call = 0;
  const close = () => door.event({ t: 'closed', call });
  let result: DoorReply;
  try {
    result = await door.call({ t: 'request', kind, tailscale: tunnel === 'tailscale', method: request.method, raw: request.rawHeaders.join('\n') }, '', id => {
      call = id;
      requestInputs.set(id, input);
      response.once('close', close);
    }) as DoorReply;
  } catch (error) {
    // A failed logout still removes the revoked browser cookie.
    const cookies = (error as { cookies?: string[] }).cookies;
    if (cookies?.length) response.setHeader('set-cookie', cookies);
    throw error;
  } finally {
    response.off('close', close);
    requestInputs.delete(call);
  }
  if ('http' in result) {
    const { status, cookies, body } = result.http;
    if (cookies?.length) response.setHeader('set-cookie', cookies);
    if (kind === 'session') body.features = runtimeFeatures();
    return reply(response, status, body);
  }
  const { device: record, info, epoch, hash, key, phone } = result.app;
  const device = typeof record === 'string' ? door.devices.find(item => item.id === record) : record;
  if (!device) throw refuseWire(500, 'internal', wire('wireDoor.refuse.doorFailed'), '원격 문에서 처리하지 못했어.');
  const ctx = { registryEpoch: epoch, deviceId: device.id, keyHash: hash, permission: device.permission };
  const hello = helloFor(device, info);
  if (kind === 'hello') {
    // Missing handshake features clear prior support to avoid stale values.
    if (device.kind === 'phone') phoneApprovalsV2.set(device.id, { supported: info.features.includes('approvals-v2'), recordScope: info.features.includes('record-scope'),
      elicitation: info.features.includes('elicitation-answer'), browser: info.features.includes('browser-approvals'), memoryExpiry: info.features.includes('common-memory-expiry'), registryEpoch: ctx.registryEpoch, keyHash: ctx.keyHash });
    if (device.kind === 'phone' && device.permission === 'full' && runtimeFeatureSet().has('dictation')) {
      void askMain(device, 'remote:speech', [{ kind: 'prepare', preheat: true }], ctx).catch(() => {});
    }
    const answer = await withPush({ hello }, input, ctx, phone);
    return reply(response, 200, answer.hello);
  }
  reply(response, 200, await withPush({ deviceKey: key, hello }, input, ctx, phone));
}

/** Synchronize notification addresses at registration and handshake and fill handshake notification status. */
async function withPush<T extends { hello: ReturnType<typeof helloFor> }>(result: T, body: RequestInput, ctx: RegistryAuthContext, phone = true): Promise<T> {
  if (!phone) return result;
  const deviceId = result.hello.device.deviceId;
  const push = body.push as { token?: unknown; includeTitle?: unknown; security?: unknown; prefs?: unknown; language?: unknown } | undefined;
  assertRegistryContext(ctx);
  // Clear saved prefs for legacy phones that omit them.
  // An unreadable alert file must not fail the handshake. The phone sends its settings again next time.
  if (push && typeof push === 'object') await pushes.set(deviceId, ctx.keyHash, typeof push.token === 'string' ? push.token : null, push.includeTitle === true, push.security === true, ctx, push.prefs, push.language)
    .catch((error: NodeJS.ErrnoException) => { if (!error.syscall) throw error; log(/* i18n-keep: PC log */ `알림 주소를 저장하지 못했어 · ${error.message}`); });
  assertRegistryContext(ctx);
  const prefs = await pushes.prefsOf(deviceId, ctx);
  result.hello.push = { pcEnabled: pushEnabled(), registered: await pushes.registered(deviceId, ctx), ...(prefs ? { prefs } : {}) };
  assertRegistryContext(ctx);
  return result;
}

const reverseResults = new Map<string, (ok: boolean) => void>();

async function receiveInvite(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse) {
  const { device, ctx } = await authenticate(tunnel, request, false, false);
  const invite = await readBody(request) as import('./shared').ReturnInvite;
  const current = assertRegistryContext(ctx);
  if (controlLocked || current.kind !== 'desktop' || current.permission !== 'full' || reverseResults.size >= 4
    || typeof invite?.address !== 'string' || !invite.address.startsWith('https://')
    || typeof invite.code !== 'string' || !/^[A-Z0-9]{10}$/.test(invite.code)
    || typeof invite.expectedHostId !== 'string' || !/^[a-f0-9-]{36}$/i.test(invite.expectedHostId)
    || invite.expectedHostId === settings.hostId) return reply(response, 403, { ok: false });
  const ok = await new Promise<boolean>(resolve => {
    const id = randomUUID();
    const timer = setTimeout(() => finish(false), 50000);
    function finish(success: boolean) {
      clearTimeout(timer);
      reverseResults.delete(id);
      resolve(success);
    }
    reverseResults.set(id, finish);
    send({ kind: 'reverse', id, invite: { address: invite.address, expectedHostId: invite.expectedHostId, code: invite.code } });
  });
  reply(response, 200, { ok });
}

// ---------------------------------------------------------------------------
// Device operations shared by POST /lair/call and the app channel.
// ---------------------------------------------------------------------------

/** App sockets awaiting self-revocation replies. Other failed revocation checks must leave closure to the original request after replying. */
const replyPendingClients = new WeakMap<AppClient, number>();

/** Gateway action check shared by app and /lair/call. */
export function isDoorAction(action: string): boolean { return DOOR_ACTIONS.some(name => name === action); }

async function runDoorAction(device: DeviceRecord, action: string, args: unknown, ctx: RegistryAuthContext = authContextFrom(device), deferUntilReplied?: (task: () => void) => void): Promise<unknown> {
  if (!isDoorAction(action)) throw refuseWire(404, 'unknown-action', wire('wireDoor.refuse.unknownAction'), '연결한 컴퓨터가 모르는 동작이야.');
  // These read-only projections include TS-only activity, listener and connection data.
  if (action === 'device.list') return door.devices.filter(item => !item.revokedAt).map(item => ({
    ...deviceView(item, seen[item.id]), current: item.id === device.id,
  }));
  if (action === 'remote.status') {
    const now = status();
    const on = now.state === 'on';
    return {
      state: now.state, problem: now.problem, ...(now.blocked?.detailI18n ? { problemI18n: now.blocked.detailI18n } : {}),
      listening: { tailscale: now.listeningI18n?.tailscale ?? null, cloudflare: now.listeningI18n?.cloudflare ?? null },
      devices: now.devices.filter(item => !item.revokedAt).length,
      ...(now.connected !== undefined ? { connected: now.connected } : {}),
      lastAccess: now.lastAccess ? { name: now.lastAccess.name, kind: now.lastAccess.kind, at: now.lastAccess.at, tunnel: now.lastAccess.tunnel } : null,
      screenViewer: now.screen.viewer,
      webUrls: on ? reachableWebOrigins(now.settings, listenFailed(now.listening), now.webOrigins ?? [], packaged).map(webOpenUrl) : [],
      password: { set: now.password.set },
      pushEnabled: now.settings.push.enabled,
    };
  }
  const defer = action === 'device.revoke' && !!deferUntilReplied;
  await door.call({ t: 'action', name: action, args: args && typeof args === 'object' ? args : {},
    epoch: ctx.registryEpoch, device: ctx.deviceId, hash: ctx.keyHash, defer }, '', call => {
    if (defer) deferUntilReplied!(() => door.event({ t: 'replied', call }));
  });
  return null;
}

// ---------------------------------------------------------------------------
// Receipt ledger
// ---------------------------------------------------------------------------

interface Receipt { hash: string; at: number; size: number; state: 'processing' | 'done'; result?: { ok: boolean; value?: unknown; error?: { code: string; message: string; detail?: unknown; i18n?: WireText } }; wait: Promise<void>; settle: () => void }
const receipts = new Map<string, Map<string, Receipt>>();
const startedAt = Date.now();
let droppedBefore = 0;
/** Open the persistent disk ledger once at startup. Fall back to null and memory-only tracking if opening fails. */
let receiptDisk: ReceiptStore | null = null;

function ledger(deviceId: string): Map<string, Receipt> {
  let map = receipts.get(deviceId);
  if (!map) { map = new Map(); receipts.set(deviceId, map); }
  return map;
}

function trimLedger(map: Map<string, Receipt>): void {
  const now = Date.now();
  let size = 0;
  for (const receipt of map.values()) size += receipt.size;
  for (const [id, receipt] of map) {
    if (receipt.state !== 'done') continue;
    if (now - receipt.at > 86_400_000 || map.size > 10_000 || size > 16 * 1024 * 1024) {
      map.delete(id);
      size -= receipt.size;
      if (now - receipt.at <= 86_400_000) droppedBefore = Math.max(droppedBefore, receipt.at);
    } else break;
  }
}

/** Process each mutation request ID once. Replay the first result for identical content and report conflict otherwise. */
function resultUnknownRefusal(): NonNullable<Receipt['result']> {
  return { ok: false, error: { code: 'internal', message: '이 요청은 이미 받았지만 결과를 확인할 수 없어. 다시 실행하지 않았어.', i18n: wire('wireDoor.refuse.resultUnknownNotRerun') } };
}

/** Never replay results to missing, revoked or downgraded devices. */
function resultHidden(deviceId: string): boolean {
  const device = door.devices.find(item => item.id === deviceId);
  return !device || Boolean(device.revokedAt) || device.permission !== 'full';
}

async function once(deviceId: string, requestId: string, content: string, run: () => Promise<unknown>, keepOffDisk = false): Promise<Receipt['result']> {
  const map = ledger(deviceId);
  const hash = createHash('sha256').update(content).digest('hex');
  const known = map.get(requestId);
  if (known) {
    if (known.hash !== hash) return { ok: false, error: { code: 'request-conflict', message: '같은 요청 번호에 다른 내용이 왔어.', i18n: wire('wireDoor.refuse.requestConflict') } };
    await known.wait;
    return resultHidden(deviceId) ? resultUnknownRefusal() : known.result;
  }
  // Check disk on memory misses for retries after restart. Never rerun records with uncertain execution.
  const stored = receiptDisk ? receiptDisk.get(deviceId, requestId) : null;
  // Read errors cannot establish absence. Avoid repeating a possibly completed operation.
  if (stored === 'error') return resultUnknownRefusal();
  if (stored) {
    if (stored.hash !== hash) return { ok: false, error: { code: 'request-conflict', message: '같은 요청 번호에 다른 내용이 왔어.', i18n: wire('wireDoor.refuse.requestConflict') } };
    if (stored.state === 'done' && stored.result !== undefined && stored.result !== null) {
      if (resultHidden(deviceId)) return resultUnknownRefusal();
      const result = stored.result as NonNullable<Receipt['result']>;
      const resultBytes = Buffer.byteLength(JSON.stringify(result));
      map.set(requestId, { hash, at: Date.now(), size: Buffer.byteLength(requestId) + hash.length + resultBytes, state: 'done', result, wait: Promise.resolve(), settle: () => {} });
      trimLedger(map);
      return result;
    }
    return resultUnknownRefusal();
  }
  let settle!: () => void;
  // Count only retained request ID, content verifier and result bytes. Discard the raw body.
  const baseSize = Buffer.byteLength(requestId) + hash.length;
  const receipt: Receipt = { hash, at: Date.now(), size: baseSize, state: 'processing', wait: new Promise(resolve => { settle = resolve; }), settle: () => settle() };
  map.set(requestId, receipt);
  // If recording fails, skip execution to prevent replay after restart. Use memory alone if the ledger could not open.
  if (receiptDisk && !receiptDisk.begin(deviceId, requestId, hash, receipt.at)) {
    const refusal: NonNullable<Receipt['result']> = { ok: false, error: { code: 'internal', message: '접수 기록을 남기지 못해 이 요청을 실행하지 않았어. 잠시 뒤 다시 시도해 줘.', i18n: wire('wireDoor.refuse.receiptNotRecorded') } };
    map.delete(requestId);
    receipt.result = refusal;
    receipt.state = 'done';
    receipt.settle();
    return refusal;
  }
  try {
    const value = await run();
    receipt.result = { ok: true, value };
  } catch (error) {
    receipt.result = { ok: false, error: errorShape(error) };
  } finally {
    receipt.state = 'done';
    const resultJson = JSON.stringify(receipt.result ?? null);
    const resultBytes = Buffer.byteLength(resultJson);
    receipt.size += resultBytes;
    receipt.settle();
    trimLedger(map);
    // Store only done in the DB for results over 1 MB. Memory retains results for the process lifetime.
    if (receiptDisk) {
      // Count only retained disk bytes, zero for discarded results, so large results cannot evict their own receipts.
      // Treat sensitive results (keepOffDisk) like oversized results.
      const storedResult = keepOffDisk || resultBytes > RESULT_STORE_LIMIT ? null : resultJson;
      receiptDisk.finish(deviceId, requestId, storedResult, baseSize + (storedResult === null ? 0 : resultBytes));
      receiptDisk.trim(deviceId, Date.now());
    }
  }
  return receipt.result;
}

function errorShape(error: unknown): DeviceRefusal {
  if (error instanceof Refusal) return { code: error.code, message: error.message, ...(error.detail === undefined ? {} : { detail: error.detail }), ...(error.i18n ? { i18n: error.i18n } : {}) };
  // For PhoneRefusal and gateway errors preserve contract codes and i18n while mapping OS error codes.
  const item = error as { code?: unknown; detail?: unknown; i18n?: unknown } | null;
  return deviceRefusal(item?.code, error instanceof Error ? error.message : String(error), item?.detail, item?.i18n);
}

// Prevent downgraded devices from replaying earlier results.
function receiptStatus(deviceId: string, ids: unknown, since: unknown): Array<{ id: string; state: string; result?: unknown }> {
  const map = ledger(deviceId);
  const hideDone = resultHidden(deviceId);
  const sinceAt = typeof since === 'string' ? Date.parse(since) : NaN;
  return (Array.isArray(ids) ? ids : []).slice(0, 200).flatMap(entry => {
    const id = typeof entry === 'string' ? entry : typeof (entry as { id?: unknown })?.id === 'string' ? (entry as { id: string }).id : null;
    if (!id) return [];
    const receipt = map.get(id);
    if (receipt && receipt.state === 'done' && hideDone) return [{ id, state: 'unknown' }];
    if (receipt) return [{ id, state: receipt.state === 'done' ? 'done' : 'processing', ...(receipt.state === 'done' ? { result: receipt.result } : {}) }];
    const stored = receiptDisk ? receiptDisk.get(deviceId, id) : null;
    if (stored === 'error') return [{ id, state: 'unknown' }];
    if (stored) {
      if (stored.state === 'done' && stored.result !== undefined && stored.result !== null) {
        return hideDone ? [{ id, state: 'unknown' }] : [{ id, state: 'done', result: stored.result as NonNullable<Receipt['result']> }];
      }
      return [{ id, state: 'unknown' }];
    }
    const ledgerSince = receiptDisk ? receiptDisk.since() : startedAt;
    const dropped = receiptDisk ? Math.max(droppedBefore, receiptDisk.droppedBefore()) : droppedBefore;
    const provable = Number.isFinite(sinceAt) && sinceAt >= ledgerSince && Date.now() - sinceAt < 86_400_000 && sinceAt > dropped;
    return [{ id, state: provable ? 'not-received' : 'unknown' }];
  });
}

/** Older phones echoed the host's memory-expiry flag. Accept that alias for expired memory support only on phone requests. */
const PHONE_MEMORY_EXPIRY_NAMES: readonly string[] = ['common-memory-expiry', GUEST_FEATURE_MEMORY_EXPIRY];

/**
 * Prefer the approvals-v2 feature header on phone requests and event connections, including requests before a new handshake after PC restart.
 * Otherwise use cached handshake support only when epoch and key still match.
 */
function phoneFeatureOf(deviceId: string, ctx: RegistryAuthContext, request: IncomingMessage, name: 'approvals-v2' | 'record-scope' | 'elicitation-answer' | 'browser-approvals' | 'common-memory-expiry'): boolean {
  const header = request.headers[PHONE_HEADERS.features.toLowerCase()];
  const names: readonly string[] = name === 'common-memory-expiry' ? PHONE_MEMORY_EXPIRY_NAMES : [name];
  if (typeof header === 'string') return header.split(',').some(item => names.includes(item.trim()));
  const item = phoneApprovalsV2.get(deviceId);
  if (item === undefined || item.registryEpoch !== ctx.registryEpoch || item.keyHash !== ctx.keyHash) return false;
  if (name === 'approvals-v2') return item.supported;
  if (name === 'record-scope') return item.recordScope;
  if (name === 'common-memory-expiry') return item.memoryExpiry;
  return name === 'elicitation-answer' ? item.elicitation : item.browser;
}

async function handleCall(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { device: caller, ctx: callerAuth } = await authenticate(tunnel, request, false, false);
  // Pass the contract version header (empty if missing) to phone.call for validation. Key verification alone does not count as activity.
  // Record only calls passing version checks.
  const header = request.headers['lair-contract'];
  const contractHeader = typeof header === 'string' ? header : caller.kind === 'phone' ? '' : undefined;
  // Desktop clients skip this route and version header. Record phone calls only for versions accepted by the call below.
  if (caller.kind === 'phone' && contractAccepted(contractHeader)) touch(caller.id, tunnel);
  const body = await readBody(request, CALL_MAX_BODY) as { id?: unknown; action?: unknown; args?: unknown } | null;
  const id = uuid(body?.id);
  const action = typeof body?.action === 'string' ? body.action : '';
  // A key reissued during the body read must receive the same refusal as an unknown key.
  const { device, ctx: callerCtx } = await door.auth(1, tunnel, request);
  // Route phone contract actions through schema, permission, confirmation and request ID checks before dispatch. Handle extra gateway actions below.
  if (Object.prototype.hasOwnProperty.call(PHONE_ACTIONS, action) || !isDoorAction(action)) {
    const result = await phone.call(device, id, action, body?.args, contractHeader, phoneFeatureOf(caller.id, callerAuth, request, 'approvals-v2'), phoneFeatureOf(caller.id, callerAuth, request, 'record-scope'),
      { elicitation: phoneFeatureOf(caller.id, callerAuth, request, 'elicitation-answer'), browser: phoneFeatureOf(caller.id, callerAuth, request, 'browser-approvals'),
        memoryExpiry: phoneFeatureOf(caller.id, callerAuth, request, 'common-memory-expiry') });
    // Omit result when absent as required by the phone contract. Preserve explicit null.
    if (result.ok && result.value instanceof PhoneJson) {
      const head = `{"id":${JSON.stringify(id)},"ok":true,"result":`;
      // A native byte body goes out as is, without a round trip through a UTF-16 string.
      replyJson(response, 200, typeof result.value.body === 'string' ? `${head}${result.value.body}}`
        : Buffer.concat([Buffer.from(head), result.value.body, Buffer.from('}')]));
    } else if (result.ok) reply(response, 200, { id, ok: true, result: result.value });
    else reply(response, statusFor(result.error.code), { id, ok: false, error: result.error });
    return;
  }
  if (action === 'call.status') {
    const args = (body?.args ?? {}) as { ids?: unknown; since?: unknown };
    reply(response, 200, { id, ok: true, result: receiptStatus(device.id, args.ids, args.since) });
    return;
  }
  if (!isDoorAction(action)) throw refuseWire(404, 'unknown-action', wire('wireDoor.refuse.unknownActionYet'), '연결한 컴퓨터가 아직 모르는 동작이야.');
  const readOnly = action === 'device.list' || action === 'security.list' || action === 'remote.status';
  const result: Receipt['result'] = readOnly
    ? await runDoorAction(device, action, body?.args, callerCtx).then(value => ({ ok: true, value }), error => ({ ok: false, error: errorShape(error) }))
    : await once(device.id, id, JSON.stringify([action, body?.args ?? null]), () => runDoorAction(device, action, body?.args, callerCtx));
  if (!result) throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '결과를 확인하지 못했어.');
  if (result.ok) reply(response, 200, { id, ok: true, result: result.value ?? null });
  else reply(response, statusFor(result.error!.code), { id, ok: false, error: result.error });
}

function statusFor(code: string): number {
  return ({ 'no-key': 401, 'not-registered': 401, 'device-revoked': 401, 'password-invalid': 401, 'recovery-invalid': 401, 'view-only': 403, 'owner-only': 403,
    'password-paused': 403, 'request-conflict': 409, 'version-mismatch': 426, 'too-large': 413, 'invalid-args': 400, 'confirm-required': 400,
    'throttled': 429, 'registry-blocked': 503, 'not-found': 404, 'unknown-action': 404, 'internal': 500, 'pc-only': 403, 'unsupported': 403 } as Record<string, number>)[code] ?? 200;
}

// ---------------------------------------------------------------------------
// Desktop clients forward window.lair calls over the gateway app channel.
// ---------------------------------------------------------------------------

/** Cap concurrent tracked calls per device because untimed requests can accumulate while main stalls. */
const TRACKED_MAX = 64;

/** Batch lair:changed events by recipient scope. Dispose on gateway shutdown. */
const sendChanged = (item: { channel: string; args: unknown[]; deviceId?: string; exceptDeviceId?: string; tempOnly?: { altArgs?: unknown[] } }): void =>
  broadcastApp({ t: 'event', channel: item.channel, args: item.args }, item.deviceId, item.exceptDeviceId, { channel: item.channel, args: item.args }, item.tempOnly);
const changedPacer = createChangedPacer(sendChanged, CHANGED_PACE_MS);
/** Batch global changes without session IDs every 500 ms. Dispose on gateway shutdown. */
const globalChangedPacer = createChangedPacer(sendChanged, GLOBAL_CHANGED_PACE_MS);

/** Send theme refresh events only to authenticated web devices and remote desktop windows. Exclude phone event tables. */
const THEME_CHANGED_APP_EVENT = 'remote:theme-changed';

const APP_BUFFER_MAX = 4 * 1024 * 1024;

function broadcastApp(message: unknown, deviceId?: string, exceptDeviceId?: string, host?: { channel: string; args: unknown[] }, tempOnly?: { altArgs?: unknown[] }): void {
  const text = JSON.stringify(message);
  // Send original temporary session events to eligible clients and only supplied altArgs to others.
  const altText = tempOnly?.altArgs && message !== null && typeof message === 'object' ? JSON.stringify({ ...(message as object), args: tempOnly.altArgs }) : null;
  for (const client of appClients) {
    if (client.stale || client.regEpoch !== door.epoch) continue;
    if (deviceId && client.device.id !== deviceId) continue;
    if (exceptDeviceId && client.device.id === exceptDeviceId) continue;
    if (host?.channel === THEME_CHANGED_APP_EVENT && !client.authCtx.webTrusted && client.device.kind !== 'desktop') continue;
    const body = !tempOnly || tempVisibleClient(client) ? text : altText;
    if (body === null) continue;
    // Skip clients with large backlogs. They refresh on reconnect.
    if (client.socket.readyState === WebSocket.OPEN && client.socket.bufferedAmount < APP_BUFFER_MAX) client.socket.send(forClient(client, body));
  }
}

/**
 * Send AI UI commands only to the requesting connection. Find the matching ID in one pass and recheck eligibility before sending.
 * Require this gateway instance, fresh state, current epoch, app-commands, active registration and full access. Never redirect to another tab or connection.
 */
/** Check for arguments introduced in the given table version (since). Older clients may ignore them and perform another action. */
function usesScreenArgs(call: unknown, version: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9): boolean {
  if (!call || typeof call !== 'object') return false;
  const { command, args } = call as { command?: unknown; args?: unknown };
  if (typeof command !== 'string' || !Object.hasOwn(SCREEN_AI_COMMANDS, command) || !args || typeof args !== 'object') return false;
  const known: Readonly<Record<string, ScreenAiArg>> = SCREEN_AI_COMMANDS[command as ScreenAiCommandId].args;
  return Object.keys(args).some(key => Object.hasOwn(known, key) && known[key].since === version);
}

function deliverAppCommand(deviceId: string, connectionId: string, targetDoorInstanceId: string, call: unknown): boolean {
  if (targetDoorInstanceId !== doorInstanceId) return false;
  for (const client of appClients) {
    if (client.connectionId !== connectionId) continue;
    if (client.authCtx.deviceId !== deviceId || client.stale || client.regEpoch !== door.epoch || !client.appCommands) return false;
    if (!client.appCommandsV2 && usesScreenArgs(call, 2)) return false;
    if (!client.appCommandsV3 && usesScreenArgs(call, 3)) return false;
    if (!client.appCommandsV4 && usesScreenArgs(call, 4)) return false;
    if (!client.appCommandsV5 && usesScreenArgs(call, 5)) return false;
    if (!client.appCommandsV6 && usesScreenArgs(call, 6)) return false;
    if (!client.appCommandsV7 && usesScreenArgs(call, 7)) return false;
    if (!client.appCommandsV8 && usesScreenArgs(call, 8)) return false;
    if (!client.appCommandsV9 && usesScreenArgs(call, 9)) return false;
    try {
      const device = assertRegistryContext(client.authCtx);
      if (device.permission !== 'full') return false;
    } catch { return false; }
    if (client.socket.readyState !== WebSocket.OPEN || client.socket.bufferedAmount >= 4 * 1024 * 1024) return false;
    client.socket.send(forClient(client, JSON.stringify({ t: 'event', channel: 'lair:app-command', args: [call] })));
    return true;
  }
  return false;
}

/** Send Chrome frames only below this backlog threshold, lower than the general 4 MiB limit to avoid UI lag. */
const CHROME_FRAME_BUFFER_MAX = 1024 * 1024;

/**
 * Look up the single target web connection by ID. Report chrome-closed for absent or expired connections so main stops streaming.
 * On congestion drop the frame and report chrome-skipped for immediate extension acknowledgement to avoid stalls. Reuse the base64 JPEG.
 * Skip forClient filtering because these events carry no approval cards.
 */
function deliverChrome(message: Extract<DoorInbound, { kind: 'chrome-send' }>): void {
  const client = message.doorInstanceId === doorInstanceId ? webClientsById.get(message.connectionId) : undefined;
  if (!client || client.stale || client.regEpoch !== door.epoch || !appClients.has(client) || client.socket.readyState !== WebSocket.OPEN) {
    send({ kind: 'chrome-closed', connectionId: message.connectionId });
    return;
  }
  // Send small end and stop notices even during congestion to prevent clients holding dead streams.
  if (message.channel !== CHROME_EVENT_CHANNELS.stalled && client.socket.bufferedAmount >= (message.frame ? CHROME_FRAME_BUFFER_MAX : 4 * 1024 * 1024)) {
    if (message.frame) send({ kind: 'chrome-skipped', connectionId: message.connectionId, streamId: message.frame.streamId, frameId: message.frame.frameId });
    return;
  }
  client.socket.send(JSON.stringify({ t: 'event', channel: message.channel, args: [message.payload] }));
}

function disconnectDevice(deviceId: string, reason: 'revoked' | 'rekeyed' | 'permission'): void {
  cancelGoneTimer(deviceId);
  forgetDictation(deviceId);
  if (reason === 'revoked' || reason === 'rekeyed') {
    for (const entry of [...httpInflight]) {
      if (entry.ctx.deviceId !== deviceId) continue;
      if (reason === 'rekeyed' && !registryContextStale(entry.ctx)) continue;
      abortHttpInflightEntry(entry);
    }
  }
  for (const client of appClients) {
    if (client.device.id !== deviceId) continue;
    try { client.socket.send(JSON.stringify({ t: 'bye', reason })); } catch { /* Already disconnected */ }
    client.socket.close(4001, reason);
  }
  for (const client of terminalClients.values()) if (client.device.id === deviceId) client.socket.close(4001, reason);
  if (screenViewer?.device.id === deviceId) closeScreenViewer(screenViewer, SCREEN_CLOSE.revoked, reason);
  for (const entry of [...previewTunnels]) if (entry.device.id === deviceId) closePreviewTunnel(entry, 4001, reason);
  // Send device.revoked before closing phone event connections and clear the revoked device's notification address.
  phoneEvents.deviceRevoked(deviceId, reason);
  if (reason === 'revoked') void pushes.forget(deviceId);
  else if (reason === 'rekeyed') void pushes.forgetParticipation(deviceId);
  purgeWebGrants(deviceId);
  sendDeviceGone(deviceId, door.epoch);
  if (reason === 'revoked') {
    // Refresh the host device list even when web logout or expiry skips a separate status update.
    announceDevicesChanged();
    pushStatus();
  }
}

/**
 * After rename, permission changes or revocation, notify all app and web connections to reload the device list without sending its contents.
 * Broadcast only this notification. Recipients interpret remote:permission as their own permission.
 */
function announceDevicesChanged(): void {
  broadcastApp({ t: 'event', channel: 'remote:devices-changed', args: [] });
}

// ---------------------------------------------------------------------------
// Each desktop /lair/preview-tunnel WebSocket maps to one TCP connection to a host loopback port.
// Restrict destinations to localhost, *.localhost, 127.0.0.0/8 and [::1].
// ---------------------------------------------------------------------------

interface PreviewTunnel { ws: WebSocket; upstream: Socket; device: DeviceRecord }
const previewTunnels = new Set<PreviewTunnel>();
/** Maximum concurrent tunnels per device */
const PREVIEW_TUNNELS_PER_DEVICE = 64;
/** Pause TCP reads above the WebSocket backlog threshold and resume below it. */
const PREVIEW_BUFFER_HIGH = 2 * 1024 * 1024;
const PREVIEW_BUFFER_LOW = 512 * 1024;
const PREVIEW_CONNECT_MS = 5000;
/** Remember the listener process name per request for upgrade response headers. */
const previewOwners = new WeakMap<IncomingMessage, string>();
const PREVIEW_OWNER_HEADER = 'lair-tunnel-process';

/** Resolve local names to candidate host destinations. Return null for nonlocal names. */
function previewAddresses(name: string): string[] | null {
  let host = name.trim().toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host === 'localhost' || host.endsWith('.localhost')) return ['127.0.0.1', '::1'];
  if (host === '[::1]' || host === '::1') return ['::1'];
  if (isIPv4(host) && host.startsWith('127.')) return [host];
  return null;
}

function previewPort(value: string | null): number {
  const port = value !== null && /^\d{1,5}$/.test(value) ? Number(value) : 0;
  if (port < 1024 || port > 65535) throw refuseWire(400, 'bad-port', wire('wireDoor.refuse.badPort'), '포트는 1024부터 65535까지만 쓸 수 있어.');
  return port;
}

function appOwnPort(port: number): boolean {
  return port === DEFAULT_TAILSCALE_PORT || port === DEFAULT_CLOUDFLARE_PORT || port === settings.tailscale.port || port === settings.cloudflare.port || appPorts.includes(port);
}

function connectPreview(addresses: string[], port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const attempt = (index: number) => {
      const socket = netConnect({ host: addresses[index]!, port });
      const timer = setTimeout(() => socket.destroy(new Error('시간 초과')), PREVIEW_CONNECT_MS);
      socket.once('connect', () => { clearTimeout(timer); socket.removeAllListeners('error'); resolve(socket); });
      socket.once('error', error => {
        clearTimeout(timer);
        socket.destroy();
        if (index + 1 < addresses.length) attempt(index + 1);
        else reject(error);
      });
    };
    attempt(0);
  });
}

function closePreviewTunnel(entry: PreviewTunnel, code = 1000, reason = ''): void {
  previewTunnels.delete(entry);
  noteConnections();
  entry.upstream.destroy();
  try { if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) entry.ws.close(code, reason); } catch { /* Already closed */ }
}

/** Open TCP and upgrade only after all checks pass. Send JSON rejections before upgrade so clients can display reasons. */
async function openPreviewTunnel(previewWss: WebSocketServer, tunnel: Tunnel, request: IncomingMessage, socket: Parameters<WebSocketServer['handleUpgrade']>[1], head: Buffer, url: URL, device: DeviceRecord): Promise<void> {
  if (!runtimeFeatureSet().has('preview-tunnel')) throw refuseWire(403, 'unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
  if (device.kind !== 'desktop') throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
  canChange(device);
  const name = url.searchParams.get('host') ?? '';
  const addresses = previewAddresses(name);
  if (!addresses) throw refuseWire(400, 'not-local', wire('wireDoor.refuse.notLocal'), '로컬 이름(localhost·127.0.0.0/8·[::1])만 연결한 컴퓨터에서 이어 줄 수 있어.');
  const port = previewPort(url.searchParams.get('port'));
  if (appOwnPort(port)) throw refuseWire(403, 'app-port', wire('wireDoor.refuse.appPort'), 'Lair 앱 자신이 쓰는 포트라 이어 줄 수 없어.');
  if ([...previewTunnels].filter(entry => entry.device.id === device.id).length >= PREVIEW_TUNNELS_PER_DEVICE) throw refuseWire(429, 'too-many-tunnels', wire('wireDoor.refuse.tooManyTunnels', { n: PREVIEW_TUNNELS_PER_DEVICE }), `이 기기의 동시 통로는 ${PREVIEW_TUNNELS_PER_DEVICE}개까지야.`);
  let owner: string;
  try { owner = await checkPortOwner(port); } catch (error) { throw refuseWire(403, 'port-owner', error instanceof PortOwnerError && error.i18n ? error.i18n : wire('wireDoor.refuse.portOwnerUnknown'), error instanceof PortOwnerError ? error.message : '그 포트를 듣는 프로세스를 확인하지 못했어.'); }
  let upstream: Socket;
  try { upstream = await connectPreview(addresses, port); } catch (error) { throw refuseWire(502, 'tunnel-connect', wire((error as NodeJS.ErrnoException)?.code ? 'wireDoor.refuse.tunnelConnect' : 'wireDoor.refuse.tunnelTimeout', { name, port, reason: String((error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error) }), `연결한 컴퓨터의 ${name}:${port} 에 연결하지 못했어(${(error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error}).`); }
  // Recheck permissions and capacity after waiting.
  try {
    canChange((await door.auth(1, tunnel, request)).device);
    if ([...previewTunnels].filter(entry => entry.device.id === device.id).length >= PREVIEW_TUNNELS_PER_DEVICE) throw refuseWire(429, 'too-many-tunnels', wire('wireDoor.refuse.tooManyTunnels', { n: PREVIEW_TUNNELS_PER_DEVICE }), `이 기기의 동시 통로는 ${PREVIEW_TUNNELS_PER_DEVICE}개까지야.`);
  } catch (error) { upstream.destroy(); throw error; }
  previewOwners.set(request, owner);
  upstream.on('error', () => undefined);
  previewWss.handleUpgrade(request, socket, head, ws => {
    ws.on('error', () => undefined);
    touch(device.id, tunnel);
    const entry: PreviewTunnel = { ws, upstream, device };
    previewTunnels.add(entry);
    noteConnections();
    upstream.on('data', chunk => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(chunk, { binary: true, compress: false }, () => { if (upstream.isPaused() && ws.bufferedAmount < PREVIEW_BUFFER_LOW) upstream.resume(); });
      if (ws.bufferedAmount > PREVIEW_BUFFER_HIGH) upstream.pause();
    });
    upstream.on('drain', () => ws.resume());
    ws.on('message', (data, isBinary) => {
      if (!isBinary) { closePreviewTunnel(entry, 1003, 'binary-only'); return; }
      if (!upstream.write(data as Buffer)) ws.pause();
    });
    // Close both ends together. When TCP ends first, use close so the WebSocket drains queued data.
    upstream.on('close', () => closePreviewTunnel(entry));
    ws.on('close', () => closePreviewTunnel(entry));
  });
}

// ---------------------------------------------------------------------------
// Bridge desktop /lair/terminal WebSockets to the terminal helper channel.
// Assign a fresh viewer ID v per connection. The helper handles flow limits and snapshot resync at 256 KB per viewer.
// ---------------------------------------------------------------------------

interface TerminalClient { socket: WebSocket; device: DeviceRecord; v: string; regEpoch: number; lastInAt: number; stale?: boolean; authCtx?: RegistryAuthContext; closing?: boolean; webOrigin?: string; webOriginId?: number }
const terminalClients = new Map<string, TerminalClient>();
let terminalPort: DoorPort | null = null;
/** Input limit per message, sufficient for a single paste */
const TERMINAL_INPUT_MAX = 1024 * 1024;
/** Disconnect above this WebSocket backlog limit as a safeguard beyond helper limits. */
const TERMINAL_BUFFER_MAX = 8 * 1024 * 1024;

/** Terminal opens asked for by remote windows and not answered yet, by terminal ID. */
const terminalOpening = new Map<string, Promise<void>>();

/** A reloaded window attaches and lists before the shell it asked for is open, so both wait for the answer. */
function holdTerminal(id: unknown, opened: Promise<unknown>): void {
  if (typeof id !== 'string') return;
  const settled = (): void => { if (terminalOpening.get(id) === held) terminalOpening.delete(id); };
  const held: Promise<void> = opened.then(settled, settled);
  terminalOpening.set(id, held);
}

const sendTerminal = (client: TerminalClient, message: unknown) => {
  if (client.stale || client.regEpoch !== door.epoch || client.socket.readyState !== WebSocket.OPEN) return;
  client.socket.send(JSON.stringify(message));
};

function setTerminalPort(next: DoorPort): void {
  const previous = terminalPort;
  terminalPort = next;
  if (previous) { try { previous.close(); } catch { /* Already closed */ } }
  next.onMessage(data => {
    const message = data as { v?: unknown } | null;
    const client = typeof message?.v === 'string' ? terminalClients.get(message.v) : undefined;
    // Other viewers use the phone event connection.
    if (!client) { if (message) phoneEvents.terminalOut(message as Parameters<typeof phoneEvents.terminalOut>[0]); return; }
    if (client.stale || client.regEpoch !== door.epoch || client.socket.readyState !== WebSocket.OPEN) return;
    if (client.socket.bufferedAmount > TERMINAL_BUFFER_MAX) { client.socket.terminate(); return; }
    const { v: _v, ...rest } = message as Record<string, unknown>;
    client.socket.send(JSON.stringify(rest));
  });
  next.onClose(() => {
    if (terminalPort !== next) return;
    terminalPort = null;
    // The terminal helper exited. Mark remaining terminals ended on the client as on the host.
    for (const client of terminalClients.values()) sendTerminal(client, { t: 'reset' });
    phoneEvents.terminalPortClosed();
  });
  next.start();
  phoneEvents.terminalPortReady();
}

function handleTerminalMessage(client: TerminalClient, raw: string, waited = false): void {
  if (!terminalClients.has(client.v) || client.stale || client.closing || client.regEpoch !== door.epoch) return;
  let message: Record<string, unknown>;
  try { message = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
  if (!message || typeof message !== 'object') return;
  const t = message.t;
  if (t === 'ping') { sendTerminal(client, { t: 'pong' }); return; }
  if (t === 'colors') {
    const colors = message.colors as Record<string, unknown> | null;
    if (colors && typeof colors === 'object' && JSON.stringify(colors).length <= 4096) terminalPort?.postMessage({ t, colors, v: client.v });
    return;
  }
  const id = message.id;
  if (typeof id !== 'string' || !TERMINAL_ID.test(id)) return;
  // Replayed in arrival order once the open is answered, so a size sent after the attach is not dropped.
  const opening = terminalOpening.get(id);
  if (opening) { void opening.then(() => handleTerminalMessage(client, raw, waited)); return; }
  // View-only devices may observe but cannot send input or resize.
  if ((t === 'in' || t === 'resize') && client.device.permission !== 'full') {
    if (t === 'in') sendTerminal(client, { t: 'refused', id, code: 'view-only', message: '이 기기는 보기만 할 수 있습니다.' });
    return;
  }
  if (t === 'in' || t === 'resize' || t === 'attach' || t === 'detach' || t === 'visible') {
    try {
      if (client.authCtx) assertLiveWebDevice(client.authCtx);
      else assertRegistryContext(authContextFrom(client.device, client.regEpoch));
    } catch (error) {
      if (t === 'in') sendTerminal(client, { t: 'refused', id, code: error instanceof Refusal ? error.code : 'not-registered', message: error instanceof Refusal ? error.message : '기기 인증 정보가 바뀌었습니다.' });
      return;
    }
  }
  // New commands during restart preparation could launch programs after blocker checks and terminate them without consent.
  if (t === 'in' && transition) { sendTerminal(client, { t: 'refused', id, code: 'restarting', message: '연결한 컴퓨터가 다시 시작을 준비하고 있습니다. 끝난 뒤 다시 입력해 주세요.' }); return; }
  let forward: TerminalPortInbound;
  if (t === 'attach') forward = { t, id, visible: message.visible === true, kind: 'desktop', v: client.v };
  else if (t === 'detach') forward = { t, id, v: client.v };
  else if (t === 'visible') forward = { t, id, visible: message.visible === true, v: client.v };
  else if (t === 'in' && typeof message.d === 'string' && message.d.length <= TERMINAL_INPUT_MAX) forward = { t, id, d: message.d, v: client.v };
  else if (t === 'resize') forward = { t, id, cols: Number(message.cols), rows: Number(message.rows), v: client.v };
  else if (t === 'ack') forward = { t, id, n: Number(message.n), v: client.v };
  else return;
  // No terminal helper means no open terminals, except one the host window is opening that will start it.
  if (!terminalPort) {
    if (t !== 'attach') return;
    if (waited) { sendTerminal(client, { t: 'gone', id }); return; }
    // The host's terminal list answers after its pending opens.
    holdTerminal(id, askMain(DOOR_DEVICE, 'lair:terminal-list', [], DOOR_INTERNAL_READ_CTX));
    handleTerminalMessage(client, raw, true);
    return;
  }
  terminalPort.postMessage(forward);
}

// ---------------------------------------------------------------------------
// Bridge one desktop /lair/screen WebSocket viewer at a time to the capture window.
// Drop thresholds are 12 unacknowledged frames, 2 MiB outstanding or 1 MiB queued on the WebSocket. Grant only target credits (3 for legacy or missing base).
// On generation change allow 10 s plus outstanding bytes divided by 125 KB/s, capped at 30 s. Disconnect if cleanup misses the deadline.
// ---------------------------------------------------------------------------

/** One sent frame. Chunk capture timestamp ts increases strictly within a generation. */
interface ScreenSent { ts: number; bytes: number; at: number; key: boolean }
interface ScreenProbe { id: number; phase: 'drain' | 'wait'; sentAt: number; timer: NodeJS.Timeout }

interface ScreenViewer {
  socket: WebSocket;
  device: DeviceRecord;
  authCtx?: RegistryAuthContext;
  /** Web origin and origin ID at connection time. */
  webOrigin?: string;
  webOriginId?: number;
  closing?: boolean;
  /** Last client activity for idle disconnects, independent of credit and latency timers. */
  lastHeard: number;
  session: number;
  gen: number;
  /** Increment on each keyframe request and discard prior epoch chunks to isolate credit counts. */
  epoch: number;
  /** Registry epoch at connection. Block old input and video after reset. */
  regEpoch: number;
  phase: 'streaming' | 'flushing';
  flushTimer: NodeJS.Timeout | null;
  /** Credits granted to capture that have yet to return as chunks */
  creditsOut: number;
  inflightFrames: number;
  inflightBytes: number;
  /** Outstanding configuration bytes. Cap configuration acknowledgements at this balance and reset on generation or connection change. */
  configBytes: number;
  /** Suppress deltas until a keyframe after drops or generation changes. */
  waitingKey: boolean;
  /** Request a keyframe after drops once acknowledgements free credits. */
  keyPending: boolean;
  /** Configuration send failed. Request configuration with the next keyframe. */
  configMissing: boolean;
  sentAny: boolean;
  /** Outstanding frames in send order, oldest first. */
  sent: ScreenSent[];
  /** Null until the first frame acknowledgement in the current generation. Once selected, retain the mode until disconnect. */
  ackMode: 'new' | 'old' | null;
  /** Minimum of rendered non-keyframe latency and probe round trips. Absent before sampling. */
  base: number | null;
  /** First rendered non-keyframe latency after probing minus probe round trip, floored at zero. Zero before probing. */
  drawShare: number;
  /** Block further probes regardless of elapsed time until the first rendered non-keyframe sample after success. */
  awaitDrawShare: boolean;
  /** Earliest monotonic probe time. Wait 10 s after cancellation or failure. */
  probeNextAt: number;
  probe: ScreenProbe | null;
  probeStarted: number;
  probeOk: number;
  probeCancelled: number;
  probeLastRtt: number | null;
  /** Target credits recalculated every second */
  target: number;
  targetAt: number;
  /** Rendered non-keyframe latency for 5 s reports */
  drawnWindow: number[];
  /** Rendered non-keyframes over the last 10 s for probe eligibility */
  drawnRecent: { at: number; latency: number }[];
  /** Rendered latency EWMA, zero before sampling. Legacy mode updates on each frame acknowledgement. */
  latency: number;
  /** Bitrate adjustment data cleared every 2 s. Consume only evidence used for reductions. */
  drops: number;
  /** Monotonic time of last 0.7× reduction. Space reductions 2 s apart to avoid overlapping final and periodic checks. */
  lastRateReduceAt: number;
  /** Reductions deferred by spacing for 5 s reports. */
  rateDeferrals: number;
  /** Drops for 5 s reports */
  logDrops: number;
  stallBlocks: number;
  ignoredAcks: number;
  bitrate: number;
  rateTimer: NodeJS.Timeout;
  logTimer: NodeJS.Timeout;
  /** Wait for screen-ready confirming the host masked secrets under the control lock before sending video. */
  ready: boolean;
  readyTimer: NodeJS.Timeout | null;
  /** Last valid frame acknowledgement. Measure progress independently of pings. */
  lastFrameAckAt: number;
  /** Time outstanding frames rose from zero to one. Measure progress from the later of this and lastFrameAckAt. */
  inflightSinceAt: number;
}

/** Legacy or missing-base credits, also the minimum target for newer clients. */
const SCREEN_FRAMES = 3;
/** Frame ceiling for drop decisions, separate from the target. */
const SCREEN_FRAMES_MAX = 12;
const SCREEN_BYTES = 2 * 1024 * 1024;
const SCREEN_BUFFERED = 1024 * 1024;
/** Minimum supported 1 Mbps equals 125000 bytes/s. Add bytes divided by 125 milliseconds to the cleanup deadline. */
const SCREEN_FLUSH_BYTE_MS = 125;
const SCREEN_RATE = { start: 15_000_000, min: 1_000_000, max: 20_000_000 };
/** Idle disconnect timeout slightly over two 20 s client ping intervals. */
const SCREEN_SILENCE_MS = 45_000;
let screenViewer: ScreenViewer | null = null;
let screenPort: DoorPort | null = null;
let screenState: ScreenState | null = null;
let screenSessions = 0;
let screenGens = 0;
let screenEpochs = 0;

function notifyScreenPortBroken(): void {
  if (screenViewer) send({ kind: 'screen-port-broken' });
}

const toCapture = (message: CaptureIn) => {
  const port = screenPort;
  if (!port) return;
  try { port.postMessage(message); }
  catch {
    if (screenPort === port) {
      try { port.close(); } catch { /* Already closed */ }
      screenPort = null;
    }
    notifyScreenPortBroken();
  }
};

function screenOutputAllowed(viewer: ScreenViewer): boolean {
  if (viewer.closing || viewer.regEpoch !== door.epoch || viewer.socket.readyState !== WebSocket.OPEN) return false;
  try {
    if (viewer.authCtx) assertLiveWebDevice(viewer.authCtx);
    else assertRegistryContext(authContextFrom(viewer.device, viewer.regEpoch));
    return true;
  } catch { return false; }
}

function sendScreenJson(viewer: ScreenViewer, message: ScreenWireOut): number {
  if (!screenOutputAllowed(viewer)) return 0;
  const text = JSON.stringify(message);
  viewer.socket.send(text);
  return Buffer.byteLength(text);
}

function closeScreenViewer(viewer: ScreenViewer, code: number, reason: string): void {
  viewer.closing = true;
  if (viewer.flushTimer) { clearTimeout(viewer.flushTimer); viewer.flushTimer = null; }
  if (viewer.probe) { clearTimeout(viewer.probe.timer); viewer.probe = null; }
  if (viewer.readyTimer) { clearTimeout(viewer.readyTimer); viewer.readyTimer = null; }
  clearInterval(viewer.rateTimer);
  clearInterval(viewer.logTimer);
  if (screenViewer === viewer) {
    screenViewer = null;
    // Withhold credits without a viewer. Capture stops encoding and the host shuts it down after 5 s.
    toCapture({ t: 'keyframe', gen: 0, epoch: ++screenEpochs, credits: 0, config: true });
    send({ kind: 'screen-close', session: viewer.session });
    pushStatus();
  }
  scheduleSocketTerminate(viewer.socket);
  try { viewer.socket.close(code, reason); } catch { /* Already disconnected */ }
}

let screenProbeSeq = 0;

/** Block new credits during probing, generation transitions or prolonged queue buildup. */
function creditBlock(viewer: ScreenViewer): 'probe' | 'flush' | 'stall' | null {
  if (viewer.probe) return 'probe';
  if (viewer.phase !== 'streaming') return 'flush';
  const oldest = viewer.sent[0];
  if (viewer.ackMode === 'new' && viewer.base !== null && oldest && performance.now() - oldest.at > viewer.base + 400) return 'stall';
  return null;
}

/** Target 3 credits in legacy mode or without base. Recalculate at most once per second in new mode. */
function screenTarget(viewer: ScreenViewer): number {
  if (viewer.ackMode !== 'new' || viewer.base === null) return SCREEN_FRAMES;
  const now = performance.now();
  if (viewer.targetAt > 0 && now - viewer.targetAt < 1000) return viewer.target;
  viewer.target = Math.min(SCREEN_FRAMES_MAX, Math.max(SCREEN_FRAMES, Math.ceil(viewer.base / 33) + 2));
  viewer.targetAt = now;
  return viewer.target;
}

function clearProbe(viewer: ScreenViewer, countCancel: boolean): void {
  const probe = viewer.probe;
  if (!probe) return;
  clearTimeout(probe.timer);
  viewer.probe = null;
  if (countCancel) viewer.probeCancelled++;
  viewer.probeNextAt = performance.now() + 10_000;
}

/** Check immediate probe eligibility for latency decisions without requiring 10 s of good samples. */
function probeCanStart(viewer: ScreenViewer): boolean {
  if (viewer.ackMode !== 'new' || viewer.base === null || viewer.probe || viewer.phase !== 'streaming' || !viewer.ready || viewer.keyPending || !screenPort) return false;
  if (viewer.awaitDrawShare) return false;
  return performance.now() >= viewer.probeNextAt;
}

/** Send a round-trip probe after draining unless already measuring. */
function tickProbe(viewer: ScreenViewer): void {
  const probe = viewer.probe;
  if (!probe || probe.phase !== 'drain') return;
  if (viewer.inflightFrames > 0 || viewer.creditsOut > 0) return;
  clearTimeout(probe.timer);
  probe.phase = 'wait';
  probe.sentAt = performance.now();
  probe.timer = setTimeout(() => finishProbeTimeout(viewer, probe.id), 3000);
  sendScreenJson(viewer, { t: 'rtt', id: probe.id });
}

function finishProbeTimeout(viewer: ScreenViewer, id: number): void {
  if (screenViewer !== viewer || !viewer.probe || viewer.probe.id !== id) return;
  clearProbe(viewer, true);
  topUpCredits(viewer);
  adjustScreenRate(viewer, 'afterProbe');
}

function onProbeReply(viewer: ScreenViewer, id: number): void {
  const probe = viewer.probe;
  if (!probe || probe.phase !== 'wait' || probe.id !== id) return;
  const rtt = performance.now() - probe.sentAt;
  clearTimeout(probe.timer);
  viewer.probe = null;
  viewer.probeNextAt = performance.now() + 10_000;
  viewer.probeOk++;
  viewer.probeLastRtt = rtt;
  viewer.base = rtt;
  viewer.awaitDrawShare = true;
  topUpCredits(viewer);
  adjustScreenRate(viewer, 'afterProbe');
}

function maybeStartProbe(viewer: ScreenViewer, force = false): void {
  if (viewer.ackMode !== 'new' || viewer.base === null || viewer.probe || viewer.phase !== 'streaming' || !viewer.ready || viewer.keyPending || !screenPort) return;
  // Wait indefinitely for the first rendered non-keyframe before probing again. noteDrawn clears the block.
  if (viewer.awaitDrawShare) return;
  const now = performance.now();
  if (now < viewer.probeNextAt) return;
  if (!force) {
    const limit = viewer.base + Math.max(50, 1.5 * viewer.drawShare);
    const fresh = viewer.drawnRecent.filter(item => now - item.at <= 10_000);
    viewer.drawnRecent = fresh;
    if (fresh.some(item => item.latency <= limit)) return;
  }
  const id = ++screenProbeSeq;
  viewer.probeStarted++;
  viewer.probe = { id, phase: 'drain', sentAt: 0, timer: setTimeout(() => finishProbeTimeout(viewer, id), 3000) };
  tickProbe(viewer);
}

function noteDrawn(viewer: ScreenViewer, latency: number): void {
  viewer.drawnWindow.push(latency);
  viewer.drawnRecent.push({ at: performance.now(), latency });
  viewer.latency = viewer.latency ? viewer.latency * 0.8 + latency * 0.2 : latency;
  if (viewer.base === null || latency < viewer.base) viewer.base = latency;
  if (viewer.awaitDrawShare && viewer.probeLastRtt !== null) {
    viewer.drawShare = Math.max(0, latency - viewer.probeLastRtt);
    viewer.awaitDrawShare = false;
  }
  maybeStartProbe(viewer);
}

/** Keyframe requests override probes and old epoch credits. Reset outstanding credits to zero and reassign the target. */
function requestKeyframe(viewer: ScreenViewer, config: boolean): void {
  viewer.keyPending = false;
  viewer.waitingKey = true;
  if (viewer.probe) { clearProbe(viewer, true); adjustScreenRate(viewer, 'afterProbe'); }
  if (!screenPort || viewer.phase !== 'streaming' || !viewer.ready) return;
  viewer.epoch = ++screenEpochs;
  const block = creditBlock(viewer);
  const grant = Math.max(0, screenTarget(viewer) - viewer.inflightFrames);
  if (block === 'stall' && grant > 0) viewer.stallBlocks++;
  viewer.creditsOut = block ? 0 : grant;
  toCapture({ t: 'keyframe', gen: viewer.gen, epoch: viewer.epoch, credits: viewer.creditsOut, config: config || viewer.configMissing });
}

/** Advance generation and coalesce requests while awaiting cleanup. Cancel probes but retain base. */
function beginScreenGeneration(viewer: ScreenViewer): void {
  const hadProbe = !!viewer.probe;
  if (hadProbe) clearProbe(viewer, true);
  if (viewer.phase === 'flushing') {
    // Capture may restart at gen 0 during cleanup. Prepare configuration and a keyframe again for the same generation. Grant credits after cleanup.
    viewer.creditsOut = 0;
    toCapture({ t: 'keyframe', gen: viewer.gen, epoch: viewer.epoch, credits: 0, config: true });
    sendScreenJson(viewer, { t: 'gen', gen: viewer.gen });
    return;
  }
  viewer.sent = [];
  viewer.latency = 0;
  if (hadProbe) adjustScreenRate(viewer, 'afterProbe');
  viewer.phase = 'flushing';
  viewer.gen = ++screenGens;
  viewer.epoch = ++screenEpochs;
  viewer.creditsOut = 0;
  const pendingBytes = viewer.inflightBytes;
  // New generation acknowledgements cannot reduce old configuration bytes.
  viewer.configBytes = 0;
  const deadline = Math.min(30_000, 10_000 + pendingBytes / SCREEN_FLUSH_BYTE_MS);
  // Prepare new configuration and keyframe with zero credits to prevent sending before cleanup.
  toCapture({ t: 'keyframe', gen: viewer.gen, epoch: viewer.epoch, credits: 0, config: true });
  sendScreenJson(viewer, { t: 'gen', gen: viewer.gen });
  log(`원격 화면 · ${viewer.device.name} 세대 ${viewer.gen} 정리 기한 ${Math.round(deadline)}ms 미확인 ${pendingBytes}바이트`);
  viewer.flushTimer = setTimeout(() => {
    log(`원격 화면 · ${viewer.device.name}에서 정리 끝이 ${Math.round(deadline)}ms 안에 오지 않아 끊었어.`);
    closeScreenViewer(viewer, SCREEN_CLOSE.stale, 'flush-timeout');
  }, deadline);
}

function screenFlushed(viewer: ScreenViewer, gen: unknown): void {
  if (viewer.phase !== 'flushing' || gen !== viewer.gen) return;
  if (viewer.flushTimer) { clearTimeout(viewer.flushTimer); viewer.flushTimer = null; }
  viewer.phase = 'streaming';
  viewer.inflightFrames = 0;
  viewer.inflightBytes = 0;
  viewer.inflightSinceAt = 0;
  viewer.configBytes = 0;
  viewer.sent = [];
  viewer.sentAny = false;
  viewer.configMissing = false;
  // Start the new generation from zero with configuration and the prepared keyframe.
  viewer.waitingKey = true;
  viewer.keyPending = false;
  // Wait for host masking confirmation before granting credits, then request a keyframe first.
  if (!screenPort || !viewer.ready) { viewer.creditsOut = 0; return; }
  const block = creditBlock(viewer);
  const grant = block ? 0 : screenTarget(viewer);
  if (block === 'stall' && screenTarget(viewer) > 0) viewer.stallBlocks++;
  viewer.creditsOut = grant;
  // A late keyframe(credits=0) can overwrite an earlier credit and stall capture. Grant target credits via keyframe on cleanup completion.
  toCapture({ t: 'keyframe', gen: viewer.gen, epoch: viewer.epoch, credits: grant, config: viewer.configMissing });
}

function maybeRequestKey(viewer: ScreenViewer): void {
  if (!viewer.keyPending || viewer.inflightFrames > 0 || viewer.socket.bufferedAmount > SCREEN_BUFFERED / 2) return;
  requestKeyframe(viewer, false);
}

/** Recheck progress deadlines, credit balance and pending keyframes independently of pings. */
function tickScreenProgress(viewer: ScreenViewer): void {
  maybeRequestKey(viewer);
  if (viewer.phase !== 'streaming' || !viewer.ready || !screenPort) return;
  const now = performance.now();
  if (viewer.inflightFrames > 0) {
    const deadline = Math.min(30_000, 10_000 + viewer.inflightBytes / SCREEN_FLUSH_BYTE_MS);
    const baseline = Math.max(viewer.lastFrameAckAt, viewer.inflightSinceAt);
    if (now - baseline > deadline) {
      log(`원격 화면 · ${viewer.device.name} 진행 기한 ${Math.round(deadline)}ms 초과 · 세대를 넘긴다`);
      beginScreenGeneration(viewer);
      return;
    }
  }
}

function topUpCredits(viewer: ScreenViewer): void {
  if (viewer.phase !== 'streaming' || viewer.keyPending || !screenPort || !viewer.ready) return;
  const block = creditBlock(viewer);
  const grant = screenTarget(viewer) - viewer.inflightFrames - viewer.creditsOut;
  if (block === 'stall' && grant > 0) viewer.stallBlocks++;
  if (block || grant <= 0) return;
  viewer.creditsOut += grant;
  toCapture({ t: 'credit', n: grant });
}

/** Configuration acknowledgements reduce only outstanding configuration bytes, leaving frame bytes untouched. */
function creditConfigBytes(viewer: ScreenViewer, reported: number): void {
  if (!Number.isFinite(reported) || reported <= 0 || viewer.configBytes <= 0) return;
  const credit = Math.min(reported, viewer.configBytes);
  viewer.configBytes -= credit;
  viewer.inflightBytes = Math.max(0, viewer.inflightBytes - credit);
}

/** Legacy clients return credit and bytes only by consuming the oldest frame. Cap configuration acknowledgements at the configuration balance. */
function ackLegacy(viewer: ScreenViewer, message: Record<string, unknown>, frame: boolean): void {
  if (!frame) creditConfigBytes(viewer, Number(message.bytes));
  else {
    viewer.inflightFrames = Math.max(0, viewer.inflightFrames - 1);
    const record = viewer.sent.shift();
    if (record) {
      viewer.inflightBytes = Math.max(0, viewer.inflightBytes - record.bytes);
      const latency = performance.now() - record.at;
      viewer.latency = viewer.latency ? viewer.latency * 0.8 + latency * 0.2 : latency;
      viewer.lastFrameAckAt = performance.now();
      if (viewer.inflightFrames === 0) viewer.inflightSinceAt = 0;
    }
  }
  if (viewer.keyPending) { maybeRequestKey(viewer); return; }
  topUpCredits(viewer);
}

/** New clients return credit and recorded bytes once per outstanding matching ts. Cap configuration acknowledgements at the configuration balance. */
function ackNew(viewer: ScreenViewer, message: Record<string, unknown>, frame: boolean): void {
  if (!frame) creditConfigBytes(viewer, Number(message.bytes));
  else {
    const ts = typeof message.ts === 'number' ? message.ts : Number.NaN;
    const index = Number.isFinite(ts) ? viewer.sent.findIndex(item => item.ts === ts) : -1;
    if (index < 0) { viewer.ignoredAcks++; return; }
    const record = viewer.sent.splice(index, 1)[0];
    viewer.inflightFrames = Math.max(0, viewer.inflightFrames - 1);
    viewer.inflightBytes = Math.max(0, viewer.inflightBytes - record.bytes);
    viewer.lastFrameAckAt = performance.now();
    if (viewer.inflightFrames === 0) viewer.inflightSinceAt = 0;
    if (message.drawn === true && !record.key) noteDrawn(viewer, performance.now() - record.at);
  }
  if (viewer.keyPending) { maybeRequestKey(viewer); return; }
  tickProbe(viewer);
  topUpCredits(viewer);
}

function screenAck(viewer: ScreenViewer, message: Record<string, unknown>): void {
  if (message.gen !== viewer.gen || viewer.phase !== 'streaming') return;
  const frame = message.frame === true;
  // Ignore configuration acknowledgements for detection. A ts on the first frame acknowledgement selects new mode for the connection.
  if (frame && viewer.ackMode === null) viewer.ackMode = typeof message.ts === 'number' && Number.isFinite(message.ts) ? 'new' : 'old';
  if (viewer.ackMode === 'new') ackNew(viewer, message, frame);
  else ackLegacy(viewer, message, frame);
}

function dropScreenChunk(viewer: ScreenViewer): void {
  viewer.drops++;
  viewer.logDrops++;
  viewer.waitingKey = true;
  viewer.keyPending = true;
  maybeRequestKey(viewer);
}

function onCaptureMessage(message: CaptureOut): void {
  const viewer = screenViewer;
  if (!message || typeof message !== 'object') return;
  if (message.t === 'reset') { if (viewer) beginScreenGeneration(viewer); return; }
  if (message.t === 'starved') {
    if (!viewer || !viewer.ready || viewer.phase !== 'streaming') return;
    if (message.gen !== viewer.gen || message.epoch !== viewer.epoch) return;
    if (viewer.creditsOut > 0 && viewer.inflightFrames === 0) {
      log(`원격 화면 · ${viewer.device.name} 자리 맞추기 · 찍기 창이 굶주렸다`);
      requestKeyframe(viewer, false);
    }
    return;
  }
  if (!viewer || !viewer.ready || viewer.phase !== 'streaming' || message.gen !== viewer.gen || message.epoch !== viewer.epoch) return;
  if (message.t === 'config') {
    const description = message.description ? Buffer.from(message.description).toString('base64') : null;
    if (viewer.socket.bufferedAmount > SCREEN_BUFFERED) { viewer.configMissing = true; dropScreenChunk(viewer); return; }
    // Include the captured monitor and layout. Clients enable coordinate input only after rendering matching video.
    const sent = sendScreenJson(viewer, { t: 'config', gen: viewer.gen, codec: message.codec, description, width: message.width, height: message.height,
      layout: message.layout, displayId: message.displayId });
    viewer.inflightBytes += sent;
    viewer.configBytes += sent;
    viewer.configMissing = false;
    return;
  }
  if (message.t !== 'chunk') return;
  if (viewer.inflightFrames === 0) viewer.inflightSinceAt = performance.now();
  viewer.creditsOut = Math.max(0, viewer.creditsOut - 1);
  if (viewer.waitingKey && !message.key) { if (!viewer.keyPending) dropScreenChunk(viewer); tickProbe(viewer); return; }
  if (viewer.configMissing) { dropScreenChunk(viewer); tickProbe(viewer); return; }
  const data = Buffer.from(message.data);
  const size = SCREEN_HEADER + data.byteLength;
  // Allow one oversized frame when none are outstanding to avoid starving keyframes. That frame then fills the limit.
  const over = viewer.inflightFrames >= SCREEN_FRAMES_MAX || (viewer.inflightFrames > 0 && viewer.inflightBytes + size > SCREEN_BYTES)
    || viewer.socket.bufferedAmount > SCREEN_BUFFERED;
  if (over || !screenOutputAllowed(viewer)) { dropScreenChunk(viewer); tickProbe(viewer); return; }
  const frame = Buffer.allocUnsafe(size);
  frame.writeUInt8(message.key ? SCREEN_FRAME_KIND.key : SCREEN_FRAME_KIND.delta, 0);
  frame.writeUInt32BE(viewer.gen >>> 0, 1);
  frame.writeDoubleBE(message.ts, 5);
  data.copy(frame, SCREEN_HEADER);
  viewer.socket.send(frame, { binary: true });
  viewer.inflightFrames++;
  viewer.inflightBytes += size;
  viewer.sent.push({ ts: message.ts, bytes: size, at: performance.now(), key: message.key });
  viewer.sentAny = true;
  if (message.key) viewer.waitingKey = false;
  tickProbe(viewer);
}

function setScreenPort(next: DoorPort): void {
  const previous = screenPort;
  screenPort = next;
  if (previous) { try { previous.close(); } catch { /* Already closed */ } }
  next.onMessage(data => onCaptureMessage(data as CaptureOut));
  next.onClose(() => {
    if (screenPort === next) {
      screenPort = null;
      notifyScreenPortBroken();
    }
  });
  next.start();
  const viewer = screenViewer;
  if (!viewer) { toCapture({ t: 'keyframe', gen: 0, epoch: ++screenEpochs, credits: 0, config: true }); return; }
  // For a new capture window, advance generation if the client received old chunks. Otherwise request configuration and a keyframe immediately.
  if (viewer.phase === 'flushing') { toCapture({ t: 'keyframe', gen: viewer.gen, epoch: viewer.epoch, credits: 0, config: true }); return; }
  if (viewer.sentAny) beginScreenGeneration(viewer);
  else requestKeyframe(viewer, true);
}

/** Without base use 400 ms and 150 ms thresholds (legacy ignores latency-only reductions). Otherwise reduce at base + 250 ms and increase within base + 100 ms. */
function adjustScreenRate(viewer: ScreenViewer, mode: 'periodic' | 'afterProbe' = 'periodic'): void {
  if (viewer.phase !== 'streaming') return;
  const before = viewer.bitrate;
  const base = viewer.ackMode === 'new' ? viewer.base : null;
  const now = performance.now();
  const spacingOk = now - viewer.lastRateReduceAt >= 2000;

  if (base === null) {
    // Legacy sessions require actual drops to reduce bitrate. Keep existing behavior for new sessions without base.
    const wantReduce = viewer.drops > 0 || (viewer.ackMode !== 'old' && viewer.latency > 400);
    if (wantReduce) {
      if (spacingOk) {
        viewer.bitrate = Math.max(SCREEN_RATE.min, Math.round(viewer.bitrate * 0.7));
        viewer.lastRateReduceAt = now;
        viewer.drops = 0;
      } else viewer.rateDeferrals++;
    } else {
      viewer.drops = 0;
      if (mode === 'periodic' && viewer.latency && viewer.latency < 150) viewer.bitrate = Math.min(SCREEN_RATE.max, Math.round(viewer.bitrate * 1.1));
    }
  } else if (viewer.drops > 0) {
    if (spacingOk) {
      viewer.bitrate = Math.max(SCREEN_RATE.min, Math.round(viewer.bitrate * 0.7));
      viewer.lastRateReduceAt = now;
      viewer.drops = 0;
    } else viewer.rateDeferrals++;
  } else if (viewer.latency > base + 250) {
    if (viewer.probe) { /* Avoid latency-only reductions during probes. */ }
    else if (probeCanStart(viewer)) maybeStartProbe(viewer, true);
    else if (spacingOk) {
      viewer.bitrate = Math.max(SCREEN_RATE.min, Math.round(viewer.bitrate * 0.7));
      viewer.lastRateReduceAt = now;
    } else viewer.rateDeferrals++;
    viewer.drops = 0;
  } else {
    viewer.drops = 0;
    if (mode === 'periodic' && viewer.latency && viewer.latency < base + 100) viewer.bitrate = Math.min(SCREEN_RATE.max, Math.round(viewer.bitrate * 1.1));
  }
  if (Math.abs(viewer.bitrate - before) >= before * 0.05) toCapture({ t: 'bitrate', bps: viewer.bitrate });
}

function logScreenLine(viewer: ScreenViewer): void {
  const samples = viewer.drawnWindow.slice().sort((a, b) => a - b);
  const pct = (p: number) => samples.length ? Math.round(samples[Math.min(samples.length - 1, Math.max(0, Math.ceil(p * samples.length) - 1))]) : 0;
  const mode = viewer.ackMode === 'new' ? '새' : viewer.ackMode === 'old' ? '옛' : '미정';
  const base = viewer.base === null ? '없음' : String(Math.round(viewer.base));
  const rtt = viewer.probeLastRtt === null ? '없음' : String(Math.round(viewer.probeLastRtt));
  log(`원격 화면 · 방식 ${mode} 그린 ${samples.length} p50 ${pct(0.5)} p95 ${pct(0.95)} base ${base} 목표 ${screenTarget(viewer)} 미확인 ${viewer.inflightFrames} 나간 ${viewer.creditsOut} 버림 ${viewer.logDrops} 막힘 ${viewer.stallBlocks} 탐침 ${viewer.probeStarted}/${viewer.probeOk}/${viewer.probeCancelled} 왕복 ${rtt} 무시 ${viewer.ignoredAcks} 유예 ${viewer.rateDeferrals} 비트 ${Math.round(viewer.bitrate / 1000)}kbps`);
  viewer.drawnWindow = [];
  viewer.logDrops = 0;
  viewer.rateDeferrals = 0;
  viewer.stallBlocks = 0;
  viewer.probeStarted = 0;
  viewer.probeOk = 0;
  viewer.probeCancelled = 0;
  viewer.ignoredAcks = 0;
}

const SCREEN_BUTTONS = new Set(['left', 'right', 'middle']);
const ratio = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const delta = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 100_000;

function screenInput(value: unknown): ScreenInput | null {
  if (!value || typeof value !== 'object') return null;
  const event = value as Record<string, unknown>;
  switch (event.kind) {
    case 'move': return ratio(event.x) && ratio(event.y) ? { kind: 'move', x: event.x, y: event.y } : null;
    case 'button': return ratio(event.x) && ratio(event.y) && SCREEN_BUTTONS.has(String(event.button)) && typeof event.down === 'boolean'
      ? { kind: 'button', x: event.x, y: event.y, button: event.button as 'left', down: event.down } : null;
    case 'click': return ratio(event.x) && ratio(event.y) && SCREEN_BUTTONS.has(String(event.button)) && Number.isInteger(event.count) && Number(event.count) >= 1 && Number(event.count) <= 3
      ? { kind: 'click', x: event.x, y: event.y, button: event.button as 'left', count: Number(event.count) } : null;
    case 'wheel': return ratio(event.x) && ratio(event.y) && delta(event.dx) && delta(event.dy) ? { kind: 'wheel', x: event.x, y: event.y, dx: event.dx, dy: event.dy } : null;
    case 'key': return typeof event.code === 'string' && /^[A-Za-z0-9]{1,32}$/.test(event.code) && typeof event.down === 'boolean' ? { kind: 'key', code: event.code, down: event.down } : null;
    case 'text': return typeof event.text === 'string' && event.text.length > 0 && event.text.length <= SCREEN_TEXT_MAX ? { kind: 'text', text: event.text } : null;
    case 'release-all': return { kind: 'release-all' };
    default: return null;
  }
}

function handleScreenMessage(viewer: ScreenViewer, raw: string): void {
  let message: Record<string, unknown>;
  try { message = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
  if (!message || typeof message !== 'object' || screenViewer !== viewer || viewer.closing || viewer.regEpoch !== door.epoch) return;
  viewer.lastHeard = Date.now();
  if (message.t !== 'ping' && message.t !== 'ack' && message.t !== 'rtt') {
    try {
      if (viewer.authCtx) assertLiveWebDevice(viewer.authCtx);
      else assertRegistryContext(authContextFrom(viewer.device, viewer.regEpoch));
    } catch { return; }
  }
  const command = (value: ScreenDoorOut & { kind: 'screen-command' }) => send(value);
  switch (message.t as ScreenWireIn['t']) {
    case 'ping': sendScreenJson(viewer, { t: 'pong' }); return;
    case 'ack': screenAck(viewer, message); return;
    case 'rtt':
      if (typeof message.id === 'number' && Number.isInteger(message.id)) onProbeReply(viewer, message.id);
      return;
    case 'keyframe': beginScreenGeneration(viewer); return;
    case 'flushed': screenFlushed(viewer, message.gen); return;
    case 'select':
      if (typeof message.displayId === 'string' && message.displayId.length <= 64) command({ kind: 'screen-command', session: viewer.session, command: { t: 'select', displayId: message.displayId } });
      return;
    case 'quality':
      if (message.quality === 'original' || message.quality === '1080p' || message.quality === '720p') command({ kind: 'screen-command', session: viewer.session, command: { t: 'quality', quality: message.quality, ...(message.fallback === true ? { fallback: true } : {}) } });
      return;
    case 'input': {
      const event = screenInput(message.event);
      if (!event || message.session !== viewer.session || !Number.isInteger(message.layout) || typeof message.displayId !== 'string' || message.displayId.length > 64) return;
      command({ kind: 'screen-command', session: viewer.session, command: { t: 'input', session: viewer.session, layout: Number(message.layout), displayId: message.displayId, event } });
      return;
    }
    case 'clipboard-get': command({ kind: 'screen-command', session: viewer.session, command: { t: 'clipboard-get' } }); return;
    case 'clipboard-set':
      if (typeof message.text === 'string' && message.text.length <= SCREEN_CLIPBOARD_MAX) command({ kind: 'screen-command', session: viewer.session, command: { t: 'clipboard-set', text: message.text } });
      return;
    default: return;
  }
}

function openScreenViewer(socket: WebSocket, device: DeviceRecord, authCtx?: RegistryAuthContext, web?: { origin: string; originId: number }): void {
  const previous = screenViewer;
  if (previous) {
    // One viewer at a time. Notify and disconnect the previous viewer. The host releases all held input from the old session.
    sendScreenJson(previous, { t: 'kicked', by: device.name });
    closeScreenViewer(previous, SCREEN_CLOSE.taken, 'taken');
  }
  const viewer: ScreenViewer = {
    socket, device, authCtx, ...(web ? { webOrigin: web.origin, webOriginId: web.originId } : {}), session: ++screenSessions, gen: ++screenGens, epoch: 0, regEpoch: door.epoch, phase: 'streaming', flushTimer: null,
    creditsOut: 0, inflightFrames: 0, inflightBytes: 0, configBytes: 0, waitingKey: true, keyPending: false, configMissing: false, sentAny: false,
    sent: [], ackMode: null, base: null, drawShare: 0, awaitDrawShare: false, probeNextAt: 0, probe: null,
    probeStarted: 0, probeOk: 0, probeCancelled: 0, probeLastRtt: null, target: SCREEN_FRAMES, targetAt: 0, drawnWindow: [], drawnRecent: [],
    latency: 0, drops: 0, lastRateReduceAt: 0, rateDeferrals: 0, logDrops: 0, stallBlocks: 0, ignoredAcks: 0, bitrate: SCREEN_RATE.start, lastHeard: Date.now(), ready: false,
    readyTimer: setTimeout(() => {
      if (screenViewer === viewer && !viewer.ready) {
        log(`원격 화면 · ${viewer.device.name}에서 screen-ready가 10초 안에 오지 않아 끊었어.`);
        closeScreenViewer(viewer, SCREEN_CLOSE.notReady, 'not-ready');
      }
    }, 10_000),
    lastFrameAckAt: performance.now(), inflightSinceAt: 0,
    rateTimer: setInterval(() => {
      // Clients ping every 20 s. Disconnect silent peers to release input and locks even if power loss or network failure prevents close.
      if (Date.now() - viewer.lastHeard > SCREEN_SILENCE_MS) { log(`원격 화면 · ${viewer.device.name}에서 ${SCREEN_SILENCE_MS / 1000}초 동안 소식이 없어 끊었어.`); closeScreenViewer(viewer, SCREEN_CLOSE.silent, 'silent'); return; }
      adjustScreenRate(viewer);
      maybeStartProbe(viewer);
      tickScreenProgress(viewer);
    }, 2000),
    logTimer: setInterval(() => { if (screenViewer === viewer) logScreenLine(viewer); }, 5000),
  };
  screenViewer = viewer;
  send({ kind: 'screen-open', session: viewer.session, deviceId: device.id, deviceName: device.name });
  sendScreenJson(viewer, { t: 'hello', state: screenState, session: viewer.session, gen: viewer.gen });
  toCapture({ t: 'bitrate', bps: viewer.bitrate });
  if (screenPort) requestKeyframe(viewer, true);
  socket.on('message', (data, isBinary) => { if (!isBinary) handleScreenMessage(viewer, data.toString()); });
  socket.on('close', () => { if (screenViewer === viewer) closeScreenViewer(viewer, SCREEN_CLOSE.closed, 'closed'); });
  pushStatus();
  log(`원격 화면 · ${device.name}이(가) 보기 시작했어(세션 ${viewer.session}).`);
}

function onScreenDoorMessage(message: ScreenDoorIn): void {
  if (message.kind === 'screen-state') {
    screenState = message.state;
    if (screenViewer) sendScreenJson(screenViewer, { t: 'state', state: message.state });
    return;
  }
  if (message.kind === 'screen-event') {
    const viewer = screenViewer;
    if (viewer && (message.session === null || message.session === viewer.session)) sendScreenJson(viewer, message.message);
    return;
  }
  if (message.kind === 'screen-kick' && screenViewer) {
    sendScreenJson(screenViewer, { t: 'notice', message: message.message, ...(message.i18n ? { i18n: message.i18n } : {}) });
    closeScreenViewer(screenViewer, SCREEN_CLOSE.ended, 'host-ended');
    return;
  }
  if (message.kind === 'screen-ready') {
    const viewer = screenViewer;
    if (!viewer || viewer.session !== message.session || viewer.ready) return;
    if (viewer.readyTimer) { clearTimeout(viewer.readyTimer); viewer.readyTimer = null; }
    viewer.ready = true;
    viewer.lastFrameAckAt = performance.now();
    viewer.inflightSinceAt = 0;
    if (screenPort) requestKeyframe(viewer, true);
    return;
  }
  if (message.kind === 'screen-cleanup-done') finishScreenCleanupWait(message.session);
}

/**
 * Forward calls to main for the same checks as window requests. Stop waiting on app reads after disconnect.
 * Host mutations continue after disconnect. Await actual tracked results for requests with IDs and record them in the receipt ledger.
 * Only gateway routes such as downloads and upload commits call internal: channels.
 */
/** untimed also disables timeouts for calls without IDs so thumbnail generation retains its per-device slot through completion. */
function askMain(device: DeviceRecord, channel: string, args: unknown[], ctx: RegistryAuthContext, client?: AppClient, tracked = false, untimed = false, assignPendingId?: (id: string) => void, onPartial?: (text: string) => void): Promise<unknown> {
  assertRegistryContext(ctx, { allowInternalRead: device.id === DOOR_DEVICE.id });
  guardRuntimeFeature(channel);
  const id = randomUUID();
  const requestInstanceId = randomUUID();
  const preserveResult = tracked || channel === 'internal:commit-upload';
  if (tracked && [...pendingApp.values()].filter(item => item.tracked && item.deviceId === device.id).length >= TRACKED_MAX) {
    return Promise.reject(refuseWire(429, 'throttled', wire('wireDoor.refuse.busyPrevious'), '연결한 컴퓨터가 앞 요청들을 아직 처리하고 있어. 잠시 뒤 다시 해 줘.', { retryAfter: 10 }));
  }
  return new Promise((resolve, reject) => {
    const timer = tracked || untimed ? null : setTimeout(() => {
      const item = pendingApp.get(id);
      if (!item || item.execution === 'settled' || item.execution === 'host-accepted') return;
      item.execution = 'settled';
      pendingApp.delete(id);
      clearPendingAppTimer(item);
      reject(refuseWire(504, 'internal', wire('wireDoor.refuse.responseSlow'), '연결한 컴퓨터 응답이 늦어지고 있어.'));
    }, 330_000);
    pendingApp.set(id, {
      client, tracked, preserveResult, deviceId: device.id, id, ctx, doorInstanceId, requestInstanceId,
      execution: 'queued', delivery: client && !client.stale && client.regEpoch === ctx.registryEpoch ? 'live' : 'stale',
      resolve, reject, timer, ...(onPartial ? { onPartial } : {}),
    });
    assignPendingId?.(id);
    assertRegistryContext(ctx, { allowInternalRead: device.id === DOOR_DEVICE.id });
    const item = pendingApp.get(id)!;
    item.execution = 'sent';
    send({ kind: 'app-request', id, deviceId: device.id, permission: device.permission, deviceName: device.name, deviceKind: device.kind, channel, args,
      registryEpoch: ctx.registryEpoch, doorInstanceId, requestInstanceId, keyHash: ctx.keyHash, ...(ctx.webTrusted ? { webTrusted: true } : {}),
      ...(client ? { connectionId: client.connectionId } : {}),
      ...((client ? tempVisibleClient(client) : TEMP_HTTP_CHANNELS.has(channel) && tempVisibleDevice(device.id)) ? { tempVisible: true as const } : {}) });
  });
}

async function handleAppMessage(client: AppClient, raw: string): Promise<void> {
  if (client.stale || client.regEpoch !== door.epoch || !appClients.has(client)) return;
  let message: { t?: unknown; id?: unknown; channel?: unknown; args?: unknown; requestId?: unknown; ids?: unknown; since?: unknown };
  try { message = JSON.parse(raw); } catch { return; }
  if (message.t === 'ping') { client.socket.send(JSON.stringify({ t: 'pong' })); return; }
  const id = typeof message.id === 'string' ? message.id.slice(0, 80) : '';
  if (!id) return;
  const deferred: Array<() => void> = [];
  const deferUntilReplied = (task: () => void) => {
    deferred.push(task);
    replyPendingClients.set(client, (replyPendingClients.get(client) ?? 0) + 1);
  };
  // Apply the phone withoutMemoryExpiry projection only to shared memory results for legacy clients. Skip unrelated replies and events.
  // Project before recording receipts in call below so original, lookup and retry results match.
  let oldMemoryCall = false;
  const answer = (sent: Receipt['result']) => {
    if (client.stale || client.regEpoch !== door.epoch || !appClients.has(client)) return;
    if (client.socket.readyState !== WebSocket.OPEN) return;
    const text = forClient(client, JSON.stringify({ t: 'reply', id, ...(sent ?? { ok: false, error: { code: 'internal', message: '결과를 확인하지 못했어.', i18n: wire('wireDoor.refuse.resultUnconfirmed') } }) }));
    const parts = client.replyParts ? replyParts(id, text) : null;
    const send = () => { if (parts) { for (const part of parts) client.socket.send(part); } else client.socket.send(text); };
    if (message.channel !== 'lair:file-thumbnail' || typeof sent?.value !== 'string') { send(); return; }
    // A thumbnail waits for the backlog to drain so change notices keep flowing. Answering null would be remembered as "no picture".
    const bytes = parts ? parts.reduce((total, part) => total + Buffer.byteLength(part), 0) : Buffer.byteLength(text);
    const sendWhenRoom = () => {
      if (client.stale || client.socket.readyState !== WebSocket.OPEN) return;
      const queued = client.socket.bufferedAmount;
      if (queued > 0 && queued + bytes >= APP_BUFFER_MAX) setTimeout(sendWhenRoom, 100);
      else send();
    };
    sendWhenRoom();
  };
  try {
    const ctx = client.authCtx;
    let device: DeviceRecord;
    try { device = door.check(ctx); }
    catch (error) {
      answer({ ok: false, error: errorShape(error) });
      if (error instanceof Refusal) {
        if (error.code === 'device-revoked' && !replyPendingClients.has(client)) client.socket.close(4001, 'revoked');
        if (error.code === 'not-registered') client.socket.close(4001, 'rekeyed');
      }
      return;
    }
    if (message.t === 'status') { answer({ ok: true, value: receiptStatus(device.id, message.ids, message.since) }); return; }
    if (message.t !== 'call' || typeof message.channel !== 'string') { answer({ ok: false, error: { code: 'invalid-args', message: '요청 모양이 틀려.', i18n: wire('wireDoor.refuse.requestShapeInvalid') } }); return; }
    const channel = message.channel;
    const args = Array.isArray(message.args) ? message.args : [];
    oldMemoryCall = channel === 'lair:common-memory' && !client.memoryExpiry;
    // Older clients may show expired memories as active. Reject edits, moves and deletions as missing to trigger a refresh.
    if (oldMemoryCall && args[0] !== null && typeof args[0] === 'object') args[0] = { ...(args[0] as Record<string, unknown>), liveOnly: true };
    if (channel.startsWith('internal:')) { answer({ ok: false, error: { code: 'unknown-action', message: '연결한 컴퓨터가 모르는 창구야.', i18n: wire('wireDoor.refuse.unknownChannel') } }); return; }
    const tracked = typeof message.requestId === 'string';
    // Legacy desktop and web clients infer membership from paths and may disagree with the host. Restrict them to reads and prompt an update. Phones use another path.
    if (!client.sessionProject && channelGroup(channel, args) === 'change') {
      throw refuseWire(426, 'version-mismatch', wire('wireDoor.refuse.hostAppNewer'), '연결한 컴퓨터의 Lair 앱이 새 버전이야. 이 앱을 갱신해 줘. 갱신하기 전에는 보기만 할 수 있어.');
    }
    // Override client claims with gateway-determined lack of elicitation support. The backend checks the actual approval kind.
    if (channel === 'lair:request') {
      const asked = args[0] as { kind?: unknown; noElicitation?: unknown; noApprovalMode?: unknown; } | null;
      // Only gateway upload commits with purpose board or source can add board images or source files. Reject equivalent device app requests.
      if (asked !== null && typeof asked === 'object' && (asked.kind === 'board-add-image' || asked.kind === 'board-add-clip' || asked.kind === 'source-add-upload')) {
        throw refuseWire(404, 'unknown-action', wire('wireDoor.refuse.unknownChannel'), '연결한 컴퓨터가 모르는 창구야.');
      }
      // Reject older desktop and web delegation policy saves that could erase default delegation accounts. Phones use another path.
      if (!client.roleTargets && asked !== null && typeof asked === 'object' && (asked as { kind?: unknown }).kind === 'set-role-policy') {
        throw refuseWire(426, 'version-mismatch', wire('wireWork.request.roleTargetsOld'), '위임 정책을 저장하려면 연결한 앱을 새 버전으로 갱신해 주십시오.');
      }
      if (!client.delegationAccounts && asked !== null && typeof asked === 'object' && (asked as { kind?: unknown }).kind === 'set-role-policy') {
        throw refuseWire(426, 'version-mismatch', wire('wireWork.request.delegationAccountsOld'), '이 연결 앱은 대표 위임 계정을 모르는 옛 버전이라 위임 정책을 저장할 수 없습니다. 앱을 새 버전으로 갱신해 주십시오.');
      }
      // Default omitted locations to here for legacy clients to keep new sessions in the current folder.
      if (!client.chatFolder && asked !== null && typeof asked === 'object' && (asked as { kind?: unknown }).kind === 'create-session' && (asked as { place?: unknown }).place === undefined) {
        (asked as { place?: unknown }).place = 'here';
      }
      if (asked !== null && typeof asked === 'object' && asked.kind === 'respond-approval') {
        // Reject responses from clients unable to see app action approvals.
        const approvalId = (asked as { approvalId?: unknown }).approvalId;
        // Stored IDs cover only hidden types (all without v1, plan and chain without v2), so checking the ID suffices.
        if (typeof approvalId === 'string' && client.hiddenAppApprovals?.has(approvalId)) {
          throw refuseWire(426, 'version-mismatch', wire('wireDoor.refuse.hostAppNewer'), '이 승인은 이 컴퓨터나 데스크톱 앱에서 확인해 줘. 연결한 앱이 옛 버전이라 앱 기능 승인을 받지 못해.');
        }
        // Block reconnects that know an ID before receiving the card. Unless v2 is advertised, compare actual approval kind with flags.
        const askedTurnId = (asked as { turnId?: unknown }).turnId;
        const askedSessionId = (asked as { sessionId?: unknown }).sessionId;
        if (!client.appActionsV2 && typeof approvalId === 'string' && typeof askedTurnId === 'string' && typeof askedSessionId === 'string') {
          const [turn] = await readBackend<Array<{ approvals?: Array<{ id: string; kind?: string; appAction?: { action?: string } }> }>>({ kind: 'session-turns', sessionId: askedSessionId, turnIds: [askedTurnId] });
          const actual = turn?.approvals?.find(item => item.id === approvalId);
          const action = actual?.appAction?.action;
          if (actual?.kind === 'app-action' && (!client.appActions || action === 'plan' || action === 'chain.continue')) {
            throw refuseWire(426, 'version-mismatch', wire('wireDoor.refuse.hostAppNewer'), '이 승인은 이 컴퓨터나 데스크톱 앱에서 확인해 줘. 연결한 앱이 옛 버전이라 앱 기능 승인을 받지 못해.');
          }
        }
        if (client.elicitation) delete asked.noElicitation; else asked.noElicitation = true;
      }
      // Mark missing approval mode support only for start and handoff requests, overriding client values. The backend enforces session approval mode.
      if (asked !== null && typeof asked === 'object' && typeof asked.kind === 'string'
        && ['send', 'repeat-turn', 'queue-send', 'queue-resume', 'recovery-now', 'continue-with-account'].includes(asked.kind)) {
        if (client.approvalMode) delete asked.noApprovalMode; else asked.noApprovalMode = true;
      }
    }
    const run = async () => {
      const request = args[0] as SystemResourcesRequest | null | undefined;
      if (channel === 'lair:request' && request?.kind === 'system-resources') return readPeerResources(client.socket, request, next => askMain(device, channel, [next], ctx, client, tracked));
      if (channel === 'lair:file-media' && client.kind === 'webtrusted' && args[0] !== undefined) {
        const value = await askMain(device, channel, args, ctx, client, tracked) as { media?: unknown } | null;
        if (value && typeof value.media === 'string') {
          const token = randomUUID();
          webMediaTokens.set(token, { deviceId: device.id, keyHash: ctx.keyHash, registryEpoch: ctx.registryEpoch, target: args[0], media: value.media,
            expiresAt: Date.now() + WEB_GRANT_MS });
          while (webMediaTokens.size > 512) {
            const first = webMediaTokens.keys().next().value;
            if (first === undefined) break;
            webMediaTokens.delete(first);
          }
        }
        return value;
      }
      if (channel === 'lair:file-canvas' && client.kind === 'webtrusted' && client.webOrigin) {
        const value = await askMain(device, channel, args, ctx, client, tracked) as { canvasId?: unknown; entry?: unknown } | null;
        const canvasId = typeof value?.canvasId === 'string' && /^[0-9a-f-]{36}$/i.test(value.canvasId) ? value.canvasId.toLowerCase() : '';
        if (canvasId) return { ...value, grant: issueWebCanvasGrant(device, ctx, client.webOrigin, canvasId) };
        return value;
      }
      if (channel === 'lair:file-thumbnail') {
        // A longer data URL backs up the socket past the broadcastApp cutoff and drops change events. The screen offers the file instead.
        const value = await askMain(device, channel, args, ctx, client, tracked);
        return typeof value === 'string' && value.length >= APP_BUFFER_MAX ? null : value;
      }
      if (channel === 'lair:terminal-list') await Promise.all(terminalOpening.values());
      return channel.startsWith('door:') ? runDoorAction(device, channel.slice(5), args[0], ctx, deferUntilReplied) : askMain(device, channel, args, ctx, client, tracked);
    };
    const call = oldMemoryCall ? () => run().then(value => value ? withoutMemoryExpiry(value as CommonMemoryResult) : value) : run;
    const answered = typeof message.requestId === 'string' ? once(device.id, uuid(message.requestId), JSON.stringify([channel, args]), call)
      : call().then(value => ({ ok: true, value }), error => ({ ok: false, error: errorShape(error) }));
    // Engine terminals are asked for by session, not by an ID another window could already hold.
    if (channel === 'lair:terminal-create' && (args[1] as { sessionId?: unknown } | null)?.sessionId === undefined) holdTerminal(args[0], answered);
    answer(await answered);
  } catch (error) {
    answer({ ok: false, error: errorShape(error) });
  } finally {
    // Run post-reply actions such as self-revocation disconnects even after error replies.
    if (deferred.length > 0) {
      const left = (replyPendingClients.get(client) ?? 0) - deferred.length;
      if (left > 0) replyPendingClients.set(client, left);
      else replyPendingClients.delete(client);
      for (const task of deferred) task();
    }
  }
}

// ---------------------------------------------------------------------------
// Phone runtime reads, actions, events and notifications
// ---------------------------------------------------------------------------

/** Main establishes the direct runtime read channel at gateway startup. */
let backendPort: DoorPort | null = null;
const backendPending = new Map<string, { text: boolean; resolve: (value: unknown) => void; reject: (error: unknown) => void; timer: NodeJS.Timeout }>();

function setBackendPort(next: DoorPort): void {
  const previous = backendPort;
  backendPort = next;
  if (previous) { try { previous.close(); } catch { /* Already closed */ } }
  next.onMessage(data => {
    const message = data as { id?: unknown; json?: unknown; value?: unknown; error?: unknown; code?: unknown; i18n?: unknown } | null;
    const pending = typeof message?.id === 'string' ? backendPending.get(message.id) : undefined;
    if (!pending) return;
    backendPending.delete(message!.id as string);
    clearTimeout(pending.timer);
    if (typeof message!.error === 'string') {
      // Runtime codes may be OS errors. Return contract codes and generic messages, retaining original English text and host paths only in host logs.
      const shaped = deviceRefusal(message!.code, message!.error, undefined, message!.i18n);
      if (typeof message!.code === 'string' && message!.code !== shaped.code) log(`실행부 읽기 오류를 약속 코드로 바꿈 · ${message!.code} → ${shaped.code} · ${message!.error.split('\n')[0].slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`);
      pending.reject(new Refusal(statusFor(shaped.code), shaped.code, shaped.message, undefined, shaped.i18n));
    } else if (pending.text) {
      try {
        const json = typeof message!.json === 'string' ? message!.json : JSON.stringify(message!.value);
        if (json === undefined) throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '결과를 확인하지 못했어.');
        pending.resolve(json);
      } catch (error) { pending.reject(error); }
    } else pending.resolve(message!.value);
  });
  next.onClose(() => {
    if (backendPort !== next) return;
    backendPort = null;
    for (const [id, pending] of backendPending) { clearTimeout(pending.timer); backendPending.delete(id); pending.reject(refuseWire(503, 'internal', wire('wireDoor.refuse.runnerNotConnected'), '연결한 컴퓨터의 실행부와 이어지지 않았어.')); }
  });
  next.start();
}

function readBackendText(request: Record<string, unknown>, ctx?: RegistryAuthContext): Promise<string> {
  return readBackend<string>(request, ctx, true);
}

function readBackend<T>(request: Record<string, unknown>, ctx?: RegistryAuthContext, text = false): Promise<T> {
  const target = backendPort;
  if (!target) return Promise.reject(refuseWire(503, 'internal', wire('wireDoor.refuse.runnerNotConnectedYet'), '연결한 컴퓨터의 실행부와 아직 이어지지 않았어. 잠시 뒤 다시 해 줘.'));
  const id = randomUUID();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { backendPending.delete(id); reject(refuseWire(504, 'internal', wire('wireDoor.refuse.responseSlow'), '연결한 컴퓨터 응답이 늦어지고 있어.')); }, 30_000);
    backendPending.set(id, { text, resolve: value => resolve(value as T), reject, timer });
    if (ctx) assertRegistryContext(ctx, { allowInternalRead: isInternalReadContext(ctx) });
    target.postMessage(text ? { id, request, json: true } : { id, request });
  });
}

function pushEnabled(): boolean { return settings?.push?.enabled !== false; }

function restoreToldPath() { return join(dataDir, 'remote', 'restore-told.json'); }
let restoreTold: { at: string; devices: string[] } | null = null;

/** Check local user presence with a 1 s timeout instead of askMain's longer limit. Discard mismatched generations and return null on failure or timeout. */
let presenceSeq = 0;
function askPcPresence(): Promise<{ windowInFront: boolean; locked: boolean; idleSeconds: number; observedAt: number } | null> {
  const seq = ++presenceSeq;
  return new Promise(resolve => {
    let pendingId = '';
    let settled = false;
    const finish = (value: { windowInFront: boolean; locked: boolean; idleSeconds: number; observedAt: number } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!value && pendingId) { const item = pendingApp.get(pendingId); if (item) { clearPendingAppTimer(item); pendingApp.delete(pendingId); } }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 1000);
    askMain(DOOR_DEVICE, 'remote:pc-presence', [seq], DOOR_INTERNAL_READ_CTX, undefined, false, true, id => { pendingId = id; }).then(raw => {
      const answer = raw as { seq?: unknown; windowInFront?: unknown; locked?: unknown; idleSeconds?: unknown; observedAt?: unknown } | null;
      // Discard replies with a different generation or observations older than 1.5 s.
      if (!answer || answer.seq !== seq || typeof answer.windowInFront !== 'boolean' || typeof answer.locked !== 'boolean' || typeof answer.idleSeconds !== 'number'
        || typeof answer.observedAt !== 'number' || Math.abs(Date.now() - answer.observedAt) > 1500) { finish(null); return; }
      finish({ windowInFront: answer.windowInFront, locked: answer.locked, idleSeconds: answer.idleSeconds, observedAt: answer.observedAt });
    }, () => finish(null));
  });
}

const pushes = createPush({
  log, dataDir: () => dataDir, hostId: () => settings.hostId, enabled: pushEnabled, registryEpoch: () => door.epoch,
  registryReset: () => Boolean(door.phase),
  assertRegistryContext: ctx => assertRegistryContext(ctx),
  deviceBinding: deviceId => {
    const device = door.devices.find(item => item.id === deviceId);
    if (!device) return null;
    return { keyHash: device.keyHash, revoked: Boolean(device.revokedAt) };
  },
  phones: () => door.devices.filter(item => !item.revokedAt && item.kind === 'phone').map(item => item.id),
  activeDevices: () => phoneEvents.activeDevices(),
  pcState: () => askPcPresence(),
  pending: async (target, kind) => {
    const { sessionId, ...rest } = target;
    return await readBackend<{ pending: boolean; stateAt?: string }>({ kind: 'attention-pending', sessionId, query: { kind, ...rest } });
  },
  attention: async () => (await readBackend<RemoteMeta>({ kind: 'remote-meta' })).attention,
  // Read only this turn via session-turns without changing session fields.
  turnText: async (sessionId, turnId) => {
    const [turn] = await readBackend<Array<{ reply?: string; error?: string; errorI18n?: unknown }>>({ kind: 'session-turns', sessionId, turnIds: [turnId] });
    return turn ? { reply: turn.reply, error: turn.error, errorI18n: turn.errorI18n } : null;
  },
  // Progress push reads only the latest turn via the existing channel.
  progressOpen: sessionId => readBackend({ kind: 'remote-open', sessionId, turnLimit: 1 }),
});

const phoneEvents: PhoneEvents = new PhoneEvents({
  log,
  readText: readBackendText,
  registryEpoch: () => door.epoch,
  assertRegistryContext: ctx => assertRegistryContext(ctx),
  terminalPost: message => { if (!terminalPort) return false; terminalPort.postMessage(message); return true; },
  deviceNow: deviceId => door.devices.find(item => item.id === deviceId) ?? null,
  terminalList: async ctx => {
    assertRegistryContext(ctx, { allowInternalRead: isInternalReadContext(ctx) });
    const [list, status] = await Promise.all([
      askMain(DOOR_DEVICE, 'lair:terminal-list', [], DOOR_INTERNAL_READ_CTX) as Promise<Array<Record<string, unknown>>>,
      askMain(DOOR_DEVICE, 'lair:terminal-status', [], DOOR_INTERNAL_READ_CTX).catch(() => []) as Promise<Array<{ id: string; program: string; busy: boolean | null }>>,
    ]);
    assertRegistryContext(ctx, { allowInternalRead: isInternalReadContext(ctx) });
    const busy = new Map(status.map(item => [item.id, item]));
    return list.map(item => {
      const out: Record<string, unknown> = { terminalId: item.id, kind: item.kind, label: item.label, cwd: item.cwd, state: item.state, cols: item.cols, rows: item.rows,
        summary: `${item.label} · ${item.state === 'ended' ? '끝남' : '실행 중'}` };
      if (item.sessionId) out.sessionId = item.sessionId;
      if (item.engine) out.engine = item.engine;
      if (item.shellId) out.shellId = item.shellId;
      if (typeof item.exitCode === 'number') out.exitCode = item.exitCode;
      const state = busy.get(String(item.id));
      if (state) { out.program = state.program; out.busy = state.busy; }
      return out;
    });
  },
  lastRestore: async () => await askMain(DOOR_DEVICE, 'remote:last-restore', [], DOOR_INTERNAL_READ_CTX) as { ok: boolean; message: string; messageI18n?: WireText; at: string } | null,
  firstRestoreNotice: (deviceId, at) => {
    // Persist delivery to report restore results only once per device across gateway restarts.
    if (!restoreTold) { try { restoreTold = JSON.parse(readFileSync(restoreToldPath(), 'utf8')) as { at: string; devices: string[] }; } catch { restoreTold = { at: '', devices: [] }; } }
    if (restoreTold!.at !== at) restoreTold = { at, devices: [] };
    if (restoreTold!.devices.includes(deviceId)) return false;
    restoreTold!.devices.push(deviceId);
    void writeFile(restoreToldPath(), JSON.stringify(restoreTold), { mode: 0o600 }).catch(() => undefined);
    return true;
  },
  connectionClosed: deviceId => { void pushes.connectionClosed(deviceId); },
  terminalInput: (device, ctx, terminalId) => {
    void (async () => {
      const list = await askMain(DOOR_DEVICE, 'lair:terminal-list', [], DOOR_INTERNAL_READ_CTX) as Array<{ id?: unknown; sessionId?: unknown }>;
      const item = list.find(entry => entry.id === terminalId);
      if (typeof item?.sessionId === 'string') await pushes.participate(device.id, ctx.keyHash, item.sessionId);
    })().catch(() => undefined);
  },
  transitioning: () => transition,
});

/**
 * Engine terminal notifications target { sessionId, terminal: true }. approval means waiting for approval, result awaits more input and ended means CLI exit.
 * The runtime reports transitions directly. Skip list rereads even without connected phones.
 */
function terminalPush(value: unknown): void {
  const event = value as { sessionId?: unknown; title?: unknown; before?: unknown; after?: unknown } | undefined;
  if (!event || typeof event.sessionId !== 'string' || typeof event.after !== 'string') return;
  const kind = event.after === 'asking' ? 'approval' : event.after === 'waiting' && event.before === 'working' ? 'result' : event.after === 'ended' ? 'ended' : '';
  if (kind) void pushes.notify(kind, { sessionId: event.sessionId, terminal: true }, typeof event.title === 'string' ? event.title : '');
}

const phone = createPhone({
  log,
  readText: readBackendText,
  askMain: (device, channel, args, tracked) => askMain(device, channel, args, authContextFrom(device), undefined, tracked === true),
  read: (request, ctx) => readBackend(request, ctx),
  authContext: device => authContextFrom(device),
  assertRegistryContext: ctx => assertRegistryContext(ctx),
  runDoorAction,
  once: (deviceId, requestId, content, run, keepOffDisk) => once(deviceId, requestId, content, run, keepOffDisk) as ReturnType<Parameters<typeof createPhone>[0]['once']>,
  receiptStatus: (deviceId, ids, since) => receiptStatus(deviceId, ids, since) as ReturnType<Parameters<typeof createPhone>[0]['receiptStatus']>,
  notice: text => send({ kind: 'remote-notice', text }),
  events: phoneEvents,
  push: {
    set: (device, token, includeTitle, ctx, security, prefs, language) => pushes.set(device.id, ctx.keyHash, token, includeTitle, security === true, ctx, prefs, language),
    participated: (device, ctx, sessionId) => pushes.participate(device.id, ctx.keyHash, sessionId),
    sessionDeleted: sessionId => pushes.forgetSession(sessionId),
    test: (device, ctx) => pushes.test(device.id, ctx),
    enabled: pushEnabled,
  },
  seen: deviceId => { const item = seen[deviceId]; return item ? { lastSeenAt: item.lastSeenAt, lastTunnel: item.lastTunnel } : undefined; },
  devices: () => [...door.devices],
});

/** Open phone events. Expect pings every 25 s and disconnect after over 75 s of silence. */
function openPhoneEvents(ws: WebSocket, device: DeviceRecord, tunnel: Tunnel, contract = 1, structured = false, recordScope = false, more: { elicitation: boolean; browser: boolean } = { elicitation: false, browser: false }): void {
  const conn: EventConn = phoneEvents.open(ws, device, authContextFrom(device), contract, structured, recordScope, more);
  const openedEpoch = door.epoch;
  noteConnections();
  const watchdog = setInterval(() => { if (Date.now() - conn.lastPing > CONNECTED_FRESH_MS) ws.terminate(); }, 30_000);
  ws.on('message', data => { touch(device.id, tunnel); void phoneEvents.message(conn, data.toString()); });
  ws.on('close', () => {
    clearInterval(watchdog);
    phoneEvents.close(conn);
    noteConnections();
  });
  ws.on('error', () => undefined);
}

/** Translate main-process app events for desktop clients into phone events. */
function feedPhone(channel: string, args: unknown[], deviceId?: string, exceptDeviceId?: string): void {
  if (channel === 'lair:changed') {
    if (args[2] === 'pane-sets') return phoneEvents.paneSetsChanged(); // Notify phones separately of pane set changes, bypassing ordinary changed events and progress push.
    phoneEvents.changed(typeof args[0] === 'string' ? args[0] : null, args[2] === 'settings');
    if (typeof args[0] === 'string') pushes.progress(args[0]); // Skip progress push when no devices enable it.
  } else if (channel === 'lair:draft-changed' && typeof args[0] === 'string') phoneEvents.draftChanged(args[0], args[1] as Draft, exceptDeviceId);
  else if (channel === 'lair:attention') {
    phoneEvents.attentionSignal();
    const event = args[0] as (AttentionEvent & { temporary?: true }) | undefined;
    if (event?.temporary === true) return;
    if (event?.sessionId) void pushes.attention(event, false);
  } else if (channel === 'remote:attention-count') phoneEvents.attentionSignal();
  else if (channel === 'lair:error') {
    const text = String(args[0] ?? '');
    const i18n = isWireText(args[2]) ? { i18n: args[2] } : {};
    if (args[1] === true) phoneEvents.broadcast('app.status', { available: false, reason: text, ...(i18n.i18n ? { reasonI18n: i18n.i18n } : {}) });
    else phoneEvents.broadcast('app.notice', { message: text, ...i18n });
  } else if (channel === 'remote:restarting') {
    const reason = (args[0] as { reason?: unknown } | undefined)?.reason === 'restore' ? 'restore' : 'restart';
    phoneEvents.broadcast('app.restarting', { reason });
  } else if (channel === 'remote:speech-status' && args[0] && typeof args[0] === 'object') phoneEvents.dictation(args[0] as Record<string, unknown>);
  else if (channel === 'lair:workspace-changed' && deviceId) phoneEvents.filesChanged(deviceId, args[0] === true);
  else if (channel === 'remote:terminals-changed') phoneEvents.terminalsChanged();
  // Send note and capture board changes to connected phones except the originating device.
  else if (channel === 'lair:notes-changed' && args[0] !== null && typeof args[0] === 'object') phoneEvents.panelChanged('notes.changed', args[0] as Record<string, unknown>, exceptDeviceId);
  else if (channel === 'lair:boards-changed' && args[0] !== null && typeof args[0] === 'object') phoneEvents.panelChanged('boards.changed', args[0] as Record<string, unknown>, exceptDeviceId);
}

// ---------------------------------------------------------------------------
// File reads, downloads and resumable uploads
// ---------------------------------------------------------------------------

const FILE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', svg: 'image/svg+xml',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  json: 'application/json',
};

function contentType(name: string, media: string | null): string {
  const known = FILE_TYPES[extname(name).slice(1).toLowerCase()];
  // media comes from the file header. An extension of another family does not override it.
  const fallback = media === 'pdf' ? 'application/pdf' : media === 'video' ? 'video/mp4' : media === 'audio' ? 'audio/mpeg' : undefined;
  if (known && (!fallback || known.split('/')[0] === fallback.split('/')[0] && (media !== 'pdf' || known === fallback))) return known;
  return fallback ?? 'application/octet-stream';
}

/** headers adds or overrides 200/206 headers such as web canvas isolation. cache sets Cache-Control for versioned board videos only and defaults to no-store. */
interface ByteSource { path: string; size: number; modified: string | null; type: string; download?: string; sandbox?: boolean; file?: string; headers?: Record<string, string>; cache?: string }
/** streamFile takes ownership of the caller's open handle and stat information without reopening. */
interface OpenedFile { handle: FileHandle; info: BigIntStats }

/**
 * Stream file ranges (200, 206 or 416) with host media checks. Reject links and changes in size or modification time.
 * Use size and modification time as ETag so resumed downloads detect changes.
 */
async function streamFile(request: IncomingMessage, response: ServerResponse, source: ByteSource, ctx: RegistryAuthContext, inflight = beginHttpInflight(response, ctx), opened?: OpenedFile): Promise<void> {
  if (!opened) guardRegistryHttp(ctx, inflight); // Validate transferred handles inside try to guarantee closure.
  const handle = opened?.handle ?? await openFile(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) {
    prioritizeHttpRegistryError(ctx, inflight, refuseWire(404, 'not-found', wire('wireDoor.refuse.fileNotFound'), '파일을 찾지 못했어.'));
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.fileNotFound'), '파일을 찾지 못했어.');
  }
  let handleOwned = true;
  try {
    guardRegistryHttp(ctx, inflight);
    const info = opened?.info ?? await handle.stat({ bigint: true });
    guardRegistryHttp(ctx, inflight);
    // Match reopened handles to runtime-provided device and inode numbers to prevent parent directory substitution.
    // Avoid path-wide link checks that would block data directories under system symlinks such as /tmp.
    const sameFile = source.file === undefined || source.file === `${info.dev}:${info.ino}`;
    if (!info.isFile() || Number(info.size) !== source.size || (source.modified !== null && String(info.mtimeNs) !== source.modified) || !sameFile) {
      prioritizeHttpRegistryError(ctx, inflight, refuseWire(404, 'not-found', wire('wireDoor.refuse.fileChanged'), '파일이 바뀌었어. 다시 열어 줘.'));
      throw refuseWire(404, 'not-found', wire('wireDoor.refuse.fileChanged'), '파일이 바뀌었어. 다시 열어 줘.');
    }
    const size = source.size;
    const tag = `"${size}-${String(info.mtimeNs)}"`;
    const header = typeof request.headers.range === 'string' ? request.headers.range.trim() : '';
    const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header) : null;
    const ifRange = request.headers['if-range'];
    // Send the entire file on If-Range mismatch (RFC 9110 13.1.5). Ignore malformed Range.
    const ranged = Boolean(match) && (typeof ifRange !== 'string' || ifRange === tag);
    let start = 0;
    let end = size - 1;
    if (ranged && match) {
      if (match[1] === '') start = Math.max(0, size - Number(match[2] || 0));
      else { start = Number(match[1]); if (match[2] !== '') end = Math.min(Number(match[2]), size - 1); }
      if ((match[1] === '' && !Number(match[2] || 0)) || !(start <= end) || start >= size) {
        guardRegistryHttp(ctx, inflight);
        inflight.headersSent = true;
        response.writeHead(416, { 'content-range': `bytes */${size}`, 'cache-control': 'no-store', ...source.headers });
        response.end();
        return;
      }
    }
    const headers: Record<string, string> = { 'content-type': source.type, 'accept-ranges': 'bytes', 'cache-control': source.cache ?? 'no-store', etag: tag,
      'x-content-type-options': 'nosniff', 'content-length': String(size ? end - start + 1 : 0) };
    // Block scripts on the gateway origin even for SVG documents. Canvas scripts run only in opaque origin isolation.
    if (source.sandbox) headers['content-security-policy'] = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; object-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts allow-forms";
    else if (source.type === 'image/svg+xml') headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    if (source.download) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(source.download)}`;
    if (ranged) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    if (source.headers) Object.assign(headers, source.headers);
    guardRegistryHttp(ctx, inflight);
    inflight.headersSent = true;
    response.writeHead(ranged ? 206 : 200, headers);
    if (request.method === 'HEAD' || !size) {
      response.end();
      return;
    }
    let stream: Readable;
    try {
      stream = handle.createReadStream({ start, end, autoClose: true });
    } catch (streamError) {
      if (inflight.response.headersSent || inflight.headersSent) {
        abortHttpInflightEntry(inflight);
        return;
      }
      throw streamError;
    }
    handleOwned = false;
    inflight.stream = stream;
    stream.on('error', () => { if (!inflight.cancelled) abortHttpInflightEntry(inflight); });
    stream.pipe(response);
  } catch (error) {
    if (error instanceof HttpInflightAbort) return;
    if (inflight.response.headersSent || inflight.headersSent) {
      abortHttpInflightEntry(inflight);
      return;
    }
    prioritizeHttpRegistryError(ctx, inflight, error);
    throw error;
  } finally {
    if (handleOwned) await handle.close().catch(() => undefined);
  }
}

function fileTargetOf(url: URL): unknown {
  const raw = url.searchParams.get('t') ?? '';
  if (!raw || raw.length > 12_000 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.fileTargetInvalid'), '파일 대상이 올바르지 않아.');
  try { return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); }
  catch { throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.fileTargetInvalid'), '파일 대상이 올바르지 않아.'); }
}

/** GET /lair/file?t=target repeats host preview path checks on every request. */
async function handleFile(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, url: URL, auth?: { device: DeviceRecord; ctx: RegistryAuthContext }): Promise<void> {
  const { device, ctx } = auth ?? await authenticate(tunnel, request, true);
  const inflight = beginHttpInflight(response, ctx);
  const target = fileTargetOf(url);
  let source: { path?: unknown; size?: unknown; modified?: unknown; media?: unknown; file?: unknown } | null;
  try {
    guardRegistryHttp(ctx, inflight);
    source = await askMain(device, 'internal:file-source', [target], ctx) as typeof source;
    guardRegistryHttp(ctx, inflight);
  }
  catch (error) {
    if (error instanceof HttpInflightAbort) return;
    prioritizeHttpRegistryError(ctx, inflight, error);
    if (error instanceof Refusal && error.code !== 'rejected') throw error;
    throw new Refusal(404, 'not-found', error instanceof Error ? error.message : '파일을 찾지 못했어.', undefined, wireOf(error) ?? (error instanceof Error ? undefined : wire('wireDoor.refuse.fileNotFound')));
  }
  ensureHttpInflightActive(inflight);
  if (!source || typeof source.path !== 'string' || !Number.isSafeInteger(source.size) || typeof source.modified !== 'string') {
    guardRegistryHttp(ctx, inflight);
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.fileNotFound'), '파일을 찾지 못했어.');
  }
  await streamFile(request, response, { path: source.path, size: source.size as number, modified: source.modified,
    type: contentType(source.path, typeof source.media === 'string' ? source.media : null), ...(typeof source.file === 'string' ? { file: source.file } : {}) }, ctx, inflight);
}

/**
 * GET /lair/thumb?t=target&w=width uses host file browser thumbnail checks and recency cache. Return 204 when absent.
 * Accept width for compatibility. The host fixes thumbnail dimensions.
 */
/**
 * GET /lair/thumb checks file visibility like a download on every request. Return 204 if validation or generation fails.
 * Cache up to 256 MiB of thumbnails on gateway disk. Only new generation enters the per-device heavy read queue.
 * Return no thumbnail after 5 s. Main generates thumbnails because only it has OS thumbnail support.
 */
async function handleThumb(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, url: URL, auth?: { device: DeviceRecord; ctx: RegistryAuthContext }): Promise<void> {
  const { device, ctx } = auth ?? await authenticate(tunnel, request, true);
  const inflight = beginHttpInflight(response, ctx);
  const target = fileTargetOf(url);
  type ThumbLookup = { type: string; bytes: Buffer } | null | typeof THUMB_STALE;
  const none = () => {
    if (inflight.cancelled || response.headersSent || response.destroyed) return;
    guardRegistryHttp(ctx, inflight);
    inflight.headersSent = true;
    response.writeHead(204, { 'cache-control': 'no-store' });
    response.end();
  };
  guardRegistryHttp(ctx, inflight);
  let source: { path?: unknown; size?: unknown; modified?: unknown; media?: unknown } | null;
  try {
    source = await askMain(device, 'internal:file-source', [target], ctx) as typeof source;
    guardRegistryHttp(ctx, inflight);
  } catch (error) {
    if (error instanceof HttpInflightAbort) return;
    prioritizeHttpRegistryError(ctx, inflight, error);
    if (error instanceof Refusal && error.code !== 'rejected') throw error;
    none();
    return;
  }
  ensureHttpInflightActive(inflight);
  if (!source || typeof source.path !== 'string' || !source.media) { none(); return; }
  // Regenerate for overwritten files at the same path. Change the version prefix when generation changes.
  // Only reply display requests use large thumbnails. Activity history and similar card-sized previews share the card cache prefix.
  const reply = typeof target === 'object' && target !== null && 'replyImage' in target && (target as { display?: unknown }).display === true;
  const key = createHash('sha256').update(JSON.stringify([reply ? 'thumb-reply-1' : 'thumb-1', source.path, source.size, source.modified])).digest('hex');
  const diskLookup = await thumbFromDisk(key, makeThumbAccessGuard(ctx, inflight, false));
  if (diskLookup === THUMB_STALE) {
    guardRegistryHttp(ctx, inflight);
    return;
  }
  guardRegistryHttp(ctx, inflight);
  const found: ThumbLookup = diskLookup ? diskLookup : await new Promise<ThumbLookup>(answer => {
    // Return no thumbnail after 5 s but hold the queue slot until completion to prevent concurrent builds.
    // Cache late results for later requests. The response guard distinguishes stale registry context via THUMB_STALE.
    let timedOut = false;
    let answered = false;
    const safeAnswer = (value: ThumbLookup) => {
      if (answered) return;
      answered = true;
      answer(value);
    };
    const thumbGuard = (): ReturnType<ThumbAccessGuard> => {
      if (registryContextStale(ctx)) return THUMB_STALE;
      if (thumbInflightAborted(inflight, timedOut)) return 'inflight-abort';
      return false;
    };
    const stopHeavy = (): boolean => {
      const guard = thumbGuard();
      if (guard === THUMB_STALE) { safeAnswer(THUMB_STALE); return true; }
      if (guard === 'inflight-abort') { safeAnswer(null); return true; }
      return false;
    };
    phone.heavy(device.id, async () => {
      if (stopHeavy()) return;
      const again = await thumbFromDisk(key, thumbGuard);
      if (again === THUMB_STALE) { safeAnswer(THUMB_STALE); return; }
      if (stopHeavy()) return;
      if (again) { safeAnswer(again); return; }
      const timer = setTimeout(() => { timedOut = true; safeAnswer(null); }, THUMB_WAIT_MS);
      try {
        if (stopHeavy()) return;
        const current = assertRegistryContext(ctx);
        if (stopHeavy()) return;
        const value = await askMain(current, 'lair:file-thumbnail', [target], ctx, undefined, false, true).catch(() => null);
        if (stopHeavy()) return;
        const match = typeof value === 'string' ? /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(value) : null;
        const made = match ? { type: match[1], bytes: Buffer.from(match[2], 'base64') } : null;
        if (made && thumbGuard() === false) {
          await keepThumb(key, made.type, made.bytes, thumbGuard).catch(error => {
            if (error instanceof ThumbWriteStale) return;
            log(`썸네일 디스크 기억 쓰기 실패 · ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        if (!answered) safeAnswer(registryContextStale(ctx) ? THUMB_STALE : made);
      } finally { clearTimeout(timer); }
    }, THUMB_WAITING).catch(() => safeAnswer(null));
  });
  ensureHttpInflightActive(inflight);
  if (found === THUMB_STALE) {
    guardRegistryHttp(ctx, inflight);
    return;
  }
  if (!found) { none(); return; }
  guardRegistryHttp(ctx, inflight);
  inflight.headersSent = true;
  response.writeHead(200, { 'content-type': `image/${found.type}`, 'content-length': found.bytes.length, 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' });
  response.end(request.method === 'HEAD' ? undefined : found.bytes);
}

// Name disk thumbnails by type and key (hash of path, size and modification time). Use file mtime for last access.
const THUMB_DISK_LIMIT = 256 * 1024 * 1024;
const THUMB_WAIT_MS = 5000;
/** File grids request thumbnails in bursts. Cap pending new builds per device. */
const THUMB_WAITING = 64;
const THUMB_EXT: Record<string, string> = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif' };
function thumbsRoot() { return join(dataDir, 'remote', 'thumbs'); }
interface ThumbItem { name: string; type: string; size: number; used: number }
let thumbIndex: Promise<Map<string, ThumbItem>> | null = null;
let thumbTotal = 0;

function readThumbGuard(guard?: ThumbAccessGuard): false | typeof THUMB_STALE | 'inflight-abort' {
  return guard?.() ?? false;
}

function assertThumbScanGuard(guard?: ThumbAccessGuard): void {
  const blocked = readThumbGuard(guard);
  if (blocked !== false) throw new ThumbGuardBlocked(blocked);
}

async function rmThumbUnlessMissing(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (!isThumbENOENT(error)) throw error;
  }
}

/** Build the disk cache index on first access with one directory scan. Delete partial files and unknown names. */
async function scanThumbIndex(guard?: ThumbAccessGuard): Promise<Map<string, ThumbItem>> {
  assertThumbScanGuard(guard);
  await mkdir(thumbsRoot(), { recursive: true, mode: 0o700 });
  assertThumbScanGuard(guard);
  const names = await readdir(thumbsRoot());
  const index = new Map<string, ThumbItem>();
  let total = 0;
  for (const name of names) {
    assertThumbScanGuard(guard);
    const match = /^([a-f\d]{64})\.(jpg|png|webp|gif)$/.exec(name);
    if (!match) {
      await rmThumbUnlessMissing(join(thumbsRoot(), name));
      assertThumbScanGuard(guard);
      continue;
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(join(thumbsRoot(), name));
    } catch (error) {
      if (isThumbENOENT(error)) continue;
      throw error;
    }
    assertThumbScanGuard(guard);
    if (!info.isFile() || index.has(match[1])) {
      await rmThumbUnlessMissing(join(thumbsRoot(), name));
      assertThumbScanGuard(guard);
      continue;
    }
    const type = Object.keys(THUMB_EXT).find(item => THUMB_EXT[item] === match[2])!;
    index.set(match[1], { name, type, size: info.size, used: info.mtimeMs });
    total += info.size;
  }
  assertThumbScanGuard(guard);
  thumbTotal = total;
  return index;
}

function thumbs(guard?: ThumbAccessGuard): Promise<Map<string, ThumbItem>> {
  if (thumbIndex) return thumbIndex;
  thumbIndex = scanThumbIndex(guard).catch(error => {
    thumbIndex = null;
    throw error;
  });
  return thumbIndex;
}

function isThumbENOENT(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function invalidateThumbIndex(): void { thumbIndex = null; }

/** Serialize thumbnail disk reads, writes, replacements and evictions through one global queue. */
let thumbCacheOps: Promise<unknown> = Promise.resolve();

function runThumbCacheOp<T>(work: () => Promise<T>): Promise<T> {
  const op = thumbCacheOps.then(() => work());
  thumbCacheOps = op.catch(() => undefined);
  return op;
}

async function thumbFromDisk(key: string, guard?: ThumbAccessGuard): Promise<{ type: string; bytes: Buffer } | null | typeof THUMB_STALE> {
  return runThumbCacheOp(() => thumbFromDiskNow(key, guard));
}

async function thumbFromDiskNow(key: string, guard?: ThumbAccessGuard): Promise<{ type: string; bytes: Buffer } | null | typeof THUMB_STALE> {
  let index: Map<string, ThumbItem> | null;
  try {
    index = await thumbs(guard);
  } catch (error) {
    if (error instanceof ThumbGuardBlocked) {
      if (error.result === THUMB_STALE) return THUMB_STALE;
      return null;
    }
    invalidateThumbIndex();
    return null;
  }
  const afterIndex = readThumbGuard(guard);
  if (afterIndex === THUMB_STALE) return THUMB_STALE;
  if (afterIndex === 'inflight-abort') return null;
  const item = index?.get(key);
  if (!index || !item) return null;
  let bytes: Buffer | null = null;
  let readMissing = false;
  try {
    bytes = await readFile(join(thumbsRoot(), item.name));
  } catch (error) {
    if (isThumbENOENT(error)) readMissing = true;
    else return null;
  }
  const afterRead = guard?.() ?? false;
  if (afterRead === THUMB_STALE) return THUMB_STALE;
  if (afterRead === 'inflight-abort') return null;
  if (readMissing) {
    if (index.get(key) === item) {
      index.delete(key);
      thumbTotal -= item.size;
    }
    return null;
  }
  if (!bytes) return null;
  const hit = index.get(key);
  if (hit === item) {
    hit.used = Date.now();
    try {
      await utimes(join(thumbsRoot(), hit.name), new Date(), new Date());
    } catch {
      // Preserve cache hits even if utimes fails.
    }
    const afterUtimes = readThumbGuard(guard);
    if (afterUtimes === THUMB_STALE) return THUMB_STALE;
    if (afterUtimes === 'inflight-abort') return null;
    return { type: hit.type, bytes };
  }
  return { type: item.type, bytes };
}

/** Cache generated thumbnails and evict least recently used entries above 256 MiB. Serialize writes, replacements, deletions and accounting. */
function keepThumb(key: string, type: string, bytes: Buffer, guard: ThumbAccessGuard): Promise<void> {
  return runThumbCacheOp(() => keepThumbNow(key, type, bytes, guard));
}

async function evictThumbFile(index: Map<string, ThumbItem>, oldKey: string, item: ThumbItem): Promise<void> {
  try {
    await rm(join(thumbsRoot(), item.name), { force: true });
    if (index.get(oldKey) === item) {
      index.delete(oldKey);
      thumbTotal -= item.size;
    }
  } catch (error) {
    if (!isThumbENOENT(error)) return;
    if (index.get(oldKey) === item) {
      index.delete(oldKey);
      thumbTotal -= item.size;
    }
  }
}

async function keepThumbNow(key: string, type: string, bytes: Buffer, guard: ThumbAccessGuard): Promise<void> {
  const blocked = (): boolean => guard() !== false;
  const ensureWritable = (): void => { if (blocked()) throw new ThumbWriteStale(); };

  ensureWritable();
  let index: Map<string, ThumbItem>;
  try {
    index = await thumbs(guard);
  } catch (error) {
    if (error instanceof ThumbGuardBlocked) throw new ThumbWriteStale();
    invalidateThumbIndex();
    throw error;
  }
  ensureWritable();
  const name = `${key}.${THUMB_EXT[type]}`;
  const temp = join(thumbsRoot(), `${key}.${randomUUID()}.tmp`);
  const finalPath = join(thumbsRoot(), name);
  const previous = index.get(key);
  let tempPath: string | null = temp;
  let backupPath: string | null = null;
  let committed = false;
  let finalInstalled = false;
  let rolledBack = false;

  const rollbackUncommitted = async (): Promise<void> => {
    if (committed || rolledBack) return;
    rolledBack = true;
    let diskOk = true;
    if (tempPath) {
      await rm(tempPath, { force: true }).catch(() => { diskOk = false; });
      tempPath = null;
    }
    if (finalInstalled) {
      await rm(finalPath, { force: true }).catch(() => { diskOk = false; });
    }
    if (backupPath) {
      const restoreTarget = previous ? join(thumbsRoot(), previous.name) : finalPath;
      const restored = await rename(backupPath, restoreTarget).then(() => true).catch(() => false);
      backupPath = null;
      if (!restored) diskOk = false;
    }
    if (!diskOk) invalidateThumbIndex();
  };

  const commitIndex = (): void => {
    if (previous && index.get(key) === previous) thumbTotal -= previous.size;
    index.set(key, { name, type, size: bytes.length, used: Date.now() });
    thumbTotal += bytes.length;
    committed = true;
  };

  try {
    await writeFile(temp, bytes, { mode: 0o600 });
    ensureWritable();
    if (previous) {
      const backup = join(thumbsRoot(), `${key}.${randomUUID()}.bak`);
      await rename(join(thumbsRoot(), previous.name), backup);
      backupPath = backup;
      ensureWritable();
    }
    await rename(temp, finalPath);
    tempPath = null;
    finalInstalled = true;
    ensureWritable();
    if (!previous) {
      commitIndex();
    } else {
      try {
        await rm(backupPath!, { force: true });
        backupPath = null;
      } catch (error) {
        if (blocked()) throw new ThumbWriteStale();
        invalidateThumbIndex();
        throw error;
      }
      commitIndex();
    }
    if (blocked()) return;
    if (thumbTotal <= THUMB_DISK_LIMIT) return;
    for (const [oldKey, item] of [...index].sort((a, b) => a[1].used - b[1].used)) {
      if (thumbTotal <= THUMB_DISK_LIMIT) break;
      if (oldKey === key || index.get(oldKey) !== item) continue;
      if (blocked()) break;
      await evictThumbFile(index, oldKey, item);
      if (blocked()) break;
    }
  } catch (error) {
    if (!committed) await rollbackUncommitted();
    throw error;
  } finally {
    if (tempPath) await rm(tempPath, { force: true }).catch(() => invalidateThumbIndex());
  }
}

const DOWNLOAD_MS = 3600_000;
function downloadsRoot() { return join(dataDir, 'remote', 'downloads'); }

/** GET /lair/download/<id> serves only host temporary files created for this device. Delete after 1 hour. */
async function handleDownload(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, id: string, auth?: { device: DeviceRecord; ctx: RegistryAuthContext }): Promise<void> {
  const { device, ctx } = auth ?? await authenticate(tunnel, request, true);
  const inflight = beginHttpInflight(response, ctx);
  guardRegistryHttp(ctx, inflight);
  const folder = join(downloadsRoot(), device.id, id);
  const folderInfo = await stat(folder).catch(() => null);
  guardRegistryHttp(ctx, inflight);
  ensureHttpInflightActive(inflight);
  if (!folderInfo || Date.now() - folderInfo.mtimeMs > DOWNLOAD_MS) {
    guardRegistryHttp(ctx, inflight);
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.downloadGone'), '내려받을 파일이 없거나 1시간이 지났어.');
  }
  const name = (await readdir(folder).catch(() => [] as string[])).find(item => !item.startsWith('.'));
  guardRegistryHttp(ctx, inflight);
  ensureHttpInflightActive(inflight);
  const info = name ? await lstat(join(folder, name)).catch(() => null) : null;
  guardRegistryHttp(ctx, inflight);
  ensureHttpInflightActive(inflight);
  if (!name || !info?.isFile()) {
    guardRegistryHttp(ctx, inflight);
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.downloadNotFound'), '내려받을 파일을 찾지 못했어.');
  }
  await streamFile(request, response, { path: join(folder, name), size: info.size, modified: null, type: contentType(name, null), download: name }, ctx, inflight);
}

const UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
const UPLOAD_CHUNK = 1024 * 1024;
const UPLOAD_PUT_MAX = 8 * 1024 * 1024;
const UPLOAD_MS = 86_400_000;
const OPEN_UPLOADS = 64;
interface ActiveUploadSlot { count: number; epoch: number }
const activeUploadSlots = new Map<string, ActiveUploadSlot>();
interface UploadQueueEntry { promise: Promise<unknown>; epoch: number }
const uploadQueues = new Map<string, UploadQueueEntry>();
/** Increment at reset start to invalidate in-flight chunks. */
let uploadGeneration = 0;
interface UploadChunkInflight { request: IncomingMessage; response: ServerResponse; ctx: RegistryAuthContext; generation: number; cancelled: boolean; bodyEnded: boolean; abortReason?: 'client-close' | 'registry-reset' }
const uploadChunkInflight = new Set<UploadChunkInflight>();
interface UploadShaInflight { stream: Readable; ctx: RegistryAuthContext; generation: number; cancelled: boolean }
const uploadShaInflight = new Set<UploadShaInflight>();
interface UploadCommitInflight { request: IncomingMessage; response: ServerResponse; ctx: RegistryAuthContext; generation: number; cancelled: boolean; abortReason?: 'client-close' | 'registry-reset'; pendingAppId?: string; sha?: UploadShaInflight }
const uploadCommitInflight = new Set<UploadCommitInflight>();
const UPLOAD_META_FILE = 'meta.json';
const UPLOAD_WRITE_INTENT_FILE = 'chunk.write-intent.json';
const UPLOAD_UNUSABLE_MARKER = 'upload.unusable';
const UPLOAD_UNCERTAIN_MARKER = 'upload.uncertain';
interface UploadWriteIntent { uploadId: string; offset: number; at: string }
/** Prevent reuse in this process immediately after truncation or quarantine failure. */
const uploadQuarantineBlocked = new Set<string>();
function uploadsRoot() { return join(dataDir, 'remote', 'uploads'); }
function uploadGuardKey(deviceId: string, uploadId: string): string { return `${deviceId}/${uploadId}`; }
/** Terminal copies use per-device temporary directories. Pass this path to the host shell. */
function terminalCopiesRoot() { return join(dataDir, 'remote', 'terminal-copies'); }

type UploadState = 'receiving' | 'committing' | 'committed' | 'unusable';
/** Terminal uploads create terminal copies instead of session attachments. Commit records the host copy location in path. */
interface UploadMeta { uploadId: string; sessionId?: string; /** Web session attachment retry key recorded at creation. */ clientKey?: string; purpose?: 'terminal' | 'board' | 'source' | 'transfer' | 'theme-package'; packageId?: string; name: string; size: number; sha256?: string; createdAt: string; attachmentId?: string; path?: string;
  state?: UploadState; recoveryIntent?: 'terminal-rename';
  /** Reserved theme destination verified by the host when opening the upload. Null for ordinary transfers. */
  themeTransferScope?: string | null;
  /** Board uploads receive original PNG and WebP thumbnail separately. Replay the committed card for duplicate commits. */
  boardPart?: 'original' | 'thumb' | 'clip'; boardCard?: BoardCard;
  /** Source uploads add project resources. Replay the committed resource list for duplicate commits. */
  projectId?: string; sourceList?: ProjectSourceList }

function uploadName(value: unknown): string {
  const name = basename(String(value ?? '')).replace(/[\u0000-\u001f\u007f<>:"|?*\\/]/g, '_').slice(0, 200).trim();
  if (!name || name === '.' || name === '..' || name.startsWith('.')) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.uploadNameInvalid'), '올릴 파일 이름이 올바르지 않아.');
  return name;
}

function guardRegistryUpload(ctx: RegistryAuthContext): void {
  try { assertRegistryContext(ctx); }
  catch (error) { throw normalizeHttpRegistryRefusal(error, ctx); }
}

function uploadChunkInflightAborted(entry: UploadChunkInflight): boolean {
  if (entry.cancelled || entry.generation !== uploadGeneration) return true;
  const res = entry.response;
  return res.destroyed && !res.writableFinished;
}

function releaseUploadChunkRequestBody(entry: UploadChunkInflight): void {
  const { request, response } = entry;
  if (!request.destroyed) request.pause();
  const teardown = () => { if (!request.destroyed) request.destroy(); };
  if (response.writableFinished) teardown();
  else {
    response.once('finish', teardown);
    response.once('close', teardown);
  }
}

function beginUploadChunkInflight(request: IncomingMessage, response: ServerResponse, ctx: RegistryAuthContext): UploadChunkInflight {
  const entry: UploadChunkInflight = { request, response, ctx, generation: uploadGeneration, cancelled: false, bodyEnded: false };
  uploadChunkInflight.add(entry);
  const onAbort = () => {
    if (entry.cancelled) return;
    if (entry.generation !== uploadGeneration) { abortUploadChunkInflight(entry); return; }
    entry.cancelled = true;
    entry.abortReason = 'client-close';
    request.destroy();
  };
  request.once('aborted', onAbort);
  request.once('end', () => { entry.bodyEnded = true; });
  request.once('close', () => { if (!entry.bodyEnded && !entry.cancelled) onAbort(); });
  response.once('close', () => { if (!response.writableFinished && !entry.cancelled) onAbort(); });
  return entry;
}

function endUploadChunkInflight(entry: UploadChunkInflight): void { uploadChunkInflight.delete(entry); }

function abortUploadChunkInflight(entry: UploadChunkInflight): void {
  if (entry.cancelled) return;
  entry.cancelled = true;
  entry.abortReason = entry.generation !== uploadGeneration ? 'registry-reset' : (entry.abortReason ?? 'client-close');
  if (entry.abortReason === 'registry-reset') {
    if (!entry.response.headersSent && !entry.response.writableFinished) {
      finishUploadInflightAbort(entry.response, entry.ctx, new UploadInflightAbort('registry-reset'));
    }
    releaseUploadChunkRequestBody(entry);
    uploadChunkInflight.delete(entry);
    return;
  }
  entry.request.destroy();
  uploadChunkInflight.delete(entry);
}

function ensureUploadChunkInflightActive(entry: UploadChunkInflight): void {
  if (uploadChunkInflightAborted(entry)) throw new UploadInflightAbort(entry.abortReason ?? (entry.generation !== uploadGeneration ? 'registry-reset' : 'client-close'));
}

function uploadCommitInflightAborted(entry: UploadCommitInflight): boolean {
  if (entry.cancelled || entry.generation !== uploadGeneration) return true;
  const res = entry.response;
  return res.destroyed && !res.writableFinished;
}

function cancelPendingAppBeforeAccept(pendingId: string): void {
  const pending = pendingApp.get(pendingId);
  if (!pending || pending.execution === 'host-accepted' || pending.execution === 'settled' || pending.execution === 'cancel-pending') return;
  pending.execution = 'cancel-pending';
  send({ kind: 'app-request-cancel', id: pendingId, doorInstanceId: pending.doorInstanceId });
}

function finishAppRequestCancelOutcome(id: string, doorInstanceId: string, outcome: 'cancelled' | 'already-accepted'): void {
  const pending = pendingApp.get(id);
  if (!pending || pending.doorInstanceId !== doorInstanceId) return;
  if (outcome === 'already-accepted') {
    if (pending.execution === 'cancel-pending') pending.execution = 'host-accepted';
    if (pending.execution === 'host-accepted') clearPendingAppTimer(pending);
    return;
  }
  if (pending.execution === 'settled') return;
  pending.execution = 'settled';
  pendingApp.delete(id);
  if (pending.timer) clearTimeout(pending.timer);
  pending.reject(refuseWire(499, 'cancelled', wire('wireDoor.refuse.requestCancelled'), '요청이 취소됐어.'));
}

function beginUploadCommitInflight(request: IncomingMessage, response: ServerResponse, ctx: RegistryAuthContext): UploadCommitInflight {
  const entry: UploadCommitInflight = { request, response, ctx, generation: uploadGeneration, cancelled: false };
  uploadCommitInflight.add(entry);
  const onAbort = () => {
    if (entry.cancelled) return;
    entry.cancelled = true;
    entry.abortReason = entry.generation !== uploadGeneration ? 'registry-reset' : 'client-close';
    if (entry.sha) abortUploadShaInflight(entry.sha);
    if (entry.abortReason === 'client-close' && entry.pendingAppId) cancelPendingAppBeforeAccept(entry.pendingAppId);
  };
  request.once('aborted', onAbort);
  response.once('close', () => { if (!response.writableFinished && !entry.cancelled) onAbort(); });
  return entry;
}

function endUploadCommitInflight(entry: UploadCommitInflight): void { uploadCommitInflight.delete(entry); }

function abortUploadCommitInflight(entry: UploadCommitInflight): void {
  if (entry.cancelled) return;
  entry.cancelled = true;
  entry.abortReason = entry.generation !== uploadGeneration ? 'registry-reset' : (entry.abortReason ?? 'client-close');
  if (entry.sha) abortUploadShaInflight(entry.sha);
  if (entry.abortReason === 'client-close' && entry.pendingAppId) cancelPendingAppBeforeAccept(entry.pendingAppId);
  if (entry.abortReason === 'registry-reset') finishUploadInflightAbort(entry.response, entry.ctx, new UploadInflightAbort('registry-reset'));
  uploadCommitInflight.delete(entry);
}

function uploadCommitHostAccepted(entry: UploadCommitInflight): boolean {
  if (!entry.pendingAppId) return false;
  const pending = pendingApp.get(entry.pendingAppId);
  return pending?.execution === 'host-accepted';
}

function ensureUploadCommitInflightActive(entry: UploadCommitInflight): void {
  if (uploadCommitHostAccepted(entry)) return;
  if (uploadCommitInflightAborted(entry)) throw new UploadInflightAbort(entry.abortReason ?? (entry.generation !== uploadGeneration ? 'registry-reset' : 'client-close'));
}

function ensureUploadCommitResponseAllowed(entry: UploadCommitInflight): void {
  if (uploadCommitInflightAborted(entry)) throw new UploadInflightAbort(entry.abortReason ?? (entry.generation !== uploadGeneration ? 'registry-reset' : 'client-close'));
}

function beginUploadShaInflight(ctx: RegistryAuthContext, path: string): UploadShaInflight {
  const stream = createReadStream(path);
  const entry: UploadShaInflight = { stream, ctx, generation: uploadGeneration, cancelled: false };
  uploadShaInflight.add(entry);
  const release = () => { uploadShaInflight.delete(entry); };
  stream.once('close', release);
  stream.once('error', release);
  return entry;
}

function endUploadShaInflight(entry: UploadShaInflight): void {
  uploadShaInflight.delete(entry);
  if (!entry.stream.destroyed) entry.stream.destroy();
}

function abortUploadShaInflight(entry: UploadShaInflight): void {
  if (entry.cancelled) return;
  entry.cancelled = true;
  if (!entry.stream.destroyed) entry.stream.destroy();
  uploadShaInflight.delete(entry);
}

function ensureUploadShaInflightActive(entry: UploadShaInflight): void {
  if (entry.cancelled || entry.generation !== uploadGeneration) throw new UploadInflightAbort();
}

function invalidateUploadInflightOnReset(): void {
  uploadGeneration++;
  for (const entry of [...uploadChunkInflight]) { entry.abortReason = 'registry-reset'; abortUploadChunkInflight(entry); }
  for (const entry of [...uploadShaInflight]) abortUploadShaInflight(entry);
  for (const entry of [...uploadCommitInflight]) { entry.abortReason = 'registry-reset'; abortUploadCommitInflight(entry); }
}

function abortStaleUploadInflight(): void {
  for (const entry of [...uploadChunkInflight]) {
    if (entry.ctx.registryEpoch === door.epoch && entry.generation === uploadGeneration) continue;
    abortUploadChunkInflight(entry);
  }
  for (const entry of [...uploadCommitInflight]) {
    if (entry.ctx.registryEpoch === door.epoch && entry.generation === uploadGeneration) continue;
    abortUploadCommitInflight(entry);
  }
}

function bumpActiveUpload(deviceId: string, epoch: number): void {
  const slot = activeUploadSlots.get(deviceId);
  if (!slot || slot.epoch !== epoch) activeUploadSlots.set(deviceId, { count: 1, epoch });
  else slot.count++;
}

function dropActiveUpload(deviceId: string, epoch: number): void {
  const slot = activeUploadSlots.get(deviceId);
  if (!slot || slot.epoch !== epoch) return;
  slot.count = Math.max(0, slot.count - 1);
  if (slot.count === 0) activeUploadSlots.delete(deviceId);
}

function activeUploadCount(deviceId: string, epoch: number): number {
  const slot = activeUploadSlots.get(deviceId);
  return slot?.epoch === epoch ? slot.count : 0;
}

function uploadCommitted(meta: UploadMeta): boolean {
  return meta.state === 'committed' || Boolean(meta.attachmentId);
}

function uploadChunkBlocked(meta: UploadMeta): void {
  if (meta.state === 'unusable') throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadUnusable'), '올리기를 더 이상 쓸 수 없어. 취소하고 다시 시작해 줘.');
  if (meta.state === 'committing' || meta.state === 'committed' || meta.attachmentId) {
    throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadFinalized'), '이미 확정한 올리기야.', { received: meta.size, ...(meta.attachmentId ? { attachmentId: meta.attachmentId } : {}) });
  }
}

function uploadStatusExtras(meta: UploadMeta): { attachmentId?: string; path?: string } {
  const out: { attachmentId?: string; path?: string } = {};
  if (meta.attachmentId) out.attachmentId = meta.attachmentId;
  if (meta.state === 'committed' && meta.path && !meta.recoveryIntent) out.path = meta.path;
  return out;
}

function uploadFsyncUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EINVAL' || code === 'ENOTSUP' || code === 'ENOSYS';
}

async function uploadFsyncHandle(handle: FileHandle): Promise<void> {
  try { await handle.sync(); }
  catch (error) { if (!uploadFsyncUnsupported(error)) throw error; }
}

/** Sync directory metadata after renames and writes for durability. Skip Windows where directories cannot be opened, matching registry and save-commit. */
async function uploadFsyncFolder(folder: string): Promise<void> {
  if (process.platform === 'win32') return;
  const dir = await openFile(folder, 'r');
  try { await uploadFsyncHandle(dir); }
  finally { await dir.close(); }
}

async function fsyncTerminalRenameDirs(terminalPath: string): Promise<void> {
  const boundary = resolve(dataDir);
  let dir = resolve(dirname(terminalPath));
  for (;;) {
    await uploadFsyncFolder(dir);
    if (dir === boundary) break;
    const parent = resolve(dirname(dir));
    if (parent === dir || parent.length < boundary.length) break;
    dir = parent;
  }
}

async function writeAtomicUploadFile(folder: string, name: string, payload: string): Promise<void> {
  const target = join(folder, name);
  const temp = join(folder, `${name}.${randomUUID()}.new`);
  const handle = await openFile(temp, 'w', 0o600);
  try {
    await handle.writeFile(payload, 'utf8');
    await uploadFsyncHandle(handle);
  } finally { await handle.close(); }
  await rename(temp, target);
  await uploadFsyncFolder(folder);
}

async function writeUploadMeta(folder: string, meta: UploadMeta): Promise<void> {
  await writeAtomicUploadFile(folder, UPLOAD_META_FILE, JSON.stringify(meta));
}

async function writeUploadWriteIntent(folder: string, intent: UploadWriteIntent): Promise<void> {
  await writeAtomicUploadFile(folder, UPLOAD_WRITE_INTENT_FILE, JSON.stringify(intent));
}

async function clearUploadWriteIntent(folder: string): Promise<void> {
  await rm(join(folder, UPLOAD_WRITE_INTENT_FILE), { force: true });
}

type UploadWriteIntentRead = { kind: 'absent' } | { kind: 'valid'; intent: UploadWriteIntent } | { kind: 'corrupt' };

function readUploadWriteIntent(folder: string): UploadWriteIntentRead {
  const path = join(folder, UPLOAD_WRITE_INTENT_FILE);
  try {
    const intent = JSON.parse(readFileSync(path, 'utf8')) as UploadWriteIntent;
    if (typeof intent.uploadId !== 'string' || !Number.isSafeInteger(intent.offset) || intent.offset < 0) return { kind: 'corrupt' };
    return { kind: 'valid', intent };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'corrupt' };
  }
}

async function recoverUploadWriteIntent(deviceId: string, uploadId: string, folder: string, meta: UploadMeta, ctx?: RegistryAuthContext): Promise<void> {
  const read = readUploadWriteIntent(folder);
  if (read.kind === 'absent') return;
  if (read.kind === 'corrupt' || read.intent.uploadId !== uploadId) {
    try { await blockUploadAfterRollbackFailure(deviceId, uploadId, folder, meta); }
    catch (blocked) {
      if (ctx) prioritizeUploadRegistryError(ctx, blocked);
      throw blocked;
    }
    return;
  }
  const data = join(folder, 'data');
  try {
    const handle = await openFile(data, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    try {
      await handle.truncate(read.intent.offset);
      await uploadFsyncHandle(handle);
    } finally { await handle.close(); }
    await clearUploadWriteIntent(folder);
    await uploadFsyncFolder(folder);
  } catch (error) {
    try { await blockUploadAfterRollbackFailure(deviceId, uploadId, folder, meta); }
    catch (blocked) {
      if (ctx) prioritizeUploadRegistryError(ctx, error);
      if (ctx) prioritizeUploadRegistryError(ctx, blocked);
      throw blocked;
    }
  }
}

async function writeUploadUnusableMarker(folder: string): Promise<void> {
  await writeAtomicUploadFile(folder, UPLOAD_UNUSABLE_MARKER, new Date().toISOString());
}

async function quarantineUploadFolder(folder: string, deviceId: string, uploadId: string): Promise<void> {
  const quarantineRoot = join(uploadsRoot(), '_quarantine');
  const dest = join(quarantineRoot, `${deviceId}.${uploadId}.${randomUUID()}`);
  try {
    await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
    await rename(folder, dest);
    return;
  } catch { /* Leave a precautionary marker at the original path. */ }
  try { await writeAtomicUploadFile(folder, UPLOAD_UNCERTAIN_MARKER, new Date().toISOString()); }
  catch { /* */ }
  try { await writeUploadUnusableMarker(folder); }
  catch { /* */ }
}

async function blockUploadAfterRollbackFailure(deviceId: string, uploadId: string, folder: string, meta: UploadMeta): Promise<void> {
  uploadQuarantineBlocked.add(uploadGuardKey(deviceId, uploadId));
  meta.state = 'unusable';
  let metaSaved = false;
  let markerSaved = false;
  try { await writeUploadMeta(folder, meta); metaSaved = true; }
  catch { /* Keep the previous valid metadata. */ }
  try { await writeUploadUnusableMarker(folder); markerSaved = true; }
  catch { /* */ }
  if (!metaSaved || !markerSaved) await quarantineUploadFolder(folder, deviceId, uploadId);
  throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadUnusable'), '올리기를 더 이상 쓸 수 없어. 취소하고 다시 시작해 줘.');
}

async function truncateChunkForRollback(handle: FileHandle, offset: number, folder: string, meta: UploadMeta, deviceId: string, uploadId: string, ctx: RegistryAuthContext): Promise<void> {
  try {
    await handle.truncate(offset);
    await uploadFsyncHandle(handle);
  } catch (error) {
    try { await blockUploadAfterRollbackFailure(deviceId, uploadId, folder, meta); }
    catch (blocked) {
      prioritizeUploadRegistryError(ctx, error);
      prioritizeUploadRegistryError(ctx, blocked);
      throw blocked;
    }
  }
}

async function closeChunkAfterRollback(handle: FileHandle, folder: string, meta: UploadMeta, deviceId: string, uploadId: string, ctx: RegistryAuthContext): Promise<void> {
  try { await handle.close(); }
  catch (error) {
    try { await blockUploadAfterRollbackFailure(deviceId, uploadId, folder, meta); }
    catch (blocked) {
      prioritizeUploadRegistryError(ctx, error);
      prioritizeUploadRegistryError(ctx, blocked);
      throw blocked;
    }
  }
  await clearUploadWriteIntent(folder);
  await uploadFsyncFolder(folder);
}

async function ensureChunkRollback(data: string, offset: number, folder: string, meta: UploadMeta, deviceId: string, uploadId: string, ctx: RegistryAuthContext, handle?: FileHandle): Promise<void> {
  const own = !handle;
  let rollback = handle;
  if (!rollback) {
    try { rollback = await openFile(data, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0)); }
    catch (error) {
      try { await blockUploadAfterRollbackFailure(deviceId, uploadId, folder, meta); }
      catch (blocked) {
        prioritizeUploadRegistryError(ctx, error);
        prioritizeUploadRegistryError(ctx, blocked);
        throw blocked;
      }
      return;
    }
  }
  await truncateChunkForRollback(rollback, offset, folder, meta, deviceId, uploadId, ctx);
  await closeChunkAfterRollback(rollback, folder, meta, deviceId, uploadId, ctx);
}

function refusalForUploadInflightAbort(ctx: RegistryAuthContext): Refusal {
  try { assertRegistryContext(ctx); }
  catch (error) { return normalizeHttpRegistryRefusal(error, ctx); }
  return httpRegistryBlockedRefusal();
}

function finishUploadInflightAbort(response: ServerResponse, ctx: RegistryAuthContext, error: UploadInflightAbort): void {
  if (error.reason !== 'registry-reset') return;
  if (response.writableFinished) return;
  if (!response.headersSent) failure(response, undefined, refusalForUploadInflightAbort(ctx));
  else response.destroy();
}

function uploadExitError(ctx: RegistryAuthContext, error: unknown): never {
  prioritizeUploadRegistryError(ctx, error);
  throw error;
}

function uploadRegistryStale(error: unknown): boolean {
  if (error instanceof Refusal && (error.code === 'registry-blocked' || error.code === 'not-registered' || error.code === 'device-revoked')) return true;
  return error instanceof UploadInflightAbort;
}

/** Stale context takes precedence over 404, 409 and offset errors after awaits and rejections. */
function prioritizeUploadRegistryError(ctx: RegistryAuthContext, error: unknown): void {
  if (error instanceof UploadInflightAbort) throw error;
  if (!door.phase && !registryContextStale(ctx)) return;
  try { guardRegistryUpload(ctx); }
  catch (guardError) { throw normalizeHttpRegistryRefusal(guardError, ctx); }
}

function guardRegistryUploadChunk(ctx: RegistryAuthContext, inflight: UploadChunkInflight): void {
  ensureUploadChunkInflightActive(inflight);
  guardRegistryUpload(ctx);
  canChange(assertRegistryContext(ctx));
}

/** Serialize chunks, commits and cancellations per upload. Revalidate context captured at queue entry. */
function withUpload<T>(key: string, ctx: RegistryAuthContext, work: () => Promise<T>, options?: { staleOk?: boolean }): Promise<T> {
  if (!options?.staleOk) guardRegistryUpload(ctx);
  const previous = uploadQueues.get(key);
  const prevPromise = previous?.promise ?? Promise.resolve();
  const capturedEpoch = ctx.registryEpoch;
  const next = prevPromise.catch(() => undefined).then(async () => {
    if (!options?.staleOk) guardRegistryUpload(ctx);
    return work();
  });
  uploadQueues.set(key, { promise: next, epoch: capturedEpoch });
  void next.catch(() => undefined).finally(() => {
    const current = uploadQueues.get(key);
    if (current?.promise === next) uploadQueues.delete(key);
  });
  return next;
}

/** Read upload directory metadata or return null on failure. Quarantine or uncertainty markers indicate unusable uploads. */
function readUploadMeta(folder: string): Promise<UploadMeta | null> {
  const unusable = existsSync(join(folder, UPLOAD_UNUSABLE_MARKER)) || existsSync(join(folder, UPLOAD_UNCERTAIN_MARKER));
  return readFile(join(folder, UPLOAD_META_FILE), 'utf8').then(text => {
    const meta = JSON.parse(text) as UploadMeta;
    if (unusable) meta.state = 'unusable';
    return meta;
  }).catch(() => null);
}

/** Count unreadable or missing metadata (null) as unfinished because uploads may still be opening. */
function isOpenUpload(meta: UploadMeta | null, now: number): boolean {
  return !(meta && (uploadCommitted(meta) || meta.state === 'unusable' || !(now - Date.parse(meta.createdAt) <= UPLOAD_MS)));
}

/**
 * Count unfinished uploads per device, excluding committed uploads and expired records.
 * Include unreadable or missing records for potentially new uploads. Stop at the limit.
 */
async function openUploads(deviceId: string): Promise<number> {
  const root = join(uploadsRoot(), deviceId);
  const now = Date.now();
  let open = 0;
  for (const id of await readdir(root).catch(() => [] as string[])) {
    const meta = await readUploadMeta(join(root, id));
    if (!isOpenUpload(meta, now)) continue;
    if (++open >= OPEN_UPLOADS) break;
  }
  return open;
}

async function loadUploadMeta(deviceId: string, uploadId: string, ctx?: RegistryAuthContext): Promise<UploadMeta> {
  try {
    if (uploadQuarantineBlocked.has(uploadGuardKey(deviceId, uploadId))) {
      throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadUnusable'), '올리기를 더 이상 쓸 수 없어. 취소하고 다시 시작해 줘.');
    }
    const folder = join(uploadsRoot(), deviceId, uploadId);
    if (existsSync(join(folder, UPLOAD_UNUSABLE_MARKER)) || existsSync(join(folder, UPLOAD_UNCERTAIN_MARKER))) {
      throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadUnusable'), '올리기를 더 이상 쓸 수 없어. 취소하고 다시 시작해 줘.');
    }
    const meta = await readUploadMeta(folder);
    if (!meta || meta.uploadId !== uploadId || Date.now() - Date.parse(meta.createdAt) > UPLOAD_MS) {
      throw refuseWire(404, 'not-found', wire('wireDoor.refuse.uploadNotFound'), '올리기를 찾지 못했어. 처음부터 다시 올려 줘.');
    }
    await recoverUploadWriteIntent(deviceId, uploadId, folder, meta, ctx);
    return meta;
  } catch (error) {
    if (ctx) prioritizeUploadRegistryError(ctx, error);
    throw error;
  }
}

async function uploadMeta(deviceId: string, uploadId: string, ctx: RegistryAuthContext): Promise<UploadMeta> {
  try {
    guardRegistryUpload(ctx);
    const meta = await loadUploadMeta(deviceId, uploadId);
    guardRegistryUpload(ctx);
    return meta;
  } catch (error) {
    prioritizeUploadRegistryError(ctx, error);
    throw error;
  }
}

function uploadCommitResult(meta: UploadMeta): { attachmentId?: string; path?: string } | null {
  if (meta.attachmentId) return { attachmentId: meta.attachmentId };
  if (meta.state === 'committed' && meta.path && !meta.recoveryIntent) return { path: meta.path };
  return null;
}

async function writeUploadChunkBytes(handle: FileHandle, bytes: Buffer, fileOffset: number, ctx: RegistryAuthContext, inflight: UploadChunkInflight): Promise<number> {
  let chunkOffset = 0;
  let written = 0;
  while (chunkOffset < bytes.length) {
    ensureUploadChunkInflightActive(inflight);
    guardRegistryUploadChunk(ctx, inflight);
    const { bytesWritten } = await handle.write(bytes, chunkOffset, bytes.length - chunkOffset, fileOffset + written);
    if (!bytesWritten) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.chunkBroken'), '조각이 끊겼어. 받은 곳부터 다시 보내 줘.');
    written += bytesWritten;
    chunkOffset += bytesWritten;
    ensureUploadChunkInflightActive(inflight);
    guardRegistryUploadChunk(ctx, inflight);
  }
  return written;
}

async function finalizeChunkWrite(data: string, offset: number, written: number, folder: string, meta: UploadMeta, deviceId: string, uploadId: string,
  ctx: RegistryAuthContext, inflight: UploadChunkInflight): Promise<number> {
  try {
    ensureUploadChunkInflightActive(inflight);
    guardRegistryUploadChunk(ctx, inflight);
    canChange(assertRegistryContext(ctx));
  } catch (error) {
    await ensureChunkRollback(data, offset, folder, meta, deviceId, uploadId, ctx);
    uploadExitError(ctx, error);
  }
  await clearUploadWriteIntent(folder);
  await uploadFsyncFolder(folder);
  return offset + written;
}

async function verifyUploadSha256(data: string, expected: string, ctx: RegistryAuthContext, commit?: UploadCommitInflight): Promise<void> {
  const inflight = beginUploadShaInflight(ctx, data);
  if (commit) commit.sha = inflight;
  const hash = createHash('sha256');
  try {
    for await (const chunk of inflight.stream) {
      if (commit) ensureUploadCommitInflightActive(commit);
      ensureUploadShaInflightActive(inflight);
      guardRegistryUpload(ctx);
      hash.update(chunk as Buffer);
      if (commit) ensureUploadCommitInflightActive(commit);
      ensureUploadShaInflightActive(inflight);
    }
    if (commit) ensureUploadCommitInflightActive(commit);
    ensureUploadShaInflightActive(inflight);
  } catch (error) {
    uploadExitError(ctx, error);
  } finally {
    if (commit?.sha === inflight) commit.sha = undefined;
    endUploadShaInflight(inflight);
  }
  if (hash.digest('hex') !== expected) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.uploadHashDiffers'), '올린 파일의 해시가 달라. 처음부터 다시 올려 줘.');
}

async function completeTerminalUploadCommit(folder: string, meta: UploadMeta, terminalPath: string): Promise<{ path: string }> {
  const data = join(folder, 'data');
  const committed: UploadMeta = { ...meta, state: 'committed', path: terminalPath };
  delete committed.recoveryIntent;
  await writeUploadMeta(folder, committed);
  await rm(data, { force: true }).catch(() => undefined);
  return { path: terminalPath };
}

async function finishTerminalUploadCommit(deviceId: string, uploadId: string, folder: string, meta: UploadMeta, ctx: RegistryAuthContext,
  commit?: UploadCommitInflight): Promise<{ path: string }> {
  const guardCommit = () => {
    if (commit) ensureUploadCommitInflightActive(commit);
    guardRegistryUpload(ctx);
    canChange(assertRegistryContext(ctx));
  };
  const terminalPath = join(terminalCopiesRoot(), deviceId, uploadId, meta.name);
  const data = join(folder, 'data');
  if (meta.state === 'committed' && meta.path && existsSync(meta.path)) return { path: meta.path };
  if (meta.recoveryIntent === 'terminal-rename' && meta.path) {
    if (existsSync(meta.path)) {
      guardCommit();
      await fsyncTerminalRenameDirs(meta.path);
      if (!existsSync(meta.path)) throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyMissing'), '터미널 사본을 찾지 못했어.');
      return completeTerminalUploadCommit(folder, meta, meta.path);
    }
    if (!existsSync(data)) throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyMissing'), '터미널 사본을 찾지 못했어.');
  }
  guardCommit();
  if (!existsSync(data)) {
    if (meta.path && existsSync(meta.path)) {
      guardCommit();
      await fsyncTerminalRenameDirs(meta.path);
      if (!existsSync(meta.path)) throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyMissing'), '터미널 사본을 찾지 못했어.');
      return completeTerminalUploadCommit(folder, meta, meta.path);
    }
    throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyMissing'), '터미널 사본을 찾지 못했어.');
  }
  meta.path = terminalPath;
  meta.recoveryIntent = 'terminal-rename';
  await writeUploadMeta(folder, meta);
  await mkdir(join(terminalCopiesRoot(), deviceId, uploadId), { recursive: true, mode: 0o700 });
  guardCommit();
  if (!existsSync(data) && existsSync(terminalPath)) {
    guardCommit();
    await fsyncTerminalRenameDirs(terminalPath);
    if (!existsSync(terminalPath)) throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyMissing'), '터미널 사본을 찾지 못했어.');
    return completeTerminalUploadCommit(folder, meta, terminalPath);
  }
  if (existsSync(data)) await rename(data, terminalPath);
  else if (!existsSync(terminalPath)) throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyMissing'), '터미널 사본을 찾지 못했어.');
  guardCommit();
  await fsyncTerminalRenameDirs(terminalPath);
  if (!existsSync(terminalPath)) throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyMissing'), '터미널 사본을 찾지 못했어.');
  try { return await completeTerminalUploadCommit(folder, meta, terminalPath); }
  catch {
    meta.state = meta.state ?? 'committing';
    meta.path = terminalPath;
    meta.recoveryIntent = 'terminal-rename';
    await writeUploadMeta(folder, meta).catch(() => undefined);
    throw refuseWire(500, 'internal', wire('wireDoor.refuse.terminalCopyUnsaved'), '터미널 사본 기록을 저장하지 못했어. 다시 확정해 줘.');
  }
}

interface BoardCommitInput { boardId: string; pxW: number; pxH: number; x?: number; y?: number; w?: number; h?: number; source: (typeof BOARD_WEB_UPLOAD_SOURCES)[number]; thumbUploadId: string | null }

/** Validate original board image commit bodies. Return 400 on malformed input and require UUIDs for path components. */
function boardCommitInput(body: unknown): BoardCommitInput {
  const value = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const invalid = () => refuseWire(400, 'invalid-args', wire('wireDoor.refuse.requestShapeInvalid'), '보드 그림 요청 모양이 틀려.');
  const side = (raw: unknown): number => {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > BOARD_IMAGE_MAX_SIDE) throw invalid();
    return raw;
  };
  const coordinate = (raw: unknown): number | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || Math.abs(raw) > 1e7) throw invalid();
    return raw;
  };
  const pxW = side(value.pxW);
  const pxH = side(value.pxH);
  if (pxW * pxH > BOARD_IMAGE_MAX_PIXELS) throw refuseWire(413, 'too-large', wire('wireDoor.refuse.uploadMax'), '보드 그림이 너무 커.');
  const source = BOARD_WEB_UPLOAD_SOURCES.find(candidate => candidate === value.source);
  if (!source) throw invalid();
  if (typeof value.boardId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.boardId)) throw invalid();
  const thumbUploadId = value.thumbUploadId === undefined || value.thumbUploadId === null ? null : value.thumbUploadId;
  if (thumbUploadId !== null && (typeof thumbUploadId !== 'string' || !/^[0-9a-f-]{36}$/.test(thumbUploadId))) throw invalid();
  const x = coordinate(value.x);
  const y = coordinate(value.y);
  const w = coordinate(value.w);
  const h = coordinate(value.h);
  if ((w !== undefined && w <= 0) || (h !== undefined && h <= 0)) throw invalid();
  return { boardId: value.boardId, pxW, pxH, source, thumbUploadId,
    ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}), ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h } : {}) };
}

/**
 * For board image commits, mark thumbnail uploads complete and retain the file.
 * On original commit read both temporary files once, create a card via board-add-image, delete temporary files and notify other connections.
 */
async function finishBoardUploadCommit(device: DeviceRecord, folder: string, meta: UploadMeta, input: BoardCommitInput | null, ctx: RegistryAuthContext,
  commit: UploadCommitInflight): Promise<unknown> {
  const guardCommit = () => {
    ensureUploadCommitInflightActive(commit);
    guardRegistryUpload(ctx);
    canChange(assertRegistryContext(ctx));
  };
  if (meta.boardPart === 'thumb') {
    meta.state = 'committed';
    await writeUploadMeta(folder, meta);
    return {};
  }
  if (!input) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.requestShapeInvalid'), '보드 그림 요청 모양이 틀려.');
  let thumb: Buffer | null = null;
  let thumbFolder = '';
  if (input.thumbUploadId) {
    const thumbMeta = await loadUploadMeta(device.id, input.thumbUploadId, ctx);
    if (thumbMeta.purpose !== 'board' || thumbMeta.boardPart !== 'thumb' || thumbMeta.state !== 'committed') {
      throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadIncomplete'), '썸네일을 아직 다 올리지 않았어.');
    }
    thumbFolder = join(uploadsRoot(), device.id, input.thumbUploadId);
    thumb = await readFile(join(thumbFolder, 'data'));
  }
  const original = await readFile(join(folder, 'data'));
  guardCommit();
  const current = assertRegistryContext(ctx);
  // Forward writes via main's app request channel because the gateway cannot write directly to the runtime. handleAppMessage blocks equivalent device requests.
  const card = await askMain(current, 'lair:request', [{ kind: 'board-add-image', boardId: input.boardId,
    input: { original, thumb, pxW: input.pxW, pxH: input.pxH, source: input.source, ...(input.x !== undefined ? { x: input.x } : {}), ...(input.y !== undefined ? { y: input.y } : {}),
      ...(input.w !== undefined ? { w: input.w } : {}), ...(input.h !== undefined ? { h: input.h } : {}) } }],
    ctx, undefined, false, false, id => { commit.pendingAppId = id; }) as BoardCard | null;
  if (!card || typeof card.id !== 'string' || typeof card.boardId !== 'string') throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '카드를 만들었는지 확인하지 못했어.');
  meta.boardCard = card;
  meta.state = 'committed';
  await writeUploadMeta(folder, meta).catch(() => undefined);
  await rm(join(folder, 'data'), { force: true }).catch(() => undefined);
  if (thumbFolder) await rm(thumbFolder, { recursive: true, force: true }).catch(() => undefined);
  announceBoardCard(device, card);
  return card;
}

function announceBoardCard(device: DeviceRecord, card: BoardCard): void {
  const change: BoardChange = { boardId: card.boardId, revision: 0, cardIds: [card.id] };
  broadcastApp({ t: 'event', channel: 'lair:boards-changed', args: [change] }, undefined, device.id, { channel: 'lair:boards-changed', args: [change] });
  // Notify other connected phones. The uploader receives the result directly.
  phoneEvents.panelChanged('boards.changed', { ...change }, device.id);
}

/** Board clip commit bodies accept only boardId as a UUID. */
function boardClipBoardId(body: unknown): string {
  const value = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (typeof value.boardId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.boardId)) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.requestShapeInvalid'), '보드 영상 요청 모양이 틀려.');
  return value.boardId;
}

/**
 * For board clip commits (purpose board, part clip), move the bundle to <data>/boards/.incoming/<new uuid>.clip without loading it into memory. Copy across devices.
 * Create a card via board-add-clip. The runtime validates, extracts and deletes the .clip file. Also delete it here on request failure.
 * Mark uploads unusable when moving removes their file because subsequent commits cannot reuse it.
 */
async function finishBoardClipCommit(device: DeviceRecord, folder: string, meta: UploadMeta, boardId: string, ctx: RegistryAuthContext, commit: UploadCommitInflight): Promise<unknown> {
  ensureUploadCommitInflightActive(commit);
  guardRegistryUpload(ctx);
  canChange(assertRegistryContext(ctx));
  const data = join(folder, 'data');
  const incoming = join(dataDir, 'boards', '.incoming');
  const file = `${randomUUID()}.clip`;
  const target = join(incoming, file);
  await mkdir(incoming, { recursive: true, mode: 0o700 });
  let moved = false;
  try {
    try { await rename(data, target); moved = true; }
    catch { await copyFile(data, target, constants.COPYFILE_EXCL); }
    guardRegistryUpload(ctx);
    ensureUploadCommitInflightActive(commit);
    const current = assertRegistryContext(ctx);
    const card = await askMain(current, 'lair:request', [{ kind: 'board-add-clip', boardId, file }],
      ctx, undefined, false, false, id => { commit.pendingAppId = id; }) as BoardCard | null;
    if (!card || typeof card.id !== 'string' || typeof card.boardId !== 'string') throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '카드를 만들었는지 확인하지 못했어.');
    meta.boardCard = card;
    meta.state = 'committed';
    await writeUploadMeta(folder, meta).catch(() => undefined);
    await rm(data, { force: true }).catch(() => undefined);
    announceBoardCard(device, card);
    return card;
  } catch (error) {
    await rm(target, { force: true }).catch(() => undefined);
    if (moved) {
      meta.state = 'unusable';
      await writeUploadMeta(folder, meta).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * For purpose source, check received size and create a project resource copy via source-add-upload. Use the upload ID as the resource ID
 * to prevent duplicates after disconnects. Cache the resource list in metadata for repeated commits.
 */
async function finishSourceUploadCommit(device: DeviceRecord, folder: string, meta: UploadMeta, ctx: RegistryAuthContext, commit: UploadCommitInflight): Promise<unknown> {
  const data = join(folder, 'data');
  if (!meta.projectId) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.requestShapeInvalid'), '자료 요청 모양이 틀려.');
  const received = (await stat(data).catch(err => uploadExitError(ctx, err))).size;
  guardRegistryUpload(ctx);
  ensureUploadCommitInflightActive(commit);
  if (received !== meta.size) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.uploadIncomplete'), '아직 다 올리지 않았어.', { received: Math.max(0, received), size: meta.size });
  canChange(assertRegistryContext(ctx));
  const current = assertRegistryContext(ctx);
  // Forward through main's app request channel as for board images. handleAppMessage rejects direct device requests.
  const list = await askMain(current, 'lair:request', [{ kind: 'source-add-upload', projectId: meta.projectId, uploadId: meta.uploadId, name: meta.name, file: data }],
    ctx, undefined, false, false, id => { commit.pendingAppId = id; }) as ProjectSourceList | null;
  if (!list || typeof list.projectId !== 'string' || !Array.isArray(list.items)) throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '자료를 넣었는지 확인하지 못했어.');
  meta.sourceList = list;
  meta.state = 'committed';
  // Delete the file only after saving the result in metadata. A stable resource ID prevents duplicates on retry after persistence failure.
  const kept = await writeUploadMeta(folder, meta).then(() => true, () => false);
  if (kept) await rm(data, { force: true }).catch(() => undefined);
  return sourceCommitResult(device, ctx, list);
}

/**
 * For phone-source-upload results apply the sources.list projection (sourceListOf without absolute paths). Return the full list on web.
 * Keep the original PC list in metadata and project on each response for consistent retries.
 */
async function sourceCommitResult(device: DeviceRecord, ctx: RegistryAuthContext, list: ProjectSourceList): Promise<unknown> {
  if (device.kind !== 'phone') return list;
  const rows = await readBackend<{ projects?: Array<{ id: string; path: string }> }>({ kind: 'remote-rows' }, ctx);
  const body = answerBytes('sourceListOf', sourceInput(list, rows.projects?.find(item => item.id === list.projectId)?.path));
  if (!body.length) throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '결과를 확인하지 못했어.');
  return answerObject(body);
}

/** POST /lair/upload opens an upload and returns the chunk size. Delete unfinished uploads after 24 hours. */
async function handleUploadStart(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, web = false): Promise<void> {
  const { device, ctx } = web ? (await webHttpAuth(tunnel, request, { mutation: true })) : await authenticate(tunnel, request, true);
  try {
    guardRegistryUpload(ctx);
    canChange(device);
    const body = await readBody(request) as Record<string, unknown> | null;
    guardRegistryUpload(ctx);
    // Terminal copies are independent of sessions. Ordinary uploads become session attachments.
    const terminalCopy = body?.purpose === 'terminal';
    // Capture board images also stand alone and use separate original PNG and WebP thumbnail uploads.
    // Phones use board-media. Ignore device names in favor of fixed filenames.
    const boardCopy = body?.purpose === 'board';
    const boardPart: UploadMeta['boardPart'] = boardCopy ? (body?.part === 'thumb' ? 'thumb' : body?.part === 'clip' ? 'clip' : body?.part === 'original' || body?.part === undefined ? 'original' : undefined) : undefined;
    if (boardCopy) {
      if (!boardPart) throw refuseWire(403, 'unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
    }
    // Bind project resources to project IDs in metadata independently of sessions. Restrict phone access because these resources are shared.
    const themeCopy = body?.purpose === 'theme-package';
    if (themeCopy) {
      if (!web) throw refuseWire(403, 'unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
      guardRuntimeFeature('remote:theme-package');
    }
    const transferCopy = body?.purpose === 'transfer';
    const packageId = transferCopy ? uuid(body?.packageId) : undefined;
    const sourceCopy = body?.purpose === 'source';
    if (sourceCopy) {
      // Require advertised phone-source-upload for phones. Older PCs also advertise desktop source-upload, so ignore it here. Reject when runtimeFeatures omits phone support.
      if (device.kind === 'phone' && !runtimeFeatureSet().has('phone-source-upload')) throw refuseWire(403, 'unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
    }
    // Clients sending source uploads understand wire keys. Use default values for legacy Korean message fields.
    const sourceProjectId = sourceCopy ? uuid(body?.projectId, undefined, 'project') : undefined;
    const sessionId = terminalCopy || boardCopy || sourceCopy || transferCopy || themeCopy ? undefined : uuid(body?.sessionId, '대화 번호', 'session');
    const name = boardCopy ? (boardPart === 'thumb' ? 'thumb.webp' : boardPart === 'clip' ? 'clip.bin' : 'original.png') : uploadName(body?.name);
    const size = Number(body?.size);
    if (!Number.isSafeInteger(size) || size < 0) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.uploadSizeInvalid'), '올릴 파일 크기가 올바르지 않아.');
    let themeTransferScope: string | null | undefined;
    if (packageId) {
      const scope = await askMain(assertRegistryContext(ctx), 'internal:commit-upload', [{ purpose: 'transfer', packageId, checkTransfer: true }], ctx);
      guardRegistryUpload(ctx);
      if (scope !== null && typeof scope !== 'string') {
        throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '테마 받기 예약을 확인하지 못했어.');
      }
      if (scope === null && body?.themeTransfer === true) {
        throw refuseWire(404, 'not-found', wire('wireDoor.refuse.targetNotFound'), '테마 받기 예약을 찾지 못했어.');
      }
      themeTransferScope = scope;
    }
    if ((themeCopy || themeTransferScope) && size > THEME_PACKAGE.inputBytes) {
      throw refuseWire(413, 'too-large', wire('wireDoor.refuse.uploadMaxMiB', { max: THEME_PACKAGE.inputBytes / (1024 * 1024) }),
        '테마 파일이 너무 커.', { max: THEME_PACKAGE.inputBytes });
    }
    if (size > UPLOAD_LIMIT) throw refuseWire(413, 'too-large', wire('wireDoor.refuse.uploadMax'), '한 파일은 2 GiB까지 올릴 수 있어.', { max: UPLOAD_LIMIT });
    // Enforce board limits on upload (40 MiB original, 2 MiB thumbnail) and recheck in the runtime.
    if (boardCopy) {
      const max = boardPart === 'thumb' ? BOARD_THUMB_MAX_BYTES : boardPart === 'clip' ? BOARD_CLIP_BUNDLE_MAX_BYTES : BOARD_IMAGE_MAX_BYTES;
      if (size < 1 || size > max) throw refuseWire(413, 'too-large', wire('wireDoor.refuse.uploadMax'), boardPart === 'clip' ? '보드 영상이 너무 커.' : '보드 그림이 너무 커.', { max });
    }
    // Limit source copies to DOC_FILE_BYTES. The backend checks again at commit.
    if (sourceCopy && (size < 1 || size > DOC_FILE_BYTES)) throw refuseWire(413, 'too-large', wire('wireDoor.refuse.sourceTooBig'), '100 MiB를 넘는 파일은 자료로 넣을 수 없어.', { max: DOC_FILE_BYTES });
    const sha = body?.sha256;
    if (sha !== undefined && (typeof sha !== 'string' || !/^[a-f\d]{64}$/i.test(sha))) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.fileHashMalformed'), '파일 해시 모양이 틀려.');
    // Serialize counting through creation per device so concurrent starts cannot exceed the limit.
    // Web clients assign retry keys per File for session attachments. Ignore malformed UUIDs.
    const clientKey = typeof body?.clientKey === 'string' ? (() => { try { return uuid(body.clientKey); } catch { return undefined; } })() : undefined;
    let reused = false;
    const meta = await withUpload(`${device.id}/start`, ctx, async () => {
    try {
      guardRegistryUpload(ctx);
      // If a commit response was lost, reuse a committing or committed upload matching session, key, name and size.
      // Count unfinished uploads using openUploads criteria during the same scan to avoid reading directories twice.
      let scannedOpen: number | null = null;
      if (sessionId && clientKey) {
        const root = join(uploadsRoot(), device.id);
        const now = Date.now();
        let open = 0;
        for (const id of await readdir(root).catch(() => [] as string[])) {
          const prior = await readUploadMeta(join(root, id));
          if (isOpenUpload(prior, now)) open += 1;
          if (prior && prior.sessionId === sessionId && prior.clientKey === clientKey && prior.name === name && prior.size === size
            && now - Date.parse(prior.createdAt) <= UPLOAD_MS && (prior.state === 'committing' || uploadCommitted(prior))) {
            reused = true;
            return prior;
          }
        }
        scannedOpen = open;
      }
      if ((scannedOpen ?? await openUploads(device.id)) >= OPEN_UPLOADS) throw refuseWire(429, 'throttled', wire('wireDoor.refuse.uploadsTooMany'), '끝나지 않은 올리기가 너무 많아. 잠시 뒤 다시 해 줘.', { retryAfter: 60 });
      guardRegistryUpload(ctx);
      canChange(assertRegistryContext(ctx));
      const uploadId = randomUUID();
      const folder = join(uploadsRoot(), device.id, uploadId);
      let created = false;
      try {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        guardRegistryUpload(ctx);
        const made: UploadMeta = { uploadId, state: 'receiving', ...(themeCopy ? { purpose: 'theme-package' as const } : packageId ? { purpose: 'transfer' as const, packageId } : sessionId ? { sessionId, ...(clientKey ? { clientKey } : {}) } : boardCopy ? { purpose: 'board' as const, boardPart } : sourceProjectId ? { purpose: 'source' as const, projectId: sourceProjectId } : { purpose: 'terminal' as const }), name, size,
          themeTransferScope, ...(typeof sha === 'string' ? { sha256: sha.toLowerCase() } : {}), createdAt: new Date().toISOString() };
        await writeFile(join(folder, 'data'), '', { mode: 0o600 });
        guardRegistryUpload(ctx);
        await writeUploadMeta(folder, made);
        guardRegistryUpload(ctx);
        canChange(assertRegistryContext(ctx));
        created = true;
        return made;
      } catch (error) {
        if (!created) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      uploadExitError(ctx, error);
    }
    });
    guardRegistryUpload(ctx);
    if (web) door.event({ t: 'upload', id: meta.uploadId, device: device.id, hash: ctx.keyHash, epoch: ctx.registryEpoch, expires: Date.parse(meta.createdAt) + UPLOAD_MS });
    const payload = { uploadId: meta.uploadId, chunkSize: UPLOAD_CHUNK, expiresAt: new Date(Date.parse(meta.createdAt) + UPLOAD_MS).toISOString(), ...(reused ? { received: meta.size } : {}) };
    if (web) replyWeb(response, payload);
    else replyData(response, device, payload);
  } catch (error) {
    uploadExitError(ctx, error);
  }
}

/** PUT /lair/upload/<id>?offset=n resumes at the received position. Return received length on mismatch. */
async function handleUploadChunk(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, uploadId: string, url: URL, web = false): Promise<void> {
  const { device, ctx } = web ? (await webHttpAuth(tunnel, request, { uploadId })) : await authenticate(tunnel, request, true);
  guardRegistryUpload(ctx);
  canChange(device);
  const offset = Number(url.searchParams.get('offset'));
  const length = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > UPLOAD_PUT_MAX) {
    throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.chunkRange', { max: UPLOAD_PUT_MAX }), `조각은 1바이트부터 ${UPLOAD_PUT_MAX}바이트까지 보내 줘.`);
  }
  if (activeUploadCount(device.id, ctx.registryEpoch) >= 4) throw refuseWire(429, 'throttled', wire('wireDoor.refuse.chunkInProgress'), '올리는 중인 조각이 끝난 뒤 다시 해 줘.', { retryAfter: 2 });
  bumpActiveUpload(device.id, ctx.registryEpoch);
  const inflight = beginUploadChunkInflight(request, response, ctx);
  try {
    const received = await withUpload(`${device.id}/${uploadId}`, ctx, async () => {
      guardRegistryUpload(ctx);
      canChange(assertRegistryContext(ctx));
      const meta = await uploadMeta(device.id, uploadId, ctx);
      uploadChunkBlocked(meta);
      const folder = join(uploadsRoot(), device.id, uploadId);
      const data = join(folder, 'data');
      guardRegistryUpload(ctx);
      const handle = await openFile(data, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0)).catch(err => uploadExitError(ctx, err));
      try {
        guardRegistryUploadChunk(ctx, inflight);
        const current = Number((await handle.stat().catch(err => uploadExitError(ctx, err))).size);
        guardRegistryUploadChunk(ctx, inflight);
        if (offset !== current) throw refuseWire(409, 'conflict', wire('wireDoor.refuse.chunkOffsetDiffers'), '받은 곳과 보낸 위치가 달라. 받은 곳부터 다시 보내 줘.', { received: current });
        if (offset + length > meta.size) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.chunkOverSize'), '알린 크기보다 많이 보냈어.', { received: current });
        try { await writeUploadWriteIntent(folder, { uploadId, offset, at: new Date().toISOString() }); }
        catch (error) { uploadExitError(ctx, error); }
        let written = 0;
        try {
          for await (const chunk of request) {
            ensureUploadChunkInflightActive(inflight);
            guardRegistryUploadChunk(ctx, inflight);
            const bytes = chunk as Buffer;
            if (written + bytes.length > length) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.chunkSizeDiffers'), '조각 크기가 알린 것과 달라.');
            written += await writeUploadChunkBytes(handle, bytes, offset + written, ctx, inflight);
            ensureUploadChunkInflightActive(inflight);
            guardRegistryUploadChunk(ctx, inflight);
          }
        } catch (error) {
          await ensureChunkRollback(data, offset, folder, meta, device.id, uploadId, ctx, handle);
          if (error instanceof UploadInflightAbort) throw error;
          uploadExitError(ctx, error instanceof Refusal ? error : refuseWire(400, 'invalid-args', wire('wireDoor.refuse.chunkBroken'), '조각이 끊겼어. 받은 곳부터 다시 보내 줘.'));
        }
        if (written !== length) {
          await ensureChunkRollback(data, offset, folder, meta, device.id, uploadId, ctx, handle);
          throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.chunkBroken'), '조각이 끊겼어. 받은 곳부터 다시 보내 줘.', { received: offset });
        }
        try {
          await uploadFsyncHandle(handle);
          await handle.close();
        } catch (error) {
          await truncateChunkForRollback(handle, offset, folder, meta, device.id, uploadId, ctx);
          await closeChunkAfterRollback(handle, folder, meta, device.id, uploadId, ctx);
          uploadExitError(ctx, error);
        }
        return await finalizeChunkWrite(data, offset, written, folder, meta, device.id, uploadId, ctx, inflight);
      } catch (error) {
        await handle.close().catch(() => undefined);
        uploadExitError(ctx, error);
      }
    });
    guardRegistryUpload(ctx);
    canChange(assertRegistryContext(ctx));
    ensureUploadChunkInflightActive(inflight);
    if (web) replyWeb(response, { received });
    else replyData(response, device, { received });
  } catch (error) {
    if (error instanceof UploadInflightAbort) { finishUploadInflightAbort(response, ctx, error); return; }
    uploadExitError(ctx, error);
  } finally {
    endUploadChunkInflight(inflight);
    dropActiveUpload(device.id, ctx.registryEpoch);
  }
}

/** GET /lair/upload/<id> reports the received offset before resuming. */
async function handleUploadStatus(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, uploadId: string, web = false): Promise<void> {
  const { device, ctx } = web ? (await webHttpAuth(tunnel, request)) : await authenticate(tunnel, request, true);
  guardRegistryUpload(ctx);
  canChange(device);
  try {
    const snapshot = await withUpload(`${device.id}/${uploadId}`, ctx, async () => {
      const meta = await uploadMeta(device.id, uploadId, ctx);
      if (meta.state === 'unusable') throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadUnusable'), '올리기를 더 이상 쓸 수 없어. 취소하고 다시 시작해 줘.');
      let received = meta.size;
      if (!uploadCommitted(meta)) {
        const info = await stat(join(uploadsRoot(), device.id, uploadId, 'data')).catch(() => null);
        guardRegistryUpload(ctx);
        received = info?.size ?? 0;
      }
      guardRegistryUpload(ctx);
      return { received, size: meta.size, ...uploadStatusExtras(meta) };
    });
    if (web) replyWeb(response, snapshot);
    else replyData(response, device, snapshot);
  } catch (error) {
    uploadExitError(ctx, error);
  }
}

/**
 * POST /lair/upload/<id>/commit imports the complete file as a retained attachment via import-files once per upload.
 * Replay the original attachment ID if the commit response was lost.
 */
async function handleUploadCommit(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, uploadId: string, web = false): Promise<void> {
  const { device, ctx } = web ? (await webHttpAuth(tunnel, request, { mutation: true })) : await authenticate(tunnel, request, true);
  guardRegistryUpload(ctx);
  canChange(device);
  const commitInflight = beginUploadCommitInflight(request, response, ctx);
  try {
    const result = await withUpload(`${device.id}/${uploadId}`, ctx, async () => {
      ensureUploadCommitInflightActive(commitInflight);
      guardRegistryUpload(ctx);
      let meta = await loadUploadMeta(device.id, uploadId, ctx);
      guardRegistryUpload(ctx);
      // Only original board image commits include card position, pixels, source and thumbnail upload ID. Limit JSON to 4 KiB.
      const boardInput = meta.purpose === 'board' && meta.boardPart === 'original' ? boardCommitInput(await readBody(request, 4096)) : null;
      const clipBoardId = meta.purpose === 'board' && meta.boardPart === 'clip' ? boardClipBoardId(await readBody(request, 4096)) : null;
      if (meta.purpose === 'board' && meta.state === 'committed') return meta.boardCard ?? {};
      if (meta.purpose === 'source' && meta.state === 'committed') return meta.sourceList ? sourceCommitResult(device, ctx, meta.sourceList) : {};
      if (meta.purpose === 'terminal' && (meta.state === 'committing' || meta.recoveryIntent === 'terminal-rename')) {
        return finishTerminalUploadCommit(device.id, uploadId, join(uploadsRoot(), device.id, uploadId), meta, ctx, commitInflight);
      }
      const folder = join(uploadsRoot(), device.id, uploadId);
      const themeResultPath = join(folder, 'theme-inspection.json');
      if (meta.purpose === 'theme-package') {
        if (!web) throw refuseWire(403, 'unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
        guardRuntimeFeature('remote:theme-package');
        if (meta.state === 'committed') return JSON.parse(await readFile(themeResultPath, 'utf8')) as ThemePackageInspectResult;
      }
      const prior = uploadCommitResult(meta);
      if (prior) {
        if (meta.purpose === 'terminal' && meta.recoveryIntent === 'terminal-rename') {
          return finishTerminalUploadCommit(device.id, uploadId, join(uploadsRoot(), device.id, uploadId), meta, ctx, commitInflight);
        }
        return prior;
      }
      if (meta.state === 'unusable') throw refuseWire(409, 'conflict', wire('wireDoor.refuse.uploadUnusable'), '올리기를 더 이상 쓸 수 없어. 취소하고 다시 시작해 줘.');
      const data = join(folder, 'data');
      if (meta.state !== 'committing') {
        const received = (await stat(data).catch(err => uploadExitError(ctx, err))).size;
        guardRegistryUpload(ctx);
        ensureUploadCommitInflightActive(commitInflight);
        if (received !== meta.size) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.uploadIncomplete'), '아직 다 올리지 않았어.', { received: Math.max(0, received), size: meta.size });
        if (meta.sha256) await verifyUploadSha256(data, meta.sha256, ctx, commitInflight);
        guardRegistryUpload(ctx);
        ensureUploadCommitInflightActive(commitInflight);
        canChange(assertRegistryContext(ctx));
        meta.state = 'committing';
        await writeUploadMeta(folder, meta);
      }
      guardRegistryUpload(ctx);
      ensureUploadCommitInflightActive(commitInflight);
      if (meta.purpose === 'terminal') return finishTerminalUploadCommit(device.id, uploadId, folder, meta, ctx, commitInflight);
      if (meta.purpose === 'board' && clipBoardId) return finishBoardClipCommit(device, folder, meta, clipBoardId, ctx, commitInflight);
      if (meta.purpose === 'board') return finishBoardUploadCommit(device, folder, meta, boardInput, ctx, commitInflight);
      if (meta.purpose === 'source') return finishSourceUploadCommit(device, folder, meta, ctx, commitInflight);
      const named = join(folder, 'file', meta.name);
      await rm(join(folder, 'file'), { recursive: true, force: true });
      await mkdir(join(folder, 'file'), { mode: 0o700 });
      await linkNew(data, named);
      try {
        ensureUploadCommitInflightActive(commitInflight);
        const current = assertRegistryContext(ctx);
        canChange(current);
        guardRegistryUpload(ctx);
        const value = await askMain(current, 'internal:commit-upload', [{
          sessionId: meta.sessionId,
          uploadId,
          name: meta.name,
          purpose: meta.purpose,
          packageId: meta.packageId,
          themeTransferScope: meta.themeTransferScope,
        }], ctx, undefined, false, false, id => { commitInflight.pendingAppId = id; });
        if (meta.purpose === 'theme-package') {
          const inspection = value as ThemePackageInspectResult;
          await writeFile(themeResultPath, JSON.stringify(inspection), { mode: 0o600 });
          meta.state = 'committed';
          await writeUploadMeta(folder, meta);
          await rm(data, { force: true });
          await rm(join(folder, 'file'), { recursive: true, force: true }).catch(() => undefined);
          return inspection;
        }
        const attachment = value as { attachmentId?: unknown };
        if (typeof attachment?.attachmentId !== 'string') throw refuseWire(500, 'internal', wire('wireDoor.refuse.attachmentIdMissing'), '첨부 번호를 받지 못했어.');
        meta.attachmentId = attachment.attachmentId;
        meta.state = 'committed';
        await writeUploadMeta(folder, meta);
        await rm(data, { force: true });
        await rm(join(folder, 'file'), { recursive: true, force: true }).catch(() => undefined);
        return { attachmentId: meta.attachmentId };
      } catch (error) {
        if (meta.themeTransferScope && error instanceof Refusal && error.code === 'not-found') {
          await rm(folder, { recursive: true, force: true });
        } else if (!uploadCommitHostAccepted(commitInflight)) {
          await rm(join(folder, 'file'), { recursive: true, force: true }).catch(() => undefined);
        }
        throw error;
      }
    });
    guardRegistryUpload(ctx);
    try { ensureUploadCommitResponseAllowed(commitInflight); }
    catch (error) {
      if (error instanceof UploadInflightAbort) { finishUploadInflightAbort(response, ctx, error); return; }
      throw error;
    }
    if (web) {
      door.event({ t: 'upload-end', id: uploadId });
      replyWeb(response, result);
    } else replyData(response, device, result);
  } catch (error) {
    if (error instanceof UploadInflightAbort) { finishUploadInflightAbort(response, ctx, error); return; }
    uploadExitError(ctx, error);
  } finally {
    endUploadCommitInflight(commitInflight);
  }
}

/** DELETE /lair/upload/<id> cancels an upload. */
async function handleUploadCancel(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, uploadId: string, web = false): Promise<void> {
  const { device, ctx } = web ? (await webHttpAuth(tunnel, request, { mutation: true })) : await authenticate(tunnel, request, true);
  guardRegistryUpload(ctx);
  canChange(device);
  try {
    await withUpload(`${device.id}/${uploadId}`, ctx, async () => {
      try { await rm(join(uploadsRoot(), device.id, uploadId), { recursive: true, force: true }); }
      catch (error) { uploadExitError(ctx, error); }
    }, { staleOk: true });
  } catch (error) {
    if (error instanceof UploadInflightAbort) { finishUploadInflightAbort(response, ctx, error); return; }
    uploadExitError(ctx, error);
  }
  if (web) door.event({ t: 'upload-end', id: uploadId });
  if (response.writableEnded || response.destroyed) return;
  try {
    guardRegistryUpload(ctx);
    if (web) replyWeb(response, null);
    else replyData(response, device, null);
  } catch (error) {
    failure(response, undefined, error);
  }
}

/** GET /lair/web/file or thumb, POST /lair/web/grant and GET /lair/web/grant/<id>/… */
async function handleWebFile(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const { device, ctx } = await webHttpAuth(tunnel, request, { media: true });
  const target = webFileTargetOf(url, ctx);
  const patched = new URL(url.toString());
  patched.searchParams.delete('m');
  patched.searchParams.set('t', Buffer.from(JSON.stringify(target)).toString('base64url'));
  await handleFile(tunnel, request, response, patched, { device, ctx });
}

async function handleWebThumb(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const { device, ctx } = await webHttpAuth(tunnel, request, { media: true });
  const target = webFileTargetOf(url, ctx);
  const patched = new URL(url.toString());
  patched.searchParams.delete('m');
  patched.searchParams.set('t', Buffer.from(JSON.stringify(target)).toString('base64url'));
  await handleThumb(tunnel, request, response, patched, { device, ctx });
}

const BOARD_CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Read board images via GET /lair/board/<card ID>/<version>/<BOARD_FILE_VARIANTS variant> with desktop or phone board-media device keys, or GET /lair/web/board/… with cookies.
 * Build paths from validated lowercase UUIDs and versions 1–1e6. Stream immutable files asynchronously without invoking the runtime.
 * Read permission includes view-only devices.
 */
async function handleBoardImage(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, id: string, version: string, size: string, web: boolean): Promise<void> {
  const { device, ctx } = web ? await webHttpAuth(tunnel, request, { media: true }) : await authenticate(tunnel, request, true);
  await serveBoardFile(request, response, id, version, size, ctx);
}

const boardNotFound = () => refuseWire(404, 'not-found', wire('wireDoor.refuse.fileNotFound'), '파일을 찾지 못했어.');

/** Validate card ID, version and variant. Return 404 on mismatch. */
function boardTarget(id: string, version: string, size: string): { number: number; variant: (typeof BOARD_FILE_VARIANTS)[BoardFileVariant] } {
  const number = /^\d{1,7}$/.test(version) ? Number(version) : 0;
  if (!BOARD_CARD_ID.test(id) || number < 1 || number > 1_000_000 || !Object.prototype.hasOwnProperty.call(BOARD_FILE_VARIANTS, size)) throw boardNotFound();
  return { number, variant: BOARD_FILE_VARIANTS[size as BoardFileVariant] };
}

/** Reject linked boards or card directories. lstat both on every request to catch runtime changes. Return null if opening fails. */
async function openBoardFile(id: string, number: number, suffix: string): Promise<FileHandle | null> {
  const boardsRoot = join(dataDir, 'boards');
  const safe = await (async () => {
    const root = await lstat(boardsRoot);
    if (!root.isDirectory() || root.isSymbolicLink()) return false;
    const folder = await lstat(join(boardsRoot, id));
    return folder.isDirectory() && !folder.isSymbolicLink();
  })().catch(() => false);
  return safe ? await openFile(join(boardsRoot, id, `${number}-${suffix}`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null) : null;
}

/** Serve authenticated board files for device, web and playback token routes. headers adds response headers. */
async function serveBoardFile(request: IncomingMessage, response: ServerResponse, id: string, version: string, size: string, ctx: RegistryAuthContext, headers?: Record<string, string>): Promise<void> {
  const notFound = boardNotFound;
  const { number, variant } = boardTarget(id, version, size);
  const inflight = beginHttpInflight(response, ctx);
  guardRegistryHttp(ctx, inflight);
  const boardsRoot = join(dataDir, 'boards');
  const handle = await openBoardFile(id, number, variant.suffix);
  if (!handle) {
    prioritizeHttpRegistryError(ctx, inflight, notFound());
    throw notFound();
  }
  let handleOwned = true;
  try {
    guardRegistryHttp(ctx, inflight);
    const info = await handle.stat({ bigint: true });
    guardRegistryHttp(ctx, inflight);
    if (!info.isFile()) throw notFound();
    guardRegistryHttp(ctx, inflight);
    if ('stream' in variant) {
      // Video variants support ranges (206, 416 and If-Range). Transfer the open handle, ownership and stat data without reopening.
      // Link and authentication checks already passed. streamFile omits HEAD bodies. Cache versioned files long-term.
      handleOwned = false;
      await streamFile(request, response, { path: join(boardsRoot, id, `${number}-${variant.suffix}`), size: Number(info.size), modified: String(info.mtimeNs), type: variant.type,
        cache: 'private, max-age=31536000, immutable', ...(headers ? { headers } : {}) }, ctx, inflight, { handle, info });
      return;
    }
    inflight.headersSent = true;
    response.writeHead(200, { 'content-type': variant.type, 'content-length': String(info.size), 'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff', ...headers });
    if (request.method === 'HEAD' || !info.size) { response.end(); return; }
    const stream = handle.createReadStream({ autoClose: true });
    handleOwned = false;
    inflight.stream = stream;
    stream.on('error', () => { if (!inflight.cancelled) abortHttpInflightEntry(inflight); });
    stream.pipe(response);
  } catch (error) {
    if (error instanceof HttpInflightAbort) return;
    if (inflight.response.headersSent || inflight.headersSent) { abortHttpInflightEntry(inflight); return; }
    prioritizeHttpRegistryError(ctx, inflight, error);
    throw error;
  } finally {
    if (handleOwned) await handle.close().catch(() => undefined);
  }
}

const themeFileNotFound = () => refuseWire(404, 'not-found', wire('wireDoor.refuse.fileNotFound'), '파일을 찾지 못했어.');

/**
 * Apply theme file device and web authentication to scenes and video. Opaque web scene iframes cannot use cookies
 * for bundled files, so issue a single-scene read path only to the workspace.
 */
async function handleTheme(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, kind: string, rest: string, web: boolean): Promise<void> {
  const parts = rest.split('/');
  const [themeId, token, ...scenePath] = parts;
  const scene = kind === 'scene';
  if (scene && !isThemeId(themeId)) throw themeFileNotFound();
  const root = join(dataDir, 'themes');
  const tables = scene ? (themeScenes ??= sceneTables(root, false)) : undefined;
  let ctx: RegistryAuthContext;
  let scope: string | null = null;
  let path = parts.slice(1).join('/');
  if (web && scene && parts.length > 1) {
    const grant = webSceneGrants.get(token);
    if (!grant || grant.themeId !== themeId || grant.expiresAt <= Date.now() || (await door.auth(11, tunnel, request)).origin !== grant.parentOrigin) throw themeFileNotFound();
    ctx = grant.ctx;
    scope = `${grant.parentOrigin}/lair/web/theme/scene/${themeId}/${token}/`;
    path = scenePath.join('/');
  } else {
    const webGrant = web ? await webHttpAuth(tunnel, request, { media: true, fontMedia: true }) : null;
    const auth = webGrant ?? await authenticate(tunnel, request, true);
    if (!web && (kind === 'target' || auth.device.kind !== 'desktop')) throw themeFileNotFound();
    ctx = auth.ctx;
    if (webGrant && tables) {
      if (request.method !== 'GET' || !await tables(themeId).catch(() => null)) throw themeFileNotFound();
      assertRegistryContext(ctx);
      const key = randomBytes(24).toString('base64url');
      webSceneGrants.set(key, { ctx, themeId, parentOrigin: webGrant.origin, expiresAt: Date.now() + WEB_CANVAS_GRANT_MAX_MS });
      if (webSceneGrants.size > 512) {
        const oldest = webSceneGrants.keys().next().value;
        if (oldest !== undefined) webSceneGrants.delete(oldest);
      }
      replyWeb(response, { folder: `/lair/web/theme/scene/${themeId}/${key}/` });
      return;
    }
  }
  const target = kind === 'video' ? themeVideoTarget(parts) : themeFileTarget(kind, parts);
  if (!target && !tables) throw themeFileNotFound();
  const inflight = beginHttpInflight(response, ctx);
  guardRegistryHttp(ctx, inflight);
  // Serve target images only when currently visible items reference them. Pass the image name to the web target list check (remote:theme-read in desktop/remote-pc.ts).
  // Treat missing or unverifiable visible references as missing files. Skip this check for theme images, fonts and icons.
  if (kind === 'target' && target) {
    let referenced = false;
    try {
      referenced = (await askMain(assertRegistryContext(ctx), 'remote:theme-read', [target.name], ctx) as { referenced?: unknown } | null)?.referenced === true;
      guardRegistryHttp(ctx, inflight);
    } catch (error) {
      if (error instanceof HttpInflightAbort) return;
      prioritizeHttpRegistryError(ctx, inflight, error);
    }
    if (!referenced) {
      prioritizeHttpRegistryError(ctx, inflight, themeFileNotFound());
      throw themeFileNotFound();
    }
  }
  const sceneFile = tables ? await openThemeScene(root, tables, themeId, path) : null;
  const file = tables ? sceneFile : target ? await openThemeFile(root, target) : null;
  if (!file) {
    prioritizeHttpRegistryError(ctx, inflight, themeFileNotFound());
    throw themeFileNotFound();
  }
  let handleOwned = true;
  try {
    guardRegistryHttp(ctx, inflight);
    // Permissions may change between remote:theme-read and opening the file. Compare current registry permissions with ctx just before responding and report missing on mismatch.
    if ((kind === 'target' || scope) && door.check(ctx).permission !== ctx.permission) throw themeFileNotFound();
    const range = kind === 'video' || scene ? request.headers.range ?? null : null;
    const plan = themeStreamPlan(file.size, range, sceneFile?.entry);
    const isolation = scene ? {
      'content-security-policy': sceneCsp(scope ?? "'none'"),
      'referrer-policy': 'no-referrer',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    } : {};
    inflight.headersSent = true;
    response.writeHead(plan.status, { 'content-type': file.type, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff', ...plan.headers, ...isolation });
    if (request.method === 'HEAD' || plan.status === 416 || (!sceneFile?.entry && !file.size)) { response.end(); return; }
    const source = file.handle.createReadStream(plan.range ?? {});
    const stream = sceneFile?.entry ? withSceneTail(source) : source;
    handleOwned = false;
    inflight.stream = stream;
    stream.on('error', () => { if (!inflight.cancelled) abortHttpInflightEntry(inflight); });
    stream.pipe(response);
  } catch (error) {
    if (error instanceof HttpInflightAbort) return;
    if (inflight.response.headersSent || inflight.headersSent) { abortHttpInflightEntry(inflight); return; }
    prioritizeHttpRegistryError(ctx, inflight, error);
    throw error;
  } finally {
    if (handleOwned) await file.handle.close().catch(() => undefined);
  }
}

/**
 * POST /lair/board/<card ID>/<version>/<video variant> uses the phone board-media-play device key to issue a short-lived URL for one video.
 * Keep device keys out of the player. Check existence without reading the body.
 */
async function handleBoardPlayIssue(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, id: string, version: string, size: string): Promise<void> {
  const { device, ctx } = await authenticate(tunnel, request, true);
  const { number, variant } = boardTarget(id, version, size);
  if (!('stream' in variant)) throw boardNotFound();
  const handle = await openBoardFile(id, number, variant.suffix);
  if (!handle) throw boardNotFound();
  let isFile = false;
  try { isFile = (await handle.stat()).isFile(); } catch { /* Treat unreadable files as missing. */ } finally { await handle.close().catch(() => undefined); }
  if (!isFile) throw boardNotFound();
  assertRegistryContext(ctx);
  const issued = issueBoardPlay({ deviceId: ctx.deviceId, keyHash: ctx.keyHash, permission: device.permission, registryEpoch: ctx.registryEpoch, cardId: id, version: number, variant: size });
  reply(response, 200, { path: `/lair/board-play/${issued.token}`, expiresAt: issued.expiresAt });
}

/**
 * GET or HEAD /lair/board-play/<token> serves ranges for one video using only the token without a device key header.
 * Require the original registry epoch and an unrevoked device with matching key hash and permissions. Delete mismatched tokens and return 404.
 */
// Mark playback token contexts to interrupt only those transfers on permission changes.
const boardPlayContexts = new WeakSet<RegistryAuthContext>();

async function handleBoardPlay(request: IncomingMessage, response: ServerResponse, token: string): Promise<void> {
  const item = findBoardPlay(token);
  if (!item) throw boardNotFound();
  try {
    if (door.check(item).permission !== item.permission) throw boardNotFound();
  } catch (error) {
    if (!(error instanceof Refusal) || (error.status >= 500 && error.i18n?.key !== 'wireDoor.refuse.registryChanged')) throw error;
    deleteBoardPlay(token);
    throw boardNotFound();
  }
  touchBoardPlay(item);
  const ctx: RegistryAuthContext = { registryEpoch: item.registryEpoch, deviceId: item.deviceId, keyHash: item.keyHash, permission: item.permission };
  boardPlayContexts.add(ctx);
  // Each playback gets a fresh URL. Disable storage on both 206 and 416 to prevent retained copies after revocation.
  await serveBoardFile(request, response, item.cardId, String(item.version), item.variant, ctx, { 'referrer-policy': 'no-referrer', 'cache-control': 'private, no-store' });
}

async function handleWebDownload(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
  const { device, ctx } = await webHttpAuth(tunnel, request, { media: true });
  await handleDownload(tunnel, request, response, id, { device, ctx });
}

async function handleWebGrantIssue(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { device, ctx, origin } = await webHttpAuth(tunnel, request, { mutation: true });
  canChange(device);
  const body = await readBody(request) as { canvasId?: unknown } | null;
  canChange(assertRegistryContext(ctx));
  const canvasId = typeof body?.canvasId === 'string' && /^[0-9a-f-]{36}$/i.test(body.canvasId) ? body.canvasId.toLowerCase() : '';
  if (!canvasId) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.canvasIdInvalid'), '캔버스 번호가 올바르지 않아.');
  try {
    await askMain(device, 'internal:canvas-source', [canvasId, 'index.html'], ctx);
  } catch {
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.canvasNotFound'), '캔버스를 찾지 못했어.');
  }
  replyWeb(response, issueWebCanvasGrant(device, ctx, origin, canvasId));
}

async function handleWebGrantContent(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, grantId: string, pathname: string, canvas: { origin: string; parents: string[] } | null = null): Promise<void> {
  const grant = webCanvasGrants.get(grantId);
  if (!grant || grant.expiresAt <= Date.now()) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.isolatedReadExpired'), '격리 읽기 번호가 없거나 만료됐어.');
  if (grant.registryEpoch !== door.epoch) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.isolatedReadExpired'), '격리 읽기 번호가 없거나 만료됐어.');
  // Accept dedicated canvas requests only on the origin paired with the workspace that received the grant.
  if (canvas && !canvas.parents.includes(grant.parentOrigin)) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.isolatedReadExpired'), '격리 읽기 번호가 없거나 만료됐어.');
  let device: DeviceRecord | undefined;
  try {
    device = door.check(grant);
  } catch (error) {
    if (!(error instanceof Refusal) || error.status >= 500 || error.code === 'device-expired') throw error;
  }
  if (!device || device.permission !== grant.permission) {
    webCanvasGrants.delete(grantId);
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.isolatedReadExpired'), '격리 읽기 번호가 없거나 만료됐어.');
  }
  if (!pathname.startsWith('/') || pathname.includes('..') || pathname.includes('\0')) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.pathInvalid'), '경로가 올바르지 않아.');
  const inflight = beginHttpInflight(response, { registryEpoch: grant.registryEpoch, deviceId: grant.deviceId, keyHash: grant.keyHash, permission: grant.permission });
  const ctx = inflight.ctx;
  let source: { path?: unknown; size?: unknown; modified?: unknown; type?: unknown; internet?: unknown } | null;
  try {
    guardRegistryHttp(ctx, inflight);
    source = await askMain(device, 'internal:canvas-source', [grant.canvasId, pathname], ctx) as typeof source;
    guardRegistryHttp(ctx, inflight);
  } catch (error) {
    if (error instanceof HttpInflightAbort) return;
    prioritizeHttpRegistryError(ctx, inflight, error);
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.canvasFileNotFound'), '캔버스 파일을 찾지 못했어.');
  }
  ensureHttpInflightActive(inflight);
  if (!source || typeof source.path !== 'string' || !Number.isSafeInteger(source.size) || typeof source.modified !== 'string' || typeof source.type !== 'string') {
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.canvasFileNotFound'), '캔버스 파일을 찾지 못했어.');
  }
  const internet = source.internet === true;
  const isolation: Record<string, string> = {
    'referrer-policy': 'no-referrer',
    'content-security-policy': grantCanvasCsp(grant.parentOrigin, grantId, internet, canvas?.origin ?? null),
    // Sandbox frames have opaque origins, making even same-directory fetches cross-origin. Require the grant ID as on desktop canvases.
    'access-control-allow-origin': '*',
    // Block connections outside the response origin when internet access is disabled, matching desktop canvases.
    ...(internet ? {} : { 'connection-allowlist': '(response-origin)' }),
  };
  // Stream ranges for media without injected scrollbar styles (video, audio, images). Full 200 responses alone prevent browser video seeking.
  if (!canvasStyleFor(source.type)) {
    grant.expiresAt = Math.min(Date.now() + WEB_GRANT_MS, grant.issuedAt + WEB_CANVAS_GRANT_MAX_MS);
    await streamFile(request, response, { path: source.path, size: source.size as number, modified: source.modified, type: source.type, headers: isolation }, ctx, inflight);
    return;
  }
  const handle = await openFile(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.canvasFileNotFound'), '캔버스 파일을 찾지 못했어.');
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || Number(info.size) !== source.size) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.canvasFileNotFound'), '캔버스 파일을 찾지 못했어.');
    const data = request.method === 'HEAD' ? Buffer.alloc(0) : await handle.readFile();
    const style = request.method === 'GET' ? canvasStyleFor(source.type) : null;
    const offset = style ? canvasStyleOffset(data.subarray(0, CANVAS_STYLE_SCAN), data.length <= CANVAS_STYLE_SCAN) : null;
    const insert = style && offset !== null ? style : null;
    const length = data.length + (insert?.length ?? 0);
    grant.expiresAt = Math.min(Date.now() + WEB_GRANT_MS, grant.issuedAt + WEB_CANVAS_GRANT_MAX_MS);
    inflight.headersSent = true;
    response.writeHead(200, { 'content-type': source.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...isolation, 'content-length': length });
    if (insert && offset !== null) {
      response.write(data.subarray(0, offset));
      response.write(insert);
      response.end(data.subarray(offset));
    } else response.end(data);
  } finally { await handle.close().catch(() => undefined); }
}

/**
 * GET /lair/canvas/<id>/<path> serves only web assets under the HTML directory granted to that device by the host per canvas.ts.
 * Phones isolate via a local web server. Desktop clients substitute canvas scheme isolation headers. Isolate this response too.
 */
async function handleCanvas(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, canvasId: string, pathname: string): Promise<void> {
  const { device, ctx } = await authenticate(tunnel, request, true);
  const inflight = beginHttpInflight(response, ctx);
  let source: { path?: unknown; size?: unknown; modified?: unknown; type?: unknown } | null;
  try {
    guardRegistryHttp(ctx, inflight);
    source = await askMain(device, 'internal:canvas-source', [canvasId, pathname], ctx) as typeof source;
    guardRegistryHttp(ctx, inflight);
  }
  catch (error) {
    if (error instanceof HttpInflightAbort) return;
    prioritizeHttpRegistryError(ctx, inflight, error);
    if (error instanceof Refusal && error.code !== 'rejected') throw error;
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.canvasFileNotFound'), '캔버스 파일을 찾지 못했어.');
  }
  ensureHttpInflightActive(inflight);
  if (!source || typeof source.path !== 'string' || !Number.isSafeInteger(source.size) || typeof source.modified !== 'string' || typeof source.type !== 'string') {
    guardRegistryHttp(ctx, inflight);
    throw refuseWire(404, 'not-found', wire('wireDoor.refuse.canvasFileNotFound'), '캔버스 파일을 찾지 못했어.');
  }
  await streamFile(request, response, { path: source.path, size: source.size as number, modified: source.modified, type: source.type, sandbox: true }, ctx, inflight);
}

const DICTATION_MAX = PHONE_DEFAULTS.dictationMaxBytes;
const openDictations = new Map<string, { chunk: string; pcm: Buffer; timer: NodeJS.Timeout }>();
const dictationWrites = new Map<string, Promise<void>>();

async function readDictationBytes(request: IncomingMessage, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > length) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.dictationSizeDiffers'), '녹음 조각 크기가 알린 것과 달라.');
    chunks.push(chunk as Buffer);
  }
  if (size !== length) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.dictationBroken'), '녹음 조각이 끊겼어.');
  return Buffer.concat(chunks);
}

function forgetDictation(deviceId: string): void {
  const open = openDictations.get(deviceId);
  if (!open) return;
  clearTimeout(open.timer);
  openDictations.delete(deviceId);
}

function dictationPcm(deviceId: string, request: IncomingMessage, preview: boolean, bytes: Buffer): Buffer {
  const chunk = request.headers[PHONE_HEADERS.chunk.toLowerCase()];
  const offset = request.headers[PHONE_HEADERS.offset.toLowerCase()];
  if (chunk === undefined && offset === undefined && bytes.length) return bytes;
  if (typeof chunk !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(chunk) ||
      typeof offset !== 'string' || !/^(0|[1-9]\d{0,5})$/.test(offset) || Number(offset) % 2 ||
      (!bytes.length && (preview || offset === '0'))) {
    throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.dictationBroken'), '녹음 조각이 끊겼어.');
  }
  const start = Number(offset);
  if (start + bytes.length > DICTATION_MAX) throw refuseWire(413, 'too-large', wire('wireDoor.refuse.dictationMax'), '녹음 조각은 30초까지 보내 줘.', { max: DICTATION_MAX });
  let pcm = bytes;
  if (start) {
    const open = openDictations.get(deviceId);
    if (!open || open.chunk !== chunk || open.pcm.length < start) {
      throw refuseWire(409, 'invalid-args', wire('wireDoor.refuse.dictationBroken'), '녹음 조각이 끊겼어.');
    }
    // Phones retry from the last acknowledged position after lost responses. Commit only through speech end if it precedes the preview.
    const prefix = open.pcm.subarray(0, start);
    pcm = bytes.length ? Buffer.concat([prefix, bytes]) : prefix;
  }
  forgetDictation(deviceId);
  if (preview) {
    const timer = setTimeout(() => forgetDictation(deviceId), 60_000);
    timer.unref();
    openDictations.set(deviceId, { chunk, pcm, timer });
  }
  return pcm;
}

/**
 * POST /lair/dictation transcribes up to 30 s of 16 kHz mono 16-bit little-endian PCM via the host speech component.
 * Lair-Prompt carries up to 2000 UTF-8 characters encoded as base64url. Only this host receives audio and only the requesting device receives text.
 * POST /lair/web/dictation differs only in browser authentication and CSRF checks shared with web uploads.
 */
async function handleDictation(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse, web = false): Promise<void> {
  guardRuntimeFeature('internal:dictation');
  const { device, ctx } = web ? (await webHttpAuth(tunnel, request, { mutation: true })) : await authenticate(tunnel, request, true);
  canChange(device);
  const length = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(length) || length > DICTATION_MAX) throw refuseWire(413, 'too-large', wire('wireDoor.refuse.dictationMax'), '녹음 조각은 30초까지 보내 줘.', { max: DICTATION_MAX });
  const phone = !web && device.kind === 'phone';
  if (length < 0 || length % 2 || (!length && !phone)) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.dictationPcm'), '녹음 조각은 16비트 PCM이어야 해.');
  const header = request.headers[PHONE_HEADERS.prompt.toLowerCase()];
  let prompt = '';
  if (typeof header === 'string' && header) {
    if (!/^[A-Za-z0-9_-]{1,12000}$/.test(header)) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.dictationHintMalformed'), '받아쓰기 힌트 모양이 틀려.');
    prompt = Buffer.from(header, 'base64url').toString('utf8');
    if (prompt.length > 2000) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.dictationHintLong'), '받아쓰기 힌트는 2000자까지야.');
  }
  const preview = phone && request.headers[PHONE_HEADERS.preview.toLowerCase()] === '1';
  const ordered = phone && request.headers[PHONE_HEADERS.chunk.toLowerCase()] !== undefined;
  // Receive bodies concurrently but preserve save order per phone. Waiting for recognition and response would delay commits.
  const previous = ordered ? dictationWrites.get(device.id) : undefined;
  const body = readDictationBytes(request, length);
  // Preserve ordering even if an intermediate request disconnects.
  const received = previous ? Promise.allSettled([previous, body]).then(([, result]) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  }) : body;
  const stored = received.then(bytes => {
    const current = assertRegistryContext(ctx);
    canChange(current);
    return { current, pcm: phone ? dictationPcm(current.id, request, preview, bytes) : bytes };
  });
  if (ordered) {
    const done = (): void => {
      if (dictationWrites.get(device.id) === turn) dictationWrites.delete(device.id);
    };
    const turn = stored.then(done, done);
    dictationWrites.set(device.id, turn);
  }
  const { current, pcm } = await stored;
  const started = Date.now();
  // Lair-Partial: 1 streams partial results as newline-delimited JSON (application/x-ndjson). Otherwise send one legacy { text, ms } response.
  const streaming = request.headers[PHONE_HEADERS.partial.toLowerCase()] === '1';
  let streamed = false;
  const writeLine = (line: unknown): void => {
    if (response.writableEnded || response.destroyed) return;
    if (!streamed) { streamed = true; response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' }); }
    response.write(`${JSON.stringify(line)}\n`);
  };
  let value: { text?: unknown; raw?: unknown } | null;
  try {
    value = await askMain(current, 'internal:dictation', [new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), prompt, streaming, preview], ctx, undefined, false, false, undefined,
      streaming ? text => writeLine({ partial: text }) : undefined) as { text?: unknown; raw?: unknown } | null;
  } catch (error) {
    // After streaming starts, report errors on the last line because status is fixed.
    if (!streamed) throw error;
    writeLine({ error: { code: error instanceof Refusal ? error.code : 'internal', message: error instanceof Error ? error.message : String(error), ...(error instanceof Refusal && error.i18n ? { i18n: error.i18n } : {}) } });
    response.end();
    return;
  }
  const answer = { text: typeof value?.text === 'string' ? value.text : '', ms: Date.now() - started,
    ...(!phone && typeof value?.raw === 'string' ? { raw: value.raw } : {}) };
  if (streaming) { writeLine({ final: true, ...answer }); response.end(); return; }
  // Return a flat response like other /lair/web/* routes.
  if (web) replyWeb(response, answer);
  else replyData(response, current, answer);
}

/**
 * Clean temporary uploads after 24 hours and downloads after 1 hour without recurring timers waking the PC.
 * Check at startup and after requests. If items remain, schedule one wake at the earliest expiry.
 * Expire upload directories from createdAt like their records. Fall back to directory modification time for unreadable records.
 */
async function cleanTransfers(): Promise<void> {
  const now = Date.now();
  let next = Infinity;
  for (const [root, lifetime] of [[uploadsRoot(), UPLOAD_MS], [downloadsRoot(), DOWNLOAD_MS], [terminalCopiesRoot(), UPLOAD_MS]] as const) {
    for (const deviceId of await readdir(root).catch(() => [] as string[])) {
      for (const id of await readdir(join(root, deviceId)).catch(() => [] as string[])) {
        const info = await stat(join(root, deviceId, id)).catch(() => null);
        if (!info) continue;
        const created = root === uploadsRoot() ? Date.parse((await readUploadMeta(join(root, deviceId, id)))?.createdAt ?? '') : NaN;
        const since = Number.isFinite(created) ? created : info.mtimeMs;
        if (now - since > lifetime && !uploadQueues.has(`${deviceId}/${id}`)) await rm(join(root, deviceId, id), { recursive: true, force: true }).catch(() => undefined);
        else next = Math.min(next, Math.max(since + lifetime + 1000, now + 60_000));
      }
    }
  }
  if (Number.isFinite(next)) cleanBy(next);
}

let cleanTimer: ReturnType<typeof setTimeout> | null = null;
let cleanAt = Infinity;
/** Schedule temporary directory cleanup by at, preserving any earlier scheduled run. */
function cleanBy(at: number): void {
  if (cleanTimer && cleanAt <= at) return;
  if (cleanTimer) clearTimeout(cleanTimer);
  cleanAt = at;
  cleanTimer = setTimeout(() => { cleanTimer = null; cleanAt = Infinity; void cleanTransfers(); }, Math.max(1000, at - Date.now()));
  cleanTimer.unref();
}

// ---------------------------------------------------------------------------
// Host window actions from main to gateway
// ---------------------------------------------------------------------------

/**
 * Close downgraded desktop and phone viewers immediately after saving, before the auth ACK can delay input and video shutdown by up to 30 s.
 * Saved permissions block reconnection. Repeating closure during cleanup is harmless.
 */
function closeDowngradedScreen(deviceId: string, permission: DevicePermission): void {
  if (permission !== 'full' && screenViewer?.device.id === deviceId) closeScreenViewer(screenViewer, SCREEN_CLOSE.permission, 'permission');
}

/** Shared cleanup for host permission changes and remote downgrades. */
function afterPermissionChange(deviceId: string, permission: DevicePermission): void {
  broadcastApp({ t: 'event', channel: 'remote:permission', args: [permission] }, deviceId);
  announceDevicesChanged();
  phoneEvents.deviceChanged(deviceId, permission);
  // Terminal and display streams read permissions on connection. Disconnect to enforce new permissions on reconnect. View-only devices cannot reopen display streams.
  for (const client of terminalClients.values()) if (client.device.id === deviceId) client.socket.close(4005, 'permission');
  closeDowngradedScreen(deviceId, permission);
  if (permission !== 'full') { purgeWebGrants(deviceId); forgetDictation(deviceId); }
  // Close preview tunnels on downgrade to view-only because host loopback requires full access.
  if (permission !== 'full') for (const entry of [...previewTunnels]) if (entry.device.id === deviceId) closePreviewTunnel(entry, 4005, 'permission');
}

/**
 * Playback tokens bind to permissions at issuance. On changes invalidate tokens and end token transfers while preserving device key and web board reads.
 * Run immediately after updating the registry, before awaiting device-auth, to stop transfers under old permissions.
 */
function endBoardPlay(deviceId: string): void {
  deleteBoardPlayDevice(deviceId);
  for (const entry of [...httpInflight]) if (entry.ctx.deviceId === deviceId && boardPlayContexts.has(entry.ctx)) abortHttpInflightEntry(entry);
}

async function hostOp(request: HostOp, deviceId?: string): Promise<{ value?: unknown }> {
  if (!door) throw new WireError(wire('wireDoor.host.doorNotReady'), '원격 문이 준비되지 않았어.');
  try {
    const result = await door.call({ t: 'host', request, remote: Boolean(deviceId) }) as { host: null } | null;
    // A rebuilt registry also clears the failure recorded when the first write failed.
    if (request.op === 'new-registry') startFailure = null;
    return { value: result === null ? null : status() };
  } finally {
    if (request.op === 'new-registry' && !door.phase) {
      cleanupDevices = [];
      cleanupTasks.clear();
      screenCleanupCompleted.clear();
    }
  }
}

async function performDoorEffect(op: Effect, blob: Buffer): Promise<void> {
  switch (op[0]) {
    case 'load': {
      const { registry, ...loaded } = await registryLoad(join(dataDir, 'remote'), door.signal);
      door.event({ t: 'loaded', job: op[1], ...loaded }, registry);
      return;
    }
    case 'write':
    case 'replace':
    case 'finish': {
      if (op[0] === 'replace') cleanupDevices = captureRegistryDeviceSnapshot();
      const written = await registryWrite(join(dataDir, 'remote'), op, blob, door.signal);
      door.event({ t: 'written', job: op[1], ...written });
      return;
    }
    case 'auth': {
      const devices: RegistryDeviceLiveAuth[] = JSON.parse(blob.toString('utf8', op[2], op[2] + op[3]));
      send({ kind: 'device-auth', doorInstanceId, revision: op[1], devices });
      return;
    }
    case 'body': {
      const call = op[1];
      const input = requestInputs.get(call);
      if (!input) return;
      try {
        const body = await readBody(input.request);
        input.push = (body as { push?: unknown } | null)?.push;
        door.event({ t: 'body', call }, JSON.stringify(body));
      } catch (error) { door.bodyFailed(call, error); }
      return;
    }
    case 'owner': {
      const job = op[1];
      try {
        const owner = await readTailscaleOwner();
        if ('login' in owner) door.event({ t: 'owner', job, login: owner.login });
        else door.event({ t: 'owner', job, unknown: owner.unknown, i18n: owner.unknownI18n });
      } catch {
        const i18n = wire('wireDoor.refuse.tailscaleOwnerStatusUnread');
        door.event({ t: 'owner', job, unknown: wireKo(i18n), i18n });
      }
      return;
    }
    case 'links':
      webLinks = new Map(op[1]);
      closeStaleWebLinks();
      return;
    case 'disconnect': return disconnectDevice(op[1], op[2]);
    case 'downgrade':
      endBoardPlay(op[1]);
      closeDowngradedScreen(op[1], op[2]);
      return;
    case 'permission': return afterPermissionChange(op[1], op[2]);
    case 'forget': phoneApprovalsV2.delete(op[1]); return;
    case 'devices-changed': return announceDevicesChanged();
    case 'status': return pushStatus();
    case 'notify': return notifyHost(op[1]);
    case 'log': return log(op[1]);
    case 'touch': return touch(op[1], op[2]);
    case 'send': return send(op[1]);
    case 'reset-begin': {
      const job = op[1];
      try {
        invalidateHttpInflightOnReset();
        invalidateUploadInflightOnReset();
        phone.clearPicks();
        await establishHostResetBarrier(randomUUID(), op[2]);
        door.event({ t: 'barrier', job, ok: true });
      } catch (error) {
        door.event({ t: 'barrier', job, ok: false, message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    case 'reset-commit':
      phoneApprovalsV2.clear();
      for (const id of openDictations.keys()) forgetDictation(id);
      purgeWebGrants();
      void pushes.forgetParticipation();
      pushes.clearDeferred();
      return;
    case 'reset-clean': {
      const failed = await cleanupRegistryEpochConnections(op[2]);
      door.event({ t: 'cleaned', job: op[1], failed });
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------


function route(tunnel: Tunnel) {
  return (request: IncomingMessage, response: ServerResponse) => {
    cleanBy(Date.now() + 600_000);
    void (async () => {
      try {
        // Inside try: a target such as `//` throws, and an uncaught throw here ends the server before any auth.
        const url = new URL(request.url ?? '/', 'http://localhost');
        const path = url.pathname;
        const { canvas: canvasHost, r } = door.front(tunnel, path, request);
        if (r && r.code !== 'web-unavailable') throw r;
        // Dedicated canvas origins paired to workspace Hosts accept only granted canvas file reads. Return missing for everything else.
        if (canvasHost) {
          if (request.method !== 'GET' && request.method !== 'HEAD') throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
          // Probe without a grant ID using a gateway-specific value readable only by workspaces sharing this canvas origin.
          if (path === WEB_CANVAS_PING_PATH) {
            const origin = typeof request.headers.origin === 'string' ? request.headers.origin : null;
            response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', vary: 'Origin',
              ...(origin && canvasHost.parents.includes(origin) ? { 'access-control-allow-origin': origin } : {}) });
            response.end(request.method === 'HEAD' ? undefined : canvasHost.probe);
            return;
          }
          const grantPath = webGrantPath(path);
          if (!grantPath) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
          return await handleWebGrantContent(tunnel, request, response, grantPath.id, grantPath.subpath, canvasHost);
        }
        if (path === '/lair/web' && (request.method === 'GET' || request.method === 'HEAD')) {
          response.writeHead(308, { Location: '/lair/web/', 'cache-control': 'no-store' });
          response.end();
          return;
        }
        if (r) throw r;
        if (path.startsWith('/lair/web/') || path === '/lair/web') {
          const wsOnly = path === '/lair/web/app' || path === '/lair/web/terminal' || path === '/lair/web/screen';
          if (wsOnly) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
          const webGrant = webGrantPath(path);
          const webUpload = /^\/lair\/web\/upload\/([0-9a-f-]{36})(\/commit)?$/i.exec(path);
          const webDownload = /^\/lair\/web\/download\/([0-9a-f-]{36})$/i.exec(path);
          const webBoard = /^\/lair\/web\/board\/([0-9a-f-]{36})\/(\d{1,7})\/([a-z0-9-]{1,16})$/.exec(path);
          const webTheme = /^\/lair\/web\/theme\/([a-z]+)\/([^?#]+)$/.exec(path);
          const webApi = Boolean(webBoard) || Boolean(webTheme) || path === '/lair/web/bootstrap' || path === '/lair/web/register' || path === '/lair/web/session' || path === '/lair/web/logout'
            || path === '/lair/web/upload' || path === '/lair/web/dictation' || path === '/lair/web/file' || path === '/lair/web/thumb' || path === '/lair/web/grant'
            || Boolean(webUpload) || Boolean(webDownload) || Boolean(webGrant);
          if ((request.method === 'GET' || request.method === 'HEAD') && !webApi) {
            const { canvas } = await door.auth(9, tunnel, request);
            const relKey = path === '/lair/web/' || path === '/lair/web' ? 'index.html' : path.replace(/^\/lair\/web\//, '');
            let session = false;
            if (webStaticAccess(relKey) === 'session') {
              await door.auth(10, tunnel, request);
              session = true;
            }
            const staticPath = path === '/lair/web/' || path === '/lair/web' ? '/lair/web/index.html' : path;
            if (await serveWebStatic(webStaticRoot, request, response, staticPath, { session, canvasOrigin: canvas })) return;
          }
          if (request.method === 'GET' && path === '/lair/web/bootstrap') return await handleDoorRequest('bootstrap', tunnel, request, response);
          if (request.method === 'POST' && path === '/lair/web/register') return await handleDoorRequest('web-register', tunnel, request, response);
          if (request.method === 'GET' && path === '/lair/web/session') return await handleDoorRequest('session', tunnel, request, response);
          if (request.method === 'POST' && path === '/lair/web/logout') return await handleDoorRequest('logout', tunnel, request, response);
          if (request.method === 'POST' && path === '/lair/web/upload') return await handleUploadStart(tunnel, request, response, true);
          if (request.method === 'POST' && path === '/lair/web/dictation') return await handleDictation(tunnel, request, response, true);
          if (webUpload && !webUpload[2] && request.method === 'PUT') return await handleUploadChunk(tunnel, request, response, webUpload[1].toLowerCase(), url, true);
          if (webUpload && !webUpload[2] && request.method === 'GET') return await handleUploadStatus(tunnel, request, response, webUpload[1].toLowerCase(), true);
          if (webUpload && !webUpload[2] && request.method === 'DELETE') return await handleUploadCancel(tunnel, request, response, webUpload[1].toLowerCase(), true);
          if (webUpload && webUpload[2] && request.method === 'POST') return await handleUploadCommit(tunnel, request, response, webUpload[1].toLowerCase(), true);
          if ((request.method === 'GET' || request.method === 'HEAD') && path === '/lair/web/file') return await handleWebFile(tunnel, request, response, url);
          if ((request.method === 'GET' || request.method === 'HEAD') && path === '/lair/web/thumb') return await handleWebThumb(tunnel, request, response, url);
          if (webBoard && (request.method === 'GET' || request.method === 'HEAD')) return await handleBoardImage(tunnel, request, response, webBoard[1], webBoard[2], webBoard[3], true);
          if (webTheme && (request.method === 'GET' || request.method === 'HEAD')) return await handleTheme(tunnel, request, response, webTheme[1], webTheme[2], true);
          if (webDownload && (request.method === 'GET' || request.method === 'HEAD')) return await handleWebDownload(tunnel, request, response, webDownload[1].toLowerCase());
          if (request.method === 'POST' && path === '/lair/web/grant') return await handleWebGrantIssue(tunnel, request, response);
          if (webGrant && (request.method === 'GET' || request.method === 'HEAD')) {
            return await handleWebGrantContent(tunnel, request, response, webGrant.id, webGrant.subpath);
          }
          throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
        }
        if (request.method === 'POST' && url.pathname === '/lair/reverse') return await receiveInvite(tunnel, request, response);
        if (request.method === 'GET' && tunnel === 'tailscale' && url.pathname === '/lair/nearby') {
          const { reply: nearby } = await door.auth(12, tunnel, request);
          return reply(response, nearby.status, nearby.body);
        }
        if (request.method === 'POST' && url.pathname === '/lair/register') return await handleDoorRequest('register', tunnel, request, response);
        if (request.method === 'POST' && url.pathname === '/lair/hello') return await handleDoorRequest('hello', tunnel, request, response);
        if (request.method === 'POST' && url.pathname === '/lair/call') return await handleCall(tunnel, request, response);
        if (request.method === 'POST' && url.pathname === '/lair/upload') return await handleUploadStart(tunnel, request, response);
        if (request.method === 'POST' && url.pathname === '/lair/dictation') return await handleDictation(tunnel, request, response);
        const upload = /^\/lair\/upload\/([0-9a-f-]{36})(\/commit)?$/.exec(url.pathname);
        if (upload && !upload[2] && request.method === 'PUT') return await handleUploadChunk(tunnel, request, response, upload[1], url);
        if (upload && !upload[2] && request.method === 'GET') return await handleUploadStatus(tunnel, request, response, upload[1]);
        if (upload && !upload[2] && request.method === 'DELETE') return await handleUploadCancel(tunnel, request, response, upload[1]);
        if (upload && upload[2] && request.method === 'POST') return await handleUploadCommit(tunnel, request, response, upload[1]);
        if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/lair/file') return await handleFile(tunnel, request, response, url);
        if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/lair/thumb') return await handleThumb(tunnel, request, response, url);
        const board = /^\/lair\/board\/([0-9a-f-]{36})\/(\d{1,7})\/([a-z0-9-]{1,16})$/.exec(url.pathname);
        if (board && (request.method === 'GET' || request.method === 'HEAD')) return await handleBoardImage(tunnel, request, response, board[1], board[2], board[3], false);
        const theme = /^\/lair\/theme\/([a-z]+)\/([^?#]+)$/.exec(url.pathname);
        if (theme && (request.method === 'GET' || request.method === 'HEAD')) return await handleTheme(tunnel, request, response, theme[1], theme[2], false);
        if (board && request.method === 'POST') return await handleBoardPlayIssue(tunnel, request, response, board[1], board[2], board[3]);
        const boardPlay = /^\/lair\/board-play\/([A-Za-z0-9_-]{32})$/.exec(url.pathname);
        if (boardPlay && (request.method === 'GET' || request.method === 'HEAD')) return await handleBoardPlay(request, response, boardPlay[1]);
        const canvas = /^\/lair\/canvas\/([0-9a-f-]{36})(\/.+)$/.exec(url.pathname);
        if (canvas && (request.method === 'GET' || request.method === 'HEAD')) return await handleCanvas(tunnel, request, response, canvas[1], canvas[2]);
        const download = /^\/lair\/download\/([0-9a-f-]{36})$/.exec(url.pathname);
        if (download && (request.method === 'GET' || request.method === 'HEAD')) return await handleDownload(tunnel, request, response, download[1]);
        throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
      } catch (error) { failure(response, undefined, error); }
    })();
  };
}

function listen(tunnel: Tunnel, portNumber: number): Promise<void> {
  return new Promise(resolve => {
    const server = createServer({ requestTimeout: 60_000 }, route(tunnel));
    server.headersTimeout = 20_000;
    const desktopProtocols = (protocols: Set<string>) => (protocols.size === 0 ? '' : false);
    const webProtocols = (protocols: Set<string>) => (protocols.size === 1 && protocols.has(WEB_CONTRACT) ? WEB_CONTRACT : false);
    // Compress repetitive app state JSON. Exclude frequent small terminal chunks because ws ignores threshold with context takeover enabled.
    const appDeflate = { threshold: 1024, zlibDeflateOptions: { level: 1 } };
    const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: appDeflate, handleProtocols: desktopProtocols });
    const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false, handleProtocols: desktopProtocols });
    const webWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: appDeflate, handleProtocols: webProtocols });
    const webTerminalWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false, handleProtocols: webProtocols });
    // Disable WebSocket compression for precompressed video. Clipboard text is the largest client message (1 MiB).
    const screenWss = new WebSocketServer({ noServer: true, maxPayload: 2 * SCREEN_CLIPBOARD_MAX, perMessageDeflate: false, handleProtocols: desktopProtocols });
    const webScreenWss = new WebSocketServer({ noServer: true, maxPayload: 2 * SCREEN_CLIPBOARD_MAX, perMessageDeflate: false, handleProtocols: webProtocols });
    // Terminal input is the largest phone event message (1 MiB).
    const eventsWss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
    // Forward raw preview bytes without compression. Client chunks are small TCP reads.
    const previewWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false, handleProtocols: desktopProtocols });
    previewWss.on('headers', (headers, request) => {
      const owner = previewOwners.get(request);
      if (owner) headers.push(`${PREVIEW_OWNER_HEADER}: ${encodeURIComponent(owner)}`);
    });
    server.on('upgrade', (request, socket, head) => {
      // A client reset while auth is pending must not end the server.
      socket.on('error', () => undefined);
      void (async () => {
        try {
          const url = new URL(request.url ?? '/', 'http://localhost');
          const { canvas, r } = door.front(tunnel, url.pathname, request);
          // Phone sockets allow Origin. Apply the legacy browser refusal only on desktop routes.
          if (r && (r.code === 'origin-mismatch' || url.pathname.startsWith('/lair/web/'))) throw r;
          // Reject every socket on dedicated canvas origins reserved for granted file reads.
          if (canvas) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
          if (url.pathname.startsWith('/lair/web/')) {
            const { device, ctx, origin: webOrigin, originId: webOriginId } = await door.auth(8, tunnel, request);
            if (url.pathname === '/lair/web/screen') {
              if (device.permission !== 'full') throw refuseWire(403, 'view-only', wire('wireDoor.refuse.viewOnly'), '이 기기는 보기만 할 수 있어.');
              if (!webScreenSupported()) throw refuseWire(403, 'unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
              if (!settings.screen?.enabled) throw refuseWire(403, 'screen-off', wire('wireDoor.refuse.screenOff'), '원격 화면이 꺼져 있어.');
              webScreenWss.handleUpgrade(request, socket, head, ws => {
                ws.on('error', () => undefined);
                touch(device.id, tunnel);
                ws.on('message', () => touch(device.id, tunnel));
                openScreenViewer(ws, device, ctx, { origin: webOrigin, originId: webOriginId });
                closeStaleWebLinks();
              });
              return;
            }
            if (url.pathname === '/lair/web/terminal') {
              webTerminalWss.handleUpgrade(request, socket, head, ws => {
                ws.on('error', () => undefined);
                touch(device.id, tunnel);
                verifiedWebRequests.set(request, { deviceId: device.id, ctx, tunnel });
                const client: TerminalClient = { socket: ws, device, v: randomUUID(), regEpoch: door.epoch, lastInAt: Date.now(), authCtx: ctx, webOrigin, webOriginId };
                terminalClients.set(client.v, client);
                noteConnections();
                ws.on('message', data => { client.lastInAt = Date.now(); touch(device.id, tunnel); handleTerminalMessage(client, data.toString()); });
                ws.on('close', () => {
                  client.closing = true;
                  if (terminalClients.get(client.v) !== client) return;
                  terminalClients.delete(client.v);
                  noteConnections();
                  if (client.regEpoch === door.epoch) terminalPort?.postMessage({ t: 'gone', v: client.v });
                });
                closeStaleWebLinks();
              });
              return;
            }
            if (url.pathname !== '/lair/web/app') throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
            webWss.handleUpgrade(request, socket, head, ws => {
              ws.on('error', () => undefined);
              touch(device.id, tunnel);
              verifiedWebRequests.set(request, { deviceId: device.id, ctx, tunnel });
              const client: AppClient = { socket: ws, device, authCtx: ctx, tunnel, regEpoch: door.epoch, lastInAt: Date.now(), kind: 'webtrusted', webOrigin, webOriginId, elicitation: announcesElicitation(request), approvalMode: announcesElicitation(request, GUEST_FEATURE_APPROVAL_MODE), sessionProject: announcesElicitation(request, GUEST_FEATURE_SESSION_PROJECT), chatFolder: announcesElicitation(request, GUEST_FEATURE_CHAT_FOLDER), engineUpdate: announcesElicitation(request, GUEST_FEATURE_ENGINE_UPDATE), memoryExpiry: announcesElicitation(request, GUEST_FEATURE_MEMORY_EXPIRY), remoteTemp: announcesElicitation(request, GUEST_FEATURE_REMOTE_TEMP), appActions: announcesElicitation(request, GUEST_FEATURE_APP_ACTIONS), appActionsV2: announcesElicitation(request, GUEST_FEATURE_APP_ACTIONS_V2), asyncQuestions: announcesElicitation(request, GUEST_FEATURE_ASYNC_QUESTIONS), delegationAccounts: announcesElicitation(request, GUEST_FEATURE_DELEGATION_ACCOUNTS), roleTargets: announcesElicitation(request, GUEST_FEATURE_ROLE_TARGETS), appCommands: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS), appCommandsV2: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V2), appCommandsV3: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V3), appCommandsV4: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V4), appCommandsV5: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V5), appCommandsV6: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V6), appCommandsV7: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V7), appCommandsV8: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V8), appCommandsV9: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V9),replyParts: announcesElicitation(request, GUEST_FEATURE_REPLY_PARTS), connectionId: randomUUID() };
              appClients.add(client);
              webClientsById.set(client.connectionId, client);
              noteConnections();
              ws.on('message', data => { client.lastInAt = Date.now(); touch(device.id, tunnel); void handleAppMessage(client, data.toString()); });
              ws.on('close', () => {
                appClients.delete(client);
                noteConnections();
                markPendingAppDeliveryStale(client);
                // Stop this connection's Chrome streams and clear subscriptions on close, revocation or registry cleanup.
                webClientsById.delete(client.connectionId);
                send({ kind: 'chrome-closed', connectionId: client.connectionId });
                send({ kind: 'app-connection-closed', connectionId: client.connectionId });
              });
              ws.send(JSON.stringify({ t: 'hello', value: helloFor(device, null, true), web: { contract: WEB_CONTRACT } }));
              closeStaleWebLinks();
            });
            return;
          }
          if (url.pathname === '/lair/events') {
            // Phone events require the version header negotiated at handshake.
            const { device, ctx: eventsAuth } = await authenticate(tunnel, request, true, false);
            // Reserve phone events for phones. Desktop clients use only the version-checked app channel.
            if (device.kind !== 'phone') throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
            // Record connections only after successful upgrade. Invalid WebSocket headers yielding 400 do not count.
            // authenticate already verified the header as a supported integer. Use it as this connection's version.
            const contract = Number(request.headers['lair-contract']);
            const structured = contract >= 2 && phoneFeatureOf(device.id, eventsAuth, request, 'approvals-v2');
            const recordScope = phoneFeatureOf(device.id, eventsAuth, request, 'record-scope');
            const more = { elicitation: phoneFeatureOf(device.id, eventsAuth, request, 'elicitation-answer'), browser: phoneFeatureOf(device.id, eventsAuth, request, 'browser-approvals') };
            eventsWss.handleUpgrade(request, socket, head, ws => { touch(device.id, tunnel); openPhoneEvents(ws, device, tunnel, contract, structured, recordScope, more); });
            return;
          }
          if (url.pathname === '/lair/screen' && request.headers['lair-remote-version'] === undefined) {
            // Phone and tablet remote-screen via PATHS.screen uses the desktop handler with phone authentication.
            // After upgrade report permission or settings refusals with one notice, REMOTE_SCREEN_CLOSE.refused and a reason code.
            // Skip rejectLegacyBrowser as for phone event sockets because phone WebSockets may include Origin.
            const { device } = await authenticate(tunnel, request, true, false);
            if (device.kind !== 'phone') throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
            const refusal = phoneScreenRefusal(device, Boolean(settings.screen?.enabled), webScreenSupported());
            screenWss.handleUpgrade(request, socket, head, ws => {
              ws.on('error', () => undefined);
              if (refusal) { closeRefusedPhoneScreen(ws, refusal); return; }
              touch(device.id, tunnel);
              ws.on('message', () => touch(device.id, tunnel));
              openScreenViewer(ws, device);
            });
            return;
          }
          if (url.pathname !== '/lair/app' && url.pathname !== '/lair/terminal' && url.pathname !== '/lair/screen' && url.pathname !== '/lair/preview-tunnel') throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
          if (r) throw r;
          const { device, ctx: authCtx } = await authenticate(tunnel, request, false, false);
          // Reserve the version-header display route for desktop and web clients. Check phones before version validation to avoid mismatch notices. Phones must use PATHS.screen.
          if (url.pathname === '/lair/screen' && device.kind !== 'desktop') throw refuseWire(404, 'not-found', wire('wireDoor.refuse.routeNotFound'), '없는 경로야.');
          const version = Number(request.headers['lair-remote-version']);
          // Include host app version and build for authenticated clients to resolve mismatches.
          if (!Number.isInteger(version) || version < REMOTE_MIN_VERSION || version > REMOTE_VERSION) {
            throw refuseWire(426, 'version-mismatch', wire('wireDoor.refuse.appVersionMismatch'), '이 앱과 연결한 컴퓨터의 앱 버전이 맞지 않아.', { remote: { min: REMOTE_MIN_VERSION, max: REMOTE_VERSION }, appVersion, appBuild });
          }
          if (url.pathname === '/lair/screen') {
            // Require full access and host enablement for remote display.
            if (device.permission !== 'full') throw refuseWire(403, 'view-only', wire('wireDoor.refuse.screenViewOnly'), '이 기기는 보기만 할 수 있어. 원격 화면은 전체 권한 기기만 볼 수 있어.');
            if (!settings.screen?.enabled) throw refuseWire(403, 'screen-off', wire('wireDoor.refuse.screenOffSettings'), '연결한 컴퓨터의 설정에서 원격 화면이 꺼져 있어. 연결한 컴퓨터 앞에서 설정 > 원격 연결 > 원격 화면을 켜 줘.');
            screenWss.handleUpgrade(request, socket, head, ws => { touch(device.id, tunnel); ws.on('message', () => touch(device.id, tunnel)); openScreenViewer(ws, device); });
            return;
          }
          if (url.pathname === '/lair/preview-tunnel') {
            // Full-access desktop clients only. Exclude web routes and upgrade after checks and TCP connection.
            await openPreviewTunnel(previewWss, tunnel, request, socket, head, url, device);
            return;
          }
          // Record only upgraded connections passing version and permission checks.
          if (url.pathname === '/lair/terminal') {
            terminalWss.handleUpgrade(request, socket, head, ws => {
              touch(device.id, tunnel);
              const client: TerminalClient = { socket: ws, device, v: randomUUID(), regEpoch: door.epoch, lastInAt: Date.now() };
              terminalClients.set(client.v, client);
              noteConnections();
              ws.on('message', data => { client.lastInAt = Date.now(); touch(device.id, tunnel); handleTerminalMessage(client, data.toString()); });
              ws.on('close', () => {
                if (terminalClients.get(client.v) !== client) return;
                terminalClients.delete(client.v);
                noteConnections();
                if (client.regEpoch === door.epoch) terminalPort?.postMessage({ t: 'gone', v: client.v });
              });
            });
            return;
          }
          wss.handleUpgrade(request, socket, head, ws => {
            touch(device.id, tunnel);
            const client: AppClient = { socket: ws, device, authCtx, tunnel, regEpoch: door.epoch, lastInAt: Date.now(), kind: 'app', elicitation: announcesElicitation(request), approvalMode: announcesElicitation(request, GUEST_FEATURE_APPROVAL_MODE), sessionProject: announcesElicitation(request, GUEST_FEATURE_SESSION_PROJECT), chatFolder: announcesElicitation(request, GUEST_FEATURE_CHAT_FOLDER), engineUpdate: announcesElicitation(request, GUEST_FEATURE_ENGINE_UPDATE), memoryExpiry: announcesElicitation(request, GUEST_FEATURE_MEMORY_EXPIRY), remoteTemp: announcesElicitation(request, GUEST_FEATURE_REMOTE_TEMP), appActions: announcesElicitation(request, GUEST_FEATURE_APP_ACTIONS), appActionsV2: announcesElicitation(request, GUEST_FEATURE_APP_ACTIONS_V2), asyncQuestions: announcesElicitation(request, GUEST_FEATURE_ASYNC_QUESTIONS), delegationAccounts: announcesElicitation(request, GUEST_FEATURE_DELEGATION_ACCOUNTS), roleTargets: announcesElicitation(request, GUEST_FEATURE_ROLE_TARGETS), appCommands: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS), appCommandsV2: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V2), appCommandsV3: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V3), appCommandsV4: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V4), appCommandsV5: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V5), appCommandsV6: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V6), appCommandsV7: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V7), appCommandsV8: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V8), appCommandsV9: announcesElicitation(request, GUEST_FEATURE_APP_COMMANDS_V9),replyParts: announcesElicitation(request, GUEST_FEATURE_REPLY_PARTS), connectionId: randomUUID() };
            appClients.add(client);
            // Desktop clients can view host Chrome tabs. Route Chrome events only to this connection by ID.
            webClientsById.set(client.connectionId, client);
            noteConnections();
            ws.on('message', data => { client.lastInAt = Date.now(); touch(device.id, tunnel); void handleAppMessage(client, data.toString()); });
            cancelGoneTimer(device.id);
            ws.on('close', () => {
              appClients.delete(client);
              noteConnections();
              markPendingAppDeliveryStale(client);
              webClientsById.delete(client.connectionId);
              send({ kind: 'chrome-closed', connectionId: client.connectionId });
              send({ kind: 'app-connection-closed', connectionId: client.connectionId });
              if (client.regEpoch !== door.epoch) return;
              if (![...appClients].some(item => item.device.id === client.device.id)) {
                scheduleDeviceGone(client.device.id, client.regEpoch);
              }
              for (const [id, item] of pendingApp) {
                if (item.client !== client) continue;
                if (item.tracked || item.preserveResult) { item.client = undefined; item.delivery = 'stale'; continue; }
                if (item.timer) clearTimeout(item.timer);
                pendingApp.delete(id); item.reject(new WireError(wire('wireDoor.refuse.hostLinkLost'), '연결한 컴퓨터의 앱 연결이 끊겼어.'));
              }
            });
            ws.send(JSON.stringify({ t: 'hello', value: helloFor(device, null) }));
          });
        } catch (error) {
          const refusal = error instanceof Refusal ? error : refuseWire(500, 'internal', wire('wireDoor.refuse.doorFailed'), '원격 문에서 처리하지 못했어.');
          // Only authenticated version mismatches include detail with accepted versions, host version and build.
          const detail = refusal.code === 'version-mismatch' && refusal.detail !== undefined ? { detail: refusal.detail } : {};
          const text = JSON.stringify({ ok: false, error: { code: refusal.code, message: refusal.message, ...detail, ...(refusal.i18n ? { i18n: refusal.i18n } : {}) } });
          socket.end(`HTTP/1.1 ${refusal.status} Refused\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`);
        }
      })();
    });
    server.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      listeningText[tunnel] = process.platform === 'win32' && code === 'EACCES'
        ? wire('wireDoor.status.portReserved', { port: portNumber })
        : wire('wireDoor.status.portFailed', { port: portNumber, reason: error instanceof Error ? error.message : String(error) });
      resolve();
    });
    server.listen(portNumber, '127.0.0.1', () => {
      if (doorClosing) server.close();
      else { listeningText[tunnel] = null; servers.push(server); }
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Startup and messages
// ---------------------------------------------------------------------------

async function start(message: Extract<DoorInbound, { kind: 'init' }>): Promise<void> {
  doorClosing = false;
  dataDir = message.dataDir;
  appVersion = message.appVersion;
  appBuild = message.appBuild;
  hostOs = message.hostOs as NodeJS.Platform;
  packaged = message.packaged === true;
  settings = message.settings;
  sshLinkSource = message.ssh ?? null;
  appPorts = Array.isArray(message.appPorts) ? message.appPorts.filter(port => Number.isInteger(port)) : [];
  startFailure = null;
  door = createDoor({ instance: doorInstanceId, config: {
    ...doorConfig(), appVersion, appBuild, hostOs, packaged, password: message.password,
  } }, { perform: performDoorEffect });
  for (const update of beforeInit.splice(0)) onDoorInbound(update);
  receiptDisk?.close();
  receiptDisk = ReceiptStore.open(dataDir, log);
  // Main owns policy and provider settings. Missing init values imply default policy and no providers.
  await loadSeen();
  // Open listeners even for unreadable registries. Reject requests until a local reset restores service immediately.
  await door.call({ t: 'start' });
  if (doorClosing) return;
  if (settings.tailscale.enabled) await listen('tailscale', settings.tailscale.port);
  if (doorClosing) return;
  if (settings.cloudflare.enabled) await listen('cloudflare', settings.cloudflare.port);
  if (doorClosing) return;
  webStaticRoot = loadWebStaticRoot(join(dataDir, 'web')) ?? (fallbackWebRoot ? loadWebStaticRoot(fallbackWebRoot) : null);
  door.event({ t: 'config', ...doorConfig() });
  void cleanTransfers();
  send({ kind: 'ready', status: status(), doorInstanceId });
  door.event({ t: 'opened' });
}

function onDoorInbound(message: DoorInbound, ports?: DoorPort[]): void {
  if (!door && !startFailure && (message.kind === 'password' || message.kind === 'control-lock' ||
      message.kind === 'settings' || message.kind === 'ssh-link' || message.kind === 'host')) {
    beforeInit.push(message);
    return;
  }
  if (message.kind === 'ssh-link') {
    sshLinkSource = message.ssh;
    if (door) door.event({ t: 'config', ...doorConfig() });
    return;
  }
  if (message.kind === 'reverse-result') { reverseResults.get(message.id)?.(message.ok); return; }
  if (message.kind === 'terminal-port') {
    const next = ports?.[0];
    if (next) setTerminalPort(next);
    return;
  }
  if (message.kind === 'screen-port') {
    const next = ports?.[0];
    if (next) setScreenPort(next);
    return;
  }
  if (message.kind === 'screen-state' || message.kind === 'screen-event' || message.kind === 'screen-kick' || message.kind === 'screen-ready' || message.kind === 'screen-cleanup-done') { onScreenDoorMessage(message); return; }
  if (message.kind === 'init') {
    // Restore input blocking before opening listeners if the gateway restarted during restart or restore preparation.
    transition = message.transition === true;
    void start(message).catch(error => {
      if (doorClosing) return;
      // The core already logged and localized a fatal first registry write.
      const reason = error instanceof Error ? error.message : String(error);
      const text = error instanceof WireError ? error.i18n : wire('wireDoor.status.doorStartFailed', { reason });
      if (!(error instanceof WireError)) log(`원격 문을 켜지 못했어 · ${reason}`);
      startFailure = { reason: 'unreadable', detail: wireKo(text), detailI18n: text };
      send({ kind: 'ready', status: status(), doorInstanceId });
    });
    return;
  }
  if (message.kind === 'host') {
    void hostOp(message.request, typeof message.deviceId === 'string' ? message.deviceId : undefined).then(
      result => { send({ kind: 'host-result', id: message.id, ok: true, value: result.value }); pushStatus(); },
      error => send({ kind: 'host-result', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error), ...(wireOf(error) ? { i18n: wireOf(error) } : {}) }));
    return;
  }
  if (message.kind === 'control-lock') {
    controlLocked = message.locked;
    door?.event({ t: 'lock', on: message.locked });
    return;
  }
  if (message.kind === 'transition') { transition = message.on; return; }
  if (message.kind === 'password') { door?.event({ t: 'password', generation: message.generation, hash: message.hash }); return; }
  if (message.kind === 'settings') {
    const pushWasOn = pushEnabled();
    settings = message.settings;
    if (pushWasOn && !pushEnabled()) pushes.clearProgress(); // Clear progress tracking and timers immediately when all notifications are disabled.
    door?.event({ t: 'config', ...doorConfig() });
    if (!settings.screen?.enabled && screenViewer) {
      sendScreenJson(screenViewer, { t: 'notice', message: '연결한 컴퓨터에서 원격 화면을 껐습니다.' });
      closeScreenViewer(screenViewer, SCREEN_CLOSE.ended, 'screen-off');
    }
    pushStatus();
    return;
  }
  if (message.kind === 'app-command') {
    send({ kind: 'app-command-sent', id: message.id, sent: deliverAppCommand(message.deviceId, message.connectionId, message.doorInstanceId, message.call) });
    return;
  }
  if (message.kind === 'chrome-send') { deliverChrome(message); return; }
  if (message.kind === 'app-host-accepted') {
    const pending = pendingApp.get(message.id);
    if (!pending || pending.doorInstanceId !== message.doorInstanceId) return;
    if (pending.execution === 'queued' || pending.execution === 'sent' || pending.execution === 'cancel-pending') {
      pending.execution = 'host-accepted';
      clearPendingAppTimer(pending);
    }
    return;
  }
  if (message.kind === 'app-partial') {
    const pending = pendingApp.get(message.id);
    if (pending && pending.doorInstanceId === message.doorInstanceId && typeof message.text === 'string') pending.onPartial?.(message.text);
    return;
  }
  if (message.kind === 'app-request-cancel-outcome') {
    finishAppRequestCancelOutcome(message.id, message.doorInstanceId, message.outcome);
    return;
  }
  if (message.kind === 'registry-reset-barrier-done') {
    if (typeof message.doorInstanceId === 'string') finishResetBarrierWait(message.barrierId, message.doorInstanceId);
    return;
  }
  if (message.kind === 'registry-epoch-cleanup-done') {
    if (typeof message.doorInstanceId === 'string') finishHostCleanupWait(message.cleanupId, message.epoch, message.ok, message.doorInstanceId);
    return;
  }
  if (message.kind === 'app-reply') {
    if (message.doorInstanceId !== doorInstanceId) return;
    const pending = pendingApp.get(message.id);
    if (!pending || pending.doorInstanceId !== message.doorInstanceId) return;
    const wasHostAccepted = pending.execution === 'host-accepted';
    pending.execution = 'settled';
    pendingApp.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    const staleEpoch = pending.ctx.registryEpoch !== door.epoch;
    const keep = pending.preserveResult || wasHostAccepted;
    if (staleEpoch && !keep) {
      pending.reject(refuseWire(503, 'registry-blocked', wire('wireDoor.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.'));
      return;
    }
    if (message.ok) pending.resolve(message.value);
    else {
      const shaped = deviceRefusal(message.code, message.error ?? '연결한 컴퓨터가 거절했어.', message.detail, message.i18n);
      if (typeof message.code === 'string' && message.code !== shaped.code) log(`호스트 거절 코드를 약속 코드로 바꿈 · ${message.code} → ${shaped.code}`);
      pending.reject(new Refusal(statusFor(shaped.code), shaped.code, shaped.message, shaped.detail, shaped.i18n));
    }
    return;
  }
  if (message.kind === 'app-event') {
    // Use engine terminal status changes only for phone notifications. Exclude desktop client windows.
    if (message.channel === 'remote:terminal-state') { terminalPush(message.args[0]); return; }
    // Main signals possible absence on screen lock or workspace backgrounding. Decide presence here.
    if (message.channel === 'remote:pc-away') { pushes.pcAway(); return; }
    // For version 31 watch targets '<device ID>/<page subscription ID>', send only to that device and append the subscription ID for page-specific routing.
    // Older clients ignore the trailing argument and retain existing behavior.
    const pageSlash = (message.channel === 'lair:file-changed' || message.channel === 'lair:workspace-changed') && typeof message.deviceId === 'string' ? message.deviceId.indexOf('/') : -1;
    const eventDeviceId = pageSlash > 0 ? message.deviceId!.slice(0, pageSlash) : message.deviceId;
    const eventArgs = pageSlash > 0 ? [...message.args, Number(message.deviceId!.slice(pageSlash + 1))] : message.args;
    if (message.channel === 'lair:changed') {
      // Batch changes by recipient scope every 250 ms per session and 500 ms globally without session IDs.
      const sessionKey = message.args[0] ?? 'all';
      // Use distinct keys for scoped global events such as pane-sets to avoid overwriting ordinary global events.
      // Forward settings flags only to phones. Preserve web global batches and ordering.
      const web = message.args[2] === 'settings' ? { ...message, args: message.args.slice(0, 2) } : message;
      (message.args[0] == null ? globalChangedPacer : changedPacer).push(JSON.stringify([sessionKey, !!message.tempOnly, message.deviceId ?? null, message.exceptDeviceId ?? null, web.args[2] ?? null]), web);
    } else {
      broadcastApp({ t: 'event', channel: message.channel, args: eventArgs }, eventDeviceId, message.exceptDeviceId, { channel: message.channel, args: eventArgs }, message.tempOnly);
    }
    // Exclude temporary session events from phones. If altArgs supplies counts or similar values, send only those excluding temporary sessions.
    if (!message.tempOnly) feedPhone(message.channel, message.args, eventDeviceId, message.exceptDeviceId);
    else if (message.tempOnly.altArgs) feedPhone(message.channel, message.tempOnly.altArgs, eventDeviceId, message.exceptDeviceId);
    return;
  }
  if (message.kind === 'backend-port') {
    const next = ports?.[0];
    if (next) {
      setBackendPort(next);
      phoneEvents.changed(null);
      // When runtime readiness delays port attachment, prompt workspaces whose earlier reads failed to refresh.
      broadcastApp({ t: 'event', channel: 'lair:changed', args: [null] }, undefined, undefined, { channel: 'lair:changed', args: [null] });
    }
    return;
  }
  if (message.kind === 'device-auth-ack') {
    door?.event({ t: 'ack', instance: message.doorInstanceId, revision: message.revision });
    return;
  }
  if (message.kind === 'shutdown') {
    doorClosing = true;
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
    if (seenPushTimer) { clearTimeout(seenPushTimer); seenPushTimer = null; }
    pushes.clearDeferred();
    changedPacer.dispose();
    globalChangedPacer.dispose();
    door?.event({ t: 'shutdown' });
    beforeInit.length = 0;
    cleanupTasks.clear();
    cleanupDevices = [];
    for (const id of openDictations.keys()) forgetDictation(id);
    stopConnectedTimer();
    for (const client of appClients) client.socket.close(1001, 'shutdown');
    phoneEvents.closeAll(1001, 'shutdown');
    for (const client of terminalClients.values()) client.socket.close(1001, 'shutdown');
    if (screenViewer) closeScreenViewer(screenViewer, SCREEN_CLOSE.shutdown, 'shutdown');
    for (const server of servers) server.close();
    // Mark active calls interrupted on next startup to prevent reruns.
    receiptDisk?.close();
    receiptDisk = null;
    if (seenTimer) { clearTimeout(seenTimer); void writeFile(seenPath(), JSON.stringify(seen), { mode: 0o600 }).finally(() => shutdownHook()); }
    else setTimeout(() => shutdownHook(), 50);
  }
}

export function startRemoteRuntime(options: RemoteRuntimeStartOptions): void {
  parentPort = options.port;
  shutdownHook = options.onShutdown;
  fallbackWebRoot = options.webRoot;
  runtimeFeatureList = options.runtimeFeatures ?? null;
  runtimeFeatureSetCache = null;
  options.port.onMessage((data, ports) => onDoorInbound(data as DoorInbound, ports));
}
