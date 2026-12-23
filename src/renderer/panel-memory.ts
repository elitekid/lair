// Remember and restore the right file viewer per screen.
// Share state across workspaces so switching session and project tabs preserves the panel.
// Remember file tabs and project panels for changes, files, search, scripts and browsing. Leave global settings and library panels alone.
// Exclude session-specific text such as handoffs, compaction summaries and instruction files. Persist in screen storage across restarts.
import { browserPanelMemo, openBrowser } from './browser-panel.js';
import { changesOpenFromMemo, changesPanelMemo, type ChangesViewMemo } from './changes.js';
import { filesPanelMemo, restoreFilesPanel } from './files-panel.js';
import { gitPanelMemo, gitSubOf, openGit, type GitSub } from './git-panel.js';
import { migrateScreen, legacyPanelMemo, readPanelStore, writePanelStore } from './pane-tree.js';
import { openProjectFile, openQuietly, openPreview, restoreViewer, viewerMemo, type ViewerMemo } from './panels.js';
import { openScripts, scriptsPanelMemo } from './scripts-panel.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { app, onLeaveFilePanel } from './state.js';

type PanelMemo =
  | { kind: 'viewer'; viewer: ViewerMemo }
  | { kind: 'files'; folder: string; view: 'files' | 'search'; file?: string; line?: number }
  // The changes kind denotes Git. Older records without sub open the changes subtab.
  | ({ kind: 'changes'; folder: string; focus?: string; sub?: GitSub } & ChangesViewMemo)
  | { kind: 'scripts'; folder: string }
  | { kind: 'browser'; folder: string };

/**
 * Store { memo } with null for explicit closure. Only absent storage means migration is pending.
 * On first read import previous per-workspace state once via pane-tree.ts migrateScreen.
 */
let memo: PanelMemo | null = (() => {
  migrateScreen();
  return (readPanelStore()?.memo as PanelMemo | null | undefined) ?? null;
})();
/** A global panel prevented restoration. Preserve saved state unless the viewer has since opened. */
let unrestored = false;

/** Current right file panel or null for global panels and session-specific text. */
function capture(): PanelMemo | null {
  // Remember the independent browser panel only when app.panel is browser.
  if (app.panel === 'browser') {
    const browser = browserPanelMemo();
    return browser ? { kind: 'browser', ...browser } : null;
  }
  if (app.panel !== 'file') return null;
  const viewer = viewerMemo();
  if (viewer) return { kind: 'viewer', viewer };
  const files = filesPanelMemo();
  if (files) return { kind: 'files', ...files };
  const changes = changesPanelMemo();
  if (changes) return { kind: 'changes', ...changes, sub: gitSubOf(changes.folder) };
  const git = gitPanelMemo();
  if (git) return { kind: 'changes', ...git };
  const scripts = scriptsPanelMemo();
  return scripts ? { kind: 'scripts', ...scripts } : null;
}

/** Save the visible panel before closing the window or covering the viewer with a global panel. */
export function rememberPanel() {
  const found = capture();
  if (found) memo = found;
  // Clear only on viewer closure. Preserve the last state when covered by settings or the library.
  else if (app.panel === null) forget(false);
  writePanelStore(memo);
}

/** Record explicit closure when the user closes the viewer. Preserve unrestored state. */
function forget(save = true) {
  if (!memo || unrestored) return;
  memo = null;
  if (save) writePanelStore(memo);
}

/** Restore without moving focus. If a global panel is open leave it and retain saved state. */
export function restorePanel() {
  const found = memo;
  if (!found) return;
  if (app.panel || app.backendUnavailable || app.restarting) { unrestored = true; return; }
  unrestored = false;
  openQuietly(() => {
    if (found.kind === 'viewer') restoreViewer(found.viewer);
    else if (found.kind === 'files') restoreFilesPanel(found.folder, found.view, found.file, found.line);
    else if (found.kind === 'changes') openGit(found.folder, document.body, found.sub ?? 'changes', { focus: found.focus, open: changesOpenFromMemo(found) });
    else if (found.kind === 'browser') openBrowser(found.folder, document.body);
    else void openScripts(found.folder, document.body);
  });
}

/** Before leaving the viewer save its appearance if covered or clear it if closed. */
export function wirePanelMemory() {
  // Even when unrestored, a visible viewer was opened by the user. Its closure or covering now determines saved state.
  onLeaveFilePanel((_next, how) => {
    unrestored = false;
    if (how === 'forget') forget(); else rememberPanel();
  });
}

/** List open workspace files from earlier layouts using original panel records. Click to open in the current panel. */
export function legacyPanelFiles(workspace: string): { label: string; open: () => void }[] {
  const old = legacyPanelMemo(workspace) as PanelMemo | null;
  const found: { label: string; open: () => void }[] = [];
  if (!old || typeof old !== 'object') return found;
  const base = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;
  if (old.kind === 'viewer' && Array.isArray(old.viewer?.tabs)) {
    for (const tab of old.viewer.tabs) {
      if (tab.project) {
        const { folder, rel } = tab.project;
        found.push({ label: tab.name || base(rel), open: () => openProjectFile(folder, rel, document.body, { pin: true }) });
      } else if (tab.target) {
        const { target, context } = tab;
        found.push({ label: tab.name || panesText('panes.panelMemory.file'), open: () => { void openPreview(target, document.body, context); } });
      }
    }
  } else if (old.kind === 'files' && old.file) {
    const { folder, file } = old;
    found.push({ label: base(file), open: () => openProjectFile(folder, file, document.body, { pin: true }) });
  }
  return found;
}
