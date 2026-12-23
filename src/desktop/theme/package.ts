import { assetHasher, iconPathReader, requireAssets } from '../assets-native';
import { abandonPending, commitPending, openPending, SAVE_CONFLICT, SAVE_TARGET_CHANGED, SAVE_UNCONFIRMED } from '../../backend/save-commit';
import type { ThemeExportError, ThemeExportFailure, ThemeImportPreview } from '../../shared/requests/transfer';
import type { SaveTarget } from '../../shared/save-target';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, mkdtemp, open, readdir, rename, unlink, utimes, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { createInflateRaw, crc32 } from 'node:zlib';
import { app } from 'electron';
import {
  THEME_BG_AREAS, THEME_FILE_FORMAT, THEME_FONT_LICENSES, THEME_FORMAT_VERSION, THEME_LIMITS, THEME_PACKAGE, THEME_SCENE_LIMITS,
  type ThemeFile, type ThemeFontFile, type ThemeIconSource, type ThemeValueMap, type ThemeWindowVideo,
  type ThemePackageAssetIssue, type ThemePackageError, type ThemePackageImportResult,
  type ThemePackageInspectResult,
} from '../../shared/theme-catalog';
import { readIconPack } from '../../logic/icon-pack';
import {
  buildThemeZip, createThemePackageReferences, readThemePackageManifest, readThemeZip,
  rebuildThemePackageLicenses, rewriteThemePackageIconSource, rewriteThemePackageReferences, themePackageRole,
  type ThemePackageFileRow, type IndexedThemeManifest, type ThemePackageTheme, type ThemeZipEntry,
} from '../../logic/theme-package';
import { readThemeScene } from '../../logic/theme-scene';
import { checkBackgroundFields, checkThemePatch, cleanThemeName, isFontId, parseThemeFile, readThemeWindowVideo, themeKeyMatches, themeToken, videoExtensionOf } from '../../logic/theme-values';
import { detectVideoFile, renderVideoFile, type VideoPosterRender } from './video';
import { importFont, type FontLoads, type FontImportResult } from './font-import';
import type { ProcessedImage } from './image';
import { isFontSource, type StagedThemeImport, type ThemeExportSnapshot } from './store';
import { checkDirectories, openPackageFile, recheckDirectories, removePackageDirectory, type CheckedDirectories } from './package-paths';

export interface ThemePackageDeps {
  dataRoot: string;
  appVersion: string;
  copyThemeForExport: (id: string, directory: string) => Promise<ThemeExportSnapshot>;
  importTheme: (staged: StagedThemeImport) => Promise<ThemePackageImportResult>;
  importThemes?: (batch: readonly StagedThemeImport[]) => Promise<ThemePackageImportResult[]>;
  process: (bytes: Uint8Array, longSide: number, options?: { thumbnail?: boolean; blur?: number }) => Promise<ProcessedImage>;
  loads: FontLoads;
  /** Test video decoding by extracting the first frame. Without this check, retain only the poster image. */
  renderVideo?: VideoPosterRender;
}

// Pruv-generated table. native/build.mjs checks every combination.
const packageWhole = '0010';
const packageIntegrity = '0000000000001101';
const packageOrphan = '21000000';
const stagedAsset = '1102';
const packageBackground = '1111111100002223';
const packageImage = '0000000000002100';
const packageVideo = '00000012';
const packageScene = '00002221';
const packageFont = '1022';
const packageIcon = '0021';
const packageCommit = '0000000000010000';
const packageExport = '02221111';
const packageInspect = '0010';
const packageNotice = '0012';
const packageLoss = '1110';
const packagePart = '0012';

class PackageError extends Error {
  constructor(readonly code: ThemePackageError) { super(code); }
}
const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const json = (bytes: Uint8Array): unknown => {
  try { return JSON.parse(decode(bytes)); } catch { return undefined; }
};
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const encode = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const failureCode = (error: unknown): ThemePackageError => error instanceof PackageError ? error.code : 'internal';

export function themeExportErrorCode(error: unknown): ThemeExportError {
  const code = (error as { code?: unknown } | null)?.code;
  const action = packageExport[Number(code === SAVE_UNCONFIRMED) * 4 + Number(code === SAVE_CONFLICT) * 2 + Number(code === SAVE_TARGET_CHANGED)];
  if (action === '1') return 'export-unconfirmed';
  if (action === '2') return 'export-conflict';
  return failureCode(error);
}

async function fingerprint(bytes: Uint8Array): Promise<{ sha256: string; crc: number }> {
  const hash = assetHasher();
  let crc = 0;
  for (let at = 0; at < bytes.length; at += THEME_PACKAGE.chunkBytes) {
    if (at) await yieldToMain(); // Give the main process a turn between 1 MiB chunks.
    const chunk = bytes.subarray(at, at + THEME_PACKAGE.chunkBytes);
    hash.update(chunk);
    crc = crc32(chunk, crc);
  }
  return { sha256: hash.finish(), crc };
}

async function readRange(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const out = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await file.read(out, done, Math.min(THEME_PACKAGE.chunkBytes, length - done), offset + done);
    if (!bytesRead) throw new PackageError('bad-zip');
    done += bytesRead;
  }
  return out;
}

