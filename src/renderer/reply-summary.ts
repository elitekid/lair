// Quick reply summaries include context menus, a nonmodal popup, Summary · N action buttons, cached counts and shortcuts.
// The backend generates and stores summaries via reply-summary-* requests. This module only requests and displays results.
// replySummaryMenuGroup reads only clicked reply attributes including data-reply-chars without IPC or list scans.
// Fetch list once on first chat render into Map<sessionId, Map<turnId, count>>. Creation and deletion update only this map and the affected button without redrawing chat.
// Avoid circular imports with chat.ts by using its growth predicate supplied via setReplyGrowing.
import { icon } from './icon-render.js';
import type { Turn } from '../shared/contracts.js';
import { REPLY_SUMMARY_LIMITS, type ReplySummaryErrorCode, type ReplySummaryItem, type ReplySummaryScope } from '../shared/requests/reply-summary.js';
import { t } from '../shared/i18n/reply-summary.js';
import { screenCodeOf } from '../shared/i18n/wire.js';
import type { MenuItem } from './context-menu.js';
import { keyOf } from './keys.js';
import { toast } from './modals.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { sessionPanes, focusedPane, paneSession } from './state.js';
import { flashMessage, messageOf, node } from './util.js';

/** Omit the menu action below this character threshold defined in shared/requests/reply-summary.ts. */
const SUMMARY_REPLY_MIN = REPLY_SUMMARY_LIMITS.replyMin;
const SUMMARY_SELECTION_MIN = REPLY_SUMMARY_LIMITS.selectionMin;
const POPUP_WIDTH = 320;
const EDGE = 8;
const ERROR_CODES: ReadonlySet<string> = new Set<ReplySummaryErrorCode>(['reply-growing', 'too-short', 'too-long', 'unsupported-engine', 'no-reply', 'failed']);

// Requests

/** Use the shared contract in src/shared/requests/reply-summary.ts. Accept loosely here and narrow responses to avoid depending on existing request overloads. */
type Ask = (request: object) => Promise<unknown>;
const ask: Ask = request => (window.lair as unknown as { request: Ask }).request(request);

export function requestConversationSummary(sessionId: string): Promise<{ text: string }> {
  return ask({ kind: 'conversation-summary-run', sessionId }) as Promise<{ text: string }>;
}

/** Identify errors by LAIR_CODE prefix or error code property. Preserve received user-facing text for unknown codes. */
function errorText(reason: unknown): string {
  const code = screenCodeOf(reason) ?? (typeof (reason as { code?: unknown } | null)?.code === 'string' ? (reason as { code: string }).code : '');
  if (ERROR_CODES.has(code)) return t(`replySummary.error.${code}` as 'replySummary.error.failed');
  return messageOf(reason) || t('replySummary.error.failed');
}

// Reply growth

let growingCheck: (turn: Turn) => boolean = turn => turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping';
/** chat.ts supplies its replyGrowing predicate including pending approvals. */
export function setReplyGrowing(check: (turn: Turn) => boolean): void { growingCheck = check; }
export function replyIsGrowing(turn: Turn | undefined): boolean { return turn ? growingCheck(turn) : false; }

// chat.ts injects rendering like setResultMarkdown for result cards because importing markdown.ts directly would cycle through panels and chat.
let markdownHtml: ((text: string) => string) | null = null;
/** Display plain text until chat.ts supplies the cached reply renderer. */
export function setReplySummaryMarkdown(render: (text: string) => string): void { markdownHtml = render; }

// Count cache

const counts = new Map<string, Map<string, number>>();
const asked = new Set<string>();

/** Constant-time lookup for action row rendering. */
export function summaryCount(sessionId: string, turnId: string): number {
  return counts.get(sessionId)?.get(turnId) ?? 0;
}

const esc = (value: string): string => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&'));

function actionsOf(message: HTMLElement): HTMLElement | null {
  return message.querySelector<HTMLElement>(':scope > .message-body > .message-actions');
}

