/**
 * The app executable runs the lair command bundle (dist/cli/lair.cjs) with ELECTRON_RUN_AS_NODE=1.
 * Use only Node built-ins and src/shared. Exchange a single-line request and reply via the local endpoint in <data-dir>/private/cli-door.json.
 * If the record is missing or the connection is refused, launch the bundled app with --data-dir=<absolute path> --lair-cli-start and wait.
 */
import { spawn } from 'node:child_process';
import { constants, fstatSync, lstatSync, closeSync, openSync, readFileSync, readSync, realpathSync, existsSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  CLI_DATA_DATABASE_FILE, CLI_DATA_DIR_ENV, CLI_DATA_DIR_FLAG, CLI_DEFAULT_DATA_DIR_NAME, CLI_LEGACY_DATA_DIR_NAME, CLI_DOOR_PROTOCOL, CLI_DOOR_RECORD_PATH, CLI_EXIT, CLI_FAILURE_CODES,
  CLI_FAILURE_EXIT, CLI_LAUNCH_WAIT_MS, CLI_LINE_MAX_BYTES, CLI_LIST_DEFAULT_LIMIT, CLI_LIST_MAX_LIMIT, CLI_LOCAL_FAILURE_EXIT, CLI_POLL_INTERVAL_MS,
  CLI_OPS, CLI_QUICK_LIMIT_MS, CLI_SESSION_ID_PATTERN, CLI_START_FLAG, CLI_TEXT_MAX_CHARS, CLI_WAIT_LIMIT_MS, CLI_WAIT_SLACK_MS,
  type CliArgsByOp, type CliDoorRecord, type CliExitCode, type CliFailureCode, type CliLocalFailureCode, type CliOp, type CliRequest,
  type CliResponse, type CliResultByOp, type CliSessionLine,
} from '../shared/cli-door';
import { setUiLanguage, type UiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/cli';

// ---- Result format ----

interface Success { ok: true; json: Record<string, unknown>; human: string }
interface Failure { ok: false; code: CliFailureCode | CliLocalFailureCode; message: string }
type Outcome = Success | Failure;

function failure(code: Failure['code'], message: string): Failure { return { ok: false, code, message }; }

function exitCodeOf(code: Failure['code']): CliExitCode {
  return code in CLI_FAILURE_EXIT ? CLI_FAILURE_EXIT[code as CliFailureCode] : CLI_LOCAL_FAILURE_EXIT[code as CliLocalFailureCode];
}

// ---- Arguments ----

/** Options that take values. All others are flags. */
const VALUE_OPTIONS = new Set([CLI_DATA_DIR_FLAG, '--engine', '--model', '--folder', '--limit']);
const FLAG_OPTIONS = new Set(['--json', '--no-wait', '--help', '--version']);
/** Per-command options, excluding shared --data-dir, --json, --help and --version. */
const COMMAND_OPTIONS: Record<CliOp, readonly string[]> = {
  open: [],
  new: ['--engine', '--model', '--folder', '--no-wait'],
  send: ['--no-wait'],
  status: [],
  list: ['--limit'],
};

interface Parsed {
  command: CliOp;
  json: boolean;
  dataDir: string | undefined;
  options: Map<string, string>;
  positionals: string[];
}
type ParseResult =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'run'; parsed: Parsed }
  | { kind: 'usage'; message: string };

