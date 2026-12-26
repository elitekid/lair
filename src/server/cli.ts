#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  acquireDataLock,
  DataLockError,
  editLockRecordOffline,
  helperBlockMessage,
  probeTerminalHelper,
  readLockMetadata,
  resolveDataDirectory,
  type DataLock,
} from '../host/data-lock.js';
import {
  queryManagementSocket,
  removeStaleManageSocket,
  startManagementServer,
  type ManagementHooks,
  type EngineReadiness,
  type ManagementServer,
  type ServerHostConfig,
} from './data-life.js';
import { applyRestorePlan, inspectRecordsBackup, prepareLiveRestore, readLastRestore, RestorePrepareError, writeLastRestore, writeRestorePlan, removeRestorePlan, type RestoreApplyResult } from '../backend/restore.js';
import { createRecordsBackup, upgradeBackupFolder } from '../backend/backup.js';
import { SessionStore, STORE_VERSION } from '../backend/store.js';
import { storeNative, sqliteError } from '../backend/store-native.js';
import { validateWorkspace } from '../backend/workspace.js';
import { HostClosedError, startHostController, WorkerExitError, type BackupClosedOutcome, type HostController } from './host-controller.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import { applyBuildEnv, describeInstall, readBuildInfo } from './buildinfo.js';
import { teeStderrToHostLog } from './host-log.js';
import { dropInheritedAgentEnv } from '../host/inherited-env.js';
import { cmdInstall } from './install.js';
import { cmdService, describeSetupSteps, readServiceStatus } from './service-unit.js';
import { cmdUpdate, describeUpdateState } from './update.js';
import { probe, type ReachItem } from '../remote/reach-probe.js';
import { listenFailed, reachableWebOrigins } from '../remote/reachable.js';
import { reachDiagnosis, routeGuide } from '../remote/route-guide.js';
import { DIAGNOSIS_LABEL, DIAGNOSIS_RESULT_LABEL, fillDiagnosis } from '../remote/diagnosis.js';
import { loadRemoteSettings, peekRemoteSettings, saveRemoteSettings, withSettingsTransform } from './settings.js';
import { channelOrigin, DEFAULT_CLOUDFLARE_PORT, DEFAULT_TAILSCALE_PORT, effectiveWebOrigins, resolveWebBindings, tunnelOfAddress, webBrowserName, webOpenUrl, webOriginFingerprint, webOriginIdOf, type CloudflareVia, type DeviceView, type RemoteSettings, type RemoteStatus } from '../remote/shared.js';

// Keep account directory and launcher variables inherited from another agent session's shell out of workers and terminals.
{
  const droppedEnv = dropInheritedAgentEnv();
  // Log only variable names to stderr, omitting values and reserving stdout for JSON results.
  if (droppedEnv.length > 0) console.error(`[lair-host] 물려받은 에이전트 세션 변수를 지움: ${droppedEnv.join(', ')}`);
}

export const SERVER_CONFIG = 'serverconfig.json';
const HOST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

interface ServerConfigFile {
  version: 1;
  hostId: string;
  hostName: string;
  workspace: string;
  createdAt: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      else flags.set(arg.slice(2), true);
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags };
}

function requireFlag(flags: Map<string, string | true>, name: string): string {
  const value = flags.get(name);
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`--${name}=값 형식으로 지정하세요.`);
  }
  return value.trim();
}

function refuseRoot(): void {
  if (process.getuid?.() === 0) {
    throw new Error('root로 Lair server host를 실행하지 않습니다.');
  }
}

function readServerConfig(directory: string): ServerConfigFile {
  const path = join(directory, SERVER_CONFIG);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new Error('serverconfig.json이 없습니다. 먼저 host init을 실행하세요.');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('serverconfig.json이 일반 파일이 아닙니다.');
  if ((stat.mode & 0o777) !== 0o600) throw new Error('serverconfig.json 권한이 0600이 아닙니다.');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ServerConfigFile>;
  if (parsed.version !== 1 || typeof parsed.hostName !== 'string' || typeof parsed.workspace !== 'string'
    || typeof parsed.createdAt !== 'string' || typeof parsed.hostId !== 'string' || !HOST_ID.test(parsed.hostId)) {
    throw new Error('serverconfig.json 형식이 올바르지 않습니다.');
  }
  return parsed as ServerConfigFile;
}

/** Match desktop first-run validation before saving. Require an absolute path and reject drive roots, the home directory and its ancestors. */
function resolveWorkspace(input: string): string {
  if (!input.trim()) throw new Error('--workspace=실제 루트 경로를 지정하세요.');
  const path = validateWorkspace(input.trim(), '작업 루트');
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('작업 루트가 실제 디렉터리가 아닙니다.');
  return path;
}

