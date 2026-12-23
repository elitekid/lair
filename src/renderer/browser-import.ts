// Import logins from another browser. Switch between source, content selection and progress/results inside the shared openModal.
// Drive the UI with browser family, platform, error and skip codes. Use only i18n keys for text. Read and immediately clear the password field at startup.
import type { PreviewBrowserBridge } from '../shared/contracts.js';
import type {
  BrowserImportBridge, BrowserImportBrowser, BrowserImportError, BrowserImportInput, BrowserImportPicked, BrowserImportProfile,
  BrowserImportResult, BrowserImportSkip, BrowserImportSkips, BrowserImportSources,
} from '../shared/browser-import.js';
import { t } from '../shared/i18n/browser.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { previewBridge } from './browser-bridge.js';
import { closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { confirmDialog, dismissModal, onModalDismiss, openModal } from './modals.js';
import { node } from './util.js';

const OVERLAY = '.modal-overlay[data-browser-import]';

/** Display order for skipped items. */
const SKIP_ORDER: readonly BrowserImportSkip[] = [
  'unsupported-origin', 'no-password', 'too-long', 'full', 'undecryptable', 'abe', 'unknown-format', 'partitioned', 'container', 'rejected', 'bad-otp',
];
/** Recommend importing from a file for these error or skip codes. */
const FILE_ERRORS: readonly BrowserImportError[] = ['keystore-denied', 'keystore-tool-missing', 'browser-running'];
const FILE_SKIPS: readonly BrowserImportSkip[] = ['abe', 'undecryptable'];

type Choice = { kind: 'browser'; browser: BrowserImportBrowser } | { kind: 'file'; token: string; fileName: string };
type Step = 'source' | 'options' | 'run' | 'result';

interface OptionsView {
  /** Read the fields, clearing the password as it is read. Return null for no selection. */
  read(): BrowserImportInput | null;
  /** Show the Firefox primary password field in step 2. */
  askPrimary(wrong: boolean): void;
}

/** Local import bridge, available only with all six functions and no web window relay. */
function importBridge(): BrowserImportBridge | undefined {
  const bridge = previewBridge() as (PreviewBrowserBridge & Partial<BrowserImportBridge>) | undefined;
  if (!bridge || bridge.relay) return undefined;
  if (typeof bridge.importSources !== 'function' || typeof bridge.importPick !== 'function' || typeof bridge.importStart !== 'function'
    || typeof bridge.importCancel !== 'function' || typeof bridge.importDeleteFile !== 'function' || typeof bridge.onImportProgress !== 'function') return undefined;
  return {
    importSources: key => bridge.importSources!(key),
    importPick: key => bridge.importPick!(key),
    importStart: (key, input) => bridge.importStart!(key, input),
    importCancel: () => bridge.importCancel!(),
    importDeleteFile: token => bridge.importDeleteFile!(token),
    onImportProgress: listener => bridge.onImportProgress!(listener),
  };
}

/** Show the import button only with a bridge. Web, phone and remote windows lack one. */
export function browserImportAvailable(): boolean {
  return importBridge() !== undefined;
}

function choiceRow(type: 'checkbox' | 'radio', text: string, name = ''): { row: HTMLLabelElement; input: HTMLInputElement } {
  const row = node('label', 'browser-import-choice');
  const input = node('input');
  input.type = type;
  if (name) input.name = name;
  row.append(input, node('span', '', text));
  return { row, input };
}

function group(title: string, ...parts: HTMLElement[]): HTMLElement {
  const box = node('fieldset', 'browser-import-group');
  box.append(node('legend', 'browser-import-legend', title), ...parts);
  return box;
}

function line(text: string, danger = false): HTMLElement {
  return node('div', danger ? 'browser-import-line is-error' : 'browser-import-line', text);
}

function skipLines(skipped: BrowserImportSkips): HTMLElement[] {
  const lines: HTMLElement[] = [];
  for (const key of SKIP_ORDER) {
    const count = skipped[key];
    if (count) lines.push(line(t(`browser.import.skip.${key}`, { count })));
  }
  return lines;
}

/**
 * Open the import dialog for projectKey. Call onFinished once per start request when its result arrives to refresh the list.
 * Mount in doc, using the preview browser's document for a separate preview window.
 */
export function openBrowserImport(projectKey: string, onFinished: () => void, doc: Document = document): void {
  const found = importBridge();
  if (!found) return;
  const bridge: BrowserImportBridge = found;
  dismissModal(OVERLAY, doc);

  const overlay = node('div', 'modal-overlay');
  overlay.dataset.browserImport = '';
  const modal = node('div', 'modal browser-import');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  const title = node('div', 'modal-title', t('browser.import.title'));
  const status = node('p', 'browser-import-status');
  status.setAttribute('role', 'status');
  const setStatus = (text: string): void => { status.textContent = text; };

  const button = (label: string, className: string, run: () => void): HTMLButtonElement => {
    const element = node('button', `btn ${className}`, label);
    element.type = 'button';
    element.addEventListener('click', run);
    return element;
  };
  const pane = (): HTMLElement => node('div', 'browser-import-pane');
  const buttons = (): HTMLElement => node('div', 'modal-buttons browser-import-actions');

  // Step 1: Source
  const sourcePane = pane();
  const sourceHint = node('p', 'browser-import-note', t('browser.import.source.loading'));
  const list = node('div', 'browser-import-list');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', t('browser.import.source.listAria'));
  const safari = node('div', 'browser-import-safari');
  safari.hidden = true;
  const safariPick = button(t('browser.import.source.pickFile'), 'btn-primary', () => { void pickFile(); });
  safari.append(node('p', 'browser-import-note', t('browser.import.source.safariHelp')), safariPick);
  const sourceButtons = buttons();
  const sourceClose = button(t('browser.import.close'), 'btn-ghost modal-cancel', () => close());
  sourceButtons.append(sourceClose);
  sourcePane.append(sourceHint, list, safari, sourceButtons);

  // Step 2: Content
  const optionsPane = pane();
  const optionsBody = pane();
  const optionsButtons = buttons();
  const startButton = button(t('browser.import.start'), 'btn-primary', () => { void start(); });
  optionsButtons.append(button(t('browser.import.back'), 'btn-ghost', () => { setStatus(''); show('source'); }), startButton);
  optionsPane.append(optionsBody, optionsButtons);

  // Step 3: Progress and results
  const runPane = pane();
  const phaseLine = node('p', 'browser-import-note');
  phaseLine.setAttribute('role', 'status');
  const countLine = node('p', 'browser-import-note');
  const cancelButton = button(t('browser.import.cancel'), 'btn-ghost modal-cancel', () => cancelRun());
  const runButtons = buttons();
  runButtons.append(cancelButton);
  runPane.append(phaseLine, countLine, runButtons);

  const resultPane = pane();
  const resultBody = pane();
  const resultButtons = buttons();
  resultPane.append(resultBody, resultButtons);

  modal.append(title, status, sourcePane, optionsPane, runPane, resultPane);
  overlay.append(modal);
  doc.body.append(overlay);

  let sources: BrowserImportSources | null = null;
  /** Hide the row if lookup fails because the destination is unknown. */
  let sourcesFailed = false;
  let choice: Choice | null = null;
  let options: OptionsView | null = null;
  let tokenHeld = false;
  let picking = false;
  let running = false;
  let cancelling = false;
  let closed = false;
  let stopProgress: (() => void) | null = null;

  const panes: Record<Step, HTMLElement> = { source: sourcePane, options: optionsPane, run: runPane, result: resultPane };
  function show(step: Step): void {
    for (const key of Object.keys(panes) as Step[]) panes[key].hidden = key !== step;
    const target = step === 'source' ? list.querySelector<HTMLElement>('.browser-import-source')
      : step === 'options' ? optionsBody.querySelector<HTMLElement>('input:not([disabled]), button') ?? startButton
        : step === 'run' ? cancelButton : resultButtons.querySelector<HTMLElement>('button:last-child');
    target?.focus();
  }

  // Render step 1.
  function sourceRow(id: string, name: string, meta: string): HTMLElement {
    const row = node('button', 'browser-library-row browser-import-source');
    row.type = 'button';
    row.dataset.sourceId = id;
    const main = node('span', 'browser-library-main');
    main.append(node('span', 'browser-library-name', name), node('span', 'browser-library-meta', meta));
    row.append(main);
    row.addEventListener('click', () => pickSource(id));
    return row;
  }

  function renderSources(): void {
    const hadFocus = list.contains(doc.activeElement);
    const rows: HTMLElement[] = [];
    for (const browser of sources?.browsers ?? []) {
      if (browser.profiles.length) rows.push(sourceRow(`browser:${browser.id}`, browser.label, t('browser.import.source.profiles', { count: browser.profiles.length })));
    }
    const found = rows.length > 0;
    if (sources?.platform === 'darwin') rows.push(sourceRow('safari', 'Safari', t('browser.import.source.safariNote')));
    rows.push(sourceRow('file', t('browser.import.source.file'), t('browser.import.source.fileNote')));
    closeContextMenuIn(list);
    list.replaceChildren(...rows);
    sourceHint.textContent = !sources ? t('browser.import.source.loading') : found ? t('browser.import.source.hint') : t('browser.import.source.none');
    if (hadFocus) rows[0]?.focus();
  }

  function pickSource(id: string): void {
    if (picking || running || closed) return;
    if (id === 'file') { void pickFile(); return; }
    if (id === 'safari') { setStatus(''); safari.hidden = false; safariPick.focus(); return; }
    const browser = sources?.browsers.find(item => `browser:${item.id}` === id);
    if (!browser) return;
    safari.hidden = true;
    choose({ kind: 'browser', browser });
  }

  async function pickFile(): Promise<void> {
    if (picking || running || closed) return;
    picking = true;
    setStatus('');
    try {
      const picked: BrowserImportPicked | null = await bridge.importPick(projectKey);
      if (closed) {
        if (picked) void bridge.importCancel().catch(() => undefined);
        return;
      }
      if (!picked) return;
      tokenHeld = true;
      safari.hidden = true;
      choose({ kind: 'file', token: picked.token, fileName: picked.fileName });
    } catch {
      if (!closed) setStatus(t('browser.import.failed'));
    } finally {
      picking = false;
    }
  }

  function choose(next: Choice): void {
    choice = next;
    options = buildOptions(next);
    setStatus('');
    show('options');
  }

  // Render step 2.
  function buildOptions(source: Choice): OptionsView {
    const isFile = source.kind === 'file';
    const parts: HTMLElement[] = [node('p', 'browser-import-note', t('browser.import.options.from', { name: source.kind === 'browser' ? source.browser.label : source.fileName }))];
    let profile: BrowserImportProfile | undefined = source.kind === 'browser'
      ? source.browser.profiles.find(each => each.logins || each.cookies) ?? source.browser.profiles[0] : undefined;

    const passwords = choiceRow('checkbox', t('browser.import.what.passwords'));
    const cookies = isFile ? null : choiceRow('checkbox', t('browser.import.what.cookies'));
    const refresh = (): void => {
      startButton.disabled = !(passwords.input.checked || cookies?.input.checked);
    };
    // Uncheck types missing from the selected profile.
    const sync = (): void => {
      const canPasswords = !profile || profile.logins;
      passwords.input.disabled = !canPasswords;
      passwords.input.checked = canPasswords;
      if (cookies) {
        const canCookies = Boolean(profile?.cookies);
        cookies.input.disabled = !canCookies;
        cookies.input.checked = canCookies;
      }
      refresh();
    };

    if (source.kind === 'browser' && source.browser.profiles.length >= 2) {
      const rows = source.browser.profiles.map(each => {
        const radio = choiceRow('radio', each.name, 'browser-import-profile');
        radio.input.checked = each === profile;
        radio.input.addEventListener('change', () => { if (radio.input.checked) { profile = each; sync(); } });
        return radio.row;
      });
      parts.push(group(t('browser.import.profile.title'), ...rows));
    }

    passwords.input.addEventListener('change', refresh);
    cookies?.input.addEventListener('change', refresh);
    parts.push(group(t('browser.import.what.title'), passwords.row, ...(cookies ? [cookies.row, node('p', 'browser-import-note', t('browser.import.what.cookiesNote'))] : [])));

    const skip = choiceRow('radio', t('browser.import.conflict.skip'), 'browser-import-conflict');
    const overwrite = choiceRow('radio', t('browser.import.conflict.overwrite'), 'browser-import-conflict');
    skip.input.checked = true;
    parts.push(group(t('browser.import.conflict.title'), skip.row, overwrite.row));

    if (sources && !sourcesFailed) parts.push(node('p', 'browser-import-note', sources.target === 'shared' ? t('browser.import.target.shared') : t('browser.import.target.project')));
    if (source.kind === 'browser' && source.browser.family === 'chromium') {
      if (sources?.platform === 'darwin' || sources?.platform === 'linux') parts.push(node('p', 'browser-import-note', t('browser.import.platform.prompt')));
      else if (sources?.platform === 'win32') parts.push(node('p', 'browser-import-note', t('browser.import.platform.winChromium')));
    }

    // Hide the Firefox primary password field until primary-required or primary-wrong arrives.
    const primaryBox = node('label', 'browser-import-primary');
    primaryBox.hidden = true;
    const primaryInput = node('input', 'browser-import-primary-input');
    primaryInput.type = 'password';
    primaryInput.autocomplete = 'off';
    const primaryNote = node('p', 'browser-import-note is-error');
    primaryNote.setAttribute('role', 'alert');
    primaryBox.append(node('span', 'browser-import-legend', t('browser.import.primary.label')), primaryInput, primaryNote);
    primaryInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); startButton.click(); }
    });
    parts.push(primaryBox);

    optionsBody.replaceChildren(...parts);
    sync();

    return {
      read() {
        const wantPasswords = !passwords.input.disabled && passwords.input.checked;
        const wantCookies = Boolean(cookies && !cookies.input.disabled && cookies.input.checked);
        if (!wantPasswords && !wantCookies) return null;
        if (source.kind === 'browser' && !profile) return null;
        const input: BrowserImportInput = {
          source: source.kind === 'browser' ? { kind: 'browser', browserId: source.browser.id, profileId: profile!.id } : { kind: 'file', token: source.token },
          passwords: wantPasswords,
          cookies: wantCookies,
          conflict: overwrite.input.checked ? 'overwrite' : 'skip',
        };
        const typed = primaryInput.value;
        primaryInput.value = '';
        if (typed && !primaryBox.hidden && source.kind === 'browser' && source.browser.family === 'firefox') input.primaryPassword = typed;
        return input;
      },
      askPrimary(wrong) {
        primaryBox.hidden = false;
        primaryNote.textContent = wrong ? t('browser.import.primary.wrong') : t('browser.import.primary.required');
        primaryInput.value = '';
        primaryInput.focus();
      },
    };
  }

  // Step 3: Progress
  function endRun(): void {
    running = false;
    cancelling = false;
    stopProgress?.();
    stopProgress = null;
  }

  function cancelRun(): void {
    if (!running || cancelling) return;
    cancelling = true;
    tokenHeld = false;
    cancelButton.disabled = true;
    phaseLine.textContent = t('browser.import.cancelling');
    void bridge.importCancel().catch(() => undefined);
  }

  async function start(): Promise<void> {
    if (running || closed || !options) return;
    const input = options.read();
    if (!input) return;
    running = true;
    cancelling = false;
    setStatus('');
    phaseLine.textContent = t('browser.import.phase.preparing');
    countLine.textContent = '';
    cancelButton.disabled = false;
    show('run');
    // Update only the progress text.
    stopProgress = bridge.onImportProgress(progress => {
      if (cancelling || closed) return;
      phaseLine.textContent = t(`browser.import.phase.${progress.phase}`);
      countLine.textContent = t('browser.import.counts', { read: progress.read, saved: progress.saved });
    });
    let result: BrowserImportResult;
    try {
      result = await bridge.importStart(projectKey, input);
    } catch {
      endRun();
      if (closed) return;
      setStatus(t('browser.import.failed'));
      show('options');
      return;
    }
    endRun();
    const primary = [result.error, result.passwords.error].find(code => code === 'primary-required' || code === 'primary-wrong');
    if (primary) {
      if (closed) return;
      show('options');
      options.askPrimary(primary === 'primary-wrong');
      return;
    }
    onFinished();
    if (closed) return;
    renderResult(result);
    show('result');
  }

  // Results
  function renderResult(result: BrowserImportResult): void {
    const parts: HTMLElement[] = [node('p', 'browser-import-headline', t(`browser.import.result.${result.status}`))];
    if (result.error) parts.push(line(t(`browser.import.error.${result.error}`), true));

    const passwordLines: HTMLElement[] = [];
    const password = result.passwords;
    if (password.requested) {
      if (password.error) passwordLines.push(line(t(`browser.import.error.${password.error}`), true));
      if (password.added) passwordLines.push(line(t('browser.import.result.passwordsAdded', { count: password.added })));
      if (password.updated) passwordLines.push(line(t('browser.import.result.passwordsUpdated', { count: password.updated })));
      if (password.kept) passwordLines.push(line(t('browser.import.result.passwordsKept', { count: password.kept })));
      passwordLines.push(...skipLines(password.skipped));
      parts.push(group(t('browser.import.result.passwords'), ...(passwordLines.length ? passwordLines : [line(t('browser.import.result.none'))])));
    }
    const cookieLines: HTMLElement[] = [];
    const cookie = result.cookies;
    if (cookie.requested) {
      if (cookie.error) cookieLines.push(line(t(`browser.import.error.${cookie.error}`), true));
      if (cookie.added) cookieLines.push(line(t('browser.import.result.cookiesAdded', { count: cookie.added })));
      cookieLines.push(...skipLines(cookie.skipped));
      parts.push(group(t('browser.import.result.cookies'), ...(cookieLines.length ? cookieLines : [line(t('browser.import.result.none'))])));
    }

    const mine = choice;
    if (cookie.added > 0) {
      parts.push(node('p', 'browser-import-note', t('browser.import.next.relogin')));
      if (mine?.kind === 'browser' && mine.browser.family === 'firefox') parts.push(node('p', 'browser-import-note', t('browser.import.next.firefoxSession')));
    }
    resultBody.replaceChildren(...parts);

    const codes = [result.error, password.error, cookie.error];
    const needsFile = mine?.kind === 'browser'
      && (codes.some(code => code !== undefined && FILE_ERRORS.includes(code))
        || FILE_SKIPS.some(key => Boolean(password.skipped[key]) || Boolean(cookie.skipped[key])));
    const actions: HTMLButtonElement[] = [];
    if (needsFile) {
      actions.push(button(t('browser.import.next.viaFile'), 'btn-ghost', () => {
        choice = null;
        options = null;
        safari.hidden = true;
        setStatus('');
        show('source');
      }));
    }
    if (mine?.kind === 'file' && tokenHeld) {
      const deleteButton = button(t('browser.import.next.deleteFile'), 'btn-ghost', () => { void deleteFile(mine.token, mine.fileName, deleteButton); });
      actions.push(deleteButton);
    }
    actions.push(button(t('browser.import.close'), 'btn-primary modal-confirm', () => close()));
    resultButtons.replaceChildren(...actions);
  }

  async function deleteFile(token: string, fileName: string, trigger: HTMLButtonElement): Promise<void> {
    if (!tokenHeld || trigger.disabled) return;
    const ok = await confirmDialog({
      title: t('browser.import.delete.title'),
      body: t('browser.import.delete.body', { name: fileName }),
      confirmLabel: t('browser.import.delete.confirm'),
      danger: true,
      defaultCancel: true,
      doc,
    });
    if (!ok || closed) return;
    trigger.disabled = true;
    try {
      if (await bridge.importDeleteFile(token)) {
        tokenHeld = false;
        if (closed) return;
        trigger.remove();
        setStatus(t('browser.import.delete.done'));
        return;
      }
      if (!closed) setStatus(t('browser.import.delete.failed'));
    } catch {
      if (!closed) setStatus(t('browser.import.delete.failed'));
    }
    if (!closed) trigger.disabled = false;
  }

  // Closing and context menus
  // Right-click or long-press a source row to select that source. Offer only this action using just the row's dataset. Unbind on close.
  const unregisterMenu = registerContextMenu({
    selector: `${OVERLAY} .browser-import-source`,
    longPress: true,
    build: element => {
      const id = (element as HTMLElement).dataset?.sourceId;
      if (!id) return null;
      return [[{ label: t('browser.import.menu.pick'), disabled: picking || running ? contextText('contextMenu.blocked.busy') : undefined, run: () => pickSource(id) }]];
    },
  });

  const close = (): void => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('keydown', onKey, true);
    stopProgress?.();
    stopProgress = null;
    unregisterMenu();
    closeContextMenuIn(overlay);
    // Discard the job and file token if work is in progress or a selected file remains.
    if (running || tokenHeld) void bridge.importCancel().catch(() => undefined);
    running = false;
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && !event.isComposing && !running && overlay.isConnected && overlay.contains(doc.activeElement)) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  doc.addEventListener('keydown', onKey, true);
  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => {
    if (downOnOverlay && event.target === overlay && !running) close();
    downOnOverlay = false;
  });

  show('source');
  renderSources();
  const release = openModal(overlay, modal, list.querySelector<HTMLElement>('.browser-import-source') ?? sourceClose);
  onModalDismiss(overlay, close);

  void bridge.importSources(projectKey).then(
    next => { if (!closed) sources = next; },
    () => { if (!closed) { sourcesFailed = true; setStatus(t('browser.import.failed')); } },
  ).then(() => {
    if (closed) return;
    // Keep file import available even if reading fails.
    sources ??= { browsers: [], platform: 'other', target: 'project' };
    renderSources();
  });
}