function parseArgs(argv: string[]): ParseResult {
  const options = new Map<string, string>();
  const positionals: string[] = [];
  let literal = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (literal || token === '-' || !token.startsWith('-')) { positionals.push(token); continue; }
    if (token === '--') { literal = true; continue; }
    const equals = token.indexOf('=');
    const name = token.startsWith('--') && equals > 0 ? token.slice(0, equals) : token;
    const inline = name === token ? undefined : token.slice(equals + 1);
    if (!token.startsWith('--') || (!VALUE_OPTIONS.has(name) && !FLAG_OPTIONS.has(name))) return { kind: 'usage', message: t('cli.usage.unknownOption', { name }) };
    if (options.has(name)) return { kind: 'usage', message: t('cli.usage.optionDuplicate', { name }) };
    if (VALUE_OPTIONS.has(name)) {
      const value = inline ?? argv[index + 1];
      if (value === undefined || (inline === undefined && value.startsWith('--'))) return { kind: 'usage', message: t('cli.usage.optionValue', { name }) };
      if (inline === undefined) index += 1;
      options.set(name, value);
    } else {
      if (inline !== undefined) return { kind: 'usage', message: t('cli.usage.unknownOption', { name: token }) };
      options.set(name, '');
    }
  }
  if (options.has('--help')) return { kind: 'help' };
  if (options.has('--version')) return { kind: 'version' };
  // Running lair alone opens the app, just like open.
  const name = positionals.shift() ?? 'open';
  const command = CLI_OPS.find(value => value === name);
  if (!command) return { kind: 'usage', message: t('cli.usage.unknownCommand', { name }) };
  for (const option of options.keys()) {
    if (option === '--json' || option === CLI_DATA_DIR_FLAG) continue;
    if (!COMMAND_OPTIONS[command].includes(option)) return { kind: 'usage', message: t('cli.usage.unknownOption', { name: option }) };
  }
  const dataDir = options.get(CLI_DATA_DIR_FLAG);
  if (dataDir !== undefined && !dataDir) return { kind: 'usage', message: t('cli.usage.dataDirEmpty') };
  const wanted = command === 'send' ? 2 : command === 'new' ? 1 : 0;
  const allowed = command === 'open' ? 1 : wanted;
  if (command === 'send' && positionals.length < 1) return { kind: 'usage', message: t('cli.usage.needSession') };
  if (wanted > positionals.length) return { kind: 'usage', message: t('cli.usage.needText') };
  if (positionals.length > allowed) return { kind: 'usage', message: t('cli.usage.extraArgument', { value: positionals[allowed]! }) };
  return { kind: 'run', parsed: { command, json: options.has('--json'), dataDir, options, positionals } };
}

/** Validate the text argument. '-' reads from stdin. */
async function resolveText(value: string): Promise<{ text: string } | Failure> {
  const raw = value === '-' ? await readStdin() : value;
  if (raw === null) return failure('usage', t('cli.usage.textTooLong', { max: CLI_TEXT_MAX_CHARS }));
  const text = value === '-' ? raw.replace(/\r?\n$/, '') : raw;
  if (!text.trim()) return failure('usage', t(value === '-' ? 'cli.usage.stdinEmpty' : 'cli.usage.needText'));
  if (text.length > CLI_TEXT_MAX_CHARS) return failure('usage', t('cli.usage.textTooLong', { max: CLI_TEXT_MAX_CHARS }));
  return { text };
}

/** Read stdin to EOF. Stop and return null if the limit is exceeded. */
function readStdin(): Promise<string | null> {
  return new Promise((settle, reject) => {
    const chunks: string[] = [];
    let length = 0;
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      settle(value);
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      length += chunk.length;
      // Allow just enough extra input to strip one trailing newline (\r\n).
      if (length > CLI_TEXT_MAX_CHARS + 2) { process.stdin.destroy(); finish(null); return; }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => finish(chunks.join('')));
    process.stdin.on('error', error => { if (!settled) { settled = true; reject(error); } });
  });
}

/** Absolute path resolved from the current directory. */
function absolutePath(value: string): string { return resolve(process.cwd(), value); }

// ---- Language and data directory ----

/** Use Korean if the first nonempty value among LC_ALL, LC_MESSAGES and LANG starts with ko, otherwise English. Ignore the UI language setting. */
function detectLanguage(): UiLanguage {
  const value = [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG].find(item => item) ?? '';
  return value.toLowerCase().startsWith('ko') ? 'ko' : 'en';
}

/**
 * Match resolveDataDirectory in src/desktop/single-instance.ts. Use appData/'Lair Next Development'
 * if it contains lair.sqlite, otherwise appData/'Lair'. Leave files in place without creating links.
 */
