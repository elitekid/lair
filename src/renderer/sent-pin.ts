// On send align the new user bubble to the pane top and disable bottom following.
// Add trailing space (.sent-pin-room) when content below is insufficient for alignment. Shrink it as the reply grows.
// chat.ts, panes.ts, composer.ts and multi-send.ts call only these functions. Unpinned panes incur only the initial guard.
import type { Session } from '../shared/contracts.js';
import { setSentPin, setSentRoom, type Pane, type SentPin } from './state.js';

/** Top gap in pixels for the bubble, close to existing .messages top padding (--space-4). */
const TOP_MARGIN = 12;
/** Release the pin as user scrolling when displacement exceeds this many pixels. */
const LEAVE_GAP = 2;

function roomElement(pane: Pane): HTMLElement | null {
  return pane.host?.querySelector<HTMLElement>(':scope > .chat-container > [data-role="sent-pin-room"]') ?? null;
}

/** Write spacer height only via style.height and only on change. */
function writeRoom(pane: Pane, room: number) {
  if (pane.sentRoom === room) return;
  setSentRoom(pane, room);
  const element = roomElement(pane);
  if (element) element.style.height = `${room}px`;
}

/**
 * Content end excluding spacer in scroll coordinates equals spacer top plus subsequent element heights (including pane-note-slot) and pane bottom padding.
 * Without overflow scrollHeight cannot fall below clientHeight, so subtracting spacer height underestimates. Read only.
 */
function contentEnd(pane: Pane, scroller: HTMLElement): number {
  const element = roomElement(pane);
  if (!element) return scroller.scrollHeight - pane.sentRoom;
  let end = scroller.scrollTop + element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  for (let next = element.nextElementSibling; next; next = next.nextElementSibling) end += next.getBoundingClientRect().height;
  return end + (parseFloat(getComputedStyle(scroller).paddingBottom) || 0);
}

// Failures still call back to discarded sending panes. Allow replacement panes to cancel retained waits too.
const sentWaits = new WeakMap<Pane, SentPin>();
const cancelledWaits = new WeakSet<SentPin>();

export function restoreSentWait(pane: Pane, pin: SentPin): void {
  if (!cancelledWaits.has(pin)) setSentPin(pane, pin);
}

/** Arm when send submission starts. Collect conversation request and inserted instruction IDs once per send. */
export function holdSentPin(pane: Pane, session: Session) {
  const known = new Set<string>();
  for (const turn of session.turns) {
    known.add(turn.id);
    for (const steer of turn.steers ?? []) known.add(`steer:${steer.id}`);
  }
  const pin = { sessionId: session.id, known, top: 0, held: false, msgId: null };
  sentWaits.set(pane, pin);
  setSentPin(pane, pin);
}

/** Release the pin. With clearRoom reset the spacer to zero too, pulling scroll position toward the bottom. */
export function releaseSentPin(pane: Pane, clearRoom: boolean) {
  if (pane.sentPin) setSentPin(pane, null);
  if (clearRoom) writeRoom(pane, 0);
}

/** Cancel only unaligned pending pins for failed dispatches in the same conversation. Preserve aligned pins and spacers. */
export function dropSentWait(pane: Pane, sessionId: string) {
  const sent = sentWaits.get(pane);
  if (sent?.sessionId === sessionId) { cancelledWaits.add(sent); sentWaits.delete(pane); }
  const pin = pane.sentPin;
  if (pin?.known && pin.sessionId === sessionId) setSentPin(pane, null);
}

/** After pane reconstruction restore held questions even without spacer space. */
export function restoreSentPin(pane: Pane, sessionId: string, room: number, top: number, held = false, msgId: string | null = null) {
  if (!(room > 0) && !held) return;
  writeRoom(pane, room);
  setSentPin(pane, { sessionId, known: null, top, held, msgId }); // Restore the pinned bubble ID (null for older data)
}

/** After reconstruction writes scrollTop, sync pin top to avoid false user scroll detection and release. */
export function syncSentPinTop(pane: Pane, top: number) {
  const pin = pane.sentPin;
  if (pin && !pin.known && pin.top !== top) setSentPin(pane, { ...pin, top });
}

/**
 * Align after rendering only while pending. Scan requests backward for unknown user bubbles until reaching a known request.
 * If the oldest new bubble has rendered, align its top to the pane margin and disable following. Return true on alignment.
 */
export function placeSentPin(pane: Pane, session: Session, messages: HTMLElement, scroller: HTMLElement): boolean {
  const pin = pane.sentPin;
  if (!pin) return false;
  if (pin.sessionId !== session.id) { releaseSentPin(pane, true); return false; }
  if (!pin.known) return false;
  if (cancelledWaits.has(pin)) { releaseSentPin(pane, false); return false; }
  const found: string[] = [];
  for (let index = session.turns.length - 1; index >= 0; index--) {
    const turn = session.turns[index];
    const steers = turn.steers;
    if (steers) for (let at = steers.length - 1; at >= 0; at--) if (!pin.known.has(`steer:${steers[at].id}`)) found.push(`steer:${steers[at].id}`);
    if (pin.known.has(turn.id)) break;
    found.push(turn.id);
  }
  for (let index = found.length - 1; index >= 0; index--) {
    const bubble = messages.querySelector<HTMLElement>(`.message.user[data-msg-id="${found[index]}"]`);
    if (!bubble) continue;
    const target = Math.max(0, scroller.scrollTop + bubble.getBoundingClientRect().top - scroller.getBoundingClientRect().top - TOP_MARGIN);
    // Grow only enough for alignment based on content end excluding the spacer. Grow first to avoid clipping scrollTop below.
    writeRoom(pane, Math.max(0, target + scroller.clientHeight - contentEnd(pane, scroller)));
    scroller.scrollTop = target;
    sentWaits.delete(pane);
    setSentPin(pane, { sessionId: pin.sessionId, known: null, top: scroller.scrollTop, held: true, msgId: found[index] }); // Retain the pinned bubble ID too
    pane.follow = false;
    return true;
  }
  return false;
}

