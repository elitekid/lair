/**
 * Manage Cloudflare accounts and tunnels.
 * Private <data>/remote/cloudflare/ (0700) holds home/.cloudflared/cert.pem, tunnel-<UUID>.json credentials, config.yml, nonsecret state.json and encrypted token.bin.
 * Keep certificates, credentials and tokens private (0600 files, 0700 directories) and out of results and state. Keep stderr, login URLs and apiToken in memory only. Log only codes.
 * Serialize create, delete, token storage and forget operations (busy). Block them during login. close() cleans up all children and timers.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  classifyCloudflaredFailure, cleanChildEnv, cleanDomain, configYaml, createArgs, deleteArgs, dnsListUrl, dnsRecordIsOurs, dnsRecordUrl,
  emptyCloudflareState, fqdnOf, isDomainName, isLoginUrl, isSubdomainLabel, isTunnelGone, loginArgs, parseCreateId, parseCredentialsTunnelId, parseDnsRecords,
  parseLoginUrl, parseOriginCert, parseRouteDns, parseTunnelToken, parseZoneName, readCloudflareState, routeDnsArgs, zoneUrl,
  type CloudflareState, type OriginCert,
} from '../../remote/cloudflare-route';
import type { RemoteCloudflareCode, RemoteCloudflareMode } from '../../remote/shared';
import { safeStorage } from '../secure-storage';
import { cloudflareDirOf, cloudflareHomeOf, netFetch, runCloudflared, type HttpFetch } from './cloudflared-bin';
import { readStoredJson, readStoredText, StoredFileUnreadableError } from '../../backend/stored-file';

export interface Outcome { ok: boolean; code: RemoteCloudflareCode | null }

/** Encrypted token storage via Electron safeStorage. available() returns false for unavailable storage or Linux basic_text. */
export interface SecretBox { available(): boolean; seal(text: string): Buffer; open(sealed: Buffer): string }

export const safeStorageBox: SecretBox = {
  available: () => {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
      return true;
    } catch { return false; }
  },
  seal: text => safeStorage.encryptString(text),
  open: sealed => safeStorage.decryptString(sealed),
};

export interface AccountStatus {
  mode: RemoteCloudflareMode | null;
  loggedIn: boolean;
  loginRunning: boolean;
  /** Last login failure (login-timeout, login-cancelled, login-failed, cert-invalid, etc.) or null after success or before any attempt. */
  loginCode: RemoteCloudflareCode | null;
  zone: string | null;
  hostname: string | null;
  tunnel: { id: string; name: string } | null;
  stage: 'none' | 'created' | 'routed';
  dnsOwned: boolean;
  desiredRunning: boolean;
  tokenSaved: boolean;
  pending: RemoteCloudflareCode | null;
}

export type RunPlan =
  | { ok: true; mode: 'named'; configPath: string; tunnelId: string }
  | { ok: true; mode: 'token'; token: string; tunnelId: string }
  | { ok: false; code: RemoteCloudflareCode };

export interface CloudflareAccountOptions {
  dataDirectory: string;
  /** Log only codes. Never pass stderr, URLs, tokens or apiToken. */
  log: (line: string) => void;
  /** Notify the UI of state changes. */
  changed: () => void;
  /** Reopen the login page in the default browser. */
  openExternal: (url: string) => Promise<void>;
  secrets?: SecretBox;
  fetchFn?: HttpFetch;
  baseEnv?: () => Readonly<Record<string, string | undefined>>;
}

export interface CloudflareAccount {
  init(): Promise<void>;
  status(): AccountStatus;
  state(): CloudflareState;
  /** With fresh, log in again using a temporary home and replace the existing certificate only after validating the new one. */
  startLogin(binaryPath: string, fresh?: boolean): Promise<Outcome>;
  reopenLogin(): Promise<Outcome>;
  cancelLogin(): Promise<void>;
  create(input: { binaryPath: string; subdomain: string; domain?: string; externalPort: number | null }): Promise<Outcome>;
  saveToken(input: { token: string; hostname: string }): Promise<Outcome>;
  /** Stop via stopRun first. For named tunnels remove owned DNS, tunnel and credentials. For token mode remove only the local token. */
  remove(input: { binaryPath: string | null; tunnelId: string; stopRun: () => Promise<void> }): Promise<Outcome>;
  forget(input: { stopRun: () => Promise<void> }): Promise<Outcome>;
  /** True only after a successful save. Failure leaves memory unchanged. */
  setDesired(value: boolean): Promise<boolean>;
  prepareRun(externalPort: number): Promise<RunPlan>;
  /** Stop login and pending calls, remove temporary directories and prevent further logins. */
  close(): Promise<void>;
}

