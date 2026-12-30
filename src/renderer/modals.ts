// Reuse production Lair markup for toasts, prompts, confirmations and folder sheets
// for these dialogs. Insert user values only via textContent, never HTML strings.
import { icon } from './icon-render.js';
import { setInert } from './inert.js';
import { t } from '../shared/i18n/common.js';
import { node } from './util.js';

/** Potential topmost modal overlays shared with palette.ts and dictation-anywhere.ts. */
export const MODALS = '.rename-modal-overlay, .modal-overlay, .folder-picker-overlay';

let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** Last toast element to enforce one visible toast across documents. */
let lastToast: HTMLElement | null = null;
/**
 * Gate toast actions including navigation and undo. When settings are open, check permission to leave first.
 * Apply the guard here because body-mounted toasts sit outside the settings background lock.
 */
let actionGate: (run: () => void) => void = run => run();
export function setActionGate(gate: (run: () => void) => void): void { actionGate = gate; }
/**
 * Single-line toast. With onClick, dismiss before invoking the click action, as for in-window review notifications.
 * With action, append a button and dismiss before running its callback, matching Toast action and onAction.
 * With link, append a real clickable link opening a new tab with noopener noreferrer. Accept only HTTP and HTTPS.
 */
export function toast(message: string, duration = 4000, onClick?: () => void, action?: { label: string; run: () => void }, link?: string, doc: Document = document) {
  // One toast element per document. In detached windows attach to that document's body and use its cloned stylesheet.
  let element = doc.getElementById('toast');
  if (!element) {
    element = doc.createElement('div');
    element.className = 'toast';
    element.id = 'toast';
    element.setAttribute('role', 'status');
    doc.body.append(element);
  }
  // Hide any remaining toast from the previous document so only one appears.
  if (lastToast && lastToast !== element) lastToast.classList.remove('show');
  lastToast = element;
  const target = element;
  const clickable = Boolean(onClick) && !action;
  target.textContent = message;
  target.classList.toggle('toast-clickable', clickable);
  target.classList.toggle('toast-has-action', Boolean(action));
  target.title = clickable ? t('common.toast.clickToMove') : '';
  target.onclick = clickable ? () => { target.classList.remove('show'); actionGate(onClick!); } : null;
  if (action) {
    const button = doc.createElement('button');
    button.className = 'toast-action';
    button.textContent = action.label;
    button.type = 'button';
    button.addEventListener('click', event => {
      event.stopPropagation();
      clearTimeout(toastTimer);
      target.classList.remove('show');
      actionGate(action.run);
    });
    target.append(button);
  }
  const safeLink = link && /^https?:\/\//i.test(link) ? link : '';
  target.classList.toggle('toast-has-link', Boolean(safeLink));
  if (safeLink) {
    const anchor = doc.createElement('a');
    anchor.className = 'toast-link';
    anchor.textContent = safeLink;
    anchor.href = safeLink;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.addEventListener('click', event => {
      event.stopPropagation();
      target.classList.remove('show');
      // Desktop windows deny all new windows. Use the external opener and notify again on failure. Preserve normal links on web.
      if (window.lair.appInfo.version === 'web') return;
      event.preventDefault();
      void window.lair.terminal.openLink(safeLink).catch((reason: unknown) => toast(t('common.toast.openLinkFailed', { reason: reason instanceof Error ? reason.message : String(reason) }), 10000, undefined, undefined, safeLink, doc));
    });
    target.append(anchor);
  }
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element?.classList.remove('show'), duration);
}

/** Cancel an open modal. When replacing one of the same kind, restore background access and focus and resolve the previous caller with cancellation. */
const dismissers = new WeakMap<Element, () => void>();
/** Register the cancellation callback for dismissModal. */
export function onModalDismiss(overlay: HTMLElement, close: () => void): void { dismissers.set(overlay, close); }
export function dismissModal(selector: string, doc: Document = document): void { dismiss(selector, doc); }
function dismiss(selector: string, doc: Document = document): void {
  const old = doc.querySelector(selector);
  if (!old) return;
  const close = dismissers.get(old);
  if (close) close(); else old.remove();
}