/** Summary count button for the action row, null without summaries. */
export function summaryActionButton(sessionId: string, turnId: string): HTMLButtonElement | null {
  const n = summaryCount(sessionId, turnId);
  if (!n) return null;
  const button = node('button', 'msg-action-btn', t('replySummary.action', { n }));
  button.type = 'button';
  button.dataset.act = 'summary';
  button.title = t('replySummary.action.title');
  button.setAttribute('aria-label', `${t('replySummary.action.title')} (${n})`);
  button.setAttribute('aria-haspopup', 'dialog');
  bindSummaryClicks();
  return button;
}

let summaryClicksBound = false;
/** Install document delegation once for the entire app lifetime without cleanup. */
function bindSummaryClicks(): void {
  if (summaryClicksBound) return;
  summaryClicksBound = true;
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.msg-action-btn[data-act="summary"]') : null;
    if (target) openFromButton(target);
  });
}

/** Update a single rendered reply button to match the count, creating if missing and removing at zero without redrawing chat. */
export function syncSummaryButton(message: HTMLElement, sessionId: string, turnId: string): void {
  const actions = actionsOf(message);
  if (!actions) return;
  const existing = actions.querySelector<HTMLButtonElement>(':scope > [data-act="summary"]');
  const n = summaryCount(sessionId, turnId);
  if (!n) {
    existing?.remove();
    actions.classList.remove('has-summary');
    return;
  }
  if (existing) {
    existing.textContent = t('replySummary.action', { n });
    existing.setAttribute('aria-label', `${t('replySummary.action.title')} (${n})`);
  } else {
    const button = summaryActionButton(sessionId, turnId);
    if (!button) return;
    const more = actions.querySelector(':scope > [data-act="more"]');
    if (more) actions.insertBefore(button, more); else actions.append(button);
  }
  actions.classList.add('has-summary');
}

/** Update only reply elements for this turn, including both instances across two panes. */
function syncTurnButtons(sessionId: string, turnId: string): void {
  const found = document.querySelectorAll<HTMLElement>(`.message.assistant[data-reply-session="${esc(sessionId)}"][data-reply-turn="${esc(turnId)}"]`);
  for (const message of Array.from(found)) syncSummaryButton(message, sessionId, turnId);
}

function setCount(sessionId: string, turnId: string, n: number): void {
  // Late responses must never recreate cache entries for disposed or never-loaded chats.
  if (!asked.has(sessionId)) return;
  let turns = counts.get(sessionId);
  if (!turns) { turns = new Map(); counts.set(sessionId, turns); }
  if (n > 0) turns.set(turnId, n); else turns.delete(turnId);
  syncTurnButtons(sessionId, turnId);
}

/** Called on first chat render in chat.ts renderMessages. Fetch list once per chat. */
export function ensureReplySummaryCounts(session: { id: string; temporary?: boolean }): void {
  const sessionId = session.id;
  if (session.temporary || asked.has(sessionId)) return;
  asked.add(sessionId);
  void ask({ kind: 'reply-summary-list', sessionId }).then(result => {
    // Skip caching if closed during fetch.
    if (!asked.has(sessionId)) return;
    const turns = new Map<string, number>();
    for (const item of (result as { turns?: Array<{ turnId: string; count: number }> } | null)?.turns ?? []) if (item.count > 0) turns.set(item.turnId, item.count);
    counts.set(sessionId, turns);
    // Resync once if a turn ended during fetch since AI may have created summaries.
    if (refreshAgain.delete(sessionId)) refreshSummaryCounts(sessionId);
    if (!turns.size) return;
    // Attach buttons only to rendered replies with summaries using one query per chat.
    for (const message of Array.from(document.querySelectorAll<HTMLElement>(`.message.assistant[data-reply-session="${esc(sessionId)}"][data-reply-turn]`))) {
      const turnId = message.dataset.replyTurn ?? '';
      if (turns.has(turnId)) syncSummaryButton(message, sessionId, turnId);
    }
  }, () => { /* Leave buttons absent without retry on unsupported hosts. */ });
}

// Refresh counts on turn completion
// AI summaries created via app actions bypass the renderer count map. Fetch list once at turn completion to update only the map and rendered reply buttons.

/** Last observed final turn per chat. Turns run sequentially so only the last may be active. */
const lastSeen = new Map<string, { turnId: string; growing: boolean }>();
const refreshing = new Set<string>();
const refreshAgain = new Set<string>();

