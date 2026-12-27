// Verify extracted build.json, per-file hashes in package-manifest.json, macOS signatures and identifiers, and Linux executable and chrome-sandbox.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { UPDATE_EXECUTABLE_NAMES } from './asset-keys';
import { requireAssets, stagingRead, withVerifier } from '../assets-native';
import { fileError, sha256File } from './download';
import { realFs } from './real-fs';
import type { UpdateAsset, UpdateInfo } from './types';
import { t } from '../../shared/i18n/desktop-system';
import { windowsPublisher } from './windows';

const { lstat } = realFs.promises;

export interface CurrentSigning {
  /** Whether the current app has a Developer ID Application signature. */
  developerId: boolean;
  team: string;
  bundleId: string;
  executable: string;
}

export interface VerifyResult {
  /** SHA-256 of package-manifest.json or the entire AppImage. */
  manifestSha256: string;
  team?: string;
  bundleId?: string;
  executable?: string;
  windowsPublisher?: string;
  /** Linux chrome-sandbox states are none without setuid root, carry for identical contents and mismatch for changed or missing replacements. */
  linuxSandbox?: 'none' | 'carry' | 'mismatch';
}

/** The signed feed authenticates the whole file. Check for a type 2 AppImage before offering to apply it. */
export async function verifyAppImage(stagedApp: string, asset: UpdateAsset): Promise<VerifyResult> {
  const file = await realFs.promises.open(stagedApp, 'r');
  try {
    const header = Buffer.alloc(11);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || header.readUInt32BE(0) !== 0x7f454c46 ||
        header[8] !== 0x41 || header[9] !== 0x49 || header[10] !== 2) {
      throw new Error(t('desktopSystem.update.appImageUnsupported'));
    }
    await file.chmod(0o755);
    return { manifestSha256: asset.sha256, executable: asset.executable };
  } finally { await file.close(); }
}

/** If installed chrome-sandbox is setuid root on Linux, compare its contents with the new build. */
async function linuxSandboxOf(installPath: string, stagedApp: string, signal?: AbortSignal): Promise<'none' | 'carry' | 'mismatch'> {
  let installed;
  try { installed = await lstat(join(installPath, 'chrome-sandbox')); } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw error;
  }
  signal?.throwIfAborted();
  const api = requireAssets();
  const carry = api.carrySandbox(installed.isFile(), installed.uid, installed.mode);
  if (!carry) return 'none';
  const stagedPath = join(stagedApp, 'chrome-sandbox');
  let staged;
  try { staged = await lstat(stagedPath); } catch {
    signal?.throwIfAborted();
    return 'mismatch';
  }
  signal?.throwIfAborted();
  if (!staged.isFile()) return 'mismatch';
  const [now, next] = await Promise.allSettled([
    sha256File(join(installPath, 'chrome-sandbox'), signal),
    sha256File(stagedPath, signal),
  ]);
  const code = api.sandboxResult(!!signal?.aborted, now.status === 'fulfilled', next.status === 'fulfilled',
    'value' in now ? now.value : '', 'value' in next ? next.value : '');
  if (code === 2) signal!.throwIfAborted();
  if (code === 3) throw (now as PromiseRejectedResult).reason;
  if (code === 4) throw (next as PromiseRejectedResult).reason;
  return code === 1 ? 'carry' : 'mismatch';
}

