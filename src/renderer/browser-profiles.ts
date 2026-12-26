// Two-factor code setup, address and contact profiles (vault tab and editor), and autofill preview.
// Use only with supported local bridge methods in a local window. Keep keys and profile values only in inputs and clear them on close. Codes never reach the UI.
// Avoid importing browser-vault.ts because it imports this module.
import { BROWSER_FILL_LIMITS, BROWSER_PROFILE_KINDS, type BrowserFillSection, type BrowserProfileKind } from '../shared/browser-origins.js';
import type { PreviewBrowserBridge } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import type { PreviewCodeInput, PreviewFillPreview, PreviewProfileSummary, PreviewProfileValues, PreviewVaultList } from '../shared/preview-tab.js';
import { previewBridge } from './browser-bridge.js';
import { notifyBrowserManaged } from './browser-manage-sync.js';
import { settingsListRow } from './browser-site-permission.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { confirmDialog, isTopModal, onModalDismiss, openModal } from './modals.js';
import { messageOf, node } from './util.js';

/** Local window bridge, excluding the web relay. */
function ownBridge(): PreviewBrowserBridge | undefined {
  const bridge = previewBridge();
  return bridge && !bridge.relay ? bridge : undefined;
}

const timeText = (ms: number): string => new Date(ms).toLocaleString(uiLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// Shared dialog

interface FormExtra { label: string; task(): Promise<string | null>; disabledWhy?: string }

interface FormOptions {
  doc: Document;
  title: string;
  submitLabel: string;
  cancelLabel: string;
  body: HTMLElement[];
  initial?: HTMLElement;
  extras?: FormExtra[];
  /** On save, null closes the dialog, an empty string keeps it open silently and any other text appears inside it. */
  submit(): Promise<string | null>;
  /** On close, clear the inputs. */
  onClose?: () => void;
}

/** Multi-field form using approval modal markup (.modal-overlay). openModal handles stacking, focus and blocking. */
function openForm(options: FormOptions): void {
  const { doc } = options;
  const overlay = node('div', 'modal-overlay');
  const modal = node('div', 'modal browser-autofill-modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', options.title);
  const body = node('div', 'modal-body browser-autofill-body');
  body.append(...options.body);
  const note = node('p', 'rename-modal-note');
  note.hidden = true;
  note.setAttribute('role', 'alert');
  const buttons = node('div', 'modal-buttons');
  const cancel = node('button', 'btn btn-ghost modal-cancel', options.cancelLabel);
  cancel.type = 'button';
  const submit = node('button', 'btn btn-primary modal-confirm', options.submitLabel);
  submit.type = 'button';
  const extraButtons = (options.extras ?? []).map(extra => {
    const button = node('button', 'btn btn-ghost browser-autofill-extra', extra.label);
    button.type = 'button';
    if (extra.disabledWhy) { button.dataset.off = ''; button.title = extra.disabledWhy; button.setAttribute('aria-disabled', 'true'); }
    return { extra, button };
  });
  // Keep the QR scan button below the body on its own row so Cancel and Save stay together in narrow windows.
  buttons.append(cancel, submit);
  const extrasRow = node('div', 'browser-autofill-extras');
  extrasRow.append(...extraButtons.map(each => each.button));
  modal.append(node('div', 'modal-title', options.title), body, ...(extraButtons.length ? [extrasRow] : []), note, buttons);
  overlay.append(modal);
  doc.body.append(overlay);
  const release = openModal(overlay, modal, options.initial ?? submit);
  let done = false;
  let working = false;
  const close = (): void => {
    if (done) return;
    done = true;
    doc.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
    options.onClose?.();
  };
  const setBusy = (on: boolean): void => {
    submit.disabled = on;
    for (const { extra, button } of extraButtons) button.disabled = on || Boolean(extra.disabledWhy);
  };
  const run = async (task: () => Promise<string | null>): Promise<void> => {
    if (working || done) return;
    working = true;
    setBusy(true);
    note.hidden = true;
    try {
      const problem = await task();
      if (done) return;
      if (problem === null) close();
      else if (problem) { note.textContent = problem; note.hidden = false; }
    } catch (reason) {
      if (!done) { note.textContent = messageOf(reason); note.hidden = false; }
    } finally {
      working = false;
      if (!done) setBusy(false);
    }
  };
  const onKey = (event: KeyboardEvent): void => {
    if (!isTopModal(overlay)) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && (event.target as HTMLElement | null)?.tagName === 'INPUT') {
      event.preventDefault();
      void run(options.submit);
    }
  };
  doc.addEventListener('keydown', onKey, true);
  onModalDismiss(overlay, close);
  cancel.addEventListener('click', close);
  submit.addEventListener('click', () => { void run(options.submit); });
  for (const { extra, button } of extraButtons) button.addEventListener('click', () => { if (!button.disabled) void run(extra.task); });
  // Require both press and release on the backdrop to avoid closing on drags.
  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) close(); downOnOverlay = false; });
  setBusy(false);
}