const LOGIN_LIMIT_MS = 15 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 60_000;
const API_TIMEOUT_MS = 10_000;
const LOGIN_CAPTURE = 16 * 1024;
const LOGIN_EXIT_WAIT_MS = 3000;
const TOKEN_LIMIT = 4096;

const ok = (): Outcome => ({ ok: true, code: null });
const fail = (code: RemoteCloudflareCode): Outcome => ({ ok: false, code });

interface LoginRun {
  attempt: number;
  child: ChildProcess;
  tempHome: string;
  /** Login URL kept in memory only for reopening. */
  url: string | null;
  timer: NodeJS.Timeout;
  timedOut: boolean;
  settled: boolean;
  exited: Promise<void>;
}

type ApiResult = { ok: true; json: unknown } | { ok: false; code: 'permission' | 'network' | 'api-failed' };

export function createCloudflareAccount(options: CloudflareAccountOptions): CloudflareAccount {
  const { dataDirectory, log, changed } = options;
  const secrets = options.secrets ?? safeStorageBox;
  const fetchFn = options.fetchFn ?? netFetch;
  const baseEnv = options.baseEnv ?? ((): Readonly<Record<string, string | undefined>> => process.env);
  const dir = cloudflareDirOf(dataDirectory);
  const home = cloudflareHomeOf(dataDirectory);
  const certDir = join(home, '.cloudflared');
  const certPath = join(certDir, 'cert.pem');
  const statePath = join(dir, 'state.json');
  const configPath = join(dir, 'config.yml');
  const tokenPath = join(dir, 'token.bin');
  const credentialsPath = (tunnelId: string): string => join(dir, `tunnel-${tunnelId}.json`);

  const lifetime = new AbortController();
  let state: CloudflareState = emptyCloudflareState();
  /** state.json exists but could not be read. Refuse every change so the tunnel record and token are not replaced. */
  let unreadable = false;
  let certState: 'none' | 'ok' | 'invalid' = 'none';
  let tokenSaved = false;
  let loginCode: RemoteCloudflareCode | null = null;
  /** Keep reporting login in progress after the child exits until certificate transfer and state writes finish so the UI sees no transient failure. */
  let settling = false;
  let login: LoginRun | null = null;
  let attemptSeq = 0;
  let working = false;
  let closed = false;
  /** Starting login before spawning the child. */
  let starting = false;
  let writing: Promise<void> = Promise.resolve();
  /** Pending login startup and completion work that close waits for. */
  const inflight = new Set<Promise<unknown>>();

  function track<T>(task: Promise<T>): Promise<T> {
    inflight.add(task);
    const drop = (): void => { inflight.delete(task); };
    task.then(drop, drop);
    return task;
  }

  // ---- Files ----

  async function ensureDirs(): Promise<void> {
    for (const target of [dir, home, certDir]) {
      await mkdir(target, { recursive: true, mode: 0o700 });
      await chmod(target, 0o700).catch(() => undefined); // Windows lacks Unix permission bits.
    }
  }

  /** Write to a temporary file with mode 0600 and rename it. */
  async function writePrivate(path: string, data: string | Buffer): Promise<void> {
    const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(temp, data, { mode: 0o600 });
      await chmod(temp, 0o600).catch(() => undefined);
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  const removeQuiet = (path: string): Promise<void> => rm(path, { force: true }).catch(() => undefined);

  /** Update memory only after writing successfully. Return false on failure. */
  async function saveState(next: CloudflareState): Promise<boolean> {
    if (unreadable) return false;
    let saved = false;
    writing = writing.then(async () => {
      try {
        await ensureDirs();
        await writePrivate(statePath, JSON.stringify(next));
        state = next;
        saved = true;
      } catch { saved = false; }
    });
    await writing;
    if (saved) changed();
    return saved;
  }

  /**
   * Record completed Cloudflare operations such as tunnel creation, DNS creation and stopping. Retain them in memory even if writing fails
   * so retries, deletion and stopping in this run see the changes. Return whether the write succeeded.
   */
  async function remember(next: CloudflareState): Promise<boolean> {
    if (await saveState(next)) return true;
    state = next;
    changed();
    return false;
  }

  /** 'missing' only when there is no file. A read failure throws so no caller replaces or deletes the certificate. */
  async function readCert(): Promise<OriginCert | 'missing' | null> {
    const text = readStoredText(certPath);
    return text === undefined ? 'missing' : parseOriginCert(text);
  }

  /** Return false when the certificate file could not be read. */
  async function refreshCert(): Promise<boolean> {
    try {
      const cert = await readCert();
      certState = cert === 'missing' ? 'none' : cert ? 'ok' : 'invalid';
      return true;
    } catch {
      certState = 'invalid';
      return false;
    }
  }

  /** False only when there is no file. Other failures throw. */
  async function exists(path: string): Promise<boolean> {
    try { await stat(path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  // ---- Management API ----

  async function apiCall(method: 'GET' | 'DELETE', url: string, apiToken: string): Promise<ApiResult> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    if (lifetime.signal.aborted) controller.abort(); else lifetime.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await fetchFn(url, { method, headers: { Authorization: `Bearer ${apiToken}`, Accept: 'application/json' }, signal: controller.signal });
      if (response.status === 401 || response.status === 403) return { ok: false, code: 'permission' };
      if (!response.ok) return { ok: false, code: 'api-failed' };
      const json = JSON.parse(await response.text()) as { success?: unknown };
      if (json.success === false) return { ok: false, code: 'api-failed' };
      return { ok: true, json };
    } catch (error) {
      return { ok: false, code: error instanceof SyntaxError ? 'api-failed' : 'network' };
    } finally {
      clearTimeout(timer);
      lifetime.signal.removeEventListener('abort', onAbort);
    }
  }

  async function readZoneName(cert: OriginCert): Promise<string | null> {
    const result = await apiCall('GET', zoneUrl(cert.zoneId), cert.apiToken);
    return result.ok ? parseZoneName(result.json) : null;
  }

  /** Current CNAME matching the hostname and tunnel target, null if absent, or 'failed' on API rejection or failure. */
  async function findOurRecord(cert: OriginCert, zoneId: string, hostname: string, tunnelId: string): Promise<{ id: string } | null | 'failed'> {
    const listed = await apiCall('GET', dnsListUrl(zoneId, hostname), cert.apiToken);
    if (!listed.ok) return 'failed';
    const mine = parseDnsRecords(listed.json).find(row => dnsRecordIsOurs(row, hostname, tunnelId));
    return mine ? { id: mine.id } : null;
  }

  // ---- Exclusive operations ----

  async function exclusive(what: string, fn: () => Promise<Outcome>): Promise<Outcome> {
    if (working || login || closed) return fail('busy');
    if (unreadable) return fail('state-unreadable');
    working = true;
    let outcome: Outcome;
    try { outcome = await fn(); } catch { outcome = fail('failed'); } finally { working = false; }
    log(`cloudflare ${what} ${outcome.ok ? 'ok' : outcome.code ?? 'failed'}`);
    changed();
    return outcome;
  }

  function childEnv(): Record<string, string> { return cleanChildEnv(baseEnv(), home); }

  // ---- Login ----

  async function settleLogin(run: LoginRun, exitCode: number | null): Promise<void> {
    if (run.settled) return;
    run.settled = true;
    clearTimeout(run.timer);
    // Recheck after each await. Discard results after shutdown or an attempt ID change due to cancellation or a new attempt.
    const live = (): boolean => run.attempt === attemptSeq && !closed;
    const current = login === run && live();
    try {
      if (!current) return; // Ignore late results after cancellation or shutdown.
      working = true;
      settling = true;
      login = null;
      let code: RemoteCloudflareCode | null = null;
      if (run.timedOut) code = 'login-timeout';
      else if (exitCode !== 0) code = 'login-failed';
      else code = await importLoginCert(run.tempHome, live);
      if (!live()) return;
      loginCode = code;
      await refreshCert();
      if (!live()) return;
      log(`cloudflare login ${code ?? 'ok'}`);
    } catch {
      if (live()) loginCode = 'login-failed';
    } finally {
      await rm(run.tempHome, { recursive: true, force: true }).catch(() => undefined);
      if (login === run) login = null;
      if (current) { working = false; settling = false; }
      changed();
    }
  }

  /**
   * Validate the temporary certificate, move it to the app home and record the zone name. Return an error code or null on success.
   * Replace only with a valid certificate, even on fresh login. Skip moving and saving when live is false after shutdown or cancellation.
   */
  async function importLoginCert(tempHome: string, live: () => boolean): Promise<RemoteCloudflareCode | null> {
    const source = join(tempHome, '.cloudflared', 'cert.pem');
    let text: string;
    try { text = await readFile(source, 'utf8'); } catch { return 'login-failed'; }
    if (!live()) return 'login-failed';
    const cert = parseOriginCert(text);
    if (!cert) return 'cert-invalid';
    // If a tunnel exists, preserve access to it by rejecting a certificate from a different account.
    if (state.tunnelId && state.accountId && state.accountId !== cert.accountId) return 'target-changed';
    await ensureDirs();
    if (!live()) return 'login-failed';
    const zone = await readZoneName(cert);
    if (!live()) return 'login-failed';
    const previous = state;
    if (!(await saveState({ ...state, accountId: cert.accountId, zoneId: cert.zoneId, zone: zone ?? (state.zoneId === cert.zoneId ? state.zone : null) }))) return 'failed';
    // If shutdown or cancellation occurred during the save, roll back state and keep the old certificate.
    if (!live()) { await saveState(previous); return 'login-failed'; }
    try {
      await rename(source, certPath);
      await chmod(certPath, 0o600).catch(() => undefined);
    } catch {
      await saveState(previous);
      return 'login-failed';
    }
    return null;
  }

  async function startLogin(binaryPath: string, fresh = false): Promise<Outcome> {
    if (closed) return fail('busy');
    if (login) return { ok: true, code: 'login-running' };
    if (working) return fail('busy');
    if (unreadable) return fail('state-unreadable');
    if (state.mode === 'token') return fail('failed');
    working = true;
    starting = true;
    try {
      return await track(beginLogin(binaryPath, fresh));
    } catch {
      return fail('login-failed');
    } finally {
      working = false;
      starting = false;
    }
  }

  async function beginLogin(binaryPath: string, fresh: boolean): Promise<Outcome> {
    attemptSeq += 1;
    const attempt = attemptSeq;
    // Recheck shutdown and attempt ID after each await. cancelLogin increments the ID even during startup.
    const stale = (): boolean => closed || attempt !== attemptSeq;
    const stopped = (): Outcome => fail(closed ? 'busy' : 'login-cancelled');
    {
      const readable = await refreshCert();
      if (stale()) return stopped();
      // A new login would replace a certificate that exists but cannot be read.
      if (!readable) return fail('login-failed');
      if (certState === 'ok' && !fresh) return ok(); // Skip an existing login unless fresh requests a new one while retaining the old certificate.
      await ensureDirs();
      if (stale()) return stopped();
      const tempHome = join(dir, `login-${randomBytes(6).toString('hex')}`);
      try {
        await mkdir(tempHome, { recursive: true, mode: 0o700 });
        await chmod(tempHome, 0o700).catch(() => undefined);
      } catch {
        await rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
        return fail('login-failed');
      }
      if (stale()) {
        await rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
        return stopped();
      }
      let child: ChildProcess;
      try {
        child = spawn(binaryPath, loginArgs(), { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: cleanChildEnv(baseEnv(), tempHome) });
      } catch {
        await rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
        return fail('login-failed');
      }
      let resolveExit: () => void = () => undefined;
      const exited = new Promise<void>(resolve => { resolveExit = resolve; });
      const created: LoginRun = { attempt, child, tempHome, url: null, timedOut: false, settled: false, exited,
        timer: setTimeout(() => { created.timedOut = true; killLogin(created); }, LOGIN_LIMIT_MS) };
      let captured = '';
      const capture = (chunk: Buffer): void => {
        if (created.url) return;
        captured = (captured + String(chunk)).slice(-LOGIN_CAPTURE);
        const found = parseLoginUrl(captured);
        if (found) { created.url = found; captured = ''; changed(); }
      };
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);
      child.once('error', () => { resolveExit(); void track(settleLogin(created, null)); });
      child.once('close', code => { resolveExit(); void track(settleLogin(created, code)); });
      login = created;
      loginCode = null;
    }
    log('cloudflare login started');
    changed();
    return ok();
  }

  function killLogin(run: LoginRun): void {
    try { run.child.kill(); } catch { /* Already exited. */ }
  }

  async function cancelLogin(): Promise<void> {
    const run = login;
    if (!run) {
      // Before spawning, incrementing the attempt ID suffices to halt startup.
      if (starting) { attemptSeq += 1; loginCode = 'login-cancelled'; changed(); }
      return;
    }
    // Detach before killing so settleLogin discards late results in its freshness check.
    login = null;
    attemptSeq += 1;
    clearTimeout(run.timer);
    loginCode = 'login-cancelled';
    killLogin(run);
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, LOGIN_EXIT_WAIT_MS); });
    await Promise.race([run.exited, limit]);
    if (timer) clearTimeout(timer);
    if (run.child.exitCode === null && run.child.signalCode === null) { try { run.child.kill('SIGKILL'); } catch { /* Already exited. */ } }
    run.settled = true;
    await rm(run.tempHome, { recursive: true, force: true }).catch(() => undefined);
    log('cloudflare login login-cancelled');
    changed();
  }

  async function reopenLogin(): Promise<Outcome> {
    const run = login;
    if (!run) return fail('login-needed');
    if (!run.url || !isLoginUrl(run.url)) return fail('login-running');
    try { await options.openExternal(run.url); } catch { return fail('failed'); }
    return ok();
  }

  // ---- Creation ----

  async function writeConfig(port: number): Promise<boolean> {
    if (!state.tunnelId || !state.hostname) return false;
    await ensureDirs();
    await writePrivate(configPath, configYaml({ tunnelId: state.tunnelId, credentialsFile: credentialsPath(state.tunnelId), hostname: state.hostname, externalPort: port }));
    return true;
  }

  /**
   * Ensure the tunnel credentials are in their final location. Clear temporary metadata if already there, otherwise move the temporary file.
   * If both are missing, leave 'create-failed' pending for delete or forget. Return a failure code or null when credentials exist.
   */
  async function ensureCredentials(): Promise<RemoteCloudflareCode | null> {
    const tunnelId = state.tunnelId;
    if (!tunnelId || state.mode !== 'named') return null;
    const finalPath = credentialsPath(tunnelId);
    const tempName = state.credentialsTemp;
    const tempPath = tempName ? join(dir, tempName) : null;
    const clear = (): CloudflareState => ({ ...state, credentialsTemp: null, pending: state.pending === 'create-failed' ? null : state.pending });
    if (await exists(finalPath)) {
      if (tempPath) await removeQuiet(tempPath);
      if (tempName || state.pending === 'create-failed') { if (!(await saveState(clear()))) return 'failed'; }
      return null;
    }
    if (tempPath && await exists(tempPath)) {
      try {
        await rename(tempPath, finalPath);
        await chmod(finalPath, 0o600).catch(() => undefined);
      } catch { return 'create-failed'; }
      return (await saveState(clear())) ? null : 'failed';
    }
    if (state.pending !== 'create-failed') {
      if (!(await saveState({ ...state, credentialsTemp: null, pending: 'create-failed' }))) return 'failed';
    }
    return 'create-failed';
  }

  async function create(input: { binaryPath: string; subdomain: string; domain?: string; externalPort: number | null }): Promise<Outcome> {
    return exclusive('create', async () => {
      if (!isSubdomainLabel(input.subdomain)) return fail('name-invalid');
      if (state.mode === 'token' || tokenSaved) return fail('failed');
      const cert = await readCert();
      if (cert === 'missing') return fail('login-needed');
      if (!cert) return fail('cert-invalid');
      let zone = state.zone;
      if (!zone) {
        const typed = input.domain === undefined ? null : cleanDomain(input.domain);
        if (input.domain !== undefined && !typed) return fail('name-invalid');
        zone = typed;
      }
      if (!zone) return fail(cert.zoneId ? 'zone-unknown' : 'no-zone');
      const hostname = fqdnOf(input.subdomain, zone);
      if (!isDomainName(hostname)) return fail('name-invalid');
      // Require deletion before changing a hostname with DNS configured. Before DNS setup, reuse the tunnel and change only the hostname.
      if (state.tunnelId && state.stage === 'routed' && state.hostname !== hostname) return fail('target-changed');
      await ensureDirs();
      const env = childEnv();

      if (!state.tunnelId) {
        const pendingName = `tunnel-pending-${randomBytes(6).toString('hex')}.json`;
        const pendingFile = join(dir, pendingName);
        const created = await runCloudflared(input.binaryPath, createArgs(certPath, pendingFile, input.subdomain), { env, timeoutMs: COMMAND_TIMEOUT_MS, signal: lifetime.signal });
        if (created.failed) { await removeQuiet(pendingFile); return fail('missing-binary'); }
        if (created.exitCode !== 0) { await removeQuiet(pendingFile); return fail(created.aborted ? 'failed' : classifyCloudflaredFailure(created.stderr, 'create')); }
        let tunnelId = parseCreateId(created.stdout);
        if (!tunnelId) {
          try { tunnelId = parseCredentialsTunnelId(readStoredText(pendingFile) ?? ''); } catch { tunnelId = null; }
        }
        // cloudflared reported success, so this file may hold the only credentials of the new tunnel. Keep it.
        if (!tunnelId) return fail('create-failed');
        // Save the UUID immediately so deletion remains possible after interruption. Record the temporary credentials filename for recovery on retry.
        // The tunnel already exists even if saving fails. Keep the temporary file and in-memory state for retry or deletion.
        if (!(await remember({ ...state, mode: 'named', accountId: cert.accountId, zoneId: cert.zoneId, zone, tunnelId, tunnelName: input.subdomain, hostname,
          stage: 'created', dnsOwned: false, dnsRecordId: null, pending: null, credentialsTemp: pendingName }))) return fail('failed');
      }

      // Finalize credentials on initial creation and on retries after a failed move or shutdown.
      const lost = await ensureCredentials();
      if (lost) return fail(lost);
      if (state.hostname !== hostname || state.zone !== zone) {
        if (!(await saveState({ ...state, zone, hostname, zoneId: state.zoneId ?? cert.zoneId, accountId: state.accountId ?? cert.accountId }))) return fail('failed');
      }

      const tunnelId = state.tunnelId;
      if (!tunnelId) return fail('create-failed');
      if (state.stage !== 'routed') {
        const routed = await runCloudflared(input.binaryPath, routeDnsArgs(certPath, tunnelId, hostname), { env, timeoutMs: COMMAND_TIMEOUT_MS, signal: lifetime.signal });
        if (routed.failed) return fail('missing-binary');
        if (routed.exitCode !== 0) return fail(routed.aborted ? 'failed' : classifyCloudflaredFailure(`${routed.stderr}\n${routed.stdout}`, 'route'));
        // Claim ownership only for new records (new). Exclude unchanged, updated and unknown output.
        const parsed = parseRouteDns(`${routed.stdout}\n${routed.stderr}`, hostname);
        const owned = parsed.result === 'new';
        let recordId: string | null = null;
        if (owned) {
          const found = await findOurRecord(cert, cert.zoneId, hostname, tunnelId);
          recordId = found && found !== 'failed' ? found.id : null;
        }
        // DNS already exists. Retain ownership in memory if writing fails so an unchanged result on retry cannot erase it.
        if (!(await remember({ ...state, stage: 'routed', dnsOwned: owned, dnsRecordId: recordId }))) return fail('failed');
      }
      if (input.externalPort !== null) await writeConfig(input.externalPort);
      return ok();
    });
  }

  // ---- Token mode ----

  async function saveToken(input: { token: string; hostname: string }): Promise<Outcome> {
    return exclusive('save-token', async () => {
      const token = typeof input.token === 'string' ? input.token.replace(/\s+/g, '') : '';
      if (!token || token.length > TOKEN_LIMIT) return fail('token-invalid');
      const parsed = parseTunnelToken(token);
      if (!parsed) return fail('token-invalid');
      const host = cleanDomain(input.hostname);
      if (!host) return fail('name-invalid');
      if (state.mode === 'named' && state.tunnelId) return fail('failed');
      // Check storage availability before saving. Reject Linux basic_text.
      if (!secrets.available()) return fail('token-storage-unavailable');
      let sealed: Buffer;
      try { sealed = secrets.seal(token); } catch { return fail('token-storage-unavailable'); }
      await ensureDirs();
      await writePrivate(tokenPath, sealed);
      if (!(await saveState({ ...emptyCloudflareState(), mode: 'token', accountId: parsed.accountId, tunnelId: parsed.tunnelId, tunnelName: host, hostname: host,
        stage: 'routed' }))) {
        await removeQuiet(tokenPath);
        return fail('failed');
      }
      tokenSaved = true;
      return ok();
    });
  }

  async function readToken(): Promise<{ ok: true; token: string } | { ok: false; code: RemoteCloudflareCode }> {
    if (!secrets.available()) return { ok: false, code: 'token-storage-unavailable' };
    let sealed: Buffer;
    try { sealed = await readFile(tokenPath); } catch { return { ok: false, code: 'token-invalid' }; }
    let token: string;
    try { token = secrets.open(sealed); } catch { return { ok: false, code: 'token-locked' }; }
    return parseTunnelToken(token) ? { ok: true, token } : { ok: false, code: 'token-invalid' };
  }

  // ---- Deletion ----

  /** Persist empty state before deleting files. On failure return false and leave files intact. */
  async function resetAll(keepCert: boolean): Promise<boolean> {
    const id = state.tunnelId;
    const temp = state.credentialsTemp;
    if (!(await saveState(emptyCloudflareState()))) return false;
    if (id) await removeQuiet(credentialsPath(id));
    if (temp) await removeQuiet(join(dir, temp));
    await removeQuiet(configPath);
    await removeQuiet(tokenPath);
    tokenSaved = false;
    if (!keepCert) { await removeQuiet(certPath); certState = 'none'; }
    changed();
    return true;
  }

  async function remove(input: { binaryPath: string | null; tunnelId: string; stopRun: () => Promise<void> }): Promise<Outcome> {
    return exclusive('delete', async () => {
      const id = state.tunnelId;
      if (!id || typeof input.tunnelId !== 'string' || input.tunnelId.toLowerCase() !== id) return fail('target-changed');
      if (state.mode === 'token') {
        await input.stopRun();
        return (await resetAll(true)) ? ok() : fail('failed');
      }
      if (!input.binaryPath) return fail('missing-binary');
      const cert = await readCert();
      await input.stopRun();
      /** Save the failed step as pending for forget or retry. Use failed if saving also fails. Skip saving during shutdown. */
      const stopAt = async (code: RemoteCloudflareCode, pending: RemoteCloudflareCode): Promise<Outcome> => {
        if (closed) return fail('failed');
        return (await saveState({ ...state, pending })) ? fail(code) : fail('failed');
      };
      // 1) Delete only owned DNS records whose current CNAME name and target both match. On refusal or failure delete the tunnel but keep cleanup pending.
      //       Resume from the remaining step. If DNS is already clear (dnsOwned is false), start with tunnel deletion.
      let dnsFailed = false;
      if (state.dnsOwned && state.hostname && state.zoneId) {
        if (!cert || cert === 'missing') {
          dnsFailed = true;
        } else {
          const mine = await findOurRecord(cert, state.zoneId, state.hostname, id);
          if (mine === 'failed') dnsFailed = true;
          else if (mine) {
            const deleted = await apiCall('DELETE', dnsRecordUrl(state.zoneId, mine.id), cert.apiToken);
            if (!deleted.ok) dnsFailed = true;
          }
          if (!dnsFailed && !(await saveState({ ...state, dnsOwned: false, dnsRecordId: null }))) return fail('failed');
        }
      }
      // 2) Normal tunnel delete without -f returns delete-busy for active connections.
      if (!cert || cert === 'missing') return stopAt(cert === 'missing' ? 'login-needed' : 'cert-invalid', 'delete-failed');
      const run = await runCloudflared(input.binaryPath, deleteArgs(certPath, id), { env: childEnv(), timeoutMs: COMMAND_TIMEOUT_MS, signal: lifetime.signal });
      if (run.failed) return stopAt('missing-binary', 'delete-failed');
      if (run.exitCode !== 0) {
        if (run.aborted) return fail('failed');
        const code = classifyCloudflaredFailure(run.stderr, 'delete');
        const blocking = code === 'login-needed' || code === 'cert-invalid' || code === 'permission' || code === 'network' || code === 'delete-busy';
        if (blocking || !isTunnelGone(run.stderr)) return stopAt(code, code === 'delete-busy' ? 'delete-busy' : 'delete-failed');
      }
      // 3) Remove credentials and config. Retain the certificate and state for retries if DNS cleanup remains.
      if (dnsFailed) {
        if (!(await saveState({ ...state, pending: 'dns-cleanup-failed', desiredRunning: false }))) return fail('failed');
        await removeQuiet(credentialsPath(id));
        await removeQuiet(configPath);
        return fail('dns-cleanup-failed');
      }
      return (await resetAll(false)) ? ok() : fail('failed');
    });
  }

  async function forget(input: { stopRun: () => Promise<void> }): Promise<Outcome> {
    return exclusive('forget', async () => {
      if (!state.pending) return fail('failed');
      await input.stopRun();
      return (await resetAll(false)) ? ok() : fail('failed');
    });
  }

  // ---- Startup ----

  async function prepareRun(externalPort: number): Promise<RunPlan> {
    if (state.mode === 'token') {
      const token = await readToken();
      return token.ok && state.tunnelId ? { ok: true, mode: 'token', token: token.token, tunnelId: state.tunnelId } : { ok: false, code: token.ok ? 'token-invalid' : token.code };
    }
    if (state.mode !== 'named' || !state.tunnelId || state.stage !== 'routed' || state.pending === 'dns-cleanup-failed') return { ok: false, code: 'failed' };
    if (!(await exists(credentialsPath(state.tunnelId)).catch(() => false))) return { ok: false, code: 'failed' };
    if (!(await writeConfig(externalPort))) return { ok: false, code: 'failed' };
    return { ok: true, mode: 'named', configPath, tunnelId: state.tunnelId };
  }

  return {
    async init() {
      try { await ensureDirs(); } catch { /* Use empty state if directory creation fails. */ }
      try {
        const stored = readStoredJson(statePath) as { version?: unknown } | null | undefined;
        if (stored !== undefined && stored?.version !== 1) throw new StoredFileUnreadableError(statePath);
        state = readCloudflareState(stored);
      } catch (error) {
        unreadable = true;
        state = emptyCloudflareState();
        log(error instanceof Error ? error.message : String(error));
      }
      // A token file that cannot be checked counts as saved, so token mode is not cleared.
      tokenSaved = await exists(tokenPath).catch(() => true);
      if (state.mode === 'token' && !tokenSaved) state = { ...state, mode: null, tunnelId: null, tunnelName: null, hostname: null, stage: 'none' };
      await refreshCert();
      // Remove temporary login directories left by the previous run.
      try {
        for (const name of await readdir(dir)) if (name.startsWith('login-')) await rm(join(dir, name), { recursive: true, force: true }).catch(() => undefined);
      } catch { /* Nothing to remove if the directory is missing. */ }
    },
    status() {
      const tunnel = state.tunnelId && state.tunnelName ? { id: state.tunnelId, name: state.tunnelName } : null;
      return { mode: state.mode, loggedIn: certState === 'ok', loginRunning: login !== null || settling, loginCode, zone: state.zone, hostname: state.hostname, tunnel,
        stage: state.stage, dnsOwned: state.dnsOwned, desiredRunning: state.desiredRunning, tokenSaved, pending: state.pending };
    },
    state: () => state,
    startLogin,
    reopenLogin,
    cancelLogin,
    create,
    saveToken,
    remove,
    forget,
    async setDesired(value) {
      if (state.desiredRunning === value) return true;
      // Honor stop in memory even if saving fails. Start only after a successful save.
      return value ? saveState({ ...state, desiredRunning: true }) : remember({ ...state, desiredRunning: false });
    },
    prepareRun,
    async close() {
      closed = true;
      lifetime.abort();
      await cancelLogin();
      // Wait for login startup and completion to settle. Never spawn, move certificates or save state after shutdown.
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    },
  };
}
