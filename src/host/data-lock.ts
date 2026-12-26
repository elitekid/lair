import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { readBootId, readProcessStartId, UNKNOWN_ID } from '../terminal/process-id';
import { storeNative, type SessionDb } from '../backend/store-native';
import { wire, wireOf, type WireText } from '../shared/i18n/wire';

export { readProcessStartId };

export const LOCK_STAKE = '.lair-host-lock';
export const LOCK_META = '.lair-host-lock.meta';
export const LOCK_SQLITE = 'lock.sqlite';

const HOST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DataLockErrorKind = 'permission' | 'contention' | 'corruption' | 'io' | 'kind' | 'stale-owner';

export class DataLockError extends Error {
  readonly kind: DataLockErrorKind;
  /** Desktop dialogs localize this wire text while message retains the original wording. */
  readonly i18n?: WireText;

  constructor(kind: DataLockErrorKind, message: string, i18n?: WireText) {
    super(message);
    this.name = 'DataLockError';
    this.kind = kind;
    if (i18n) this.i18n = i18n;
  }
}

export interface LockChildRecord {
  pid: number;
  startId: string;
  label?: string;
}

/**
 * Persist any outstanding terminal helper entry even after the host exits.
 * Each new ID prevents a late exit event from clearing a newer entry.
 * starting follows fork, running means ready, stopping follows a shutdown request, and unconfirmed means no exit event even after a forced stop.
 */
export type TerminalHelperStatus = 'starting' | 'running' | 'stopping' | 'unconfirmed';

export interface TerminalHelperEntry {
  id: string;
  /** Timestamp for display. */
  recordedAt: string;
  pid: number;
  /** Process start marker or UNKNOWN_ID if unavailable. */
  startId: string;
  /** OS boot identifier (Linux boot_id or macOS boot time), or UNKNOWN_ID if unavailable. */
  bootId: string;
  status: TerminalHelperStatus;
}

/** The last cleanup result is informational and never blocks startup. Keep it until replaced or acknowledged via check. */
export interface LastCleanupRecord {
  at: string;
  /** exit: result sent as the helper process exits; close: terminal closed; prepare: cleanup after failed setup; missing: no result received; forgotten: the user discarded the entry while still unconfirmed. */
  source: 'exit' | 'close' | 'prepare' | 'missing' | 'forgotten';
  confirmed: boolean;
  /** Remaining targets use PID and start marker for processes, PGID for groups. */
  remaining: Array<{ kind: 'process' | 'group'; id: number; startId?: string }>;
  /** Reasons include incomplete descendant lookup or a missing result. */
  reasons: string[];
  /** Acknowledgment clears only the result whose ID the caller read. */
  resultId?: string;
  /** Helper entry ID lets the next host check for a matching exit result. */
  helperId?: string;
}

/**
 * Track the desktop backend by PID, start marker and boot ID. Clear it only after confirming exit.
 * If the main process exits without confirmation, the next launch rechecks the saved entry just like a terminal helper.
 */
export interface BackendProcessEntry {
  /** Unique per entry so the caller can recheck identity immediately before removal. */
  id: string;
  recordedAt: string;
  pid: number;
  /** Process start marker or UNKNOWN_ID if unavailable. */
  startId: string;
  /** OS boot identifier or UNKNOWN_ID if unavailable. */
  bootId: string;
}

export interface LockMetadata {
  version: 1;
  pid: number;
  startId: string;
  nonce: string;
  acquiredAt: string;
  children?: LockChildRecord[];
  terminalHelper?: TerminalHelperEntry;
  lastCleanup?: LastCleanupRecord;
  /** Backend launched by the desktop app. Unused on the server. */
  backendProcess?: BackendProcessEntry;
  /** A clean release timestamp lets the next owner proceed even if the previous process is still alive, as with a short-lived server update lock. */
  releasedAt?: string;
}

export interface ResolvedDataDirectory {
  path: string;
  uid: number;
  gid: number;
}

