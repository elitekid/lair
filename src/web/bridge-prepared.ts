/** Recover and clear host-retained sends via list-prepared-all. Never use alert or send automatically. Discard or clear only on click. */
import type { PreparedChangeResult, RequestReceiptView } from '../shared/contracts';
import { uiLocale } from '../shared/i18n/core';
import { t } from '../shared/i18n/web';
import { confirmDialog, toast } from '../renderer/modals';

export type PreparedKind = 'sent' | 'waiting' | 'unclear';

/** Classify by receiptView, which reconciles the ledger with conversation history. Never group or deduplicate by matching text. */
export function preparedKind(item: RequestReceiptView): PreparedKind {
  switch (item.state) {
    case 'prepared': return 'waiting';
    case 'accepted': case 'queued': case 'dispatching': case 'running': case 'completed': case 'held': case 'persist-pending': return 'sent';
    default: return 'unclear';
  }
}

/** The bridge wires the dialog's two host actions and handles routing. */
export interface PreparedActions {
  change(kind: 'discard-prepared' | 'dismiss-prepared', sessionId: string, requestIds: string[]): Promise<PreparedChangeResult>;
  /** Refetch into showPreparedRecovery. If a fetch is running, fetch once more after it finishes. */
  refresh(): Promise<void>;
}
let actions: PreparedActions | null = null;
export function setPreparedActions(next: PreparedActions): void { actions = next; }

const DISMISSED_KEY = 'lair.web.preparedDismissed';
const DISMISSED_MAX = 200;
/** Preview length per row. Let users expand longer text in full. */
const PREVIEW_MAX = 120;
// Track IDs deferred on this page. Persist only IDs to prevent the same prompts after reload.
const dismissed = new Set<string>();
try {
  const stored = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]') as unknown;
  if (Array.isArray(stored)) for (const id of stored) if (typeof id === 'string') dismissed.add(id);
} catch { /* Keep page-local state if storage is unreadable. */ }

function rememberDismissed(ids: string[]): void {
  for (const id of ids) dismissed.add(id);
  try { localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissed].slice(-DISMISSED_MAX))); } catch { /* Ignore write failures. */ }
}

function formatPreparedTime(iso: string | undefined): string {
  if (!iso) return '';
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? '' : time.toLocaleString(uiLocale());
}

// Track IDs already shown automatically on this page to avoid repeating the dialog after recovery refreshes.
const shown = new Set<string>();
let latest: { items: RequestReceiptView[]; titles: Map<string, string>; onOpen: (item: RequestReceiptView) => void } | null = null;
/** Visible IDs in the open dialog. Automatic prompts show new items only, manual opens use null for all, and undefined means closed. */
let openScope: Set<string> | null | undefined;
/** Prevent repeated clicks while discarding or clearing. */
let busy = false;
// The web header is the sole listener. Replace it on remount to release the old workspace.
let countListener: ((info: PreparedCount) => void) | undefined;

export interface PreparedCount {
  /** Total items including sent requests. Hide the button at zero. */
  total: number;
  /** Unresolved requests (waiting or unconfirmed), excluding those recorded as sent. */
  unresolved: number;
}

function currentCount(): PreparedCount {
  const items = latest?.items ?? [];
  return { total: items.length, unresolved: items.filter(item => preparedKind(item) !== 'sent').length };
}

/** Notify the web header button immediately with current counts and again whenever they change. */
export function onPreparedCount(listener: (info: PreparedCount) => void): void {
  countListener = listener;
  listener(currentCount());
}

/** Open the full list regardless of dismissals and refresh once on open. */
export function openPreparedList(): void {
  if (latest?.items.length) renderPrepared(latest.items, null);
  void actions?.refresh().catch(() => undefined);
}

/** Apply fetched results. Clear cache, counts and dialog when empty. Otherwise redraw any open dialog in place. */
export function showPreparedRecovery(items: RequestReceiptView[], titles: Map<string, string>, onOpen: (item: RequestReceiptView) => void): void {
  latest = items.length ? { items, titles, onOpen } : null;
  const count = currentCount();
  countListener?.(count);
  if (!items.length) { closePrepared(); return; }
  if (openScope !== undefined) {
    // Preserve the open dialog's scope and close it if all visible items disappeared.
    const visible = openScope ? items.filter(item => openScope!.has(item.requestId)) : items;
    if (visible.length) renderPrepared(visible, openScope);
    else closePrepared();
    return;
  }
  // Filter dismissed and previously shown IDs only for automatic prompts.
  const fresh = items.filter(item => !dismissed.has(item.requestId) && !shown.has(item.requestId));
  if (!fresh.length) return;
  for (const item of fresh) shown.add(item.requestId);
  renderPrepared(fresh, new Set(fresh.map(item => item.requestId)));
}

function closePrepared(): void {
  announceRerender();
  document.getElementById('lair-web-prepared-overlay')?.remove();
  openScope = undefined;
}

