// Right panel viewer, tabs, layout, saving copies and panel closure. This module owns preview state.
// Only editing and text panel modules consume it. The panels.ts entry point does not export it.
import { asyncReplyDisplay } from '../../shared/async-reply.js';
import { t as fpText } from '../../shared/i18n/file-preview.js';
import { canSaveTarget, imageDisplayUrl, makeImageOpenable, openViewer, viewerCopy } from '../image-gallery.js';
import { type DocKindView, type DocLocView, type DocTarget, type FileTarget, type ProjectTextView } from '../../shared/contracts.js';
import { fileKind } from '../../shared/file-types.js';
import { DESKTOP_CANVAS_SANDBOX } from '../../shared/desktop-canvas.js';
import { abandonChangesPanel, changesOpenFromMemo, changesPanelMemo, openChanges, showEditorMenu, type ChangesViewMemo } from '../changes.js';
import { attachWorkspacePath, focusComposer } from '../composer.js';
import { abandonFilesPanel, noteProjectFileShown, openFiles, openSearch, type ProjectEditor } from '../files-panel.js';
import type { ToolKind } from '../project-panel.js';
import { openGit } from '../git-panel.js';
import { t as panesText } from '../../shared/i18n/panes.js';
import { insideFolder, projectOf } from '../projects.js';
import { abandonBrowserPanel, browserSurface, openBrowser, pinned, relayoutBrowser, schedule as scheduleBrowser, unpinTab } from '../browser-panel.js';
import { abandonScriptsPanel, openScripts } from '../scripts-panel.js';
import { abandonSourcesPanel, openSources, renderDocKind } from '../sources.js';
import { jumpToTurn, renderFileLibrary } from '../file-library.js';
import { renderWorkMaterials } from '../work-materials.js';
import { computerName, wireConnectedName } from '../first-run.js';
import { icon } from '../icon-render.js';
import { KEYS } from '../keys.js';
import { uiLanguage, uiLocale, type UiLanguage } from '../../shared/i18n/core.js';
import { fileNoteText } from '../backend-text.js';
import { t as shellText } from '../../shared/i18n/shell.js';
import { toast } from '../modals.js';
import { closeContextMenuIn, type MenuItem } from '../context-menu.js';
import { t as resultText } from '../../shared/i18n/result.js';
import { t as contextText } from '../../shared/i18n/context-menu.js';
import { remoteGuestWindow } from '../view-only.js';
import { hostSupports } from '../host-features.js';
import { GUEST_FEATURE_OTHER_FOLDER } from '../../remote/shared.js';
import { highlightCode, markdownBlocks, renderMarkdown } from '../markdown.js';
import { wireLocal } from '../../shared/i18n/wire.js';
import { createBusyGroup } from '../busy.js';
import { app, focusedPane, isTemporarySession, leavingPanel, openSession, paneFolder, paneSession, peekPane, refreshPane, scheduleRender, sessionExists, setRightPanel, type FilePanelMemory } from '../state.js';
import { basename, messageOf, node } from '../util.js';
import { afterPanelLayoutSync, restoreRightSplitWidth, scheduleWidthSeparatorSync } from '../right-split.js';
import { composingKey, noteOpener } from '../right-panels.js';
import { renderSettingsView, settingsOpen } from '../settings-view.js';
import { releaseProjectEditor, setPathStatus, setNotice, fileWatched, syncFileWatch, recheckVisibleFile, forgetFileWatch, copyPath, renderPathbar, renderTextBar, showProjectText, renderProjectDoc, projectTabLocked } from './project-editor.js';
import { openPopover, type PopoverHandle } from '../popover.js';
import { ruleCurrent, ruleMayEdit, activeRule, reloadRuleFile } from './text-panels.js';
import { renderSettings, syncUpdateDot } from './settings.js';
import { syncViewerOpenButtons, wireViewerOpenButtons } from './viewer-open-buttons.js';
import { browserItem, openHtmlInBrowser } from '../file-open-actions.js';
import { mdChangesBody, mdChangesShownFor, pruneMdChanges, syncMdChanges, mountMdChangesButton, type MdChangesHint } from '../md-changes/view.js';
import { versionFolder } from '../version-folder.js';
import { noteFavoriteOpened } from '../file-favorite-cache.js';

export interface PreviewContext {
  /** History folder and relative path for Markdown change markers outside project tabs, such as conversation result cards. */
  history?: { folder: string; rel: string };
  sessionId?: string;
  turnId?: string;
  jumpKind?: 'attachment' | 'result';
  sourceLabel: string;
  /** Cache localized sources in both languages. Display the current translation when available and fall back to sourceLabel for older entries. */
  sourceI18n?: Record<UiLanguage, string>;
  /** Associated project when viewing project instructions. */
  projectId?: string;
  /** Attachment storage mode. Suppress external change notices for copy mode. */
  sourceMode?: 'reference' | 'copy';
  prompt?: string;
  /** Filename to locate and highlight within the destination message. */
  fileName?: string;
  showFollowUp?: boolean;
  /** Preview opened from work materials. Keep materials open when jumping to a message on wide screens. */
  origin?: 'materials';
  /** Extra buttons below the source row, such as reattaching or showing in the library. */
  actions?: { label: string; labelI18n?: Record<UiLanguage, string>; run: () => void; when?: () => boolean }[];
}

/** Return localized sourceLabel and bilingual sourceI18n together. build receives the language and uses t.in(language, …). */
export function sourceBoth(build: (language: UiLanguage) => string): Pick<PreviewContext, 'sourceLabel' | 'sourceI18n'> {
  return { sourceLabel: build(uiLanguage()), sourceI18n: { ko: build('ko'), en: build('en') } };
}

/** Extra preview source buttons and visibility conditions. Reevaluate on every render. */
const previewActionWhen = new WeakMap<HTMLElement, () => boolean>();

/** Single open file information popover. Press the chip again to close. onClose clears content and indicators. */
let fileInfoOpen: { handle: PopoverHandle; chip: HTMLElement; content: HTMLElement } | null = null;

/** Path row metadata for non-file text views supplied via setTextMeta by delegation, rules, memory and summary windows. */
export interface TextMeta {
  /** Persistent left facts joined by middle dots. Fall back to the last three path segments, then source text. */
  parts?: string[];
  /** Right-side text truncated in narrow spaces. */
  status?: string;
  /** Right-side tooltip defaults to full status. */
  statusTitle?: string;
  /** Chip label defaults to Info. */
  chip?: string;
  /** Popover text following the source and original request. */
  lines?: string[];
  /** Popover guidance. */
  notices?: string[];
  /** Actual path enabling breadcrumb click-to-copy and Copy Path in the chip menu. */
  path?: string;
  /** Single header icon. */
  action?: { icon: string; label: string; run: () => void };
}

/** Current text view path metadata for the chip menu. Clear on opening a file tab or new text view. */
let textMeta: TextMeta | undefined;
/** Text view header icon action. Hide the icon if absent. */
let textActionRun: (() => void) | undefined;

function syncPreviewActions(): void {
  // Scan only extra buttons in the open information popover. No work while closed.
  if (fileInfoOpen) syncActionsIn(fileInfoOpen.content);
}

function syncActionsIn(host: HTMLElement): void {
  for (const button of Array.from(host.querySelectorAll<HTMLElement>('.lair-file-preview-action'))) {
    const when = previewActionWhen.get(button);
    if (!when) continue;
    let show = true;
    try { show = when(); } catch { show = false; }
    button.hidden = !show;
    button.classList.toggle('hidden', !show);
  }
}

export const preview = {
  revision: 0,
  target: undefined as FileTarget | undefined,
  context: undefined as PreviewContext | undefined,
  path: '',
  opener: null as HTMLElement | null,
  exportJob: null as { target: FileTarget; revision: number } | null,
  exportFailed: false,
  title: '',
  doc: undefined as TextDoc | undefined,
  /** Open viewer file tabs and active index. Non-file text views use an empty list and -1. */
  tabs: [] as FileTab[],
  active: -1,
  /** Quick editor embedded in a project text file's code view and its owning tab. */
  editor: null as ProjectEditor | null,
  editorTab: null as FileTab | null,
  /** Suppress the next editor's restoration notice for drafts retained during view changes. */
  quietDraft: false,
  /** Focus the editor when opening at a line from search or terminal paths. Tab switches restore the line without focusing. */
  focusNext: null as FileTab | null,
  /** File tab index to return to after closing temporary text views such as handoffs or summaries. Active -1 indicates text view. */
  textReturn: undefined as number | undefined,
};

/** Keep focus unchanged while restoring panels on workspace switches or restart. */
export let quietOpen = false;
export function openQuietly<T>(run: () => T): T {
  // Nested calls such as reopening tool tabs during restoration must preserve the outer setting.
  const before = quietOpen;
  quietOpen = true;
  try { return run(); } finally { quietOpen = before; }
}

/** Equal keys identify the same viewer file. Also merge tabs with matching real paths after reading. */
export interface FileTab {
  /** Tool tabs lack file targets. */
  key: string; target?: FileTarget; context?: PreviewContext; name: string; path?: string; mode?: TextDoc['mode'];
  /** Whether preview reported a file outside the working folder, controlling More and Save Copy visibility. */
  outside?: boolean;
  /** The file is gone and only its folder is listed, so file actions are not offered. */
  gone?: boolean;
  /** Playback position of a video in seconds, kept while the tab is open. */
  mediaAt?: number;
  /** File size in bytes for the information popover. Exclude from saved tab state. */
  size?: number;
  /** HTML canvas URL and internet access last only while the tab remains open. */
  canvas?: { url: string; internet: boolean; openedAt: number };
  /** Reapply a temporarily parked tab's internet access once when fetching a fresh canvas URL. Never persist it. */
  restoreInternet?: boolean;
  /** Project file tab with registered folder, relative path and cursor line and selection to restore. */
  project?: { folder: string; rel: string; line?: number; anchor?: number; head?: number };
  /** Evidence source position such as PDF page, paragraph, sheet range or line. Reuse only on tab reopen within this app run. */
  focus?: DocLocView;
  /** Read project material tabs by project and material IDs without file targets. */
  source?: { projectId: string; sourceId: string; kind: DocKindView };
  /** Reuse italic temporary tabs on the next temporary open. Editing or double-clicking pins them. */
  temp?: boolean;
  /** Show a dot in place of close for modified text. */
  dirty?: boolean;
  /**
   * Actual and supported text document views after size and format checks, updated on view changes. Background editor-state queries avoid extension guesses.
   * Absent for non-text documents. Include in viewerMemo so restored background tabs also avoid extension guesses.
   */
  docView?: { mode: TextDoc['mode']; modes: TextDoc['mode'][] };
  /**
   * One project tool tab per folder for changes, files, search or scripts. Changes retains the top file (absolute focus path), scope, current turn,
   * view type (list, baseline or branch comparison), worktree state and comparison branch ID.
   */
  tool?: { folder: string; kind: ToolKind; focus?: string } & ChangesViewMemo;
}

/** Open these project file types as previews. Read others as text under the existing quick editor rules. */
const PROJECT_PREVIEW_KINDS = new Set(['image', 'video', 'audio']);
const PROJECT_PREVIEW_EXT = /\.(pdf|docx?|xlsx?|pptx?|hwpx?|zip|dmg|exe)$/i;
/** Open larger Markdown files in code view first. */
export const MARKDOWN_PREVIEW_MAX = 600 * 1024;
const toolLabelOf = (kind: ToolKind): string => kind === 'git' ? panesText('panes.projectTab.git') : fpText(`filePreview.tool.${kind}` as const);
const projectOpensAsText = (rel: string) => !PROJECT_PREVIEW_KINDS.has(fileKind(basename(rel))) && !PROJECT_PREVIEW_EXT.test(rel);

