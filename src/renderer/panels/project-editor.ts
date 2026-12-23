// Right panel project file editing, including quick editor, path bar, external changes, tab locks and renaming.
import { t as fpText } from '../../shared/i18n/file-preview.js';
import { wireLocal } from '../../shared/i18n/wire.js';
import { type FileTarget, type ProjectTextView } from '../../shared/contracts.js';
import { openChanges } from '../changes.js';
import { drafts, moveDrafts } from '../edit-drafts.js';
import type { MergeHandle } from '../code-view/api.js';
import { loadCodeView, mountProjectEditor, noteProjectFileShown, projectFileMark } from '../files-panel.js';
import { projectOf } from '../projects.js';
import { KEYS } from '../keys.js';
import { remoteGuestWindow } from '../view-only.js';
import { fillGitMark } from '../git-mark.js';
import { closeContextMenuIn } from '../context-menu.js';
import { toast } from '../modals.js';
import { app, backendEpoch, scheduleRender } from '../state.js';
import { basename, messageOf, node } from '../util.js';
import { mdChangesShownFor } from '../md-changes/view.js';
import { preview, openQuietly, type FileTab, MARKDOWN_PREVIEW_MAX, joinFolder, el, renderTabs, closeTab, type TextDoc, textDoc, currentDoc, docBody, showFile, fileInfoChip, versionTarget, rememberDocView, type TextMeta } from './viewer.js';

/** Remove the tab's quick editor. Save the cursor line on the tab for next display and retain edits as a draft. */
export function releaseProjectEditor() {
  const editor = preview.editor;
  const tab = preview.editorTab;
  preview.editor = null;
  preview.editorTab = null;
  if (!editor) return;
  if (tab?.project) {
    tab.project.line = editor.line();
    const selection = editor.selection();
    tab.project.anchor = selection.anchor;
    tab.project.head = selection.head;
  }
  editor.release();
}

function projectEditorSelection(project: NonNullable<FileTab['project']>): { anchor: number; head: number } | undefined {
  if (project.anchor !== undefined && project.head !== undefined) return { anchor: project.anchor, head: project.head };
  return undefined;
}

// Path bar

let statusTimer = 0;

export function setPathStatus(text: string) {
  clearTimeout(statusTimer);
  const status = el('file-pathbar').querySelector<HTMLElement>('.file-path-status');
  if (status) { status.textContent = text; status.title = text; }
}

/** Clear brief status messages such as save confirmation after a delay, restoring modified status if needed. */
function fadePathStatus() {
  const editor = preview.editor;
  statusTimer = window.setTimeout(() => { if (preview.editor === editor) setPathStatus(editor?.dirty() ? fpText('filePreview.status.dirty', { key: KEYS.save }) : ''); }, 2500);
}

/** One-line notice below the path bar for save conflicts, failures or editor limitations. Hide when empty. */
export function setNotice(text: string, error = false) {
  const notice = el('file-notice');
  notice.textContent = text;
  notice.classList.toggle('hidden', !text);
  notice.classList.toggle('is-error', error);
}

// External changes

/** Tab displaying the banner. Close it when rendering another tab or panel. */
let band: { tab: FileTab } | null = null;
/** Inline diff opened from the banner. Hide the editor or preview until returning. */
let bandCompare: { wrap: HTMLElement; handle: MergeHandle; hidden: HTMLElement[] } | null = null;

function closeBandCompare() {
  const open = bandCompare;
  bandCompare = null;
  if (!open) return;
  open.handle.destroy();
  open.wrap.remove();
  for (const element of open.hidden) element.hidden = false;
  const button = el('file-band').querySelector<HTMLButtonElement>('[data-band="compare"]');
  if (button) button.textContent = fpText('filePreview.band.compare');
}

function hideBand() {
  closeBandCompare();
  band = null;
  const box = el('file-band');
  box.replaceChildren();
  box.classList.add('hidden');
}

