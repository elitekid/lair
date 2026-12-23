// Probe Linux Codex sandbox startup without calling a model. Check only that bubblewrap starts with
// `codex sandbox -P :workspace -C <temp-dir> -- true` once (retry with `sandbox linux --full-auto -- true` if an older version rejects the arguments).
// On failure, return guidance only. Leave engine status and approval policy unchanged.
import type { ChildProcessByStdio } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, mkdtemp, open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { spawnEngine } from './engine-children';
import type { EngineSandboxNote } from '../shared/contracts';
import { wire, wireKo, type WireText } from '../shared/i18n/wire';

const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 4 * 1024;
const CACHE_MS = 10 * 60 * 1000;
/** Cache blocked or inconclusive results briefly so a recheck soon after loading a policy runs a fresh probe. */
const CACHE_FAILED_MS = 60 * 1000;
const REVISION_FILE = '/sys/kernel/security/apparmor/revision';
const CACHE_LIMIT = 8;
const POLICY_DIR = '/etc/apparmor.d';
const BWRAP_PROFILE = `${POLICY_DIR}/bwrap-userns-restrict`;
const EXTRA_PROFILE = '/usr/share/apparmor/extra-profiles/bwrap-userns-restrict';
const RESTRICT_FILE = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
const MAX_POLICY_FILES = 500;
const MAX_POLICY_BYTES = 1024 * 1024;

export interface SandboxProbeTarget {
  binary: string;
  /** Same environment as the actual app server (childEnvironment(codex)). */
  env: NodeJS.ProcessEnv;
  /** Numeric version from the version check, falling back to the last known version for this binary. */
  version?: string;
}

interface Environment {
  key: string;
  bwrap?: { real: string };
  restricted: boolean;
}

interface RunResult {
  code: number | null;
  output: string;
  /** 'timeout' or a launch error message. */
  problem?: string;
  aborted?: boolean;
  /** Do not cache retryable failures such as launch failures during engine installation or updates. */
  transient?: boolean;
}

interface Outcome { note?: EngineSandboxNote; aborted?: boolean; transient?: boolean }

interface Flight { promise: Promise<Outcome>; waiters: number; controller: AbortController }

const cache = new Map<string, { at: number; note?: EngineSandboxNote }>();
const flights = new Map<string, Flight>();
const versions = new Map<string, string>();
let last: EngineSandboxNote | undefined;

function abortError(): Error {
  return Object.assign(new Error('Codex 격리 확인을 중단했어.'), { name: 'AbortError' });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Last completed probe result. Absent before the first probe or after success. */
export function lastCodexSandboxNote(): EngineSandboxNote | undefined {
  return last;
}

async function mtimeOf(path: string): Promise<string> {
  try { return String((await stat(path)).mtimeMs); } catch { return 'none'; }
}

async function firstBwrap(path: string | undefined): Promise<string | undefined> {
  for (const folder of (path ?? '').split(':')) {
    if (!folder) continue;
    const candidate = join(folder, 'bwrap');
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch { /* Try the next directory. */ }
  }
  return undefined;
}

async function readRestriction(): Promise<number> {
  try { return Number.parseInt((await readFile(RESTRICT_FILE, 'utf8')).trim(), 10) === 1 ? 1 : 0; } catch { return 0; }
}

/** The kernel increments this on every AppArmor policy load, replacement or removal. Use 'none' if unreadable. */
async function readRevision(): Promise<string> {
  // This special file has no EOF. Open nonblocking and read once instead of using readFile. Limit the whole operation to one second and close even late handles.
  let timedOut = false;
  const reading = (async (): Promise<string> => {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(REVISION_FILE, constants.O_RDONLY | constants.O_NONBLOCK);
      if (timedOut) return 'none';
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(128), 0, 128, null);
      return bytesRead > 0 ? buffer.toString('utf8', 0, bytesRead).trim() || 'none' : 'none';
    } catch { return 'none'; }
    finally { await handle?.close().catch(() => { /* Already closed or cannot be closed. */ }); }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<string>(resolve => {
    timer = setTimeout(() => { timedOut = true; resolve('none'); }, 1000);
    timer.unref();
  });
  try { return await Promise.race([reading, limit]); } finally { if (timer) clearTimeout(timer); }
}

async function inspectEnvironment(target: SandboxProbeTarget): Promise<Environment> {
  let real = target.binary;
  try { real = await realpath(target.binary); } catch { /* Use the original path in the key. */ }
  if (target.version) versions.set(real, target.version);
  const bwrap = await firstBwrap(target.env.PATH);
  const restricted = await readRestriction() === 1;
  const key = JSON.stringify([real, target.version ?? versions.get(real) ?? '', await mtimeOf(real), target.env.PATH ?? '',
    bwrap ?? 'none', bwrap ? await mtimeOf(bwrap) : 'none', restricted ? 1 : 0, await mtimeOf(POLICY_DIR), existsSync(BWRAP_PROFILE), await readRevision()]);
  return { key, ...(bwrap ? { bwrap: { real: bwrap } } : {}), restricted };
}

const ARGUMENT_REJECTED = /error: (unexpected argument '(-P|--permission-profile|-C|--cd)'|unrecognized subcommand|the following required arguments were not provided)/;

/** Try the official built-in `:workspace` profile first. Retry once with `sandbox linux --full-auto` only if an older version rejects the arguments without mentioning bwrap. */
async function runSandboxCommand(target: SandboxProbeTarget, signal: AbortSignal): Promise<RunResult> {
  let folder: string | undefined;
  try {
    const dir = folder = await mkdtemp(join(tmpdir(), 'lair-sandbox-'));
    const first = await runAttempt(target, ['sandbox', '-P', ':workspace', '-C', dir, '--', 'true'], dir, signal);
    if (first.aborted || first.problem || first.code !== 2 || first.output.includes('bwrap') || !ARGUMENT_REJECTED.test(first.output)) return first;
    return await runAttempt(target, ['sandbox', 'linux', '--full-auto', '--', 'true'], dir, signal);
  } catch (error) {
    return { code: null, output: '', problem: message(error), transient: true };
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => { /* A leftover temporary directory is safe. */ });
  }
}

