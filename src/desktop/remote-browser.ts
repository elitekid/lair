import { writeFile } from 'node:fs/promises';
import type { Snapshot } from '../shared/contracts';
import { REMOTE_BROWSER_VIEW_ACTIONS } from '../logic/remote-browser-actions';
import { t as tBrowser } from '../shared/i18n/desktop-browser';
import { wire, WireError } from '../shared/i18n/wire';
import { PREVIEW_PAGE_MENU_ITEMS, type PreviewPageMenuItem } from '../shared/preview-tab';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import type { Origin } from '../host/request-gate';
import { wireRefusal as doorRefusal, type RemoteChannel } from '../host/remote-channels/common';
import { makeDownload } from '../host/remote-channels/downloads';
import { isId } from '../logic/board-changes';
import type { CallBackendOptions } from './backend-link';
import { CHROME_REMOTE_ACTIONS, createChromeRemote, type ChromeRemoteDeps } from './browser/chrome/remote';
import { runRemoteLibrary, sendDownloadFile, SESSION_ID } from './browser/remote-library';
import { runRemoteLoginOffers } from './browser/remote-login-offers';
import { DebuggerTimeout } from './browser/debugger-timeout';
import { remoteModifiersOf } from './browser/remote-view';
import { noteRemoteTabsRead } from './browser/shown-text';
import { attachTabCopy, type TabCopies } from './browser/tab-copy';
import type { RemoteFileInputs, RemoteMark } from './file-input';
import { localizeBrowserInputError, type BoardBrowserShot, type PreviewBrowser } from './preview-browser';

export interface RemoteBrowserDependencies {
  /** App data directory for received files. */
  dataDirectory: string;
  /** Write one main process log line. */
  log(line: string): void;
  /** Runtime request. */
  callBackend(request: unknown, options?: CallBackendOptions | (() => void)): Promise<unknown>;
  /** Runtime options for remote requests. */
  remoteOptions(origin: Origin, remoteBeforePost?: () => void): CallBackendOptions | undefined;
  /** Resolve local preview browsers per request via main-window.ts browserRoutes for all windows, the tab owner or the last focused window. */
  browsers: { all(): PreviewBrowser[]; ownerOf(tabId: string): PreviewBrowser | undefined; local(): PreviewBrowser | undefined };
  /** Share the local window tab copy table from createBrowserIpcDeps in browser/ipc.ts. */
  copies: TabCopies;
  /** Generated text attachments share file-input.ts serialization and conversation checks with local windows. */
  attachBuilt: RemoteFileInputs['attachBuilt'];
  /** Revalidate device credentials like requestGate.backendBeforePost immediately before posting import-text or import-image. */
  backendBeforePost?(origin: Origin): (() => void) | undefined;
  /** Remote marker for the attachment runner derived only from the gate-assigned origin. */
  remoteMark(origin: Origin): RemoteMark | undefined;
  /** Add remote browser captures as board cards and notify changes via addRemoteShot in board.ts. */
  addRemoteShot(origin: Origin, boardId: string, shot: BoardBrowserShot): Promise<{ id: string }>;
  /** Chrome tab viewing for web connections uses the Chrome door opened alongside the Lair command door and remote manager (browser/chrome/remote.ts). */
  chrome: ChromeRemoteDeps;
}

