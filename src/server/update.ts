import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { storeNative, sqliteError } from '../backend/store-native.js';
import { installLock } from '../backend/store-native-backup.js';
import { isAbsolute, join, resolve } from 'node:path';
import { createRecordsBackup, upgradeBackupFolder } from '../backend/backup.js';
import { SessionStore, STORE_VERSION } from '../backend/store.js';
import { downloadAsset, sha256File } from '../desktop/update/download.js';
import { fetchFeed, parseSignedFeed, pickServerUpdate, serverAssetKey } from '../desktop/update/feed.js';
import type { UpdateAsset, UpdateInfo } from '../desktop/update/types.js';
import { acquireDataLock, DataLockError, probeLockOwner, readProcessStartId, resolveDataDirectory, type DataLock } from '../host/data-lock.js';
import { describeInstall, loadBuildInfo, readBuildInfo, readCurrentTarget, type ServerBuildInfo } from './buildinfo.js';
import { queryManagementSocket } from './data-life.js';
import { verifyPackageManifest, verifyRequiredLayout } from './package-manifest.js';
import { detectSystemdUser, readUnitFile, SERVICE_UNIT_NAME } from './service-unit.js';

const JOURNAL_FILE = 'update-journal.json';
const HISTORY_FILE = 'update-history.json';
const LOCK_FILE = 'update.lock';
const HISTORY_KEEP = 50;
const DEFAULT_WAIT_MINUTES = 30;
const DRAIN_POLL_MS = 5_000;
const HEALTH_TIMEOUT_MS = 90_000;
const HEALTH_POLL_MS = 2_000;
/** Stopping the service can take the full 150-second server shutdown budget. */
const STOP_WAIT_MS = 200_000;
const SYSTEMCTL_TIMEOUT_MS = 30_000;
const SYSTEMCTL_SLOW_TIMEOUT_MS = 200_000;
const FOLDER_PART = /^[A-Za-z0-9._+-]{1,80}$/;
/** The server expires maintenance leases after 60 seconds without a poll (MAINTENANCE_LEASE_MS in service.ts). Renew every sixth of that interval. */
const LEASE_REFRESH_MS = 10_000;
const LEASE_GONE = /그 유지보수를 찾지 못했어/;
const PUBLISHER_NOTE = '이 패키지의 발행자는 확인하지 않았습니다(파일 목록·버전 정보만 확인)';
const NOT_RUNNING = /이 서버가 실행 중이 아니야|이 서버 잠금 메타데이터가 없어/;

type Phase = 'prepared' | 'draining' | 'backed-up' | 'switched' | 'restarting' | 'healthy' | 'rolled-back' | 'stuck' | 'aborted';
type Result = 'healthy' | 'switched' | 'rolled-back' | 'stuck' | 'aborted';

interface Side { folder: string; build: string; release: number; storeVersion: number }
interface BackupRecord { path: string; integrity: string; matchesSource: boolean }

/** Write update-journal.json atomically in the installation directory at each step. A false settled flag marks an unfinished update. */
interface Journal {
  id: string;
  startedAt: string;
  updatedAt: string;
  dataDir: string;
  from: Side;
  to: Side;
  phase: Phase;
  settled: boolean;
  backup?: BackupRecord;
  wasRunning: boolean;
  service: 'systemd' | null;
  remoteStateBefore: string | null;
  bootNonceBefore: string | null;
  maintenanceId?: string;
  message?: string;
}

interface HistoryEntry { id?: string; at: string; from: { release: number; build: string }; to: { release: number; build: string }; result: Result; reason?: string; backup?: string }
interface FailedRelease { release: number; build: string; at: string; reason: string }
interface History { format: 1; entries: HistoryEntry[]; failed: FailedRelease[] }

class Abort extends Error { constructor(message: string) { super(message); this.name = 'Abort'; } }

function log(line: string): void { console.error(`[lair-update] ${line}`); }
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

function atomicWrite(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`${path} 파일을 읽지 못했습니다: ${(error as Error).message}`);
  }
}

export function readJournal(installDir: string): Journal | null { return readJson<Journal>(join(installDir, JOURNAL_FILE)); }

function readHistory(installDir: string): History {
  const value = readJson<History>(join(installDir, HISTORY_FILE));
  return value && Array.isArray(value.entries) && Array.isArray(value.failed) ? value : { format: 1, entries: [], failed: [] };
}

/** Wrap in single quotes for pasting into a shell, escaping embedded quotes as '\''. */
function shq(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }

/** Keep one row per journal ID. Repeated calls replace the earlier result. */
function recordHistory(installDir: string, entry: HistoryEntry, failed?: FailedRelease): void {
  const history = readHistory(installDir);
  history.entries = [...history.entries.filter(item => !entry.id || item.id !== entry.id), entry].slice(-HISTORY_KEEP);
  if (failed && !history.failed.some(item => item.release === failed.release && item.build === failed.build)) history.failed.push(failed);
  atomicWrite(join(installDir, HISTORY_FILE), history);
}

function isFailedRelease(history: History, release: number, build?: string): FailedRelease | undefined {
  return history.failed.find(item => item.release === release && (build === undefined || item.build === build));
}

/** status and check report the last result and unfinished work, or null outside an installed build. */
export function describeUpdateState(): { lastResult: HistoryEntry | null; unfinished: { id: string; phase: Phase; to: Side; message?: string; recover: string } | null; failedReleases: number[] } | null {
  const install = describeInstall();
  if (!install) return null;
  try {
    const history = readHistory(install.installDir);
    const journal = readJournal(install.installDir);
    return {
      lastResult: history.entries.at(-1) ?? null,
      unfinished: journal && !journal.settled
        ? { id: journal.id, phase: journal.phase, to: journal.to, ...(journal.message ? { message: journal.message } : {}), recover: `lair host update recover --data-dir=${shq(journal.dataDir)}` }
        : null,
      failedReleases: history.failed.map(item => item.release),
    };
  } catch (error) {
    return { lastResult: null, unfinished: null, failedReleases: [], ...{ error: (error as Error).message } };
  }
}

// ---------- Execution helpers ----------

interface RunResult { code: number | null; stdout: string; stderr: string; missing: boolean }

function run(command: string, args: string[], timeout: number): Promise<RunResult> {
  return new Promise(done => {
    execFile(command, args, { timeout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) { done({ code: 0, stdout, stderr, missing: false }); return; }
      const failure = error as NodeJS.ErrnoException & { code?: number | string };
      done({ code: typeof failure.code === 'number' ? failure.code : null, stdout: stdout ?? '', stderr: stderr || failure.message, missing: failure.code === 'ENOENT' });
    });
  });
}

const systemctl = (args: string[], timeout = SYSTEMCTL_TIMEOUT_MS) => run('systemctl', ['--user', ...args], timeout);

type Reply = Record<string, unknown> & { ok?: boolean; error?: string };

