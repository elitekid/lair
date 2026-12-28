/**
 * Pure helpers for Chrome-style sec-ch-ua* headers and a reduced User-Agent. Electron lacks Chrome's ClientHintsControllerDelegate,
 * so it omits hints and exposes the full version in the UA, triggering Cloudflare Turnstile human verification.
 */

const GREASEY_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASED_VERSIONS = ['8', '99', '24'];

/** Lowercase high-entropy hint names sent only when the origin requests them via Accept-CH. */
export const HIGH_ENTROPY_HINT_NAMES: ReadonlySet<string> = new Set([
  'sec-ch-ua-arch',
  'sec-ch-ua-bitness',
  'sec-ch-ua-full-version',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-model',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-wow64',
]);

export interface ClientHintValues {
  /** Always sent, keyed by lowercase hint name. */
  low: Readonly<Record<string, string>>;
  /** Sent on Accept-CH request only, keyed by lowercase name. Omit unavailable hints. */
  high: Readonly<Record<string, string>>;
}

export interface ClientHintInput {
  /** process.versions.chrome (e.g. 152.0.7977.169) */
  chromeVersion: string;
  /** process.platform */
  platform: string;
  /** process.arch */
  arch: string;
  /** process.getSystemVersion() (only for macOS platform-version) */
  systemVersion: string;
}

/** Reduce 'Chrome/152.0.7977.169' to 'Chrome/152.0.0.0' as in Chrome's UA. */
export function reduceChromeUserAgent(userAgent: string): string {
  return userAgent.replace(/Chrome\/(\d+)\.\d+\.\d+\.\d+/, 'Chrome/$1.0.0.0');
}

interface Brand { brand: string; version: string }

/** Follow Chromium user_agent_utils.cc GREASE rules. Shuffle GREASE and Chromium using the major version as the seed. */
function brandList(major: number, fullVersion: string | null): Brand[] {
  const greaseBrand = `Not${GREASEY_CHARS[major % 11]}A${GREASEY_CHARS[(major + 1) % 11]}Brand`;
  const greaseVersion = GREASED_VERSIONS[major % 3];
  const grease: Brand = { brand: greaseBrand, version: fullVersion === null ? greaseVersion : `${greaseVersion}.0.0.0` };
  const chromium: Brand = { brand: 'Chromium', version: fullVersion === null ? String(major) : fullVersion };
  return major % 2 === 0 ? [grease, chromium] : [chromium, grease];
}

function brandHeader(brands: readonly Brand[]): string {
  return brands.map(item => `"${item.brand}";v="${item.version}"`).join(', ');
}

function platformName(platform: string): string | null {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return null;
}

export function buildClientHints(input: ClientHintInput): ClientHintValues {
  const major = Number.parseInt(input.chromeVersion.split('.')[0] ?? '', 10);
  const low: Record<string, string> = {};
  const high: Record<string, string> = {};
  if (!Number.isFinite(major)) return { low, high };
  low['sec-ch-ua'] = brandHeader(brandList(major, null));
  low['sec-ch-ua-mobile'] = '?0';
  const platform = platformName(input.platform);
  if (platform) low['sec-ch-ua-platform'] = `"${platform}"`;
  high['sec-ch-ua-arch'] = input.arch === 'arm64' || input.arch === 'arm' ? '"arm"' : '"x86"';
  high['sec-ch-ua-bitness'] = input.arch === 'arm64' || input.arch === 'x64' ? '"64"' : '"32"';
  high['sec-ch-ua-full-version'] = `"${input.chromeVersion}"`;
  high['sec-ch-ua-full-version-list'] = brandHeader(brandList(major, input.chromeVersion));
  high['sec-ch-ua-model'] = '""';
  // Omit on other systems where matching navigator values is unreliable.
  if (input.platform === 'darwin' && input.systemVersion) high['sec-ch-ua-platform-version'] = `"${input.systemVersion}"`;
  if (input.platform === 'win32') high['sec-ch-ua-wow64'] = '?0';
  return { low, high };
}

/** The same values as CDP userAgentMetadata, for a debugger override of one page's User-Agent. */
export function userAgentMetadata(input: ClientHintInput): object {
  const major = Number.parseInt(input.chromeVersion.split('.')[0] ?? '', 10);
  const version = input.platform === 'darwin' ? input.systemVersion.split('.') : [];
  return {
    brands: brandList(major, null), fullVersionList: brandList(major, input.chromeVersion), fullVersion: input.chromeVersion,
    platform: platformName(input.platform) ?? '', platformVersion: version.length === 2 ? `${input.systemVersion}.0` : version.length ? input.systemVersion : '',
    architecture: input.arch === 'arm64' || input.arch === 'arm' ? 'arm' : 'x86', bitness: input.arch === 'arm64' || input.arch === 'x64' ? '64' : '32',
    model: '', mobile: false, wow64: false, formFactors: ['Desktop'],
  };
}

/** Extract only known high-entropy hint names from Accept-CH in lowercase. */
export function parseAcceptCh(value: string): string[] {
  const names: string[] = [];
  for (const part of value.split(',')) {
    const name = part.trim().replace(/^"|"$/g, '').toLowerCase();
    if (HIGH_ENTROPY_HINT_NAMES.has(name) && !names.includes(name)) names.push(name);
  }
  return names;
}