/** Delete the new directory only if its real path and dev/ino still match. If identity is uncertain, keep it and report the remaining path. */
function cleanupCreatedDirectory(dataDir: string, created: { path: string; dev: number; ino: number } | null): void {
  const leave = (reason: string) => console.error(`[lair-host] init 실패 뒤 정리를 건너뛰었습니다(${reason}). 남은 경로를 직접 확인해 주세요: ${created?.path ?? dataDir}`);
  if (!created) { leave('만든 폴더를 식별하지 못함'); return; }
  try {
    const now = realpathSync(dataDir);
    const stat = lstatSync(created.path);
    if (now !== created.path || stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== created.dev || stat.ino !== created.ino) {
      leave('폴더가 만든 뒤 바뀜');
      return;
    }
    rmSync(created.path, { recursive: true, force: true });
  } catch (error) {
    leave(`확인 또는 삭제에 실패: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Validate host addresses as desktop remote settings do. channelOrigin requires exact HTTPS origins and rejects paths, queries, IPs and HTTP.
 * Also require resolveWebBindings to succeed in packaged mode. Separate multiple addresses with commas or whitespace.
 */
function parseAddressFlag(flags: Map<string, string | true>): string[] {
  const raw = flags.get('address');
  if (raw === undefined) return [];
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('--address=https://주소 를 지정하세요.');
  const out: string[] = [];
  for (const item of raw.split(/[\s,]+/).filter(Boolean)) {
    const origin = channelOrigin(item);
    if (!origin) throw new Error(`접속 경로는 https://이름 또는 https://이름:포트 형식이어야 합니다. 경로·쿼리·IP·http 는 사용할 수 없습니다: ${item}`);
    if (!out.includes(origin)) out.push(origin);
  }
  if (out.length > 8) throw new Error('접속 경로는 8개까지만 저장할 수 있습니다.');
  const resolved = resolveWebBindings(undefined, out, DEFAULT_TAILSCALE_PORT, DEFAULT_CLOUDFLARE_PORT, true);
  if (!resolved.ok) throw new Error(resolved.problem);
  return out;
}

const VIA_HELP = '--via=cloudflare 는 실제 Cloudflare 가 앞에서 CF-Connecting-IP 를 붙여 주는 연결 방식이고, --via=proxy 는 직접 둔 HTTPS 프록시라 IP 헤더를 신뢰하지 않고 암호 실패 횟수를 모두 합쳐 셉니다. 프록시·터널 예시는 lair host guide [tailscale|cloudflare|proxy] 로 확인하세요.';

/**
 * Require a channel type for any non-Tailscale address because trust in IP headers depends on whether Cloudflare or a custom proxy handles traffic.
 * Tailscale-only configurations can omit it.
 */
function parseViaFlag(flags: Map<string, string | true>, addresses: string[]): CloudflareVia | undefined {
  return checkVia(flags.get('via'), addresses);
}

function checkVia(raw: string | true | undefined, addresses: string[]): CloudflareVia | undefined {
  const external = addresses.some(address => tunnelOfAddress(address) === 'cloudflare');
  if (raw === undefined) {
    if (external) throw new Error(`테일스케일이 아닌 주소에는 --via=cloudflare 또는 --via=proxy 를 꼭 지정해야 합니다. ${VIA_HELP}`);
    return undefined;
  }
  if (raw !== 'cloudflare' && raw !== 'proxy') throw new Error(`--via 는 cloudflare 또는 proxy 여야 합니다. ${VIA_HELP}`);
  if (!external) throw new Error('--via 는 테일스케일이 아닌 주소에만 사용합니다.');
  return raw;
}

type AddressOp = 'add' | 'remove' | 'via';

interface AddressPlan {
  addresses: string[];
  cloudflare: RemoteSettings['cloudflare'];
  /** Origins removed from the address list. */
  removedAddresses: string[];
  /** Origins removed from explicit web bindings (web.bindings). */
  removedBindings: string[];
  /** Whether anything needs saving. Otherwise leave settings untouched. */
  changed: boolean;
  /** Origins for the pre-save transform to remove from explicit web bindings. */
  dropBindings: string[];
  /** Origins newly enabled when removing the last explicit binding restores the address list fallback. */
  newlyOpened: Array<{ origin: string; reason: string }>;
  notice?: string;
}

/** Effective saved channel type. Default to cloudflare for compatibility with older settings. */
function effectiveVia(settings: RemoteSettings): CloudflareVia { return settings.cloudflare.via ?? 'cloudflare'; }

/** Whether the address list or explicit web bindings contain a Cloudflare channel origin (non-Tailscale). */
function hasCloudflareTunnelOrigin(settings: RemoteSettings): boolean {
  return settings.addresses.some(item => tunnelOfAddress(item) === 'cloudflare')
    || (settings.web?.bindings ?? []).some(item => item.tunnel === 'cloudflare');
}

/**
 * Preview address additions, removals and channel changes against current settings without saving. Shared by init and host address.
 * Keep via even with an empty address list because it is independent. init creates fresh settings and skips comparison with the saved channel.
 */
function planAddresses(current: RemoteSettings, op: AddressOp, given: string[], via: CloudflareVia | undefined, init = false): AddressPlan {
  const cloudflare = { ...current.cloudflare };
  const empty = { removedAddresses: [] as string[], removedBindings: [] as string[], dropBindings: [] as string[], newlyOpened: [] as Array<{ origin: string; reason: string }> };
  if (op === 'via') {
    if (!via) throw new Error('사용법: host address via <cloudflare|proxy>');
    if (hasCloudflareTunnelOrigin(current)) {
      throw new Error('주소 목록이나 웹 출처 설정에 클라우드플레어 연결 출처가 남아 있어 연결 방식을 바꿀 수 없습니다. 먼저 host address remove 로 그 출처를 지워 주세요.');
    }
    const notice = `연결 방식을 ${via} 로 바꾸면 접속자 주소 헤더(CF-Connecting-IP)를 신뢰하는지가 달라집니다. 바꾸기 전에 기존 전달 경로(터널이나 프록시)를 직접 닫았는지 확인해 주세요. 주소 목록이 비었다고 그 연결이 닫힌 것은 아닙니다. ${VIA_HELP}`;
    if (effectiveVia(current) === via) return { addresses: current.addresses, cloudflare, ...empty, changed: false, notice: `이미 ${via} 연결 방식입니다.` };
    cloudflare.via = via;
    return { addresses: current.addresses, cloudflare, ...empty, changed: true, notice };
  }
  let addresses: string[];
  let removedAddresses: string[] = [];
  let removedBindings: string[] = [];
  if (op === 'add') {
    addresses = [...current.addresses];
    for (const item of given) if (!addresses.includes(item)) addresses.push(item);
    if (addresses.length > 8) throw new Error('접속 경로는 8개까지만 저장할 수 있습니다.');
    if (via) {
      // Reject a mismatch with the effective saved channel type. Change it first with host address via.
      if (!init && effectiveVia(current) !== via) {
        throw new Error(`저장된 연결 방식은 ${effectiveVia(current)} 입니다. 다른 방식(${via})으로 주소를 더할 수 없습니다. 연결 방식을 바꾸려면 기존 전달 경로를 닫은 뒤 host address via ${via} 를 먼저 실행하세요. ${VIA_HELP}`);
      }
      cloudflare.via = via;
      cloudflare.enabled = true;
    }
  } else {
    // Remove the origin from both the address list and explicit web bindings.
    addresses = current.addresses.filter(item => !given.includes(item));
    removedAddresses = current.addresses.filter(item => given.includes(item));
    removedBindings = (current.web?.bindings ?? []).map(item => item.channelOrigin).filter(item => given.includes(item));
  }
  const bindings = op === 'remove' ? (current.web?.bindings ?? []).filter(item => !given.includes(item.channelOrigin)) : current.web?.bindings;
  const resolved = resolveWebBindings(bindings, addresses, current.tailscale.port, current.cloudflare.port, true);
  if (!resolved.ok) throw new Error(resolved.problem);
  const changed = op === 'add'
    ? addresses.length !== current.addresses.length || JSON.stringify(cloudflare) !== JSON.stringify(current.cloudflare)
    : removedAddresses.length > 0 || removedBindings.length > 0;
  const newlyOpened: Array<{ origin: string; reason: string }> = [];
  if (op === 'remove') {
    const before = new Set(effectiveWebOrigins(current, true));
    const reason = removedBindings.length && !bindings?.length
      ? '마지막 명시적 웹 출처를 지워 주소 목록의 출처가 웹 접속에 사용됩니다(가려져 있던 주소가 새 번호를 받고 열립니다)' : '삭제로 유효 출처 계산이 바뀝니다';
    for (const origin of new Set(resolved.bindings.map(item => item.channelOrigin))) if (!before.has(origin)) newlyOpened.push({ origin, reason });
  }
  return { addresses, cloudflare, removedAddresses, removedBindings, changed, dropBindings: removedBindings, newlyOpened };
}

/** Reply without saving when removal would enable new origins and --yes is absent. */
function newlyOpenedStop(plan: AddressPlan): object {
  return {
    ok: false, saved: false, applied: false, needsConfirm: true, newlyOpened: plan.newlyOpened,
    error: `이 삭제로 새로 열리는 웹 출처가 있어서 멈췄습니다(저장하지 않았습니다): ${plan.newlyOpened.map(item => item.origin).join(', ')}. 열려도 괜찮으면 --yes 를 붙여 다시 실행하세요.`,
  };
}

/** Strip removed origins from explicit bindings immediately before saving so both lists change in one write. */
function dropBindingsTransform(origins: string[]): (settings: RemoteSettings) => void {
  return settings => {
    if (!origins.length || !settings.web?.bindings) return;
    const kept = settings.web.bindings.filter(item => !origins.includes(item.channelOrigin));
    if (kept.length) settings.web = { ...settings.web, bindings: kept };
    else { const { bindings: _dropped, ...rest } = settings.web; settings.web = rest; }
  };
}

interface ConfiguredAddresses { addresses: string[]; via: CloudflareVia | null; webUrls: string[] }

/**
 * Read saved addresses and web origins without starting the host or modifying files.
 * Return empty values for a missing file. Throw on read or parse failure to distinguish unreadable settings.
 */
function readConfiguredAddresses(directory: string): ConfiguredAddresses {
  const path = join(directory, 'remote', 'settings.json');
  if (!existsSync(path)) return { addresses: [], via: null, webUrls: [] };
  let raw: { addresses?: unknown; web?: { bindings?: unknown }; cloudflare?: { via?: unknown } };
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as typeof raw;
  } catch (error) {
    throw new Error(`저장한 접속 경로를 읽지 못했습니다(remote/settings.json): ${(error as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('저장한 접속 경로를 읽지 못했습니다(remote/settings.json 이 객체가 아닙니다).');
  const addresses = Array.isArray(raw.addresses) ? raw.addresses.filter((item): item is string => typeof item === 'string') : [];
  const resolved = resolveWebBindings(raw.web?.bindings, addresses, DEFAULT_TAILSCALE_PORT, DEFAULT_CLOUDFLARE_PORT, true);
  const origins = resolved.ok ? [...new Set(resolved.bindings.map(item => item.channelOrigin))] : [];
  const external = addresses.some(address => tunnelOfAddress(address) === 'cloudflare') || (resolved.ok && resolved.bindings.some(item => item.tunnel === 'cloudflare'));
  const stored = raw.cloudflare?.via === 'proxy' || raw.cloudflare?.via === 'cloudflare' ? raw.cloudflare.via : null;
  return { addresses, via: stored ?? (external ? 'cloudflare' : null), webUrls: origins.map(webOpenUrl) };
}

interface CleanupPending { deviceId: string; name: string; reason: string }

/**
 * While offline, inspect settings and registry files for invalidated web credentials without writing. Cleanup runs at next startup.
 * Include the reason in unknown if reading fails.
 */
function offlineCleanupView(directory: string): { pending: CleanupPending[]; unknown?: string; when: 'next-start' } {
  try {
    const config = readServerConfig(directory);
    const settings = peekRemoteSettings(directory, config.hostId, config.hostName);
    const path = join(directory, 'remote', 'registry.json');
    if (!existsSync(path)) return { pending: [], when: 'next-start' };
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { devices?: Array<{ id?: unknown; name?: unknown; revokedAt?: unknown; webCredential?: unknown; webOrigin?: unknown; webOriginId?: unknown }> };
    const pending: CleanupPending[] = [];
    for (const device of parsed.devices ?? []) {
      if (device.revokedAt || !device.webCredential || typeof device.id !== 'string') continue;
      const origin = typeof device.webOrigin === 'string' ? device.webOrigin : '';
      const id = origin ? webOriginIdOf(settings, origin, true) : null;
      const reason = !origin || typeof device.webOriginId !== 'number' ? '출처·번호 기록이 없음'
        : id === null ? '출처가 지금 유효하지 않음' : id !== device.webOriginId ? '출처 번호가 달라짐' : null;
      if (reason) pending.push({ deviceId: device.id, name: typeof device.name === 'string' ? device.name : '', reason });
    }
    return { pending, when: 'next-start' };
  } catch (error) {
    return { pending: [], unknown: `남은 정리 항목을 확인하지 못했습니다: ${(error as Error).message}`, when: 'next-start' };
  }
}

async function cmdInit(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  const workspace = resolveWorkspace(requireFlag(flags, 'workspace'));
  const name = requireFlag(flags, 'name');
  if (!name.trim()) throw new Error('--name=이름을 지정하세요.');
  // Reject invalid addresses before creating the directory.
  const addresses = parseAddressFlag(flags);
  const via = parseViaFlag(flags, addresses);
  try {
    mkdirSync(dataDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('데이터 폴더가 이미 있습니다. 기존 폴더를 덮어쓰지 않습니다.');
    throw error;
  }
  // Capture the new directory's real path and identity. Recursive cleanup on failure requires both to remain unchanged.
  let created: { path: string; dev: number; ino: number } | null = null;
  try {
    const path = realpathSync(dataDir);
    const stat = lstatSync(path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) created = { path, dev: stat.dev, ino: stat.ino };
  } catch { /* Skip deletion if identity is unknown */ }
  // On failure remove only this command's new directory so a partial installation cannot block a later init.
  let initLock: DataLock | null = null;
  const releaseInitLock = () => { const held = initLock; initLock = null; held?.release(); };
  try {
    const resolved = await resolveDataDirectory(dataDir);
    // Hold the data lock from publishing serverconfig.json through saving remote settings and IDs so host serve cannot write the same settings concurrently.
    initLock = await acquireDataLock(resolved.path);
    const config: ServerConfigFile = {
      version: 1,
      hostId: randomUUID().toLowerCase(),
      hostName: name.trim(),
      workspace,
      createdAt: new Date().toISOString(),
    };
    // Complete first-run setup and workspace trust here so host serve can start headlessly.
    // Write directly to storage without starting the backend. Mark onboarding as skipped because the server has no onboarding UI.
    const store = new SessionStore(resolved.path);
    try {
      store.saveWorkspace({ path: workspace, trustedAt: config.createdAt });
      store.saveFirstRun({ step: 3, route: 'local', trustedRoot: workspace, finishedAt: config.createdAt, finishedWith: 'skipped' });
    } finally {
      store.close();
    }
    writeFileSync(join(resolved.path, SERVER_CONFIG), `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    // Save addresses in remote/settings.json under addresses. Enable the Cloudflare channel to serve non-Tailscale addresses.
    if (addresses.length) {
      const settings = loadRemoteSettings(resolved.path, config.hostId, config.hostName);
      const plan = planAddresses(settings, 'add', addresses, via, true);
      settings.addresses = plan.addresses;
      settings.cloudflare = plan.cloudflare;
      saveRemoteSettings(resolved.path, settings);
    }
    releaseInitLock();
    const configured = readConfiguredAddresses(resolved.path);
    console.log(JSON.stringify({
      ok: true,
      dataDir: resolved.path,
      hostId: config.hostId,
      hostName: config.hostName,
      workspace: config.workspace,
      addresses: configured.addresses,
      via: configured.via,
      webUrls: configured.webUrls,
      message: 'serverconfig.json과 작업 폴더 신뢰를 준비했습니다. host serve로 backend·remote·PTY controller를 시작하세요.',
    }, null, 2));
  } catch (error) {
    try { releaseInitLock(); } catch { /* Preserve the original error if unlock fails */ }
    cleanupCreatedDirectory(dataDir, created);
    throw error;
  }
}

let activeController: HostController | null = null;

const BACKUP_UNCONFIRMED_TEXT = '결과를 확인하지 못했습니다. 백업 폴더에 완료 확인 파일(manifest.json)이 있는지 확인해 주세요.';
interface HostJob { kind: string; state: 'running' | 'done' | 'failed'; result?: unknown; error?: string; aborted?: boolean; unconfirmed?: boolean; backupOutcome?: BackupClosedOutcome; backupFolder?: string; watchedAt?: number; delivered?: boolean }
const jobs = new Map<string, HostJob>();
/** Serialize address changes so pre-save transforms cannot affect other writes and no change can intervene between planning and saving. */
let addressQueue: Promise<unknown> = Promise.resolve();
let activeLock: DataLock | null = null;
let activeManagement: ManagementServer | null = null;
let serveDone: (() => void) | null = null;

/**
 * Before closing management connections during shutdown, finalize backups still marked running after controller shutdown as interrupted.
 * Wait up to two seconds for recently polling commands to receive final status. Return immediately if none are waiting.
 */
async function settleJobsBeforeManagementClose(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve)); // Process results for backups the controller just finished first.
  const watched: HostJob[] = [];
  for (const job of jobs.values()) {
    if (job.kind !== 'backup') continue;
    if (job.state === 'running') {
      // Without a structured interruption report from the controller, the abort is unconfirmed. Leave the outcome unknown.
      job.state = 'failed';
      job.unconfirmed = true;
      job.error = BACKUP_UNCONFIRMED_TEXT;
    }
    if (!job.delivered && job.watchedAt !== undefined && Date.now() - job.watchedAt < 3000) watched.push(job);
  }
  const deadline = Date.now() + 2000;
  while (watched.some(job => !job.delivered) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
}

