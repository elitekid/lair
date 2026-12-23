// Git settings reads local Git configuration and gh sign-in state. Change only commit authors and gh accounts.
// Never expose credentials, tokens or fingerprints. Return only helper types and ssh-add key counts. Omit --show-token. Run only on page open or manual refresh.
import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import type { GitSettings, GitSettingsAuthor, GitSettingsCheck, GitSettingsHost, GitSettingsInstall, GitSettingsSshKey } from '../shared/contracts.js';
import { wire, WireError } from '../shared/i18n/wire.js';
import { withEngineFolders } from './engine-path.js';
import { clearGitLocated, findGit, gitRun, gitRunBytes } from './git-changes.js';
import { clearGhHostCaches, clearGhLocated, ENV_TOKEN, findGh, ghAuth, ghRun, ghVersion, type GhAuth } from './github.js';

/** Individual timeouts for git version, config, credential.helper and ssh-add. */
const LOCAL_TIME_MS = 5_000;
/** Read up to 50 project remotes, four concurrently, with three seconds each. */
const REMOTE_CONCURRENCY = 4;
const REMOTE_PROJECTS = 50;
const REMOTE_TIME_MS = 3_000;
const VALUE_MAX = 200;

type Helper = NonNullable<GitSettings['https']>['helper'];
type Service = GitSettingsHost['service'];
type GhHost = NonNullable<GitSettingsHost['gh']>;

// ---------------------------------------------------------------- Reads

/** Registered project counts by remote host. Reread only on explicit refresh. */
let remoteCache: { key: string; counts: Map<string, number> } | null = null;
let ghVersionCache: string | undefined;

const config = async (cwd: string, args: string[], timeoutMs = LOCAL_TIME_MS): Promise<{ code: number; out: string }> => {
  try {
    const ran = await gitRun(cwd, ['config', ...args], timeoutMs);
    return { code: ran.timedOut ? -1 : ran.code, out: ran.out };
  } catch { return { code: -1, out: '' }; }
};

