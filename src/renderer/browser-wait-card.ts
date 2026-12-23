// Browser handback cards. When the AI hands over a tab or a user takes manual control,
// the request ends with a record in turn.browser.waits. Render that record in the request bubble.
// Reuse the async-question.ts layout and send handback text to this conversation like sendAnswer.
// Update the view only when the backend marks the record returned and the bubble redraws. Branch solely on state and kind.
import type { BrowserWait } from '../shared/browser-wait.js';
import type { Session, Turn } from '../shared/contracts.js';
import type { MenuGroup } from './context-menu.js';
import { giveBackCountdown } from './browser-give-back.js';
import { icon } from './icon-render.js';
import { toast } from './modals.js';
import { paneSession, refreshAllAndWait, type Pane } from './state.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { screenCodeOf } from '../shared/i18n/wire.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t } from '../shared/i18n/browser.js';
import { chatRefDisplay } from './chat-ref-display.js';

/** Share sending status and retry request ID across panes by record key for single acceptance. Keep the latest 60 and never discard active sends. */
interface SendState { busy: boolean; requestId?: string; requestText?: string }
const SEND_LIMIT = 60;
const sends = new Map<string, SendState>();

function setSend(key: string, value: SendState | null): void {
  sends.delete(key);
  if (!value) return;
  sends.set(key, value);
  if (sends.size <= SEND_LIMIT) return;
  for (const [old, other] of sends) {
    if (sends.size <= SEND_LIMIT) break;
    if (old !== key && !other.busy) sends.delete(old);
  }
}

/**
 * Send predefined handback text directly without using the input. Like async-question.ts sendAnswer, include only kind, sessionId, requestId and text.
 * Always use the wait ID as request ID, including network retries. Concurrent panel resume and another window's card handback share the ID for single acceptance.
 * If different text already used this ID (panel accepted first), refresh the record and suppress failure if closed.
 */
async function sendReturn(pane: Pane, sessionId: string, waitId: string, key: string, sync: () => void): Promise<void> {
  if (sends.get(key)?.busy) return;
  if (!inputOpen()) { toast(inputBlockReason(true) || t('browser.wait.blocked'), 3500); return; }
  const text = t('browser.wait.sendText');
  const requestId = waitId;
  setSend(key, { busy: true, requestId, requestText: text });
  sync();
  let failure: string | undefined;
  try {
    await window.lair.request({ kind: 'send', sessionId, requestId, text });
    setSend(key, null);
  } catch (reason) {
    const raw = reason instanceof Error ? reason.message : String(reason);
    const rejected = raw.includes('LAIR_SEND_REJECTED:');
    const msg = messageOf(reason);
    setSend(key, rejected ? null : { busy: false, requestId, requestText: text });
    const installing = rejected && screenCodeOf(reason) === 'engine-installing';
    failure = rejected ? installing ? msg : composerText('composer.send.rejected', { reason: msg }) : composerText('composer.send.unconfirmed', { reason: msg });
  } finally {
    const rest = sends.get(key);
    if (rest?.busy) setSend(key, { ...rest, busy: false });
    sync();
    await refreshAllAndWait();
  }
  if (failure === undefined) return;
  // On failure only, search backward by wait ID because app-initiated requests move the wait to the new request.
  const turns = paneSession(pane)?.turns ?? [];
  let now: BrowserWait | undefined;
  for (let index = turns.length - 1; index >= 0 && !now; index--) now = turns[index].browser?.waits?.find(wait => wait.id === waitId);
  if (now && now.state !== 'waiting') return;
  toast(failure, 6000);
}

/** Build pending cards at the bubble bottom or return null. Place completed waits chronologically via browserWaitCard. Recreate nodes per render without accumulating observers or timers. */
export function browserWaitCards(pane: Pane, session: Session, turn: Turn): HTMLElement | null {
  const waits = turn.browser?.waits?.filter(wait => wait.state === 'waiting');
  if (!waits?.length) return null;
  const wrap = node('div', 'lair-browser-waits');
  for (const wait of waits) wrap.append(card(pane, session, turn, wait));
  return wrap;
}

/** One compact completed wait card placed chronologically by the bubble. */
export function browserWaitCard(pane: Pane, session: Session, turn: Turn, wait: BrowserWait): HTMLElement {
  return card(pane, session, turn, wait);
}

function card(pane: Pane, session: Session, turn: Turn, wait: BrowserWait): HTMLElement {
  const waiting = wait.state === 'waiting';
  const root = node('section', `lair-approval lair-question lair-browser-wait ${waiting ? 'is-pending' : 'is-folded'}`);
  root.dataset.waitId = wait.id;
  root.dataset.waitState = wait.state;
  root.setAttribute('aria-label', t('browser.wait.aria'));
  if (!waiting) {
    const folded = wait.state === 'returned' ? (wait.auto ? 'browser.wait.returnedAuto' : 'browser.wait.returned') : 'browser.wait.closed';
    root.append(node('p', 'lair-approval-note lair-wait-fold', t(folded)));
    return root;
  }
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('arrow-bend-up-left', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', t(wait.kind === 'takeover' ? 'browser.wait.title.takeover' : 'browser.wait.title.handoff')));
  root.append(head);
  if (wait.reason) root.append(node('p', 'lair-approval-note lair-wait-reason', chatRefDisplay(wait.reason)));
  if (wait.url) {
    const url = node('span', 'browser-approval-url', wait.url);
    url.title = wait.url;
    root.append(url);
  }
  // Append remaining time to the guidance so hiding it without a tab leaves no blank line.
  const note = node('p', 'lair-approval-note', t('browser.wait.note'));
  note.append(' ', giveBackCountdown(wait.tabId));
  root.append(note);

  const key = JSON.stringify([session.id, turn.id, wait.id]);
  const actions = node('div', 'lair-approval-actions browser-approval-actions');
  const back = node('button', 'btn btn-primary', t('browser.wait.return'));
  back.type = 'button';
  back.dataset.act = 'return';
  const sync = () => {
    const busy = Boolean(sends.get(key)?.busy);
    back.disabled = busy;
    back.textContent = t(busy ? 'browser.wait.returning' : 'browser.wait.return');
  };
  back.addEventListener('click', () => { sync(); if (!back.disabled) void sendReturn(pane, session.id, wait.id, key, sync); });
  sync();
  actions.append(back);
  root.append(actions);
  return root;
}

/** Context menu clicks existing card buttons and honors disabled states. Read only card DOM synchronously. Return null for collapsed cards. */
export function browserWaitMenuGroups(root: HTMLElement): MenuGroup[] | null {
  const items = Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-act]')).map(action => ({
    label: action.dataset.act === 'return' ? t('browser.wait.return') : action.textContent?.trim() || '',
    icon: action.dataset.act === 'return' ? 'arrow-bend-up-left' : undefined,
    disabled: action.disabled ? t('browser.wait.returning') : undefined,
    run: () => action.click(),
  })).filter(item => item.label);
  return items.length ? [items] : null;
}