/** Check host-controller's WorkerExitError.unconfirmed for an unverified backend or remote worker exit. */
function isUnconfirmedWorkerExit(error: unknown): boolean {
  return error instanceof WorkerExitError && error.unconfirmed;
}

/**
 * Signals, errors and management shutdown requests share one Promise, including repeat requests during shutdown.
 * Release the lock only after controller.shutdown() returns normally. Fail with lock metadata intact if worker exit remains unconfirmed.
 * For leftover terminal helpers, release the lock connection but retain the entries on disk.
 */
async function shutdownOwnedHost(reason: string): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  let stage = '백그라운드 프로세스·터미널 정리';
  const finished = (async () => {
    let shutdownError: unknown = null;
    let keepLock = false;
    try {
      if (activeController) {
        const controller = activeController;
        try { await controller.shutdown(); } catch (error) {
          shutdownError = error;
          if (isUnconfirmedWorkerExit(error)) keepLock = true;
        }
        activeController = null;
      }
      // If shutdown overlaps a backup, briefly keep management connections open so waiting commands can learn whether it aborted or completed.
      stage = '관리 연결 닫기';
      await settleJobsBeforeManagementClose();
      if (activeManagement) {
        try { await activeManagement.close(); } catch (error) { shutdownError = shutdownError ?? error; }
        activeManagement = null;
      }
    } finally {
      stage = '잠금 해제';
      if (activeLock) {
        if (keepLock) {
          console.error('[lair-host] 백그라운드 프로세스 종료를 확인하지 못해 잠금을 해제하지 않고 잠금 정보를 유지합니다.');
        } else {
          try { activeLock.release(); } catch (error) { shutdownError = shutdownError ?? error; }
        }
        activeLock = null;
      }
      serveDone?.();
      serveDone = null;
      console.error(`[lair-host] ${reason}`);
      if (shutdownError) {
        console.error(`[lair-host] 종료 정리 오류 · ${shutdownError instanceof Error ? shutdownError.message : String(shutdownError)}`);
        process.exitCode = 1;
        throw shutdownError;
      }
    }
  })();
  // On timeout, log the stalled stage and exit with a nonzero code.
  let budgetTimer: NodeJS.Timeout | undefined;
  const budget = new Promise<never>((_, reject) => {
    budgetTimer = setTimeout(() => {
      const message = `종료 제한 시간(${SHUTDOWN_BUDGET_MS / 1000}초)을 넘었습니다. 멈춘 단계: ${stage}. 남은 항목은 정리되지 않았을 수 있습니다.`;
      console.error(`[lair-host] ${message}`);
      process.exitCode = 1;
      reject(new Error(message));
    }, SHUTDOWN_BUDGET_MS);
    budgetTimer.unref();
  });
  finished.catch(() => undefined);
  shutdownPromise = Promise.race([finished, budget]).finally(() => clearTimeout(budgetTimer));
  return shutdownPromise;
}

let shutdownPromise: Promise<void> | null = null;

/** After clean shutdown for restart, exit with 75 so systemd relaunches the service, or 0 outside a service. */
const RESTART_EXIT_CODE = 75;
/** Shutdown reasons requiring restart after cleanup. The updater uses 'update-restart'. */
const RESTART_REASONS = /^(remote-restart|remote-restore|update-restart|management-restore)$/;
/** Incomplete restore rollback requires manual intervention. Match RestartPreventExitStatus=78 in service-unit. */
const RESTORE_STUCK_EXIT_CODE = 78;

function installSignalHandlers(): void {
  const onSignal = (signal: NodeJS.Signals) => {
    void shutdownOwnedHost(`${signal}로 종료 중`).catch(() => undefined).finally(() => process.exit(process.exitCode ?? 0));
  };
  // Use on instead of once so a second signal awaits the same shutdown instead of triggering immediate default termination.
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

/**
 * The serve shutdown budget covers terminal and worker cleanup, closing management connections and unlocking. Keep it below
 * TimeoutStopSec (180 seconds in service-unit.ts) so we can report failures and unfinished work before systemd sends SIGKILL.
 * It covers the combined stage limits, including tens of seconds each for helper and worker exit checks and up to seven seconds for management connections.
 */
const SHUTDOWN_BUDGET_MS = 150_000;

/** Report live application as unconfirmed if this deadline expires. */
const APPLY_TIMEOUT_MS = 20_000;

/**
 * Apply address and channel changes to a running host. Report saving separately from confirmation that the gateway
 * reports the new origin IDs and has cleared invalidated credentials. On confirmation failure return ok:false with the observed state.
 */
const ADDRESS_TOTAL_MS = 30_000;

type AddressProgress = { changed: boolean; saved: boolean; needsRestart: boolean; started: boolean; expired: boolean };

/** Start timing at enqueue. Allow 30 seconds internally, 35 for management socket processing and 45 for the command. */
function applyAddressChange(op: AddressOp, given: string[], via: string | undefined, confirmed: boolean): Promise<object> {
  const progress: AddressProgress = { changed: false, saved: false, needsRestart: false, started: false, expired: false };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<object>(resolve => {
    timer = setTimeout(() => {
      progress.expired = true;
      if (!progress.started) {
        resolve({ ok: false, saved: false, applied: false, needsRestart: false, cleanup: { settled: false, pending: [] }, error: '앞선 주소 변경을 기다리다 시간이 초과되었습니다. 저장하지 않았습니다.' });
        return;
      }
      resolve({
        ok: false, saved: progress.saved, applied: false, needsRestart: progress.needsRestart, cleanup: { settled: false, pending: [] },
        error: `${progress.saved ? '설정은 저장했지만 ' : progress.changed ? '저장 여부를 확인하지 못한 채 ' : ''}처리 시간 제한(${ADDRESS_TOTAL_MS / 1000}초)을 넘어 반영·정리를 확인하지 못했습니다. 같은 명령을 다시 실행하면 정리를 다시 시도합니다.`,
      });
    }, ADDRESS_TOTAL_MS);
    timer.unref();
  });
  const run = addressQueue.then(async (): Promise<object | null> => {
    if (progress.expired) return null; // Expired in the queue. Skip saving.
    progress.started = true;
    return applyAddressChangeInner(op, given, via, progress, confirmed);
  });
  addressQueue = run.catch(() => undefined);
  const result = Promise.race([run.then(value => value ?? deadline), deadline]);
  return result.finally(() => clearTimeout(timer));
}

async function applyAddressChangeInner(op: AddressOp, given: string[], via: string | undefined, progress: AddressProgress, confirmed: boolean): Promise<object> {
  const controller = activeController!;
  const origins = given.map(item => channelOrigin(item));
  if (op !== 'via' && origins.some(item => !item)) throw new Error('접속 경로는 https://이름 또는 https://이름:포트 형식이어야 합니다.');
  const addresses = op === 'via' ? [] : [...new Set(origins as string[])];
  const checkedVia = op === 'add' ? checkVia(via, addresses) : op === 'via' ? (via === 'cloudflare' || via === 'proxy' ? via : undefined) : undefined;
  if (op === 'via' && !checkedVia) throw new Error('연결 방식은 cloudflare 또는 proxy 여야 합니다.');
  const plan = planAddresses(controller.getSettings(), op, addresses, checkedVia);
  if (plan.newlyOpened.length && !confirmed) return newlyOpenedStop(plan);
  let outcome: { saved: true; applied: boolean; needsRestart: boolean } | null = null;
  progress.changed = plan.changed;
  if (progress.expired) return { ok: false, saved: false, applied: false, needsRestart: false, cleanup: { settled: false, pending: [] }, error: '처리 시간 제한을 넘어 저장하지 않았습니다.' };
  if (plan.changed) {
    outcome = await withSettingsTransform(dropBindingsTransform(plan.dropBindings), () => controller.changeAddresses({ addresses: plan.addresses, cloudflare: plan.cloudflare }, () => { progress.saved = true; }));
    progress.saved = true;
    progress.needsRestart = outcome.needsRestart;
  }
  // Verify gateway settings against the IDs assigned on save and confirm cleanup. Retry pending cleanup even if nothing changed.
  const expected = controller.getSettings();
  const fingerprint = webOriginFingerprint(expected, true);
  let seen: RemoteStatus | null = null;
  let confirmError: string | null = null;
  try {
    const result = await Promise.race([
      controller.runHostOp(randomUUID(), { op: 'web-cleanup' }),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('반영 확인 시간 제한을 넘었습니다.')), APPLY_TIMEOUT_MS).unref()),
    ]);
    seen = (result.value as RemoteStatus | undefined) ?? null;
  } catch (error) {
    confirmError = (error as Error).message;
  }
  const sameAsExpected = Boolean(seen) && webOriginFingerprint(seen!.settings, true) === fingerprint
    && JSON.stringify(seen!.settings.addresses) === JSON.stringify(expected.addresses) && (seen!.settings.cloudflare.via ?? null) === (expected.cloudflare.via ?? null);
  const cleanup = seen?.webCleanup ?? null;
  const cleanupDone = cleanup !== null && cleanup.settled === fingerprint;
  const pending = cleanup?.pending ?? [];
  const applied = sameAsExpected;
  const base = {
    saved: plan.changed,
    applied,
    needsRestart: outcome?.needsRestart ?? false,
    addresses: expected.addresses,
    via: expected.cloudflare.via ?? (hasCloudflareTunnelOrigin(expected) ? 'cloudflare' : null),
    webUrls: effectiveWebOrigins(expected, true).map(webOpenUrl),
    ...(op === 'remove' ? { removed: { addresses: plan.removedAddresses, bindings: plan.removedBindings }, newlyOpened: plan.newlyOpened } : {}),
    cleanup: { settled: cleanupDone, pending },
    ...(plan.notice ? { notice: plan.notice } : {}),
  };
  if (confirmError || !applied || !cleanupDone || pending.length) {
    const reasons = [
      confirmError ? `반영 확인 실패(${confirmError})` : null,
      !confirmError && !applied ? '원격 접속이 새 설정으로 응답하지 않았습니다(반영 미확인)' : null,
      applied && !cleanupDone ? '더는 사용할 수 없는 웹 인증 기록의 정리를 마치지 못했습니다' : null,
      pending.length ? `정리 남음 ${pending.length}대(${pending.map(item => item.name || item.deviceId).join(', ')})` : null,
    ].filter(Boolean);
    return { ok: false, ...base, error: `${plan.changed ? '설정은 저장했지만 ' : ''}${reasons.join(' · ')}. 같은 명령을 다시 실행하면 정리를 다시 시도합니다.` };
  }
  const what = op === 'remove'
    ? (plan.changed ? `주소 목록 ${plan.removedAddresses.length}개, 웹 출처 설정 ${plan.removedBindings.length}개에서 지웠습니다` : '지울 항목이 이미 없습니다')
    : plan.changed ? '저장했습니다' : '바뀐 항목이 없습니다';
  return { ok: true, ...base, message: `${what}. 이 서버에 반영되었고 남은 기록 정리도 끝났습니다.` };
}

