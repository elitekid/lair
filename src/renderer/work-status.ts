// Compact progress inside the bubble shows status and elapsed time above (.work-line.is-running) and progress text below (.work-line-progress).
// chat.ts updates .nf-live in place. panes.ts updateIndicator uses these functions for status and elapsed time.
// Share data-role="streaming-time" with the bottom progress row so panes.ts tickIndicators updates both every second.
import { syncChatFold } from './chat-folds.js';
import type { Turn } from '../shared/contracts.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t as workGitText } from '../shared/i18n/work-git.js';
import { formatElapsed, node } from './util.js';
import { icon } from './icon-render.js';

/** Localized status text. generic marks uninformative labels like Working and attention indicates waiting for the user. */
export interface WorkLineStatus { text: string; generic: boolean; attention: boolean; kind: 'approval' | 'ask'; since: string }

/** Elapsed time alone without a separator. The one-second clock in panes.ts uses the same text inside work rows. */
function elapsedLabel(since: string): string {
  return `${formatElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1000)))}`;
}

/** Pending async question text from the approval wait message table. */
export function asyncQuestionStatusText(): string {
  return workGitText('workGit.act.simple.questionNeeded');
}

/** Append status and elapsed elements after live progress. Initialize with Working to avoid an empty row before painting. */
export function workStatusEls(turn: Turn): HTMLElement[] {
  // paintWorkLine shows the question mark only while awaiting an answer. Place it before the status span because its text is replaced wholesale.
  const ask = node('span', 'work-line-ask hidden');
  ask.innerHTML = icon('question', 12);
  ask.setAttribute('aria-hidden', 'true');
  const status = node('span', 'work-line-status', convoText('convo.work.running'));
  status.dataset.role = 'work-status';
  status.dataset.generic = '1';
  const time = node('span', 'work-line-time', elapsedLabel(turn.createdAt));
  time.dataset.role = 'streaming-time';
  return [ask, status, time];
}

/** Remeasure clipping (is-clipped, role, tabindex) for current text and width. Temporarily collapse is-full and restore it afterward. */
function measureClip(container: HTMLElement, live: HTMLElement): void {
  if (!container.dataset.measuredText) return;
  const full = container.classList.contains('is-full');
  if (full) container.classList.remove('is-full');
  const clipped = live.scrollWidth > live.clientWidth;
  if (full && clipped) container.classList.add('is-full');
  container.classList.toggle('is-clipped', clipped);
  if (clipped) {
    container.setAttribute('role', 'button');
    syncChatFold(container, full, container);
    container.tabIndex = 0;
  } else {
    syncChatFold(container, false, container);
    container.removeAttribute('role');
    container.removeAttribute('aria-expanded');
    container.removeAttribute('tabindex');
  }
}

/** Coalesce pending requestAnimationFrame callbacks per element. */
const clipPending = new WeakSet<HTMLElement>();
function scheduleClip(container: HTMLElement, live: HTMLElement): void {
  if (clipPending.has(container)) return;
  clipPending.add(container);
  requestAnimationFrame(() => {
    clipPending.delete(container);
    if (!live.isConnected || !container.isConnected) { unwatchWidth(container); return; }
    measureClip(container, live);
  });
}

/** Observe width changes only, once per element. Disconnect on the next call or callback after removal. */
const widthWatchers = new WeakMap<HTMLElement, ResizeObserver>();
function unwatchWidth(container: HTMLElement): void {
  widthWatchers.get(container)?.disconnect();
  widthWatchers.delete(container);
  delete container.dataset.measuredText;
}
function watchWidth(container: HTMLElement, live: HTMLElement): void {
  if (widthWatchers.has(container) || typeof ResizeObserver === 'undefined') return;
  let width = -1;
  const observer = new ResizeObserver(entries => {
    if (!container.isConnected) { unwatchWidth(container); return; }
    const next = Math.round(entries[entries.length - 1]?.contentRect.width ?? 0);
    const changed = width !== -1 && next !== width;
    width = next;
    if (changed) scheduleClip(container, live);
  });
  widthWatchers.set(container, observer);
  observer.observe(container);
}

export function syncWorkLine(line: HTMLElement): void {
  const live = line.closest('.work-group')?.querySelector<HTMLElement>('[data-role="live"]');
  const status = line.querySelector<HTMLElement>('[data-role="work-status"]');
  if (!live || !status) return;
  const statusText = (status.textContent ?? '').trim();
  // Always keep status above separate progress text. Omit progress only when identical.
  const progress = line.classList.contains('is-attention') ? '' : (live.textContent ?? '').trim();
  live.classList.toggle('hidden', !progress || progress === statusText);
  const container = live.parentElement;
  const visible = live.classList.contains('hidden') ? '' : progress;
  if (container && (container.dataset.measuredText ?? '') !== visible) {
    const previous = container.dataset.measuredText;
    container.dataset.measuredText = visible;
    // For streaming additions to the same sentence, preserve expansion and remeasure. Collapse and measure afresh for different text.
    const appending = previous && visible.startsWith(previous);
    if (!appending) {
      container.classList.remove('is-full', 'is-clipped');
      syncChatFold(container, false, container);
      container.removeAttribute('role');
      container.removeAttribute('aria-expanded');
      container.removeAttribute('tabindex');
    }
    if (visible) {
      watchWidth(container, live);
      if (!appending || !container.classList.contains('is-clipped')) scheduleClip(container, live);
    } else unwatchWidth(container);
  }
  status.classList.toggle('hidden', !statusText);
  const title = [statusText, progress].filter(Boolean).join(' ');
  if (line.title !== title) line.title = title;
}

/**
 * Update status and elapsed time in this request's running work row within the pane only when text changes. Return false for missing rows or elements
 * so the caller keeps showing the bottom progress row.
 */
export function paintWorkLine(host: ParentNode, turnId: string, state: WorkLineStatus): boolean {
  const line = host.querySelector<HTMLElement>(`[data-role="messages"] .work-group[data-turn-id="${CSS.escape(turnId)}"] .work-line.is-running`);
  const status = line?.querySelector<HTMLElement>('[data-role="work-status"]');
  const time = line?.querySelector<HTMLElement>('[data-role="streaming-time"]');
  if (!line || !status || !time) return false;
  if (status.textContent !== state.text) status.textContent = state.text;
  const generic = state.generic ? '1' : '0';
  if (status.dataset.generic !== generic) status.dataset.generic = generic;
  line.classList.toggle('is-attention', state.attention);
  if (line.dataset.wait !== state.kind) line.dataset.wait = state.kind;
  line.querySelector('.work-line-ask')?.classList.toggle('hidden', !(state.attention && state.kind === 'ask'));
  const elapsed = elapsedLabel(state.since);
  if (time.textContent !== elapsed) time.textContent = elapsed;
  syncWorkLine(line);
  return true;
}