export function joinFolder(folder: string, rel: string): string {
  const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${separator}${rel.split('/').join(separator)}`;
}

/**
 * Upgrade older working-folder tabs labeled as project files to project file tabs.
 * Leave files outside registered projects unchanged.
 */
function adoptProjectTab(tab: FileTab): FileTab {
  // Convert older per-folder changes tabs to the single git key.
  if (tab.tool && (tab.tool.kind as string) === 'changes') return { ...tab, key: 'git', name: toolLabelOf('git'), tool: { ...tab.tool, kind: 'git' } };
  if (tab.project || tab.tool || !tab.target || !('workspacePath' in tab.target) || tab.context?.sourceLabel !== fpText('filePreview.legacy.projectFile')) return tab;
  const abs = tab.target.workspacePath;
  const project = projectOf(abs);
  const root = project?.path.replace(/[\\/]+$/, '') ?? '';
  const rel = project ? abs.slice(root.length + 1).split(/[\\/]/).join('/') : '';
  if (!project || !rel) return tab;
  const { context: _dropped, ...rest } = tab;
  return { ...rest, project: { folder: project.path, rel } };
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function targetKey(target: FileTarget): string {
  if ('workspacePath' in target) return `w:${target.workspacePath}`;
  if ('projectId' in target) return `s:${target.projectId}:${target.sourceId}`;
  if ('attachmentId' in target) return `a:${target.sessionId}:${target.attachmentId}`;
  if ('generatedPath' in target) return `g:${target.sessionId}:${target.turnId}:${target.generatedPath}`;
  if ('replyImage' in target) return `i:${target.sessionId}:${target.turnId}:${target.replyImage}`;
  if ('replyPath' in target) return `p:${target.sessionId}:${target.turnId}:${target.delegationId ? `${target.delegationId}:` : ''}${target.replyPath}${target.entries ? `\u001f${target.entries.join('/')}` : ''}`;
  return `r:${target.sessionId}:${target.turnId}:${target.resultPath}`;
}

/** Viewer tabs have a name and a close button. Use a button for keyboard access to the name. */
export function renderTabs(title?: string) {
  const strip = el('file-tabs');
  // Show the project-panel.ts header tool strip only for active tools and omit the duplicate tool tab then.
  const toolHost = document.getElementById('file-tool-tabs');
  if (toolHost) {
    // Git embeds its bar in the body, so hide the previous folder's bar. Omit a duplicate only for a sole tool tab since multiple tabs need individual close buttons and menus.
    const show = preview.active >= 0 && !!preview.tabs[preview.active]?.tool && preview.tabs[preview.active].tool!.kind !== 'git' && toolHost.childElementCount > 0;
    if (toolHost.hidden === show) toolHost.hidden = !show;
    el('file-panel').classList.toggle('has-tool-tabs', show && preview.tabs.length === 1);
  }
  // Close this strip's tab context menu before changing the DOM so it cannot reference a removed tab.
  closeContextMenuIn(strip, '.file-tab');
  // Restore strip focus to the active tab after redraws, including name updates when reading finishes.
  const hadFocus = strip.contains(document.activeElement);
  if (preview.active < 0) {
    const tab = node('div', 'file-tab active');
    tab.append(node('span', 'file-tab-name', title ?? preview.title ?? fpText('filePreview.title')));
    strip.replaceChildren(tab);
    // A single title resets horizontal scrolling. Clear scroll history to reposition when file tabs return.
    tabScrollSig = '';
    return;
  }
  if (!preview.tabs.length) {
    const tab = node('div', 'file-tab active');
    tab.append(node('span', 'file-tab-name', title ?? fpText('filePreview.title')));
    strip.replaceChildren(tab);
    // A single title resets horizontal scrolling. Clear scroll history to reposition when file tabs return.
    tabScrollSig = '';
    return;
  }
  strip.replaceChildren(...preview.tabs.map((file, index) => {
    const label = file.tool ? toolLabel(file) : file.name;
    const tab = node('div', `file-tab${index === preview.active ? ' active' : ''}${file.temp ? ' is-temp' : ''}${file.dirty ? ' is-dirty' : ''}${file.tool ? ' is-tool' : ''}`);
    // Index used by the single document context menu handler in context-menu-panels.ts.
    tab.dataset.tabIndex = String(index);
    const name = node('button', 'file-tab-name', label);
    name.type = 'button';
    name.title = file.tool ? `${toolLabelOf(file.tool.kind)} · ${file.tool.folder}`
      : file.project ? `${file.path ?? file.project.rel}${file.temp ? fpText('filePreview.tab.tempHint') : ''}` : file.name;
    name.setAttribute('aria-current', String(index === preview.active));
    name.addEventListener('click', () => switchTab(index));
    // Double-click a temporary tab name to pin it.
    if (file.temp) name.addEventListener('dblclick', () => pinTab(index));
    const close = node('button', 'file-tab-close');
    // Include a dot for modified tabs. CSS controls visibility and draws a fixed 7px circle independent of the icon set.
    close.innerHTML = icon('x', 11) + (file.dirty ? '<span class="file-tab-dot" aria-hidden="true"></span>' : '');
    close.type = 'button';
    close.title = file.dirty ? fpText('filePreview.tab.closeDirty', { key: KEYS.closeTab }) : fpText('filePreview.tab.close', { key: KEYS.closeTab });
    close.setAttribute('aria-label', fpText('filePreview.tab.closeAria', { name: label }));
    close.addEventListener('click', event => { event.stopPropagation(); closeTab(index); });
    tab.append(name, close);
    return tab;
  }));
  // Skip scrolling when the active ID, tab names and count match the last render.
  const scrollSig = `${preview.tabs[preview.active]?.key ?? ''}\u0001${preview.tabs.map(file => (file.tool ? toolLabel(file) : file.name)).join('\u0001')}`;
  if (scrollSig !== tabScrollSig) { tabScrollSig = scrollSig; scheduleActiveTabScroll(); }
  if (hadFocus) focusActiveTab();
}

/** Active ID and names at the last scheduled scroll. Clear when the panel becomes visible again. */
let tabScrollSig = '';
let tabScrollFrame = 0;

/** Coalesce active tab scrolling into the next frame. Recheck visibility and the current tab then and skip fully visible tabs. */
function scheduleActiveTabScroll() {
  watchTabStrip();
  if (tabScrollFrame) return;
  tabScrollFrame = requestAnimationFrame(() => {
    tabScrollFrame = 0;
    tabRevealAt = performance.now();
    revealActiveTab();
  });
}

function revealActiveTab() {
  const panel = el('file-panel');
  if (app.panel !== 'file' || panel.classList.contains('hidden')) { tabScrollSig = ''; return; }
  const strip = el('file-tabs');
  const tab = strip.querySelector<HTMLElement>('.file-tab.active');
  if (!tab) return;
  const outer = strip.getBoundingClientRect();
  const inner = tab.getBoundingClientRect();
  if (!(inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom)) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  // The scroll listener treats offsets from this position as manual scrolling.
  tabRevealLeft = strip.scrollLeft;
}

/**
 * Late header buttons can shrink the strip and obscure the active tab. For width changes within one second of scrolling, restore visibility
 * in this post-layout callback. Preserve manual positions on later window or panel resizes.
 */
let tabStripObserver: ResizeObserver | undefined;
let tabStripWidth = 0;
let tabRevealAt = -Infinity;
let tabRevealLeft = 0;
function watchTabStrip() {
  if (tabStripObserver || typeof ResizeObserver === 'undefined') return;
  // Even immediately after scrolling, respect manual strip scrolling on subsequent width changes.
  const strip = el('file-tabs');
  strip.addEventListener('scroll', () => { if (Math.abs(strip.scrollLeft - tabRevealLeft) > 1) tabRevealAt = -Infinity; }, { passive: true });
  tabStripObserver = new ResizeObserver(entries => {
    const width = Math.round(entries[entries.length - 1]?.contentRect.width ?? 0);
    if (!width || width === tabStripWidth) return;
    tabStripWidth = width;
    if (performance.now() - tabRevealAt < 1000) revealActiveTab();
  });
  tabStripObserver.observe(strip);
}

function focusActiveTab() {
  if (el('file-panel').classList.contains('has-tool-tabs')) {
    document.querySelector<HTMLElement>('#file-tool-tabs .project-tab.active')?.focus({ preventScroll: true });
    return;
  }
  el('file-tabs').querySelectorAll<HTMLElement>('.file-tab-name')[preview.active]?.focus({ preventScroll: true });
}

/** Append folder names when tools from multiple folders appear together. */
function toolLabel(tab: FileTab): string {
  const tool = tab.tool!;
  const folders = new Set(preview.tabs.filter(other => other.tool).map(other => other.tool!.folder));
  return folders.size > 1 ? `${toolLabelOf(tool.kind)} · ${basename(tool.folder)}` : toolLabelOf(tool.kind);
}

function pinTab(index: number) {
  const tab = preview.tabs[index];
  if (!tab?.temp) return;
  tab.temp = false;
  renderTabs();
}

/** Before leaving Git, record changes scope, current turn and top file on the tab for restoration. */
function rememberToolFocus() {
  const tab = preview.tabs[preview.active];
  if (tab?.tool?.kind !== 'git') return;
  const memo = changesPanelMemo();
  if (memo?.folder !== tab.tool.folder) return;
  tab.tool.focus = memo.focus;
  tab.tool.scope = memo.scope;
  tab.tool.turn = memo.turn;
  tab.tool.view = memo.view;
  tab.tool.last = memo.last;
  tab.tool.compare = memo.compare;
  tab.tool.versionsFile = memo.versionsFile;
}

/** Keep focus in place when focusTab is false for shortcuts outside the viewer. */
function switchTab(index: number, focusTab = true) {
  if (index === preview.active || !preview.tabs[index]) { if (focusTab) focusActiveTab(); return; }
  rememberToolFocus();
  preview.active = index;
  renderTabs();
  if (focusTab) focusActiveTab();
  void showFile(preview.tabs[index]);
}

/** Closing the active tab selects its successor or else predecessor. Closing background tabs preserves the current file. Close the viewer after the last tab. */
export function closeTab(index: number, focusTab = true) {
  if (!preview.tabs[index]) return;
  const wasActive = index === preview.active;
  preview.tabs.splice(index, 1);
  if (!preview.tabs.length) { closePreview(focusTab, 'close'); return; }
  if (wasActive) preview.active = Math.min(index, preview.tabs.length - 1);
  else if (index < preview.active) preview.active -= 1;
  renderTabs();
  if (focusTab) focusActiveTab();
  if (wasActive) void showFile(preview.tabs[preview.active]);
}

/**
 * Command-W closes the active tab or the viewer for non-file text.
 * Move focus only if previously inside the viewer.
 */
export function closeViewerTab() {
  const inside = el('file-panel').contains(document.activeElement);
  if (preview.tabs[preview.active]) closeTab(preview.active, inside);
  else closePreview(inside, 'close');
}

/** Next and previous wrap at the ends. Handle only with at least two tabs. */
export function stepViewerTab(delta: 1 | -1): boolean {
  const count = preview.tabs.length;
  if (!previewOpen() || count < 2 || !preview.tabs[preview.active]) return false;
  switchTab((preview.active + delta + count) % count, el('file-panel').contains(document.activeElement));
  return true;
}

/**
 * File tab metadata for context-menu-panels.ts from memory only, without IPC or list scans.
 * file exists only for project files or real paths outside the working folder with More visible.
 */
export interface ViewerTabInfo {
  /** Stable tab key for lookup if indices shift after opening the menu. */
  key: string;
  active: boolean;
  count: number;
  /** Available only on the active file tab when the header Save Copy button (Download on web) is visible and enabled. */
  save?: { busy: boolean };
  /** Temporary tab eligible for Pin Tab. */
  temp?: true;
  /** File tab name for the shared Copy Name action. Absent on tool and text views. */
  name?: string;
  /** Conversation files use the same jumpToMessage action as the source row and information popover. */
  jump?: () => void;
  /** Active tab has an attached writable editor with unsaved changes for the Save action. */
  editorSave?: true;
  file?: {
    folder: string;
    path: string;
    /** Value copied by Copy Path, matching More. */
    abs: string;
    source: 'files' | 'path';
    /** Preview target for opening HTML in a new web tab. For project tabs without one, use the working folder path from openProjectFile. */
    target?: FileTarget;
    line: () => number | undefined;
    /** Only project files support attaching to conversations. Empty text means no blocking reason. */
    attach?: { block: string; busy: boolean };
  };
}

function viewerInfoOf(tab: FileTab | undefined): ViewerTabInfo | null {
  if (!tab) return null;
  const info: ViewerTabInfo = { key: tab.key, active: preview.tabs[preview.active] === tab, count: preview.tabs.length };
  if (tab.temp) info.temp = true;
  if (tab.tool || tab.source) return info;
  info.name = tab.name;
  const context = tab.context;
  if (canJumpToMessage(context)) info.jump = () => jumpToMessage(context);
  const project = tab.project;
  if (info.active && preview.editor && preview.editorTab === tab && preview.editor.writable() && preview.editor.dirty()) info.editorSave = true;
  if (info.active && preview.target && !project && !tab.gone) info.save = { busy: saveBlocked() };
  if (project) {
    info.file = {
      folder: project.folder,
      path: project.rel,
      abs: joinFolder(project.folder, project.rel),
      source: 'files',
      target: tab.target ?? { workspacePath: joinFolder(project.folder, project.rel) },
      line: () => (preview.tabs[preview.active] === tab ? preview.editor?.line() ?? project.line : project.line),
      attach: { block: attachBlockReason(project), busy: app.backendUnavailable || app.restarting },
    };
  } else if (outsideMoreShown(tab) && tab.path) {
    info.file = { folder: '', path: tab.path, abs: tab.path, source: 'path', target: tab.target, line: () => undefined };
  }
  return info;
}

/** Tab at index in the strip or null. */
export function viewerTabInfo(index: number): ViewerTabInfo | null {
  return app.panel === 'file' ? viewerInfoOf(preview.tabs[index]) : null;
}

/** Active file tab for the preview body menu. Null for text views or no tabs. */
export function shownViewerInfo(): ViewerTabInfo | null {
  return app.panel === 'file' && preview.active >= 0 ? viewerInfoOf(preview.tabs[preview.active]) : null;
}

/** Open file view count for AI commands checking for tab loss before switching panels. */
export function viewerTabCount(): number { return preview.tabs.length; }

/** File view entry for AI commands. label uses the working-folder-relative project path or otherwise the tab name. */
export interface ViewerTabRow { key: string; kind: 'file' | 'tool' | 'source' | 'preview'; label: string; active: boolean; dirty: boolean; temp: boolean }

const kindOfTab = (tab: FileTab): ViewerTabRow['kind'] => (tab.tool ? 'tool' : tab.source ? 'source' : tab.project ? 'file' : 'preview');
const labelOfTab = (tab: FileTab): string => (tab.tool ? toolLabel(tab) : tab.project?.rel ?? tab.path ?? tab.name);

/** File view tabs from memory only. */
export function viewerTabRows(): ViewerTabRow[] {
  return preview.tabs.map((tab, index) => ({
    key: tab.key,
    kind: kindOfTab(tab),
    label: labelOfTab(tab),
    active: index === preview.active,
    dirty: tab.dirty === true,
    temp: tab.temp === true,
  }));
}

/** In-memory file view entry for the editor-state AI command. Non-text documents have empty modes. */
export interface ActiveEditorRow {
  key: string; kind: ViewerTabRow['kind']; label: string; folder?: string; mode: TextDoc['mode']; modes: TextDoc['mode'][]; temp: boolean; dirty: boolean;
  /** Whether this tab is in front. Background tabs always have null editors and keep unsaved text only in drafts. */
  active: boolean;
  /** Project relative path and absolute draft key. Use the real path after reading or join folder and path beforehand. */
  rel?: string; abs?: string;
  /** Editing locked during rename. */
  locked: boolean;
  /** Code editor attached to this tab. Null outside code view or for another tab's editor. */
  editor: ProjectEditor | null;
}

function editorRowOf(tab: FileTab, active: boolean): ActiveEditorRow {
  const doc = active ? currentDoc() : undefined;
  // Background tabs use recorded docView. Only unread tabs such as restored background tabs infer textDoc as showProjectText does.
  const guess = !active && !tab.docView && tab.project && projectOpensAsText(tab.project.rel) ? textDoc(-1, tab.name, '') : undefined;
  if (guess && (guess.markdown || guess.html) && tab.mode) guess.mode = tab.mode;
  const known = doc ? { mode: doc.mode, modes: docModesOf(doc) } : !active && tab.docView ? tab.docView : guess ? { mode: guess.mode, modes: docModesOf(guess) } : undefined;
  const project = tab.project;
  return {
    key: tab.key, kind: kindOfTab(tab), label: labelOfTab(tab), ...(project ? { folder: project.folder, rel: project.rel, abs: tab.path ?? joinFolder(project.folder, project.rel) } : {}),
    mode: known?.mode ?? 'code', modes: known ? [...known.modes] : [], temp: tab.temp === true, dirty: tab.dirty === true,
    active, locked: projectTabLocked(tab),
    editor: active && preview.editor && preview.editorTab === tab ? preview.editor : null,
  };
}

export function activeEditorRow(): ActiveEditorRow | null {
  const tab = preview.tabs[preview.active];
  return tab ? editorRowOf(tab, true) : null;
}

/** Find a foreground or background file view by key or return null. */
export function editorRowByKey(key: string): ActiveEditorRow | null {
  const index = preview.tabs.findIndex(tab => tab.key === key);
  return index >= 0 ? editorRowOf(preview.tabs[index], index === preview.active) : null;
}

/**
 * After a command edits or saves a background draft, locate by key and update its dirty dot. Edits pin temporary tabs like manual changes.
 * Redraw only for actual dirty or temporary flag changes since redraw closes open tab menus.
 */
export function noteDraftTab(key: string, dirty: boolean): void {
  const tab = preview.tabs.find(item => item.key === key);
  if (!tab) return;
  const unpin = dirty && tab.temp === true;
  if ((tab.dirty === true) === dirty && !unpin) return;
  tab.dirty = dirty;
  if (unpin) tab.temp = false;
  renderTabs();
}

/** The viewer-tab-pin AI command looks up by key and pins temporary tabs like manual pinTab. */
export function pinViewerTabByKey(key: string): 'pinned' | 'already' | 'missing' {
  const index = preview.tabs.findIndex(tab => tab.key === key);
  if (index < 0) return 'missing';
  if (!preview.tabs[index].temp) return 'already';
  pinTab(index);
  return 'pinned';
}

/** Menu Save calls the same save as Mod-S only for a matching active key with an attached writable dirty editor. */
export function saveActiveEditorFor(key: string): boolean {
  const tab = preview.tabs[preview.active];
  const editor = preview.editor;
  if (!tab || tab.key !== key || !editor || preview.editorTab !== tab || !editor.writable() || !editor.dirty()) return false;
  editor.save();
  return true;
}

/** Use closeTab like the close button. Look up by key because indices may shift after menu opening. */
export function closeViewerTabByKey(key: string): void {
  const index = preview.tabs.findIndex(tab => tab.key === key);
  if (index >= 0) closeTab(index);
}

/** Keep keepKey and close others sequentially via closeTab, only to its right for after. Activate it first to avoid intermediate reads. */
export function closeViewerTabsAround(keepKey: string, mode: 'others' | 'after'): void {
  const anchor = preview.tabs.findIndex(tab => tab.key === keepKey);
  if (anchor < 0) return;
  const doomed = preview.tabs.filter((_tab, index) => (mode === 'others' ? index !== anchor : index > anchor));
  if (!doomed.length) return;
  if (doomed.includes(preview.tabs[preview.active])) switchTab(anchor, false);
  for (const tab of doomed) {
    const index = preview.tabs.indexOf(tab);
    if (index >= 0) closeTab(index, false);
  }
}

/** Attach this project file to the focused conversation. Active tabs use attachShownFile like the button. */
export async function attachViewerTabByKey(key: string): Promise<void> {
  const tab = preview.tabs.find(item => item.key === key);
  if (!tab) return;
  if (tab === preview.tabs[preview.active]) { await attachShownFile(); return; }
  const project = tab.project;
  if (!project || attachBlockReason(project) || app.backendUnavailable || app.restarting) return;
  const ok = await attachWorkspacePath(focusedPane(), joinFolder(project.folder, project.rel));
  if (ok) focusComposer();
  scheduleRender();
}

/** Non-file text views show only a title in the strip and retain background file tabs until closed. */
export function showTextTitle(title: string) {
  textBack = undefined;
  releaseProjectEditor();
  // Clear the previous tab's path row since all file tabs have one and text views lack file paths.
  renderPathbar(undefined);
  textMeta = undefined;
  textActionRun = undefined;
  if (preview.active >= 0) preview.textReturn = preview.active;
  preview.active = -1;
  preview.title = title;
  renderTabs(title);
}

/** Return to the list within the same text view only for a matching revision. */
let textBack: { ticket: number; run: () => void } | undefined;
export function setTextBack(run?: () => void) { textBack = run ? { ticket: preview.revision, run } : undefined; }

/** Close temporary text and return to the retained file tab. Return false without a destination. */
function restoreFromTextOverlay(): boolean {
  textBack = undefined;
  if (preview.active >= 0 || !preview.tabs.length) return false;
  preview.active = Math.min(preview.textReturn ?? 0, preview.tabs.length - 1);
  preview.textReturn = undefined;
  preview.title = '';
  preview.target = undefined;
  preview.context = undefined;
  preview.path = '';
  preview.exportFailed = false;
  const tab = preview.tabs[preview.active];
  renderTabs();
  renderPathbar(tab);
  void showFile(tab);
  scheduleRender();
  return true;
}

/** Check whether a text view such as handoff, summary, rules or instructions is opening or still matches the panel ID. False for foreground files. A single view needs no workspace check. */
export function textPanelCurrent(ticket: number): boolean {
  return ticket === preview.revision && !app.backendUnavailable && preview.active < 0;
}

/** Check the foreground tool or file tab ID for changes, files, search, scripts or viewer files. False in text view. Ignore workspace identity. */
export function toolPanelCurrent(ticket: number): boolean {
  return ticket === preview.revision && !app.backendUnavailable && preview.active >= 0;
}

/** Viewer text file valid only while its ID matches the current preview. */
export interface TextDoc {
  revision: number; text: string; markdown: boolean; language?: string; mode: 'preview' | 'code' | 'canvas';
  /** Switch HTML between canvas and code. */
  html: boolean;
  /** Code view guidance for HTML whose text could not load, for example above 2 MiB. */
  notice?: string;
  /** For HTML over 2 MiB, use the large text viewer reading around the target line without loading all text. */
  large?: { target: FileTarget; focus?: DocLocView; drawn?: Promise<unknown> };
  /** Project text read for editing. Code view uses the quick editor. */
  project?: ProjectTextView;
}

// Map extensions to highlighting languages using the file library table
// plus alternate extensions supported by the highlighter. Leave unknown extensions uncolored without guessing.
const CODE_LANGUAGES: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  py: 'python', java: 'java', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', swift: 'swift', kt: 'kotlin', kts: 'kotlin',
  c: 'c', cpp: 'cpp', cc: 'cpp', h: 'cpp', hpp: 'cpp', cs: 'csharp', sql: 'sql', lua: 'lua', pl: 'perl', r: 'r',
  json: 'json', jsonl: 'json', ndjson: 'json', css: 'css', scss: 'scss', less: 'less',
  html: 'html', htm: 'html', xml: 'xml', svg: 'xml', sh: 'bash', bash: 'bash', zsh: 'bash',
  yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', mdx: 'markdown',
  diff: 'diff', patch: 'diff', graphql: 'graphql', gql: 'graphql', mk: 'makefile',
};
// Skip highlighting longer text since each token creates a DOM element and large files can freeze the UI.
const HIGHLIGHT_MAX_CHARS = 500_000;

export function textDoc(revision: number, name: string, text: string): TextDoc {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot > 0 ? lower.slice(dot + 1) : '';
  const markdown = ext === 'md' || ext === 'markdown';
  const html = ext === 'html' || ext === 'htm';
  // Recognize extensionless Makefiles by name.
  const language = markdown ? undefined : ext ? CODE_LANGUAGES[ext] : lower === 'makefile' ? 'makefile' : undefined;
  return { revision, text, markdown, html, language, mode: markdown ? 'preview' : html ? 'canvas' : 'code' };
}

export function currentDoc(): TextDoc | undefined {
  return preview.doc?.revision === preview.revision ? preview.doc : undefined;
}

/** Text body switches Markdown between rendered and source views and highlights code by extension. */
export function docBody(doc: TextDoc): HTMLElement[] {
  if (doc.html && doc.mode === 'canvas') return canvasBody();
  if (doc.large) {
    const view = node('div');
    doc.large.drawn = renderDocKind('text-large', doc.large.target, view, doc.large.focus, () => preview.revision === doc.revision);
    return [view];
  }
  if (doc.notice) return [node('p', 'lair-preview-notice', doc.notice)];
  if (doc.markdown && doc.mode === 'preview') {
    const marked = mdChangesBody(doc.text, preview.tabs[preview.active], 'md');
    if (marked) return marked;
    // Reuse the reply renderer. Raw HTML stays literal, images show descriptions and links never navigate the app window.
    const view = node('div', 'lair-preview-markdown');
    view.innerHTML = renderMarkdown(doc.text);
    return [view];
  }
  const marked = mdChangesBody(doc.text, preview.tabs[preview.active], 'code');
  if (marked) return marked;
  const language = doc.markdown ? 'markdown' : doc.language;
  const colored = Boolean(language) && doc.text.length <= HIGHLIGHT_MAX_CHARS;
  // Wrap plain text and Markdown source. Scroll code horizontally.
  const pre = node('pre', `file-code-content${doc.markdown || !language ? ' is-wrapped' : ''}`);
  const code = node('code', colored ? `hljs language-${language}` : 'hljs');
  if (colored) code.innerHTML = highlightCode(doc.text, language!);
  else code.textContent = doc.text;
  pre.append(code);
  return language && !colored ? [node('p', 'lair-preview-notice', fpText('filePreview.largeNoColor')), pre] : [pre];
}

/** Refresh web canvas URLs after four minutes before the five-minute remote grant expires. Other URLs never expire. */
function staleWebCanvas(canvas: { url: string; openedAt: number }): boolean {
  return /^(?:https?:\/\/[^/]+)?\/lair\/web\/grant\//.test(canvas.url) && Date.now() - canvas.openedAt >= 4 * 60_000;
}

/**
 * Grant allow-same-origin only to canvases isolated from the workspace origin (desktop lair-canvas: or a dedicated web origin).
 * Never grant it to workspace-origin URLs since the canvas could manipulate the workspace directly.
 */
function canvasSandbox(url: string): string {
  if (url.startsWith('lair-canvas://')) return DESKTOP_CANVAS_SANDBOX;
  let origin = '';
  try { origin = /^https?:\/\//.test(url) ? new URL(url).origin : ''; } catch { origin = ''; }
  return origin && origin !== location.origin ? DESKTOP_CANVAS_SANDBOX : 'allow-scripts allow-forms';
}

const refreshingCanvas = new Set<FileTab>();

/** Renew expiring canvas URLs, restore internet access if enabled and redraw the frame if visible. */
async function refreshCanvas(tab: FileTab, internet: boolean) {
  if (refreshingCanvas.has(tab)) return;
  if (!tab.target) return;
  refreshingCanvas.add(tab);
  try {
    // Restored tabs reuse fresh URLs from file opening and reapply internet access. Renew only near expiry.
    const fresh = tab.canvas && !staleWebCanvas(tab.canvas) ? tab.canvas : null;
    const url = fresh ? fresh.url : await window.lair.fileCanvas(tab.target).catch(() => null);
    tab.canvas = url ? { url, internet: false, openedAt: fresh?.openedAt ?? Date.now() } : undefined;
    if (url && internet) {
      if (await window.lair.setCanvasInternet(url, true).catch(() => false)) tab.canvas!.internet = true;
      else toast(fpText('filePreview.canvas.setFailed'));
    }
  } finally {
    refreshingCanvas.delete(tab);
    tab.restoreInternet = undefined;
  }
  const doc = currentDoc();
  if (preview.tabs[preview.active] !== tab || !doc?.html || doc.mode !== 'canvas') return;
  el('file-preview-content').querySelector('[data-role="doc-body"]')?.replaceChildren(...docBody(doc));
}

/**
 * Show isolation, internet status and toggle controls in one row above the HTML canvas frame.
 * Allow only scripts and forms in the frame. Deny popups, top navigation, downloads and dialogs.
 * Grant same-origin only for desktop canvas URLs isolated from the app. When web canvas URLs share the workspace origin,
 * granting it would let viewed HTML control the workspace.
 */
function canvasBody(): HTMLElement[] {
  const tab = preview.tabs[preview.active];
  const canvas = tab?.canvas;
  if (!canvas) return [node('p', 'lair-preview-notice', fpText('filePreview.canvas.openFailed'))];
  // For restored parked tabs, wait for internet enablement before creating the frame through refreshCanvas.
  if (tab.restoreInternet || staleWebCanvas(canvas)) { void refreshCanvas(tab, tab.restoreInternet || canvas.internet); return []; }
  const bar = node('div', 'lair-canvas-bar');
  const toggle = node('button', `file-tab-btn lair-canvas-internet${canvas.internet ? ' active' : ''}`, fpText('filePreview.canvas.internet'));
  toggle.type = 'button';
  toggle.setAttribute('aria-pressed', String(canvas.internet));
  toggle.title = fpText(canvas.internet ? 'filePreview.canvas.internetOffHint' : 'filePreview.canvas.internetOnHint');
  toggle.addEventListener('click', () => void setCanvasInternet(tab, !canvas.internet));
  bar.append(node('span', 'lair-canvas-note', fpText(canvas.internet ? 'filePreview.canvas.on' : 'filePreview.canvas.off')), toggle);
  const frame = node('iframe', 'lair-preview-canvas');
  frame.setAttribute('sandbox', canvasSandbox(canvas.url));
  frame.referrerPolicy = 'no-referrer';
  frame.title = fpText('filePreview.canvas.frameTitle', { name: tab.name });
  frame.src = canvas.url;
  return [bar, frame];
}

/** Change internet access in the main process and reload the frame under the new rules. */
async function setCanvasInternet(tab: FileTab, on: boolean) {
  const canvas = tab.canvas;
  if (!canvas) return;
  if (staleWebCanvas(canvas)) { await refreshCanvas(tab, on); return; }
  const done = await window.lair.setCanvasInternet(canvas.url, on).catch(() => false);
  if (!done) { toast(fpText('filePreview.canvas.setFailed')); return; }
  canvas.internet = on;
  const doc = currentDoc();
  if (preview.tabs[preview.active] !== tab || !doc?.html || doc.mode !== 'canvas') return;
  el('file-preview-content').querySelector('[data-role="doc-body"]')?.replaceChildren(...docBody(doc));
}

/** The canvas-internet-off command only disables access for that canvas tab. Only the user button can enable it. */
export async function turnCanvasInternetOff(key: string): Promise<'off' | 'already' | 'missing' | 'failed'> {
  const tab = preview.tabs.find(item => item.key === key);
  if (!tab?.canvas) return 'missing';
  if (!tab.canvas.internet) return 'already';
  await setCanvasInternet(tab, false);
  return tab.canvas && !tab.canvas.internet ? 'off' : 'failed';
}


/** For change highlighting body updates in project code view, tear down and redraw the editor as in setDocMode. */
function rerenderDocBody(): void {
  const doc = currentDoc();
  if (!doc) return;
  const body = el('file-preview-content').querySelector<HTMLElement>('[data-role="doc-body"]');
  if (!body) return;
  const shown = preview.tabs[preview.active];
  if (doc.mode === 'code' && doc.project && shown?.project) {
    // Rebuild only on transitions (enabling with an editor or disabling without one). Otherwise update only the body from doc.text.
    const on = mdChangesShownFor(shown);
    const attached = !!preview.editor && preview.editorTab === shown;
    // When disabled with an editor already present, leave it in control instead of overwriting it with standard code view.
    if (attached && !on) return;
    if ((attached && on) || (!preview.editor && !on)) {
      if (preview.editor) { releaseProjectEditor(); preview.quietDraft = true; }
      void renderProjectDoc(doc, body, shown, preview.revision, false);
      return;
    }
  }
  body.replaceChildren(...docBody(doc));
}

/** Switch Markdown between preview and code and HTML between code and canvas. Reset to the document start. */
function setDocMode(mode: TextDoc['mode']): Promise<void> {
  const doc = currentDoc();
  if (!doc || !docModesOf(doc).includes(mode) || doc.mode === mode) return Promise.resolve();
  const shown = preview.tabs[preview.active];
  if (doc.project && shown?.project) {
    // Keep edits as a draft on leaving the editor, preview that draft and silently restore it on returning to code.
    if (preview.editor) { releaseProjectEditor(); preview.quietDraft = true; }
    setPathStatus('');
    doc.mode = mode;
    shown.mode = mode;
    rememberDocView(shown, doc);
    const body = el('file-preview-content').querySelector<HTMLElement>('[data-role="doc-body"]');
    // Return a promise resolving on editor attachment for editor-mode AI commands. Manual buttons discard it with void.
    const rendering = body ? renderProjectDoc(doc, body, shown, preview.revision, false) : Promise.resolve();
    el('file-panel').querySelector('.file-panel-body')?.scrollTo({ top: 0 });
    scheduleRender();
    return rendering;
  }
  doc.mode = mode;
  // Preserve view selection across tab switches.
  const tab = preview.tabs[preview.active];
  if (tab) { tab.mode = mode; rememberDocView(tab, doc); }
  el('file-preview-content').querySelector('[data-role="doc-body"]')?.replaceChildren(...docBody(doc));
  el('file-panel').querySelector('.file-panel-body')?.scrollTo({ top: 0 });
  scheduleRender();
  return Promise.resolve();
}

/** Match setDocMode support for Markdown preview and code, HTML code and canvas, and code alone otherwise. */
const docModesOf = (doc: TextDoc): TextDoc['mode'][] => (doc.markdown ? ['preview', 'code'] : doc.html ? ['code', 'canvas'] : ['code']);

/** Record actual and supported text views on the tab after rendering or switching for background queries. */
export function rememberDocView(tab: FileTab, doc: TextDoc): void {
  tab.docView = { mode: doc.mode, modes: docModesOf(doc) };
}

/** The editor-mode AI command changes the active document view and waits for editor attachment. */
export async function setActiveDocMode(mode: TextDoc['mode']): Promise<'ok' | 'same' | 'unavailable' | 'none'> {
  const doc = currentDoc();
  if (!doc || !preview.tabs[preview.active]) return 'none';
  if (!docModesOf(doc).includes(mode)) return 'unavailable';
  if (doc.mode === mode) return 'same';
  await setDocMode(mode);
  return 'ok';
}

// Enlargement is transient. updateWorkspaceSplit clears it on app.panel mismatch. File panels share this flag and path.
let rightFocus: 'browser' | 'file' | null = null;

/** Pending browser enlargement while Linux relayoutBrowser snapshots the view. Keep old rightFocus to prevent premature layout changes on redraw. */
let browserWanted: boolean | null = null;

export function browserEnlarged(): boolean { return browserWanted ?? rightFocus === 'browser'; }

/** File panel enlargement determines tab and body menu labels. */
export function fileFocused(): boolean { return rightFocus === 'file'; }

/** Toggle enlargement through refreshRightFocus only. Enable only for a foreground file panel. */
export function toggleFileFocus() {
  const next = rightFocus === 'file' ? null : app.panel === 'file' ? 'file' : null;
  if (next === rightFocus) return;
  rightFocus = next;
  refreshRightFocus();
}

/** Match #browser-panel-focus. Set browser when enabling and clear only browser enlargement when disabling, preserving file enlargement. */
export function setBrowserEnlarged(large: boolean) {
  if (large === browserEnlarged()) return;
  // While layout is pending, update only the requested value. Apply the latest to avoid overlapping relayouts hiding each other's views.
  const waiting = browserWanted !== null;
  browserWanted = large;
  if (waiting) return;
  // AI queries via browserEnlarged() see changes immediately. Update rightFocus and layout after snapshotting the visible page.
  // Skip enabling if panels changed meanwhile to preserve file enlargement and avoid restoring closed panels.
  let ran = false;
  const apply = () => {
    ran = true;
    const next = browserWanted;
    browserWanted = null;
    if (next === null || next === (rightFocus === 'browser') || (next && app.panel !== 'browser')) return;
    rightFocus = next ? 'browser' : null;
    refreshRightFocus();
  };
  // Clear pending state on completion even if layout fails before change so buttons and AI commands remain usable.
  // If change already ran, leave later clicks to their own relayout.
  const settle = () => {
    if (!ran) apply();
  };
  try {
    void relayoutBrowser(apply).catch(() => undefined).finally(settle);
  } catch {
    settle();
  }
}

function syncBrowserFocusButton() {
  const large = rightFocus === 'browser';
  // Skip identical writes since even those trigger invalidation and node replacement.
  const focus = el('browser-panel-focus');
  const focusState = large ? 'large' : 'normal';
  if (focus.dataset.state !== focusState) {
    focus.dataset.state = focusState;
    focus.innerHTML = icon(large ? 'corners-in' : 'corners-out', 16);
  }
  const focusLabel = panesText(large ? 'panes.rightSplit.back' : 'panes.rightSplit.focus');
  if (focus.getAttribute('aria-label') !== focusLabel) focus.setAttribute('aria-label', focusLabel);
  const focusTitle = panesText(large ? 'panes.rightSplit.backHint' : 'panes.rightSplit.focusHint');
  if (focus.title !== focusTitle) focus.title = focusTitle;
}

/** Update #file-panel-focus header icons only on state changes. Share tooltip and accessible label keys with the browser button. */
function syncFileFocusButton() {
  const focus = el('file-panel-focus');
  const large = rightFocus === 'file';
  const state = large ? 'large' : 'normal';
  if (focus.dataset.state !== state) {
    focus.dataset.state = state;
    focus.innerHTML = icon(large ? 'corners-in' : 'corners-out', 16);
  }
  const title = panesText(large ? 'panes.rightSplit.backHint' : 'panes.rightSplit.focusHint');
  if (focus.title !== title) focus.title = title;
  if (focus.getAttribute('aria-label') !== title) focus.setAttribute('aria-label', title);
}

/** After toggling, refresh the display tree and native view positions as in setPanel. Preserve app.tree, focus, drafts and saved widths. */
function refreshRightFocus() {
  updateWorkspaceSplit();
  scheduleRender();
  afterPanelLayoutSync();
}

export function updateWorkspaceSplit() {
  const open = app.panel !== null;
  const browser = app.panel === 'browser';
  // Closing or switching panels ends enlargement and hides the browser view. If a separate window renders the browser,
  // abandonBrowserPanel clears only app panel guidance and preserves browser state, conversation tracking and separate rendering.
  if (!browser) abandonBrowserPanel();
  if (rightFocus !== null && rightFocus !== app.panel) rightFocus = null;
  const browserLarge = rightFocus === 'browser';
  const fileLarge = rightFocus === 'file';
  // Enlargement leaves split off #workspace to preserve pane width and display tree. Library and materials stay docked. Files float only when enlarged.
  const floating = browserLarge || fileLarge;
  const workspace = document.getElementById('workspace');
  // Capture board, notepad and scheduling manage split and panel-open independently of app.panel. Check DOM visibility to avoid import cycles.
  // Leave both flags alone while those panels are visible. Removing them during partial reply renders causes width jitter.
  // On close they remove flags before hiding on the next render. Avoid restoring them here. Check only without app.panel.
  const otherPanel = !open && ['board-panel', 'schedule-panel', 'notepad-panel'].some(id => {
    const element = document.getElementById(id);
    return !!element && !element.classList.contains('hidden');
  });
  if (!otherPanel) workspace?.classList.toggle('split', open && !floating);
  const panel = document.getElementById('browser-panel');
  // Apply directly from JS state in place of the app.css #workspace:has(> #browser-panel...) selector.
  workspace?.classList.toggle('has-browser-overlay', !!panel && floating);
  panel?.classList.toggle('rsplit-focus', browserLarge);
  document.getElementById('file-panel')?.classList.toggle('rsplit-focus', fileLarge);
  if (panel) syncBrowserFocusButton();
  syncFileFocusButton();
  // Also flag the app shell to cap displaced sidebar visibility and reserve 320px for the panel.
  const root = document.getElementById('app');
  if (root && !otherPanel && root.classList.contains('panel-open') !== open) {
    root.classList.toggle('panel-open', open);
    scheduleWidthSeparatorSync();
  }
}

/** Invalidate late viewer, tool and text responses before covering with the library. Save panel state after leavingPanel. */
function discardFilePanelRequests() {
  abandonChangesPanel();
  abandonFilesPanel();
  abandonScriptsPanel();
  abandonSourcesPanel();
  releaseProjectEditor();
  ++preview.revision;
  preview.target = undefined;
  preview.context = undefined;
  preview.path = '';
  preview.exportFailed = false;
  preview.title = '';
  preview.doc = undefined;
  preview.textReturn = undefined;
  preview.tabs = [];
  preview.active = -1;
  preview.opener = null;
}

export function setPanel(panel: typeof app.panel) {
  // Capture the focused opener before changing state for focus restoration on close.
  noteOpener();
  const before = app.panel;
  leavingPanel(panel);
  // Handle only right panes here. Settings has its own view.
  if (panel === null) {
    if (app.panel === 'file') closePreviewState(false);
    setRightPanel({ panel: null, library: false, materials: false });
  } else if (panel === 'library') {
    if (app.panel === 'file') {
      discardFilePanelRequests();
      closePreviewState(false);
    }
    setRightPanel({ panel: 'library', library: false, materials: false });
  } else if (panel === 'materials') {
    if (app.panel === 'file') {
      discardFilePanelRequests();
      closePreviewState(false);
    }
    setRightPanel({ panel: 'materials', library: false, materials: false });
  } else if (panel === 'browser') {
    // Close file panel state on departure as for library navigation. updateWorkspaceSplit hides the browser view when leaving this panel.
    if (app.panel === 'file') {
      discardFilePanelRequests();
      closePreviewState(false);
    }
    setRightPanel({ panel: 'browser', library: false, materials: false });
  } else {
    setRightPanel({ panel });
  }
  updateWorkspaceSplit();
  scheduleRender();
  afterPanelLayoutSync();
  // Recheck loaded tabs once when returning from another panel to a loaded file view.
  if (before !== 'file' && app.panel === 'file') void recheckVisibleFile();
  // Restore the parked file view after closing the right pane, even after switching from browser to another panel.
  if (before !== null && panel === null) scheduleParkedRestore();
}

/** Open the browser panel and focus Close like tool tabs unless opening silently. */
export function showBrowserPanel() {
  setPanel('browser');
  if (!quietOpen) queueMicrotask(() => el('browser-panel-close').focus());
}

/** Before preview, remember the hidden library or work materials list to restore on close. */
export function stashListPanel() {
  textBack = undefined;
  if (app.panel === 'library') setRightPanel({ library: true });
  else if (app.panel === 'materials') setRightPanel({ materials: true });
}

function closePreviewState(restoreFocus: boolean) {
  textBack = undefined;
  releaseProjectEditor();
  renderPathbar(undefined);
  ++preview.revision;
  preview.target = undefined;
  preview.context = undefined;
  preview.path = '';
  preview.exportFailed = false;
  preview.title = '';
  preview.doc = undefined;
  preview.textReturn = undefined;
  // Discard all tabs on viewer close so the next opening starts fresh.
  preview.tabs = [];
  preview.active = -1;
  el('file-export-status').textContent = '';
  el('file-export-status').classList.remove('is-error');
  textMeta = undefined;
  textActionRun = undefined;
  el('file-preview-content').replaceChildren();
  if (restoreFocus && preview.opener?.isConnected) preview.opener.focus();
  preview.opener = null;
}

/** Suppress external change notices for archived copies, copies without history and copies from deleted conversations. */
function isArchiveCopyContext(context?: PreviewContext): boolean {
  if (!context) return false;
  if (context.sourceMode === 'copy') return true;
  // For older panel-memory and opening paths, infer from source text only when sourceMode is absent.
  if (context.sourceMode) return false;
  const label = context.sourceLabel;
  return label === fpText('filePreview.legacy.archiveCopy') || label === fpText('filePreview.legacy.noRecordCopy') || label === fpText('filePreview.legacy.deletedCopy');
}

/** Read-only previews exclude archived copies, project file tabs with external change monitoring and banners, and changes tool tabs. */
function previewNeedsStaleNotice(tab: FileTab): boolean {
  if (tab.project || tab.tool || !tab.target) return false;
  if (isArchiveCopyContext(tab.context)) return false;
  return true;
}

/** Shared source eligibility for jumping to messages from chip menus, popovers and source rows. */
function canJumpToMessage(context: PreviewContext | undefined): context is PreviewContext {
  return Boolean(context?.turnId && context.sessionId && context.jumpKind);
}

/** Source row buttons, information popovers and chip context menus share this jump to message action. */
function jumpToMessage(context: PreviewContext): void {
  if (!context.turnId || !context.sessionId || !context.jumpKind) return;
  // On wide screens, previews opened from materials switch conversations without closing materials.
  const keepPanel = context.origin === 'materials' && window.matchMedia('(min-width: 769px)').matches;
  if (keepPanel) { closePreview(false, 'close'); jumpToTurn(context.sessionId, context.turnId, context.jumpKind, context.fileName, { keepPanel: true }); return; }
  closePreview(true, 'close');
  jumpToTurn(context.sessionId, context.turnId, context.jumpKind, context.fileName);
}

/** Build source and original request text separately from jump and extra buttons for the text row and file information popover. */
function previewMetaParts(context: PreviewContext): { text: HTMLElement[]; buttons: HTMLElement[] } {
  const text: HTMLElement[] = [node('span', 'lair-file-preview-source', fpText('filePreview.meta.source', { label: context.sourceI18n?.[uiLanguage()] ?? context.sourceLabel }))];
  if (context.prompt) {
    const shown = asyncReplyDisplay(context.prompt);
    text.push(node('span', 'lair-file-preview-prompt', fpText('filePreview.meta.prompt', { text: shown.length > 120 ? `${shown.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '')}…` : shown })));
  }
  const buttons: HTMLElement[] = [];
  if (canJumpToMessage(context)) {
    const jump = node('button', 'lair-file-preview-jump', fpText('filePreview.meta.jump'));
    jump.type = 'button';
    jump.addEventListener('click', () => jumpToMessage(context));
    buttons.push(jump);
  }
  for (const action of context.actions ?? []) {
    const extra = node('button', 'lair-file-preview-jump lair-file-preview-action', action.labelI18n?.[uiLanguage()] ?? action.label);
    extra.type = 'button';
    extra.addEventListener('click', () => action.run());
    if (action.when) {
      previewActionWhen.set(extra, action.when);
      // Evaluate during construction.
      let show = true;
      try { show = action.when(); } catch { show = false; }
      extra.hidden = !show;
      extra.classList.toggle('hidden', !show);
    }
    buttons.push(extra);
  }
  return { text, buttons };
}

/** Text information popovers show source and original request, meta.lines, meta.notices, then jump and extra buttons. */
function fillTextInfo(content: HTMLElement, context: PreviewContext | undefined, meta: TextMeta | undefined): void {
  const parts = context ? previewMetaParts(context) : { text: [] as HTMLElement[], buttons: [] as HTMLElement[] };
  content.append(...parts.text);
  for (const line of meta?.lines ?? []) content.append(node('p', 'lair-preview-path', line));
  for (const notice of meta?.notices ?? []) content.append(node('p', 'lair-preview-notice', notice));
  if (parts.buttons.length) {
    const line = node('div', 'lair-file-preview-meta-line');
    line.append(...parts.buttons);
    content.append(line);
  }
}

/**
 * Set non-file text path rows and header icons for text-panels.ts, delegation, evidence and memory views. Defaults show source text and the standard chip only.
 * renderPathbar handles file tabs. Call only after textPanelCurrent passes to prevent stale results overwriting another panel's row.
 */
export function setTextMeta(meta?: TextMeta): void {
  textMeta = meta;
  textActionRun = meta?.action?.run;
  const context = preview.context;
  const label = context ? (context.sourceI18n?.[uiLanguage()] ?? context.sourceLabel) : preview.title;
  const shown: TextMeta = meta && (meta.parts?.length || meta.path) ? meta : { ...meta, parts: [label] };
  const info = infoChip(shown.chip ?? fpText('filePreview.info.text'), fpText('filePreview.info.textHint'), content => fillTextInfo(content, context, meta), shown.chip ?? fpText('filePreview.info.text'));
  renderTextBar(shown, info);
  const button = el<HTMLButtonElement>('file-text-action');
  // Synchronize immediately for transitions such as entering edit mode without a redraw.
  button.hidden = !meta?.action;
  if (meta?.action) {
    button.innerHTML = icon(meta.action.icon, 16);
    button.title = meta.action.label;
    button.setAttribute('aria-label', meta.action.label);
  }
}

/** Path information chips reveal source, original request and full path. Project file tabs lack a source and omit the chip. */
export function fileInfoChip(tab: FileTab): HTMLElement | null {
  if (tab.project) return null;
  const context = tab.context;
  const label = context ? (context.sourceI18n?.[uiLanguage()] ?? context.sourceLabel)
    : tab.outside ? shellText('shell.filePreviewOutside') : fpText('filePreview.info.label');
  return infoChip(label, fpText('filePreview.info.hint'), content => {
    const parts = tab.context ? previewMetaParts(tab.context) : { text: [] as HTMLElement[], buttons: [] as HTMLElement[] };
    if (tab.outside) content.append(node('span', 'lair-file-preview-outside', shellText('shell.filePreviewOutside')));
    content.append(...parts.text);
    if (tab.path) {
      const size = tab.size === undefined ? '' : `\n${fpText('filePreview.bytes', { n: tab.size.toLocaleString(uiLocale()) })}`;
      content.append(node('p', 'lair-preview-path', `${tab.path}${size}`));
    }
    if (previewNeedsStaleNotice(tab)) content.append(node('p', 'lair-preview-notice', fileWatched(tab) ? fpText('filePreview.info.staleWatched') : fpText('filePreview.stale')));
    if (parts.buttons.length) {
      const line = node('div', 'lair-file-preview-meta-line');
      line.append(...parts.buttons);
      content.append(line);
    }
  });
}

/** Shared information chip for files and text. Create popover content with fill only on click. */
function infoChip(label: string, hint: string, fill: (content: HTMLElement) => void, dialogLabel = fpText('filePreview.info.label')): HTMLElement {
  const wrap = node('span', 'changes-editor-wrap file-path-source-wrap');
  const chip = node('button', 'rc-mode-tag file-path-source', label);
  chip.type = 'button';
  chip.title = hint;
  chip.setAttribute('aria-label', hint);
  chip.setAttribute('aria-haspopup', 'dialog');
  chip.setAttribute('aria-expanded', 'false');
  chip.addEventListener('click', () => toggleFileInfo(chip, wrap, fill, dialogLabel));
  wrap.append(chip);
  return wrap;
}

/** Click again to close or open the information popover with lazily built content. */
function toggleFileInfo(chip: HTMLElement, wrap: HTMLElement, fill: (content: HTMLElement) => void, dialogLabel: string): void {
  if (fileInfoOpen?.chip === chip) { fileInfoOpen.handle.close(); return; }
  const content = node('div', 'changes-editor-menu file-info-pop');
  content.setAttribute('role', 'dialog');
  content.setAttribute('aria-label', dialogLabel);
  fill(content);
  wrap.append(content);
  chip.setAttribute('aria-expanded', 'true');
  const handle = openPopover({
    anchor: chip, content,
    onClose: () => {
      content.remove();
      if (fileInfoOpen?.content === content) fileInfoOpen = null;
      chip.setAttribute('aria-expanded', 'false');
    },
  });
  if (!handle) { content.remove(); chip.setAttribute('aria-expanded', 'false'); return; }
  fileInfoOpen = { handle, chip, content };
  syncActionsIn(content);
}

/** Information chip menu offers details, jump to message and copy path. Read memory only and defer expensive work to run. */
export function fileInfoMenu(): MenuItem[] {
  // Text views (active < 0) build the same items from retained metadata and source.
  if (app.panel === 'file' && preview.active < 0) {
    const textItems: MenuItem[] = [{
      label: textMeta?.chip ?? fpText('filePreview.info.text'),
      run: () => { document.querySelector<HTMLElement>('#file-pathbar .file-path-source')?.click(); },
    }];
    const shownContext = preview.context;
    if (canJumpToMessage(shownContext)) textItems.push({ label: fpText('filePreview.meta.jump'), run: () => jumpToMessage(shownContext) });
    const shownPath = textMeta?.path;
    if (shownPath) textItems.push({ label: fpText('filePreview.path.copyAction'), run: () => copyPath(shownPath) });
    return textItems;
  }
  const tab = app.panel === 'file' ? preview.tabs[preview.active] : undefined;
  if (!tab || tab.project) return [];
  const items: MenuItem[] = [{
    label: fpText('filePreview.info.label'),
    run: () => { document.querySelector<HTMLElement>('#file-pathbar .file-path-source')?.click(); },
  }];
  const context = tab.context;
  if (canJumpToMessage(context)) items.push({ label: fpText('filePreview.meta.jump'), run: () => jumpToMessage(context) });
  const path = tab.path;
  if (path) items.push({ label: fpText('filePreview.path.copyAction'), run: () => copyPath(path) });
  return items;
}

/**
 * Open in the viewer by adding a tab or selecting the existing tab for the same file.
 * Start fresh tabs if the viewer was closed or showing text.
 */
export async function openPreview(target: FileTarget, opener: HTMLElement, context?: PreviewContext, focus?: DocLocView) {
  if (app.backendUnavailable || app.restarting) return;

  if (app.panel !== 'file' || preview.active < 0) { preview.tabs = []; preview.textReturn = undefined; preview.title = ''; }
  const key = targetKey(target);
  let index = preview.tabs.findIndex(tab => tab.key === key);
  const guess = 'workspacePath' in target ? basename(target.workspacePath) : 'resultPath' in target ? basename(target.resultPath) : 'generatedPath' in target ? basename(target.generatedPath) : 'replyPath' in target ? basename(target.entries?.at(-1) ?? target.replyPath) : fpText('filePreview.title');
  // Reset evidence positions on every tab reopen. Clear previous positions when none is supplied.
  if (index >= 0) { const { focus: _old, ...rest } = preview.tabs[index]; preview.tabs[index] = { ...rest, target, context, ...(focus ? { focus } : {}) }; }
  else index = preview.tabs.push({ key, target, context, name: guess, ...(focus ? { focus } : {}) }) - 1;
  // Record the current scope and file on leaving the changes tool tab.
  rememberToolFocus();
  preview.active = index;
  preview.opener = opener;
  stashListPanel();
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  renderTabs();
  afterPanelLayoutSync();
  if (!quietOpen) queueMicrotask(() => el('file-panel-close').focus());
  await showFile(preview.tabs[index]);
  afterPanelLayoutSync();
}

/**
 * Open document analysis materials in the right file view. Use existing previews for attachments, results and working folder files,
 * and ID-based tabs for project materials. For unsupported documents like PDFs and images, preview copies and references as project material targets.
 */
export async function openDocument(target: DocTarget, info: { name: string; kind: DocKindView }, opener: HTMLElement, context?: PreviewContext, focus?: DocLocView) {
  if (app.backendUnavailable || app.restarting) return;
  if (!('projectId' in target)) { await openPreview(target, opener, context, focus); return; }
  const viewable = info.kind === 'docx' || info.kind === 'xlsx' || info.kind === 'csv' || info.kind === 'text';
  if (!viewable) {
    await openPreview(target, opener, context ?? sourceBoth(language => fpText.in(language, 'filePreview.sourceProjectDocs')), focus);
    return;
  }
  if (app.panel !== 'file' || preview.active < 0) { preview.tabs = []; preview.textReturn = undefined; preview.title = ''; }
  const key = `s:${target.projectId}:${target.sourceId}`;
  let index = preview.tabs.findIndex(tab => tab.key === key);
  const made: FileTab = { key, name: info.name, source: { projectId: target.projectId, sourceId: target.sourceId, kind: info.kind }, ...(focus ? { focus } : {}) };
  if (index >= 0) preview.tabs[index] = made;
  else index = preview.tabs.push(made) - 1;
  rememberToolFocus();
  preview.active = index;
  preview.opener = opener;
  stashListPanel();
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  renderTabs();
  afterPanelLayoutSync();
  if (!quietOpen) queueMicrotask(() => el('file-panel-close').focus());
  await showFile(preview.tabs[index]);
  afterPanelLayoutSync();
}

/** Highlight and scroll to evidence lines in text view using the text element's computed line height. */
function markTextLines(body: HTMLElement, loc: { from: number; to: number }) {
  const pre = body.querySelector<HTMLElement>('pre.file-code-content');
  if (!pre) return;
  pre.classList.remove('is-wrapped');
  const wrap = node('div', 'lair-doc-lined');
  pre.replaceWith(wrap);
  wrap.append(pre);
  const style = getComputedStyle(pre);
  const height = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
  const mark = node('div', 'lair-doc-hit lair-doc-lines-mark');
  mark.style.top = `${(parseFloat(style.paddingTop) || 0) + (loc.from - 1) * height}px`;
  mark.style.height = `${(loc.to - loc.from + 1) * height}px`;
  wrap.append(mark);
  mark.scrollIntoView({ block: 'center' });
}

/** Project material tab content includes documents, tables and surrounding text. Show a material name row instead of a file path. */
async function showSourceTab(tab: FileTab, ticket: number) {
  const source = tab.source!;
  const stillCurrent = () => ticket === preview.revision && !app.backendUnavailable && preview.active >= 0 && preview.tabs[preview.active] === tab;
  preview.target = undefined;
  preview.path = '';
  preview.title = tab.name;
  tab.context = sourceBoth(language => fpText.in(language, 'filePreview.sourceProjectDocs'));
  renderPathbar(tab);
  const content = el('file-preview-content');
  content.replaceChildren();
  const kind = source.kind === 'docx' ? 'docx' : source.kind === 'text' ? 'text-large' : 'sheet';
  await renderDocKind(kind, { projectId: source.projectId, sourceId: source.sourceId }, content, tab.focus, stillCurrent);
}

/** Explicit target lines override saved selections. Otherwise preserve line and selection. */
function projectForOpen(folder: string, rel: string, existing: FileTab['project'], line?: number): NonNullable<FileTab['project']> {
  if (line) return { folder, rel, line };
  return { ...existing, folder, rel };
}

/**
 * openProjectFile returns the tab state after reading, awaited by the open-file AI command.
 * shown means still foregrounded, with line giving the actual cursor line when attached. gone means switched away or closed.
 * reloading means a newer read of this tab prevents confirmation. failed means a visible read error with the thrown reason.
 */
export type ProjectFileOpened = { state: 'shown'; key: string; line?: number } | { state: 'reloading'; key: string } | { state: 'failed'; key: string; reason: unknown } | { state: 'gone' };
export interface ProjectFileOpening { tab: FileTab; ready: Promise<ProjectFileOpened> }

/** One showFile read returns shown after rendering, failed after displaying an error or stale when superseded by another tab or read without rendering. */
export type FileLoadResult = { state: 'shown' } | { state: 'failed'; reason: unknown } | { state: 'stale' };
/** Latest read and load generation per tab. A matching promise determines current tab state whether pending or settled. */
const fileLoads = new WeakMap<FileTab, { ticket: number; done: Promise<FileLoadResult> }>();

/** Current tab state. ticket is the load generation (preview.revision) at read start and result is that read's outcome. */
function openedState(tab: FileTab, ticket: number, result?: FileLoadResult): ProjectFileOpened {
  if (app.panel !== 'file' || preview.tabs[preview.active] !== tab) return { state: 'gone' };
  if (preview.revision !== ticket) return { state: 'reloading', key: tab.key };
  if (result?.state === 'failed') return { state: 'failed', key: tab.key, reason: result.reason };
  const editor = preview.editor && preview.editorTab === tab ? preview.editor : null;
  return { state: 'shown', key: tab.key, ...(editor ? { line: editor.line() } : {}) };
}

/** Return state after the current generation's promise settles without rereading or watching. Use current state if no matching read exists. */
function trackOpening(tab: FileTab): ProjectFileOpening {
  const load = fileLoads.get(tab);
  if (!load || load.ticket !== preview.revision) return { tab, ready: Promise.resolve(openedState(tab, preview.revision)) };
  const { ticket } = load;
  return { tab, ready: load.done.then(result => openedState(tab, ticket, result), reason => openedState(tab, ticket, { state: 'failed', reason })) };
}

/**
 * Open one viewer tab per project file, shared with working folder opens.
 * Reuse one temporary tab when pin is false, otherwise pin. Navigate to line when supplied and focus the editor unless focus is false.
 * Return the opened tab and read result, ignored by manual callers. Return null if unopened.
 */
export function openProjectFile(folder: string, rel: string, opener: HTMLElement, options: { line?: number; pin?: boolean; focus?: boolean } = {}): ProjectFileOpening | null {
  if (app.backendUnavailable || app.restarting || !folder || !rel) return null;
  const { line, pin = false, focus = true } = options;
  if (app.panel !== 'file' || preview.active < 0) { preview.tabs = []; preview.textReturn = undefined; preview.title = ''; }
  const abs = joinFolder(folder, rel);
  const key = `w:${abs}`;
  let index = preview.tabs.findIndex(tab => tab.key === key);
  if (index >= 0) {
    const tab = preview.tabs[index];
    // Convert working folder tabs opened from the library or elsewhere to project tabs and redraw.
    const adopted = !tab.project;
    tab.project = projectForOpen(folder, rel, tab.project, line);
    if (adopted) tab.context = undefined;
    if (pin) tab.temp = false;
    // Open documents in code view for target lines from search or terminal paths.
    if (line) tab.mode = 'code';
    if (index === preview.active && !adopted) {
      renderTabs();
      // Avoid rereading. Reuse the current generation's pending promise or settled result including failure.
      if (!line) { scheduleRender(); return trackOpening(tab); }
      // If already in the editor, jump to the line without rereading.
      if (preview.editor && preview.editorTab === tab) {
        tab.project = { folder, rel, line };
        preview.editor.goto(line);
        if (focus && !quietOpen) preview.editor.focus();
        return { tab, ready: Promise.resolve(openedState(tab, preview.revision)) };
      }
      preview.focusNext = focus ? tab : null;
      void (focus ? showFile(tab) : openQuietly(() => showFile(tab)));
      return trackOpening(tab);
    }
  } else {
    const tab: FileTab = { key, target: { workspacePath: abs }, name: basename(rel), project: { folder, rel, ...(line ? { line } : {}) },
      ...(line ? { mode: 'code' as const } : {}), ...(pin ? {} : { temp: true }) };
    const temp = pin ? -1 : preview.tabs.findIndex(other => other.temp);
    if (temp >= 0) preview.tabs[temp] = tab;
    else preview.tabs.push(tab);
    index = temp >= 0 ? temp : preview.tabs.length - 1;
  }
  rememberToolFocus();
  preview.active = index;
  preview.opener = opener;
  stashListPanel();
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  renderTabs();
  const tab = preview.tabs[index];
  // Focus the editor for line navigation and Close otherwise. Skip focus changes when focus is false.
  preview.focusNext = line && focus ? tab : null;
  if (!quietOpen && focus && !line) queueMicrotask(() => el('file-panel-close').focus());
  void (focus ? showFile(tab) : openQuietly(() => showFile(tab)));
  return trackOpening(tab);
}

/**
 * Open changes, files, search or scripts in the folder's tool tab. Create it first in the strip if missing and retain file tabs.
 * Render late tool content only while the returned ID still matches.
 */
export function beginToolTab(kind: ToolKind, folder: string, opener: HTMLElement, loading = ''): number {
  releaseProjectEditor();
  if (app.panel !== 'file' || (preview.active < 0 && !preview.tabs.length)) preview.tabs = [];
  if (preview.active < 0 && preview.tabs.length) { preview.textReturn = undefined; preview.title = ''; }
  // Use one Git key across folders. Only the query location changes.
  const key = kind === 'git' ? 'git' : `t:${folder}`;
  let index = preview.tabs.findIndex(tab => tab.key === key);
  if (index < 0) { preview.tabs.unshift({ key, name: toolLabelOf(kind), tool: { folder, kind } }); index = 0; }
  else if (preview.tabs[index].tool?.kind !== kind || preview.tabs[index].tool?.folder !== folder) preview.tabs[index].tool = { folder, kind };
  preview.active = index;
  const ticket = ++preview.revision;
  preview.target = undefined;
  preview.context = undefined;
  preview.path = '';
  preview.exportFailed = false;
  preview.doc = undefined;
  preview.opener = opener;
  stashListPanel();
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  el('file-export-status').textContent = '';
  el('file-export-status').classList.remove('is-error');
  renderTabs();
  renderPathbar(undefined);
  el('file-preview-content').replaceChildren(node('p', 'lair-preview-notice', loading));
  scheduleRender();
  if (!quietOpen) queueMicrotask(() => el('file-panel-close').focus());
  return ticket;
}

/**
 * For an active Git tab in the same folder, switching subtabs needs only a fresh ticket. Preserve content, strip and focus.
 * Otherwise return null for the caller to open via beginToolTab.
 */
export function continueGitTab(folder: string, opener: HTMLElement): number | null {
  const tab = preview.tabs[preview.active];
  if (app.panel !== 'file' || !tab || tab.key !== 'git' || tab.tool?.kind !== 'git' || tab.tool.folder !== folder) return null;
  if (preview.target || preview.doc || preview.editor) return null;
  preview.opener = opener;
  return ++preview.revision;
}

/** Clicking a tool tab reopens it with focus on the strip. Restore Git subtab, scope and top file. */
function showToolTab(tab: FileTab) {
  const { folder, kind, focus } = tab.tool!;
  const from = preview.opener ?? document.body;
  openQuietly(() => {
    if (kind === 'git') openGit(folder, from, undefined, { focus, open: changesOpenFromMemo(tab.tool!) });
    else if (kind === 'search') void openSearch(folder, from, false);
    else if (kind === 'scripts') void openScripts(folder, from);
    else if (kind === 'sources') void openSources(folder, from);
    // Open older browser tool tabs retained in viewer state as browser panels.
    else if (kind === 'browser') openBrowser(folder, from);
    else void openFiles(folder, from);
  });
}

/**
 * Per-workspace viewer state includes project tabs with temporary status and cursor lines and tool tabs with tool and comparison file.
 * Exclude HTML canvas URLs and dirty indicators since they last only while tabs remain open.
 */
export interface ViewerMemo { tabs: Omit<FileTab, 'canvas' | 'dirty'>[]; active: number }

/** Validate stored docView before use. */
const MEMO_DOC_MODES: readonly unknown[] = ['preview', 'code', 'canvas'] satisfies TextDoc['mode'][];
function memoDocView(value: unknown): FileTab['docView'] {
  const view = value as { mode?: unknown; modes?: unknown } | null | undefined;
  if (!view || typeof view !== 'object' || !MEMO_DOC_MODES.includes(view.mode) || !Array.isArray(view.modes) || !view.modes.every(mode => MEMO_DOC_MODES.includes(mode))) return undefined;
  return { mode: view.mode as TextDoc['mode'], modes: [...view.modes] as TextDoc['mode'][] };
}

/** Current file and tool tabs, including background tabs during text view. Null when the viewer is closed. */
/**
 * Conversation ID comes from attachment or result targets, conversation text context or the request viewed in changes.
 * The tab's temp flag indicates preview status and cannot identify temporary conversations.
 */
function tabSessionId(tab: Pick<FileTab, 'target' | 'context' | 'tool'>): string | undefined {
  const target = tab.target && 'sessionId' in tab.target ? tab.target.sessionId : undefined;
  return target ?? tab.context?.sessionId ?? tab.tool?.turn?.sessionId;
}

/** For temporary conversation tabs, keep all target, context, name, path and request data out of view storage. */
function temporaryTab(tab: Pick<FileTab, 'target' | 'context' | 'tool'>): boolean { return isTemporarySession(tabSessionId(tab)); }

/** Close associated tabs after ending a temporary conversation. If active, switch to a remaining tab or close the panel when none remain. */
export function closeTemporaryTabs(sessionId: string): void {
  rememberToolFocus();
  for (let index = preview.tabs.length - 1; index >= 0; index--) {
    if (tabSessionId(preview.tabs[index]) === sessionId) closeTab(index, false);
  }
  // Only conversation text such as handoff or summary was visible without tabs.
  if (app.panel === 'file' && preview.active < 0 && preview.context?.sessionId === sessionId) closePreview(false, 'close');
}

export function viewerMemo(): ViewerMemo | null {
  if (app.panel !== 'file' || !preview.tabs.length) return null;
  const active = preview.active >= 0 ? preview.active : (preview.textReturn ?? 0);
  if (!preview.tabs[active]) return null;
  rememberToolFocus();
  if (preview.editor && preview.editorTab?.project) {
    const project = preview.editorTab.project;
    project.line = preview.editor.line();
    const selection = preview.editor.selection();
    project.anchor = selection.anchor;
    project.head = selection.head;
  }
  const kept = preview.tabs.filter(tab => !temporaryTab(tab));
  if (!kept.length) return null;
  const shown = kept.includes(preview.tabs[active]) ? kept.indexOf(preview.tabs[active]) : 0;
  return {
    tabs: kept.map(({ key, target, context, name, path, mode, project, temp, tool, source, docView, focus }) => ({ key, target, ...(project ? {} : { context }), name, path, mode, ...(source ? { source: { ...source } } : {}),
      ...(project ? { project: { ...project } } : {}), ...(temp ? { temp } : {}), ...(tool ? { tool: { ...tool } } : {}),
      ...(focus ? { focus: { ...focus } } : {}),
      ...(docView ? { docView: { mode: docView.mode, modes: [...docView.modes] } } : {}) })),
    active: shown,
  };
}

/** Restore saved tabs without moving focus. Read only the active tab immediately and others on click. */
export function restoreViewer(memo: ViewerMemo) {
  const active = memo.tabs[memo.active];
  if (app.backendUnavailable || app.restarting || !active || !(active.target || active.tool || active.source)) return;
  preview.tabs = memo.tabs.filter(tab => tab.target || tab.tool || tab.source)
    .map(({ docView, ...tab }) => {
      // Restore valid saved views only so background editor-state need not infer from extensions.
      const view = memoDocView(docView);
      return adoptProjectTab({ ...tab, ...(tab.project ? { project: { ...tab.project } } : {}), ...(tab.tool ? { tool: { ...tab.tool } } : {}), ...(view ? { docView: view } : {}) });
    })
    // Keep only the first when older per-folder changes tabs merge under one git key.
    .filter((tab, index, all) => all.findIndex(other => other.key === tab.key) === index);
  const activeKey = adoptProjectTab({ ...active }).key;
  memo = { ...memo, active: Math.max(0, preview.tabs.findIndex(tab => tab.key === activeKey)) };
  preview.active = memo.active;
  preview.textReturn = undefined;
  preview.title = '';
  preview.opener = null;
  setRightPanel({ panel: 'file' });
  updateWorkspaceSplit();
  renderTabs();
  void showFile(preview.tabs[preview.active]);
}

/**
 * Keep file tabs parked by AI browser opening in memory across other panels. Restore on right pane closure.
 * dirty and internet hold keys for modified tabs and internet-enabled canvases omitted from ViewerMemo.
 */
interface ParkedViewer { memo: ViewerMemo; dirty: Set<string>; internet: Set<string> }
let parkedViewer: ParkedViewer | null = null;

/** Append previously parked tabs after newly parked ones. Prefer newer state for duplicates. */
function mergeParked(next: ParkedViewer, before: ParkedViewer | null): ParkedViewer {
  if (!before) return next;
  const keys = new Set(next.memo.tabs.map(tab => tab.key));
  const older = before.memo.tabs.filter(tab => !keys.has(tab.key));
  for (const { key } of older) {
    if (before.dirty.has(key)) next.dirty.add(key);
    if (before.internet.has(key)) next.internet.add(key);
  }
  return { ...next, memo: { tabs: [...next.memo.tabs, ...older], active: next.memo.active } };
}

/** Check for lossless parking. Exclude text views and temporary conversation tabs since saved state omits them. */
export function viewerParkable(): boolean {
  return app.panel === 'file' && preview.active >= 0 && preview.tabs.length > 0 && !preview.tabs.some(temporaryTab);
}

/** File views blocking AI browser opening. Zero if none are open or parking is possible. */
export function viewerBlocking(): number {
  if (viewerParkable()) return 0;
  return app.panel === 'file' ? Math.max(1, preview.tabs.length) : preview.tabs.length;
}

/** AI only. Park current tabs when open replaces files with the browser. Manual actions bypass this path. */
export function openOverViewer(open: () => void): void {
  const memo = viewerParkable() ? viewerMemo() : null;
  const dirty = new Set(preview.tabs.filter(tab => tab.dirty).map(tab => tab.key));
  const internet = new Set(preview.tabs.filter(tab => tab.canvas?.internet || tab.restoreInternet).map(tab => tab.key));
  open();
  if (memo && (app.panel as string) === 'browser') parkedViewer = mergeParked({ memo, dirty, internet }, parkedViewer);
}

/** Schedule restoration of parked tabs after a short delay since the caller may open another panel next. */
function scheduleParkedRestore(): void {
  if (parkedViewer) queueMicrotask(restoreParkedViewer);
}

/** Restore parked tabs after right pane closure unless another panel including board, schedule or notepad opened meanwhile. Keep them parked then. */
function restoreParkedViewer(): void {
  const parked = parkedViewer;
  if (!parked || app.panel !== null || app.backendUnavailable || app.restarting) return;
  const covered = ['board-panel', 'schedule-panel', 'notepad-panel'].some(id => {
    const element = document.getElementById(id);
    return !!element && !element.classList.contains('hidden');
  });
  if (covered) return;
  parkedViewer = null;
  // The active tab renders its canvas after the first await, giving the immediately applied internet flag time to arrive.
  openQuietly(() => restoreViewer(parked.memo));
  for (const tab of preview.tabs) if (parked.internet.has(tab.key)) tab.restoreInternet = true;
  if (parked.dirty.size) {
    for (const tab of preview.tabs) if (parked.dirty.has(tab.key)) tab.dirty = true;
    renderTabs();
  }
  scheduleRender();
  afterPanelLayoutSync();
}

/**
 * Read and render the tab file unless the tab or file changed. Return rendered, failed or superseded status.
 * Track generation-advancing reads per tab so commands reopening the same tab via openProjectFile can reuse the promise.
 */
export function showFile(tab: FileTab): Promise<FileLoadResult> {
  const slot = { ticket: -1 };
  const quiet = quietOpen;
  const done = loadFile(tab, slot);
  if (slot.ticket >= 0) fileLoads.set(tab, { ticket: slot.ticket, done });
  // Advance the favorites change baseline only after successful direct user reads via library, tree, quick open or reply links. Exclude silent AI opens.
  if (!quiet && tab.target) {
    const target = tab.target;
    void done.then(result => {
      if (result.state !== 'shown') return;
      const pane = focusedPane();
      noteFavoriteOpened(target, tab.path, tab.context?.sessionId ?? (pane.showingNew ? undefined : pane.sessionId));
    });
  }
  return done;
}

async function loadFile(tab: FileTab, slot: { ticket: number }): Promise<FileLoadResult> {
  const quiet = quietOpen;
  releaseProjectEditor();
  if (tab.tool) { showToolTab(tab); return { state: 'shown' }; }
  if (tab.source) { const sourceTicket = ++preview.revision; slot.ticket = sourceTicket; preview.context = undefined; preview.doc = undefined; scheduleRender(); try { await showSourceTab(tab, sourceTicket); } finally { scheduleRender(); } return { state: 'shown' }; }
  const { target, context } = tab;
  if (!target) return { state: 'stale' };
  const previousPath = tab.path;
  const ticket = ++preview.revision;
  slot.ticket = ticket;
  preview.target = undefined;
  preview.context = context;
  preview.path = '';
  preview.exportFailed = false;
  preview.doc = undefined;
  el('file-export-status').textContent = '';
  el('file-export-status').classList.remove('is-error');
  // File tabs use path rows with chips. Show source and original request in the information popover.
  renderPathbar(tab);
  el('file-preview-content').replaceChildren(node('p', 'lair-preview-notice', fpText('filePreview.loadingFile')));
  scheduleRender();
  const stillCurrent = () => ticket === preview.revision && !app.backendUnavailable
    && preview.active >= 0 && preview.tabs[preview.active] === tab;
  try {
    if (tab.project && projectOpensAsText(tab.project.rel) && await showProjectText(tab, ticket, quiet)) return stillCurrent() ? { state: 'shown' } : { state: 'stale' };
    if (!stillCurrent()) return { state: 'stale' };
    const file = await window.lair.previewFile(target);
    if (!stillCurrent()) return { state: 'stale' };
    // Clear previous view state unless rendered as text. The text branch below records it again.
    tab.docView = undefined;
    preview.target = target;
    preview.path = file.path;
    preview.title = file.name;
    tab.name = file.name;
    tab.gone = Boolean(file.folderEntries);
    // A removed file found from a short path keeps the location it had, so its watch reads it again when it returns.
    tab.path = (tab.gone && previousPath) || file.path;
    tab.outside = file.outside === true;
    if (!tab.project) {
      tab.size = tab.gone ? undefined : file.size;
      // Redraw breadcrumbs and information chip using the resolved path. showProjectText handles project tabs.
      renderPathbar(tab);
    }
    // Merge earlier tabs opened elsewhere for the same real path. Matching paths identify a single tab.
    const twin = preview.tabs.findIndex(other => other !== tab && other.path === tab.path);
    if (twin >= 0) {
      preview.tabs.splice(twin, 1);
      preview.active = preview.tabs.indexOf(tab);
    }
    renderTabs();
    // Open HTML in a canvas that streams the file even when too large to load as text.
    // Reuse the ID and internet setting on returning to the same file tab.
    const html = !tab.gone && /\.html?$/i.test(file.path) && (file.kind === 'text' || file.kind === 'text-large' || file.kind === 'unsupported');
    if (html && !(tab.canvas && previousPath === file.path)) {
      const url = await window.lair.fileCanvas(target).catch(() => null);
      if (!stillCurrent()) return { state: 'stale' };
      tab.canvas = url ? { url, internet: false, openedAt: Date.now() } : undefined;
    }
    const content = el('file-preview-content');
    // Show size in every file tab's path row. Keep full path and byte count in the information popover.
    content.replaceChildren();
    setPathStatus(tab.gone ? '' : sizeLabel(file.size));
    if (tab.project) noteProjectFileShown(tab.project.folder, tab.project.rel);
    if (file.notice && !html) content.append(node('p', 'lair-preview-notice', wireLocal(file.noticeI18n, file.notice)));
    if (file.kind === 'text' || html) {
      // Render Markdown and highlight code according to extension.
      const doc = textDoc(ticket, file.name, file.kind === 'text' ? file.text || '' : '');
      if (file.kind !== 'text') doc.notice = (file.notice && wireLocal(file.noticeI18n, file.notice)) || fpText('filePreview.htmlNoText');
      // Large text views also read around target lines for project files opened from search results or terminal paths.
      const line = tab.project?.line;
      if (file.kind === 'text-large') doc.large = { target, focus: line ? { kind: 'lines', from: line, to: line } : tab.focus };
      if ((doc.markdown || doc.html) && tab.mode) doc.mode = tab.mode;
      // Show large file text immediately even where canvases are unavailable, such as Node server hosts.
      if (doc.large && !tab.canvas) doc.mode = 'code';
      // Show source lines for line-based evidence instead of the rendered document.
      const lines = tab.focus?.kind === 'lines' && (file.kind === 'text' || file.kind === 'text-large') ? tab.focus : undefined;
      if (lines && (doc.markdown || doc.html)) doc.mode = 'code';
      preview.doc = doc;
      rememberDocView(tab, doc);
      const body = node('div', 'lair-preview-doc');
      body.dataset.role = 'doc-body';
      body.append(...docBody(doc));
      content.append(body);
      // Large text views highlight their own target lines.
      if (lines && file.kind === 'text') markTextLines(body, lines);
      // Finish only after rendering text so quietReload can restore scroll position.
      await doc.large?.drawn;
    } else if (imageDisplayUrl(file)) {
      const shownUrl = imageDisplayUrl(file)!;
      const image = node('img', 'lair-preview-image');
      image.alt = file.name;
      image.addEventListener('error', () => { if (stillCurrent()) content.append(node('p', 'lair-preview-notice', fpText('filePreview.imageFailed'))); });
      image.addEventListener('load', () => { if (stillCurrent()) setPathStatus(`${image.naturalWidth}×${image.naturalHeight} · ${sizeLabel(file.size)}`); });
      image.src = shownUrl;
      // Click to enlarge one image using the existing URL without rereading. Offer download only for savable targets.
      const copy = viewerCopy(target);
      const saveable = canSaveTarget(target);
      image.addEventListener('click', () => {
        openViewer({
          index: 0,
          opener: image,
          items: [{
            key: targetKey(target),
            label: file.name,
            load: () => Promise.resolve(shownUrl),
            ...(saveable ? { download: () => window.lair.saveFileCopy(target).then(() => undefined) } : {}),
            copy,
          }],
        });
      });
      makeImageOpenable(image, file.name);
      content.append(image);
    } else if (file.kind === 'video') {
      // Show video controls using the library preview route. Never autoplay.
      let mediaFailure: unknown;
      const url = await window.lair.fileMedia(target).catch((reason: unknown) => { mediaFailure = reason; return null; });
      if (!stillCurrent()) return { state: 'stale' };
      if (!url) {
        content.append(node('p', 'lair-preview-notice', fpText('filePreview.videoFailed')));
        return { state: 'failed', reason: mediaFailure ?? new Error(fpText('filePreview.videoFailed')) };
      } else {
        const video = node('video', 'lair-preview-video');
        video.controls = true;
        video.preload = 'metadata';
        video.playsInline = true;
        // Return to where playback was when this tab is opened again. It stays paused.
        const resume = tab.mediaAt;
        if (resume) video.addEventListener('loadedmetadata', () => { video.currentTime = resume; }, { once: true });
        video.addEventListener('timeupdate', () => {
          if (video.isConnected && video.hasAttribute('src')) tab.mediaAt = video.ended ? 0 : video.currentTime;
        });
        video.addEventListener('error', () => { void explainMediaError(video, target, stillCurrent, 'filePreview.videoUnsupported', 'filePreview.videoFailed'); });
        video.src = url;
        content.append(video);
      }
    } else if (file.kind === 'audio') {
      // Center a large audio icon, name and controls vertically. Never autoplay.
      let mediaFailure: unknown;
      const url = await window.lair.fileMedia(target).catch((reason: unknown) => { mediaFailure = reason; return null; });
      if (!stillCurrent()) return { state: 'stale' };
      if (!url) {
        content.append(node('p', 'lair-preview-notice', fpText('filePreview.audioFailed')));
        return { state: 'failed', reason: mediaFailure ?? new Error(fpText('filePreview.audioFailed')) };
      } else {
        const box = node('div', 'lair-preview-audio');
        const cover = node('div', 'lair-preview-audio-icon');
        cover.innerHTML = icon('file-audio', 56);
        const audio = node('audio', 'lair-preview-audio-player');
        audio.controls = true;
        audio.preload = 'metadata';
        audio.addEventListener('error', () => { void explainMediaError(audio, target, stillCurrent, 'filePreview.audioUnsupported', 'filePreview.audioFailed'); });
        audio.src = url;
        box.append(cover, node('div', 'lair-preview-audio-name', file.name), audio);
        content.append(box);
      }
    } else if (file.kind === 'pdf') {
      // Use Chromium's built-in PDF viewer in an iframe via the video and audio URL route.
      let mediaFailure: unknown;
      const url = await window.lair.fileMedia(target).catch((reason: unknown) => { mediaFailure = reason; return null; });
      if (!stillCurrent()) return { state: 'stale' };
      if (!url) {
        // Keep guidance visible and report failure so open-file cannot return done.
        content.append(node('p', 'lair-preview-notice', fpText('filePreview.pdfFailed')));
        return { state: 'failed', reason: mediaFailure ?? new Error(fpText('filePreview.pdfFailed')) };
      } else {
        const frame = node('iframe', 'lair-preview-pdf');
        frame.title = file.name;
        // Navigate to the evidence page. replaceChildren above recreates the iframe even for another page of the same PDF.
        const page = tab.focus?.kind === 'page' && tab.focus.page > 0 ? Math.floor(tab.focus.page) : 0;
        frame.src = page && !url.includes('#') ? `${url}#page=${page}` : url;
        content.append(frame);
      }
    } else if (file.kind === 'docx' || file.kind === 'sheet' || file.kind === 'text-large') {
      const failure = await renderDocKind(file.kind, target, content, tab.focus, stillCurrent);
      // Report opening failure when guidance was rendered for an unreadable document.
      if (failure !== undefined) return stillCurrent() ? { state: 'failed', reason: failure } : { state: 'stale' };
    } else if (file.folderEntries) {
      // A folder link lists the written folder, whose items open. A removed file only gets the names left near it.
      const folder = file.folderOpens && 'replyPath' in target ? target : undefined;
      const list = node('ul', 'lair-preview-folder');
      for (const name of file.folderEntries) {
        if (!folder) { list.append(node('li', '', name)); continue; }
        const open = node('button', 'lair-preview-entry', name);
        open.type = 'button';
        open.addEventListener('click', () => { void openPreview({ ...folder, entries: [...folder.entries ?? [], name.replace(/\/$/, '')] }, open, context); });
        const item = node('li');
        item.append(open);
        list.append(item);
      }
      content.append(list);
    } else {
      content.append(node('p', 'lair-preview-notice', fpText('filePreview.unsupported')));
      // Offer the header's Save Copy action (Download on web) beside unsupported format guidance.
      if (!tab.project) {
        const button = node('button', 'btn btn-ghost btn-sm lair-preview-save', remoteGuestWindow() ? shellText('shell.fileDownload') : shellText('shell.fileSaveCopy'));
        button.type = 'button';
        button.disabled = saveBlocked();
        button.addEventListener('click', () => { void saveCopy(); });
        content.append(button);
      }
    }
    // Unmonitored attachment references and web-linked files cannot report changes. Keep the notice below the path row.
    if (stillCurrent() && !tab.project && previewNeedsStaleNotice(tab) && !fileWatched(tab)) setNotice(fpText('filePreview.stale'));
    return stillCurrent() ? { state: 'shown' } : { state: 'stale' };
  } catch (reason) {
    if (stillCurrent()) {
      el('file-preview-content').replaceChildren(node('p', 'lair-inline-error', shellText('shell.filePreview.loadFailed', { reason: fileNoteText(messageOf(reason)) })));
      return { state: 'failed', reason };
    }
    return { state: 'stale' };
  } finally { scheduleRender(); }
}