/** Unsaved text from the active editor if modified, otherwise from the draft. */
function unsavedText(tab: FileTab, abs: string): string | undefined {
  if (preview.editor && preview.editorTab === tab && preview.editor.dirty()) return preview.editor.text();
  return drafts.get(abs)?.text;
}

/** External change banner. fresh is the current externally modified file. Close after selection. */
function showBand(tab: FileTab, fresh: ProjectTextView) {
  hideBand();
  const abs = fresh.abs;
  const button = (label: string, title: string, role: string, primary = false) => {
    const element = node('button', `file-band-btn${primary ? ' primary' : ''}`, label);
    element.type = 'button';
    element.title = title;
    element.dataset.band = role;
    return element;
  };
  const compare = button(fpText('filePreview.band.compare'), fpText('filePreview.band.compareHint'), 'compare');
  const reload = button(fpText('filePreview.band.reload'), fpText('filePreview.band.reloadHint'), 'reload');
  const keep = button(fpText('filePreview.band.keep'), fpText('filePreview.band.keepHint'), 'keep', true);
  compare.addEventListener('click', () => { if (bandCompare) closeBandCompare(); else void openBandCompare(tab, fresh); });
  reload.addEventListener('click', () => {
    hideBand();
    if (preview.editor && preview.editorTab === tab) { preview.editor.discard(); preview.editor = null; preview.editorTab = null; }
    drafts.delete(abs);
    tab.dirty = false;
    renderTabs();
    setPathStatus('');
    quietReload(tab);
  });
  keep.addEventListener('click', () => {
    hideBand();
    if (preview.editor && preview.editorTab === tab) {
      preview.editor.rebase(fresh.version, fresh.text);
      setPathStatus(fpText('filePreview.status.dirtyOverwrite', { key: KEYS.save }));
      return;
    }
    // For a preview selection, rebase the draft version on the current file and redraw with draft text.
    const draft = drafts.get(abs);
    if (draft) drafts.set(abs, { ...draft, version: fresh.version });
    quietReload(tab);
  });
  const box = el('file-band');
  box.replaceChildren(node('span', 'file-band-text', fpText('filePreview.band.text')), compare, reload, keep);
  box.classList.remove('hidden');
  band = { tab };
}

/** Read-only inline comparison with the externally changed file as original and local edits as modified. */
async function openBandCompare(tab: FileTab, fresh: ProjectTextView) {
  const mine = unsavedText(tab, fresh.abs);
  const doc = el('file-preview-content').querySelector<HTMLElement>('.lair-preview-doc');
  if (mine === undefined || !doc) return;
  let api;
  try { api = await loadCodeView(); } catch (reason) { setNotice(fpText('filePreview.band.compareFailed', { reason: messageOf(reason) }), true); return; }
  if (band?.tab !== tab || preview.tabs[preview.active] !== tab || !doc.isConnected || bandCompare) return;
  const wrap = node('div', 'file-band-compare');
  const head = node('div', 'file-band-compare-head');
  const back = node('button', 'file-band-btn', fpText('filePreview.band.backToEdit'));
  back.type = 'button';
  back.addEventListener('click', closeBandCompare);
  head.append(node('span', 'file-band-compare-legend', fpText('filePreview.band.legend')), back);
  const host = node('div', 'file-band-compare-editor');
  wrap.append(head, host);
  const hidden = Array.from(doc.children).filter((child): child is HTMLElement => child instanceof HTMLElement && !child.hidden);
  for (const element of hidden) element.hidden = true;
  doc.append(wrap);
  const handle = api.merge({ parent: host, name: basename(fresh.path), original: fresh.text, current: mine, mode: 'view', dark: document.documentElement.dataset.theme !== 'light',
    blocked: () => null, onBlocked() { /* Read-only */ }, onAccept() { /* Read-only */ }, onReject() { /* Read-only */ }, onDirty() { /* Read-only */ }, onSave() { /* Read-only */ } });
  bandCompare = { wrap, handle, hidden };
  const button = el('file-band').querySelector<HTMLButtonElement>('[data-band="compare"]');
  if (button) button.textContent = fpText('filePreview.band.compareClose');
}

