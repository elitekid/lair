// Open the Chrome extension's local socket once at desktop main process startup.
// Use Unix sockets on macOS and Linux or Windows named pipes. Regenerate the path and random secret in user-only browser-bridge/browser-bridge.json under app data each launch.
// The host sends {type:'auth', secret} first. On success send bridge.status {app:connected} and negotiate versions via extension hello.
// Assign browserId from hello browser.name with -2, -3 and subsequent suffixes for collisions. Persist instanceId mappings in instances.json. Match requests by ID and deadline.
// tabs.ts and view.ts handle tab actions and presentation via request and onEvent.
import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { systemPowerShellPath } from '../../../backend/windows-system';
import { ACL_MODIFY_MASK, ACL_UNSAFE_MASK, privatePathFault, readAclVerdict, readDataDirectoryVerdict, type PrivatePathKind } from '../../private-path-acl';
import { t } from '../../../shared/i18n/desktop-browser';
import { createFrameReader, encodeFrame, MAX_FRAME_BYTES } from './wire';

export const BRIDGE_PROTOCOL = 1;
const AUTH_MS = 5000;
const MAX_AUTH_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Reject outgoing requests exceeding Chrome's 1MB limit before sending. */
const MAX_TO_EXTENSION = 1024 * 1024 - 1024;
/** Limit persisted extension instanceId to browserId mappings. Evict oldest first. */
const MAX_REMEMBERED = 64;
const BROWSER_ID = /^[A-Za-z0-9_-]{1,40}$/;

export interface BridgeBrowser { name: string; version: string; engineVersion?: string }
/** instanceId persists per extension installation. sessionId changes each browser launch. Older extensions lack both. */
export interface BridgeConnectionInfo { browserId: string; browser: BridgeBrowser; platform: string; extensionVersion: string; capabilities: string[]; instanceId?: string; sessionId?: string;
  /** Chrome file URL access permission. Absent in older extensions. */
  fileAccess?: boolean }
export interface BridgeError { code: string; message: string; data?: unknown }
export class BridgeRequestError extends Error {
  constructor(readonly code: string, message: string, readonly data?: unknown) { super(message); }
}

interface Pending { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout }
interface Connection {
  socket: Socket;
  info: BridgeConnectionInfo | null;
  pending: Map<string, Pending>;
}

export interface BridgeServerDeps {
  dataDirectory: string;
  appVersion: string;
  log(line: string): void;
  /** Connection list changes on successful hello or disconnect. */
  onConnections(list: BridgeConnectionInfo[]): void;
  /** Extension events such as tabs.updated and screencast.frame. */
  onEvent(browserId: string, method: string, params: Record<string, unknown>): void;
  onShare(connection: BridgeConnectionInfo, params: Record<string, unknown>, expiresAt: number): Promise<void>;
  /** Incompatible extension version for the update notice or null when none remain. */
  onVersionMismatch(extensionVersion: string | null): void;
}

export interface BridgeServer {
  bridgeFile: string;
  connections(): BridgeConnectionInfo[];
  request(browserId: string, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** Send input events and acknowledgments without replies. Return false on rejection and optionally report socket write status by callback. */
  notify(browserId: string, method: string, params: Record<string, unknown>, written?: (error?: Error | null) => void): boolean;
  close(): Promise<void>;
}

/** Windows checks via private-path-acl.ts. Check data for modification, check folder for modification then lock and validate strictly, and validate record strictly. Reject all reparse points. */
async function checkBridgeAcl(path: string, kind: 'data' | 'folder' | 'record'): Promise<void> {
  const steps: Array<[number, boolean]> = kind === 'record' ? [[ACL_UNSAFE_MASK, false]]
    : kind === 'folder' ? [[ACL_MODIFY_MASK, false], [ACL_UNSAFE_MASK, true]] : [[ACL_MODIFY_MASK, false]];
  for (const [mask, lock] of steps) {
    const verdict = kind === 'data' ? await readDataDirectoryVerdict(path, true) : await readAclVerdict(path, true, mask, lock);
    if (verdict !== 'ok') throw new Error('browser-bridge: ACL check failed');
  }
}

// Elevated apps' default pipe DACL lacks write access for unelevated hosts.
// Require both user SID and logon SID in one conditional ACE.
// WindowsIdentity.Groups filters out the logon SID, so run whoami /logonid with the same token.
// libuv uses GENERIC_READ | GENERIC_WRITE = 0x120089 | 0x120116. WriteData alone
// cannot satisfy GENERIC_WRITE because it includes CreateNewInstance (0x4).
const PIPE_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 0 }