function defaultDataDir(): string {
  const appData = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? (process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'))
      : (process.env.XDG_CONFIG_HOME || join(homedir(), '.config'));
  const legacy = join(appData, CLI_LEGACY_DATA_DIR_NAME);
  return existsSync(join(legacy, CLI_DATA_DATABASE_FILE)) ? legacy : join(appData, CLI_DEFAULT_DATA_DIR_NAME);
}

/** --data-dir > LAIR_NEXT_DATA_DIR > default directory. Resolve relative paths from the current directory. */
function chooseDataDir(flag: string | undefined): string {
  return absolutePath(flag || process.env[CLI_DATA_DIR_ENV] || defaultDataDir());
}

function realOrSame(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

// ---- Endpoint record ----

type RecordRead = { kind: 'missing' } | { kind: 'ok'; record: CliDoorRecord } | { kind: 'failed'; failure: Failure };

function recordPath(dataDir: string): string { return join(dataDir, ...CLI_DOOR_RECORD_PATH.split('/')); }

function errnoOf(error: unknown): string { return (error as NodeJS.ErrnoException | undefined)?.code ?? ''; }

/**
 * On Unix, use lstat to require a regular file owned by this user with no group or other permissions (code 4 on failure).
 * Verify file identity with fstat after opening. A protocol mismatch returns code 4 without replacing or restarting the app.
 */
function readDoorRecord(dataDir: string): RecordRead {
  const path = recordPath(dataDir);
  const unsafe = (): RecordRead => ({ kind: 'failed', failure: failure('record', t('cli.fail.recordUnsafe')) });
  const unix = process.platform !== 'win32' && typeof process.getuid === 'function';
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.size > CLI_LINE_MAX_BYTES) return unsafe();
    if (unix && (before.uid !== process.getuid!() || (before.mode & 0o077) !== 0)) return unsafe();
    const descriptor = openSync(path, constants.O_RDONLY | (unix ? constants.O_NOFOLLOW : 0));
    try {
      const after = fstatSync(descriptor);
      if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev) return unsafe();
      if (unix && (after.uid !== process.getuid!() || (after.mode & 0o077) !== 0)) return unsafe();
      const buffer = Buffer.alloc(Math.min(after.size, CLI_LINE_MAX_BYTES));
      let filled = 0;
      while (filled < buffer.length) {
        const count = readSync(descriptor, buffer, filled, buffer.length - filled, filled);
        if (count === 0) break;
        filled += count;
      }
      return parseDoorRecord(buffer.subarray(0, filled).toString('utf8'));
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    const code = errnoOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    if (code === 'EACCES' || code === 'EPERM') return { kind: 'failed', failure: failure('permission', t('cli.fail.permission', { path })) };
    if (code === 'ELOOP') return unsafe();
    return { kind: 'failed', failure: failure('record', t('cli.fail.recordBroken')) };
  }
}

function parseDoorRecord(text: string): RecordRead {
  const broken: RecordRead = { kind: 'failed', failure: failure('record', t('cli.fail.recordBroken')) };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return broken; }
  if (!value || typeof value !== 'object') return broken;
  const record = value as Partial<Record<keyof CliDoorRecord, unknown>>;
  if (record.protocol !== CLI_DOOR_PROTOCOL) return { kind: 'failed', failure: failure('protocol', t('cli.fail.protocol')) };
  if (typeof record.address !== 'string' || !record.address || typeof record.token !== 'string' || !record.token || typeof record.dataDir !== 'string') return broken;
  return { kind: 'ok', record: value as CliDoorRecord };
}

// ---- Connection ----

type Exchange =
  | { kind: 'response'; response: CliResponse }
  | { kind: 'refused' }
  | { kind: 'connect-failed'; code: string; reason: string }
  | { kind: 'lost' }
  | { kind: 'too-long' }
  | { kind: 'broken' }
  | { kind: 'timeout' };

/** Exchange a single-line request and reply. Never retry once the request has been sent. */
function exchange(address: string, line: string, limitMs: number): Promise<Exchange> {
  return new Promise(settle => {
    let done = false;
    let sent = false;
    let received = Buffer.alloc(0);
    const socket = connect(address);
    const timer = setTimeout(() => finish({ kind: 'timeout' }), limitMs);
    function finish(result: Exchange): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      settle(result);
    }
    socket.on('connect', () => {
      sent = true;
      socket.write(line);
    });
    socket.on('data', chunk => {
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(0x0a);
      if (newline < 0) {
        if (received.length > CLI_LINE_MAX_BYTES) finish({ kind: 'too-long' });
        return;
      }
      if (newline > CLI_LINE_MAX_BYTES) { finish({ kind: 'too-long' }); return; }
      const response = parseResponse(received.subarray(0, newline).toString('utf8'));
      finish(response ? { kind: 'response', response } : { kind: 'broken' });
    });
    socket.on('error', error => {
      if (sent) { finish({ kind: 'lost' }); return; }
      const code = errnoOf(error);
      finish(code === 'ECONNREFUSED' || code === 'ENOENT' ? { kind: 'refused' } : { kind: 'connect-failed', code, reason: error.message });
    });
    // A disconnect before a complete reply leaves the outcome unknown.
    socket.on('close', () => finish(sent ? { kind: 'lost' } : { kind: 'refused' }));
  });
}

