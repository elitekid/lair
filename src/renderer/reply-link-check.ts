// Path links are drawn as plain text until the computer holding the files confirms that a click would open something.
// One observer covers every place links appear: replies, split panes, question cards and delegation results.
import { hostFeaturesKnown, hostSupports, onHostFeaturesChange } from './host-features.js';
import { GUEST_FEATURE_REPLY_PATH_CHECK } from '../remote/shared.js';
import { REPLY_PATH_CHECK_MAX, type ReplyPathState } from '../shared/requests/reply-paths.js';
import type { WireText } from '../shared/i18n/wire.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { appendWithReplyPaths, replyPathLink } from './reply-paths.js';

export interface ReplyLink { path: string; sessionId: string; turnId: string; delegationId?: string }

/** Read a.md-path and session and request IDs only from element data. Null where the IDs are absent. */
export function replyLinkOf(link: Element): ReplyLink | null {
  const owner = link.closest<HTMLElement>('[data-reply-turn]');
  const path = (link as HTMLElement).dataset.replyPath;
  const sessionId = owner?.dataset.replySession;
  const turnId = owner?.dataset.replyTurn;
  const delegationId = owner?.dataset.replyDelegation;
  return path && sessionId && turnId ? { path, sessionId, turnId, ...(delegationId ? { delegationId } : {}) } : null;
}

/** A link that opened nothing is asked about again once this old, when it is drawn again: the file may exist by now. */
const RECHECK_MS = 5000;
const CACHE_LIMIT = 4000;
const RETRIES = 3;

const known = new Map<string, { state: ReplyPathState; reason?: WireText; at: number }>();
const waiting = new Map<string, { link: ReplyLink; anchors: Set<HTMLElement>; sent: boolean; failures: number }>();
let scheduled: ReturnType<typeof setTimeout> | undefined;
/** Links drawn while their answer was still fresh, asked about once it is old. A finished reply is often drawn right after the progress note. */
const later = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

const keyOf = (link: ReplyLink): string => JSON.stringify([link.sessionId, link.turnId, link.delegationId ?? '', link.path]);

function paint(anchor: HTMLElement, state: ReplyPathState, reason?: WireText): void {
  const open = state !== false;
  const why = !open && reason ? wireLocal(reason, '') : '';
  if (why) anchor.dataset.pathReason = why;
  else delete anchor.dataset.pathReason;
  anchor.title = why || anchor.dataset.replyPath || '';
  anchor.dataset.pathState = open ? 'ok' : 'none';
  if (state === 'folder') anchor.dataset.pathKind = 'folder';
  else delete anchor.dataset.pathKind;
  if (Array.isArray(state)) anchor.dataset.pathForms = JSON.stringify(state);
  else delete anchor.dataset.pathForms;
  // A link that says why it does not open stays reachable, so the keyboard can ask it too.
  if (open || why) anchor.removeAttribute('tabindex');
  else anchor.tabIndex = -1;
}

/** May a longer reading be a wrong guess? Its short reading then replaces it. A refusal such as a sensitive file proves the longer one is there. */
const unproven = (reason?: WireText): boolean => !reason || reason.key === 'wireExtra.files.replyPathMissing';

/** Why a drawn path does not open, or nothing. */
export const blockedReason = (anchor: Element): string => (anchor as HTMLElement).dataset.pathReason ?? '';

/** Redraw a link as the shorter path that opens and leave the rest of the written text after it. */
function shorten(anchor: HTMLElement): void {
  const short = anchor.dataset.replyShort;
  const written = anchor.textContent ?? '';
  if (!short || !written.startsWith(short)) return;
  delete anchor.dataset.replyShort;
  anchor.dataset.replyPath = short;
  anchor.replaceChildren(...replyPathLink(short, short, true).childNodes);
  const rest = document.createDocumentFragment();
  appendWithReplyPaths(rest, written.slice(short.length));
  anchor.after(rest);
  visit(anchor);
}

/** The written paths a confirmed link opens. Several for a group such as docs/{ko,en}.md, none until confirmed. */
export function openableForms(anchor: Element): string[] {
  const element = anchor as HTMLElement;
  if (element.dataset.pathState !== 'ok') return [];
  return element.dataset.pathForms ? JSON.parse(element.dataset.pathForms) as string[] : [element.dataset.replyPath ?? ''];
}

/** A host from before this check opens links as before, so all of them stay links there. */
const hostCannotCheck = (): boolean => window.lair.remote.mode !== 'local' && hostFeaturesKnown() && !hostSupports(GUEST_FEATURE_REPLY_PATH_CHECK);

