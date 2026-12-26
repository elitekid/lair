// Browser settings and the General row for the default external editor.
// Only local windows and web windows with web vault access have the empty index.html section. Build header and body once. Render body and fetch lists only on entry.
// Web controls the connected computer's browser. Omit vault, profiles and device permissions and disable changes in read-only mode.
// On exit or settings closure, discard late responses, dispose components and unregister menus and subscriptions. No timers or polling.
// General rows also appear on web and connected windows. Tolerate missing window.lair.browser and skip construction without a browser section.
import { PREVIEW_HISTORY_RANGES, PREVIEW_HISTORY_WHO } from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';
import { t as settingsText } from '../shared/i18n/settings.js';
import { t as commonText } from '../shared/i18n/common.js';
import { holdHostLibrary, mixedBridge } from './browser-bridge.js';
import { historyReasonText, historySource } from './browser-library.js';
import { onBrowserManaged, sameStore } from './browser-manage-sync.js';
import { createOriginsSection, type OriginsSection } from './browser-origins-view.js';
import { createProfilesPane, type ProfilesPane } from './browser-profiles.js';
import { siteSource } from './browser-site-permission.js';
import { confirmClearData, loadStorageMode, storageModeNow, switchStorage } from './browser-storage.js';
import { targetOfFolder } from './browser-target.js';
import { createLoginsPane, vaultSource, type LoginsPane, type VaultSource } from './browser-vault.js';
import { onWebResync, webChangeBlock } from './browser-web-library.js';
import { closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { copyText } from './context-menu-actions.js';
import { EDITOR_KEY, editorLabel } from './external-editor.js';
import { confirmDialog, toast } from './modals.js';
import { onSettingsClose, onSettingsShown, settingsPageNow } from './settings-view.js';
import { app, focusedPane, isNoFolderPathShape, paneFolder } from './state.js';
import { messageOf, node } from './util.js';
import { onInputOpenChange } from './view-only.js';

// ---------------------------------------------------------------------------
// Browser page
// ---------------------------------------------------------------------------

type StorageMode = NonNullable<ReturnType<typeof storageModeNow>>;

/** Dispose the selected project's sections on project change or page exit. */
interface ProjectPart {
  /** Project key used by these sections. */
  key: string;
  /** Refresh mode-dependent text on storage mode changes. */
  paint(mode: StorageMode | null): void;
  /** On external vault changes refresh only logins and profiles. Permissions and device permissions subscribe independently. */
  reloadVault(): void;
  /** Whether this vault section emitted the notification, for filtering its own events. */
  ownsVault(source: unknown): boolean;
  dispose(): void;
}

/** Registered projects plus the focused pane folder if its key is unique. */
interface ProjectChoice { name: string; path: string; key: string }

let page: HTMLElement | null = null;
let headTitle: HTMLElement | null = null;
let body: HTMLElement | null = null;
/** Whether the browser page is active. */
let active = false;
/** Increment on exit or closure to discard late replies to earlier reads. */
let epoch = 0;
let unsubscribe: (() => void) | null = null;
/** Web read-only access and reconnection subscriptions. Release on exit. */
let unsubscribeGate: (() => void) | null = null;
let unsubscribeResync: (() => void) | null = null;
let storageLine: HTMLElement | null = null;
let storageButton: HTMLButtonElement | null = null;
/** Whether the initial storage mode read is pending. Null afterward indicates failure. */
let storageReading = false;
let projectPart: ProjectPart | null = null;
/** Preserve Advanced expansion across page reentry and frame rebuilds. */
let advancedOpen = false;
/** Instance ID separating context menu selectors. */
let scopeSeq = 0;

function setText(element: HTMLElement | null, text: string): void {
  if (element && element.textContent !== text) element.textContent = text;
}

function drawHead(): void {
  setText(headTitle, t('browser.settings.title'));
}

/** One card, with a heading when titled. */
function section(title: string): { el: HTMLElement; card: HTMLElement } {
  const el = node('section', 'cv-section');
  if (title) {
    const head = node('div', 'cv-section-head');
    head.append(node('h3', '', title));
    el.append(head);
  }
  const card = node('div', 'sp-card cv-card');
  el.append(card);
  return { el, card };
}

/** Row with name and description on the left and controls on the right. */
function row(name: string, desc: string, side: HTMLElement[], sideClass = 'cv-side'): { el: HTMLElement; desc: HTMLElement } {
  const el = node('div', 'sp-row');
  const label = node('div', 'sp-label');
  const descEl = node('span', 'cv-desc', desc);
  descEl.hidden = !desc;
  label.append(node('span', 'cv-name', name), descEl);
  const controls = node('div', sideClass);
  controls.append(...side);
  el.append(label, controls);
  return { el, desc: descEl };
}

/** A card line that says why there is nothing to manage. */
function emptyRow(text: string): HTMLElement {
  const el = node('div', 'sp-row');
  el.append(node('span', 'cv-empty', text));
  return el;
}

function button(label: string, run: () => void): HTMLButtonElement {
  const element = node('button', 'btn btn-ghost', label);
  element.type = 'button';
  element.addEventListener('click', run);
  return element;
}

function paintStorage(): void {
  const mode = storageModeNow();
  // The row id is a search target, so the row exists before the mode is read.
  if (storageLine) setText(storageLine, mode ? t(mode === 'shared' ? 'browser.settings.storage.shared' : 'browser.settings.storage.project')
    : t(storageReading ? 'browser.settings.storage.reading' : 'browser.storage.unknown'));
  if (storageButton) {
    setText(storageButton, t(mode === 'shared' ? 'browser.settings.storage.toProject' : 'browser.settings.storage.toShared'));
    // Disable switching when the target mode is unknown after read failure or web is read-only. Explain via tooltip. switchStorage guards concurrent switches.
    const viewOnly = webChangeBlock();
    storageButton.disabled = mode === null || Boolean(viewOnly);
    storageButton.title = viewOnly;
  }
  projectPart?.paint(mode);
}

function storageRow(mine: number): HTMLElement {
  storageButton = button('', () => {
    const mode = storageModeNow();
    if (!mode) return;
    // On success switchStorage emits storage and the subscription below refreshes vault, profiles and device permissions.
    switchStorage(mode === 'shared' ? 'project' : 'shared', document, () => { if (active && epoch === mine) paintStorage(); },
      reason => toast(t('browser.storage.failed', { reason: messageOf(reason) }), 5000));
  });
  const built = row(t('browser.settings.storage.name'), t('browser.settings.storage.reading'), [storageButton]);
  built.el.id = 'row-browser-storage';
  built.desc.setAttribute('role', 'status');
  storageLine = built.desc;
  return built.el;
}

/** Selected project's site permissions, saved data and clearing sections. */
function buildProjectPart(box: HTMLElement, advBox: HTMLElement, projectName: string, folder: string, doc: Document, focusBack: () => HTMLElement | undefined): ProjectPart {
  const key = targetOfFolder(folder).key;
  let gone = false;
  const disposers: Array<() => void> = [];
  // Web manages the connected browser. Omit vault and profile sections entirely without unavailable notices and clear remotely.
  // Treat mixed-bridge connected windows the same since enter pins vault access to the connected computer.
  const relayWindow = Boolean(window.lair.browser?.relay) || mixedBridge();

  // Site permissions and actions belong to this project. Final device permissions apply per storage space.
  const origins: OriginsSection = createOriginsSection(folder, key, doc, siteSource(key), true);
  disposers.push(() => origins.dispose());
  const originsSec = section(t('browser.settings.origins.title'));
  originsSec.card.append(origins.el);

  // Logins, two-factor codes, never-save entries and autofill profiles allow only viewing and deletion with manage false.
  const vaultSec = section(t('browser.settings.vault.title'));
  const notice = node('p', 'browser-origins-note');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  const vaultBox = node('div', 'sb-vault');
  const scope = String(++scopeSeq);
  vaultBox.dataset.browserSettingsVault = scope;
  let logins: LoginsPane | null = null;
  let profiles: ProfilesPane | null = null;
  const vault = relayWindow ? undefined : vaultSource(key);
  if (vault) {
    const setNotice = (text: string): void => { notice.textContent = text; notice.hidden = !text; };
    // Share one pending vaultList promise between login and profile components for a single IPC call. Clear on settlement.
    let inFlight: ReturnType<VaultSource['list']> | null = null;
    const shared: VaultSource = {
      ...vault,
      list: () => {
        if (inFlight) return inFlight;
        const run = vault.list();
        inFlight = run;
        const release = (): void => { if (inFlight === run) inFlight = null; };
        run.then(release, release);
        return run;
      },
    };
    logins = createLoginsPane({ source: () => shared, openUrl: () => undefined, copyText, notice: setNotice, fallbackFocus: focusBack, manage: false });
    profiles = createProfilesPane({ source: () => shared, notice: setNotice, manage: false });
    for (const pane of [logins.el, profiles.el]) {
      pane.hidden = false;
      pane.setAttribute('role', 'group');
    }
    vaultBox.append(logins.el, profiles.el);
    const shownLogins = logins;
    const shownProfiles = profiles;
    // Handle context menus only for rows within this section to avoid intercepting vault sheet registrations sharing the selector.
    const unregister = registerContextMenu({
      selector: `[data-browser-settings-vault="${scope}"] .browser-library-row`,
      longPress: true,
      build: element => {
        if (!(element instanceof HTMLElement) || !vaultBox.contains(element)) return null;
        if (element.classList.contains('browser-login-row') || element.classList.contains('browser-never-row')) return shownLogins.menu(element);
        if (element.classList.contains('browser-profile-row')) return shownProfiles.menu(element);
        return null;
      },
    });
    disposers.push(() => { unregister(); closeContextMenuIn(vaultBox); shownLogins.dispose(); shownProfiles.dispose(); });
    logins.load();
    profiles.load();
    vaultSec.card.append(vaultBox, notice);
  } else if (!relayWindow) vaultSec.card.append(emptyRow(t('browser.settings.vault.unavailable')));

  // Clear data
  const clearSec = section(t('browser.settings.clear.title'));
  let dataBusy = false;
  let historyClearButton: HTMLButtonElement | null = null;
  let historyBusy = false;
  const dataButton = button(t('browser.settings.clear.dataButton'), () => {
    if (dataBusy) return;
    dataBusy = true;
    dataButton.disabled = true;
    // On success confirmClearData emits clear. The app vault stays unchanged and the nested device permissions section refreshes itself.
    // Web clears remotely. With web vault access confirmClearData reads the connected computer's mode for wording and expected.
    void confirmClearData({ key, doc, remote: relayWindow, onFail: reason => toast(t('browser.settings.clear.dataFailed', { reason: messageOf(reason) }), 5000) })
      .finally(() => {
        dataBusy = false;
        syncGate();
      });
  });
  /** Centralize read-only web disabling and explanatory tooltips for Clear to avoid conflicting with progress indicators. */
  function syncGate(): void {
    if (gone) return;
    const why = webChangeBlock();
    dataButton.disabled = dataBusy || Boolean(why);
    dataButton.title = why;
    if (historyClearButton) {
      historyClearButton.disabled = historyBusy || Boolean(why);
      historyClearButton.title = why;
    }
  }
  const dataRow = row(t('browser.settings.clear.dataLabel'), t('browser.settings.clear.dataProject'), [dataButton]);
  clearSec.card.append(dataRow.el);

  const historyApi = historySource(key);
  if (historyApi) {
    const rangeSelect = node('select', 'lair-input lair-auto-compact');
    rangeSelect.setAttribute('aria-label', t('browser.history.clearRange'));
    for (const range of PREVIEW_HISTORY_RANGES) {
      const option = node('option', '', t(`browser.history.range.${range}`));
      option.value = range;
      rangeSelect.append(option);
    }
    rangeSelect.value = 'day';
    const whoSelect = node('select', 'lair-input lair-auto-compact');
    whoSelect.setAttribute('aria-label', t('browser.history.clearWho'));
    for (const who of PREVIEW_HISTORY_WHO) {
      const option = node('option', '', t(`browser.history.who.${who}`));
      option.value = who;
      whoSelect.append(option);
    }
    const historyNote = node('p', 'cv-below browser-origins-note');
    historyNote.setAttribute('role', 'status');
    historyNote.hidden = true;
    const showNote = (text: string): void => { if (gone) return; historyNote.textContent = text; historyNote.hidden = !text; };
    const clearButton = button(t('browser.history.clearConfirm'), () => {
      const range = PREVIEW_HISTORY_RANGES.find(each => each === rangeSelect.value);
      const who = PREVIEW_HISTORY_WHO.find(each => each === whoSelect.value);
      if (!range || !who || historyBusy) return;
      // Skip even the confirmation dialog on read-only web.
      const viewOnly = webChangeBlock();
      if (viewOnly) { showNote(viewOnly); return; }
      // Guard against overlap before confirmation. Send no request on cancellation.
      historyBusy = true;
      clearButton.disabled = true;
      void confirmDialog({
        title: t('browser.settings.clear.historyConfirmTitle'),
        body: t('browser.settings.clear.historyConfirmBody', { project: projectName, range: t(`browser.history.range.${range}`), who: t(`browser.history.who.${who}`) }),
        confirmLabel: t('browser.settings.clear.historyConfirm'),
        danger: true,
        defaultCancel: true,
        doc,
      })
        .then(async ok => {
          if (!ok) return;
          // Recheck read-only status immediately before clearing in case it changed during confirmation.
          const late = webChangeBlock();
          if (late) { showNote(late); return; }
          const result = await historyApi.remove({ range, who });
          showNote(result.ok ? t('browser.history.deleted', { n: result.removed }) : historyReasonText(result.reason));
        })
        .catch((reason: unknown) => showNote(t('browser.history.failed', { reason: messageOf(reason) })))
        .finally(() => { historyBusy = false; syncGate(); });
    });
    historyClearButton = clearButton;
    const historyRow = row(t('browser.settings.clear.historyLabel'), t('browser.settings.clear.historyDesc'), [rangeSelect, whoSelect, clearButton]);
    historyRow.el.append(historyNote);
    clearSec.card.append(historyRow.el);
  } else clearSec.card.append(emptyRow(t('browser.settings.clear.historyUnavailable')));

  const part: ProjectPart = {
    key,
    paint(mode) {
      setText(dataRow.desc, t(mode === 'shared' ? 'browser.settings.clear.dataShared' : 'browser.settings.clear.dataProject'));
      syncGate();
    },
    reloadVault() {
      if (gone) return;
      logins?.load();
      profiles?.load();
    },
    ownsVault: source => source instanceof Node && vaultBox.contains(source),
    dispose() {
      if (gone) return;
      gone = true;
      for (const run of disposers) run();
      closeContextMenuIn(box);
      closeContextMenuIn(advBox);
    },
  };
  // Show saved logins and vault above. Collapse site data and history clearing and sites exempt from prompts under Advanced.
  box.replaceChildren(...(relayWindow ? [] : [vaultSec.el]));
  advBox.replaceChildren(clearSec.el, originsSec.el);
  part.paint(storageModeNow());
  origins.load();
  return part;
}

/**
 * For a focused folderless conversation's neutral folder, show no working folder and the conversation title in place of path segments.
 * Detect with isNoFolderPathShape and find the title by matching folderless conversation paths. Call once on entry.
 */
function folderChoiceName(path: string): string {
  if (isNoFolderPathShape(path)) {
    const chat = app.snapshot?.sessions.find(item => item.noFolder === true && item.projectPath === path);
    return chat?.title ? `${commonText('common.noWorkFolder')} · ${chat.title}` : commonText('common.noWorkFolder');
  }
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function enter(): void {
  if (!body) return;
  active = true;
  const mine = ++epoch;
  // Pin vault access to the connected computer while visible in connected windows. No action locally or on web.
  holdHostLibrary(true);
  drawHead();
  // Deduplicate registered projects and the focused folder by key. Browser panels also use folder keys for unregistered folders.
  const choices: ProjectChoice[] = [];
  const addChoice = (name: string, path: string): void => {
    const key = targetOfFolder(path).key;
    if (!choices.some(choice => choice.key === key)) choices.push({ name, path, key });
  };
  for (const project of app.snapshot?.projects ?? []) addChoice(project.name, project.path);
  const pane = focusedPane();
  const focusFolder = pane ? paneFolder(pane) : '';
  const preferred = focusFolder ? targetOfFolder(focusFolder).key : '';
  if (focusFolder && !choices.some(choice => choice.key === preferred)) {
    addChoice(folderChoiceName(focusFolder), focusFolder);
  }
  const first = choices.find(choice => choice.key === preferred) ?? choices[0];

  const projectBox = node('div', 'sb-projects');
  const parts: HTMLElement[] = [];
  const overview = section('');
  let select: HTMLSelectElement | null = null;
  if (first) {
    select = node('select', 'lair-input lair-auto-compact');
    select.setAttribute('aria-label', t('browser.settings.projectAria'));
    for (const choice of choices) {
      const option = node('option', '', choice.name);
      option.value = choice.key;
      select.append(option);
    }
    select.value = first.key;
    const chosen = select;
    chosen.addEventListener('change', () => { if (active && epoch === mine) showProject(chosen.value); });
    overview.card.append(row(t('browser.settings.project'), '', [chosen]).el);
  } else parts.push(node('p', 'browser-origins-note', t('browser.origins.blocked.none')));
  // Keep Advanced collapsed at the bottom and remember expansion in module state across visits. Hide when no project is selected.
  const advanced = node('details', 'sv-more sv-advanced');
  advanced.id = 'adv-browser';
  advanced.open = advancedOpen;
  advanced.hidden = !first;
  advanced.addEventListener('toggle', () => { advancedOpen = advanced.open; });
  const advancedBox = node('div', 'sb-projects');
  const advancedBody = node('div', 'sv-more-body');
  advancedBody.append(advancedBox);
  const summary = node('summary');
  summary.append(node('span', '', t('browser.settings.advanced')), node('span', 'cv-chev'));
  advanced.append(summary, advancedBody);
  overview.card.append(storageRow(mine));
  parts.push(overview.el, projectBox, advanced);
  body.replaceChildren(...parts);

  const showProject = (key: string): void => {
    projectPart?.dispose();
    projectPart = null;
    const choice = choices.find(item => item.key === key);
    if (!choice) { projectBox.replaceChildren(); advancedBox.replaceChildren(); return; }
    projectPart = buildProjectPart(projectBox, advancedBox, choice.name, choice.path, document, () => select ?? undefined);
  };
  if (first) showProject(first.key);

  storageReading = true;
  paintStorage();
  // Refresh only lists affected by each notification.
  // External vault events for the same storage refresh logins and profiles. Storage changes also refresh the mode row.
  // Ignore clear since the vault stays unchanged. Nested device permissions subscribe independently.
  unsubscribe = onBrowserManaged((change, from) => {
    if (!active) return;
    if (change.kind === 'storage') {
      paintStorage();
      projectPart?.reloadVault();
    } else if (change.kind === 'vault' && projectPart && sameStore(change, projectPart.key, storageModeNow()) && !projectPart.ownsVault(from)) {
      projectPart.reloadVault();
    }
  });
  void loadStorageMode().then(() => {
    if (!active || epoch !== mine) return;
    storageReading = false;
    paintStorage();
  });
  // On web, refresh change buttons on read-only transitions and reread storage mode on reconnect. Discard late replies via epoch.
  unsubscribeGate = onInputOpenChange(() => { if (active && epoch === mine) paintStorage(); });
  unsubscribeResync = onWebResync(() => {
    if (!active || epoch !== mine) return;
    void loadStorageMode().then(() => { if (active && epoch === mine) paintStorage(); });
  });
}

function leave(): void {
  if (!active) return;
  active = false;
  epoch += 1;
  holdHostLibrary(false);
  unsubscribe?.();
  unsubscribe = null;
  unsubscribeGate?.();
  unsubscribeGate = null;
  unsubscribeResync?.();
  unsubscribeResync = null;
  projectPart?.dispose();
  projectPart = null;
  storageLine = null;
  storageButton = null;
  storageReading = false;
  if (page) closeContextMenuIn(page);
  body?.replaceChildren();
}

function onShown(): void {
  if (settingsPageNow() !== 'browser') { leave(); return; }
  // Settings invokes this hook on each render. Fetch only on page entry.
  drawHead();
  if (!active) enter();
}

function buildFrame(): void {
  if (!page || body) return;
  const head = node('header', 'sv-page-head');
  headTitle = node('h2', 'sv-page-title');
  headTitle.id = 'sv-h-browser';
  headTitle.tabIndex = -1;
  head.append(headTitle);
  body = node('div', 'sb-body');
  page.append(head, body);
  drawHead();
}

// ---------------------------------------------------------------------------
// General settings row
// ---------------------------------------------------------------------------

let wired = false;
let generalShown = false;
/** Increment on exit or close to discard late replies for the General row. */
let generalEpoch = 0;
let editorRow: HTMLElement | null = null;
let editorSelect: HTMLSelectElement | null = null;

/** Omit the default external editor row in windows without editor lists. */
function buildEditorRow(after: HTMLElement): void {
  if (typeof window.lair?.editors !== 'function') return;
  editorSelect = node('select', 'lair-input lair-auto-compact');
  editorSelect.setAttribute('aria-label', settingsText('settings.editor.aria'));
  const select = editorSelect;
  select.addEventListener('change', () => {
    // Store the selected editor ID under the menu's key. Clear it for unspecified selections.
    try {
      if (select.value) localStorage.setItem(EDITOR_KEY, select.value);
      else localStorage.removeItem(EDITOR_KEY);
    } catch { /* If persistence fails, apply for this run only. */ }
  });
  const built = row(settingsText('settings.editor.label'), '', [select], 'lair-setup-side');
  built.el.id = 'row-external-editor';
  built.el.hidden = true;
  editorRow = built.el;
  after.after(built.el);
}

/** After AI saves the default external editor, update only a visible settings select to the ID or unspecified if absent. Keep the list intact. */
export function syncEditorSelect(editorId: string): void {
  const select = editorSelect;
  if (!select || !editorRow || editorRow.hidden) return;
  select.value = Array.from(select.options).some(option => option.value === editorId) ? editorId : '';
}

/** Run once on display. Listing editors never clears saved values. Show missing choices as unspecified while retaining them. */
function loadEditors(mine: number): void {
  const select = editorSelect;
  const rowEl = editorRow;
  if (!select || !rowEl) return;
  void window.lair.editors().then(list => {
    if (mine !== generalEpoch || !generalShown) return;
    const choices = list.filter(editor => editor.id !== 'reveal');
    if (!choices.length) { rowEl.hidden = true; return; }
    const none = node('option', '', settingsText('settings.editor.none'));
    none.value = '';
    select.replaceChildren(none, ...choices.map(editor => {
      const option = node('option', '', editorLabel(editor));
      option.value = editor.id;
      return option;
    }));
    let saved = '';
    try { saved = localStorage.getItem(EDITOR_KEY) ?? ''; } catch { /* Show unspecified on read failure. */ }
    select.value = choices.some(editor => editor.id === saved) ? saved : '';
    rowEl.hidden = false;
  }, () => {
    if (mine === generalEpoch && generalShown) rowEl.hidden = true;
  });
}

function onGeneralShown(): void {
  if (settingsPageNow() !== 'general') { generalShown = false; generalEpoch += 1; return; }
  if (generalShown) return;
  generalShown = true;
  const mine = ++generalEpoch;
  loadEditors(mine);
}

function wireGeneralRows(): void {
  const suggestRow = document.getElementById('row-suggest');
  if (suggestRow && !document.getElementById('row-external-editor')) buildEditorRow(suggestRow);
}

/** Settings calls once. Register hooks here only once. */
export function wireBrowserSettings(): void {
  if (wired) return;
  wired = true;
  page = document.querySelector<HTMLElement>('#settings-panel .sv-page[data-page="browser"]');
  if (page) buildFrame();
  wireGeneralRows();
  onSettingsShown(() => {
    if (page) onShown();
    onGeneralShown();
  });
  onSettingsClose(() => {
    leave();
    generalShown = false;
    generalEpoch += 1;
  });
}
