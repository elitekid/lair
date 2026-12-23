/**
 * Stage temporary theme assets on the host so AI can supply backgrounds, imported icons and notices.
 * Read real files from allowed locations within per-kind limits. The main process (lair:theme-request) retrieves bytes by kind and a ten-minute ID.
 * Extensions select the kind. PNG/JPG/JPEG images allow 20 MiB, JSON/SVG icons 2 MiB, TXT/MD notices 64 KiB and TTF/OTF/WOFF2 fonts 32 MiB. Check font signatures now, then font readability and icon contents on save.
 * Keep assets in memory. Purge expired entries on each call and use one timer for the nearest expiry until empty. Reject new assets at count or byte limits to preserve issued IDs.
 * The caller supplies workspace and project path checks. This module handles only files, time and IDs.
 */
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, sep } from 'node:path';
import { requireAssets } from './assets-native';
import { encodeSceneBundle, isScenePath, isSceneEntry, sceneProblem, type SceneBundleFile } from '../logic/theme-scene';
import { cleanVideoName } from '../logic/theme-values';
import { THEME_FONT_EXTENSIONS, THEME_LIMITS, THEME_SCENE_LIMITS, THEME_TOKENS, THEME_VIDEO_TYPES, type ThemeAssetKind } from '../shared/theme-catalog';

export type { ThemeAssetKind };

/** Lifetime of a staged asset. */
export const THEME_ASSET_TTL_MS = 10 * 60 * 1000;
/** Count and byte limits allow fontListMax entries per font key (font plus notice) and several images and icons together. Reject new assets beyond either limit. */
const FONT_KEYS = THEME_TOKENS.filter(row => row.kind === 'font').length;
const KEEP_ASSETS = FONT_KEYS * THEME_LIMITS.fontListMax * 2 + 4;
const KEEP_BYTES = THEME_LIMITS.themeFontsBytes + THEME_LIMITS.imageSourceBytes;
/** See THEME_ASSET_KINDS in shared/theme-catalog. image is a background, icons is one SVG or a JSON map of names to SVG strings, and notice holds the source icon notice. */
const KINDS: Readonly<Record<string, { kind: ThemeAssetKind; maxBytes: number }>> = {
  '.png': { kind: 'image', maxBytes: THEME_LIMITS.imageSourceBytes },
  '.jpg': { kind: 'image', maxBytes: THEME_LIMITS.imageSourceBytes },
  '.jpeg': { kind: 'image', maxBytes: THEME_LIMITS.imageSourceBytes },
  '.json': { kind: 'icons', maxBytes: THEME_LIMITS.iconFileBytes },
  '.svg': { kind: 'icons', maxBytes: THEME_LIMITS.iconFileBytes },
  ...Object.fromEntries(THEME_FONT_EXTENSIONS.map(extension => [`.${extension}`, { kind: 'font' as const, maxBytes: THEME_LIMITS.fontFileBytes }])),
  '.txt': { kind: 'notice', maxBytes: THEME_LIMITS.iconNoticeBytes },
  '.md': { kind: 'notice', maxBytes: THEME_LIMITS.iconNoticeBytes },
  ...Object.fromEntries(Object.keys(THEME_VIDEO_TYPES).map(extension => [`.${extension}`, { kind: 'video' as const, maxBytes: THEME_LIMITS.videoFileBytes }])),
};
/** Asset kinds whose size errors identify the limit reached. */
const FILE_LIMITS: Partial<Record<ThemeAssetKind, ThemeAssetStageLimit>> = { font: 'font-file', video: 'video-file' };
const PATH_MAX = 1000;
const UNSUPPORTED_FONT_EXTENSIONS = new Set(['.woff', '.ttc', '.eot']);

