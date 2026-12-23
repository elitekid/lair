import { themeFileVersion } from './theme-version';
import { ICON_NAMES } from '../shared/icon-names';
import {
  THEME_BG_AREAS, THEME_FONT_EXTENSIONS, THEME_FORMAT_VERSION, THEME_IMAGE_EXTENSIONS, THEME_LIMITS, THEME_PACKAGE, THEME_SCENE_LIMITS, THEME_SCENE_TYPES, THEME_VIDEO_TYPES,
  type ThemeFile, type ThemeFontFile, type ThemeIconSource, type ThemePackageFailure, type ThemePackageLicense,
} from '../shared/theme-catalog';

type Result<T> = { ok: true; value: T } | ThemePackageFailure;
export const maxThemePackageEntries = 1 + THEME_BG_AREAS.length + 1 + THEME_LIMITS.fontListMax * 2 + 1 + ICON_NAMES.length + THEME_SCENE_LIMITS.files + THEME_PACKAGE.signatureEntries;

// Generate reference path regexes and Pruv tables for ASCII character classes, name lengths and extensions from one specification.
const alphabet = [/[a-z0-9-]/, /[0-9a-f]/, /[a-zA-Z0-9_-]/, /[a-zA-Z0-9_.-]/];
const segment = alphabet[2].source + alphabet[3].source + '*';
const hashLength = 16;
const nameLimit = 64;
const zipNameLimit = 0xffff;
const signatureRoot = 'signatures/';
const types = [
  ['image', 'theme/images/', 0, 1, nameLimit, THEME_IMAGE_EXTENSIONS],
  ['video', 'theme/videos/', 1, hashLength, hashLength, Object.keys(THEME_VIDEO_TYPES)],
  ['font', 'theme/fonts/', 1, hashLength, hashLength, THEME_FONT_EXTENSIONS],
  ['font-notice', 'theme/fonts/', 1, hashLength, hashLength, ['license.txt']],
  ['icons', 'theme/icons/', 1, hashLength, hashLength, ['json']],
  ['icon-notice', 'theme/icons-notices/', 1, hashLength, nameLimit, ['txt']],
  ['scene', 'theme/scene/', 1, hashLength, hashLength, Object.keys(THEME_SCENE_TYPES)],
] as const;
const paths: Array<readonly [typeof types[number][0] | 'signature', RegExp]> = types.map(([role, root, kind, min, max, extensions]) =>
  [role, new RegExp('^' + root + alphabet[kind].source + '{' + min + ',' + max + '}\\.(?:' + extensions.join('|').replaceAll('.', '\\.') + ')$')]);
paths.push(['signature', new RegExp('^' + signatureRoot + '(?:' + segment + '/)*' + segment + '$')]);

const roleInputs = {
  manifest: THEME_PACKAGE.manifest, signatureRoot, zipNameLimit, signatures: THEME_PACKAGE.signatureEntries,
  prefixes: types.map(row => row[1]),
  classes: Uint8Array.from({ length: 128 }, (_, code) =>
    alphabet.reduce((mask, pattern, bit) => pattern.test(String.fromCharCode(code)) ? mask | (1 << bit) : mask, 0)),
  // Each format stores the name character class, minimum length, maximum length and extension count.
  bounds: types.flatMap(([, , kind, min, max, extensions]) => [1 << kind, min, max, extensions.length]),
  extensions: types.flatMap(row => [...row[5]]),
};
export type ThemePackageRole = 'manifest' | typeof paths[number][0];
export function themePackageRole(path: string): ThemePackageRole | undefined {
  if (path === THEME_PACKAGE.manifest) return 'manifest';
  if (/[^\x20-\x7e]/.test(path)) return undefined;
  return paths.find(([, pattern]) => pattern.test(path))?.[0];
}

