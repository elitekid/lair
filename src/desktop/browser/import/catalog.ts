// Paths and key names by OS and browser. detect.ts checks file existence.
import { posix, win32 } from 'node:path';
import type { DetectEnv } from './protocol';

export interface ChromiumCandidate {
  /** Distinct IDs for separate installations of the same browser, including snap and flatpak. */
  id: string; label: string; root: string;
  keychainService?: string; keychainAccount?: string;
  secretApplications?: string[];
  kwallet?: { folder: string; entry: string };
}

type PathModule = typeof posix;

/** Follow the requested platform's path rules. */
export function pathFor(platform: NodeJS.Platform): PathModule {
  return platform === 'win32' ? win32 : posix;
}

const MAC: { id: string; label: string; dir: string; service: string; account?: string }[] = [
  { id: 'chrome', label: 'Chrome', dir: 'Google/Chrome', service: 'Chrome Safe Storage', account: 'Chrome' },
  { id: 'edge', label: 'Microsoft Edge', dir: 'Microsoft Edge', service: 'Microsoft Edge Safe Storage', account: 'Microsoft Edge' },
  { id: 'brave', label: 'Brave', dir: 'BraveSoftware/Brave-Browser', service: 'Brave Safe Storage', account: 'Brave' },
  { id: 'vivaldi', label: 'Vivaldi', dir: 'Vivaldi', service: 'Vivaldi Safe Storage', account: 'Vivaldi' },
  { id: 'opera', label: 'Opera', dir: 'com.operasoftware.Opera', service: 'Opera Safe Storage', account: 'Opera' },
  { id: 'chromium', label: 'Chromium', dir: 'Chromium', service: 'Chromium Safe Storage', account: 'Chromium' },
  { id: 'arc', label: 'Arc', dir: 'Arc/User Data', service: 'Arc Safe Storage', account: 'Arc' },
  { id: 'whale', label: 'Whale', dir: 'Naver/Whale', service: 'Whale Safe Storage' },
];

const WIN: { id: string; label: string; base: 'local' | 'roaming'; dir: string }[] = [
  { id: 'chrome', label: 'Chrome', base: 'local', dir: 'Google\\Chrome\\User Data' },
  { id: 'edge', label: 'Microsoft Edge', base: 'local', dir: 'Microsoft\\Edge\\User Data' },
  { id: 'brave', label: 'Brave', base: 'local', dir: 'BraveSoftware\\Brave-Browser\\User Data' },
  { id: 'vivaldi', label: 'Vivaldi', base: 'local', dir: 'Vivaldi\\User Data' },
  { id: 'chromium', label: 'Chromium', base: 'local', dir: 'Chromium\\User Data' },
  { id: 'whale', label: 'Whale', base: 'local', dir: 'Naver\\Naver Whale\\User Data' },
  { id: 'arc', label: 'Arc', base: 'local', dir: 'Packages\\TheBrowserCompany.Arc_ttt1ap7aakyb4\\LocalCache\\Local\\Arc\\User Data' },
  { id: 'opera', label: 'Opera', base: 'roaming', dir: 'Opera Software\\Opera Stable' },
  { id: 'opera-gx', label: 'Opera GX', base: 'roaming', dir: 'Opera Software\\Opera GX Stable' },
];

/** libsecret application brand and KWallet name. */
const BRANDS = {
  chrome: { label: 'Chrome', apps: ['chrome'], kwallet: 'Chrome' },
  edge: { label: 'Microsoft Edge', apps: ['edge', 'microsoft-edge'], kwallet: 'Microsoft Edge' },
  brave: { label: 'Brave', apps: ['brave'], kwallet: 'Brave' },
  vivaldi: { label: 'Vivaldi', apps: ['vivaldi'], kwallet: 'Vivaldi' },
  opera: { label: 'Opera', apps: ['opera'], kwallet: 'Opera' },
  chromium: { label: 'Chromium', apps: ['chromium'], kwallet: 'Chromium' },
  whale: { label: 'Whale', apps: ['whale'], kwallet: 'Whale' },
} as const;

type BrandKey = keyof typeof BRANDS;

