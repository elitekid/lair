// Check session file entries on disk and populate their locations. Moved from service.ts.
import { access, lstat, realpath } from 'node:fs/promises';
import { constants as fsConstants, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, sep } from 'node:path';
import { wire } from '../shared/i18n/wire';
import type { SessionFileItem } from '../shared/contracts';
import { sensitivePath } from './sensitive-paths';
import { copyOnDisk, plainPaths, recordPath, withinPath } from './path-compare';
import { within } from './workspace';
import { mapLimit } from './engine-import';

/** Bound concurrent disk checks (lstat, access, realpath) even for thousands of candidates. */
const SESSION_FILE_CHECK_CONCURRENCY = 32;

export async function checkSessionFileItems(items: SessionFileItem[], deps: { root: string | undefined | null; forRestart: boolean | undefined; dataDir: string; outsideProject: (path: string) => unknown;
  /** Where the file is when it is not at its recorded path. */
  storedAt?: (item: SessionFileItem) => string | undefined;
  copyHome: (sessionId: string) => string | undefined }): Promise<void> {
  const root = deps.root;
  // Cache per-path checks only within this call. Each subsequent query checks disk afresh.
  const memo = <T>(cache: Map<string, Promise<T>>, path: string, read: () => Promise<T>): Promise<T> => {
    let hit = cache.get(path);
    if (!hit) { hit = read(); cache.set(path, hit); }
    return hit;
  };
  const stats = new Map<string, Promise<{ info: Stats | null; code?: string }>>();
  const reads = new Map<string, Promise<string | undefined>>();
  const reals = new Map<string, Promise<string>>();
  // Batch intermediate directory link checks for external files into one asynchronous call, sharing component checks within that call.
  const outsideChecks: Array<{ item: SessionFileItem; size: number }> = [];
  // Share missing-parent results only within this call too.
  const parents = new Map<string, Promise<boolean>>();
  // True only for parent lstat ENOENT. On success or any other error leave false and lstat the file directly.
  const parentMissing = (path: string): Promise<boolean> => memo(parents, dirname(path), () => lstat(dirname(path)).then(() => false, (error: NodeJS.ErrnoException) => error?.code === 'ENOENT'));
  await mapLimit(items, SESSION_FILE_CHECK_CONCURRENCY, async item => {
    // Skip disk checks for recorded paths outside both the workspace root and trusted registered external projects.
    // Preview rejects them for the same reason.
    // For restart confirmation, check only existence for files in this session's history even outside the root (such as /tmp). Preserve open and preview boundaries.
    // External files can also open if regular, outside sensitive locations and free of links. The outside-workspace label is informational.
    const outside = !deps.forRestart && !(item.kind === 'attachment' && item.mode === 'copy') && !(root && (within(root, item.path) || deps.outsideProject(item.path)));
    const stored = deps.storedAt?.(item);
    const at = item.kind !== 'attachment' ? stored ?? item.path
      : stored !== undefined && item.mode === 'copy' ? copyOnDisk(stored) : recordPath(item, deps.copyHome(item.sessionId));
    const { info, code: failedCode } = await memo(stats, at, async () => await parentMissing(at) ? { info: null, code: 'ENOENT' } : lstat(at).then(found => ({ info: found }), (error: NodeJS.ErrnoException) => ({ info: null, code: error?.code })));
    const failed = { code: failedCode };
    item.available = Boolean(info?.isFile() && !info.isSymbolicLink());
    // Classify permission failures as denied and absent paths as missing. Leave other errors unclassified for preview to explain on open.
    if (!info) {
      if (failed.code === 'EACCES' || failed.code === 'EPERM') item.problem = 'denied';
      else if (failed.code === 'ENOENT' || failed.code === 'ENOTDIR') item.problem = 'missing';
    }
    // Mark unreadable regular files (such as mode 000) unavailable even if lstat succeeds. Include archived copies. Still check sensitive locations below.
    if (item.available) {
      const code = await memo(reads, at, () => access(at, fsConstants.R_OK).then(() => undefined, (error: NodeJS.ErrnoException) => error?.code));
      if (code === 'EACCES' || code === 'EPERM') { item.available = false; item.problem = 'denied'; }
    }
    if (info) item.modifiedAt = info.mtime.toISOString();
    // Match preview checks. Reject sensitive locations everywhere and external files with links in intermediate directories.
    const copied = item.kind === 'attachment' && item.mode === 'copy';
    // Generated images live in the Codex image directory and bypass this check. fileTarget checks that directory separately on open.
    if (item.via === 'generated') { /* Allow regular files that are not links. */ }
    else if (item.available && !copied) {
      const real = await memo(reals, item.path, () => realpath(item.path).catch(() => item.path));
      if (sensitivePath(real, { dataDir: deps.dataDir, reuse: true }) || sensitivePath(item.path, { dataDir: deps.dataDir, reuse: true })) { item.available = false; item.note = '민감한 위치'; item.noteI18n = wire('wireWork.fileNote.sensitive'); }
      else if (outside) { outsideChecks.push({ item, size: info!.size }); return; }
    } else if (outside && item.available) { item.note = '작업 폴더 밖'; item.noteI18n = wire('wireWork.fileNote.outside'); }
    if (item.available && item.kind === 'result') item.size = info!.size;
  });
  if (!outsideChecks.length) return;
  const paths = [...new Set(outsideChecks.map(({ item }) => item.path))];
  const plain = await plainPaths(paths).catch(() => paths.map(() => false));
  const ok = new Map(paths.map((path, index) => [path, plain[index] === true]));
  for (const { item, size } of outsideChecks) {
    if (!ok.get(item.path)) { item.available = false; continue; }
    item.note = '작업 폴더 밖'; item.noteI18n = wire('wireWork.fileNote.outside');
    if (item.kind === 'result') item.size = size;
  }
}

/**
 * Populate SessionFileItem.place for each session file to group entries in the restart confirmation dialog.
 * Compare resolved directory boundaries, never string prefixes. temporary means inside resolved os.tmpdir() or also /private/tmp on macOS.
 */
export async function placeFileItems(items: SessionFileItem[], roots: Array<{ id: string; projectPath: string }>, pathOf: (item: SessionFileItem) => string): Promise<void> {
  const cache = new Map<string, Promise<string>>();
  const real = (path: string): Promise<string> => {
    let hit = cache.get(path);
    if (!hit) { hit = realpath(path).catch(() => path); cache.set(path, hit); }
    return hit;
  };
  const temps = [...new Set([await real(tmpdir()), ...(process.platform === 'win32' ? [] : [await real('/tmp')])])];
  const rootMap = new Map<string, string>();
  for (const entry of roots) rootMap.set(entry.id, await real(entry.projectPath));
  await mapLimit(items, SESSION_FILE_CHECK_CONCURRENCY, async item => {
    const path = pathOf(item);
    const folder = await real(dirname(path));
    const root = rootMap.get(item.sessionId);
    const inside = Boolean(root && withinPath(root, folder));
    const sub = inside ? relative(root!, folder) : '';
    // Treat files inside the session working directory as session files even when that directory is under a temporary directory.
    item.place = { temporary: !inside && temps.some(temp => withinPath(temp, folder)), inside, realPath: await real(path),
      folder: inside ? (sub === '.' ? '' : sub.split(sep).join('/')) : folder };
  });
}
