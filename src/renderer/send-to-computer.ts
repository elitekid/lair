// Send conversation content to another computer. Choose the computer, recipient conversation and content in one dialog.
// wireSendToComputer supplies listing and sending. wireDesktopSendToComputer connects desktop IPC (lair:computer-sessions and lair:computer-send). Disable both menu and entry point on web and phone without these routes.
// Keep sendToComputerAvailable synchronous and lightweight by checking only connection state and cached computers without IPC or disk access.
import type { RemoteHostEntry } from '../remote/shared.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/sidebar.js';
import type { Turn } from '../shared/contracts.js';
import { keepFocus, pickListRow, pickModal, pickRadioRow, pickSection } from './computer-pick.js';
import { isTopModal, onModalDismiss, openModal, toast } from './modals.js';
import { messageOf, node } from './util.js';

/** Recipient conversation row with optional detail such as date or folder. */
export interface SendSessionRow { id: string; title: string; detail?: string }

/** Two externally supplied routes via wireDesktopSendToComputer on desktop. */
export interface SendToComputerWire {
  /** Registered computers with current true for this window's computer. Keep synchronous and lightweight for menu providers. */
  computers(): ReadonlyArray<RemoteHostEntry & { current?: boolean }>;
  /** Conversations on the chosen computer. An empty query returns the full recent list. */
  listSessions(computer: RemoteHostEntry, query: string): Promise<SendSessionRow[]>;
  /**
   * Show the new conversation row first only when the recipient supports sending to new conversations. Default to disabled until known.
   */
  newConversation?: boolean;
  /**
   * Send using the host's hostId for computerId. A null sessionId targets a new conversation.
   * Failures may throw errors with a code property (see SEND_ERROR_CODES).
   */
  send(request: { computerId: string; sessionId: string | null; text: string }): Promise<void>;
}

type Content = 'last' | 'all' | 'summary';

/** Delay in milliseconds before reloading after search input. */
const SEARCH_DEBOUNCE = 250;
/** Maximum turns fetched at once for a whole conversation. Send only the latest turns up to this limit. */
const ALL_TURNS_MAX = 200;
/** Turn count steps when searching for the last reply. Stop on a completed reply or report none at the whole-conversation limit. */
const LAST_TURN_STEPS = [1, 20, ALL_TURNS_MAX];

/** Message keys for send failures. Branch only on code values. */
const SEND_ERROR_KEYS = {
  'computer-not-found': 'sidebar.sendToComputer.error.computer-not-found',
  'computer-disconnected': 'sidebar.sendToComputer.error.computer-disconnected',
  'computer-version-mismatch': 'sidebar.sendToComputer.error.computer-version-mismatch',
  'remote-denied': 'sidebar.sendToComputer.error.remote-denied',
  unconfirmed: 'sidebar.sendToComputer.error.unconfirmed',
} as const;
type SendErrorCode = keyof typeof SEND_ERROR_KEYS;

function sendErrorCode(reason: unknown): SendErrorCode | null {
  const code = typeof reason === 'object' && reason !== null ? (reason as { code?: unknown }).code : undefined;
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(SEND_ERROR_KEYS, code) ? code as SendErrorCode : null;
}

let wire: SendToComputerWire | null = null;
/** Close the open dialog, including on disconnect. */
let closeOpen: (() => void) | null = null;
/** Refresh the open dialog's send button when a send completed outside it releases the lock. */
let repaintOpen: (() => void) | null = null;
/** Pending targets keyed by source conversation, computer and recipient conversation. Prevent duplicates even across dialog reopenings. */
const sendingTargets = new Set<string>();
/** Unconfirmed targets. Never retry automatically and keep sending to the same target locked even after reopening. */
const unconfirmedTargets = new Set<string>();

/** Connect external routes. The returned function disconnects them and closes the open dialog. */
export function wireSendToComputer(next: SendToComputerWire): () => void {
  wire = next;
  return () => {
    if (wire !== next) return;
    wire = null;
    closeOpen?.();
  };
}

/** Eligible recipients exclude the window's current computer. Remote windows include local, while local windows exclude themselves. */
function receivable(): RemoteHostEntry[] {
  return wire ? wire.computers().filter(host => !host.current) : [];
}

/** Show the menu item only with connected routes and at least one eligible recipient computer. */
export function sendToComputerAvailable(): boolean {
  return wire !== null && wire.computers().some(host => !host.current);
}

