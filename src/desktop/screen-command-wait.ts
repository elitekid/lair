import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { Send } from './targets/send';
import type { PageContext, WindowRegistry } from './targets/window-registry';
import { APP_COMMANDS, MAIN_COMMANDS } from '../shared/contracts';
import { COMMAND_INFO } from '../shared/commands';
import { SCREEN_AI_COMMANDS, SCREEN_TERMINAL_NOT_FOUND, type ScreenAiCommand, type ScreenAiCommandId } from '../shared/screen-ai-commands';
import { isWireText, wire, wireLocal, type WireText } from '../shared/i18n/wire';
import { screenCommandNeedsVisibleWindow } from '../logic/screen-command-visibility';
import { screenCommandWaitMs } from '../logic/screen-command-wait-ms';
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_COMMAND_WAITS_MAX,SCREEN_PREVIEW_ARG, type ScreenCommandCall, type ScreenCommandResult } from '../shared/app-action-wire';

/**
 * Allow all renderer commands, AI-only commands and view-level main process commands that the renderer invokes through runMenuCommand
 * (zoom in and out). Exclude other main process commands such as window lifecycle, backup and restart.
 */
const SCREEN_ACCEPTED: ReadonlySet<string> = new Set<string>([
  ...APP_COMMANDS,
  ...Object.keys(SCREEN_AI_COMMANDS),
  ...MAIN_COMMANDS.filter(id => COMMAND_INFO[id].ai === 'view'),
]);

/** Maximum renderer failure message length in characters. Replace longer messages entirely with fixed text. */
const SCREEN_FAILURE_MESSAGE_MAX = 4096;
/** Send lair:app-command-hurry this long before the deadline so the renderer can reply with its current state. */
const HURRY_BEFORE_MS = 3000;

/** Call history size and lifetime. Purge expired entries on insertion and lookup without a timer. */
const CALLS_MAX = 64;
const CALLS_TTL_MS = 10 * 60_000;

/**
 * For screen.call-result, pending means still waiting and unknown means the wait ended without a reply.
 * phase distinguishes a side-effect-free preview before approval from an actual run.
 */
export interface ScreenCallRecord { status: 'pending' | 'unknown' | 'done' | 'failed'; phase: 'preview' | 'run'; result?: Record<string, unknown>; code?: string }

/**
 * Accept late replies only from the same page (ctx) or connection (remote). Reject them when both are absent after document removal.
 * command is the original name and sentContentsId the last page sent to, including retries. settleSwitch requires both to match.
 */
interface LedgerCall extends ScreenCallRecord { command: string; sessionId?: string; ctx?: PageContext; remote?: RemoteScreenTarget; sentContentsId?: number; expiresAt: number }

/**
 * Connected windows retain a one-time late relay by callId (document, original command and sender) for the host's history lifetime.
 * switchOnly follows a started reply. Switching replaces the document, so preserve the relay across navigation and accept only settleSwitch results.
 */
interface LateRelay { ctx: PageContext; command: string; send: (result: ScreenCommandResult) => void; switchOnly?: true; expiresAt: number }

const screenSpec = (command: string): ScreenAiCommand | undefined => (Object.hasOwn(SCREEN_AI_COMMANDS, command) ? SCREEN_AI_COMMANDS[command as ScreenAiCommandId] : undefined);

/** Track mutations only. A true reservation flag marks a preview. Runs after approval carry the preview ID. */
const trackedPhase = (call: ScreenCommandCall): 'preview' | 'run' | undefined => {
  if (screenSpec(call.command)?.ai === 'read') return undefined;
  return call.args?.[SCREEN_PREVIEW_ARG] === true ? 'preview' : 'run';
};

/** Commands targeting a global PTY ID retry other windows on the same target if the terminal is missing in the first window. */
const TERMINAL_BY_ID: ReadonlySet<string> = new Set(['terminal-read', 'terminal-input', 'terminal-close']);
/** Match the shared terminal absence code in data.reason from src/renderer/screen-ai-terminal.ts independently of display text. */
const TERMINAL_NOT_FOUND = SCREEN_TERMINAL_NOT_FOUND;
const terminalMissing = (result: ScreenCommandResult): boolean => !result.ok && result.data?.reason === TERMINAL_NOT_FOUND;
/**
 * executeAi in src/renderer/screen-commands.ts rejects before dispatch for overlays, startup, settings or missing initial state.
 * No handler has run, so terminal retries can safely move to the next window.
 */
const BEFORE_HANDLER: ReadonlySet<string> = new Set(['blocked', 'hidden', 'not-ready']);
const skippedBeforeHandler = (result: ScreenCommandResult): boolean => !result.ok && BEFORE_HANDLER.has(result.code);