/**
 * chat.ts renderMessages compares values without requests. Trigger one list refresh when the last active turn finishes or another begins.
 * Per-chat tracking ensures one refresh even across two panes.
 */
export function noteReplyTurnState(session: { id: string; temporary?: boolean; turns: readonly Turn[] }): void {
  if (session.temporary) return;
  const last = session.turns[session.turns.length - 1];
  const before = lastSeen.get(session.id);
  const growing = last ? growingCheck(last) : false;
  if (before?.growing && (!last || last.id !== before.turnId || !growing)) refreshSummaryCounts(session.id);
  if (last) lastSeen.set(session.id, { turnId: last.id, growing }); else lastSeen.delete(session.id);
}

function refreshSummaryCounts(sessionId: string): void {
  // Without cached data before initial loading or on unsupported hosts, defer to the first render's fetch.
  if (!asked.has(sessionId) || !counts.has(sessionId)) {
    if (asked.has(sessionId)) refreshAgain.add(sessionId); // If initial loading is pending, refresh once afterward.
    return;
  }
  if (refreshing.has(sessionId)) { refreshAgain.add(sessionId); return; }
  refreshing.add(sessionId);
  void ask({ kind: 'reply-summary-list', sessionId }).then(result => {
    if (!asked.has(sessionId)) return;
    const next = new Map<string, number>();
    for (const item of (result as { turns?: Array<{ turnId: string; count: number }> } | null)?.turns ?? []) if (item.count > 0) next.set(item.turnId, item.count);
    const old = counts.get(sessionId) ?? new Map<string, number>();
    counts.set(sessionId, next);
    // Update only buttons for changed turns.
    for (const turnId of new Set([...old.keys(), ...next.keys()])) if (old.get(turnId) !== next.get(turnId)) syncTurnButtons(sessionId, turnId);
  }, () => { /* Skip this attempt only. */ }).finally(() => {
    refreshing.delete(sessionId);
    if (refreshAgain.delete(sessionId)) refreshSummaryCounts(sessionId);
  });
}

/** Clear chat cache after closing or deleting a chat absent from every pane. */
export function releaseReplySummaries(sessionId: string): void {
  counts.delete(sessionId);
  asked.delete(sessionId);
  lastSeen.delete(sessionId);
  refreshing.delete(sessionId);
  refreshAgain.delete(sessionId);
  if (popup?.sessionId === sessionId) closePopup();
}

/** After panes.ts renders following pane closure or switching to new chat, evict invisible chats and retain those visible elsewhere. */
export function sweepReplySummaries(): void {
  if (!asked.size) return;
  const shown = new Set<string>();
  for (const pane of sessionPanes()) {
    if (pane.showingNew) continue;
    const id = paneSession(pane)?.id;
    if (id) shown.add(id);
  }
  for (const id of Array.from(asked)) if (!shown.has(id)) releaseReplySummaries(id);
}

// Lightweight synchronous menu provider

/** Read data-reply-chars from the final reply set by chat.ts. For intermediate fragments scan only later siblings of that turn. Default to zero. */
function replyCharsOf(message: HTMLElement): number {
  const own = message.dataset.replyChars;
  if (own !== undefined) return Number(own) || 0;
  const turn = message.dataset.replyTurn;
  let steps = 0;
  for (let sibling = message.nextElementSibling; sibling && steps < 40; sibling = sibling.nextElementSibling, steps++) {
    if (!(sibling instanceof HTMLElement) || sibling.dataset.replyTurn !== turn) continue;
    if (sibling.dataset.replyChars !== undefined) return Number(sibling.dataset.replyChars) || 0;
  }
  return 0;
}

/** Offer selection summaries only when selected text lies within this reply element. */
function selectionInside(message: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
  return message.contains(selection.getRangeAt(0).commonAncestorContainer);
}

/**
 * Reply summary menu items use .message.assistant[data-reply-turn] as message and caller state for whether the turn is growing.
 * Read only element data attributes, one body's character count and selection length. Return an empty group if unavailable.
 */
