// Show direct child chat chips below the parent chat pane header.
// Shrink chips into two rows for panes at least 420px tall or one otherwise. Move overflow into the "+N" menu.
// renderPane calls this for every pane on every render. Index once per array and leave DOM untouched for matching appearance keys.
// Determine chip states here independently of the sidebar's unexported activityOf. Reuse existing dictionary keys.
import type { AttentionItem, SessionSummary, WorktreeView } from '../shared/contracts.js';
import { app, followChatLink, paneSession, refreshAllAndWait, scheduleRender, setStopping, type Pane } from './state.js';
import { summaryIndex } from './sub-sessions.js';
import { closeContextMenu, closeContextMenuIn, contextMenuTarget, openContextMenu, setContextMenuOrigin, updateContextMenuText, type MenuGroup } from './context-menu.js';
import { messageOf, node } from './util.js';
import { toast } from './modals.js';
import { engineIdOf } from './engine-label.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as attentionText } from '../shared/i18n/attention.js';
import { t as composerText } from '../shared/i18n/composer.js';

type AnswerKind = Extract<AttentionItem['kind'], 'question' | 'approval' | 'browser-wait' | 'delegation'>;

/** Chip dot class (sidebar sdot-* or neutral fallback) and short label. */
interface ChipState { dot: string; text: string }

const noSessions: SessionSummary[] = [];
const childIndexes = new WeakMap<SessionSummary[], Map<string, SessionSummary[]>>();
const attentionIndexes = new WeakMap<AttentionItem[], Map<string, Set<AnswerKind>>>();
const worktreeIndexes = new WeakMap<WorktreeView[], Map<string, WorktreeView>>();

/** Map parent IDs to direct child summaries in list order, excluding temporary chats. */
export function childIndex(sessions: SessionSummary[]): Map<string, SessionSummary[]> {
  let index = childIndexes.get(sessions);
  if (!index) {
    index = new Map();
    for (const summary of sessions) {
      if (!summary.parentId || summary.temporary) continue;
      const siblings = index.get(summary.parentId);
      if (siblings) siblings.push(summary); else index.set(summary.parentId, [summary]);
    }
    childIndexes.set(sessions, index);
  }
  return index;
}

/** Map chat IDs to pending user response types, distinguishing questions and approvals. */
function attentionIndex(items: AttentionItem[]): Map<string, Set<AnswerKind>> {
  let index = attentionIndexes.get(items);
  if (!index) {
    index = new Map();
    for (const item of items) {
      if (!item.sessionId || (item.kind !== 'question' && item.kind !== 'approval' && item.kind !== 'browser-wait' && item.kind !== 'delegation')) continue;
      const kinds = index.get(item.sessionId);
      if (kinds) kinds.add(item.kind); else index.set(item.sessionId, new Set([item.kind]));
    }
    attentionIndexes.set(items, index);
  }
  return index;
}

/** Check for pending handbacks. Build the index once per snapshot array and share it with chips and rows. */
function hasBrowserWait(sessionId: string): boolean {
  const items = app.snapshot?.attention;
  return items ? Boolean(attentionIndex(items).get(sessionId)?.has('browser-wait')) : false;
}

function worktreeIndex(records: WorktreeView[]): Map<string, WorktreeView> {
  let index = worktreeIndexes.get(records);
  if (!index) {
    index = new Map(records.map(record => [record.id, record]));
    worktreeIndexes.set(records, index);
  }
  return index;
}

function worktreeRecord(summary: SessionSummary): WorktreeView | undefined {
  const records = app.snapshot?.worktrees;
  return summary.worktreeId && records ? worktreeIndex(records).get(summary.worktreeId) : undefined;
}

/** Check actual execution independently of display status to determine stop availability. */
export function subRunning(summary: SessionSummary): boolean {
  return summary.status === 'running' || summary.status === 'stopping' || Boolean(summary.compacting);
}

/**
 * Stop children even outside panes. Share composer stopRequest's app.stopping lock until list refresh
 * to prevent duplicate stops from stale running summaries on menu reopen.
 */
export async function stopSubSession(sessionId: string): Promise<void> {
  if (app.stopping.has(sessionId)) return;
  setStopping(sessionId, true); scheduleRender();
  try { await window.lair.request({ kind: 'stop', sessionId }); }
  catch (reason) { toast(composerText('composer.stopUnconfirmed', { reason: messageOf(reason) }), 5000); }
  finally { await refreshAllAndWait(); setStopping(sessionId, false); scheduleRender(); }
}