async function ask(dataDir: string, action: string, extra?: Parameters<typeof queryManagementSocket>[2]): Promise<Reply> {
  return await queryManagementSocket(dataDir, action, extra) as unknown as Reply;
}

/** systemd enforces StartLimitBurst even on manual starts and restarts. Reset it so crashes in the new release cannot block rollback. Only log reset failures. */
async function resetFailed(): Promise<void> {
  const reset = await systemctl(['reset-failed', SERVICE_UNIT_NAME]);
  if (reset.code !== 0) log(`systemctl reset-failed 명령이 ${reset.missing ? '없습니다' : `실패했습니다(${reset.stderr.trim().split('\n')[0] || `코드 ${reset.code}`})`}. 그래도 계속 진행합니다.`);
}

interface Lease { stop(): void; lost(): string | null }

/** Renew the lease from drain completion until just before switching. lost() explains if the lease vanished, changed ID or left idle. */
function startLeaseHeartbeat(dataDir: string, id: string): Lease {
  let reason: string | null = null;
  let failures = 0;
  let busy = false;
  const timer = setInterval(() => {
    if (busy || reason) return;
    busy = true;
    void (async () => {
      try {
        const poll = await ask(dataDir, 'maintenance-status', { id });
        if (poll.ok !== true) {
          if (typeof poll.error === 'string' && LEASE_GONE.test(poll.error)) reason = `유지보수 상태가 해제되었습니다: ${poll.error}`;
          else if (++failures >= 3) reason = `유지보수 상태를 연장하지 못했습니다(관리 연결 실패 ${failures}번): ${String(poll.error ?? '')}`;
        } else {
          failures = 0;
          if (poll.state !== 'idle') reason = `접수를 멈춘 뒤에 새 작업이 시작되었습니다(${JSON.stringify(poll.counts)}).`;
        }
      } catch (error) {
        if (++failures >= 3) reason = `유지보수 상태를 연장하지 못했습니다: ${(error as Error).message}`;
      } finally { busy = false; }
    })();
  }, LEASE_REFRESH_MS);
  timer.unref();
  return { stop: () => clearInterval(timer), lost: () => reason };
}

type HostState = { kind: 'running'; status: Reply } | { kind: 'stopped' } | { kind: 'unknown'; error: string };

async function hostState(dataDir: string): Promise<HostState> {
  const response = await ask(dataDir, 'status');
  if (response.ok === true && 'running' in response) return { kind: 'running', status: response };
  if (response.ok === false && typeof response.error === 'string' && NOT_RUNNING.test(response.error)) return { kind: 'stopped' };
  return { kind: 'unknown', error: typeof response.error === 'string' ? response.error : '이 서버 상태를 확인하지 못했습니다.' };
}

function absoluteFlag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`--${name} 값은 절대 경로만 사용할 수 있습니다.`);
  return resolve(value);
}

function requireDataDir(flags: Map<string, string | true>): string {
  const value = flags.get('data-dir');
  if (typeof value !== 'string' || !value.trim()) throw new Error('--data-dir=<절대 경로> 를 지정하세요.');
  if (!isAbsolute(value)) throw new Error('--data-dir 는 절대 경로만 사용할 수 있습니다.');
  return value.trim();
}

function refuseRoot(): void {
  if (process.getuid?.() === 0) throw new Error('root로 Lair server host를 실행하지 않습니다.');
}

function feedFlag(flags: Map<string, string | true>): string | undefined {
  const value = flags.get('feed');
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error('--feed=<주소> 에 주소를 입력하세요.');
  return value.trim();
}

function sideOf(folder: string, info: ServerBuildInfo): Side {
  return { folder, build: info.build, release: info.release, storeVersion: info.storeVersion };
}

// ---------- check ----------

async function cmdCheck(flags: Map<string, string | true>): Promise<void> {
  const current = readBuildInfo();
  if (!current) {
    console.log(JSON.stringify({ ok: true, installed: false, message: '설치 버전이 아니라 업데이트를 확인하지 않습니다.' }, null, 2));
    return;
  }
  const install = describeInstall(current);
  const feedUrl = feedFlag(flags) ?? current.updateFeed;
  const state = describeUpdateState();
  const out: Record<string, unknown> = {
    ok: true, installed: true, current: { build: current.build, release: current.release, version: current.version, storeVersion: current.storeVersion, platform: current.platform },
    install, feed: feedUrl ?? null, lastResult: state?.lastResult ?? null, unfinished: state?.unfinished ?? null,
  };
  if (!feedUrl) {
    out.message = '업데이트 정보 주소가 없습니다(build.json 의 updateFeed 도 --feed 도 없습니다).';
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const key = serverAssetKey(process.platform, process.arch);
  if (!key) {
    out.ok = false;
    out.message = `이 컴퓨터(${process.platform}-${process.arch})용 서버 패키지는 없습니다.`;
    console.log(JSON.stringify(out, null, 2));
    process.exitCode = 1;
    return;
  }
  let info: UpdateInfo;
  try { info = parseSignedFeed(await fetchFeed(feedUrl)); } catch (error) {
    out.ok = false;
    out.message = `업데이트 정보를 확인하지 못했습니다: ${(error as Error).message}`;
    console.log(JSON.stringify(out, null, 2));
    process.exitCode = 1;
    return;
  }
  const asset = pickServerUpdate(info, key, { release: current.release });
  const failed = install ? isFailedRelease(readHistory(install.installDir), info.release, asset?.build) : undefined;
  out.latest = { release: info.release, version: info.version, notes: info.notes, publishedAt: info.publishedAt, storeVersion: info.storeVersion, assetKey: key, hasAsset: Boolean(info.serverAssets?.[key]) };
  out.newer = Boolean(asset);
  out.skippedByFailure = Boolean(asset && failed);
  out.message = !asset
    ? (info.serverAssets?.[key] ? '지금 버전이 최신입니다.' : `업데이트 정보에 ${key} 패키지가 없습니다.`)
    : failed
      ? `release ${info.release} 버전은 전에 실패해서(${failed.reason}) 건너뜁니다. 그래도 진행하려면 apply --force 를 실행하세요.`
      : `새 버전(release ${info.release})이 있습니다. lair host update apply --data-dir=<절대 경로> 로 업데이트하세요.`;
  console.log(JSON.stringify(out, null, 2));
}

// ---------- Installation lock ----------

interface LockOwner { pid?: unknown; startedAt?: unknown }

/** Use owner metadata only in rejection messages. It has no bearing on lock ownership. */
function readLockOwner(path: string): LockOwner | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return value && typeof value === 'object' ? value as LockOwner : null;
  } catch { return null; }
}

/**
 * Hold an exclusive lock on <install>/update.lock.sqlite throughout the update, as in data-lock.ts.
 * The OS releases it on process death, so no stale lock recovery is needed. update.lock just lists the owner's PID and start time.
 */
