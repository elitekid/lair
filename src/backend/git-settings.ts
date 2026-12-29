// Git settings state shared by open settings pages. Each request has one native worker.
import type { GitSettings, GitSettingsAuthor, GitSettingsCheck, GitSettingsHost, GitSettingsInstall, GitSettingsSshKey } from '../shared/contracts.js';
import { wire, WireError } from '../shared/i18n/wire.js';
import { writeIoError } from './checkpoint-native.js';
import { clearGitLocated } from './git-changes.js';
import { cachedGhAuth, clearGhHostCaches, clearGhLocated, storeGhAuth } from './github.js';
import { absentTool, ghTool, gitTool, installerTool, settingsCall, settingsNative, sshTool, type SettingsCache, type SettingsReply } from './git-settings-native.js';

type GhHost = NonNullable<GitSettingsHost['gh']>;
let remoteCache: { key: string; remotes: SettingsCache['remotes'] } | undefined;
let ghVersionCache = '';
// A slow read or link that started before an account change must not store its older login list.
let accountChanges = 0;

function result<T>(reply: SettingsReply): T {
  if (reply.invalidate) {
    accountChanges += 1;
    clearGhHostCaches(reply.invalidate);
  }
  if (reply.missing) clearGhLocated();
  switch (reply.error) {
    case '': return JSON.parse(reply.text) as T;
    case 'noRepo': throw new WireError(wire('wireWork.git.settingsNoRepo'), 'Git 저장소가 아닌 폴더라 이 저장소만의 작성자를 바꿀 수 없어.');
    case 'globalClear': throw new WireError(wire('wireGithub.gitSettings.authorGlobalClear'), '전역 작성자는 지울 수 없어. 새 값으로 바꿔 줘.');
    case 'value': throw new WireError(wire('wireWork.git.settingsValue'), '작성자 이름과 이메일은 한 줄, 200자 이하로 입력해 줘.');
    case 'noGh': throw new WireError(wire('wireWork.git.settingsNoGh'), 'gh 를 찾을 수 없어. GitHub CLI(gh)를 설치한 뒤 다시 해 줘.');
    case 'ghFailed': throw new WireError(wire('wireWork.git.settingsGhFailed'), 'gh 가 요청을 끝내지 못했어. 터미널에서 gh auth status 로 로그인 상태를 확인해 줘.');
    case 'accountShape': throw new WireError(wire('wireGithub.gitSettings.ghAccountShape'), 'gh 호스트나 계정 이름 모양을 확인할 수 없어.');
    case 'noAccount': throw new WireError(wire('wireGithub.gitSettings.ghNoAccount'), '그 호스트에 그 계정의 gh 로그인이 없어.');
    case 'envToken': throw new WireError(wire('wireWork.git.settingsEnvToken'), '환경 변수 토큰으로 쓰는 계정은 여기서 바꾸거나 로그아웃할 수 없어.');
    case 'noProject': throw new WireError(wire('wireGithub.gitSettings.noProject'), '그 호스트를 원격으로 쓰는 등록 프로젝트를 찾을 수 없어.');
    case 'hostShape': throw new WireError(wire('wireGithub.gitSettings.hostShape'), '호스트 이름 모양을 확인할 수 없어.');
    case 'noDataDir': throw new WireError(wire('wireGithub.gitSettings.noDataDir'), '앱 데이터 폴더를 확인할 수 없어.');
    case 'noRestore': throw new WireError(wire('wireGithub.gitSettings.noRestoreRecord'), '되돌릴 기록이 없어.');
    case 'noLogin': throw new WireError(wire('wireGithub.gitSettings.noHostLogin'), '그 호스트에는 gh 로그인이 없어.');
    case 'io': {
      const { io } = reply;
      const error = writeIoError(io, io.syscall, io.path);
      if (!io.path) { delete error.path; error.message = error.message.replace(/ ''$/, ''); }
      if (io.dest) { Object.assign(error, { dest: io.dest }); error.message += " -> '" + io.dest + "'"; }
      throw error;
    }
    case 'syntax': throw new SyntaxError('Invalid JSON in git-credential-backup.json');
    default: throw new WireError(wire('wireWork.git.settingsFailed'), 'Git 설정을 바꾸지 못했어. 설정 파일이 잠겨 있거나 쓸 수 없는지 확인해 줘.');
  }
}

// A failed read is not stored: the PR reads word their own reason.
function rememberAuth({ authKind, authText, version }: SettingsReply): void {
  if (authKind === 'ok') storeGhAuth({ kind: 'ok', hosts: JSON.parse(authText) });
  else if (authKind === 'missing') storeGhAuth({ kind: 'missing' });
  else if (authKind === 'old') storeGhAuth({ kind: 'old', ...(version ? { version } : {}) });
  else if (authKind) storeGhAuth(undefined);
}

