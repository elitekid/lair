// Dialog for resuming external terminal engine conversations.
// Fetch sources once on open and the list once per engine, source or folder change only. Delegate row events to the list and register context menus once per module.
import { ENGINE_LABELS } from '../shared/contracts.js';
import { ENGINE_IMPORT_ENGINES, type EngineImportEngine, type EngineImportListResult, type EngineImportOpenResult, type EngineImportSourcesResult } from '../shared/engine-import.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t as commonText } from '../shared/i18n/common.js';
import { closeContextMenu, closeContextMenuIn, registerContextMenu, type MenuGroup } from './context-menu.js';
import { copyText } from './context-menu-actions.js';
import { openFrame, type Frame } from './github-issues.js';
import { confirmDialog, toast } from './modals.js';
import { app, newPaneNoFolder, openingDest, openSession, paneDest, paneSession, refreshAllAndWait, type Pane } from './state.js';
import { formatRelativeTime, formatSize, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';

type Source = EngineImportSourcesResult['sources'][number];
type Item = EngineImportListResult['items'][number];

const ENGINES = ENGINE_IMPORT_ENGINES;
const ROW = '[data-eimp-row]';

/** Current dialog. The context menu invokes its open action. */
let active: { frame: Frame; open: (thread: string) => void } | null = null;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Current engine unavailability reason using the same wording as More in new conversations, or undefined when available. */
function engineBlock(engine: EngineImportEngine): string | undefined {
  const info = app.snapshot?.engines[engine];
  if (!info) return convoText('convo.newMenu.checking');
  const reasons: Partial<Record<string, string>> = { missing: convoText('convo.newMenu.missing'), 'login-required': convoText('convo.newMenu.loginRequired'), checking: convoText('convo.newMenu.checking'), 'unsupported-version': convoText('convo.newMenu.unsupportedVersion') };
  return reasons[info.state];
}

function sourceLabel(source: Source): string {
  if (!source.account) return convoText('convo.import.sourceHome');
  return app.snapshot?.engines[source.engine]?.accounts?.find(item => item.id === source.account)?.name ?? source.label;
}

/**
 * Use the opening pane's conversation project folder, new pane destination or current opening location as fallback.
 * Folderless conversations including unsent folderless panes start at the app work root without exposing or scanning the neutral folder. This supports imports without projects.
 * Return empty text for no working folder only when even the app work root is unknown.
 */
function defaultFolder(pane: Pane): string {
  const session = paneSession(pane) ?? terminalSession(pane);
  if (session?.noFolder || (!session && newPaneNoFolder(pane))) return app.snapshot?.workspace.path ?? '';
  return session?.projectPath || paneDest(pane)?.path || openingDest()?.path || '';
}

/** Find the engine terminal conversation summary by ID because paneSession is empty outside conversation panes. */
function terminalSession(pane: Pane) {
  const id = pane.terminal?.sessionId;
  return id ? app.snapshot?.sessions.find(item => item.id === id) ?? null : null;
}

/** Whether the opener has a folderless conversation. Show no working folder when no folder is selected. */
function noFolderPane(pane: Pane): boolean {
  const session = paneSession(pane) ?? terminalSession(pane);
  return session ? session.noFolder === true : newPaneNoFolder(pane);
}

export function openEngineImport(pane: Pane, opener?: HTMLElement): void {
  const frame = openFrame(convoText('convo.import.title'), 'engineImport', opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : document.body), true);
  let sources: Source[] = [];
  let engine: EngineImportEngine | undefined;
  let source = '';
  let folder = defaultFolder(pane);
  const startedNoFolder = noFolderPane(pane);
  let items: Item[] = [];
  let selected = '';
  let sameChecked = false;
  let targetAccount = '';
  let busy = false;
  let token = 0;
  const rows = new Map<string, HTMLElement>();

  const choosers = node('div');
  const folderRow = node('div', 'eimp-folder');
  const list = node('div', 'gh-issue-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', convoText('convo.import.listAria'));
  const bottom = node('div');
  const status = node('p', 'lair-wt-note lair-wt-error');
  status.hidden = true;
  status.setAttribute('role', 'alert');
  const openButton = node('button', 'btn btn-primary', convoText('convo.import.open'));
  openButton.type = 'button';
  openButton.disabled = true;
  frame.buttons.prepend(openButton);
  frame.content.append(choosers, folderRow, list, bottom, status);

  const show = (...nodes: HTMLElement[]) => {
    if (frame.closed()) return;
    // Close menus opened from this list's rows before redrawing.
    closeContextMenuIn(list, ROW);
    list.replaceChildren(...nodes);
  };
  const line = (text: string, error = false) => node('p', `lair-wt-note${error ? ' lair-wt-error' : ''}`, text);
  const fail = (text: string) => { status.textContent = text; status.hidden = !text; };
  const syncLock = () => {
    openButton.disabled = busy || !selected;
    openButton.textContent = convoText(busy ? 'convo.import.opening' : 'convo.import.open');
    list.classList.toggle('is-busy', busy);
  };

  const paintChoosers = () => {
    const kids: HTMLElement[] = [];
    const engines = ENGINES.filter(id => sources.some(item => item.engine === id));
    const engineTabs = node('div', 'sp-seg ux-seg');
    engineTabs.setAttribute('role', 'group');
    engineTabs.setAttribute('aria-label', convoText('convo.import.engineAria'));
    for (const id of engines) {
      const reason = engineBlock(id);
      const tab = node('button', `se-opt${id === engine ? ' active' : ''}`, reason ? `${ENGINE_LABELS[id]} · ${reason}` : ENGINE_LABELS[id]);
      tab.type = 'button';
      tab.dataset.eimpEngine = id;
      tab.setAttribute('aria-pressed', String(id === engine));
      if (reason) { tab.setAttribute('aria-disabled', 'true'); tab.title = reason; }
      engineTabs.append(tab);
    }
    kids.push(engineTabs);
    const mine = sources.filter(item => item.engine === engine);
    if (mine.length > 1) {
      const sourceTabs = node('div', 'sp-seg ux-seg');
      sourceTabs.setAttribute('role', 'group');
      sourceTabs.setAttribute('aria-label', convoText('convo.import.sourceAria'));
      for (const item of mine) {
        const tab = node('button', `se-opt${item.source === source ? ' active' : ''}`, sourceLabel(item));
        tab.type = 'button';
        tab.dataset.eimpSource = item.source;
        tab.setAttribute('aria-pressed', String(item.source === source));
        sourceTabs.append(tab);
      }
      kids.push(sourceTabs);
    }
    choosers.replaceChildren(...kids);
  };

  const paintFolder = () => {
    const path = node('span', 'pr-check-name', folder || (startedNoFolder ? commonText('common.noWorkFolder') : convoText('convo.import.folderNone')));
    path.title = folder;
    const kids: HTMLElement[] = [node('span', 'pr-check-workflow', convoText('convo.import.folder')), path];
    const projects = app.snapshot?.projects ?? [];
    if (projects.length) {
      const pick = node('select', 'lair-wt-input eimp-folder-pick');
      pick.setAttribute('aria-label', convoText('convo.import.folderMenu'));
      pick.append(new Option(convoText('convo.import.folderOther'), ''));
      for (const project of projects) pick.append(new Option(project.name, project.path));
      pick.addEventListener('change', () => {
        const next = pick.value;
        pick.value = '';
        if (!next || next === folder || busy) return;
        folder = next;
        paintFolder();
        void load();
      });
      kids.push(pick);
    }
    folderRow.replaceChildren(...kids);
  };

  const paintBottom = () => {
    const kids: HTMLElement[] = [];
    if (engine === 'grok' || engine === 'agy') {
      kids.push(line(convoText(engine === 'agy' ? 'convo.import.noteAgy' : 'convo.import.noteGrok')));
      const accounts = app.snapshot?.engines[engine]?.accounts ?? [];
      if (accounts.length >= 2) {
        if (!accounts.some(item => item.id === targetAccount)) targetAccount = accounts[0]!.id;
        const pick = node('select', 'lair-wt-input');
        pick.setAttribute('aria-label', convoText('convo.import.targetAccount'));
        for (const account of accounts) pick.append(new Option(account.name, account.id));
        pick.value = targetAccount;
        pick.addEventListener('change', () => { targetAccount = pick.value; });
        kids.push(node('span', 'pr-check-workflow', convoText('convo.import.targetAccount')), pick);
      }
    } else if (engine) {
      kids.push(line(convoText('convo.import.noteFork')));
      // Resume in place is available only for the default configuration folder, excluding additional account sources.
      if (sources.find(item => item.source === source)?.account) { bottom.replaceChildren(...kids); return; }
      const label = node('label', 'lair-merge-method');
      const box = node('input');
      box.type = 'checkbox';
      box.checked = sameChecked;
      box.addEventListener('change', () => { sameChecked = box.checked; });
      label.append(box, node('span', '', convoText('convo.import.same')));
      kids.push(label);
    }
    bottom.replaceChildren(...kids);
  };

  const rowOf = (item: Item): HTMLElement => {
    const title = item.title ? oneLine(item.title) : convoText('convo.import.untitled');
    const row = node('button', 'pr-check gh-issue-row eimp-row');
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');
    row.dataset.eimpRow = '';
    row.dataset.thread = item.thread;
    if (item.path) row.dataset.path = item.path;
    row.title = `${title}\n${item.thread}`;
    const meta = [item.updatedAt ? formatRelativeTime(item.updatedAt) : '', item.size ? formatSize(item.size) : item.messages ? convoText('convo.import.messages', { n: item.messages }) : ''].filter(Boolean).join(' · ');
    row.append(node('span', 'pr-check-name', title));
    if (meta) row.append(node('span', 'pr-check-workflow gh-issue-meta', meta));
    if (item.maybeOpen) {
      const badges = node('span', 'eimp-badges');
      badges.append(node('span', 'pr-check-required', convoText('convo.import.badgeOpen')));
      row.append(badges);
    }
    return row;
  };

  const select = (thread: string, focus = false) => {
    selected = thread;
    for (const [id, row] of rows) {
      row.classList.toggle('is-selected', id === thread);
      row.setAttribute('aria-selected', String(id === thread));
    }
    if (focus) rows.get(thread)?.focus();
    syncLock();
  };

  async function load() {
    const mine = ++token;
    selected = '';
    items = [];
    rows.clear();
    fail('');
    syncLock();
    if (!source || !folder) { show(line(convoText('convo.import.folderNone'))); return; }
    show(line(convoText('convo.import.loading')));
    try {
      const result: EngineImportListResult = await window.lair.request({ kind: 'engine-import-list', source, folder });
      if (frame.closed() || mine !== token) return;
      // Filter out records already linked to Lair conversations without changing the backend response.
      items = result.items.filter(item => !item.boundSessionId);
      const hidden = result.items.length - items.length;
      const notes = hidden > 0 ? [line(convoText('convo.import.hiddenBound', { n: hidden }))] : [];
      if (!items.length) { show(...notes, line(convoText('convo.import.empty'))); return; }
      const nodes = items.map(item => { const row = rowOf(item); rows.set(item.thread, row); return row; });
      show(...notes, ...nodes);
    } catch (reason) {
      if (frame.closed() || mine !== token) return;
      show(line(convoText('convo.import.readFail', { reason: oneLine(messageOf(reason)) }), true));
    }
  }

  const chooseEngine = (next: EngineImportEngine) => {
    if (busy || next === engine || engineBlock(next)) return;
    engine = next;
    targetAccount = '';
    source = sources.find(item => item.engine === next)?.source ?? '';
    sameChecked = false;
    paintChoosers();
    paintBottom();
    void load();
  };
  const chooseSource = (next: string) => {
    if (busy || next === source) return;
    source = next;
    sameChecked = false;
    paintChoosers();
    paintBottom();
    void load();
  };

  async function openThread(thread: string) {
    const item = items.find(entry => entry.thread === thread);
    if (busy || !item || !engine) return;
    if (!inputOpen()) { toast(inputBlockReason()); return; }
    const goTo = (sessionId: string) => {
      frame.close();
      closeContextMenu();
      openSession(sessionId, app.panes.includes(pane) ? pane : undefined, 'human');
    };
    const mode = sameChecked && engine !== 'grok' && engine !== 'agy' ? 'same' : 'fork';
    if (mode === 'same' && !await confirmDialog({ title: convoText('convo.import.sameTitle'), body: convoText('convo.import.sameBody'), confirmLabel: convoText('convo.import.sameConfirm') })) return;
    if (frame.closed()) return;
    busy = true;
    fail('');
    syncLock();
    try {
      const result: EngineImportOpenResult = await window.lair.request({ kind: 'engine-import-open', source, folder, thread, mode, ...((engine === 'grok' || engine === 'agy') && targetAccount ? { targetAccount } : {}) });
      await refreshAllAndWait();
      if (frame.closed()) return;
      goTo(result.sessionId);
      if (result.existing) toast(convoText('convo.import.existing'));
    } catch (reason) {
      if (!frame.closed()) fail(convoText('convo.import.openFail', { reason: oneLine(messageOf(reason)) }));
    } finally {
      busy = false;
      if (!frame.closed()) syncLock();
    }
  }

  // Delegate engine and source selection, row selection, double-click, arrows and Enter
  choosers.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    const engineTab = target?.closest<HTMLElement>('[data-eimp-engine]');
    if (engineTab) { chooseEngine(engineTab.dataset.eimpEngine as EngineImportEngine); return; }
    const sourceTab = target?.closest<HTMLElement>('[data-eimp-source]');
    if (sourceTab) chooseSource(sourceTab.dataset.eimpSource!);
  });
  const threadOf = (event: Event) => (event.target instanceof Element ? event.target.closest<HTMLElement>(ROW) : null)?.dataset.thread;
  list.addEventListener('click', event => { const thread = threadOf(event); if (thread) select(thread); });
  list.addEventListener('dblclick', event => { const thread = threadOf(event); if (thread) void openThread(thread); });
  list.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      const thread = threadOf(event);
      if (!thread) return;
      event.preventDefault();
      select(thread);
      void openThread(thread);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!items.length) return;
      event.preventDefault();
      const at = items.findIndex(entry => entry.thread === selected);
      const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
      select(items[next]!.thread, true);
    }
  });
  openButton.addEventListener('click', () => { if (selected) void openThread(selected); });

  const mine = { frame, open: (thread: string) => { select(thread); void openThread(thread); } };
  active = mine;
  // Release references and close menus when the overlay leaves body via Close, Escape or another dialog.
  const closeWatch = new MutationObserver(() => {
    if (!frame.closed()) return;
    closeWatch.disconnect();
    if (active === mine) active = null;
    closeContextMenuIn(list, ROW);
  });
  closeWatch.observe(document.body, { childList: true });
  paintFolder();
  paintBottom();
  syncLock();
  show(line(convoText('convo.import.loading')));
  void (async () => {
    try {
      const result: EngineImportSourcesResult = await window.lair.request({ kind: 'engine-import-sources' });
      if (frame.closed()) return;
      sources = result.sources;
      const first = ENGINES.find(id => sources.some(item => item.engine === id) && !engineBlock(id)) ?? ENGINES.find(id => sources.some(item => item.engine === id));
      if (!first) { show(line(convoText('convo.import.noSources'))); return; }
      engine = first;
      source = sources.find(item => item.engine === first)?.source ?? '';
      paintChoosers();
      paintBottom();
      await load();
    } catch (reason) {
      if (!frame.closed()) show(line(convoText('convo.import.sourcesFail', { reason: oneLine(messageOf(reason)) }), true));
    }
  })();
}

// Register row context menus once at module scope. Read only row data attributes synchronously.
registerContextMenu({
  selector: ROW,
  build: (el): MenuGroup[] | null => {
    const row = el as HTMLElement;
    const thread = row.dataset.thread;
    const current = active;
    if (!thread || !current || current.frame.closed()) return null;
    const path = row.dataset.path;
    return [[
      { label: convoText('convo.import.menuOpen'), run: () => { if (!current.frame.closed()) current.open(thread); } },
      { label: convoText('convo.import.menuCopyThread'), run: () => copyText(thread) },
      { label: convoText('convo.import.menuCopyPath'), disabled: path ? undefined : convoText('convo.import.menuNoPath'), run: () => { if (path) copyText(path); } },
    ]];
  },
});