/** Worktree record eligible for the existing row merge button, or undefined. Reuse for the chip merge action. */
export function mergeableWorktree(summary: SessionSummary): WorktreeView | undefined {
  const record = worktreeRecord(summary);
  return record && record.kind === 'worktree' && !record.outOfRoot && record.stage === 'ready' ? record : undefined;
}

/** First matching chip status wins: awaiting reply, running, queued, paused, failed, merge recorded, completed. */
export function chipState(summary: SessionSummary): ChipState {
  const kinds = app.snapshot?.attention ? attentionIndex(app.snapshot.attention).get(summary.id) : undefined;
  if (summary.status === 'waiting-approval') return { dot: 'sdot-warn', text: sidebarText(summary.asking ? 'sidebar.row.askWait' : 'sidebar.row.approvalWait') };
  if (summary.openQuestion) return { dot: 'sdot-warn', text: sidebarText('sidebar.row.askWait') };
  // Running takes precedence below. Pending handbacks usually follow request completion so overlap is rare.
  if (kinds?.has('browser-wait') && summary.status !== 'running' && summary.status !== 'stopping' && !summary.compacting) {
    return { dot: 'sdot-warn', text: sidebarText('sidebar.row.browserWait') };
  }
  if (kinds?.has('question')) return { dot: 'sdot-warn', text: sidebarText('sidebar.row.askWait') };
  // Delegated screen work has no row of its own, so a command it delegated that waits for approval shows here.
  if (kinds?.has('approval') || (summary.parentRole === 'screen' && kinds?.has('delegation'))) return { dot: 'sdot-warn', text: sidebarText('sidebar.row.approvalWait') };
  if (summary.compacting) return { dot: 'sdot-live', text: sidebarText(summary.summarizing ? 'sidebar.row.compactSummary' : 'sidebar.row.compactContext') };
  if (summary.status === 'running') return { dot: 'sdot-live', text: sidebarText('sidebar.row.replying') };
  if (summary.status === 'stopping') return { dot: 'sdot-live', text: sidebarText('sidebar.row.stopping') };
  if (summary.delegating) return { dot: 'sdot-live', text: sidebarText('sidebar.row.delegPlain', { n: summary.delegating }) };
  const screens = screenRunning(summary.id).n;
  if (screens) return { dot: 'sdot-live', text: sidebarText('sidebar.row.screenRunning', { n: screens }) };
  if (summary.queued) return { dot: 'sdot-info', text: sidebarText('sidebar.sub.chipQueued') };
  if (summary.held) return { dot: summary.parentRole === 'screen' ? 'sdot-warn' : 'sdot-info', text: attentionText('attention.kind.held') };
  if (summary.status === 'failed') return { dot: 'sdot-danger', text: sidebarText('sidebar.row.failed') };
  if (summary.status === 'unknown') return { dot: 'sdot-danger', text: sidebarText('sidebar.row.unknown') };
  if (summary.status === 'interrupted') return { dot: '', text: sidebarText('sidebar.row.stopped') };
  if (summary.status === 'idle') return { dot: '', text: sidebarText('sidebar.sub.chipIdle') };
  if (worktreeRecord(summary)?.merged?.length) return { dot: 'sdot-success', text: sidebarText('sidebar.sub.chipMerged') };
  return { dot: '', text: sidebarText('sidebar.sub.chipDone') };
}

/**
 * Delegated screen work of a conversation that is not finished: how many, and when the earliest current work started.
 * It has no row of its own, so its parent counts it like a delegation.
 */
export function screenRunning(sessionId: string): { n: number; since?: string } {
  let n = 0;
  let since: string | undefined;
  for (const child of childIndex(app.snapshot?.sessions ?? noSessions).get(sessionId) ?? []) {
    if (child.parentRole !== 'screen') continue;
    // Screen work below screen work has no row either.
    const below = screenRunning(child.id);
    if (!(subRunning(child) || child.status === 'waiting-approval' || child.queued || child.delegating || below.n)) continue;
    n++;
    for (const at of [child.workingSince, below.since]) if (at && (!since || at < since)) since = at;
  }
  return { n, since };
}