$name = $env:LAIR_BRIDGE_PIPE
if ($name -cnotmatch '^lair-browser-bridge-[0-9a-f]{32}$') { throw 'Invalid pipe name' }
$whoami = [IO.Path]::Combine([Environment]::SystemDirectory, 'whoami.exe')
$logon = ((& $whoami /logonid) -join ' ').Trim()
if ($LASTEXITCODE -ne 0 -or $logon -cnotmatch '^S-1-5-5-[0-9]+-[0-9]+$') { throw 'Invalid logon SID' }
$user = $identity.User.Value
$pipe = [IO.Pipes.NamedPipeClientStream]::new(
  '.', $name, [IO.Pipes.PipeAccessRights]'ReadWrite, ReadPermissions, ChangePermissions',
  [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Anonymous,
  [IO.HandleInheritability]::None)
try {
  $pipe.Connect(1000)
  $acl = $pipe.GetAccessControl()
  $section = [Security.AccessControl.AccessControlSections]::Access
  $dacl = $acl.GetSecurityDescriptorSddlForm($section)
  $rule = "(XA;;0x12019f;;;$user;(Member_of {SID($logon)}))"
  $acl.SetSecurityDescriptorSddlForm($dacl + $rule, $section)
  $pipe.SetAccessControl($acl)
} finally {
  $pipe.Dispose()
}
`;

async function grantBridgePipeAccess(name: string): Promise<void> {
  const encoded = Buffer.from(PIPE_ACL_SCRIPT, 'utf16le').toString('base64');
  await promisify(execFile)(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...process.env, LAIR_BRIDGE_PIPE: name },
    windowsHide: true,
    timeout: 5000,
  });
}

function assertPrivatePath(path: string, kind: PrivatePathKind): void {
  if (privatePathFault(path, kind)) throw new Error(`browser-bridge: unsafe ${kind} permissions`);
}

function secretMatches(expected: Buffer, given: unknown): boolean {
  if (typeof given !== 'string' || given.length !== expected.length * 2 || !/^[0-9a-f]+$/.test(given)) return false;
  return timingSafeEqual(expected, Buffer.from(given, 'hex'));
}

export async function startBridgeServer(deps: BridgeServerDeps): Promise<BridgeServer> {
  const secret = randomBytes(32);
  const dataDirectory = await realpath(deps.dataDirectory);
  const folder = join(dataDirectory, 'browser-bridge');
  const bridgeFile = join(folder, 'browser-bridge.json');
  const temporary = join(folder, `bridge-${randomBytes(12).toString('hex')}.tmp`);
  const windows = process.platform === 'win32';
  let settingPipeAcl = windows;
  let socketFolder: string | undefined;
  let ready = false;
  let published = false;
  const live = new Map<string, Connection>();
  const sockets = new Set<Socket>();
  let sequence = 0;

  const list = () => [...live.values()].flatMap(item => item.info ? [item.info] : []);
  const send = (connection: Connection, message: unknown, written?: (error?: Error | null) => void): boolean => {
    const frame = encodeFrame(message);
    if (frame.length > MAX_TO_EXTENSION || !connection.socket.writable) return false;
    connection.socket.write(frame, written);
    return true;
  };

  /**
   * Reuse browserId on extension reconnect to recover tab IDs and ownership. Persist mappings in browser-bridge/instances.json
   * so profiles retain IDs across restarts regardless of connection order, avoiding swaps between chromium and chromium-2.
   */
  const byInstance = new Map<string, string>();
  const issued = new Set<string>();
  const instancesFile = join(folder, 'instances.json');
  let saving: Promise<void> = Promise.resolve();
  const loadInstances = async (): Promise<void> => {
    const text = await readFile(instancesFile, 'utf8').catch(() => null);
    if (!text) return;
    let saved: unknown;
    try { saved = JSON.parse(text); } catch { return; }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [instanceId, browserId] of Object.entries(saved).slice(-MAX_REMEMBERED)) {
      if (!instanceId || instanceId.length > 128 || typeof browserId !== 'string' || !BROWSER_ID.test(browserId) || issued.has(browserId)) continue;
      byInstance.set(instanceId, browserId);
      issued.add(browserId);
    }
  };
  /** Only persist new mappings. Serialize writes and replace via temporary files to avoid partial output. */
  const saveInstances = (): void => {
    while (byInstance.size > MAX_REMEMBERED) byInstance.delete(byInstance.keys().next().value!);
    const text = JSON.stringify(Object.fromEntries(byInstance));
    saving = saving.then(async () => {
      const next = `${instancesFile}.tmp`;
      await writeFile(next, text, { mode: 0o600 });
      await rename(next, instancesFile);
    }).catch(() => deps.log('browser-bridge: instance ids save failed'));
  };
  const browserIdFor = (name: string, instanceId: string | undefined): string => {
    const known = instanceId ? byInstance.get(instanceId) : undefined;
    if (known && !live.has(known)) return known;
    // Reserve IDs across disconnects to prevent reassignment of tab ownership, last use and explicit browserId. Legacy extensions without instanceId receive new IDs on reconnect.
    const free = (id: string) => !issued.has(id);
    const base = name.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'chrome';
    if (free(base)) return base;
    for (let index = 2; ; index += 1) if (free(`${base}-${index}`)) return `${base}-${index}`;
  };

  /** Track incompatible versions by instanceId and group legacy extensions without IDs under ANONYMOUS.
   * A compatible reconnect clears only that installation's notice and the indistinguishable anonymous slot. Preserve other browsers' notices. */
  const ANONYMOUS = '';
  const mismatched = new Map<string, string>();
  const reportMismatch = (): void => deps.onVersionMismatch(mismatched.size ? [...mismatched.values()].at(-1) ?? null : null);

  const handleHello = (connection: Connection, id: string, params: Record<string, unknown>) => {
    const browser = (params.browser ?? {}) as Record<string, unknown>;
    const token = (value: unknown): string | undefined => typeof value === 'string' && value && value.length <= 128 ? value : undefined;
    if (params.protocol !== BRIDGE_PROTOCOL) {
      send(connection, { v: 1, type: 'res', id, ok: false, error: { code: 'bad_params', message: 'protocol mismatch', data: { need: BRIDGE_PROTOCOL } } });
      const key = token(browser.instanceId) ?? ANONYMOUS;
      mismatched.delete(key);
      mismatched.set(key, String(params.extensionVersion ?? '') || '?');
      reportMismatch();
      return;
    }
    const engineVersion = token(browser.engineVersion);
    if (mismatched.delete(token(browser.instanceId) ?? ANONYMOUS) || mismatched.delete(ANONYMOUS)) reportMismatch();
    if (!connection.info) {
      const instanceId = token(browser.instanceId);
      const sessionId = token(browser.sessionId);
      const browserId = browserIdFor(String(browser.name ?? 'chrome'), instanceId);
      connection.info = { browserId, browser: { name: String(browser.name ?? 'chrome'), version: String(browser.version ?? ''), ...(engineVersion ? { engineVersion } : {}) },
        platform: String(params.platform ?? ''), extensionVersion: String(params.extensionVersion ?? ''),
        capabilities: Array.isArray(params.capabilities) ? params.capabilities.map(String) : [],
        ...(instanceId ? { instanceId } : {}), ...(sessionId ? { sessionId } : {}),
        ...(typeof params.fileAccess === 'boolean' ? { fileAccess: params.fileAccess } : {}) };
      // A second simultaneous connection from one installation must preserve its first reservation to avoid releasing the ID to another installation.
      if (instanceId && !byInstance.has(instanceId)) { byInstance.set(instanceId, browserId); saveInstances(); }
      issued.add(browserId);
      live.set(browserId, connection);
      deps.log(`browser-bridge: hello ${browserId} ${connection.info.browser.version} ext ${connection.info.extensionVersion}`);
    } else {
      // Subsequent hello messages update only name and version. Keep browserId and connection object identity since the desktop gateway keys by it.
      if (typeof browser.name === 'string') connection.info.browser.name = browser.name;
      if (typeof browser.version === 'string') connection.info.browser.version = browser.version;
      if (engineVersion) connection.info.browser.engineVersion = engineVersion;
    }
    send(connection, { v: 1, type: 'res', id, ok: true, result: { protocol: BRIDGE_PROTOCOL, appVersion: deps.appVersion } });
    deps.onConnections(list());
  };

  const handleMessage = (connection: Connection, message: Record<string, unknown>) => {
    if (message.type === 'res' && typeof message.id === 'string') {
      const waiting = connection.pending.get(message.id);
      if (!waiting) return;
      connection.pending.delete(message.id);
      clearTimeout(waiting.timer);
      if (message.ok === true) waiting.resolve((message.result ?? {}) as Record<string, unknown>);
      else {
        const error = (message.error ?? {}) as BridgeError;
        waiting.reject(new BridgeRequestError(String(error.code ?? 'internal'), String(error.message ?? ''), error.data));
      }
      return;
    }
    const method = typeof message.method === 'string' ? message.method : '';
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>;
    if (message.type === 'req' && typeof message.id === 'string') {
      if (method === 'hello') { handleHello(connection, message.id, params); return; }
      if (method === 'share' && connection.info) {
        const id = message.id;
        // Reply within the extension's 10-second deadline. Intermediate tabs.list and tab.attach replies arrive on the same socket.
        const info = connection.info;
        const expiresAt = Date.now() + 8500;
        // Return lair_not_ready for missing, invalid or restart-pending workspaces and share_failed otherwise. Older extensions treat unknown codes as generic failure.
        const reply = (ok: boolean, error?: unknown) => {
          if (!timer) return;
          clearTimeout(timer);
          timer = undefined;
          if (connection.socket.destroyed) return;
          const notReady = error instanceof BridgeRequestError && error.code === 'lair_not_ready';
          const result = ok ? { result: {} } : { error: notReady ? { code: 'lair_not_ready', message: t('desktopBrowser.shareNotReady') } : { code: 'share_failed', message: t('desktopBrowser.shareFailed') } };
          send(connection, { v: 1, type: 'res', id, ok, ...result });
        };
        let timer: NodeJS.Timeout | undefined = setTimeout(() => reply(false), 9000);
        void deps.onShare(info, params, expiresAt).then(() => reply(true), error => reply(false, error));
        return;
      }
      send(connection, { v: 1, type: 'res', id: message.id, ok: false, error: { code: 'unknown_method', message: method } });
      return;
    }
    if (message.type === 'evt' && connection.info) deps.onEvent(connection.info.browserId, method, params);
  };

  const accept = (socket: Socket) => {
    if (!ready) {
      // Keep one connection only while writing the ACL. Defer authentication and message processing until publication.
      if (settingPipeAcl && sockets.size === 0) {
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        return;
      }
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const connection: Connection = { socket, info: null, pending: new Map() };
    let authed = false;
    const authTimer = setTimeout(() => { if (!authed) socket.destroy(); }, AUTH_MS);
    const read = createFrameReader(body => {
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(body.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid message');
        message = parsed as Record<string, unknown>;
      } catch {
        socket.destroy();
        return false;
      }
      if (!authed) {
        if (message.type !== 'auth' || !secretMatches(secret, message.secret)) {
          socket.destroy();
          return false;
        }
        authed = true;
        clearTimeout(authTimer);
        send(connection, { v: 1, type: 'evt', method: 'bridge.status', params: { app: 'connected' } });
        return;
      }
      handleMessage(connection, message);
    }, () => socket.destroy(), () => authed ? MAX_FRAME_BYTES : MAX_AUTH_BYTES);
    socket.on('data', chunk => read(chunk));
    socket.on('error', () => { /* Clean up on close. */ });
    socket.on('close', () => {
      clearTimeout(authTimer);
      sockets.delete(socket);
      for (const waiting of connection.pending.values()) { clearTimeout(waiting.timer); waiting.reject(new BridgeRequestError('no_connection', 'extension disconnected')); }
      connection.pending.clear();
      if (connection.info && live.get(connection.info.browserId) === connection) {
        live.delete(connection.info.browserId);
        deps.log(`browser-bridge: closed ${connection.info.browserId}`);
        deps.onConnections(list());
      }
    });
  };

  const server: Server = createServer(accept);
  let closing: Promise<void> | undefined;
  let temporaryCreated = false;
  const close = (): Promise<void> => closing ??= (async () => {
    ready = false;
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await saving;
    const cleanup = await Promise.allSettled([
      published ? rm(bridgeFile, { force: true }) : undefined,
      temporaryCreated ? rm(temporary, { force: true }) : undefined,
      socketFolder ? rm(socketFolder, { recursive: true, force: true }) : undefined,
    ]);
    for (const result of cleanup) {
      if (result.status === 'rejected') deps.log('browser-bridge: startup file cleanup failed');
    }
  })();

  try {
    if (windows) await checkBridgeAcl(dataDirectory, 'data');
    else assertPrivatePath(dataDirectory, 'data');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (windows) await checkBridgeAcl(folder, 'folder');
    else assertPrivatePath(folder, 'folder');
    await loadInstances();

    let path: string;
    if (windows) {
      path = `\\\\.\\pipe\\lair-browser-bridge-${randomBytes(16).toString('hex')}`;
    } else {
      socketFolder = await mkdtemp('/tmp/lair-bb-');
      assertPrivatePath(socketFolder, 'folder');
      path = join(socketFolder, 'bridge.sock');
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        server.on('error', error => deps.log('browser-bridge: ' + error.message));
        resolve();
      });
    });
    if (windows) {
      try {
        await grantBridgePipeAccess(basename(path));
      } catch {
        deps.log('browser-bridge: pipe ACL setup failed');
      } finally {
        settingPipeAcl = false;
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      }
    } else {
      await chmod(path, 0o600);
      assertPrivatePath(path, 'socket');
    }
    const record = await open(temporary, 'wx', 0o600);
    temporaryCreated = true;
    try {
      await record.writeFile(JSON.stringify({ socket: path, secret: secret.toString('hex'), pid: process.pid }));
    } finally {
      await record.close();
    }
    if (windows) await checkBridgeAcl(temporary, 'record');
    else assertPrivatePath(temporary, 'record');
    await rename(temporary, bridgeFile);
    published = true;
    ready = true;
  } catch (error) {
    await close();
    throw error;
  }

  return {
    bridgeFile,
    connections: list,
    request(browserId, method, params, timeoutMs) {
      const connection = live.get(browserId);
      if (!connection) return Promise.reject(new BridgeRequestError('no_connection', `browser ${browserId} is not connected`));
      const id = `l${++sequence}`;
      const wait = timeoutMs ?? (typeof params.timeoutMs === 'number' ? params.timeoutMs + 5000 : DEFAULT_TIMEOUT_MS);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { connection.pending.delete(id); reject(new BridgeRequestError('timeout', `${method} timed out`)); }, wait);
        connection.pending.set(id, { resolve, reject, timer });
        if (!send(connection, { v: 1, type: 'req', id, method, params })) {
          clearTimeout(timer);
          connection.pending.delete(id);
          reject(new BridgeRequestError('bad_params', 'message too large'));
        }
      });
    },
    notify(browserId, method, params, written) {
      const connection = live.get(browserId);
      return !!connection && send(connection, { v: 1, type: 'evt', method, params }, written);
    },
    close,
  };
}