/** Reload silently if unmodified. The tab stores the cursor line. Restore preview scroll and editor focus. */
function quietReload(tab: FileTab, after?: () => void) {
  const body = el('file-panel').querySelector<HTMLElement>('.file-panel-body');
  const top = body?.scrollTop ?? 0;
  const focused = Boolean(preview.editor && preview.editorTab === tab && el('file-panel').contains(document.activeElement));
  openQuietly(() => {
    void showFile(tab).then(() => {
      if (preview.tabs[preview.active] !== tab) return;
      if (body) body.scrollTop = top;
      if (focused) preview.editor?.focus();
      after?.();
    });
  });
}

/** Notice raised while rereading external changes. Clear only this notice when reading succeeds again. */
let externalNotice = '';

/** On a possible visible project file change, reread and act only on a version difference. */
async function checkExternalChange(tab: FileTab) {
  const project = tab.project;
  if (!project || app.panel !== 'file' || preview.tabs[preview.active] !== tab) return;
  const ticket = preview.revision;
  const fail = (text: string, error: boolean) => { externalNotice = text; setNotice(text, error); };
  let fresh: ProjectTextView | undefined;
  try { fresh = (await window.lair.projectFiles({ kind: 'read-text', folder: project.folder, path: project.rel })).text; }
  catch (reason) {
    if (ticket === preview.revision && preview.tabs[preview.active] === tab) fail(fpText('filePreview.band.rereadFailed', { reason: messageOf(reason) }), true);
    return;
  }
  if (ticket !== preview.revision || preview.tabs[preview.active] !== tab) return;
  if (!fresh?.version) {
    // Reload previews for non-text files such as images since they have no local edits.
    if (fresh && unsavedText(tab, fresh.abs) === undefined) { quietReload(tab); return; }
    if (fresh?.reason) fail(wireLocal(fresh.reasonI18n, fresh.reason), false);
    return;
  }
  if (externalNotice && el('file-notice').textContent === externalNotice) setNotice('');
  externalNotice = '';
  const loaded = currentDoc()?.project;
  if (loaded && loaded.version === fresh.version) return;
  if (unsavedText(tab, fresh.abs) !== undefined) showBand(tab, fresh);
  else quietReload(tab);
}

/** Watch only the visible project file. Stop on other tabs or panels and synchronize on each render. */
let watchedFile = '';
export function syncFileWatch() {
  const tab = app.panel === 'file' && !app.backendUnavailable && !app.restarting ? preview.tabs[preview.active] : undefined;
  const project = tab?.project;
  const outside = tab && !project ? outsideTarget(tab) : undefined;
  // Even without project metadata, watch files in registered projects by folder and path. Outside projects use { file } only in local windows.
  const inside = outside ? insideProject(tab!, outside) : undefined;
  const sent = project ? { folder: project.folder, path: project.rel } : inside ?? (outside && !remoteGuestWindow() ? { file: outside } : null);
  const key = sent ? `${backendEpoch()}\0` + ('file' in sent ? `file\0${JSON.stringify(sent.file)}` : `${sent.folder}\0${sent.path}`) : '';
  if (key === watchedFile) return;
  watchedFile = key;
  void window.lair.watchFile(sent).catch(() => false);
}
/** Resolve absolute paths on tabs without project metadata to folder and path inside registered projects, matching adoptProjectTab in viewer.ts. */
function insideProject(tab: FileTab, target: FileTarget): { folder: string; path: string } | undefined {
  const abs = 'workspacePath' in target ? target.workspacePath : tab.path;
  if (!abs) return undefined;
  const found = projectOf(abs);
  if (!found) return undefined;
  const root = found.path.replace(/[\\/]+$/, '');
  const rel = abs.slice(root.length + 1).split(/[\\/]/).join('/');
  return rel ? { folder: found.path, path: rel } : undefined;
}
/** Watch targets for non-project documents (reply paths, output files and working folder files). Exclude attachments, pictures and tool tabs. */
function outsideTarget(tab: FileTab): FileTarget | undefined {
  const target = tab.target;
  return target && ('replyPath' in target || 'resultPath' in target || 'workspacePath' in target) ? target : undefined;
}
/** Check watch eligibility for message selection using the same non-project document test as syncFileWatch. */
export function fileWatched(tab: FileTab): boolean {
  const outside = outsideTarget(tab);
  return Boolean(outside && (insideProject(tab, outside) || !remoteGuestWindow()));
}
/** Forget and disconnect the watcher when the viewer changes ownership or role. */
export function forgetFileWatch() { if (watchedFile) { watchedFile = ''; void window.lair.watchFile(null).catch(() => false); } }