export interface ScreenCommandWaitDeps {
  /** Target ID for renderer commands ('local' or the host ID for connected windows). */
  targetId: string;
  /** Most recently focused workspace page for this target or null. Select once per send. */
  lastFocused: WindowRegistry['lastFocused'];
  /** Check that the pinned page is still live with the same contents and ID. */
  isLive: WindowRegistry['isLive'];
  /** Sender context only for replies from the exact URL of a registered workspace page. */
  fromSender: WindowRegistry['fromSender'];
  /** Send only to the pinned page and return true on dispatch. */
  toOwner: Send['toOwner'];
  /** Subscribe to page removal, including same-window switches, to end pending waits immediately. Returns an unsubscribe function. */
  onRemove: WindowRegistry['onRemove'];
  /** Expected renderer document URL. Treat other URLs as unready. */
  pageUrl: string;
  /** IPC registration matching handle in ipc-register. */
  handle(channel: 'lair:app-command-reply', listener: (event: IpcMainInvokeEvent, value: unknown) => unknown): () => void;
  /** Send to one connection with id equal to callId. The gateway reports via remoteSent. Without a sender (guest process), return no-window. */
  sendToDevice?(id: string, call: ScreenCommandCall, target: RemoteScreenTarget): void;
  /**
   * Live workspace pages filtered by target ID, used only to locate a guest page named by call.pageId in a host command.
   * Without this list, reject targeted commands as missing instead of redirecting to the front window.
   */
  pages?: WindowRegistry['pages'];
}

/** One live workspace page for a target with window, contents and context. */
type PageEntry = NonNullable<ReturnType<WindowRegistry['lastFocused']>>;

/** Originating remote connection and, in protocol version 31, the guest page that initiated the request. */
export interface RemoteScreenTarget { deviceId: string; connectionId: string; doorInstanceId: string; pageId?: number }

/**
 * Bind AI renderer command waits to callId and the page context pinned at dispatch. Finish on the first reply, timeout,
 * reload or window close. Remove the map entry, timer and subscriptions on completion.
 */
