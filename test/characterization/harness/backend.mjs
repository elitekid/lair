// Launch the real backend in a Node child process, issue requests and shut it down.
// Use a single IPC { message } envelope and match responses by id without fixed sleeps.
// Scenarios use node:sqlite on the same lair.sqlite file as the backend's separate SQLite copy in a .node module. A worker thread would share the process.
// SQLite copies in one process cannot see each other's POSIX locks. Closing the test connection can then delete the backend WAL as if it were the last connection
// (https://www.sqlite.org/howtocorrupt.html section 2.2), hiding backend writes from other connections.
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const WORKER_FILE = resolve(HERE, '..', '..', '..', 'dist', 'char', 'backend-worker.cjs');
// Use the desktop entry point (previewBrowser: true) only for startBackend with desktop: true.
export const DESKTOP_WORKER_FILE = resolve(HERE, '..', '..', '..', 'dist', 'char', 'backend-worker-desktop.cjs');
// Read ENGINE_IDS from src/shared/contracts.ts via the gate entry bundle's re-export to avoid duplicating the list.
const { ENGINE_IDS } = createRequire(import.meta.url)(resolve(HERE, '..', '..', '..', 'dist', 'char', 'gate-entry.cjs'));
// Guard against hangs. Normal runs never wait this long.
const START_LIMIT_MS = 60_000;
const CLOSE_LIMIT_MS = 30_000;
const REQUEST_LIMIT_MS = 30_000;

/** Create the data directory and isolated home under one temporary root. */
export async function makeSandbox() {
  // The app treats macOS and Linux temporary paths (/var and /tmp) as system directories. Rejecting default folders under isolated homes there changes stored rows compared with Windows or real homes.
  // It also marks files under os.tmpdir() as temporary on every platform, Windows included. So use .cache/lair-char under the user home.
  // Fall back to temporary storage for unwritable homes such as HOME=/nonexistent. System directory checks may then affect app and delegation settings tests.
  let base = join(homedir(), '.cache', 'lair-char');
  try { await mkdir(base, { recursive: true }); } catch { base = tmpdir(); }
  // Resolve the macOS /var symlink to /private/var so attachment and export checks allow the paths.
  const root = await realpath(await mkdtemp(join(base, 'lair-char-')));
  const home = join(root, 'home');
  const directory = join(root, 'data');
  await mkdir(home, { recursive: true });
  await mkdir(directory, { recursive: true });
  // A fake engine's .exe stays locked on Windows until its process is gone. Retry the removal there.
  const retry = process.platform === 'win32' ? { maxRetries: 10, retryDelay: 100 } : {};
  return { root, home, directory, remove: () => rm(root, { recursive: true, force: true, ...retry }) };
}

