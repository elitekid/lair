import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { resolveDataDirectory } from '../host/data-lock.js';
import { describeInstall, readBuildInfo } from './buildinfo.js';
import { queryManagementSocket } from './data-life.js';

export const SERVICE_UNIT_NAME = 'lair-host.service';
/** Time to wait after service startup for a server using the same data directory to respond. */
const START_CONFIRM_MS = 30_000;
const SYSTEMCTL_TIMEOUT_MS = 30_000;
/** Stopping can take the full server cleanup interval (TimeoutStopSec 180). */
const SYSTEMCTL_STOP_TIMEOUT_MS = 200_000;
/** Must exceed the entire serve shutdown budget (SHUTDOWN_BUDGET_MS in cli.ts). */
const TIMEOUT_STOP_SEC = 180;
const FALLBACK_PATH = ['/usr/local/bin', '/usr/bin', '/bin'];

/** Throw on control characters disallowed in systemd units, including newlines. */
function rejectControl(value: string, what: string): void {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${what} 값에 제어 문자나 줄바꿈이 있어 서비스 유닛 파일에 사용할 수 없습니다.`);
}

/** Serialize as one double-quoted token, escaping \ and " and doubling %. */
function quoted(value: string, what: string, escapeDollar: boolean): string {
  rejectControl(value, what);
  let out = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  if (escapeDollar) out = out.replace(/\$/g, '$$$$'); // Use $$ to prevent ExecStart from expanding $VAR.
  return `"${out}"`;
}

/** Quote each word in a single ExecStart= line. */
export function serializeExecStart(words: string[]): string {
  return words.map(word => quoted(word, 'ExecStart', true)).join(' ');
}

/** Environment="name=value". */
export function serializeEnvironment(name: string, value: string): string {
  return `Environment=${quoted(`${name}=${value}`, `Environment ${name}`, false)}`;
}

/** Parse serializeExecStart output into words to find an existing unit's data directory. Return null for unknown formats. */
export function parseExecStart(value: string): string[] | null {
  const words: string[] = [];
  let i = 0;
  while (i < value.length) {
    if (/\s/.test(value[i]!)) { i += 1; continue; }
    let word = '';
    let inQuote = false;
    while (i < value.length && (inQuote || !/\s/.test(value[i]!))) {
      const ch = value[i]!;
      if (ch === '"') { inQuote = !inQuote; i += 1; continue; }
      if (ch === '\\' && inQuote) { if (i + 1 >= value.length) return null; word += value[i + 1]; i += 2; continue; }
      if ((ch === '%' || ch === '$') && value[i + 1] === ch) { word += ch; i += 2; continue; }
      word += ch; i += 1;
    }
    if (inQuote) return null;
    words.push(word);
  }
  return words;
}

/** Deduplicate absolute entries from the install-time PATH and default paths. */
export function servicePathValue(pathEnv: string | undefined = process.env.PATH): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...(pathEnv ?? '').split(delimiter), ...FALLBACK_PATH]) {
    if (!item || !isAbsolute(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.join(':');
}

export interface UnitInput {
  /** ExecStart prefix containing the executable and optional arguments, followed by host serve --data-dir. */
  execWords: string[];
  dataDir: string;
  pathValue: string;
}

export function renderUnit(input: UnitInput): string {
  const exec = serializeExecStart([...input.execWords, 'host', 'serve', `--data-dir=${input.dataDir}`]);
  return [
    '# lair host service install 이 만든 파일입니다. 직접 수정하지 말고 install --replace 를 다시 실행하세요.',
    '[Unit]',
    'Description=Lair host (사용자 서비스)',
    'After=network-online.target',
    'Wants=network-online.target',
    'StartLimitIntervalSec=300',
    'StartLimitBurst=5',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${exec}`,
    'Restart=on-failure',
    'RestartSec=5',
    'RestartForceExitStatus=75',
    // Exit 78 requires manual intervention after incomplete restore rollback. Prevent a restart loop.
    'RestartPreventExitStatus=78',
    'KillMode=mixed',
    `TimeoutStopSec=${TIMEOUT_STOP_SEC}`,
    serializeEnvironment('PATH', input.pathValue),
    'Environment=LAIR_SERVICE=systemd',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function unitPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'systemd', 'user', SERVICE_UNIT_NAME);
}