/** Menu saveFileCopyOf in progress. Panel buttons and menus share the same blocking state. */
let refSaving = false;
/** Last disabled state applied beside guidance so renderPanels scans only on changes. */
let inlineSaveDisabled: boolean | null = null;
/** Block new copies during panel or menu saves and when the runtime is missing or restarting. */
function saveBlocked(): boolean { return Boolean(preview.exportJob) || refSaving || app.backendUnavailable || app.restarting; }

async function saveCopy() {
  const target = preview.target;
  if (!target || saveBlocked()) return;
  const job = { target, revision: preview.revision };
  preview.exportJob = job; preview.exportFailed = false;
  const status = el('file-export-status');
  status.textContent = fpText('filePreview.copy.choose');
  status.classList.remove('is-error');
  scheduleRender();
  const stillCurrent = () => preview.revision === job.revision && preview.target === target && !app.backendUnavailable;
  try {
    const saved = await window.lair.saveFileCopy(target);
    if (!stillCurrent()) return;
    status.textContent = saved ? fpText(remoteGuestWindow() ? 'filePreview.download.started' : 'filePreview.copy.saved', { path: saved.path, size: saved.size.toLocaleString(uiLocale()) }) : fpText('filePreview.copy.cancelled');
  } catch (reason) {
    if (!stillCurrent()) return;
    preview.exportFailed = true;
    status.classList.add('is-error');
    status.textContent = fpText(remoteGuestWindow() ? 'filePreview.download.failed' : 'filePreview.copy.failed', { reason: messageOf(reason) });
  } finally { preview.exportJob = null; scheduleRender(); }
}

