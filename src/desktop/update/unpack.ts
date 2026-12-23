// Extract ZIP or Linux .tar.gz downloads. Check entry names before extraction, validate links and special files afterward and locate the package.
import { requireAssets } from '../assets-native';
import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { UpdateAsset } from './types';
import { t } from '../../shared/i18n/desktop-system';
import { realFs } from './real-fs';
import { extractTarGz } from './untar';
import { nameProblem, zipIndex } from './zip-entries';

const { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync } = realFs;
const { lstat, readdir } = realFs.promises;

const MAX_BUFFER = 64 * 1024 * 1024;

function run(file: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((done, fail) => {
    execFile(file, args, { maxBuffer: MAX_BUFFER, timeout: 10 * 60_000, windowsHide: true, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      if (error) fail(new Error(t('desktopSystem.update.runFailed', { name: String(file.split('/').pop()), error: String(stderr || error.message).trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') })));
      else done(String(stdout));
    });
  });
}

/**
 * Avoid path arguments because Windows tar.exe uses ANSI and replaces characters outside the system code page with '?'.
 * Pass a seekable file handle as stdin for ZIP central directory access and supply the Unicode extraction path as the working directory.
 * Use spawn because execFile cannot supply a file handle as stdin.
 */
function runTar(mode: '-tf' | '-xf', zipPath: string, cwd: string, signal?: AbortSignal): Promise<string> {
  const input = openSync(zipPath, 'r');
  return new Promise<string>((done, fail) => {
    // Use the absolute system tar.exe path because Windows searches the working directory before PATH for bare names.
    const child = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), [mode, '-'],{ cwd, stdio: [input, 'pipe', 'pipe'], timeout: 10 * 60_000, windowsHide: true, ...(signal ? { signal } : {}) });
    let stdout = '';
    let stderr = '';
    let failure: Error | undefined;
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''); });
    child.on('error', (error) => { failure = error; });
    child.on('close', (code, killed) => {
      if (!failure && code === 0) done(stdout);
      else fail(new Error(t('desktopSystem.update.runFailed', { name: 'tar.exe', error: String(stderr || failure?.message || killed || code).trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') })));
    });
  }).finally(() => closeSync(input));
}

export function badEntryName(name: string): string | null {
  const api = requireAssets();
  return nameProblem(api.archiveName(name), name);
}

const MAX_LINK_SWAPS = 32;

function linkProblem(code: number, name: string): Error {
  if (code === 1) return new Error(t('desktopSystem.update.linkInPackage', { name }));
  if (code === 2) return new Error(t('desktopSystem.update.linkOutsideFrameworks', { name }));
  if (code === 3) return new Error(t('desktopSystem.update.linkAbsolute', { name }));
  if (code === 4) return new Error(t('desktopSystem.update.linkTargetBad', { name }));
  if (code === 5) return new Error(t('desktopSystem.update.linkChainLoop', { name }));
  return new Error(t('desktopSystem.update.linkOutside', { name }));
}

async function listEntries(platform: NodeJS.Platform, zipPath: string, signal?: AbortSignal): Promise<string> {
  return platform === 'darwin'
    ? await run('/usr/bin/zipinfo', ['-1', zipPath], signal)
    : await runTar('-tf', zipPath, dirname(zipPath), signal);
}

function walk(dir: string, visit: (path: string, stat: Stats) => void): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    visit(path, stat);
    if (stat.isDirectory()) walk(path, visit);
  }
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Require symlinks to stay within staging and on macOS allow them only under .app Frameworks. Reject other links and special files. */
export function checkExtracted(stagingDir: string, platform: NodeJS.Platform): void {
  const root = realpathSync(stagingDir);
  walk(stagingDir, (path, stat) => {
    const shown = relative(stagingDir, path);
    if (stat.isSymbolicLink()) {
      if (platform !== 'darwin') throw linkProblem(1, shown);
      if (!/\.app[\\/]Contents[\\/]Frameworks[\\/]/.test(path + sep)) throw linkProblem(2, shown);
      const target = readlinkSync(path);
      if (isAbsolute(target)) throw linkProblem(3, shown);
      let real: string;
      try { real = realpathSync(path); } catch { real = resolve(realpathSync(dirname(path)), target); }
      if (!inside(root, real)) throw linkProblem(6, shown);
    } else if (!stat.isFile() && !stat.isDirectory()) {
      throw new Error(t('desktopSystem.update.entryNotFile', { name: shown }));
    }
    if (!inside(root, realpathSync(dirname(path)))) throw new Error(t('desktopSystem.update.extractedOutside', { name: shown }));
  });
}

/** Recheck asynchronously that all extracted Linux entries are regular files or directories to keep the main process responsive. */
async function checkExtractedPlain(stagingDir: string, signal?: AbortSignal, relativeDir = ''): Promise<void> {
  for (const name of await readdir(relativeDir === '' ? stagingDir : join(stagingDir, relativeDir))) {
    signal?.throwIfAborted();
    const shown = relativeDir === '' ? name : `${relativeDir}/${name}`;
    const stat = await lstat(join(stagingDir, shown));
    if (stat.isDirectory()) await checkExtractedPlain(stagingDir, signal, shown);
    else if (!stat.isFile()) throw new Error(t('desktopSystem.update.entryNotFile', { name: shown }));
  }
}

/** Extract to stagingDir (.tar.gz on Linux), validating names before extraction and links afterward. Throw on discrepancies. Caller handles cleanup. */
export async function unpackZip(options: { zipPath: string; stagingDir: string; platform: NodeJS.Platform; signal?: AbortSignal }): Promise<void> {
  const { zipPath, stagingDir, platform, signal } = options;
  if (platform === 'linux') {
    await extractTarGz({ archivePath: zipPath, stagingDir, signal });
    await checkExtractedPlain(stagingDir, signal);
    signal?.throwIfAborted();
    return;
  }
  const listing = await listEntries(platform, zipPath, signal);
  const { compared, checked, linkError, errorName } = await zipIndex(zipPath, signal, listing,
    { mac: platform === 'darwin', swaps: MAX_LINK_SWAPS });
  if (!compared) throw new Error(t('desktopSystem.update.zipListDiffers'));
  if (linkError) throw linkProblem(linkError, errorName);
  if (!checked) throw new Error(t('desktopSystem.update.zipUnreadable'));
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  if (platform === 'darwin') await run('/usr/bin/ditto', ['-x', '-k', zipPath, stagingDir], signal);
  else await runTar('-xf', zipPath, stagingDir, signal);
  checkExtracted(stagingDir, platform);
}

export interface StagedBundle {
  /** Package directory containing .app and package-manifest.json on macOS or the app directory itself on Windows. */
  folder: string;
  /** macOS .app or Windows app directory. */
  stagedApp: string;
  manifestPath: string;
}

/** Locate the package under stagingDir/<directory>/. Require one .app containing asset.executable on macOS or a directory containing resources/app on Windows and Linux. */
export function locateBundle(stagingDir: string, platform: NodeJS.Platform, asset: UpdateAsset): StagedBundle {
  const found = requireAssets().locateBundle(stagingDir, platform, asset.executable ?? '');
  if (found.code !== 0) throw new Error(found.code === 2 ? t('desktopSystem.update.appMany') : t('desktopSystem.update.appNotFound'));
  const folder = join(stagingDir, found.folder);
  return { folder, stagedApp: platform === 'darwin' ? join(folder, found.app) : folder, manifestPath: join(folder, 'package-manifest.json') };
}