function visit(anchor: HTMLElement): void {
  const link = replyLinkOf(anchor);
  if (!link) return;
  const key = keyOf(link);
  const cached = known.get(key);
  const short = anchor.dataset.replyShort;
  const guess = short !== undefined && cached?.state === false && unproven(cached.reason);
  // A redraw splits at once while the answer is fresh. An old one asks about the longer reading again.
  if (guess && Date.now() - cached.at < RECHECK_MS && known.has(keyOf({ ...link, path: short }))) { shorten(anchor); return; }
  if (cached) {
    paint(anchor, cached.state, guess ? undefined : cached.reason);
    if (cached.state !== false) return;
    const wait = cached.at + RECHECK_MS - Date.now();
    if (wait > 0) {
      if (!later.has(anchor)) later.set(anchor, setTimeout(() => { later.delete(anchor); if (anchor.isConnected) visit(anchor); }, wait));
      return;
    }
  } else {
    anchor.tabIndex = -1;
  }
  const entry = waiting.get(key);
  if (entry) entry.anchors.add(anchor);
  else waiting.set(key, { link, anchors: new Set([anchor]), sent: false, failures: 0 });
  schedule();
}

function schedule(delay = 0): void {
  if (scheduled !== undefined) return;
  scheduled = setTimeout(() => { scheduled = undefined; send(); }, delay);
}

function remember(key: string, state: ReplyPathState, reason?: WireText): void {
  known.delete(key);
  known.set(key, { state, reason, at: Date.now() });
  if (known.size > CACHE_LIMIT) known.delete(known.keys().next().value as string);
}

function settle(key: string, state: ReplyPathState, reason?: WireText): void {
  const entry = waiting.get(key);
  waiting.delete(key);
  remember(key, state, reason);
  // A redrawn anchor may now belong to another request.
  for (const anchor of entry?.anchors ?? []) {
    const link = replyLinkOf(anchor);
    if (!link || keyOf(link) !== key) continue;
    if (state === false && anchor.dataset.replyShort && unproven(reason)) shorten(anchor);
    else paint(anchor, state, reason);
  }
}

function send(): void {
  if (window.lair.remote.mode !== 'local' && !hostFeaturesKnown()) return;
  if (hostCannotCheck()) {
    // That host cannot say what opens, so a guessed longer reading falls back to its short one and a lone word stays text.
    for (const [key, entry] of [...waiting]) settle(key, /[\\/.]/.test(entry.link.path) && ![...entry.anchors].some(anchor => anchor.dataset.replyShort));
    return;
  }
  const bySession = new Map<string, string[]>();
  for (const [key, entry] of waiting) {
    if (entry.sent) continue;
    const keys = bySession.get(entry.link.sessionId);
    if (keys) keys.push(key); else bySession.set(entry.link.sessionId, [key]);
  }
  for (const [sessionId, keys] of bySession) {
    for (let at = 0; at < keys.length; at += REPLY_PATH_CHECK_MAX) void ask(sessionId, keys.slice(at, at + REPLY_PATH_CHECK_MAX));
  }
}

async function ask(sessionId: string, keys: string[]): Promise<void> {
  const items = keys.map(key => {
    const entry = waiting.get(key)!;
    entry.sent = true;
    const { turnId, path, delegationId } = entry.link;
    return { turnId, path, ...(delegationId ? { delegationId } : {}) };
  });
  try {
    const { states, reasons } = await window.lair.request({ kind: 'reply-paths-check', sessionId, items });
    keys.forEach((key, index) => settle(key, states[index] ?? false, reasons?.[index] ?? undefined));
  } catch {
    // Busy or reconnecting. The links stay plain text and are asked about again a few times.
    let retry = 0;
    for (const key of keys) {
      const entry = waiting.get(key);
      if (!entry) continue;
      entry.sent = false;
      if (++entry.failures >= RETRIES) waiting.delete(key);
      else retry = Math.max(retry, entry.failures * 2000);
    }
    if (retry) schedule(retry);
  }
}

function scan(root: Element): void {
  if (root.matches('a.md-path')) visit(root as HTMLElement);
  else for (const anchor of root.querySelectorAll<HTMLElement>('a.md-path')) visit(anchor);
}

/** Watch for path links and confirm them. Returns the release. */
export function watchReplyLinks(doc: Document = document): () => void {
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') scan(record.target as Element);
      else for (const added of record.addedNodes) if (added.nodeType === Node.ELEMENT_NODE) scan(added as Element);
    }
  });
  observer.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-reply-turn'] });
  const off = window.lair.remote.mode === 'local' ? undefined : onHostFeaturesChange(() => schedule());
  scan(doc.body);
  return () => {
    observer.disconnect();
    off?.();
    clearTimeout(scheduled);
    scheduled = undefined;
    for (const timer of later.values()) clearTimeout(timer);
    later.clear();
  };
}
