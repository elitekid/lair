/**
 * Manage the host's remote door in the main process.
 * - Store settings and registry separately under remote/ in app data. Exclude both from backup, restore and import.
 * - Launch the child only when enabled and leave remote code unloaded while disabled.
 * - Register via pairing code (phone QR), Tailscale address alone or Cloudflare password. Initial activation displays no secret.
 * - Only this main process serializes writes to remote/access-password.json. Send the generation and verifier to the door after saving.
 */
import { sshCandidates } from './remote-routes/ssh-ipc';
import { nearbyComputers } from '../remote/tailscale-cli';
import { app, clipboard, MessageChannelMain, Notification, shell, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { processes } from '../backend/process-native';
import { DEFAULT_CLOUDFLARE_PORT, DEFAULT_TAILSCALE_PORT, MAX_ADDRESSES, WEB_CANVAS_GRANT_CHANNEL, channelOrigin, effectiveWebOrigins, normalizeStoredWebBindings, resolveWebBindings, sshHttpMode, webBindingsForMode, type DoorInbound, type DoorOutbound, type HostOp,
  type HostEnvironment, type RegistryAuthContext, type RegistryDeviceLiveAuth, type RemoteHostAction, type RemoteHostResult, type RemoteSettings, type RemoteStatus, type ScreenHostInfo, TAILSCALE_CANVAS_SERVE_PORT } from '../remote/shared';
import type { ScreenDoorIn, ScreenDoorOut } from '../remote/screen-protocol';
import type { ChromeRemoteSink } from './browser/chrome/remote';
import type { RemoteCheck } from '../remote/shared';
import { runRemoteCheck } from './remote-check';
import { DEFAULT_TAILSCALE_SERVE_PORT, isValidServePort, tailscaleServeCommand } from '../remote/route-guide';
import { readOwnedMark, readState as readTailscaleServe, type ServeReadOptions } from '../remote/tailscale-serve';
import { closeTailscaleUp, tailscaleUp } from '../remote/tailscale-up';
import { runTailscaleServe } from './remote-routes/tailscale-host';
import { notificationIconPath } from './app-icon';
import { notificationsSupported } from './windows-app-id';
import { ownedMessageBox } from './message-box';
import { t } from '../shared/i18n/desktop-remote';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { WireError, wire, wireOf, isWireText, type WireText } from '../shared/i18n/wire';
import { accessPasswordHash, groupAccessPassword, newAccessPassword, sameAccessHash, type AccessPasswordFile } from '../remote/access-password';

export type { RemoteHostAction, RemoteHostResult };

export type RegistryEpochCleanupRequest = Omit<Extract<DoorOutbound, { kind: 'registry-epoch-cleanup' }>, 'kind'>;
export type RegistryResetBarrierRequest = Omit<Extract<DoorOutbound, { kind: 'registry-reset-barrier' }>, 'kind'>;

export interface AppRequestFromDoor {
  id: string;
  deviceId: string;
  deviceName: string;
  permission: 'full' | 'view-only';
  /** Phones can also enable host notifications and download or remove dictation models. */
  deviceKind: 'phone' | 'desktop';
  channel: string;
  args: unknown[];
  registryEpoch: number;
  doorInstanceId: string;
  requestInstanceId: string;
  ctx: RegistryAuthContext;
  /** Door-assigned ID of the requesting app connection. Absent for connectionless requests. */
  connectionId?: string;
  /** Temporary viewing capability inferred by the door from advertised features. The gate rechecks eligibility. */
  tempVisible?: true;
}



interface Options {
  registerReverse?(params: import('../remote/shared').RemoteConnectParams): Promise<unknown>;
  dataDirectory: string;
  /** App build number included in guest greetings, set at packaging or dev in development. */
  appBuild: string;
  log(line: string): void;
  /** Notify host windows of door status changes. */
  onStatus(status: RemoteStatus): void;
  /** Desktop guest channel calls undergo the same checks as window requests. */
  onAppRequest(request: AppRequestFromDoor, accept: () => void): Promise<unknown>;
  decorateStatus?(status: RemoteStatus): RemoteStatus;
  /** Notify about hard-to-reverse actions from phones. */
  onRemoteNotice?(text: string): void;
  onDeviceGone(deviceId: string, registryEpoch: number, doorInstanceId: string): void;
  onAppConnectionClosed(connectionId: string): void;
  /** Registry generation cleanup replies ok after releasing watches. */
  onRegistryEpochCleanup?(request: RegistryEpochCleanupRequest): Promise<boolean>;
  /** Block remoteBeforePost immediately when registry regeneration starts. */
  onRegistryResetBarrier?(request: RegistryResetBarrierRequest): boolean;
  /** Live per-device credentials from the remote door. */
  onDeviceAuth?(devices: RegistryDeviceLiveAuth[], doorInstanceId: string, revision: number): void;
  /** Rebuild terminal and screen channels when the door becomes ready. */
  onReady(doorInstanceId: string): void;
  /** Door termination also ends any active remote screen session. */
  onDoorExit(): void;
  /** Start, stop and control remote screen viewing. */
  onScreen(message: ScreenDoorOut): void;
  /** Show remote screen viewers and permissions in host window settings. */
  screenInfo(): ScreenHostInfo;
  /** Open remote screen permissions on macOS. */
  openScreenPermission(which: 'screen' | 'input'): Promise<void>;
  /** Unattended host status. */
  hostEnvironment(preventSleep: boolean): HostEnvironment;
  /** Adjust sleep prevention on door or remote screen status changes. */
  hostChanged(state: { doorOn: boolean; viewing: boolean; preventSleep: boolean }): void;
  setOpenAtLogin(enabled: boolean): Promise<void>;
  /** Read the OS switch for the login item again where reading it takes a process (macOS). */
  readLoginSwitch(): Promise<void>;
  /** In SSH mode gather user, LAN address and host key once at door startup for connection links in init. Return null on failure. */
  sshLinkInfo?(): Promise<{ routes: Array<{ user: string; host: string; port: number }>; hostKey: string | null } | null>;
}

/** Accept HTTP provider and test addresses only in unpackaged builds. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** Audit actor for host window actions, either a local window or a device reported by the door. */
export type RemoteHostBy = { kind: 'window' } | { kind: 'device'; deviceId: string };


class SecureStorageUnavailableError extends Error {}

function folder(dataDirectory: string) { return join(dataDirectory, 'remote'); }

function writeJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(temp, path);
}

/** Resolve the default host name in the main process UI language at call time. readSettings preserves saved names. */
function defaultSettings(): RemoteSettings {
  return { enabled: false, hostId: randomUUID(), hostName: hostname().replace(/\.local$/, '') || t('desktopRemote.host.defaultName'),
    tailscale: { enabled: true, port: DEFAULT_TAILSCALE_PORT }, cloudflare: { enabled: false, port: DEFAULT_CLOUDFLARE_PORT }, addresses: [],
    screen: { enabled: false }, host: { preventSleep: true }, push: { enabled: true } };
}

function validPort(value: unknown, fallback: number): number {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : fallback;
}

/** App-owned ports always blocked by preview tunnels. Currently only the main process --remote-debugging-port. */
function appOwnPorts(): number[] {
  const value = Number(app.commandLine.getSwitchValue('remote-debugging-port'));
  return Number.isInteger(value) && value > 0 && value < 65536 ? [value] : [];
}

