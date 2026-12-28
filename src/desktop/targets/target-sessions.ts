import { session, WebContentsView, type Session, type WebContents } from 'electron';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../../shared/i18n/desktop';
import { t as panelText } from '../../shared/i18n/work-panels';
import { PANE_SETS_STORAGE_KEY } from '../../shared/pane-sets-policy';
import { createGuestCanvasHandler, guardCanvasSession } from '../canvas';
import { createRemoteBoardHandler } from '../board';
import { handleSceneProtocol, SCENE_SCHEME } from '../theme/scene-protocol';
import { handleThemeProtocol, THEME_SCHEME } from '../theme/protocol';
import type { ThemeWindowApply } from '../theme/ipc';
import type { IpcRegister } from '../ipc-register';
import type { ConnectionRegistry } from './connection-registry';
import { COPY_MAX_CHARS, COPY_MAX_KEYS, copiesToHost } from './storage-copy-keys';
import { createRemoteMediaHandler, responseOfIncoming } from './remote-responses';
import type { WindowRegistry } from './window-registry';

/** One persistent renderer session per remote host. Storage and cache survive restarts. */
export const hostPartition = (hostId: string): string => `persist:lair-host-${hostId}`;

/** Maximum wait for storage from the hidden dump page. On timeout start without copying and retry later. */
const DUMP_WAIT_MS = 5000;

export interface TargetSessionsDeps {
  dataDirectory: string;
  /** App renderer file path shared by the hidden dump page for the same storage scope, plus the exact URL for permission checks. */
  pagePath: string;
  pageUrl: string;
  /** Renderer preload file shared with the dump page, selected by argument. */
  preloadPath: string;
  /** Resolve the registered workspace page from the requesting contents because session settings identify owners by contents. */
  registry: Pick<WindowRegistry, 'ofContents' | 'pages' | 'onRemove'>;
  /** Remote target connection. Protocols return failure if absent. */
  connections: Pick<ConnectionRegistry, 'get'>;
  sceneSelection: ThemeWindowApply['sceneSelection'];
  /**
   * File target for this host's lair-media ID (GuestIpc.mediaTarget in guest-mode). Without this callback remote lair-media always fails.
   * Return undefined for unknown IDs.
   */
  mediaTarget?: (hostId: string, token: string) => unknown;
  microphoneAccess(): Promise<boolean>;
  log(line: string): void;
}

interface SessionEntry { session: Session; pages: number; dispose: () => void }

/** Electron installed font permission name. Compare as a string because request and check handlers type permissions differently. */
const LOCAL_FONTS: string = 'local-fonts';

/**
 * Manage renderer sessions per target. 'local' uses the default session and remote targets use persist:lair-host-<hostId>.
 * Install permission checks, canvas internet guards and remote protocols once per session. Release only after its last page leaves.
 * Windows leave setup and teardown to this manager. Keep the default session for global lair-media, lair-canvas and lair-board handlers and dialogs.
 */