function textInput(className = ''): HTMLInputElement {
  const input = node('input', `rename-modal-input ${className}`.trim());
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  return input;
}

/** Group a label and input in one row. */
function fieldRow(label: string, input: HTMLElement, aside?: HTMLElement): HTMLElement {
  const row = node('label', 'browser-autofill-field');
  row.append(node('span', 'browser-autofill-label', label), input);
  if (aside) row.append(aside);
  return row;
}

// Two-factor code setup

export const originOfUrl = (url: string): string => {
  try { const origin = new URL(url).origin; return origin === 'null' ? '' : origin; } catch { return ''; }
};

export interface CodeFormOptions {
  doc: Document;
  projectKey: string;
  /** Use the entry's origin when attaching a code or the current tab's origin for a new code-only entry. */
  origin: string;
  /** If provided, attach or replace the code on this login entry. */
  itemId?: string;
  /** Current local panel tab. Disable tab QR scanning if absent. */
  tab: { id: string; url: string } | null;
  notify(text: string): void;
  /** Reload the list after successful registration. */
  done(): void;
}

export function openCodeForm(options: CodeFormOptions): void {
  const bridge = ownBridge();
  if (!bridge?.vaultCode) return;
  const register = bridge.vaultCode.bind(bridge);
  if (!options.origin) { options.notify(t('browser.code.noOrigin')); return; }
  const origin = node('p', 'browser-autofill-origin', options.origin);
  origin.title = options.origin;
  const account = textInput();
  account.maxLength = BROWSER_FILL_LIMITS.value;
  account.placeholder = t('browser.code.accountPlaceholder');
  const key = textInput();
  key.type = 'password';
  key.placeholder = t('browser.code.keyPlaceholder');
  key.maxLength = 2048;
  const body: HTMLElement[] = [fieldRow(t('browser.code.origin'), origin)];
  if (!options.itemId) body.push(fieldRow(t('browser.code.account'), account));
  body.push(fieldRow(t('browser.code.key'), key), node('p', 'browser-autofill-note', t('browser.code.noteOrigin')));
  // For code-only entries the main process scopes registration to the top-level origin of tabId (PreviewCodeInput). Use only itemId for existing entries.
  // Include the displayed origin for the main process to compare with the actual origin (changed on mismatch).
  const base = (): PreviewCodeInput => ({ source: 'text', origin: options.origin, ...(options.itemId ? { itemId: options.itemId }
    : { ...(options.tab ? { tabId: options.tab.id } : {}), ...(account.value.trim() ? { username: account.value.trim() } : {}) }) });
  // Track closure and pending registration count. Closing via Cancel, Escape or outside click cancels pending registrations. Late results must neither notify nor reload.
  let closed = false;
  let pending = 0;
  const send = async (input: PreviewCodeInput): Promise<string | null> => {
    pending++;
    let result: Awaited<ReturnType<typeof register>>;
    try { result = await register(options.projectKey, input); } finally { pending--; }
    if (closed) return '';
    if (result.ok) {
      key.value = '';
      const name = result.issuer && result.account ? `${result.issuer} (${result.account})` : result.issuer || result.account;
      options.notify(name ? t('browser.code.savedNamed', { name }) : t('browser.code.saved'));
      options.done();
      return null;
    }
    if (result.reason === 'cancelled') return '';
    if (result.reason === 'not-found') options.done();
    return t(`browser.code.reason.${result.reason}`);
  };
  const tab = options.tab;
  const tabOk = Boolean(tab);
  openForm({
    doc: options.doc,
    title: t('browser.code.title'),
    submitLabel: t('browser.code.save'),
    cancelLabel: t('browser.code.cancel'),
    body,
    initial: key,
    extras: [
      { label: t('browser.code.readTab'), disabledWhy: tabOk ? undefined : t('browser.code.readTabOff'), task: () => send({ ...base(), source: 'tab', tabId: tab!.id }) },
      { label: t('browser.code.readFile'), task: () => send({ ...base(), source: 'file' }) },
    ],
    submit: () => {
      const text = key.value.trim();
      return text ? send({ ...base(), source: 'text', text }) : Promise.resolve(t('browser.code.keyRequired'));
    },
    onClose: () => {
      key.value = '';
      closed = true;
      if (pending > 0) void bridge.vaultCodeCancel?.().catch(() => undefined);
    },
  });
}