export function replySummaryMenuGroup(message: HTMLElement, ctx: { x: number; y: number; selectionText: string }, growing: boolean): MenuItem[] {
  const sessionId = message.dataset.replySession ?? '';
  const turnId = message.dataset.replyTurn ?? '';
  if (!sessionId || !turnId) return [];
  const picked = ctx.selectionText.trim();
  const showSelection = picked.length >= SUMMARY_SELECTION_MIN && selectionInside(message);
  const showReply = replyCharsOf(message) >= SUMMARY_REPLY_MIN;
  const items: MenuItem[] = [];
  const disabled = growing ? t('replySummary.menu.growing') : undefined;
  const key = keyOf('reply.summarize') || undefined;
  const point = { x: ctx.x, y: ctx.y };
  if (showSelection) {
    items.push({ label: t('replySummary.menu.selection'), shortcut: key, disabled, run: () => { openSummary({ message, sessionId, turnId, point, scope: 'selection', text: picked }); } });
  }
  if (showReply) {
    items.push({ label: t('replySummary.menu.reply'), shortcut: showSelection ? undefined : key, disabled, run: () => { openSummary({ message, sessionId, turnId, point, scope: 'reply' }); } });
  }
  return items;
}

// Keyboard shortcuts

/** Summarize selections within one AI reply, otherwise the focused pane's latest AI reply unless still growing. */
export function summarizeFromShortcut(): void {
  const selection = window.getSelection();
  const picked = selection && !selection.isCollapsed ? selection.toString().trim() : '';
  if (selection && picked.length >= SUMMARY_SELECTION_MIN && selection.rangeCount) {
    const anchor = selection.getRangeAt(0).commonAncestorContainer;
    const element = anchor instanceof Element ? anchor : anchor.parentElement;
    const message = element?.closest<HTMLElement>('.message.assistant[data-reply-turn]');
    const sessionId = message?.dataset.replySession;
    const turnId = message?.dataset.replyTurn;
    if (message && sessionId && turnId) {
      if (message.dataset.replyGrowing === '1') { toast(t('replySummary.menu.growing'), 3000); return; }
      openSummary({ message, sessionId, turnId, point: cornerOf(message), scope: 'selection', text: picked });
      return;
    }
  }
  const pane = focusedPane();
  const session = pane ? paneSession(pane) : null;
  if (!pane || !session) { toast(t('replySummary.toast.noTarget'), 3000); return; }
  for (let index = session.turns.length - 1; index >= 0; index--) {
    const turn = session.turns[index];
    if (replyIsGrowing(turn)) { toast(t('replySummary.menu.growing'), 3000); return; }
    if (!turn.reply?.trim()) continue;
    const message = pane.host?.querySelector<HTMLElement>(`.message.assistant[data-msg-id="${esc(`${turn.id}:reply`)}"]`) ?? null;
    if (!message) break;
    if (replyCharsOf(message) < SUMMARY_REPLY_MIN) { toast(t('replySummary.error.too-short'), 3000); return; }
    openSummary({ message, sessionId: session.id, turnId: turn.id, point: cornerOf(message), scope: 'reply' });
    return;
  }
  toast(t('replySummary.toast.noTarget'), 3000);
}

/** Position near the reply's top right, constrained to the viewport. */
function cornerOf(message: HTMLElement): { x: number; y: number } {
  const rect = message.getBoundingClientRect();
  return { x: rect.right - POPUP_WIDTH, y: Math.max(rect.top, 0) + EDGE };
}

// Popup

type Tab = 'reply' | 'selection';

interface Popup {
  sessionId: string;
  turnId: string;
  message: HTMLElement;
  point: { x: number; y: number };
  el: HTMLElement;
  anchor: HTMLElement;
  handle: PopoverHandle | null;
  tab: Tab;
  items: ReplySummaryItem[];
  /** IDs of unsaved popup-only summaries (run returned saved:false). Exclude from counts. */
  unsaved: Set<string>;
  loaded: boolean;
  /** Check once at opening whether replyMax limits summarization to the beginning of the reply. */
  longReply: boolean;
  pending: Record<Tab, boolean>;
  /** Track running scopes separately because pending starts at opening. Prevent duplicate submissions for the same scope. */
  running: Record<Tab, boolean>;
  error: Partial<Record<Tab, string>>;
  watch: MutationObserver | null;
}

