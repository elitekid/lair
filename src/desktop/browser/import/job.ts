import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { identifyFile, deleteIdentifiedFile, type FileIdentity } from './file-identity';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import { dialog, utilityProcess, type BrowserWindow, type Session, type UtilityProcess, type WebContents } from 'electron';
import type {
  BrowserImportBrowser, BrowserImportError, BrowserImportInput, BrowserImportPhase, BrowserImportPicked, BrowserImportResult, BrowserImportSkip, BrowserImportSkips, BrowserImportSources,
} from '../../../shared/browser-import';
import { KEEP_SECONDS } from '../session-cookies';
import { parseTotp } from '../totp';
import { isStorableOrigin, type Vault, type VaultImportEntry } from '../vault';
import type { DetectEnv, ImportCookie, ImportLogin, ImportPart, WorkerEvent, WorkerRequest } from './protocol';

/**
 * Main process coordination for login imports from other browsers.
 * The worker reads and decodes files. Manage one worker, cancellation, temporary directory cleanup, vault writes and cookie insertion here.
 * Log and report codes only. Exclude passwords, cookie values and file paths.
 */

export interface BrowserImportDeps {
  dataDirectory: string;
  vault: Pick<Vault, 'saveMany'>;
  vaultGuard: () => void;
  partitionOf: (projectKey: string) => string;
  refreshLogins: (partition: string) => void;
  isSwitching: () => boolean;
  isShared: () => boolean;
  /** Make storage switches wait for this promise. */
  hold: (work: Promise<unknown>) => void;
  sessionOf: (partition: string) => Session;
  /** Owner of the file picker. */
  pickWindow: () => BrowserWindow;
  /** Whether startup should remove temporary directories left by crashes. */
  sweep: boolean;
  log: (line: string) => void;
}

const TMP_FOLDER = 'browser-import-tmp';
const SOURCES_TIMEOUT_MS = 15_000;
const PROGRESS_MS = 200;
const COOKIE_PARALLEL = 16;

interface Job { fileToken?: string; cancelled: boolean; child: UtilityProcess | null }

const errorCode = (error: unknown): string => String((error as NodeJS.ErrnoException)?.code ?? 'error');

function platformOf(): BrowserImportSources['platform'] {
  return process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'other';
}

