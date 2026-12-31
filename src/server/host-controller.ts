import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { helperBlockMessage, probeTerminalHelper, type DataLock, type LastCleanupRecord, type TerminalHelperEntry } from '../host/data-lock.js';
import { remainingTargets, type CleanupResult } from '../terminal/cleanup';
import { UNKNOWN_ID } from '../terminal/process-id';
import { parseHiddenPtyRequest } from '../logic/hidden-pty-wire';
import { TERMINAL_ID, type HiddenPtyEventMessage } from '../shared/terminal-protocol';
import { accessPasswordHash, newAccessPassword, type AccessPasswordFile } from '../remote/access-password';
import { type DoorInbound, type DoorOutbound, type HostOp, type RemoteSettings, type RemoteStatus, type RegistryDeviceLiveAuth } from '../remote/shared';
import type { SentFrom } from '../shared/contracts';
import { createNodeRequestGate } from './node-consumers';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { isWireText, wire, WireError, wireOf, type WireText } from '../shared/i18n/wire';

import { loadRemoteSettings, saveRemoteSettings } from './settings';
import { listTerminalShells, startNodeTerminalHost, type NodeTerminalHost, type TerminalHelperOutcome, type TerminalStartupError } from './node-terminal-host';

/** Worker shutdown failure. If unconfirmed is true, exit remains unverified even after forced termination. Keep the lock held. */
export class WorkerExitError extends Error {
  constructor(message: string, readonly unconfirmed: boolean) {
    super(message);
    this.name = 'WorkerExitError';
  }
}

/** For backups overlapping shutdown, use the backend outcome or classify untyped errors by shutdown status. Return null for other requests. */
export interface BackupClosedOutcome { kind: 'aborted' | 'failed' | 'unknown'; folder?: string; deleted?: boolean; cause?: string; causeI18n?: WireText }

function closedBackupOutcome(item: { backup?: boolean; deferredError?: string; deferredOutcome?: { kind?: string; folder?: string; deleted?: boolean; detail?: string; detailI18n?: WireText } },
  closeInfo: { confirmed: boolean }): BackupClosedOutcome | null {
  if (!item.backup || item.deferredError === undefined) return null;
  const outcome = item.deferredOutcome;
  const base = { ...(outcome?.folder ? { folder: outcome.folder } : {}), ...(outcome?.deleted !== undefined ? { deleted: outcome.deleted } : {}) };
  const causeI18n = outcome?.detailI18n ? { causeI18n: outcome.detailI18n } : {};
  if (outcome?.kind === 'aborted') return { kind: 'aborted', ...base };
  if (outcome?.kind === 'failed') return { kind: 'failed', ...base, cause: item.deferredError ?? outcome.detail ?? '백업이 실패했습니다.', ...causeI18n };
  if (outcome?.kind === 'unknown' || (!outcome?.kind && !closeInfo.confirmed)) return { kind: 'unknown', ...base, ...(outcome?.detail ? { cause: outcome.detail } : {}), ...causeI18n };
  return null;
}

/** Message for requests pending at shutdown. Distinguish backup errors by the backend's outcome. */
function closedRequestMessage(item: { deferredError?: string; deferredOutcome?: { kind?: string; folder?: string; deleted?: boolean; detail?: string; detailI18n?: WireText } },
  closeInfo: { confirmed: boolean }): string {
  const outcome = item.deferredOutcome;
  if (outcome?.kind === 'aborted') {
    const cleaned = outcome.folder ? (outcome.deleted ? ` 미완성 백업 폴더 ${outcome.folder} 는 지웠습니다.` : ` 미완성 백업 폴더 ${outcome.folder} 는 지우지 못했습니다. 직접 확인해 주세요.`) : '';
    return `이 서버가 종료되면서 백업이 중단되었습니다.${cleaned}`;
  }
  if (outcome?.kind === 'failed') return item.deferredError ?? outcome.detail ?? '백업이 실패했습니다.';
  if (outcome?.kind === 'unknown' || (!outcome?.kind && item.deferredError !== undefined && !closeInfo.confirmed)) {
    return '결과를 확인하지 못했습니다. 백업 폴더에 완료 확인 파일(manifest.json)이 있는지 확인해 주세요.';
  }
  return item.deferredError ? `이 서버가 종료되어 요청을 마치지 못했습니다. (${item.deferredError})` : '이 서버가 종료되어 요청을 마치지 못했습니다.';
}

/**
 * Reject requests such as backups interrupted by shutdown. abortConfirmed indicates whether backend close confirmed the abort.
 * Without confirmation, the backup may have completed.
 */
export class HostClosedError extends Error {
  constructor(message: string, readonly abortConfirmed: boolean, readonly backupUnconfirmed: { folder: string; detail: string } | null,
    /** Per-backup outcome, folder, deletion status and cause take precedence over general shutdown status in the final command reply. */
    readonly backup: BackupClosedOutcome | null = null) {
    super(message);
    this.name = 'HostClosedError';
  }
}

function distDir(): string {
  return join(__dirname, '..');
}

const accessPathOf = (dataDirectory: string): string => join(dataDirectory, 'remote', 'access-password.json');

/** Null when the file exists but cannot be read, so a new password must not replace it. */
function readAccess(dataDirectory: string): AccessPasswordFile | null {
  let raw: Partial<AccessPasswordFile> | undefined;
  try { raw = readStoredJson(accessPathOf(dataDirectory)) as Partial<AccessPasswordFile> | undefined; } catch { return null; }
  if (raw === undefined) return { version: 1, generation: 0, hash: null, setAt: null };
  if (raw?.version !== 1) return null;
  const generation = Number.isInteger(raw.generation) && Number(raw.generation) >= 0 ? Number(raw.generation) : 0;
  const hash = typeof raw.hash === 'string' && /^[0-9a-f]{64}$/.test(raw.hash) ? raw.hash : null;
  return { version: 1, generation, hash, setAt: hash && typeof raw.setAt === 'string' ? raw.setAt : null };
}