/** Handle scrolling only in panes.ts onScrollFrame. Release beyond 2px displacement, keeping top and spacer. Return true while still held. */
export function scrollSentPin(pane: Pane, top: number): boolean {
  const pin = pane.sentPin;
  if (!pin || pin.known || !pin.held) return false;
  if (Math.abs(top - pin.top) > LEAVE_GAP) { setSentPin(pane, pane.sentRoom > 0 ? { ...pin, held: false } : null); return false; }
  return true;
}

/** Whether held. chat.ts uses this to skip the read path during rendering. */
export function sentPinHeld(pane: Pane): boolean {
  const pin = pane.sentPin;
  return Boolean(pin && !pin.known && pin.held);
}

/** Read current target scroll coordinates by scanning backward near the pane end for the pinned bubble. Return null if absent. Call only during resize observer reads. */
function pinnedTarget(pane: Pane, scroller: HTMLElement, msgId: string): number | null {
  const messages = pane.host?.querySelector<HTMLElement>('[data-role="messages"]');
  if (!messages) return null;
  for (let child = messages.lastElementChild; child; child = child.previousElementSibling) {
    if (child instanceof HTMLElement && child.classList.contains('message') && child.classList.contains('user') && child.dataset.msgId === msgId)
      return Math.max(0, scroller.scrollTop + child.getBoundingClientRect().top - scroller.getBoundingClientRect().top - TOP_MARGIN);
  }
  return null;
}

/**
 * After renders replacing pane elements while held, align spacer, scrollTop and pin top to the pinned bubble's current position.
 * Old pin.top can clip when earlier content shrinks, causing scroll detection to release the hold. Keep pin.top if the bubble is missing.
 */
export function syncHeldSentPin(pane: Pane, scroller: HTMLElement) {
  const pin = pane.sentPin;
  if (!pin || pin.known || !pin.held) return;
  const top = (pin.msgId ? pinnedTarget(pane, scroller, pin.msgId) : null) ?? pin.top;
  writeRoom(pane, Math.max(0, top + scroller.clientHeight - contentEnd(pane, scroller))); // Set spacer before scrollTop
  scroller.scrollTop = top;
  if (pin.top !== top) setSentPin(pane, { ...pin, top });
}

/**
 * If additions below a finished reply (result cards or notices) exceed the spacer, release and follow the bottom for panes previously at the bottom.
 * Keep the question pinned at the top if the reply itself exceeds the viewport. Never call while streaming.
 * Do nothing if no spacer remained or the user scrolled away from the pin.
 */
export function followSentTail(pane: Pane, scroller: HTMLElement): void {
  const pin = pane.sentPin;
  if (!pin || pin.known || !pin.held || pane.sentRoom <= 0) return;
  const top = scroller.scrollTop;
  if (Math.abs(top - pin.top) > LEAVE_GAP || contentEnd(pane, scroller) - top - scroller.clientHeight < LEAVE_GAP) return;
  const replies = pane.host?.querySelectorAll<HTMLElement>('[data-role="messages"] [data-role="reply"]');
  const body = replies?.[replies.length - 1];
  if (body && body.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top > scroller.clientHeight + LEAVE_GAP) return;
  releaseSentPin(pane, true);
  pane.follow = true;
  scroller.scrollTop = scroller.scrollHeight;
  pane.followTop = scroller.scrollTop;
}

export type SentRoomMeasure = { room: number; height: number; before: number; gap: number; top: number; scrollTop: number; release: boolean };

/**
 * Read new heights only for panes with remaining space. Write via applySentRoom after the resize observer finishes reading all panes.
 * Use the current pinned bubble position instead of old absolute scrollTop. Return zero space and a release flag if missing.
 */
export function measureSentRoom(pane: Pane, scroller: HTMLElement, pin = pane.sentPin): SentRoomMeasure | null {
  if (!pin || pin.known) return null;
  const height = scroller.scrollHeight;
  const clientHeight = scroller.clientHeight;
  const scrollTop = scroller.scrollTop; // Read scrollTop during the read phase too
  let top = pin.top;
  if (pin.msgId) {
    const found = pinnedTarget(pane, scroller, pin.msgId);
    if (found === null) return { room: 0, height, before: pane.sentRoom, gap: height - pane.sentRoom - scrollTop - clientHeight, top, scrollTop, release: true };
    top = found;
  }
  const room = Math.max(0, top + clientHeight - contentEnd(pane, scroller));
  return { room, height, before: pane.sentRoom, gap: height - pane.sentRoom + room - scrollTop - clientHeight, top, scrollTop, release: false };
}

/**
 * Write only new spacer and pin state without DOM reads. Update changed pin top. Release and zero the spacer for missing bubbles.
 * At zero remove unheld pin objects entirely and retain held ones.
 * Return scrollTop for callers to apply after all spacer writes, using top while held if it differs from measured scrollTop by at least 1px. Otherwise return null.
 */
export function applySentRoom(pane: Pane, measure: SentRoomMeasure): number | null {
  if (measure.release) { releaseSentPin(pane, true); return null; }
  writeRoom(pane, measure.room);
  let pin = pane.sentPin;
  if (pin && !pin.known && pin.top !== measure.top) { pin = { ...pin, top: measure.top }; setSentPin(pane, pin); }
  if (!pin || pin.known) return null;
  if (measure.room === 0 && !pin.held) setSentPin(pane, null);
  return pin.held && Math.abs(measure.scrollTop - pin.top) >= 1 ? pin.top : null;
}