export function copyPath(abs: string) {
  void window.lair.copyText(abs).then(() => toast(fpText('filePreview.path.copied'), 2000), reason => toast(fpText('filePreview.path.copyFailed', { reason: messageOf(reason) })));
}

/** Git badge and comparison targets exist only for project file tabs or files inside registered projects. Exclude unregistered folders. */
function markSite(tab: FileTab): { folder: string; path: string } | undefined {
  if (tab.project) return { folder: tab.project.folder, path: tab.project.rel };
  return tab.target ? insideProject(tab, tab.target) : undefined;
}

/** Breadcrumbs start with the project or version history folder name followed by relative components. Otherwise show the last three path components with a leading ellipsis, or the tab name if pathless. */
function crumbParts(tab: FileTab, abs: string | undefined): string[] {
  if (!abs) return [tab.name];
  const found = projectOf(abs);
  if (found) {
    const root = found.path.replace(/[\\/]+$/, '');
    const rel = abs.slice(root.length + 1).split(/[\\/]/).filter(Boolean);
    return [found.name ?? basename(found.path), ...rel];
  }
  const version = versionTarget(tab);
  if (version) return [basename(version.folder), ...version.rel.split('/').filter(Boolean)];
  const pieces = abs.split(/[\\/]/).filter(Boolean);
  return pieces.length > 3 ? ['…', ...pieces.slice(-3)] : pieces;
}

/** Shared file and text view cleanup before path bar redraw. Close badge menus, remove banners and notices, clear status timers and reset Git colors. */
function resetPathbar(bar: HTMLElement, tab?: FileTab) {
  // Close the badge context menu before redraw to prevent dangling references.
  closeContextMenuIn(bar, '.file-path-source');
  if (band && band.tab !== tab) hideBand();
  setNotice('');
  clearTimeout(statusTimer);
  // Clear old Git colors and strikethrough from the new filename since tabs without a mark skip paintPathMark.
  delete bar.dataset.git;
  delete bar.dataset.gitStrike;
}

/** Build clickable copy buttons when abs exists or static crumbs otherwise. sep separates path components (›) or facts (·). */
function makeCrumbs(parts: string[], abs: string | undefined, title: string, sep: string, facts = false): HTMLElement {
  const crumbs: HTMLElement = abs ? node('button', 'file-path-crumbs') : node('span', 'file-path-crumbs is-static');
  if (facts) crumbs.classList.add('is-facts');
  if (crumbs instanceof HTMLButtonElement) crumbs.type = 'button';
  crumbs.title = title;
  parts.forEach((part, index) => {
    if (index) crumbs.append(node('span', 'file-path-sep', sep));
    crumbs.append(node('span', `file-path-part${index === parts.length - 1 ? ' last' : ''}`, part));
  });
  if (abs) crumbs.addEventListener('click', () => copyPath(abs));
  return crumbs;
}