/** Apply the plan and record the result with restoreId in host.log and the last restore file. Return null without a plan. Treat throws as stuck because rollback is uncertain. */
async function applyRestoreAtServe(directory: string): Promise<RestoreApplyResult | null> {
  let result: RestoreApplyResult | null;
  try { result = await applyRestorePlan(directory); }
  catch (error) { result = { ok: false, outcome: 'stuck', message: `복원 계획을 처리하지 못했습니다. ${error instanceof Error ? error.message : String(error)}` }; }
  if (!result) return null;
  const outcome = result.outcome ?? (result.ok ? 'restored' : 'rolled-back');
  writeLastRestore(directory, { ...result, outcome });
  const label = outcome === 'restored' ? '완료' : outcome === 'rolled-back' ? '실패, 원본으로 안전하게 되돌림' : '되돌리기도 끝나지 않음(직접 확인 필요)';
  console.error(`[lair-host] 복원 ${label}${result.id ? ` (restoreId ${result.id})` : ''} · ${result.message}`);
  return { ...result, outcome };
}

async function cmdServe(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  installSignalHandlers();
  const dataDir = requireFlag(flags, 'data-dir');
  const resolved = await resolveDataDirectory(dataDir);
  const config = readServerConfig(resolved.path);
  activeLock = await acquireDataLock(resolved.path);
  teeStderrToHostLog(resolved.path);
  // As on desktop, apply any previous run's restore plan before starting the management socket or workers. Skip if absent.
  const restored = await applyRestoreAtServe(resolved.path);
  if (restored?.outcome === 'stuck') {
    console.error(`[lair-host] 복원을 되돌리지도 못해 백그라운드 프로세스를 시작하지 않습니다. 데이터 폴더를 직접 확인해 주세요. 종료 코드 ${RESTORE_STUCK_EXIT_CODE}.`);
    try { activeLock.release(); } catch { /* Next startup evaluates leftover lock metadata */ }
    activeLock = null;
    process.exit(RESTORE_STUCK_EXIT_CODE);
  }
  // Workers inherit process.env. Skip these values for repository runs without build.json.
  applyBuildEnv();
  const hostConfig: ServerHostConfig = { hostId: config.hostId, hostName: config.hostName, workspace: config.workspace };
  let managementHooks: ManagementHooks | undefined;
  // Mirror backend-owned maintenance state for status.
  // Cache engine readiness and approval counts for three seconds to keep status responsive. Allow two seconds per query and return null on failure.
  let opsCache: { at: number; engines: Record<string, EngineReadiness> | null; pendingApprovals: number | null } = { at: 0, engines: null, pendingApprovals: null };
  let maintenanceTrack: { id: string; reason: string; since: string; stopRunning: boolean; polledAt: number } | null = null;
  try {
    removeStaleManageSocket(resolved.path);
    activeManagement = await startManagementServer({
      directory: resolved.path,
      bootNonce: activeLock.bootNonce,
      hostConfig,
      getHooks: () => managementHooks,
      onShutdown: () => shutdownOwnedHost('관리 shutdown 요청'),
    });
    activeController = await startHostController({
      directory: resolved.path,
      workspace: config.workspace,
      hostId: config.hostId,
      hostName: config.hostName,
      lock: activeLock,
      log: line => console.error(`[lair-host] ${line}`),
      // Internal shutdown follows the full finalization path used by signals and management requests.
      // Clean restarts exit with 75 for LAIR_SERVICE=systemd to trigger relaunch, otherwise 0 with guidance. Preserve nonzero codes for other reasons and cleanup failures.
      onInternalShutdown: reason => {
        void shutdownOwnedHost(`내부 종료 · ${reason}`).then(() => {
          if (RESTART_REASONS.test(reason) && !process.exitCode) {
            if (process.env.LAIR_SERVICE === 'systemd') process.exitCode = RESTART_EXIT_CODE;
            else console.error('[lair-host] 다시 시작하면 적용됩니다.');
          } else if (!process.exitCode) process.exitCode = 1;
        }, () => { if (!process.exitCode) process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
      },
    });
    managementHooks = {
      getStatus: () => {
        // Continue reporting shutdown status after controller teardown until management connections close.
        if (!activeController) return { phase: 'stopping' as const, running: false, message: '이 서버가 종료 중입니다.', remoteState: null, backendReady: false, backendFailure: null, addresses: [], webUrls: [], listening: null };
        const status = activeController.getStatus();
        // Mirror the backend's 60-second maintenance polling expiry with a small grace period.
        if (maintenanceTrack && Date.now() - maintenanceTrack.polledAt > 65_000) maintenanceTrack = null;
        // Include origins only for enabled channels with a listening port.
        const remote = status.remote;
        const origins = remote && remote.state === 'on' ? reachableWebOrigins(remote.settings, listenFailed(remote.listening), remote.webOrigins ?? [], true) : [];
        return { phase: status.phase, running: status.running, message: status.message, remoteState: remote?.state ?? null, backendReady: status.backendReady, backendFailure: status.backendFailure,
          addresses: remote?.settings.addresses ?? [], webUrls: origins.map(webOpenUrl), listening: remote?.listening ?? null, terminal: status.terminal, webCleanup: status.remote?.webCleanup,
          engines: opsCache.engines, pendingApprovals: opsCache.pendingApprovals, lastRestore: readLastRestore(resolved.path),
          maintenance: maintenanceTrack ? { id: maintenanceTrack.id, reason: maintenanceTrack.reason, since: maintenanceTrack.since, stopRunning: maintenanceTrack.stopRunning } : null };
      },
      refreshOps: async () => {
        if (!activeController || Date.now() - opsCache.at < 3_000) return;
        const controller = activeController;
        let timer: NodeJS.Timeout | undefined;
        try {
          const answer = await Promise.race([
            controller.backendOpsSummary() as Promise<{ engines?: Record<string, EngineReadiness>; pendingApprovals?: number }>,
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('시간 초과')), 2_000); }),
          ]);
          opsCache = { at: Date.now(), engines: answer.engines ?? null, pendingApprovals: typeof answer.pendingApprovals === 'number' ? answer.pendingApprovals : null };
        } catch { opsCache = { at: Date.now(), engines: null, pendingApprovals: null }; }
        finally { clearTimeout(timer); }
      },
      maintenanceStart: async (reason, stopRunning) => {
        const started = await activeController!.backendMaintenance({ kind: 'maintenance-start', reason, stopRunning }) as { id: string };
        maintenanceTrack = { id: started.id, reason, since: new Date().toISOString(), stopRunning, polledAt: Date.now() };
        return { id: started.id };
      },
      maintenanceStatus: async id => {
        try {
          const answer = await activeController!.backendMaintenance({ kind: 'maintenance-status', maintenanceId: id }) as object;
          if (maintenanceTrack?.id === id) maintenanceTrack.polledAt = Date.now();
          return answer;
        } catch (error) {
          if (maintenanceTrack?.id === id) maintenanceTrack = null;
          throw error;
        }
      },
      maintenanceCancel: async id => {
        const answer = await activeController!.backendMaintenance({ kind: 'maintenance-cancel', maintenanceId: id }) as object;
        if (maintenanceTrack?.id === id) maintenanceTrack = null;
        return answer;
      },
      updateRestart: () => activeController!.requestUpdateRestart(),
      forgetTerminal: (target, entryId) => (target === 'last-cleanup' ? activeController!.acknowledgeLastCleanup(entryId) : activeController!.forgetTerminalHelper(entryId ?? '')),
      pair: async () => {
        const id = randomUUID();
        const result = await activeController!.runHostOp(id, { op: 'pairing-code' });
        const status = result.value as { pairing?: { code?: string; link?: string; expiresAt?: string } | null };
        const view = status?.pairing ?? activeController!.getStatus().remote?.pairing;
        if (!view?.code) throw new Error('연결 코드를 만들지 못했습니다.');
        return { code: view.code, link: view.link ?? '', expiresAt: view.expiresAt ?? '' };
      },
      createPassword: () => activeController!.createAccessPassword(),
      listDevices: async () => {
        const id = randomUUID();
        const result = await activeController!.runHostOp(id, { op: 'status' });
        const status = result.value as { devices?: DeviceView[] } | undefined;
        // Keep kind as desktop for compatibility. Expose web status and expiry separately in webCredential.
        return (status?.devices ?? []).map(device => ({
          deviceId: device.deviceId, name: device.name, permission: device.permission, kind: device.kind, revoked: Boolean(device.revokedAt),
          registeredAt: device.registeredAt, lastSeenAt: device.lastSeenAt,
          ...(device.webCredential ? { web: true, browser: webBrowserName(device.os) || '브라우저', webMode: device.webCredential.mode, expiresAt: device.webCredential.expiresAt } : { web: false, os: device.os }),
        }));
      },
      addressList: async () => {
        const settings = activeController!.getSettings();
        const resolved = resolveWebBindings(settings.web?.bindings, settings.addresses, settings.tailscale.port, settings.cloudflare.port, true);
        const origins = resolved.ok ? [...new Set(resolved.bindings.map(item => item.channelOrigin))] : [];
        const remote = activeController!.getStatus().remote;
        return { addresses: settings.addresses, explicitOrigins: (settings.web?.bindings ?? []).map(item => item.channelOrigin),
          via: settings.cloudflare.via ?? (hasCloudflareTunnelOrigin(settings) ? 'cloudflare' : null), webUrls: origins.map(webOpenUrl),
          webCleanup: remote?.webCleanup ?? null };
      },
      addressChange: (op, given, via, confirmed) => {
        return applyAddressChange(op, given, via, confirmed);
      },
      renameDevice: (deviceId, name) => activeController!.runHostOp(randomUUID(), { op: 'rename', deviceId, name }),
      setDevicePermission: (deviceId, permission) => activeController!.runHostOp(randomUUID(), { op: 'set-permission', deviceId, permission }),
      revokeDevice: deviceId => activeController!.runHostOp(randomUUID(), { op: 'revoke', deviceId }),
      startBackup: async path => {
        const jobId = randomUUID();
        const job: HostJob = { kind: 'backup', state: 'running' };
        jobs.set(jobId, job);
        void (async () => {
          try {
            const result = await activeController!.backupRecords(path, folder => { job.backupFolder = folder; });
            if (job.aborted) return;
            if (!result.ok || !result.matchesSource) throw new Error(`백업 검증에 실패했습니다(${result.integrity}).`);
            job.state = 'done';
            job.result = result;
          } catch (error) {
            // Preserve the reason once shutdown interruption is confirmed.
            if (job.aborted || job.unconfirmed) return;
            job.state = 'failed';
            if (error instanceof HostClosedError) {
              // Shutdown prevented completion. Copy each backup's outcome (interrupted, failed or unknown) directly into job status.
              const outcome = error.backup;
              if (outcome) job.backupOutcome = outcome;
              if (outcome?.kind === 'failed') job.error = outcome.cause ?? error.message;
              else if (outcome?.kind === 'aborted' || (!outcome && error.abortConfirmed)) {
                job.aborted = true;
                job.error = outcome ? error.message : '이 서버가 종료되면서 백업이 중단되었습니다.';
              } else {
                job.unconfirmed = true;
                job.error = error.backupUnconfirmed ? `${BACKUP_UNCONFIRMED_TEXT} (폴더 ${error.backupUnconfirmed.folder})` : BACKUP_UNCONFIRMED_TEXT;
              }
              return;
            }
            job.error = (error as Error).message;
          }
        })();
        return { jobId, destination: path, dataDirectory: safeRealpath(resolved.path) };
      },
      // Reject live restore during active work. Otherwise block new requests, validate, back up, write the plan, clean up and restart.
      // Pre-restore backup may exceed the 35-second management timeout, so run a job and poll job-status. A done job returns
      // { restoreId, restarting: true, preRestoreBackup }. Wait up to five seconds for the command to collect it before restarting.
      // On restart serve applies the plan before workers start and records restoreId in the last restore result file. Exit 75 triggers systemd relaunch for services.
      startRestore: async (path, confirmed) => {
        if (!confirmed) throw new Error('restore confirmed=true 를 지정해야 합니다.');
        const restoreId = randomUUID();
        const jobId = randomUUID();
        const job: HostJob = { kind: 'restore', state: 'running' };
        jobs.set(jobId, job);
        void (async () => {
          try {
            const prepared = await prepareLiveRestore({ dataDirectory: resolved.path, path, restoreId, call: request => activeController!.backendRaw(request) });
            maintenanceTrack = null;
            job.result = { restoreId, restarting: true, preRestoreBackup: prepared.preRestoreBackup };
            job.state = 'done';
            const wait = Date.now() + 5_000;
            while (!job.delivered && Date.now() < wait) await new Promise(resolve => setTimeout(resolve, 100));
            activeController?.requestRestoreRestart();
          } catch (error) {
            job.state = 'failed';
            job.error = error instanceof Error ? error.message : String(error);
          }
        })();
        return { jobId, restoreId };
      },
      jobStatus: async jobId => {
        const job = jobs.get(jobId);
        if (!job) throw new Error('그 jobId를 찾지 못했습니다.');
        // Track waiting commands and final status delivery so shutdown keeps management connections open until delivery.
        job.watchedAt = Date.now();
        if (job.state !== 'running') job.delivered = true;
        return { kind: job.kind, state: job.state, ...(job.result !== undefined ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}), ...(job.aborted ? { aborted: true } : {}), ...(job.unconfirmed ? { unconfirmed: true } : {}), ...(job.backupOutcome ? { backupOutcome: job.backupOutcome } : {}), ...(job.backupFolder ? { backupFolder: job.backupFolder } : {}) };
      },
    };
  } catch (error) {
    await shutdownOwnedHost('startup 실패');
    throw error;
  }
  console.error(`[lair-host] 서버를 시작했습니다 · build ${readBuildInfo()?.build ?? '저장소 실행'}`);
  console.log(JSON.stringify({ ok: true, dataDir: resolved.path, manageSocket: activeManagement.socketPath, ...(restored ? { restore: { outcome: restored.outcome, ok: restored.ok, ...(restored.id ? { restoreId: restored.id } : {}), message: restored.message } } : {}), ...activeController.getStatus() }, null, 2));
  await new Promise<void>(resolve => { serveDone = resolve; });
}