/** Classify one credential.helper by type without retaining its raw value or path. */
function helperKind(value: string): Helper {
  const first = value.trim();
  if (first.startsWith('!')) return 'other';
  const named = /(?:^|[\\/])git-credential-([a-z0-9-]+?)(?:\.exe)?(?=["'\s]|$)/i.exec(first)?.[1]
    ?? (/[\\/]/.test(first.split(/\s+/)[0]) ? '' : first.split(/\s+/)[0].replace(/\.exe$/i, ''));
  switch (named.toLowerCase()) {
    case 'osxkeychain': return 'osxkeychain';
    case 'manager': case 'manager-core': case 'manager-ui': return 'manager';
    case 'libsecret': return 'libsecret';
    case 'store': return 'store';
    case 'cache': return 'cache';
    case 'wincred': return 'wincred';
    default: return 'other';
  }
}

async function readHttps(): Promise<GitSettings['https']> {
  const ran = await config(homedir(), ['--get-all', 'credential.helper']);
  // Git resets the preceding list on an empty value.
  let list: Helper[] = [];
  if (ran.code === 0) {
    // Strip one final line terminator before splitting so only actual empty values reset the list.
    for (const line of ran.out.replace(/\r?\n$/, '').split('\n')) {
      if (!line.trim()) { list = []; continue; }
      list.push(helperKind(line));
    }
  }
  return { helper: list[0] ?? 'none', plaintext: list.includes('store') };
}

function sshAddPath(): string | null {
  const env = withEngineFolders(process.env);
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  const folders = (env[key] ?? '').split(delimiter).filter(Boolean);
  if (process.platform === 'win32') folders.push(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH'));
  else folders.push('/usr/bin', '/opt/homebrew/bin', '/usr/local/bin');
  const name = process.platform === 'win32' ? 'ssh-add.exe' : 'ssh-add';
  for (const folder of folders) {
    const file = join(folder, name);
    try {
      if (!statSync(file).isFile()) continue;
      if (process.platform !== 'win32') accessSync(file, constants.X_OK);
      return file;
    } catch { /* Try the next folder. */ }
  }
  return null;
}

/** ssh-add -l exits with 0 for keys, 1 for none and 2 for no agent. Launch failures and timeouts are unknown. Count lines without parsing key contents or fingerprints. */
async function readSsh(): Promise<GitSettings['ssh']> {
  const file = sshAddPath();
  if (!file) return { agent: 'unknown' };
  return new Promise(done => {
    execFile(file, ['-l'], { timeout: LOCAL_TIME_MS, windowsHide: true, maxBuffer: 64 * 1024, env: withEngineFolders(process.env) }, (error, stdout) => {
      if (!error) {
        const keys = String(stdout).split('\n').filter(line => line.trim()).length;
        done(keys > 0 ? { agent: 'keys', keys } : { agent: 'empty' });
        return;
      }
      const code = (error as { code?: unknown }).code;
      done(code === 1 ? { agent: 'empty' } : code === 2 ? { agent: 'none' } : { agent: 'unknown' });
    });
  });
}

async function readGit(): Promise<GitSettings['git']> {
  let path: string | null = null;
  try { path = await findGit(); } catch { path = null; }
  if (!path) return { found: false };
  try {
    const ran = await gitRun(homedir(), ['--version'], LOCAL_TIME_MS);
    const version = ran.code === 0 ? ran.out.trim().replace(/^git version\s+/i, '') : '';
    return { found: true, ...(version ? { version } : {}), path };
  } catch { return { found: true, path }; }
}

async function authorValues(cwd: string, scope: string[]) {
  const { code, out } = await config(cwd, [...scope, '--null', '--get-regexp', '^user\\.(name|email)$']);
  let name, email;
  if (code === 0) {
    // --null separates entries by NUL and splits keys from values at the first newline. Like --get, use the last value even if empty.
    for (const row of out.split('\0')) {
      const at = row.indexOf('\n');
      const key = at < 0 ? row : row.slice(0, at);
      const value = at < 0 ? '' : row.slice(at + 1).trim();
      if (key === 'user.name') name = value;
      if (key === 'user.email') email = value;
    }
  }
  return { code, values: { ...(name ? { name } : {}), ...(email ? { email } : {}) } };
}

/** Global author plus effective author and local override status if folder is a Git repository. */
export async function readAuthor(folder?: string): Promise<GitSettingsAuthor> {
  const [global, effective, local] = await Promise.all([
    authorValues(homedir(), ['--global']),
    folder ? authorValues(folder, []) : undefined,
    folder ? authorValues(folder, ['--local']) : undefined,
  ]);
  // Outside repositories --local exits with 128. Omit effective repository values in that case.
  if (!folder || !effective || !local || local.code === 128 || local.code === -1) return { global: global.values };
  return { global: global.values, project: {
    folder, ...effective.values, localName: !!local.values.name, localEmail: !!local.values.email,
  } };
}

/** Extract only the host from HTTPS, ssh:// or git@host:path, discarding user, token, port and path. Return undefined without a host. */
export function remoteHost(raw: string): string | undefined {
  const url = raw.trim();
  let host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]*@)?(\[[^\]]+\]|[^/:?#\s]+)/i.exec(url)?.[1];
  if (!host) {
    const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)/.exec(url)?.[1];
    // A single-letter prefix denotes a Windows drive path (C:\...).
    if (scp && scp.length > 1) host = scp;
  }
  if (!host) return undefined;
  host = host.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'ssh.github.com' ? 'github.com' : host;
}

function serviceOf(host: string, ghHosts: ReadonlySet<string>): Service {
  if (host === 'github.com') return 'github';
  if (host === 'gitlab.com') return 'gitlab';
  if (host === 'bitbucket.org') return 'bitbucket';
  if (host === 'dev.azure.com' || host === 'ssh.dev.azure.com' || host.endsWith('.visualstudio.com')) return 'azure';
  if (ghHosts.has(host) || host.endsWith('.ghe.com')) return 'github-enterprise';
  return 'other';
}

/** Count registered projects by remote host via offline git config only. Check up to 50, four concurrently, with three seconds each. */
async function readRemoteHosts(folders: string[], refresh: boolean): Promise<Map<string, number>> {
  const list = folders.slice(0, REMOTE_PROJECTS);
  const key = list.join('\n');
  if (!refresh && remoteCache && remoteCache.key === key) return remoteCache.counts;
  const counts = new Map<string, number>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < list.length) {
      const folder = list[next++];
      const ran = await config(folder, ['--get-regexp', '^remote\\..*\\.url$'], REMOTE_TIME_MS);
      if (ran.code !== 0) continue;
      const hosts = new Set<string>();
      for (const line of ran.out.split('\n')) {
        const space = line.indexOf(' ');
        const host = space > 0 ? remoteHost(line.slice(space + 1)) : undefined;
        if (host) hosts.add(host);
      }
      for (const host of hosts) counts.set(host, (counts.get(host) ?? 0) + 1);
    }
  };
  await Promise.all(Array.from({ length: Math.min(REMOTE_CONCURRENCY, list.length) }, worker));
  remoteCache = { key, counts };
  return counts;
}

/** Host gh sign-in state including accounts, active account and token source. Absent for missing or outdated gh. */
function ghHostState(auth: GhAuth, host: string): GhHost | undefined {
  if (auth.kind === 'missing' || auth.kind === 'old') return undefined;
  if (auth.kind === 'error') return { accounts: [], state: 'error' };
  const entry = auth.hosts[host];
  if (!entry) return { accounts: [], state: 'login' };
  // A token source other than an environment variable or keyring (e.g. config path) indicates plaintext file storage by gh. Omit the raw path.
  const accounts = (entry.accounts ?? []).map(item => {
    const env = ENV_TOKEN.test(item.tokenSource);
    const plaintext = !env && item.tokenSource.trim() !== '' && item.tokenSource.trim().toLowerCase() !== 'keyring';
    return { user: item.login, active: item.active, source: env ? 'env' as const : 'gh' as const, ...(plaintext ? { plaintext: true } : {}) };
  });
  return { accounts, state: entry.state === 'success' ? 'ok' : 'error' };
}