/**
 * Render non-file text breadcrumbs, spacer, badge and right-hand text. Omit Git, comparison and completion indicators.
 * Join supplied facts with · or the last three path components with › when only path exists. If neither exists the caller supplies source text in parts.
 */
export function renderTextBar(meta: TextMeta, info: HTMLElement | null) {
  const bar = el('file-pathbar');
  resetPathbar(bar);
  const facts = Boolean(meta.parts?.length);
  const pieces = (meta.path ?? '').split(/[\\/]/).filter(Boolean);
  const parts = facts ? meta.parts! : pieces.length > 3 ? ['…', ...pieces.slice(-3)] : pieces;
  // Only path crumbs copy on click. Facts such as model and status are inert. Use the badge menu to copy paths for facts.
  const abs = facts ? undefined : meta.path;
  const title = abs ? fpText('filePreview.path.crumbsHint', { path: abs }) : parts.join(' · ');
  const status = node('span', 'file-path-status', meta.status ?? '');
  const statusTitle = meta.statusTitle ?? meta.status ?? '';
  if (statusTitle) status.title = statusTitle;
  bar.replaceChildren(makeCrumbs(parts, abs, title, facts ? '·' : '›', facts), node('span', 'file-path-fill'), ...(info ? [info] : []), status);
  bar.classList.remove('hidden');
}

/** Render absolute-path copy breadcrumbs, Git badge, comparison, source badge and status. Hide for tool tabs and tabs without file targets. */
export function renderPathbar(tab?: FileTab) {
  const bar = el('file-pathbar');
  resetPathbar(bar, tab);
  if (!tab || tab.tool || (!tab.project && !tab.target && !tab.source)) { bar.replaceChildren(); bar.classList.add('hidden'); return; }
  const abs = tab.project ? joinFolder(tab.project.folder, tab.project.rel) : tab.path;
  const parts = tab.project ? [projectOf(tab.project.folder)?.name ?? basename(tab.project.folder), ...tab.project.rel.split('/')] : crumbParts(tab, abs);
  const crumbs = makeCrumbs(parts, abs, abs ? fpText('filePreview.path.crumbsHint', { path: abs }) : tab.name, '›');
  const mark = node('span', 'file-path-git hidden');
  const compare = node('button', 'file-tab-btn file-path-compare', fpText('filePreview.path.compare'));
  compare.type = 'button';
  compare.hidden = true;
  compare.title = fpText('filePreview.path.compareHint');
  const site = markSite(tab);
  if (site && abs) compare.addEventListener('click', () => { void openChanges(site.folder, compare, abs); });
  const info = fileInfoChip(tab);
  bar.replaceChildren(crumbs, mark, compare, node('span', 'file-path-fill'), ...(info ? [info] : []), node('span', 'file-path-status'));
  bar.classList.remove('hidden');
  if (site) void paintPathMark(tab);
}


/** Refresh the path badge on new tree Git marks only if that project's file tab is visible. */
export function repaintPathMark(folder: string) {
  const tab = app.panel === 'file' ? preview.tabs[preview.active] : undefined;
  if (tab && markSite(tab)?.folder === folder) void paintPathMark(tab);
}

/** Populate the Git badge and comparison for project files or files in registered projects only. Reuse tree marks for five seconds. */
async function paintPathMark(tab: FileTab) {
  const site = markSite(tab);
  if (!site) return;
  const value = await projectFileMark(site.folder, site.path).catch(() => undefined);
  const bar = el('file-pathbar');
  const mark = bar.querySelector<HTMLElement>('.file-path-git');
  const compare = bar.querySelector<HTMLButtonElement>('.file-path-compare');
  if (!mark || !compare || app.panel !== 'file' || preview.tabs[preview.active] !== tab) return;
  // Shared git-mark.ts colors match the text badge and path bar data-git. Strike through the last component for deletions.
  mark.className = `file-path-git git-mark${value ? '' : ' hidden'}`;
  if (value) { fillGitMark(mark, value); bar.dataset.git = value; bar.dataset.gitStrike = value === 'D' ? '1' : ''; mark.dataset.git = value; }
  else { mark.textContent = ''; mark.title = ''; delete bar.dataset.git; delete bar.dataset.gitStrike; delete mark.dataset.git; }
  compare.hidden = !value || value === 'D';
}

