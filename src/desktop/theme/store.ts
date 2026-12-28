/**
 * Store themes and target backgrounds under themes/ in the data directory. Serialize writes through one queue.
 * Write new images, history and theme.json in order, then delete unused images. Editing the default appearance creates and activates a theme in the same write.
 * Imported icons follow the same order with new packs and notices, history, theme.json (icons), then unused pack and notice cleanup.
 * For window videos, first move the temporary file prepared by video.ts into videos/ and write its first frame to images/.
 */
import { assetDigest, iconPathReader, requireAssets } from '../assets-native';
import { cp, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { ICON_NAMES } from '../../shared/icon-names';
import {
  THEME_BG_AREAS, THEME_BG_DEFAULT, THEME_FILE_FORMAT,THEME_FONT_LICENSES, THEME_FORMAT_VERSION, THEME_ICON_PACK_FORMAT, THEME_LIMITS, THEME_SCENE_LAYERS, type ThemeSceneLayer, type ThemeSceneRequest, type ThemeBackground, type ThemeBgArea, type ThemeBgPatch, type ThemeFile, type ThemeFontFile,
  type ThemeIcon, type ThemeIconPack, type ThemeIconSource, type ThemeIconsRequest, type ThemeLimitKind, type ThemeListEntry,
  type ThemePackageFailure, type ThemePackageImportResult, type ThemeRejectCode, type ThemeRequest, type ThemeResult, type ThemeSnapshot, type ThemeState, type ThemeStoreStatus, type ThemeValueMap, type ThemeViewer,
} from '../../shared/theme-catalog';
import { type PathReader, checkIconSource, ICON_PACK_VERSION, isIconLicense, isIconName, readIconPack } from '../../logic/icon-pack';
import type { ThemePackageTheme } from '../../logic/theme-package';
import { decodeSceneBundle, sceneExtension } from '../../logic/theme-scene';
import { checkBackgroundFields, checkThemePatch, cleanThemeName, isFontId, isThemeId, parseThemeFile, parseThemeState, themeImportName, themeToken } from '../../logic/theme-values';
import { dirBytes, fileBytes, historyList, historyRevisions, listNames, pathBytes, readBytesIfExists, readJson, removeQuiet, removeUnused, reportUnreadable, writeBytes, writeJson } from './files';
import type { FontImportResult } from './font-import';
import type { IconImportResult, ImportedIcon } from './icon-import';
import type { ProcessedImage } from './image';
import { checkDirectories, copyPackageFile, openPackageFile, recheckDirectories, removePackageDirectory, type CheckedDirectories } from './package-paths';
import { createTargetStore } from './targets';
import type { PreparedThemeVideo } from './video';

// Pruv-generated table. native/build.mjs checks every combination.
const storeSupply = '00121212';
const storeReshape = '0000000003221111';
const storeMembership = '11110111';
const storeChange = '0010';
// For native/build.mjs comparison: const storeLimit = '03221111';
const storeHistory = '0444044426661555';
const storeOwner = '22431111224311110000000022431111';
const storeName = '22031111';
const storeScheme = '32114444';
const storeFont = '0000002121212121';
const storeFontDrop = '0010';
const storeBackground = '0002030200001111';
const storeVideo = '0012222212000000';
const storeIcons = '00010200';
const storeScene = '00000043222222220000111100000000';
const storeSwitch = '0021';
const storeUndo = '0012';
// For native/build.mjs comparison: const storePlanned = '00000001';
// For native/build.mjs comparison: const storeNotice = '1110111000001111';
const storeCopy = '01220000';
const storeRemoved = '11003232';
const storeViewer = '00000111';
const storeInstall = '22101110';
const storeAdd = '00000000000011112333233323332333';
const storeMovie = '0000221143114311';
const storeReset = '00131212';
const storeRequest = '00000000000000000111111100000000';

export const isFontSource = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > THEME_LIMITS.fontSourceMax) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && url.hostname !== '' && !/\s/.test(value); } catch { return false; }
};

export interface ThemeStoreDeps {
  root: string;
  now: () => Date;
  newId: () => string;
  process: (bytes: Uint8Array, longSide: number, options?: { blur?: number }) => Promise<ProcessedImage>;
  /** Remeasure the saved image when resetting target blur to 0. Without this hook, clear the range so validation assumes 0–255. */
  measure?: (stored: Uint8Array) => Promise<readonly [number, number] | undefined>;
  autoName: (index: number) => string;
  onChange?: (snapshot: ThemeSnapshot) => void;
  /** Set effectsDisabled in snapshots to suppress scenes in the UI when true. */
  effectsDisabled?: boolean;
  /** Validate uploaded SVG or JSON and rewrite icons via importIcons in ./icon-import. */
  importIcons: (data: Uint8Array, opts: { name?: string; reader: PathReader }) => Promise<IconImportResult>;
  /** Validate font files with importFont in ./font-import and a load check supplied by the main process. */
  importFont: (bytes: Uint8Array) => Promise<FontImportResult>;
}
/**
 * Prepare writes inside the serial queue, including remote downloads and resolving temporary asset IDs to bytes. Returning a ThemeResult ends processing.
 * Call done with the result in the same queue only on success to consume single-use assets for applied keys.
 * Pass prepared background video here because UI requests exclude file paths. The store calls discard regardless of outcome.
 * If expectActive differs from the active theme, return theme-changed in case the selection changed while picking a file.
 */
export type ThemeRequestPrepare = (req: ThemeRequest) => Promise<{ request: ThemeRequest; done?: (result: ThemeResult) => void; video?: PreparedThemeVideo; expectActive?: string | null } | ThemeResult>;
type Attached = { video?: PreparedThemeVideo; expectActive?: string | null };
export interface StagedThemeImport { theme: ThemePackageTheme; directory: string; checkedDirectories?: CheckedDirectories }
export type ThemeExportSnapshot = { ok: true; theme: ThemeFile; paths: string[] } | ThemePackageFailure;
type Edit = { next: ThemeFile; extra: Partial<ThemeResult> } | ThemeResult;
/** lossy marks a theme that can be shown but must not be rewritten or used to clean up files. */
type Loaded<T> = { status: ThemeStoreStatus; value: T; warnings: string[]; lossy?: boolean };

const emptyState = (): ThemeState => ({ formatVersion: THEME_FORMAT_VERSION, active: null, order: [] });
/** Use viewer.active if null or listed, otherwise the host's active theme. Scope the web viewer to this call. */
const shownOf = (state: ThemeState, viewer?: ThemeViewer | null): string | null =>
  storeViewer[Number(!!viewer) * 4 + Number(viewer?.active === null) * 2 +
    Number(typeof viewer?.active === 'string' && state.order.includes(viewer.active))] === '1' ? viewer!.active : state.active;
/** state.json after adding a theme. Viewer mode (view supplied) preserves the host's active theme. */
const withNewTheme = (state: ThemeState, id: string, view?: { active: string | null }): ThemeState =>
  ({ ...state, active: storeInstall[Number(!!view) * 4] === '2' ? id : state.active, order: [...state.order, id] });
const imagesOf = (theme: ThemeFile | null): Set<string> => new Set(Object.values(theme?.backgrounds ?? {}).map(bg => bg?.image).filter((name): name is string => Boolean(name)));
/** Theme-relative asset paths for one revision, including images, videos, fonts, icon packs, their notices and scene files. */
function assetPaths(theme: ThemeFile | null): Set<string> {
  const out = new Set<string>();
  if (!theme) return out;
  for (const name of imagesOf(theme)) out.add(`images/${name}`);
  if (theme.backgrounds.window?.video) out.add(theme.backgrounds.window.video.file);
  // A null notice means this revision references no notice file, even if another revision does. Legacy rows without the field still reference the file.
  for (const [fontId, font] of Object.entries(theme.fonts ?? {})) { out.add(`fonts/${font.file}`); if (font.notice !== null) out.add(`fonts/${fontId}.license.txt`); }
  if (theme.icons) {
    out.add(`icons/${theme.icons.file}`);
    for (const source of theme.icons.sources) if (source.notice) out.add(`icons-notices/${source.notice}`);
  }
  for (const item of theme.scene?.files ?? []) out.add(`scene/${item.file}`);
  return out;
}
/** Imported icon names and sources for rebuilding the pack. */
type IconEntries = Map<string, { icon: ImportedIcon; source: ThemeIconSource }>;
const sha16 = (bytes: Uint8Array): string => assetDigest(bytes).slice(0, 16);
const isEdit = (value: Edit): value is { next: ThemeFile; extra: Partial<ThemeResult> } => 'next' in value;
const lower = (text: string): string => text.toLocaleLowerCase();
/** Disk size of theme.json or history JSON using writeJson serialization. */
const jsonBytes = (data: unknown): number => Buffer.byteLength(`${JSON.stringify(data, null, 2)}\n`);
/** Font IDs referenced by value maps. */
function fontRefs(...maps: ThemeValueMap[]): Set<string> {
  const ids = new Set<string>();
  for (const map of maps) for (const value of Object.values(map)) if (Array.isArray(value)) for (const entry of value) if ('file' in entry) ids.add(entry.file);
  return ids;
}
const pruneFonts = (fonts: Record<string, ThemeFontFile>, ...maps: ThemeValueMap[]): Record<string, ThemeFontFile> => {
  const used = fontRefs(...maps);
  return Object.fromEntries(Object.entries(fonts).filter(([id]) => used.has(id)));
};