/** Remote browser view ('remote:browser'). */
export function createRemoteBrowserChannels(deps: RemoteBrowserDependencies): Record<'remote:browser', RemoteChannel> {
  const chrome = createChromeRemote(deps.chrome);
  return {
    // Control local browser panel tabs via screenshots and input. Server builds omit the capability because they lack a browser panel.
    'remote:browser': { run: async (origin, [value]) => {
      const request = (value ?? {}) as Record<string, unknown>;
      // Route chrome-* extension views through the Chrome door even in windows without a browser panel.
      if (typeof request.action === 'string' && CHROME_REMOTE_ACTIONS.has(request.action)) return chrome.run(origin, request);
      // Route tab IDs (source.tabId for attachments) to the owning window, otherwise use the last focused local window.
      const routeTab = request.tabId ?? (request.source as { tabId?: unknown } | null | undefined)?.tabId;
      const manager = (typeof routeTab === 'string' ? deps.browsers.ownerOf(routeTab) : undefined) ?? deps.browsers.local();
      if (!manager) throw doorRefusal('rejected', wire('wireRemote.refuse.browserUnavailable'), '이 컴퓨터에서 브라우저 칸을 쓸 수 없어.');
      const invalid = () => doorRefusal('invalid-args', wire('wireRemote.refuse.browserInvalid'), '브라우저 요청 값이 올바르지 않아.');
      const str = (item: unknown, max = 4096, empty = false): string => {
        if (typeof item !== 'string' || item.length > max || (!empty && !item)) throw invalid();
        return item;
      };
      const badSession = () => doorRefusal('invalid-args', wire('wireRemote.attach.badSession'), '첨부할 대화를 확인해 줘.');
      const num = (item: unknown): number => { if (typeof item !== 'number' || !Number.isFinite(item)) throw invalid(); return item; };
      /** Shared normalized rectangle (0–1) validation for attachment and board areas. */
      const rectOf = (item: unknown): { x: number; y: number; width: number; height: number } => {
        const raw = item as Record<string, unknown> | null;
        if (!raw || typeof raw !== 'object') throw invalid();
        const rect = { x: num(raw.x), y: num(raw.y), width: num(raw.width), height: num(raw.height) };
        if (rect.x < 0 || rect.x > 1 || rect.y < 0 || rect.y > 1 || rect.width <= 0 || rect.width > 1 || rect.height <= 0 || rect.height > 1) throw invalid();
        return rect;
      };
      const action = str(request.action, 40);
      // Skip logging frequent login-states save offer polls.
      if (!REMOTE_BROWSER_VIEW_ACTIONS.has(action) && action !== 'input' && action !== 'login-states') deps.log(`원격 브라우저 · ${origin.kind === 'remote' ? origin.deviceName : ''} · ${action}`);
      try {
        switch (action) {
          // View-only clients list existing tabs only because restoring creates tabs, loads URLs and persists changes.
          // While a remote panel polls tabs, briefly delay AI open results for imminent display (shown-text.ts).
          case 'tabs': if (origin.kind === 'remote') noteRemoteTabsRead();
            // Collect tabs across all local windows. Subsequent tab IDs route to the correct window.
            // Restore saved tabs only in the foreground window. Read existing tabs elsewhere.
            {
              const others = deps.browsers.all().filter(browser => browser !== manager);
              if (request.projectKey === undefined) return [manager, ...others].flatMap(browser => browser.allTabs());
              const key = str(request.projectKey);
              const keep = request.restore === false || (origin.kind === 'remote' && origin.permission !== 'full');
              const elsewhere = (await Promise.all(others.map(browser => browser.tabs(key, { restore: false })))).flat();
              return [...await manager.tabs(key, keep ? { restore: false } : undefined), ...elsewhere];
            }
          case 'capture': {
            // Discard nonfinite optional viewer dimensions and clamp size to 200–4000 and scale to 1–2.
            const raw = request.view as { width?: unknown; height?: unknown; scale?: unknown } | undefined;
            const clamp = (value: unknown, low: number, high: number): number | undefined => typeof value === 'number' && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : undefined;
            const [vw, vh, vs] = [clamp(raw?.width, 200, 4000), clamp(raw?.height, 200, 4000), clamp(raw?.scale, 1, 2)];
            const view = vw !== undefined && vh !== undefined && vs !== undefined ? { width: vw, height: vh, scale: vs } : undefined;
            return await manager.remoteCapture(str(request.tabId, 200), request.since === undefined ? undefined : str(request.since, 64, true), request.owner === undefined ? undefined : str(request.owner, 64), view);
          }
          case 'console': return await manager.console(str(request.tabId, 200));
          case 'candidates': {
            const ports = request.ports === undefined ? undefined : Array.isArray(request.ports) && request.ports.length <= 16
              && request.ports.every(port => Number.isInteger(port) && port >= 1 && port <= 65535) ? request.ports as number[] : null;
            if (ports === null) throw invalid();
            return await manager.candidates(str(request.projectKey), str(request.folder), ports);
          }
          case 'view-end': manager.remoteViewEnd(str(request.tabId, 200)); return { ok: true };
          case 'open': return await manager.open(str(request.projectKey), str(request.folder), str(request.url, 4096, true));
          case 'navigate': {
            const target = (request.target ?? {}) as { url?: unknown; action?: unknown };
            if (typeof target.url === 'string') await manager.navigate(str(request.tabId, 200), { url: str(target.url) });
            else if (target.action === 'back' || target.action === 'forward' || target.action === 'reload' || target.action === 'stop') await manager.navigate(str(request.tabId, 200), { action: target.action });
            else throw invalid();
            return { ok: true };
          }
          case 'close': await manager.close(str(request.tabId, 200)); return { ok: true };
          case 'share': await manager.share(str(request.tabId, 200), request.sessionId === null ? null : str(request.sessionId, 200)); return { ok: true };
          case 'takeover':
            // Validate takeover and return like share. The manager returns a user-facing error for tabs outside agent control.
            if (typeof request.on !== 'boolean') throw invalid();
            await manager.takeover(str(request.tabId, 200), request.on);
            return { ok: true };
          case 'width': await manager.setWidth(str(request.tabId, 200), request.width === null ? null : num(request.width)); return { ok: true };
          case 'dialog':
            if (typeof request.accept !== 'boolean') throw invalid();
            // Views before version 69 omit seq. Refuse them because the dialog they showed cannot be confirmed.
            if (request.seq === undefined) throw doorRefusal('invalid-args', wire('wireDoor.refuse.appVersionMismatch'), '이 앱과 연결한 컴퓨터의 앱 버전이 맞지 않아.');
            await manager.answerDialog(str(request.tabId, 200), request.accept, request.text === undefined ? undefined : str(request.text, 10000, true), num(request.seq), true);
            return { ok: true };
          case 'certificate': await manager.continueCertificate(str(request.tabId, 200)); return { ok: true };
          case 'clear-data': {
            // If expectedMode was confirmed, skip clearing while the storage mode differs.
            if (request.expectedMode !== undefined && request.expectedMode !== 'project' && request.expectedMode !== 'shared') throw invalid();
            const cleared = await manager.clearData(str(request.projectKey), request.expectedMode);
            return { ok: true, cleared };
          }
          case 'download-cancel': await manager.downloadCancel(str(request.tabId, 200)); return { ok: true };
          case 'pick-at': {
            if (request.peek !== undefined && typeof request.peek !== 'boolean') throw invalid();
            return await manager.remotePickAt(str(request.tabId, 200), num(request.x), num(request.y), request.peek);
          }
          case 'download-fetch': {
            if (origin.kind !== 'remote') throw invalid();
            const file = manager.downloadFile(str(request.tabId, 200), str(request.id, 64));
            const gone = () => doorRefusal('invalid-args', wire('wireRemote.refuse.browserDownloadGone'), '받은 파일을 찾을 수 없어.');
            if (!file) throw gone();
            return await sendDownloadFile(deps.dataDirectory, origin, file);
          }
          // The following operations require peers advertising 'remote-browser-page'.
          case 'pin':
          case 'mute':
          case 'keep': {
            if (typeof request.on !== 'boolean') throw invalid();
            const tabId = str(request.tabId, 200);
            if (action === 'pin') await manager.pin(tabId, request.on);
            else if (action === 'mute') await manager.mute(tabId, request.on);
            else await manager.keep(tabId, request.on);
            return { ok: true };
          }
          case 'move': {
            if (typeof request.toIndex !== 'number' || !Number.isInteger(request.toIndex) || request.toIndex < 0) throw invalid();
            await manager.move(str(request.tabId, 200), request.toIndex);
            return { ok: true };
          }
          case 'duplicate': return await manager.duplicate(str(request.tabId, 200));
          case 'reopen': return await manager.reopenClosed(str(request.projectKey), str(request.folder));
          case 'zoom': {
            if ((request.step !== 'in' && request.step !== 'out' && request.step !== 'reset') || !manager.zoom) throw invalid();
            await manager.zoom(str(request.tabId, 200), request.step);
            return { ok: true };
          }
          case 'find': {
            const options = (request.options ?? {}) as Record<string, unknown>;
            if (typeof options.forward !== 'boolean' || typeof options.next !== 'boolean') throw invalid();
            return await manager.remotePage.find(str(request.tabId, 200), str(request.owner, 64), str(request.text, 4096, true), { forward: options.forward, next: options.next, gen: num(options.gen) });
          }
          case 'find-stop': await manager.remotePage.stopFind(str(request.tabId, 200), str(request.owner, 64)); return { ok: true };
          case 'page-menu': return await manager.remotePage.menu(str(request.tabId, 200), str(request.press, 64));
          case 'page-action': {
            const known: readonly string[] = PREVIEW_PAGE_MENU_ITEMS;
            // Disallow remote use of local clipboard or developer tools. Web clients copy links and selections to their own clipboard.
            const local = ['link-copy', 'selection-copy', 'image-copy', 'inspect'];
            if (typeof request.item !== 'string' || !known.includes(request.item) || local.includes(request.item) || !manager.pageAction) throw invalid();
            return await manager.pageAction(str(request.tabId, 200), str(request.token), request.item as PreviewPageMenuItem);
          }
          case 'pdf': {
            if (origin.kind !== 'remote') throw invalid();
            const pdf = await manager.remotePage.pdf(str(request.tabId, 200));
            return await makeDownload(deps.dataDirectory, origin.deviceId, pdf.name, 'page.pdf', destination => writeFile(destination, pdf.data));
          }
          case 'input': {
            const raw = (request.input ?? {}) as Record<string, unknown>;
            const tabId = str(request.tabId, 200);
            if (raw.type === 'mouse') {
              if (raw.phase !== 'down' && raw.phase !== 'up' && raw.phase !== 'move') throw invalid();
              if (raw.button !== undefined && raw.button !== 'left' && raw.button !== 'right' && raw.button !== 'middle') throw invalid();
              const mouseModifiers = remoteModifiersOf(raw.modifiers);
              if (mouseModifiers === null) throw invalid();
              await manager.remoteInput(tabId, { type: 'mouse', phase: raw.phase, x: num(raw.x), y: num(raw.y), ...(raw.button ? { button: raw.button } : {}),
                ...(mouseModifiers ? { modifiers: mouseModifiers } : {}),
                ...(raw.clickCount === undefined ? {} : { clickCount: num(raw.clickCount) }), ...(raw.press === undefined ? {} : { press: str(raw.press, 64) }) });
            } else if (raw.type === 'wheel') {
              await manager.remoteInput(tabId, { type: 'wheel', x: num(raw.x), y: num(raw.y), dx: num(raw.dx), dy: num(raw.dy) });
            } else if (raw.type === 'key') {
              const modifiers = remoteModifiersOf(raw.modifiers);
              if (modifiers === null) throw invalid();
              // Include selected text on copy and cut. Older viewers ignore the extra field.
              const copied = await manager.remoteInput(tabId, { type: 'key', key: str(raw.key, 40), ...(modifiers ? { modifiers } : {}) });
              if (copied !== undefined) return { ok: true, copied };
            } else if (raw.type === 'text') {
              // Let preview-browser count code points and report its specific length error. An earlier UTF-16 limit would mask it.
              if (typeof raw.text !== 'string') throw invalid();
              await manager.remoteInput(tabId, { type: 'text', text: raw.text });
            } else throw invalid();
            return { ok: true };
          }
          case 'attach': {
            // Mirror local 'lair:browser-attach-image' in file-input.ts including its available conversation check.
            const sessionId = str(request.sessionId, 64);
            const source = (request.source ?? {}) as { tabId?: unknown; dataUrl?: unknown; name?: unknown; rect?: unknown };
            if (source.name !== undefined && typeof source.name !== 'string') throw invalid();
            const name = typeof source.name === 'string' && source.name ? source.name : undefined;
            if (typeof source.dataUrl === 'string' && source.dataUrl.length > 8 * 1024 * 1024) throw doorRefusal('invalid-args', wire('wireRemote.refuse.browserImageTooBig'), '첨부할 그림이 너무 커(8MB 이하).');
            // Accept normalized rect (0–1) only with a tab.
            let rect: { x: number; y: number; width: number; height: number } | undefined;
            if (source.rect !== undefined) {
              if (typeof source.tabId !== 'string') throw invalid();
              rect = rectOf(source.rect);
            }
            const image = typeof source.tabId === 'string' ? { tabId: str(source.tabId, 200), ...(rect ? { rect } : {}) } : typeof source.dataUrl === 'string' ? { dataUrl: source.dataUrl } : null;
            if (!image) throw invalid();
            if (!SESSION_ID.test(sessionId)) throw badSession();
            const options = deps.remoteOptions(origin);
            const available = async (): Promise<void> => {
              const state = await deps.callBackend({ kind: 'snapshot', sessionId }, options) as Snapshot;
              if (!state.session || state.session.id !== sessionId || state.sessionRun?.block) {
                const block = state.sessionRun?.block;
                const reason = block?.text;
                throw reason ? block?.i18n ? new WireError(block.i18n, reason) : new Error(reason) : badSession();
              }
              if (1 > (state.sessionRun?.attachSlots ?? 0)) throw doorRefusal('invalid-args', wire('wireRemote.attach.limit16'), `한 요청에 ${ATTACHMENTS_PER_REQUEST}개까지 첨부할 수 있어.`);
            };
            await available();
            const bytes = await manager.imageBytes(image);
            await available();
            // Recheck the gate before saving as for attach-tab. Skip canceled requests and devices whose credentials changed during capture.
            return await deps.callBackend({ kind: 'import-image', sessionId, bytes, ...(name ? { name } : {}) }, deps.remoteOptions(origin, deps.backendBeforePost?.(origin))) as Snapshot;
          }
          // The next three operations require 'remote-browser-copy'. The gate already blocks view-only devices from these mutations.
          case 'attach-tab': {
            // Mirror local 'lair:browser-attach-tab'. tab-copy.ts checks ownership by other conversations and project boundaries.
            const sessionId = str(request.sessionId, 64);
            const tabId = str(request.tabId, 200);
            if (request.language !== undefined && request.language !== 'ko' && request.language !== 'en') throw invalid();
            if (!SESSION_ID.test(sessionId)) throw badSession();
            return await attachTabCopy({ copies: deps.copies, copyView: manager.copyView?.bind(manager) }, tabId, request.language,
              make => deps.attachBuilt(sessionId, make, deps.remoteMark(origin), deps.backendBeforePost?.(origin)));
          }
          case 'attach-check': {
            const sessionId = str(request.sessionId, 64);
            const ids = request.attachmentIds;
            if (!Array.isArray(ids) || ids.length > ATTACHMENTS_PER_REQUEST || !ids.every((id): id is string => typeof id === 'string' && id.length <= 64)) throw invalid();
            if (!SESSION_ID.test(sessionId)) throw badSession();
            // Check conversation visibility before reading its attachment table.
            const state = await deps.callBackend({ kind: 'snapshot', sessionId }, deps.remoteOptions(origin)) as Snapshot;
            if (!state.session || state.session.id !== sessionId) throw badSession();
            // Look up attached tabs across all windows to avoid treating background tabs as closed.
            const views = deps.browsers.all().filter(browser => browser.copyView);
            const copyView = views.length ? (tabId: string) => { for (const browser of views) { const view = browser.copyView!(tabId); if (view) return view; } return null; } : undefined;
            if (!copyView) throw new WireError(wire('wireRemote.browser.copy.noBridge'), tBrowser('desktopBrowser.copy.noBridge'));
            return await deps.copies.check(copyView, sessionId, ids);
          }
          case 'board-shot': {
            // The board is app-wide. Apply the same device restrictions as runtime.ts board uploads, excluding phones.
            if (origin.kind !== 'remote') throw invalid();
            if (origin.deviceKind === 'phone') throw doorRefusal('unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
            const tabId = str(request.tabId, 200);
            if (!isId(request.boardId)) throw invalid();
            const rect = request.rect === undefined ? undefined : rectOf(request.rect);
            const shot = await manager.remoteBoardShot(tabId, rect);
            return { cardId: (await deps.addRemoteShot(origin, request.boardId, shot)).id };
          }
          default: {
            // Reject undefined for operations outside the library, history candidate and storage mode module.
            const library = await runRemoteLibrary(action, request, origin, { dataDirectory: deps.dataDirectory, manager });
            if (library !== undefined) return library;
            // Reject undefined for operations outside login save offers ('remote-browser-login-offers').
            const login = await runRemoteLoginOffers(action, request, manager);
            if (login === undefined) throw invalid();
            return login;
          }
        }
      } catch (error) {
        if (error instanceof DebuggerTimeout) {
          throw new WireError(typeof error.label === 'string' ? wire('wireRemote.browser.stepTimedOut', { label: error.label }) : wire('wireRemote.browser.captureTimedOut'), error.message);
        }
        throw localizeBrowserInputError(error);
      }
    } },
  };
}
