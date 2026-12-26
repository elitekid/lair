import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { constants, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { probeLockOwner, readLockMetadata, resolveDataDirectory } from '../host/data-lock.js';
import { runningBuildFields, webAssetsReady } from './buildinfo.js';
import type { TerminalReport } from './host-controller';

export const MANAGE_DIR = 'private';
export const MANAGE_SOCK = 'manage.sock';
const MAX_SOCK_PATH = process.platform === 'darwin' ? 104 : 108;
const MAX_LINE = 128 * 1024;
const ALLOWED = new Set(['status', 'shutdown', 'pair', 'password-create', 'devices', 'device-rename', 'device-permission', 'device-revoke', 'address-list', 'address-add', 'address-remove', 'address-via', 'backup', 'restore', 'job-status', 'terminal-forget', 'maintenance-start', 'maintenance-status', 'maintenance-cancel', 'update-restart']);
const REQUEST_TIMEOUT_MS = 5_000;
/** Allow more than 30 seconds overall because address commands wait up to 30 seconds after saving to confirm application and cleanup. */
const ADDRESS_REQUEST_TIMEOUT_MS = 45_000;
const SERVER_CLOSE_TIMEOUT_MS = 5_000;
const HANDLE_TIMEOUT_MS = 35_000;
const FLUSH_TIMEOUT_MS = 2_000;

export interface ManagementStatus {
  ok: true;
  phase: 'ready' | 'starting' | 'failed' | 'stopping';
  running: boolean;
  bootNonce: string;
  hostId: string | null;
  hostName: string | null;
  workspace: string | null;
  pid: number;
  message: string;
  remoteState: string | null;
  backendReady: boolean;
  backendFailure: string | null;
  /** Saved HTTPS addresses accepted by the host, or an empty list. */
  addresses: string[];
  /** Browser URLs formed by appending /lair/web/ to web origins. */
  webUrls: string[];
  /** Gateway listen errors by channel. Null on success, when disabled, before listening or without remote status. Disabled channels leave no explanation for omitted addresses here. */
  listening: { tailscale: string | null; cloudflare: string | null } | null;
  /** build.json values read at process startup, all null for repository runs. */
  build: string | null;
  release: number | null;
  version: string | null;
  storeVersion: number | null;
  /** Whether the web asset manifest is readable and all files exist. */
  webAssetsReady: boolean;
  /** 'systemd' when launched as a systemd service, otherwise null (LAIR_SERVICE). */
  service: 'systemd' | null;
  /** Maintenance state while an update blocks new runs, otherwise null. */
  maintenance: MaintenanceView | null;
  /** Backend installation and login readiness by engine, or null if the backend takes over two seconds. */
  engines: Record<string, EngineReadiness> | null;
  /** Pending approvals and questions from the backend, or null if unavailable. */
  pendingApprovals: number | null;
  /** Contents of <data>/remote/last-restore.json, or null if absent. */
  lastRestore: LastRestoreView | null;
  /** Terminal state plus the last cleanup result and remaining helper entry from the lock record. */
  terminal?: TerminalReport;
  /** Cleanup status for invalidated web credentials. Remaining pending entries indicate unfinished cleanup. */
  webCleanup?: WebCleanupView;
}

const HOST_PROBE_FAILED_TEXT = '이 서버 상태를 확인하지 못했습니다(프로세스 조회 실패).';

export interface EngineReadiness { state: string; available: boolean; detail: string; version?: string }
export interface LastRestoreView { ok: boolean; message: string; at: string; id?: string; outcome?: 'restored' | 'rolled-back' | 'stuck' }
export interface MaintenanceView { id: string; reason: string; since: string; stopRunning: boolean }

export interface WebCleanupView { settled: string | null; pending: Array<{ deviceId: string; name: string; reason: string }> }

export interface ManagementHooks {
  getStatus(): { phase: 'ready' | 'starting' | 'failed' | 'stopping'; running?: boolean; message: string; remoteState: string | null; backendReady: boolean; backendFailure: string | null; addresses: string[]; webUrls: string[]; listening?: { tailscale: string | null; cloudflare: string | null } | null; terminal?: TerminalReport; webCleanup?: WebCleanupView; maintenance?: MaintenanceView | null; engines?: Record<string, EngineReadiness> | null; pendingApprovals?: number | null; lastRestore?: LastRestoreView | null };
  /** Refresh the cached backend summary before replying to status. Keep the old value if the refresh takes too long. */
  refreshOps?(): Promise<void>;
  pair(): Promise<{ code: string; link: string; expiresAt: string }>;
  createPassword(): Promise<{ password: string; generation: number }>;
  listDevices(): Promise<unknown>;
  renameDevice(deviceId: string, name: string): Promise<unknown>;
  setDevicePermission(deviceId: string, permission: 'full' | 'view-only'): Promise<unknown>;
  revokeDevice(deviceId: string): Promise<unknown>;
  addressList(): Promise<object>;
  addressChange(op: 'add' | 'remove' | 'via', addresses: string[], via: string | undefined, confirmed: boolean): Promise<object>;
  startBackup(path: string): Promise<{ jobId: string; destination?: string; dataDirectory?: string }>;
  /** Prepare a live restore and schedule restart. Return { restoreId, restarting: true, preRestoreBackup }. */
  startRestore(path: string, confirmed: boolean): Promise<object>;
  jobStatus(jobId: string): Promise<unknown>;
  /** Forget the terminal-helper entry or clear last-cleanup without killing the process. */
  /** Start, query or cancel backend-owned update maintenance only via the same OS user's management socket. */
  maintenanceStart(reason: string, stopRunning: boolean): Promise<{ id: string }>;
  maintenanceStatus(id: string): Promise<object>;
  maintenanceCancel(id: string): Promise<object>;
  /** Shut down for restart after cleanup ('update-restart'). Services exit with code 75. */
  updateRestart(): void;
  forgetTerminal(target: 'terminal-helper' | 'last-cleanup', entryId: string | undefined): { ok: boolean; message: string };
}

export interface ManagementError {
  ok: false;
  error: string;
  kind?: 'permission' | 'protocol' | 'rate' | 'timeout' | 'nonce' | 'unknown';
}

export type ManagementResponse = ManagementStatus | ManagementError | { ok: true; shuttingDown: true };

export interface ManagementServerOptions {
  directory: string;
  bootNonce: string;
  hostConfig: ServerHostConfig | null;
  getHooks?: () => ManagementHooks | undefined;
  onShutdown: () => void | Promise<void>;
}

export interface ServerHostConfig {
  hostId: string;
  hostName: string;
  workspace: string;
}

export interface ManagementServer {
  socketPath: string;
  close(): Promise<void>;
}

function managePaths(directory: string): { dir: string; socket: string } {
  const dir = join(directory, MANAGE_DIR);
  const socket = join(dir, MANAGE_SOCK);
  if (Buffer.byteLength(socket) > MAX_SOCK_PATH) {
    throw new Error(`관리 소켓 경로가 너무 깁니다(${Buffer.byteLength(socket)} > ${MAX_SOCK_PATH}).`);
  }
  return { dir, socket };
}

function assertManageDirectory(dir: string): void {
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('관리 폴더가 올바르지 않습니다.');
  if ((dirStat.mode & 0o777) !== 0o700) throw new Error('관리 폴더 권한이 0700이 아닙니다.');
  const expectedUid = process.getuid?.();
  if (expectedUid !== undefined && dirStat.uid !== expectedUid) throw new Error('관리 폴더 소유자가 현재 사용자와 다릅니다.');
}

function assertSocketFile(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error('관리 소켓 경로에 심볼릭 링크가 있습니다.');
  if ((stat.mode & constants.S_IFMT) !== constants.S_IFSOCK) throw new Error('관리 소켓 파일 종류가 맞지 않습니다.');
  if ((stat.mode & 0o777) !== 0o600) throw new Error('관리 소켓 권한이 0600이 아닙니다.');
  const expectedUid = process.getuid?.();
  if (expectedUid !== undefined && stat.uid !== expectedUid) throw new Error('관리 소켓 소유자가 현재 사용자와 다릅니다.');
}

/** Call only under lock. Create private with 0700 or validate existing permissions unchanged, then remove only stale sockets. */
export function removeStaleManageSocket(directory: string): void {
  const { dir, socket } = managePaths(directory);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertManageDirectory(dir);
  try {
    assertSocketFile(socket);
    unlinkSync(socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

interface ManagementRequest { reason?: string; stopRunning?: boolean; id?: string; forget?: 'terminal-helper' | 'last-cleanup'; entryId?: string; action: string; path?: string; confirmed?: boolean; jobId?: string; deviceId?: string; name?: string; permission?: string; addresses?: string[]; via?: string }

function parseRequest(line: string, bootNonce: string): ManagementRequest {
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE) throw new Error('요청 크기가 128KiB를 넘습니다.');
  let payload: { reason?: unknown; stopRunning?: unknown; id?: unknown; forget?: unknown; entryId?: unknown; action?: unknown; bootNonce?: unknown; path?: unknown; confirmed?: unknown; jobId?: unknown; deviceId?: unknown; name?: unknown; permission?: unknown; addresses?: unknown; via?: unknown };
  try {
    payload = JSON.parse(line) as typeof payload;
  } catch {
    throw new Error('요청 JSON 형식이 올바르지 않습니다.');
  }
  if (typeof payload.action !== 'string' || !ALLOWED.has(payload.action)) {
    throw new Error('허용되지 않은 관리 동작입니다.');
  }
  if (payload.bootNonce !== bootNonce) throw new Error('server boot nonce가 맞지 않습니다.');
  return {
    action: payload.action,
    ...(typeof payload.path === 'string' ? { path: payload.path } : {}),
    ...(payload.confirmed === true ? { confirmed: true } : {}),
    ...(typeof payload.jobId === 'string' ? { jobId: payload.jobId } : {}),
    ...(typeof payload.deviceId === 'string' ? { deviceId: payload.deviceId } : {}),
    ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
    ...(typeof payload.permission === 'string' ? { permission: payload.permission } : {}),
    ...(Array.isArray(payload.addresses) && payload.addresses.length <= 16 && payload.addresses.every(item => typeof item === 'string' && item.length <= 300) ? { addresses: payload.addresses as string[] } : {}),
    ...(typeof payload.via === 'string' ? { via: payload.via } : {}),
    ...(typeof payload.reason === 'string' ? { reason: payload.reason.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') } : {}),
    ...(payload.stopRunning === true ? { stopRunning: true } : {}),
    ...(typeof payload.id === 'string' ? { id: payload.id } : {}),
    ...(payload.forget === 'terminal-helper' || payload.forget === 'last-cleanup' ? { forget: payload.forget } : {}),
    ...(typeof payload.entryId === 'string' ? { entryId: payload.entryId } : {}),
  };
}

function buildStatus(options: ManagementServerOptions): ManagementStatus {
  const live = options.getHooks?.()?.getStatus();
  return {
    ok: true,
    phase: live?.phase ?? 'starting',
    running: live?.running ?? true,
    bootNonce: options.bootNonce,
    ...runningBuildFields(),
    webAssetsReady: webAssetsReady(options.directory),
    service: process.env.LAIR_SERVICE === 'systemd' ? 'systemd' : null,
    hostId: options.hostConfig?.hostId ?? null,
    hostName: options.hostConfig?.hostName ?? null,
    workspace: options.hostConfig?.workspace ?? null,
    pid: process.pid,
    message: live?.message ?? '이 서버를 시작하는 중입니다.',
    remoteState: live?.remoteState ?? null,
    backendReady: live?.backendReady ?? false,
    backendFailure: live?.backendFailure ?? null,
    addresses: live?.addresses ?? [],
    webUrls: live?.webUrls ?? [],
    listening: live?.listening ?? null,
    maintenance: live?.maintenance ?? null,
    engines: live?.engines ?? null,
    pendingApprovals: live?.pendingApprovals ?? null,
    lastRestore: live?.lastRestore ?? null,
    ...(live?.terminal ? { terminal: live.terminal } : {}),
    ...(live?.webCleanup ? { webCleanup: live.webCleanup } : {}),
  };
}

export async function startManagementServer(options: ManagementServerOptions): Promise<ManagementServer> {
  const { dir, socket } = managePaths(options.directory);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertManageDirectory(dir);

  let shuttingDown = false;
  let closing = false;
  const activeConnections = new Set<Socket>();
  // Allow half-open connections so async replies can follow a client closing its write side after sending a request.
  const server: Server = createServer({ allowHalfOpen: true }, (conn: Socket) => {
    // During shutdown keep accepting status, job-status and shutdown so waiting backup commands get a final reply. handleLine rejects other operations.
    if (closing) {
      conn.destroy();
      return;
    }
    activeConnections.add(conn);
    let flushTimer: NodeJS.Timeout | null = null;
    conn.once('close', () => { activeConnections.delete(conn); clearTimeout(timer); if (flushTimer) clearTimeout(flushTimer); });
    // Handle socket errors to avoid uncaught exceptions and clean up the connection.
    conn.on('error', () => { conn.destroy(); });
    // Clean up after replying even if the peer keeps writing. With allowHalfOpen, end alone leaves the connection open.
    let replied = false;
    const reply = (payload: unknown): void => {
      if (replied || conn.destroyed) return;
      replied = true;
      conn.end(`${JSON.stringify(payload)}\n`, () => { conn.destroy(); });
      flushTimer = setTimeout(() => conn.destroy(), FLUSH_TIMEOUT_MS);
      flushTimer.unref();
    };

    let buffer = '';
    let handled = false;
    conn.setEncoding('utf8');
    const timer = setTimeout(() => {
      if (!handled) {
        reply({ ok: false, error: '요청 시간 제한을 넘었습니다.', kind: 'timeout' });
      }
    }, REQUEST_TIMEOUT_MS);

    conn.on('data', chunk => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE) {
        handled = true;
        clearTimeout(timer);
        reply({ ok: false, error: '요청 크기가 128KiB를 넘습니다.', kind: 'protocol' });
        return;
      }
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      handled = true;
      clearTimeout(timer);
      const line = buffer.slice(0, index);
      void handleLine(line, conn);
    });

    // Bound processing time so a stalled hook cannot retain the connection and request indefinitely.
    const limit = <T,>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('처리 시간 제한을 넘었습니다.')), HANDLE_TIMEOUT_MS);
      work.then(value => { clearTimeout(t); resolve(value); }, error => { clearTimeout(t); reject(error); });
    });

    async function handleLine(line: string, conn: Socket): Promise<void> {
      try {
        const request = parseRequest(line, options.bootNonce);
        if (shuttingDown && request.action !== 'status' && request.action !== 'job-status' && request.action !== 'shutdown') {
          throw new Error('이 서버가 종료 중이라 이 동작을 받을 수 없습니다.');
        }
        if (request.action === 'status') {
          await options.getHooks?.()?.refreshOps?.().catch(() => undefined);
          reply(buildStatus(options));
          return;
        }
        if (!options.getHooks?.()) throw new Error('서버 controller가 아직 준비되지 않았습니다.');
        const hooks = options.getHooks()!;
        if (request.action === 'pair') {
          reply({ ok: true, ...(await limit(hooks.pair())) });
          return;
        }
        if (request.action === 'password-create') {
          const created = await limit(hooks.createPassword());
          reply({ ok: true, password: created.password, generation: created.generation });
          return;
        }
        if (request.action === 'devices') {
          reply({ ok: true, devices: await limit(hooks.listDevices()) });
          return;
        }
        if (request.action === 'device-rename' || request.action === 'device-permission' || request.action === 'device-revoke') {
          if (!request.deviceId) throw new Error('deviceId가 필요합니다.');
          if (request.action === 'device-rename') {
            if (!request.name?.trim()) throw new Error('name이 필요합니다.');
            await limit(hooks.renameDevice(request.deviceId, request.name.trim()));
          } else if (request.action === 'device-permission') {
            if (request.permission !== 'full' && request.permission !== 'view-only') throw new Error('permission은 full 또는 view-only 여야 합니다.');
            await limit(hooks.setDevicePermission(request.deviceId, request.permission));
          } else {
            await limit(hooks.revokeDevice(request.deviceId));
          }
          reply({ ok: true, deviceId: request.deviceId, action: request.action });
          return;
        }
        if (request.action === 'address-list') {
          reply({ ok: true, ...(await limit(hooks.addressList())) });
          return;
        }
        if (request.action === 'address-add' || request.action === 'address-remove' || request.action === 'address-via') {
          const op = request.action === 'address-add' ? 'add' : request.action === 'address-remove' ? 'remove' : 'via';
          if (op !== 'via' && !request.addresses?.length) throw new Error('addresses가 필요합니다.');
          if (op === 'via' && !request.via) throw new Error('via가 필요합니다.');
          // The later spread overrides ok with false if application or cleanup remains unconfirmed even after a successful save.
          reply({ ok: true, ...(await limit(hooks.addressChange(op, request.addresses ?? [], request.via, request.confirmed === true))) });
          return;
        }
        if (request.action === 'backup') {
          if (!request.path) throw new Error('backup path가 필요합니다.');
          reply({ ok: true, ...(await limit(hooks.startBackup(request.path))) });
          return;
        }
        if (request.action === 'restore') {
          if (!request.path) throw new Error('restore path가 필요합니다.');
          reply({ ok: true, ...(await limit(hooks.startRestore(request.path, request.confirmed === true))) });
          return;
        }
        if (request.action === 'job-status') {
          if (!request.jobId) throw new Error('jobId가 필요합니다.');
          reply({ ok: true, ...(await limit(hooks.jobStatus(request.jobId)) as object) });
          return;
        }
        if (request.action === 'terminal-forget') {
          if (!request.forget) throw new Error('forget 대상이 필요합니다.');
          // The host handles the change and rechecks the entry ID immediately before removal.
          const result = hooks.forgetTerminal(request.forget, request.entryId);
          reply({ ok: result.ok, message: result.message, ...(result.ok ? {} : { error: result.message, kind: 'protocol' }) });
          return;
        }
        if (request.action === 'maintenance-start') {
          reply({ ok: true, ...(await limit(hooks.maintenanceStart(request.reason ?? '서버 갱신', request.stopRunning === true))) });
          return;
        }
        if (request.action === 'maintenance-status') {
          if (!request.id) throw new Error('id가 필요합니다.');
          reply({ ok: true, ...(await limit(hooks.maintenanceStatus(request.id))) });
          return;
        }
        if (request.action === 'maintenance-cancel') {
          if (!request.id) throw new Error('id가 필요합니다.');
          reply({ ok: true, ...(await limit(hooks.maintenanceCancel(request.id))) });
          return;
        }
        if (request.action === 'update-restart') {
          if (shuttingDown) {
            reply({ ok: true, shuttingDown: true });
            return;
          }
          shuttingDown = true;
          reply({ ok: true, shuttingDown: true });
          hooks.updateRestart();
          return;
        }
        if (request.action === 'shutdown') {
          if (shuttingDown) {
            reply({ ok: true, shuttingDown: true });
            return;
          }
          shuttingDown = true;
          reply({ ok: true, shuttingDown: true });
          await options.onShutdown();
          return;
        }
        throw new Error('허용되지 않은 관리 동작입니다.');
      } catch (error) {
        const message = (error as Error).message;
        const kind = /boot nonce/.test(message) ? 'nonce' : 'protocol';
        reply({ ok: false, error: message, kind });
      }
    }
  });

  const previousUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      const onListenError = (error: Error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onListenError);
        resolve();
      };
      server.once('error', onListenError);
      server.listen(socket);
      server.once('listening', onListening);
    });
  } finally {
    process.umask(previousUmask);
  }
  assertSocketFile(socket);

  return {
    socketPath: socket,
    close: () => new Promise((resolve, reject) => {
      closing = true;
      for (const conn of activeConnections) conn.destroy();
      activeConnections.clear();

      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(closeTimer);
        probe.destroy();
        if (error) {
          reject(error);
          return;
        }
        try {
          assertSocketFile(socket);
          unlinkSync(socket);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
            reject(unlinkError);
            return;
          }
        }
        resolve();
      };

      const probe = createConnection({ path: socket });
      probe.on('error', () => { /* Let server.close proceed */ });
      probe.on('connect', () => probe.destroy());

      const closeTimer = setTimeout(() => {
        probe.destroy();
        server.close(error => {
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
            finish(error);
            return;
          }
          finish();
        });
      }, SERVER_CLOSE_TIMEOUT_MS);

      server.close(error => {
        if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
          finish(error);
          return;
        }
        finish();
      });
    }),
  };
}