function envOf(): DetectEnv {
  const env: DetectEnv = {};
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME'] as const) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

function forkWorker(): UtilityProcess {
  // After bundling, __dirname is dist/desktop alongside main.cjs.
  return utilityProcess.fork(join(__dirname, 'browser-import-worker.cjs'), [], { stdio: 'ignore', serviceName: 'Lair Browser Import', env: process.env });
}

function addSkip(skipped: BrowserImportSkips, reason: BrowserImportSkip, count: number): void {
  if (count > 0) skipped[reason] = (skipped[reason] ?? 0) + count;
}

function blankResult(input: BrowserImportInput): BrowserImportResult {
  return {
    status: 'done',
    passwords: { requested: input.passwords, read: 0, added: 0, updated: 0, kept: 0, skipped: {} },
    cookies: { requested: input.source.kind === 'browser' && input.cookies, read: 0, added: 0, skipped: {} },
  };
}

function failedResult(input: BrowserImportInput, error: BrowserImportError): BrowserImportResult {
  return { ...blankResult(input), status: 'failed', error };
}

/** Convert a source entry to vault input. Count unusable entries by reason in skipped. */
function toEntries(logins: ImportLogin[], skipped: BrowserImportSkips): VaultImportEntry[] {
  const entries: VaultImportEntry[] = [];
  for (const login of logins) {
    if (!login.password) { addSkip(skipped, 'no-password', 1); continue; }
    let origin = 'null';
    try { origin = new URL(login.url).origin; } catch { origin = 'null'; }
    if (!isStorableOrigin(origin)) {
      addSkip(skipped, 'unsupported-origin', 1);
      continue;
    }
    const entry: VaultImportEntry = { origin, username: login.username, password: login.password };
    if (login.otpauth) {
      const parsed = parseTotp(login.otpauth);
      if (parsed.ok) entry.otp = parsed.config; else addSkip(skipped, 'bad-otp', 1);
    }
    entries.push(entry);
  }
  return entries;
}

export interface BrowserImportMethods {
  importSources(projectKey: string): Promise<BrowserImportSources>;
  importPick(projectKey: string, path?: string): Promise<BrowserImportPicked | null>;
  importStart(projectKey: string, input: BrowserImportInput, sender: WebContents): Promise<BrowserImportResult>;
  importFileName(token: string): string | undefined;
  importRunning(token?: string): boolean;
  importCancel(): Promise<void>;
  /** report receives a reason code on deletion failure for AI app actions. */
  importDeleteFile(token: string, report?: (code: string) => void): Promise<boolean>;
}

export function createBrowserImportMethods(deps: BrowserImportDeps): BrowserImportMethods {
  const tmpRoot = join(deps.dataDirectory, TMP_FOLDER);
  /** Attempt crash cleanup once at startup and ignore failures. Jobs wait for cleanup to finish. */
  const swept: Promise<unknown> = deps.sweep ? rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve();
  let running: Job | null = null;
  /** Keep the selected file path in the main process. Give the UI only a token and filename. */
  let picked: { token: string; file: FileIdentity } | null = null;

  const cancel = (job: Job): void => {
    job.cancelled = true;
    try { job.child?.kill(); } catch { /* Confirm termination via exit. */ }
  };

  async function putCookies(ses: Session, items: ImportCookie[], job: Job, result: BrowserImportResult, onChange: () => void): Promise<boolean> {
    let next = 0;
    let any = false;
    const lane = async (): Promise<void> => {
      while (!job.cancelled) {
        const cookie = items[next++];
        if (!cookie) return;
        // Add expiry dates so session cookies survive restarts.
        const details: Electron.CookiesSetDetails = {
          url: cookie.url, name: cookie.name, value: cookie.value, path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite,
          expirationDate: cookie.expirationDate ?? Date.now() / 1000 + KEEP_SECONDS,
        };
        if (cookie.domain) details.domain = cookie.domain;
        try {
          await ses.cookies.set(details);
          result.cookies.added += 1;
          any = true;
        } catch {
          addSkip(result.cookies.skipped, 'rejected', 1);
        }
        onChange();
      }
    };
    await Promise.all(Array.from({ length: Math.min(COOKIE_PARALLEL, items.length) }, lane));
    return any;
  }

  async function run(job: Job, projectKey: string, input: BrowserImportInput, sender: WebContents): Promise<BrowserImportResult> {
    const result = blankResult(input);
    const partition = deps.partitionOf(projectKey);
    const tempDir = join(tmpRoot, randomUUID());
    const logins: ImportLogin[] = [];
    const partDone = new Set<ImportPart>();
    let phase: BrowserImportPhase = 'preparing';
    let committed = false;
    let cookieWork: Promise<void> = Promise.resolve();
    let lastSent = 0;
    // Store callback mutations in an object so flow analysis allows changes from initial values.
    const state: { fatal: BrowserImportError | null; cookiesPut: boolean; timer: NodeJS.Timeout | null } = { fatal: null, cookiesPut: false, timer: null };

    const emit = (): void => {
      lastSent = Date.now();
      if (sender.isDestroyed()) return;
      sender.send('lair:browser-import-progress', {
        phase, read: result.passwords.read + result.cookies.read, saved: result.passwords.added + result.passwords.updated + result.cookies.added,
      });
    };
    // Batch progress updates every 200 ms and send phase changes immediately.
    const schedule = (): void => {
      if (state.timer) return;
      state.timer = setTimeout(() => { state.timer = null; emit(); }, Math.max(0, PROGRESS_MS - (Date.now() - lastSent)));
    };
    const setPhase = (next: BrowserImportPhase): void => {
      if (next === phase) return;
      phase = next;
      if (state.timer) { clearTimeout(state.timer); state.timer = null; }
      emit();
    };
    const onDestroyed = (): void => cancel(job);
    sender.once('destroyed', onDestroyed);

    try {
      // Check the token before waiting so immediate cancellation still reports cancellation after discarding the token.
      let source: Extract<WorkerRequest, { op: 'read' }>['source'];
      if (input.source.kind === 'file') {
        if (!picked || picked.token !== input.source.token) return failedResult(input, 'not-found');
        source = { kind: 'file', file: picked.file };
      } else {
        source = input.source;
      }
      await swept;
      // Retry cleanup of prior temporary directories. Only one job can run at a time.
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(tempDir, { recursive: true, mode: 0o700 });
      emit();

      const request: WorkerRequest = {
        op: 'read', platform: process.platform, home: homedir(), env: envOf(), tempDir,
        source,
        passwords: input.passwords, cookies: result.cookies.requested,
        ...(input.primaryPassword !== undefined ? { primaryPassword: input.primaryPassword } : {}),
      };

      const handle = (event: WorkerEvent, child: UtilityProcess): void => {
        switch (event.t) {
          case 'phase': setPhase(event.phase); break;
          case 'logins':
            for (const item of event.items) logins.push(item);
            result.passwords.read += event.items.length;
            schedule();
            break;
          case 'cookies': {
            const items = event.items;
            result.cookies.read += items.length;
            setPhase('saving-cookies');
            // Insert batches sequentially and acknowledge each completed batch unless canceled.
            cookieWork = cookieWork.then(async () => {
              if (job.cancelled) return;
              if (await putCookies(deps.sessionOf(partition), items, job, result, schedule)) state.cookiesPut = true;
              if (job.cancelled) return;
              try { child.postMessage({ t: 'ack' }); } catch { /* Child already exited. */ }
            }).catch(() => {
              // Record failure and stop because the worker would wait indefinitely without ack.
              result.cookies.error = 'failed';
              try { child.kill(); } catch { /* Check the exit event. */ }
            });
            break;
          }
          case 'skip': addSkip(event.part === 'passwords' ? result.passwords.skipped : result.cookies.skipped, event.reason, event.count); break;
          case 'part-done':
            partDone.add(event.part);
            if (event.error) (event.part === 'passwords' ? result.passwords : result.cookies).error = event.error;
            break;
          case 'fatal': state.fatal = event.error; try { child.kill(); } catch { /* Check the exit event. */ } break;
          case 'done': try { child.kill(); } catch { /* Check the exit event. */ } break;
          default: break;
        }
      };

      // Wait for process exit on completion, cancellation or unexpected termination.
      await new Promise<void>(resolve => {
        if (job.cancelled) { resolve(); return; }
        const child = forkWorker();
        job.child = child;
        child.on('message', (event: WorkerEvent) => handle(event, child));
        child.on('exit', () => resolve());
        // Retry termination after launch because kill has no effect before startup.
        child.once('spawn', () => { if (job.cancelled) child.kill(); });
        child.postMessage(request);
      });
      job.child = null;
      await cookieWork;

      // Trust only completed parts. Mark any part lacking a completion message as failed.
      const stopped = (): boolean => job.cancelled || state.fatal !== null;
      if (!stopped()) {
        if (input.passwords && !partDone.has('passwords')) result.passwords.error ??= 'failed';
        if (result.cookies.requested && !partDone.has('cookies')) result.cookies.error ??= 'failed';
      }

      // If one file such as the account store fails, import the readable data and report the error too.
      if (!stopped() && input.passwords && logins.length > 0) {
        setPhase('saving-passwords');
        const entries = toEntries(logins, result.passwords.skipped);
        logins.length = 0;
        // Ignore cancellation after replacement starts and passes valid. Report done once saved.
        const saved = await deps.vault.saveMany(partition, entries, { conflict: input.conflict, valid: () => !job.cancelled });
        entries.length = 0;
        if (saved.ok) {
          committed = true;
          result.passwords.added = saved.added;
          result.passwords.updated = saved.updated;
          result.passwords.kept = saved.kept;
          addSkip(result.passwords.skipped, 'full', saved.full);
          addSkip(result.passwords.skipped, 'too-long', saved.tooLong);
        } else if (saved.reason !== 'cancelled') {
          committed = true;
          result.passwords.error = saved.reason === 'no-keyring' ? 'no-keyring' : saved.reason === 'broken' ? 'vault-broken' : 'save-failed';
        }
      }

      if (state.fatal !== null) { result.status = 'failed'; result.error = state.fatal; }
      else if (job.cancelled && !committed) result.status = 'cancelled';
      return result;
    } catch (error) {
      deps.log(/* i18n-keep: App log. */ `다른 브라우저 가져오기가 멈췄어 · ${errorCode(error)}`);
      result.status = 'failed';
      result.error = 'failed';
      return result;
    } finally {
      logins.length = 0;
      if (state.timer) clearTimeout(state.timer);
      sender.removeListener('destroyed', onDestroyed);
      try { job.child?.kill(); } catch { /* Already exited. */ }
      if (state.cookiesPut) {
        try { await deps.sessionOf(partition).cookies.flushStore(); } catch (error) { deps.log(/* i18n-keep: App log. */ `가져온 쿠키를 저장소에 쓰지 못했어 · ${errorCode(error)}`); }
      }
      deps.refreshLogins(partition);
      await rm(tempDir, { recursive: true, force: true }).catch(error => { deps.log(/* i18n-keep: App log. */ `가져오기 임시 폴더를 지우지 못했어 · ${errorCode(error)}`); });
      running = null;
    }
  }

  return {
    async importSources() {
      deps.vaultGuard();
      const browsers = await new Promise<BrowserImportBrowser[]>(resolve => {
        let settled = false;
        const child = forkWorker();
        const end = (list: BrowserImportBrowser[]): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { child.kill(); } catch { /* Already exited. */ }
          resolve(list);
        };
        const timer = setTimeout(() => end([]), SOURCES_TIMEOUT_MS);
        child.on('message', (event: WorkerEvent) => { if (event.t === 'sources') end(event.browsers); });
        child.on('exit', () => end([]));
        child.postMessage({ op: 'sources', platform: process.platform, home: homedir(), env: envOf() } satisfies WorkerRequest);
      });
      return { browsers, platform: platformOf(), target: deps.isShared() ? 'shared' : 'project' };
    },

    async importPick(_projectKey, suppliedPath) {
      deps.vaultGuard();
      let path = suppliedPath;
      if (path === undefined) {
        const options = { properties: ['openFile' as const], filters: [{ name: 'CSV, ZIP', extensions: ['csv', 'zip'] }] };
        const owner = deps.pickWindow();
        const chosen = owner.isDestroyed() ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(owner, options);
        if (chosen.canceled) return null;
        path = chosen.filePaths[0];
      }
      if (!path || !isAbsolute(path) || !['.csv', '.zip'].includes(extname(path).toLowerCase())) return null;
      const file = await identifyFile(path).catch(() => null);
      if (!file) return null;
      picked = { token: randomUUID(), file };
      return { token: picked.token, fileName: basename(path) };
    },

    importFileName(token) {
      return picked?.token === token ? basename(picked.file.path) : undefined;
    },

    importRunning(token) {
      return running !== null && (token === undefined || running.fileToken === token);
    },

    async importStart(projectKey, input, sender) {
      deps.vaultGuard();
      if (running) return failedResult(input, 'busy');
      if (deps.isSwitching()) return failedResult(input, 'switching');
      const job: Job = { cancelled: false, child: null, fileToken: input.source.kind === 'file' ? input.source.token : undefined };
      running = job;
      const finished = run(job, projectKey, input, sender).catch((): BrowserImportResult => failedResult(input, 'failed'));
      deps.hold(finished);
      return finished;
    },

    async importCancel() {
      deps.vaultGuard();
      if (running) cancel(running);
      picked = null;
    },

    async importDeleteFile(token, report) {
      deps.vaultGuard();
      if (running || !picked || picked.token !== token) {
        report?.(running ? 'busy' : 'not-selected');
        return false;
      }
      const selected = picked;
      try {
        const { file } = selected;
        if (!await deleteIdentifiedFile(file, () => picked === selected && !running)) {
          report?.(running || picked !== selected ? 'busy' : 'changed');
          return false;
        }
      } catch (error) {
        deps.log(/* i18n-keep: App log. */ `고른 원본 파일을 지우지 못했어 · ${errorCode(error)}`);
        report?.(errorCode(error));
        return false;
      }
      if (picked === selected) picked = null;
      return true;
    },
  };
}