const lair = () => window.lair as unknown as { request: (request: object) => Promise<unknown> };

/** Last completed request with a reply. */
function lastReplied(turns: Turn[]): Turn | undefined {
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index].status === 'completed' && turns[index].reply?.trim()) return turns[index];
  }
  return undefined;
}

/** Build outgoing text using the UI's sessionState for conversation text and existing reply-summary-run for summaries. */
async function contentText(sessionId: string, content: Content): Promise<string> {
  if (content === 'all') {
    // Fetch one extra to detect overflow. Keep only the most recent entries up to the limit.
    const state = await window.lair.sessionState(sessionId, ALL_TURNS_MAX + 1);
    const read = state.session?.id === sessionId ? state.session.turns : [];
    const cut = read.length > ALL_TURNS_MAX;
    const turns = cut ? read.slice(read.length - ALL_TURNS_MAX) : read;
    const parts = turns.filter(turn => turn.status === 'completed' && turn.reply?.trim()).map(turn =>
      `${t('sidebar.sendToComputer.label.request')}\n${asyncReplyDisplay(turn.prompt).trim()}\n\n${t('sidebar.sendToComputer.label.reply')}\n${turn.reply!.trim()}`);
    if (!parts.length) throw new Error(t('sidebar.sendToComputer.noReply'));
    const joined = parts.join('\n\n---\n\n');
    return cut ? `${t('sidebar.sendToComputer.truncated', { kept: String(ALL_TURNS_MAX) })}\n\n${joined}` : joined;
  }
  let last: Turn | undefined;
  for (const limit of LAST_TURN_STEPS) {
    const state = await window.lair.sessionState(sessionId, limit);
    last = lastReplied(state.session?.id === sessionId ? state.session.turns : []);
    if (last) break;
  }
  if (!last) throw new Error(t('sidebar.sendToComputer.noReply'));
  if (content === 'last') return last.reply!.trim();
  const result = await lair().request({ kind: 'reply-summary-run', sessionId, turnId: last.id, scope: 'reply' }) as { item?: { text?: string } };
  const text = result.item?.text?.trim();
  if (!text) throw new Error(t('sidebar.sendToComputer.noReply'));
  return text;
}