/** Tab stops inside the modal excluding hidden elements and descendants of inert ancestors. */
function focusables(root: HTMLElement) {
  const found = root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], summary, [contenteditable="true"], [tabindex]:not([tabindex="-1"])');
  const shown = Array.from(found).filter(item => !item.closest('[hidden], .hidden, [inert]') && item.getClientRects().length > 0);
  // Count only the selected radio per name or the first if none selected, matching browser Tab behavior. Check properties across documents instead of instanceof.
  const radio = (item: HTMLElement): item is HTMLInputElement => item.tagName === 'INPUT' && (item as HTMLInputElement).type === 'radio' && Boolean((item as HTMLInputElement).name);
  const targets = new Map<Element, Map<string, HTMLInputElement>>();
  for (const item of shown) {
    if (!radio(item)) continue;
    const group = targets.get(item.form ?? root) ?? new Map<string, HTMLInputElement>();
    targets.set(item.form ?? root, group);
    const held = group.get(item.name);
    if (!held || (item.checked && !held.checked)) group.set(item.name, item);
  }
  return shown.filter(item => !radio(item) || targets.get(item.form ?? root)?.get(item.name) === item);
}

/**
 * Settings supplies a focus return rule. If a remote error overlay appeared or disappeared and blocked the previous element, return to the current active region.
 * Without a rule return to the previously focused element.
 */
let focusReturn: (previous: HTMLElement | null) => HTMLElement | null = previous => previous;
export function setModalFocusReturn(resolve: (previous: HTMLElement | null) => HTMLElement | null): void { focusReturn = resolve; }

/**
 * Stack open modals bottom to top. Allow interaction only with the top one. Block other top-level elements including content, overlays, toasts and lower modals.
 * Also block new top-level elements such as remote error overlays. Combine locks by owner so modal and settings locks cannot release each other.
 */
interface ModalEntry { overlay: HTMLElement; root: HTMLElement; previous: HTMLElement | null }
const stack: ModalEntry[] = [];
let titleSeq = 0;
const marked = new Set<HTMLElement>();
/** Observe new top-level elements per document with open modals, including main and detached preview browser documents. */
const watchers = new Map<Document, MutationObserver>();

/** Top modal in this document. Separate stacks keep detached and main windows from blocking each other. */
function topIn(doc: Document): ModalEntry | undefined {
  for (let index = stack.length - 1; index >= 0; index--) if (stack[index].overlay.ownerDocument === doc) return stack[index];
  return undefined;
}

function blockBehind(): void {
  const docs = new Set(stack.map(entry => entry.overlay.ownerDocument));
  const want = new Set<HTMLElement>();
  // Check nodeType because child document elements do not share the main window's HTMLElement constructor.
  for (const doc of docs) {
    const top = topIn(doc)!.overlay;
    for (const element of Array.from(doc.body?.children ?? [])) if (element.nodeType === 1 && element !== top && !element.hasAttribute('data-lair-overlay-free')) want.add(element as HTMLElement);
  }
  for (const element of Array.from(marked)) if (!want.has(element)) { setInert(element, 'modal', false); marked.delete(element); }
  for (const element of want) if (!marked.has(element)) { setInert(element, 'modal', true); marked.add(element); }
  for (const [doc, watcher] of Array.from(watchers)) if (!docs.has(doc)) { watcher.disconnect(); watchers.delete(doc); }
  for (const doc of docs) {
    if (watchers.has(doc) || !doc.body) continue;
    const watcher = new MutationObserver(blockBehind);
    watcher.observe(doc.body, { childList: true });
    watchers.set(doc, watcher);
  }
}

/**
 * Handle document keys only for the top modal and only when focus is nowhere else,
 * preventing lower or hidden modals from intercepting Enter or Esc intended elsewhere.
 */
export function isTopModal(overlay: HTMLElement): boolean {
  const doc = overlay.ownerDocument;
  if (topIn(doc)?.overlay !== overlay) return false;
  const active = doc.activeElement;
  return !active || active === doc.body || overlay.contains(active);
}

/** Window event on shared modal open. pane-drag.ts ends active drags via this event to avoid circular imports. */
export const MODAL_OPEN_EVENT = 'lair-modal-open';