export interface ThemeZipEntry {
  path: string;
  role: ThemePackageRole;
  method: 0 | 8;
  offset: number;
  compressedBytes: number;
  bytes: number;
  crc: number;
}
type IndexedMember = Omit<ThemeZipEntry, 'role'>;
export type ThemeWriter = (sources: readonly ThemeZipSource[], limit: number, rules: typeof roleInputs) =>
  { local: Uint8Array[]; tail: Uint8Array } | number | null;

export interface ThemeZipReader {
  themeMembers(data: Uint8Array, max: number, limit: number, rules: typeof roleInputs): { members: IndexedMember[]; roles: number[] } | number;
  themeTail(tail: Uint8Array, size: number, max: number, limit: number, rules: typeof roleInputs): {
    end: number;
    roles: number[];
    count: number;
    plan: {
      headerOffset(index: number): number;
      headerSize(index: number): number;
      read(index: number, local: Uint8Array): IndexedMember | null;
    };
  } | number;
}

/** read must return exactly the requested range. Only ZIP metadata is interpreted here. */
export async function readThemeZip(
  size: number, read: (offset: number, bytes: number) => Promise<Uint8Array>,
  reader: ThemeZipReader,
): Promise<Result<ThemeZipEntry[]>> {
  const bad: ThemePackageFailure = { ok: false, code: 'bad-zip' };
  if (size > THEME_PACKAGE.inputBytes) return { ok: false, code: 'too-large' };
  if (!Number.isSafeInteger(size) || size < 22) return bad;
  const tailStart = Math.max(0, size - 22 - 0xffff);
  try {
    const bytesAtEnd = await read(tailStart, size - tailStart);
    const entries: ThemeZipEntry[] = [];
    // For large themes, reuse the central directory from the buffered tail and read only headers through the original handle.
    // Preserve diagnostic order when extra fields or ordering differ.
    let indexed = tailStart === 0 ? reader.themeMembers(bytesAtEnd, maxThemePackageEntries, THEME_PACKAGE.unpackedBytes, roleInputs) : null;
    if (tailStart > 0) {
      const directoryPlan = reader.themeTail(bytesAtEnd, size, maxThemePackageEntries, THEME_PACKAGE.unpackedBytes, roleInputs);
      if (typeof directoryPlan === 'number') indexed = directoryPlan;
      else if (directoryPlan) {
        indexed = directoryPlan.end;
        const { plan, roles, count } = directoryPlan;
        const members: IndexedMember[] = [];
        // Pruv returns header ranges only through the first failing entry.
        for (let i = 0; i < count; i++) {
          const item = plan.read(i, await read(plan.headerOffset(i), plan.headerSize(i)));
          if (!item) break;
          members.push(item);
        }
        if (members.length === count) indexed = { members, roles };
      }
    }
    if (indexed && typeof indexed !== 'number') {
      const { members, roles } = indexed;
      if (roles[0] < 0) return { ok: false, code: roles[0] === -2 ? 'too-large' : 'bad-path' };
      for (const [i, item] of members.entries()) {
        const role = roles[i];
        if (role !== 9) entries.push({ ...item, role: role === 8 ? 'manifest' : paths[role][0] });
      }
      return { ok: true, value: entries };
    }
    return bad;
  } catch {
    return bad;
  }
}

export interface ThemeZipSource { path: string; bytes: number; crc: number }
/** Header generation stays independent of asset storage so export can copy bodies by range. */
export function buildThemeZip(items: readonly ThemeZipSource[], writer: ThemeWriter): Result<{ local: Uint8Array[]; tail: Uint8Array }> {
  if (!fitsPackage(items.length, false)) return { ok: false, code: 'too-large' };
  const headers = writer(items, THEME_PACKAGE.inputBytes, roleInputs);
  if (typeof headers === 'number') return { ok: false, code: headers === -2 ? 'too-large' : 'bad-path' };
  return headers ? { ok: true, value: headers } : { ok: false, code: 'too-large' };
}