// Project text files

/**
 * Read project text files through the editor. Markdown defaults to preview and HTML to canvas. Code opens the quick editor.
 * For unsupported files (over 2 MiB, non-text or links), explain why and return false to fall back to normal preview.
 */
export async function showProjectText(tab: FileTab, ticket: number, quiet: boolean): Promise<boolean> {
  const project = tab.project!;
  const stillCurrent = () => ticket === preview.revision && !app.backendUnavailable
    && preview.active >= 0 && preview.tabs[preview.active] === tab;
  const { text: view } = await window.lair.projectFiles({ kind: 'read-text', folder: project.folder, path: project.rel });
  if (!stillCurrent()) return true;
  if (!view || !view.version) { if (view?.reason) setNotice(wireLocal(view.reasonI18n, view.reason)); return false; }
  const name = basename(project.rel);
  const previousPath = tab.path;
  preview.target = tab.target;
  preview.path = view.abs;
  preview.title = name;
  tab.name = name;
  tab.path = view.abs;
  const twin = preview.tabs.findIndex(other => other !== tab && other.path === view.abs);
  if (twin >= 0) {
    preview.tabs.splice(twin, 1);
    preview.active = preview.tabs.indexOf(tab);
  }
  renderTabs();
  noteProjectFileShown(project.folder, project.rel, project.line);
  const doc = textDoc(ticket, name, view.text);
  doc.project = view;
  if (doc.markdown && view.size > MARKDOWN_PREVIEW_MAX) doc.mode = 'code';
  if ((doc.markdown || doc.html) && tab.mode) doc.mode = tab.mode;
  // Store the actual view after checking size and type so background tab lookups need no extension guesses.
  rememberDocView(tab, doc);
  if (previousPath !== view.abs) tab.canvas = undefined;
  if (!view.editable && view.reason) setNotice(wireLocal(view.reasonI18n, view.reason));
  preview.doc = doc;
  const body = node('div', 'lair-preview-doc');
  body.dataset.role = 'doc-body';
  el('file-preview-content').replaceChildren(body);
  const focus = preview.focusNext === tab && !quiet;
  preview.focusNext = null;
  await renderProjectDoc(doc, body, tab, ticket, focus);
  return true;
}