// Pruv tables for staging, applying, discarding and comparing files.
const stageAction = '0000000021210021000000003030303000003400000034000000340000003400';
const assetMatch = '00001132';

// License type, custom font, source, format, explicit notice and legacy notice, followed by requirement, body, explicit hash and match.
// For native/build.mjs comparison: const fontPolicy = '0000000000000000000000000000000000000000000022220000122200001222';
// For native/build.mjs comparison: const noticePolicy = '1111111100001101';

interface UnpackedAsset { bytes: Buffer; hash: string }

async function unpack(file: FileHandle, entry: ThemeZipEntry, maxBytes: number, row?: ThemePackageFileRow): Promise<UnpackedAsset> {
  if (!row && entry.bytes > maxBytes) throw new PackageError('too-large');
  let bytes: Buffer;
  try {
    if (entry.method === 0) bytes = await readRange(file, entry.offset, entry.bytes);
    else {
      const inflate = createInflateRaw({ chunkSize: THEME_PACKAGE.chunkBytes });
      bytes = Buffer.allocUnsafe(entry.bytes);
      let written = 0;
      const read = async function* () {
        for (let at = 0; at < entry.compressedBytes; at += THEME_PACKAGE.chunkBytes) {
          yield await readRange(file, entry.offset + at, Math.min(THEME_PACKAGE.chunkBytes, entry.compressedBytes - at));
        }
      };
      await pipeline(Readable.from(read(), { objectMode: false }), inflate, new Writable({
        write(chunk: Buffer, _encoding, done) {
          if (written + chunk.length > bytes.length) { done(new PackageError('bad-integrity')); return; }
          chunk.copy(bytes, written);
          written += chunk.length;
          done();
        },
      }));
      if (written !== entry.bytes || inflate.bytesWritten !== entry.compressedBytes) throw new PackageError('bad-integrity');
    }
  } catch { throw new PackageError('bad-integrity'); }
  const { sha256, crc } = await fingerprint(bytes);
  if (packageIntegrity[Number(bytes.byteLength === entry.bytes) * 8 + Number(crc === entry.crc) * 4 +
    Number(!!row) * 2 + Number(row?.sha256 === sha256)] === '0') throw new PackageError('bad-integrity');
  return { bytes, hash: sha256 };
}

/** Stream video to a new file with the same length, CRC and hash checks as unpack. Return the hash. */
async function unpackToFile(file: FileHandle, entry: ThemeZipEntry, row: ThemePackageFileRow, destination: string): Promise<string> {
  const output = await open(destination, 'wx+', 0o600);
  let sha256: string;
  const hash = assetHasher();
  let crc = 0;
  let written = 0;
  const take = async (chunk: Buffer): Promise<void> => {
    if (written + chunk.length > entry.bytes) throw new PackageError('bad-integrity');
    written += chunk.length;
    hash.update(chunk);
    crc = crc32(chunk, crc);
    for (let done = 0; done < chunk.length;) done += (await output.write(chunk, done, chunk.length - done)).bytesWritten;
    await yieldToMain();
  };
  const read = async function* () {
    for (let at = 0; at < entry.compressedBytes; at += THEME_PACKAGE.chunkBytes) {
      yield await readRange(file, entry.offset + at, Math.min(THEME_PACKAGE.chunkBytes, entry.compressedBytes - at));
    }
  };
  try {
    if (entry.method === 0) for await (const chunk of read()) await take(chunk);
    else {
      const inflate = createInflateRaw({ chunkSize: THEME_PACKAGE.chunkBytes });
      await pipeline(Readable.from(read(), { objectMode: false }), inflate, new Writable({
        write(chunk: Buffer, _encoding, done) { take(chunk).then(() => done(), done); },
      }));
      if (inflate.bytesWritten !== entry.compressedBytes) throw new PackageError('bad-integrity');
    }
    sha256 = hash.finish();
  } catch { throw new PackageError('bad-integrity'); }
  finally { await output.close(); }
  if (packageIntegrity[Number(written === entry.bytes) * 8 + Number(crc === entry.crc) * 4 + 2 + Number(row.sha256 === sha256)] === '0') throw new PackageError('bad-integrity');
  return sha256;
}

type InspectResult = Exclude<ThemePackageInspectResult, { ok: true }> | { ok: true; preview: ThemeImportPreview };

const valueCount = (theme: ThemePackageTheme): number =>
  Object.keys(theme.values).length + Object.keys(theme.light).length + Object.keys(theme.dark).length + Object.keys(theme.backgrounds).length;