/** Notify before redraw or close so the shared menu handler in panels.ts can close menus opened from this list. */
function announceRerender(): void {
  document.dispatchEvent(new CustomEvent('lair-prepared-rerender'));
}

/** Action names the context menu registered in panels.ts sends to a row. */
type RowAction = 'open' | 'copy' | 'discard' | 'dismiss';

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(t('web.prepared.copied'), 2500);
  } catch { toast(t('web.prepared.copyFailed'), 4000); }
}

/** Group discards (waiting) and removals (other states) by conversation, send to the host, refresh and report a one-line result. */
async function applyChange(rows: RequestReceiptView[], forced?: 'discard-prepared' | 'dismiss-prepared'): Promise<void> {
  if (busy || !actions || !rows.length) return;
  busy = true;
  setBusy(true);
  const counts = { discarded: 0, dismissed: 0, sent: 0, other: 0, failed: 0 };
  try {
    for (const kind of ['discard-prepared', 'dismiss-prepared'] as const) {
      const targets = rows.filter(row => (forced ?? (preparedKind(row) === 'waiting' ? 'discard-prepared' : 'dismiss-prepared')) === kind);
      const bySession = new Map<string, string[]>();
      for (const row of targets) {
        const ids = bySession.get(row.sessionId);
        if (ids) ids.push(row.requestId); else bySession.set(row.sessionId, [row.requestId]);
      }
      // Batch at most 100 IDs per request to match host validation in src/backend/inputs/app-request.ts.
      const batches = [...bySession].flatMap(([sessionId, ids]) => Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => [sessionId, ids.slice(index * 100, index * 100 + 100)] as const));
      for (const [sessionId, requestIds] of batches) {
        try {
          const result = await actions.change(kind, sessionId, requestIds);
          for (const item of result.results) {
            if (item.done) { if (kind === 'discard-prepared') counts.discarded += 1; else counts.dismissed += 1; }
            // If another device sent it in the meantime, the response reflects its state after acceptance.
            else if (item.state !== 'prepared' && item.state !== 'absent' && item.state !== 'content-mismatch') counts.sent += 1;
            else counts.other += 1;
          }
        } catch { counts.failed += requestIds.length; }
      }
    }
  } finally {
    busy = false;
    setBusy(false);
  }
  await actions.refresh().catch(() => undefined);
  const lines: string[] = [];
  if (counts.discarded) lines.push(t('web.prepared.result.discarded', { count: counts.discarded }));
  if (counts.dismissed) lines.push(t('web.prepared.result.dismissed', { count: counts.dismissed }));
  if (counts.sent) lines.push(t('web.prepared.result.alreadySent', { count: counts.sent }));
  if (counts.other) lines.push(t('web.prepared.result.notDone', { count: counts.other }));
  if (counts.failed) lines.push(t('web.prepared.result.failed'));
  if (lines.length) toast(lines.join(' '), counts.sent || counts.other || counts.failed ? 7000 : 3500);
}

function setBusy(on: boolean): void {
  document.getElementById('lair-web-prepared-overlay')?.querySelectorAll<HTMLButtonElement>('button[data-prepared-act]')
    .forEach(button => { button.disabled = on; });
}

