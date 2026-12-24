import { nativeImage, type IpcMainEvent, type IpcMainInvokeEvent, type NativeImage } from 'electron';
import { dirname, join } from 'node:path';
import { BOARD_MAX_CARDS, type BoardCard, type BoardScreenCaptureKind } from '../shared/contracts';
import type { BoardDragItem } from '../shared/board-types';
import type { CaptureShortcutState } from '../shared/keybindings';
import { isId } from '../logic/board-changes';
import { t } from '../shared/i18n/desktop';
import { createBoardRecording } from './board-recording';
import type { ShownArea } from './browser/shown-area';
import { createCaptureAiActions, type CaptureAiActions } from './capture-ai-actions';
import { createCaptureOverlay, isWayland, PARTITION, type CaptureSink } from './capture-overlay';
import type { IpcRegister } from './ipc-register';
import type { BoardBrowserShot, PreviewBrowser } from './preview-browser';
import type { PageContext } from './targets/window-registry';

// Register board capture, recording, global shortcut and drag-out IPC. These app-targeted channels share one handler
// across local and connected windows (guest-board-capture.ts). Always capture the local screen.
// Pin routeOf at request start for saves, board lists and drag paths, using the local backend or the requesting page's host connection.
export const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const VERSION_MAX = 1_000_000;
/** Create the small PNG drag icon once on first use. */
const DRAG_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const CAPTURE_KINDS: readonly BoardScreenCaptureKind[] = ['area', 'window', 'display'];

/** Keep valid renderer drag items. Return null for malformed lists or invalid counts. */
export function dragItemsOf(items: unknown): BoardDragItem[] | null {
  if (!Array.isArray(items) || items.length < 1 || items.length > BOARD_MAX_CARDS) return null;
  const valid: BoardDragItem[] = [];
  // Drop malformed entries and drag the rest.
  for (const item of items as Array<{ cardId?: unknown; version?: unknown } | null>) {
    const cardId = item?.cardId;
    const version = item?.version;
    if (typeof cardId !== 'string' || !CARD_ID.test(cardId) || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || version > VERSION_MAX) continue;
    valid.push({ cardId, version });
  }
  return valid;
}

/** Start global shortcuts once after app readiness and dispose only owned keys on quit. ai exposes shared overlay and recording functions to app.capture-state, app.board-record and related actions. */
export interface BoardCaptureShortcut { start(): void; dispose(): void; state(): CaptureShortcutState; set(input: unknown): Promise<CaptureShortcutState>; ai: CaptureAiActions }

export interface BoardCaptureDependencies {
  handle: IpcRegister['handle'];
  on: IpcRegister['on'];
  dataDirectory: string;
  /** OS capture picker files (dist/capture). */
  captureFiles: { page: string; preload: string };
  log(line: string): void;
  /** Throw if the app is closing. */
  guard(): void;
  /** Resolve the sender's preview browser once at entry and retain it across awaits. */
  browserOf(event: IpcMainInvokeEvent): PreviewBrowser | undefined;
  /** Visible preview pages of all work windows. */
  previewAreas(projectKey: string): ShownArea[];
  /** Resolve sender page context once at entry and use it for routing across awaits. */
  sourceOf(event: IpcMainInvokeEvent | IpcMainEvent): PageContext | null;
  /** Front workspace page when the global shortcut fires. Null routes to the local board. */
  frontPage(): PageContext | null;
  /** Focus the requesting window after capture or recording adds a card. */
  raise(ctx: PageContext | null): void;
  /** Use the local board for null or 'local' context and the host upload connection otherwise. */
  routeOf(ctx: PageContext | null): CaptureRoute;
  /** Resolve card IDs and versions to local drag paths for the request target. Skip unavailable files without disk reads. */
  dragFiles(ctx: PageContext | null, items: BoardDragItem[]): string[];
  /** Current app shortcuts for detecting capture and recording keys held by other programs. */
  appKeys(): Readonly<Record<string, readonly string[]>>;
  showCaptureShortcuts(outside: boolean): void;
}

/** Board route and Lair browser capture storage for one capture. Each route adds cards and notifies the requester. */
export interface CaptureRoute extends CaptureSink {
  /** Add a browser capture card. Forward boardId unchanged for validation at save time. */
  addBrowserShot(boardId: unknown, shot: BoardBrowserShot): Promise<BoardCard>;
}