// Profile editor

const streetKind = (kind: BrowserProfileKind): boolean => kind === 'address-line1' || kind === 'address-line2';

function countryName(code: string): string {
  if (!/^[A-Za-z]{2}$/.test(code)) return '';
  try { return new Intl.DisplayNames([uiLanguage()], { type: 'region' }).of(code.toUpperCase()) ?? ''; } catch { return ''; }
}

export interface ProfileFormOptions {
  doc: Document;
  projectKey: string;
  /** Omit for a new profile. */
  profile?: PreviewProfileSummary;
  notify(text: string): void;
  /** Reload after saving or an external list change. */
  done(): void;
}

export async function openProfileForm(options: ProfileFormOptions): Promise<void> {
  const bridge = ownBridge();
  if (!bridge?.profileSave) return;
  const save = bridge.profileSave.bind(bridge);
  let values: PreviewProfileValues = {};
  if (options.profile) {
    try {
      const got = await bridge.profileGet?.(options.projectKey, options.profile.id);
      if (!got) { options.notify(t('browser.profile.getFailed')); options.done(); return; }
      values = got;
    } catch (reason) {
      options.notify(t('browser.profile.failed', { reason: messageOf(reason) }));
      return;
    }
  }
  const label = textInput();
  label.maxLength = BROWSER_FILL_LIMITS.label;
  label.placeholder = t('browser.profile.labelPlaceholder');
  label.value = options.profile?.label ?? '';
  const inputs = new Map<BrowserProfileKind, HTMLInputElement>();
  const rows: HTMLElement[] = [fieldRow(t('browser.profile.label'), label)];
  for (const kind of BROWSER_PROFILE_KINDS) {
    const input = textInput();
    input.maxLength = kind === 'country' ? 2 : streetKind(kind) ? BROWSER_FILL_LIMITS.street : BROWSER_FILL_LIMITS.value;
    input.value = values[kind] ?? '';
    inputs.set(kind, input);
    if (kind === 'country') {
      input.placeholder = t('browser.profile.countryHint');
      const shown = node('span', 'browser-autofill-aside');
      const paint = (): void => { shown.textContent = countryName(input.value); };
      input.addEventListener('input', paint);
      paint();
      rows.push(fieldRow(t(`browser.profile.kind.${kind}`), input, shown));
    } else rows.push(fieldRow(t(`browser.profile.kind.${kind}`), input));
  }
  rows.push(node('p', 'browser-autofill-note', t('browser.profile.note')));
  openForm({
    doc: options.doc,
    title: options.profile ? t('browser.profile.editTitle') : t('browser.profile.newTitle'),
    submitLabel: t('browser.profile.save'),
    cancelLabel: t('browser.profile.cancel'),
    body: rows,
    initial: label,
    submit: async () => {
      const name = label.value.trim();
      if (!name) return t('browser.profile.labelRequired');
      const next: PreviewProfileValues = {};
      for (const [kind, input] of inputs) {
        const value = input.value.trim();
        if (value) next[kind] = kind === 'country' ? value.toUpperCase() : value;
      }
      const result = await save(options.projectKey, { ...(options.profile ? { id: options.profile.id, rev: options.profile.rev } : {}), label: name, values: next });
      if (result.ok) { options.notify(t('browser.profile.saved')); options.done(); return null; }
      if (result.reason === 'changed') { options.notify(t('browser.profile.reason.changed')); options.done(); return null; }
      return t(`browser.profile.reason.${result.reason}`);
    },
    onClose: () => { label.value = ''; for (const input of inputs.values()) input.value = ''; values = {}; },
  });
}

// Autofill preview

const FILL_CODES = ['no-field', 'needs-section', 'changed', 'uncertain', 'expired', 'not-found', 'no-keyring', 'bad-origin', 'unavailable', 'origin-mismatch', 'frame-unsupported', 'decrypt-failed'] as const;
type FillCode = (typeof FILL_CODES)[number];

