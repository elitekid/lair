// Electron runs dist/cli/lair.cjs with ELECTRON_RUN_AS_NODE=1.
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CLI_DATA_DATABASE_FILE, CLI_DATA_DIR_ENV, CLI_DATA_DIR_FLAG, CLI_DEFAULT_DATA_DIR_NAME, CLI_LEGACY_DATA_DIR_NAME,
  CLI_DOOR_PROTOCOL, CLI_DOOR_RECORD_PATH, CLI_EXIT, CLI_FAILURE_CODES, CLI_FAILURE_EXIT, CLI_LAUNCH_WAIT_MS,
  CLI_LINE_MAX_BYTES, CLI_LIST_DEFAULT_LIMIT, CLI_LIST_MAX_LIMIT, CLI_LOCAL_FAILURE_EXIT, CLI_POLL_INTERVAL_MS,
  CLI_OPS, CLI_QUICK_LIMIT_MS, CLI_SESSION_ID_PATTERN, CLI_START_FLAG, CLI_TEXT_MAX_CHARS, CLI_WAIT_LIMIT_MS, CLI_WAIT_SLACK_MS,
  type CliFailureCode, type CliLocalFailureCode, type CliResultByOp,
} from '../shared/cli-door';
import { setUiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/cli';

type Code = CliFailureCode | CliLocalFailureCode;
type Plan = {
  json: boolean; key: string; value: string;
  op: string; dir: string; address: string; line: string; ms: number;
  launchkey: '' | 'cli.fail.notElectron' | 'cli.fail.noDataDir'; exe: string; args: string[]; via: boolean;
} & ({ kind: 'error'; code: Code } | { kind: 'help' | 'version' | 'stdin' | 'missing' | 'run'; code: '' });
type Reply = CliResultByOp['status']['counts'] & {
  code: Code | ''; key: string; value: string; tail: string; json: string;
};
interface Door {
  cldPlan(settings: ReturnType<typeof config>, argv: string[], ready: boolean, overflow: boolean, input: string, retry: boolean): Promise<Plan>;
  cldReply(bytes: Buffer, op: string, dir: string, json: boolean, codes: readonly string[], maximum: number): Promise<Reply>;
}

function config() {
  // Lower the shared ASCII character class and its repetition bounds into plain data.
  const [, min, max] = /\{(\d+),(\d+)\}\$$/.exec(CLI_SESSION_ID_PATTERN.source)!;
  const alphabet = Array.from({ length: 128 }, (_, i) =>
    CLI_SESSION_ID_PATTERN.test(String.fromCharCode(i).repeat(Number(min))) ? '1' : '0').join('');
  return {
    cwd: process.cwd(), home: homedir(), appdata: process.env.APPDATA ?? '', xdg: process.env.XDG_CONFIG_HOME ?? '',
    envdir: process.env[CLI_DATA_DIR_ENV] ?? '', mac: process.platform === 'darwin', uid: process.getuid?.() ?? -1,
    electron: !!process.versions.electron, executable: process.execPath, script: __filename,
    flag: CLI_DATA_DIR_FLAG, start: CLI_START_FLAG, legacy: CLI_LEGACY_DATA_DIR_NAME, database: CLI_DATA_DATABASE_FILE,
    defaultdir: CLI_DEFAULT_DATA_DIR_NAME, record: CLI_DOOR_RECORD_PATH, protocol: CLI_DOOR_PROTOCOL,
    line: CLI_LINE_MAX_BYTES, chars: CLI_TEXT_MAX_CHARS, defaultlimit: CLI_LIST_DEFAULT_LIMIT, maxlimit: CLI_LIST_MAX_LIMIT,
    quick: CLI_QUICK_LIMIT_MS, wait: CLI_WAIT_LIMIT_MS + CLI_WAIT_SLACK_MS, ops: CLI_OPS, alphabet, minid: Number(min), maxid: Number(max),
  };
}

// The app reports its data directory through the same Node call, so both sides spell it alike.
function realOrSame(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch { return 'unknown'; }
}

function translated(key: string, value: string): string {
  switch (key) {
    case 'cli.version': return t(key, { version: readVersion() });
    case 'cli.usage.unknownOption':
    case 'cli.usage.unknownCommand':
    case 'cli.usage.optionDuplicate':
    case 'cli.usage.optionValue': return t(key, { name: value });
    case 'cli.usage.extraArgument': return t(key, { value });
    case 'cli.usage.textTooLong': return t(key, { max: CLI_TEXT_MAX_CHARS });
    case 'cli.usage.requestTooLarge': return t(key, { kb: CLI_LINE_MAX_BYTES / 1024 });
    case 'cli.fail.permission':
    case 'cli.fail.noDataDir': return t(key, { path: value });
    case 'cli.ok.sent': return t(key, { sessionId: value });
    case '': return value;
    default: return t.plain(key) ?? t('cli.fail.unknown');
  }
}

function fail(json: boolean, code: Code, message: string): void {
  if (json) process.stdout.write(JSON.stringify({ ok: false, code, message }) + '\n');
  else process.stderr.write(message + '\n');
  process.exitCode = code in CLI_FAILURE_EXIT ? CLI_FAILURE_EXIT[code as CliFailureCode] : CLI_LOCAL_FAILURE_EXIT[code as CliLocalFailureCode];
}

function emit(reply: Reply, json: boolean): void {
  if (reply.code) return fail(json, reply.code, translated(reply.key, reply.value));
  const text = json ? reply.json : reply.key === 'cli.ok.statusCounts'
    ? t(reply.key, reply) + '\n' + translated(reply.tail, reply.value)
    : translated(reply.key, reply.value);
  process.stdout.write(text + '\n');
  process.exitCode = CLI_EXIT.ok;
}

async function readStdin(): Promise<string | null> {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    // Keep room for a final CRLF. Breaking iteration destroys the stream.
    if (input.length + chunk.length > CLI_TEXT_MAX_CHARS + 2) return null;
    input += chunk;
  }
  return input;
}