export interface DataLock {
  readonly directory: string;
  readonly bootNonce: string;
  readonly metadata: LockMetadata;
  updateChildren(children: LockChildRecord[]): void;
  /** Terminal helper entry in the current lock record. */
  terminalHelper(): TerminalHelperEntry | null;
  /** Record the helper immediately after fork, replacing the single previous entry if present. */
  setTerminalHelper(entry: TerminalHelperEntry): void;
  /** Update state only for a matching ID. Return false on mismatch. */
  updateTerminalHelper(id: string, status: TerminalHelperStatus): boolean;
  /** Clear only a matching ID so late exit events cannot remove newer entries. Return true on removal. */
  clearTerminalHelper(id: string): boolean;
  setLastCleanup(record: LastCleanupRecord | null): void;
  /** Entry for the desktop app's backend. */
  backendProcess(): BackendProcessEntry | null;
  /** Record backend identity immediately after launch. Throw if the write fails. */
  setBackendProcess(entry: BackendProcessEntry): void;
  /** Clear only a matching ID. Call after confirmed exit or explicit user acceptance of an unconfirmed exit. */
  clearBackendProcess(id: string): boolean;
  release(): void;
}

type ProcessPresence = 'alive' | 'absent' | 'unknown';

/** native/checkpoints/store_side.pruv opens the lock connection. Read the result from storeOpenResult.code. */
interface LockNative {
  sdLockOpen(path: string): SessionDb;
  sdLockRelease(db: SessionDb): boolean;
}

let heldLockDb: SessionDb | null = null;

function lockError(kind: DataLockErrorKind, message: string, i18n?: WireText): never {
  throw new DataLockError(kind, message, i18n);
}

function assertSameOwner(mode: number, uid: number, gid: number): void {
  const expectedUid = process.getuid?.();
  // Require only the owner's UID and modes 0700/0600. Group ownership may be inherited from /tmp and grants no access with 0700.
  if (expectedUid === undefined) lockError('permission', 'Unix 사용자 정보를 확인할 수 없습니다.', wire('wireDoor.lock.unixUser'));
  if (uid !== expectedUid) lockError('permission', '데이터 폴더 소유자가 현재 사용자와 다릅니다.', wire('wireDoor.lock.dirOwner'));
  if ((mode & 0o777) !== 0o700) lockError('permission', '데이터 폴더 권한이 0700이 아닙니다. 기존 권한은 자동으로 바꾸지 않습니다.', wire('wireDoor.lock.dirMode'));
}

/** Use label in Korean messages and the literal filename in name for other languages. */
function assertRegularFile(mode: number, uid: number, gid: number, nlink: number, expectedMode: number, label: string, name: string): void {
  if ((mode & constants.S_IFMT) !== constants.S_IFREG) lockError('kind', `일반 파일이 아닙니다: ${label}`, wire('wireDoor.lock.fileNotRegular', { name }));
  if (nlink !== 1) lockError('kind', `파일의 링크 수가 1이 아닙니다: ${label}`, wire('wireDoor.lock.fileLinks', { name }));
  if ((mode & 0o777) !== expectedMode) lockError('permission', `파일 권한이 올바르지 않습니다(필요한 권한 ${expectedMode.toString(8)}): ${label}`, wire('wireDoor.lock.fileMode', { name, mode: expectedMode.toString(8) }));
  const expectedUid = process.getuid?.();
  if (expectedUid === undefined) lockError('permission', 'Unix 사용자 정보를 확인할 수 없습니다.', wire('wireDoor.lock.unixUser'));
  if (uid !== expectedUid) lockError('permission', `파일 소유자가 현재 사용자와 다릅니다: ${label}`, wire('wireDoor.lock.fileOwner', { name }));
}

