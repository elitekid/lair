import { THEME_PACKAGE } from '../../shared/theme-catalog';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync } from 'node:fs';
import { lstat, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { hostname } from 'node:os';
import * as v from 'valibot';
import type { TransferBlob, TransferExportResult, TransferFolderExcluded, TransferFolderScan, TransferSelection, TransferSource } from '../../shared/requests/transfer';
import type { TransferManifest, TransferMcpServer, TransferPaneSet, TransferSession } from '../../shared/requests/transfer-package';
import { TRANSFER_PACKAGE_MAX_BYTES as MAX_BYTES, TRANSFER_PACKAGE_VERSION } from '../../shared/requests/transfer';
import { BOARD_FILE_VARIANTS } from '../../shared/board-video';
import type { SessionStore } from '../store';
import { linkNew } from '../link-new';
import { validateFolder, writeFolderBlobs, writeFolderPackage } from './folder';
import { validateMcp } from './mcp';
import { checkPaneSets, checkSessions, ID, manifestSchema, sessionBlobName, SKILL_ENTRIES_MAX } from './schema';
import { type ExportStop, checkPackage, exportSkillsNative, packageNative, SMALL_PACKAGE, writeCollectedNative, writePackageNative } from './native';
import { skillSources, validateSkills, type TransferSkillDeps } from './skills';

const MAGIC = 'LAIRPKG1';
export { MAX_BYTES };
const MAX_HEADER = 64 * 1024 * 1024;
export const KEEP_MS = 24 * 60 * 60 * 1000;
export function safeId(id: string): string {
  if (!ID.test(id)) throw new Error('transfer-invalid-id');
  return id;
}
export function directory(parent: string, name: string): string {
  const path = join(parent, safeId(name));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  // lstat does not follow, so a link is not a directory here.
  if (!lstatSync(path).isDirectory()) throw new Error('transfer-invalid-directory');
  return path;
}
export async function ensureDirectory(parent: string, name: string): Promise<string> {
  const path = join(parent, safeId(name));
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error('transfer-invalid-directory');
  return path;
}
export function packagePath(root: string, side: 'in' | 'out', id: string): string {
  return join(directory(directory(root, 'transfer'), side), safeId(id));
}
function openRegular(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  if (!fstatSync(fd).isFile()) { closeSync(fd); throw new Error('transfer-invalid-file'); }
  return fd;
}
function readExact(fd: number, bytes: number, position: number): Buffer {
  const buffer = Buffer.alloc(bytes);
  let done = 0;
  while (done < bytes) {
    const got = readSync(fd, buffer, done, bytes - done, position + done);
    if (!got) throw new Error('missing-file');
    done += got;
  }
  return buffer;
}
async function readIdentityFile<T>(path: string): Promise<T | undefined> {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!fd) return undefined;
  try {
    if (!(await fd.stat()).isFile()) throw new Error('transfer-invalid-file');
    return JSON.parse(await fd.readFile('utf8')) as T;
  } finally {
    await fd.close();
  }
}