async function validateAssets(
  file: FileHandle, manifest: IndexedThemeManifest, directory: string, checked: CheckedDirectories,
  process: ThemePackageDeps['process'], loads: FontLoads, renderVideo: ThemePackageDeps['renderVideo'],
): Promise<Omit<ThemeImportPreview, 'packageId'> & { theme: ThemePackageTheme }> {
  const raw = manifest.theme;
  const name = cleanThemeName(raw.name);
  if (!name) throw new PackageError('bad-name');
  const { assets } = manifest;
  const wanted = new Set<string>();
  const issues: ThemeImportPreview['missingAssets'] = [];
  const reported = new Set<string>();
  const reject = (path: string, reason: ThemePackageAssetIssue): undefined => {
    const key = reason + ':' + path;
    if (!reported.has(key)) { reported.add(key); issues.push({ path, reason }); }
    return undefined;
  };
  const matchAsset = (path: string, maxBytes: number) => {
    wanted.add(path);
    const asset = assets.get(path);
    const entry = asset?.entry;
    const action = assetMatch[Number(!!entry) * 4 + Number(asset?.row.bytes === entry?.bytes) * 2 + Number(!!entry && entry.bytes > maxBytes)];
    if (action === '0') return reject(path, 'missing');
    if (action === '1') throw new PackageError('bad-integrity');
    if (action === '2') return reject(path, 'too-large');
    return { row: asset!.row, entry: entry! };
  };
  const unpacked = new Map<string, Promise<UnpackedAsset>>();
  const get = async (path: string, maxBytes: number): Promise<UnpackedAsset | undefined> => {
    const match = matchAsset(path, maxBytes);
    if (!match) return;
    let asset = unpacked.get(path);
    if (!asset) {
      asset = unpack(file, match.entry, maxBytes, match.row);
      unpacked.set(path, asset);
    }
    return asset;
  };
  const put = async (path: string, bytes: Uint8Array, verifiedHash?: string): Promise<void> => {
    const hash = verifiedHash ?? (await fingerprint(bytes)).sha256;
    const previous = staged.get(path);
    const step = stagedAsset[Number(!!previous) * 2 + Number(previous?.hash === hash)];
    if (step === '0') throw new PackageError('bad-integrity');
    if (step === '2') return;
    const dest = join(directory, path);
    await recheckDirectories(checked);
    const parents = await checkDirectories(dirname(dest), true);
    const output = await open(dest, 'wx', 0o600);
    try {
      await recheckDirectories(parents);
      await recheckDirectories(checked);
      await output.writeFile(bytes);
    } finally {
      await output.close();
    }
    staged.set(path, { hash, size: bytes.length });
  };
  const staged = new Map<string, { hash: string; size: number }>();
  const notices = new Map<string, (UnpackedAsset & { text: string }) | undefined>();
  const noticeTexts = new Map<string, string>();
  const readNotice = async (path: string): Promise<(UnpackedAsset & { text: string }) | undefined> => {
    const item = await get(path, THEME_LIMITS.iconNoticeBytes);
    if (!item) return undefined;
    try {
      const text = decode(item.bytes);
      if (!text.includes('\0')) return { ...item, text };
    } catch { /* Invalid UTF-8. */ }
    return reject(path, 'bad-notice');
  };
  const getNotice = async (path: string) => {
    if (!notices.has(path)) notices.set(path, await readNotice(path));
    return notices.get(path);
  };

  /** Check length, hash, container and decoding before staging. Throw on package corruption. Return false for unusable video alone and keep the poster. */
  const stageVideo = async (video: ThemeWindowVideo): Promise<boolean> => {
    const path = 'theme/' + video.file;
    const match = matchAsset(path, THEME_LIMITS.videoFileBytes);
    if (!match) return false;
    const { row, entry } = match;
    const dest = join(directory, video.file);
    await recheckDirectories(checked);
    await checkDirectories(dirname(dest), true);
    const hash = await unpackToFile(file, entry, row, dest);
    // A content mismatch indicates package corruption because filenames are content hashes.
    if (!video.file.startsWith('videos/' + hash.slice(0, 16))) throw new PackageError('bad-integrity');
    const extension = videoExtensionOf(video.file);
    const check = Number(entry.bytes === video.bytes) * 4 + Number(!!renderVideo) * 2;
    const sound = packageVideo[check] === '1' && packageVideo[check + Number(await detectVideoFile(dest) === extension)] === '2'
      && await renderVideoFile(dest, extension, renderVideo!) !== null;
    if (!sound) {
      await unlink(dest);
      reject(path, 'bad-video');
      return false;
    }
    staged.set(video.file, { hash, size: entry.bytes });
    return true;
  };

  const refs = createThemePackageReferences();
  const theme: ThemePackageTheme = { name, values: {}, light: {}, dark: {}, backgrounds: {}, fonts: {} };
  let dropped = 0;
  const oldFonts: Record<string, ThemeFontFile> = {};
  for (const [id, font] of Object.entries(raw.fonts)) {
    if (isFontId(id) && object(font) && typeof font.file === 'string' && themePackageRole('theme/fonts/' + font.file) === 'font') {
      oldFonts[id] = { file: font.file, family: '', weight: 400, style: 'normal', license: '', source: '' };
    } else {
      const path = object(font) && typeof font.file === 'string' && font.file
        ? 'theme/fonts/' + font.file
        : 'lairtheme.json/theme/fonts/' + id;
      reject(path, 'bad-font');
      dropped++;
    }
  }
  const usedFonts = new Set<string>();
  const api = requireAssets();
  for (const field of ['values', 'light', 'dark'] as const) {
    const scheme = field === 'values' ? 'both' : 'per';
    const patch = Object.fromEntries(Object.entries(raw[field]).filter(([key]) => themeKeyMatches(themeToken(key), scheme)));
    const { applied } = checkThemePatch(patch, oldFonts, api.colors);
    theme[field] = applied;
    dropped += Object.keys(raw[field]).length - Object.keys(applied).length;
    for (const value of Object.values(applied)) {
      if (Array.isArray(value)) for (const entry of value) if ('file' in entry) usedFonts.add(entry.file);
    }
  }

  const processed = new Map<string, { file: string; range?: readonly [number, number] } | null>();
  let firstImage = false;
  let thumbnail: string | null = null;
  const seenImages = new Set<string>();
  dropped += Object.keys(raw.backgrounds).filter(area => !(THEME_BG_AREAS as readonly string[]).includes(area)).length;
  for (const slot of THEME_BG_AREAS) {
    if (!Object.hasOwn(raw.backgrounds, slot)) continue;
    const bg = raw.backgrounds[slot];
    if (!object(bg)) {
      dropped++;
      continue;
    }
    const imageName = bg.image;
    const named = imageName !== null && imageName !== undefined;
    const valid = typeof imageName === 'string' && themePackageRole('theme/images/' + imageName) === 'image';
    const action = packageBackground[Number(named) * 8 + Number(valid) * 4 + Number(slot === 'window') * 2 + Number(bg.video !== undefined)];
    if (action === '0') {
      const path = typeof imageName === 'string' && imageName ? 'theme/images/' + imageName : 'lairtheme.json/theme/backgrounds/' + slot + '/image';
      reject(path, 'bad-image');
      dropped++;
      continue;
    }
    const checked = checkBackgroundFields(bg, slot);
    if (!checked.ok) { dropped++; continue; }
    if (action === '1') { theme.backgrounds[slot] = checked.bg; continue; }
    const imageFile = imageName as string;
    theme.backgrounds[slot] = { ...checked.bg, image: imageFile };
    if (action === '3') {
      const video = readThemeWindowVideo(bg.video);
      if (!video) {
        reject('lairtheme.json/theme/backgrounds/window/video', 'bad-video');
        dropped++;
      } else {
        theme.backgrounds[slot] = { ...checked.bg, image: imageFile, video };
        if (await stageVideo(video)) refs.videos.add(video.file);
        else dropped++;
      }
    }
    if (seenImages.has(imageFile)) continue;
    seenImages.add(imageFile);
    const path = 'theme/images/' + imageFile;
    const asset = await get(path, THEME_LIMITS.imageSourceBytes);
    unpacked.delete(path);
    if (!asset) continue;
    if (!processed.has(asset.hash)) {
      const image = await process(asset.bytes, THEME_LIMITS.imageLongSideTheme, { thumbnail: !firstImage });
      await yieldToMain();
      const role = image.ok && themePackageRole('theme/images/' + image.name) === 'image';
      const paint = packageImage[Number(image.ok) * 8 + Number(role) * 4 + Number(image.ok && image.bytes.length > THEME_LIMITS.imageOutBytes) * 2 + Number(!firstImage)];
      if (image.ok && paint !== '0') {
        await put('images/' + image.name, image.bytes);
        if (paint === '1') {
          firstImage = true;
          thumbnail = image.thumbnail ?? null;
        }
        processed.set(asset.hash, { file: image.name, range: image.range });
      } else processed.set(asset.hash, null);
    }
    const image = processed.get(asset.hash);
    if (image) refs.images.set(imageFile, image);
    else reject(path, 'bad-image');
  }

  const testedFonts = new Map<string, FontImportResult>();
  const metadata = new Map<string, ThemeFontFile>();
  let fontBytes = 0;
  for (const id of usedFonts) {
    const path = 'theme/fonts/' + oldFonts[id].file;
    const item = raw.fonts[id] as Record<string, unknown>;
    const asset = await get(path, THEME_LIMITS.fontFileBytes);
    if (!asset) continue;
    const { license, source = '', notice } = item;
    const known = typeof license === 'string' && (THEME_FONT_LICENSES as readonly string[]).includes(license);
    const valid = (source === '' || isFontSource(source)) && (notice == null || isFontId(notice));
    const noticePath = 'theme/fonts/' + id + '.license.txt';
    const pinned = typeof notice === 'string';
    const legacy = notice === undefined && assets.has(noticePath);
    const policy = api.fontNote(known, license === 'user', !!source, valid, pinned, legacy);
    if (!policy) { reject(path, 'bad-license'); continue; }
    const note = policy >= 2 ? await getNotice(noticePath) : undefined;
    if (!api.noticeValid(policy, !!note?.text.trim(), note?.hash.slice(0, 16) ?? '', pinned ? notice : '')) {
      reject(noticePath, 'bad-notice');
      reject(path, 'bad-license');
      continue;
    }
    const nextId = asset.hash.slice(0, 16);
    const prior = metadata.get(nextId);
    const admission = packageFont[Number(!!prior) * 2 + Number(fontBytes + asset.bytes.length > THEME_LIMITS.themeFontsBytes)];
    if (admission === '0') {
      reject(path, 'too-large');
      continue;
    }
    let result = testedFonts.get(asset.hash);
    if (!result) {
      result = await importFont(asset.bytes, loads);
      testedFonts.set(asset.hash, result);
      await yieldToMain();
    }
    if (!result.ok) { reject(path, 'bad-font'); continue; }
    const font: ThemeFontFile = {
      file: nextId + '.' + result.kind, family: (result.info.family || nextId).slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''),
      weight: result.info.weight, style: result.info.italic ? 'italic' : 'normal',
      license: license as string, source: source as string, notice: note ? note.hash.slice(0, 16) : null,
    };
    const equal = prior?.file === font.file && prior.license === license && prior.source === source && prior.notice === font.notice;
    if (stagedAsset[Number(!!prior) * 2 + Number(equal)] === '0') {
      throw new PackageError('bad-integrity');
    }
    await put('fonts/' + font.file, asset.bytes, asset.hash);
    if (note) {
      const path = 'fonts/' + nextId + '.license.txt';
      await put(path, note.bytes, note.hash);
      noticeTexts.set(path, note.text);
    }
    if (admission === '1') fontBytes += asset.bytes.length;
    metadata.set(nextId, font);
    refs.fonts.set(id, { id: nextId, font });
  }

  if (raw.icons !== undefined) {
    const file = object(raw.icons) && typeof raw.icons.file === 'string' ? raw.icons.file : '';
    const path = 'theme/icons/' + file;
    const asset = themePackageRole(path) === 'icons' ? await get(path, THEME_LIMITS.iconPackBytes) : undefined;
    const parsed = asset && readPackageIconPack(json(asset.bytes));
    const part = packagePart[Number(!!asset) * 2 + Number(!!parsed)];
    if (part === '2' && parsed) {
      const { pack, originalNotices } = parsed;
      dropped += parsed.dropped;
      const sources: ThemeIconSource[] = [];
      const indexes = new Map<number, number>();
      for (const icon of Object.values(pack.icons)) {
        const original = icon.src;
        let index = indexes.get(original);
        if (index === undefined) {
          const source = pack.sources[original];
          const notice = originalNotices[original];
          if (notice && !refs.iconNotices.has(source.notice ?? '')) {
            const noticePath = 'theme/icons-notices/' + notice;
            const note = await getNotice(noticePath);
            const pick = packageNotice[Number(!!note) * 2 + Number(!!note?.hash.startsWith(notice.slice(0, -4)))];
            if (pick === '1') reject(noticePath, 'bad-notice');
            if (pick === '2' && note) {
              const newName = note.hash.slice(0, 16) + '.txt';
              const path = 'icons-notices/' + newName;
              await put(path, note.bytes, note.hash);
              noticeTexts.set(path, note.text);
              if (source.notice) refs.iconNotices.set(source.notice, newName);
            }
          }
          index = sources.length;
          indexes.set(original, index);
          sources.push(rewriteThemePackageIconSource(source, refs));
        }
        icon.src = index;
      }
      const count = Object.keys(pack.icons).length;
      const bytes = count ? encode({ ...pack, sources }) : undefined;
      const write = packageIcon[Number(!!count) * 2 + Number(!!bytes && bytes.length > THEME_LIMITS.iconPackBytes)];
      if (write === '1') reject(path, 'too-large');
      if (write === '2' && bytes) {
        const hash = (await fingerprint(bytes)).sha256;
        const newFile = hash.slice(0, 16) + '.json';
        await put('icons/' + newFile, bytes, hash);
        theme.icons = { file: newFile, count, sources };
      }
    } else if (part === '1') reject(path, 'bad-icons');
    if (!theme.icons) dropped++;
  }

  if (raw.scene !== undefined) {
    // Accept or discard the entire scene. Content must match the hash filename or the package is corrupt.
    const scene = readThemeScene(raw.scene, api.sceneProblem);
    let missing = false;
    for (const item of scene?.files ?? []) {
      const path = 'theme/scene/' + item.file;
      const asset = await get(path, THEME_SCENE_LIMITS.fileBytes);
      const step = packageScene[Number(!!asset) * 4 + Number(asset?.bytes.length === item.bytes) * 2
        + Number(!!asset && asset.hash.startsWith(item.file.slice(0, 16)))];
      if (step === '2') throw new PackageError('bad-integrity');
      if (step === '0') { missing = true; continue; }
      await put('scene/' + item.file, asset!.bytes, asset!.hash);
    }
    if (packageWhole[Number(!!scene) * 2 + Number(missing)] === '1') theme.scene = scene!;
    else dropped++;
  }

  const rewritten = rewriteThemePackageReferences(theme, refs);
  dropped += valueCount(theme) - valueCount(rewritten);
  dropped += manifest.unlisted;
  for (const [path, asset] of assets) {
    dropped += Number(packageLoss[Number(wanted.has(path)) * 2 + Number(!!asset.entry)]);
  }

  const final = parseThemeFile({
    ...rewritten, format: THEME_FILE_FORMAT, formatVersion: THEME_FORMAT_VERSION,
    id: 't-000000000000', revision: 1, updatedAt: '',
  }, undefined, api.colors, api.sceneProblem);
  const parsed = final.status === 'ok' ? final : null;
  const countMatches = !!parsed && !parsed.warnings.length && valueCount(parsed.value) === valueCount(rewritten);
  const same = countMatches && JSON.stringify(rewritten) === JSON.stringify(packageThemeOf(parsed.value));
  const settle = Number(!!parsed) * 8 + Number(!!parsed?.warnings.length) * 4 + Number(countMatches) * 2 + Number(same);
  if (packageCommit[settle] !== '1') throw new PackageError('bad-manifest');
  const images = new Set(Object.values(rewritten.backgrounds).flatMap(bg => bg?.image ? ['images/' + bg.image] : []));
  const live = new Set(images);
  if (rewritten.backgrounds.window?.video) live.add(rewritten.backgrounds.window.video.file);
  for (const [id, font] of Object.entries(rewritten.fonts)) {
    live.add('fonts/' + font.file);
    if (font.notice) live.add('fonts/' + id + '.license.txt');
  }
  if (rewritten.icons) {
    live.add('icons/' + rewritten.icons.file);
    for (const source of rewritten.icons.sources) if (source.notice) live.add('icons-notices/' + source.notice);
  }
  for (const item of rewritten.scene?.files ?? []) live.add('scene/' + item.file);
  let bytes = 0;
  for (const [path, item] of staged) {
    if (live.has(path)) bytes += item.size;
    else {
      await recheckDirectories(checked);
      const dead = join(directory, path);
      await checkDirectories(dirname(dead));
      await unlink(dead);
    }
  }
  const systemFontNames = new Set<string>();
  for (const map of [rewritten.values, rewritten.light, rewritten.dark]) {
    for (const value of Object.values(map)) {
      if (Array.isArray(value)) for (const entry of value) if ('local' in entry) systemFontNames.add(entry.local);
    }
  }
  const colors = (map: ThemeValueMap): ThemeValueMap => Object.fromEntries(
    Object.entries(map).filter(([key]) => themeToken(key)?.kind === 'color'),
  );
  return {
    theme: rewritten, name, colors: { light: colors(rewritten.light), dark: colors(rewritten.dark) },
    backgrounds: rewritten.backgrounds,
    assets: { images: images.size, fonts: Object.keys(rewritten.fonts).length, icons: rewritten.icons?.count ?? 0, bytes },
    licenses: rebuildThemePackageLicenses(rewritten).map(row => {
      const notice = row.notice?.slice('theme/'.length) ?? null;
      const noticeText = notice ? noticeTexts.get(notice) : undefined;
      return { ...row, notice, ...(noticeText !== undefined ? { noticeText } : {}) };
    }),
    dropped, missingAssets: issues,
    systemFontNames: [...systemFontNames], thumbnail,
  };
}