/** Open only with external routes and eligible computers. */
export function openSendToComputer(sessionId: string): void {
  if (!wire || !sendToComputerAvailable()) return;
  const active: SendToComputerWire = wire;
  closeOpen?.();

  let computer: RemoteHostEntry = receivable()[0];
  let picked: string | null = null;
  let rows: SendSessionRow[] = [];
  let listState: 'loading' | 'ready' | 'failed' = 'loading';
  let listError = '';
  let content: Content = 'last';
  let busy = false;
  let closed = false;
  let listSeq = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  const { overlay, modal, title, body, buttons } = pickModal('sendToComputer', 'stc-modal', 'stc-body', t('sidebar.sendToComputer.title'));

  // Computer
  const pills = node('div', 'stc-computers');
  pills.setAttribute('aria-label', t('sidebar.sendToComputer.computer'));
  // Recipient conversation
  const search = node('input', 'stc-search');
  search.type = 'search'; search.placeholder = t('sidebar.sendToComputer.search'); search.setAttribute('aria-label', t('sidebar.sendToComputer.search'));
  const list = node('div', 'stc-list');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', t('sidebar.sendToComputer.session'));
  // Content to send
  const radios = node('div', 'stc-contents');
  radios.setAttribute('role', 'radiogroup'); radios.setAttribute('aria-label', t('sidebar.sendToComputer.content'));
  const errorLine = node('p', 'lair-inline-error');
  errorLine.setAttribute('role', 'alert'); errorLine.hidden = true;

  const cancel = node('button', 'btn btn-ghost', commonText('common.cancel'));
  cancel.type = 'button';
  const send = node('button', 'btn btn-primary', t('sidebar.sendToComputer.send'));
  send.type = 'button';

  body.append(
    pickSection(t('sidebar.sendToComputer.computer'), pills),
    pickSection(t('sidebar.sendToComputer.session'), search, list),
    pickSection(t('sidebar.sendToComputer.content'), radios),
    errorLine,
  );
  buttons.append(cancel, send);
  modal.append(title, body, buttons);
  document.body.append(overlay);

  const showError = (text: string) => { errorLine.textContent = text; errorLine.hidden = !text; };
  const targetKey = () => `${sessionId}\n${computer.hostId}\n${picked ?? ''}`;
  const locked = (key: string) => sendingTargets.has(key) || unconfirmedTargets.has(key);
  const paintSend = () => {
    // Disable sending without a selected recipient (null with no new conversation row) or for pending or unconfirmed targets.
    const noTarget = picked === null && !active.newConversation;
    send.disabled = busy || listState === 'loading' || noTarget || locked(targetKey());
    send.textContent = busy ? t('sidebar.sendToComputer.sending') : t('sidebar.sendToComputer.send');
  };
  const paintPills = () => keepFocus(pills, () => {
    const hosts = receivable();
    // Show plain text for a sole eligible computer and radio options for multiple computers.
    if (hosts.length <= 1) {
      pills.removeAttribute('role');
      pills.replaceChildren(node('span', 'stc-computer-name', (hosts[0] ?? computer).hostName));
      return;
    }
    pills.setAttribute('role', 'radiogroup');
    pills.replaceChildren(...hosts.map(host => pickRadioRow({
      group: 'stc-computer', key: host.hostId, label: host.hostName, selected: host.hostId === computer.hostId, disabled: busy,
      onPick: () => {
        if (host.hostId === computer.hostId) return;
        // Invalidate queued searches and in-flight results alike.
        clearTimeout(searchTimer); listSeq++;
        computer = host; picked = null; search.value = '';
        paintPills(); void loadList();
      },
    })));
  });
  const paintList = () => keepFocus(list, () => {
    const row = (id: string | null, label: string, detail?: string) => pickListRow({
      key: id === null ? 'new' : `s:${id}`, label, detail, selected: picked === id, disabled: busy,
      onPick: () => { picked = id; paintList(); paintSend(); },
    });
    const items: HTMLElement[] = active.newConversation ? [row(null, t('sidebar.sendToComputer.newChat'))] : [];
    if (listState === 'loading') items.push(node('div', 'stc-note', t('sidebar.sendToComputer.loading')));
    else if (listState === 'failed') {
      const retry = node('button', 'btn btn-ghost', t('sidebar.sendToComputer.retry'));
      retry.type = 'button'; retry.dataset.key = 'retry';
      retry.addEventListener('click', () => { void loadList(); });
      items.push(node('div', 'stc-note', t('sidebar.sendToComputer.listFailed', { reason: listError })), retry);
    } else if (!rows.length) items.push(node('div', 'stc-note', t('sidebar.sendToComputer.empty')));
    else for (const entry of rows) items.push(row(entry.id, entry.title, entry.detail));
    list.replaceChildren(...items);
  });
  const paintRadios = () => keepFocus(radios, () => {
    const option = (value: Content, label: string, hint?: string) => pickRadioRow({
      group: 'stc-content', key: value, label, hint, selected: content === value, disabled: busy,
      onPick: () => { content = value; showError(''); paintRadios(); },
    });
    radios.replaceChildren(
      option('last', t('sidebar.sendToComputer.content.last')),
      option('all', t('sidebar.sendToComputer.content.all'), t('sidebar.sendToComputer.content.allHint', { kept: String(ALL_TURNS_MAX) })),
      option('summary', t('sidebar.sendToComputer.content.summary'), t('sidebar.sendToComputer.content.summaryHint')),
    );
  });

  async function loadList(): Promise<void> {
    const seq = ++listSeq;
    listState = 'loading'; paintList(); paintSend();
    try {
      const found = await active.listSessions(computer, search.value.trim());
      if (closed || seq !== listSeq) return;
      rows = found; listState = 'ready';
      // Fall back to a new conversation if the updated list no longer contains the selection.
      if (picked !== null && !rows.some(entry => entry.id === picked)) picked = null;
    } catch (reason) {
      if (closed || seq !== listSeq) return;
      const code = sendErrorCode(reason);
      rows = []; listState = 'failed'; listError = code ? t(SEND_ERROR_KEYS[code]) : messageOf(reason);
    }
    paintList(); paintSend();
  }

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(searchTimer);
    document.removeEventListener('keydown', onKey, true);
    if (closeOpen === close) { closeOpen = null; repaintOpen = null; }
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && isTopModal(overlay)) { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && isTopModal(overlay)) {
      const target = event.target;
      if (target instanceof HTMLInputElement && target.type === 'radio' && overlay.contains(target) && !send.disabled) {
        event.preventDefault(); event.stopPropagation(); void submit();
      }
    }
  };

  const submit = async () => {
    const sentKey = targetKey();
    if (busy || listState === 'loading' || locked(sentKey)) return;
    busy = true; showError(''); paintPills(); paintList(); paintRadios(); paintSend();
    const target = computer; const sessionTarget = picked;
    let started = false;
    try {
      const text = await contentText(sessionId, content);
      // Skip sending if the dialog closed or another dialog started sending to the same target during content preparation.
      if (closed || locked(sentKey)) { if (!closed) { busy = false; paintPills(); paintList(); paintRadios(); paintSend(); } return; }
      sendingTargets.add(sentKey); started = true;
      await active.send({ computerId: target.hostId, sessionId: sessionTarget, text });
      close();
      toast(t('sidebar.sendToComputer.sent', { computer: target.hostName }), 3000);
    } catch (reason) {
      const code = sendErrorCode(reason);
      // Never retry unconfirmed sends automatically. Lock further sends to the same target.
      if (code === 'unconfirmed') unconfirmedTargets.add(sentKey);
      const message = code ? t(SEND_ERROR_KEYS[code]) : t('sidebar.sendToComputer.failed', { reason: messageOf(reason) });
      // Report the result even if the dialog closed after sending began.
      if (closed) { if (started) toast(message, 5000); return; }
      busy = false;
      showError(message);
      paintPills(); paintList(); paintRadios(); paintSend();
    } finally {
      if (started) { sendingTargets.delete(sentKey); repaintOpen?.(); }
    }
  };

  search.addEventListener('input', () => {
    // Immediately invalidate previous results on new input and clear selection to prevent stale rendering.
    clearTimeout(searchTimer);
    listSeq++;
    picked = null; listState = 'loading';
    paintList(); paintSend();
    searchTimer = setTimeout(() => { void loadList(); }, SEARCH_DEBOUNCE);
  });
  cancel.addEventListener('click', close);
  send.addEventListener('click', () => { void submit(); });
  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) close(); downOnOverlay = false; });
  document.addEventListener('keydown', onKey, true);
  closeOpen = close;
  repaintOpen = paintSend;

  paintPills(); paintList(); paintRadios(); paintSend();
  const release = openModal(overlay, modal, search);
  onModalDismiss(overlay, close);
  void loadList();
}