export interface ThemePackageFileRow { path: string; bytes: number; sha256: string }
export type ThemePackageTheme = Omit<ThemeFile, 'format' | 'formatVersion' | 'id' | 'revision' | 'updatedAt'>;
type RawTheme = Record<'values' | 'light' | 'dark' | 'backgrounds' | 'fonts', Record<string, unknown>> & { name: string; icons?: unknown; scene?: unknown };
export interface ThemePackageManifest { theme: RawTheme; files: ThemePackageFileRow[] }
const record = (raw: unknown): raw is Record<string, unknown> => raw !== null && typeof raw === 'object' && !Array.isArray(raw);
// The outer package and inner theme share a Pruv version table. Report outer errors first.
const packageCapacity = '10101000';
const versionErrors = ['bad-manifest', 'format-newer', 'format-old'] as const;
function fitsPackage(count: number, manifest: boolean): boolean {
  return packageCapacity[Number(manifest) * 4 + Number(count === maxThemePackageEntries) * 2 + Number(count > maxThemePackageEntries)] === '1';
}
function versionError(value: unknown, current: number, format = true): ThemePackageFailure | undefined {
  const code = versionErrors[themeFileVersion(value, current, format)];
  return code && { ok: false, code };
}

export type PackageRows = (paths: string[], sizes: number[], hashes: string[], archive: string[], rules: typeof roleInputs) => number[];
export interface IndexedThemeManifest extends ThemePackageManifest {
  assets: Map<string, { row: ThemePackageFileRow; entry?: ThemeZipEntry }>;
  unlisted: number;
}

export function readThemePackageManifest(raw: unknown, entries: ThemeZipEntry[], plan: PackageRows): Result<IndexedThemeManifest> {
  const bad: ThemePackageFailure = { ok: false, code: 'bad-manifest' };
  if (!record(raw)) return bad;
  const outer = versionError(raw.formatVersion, THEME_PACKAGE.version, raw.format === THEME_PACKAGE.format);
  if (outer) return outer;
  const theme = raw.theme;
  if (!record(theme)) return bad;
  const inner = versionError(theme.themeFormatVersion, THEME_FORMAT_VERSION);
  if (inner) return inner;
  if (typeof theme.name !== 'string' || !Array.isArray(raw.files) || !fitsPackage(raw.files.length, true)) return bad;
  for (const field of packageFields) if (!record(theme[field])) return bad;
  const { name, values, light, dark, backgrounds, fonts, icons, scene } = theme as RawTheme;
  const files: ThemePackageFileRow[] = [];
  const columns = raw.files.length ? { paths: [] as string[], sizes: [] as number[], hashes: [] as string[] } : undefined;
  for (const row of raw.files) {
    if (!record(row) || typeof row.path !== 'string' || typeof row.bytes !== 'number' || typeof row.sha256 !== 'string') return bad;
    files.push({ path: row.path, bytes: row.bytes, sha256: row.sha256 });
    if (columns) {
      columns.paths.push(row.path);
      columns.sizes.push(row.bytes);
      columns.hashes.push(row.sha256);
    }
  }
  const archive = entries.filter(entry => entry.role !== 'signature' && entry.role !== 'manifest');
  let order: number[] = [];
  if (columns) {
    order = plan(columns.paths, columns.sizes, columns.hashes, archive.map(f => f.path), roleInputs);
    if (order.length !== files.length) return bad;
  }
  const value = { theme: { name, values, light, dark, backgrounds, fonts, icons, scene }, files };
  const assets: IndexedThemeManifest['assets'] = new Map();
  let unlisted = archive.length;
  for (const [i, row] of files.entries()) {
    if (order[i] === -2) continue;
    const entry = archive[order[i]];
    if (entry) unlisted--;
    assets.set(row.path, { row, entry });
  }
  const indexed: IndexedThemeManifest = { ...value, assets, unlisted };
  return { ok: true, value: indexed };
}