function parseResponse(text: string): CliResponse | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const response = value as { ok?: unknown; dataDir?: unknown; result?: unknown; code?: unknown; message?: unknown };
  if (response.ok === true) {
    if (typeof response.dataDir !== 'string' || !response.result || typeof response.result !== 'object') return null;
    return { ok: true, dataDir: response.dataDir, result: response.result as CliResultByOp[CliOp] };
  }
  if (response.ok !== false) return null;
  const code = CLI_FAILURE_CODES.find(item => item === response.code) ?? 'internal';
  return { ok: false, code, ...(typeof response.message === 'string' ? { message: response.message } : {}) };
}

// ---- App launch ----

/** Inheriting these variables could run the child app as Node or change its loader. */
const CHILD_ENV_REMOVED = ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_REPL_EXTERNAL_MODULE'];

interface Launch { executable: string; args: string[]; viaOpen: boolean }

/**
 * Packaged builds place this bundle at <resources>/app/dist/cli/lair.cjs. Resources live in *.app/Contents/Resources
 * on macOS and in resources beside the executable elsewhere. In development, Electron from node_modules runs the
 * repository's dist/cli/lair.cjs outside that location, so pass the repository root (parent of dist) as the first app argument.
 */
function planLaunch(dataDir: string): Launch {
  const executable = realOrSame(process.execPath);
  const script = realOrSame(__filename);
  const appFolder = resolve(dirname(script), '..', '..');
  const macApp = process.platform === 'darwin' ? /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable)?.[1] : undefined;
  const resources = macApp ? join(macApp, 'Contents', 'Resources') : join(dirname(executable), 'resources');
  const packaged = basename(appFolder) === 'app' && resolve(appFolder, '..') === realOrSame(resources);
  const appArgs = [...(packaged ? [] : [appFolder]), `${CLI_DATA_DIR_FLAG}=${dataDir}`, CLI_START_FLAG];
  if (macApp) return { executable: 'open', args: ['-n', '-a', macApp, '--args', ...appArgs], viaOpen: true };
  return { executable: process.execPath, args: appArgs, viaOpen: false };
}

/** Launch the app. Report EACCES and EPERM separately to prevent retries. */
function launchApp(dataDir: string): Promise<{ ok: true } | { ok: false; permission: boolean; reason: string }> {
  const plan = planLaunch(dataDir);
  const env = { ...process.env };
  for (const name of CHILD_ENV_REMOVED) delete env[name];
  return new Promise(settle => {
    const child = spawn(plan.executable, plan.args, { shell: false, detached: true, stdio: 'ignore', env });
    child.once('error', error => {
      const code = errnoOf(error);
      settle({ ok: false, permission: code === 'EACCES' || code === 'EPERM', reason: error.message });
    });
    if (plan.viaOpen) {
      // open exits after handing off the app. Keep it referenced so the event loop lasts until exit and a nonzero status can signal failure.
      child.once('exit', code => settle(code === 0 ? { ok: true } : { ok: false, permission: false, reason: `open exit ${code}` }));
    } else {
      // Detach the app so it outlives the command.
      child.once('spawn', () => {
        child.unref();
        settle({ ok: true });
      });
    }
  });
}

function sleep(ms: number): Promise<void> { return new Promise(done => setTimeout(done, ms)); }

// ---- Single request ----

type DoorResult<Op extends CliOp> = { ok: true; result: CliResultByOp[Op] } | Failure;
type Attempt<Op extends CliOp> = { kind: 'launch' } | { kind: 'done'; result: DoorResult<Op> };