function isHostNotRunning(response: { ok: false; error: string }): boolean {
  // A data directory never used to start a host has no lock metadata and also counts as stopped.
  return /이 서버가 실행 중이 아니야|이 서버 잠금 메타데이터가 없어/.test(response.error);
}

/** Treat ok:false as failure for shutdown, pair, password create, devices, backup and restore. Only status may report a stopped host successfully. */
function failAction(response: { ok: boolean }): void {
  if (response.ok !== true) process.exitCode = 1;
}

/**
 * Show the remaining terminal helper entry and last cleanup result from the lock record, reading only the file when offline.
 * Recheck entries without clearing them. Separate blockers (live or unverifiable helper) from advisory cleanup results.
 */
function terminalViewFromLock(directory: string): object {
  let metadata: ReturnType<typeof readLockMetadata>;
  try {
    metadata = readLockMetadata(directory);
  } catch (error) {
    return { error: (error as Error).message };
  }
  const helper = metadata?.terminalHelper ?? null;
  const presence = helper ? probeTerminalHelper(helper) : null;
  return {
    helper,
    presence,
    blockedReason: helper && presence && presence !== 'absent' ? helperBlockMessage(helper, presence) : null,
    lastCleanup: metadata?.lastCleanup ?? null,
  };
}

/**
 * host check --forget-terminal-helper / --ack-last-cleanup shows the PID, start marker and record time, then rechecks
 * the entry ID immediately before removal. Use the running host's management socket or acquire the exclusive data lock offline.
 * Forgetting accepts uncertainty about exit. It neither confirms exit nor automatically kills the process.
 */
async function forgetTerminalRecord(dataDir: string, directory: string, target: 'terminal-helper' | 'last-cleanup'): Promise<{ ok: boolean; message: string; entry?: unknown }> {
  // Query the running host directly because entries with unconfirmed exit during setup cleanup may exist only in memory.
  const live = await queryManagementSocket(dataDir, 'status');
  const running = live.ok === true && 'running' in live && Boolean(live.running);
  const liveTerminal = running ? (live as { terminal?: { helper?: { id: string } | null; lastCleanup?: { resultId?: string } | null } }).terminal : undefined;
  const before = running ? undefined : readLockMetadata(directory);
  const entry = running
    ? (target === 'terminal-helper' ? liveTerminal?.helper : liveTerminal?.lastCleanup)
    : (target === 'terminal-helper' ? before?.terminalHelper : before?.lastCleanup);
  if (!entry && (running || live.ok === true || isHostNotRunning(live))) {
    return { ok: false, message: target === 'terminal-helper' ? '지울 터미널 보조 프로세스 항목이 없습니다.' : '지울 마지막 정리 결과가 없습니다.' };
  }
  // Send the observed resultId for last-cleanup, using an empty string for a missing ID to avoid clearing a newer result.
  const entryId = target === 'terminal-helper' ? (entry as { id: string } | undefined)?.id ?? '' : (entry as { resultId?: string } | undefined)?.resultId ?? '';
  if (running) {
    const response = await queryManagementSocket(dataDir, 'terminal-forget', { forget: target, entryId });
    const message = (response as { message?: string }).message ?? (response.ok === true ? '지웠습니다.' : (response as { error?: string }).error ?? '지우지 못했습니다.');
    return { ok: response.ok === true, message, entry };
  }
  if (live.ok === false && !isHostNotRunning(live)) return { ok: false, message: `이 서버 상태를 확인하지 못했습니다: ${live.error}`, entry };
  try {
    return await editLockRecordOffline(directory, lock => {
      if (target === 'last-cleanup') {
        if ((readLockMetadata(directory)?.lastCleanup?.resultId ?? '') !== entryId) return { ok: false, message: '그 사이 새 정리 결과가 기록되었습니다. 다시 확인해 주세요.', entry };
        lock.setLastCleanup(null);
        return { ok: true, message: '마지막 정리 결과를 지웠습니다.', entry };
      }
      const current = lock.terminalHelper();
      if (!current) return { ok: false, message: '지울 터미널 보조 프로세스 항목이 없습니다.', entry };
      if (current.id !== entryId) return { ok: false, message: '확인한 항목과 지금 항목이 다릅니다(식별자가 바뀌었습니다). 다시 확인해 주세요.', entry };
      lock.clearTerminalHelper(current.id);
      // Keep the decision in the lock record for status and check. Exit remains unconfirmed.
      lock.setLastCleanup({
        at: new Date().toISOString(), source: 'forgotten', confirmed: false,
        remaining: [{ kind: 'process', id: current.pid, ...(current.startId !== '미확보' ? { startId: current.startId } : {}) }],
        reasons: ['사용자가 종료를 확인하지 못한 채 보조 프로세스 항목을 지웠습니다(미확인을 감수한 결정)'],
      });
      console.error(`[lair-host] 사용자가 터미널 보조 프로세스 항목을 지웠습니다(pid ${current.pid}, 시작 식별값 ${current.startId}, 기록 ${current.recordedAt}). 종료 확인이 아니라 미확인을 감수한 결정입니다. 프로세스는 건드리지 않았습니다.`);
      return { ok: true, message: `터미널 보조 프로세스 항목(pid ${current.pid})을 지웠습니다. 종료를 확인한 것은 아닙니다.`, entry };
    });
  } catch (error) {
    return { ok: false, message: `이 서버가 꺼져 있는데도 데이터 잠금을 얻지 못했습니다: ${(error as Error).message}`, entry };
  }
}

/** CLI status adds the executable's installation directory, current target and service details (null without user systemd). */
async function installAndService(): Promise<{ install: ReturnType<typeof describeInstall>; service: Awaited<ReturnType<typeof readServiceStatus>>; update: ReturnType<typeof describeUpdateState> }> {
  return { install: describeInstall(), service: await readServiceStatus(), update: describeUpdateState() };
}

async function cmdStatus(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  const response = await queryManagementSocket(dataDir, 'status');
  // Show direct host replies unchanged. The stopping phase reports running false but still needs the live host view.
  if (response.ok === true && 'running' in response) {
    console.log(JSON.stringify({ ...response, ...await installAndService() }, null, 2));
    return;
  }
  // Show saved addresses and browser URLs even offline by reading settings without the host lock.
  // A missing file means no addresses. Read or parse errors fail the query with exit code 1.
  // Reflect uncertainty at the top level too. Only confirmed shutdown yields running false. Otherwise use null and exit 1.
  const unknown = !(response.ok === false && isHostNotRunning(response));
  let configured: ConfiguredAddresses;
  try {
    configured = readConfiguredAddresses((await resolveDataDirectory(dataDir)).path);
  } catch (error) {
    console.log(JSON.stringify({ ok: false, running: unknown ? null : false, error: (error as Error).message, response }, null, 2));
    process.exitCode = 1;
    return;
  }
  const directory = (await resolveDataDirectory(dataDir)).path;
  console.log(JSON.stringify({
    ok: !unknown, running: unknown ? null : false, ...(unknown ? { error: (response as { error?: string }).error ?? '이 서버 상태를 확인하지 못했습니다.' } : {}),
    ...configured, webCleanup: offlineCleanupView(directory), terminal: terminalViewFromLock(directory), ...await installAndService(), response,
  }, null, 2));
  if (unknown) process.exitCode = 1;
}

