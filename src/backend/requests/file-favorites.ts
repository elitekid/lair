import { randomUUID } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { diff } from '@codemirror/merge';
import type { Project, Session } from '../../shared/contracts';
import { WireError, wire } from '../../shared/i18n/wire';
import type { FavoriteScope, FileFavoriteItem, FileFavoriteRequest, FileFavorites, SetFileFavoriteResult } from '../../shared/requests/file-favorites';
import { favoritePathKey, withinPath } from '../path-compare';
import { SENSITIVE_MESSAGE, sensitivePath } from '../sensitive-paths';
import type { ListedFavorite, SessionStore } from '../store';
import type { PlaceKnown } from '../sub-sessions';
import { originPath } from '../worktree-origin';
import type { AppRequestHandlers } from './types';

export type FileFavoriteKind = FileFavoriteRequest['kind'];
interface Deps {
  storage: SessionStore['favorites'];
  session(id: string): Session | undefined;
  project(id: string): Project | undefined;
  worktree: PlaceKnown['worktree'];
  /** Iterate live conversations to notify each project member on project changes. Global notifications reload the entire UI. */
  sessions(): Iterable<Session>;
  changed(sessionId: string): void;
  /** App data directory used for sensitive path checks. */
  dataDir: string;
}

const MAX_BYTES = 256 * 1024;
const LIMIT = 100;

function refuse(code: 'no-project' | 'worktree-only' | 'missing' | 'is-folder' | 'limit'): never {
  throw new WireError(wire(`wireWork.favorites.${code}` as const), undefined, code);
}

async function inspect(path: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const info = await Promise.race([
      stat(path),
      new Promise<null>(done => { timer = setTimeout(() => done(null), 1500); }),
    ]);
    if (!info) return 'unknown';
    if (info.isDirectory()) return 'is-folder';
    if (!Number.isFinite(info.mtimeMs)) return 'unknown';
    if (!info.isFile()) return 'unknown';
    return { mtime: Math.trunc(info.mtimeMs), size: info.size };
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') ? 'missing' : 'unknown';
  } finally { clearTimeout(timer); }
}

/** Check both written and resolved paths like guardSensitive in files.ts to catch links to sensitive files. */
async function sensitive(path: string, dataDir: string): Promise<boolean> {
  const real = await realpath(path).catch(() => path);
  return sensitivePath(real, { dataDir }) || sensitivePath(path, { dataDir });
}

// Bound reads even if files grow after stat. Skip sensitive content and indicate only that it changed.
async function snapshot(path: string, size: number, dataDir: string): Promise<string | null> {
  if (size > MAX_BYTES) return null;
  try {
    if (await sensitive(path, dataDir)) return null;
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset <= size) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const bytes = buffer.subarray(0, offset);
      if (offset !== size || bytes.includes(0)) return null;
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally { await handle.close(); }
  } catch { return null; }
}

// Map equal lines to the same character as in code comparisons so diff positions correspond to line numbers.
// At surrogate range 0xd800, diff could split pairs. Report changes without line counts when distinct lines reach that range.
const DISTINCT_LIMIT = 0xd000;
function changes(before: string, after: string) {
  const ids = new Map<string, string>();
  const encode = (text: string) => {
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    const encoded = lines.map(line => {
      let id = ids.get(line);
      if (!id) {
        const n = ids.size;
        id = String.fromCharCode(n);
        ids.set(line, id);
      }
      return id;
    }).join('');
    return { lines, encoded };
  };
  const a = encode(before), b = encode(after);
  if (ids.size >= DISTINCT_LIMIT) return null;
  const addedLines: string[] = [], removedLines: string[] = [];
  let added = 0, removed = 0;
  function take(out: string[], lines: string[], start: number, end: number) {
    for (let i = start; i < end && out.length < 20; i++) out.push(Array.from(lines[i].slice(0, 400)).slice(0, 200).join(''));
  }
  for (const c of diff(a.encoded, b.encoded, { timeout: 100 })) {
    const { fromA, toA, fromB, toB } = c;
    added += toB - fromB;
    removed += toA - fromA;
    take(addedLines, b.lines, fromB, toB);
    take(removedLines, a.lines, fromA, toA);
  }
  return { added, removed, addedLines, removedLines, moreLines: added + removed - addedLines.length - removedLines.length };
}

function favoriteTarget(session: Session, path: string, scope: FavoriteScope, worktree: PlaceKnown['worktree']) {
  const absolute = resolve(session.projectPath, path);
  const stored = scope === 'project' && session.worktreeId && withinPath(session.projectPath, absolute)
    ? originPath(absolute, worktree) : absolute;
  return { path: stored, key: favoritePathKey(stored), mapped: stored !== absolute };
}

export function favoriteCardState(find: Deps['storage']['find'], worktree: Deps['worktree']) {
  return (session: Session, input: string, scope: FavoriteScope, owner: string) => {
    const { path, key } = favoriteTarget(session, input, scope, worktree);
    return { path, on: Boolean(find(scope, owner, key)) };
  };
}