/** Convert IPC replies ({ok:false, code}) to coded errors. The UI chooses messages by code alone. */
function unwrap<T>(reply: { ok: true; value: T } | { ok: false; code?: string; message: string }): T {
  if (reply.ok) return reply.value;
  throw Object.assign(new Error(reply.message), reply.code ? { code: reply.code } : {});
}

/**
 * Connect desktop routes. Web and phone lack routes and disable the menu. Include local in the list and mark this window's computer current to exclude it from recipients.
 * Local windows exclude local. Remote windows exclude their remote computer and retain local.
 * Cache the list for synchronous menu reads and refresh only on change signals. The returned function unsubscribes and disconnects.
 */
export function wireDesktopSendToComputer(): (() => void) | null {
  const bridge = window.lair;
  const { computers, computerSessions, computerSend, onComputersChanged } = bridge;
  if (!computers || !computerSessions || !computerSend) return null;
  const currentId = bridge.remote.hostId ?? 'local';
  let hosts: Array<RemoteHostEntry & { current?: boolean }> = [];
  let seq = 0;
  const load = (): void => {
    const id = ++seq;
    void computers().then(list => {
      if (id !== seq) return;
      hosts = list.map(item => ({ hostId: item.targetId, hostName: item.name, shortId: '', address: item.detail,
        registeredAt: '', deviceName: '', ...(item.targetId === currentId ? { current: true } : {}) }));
    }, () => { /* Keep the previous list on read failure. */ });
  };
  load();
  const stopChanged = onComputersChanged?.(load);
  const release = wireSendToComputer({
    computers: () => hosts,
    listSessions: async (computer, query) => unwrap(await computerSessions(computer.hostId, query)),
    send: async ({ computerId, sessionId, text }) => {
      // Omit newConversation to disable sending without a selected recipient conversation.
      if (sessionId === null) throw Object.assign(new Error('invalid'), { code: 'invalid' });
      unwrap(await computerSend(computerId, sessionId, text));
    },
  });
  return () => { seq++; stopChanged?.(); release(); };
}
