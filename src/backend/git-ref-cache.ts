import { watch, type FSWatcher } from 'node:fs';
import { lstat, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { GitBadge, GitRemoteStatus } from '../shared/contracts.js';

const GIT_METADATA = new Set(['HEAD', 'FETCH_HEAD', 'config', 'config.worktree', 'commondir', 'packed-refs', 'shallow', 'refs', 'reftable']);

interface GitLayout { top: string; gitDir: string; commonDir: string }
interface RefState {
  layout: GitLayout;
  markers: string[];
  markerStamp: string;
  watchers: FSWatcher[];
  refsIdentity: string;
  watchFailed: boolean;
  version: number;
  badge?: { stamp: string; result: Promise<GitBadge> };
  light?: { stamp: string; result: Promise<GitRemoteStatus> };
  remote?: { stamp: string; result: Promise<GitRemoteStatus> };
}

function absent(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

async function stamp(paths: string[], markers = false): Promise<string> {
  const read = markers ? lstat : stat;
  const parts = await Promise.all(paths.map(async path => {
    const info = await read(path, { bigint: true }).catch(error => {
      if (!absent(error)) throw error;
    });
    if (!info) return '-';
    const identity = `${info.dev}:${info.ino}`;
    return markers && info.isDirectory() ? identity : `${identity}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
  }));
  return parts.join(' ');
}

function markersOf(folder: string, top: string): string[] {
  const markers: string[] = [];
  const root = resolve(top);
  const samePath = (left: string, right: string) => process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
  let at = resolve(folder);
  for (;;) {
    markers.push(join(at, '.git'));
    if (samePath(at, root)) return markers;
    const parent = dirname(at);
    if (parent === at) throw new Error('Git top is not an ancestor');
    at = parent;
  }
}

/** Git metadata only. Index and worktree files must keep their existing live reads. */
export class GitRefCache {
  private entries = new Map<string, Promise<RefState | undefined>>();

  constructor(private readonly changed?: () => void) {}

  private forget(folder: string) {
    const previous = this.entries.get(folder);
    this.entries.delete(folder);
    void previous?.then(state => {
      if (state) for (const watcher of state.watchers) watcher.close();
    });
  }

  invalidate(folder: string) {
    void this.entries.get(folder)?.then(state => { if (state) ++state.version; });
  }

  private async open(folder: string, locate: () => Promise<GitLayout | undefined>): Promise<RefState | undefined> {
    const layout = await locate();
    if (!layout) return;
    const markers = [...markersOf(folder, layout.top), join(layout.gitDir, 'commondir')];
    const markerStamp = await stamp(markers, true);
    // Reftable does not store branch refs under refs/. Let Git read directly.
    if (await stamp([join(layout.commonDir, 'reftable')]) !== '-') return;
    const refDir = join(layout.commonDir, 'refs');
    const info = await stat(refDir, { bigint: true });
    const refsIdentity = `${info.dev}:${info.ino}`;
    const state: RefState = { layout, markers, markerStamp, watchers: [], refsIdentity, version: 0, watchFailed: false };
    const invalidate = () => {
      ++state.version;
      this.changed?.();
    };
    const onError = () => {
      state.watchFailed = true;
      for (const watcher of state.watchers) watcher.close();
      invalidate();
    };
    try {
      // HEAD points to a different ref after checkout, even if no branch ref changed.
      for (const dir of new Set([layout.gitDir, layout.commonDir])) {
        state.watchers.push(watch(dir, { persistent: false }, (_event, filename) => {
          if (!filename || GIT_METADATA.has(filename)) invalidate();
        }).on('error', onError));
      }
      state.watchers.push(watch(refDir, { persistent: false, recursive: true }, (_event, filename) => {
        if (!filename?.endsWith('.lock')) invalidate();
      }).on('error', onError));
    } catch {
      for (const watcher of state.watchers) watcher.close();
      return;
    }
    return state;
  }

  private async inspect(folder: string, locate: () => Promise<GitLayout | undefined>) {
    let entry = this.entries.get(folder);
    if (!entry) {
      // Once all slots are in use, later folders get live reads. Evicting a
      // watcher could leave a still-open window with an unwatched badge.
      if (this.entries.size >= 32) return;
      entry = this.open(folder, locate).catch(() => undefined);
      this.entries.set(folder, entry);
    }
    const state = await entry;
    if (!state) {
      if (this.entries.get(folder) === entry) this.entries.delete(folder);
      return;
    }
    const { gitDir, commonDir } = state.layout;
    try {
      const refs = await stat(join(commonDir, 'refs'), { bigint: true });
      const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
      const branch = /^ref: (refs\/heads\/[^\s\\]+)$/.exec(head)?.[1];
      const metadata = [
        join(gitDir, 'config.worktree'), join(gitDir, 'FETCH_HEAD'),
        ...['packed-refs', 'config', 'shallow', 'info/grafts'].map(file => join(commonDir, file)),
        ...(branch && !branch.split('/').includes('..') ? [join(commonDir, branch)] : []),
        process.env.GIT_CONFIG_GLOBAL || join(homedir(), '.gitconfig'),
        join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'config'),
      ];
      const [currentMarkers, current, reftable] = await Promise.all([
        stamp(state.markers, true), stamp(metadata), stamp([join(commonDir, 'reftable')]),
      ]);
      if (reftable === '-' && !state.watchFailed && state.markerStamp === currentMarkers && state.refsIdentity === `${refs.dev}:${refs.ino}`) {
        // A .git file for a linked worktree can change its target. Re-resolve on a marker change.
        return { state, stamp: `${state.version} ${head} ${current}` };
      }
    } catch { /* Missing or inaccessible metadata: use Git's current answer. */ }
    if (this.entries.get(folder) === entry) this.forget(folder);
    return;
  }

  async badge(folder: string, fresh: boolean, locate: () => Promise<GitLayout | undefined>, read: () => Promise<GitBadge>): Promise<GitBadge> {
    const found = await this.inspect(folder, locate);
    if (!found) {
      const result = await read();
      return result.git === 'ok' ? { ...result, watchingRefs: false } : result;
    }
    const { state, stamp } = found;
    if (!fresh && state.badge?.stamp === stamp) return state.badge.result;
    const entry = { stamp, result: read().then(value => value.git === 'ok' ? { ...value, watchingRefs: true } : value) };
    state.badge = entry;
    void entry.result.then(value => {
      if (value.git !== 'ok' && state.badge === entry) state.badge = undefined;
    }, () => { if (state.badge === entry) state.badge = undefined; });
    return entry.result;
  }

  async remote(folder: string, light: boolean, fresh: boolean, locate: () => Promise<GitLayout | undefined>, read: () => Promise<GitRemoteStatus>): Promise<GitRemoteStatus> {
    const found = await this.inspect(folder, locate);
    if (!found) return read();
    const { state, stamp } = found;
    const kind = light ? 'light' : 'remote';
    if (!fresh && state[kind]?.stamp === stamp) return state[kind].result;
    const entry = { stamp, result: read() };
    state[kind] = entry;
    void entry.result.then(value => {
      if (value.git !== 'ok' && state[kind] === entry) state[kind] = undefined;
    }, () => { if (state[kind] === entry) state[kind] = undefined; });
    return entry.result;
  }
}