function assertLocalFilesystem(path: string): void {
  try {
    const fs = statfsSync(path) as { type?: number; fstype?: number };
    const type = fs.type ?? fs.fstype;
    if (process.platform === 'linux' && type !== undefined) {
      const network = new Set([0x6969, 0xff534d42, 0x65735546, 0x6e667364]);
      if (network.has(type)) lockError('kind', '데이터 폴더가 로컬 파일 시스템에 있지 않습니다.', wire('wireDoor.lock.notLocalFs'));
    }
  } catch (error) {
    lockError('io', `데이터 폴더의 파일 시스템을 확인하지 못했습니다: ${(error as Error).message}`, wireOf(error) ?? wire('wireDoor.lock.fsCheckFailed', { reason: (error as Error).message }));
  }
}

export async function resolveDataDirectory(input: string): Promise<ResolvedDataDirectory> {
  if (!input.trim()) lockError('kind', '데이터 폴더 경로가 비어 있습니다.', wire('wireDoor.lock.pathEmpty'));
  let path: string;
  try {
    path = await realpath(input);
  } catch {
    lockError('kind', '데이터 폴더를 찾을 수 없습니다.', wire('wireDoor.lock.dirNotFound'));
  }
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    lockError('io', `데이터 폴더 상태를 읽지 못했습니다: ${(error as Error).message}`, wire('wireDoor.lock.dirStatFailed', { reason: (error as Error).message }));
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) lockError('kind', '데이터 폴더가 실제 폴더가 아닙니다.', wire('wireDoor.lock.dirNotDirectory'));
  if (path !== input && path !== input.replace(/\/+$/, '')) {
    try {
      if (lstatSync(input).isSymbolicLink()) lockError('kind', '데이터 폴더 경로에 심볼릭 링크가 있습니다.', wire('wireDoor.lock.pathSymlink'));
    } catch (error) {
      if (error instanceof DataLockError) throw error;
      lockError('io', `입력한 데이터 폴더 경로를 확인하지 못했습니다: ${(error as Error).message}`, wire('wireDoor.lock.inputPathFailed', { reason: (error as Error).message }));
    }
  }
  assertSameOwner(stat.mode, stat.uid, stat.gid);
  assertLocalFilesystem(path);
  return { path, uid: stat.uid, gid: stat.gid };
}

function readMetadata(path: string): LockMetadata | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) lockError('kind', '잠금 정보 파일 경로에 심볼릭 링크가 있습니다.', wire('wireDoor.lock.metaSymlink'));
    assertRegularFile(stat.mode, stat.uid, stat.gid, stat.nlink, 0o600, '잠금 정보 파일', LOCK_META);
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockMetadata>;
    if (parsed.version !== 1 || typeof parsed.pid !== 'number' || typeof parsed.startId !== 'string'
      || typeof parsed.nonce !== 'string' || typeof parsed.acquiredAt !== 'string'
      || !HOST_ID.test(parsed.nonce)) {
      lockError('corruption', '잠금 정보 파일 형식이 올바르지 않습니다.', wire('wireDoor.lock.metaFormat'));
    }
    if (parsed.releasedAt !== undefined && typeof parsed.releasedAt !== 'string') lockError('corruption', '잠금 정보의 해제 시각이 올바르지 않습니다.', wire('wireDoor.lock.metaReleasedAt'));
    if (parsed.terminalHelper !== undefined) {
      const helper = parsed.terminalHelper as Partial<TerminalHelperEntry> | null;
      if (!helper || typeof helper.id !== 'string' || typeof helper.recordedAt !== 'string' || typeof helper.pid !== 'number'
        || typeof helper.startId !== 'string' || typeof helper.bootId !== 'string'
        || !['starting', 'running', 'stopping', 'unconfirmed'].includes(String(helper.status))) {
        lockError('corruption', '잠금 정보의 터미널 보조 프로세스 항목이 올바르지 않습니다.', wire('wireDoor.lock.metaHelper'));
      }
    }
    if (parsed.backendProcess !== undefined) {
      const backend = parsed.backendProcess as Partial<BackendProcessEntry> | null;
      if (!backend || typeof backend.id !== 'string' || typeof backend.recordedAt !== 'string' || typeof backend.pid !== 'number'
        || typeof backend.startId !== 'string' || typeof backend.bootId !== 'string') {
        lockError('corruption', '잠금 정보의 백그라운드 프로세스 항목이 올바르지 않습니다.', wire('wireDoor.lock.metaBackend'));
      }
    }
    if (parsed.lastCleanup !== undefined) {
      const last = parsed.lastCleanup as Partial<LastCleanupRecord> | null;
      if (!last || typeof last.at !== 'string' || typeof last.confirmed !== 'boolean' || !Array.isArray(last.remaining) || !Array.isArray(last.reasons)) {
        lockError('corruption', '잠금 정보의 마지막 정리 결과가 올바르지 않습니다.', wire('wireDoor.lock.metaCleanup'));
      }
    }
    if (parsed.children !== undefined) {
      if (!Array.isArray(parsed.children)) lockError('corruption', '잠금 정보의 하위 프로세스 목록이 올바르지 않습니다.', wire('wireDoor.lock.metaChildren'));
      for (const child of parsed.children) {
        if (!child || typeof child.pid !== 'number' || typeof child.startId !== 'string') {
          lockError('corruption', '잠금 정보의 하위 프로세스 기록이 올바르지 않습니다.', wire('wireDoor.lock.metaChild'));
        }
      }
    }
    return parsed as LockMetadata;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof DataLockError) throw error;
    lockError('io', `잠금 정보 파일을 읽지 못했습니다: ${(error as Error).message}`, wire('wireDoor.lock.metaReadFailed', { reason: (error as Error).message }));
  }
}