/** Context menu action to save a copy of the active file like the header button. */
export function saveShownFileCopy(): void { void saveCopy(); }

/**
 * Context menu group for reply path links and result file rows offers preview, Save Copy (Download on web) and Copy Path.
 * Called synchronously by providers. Read target and path from element data and defer costly work to run.
 */
export function fileRefMenuGroup(target: FileTarget, path: string, open: () => void): MenuItem[] {
  const busy = app.backendUnavailable || app.restarting;
  return [
    { label: resultText('result.file.open'), icon: 'arrow-square-out', disabled: busy ? contextText('contextMenu.blocked.busy') : undefined, run: open },
    fileRefSaveItem(target),
    { label: fpText('filePreview.path.copyAction'), run: () => copyPath(path) },
  ];
}

/** Single-target Save Copy item (Download on web) added by shared file menu consumers such as reply path links. */
export function fileRefSaveItem(target: FileTarget): MenuItem {
  return { label: remoteGuestWindow() ? shellText('shell.fileDownload') : shellText('shell.fileSaveCopy'),
    disabled: saveBlocked() ? contextText('contextMenu.blocked.busy') : undefined, run: () => { void saveFileCopyOf(target); } };
}

/**
 * Save one target without opening the file panel (download on web) from reply path or result file context menus.
 * Use the header button's notifications for results, cancellation and failure.
 */