export async function sourceOf(root: string): Promise<TransferSource> {
  const transfer = await ensureDirectory(root, 'transfer');
  const identityPath = join(transfer, 'computer.json');
  type Identity = Pick<TransferSource, 'computerId' | 'computerName'>;
  let identity = await readIdentityFile<Identity>(identityPath);
  if (identity === undefined) {
    // Prefer existing desktop and server installation IDs. Omit login and device keys.
    for (const path of [join(root, 'remote', 'settings.json'), join(root, 'serverconfig.json')]) {
      const setting = await readIdentityFile<{ hostId?: string; hostName?: string }>(path);
      if (setting?.hostId && ID.test(setting.hostId)) {
        identity = { computerId: setting.hostId, computerName: setting.hostName || hostname() };
        break;
      }
    }
    identity ??= { computerId: randomUUID(), computerName: hostname().replace(/\.local$/, '') };
    const temporary = join(transfer, 'computer-' + randomUUID() + '.part');
    try {
      await writeFile(temporary, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
      await linkNew(temporary, identityPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      identity = await readIdentityFile<Identity>(identityPath);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  if (!identity || typeof identity.computerName !== 'string') throw new Error('transfer-invalid-identity');
  safeId(identity.computerId);
  return { ...identity, sentAt: Date.now(), appVersion: process.env.LAIR_NEXT_APP_VERSION ?? '' };
}
type ExportStore = Pick<SessionStore, 'directory' | 'readNote' | 'listNotes' | 'boardRead'>;
/**
 * Stream folder packages asynchronously up to 2 GiB. On overflow return scan with empty packageId without creating a package.
 * Return a value because remote lair:request loses error structure. The coordinator interprets scan as too-large.
 */
export function exportFolderPackage(store: Pick<SessionStore, 'directory'>, selection: Extract<TransferSelection, { kind: 'folder' }>, workRoot: string, stop?: ExportStop): Promise<TransferExportResult & { scan?: TransferFolderScan }> {
  return untilAbort(stop, writeFolderExport(store, selection, workRoot, stop));
}
// Built once: capturing a stack while the abort is being answered is most of what the answer costs.
const CANCELLED = new Error('cancelled');
/** Reject as soon as the export is stopped, whatever step the task is in. The task sees the same stop and cleans up itself. */
function untilAbort<T>(stopper: ExportStop | undefined, task: Promise<T>): Promise<T> {
  if (!stopper) return task;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(CANCELLED);
    const unheard = stopper.onAbort(stop);
    void task.then(resolve, reject).finally(unheard);
    if (stopper.aborted) stop();
  });
}
async function writeFolderExport(store: Pick<SessionStore, 'directory'>, selection: Extract<TransferSelection, { kind: 'folder' }>, workRoot: string, stop?: ExportStop): Promise<TransferExportResult & { scan?: TransferFolderScan }> {
  const manifest = { format: 'lair-transfer', version: TRANSFER_PACKAGE_VERSION, kind: 'folder', source: await sourceOf(store.directory) };
  if (stop?.aborted) throw new Error('cancelled');
  const packageId = randomUUID();
  const path = packagePath(store.directory, 'out', packageId);
  const staging = `${path}.part`;
  let written: Awaited<ReturnType<typeof writeFolderPackage>>;
  try {
    written = await writeFolderPackage(workRoot, selection.path, { git: selection.git, include: selection.include, limitBytes: MAX_BYTES, stop }, staging, JSON.stringify(manifest).slice(0, -1), MAX_HEADER);
    if (written.bytes && stop?.aborted) throw new Error('cancelled');
  } catch (error) {
    await rm(staging, { force: true }).catch(() => {});
    throw error;
  }
  const { bytes, itemCount, scan } = written;
  if (!bytes) return { packageId: '', bytes: 0, itemCount: 0, scan };
  await rename(staging, path);
  // An abort during the rename was already answered as cancelled, so the package must not stay.
  if (stop?.aborted) { await rm(path, { force: true }); throw new Error('cancelled'); }
  return { packageId, bytes, itemCount };
}
/**
 * Stream skills like folders. Require real directories containing SKILL.md and throw 'transfer-too-large' above 2 GiB total.
 * The native call fills file sha256 values and each skill's content hash into the fixed-length header.
 */
export async function exportSkillsPackage(store: Pick<SessionStore, 'directory'>, selection: Extract<TransferSelection, { kind: 'skills' }>, deps: Pick<TransferSkillDeps, 'projects'>): Promise<TransferExportResult> {
  const sources = await skillSources(deps, selection);
  const manifest = { format: 'lair-transfer', version: TRANSFER_PACKAGE_VERSION, kind: 'skills', source: await sourceOf(store.directory) };
  const packageId = randomUUID();
  const path = packagePath(store.directory, 'out', packageId);
  const staging = `${path}.part`;
  let written: Awaited<ReturnType<typeof exportSkillsNative>>;
  try { written = await exportSkillsNative(sources, staging, JSON.stringify(manifest).slice(0, -1), MAX_HEADER, MAX_BYTES, SKILL_ENTRIES_MAX); }
  catch (error) { await rm(staging, { force: true }); throw error; }
  await rename(staging, path);
  return { packageId, bytes: written.bytes, itemCount: written.items };
}
/** Session package from collectSessions in sessions.ts. files holds blob names and paths to physical copies under app data. */
export interface CollectedSessions { sessions: TransferSession[]; files: Array<{ name: string; path: string }> }
/** Pane sets and their referenced sessions from collectPaneSets in pane-sets.ts. */
export interface CollectedPaneSets extends CollectedSessions { paneSets: TransferPaneSet[] }
export async function exportPackage(store: ExportStore, selection: Exclude<TransferSelection, { kind: 'folder' | 'skills' | 'themes' }>,
  collectSessions?: (selection: Extract<TransferSelection, { kind: 'sessions' }>) => CollectedSessions,
  collectMcp?: (selection: Extract<TransferSelection, { kind: 'mcp' }>) => { servers: TransferMcpServer[]; needsValue: string[]; excluded?: TransferFolderExcluded[] },
  collectPaneSets?: (selection: Extract<TransferSelection, { kind: 'pane-sets' }>) => CollectedPaneSets): Promise<TransferExportResult> {
  const manifest: TransferManifest = { format: 'lair-transfer', version: TRANSFER_PACKAGE_VERSION, kind: selection.kind,
    source: await sourceOf(store.directory), blobs: [], needsValue: [] };
  let files: CollectedSessions['files'] = [];
  if (selection.kind === 'notes') {
    const ids = selection.ids === 'all' ? store.listNotes().map(note => note.id) : [...new Set(selection.ids)];
    manifest.notes = ids.map(id => {
      const note = store.readNote(id);
      if (!note) throw new Error('transfer-missing-note');
      return { sourceId: note.id, title: note.title, body: note.body, createdAt: note.createdAt, updatedAt: note.updatedAt };
    });
  } else if (selection.kind === 'sessions' || selection.kind === 'pane-sets') {
    const collected = selection.kind === 'sessions' ? collectSessions?.(selection) : collectPaneSets?.(selection);
    if (!collected) throw new Error('transfer-unsupported');
    manifest.sessions = collected.sessions;
    if (selection.kind === 'pane-sets') manifest.paneSets = (collected as CollectedPaneSets).paneSets;
    files = collected.files;
  } else if (selection.kind === 'mcp') {
    if (!collectMcp) throw new Error('transfer-unsupported');
    const collected = collectMcp(selection);
    manifest.mcp = collected.servers;
    manifest.needsValue = collected.needsValue;
    if (collected.excluded?.length) manifest.excluded = collected.excluded;
  } else if (selection.kind === 'boards') {
    const board = store.boardRead(selection.boardId);
    if (!board) throw new Error('transfer-missing-board');
    if (selection.cardIds?.some(id => !board.cards.some(card => card.id === id))) throw new Error('transfer-missing-card');
    const cards = board.cards.filter(card => !selection.cardIds || selection.cardIds.includes(card.id)).map(card => {
      const names: string[] = [];
      if (card.kind !== 'text') {
        const folder = directory(directory(store.directory, 'boards'), card.id);
        const variants = card.kind === 'image' ? ['original', ...(card.hasThumb ? ['thumb'] : [])]
          : ['thumb', card.clip?.mime === 'video/mp4' ? 'clip-mp4' : 'clip-webm', ...(card.clip?.frames.map((_, i) => `frame-${i}`) ?? [])];
        for (const variant of variants) {
          const suffix = BOARD_FILE_VARIANTS[variant as keyof typeof BOARD_FILE_VARIANTS].suffix;
          const name = `${card.id}/${card.version}-${suffix}`;
          const path = join(folder, basename(name));
          files.push({ path, name });
          names.push(name);
        }
      }
      return { sourceId: card.id, kind: card.kind, x: card.x, y: card.y, w: card.w, h: card.h, z: card.z,
        text: card.text, version: card.version, pxW: card.pxW, pxH: card.pxH, bytes: card.bytes,
        hasThumb: card.hasThumb, source: card.source, createdAt: card.createdAt, updatedAt: card.updatedAt, clip: card.clip, files: names };
    });
    manifest.boards = [{ sourceId: board.id, name: board.name, whole: selection.cardIds === undefined, cards }];
  } else throw new Error('transfer-unsupported');
  return writePackage(store.directory, randomUUID(), manifest, files);
}

export async function exportThemesPackage(root: string, packageId: string, destination: string, themes: string[], paths: string[]): Promise<TransferExportResult> {
  let offset = 0;
  const files = [];
  for (const [index, id] of themes.entries()) {
    const abs = paths[index];
    const bytes = (await stat(abs)).size;
    if (bytes < 1) throw new Error('transfer-invalid-theme');
    if (bytes > THEME_PACKAGE.inputBytes) throw Object.assign(new Error('transfer-too-large'), { code: 'too-large' });
    const blob = { name: safeId(id) + '.lairtheme', offset, bytes, sha256: '0'.repeat(64) };
    files.push({ abs, blob });
    offset += bytes;
  }
  const manifest: TransferManifest = { format: 'lair-transfer', version: TRANSFER_PACKAGE_VERSION, kind: 'themes',
    source: await sourceOf(root), themes, blobs: files.map(file => file.blob), needsValue: [] };
  const header = Buffer.from(JSON.stringify(manifest));
  const prefix = Buffer.alloc(12);
  prefix.write(MAGIC);
  prefix.writeUInt32BE(header.length, 8);
  const head = 12 + header.length;
  if (head - 12 > THEME_PACKAGE.manifestBytes || head + offset > MAX_BYTES) {
    throw Object.assign(new Error('transfer-too-large'), { code: 'too-large' });
  }
  const staging = destination + '.part';
  try {
    await writeFolderBlobs(staging, files, Buffer.concat([prefix, header]));
    await rename(staging, destination);
  } finally { await rm(staging, { force: true }); }
  return { packageId, bytes: head + offset, itemCount: themes.length };
}

/** Older theme packages in shared paths lack registered ownership. Read only the fixed header to block shared access. */
export async function isLegacyThemeTransfer(path: string): Promise<boolean> {
  const result = await packageNative().tfLegacyTheme(path);
  checkPackage(result);
  return result.legacy;
}

export async function openThemesPackage(file: string) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const read = async (bytes: number, position: number) => {
    const buffer = Buffer.alloc(bytes);
    for (let done = 0; done < bytes;) {
      const { bytesRead } = await fd.read(buffer, done, bytes - done, position + done);
      if (!bytesRead) throw new Error('missing-file');
      done += bytesRead;
    }
    return buffer;
  };
  try {
    const info = await fd.stat();
    const { size } = info;
    if (!info.isFile() || size < 12 || size > MAX_BYTES) throw new Error('transfer-invalid-size');
    const prefix = await read(12, 0);
    const length = prefix.readUInt32BE(8);
    if (prefix.subarray(0, 8).toString() !== MAGIC || length > THEME_PACKAGE.manifestBytes || length + 12 > size) {
      throw new Error('transfer-invalid-header');
    }
    const manifest = parseManifest(await read(length, 12), size, length);
    if (manifest.kind !== 'themes') throw new Error('transfer-invalid-kind');
    return { manifest, size, close: () => fd.close(), async extract(blob: TransferBlob, destination: string) {
      const output = await open(destination, 'wx', 0o600);
      const hash = createHash('sha256');
      try {
        for (let done = 0; done < blob.bytes;) {
          const chunk = await read(Math.min(THEME_PACKAGE.chunkBytes, blob.bytes - done), 12 + length + blob.offset + done);
          hash.update(chunk);
          await output.writeFile(chunk);
          done += chunk.length;
        }
        if (hash.digest('hex') !== blob.sha256) throw new Error('hash-mismatch');
      } finally { await output.close(); }
    } };
  } catch (error) { await fd.close(); throw error; }
}

async function writePackage(root: string, packageId: string, manifest: TransferManifest, files: CollectedSessions['files']): Promise<TransferExportResult> {
  const api = packageNative();
  const paths = files.map(file => file.path);
  // A package without files, such as a notes export, has nothing to hash.
  const hashed = !paths.length ? { code: 0, why: { call: '', at: '' }, total: 0, blobs: [] }
    : paths.length <= SMALL_PACKAGE.files ? api.tfHashSmall(paths, SMALL_PACKAGE.bytes) : undefined;
  const path = packagePath(root, 'out', packageId);
  const result = (bytes: number): TransferExportResult => ({ packageId, bytes, itemCount: manifest.themes?.length ?? manifest.notes?.length ?? manifest.paneSets?.length ?? manifest.sessions?.length ?? manifest.mcp?.length ?? manifest.boards?.reduce((n, board) => n + board.cards.length, 0) ?? 0,
    ...(manifest.excluded?.length ? { excluded: manifest.excluded } : {}) });
  // Above the small limits (-6) one call on the thread pool sizes, hashes and writes, reading each file once.
  if (!hashed || hashed.code === -6) {
    // The blob list is empty here. The first raw match is that property: quotes inside a JSON string are escaped.
    const header = Buffer.from(JSON.stringify(manifest));
    const written = await writeCollectedNative(path, header, header.indexOf('"blobs":[]') + '"blobs":['.length, paths, files.map(file => file.name), MAX_HEADER, MAX_BYTES);
    checkPackage(written, path);
    return result(written.bytes);
  }
  checkPackage(hashed);
  const offset = hashed.total;
  // Keep the sender's JSON property order and number/string encoding on disk.
  manifest.blobs = hashed.blobs.map(({ offset, bytes, sha256 }, index) => ({ name: files[index].name, offset, bytes, sha256 }));
  const header = Buffer.from(JSON.stringify(manifest));
  if (header.length > MAX_HEADER || 12 + header.length + offset > MAX_BYTES) throw new Error('transfer-too-large');
  const written = header.length <= SMALL_PACKAGE.bytes ? api.tfWriteSmall(path, header, paths, manifest.blobs)
    : await writePackageNative(path, header, paths, manifest.blobs);
  if (written) checkPackage(written, path);
  return result(12 + header.length + offset);
}

function parseManifest(header: Buffer, size: number, length: number): TransferManifest {
  const manifest = v.parse(manifestSchema, JSON.parse(header.toString('utf8'))) as unknown as TransferManifest;
  // Reject fields belonging to other package kinds. Pane set packages include both sets and their referenced sessions.
  const keys = ['notes', 'boards', 'sessions', 'paneSets', 'folder', 'skills', 'mcp', 'themes'] as const;
  type Key = typeof keys[number];
  const held = (key: Key): boolean => key === 'folder' ? Boolean(manifest.folder) : key === 'paneSets' ? Boolean(manifest.paneSets) : Boolean(manifest[key]?.length);
  const only = (...allowed: Key[]): boolean => keys.every(other => allowed.includes(other) || !held(other));
  const kindOk = manifest.kind === 'folder' ? Boolean(manifest.folder) && only('folder')
    : manifest.folder ? false : manifest.kind === 'notes' ? Boolean(manifest.notes) && only('notes') && !manifest.blobs.length
    : manifest.kind === 'boards' ? manifest.boards?.length === 1 && only('boards')
    : manifest.kind === 'skills' ? Boolean(manifest.skills?.length) && only('skills')
    : manifest.kind === 'mcp' ? Boolean(manifest.mcp?.length) && only('mcp') && !manifest.blobs.length
    : manifest.kind === 'themes' ? Boolean(manifest.themes?.length) && only('themes')
    : manifest.kind === 'sessions' ? Boolean(manifest.sessions) && only('sessions')
      : Boolean(manifest.sessions) && Boolean(manifest.paneSets) && only('sessions', 'paneSets');
  if (!kindOk) throw new Error('transfer-invalid-kind');
  const names = new Set<string>();
  let end = 0;
  for (const blob of manifest.blobs) {
    if (names.has(blob.name) || blob.offset !== end || blob.bytes > size - 12 - length - end
      || (manifest.kind === 'sessions' || manifest.kind === 'pane-sets') !== sessionBlobName(blob.name)) throw new Error('transfer-invalid-blob');
    names.add(blob.name);
    end += blob.bytes;
  }
  if (12 + length + end !== size) throw new Error('transfer-invalid-size');
  const ids = new Set<string>();
  for (const item of [...(manifest.notes ?? []), ...(manifest.boards?.[0]?.cards ?? [])]) {
    if (ids.has(item.sourceId.toLowerCase())) throw new Error('transfer-duplicate-item');
    ids.add(item.sourceId.toLowerCase());
    if ('files' in item && item.files.some(name => !name.startsWith(`${item.sourceId}/`) || !name.startsWith(`${item.sourceId}/${item.version}-`))) throw new Error('transfer-invalid-file');
  }
  if (manifest.themes) {
    if (new Set(manifest.themes.map(id => id.toLowerCase())).size !== manifest.themes.length ||
      manifest.themes.length !== manifest.blobs.length ||
      manifest.themes.some(id => !names.has(`${id}.lairtheme`)) ||
      manifest.blobs.some(blob => blob.bytes < 1 || blob.bytes > THEME_PACKAGE.inputBytes)) throw new Error('transfer-invalid-theme');
  }
  if (manifest.kind === 'folder') validateFolder(manifest.folder!, manifest.blobs);
  if (manifest.sessions) checkSessions(manifest.sessions, manifest.blobs);
  if (manifest.kind === 'skills') validateSkills(manifest.skills!, manifest.blobs);
  if (manifest.kind === 'mcp') validateMcp(manifest.mcp!);
  if (manifest.paneSets) checkPaneSets(manifest.paneSets);
  return manifest;
}

export function openPackage(root: string, packageId: string, side: 'in' | 'out' = 'in') {
  const file = packagePath(root, side, packageId);
  const fd = openRegular(file);
  try {
    const size = fstatSync(fd).size;
    if (size < 12 || size > MAX_BYTES) throw new Error('transfer-invalid-size');
    const prefix = readExact(fd, 12, 0);
    const length = prefix.readUInt32BE(8);
    if (prefix.subarray(0, 8).toString() !== MAGIC || length > MAX_HEADER || length + 12 > size) throw new Error('transfer-invalid-header');
    // schema.ts checks only turn and delegation fields the receiver relies on. The records.ts allowlist filters remaining fields during import.
    const manifest = parseManifest(readExact(fd, length, 12), size, length);
    // folder.ts reads folder packages asynchronously via file/blobStart. Only notes, boards and sessions use stage and extract.
    // Before import, stage yields while extracting and verifying all blobs. During synchronous import extract only moves staged files so other requests cannot interleave.
    let staged: string | null = null;
    const outcome = new Map<string, string>();
    return { manifest, size, file, blobStart: 12 + length,
      close: () => { closeSync(fd); if (staged) rmSync(staged, { recursive: true, force: true }); },
      async stage(): Promise<void> {
        const stagingName = manifest.kind === 'themes' ? 'theme-staging' : 'staging';
        const folder = directory(directory(directory(root, 'transfer'), stagingName), randomUUID());
        staged = folder;
        const api = packageNative();
        const small = manifest.blobs.length <= SMALL_PACKAGE.files && manifest.blobs.reduce((sum, blob) => sum + blob.bytes, 0) <= SMALL_PACKAGE.bytes;
        // Yield first so converting many blobs does not join the caller's turn that parsed the header.
        if (!small) await new Promise<void>(resolve => setImmediate(resolve));
        const result = small ? api.tfStageSmall(file, 12 + length, manifest.blobs, folder) : await api.tfStagePackage(file, 12 + length, manifest.blobs, folder);
        for (const [index, code] of result.outcomes.entries()) {
          outcome.set(manifest.blobs[index].name, code === -2 ? 'hash-mismatch' : code === -1 ? 'missing-file' : join(folder, String(index)));
        }
        checkPackage(result);
      },
      extract(name: string, destination: string): void {
        const path = outcome.get(name);
        if (path === 'hash-mismatch') throw new Error('hash-mismatch');
        if (!path || path === 'missing-file' || !existsSync(path) || existsSync(destination)) throw new Error('missing-file');
        outcome.set(name, 'missing-file');
        renameSync(path, destination);
      },
    };
  } catch (error) { closeSync(fd); throw error; }
}
export function sweepTransferPackages(root: string): void {
  checkPackage(packageNative().tfSweepPackages(root, KEEP_MS));
}