/**
 * Manage stacking, paint order, background locking, Tab cycling and initial focus. Restore focus on close.
 * The returned close function runs once. Remaining top modals retain focus. Once all close, follow focusReturn.
 * Scope focus and background locks to overlay.ownerDocument, including detached windows. Attach the overlay before calling.
 */
export function openModal(overlay: HTMLElement, root: HTMLElement, initial: HTMLElement | null): () => void {
  const doc = overlay.ownerDocument;
  // Close any native modal (command palette) first. A modal beneath the browser top layer is invisible and unreachable
  // but still receives document keys, so Enter intended for the palette could approve a hidden confirmation.
  for (const open of Array.from(doc.querySelectorAll<HTMLDialogElement>('dialog[open]'))) open.close();
  doc.defaultView?.dispatchEvent(new Event(MODAL_OPEN_EVENT));
  const previous = doc.activeElement as HTMLElement | null;
  // Label unnamed dialogs by their title element. Preserve existing aria-label.
  const heading = root.querySelector<HTMLElement>('.modal-title, .rename-modal-title');
  if (heading && !root.hasAttribute('aria-label') && !root.hasAttribute('aria-labelledby')) {
    if (!heading.id) heading.id = `modal-title-${++titleSeq}`;
    root.setAttribute('aria-labelledby', heading.id);
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Tab') return;
    const items = focusables(root);
    if (!items.length) return;
    const first = items[0]; const last = items[items.length - 1];
    if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  root.addEventListener('keydown', onKey);
  const entry: ModalEntry = { overlay, root, previous };
  stack.push(entry);
  overlay.style.zIndex = String(10000 + stack.length);
  blockBehind();
  initial?.focus();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    root.removeEventListener('keydown', onKey);
    const index = stack.indexOf(entry);
    const wasTop = topIn(doc) === entry;
    if (index >= 0) stack.splice(index, 1);
    blockBehind();
    if (!wasTop) return;
    const below = topIn(doc);
    if (below) {
      // Return to the lower modal in the same document. Use its first focus target if previous focus was outside it.
      const back = previous && below.root.contains(previous) ? previous : focusables(below.root)[0] ?? null;
      back?.focus();
      return;
    }
    focusWhenReady(focusReturn(previous));
  };
}

/**
 * Focus the return target. If the opener was disabled during the dialog, allow a few frames for rerendering to reenable it.
 * Leave focus alone if another element acquired it meanwhile.
 */
function focusWhenReady(target: HTMLElement | null, tries = 6): void {
  if (!target?.isConnected) return;
  const doc = target.ownerDocument;
  target.focus();
  if (doc.activeElement === target || tries <= 0) return;
  (doc.defaultView ?? window).requestAnimationFrame(() => {
    const now = doc.activeElement;
    if (now && now !== doc.body) return;
    focusWhenReady(target, tries - 1);
  });
}

/** Close only when both press and release occur on the backdrop to avoid accidental dismissal on drag. */
function backdropClose(overlay: HTMLElement, close: () => void) {
  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) close(); downOnOverlay = false; });
}

export interface PromptOptions { title: string; value?: string; placeholder?: string; confirmLabel?: string; maxLength?: number;
  validate?: (value: string) => string;
  /** Auxiliary button below the input. Invoke run, fill the returned name and display note, as when choosing an existing folder during creation. */
  pick?: { label: string; run: () => Promise<{ name: string; note: string } | null> };
  /** Attach input text handling and return a getter overriding the input's confirmation value for queue conversation references. */
  field?: (input: HTMLInputElement | HTMLTextAreaElement) => () => string;
  /** Use multiline input when true. Enter inserts a newline and Cmd/Ctrl+Enter saves in queue editing. */
  multiline?: boolean;
  /** Hide the typed value, for keys. */
  secret?: boolean;
  /** Allow saving an empty string when true. Cancellation remains null. Use for fields such as color names where clearing restores defaults. */
  allowEmpty?: boolean }