/** Text for a conversation whose delegated screen work waits for the user, or an empty string. */
export function screenWait(sessionId: string): string {
  for (const child of childIndex(app.snapshot?.sessions ?? noSessions).get(sessionId) ?? []) {
    if (child.parentRole !== 'screen') continue;
    const state = chipState(child);
    if (state.dot === 'sdot-warn') return state.text;
    // Screen work below screen work has no row either.
    const below = screenWait(child.id);
    if (below) return below;
  }
  return '';
}

/** Text for a row whose delegated screen work or own tab waits for the user, or an empty string. */
export function rowWait(sessionId: string): string {
  return screenWait(sessionId) || (hasBrowserWait(sessionId) ? sidebarText('sidebar.row.browserWait') : '');
}

function chipOf(summary: SessionSummary, state: ChipState): HTMLButtonElement {
  const title = summary.title;
  const chip = node('button', 'sub-chip');
  chip.type = 'button';
  chip.dataset.sessionId = summary.id;
  // Use engine color --ec for the running dot (sdot-live), matching sidebar rows.
  chip.style.setProperty('--ec', `var(--engine-${engineIdOf(summary.engine)})`);
  chip.title = sidebarText('sidebar.sub.chipTitle', { title, state: state.text });
  const dot = node('span', `session-item-sdot${state.dot ? ` ${state.dot}` : ''}`);
  dot.setAttribute('aria-hidden', 'true');
  chip.dataset.dot = state.dot;
  chip.dataset.state = state.text;
  chip.append(dot, node('span', 'sub-chip-title', title));
  // Show text only for states requiring attention (awaiting reply, failure, unknown). Use dot color and chip title alone otherwise.
  if (state.dot === 'sdot-warn' || state.dot === 'sdot-danger') chip.append(node('span', `sub-chip-state${state.dot === 'sdot-danger' ? ' is-danger' : ''}`, state.text));
  chip.addEventListener('click', () => { followChatLink(summary.id); });
  return chip;
}

/** Return the most urgent hidden dot class and its chip for copying --ec. Fall back to an empty string and undefined. */
const URGENCY = ['sdot-warn', 'sdot-danger', 'sdot-live', 'sdot-info'];
function urgentDot(chips: HTMLElement[]): { dot: string; chip?: HTMLElement } {
  let best = -1;
  let bestDot = '';
  let bestChip: HTMLElement | undefined;
  for (const chip of chips) {
    const rank = URGENCY.indexOf(chip.dataset.dot ?? '');
    if (rank >= 0 && (best < 0 || rank < best)) { best = rank; bestDot = URGENCY[rank]; bestChip = chip; }
  }
  return { dot: bestDot, chip: bestChip };
}

// Button width changes only when the overflow dot appears or disappears.
function updateMoreDot(more: HTMLElement, hidden: HTMLElement[]): boolean {
  const { dot, chip: dotChip } = urgentDot(hidden);
  const dotEl = more.firstElementChild as HTMLElement;
  const wasHidden = dotEl.hidden;
  dotEl.className = `session-item-sdot${dot ? ` ${dot}` : ''}`;
  const engineColor = dotChip?.style.getPropertyValue('--ec');
  if (engineColor) dotEl.style.setProperty('--ec', engineColor); else dotEl.style.removeProperty('--ec');
  dotEl.hidden = !dot;
  return wasHidden !== dotEl.hidden;
}

/** One "+N" button opens the shared menu for all children, reading chips on click. */
function moreButton(strip: HTMLElement): HTMLButtonElement {
  const button = node('button', 'sub-more');
  button.type = 'button';
  button.append(node('span', 'session-item-sdot'), node('span', 'sub-more-text'));
  button.firstElementChild?.setAttribute('aria-hidden', 'true');
  button.addEventListener('click', event => {
    const chips = Array.from(strip.querySelectorAll<HTMLElement>('.sub-chip[data-session-id]'));
    const groups: MenuGroup[] = [chips.map(chip => {
      const id = chip.dataset.sessionId!;
      return {
        label: chip.querySelector('.sub-chip-title')?.textContent ?? '',
        shortcut: chip.dataset.state,
        run: () => { followChatLink(id); },
      };
    })];
    openContextMenu(groups, button, { title: sidebarText('sidebar.sub.listTitle', { n: chips.length }), source: event.detail === 0 ? 'keyboard' : 'mouse' });
  });
  return button;
}

/** Corrections after the computed count, needed when the label or dot becomes wider than measured. */
const FIT_RETRIES = 3;