/** Map fill and preview failure codes to UI messages with a generic fallback. */
export function fillCodeText(code: string): string {
  return (FILL_CODES as readonly string[]).includes(code) ? t(`browser.fill.code.${code as FillCode}`) : t('browser.fill.code.other');
}

const sectionLabel = (preview: PreviewFillPreview, index: number): string => {
  const kind: BrowserFillSection = preview.sections[index].kind;
  if (kind !== 'named') return t(`browser.fill.section.${kind}`);
  const n = preview.sections.slice(0, index + 1).filter(each => each.kind === 'named').length;
  return t('browser.fill.sectionNamed', { n });
};

export interface FillPreviewOptions {
  doc: Document;
  tabId: string;
  profileId: string;
  notify(text: string): void;
}

/** Preview the plan and fill only after the user confirms sections and fields. */
export async function openFillPreview(options: FillPreviewOptions): Promise<void> {
  const bridge = ownBridge();
  if (!bridge?.profileFillPreview || !bridge.profileFill) return;
  const fillNow = bridge.profileFill.bind(bridge);
  let preview: PreviewFillPreview | { error: string };
  try { preview = await bridge.profileFillPreview(options.tabId, options.profileId); } catch (reason) { options.notify(messageOf(reason)); return; }
  if ('error' in preview) { options.notify(fillCodeText(preview.error)); return; }
  const plan = preview;
  if (!plan.sections.length) { options.notify(fillCodeText('no-field')); return; }
  let section = plan.chosen >= 0 && plan.chosen < plan.sections.length ? plan.chosen : 0;
  /** Enabled field indices within each section's fields. Inferred fields default to off. */
  const checks = plan.sections.map(each => each.fields.map(field => !field.guessed));
  const origin = node('p', 'browser-autofill-origin', plan.origin);
  origin.title = plan.origin;
  const list = node('div', 'browser-autofill-fields');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', t('browser.fill.fieldsAria'));
  const paintFields = (): void => {
    list.replaceChildren(...plan.sections[section].fields.map((field, index) => {
      const row = node('label', 'browser-autofill-check');
      const box = node('input');
      box.type = 'checkbox';
      box.checked = checks[section][index];
      box.addEventListener('change', () => { checks[section][index] = box.checked; });
      const text = node('span', 'browser-autofill-check-text', t('browser.fill.mapping', { kind: t(`browser.profile.kind.${field.kind}`), name: field.name || t('browser.fill.noName') }));
      row.append(box, text);
      if (field.guessed) row.append(node('span', 'browser-autofill-badge', t('browser.fill.guessed')));
      return row;
    }));
  };
  const body: HTMLElement[] = [fieldRow(t('browser.fill.origin'), origin)];
  if (plan.sections.length > 1) {
    const select = node('select', 'rename-modal-input');
    plan.sections.forEach((_, index) => {
      const option = node('option', '', sectionLabel(plan, index));
      option.value = String(index);
      select.append(option);
    });
    select.value = String(section);
    select.addEventListener('change', () => { section = Number(select.value) || 0; paintFields(); });
    body.push(fieldRow(t('browser.fill.sectionPick'), select));
  }
  paintFields();
  body.push(node('div', 'browser-autofill-title', t('browser.fill.fields')), list, node('p', 'browser-autofill-note', t('browser.fill.note')));
  openForm({
    doc: options.doc,
    title: t('browser.fill.title'),
    submitLabel: t('browser.fill.fill'),
    cancelLabel: t('browser.fill.cancel'),
    body,
    submit: async () => {
      const on = checks[section].flatMap((checked, index) => (checked ? [index] : []));
      if (!on.length) return t('browser.fill.noneChecked');
      const result = await fillNow(options.tabId, plan.planId, section, on);
      if (!result.ok) return fillCodeText(result.code);
      options.notify(t('browser.fill.filled', { n: result.count }));
      return null;
    },
  });
}

// Address and contacts vault tab

export interface ProfilesSource {
  projectKey: string;
  list(): Promise<PreviewVaultList>;
}

export interface ProfilesPaneDeps {
  source(): ProfilesSource | undefined;
  /** Show text in the sheet notification bar or clear it with an empty string. */
  notice(text: string): void;
  /** False hides creation and editing buttons and menu items, leaving only view and delete in settings. Defaults to true. */
  manage?: boolean;
}