/** Match production Lair promptModal. Return the saved value or null on cancellation. */
export function promptModal(options: PromptOptions): Promise<string | null> {
  return new Promise(resolve => {
    dismiss('.rename-modal-overlay');
    const overlay = node('div', 'rename-modal-overlay');
    const modal = node('div', 'rename-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', options.title);
    const title = node('div', 'rename-modal-title', options.title);
    const multiline = Boolean(options.multiline);
    const input: HTMLInputElement | HTMLTextAreaElement = multiline ? node('textarea', 'rename-modal-input') : node('input', 'rename-modal-input');
    if (input instanceof HTMLInputElement) { input.type = options.secret ? 'password' : 'text'; input.autocomplete = 'off'; }
    else input.rows = 5;
    input.value = options.value || ''; input.placeholder = options.placeholder || '';
    input.maxLength = options.maxLength || 80;
    const read = options.field?.(input);
    const note = node('p', 'rename-modal-note'); note.hidden = true; note.setAttribute('role', 'alert');
    const buttons = node('div', 'rename-modal-buttons');
    const cancel = node('button', 'rename-modal-cancel', t('common.cancel')); cancel.type = 'button';
    const save = node('button', 'rename-modal-save', options.confirmLabel || t('common.save')); save.type = 'button';
    buttons.append(cancel, save);
    modal.append(title, input, note);
    if (options.pick) {
      const pick = options.pick;
      const hint = node('p', 'rename-modal-hint'); hint.hidden = true;
      const choose = node('button', 'rename-modal-cancel', pick.label); choose.type = 'button';
      let picking = false;
      choose.addEventListener('click', () => {
        if (picking) return;
        picking = true; choose.disabled = true;
        void pick.run().then(chosen => {
          if (!chosen) return;
          input.value = chosen.name; hint.textContent = chosen.note; hint.hidden = false; note.hidden = true;
        }).finally(() => { picking = false; choose.disabled = false; input.focus(); });
      });
      modal.append(choose, hint);
    }
    modal.append(buttons);
    overlay.append(modal);
    document.body.append(overlay);
    // Select text after opening. Earlier selection records the input as prior focus and prevents returning to the opener after renaming.
    const release = openModal(overlay, modal, input);
    input.select();
    let done = false;
    const close = (value: string | null) => { if (done) return; done = true; overlay.remove(); release(); resolve(value); };
    dismissers.set(overlay, () => close(null));
    const submit = () => {
      const raw = read ? read() : input.value;
      const value = raw.normalize('NFC').trim();
      const problem = !value ? (options.allowEmpty ? '' : t('common.prompt.nameRequired')) : options.validate?.(raw) || '';
      if (problem) { note.textContent = problem; note.hidden = false; input.focus(); return; }
      close(value);
    };
    save.addEventListener('click', submit);
    cancel.addEventListener('click', () => close(null));
    backdropClose(overlay, () => close(null));
    input.addEventListener('input', () => { note.hidden = true; });
    input.addEventListener('keydown', (event: Event) => { if (!(event instanceof KeyboardEvent)) return;
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && (!multiline || event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); }
      if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); close(null); }
    });
  });
}

export interface ConfirmOptions { title: string; body: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean;
  /**
   * Default to cancellation. Initially focus Cancel and let Enter activate the focused button or cancel if focus is elsewhere.
   * Use for irreversible confirmations such as discard. Otherwise focus Confirm and confirm on Enter.
   */
  defaultCancel?: boolean;
  /** Component below the body, such as document selection on restart. */
  content?: HTMLElement,
  /** Attach confirmation to this document, defaulting to the main window. Pass the detached preview browser document when opening there. */
  doc?: Document }