interface RunResult { code: number | null; stdout: string; stderr: string; missing: boolean }

/** Run without a shell. Return the exit code and output even on failure without throwing. */
function run(command: string, args: string[], timeout = SYSTEMCTL_TIMEOUT_MS): Promise<RunResult> {
  return new Promise(done => {
    execFile(command, args, { timeout, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) { done({ code: 0, stdout, stderr, missing: false }); return; }
      const failure = error as NodeJS.ErrnoException & { code?: number | string };
      done({ code: typeof failure.code === 'number' ? failure.code : null, stdout: stdout ?? '', stderr: stderr || failure.message, missing: failure.code === 'ENOENT' });
    });
  });
}

const systemctl = (args: string[], timeout?: number) => run('systemctl', ['--user', ...args], timeout);

/** Detect service support by a zero exit from `systemctl --user show-environment` instead of the platform name. */
export async function detectSystemdUser(): Promise<{ supported: true } | { supported: false; reason: string }> {
  const result = await systemctl(['show-environment']);
  if (result.code === 0) return { supported: true };
  return { supported: false, reason: result.missing ? 'systemctl 이 없습니다' : `systemctl --user show-environment 명령이 실패했습니다(${result.stderr.trim().split('\n')[0] || `코드 ${result.code}`})` };
}

function unsupportedError(reason: string): Error {
  return new Error(`이 컴퓨터에서는 사용자 systemd 를 사용할 수 없습니다(${reason}). 서비스를 만들거나 지우지 않았습니다. --print 로 서비스 유닛 파일 내용만 볼 수 있습니다.`);
}

type Linger = 'yes' | 'no' | 'unknown';

async function readLinger(user: string): Promise<Linger> {
  const result = await run('loginctl', ['show-user', user, '-p', 'Linger']);
  if (result.code !== 0) return 'unknown';
  const match = /^Linger=(yes|no)$/m.exec(result.stdout);
  return match ? (match[1] as Linger) : 'unknown';
}

const LINGER_OFF_TEXT = '로그아웃·재부팅 뒤 상시 실행 준비 안 됨';

/** Read the unit's data directory. A missing unit sets exists to false. An unreadable unit yields null for dataDir. */
export function readUnitFile(path = unitPath()): { exists: boolean; dataDir: string | null; execStart: string[] | null } {
  let text: string;
  try {
    if (!lstatSync(path).isFile()) return { exists: true, dataDir: null, execStart: null };
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { exists: (error as NodeJS.ErrnoException).code !== 'ENOENT', dataDir: null, execStart: null };
  }
  const line = text.split('\n').find(item => item.startsWith('ExecStart='));
  const words = line ? parseExecStart(line.slice('ExecStart='.length)) : null;
  const flag = words?.find(word => word.startsWith('--data-dir='));
  return { exists: true, dataDir: flag ? flag.slice('--data-dir='.length) : null, execStart: words };
}

export interface ServiceStatus {
  unit: string;
  exists: boolean;
  dataDir: string | null;
  enabled: string;
  active: string;
  nRestarts: number | null;
  linger: Linger;
  /** Only when linger is disabled. */
  lingerWarning?: string;
}

function lingerCommand(user: string): string {
  return ['sudo', 'loginctl', 'enable-linger', user].join(' ');
}