/** Load the quick editor for code and use the existing viewer for preview or canvas. */
export async function renderProjectDoc(doc: TextDoc, body: HTMLElement, tab: FileTab, ticket: number, focus: boolean) {
  const view = doc.project!;
  const project = tab.project!;
  const current = () => ticket === preview.revision && !app.backendUnavailable && preview.tabs[preview.active] === tab && body.isConnected;
  if (doc.mode === 'code' && !mdChangesShownFor(tab)) {
    const host = node('div', 'file-editor-host');
    body.replaceChildren(host);
    // Restore drafts silently on view changes or returning to a modified tab (dot). Notify only when reopening a closed file.
    const quietDraft = preview.quietDraft || Boolean(tab.dirty);
    preview.quietDraft = false;
    const editor = await mountProjectEditor({
      host, folder: project.folder, view, line: project.line, selection: projectEditorSelection(project), focus, quietDraft,
      // Keep mismatched drafts after background changes or restart and offer a choice in the external change banner.
      onStale: () => { if (current()) showBand(tab, view); },
      alive: () => current() && doc.mode === 'code' && host.isConnected,
      onDirty: dirty => {
        tab.dirty = dirty;
        // Pin temporary tabs on edit.
        if (dirty) tab.temp = false;
        renderTabs();
        setPathStatus(dirty ? fpText('filePreview.status.dirty', { key: KEYS.save }) : '');
      },
      onStatus: (text, tone) => {
        if (tone === 'error' || tone === 'note') { setNotice(text, tone === 'error'); return; }
        setNotice('');
        setPathStatus(text);
        if (tone === 'ok') fadePathStatus();
      },
      onSaved: () => { void paintPathMark(tab); },
    });
    if (!editor) return;
    if (!current() || doc.mode !== 'code') { editor.release(); return; }
    preview.editor = editor;
    preview.editorTab = tab;
    syncEditorLock();
    if (editor.dirty()) setPathStatus(fpText('filePreview.status.dirty', { key: KEYS.save }));
    scheduleRender();
    return;
  }
  if (doc.html && doc.mode === 'canvas' && !tab.canvas && tab.target) {
    const url = await window.lair.fileCanvas(tab.target).catch(() => null);
    if (!current()) return;
    tab.canvas = url ? { url, internet: false, openedAt: Date.now() } : undefined;
  }
  // Preview uses editor draft text if available. Canvas reads the saved file, so warn about drafts.
  const draft = drafts.get(view.abs);
  const drafted = Boolean(draft && draft.version === view.version);
  doc.text = (drafted ? draft!.text : view.text);
  // For mismatched drafts show the current file and offer a choice in the banner.
  if (draft && !drafted) showBand(tab, view);
  if (doc.html && doc.mode === 'canvas' && drafted) setNotice(fpText('filePreview.canvas.draftHidden'));
  body.replaceChildren(...docBody(doc));
  scheduleRender();
}

/** Paths with pending renames. Lock their tab editors as read-only. */
const renameLocks = new Set<{ folder: string; rel: string; dir: boolean }>();

const tabLocked = (tab: FileTab | null) => Boolean(tab?.project && [...renameLocks].some(lock => lock.folder === tab.project!.folder
  && (tab.project!.rel === lock.rel || (lock.dir && tab.project!.rel.startsWith(`${lock.rel}/`)))));

function syncEditorLock() { if (preview.editor) preview.editor.lock(tabLocked(preview.editorTab)); }

/** Check rename locks so edit and save commands on background tabs without editors enforce the same restriction. */
export function projectTabLocked(tab: FileTab): boolean { return tabLocked(tab); }

/** Lock current and newly opened editors for the path and all descendants of a directory during rename. Return an unlock function. */
export function lockProjectTabs(folder: string, rel: string, dir: boolean): () => void {
  const lock = { folder, rel, dir };
  renameLocks.add(lock);
  syncEditorLock();
  return () => { renameLocks.delete(lock); syncEditorLock(); };
}

/** Project file tab IDs matching rel, including all descendants for directories. */
function projectTabsUnder(folder: string, rel: string, dir: boolean): number[] {
  const hits: number[] = [];
  preview.tabs.forEach((tab, index) => {
    const project = tab.project;
    if (project && project.folder === folder && (project.rel === rel || (dir && project.rel.startsWith(`${rel}/`)))) hits.push(index);
  });
  return hits;
}

/** After rename, retarget matching file tabs including directory descendants. Update names, keys and watches and reload the visible tab at its new path. */
export function retargetProjectTabs(folder: string, from: string, to: string, dir: boolean): void {
  const moved: FileTab[] = [];
  // First save visible editor changes under the old draft key, then move the key to the new path. Drafts override disk contents on reload.
  const editorTab = preview.editorTab;
  if (preview.editor && editorTab?.project && projectTabsUnder(folder, from, dir).includes(preview.tabs.indexOf(editorTab))) {
    if (preview.editor.dirty()) preview.quietDraft = true;
    releaseProjectEditor();
  }
  moveDrafts(joinFolder(folder, from), joinFolder(folder, to), dir);
  for (const index of projectTabsUnder(folder, from, dir)) {
    const tab = preview.tabs[index];
    const project = tab.project!;
    const rel = to + project.rel.slice(from.length);
    const abs = joinFolder(folder, rel);
    tab.key = `w:${abs}`;
    tab.target = { workspacePath: abs };
    tab.path = abs;
    tab.name = basename(rel);
    tab.project = { ...project, rel };
    moved.push(tab);
  }
  if (!moved.length) return;
  watchedFile = '';
  renderTabs();
  const shown = app.panel === 'file' ? preview.tabs[preview.active] : undefined;
  if (shown && moved.includes(shown)) quietReload(shown);
  else syncFileWatch();
}