/**
 * For read-git-settings, projectFolders contains all registered projects and folder is the validated repository for effective author settings.
 * part 'local' reads git, https, ssh and author quickly. 'services' reads hosts and gh via remotes, gh status and version. Omit part for both.
 */
export async function readGitSettings(projectFolders: string[], folder: string | undefined, refresh: boolean, part?: 'local' | 'services', dataDir?: string): Promise<GitSettings> {
  // Clear Git and gh discovery caches to detect new installations without restarting.
  if (refresh) { clearGitLocated(); clearGhLocated(); }
  if (part === 'local') return readLocalPart(folder);
  if (part === 'services') return readServicesPart(projectFolders, refresh, dataDir);
  const [local, services] = await Promise.all([readLocalPart(folder), readServicesPart(projectFolders, refresh, dataDir)]);
  return { ...local, ...services, checkedAt: Date.now() };
}

async function readLocalPart(folder: string | undefined): Promise<GitSettings> {
  const [git, https, ssh, author] = await Promise.all([readGit(), readHttps(), readSsh(), readAuthor(folder)]);
  return { git, https, ssh, author, checkedAt: Date.now() };
}

async function readServicesPart(projectFolders: string[], refresh: boolean, dataDir?: string): Promise<GitSettings> {
  // Read remotes, gh authentication and version, credential helpers and backup history in parallel, without waiting for authentication before checking version.
  const needVersion = ghVersionCache === undefined || refresh;
  const [remotes, auth, version0, helpers, backup] = await Promise.all([
    readRemoteHosts(projectFolders, refresh), ghAuth(refresh), needVersion ? ghVersion() : Promise.resolve(ghVersionCache),
    readHelperMap(), dataDir ? readBackup(dataDir).catch((): CredentialBackup => ({ hosts: {} })) : Promise.resolve<CredentialBackup>({ hosts: {} }),
  ]);
  if (needVersion && auth.kind !== 'missing') ghVersionCache = auth.kind === 'old' && auth.version ? auth.version : version0;
  const ghHosts = new Set(auth.kind === 'ok' ? Object.keys(auth.hosts) : []);
  const hosts: GitSettingsHost[] = [];
  for (const host of new Set([...remotes.keys(), ...ghHosts])) {
    const service = serviceOf(host, ghHosts);
    const gh = service === 'github' || service === 'github-enterprise' ? ghHostState(auth, host) : undefined;
    const credential = service === 'github' || service === 'github-enterprise'
      ? { gh: (helpers.get(host) ?? []).some(isGhHelper), backup: Object.prototype.hasOwnProperty.call(backup.hosts, host) } : undefined;
    hosts.push({ host, service, projects: remotes.get(host) ?? 0, ...(gh ? { gh } : {}), ...(credential ? { credential } : {}) });
  }
  hosts.sort((a, b) => b.projects - a.projects || a.host.localeCompare(b.host));
  const version = auth.kind === 'missing' ? undefined : ghVersionCache;
  return {
    hosts,
    gh: { found: auth.kind !== 'missing', ...(version ? { version } : {}), ...(auth.kind === 'old' ? { old: true } : {}) },
    checkedAt: Date.now(),
  };
}

// ---------------------------------------------------------------- Changes

const settingValue = (value: string | undefined): boolean =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= VALUE_MAX && !/[\u0000-\u001f\u007f]/.test(value) && !value.startsWith('-');

/**
 * git-settings-author writes global name and email or sets or clears --local in the validated folder. Clear only specified fields or both if unspecified.
 * Return the reread author. After successful saving, call changed once before rereading so other open Git settings pages refresh.
 */