interface Failure { code: Code; message: string }
function permission(code: string | undefined): boolean { return code === 'EACCES' || code === 'EPERM'; }
function denied(path: string): Failure { return { code: 'permission', message: t('cli.fail.permission', { path }) }; }

// Only a pre-write refusal returns null. Once connected, even an ambiguous close is terminal.
function exchange(plan: Plan): Promise<Buffer | Failure | null> {
  return new Promise(settle => {
    const socket = connect(plan.address);
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    let sent = false;
    const timer = setTimeout(() => finish({ code: 'timeout', message: t('cli.fail.timeout') }), plan.ms);
    function finish(result: Buffer | Failure | null): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      settle(result);
    }
    function lost(): void { finish({ code: 'lost', message: t('cli.fail.lost') }); }
    socket.once('connect', () => {
      if (done) return;
      sent = true;
      socket.write(plan.line);
    });
    socket.on('data', chunk => {
      if (done) return;
      const newline = chunk.indexOf(0x0a);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      size += part.length;
      if (size > CLI_LINE_MAX_BYTES) return finish({ code: 'response', message: t('cli.fail.responseTooLong') });
      chunks.push(part);
      if (newline >= 0) finish(Buffer.concat(chunks, size));
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (sent) return lost();
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') return finish(null);
      finish(permission(error.code) ? denied(plan.dir) : { code: 'unreachable', message: t('cli.fail.connect', { reason: error.message }) });
    });
    socket.once('close', () => sent ? lost() : finish(null));
  });
}

function launch(plan: Plan): Promise<Failure | null> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.NODE_REPL_EXTERNAL_MODULE;
  const failed = (reason: string): Failure => ({ code: 'unreachable', message: t('cli.fail.launchStart', { reason }) });
  return new Promise(settle => {
    const child = spawn(plan.exe, plan.args, { shell: false, detached: true, stdio: 'ignore', env });
    child.once('error', (error: NodeJS.ErrnoException) => settle(permission(error.code) ? denied(process.execPath) : failed(error.message)));
    if (plan.via) {
      child.once('exit', code => settle(code === 0 ? null : failed('open exit ' + code)));
    } else {
      child.once('spawn', () => { child.unref(); settle(null); });
    }
  });
}

async function main(argv: string[]): Promise<void> {
  const { LC_ALL, LC_MESSAGES, LANG } = process.env;
  setUiLanguage((LC_ALL || LC_MESSAGES || LANG || '').toLowerCase().startsWith('ko') ? 'ko' : 'en');
  let json = false;
  try {
    // Both the repository and resources/app contain dist/{cli,documents/native}.
    const door = require(join(__dirname, '../documents/native', `assets-${process.platform}-${process.arch}.node`)) as Door;
    const settings = config();
    let input: string | null | undefined;
    let deadline = 0;
    for (;;) {
      const plan = await door.cldPlan(settings, argv, input !== undefined, input === null, input ?? '', deadline !== 0);
      json = plan.json;
      if (plan.kind === 'help' || plan.kind === 'version') { process.stdout.write(translated(plan.key, '') + '\n'); return; }
      if (plan.kind === 'error') return fail(json, plan.code, translated(plan.key, plan.value));
      if (plan.kind === 'stdin') { input = await readStdin(); continue; }
      if (plan.kind === 'run') {
        const result = await exchange(plan);
        if (Buffer.isBuffer(result)) return emit(await door.cldReply(result, plan.op, realOrSame(plan.dir), json, CLI_FAILURE_CODES, CLI_LINE_MAX_BYTES), json);
        if (result) return fail(json, result.code, result.message);
      }
      if (!deadline) {
        if (plan.launchkey) return fail(json, 'unreachable', translated(plan.launchkey, plan.dir));
        const failure = await launch(plan);
        if (failure) return fail(json, failure.code, failure.message);
        settings.envdir = plan.dir;
        deadline = Date.now() + CLI_LAUNCH_WAIT_MS;
      }
      if (Date.now() >= deadline) return fail(json, 'unreachable', t('cli.fail.launch', { seconds: CLI_LAUNCH_WAIT_MS / 1000 }));
      await new Promise<void>(done => setTimeout(done, CLI_POLL_INTERVAL_MS));
    }
  } catch (error) {
    fail(json, 'response', error instanceof Error ? error.message : t('cli.fail.unknown'));
  }
}

void main(process.argv.slice(2));
