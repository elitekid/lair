// Check the Chrome native host launcher and manifest on every launch. Rewrite differences after moves or updates.
// Store the launcher in browser-bridge/ under the data directory. Run the bundled host via the app executable with ELECTRON_RUN_AS_NODE=1
// and pass that directory's browser-bridge.json path first to isolate test and installed app sockets.
// Registration depends on the data directory.
// Default launches use per-user NativeMessagingHosts directories on macOS and Linux for detected Chrome, Edge, Brave, Chromium, Naver Whale and Vivaldi.
// Windows uses HKCU (Whale and Vivaldi read Google\Chrome). Vivaldi connectivity was verified on Linux under ~/.config/vivaldi.
// On macOS use Chromium's NativeMessagingHosts convention under user data.
// Development or test launches with custom data directories such as --data-dir skip global registration. Write only to an explicit --browser-bridge-hosts-dir=<directory>.
// Setting it to NativeMessagingHosts under a test Chrome --user-data-dir connects only that test profile.
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BRIDGE_EXTENSIONS } from '../../../shared/browser-chrome';

export const BRIDGE_HOST_NAME = 'com.lair.browser_bridge';
/** Extension IDs for manifest allowed_origins (development, Chrome Web Store and Edge Add-ons) come from shared BRIDGE_EXTENSIONS. */
export const BRIDGE_EXTENSION_IDS: readonly string[] = Object.values(BRIDGE_EXTENSIONS);

export interface BridgeRegisterInput {
  dataDirectory: string;
  /** App executable (process.execPath). */
  executable: string;
  /** AppImage mount folder holding the executable, when the app runs from an AppImage. */
  appImageMount?: string;
  /** Absolute path to bundled dist/desktop/browser-bridge-host.cjs. */
  hostScript: string;
  /** Custom data directories skip global registration. */
  customData: boolean;
  /** Directory supplied by --browser-bridge-hosts-dir or undefined. */
  hostsDirOverride: string | undefined;
  /** Additional test extension ID (--browser-bridge-extension-id). */
  extraExtensionIds: readonly string[];
}

export interface BridgeRegisterResult {
  /** Count locations with newly written or already correct manifests. Zero means no registered browsers. */
  places: number;
  wrapper: string;
  errors: string[];
}

/** Browser data directories relative to macOS and Linux home directories. Presence indicates installation. */
function browserDirs(): string[] {
  const home = homedir();
  if (process.platform === 'darwin') {
    const base = join(home, 'Library', 'Application Support');
    return [join(base, 'Google', 'Chrome'), join(base, 'Microsoft Edge'), join(base, 'BraveSoftware', 'Brave-Browser'), join(base, 'Chromium'),
      join(base, 'Naver', 'Whale'), join(base, 'Vivaldi')];
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config');
  return [join(config, 'google-chrome'), join(config, 'microsoft-edge'), join(config, 'BraveSoftware', 'Brave-Browser'), join(config, 'chromium'),
    join(config, 'naver-whale'), join(config, 'vivaldi')];
}

// Write all four Windows keys regardless of installation. Brave 1.100.62 reads Google\Chrome and Chromium, ignoring BraveSoftware.
// Brave needs Google\Chrome even without Chrome installed. Edge uses Microsoft\Edge and Chrome for Testing uses Google\Chrome.
// Keep BraveSoftware for potential future support.
const WINDOWS_KEYS = ['Google\\Chrome', 'Microsoft\\Edge', 'BraveSoftware\\Brave-Browser', 'Chromium']
  .map(vendor => `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${BRIDGE_HOST_NAME}`);

function shQuote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }

/**
 * An AppImage mount folder is under /tmp and is gone after quit, when another local user can create it again.
 * Run the launcher only while the folder is our own FUSE mount.
 */
function mountGuard(mount: string): string[] {
  // /proc/mounts writes backslashes, spaces, tabs and newlines as octal escapes.
  const listed = mount.replace(/[\\ \t\n]/g, char => '\\' + char.charCodeAt(0).toString(8).padStart(3, '0'));
  return [`LAIR_MOUNT=${shQuote(listed)} awk -v uid="$(id -u)" '$2 == ENVIRON["LAIR_MOUNT"] && $3 ~ /^fuse\\./ && $4 ~ ("(^|,)user_id=" uid "(,|$)") { found = 1 } END { exit !found }' /proc/mounts || exit 1`];
}

