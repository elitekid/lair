// Sent message cancellation UI with an action row button and subsequent notice.
// logic/send-cancel.ts determines eligibility and the backend writes changes. Send requests here and announce lastCanceled from snapshots.
import type { Session } from '../shared/contracts.js';
import type { SendCancelTarget } from '../logic/send-cancel.js';
import { icon } from './icon-render.js';
import { toast } from './modals.js';
import { messageOf, node } from './util.js';
import { t as convoText } from '../shared/i18n/convo.js';

/** Chats with pending requests to prevent repeated clicks. */
const busy = new Set<string>();
/** Last lastCanceled.at seen per chat in this view or ''. On first sight since startup remember without a toast. */
const seen = new Map<string, string>();
/** Evict oldest entries first when over capacity. */
const SEEN_LIMIT = 200;

/** Open file restoration. restore-ui registers on startup because it imports this module and reverse imports would create a cycle. */
let restoreFiles: ((sessionId: string, turnId: string) => void) | null = null;
export function setCancelRestore(open: typeof restoreFiles): void { restoreFiles = open; }

/** Composer registers a callback on startup to reload the chat draft on cancellation notices. */
let cancelDraftSync: ((sessionId: string) => void) | null = null;
export function setCancelDraftSync(fn: typeof cancelDraftSync): void { cancelDraftSync = fn; }

/** Show the action row cancel button only for the eligible last turn body or last additional instruction. */
export function sendCancelButton(session: Session, target: SendCancelTarget): HTMLButtonElement {
  const button = node('button', 'msg-action-btn lair-send-cancel', '');
  button.type = 'button';
  button.dataset.act = 'send-cancel';
  button.insertAdjacentHTML('afterbegin', icon('arrow-bend-up-left', 13, 'lair-send-cancel-icon'));
  button.append(node('span', '', convoText('convo.sendCancel.button')));
  button.title = convoText('convo.sendCancel.hint');
  button.setAttribute('aria-label', button.title);
  const sessionId = session.id;
  button.addEventListener('click', () => {
    if (busy.has(sessionId)) return;
    busy.add(sessionId);
    button.disabled = true;
    // syncCancelNotice announces success once on receiving lastCanceled in the snapshot.
    void window.lair.request({ kind: 'send-cancel', sessionId, turnId: target.turnId, ...(target.steerId ? { steerId: target.steerId } : {}) })
      .catch((reason: unknown) => { toast(convoText('convo.sendCancel.failed', { reason: messageOf(reason) }), 7000); })
      .finally(() => { busy.delete(sessionId); button.disabled = false; });
  });
  return button;
}

function newer(next: string, previous: string): boolean {
  const a = Date.parse(next);
  const b = Date.parse(previous);
  if (Number.isNaN(a) || Number.isNaN(b)) return next > previous;
  return a > b;
}

/** Call when rendering snapshots. Toast once for newer lastCanceled.at. Shared tracking prevents duplicates across two panes showing one chat. */
export function syncCancelNotice(session: Session): void {
  const last = session.lastCanceled;
  const at = last?.at ?? '';
  const known = seen.get(session.id);
  const notify = Boolean(last) && known !== undefined && newer(at, known);
  // Retain remembered timestamps for missing or older values. Move the most recently viewed chat to the end.
  seen.delete(session.id);
  seen.set(session.id, known === undefined || notify ? at : known);
  while (seen.size > SEEN_LIMIT) { const oldest = seen.keys().next().value; if (oldest === undefined) break; seen.delete(oldest); }
  if (!last || !notify) return;
  const sessionId = session.id;
  cancelDraftSync?.(sessionId);
  const steer = Boolean(last.steer);
  let message = convoText(steer ? 'convo.sendCancel.steer' : 'convo.sendCancel.turn');
  if (last.files > 0) message += ` ${convoText('convo.sendCancel.files', { n: last.files })}`;
  if (last.freshThread) message += ` ${convoText('convo.sendCancel.fresh')}`;
  // Use file-only restoration instead of openRewind. Omit the button for canceled instructions because checkpoints lack instruction granularity.
  const withFiles = !steer && last.files > 0 && Boolean(last.checkpoint) && last.checkpoint?.changed !== 'no';
  const turnId = last.id;
  toast(message, withFiles ? 10000 : 5000, undefined,
    withFiles ? { label: convoText('convo.sendCancel.restoreFiles'), run: () => restoreFiles?.(sessionId, turnId) } : undefined);
}