/** Build service details only when user systemd is available, otherwise return null. */
export async function readServiceStatus(): Promise<ServiceStatus | null> {
  const support = await detectSystemdUser();
  if (!support.supported) return null;
  const file = readUnitFile();
  const user = userInfo().username;
  const [enabled, active, restarts, linger] = await Promise.all([
    systemctl(['is-enabled', SERVICE_UNIT_NAME]), systemctl(['is-active', SERVICE_UNIT_NAME]),
    systemctl(['show', SERVICE_UNIT_NAME, '-p', 'NRestarts', '--value']), readLinger(user),
  ]);
  const count = Number.parseInt(restarts.stdout.trim(), 10);
  return {
    unit: unitPath(), exists: file.exists, dataDir: file.dataDir,
    enabled: enabled.stdout.trim() || 'unknown', active: active.stdout.trim() || 'unknown',
    nRestarts: Number.isInteger(count) ? count : null, linger,
    ...(linger === 'no' ? { lingerWarning: `${LINGER_OFF_TEXT} — ${lingerCommand(user)}` } : {}),
  };
}

export interface SetupStep { step: 'install' | 'service' | 'linger'; state: 'ok' | 'todo' | 'unknown' | 'na'; text: string; next?: string }

/** Installation, service and linger checks with suggested next steps for check. */
export async function describeSetupSteps(dataDir: string): Promise<SetupStep[]> {
  const steps: SetupStep[] = [];
  const info = readBuildInfo();
  const install = describeInstall(info);
  if (!info) steps.push({ step: 'install', state: 'na', text: '저장소에서 실행하는 버전이라 설치 폴더가 없습니다.' });
  else if (!install) steps.push({ step: 'install', state: 'todo', text: '패키지에서 바로 실행하고 있습니다(설치 폴더 밖).', next: 'lair install 로 설치 폴더에 설치해 주세요.' });
  else if (install.currentTarget !== install.runningFolder) steps.push({ step: 'install', state: 'todo', text: `설치 폴더의 current 버전(${install.currentTarget ?? '없음'})이 지금 버전(${install.runningFolder})과 다릅니다.`, next: '서버를 다시 시작해 current 버전으로 바꿔 주세요.' });
  else steps.push({ step: 'install', state: 'ok', text: `설치 폴더 ${install.installDir} 의 ${install.runningFolder} 버전입니다.` });

  const status = await readServiceStatus();
  if (!status) {
    steps.push({ step: 'service', state: 'na', text: '이 컴퓨터에서는 사용자 systemd 를 사용할 수 없습니다.', next: '서버를 직접 실행해 두거나 systemd 가 있는 컴퓨터에서 서비스를 만들어 주세요.' });
    return steps;
  }
  const pointed = status.dataDir ? await resolveDataDirectory(status.dataDir).then(r => r.path, () => null) : null;
  if (!status.exists) steps.push({ step: 'service', state: 'todo', text: '자동 시작 서비스가 없습니다.', next: `lair host service install --data-dir=${dataDir}` });
  else if (pointed !== dataDir) steps.push({ step: 'service', state: 'todo', text: `서비스 유닛이 다른 데이터 폴더(${status.dataDir ?? '알 수 없음'})를 가리킵니다.`, next: `lair host service install --data-dir=${dataDir} --replace` });
  else if (status.enabled !== 'enabled') steps.push({ step: 'service', state: 'todo', text: `서비스가 켜져 있지 않습니다(${status.enabled}).`, next: `lair host service install --data-dir=${dataDir}` });
  else steps.push({ step: 'service', state: 'ok', text: `서비스 ${status.active}, 다시 시작 ${status.nRestarts ?? '?'}번.` });
  if (status.linger === 'no') steps.push({ step: 'linger', state: 'todo', text: LINGER_OFF_TEXT, next: lingerCommand(userInfo().username) });
  else if (status.linger === 'unknown') steps.push({ step: 'linger', state: 'unknown', text: 'linger 상태를 확인하지 못했습니다(loginctl).' });
  else steps.push({ step: 'linger', state: 'ok', text: '로그아웃·재부팅 뒤에도 서비스가 계속 실행됩니다.' });
  return steps;
}

function execWordsFor(): { words: string[]; installed: boolean } {
  const info = readBuildInfo();
  const install = describeInstall(info);
  if (install) return { words: [join(install.installDir, 'current', 'bin', 'lair')], installed: true };
  // Outside an installation, use the running executable's path for --print only.
  if (info) return { words: [join(info.root, 'bin', 'lair')], installed: false };
  return { words: [process.execPath, __filename], installed: false };
}