/** Run codex once with the given arguments, limiting runtime to 10 seconds and captured output to 4 KB. */
async function runAttempt(target: SandboxProbeTarget, args: string[], dir: string, signal: AbortSignal): Promise<RunResult> {
  try {
    return await new Promise<RunResult>(resolve => {
      if (signal.aborted) { resolve({ code: null, output: '', aborted: true }); return; }
      let output = '';
      let problem: string | undefined;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
      const finish = (result: RunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (killTimer) clearTimeout(killTimer);
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const stop = () => {
        if (!child?.pid || child.exitCode !== null || child.signalCode !== null || killTimer) return;
        try { child.kill('SIGTERM'); } catch { /* Wait for close. */ }
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* Wait for close. */ }
          }
        }, 2000);
        killTimer.unref();
      };
      const deadline = setTimeout(() => { problem ??= 'timeout'; stop(); }, TIMEOUT_MS);
      deadline.unref();
      const onAbort = () => { problem ??= 'aborted'; stop(); };
      signal.addEventListener('abort', onAbort, { once: true });
      const collect = (text: string) => { if (output.length < MAX_OUTPUT) output += text.slice(0, MAX_OUTPUT - output.length); };
      try {
        child = spawnEngine('codex', target.binary, args, {
          cwd: dir, env: target.env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ code: null, output: '', problem: message(error), transient: true });
        return;
      }
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.stdout.on('error', () => { /* Finalize the result on close. */ });
      child.stderr.on('error', () => { /* Finalize the result on close. */ });
      child.on('error', error => { problem ??= message(error); finish({ code: null, output, problem }); });
      child.on('close', code => {
        if (problem === 'aborted') finish({ code, output, aborted: true });
        else finish({ code, output, ...(problem ? { problem } : {}) });
      });
      if (signal.aborted) onAbort();
    });
  } catch (error) {
    return { code: null, output: '', problem: message(error), transient: true };
  }
}

function firstLine(text: string): string {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  // Join two lines when a message like 'error: ... not provided:' continues on the next line.
  const joined = lines[0]?.endsWith(':') && lines[1] ? `${lines[0]} ${lines[1]}` : lines[0];
  return joined?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') ?? '';
}

function unchecked(line: string): EngineSandboxNote {
  const textI18n = wire('wireEngine.sandbox.unchecked', { line });
  return { state: 'unchecked', cause: 'other', text: wireKo(textI18n).trim(), textI18n };
}

function blocked(cause: EngineSandboxNote['cause'], textI18n: WireText, commands?: string[]): EngineSandboxNote {
  return { state: 'blocked', cause, text: wireKo(textI18n), textI18n, ...(commands?.length ? { commands } : {}) };
}

/**
 * Return 'exists' if /etc/apparmor.d has a dedicated bwrap policy file or a direct child containing the real bwrap path
 * (follow symlinks only to regular files). Return 'unknown' if read errors or size or count limits prevent a full check.
 */
async function bwrapPolicyExists(bwrapReal: string): Promise<'exists' | 'none' | 'unknown'> {
  if (existsSync(BWRAP_PROFILE)) return 'exists';
  let names: string[];
  try {
    const entries = await readdir(POLICY_DIR, { withFileTypes: true });
    names = entries.filter(entry => entry.isFile() || entry.isSymbolicLink()).map(entry => entry.name);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'none' : 'unknown';
  }
  if (names.length > MAX_POLICY_FILES) return 'unknown';
  let unknown = false;
  for (const name of names) {
    try {
      const path = join(POLICY_DIR, name);
      const info = await stat(path);
      if (!info.isFile()) continue;
      if (info.size > MAX_POLICY_BYTES) { unknown = true; continue; }
      if ((await readFile(path, 'utf8')).includes(bwrapReal)) return 'exists';
    } catch { unknown = true; }
  }
  return unknown ? 'unknown' : 'none';
}

