import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadWebStaticRoot } from '../remote/web-static.js';

/** Contents of build.json at the server package root. */
export interface ServerBuildInfo {
  /** Package root containing bin, node and app. */
  root: string;
  build: string;
  release: number;
  version: string;
  storeVersion: number;
  platform: string;
  updateFeed?: string;
}

/** Paths available only when running from an installation. */
export interface InstallLocation {
  /** Installation directory such as $XDG_DATA_HOME/lair-server. */
  installDir: string;
  /** Directory name under versions/ targeted by current, or null if current is missing or is not a symlink. */
  currentTarget: string | null;
  /** Running release's directory name under versions/. */
  runningFolder: string;
}

/** Look three levels above the running cli.cjs directory (app/dist/server), even for repository builds. Accept the root only if the app directory name and build.json match. */
function packageRoot(): string | null {
  const dist = join(__dirname, '..');
  const app = join(dist, '..');
  if (basename(dist) !== 'dist' || basename(app) !== 'app') return null;
  return join(app, '..');
}

let cached: { value: ServerBuildInfo | null } | null = null;

/** Return null for missing build.json or a non-server kind (repository run). Throw on malformed metadata. Cache the first read for the process lifetime. */
export function readBuildInfo(): ServerBuildInfo | null {
  if (cached) return cached.value;
  cached = { value: loadBuildInfo(packageRoot()) };
  return cached.value;
}

export function loadBuildInfo(root: string | null): ServerBuildInfo | null {
  if (!root) return null;
  const path = join(root, 'build.json');
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`build.json 파일을 읽지 못했습니다(${path}): ${(error as Error).message}`);
  }
  const value = raw as Record<string, unknown>;
  if (!value || typeof value !== 'object' || value.kind !== 'server') return null;
  const { build, release, version, storeVersion, platform, updateFeed } = value;
  if (typeof build !== 'string' || !build || typeof version !== 'string' || typeof platform !== 'string'
    || !Number.isInteger(release) || (release as number) < 1 || !Number.isInteger(storeVersion) || (storeVersion as number) < 0) {
    throw new Error(`build.json 파일 형식이 올바르지 않습니다(${path}).`);
  }
  return { root, build, release: release as number, version, storeVersion: storeVersion as number, platform, ...(typeof updateFeed === 'string' ? { updateFeed } : {}) };
}

/** Return the installation directory and current target for packages under <install>/versions/<release>/, otherwise null. */
export function describeInstall(info: ServerBuildInfo | null = readBuildInfo()): InstallLocation | null {
  if (!info) return null;
  const versions = dirname(info.root);
  if (basename(versions) !== 'versions') return null;
  const installDir = dirname(versions);
  return { installDir, currentTarget: readCurrentTarget(installDir), runningFolder: basename(info.root) };
}

/** Return the release directory name, or null unless <install>/current is a symlink to versions/<name>. */
export function readCurrentTarget(installDir: string): string | null {
  const link = join(installDir, 'current');
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    const target = readlinkSync(link);
    const parts = target.split('/').filter(Boolean);
    return parts.length === 2 && parts[0] === 'versions' ? parts[1]! : null;
  } catch { return null; }
}

/** Called by serve before workers start so they can read process.env. Leave it untouched for repository runs without build.json. */
export function applyBuildEnv(): ServerBuildInfo | null {
  const info = readBuildInfo();
  if (info) {
    process.env.LAIR_NEXT_PACKAGED = '1';
    process.env.LAIR_NEXT_APP_BUILD = info.build;
    process.env.LAIR_NEXT_APP_VERSION = info.version;
  }
  return info;
}

/** Version fields for management socket status, read at process startup. */
export function runningBuildFields(): { build: string | null; release: number | null; version: string | null; storeVersion: number | null } {
  const info = readBuildInfo();
  return { build: info?.build ?? null, release: info?.release ?? null, version: info?.version ?? null, storeVersion: info?.storeVersion ?? null };
}

/**
 * Check web asset readiness in remote runtime order, using <data>/web first and falling back to dist/web if absent.
 * Require a readable manifest listing index.html and work.html and verify that every listed file exists.
 */
export function webAssetsReady(dataDir: string): boolean {
  const root = loadWebStaticRoot(join(dataDir, 'web')) ?? loadWebStaticRoot(join(__dirname, '..', 'web'));
  if (!root) return false;
  if (!root.manifest['index.html'] || !root.manifest['work.html']) return false;
  return Object.values(root.manifest).every(entry => typeof entry?.file === 'string' && existsSync(join(root.root, entry.file)));
}
