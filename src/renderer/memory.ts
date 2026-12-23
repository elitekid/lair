// View, edit and forget .md files directly under the automatic memory folder Claude reported for this request.
// Search or filter rows by type. Open files in place and use More or right-click to edit, copy paths or forget. Remove the index entry before deleting and never forget MEMORY.md.
import type { MemoryFileItem, Turn } from '../shared/contracts.js';
import { t } from '../shared/i18n/settings.js';
import { t as commonText } from '../shared/i18n/common.js';
import { confirmDialog, toast } from './modals.js';
import { t as fpText } from '../shared/i18n/file-preview.js';
import { beginTextPanel, dropRuleDraft, focusListSpot, hasRuleDraft, leaveTextDetail, openEditable, repaintTextList, setTextRowMenu, showTextList, textPanelCurrent, textScreen, type PreviewContext, type TextListPage } from './panels.js';
import { panelNav, panelRow, panelRowTitle, panelState } from './panel-kit.js';
import { app, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';

const content = () => document.getElementById('file-preview-content')!;
const joinPath = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, '')}${window.lair.hostPlatform === 'win32' ? '\\' : '/'}${name}`;
const sizeLabel = (size: number) => size < 1024 ? t('settings.memory.bytes', { n: size }) : `${(size / 1024).toFixed(1)}KB`;

function button(label: string, className = 'lair-handoff-open'): HTMLButtonElement {
  const b = node('button', className, label) as HTMLButtonElement;
  b.type = 'button';
  return b;
}

/** Keep query and type filters across panel reopenings until app restart. */
const filter = { query: '', type: '' };

/** Files in the memory folder Claude reported for this request. */
export async function openMemory(sessionId: string, turn: Turn, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting) return;
  const context: PreviewContext = { sessionId, turnId: turn.id, jumpKind: 'attachment', sourceLabel: t('settings.memory.source'), prompt: turn.prompt };
  const ticket = beginTextPanel(t('settings.memory.title'), context, opener, t('settings.memory.loading'));
  await loadMemory(ticket, sessionId, turn, context);
}

/** Load and render in place. On failure show an error and retry in the same panel. */
async function loadMemory(ticket: number, sessionId: string, turn: Turn, context: PreviewContext) {
  try {
    const { folder } = await window.lair.memory({ kind: 'list', sessionId, turnId: turn.id });
    if (!textPanelCurrent(ticket) || !folder) return;
    showTextList(memoryPage(ticket, sessionId, turn, context, folder.dir, folder.exists, folder.files));
  } catch (reason) {
    if (!textPanelCurrent(ticket)) return;
    const failed = panelState({ kind: 'error', title: t('settings.memory.listFailed', { reason: messageOf(reason) }),
      action: { label: commonText('common.retry'), run: () => {
        if (!textPanelCurrent(ticket)) return;
        content().replaceChildren(node('p', 'lair-preview-notice', t('settings.memory.loading')));
        // If removing Retry drops focus to body, Escape stops the request.
        document.getElementById('file-panel-close')?.focus({ preventScroll: true });
        void loadMemory(ticket, sessionId, turn, context);
      } } });
    content().replaceChildren(failed);
    const active = document.activeElement;
    if (!active || active === document.body) failed.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  } finally { scheduleRender(); }
}

function memoryPage(ticket: number, sessionId: string, turn: Turn, context: PreviewContext, dir: string, exists: boolean, initial: MemoryFileItem[]): TextListPage {
  let files = initial;
  let folderExists = exists;
  const detailContext: PreviewContext = { sessionId, turnId: turn.id, jumpKind: 'attachment', sourceLabel: t('settings.memory.fileSource'), prompt: turn.prompt };

  const page: TextListPage = {
    ticket, title: t('settings.memory.title'), context,
    meta: { path: dir, chip: fpText('filePreview.info.memory'), notices: [t('settings.memory.notice')] },
    paint: () => paint(),
    reload: async current => {
      const { folder } = await window.lair.memory({ kind: 'list', sessionId, turnId: turn.id });
      if (!current()) return false;
      if (!folder || JSON.stringify({ exists: folder.exists, files: folder.files }) === JSON.stringify({ exists: folderExists, files })) return false;
      files = folder.files;
      folderExists = folder.exists;
      return true;
    },
  };

  function statusLine(): HTMLElement[] { return page.status ? [node('p', 'lair-rule-status', page.status)] : []; }

  function paint(): HTMLElement[] {
    if (!files.length) {
      return [...statusLine(), panelState({ kind: 'empty', title: folderExists ? t('settings.memory.empty') : t('settings.memory.noFolder') })];
    }
    const types = [...new Set(files.map(file => file.type).filter((type): type is string => Boolean(type)))].sort();
    // With fewer than two types the picker disappears, leaving no way to clear a filter hiding rows.
    if (filter.type && (types.length < 2 || !types.includes(filter.type))) filter.type = '';
    const list = node('ul', 'lair-rules-files');
    // Build filter text once per row and update only hidden on input.
    const entries: Array<{ row: HTMLElement; haystack: string; type: string }> = [];
    for (const file of files) {
      const row = memoryRow(file);
      entries.push({ row, haystack: `${file.name} ${file.type ?? ''} ${file.description ?? ''}`.toLowerCase(), type: file.type ?? '' });
      list.append(row);
    }
    const noMatch = panelState({ kind: 'no-match', title: t('settings.memory.noMatch'), action: { label: commonText('common.clearFilter'), run: () => {
      filter.query = '';
      filter.type = '';
      nav.setQuery('');
      nav.setSeg('');
      apply();
    } } });
    noMatch.hidden = true;
    const apply = () => {
      const query = filter.query.trim().toLowerCase();
      let shown = 0;
      for (const entry of entries) {
        const hide = Boolean(filter.type && entry.type !== filter.type) || Boolean(query && !entry.haystack.includes(query));
        if (entry.row.hidden !== hide) entry.row.hidden = hide;
        if (!hide) shown++;
      }
      noMatch.hidden = shown > 0;
    };
    const nav = panelNav({
      search: { placeholder: t('settings.memory.search'), label: t('settings.memory.searchLabel'), value: filter.query, onInput: query => { filter.query = query; apply(); } },
      ...(types.length >= 2 ? { seg: { label: t('settings.memory.segLabel'), value: filter.type,
        options: [{ value: '', label: t('settings.memory.segAll') }, ...types.map(type => ({ value: type, label: type }))],
        onChange: (value: string) => { filter.type = value; apply(); } } } : {}),
    });
    apply();
    return [nav.el, ...statusLine(), list, noMatch];
  }

  function memoryRow(file: MemoryFileItem): HTMLElement {
    const name = file.name;
    let sub: HTMLElement | undefined;
    if (file.description) {
      sub = node('span', 'lair-memory-desc', file.description);
      sub.title = file.description;
    }
    const row = panelRow({
      tag: 'li', cls: 'lair-rules-file lair-memory-file lair-text-file', key: name,
      title: file.type ? panelRowTitle(node('span', 'lair-rules-kind', file.type), name) : name,
      ...(sub ? { sub } : {}), meta: sizeLabel(file.size),
      ...(hasRuleDraft(joinPath(dir, name)) ? { badges: [node('span', 'lair-rules-draft', t('settings.memory.unsaved'))] } : {}),
      onOpen: () => openMemoryFile(name),
      more: { label: commonText('common.moreActions') },
    });
    row.dataset.name = name;
    setTextRowMenu(row, {
      edit: { label: t('settings.memory.edit'), run: () => openMemoryFile(name, true) },
      path: joinPath(dir, name),
      ...(name !== 'MEMORY.md' ? { forget: { label: t('settings.memory.forget'), run: () => { void forgetFromList(name); } } } : {}),
    });
    return row;
  }

  /** Replace only the body with the rules file editor for one memory file. Offer Forget except for MEMORY.md. */
  function openMemoryFile(name: string, edit = false) {
    const base = { sessionId, turnId: turn.id, name };
    void openEditable(page, name, name, detailContext, {
      engine: 'Claude',
      back: t('settings.memory.title'),
      read: () => window.lair.memory({ ...base, kind: 'read' }).then(result => result.view!),
      write: (version, text) => window.lair.memory({ ...base, kind: 'write', version, text }).then(result => result.save!),
      actions: view => {
        if (name === 'MEMORY.md' || !view.version) return [];
        const forget = button(t('settings.memory.forget'), 'btn btn-ghost lair-memory-forget');
        forget.addEventListener('click', () => { void forgetMemory(name, view.version!, true, forget); });
        return [forget];
      },
      editNotice: t('settings.memory.editNotice'),
      editableLabel: t('settings.memory.editable'),
      infoChip: fpText('filePreview.info.memory'),
    }, edit, t('settings.memory.fileLoading'));
  }

  /** Forget from a row requires a version. Read before confirming and simply open the file if no version is available. */
  async function forgetFromList(name: string) {
    if (app.backendUnavailable || app.restarting) return;
    const screen = textScreen();
    let version: string | undefined;
    try {
      const result = await window.lair.memory({ sessionId, turnId: turn.id, name, kind: 'read' });
      version = result.view?.version;
    } catch (reason) {
      toast(t('settings.memory.forgetFailed', { reason: messageOf(reason) }), 5000);
      return;
    }
    if (!textPanelCurrent(ticket)) return;
    if (!version) {
      if (screen === textScreen()) openMemoryFile(name);
      return;
    }
    await forgetMemory(name, version, false);
  }

  /** After in-app confirmation, remove the index entry and file only if the revision still matches. Reopen changed content without deleting it. */
  async function forgetMemory(name: string, version: string, fromDetail: boolean, opener?: HTMLButtonElement) {
    if (app.backendUnavailable || app.restarting) return;
    if (!await confirmDialog({ title: t('settings.memory.forgetTitle'), body: t('settings.memory.forgetBody', { name }),
      confirmLabel: t('settings.memory.forget'), danger: true })) return;
    if (opener) opener.disabled = true;
    const screen = textScreen();
    try {
      const result = await window.lair.memory({ kind: 'forget', sessionId, turnId: turn.id, name, version });
      if (result.forgot) {
        dropRuleDraft(joinPath(dir, name));
        files = files.filter(file => file.name !== name);
        const status = `${t('settings.memory.forgot', { name })}${result.forgot.indexLines ? t('settings.memory.forgotIndex', { n: result.forgot.indexLines }) : ''}`;
        page.status = status;
        if (!textPanelCurrent(ticket)) return;
        // Avoid navigation if the screen changed before the response. Refresh only this list when current. repaintTextList skips details.
        if (screen !== textScreen()) { repaintTextList(page); return; }
        if (fromDetail) leaveTextDetail(status);
        else {
          repaintTextList(page);
          // If deleting the focused row drops focus to body, Escape stops the request.
          const active = document.activeElement;
          if (!active || active === document.body) focusListSpot();
        }
        return;
      }
      toast(t('settings.memory.changed'), 5000);
      if (screen === textScreen()) openMemoryFile(name);
    } catch (reason) {
      if (opener) opener.disabled = false;
      toast(t('settings.memory.forgetFailed', { reason: messageOf(reason) }), 5000);
    } finally { scheduleRender(); }
  }

  return page;
}