export async function setGitAuthor(action: { scope: 'global' | 'local'; name?: string; email?: string; clear?: boolean }, folder: string | undefined, changed: () => void): Promise<GitSettingsAuthor> {
  const { scope } = action;
  if (scope === 'local' && !folder) throw new WireError(wire('wireWork.git.settingsNoRepo'), 'Git 저장소가 아닌 폴더라 이 저장소만의 작성자를 바꿀 수 없어.');
  if (scope === 'global' && action.clear) throw new WireError(wire('wireGithub.gitSettings.authorGlobalClear'), '전역 작성자는 지울 수 없어. 새 값으로 바꿔 줘.');
  const cwd = scope === 'local' ? folder as string : homedir();
  const fields: Array<['user.name' | 'user.email', string | undefined]> = [['user.name', action.name], ['user.email', action.email]];
  if (action.clear) {
    const picked = fields.filter(([, value]) => value !== undefined);
    for (const [key] of picked.length ? picked : fields) {
      const ran = await config(cwd, [`--${scope}`, '--unset-all', key]);
      // Exit 5 means the value to remove was already absent.
      if (ran.code === 128) throw new WireError(wire('wireWork.git.settingsNoRepo'), 'Git 저장소가 아닌 폴더라 이 저장소만의 작성자를 바꿀 수 없어.');
      if (ran.code !== 0 && ran.code !== 5) throw new WireError(wire('wireWork.git.settingsFailed'), 'Git 설정을 바꾸지 못했어. 설정 파일이 잠겨 있거나 쓸 수 없는지 확인해 줘.');
    }
  } else {
    const picked = fields.filter((entry): entry is ['user.name' | 'user.email', string] => entry[1] !== undefined);
    if (!picked.length || picked.some(([, value]) => !settingValue(value))) {
      throw new WireError(wire('wireWork.git.settingsValue'), '작성자 이름과 이메일은 한 줄, 200자 이하로 입력해 줘.');
    }
    for (const [key, value] of picked) {
      const ran = await config(cwd, [`--${scope}`, '--replace-all', key, value]);
      if (ran.code === 128 && scope === 'local') throw new WireError(wire('wireWork.git.settingsNoRepo'), 'Git 저장소가 아닌 폴더라 이 저장소만의 작성자를 바꿀 수 없어.');
      if (ran.code !== 0) throw new WireError(wire('wireWork.git.settingsFailed'), 'Git 설정을 바꾸지 못했어. 설정 파일이 잠겨 있거나 쓸 수 없는지 확인해 줘.');
    }
  }
  changed();
  return readAuthor(scope === 'local' ? folder : undefined);
}

/**
 * git-settings-gh runs gh auth switch or logout noninteractively with arguments only, using the existing runner and concurrency limit.
 * Reject accounts using environment tokens. Even on failure, clear the auth cache and return fresh host status.
 */
export async function ghAccountOp(op: 'switch' | 'logout', host: string, user: string): Promise<{ host: string; gh?: GhHost }> {
  const noGh = (): Error => new WireError(wire('wireWork.git.settingsNoGh'), 'gh 를 찾을 수 없어. GitHub CLI(gh)를 설치한 뒤 다시 해 줘.');
  const failed = (): Error => new WireError(wire('wireWork.git.settingsGhFailed'), 'gh 가 요청을 끝내지 못했어. 터미널에서 gh auth status 로 로그인 상태를 확인해 줘.');
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(host) || !/^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_])?(?:\[bot\])?$/.test(user)) {
    throw new WireError(wire('wireGithub.gitSettings.ghAccountShape'), 'gh 호스트나 계정 이름 모양을 확인할 수 없어.');
  }
  if (!await findGh()) throw noGh();
  const lowered = host.toLowerCase();
  try {
    const auth = await ghAuth(true);
    if (auth.kind === 'missing') throw noGh();
    if (auth.kind !== 'ok') throw failed();
    const account = auth.hosts[lowered]?.accounts?.find(item => item.login === user);
    if (!account) throw new WireError(wire('wireGithub.gitSettings.ghNoAccount'), '그 호스트에 그 계정의 gh 로그인이 없어.');
    if (ENV_TOKEN.test(account.tokenSource)) throw new WireError(wire('wireWork.git.settingsEnvToken'), '환경 변수 토큰으로 쓰는 계정은 여기서 바꾸거나 로그아웃할 수 없어.');
    let ran: Awaited<ReturnType<typeof ghRun>>;
    try { ran = await ghRun(['auth', op === 'switch' ? 'switch' : 'logout', '--hostname', lowered, '--user', user], { timeoutMs: 20_000, limit: 64 * 1024 }); }
    catch { throw noGh(); }
    if (ran.code !== 0 || ran.timedOut) throw failed();
  } finally {
    // Also clear repository and connection caches for this host so the PR panel cannot show the previous account.
    clearGhHostCaches(lowered);
  }
  const gh = ghHostState(await ghAuth(true), lowered);
  return { host: lowered, ...(gh ? { gh } : {}) };
}

// ---------------------------------------------------------------- Connection checks, installation, credential linking and public keys
// Run only on user action without polling or watchers. Use only fs/promises for file I/O.

const HOST_SHAPE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;
/** Allow 15 seconds for ls-remote. Stop stdout at 256 KB and consider fetching possible. */
const CHECK_TIME_MS = 15_000;
const CHECK_OUTPUT_LIMIT = 256 * 1024;
/** Timeout for gh auth setup-git. */
const SETUP_TIME_MS = 20_000;
/** Limits on public key file size and number of .pub files scanned. */
const KEY_FILE_MAX = 16 * 1024;
const KEY_FILES_MAX = 50;
const BACKUP_FILE = 'git-credential-backup.json';

const isGhHelper = (value: string): boolean => value.includes('auth git-credential');
const own = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