export interface ProfilesPane {
  el: HTMLElement;
  load(): void;
  reset(): void;
  firstRow(): HTMLElement | null;
  /** Build the .browser-profile-row context menu from the last in-memory list only. Return null for rows outside this tab. */
  menu(row: HTMLElement): MenuGroup[] | null;
  dispose(): void;
}

/** Whether the window can manage profiles (bridge supports save and delete). */
export function profilesAvailable(): boolean {
  const bridge = ownBridge();
  return Boolean(bridge && typeof bridge.profileSave === 'function' && typeof bridge.profileRemove === 'function' && typeof bridge.vaultList === 'function');
}

const KIND_SUMMARY = 3;

function kindsSummary(kinds: readonly BrowserProfileKind[]): string {
  if (!kinds.length) return t('browser.profile.noKinds');
  const head = kinds.slice(0, KIND_SUMMARY).map(kind => t(`browser.profile.kind.${kind}`)).join(' · ');
  return kinds.length > KIND_SUMMARY ? `${head} ${t('browser.profile.more', { n: kinds.length - KIND_SUMMARY })}` : head;
}

export function createProfilesPane(deps: ProfilesPaneDeps): ProfilesPane {
  const el = node('div', 'browser-library-pane browser-vault-pane browser-profiles-pane');
  el.setAttribute('role', 'tabpanel');
  el.setAttribute('aria-label', t('browser.library.tab.profiles'));
  el.hidden = true;
  const stateLine = node('p', 'browser-vault-state');
  stateLine.setAttribute('role', 'status');
  const bar = node('div', 'browser-autofill-bar');
  const addButton = node('button', 'btn btn-ghost browser-library-clear', t('browser.profile.new'));
  addButton.type = 'button';
  bar.append(addButton);
  const body = node('div', 'browser-vault-body');
  const manage = deps.manage !== false;
  // View and delete mode is the settings row. It has no new profile button, so focus the body instead.
  const listRow = manage ? null : settingsListRow(t('browser.library.tab.profiles'));
  if (listRow) {
    body.tabIndex = -1;
    listRow.desc.setAttribute('role', 'status');
    listRow.below.append(body);
    el.append(listRow.el);
  } else el.append(stateLine, bar, body);

  let profiles: PreviewProfileSummary[] = [];
  let byId = new Map<string, PreviewProfileSummary>();
  let loaded = false;
  /** Whether the last read came from an open vault. An empty list otherwise does not mean there are none. */
  let readable = false;
  let loading = false;
  let failure = '';
  let seq = 0;
  let disposed = false;
  const busy = new Set<string>();

  const doc = (): Document => el.ownerDocument;

  function actionButton(label: string, run: () => void, id: string): HTMLButtonElement {
    const element = node('button', 'btn btn-ghost browser-library-act', label);
    element.type = 'button';
    element.disabled = busy.has(id);
    element.addEventListener('click', event => { event.stopPropagation(); run(); });
    return element;
  }

  function profileRow(profile: PreviewProfileSummary): HTMLElement {
    const row = node('div', 'browser-library-row browser-profile-row');
    row.setAttribute('role', 'listitem');
    row.tabIndex = -1;
    row.dataset.id = profile.id;
    const main = node('div', 'browser-library-main');
    const name = node('span', 'browser-library-name', profile.label);
    name.title = profile.label;
    const used = profile.lastUsedAt === null ? t('browser.vault.neverUsed') : t('browser.vault.lastUsed', { time: timeText(profile.lastUsedAt) });
    const meta = node('span', 'browser-library-meta', `${kindsSummary(profile.kinds)} · ${used}`);
    main.append(name, meta);
    const actions = node('div', 'browser-library-actions');
    if (manage) actions.append(actionButton(t('browser.profile.menuEdit'), () => edit(profile.id), profile.id));
    actions.append(actionButton(t('browser.profile.menuRemove'), () => { void remove(profile.id); }, profile.id));
    row.append(main, actions);
    return row;
  }

  function firstRow(): HTMLElement | null {
    return body.querySelector<HTMLElement>('.browser-library-row');
  }

  function render(): void {
    closeContextMenuIn(body);
    const active = el.ownerDocument.activeElement;
    const hadFocus = body.contains(active);
    const focusedId = hadFocus ? (active as HTMLElement).closest<HTMLElement>('.browser-library-row')?.dataset.id : undefined;
    stateLine.textContent = failure ? t('browser.profile.loadFailed', { reason: failure }) : loading && !loaded ? t('browser.profile.loading') : '';
    if (loaded && !profiles.length) body.replaceChildren(...(manage ? [node('p', 'browser-library-empty', t('browser.profile.empty'))] : []));
    else if (loaded) {
      const list = node('div', 'browser-vault-list');
      list.setAttribute('role', 'list');
      list.setAttribute('aria-label', t('browser.profile.listAria'));
      list.append(...profiles.map(profileRow));
      body.replaceChildren(list);
    } else body.replaceChildren();
    if (listRow) {
      listRow.set(failure ? t('browser.profile.loadFailed', { reason: failure }) : '', profiles.length ? ''
        : t(loaded && readable && !failure ? 'browser.settings.value.none' : loading && !loaded ? 'browser.settings.value.reading' : 'browser.settings.value.unknown'));
      listRow.below.hidden = !body.childElementCount;
    }
    const first = firstRow();
    if (first) first.tabIndex = 0;
    if (!hadFocus) return;
    const same = focusedId ? Array.from(body.querySelectorAll<HTMLElement>('.browser-library-row')).find(row => row.dataset.id === focusedId) : undefined;
    (same ?? first ?? (manage ? addButton : body)).focus();
  }

  function load(): void {
    const source = deps.source();
    if (!source || disposed) return;
    const mine = ++seq;
    loading = true;
    render();
    void source.list()
      .then(next => {
        if (mine !== seq || disposed) return;
        profiles = next.profiles ?? [];
        byId = new Map(profiles.map(each => [each.id, each]));
        loaded = true;
        readable = next.state === 'ready';
        failure = '';
      })
      .catch((reason: unknown) => { if (mine === seq && !disposed) failure = messageOf(reason); })
      .finally(() => {
        if (mine !== seq || disposed) return;
        loading = false;
        render();
      });
  }

  function edit(id?: string): void {
    const source = deps.source();
    if (!source || disposed) return;
    const profile = id ? byId.get(id) : undefined;
    if (id && !profile) return;
    void openProfileForm({ doc: doc(), projectKey: source.projectKey, profile, notify: text => deps.notice(text), done: () => { if (!disposed) load(); } });
  }

  async function remove(id: string): Promise<void> {
    const source = deps.source();
    const profile = byId.get(id);
    const bridge = ownBridge();
    if (!source || !profile || !bridge?.profileRemove || busy.has(id) || disposed) return;
    const ok = await confirmDialog({ title: t('browser.profile.removeTitle'), body: t('browser.profile.removeBody', { label: profile.label }), confirmLabel: t('browser.profile.menuRemove'), danger: true, defaultCancel: true, doc: doc() });
    if (!ok || disposed) return;
    busy.add(id);
    render();
    try {
      await bridge.profileRemove(source.projectKey, [id]);
      notifyBrowserManaged({ kind: 'vault', key: source.projectKey }, el);
      if (!disposed) deps.notice(t('browser.profile.removed'));
    } catch (reason) {
      if (!disposed) deps.notice(t('browser.profile.failed', { reason: messageOf(reason) }));
    } finally {
      busy.delete(id);
      if (!disposed) load();
    }
  }

  addButton.addEventListener('click', () => edit());
  body.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const row = (event.target as HTMLElement).closest<HTMLElement>('.browser-library-row');
    if (!row || event.target !== row) return;
    const rows = Array.from(body.querySelectorAll<HTMLElement>('.browser-library-row'));
    const next = rows[rows.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)];
    event.preventDefault();
    if (next) next.focus();
  });

  return {
    el,
    load,
    reset() {
      seq += 1;
      loading = false;
      loaded = false;
      readable = false;
      profiles = [];
      byId = new Map();
      failure = '';
      busy.clear();
      render();
    },
    firstRow,
    menu(row) {
      if (!el.contains(row) || !row.classList.contains('browser-profile-row')) return null;
      const id = row.dataset.id ?? '';
      if (!byId.has(id)) return null;
      const blocked = busy.has(id) ? contextText('contextMenu.blocked.busy') : undefined;
      const removeGroup: MenuGroup = [{ label: t('browser.profile.menuRemove'), danger: true, disabled: blocked, run: () => { void remove(id); } }];
      return manage ? [[{ label: t('browser.profile.menuEdit'), disabled: blocked, run: () => edit(id) }], removeGroup] : [removeGroup];
    },
    dispose() {
      disposed = true;
      seq += 1;
      closeContextMenuIn(el);
    },
  };
}