export interface ThemePackageReferences {
  images: Map<string, { file: string; range?: readonly [number, number] }>;
  /** Validated video.file, stable because the filename is a content hash. */
  videos: Set<string>;
  fonts: Map<string, { id: string; font: ThemeFontFile }>;
  iconNotices: Map<string, string>;
}
export function createThemePackageReferences(): ThemePackageReferences {
  return { images: new Map(), videos: new Set(), fonts: new Map(), iconNotices: new Map() };
}

// Pruv tables for image names, conversion success, video retention and color ranges.
const backgroundRef = '1111111100004322';

const referenceAction = '32320211';
const packageFields = ["values","light","dark","backgrounds","fonts"] as const;
const licensePaths = ["theme/fonts/",".license.txt","theme/icons-notices/"] as const;
const [fontPrefix, fontSuffix, iconPrefix] = licensePaths;

export function rewriteThemePackageReferences(theme: ThemePackageTheme, refs: ThemePackageReferences): ThemePackageTheme {
  const fonts: ThemePackageTheme['fonts'] = {};
  const rewrite = (map: ThemeFile['values']): ThemeFile['values'] => {
    const out: ThemeFile['values'] = {};
    values: for (const [key, value] of Object.entries(map)) {
      if (!Array.isArray(value)) { out[key] = value; continue; }
      const next: typeof value = [];
      const resolved: Array<{ id: string; font: ThemeFontFile }> = [];
      for (const entry of value) {
        const local = 'local' in entry;
        const mapped = local ? undefined : refs.fonts.get(entry.file);
        const step = referenceAction[4 + Number(local) * 2 + Number(!!mapped)];
        if (step === '0') continue values;
        if (step === '1') next.push(entry);
        else {
          resolved.push(mapped!);
          next.push({ file: mapped!.id });
        }
      }
      // Register a bundle only after validating later references too.
      for (const item of resolved) fonts[item.id] = item.font;
      out[key] = next;
    }
    return out;
  };
  const backgrounds: ThemeFile['backgrounds'] = {};
  for (const area of THEME_BG_AREAS) {
    const bg = theme.backgrounds[area];
    if (!bg) continue;
    const image = bg.image ? refs.images.get(bg.image) : undefined;
    const moving = !!bg.video && refs.videos.has(bg.video.file);
    const action = backgroundRef[Number(!!bg.image) * 8 + Number(!!image) * 4 + Number(moving) * 2 + Number(!!image?.range)];
    if (action === '1') { backgrounds[area] = bg; continue; }
    if (action === '0') continue;
    const { video, ...still } = bg;
    backgrounds[area] = action === '2'
      ? { ...still, image: image!.file, video }
      : { ...still, image: image!.file, ...(action === '3' ? { range: image!.range } : {}) };
  }
  return { ...theme, values: rewrite(theme.values), light: rewrite(theme.light), dark: rewrite(theme.dark), backgrounds, fonts };
}

export function rewriteThemePackageIconSource(source: ThemeIconSource, refs: ThemePackageReferences): ThemeIconSource {
  const { notice, ...base } = source;
  const file = notice && refs.iconNotices.get(notice);
  return referenceAction[Number(!!file)] === '2' ? { ...base, notice: file } : base;
}

export function rebuildThemePackageLicenses(theme: ThemePackageTheme): ThemePackageLicense[] {
  const fonts: ThemePackageLicense[] = Object.entries(theme.fonts).map(([id, font]) => ({
    kind: 'font', name: font.family, license: font.license, source: font.source,
    notice: font.notice ? fontPrefix + id + fontSuffix : null,
  }));
  const icons: ThemePackageLicense[] = (theme.icons?.sources ?? []).map(source => ({
    kind: 'icons', name: theme.icons?.file ?? '', count: theme.icons?.count, license: source.license, source: source.source ?? '',
    notice: source.notice ? iconPrefix + source.notice : null,
  }));
  return [...fonts, ...icons];
}