/** PATH directories including engine directories. */
function pathFolders(): string[] {
  const env = withEngineFolders(process.env);
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  return (env[key] ?? '').split(delimiter).filter(Boolean);
}

async function fileExists(file: string): Promise<boolean> {
  try { return (await stat(file)).isFile(); }
  // Only check name presence because stat may fail for Windows app execution aliases (WindowsApps\winget.exe).
  catch { return process.platform === 'win32' ? lstat(file).then(() => true, () => false) : false; }
}

async function findProgram(name: string, extra: string[]): Promise<string | null> {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  for (const folder of [...pathFolders(), ...extra]) {
    const candidate = join(folder, file);
    if (await fileExists(candidate)) return candidate;
  }
  return null;
}

// ---- Connection checks

const checking = new Map<string, Promise<GitSettingsCheck>>();

/** Classify https:// remotes as https and everything else as ssh. */
const transportOf = (url: string): GitSettingsCheck['transport'] => /^https?:\/\//i.test(url) ? 'https' : 'ssh';

/** Find one registered project using this host and its remote name, preferring origin. Check up to 50 in groups of four, three seconds each. Stop at the first matching batch. */
async function pickRemote(folders: string[], host: string): Promise<{ folder: string; remote: string; url: string } | null> {
  const list = folders.slice(0, REMOTE_PROJECTS);
  for (let at = 0; at < list.length; at += REMOTE_CONCURRENCY) {
    const found = await Promise.all(list.slice(at, at + REMOTE_CONCURRENCY).map(async folder => {
      const ran = await config(folder, ['--get-regexp', '^remote\\..*\\.url$'], REMOTE_TIME_MS);
      if (ran.code !== 0) return null;
      const matches: Array<{ remote: string; url: string }> = [];
      for (const line of ran.out.split('\n')) {
        const match = /^remote\.(.+)\.url (.+)$/.exec(line.replace(/\r$/, ''));
        if (match && !match[1].startsWith('-') && remoteHost(match[2]) === host) matches.push({ remote: match[1], url: match[2] });
      }
      const best = matches.find(item => item.remote === 'origin') ?? matches[0];
      return best ? { folder, ...best } : null;
    }));
    const hit = found.find(item => item !== null);
    if (hit) return hit;
  }
  return null;
}

/** Discard raw output and retain only the category. Check authentication, network and missing resources in order. */
function classifyCheck(ran: { code: number; err: string; timedOut: boolean; overflow: boolean }): GitSettingsCheck['result'] {
  if (ran.overflow || (!ran.timedOut && ran.code === 0)) return 'ok';
  if (ran.timedOut) return 'timeout';
  const text = ran.err;
  // Check host key issues before 'Permission denied'. Distinguish risky changed keys from first encounters.
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) return 'hostkey-changed';
  if (/Host key verification failed|No .* host key is known/i.test(text)) return 'hostkey';
  if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey|HTTP\s*40[13]\b|error:\s*40[13]\b/i.test(text)) return 'auth';
  if (/Could not resolve host|nodename nor servname|Connection refused|timed out|Network is unreachable/i.test(text)) return 'network';
  if (/Repository not found|not found|does not appear to be a git repository/i.test(text)) return 'missing';
  return 'error';
}