function writeAccess(dataDirectory: string, value: AccessPasswordFile): void {
  mkdirSync(join(dataDirectory, 'remote'), { recursive: true, mode: 0o700 });
  const path = accessPathOf(dataDirectory);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export interface HostControllerOptions {
  directory: string;
  workspace: string;
  hostId: string;
  hostName: string;
  lock: DataLock;
  log(line: string): void;
  /** Remote restart and restore callback when the CLI manages serve shutdown. */
  onRemoteRestart?: (kind: 'restart' | 'restore', by: string) => void;
  /** Called once for internal shutdowns (child or worker exit, remote restart) so the CLI runs the same finalization. Excludes management requests and startup failures. */
  onInternalShutdown?: (reason: string) => void;
}

/** Terminal state and lock record warnings shown verbatim by status and check. */
export interface TerminalReport {
  /** idle before setup, preparing during setup, ready when usable, cleaning during teardown, failed on setup failure, unknown when unverifiable. */
  phase: 'idle' | 'preparing' | 'ready' | 'cleaning' | 'failed' | 'unknown';
  /** Reason setup failed or is blocked. */
  reason: string | null;
  /** ISO timestamp for retry after setup failure. Reject creation requests until then. */
  retryAt: string | null;
  helper: TerminalHelperEntry | null;
  lastCleanup: LastCleanupRecord | null;
}

export interface HostServeStatus {
  terminal: TerminalReport;
  phase: 'ready' | 'starting' | 'failed' | 'stopping';
  running: boolean;
  hostId: string;
  hostName: string;
  workspace: string;
  remote: RemoteStatus | null;
  backendReady: boolean;
  backendFailure: string | null;
  enginesWaiting: boolean;
  message: string;
}

export interface HostController {
  getStatus(): HostServeStatus;
  runHostOp(id: string, request: HostOp): Promise<{ value?: unknown }>;
  createAccessPassword(): Promise<{ password: string; generation: number }>;
  /** Copy of the currently saved remote settings. */
  getSettings(): RemoteSettings;
  /** Save addresses and Cloudflare channel type and notify the gateway. Report persistence and live application separately. */
  changeAddresses(next: { addresses: string[]; cloudflare: RemoteSettings['cloudflare']; dropBindings: string[] }, onSaved?: () => void): Promise<{ saved: true; applied: boolean; needsRestart: boolean }>;
  /** Create a backup through the existing storage layer and reject on failure. */
  backupRecords(destination: string, onFolder?: (folder: string) => void): Promise<{ path: string; ok: boolean; integrity: string; matchesSource: boolean }>;
  /** Forget an unverified terminal helper at the user's risk only if its ID still matches. Leave the process untouched. */
  forgetTerminalHelper(expectedId: string): { ok: boolean; message: string };
  /** Acknowledge and clear the last cleanup result. If supplied, lastCleanup.resultId must still match the result read earlier. */
  acknowledgeLastCleanup(expectedResultId?: string): { ok: boolean; message: string };
  /** Start, query or cancel backend maintenance for server updates. Only the management socket can issue these requests. Remote origins cannot. */
  backendMaintenance(request: { kind: 'maintenance-start'; reason: string; stopRunning: boolean } | { kind: 'maintenance-status' | 'maintenance-cancel'; maintenanceId: string }): Promise<unknown>;
  /** Read installation and login readiness per engine and pending approval counts from the backend for management status and check. */
  backendOpsSummary(): Promise<unknown>;
  /** Forward maintenance and backup requests unchanged for restore preparation. Management socket only. */
  backendRaw(request: unknown): Promise<unknown>;
  /** Begin shutdown for restart after cleanup with reason 'update-restart'. The CLI exits with 75 for services. */
  requestUpdateRestart(): void;
  /** After management restore writes its plan, shut down for restart after cleanup ('management-restore'). */
  requestRestoreRestart(): void;
  shutdown(): Promise<void>;
}

export async function startHostController(options: HostControllerOptions): Promise<HostController> {
  const { directory, workspace, hostId, hostName, lock, log } = options;
  let settings = loadRemoteSettings(directory, hostId, hostName);
  settings.enabled = true;
  saveRemoteSettings(directory, settings);

  let quitting = false;
  let remoteTransition = false;
  let backendReady = false;
  let backendFailure: string | null = null;
  let backendClosing = false;
  let remoteDoorInstanceId = '';
  let remoteStatus: RemoteStatus | null = null;
  let terminal: NodeTerminalHost | null = null;
  const bootGeneration = Date.now();
  const bootEpoch = bootGeneration;
  const storedAccess = readAccess(directory);
  if (!storedAccess) log(new StoredFileUnreadableError(accessPathOf(directory)).message);
  const access = storedAccess ?? { version: 1 as const, generation: 0, hash: null, setAt: null };
  const remotePicks: import('../host/remote-channels/files').RemotePicks = new Map();
  type DoorEpoch = {
    doorInstanceId: string;
    registryEpoch: number;
    cleanupBarrier: { cleanupId: string; staleEpoch: number } | null;
    cleanupDone: Set<string>;
    deviceAuth: Map<string, RegistryDeviceLiveAuth>;
    lastAuthRevision: number;
  };
  let remoteDoorEpoch: DoorEpoch | null = null;
  const appRequestStates = new Map<string, 'pending' | 'cancelled' | 'accepted'>();
  const hostWaiters = new Map<string, { resolve(value: { value?: unknown }): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const backendPending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; backup?: boolean; onFolder?: (folder: string) => void; deferredError?: string; deferredOutcome?: { kind?: string; folder?: string; deleted?: boolean; detail?: string; detailI18n?: WireText } }>();
  let backendWorker: Worker | null = null;
  let remoteWorker: Worker | null = null;
  let hostContextSent = false;

  const postRemote = (message: DoorInbound, transferPorts?: MessagePort[]) => {
    if (!remoteWorker) return;
    remoteWorker.postMessage({ message, ports: transferPorts }, transferPorts?.length ? transferPorts : undefined);
  };

  const callBackend = (request: unknown, opts?: { remoteBeforePost?: () => void; remote?: true; sentFrom?: SentFrom; onFolder?: (folder: string) => void }): Promise<unknown> => {
    if (backendFailure) throw new Error(backendFailure);
    if (!backendWorker || !backendReady) throw new WireError(wire('wireDoor.server.runnerNotReady'), '실행부가 준비되지 않았어.');
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const kind = (request as { kind?: string })?.kind;
      const timer = setTimeout(() => {
        backendPending.delete(id);
        reject(new WireError(wire('wireDoor.server.confirmSlow'), '처리 확인이 늦어지고 있어.'));
      }, kind === 'backup-records' || kind === 'import-lair' ? 3_600_000 : 120_000);
      backendPending.set(id, { resolve, reject, timer, ...(kind === 'backup-records' ? { backup: true, ...(opts?.onFolder ? { onFolder: opts.onFolder } : {}) } : {}) });
      try {
        opts?.remoteBeforePost?.();
        // Forward the remote flag to the backend as desktop main.ts callBackend does. Include sentFrom in the envelope too.
        backendWorker!.postMessage({ message: { id, request, ...(opts?.remote ? { remote: true } : {}), ...(opts?.sentFrom ? { sentFrom: opts.sentFrom } : {}) } });
      } catch (error) {
        clearTimeout(timer);
        backendPending.delete(id);
        reject(error as Error);
      }
    });
  };

  const requestGate = createNodeRequestGate({
    dataDirectory: directory,
    callBackend,
    terminals: () => terminalFacade,
    getQuitting: () => quitting,
    getRemoteTransition: () => remoteTransition,
    getBackendFailure: () => backendFailure,
    getRemoteDoorInstanceId: () => remoteDoorInstanceId,
    doorEpochState: instanceId => {
      const id = instanceId ?? remoteDoorInstanceId;
      if (!remoteDoorEpoch || remoteDoorEpoch.doorInstanceId !== id) return null;
      return remoteDoorEpoch;
    },
    remotePicks,
    selectedWorkspace: () => workspace,
    sendAppEvent: (channel, args, exceptDeviceId) => postRemote({ kind: 'app-event', channel, args, ...(exceptDeviceId ? { exceptDeviceId } : {}) }),
    onRemoteRestart: (kind, by) => {
      remoteTransition = true;
      options.onRemoteRestart?.(kind, by);
      void shutdownInternal(`remote-${kind}`);
    },
  });

  const connectBackendDoor = () => {
    if (!backendWorker || !remoteWorker || backendFailure) return;
    const channel = new MessageChannel();
    backendWorker.postMessage({ message: { kind: 'door-port' }, port: channel.port1 }, [channel.port1]);
    postRemote({ kind: 'backend-port' }, [channel.port2]);
  };

  /**
   * Wait for terminalSocketResult confirming the remote thread connected the output socket and handed the port to the remote runtime.
   * Require an ACK for this setup attempt ID before reporting success. Late ACKs from previous attempts have no waiter and are discarded.
   */
  const terminalSocketWaiters = new Map<number, { id: string; resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  let prepareAttempt = 0;
  const connectTerminalSocket = (attempt: number, target: NodeTerminalHost): Promise<void> => {
    const worker = remoteWorker;
    if (quitting) return Promise.reject(new WireError(wire('wireDoor.server.serverEnding'), '이 서버가 끝나는 중이야.'));
    if (!worker) return Promise.reject(new WireError(wire('wireDoor.server.noDoorThread'), '원격 문 스레드가 없어 터미널 출력을 연결하지 못했어.'));
    const id = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { terminalSocketWaiters.delete(attempt); reject(new WireError(wire('wireDoor.server.terminalPortSlow'), '원격 터미널 출력 포트 준비 확인이 늦어지고 있어.')); }, 25_000);
      terminalSocketWaiters.set(attempt, { id, resolve, reject, timer });
      worker.postMessage({ terminalSocket: { id, attempt, socketPath: target.socketPath, bootSecret: target.bootSecret, bootEpoch: target.bootEpoch } });
    });
  };
  /** Clean up the remote thread's output connection after setup failure. Wait at most two seconds for a reply. */
  const closeTerminalSocket = async (attempt: number): Promise<void> => {
    const worker = remoteWorker;
    if (!worker) return;
    const closed = new Promise<void>(resolve => { terminalCloseWaiters.set(attempt, resolve); });
    try { worker.postMessage({ terminalSocketClose: { attempt } }); } catch { terminalCloseWaiters.delete(attempt); return; }
    await Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, 2_000))]);
    terminalCloseWaiters.delete(attempt);
  };
  const terminalCloseWaiters = new Map<number, () => void>();
  /** Reject all waiters immediately after setting the shutdown flag, before any other cleanup. */
  const rejectSocketWaiters = (reason: string) => {
    for (const [attempt, waiter] of terminalSocketWaiters) { clearTimeout(waiter.timer); terminalSocketWaiters.delete(attempt); waiter.reject(new Error(reason)); }
  };

  const onRemoteReady = async (doorInstanceId: string) => {
    remoteDoorInstanceId = doorInstanceId;
    remoteDoorEpoch = { doorInstanceId, registryEpoch: 0, cleanupBarrier: null, cleanupDone: new Set(), deviceAuth: new Map(), lastAuthRevision: 0 };
    connectBackendDoor();
    // Defer terminal setup because the remote gateway initializes independently.
  };

  const handleDoorOutbound = (message: DoorOutbound) => {
    switch (message.kind) {
      case 'ready':
        remoteStatus = message.status;
        void onRemoteReady(message.doorInstanceId);
        return;
      case 'status':
        remoteStatus = message.status;
        return;
      case 'log':
        log(`원격 · ${message.line}`);
        return;
      case 'host-result': {
        const item = hostWaiters.get(message.id);
        if (!item) return;
        hostWaiters.delete(message.id);
        clearTimeout(item.timer);
        if (message.ok) item.resolve({ value: message.value });
        else item.reject(message.i18n ? new WireError(message.i18n, message.error ?? '이 서버 동작이 거절됐어.') : new Error(message.error ?? '이 서버 동작이 거절됐어.'));
        return;
      }
      case 'app-request': {
        const accept = () => {
          if (appRequestStates.get(message.id) !== 'pending') return;
          appRequestStates.set(message.id, 'accepted');
          postRemote({ kind: 'app-host-accepted', id: message.id, doorInstanceId: message.doorInstanceId });
        };
        appRequestStates.set(message.id, 'pending');
        void requestGate.remoteRequest({
          id: message.id, deviceId: message.deviceId, deviceName: message.deviceName, permission: message.permission,
          deviceKind: message.deviceKind, channel: message.channel, args: message.args, registryEpoch: message.registryEpoch,
          doorInstanceId: message.doorInstanceId, requestInstanceId: message.requestInstanceId,
          connectionId: message.connectionId,
          ctx: { registryEpoch: message.registryEpoch, deviceId: message.deviceId, keyHash: message.keyHash, permission: message.permission, ...(message.webTrusted ? { webTrusted: true } : {}) },
        }, accept).then(
          value => postRemote({ kind: 'app-reply', id: message.id, doorInstanceId: message.doorInstanceId, ok: true, value }),
          error => {
            const err = error as Error & { code?: string; detail?: unknown };
            postRemote({ kind: 'app-reply', id: message.id, doorInstanceId: message.doorInstanceId, ok: false, error: err.message, code: err.code, detail: err.detail, ...(wireOf(err) ? { i18n: wireOf(err) } : {}) });
          },
        );
        return;
      }
      case 'app-request-cancel': {
        const state = appRequestStates.get(message.id);
        postRemote({ kind: 'app-request-cancel-outcome', id: message.id, doorInstanceId: message.doorInstanceId, outcome: state === 'accepted' ? 'already-accepted' : 'cancelled' });
        if (state === 'pending') appRequestStates.set(message.id, 'cancelled');
        return;
      }
      case 'device-auth': {
        const state = remoteDoorEpoch;
        if (!state || message.doorInstanceId !== remoteDoorInstanceId || message.revision <= state.lastAuthRevision) return;
        state.lastAuthRevision = message.revision;
        state.deviceAuth.clear();
        for (const item of message.devices) state.deviceAuth.set(item.deviceId, item);
        postRemote({ kind: 'device-auth-ack', revision: message.revision, doorInstanceId: message.doorInstanceId });
        return;
      }
      case 'registry-reset-barrier': {
        const state = remoteDoorEpoch;
        if (!state || message.doorInstanceId !== remoteDoorInstanceId) return;
        state.cleanupBarrier = { cleanupId: message.barrierId, staleEpoch: message.staleEpoch };
        postRemote({ kind: 'registry-reset-barrier-done', barrierId: message.barrierId, doorInstanceId: message.doorInstanceId });
        return;
      }
      case 'registry-epoch-cleanup':
        void (async () => {
          const state = remoteDoorEpoch;
          if (!state || message.doorInstanceId !== remoteDoorInstanceId) {
            postRemote({ kind: 'registry-epoch-cleanup-done', cleanupId: message.cleanupId, epoch: message.epoch, ok: false, doorInstanceId: message.doorInstanceId });
            return;
          }
          try {
            for (const { deviceId } of message.devices) {
              remotePicks.delete(deviceId);
              if (!backendFailure && !backendClosing) {
                await callBackend({ kind: 'watch-workspace', scope: null, subscriber: deviceId }).catch(() => undefined);
                await callBackend({ kind: 'watch-file', target: null, subscriber: deviceId }).catch(() => undefined);
              }
            }
            state.cleanupDone.add(`${message.cleanupId}:${message.epoch}`);
            state.registryEpoch = Math.max(state.registryEpoch, message.epoch + 1);
            state.cleanupBarrier = null;
            postRemote({ kind: 'registry-epoch-cleanup-done', cleanupId: message.cleanupId, epoch: message.epoch, ok: true, doorInstanceId: message.doorInstanceId });
          } catch {
            postRemote({ kind: 'registry-epoch-cleanup-done', cleanupId: message.cleanupId, epoch: message.epoch, ok: false, doorInstanceId: message.doorInstanceId });
          }
        })();
        return;
      case 'app-connection-closed':
        if (!backendFailure && !backendClosing) {
          void callBackend({ kind: 'unwatch-connection', connectionId: message.connectionId }).catch(() => undefined);
        }
        return;
      case 'device-gone': {
        const state = remoteDoorEpoch;
        if (!state || message.doorInstanceId !== remoteDoorInstanceId || message.registryEpoch < state.registryEpoch) return;
        remotePicks.delete(message.deviceId);
        if (!backendFailure && !backendClosing) {
          void callBackend({ kind: 'watch-workspace', scope: null, subscriber: message.deviceId }).catch(() => undefined);
          void callBackend({ kind: 'watch-file', target: null, subscriber: message.deviceId }).catch(() => undefined);
        }
        return;
      }
      default:
        return;
    }
  };

  let shutdownInternal: (reason: string) => Promise<void> = async () => undefined;

  /** Capture worker exit codes from creation. The gateway can exit immediately on shutdown request, before a later listener attaches. */
  const workerExits = new WeakMap<Worker, Promise<number>>();
  const trackExit = (worker: Worker): Worker => {
    workerExits.set(worker, new Promise<number>(resolve => { worker.once('exit', code => resolve(code)); }));
    return worker;
  };

  /**
   * Wait for voluntary worker exit (normally code 0). Force termination only on timeout and check for the exit event.
   * Return the exit code, -1 for confirmed forced exit or -2 if exit remains unconfirmed after termination.
   * Calling terminate() immediately would make even normal shutdown look like failure because it produces code 1.
   */
  const FORCED_EXIT_WAIT_MS = 5_000;
  const awaitWorkerExit = async (worker: Worker | null): Promise<number | null> => {
    if (!worker) return null;
    const exited = workerExits.get(worker);
    if (!exited) return null;
    const wait = (ms: number) => new Promise<number | undefined>(resolve => {
      const timer = setTimeout(() => resolve(undefined), ms);
      void exited.then(code => { clearTimeout(timer); resolve(code); });
    });
    const normal = await wait(15_000);
    if (normal !== undefined) return normal;
    void worker.terminate().catch(() => undefined);
    return (await wait(FORCED_EXIT_WAIT_MS)) === undefined ? -2 : -1;
  };

  /** Let host shutdown cancel a terminal child launch in progress. */
  const spawnAbort = new AbortController();
  const bornAt = performance.now();
  /** Recheck leftover helper entries for up to 10 seconds at startup before assessing them. */
  const STARTUP_REPROBE_MS = 10_000;
  /** Reject creation requests for five seconds after failed setup finishes cleanup. */
  const RETRY_AFTER_FAILURE_MS = 5_000;

  /** Log lock write failures and continue. Avoid this for initial entries and exit results where failure must affect control flow. */
  const safeLock = (what: string, action: () => void) => {
    try { action(); } catch (error) { log(`잠금 기록을 고치지 못했어(${what}) · ${error instanceof Error ? error.message : String(error)}`); }
  };

  /** Save the last cleanup result with its own ID so acknowledgement clears only the matching result. Throw on write failure. */
  const putLastCleanup = (record: LastCleanupRecord) => lock.setLastCleanup({ ...record, resultId: randomUUID() });

  const lastCleanupOf = (result: CleanupResult, source: LastCleanupRecord['source'], helperId?: string): LastCleanupRecord => ({
    at: result.at, source, confirmed: result.confirmed,
    remaining: remainingTargets(result).map(item => ({ kind: item.kind, id: item.id, ...(item.startId ? { startId: item.startId } : {}) })),
    reasons: [...result.reasons],
    ...(helperId ? { helperId } : {}),
  });

  /** Record unconfirmed cleanup as a warning without blocking setup. */
  const noteUnconfirmed = (source: LastCleanupRecord['source'], reasons: string[], from?: CleanupResult | null, helperId?: string) => {
    safeLock('마지막 정리 결과', () => putLastCleanup({
      at: new Date().toISOString(), source, confirmed: false,
      remaining: from ? lastCleanupOf(from, source).remaining : [], reasons,
      ...(helperId ? { helperId } : {}),
    }));
    log(`터미널 정리를 다 확인하지 못했어 · ${reasons.join('; ')}`);
  };

  /**
   * Record the helper's cleanup result in the host log and the lock record's last cleanup field before acknowledging it.
   * Throw if recording an exit result fails so the ACK is withheld and the child exits with code 3.
   */
  const handleCleanupResult = (result: CleanupResult, source: 'exit' | 'close', helperId: string) => {
    log(`터미널 정리 결과(${source === 'exit' ? '보조 프로세스 종료' : '터미널 닫기'}) · ${result.confirmed ? '확인됨' : `확인 못 함 · ${result.reasons.join('; ') || '이유 없음'}`}`);
    // The next cleanup result replaces the exit result. A confirmed single-terminal close preserves earlier warnings.
    if (source === 'exit') putLastCleanup(lastCleanupOf(result, source, helperId));
    else if (!result.confirmed) safeLock('마지막 정리 결과', () => putLastCleanup(lastCleanupOf(result, source, helperId)));
  };

  let preparing: Promise<NodeTerminalHost> | null = null;
  let preparingEntryId: string | null = null;
  /** Lock entry ID for the helper currently exposed as ready. */
  let publishedId: string | null = null;
  let terminalCleaning = false;
  /** IDs of helpers launched by this host to distinguish them from entries left by the next host. */
  const spawnedIds = new Set<string>();
  /**
   * Keep the in-memory helper entry blocking setup until its exit event arrives, even if the lock write failed
   * or cleanup could not confirm termination.
   */
  let memoryHelper: TerminalHelperEntry | null = null;
  /** Cleanup issues when shutdown interrupts setup. Shutdown reflects these in the exit code and stderr. */
  const prepareProblems: string[] = [];
  let terminalFailure: { reason: string; retryAtMono: number; retryAtIso: string } | null = null;

  /** Distinguish expected exits (0 or 3) from unexpected ones (1 or a signal). */
  const onHelperExit = (entryId: string, code: number | null, signal: NodeJS.Signals | null, info: { kind: string | null; result: CleanupResult | null }) => {
    if (quitting) return;
    log(`터미널 자식 종료 · code=${code ?? 'null'} signal=${signal ?? 'null'}${info.kind ? ` (${info.kind})` : ''}`);
    if (!(signal === null && (code === 0 || code === 3))) { void shutdownInternal('terminal-child-exit'); return; }
    // Warn on code 3 or a missing result. handleCleanupResult already recorded any result received.
    if (!info.result) noteUnconfirmed('missing', ['정리 결과를 받지 못했습니다(결과 미수신)'], null, entryId);
    else if (code === 3 && info.result.confirmed) noteUnconfirmed('exit', ['종료 코드 3 · 정리 결과 전달을 확인하지 못했습니다'], info.result, entryId);
    if (publishedId === entryId) { terminal = null; publishedId = null; }
    if (preparingEntryId === entryId) rejectSocketWaiters('터미널 보조 프로세스가 준비 도중 종료되었습니다.');
  };

  const spawnTerminal = (): { entryId: string; started: Promise<NodeTerminalHost> } => {
    const entryId = randomUUID();
    spawnedIds.add(entryId);
    const started = startNodeTerminalHost({
      dataDirectory: directory,
      bootEpoch,
      log,
      signal: spawnAbort.signal,
      // Register immediately after fork and clear on exit only if the ID still matches.
      // Register in memory before writing the lock. Throw on write failure to fail setup and reap the child. The memory entry blocks retries until exit is confirmed.
      onSpawn: ({ pid, startId, bootId }) => {
        const entry: TerminalHelperEntry = { id: entryId, recordedAt: new Date().toISOString(), pid, startId, bootId, status: 'starting' };
        memoryHelper = entry;
        lock.setTerminalHelper(entry);
      },
      onExit: () => {
        if (memoryHelper?.id === entryId) memoryHelper = null;
        safeLock('터미널 보조 프로세스 항목 삭제', () => { lock.clearTerminalHelper(entryId); });
      },
      onCleanupResult: (result, source) => handleCleanupResult(result, source, entryId),
      onChildExit: (code, signal, info) => onHelperExit(entryId, code, signal, info),
      engineGuard: sessionId => callBackend({ kind: 'terminal-launch-guard', sessionId }).then(() => undefined),
      engineLaunch: sessionId => callBackend({ kind: 'terminal-launch', sessionId }) as Promise<import('../shared/terminal-protocol').EngineLaunch>,
      engineClosed: sessionId => { void callBackend({ kind: 'terminal-closed', sessionId }).catch(() => undefined); },
      engineExited: (sessionId, run) => { void callBackend({ kind: 'terminal-exited', sessionId, run }).catch(() => undefined); },
    });
    return { entryId, started };
  };

  const retryError = (reason: string, retryAtIso: string, leftMs: number): Error => Object.assign(
    new Error(`터미널을 준비하지 못했습니다(${reason}). ${Math.max(1, Math.ceil(leftMs / 1000))}초 뒤(${new Date(retryAtIso).toLocaleTimeString('ko-KR', { hour12: false })})에 다시 시도할 수 있습니다.`),
    { detail: { retryAt: retryAtIso } },
  );

  /** Look for a leftover helper in memory first, including children whose exit could not be confirmed during cleanup. */
  const currentHelper = (): TerminalHelperEntry | null => memoryHelper ?? lock.terminalHelper();

  /**
   * Clear old entries once the helper is confirmed gone. If a previous host left an entry without a matching exit result,
   * record the missing result as the last cleanup outcome before clearing the entry.
   */
  const resolveAbsentEntry = (entry: TerminalHelperEntry) => {
    const last = lock.metadata.lastCleanup;
    const hasResult = last?.helperId === entry.id && last.source !== 'close' && last.source !== 'forgotten';
    if (!spawnedIds.has(entry.id) && !hasResult) {
      noteUnconfirmed('missing', [`정리 결과를 받지 못했습니다(결과 미수신) · 이전 터미널 보조 프로세스(${entry.pid})가 결과를 남기지 못하고 사라졌습니다`], null, entry.id);
    }
    if (memoryHelper?.id === entry.id) memoryHelper = null;
    safeLock('터미널 보조 프로세스 항목 삭제', () => { lock.clearTerminalHelper(entry.id); });
    log(`이전 터미널 보조 프로세스(${entry.pid})는 사라졌어. 항목을 지웠어.`);
  };

  /** Recheck the leftover helper. If gone, clear its entry and allow setup. A live or unverifiable helper blocks only setup. */
  const helperGate = async (): Promise<void> => {
    for (;;) {
      const entry = currentHelper();
      if (!entry) return;
      const presence = probeTerminalHelper(entry);
      if (presence === 'absent') { resolveAbsentEntry(entry); return; }
      const window = STARTUP_REPROBE_MS - (performance.now() - bornAt);
      if (window > 0 && !quitting) { await new Promise<void>(resolve => setTimeout(resolve, Math.min(500, window))); continue; }
      throw new Error(helperBlockMessage(entry, presence));
    }
  };

  /**
   * Recheck old entries in the background for up to 10 seconds at startup without delaying startup or waiting for the first create request.
   * Timeout alone cannot confirm exit. Leave unresolved entries for the setup check.
   */
  const startupReprobe = async (): Promise<void> => {
    for (;;) {
      if (quitting) return;
      const entry = lock.terminalHelper();
      if (!entry || spawnedIds.has(entry.id)) return;
      if (probeTerminalHelper(entry) === 'absent') { resolveAbsentEntry(entry); return; }
      const window = STARTUP_REPROBE_MS - (performance.now() - bornAt);
      if (window <= 0) return;
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(500, window)));
    }
  };

  /** Setup cleanup issues to report via exit code and stderr, or null if none. */
  const prepareLeftover = (reason: string, helper: TerminalHelperOutcome | null): string | null => {
    if (!helper) return null;
    if (!helper.exited) return `${reason} · 준비 실패 정리에서 터미널 보조 프로세스의 종료를 확인하지 못했습니다.`;
    if (helper.forced) return `${reason} · 준비 실패 정리에서 터미널 보조 프로세스를 강제로 종료했습니다.`;
    if (!(helper.signal === null && (helper.code === 0 || helper.code === 3))) return `${reason} · 준비 실패 정리 중 터미널 보조 프로세스가 비정상 종료되었습니다(종료 코드 ${helper.code ?? helper.signal ?? '알 수 없음'}).`;
    if (!helper.result) return `${reason} · 준비 실패 정리에서 터미널 정리 결과를 받지 못했습니다(결과 미수신).`;
    if (!helper.result.confirmed || helper.code === 3) return `${reason} · 준비 실패 정리에서 터미널 정리를 다 확인하지 못했습니다(${helper.result.reasons.join('; ') || '이유 없음'}).`;
    return null;
  };

  /**
   * On setup failure, cancel all stages, reap the child and clean up connections before returning the error.
   * An observed exit allows retry. Without an exit event even after forced termination, report the outcome as unknown.
   */
  const failPrepare = async (error: unknown, entryId: string, startup: TerminalHelperOutcome | null, host: NodeTerminalHost | null, attempt: number): Promise<Error> => {
    const reason = error instanceof Error ? error.message : String(error);
    let helper = startup;
    if (host) {
      terminalCleaning = true;
      safeLock('터미널 보조 프로세스 항목', () => { lock.updateTerminalHelper(entryId, 'stopping'); });
      helper = await host.shutdown();
    }
    await closeTerminalSocket(attempt);
    terminalCleaning = false;
    // Pass unconfirmed cleanup to shutdown because no terminal has been exposed for shutdown to inspect.
    if (quitting) { const leftover = prepareLeftover(reason, helper); if (leftover) prepareProblems.push(leftover); }
    const failure = error instanceof Error ? error : new Error(reason);
    if (helper && !helper.exited) {
      safeLock('터미널 보조 프로세스 항목', () => { lock.updateTerminalHelper(entryId, 'unconfirmed'); });
      noteUnconfirmed('prepare', [`${reason} · 터미널 보조 프로세스의 종료를 확인하지 못했습니다`], helper.result, entryId);
      return failure;
    }
    if (helper?.selfExit && !(helper.signal === null && (helper.code === 0 || helper.code === 3))) {
      // An unexpected child exit during setup (code 1 or signal) triggers full host shutdown.
      if (!quitting) void shutdownInternal('terminal-child-exit');
      return failure;
    }
    if (helper && (helper.forced || !helper.result || !helper.result.confirmed || helper.code === 3)) {
      noteUnconfirmed('prepare', [`${reason} · ${helper.forced ? '보조 프로세스를 강제 종료했습니다' : helper.result ? '정리 결과가 확인되지 않았습니다' : '정리 결과를 받지 못했습니다'}`], helper.result, entryId);
    }
    // Suppress retryable status once host shutdown starts.
    if (quitting) return failure;
    const retryAtMono = performance.now() + RETRY_AFTER_FAILURE_MS;
    const retryAtIso = new Date(Date.now() + RETRY_AFTER_FAILURE_MS).toISOString();
    terminalFailure = { reason, retryAtMono, retryAtIso };
    return retryError(reason, retryAtIso, RETRY_AFTER_FAILURE_MS);
  };

  /** Expose the terminal only after the child reports ready, the output socket is ready and the remote thread acknowledges this attempt ID. */
  const prepareTerminal = async (): Promise<NodeTerminalHost> => {
    const attempt = ++prepareAttempt;
    const spawned = spawnTerminal();
    preparingEntryId = spawned.entryId;
    let host: NodeTerminalHost;
    try {
      host = await spawned.started;
    } catch (error) {
      throw await failPrepare(error, spawned.entryId, (error as Partial<TerminalStartupError>).helper ?? null, null, attempt);
    }
    try {
      await connectTerminalSocket(attempt, host);
      // Recheck child liveness and host shutdown immediately before exposing the terminal.
      if (quitting) throw new WireError(wire('wireDoor.server.serverEnding'), '이 서버가 끝나는 중이야.');
      if (!host.alive()) throw new WireError(wire('wireDoor.server.terminalHelperEnded'), '터미널 보조 프로세스가 공개 직전에 끝나 있었어.');
    } catch (error) {
      throw await failPrepare(error, spawned.entryId, null, host, attempt);
    }
    terminal = host;
    publishedId = spawned.entryId;
    safeLock('터미널 보조 프로세스 항목', () => { lock.updateTerminalHelper(spawned.entryId, 'running'); });
    // Set the in-memory entry used by management status to running to match the lock record.
    if (memoryHelper?.id === spawned.entryId) memoryHelper = { ...memoryHelper, status: 'running' };
    log('터미널 보조 프로세스가 준비됐어.');
    return host;
  };

  /**
   * The single terminal state cycles through idle → preparing → ready → cleaning → idle. The first create request starts setup.
   * Concurrent requests await the same setup Promise. No request can acquire a handle before readiness.
   */
  const ensureTerminal = (): Promise<NodeTerminalHost> => {
    if (terminal) return Promise.resolve(terminal);
    if (quitting) return Promise.reject(new WireError(wire('wireDoor.server.serverEnding'), '이 서버가 끝나는 중이야.'));
    if (preparing) return preparing;
    if (terminalFailure) {
      const left = terminalFailure.retryAtMono - performance.now();
      if (left > 0) return Promise.reject(retryError(terminalFailure.reason, terminalFailure.retryAtIso, left));
    }
    terminalFailure = null;
    const run = (async () => { await helperGate(); return prepareTerminal(); })();
    preparing = run;
    const clear = () => { if (preparing === run) { preparing = null; preparingEntryId = null; } };
    run.then(clear, clear);
    return run;
  };

  const failureText = () => terminalFailure ? `터미널을 준비하지 못했습니다(${terminalFailure.reason}).` : '';

  /** Keep the response shape while idle. Only creation starts setup. Queries after failure return the reason without relaunching. */
  /** Hidden PTYs waiting for child readiness. If stopped while waiting, report completion without creating the PTY. */
  const hiddenPending = new Map<string, (event: HiddenPtyEventMessage) => void>();
  /** Shells asked for but not yet created, including while the helper starts. */
  const creating = new Map<string, Promise<unknown>>();
  const terminalFacade: NodeTerminalHost = {
    get pid() { return terminal?.pid ?? 0; },
    get startId() { return terminal?.startId ?? ''; },
    get socketPath() { return terminal?.socketPath ?? ''; },
    get bootSecret() { return terminal?.bootSecret ?? ''; },
    get bootEpoch() { return bootEpoch; },
    shells: async () => (terminal ? terminal.shells() : { ...listTerminalShells(), ...(terminalFailure ? { unavailable: failureText() } : {}) }),
    list: async () => { if (terminal) return terminal.list(); if (terminalFailure) throw new Error(failureText()); return []; },
    status: async () => { if (terminal) return terminal.status(); if (terminalFailure) throw new Error(failureText()); return []; },
    create: async (id, request, allowFolder, beforeSend) => {
      // Validate the ID and dimensions first so malformed requests cannot launch a child.
      const req = request as { cols?: unknown; rows?: unknown };
      if (typeof id !== 'string' || !TERMINAL_ID.test(id)) throw new WireError(wire('wireDoor.server.terminalIdInvalid'), '터미널 번호가 올바르지 않아.');
      const cols = req?.cols === undefined ? 80 : Number(req.cols);
      const rows = req?.rows === undefined ? 24 : Number(req.rows);
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 500) throw new WireError(wire('wireDoor.server.terminalSizeInvalid'), '터미널 크기가 올바르지 않아.');
      const made = ensureTerminal().then(host => host.create(id, request, allowFolder, beforeSend));
      creating.set(id, made);
      const done = () => { if (creating.get(id) === made) creating.delete(id); };
      void made.then(done, done);
      return made;
    },
    command: async (shellId, command) => { if (!terminal) throw new WireError(wire('wireDoor.server.terminalNotReady'), '터미널이 아직 준비되지 않았어.'); return terminal.command(shellId, command); },
    kill: id => {
      terminal?.kill(id);
      // A shell still being created is not there to stop yet: stop it once it is.
      void creating.get(id)?.then(() => terminal?.kill(id)).catch(() => {});
    },
    // Only hidden PTY start triggers setup. Send writes and stops only to a ready child. An absent child has already exited.
    hiddenPty: (request, reply) => {
      const waiting = hiddenPending.get(request.id);
      if (request.op === 'kill' && waiting) { hiddenPending.delete(request.id); waiting({ kind: 'hidden-pty-event', id: request.id, event: 'exit', code: -1, signal: 0 }); return; }
      if (request.op !== 'start') { terminal?.hiddenPty(request, reply); return; }
      hiddenPending.set(request.id, reply);
      void ensureTerminal().then(host => { if (hiddenPending.delete(request.id)) host.hiddenPty(request, reply); },
        error => { if (hiddenPending.delete(request.id)) reply({ kind: 'hidden-pty-event', id: request.id, event: 'failed', error: error instanceof Error ? error.message : String(error) }); });
    },
    alive: () => terminal?.alive() ?? false,
    shutdown: async () => terminal?.shutdown() ?? { exited: true, forced: false, code: null, signal: null, selfExit: false, result: null },
  };

  /** Terminal report for status and check. Recheck leftover entries without clearing them. Only setup checks and explicit forget can clear them. */
  const terminalReport = (): TerminalReport => {
    const helper = currentHelper();
    let phase: TerminalReport['phase'] = 'idle';
    let reason: string | null = null;
    if (terminal) phase = 'ready';
    else if (terminalCleaning) phase = 'cleaning';
    else if (preparing) phase = 'preparing';
    else if (terminalFailure) { phase = 'failed'; reason = terminalFailure.reason; }
    else if (helper) {
      const presence = probeTerminalHelper(helper);
      if (presence !== 'absent') { phase = 'unknown'; reason = helperBlockMessage(helper, presence); }
    }
    return { phase, reason, retryAt: terminalFailure && !terminal ? terminalFailure.retryAtIso : null, helper: helper ?? null, lastCleanup: lock.metadata.lastCleanup ?? null };
  };

  const startWorkers = async () => {
    const workerDir = join(distDir(), 'server');
    backendWorker = trackExit(new Worker(join(workerDir, 'backend-worker.cjs'), {
      workerData: { directory, readyMeta: { node: process.version, pid: process.pid }, hostContext: { hostId, bootGeneration } },
    }));
    remoteWorker = trackExit(new Worker(join(workerDir, 'remote-worker.cjs'), {
      workerData: { webRoot: existsSync(join(distDir(), 'web')) ? join(distDir(), 'web') : undefined },
    }));

    backendWorker.on('message', (data: { message?: unknown; port?: MessagePort }) => {
      const envelope = data.message ?? data;
      const kind = (envelope as { kind?: string })?.kind;
      if (kind === 'ready') {
        backendReady = true;
        if (!hostContextSent) {
          hostContextSent = true;
          backendWorker!.postMessage({ message: { kind: 'host-context', hostId, bootGeneration } });
        }
        return;
      }
      if (kind === 'changed') {
        const sessionId = (envelope as { sessionId?: unknown }).sessionId;
        // Pass the change sequence as the second argument only when both ID and sequence are present.
        const { changeEpoch, changeSeq } = envelope as { changeEpoch?: unknown; changeSeq?: unknown };
        const stamp = typeof changeEpoch === 'string' && typeof changeSeq === 'number' ? { changeEpoch, changeSeq } : null;
        // Scope set list and local work history notifications. Older connections ignore the scope and refresh everything.
        const changeScope = (envelope as { scope?: unknown }).scope;
        postRemote({ kind: 'app-event', channel: 'lair:changed', args: (changeScope === 'pane-sets' || changeScope === 'schedules' || changeScope === 'settings') && typeof sessionId !== 'string' ? [null, stamp, changeScope] : [typeof sessionId === 'string' ? sessionId : null,
          ...(stamp ? [stamp] : [])] });
        return;
      }
      if (kind === 'file-changed' && typeof (envelope as { path?: unknown }).path === 'string') {
        const message = envelope as { path: string; subscriber?: string };
        if (message.subscriber && message.subscriber !== 'window') {
          postRemote({ kind: 'app-event', channel: 'lair:file-changed', args: [message.path], deviceId: message.subscriber });
        }
        return;
      }
      if (kind === 'workspace-changed') {
        const message = envelope as { stopped?: boolean; subscriber?: string };
        if (message.subscriber && message.subscriber !== 'window') {
          postRemote({ kind: 'app-event', channel: 'lair:workspace-changed', args: [message.stopped === true], deviceId: message.subscriber });
        }
        return;
      }
      if (kind === 'attention' && (envelope as { event?: unknown }).event) {
        const message = envelope as { event: unknown; os?: boolean };
        postRemote({ kind: 'app-event', channel: 'lair:attention', args: [message.event, message.os === true] });
        return;
      }
      if (kind === 'attention-count' && typeof (envelope as { count?: unknown }).count === 'number') {
        postRemote({ kind: 'app-event', channel: 'remote:attention-count', args: [(envelope as { count: number }).count] });
        return;
      }
      if (kind === 'backup-folder') {
        const note = envelope as { id?: unknown; folder?: unknown };
        if (typeof note.id === 'string' && typeof note.folder === 'string') backendPending.get(note.id)?.onFolder?.(note.folder);
        return;
      }
      if (kind === 'notice') {
        postRemote({ kind: 'app-event', channel: 'lair:error', args: [(envelope as { error?: string }).error ?? '결과 저장 상태를 확인해 줘.', false,
          ...((envelope as { error?: string }).error === undefined ? [wire('wireDoor.server.resultSaveUnconfirmed')] : isWireText((envelope as { i18n?: unknown }).i18n) ? [(envelope as { i18n: WireText }).i18n] : [])] });
        return;
      }
      if (kind === 'terminal-state' && typeof (envelope as { sessionId?: unknown }).sessionId === 'string') {
        const message = envelope as { sessionId: string; title?: string; before?: string | null; after?: string };
        postRemote({ kind: 'app-event', channel: 'remote:terminal-state', args: [{ sessionId: message.sessionId, title: message.title, before: message.before, after: message.after }] });
        return;
      }
      // Return events for backend hidden PTY requests (agy in-app login) over the same channel.
      if (kind === 'hidden-pty') {
        const request = parseHiddenPtyRequest(envelope);
        if (request) terminalFacade.hiddenPty(request, event => { try { backendWorker?.postMessage({ message: event }); } catch { /* Backend shutting down */ } });
        return;
      }
      const response = envelope as { kind?: string; id?: string; value?: unknown; error?: string; i18n?: unknown; backupKind?: string; backupFolder?: string; backupDeleted?: boolean; backupDetail?: string; backupDetailI18n?: unknown };
      if (response.kind === 'response' && typeof response.id === 'string') {
        const pending = backendPending.get(response.id);
        if (!pending) return;
        // Backup errors during shutdown can precede the close reply. Keep them pending to deliver a HostClosedError with the close outcome.
        // The backend's backupKind distinguishes shutdown interruption, unrelated failure and unknown outcome.
        if (response.error && pending.backup && backendClosing) {
          pending.deferredError = response.error;
          pending.deferredOutcome = { kind: response.backupKind, folder: response.backupFolder, deleted: response.backupDeleted, detail: response.backupDetail, ...(isWireText(response.backupDetailI18n) ? { detailI18n: response.backupDetailI18n } : {}) };
          return;
        }
        backendPending.delete(response.id);
        clearTimeout(pending.timer);
        if (response.error) {
          // Preserve backend error codes for the gateway protocol and UI decisions.
          const code = typeof (response as { code?: unknown }).code === 'string' ? (response as { code: string }).code : undefined;
          // Match the desktop main.ts rejection prefix so the composer can identify a definitive send rejection.
          const sentence = ((response as { rejectedSend?: unknown }).rejectedSend === true ? 'LAIR_SEND_REJECTED:' : '') + response.error;
          pending.reject(isWireText(response.i18n) ? new WireError(response.i18n, sentence, code) : Object.assign(new Error(sentence), code ? { code } : {}));
        }
        else pending.resolve(response.value);
      }
    });
    backendWorker.on('error', error => { backendFailure = error.message; log(`백엔드 오류 · ${error.message}`); });
    backendWorker.on('exit', code => {
      if (!quitting && code !== 0) { backendFailure = `백엔드가 종료되었습니다(${code}).`; void shutdownInternal('backend-exit'); }
    });

    remoteWorker.on('message', (data: { message?: unknown; ports?: MessagePort[]; port?: MessagePort; terminalSocketResult?: { id: string; attempt: number; ok: boolean; error?: string }; terminalSocketClosed?: { attempt: number } }) => {
      if (data.terminalSocketClosed) {
        terminalCloseWaiters.get(data.terminalSocketClosed.attempt)?.();
        return;
      }
      if (data.terminalSocketResult) {
        const result = data.terminalSocketResult;
        // Match both the current setup attempt and request IDs. Discard late ACKs from earlier attempts.
        const waiter = terminalSocketWaiters.get(result.attempt);
        if (!waiter || waiter.id !== result.id) return;
        terminalSocketWaiters.delete(result.attempt);
        clearTimeout(waiter.timer);
        if (result.ok) waiter.resolve();
        else waiter.reject(new Error(result.error ?? '원격 터미널 출력 포트를 준비하지 못했습니다.'));
        return;
      }
      handleDoorOutbound((data.message ?? data) as DoorOutbound);
    });
    remoteWorker.on('error', error => { log(`원격 오류 · ${error.message}`); void shutdownInternal('remote-error'); });
    remoteWorker.on('exit', code => { if (!quitting && code !== 0) void shutdownInternal(`remote-exit-${code}`); });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('백엔드 준비 시간 제한을 넘었습니다.')), 120_000);
      const check = setInterval(() => {
        if (backendReady) { clearInterval(check); clearTimeout(timer); resolve(); }
        if (backendFailure) { clearInterval(check); clearTimeout(timer); reject(new Error(backendFailure)); }
      }, 50);
    });

    const snapshot = await callBackend({ kind: 'snapshot' }) as { workspace: { path: string | null } };
    // host init completes workspace trust and first-run setup. Skip the UI flow here.
    if (!snapshot.workspace.path) throw new Error('작업 폴더가 준비되지 않았습니다. 이 데이터 폴더는 host init 으로 만든 것이 아닐 수 있습니다.');

    // Defer terminal setup until the first create request.
    postRemote({
      kind: 'init', dataDir: directory, settings, appVersion: 'server', appBuild: 'server', hostOs: process.platform, packaged: true,
      transition: remoteTransition, password: { generation: access.generation, hash: access.hash },
    });
  };

  const runShutdown = async (reason: string): Promise<void> => {
    quitting = true;
    log(`종료 중 · ${reason}`);
    // The shutdown flag blocks new setup attempts and ACK waiters. Reject all existing ACK waiters first,
    // cancel and clean up every pending setup stage, then stop the ready child.
    rejectSocketWaiters('이 서버가 종료 중입니다.');
    spawnAbort.abort();
    if (preparing) await preparing.catch(() => undefined);
    let cleanupError: unknown = null;
    /** Complete shutdown despite terminal helper or backup warnings. Report them via exit code and stderr. */
    const problems: string[] = [];
    let backendExit: number | null = null;
    let closeInfo: { confirmed: boolean; unconfirmed: { folder: string; detail: string } | null } = { confirmed: false, unconfirmed: null };
    let remoteExit: number | null = null;
    problems.push(...prepareProblems);
    try {
      postRemote({ kind: 'shutdown' });
      if (terminal) {
        const helper = terminal;
        const entryId = publishedId;
        terminal = null;
        publishedId = null;
        if (entryId) safeLock('터미널 보조 프로세스 항목', () => { lock.updateTerminalHelper(entryId, 'stopping'); });
        const outcome = await helper.shutdown();
        if (!outcome.exited) {
          if (entryId) safeLock('터미널 보조 프로세스 항목', () => { lock.updateTerminalHelper(entryId, 'unconfirmed'); });
          problems.push(`터미널 보조 프로세스(pid ${helper.pid})의 종료를 확인하지 못했습니다. 항목은 잠금 기록에 남겼습니다.`);
        } else {
          if (outcome.forced) problems.push('터미널 보조 프로세스가 종료 요청에도 종료되지 않아 강제로 종료했습니다.');
          else if (outcome.code !== 0) problems.push(`터미널 보조 프로세스가 비정상 종료되었습니다(종료 코드 ${outcome.code ?? outcome.signal ?? '알 수 없음'}).`);
          if (!outcome.result) problems.push('터미널 정리 결과를 받지 못했습니다.');
          else if (!outcome.result.confirmed) problems.push(`터미널 정리를 다 확인하지 못했습니다(${outcome.result.reasons.join('; ') || '이유 없음'}).`);
          if (outcome.forced || !outcome.result) noteUnconfirmed(outcome.result ? 'exit' : 'missing', [outcome.forced ? '보조 프로세스를 강제 종료했습니다' : '정리 결과를 받지 못했습니다(결과 미수신)'], outcome.result);
        }
      }
      backendClosing = true;
      if (backendWorker && !backendFailure) {
        try {
          const closed = await callBackend({ kind: 'close' }) as { backupUnconfirmed?: { folder: string; detail: string } } | undefined;
          // A backend close reply without the unconfirmed flag confirms that active backups were aborted.
          closeInfo = { confirmed: !closed?.backupUnconfirmed, unconfirmed: closed?.backupUnconfirmed ?? null };
          // Unconfirmed backup abort, completion or deletion arrives as a structured result. Continue shutdown and record the reason.
          if (closed?.backupUnconfirmed) {
            const item = closed.backupUnconfirmed;
            problems.push(`백업을 끝까지 확인하지 못했습니다. 폴더 ${item.folder} · ${item.detail}`);
          }
        } catch (error) { cleanupError = cleanupError ?? error; }
      }
    } catch (error) {
      cleanupError = cleanupError ?? error;
    }
    backendExit = await awaitWorkerExit(backendWorker);
    remoteExit = await awaitWorkerExit(remoteWorker);
    backendWorker = null;
    remoteWorker = null;
    // Clear timers such as the one-hour backup timeout and explicitly fail unanswered requests so they cannot delay shutdown.
    for (const [id, item] of backendPending) {
      clearTimeout(item.timer); backendPending.delete(id);
      item.reject(new HostClosedError(closedRequestMessage(item, closeInfo), closeInfo.confirmed, closeInfo.unconfirmed, closedBackupOutcome(item, closeInfo)));
    }
    for (const [id, item] of hostWaiters) { clearTimeout(item.timer); hostWaiters.delete(id); item.reject(new WireError(wire('wireDoor.server.serverEndedRequest'), '이 서버가 끝나 요청을 마치지 못했어.')); }
    const exitText = (code: number | null) => code === -1 ? '제한 시간 뒤 강제 종료' : code === -2 ? '강제 종료 뒤에도 종료 확인 못 함' : String(code);
    if ((backendExit !== null && backendExit !== 0) || (remoteExit !== null && remoteExit !== 0)) {
      const unconfirmed = backendExit === -2 || remoteExit === -2;
      const detail = `백엔드 ${exitText(backendExit)}, 원격 ${exitText(remoteExit)}`;
      const workerError = new WorkerExitError(
        unconfirmed
          ? `백그라운드 프로세스 종료를 확인하지 못했습니다. 잠금 기록을 남겨 둡니다. (${detail})`
          : `백그라운드 프로세스를 강제로 종료했습니다. (${detail})`,
        unconfirmed,
      );
      // Preserve unconfirmed exit status even after an earlier error.
      if (unconfirmed || !cleanupError) cleanupError = workerError;
      process.exitCode = 1;
      throw cleanupError;
    }
    // Shutdown is complete. Unconfirmed terminal or backup outcomes require a nonzero exit and an explanation on stderr.
    if (problems.length) {
      for (const line of problems) console.error(`[lair-host] 종료 확인 · ${line}`);
      cleanupError = cleanupError ?? new Error(problems.join(' '));
    }
    if (cleanupError) { process.exitCode = 1; throw cleanupError; }
  };

  /** Cache one shutdown Promise so internal errors, management commands and signals all await the same completion. */
  let shutdownPromise: Promise<void> | null = null;
  let serving = false;
  shutdownInternal = (reason: string) => {
    if (!shutdownPromise) {
      shutdownPromise = runShutdown(reason);
      if (serving && reason !== 'management-shutdown' && reason !== 'startup-failed') options.onInternalShutdown?.(reason);
      // Prevent unhandled rejections for void calls. Awaiting callers still receive the rejection through the same Promise.
      shutdownPromise.catch(() => undefined);
    }
    return shutdownPromise;
  };

  // Recheck old helper entries in the background without blocking startup or waiting for the first create request.
  void startupReprobe().catch(error => log(`이전 터미널 보조 프로세스 항목 재조회 실패 · ${error instanceof Error ? error.message : String(error)}`));
  try {
    await startWorkers();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('원격 접속 준비 시간 제한을 넘었습니다.')), 60_000);
      const check = setInterval(() => {
        if (remoteDoorInstanceId) { clearInterval(check); clearTimeout(timer); resolve(); }
        if (backendFailure) { clearInterval(check); clearTimeout(timer); reject(new Error(backendFailure)); }
      }, 100);
    });
  } catch (error) {
    // Only log cleanup failures so they cannot mask the original cause.
    await shutdownInternal('startup-failed').catch(cleanup => log(`기동 실패 뒤 정리 오류 · ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`));
    throw error;
  }

  serving = true;
  return {
    getStatus: (): HostServeStatus => ({
      terminal: terminalReport(),
      phase: backendFailure ? 'failed' : quitting ? 'stopping' : 'ready', running: !quitting && !backendFailure, hostId, hostName, workspace, remote: remoteStatus,
      backendReady, backendFailure, enginesWaiting: false,
      message: backendFailure ?? (quitting ? '이 서버가 종료 중입니다.' : remoteStatus?.state === 'on' ? 'backend·remote가 연결되었습니다. 터미널은 처음 사용할 때 준비합니다.' : '원격 접속을 켜는 중입니다.'),
    }),
    runHostOp: (id, request) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { hostWaiters.delete(id); reject(new WireError(wire('wireDoor.server.hostOpTimeout'), '이 서버 동작 응답 시간 제한을 넘었어.')); }, 30_000);
      hostWaiters.set(id, { resolve, reject, timer });
      postRemote({ kind: 'host', id, request });
    }),
    getSettings: () => structuredClone(settings),
    changeAddresses: async (next, onSaved) => {
      // Adopt the new settings only once saved, so a refused save can be retried.
      const changed = { ...settings, addresses: next.addresses, cloudflare: next.cloudflare };
      saveRemoteSettings(directory, changed, next.dropBindings);
      settings = changed;
      // Report persistence before waiting for application so later timeout replies include saved:true.
      onSaved?.();
      postRemote({ kind: 'settings', settings });
      // Briefly wait for gateway status reflecting the new settings to confirm live application.
      const want = JSON.stringify([next.addresses, next.cloudflare.via ?? null]);
      let applied = false;
      for (let waited = 0; waited < 3000 && !applied; waited += 100) {
        const seen = remoteStatus?.settings;
        applied = Boolean(seen) && JSON.stringify([seen!.addresses, seen!.cloudflare?.via ?? null]) === want;
        if (!applied) await new Promise(resolve => setTimeout(resolve, 100));
      }
      const needsRestart = next.cloudflare.enabled && applied && Boolean(remoteStatus?.listening.cloudflare); // listening holds the listen error or null on success. Only a persistent error requires restart.
      return { saved: true as const, applied, needsRestart };
    },
    createAccessPassword: async () => {
      if (!storedAccess) throw new StoredFileUnreadableError(accessPathOf(directory));
      const password = newAccessPassword();
      const next: AccessPasswordFile = { version: 1, generation: access.generation + 1, hash: accessPasswordHash(password), setAt: new Date().toISOString() };
      writeAccess(directory, next);
      access.generation = next.generation;
      access.hash = next.hash;
      access.setAt = next.setAt;
      postRemote({ kind: 'password', generation: next.generation, hash: next.hash });
      return { password, generation: next.generation };
    },
    backupRecords: async (destination, onFolder) => {
      const result = await callBackend({ kind: 'backup-records', destination, ...(onFolder ? { announceFolder: true } : {}) }, onFolder ? { onFolder } : undefined) as { path: string; ok: boolean; integrity: string; matchesSource: boolean };
      return { path: result.path, ok: result.ok, integrity: result.integrity, matchesSource: result.matchesSource };
    },
    forgetTerminalHelper: expectedId => {
      // Allow explicit forget by matching ID even for in-memory entries whose exit could not be confirmed during setup cleanup.
      const entry = currentHelper();
      if (!entry) return { ok: false, message: '지울 터미널 보조 프로세스 항목이 없습니다.' };
      if (entry.id !== expectedId) return { ok: false, message: '확인한 항목과 지금 항목이 다릅니다(식별자가 바뀌었습니다). 다시 확인해 주세요.' };
      if (publishedId === entry.id || preparingEntryId === entry.id) return { ok: false, message: '지금 이 서버가 사용하는 보조 프로세스라 지울 수 없습니다.' };
      // Update the lock record first. Throw on write failure to keep the in-memory entry and report failure.
      if (lock.terminalHelper()?.id === entry.id) lock.clearTerminalHelper(entry.id);
      if (memoryHelper?.id === entry.id) memoryHelper = null;
      safeLock('마지막 정리 결과', () => putLastCleanup({
        at: new Date().toISOString(), source: 'forgotten', confirmed: false,
        remaining: [{ kind: 'process', id: entry.pid, ...(entry.startId !== UNKNOWN_ID ? { startId: entry.startId } : {}) }],
        reasons: ['사용자가 종료를 확인하지 못한 채 보조 프로세스 항목을 지웠습니다(미확인을 감수한 결정)'],
      }));
      // The user accepts an unverified exit. This neither confirms exit nor kills the process.
      log(`사용자가 터미널 보조 프로세스 항목을 잊었어(pid ${entry.pid}, 시작 표지 ${entry.startId}, 기록 ${entry.recordedAt}). 종료 확인이 아니라 미확인을 감수한 결정이야. 프로세스는 건드리지 않았어.`);
      return { ok: true, message: `터미널 보조 프로세스 항목(pid ${entry.pid})을 지웠습니다. 종료를 확인한 것은 아닙니다.` };
    },
    acknowledgeLastCleanup: expectedResultId => {
      const last = lock.metadata.lastCleanup;
      if (!last) return { ok: false, message: '지울 마지막 정리 결과가 없습니다.' };
      // An empty string means the observed result lacked an ID. Clear only if the current result also lacks one.
      if (expectedResultId !== undefined && (last.resultId ?? '') !== expectedResultId) return { ok: false, message: '확인한 정리 결과와 지금 결과가 다릅니다(새 결과가 기록되었습니다). 다시 확인해 주세요.' };
      lock.setLastCleanup(null);
      log('사용자가 마지막 터미널 정리 결과를 확인했다고 지웠어.');
      return { ok: true, message: '마지막 정리 결과를 지웠습니다.' };
    },
    backendMaintenance: request => callBackend(request),
    backendOpsSummary: () => callBackend({ kind: 'ops-summary' }),
    backendRaw: request => callBackend(request),
    requestUpdateRestart: () => { void shutdownInternal('update-restart'); },
    requestRestoreRestart: () => { void shutdownInternal('management-restore'); },
    shutdown: () => shutdownInternal('management-shutdown'),
  };
}