export async function saveFileCopyOf(target: FileTarget): Promise<void> {
  if (saveBlocked()) return;
  refSaving = true;
  scheduleRender();
  try {
    const saved = await window.lair.saveFileCopy(target);
    toast(saved ? fpText(remoteGuestWindow() ? 'filePreview.download.started' : 'filePreview.copy.saved', { path: saved.path, size: saved.size.toLocaleString(uiLocale()) }) : fpText('filePreview.copy.cancelled'), 6000);
  } catch (reason) {
    toast(fpText(remoteGuestWindow() ? 'filePreview.download.failed' : 'filePreview.copy.failed', { reason: messageOf(reason) }), 6000);
  } finally { refSaving = false; scheduleRender(); }
}

/**
 * Version history folder and slash-separated relative path for the displayed file.
 * Available only inside the working folder for project, result and working folder files.
 */
export function versionTarget(tab: FileTab | undefined): { folder: string; rel: string } | undefined {
  if (!tab || tab.tool || tab.source) return undefined;
  if (tab.project) return { folder: tab.project.folder, rel: tab.project.rel };
  const target = tab.target;
  if (!target) return undefined;
  let abs = '';
  const roots: string[] = [];
  if ('resultPath' in target) {
    abs = target.resultPath;
    const root = app.snapshot?.sessions.find(item => item.id === target.sessionId)?.projectPath;
    if (root) roots.push(root);
  } else if ('workspacePath' in target) abs = target.workspacePath;
  if (!abs) return undefined;
  const project = projectOf(abs);
  if (project) roots.push(project.path);
  for (const root of roots) {
    const base = root.replace(/[\\/]+$/, '');
    if (abs.startsWith(`${base}/`) || abs.startsWith(`${base}\\`)) return { folder: root, rel: abs.slice(base.length + 1).split(/[\\/]/).join('/') };
  }
  return undefined;
}