function mapExchange<Op extends CliOp>(exchanged: Exchange, dataDir: string): Attempt<Op> {
  const done = (result: DoorResult<Op>): Attempt<Op> => ({ kind: 'done', result });
  switch (exchanged.kind) {
    case 'refused': return { kind: 'launch' };
    case 'connect-failed': {
      const permission = exchanged.code === 'EACCES' || exchanged.code === 'EPERM';
      return done(permission ? failure('permission', t('cli.fail.permission', { path: dataDir })) : failure('unreachable', t('cli.fail.connect', { reason: exchanged.reason })));
    }
    case 'lost': return done(failure('lost', t('cli.fail.lost')));
    case 'too-long': return done(failure('response', t('cli.fail.responseTooLong')));
    case 'broken': return done(failure('response', t('cli.fail.responseBroken')));
    case 'timeout': return done(failure('timeout', t('cli.fail.timeout')));
    case 'response': {
      const { response } = exchanged;
      if (!response.ok) return done(failure(response.code, t(`cli.code.${response.code}`)));
      // Compare real paths to verify the responding app uses the selected data directory.
      if (response.dataDir !== realOrSame(dataDir)) return done(failure('data-dir', t('cli.fail.dataDirMismatch')));
      return done({ ok: true, result: response.result as unknown as CliResultByOp[Op] });
    }
  }
}

async function callDoor<Op extends CliOp>(dataDir: string, op: Op, args: CliArgsByOp[Op], limitMs: number): Promise<DoorResult<Op>> {
  const attempt = async (): Promise<Attempt<Op>> => {
    const read = readDoorRecord(dataDir);
    if (read.kind === 'missing') return { kind: 'launch' };
    if (read.kind === 'failed') return { kind: 'done', result: read.failure };
    const request: CliRequest | { protocol: number; token: string; op: Op; args: CliArgsByOp[Op] } = { protocol: CLI_DOOR_PROTOCOL, token: read.record.token, op, args };
    const line = `${JSON.stringify(request)}\n`;
    if (Buffer.byteLength(line) > CLI_LINE_MAX_BYTES) {
      return { kind: 'done', result: failure('usage', t('cli.usage.requestTooLarge', { kb: CLI_LINE_MAX_BYTES / 1024 })) };
    }
    return mapExchange<Op>(await exchange(read.record.address, line, limitMs), dataDir);
  };
  const first = await attempt();
  if (first.kind === 'done') return first.result;
  // Allow self-launch only under Electron. Plain Node would launch itself as the app.
  if (!process.versions.electron) return failure('unreachable', t('cli.fail.notElectron'));
  // Before launch, reject existing non-directory paths to avoid an app error dialog. The app creates missing directories.
  if (existsSync(dataDir) && !statSync(dataDir).isDirectory()) return failure('unreachable', t('cli.fail.noDataDir', { path: dataDir }));
  const launched = await launchApp(dataDir);
  if (!launched.ok) {
    return launched.permission ? failure('permission', t('cli.fail.permission', { path: process.execPath })) : failure('unreachable', t('cli.fail.launchStart', { reason: launched.reason }));
  }
  const deadline = Date.now() + CLI_LAUNCH_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(CLI_POLL_INTERVAL_MS);
    const next = await attempt();
    if (next.kind === 'done') return next.result;
  }
  return failure('unreachable', t('cli.fail.launch', { seconds: CLI_LAUNCH_WAIT_MS / 1000 }));
}

// ---- Output ----

/** Strip control characters, including terminal escapes, from app text. */
function plain(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ');
}

function sessionLine(session: CliSessionLine): string {
  return [session.id, session.status, session.engine, session.title].map(plain).join('  ');
}

function sessionLines(sessions: CliSessionLine[], empty: 'cli.ok.noSessions' | 'cli.ok.noBusySessions' = 'cli.ok.noSessions'): string {
  return sessions.length ? sessions.map(sessionLine).join('\n') : t(empty);
}

function sentOutcome(result: CliResultByOp['new']): Success {
  if (result.status === 'sent') return { ok: true, json: { ...result }, human: t('cli.ok.sent', { sessionId: plain(result.sessionId) }) };
  return { ok: true, json: { ...result }, human: t(result.held ? 'cli.ok.held' : 'cli.ok.prepared') };
}

