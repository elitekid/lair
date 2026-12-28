import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { readBuildInfo } from './buildinfo.js';
import { installPackage } from './package-native.js';

const FOLDER_PART = /^[A-Za-z0-9._+-]{1,80}$/;

/** Use $XDG_DATA_HOME/lair-server only for an absolute XDG path, otherwise ~/.local/share/lair-server. */
export function defaultInstallPrefix(): string {
  const xdg = process.env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'share'), 'lair-server');
}

export function defaultBinDir(): string {
  return join(homedir(), '.local', 'bin');
}

function absoluteFlag(flags: Map<string, string | true>, name: string, fallback: string): string {
  const value = flags.get(name);
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`--${name} 값은 절대 경로만 사용할 수 있습니다.`);
  return resolve(value);
}

/** lair install [--prefix=<absolute>] [--bin-dir=<absolute>] handles initial installation and same-release verification. Use update apply to switch releases. */
export async function cmdInstall(flags: Map<string, string | true>): Promise<void> {
  if (process.getuid?.() === 0) throw new Error('root로 Lair server 를 설치하지 않습니다. 서버를 실행할 일반 사용자 계정으로 다시 실행해 주세요.');
  const prefix = absoluteFlag(flags, 'prefix', defaultInstallPrefix());
  const binDir = absoluteFlag(flags, 'bin-dir', defaultBinDir());
  const info = readBuildInfo();
  if (!info) throw new Error('이 실행 파일은 서버 패키지가 아닙니다(build.json 이 없습니다). 패키지를 풀고 그 안의 bin/lair install 을 실행해 주세요.');
  if (!FOLDER_PART.test(info.build)) throw new Error(`build 이름(${info.build})을 폴더 이름으로 사용할 수 없습니다.`);
  const folder = `${info.release}-${info.build}`;

  const { action, binLink, files } = await installPackage({ root: info.root, prefix, binDir, folder, platform: info.platform, pid: process.pid });
  const onPath = (process.env.PATH ?? '').split(delimiter).some(item => item && isAbsolute(item) && resolve(item) === binDir);
  console.log(JSON.stringify({
    ok: true, action, installDir: prefix, current: folder, release: info.release, build: info.build, version: info.version,
    binLink, files, dataFolderTouched: false,
    ...(onPath ? {} : { pathHint: `PATH 에 ${binDir} 폴더가 없습니다. 셸 설정에 export PATH="${binDir}:$PATH" 를 추가하거나 ${binLink} 파일을 직접 실행하세요.` }),
  }, null, 2));
}