function renderPrepared(fresh: RequestReceiptView[], scope: Set<string> | null): void {
  if (!fresh.length || !latest) return;
  const { titles, onOpen } = latest;
  announceRerender();
  const existing = document.getElementById('lair-web-prepared-overlay');
  if (existing) existing.remove();
  openScope = scope;

  const close = (): void => { closePrepared(); };
  const overlay = document.createElement('div');
  overlay.id = 'lair-web-prepared-overlay';
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal lair-web-prepared';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', t('web.prepared.aria'));

  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = t('web.prepared.title', { count: fresh.length });

  const intro = document.createElement('p');
  intro.className = 'sp-desc lair-web-prepared-intro';
  intro.textContent = t('web.prepared.intro');

  const body = document.createElement('div');
  body.className = 'modal-body lair-web-prepared-list';
  for (const item of fresh) {
    const kind = preparedKind(item);
    // Rows contain buttons, so avoid a button wrapper. Open the conversation on click, Enter or Space.
    const row = document.createElement('div');
    row.className = `lair-web-prepared-row lair-web-prepared-${kind}`;
    row.tabIndex = 0;
    row.setAttribute('role', 'group');
    // The shared context menu in panels.ts reads only this in-memory value without contacting the host.
    row.dataset.requestId = item.requestId;
    row.dataset.kind = kind;
    row.dataset.hasText = item.state === 'prepared' && item.text ? '1' : '';

    const head = document.createElement('span');
    head.className = 'lair-web-prepared-head';
    const name = document.createElement('span');
    name.className = 'lair-web-prepared-session';
    name.textContent = titles.get(item.sessionId)?.trim() || t('web.prepared.untitled');
    const when = document.createElement('span');
    when.className = 'lair-web-prepared-time';
    when.textContent = formatPreparedTime(item.preparedAt);
    head.append(name, when);

    const state = document.createElement('span');
    state.className = 'lair-web-prepared-state';
    state.textContent = t(`web.prepared.state.${kind}`);

    const fullText = item.state === 'prepared' ? (item.text ?? '').trim() : '';
    const attachments = item.attachmentIds?.length ? t('web.prepared.attachments', { count: item.attachmentIds.length }) : '';
    const cut = fullText.length > PREVIEW_MAX;
    const preview = `${(cut ? `${fullText.slice(0, PREVIEW_MAX).replace(/[\uD800-\uDBFF]$/, '')}…` : fullText) || t('web.prepared.attachmentsOnly')}${attachments}`;
    const text = document.createElement('span');
    text.className = 'lair-web-prepared-text';
    text.textContent = item.state === 'prepared' ? preview : t('web.prepared.noText');

    const hint = document.createElement('span');
    hint.className = 'lair-web-prepared-hint';
    hint.textContent = t(`web.prepared.hint.${kind}`);

    const buttons = document.createElement('div');
    buttons.className = 'lair-web-prepared-actions';
    const makeButton = (label: string, act: string, run: () => void, danger = false): HTMLButtonElement => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `btn btn-ghost lair-web-prepared-act${danger ? ' is-danger' : ''}`;
      button.dataset.preparedAct = act;
      button.textContent = label;
      button.addEventListener('click', event => { event.stopPropagation(); run(); });
      return button;
    };
    let expanded = false;
    if (cut) {
      const toggle = makeButton(t('web.prepared.expand'), 'expand', () => {
        expanded = !expanded;
        text.textContent = expanded ? `${fullText}${attachments}` : preview;
        toggle.textContent = expanded ? t('web.prepared.collapse') : t('web.prepared.expand');
        row.classList.toggle('is-expanded', expanded);
      });
      buttons.append(toggle);
    }
    if (fullText) buttons.append(makeButton(t('web.prepared.copy'), 'copy', () => { void copyText(fullText); }));
    buttons.append(kind === 'waiting'
      ? makeButton(t('web.prepared.discard'), 'discard', () => { void applyChange([item], 'discard-prepared'); }, true)
      : makeButton(t('web.prepared.dismiss'), 'dismiss', () => { void applyChange([item], 'dismiss-prepared'); }));

    row.append(head, state, text, hint, buttons);
    // Opening a conversation from a row must allow another prompt on reload after draft restoration. Leave it undismissed.
    const openItem = (): void => { close(); onOpen(item); };
    row.addEventListener('click', event => {
      if ((event.target as Element).closest('.lair-web-prepared-actions')) return;
      openItem();
    });
    row.addEventListener('keydown', event => {
      if (event.target !== row || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      openItem();
    });
    row.addEventListener('lair-prepared-row', event => {
      const action = (event as CustomEvent<{ action?: RowAction }>).detail?.action;
      if (action === 'open') openItem();
      else if (action === 'copy' && fullText) void copyText(fullText);
      else if (action === 'discard' && kind === 'waiting') void applyChange([item], 'discard-prepared');
      else if (action === 'dismiss' && kind !== 'waiting') void applyChange([item], 'dismiss-prepared');
    });
    body.append(row);
  }

  const buttons = document.createElement('div');
  buttons.className = 'modal-buttons';
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'btn btn-ghost';
  clear.dataset.preparedAct = 'clear';
  clear.textContent = t('web.prepared.clearAll');
  // Confirm once for visible items only. Discard unsent requests and remove the rest from the list.
  clear.addEventListener('click', () => {
    if (busy) return;
    const discardCount = fresh.filter(item => preparedKind(item) === 'waiting').length;
    const dismissCount = fresh.length - discardCount;
    const bodyText = discardCount && dismissCount ? t('web.prepared.clear.both', { discard: discardCount, dismiss: dismissCount })
      : discardCount ? t('web.prepared.clear.discardOnly', { discard: discardCount }) : t('web.prepared.clear.dismissOnly', { dismiss: dismissCount });
    void confirmDialog({ title: t('web.prepared.clear.title'), body: bodyText, confirmLabel: t('web.prepared.clear.confirm'), danger: discardCount > 0, defaultCancel: true })
      .then(ok => { if (ok) return applyChange(fresh); return undefined; });
  });
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'btn btn-ghost modal-cancel';
  dismiss.textContent = t('web.prepared.later');
  const later = (): void => { rememberDismissed(fresh.map(item => item.requestId)); close(); };
  dismiss.addEventListener('click', later);
  buttons.append(clear, dismiss);

  modal.append(title, intro, body, buttons);
  overlay.append(modal);
  overlay.addEventListener('click', event => { if (event.target === overlay) later(); });
  document.body.append(overlay);
  dismiss.focus();
}