/** Show backend readiness unchanged with next steps for each unready engine. If the server is offline or unreadable, report only that condition. */
function describeEngineSteps(engines: Record<string, EngineReadiness> | null | undefined): Array<{ engine: string; ready: boolean; state: string; line: string }> {
  const user = process.env.USER ?? process.env.LOGNAME ?? '이 서버를 실행하는 OS 사용자';
  if (!engines) return [{ engine: '*', ready: false, state: 'unknown', line: '엔진 준비는 서버가 실행 중이고 백그라운드 프로세스가 2초 안에 응답할 때 확인됩니다. lair host serve 로 시작한 뒤 다시 check 를 실행하세요.' }];
  const login: Record<string, string> = {
    codex: 'codex login', claude: 'claude auth login',
    grok: 'Lair 화면의 엔진 설정에서 Grok 로그인(앱 전용 폴더에 로그인합니다)',
  };
  return Object.entries(engines).map(([engine, info]) => {
    const label = ENGINE_LABELS[engine as keyof typeof ENGINE_LABELS] ?? engine;
    if (info.state === 'ready' && info.available) return { engine, ready: true, state: info.state, line: `${label}: 준비됨${info.version ? ` (${info.version})` : ''}` };
    const next = info.state === 'missing' ? `${label} 프로그램이 설치되어 있지 않습니다. OS 사용자 ${user} 계정으로 ${label} 공식 설치본을 설치해 주세요(~/.local/bin 이나 PATH 의 폴더).`
      : info.state === 'login-required' ? `${label} 로그인이 필요합니다. OS 사용자 ${user} 계정으로 ${login[engine] ?? `${label} 의 공식 로그인 명령`} 을 실행해 주세요.`
      : info.state === 'unsupported-version' ? `${label} 버전이 너무 오래되었습니다. OS 사용자 ${user} 계정으로 공식 방법에 따라 업데이트해 주세요.`
      : info.state === 'checking' ? `${label} 상태를 확인하는 중입니다. 잠시 뒤 다시 check 를 실행하세요.`
      : `${label} 상태: ${info.state}.`;
    return { engine, ready: false, state: info.state, line: `${next} (${info.detail})` };
  });
}

/** Probe each saved address locally and map responses to diagnostic stages. Return an empty list without addresses. The probe enforces an eight-second limit. */
async function reachSteps(directory: string): Promise<Array<ReachItem & { steps: Array<{ stage: string; label: string; result: string; resultLabel: string; detail: string }> }>> {
  let addresses: string[];
  try { addresses = readConfiguredAddresses(directory).addresses.slice(0, 8); } catch { return []; }
  const items = await Promise.all(addresses.map(address => probe(address)));
  const at = new Date().toISOString();
  return items.map(item => ({ ...item, steps: fillDiagnosis(reachDiagnosis(item, at)).map(step => ({ stage: step.stage, label: DIAGNOSIS_LABEL[step.stage], result: step.result,
    resultLabel: DIAGNOSIS_RESULT_LABEL[step.result], detail: step.detail, ...(step.at ? { at: step.at } : {}) })) }));
}

async function cmdCheck(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  const resolved = await resolveDataDirectory(dataDir);
  let config: ServerConfigFile | null = null;
  let configError: string | null = null;
  try {
    config = readServerConfig(resolved.path);
  } catch (error) {
    configError = (error as Error).message;
  }
  const forget = flags.get('forget-terminal-helper') === true ? 'terminal-helper' : flags.get('ack-last-cleanup') === true ? 'last-cleanup' : null;
  let forgetResult: { ok: boolean; message: string; entry?: unknown } | null = null;
  if (forget) {
    forgetResult = await forgetTerminalRecord(dataDir, resolved.path, forget);
    if (!forgetResult.ok) process.exitCode = 1;
  }
  const metadata = readLockMetadata(resolved.path);
  const response = await queryManagementSocket(dataDir, 'status');
  const running = response.ok === true && 'running' in response ? response as unknown as { engines?: Record<string, EngineReadiness> | null; pendingApprovals?: number | null } : null;
  console.log(JSON.stringify({
    ok: true,
    dataDir: resolved.path,
    config: config ? { hostId: config.hostId, hostName: config.hostName, workspace: config.workspace } : null,
    configError,
    lock: metadata ? { pid: metadata.pid, startId: metadata.startId, nonce: metadata.nonce } : null,
    manage: response,
    terminal: terminalViewFromLock(resolved.path),
    setup: await describeSetupSteps(resolved.path),
    engineSteps: describeEngineSteps(running ? running.engines : null),
    // This checks only local requests. Confirm connectivity by reaching the WebSocket from another device such as a phone on another network.
    reach: { addresses: await reachSteps(resolved.path), line: '이 컴퓨터에서 보낸 요청만 확인했습니다. 다른 기기(폰·다른 네트워크)에서 열어 웹소켓까지 연결되어야 설정이 끝납니다.' },
    approvals: running && typeof running.pendingApprovals === 'number'
      ? { pending: running.pendingApprovals, line: running.pendingApprovals > 0 ? `기다리는 승인·질문이 ${running.pendingApprovals}건 있습니다. 연결한 기기(웹·폰)에서 확인해 주세요.` : '기다리는 승인이 없습니다.' }
      : { pending: null, line: '기다리는 승인 수는 서버가 실행 중이고 백그라운드 프로세스가 응답할 때 확인됩니다.' },
    update: describeUpdateState(),
    // For remaining invalidated credential records, use authoritative manage.webCleanup while running and read files offline.
    ...(response.ok === true && 'running' in response ? {} : { webCleanup: offlineCleanupView(resolved.path) }),
    ...(forgetResult ? { forget: forgetResult } : {}),
    message: forget ? forgetResult!.message : 'check는 진단만 제공합니다. --forget-terminal-helper 로 남은 터미널 보조 프로세스 항목을, --ack-last-cleanup 으로 마지막 정리 결과를 지울 수 있습니다.',
  }, null, 2));
}

/**
 * host guide [tailscale|cloudflare|proxy] prints examples using saved ports and addresses. Like the app, it never runs channel commands.
 * Fall back to default ports and placeholder addresses if settings cannot be read.
 */
async function cmdGuide(flags: Map<string, string | true>, kind?: string): Promise<void> {
  refuseRoot();
  if (kind !== undefined && kind !== 'tailscale' && kind !== 'cloudflare' && kind !== 'proxy') throw new Error('사용법: host guide [tailscale|cloudflare|proxy] --data-dir=...');
  const dataDir = requireFlag(flags, 'data-dir');
  const resolved = await resolveDataDirectory(dataDir);
  let tailscalePort = DEFAULT_TAILSCALE_PORT;
  let externalPort = DEFAULT_CLOUDFLARE_PORT;
  let address: string | undefined;
  // Include the saved port because host address remove requires an exact origin match.
  let origins: string[] = [];
  let via: CloudflareVia | undefined;
  let unread: string | null = null;
  try {
    const config = readServerConfig(resolved.path);
    const settings = peekRemoteSettings(resolved.path, config.hostId, config.hostName);
    tailscalePort = settings.tailscale.port;
    externalPort = settings.cloudflare.port;
    address = settings.addresses.map(item => { try { return new URL(item).hostname; } catch { return ''; } }).find(host => host && !host.toLowerCase().endsWith('.ts.net'));
    const outside = (item: string) => { try { return !new URL(item).hostname.toLowerCase().endsWith('.ts.net'); } catch { return false; } };
    origins = [...new Set([...settings.addresses.filter(outside),
      ...(settings.web?.bindings ?? []).filter(item => item.tunnel === 'cloudflare' && !item.development).map(item => item.channelOrigin)])];
    via = settings.cloudflare.via;
  } catch (error) { unread = (error as Error).message; }
  const guide = routeGuide({ tailscalePort, externalPort, ...(address ? { address } : {}) });
  const lines: string[] = [];
  if (unread) lines.push(`설정을 읽지 못해 기본 포트와 예시 주소로 보여 줍니다: ${unread}`, '');
  if (!kind || kind === 'tailscale') lines.push('[테일스케일] 이 컴퓨터에서 한 번 실행하세요.', guide.tailscale, '');
  if (!kind || kind === 'cloudflare') {
    lines.push(`[클라우드플레어 터널] cloudflared 설정(config.yml) 예시. 터널은 127.0.0.1:${externalPort} 로 보내세요.`, guide.cloudflared, '',
      `Access 는 선택 사항입니다. 켜면 브라우저는 Access 로그인 뒤 들어오지만 폰·다른 컴퓨터의 Lair 앱은 통과하지 못합니다. 그 기기도 사용하려면 Access 없는 다른 주소를 두거나 테일스케일을 사용하세요.`,
      `주소를 저장하고 연결 방식을 지정하세요: lair host address add --address=https://${address ?? 'lair.example.com'} --via=cloudflare --data-dir=...`, '');
  }
  if (!kind || kind === 'proxy') {
    lines.push('[자기 HTTPS 프록시] Caddy 예시.', guide.caddy, '', '[자기 HTTPS 프록시] nginx 예시.', guide.nginx, '',
      ...guide.notes.map(note => `- ${note}`),
      ...(via === 'proxy' ? ['연결 방식은 이미 proxy 입니다. 주소만 더하면 됩니다.'] : [
        ...(origins.length ? [`저장된 연결 방식이 cloudflare 이므로 그 출처를 먼저 지우세요(포트까지 그대로): ${origins.map(origin => `lair host address remove --address=${origin} --data-dir=...`).join(' ; ')}`] : []),
        `기존 터널을 닫은 뒤 연결 방식을 바꾸세요: lair host address via proxy --data-dir=...`]),
      `그다음 주소를 더하세요: lair host address add --address=https://${address ?? 'lair.example.com'} --via=proxy --data-dir=...`, `${VIA_HELP}`, '');
  }
  console.log(lines.join('\n').trimEnd());
}

async function cmdShutdown(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  const response = await queryManagementSocket(dataDir, 'shutdown');
  console.log(JSON.stringify(response, null, 2));
  failAction(response);
}

async function cmdPair(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  const response = await queryManagementSocket(dataDir, 'pair');
  console.log(JSON.stringify(response, null, 2));
  if (response.ok === true && 'code' in response) console.log(`pair code: ${String((response as { code?: string }).code)}`);
  failAction(response);
}

async function cmdPasswordCreate(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  const response = await queryManagementSocket(dataDir, 'password-create');
  if (response.ok === true && 'password' in response) {
    console.log(JSON.stringify({ ok: true, generation: (response as { generation?: number }).generation }, null, 2));
    console.log(`password: ${String((response as { password?: string }).password)}`);
  } else {
    console.log(JSON.stringify(response, null, 2));
  }
  failAction(response);
}

/** Accept a full device ID or unique prefix of at least four characters. Exit with failure on zero or multiple matches. */
async function resolveDeviceId(dataDir: string, given: string | undefined): Promise<string | null> {
  if (!given) throw new Error('기기 번호를 지정하세요. 예: host devices <rename|permission|revoke> <deviceId> --data-dir=...');
  const listed = await queryManagementSocket(dataDir, 'devices');
  if (listed.ok !== true) {
    console.log(JSON.stringify(listed, null, 2));
    process.exitCode = 1;
    return null;
  }
  const devices = ((listed as unknown as { devices?: Array<{ deviceId: string; revoked: boolean }> }).devices ?? []).filter(device => !device.revoked);
  const matches = devices.filter(device => device.deviceId === given || (given.length >= 4 && device.deviceId.startsWith(given.toLowerCase())));
  const exact = matches.find(device => device.deviceId === given);
  const pick = exact ?? (matches.length === 1 ? matches[0] : null);
  if (!pick) {
    console.log(JSON.stringify({ ok: false, error: matches.length ? '기기 번호가 여러 기기와 일치합니다. 더 길게 입력하세요.' : '그 기기를 찾지 못했습니다.' }, null, 2));
    process.exitCode = 1;
    return null;
  }
  return pick.deviceId;
}

