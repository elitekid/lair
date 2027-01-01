// Track pending tab returns after browser handoffs and human takeovers.
// The request ends at handoff. Keep waits only in turn.browser.waits and check only the last request, as with hasOpenQuestion.
// Accept required functions without importing the service or runner.
import { randomUUID } from 'node:crypto';
import { BROWSER_GIVE_BACK_AUTOS, BROWSER_HUMAN_END_WHYS, BROWSER_WAIT_LIMIT, type BrowserGiveBackAuto, type BrowserHumanEnd, type BrowserHumanStart, type BrowserWait } from '../shared/browser-wait';
import type { SentFrom } from '../shared/core-types';
import type { Session, Turn } from '../shared/contracts';
import { engineText, type EngineLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import type { TurnBrowser, TurnBrowserStep } from '../shared/preview-agent';
import { wire, wireKo, type WireText } from '../shared/i18n/wire';
import { appendWait, browserRecord, clearWaitAuto, closeWait, deleteWaits, removeWait, setWaitAuto, setWaits, waitList } from './turn-state';

/** Get outstanding returns for the supplied request. Pass only the last request. */
export function openWaits(turn: Turn | undefined): BrowserWait[] {
  return turn?.browser?.waits?.filter(item => item.state === 'waiting') ?? [];
}

/** Check for any open wait when determining whether a child chat is idle. */
export function hasOpenWait(turn: Turn | undefined): boolean {
  return turn?.browser?.waits?.some(item => item.state === 'waiting') ?? false;
}

const HUMAN_END_WHY: ReadonlySet<string> = new Set<string>(BROWSER_HUMAN_END_WHYS);
/** Limit chats tracking takeovers. Forget the oldest takeover first. */
const HELD_SESSIONS_MAX = 200;
/** Store Korean end reasons. The UI localizes labels from op and outcome. */
const HANDOFF_END_LABEL = { done: '사용자가 끝냈어', closed: '탭이 닫혔어', unshared: '같이 쓰기가 꺼졌어', auto: /* i18n-keep: stored label localized via op and outcome */ '손대지 않아 자동으로 돌려줬어' } as const;

export interface BrowserWaitDeps {
  /** Look up a chat by name in sessions. */
  session(sessionId: string): Session | undefined;
  /** Save only the changed request via saveRunTurn. The service records save errors without throwing. */
  saveTurn(session: Session, turn: Turn): void;
  /** Report one error line through the service if continuation fails to submit. */
  reportError(text: string, i18n?: WireText): void;
  /** Notify without a chat ID to recount attention items and badges. */
  attentionChanged(): void;
  textLanguageOf(session: Session): EngineLanguage;
  /** Append an action step via pushBrowserStep in browser-cowork.ts. */
  pushStep(record: TurnBrowser, step: Omit<TurnBrowserStep, 'n' | 'at'>): TurnBrowserStep | undefined;
  /** Send handoff-end done for these tabs via endTabs in browser-exchange without waiting for replies. */
  endTabs(session: Session, turn: Turn, tabs: ReadonlySet<string>): void;
  /** Tabs the AI used this attempt, including reads (usedTabs in browser-exchange). */
  usedTabs(turn: Turn): string[];
  /** Submit a human message as a follow-up during a run or a new request otherwise. Resolve on acceptance and reject on failure. */
  resume(session: Session, text: string, requestId: string): Promise<void>;
}

export function createBrowserWait(deps: BrowserWaitDeps) {
  /**
   * Track unreturned tabs per chat via desktop browser-human-start and browser-human-end events.
   * Human messages can then release tabs from earlier requests absent from the current attempt's usedTabs. Runner restarts clear this state.
   */
  const held = new Map<string, Set<string>>();

  /**
   * Record a wait. At BROWSER_WAIT_LIMIT evict the oldest closed wait or return false if all remain open.
   * For takeovers, return true without duplicating an existing wait for this tab on this request.
   */
  function add(session: Session, turn: Turn, fields: Pick<BrowserWait, 'kind' | 'tabId' | 'reason' | 'url'>): boolean {
    const record = browserRecord(turn);
    const waits = waitList(record);
    if (fields.kind === 'takeover' && waits.some(item => item.state === 'waiting' && item.tabId === fields.tabId)) return true;
    if (waits.length >= BROWSER_WAIT_LIMIT) {
      const old = waits.findIndex(item => item.state !== 'waiting');
      if (old < 0) return false;
      removeWait(waits, old);
    }
    appendWait(waits, { id: randomUUID(), kind: fields.kind, tabId: fields.tabId, ...(fields.reason ? { reason: fields.reason } : {}), ...(fields.url ? { url: fields.url } : {}),
      at: new Date().toISOString(), state: 'waiting' });
    return true;
  }

  /** Close one wait and record the end step on its request. The caller saves and notifies. */
  function close(turn: Turn, wait: BrowserWait, why: 'returned' | 'closed' | 'unshared'): void {
    closeWait(wait, why === 'returned' ? 'returned' : 'closed');
    const record = turn.browser;
    if (!record) return;
    const base = { url: wait.url ?? '', tabId: wait.tabId, ...(turn.attemptId ? { attemptId: turn.attemptId } : {}), noImage: 'human' as const };
    // Keep op, outcome and stored label for handoff ends. For takeover ends use op as label, matching browser-cowork.ts.
    if (wait.kind === 'handoff') {
      // Record outcome 'auto' to distinguish automatic and manual returns in history (browser.evidence.humanEnd.auto).
      const outcome = wait.auto ? 'auto' : why === 'returned' ? 'done' : why;
      const label = HANDOFF_END_LABEL[outcome];
      deps.pushStep(record, { op: 'handoff-end', label: `사람 차례 끝 · ${label}`, outcome, ...base });
    } else deps.pushStep(record, { op: 'takeover-end', label: 'takeover-end', outcome: wait.auto ? 'auto' : why, ...base });
  }

  /**
   * Human messages from the UI, web, connected windows or phone, including card answers and returns, close all open waits as returned and notify the desktop.
   * Instructions from another chat's AI (via 'ai') leave waits open.
   * Call only after acceptance and return accepted unchanged. Look up the current chat again because a new request replaces its object.
   * Save just the changed request after closing waits. The acceptance save already includes records transferred by moveOpen.
   */
  function humanSent<T>(given: Session, sentFrom: SentFrom | undefined, accepted: T, source: 'message' | 'card' = 'message'): T {
    // AI messages from a connected computer (ai via 'remote') also leave control with the human.
    if (sentFrom?.via === 'ai' || (sentFrom?.via === 'remote' && sentFrom.ai)) return accepted;
    const person = sentFrom !== undefined && !(sentFrom.via === 'local' && sentFrom.scheduled);
    if (source === 'card' && !person) return accepted;
    const session = deps.session(given.id) ?? given;
    const turn = session.turns.at(-1);
    if (!turn) return accepted;
    const waits = openWaits(turn);
    // Direct human messages also release tabs taken over after AI use but before another AI action recorded a wait.
    // Senderless messages (automation events or automatic return continuations) and scheduled runs close only recorded waits.
    // The backend lacks exact takeover state. Notify every tab used this attempt and discard desktop rejections for unaffected tabs.
    // Also release held tabs from earlier requests in this chat.
    const tabs = new Set([...waits.map(item => item.tabId), ...(person ? [...deps.usedTabs(turn), ...(held.get(session.id) ?? [])] : [])]);
    for (const wait of waits) close(turn, wait, 'returned');
    if (tabs.size) deps.endTabs(session, turn, tabs);
    if (!waits.length) return accepted;
    deps.saveTurn(session, turn);
    // Approval handling sends one chat change notification after this call for card answers.
    if (source !== 'card') deps.attentionChanged();
    return accepted;
  }

  /**
   * Move open waits from the previous last request to the new request just before adding it to session.turns.
   * App-initiated requests (delegation results, automatic queue runs and schedules) keep them open. For human messages, humanSent closes them after acceptance.
   */
  function moveOpen(session: Session, next: Turn): void {
    const previous = session.turns.at(-1);
    const waits = openWaits(previous);
    if (!previous?.browser?.waits || !waits.length) return;
    setWaits(previous.browser, previous.browser.waits.filter(item => item.state !== 'waiting'));
    if (!previous.browser.waits.length) deleteWaits(previous.browser);
    const record = browserRecord(next);
    setWaits(record, [...(record.waits ?? []), ...waits].slice(-BROWSER_WAIT_LIMIT));
  }

  /** Dispatch desktop notifications for takeover start and end of human control. Ignore other shapes. */
  function human(data: unknown): void {
    const kind = (data as { kind?: unknown } | null)?.kind;
    if (kind === 'browser-human-start') humanStart(data);
    else if (kind === 'browser-human-end') humanEnd(data);
  }

  /** Track a desktop takeover in the chat. takeover records a wait only when an AI action reaches that tab. */
  function humanStart(data: unknown): void {
    const start = data as Partial<BrowserHumanStart> | null;
    if (!start || typeof start.sessionId !== 'string' || typeof start.tabId !== 'string') return;
    const tabs = held.get(start.sessionId) ?? new Set<string>();
    held.delete(start.sessionId);
    held.set(start.sessionId, tabs.add(start.tabId));
    if (held.size > HELD_SESSIONS_MAX) held.delete(held.keys().next().value!);
  }

  /**
   * Ignore malformed browser-human-end events. Otherwise forget the takeover regardless of reason and stop if the tab has no open wait.
   * returned closes and resumes like a human message. taken and ended just close. closed and unshared close with their respective reasons.
   */
  function humanEnd(data: unknown): void {
    const end = data as Partial<BrowserHumanEnd> | null;
    if (!end || typeof end.sessionId !== 'string' || typeof end.tabId !== 'string' || typeof end.why !== 'string' || !HUMAN_END_WHY.has(end.why)) return;
    const heldTabs = held.get(end.sessionId);
    if (heldTabs?.delete(end.tabId) && !heldTabs.size) held.delete(end.sessionId);
    const session = deps.session(end.sessionId);
    const turn = session?.turns.at(-1);
    const waits = openWaits(turn).filter(item => item.tabId === end.tabId);
    if (!session || !turn || !waits.length) return;
    if (end.why !== 'returned') {
      const why = end.why === 'closed' || end.why === 'unshared' ? end.why : 'returned';
      for (const wait of waits) close(turn, wait, why);
      deps.saveTurn(session, turn);
      deps.attentionChanged();
      return;
    }
    // Submit continuation before closing on acceptance. Reuse the first wait ID as the card return's request ID to prevent duplicate submissions.
    const ids = new Set(waits.map(item => item.id));
    // Send distinct text for automatic returns and mark them before acceptance in case humanSent closes first. Treat invalid auto values as manual.
    const auto: BrowserGiveBackAuto | undefined = BROWSER_GIVE_BACK_AUTOS.find(item => item === end.auto);
    const source = auto === 'untouched' ? SERVICE_ENGINE_TEXT.browserAutoUntouched : auto ? SERVICE_ENGINE_TEXT.browserAutoReturned : SERVICE_ENGINE_TEXT.browserReturned;
    const text = `${engineText(source, deps.textLanguageOf(session))}\n${engineText(SERVICE_ENGINE_TEXT.browserReturnedTab, deps.textLanguageOf(session))}: ${end.tabId}`;
    if (auto) for (const wait of waits) setWaitAuto(wait, auto);
    void deps.resume(session, text, waits[0]!.id).then(() => {
      // Skip closing if humanSent already closed the wait during acceptance.
      const live = deps.session(end.sessionId!);
      const last = live?.turns.at(-1);
      const rest = openWaits(last).filter(item => ids.has(item.id));
      if (!live || !last || !rest.length) return;
      for (const wait of rest) close(last, wait, 'returned');
      deps.saveTurn(live, last);
      deps.attentionChanged();
    }, (error: unknown) => {
      // On rejection leave the wait open for a card retry, log one error line and clear the automatic marker.
      if (auto) {
        const live = deps.session(end.sessionId!);
        for (const wait of openWaits(live?.turns.at(-1))) if (ids.has(wait.id)) clearWaitAuto(wait);
      }
      const reason = error instanceof Error ? error.message : String(error);
      deps.reportError(wireKo(wire('wireWork.browserWait.resumeFailed', { reason })), wire('wireWork.browserWait.resumeFailed', { reason }));
    });
  }

  return { add, humanSent, moveOpen, human };
}

export type BrowserWaitModule = ReturnType<typeof createBrowserWait>;