function readPackageIconPack(raw: unknown) {
  if (!object(raw) || !Array.isArray(raw.sources)) return null;
  const originalNotices: Array<string | undefined> = [];
  // The package accepts full hashes while the store only accepts 16-character names.
  const sources = raw.sources.map((source: unknown, index) => {
    const notice = object(source) && typeof source.notice === 'string' ? source.notice : undefined;
    originalNotices.push(notice);
    if (!notice || themePackageRole('theme/icons-notices/' + notice) !== 'icon-notice') return source;
    return { ...source as object, notice: index.toString(16).padStart(16, '0') + '.txt' };
  });
  requireAssets();
  const result = readIconPack({ ...raw, sources }, iconPathReader(false));
  return result && { ...result, originalNotices };
}

function packageThemeOf(theme: ThemeFile): ThemePackageTheme {
  const { name, values, light, dark, backgrounds, fonts, icons, scene } = theme;
  return { name, values, light, dark, backgrounds, fonts, ...(icons ? { icons } : {}), ...(scene ? { scene } : {}) };
}

export type ThemePackageOwner = string | number;
type Stage = { owner: ThemePackageOwner; expires: number; directory: string; checked: CheckedDirectories; theme: ThemePackageTheme; committed?: Promise<ThemePackageImportResult> };