export function fileFavoriteHandlers(d: Deps): AppRequestHandlers<FileFavoriteKind> {
  // Cache comparisons by favorite entry, baseline timestamp, current timestamp and size to avoid rereading and diffing on each refresh.
  const diffs = new Map<string, ReturnType<typeof changes>>();
  function notify(scope: FavoriteScope, owner: string) {
    if (scope === 'session') return d.changed(owner);
    for (const session of d.sessions()) if (session.projectId === owner) d.changed(session.id);
  }
  function sessionOf(id: string) {
    const session = d.session(id);
    if (!session) throw new WireError(wire('wireRequests.comments.sessionNotFound'));
    return session;
  }
  function projectOf(session?: Session) {
    return session?.projectId ? d.project(session.projectId) : undefined;
  }
  function rows(session?: Session, project?: Project) {
    return [...(session ? d.storage.rows('session', session.id) : []), ...(project ? d.storage.rows('project', project.id) : [])];
  }
  /** Remote responses omit line text outside the workspace or project while retaining counts. Only desktop has the external file visibility setting. */
  async function list(session?: Session, project?: Project, remote = false): Promise<FileFavorites> {
    const inside = (p: string) => Boolean((session && withinPath(session.projectPath, p)) || (project && (withinPath(project.path, p) || project.folders?.some(f => withinPath(f.path, p)))));
    const result: FileFavorites = { session: [], project: project ? { id: project.id, name: project.name, items: [] } : null };
    const grouped = new Map<string, { row: ListedFavorite; item: FileFavoriteItem }[]>();
    for (const row of rows(session, project)) {
      const { id, scope, path, path_key } = row;
      const outsideProject = !project || !(withinPath(project.path, path) || project.folders?.some(f => withinPath(f.path, path)));
      const item: FileFavoriteItem = { id, scope, path, name: basename(path), folder: dirname(path), outsideProject, state: 'unknown' };
      if (row.seen_at !== null) item.seenAt = row.seen_at;
      if (scope === 'session') result.session.push(item);
      else result.project?.items.push(item);
      const group = grouped.get(path_key) ?? [];
      group.push({ row, item });
      grouped.set(path_key, group);
    }
    const paths = [...grouped.values()];
    for (let i = 0; i < paths.length; i += 100) {
      await Promise.all(paths.slice(i, i + 100).map(async group => {
        const path = group[0].row.path;
        const info = await inspect(path);
        let text: string | null | undefined;
        for (const { row, item } of group) {
          if (typeof info === 'string') {
            item.state = info === 'unknown' ? 'unknown' : 'missing';
            continue;
          }
          item.mtime = info.mtime;
          item.state = info.mtime === row.seen_mtime ? 'ok' : 'changed';
          if (item.state !== 'changed' || !row.has_text) continue;
          const key = `${row.id}\0${row.path_key}\0${row.seen_mtime}\0${info.mtime}\0${info.size}`;
          let result = diffs.get(key);
          if (result === undefined && !diffs.has(key)) {
            if (text === undefined) text = await snapshot(path, info.size, d.dataDir);
            const before = text === null ? null : d.storage.text(row.id);
            result = text === null || before === null ? null : changes(before, text);
            if (diffs.size >= 400) diffs.clear();
            diffs.set(key, result);
          }
          if (!result) continue;
          // Include remote line text only when both written and resolved paths are inside the workspace because links can point outside.
          const hide = remote && !(inside(path) && inside(await realpath(path).catch(() => path)));
          Object.assign(item, hide ? { added: result.added, removed: result.removed } : result);
        }
      }));
    }
    return result;
  }
  return {
    'file-favorites': (r, remote) => {
      const session = r.sessionId ? sessionOf(r.sessionId) : undefined;
      return list(session, session ? projectOf(session) : r.projectId ? d.project(r.projectId) : undefined, remote);
    },
    'set-file-favorite': async (r, remote) => {
      const session = sessionOf(r.sessionId), project = projectOf(session);
      const scope = r.scope ?? (project ? 'project' : 'session');
      const owner = scope === 'session' ? session.id : project?.id ?? refuse('no-project');
      const { path, key, mapped } = favoriteTarget(session, r.path, scope, d.worktree);
      if (r.on) {
        const info = await inspect(path);
        if (info === 'is-folder') refuse('is-folder');
        if (typeof info === 'string') {
          if (mapped && info === 'missing') {
            const local = await inspect(resolve(session.projectPath, r.path));
            if (local === 'is-folder') refuse('is-folder');
            if (typeof local !== 'string') refuse('worktree-only');
          }
          refuse('missing');
        }
        if (await sensitive(path, d.dataDir)) throw new WireError(wire('wireWork.fileNote.sensitiveOpen'), SENSITIVE_MESSAGE, 'sensitive');
        const text = await snapshot(path, info.size, d.dataDir);
        // During asynchronous reads the conversation may be deleted or moved, or another window may add the favorite.
        const active = sessionOf(session.id);
        if (scope === 'project' && projectOf(active)?.id !== owner) refuse('no-project');
        if (!d.storage.find(scope, owner, key)) {
          if (d.storage.count(scope, owner) >= LIMIT) refuse('limit');
          const now = Date.now();
          d.storage.insert({ id: randomUUID(), scope, owner_id: owner, path, path_key: key, added_at: now,
            seen_mtime: info.mtime, seen_at: now, seen_text: text });
          notify(scope, owner);
        }
      } else if (d.storage.remove(scope, owner, key)) notify(scope, owner);
      return { ...await list(session, project, remote), scope, path, on: r.on,
        ...(scope === 'project' ? { projectName: project?.name } : {}) } satisfies SetFileFavoriteResult;
    },
    'file-favorite-seen': async r => {
      const session = sessionOf(r.sessionId);
      const path = resolve(session.projectPath, r.path), key = favoritePathKey(path);
      const own = d.storage.find('session', session.id, key);
      const project = projectOf(session);
      const shared = project && d.storage.find('project', project.id, key);
      if ((!own && !shared) || session.temporary) return { ok: true };
      const info = await inspect(path);
      if (typeof info === 'string') return { ok: true };
      const text = await snapshot(path, info.size, d.dataDir);
      const at = Date.now();
      const changed = own && d.storage.seen(own, key, info.mtime, at, text);
      if (shared && project && d.storage.seen(shared, key, info.mtime, at, text)) notify('project', project.id);
      else if (changed) d.changed(session.id);
      return { ok: true };
    },
  };
}