let popup: Popup | null = null;
/** Prevent the click following button dismissal from immediately reopening the popup. */
let closedAt: { key: string; at: number } | null = null;

export interface OpenSummary {
  message: HTMLElement;
  sessionId: string;
  turnId: string;
  point: { x: number; y: number };
  scope: ReplySummaryScope;
  /** Selected text for selection scope */
  text?: string;
  /** View saved summaries only without invoking a model. */
  saved?: boolean;
}

function closePopup(): void {
  popup?.handle?.close('external');
}

function openFromButton(button: HTMLButtonElement): void {
  const message = button.closest<HTMLElement>('.message.assistant[data-reply-turn]');
  const sessionId = message?.dataset.replySession;
  const turnId = message?.dataset.replyTurn;
  if (!message || !sessionId || !turnId) return;
  const key = `${sessionId}:${turnId}`;
  if (!popup && closedAt && closedAt.key === key && performance.now() - closedAt.at < 300) { closedAt = null; return; }
  const rect = button.getBoundingClientRect();
  openSummary({ message, sessionId, turnId, point: { x: rect.left, y: rect.bottom + 4 }, scope: 'reply', saved: true });
}

function openSummary(options: OpenSummary): void {
  const { message, sessionId, turnId, point, scope } = options;
  if (!message.isConnected) return;
  closePopup();
  const el = node('div', 'rs-pop');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('replySummary.popup.label'));
  el.style.width = `${POPUP_WIDTH}px`;
  // Invisible menu anchor at the opening point because popovers require attached elements. Remove on close.
  const anchor = node('div', 'rs-anchor');
  anchor.style.left = `${point.x}px`;
  anchor.style.top = `${point.y}px`;
  document.body.append(anchor, el);
  const state: Popup = {
    sessionId, turnId, message, point, el, anchor, handle: null,
    tab: scope === 'selection' ? 'selection' : 'reply', items: [], unsaved: new Set(), loaded: false,
    longReply: replyCharsOf(message) > REPLY_SUMMARY_LIMITS.replyMax,
    pending: { reply: scope === 'reply', selection: scope === 'selection' }, running: { reply: false, selection: false }, error: {}, watch: null,
  };
  popup = state;
  const place = () => placePopup(state);
  const handle = openPopover({
    anchor, content: el, place, observe: [el], returnFocus: null, detached: 'keep',
    onClose: reason => {
      if (popup === state) popup = null;
      state.watch?.disconnect();
      state.watch = null;
      anchor.remove();
      el.remove();
      closedAt = reason === 'outside' ? { key: `${sessionId}:${turnId}`, at: performance.now() } : null;
    },
  });
  if (!handle) {
    if (popup === state) popup = null;
    anchor.remove();
    el.remove();
    return;
  }
  state.handle = handle;
  // Close if rendering detaches the associated reply. Observe only child removals along the ancestor chain.
  const watch = new MutationObserver(() => { if (!message.isConnected) handle.close('detached'); });
  state.watch = watch;
  for (let parent: Node | null = message.parentNode; parent; parent = parent.parentNode) {
    watch.observe(parent, { childList: true });
    if (parent === document.documentElement) break;
  }
  paint(state);
  void start(state, options);
}