export function createThemePackage(deps: ThemePackageDeps) {
  const root = join(deps.dataRoot, 'themes-import-staging');
  const stages = new Map<string, Stage>();
  const inUse = new Set<string>();
  const inspections = new Map<ThemePackageOwner, Set<string>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let orphanExpiry = Infinity;
  let stopped = false;

  function stop(): void {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
  }
  app?.once('will-quit', stop);

  function scheduleExpiry(): void {
    clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    let earliest = orphanExpiry;
    for (const [id, stage] of stages) {
      if (!inUse.has(id)) earliest = Math.min(earliest, stage.expires);
    }
    if (!Number.isFinite(earliest)) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sweepExpiredStaging().catch(() => undefined);
    }, Math.max(0, earliest - Date.now()));
    timer.unref();
  }

  async function expirePreviews(): Promise<void> {
    const now = Date.now();
    const removals: Promise<void>[] = [];
    for (const [id, stage] of stages) {
      const action = stageAction[32 + Number(stage.expires <= now) * 4 + Number(inUse.has(id)) * 2 + Number(!!stage.committed)];
      if (action === '0') continue;
      stages.delete(id);
      if (action === '3') removals.push(removePackageDirectory(stage.checked));
    }
    await Promise.all(removals);
  }

  async function sweepExpiredStaging(): Promise<void> {
    if (orphanExpiry <= Date.now()) orphanExpiry = Infinity;
    try {
      await expirePreviews();
      const checked = await checkDirectories(root).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!checked) return;
      const dirs = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const orphan = (name: string, fresh: boolean): string => packageOrphan[
        Number(stages.has(name)) * 4 + Number(inUse.has(name)) * 2 + Number(fresh)];
      for (const dir of dirs) {
        if (!dir.isDirectory() || !/^(?:export-[a-zA-Z0-9]{6}|[0-9a-f-]{36})$/.test(dir.name) ||
          orphan(dir.name, false) === '0') continue;
        const candidate = await checkDirectories(join(root, dir.name)).catch(() => null);
        if (!candidate) continue;
        const info = candidate[candidate.length - 1].info;
        const expires = Number(info.mtimeMs) + THEME_PACKAGE.stagingMs;
        const action = orphan(dir.name, expires > Date.now());
        if (action === '0') continue;
        if (action === '1') {
          orphanExpiry = Math.min(orphanExpiry, expires);
          continue;
        }
        await recheckDirectories(checked);
        await removePackageDirectory(candidate);
      }
    } finally {
      scheduleExpiry();
    }
  }

  async function inspectPackage(path: string, owner: ThemePackageOwner, options?: { noFollow?: boolean }): Promise<InspectResult> {
    const packageId = randomUUID();
    const directory = join(root, packageId);
    let file: FileHandle | undefined;
    let checked: CheckedDirectories | undefined;
    const pending = inspections.get(owner) ?? new Set<string>();
    inspections.set(owner, pending);
    pending.add(packageId);
    try {
      await sweepExpiredStaging();
      const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (options?.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0);
      file = await open(path, flags);
      const info = await file.stat();
      if (!info.isFile()) return { ok: false, code: 'bad-zip' };
      const current = file;
      const api = requireAssets();
      const zip = await readThemeZip(info.size, (offset, bytes) => readRange(current, offset, bytes), api);
      if (!zip.ok) return zip;
      const entry = zip.value.find(item => item.role === 'manifest');
      if (!entry) return { ok: false, code: 'bad-manifest' };
      const manifest = readThemePackageManifest(json((await unpack(file, entry, THEME_PACKAGE.manifestBytes)).bytes), zip.value, api.packageRows);
      if (!manifest.ok) return manifest;
      inUse.add(packageId);
      await checkDirectories(root, true);
      await mkdir(directory, { mode: 0o700 });
      checked = await checkDirectories(directory);
      const { theme, ...preview } = await validateAssets(file, manifest.value, directory, checked, deps.process, deps.loads, deps.renderVideo);
      if (packageInspect[Number(pending.has(packageId)) * 2 + Number(stopped)] !== '1') return { ok: false, code: 'unavailable' };
      await recheckDirectories(checked);
      const readyAt = new Date();
      await utimes(directory, readyAt, readyAt);
      if (packageInspect[Number(pending.has(packageId)) * 2 + Number(stopped)] !== '1') return { ok: false, code: 'unavailable' };
      stages.set(packageId, { directory, checked, theme, owner, expires: readyAt.getTime() + THEME_PACKAGE.stagingMs });
      return { ok: true, preview: { packageId, ...preview } };
    } catch (error) {
      return { ok: false, code: failureCode(error) };
    } finally {
      if (file !== undefined) await file.close().catch(() => {});
      if (checked && !stages.has(packageId)) await removePackageDirectory(checked);
      pending.delete(packageId);
      if (!pending.size && inspections.get(owner) === pending) inspections.delete(owner);
      inUse.delete(packageId);
      if (stages.has(packageId)) scheduleExpiry();
    }
  }

  function commitImports(items: readonly { packageId: string; name?: string }[], owner: ThemePackageOwner): Promise<ThemePackageImportResult[]> {
    const batch: Array<{ stage: Stage; input: StagedThemeImport }> = [];
    const unavailable: ThemePackageImportResult = { ok: false, code: 'unavailable' };
    const internal: ThemePackageImportResult = { ok: false, code: 'internal' };
    const results = Promise.resolve().then(async () => {
      if (!batch.length) return [];
      const accepted: StagedThemeImport[] = [];
      const indexes = new Map<Stage, number>();
      for (const { stage, input } of batch) {
        try {
          await recheckDirectories(stage.checked);
          indexes.set(stage, accepted.length);
          accepted.push(input);
        } catch { /* The staged directory changed after inspection. */ }
      }
      let committed: ThemePackageImportResult[] = [];
      try {
        if (accepted.length && deps.importThemes) committed = await deps.importThemes(accepted);
        else for (const input of accepted) {
          committed.push(await deps.importTheme(input).catch(() => internal));
        }
      } catch { /* The store could not complete the batch. */ }
      return batch.map(({ stage }) => committed[indexes.get(stage) ?? -1] ?? internal);
    });
    const replies = items.map(({ packageId, name }) => {
      const stage = stages.get(packageId);
      if (!stage) return unavailable;
      const action = stageAction[Number(stage.owner === owner) * 8 + Number(stage.expires <= Date.now()) * 4
        + Number(inUse.has(packageId)) * 2 + Number(!!stage.committed)];
      if (action === '0') return unavailable;
      if (action === '1') return stage.committed!;
      inUse.add(packageId);
      const index = batch.length;
      batch.push({ stage, input: {
        directory: stage.directory, checkedDirectories: stage.checked, theme: { ...stage.theme, name: name ?? stage.theme.name },
      } });
      stage.committed = results.then(all => all[index]).finally(async () => {
        await removePackageDirectory(stage.checked);
        stage.expires = Date.now() + THEME_PACKAGE.stagingMs;
        inUse.delete(packageId);
        scheduleExpiry();
      });
      return stage.committed;
    });
    void expirePreviews();
    scheduleExpiry();
    return Promise.all(replies);
  }

  async function commitImport(packageId: string, owner: ThemePackageOwner, name?: string): Promise<ThemePackageImportResult> {
    return (await commitImports([{ packageId, name }], owner))[0];
  }

  async function discardImport(packageId: string, owner: ThemePackageOwner): Promise<void> {
    const stage = stages.get(packageId);
    if (!stage || stageAction[16 + Number(stage.owner === owner) * 8 + Number(!!stage.committed)] !== '3') return;
    stages.delete(packageId);
    scheduleExpiry();
    await removePackageDirectory(stage.checked);
  }

  async function discardOwner(owner: ThemePackageOwner): Promise<void> {
    inspections.get(owner)?.clear();
    inspections.delete(owner);
    await Promise.all([...stages.keys()].map(id => discardImport(id, owner)));
  }

  async function exportTheme(themeId: string, outPath: string, options?: { exclusive?: boolean; target?: SaveTarget }): Promise<{ ok: true } | ThemeExportFailure> {
    let directory: string | undefined;
    let temp: string | undefined;
    let pending: Awaited<ReturnType<typeof openPending>> | undefined;
    let checked: CheckedDirectories | undefined;
    const sources = new Map<string, FileHandle>();
    try {
      await checkDirectories(root, true);
      directory = await mkdtemp(join(root, 'export-'));
      const key = directory.slice(root.length + 1);
      inUse.add(key);
      checked = await checkDirectories(directory);
      const snapshot = await deps.copyThemeForExport(themeId, directory);
      if (!snapshot.ok) return snapshot;
      const theme = packageThemeOf(snapshot.theme);
      const files: Array<ThemePackageFileRow & { crc: number; relative: string }> = [];
      const api = requireAssets();
      for (const relative of snapshot.paths) {
        const path = 'theme/' + relative;
        const { handle: input, size } = await openPackageFile(join(directory, relative), checked);
        sources.set(relative, input);
        if (size > THEME_PACKAGE.inputBytes) return { ok: false, code: 'too-large' };
        const hash = new api.Sha256();
        let crc = 0;
        let bytes = 0;
        for await (const chunk of input.createReadStream({ highWaterMark: THEME_PACKAGE.chunkBytes, autoClose: false, start: 0 })) {
          hash.update(chunk);
          crc = crc32(chunk, crc);
          bytes += chunk.length;
        }
        files.push({ path, bytes, crc, sha256: hash.finish(), relative });
      }
      // Older theme files inferred font notices from the presence of the notice file.
      theme.fonts = { ...theme.fonts };
      for (const [id, font] of Object.entries(theme.fonts)) {
        if (font.notice !== undefined) continue;
        const notice = files.find(file => file.relative === 'fonts/' + id + '.license.txt');
        theme.fonts[id] = { ...font, notice: notice ? notice.sha256.slice(0, 16) : null };
      }
      const manifest = encode({
        format: THEME_PACKAGE.format, formatVersion: THEME_PACKAGE.version,
        generator: { app: 'Lair', version: deps.appVersion }, createdAt: new Date().toISOString(),
        theme: { ...theme, themeFormatVersion: snapshot.theme.formatVersion },
        files: files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
        licenses: rebuildThemePackageLicenses(theme),
      });
      if (manifest.length > THEME_PACKAGE.manifestBytes) return { ok: false, code: 'too-large' };
      const zip = buildThemeZip([{ path: THEME_PACKAGE.manifest, bytes: manifest.length, crc: crc32(manifest) }, ...files], api.themeHeaders);
      if (!zip.ok) return zip;
      const target = join(dirname(outPath), '.lairtheme-' + randomUUID());
      if (options?.target) pending = await openPending(outPath, options.target);
      const out = pending?.handle ?? await open(target, 'wx', 0o600);
      if (!pending) temp = target;
      try {
        await out.writeFile(zip.value.local[0]);
        await out.writeFile(manifest);
        for (const [index, file] of files.entries()) {
          await out.writeFile(zip.value.local[index + 1]);
          const source = sources.get(file.relative);
          if (!source) throw new PackageError('internal');
          for await (const chunk of source.createReadStream({ highWaterMark: THEME_PACKAGE.chunkBytes, autoClose: false, start: 0 })) {
            await out.writeFile(chunk);
          }
        }
        await out.writeFile(zip.value.tail);
      } finally { if (!pending) await out.close(); }
      if (pending && options?.target) await commitPending(pending, (await out.stat()).size, options.target);
      else if (options?.exclusive) await link(target, outPath);
      else {
        await rename(target, outPath);
        temp = undefined;
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: themeExportErrorCode(error) };
    } finally {
      await Promise.allSettled([...sources.values()].map(source => source.close()));
      if (pending) await abandonPending(pending);
      if (temp) await unlink(temp).catch(() => {});
      if (directory) {
        if (checked) await removePackageDirectory(checked);
        inUse.delete(directory.slice(root.length + 1));
      }
    }
  }

  return { exportTheme, inspectPackage, commitImport, commitImports, discardImport, discardOwner, sweepExpiredStaging };
}