async function runCheck(projectFolders: string[], host: string): Promise<GitSettingsCheck> {
  const picked = await pickRemote(projectFolders, host);
  if (!picked) throw new WireError(wire('wireGithub.gitSettings.noProject'), '그 호스트를 원격으로 쓰는 등록 프로젝트를 찾을 수 없어.');
  // Suppress sign-in and password prompts during checks. All Git calls use GIT_TERMINAL_PROMPT=0. Empty values disable variables.
  const env: Record<string, string> = { GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never' };
  let result: GitSettingsCheck['result'];
  try {
    // Prefer GIT_SSH_COMMAND over the folder's core.sshCommand. Insert BatchMode immediately after the executable only if the first token is ssh.
    // SSH uses the first occurrence of an option, so this must precede any existing -o BatchMode=no.
    // Leave wrappers and GIT_SSH-only setups unchanged because options cannot be added safely. The 15-second timeout bounds password waits.
    let command = process.env.GIT_SSH_COMMAND?.trim() || undefined;
    if (!command) {
      const configured = await config(picked.folder, ['--get', 'core.sshCommand']);
      if (configured.code === 0 && configured.out.trim()) command = configured.out.trim();
    }
    if (command) {
      const first = /^(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(command);
      const program = (first?.[1] ?? first?.[2] ?? first?.[3] ?? '').split(/[\\/]/).pop()?.toLowerCase();
      if (first && (program === 'ssh' || program === 'ssh.exe')) env.GIT_SSH_COMMAND = `${first[0]} -o BatchMode=yes${command.slice(first[0].length)}`;
    } else if (!process.env.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
    result = classifyCheck(await gitRunBytes(picked.folder, ['ls-remote', '--heads', picked.remote], { timeoutMs: CHECK_TIME_MS, env, limit: CHECK_OUTPUT_LIMIT }));
  } catch { result = 'error'; }
  const transport = transportOf(picked.url);
  const ssh = transport === 'ssh' && (result === 'hostkey' || result === 'hostkey-changed') ? sshOf(picked.url) : undefined;
  return { host, result, transport, project: basename(picked.folder) || picked.folder, ...(ssh ? { ssh } : {}), checkedAt: Date.now() };
}

/** Extract only user and port from SSH remotes (git@host:path or ssh://user@host:port/path). Omit malformed usernames. */
function sshOf(raw: string): { user: string; port?: number } | undefined {
  const url = raw.trim();
  const scheme = /^ssh:\/\/(?:([^@/\s]*)@)?(?:\[[^\]]+\]|[^/:?#\s]+)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(url);
  const user = scheme ? scheme[1] : /^([^@/\s]+)@[^/:\s]+:(?!\/\/)/.exec(url)?.[1];
  if (!user || !/^[A-Za-z0-9._-]{1,64}$/.test(user)) return undefined;
  const port = scheme?.[2] ? Number(scheme[2]) : 0;
  return { user, ...(port >= 1 && port <= 65535 ? { port } : {}) };
}

/** git-settings-check shares one pending promise per host. */
export function checkGitHost(projectFolders: string[], host: string): Promise<GitSettingsCheck> {
  const lowered = host.trim().toLowerCase();
  if (!HOST_SHAPE.test(lowered)) return Promise.reject(new WireError(wire('wireGithub.gitSettings.hostShape'), '호스트 이름 모양을 확인할 수 없어.'));
  const running = checking.get(lowered);
  if (running) return running;
  const work = runCheck(projectFolders, lowered).finally(() => { checking.delete(lowered); });
  checking.set(lowered, work);
  return work;
}

// ---- Installation helpers

const PAGE = {
  gitMac: 'https://git-scm.com/download/mac', gitWin: 'https://git-scm.com/download/win', gitLinux: 'https://git-scm.com/download/linux',
  gh: 'https://cli.github.com', ghLinux: 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md',
};
type Plan = GitSettingsInstall['plan'];

/** Open the macOS Git installation dialog. If xcode-select reports an existing installation, return installed without prompting. */
function xcodeSelectInstall(): Promise<Plan> {
  return new Promise(done => {
    execFile('/usr/bin/xcode-select', ['--install'], { timeout: LOCAL_TIME_MS * 2, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) done({ kind: 'dialog' });
      else if (/already installed/i.test(String(stderr))) done({ kind: 'dialog', installed: true });
      else done({ kind: 'page', url: PAGE.gitMac });
    });
  });
}

/** Install command for the first recognized distribution in /etc/os-release, checking ID before ID_LIKE. */
async function linuxGitCommand(): Promise<string | null> {
  let text = '';
  try { text = await readFile('/etc/os-release', 'utf8'); } catch { return null; }
  const value = (name: string): string[] => {
    const line = text.split('\n').find(item => item.startsWith(`${name}=`));
    return line ? line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '').toLowerCase().split(/\s+/).filter(Boolean) : [];
  };
  for (const id of [...value('ID'), ...value('ID_LIKE')]) {
    if (id === 'debian' || id === 'ubuntu') return 'sudo apt install git';
    if (id === 'fedora' || id === 'rhel' || id === 'centos') return 'sudo dnf install git';
    if (id === 'arch') return 'sudo pacman -S git';
    if (id === 'suse' || id.startsWith('opensuse')) return 'sudo zypper install git';
  }
  return null;
}

async function installPlan(tool: 'git' | 'gh'): Promise<Plan> {
  if (process.platform === 'darwin') {
    if (tool === 'git') return xcodeSelectInstall();
    return await findProgram('brew', ['/opt/homebrew/bin', '/usr/local/bin']) ? { kind: 'terminal', command: 'brew install gh' } : { kind: 'page', url: PAGE.gh };
  }
  if (process.platform === 'win32') {
    const apps = process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps')] : [];
    if (await findProgram('winget', apps)) {
      return { kind: 'terminal', command: `winget install --id ${tool === 'git' ? 'Git.Git' : 'GitHub.cli'} -e --source winget` };
    }
    return { kind: 'page', url: tool === 'git' ? PAGE.gitWin : PAGE.gh };
  }
  if (tool === 'gh') return { kind: 'page', url: PAGE.ghLinux };
  const command = await linuxGitCommand();
  return command ? { kind: 'terminal', command } : { kind: 'page', url: PAGE.gitLinux };
}

/** git-settings-install opens a dialog only for macOS Git. Otherwise return a plan for the UI to send to the terminal. */
export async function gitInstall(tool: 'git' | 'gh'): Promise<GitSettingsInstall> {
  return { tool, plan: await installPlan(tool) };
}

// ---- Connect Git through GitHub sign-in

/** Record ordered global values once per host before linking. Preserve helper names and commands verbatim but exclude them from UI results. */
interface CredentialBackup { hosts: Record<string, { helper: string[]; gist: string[] }> }

const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');

const plainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read history or return empty history if absent. On corruption or invalid structure throw and abort changes, leaving the file intact to prevent data loss. */
async function readBackup(dataDir: string): Promise<CredentialBackup> {
  let text: string;
  try { text = await readFile(join(dataDir, BACKUP_FILE), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hosts: {} };
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!plainRecord(parsed) || parsed.version !== 1 || !plainRecord(parsed.hosts)) throw settingsFailed();
  const hosts: CredentialBackup['hosts'] = {};
  for (const [host, entry] of Object.entries(parsed.hosts)) {
    if (!plainRecord(entry) || !stringList(entry.helper) || !stringList(entry.gist)) throw settingsFailed();
    hosts[host] = { helper: entry.helper, gist: entry.gist };
  }
  return { hosts };
}

/** Write a same-directory temp file then rename it. Delete the file if no hosts remain. */
async function writeBackup(dataDir: string, backup: CredentialBackup): Promise<void> {
  const file = join(dataDir, BACKUP_FILE);
  if (Object.keys(backup.hosts).length === 0) {
    await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    return;
  }
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ version: 1, hosts: backup.hosts }, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** Read global credential helper values in one Git call, mapping lowercase hosts to ordered values. */
async function readHelperMap(): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  // --null emits "key\nvalue\0" or "key\0" without a value, so embedded newlines cannot split entries.
  const ran = await config(homedir(), ['--global', '--null', '--get-regexp', '^credential\\..*\\.helper$']);
  if (ran.code !== 0) return map;
  for (const record of ran.out.split('\0')) {
    const newline = record.indexOf('\n');
    const key = newline < 0 ? record : record.slice(0, newline);
    const match = /^credential\.https:\/\/(\S+)\.helper$/i.exec(key);
    if (!match) continue;
    const host = match[1].toLowerCase();
    map.set(host, [...(map.get(host) ?? []), newline < 0 ? '' : record.slice(newline + 1)]);
  }
  return map;
}

const settingsFailed = (): Error => new WireError(wire('wireWork.git.settingsFailed'), 'Git 설정을 바꾸지 못했어. 설정 파일이 잠겨 있거나 쓸 수 없는지 확인해 줘.');

/** Ordered values for one global key. Return an empty list if missing and throw on read failure. */
async function globalValues(key: string): Promise<string[]> {
  // --null terminates each value with \0, preserving embedded newlines and \r. Drop only the final empty piece.
  const ran = await config(homedir(), ['--global', '--null', '--get-all', key]);
  if (ran.code === 1) return [];
  if (ran.code !== 0) throw settingsFailed();
  const values = ran.out.split('\0');
  if (values[values.length - 1] === '') values.pop();
  return values;
}

async function restoreValues(key: string, values: string[]): Promise<void> {
  const unset = await config(homedir(), ['--global', '--unset-all', key]);
  if (unset.code !== 0 && unset.code !== 5) throw settingsFailed();
  for (const value of values) {
    if ((await config(homedir(), ['--global', '--add', key, value])).code !== 0) throw settingsFailed();
  }
}

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((item, index) => item === b[index]);

async function linkRun(host: string, undo: boolean, dataDir: string | undefined): Promise<{ host: string; credential: NonNullable<GitSettingsHost['credential']> }> {
  const noGh = (): Error => new WireError(wire('wireWork.git.settingsNoGh'), 'gh 를 찾을 수 없어. GitHub CLI(gh)를 설치한 뒤 다시 해 줘.');
  const failed = (): Error => new WireError(wire('wireWork.git.settingsGhFailed'), 'gh 가 요청을 끝내지 못했어. 터미널에서 gh auth status 로 로그인 상태를 확인해 줘.');
  const lowered = host.trim().toLowerCase();
  if (!HOST_SHAPE.test(lowered)) throw new WireError(wire('wireGithub.gitSettings.hostShape'), '호스트 이름 모양을 확인할 수 없어.');
  if (!dataDir) throw new WireError(wire('wireGithub.gitSettings.noDataDir'), '앱 데이터 폴더를 확인할 수 없어.');
  // gh prefixes gist hosts with 'gist.' for github.com (gist.github.com) and other hosts alike.
  const helperKey = `credential.https://${lowered}.helper`;
  const gistKey = `credential.https://gist.${lowered}.helper`;
  const backup = await readBackup(dataDir);
  const entry = own(backup.hosts, lowered) ? backup.hosts[lowered] : undefined;
  if (undo) {
    if (!entry) throw new WireError(wire('wireGithub.gitSettings.noRestoreRecord'), '되돌릴 기록이 없어.');
    await restoreValues(helperKey, entry.helper);
    await restoreValues(gistKey, entry.gist);
    delete backup.hosts[lowered];
    await writeBackup(dataDir, backup);
  } else {
    if (!await findGh()) throw noGh();
    const auth = await ghAuth(true);
    if (auth.kind === 'missing') throw noGh();
    if (auth.kind !== 'ok') throw failed();
    if (!auth.hosts[lowered]) throw new WireError(wire('wireGithub.gitSettings.noHostLogin'), '그 호스트에는 gh 로그인이 없어.');
    // Record only once to preserve the earliest values.
    const recorded = entry ?? { helper: await globalValues(helperKey), gist: await globalValues(gistKey) };
    if (!entry) {
      backup.hosts[lowered] = recorded;
      await writeBackup(dataDir, backup);
    }
    let ran: Awaited<ReturnType<typeof ghRun>> | null = null;
    try { ran = await ghRun(['auth', 'setup-git', '--hostname', lowered], { timeoutMs: SETUP_TIME_MS, limit: 64 * 1024 }); }
    catch { ran = null; }
    if (!ran || ran.code !== 0 || ran.timedOut) {
      // If nothing changed, remove the new backup to avoid a useless undo button.
      if (!entry) {
        const unchanged = await Promise.all([globalValues(helperKey), globalValues(gistKey)])
          .then(([helper, gist]) => sameList(helper, recorded.helper) && sameList(gist, recorded.gist), () => false);
        if (unchanged) { delete backup.hosts[lowered]; await writeBackup(dataDir, backup).catch(() => undefined); }
      }
      throw ran ? failed() : noGh();
    }
  }
  const helpers = await globalValues(helperKey);
  return { host: lowered, credential: { gh: helpers.some(isGhHelper), backup: own(backup.hosts, lowered) } };
}

let linkChain: Promise<unknown> = Promise.resolve();

/** Serialize git-settings-gh-link operations to prevent overlapping history file reads and writes. */
export function ghLink(host: string, undo: boolean, dataDir: string | undefined): Promise<{ host: string; credential: NonNullable<GitSettingsHost['credential']> }> {
  const run = linkChain.then(() => linkRun(host, undo, dataDir));
  linkChain = run.catch(() => undefined);
  return run;
}

// ---- Public keys

/** Type and body pairs from ssh-add -L lines. Return an empty set without an agent or keys. */
async function agentKeys(): Promise<Set<string>> {
  const keys = new Set<string>();
  const extra = process.platform === 'win32' ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH')] : ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'];
  const file = await findProgram('ssh-add', extra);
  if (!file) return keys;
  return new Promise(done => {
    execFile(file, ['-L'], { timeout: LOCAL_TIME_MS, windowsHide: true, maxBuffer: 64 * 1024, env: withEngineFolders(process.env) }, (error, stdout) => {
      if (error) { done(keys); return; }
      for (const line of String(stdout).split('\n')) {
        const [kind, blob] = line.trim().split(/\s+/);
        if (kind && blob) keys.add(`${kind} ${blob}`);
      }
      done(keys);
    });
  });
}