/** Place just below the point and shift inward on viewport overflow. */
function placePopup(state: Popup): void {
  const { el, point } = state;
  const width = el.offsetWidth || POPUP_WIDTH;
  const height = el.offsetHeight;
  const left = Math.max(EDGE, Math.min(point.x, window.innerWidth - width - EDGE));
  let top = point.y;
  if (top + height > window.innerHeight - EDGE) top = Math.max(EDGE, window.innerHeight - height - EDGE);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

const savedCount = (state: Popup): number => state.items.filter(item => !state.unsaved.has(item.id)).length;

async function start(state: Popup, options: OpenSummary): Promise<void> {
  const { sessionId, turnId } = state;
  try {
    const got = await ask({ kind: 'reply-summary-get', sessionId, turnId }) as { items?: ReplySummaryItem[] };
    state.items = got.items ?? [];
    state.loaded = true;
    setCount(sessionId, turnId, savedCount(state));
  } catch (reason) {
    if (options.saved) { state.pending.reply = false; state.error.reply = errorText(reason); paint(state); return; }
  }
  if (options.scope === 'selection') { await run(state, 'selection', options.text); return; }
  if (!options.saved) {
    const chars = replyCharsOf(state.message);
    if (!state.items.some(item => item.scope === 'reply' && item.text.length < chars)) {
      await run(state, 'reply');
      return;
    }
  }
  state.pending.reply = false;
  paint(state);
}

/** Generation takes seconds. Update counts and buttons even after closure. */
async function run(state: Popup, scope: ReplySummaryScope, text?: string, refresh?: boolean): Promise<void> {
  if (state.running[scope]) return;
  state.running[scope] = true;
  const { sessionId, turnId } = state;
  state.pending[scope] = true;
  delete state.error[scope];
  paint(state);
  try {
    // Only the backend knows account and engine and can coalesce in-flight requests for the same target.
    const result = await ask({ kind: 'reply-summary-run', sessionId, turnId, scope,
      ...(text !== undefined ? { text } : {}), ...(refresh ? { refresh: true } : {}) }) as { item: ReplySummaryItem; saved?: boolean };
    const item = result.item;
    // If saved is false, display with a warning and leave counts unchanged. The summary disappears on reopening.
    const unsaved = result.saved === false;
    state.items = scope === 'reply'
      ? [...state.items.filter(entry => entry.scope !== 'reply' && entry.id !== item.id), item]
      : [...state.items.filter(entry => entry.id !== item.id), item];
    if (unsaved) state.unsaved.add(item.id); else state.unsaved.delete(item.id);
    for (const id of Array.from(state.unsaved)) if (!state.items.some(entry => entry.id === id)) state.unsaved.delete(id);
    // Before initial load or for selection summaries, refetch this turn once to match stored results and counts since the backend evicts oldest entries above 20.
    // Keep unsaved entries (saved:false) in the popup alone even if absent from fetched results.
    if ((!state.loaded && !unsaved) || (scope === 'selection' && !unsaved)) {
      try {
        const got = ((await ask({ kind: 'reply-summary-get', sessionId, turnId })) as { items?: ReplySummaryItem[] }).items;
        if (got) {
          const kept = state.items.filter(entry => state.unsaved.has(entry.id) && !got.some(saved => saved.id === entry.id));
          state.items = [...got, ...kept];
        }
        state.loaded = true;
      } catch { /* Only the new summary is known. */ }
    }
    // Leave counts unchanged if saving failed and stored counts have yet to arrive.
    if (state.loaded || !unsaved) setCount(sessionId, turnId, savedCount(state));
    if (scope === 'selection') state.tab = 'selection';
  } catch (reason) {
    state.error[scope] = errorText(reason);
  }
  state.running[scope] = false;
  state.pending[scope] = false;
  if (popup === state) paint(state);
}

async function remove(state: Popup, item: ReplySummaryItem): Promise<void> {
  const { sessionId, turnId } = state;
  try {
    await ask({ kind: 'reply-summary-delete', sessionId, turnId, id: item.id });
    state.items = state.items.filter(entry => entry.id !== item.id);
    state.unsaved.delete(item.id);
    setCount(sessionId, turnId, savedCount(state));
    if (!state.items.some(entry => entry.scope === 'selection')) state.tab = 'reply';
  } catch (reason) {
    state.error[item.scope === 'selection' ? 'selection' : 'reply'] = errorText(reason);
  }
  if (popup === state) paint(state);
}

function copyText(text: string): void {
  void window.lair.copyText(text).then(() => toast(t('replySummary.btn.copied'), 2000), () => toast(t('replySummary.error.failed'), 3500));
}

/** Return to source by closing the popup, scrolling to the reply and briefly highlighting it. */
function jumpToSource(state: Popup): void {
  const { message } = state;
  state.handle?.close('external');
  if (!message.isConnected) return;
  message.scrollIntoView({ block: 'center', behavior: 'smooth' });
  flashMessage(message);
}

function button(label: string, className: string, run: () => void, disabled = false): HTMLButtonElement {
  const found = node('button', className, label);
  found.type = 'button';
  found.disabled = disabled;
  found.addEventListener('click', run);
  return found;
}

function loadingBlock(): HTMLElement {
  const block = node('div', 'rs-loading');
  block.setAttribute('role', 'status');
  const lines = node('div', 'rs-skeleton');
  lines.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 3; index++) lines.append(node('span', 'rs-line'));
  block.append(lines, node('div', 'rs-loading-text', t('replySummary.loading')));
  return block;
}