function writeMetadata(path: string, metadata: LockMetadata): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(metadata)}\n`, { mode: 0o600, flag: 'wx' });
  const stat = lstatSync(temporary);
  assertRegularFile(stat.mode, stat.uid, stat.gid, stat.nlink, 0o600, '잠금 정보 임시 파일', `${LOCK_META}.tmp`);
  renameSync(temporary, path);
}

export function readLockMetadata(directory: string): LockMetadata | null {
  return readMetadata(join(directory, LOCK_META));
}

function probeProcess(pid: number, startId: string): ProcessPresence {
  if (pid <= 0) return 'absent';
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'absent';
    return 'unknown';
  }
  const observed = readProcessStartId(pid);
  if (observed === null) return 'unknown';
  return observed === startId ? 'alive' : 'absent';
}

/** Preserve all three states for callers that must distinguish an unavailable lookup from an absent process. */
export function probeLockOwner(pid: number, startId: string): ProcessPresence {
  return probeProcess(pid, startId);
}

export function processAlive(pid: number, startId: string): boolean {
  return probeProcess(pid, startId) === 'alive';
}

/**
 * Recheck a leftover terminal helper on startup and on every terminal creation request.
 * ESRCH or a different boot ID or start marker means absent. Matching PID, start marker and boot ID mean alive.
 * An existing PID with an unavailable marker or a blocked lookup yields unknown.
 */
export function probeTerminalHelper(entry: Pick<TerminalHelperEntry, 'pid' | 'startId' | 'bootId'>): ProcessPresence {
  if (entry.pid <= 0) return 'absent';
  const bootId = readBootId();
  if (bootId !== UNKNOWN_ID && entry.bootId !== UNKNOWN_ID && bootId !== entry.bootId) return 'absent';
  let blocked = false;
  try {
    process.kill(entry.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'absent';
    blocked = true;
  }
  if (entry.startId === UNKNOWN_ID) return 'unknown';
  const observed = readProcessStartId(entry.pid);
  if (observed === null) return 'unknown';
  if (observed !== entry.startId) return 'absent';
  // Without a boot ID, even a matching PID and start marker leave the process state unknown.
  if (bootId === UNKNOWN_ID || entry.bootId === UNKNOWN_ID) return 'unknown';
  return blocked ? 'unknown' : 'alive';
}

/** Give separate guidance for alive and unknown. Restarting the host may leave either condition unresolved. */
export function helperBlockMessage(entry: TerminalHelperEntry, presence: 'alive' | 'unknown'): string {
  return presence === 'alive'
    ? `이전 터미널 보조 프로세스(${entry.pid})가 아직 실행 중입니다. 그 프로세스가 종료되면 다시 사용할 수 있습니다.`
    : `이전 터미널 보조 프로세스(${entry.pid})의 종료 여부를 확인하지 못했습니다.`;
}

function verifyPreviousOwner(metadata: LockMetadata | null): void {
  if (!metadata) return;
  const selfStartId = readProcessStartId(process.pid);
  if (!selfStartId) lockError('io', '현재 프로세스 시작 시각을 확인하지 못했습니다.', wire('wireDoor.lock.startTimeUnknown'));
  if (metadata.pid === process.pid && metadata.startId === selfStartId) return;
  // A clean release lets a live owner relinquish the lock. Still check registered children below.
  const ownerPresence = metadata.releasedAt ? 'absent' : probeProcess(metadata.pid, metadata.startId);
  if (ownerPresence === 'alive') {
    lockError('contention', '같은 데이터 폴더를 다른 Lair가 사용 중입니다.', wire('wireDoor.lock.inUse'));
  }
  if (ownerPresence === 'unknown') {
    lockError('stale-owner', '이전 Lair 프로세스 상태를 확인하지 못했습니다. 저장소를 열지 않습니다.', wire('wireDoor.lock.ownerUnknown'));
  }
  for (const child of metadata.children ?? []) {
    const childPresence = probeProcess(child.pid, child.startId);
    if (childPresence === 'alive') {
      lockError('stale-owner', '이전 Lair가 실행한 하위 프로세스가 아직 실행 중입니다. 저장소를 열지 않습니다.', wire('wireDoor.lock.childAlive'));
    }
    if (childPresence === 'unknown') {
      lockError('stale-owner', '이전 Lair가 실행한 하위 프로세스의 상태를 확인하지 못했습니다. 저장소를 열지 않습니다.', wire('wireDoor.lock.childUnknown'));
    }
  }
}

function prepareLockSqlite(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    closeSync(fd);
    fd = undefined;
    return;
  } catch (error) {
    if (fd !== undefined) {
      closeSync(fd);
      fd = undefined;
    }
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      lockError('io', `lock.sqlite 파일을 준비하지 못했습니다: ${(error as Error).message}`, wire('wireDoor.lock.sqlitePrepareFailed', { reason: (error as Error).message }));
    }
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) lockError('kind', 'lock.sqlite 경로에 심볼릭 링크가 있습니다.', wire('wireDoor.lock.sqliteSymlink'));
  assertRegularFile(stat.mode, stat.uid, stat.gid, stat.nlink, 0o600, 'lock.sqlite', LOCK_SQLITE);
}

function openExclusiveLockSqlite(path: string): SessionDb {
  if (heldLockDb) lockError('contention', '이 프로세스가 이미 lock.sqlite 연결을 사용 중입니다.', wire('wireDoor.lock.sqliteHeld'));
  let db: SessionDb | undefined;
  let opened = { code: 3, message: '' };
  try {
    const native = storeNative<LockNative>();
    db = native.sdLockOpen(path);
    opened = native.storeOpenResult(db);
  } catch (error) {
    opened = { code: 3, message: (error as Error).message };
  }
  if (opened.code === 0 && db) { heldLockDb = db; return db; }
  const reason = opened.message;
  switch (opened.code) {
    case 3: lockError('io', `lock.sqlite 파일을 열지 못했습니다: ${reason}`, wire('wireDoor.lock.sqliteOpenFailed', { reason }));
    case 4: lockError('corruption', `lock.sqlite journal_mode 값이 DELETE가 아닙니다(현재 값: ${reason || '없음'}).`, wire('wireDoor.lock.journalMode', { mode: reason || '-' }));
    case 5: lockError('contention', '다른 프로세스가 같은 데이터 폴더를 잠그고 있습니다.', wire('wireDoor.lock.sqliteBusy'));
    default: lockError('io', `lock.sqlite 파일을 잠그지 못했습니다: ${reason}`, wire('wireDoor.lock.sqliteLockFailed', { reason }));
  }
}

function rollbackHeldLock(db: SessionDb): void {
  try {
    storeNative<LockNative>().sdLockRelease(db);
  } catch { /* Connection already closed. */ }
  if (heldLockDb === db) heldLockDb = null;
}

function buildMetadata(previous: LockMetadata | null): LockMetadata {
  const startId = readProcessStartId(process.pid);
  if (!startId) lockError('io', '현재 프로세스 시작 시각을 확인하지 못했습니다.', wire('wireDoor.lock.startTimeUnknown'));
  const sameProcess = previous?.pid === process.pid && previous.startId === startId;
  return {
    version: 1,
    pid: process.pid,
    startId,
    nonce: sameProcess ? previous!.nonce : randomUUID(),
    acquiredAt: new Date().toISOString(),
    ...(sameProcess && previous?.children ? { children: previous.children } : {}),
    // Preserve the terminal helper and last cleanup result across host changes for the next host to recheck.
    ...(previous?.terminalHelper ? { terminalHelper: previous.terminalHelper } : {}),
    ...(previous?.lastCleanup ? { lastCleanup: previous.lastCleanup } : {}),
    // Likewise, retain the desktop backend entry for the next launch to verify.
    ...(previous?.backendProcess ? { backendProcess: previous.backendProcess } : {}),
  };
}

export async function acquireDataLock(directory: string): Promise<DataLock> {
  if (heldLockDb) lockError('contention', '이 프로세스가 이미 데이터 폴더를 잠그고 있습니다.', wire('wireDoor.lock.processHeld'));
  const resolved = await resolveDataDirectory(directory);
  const metaPath = join(resolved.path, LOCK_META);
  const sqlitePath = join(resolved.path, LOCK_SQLITE);
  prepareLockSqlite(sqlitePath);
  let db: SessionDb | null = null;
  try {
    db = openExclusiveLockSqlite(sqlitePath);
    const previous = readMetadata(metaPath);
    verifyPreviousOwner(previous);
    const metadata = buildMetadata(previous);
    writeMetadata(metaPath, metadata);
    return {
      directory: resolved.path,
      bootNonce: metadata.nonce,
      metadata,
      updateChildren(children) {
        const next: LockMetadata = { ...metadata, children: [...children] };
        writeMetadata(metaPath, next);
        metadata.children = next.children;
      },
      terminalHelper: () => metadata.terminalHelper ?? null,
      setTerminalHelper(entry) {
        writeMetadata(metaPath, { ...metadata, terminalHelper: entry });
        metadata.terminalHelper = entry;
      },
      updateTerminalHelper(id, status) {
        if (metadata.terminalHelper?.id !== id) return false;
        const entry = { ...metadata.terminalHelper, status };
        writeMetadata(metaPath, { ...metadata, terminalHelper: entry });
        metadata.terminalHelper = entry;
        return true;
      },
      clearTerminalHelper(id) {
        if (metadata.terminalHelper?.id !== id) return false;
        const { terminalHelper: _removed, ...rest } = metadata;
        writeMetadata(metaPath, rest);
        delete metadata.terminalHelper;
        return true;
      },
      setLastCleanup(record) {
        if (record) {
          writeMetadata(metaPath, { ...metadata, lastCleanup: record });
          metadata.lastCleanup = record;
        } else {
          const { lastCleanup: _removed, ...rest } = metadata;
          writeMetadata(metaPath, rest);
          delete metadata.lastCleanup;
        }
      },
      backendProcess: () => metadata.backendProcess ?? null,
      setBackendProcess(entry) {
        writeMetadata(metaPath, { ...metadata, backendProcess: entry });
        metadata.backendProcess = entry;
      },
      clearBackendProcess(id) {
        if (metadata.backendProcess?.id !== id) return false;
        const { backendProcess: _removed, ...rest } = metadata;
        writeMetadata(metaPath, rest);
        delete metadata.backendProcess;
        return true;
      },
      release() {
        if (heldLockDb !== db) lockError('io', 'lock.sqlite 연결 상태가 맞지 않습니다.', wire('wireDoor.lock.releaseState'));
        // Release the lock connection even with a helper outstanding. The next host rechecks its persisted entry.
        for (const child of metadata.children ?? []) {
          const presence = probeProcess(child.pid, child.startId);
          if (presence === 'alive') {
            lockError('stale-owner', '실행한 하위 프로세스가 아직 실행 중이어서 잠금을 해제하지 않습니다.', wire('wireDoor.lock.releaseChildAlive'));
          }
          if (presence === 'unknown') {
            lockError('stale-owner', '실행한 하위 프로세스의 상태를 확인하지 못해 잠금을 해제하지 않습니다.', wire('wireDoor.lock.releaseChildUnknown'));
          }
        }
        // Mark a clean release so the next owner knows this process no longer owns the lock even while still alive.
        writeMetadata(metaPath, { ...metadata, releasedAt: new Date().toISOString() });
        rollbackHeldLock(db!);
      },
    };
  } catch (error) {
    if (db) rollbackHeldLock(db);
    throw error;
  }
}

export type PreviousBackendState =
  | { state: 'clear' }
  | { state: 'alive' | 'unknown'; entry: BackendProcessEntry };

/**
 * Check the previous desktop backend before launching another or changing data, including restores.
 * Clear the entry immediately if the first lookup finds no PID or a different start marker or boot ID.
 * Retry alive or unknown states for up to waitMs and return any unresolved state. A timeout neither proves exit nor triggers a kill.
 */
export async function checkPreviousBackend(lock: DataLock, waitMs = 10_000, pollMs = 500): Promise<PreviousBackendState> {
  const entry = lock.backendProcess();
  if (!entry) return { state: 'clear' };
  const deadline = Date.now() + waitMs;
  for (;;) {
    const presence = probeTerminalHelper(entry);
    if (presence === 'absent') {
      lock.clearBackendProcess(entry.id);
      return { state: 'clear' };
    }
    if (Date.now() >= deadline) return { state: presence, entry };
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
  }
}

/** When the user accepts an unconfirmed exit, recheck identity under the data lock immediately before removal. Return true if removed. */
export function forgetPreviousBackend(lock: DataLock, entry: BackendProcessEntry): boolean {
  if (lock.backendProcess()?.id !== entry.id) return false;
  return lock.clearBackendProcess(entry.id);
}

export function assertNoRegisteredChildrenSurvive(metadata: LockMetadata | null): void {
  if (!metadata?.children?.length) return;
  for (const child of metadata.children) {
    const presence = probeProcess(child.pid, child.startId);
    if (presence === 'alive') {
      lockError('stale-owner', '이전 Lair가 실행한 하위 프로세스가 아직 실행 중입니다. 저장소를 열지 않습니다.', wire('wireDoor.lock.childAlive'));
    }
    if (presence === 'unknown') {
      lockError('stale-owner', '이전 Lair가 실행한 하위 프로세스의 상태를 확인하지 못했습니다. 저장소를 열지 않습니다.', wire('wireDoor.lock.childUnknown'));
    }
  }
}

/**
 * Edit the lock record while the host is offline. Acquire the exclusive data lock, call edit, then release the lock.
 * A running host causes a contention error. In that case, ask the host to edit via its admin socket.
 */
export async function editLockRecordOffline<T>(directory: string, edit: (lock: DataLock) => T): Promise<T> {
  const lock = await acquireDataLock(directory);
  try {
    return edit(lock);
  } finally {
    lock.release();
  }
}
