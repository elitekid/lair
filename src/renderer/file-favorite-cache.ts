// Renderer cache for favorite files.
// Keep only the latest list per conversation for fileMenuGroups and viewer opening decisions without IPC.
// file-favorites.ts injects project and working directory lookups and refresh notifications. Avoid direct UI state imports to prevent cycles.
import type { FileTarget } from '../shared/contracts.js';
import type { FavoriteScope, FileFavoriteItem, FileFavorites, SetFileFavoriteResult } from '../shared/requests/file-favorites.js';
import type { MenuItem } from './context-menu.js';
import { hostSupports } from './host-features.js';
import { toast } from './modals.js';
import { messageOf } from './util.js';
import { remoteGuestWindow } from './view-only.js';
import { GUEST_FEATURE_OTHER_FOLDER } from '../remote/shared.js';
import { t } from '../shared/i18n/library.js';

/** Cache enough conversations for the focused one and a few recent menus. */
const CACHE_LIMIT = 8;
const cache = new Map<string, FileFavorites>();

interface Lookups {
  /** Conversation project or undefined if unaffiliated. */
  project(sessionId: string): { id: string; name: string } | undefined;
  /** Conversation working directory or empty string if unknown. */
  root(sessionId: string): string;
  /** List changed. Redraw stars and sections. */
  updated(sessionId: string): void;
}
let lookups: Lookups = { project: () => undefined, root: () => '', updated: () => undefined };

export function setFavoriteLookups(next: Lookups): void { lookups = next; }

/** Hide both sections and add actions when remote guests cannot access other host folders, matching library row buttons. */
export function favoritesHidden(): boolean { return remoteGuestWindow() && !hostSupports(GUEST_FEATURE_OTHER_FOLDER); }

/** Normalize separators and ignore case outside Linux like pathWithin in edit-drafts.ts. On macOS normalize NFD Korean names to NFC like backend keys. */
export function favoriteFold(path: string): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const host = window.lair.hostPlatform;
  return host === 'linux' ? slashed : host === 'darwin' ? slashed.normalize('NFC').toLowerCase() : slashed.toLowerCase();
}

/** Resolve relative paths against the conversation working directory. Return empty if impossible. */
function absoluteOf(sessionId: string, path: string): string {
  if (/^([a-zA-Z]:[\\/]|[\\/])/.test(path)) return path;
  const root = lookups.root(sessionId);
  return root ? `${root.replace(/[\\/]+$/, '')}/${path.replace(/^\.[\\/]/, '')}` : '';
}

export function cachedFavorites(sessionId: string): FileFavorites | undefined { return cache.get(sessionId); }

export function rememberFavorites(sessionId: string, list: FileFavorites): void {
  cache.delete(sessionId);
  cache.set(sessionId, list);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  // Sync the project section in other cached conversations for this project.
  if (!list.project) return;
  for (const [id, other] of cache) if (id !== sessionId && other.project?.id === list.project.id) other.project = list.project;
}

export function forgetFavorites(sessionId: string): void { cache.delete(sessionId); }

/** Sections containing this path in the conversation. Empty on cache miss so only add actions appear. */
export function favoriteScopesOf(sessionId: string, path: string): { session?: FileFavoriteItem; project?: FileFavoriteItem } {
  const list = cache.get(sessionId);
  const abs = absoluteOf(sessionId, path);
  if (!list || !abs) return {};
  const key = favoriteFold(abs);
  return { session: list.session.find(item => favoriteFold(item.path) === key), project: list.project?.items.find(item => favoriteFold(item.path) === key) };
}

/** On successful addition or removal, replace the cached list and notify briefly. Show localized backend rejection text unchanged. */
export async function setFavorite(sessionId: string, path: string, on: boolean, scope?: FavoriteScope): Promise<boolean> {
  try {
    const result = await window.lair.request({ kind: 'set-file-favorite', sessionId, path, on, ...(scope ? { scope } : {}) }) as unknown as SetFileFavoriteResult;
    rememberFavorites(sessionId, { session: result.session, project: result.project });
    lookups.updated(sessionId);
    const place = result.scope === 'project' ? t('library.fav.project', { name: result.projectName ?? '' }) : t('library.fav.thisChat');
    toast(on ? t('library.fav.added', { place }) : t('library.fav.removed'), 3000);
    return true;
  } catch (reason) {
    toast(messageOf(reason), 5000);
    return false;
  }
}

/** Remove sequentially from containing sections. Concurrent replies could overwrite the cache with older lists. True if any removal succeeds. */
export async function removeFavorite(sessionId: string, found: { session?: FileFavoriteItem; project?: FileFavoriteItem }): Promise<boolean> {
  const project = found.project ? await setFavorite(sessionId, found.project.path, false, 'project') : false;
  const session = found.session ? await setFavorite(sessionId, found.session.path, false, 'session') : false;
  return project || session;
}

/** Default section for the star button, using project when affiliated. */
export function defaultFavoritePlace(sessionId: string): string {
  const project = lookups.project(sessionId);
  return project ? t('library.fav.project', { name: project.name }) : t('library.fav.thisChat');
}

/** Favorite section data for spreading into surface menu specs. Omit without a conversation or path. */
export function favoriteSpec(sessionId: string | undefined, path: string | undefined): { favorite?: { sessionId: string; path: string } } {
  return sessionId && path ? { favorite: { sessionId, path } } : {};
}

/**
 * Shared favorites action used only by fileMenuGroups. Remove if present, otherwise add.
 * Project conversations choose the destination via submenu. Read cache synchronously without IPC.
 */
export function favoriteMenuItem(sessionId: string, path: string): MenuItem {
  const { session, project: shared } = favoriteScopesOf(sessionId, path);
  if (session || shared) {
    return { label: t('library.fav.remove'), icon: 'star', run: () => { void removeFavorite(sessionId, { session, project: shared }); } };
  }
  const project = lookups.project(sessionId);
  if (!project) return { label: t('library.fav.add'), icon: 'star-fill', run: () => { void setFavorite(sessionId, path, true, 'session'); } };
  return {
    label: t('library.fav.add'), icon: 'star-fill',
    submenu: [
      { label: t('library.fav.addProject', { name: project.name }), run: () => { void setFavorite(sessionId, path, true, 'project'); } },
      { label: t('library.fav.addSession'), run: () => { void setFavorite(sessionId, path, true, 'session'); } },
    ],
  };
}

/** Viewer paths cover working files, results and reply paths. Attachments, generated images and project materials have none. */
function targetPath(target: FileTarget): string {
  if ('workspacePath' in target) return target.workspacePath;
  if ('resultPath' in target) return target.resultPath;
  if ('replyPath' in target && !target.delegationId) return target.replyPath;
  return '';
}

/**
 * After the user successfully opens original content in the Lair viewer, send the actual path regardless of cache. The backend checks favorites
 * with one DB lookup for misses and syncs both sections together for matching paths. Use the focused conversation for unscoped working files.
 */
export function noteFavoriteOpened(target: FileTarget, shownPath: string | undefined, focusedSessionId?: string): void {
  const raw = targetPath(target);
  const sessionId = 'sessionId' in target ? target.sessionId : focusedSessionId;
  if (!raw || !sessionId) return;
  void window.lair.request({ kind: 'file-favorite-seen', sessionId, path: shownPath || raw }).catch(() => { /* Resync on next open. */ });
}