function markdownBlock(text: string): HTMLElement {
  const body = node('div', 'rs-md');
  if (markdownHtml) body.innerHTML = markdownHtml(text);
  else body.textContent = text;
  return body;
}

/** Rebuild the small popup DOM in full. */
function paint(state: Popup): void {
  if (popup !== state) return;
  const { el } = state;
  const selections = state.items.filter(item => item.scope === 'selection');
  const reply = state.pending.reply || state.error.reply ? undefined : state.items.find(item => item.scope === 'reply');
  const tabs = selections.length > 0 || state.pending.selection || state.tab === 'selection';
  if (!tabs) state.tab = 'reply';

  const head = node('div', 'rs-head');
  const shown = state.tab === 'selection' ? selections.at(-1) : reply;
  if (tabs) {
    const bar = node('div', 'rs-tabs');
    bar.setAttribute('role', 'tablist');
    const tab = (id: Tab, label: string) => {
      const found = node('button', 'rs-tab', label);
      found.type = 'button';
      found.setAttribute('role', 'tab');
      found.setAttribute('aria-selected', String(state.tab === id));
      found.addEventListener('click', () => {
        if (state.tab === id) return;
        state.tab = id;
        paint(state);
      });
      return found;
    };
    bar.append(tab('reply', t('replySummary.tab.reply')), tab('selection', t('replySummary.tab.selection', { n: selections.length })));
    head.append(bar);
  } else {
    head.append(node('span', 'rs-title', t('replySummary.title.reply')));
  }
  if (shown?.model) head.append(node('span', 'rs-model', shown.model));
  const close = button('', 'rs-close', () => state.handle?.close('external'));
  close.innerHTML = icon('x', 16);
  close.title = t('replySummary.close');
  close.setAttribute('aria-label', t('replySummary.close'));
  head.append(close);

  const body = node('div', 'rs-body');
  if (state.tab === 'reply') {
    if (state.pending.reply) body.append(loadingBlock());
    else if (state.error.reply) body.append(node('p', 'rs-error', state.error.reply));
    else if (reply) {
      body.append(markdownBlock(reply.text));
      if (state.longReply) body.append(node('p', 'rs-unsaved', t('replySummary.longReply')));
      if (state.unsaved.has(reply.id)) body.append(node('p', 'rs-unsaved', t('replySummary.unsaved')));
    }
    else body.append(node('p', 'rs-empty', t('replySummary.empty')));
  } else {
    if (state.pending.selection) body.append(loadingBlock());
    if (state.error.selection) body.append(node('p', 'rs-error', state.error.selection));
    for (const item of selections) {
      const entry = node('div', 'rs-item');
      if (item.quote) {
        const quote = node('blockquote', 'rs-quote', item.quote);
        quote.title = item.quote;
        entry.append(quote);
      }
      entry.append(markdownBlock(item.text));
      if (state.unsaved.has(item.id)) entry.append(node('p', 'rs-unsaved', t('replySummary.unsaved')));
      entry.append(button(t('replySummary.btn.delete'), 'rs-btn rs-item-del', () => { void remove(state, item); }));
      body.append(entry);
    }
    if (!selections.length && !state.pending.selection && !state.error.selection) body.append(node('p', 'rs-empty', t('replySummary.empty')));
  }

  const foot = node('div', 'rs-foot');
  foot.append(button(t('replySummary.btn.source'), 'rs-btn', () => jumpToSource(state)));
  const copyable = state.tab === 'reply' ? reply?.text ?? '' : selections.map(item => item.text).join('\n\n');
  foot.append(button(t('replySummary.btn.copy'), 'rs-btn', () => copyText(copyable), !copyable));
  if (state.tab === 'reply') foot.append(button(t('replySummary.btn.refresh'), 'rs-btn', () => { void run(state, 'reply', undefined, true); }, state.pending.reply));

  el.replaceChildren(head, body, foot);
  placePopup(state);
}