export type ThemeAssetStageCode = 'bad-request' | 'not-found' | 'outside-folder' | 'not-image' | 'bad-font' | 'bad-scene' | 'not-video' | 'too-large';
/** font-file and video-file limit individual files, scene limits file count and size, and staging limits total asset count and bytes. */
export type ThemeAssetStageLimit = 'font-file' | 'video-file' | 'scene' | 'staging';
export type ThemeAssetStageResult =
  /** Video only. Preserve the original filename without its path in the theme when assigned. */
  | { ok: true; assetId: string; bytes: number; expiresInSeconds: number; name?: string }
  /** Requested relative path of the scene file that triggered the error. */
  | { ok: false; code: ThemeAssetStageCode; limit?: ThemeAssetStageLimit; path?: string };
/** Report a kind mismatch as bad-request to distinguish it from expiry. */
export type ThemeAssetPeek = { ok: true; bytes: Uint8Array; name?: string } | { ok: false; code: 'asset-expired' | 'bad-request' };
/** Guest windows also distinguish communication failure (host-unreachable) from a download stopped at the request deadline (timed-out). */
export type ThemePeekResult = ThemeAssetPeek | { ok: false; code: 'host-unreachable' | 'timed-out' };

/** Guest download chunk with base64 data and total asset size in bytes. */
export type ThemeAssetReadResult = { ok: true; total: number; data: string; name?: string } | { ok: false; code: 'asset-expired' | 'bad-request' };

export interface ThemeAssetDeps {
  now: () => number;
  /** Generate a new asset ID that is difficult to guess. */
  newId: () => string;
}

/** sessionId identifies the staging session. Reads from another session fail like missing IDs (asset-expired). */
interface Held { bytes: Uint8Array; expiresAt: number; kind: ThemeAssetKind; sessionId?: string; name?: string }

// Legacy connections omit the session argument, represented here by null.
const owns = (item: Held, sessionId?: string | null): boolean => sessionId === null || item.sessionId === sessionId;