/**
 * Measure layout to decide which chips to hide only after chip creation or pane resize.
 * Show all chips and use offsetTop to find chips beyond L rows. If "+N" wraps past the last row, compute how many chips leave room for it
 * from measured edges. The number of forced layouts stays constant regardless of chip count.
 */
function fitStrip(strip: HTMLElement, host: HTMLElement): void {
  if (strip.classList.contains('hidden')) return;
  const chips = Array.from(strip.querySelectorAll<HTMLElement>('.sub-chip[data-session-id]'));
  const active = strip.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const more = strip.querySelector<HTMLButtonElement>('.sub-more') ?? moreButton(strip);
  const lines = host.clientHeight >= 420 ? 2 : 1;
  // Measure row positions with all chips visible and the button removed.
  const target = contextMenuTarget();
  const menuOnMore = target === more;
  const menuChip = target && strip.contains(target) ? target.closest<HTMLElement>('.sub-chip') : null;
  more.remove();
  for (const chip of chips) if (chip.hidden) chip.hidden = false;
  // Stop at the first chip past the allowed rows. lastStart is the first chip on the last allowed row.
  const tops: number[] = [];
  let visible = -1;
  let lastStart = 0;
  for (let order = 0; order < chips.length; order++) {
    const top = chips[order].offsetTop;
    if (tops.includes(top)) continue;
    if (tops.length === lines) { visible = order; break; }
    tops.push(top);
    lastStart = order;
  }
  if (visible < 0) {
    if (target && menuChip) setContextMenuOrigin(target, menuChip);
    if (menuOnMore) closeContextMenu();
    // If button removal leaves menu focus on body, focus the last chip.
    if (active === more || (menuOnMore && (!document.activeElement || document.activeElement === document.body))) chips[chips.length - 1]?.focus();
    return;
  }
  // Read the last row's right edges while every chip is still visible. Lines break on natural widths, so the edges survive hiding later chips.
  const lastTop = tops[lines - 1];
  const style = getComputedStyle(strip);
  const limit = strip.getBoundingClientRect().right - (parseFloat(style.paddingRight) || 0) - (parseFloat(style.columnGap) || 0);
  const rights = chips.slice(lastStart, visible).map(chip => chip.getBoundingClientRect().right);
  // Hide overflow, append the button and check whether it fits on the final allowed row.
  const show = (count: number): boolean => {
    chips.forEach((chip, order) => { const hide = order >= count; if (chip.hidden !== hide) chip.hidden = hide; });
    const hidden = chips.slice(count);
    (more.lastElementChild as HTMLElement).textContent = `+${hidden.length}`;
    updateMoreDot(more, hidden);
    more.setAttribute('aria-label', sidebarText('sidebar.sub.moreAria', { n: hidden.length }));
    if (more.parentElement !== strip) strip.append(more);
    return count === 0 || more.offsetTop <= lastTop;
  };
  if (!show(visible)) {
    // Hiding more chips barely narrows the button (digit widths), so allow 2px and let the retries lower this upper bound.
    const width = more.getBoundingClientRect().width;
    let count = visible - 1;
    while (count > lastStart && rights[count - lastStart - 1] + width > limit + 2) count--;
    for (let retry = 0; !show(count) && count > lastStart; retry++) count = retry < FIT_RETRIES ? count - 1 : lastStart;
  }
  if (target && menuChip) setContextMenuOrigin(target, menuChip.hidden ? more : menuChip);
  if (active && (active === more || active.hidden)) more.focus();
}

/** Refit only the resized strip without rebuilding chip DOM. Stop observing detached hosts. */
const stripResize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
  for (const entry of entries) {
    const host = entry.target as HTMLElement;
    if (!host.isConnected) { unwatch(host); continue; }
    const strip = host.querySelector<HTMLElement>('[data-role="pane-subs"]');
    if (strip) fitStrip(strip, host);
  }
});

/** Clear and hide the strip unless already empty. Close any menu opened from its chips before changing DOM. */
// Reobserving triggers another initial fit notification. Track observed panes to avoid repeating this on every render.
const watched = new WeakSet<HTMLElement>();
function watch(host: HTMLElement): void { if (stripResize && !watched.has(host)) { watched.add(host); stripResize.observe(host); } }
function unwatch(host: HTMLElement): void { if (watched.delete(host)) stripResize?.unobserve(host); }

function clearStrip(strip: HTMLElement, host: HTMLElement): void {
  unwatch(host);
  if (strip.dataset.subKey === undefined && strip.classList.contains('hidden')) return;
  closeContextMenuIn(strip);
  strip.replaceChildren();
  delete strip.dataset.subKey;
  strip.classList.add('hidden');
}