async function cmdDevices(flags: Map<string, string | true>, subcommand?: string, target?: string): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  if (!subcommand || subcommand === 'list') {
    const response = await queryManagementSocket(dataDir, 'devices');
    console.log(JSON.stringify(response, null, 2));
    failAction(response);
    return;
  }
  if (subcommand !== 'rename' && subcommand !== 'permission' && subcommand !== 'revoke') {
    throw new Error('사용법: host devices [list|rename <deviceId> --name=이름|permission <deviceId> --permission=full|view-only|revoke <deviceId>]');
  }
  // Validate inputs before contacting the host.
  const name = subcommand === 'rename' ? requireFlag(flags, 'name') : '';
  const permission = subcommand === 'permission' ? requireFlag(flags, 'permission') : '';
  if (subcommand === 'permission' && permission !== 'full' && permission !== 'view-only') throw new Error('--permission 은 full 또는 view-only 여야 합니다.');
  const deviceId = await resolveDeviceId(dataDir, target);
  if (!deviceId) return;
  const response = await queryManagementSocket(dataDir, `device-${subcommand}`, { deviceId, ...(name ? { name } : {}), ...(permission ? { permission } : {}) });
  console.log(JSON.stringify(response, null, 2));
  failAction(response);
}

/**
 * host address list|add|remove|via uses the running host's management socket to save and confirm application and cleanup.
 * Offline, acquire the data lock and write only settings. Defer remaining cleanup until next startup.
 */