function emit(outcome: Outcome, json: boolean): void {
  if (outcome.ok) {
    process.stdout.write(`${json ? JSON.stringify({ ok: true, ...outcome.json }) : outcome.human}\n`);
    process.exitCode = CLI_EXIT.ok;
    return;
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, code: outcome.code, message: outcome.message })}\n`);
  else process.stderr.write(`${outcome.message}\n`);
  process.exitCode = exitCodeOf(outcome.code);
}

// ---- Commands ----

function readVersion(): string {
  try {
    const value = JSON.parse(readFileSync(join(dirname(__filename), '..', '..', 'package.json'), 'utf8')) as { version?: unknown };
    return typeof value.version === 'string' ? value.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Connection timeout for new and send depends on whether they wait for the user to send from the app. */
function limitFor(wait: boolean): number { return wait ? CLI_WAIT_LIMIT_MS + CLI_WAIT_SLACK_MS : CLI_QUICK_LIMIT_MS; }

/** Extract the ID from a session ID or lair://session/<id>. Return null for invalid input. */
function sessionIdOf(value: string): string | null {
  const id = value.startsWith('lair://') ? /^lair:\/\/session\/([^/?#]+)\/?$/.exec(value)?.[1] : value;
  return id && CLI_SESSION_ID_PATTERN.test(id) ? id : null;
}

async function run(parsed: Parsed, dataDir: string): Promise<Outcome> {
  const { command, options, positionals } = parsed;
  const wait = !options.has('--no-wait');
  if (command === 'open') {
    const folder = positionals[0] === undefined ? undefined : absolutePath(positionals[0]);
    const done = await callDoor(dataDir, 'open', folder === undefined ? {} : { folder }, CLI_QUICK_LIMIT_MS);
    if (!done.ok) return done;
    return { ok: true, json: { ...done.result }, human: t(done.result.prepared ? 'cli.ok.openPrepared' : 'cli.ok.open') };
  }
  if (command === 'new' || command === 'send') {
    const session = command === 'send' ? sessionIdOf(positionals[0]!) : null;
    if (command === 'send' && !session) return failure('usage', t('cli.usage.badSession'));
    const written = await resolveText(positionals[command === 'send' ? 1 : 0]!);
    if (!('text' in written)) return written;
    if (command === 'send') {
      const done = await callDoor(dataDir, 'send', { session: session!, text: written.text, wait }, limitFor(wait));
      return done.ok ? sentOutcome(done.result) : done;
    }
    const args: CliArgsByOp['new'] = { text: written.text, wait };
    const folder = options.get('--folder');
    if (folder !== undefined) args.folder = absolutePath(folder);
    const engine = options.get('--engine');
    if (engine !== undefined) args.engine = engine;
    const model = options.get('--model');
    if (model !== undefined) args.model = model;
    const done = await callDoor(dataDir, 'new', args, limitFor(wait));
    return done.ok ? sentOutcome(done.result) : done;
  }
  if (command === 'status') {
    const done = await callDoor(dataDir, 'status', {}, CLI_QUICK_LIMIT_MS);
    if (!done.ok) return done;
    const { counts, sessions } = done.result;
    return { ok: true, json: { ...done.result }, human: `${t('cli.ok.statusCounts', counts)}\n${sessionLines(sessions, 'cli.ok.noBusySessions')}` };
  }
  const rawLimit = options.get('--limit');
  const limit = rawLimit === undefined ? CLI_LIST_DEFAULT_LIMIT : /^\d{1,4}$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (limit < 1 || limit > CLI_LIST_MAX_LIMIT) return failure('usage', t('cli.usage.badLimit'));
  const done = await callDoor(dataDir, 'list', { limit }, CLI_QUICK_LIMIT_MS);
  return done.ok ? { ok: true, json: { ...done.result }, human: sessionLines(done.result.sessions) } : done;
}

async function main(argv: string[]): Promise<void> {
  setUiLanguage(detectLanguage());
  const parsed = parseArgs(argv);
  if (parsed.kind === 'help') { process.stdout.write(`${t('cli.help')}\n`); return; }
  if (parsed.kind === 'version') { process.stdout.write(`${t('cli.version', { version: readVersion() })}\n`); return; }
  if (parsed.kind === 'usage') { emit(failure('usage', parsed.message), argv.includes('--json')); return; }
  try {
    emit(await run(parsed.parsed, chooseDataDir(parsed.parsed.dataDir)), parsed.parsed.json);
  } catch (error) {
    emit(failure('response', error instanceof Error ? error.message : t('cli.fail.unknown')), parsed.parsed.json);
  }
}

void main(process.argv.slice(2));
