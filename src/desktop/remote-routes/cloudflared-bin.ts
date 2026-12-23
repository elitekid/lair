/**
 * Locate cloudflared, read its version and download the pinned release.
 * Only read and execute user copies on PATH or in standard locations. Store the app copy in <data>/tools/.
 * Verify the full pinned SHA-256 before extracting in a temporary directory (system tar for tgz). Check for one expected file and run --version before renaming into place.
 * Preserve macOS quarantine attributes. Return only codes without exposing stderr or downloaded text.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { net } from 'electron';
import {
  CLOUDFLARED_MIN_VERSION, parseCloudflaredVersion, pickCloudflaredAsset, versionAtLeast,
} from '../../remote/cloudflare-route';
import type { RemoteCloudflareCode } from '../../remote/shared';

/** Private Cloudflare directory (0700) containing home/.cloudflared/cert.pem, tunnel-<UUID>.json, config.yml, state.json and token.bin. */
export function cloudflareDirOf(dataDirectory: string): string { return join(dataDirectory, 'remote', 'cloudflare'); }
/** HOME and USERPROFILE for the cloudflared child. */
export function cloudflareHomeOf(dataDirectory: string): string { return join(cloudflareDirOf(dataDirectory), 'home'); }

function toolsDirOf(dataDirectory: string): string { return join(dataDirectory, 'tools'); }

export function appBinaryPath(dataDirectory: string, platform: string = process.platform): string {
  return join(toolsDirOf(dataDirectory), platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}

export interface CloudflaredBinary {
  path: string;
  /** app indicates an app download, system a user copy with read and execute access only. */
  source: 'app' | 'system';
  version: string;
}

/** HTTP for the management API and downloads. Electron net follows system proxies and redirects by default. */
export type HttpFetch = (url: string, init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;
export const netFetch: HttpFetch = (url, init) => net.fetch(url, init);

const OUTPUT_CAP = 64 * 1024;
const VERSION_TIMEOUT_MS = 5000;
const KILL_ESCALATE_MS = 3000;

export interface CloudflaredRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Could not launch the executable. */
  failed: boolean;
  aborted: boolean;
  timedOut: boolean;
}

/**
 * Run cloudflared once with an argument array and no shell. Keep the last 64 KB, kill on timeout or cancellation and release timers and listeners on completion.
 * Pass env directly as the child environment with inherited values cleared.
 */
export function runCloudflared(command: string, args: string[], options: { env: Record<string, string>; timeoutMs: number; signal?: AbortSignal }): Promise<CloudflaredRun> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let aborted = false;
    let timedOut = false;
    let failed = false;
    let settled = false;
    let escalate: NodeJS.Timeout | undefined;
    const child = (() => {
      try { return spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: options.env }); } catch { return null; }
    })();
    if (!child) { resolve({ exitCode: null, stdout, stderr, failed: true, aborted, timedOut }); return; }
    const stop = (): void => {
      try { child.kill(); } catch { /* Already exited. */ }
      escalate ??= setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* Already exited. */ } }, KILL_ESCALATE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs);
    const onAbort = (): void => { aborted = true; stop(); };
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      options.signal?.removeEventListener('abort', onAbort);
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      resolve({ exitCode, stdout, stderr, failed, aborted, timedOut });
    };
    if (options.signal?.aborted) onAbort(); else options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => { stdout = (stdout + String(chunk)).slice(-OUTPUT_CAP); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + String(chunk)).slice(-OUTPUT_CAP); });
    child.once('error', () => { failed = true; finish(null); });
    child.once('close', code => finish(code));
  });
}

/** Read --version within 5 seconds. Return null on launch failure or unrecognized output. */
export async function readCloudflaredVersion(path: string, env: Record<string, string>, signal?: AbortSignal): Promise<string | null> {
  const run = await runCloudflared(path, ['--version'], { env, timeoutMs: VERSION_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  if (run.failed || run.timedOut || run.aborted) return null;
  return parseCloudflaredVersion(`${run.stdout}\n${run.stderr}`);
}

async function isRegularFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

/** User copy candidates in PATH order followed by standard install locations. */
function systemCandidates(): string[] {
  const names = process.platform === 'win32' ? ['cloudflared.exe'] : ['cloudflared'];
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean);
  const out: string[] = [];
  for (const dir of dirs) for (const name of names) out.push(join(dir, name));
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) if (base) out.push(join(base, 'cloudflared', 'cloudflared.exe'));
  } else {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) out.push(join(dir, 'cloudflared'));
  }
  return [...new Set(out)];
}

/**
 * Prefer the app copy, then user copies. Require --version to report at least 2025.1.0.
 * Skip older or unusable copies. Return null if none qualify so the app can download one.
 */
export async function findCloudflared(options: { dataDirectory: string; env: Record<string, string>; signal?: AbortSignal }): Promise<CloudflaredBinary | null> {
  const candidates: Array<{ path: string; source: 'app' | 'system' }> = [
    { path: appBinaryPath(options.dataDirectory), source: 'app' },
    ...systemCandidates().map(path => ({ path, source: 'system' as const })),
  ];
  for (const candidate of candidates) {
    if (options.signal?.aborted) return null;
    if (!(await isRegularFile(candidate.path))) continue;
    const version = await readCloudflaredVersion(candidate.path, options.env, options.signal);
    if (version && versionAtLeast(version, CLOUDFLARED_MIN_VERSION)) return { path: candidate.path, source: candidate.source, version };
  }
  return null;
}