function wrapperText(input: BridgeRegisterInput, bridgeFile: string): string {
  if (process.platform === 'win32') {
    // cmd reads batch lines using the current console code page (OEM by default). Switch to 65001 before paths in BOM-less UTF-8
    // to preserve non-ASCII paths including Korean. Redirect chcp to nul to protect extension I/O and double-quote paths.
    return ['@echo off', 'rem Lair Browser Bridge native messaging host (written by Lair on start).', 'setlocal',
      '"%SystemRoot%\\System32\\chcp.com" 65001 <nul >nul 2>&1',
      'set "ELECTRON_RUN_AS_NODE=1"', 'set "NODE_OPTIONS="',
      `"${input.executable}" "${input.hostScript}" "${bridgeFile}" %*`, ''].join('\r\n');
  }
  return ['#!/bin/sh', '# Lair Browser Bridge native messaging host (written by Lair on start).',
    ...(input.appImageMount ? mountGuard(input.appImageMount) : []),
    'unset NODE_OPTIONS NODE_REPL_EXTERNAL_MODULE',
    `ELECTRON_RUN_AS_NODE=1 exec ${shQuote(input.executable)} ${shQuote(input.hostScript)} ${shQuote(bridgeFile)} "$@"`, ''].join('\n');
}

async function writeIfChanged(path: string, text: string, mode?: number): Promise<void> {
  const current = await readFile(path, 'utf8').catch(() => null);
  if (current !== text) await writeFile(path, text, mode === undefined ? undefined : { mode });
  if (mode !== undefined) await chmod(path, mode);
}

function runReg(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile('reg', args, { windowsHide: true, timeout: 10_000 }, (error, stdout) => error ? reject(error) : resolve(String(stdout))));
}

async function registerWindowsKey(key: string, manifest: string): Promise<void> {
  const current = await runReg(['query', key, '/ve']).catch(() => '');
  if (current.includes(manifest)) return;
  await runReg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f']);
}

/** Write and register the launcher and manifest. Collect failures in errors so the app can run without integration. */
export async function registerBridgeHost(input: BridgeRegisterInput, bridgeFile: string): Promise<BridgeRegisterResult> {
  const errors: string[] = [];
  const folder = join(input.dataDirectory, 'browser-bridge');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const wrapper = join(folder, process.platform === 'win32' ? 'host.cmd' : 'host');
  await writeIfChanged(wrapper, wrapperText(input, bridgeFile), process.platform === 'win32' ? undefined : 0o700);
  const ids = [...new Set([...BRIDGE_EXTENSION_IDS, ...input.extraExtensionIds])];
  const manifest = `${JSON.stringify({ name: BRIDGE_HOST_NAME, description: 'Lair Browser Bridge', path: wrapper, type: 'stdio',
    allowed_origins: ids.map(id => `chrome-extension://${id}/`) }, null, 2)}\n`;
  const file = `${BRIDGE_HOST_NAME}.json`;
  let places = 0;
  const writeInto = async (dir: string) => {
    try { await mkdir(dir, { recursive: true }); await writeIfChanged(join(dir, file), manifest); places += 1; } catch (error) { errors.push(`${dir}: ${(error as Error).message}`); }
  };
  if (input.hostsDirOverride) {
    await writeInto(input.hostsDirOverride);
    return { places, wrapper, errors };
  }
  if (input.customData) return { places, wrapper, errors };
  if (process.platform === 'win32') {
    const local = join(folder, file);
    await writeIfChanged(local, manifest);
    for (const key of WINDOWS_KEYS) {
      try { await registerWindowsKey(key, local); places += 1; } catch (error) { errors.push(`${key}: ${(error as Error).message}`); }
    }
    return { places, wrapper, errors };
  }
  for (const dir of browserDirs()) {
    const exists = await stat(dir).then(info => info.isDirectory(), () => false);
    if (exists) await writeInto(join(dir, 'NativeMessagingHosts'));
  }
  return { places, wrapper, errors };
}