/** Register capture, recording, shortcut and drag IPC and return global shortcut controls. */
export function registerBoardCapture(deps: BoardCaptureDependencies): BoardCaptureShortcut {
  const { guard } = deps;

  // Pin routeOf at capture or recording start so page loss or target changes cannot redirect results.
  deps.handle('lair:board-capture-browser', async (event, boardId: unknown) => {
    guard();
    const route = deps.routeOf(deps.sourceOf(event));
    const browser = deps.browserOf(event);
    if (!browser) throw new Error(t('desktop.browser.noWindow'));
    return route.addBrowserShot(boardId, await browser.boardCapture());
  });

  deps.handle('lair:board-pick-browser-area', async (event, boardId: unknown): Promise<void> => {
    guard();
    const route = deps.routeOf(deps.sourceOf(event));
    const browser = deps.browserOf(event);
    if (!browser) throw new Error(t('desktop.browser.noWindow'));
    // Await startup only. Add a card and notify on completion. Cancellation adds nothing.
    await browser.boardArea((shot, error) => {
      if (!shot) { if (error) deps.log(`보드 영역 캡처 실패 · ${(error as Error)?.message ?? error}`); return; }
      route.addBrowserShot(boardId, shot).catch(failure => deps.log(`보드 카드 추가 실패 · ${(failure as Error)?.message ?? failure}`));
    });
  });

  // OS screen, window and region capture always use the local display (target 'app'). Pin only the upload destination to the requester.
  const capture = createCaptureOverlay({
    on: deps.on,
    dataDirectory: deps.dataDirectory,
    files: deps.captureFiles,
    log: line => deps.log(line),
    listBoards: () => deps.routeOf(null).listBoards(),
    addImage: (boardId, input) => deps.routeOf(null).addImage(boardId, input),
    shortcutSink: () => deps.routeOf(deps.frontPage()),
    appKeys: () => deps.appKeys(),
    showCaptureShortcuts: deps.showCaptureShortcuts,
    // Global recording key. Access recording only after constructing this object.
    recording: {
      active: () => recording.active(),
      ownedBy: targetId => recording.ownedBy(targetId),
      record: async (boardId, kind, sink) => { guard(); return recording.record(boardId, kind, undefined, sink, sink?.targetId ?? 'local'); },
      stop: () => recording.stop(),
    },
  });

  // The recording bar page shares the picker directory. Only local windows use it, so omit it from remote requests.
  const recording = createBoardRecording({
    on: deps.on,
    dataDirectory: deps.dataDirectory,
    files: { page: join(dirname(deps.captureFiles.page), 'record-bar.html'), preload: join(dirname(deps.captureFiles.preload), 'record-bar-preload.cjs') },
    partition: PARTITION,
    log: line => deps.log(line),
    claim: () => capture.claim(),
    permission: () => capture.permission(),
    // Pass the pinned sink so preflight checks the requesting target's boards.
    pickSource: (boardId, kind, sourceId, preset, sink) => capture.pickRecordSource(boardId, kind, sourceId, preset, sink),
    allowRecorder: (contents, pageUrl) => capture.allowRecorder(contents, pageUrl),
    // Notify the requester after insertion. Host or publish handles other windows. Bundled posters need no needThumb.
    addClip: (boardId, file) => deps.routeOf(null).addClip(boardId, file),
  });

  deps.handle('lair:board-record', async (event, boardId: unknown, kind: unknown, sourceId: unknown) => {
    guard();
    if (!isId(boardId) || !CAPTURE_KINDS.includes(kind as BoardScreenCaptureKind)
      || (sourceId !== undefined && sourceId !== null && (typeof sourceId !== 'string' || sourceId.length > 512))) throw new Error(t('desktop.screen.untrusted'));
    const ctx = deps.sourceOf(event);
    const begun = Date.now();
    // Log results like the shortcut path to trace failures after cancelling long recordings.
    const result = await recording.record(boardId, kind as BoardScreenCaptureKind, typeof sourceId === 'string' && sourceId ? sourceId : undefined, deps.routeOf(ctx), ctx?.targetId ?? 'local')
      .catch(error => { deps.log(`board record: kind=${kind} ms=${Date.now() - begun} result=failed:${(error as Error)?.message ?? error}`); throw error; });
    deps.log(`board record: kind=${kind} ms=${Date.now() - begun} result=${result.status}${result.status === 'blocked' ? `:${result.reason}` : ''}`);
    if (result.status === 'added') deps.raise(ctx);
    return result;
  });
  // Only the originating target can stop or cancel. Others see no active recording. Direct bar and tray stops bypass this path.
  deps.handle('lair:board-record-status', event => recording.ownedBy(deps.sourceOf(event)?.targetId ?? 'local')
    ? recording.stoppableAt() ?? 0 : null);
  deps.handle('lair:board-record-stop', async (event, startedAt?: unknown) => {
    if (!recording.ownedBy(deps.sourceOf(event)?.targetId ?? 'local')) return false;
    if (startedAt !== undefined && (typeof startedAt !== 'number' || startedAt !== recording.stoppableAt())) return false;
    await recording.stop();
    return true;
  });
  deps.handle('lair:board-record-cancel', async event => { if (recording.ownedBy(deps.sourceOf(event)?.targetId ?? 'local')) recording.cancel(); });
  deps.handle('lair:board-record-system-picker', async () => isWayland());

  deps.handle('lair:board-capture-screen', async (event, boardId: unknown, kind: unknown, sourceId: unknown) => {
    guard();
    if (!isId(boardId) || !CAPTURE_KINDS.includes(kind as BoardScreenCaptureKind)
      || (sourceId !== undefined && sourceId !== null && (typeof sourceId !== 'string' || sourceId.length > 512))) throw new Error(t('desktop.screen.untrusted'));
    // Capture visible content including Lair windows.
    const ctx = deps.sourceOf(event);
    const begun = Date.now();
    const result = await capture.captureScreen(boardId, kind as BoardScreenCaptureKind, typeof sourceId === 'string' && sourceId ? sourceId : undefined, undefined, deps.routeOf(ctx))
      .catch(error => { deps.log(`board capture: kind=${kind} ms=${Date.now() - begun} result=failed:${(error as Error)?.message ?? error}`); throw error; });
    deps.log(`board capture: kind=${kind} ms=${Date.now() - begun} result=${result.status}${result.status === 'blocked' ? `:${result.reason}` : ''}`);
    if (result.status === 'added') deps.raise(ctx);
    return result;
  });
  deps.handle('lair:board-list-windows', async (_event, forRecord?: unknown) => { guard(); return capture.listWindows(forRecord === true); });
  deps.handle('lair:board-capture-permission', () => capture.permission());
  deps.handle('lair:board-open-capture-permission', async () => { guard(); await capture.openPermission(); });
  deps.on('lair:board-capture-target', (event, boardId: unknown) => {
    if (isId(boardId)) capture.setTarget(boardId, deps.sourceOf(event)?.targetId);
  });
  // Renderer IPC and AI app.capture-shortcut-* actions share handlers.
  const shortcutSet = async (input: unknown): Promise<CaptureShortcutState> => {
    guard();
    const value = input as { enabled?: unknown; accelerator?: unknown; record?: unknown } | null;
    if (!value || typeof value.enabled !== 'boolean' || typeof value.accelerator !== 'string') throw new Error(t('desktop.screen.untrusted'));
    // Optional record key must have the same shape if present.
    const record = value.record as { enabled?: unknown; accelerator?: unknown } | null | undefined;
    if (record !== undefined && record !== null && (typeof record !== 'object' || typeof record.enabled !== 'boolean' || typeof record.accelerator !== 'string')) throw new Error(t('desktop.screen.untrusted'));
    return capture.setShortcut({ enabled: value.enabled, accelerator: value.accelerator, ...(record ? { record: { enabled: record.enabled as boolean, accelerator: record.accelerator as string } } : {}) });
  };
  deps.handle('lair:capture-shortcut-get', () => capture.shortcutState());
  deps.handle('lair:capture-shortcut-set', async (_event, input: unknown) => shortcutSet(input));

  let icon: NativeImage | null = null;
  // Avoid backend, table and disk reads at drag start. Pass only paths derived from card IDs and versions.
  deps.on('lair:board-start-drag', (event, items: unknown, iconData?: unknown) => {
    const valid = dragItemsOf(items);
    if (!valid) return;
    const files = deps.dragFiles(deps.sourceOf(event), valid);
    if (!files.length) return;
    // Use the renderer's small thumbnail only for valid PNG data URLs, otherwise use the default icon.
    let dragIcon: NativeImage | null = null;
    if (typeof iconData === 'string' && iconData.startsWith('data:image/png;base64,') && iconData.length <= 200000) {
      try {
        const made = nativeImage.createFromDataURL(iconData);
        if (!made.isEmpty()) dragIcon = made;
      } catch { /* Use the default icon. */ }
    }
    if (!dragIcon) dragIcon = icon ??= nativeImage.createFromDataURL(DRAG_ICON);
    // Electron requires file. Include files for multiple items, in which case file is ignored.
    try { event.sender.startDrag({ file: files[0]!, ...(files.length > 1 ? { files } : {}), icon: dragIcon }); }
    catch (error) { deps.log(`보드 끌어내기 시작 실패 · ${(error as Error)?.message ?? error}`); }
  });

  // AI app actions in the local host main process share renderer overlay and recording functions without extra state or subscriptions.
  const ai = createCaptureAiActions({ guard, listBoards: () => deps.routeOf(null).listBoards(), overlay: capture, recording, previewAreas: deps.previewAreas });

  return { start: () => capture.startShortcut(), dispose: () => { recording.dispose(); capture.dispose(); }, state: () => capture.shortcutState(), set: shortcutSet, ai };
}