function takeInstallLock(installDir: string): () => void {
  const infoPath = join(installDir, LOCK_FILE);
  let unlock: () => void;
  try {
    unlock = installLock(join(installDir, `${LOCK_FILE}.sqlite`));
  } catch (error) {
    const message = (error as Error).message;
    if (!/SQLITE_BUSY|database is locked/i.test(message)) throw new Error(`업데이트 잠금용 sqlite 파일을 잠그지 못했습니다: ${message}`);
    const owner = readLockOwner(infoPath);
    throw new Error(`다른 업데이트가 실행 중입니다(pid ${typeof owner?.pid === 'number' ? owner.pid : '?'}, 시작 ${String(owner?.startedAt ?? '?')}). 끝난 뒤 다시 실행해 주세요.`);
  }
  try {
    writeFileSync(infoPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch { /* Informational only */ }
  return () => {
    try { rmSync(infoPath, { force: true }); } catch { /* Already gone */ }
    unlock();
  };
}

// ---------- Download, extraction and verification ----------

interface Staged { root: string; folder: string; info: ServerBuildInfo; dir: string }

async function extractAndVerify(archive: string, installDir: string, expected: { asset?: UpdateAsset; feed?: UpdateInfo }): Promise<Staged> {
  // Inspect entries before extraction and reject links, devices, FIFOs and setuid, setgid or sticky bits.
  const listing = await run('tar', ['-tvzf', archive], 600_000);
  if (listing.code !== 0) throw new Error(`패키지 목록을 읽지 못했습니다: ${listing.missing ? 'tar 가 없습니다' : listing.stderr.trim().split('\n')[0] || `코드 ${listing.code}`}`);
  const specials: string[] = [];
  for (const line of listing.stdout.split('\n')) {
    if (!line.trim()) continue;
    const head = /^([-dlhcbps])([-rwxsStT]{9})[@+.]?\s/.exec(line);
    if (!head) { specials.push(`목록 줄을 해석하지 못했습니다: ${line.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '')}`); continue; }
    if (head[1] !== '-' && head[1] !== 'd') specials.push(`일반 파일·폴더가 아닙니다(${head[1]}): ${line.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '')}`);
    else if (/[sStT]/.test(head[2]!)) specials.push(`특수 권한 비트가 있습니다: ${line.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '')}`);
    else if (/ link to /.test(line)) specials.push(`하드 링크가 있습니다: ${line.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '')}`);
    if (specials.length >= 10) break;
  }
  if (specials.length) throw new Error(`패키지 목록에 허용하지 않는 항목이 있어 압축을 풀지 않았습니다:\n  ${specials.join('\n  ')}`);
  const dir = join(installDir, 'staging', randomUUID());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const untar = await run('tar', ['-xzpf', archive, '-C', dir], 600_000);
  if (untar.code !== 0) throw new Error(`패키지 압축을 풀지 못했습니다: ${untar.missing ? 'tar 가 없습니다' : untar.stderr.trim().split('\n')[0] || `코드 ${untar.code}`}`);
  const names = readdirSync(dir);
  const match = names.length === 1 ? /^lair-server-(\d+)-(linux-x64|linux-arm64|darwin-arm64)$/.exec(names[0]!) : null;
  if (!match || !lstatSync(join(dir, names[0]!)).isDirectory()) throw new Error(`패키지의 최상위 항목이 lair-server-<release>-<platform> 폴더 하나가 아닙니다(${names.join(', ') || '비어 있음'}).`);
  const root = join(dir, names[0]!);
  const verdict = await verifyPackageManifest(root);
  if (!verdict.ok) throw new Error(`패키지 파일 목록 검사에 실패했습니다:\n  ${verdict.errors.join('\n  ')}`);
  const info = loadBuildInfo(root);
  if (!info) throw new Error('패키지 build.json 이 없거나 kind 가 server 가 아닙니다.');
  const machine = `${process.platform}-${process.arch}`;
  if (info.platform !== machine) throw new Error(`패키지 플랫폼(${info.platform})이 이 컴퓨터(${machine})와 다릅니다.`);
  const layout = await verifyRequiredLayout(root, info.platform);
  if (!layout.ok) throw new Error(`패키지에 서버 실행에 필요한 파일이 빠졌습니다. 전환하지 않았습니다:\n  ${layout.errors.join('\n  ')}`);
  if (info.release !== Number(match[1]) || info.platform !== match[2]) throw new Error('패키지 폴더 이름과 build.json 의 release·platform 이 다릅니다.');
  if (!FOLDER_PART.test(info.build)) throw new Error(`build 이름(${info.build})을 폴더 이름으로 사용할 수 없습니다.`);
  const { asset, feed } = expected;
  if (asset && info.build !== asset.build) throw new Error(`패키지 build(${info.build})가 업데이트 정보의 build(${asset.build})와 다릅니다.`);
  if (feed && (info.release !== feed.release || info.version !== feed.version || info.storeVersion !== feed.storeVersion)) {
    throw new Error('패키지 build.json 의 release·version·storeVersion 이 업데이트 정보와 다릅니다.');
  }
  return { root, folder: `${info.release}-${info.build}`, info, dir };
}

// ---------- Switch releases ----------

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Replace current atomically by renaming a temporary symlink. */
function pointCurrent(installDir: string, folder: string): void {
  const link = join(installDir, 'current');
  const stat = lstatOrNull(link);
  if (stat && !stat.isSymbolicLink()) throw new Error(`${link} 경로가 링크가 아닙니다. 직접 옮긴 뒤 다시 실행해 주세요.`);
  const temp = join(installDir, `.current.tmp-${process.pid}`);
  rmSync(temp, { force: true });
  symlinkSync(join('versions', folder), temp);
  renameSync(temp, link);
}

/** Read the storage format in read-only mode. Return 0 for a missing file. Throw on open failure because rollback safety is unknown. */
function readStoreFormat(dataDir: string): number {
  const path = join(dataDir, 'lair.sqlite');
  const result = storeNative<unknown>().storeFormat(path);
  if (result.code) throw sqliteError(result);
  return result.value;
}

// ---------- Health check ----------

interface HealthWant { build: string; release: number; notBootNonce: string | null; remoteOn: boolean }

async function waitHealthy(dataDir: string, want: HealthWant, timeoutMs = HEALTH_TIMEOUT_MS): Promise<{ ok: true } | { ok: false; reason: string }> {
  const deadline = Date.now() + timeoutMs;
  let last = '아직 응답이 없습니다.';
  for (;;) {
    const state = await hostState(dataDir);
    if (state.kind === 'running') {
      const s = state.status;
      const problems: string[] = [];
      if (s.running !== true) problems.push('running 상태가 아닙니다');
      if (want.notBootNonce && s.bootNonce === want.notBootNonce) problems.push('아직 이전 프로세스입니다(bootNonce 가 같습니다)');
      if (s.backendReady !== true) problems.push('백엔드가 준비되지 않았습니다');
      if (s.build !== want.build || s.release !== want.release) problems.push(`실행 중인 버전이 ${String(s.build)}(release ${String(s.release)})입니다`);
      if (want.remoteOn && s.remoteState !== 'on') problems.push(`원격 접속이 ${String(s.remoteState)} 상태입니다(켜져 있어야 합니다)`);
      if (s.webAssetsReady !== true) problems.push('웹 파일 목록이 준비되지 않았습니다');
      if (!problems.length) return { ok: true };
      last = problems.join(' · ');
    } else {
      last = state.kind === 'stopped' ? '서버가 아직 실행되지 않았습니다.' : state.error;
    }
    if (Date.now() >= deadline) return { ok: false, reason: `${Math.round(timeoutMs / 1000)}초 안에 상태 확인을 통과하지 못했습니다: ${last}` };
    await sleep(HEALTH_POLL_MS);
  }
}

// ---------- Release directory cleanup ----------

async function pruneVersions(installDir: string, keep: Set<string>): Promise<{ removed: string[]; kept: string[]; skipped?: string }> {
  const versions = join(installDir, 'versions');
  const ps = await run('ps', ['-axo', 'pid=,command='], 10_000);
  if (ps.code !== 0) return { removed: [], kept: [], skipped: `프로세스 목록을 읽지 못해(ps) 버전 폴더를 정리하지 않았습니다: ${ps.stderr.trim().split('\n')[0] || `코드 ${ps.code}`}` };
  const removed: string[] = [];
  const kept: string[] = [];
  for (const name of readdirSync(versions)) {
    if (name.startsWith('.')) continue;
    if (keep.has(name)) { kept.push(name); continue; }
    const path = join(versions, name);
    const stat = lstatOrNull(path);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const used = ps.stdout.split('\n').some(line => line.includes(`/versions/${name}/`) || line.includes(path));
    if (used) { kept.push(name); continue; }
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return { removed, kept };
}

// ---------- apply ----------

interface Env { installDir: string; dataDir: string; current: ServerBuildInfo; fromFolder: string; flags: Map<string, string | true> }

interface Run {
  env: Env;
  journal: Journal;
  /** Ignore interrupt signals after switching. */
  pastSwitch: boolean;
  dataLock: DataLock | null;
}

function saveJournal(r: Run, patch: Partial<Journal>): void {
  Object.assign(r.journal, patch, { updatedAt: new Date().toISOString() });
  atomicWrite(join(r.env.installDir, JOURNAL_FILE), r.journal);
}

function releaseDataLock(r: Run): void {
  if (!r.dataLock) return;
  try { r.dataLock.release(); } catch (error) { log(`데이터 잠금을 해제하지 못했습니다: ${(error as Error).message}`); }
  r.dataLock = null;
}

async function cancelMaintenance(r: Run): Promise<void> {
  const id = r.journal.maintenanceId;
  if (!id) return;
  try { await ask(r.env.dataDir, 'maintenance-cancel', { id }); } catch { /* Server gone or lease expired */ }
  r.journal.maintenanceId = undefined;
}

function summary(r: Run, result: Result, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const j = r.journal;
  return { ok: result === 'healthy' || result === 'switched', result, phase: j.phase, from: j.from, to: j.to, ...(j.backup ? { backup: j.backup } : {}), message, ...extra };
}

/** Record the result, finalize the journal, prune releases if healthy or rolled back, and remove temporary files. */
async function settle(r: Run, result: Result, reason: string, opts: { failed?: boolean } = {}): Promise<Record<string, unknown>> {
  const j = r.journal;
  const phase: Phase = result === 'switched' ? 'switched' : result;
  saveJournal(r, { phase, settled: true, message: reason, maintenanceId: undefined });
  recordHistory(r.env.installDir, {
    id: j.id, at: new Date().toISOString(), from: { release: j.from.release, build: j.from.build }, to: { release: j.to.release, build: j.to.build },
    result, ...(reason ? { reason } : {}), ...(j.backup ? { backup: j.backup.path } : {}),
  }, opts.failed ? { release: j.to.release, build: j.to.build, at: new Date().toISOString(), reason } : undefined);
  let prune: Awaited<ReturnType<typeof pruneVersions>> | undefined;
  if (result === 'healthy') prune = await pruneVersions(r.env.installDir, new Set([j.to.folder, j.from.folder])).catch(error => ({ removed: [], kept: [], skipped: (error as Error).message }));
  else if (result === 'rolled-back') prune = await pruneVersions(r.env.installDir, new Set([j.from.folder])).catch(error => ({ removed: [], kept: [], skipped: (error as Error).message }));
  for (const name of ['downloads', 'staging']) rmSync(join(r.env.installDir, name), { recursive: true, force: true });
  return summary(r, result, reason, prune ? { versions: prune } : {});
}

async function systemdTarget(dataDir: string, status: Reply | null): Promise<boolean> {
  if (status && status.service !== 'systemd') return false;
  const support = await detectSystemdUser();
  if (!support.supported) return false;
  const unit = readUnitFile();
  if (!unit.dataDir) return false;
  try { return realpathSync(unit.dataDir) === dataDir; } catch { return unit.dataDir === dataDir; }
}

/** Stop the service, wait for the server to exit and the data lock to become available, then acquire it. */
async function stopAndLock(r: Run, viaService: boolean): Promise<void> {
  if (viaService) {
    const stop = await systemctl(['stop', SERVICE_UNIT_NAME], SYSTEMCTL_SLOW_TIMEOUT_MS);
    if (stop.code !== 0) log(`systemctl stop 명령이 ${stop.missing ? '없습니다' : `실패했습니다(${stop.stderr.trim().split('\n')[0]})`}. 서버가 종료될 때까지 계속 기다립니다.`);
  }
  const deadline = Date.now() + STOP_WAIT_MS;
  for (;;) {
    const state = await hostState(r.env.dataDir);
    if (state.kind === 'stopped') {
      try { r.dataLock = await acquireDataLock(r.env.dataDir); return; } catch (error) {
        if (!(error instanceof DataLockError) || (error.kind !== 'contention' && error.kind !== 'stale-owner')) throw error;
      }
    }
    if (Date.now() >= deadline) throw new Error('서버가 종료되고 데이터 잠금을 얻을 수 있게 되기를 기다렸지만 시간이 초과되었습니다.');
    await sleep(2_000);
  }
}

/** Roll back when the new release fails to start and finalize the result. */
async function rollback(r: Run, why: string): Promise<Record<string, unknown>> {
  const j = r.journal;
  const viaService = j.service === 'systemd' && await systemdTarget(r.env.dataDir, null);
  log(`이전 버전으로 되돌립니다: ${why}`);
  try {
    await stopAndLock(r, viaService);
  } catch (error) {
    saveJournal(r, { phase: 'stuck', message: `${why} · 되돌리기 준비 실패: ${(error as Error).message}` });
    return await stuck(r, `${why} · 서버를 멈추고 데이터 잠금을 얻지 못해 되돌리지 않았습니다: ${(error as Error).message}`);
  }
  let format: number;
  try { format = readStoreFormat(r.env.dataDir); } catch (error) {
    releaseDataLock(r);
    return await stuck(r, `${why} · 기록 형식을 읽지 못해(손상일 수 있습니다) 되돌리지 않았습니다: ${(error as Error).message}`);
  }
  if (format > j.from.storeVersion) {
    releaseDataLock(r);
    return await stuck(r, `${why} · 데이터 형식이 ${format}번 형식으로 바뀌어 이전 버전(형식 ${j.from.storeVersion})으로 돌아갈 수 없습니다`);
  }
  try {
    pointCurrent(r.env.installDir, j.from.folder);
  } catch (error) {
    releaseDataLock(r);
    return await stuck(r, `${why} · current 를 이전 버전으로 되돌리지 못했습니다: ${(error as Error).message}`);
  }
  releaseDataLock(r);
  if (!viaService) return await settle(r, 'rolled-back', `${why} · current 를 이전 버전(${j.from.folder})으로 되돌렸습니다. lair host serve 로 다시 시작하면 됩니다.`, { failed: true });
  await resetFailed();
  const start = await systemctl(['start', SERVICE_UNIT_NAME], SYSTEMCTL_SLOW_TIMEOUT_MS);
  if (start.code !== 0) return await stuck(r, `${why} · 이전 버전으로 되돌렸지만 서비스를 시작하지 못했습니다(${start.stderr.trim().split('\n')[0] || `코드 ${start.code}`})`, true);
  const health = await waitHealthy(r.env.dataDir, { build: j.from.build, release: j.from.release, notBootNonce: null, remoteOn: j.remoteStateBefore === 'on' });
  if (!health.ok) return await stuck(r, `${why} · 이전 버전으로 되돌렸지만 이전 버전도 시작을 확인하지 못했습니다: ${health.reason}`, true);
  return await settle(r, 'rolled-back', `${why} · 이전 버전(${j.from.folder})으로 되돌렸고 시작을 확인했습니다.`, { failed: true });
}

/** If rollback fails, leave the service stopped and settled false so the next command reports the unfinished update. */
async function stuck(r: Run, reason: string, left = false): Promise<Record<string, unknown>> {
  const j = r.journal;
  const how = j.backup
    ? `업데이트 전 백업: ${shq(j.backup.path)}. 복원하려면 서버를 끈 채 lair host restore --data-dir=${shq(r.env.dataDir)} --path=${shq(j.backup.path)} --apply-now 를 실행하고, 그 뒤 lair host update recover --data-dir=${shq(r.env.dataDir)} 로 마무리하세요.`
    : '업데이트 전 백업 기록이 없습니다. 데이터 폴더를 직접 확인해 주세요.';
  const text = `${reason}. 서비스는 ${left ? '그대로' : '멈춘 채'} 두었습니다. ${how}`;
  saveJournal(r, { phase: 'stuck', settled: false, message: text });
  recordHistory(r.env.installDir, {
    id: j.id, at: new Date().toISOString(), from: { release: j.from.release, build: j.from.build }, to: { release: j.to.release, build: j.to.build },
    result: 'stuck', reason: text, ...(j.backup ? { backup: j.backup.path } : {}),
  }, { release: j.to.release, build: j.to.build, at: new Date().toISOString(), reason: reason.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') });
  return summary(r, 'stuck', text);
}

async function abortRun(r: Run, reason: string): Promise<Record<string, unknown>> {
  await cancelMaintenance(r);
  releaseDataLock(r);
  rmSync(join(r.env.installDir, 'staging'), { recursive: true, force: true });
  return await settle(r, 'aborted', reason);
}

/** Submit the backup over the management socket and wait for completion. Its parent directory is a sibling of the data directory. */
async function backupRunning(r: Run, parent: string, check: () => void): Promise<BackupRecord> {
  const started = await ask(r.env.dataDir, 'backup', { path: parent });
  if (started.ok !== true || typeof started.jobId !== 'string') throw new Error(`백업을 시작하지 못했습니다: ${started.error ?? JSON.stringify(started)}`);
  const jobId = started.jobId;
  let lost = 0;
  for (;;) {
    check();
    const job = await ask(r.env.dataDir, 'job-status', { jobId });
    if (job.ok === false) {
      if (++lost >= 3) throw new Error(`백업 결과를 확인하지 못했습니다(관리 연결이 끊겼습니다): ${job.error ?? ''}`);
      await sleep(500);
      continue;
    }
    lost = 0;
    if (job.state === 'failed') throw new Error(`백업에 실패했습니다: ${String(job.error ?? '')}`);
    if (job.state === 'done') {
      const result = job.result as { path?: string; ok?: boolean; integrity?: string; matchesSource?: boolean } | undefined;
      if (!result?.path || result.ok !== true || result.matchesSource !== true) throw new Error(`백업 검증을 통과하지 못했습니다(무결성 ${String(result?.integrity)}).`);
      return { path: result.path, integrity: String(result.integrity), matchesSource: true };
    }
    await sleep(500);
  }
}

/** Offline, open and back up data with the current release under the data lock. Reject formats that would trigger migration. */
async function backupStopped(r: Run, parent: string): Promise<BackupRecord | null> {
  const format = readStoreFormat(r.env.dataDir);
  if (format === 0) return null;
  if (format !== STORE_VERSION) throw new Error(`기록 형식(${format})이 지금 버전의 형식(${STORE_VERSION})과 달라 백업하려고 열면 형식이 올라갑니다. 먼저 지금 버전으로 서버를 한 번 시작해 주세요.`);
  const store = new SessionStore(r.env.dataDir, { upgrade: false });
  try {
    const backup = await createRecordsBackup(store, parent);
    if (backup.integrity !== 'ok' || !backup.matchesSource) throw new Error(`백업 검증을 통과하지 못했습니다(무결성 ${backup.integrity}, 원본 일치 ${backup.matchesSource ? '예' : '아니오'}): ${backup.path}`);
    return { path: backup.path, integrity: backup.integrity, matchesSource: backup.matchesSource };
  } finally { store.close(); }
}

async function cmdApply(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const current = readBuildInfo();
  if (!current) throw new Error('설치 버전이 아닙니다(build.json 이 없습니다). 저장소에서 실행하는 버전은 업데이트하지 않습니다.');
  const install = describeInstall(current);
  if (!install) throw new Error('지금 실행 파일이 설치 폴더의 versions/ 안에 있지 않습니다. 설치 폴더의 lair(~/.local/bin/lair)로 다시 실행해 주세요.');
  const { installDir } = install;
  const fromFolder = install.currentTarget;
  if (!fromFolder) throw new Error(`${join(installDir, 'current')} 링크가 versions/<버전> 을 가리키지 않습니다. 직접 정리한 뒤 다시 실행해 주세요.`);
  const fromInfo = loadBuildInfo(join(installDir, 'versions', fromFolder));
  if (!fromInfo) throw new Error(`current 가 가리키는 버전(${fromFolder})의 build.json 을 읽지 못했습니다.`);
  const dataDir = (await resolveDataDirectory(requireDataDir(flags))).path;
  const force = flags.get('force') === true;
  const stopRunning = flags.get('stop-running') === true;
  const waitFlag = flags.get('wait-minutes');
  const waitMinutes = waitFlag === undefined ? DEFAULT_WAIT_MINUTES : Number(waitFlag);
  if (!Number.isFinite(waitMinutes) || waitMinutes <= 0 || waitMinutes > 24 * 60) throw new Error('--wait-minutes 는 1~1440 사이의 숫자여야 합니다.');
  const packagePath = absoluteFlag(flags, 'package');
  const feedUrl = feedFlag(flags) ?? current.updateFeed;
  if (packagePath && !(existsSync(packagePath) && statSync(packagePath).isFile())) throw new Error(`--package 파일을 찾을 수 없습니다: ${packagePath}`);

  const releaseInstallLock = takeInstallLock(installDir);
  let interrupted = false;
  let activeRun: Run | null = null;
  const onSignal = () => {
    if (activeRun?.pastSwitch) { log('전환이 끝난 뒤라 중단하지 않습니다. 끝날 때까지 기다려 주세요.'); return; }
    interrupted = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let lease: Lease | null = null;
  const check = () => {
    if (interrupted) throw new Abort('사용자가 중단했습니다(SIGINT·SIGTERM).');
    const reason = lease?.lost();
    if (reason) throw new Error(reason);
  };
  const annotate = (value: Record<string, unknown>): Record<string, unknown> => packagePath ? { ...value, publisherVerified: false, publisherNote: PUBLISHER_NOTE } : value;
  let outcome: Record<string, unknown>;
  try {
    const open = readJournal(installDir);
    if (open && !open.settled) {
      throw new Error(`끝나지 않은 업데이트가 있습니다(${open.phase}, 대상 release ${open.to.release}). lair host update recover --data-dir=${shq(open.dataDir)} 로 먼저 마무리하세요.`);
    }
    const history = readHistory(installDir);

    // Download
    let archive: string;
    let asset: UpdateAsset | undefined;
    let feed: UpdateInfo | undefined;
    if (packagePath) {
      archive = packagePath;
      log(`패키지 파일을 사용합니다: ${packagePath}`);
      log(PUBLISHER_NOTE);
    } else {
      if (!feedUrl) throw new Error('업데이트 정보 주소가 없습니다(build.json 의 updateFeed 도 --feed 도 --package 도 없습니다).');
      const key = serverAssetKey(process.platform, process.arch);
      if (!key) throw new Error(`이 컴퓨터(${process.platform}-${process.arch})용 서버 패키지는 없습니다.`);
      feed = parseSignedFeed(await fetchFeed(feedUrl));
      asset = pickServerUpdate(feed, key, { release: current.release }) ?? undefined;
      if (!asset) { outcome = { ok: true, result: 'none', message: '더 새로운 버전이 없습니다.', current: { release: current.release, build: current.build }, latest: { release: feed.release } }; console.log(JSON.stringify(outcome, null, 2)); return; }
      const failed = isFailedRelease(history, feed.release, asset.build);
      if (failed && !force) throw new Error(`release ${feed.release} 버전은 전에 실패해서(${failed.reason}) 건너뜁니다. 그래도 진행하려면 --force 를 지정하세요.`);
      check();
      const downloads = join(installDir, 'downloads');
      mkdirSync(downloads, { recursive: true, mode: 0o700 });
      let shown = -10;
      const zip = await downloadAsset({
        asset, directory: downloads, jobId: `server-${feed.release}`, signal: new AbortController().signal,
        onProgress: (received, total) => { const pct = total ? Math.floor(received * 100 / total) : 0; if (pct >= shown + 10) { shown = pct; log(`받는 중 ${pct}%`); } },
        onVerifying: () => log('받은 파일의 SHA-256 을 확인하는 중'),
      });
      archive = join(downloads, `lair-server-${feed.release}.tar.gz`);
      renameSync(zip, archive);
      if (await sha256File(archive) !== asset.sha256) throw new Error('받은 패키지의 SHA-256 이 업데이트 정보와 다릅니다.');
    }
    check();

    // Extract and verify
    const staged = await extractAndVerify(archive, installDir, { ...(asset ? { asset } : {}), ...(feed ? { feed } : {}) });
    const to = sideOf(staged.folder, staged.info);
    if (to.storeVersion < current.storeVersion) throw new Error(`새 버전의 저장 형식(${to.storeVersion})이 지금 버전(${current.storeVersion})보다 낮아 업데이트하지 않습니다.`);
    if (!force && to.release <= current.release) throw new Error(`새 버전 release ${to.release} 번호가 지금(${current.release})보다 크지 않습니다. 같은 버전을 다시 설치하려면 --force 를 지정하세요.`);
    if (!force) {
      const failed = isFailedRelease(history, to.release, to.build);
      if (failed) throw new Error(`release ${to.release} 버전은 전에 실패해서(${failed.reason}) 건너뜁니다. 그래도 진행하려면 --force 를 지정하세요.`);
    }
    if (to.folder === fromFolder) throw new Error(`패키지(${to.folder})가 지금 current 와 같은 버전입니다.`);

    // Check server status
    const state = await hostState(dataDir);
    if (state.kind === 'unknown') throw new Error(`이 데이터 폴더의 서버 상태를 확인하지 못해 업데이트하지 않습니다: ${state.error}`);
    const status = state.kind === 'running' ? state.status : null;
    const viaService = Boolean(status) && await systemdTarget(dataDir, status);
    const journal: Journal = {
      id: randomUUID(), startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dataDir,
      from: sideOf(fromFolder, fromInfo), to, phase: 'prepared', settled: false,
      wasRunning: Boolean(status), service: viaService ? 'systemd' : null,
      remoteStateBefore: status ? String(status.remoteState ?? '') || null : null, bootNonceBefore: status ? String(status.bootNonce ?? '') || null : null,
    };
    const r: Run = { env: { installDir, dataDir, current, fromFolder, flags }, journal, pastSwitch: false, dataLock: null };
    activeRun = r;
    saveJournal(r, {});
    try {
      // Drain requests
      if (status) {
        const started = await ask(dataDir, 'maintenance-start', { reason: `서버 갱신 release ${to.release}`, ...(stopRunning ? { stopRunning: true } : {}) });
        if (started.ok !== true || typeof started.id !== 'string') throw new Error(`새 요청 접수를 멈추지 못했습니다: ${started.error ?? JSON.stringify(started)}`);
        saveJournal(r, { phase: 'draining', maintenanceId: started.id });
        const deadline = Date.now() + waitMinutes * 60_000;
        let shown = '';
        for (;;) {
          check();
          const poll = await ask(dataDir, 'maintenance-status', { id: started.id });
          if (poll.ok !== true) throw new Error(`접수 중지 상태를 읽지 못했습니다: ${poll.error ?? JSON.stringify(poll)}`);
          if (poll.state === 'idle') { lease = startLeaseHeartbeat(dataDir, started.id); break; }
          const text = JSON.stringify(poll.counts);
          if (text !== shown) { shown = text; log(`진행 중인 작업을 기다리는 중 ${text}`); }
          if (Date.now() >= deadline) throw new Error(`진행 중인 작업이 ${waitMinutes}분 안에 끝나지 않았습니다. 접수를 다시 열었습니다(--stop-running 옵션으로 작업을 중단하고 진행할 수도 있습니다).`);
          await sleep(DRAIN_POLL_MS);
        }
      } else {
        saveJournal(r, { phase: 'draining' });
        // With the server offline, hold the data lock until the switch completes.
        try { r.dataLock = await acquireDataLock(dataDir); } catch (error) {
          throw new Error(`서버가 꺼져 있다고 판단했지만 데이터 잠금을 얻지 못했습니다: ${(error as Error).message}`);
        }
      }
      check();

      // Back up before updating
      const parent = upgradeBackupFolder(dataDir);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const parentReal = realpathSync(parent);
      const backup = status ? await backupRunning(r, parentReal, check) : await backupStopped(r, parentReal);
      saveJournal(r, { phase: 'backed-up', ...(backup ? { backup } : {}) });
      check();

      // Switch releases
      const target = join(installDir, 'versions', staged.folder);
      if (existsSync(target)) {
        const existing = await verifyPackageManifest(target);
        if (!existing.ok) throw new Error(`이미 있는 ${target} 폴더가 파일 목록과 다릅니다. 직접 삭제하거나 옮긴 뒤 다시 실행해 주세요.`);
        const existingLayout = await verifyRequiredLayout(target, staged.info.platform);
        if (!existingLayout.ok) throw new Error(`이미 있는 ${target} 폴더에 필수 파일이 빠졌습니다. 직접 삭제하거나 옮긴 뒤 다시 실행해 주세요:\n  ${existingLayout.errors.join('\n  ')}`);
        rmSync(staged.dir, { recursive: true, force: true });
      } else {
        mkdirSync(join(installDir, 'versions'), { recursive: true, mode: 0o755 });
        renameSync(staged.root, target);
        rmSync(staged.dir, { recursive: true, force: true });
      }
      // Just before replacing current, recheck that the same maintenance ID is active and idle. This leaves 60 seconds on the lease.
      if (status) {
        lease?.stop();
        const held = lease?.lost();
        if (held) throw new Error(held);
        const last = await ask(dataDir, 'maintenance-status', { id: r.journal.maintenanceId });
        if (last.ok !== true) throw new Error(`전환 직전 유지보수 확인에 실패했습니다: ${last.error ?? JSON.stringify(last)}`);
        if (last.state !== 'idle') throw new Error(`전환 직전에 새 작업이 시작되어 전환하지 않았습니다(${JSON.stringify(last.counts)}).`);
      }
      check();
      r.pastSwitch = true;
      pointCurrent(installDir, staged.folder);
      saveJournal(r, { phase: 'switched' });
      log(`current 를 ${staged.folder} 버전으로 바꿨습니다.`);
    } catch (error) {
      lease?.stop();
      if (r.pastSwitch) {
        // The switch threw just before or after replacement. Roll back if current points to the new release, otherwise abort.
        if (readCurrentTarget(installDir) === to.folder) { outcome = annotate(await rollback(r, (error as Error).message)); console.log(JSON.stringify(outcome, null, 2)); if (outcome.ok !== true) process.exitCode = 1; return; }
        r.pastSwitch = false;
      }
      outcome = annotate(await abortRun(r, (error as Error).message));
      console.log(JSON.stringify(outcome, null, 2));
      process.exitCode = 1;
      return;
    }

    // Restart
    if (!status) {
      releaseDataLock(r);
      saveJournal(r, { settled: true });
      outcome = await settle(r, 'switched', '전환만 했습니다. 서버가 꺼져 있었습니다. lair host serve 로 시작하면 새 버전이 실행됩니다(시작 확인은 하지 못했습니다).');
    } else if (viaService) {
      saveJournal(r, { phase: 'restarting' });
      await resetFailed();
      const restart = await systemctl(['restart', SERVICE_UNIT_NAME], SYSTEMCTL_SLOW_TIMEOUT_MS);
      if (restart.code !== 0) {
        outcome = await rollback(r, `systemctl restart 명령이 실패했습니다(${restart.stderr.trim().split('\n')[0] || `코드 ${restart.code}`})`);
      } else {
        const health = await waitHealthy(dataDir, { build: to.build, release: to.release, notBootNonce: journal.bootNonceBefore, remoteOn: journal.remoteStateBefore === 'on' });
        outcome = health.ok
          ? await settle(r, 'healthy', `새 버전(${to.folder})으로 다시 시작되었고 상태 확인을 통과했습니다.`)
          : await rollback(r, health.reason);
      }
    } else {
      saveJournal(r, { phase: 'restarting' });
      const down = await ask(dataDir, 'update-restart');
      if (down.ok !== true) {
        outcome = await rollback(r, `서버를 종료하지 못했습니다: ${down.error ?? JSON.stringify(down)}`);
      } else {
        const deadline = Date.now() + STOP_WAIT_MS;
        let stopped = false;
        while (Date.now() < deadline) { if ((await hostState(dataDir)).kind === 'stopped') { stopped = true; break; } await sleep(1_000); }
        saveJournal(r, { phase: 'switched', settled: true });
        outcome = stopped
          ? await settle(r, 'switched', '전환했습니다. lair host serve 로 다시 시작하면 새 버전이 실행됩니다(시작 확인은 하지 못했습니다).')
          : await settle(r, 'switched', '전환했습니다. 서버가 아직 종료되지 않았습니다. 종료된 뒤 lair host serve 로 다시 시작하면 새 버전이 실행됩니다(시작 확인은 하지 못했습니다).');
      }
    }
  } catch (error) {
    // Preparation failed during download, verification or similar work. The journal is absent or has yet to reach prepared.
    for (const name of ['staging']) rmSync(join(installDir, name), { recursive: true, force: true });
    if (activeRun) { releaseDataLock(activeRun); }
    outcome = { ok: false, result: 'aborted', message: (error as Error).message };
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (activeRun) releaseDataLock(activeRun);
    releaseInstallLock();
  }
  console.log(JSON.stringify(annotate(outcome!), null, 2));
  if (outcome!.ok !== true) process.exitCode = 1;
}

// ---------- recover ----------

const SETTLED_RESULTS: ReadonlySet<string> = new Set<Result>(['healthy', 'switched', 'rolled-back', 'aborted']);

/** Backfill a settled journal row unless history matches its ID or a legacy result matches the release at or after that time. Return true if added. */
function supplementHistory(installDir: string, journal: Journal): boolean {
  if (!SETTLED_RESULTS.has(journal.phase)) return false;
  const history = readHistory(installDir);
  const has = history.entries.some(item => item.id === journal.id
    || (item.id === undefined && item.to.release === journal.to.release && item.to.build === journal.to.build && item.at >= journal.startedAt));
  if (has) return false;
  const result = journal.phase as Result;
  const at = new Date().toISOString();
  recordHistory(installDir, {
    id: journal.id, at, from: { release: journal.from.release, build: journal.from.build }, to: { release: journal.to.release, build: journal.to.build },
    result, ...(journal.message ? { reason: journal.message } : {}), ...(journal.backup ? { backup: journal.backup.path } : {}),
  }, result === 'rolled-back' ? { release: journal.to.release, build: journal.to.build, at, reason: journal.message ?? '' } : undefined);
  return true;
}

async function cmdRecover(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const current = readBuildInfo();
  const install = current ? describeInstall(current) : null;
  if (!current || !install) throw new Error('설치 폴더의 버전에서만 recover 를 실행할 수 있습니다.');
  const { installDir } = install;
  const dataDir = (await resolveDataDirectory(requireDataDir(flags))).path;
  const releaseInstallLock = takeInstallLock(installDir);
  let r: Run | null = null;
  let outcome: Record<string, unknown>;
  try {
    const journal = readJournal(installDir);
    if (!journal || journal.settled) {
      // An interruption between settling the journal and saving history leaves a missing row. Restore it with the same ID.
      const supplemented = journal && journal.settled ? supplementHistory(installDir, journal) : false;
      console.log(JSON.stringify({ ok: true, result: 'nothing', message: supplemented ? '끝나지 않은 업데이트는 없습니다. 업데이트 기록에 빠져 있던 마지막 결과를 보충했습니다.' : '끝나지 않은 업데이트가 없습니다.', ...(supplemented ? { historySupplemented: true } : {}) }, null, 2));
      return;
    }
    if (journal.dataDir !== dataDir) throw new Error(`끝나지 않은 업데이트의 데이터 폴더(${journal.dataDir})가 --data-dir 값과 다릅니다.`);
    r = { env: { installDir, dataDir, current, fromFolder: journal.from.folder, flags }, journal, pastSwitch: false, dataLock: null };
    const target = readCurrentTarget(installDir);
    const switched = target === journal.to.folder;
    log(`끝나지 않은 업데이트를 이어서 처리합니다(단계 ${journal.phase}, current ${target ?? '?'}).`);
    if (journal.phase === 'stuck') {
      // After failed rollback, point current back to the old release if a read-only check confirms a manual restore returned data to its format.
      let format: number | null = null;
      let readError = '';
      try { format = readStoreFormat(dataDir); } catch (error) { readError = (error as Error).message; }
      if (format !== null && format > 0 && format <= journal.from.storeVersion) {
        r.pastSwitch = true;
        outcome = await rollback(r, `복원으로 기록 형식이 ${format}번 형식으로 돌아와 이전 버전(형식 ${journal.from.storeVersion})으로 열 수 있게 되었습니다`);
      } else {
        outcome = summary(r, 'stuck', `${journal.message ?? '되돌리지 못한 채 멈춰 있습니다.'} · 지금 데이터 형식: ${format === null ? `읽지 못함(${readError})` : format}. 이전 버전은 형식 ${journal.from.storeVersion} 이하여야 열 수 있습니다. 위 안내대로 백업을 복원한 뒤 다시 recover 를 실행해 주세요.`);
      }
    } else if (journal.phase === 'prepared' || ((journal.phase === 'draining' || journal.phase === 'backed-up') && !switched)) {
      outcome = await abortRun(r, `업데이트가 ${journal.phase} 단계에서 끊겨 접수를 다시 열고 current 는 그대로 두었습니다.`);
    } else {
      // Switch completed (switched, restarting, stuck, or current already points to the new release)
      r.pastSwitch = true;
      const state = await hostState(dataDir);
      if (state.kind === 'unknown') throw new Error(`서버 상태를 확인하지 못해 판단을 미룹니다: ${state.error}`);
      const remoteOn = journal.remoteStateBefore === 'on';
      if (state.kind === 'running') {
        const s = state.status;
        if (s.build === journal.to.build && s.release === journal.to.release) {
          const health = await waitHealthy(dataDir, { build: journal.to.build, release: journal.to.release, notBootNonce: null, remoteOn }, 30_000);
          outcome = health.ok ? await settle(r, 'healthy', `새 버전(${journal.to.folder})이 실행 중이고 상태 확인을 통과했습니다.`) : await rollback(r, health.reason);
        } else {
          // The old process is still running and the new release never started. Resume requests and revert current.
          await cancelMaintenance(r);
          if (switched) pointCurrent(installDir, journal.from.folder);
          outcome = await settle(r, 'rolled-back', '새 버전으로 다시 시작되지 않았습니다. 접수를 다시 열고 current 를 이전 버전으로 되돌렸습니다.', { failed: true });
        }
      } else if (journal.service === 'systemd' && await systemdTarget(dataDir, null)) {
        outcome = await rollback(r, '서버가 실행 중이 아니어서 새 버전의 시작을 확인하지 못했습니다');
      } else {
        saveJournal(r, { phase: 'switched' });
        outcome = await settle(r, 'switched', '서버가 꺼져 있어 시작 확인은 하지 못합니다. lair host serve 로 시작하면 새 버전이 실행됩니다.');
      }
    }
    console.log(JSON.stringify(outcome, null, 2));
    if (outcome.ok !== true) process.exitCode = 1;
  } finally {
    if (r) releaseDataLock(r);
    releaseInstallLock();
  }
}

export async function cmdUpdate(flags: Map<string, string | true>, subcommand: string | undefined): Promise<void> {
  if (subcommand === 'check') { await cmdCheck(flags); return; }
  if (subcommand === 'apply') { await cmdApply(flags); return; }
  if (subcommand === 'recover') { await cmdRecover(flags); return; }
  throw new Error('사용법: lair host update check [--feed=<주소>] | apply --data-dir=<절대> [--feed=<주소>] [--package=<절대 tar.gz>] [--stop-running] [--wait-minutes=30] [--force] | recover --data-dir=<절대>');
}