export async function queryManagementSocket(directory: string, action: string, extra?: { reason?: string; stopRunning?: boolean; id?: string; path?: string; confirmed?: boolean; jobId?: string; deviceId?: string; name?: string; permission?: string; addresses?: string[]; via?: string; forget?: 'terminal-helper' | 'last-cleanup'; entryId?: string }): Promise<ManagementResponse> {
  const resolved = await resolveDataDirectory(directory);
  const metadata = readLockMetadata(resolved.path);
  if (!metadata) {
    return { ok: false, error: '이 서버 잠금 메타데이터가 없어.', kind: 'unknown' };
  }
  const { socket } = managePaths(resolved.path);
  try {
    assertSocketFile(socket);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      const presence = metadata.releasedAt ? 'absent' : probeLockOwner(metadata.pid, metadata.startId);
      if (presence === 'alive') {
        return { ok: false, error: '관리 소켓이 없지만 잠금 소유 프로세스는 실행 중입니다. 상태가 손상되었을 수 있습니다.', kind: 'unknown' };
      }
      if (presence === 'unknown') return { ok: false, error: HOST_PROBE_FAILED_TEXT, kind: 'unknown' };
      return { ok: false, error: '이 서버가 실행 중이 아니야.', kind: 'unknown' };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, error: '관리 소켓에 접근할 권한이 없습니다.', kind: 'permission' };
    }
    return { ok: false, error: `관리 소켓 상태를 확인하지 못했습니다: ${(error as Error).message}`, kind: 'unknown' };
  }

  return new Promise(resolve => {
    let response = '';
    let settled = false;
    const conn = createConnection({ path: socket });
    const finish = (value: ManagementResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: '관리 소켓 응답 시간 제한을 넘었습니다.', kind: 'timeout' });
    }, action === 'address-add' || action === 'address-remove' || action === 'address-via' ? ADDRESS_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    conn.setEncoding('utf8');
    conn.on('data', chunk => {
      response += chunk;
      if (Buffer.byteLength(response, 'utf8') > MAX_LINE) {
        finish({ ok: false, error: '관리 소켓 응답이 128KiB를 넘습니다.', kind: 'protocol' });
      }
    });
    conn.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        finish({ ok: false, error: '관리 소켓에 연결할 권한이 없습니다.', kind: 'permission' });
        return;
      }
      // A killed host can leave a socket file without a listener. Report it as stopped if no process owns the lock either.
      if (code === 'ECONNREFUSED' || code === 'ENOENT') {
        const presence = metadata.releasedAt ? 'absent' : probeLockOwner(metadata.pid, metadata.startId);
        if (presence === 'absent') {
          finish({ ok: false, error: '이 서버가 실행 중이 아니야.', kind: 'unknown' });
          return;
        }
        if (presence === 'unknown') {
          finish({ ok: false, error: HOST_PROBE_FAILED_TEXT, kind: 'unknown' });
          return;
        }
      }
      finish({ ok: false, error: `관리 소켓 연결 실패: ${error.message}`, kind: 'unknown' });
    });
    conn.on('end', () => {
      // The server closed before replying, possibly during shutdown. Report this separately from malformed responses.
      if (!response.trim()) {
        finish({ ok: false, error: '관리 소켓이 응답 없이 닫혔습니다(이 서버가 종료되는 중일 수 있습니다).', kind: 'unknown' });
        return;
      }
      try {
        finish(JSON.parse(response.trim()) as ManagementResponse);
      } catch {
        finish({ ok: false, error: '관리 소켓 응답 JSON 형식이 올바르지 않습니다.', kind: 'protocol' });
      }
    });
    // Keep the write side open. The server closes after replying.
    conn.write(`${JSON.stringify({ action, bootNonce: metadata.nonce, ...(extra?.path ? { path: extra.path } : {}), ...(extra?.confirmed ? { confirmed: true } : {}), ...(extra?.jobId ? { jobId: extra.jobId } : {}), ...(extra?.deviceId ? { deviceId: extra.deviceId } : {}), ...(extra?.name ? { name: extra.name } : {}), ...(extra?.permission ? { permission: extra.permission } : {}), ...(extra?.addresses ? { addresses: extra.addresses } : {}), ...(extra?.via ? { via: extra.via } : {}), ...(extra?.forget ? { forget: extra.forget } : {}), ...(extra?.entryId !== undefined ? { entryId: extra.entryId } : {}), ...(extra?.reason ? { reason: extra.reason } : {}), ...(extra?.stopRunning ? { stopRunning: true } : {}), ...(extra?.id ? { id: extra.id } : {}) })}\n`);
  });
}
