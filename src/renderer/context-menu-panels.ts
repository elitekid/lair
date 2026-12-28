// Context menu providers for the right panel and status bar.
// Register file tabs, preview body, browser tabs and status bar with context-menu.ts. Reuse existing button and overflow actions.
// Keep build lightweight and synchronous. Read memory and one data attribute only. Avoid IPC, disk and list scans. Reserve heavy work for run.
import { registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { copyText } from './context-menu-actions.js';
import { fileMenuGroups, type FileMenuSpec } from './file-menu.js';
import { favoriteSpec } from './file-favorite-cache.js';
import { browserItem } from './file-open-actions.js';
import { renameProjectPath, trashProjectPath } from './files-panel.js';
import { memoryRowMenuGroups } from './common-memory.js';
import { browserTabMenuGroups, browserWindowHeaderMenuGroups, browserWindowNoticeMenuGroups, turnTabMenuGroups } from './browser-panel.js';
import { consoleRowMenuGroups, lineRowMenuGroups } from './browser-line-rows.js';
import { candidateMenuGroups } from './browser-empty.js';
import { KEYS, keyOf } from './keys.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { uiZoomAtMax, uiZoomAtMin } from './ui-zoom.js';
import { attachViewerTabByKey, closeViewerTabByKey, closeViewerTabsAround, saveShownFileCopy, shownViewerInfo, textRowMenuGroups, viewerTabInfo, type ViewerTabInfo } from './panels.js';
import { fileFocused, fileInfoMenu, pinViewerTabByKey, saveActiveEditorFor, toggleFileFocus } from './panels/viewer.js';
import { t as fpText } from '../shared/i18n/file-preview.js';
import { remoteGuestWindow } from './view-only.js';
import { hostSupports } from './host-features.js';
import { app, focusedPane } from './state.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { statusBarMenuGroups } from './status-bar.js';
import { representativeMenuGroups } from './role-policy-view.js';
import { accountRowMenuGroups } from './accounts-view.js';
import { updateRowMenuGroups } from './panels/update.js';
import { engineRowMenuGroups } from './context-menu-engines.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as panelsText } from '../shared/i18n/context-menu-panels.js';

/** Leave text inputs, editors and media controls to default menus instead of the blank body menu. */
const BODY_SKIP = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor, audio';

function nonEmpty(groups: MenuGroup[]): MenuGroup[] | null {
  const kept = groups.filter(group => group.length > 0);
  return kept.length ? kept : null;
}

/**
 * Shared file menu description (file-menu.ts), null for tool and text viewer tabs.
 * Hidden paths (archived copies and generated images) lack info.file so omit path actions (viewer.ts outsideMoreShown).
 * Allow chat attachment only for project files. Match button restrictions for pane focus, paths outside the working folder and disconnection.
 * Project files (source 'files') also offer renameProjectPath and trashProjectPath from files-panel.ts. Show shortcuts only where keys is enabled.
 */
function focusedFavoriteSession(): string | undefined {
  const pane = focusedPane();
  return pane.showingNew ? undefined : pane.sessionId;
}

function fileSpec(info: ViewerTabInfo): FileMenuSpec | null {
  if (info.name === undefined) return null;
  const file = info.file;
  const key = info.key;
  return {
    name: info.name,
    ...(info.jump ? { jump: info.jump } : {}),
    ...(file ? {
      abs: file.abs,
      ...(file.source === 'files' ? { rel: file.path } : {}),
      open: { folder: file.folder, path: file.path, source: file.source, line: file.line, ...(file.target ? { target: file.target } : {}) },
    } : {}),
    ...(file?.attach ? { attach: {
      block: file.attach.block || (file.attach.busy ? contextText('contextMenu.blocked.busy') : undefined),
      run: () => { void attachViewerTabByKey(key); },
    } } : {}),
    // Only project files qualify. Conversation files and archived copies outside the working folder cannot be modified or deleted. Both functions handle restrictions and confirmation.
    // Match the tree menu by omitting unadvertised host features (e.g. Node server trash) and actions for uneditable folders.
    // Favorite real paths only for conversation and project files. Use the tab's conversation or fall back to the focused chat pane.
    ...(file?.abs ? favoriteSpec((file.target && 'sessionId' in file.target ? file.target.sessionId : undefined) ?? focusedFavoriteSession(), file.abs) : {}),
    ...(file && file.source === 'files' ? {
      ...(hostSupports('project-edit') ? { rename: { run: () => { void renameProjectPath(file.folder, file.path); } } } : {}),
      ...(hostSupports('project-trash') ? { trash: { run: () => { void trashProjectPath(file.folder, file.path); } } } : {}),
    } : {}),
  };
}

/** Append the surface-specific option to open HTML in a browser after shared groups. */
function browserGroup(info: ViewerTabInfo): MenuItem[] {
  const file = info.file;
  return file ? browserItem({ folder: file.folder, path: file.path, source: file.source, target: file.target }) : [];
}

/** Match the header save-copy button (download on web). Include only when visible (info.save). */
function saveItem(info: ViewerTabInfo): MenuItem[] {
  if (!info.save) return [];
  return [{
    label: remoteGuestWindow() ? shellText('shell.fileDownload') : shellText('shell.fileSaveCopy'),
    disabled: info.save.busy ? contextText('contextMenu.blocked.busy') : undefined,
    run: () => saveShownFileCopy(),
  }];
}

/** Toggle file panel focus using #file-panel-focus wording and behavior. Omit like the button at widths up to 768px. */
function focusItem(): MenuItem[] {
  if (window.matchMedia('(max-width: 768px)').matches) return [];
  return [{ label: panesText(fileFocused() ? 'panes.rightSplit.back' : 'panes.rightSplit.focus'), run: () => toggleFileFocus() }];
}

/** Offer HTML fullscreen covering the monitor for visible video. Read one element only. */
function videoItems(): MenuItem[] {
  const video = document.querySelector<HTMLVideoElement>('#file-panel #file-preview-content video.lair-preview-video');
  if (!video) return [];
  return [{ label: fpText('filePreview.videoFullscreen'), run: () => {
    if (document.fullscreenElement) { void document.exitFullscreen().catch(() => undefined); return; }
    if (document.fullscreenEnabled && typeof video.requestFullscreen === 'function') void video.requestFullscreen().catch(() => undefined);
  } }];
}

function fileTabGroups(el: Element): MenuGroup[] | null {
  const index = Number((el as HTMLElement).dataset.tabIndex);
  const info = Number.isInteger(index) ? viewerTabInfo(index) : null;
  if (!info) return null;
  const key = info.key;
  const close: MenuItem[] = [{ label: commonText('common.close'), shortcut: info.active ? KEYS.closeTab || undefined : undefined, run: () => closeViewerTabByKey(key) }];
  if (info.count > 1) close.push({ label: panelsText('contextMenu.panels.tab.closeOthers'), run: () => closeViewerTabsAround(key, 'others') });
  if (index < info.count - 1) close.push({ label: panelsText('contextMenu.panels.tab.closeRight'), run: () => closeViewerTabsAround(key, 'after') });
  // Pin temporary tabs only. Offer Save only for a writable dirty foreground editor. Recheck tab key, editor and writability on click.
  const keep: MenuItem[] = [];
  if (info.temp) keep.push({ label: panelsText('contextMenu.panels.tab.pin'), run: () => { pinViewerTabByKey(key); } });
  if (info.editorSave) keep.push({ label: commonText('common.save'), shortcut: KEYS.save || undefined, run: () => { saveActiveEditorFor(key); } });
  // Put closing actions first followed by shared file groups.
  const spec = fileSpec(info);
  return nonEmpty([close, keep, focusItem(), info.active ? videoItems() : [], ...(spec ? fileMenuGroups(spec) : []), browserGroup(info), saveItem(info)]);
}

function previewBodyGroups(ctx: { selectionText: string; target: Element }): MenuGroup[] | null {
  // Leave selected text and editor contents to the default menu.
  if (ctx.selectionText || ctx.target.closest(BODY_SKIP)) return null;
  // Reuse the image click handler to open the enlarged view.
  const image = ctx.target.closest<HTMLElement>('img.lair-preview-image');
  const large: MenuGroup = image ? [{ label: contextText('contextMenu.image.open'), icon: 'arrow-square-out', run: () => image.click() }] : [];
  const info = shownViewerInfo();
  if (!info) return nonEmpty([large, videoItems()]);
  const spec = fileSpec(info);
  return nonEmpty([large, focusItem(), videoItems(), ...(spec ? fileMenuGroups(spec) : []), browserGroup(info), saveItem(info)]);
}

export function wirePanelContextMenus(): void {
  // File panel tabs have data-tab-index on each .file-tab. A standalone text viewer title lacks it.
  registerContextMenu({
    selector: '.file-tab[data-tab-index]',
    longPress: true,
    build: el => fileTabGroups(el),
  });

  // Path bar file info chip. Reuse chip and popover actions for details, jumping to message and copying path.
  registerContextMenu({
    selector: '.file-path-source',
    build: () => nonEmpty([fileInfoMenu()]),
  });

  // Shared memory rows (global, project and current conversation) match this closer registration before preview body. Use only stored row actions.
  registerContextMenu({
    selector: '#ai-memory .lair-cm-row[data-id]',
    longPress: true,
    build: el => memoryRowMenuGroups(el, copyText),
  });

  // File rows in auto memory, project instructions and applied rules viewers offer edit, copy path and forget using only stored actions.
  // Pass menu copyText for paths to avoid circular imports between the text viewer and menu actions.
  registerContextMenu({
    selector: '#file-preview-content .lair-text-file',
    longPress: true,
    build: el => textRowMenuGroups(el, copyText),
  });

  // Blank preview body. Tool tabs such as changes, files and search lack file info and return null for their own handlers.
  registerContextMenu({
    selector: '#file-preview-content',
    selectionFallback: true,
    build: (_el, ctx) => previewBodyGroups(ctx),
  });

  // Browser panel tabs. This registration replaces the strip contextmenu handler.
  registerContextMenu({
    selector: '.browser-tab[data-tab-id]',
    longPress: true,
    build: el => browserTabMenuGroups(el),
  });

  // Detached preview browser header in the child document and the app panel's detached viewing notice.
  // A null provider opens nothing when unavailable (web, phone or attached). Leave the panel header detach button without a menu.
  registerContextMenu({
    selector: '.browser-window-header[data-browser-window="header"]',
    build: () => browserWindowHeaderMenuGroups(),
  });
  registerContextMenu({
    selector: '.browser-window-notice[data-browser-window="notice"]',
    build: () => browserWindowNoticeMenuGroups(),
  });

  // Build conversation result card browser tab chips and progress row browser actions from data-session-id, data-tab-id and data-url.
  registerContextMenu({
    selector: '.rc-browser-tab[data-tab-id], .si-browser-view[data-tab-id]',
    longPress: true,
    build: el => turnTabMenuGroups(el),
  });

  // Browser notices under tabs cover blocked navigation including URL copying, download progress, permissions, takeover and login save prompts including follow-ups. Activate existing row buttons.
  registerContextMenu({
    selector: '.browser-line.browser-blocked, .browser-line.browser-download, .browser-line.browser-permission, .browser-line.browser-handoff, .browser-line.browser-vault-offer',
    // Pass menu copyText for URLs to avoid circular imports between rows and menu actions.
    build: el => lineRowMenuGroups(el, copyText),
  });
  // Console errors offer row selection and insertion. Empty screen suggestions offer opening. See context-menu.ts for the narrow .browser-stage exclusion exception.
  registerContextMenu({ selector: '.browser-console-row', build: el => consoleRowMenuGroups(el) });
  registerContextMenu({ selector: '.browser-empty .browser-candidate', build: el => candidateMenuGroups(el) });

  // Representative delegation account row in policy settings. Read engine from data-rp-rep-engine.
  registerContextMenu({
    selector: '#role-policy-editor [data-rp-rep-engine]',
    build: el => representativeMenuGroups(el),
  });

  // Account settings rows for primary login and additional or linked accounts can set the app-wide delegation representative.
  registerContextMenu({
    selector: '#eng-detail-list [data-account-row][data-account-engine]',
    build: el => accountRowMenuGroups(el),
  });

  // About settings update row (upd for this app and connected computer, upd2 for local computer). Offer update checks and the row's primary action.
  registerContextMenu({
    selector: '#update-card, #upd2-row-state, #update-pair-row',
    longPress: true,
    build: el => updateRowMenuGroups(el),
  });

  // Engine rows with data-engine-row in engine and account settings offer recheck, update, details and command copying.
  registerContextMenu({
    selector: '[data-engine-row]',
    longPress: true,
    build: el => engineRowMenuGroups(el),
  });

  // Register the entire status bar once, including Shift+F10 and the menu key when focused inside.
  // Over the zoom field prepend existing zoom in, out and reset commands with shortcuts. Build without IPC.
  registerContextMenu({
    selector: '#status-bar',
    build: (_el, ctx) => {
      const groups = statusBarMenuGroups();
      if (!groups || !ctx.target.closest('[data-cell="zoom"]')) return groups;
      // Disable unavailable directions at limits using only in-memory values.
      const limit = { 'zoom-in': uiZoomAtMax() ? 'panes.zoom.atMax' : '', 'zoom-out': uiZoomAtMin() ? 'panes.zoom.atMin' : '', 'zoom-reset': '' } as const;
      const zoom = (id: 'zoom-in' | 'zoom-out' | 'zoom-reset'): MenuItem => ({
        label: commandsText(`commands.${id}`), shortcut: keyOf(id) || undefined, run: () => window.lair.runMenuCommand(id),
        ...(limit[id] ? { disabled: panesText(limit[id]) } : {}),
      });
      return [[zoom('zoom-in'), zoom('zoom-out'), zoom('zoom-reset')], ...groups];
    },
  });
}