/**
 * renderPane refreshes one strip on full and partial renders. Clear and hide for new chats, terminals, missing chats or no children.
 * Work scales with this chat's child count. Leave DOM untouched when appearance keys match.
 */
export function renderSubStrip(pane: Pane, host: HTMLElement): void {
  const strip = host.querySelector<HTMLElement>('[data-role="pane-subs"]');
  if (!strip) return;
  const sessions = app.snapshot?.sessions;
  const session = sessions && !pane.terminal && !pane.showingNew ? paneSession(pane) : null;
  // Delegated screen work has a card in the conversation. Show a chip only while it waits for the user, because the card may be scrolled away.
  const children = session && sessions
    ? childIndex(sessions).get(session.id)?.filter(child => child.parentRole !== 'screen' || chipState(child).dot === 'sdot-warn') : undefined;
  if (!session || !sessions || !children?.length) { clearStrip(strip, host); return; }
  // Prepare the menu provider index at render time to avoid scanning on menu open.
  summaryIndex(sessions);
  if (app.snapshot?.worktrees) worktreeIndex(app.snapshot.worktrees);
  const states = children.map(chipState);
  const rows = children.map((child, order) => [child.id, order, child.title, engineIdOf(child.engine), states[order].dot, states[order].text] as const);
  const key = JSON.stringify([session.id, uiLocale(), rows]);
  // Resume observation for reattached panes before comparing keys because the callback unobserved them. Skip panes already observed.
  watch(host);
  if (strip.dataset.subKey === key && !strip.classList.contains('hidden')) return;
  // Update partially only for identical chat, language and order, which also preserves overflow menu order.
  const previous: [string, string, typeof rows] | undefined = strip.dataset.subKey && JSON.parse(strip.dataset.subKey);
  const sameList = previous && previous[0] === session.id && previous[1] === uiLocale()
    && previous[2].length === rows.length && rows.every(([id], i) => previous[2][i][0] === id);
  let refit = !sameList;
  if (sameList) {
    const more = strip.querySelector<HTMLElement>('.sub-more');
    let focus: HTMLElement | undefined;
    let hiddenChanged = false;
    rows.forEach((row, i) => {
      if (row.every((value, j) => previous[2][i][j] === value)) return;
      const chip = strip.children[i] as HTMLElement;
      // Close only menus whose available actions such as stop changed with status. Keep menus on other chips open.
      closeContextMenuIn(chip);
      const next = chipOf(children[i], states[i]);
      next.hidden = chip.hidden;
      // Dot color and tooltip changes leave dimensions unchanged. Hidden dots also drive the overflow indicator.
      if (row[2] !== previous[2][i][2] || chip.querySelector('.sub-chip-state')?.textContent !== next.querySelector('.sub-chip-state')?.textContent) refit = true;
      if (chip.hidden) hiddenChanged = true;
      if (document.activeElement === chip) focus = next;
      chip.replaceWith(next);
      if (more) updateContextMenuText(more, i, children[i].title, states[i].text);
    });
    if (hiddenChanged && more && !refit) {
      refit = updateMoreDot(more, Array.from(strip.querySelectorAll<HTMLElement>('.sub-chip[hidden]')));
    }
    focus?.focus({ preventScroll: true });
  } else {
    closeContextMenuIn(strip);
  }
  const active = !sameList && strip.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const focusedId = active?.dataset.sessionId;
  const focusedMore = active?.classList.contains('sub-more');
  if (!sameList) strip.replaceChildren(...children.map((child, order) => chipOf(child, states[order])));
  strip.dataset.subKey = key;
  if (!refit) return;
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', sidebarText('sidebar.sub.stripAria'));
  strip.classList.remove('hidden');
  if (focusedId) strip.querySelector<HTMLElement>(`.sub-chip[data-session-id="${CSS.escape(focusedId)}"]`)?.focus();
  // Fitting reads layout, so run only after creating chips here or resizing the pane in stripResize.
  fitStrip(strip, host);
  if (focusedMore) {
    const visibleChips = Array.from(strip.querySelectorAll<HTMLElement>('.sub-chip[data-session-id]')).filter(chip => !chip.hidden);
    (strip.querySelector<HTMLElement>('.sub-more') ?? visibleChips[visibleChips.length - 1])?.focus();
  }
}