async function realDataDir(flags: Map<string, string | true>, mustExist: boolean): Promise<string> {
  const value = flags.get('data-dir');
  if (typeof value !== 'string' || !value.trim()) throw new Error('--data-dir=<절대 경로> 를 지정하세요.');
  if (!isAbsolute(value.trim())) throw new Error('--data-dir 는 절대 경로만 사용할 수 있습니다.');
  try { return (await resolveDataDirectory(value.trim())).path; } catch (error) {
    if (mustExist) throw error;
    return resolve(value.trim());
  }
}

function writeUnitAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, text, { mode: 0o644 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function sleep(ms: number): Promise<void> { return new Promise(done => setTimeout(done, ms)); }

async function installService(flags: Map<string, string | true>): Promise<void> {
  if (process.getuid?.() === 0) throw new Error('root로 Lair server host 서비스를 만들지 않습니다.');
  const replace = flags.get('replace') === true;
  const noStart = flags.get('no-start') === true;
  const exec = execWordsFor();
  if (!exec.installed) throw new Error('lair install 로 설치한 버전에서만 서비스를 만들 수 있습니다(저장소·패키지에서 바로 실행하는 버전은 안 됩니다). --print 로 서비스 유닛 파일 내용만 볼 수 있습니다.');
  const support = await detectSystemdUser();
  if (!support.supported) throw unsupportedError(support.reason);
  const dataDir = await realDataDir(flags, true);

  // Reject a standalone server using this data directory to prevent two servers competing for it.
  const live = await queryManagementSocket(dataDir, 'status');
  if (live.ok === true && 'running' in live && (live as { service?: string | null }).service !== 'systemd') {
    throw new Error('이 데이터 폴더의 서버가 서비스 밖에서 실행 중입니다. 먼저 lair host shutdown --data-dir=… 로 끄고 다시 실행해 주세요.');
  }

  const path = unitPath();
  const existing = readUnitFile(path);
  const sameFolder = existing.dataDir !== null && (await resolveDataDirectory(existing.dataDir).then(r => r.path, () => existing.dataDir)) === dataDir;
  let stopOld = false;
  if (existing.exists && !sameFolder) {
    if (!replace) throw new Error(`이미 있는 서비스가 다른 데이터 폴더(${existing.dataDir ?? '알 수 없음'})를 가리킵니다. 바꾸려면 --replace 를 지정하세요.`);
    const active = (await systemctl(['is-active', SERVICE_UNIT_NAME])).stdout.trim();
    if (active === 'active' || active === 'activating') {
      if (noStart) throw new Error('실행 중인 이전 서비스를 바꾸면서 --no-start 를 함께 사용할 수 없습니다. --no-start 를 빼거나 먼저 service uninstall 로 지워 주세요.');
      stopOld = true;
    }
  }
  const text = renderUnit({ execWords: exec.words, dataDir, pathValue: servicePathValue() });

  if (stopOld) {
    const stopped = await systemctl(['stop', SERVICE_UNIT_NAME], SYSTEMCTL_STOP_TIMEOUT_MS);
    if (stopped.code !== 0) throw new Error(`이전 서비스를 멈추지 못했습니다: ${stopped.stderr.trim()}`);
  }
  writeUnitAtomic(path, text);
  const reload = await systemctl(['daemon-reload']);
  if (reload.code !== 0) throw new Error(`daemon-reload 에 실패했습니다(유닛 파일은 저장했습니다): ${reload.stderr.trim()}`);
  const enabled = await systemctl(noStart ? ['enable', SERVICE_UNIT_NAME] : ['enable', '--now', SERVICE_UNIT_NAME], SYSTEMCTL_STOP_TIMEOUT_MS);
  if (enabled.code !== 0) throw new Error(`서비스를 켜지 못했습니다: ${enabled.stderr.trim()}`);

  // After startup, verify that the service's main process answers on this data directory's management socket.
  let confirmed: { phase: string; pid: number } | null = null;
  let confirmError: string | null = null;
  if (!noStart) {
    const deadline = Date.now() + START_CONFIRM_MS;
    for (;;) {
      const response = await queryManagementSocket(dataDir, 'status');
      const mainPid = Number.parseInt((await systemctl(['show', SERVICE_UNIT_NAME, '-p', 'MainPID', '--value'])).stdout.trim(), 10);
      if (response.ok === true && 'running' in response && (response as { pid?: number }).pid === mainPid) {
        confirmed = { phase: String((response as { phase?: string }).phase ?? ''), pid: mainPid };
        break;
      }
      if (Date.now() >= deadline) { confirmError = '30초 안에 이 데이터 폴더의 서버가 서비스 프로세스로 응답하지 않았습니다. systemctl --user status lair-host 와 <data>/logs/host.log 를 확인해 주세요.'; break; }
      await sleep(500);
    }
  }
  const user = userInfo().username;
  const linger = await readLinger(user);
  console.log(JSON.stringify({
    ok: !confirmError, unit: path, dataDir, replaced: existing.exists && !sameFolder, started: !noStart, ...(confirmed ? { confirmed } : {}),
    ...(confirmError ? { error: confirmError } : {}), linger,
    ...(linger === 'no' ? { lingerWarning: `${LINGER_OFF_TEXT}. 아래 명령을 직접 실행해 주세요: ${lingerCommand(user)}` } : {}),
  }, null, 2));
  if (confirmError) process.exitCode = 1;
}

async function statusService(): Promise<void> {
  const support = await detectSystemdUser();
  const file = readUnitFile();
  const status = support.supported ? await readServiceStatus() : null;
  console.log(JSON.stringify({
    ok: true, supported: support.supported, ...(support.supported ? {} : { reason: support.reason }),
    unit: unitPath(), exists: file.exists, dataDir: file.dataDir,
    ...(status ? { enabled: status.enabled, active: status.active, nRestarts: status.nRestarts, linger: status.linger, ...(status.lingerWarning ? { lingerWarning: status.lingerWarning } : {}) } : {}),
  }, null, 2));
}

async function uninstallService(): Promise<void> {
  const support = await detectSystemdUser();
  if (!support.supported) throw unsupportedError(support.reason);
  const path = unitPath();
  if (!readUnitFile(path).exists) {
    console.log(JSON.stringify({ ok: true, removed: false, unit: path, message: '서비스 유닛이 없습니다. 지울 항목이 없습니다.' }, null, 2));
    return;
  }
  const disabled = await systemctl(['disable', '--now', SERVICE_UNIT_NAME], SYSTEMCTL_STOP_TIMEOUT_MS);
  if (disabled.code !== 0) throw new Error(`서비스를 끄지 못했습니다(유닛 파일은 그대로입니다): ${disabled.stderr.trim()}`);
  rmSync(path, { force: true });
  const reload = await systemctl(['daemon-reload']);
  if (reload.code !== 0) throw new Error(`유닛 파일은 지웠지만 daemon-reload 에 실패했습니다: ${reload.stderr.trim()}`);
  console.log(JSON.stringify({ ok: true, removed: true, unit: path, dataFolderTouched: false }, null, 2));
}

/** lair host service install|status|uninstall --data-dir=<absolute> [--print] [--replace] [--no-start]. Only install and --print need the data directory. */
export async function cmdService(flags: Map<string, string | true>, subcommand: string | undefined): Promise<void> {
  if (flags.get('print') === true) {
    const dataDir = await realDataDir(flags, false);
    process.stdout.write(renderUnit({ execWords: execWordsFor().words, dataDir, pathValue: servicePathValue() }));
    return;
  }
  switch (subcommand) {
    case 'install': await installService(flags); return;
    case 'status': await statusService(); return;
    case 'uninstall': await uninstallService(); return;
    default: throw new Error('사용법: host service <install|status|uninstall> --data-dir=<절대> [--print] [--replace] [--no-start]');
  }
}