const LINUX: { id: string; brand: BrandKey; base: 'config' | 'home'; dir: string }[] = [
  { id: 'chrome', brand: 'chrome', base: 'config', dir: 'google-chrome' },
  { id: 'chrome-flatpak', brand: 'chrome', base: 'home', dir: '.var/app/com.google.Chrome/config/google-chrome' },
  { id: 'edge', brand: 'edge', base: 'config', dir: 'microsoft-edge' },
  { id: 'edge-flatpak', brand: 'edge', base: 'home', dir: '.var/app/com.microsoft.Edge/config/microsoft-edge' },
  { id: 'brave', brand: 'brave', base: 'config', dir: 'BraveSoftware/Brave-Browser' },
  { id: 'brave-snap', brand: 'brave', base: 'home', dir: 'snap/brave/current/.config/BraveSoftware/Brave-Browser' },
  { id: 'brave-flatpak', brand: 'brave', base: 'home', dir: '.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser' },
  { id: 'vivaldi', brand: 'vivaldi', base: 'config', dir: 'vivaldi' },
  { id: 'vivaldi-flatpak', brand: 'vivaldi', base: 'home', dir: '.var/app/com.vivaldi.Vivaldi/config/vivaldi' },
  { id: 'opera', brand: 'opera', base: 'config', dir: 'opera' },
  { id: 'opera-snap', brand: 'opera', base: 'home', dir: 'snap/opera/current/.config/opera' },
  { id: 'chromium', brand: 'chromium', base: 'config', dir: 'chromium' },
  { id: 'chromium-snap', brand: 'chromium', base: 'home', dir: 'snap/chromium/common/chromium' },
  { id: 'chromium-flatpak', brand: 'chromium', base: 'home', dir: '.var/app/org.chromium.Chromium/config/chromium' },
  { id: 'whale', brand: 'whale', base: 'config', dir: 'naver-whale' },
];

function nonEmpty(v: string | undefined): string | undefined {
  return v && v.length > 0 ? v : undefined;
}

function linuxConfigHome(home: string, env: DetectEnv): string {
  return nonEmpty(env.XDG_CONFIG_HOME) ?? posix.join(home, '.config');
}

function winLocal(home: string, env: DetectEnv): string {
  return nonEmpty(env.LOCALAPPDATA) ?? win32.join(home, 'AppData', 'Local');
}

function winRoaming(home: string, env: DetectEnv): string {
  return nonEmpty(env.APPDATA) ?? win32.join(home, 'AppData', 'Roaming');
}

/** Chromium User Data root candidates in display priority order. */
export function chromiumCandidates(platform: NodeJS.Platform, home: string, env: DetectEnv): ChromiumCandidate[] {
  if (platform === 'darwin') {
    const base = posix.join(home, 'Library', 'Application Support');
    return MAC.map((m) => ({
      id: m.id, label: m.label, root: posix.join(base, m.dir),
      keychainService: m.service, ...(m.account ? { keychainAccount: m.account } : {}),
    }));
  }
  if (platform === 'win32') {
    return WIN.map((w) => ({
      id: w.id, label: w.label, root: win32.join(w.base === 'local' ? winLocal(home, env) : winRoaming(home, env), w.dir),
    }));
  }
  if (platform === 'linux') {
    const config = linuxConfigHome(home, env);
    return LINUX.map((l) => {
      const brand = BRANDS[l.brand];
      const apps = [...new Set<string>([...brand.apps, 'chromium', 'chrome'])];
      return {
        id: l.id, label: brand.label, root: posix.join(l.base === 'config' ? config : home, l.dir),
        secretApplications: apps,
        kwallet: { folder: `${brand.kwallet} Keys`, entry: `${brand.kwallet} Safe Storage` },
      };
    });
  }
  return [];
}

/** Candidate Firefox profile roots containing profiles.ini. */
export function firefoxRoots(platform: NodeJS.Platform, home: string, env: DetectEnv): string[] {
  if (platform === 'darwin') return [posix.join(home, 'Library', 'Application Support', 'Firefox')];
  if (platform === 'win32') return [win32.join(winRoaming(home, env), 'Mozilla', 'Firefox')];
  if (platform === 'linux') {
    return [
      posix.join(linuxConfigHome(home, env), 'mozilla', 'firefox'),
      posix.join(home, '.mozilla', 'firefox'),
      posix.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
      posix.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
      posix.join(home, '.var', 'app', 'org.mozilla.firefox', 'config', 'mozilla', 'firefox'),
    ];
  }
  return [];
}