function execText(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    (error, stdout, stderr) => error ? reject(new Error(String(stderr || error.message).trim())) : resolve(String(stdout))));
}

/** Suggest this computer's address from read-only Tailscale status. Display commands for users without executing them. */
async function tailscaleSuggest(port: number): Promise<NonNullable<RemoteHostResult['suggest']>> {
  const serveCommand = tailscaleServeCommand(port);
  const candidates = process.platform === 'win32' ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'tailscale']
    : process.platform === 'linux' ? ['/usr/bin/tailscale', 'tailscale']
    : ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale'];
  const socket = process.env.LAIR_TAILSCALE_SOCKET;
  let problem = t('desktopRemote.check.noTailscale');
  for (const file of candidates) {
    if (file.includes('/') && !existsSync(file)) continue;
    try {
      const text = await execText(file, [...(socket ? [`--socket=${socket}`] : []), 'status', '--self', '--json']);
      const status = JSON.parse(text) as { Self?: { DNSName?: string } };
      const dns = status.Self?.DNSName?.replace(/\.$/, '') ?? null;
      return { address: dns ? `https://${dns}` : null, serveCommand, tailscaleProblem: null };
    } catch (error) { problem = t('desktopRemote.check.statusFailed', { reason: error instanceof Error ? error.message.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : String(error) }); }
  }
  return { address: null, serveCommand, tailscaleProblem: problem };
}

/** Retranslatable error retaining the message rendered at creation. */
class HostTextError extends Error {
  constructor(readonly text: () => string) { super(text()); }
}

