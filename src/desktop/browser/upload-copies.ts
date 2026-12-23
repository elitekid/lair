// Manage temporary browser_upload copies under <data directory>/browser-upload/<turnId>/<uuid>/<file>.
// File inputs read from disk at form submission. Keep copies beyond request completion while held by tabs to prevent ERR_FILE_NOT_FOUND.
// The backend (src/backend/browser-upload.ts) creates copies. The desktop records those assigned to tabs here.
import { readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm, rmdir } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { BROWSER_UPLOAD_FOLDER } from '../../backend/browser-upload';
import type { BrowserCall, BrowserOutcome } from '../../shared/preview-agent';
import { isChromeTabId } from './chrome/tab-id';

/** Subscribe to call release when the tab drops its files. Return an unsubscribe function. */
export type UploadWatch = (release: () => void) => () => void;

/** seq records the latest copy addition. Older full tab list requests cannot release newer copies. */
interface Held { folders: Set<string>; seq: number; dispose?: () => void }

const TURN_FOLDER = /^[A-Za-z0-9-]{8,64}$/;
/** On startup remove only copies this old because external browser tabs can retain files after app exit. */
const STALE_MS = 24 * 60 * 60 * 1000;
/** Persist extension tab IDs and copy directories. These tabs outlive Lair, so restore the map on startup and reconcile against the full tab list. */
const EXTERNAL_FILE = 'external-tabs.json';
const CALL_FOLDER = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