export function remoteHost(raw: string): string | undefined {
  return settingsNative().gsRemoteHost(raw) || undefined;
}

export async function readAuthor(folder?: string): Promise<GitSettingsAuthor> {
  const git = await gitTool();
  return result(await settingsCall((api, flag) => api.gsAuthor(flag, git, folder ?? '')));
}

export async function readGitSettings(projectFolders: string[], folder: string | undefined, refresh: boolean, part?: 'local' | 'services', dataDir?: string): Promise<GitSettings> {
  if (refresh) { clearGitLocated(); clearGhLocated(); }
  const folders = projectFolders.slice(0, 50);
  const key = folders.join('\n');
  const cached = !refresh && remoteCache?.key === key ? remoteCache : undefined;
  const login = refresh ? undefined : cachedGhAuth();
  const since = accountChanges;
  const [git, gh, ssh] = await Promise.all([
    gitTool(), part === 'local' ? absentTool() : ghTool(), part === 'services' ? absentTool() : sshTool(false),
  ]);
  const reply = await settingsCall((api, flag) => api.gsRead(flag, git, gh, ssh, {
    folders, folder: folder ?? '', part: part ?? '', dataDir: dataDir ?? '', locale: Intl.Collator().resolvedOptions().locale,
    cached: !!cached, remotes: cached?.remotes ?? [], version: refresh ? '' : ghVersionCache,
    // A cached failure is read again, because only its wording lives in the cache.
    authKind: login && login.kind !== 'error' ? login.kind : '', authText: login?.kind === 'ok' ? JSON.stringify(login.hosts) : '',
  }));
  if (part !== 'local') {
    if (!cached) remoteCache = { key, remotes: reply.remotes };
    if (!login && since === accountChanges) rememberAuth(reply);
    if (!reply.missing) ghVersionCache = reply.version;
  }
  return { ...result<GitSettings>(reply), checkedAt: Date.now() };
}

export async function setGitAuthor(action: { scope: 'global' | 'local'; name?: string; email?: string; clear?: boolean }, folder: string | undefined, changed: () => void): Promise<GitSettingsAuthor> {
  const git = await gitTool();
  const reply = await settingsCall((api, flag) => api.gsSetAuthor(flag, git, folder ?? '', {
    local: action.scope === 'local', clear: action.clear === true, hasName: action.name !== undefined,
    hasEmail: action.email !== undefined, name: action.name ?? '', email: action.email ?? '',
  }));
  const author = result<GitSettingsAuthor>(reply);
  changed();
  return author;
}

export async function ghAccountOp(op: 'switch' | 'logout', host: string, user: string): Promise<{ host: string; gh?: GhHost }> {
  const gh = await ghTool();
  const reply = await settingsCall((api, flag) => api.gsAccount(flag, gh, op, host, user));
  const value = result<{ host: string; gh?: GhHost }>(reply);
  rememberAuth(reply);
  return value;
}

const checking = new Map<string, Promise<GitSettingsCheck>>();
export function checkGitHost(projectFolders: string[], host: string): Promise<GitSettingsCheck> {
  const key = host.trim().toLowerCase();
  const running = checking.get(key);
  if (running) return running;
  const work = gitTool()
    .then(git => settingsCall((api, flag) => api.gsCheck(flag, git, projectFolders.slice(0, 50), key)))
    .then(reply => ({ ...result<GitSettingsCheck>(reply), checkedAt: Date.now() }))
    .finally(() => { checking.delete(key); });
  checking.set(key, work);
  return work;
}

export async function gitInstall(tool: 'git' | 'gh'): Promise<GitSettingsInstall> {
  const installer = await installerTool(tool);
  return result(await settingsCall((api, flag) => api.gsInstall(flag, tool, process.platform, installer)));
}

let linkChain: Promise<unknown> = Promise.resolve();
export function ghLink(host: string, undo: boolean, dataDir: string | undefined): Promise<{ host: string; credential: NonNullable<GitSettingsHost['credential']> }> {
  const run = linkChain.then(async () => {
    const [git, gh] = await Promise.all([gitTool(), undo ? absentTool() : ghTool()]);
    const since = accountChanges;
    const reply = await settingsCall((api, flag) => api.gsLink(flag, git, gh, host, undo, dataDir ?? ''));
    if (since === accountChanges) rememberAuth(reply);
    return result<{ host: string; credential: NonNullable<GitSettingsHost['credential']> }>(reply);
  });
  linkChain = run.catch(() => undefined);
  return run;
}

export async function readSshKey(): Promise<GitSettingsSshKey> {
  const ssh = await sshTool(true);
  return result(await settingsCall((api, flag) => api.gsSshKey(flag, ssh)));
}