export function createScreenCommandWait(deps: ScreenCommandWaitDeps) {
  const { pageUrl } = deps;
  // Local waits hold the pinned page context (ctx). Remote waits hold the receiving connection (remote).
  const screenWaits = new Map<string, { ctx?: PageContext; remote?: RemoteScreenTarget; finish: (result: ScreenCommandResult) => void }>();
  const screenNotReady = (message: string, messageI18n: WireText): ScreenCommandResult => ({ ok: false, code: 'not-ready', message, messageI18n });
  /** Timeout, reload or close after dispatch leaves execution uncertain, distinct from not-ready. */
  const screenUnconfirmed = (callId: string, known?: 'preview' | 'run'): ScreenCommandResult => {
    // Reads and forwarded commands lack local history, so use the supplied phase. Only actual runs need lookup and no-retry guidance since previews have no side effects.
    const phase = known ?? calls.get(callId)?.phase;
    const key = phase === 'run' ? 'wireDoor.appAction.screenUnconfirmed' : phase === 'preview' ? 'wireDoor.appAction.screenUnconfirmedPreview' : 'wireDoor.appAction.screenUnconfirmedRead';
    const messageI18n = wire(key, { lookupArgs: `{callId: ${callId}}` });
    return { ok: false, code: 'unconfirmed', message: wireLocal(messageI18n, '', 'en'), messageI18n };
  };
  /** afterScreenReplies maps webContents IDs to callbacks that each run once after all waits for that window finish. */
  const afterReplies = new Map<number, Array<() => void>>();
  // Pin the preview's front page by pinKey for each phone approval card. Run only in that window after approval and clear the pin.
  // Keep at most the pending card limit, evicting oldest first. Evicted runs fail with page-gone without redirecting.
  const pinnedPages = new Map<string, number>();
  const PINNED_PAGES_MAX = 32;
  const waiting = (contentsId: number): boolean => [...screenWaits.values()].some(wait => wait.ctx?.contentsId === contentsId);
  const runAfter = (contentsId: number): void => {
    if (waiting(contentsId)) return;
    const queued = afterReplies.get(contentsId);
    if (!queued) return;
    afterReplies.delete(contentsId);
    // Run remaining callbacks even if one throws, then propagate the error.
    for (const fn of queued) {
      try { fn(); } catch (error) { queueMicrotask(() => { throw error; }); }
    }
  };
  /**
   * Invoke fn once immediately if this webContents has no waits, otherwise after all replies, timeouts, reloads or window closures.
   * Use existing finish callbacks. Every wait has a timeout, so fn always runs without a separate timer.
   */
  function afterScreenReplies(contentsId: number, fn: () => void): void {
    if (!waiting(contentsId)) { fn(); return; }
    afterReplies.set(contentsId, [...(afterReplies.get(contentsId) ?? []), fn]);
  }
  /** Local backend mutation and preview history by callId. Entries start pending and finish done, failed or unknown. */
  const calls = new Map<string, LedgerCall>();
  /** Connected windows can relay one final document reply after unconfirmed or switch result after started. Insertion order matches expiration order. */
  const lateRelays = new Map<string, LateRelay>();
  /**
   * Watch documents with pending late replies (contentsId to unsubscribe). Reloads preserve pageId, so track document changes separately.
   * Use one watcher per contents and release it after the last entry disappears through navigation, reply, expiration or eviction.
   */
  const documentWatches = new Map<number, { stop: () => void; expire: (at: number) => void }>();
  function releaseWatches(): void {
    const waitingOn = new Set<number>();
    for (const entry of calls.values()) if (entry.status === 'unknown' && entry.ctx) waitingOn.add(entry.ctx.contentsId);
    // started relays (switchOnly) neither install nor retain document watchers.
    for (const relay of lateRelays.values()) if (!relay.switchOnly) waitingOn.add(relay.ctx.contentsId);
    for (const [contentsId, watch] of documentWatches) {
      if (waitingOn.has(contentsId)) continue;
      documentWatches.delete(contentsId);
      watch.stop();
    }
  }
  /**
   * Clear ctx on main-frame navigation, renderer death or contents destruction to reject late replies and preserve unknown status.
   * Wake once at the latest expiry for these contents so watchers last at most 10 minutes even without further calls.
   */
  function watchDocument(contents: WebContents, contentsId: number, expiresAt: number): void {
    const existing = documentWatches.get(contentsId);
    if (existing) { existing.expire(expiresAt); return; }
    if (contents.isDestroyed()) return;
    let timer: NodeJS.Timeout | undefined;
    const gone = (): void => {
      for (const entry of calls.values()) if (entry.ctx?.contentsId === contentsId) delete entry.ctx;
      // Preserve started relays (switchOnly) because switching replaces this document and settleSwitch delivers the result.
      for (const [callId, relay] of lateRelays) if (relay.ctx.contentsId === contentsId && !relay.switchOnly) lateRelays.delete(callId);
      releaseWatches();
    };
    const onNavigate = (event: { isMainFrame?: boolean; isSameDocument?: boolean }): void => { if (event.isMainFrame && !event.isSameDocument) gone(); };
    const expire = (at: number): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(dropExpired, Math.max(0, at - Date.now()) + 50);
      timer.unref?.();
    };
    contents.on('did-start-navigation', onNavigate);
    contents.on('render-process-gone', gone);
    contents.once('destroyed', gone);
    expire(expiresAt);
    documentWatches.set(contentsId, {
      expire,
      stop: () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        if (contents.isDestroyed()) return;
        contents.removeListener('did-start-navigation', onNavigate);
        contents.removeListener('render-process-gone', gone);
        contents.removeListener('destroyed', gone);
      },
    });
  }
  function dropExpired(): void {
    const now = Date.now();
    for (const [callId, entry] of calls) if (entry.expiresAt <= now) calls.delete(callId);
    for (const [callId, relay] of lateRelays) if (relay.expiresAt <= now) lateRelays.delete(callId);
    releaseWatches();
  }
  /** Record pending just before dispatch. Evict the oldest nonpending entries first. The concurrent wait limit bounds pending entries. */
  function track(callId: string, phase: 'preview' | 'run', command: string, owner: Pick<LedgerCall, 'sessionId' | 'remote'>): void {
    dropExpired();
    calls.delete(callId);
    calls.set(callId, { ...owner, command, status: 'pending', phase, expiresAt: Date.now() + CALLS_TTL_MS });
    while (calls.size > CALLS_MAX) {
      let victim: string | undefined;
      for (const [id, entry] of calls) if (entry.status !== 'pending') { victim = id; break; }
      calls.delete(victim ?? calls.keys().next().value!);
    }
    releaseWatches();
  }
  /** Finalize a pending entry. Keep unconfirmed as unknown and allow a late reply from ctx only if the document survives. */
  function conclude(callId: string, result: ScreenCommandResult, ctx?: PageContext): void {
    const entry = calls.get(callId);
    if (!entry || entry.status !== 'pending') return;
    entry.expiresAt = Date.now() + CALLS_TTL_MS;
    if (!result.ok && result.code === 'unconfirmed') {
      entry.status = 'unknown';
      if (ctx) entry.ctx = ctx;
      return;
    }
    fill(entry, result);
  }
  /**
   * Apply late replies to unknown or done entries marked started. Leave entries untouched for unreadable or uncertain replies.
   * Only settle started with a definitive result (ok and done or a failure other than unconfirmed). Merge new data over existing computer name and callId.
   * Use the same logic for remoteReply from a connected window's started relay and local settleSwitch results.
   */
  function settle(entry: LedgerCall, result: ScreenCommandResult | undefined): boolean {
    const started = entry.status === 'done' && entry.result?.status === 'started';
    if ((entry.status !== 'unknown' && !started) || !result || (!result.ok && result.code === 'unconfirmed') || (started && result.ok && result.status === 'started')) return false;
    const prior = started ? entry.result?.data as Record<string, unknown> | undefined : undefined;
    delete entry.result;
    delete entry.code;
    fill(entry, prior ? { ...result, data: { ...prior, ...result.data } } : result);
    releaseWatches();
    return true;
  }
  function fill(entry: LedgerCall, result: ScreenCommandResult): void {
    if (result.ok) {
      entry.status = 'done';
      entry.result = { status: result.status, ...(result.undo ? { undo: result.undo } : {}), ...(result.data ? { data: result.data } : {}) };
    } else {
      entry.status = 'failed';
      entry.code = result.code;
      if (result.data) entry.result = { data: result.data };
    }
  }
  /**
   * Record the final main process computer switch result. The renderer waits only 7 seconds and may return started or unconfirmed first.
   * Fill pending immediately if the switch finishes first. conclude preserves it. Use settle for unknown or done with started. Leave final entries alone.
   * Without a history entry, send once through any connected window relay to its host and delete the relay.
   * from identifies the initiating page. To prevent another page or command reusing the ID from settling this call, require a computer switch
   * and match from against the recorded contentsId or the relay document's contentsId and pageId.
   */
  function settleSwitch(callId: string, result: ScreenCommandResult, from: Pick<PageContext, 'contentsId' | 'pageId'>): void {
    dropExpired();
    const entry = calls.get(callId);
    if (entry) {
      if (entry.command !== 'switch-computer' || entry.sentContentsId === undefined || entry.sentContentsId !== from.contentsId) return;
      if (entry.status === 'pending') { fill(entry, result); releaseWatches(); }
      else if (!settle(entry, result)) return;
      entry.expiresAt = Date.now() + CALLS_TTL_MS;
      return;
    }
    const relay = lateRelays.get(callId);
    if (!relay || relay.command !== 'switch-computer' || relay.ctx.contentsId !== from.contentsId || relay.ctx.pageId !== from.pageId) return;
    lateRelays.delete(callId);
    releaseWatches();
    try { relay.send(result); } catch { /* Disconnect prevents delivery and leaves host history unknown. */ }
  }
  /** Look up by ID without rerunning. Treat absent or mismatched calling sessions as missing. */
  function lookupCall(callId: string, sessionId: string | undefined): ScreenCallRecord | undefined {
    dropExpired();
    const entry = calls.get(callId);
    if (!entry || !sessionId || entry.sessionId !== sessionId) return undefined;
    return { status: entry.status, phase: entry.phase, ...(entry.result ? { result: entry.result } : {}), ...(entry.code ? { code: entry.code } : {}) };
  }
  /** Answer screen.call-result locally. If wrapping the original data exceeds the limit, omit only data and report the omission. */
  function answerCallResult(call: ScreenCommandCall): ScreenCommandResult {
    const callId = call.args?.callId;
    const found = typeof callId === 'string' ? lookupCall(callId, call.sessionId) : undefined;
    if (!found) {
      return { ok: false, code: 'failed', message: /* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '그 번호의 확인하지 못한 화면 명령을 찾지 못했습니다.', messageI18n: wire('wireDoor.appAction.screenCallNotFound') };
    }
    let data: Record<string, unknown> = { ...found };
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > SCREEN_COMMAND_DATA_MAX_BYTES) {
      const original: Record<string, unknown> = found.result ?? {};
      const { data: _large, ...rest } = original;
      data = { ...found, result: { ...rest, dataOmitted: true } };
    }
    return { ok: true, status: 'done', data };
  }
  /**
   * Select the most recently focused local workspace page at dispatch and pin it to callId.
   * Missing or destroyed windows yield no-window. Send to hidden or minimized windows too, showing them first for measurements or device access.
   * Loading yields not-ready. For forwarded commands, onLate receives one final document reply after unconfirmed or switch result after started.
   * Keep AI and activity messages in Korean like remote refusals because the instruction language is unknown.
   */
  function sendScreenCommand(incoming: ScreenCommandCall, targetId: string = deps.targetId, onLate?: (result: ScreenCommandResult) => void): Promise<ScreenCommandResult> {
    // Route host commands to windows viewing that host (targetId equals host ID). Local backend commands use the default target.
    // With pageId (protocol 31 or the originating local page), send only there. Reject missing pages with page-gone without redirecting.
    // Only older requests without pageId use the target's last front window. Omit pageId from renderer messages.
    // Preview with pinKey records the selected page. After approval pinOnly consumes that pin and sends only there. Missing pins or pages yield page-gone.
    // Cap this wait at remainingMs from the host's wait. Send the local renderer an absolute deadlineAt on the shared clock.
    // Discard incoming deadlineAt because another computer's clock may differ.
    // Answer history queries only from the default local backend target. Forwarded commands cannot read this computer's history.
    if (incoming.command === 'call-result' && targetId === deps.targetId) return Promise.resolve(answerCallResult(incoming));
    const { pageId: givenPage, pinKey, pinOnly, remainingMs: givenLeft, deadlineAt: _foreign, windowHidden: _foreignHidden, callerSessionId, ...call } = incoming;
    const fullWaitMs = screenCommandWaitMs(call);
    const waitMs = typeof givenLeft === 'number' && Number.isFinite(givenLeft) && givenLeft >= 0 ? Math.min(fullWaitMs, givenLeft) : fullWaitMs;
    const usePin = givenPage === undefined && pinKey !== undefined && pinOnly === true;
    const pageId = usePin ? pinnedPages.get(pinKey) : givenPage;
    if (usePin) pinnedPages.delete(pinKey);
    const pinned = usePin && pageId === undefined ? null : pageId === undefined ? undefined : deps.pages?.(targetId).find(item => item.ctx.pageId === pageId) ?? null;
    if (pinned === null) {
      return Promise.resolve<ScreenCommandResult>({ ok: false, code: 'no-window', reason: 'page-gone', message: /* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '요청을 보낸 창이 닫혀 화면 명령을 실행하지 않았습니다.', messageI18n: wire('wireDoor.appAction.screenPageGone') });
    }
    const page = pinned ?? deps.lastFocused(targetId);
    // Remember only successful previews. Failed previews create no cards and could evict pins awaiting approval.
    const savePin = pinKey !== undefined && !pinOnly && givenPage === undefined ? pinKey : undefined;
    const target = page?.window;
    if (!page || !target || target.isDestroyed()) {
      return Promise.resolve<ScreenCommandResult>({ ok: false, code: 'no-window', message: /* i18n-keep: Like remote refusals, keep AI results in Korean because the instruction language is unknown. */ '열려 있는 Lair 창이 없어 화면 명령을 실행하지 않았습니다.', messageI18n: wire('wireDoor.appAction.screenNoWindow') });
    }
    const contents = page.contents;
    if (contents.isDestroyed() || contents.isLoading() || contents.isCrashed() || contents.getURL() !== pageUrl || screenWaits.has(call.callId) || screenWaits.size >= SCREEN_COMMAND_WAITS_MAX) {
      return Promise.resolve(screenNotReady(/* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ 'Lair 창이 아직 준비되지 않아 화면 명령을 실행하지 않았습니다.', wire('wireDoor.appAction.screenNotReady')));
    }
    if (!SCREEN_ACCEPTED.has(call.command)) {
      return Promise.resolve<ScreenCommandResult>({ ok: false, code: 'closed', message: /* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '화면 명령 표에 없는 명령입니다.', messageI18n: wire('wireDoor.appAction.screenCommandUnknown') });
    }
    if (waitMs > 0 && call.args?.[SCREEN_PREVIEW_ARG] !== true && screenCommandNeedsVisibleWindow(call.command)) {
      if (target.isMinimized()) target.restore();
      if (!target.isVisible()) target.showInactive();
    }
    // The forwarding host owns the history. Keep an onLate relay in the connected window for one final reply to that host.
    const phase = targetId === deps.targetId ? trackedPhase(call) : undefined;
    const relay = phase === undefined && trackedPhase(call) !== undefined ? onLate : undefined;
    if (phase) track(call.callId, phase, call.command, { sessionId: callerSessionId ?? call.sessionId });
    const deadline = Date.now() + waitMs;
    const first: PageEntry = page;
    // Record the actual destination just before each send. Only the last destination may supply settleSwitch results.
    const sendTracked = (to: PageEntry): ReturnType<typeof sendToPage> => {
      const entry = phase ? calls.get(call.callId) : undefined;
      if (entry) entry.sentContentsId = to.ctx.contentsId;
      return sendToPage(call, to, deadline, savePin);
    };
    return (async (): Promise<ScreenCommandResult> => {
      let sentTo = first;
      let sent = await sendTracked(first);
      // Retry terminal ID commands on a missing terminal code or a pre-dispatch refusal (blocked, hidden or not-ready) where nothing ran.
      // Try unvisited live windows on the same target in order to get past overlays or settings. Stop on success or any other failure.
      // Apply this even to an explicit sender or preview pin. Save the successful preview window with savePin and respect the overall deadline.
      // Fetch candidates once on the first retry and recheck only pageReady immediately before dispatch.
      if (TERMINAL_BY_ID.has(call.command)) {
        const passOn = (result: ScreenCommandResult): boolean => terminalMissing(result) || skippedBeforeHandler(result);
        // Return the first pre-dispatch refusal on exhaustion or timeout, otherwise the last terminal-not-found.
        let refused = skippedBeforeHandler(sent.result) ? { sent, sentTo } : undefined;
        let candidates: PageEntry[] | undefined;
        const tried = new Set<number>([first.ctx.contentsId]);
        while (passOn(sent.result) && deadline > Date.now() && !screenWaits.has(call.callId) && screenWaits.size < SCREEN_COMMAND_WAITS_MAX) {
          candidates ??= deps.pages?.(targetId) ?? [];
          const next = candidates.find(item => !tried.has(item.ctx.contentsId) && pageReady(item));
          if (!next) break;
          tried.add(next.ctx.contentsId);
          sentTo = next;
          sent = await sendTracked(next);
          if (!refused && skippedBeforeHandler(sent.result)) refused = { sent, sentTo };
        }
        if (refused && passOn(sent.result)) ({ sent, sentTo } = refused);
      }
      const { result, documentGone } = sent;
      // Accept late replies after unconfirmed only while the document survives. Drop ctx to exclude replacement documents sharing pageId.
      const keepCtx = !result.ok && result.code === 'unconfirmed' && !documentGone;
      if (phase) conclude(call.callId, result, keepCtx ? sentTo.ctx : undefined);
      if (keepCtx && relay) leaveLateRelay(call.callId, sentTo.ctx, call.command, relay);
      // Preserve a connected window's started switch relay across document removal. Expiry and capacity limits clean it up without a document watcher.
      else if (relay && call.command === 'switch-computer' && result.ok && result.status === 'started') leaveLateRelay(call.callId, sentTo.ctx, call.command, relay, true);
      // Watch for document changes while awaiting late replies. Wake once at expiration to purge history and relays together.
      if (keepCtx && (phase || relay)) watchDocument(sentTo.contents, sentTo.ctx.contentsId, Date.now() + CALLS_TTL_MS);
      return result;
    })();
  }
  /** Apply the same window and readiness checks to retry pages as to the first page. */
  function pageReady(page: PageEntry): boolean {
    const { window: target, contents } = page;
    if (target.isDestroyed()) return false;
    return !contents.isDestroyed() && !contents.isLoading() && !contents.isCrashed() && contents.getURL() === pageUrl;
  }
  /** Keep a single-use relay after unconfirmed or, for switchOnly, started. Evict oldest first at capacity. */
  function leaveLateRelay(callId: string, ctx: PageContext, command: string, send: (result: ScreenCommandResult) => void, switchOnly?: true): void {
    dropExpired();
    lateRelays.delete(callId);
    lateRelays.set(callId, { ctx, command, send, ...(switchOnly ? { switchOnly } : {}), expiresAt: Date.now() + CALLS_TTL_MS });
    if (lateRelays.size > CALLS_MAX) lateRelays.delete(lateRelays.keys().next().value!);
    releaseWatches();
  }
  /**
   * Pin one page to callId at dispatch. On the first reply, deadline, reload or window close, clear the wait entry, timer and subscriptions.
   * documentGone indicates whether the receiving document disappeared.
   */
  function sendToPage(call: ScreenCommandCall, page: PageEntry, deadline: number, savePin: string | undefined): Promise<{ result: ScreenCommandResult; documentGone: boolean }> {
    const { contents, ctx, window: target } = page;
    return new Promise(resolve => {
      const contentsId = ctx.contentsId;
      // Omit ctx if the document disappeared to reject replies from a new document sharing pageId.
      let documentGone = false;
      const lost = (): void => {
        documentGone = true;
        finish(screenUnconfirmed(call.callId, trackedPhase(call)));
      };
      const onNavigate = (event: { isMainFrame?: boolean; isSameDocument?: boolean }): void => { if (event.isMainFrame && !event.isSameDocument) lost(); };
      let timer: NodeJS.Timeout | undefined;
      let hurryTimer: NodeJS.Timeout | undefined;
      const finish = (result: ScreenCommandResult): void => {
        // Avoid duplicate completion after this wait ends or another takes over the same callId.
        if (screenWaits.get(call.callId)?.finish !== finish) return;
        screenWaits.delete(call.callId);
        if (savePin !== undefined && result.ok) {
          pinnedPages.delete(savePin);
          pinnedPages.set(savePin, ctx.pageId);
          if (pinnedPages.size > PINNED_PAGES_MAX) pinnedPages.delete(pinnedPages.keys().next().value!);
        }
        if (timer) clearTimeout(timer);
        if (hurryTimer) clearTimeout(hurryTimer);
        // Detaching remains safe after window removal because removeListener on a dead emitter does nothing.
        if (!contents.isDestroyed()) {
          contents.removeListener('did-start-navigation', onNavigate);
          contents.removeListener('render-process-gone', lost);
        }
        target.removeListener('closed', lost);
        stopRemove();
        resolve({ result, documentGone });
        runAfter(contentsId);
      };
      screenWaits.set(call.callId, { ctx, finish });
      // On page removal, including same-window switches, immediately finish as for window closure.
      const stopRemove = deps.onRemove(removed => { if (removed.contentsId === ctx.contentsId && removed.pageId === ctx.pageId) lost(); });
      contents.on('did-start-navigation', onNavigate);
      contents.once('render-process-gone', lost);
      target.once('closed', lost);
      timer = setTimeout(() => finish(screenUnconfirmed(call.callId, trackedPhase(call))), Math.max(0, deadline - Date.now()));
      timer.unref?.();
      // Hidden windows throttle timers to 1 second–1 minute, pushing 3-second waits past the deadline. Send an unthrottled message HURRY_BEFORE_MS early to end those waits.
      hurryTimer = setTimeout(() => { if (!contents.isDestroyed()) deps.toOwner(ctx, 'lair:app-command-hurry', call.callId); }, Math.max(0, deadline - HURRY_BEFORE_MS - Date.now()));
      hurryTimer.unref?.();
      // A send exception means not-ready before delivery. Local windows share a clock, so pass an absolute save deadline to avoid adding transit time at receipt.
      try { if (!deps.toOwner(ctx, 'lair:app-command', { ...call, deadlineAt: deadline, ...(target.isMinimized() || !target.isVisible() ? { windowHidden: true as const } : {}) })) throw new Error('page gone'); }
      catch { finish(screenNotReady(/* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ 'Lair 창이 아직 준비되지 않아 화면 명령을 실행하지 않았습니다.', wire('wireDoor.appAction.screenNotReady'))); }
    });
  }
  /** Return data unchanged only for a plain object whose JSON fits SCREEN_COMMAND_DATA_MAX_BYTES. Otherwise return undefined. */
  function plainData(value: unknown): Record<string, unknown> | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    try {
      return Buffer.byteLength(JSON.stringify(value), 'utf8') <= SCREEN_COMMAND_DATA_MAX_BYTES ? value as Record<string, unknown> : undefined;
    } catch { return undefined; }
  }
  /** Validate the renderer reply and return undefined on malformed input. */
  function readScreenResult(value: unknown): ScreenCommandResult | undefined {
    if (value === null || typeof value !== 'object') return undefined;
    const item = value as { ok?: unknown; status?: unknown; undo?: unknown; data?: unknown; code?: unknown; reason?: unknown; message?: unknown; messageI18n?: unknown };
    // Validate failure data such as theme-set rejections like success data. Drop only malformed or oversized data and preserve the failure.
    const failData = item.ok === false && item.data !== undefined ? plainData(item.data) : undefined;
    if (item.ok === true) {
      if (item.status !== 'done' && item.status !== 'started') return undefined;
      const status: 'done' | 'started' = item.status;
      const base = { ok: true as const, status, ...(typeof item.undo === 'string' && item.undo.length <= 100 ? { undo: item.undo } : {}) };
      if (item.data === undefined) return base;
      // Require a plain object within the JSON size limit. Convert invalid successes to failures at the envelope level.
      const data = plainData(item.data);
      return data ? { ...base, data } : { ok: false, code: 'failed', message: /* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '화면의 결과 값이 너무 크거나 모양이 맞지 않아 싣지 못했습니다.', messageI18n: wire('wireDoor.appAction.screenResultShape') };
    }
    if (item.ok !== false) return undefined;
    const codes = ['hidden', 'blocked', 'target-not-visible', 'not-ready', 'no-window', 'remote-denied', 'closed', 'unconfirmed', 'failed'] as const;
    const code = codes.find(name => name === item.code);
    if (!code) return undefined;
    // Preserve the guest's page-gone reason only for no-window to prevent retries on other connections. Older guests omit it.
    const gone = code === 'no-window' && item.reason === 'page-gone' ? { reason: 'page-gone' as const } : {};
    // Truncation can leave secret fragments that escape redaction. Replace oversized failure messages entirely with fixed text.
    let message = typeof item.message === 'string' ? item.message : '';
    if (message.length > SCREEN_FAILURE_MESSAGE_MAX) {
      message = /* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '화면의 실패 글이 너무 길어 싣지 않았습니다.';
      return { ok: false, code, ...gone, message, messageI18n: wire('wireDoor.appAction.screenFailureTooLong') };
    }
    // Forward guest translation keys for fixed messages such as window closure only after validation.
    return { ok: false, code, ...gone, message, ...(isWireText(item.messageI18n) ? { messageI18n: item.messageI18n } : {}), ...(failData ? { data: failData } : {}) };
  }

  /**
   * Apply late replies only while the exact recorded page remains live. Never restart the wait.
   * For connected windows, forward one readable definitive document reply other than unconfirmed to the host and remove the relay.
   */
  function lateReply(event: IpcMainInvokeEvent, callId: string, value: unknown): void {
    dropExpired();
    const relay = lateRelays.get(callId);
    if (relay) {
      // Ignore late page replies for started relays (switchOnly). Only settleSwitch can supply the result.
      if (relay.switchOnly) return;
      const sender = deps.fromSender(event);
      if (!sender || sender.contentsId !== relay.ctx.contentsId || sender.pageId !== relay.ctx.pageId || !deps.isLive(relay.ctx)) return;
      const result = readScreenResult(value);
      if (!result || (!result.ok && result.code === 'unconfirmed')) return;
      lateRelays.delete(callId);
      releaseWatches();
      relay.send(result);
      return;
    }
    const entry = calls.get(callId);
    const pinned = entry?.ctx;
    const from = pinned ? deps.fromSender(event) : null;
    if (!entry || !pinned || !from || from.contentsId !== pinned.contentsId || from.pageId !== pinned.pageId || !deps.isLive(pinned)) return;
    settle(entry, readScreenResult(value));
  }

  // Accept the first reply from the live pinned contents and page ID. Ignore duplicates and other senders. Late replies can only complete interrupted mutation history.
  function registerReply(): () => void {
    return deps.handle('lair:app-command-reply', (event, value: unknown) => {
      const reply = value as { callId?: unknown; result?: unknown } | null;
      if (!reply || typeof reply.callId !== 'string') return;
      const wait = screenWaits.get(reply.callId);
      if (!wait) { lateReply(event, reply.callId, reply.result); return; }
      const pinned = wait.ctx;
      const from = pinned ? deps.fromSender(event) : null;
      if (!pinned || !from || from.contentsId !== pinned.contentsId || from.pageId !== pinned.pageId || !deps.isLive(pinned)) return;
      // An unreadable reply after dispatch leaves execution unconfirmed.
      wait.finish(readScreenResult(reply.result) ?? screenUnconfirmed(reply.callId));
    });
  }

  /**
   * Requests from web workspaces and connected windows share the wait table, limits and timeout. Store the destination connection (target) in place of a window ID.
   * Register before dispatch. A false remoteSent yields no-window. No acknowledgment or reply within 10 seconds yields unconfirmed.
   */
  function sendRemoteScreenCommand(call: ScreenCommandCall, target: RemoteScreenTarget): Promise<ScreenCommandResult> {
    if (!deps.sendToDevice) return Promise.resolve(screenNoSender());
    if (screenWaits.has(call.callId) || screenWaits.size >= SCREEN_COMMAND_WAITS_MAX) {
      return Promise.resolve(screenNotReady(/* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '요청을 보낸 화면이 아직 준비되지 않아 화면 명령을 실행하지 않았습니다.', wire('wireDoor.appAction.screenNotReadyRemote')));
    }
    if (!SCREEN_ACCEPTED.has(call.command)) {
      return Promise.resolve<ScreenCommandResult>({ ok: false, code: 'closed', message: /* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '화면 명령 표에 없는 명령입니다.', messageI18n: wire('wireDoor.appAction.screenCommandUnknown') });
    }
    const sendToDevice = deps.sendToDevice;
    return new Promise(resolve => {
      let timer: NodeJS.Timeout | undefined;
      const finish = (result: ScreenCommandResult): void => {
        if (screenWaits.get(call.callId)?.finish !== finish) return;
        screenWaits.delete(call.callId);
        if (timer) clearTimeout(timer);
        if (phase) conclude(call.callId, result);
        resolve(result);
      };
      // Record remote so remoteReply accepts late replies after unconfirmed only from the same connection.
      const phase = trackedPhase(call);
      if (phase) track(call.callId, phase, call.command, { sessionId: call.callerSessionId ?? call.sessionId, remote: target });
      screenWaits.set(call.callId, { remote: target, finish });
      const waitMs = screenCommandWaitMs(call);
      const deadline = Date.now() + waitMs;
      timer = setTimeout(() => finish(screenUnconfirmed(call.callId, trackedPhase(call))), waitMs);
      timer.unref?.();
      // A send exception indicates rejection before delivery.
      // Include the originating guest page as pageId when known. Older guests ignore it and use the last front page.
      // Send remainingMs at dispatch because computer clocks may differ. Older guests ignore this field too.
      const { callerSessionId: _caller, ...wireCall } = call;
      const sent: ScreenCommandCall = { ...wireCall, remainingMs: Math.max(0, deadline - Date.now()), ...(target.pageId !== undefined ? { pageId: target.pageId } : {}) };
      try { sendToDevice(call.callId, sent, target); }
      catch { finish(screenNoSender()); }
    });
  }
  const screenNoSender = (): ScreenCommandResult => ({ ok: false, code: 'no-window', message: /* i18n-keep: Keep AI tool results in Korean because the instruction language is unknown. */ '요청을 보낸 화면이 연결돼 있지 않거나 화면 명령을 모르는 버전입니다.', messageI18n: wire('wireDoor.appAction.screenNotDelivered') });
  /** Gateway delivery acknowledgment. Finish with no-window if sent is false, otherwise await a reply. */
  function remoteSent(id: string, sent: boolean): void {
    if (sent) return;
    const wait = screenWaits.get(id);
    if (wait?.remote) wait.finish(screenNoSender());
  }
  /** Require the same device, connection and gateway instance. Accept replies even before delivery acknowledgment. */
  function remoteReply(origin: { deviceId: string; connectionId?: string; doorInstanceId: string }, callId: unknown, value: unknown): void {
    if (typeof callId !== 'string') return;
    const wait = screenWaits.get(callId);
    // Only late replies from the recorded connection may fill unknown or started entries, including definitive replies and relayed switch results.
    if (!wait) dropExpired();
    const late = wait ? undefined : calls.get(callId);
    const remote = wait ? wait.remote : late?.remote;
    if (!remote || remote.deviceId !== origin.deviceId || remote.connectionId !== origin.connectionId || remote.doorInstanceId !== origin.doorInstanceId) return;
    if (late) { settle(late, readScreenResult(value)); return; }
    wait!.finish(readScreenResult(value) ?? screenUnconfirmed(callId));
  }
  /** Gateway shutdown or restart leaves execution uncertain. Finish all remote waits as unconfirmed. */
  function remoteLost(): void {
    for (const [callId, wait] of [...screenWaits]) {
      if (wait.remote) wait.finish(screenUnconfirmed(callId));
    }
  }

  return { sendScreenCommand, sendRemoteScreenCommand, remoteSent, remoteReply, remoteLost, registerReply, afterScreenReplies, lookupCall, settleSwitch };
}