function run(file: string, args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 5 * 60_000, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      if (error) fail(Object.assign(new Error(String(stderr || error.message).trim().slice(0, 400).replace(/[\uD800-\uDBFF]$/, '')), { stderr: String(stderr) }));
      else done({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function plistValue(plist: string, key: string, signal?: AbortSignal): Promise<string> {
  return (await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], signal)).stdout.trim();
}

/** Read .app signing details from codesign -dv stderr and the executable name from Info.plist. */
export async function currentSigning(installPath: string, signal?: AbortSignal): Promise<CurrentSigning> {
  let text = '';
  try { text = (await run('/usr/bin/codesign', ['-dv', '--verbose=4', installPath], signal)).stderr; } catch { /* Leave unsigned values empty below. */ }
  signal?.throwIfAborted();
  const teamPrefix = 'TeamIdentifier=';
  const bundlePrefix = 'Identifier=';
  const authorityPrefix = 'Authority=Developer ID Application:';
  const fields = requireAssets().signingFields(text, teamPrefix, bundlePrefix, authorityPrefix);
  const team = fields.team.trim();
  return {
    developerId: fields.authority && team !== '' && team !== 'not set',
    team: team === 'not set' ? '' : team,
    bundleId: fields.bundle.trim(),
    executable: await plistValue(join(installPath, 'Contents', 'Info.plist'), 'CFBundleExecutable', signal).catch(() => { signal?.throwIfAborted(); return ''; }),
  };
}

/**
 * Keep the current executable name when the feed omits it or matches it (case-insensitive on Windows).
 * Accept a different feed name only if both names are allowlisted.
 */
export function targetExecutable(platform: NodeJS.Platform, current: string, feed: string | undefined): string {
  if (feed === undefined) return current;
  const foldedCurrent = platform === 'win32' ? current.toLowerCase() : current;
  const foldedTarget = platform === 'win32' ? feed.toLowerCase() : feed;
  const allowed: readonly string[] = platform === 'darwin' || platform === 'win32' || platform === 'linux' ? UPDATE_EXECUTABLE_NAMES[platform] : [];
  if (/[\uD800-\uDFFF]/u.test(current) || /[\uD800-\uDFFF]/u.test(feed)) {
    throw new Error(t('desktopSystem.update.executableFeedDiffers'));
  }
  const choice = requireAssets().executableChoice(current, feed, foldedCurrent, foldedTarget, allowed);
  if (choice === 0) return current;
  if (choice === 1) return feed;
  throw new Error(t('desktopSystem.update.executableFeedDiffers'));
}

export function appRootOf(platform: NodeJS.Platform, stagedApp: string): string {
  return platform === 'darwin' ? join(stagedApp, 'Contents', 'Resources', 'app') : join(stagedApp, 'resources', 'app');
}

export async function verifyStaged(options: {
  platform: NodeJS.Platform;
  stagedApp: string;
  manifestPath: string;
  asset: UpdateAsset;
  info: UpdateInfo;
  /** Current macOS signing details read with the same function. */
  current?: CurrentSigning;
  /** Current Windows executable name, also required in the new app directory. */
  windowsExecutable?: string;
  windowsCurrentPublisher?: string;
  /** Linux installation path and current executable name, required with execute permission in the new app directory. */
  linux?: { executable: string; installPath: string };
  signal?: AbortSignal;
}): Promise<VerifyResult> {
  const { platform, stagedApp, manifestPath, asset, info, current, windowsExecutable, signal } = options;
  signal?.throwIfAborted();
  const api = requireAssets();
  const appRoot = appRootOf(platform, stagedApp);
  // Check package build.json against the feed.
  const path = join(appRoot, 'build.json');
  const mismatch = await stagingRead(signal, () =>
    withVerifier(path, signal, (reader, stop) => reader.buildCheck(stop, path, asset.build, info.release)));
  if (mismatch !== 0 && mismatch !== 1 && mismatch !== 2) throw new Error(t('desktopSystem.update.buildJsonUnreadable'));
  if (mismatch === 1 || /[\uD800-\uDFFF]/u.test(asset.build)) throw new Error(t('desktopSystem.update.buildDiffers'));
  if (mismatch === 2) throw new Error(t('desktopSystem.update.releaseDiffers'));
  // Check per-file manifest hashes.
  const win = platform === 'win32';
  const hashRoot = win ? stagedApp : appRoot;
  const field = win ? 'package_sha256' : 'app_sha256';
  const buildName = win ? 'resources/app/build.json' : 'build.json';
  const extra = win ? 'package-manifest.json' : '';
  // The staging lock remains held until the worker has closed its files.
  const checked = /[\uD800-\uDFFF]/u.test(manifestPath) ? undefined : await stagingRead(signal, () =>
    withVerifier(hashRoot, signal, (reader, stop) =>
      reader.verifyFiles(stop, hashRoot, manifestPath, field, buildName, extra)));
  if (!checked) throw new Error(t('desktopSystem.update.manifestUnreadable'));
  if (checked.code !== 0) {
    const { name } = checked;
    if (checked.code === 1) throw new Error(t('desktopSystem.update.manifestBadEntry', { name }));
    if (checked.code === 2) throw new Error(t('desktopSystem.update.manifestMissing', { name }));
    if (checked.code === 3) throw new Error(t('desktopSystem.update.manifestNotFile', { name }));
    if (checked.code === 4) throw new Error(t('desktopSystem.update.manifestHash', { name }));
    if (checked.code === 6) throw new Error(t('desktopSystem.update.manifestExtra', { name }));
    if (checked.code === 7) throw new Error(t('desktopSystem.update.manifestNoHashes'));
    if (checked.code === 8) throw new Error(t('desktopSystem.update.manifestNoBuild'));
    if (checked.code === 9) throw new Error(t('desktopSystem.update.entryNotFile', { name }));
    const syscall = ({ 11: 'read', 12: 'lstat', 13: 'open', 14: 'scandir' } as Record<number, string>)[checked.code];
    if (syscall) throw fileError(checked, syscall, join(hashRoot, name));
    throw new Error(t('desktopSystem.update.manifestUnreadable'));
  }
  const manifestSha256 = checked.digest;
  if (!manifestSha256) throw new Error(t('desktopSystem.update.manifestUnreadable'));
  signal?.throwIfAborted();
  const linux = options.linux;
  const executable = platform === 'linux' ? linux?.executable : windowsExecutable;
  const plan = api.stagedPlatform(platform, !!executable, !!options.windowsCurrentPublisher, !!current?.developerId);
  if (plan === 0) return { manifestSha256 };
  if (plan === 3) throw new Error(t('desktopSystem.update.executableMissing', { name: 'LINUX_EXECUTABLE_REQUIRED' }));
  if (plan === 5) throw new Error(t('desktopSystem.update.signReadFailed', { error: 'AUTHENTICODE_CURRENT_PUBLISHER_REQUIRED' }));
  if (plan === 4 || plan === 6) {
    const to = targetExecutable(platform, executable!, asset.executable);
    let stat;
    try { stat = await lstat(join(stagedApp, to)); } catch {
      signal?.throwIfAborted();
      throw new Error(t('desktopSystem.update.executableMissing', { name: to }));
    }
    signal?.throwIfAborted();
    const mode = api.executableMode(stat.isFile(), stat.mode, plan === 4);
    if (mode === 1) throw new Error(t('desktopSystem.update.executableMissing', { name: to }));
    if (mode === 2) throw new Error(t('desktopSystem.update.executableNotExecutable', { name: to }));
    if (plan === 4) return { manifestSha256, executable: to, linuxSandbox: await linuxSandboxOf(linux!.installPath, stagedApp, signal) };
    const publisher = await windowsPublisher(join(stagedApp, to), signal);
    const installed = options.windowsCurrentPublisher!;
    const same = !/[\uD800-\uDFFF]/u.test(publisher) && !/[\uD800-\uDFFF]/u.test(installed)
      && api.sameIdentity(publisher, installed);
    if (!same) throw new Error(t('desktopSystem.update.signCheckFailed', { error: 'AUTHENTICODE_PUBLISHER_MISMATCH' }));
    return { manifestSha256, executable: to, windowsPublisher: publisher };
  }
  // Check macOS signatures and identifiers.
  if (plan === 1 || !current) throw new Error(t('desktopSystem.update.notDeveloperIdNow'));
  try { await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedApp], signal); }
  catch (error) { signal?.throwIfAborted(); throw new Error(t('desktopSystem.update.signCheckFailed', { error: (error as Error).message })); }
  signal?.throwIfAborted();
  const staged = await currentSigning(stagedApp, signal);
  signal?.throwIfAborted();
  const target = asset.executable ?? current.executable;
  const feedBundle = asset.bundleId ?? staged.bundleId;
  if ([target, current.executable, staged.executable].some(value => /[\uD800-\uDFFF]/u.test(value))) {
    throw new Error(t('desktopSystem.update.executableFeedDiffers'));
  }
  if ([feedBundle, current.bundleId, staged.bundleId, current.team, staged.team].some(value => /[\uD800-\uDFFF]/u.test(value))) {
    throw new Error(t('desktopSystem.update.bundleIdFeedDiffers'));
  }
  const verdict = api.macIdentity({
    signed: staged.developerId, team: staged.team, installedTeam: current.team, bundle: staged.bundleId,
    installedBundle: current.bundleId, executable: staged.executable, current: current.executable, target, feedBundle,
  }, UPDATE_EXECUTABLE_NAMES.darwin);
  if (verdict === 1) throw new Error(t('desktopSystem.update.newNotDeveloperId'));
  if (verdict === 2) throw new Error(t('desktopSystem.update.teamDiffers', { next: String(staged.team), now: String(current.team) }));
  if (verdict === 3) throw new Error(t('desktopSystem.update.bundleIdDiffers', { next: String(staged.bundleId), now: String(current.bundleId) }));
  if (verdict === 4) throw new Error(t('desktopSystem.update.executableFeedDiffers'));
  if (verdict === 5) throw new Error(t('desktopSystem.update.executableDiffers', { next: String(staged.executable), now: target }));
  if (verdict === 6) throw new Error(t('desktopSystem.update.bundleIdFeedDiffers'));
  return { manifestSha256, team: staged.team, bundleId: staged.bundleId, executable: staged.executable };
}