/** Save Codex-generated images to the conversation working folder from result cards or preview headers. */
export async function saveGeneratedImage(sessionId: string, turnId: string, path: string): Promise<void> {
  try {
    const { saved } = await window.lair.changes({ kind: 'save-generated-image', sessionId, turnId, path });
    if (!saved) throw new Error(fpText('filePreview.image.saveFailedBare'));
    toast(fpText('filePreview.image.saved', { name: saved.name ?? '' }), 3500);
  } catch (reason) { toast(fpText('filePreview.image.saveFailed', { reason: messageOf(reason) }), 5000); }
}

/** Attach a generated image copy and focus that conversation's composer as for version copies. */
export async function askWithGeneratedImage(sessionId: string, turnId: string, path: string): Promise<void> {
  try {
    if (!sessionExists(sessionId)) { toast(fpText('filePreview.image.sessionDeleted'), 3500); return; }
    const pane = peekPane ?? openSession(sessionId, undefined, 'human');
    if (peekPane?.terminal) { toast(fpText('filePreview.image.attachFailedBare')); return; }
    const targetSessionId = peekPane?.sessionId ?? sessionId;
    await refreshPane(pane);
    const { attached } = await window.lair.changes({ kind: 'generated-attach', sessionId, turnId, path, targetSessionId });
    if (!attached) throw new Error(fpText('filePreview.image.attachFailedBare'));
    await refreshPane(pane);
    focusComposer();
    toast(fpText('filePreview.image.attached', { name: attached.name }), 3500);
  } catch (reason) { toast(fpText('filePreview.image.attachFailed', { reason: messageOf(reason) }), 5000); }
}