export class RemoteHost {
  private settings: RemoteSettings;
  private door: UtilityProcess | null = null;
  private appCommandSink: { sent(id: string, sent: boolean): void; gone(): void } | null = null;
  private chromeSink: ChromeRemoteSink | null = null;
  private lastStatus: RemoteStatus;
  /** Rebuild the off-state issue message in the current language on each status update. */
  private offProblem: (() => string) | null = null;
  private readonly pending = new Map<string, { resolve(value: { value?: unknown }): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private starting: Promise<void> | null = null;
  /** Distinguish intentional shutdown for disabling or saving settings from unexpected exit. */
  private stopping = false;
  /** Restart unexpectedly stopped doors on unattended hosts. Double delays from 2 to 60 seconds and reset after over a minute of uptime. */
  private reviveTimer: NodeJS.Timeout | null = null;
  private reviveDelay = 2000;
  private readyAt = 0;
  private controlLocked = false;
  private connectionWarning: { id: string; controller: AbortController } | null = null;
  /** Preserve remote restart or restore preparation across door restarts. */
  private transition = false;
  /** Active readiness check. */
  private checking: Promise<RemoteCheck> | null = null;
  /** Current password file state, updated by this main process only after a successful save. */
  private access: AccessPasswordFile;
  /** Saved files that exist but could not be read at startup. Their saves stay blocked for this run. */
  private readonly unreadable = new Set<string>();
  /** Highest generation acknowledged by the door. Reset to the init generation on restart. */
  private applied = 0;
  private initGeneration = 0;
  /** Pending creation or deletion awaiting acknowledgment. */
  private passwordWaiters: Array<{ generation: number; done(ok: boolean): void }> = [];
  /** Serialize creation and deletion through persistence and delivery before starting the next operation. */
  private passwordLine: Promise<unknown> = Promise.resolve();
  /** Verifier for the app-copied access password. Clear on lock or after 2 minutes only if clipboard contents still match. */
  private copied: { hash: string; timer: NodeJS.Timeout } | null = null;
  /**
   * Serialize asynchronous password copy and clear operations. Remote screen reads wait for clipboardSettled.
   * A clear queued at lock runs after any pending copy even if it completes after locking, preventing remote password reads.
   */
  private clipboardTurn: Promise<void> = Promise.resolve();
  /** Per-channel request state before acceptance. */
  private appRequestStates = new Map<string, 'pending' | 'cancelled' | 'accepted'>();
  /** Door device-auth snapshot for fail-closed trusted web channels. */
  private webLiveByDevice = new Map<string, RegistryDeviceLiveAuth>();

  constructor(private readonly options: Options) {
    mkdirSync(folder(options.dataDirectory), { recursive: true, mode: 0o700 });
    this.settings = this.readSettings();
    this.access = this.readAccess();
    this.lastStatus = this.offStatus(null);
  }


  private settingsPath() { return join(folder(this.options.dataDirectory), 'settings.json'); }
  private serveMarkerPath() { return join(folder(this.options.dataDirectory), 'tailscale-serve-owned.json'); }
  private serveReadOptions(): ServeReadOptions { return { markerPath: this.serveMarkerPath(), settingsServePort: this.settings.tailscale.servePort }; }
  private accessPath() { return join(folder(this.options.dataDirectory), 'access-password.json'); }

  /** Read the access password file. Absence means generation 0 with no password. Log malformed data and treat as unset while retaining any readable generation. */
  private readAccess(): AccessPasswordFile {
    const empty: AccessPasswordFile = { version: 1, generation: 0, hash: null, setAt: null };
    let raw: Partial<AccessPasswordFile>;
    try {
      const stored = readStoredJson(this.accessPath()) as Partial<AccessPasswordFile> | undefined;
      if (stored === undefined) return empty;
      if (stored?.version !== 1) throw new StoredFileUnreadableError(this.accessPath());
      raw = stored;
    } catch { this.keepUnreadable(this.accessPath()); return empty; }
    const generation = Number.isInteger(raw.generation) && Number(raw.generation) >= 0 ? Number(raw.generation) : 0;
    const hash = typeof raw.hash === 'string' && /^[0-9a-f]{64}$/.test(raw.hash) ? raw.hash : null;
    if (raw.hash !== null && !hash) this.options.log('접속 암호 파일의 대조값 모양이 틀려 암호 없음으로 읽었어.');
    return { version: 1, generation, hash, setAt: hash && typeof raw.setAt === 'string' ? raw.setAt : null };
  }

  private keepUnreadable(path: string): void {
    this.unreadable.add(path);
    this.options.log(`저장 파일을 읽지 못해 원본을 지키려고 바꾸기를 막았어 · ${path}`);
  }

  private assertReadable(path: string): void {
    if (this.unreadable.has(path)) throw new StoredFileUnreadableError(path);
  }

  /** Remote status password fields exclude the verifier. */
  private passwordStatus(): RemoteStatus['password'] {
    return { set: this.access.hash !== null, setAt: this.access.setAt, applied: !this.door || this.applied >= this.access.generation };
  }

  private readSettings(): RemoteSettings {
    const base = defaultSettings();
    try {
      const raw = readStoredJson(this.settingsPath()) as Partial<RemoteSettings> | undefined;
      // Create initial settings when absent to keep the PC ID stable.
      if (raw === undefined) { writeJson(this.settingsPath(), base); return base; }
      // A damaged PC ID would be replaced with a new one on the next save.
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.hostId !== undefined && (typeof raw.hostId !== 'string' || !raw.hostId))) throw new StoredFileUnreadableError(this.settingsPath());
      // Read ssh only when explicit. Filter incompatible web origins individually to preserve valid origins for this mode.
      const via = raw.cloudflare?.via === 'cloudflare' || raw.cloudflare?.via === 'proxy' || raw.cloudflare?.via === 'ssh' ? raw.cloudflare.via : undefined;
      const sshHttp = raw.cloudflare?.enabled === true && via === 'ssh';
      const explicit = Array.isArray(raw.web?.bindings) ? normalizeStoredWebBindings(webBindingsForMode(raw.web.bindings, sshHttp), app.isPackaged, sshHttp) : null;
      const read: RemoteSettings = {
        enabled: raw.enabled === true,
        hostId: typeof raw.hostId === 'string' && raw.hostId ? raw.hostId : base.hostId,
        hostName: typeof raw.hostName === 'string' && raw.hostName.trim() ? raw.hostName.trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : base.hostName,
        tailscale: { enabled: raw.tailscale?.enabled !== false, port: validPort(raw.tailscale?.port, DEFAULT_TAILSCALE_PORT),
          ...(isValidServePort(raw.tailscale?.servePort) ? { servePort: Number(raw.tailscale?.servePort) } : {}) },
        cloudflare: { enabled: raw.cloudflare?.enabled === true, port: validPort(raw.cloudflare?.port, DEFAULT_CLOUDFLARE_PORT),
          // Discard legacy team name and AUD on read so the next save removes them.
          // Preserve via independently of address lists and default it to cloudflare.
          ...(via ? { via } : {}),
        },
        addresses: Array.isArray(raw.addresses) ? this.loadAddresses(raw.addresses) : [],
        screen: { enabled: raw.screen?.enabled === true },
        host: { preventSleep: raw.host?.preventSleep !== false },
        push: { enabled: raw.push?.enabled !== false },
        // Absence means enabled, so retain only explicit disablement.
        ...(raw.outsideFiles === false ? { outsideFiles: false } : {}),
        // Read web origin counters alongside bindings.
        ...(raw.web ? { web: { ...(explicit?.ok && explicit.bindings.length ? { bindings: explicit.bindings } : {}),
          ...(raw.web.originSeq !== undefined ? { originSeq: raw.web.originSeq } : {}), ...(raw.web.originIds ? { originIds: raw.web.originIds } : {}) } } : {}),
      };
      // Preserve IDs and counters during normalization. Assign IDs only to valid unnumbered origins and persist them across restarts.
      const numbered = JSON.parse(processes().serverNumber(JSON.stringify(read), app.isPackaged, '{}')) as RemoteSettings;
      effectiveWebOrigins(numbered, app.isPackaged); // Throws on an address the URL parser refuses.
      if (JSON.stringify(numbered.web?.originIds ?? null) !== JSON.stringify(raw.web?.originIds ?? null) || numbered.web?.originSeq !== raw.web?.originSeq) {
        try { writeJson(this.settingsPath(), numbered); } catch (error) {
          // If new IDs cannot be saved, return unnumbered origins to prevent web registration with IDs and counters that could diverge on restart.
          // Existing phone and installed guest paths ignore these IDs and remain available.
          this.options.log(`설정을 저장하지 못해 웹 접속을 열 수 없어 · ${error instanceof Error ? error.message : String(error)}`);
          return read;
        }
      }
      return numbered;
    } catch {
      // Run with defaults in memory only. Writing them would replace the PC ID and addresses.
      this.keepUnreadable(this.settingsPath());
      return base;
    }
  }

  /** Normalize route addresses with the save function. Log and skip addresses that would fail validation on save. */
  private loadAddresses(list: unknown[]): string[] {
    const kept: string[] = [];
    for (const item of list) {
      const origin = typeof item === 'string' ? channelOrigin(item) : null;
      if (origin) kept.push(origin);
      else this.options.log(`통로 주소 규칙에 맞지 않아 불러오지 않았어 · ${String(item).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}`);
    }
    return kept.slice(0, MAX_ADDRESSES);
  }

  private offStatus(problem: (() => string) | null): RemoteStatus {
    const path = this.settingsPath();
    const shown = problem ?? (this.unreadable.has(path) ? () => new StoredFileUnreadableError(path).message : null);
    this.offProblem = shown;
    return { state: 'off', problem: shown ? shown() : null, settings: this.settings,
      devices: [], listening: { tailscale: null, cloudflare: null }, pairing: null, controlLocked: this.controlLocked, blocked: null,
      screen: { viewer: null, screenPermission: 'unknown', inputPermission: false }, host: this.options.hostEnvironment(this.settings.host.preventSleep), lastAccess: null,
      password: this.passwordStatus() };
  }

  get status(): RemoteStatus { return this.lastStatus; }
  get hostId(): string { return this.settings.hostId; }

  /** Automatically start the door on launch if previously enabled. */
  async startIfEnabled(): Promise<void> {
    if (!this.settings.enabled) return;
    await this.start().catch(error => {
      this.options.log(`원격 문을 켜지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
      // Regenerate app messages but preserve original OS and Electron text from the event.
      const raw = error instanceof Error ? error.message : String(error);
      const reasonText = error instanceof HostTextError ? error.text : () => raw;
      this.setStatus(this.offStatus(() => t('desktopRemote.host.doorStartFailed', { reason: reasonText() })));
    });
  }

  private start(): Promise<void> {
    if (this.door) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      this.setStatus({ ...this.offStatus(null), state: 'starting' });
      const doorEnv: NodeJS.ProcessEnv = { ...process.env, LAIR_NEXT_PACKAGED: app.isPackaged ? '1' : '0' };
      if (app.isPackaged) delete doorEnv.LAIR_NEXT_TEST_REGISTRY_WRITE_DELAY_MS;
      const door = utilityProcess.fork(join(__dirname, '../remote/index.cjs'), [], { stdio: 'pipe', serviceName: 'Lair Remote Door', env: doorEnv });
      this.readyAt = 0;
      this.door = door;
      door.stdout?.on('data', chunk => this.options.log(`원격 문 · ${String(chunk).trim()}`));
      door.stderr?.on('data', chunk => this.options.log(`원격 문 오류 · ${String(chunk).trim()}`));
      const deadline = setTimeout(() => reject(new HostTextError(() => t('desktopRemote.host.doorNotReady'))), 30000);
      door.on('message', (message: DoorOutbound) => {
        if (this.door !== door) return;
        if (message.kind === 'ready') {
          clearTimeout(deadline); this.readyAt = Date.now();
          // The door applied the init generation at startup. Later changes receive separate acknowledgments.
          this.applied = Math.max(this.applied, this.initGeneration);
          this.setStatus(message.status); resolve(); this.options.onReady(message.doorInstanceId);
          // Resend unfinished identity removals from the previous run.
          return;
        }
        this.onDoorMessage(message);
      });
      door.on('exit', code => {
        clearTimeout(deadline);
        if (this.door === door) { this.door = null; this.applied = 0; this.options.onDoorExit(); this.appCommandSink?.gone(); this.chromeSink?.gone(); }
        for (const [id, item] of this.pending) { clearTimeout(item.timer); item.reject(new Error(t('desktopRemote.host.doorEnded'))); this.pending.delete(id); }
        // Resolve pending password mutations as unapplied. The next init supplies the latest generation.
        for (const waiter of this.passwordWaiters.splice(0)) waiter.done(false);
        this.options.log(`원격 문 끝남 · ${code}`);
        const unexpected = this.settings.enabled && !this.stopping;
        if (unexpected) {
          // Automatically restart stopped doors so unattended hosts remain reachable.
          if (this.readyAt && Date.now() - this.readyAt > 60_000) this.reviveDelay = 2000;
          const delay = this.reviveDelay;
          this.reviveDelay = Math.min(this.reviveDelay * 2, 60_000);
          this.setStatus(this.offStatus(() => t('desktopRemote.host.doorStopped', { code, seconds: Math.round(delay / 1000) })));
          if (this.reviveTimer) clearTimeout(this.reviveTimer);
          this.reviveTimer = setTimeout(() => {
            this.reviveTimer = null;
            if (!this.settings.enabled || this.door) return;
            this.options.log('원격 문을 다시 켜');
            void this.start().catch(error => {
              this.options.log(`원격 문을 다시 켜지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
            });
          }, delay);
        } else this.setStatus(this.offStatus(null));
        reject(new HostTextError(() => t('desktopRemote.host.doorEndedEarly', { code })));
      });
      // Include the latest saved generation at startup. The sole main process writer updates memory only after successful writes.
      this.initGeneration = this.access.generation;
      const init: DoorInbound = { kind: 'init', dataDir: this.options.dataDirectory, settings: this.settings,
        appVersion: app.getVersion(), appBuild: this.options.appBuild, hostOs: process.platform, packaged: app.isPackaged, transition: this.transition,
        appPorts: appOwnPorts(),
        password: { generation: this.access.generation, hash: this.access.hash } };
      // In SSH mode include the user, LAN address and host key for connection links in init. Omit the field on collection failure.
      const collected = sshHttpMode(this.settings) && this.options.sshLinkInfo ? this.options.sshLinkInfo().catch(() => null) : Promise.resolve(null);
      void collected.then(ssh => { if (this.door === door) door.postMessage(ssh ? { ...init, ssh } : init); });
    }).finally(() => { this.starting = null; });
    return this.starting;
  }

  private stop(): Promise<void> {
    if (this.reviveTimer) { clearTimeout(this.reviveTimer); this.reviveTimer = null; }
    const door = this.door;
    if (!door) return Promise.resolve();
    this.stopping = true;
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => { door.kill(); resolve(); }, 3000);
      door.once('exit', () => { clearTimeout(timer); resolve(); });
      door.postMessage({ kind: 'shutdown' } satisfies DoorInbound);
    }).finally(() => { this.stopping = false; });
  }

  async shutdown(): Promise<void> {
    await this.stop();
    // Stop remaining tailscale up children on app exit.
    await closeTailscaleUp();
  }

  ackDeviceAuth(revision: number, doorInstanceId: string): void {
    this.door?.postMessage({ kind: 'device-auth-ack', revision, doorInstanceId } satisfies DoorInbound);
  }

  private webLiveOk(ctx: RegistryAuthContext, deviceId: string, keyHash: string): boolean {
    const live = this.webLiveByDevice.get(deviceId);
    if (!live || live.revokedAt || live.registryEpoch !== ctx.registryEpoch || live.keyHash !== keyHash) return false;
    if (live.webCredential && Date.parse(live.webCredential.expiresAt) <= Date.now()) return false;
    return true;
  }

  private setStatus(status: RemoteStatus): void {
    const info = this.options.screenInfo();
    // Use the door's viewer information or the host's last known value while off.
    const viewer = this.door ? status.screen?.viewer ?? info.viewer : null;
    this.options.hostChanged({ doorOn: Boolean(this.door), viewing: Boolean(viewer), preventSleep: this.settings.host.preventSleep });
    // Regenerate off-state issues in the current language and discard the formatter outside that state.
    if (status.state !== 'off') this.offProblem = null;
    const next: RemoteStatus = { ...status, settings: this.settings, controlLocked: this.controlLocked,
      screen: { ...info, viewer: this.settings.screen.enabled ? viewer : null }, host: this.options.hostEnvironment(this.settings.host.preventSleep), password: this.passwordStatus(),
      };
    if (status.state === 'off' && this.offProblem) next.problem = this.offProblem();
    this.lastStatus = this.options.decorateStatus ? this.options.decorateStatus(next) : next;
    const warning = this.connectionWarning;
    if (warning && (this.controlLocked || !status.requests?.some(req => req.id === warning.id))) warning.controller.abort();
    this.options.onStatus(this.lastStatus);
  }

  /** Refresh host window settings when viewer or remote screen permissions change. */
  screenChanged(): void { this.setStatus(this.lastStatus); }

  private onDoorMessage(message: DoorOutbound): void {
    switch (message.kind) {
      case 'app-connection-closed': this.options.onAppConnectionClosed(message.connectionId); return;
      case 'app-command-sent': if (typeof message.id === 'string') this.appCommandSink?.sent(message.id, message.sent === true); return;
      // On Chrome tab connection close or congestion frame drop, chrome/remote.ts stops streaming or immediately acknowledges the extension.
      case 'chrome-closed': if (typeof message.connectionId === 'string') this.chromeSink?.closed(message.connectionId); return;
      case 'chrome-skipped':
        if (typeof message.connectionId === 'string' && typeof message.streamId === 'string' && typeof message.frameId === 'number') this.chromeSink?.skipped(message.connectionId, message.streamId, message.frameId);
        return;
      case 'reverse': {
        const door = this.door;
        const finish = (ok: boolean) => {
          if (door && door === this.door) door.postMessage({ kind: 'reverse-result', id: message.id, ok } satisfies DoorInbound);
        };
        if (!this.options.registerReverse) { finish(false); return; }
        void this.options.registerReverse({
          ...message.invite, deviceName: this.settings.hostName || hostname(),
        }).then(() => finish(true), () => finish(false));
        return;
      }
      case 'status': this.setStatus(message.status); return;
      case 'log': this.options.log(`원격 문 · ${message.line}`); return;
      case 'host-result': {
        const item = this.pending.get(message.id);
        if (!item) return;
        this.pending.delete(message.id);
        clearTimeout(item.timer);
        if (message.ok) item.resolve({ value: message.value });
        else item.reject(Object.assign(new Error(message.error ?? t('desktopRemote.host.doorRejected')), isWireText(message.i18n) ? { i18n: message.i18n } : {}));
        return;
      }
      // Send host OS notifications only for new device registration or remote access disabled by another device.
      case 'notify': {
        this.options.log(`원격 연결 · ${message.text}`);
        if (notificationsSupported()) {
          const notifyIcon = notificationIconPath();
          new Notification({ title: t('desktopRemote.host.notifyTitle'), body: message.text.slice(0, 180).replace(/[\uD800-\uDBFF]$/, ''), silent: false, ...(notifyIcon ? { icon: notifyIcon } : {}) }).show();
        }
        return;
      }
      case 'app-request-cancel': {
        const state = this.appRequestStates.get(message.id) ?? 'pending';
        const outcome = state === 'accepted' ? 'already-accepted' : 'cancelled';
        if (outcome === 'cancelled') this.appRequestStates.set(message.id, 'cancelled');
        this.door?.postMessage({ kind: 'app-request-cancel-outcome', id: message.id, doorInstanceId: message.doorInstanceId, outcome } satisfies DoorInbound);
        return;
      }
      case 'device-auth':
        this.webLiveByDevice.clear();
        for (const item of message.devices) this.webLiveByDevice.set(item.deviceId, item);
        this.options.onDeviceAuth?.(message.devices, message.doorInstanceId, message.revision);
        return;
      case 'app-request': {
        const { id, deviceId, deviceName, permission, channel, args, registryEpoch, doorInstanceId, requestInstanceId, keyHash, webTrusted } = message;
        const ctx: RegistryAuthContext = { registryEpoch, deviceId, keyHash, permission, ...(webTrusted ? { webTrusted: true } : {}) };
        if (webTrusted && !this.webLiveOk(ctx, deviceId, keyHash)) {
          this.replyApp(id, doorInstanceId, { ok: false, error:
            /* i18n-keep: Legacy UI fallback text. The response i18n key supplies localized text. */ '브라우저 자격이 아직 확인되지 않았어.', code: 'not-registered', i18n: wire('wireRemote.refuse.webCredentialPending') });
          return;
        }
        if (channel === WEB_CANVAS_GRANT_CHANNEL) {
          if (!webTrusted) {
            this.replyApp(id, doorInstanceId, { ok: false, error:
            /* i18n-keep: Legacy UI fallback text. The response i18n key supplies localized text. */ '웹 격리 읽기는 브라우저 경로만 써.', code: 'web-only', i18n: wire('wireRemote.refuse.webOnly') });
            return;
          }
          const canvasId = args[0];
          if (typeof canvasId !== 'string' || !/^[0-9a-f-]{36}$/i.test(canvasId)) {
            this.replyApp(id, doorInstanceId, { ok: false, error:
            /* i18n-keep: Legacy UI fallback text. The response i18n key supplies localized text. */ '캔버스 번호가 올바르지 않아.', code: 'invalid-args', i18n: wire('wireRemote.refuse.canvasIdInvalid') });
            return;
          }
        }
        // Replace true in the third dictation argument with an in-process partial result callback.
        if (channel === 'internal:dictation' && args[2] === true) args[2] = (text: string) => this.door?.postMessage({ kind: 'app-partial', id, doorInstanceId, text } satisfies DoorInbound);
        const request: AppRequestFromDoor = { id, deviceId, deviceName, permission, deviceKind: message.deviceKind === 'phone' ? 'phone' : 'desktop', channel, args,
          registryEpoch, doorInstanceId, requestInstanceId, ctx, ...(typeof message.connectionId === 'string' ? { connectionId: message.connectionId } : {}), ...(message.tempVisible === true ? { tempVisible: true as const } : {}) };
        this.appRequestStates.set(id, 'pending');
        const accept = () => { this.acceptAppRequest(id, doorInstanceId); };
        void this.options.onAppRequest(request, accept).then(
          value => this.replyApp(id, doorInstanceId, { ok: true, value }),
          error => {
            const code = (error as { code?: unknown })?.code;
            const text = error instanceof Error ? error.message : String(error);
            if (typeof code === 'string' && /^(E[A-Z0-9]{2,20}|ERR_[A-Z0-9_]{2,60})$/.test(code)) this.options.log(`원격 요청 운영체제 오류 · ${channel} · ${code} · ${text}`);
            this.replyApp(id, doorInstanceId, { ok: false, error: text, code: typeof code === 'string' ? code : undefined, detail: (error as { detail?: unknown })?.detail, i18n: wireOf(error) });
          });
        return;
      }
      case 'registry-reset-barrier': {
        const { kind: _kind, ...request } = message;
        const { barrierId, doorInstanceId } = request;
        const ok = this.options.onRegistryResetBarrier?.(request) ?? true;
        if (ok) this.door?.postMessage({ kind: 'registry-reset-barrier-done', barrierId, doorInstanceId } satisfies DoorInbound);
        return;
      }
      case 'registry-epoch-cleanup': {
        const { kind: _kind, ...request } = message;
        const run = this.options.onRegistryEpochCleanup?.(request) ?? Promise.resolve(true);
        const { doorInstanceId } = request;
        void run.then(
          ok => this.door?.postMessage({ kind: 'registry-epoch-cleanup-done', cleanupId: request.cleanupId, epoch: request.epoch, ok, doorInstanceId } satisfies DoorInbound),
          () => this.door?.postMessage({ kind: 'registry-epoch-cleanup-done', cleanupId: request.cleanupId, epoch: request.epoch, ok: false, doorInstanceId } satisfies DoorInbound));
        return;
      }
      case 'device-gone': this.options.onDeviceGone(message.deviceId, message.registryEpoch, message.doorInstanceId); return;
      case 'password-applied': {
        this.applied = Math.max(this.applied, message.current);
        this.passwordWaiters = this.passwordWaiters.filter(waiter => { if (waiter.generation > this.applied) return true; waiter.done(true); return false; });
        this.setStatus(this.lastStatus);
        return;
      }
      case 'remote-notice': this.options.onRemoteNotice?.(message.text); return;
      case 'disable-requested': void this.handle({ kind: 'disable' }, typeof message.deviceId === 'string' ? { kind: 'device', deviceId: message.deviceId } : undefined).catch(() => undefined); return;
      case 'screen-open': case 'screen-close': case 'screen-command': case 'screen-port-broken': this.options.onScreen(message); return;
    }
  }

  private hostCall(request: HostOp, by: RemoteHostBy = { kind: 'window' }): Promise<{ value?: unknown }> {
    const door = this.door;
    if (!door) return Promise.reject(new Error(t('desktopRemote.host.doorOff')));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(t('desktopRemote.host.doorSlow'))); }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      door.postMessage({ kind: 'host', id, request, ...(by.kind === 'device' ? { deviceId: by.deviceId } : {}) } satisfies DoorInbound);
    });
  }

  /** The main process connects this screen command delivery and door exit sink to pending screen commands. */
  setAppCommandSink(sink: { sent(id: string, sent: boolean): void; gone(): void } | null): void { this.appCommandSink = sink; }

  /** Ask the door to send an AI screen command only to the requesting connection. Report missing doors immediately. Delivery results arrive via sink.sent. */
  sendAppCommand(id: string, call: unknown, target: { deviceId: string; connectionId: string; doorInstanceId: string }): void {
    if (!this.door) { this.appCommandSink?.sent(id, false); return; }
    this.door.postMessage({ kind: 'app-command', id, deviceId: target.deviceId, connectionId: target.connectionId, doorInstanceId: target.doorInstanceId, call } satisfies DoorInbound);
  }

  /** Single sink for Chrome tab disconnects, frame drops and door termination (chrome/remote.ts). */
  setChromeSink(sink: ChromeRemoteSink | null): void { this.chromeSink = sink; }

  /** Ask the door to forward a Chrome tab event to one web connection. Report it closed if the door is absent. */
  sendChrome(target: { connectionId: string; doorInstanceId: string }, channel: string, payload: unknown, frame?: { streamId: string; frameId: number }): void {
    if (!this.door) { this.chromeSink?.closed(target.connectionId); return; }
    this.door.postMessage({ kind: 'chrome-send', connectionId: target.connectionId, doorInstanceId: target.doorInstanceId, channel, payload, ...(frame ? { frame } : {}) } satisfies DoorInbound);
  }

  /** Notify guests, broadcasting to all connected guests when deviceId is absent. */
  sendAppEvent(channel: string, args: unknown[], deviceId?: string, exceptDeviceId?: string, tempOnly?: { altArgs?: unknown[] }): void {
    // Send tempOnly conversation events only to eligible connections. Send altArgs to other connections when provided.
    this.door?.postMessage({ kind: 'app-event', channel, args, deviceId, exceptDeviceId, ...(tempOnly ? { tempOnly } : {}) } satisfies DoorInbound);
  }

  private replyApp(id: string, doorInstanceId: string, body: { ok: boolean; value?: unknown; error?: string; code?: string; detail?: unknown; i18n?: WireText }): void {
    this.appRequestStates.delete(id);
    this.door?.postMessage({ kind: 'app-reply', id, doorInstanceId, ...body } satisfies DoorInbound);
  }

  /** Call once immediately before side effects. Reject canceled requests and mark others accepted. */
  private acceptAppRequest(id: string, doorInstanceId: string): void {
    const state = this.appRequestStates.get(id) ?? 'pending';
    if (state === 'cancelled') {
      const error = new Error(t('desktopRemote.host.requestCancelled')) as Error & { code?: string };
      error.code = 'rejected';
      throw error;
    }
    if (state === 'accepted') return;
    this.appRequestStates.set(id, 'accepted');
    this.door?.postMessage({ kind: 'app-host-accepted', id, doorInstanceId } satisfies DoorInbound);
  }

  /** Pass the terminal child channel to the remote door. Return false if the door is absent. */
  sendTerminalPort(port: MessagePortMain): boolean {
    if (!this.door) return false;
    this.door.postMessage({ kind: 'terminal-port' } satisfies DoorInbound, [port]);
    return true;
  }

  /** Connect the read channel once from whichever side becomes ready last. */
  connectBackend(backend: UtilityProcess): void {
    if (!this.door || !this.readyAt) return;
    const { port1, port2 } = new MessageChannelMain();
    try {
      backend.postMessage({ kind: 'door-port' }, [port1]);
      this.door.postMessage({ kind: 'backend-port' } satisfies DoorInbound, [port2]);
    } catch (error) {
      port1.close();
      port2.close();
      this.options.log(`실행부 읽기 연결 실패 · ${String(error)}`);
    }
  }

  /** Pass the remote screen capture window channel to the door. Return false if absent. */
  sendScreenPort(port: MessagePortMain): boolean {
    if (!this.door) return false;
    this.door.postMessage({ kind: 'screen-port' } satisfies DoorInbound, [port]);
    return true;
  }

  /** Send remote screen state, cursor and clipboard to the door. */
  sendScreen(message: ScreenDoorIn): void { this.door?.postMessage(message satisfies DoorInbound); }

  get screenEnabled(): boolean { return this.settings.screen.enabled; }

  /** Allow remote devices to open files outside the workspace by default when the field is absent. */
  get outsideFilesEnabled(): boolean { return this.settings.outsideFiles !== false; }

  /** Block host window credential changes during remote screen control. */
  setControlLocked(locked: boolean): void {
    // Queue clearing of the app-copied password on lock.
    // The screen waits for clipboardSettled before allowing the first frame or input.
    if (locked) void this.clipboardStep(async () => {
      await this.clearCopied();
      this.options.log('원격 화면 잠금 · 예약한 클립보드 비우기가 끝났어.');
    });
    this.controlLocked = locked;
    this.door?.postMessage({ kind: 'control-lock', locked } satisfies DoorInbound);
    this.setStatus(this.lastStatus);
  }

  /** Tell the door to block remote terminal input during restart or restore preparation. Preserve the state through init on door restart. */
  setTransition(on: boolean): void {
    this.transition = on;
    this.door?.postMessage({ kind: 'transition', on } satisfies DoorInbound);
  }

  /**
   * Route all saves here. Continue IDs and counters from disk, write first and update this.settings only after success.
   * On failure preserve runtime state and throw to prevent unsaved IDs enabling web registration.
   */
  private saveSettings(candidate: RemoteSettings): void {
    this.assertReadable(this.settingsPath());
    const saved = readStoredJson(this.settingsPath()) as Partial<RemoteSettings> | undefined;
    const numbered = JSON.parse(processes().serverNumber(JSON.stringify(candidate), app.isPackaged, JSON.stringify(saved?.web ?? {}))) as RemoteSettings;
    effectiveWebOrigins(numbered, app.isPackaged); // Throws on an address the URL parser refuses.
    try { writeJson(this.settingsPath(), numbered); }
    catch (error) {
      this.options.log(`원격 설정을 저장하지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
      throw new Error(t('desktopRemote.host.saveSettingsFailed'));
    }
    this.settings = numbered;
  }

  /** Append a clipboard operation even if the previous one failed. */
  private clipboardStep(step: () => Promise<void>): Promise<void> {
    const next = this.clipboardTurn.then(step, step);
    this.clipboardTurn = next.catch(() => undefined);
    return next;
  }

  /** Remote clipboard reads wait for pending password copies and the clear queued at lock. */
  clipboardSettled(): Promise<void> { return this.clipboardTurn; }

  /** Clear only the app-copied password if still present. Preserve subsequent user copies. */
  private async clearCopied(): Promise<void> {
    const copied = this.copied;
    if (!copied) return;
    clearTimeout(copied.timer);
    this.copied = null;
    try { if (sameAccessHash(accessPasswordHash(await clipboard.readText()), copied.hash)) clipboard.clear(); }
    catch (error) { this.options.log(`복사한 접속 암호를 비우지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Send the saved generation and await acknowledgment for 5 seconds. Return true immediately if off because startup delivers it. */
  private pushPassword(): Promise<boolean> {
    const door = this.door;
    if (!door) return Promise.resolve(true);
    const { generation, hash } = this.access;
    door.postMessage({ kind: 'password', generation, hash } satisfies DoorInbound);
    return new Promise(resolve => {
      const waiter = { generation, done: (ok: boolean) => { clearTimeout(timer); resolve(ok); } };
      const timer = setTimeout(() => { this.passwordWaiters = this.passwordWaiters.filter(item => item !== waiter); resolve(false); }, 5000);
      this.passwordWaiters.push(waiter);
    });
  }

  /**
   * Serialize password creation and deletion. Save the next generation first and leave everything unchanged on failure.
   * Only then update memory, notify the door and await acknowledgment. Keep open connections alive without restarting.
   */
  private changePassword(op: 'new' | 'clear'): Promise<RemoteHostResult> {
    const task = async (): Promise<RemoteHostResult> => {
      if (this.controlLocked) throw new Error(t('desktopRemote.host.lockedChange'));
      const plain = op === 'new' ? newAccessPassword() : null;
      this.assertReadable(this.accessPath());
      const next: AccessPasswordFile = { version: 1, generation: this.access.generation + 1, hash: plain ? accessPasswordHash(plain) : null, setAt: plain ? new Date().toISOString() : null };
      try { writeJson(this.accessPath(), next); }
      catch (error) {
        this.options.log(`접속 암호를 저장하지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
        throw new Error(t('desktopRemote.host.savePasswordFailed'));
      }
      this.access = next;
      // Clear any copied old password because it is now invalid.
      void this.clipboardStep(() => this.clearCopied());
      // Wait 5 seconds for acknowledgment. Without it status.password.applied stays false and both operations report pending application.
      await this.pushPassword();
      this.setStatus(this.lastStatus);
      return { status: this.lastStatus, ...(plain ? { password: groupAccessPassword(plain) } : {}) };
    };
    const run = this.passwordLine.then(task, task);
    this.passwordLine = run.catch(() => undefined);
    return run;
  }

  async handle(action: RemoteHostAction, by: RemoteHostBy = { kind: 'window' }, signal?: AbortSignal): Promise<RemoteHostResult & { answerCancelled?: true }> {
    switch (action.kind) {
      case 'nearby': {
        const [nearby, ssh] = await Promise.all([nearbyComputers(action.locator), action.locator ? [] : sshCandidates()]);
        const tailscaleSsh = action.locator ? [] : nearby.map(peer => ({ host: new URL(peer.address).hostname, port: 22, user: '' }));
        return {
          status: this.lastStatus,
          nearby: nearby.filter(peer => peer.hostId && peer.hostId !== this.settings.hostId),
          sshCandidates: [...ssh, ...tailscaleSsh],
        };
      }
      case 'status':
        await this.options.readLoginSwitch();
        this.setStatus(this.lastStatus);
        return { status: this.lastStatus };
      case 'password': return this.changePassword(action.op === 'clear' ? 'clear' : 'new');
      case 'password-copy': {
        // Write only after the main process checks lock and generation. Lock before the first frame to reject subsequent copies.
        if (this.controlLocked) throw new Error(t('desktopRemote.host.lockedCopy'));
        const text = typeof action.text === 'string' ? action.text : '';
        const hash = accessPasswordHash(text);
        if (!this.access.hash || !sameAccessHash(hash, this.access.hash)) throw new Error(t('desktopRemote.host.notCurrentPassword'));
        await this.clipboardStep(async () => {
          // Recheck when dequeued to prevent writing after an earlier lock-triggered clear.
          if (this.controlLocked) throw new Error(t('desktopRemote.host.lockedCopy'));
          if (this.copied) clearTimeout(this.copied.timer);
          this.copied = { hash, timer: setTimeout(() => { void this.clipboardStep(() => this.clearCopied()); }, 120_000) };
          await clipboard.writeText(groupAccessPassword(text));
        });
        return { status: this.lastStatus };
      }
      case 'suggest': return { status: this.lastStatus, suggest: await tailscaleSuggest(this.settings.tailscale.port) };
      case 'tailscale-serve-state': return { status: this.lastStatus, tailscaleServe: await readTailscaleServe(this.settings.tailscale.port, this.serveReadOptions()) };
      case 'tailscale-serve': {
        if (this.controlLocked) throw new Error(t('desktopRemote.host.lockedChange'));
        const served = await runTailscaleServe({
          request: { on: action.on === true, servePort: action.servePort, force: action.force === true },
          receivePort: this.settings.tailscale.port,
          markerPath: this.serveMarkerPath(),
          maxAddresses: MAX_ADDRESSES,
          current: () => ({ addresses: this.settings.addresses, tailscaleEnabled: this.settings.tailscale.enabled, servePort: this.settings.tailscale.servePort, bindings: this.settings.web?.bindings }),
          // Call save-settings once for validation and atomic persistence so the door restarts only once.
          save: async settings => { await this.handle({ kind: 'save-settings', settings }, by); },
        });
        return { status: this.lastStatus, tailscaleServe: served };
      }
      case 'tailscale-up': {
        if (this.controlLocked) throw new Error(t('desktopRemote.host.lockedChange'));
        return { status: this.lastStatus, tailscaleUp: await tailscaleUp() };
      }
      case 'check': {
        // Share one in-flight readiness check among concurrent callers.
        this.checking ??= runRemoteCheck(this.settings).finally(() => { this.checking = null; });
        return { status: this.lastStatus, check: await this.checking };
      }
      case 'enable': {
        if (this.controlLocked) throw new Error(t('desktopRemote.host.lockedChange'));
        this.saveSettings({ ...this.settings, enabled: true });
        await this.start();
        return { status: this.lastStatus };
      }
      case 'disable': {
        this.saveSettings({ ...this.settings, enabled: false });
        await this.stop();
        this.setStatus(this.offStatus(null));
        return { status: this.lastStatus };
      }
      case 'save-settings': {
        if (this.controlLocked) throw new Error(t('desktopRemote.host.lockedChange'));
        const next = action.settings;
        // For saves specifying ports, verify live app-owned Tailscale sharing before reading settings to avoid overwriting concurrent saves with stale values.
        // Ignore stale ownership markers when this device lacks an active app-owned share, such as after device or account changes.
        const portsSent = next.tailscale?.port !== undefined || next.tailscale?.servePort !== undefined;
        const openMark = portsSent ? await readOwnedMark(this.serveMarkerPath()) : null;
        const openNow = openMark ? await readTailscaleServe(this.settings.tailscale.port, this.serveReadOptions()) : null;
        const portsLocked = openMark !== null && openNow?.phase === 'on' && openNow.owned === true;
        const origins = next.addresses?.map(item => item.trim()).filter(Boolean).map(channelOrigin);
        // Phones reject the whole registration QR if any address contains a path or query or uses an IP.
        if (origins?.some(item => item === null)) throw new Error(t('desktopRemote.host.tunnelAddress'));
        const addresses = origins as string[] | undefined;
        // Reject excess addresses explicitly because silent truncation makes the UI clear drafts as if saved.
        if (addresses && addresses.length > MAX_ADDRESSES) throw new Error(t('desktopRemote.host.tooManyAddresses'));
        const tailscalePort = validPort(next.tailscale?.port ?? this.settings.tailscale.port, this.settings.tailscale.port);
        const cloudflarePort = validPort(next.cloudflare?.port ?? this.settings.cloudflare.port, this.settings.cloudflare.port);
        // Accept integer servePort values from 1 to 65535. Preserve the current value when omitted.
        if (next.tailscale?.servePort !== undefined && !isValidServePort(next.tailscale.servePort)) throw new Error(t('desktopRemote.tsServe.invalidPort'));
        const servePort = next.tailscale?.servePort ?? this.settings.tailscale.servePort;
        if (next.tailscale?.servePort === TAILSCALE_CANVAS_SERVE_PORT) throw new Error(t('desktopRemote.tsServe.canvasPortReserved', { port: TAILSCALE_CANVAS_SERVE_PORT }));
        // Block share and listener port changes while an app-owned Tailscale share references current values.
        // Allow alignment with the ownership marker after a successful port move because the live port already matches.
        if (portsLocked && openMark) {
          const serveChanged = servePort !== undefined && servePort !== (this.settings.tailscale.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT) && servePort !== openMark.servePort;
          if (serveChanged || tailscalePort !== this.settings.tailscale.port) throw new Error(t('desktopRemote.tsServe.lockedWhileOpen'));
        }
        // Resolve the resulting via and enabled settings first. SSH web origins require the external route enabled with via set to ssh.
        const nextVia = next.cloudflare?.via === 'cloudflare' || next.cloudflare?.via === 'proxy' || next.cloudflare?.via === 'ssh' ? next.cloudflare.via : this.settings.cloudflare.via;
        const sshHttp = (next.cloudflare?.enabled ?? this.settings.cloudflare.enabled) === true && nextVia === 'ssh';
        // When web origins are omitted, remove only existing entries incompatible with the new mode. Validate explicit submissions unchanged.
        const existingBindings = this.settings.web?.bindings;
        const modeBindings: unknown[] | undefined = Array.isArray(next.web?.bindings) ? next.web.bindings : existingBindings ? webBindingsForMode(existingBindings, sshHttp) : undefined;
        const resolved = resolveWebBindings(modeBindings, addresses ?? this.settings.addresses, tailscalePort, cloudflarePort, app.isPackaged, sshHttp);
        if (!resolved.ok) throw new Error(t.plain(resolved.problemKey) ?? resolved.problem);
        const modeChanged = !Array.isArray(next.web?.bindings) && existingBindings !== undefined && modeBindings?.length !== existingBindings.length;
        const explicit = Array.isArray(next.web?.bindings) || modeChanged ? normalizeStoredWebBindings(modeBindings, app.isPackaged, sshHttp) : null;
        if (explicit && !explicit.ok) throw new Error(t.plain(explicit.problemKey) ?? explicit.problem);
        // Store false when external viewing is disabled and omit the field when enabled.
        const { outsideFiles: _kept, ...settingsWithoutOutside } = this.settings;
        const outsideFiles = typeof next.outsideFiles === 'boolean' ? next.outsideFiles : _kept !== false;
        const candidate: RemoteSettings = {
          ...settingsWithoutOutside,
          ...(outsideFiles ? {} : { outsideFiles: false }),
          hostName: typeof next.hostName === 'string' && next.hostName.trim() ? next.hostName.trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : this.settings.hostName,
          tailscale: { enabled: next.tailscale?.enabled ?? this.settings.tailscale.enabled, port: tailscalePort, ...(servePort !== undefined ? { servePort } : {}) },
          // Preserve via independently of the address list unless explicitly supplied.
          cloudflare: { enabled: next.cloudflare?.enabled ?? this.settings.cloudflare.enabled, port: cloudflarePort,
            ...(nextVia ? { via: nextVia } : {}) },
          addresses: addresses ?? this.settings.addresses,
          // Preserve the ID counter across explicit web origin changes.
          // Omission preserves existing entries. An empty array clears explicit origins while retaining the counter.
          ...(explicit?.ok && explicit.bindings.length ? { web: { ...this.settings.web, bindings: explicit.bindings } }
            : explicit?.ok && this.settings.web ? { web: Object.fromEntries(Object.entries(this.settings.web).filter(([key]) => key !== 'bindings')) } : {}),
        };
        if (candidate.tailscale.enabled && candidate.cloudflare.enabled && candidate.tailscale.port === candidate.cloudflare.port) {
          throw new Error(t('desktopRemote.host.portsSeparate'));
        }
        // Preserve connections and registration codes by skipping restart on unchanged normalized settings including origin IDs. Restart on rename to update connected windows.
        const before = JSON.stringify(this.settings);
        this.saveSettings(candidate);
        if (this.door) {
          if (JSON.stringify(this.settings) !== before) {
            await this.stop();
            await this.start();
          }
        } else this.setStatus(this.offStatus(null));
        return { status: this.lastStatus };
      }
      case 'screen': {
        // Enabling cannot occur under control because the lock requires a viewer. Disabling is always allowed.
        this.saveSettings({ ...this.settings, screen: { enabled: action.enabled === true } });
        this.door?.postMessage({ kind: 'settings', settings: this.settings } satisfies DoorInbound);
        this.setStatus(this.lastStatus);
        return { status: this.lastStatus };
      }
      case 'screen-permission': {
        await this.options.openScreenPermission(action.which === 'input' ? 'input' : 'screen');
        this.setStatus(this.lastStatus);
        return { status: this.lastStatus };
      }
      case 'screen-kick': {
        this.door?.postMessage({ kind: 'screen-kick', message:
            /* i18n-keep: Legacy UI fallback text. The message i18n key supplies localized text. */ '연결한 컴퓨터 앞에서 원격 화면을 끊었어.', i18n: wire('wireRemote.screen.kickedByHost') });
        return { status: this.lastStatus };
      }
      case 'host-options': {
        // Unattended host settings use OS login startup state (LaunchAgent or login item) as authoritative.
        if (typeof action.preventSleep === 'boolean') this.saveSettings({ ...this.settings, host: { preventSleep: action.preventSleep } });
        // Toggle all phone notifications by forwarding settings without restarting the door.
        if (typeof action.pushEnabled === 'boolean') {
          this.saveSettings({ ...this.settings, push: { enabled: action.pushEnabled } });
          this.door?.postMessage({ kind: 'settings', settings: this.settings } satisfies DoorInbound);
        }
        if (typeof action.openAtLogin === 'boolean') await this.options.setOpenAtLogin(action.openAtLogin);
        this.setStatus(this.lastStatus);
        return { status: this.lastStatus };
      }
      case 'host': {
        const op = action.request;
        if (op.op === 'pairing-code' && sshHttpMode(this.settings) && this.options.sshLinkInfo) {
          const door = this.door;
          const ssh = await this.options.sshLinkInfo().catch(() => null);
          if (door && door === this.door) door.postMessage({ kind: 'ssh-link', ssh } satisfies DoorInbound);
        }
        // Shared by settings and app.remote-answer. Only requests from devices with different accounts enter the pending list.
        let result;
        if (op.op === 'answer-connection' && op.allow === true) {
          const req = this.lastStatus.requests?.find(item => item.id === op.id);
          if (!req || by.kind !== 'window' || this.controlLocked || this.connectionWarning || signal?.aborted) {
            return { status: this.lastStatus, answerCancelled: true };
          }
          const controller = new AbortController();
          const warningSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
          this.connectionWarning = { id: op.id, controller };
          try {
            const answer = await ownedMessageBox({
              type: 'warning',
              message: req.name,
              detail: `${req.login}\n\n${t('desktopRemote.host.otherWarning')}`,
              buttons: [t('desktopRemote.host.allow'), t('desktopRemote.mode.cancel')],
              defaultId: 1, cancelId: 1, signal: warningSignal,
            });
            if (answer.response !== 0 || warningSignal.aborted) return { status: this.lastStatus, answerCancelled: true };
            result = await this.hostCall(op, by);
          } finally {
            this.connectionWarning = null;
          }
        } else {
          result = await this.hostCall(op, by);
        }
        if (op.op === 'answer-connection' && result.value === null) {
          return { status: this.lastStatus, answerCancelled: true };
        }
        const status = (result.value as RemoteStatus | undefined) ?? this.lastStatus;
        this.setStatus(status);
        return { status: this.lastStatus };
      }
      default: throw new Error(t('desktopRemote.host.notAllowed'));
    }
  }
}