export function createThemeStore(deps: ThemeStoreDeps) {
  /** Process identifier for ThemeSnapshot.deviceId. */
  const deviceId = `dev-${deps.newId()}`;
  const { root } = deps;
  const statePath = join(root, 'state.json');
  const dirOf = (id: string): string => join(root, id);
  const targets = createTargetStore({
    dir: join(root, 'targets'), themesRoot: root, now: deps.now,
    process: (bytes, options) => deps.process(bytes, THEME_LIMITS.imageLongSideTarget, options),
    measure: deps.measure ?? (async () => undefined),
  });
  let queue: Promise<unknown> = Promise.resolve();
  // One queued request deadline (epoch ms) at a time. Abort expired writes just before commit or new theme activation.
  let deadlineAt: number | undefined;
  const late = (): boolean => deadlineAt !== undefined && deps.now().getTime() > deadlineAt;
  // Track font and notice files created by the current serial withTheme call. Remove them on failure even if unreadable history blocks gc.
  let madeFiles: string[] = [];
  // Cache each theme's list row (name, revision and size) until its write completes to avoid rescanning every theme after each save.
  const entries = new Map<string, ThemeListEntry>();
  let swept = false;
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job, job);
    queue = run.catch(() => undefined);
    return run;
  };

  async function loadState(): Promise<Loaded<ThemeState>> {
    const read = await readJson(statePath);
    if (read.status === 'missing') return { status: 'ok', value: emptyState(), warnings: [] };
    if (read.status === 'failed') { reportUnreadable(statePath); return { status: 'load-failed', value: emptyState(), warnings: [] }; }
    const parsed = parseThemeState(read.raw);
    if (parsed.status !== 'ok') { reportUnreadable(statePath); return { status: parsed.status, value: emptyState(), warnings: [] }; }
    // Keep the readable list for display. The status blocks every write.
    if (parsed.lossy) { reportUnreadable(statePath); return { status: 'load-failed', value: parsed.value, warnings: parsed.warnings }; }
    return { status: 'ok', value: parsed.value, warnings: parsed.warnings };
  }
  async function loadTheme(id: string): Promise<Loaded<ThemeFile | null>> {
    const path = join(dirOf(id), 'theme.json');
    const read = await readJson(path);
    if (read.status !== 'ok') {
      if (read.status === 'failed') reportUnreadable(path);
      return { status: 'load-failed', value: null, warnings: [] };
    }
    const parsed = parseThemeFile(read.raw, id, requireAssets().colors, requireAssets().sceneProblem);
    if (parsed.status !== 'ok') { reportUnreadable(path); return { status: parsed.status, value: null, warnings: [] }; }
    if (parsed.lossy) reportUnreadable(path);
    return { status: 'ok', value: parsed.value, warnings: parsed.warnings, lossy: !!parsed.lossy };
  }
  const historyDir = (id: string): string => join(dirOf(id), 'history');
  /**
   * Cache asset references and JSON size for each archived revision. Numbered files are immutable because rewrites store the same previous revision.
   * This avoids rereading and parsing history for single-color edits.
   */
  type HistoryInfo = { paths: Set<string>; bytes: number };
  const historyInfos = new Map<string, HistoryInfo>();
  const historyKey = (id: string, revision: number): string => `${id}/${revision}`;
  /** With fresh, reread deletion candidates to catch corruption since caching. Evict unreadable entries. */
  async function historyInfo(id: string, revision: number, fresh = false): Promise<HistoryInfo | null> {
    const known = fresh ? undefined : historyInfos.get(historyKey(id, revision));
    if (known) return known;
    const file = join(historyDir(id), `${revision}.json`);
    const read = await readJson(file);
    const parsed = read.status === 'ok' ? parseThemeFile(read.raw, id, requireAssets().colors, requireAssets().sceneProblem) : null;
    // Lost values do not change which files a revision references. Lost file references make the revision unreadable here.
    if (parsed?.status !== 'ok' || parsed.lossy === 'files') {
      if (read.status !== 'missing') reportUnreadable(file);
      historyInfos.delete(historyKey(id, revision));
      return null;
    }
    const info = { paths: assetPaths(parsed.value), bytes: await fileBytes(file) };
    historyInfos.set(historyKey(id, revision), info);
    return info;
  }
  const SUBS = ['images', 'videos', 'fonts', 'icons', 'icons-notices', 'scene'] as const;
  /**
   * Keep only assets referenced by current or historical revisions. Compare relative paths for images, fonts, notices and icon packs together.
   * Skip all deletion if the history list or any revision is unreadable, since recovery may need unknown references.
   * The same applies when the current theme was only partly read.
   */
  async function gc(id: string): Promise<void> {
    entries.delete(id);
    const revisions = await historyList(historyDir(id));
    const current = await loadTheme(id);
    if (revisions === null || !current.value || current.lossy) return;
    const keep = assetPaths(current.value);
    for (const revision of revisions) {
      const info = await historyInfo(id, revision);
      if (!info) return;
      for (const path of info.paths) keep.add(path);
    }
    for (const sub of SUBS) await removeUnused(join(dirOf(id), sub), new Set([...keep].filter(path => path.startsWith(`${sub}/`)).map(path => path.slice(sub.length + 1))));
    // Evict deleted file sizes to avoid counting stale sizes when reusing names.
    const prefix = `${dirOf(id)}${sep}`;
    for (const key of sizeMemo.keys()) if (key.startsWith(prefix) && !keep.has(key.slice(prefix.length).split(sep).join('/'))) sizeMemo.delete(key);
  }
  async function allThemes(state: ThemeState): Promise<Array<{ id: string; theme: ThemeFile; lossy?: boolean }>> {
    const out: Array<{ id: string; theme: ThemeFile; lossy?: boolean }> = [];
    for (const id of state.order) { const loaded = await loadTheme(id); if (loaded.value) out.push({ id, theme: loaded.value, lossy: loaded.lossy }); }
    return out;
  }

  // Cache sizes of immutable content-hash assets. Invalidate paths on writes (fonts, notices, images and icons) and gc deletion.
  // forgetTheme evicts the entire directory on deletion. Color-only edits can reuse font and notice sizes.
  const sizeMemo = new Map<string, number>();
  const forgetTheme = (id: string): void => {
    entries.delete(id);
    for (const key of historyInfos.keys()) if (key.startsWith(`${id}/`)) historyInfos.delete(key);
    for (const key of sizeMemo.keys()) if (key.startsWith(`${dirOf(id)}${sep}`)) sizeMemo.delete(key);
  };
  /** THEME_LIMITS.themeFontsBytes counts only font files. License notices count toward theme and global limits. */
  type Usage = { fonts: number; total: number; retry: string[] };
  const bytesOf = async (id: string, paths: Iterable<string>, prior?: Usage): Promise<Usage> => {
    const api = requireAssets();
    const list = [...paths];
    const files = list.map(path => join(dirOf(id), path));
    const sizes = files.map(file => sizeMemo.get(file) ?? -1);
    const reads: number[] = [];
    await Promise.all(api.measureMissing(sizes).map(async i => {
      try { sizes[i] = (await stat(files[i])).size; }
      catch (error) { sizes[i] = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : -1; }
      reads.push(i);
    }));
    const { fonts, total, retry, memo } = api.usageSum(list, sizes, reads, prior?.fonts ?? 0, prior?.total ?? 0);
    for (const i of memo) sizeMemo.set(files[i], sizes[i]);
    return { fonts, total, retry: retry.map(i => list[i]) };
  };
  // Cache non-theme sizes (state.json, targets and .trash). Invalidate on target background writes, theme deletion and trash cleanup.
  let strays: number | null = null;
  /**
   * Count other themes and remaining items toward the global limit. Reuse list row sizes and scan only uncached themes.
   * Color-only edits also call this, so avoid recursive scans of every directory.
   */
  const othersBytes = async (id: string): Promise<number> => {
    const names = await listNames(root);
    strays ??= (await Promise.all(names.filter(name => !isThemeId(name)).map(name => pathBytes(join(root, name))))).reduce((sum, size) => sum + size, 0);
    let sum = strays;
    for (const name of names) {
      if (name === id || !isThemeId(name)) continue;
      const known = entries.get(name);
      sum += known ? known.bytes : await dirBytes(join(root, name));
    }
    return sum;
  };
  const limits = [THEME_LIMITS.themeFontsBytes, THEME_LIMITS.themeImagesBytes, THEME_LIMITS.themesTotalBytes] as const;
  const limitKinds = [null, 'fonts', 'theme', 'themes'] as const;
  const limitOf = (fonts: number, total: number, others: number): ThemeLimitKind | null =>
    limitKinds[requireAssets().usageLimit(fonts, total, others, ...limits)];

  /**
   * Save the previous revision, write theme.json, then prune history and unused assets. Count retained assets and JSON for new, previous and archived revisions plus new state.json.
   * Drop oldest revisions first to fit the 64 MiB font, 100 MiB theme and global limits. Write nothing if the result alone exceeds them.
   * Count the previous revision as dropped if it cannot fit. Abort before writing if unreadable history prevents safe pruning.
   * Skip directory scans for edits such as color changes with unchanged assets and no deletions.
   */
  async function commit(prev: ThemeFile | null, next: ThemeFile, extraBytes = 0): Promise<{ ok: true; dropped: number } | { ok: false; code: 'too-large'; limit: ThemeLimitKind } | { ok: false; code: 'load-failed' | 'timed-out' }> {
    entries.delete(next.id);
    const nextPaths = assetPaths(next);
    const prevPaths = assetPaths(prev);
    const grew = [...nextPaths].some(path => !prevPaths.has(path));
    type Kept = { revision: number; paths: Set<string>; bytes: number; isPrev: boolean };
    const hist: Kept[] = [];
    let overflow: number[] = [];
    const droppedPaths = new Set<string>();
    if (prev) {
      const listed = await historyList(historyDir(next.id));
      if (listed === null) return { ok: false, code: 'load-failed' };
      // Exclude files from failed attempts at this revision number because they will be replaced.
      const revisions = listed.filter(revision => revision !== prev.revision);
      const keptRevisions = revisions.slice(0, Math.max(0, THEME_LIMITS.historyKeep - 1));
      overflow = revisions.slice(keptRevisions.length);
      // Reread revisions exceeding the count limit before writing. Abort if any read fails because remaining references would be unknown.
      for (const revision of overflow) {
        const info = await historyInfo(next.id, revision, true);
        if (!info) return { ok: false, code: 'load-failed' };
        for (const path of info.paths) droppedPaths.add(path);
      }
      hist.push({ revision: prev.revision, paths: prevPaths, bytes: jsonBytes(prev), isPrev: true });
      for (const revision of keptRevisions) {
        const info = await historyInfo(next.id, revision);
        if (!info) return { ok: false, code: 'load-failed' };
        hist.push({ revision, paths: info.paths, bytes: info.bytes, isPrev: false });
      }
    }
    const others = await othersBytes(next.id);
    const current = await bytesOf(next.id, nextPaths);
    const api = requireAssets();
    const documents = [jsonBytes(next), ...hist.map(item => item.bytes)];
    const charges = [current];
    const fit = (confirm: boolean, initial = false) => api.usagePlan(
      charges.map(use => use.fonts), charges.map(use => use.total), documents,
      charges.map(use => use.retry.length), extraBytes, others, ...limits, confirm, initial);
    const solo = fit(false, true);
    if (solo.code) return { ok: false, code: 'too-large', limit: limitKinds[solo.code]! };

    const paths: string[] = [];
    const owners: number[] = [];
    for (const [index, group] of [nextPaths, ...hist.map(item => item.paths)].entries()) {
      for (const path of group) { paths.push(path); owners.push(index); }
    }
    const groups = hist.map((): string[] => []);
    for (const i of api.measurePaths(paths, nextPaths.size)) groups[owners[i] - 1].push(paths[i]);
    charges.push(...await Promise.all(groups.map(group => bytesOf(next.id, group))));
    const retry = async (indices: number[]) => {
      await Promise.all(indices.map(async i => { charges[i] = await bytesOf(next.id, charges[i].retry, charges[i]); }));
    };
    if (solo.retry.length) await retry(solo.retry);
    let result = fit(false);
    while (result.code === 4) {
      charges.length = result.keep + 1;
      await retry(result.retry);
      result = fit(result.confirm);
    }
    if (result.code) return { ok: false, code: 'too-large', limit: limitKinds[result.code]! };
    const measuredTotal = result.total;
    const dropped = hist.splice(result.keep).reverse();
    const retained = hist.length;
    const droppedRevisions = [...overflow, ...dropped.filter(item => !item.isPrev).map(item => item.revision)];
    for (const item of dropped) for (const path of item.paths) droppedPaths.add(path);
    // Reread size-based eviction candidates before deletion. Stop if cached revisions have since become corrupt.
    for (const item of dropped) {
      if (item.isPrev) continue;
      const info = await historyInfo(next.id, item.revision, true);
      if (!info) return { ok: false, code: 'load-failed' };
      for (const path of info.paths) droppedPaths.add(path);
    }
    let orphaned = false;
    if (!grew && droppedPaths.size) {
      const keep = new Set(nextPaths);
      for (const item of hist) for (const path of item.paths) keep.add(path);
      for (const path of droppedPaths) if (!keep.has(path)) { orphaned = true; break; }
    }
    const plan = Number(storeHistory[Number(!!prev) * 8 + Number(retained > 0) * 4 + Number(grew) * 2 + Number(orphaned)]);
    // Check expiry after syncing temporary files and before renaming history or theme.json. Reclaim temporary files and history on timeout. Caller cleanup handles new fonts.
    const inTime = (): boolean => !late();
    if (late()) return { ok: false, code: 'timed-out' };
    const themePath = join(dirOf(next.id), 'theme.json');
    if (prev && (plan & 1)) {
      const historyPath = join(historyDir(next.id), `${prev.revision}.json`);
      const existed = await stat(historyPath).then(() => true, () => false);
      if (!await writeJson(historyPath, prev, inTime)) return { ok: false, code: 'timed-out' };
      historyInfos.set(historyKey(next.id, prev.revision), { paths: prevPaths, bytes: jsonBytes(prev) });
      const unrecord = async (): Promise<void> => { if (!existed) { await removeQuiet(historyPath); historyInfos.delete(historyKey(next.id, prev.revision)); } };
      let wrote: boolean;
      try { wrote = await writeJson(themePath, next, inTime); } catch (error) { await unrecord(); throw error; }
      if (!wrote) { await unrecord(); return { ok: false, code: 'timed-out' }; }
    } else {
      if (!await writeJson(themePath, next, inTime)) return { ok: false, code: 'timed-out' };
      if (prev && (plan & 2)) { await removeQuiet(join(historyDir(next.id), `${prev.revision}.json`)); historyInfos.delete(historyKey(next.id, prev.revision)); }
    }
    // Once theme.json commits, the new revision references these files. Leave cleanup to reference-aware gc even on later failures.
    madeFiles = [];
    for (const revision of droppedRevisions) { await removeQuiet(join(historyDir(next.id), `${revision}.json`)); historyInfos.delete(historyKey(next.id, revision)); }
    // Scan for cleanup only if files were created or lost their last reference.
    if (plan & 4) await gc(next.id);
    // Reuse the measured retained asset total for the list row so the success snapshot avoids rescanning the theme directory.
    entries.set(next.id, { id: next.id, name: next.name, revision: next.revision, bytes: measuredTotal });
    return { ok: true, dropped: droppedRevisions.length + Number(!!(plan & 2)) };
  }

  const blank = (id: string, name: string, revision: number): ThemeFile =>
    ({ format: THEME_FILE_FORMAT, formatVersion: THEME_FORMAT_VERSION, id, name, revision, updatedAt: deps.now().toISOString(), values: {}, light: {}, dark: {}, backgrounds: {}, fonts: {} });
  const freshId = (state: ThemeState): string => { let id = deps.newId(); while (state.order.includes(id)) id = deps.newId(); return id; };
  const freeName = (names: string[]): string => {
    const taken = new Set(names.map(lower));
    for (let index = 1; ; index += 1) { const name = deps.autoName(index); if (!taken.has(lower(name))) return name; }
  };

  // Editing operations take a base theme and return a new revision.
  const touch = (base: ThemeFile, patch: Partial<ThemeFile>): ThemeFile => ({ ...base, ...patch, revision: base.revision + 1, updatedAt: deps.now().toISOString() });

  /**
   * Validate {file: temporary asset ID, license, source?} against fontAssets, store bytes at fonts/<hash>.<extension> and substitute {file: hash}.
   * Skip only keys rejected with bad-license, bad-font or too-large. Avoid rereading or rewriting known hashes.
   */
  /** writeFile and notice represent new files only. Count their bytes plus existing files referenced by the resulting revision. */
  type FontPlan = { name: string; bytes: Uint8Array; writeFile: boolean; notice: Uint8Array | null; noticeRaw: Uint8Array | null; meta: { license: string; source: string }; isNew: boolean };
  type KeyFonts = { hashes: string[]; plans: Map<string, FontPlan>; fonts: Record<string, ThemeFontFile> };
  type FontIngest = { values: Record<string, unknown>; fonts: Record<string, ThemeFontFile>; rejected: NonNullable<ThemeResult['rejected']>; perKey: Map<string, KeyFonts> };
  type FontRefusal = { code: ThemeRejectCode; limit?: ThemeLimitKind };
  const matchesPlan = (plan: FontPlan, license: string, source: string, notice: Uint8Array | null): boolean => {
    const action = requireAssets().noticeCompare(plan.meta.license, plan.meta.source, license, source, !!plan.noticeRaw, !!notice);
    return action === 2 ? requireAssets().noticeBytes(plan.noticeRaw!, notice!) : action === 1;
  };
  /**
   * Validate {file: temporary asset ID, license, source?} against fontAssets and substitute {file: hash} without writing files.
   * Validate keys independently to isolate rejections. placeFonts checks cross-key hash conflicts and size using only applicable keys.
   * Skip only keys rejected with bad-license, bad-font or too-large. Open the validation window once per distinct byte sequence.
   */
  async function ingestFonts(base: ThemeFile, req: Extract<ThemeRequest, { op: 'set' }>): Promise<FontIngest | ThemeResult> {
    const fonts = { ...base.fonts };
    const values: Record<string, unknown> = { ...req.values };
    const out: FontIngest = { values, fonts, rejected: [], perKey: new Map() };
    const assets = req.fontAssets;
    if (assets === undefined) return out;
    if (!assets || typeof assets !== 'object' || Array.isArray(assets)) return { ok: false, code: 'bad-request' };
    const fontsDir = join(dirOf(base.id), 'fonts');
    const hashes = new Map<object, string>();
    const imported = new Map<string, FontImportResult>();
    const ingest = async (stage: string, entry: Record<string, unknown>, staged: KeyFonts): Promise<{ hash: string } | FontRefusal> => {
      const asset = Object.hasOwn(assets, stage) ? assets[stage] : undefined;
      if (!asset || !(asset.bytes instanceof Uint8Array)) return { code: 'bad-format' };
      const license = entry.license;
      if (typeof license !== 'string' || !(THEME_FONT_LICENSES as readonly string[]).includes(license)) return { code: 'bad-license' };
      const source = entry.source;
      if (source !== undefined && !isFontSource(source)) return { code: 'bad-license' };
      const src = typeof source === 'string' ? source : '';
      let notice: Uint8Array | null = null;
      let noticeHash: string | null = null;
      if (asset.notice !== undefined) {
        const checked = checkNotice(asset.notice);
        if ('ok' in checked) return { code: checked.code === 'too-large' ? 'too-large' : 'bad-license' };
        // Treat whitespace-only notices as absent.
        if (!checked.text.trim()) return { code: 'bad-license' };
        notice = checked.bytes;
        noticeHash = checked.hash;
      }
      const bytes = asset.bytes;
      const accepted = storeFont[Number(license === 'user') * 8 + Number(!!source) * 4 + Number(!!notice) * 2 +
        Number(bytes.byteLength > THEME_LIMITS.fontFileBytes)];
      if (accepted === '0') return { code: 'bad-license' };
      if (accepted === '1') return { code: 'too-large', limit: 'font-file' };
      // Hash a shared staged asset only once across keys.
      let hash = hashes.get(asset);
      if (!hash) { hash = sha16(bytes); hashes.set(asset, hash); }
      const planned = staged.plans.get(hash);
      if (planned) return matchesPlan(planned, license, src, notice) ? { hash } : { code: 'bad-license' };
      const existing = base.fonts[hash];
      let name = existing?.file ?? '';
      let info: ThemeFontFile | undefined = existing;
      if (!existing) {
        let made = imported.get(hash);
        if (!made) { made = await deps.importFont(bytes); imported.set(hash, made); }
        if (!made.ok) return { code: made.code };
        name = `${hash}.${made.kind}`;
        info = { file: name, family: (made.info.family || hash).slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''), weight: made.info.weight, style: made.info.italic ? 'italic' : 'normal', license, source: src, notice: noticeHash };
      }
      const onDisk = await stat(join(fontsDir, name)).then(item => item.size === bytes.byteLength, () => false);
      // Preserve existing notices. Abort on read errors propagated by readBytesIfExists.
      // An explicit notice field records this revision's registration. Check disk only for supplied notices since files may belong to other revisions. Legacy rows rely on disk.
      const kept = notice !== null || (existing && existing.notice === undefined) ? await readBytesIfExists(join(fontsDir, `${hash}.license.txt`)) : null;
      // Reject reuploads with changed license, source, notice presence or contents to prevent stale metadata or silent notice changes.
      // Adding or dropping a user font notice changes the registration. Only the initial user registration may omit it.
      // Other fonts require notices. Restore a missing file only with the same notice.
      if (existing) {
        const registered = existing.notice !== undefined;
        const api = requireAssets();
        const noticeOK = api.storeNotice(registered, existing.notice === noticeHash, existing.license === 'user', !!kept !== !!notice);
        if (!api.storePlanned(existing.license === license, existing.source === src, !!noticeOK)) return { code: 'bad-license' };
      }
      if (kept && notice && !requireAssets().noticeBytes(kept, notice)) return { code: 'bad-license' };
      const writeNotice = notice !== null && !kept;
      staged.plans.set(hash, { name, bytes, writeFile: !onDisk, notice: writeNotice ? notice : null, noticeRaw: notice, meta: { license, source: src }, isNew: !existing });
      if (info) staged.fonts[hash] = info;
      return { hash };
    };
    for (const [key, value] of Object.entries(req.values)) {
      if (themeToken(key)?.kind !== 'font' || !Array.isArray(value)) continue;
      if (value.length > THEME_LIMITS.fontListMax) continue;
      const list: unknown[] = [];
      const staged: KeyFonts = { hashes: [], plans: new Map(), fonts: {} };
      let failure: FontRefusal | null = null;
      for (const entry of value) {
        const stage = (entry as { file?: unknown } | null)?.file;
        if (typeof stage !== 'string' || isFontId(stage) || !Object.hasOwn(assets, stage)) { list.push(entry); continue; }
        const made = await ingest(stage, entry as Record<string, unknown>, staged);
        if ('code' in made) { failure = made; break; }
        list.push({ file: made.hash });
        staged.hashes.push(made.hash);
      }
      if (failure) { out.rejected.push({ key, ...failure }); delete values[key]; continue; }
      values[key] = list;
      out.perKey.set(key, staged);
      // Register hashes for checkThemePatch without overwriting earlier keys. placeFonts rebuilds final entries from applicable keys.
      for (const [hash, font] of Object.entries(staged.fonts)) if (!(hash in fonts)) fonts[hash] = font;
    }
    return out;
  }

  /**
   * Write files only for validated font keys. Process candidates by name so request JSON order cannot affect results.
   * Reject all keys uploading a hash with conflicting licenses, sources or notices as bad-license.
   * Reject direct references to new hashes with no remaining uploader as font-missing, including dependent keys.
   * Check the resulting revision after all candidate changes and removals against font, theme and global limits. On overflow drop the largest contributor
   * as too-large (lexically last key on ties) and recheck dependencies. Count referenced files and reserve space for result JSON.
   * commit repeats the calculation and prunes old history. Measure other themes once per call and record new files in madeFiles for rollback.
   */
  async function placeFonts(
    base: ThemeFile, ingested: FontIngest, applied: Record<string, unknown>, rejected: NonNullable<ThemeResult['rejected']>,
    compose: (picked: Record<string, unknown>, fonts: Record<string, ThemeFontFile>) => ThemeFile,
  ): Promise<void> {
    if (!ingested.perKey.size) return;
    const fontsDir = join(dirOf(base.id), 'fonts');
    const planned = new Set<string>();
    for (const entry of ingested.perKey.values()) for (const [hash, plan] of entry.plans) if (plan.isNew) planned.add(hash);
    /** Newly uploaded fonts referenced directly by hash in this value. */
    const refsOf = (value: unknown): string[] => (Array.isArray(value)
      ? value.flatMap(item => { const file = (item as { file?: unknown } | null)?.file; return typeof file === 'string' && planned.has(file) && !base.fonts[file] ? [file] : []; })
      : []);
    // Sort uploading keys and direct references to their hashes by name for deterministic rejection tie-breaking.
    const references = new Map<string, string[]>();
    const candidates = new Set<string>();
    for (const key of Object.keys(applied).sort()) {
      const incoming = ingested.perKey.has(key);
      const refs = incoming || themeToken(key)?.kind === 'font' ? refsOf(applied[key]) : [];
      if (storeSupply[Number(incoming) * 4 + Number(!!refs.length) * 2] === '0') continue;
      candidates.add(key);
      if (refs.length) references.set(key, refs);
    }
    const permanent = new Map<string, ThemeRejectCode>();
    const tooLarge = new Map<string, ThemeLimitKind>();
    // Reject all uploaders of a hash if any plans for it disagree.
    const byHash = new Map<string, Array<{ key: string; plan: FontPlan }>>();
    for (const key of candidates) for (const [hash, plan] of ingested.perKey.get(key)?.plans ?? []) {
      const group = byHash.get(hash);
      if (group) group.push({ key, plan });
      else byHash.set(hash, [{ key, plan }]);
    }
    for (const list of byHash.values()) {
      const first = list[0].plan;
      const clash = list.some(({ plan }) => plan !== first && !matchesPlan(plan, first.meta.license, first.meta.source, first.noticeRaw));
      if (clash) for (const { key } of list) permanent.set(key, 'bad-license');
    }
    for (const key of permanent.keys()) candidates.delete(key);
    /** New font and notice bytes per key, used only to select keys for size-based rejection. */
    const weightOf = (key: string): number => {
      let sum = 0;
      for (const plan of ingested.perKey.get(key)?.plans.values() ?? []) sum += (plan.isNew ? plan.bytes.byteLength : 0) + (plan.notice ? plan.notice.byteLength : 0);
      return sum;
    };
    let merged = new Map<string, FontPlan>();
    let rows: Record<string, ThemeFontFile> = {};
    let others = -1;
    for (;;) {
      // Remove keys whose font providers were dropped until no more dependencies break.
      for (let changed = true; changed;) {
        changed = false;
        const provided = new Set([...candidates].flatMap(key => ingested.perKey.get(key)?.hashes ?? []));
        for (const key of candidates) {
          const refs = references.get(key);
          if (!refs) continue;
          const action = storeSupply[Number(ingested.perKey.has(key)) * 4 + 2 + Number(refs.some(hash => !provided.has(hash)))];
          if (action !== '2') continue;
          permanent.set(key, 'font-missing');
          candidates.delete(key);
          changed = true;
        }
      }
      merged = new Map();
      rows = {};
      for (const key of candidates) {
        const entry = ingested.perKey.get(key);
        if (entry) for (const [hash, plan] of entry.plans) if (!merged.has(hash)) { merged.set(hash, plan); rows[hash] = entry.fonts[hash]; }
      }
      // Measure only for new fonts or notices. Count existing files referenced by the candidate result and add each new file once.
      if (![...merged.values()].some(plan => plan.isNew || plan.notice)) break;
      if (others < 0) others = await othersBytes(base.id);
      const picked = Object.fromEntries(Object.entries(applied).filter(([key]) => !permanent.has(key) && !tooLarge.has(key)));
      const result = compose(picked, { ...ingested.fonts, ...rows });
      const use = await bytesOf(base.id, assetPaths(result));
      let addFonts = 0;
      let addNotices = 0;
      for (const plan of merged.values()) { if (plan.writeFile) addFonts += plan.bytes.byteLength; if (plan.notice) addNotices += plan.notice.byteLength; }
      const over = limitOf(use.fonts + addFonts, use.total + addFonts + addNotices + jsonBytes(result) * 2 + 16 * 1024, others);
      if (!over) break;
      // Drop the largest contributor, breaking ties by last name in sort order. If the current revision alone exceeds limits, defer to commit.
      let drop: string | null = null;
      let dropWeight = 0;
      for (const key of candidates) { const weight = weightOf(key); if (storeFontDrop[Number(weight > 0) * 2 + Number(weight < dropWeight)] === '1') { drop = key; dropWeight = weight; } }
      if (drop === null) break;
      tooLarge.set(drop, over);
      candidates.delete(drop);
    }
    for (const [key, limit] of tooLarge) { rejected.push({ key, code: 'too-large', limit }); delete applied[key]; }
    for (const [key, code] of permanent) { rejected.push({ key, code }); delete applied[key]; }
    for (const [hash, plan] of merged) {
      if (plan.writeFile) {
        const path = join(fontsDir, plan.name);
        // Track only newly created files for rollback. Older files with unexpected sizes may still have references.
        if (!await stat(path).then(() => true, () => false)) madeFiles.push(path);
        await writeBytes(path, plan.bytes);
        sizeMemo.delete(path);
      }
      if (plan.notice) {
        // Write only missing notices (kept is null in ingestFonts).
        madeFiles.push(join(fontsDir, `${hash}.license.txt`));
        await writeBytes(join(fontsDir, `${hash}.license.txt`), plan.notice);
        sizeMemo.delete(join(fontsDir, `${hash}.license.txt`));
        if (!plan.isNew) rows[hash] = { ...rows[hash], ...plan.meta };
      }
      ingested.fonts[hash] = rows[hash];
    }
  }

  async function setOp(base: ThemeFile, req: Extract<ThemeRequest, { op: 'set' }>): Promise<Edit> {
    const shape = !!req.values && typeof req.values === 'object' && !Array.isArray(req.values);
    const scheme = req.scheme ?? 'both';
    const action = storeRequest[Number(shape) * 16 + Number(shape && Object.keys(req.values).length > THEME_LIMITS.patchKeys) * 8 +
      Number(scheme === 'light') * 4 + Number(scheme === 'dark') * 2 + Number(scheme === 'both')];
    if (action === '0') return { ok: false, code: 'bad-request' };
    const ingested = await ingestFonts(base, req);
    if ('ok' in ingested) return ingested;
    const checked = checkThemePatch(ingested.values, ingested.fonts, requireAssets().colors);
    const applied = checked.applied;
    const pre = Array.isArray(req.preRejected) ? req.preRejected.filter(item => typeof item?.key === 'string' && (item.code === 'font-missing' || item.code === 'bad-license')) : [];
    const rejected = [...pre, ...ingested.rejected, ...checked.rejected];
    // File validators retain legacy weights for import, but edits cannot select them.
    if (Object.hasOwn(applied, 'icons.set')) {
      delete applied['icons.set'];
      rejected.push({ key: 'icons.set', code: 'unknown-key' });
    }
    // Apply selected keys and remove unused font rows. Share this calculation between placeFonts size checks and the final revision.
    const compose = (picked: Record<string, unknown>, fonts: Record<string, ThemeFontFile>): ThemeFile => {
      const values: ThemeValueMap = { ...base.values };
      const light: ThemeValueMap = { ...base.light };
      const dark: ThemeValueMap = { ...base.dark };
      for (const [key, value] of Object.entries(picked)) {
        const targets = Number(storeScheme[Number(themeToken(key)?.scheme === 'both') * 4 +
          Number(scheme === 'light') * 2 + Number(scheme === 'dark')]);
        if (targets & 4) values[key] = value as ThemeValueMap[string];
        if (targets & 1) light[key] = value as ThemeValueMap[string];
        if (targets & 2) dark[key] = value as ThemeValueMap[string];
      }
      return touch(base, { values, light, dark, fonts: pruneFonts(fonts, values, light, dark) });
    };
    await placeFonts(base, ingested, applied, rejected, compose);
    const keys = Object.keys(applied);
    if (!keys.length) return { ok: false, code: 'bad-value', rejected };
    return { next: compose(applied, ingested.fonts), extra: { applied: keys, rejected } };
  }

  async function backgroundEdit(base: ThemeFile, req: { scope: unknown } & ThemeBgPatch): Promise<Edit> {
    const scope = req.scope as ThemeBgArea;
    if (!(THEME_BG_AREAS as readonly unknown[]).includes(scope)) return { ok: false, code: 'bad-request' };
    const existing = base.backgrounds[scope];
    const backgrounds = { ...base.backgrounds };
    const action = storeBackground[Number(!!req.remove || req.image === null) * 8 + Number(!!existing) * 4 +
      Number(!!req.image) * 2 + Number(req.image === undefined || req.image instanceof Uint8Array)];
    if (action === '0') return { ok: false, code: 'bad-request' };
    if (action === '1') {
      delete backgrounds[scope];
      return { next: touch(base, { backgrounds }), extra: {} };
    }
    const fields = checkBackgroundFields(req, scope, existing);
    if (!fields.ok) return { ok: false, code: 'bad-value', rejected: [{ key: fields.field, code: fields.code }] };
    const bg: ThemeBackground = { ...fields.bg, image: existing?.image ?? null };
    let image: ThemeResult['image'];
    if (action === '2') {
      const made = await deps.process(req.image!, THEME_LIMITS.imageLongSideTheme);
      if (!made.ok) return { ok: false, code: made.code };
      // commit checks retained assets against theme and global limits. Failure cleanup (gc) removes this file on overflow.
      await writeImage(base.id, made.name, made.bytes);
      bg.image = made.name;
      // A new window image replaces the video background.
      delete bg.video;
      if (made.range) bg.range = made.range; else delete bg.range;
      image = { id: made.name, bytes: made.bytes.byteLength, width: made.width, height: made.height };
    }
    // Preserve fit, position and blur for video backgrounds because changes would affect only the paused poster.
    if (bg.video) {
      const changed = (key: 'fit' | 'position' | 'blur'): number => Number(req[key] !== undefined && bg[key] !== THEME_BG_DEFAULT[key]);
      const action = Number(storeReshape[Number(!!bg.video) * 8 + changed('fit') * 4 + changed('position') * 2 + changed('blur')]);
      if (action) return { ok: false, code: 'bad-value', rejected: [{ key: ['fit', 'position', 'blur'][action - 1], code: 'bad-format' }] };
    }
    backgrounds[scope] = bg;
    return { next: touch(base, { backgrounds }), extra: { image } };
  }
  const writeImage = (id: string, name: string, bytes: Uint8Array): Promise<boolean> => { sizeMemo.delete(join(dirOf(id), 'images', name)); return writeBytes(join(dirOf(id), 'images', name), bytes); };

  // Window background video
  type BackgroundRequest = Extract<ThemeRequest, { op: 'background' }>;
  /** Set video and its poster when supplied, delete both on remove, otherwise change only opacity. */
  async function videoEdit(base: ThemeFile, req: BackgroundRequest, video: PreparedThemeVideo | undefined): Promise<Edit> {
    const existing = base.backgrounds.window;
    const backgrounds = { ...base.backgrounds };
    const opacity = existing?.opacity ?? THEME_BG_DEFAULT.opacity;
    const action = storeMovie[Number(!!video) * 8 + Number(!!existing?.video) * 4 +
      Number(!!req.remove) * 2 + Number(opacity < THEME_BG_DEFAULT.opacity)];
    if (action === '0') return { ok: false, code: 'no-video' };
    if (action === '1') {
      delete backgrounds.window;
      return { next: touch(base, { backgrounds }), extra: { applied: ['video'] } };
    }
    // Reset fit, position and blur to keep poster and playback aligned. Default to the lower of previous and default opacity.
    const start = action === '2' ? existing : { ...THEME_BG_DEFAULT, opacity: action === '3' ? opacity : THEME_BG_DEFAULT.opacity };
    const fields = checkBackgroundFields({ opacity: req.opacity }, 'window', start);
    if (!fields.ok) return { ok: false, code: 'bad-value', rejected: [{ key: fields.field, code: fields.code }] };
    if (!video) {
      backgrounds.window = fields.bg;
      return { next: touch(base, { backgrounds }), extra: { applied: ['video'] } };
    }
    const path = join(dirOf(base.id), video.file);
    const found = await stat(path).then(info => info.size, () => null);
    // Skip moving identical content already present under the same hash name and size.
    if (found !== video.bytes) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      if (found === null) madeFiles.push(path);
      sizeMemo.delete(path);
      await rename(video.path, path);
    }
    const { poster } = video;
    const posterPath = join(dirOf(base.id), 'images', poster.name);
    if (!await stat(posterPath).then(() => true, () => false)) madeFiles.push(posterPath);
    await writeImage(base.id, poster.name, poster.bytes);
    const stored = { file: video.file, name: video.name, bytes: video.bytes };
    const bg: ThemeBackground = { ...fields.bg, image: poster.name, video: stored };
    backgrounds.window = bg;
    return { next: touch(base, { backgrounds }), extra: { applied: ['video'], video: stored, image: { id: poster.name, bytes: poster.bytes.byteLength, width: poster.width, height: poster.height } } };
  }

  /** Only adding video creates a theme. Removal and opacity edits do not. withTheme removes the new directory if commit fails. */
  function videoRequest(state: ThemeState, req: BackgroundRequest, video: PreparedThemeVideo | undefined, view?: { active: string | null }): Promise<ThemeResult> | ThemeResult {
    if (req.media !== 'video' || req.scope !== 'window' || [req.image, req.assetId, req.fit, req.position, req.blur].some(value => value !== undefined)) return { ok: false, code: 'bad-request' };
    const action = storeVideo[Number(!!req.remove) * 8 + Number(!!video) * 4 + Number(req.opacity !== undefined) * 2 +
      Number(!!(view ? view.active : state.active))];
    if (action === '0') return { ok: false, code: 'bad-request' };
    if (action === '1') return { ok: false, code: 'no-video' };
    return withTheme(state, undefined, Boolean(video), base => videoEdit(base, req, video), false, view);
  }

  function resetEdit(base: ThemeFile, req: Extract<ThemeRequest, { op: 'reset' }>): Edit {
    const rejected: NonNullable<ThemeResult['rejected']> = [];
    let next: ThemeFile;
    const mode = Number(req.scope === 'all') * 4 + Number(req.scope === 'keys') * 2;
    if (storeReset[mode] === '0') return { ok: false, code: 'bad-request' };
    if (req.scope === 'all') {
      next = touch(base, { values: {}, light: {}, dark: {}, backgrounds: {}, fonts: {} });
      // A full reset also clears imported icons and scenes.
      delete next.icons;
      delete next.scene;
    } else {
      const keys = new Set<string>();
      for (const key of req.keys ?? []) { if (key !== 'icons.set' && themeToken(key)) keys.add(key); else rejected.push({ key, code: 'unknown-key' }); }
      const backgrounds = { ...base.backgrounds };
      for (const area of req.areas ?? []) {
        if (!(THEME_BG_AREAS as readonly string[]).includes(area)) { rejected.push({ key: area, code: 'unknown-key' }); continue; }
        delete backgrounds[area as ThemeBgArea];
        for (const map of [base.values, base.light, base.dark]) for (const key of Object.keys(map)) if (key.startsWith(`area.${area}.`)) keys.add(key);
      }
      const cut = (map: ThemeValueMap): ThemeValueMap => Object.fromEntries(Object.entries(map).filter(([key]) => !keys.has(key)));
      const [values, light, dark] = [cut(base.values), cut(base.light), cut(base.dark)];
      next = touch(base, { values, light, dark, backgrounds, fonts: pruneFonts(base.fonts, values, light, dark) });
    }
    const changed = (['values', 'light', 'dark', 'backgrounds', 'icons', 'fonts', 'scene'] as const).some(field => JSON.stringify(base[field]) !== JSON.stringify(next[field]));
    // Include only processed, accepted names in applied.
    const action = storeReset[mode + Number(changed)];
    if (action === '1') return { ok: true, revision: base.revision, applied: [], rejected };
    const refusedNames = new Set(rejected.map(item => item.key));
    const done = action === '2' ? ['all'] : [...(req.keys ?? []), ...(req.areas ?? [])].filter(name => !refusedNames.has(name));
    return { next, extra: { rejected, applied: done } };
  }

  // Imported icons
  /** Decode the current pack into icons and sources by name. Return null for unreadable or invalid packs. */
  async function loadIconEntries(base: ThemeFile, reader: PathReader): Promise<IconEntries | null> {
    const out: IconEntries = new Map();
    if (!base.icons) return out;
    const path = join(dirOf(base.id), 'icons', base.icons.file);
    const read = await readJson(path);
    const checked = read.status === 'ok' ? readIconPack(read.raw, reader) : null;
    // Rewriting a pack with skipped icons would lose them.
    if (!checked || checked.dropped > 0) {
      if (read.status !== 'missing') reportUnreadable(path);
      return null;
    }
    for (const [name, icon] of Object.entries(checked.pack.icons)) out.set(name, { icon: { vb: icon.vb, root: icon.root, els: icon.els }, source: checked.pack.sources[icon.src] });
    return out;
  }

  /**
   * Write a name-sorted pack to icons/<hash>.json and return its theme.json reference. Deduplicate sources and omit unused ones.
   * Revalidate serialized text with readIconPack. Skip writing identical files.
   */
  async function writeIconPack(base: ThemeFile, icons: IconEntries, notice: { name: string; bytes: Uint8Array } | null, reader: PathReader): Promise<NonNullable<ThemeFile['icons']> | ThemeResult> {
    const sources: ThemeIconSource[] = [];
    const sourceIndex = new Map<string, number>();
    const packed: Record<string, ThemeIcon> = {};
    for (const name of [...icons.keys()].sort()) {
      const entry = icons.get(name);
      if (!entry) continue;
      const key = JSON.stringify([entry.source.license, entry.source.source ?? null, entry.source.notice ?? null]);
      let src = sourceIndex.get(key);
      if (src === undefined) {
        src = sources.length;
        sourceIndex.set(key, src);
        const clean: ThemeIconSource = { license: entry.source.license };
        if (entry.source.source !== undefined) clean.source = entry.source.source;
        if (entry.source.notice !== undefined) clean.notice = entry.source.notice;
        sources.push(clean);
      }
      packed[name] = { vb: entry.icon.vb, root: entry.icon.root, els: entry.icon.els, src };
    }
    const pack: ThemeIconPack = { format: THEME_ICON_PACK_FORMAT, formatVersion: ICON_PACK_VERSION, sources, icons: packed };
    const text = JSON.stringify(pack);
    const again = readIconPack(JSON.parse(text), reader);
    if (!again || again.dropped > 0) return { ok: false, code: 'bad-svg' };
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.byteLength > THEME_LIMITS.iconPackBytes) return { ok: false, code: 'too-large' };
    const file = `${sha16(bytes)}.json`;
    const writes: Array<{ path: string; bytes: Uint8Array }> = [];
    const packPath = join(dirOf(base.id), 'icons', file);
    if (!(await stat(packPath).then(() => true, () => false))) writes.push({ path: packPath, bytes });
    if (notice) {
      const noticePath = join(dirOf(base.id), 'icons-notices', notice.name);
      if (!(await stat(noticePath).then(() => true, () => false))) writes.push({ path: noticePath, bytes: notice.bytes });
    }
    // commit checks retained asset totals against theme and global limits.
    for (const item of writes) { sizeMemo.delete(item.path); await writeBytes(item.path, item.bytes); }
    return { file, count: Object.keys(packed).length, sources };
  }

  /** Notices require strict UTF-8, no NUL and at most 64 KiB. Name them with the first 16 SHA-256 characters. */
  function checkNotice(raw: unknown): { hash: string; text: string; bytes: Uint8Array } | ThemeResult {
    if (!(raw instanceof Uint8Array)) return { ok: false, code: 'bad-request' };
    if (raw.byteLength > THEME_LIMITS.iconNoticeBytes) return { ok: false, code: 'too-large' };
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { return { ok: false, code: 'bad-value' }; }
    if (text.includes('\u0000')) return { ok: false, code: 'bad-value' };
    return { hash: sha16(raw), text, bytes: raw };
  }

  /** Validate and rewrite data. Append for merge or a single named SVG, otherwise replace the pack. */
  async function addIcons(base: ThemeFile, req: ThemeIconsRequest & { data: Uint8Array }): Promise<Edit> {
    if (!isIconLicense(req.license)) return { ok: false, code: 'bad-license' };
    const source = checkIconSource({ license: req.license, source: req.source });
    if (!source) return { ok: false, code: 'bad-value' };
    if (req.name !== undefined && typeof req.name !== 'string') return { ok: false, code: 'bad-request' };
    if (req.merge !== undefined && typeof req.merge !== 'boolean') return { ok: false, code: 'bad-request' };
    let notice: { name: string; bytes: Uint8Array } | null = null;
    if (req.notice !== undefined) {
      const checked = checkNotice(req.notice);
      if ('ok' in checked) return checked;
      notice = { name: `${checked.hash}.txt`, bytes: checked.bytes };
      source.notice = notice.name;
    }
    requireAssets();
    const reader = iconPathReader();
    const made = await deps.importIcons(req.data, { name: req.name, reader });
    if ('code' in made) return { ok: false, code: made.code };
    const names = Object.keys(made.icons).sort();
    const action = storeAdd[Number(names.length > 0) * 16 + Number(made.rejected.length > 0) * 8 +
      Number(!names.length && made.rejected.every(item => item.code === 'unknown-icon')) * 4 +
      Number(req.merge === true) * 2 + Number(req.name !== undefined)];
    if (action === '0' || action === '1') return { ok: false, code: action === '1' ? 'unknown-icon' : 'bad-svg', rejected: made.rejected };
    const merging = action === '3';
    const icons = merging ? await loadIconEntries(base, reader) : new Map() as IconEntries;
    if (!icons) return { ok: false, code: 'load-failed' };
    for (const name of names) icons.set(name, { icon: made.icons[name], source });
    const ref = await writeIconPack(base, icons, notice, reader);
    if ('ok' in ref) return ref;
    const missing = merging ? [] : ICON_NAMES.filter(name => !icons.has(name));
    return { next: touch(base, { icons: ref }), extra: { applied: names, rejected: made.rejected, icons: { count: ref.count, missing } } };
  }

  /** Clear icons for 'all'. For a name list, rewrite the pack without those names and clear the field if empty. */
  async function removeIcons(base: ThemeFile, remove: string[] | 'all'): Promise<Edit> {
    const unchanged = (rejected: NonNullable<ThemeResult['rejected']>): ThemeResult => ({ ok: true, revision: base.revision, applied: [], rejected, icons: { count: base.icons?.count ?? 0, missing: [] } });
    if (remove === 'all') {
      if (!base.icons) return unchanged([]);
      const next = touch(base, {});
      delete next.icons;
      return { next, extra: { applied: ['all'], icons: { count: 0, missing: [] } } };
    }
    const rejected: NonNullable<ThemeResult['rejected']> = [];
    requireAssets();
    const reader = iconPathReader();
    const icons = base.icons ? await loadIconEntries(base, reader) : new Map() as IconEntries;
    if (!icons) return { ok: false, code: 'load-failed' };
    const applied: string[] = [];
    for (const name of new Set(remove)) {
      if (isIconName(name) && icons.delete(name)) applied.push(name);
      else rejected.push({ key: name, code: isIconName(name) ? 'not-imported' : 'unknown-icon' });
    }
    // As with insertion, fail if nothing was removed. Return not-imported when all names are known but none were imported.
    const action = storeRemoved[Number(!!applied.length) * 4 +
      Number(!applied.length && rejected.every(r => r.code === 'not-imported')) * 2 + Number(!icons.size)];
    if (action === '0' || action === '1') return { ok: false, code: action === '0' ? 'not-imported' : 'unknown-icon', rejected };
    if (action === '2') {
      const next = touch(base, {});
      delete next.icons;
      return { next, extra: { applied, rejected, icons: { count: 0, missing: [] } } };
    }
    const ref = await writeIconPack(base, icons, null, reader);
    if ('ok' in ref) return ref;
    return { next: touch(base, { icons: ref }), extra: { applied, rejected, icons: { count: ref.count, missing: [] } } };
  }

  /** 'icons' takes exactly one of data or remove. Insertion creates a theme if needed. Removal without a theme changes nothing. */
  function iconsRequest(state: ThemeState, req: ThemeIconsRequest, view?: { active: string | null }): Promise<ThemeResult> | ThemeResult {
    const { data, remove } = req;
    const valid = remove === undefined ? data instanceof Uint8Array : remove === 'all' ||
      (Array.isArray(remove) && remove.length > 0 && remove.length <= ICON_NAMES.length && remove.every(name => typeof name === 'string'));
    const action = storeIcons[Number(data !== undefined) * 4 + Number(remove !== undefined) * 2 + Number(valid)];
    if (action === '0') return { ok: false, code: 'bad-request' };
    if (action === '1') return withTheme(state, req.themeId, false, base => removeIcons(base, remove!), true, view);
    return withTheme(state, req.themeId, true, base => addIcons(base, { ...req, data: data! }), true, view);
  }

  // Scenes
  /** With data, write staged files to scene/<hash>.<extension> and replace the scene. With layer alone, update layering. Clear on remove. Increment revision only on change. */
  async function sceneEdit(base: ThemeFile, req: ThemeSceneRequest): Promise<Edit> {
    const unchanged: ThemeResult = { ok: true, revision: base.revision, applied: [] };
    if (req.layer !== undefined && !(THEME_SCENE_LAYERS as readonly string[]).includes(req.layer)) return { ok: false, code: 'bad-request' };
    const layer = req.layer as ThemeSceneLayer | undefined;
    const action = storeScene[Number(!!req.remove) * 16 + Number(req.data !== undefined) * 8 + Number(!!base.scene) * 4 +
      Number(!!layer) * 2 + Number(layer === base.scene?.layer)];
    if (action === '0') return { ok: false, code: 'bad-request' };
    if (action === '1') {
      const next = touch(base, {});
      delete next.scene;
      return { next, extra: { applied: ['scene'] } };
    }
    if (action === '3') return unchanged;
    if (action === '4') {
      return { next: touch(base, { scene: { ...base.scene!, layer: layer! } }), extra: { applied: ['scene'] } };
    }
    const files = req.data instanceof Uint8Array ? decodeSceneBundle(req.data, requireAssets().sceneProblem) : null;
    if (!files) return { ok: false, code: 'bad-request' };
    const rows = files.map(item => ({ path: item.path, file: `${sha16(item.bytes)}.${sceneExtension(item.path)}`, bytes: item.bytes.byteLength }));
    for (const [index, row] of rows.entries()) {
      const path = join(dirOf(base.id), 'scene', row.file);
      if (await stat(path).then(info => info.size === row.bytes, () => false)) continue;
      sizeMemo.delete(path);
      await writeBytes(path, files[index].bytes);
    }
    const scene: NonNullable<ThemeFile['scene']> = { entry: rows[0].path, layer: layer ?? base.scene?.layer ?? 'back', files: rows };
    // Ignore file order.
    const shape = (value: NonNullable<ThemeFile['scene']>): string => JSON.stringify([value.entry, value.layer, value.files.map(row => `${row.path}=${row.file}`).sort()]);
    if (base.scene && shape(base.scene) === shape(scene)) return unchanged;
    // commit checks retained asset totals against theme and global limits.
    return { next: touch(base, { scene }), extra: { applied: ['scene'] } };
  }

  // Request handling
  /**
   * Determine notice presence from disk for legacy user fonts missing the field while the revision is current and file ownership is known.
   * Set it on the base revision so history and the new revision preserve it. Restores and copies then exclude notices registered later for the same font.
   * Skip rows with an explicit field and leave the field unset on read errors.
   */
  async function settleNotices(theme: ThemeFile): Promise<ThemeFile> {
    const legacy = Object.entries(theme.fonts).filter(([, font]) => font.license === 'user' && font.notice === undefined);
    if (!legacy.length) return theme;
    const fonts = { ...theme.fonts };
    for (const [fontId, font] of legacy) {
      const kept = await readBytesIfExists(join(dirOf(theme.id), 'fonts', `${fontId}.license.txt`)).catch(() => undefined);
      if (kept !== undefined) fonts[fontId] = { ...font, notice: kept ? sha16(kept) : null };
    }
    return { ...theme, fonts };
  }
  /**
   * When icons is true, scan the icon directory even on failure to remove new packs and notices.
   * In web mode, use view.active and only append new themes to the list, preserving active in the host's state.json.
   */
  async function withTheme(state: ThemeState, themeId: string | undefined, autoCreate: boolean, edit: (base: ThemeFile) => Edit | Promise<Edit>, icons = false, view?: { active: string | null }): Promise<ThemeResult> {
    const id = themeId ?? (view ? view.active : state.active);
    const owner = storeOwner[Number(themeId !== undefined) * 16 + Number(themeId !== undefined && isThemeId(themeId) && state.order.includes(themeId)) * 8 +
      Number(!!id) * 4 + Number(autoCreate) * 2 + Number(state.order.length >= THEME_LIMITS.maxThemes)];
    if (owner === '0') return { ok: false, code: 'unknown-theme' };
    if (owner === '3') return { ok: false, code: 'too-many' };
    let base: ThemeFile | null = null;
    let created = false;
    madeFiles = [];
    if (owner === '1') {
      const loaded = await loadTheme(id!);
      if (!loaded.value || loaded.lossy) return { ok: false, code: loaded.status === 'ok' ? 'load-failed' : loaded.status };
      base = await settleNotices(loaded.value);
    } else if (owner === '4') {
      base = blank(freshId(state), freeName((await allThemes(state)).map(item => item.theme.name)), 0);
      created = true;
    } else return { ok: true, applied: [] };
    // On write exceptions such as disk exhaustion, remove the entire new theme directory or remove newly created fonts and notices before gc for existing themes.
    // This prevents leftovers even when unreadable history blocks gc.
    const cleanup = async (): Promise<void> => {
      if (created) { await removeQuiet(dirOf(base.id)); forgetTheme(base.id); return; }
      for (const path of madeFiles) { await removeQuiet(path); sizeMemo.delete(path); }
      await gc(base.id).catch(() => undefined);
    };
    let edited: Edit;
    let done: Awaited<ReturnType<typeof commit>>;
    try {
      edited = await edit(base);
      if (!isEdit(edited)) { if (!edited.ok) await cleanup(); return edited; }
      // Save the empty default revision for new themes so the first change can be undone.
      done = await commit(base, edited.next, created ? jsonBytes(withNewTheme(state, base.id, view)) : 0);
    } catch (error) { await cleanup(); throw error; }
    // Preserve per-key rejections such as unknown-key even when commit fails with load-failed or timed-out.
    const judged = edited.extra.rejected?.length ? { rejected: edited.extra.rejected } : {};
    if (!done.ok) { await cleanup(); return 'limit' in done ? { ok: false, code: done.code, limit: done.limit, ...judged } : { ok: false, code: done.code, ...judged }; }
    if (created) {
      // Check expiry after sync just before renaming state.json to activate the theme. On timeout, writeJson removes the temporary file and cleanup removes the new directory.
      let activated: boolean;
      try { activated = await writeJson(statePath, withNewTheme(state, base.id, view), () => !late()); } catch (error) { await cleanup(); throw error; }
      if (!activated) { await cleanup(); return { ok: false, code: 'timed-out', ...judged }; }
    }
    return { ok: true, revision: edited.next.revision, historyDropped: done.dropped || undefined, ...(created ? { created: { id: base.id, name: base.name } } : {}), ...edited.extra };
  }

  async function undoTheme(state: ThemeState, view?: { active: string | null }): Promise<ThemeResult> {
    const id = view ? view.active : state.active;
    if (!id) return { ok: false, code: 'nothing-to-undo' };
    const base = await loadTheme(id);
    if (!base.value || base.lossy) return { ok: false, code: base.status === 'ok' ? 'load-failed' : base.status };
    const revisions = await historyList(historyDir(id));
    if (revisions === null) return { ok: false, code: 'load-failed' };
    const [latest] = revisions;
    if (storeUndo[Number(latest !== undefined) * 2] === '0') return { ok: false, code: 'nothing-to-undo' };
    const latestPath = join(historyDir(id), `${latest}.json`);
    const read = await readJson(latestPath);
    const parsed = read.status === 'ok' ? parseThemeFile(read.raw, id, requireAssets().colors, requireAssets().sceneProblem) : null;
    // Restoring rewrites theme.json and removes this entry, so a partly read one cannot be used.
    const previous = parsed?.status === 'ok' && !parsed.lossy ? parsed.value : undefined;
    if (storeUndo[2 + Number(!!previous)] !== '2') {
      if (read.status !== 'missing') reportUnreadable(latestPath);
      return { ok: false, code: 'load-failed' };
    }
    entries.delete(id);
    const next = touch(base.value, { name: base.value.name, values: previous!.values, light: previous!.light, dark: previous!.dark, backgrounds: previous!.backgrounds, fonts: previous!.fonts });
    // Restore imported icons from history or clear them if absent.
    if (previous!.icons) next.icons = previous!.icons; else delete next.icons;
    if (previous!.scene) next.scene = previous!.scene; else delete next.scene;
    await writeJson(join(dirOf(id), 'theme.json'), next);
    await removeQuiet(join(historyDir(id), `${latest}.json`));
    historyInfos.delete(historyKey(id, latest));
    await gc(id);
    return { ok: true, revision: next.revision, restoredFromRevision: latest };
  }

  async function createTheme(state: ThemeState, req: Extract<ThemeRequest, { op: 'create' }>, view?: { active: string | null }): Promise<ThemeResult> {
    if (storeName[Number(state.order.length >= THEME_LIMITS.maxThemes) * 4] === '1') return { ok: false, code: 'too-many' };
    const all = await allThemes(state);
    let name: string;
    if (req.name !== undefined) {
      const clean = cleanThemeName(req.name);
      if (storeName[Number(!!clean) * 2] === '2') return { ok: false, code: 'bad-name' };
      if (storeName[2 + Number(all.some(item => lower(item.theme.name) === lower(clean!)))] === '3') return { ok: false, code: 'name-taken' };
      name = clean!;
    } else name = freeName(all.map(item => item.theme.name));
    const from = req.from ?? 'default';
    const sourceId = from === 'default' ? null : from === 'current' ? (view ? view.active : state.active) : from;
    if (storeMembership[Number(typeof from === 'string') * 4 + Number(from === 'default' || from === 'current') * 2 +
      Number(state.order.includes(from))] === '0') return { ok: false, code: 'unknown-theme' };
    const loadedSource = sourceId ? await loadTheme(sourceId) : null;
    // Fail on unreadable source revisions to avoid empty copies.
    if (loadedSource && !loadedSource.value) return { ok: false, code: loadedSource.status === 'ok' ? 'load-failed' : loadedSource.status };
    const source = loadedSource?.value ?? null;
    const id = freshId(state);
    const next: ThemeFile = { ...blank(id, name, 1), ...(source ? { values: source.values, light: source.light, dark: source.dark, backgrounds: source.backgrounds, fonts: source.fonts } : {}) };
    if (source?.icons) next.icons = source.icons;
    if (source?.scene) next.scene = source.scene;
    const nextState = withNewTheme(state, id, view);
    const present: string[] = [];
    if (source && sourceId) {
      // Copy only current references, excluding fonts and images used solely by history.
      // Abort on missing or unreadable files except notices for user fonts uploaded without one.
      // Explicit notice references are required after assetPaths filtering. Only legacy user fonts without the field may lack a notice.
      const optional = new Set(Object.entries(source.fonts).filter(([, font]) => font.license === 'user' && font.notice === undefined).map(([fontId]) => `fonts/${fontId}.license.txt`));
      for (const path of assetPaths(source)) {
        const found = await stat(join(dirOf(sourceId), path)).then(() => true, (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? false : null));
        const copy = storeCopy[Number(found === null) * 4 + Number(!!found) * 2 + Number(optional.has(path))];
        if (copy === '0') return { ok: false, code: 'load-failed' };
        if (copy === '2') present.push(path);
      }
      const use = await bytesOf(sourceId, present);
      const over = limitOf(use.fonts, use.total + jsonBytes(next) + jsonBytes(nextState), await othersBytes(id));
      if (over) return { ok: false, code: 'too-large', limit: over };
    }
    try {
      if (source && sourceId) {
        await mkdir(dirOf(id), { recursive: true, mode: 0o700 });
        for (const path of present) {
          await mkdir(dirname(join(dirOf(id), path)), { recursive: true, mode: 0o700 });
          await cp(join(dirOf(sourceId), path), join(dirOf(id), path), { verbatimSymlinks: true });
        }
      }
      await writeJson(join(dirOf(id), 'theme.json'), next);
      // Creation also activates the theme. Commit the list and current theme in one serialized operation.
      await writeJson(statePath, nextState);
    } catch (error) {
      // Remove the new directory and propagate copy or write failures.
      await removeQuiet(dirOf(id));
      forgetTheme(id);
      throw error;
    }
    return { ok: true, revision: 1, created: { id, name }, themeId: id };
  }

  async function renameTheme(state: ThemeState, req: Extract<ThemeRequest, { op: 'rename' }>): Promise<ThemeResult> {
    if (!isThemeId(req.themeId) || !state.order.includes(req.themeId)) return { ok: false, code: 'unknown-theme' };
    const clean = cleanThemeName(req.name);
    if (storeName[Number(!!clean) * 2] === '2') return { ok: false, code: 'bad-name' };
    const all = await allThemes(state);
    if (storeName[2 + Number(all.some(item => item.id !== req.themeId && lower(item.theme.name) === lower(clean!)))] === '3') return { ok: false, code: 'name-taken' };
    const found = all.find(item => item.id === req.themeId);
    if (!found || found.lossy) return { ok: false, code: 'load-failed' };
    const base = found.theme;
    entries.delete(base.id);
    const next = touch(base, { name: clean! });
    await writeJson(join(dirOf(base.id), 'theme.json'), next);
    return { ok: true, revision: next.revision };
  }

  async function deleteTheme(state: ThemeState, themeId: string, view?: { active: string | null }): Promise<ThemeResult> {
    if (!isThemeId(themeId) || !state.order.includes(themeId)) return { ok: false, code: 'unknown-theme' };
    forgetTheme(themeId);
    strays = null;
    const order = state.order.filter(id => id !== themeId);
    const remaining = (selected: string | null): string | null => storeInstall[2 + Number(selected === themeId)] === '0' ? null : selected;
    const active = remaining(state.active);
    await writeJson(statePath, { ...state, active, order });
    const trash = join(root, '.trash');
    await mkdir(trash, { recursive: true, mode: 0o700 });
    await rename(dirOf(themeId), join(trash, `${themeId}-${deps.now().getTime()}`)).catch(() => undefined);
    // Return themeId from the viewer's perspective, or null if its current theme was deleted.
    return { ok: true, themeId: view ? remaining(view.active) : active };
  }

  async function sweepTrash(): Promise<void> {
    const trash = join(root, '.trash');
    const limit = deps.now().getTime() - THEME_LIMITS.trashDays * 86_400_000;
    for (const name of await listNames(trash)) {
      // Read deletion time in milliseconds from the name suffix, ignoring directory modification time.
      const deletedAt = Number(/-(\d{12,})$/.exec(name)?.[1]);
      if (deletedAt < limit) { await removeQuiet(join(trash, name)); strays = null; }
    }
  }

  // Track host status and warnings excluding its active theme file so viewers of other themes avoid unrelated read errors.
  const listOnly = new WeakMap<ThemeSnapshot, { status: ThemeStoreStatus; warnings: string[] }>();
  /** Build the host snapshot from cached entries and read only the active theme file. Use snapshotFor for web viewers. */
  async function buildSnapshot(): Promise<ThemeSnapshot> {
    const state = await loadState();
    const tg = await targets.load();
    const tInfo = await targets.info();
    const empty = { deviceId, ...(deps.effectsDisabled ? { effectsDisabled: true as const } : {}), warnings: [...state.warnings, ...tg.warnings], targets: tg.file, targetsHistoryCount: tInfo.historyCount, targetsBytes: tInfo.bytes };
    // A partly read state.json still lists the themes it could read, so keep showing them.
    if (state.status !== 'ok' && !state.value.order.length) return { ...empty, status: state.status, active: null, themes: [], current: null, historyCount: 0 };
    const shown = state.value.active;
    const themes: ThemeListEntry[] = [];
    let current: ThemeFile | null = null;
    const listStatus: ThemeStoreStatus = state.status === 'ok' ? tg.status : state.status;
    let status: ThemeStoreStatus = listStatus;
    const warnings = [...empty.warnings];
    for (const id of state.value.order) {
      const known = entries.get(id);
      if (known && id !== shown) { themes.push(known); continue; }
      const loaded = await loadTheme(id);
      if (!loaded.value) { if (id === shown) status = loaded.status === 'ok' ? 'load-failed' : loaded.status; continue; }
      let entry = known;
      if (!entry || entry.revision !== loaded.value.revision || entry.name !== loaded.value.name) { entry = { id, name: loaded.value.name, revision: loaded.value.revision, bytes: await dirBytes(dirOf(id)) }; entries.set(id, entry); }
      themes.push(entry);
      if (id === shown) { current = loaded.value; warnings.push(...loaded.warnings); }
    }
    const historyCount = current ? (await historyRevisions(historyDir(current.id))).length : 0;
    const snapshot: ThemeSnapshot = { ...empty, warnings, status, active: shown, themes, current, historyCount };
    listOnly.set(snapshot, { status: listStatus, warnings: empty.warnings });
    return snapshot;
  }
  // Reuse the last viewer snapshot only while the host snapshot object and viewer's current theme both match.
  let viewed: { host: ThemeSnapshot; id: string | null; snapshot: ThemeSnapshot } | null = null;
  /**
   * Derive the viewer snapshot from host lists, targets and warnings. Read only the viewer's current theme file and history count.
   * Return host directly for matching themes. Call only inside the queue.
   */
  async function snapshotFor(host: ThemeSnapshot, viewer?: ThemeViewer | null): Promise<ThemeSnapshot> {
    if (!viewer) return host;
    const id = viewer.active === null || host.themes.some(entry => entry.id === viewer.active) ? viewer.active : host.active;
    if (id === host.active) return host;
    if (viewed && viewed.host === host && viewed.id === id) return viewed.snapshot;
    const base = listOnly.get(host) ?? { status: host.status, warnings: host.warnings };
    let snapshot: ThemeSnapshot = { ...host, ...base, active: id, current: null, historyCount: 0 };
    if (id !== null) {
      const loaded = await loadTheme(id);
      // Leave failures uncached so restored files appear on the next read.
      if (!loaded.value) return { ...snapshot, status: loaded.status === 'ok' ? 'load-failed' : loaded.status };
      snapshot = { ...snapshot, current: loaded.value, historyCount: (await historyRevisions(historyDir(id))).length, warnings: [...base.warnings, ...loaded.warnings] };
    }
    viewed = { host, id, snapshot };
    return snapshot;
  }

  async function run(req: ThemeRequest, web?: { viewer: ThemeViewer | null }, attached: Attached = {}): Promise<ThemeResult> {
    if (!req || typeof req !== 'object') return { ok: false, code: 'bad-request' };
    if (!swept) { swept = true; await sweepTrash(); }
    switch (req.op) {
      case 'target-background': strays = null; return targets.background(req);
      case 'target-forget': strays = null; return targets.forget(req);
      case 'undo': if (req.of === 'targets') { strays = null; return targets.undo(); } break;
      default: break;
    }
    const loaded = await loadState();
    if (loaded.status !== 'ok') return { ok: false, code: loaded.status };
    const state = loaded.value;
    if (attached.expectActive !== undefined && state.active !== attached.expectActive) return { ok: false, code: 'theme-changed' };
    // Resolve the web viewer's current theme, defaulting to the host's active theme for null. Preserve active in the host's state.json.
    const view = web ? { active: shownOf(state, web.viewer) } : undefined;
    switch (req.op) {
      case 'set': return withTheme(state, req.themeId, true, base => setOp(base, req), false, view);
      case 'background': return req.media !== undefined ? videoRequest(state, req, attached.video, view) : withTheme(state, undefined, true, base => backgroundEdit(base, req), false, view);
      case 'reset': return withTheme(state, undefined, false, base => resetEdit(base, req), false, view);
      case 'icons': return iconsRequest(state, req, view);
      case 'scene': return withTheme(state, req.themeId, req.data !== undefined, base => sceneEdit(base, req), false, view);
      case 'undo': return undoTheme(state, view);
      case 'create': return createTheme(state, req, view);
      case 'rename': return renameTheme(state, req);
      case 'delete': return deleteTheme(state, req.themeId, view);
      case 'switch': {
        const choice = storeSwitch[Number(req.themeId === null || (isThemeId(req.themeId) && state.order.includes(req.themeId))) * 2 + Number(!!view)];
        if (choice === '0') return { ok: false, code: 'unknown-theme' };
        if (choice === '1') return { ok: true, themeId: req.themeId };
        await writeJson(statePath, { ...state, active: req.themeId });
        return { ok: true, themeId: req.themeId };
      }
      default: return { ok: false, code: 'bad-request' };
    }
  }

  // Invalidate the last snapshot at write start and refill it on completion to avoid rescanning on reads.
  let cached: ThemeSnapshot | null = null;
  function importThemes(batch: readonly StagedThemeImport[]): Promise<ThemePackageImportResult[]> {
    return serial<ThemePackageImportResult[]>(async () => {
      if (!batch.length) return [];
      let state: ThemeState;
      let names: string[];
      let occupied: number;
      let storeDirectories: CheckedDirectories;
      try {
        storeDirectories = await checkDirectories(root, true);
        const loaded = await loadState();
        if (loaded.status !== 'ok') {
          const code = loaded.status;
          return batch.map(() => ({ ok: false, code }));
        }
        state = loaded.value;
        names = (await allThemes(state)).map(item => item.theme.name);
        occupied = await othersBytes('');
      } catch {
        return batch.map(() => ({ ok: false, code: 'internal' }));
      }

      const results: ThemePackageImportResult[] = [];
      for (const staged of batch) {
        if (storeName[Number(state.order.length >= THEME_LIMITS.maxThemes) * 4] === '1') {
          results.push({ ok: false, code: 'too-many' });
          continue;
        }
        const base = cleanThemeName(staged.theme.name);
        if (!base) {
          results.push({ ok: false, code: 'bad-name' });
          continue;
        }
        const sources = new Map<string, Awaited<ReturnType<typeof openPackageFile>>>();
        try {
          const name = themeImportName(base, names);
          const id = freshId(state);
          const next: ThemeFile = { ...blank(id, name, 1), ...staged.theme, name };
          const nextState = withNewTheme(state, id, { active: state.active });
          const stateBytes = jsonBytes(nextState);
          let total = jsonBytes(next);
          let fonts = 0;
          const staging = staged.checkedDirectories ?? await checkDirectories(staged.directory);
          await recheckDirectories(staging);
          for (const path of assetPaths(next)) {
            const source = await openPackageFile(join(staged.directory, path), staging);
            sources.set(path, source);
            total += source.size;
            if (path.startsWith('fonts/') && !path.endsWith('.license.txt')) fonts += source.size;
          }
          const over = limitOf(fonts, total + stateBytes, occupied);
          if (over) {
            results.push({ ok: false, code: 'too-large', limit: over });
            continue;
          }

          await recheckDirectories(storeDirectories);
          const directory = dirOf(id);
          await mkdir(directory, { mode: 0o700 });
          const checked = await checkDirectories(directory);
          try {
            for (const [path, { handle }] of sources) {
              await recheckDirectories(checked);
              await copyPackageFile(handle, join(directory, path));
            }
            await recheckDirectories(checked);
            await writeJson(join(directory, 'theme.json'), next);
            await recheckDirectories(storeDirectories);
            await writeJson(statePath, nextState);
          } catch (error) {
            await removePackageDirectory(checked);
            forgetTheme(id);
            throw error;
          }
          state = nextState;
          names.push(name);
          occupied += total;
          results.push({ ok: true, imported: { id, name } });
        } catch {
          results.push({ ok: false, code: 'internal' });
        } finally {
          await Promise.allSettled([...sources.values()].map(({ handle }) => handle.close()));
        }
      }
      if (results.some(result => result.ok)) {
        cached = null;
        try {
          cached = await buildSnapshot();
          deps.onChange?.(cached);
        } catch { /* The state is already committed. */ }
      }
      return results;
    });
  }

  return {
    copyThemeForExport: (id: string, directory: string): Promise<ThemeExportSnapshot> => serial(async () => {
      const storeDirectories = await checkDirectories(root).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!storeDirectories) return { ok: false, code: 'unknown-theme' };
      const destination = await checkDirectories(directory);
      const state = await loadState();
      // Export writes nothing to the store, so a theme listed by a partly read state.json can still be saved elsewhere.
      if (!state.value.order.includes(id)) return { ok: false, code: state.status === 'ok' ? 'unknown-theme' : state.status };
      const themeDir = await checkDirectories(dirOf(id));
      let loaded: ReturnType<typeof parseThemeFile>;
      try {
        const { handle } = await openPackageFile(join(dirOf(id), 'theme.json'), themeDir);
        try {
          loaded = parseThemeFile(JSON.parse(await handle.readFile('utf8')), id, requireAssets().colors, requireAssets().sceneProblem);
        } finally {
          await handle.close();
        }
      } catch {
        return { ok: false, code: 'load-failed' };
      }
      if (loaded.status !== 'ok') return { ok: false, code: loaded.status };
      const theme = loaded.value;
      const paths: string[] = [];
      for (const path of assetPaths(theme)) {
        const source = join(dirOf(id), path);
        const dest = join(directory, path);
        try {
          await recheckDirectories(storeDirectories);
          const { handle } = await openPackageFile(source, themeDir);
          try {
            await recheckDirectories(destination);
            await copyPackageFile(handle, dest);
          } finally {
            await handle.close();
          }
          paths.push(path);
        } catch (error) {
          const fontId = path.startsWith('fonts/') && path.endsWith('.license.txt') ? path.slice(6, -12) : '';
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !fontId || theme.fonts[fontId]?.notice !== undefined) throw error;
        }
      }
      return { ok: true, theme, paths };
    }),
    importThemes,
    importTheme: async (staged: StagedThemeImport): Promise<ThemePackageImportResult> => (await importThemes([staged]))[0],
    /** Use the web viewer's current theme when supplied. Never persist viewer here. */
    read: (viewer?: ThemeViewer | null): Promise<ThemeSnapshot> => serial(async () => snapshotFor(cached ??= await buildSnapshot(), viewer)),
    /**
     * Return and broadcast a fresh snapshot on successful writes. Map exceptions to internal before reaching the UI.
     * Run prepare first and done on success inside the same queue to prevent competing requests from consuming the same asset.
     * Web requests preserve the host's active theme. Only the result snapshot reflects the viewer. Broadcasts and cached always reflect the host.
     * Web switch performs no writes, so keep cached and skip broadcasts to host windows.
     */
    request: (req: ThemeRequest, prepare?: ThemeRequestPrepare, web?: { viewer: ThemeViewer | null }): Promise<ThemeResult> => serial(async () => {
      const pick = Boolean(web) && req?.op === 'switch';
      if (!pick) cached = null;
      let result: ThemeResult;
      let done: ((result: ThemeResult) => void) | undefined;
      // Check the AI UI command deadline on dequeue and after asset resolution. Skip expired writes. commit checks again just before committing.
      const asked = req && typeof req === 'object' ? req.deadline : undefined;
      const deadline = typeof asked === 'number' && Number.isFinite(asked) ? asked : undefined;
      const over = (): boolean => deadline !== undefined && deps.now().getTime() > deadline;
      if (over()) return { ok: false, code: 'timed-out' };
      let attached: Attached = {};
      try {
        let effective = req;
        if (prepare) {
          const prepared = await prepare(req);
          if ('ok' in prepared) return prepared;
          attached = { video: prepared.video, expectActive: prepared.expectActive };
          if (over()) return { ok: false, code: 'timed-out' };
          effective = prepared.request;
          done = prepared.done;
        }
        deadlineAt = deadline;
        result = await run(effective, web, attached);
      } catch { return { ok: false, code: 'internal' }; } finally { deadlineAt = undefined; await attached.video?.discard(); }
      if (!result.ok) return result;
      done?.(result);
      const snapshot = pick && cached ? cached : await buildSnapshot();
      cached = snapshot;
      if (storeChange[Number(result.applied?.length !== 0) * 2 + Number(!!pick)] === '1') deps.onChange?.(snapshot);
      if (!web) return { ...result, snapshot };
      // Update the viewer's selection from created or the switch or deletion result themeId, matching the web bridge's persisted value.
      const moved = result.created?.id ?? result.themeId;
      return { ...result, snapshot: await snapshotFor(snapshot, moved === undefined ? web.viewer : { active: moved }) };
    }),
  };
}
export type ThemeStore = ReturnType<typeof createThemeStore>;