/** Restrict the environment to temporary storage to avoid reading the user home, engine CLIs or login files. */
function isolatedEnv(home, root) {
  const env = {
    HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CACHE_HOME: join(home, '.cache'),
    PATH: gitPath(),
  };
  // Point each engine at a missing temporary file. Unusable explicit paths disable automatic discovery
  // (src/backend/engine-locate.ts), preventing local engine CLIs from running.
  // Windows starts an installed fake only as <engine>.exe (talking-engines.mjs installs it before the backend starts).
  // Without one, keep the missing path as it is, since recordings may contain it.
  for (const engine of ENGINE_IDS) {
    const path = join(root, 'no-engine', engine);
    env[`LAIR_NEXT_${engine.toUpperCase()}_BIN`] = process.platform === 'win32' && existsSync(`${path}.exe`) ? `${path}.exe` : path;
  }
  // Windows needs this value to load system libraries. It points to no user files.
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  // On Windows findGit in src/backend/git-changes.ts also checks Git\cmd under both directories.
  if (process.platform === 'win32') {
    for (const name of ['ProgramFiles', 'ProgramFiles(x86)']) if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

/** Use the Node directory. If it lacks git, append the directory of the first git on the parent PATH so git need not be installed beside Node. */
function gitPath() {
  const nodeFolder = dirname(process.execPath);
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  if (existsSync(join(nodeFolder, name))) return nodeFolder;
  const key = Object.keys(process.env).find(item => item.toUpperCase() === 'PATH') ?? 'PATH';
  const folder = (process.env[key] ?? '').split(delimiter).find(item => item && isAbsolute(item) && existsSync(join(item, name)));
  return folder ? [nodeFolder, folder].join(delimiter) : nodeFolder;
}

/**
 * Start the backend for directory and return the following interface.
 * - request(request, { remote?, tempVisible? }) → { value } | { error, code?, i18n?, rejectedSend? }
 * - close() sends a shutdown request and waits for backend exit. Repeated calls are safe.
 * - events holds events without IDs, such as changed and notice.
 */
// Include hostContext({ hostId, bootGeneration }) in startup data only when supplied for receipt scenarios.
export async function startBackend({ directory, home, root = dirname(home), desktop = false, hostContext, workerFile = desktop ? DESKTOP_WORKER_FILE : WORKER_FILE }) {
  const workerData = { directory, readyMeta: { node: process.version, pid: process.pid }, ...(hostContext ? { hostContext } : {}) };
  const worker = fork(workerFile, [JSON.stringify(workerData)], {
    env: isolatedEnv(home, root),
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const output = [];
  // Keep chunks separate per stream. output() joins each stream before combining them to avoid interleaving partial lines.
  const byStream = [[], []];
  for (const [index, stream] of [worker.stdout, worker.stderr].entries()) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      output.push(chunk); if (output.length > 200) output.shift();
      byStream[index].push(chunk); if (byStream[index].length > 200) byStream[index].shift();
    });
  }
  const events = [];
  const pending = new Map();
  let nextId = 0;
  let exited = false;
  let failure = null;
  // Preserve errors from worker exit before shutdown so close() can fail the session.
  let unexpectedExit = null;
  let closeRequested = false;
  let onReady;
  const ready = new Promise((resolve, reject) => { onReady = { resolve, reject }; });
  let onExit;
  const exit = new Promise(resolve => { onExit = resolve; });

  const settleAll = (error) => { for (const [, entry] of pending) entry.reject(error); pending.clear(); };
  worker.on('message', data => {
    const message = data?.message ?? data;
    if (message?.kind === 'ready') { onReady.resolve(); return; }
    if (message?.kind === 'fatal') { failure = new Error(`백엔드 기동 실패: ${message.error}`); onReady.reject(failure); return; }
    if (message?.kind === 'response' && typeof message.id === 'string') {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if ('error' in message) {
        const { kind, id, ...rest } = message;
        entry.resolve(rest);
      } else entry.resolve({ value: message.value });
      return;
    }
    events.push(message);
  });
  worker.on('error', error => { failure = error; onReady.reject(error); settleAll(error); });
  worker.on('exit', (status, signal) => {
    const code = status ?? signal;
    exited = true;
    if (!closeRequested && !unexpectedExit) {
      unexpectedExit = new Error(`백엔드 프로세스가 닫기 요청 전에 끝났어(종료 코드 ${code}).\n${output.join('')}`);
      failure ??= unexpectedExit;
    }
    const error = failure ?? new Error('백엔드 프로세스가 끝났어.');
    onReady.reject(error); settleAll(error);
    onExit(code);
  });

  const guard = (promise, ms, what) => {
    let timer;
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}이 ${ms}ms 안에 끝나지 않았어.\n${output.join('')}`)), ms); });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
  };

  // Terminate immediately and wait for exit, like worker terminate.
  const terminate = () => { if (!exited) worker.kill('SIGKILL'); return exit; };
  try {
    await guard(ready, START_LIMIT_MS, '백엔드 기동');
  } catch (error) {
    await terminate();
    throw error;
  }

  // After limit, release pending entries and timers and reject stalled requests. Session finally calls close() for shutdown and temporary cleanup.
  const send = (request, options = {}, limit = REQUEST_LIMIT_MS) => {
    if (exited) return Promise.reject(failure ?? new Error('백엔드 프로세스가 이미 끝났어.'));
    const id = `char-${++nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`요청 ${id}(${request?.kind ?? '?'})이 ${limit}ms 안에 끝나지 않았어.\n${output.join('')}`));
      }, limit);
      pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      worker.send({ message: { id, request, ...(options.remote ? { remote: true } : {}), ...(options.tempVisible ? { tempVisible: true } : {}), ...(options.insideOnly ? { insideOnly: true } : {}) } });
    });
  };

  let closing = null;
  const close = () => {
    closing ??= (async () => {
      if (!exited) {
        closeRequested = true;
        try { await guard(send({ kind: 'close' }, {}, CLOSE_LIMIT_MS), CLOSE_LIMIT_MS, '백엔드 닫기'); }
        catch (error) { if (!exited) { await terminate(); throw error; } }
      }
      const code = await guard(exit, CLOSE_LIMIT_MS, '백엔드 프로세스 종료').catch(async error => { await terminate(); throw error; });
      if (unexpectedExit) throw unexpectedExit;
      if (code !== 0) throw new Error(`백엔드 프로세스가 비정상 종료 코드 ${code} 로 끝났어.\n${output.join('')}`);
    })();
    return closing;
  };

  /** Die like a killed app: no shutdown request, so running turns stay open in the database. */
  const crash = () => { closeRequested = true; return terminate(); };

  // Send main-process messages without IDs or responses. Do nothing after exit.
  const post = message => { if (!exited) worker.send({ message }); };
  return { request: send, post, close, crash, events, output: () => byStream.map(chunks => chunks.join('')).join('\n'), isExited: () => exited };
}