async function classify(result: RunResult, environment: Environment): Promise<EngineSandboxNote | undefined> {
  if (!result.problem && result.code === 0) return undefined;
  const output = result.output;
  const line = firstLine(output) || result.problem || '';
  if (result.problem) return unchecked(line);
  if (!output.includes('bwrap')) return unchecked(line);
  const apt = existsSync('/usr/bin/apt');
  const bwrap = environment.bwrap?.real;
  if (!bwrap) return blocked('bwrap-missing', wire('wireEngine.sandbox.bwrap-missing'), apt ? ['sudo apt install bubblewrap'] : undefined);
  if (!environment.restricted) return blocked('other', wire('wireEngine.sandbox.other', { line }));
  if (!output.includes('setting up uid map: Permission denied') && !output.includes('loopback: Failed RTM_NEWADDR')) {
    return blocked('apparmor-userns-maybe', wire('wireEngine.sandbox.apparmor-userns-maybe', { line }));
  }
  if (bwrap !== '/usr/bin/bwrap') return blocked('bwrap-path', wire('wireEngine.sandbox.bwrap-path', { path: bwrap }));
  const policy = await bwrapPolicyExists(bwrap);
  if (policy === 'exists') return blocked('existing-policy', wire('wireEngine.sandbox.existing-policy'));
  if (policy === 'unknown') return blocked('apparmor-userns', wire('wireEngine.sandbox.apparmor-userns-unverified'));
  const commands = [
    ...(!existsSync(EXTRA_PROFILE) && apt ? ['sudo apt install apparmor-profiles'] : []),
    `sudo install -m 0644 ${EXTRA_PROFILE} ${BWRAP_PROFILE}`,
    `sudo apparmor_parser -r ${BWRAP_PROFILE}`,
  ];
  return blocked('apparmor-userns', wire('wireEngine.sandbox.apparmor-userns'), commands);
}

function remember(key: string, note: EngineSandboxNote | undefined): void {
  cache.delete(key);
  cache.set(key, { at: Date.now(), note });
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
}

/** Join the running probe for this key. Stop it when all callers cancel. */
function joinFlight(key: string, flight: Flight, signal?: AbortSignal): Promise<Outcome> {
  flight.waiters++;
  return new Promise<Outcome>((resolve, reject) => {
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      signal?.removeEventListener('abort', onAbort);
      flight.waiters--;
    };
    const onAbort = () => {
      leave();
      if (flight.waiters === 0) {
        if (flights.get(key) === flight) flights.delete(key);
        flight.controller.abort();
      }
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    flight.promise.then(outcome => { leave(); resolve(outcome); }, error => { leave(); reject(error); });
  });
}

/**
 * Do nothing outside Linux. Return undefined on success or no probe, otherwise guidance. Only cancellation throws (AbortError).
 * Coalesce probes by binary, version, PATH, first bwrap, restriction value, /etc/apparmor.d state and AppArmor revision. Cache success for 10 minutes and blocked or inconclusive results for 60 seconds.
 */
export async function probeCodexSandbox(target: SandboxProbeTarget, signal?: AbortSignal): Promise<EngineSandboxNote | undefined> {
  if (process.platform !== 'linux') return undefined;
  if (signal?.aborted) throw abortError();
  let environment: Environment;
  try { environment = await inspectEnvironment(target); }
  catch (error) { return unchecked(message(error).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')); }
  if (signal?.aborted) throw abortError();
  const { key } = environment;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < (cached.note ? CACHE_FAILED_MS : CACHE_MS)) { last = cached.note; return cached.note; }
  let flight = flights.get(key);
  if (!flight) {
    const controller = new AbortController();
    const created: Flight = { controller, waiters: 0, promise: undefined as unknown as Promise<Outcome> };
    created.promise = (async (): Promise<Outcome> => {
      try {
        const result = await runSandboxCommand(target, controller.signal);
        if (result.aborted) return { aborted: true };
        const note = await classify(result, environment);
        if (!result.transient) { remember(key, note); last = note; }
        return { note, ...(result.transient ? { transient: true } : {}) };
      } finally {
        if (flights.get(key) === created) flights.delete(key);
      }
    })();
    flights.set(key, created);
    flight = created;
  }
  const outcome = await joinFlight(key, flight, signal);
  if (outcome.aborted) throw abortError();
  return outcome.note;
}