export function createTargetSessions(deps: TargetSessionsDeps) {
  const entries = new Map<string, SessionEntry>();
  /** Per-host storage copy for the first remote page. Delete after pickup. */
  const seeds = new Map<string, Record<string, string>>();
  /** One copy preparation promise per host. */
  const copying = new Map<string, Promise<void>>();
  /** Hidden dump pages awaiting storage, keyed by contents ID with host and completion callback. */
  const dumps = new Map<number, { hostId: string; finish: (items: Record<string, string> | null) => void }>();
  const copiedPath = (): string => join(deps.dataDirectory, 'host-storage-copied.json');

  const sessionOf = (targetId: string): Session => (targetId === 'local' ? session.defaultSession : session.fromPartition(hostPartition(targetId)));

  // ---- Per-session setup ----

  /** Allow requests only from registered workspace contents with the main frame at the exact renderer URL. */
  function installPermissions(ses: Session): () => void {
    const workPage = (contents: WebContents | null): boolean => deps.registry.ofContents(contents) !== null;
    // Allow only dictation and local invitation QR scanning on workspace pages.
    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      const media = details as Electron.MediaAccessPermissionRequest;
      if (permission === 'media' && ses === session.defaultSession && workPage(contents) && media.isMainFrame
        && media.requestingUrl === deps.pageUrl && media.mediaTypes?.length === 1 && media.mediaTypes[0] === 'video') {
        callback(true);
        return;
      }
      if (permission === 'media' && workPage(contents) && media.isMainFrame && media.requestingUrl === deps.pageUrl
        && media.mediaTypes?.length && media.mediaTypes.every(type => type === 'audio')) {
        void deps.microphoneAccess().then(callback, () => callback(false));
        return;
      }
      // Only the main workspace frame may read clipboard text for terminal context menu paste.
      // Restrict text and image copying to that frame too. Denying it breaks all navigator.clipboard writes.
      // Apply the same exact main-frame URL rule to window.queryLocalFonts for theme font selection.
      if ((permission === 'clipboard-read' || permission === 'clipboard-sanitized-write' || permission === LOCAL_FONTS) && workPage(contents) && details.isMainFrame && details.requestingUrl === deps.pageUrl) { callback(true); return; }
      // Allow HTML fullscreen from video controls and context menus only in the workspace main frame. Default denial silently ignores clicks.
      if (permission === 'fullscreen' && workPage(contents) && details.isMainFrame && details.requestingUrl === deps.pageUrl) { callback(true); return; }
      callback(false);
    });
    ses.setPermissionCheckHandler((contents, permission, _origin, details) =>
      (permission === 'media' && workPage(contents) && (details.mediaType === 'audio' || (ses === session.defaultSession && details.mediaType === 'video')) && details.requestingUrl === deps.pageUrl)
      || ((permission === 'clipboard-read' || permission === 'clipboard-sanitized-write' || permission === LOCAL_FONTS) && workPage(contents) && details.isMainFrame && details.requestingUrl === deps.pageUrl));
    return () => { ses.setPermissionRequestHandler(null); ses.setPermissionCheckHandler(null); };
  }

  /**
   * Set the save dialog title for exported JSON blobs so Electron does not display the blob URL.
   * Set only the title to preserve the renderer's link.download filename.
   */
  function installExportTitle(ses: Session): () => void {
    const onDownload = (_event: Electron.Event, item: Electron.DownloadItem, contents: WebContents): void => {
      if (deps.registry.ofContents(contents) && item.getURL().startsWith('blob:') && item.getMimeType() === 'application/json') {
        item.setSaveDialogOptions({ title: panelText('workPanels.schedule.transfer.export') });
      }
    };
    ses.on('will-download', onDownload);
    return () => { ses.removeListener('will-download', onDownload); };
  }

  /**
   * Remote lair-media, lair-canvas and lair-board use only the host connection. Fail without it and never fall back to local files.
   * lair-theme checks the local theme folder first and fetches missing files from the host when viewing its theme.
   * Look up the current connection on every request to follow reconnects. Return a handler cleanup function.
   */
  function installRemoteProtocols(ses: Session, hostId: string): () => void {
    const connection = () => deps.connections.get(hostId);
    ses.protocol.handle('lair-media', createRemoteMediaHandler({
      target: token => deps.mediaTarget?.(hostId, token),
      fetchFile: (target, range, ifRange, signal) => connection()?.fetchFile(target, range, ifRange, signal) ?? null,
    }));
    ses.protocol.handle('lair-canvas', createGuestCanvasHandler({
      fetch: (canvasId, pathname, range) => {
        const current = connection();
        return current ? current.fetchCanvas(canvasId, pathname, range) : Promise.reject(new Error(t('desktop.remote.notConnected')));
      },
    }));
    const board = createRemoteBoardHandler(async (path, headers, signal) => {
      const pending = connection()?.fetchBoardImage(path, headers?.range, headers?.ifRange, signal);
      if (!pending) throw new Error('no connection');
      return responseOfIncoming(await pending);
    });
    ses.protocol.handle('lair-board', board);
    const themesRoot = join(deps.dataDirectory, 'themes');
    const fetchTheme = async (path: string, request: Request): Promise<Response | null> => {
      const pending = connection()?.fetchThemeFile(path, request);
      if (!pending) return null;
      return responseOfIncoming(await pending, {}, request.method === 'HEAD');
    };
    handleThemeProtocol(ses.protocol, themesRoot, fetchTheme);
    handleSceneProtocol(ses.protocol, themesRoot, { selected: () => deps.sceneSelection(hostId), fetch: fetchTheme });
    // Clear cached images when the last window viewing this target closes. The cache limit spans all remote targets.
    const stopWatch = deps.registry.onRemove(ctx => { if (ctx.targetId === hostId && deps.registry.pages(hostId).length === 0) board.clear(); });
    return () => {
      stopWatch();
      board.dispose();
      for (const scheme of ['lair-media', 'lair-canvas', 'lair-board', THEME_SCHEME, SCENE_SCHEME]) ses.protocol.unhandle(scheme);
    };
  }

  /** Acquire this target session for one page and initialize it on first use. Return the session and pair with release on departure. */
  function acquire(targetId: string): Session {
    const existing = entries.get(targetId);
    if (existing) { existing.pages += 1; return existing.session; }
    const ses = sessionOf(targetId);
    const undo: Array<() => void> = [installPermissions(ses), guardCanvasSession(ses), installExportTitle(ses)];
    if (targetId !== 'local') undo.push(installRemoteProtocols(ses, targetId));
    const entry: SessionEntry = { session: ses, pages: 1, dispose: () => { for (const run of undo.reverse()) { try { run(); } catch (error) { deps.log(`대상 세션 정리 오류 · ${error instanceof Error ? error.message : String(error)}`); } } } };
    entries.set(targetId, entry);
    return ses;
  }

  /** Release one page. Tear down remote handlers only when the last page leaves. Preserve the default session. */
  function release(targetId: string): void {
    const entry = entries.get(targetId);
    if (!entry) return;
    entry.pages = Math.max(0, entry.pages - 1);
    if (entry.pages > 0 || targetId === 'local') return;
    entries.delete(targetId);
    entry.dispose();
  }

  // ---- One-time storage copy ----

  function copiedHosts(): string[] {
    if (!existsSync(copiedPath())) return [];
    try {
      const saved = JSON.parse(readFileSync(copiedPath(), 'utf8')) as { version?: unknown; hosts?: unknown };
      return saved.version === 1 && Array.isArray(saved.hosts) ? saved.hosts.filter((item): item is string => typeof item === 'string') : [];
    } catch { return []; }
  }

  function markCopied(hostId: string): void {
    try {
      const hosts = [...new Set([...copiedHosts(), hostId])];
      const temporary = `${copiedPath()}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, hosts }), { mode: 0o600 });
      renameSync(temporary, copiedPath());
    } catch (error) { deps.log(`화면 저장값 복사 표시를 적지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
  }

  /**
   * Open a hidden default session page at the renderer URL with preload dump mode, read only this host's keys and close immediately. Return null on failure or timeout.
   * With onlyKey, fetch just '<name>@<host ID>' for legacy pane set recovery.
   */
  function dump(hostId: string, onlyKey?: string): Promise<Record<string, string> | null> {
    return new Promise(resolve => {
      const view = new WebContentsView({ webPreferences: { preload: deps.preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
        session: session.defaultSession, additionalArguments: [`--lair-storage-dump=${hostId}`, ...(onlyKey ? [`--lair-storage-only=${onlyKey}`] : [])] } });
      const contents = view.webContents;
      const id = contents.id;
      let done = false;
      const finish = (items: Record<string, string> | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        dumps.delete(id);
        try { if (!contents.isDestroyed()) contents.close(); } catch { /* Already closed. */ }
        resolve(items);
      };
      const timer = setTimeout(() => finish(null), DUMP_WAIT_MS);
      dumps.set(id, { hostId, finish });
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', event => event.preventDefault());
      contents.once('render-process-gone', () => finish(null));
      contents.once('did-fail-load', () => finish(null));
      contents.loadFile(deps.pagePath, { hash: 'lair-storage-dump' }).catch(() => finish(null));
    });
  }

  /** Recheck the preload-filtered dump for this host's keys and enforce copy limits. */
  function pick(items: unknown, hostId: string): Record<string, string> {
    const result: Record<string, string> = {};
    if (!items || typeof items !== 'object') return result;
    let chars = 0;
    for (const [key, value] of Object.entries(items as Record<string, unknown>)) {
      if (typeof value !== 'string' || !copiesToHost(key, hostId)) continue;
      chars += key.length + value.length;
      if (Object.keys(result).length >= COPY_MAX_KEYS || chars > COPY_MAX_CHARS) break;
      result[key] = value;
    }
    return result;
  }

  /**
   * Before creating the first page, prepare a one-time copy of host-suffixed default storage keys for a new remote session, preserving the originals.
   * Wait for preparation before rendering so the first page's preload writes the values before the renderer reads them.
   */
  function ready(targetId: string): Promise<void> {
    if (targetId === 'local' || copiedHosts().includes(targetId)) return Promise.resolve();
    const running = copying.get(targetId);
    if (running) return running;
    const run = dump(targetId).then(picked => {
      if (!picked) { deps.log('화면 저장값 복사를 건너뛰었어(숨은 페이지가 답하지 않음) · 다음에 다시 시도'); return; }
      if (Object.keys(picked).length) seeds.set(targetId, picked);
      else markCopied(targetId);
    }).finally(() => { copying.delete(targetId); });
    copying.set(targetId, run);
    return run;
  }

  /**
   * Read raw legacy pane sets from default session key 'lair-next.paneSets.v1@<hostId>' via a hidden page on each call regardless of copiedHosts.
   * On timeout or page failure, return ok:false so the caller retries without marking completion. Preserve originals. Return ok:true and raw:null for local or invalid IDs.
   */
  async function legacyPaneSets(hostId: string): Promise<{ ok: boolean; raw: string | null }> {
    if (hostId === 'local' || !/^[0-9a-f-]{36}$/i.test(hostId)) return { ok: true, raw: null };
    const picked = await dump(hostId, PANE_SETS_STORAGE_KEY);
    if (!picked) { deps.log('옛 칸 세트 꺼내기를 건너뛰었어(숨은 페이지가 답하지 않음) · 다음에 다시 시도'); return { ok: false, raw: null }; }
    return { ok: true, raw: picked[`${PANE_SETS_STORAGE_KEY}@${hostId}`] ?? null };
  }

  /** Preload arguments for new renderer pages. Signal when the first page should apply a pending copy. */
  const pageArguments = (targetId: string): string[] => (seeds.has(targetId) ? ['--lair-storage-seed=1'] : []);

  /** Register two synchronous preload queries and return a function to unregister both. Always reply to every sender to avoid blocking preload. */
  function registerIpc(sync: IpcRegister['sync']): () => void {
    // Filter the hidden dump page's entries for its host. Ignore other senders.
    const stopDump = sync('lair:storage-dump', (event, items: unknown) => {
      event.returnValue = true;
      const waiting = dumps.get(event.sender.id);
      if (waiting) waiting.finish(pick(items, waiting.hostId));
    });
    // Mark the one-time copy complete when the first remote page collects it. Preserve original values.
    const stopSeed = sync('lair:storage-seed', event => {
      event.returnValue = null;
      const page = deps.registry.ofContents(event.sender);
      const seed = page ? seeds.get(page.targetId) : undefined;
      if (!page || !seed) return;
      seeds.delete(page.targetId);
      markCopied(page.targetId);
      event.returnValue = seed;
    });
    return () => { stopDump(); stopSeed(); };
  }

  return { sessionOf, acquire, release, ready, pageArguments, registerIpc, legacyPaneSets };
}

export type TargetSessions = ReturnType<typeof createTargetSessions>;
