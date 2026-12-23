// Identify the browser extension's native messaging host.
// Chrome uses the browser/chrome/register.ts wrapper to run this bundled file with the app executable and ELECTRON_RUN_AS_NODE=1.
// Exclude this host from other running app instances by matching the installed executable immediately followed by its host program's absolute path.
// Match full paths to avoid excluding unrelated runs with the same filename, including later CLI arguments. All three platform update helpers implement this check.
import { posix, win32 } from 'node:path';
import { requireAssets } from '../assets-native';

/** Bundled host program filename under dist/desktop/ from scripts/build.mjs. */
export const BRIDGE_HOST_SCRIPT = 'browser-bridge-host.cjs';
/** Host path inside the macOS .app or Windows and Linux installation directory. Packages contain an unpacked app directory without asar, as in update/verify.ts. */
export const MAC_BRIDGE_HOST_PATH = `Contents/Resources/app/dist/desktop/${BRIDGE_HOST_SCRIPT}`;
export const BRIDGE_HOST_PATH = ['resources', 'app', 'dist', 'desktop', BRIDGE_HOST_SCRIPT] as const;

/** Check the first argument after the executable in Linux /proc/<pid>/cmdline or the Windows command prefix. The caller verifies the installed executable. */
export function argvRunsBridgeHost(argv: readonly string[], installPath: string, platform: NodeJS.Platform = process.platform, api = requireAssets()): boolean {
  const script = argv[1];
  if (!script) return false;
  const windows = platform === 'win32';
  const actual = windows ? script.toLowerCase() : script;
  const expected = windows ? win32.join(installPath, ...BRIDGE_HOST_PATH).toLowerCase() : posix.join(installPath, ...BRIDGE_HOST_PATH);
  if (/[\uD800-\uDFFF]/u.test(actual) || /[\uD800-\uDFFF]/u.test(expected)) return false;
  return api.bridgeScript(actual, expected);
}

/** Match the host program immediately after ps comm under Contents/MacOS in macOS ps args, where spaces prevent splitting paths.
 * Intervening arguments such as lair.cjs or --inspect disqualify the command. */
export function macArgsRunBridgeHost(args: string, installPath: string, exePath: string): boolean {
  return !otherMacCommands([args], [exePath], installPath);
}

// Check one ps response in a batch while respecting command-line boundaries.
export function otherMacCommands(args: string[], executables: string[], installPath: string): boolean {
  const directory = `${installPath}/Contents/MacOS/`;
  const script = `${installPath}/${MAC_BRIDGE_HOST_PATH}`;
  return requireAssets().otherMac(args, executables, directory, script);
}

/** Parse only the Windows executable and first argument, accepting bare or double-quoted values. The host wrapper quotes both.
 * Return an empty list for forms the wrapper never emits, such as text immediately after a closing quote. */
export function windowsLeadingArgs(line: string, api = requireAssets()): string[] {
  if (/[\uD800-\uDFFF]/u.test(line)) return [];
  return api.leadingArgs(line);
}

/** Inspect only paths that could block an update. */
export function windowsBridgeTest(installPath: string): (line: string | null) => boolean {
  const api = requireAssets();
  const expected = win32.join(installPath, ...BRIDGE_HOST_PATH).toLowerCase();
  return line => {
    const args = api.leadingArgs(line ?? '');
    return api.bridgeScript(args[1]?.toLowerCase() ?? '', expected);
  };
}