/** After moving to trash, close matching file tabs including directory descendants. */
export function closeProjectTabsUnder(folder: string, rel: string, dir: boolean): void {
  const hits = projectTabsUnder(folder, rel, dir);
  for (const index of hits.reverse()) closeTab(index, false);
}

/** After replace, reload a visible changed file by project-relative path. Reload silently if clean or show a conflict banner if dirty. Read other tabs when opened. */
export function recheckProjectFiles(folder: string, rels: string[]): void {
  const tab = app.panel === 'file' ? preview.tabs[preview.active] : undefined;
  if (tab?.project && tab.project.folder === folder && rels.includes(tab.project.rel)) void checkExternalChange(tab);
}

/** Pending recheck promise and last check time for the visible project text tab. */
let recheckRun: { tab: FileTab; run: Promise<void> } | null = null;
let recheckAt = 0;

/**
 * Recheck an already loaded visible project text tab once on panel return or window visibility. Leave identical versions untouched.
 * Reuse pending checks for the same tab and coalesce calls within one second. Initial opens and tab switches already read the file and skip this check.
 */
export function recheckVisibleFile(): Promise<void> {
  const tab = app.panel === 'file' && !app.backendUnavailable && !app.restarting ? preview.tabs[preview.active] : undefined;
  if (!tab?.project || !currentDoc()?.project) return Promise.resolve();
  if (recheckRun?.tab === tab) return recheckRun.run;
  if (Date.now() - recheckAt < 1000) return Promise.resolve();
  recheckAt = Date.now();
  const run = checkExternalChange(tab).finally(() => { if (recheckRun?.run === run) recheckRun = null; });
  recheckRun = { tab, run };
  return run;
}

/** Register refresh callbacks for other views (shared rules, instructions and memory files) on window return. Return cleanup. */
const returnRechecks = new Set<() => void>();
export function addReturnRecheck(recheck: () => void): () => void {
  returnRechecks.add(recheck);
  return () => { returnRechecks.delete(recheck); };
}

/** Recheck visible text views when the app window (document on web) becomes visible or focused. Return cleanup. */
export function wireReturnWatch(): () => void {
  // Visibility and focus often arrive together. Coalesce returns within one second across all text views.
  let lastBack = 0;
  const back = () => {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - lastBack < 1000) return;
    lastBack = Date.now();
    void recheckVisibleFile();
    for (const recheck of returnRechecks) recheck();
  };
  document.addEventListener('visibilitychange', back);
  window.addEventListener('focus', back);
  return () => { document.removeEventListener('visibilitychange', back); window.removeEventListener('focus', back); };
}

export function wireEditorWatch() {
  // The visible project file may have changed externally.
  window.lair.onFileChanged(path => {
    const tab = app.panel === 'file' ? preview.tabs[preview.active] : undefined;
    if (tab?.project && (tab.path === path || joinFolder(tab.project.folder, tab.project.rel) === path)) void checkExternalChange(tab);
    // Non-project documents normally have no editor or edits. Still avoid overwriting if the editor belongs to this tab.
    else if (tab && !tab.project && tab.path === path && outsideTarget(tab) && !(preview.editor && preview.editorTab === tab)) quietReload(tab, () => { if (preview.target) setNotice(fpText('filePreview.info.changedReloaded')); }); // Only successful reads populate the target. Show only the error if reading fails, for example after deletion.
  });
}
