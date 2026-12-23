// AI sidebar handlers for sidebar-state, sidebar-layout, sidebar-folder-collapsed and sidebar-history-scope. See src/shared/screen-ai-commands.ts.
// Read DOM and stored state only on demand without observers or timers. Reuse sidebar.ts button, header click and width drag handlers.
// When chats are hidden read and save folder, virtual section and project group collapse state from data without building hidden DOM.
import { t } from '../shared/i18n/app-actions.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { SIDEBAR_MODES } from '../shared/schedule-lists.js';
import { done, fail, invalid, num, pageOffset, pagedData, shown, str, type Handler, st } from './screen-ai-result.js';
import {
  DEFAULT_SIDEBAR_WIDTH, folderCollapsedData, folderFoldRows, historyScopeInfo, foldableFolderSections, setDrawnFolderCollapsed, setFolderCollapsedData, setHistoryScope, setSidebarMode, setSidebarWidthFromAi, sidebarDocks,
  sidebarListVisible, sidebarMode, sidebarWidthDragging, sidebarWidthInfo, type HistoryScope, type SidebarMode,
} from './sidebar.js';
import { isHistoryCollapsed } from './sidebar-fold.js';
import { isProjectGroupCollapsed, setProjectGroupCollapsed } from './project-groups.js';
import { projectGroupList } from './project-view.js';
import { projectGroupIdOfKey } from './sidebar-list-model.js';
import { app } from './state.js';

// Use the mobile contract's SIDEBAR_MODES in generated schedule-lists.ts as the sole source of allowed modes.
const MODES: readonly SidebarMode[] = SIDEBAR_MODES;
const SCOPES: readonly HistoryScope[] = SCREEN_AI_COMMANDS['sidebar-history-scope'].args.scope.values;

/** Shared sidebar-state and sidebar-layout mode, docking, visibility and current element width (null when closed). */
function layoutFacts() {
  const open = app.sidebarOpen;
  const element = document.getElementById('sidebar');
  return { mode: sidebarMode(), docked: sidebarDocks(), open, width: open && element ? Math.round(element.getBoundingClientRect().width) : null, ...sidebarWidthInfo() };
}

/** Look up persisted collapse by key across unfiltered project groups and chat folders. Return null if absent. */
function foldOf(folderKey: string): boolean | null {
  const groupId = projectGroupIdOfKey(folderKey);
  if (groupId === null) return folderCollapsedData(folderKey);
  return projectGroupList().some(group => group.id === groupId) ? isProjectGroupCollapsed(groupId) : null;
}

export const sidebarState: Handler = async args => {
  const folderKey = str(args, 'folderKey');
  if (folderKey !== undefined) {
    const collapsed = foldOf(folderKey);
    if (collapsed === null) return fail('failed', st('appActions.screen.folderUnknown'));
    // shown indicates whether the group is rendered in the visible list.
    const shownNow = sidebarListVisible() && foldableFolderSections().some(section => section.dataset.folderKey === folderKey);
    return done({ folderKey, collapsed, shown: shownNow });
  }
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const visible = sidebarListVisible();
  // Use rendered groups when visible. Otherwise read the same keys and state from data since hidden DOM may be stale. Avoid rebuilding it.
  const folders = visible
    ? foldableFolderSections().map(section => ({
      key: section.dataset.folderKey ?? '',
      label: shown((section.querySelector(':scope > .folder-header .folder-label')?.textContent ?? '').trim(), 80),
      collapsed: section.classList.contains('collapsed'),
      count: Number.parseInt(section.querySelector(':scope > .folder-header .folder-count')?.textContent ?? '', 10) || 0,
    }))
    : folderFoldRows().map(row => ({ key: row.key, label: shown(row.label, 80), collapsed: row.collapsed, count: row.count }));
  const history = historyScopeInfo();
  const data = pagedData('folders', folders, offset, {
    ...layoutFacts(), widthDefault: DEFAULT_SIDEBAR_WIDTH, history: { shown: history.shown, scope: history.scope, collapsed: isHistoryCollapsed() }, foldersHidden: !visible, total: folders.length,
  });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

export const sidebarLayout: Handler = async args => {
  const mode = str(args, 'mode');
  const width = num(args, 'width');
  const reset = args.resetWidth;
  if (reset !== undefined && typeof reset !== 'boolean') return invalid('resetWidth');
  if (mode === undefined && width === undefined && reset !== true) return fail('failed', st('appActions.screen.noChange'));
  if (width !== undefined && reset !== undefined) return invalid('resetWidth');
  if (mode !== undefined && !MODES.includes(mode as SidebarMode)) return invalid('mode', MODES);
  if (width !== undefined && (!Number.isFinite(width) || !Number.isInteger(width))) return invalid('width');
  if (sidebarWidthDragging()) return fail('failed', st('appActions.screen.sidebarWidthDrag'));
  if (mode !== undefined && mode !== sidebarMode()) {
    setSidebarMode(mode as SidebarMode);
    // Reread to verify because failed persistence leaves mode unchanged.
    if (sidebarMode() !== mode) return fail('failed', st('appActions.screen.notSaved'));
  }
  let applied: number | null | undefined;
  if (width !== undefined || reset === true) {
    try { applied = setSidebarWidthFromAi(width ?? null); }
    catch { return fail('failed', st('appActions.screen.notSaved')); }
  }
  return done({ ...layoutFacts(), clamped: width !== undefined && applied !== width });
};

export const sidebarFolderCollapsed: Handler = async args => {
  const folderKey = str(args, 'folderKey');
  const collapsed = args.collapsed;
  if (!folderKey) return invalid('folderKey');
  if (typeof collapsed !== 'boolean') return invalid('collapsed');
  // Validate keys against unfiltered data and persist collapse even when hidden or filtered out. Update only rendered DOM.
  // Store project group strips in group collapse storage separately from lair-collapsed-folders for chat folders.
  const groupId = projectGroupIdOfKey(folderKey);
  if (groupId !== null) {
    if (!projectGroupList().some(group => group.id === groupId)) return fail('failed', st('appActions.screen.folderUnknown'));
    const changed = isProjectGroupCollapsed(groupId) !== collapsed;
    // Group collapse is absent from the list layout key so later renders cannot fix it. setProjectGroupCollapsed repaints the existing strip in place.
    if (changed && !setProjectGroupCollapsed(groupId, collapsed, { requireSave: true })) return fail('failed', st('appActions.screen.foldNotSaved'));
    return done({ folderKey, collapsed, changed });
  }
  const drawn = sidebarListVisible() ? setDrawnFolderCollapsed(folderKey, collapsed) : 'missing';
  const result = drawn === 'missing' ? setFolderCollapsedData(folderKey, collapsed) : drawn;
  if (result === 'missing') return fail('failed', st('appActions.screen.folderUnknown'));
  if (result === 'unsaved') return fail('failed', st('appActions.screen.foldNotSaved'));
  return done({ folderKey, collapsed, changed: result === 'changed' });
};

export const sidebarHistoryScope: Handler = async args => {
  const scope = str(args, 'scope');
  if (!scope || !SCOPES.includes(scope as HistoryScope)) return invalid('scope', SCOPES);
  const before = historyScopeInfo().scope;
  setHistoryScope(scope as HistoryScope);
  const after = historyScopeInfo();
  // Persist even with hidden history as for sidebar-history-collapsed.
  return done({ scope: after.scope, changed: before !== after.scope, shown: after.shown });
};