function generatedHeadTarget(): { sessionId: string; turnId: string; generatedPath: string } | undefined {
  const target = preview.target;
  return target && 'generatedPath' in target ? target : undefined;
}

/**
 * Lock header and result buttons for the same image during save or question actions to prevent overlapping attachments and saves.
 * Header and card share an image key. Roles are head:save, head:ask, card:save and card:ask.
 */
export const generatedGroup = createBusyGroup();
export const generatedKey = (sessionId: string, turnId: string, path: string): string => `${sessionId}|${turnId}|${path}`;

function generatedHeadButton(id: string, label: string, role: 'head:save' | 'head:ask', run: (target: { sessionId: string; turnId: string; generatedPath: string }) => Promise<void>): HTMLButtonElement {
  const button = el<HTMLButtonElement>('file-follow-up').insertAdjacentElement('afterend', node('button', 'file-tab-btn', label)) as HTMLButtonElement;
  button.id = id;
  button.type = 'button';
  button.hidden = true;
  button.addEventListener('click', () => {
    const target = generatedHeadTarget();
    if (!target) return;
    void generatedGroup.run(generatedKey(target.sessionId, target.turnId, target.generatedPath), role, () => run(target));
  });
  return button;
}

/** Attach the viewed file by original reference to that conversation's next request and focus the composer without inserting text. */
async function followUp() {
  const path = preview.path;
  const context = preview.context;
  if (!path || !context?.showFollowUp || app.backendUnavailable || app.restarting) return;
  // Notify instead of attaching to deleted conversations.
  if (context.sessionId && !sessionExists(context.sessionId)) { toast(fpText('filePreview.followUp.sessionDeleted')); return; }
  const returnLibrary = app.libraryOpen;
  const returnMaterials = !returnLibrary && app.materialsOpen;
  leavingPanel(returnLibrary ? 'library' : returnMaterials ? 'materials' : null, returnLibrary ? 'remember' : 'forget');
  closePreviewState(false);
  const backPanel = returnLibrary ? 'library' : returnMaterials ? 'materials' : null;
  setRightPanel(returnMaterials ? { panel: backPanel } : { panel: backPanel, materials: false });
  updateWorkspaceSplit();
  // In quick view attach to the drawer. Otherwise use the file's conversation if available. Switch to its existing pane or load it before attaching.
  let pane = focusedPane();
  if (!peekPane && context.sessionId) {
    pane = openSession(context.sessionId, pane, 'human');
    await refreshPane(pane);
  }
  const ok = await attachWorkspacePath(pane, path);
  if (ok) focusComposer();
  scheduleRender();
}

export function exportBusy() { return Boolean(preview.exportJob); }

/**
 * Reason to dim Attach. Block when the focused pane is a terminal or the file lies outside
 * the conversation's working folder. Return empty text if allowed.
 */
function attachBlockReason(project: NonNullable<FileTab['project']>): string {
  const pane = focusedPane();
  if (pane.terminal) return fpText('filePreview.attach.terminal');
  const folder = paneFolder(pane);
  if (!folder || !insideFolder(joinFolder(project.folder, project.rel), folder)) return fpText('filePreview.attach.outside', { folder: folder ? basename(folder) : '' });
  return '';
}

/** Attach the displayed project file by original reference to the focused conversation's next request and focus the composer. */
async function attachShownFile() {
  const project = preview.tabs[preview.active]?.project;
  if (!project || attachBlockReason(project) || app.backendUnavailable || app.restarting) return;
  const ok = await attachWorkspacePath(focusedPane(), joinFolder(project.folder, project.rel));
  if (ok) focusComposer();
  scheduleRender();
}

/**
 * Show More for non-project previews only with a real path and a working folder path, result path,
 * reply path or original attachment reference. Exclude archived copies, generated images and inline reply images. Remote views require host support signaling.
 */
function outsideMoreShown(tab: FileTab | undefined): boolean {
  if (!tab || tab.project || tab.tool || tab.source || !tab.target || !tab.path || tab.gone) return false;
  if (remoteGuestWindow() && !hostSupports(GUEST_FEATURE_OTHER_FOLDER)) return false;
  const target = tab.target;
  if ('workspacePath' in target || 'resultPath' in target || 'replyPath' in target) return true;
  return 'attachmentId' in target && !target.loose && tab.context?.sourceMode === 'reference';
}

/** Return slash-separated paths relative to root or empty text outside it. Accept both slash styles as in version-folder.ts. */
function relativeUnder(root: string, path: string): string {
  const base = root.replace(/[\\/]+$/, '');
  return path.startsWith(`${base}/`) || path.startsWith(`${base}\\`) ? path.slice(base.length + 1).split(/[\\/]/).join('/') : '';
}

/**
 * Inputs for missing history explanations include temporary status and the equivalent worktree path for original repository files outside a conversation's worktree.
 * Compare strings only without I/O. Opening checks worktree file existence.
 */
function mdChangesHint(path: string | undefined, session: { temporary?: true; worktreeId?: string } | null | undefined): MdChangesHint | undefined {
  if (!session) return undefined;
  const hint: MdChangesHint = {};
  if (session.temporary) hint.temporary = true;
  if (session.worktreeId && path) {
    const worktree = (app.snapshot?.worktrees ?? []).find(item => item.id === session.worktreeId);
    const rel = worktree ? relativeUnder(worktree.sourceRoot, path) : '';
    if (worktree && rel && !relativeUnder(worktree.dir, path)) hint.worktree = { dir: worktree.dir, rel };
  }
  return hint.temporary || hint.worktree ? hint : undefined;
}

/**
 * Put a notice in place of a player that failed. A dropped connection or a missing file reports the same error as an unknown format,
 * so ask for the address again: only a file that still opens is called unsupported.
 */
async function explainMediaError(media: HTMLMediaElement, target: FileTarget, stillCurrent: () => boolean,
  unsupported: 'filePreview.videoUnsupported' | 'filePreview.audioUnsupported', failed: 'filePreview.videoFailed' | 'filePreview.audioFailed') {
  if (!stillCurrent() || !media.isConnected || !media.hasAttribute('src')) return;
  const interrupted = media.error?.code === MediaError.MEDIA_ERR_NETWORK;
  const opens = !interrupted && await window.lair.fileMedia(target).catch(() => null);
  if (!stillCurrent() || !media.isConnected) return;
  releaseMedia(media);
  media.replaceWith(node('p', 'lair-preview-notice', fpText(opens ? unsupported : failed)));
}

/** Stop media, detach URLs and reload to interrupt pending reads. */
function releaseMedia(media: HTMLMediaElement) {
  media.pause();
  media.removeAttribute('src');
  media.load();
}

let browserFocusId: string | undefined;
let browserSessionId: string | undefined;