/** Read regular files with O_NOFOLLOW and reject symlinks. Windows relies on realpath and lstat instead. Check per-kind size limits before and after reading. */
async function readRegularFile(real: string, maxBytes: number): Promise<{ data: Uint8Array } | { code: 'not-found' | 'not-image' | 'too-large' }> {
  const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return { code: 'not-found' };
  try {
    const info: Stats = await handle.stat();
    if (!info.isFile()) return { code: 'not-image' };
    if (info.size > maxBytes) return { code: 'too-large' };
    const data = await handle.readFile();
    return data.byteLength > maxBytes ? { code: 'too-large' } : { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  } finally { await handle.close().catch(() => undefined); }
}

// Generated from Pruv. Check session, expiry and kind in order, keeping each chunk read within bounds.
const assetAccess = '00002311';
export function createThemeAssets(deps: ThemeAssetDeps) {
  const held = new Map<string, Held>();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let armedAt = Infinity;
  // Reuse the timer for the same deadline so staging multiple files at once needs only one timer.
  const arm = (): void => {
    let next = Infinity;
    for (const item of held.values()) next = Math.min(next, item.expiresAt);
    if (next === armedAt) return;
    if (timer) clearTimeout(timer);
    armedAt = next;
    if (!held.size) { timer = null; return; }
    timer = setTimeout(() => {
      timer = null;
      armedAt = Infinity;
      sweep(deps.now());
      arm();
    }, Math.max(0, next - deps.now()) + 1);
    timer.unref?.();
  };
  const sweep = (now: number): void => {
    for (const [id, item] of held) {
      if (item.expiresAt <= now) held.delete(id);
    }
  };
  /** Check format, expired entries and available capacity together without copying the staged list during reads. */
  const hold = (bytes: Uint8Array, kind: ThemeAssetKind, sessionId: string | undefined, name?: string): ThemeAssetStageResult => {
    const now = deps.now();
    const api = requireAssets();
    const keys: string[] = [];
    const metadata: number[] = [];
    for (const [id, item] of held) {
      keys.push(id);
      metadata.push(item.expiresAt, item.bytes.byteLength);
    }
    const plan = api.stagePlan(kind, bytes, metadata, now, KEEP_ASSETS, KEEP_BYTES - bytes.byteLength);
    const result = plan.pop();
    if (result === undefined) return { ok: false, code: kind === 'image' ? 'not-image' : kind === 'font' ? 'bad-font' : 'not-video' };
    for (const index of plan) held.delete(keys[index]);
    if (result !== 1) {
      arm();
      return { ok: false, code: 'too-large', limit: 'staging' };
    }
    const assetId = deps.newId();
    held.set(assetId, { bytes, expiresAt: deps.now() + THEME_ASSET_TTL_MS, kind, ...(sessionId !== undefined ? { sessionId } : {}), ...(name ? { name } : {}) });
    arm();
    return { ok: true, assetId, bytes: bytes.byteLength, expiresInSeconds: THEME_ASSET_TTL_MS / 1000, ...(name ? { name } : {}) };
  };

  /**
   * Stage only the HTML entry point and files listed relative to its directory. Never scan the directory.
   * Reject parent traversal during path validation and symlinks via lstat on each segment. Every real path must stay within the allowed area.
   */
  async function stageScene(path: string, files: unknown, folderAllowed: (realPath: string) => Promise<boolean>, sessionId: string | undefined): Promise<ThemeAssetStageResult> {
    if (files !== undefined && !(Array.isArray(files) && files.every(item => typeof item === 'string'))) return { ok: false, code: 'bad-request' };
    const entry = basename(path);
    const names = [entry, ...new Set((files as string[] | undefined ?? []).filter(name => name !== entry))];
    if (names.length > THEME_SCENE_LIMITS.files) {
      if (!isScenePath(entry)) return { ok: false, code: 'bad-scene' };
      return { ok: false, code: 'too-large', limit: 'scene' };
    }
    const base = dirname(path);
    const bundle: SceneBundleFile[] = [];
    let sum = 0;
    const problem = sceneProblem(requireAssets().sceneProblem, names);
    /** Real path of the entry directory with a trailing separator. Check its location once per request. */
    let allowedBase: string | null = null;
    for (const [index, name] of names.entries()) {
      const where = name === entry ? {} : { path: name.slice(0, 200) };
      // Saving rejects paths that differ only by case, so report the conflicting path during staging.
      if (index === problem) return { ok: false, code: 'bad-scene', ...where };
      let at = base;
      for (const part of name.split('/')) {
        at = join(at, part);
        const link = await lstat(at).catch(() => null);
        if (!link) return { ok: false, code: 'not-found', ...where };
        if (link.isSymbolicLink()) return { ok: false, code: 'outside-folder', ...where };
      }
      const real = await realpath(at).catch(() => null);
      if (!real) return { ok: false, code: 'not-found', ...where };
      if (allowedBase === null) {
        const folder = await realpath(base).catch(() => null);
        if (!folder || !await folderAllowed(folder)) return { ok: false, code: 'outside-folder', ...where };
        allowedBase = folder.endsWith(sep) ? folder : folder + sep;
      }
      if (!real.startsWith(allowedBase)) return { ok: false, code: 'outside-folder', ...where };
      const read = await readRegularFile(real, THEME_SCENE_LIMITS.fileBytes);
      if ('code' in read) return read.code === 'too-large' ? { ok: false, code: 'too-large', limit: 'scene', ...where } : { ok: false, code: read.code === 'not-found' ? 'not-found' : 'bad-scene', ...where };
      sum += read.data.byteLength;
      if (sum > THEME_SCENE_LIMITS.totalBytes) return { ok: false, code: 'too-large', limit: 'scene', ...where };
      bundle.push({ path: name, bytes: read.data });
    }
    return hold(encodeSceneBundle(bundle), 'scene', sessionId);
  }

  return {
    /**
     * Stage a single file by absolute path. Require a supported extension (image, icons or notice) and a regular, non-symlink file whose real path is allowed.
     * Check image signatures as well as extensions. Validate icons and notices on save. Return error codes so the AI can retry without handling exceptions.
     */
    async stage(path: unknown, folderAllowed: (realPath: string) => Promise<boolean>, sessionId?: string, files?: unknown): Promise<ThemeAssetStageResult> {
      if (typeof path !== 'string' || !path || path.length > PATH_MAX || !isAbsolute(path)) return { ok: false, code: 'bad-request' };
      // Only .html scenes accept a list of bundled files.
      if (isSceneEntry(path)) return stageScene(path, files, folderAllowed, sessionId);
      if (files !== undefined) return { ok: false, code: 'bad-request' };
      const extension = extname(path).toLowerCase();
      // Report unsupported font extensions (.woff, .ttc, .eot) as font format errors rather than image errors.
      if (!Object.hasOwn(KINDS, extension)) return { ok: false, code: UNSUPPORTED_FONT_EXTENSIONS.has(extension) ? 'bad-font' : 'not-image' };
      const { kind, maxBytes } = KINDS[extension];
      const link = await lstat(path).catch(() => null);
      if (!link) return { ok: false, code: 'not-found' };
      // Reject all symlinks regardless of destination to prevent escapes from allowed locations.
      if (link.isSymbolicLink()) return { ok: false, code: 'outside-folder' };
      if (!link.isFile()) return { ok: false, code: kind === 'video' ? 'not-video' : 'not-image' };
      const limit = FILE_LIMITS[kind];
      if (link.size > maxBytes) return { ok: false, code: 'too-large', ...(limit ? { limit } : {}) };
      const real = await realpath(path).catch(() => null);
      if (!real) return { ok: false, code: 'not-found' };
      if (!await folderAllowed(real)) return { ok: false, code: 'outside-folder' };
      const read = await readRegularFile(real, maxBytes);
      if ('code' in read) return { ok: false, code: read.code, ...(read.code === 'too-large' && limit ? { limit } : {}) };
      return hold(read.data, kind, sessionId, kind === 'video' ? cleanVideoName(basename(path)) ?? undefined : undefined);
    },
    /**
     * Read bytes without consuming them. Call release after a successful write for single use. Failed writes can retry until expiry.
     * A kind mismatch, such as icons supplied for an image, returns bad-request.
     * Skip session matching for null sessionId to support legacy guest windows (protocol 39) that omit the session.
     */
    peek(assetId: unknown, kind: ThemeAssetKind, sessionId?: string | null): ThemeAssetPeek {
      if (typeof assetId !== 'string') return { ok: false, code: 'asset-expired' };
      const item = held.get(assetId);
      // Treat another session's asset as missing to prevent cross-session reads.
      if (!item) return { ok: false, code: 'asset-expired' };
      const owner = owns(item, sessionId);
      const expired = owner && item.expiresAt <= deps.now();
      const access = assetAccess[Number(owner) * 4 + Number(expired) * 2 + Number(item.kind === kind)];
      if (access === '1') { held.delete(assetId); arm(); }
      if (access === '2') return { ok: false, code: 'bad-request' };
      if (access !== '3') return { ok: false, code: 'asset-expired' };
      return { ok: true, bytes: item.bytes, ...(item.name ? { name: item.name } : {}) };
    },
    /** Return 1 MiB from offset as base64 for the guest main process to resume downloading. Leave removal to the expiry timer. */
    read(assetId: unknown, kind: ThemeAssetKind, offset: unknown, sessionId?: string | null): ThemeAssetReadResult {
      const found = this.peek(assetId, kind, sessionId);
      if (!found.ok) return found;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > found.bytes.byteLength) return { ok: false, code: 'bad-request' };
      return { ok: true, total: found.bytes.byteLength, data: Buffer.from(found.bytes.buffer, found.bytes.byteOffset + offset, Math.min(THEME_LIMITS.assetChunkBytes, found.bytes.byteLength - offset)).toString('base64'), ...(found.name ? { name: found.name } : {}) };
    },
    /** Release only assets staged by the same session. Omitted sessions match each other. As in peek, null skips comparison for legacy callers. */
    release(assetId: string, sessionId?: string | null): void {
      const item = held.get(assetId);
      if (!item || !owns(item, sessionId)) return;
      held.delete(assetId);
      arm();
    },
  };
}
export type ThemeAssets = ReturnType<typeof createThemeAssets>;