async function cmdAddress(flags: Map<string, string | true>, subcommand?: string, target?: string): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  if (subcommand !== 'list' && subcommand !== 'add' && subcommand !== 'remove' && subcommand !== 'via') {
    throw new Error('사용법: host address list | add --address=https://주소 --via=cloudflare|proxy | remove --address=https://주소 | via <cloudflare|proxy> --data-dir=...');
  }
  const op = subcommand;
  // Validate inputs before contacting the host.
  const addresses = op === 'list' || op === 'via' ? [] : parseAddressFlag(flags);
  if ((op === 'add' || op === 'remove') && !addresses.length) throw new Error('--address=https://주소 를 지정하세요.');
  if (op === 'via' && target !== 'cloudflare' && target !== 'proxy') throw new Error(`사용법: host address via <cloudflare|proxy>. ${VIA_HELP}`);
  const via: CloudflareVia | undefined = op === 'add' ? parseViaFlag(flags, addresses) : op === 'via' ? target as CloudflareVia : undefined;
  const action = op === 'list' ? 'address-list' : op === 'add' ? 'address-add' : op === 'remove' ? 'address-remove' : 'address-via';
  const running = await queryManagementSocket(dataDir, action, op === 'list' ? undefined : { ...(addresses.length ? { addresses } : {}), ...(via ? { via } : {}), ...(flags.get('yes') === true ? { confirmed: true } : {}) });
  if (running.ok === true || !isHostNotRunning(running)) {
    // The host replied or the query failed for a reason other than a stopped host. On ok:false preserve observed save, application and cleanup status.
    console.log(JSON.stringify(running, null, 2));
    failAction(running);
    return;
  }
  // With the host offline, lock and write only the settings file.
  const resolved = await resolveDataDirectory(dataDir);
  const config = readServerConfig(resolved.path);
  if (op === 'list') {
    console.log(JSON.stringify({ ok: true, running: false, ...readConfiguredAddresses(resolved.path) }, null, 2));
    return;
  }
  // Preflight peek is read-only. Write only after acquiring the lock and rereading settings.
  planAddresses(peekRemoteSettings(resolved.path, config.hostId, config.hostName), op, addresses, via);
  const lock = await acquireDataLock(resolved.path);
  try {
    const settings = loadRemoteSettings(resolved.path, config.hostId, config.hostName);
    const plan = planAddresses(settings, op, addresses, via);
    if (plan.newlyOpened.length && flags.get('yes') !== true) {
      console.log(JSON.stringify({ ...newlyOpenedStop(plan), running: false }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (plan.changed) {
      settings.addresses = plan.addresses;
      settings.cloudflare = plan.cloudflare;
      withSettingsTransform(dropBindingsTransform(plan.dropBindings), () => saveRemoteSettings(resolved.path, settings));
    }
    const after = readConfiguredAddresses(resolved.path);
    const cleanup = offlineCleanupView(resolved.path);
    const what = op === 'remove'
      ? (plan.changed ? `주소 목록 ${plan.removedAddresses.length}개, 웹 출처 설정 ${plan.removedBindings.length}개에서 지웠습니다` : '지울 항목이 이미 없습니다')
      : plan.changed ? '저장했습니다' : '바뀐 항목이 없습니다';
    console.log(JSON.stringify({
      ok: true, stored: 'file', saved: plan.changed, applied: false, running: false, ...after,
      ...(op === 'remove' ? { removed: { addresses: plan.removedAddresses, bindings: plan.removedBindings }, newlyOpened: plan.newlyOpened } : {}),
      cleanup,
      ...(plan.notice ? { notice: plan.notice } : {}),
      message: `이 서버가 꺼져 있습니다. ${what}. 저장되었으며 정리는 다음에 시작할 때 합니다.`
        + (cleanup.pending.length ? ` 더는 사용할 수 없는 웹 인증 기록이 기기 ${cleanup.pending.length}대에 남아 있습니다(다음에 시작할 때 해제합니다). 그 사이에도 그 인증 정보로는 접속할 수 없습니다.` : '')
        + (cleanup.unknown ? ` ${cleanup.unknown}` : ''),
    }, null, 2));
  } finally {
    lock.release();
  }
}

function safeRealpath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

type BackupVerdict = { kind: 'done'; path: string } | { kind: 'failed' | 'unknown'; error: string; detail?: string };

/**
 * After disconnect, assess this command's backup using only the exact folder path reported by the backend at creation.
 * Never infer the backup by scanning the destination. Leave the result unconfirmed if no path arrived.
 */
export async function judgeBackupAfterLoss(folder: string | undefined): Promise<BackupVerdict> {
  if (!folder) return { kind: 'unknown', error: '결과를 확인하지 못했습니다.', detail: '이 서버와의 관리 연결이 끊겨 백업 폴더 경로를 받지 못했습니다. 이 서버를 다시 시작한 뒤 백업 폴더와 완료 확인 파일(manifest.json)을 확인해 주세요.' };
  const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
  const cannotCheck = (what: string, error: unknown): BackupVerdict => ({ kind: 'unknown', error: `결과를 확인하지 못했습니다. ${what} 확인에 실패했습니다(${codeOf(error) ?? (error as Error)?.message ?? '알 수 없음'}): ${folder}`, detail: folder });
  let info;
  try {
    info = await stat(folder);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { kind: 'failed', error: '이 서버가 종료되면서 백업이 중단된 것으로 보입니다. 미완성 폴더는 남아 있지 않습니다.', detail: folder };
    return cannotCheck('백업 폴더', error);
  }
  if (!info.isDirectory()) return { kind: 'unknown', error: `결과를 확인하지 못했습니다. 백업 경로가 폴더가 아닙니다: ${folder}`, detail: folder };
  try {
    await stat(join(folder, 'manifest.json'));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { kind: 'unknown', error: `결과를 확인하지 못했습니다. 백업 폴더에 완료 확인 파일(manifest.json)이 없습니다: ${folder}`, detail: folder };
    return cannotCheck('완료 확인 파일(manifest.json)', error);
  }
  try {
    await inspectRecordsBackup(folder);
    return { kind: 'done', path: folder };
  } catch (error) {
    // Only explicit content errors count as failures. Report read issues (permissions, I/O, database open) as unconfirmed with the cause code.
    if (codeOf(error) === 'LAIR_BACKUP_CONTENT') return { kind: 'failed', error: `백업이 검증을 통과하지 못했습니다: ${(error as Error).message}`, detail: folder };
    const cause = (error as Error | undefined)?.cause;
    return cannotCheck('백업 내용', codeOf(error) || codeOf(cause) ? { code: codeOf(cause) ?? codeOf(error) } : error);
  }
}

async function cmdBackup(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  // Backup storage requires real paths without symlinks. Resolve command-line paths first, including links such as /tmp.
  const given = requireFlag(flags, 'path');
  if (!isAbsolute(given)) throw new Error('--path 는 절대 경로만 사용할 수 있습니다. 상대 경로는 사용할 수 없습니다.');
  const path = await realpath(given).catch(() => { throw new Error('--path 폴더를 찾을 수 없습니다. 백업을 저장할 폴더를 먼저 만드세요.'); });
  const response = await queryManagementSocket(dataDir, 'backup', { path });
  if (response.ok !== true || typeof (response as unknown as { jobId?: unknown }).jobId !== 'string') {
    console.log(JSON.stringify(response, null, 2));
    process.exitCode = 1;
    return;
  }
  // Wait for the final backup path or failure. Job acceptance alone cannot establish completion.
  const jobId = (response as unknown as { jobId: string }).jobId;
  const deadline = Date.now() + 3_600_000;
  let lost = 0;
  let knownFolder: string | undefined;
  for (;;) {
    const job = await queryManagementSocket(dataDir, 'job-status', { jobId }) as unknown as { ok: boolean; state?: string; result?: unknown; error?: string; aborted?: boolean; unconfirmed?: boolean; backupOutcome?: BackupClosedOutcome; backupFolder?: string };
    if (job.ok !== false && typeof job.backupFolder === 'string') knownFolder = job.backupFolder;
    if (job.ok === false) {
      // The management connection dropped during or after shutdown. Retry briefly and report an unconfirmed result if the host stays silent.
      lost += 1;
      if (lost < 3) { await new Promise(resolve => setTimeout(resolve, 500)); continue; }
      // Without final status, rely only on the exact folder path received earlier.
      const verdict = await judgeBackupAfterLoss(knownFolder);
      if (verdict.kind === 'done') {
        console.log(JSON.stringify({ ok: true, jobId, state: 'done', result: { path: verdict.path }, message: `백업을 마쳤습니다: ${verdict.path} (이 서버 연결이 끊겨 백업 파일 목록의 형식·검증 결과로 확인했습니다)` }, null, 2));
        return;
      }
      console.log(JSON.stringify({ ok: false, jobId, state: verdict.kind === 'failed' ? 'failed' : 'unknown', ...(verdict.kind === 'unknown' ? { unconfirmed: true } : {}), error: verdict.error, ...(verdict.detail ? { detail: verdict.detail } : {}) }, null, 2));
      process.exitCode = 1;
      return;
    }
    lost = 0;
    if (job.state === 'failed' && job.unconfirmed) {
      console.log(JSON.stringify({ ok: false, jobId, state: 'unknown', unconfirmed: true, error: BACKUP_UNCONFIRMED_TEXT, detail: job.error, ...(job.backupOutcome ? { backup: job.backupOutcome } : {}) }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (job.state === 'failed') {
      const error = job.error ?? (job.aborted ? '이 서버가 종료되면서 백업이 중단되었습니다.' : '백업에 실패했습니다.');
      console.log(JSON.stringify({ ok: false, jobId, state: 'failed', ...(job.aborted ? { aborted: true } : {}), ...(job.backupOutcome ? { backup: job.backupOutcome } : {}), error }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (job.state === 'done') {
      const done = job.result as { path?: string } | undefined;
      console.log(JSON.stringify({ ok: true, jobId, state: 'done', result: job.result, message: done?.path ? `백업을 마쳤습니다: ${done.path}` : '백업을 마쳤습니다.' }, null, 2));
      return;
    }
    if (Date.now() > deadline) {
      console.log(JSON.stringify({ ok: false, jobId, state: job.state, error: '백업 완료를 확인하지 못했습니다. 백업 폴더에 완료 확인 파일(manifest.json)이 있는지 확인해 주세요.' }, null, 2));
      process.exitCode = 1;
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

const RESTORE_WAIT_MS = 120_000;
const sleepMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Offline, hold the data lock through validation, pre-restore backup outside the data directory and plan creation. Reject if the current release cannot open the data. */
async function restoreStopped(dataDir: string, given: string, applyNow: boolean): Promise<void> {
  const resolved = await resolveDataDirectory(dataDir);
  const data = resolved.path;
  const lock = await acquireDataLock(data);
  // On failure remove only a plan this command wrote. A rejected command must leave earlier plans intact.
  let planned = false;
  try {
    const dataReal = safeRealpath(data);
    if (given === dataReal || given.startsWith(dataReal + '/')) throw new Error('앱 데이터 폴더 안의 백업으로는 복원할 수 없습니다.');
    const backup = await inspectRecordsBackup(given);
    // Back up existing data only if this release can open it safely. Opening may trigger a format upgrade or encounter corruption.
    let preRestore = '(복원 전 기록 없음)';
    const format = storeNative<unknown>().storeFormat(join(data, 'lair.sqlite'));
    const userVersion = format.value;
    try { if (format.code) throw sqliteError(format); }
    catch (error) {
      throw new Error(`지금 기록을 읽지 못해(손상일 수 있습니다) 복원 전 백업을 만들 수 없습니다: ${(error as Error).message}. 복원하려면 서버를 끈 채 데이터 폴더의 lair.sqlite* 와 attachments·outcomes·project-sources 를 다른 곳으로 직접 옮겨 두고, 그 위치에 백업 내용을 복사해 주세요.`);
    }
    if (!format.missing) {
      if (userVersion !== STORE_VERSION) {
        throw new Error(`지금 기록 형식(${userVersion})이 이 버전의 형식(${STORE_VERSION})과 달라 복원 전 백업을 만들 수 없습니다(${userVersion > STORE_VERSION ? '더 새 형식이라 이 버전으로 열 수 없습니다' : '열면 형식이 올라갑니다'}). `
          + '맞는 버전으로 서버를 한 번 시작했다가 끄거나, 데이터 폴더의 lair.sqlite* 와 attachments·outcomes·project-sources 를 다른 곳으로 직접 옮겨 두고 그 위치에 백업 내용을 복사해 주세요.');
      }
      const parent = upgradeBackupFolder(data);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const store = new SessionStore(data, { upgrade: false });
      try {
        const made = await createRecordsBackup(store, realpathSync(parent));
        if (made.integrity !== 'ok' || !made.matchesSource) throw new Error(`복원 전 백업을 확인하지 못했습니다(무결성 ${made.integrity}, 원본 일치 ${made.matchesSource ? '예' : '아니오'}): ${made.path}`);
        preRestore = made.path;
      } finally { store.close(); }
    }
    const restoreId = randomUUID();
    await writeRestorePlan(data, backup.path, preRestore, restoreId);
    planned = true;
    if (!applyNow) {
      console.log(JSON.stringify({ ok: true, state: 'planned', restoreId, preRestoreBackup: preRestore, message: `복원 계획을 저장했습니다(restoreId ${restoreId}). 다음 serve 때 적용됩니다.` }, null, 2));
      return;
    }
    // Apply immediately under the data lock so a failed update rollback can be followed by restoring an older format and running update recover.
    const applied = await applyRestorePlan(data);
    if (applied) writeLastRestore(data, { ...applied, outcome: applied.outcome ?? (applied.ok ? 'restored' : 'rolled-back') });
    console.log(JSON.stringify({ ok: applied?.ok === true, state: 'applied', restoreId, outcome: applied?.outcome, preRestoreBackup: preRestore, message: applied?.message ?? '계획이 없습니다.' }, null, 2));
    if (applied?.ok !== true) process.exitCode = 1;
  } catch (error) {
    if (planned) await removeRestorePlan(data).catch(() => undefined);
    throw error;
  } finally {
    try { lock.release(); } catch { /* Next startup evaluates lock metadata */ }
  }
}

async function cmdRestore(flags: Map<string, string | true>): Promise<void> {
  refuseRoot();
  const dataDir = requireFlag(flags, 'data-dir');
  const path = requireFlag(flags, 'path');
  if (!isAbsolute(path)) throw new Error('--path 는 절대 경로만 사용할 수 있습니다. 상대 경로는 사용할 수 없습니다.');
  const real = await realpath(path).catch(() => { throw new Error('--path 백업 폴더를 찾을 수 없습니다.'); });
  const directory = (await resolveDataDirectory(dataDir)).path;
  const before = await queryManagementSocket(dataDir, 'status') as { ok: boolean; bootNonce?: string; service?: string | null };
  if (before.ok === false && isHostNotRunning(before as { ok: false; error: string })) {
    await restoreStopped(dataDir, real, flags.get('apply-now') === true);
    return;
  }
  if (before.ok !== true || typeof before.bootNonce !== 'string') {
    console.log(JSON.stringify(before, null, 2));
    process.exitCode = 1;
    return;
  }
  const started = await queryManagementSocket(dataDir, 'restore', { path: real, confirmed: true }) as unknown as { ok: boolean; jobId?: string; restoreId?: string; error?: string };
  if (started.ok !== true || typeof started.jobId !== 'string' || typeof started.restoreId !== 'string') {
    console.log(JSON.stringify(started, null, 2));
    process.exitCode = 1;
    return;
  }
  const { jobId, restoreId } = started;
  // Wait for restore preparation to enter maintenance, validate the backup, create a pre-restore backup and write the plan.
  let result: { restoreId: string; restarting: boolean; preRestoreBackup: string } | null = null;
  let lost = 0;
  for (const deadline = Date.now() + 3_600_000; Date.now() < deadline; await sleepMs(500)) {
    const job = await queryManagementSocket(dataDir, 'job-status', { jobId }) as unknown as { ok: boolean; state?: string; result?: typeof result; error?: string };
    if (job.ok === false) {
      if (++lost < 3) continue;
      // Without final status, check the result file after restart.
      result = { restoreId, restarting: true, preRestoreBackup: '' };
      break;
    }
    lost = 0;
    if (job.state === 'failed') {
      console.log(JSON.stringify({ ok: false, state: 'failed', restoreId, error: job.error ?? '복원을 준비하지 못했습니다.' }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (job.state === 'done') { result = job.result ?? null; break; }
  }
  if (!result) {
    console.log(JSON.stringify({ ok: false, state: 'unknown', restoreId, error: '복원 준비 완료를 확인하지 못했습니다.' }, null, 2));
    process.exitCode = 1;
    return;
  }
  if (before.service !== 'systemd') {
    console.log(JSON.stringify({ ok: true, state: 'planned', restoreId, preRestoreBackup: result.preRestoreBackup, message: `서버가 정리를 끝내고 종료합니다. 다시 시작하면 복원이 적용됩니다 (restoreId ${restoreId}).` }, null, 2));
    return;
  }
  // Exit 75 triggers systemd service restart. Once bootNonce changes, match the last restore result against restoreId.
  const deadline = Date.now() + RESTORE_WAIT_MS;
  for (;;) {
    await sleepMs(1_000);
    const now = await queryManagementSocket(dataDir, 'status') as { ok: boolean; bootNonce?: string; lastRestore?: { id?: string; ok?: boolean; outcome?: string; message?: string } | null };
    if (now.ok === true && now.bootNonce && now.bootNonce !== before.bootNonce) {
      const last = now.lastRestore;
      if (last?.id === restoreId) {
        const ok = last.outcome ? last.outcome === 'restored' : last.ok === true;
        console.log(JSON.stringify({ ok, state: 'applied', restoreId, outcome: last.outcome ?? (last.ok ? 'restored' : 'rolled-back'), preRestoreBackup: result.preRestoreBackup, newBootNonce: now.bootNonce, message: last.message }, null, 2));
        if (!ok) process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify({ ok: false, state: 'unknown', restoreId, newBootNonce: now.bootNonce, error: '서버는 다시 시작되었지만 마지막 복원 결과가 이번 restoreId 가 아닙니다.', lastRestore: last ?? null }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (Date.now() >= deadline) {
      const last = readLastRestore(directory);
      console.log(JSON.stringify({ ok: false, state: 'unknown', restoreId, error: `${RESTORE_WAIT_MS / 1000}초 안에 서비스가 새로 시작되지 않았습니다. systemctl --user status lair-host 와 <데이터 폴더>/logs/host.log 를 확인해 주세요.`, lastRestore: last?.id === restoreId ? last : null }, null, 2));
      process.exitCode = 1;
      return;
    }
  }
}

async function main(argv: string[]): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  if (positional[0] === 'install') { await cmdInstall(flags); return; }
  if (positional[0] !== 'host') throw new Error('사용법: lair install [--prefix=<절대>] [--bin-dir=<절대>] | lair host <init|serve|status|check|guide|shutdown|service|update|...> --data-dir=... (업데이트: lair host update check|apply|recover)');
  const command = positional[1];
  const subcommand = positional[2];
  if (!command) throw new Error('host 하위 명령을 지정하세요.');
  if (command === 'password' && subcommand === 'create') {
    await cmdPasswordCreate(flags);
    return;
  }
  switch (command) {
    case 'init': await cmdInit(flags); return;
    case 'serve': await cmdServe(flags); return;
    case 'status': await cmdStatus(flags); return;
    case 'check': await cmdCheck(flags); return;
    case 'guide': await cmdGuide(flags, subcommand); return;
    case 'shutdown': await cmdShutdown(flags); return;
    case 'pair': await cmdPair(flags); return;
    case 'devices': await cmdDevices(flags, subcommand, positional[3]); return;
    case 'address': await cmdAddress(flags, subcommand, positional[3]); return;
    case 'backup': await cmdBackup(flags); return;
    case 'restore': await cmdRestore(flags); return;
    case 'service': await cmdService(flags, subcommand); return;
    case 'update': await cmdUpdate(flags, subcommand); return;
    case 'password':
      throw new Error('사용법: host password create');
    default:
      throw new Error(`알 수 없는 host 명령: ${command}`);
  }
}

main(process.argv.slice(2)).catch(error => {
  const payload = error instanceof DataLockError
    ? { ok: false, kind: error.kind, error: error.message }
    : { ok: false, error: (error as Error).message };
  console.error(JSON.stringify(payload, null, 2));
  process.exit(1);
});