export function renderPanels() {
  // Quick view transitions and late conversation loads can change targets without resizing panels.
  if (pinned?.peekId && pinned.peekId !== peekPane?.id) unpinTab();
  if (app.panel === 'browser' || browserSurface() === 'window') {
    const focus = focusedPane();
    const sessionId = focus && paneSession(focus)?.id;
    if (browserFocusId !== focus?.id || browserSessionId !== sessionId) {
      browserFocusId = focus?.id;
      browserSessionId = sessionId;
      scheduleBrowser();
    }
  }
  const filePanel = el('file-panel');
  // Schedule active tab scrolling once when a hidden file panel reappears. Read classes only.
  if (app.panel === 'file' && filePanel.classList.contains('hidden')) { tabScrollSig = ''; scheduleActiveTabScroll(); }
  filePanel.classList.toggle('hidden', app.panel !== 'file');
  el('browser-panel').classList.toggle('hidden', app.panel !== 'browser');
  // Settings manages opening, closing and active state. Refresh only the build row below the contents here.
  renderSettingsView(app.snapshot?.about);
  // Keep the settings button dot synchronized with both computers even while closed using class toggles only.
  syncUpdateDot(app.snapshot?.about?.update);
  renderFileLibrary();
  renderWorkMaterials();
  updateWorkspaceSplit();
  const shown = app.panel === 'file' ? preview.tabs[preview.active] : undefined;
  if (shown) syncPreviewActions();
  const project = shown?.project;
  // Project tabs offer Attach and More in place of Save Copy.
  const attach = el<HTMLButtonElement>('file-attach');
  attach.hidden = !project;
  if (project) {
    const reason = attachBlockReason(project);
    attach.disabled = Boolean(reason) || app.backendUnavailable || app.restarting;
    attach.title = reason || fpText('filePreview.path.attach');
    attach.setAttribute('aria-label', attach.title);
  }
  el('file-more-wrap').hidden = !project && !outsideMoreShown(shown);
  // Show browser and file location header buttons only for More targets. Write only changed values on each render.
  syncViewerOpenButtons(project ? { path: project.rel, target: shown?.target ?? { workspacePath: joinFolder(project.folder, project.rel) } }
    : outsideMoreShown(shown) ? { path: shown!.path!, target: shown?.target } : null);
  filePanel.classList.toggle('is-project', Boolean(project));
  filePanel.classList.toggle('is-editing', Boolean(project && preview.editor && currentDoc()?.mode === 'code'));
  // Extend file comparisons to panel edges in changes tabs.
  filePanel.classList.toggle('is-review', shown?.tool?.kind === 'git');
  syncFileWatch();
  const save = el<HTMLButtonElement>('file-save-copy');
  // Allow copying reply paths, images and files outside the working folder. Hide only in project editing.
  save.hidden = !preview.target || Boolean(project) || Boolean(shown?.gone);
  save.disabled = !preview.target || saveBlocked();
  // Buttons beside unsupported format guidance follow the header's disabled state. Scan only on state changes
  // to avoid scanning the panel on every streamed update. Apply saveBlocked to new buttons at creation.
  if (save.disabled !== inlineSaveDisabled) {
    inlineSaveDisabled = save.disabled;
    for (const inline of Array.from(filePanel.querySelectorAll<HTMLButtonElement>('.lair-preview-save'))) inline.disabled = save.disabled;
  }
  // Remote web uses Download for the same button. Preserve progress and failure messages.
  const saveLabel = preview.exportJob ? (preview.exportJob.revision === preview.revision ? shellText('shell.fileSaveCopySaving') : shellText('shell.fileSaveOther'))
    : preview.exportFailed ? shellText('shell.fileSaveRetry') : remoteGuestWindow() ? shellText('shell.fileDownload') : shellText('shell.fileSaveCopy');
  if (save.title !== saveLabel) save.title = saveLabel;
  if (save.getAttribute('aria-label') !== saveLabel) save.setAttribute('aria-label', saveLabel);
  // Show the text header icon only for foreground text with a stored action. Write only changed values during rendering.
  const textAction = el<HTMLButtonElement>('file-text-action');
  const textHidden = !(app.panel === 'file' && preview.active < 0 && textActionRun);
  const textDisabled = textHidden || app.backendUnavailable || app.restarting;
  if (textAction.hidden !== textHidden) textAction.hidden = textHidden;
  if (textAction.disabled !== textDisabled) textAction.disabled = textDisabled;
  const versions = el<HTMLButtonElement>('file-versions');
  versions.hidden = !versionTarget(shown);
  versions.disabled = versions.hidden || app.backendUnavailable || app.restarting;
  const follow = el<HTMLButtonElement>('file-follow-up');
  follow.hidden = !preview.target || !preview.context?.showFollowUp || Boolean(shown?.gone);
  follow.disabled = follow.hidden || app.backendUnavailable || app.restarting;
  // Generated image preview header controls. Hide Save for temporary conversations without working folders.
  const generated = app.panel === 'file' ? generatedHeadTarget() : undefined;
  const genSave = document.getElementById('file-generated-save') as HTMLButtonElement | null;
  const genAsk = document.getElementById('file-generated-ask') as HTMLButtonElement | null;
  const generatedKeyNow = generated ? generatedKey(generated.sessionId, generated.turnId, generated.generatedPath) : '';
  const generatedRunning = Boolean(generated) && generatedGroup.running(generatedKeyNow);
  const generatedEnabled = (): boolean => !app.backendUnavailable && !app.restarting;
  if (genSave) {
    genSave.hidden = !generated || isTemporarySession(generated.sessionId);
    genSave.disabled = generatedRunning || !generatedEnabled();
    if (generated) generatedGroup.paint(generatedKeyNow, 'head:save', genSave, generatedEnabled);
  }
  if (genAsk) {
    genAsk.hidden = !generated;
    genAsk.disabled = generatedRunning || !generatedEnabled();
    if (generated) generatedGroup.paint(generatedKeyNow, 'head:ask', genAsk, generatedEnabled);
  }
  // Show Preview and Code only for Markdown.
  // Show Code and Canvas only for HTML.
  const doc = app.panel === 'file' ? currentDoc() : undefined;
  const mdTab = preview.tabs[preview.active];
  // Clear change highlighting state for closed tabs so reopening follows settings.
  pruneMdChanges(preview.tabs);
  // Resolve only the tab's conversation or the visible conversation as fallback. Defer lookup until needed to avoid per-render work.
  const mdSessionId = mdTab?.context?.sessionId;
  const findMdSession = () => (mdSessionId ? app.snapshot?.sessions.find(session => session.id === mdSessionId) : app.snapshot?.session);
  const mdHistory = mdTab?.project
    ? { folder: mdTab.project.folder, rel: mdTab.project.rel }
    : mdTab?.context?.history
      ? { folder: mdTab.context.history.folder, rel: mdTab.context.history.rel }
      : mdTab?.path && !mdTab.outside
        // Derive missing history locations from real paths for reply links, delegation results, library opens and similar sources.
        ? versionFolder(findMdSession()?.projectPath, mdTab.path)
        : undefined;
  // Show guidance via the button for real files outside conversation folders and registered projects without history locations. Exclude tabs without real paths such as archived copies.
  const mdOutside = !mdHistory && Boolean(mdTab?.path) && (mdTab?.outside === true || outsideMoreShown(mdTab));
  const mdPath = mdTab?.path;
  const mdHint = mdTab && (mdHistory || mdOutside) ? () => mdChangesHint(mdPath, findMdSession()) : undefined;
  const mdPreview = Boolean(doc?.markdown && doc.mode === 'preview');
  const codeView = Boolean(doc && doc.mode === 'code' && !doc.notice);
  if (doc && mdTab && mdPreview) {
    syncMdChanges({ tab: mdTab, text: doc.text, project: mdHistory, outside: mdOutside, hint: mdHint, format: 'md', rerender: rerenderDocBody });
  } else if (doc && mdTab && codeView) {
    const language = doc.markdown ? 'markdown' : doc.language;
    syncMdChanges({
      tab: mdTab,
      text: doc.text,
      project: mdHistory,
      outside: mdOutside,
      hint: mdHint,
      format: 'code',
      highlight: text => (language && text.length <= HIGHLIGHT_MAX_CHARS ? highlightCode(text, language) : undefined),
      wrap: doc.markdown || !language,
      rerender: rerenderDocBody,
    });
  } else syncMdChanges(undefined);
  const modes =doc?.markdown ? ['preview', 'code'] : doc?.html ? ['code', 'canvas'] : [];
  for (const button of [el<HTMLButtonElement>('file-mode-preview'), el<HTMLButtonElement>('file-mode-code'), el<HTMLButtonElement>('file-mode-canvas')]) {
    const on = doc?.mode === button.dataset.mode;
    button.hidden = !modes.includes(button.dataset.mode ?? '');
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  }
  const segment = el('file-mode-seg');
  if (segment.hidden !== !modes.length) segment.hidden = !modes.length;
  if (app.backendUnavailable && preview.target) el('file-preview-content').dataset.stale = 'true';
  // Stop media and interrupt reads when switching to the library hides the viewer.
  // Repopulate the hidden viewer on reopening.
  const hiddenMedia = app.panel === 'file' ? null : el('file-preview-content').querySelector<HTMLMediaElement>('video, audio');
  if (hiddenMedia?.hasAttribute('src')) releaseMedia(hiddenMedia);
  // Skip closed settings since terminal swatches force style computation. Render once via onSettingsShown on opening or page display, then redraw only visible pages.
  if (settingsOpen()) { renderSettings(); }
}

export function wireViewerSplit() {
  restoreRightSplitWidth();
}

export function wireViewerContent() {
  // Stop removed video and audio, including audio removed inside wrappers, and detach URLs to interrupt reads after viewer changes.
  new MutationObserver(records => {
    // Track all content changes centrally. Mark rules editing only when the editor is a direct child.
    const content = el('file-preview-content');
    content.classList.toggle('has-rule-editor', !!content.querySelector(':scope > .lair-rule-editor'));
    for (const record of records) record.removedNodes.forEach(removed => {
      if (removed instanceof HTMLMediaElement) releaseMedia(removed);
      else if (removed instanceof Element) removed.querySelectorAll<HTMLMediaElement>('video, audio').forEach(releaseMedia);
    });
  }).observe(el('file-preview-content'), { childList: true });
}

export function wireViewerControls() {
  el('file-panel-close').addEventListener('click', () => closePreview(true, 'close'));
  // Enlarged panels end just above the shared composer. Track its changing height via a CSS variable.
  const inputArea = document.getElementById('input-area');
  // Write only changed values on #browser-panel to avoid recalculating the #workspace subtree. Use observed sizes to prevent forced layout.
  if (inputArea) new ResizeObserver(entries => {
    const entry = entries[entries.length - 1];
    const height = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? inputArea.getBoundingClientRect().height);
    const value = `${height}px`;
    for (const id of ['browser-panel', 'file-panel']) {
      const panel = document.getElementById(id);
      if (panel && panel.style.getPropertyValue('--input-area-h') !== value) panel.style.setProperty('--input-area-h', value);
    }
  }).observe(inputArea);
  // Close and Esc only hide the panel. Keep tabs, AI activity and user control intact.
  el('browser-panel-close').addEventListener('click', () => setPanel(null));
  el('browser-panel-focus').addEventListener('click', () => setBrowserEnlarged(!browserEnlarged()));
  el('file-panel-focus').addEventListener('click', () => toggleFileFocus());
  el('file-mode-preview').addEventListener('click', () => { void setDocMode('preview'); });
  el('file-mode-code').addEventListener('click', () => { void setDocMode('code'); });
  el('file-mode-canvas').addEventListener('click', () => { void setDocMode('canvas'); });
  mountMdChangesButton(el('file-mode-seg'), { renderMarkdown, markdownBlocks, jumpToTurn, openFile: (folder, rel, opener) => openProjectFile(folder, rel, opener, { pin: true }) });
  // On blocked navigation outside the canvas URL, notify and reload the initial page since the blocked frame retains an error page.
  // Limit repeated notifications and reloads for the same frame to once every three seconds.
  let canvasBlockedAt = 0;
  window.lair.onCanvasBlocked(({ token, url }) => {
    const shown = preview.tabs[preview.active]?.canvas?.url;
    const doc = currentDoc();
    if (app.panel !== 'file' || !(shown?.startsWith(`lair-canvas://${token}/`) || shown?.includes(`/lair/web/grant/${token}/`)) || !doc?.html || doc.mode !== 'canvas'
      || Date.now() - canvasBlockedAt < 3000) return;
    canvasBlockedAt = Date.now();
    let where = '';
    try { const address = new URL(url); where = /^https?:$/.test(address.protocol) ? address.host : address.protocol; } catch { /* Omit the location if the URL cannot be parsed. */ }
    toast(fpText('filePreview.canvas.blocked', { where }));
    el('file-preview-content').querySelector('[data-role="doc-body"]')?.replaceChildren(...docBody(doc));
  });
  el('file-save-copy').addEventListener('click', () => { void saveCopy(); });
  // The text header icon invokes the action retained by setTextMeta.
  el('file-text-action').addEventListener('click', () => { textActionRun?.(); });
  el('file-versions').addEventListener('click', () => {
    const found = versionTarget(preview.tabs[preview.active]);
    if (found) void openChanges(found.folder, el('file-versions'), undefined, { versions: { file: found.rel } });
  });
  el('file-save-copy').innerHTML = icon('download-simple', 16);
  el('file-versions').innerHTML = icon('clock', 16);
  el('file-follow-up').innerHTML = icon('chat-circle', 16);
  el('file-attach').innerHTML = icon('paperclip', 16);
  el('file-more').innerHTML = icon('dots-three', 18);
  el('file-attach').addEventListener('click', () => { void attachShownFile(); });
  wireViewerOpenButtons(() => {
    const info = shownViewerInfo();
    return info?.file ? { folder: info.file.folder, path: info.file.path, source: info.file.source, target: info.file.target } : null;
  });
  // More includes Copy Path and opening options for detected code editors, the default app and Finder.
  el('file-more').addEventListener('click', event => {
    event.stopPropagation();
    const shownTab = preview.tabs[preview.active];
    const project = shownTab?.project;
    if (!project) {
      // Open non-project files by real absolute path. Tell remote users at the top that files open on the connected computer.
      if (!outsideMoreShown(shownTab) || !shownTab?.path) return;
      const path = shownTab.path;
      if (remoteGuestWindow()) wireConnectedName();
      const html = { folder: '', path, source: 'path' as const, target: shownTab.target };
      void showEditorMenu(el('file-more-wrap'), el('file-more'), '', path, () => undefined, 'path',
        [{ label: fpText('filePreview.path.copyAction'), run: () => copyPath(path) },
          ...browserItem(html).map(item => ({ label: item.label, disabled: item.disabled, run: () => openHtmlInBrowser(html) })),
          ...(preview.target && !saveBlocked()
            ? [{ label: remoteGuestWindow() ? shellText('shell.fileDownload') : shellText('shell.fileSaveCopy'), run: () => { void saveCopy(); } }] : [])],
        remoteGuestWindow() ? fpText('filePreview.outside.remoteNote', { computer: computerName() }) : undefined);
      return;
    }
    const abs = joinFolder(project.folder, project.rel);
    const html = { folder: project.folder, path: project.rel, source: 'files' as const, target: shownTab?.target ?? { workspacePath: abs } };
    void showEditorMenu(el('file-more-wrap'), el('file-more'), project.folder, project.rel, () => preview.editor?.line() ?? project.line, 'files',
      [{ label: fpText('filePreview.path.copyAction'), run: () => copyPath(abs) },
        ...browserItem(html).map(item => ({ label: item.label, disabled: item.disabled, run: () => openHtmlInBrowser(html) }))]);
  });
  el('file-follow-up').addEventListener('click', () => { void followUp(); });
  generatedHeadButton('file-generated-ask', fpText('filePreview.image.ask'), 'head:ask', target => askWithGeneratedImage(target.sessionId, target.turnId, target.generatedPath));
  generatedHeadButton('file-generated-save', fpText('filePreview.image.save'), 'head:save', target => saveGeneratedImage(target.sessionId, target.turnId, target.generatedPath));
}

export function wireViewerEscape() {
  // Keep the panel open when editor search or menu dismissal already consumed Esc.
  // During Korean composition, Esc cancels composition and leaves the panel open.
  // Exit enlargement only and leave the panel open.
  el('file-panel').addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || composingKey(event)) return;
    event.preventDefault();
    if (rightFocus === 'file') toggleFileFocus(); else closePreview(true, 'back');
  });
  el('browser-panel').addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented && !composingKey(event)) { event.preventDefault(); setPanel(null); } });
}

export function previewOpen() { return app.panel === 'file'; }

/** Git query folder when Git leads the right panel, otherwise null. Used by the top Git button and focus tracking. */
export function gitToolFolder(): string | null {
  const tab = app.panel === 'file' ? preview.tabs[preview.active] : undefined;
  return tab?.tool?.kind === 'git' ? tab.tool.folder : null;
}

export function closePreview(restoreFocus = true, mode: 'back' | 'close' = 'back') {
  if (mode === 'back' && textBack) {
    if (textBack.ticket === preview.revision && preview.active < 0) { textBack.run(); return; }
    textBack = undefined;
  }
  if (mode === 'back' && restoreFromTextOverlay()) {
    const opener = preview.opener;
    if (restoreFocus && opener?.isConnected) opener.focus();
    return;
  }
  const returnLibrary = app.libraryOpen;
  const returnMaterials = !returnLibrary && app.materialsOpen;
  const memory: FilePanelMemory = mode === 'close' || !returnLibrary ? 'forget' : 'remember';
  leavingPanel(returnLibrary ? 'library' : returnMaterials ? 'materials' : null, memory);
  const opener = preview.opener;
  closePreviewState(false);
  setRightPanel({
    panel: returnLibrary ? 'library' : returnMaterials ? 'materials' : null,
    ...(returnLibrary ? {} : { library: false }),
    ...(returnMaterials ? {} : { materials: false }),
  });
  updateWorkspaceSplit();
  scheduleRender();
  // Restore focus after panel display for openers that must reappear, such as library cards.
  if (restoreFocus && opener) requestAnimationFrame(() => { if (opener.isConnected) opener.focus(); });
  scheduleParkedRestore();
}

export function closePanels(restoreFocus = true) {
  if (app.panel === 'file') closePreview(restoreFocus, 'close');
  else if (app.panel === 'browser') setPanel(null);
  else {
    setRightPanel({ panel: null, library: false, materials: false });
    updateWorkspaceSplit();
    scheduleRender();
    scheduleParkedRestore();
  }
}
