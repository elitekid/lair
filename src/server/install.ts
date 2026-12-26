import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { describeInstall, readBuildInfo, readCurrentTarget } from './buildinfo.js';
import { verifyPackageManifest, verifyRequiredLayout } from './package-manifest.js';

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

function copyTree(from: string, to: string, entries: Array<{ path: string; mode: number }>): void {
  mkdirSync(to, { mode: 0o755 });
  for (const entry of [...entries, { path: 'manifest.json', mode: 0o644 }]) {
    const target = join(to, entry.path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
    copyFileSync(join(from, entry.path), target);
    chmodSync(target, entry.mode & 0o777);
  }
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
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

  const verdict = await verifyPackageManifest(info.root);
  if (!verdict.ok) throw new Error(`패키지 파일 목록 검사에 실패했습니다:\n  ${verdict.errors.join('\n  ')}`);
  const layout = await verifyRequiredLayout(info.root, info.platform);
  if (!layout.ok) throw new Error(`패키지에 서버 실행에 필요한 파일이 빠졌습니다. 설치하지 않았습니다:\n  ${layout.errors.join('\n  ')}`);

  const versions = join(prefix, 'versions');
  const currentLink = join(prefix, 'current');
  const currentStat = lstatOrNull(currentLink);
  if (currentStat && !currentStat.isSymbolicLink()) throw new Error(`${currentLink} 경로가 링크가 아닙니다. 직접 옮긴 뒤 다시 실행해 주세요.`);
  const currentTarget = currentStat ? readCurrentTarget(prefix) : null;
  if (currentStat && !currentTarget) throw new Error(`${currentLink} 링크가 versions/<버전> 을 가리키지 않습니다. 직접 정리한 뒤 다시 실행해 주세요.`);
  if (currentTarget && currentTarget !== folder) {
    throw new Error('이미 다른 버전이 설치되어 있습니다. 업데이트하려면 lair host update apply --package <이 패키지> 를 실행하세요.');
  }

  // Running from the installation requires no copy. Only verify existing release directories.
  const target = join(versions, folder);
  let action: 'installed' | 'verified' = 'verified';
  const inPlace = describeInstall(info)?.installDir === prefix && info.root === target;
  if (!inPlace && existsSync(target)) {
    const existing = await verifyPackageManifest(target);
    if (!existing.ok) throw new Error(`이미 있는 ${target} 폴더가 파일 목록과 다릅니다. 직접 삭제하거나 옮긴 뒤 다시 실행해 주세요:\n  ${existing.errors.join('\n  ')}`);
    const reused = await verifyRequiredLayout(target, info.platform);
    if (!reused.ok) throw new Error(`이미 있는 ${target} 폴더에 서버 실행에 필요한 파일이 빠졌습니다. 직접 삭제하거나 옮긴 뒤 다시 실행해 주세요:\n  ${reused.errors.join('\n  ')}`);
  } else if (!inPlace) {
    mkdirSync(versions, { recursive: true, mode: 0o755 });
    const temp = join(versions, `.${folder}.tmp-${process.pid}`);
    rmSync(temp, { recursive: true, force: true });
    try {
      copyTree(info.root, temp, verdict.entries);
      const copied = await verifyPackageManifest(temp);
      if (!copied.ok) throw new Error(`복사본이 파일 목록과 다릅니다:\n ${copied.errors.join('\n  ')}`);
      renameSync(temp, target);
    } catch (error) {
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    action = 'installed';
  }

  if (!currentTarget) {
    const temp = join(prefix, `.current.tmp-${process.pid}`);
    rmSync(temp, { force: true });
    symlinkSync(join('versions', folder), temp);
    renameSync(temp, currentLink);
    action = 'installed';
  }

  const binLink = join(binDir, 'lair');
  const wanted = join(prefix, 'current', 'bin', 'lair');
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const binStat = lstatOrNull(binLink);
  if (!binStat) {
    symlinkSync(wanted, binLink);
    action = 'installed';
  } else if (!binStat.isSymbolicLink() || readlinkSync(binLink) !== wanted) {
    throw new Error(`${binLink} 경로가 이미 있고 이 설치를 가리키지 않습니다. 덮어쓰지 않았습니다. 직접 삭제하거나 옮긴 뒤 다시 실행해 주세요.`);
  }

  const onPath = (process.env.PATH ?? '').split(delimiter).some(item => item && isAbsolute(item) && resolve(item) === binDir);
  console.log(JSON.stringify({
    ok: true, action, installDir: prefix, current: folder, release: info.release, build: info.build, version: info.version,
    binLink, files: verdict.files, dataFolderTouched: false,
    ...(onPath ? {} : { pathHint: `PATH 에 ${binDir} 폴더가 없습니다. 셸 설정에 export PATH="${binDir}:$PATH" 를 추가하거나 ${binLink} 파일을 직접 실행하세요.` }),
  }, null, 2));
}