function createUploadCopies() {
  /** browser-upload under the data directory. Disable deletion until set. */
  let root: string | null = null;
  /** Copy directories and watcher disposal function per tab. */
  const held = new Map<string, Held>();
  /** Map directories awaiting approval retries with the same copies to request IDs. */
  const waiting = new Map<string, string>();
  /** Directories pending async deletion. releaseAll finishes cleanup if the app exits first. */
  const removing = new Set<string>();
  let holds = 0;

  const foldersOf = (files: readonly string[]): Set<string> => new Set(files.map(file => resolve(dirname(file))));
  const isHeld = (folder: string): boolean => [...held.values()].some(item => item.folders.has(folder));
  /** Delete only directories matching browser-upload/<turnId>/<uuid>. */
  function removable(folder: string): boolean {
    if (!root) return false;
    const parts = relative(root, folder).split(sep);
    return parts.length === 2 && TURN_FOLDER.test(parts[0]!) && CALL_FOLDER.test(parts[1]!);
  }

  function remove(folder: string): void {
    if (!removable(folder)) return;
    removing.add(folder);
    // Remove the request directory only if empty. rmdir fails when other copies remain.
    void rm(folder, { recursive: true, force: true })
      .then(() => rmdir(dirname(folder)))
      .catch(() => undefined)
      .finally(() => removing.delete(folder));
  }

  /** Persist external tab mappings on assignment or release. Replace via a temporary file to preserve prior state on interruption. Return true on success. */
  function saveExternal(): boolean {
    if (!root) return true;
    const table = Object.fromEntries([...held].flatMap(([key, item]) => isChromeTabId(key) ? [[key, [...item.folders].map(folder => relative(root!, folder))]] : []));
    const file = join(root, EXTERNAL_FILE);
    try { writeFileSync(`${file}.tmp`, JSON.stringify(table), { mode: 0o600 }); renameSync(`${file}.tmp`, file); return true; } catch { return false; }
  }

  /** With save false, the caller batches persistence after releasing multiple tabs during reconciliation. */
  function release(key: string, save = true): void {
    const item = held.get(key);
    if (!item) return;
    held.delete(key);
    try { item.dispose?.(); } catch { /* Tab already gone. */ }
    for (const folder of item.folders) if (!isHeld(folder)) remove(folder);
    if (save && isChromeTabId(key)) saveExternal();
  }

  return {
    /**
     * At startup restore external browser copies from the map. keepOnly releases closed tabs when the full browser list arrives.
     * Remove other copies at least a day old from prior runs or crashes.
     */
    start(dataDirectory: string): void {
      const base = resolve(join(dataDirectory, BROWSER_UPLOAD_FOLDER));
      root = base;
      try {
        const table = JSON.parse(readFileSync(join(base, EXTERNAL_FILE), 'utf8')) as Record<string, unknown>;
        for (const [key, list] of Object.entries(table)) {
          if (!isChromeTabId(key) || !Array.isArray(list)) continue;
          const folders = new Set(list.flatMap(name => typeof name === 'string' && removable(resolve(base, name)) ? [resolve(base, name)] : []));
          if (folders.size) held.set(key, { folders, seq: 0 });
        }
      } catch { /* Fall back to age alone for missing or corrupt maps. */ }
      const restored = new Set([...held.values()].flatMap(item => [...item.folders]));
      const kept = new Set([...restored].map(folder => dirname(folder)));
      const now = Date.now();
      let turns: string[] = [];
      try { turns = readdirSync(base); } catch { return; }
      for (const turn of turns) {
        const folder = join(base, turn);
        if (!TURN_FOLDER.test(turn)) continue;
        try {
          if (now - statSync(folder).mtimeMs <= STALE_MS) continue;
          // In request directories containing held copies, remove only the other call directories.
          if (!kept.has(folder)) { rmSync(folder, { recursive: true, force: true }); continue; }
          for (const call of readdirSync(folder)) if (!restored.has(join(folder, call))) rmSync(join(folder, call), { recursive: true, force: true });
        } catch { /* Retry at next startup. */ }
      }
    },

    /**
     * Record copies under the receiving tab. Install the watcher only on first registration.
     * If external tab persistence fails, roll back and return false to prevent assignment and accidental cleanup at next startup.
     */
    hold(key: string, files: readonly string[], watch?: UploadWatch): boolean {
      let item = held.get(key);
      const first = !item;
      if (!item) { item = { folders: new Set(), seq: 0 }; held.set(key, item); }
      const added = [...foldersOf(files)].filter(folder => !item!.folders.has(folder));
      for (const folder of added) { item.folders.add(folder); waiting.delete(folder); }
      item.seq = ++holds;
      if (isChromeTabId(key) && !saveExternal()) {
        for (const folder of added) item.folders.delete(folder);
        if (!item.folders.size) held.delete(key);
        return false;
      }
      if (!first || !watch) return true;
      const dispose = watch(() => release(key));
      // Unsubscribe immediately if release occurred during registration.
      if (held.get(key) === item) item.dispose = dispose; else dispose();
      return true;
    },

    release,

    /** On definite rejection before assignment, untrack only this call's copies. answered deletes them later. */
    unhold(key: string, files: readonly string[]): void {
      const item = held.get(key);
      if (!item) return;
      for (const folder of foldersOf(files)) item.folders.delete(folder);
      if (!item.folders.size) release(key);
      else if (isChromeTabId(key)) saveExternal();
    },

    /** Snapshot the sequence before requesting all tabs. Pass it to keepOnly to protect copies added since. */
    mark(): number { return holds; },

    /**
     * Release tabs absent from the extension's full list for this browser connection prefix, including those closed during disconnection.
     * Lists update frequently. Build an ID set only for browsers with tracked copies and persist once after all releases.
     */
    keepOnly(prefix: string, liveTabIds: () => Iterable<string>, mark: number): void {
      const keys = [...held].flatMap(([key, item]) => key.startsWith(prefix) && item.seq <= mark ? [key] : []);
      if (!keys.length) return;
      const live = new Set(liveTabIds());
      const gone = keys.filter(key => !live.has(key));
      for (const key of gone) release(key, false);
      if (gone.length) saveExternal();
    },

    /** On upload reply, immediately delete failed or denied copies held by no tab. Keep pending approvals for retry. */
    answered(call: BrowserCall, outcome: BrowserOutcome): void {
      if (call.action.op !== 'upload') return;
      for (const folder of foldersOf(call.action.files)) {
        if (outcome === 'needs-approval' || outcome === 'needs-origin') { waiting.set(folder, call.turnId); continue; }
        waiting.delete(folder);
        if (!isHeld(folder)) remove(folder);
      }
    },

    /** At request end delete pending copies that never returned for approval. Preserve copies held by tabs. */
    ended(turnId: string): void {
      for (const [folder, turn] of waiting) {
        if (turn !== turnId) continue;
        waiting.delete(folder);
        if (!isHeld(folder)) remove(folder);
      }
    },

    /** Delete pending approval copies when the runtime exits because retries can no longer arrive. */
    dropWaiting(): void {
      for (const folder of [...waiting.keys()]) {
        waiting.delete(folder);
        if (!isHeld(folder)) remove(folder);
      }
    },

    /** On exit detach watchers and delete remaining copies except those held by surviving external tabs. Restore those from the map on startup. */
    releaseAll(): void {
      const folders = new Set([...removing, ...waiting.keys()]);
      const external = new Set([...held].flatMap(([key, item]) => isChromeTabId(key) ? [...item.folders] : []));
      for (const item of held.values()) {
        try { item.dispose?.(); } catch { /* Tab already gone. */ }
        for (const folder of item.folders) if (!external.has(folder)) folders.add(folder);
      }
      held.clear();
      waiting.clear();
      for (const folder of folders) {
        if (!removable(folder)) continue;
        try { rmSync(folder, { recursive: true, force: true }); rmdirSync(dirname(folder)); } catch { /* Clean up leftovers on next startup. */ }
      }
    },
  };
}

/** One app-wide instance shared by built-in browser windows and Chrome tabs. */
export const uploadCopies = createUploadCopies();