/** Accept a .pub file up to 16 KB with exactly one nonempty line starting with ssh-, ecdsa- or sk-. Never open private keys. Require .pub for both name and resolved link target. */
async function readPublicKey(name: string): Promise<{ file: string; key: string } | null> {
  if (!name.toLowerCase().endsWith('.pub') || name.includes('/') || name.includes('\\')) return null;
  try {
    const file = join(homedir(), '.ssh', name);
    // Links can point to private keys. Follow only links resolving to regular .pub files.
    let target = file;
    if ((await lstat(file)).isSymbolicLink()) {
      target = await realpath(file);
      if (!basename(target).toLowerCase().endsWith('.pub')) return null;
    }
    const info = await stat(target);
    if (!info.isFile() || info.size > KEY_FILE_MAX) return null;
    const lines = (await readFile(target, 'utf8')).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length !== 1 || !/^(?:ssh-|ecdsa-|sk-)\S*\s+\S+/.test(lines[0])) return null;
    return { file: name, key: lines[0] };
  } catch { return null; }
}

/** git-settings-ssh-key prefers ~/.ssh/*.pub keys loaded in the agent, then id_ed25519, id_ecdsa and id_rsa in order. */
export async function readSshKey(): Promise<GitSettingsSshKey> {
  const agent = await agentKeys();
  if (agent.size > 0) {
    let names: string[] = [];
    try { names = (await readdir(join(homedir(), '.ssh'))).filter(name => name.toLowerCase().endsWith('.pub')).sort().slice(0, KEY_FILES_MAX); } catch { names = []; }
    for (const name of names) {
      const found = await readPublicKey(name);
      const [kind, blob] = found?.key.split(/\s+/) ?? [];
      if (found && agent.has(`${kind} ${blob}`)) return found;
    }
  }
  for (const name of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
    const found = await readPublicKey(name);
    if (found) return found;
  }
  return { file: null };
}