/** Match production Lair confirmDialog. */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise(resolve => {
    const doc = options.doc ?? document;
    dismiss('.modal-overlay[data-confirm]', doc);
    const overlay = node('div', 'modal-overlay');
    overlay.dataset.confirm = '';
    const modal = node('div', 'modal');
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', options.title);
    const title = node('div', 'modal-title', options.title);
    const body = node('div', 'modal-body', options.body);
    const buttons = node('div', 'modal-buttons');
    const cancel = node('button', 'btn btn-ghost modal-cancel', options.cancelLabel || t('common.cancel')); cancel.type = 'button';
    const confirm = node('button', `btn ${options.danger ? 'btn-danger' : 'btn-primary'} modal-confirm`, options.confirmLabel || t('common.confirm'));
    confirm.type = 'button';
    buttons.append(cancel, confirm);
    modal.append(title, body, ...(options.content ? [options.content] : []), buttons);
    overlay.append(modal);
    doc.body.append(overlay);
    const release = openModal(overlay, modal, options.defaultCancel ? cancel : confirm);
    let done = false;
    const settle = (value: boolean) => {
      if (done) return;
      done = true; doc.removeEventListener('keydown', onKey, true); overlay.remove(); release(); resolve(value);
    };
    dismissers.set(overlay, () => settle(false));
    const onKey = (event: KeyboardEvent) => {
      if (!isTopModal(overlay)) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); settle(false); }
      else if (event.key === 'Enter' && !event.isComposing) {
        // Treat focus on another modal button as activating that button.
        const focused = doc.activeElement;
        // Check tag names since detached window buttons do not share the main HTMLButtonElement constructor.
        if (focused && focused.tagName === 'BUTTON' && focused !== confirm && focused !== cancel && modal.contains(focused)) { event.preventDefault(); (focused as HTMLButtonElement).click(); return; }
        event.preventDefault();
        settle(options.defaultCancel ? doc.activeElement === confirm : true);
      }
    };
    doc.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => settle(false));
    confirm.addEventListener('click', () => settle(true));
    backdropClose(overlay, () => settle(false));
  });
}

/** With detail, show an icon beside two lines for name and detail such as the folder picker path. */
export interface SheetRow { label: string; detail?: string; iconName?: string; current?: boolean; danger?: boolean; disabled?: boolean; title?: string; run: () => void }

/** Sidebar folder and session action sheets. Call onCancel once when dismissed without a row or extra button via Escape, backdrop or replacement. */
export function showSheet(titleText: string, rows: SheetRow[], extra?: { label: string; run: () => void }, onCancel?: () => void) {
  dismiss('.folder-picker-overlay');
  const overlay = node('div', 'folder-picker-overlay');
  const sheet = node('div', 'folder-picker-sheet');
  sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true'); sheet.setAttribute('aria-label', titleText);
  const title = node('div', 'folder-picker-title', titleText);
  const list = node('div', 'folder-picker-list');
  let done = false;
  const finish = (cancelled: boolean) => {
    if (done) return;
    done = true; overlay.remove(); document.removeEventListener('keydown', onKey, true); release();
    if (cancelled) onCancel?.();
  };
  const close = () => finish(false);
  const cancelClose = () => finish(true);
  for (const row of rows) {
    const button = node('button', `folder-picker-row${row.detail ? ' has-detail' : ''}${row.current ? ' current' : ''}${row.danger ? ' danger' : ''}`);
    button.type = 'button';
    button.disabled = Boolean(row.disabled);
    if (row.title) button.title = row.title;
    // Use red icons for dangerous rows such as session deletion, matching production Lair.
    if (row.iconName) button.insertAdjacentHTML('beforeend', icon(row.iconName, undefined, row.danger ? 'ic-inline ic-danger' : 'ic-inline'));
    if (row.detail) {
      const name = node('span', 'folder-picker-name', row.label);
      // Mark the current item with a check icon. CSS shows it only for .current.
      if (row.current) name.insertAdjacentHTML('beforeend', icon('check', 12, 'folder-picker-current'));
      button.append(name, node('span', 'folder-picker-detail', row.detail));
    }
    else {
      button.append(document.createTextNode(` ${row.label}`));
      if (row.current) button.insertAdjacentHTML('beforeend', icon('check', 12, 'folder-picker-current'));
    }
    button.addEventListener('click', () => { close(); row.run(); });
    list.append(button);
  }
  sheet.append(title, list);
  if (extra) {
    const button = node('button', 'folder-picker-new', extra.label);
    button.type = 'button';
    button.addEventListener('click', () => { close(); extra.run(); });
    sheet.append(button);
  }
  overlay.append(sheet);
  document.body.append(overlay);
  const release = openModal(overlay, sheet, sheet.querySelector<HTMLElement>('button:not([disabled])'));
  dismissers.set(overlay, cancelClose);
  const onKey = (event: KeyboardEvent) => { if (isTopModal(overlay) && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelClose(); } };
  document.addEventListener('keydown', onKey, true);
  backdropClose(overlay, cancelClose);
}