export type InstallCode = Extract<RemoteCloudflareCode, 'unsupported-platform' | 'download-failed' | 'digest-mismatch' | 'binary-broken' | 'network' | 'failed'>;
export type InstallOutcome = { ok: true; binary: CloudflaredBinary } | { ok: false; code: InstallCode };

const DOWNLOAD_LIMIT_BYTES = 200 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 60_000;

function extractTar(file: string, directory: string, signal: AbortSignal): Promise<boolean> {
  const tar = process.platform === 'darwin' ? '/usr/bin/tar' : 'tar';
  return new Promise(resolve => {
    if (signal.aborted) { resolve(false); return; }
    try {
      execFile(tar, ['-xzf', file, '-C', directory], { windowsHide: true, timeout: EXTRACT_TIMEOUT_MS, signal }, error => resolve(!error));
    } catch { resolve(false); }
  });
}

/**
 * Download the pinned app copy into a new temporary directory under app data. Verify the full SHA-256 before extraction and remove the directory afterward.
 * On signal cancellation, abort the download, clean up temporary files and return failed.
 */
export async function installCloudflared(options: {
  dataDirectory: string; env: Record<string, string>; signal: AbortSignal; fetchFn?: HttpFetch; platform?: string; arch?: string;
}): Promise<InstallOutcome> {
  const asset = pickCloudflaredAsset(options.platform ?? process.platform, options.arch ?? process.arch);
  if (!asset) return { ok: false, code: 'unsupported-platform' };
  const fetchFn = options.fetchFn ?? netFetch;
  const tools = toolsDirOf(options.dataDirectory);
  const temp = join(tools, `.dl-${randomBytes(8).toString('hex')}`);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  if (options.signal.aborted) controller.abort(); else options.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await mkdir(temp, { recursive: true, mode: 0o700 });
    const downloaded = join(temp, asset.packaging === 'tgz' ? 'download.tgz' : asset.binaryName);
    const received = await download(fetchFn, asset.url, downloaded, asset.sha256, controller.signal);
    if (received !== 'ok') return { ok: false, code: controller.signal.aborted ? 'failed' : received };
    let candidate = downloaded;
    if (asset.packaging === 'tgz') {
      const extractDir = join(temp, 'extract');
      await mkdir(extractDir, { mode: 0o700 });
      if (!(await extractTar(downloaded, extractDir, controller.signal))) return { ok: false, code: controller.signal.aborted ? 'failed' : 'binary-broken' };
      // Accept only one regular file named 'cloudflared'. Reject links and extra entries.
      const entries = await readdir(extractDir, { withFileTypes: true });
      const only = entries[0];
      if (entries.length !== 1 || !only || only.name !== 'cloudflared' || !only.isFile()) return { ok: false, code: 'binary-broken' };
      candidate = join(extractDir, 'cloudflared');
    }
    if (process.platform !== 'win32') await chmod(candidate, 0o755);
    if (controller.signal.aborted) return { ok: false, code: 'failed' };
    const version = await readCloudflaredVersion(candidate, options.env, controller.signal);
    if (controller.signal.aborted) return { ok: false, code: 'failed' };
    if (!version || !versionAtLeast(version, CLOUDFLARED_MIN_VERSION)) return { ok: false, code: 'binary-broken' };
    const destination = appBinaryPath(options.dataDirectory, options.platform ?? process.platform);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    if (controller.signal.aborted) return { ok: false, code: 'failed' };
    await rename(candidate, destination);
    return { ok: true, binary: { path: destination, source: 'app', version } };
  } catch {
    return { ok: false, code: 'failed' };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Hash url while downloading to file. Return 'ok' only on a full SHA-256 match, network for connection failures and download-failed for response or size errors. */
async function download(fetchFn: HttpFetch, url: string, file: string, expectedSha256: string, signal: AbortSignal): Promise<'ok' | 'network' | 'download-failed' | 'digest-mismatch'> {
  let response: Response;
  try { response = await fetchFn(url, { method: 'GET', signal }); } catch { return 'network'; }
  if (!response.ok || !response.body) return 'download-failed';
  if (response.url && !response.url.startsWith('https://')) return 'download-failed';
  const hash = createHash('sha256');
  const handle = await open(file, 'w', 0o600);
  let size = 0;
  try {
    const reader = response.body.getReader();
    for (;;) {
      if (signal.aborted) { await reader.cancel().catch(() => undefined); return 'network'; }
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > DOWNLOAD_LIMIT_BYTES) { await reader.cancel().catch(() => undefined); return 'download-failed'; }
      hash.update(value);
      await handle.write(value);
    }
  } catch { return 'network'; } finally { await handle.close().catch(() => undefined); }
  return hash.digest('hex') === expectedSha256.toLowerCase() ? 'ok' : 'digest-mismatch';
}
