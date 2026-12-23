// AI view command handlers listed in src/shared/screen-ai-commands.ts.
// Handle changes, projects, new chat locations, right panel width, diffs and disabling canvas internet. Combine with editor, file and terminal handlers for registration.
// Reuse user actions without observers. Clean up timers used only for bounded change-review-viewed waits after opening changes (one at a time) and timed file revision reads.
import { PROJECT_FILTER_ACTIVITIES, PROJECT_FILTER_STATES, PROJECT_GROUP_NONE, type ProjectFilterRule } from '../shared/requests/project-groups.js';
import { SCREEN_AI_COMMANDS, type ScreenAiCommandId } from '../shared/screen-ai-commands.js';
import { changesAiState, changesReady, chooseChangesList, rereadChangesForAi, setChangesViewedForAi, setChangesViewForAi, setClosedChangesViewedForAi, viewedMarksFor } from './changes.js';
import { gitPanelMemo, openGit } from './git-panel.js';
import { setMdDiffDisplay } from './md-changes/view.js';
import { turnCanvasInternetOff } from './panels/viewer.js';
import { currentProjectView, DEFAULT_PROJECT_FILTERS, projectFilterList, projectGroupList, resolveProjectView, setProjectView } from './project-view.js';
import { setRightPanelWidth } from './right-split.js';
import { editorBufferEdit, editorBufferRead } from './screen-ai-editor.js';
import { libraryFilter, libraryLayout } from './screen-ai-library.js';
import { done, fail, invalid, num, pageOffset, pagedData, shown, str, type Handler, type HandlerContext, st } from './screen-ai-result.js';
import { terminalClearView, terminalFind } from './screen-ai-terminal.js';
import { projectGroupFoldKey } from './sidebar-list-model.js';
import { app, scheduleRender } from './state.js';
import { } from './view-only.js';
import { chatFolderHere, chatFolderRoot, currentBranch, folderKind, freshBaseCandidates, isolationFor, placeChoice, setBaseChoice, setChatFolderHere, setPlaceChoice, worktreeForFolder, type PlaceChoice } from './worktree-ui.js';

/** Calling chat's working folder or undefined for missing chats. */
const callerFolder = (context: HandlerContext | undefined): string | undefined => (context?.sessionId ? app.snapshot?.sessions.find(item => item.id === context.sessionId)?.projectPath : undefined);

// Changes view

/** Compare folder strings without trailing separators as in changes.ts trimFolder. */
const isSameFolder = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '');

/**
 * Record the folder's uncommitted selection via chooseChangesList before following the Git Changes subtab path shared with palette Git.
 * This overrides remembered base comparisons so worktree subfolder chats open their own lists and subsequent review actions avoid folder mismatch.
 * If comparison still opens switch via setChangesViewForAi({ mode: 'changes' }).
 * Return actual folder for uncommitted lists even while loading, otherwise undefined.
 */
function openChangesList(folder: string): string | undefined {
  chooseChangesList(folder);
  openGit(folder, document.getElementById('file-panel') ?? document.body, 'changes');
  const opened = changesReady();
  if (!opened || !isSameFolder(opened.folder, folder)) return undefined;
  if (opened.view === 'base' && setChangesViewForAi({ mode: 'changes' }) !== 'started') return undefined;
  const after = changesReady();
  return after && isSameFolder(after.folder, opened.folder) && after.view === 'changes' ? after.folder : undefined;
}

const CHANGES_WAIT_MS = 10_000;
const CHANGES_POLL_MS = 100;
/** Finish this far ahead of the main process deadline to allow reply delivery. */
const DEADLINE_MARGIN_MS = 500;

/** Use the earlier of the local timeout and any handler deadline minus margin. */
const callUntil = (context: HandlerContext | undefined): number => Math.min(Date.now() + CHANGES_WAIT_MS, typeof context?.deadline === 'number' ? context.deadline - DEADLINE_MARGIN_MS : Infinity);

/**
 * Wait for a fresh uncommitted list for this opening. Return false on closure, changed folder or view, or passing until.
 * Refresh once after cached rendering because new files may be missing.
 * openGit discards its promise so poll lightweight changesReady briefly. Keep one timer at a time and never reschedule on exit.
 */
function waitChangesList(folder: string, until: number): Promise<boolean> {
  return new Promise(resolve => {
    let reread = false;
    const tick = () => {
      const now = changesReady();
      if (!now || !isSameFolder(now.folder, folder) || now.view !== 'changes') { resolve(false); return; }
      if (now.loaded && !now.fromCache) { resolve(true); return; }
      if (now.loaded && !reread) { reread = true; rereadChangesForAi(); }
      const left = until - Date.now();
      if (left <= 0) { resolve(false); return; }
      setTimeout(tick, Math.min(CHANGES_POLL_MS, left));
    };
    tick();
  });
}

const changeReviewState: Handler = async (args, _pane, context) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const state = changesAiState();
  if (!state) {
    // When closed return only saved review markers for the caller's folder or just open:false for unknown folders.
    // Saved revisions have no current comparison (savedOnly, checked:false per row). Specify pathBase.
    const folder = callerFolder(context);
    if (!folder) return done({ open: false });
    const saved = viewedMarksFor(folder);
    const data = pagedData('viewed', saved.marks, offset, { open: false, savedOnly: true, pathBase: saved.pathBase, total: saved.marks.length, offset });
    return data ? done(data) : fail('failed', st('appActions.screen.readFailed'));
  }
  const sameFolder = callerFolder(context) === state.folder;
  const base = { open: true, view: state.view, scope: state.scope, scopes: state.scopes, baseAvailable: state.baseAvailable, loaded: state.loaded, sameFolder };
  // Exclude changed filenames from other folders.
  if (!sameFolder) return done(base);
  const data = pagedData('files', state.files, offset, { ...base, total: state.files.length });
  return data ? done(data) : fail('failed', st('appActions.screen.readFailed'));
};

const changeReviewSet: Handler = async (args, _pane, context) => {
  const mode = str(args, 'mode');
  const scope = str(args, 'scope');
  const file = str(args, 'file');
  const collapsed = args.collapsed;
  if (mode !== undefined && mode !== 'changes' && mode !== 'base') return invalid('mode', SCREEN_AI_COMMANDS['change-review-set'].args.mode.values);
  if (scope !== undefined && scope !== 'turn' && scope !== 'unstaged' && scope !== 'staged') return invalid('scope', SCREEN_AI_COMMANDS['change-review-set'].args.scope.values);
  if (collapsed !== undefined && (typeof collapsed !== 'boolean' || file === undefined)) return invalid('collapsed');
  if (mode === undefined && scope === undefined && file === undefined) return fail('failed', st('appActions.screen.noChange'));
  if (mode !== undefined && (scope !== undefined || file !== undefined)) return invalid('mode');
  const now = changesAiState();
  const folder = callerFolder(context);
  // For mode:'changes' alone open the caller's Git Changes tab if closed, in another folder or outside list/comparison (history, PR, file revisions or delegation).
  // Switch remembered comparisons to uncommitted changes and return started only after verifying folder and list view.
  if (mode === 'changes' && (!now || (now.view !== 'changes' && now.view !== 'base') || folder !== now.folder)) {
    if (!folder) return fail('failed', st('appActions.screen.noFolder'));
    if (!openChangesList(folder)) return changesReady() ? fail('failed', st('appActions.screen.changesViewUnavailable')) : fail('hidden', st('appActions.screen.changesClosed'));
    return { ok: true, status: 'started', data: { view: 'changes' } };
  }
  if (!now) return fail('hidden', st('appActions.screen.changesClosed'));
  if (folder !== now.folder) return fail('failed', st('appActions.screen.changesOtherFolder'));
  const result = setChangesViewForAi({
    ...(mode !== undefined ? { mode } : {}), ...(scope !== undefined ? { scope } : {}), ...(file !== undefined ? { file } : {}), ...(typeof collapsed === 'boolean' ? { collapsed } : {}),
  });
  if (result === 'closed') return fail('hidden', st('appActions.screen.changesClosed'));
  if (result === 'unavailable') return fail('failed', st('appActions.screen.changesViewUnavailable'));
  if (result === 'missing') return fail('failed', st('appActions.screen.changesFileMissing'));
  if (result === 'uncollapsible') return invalid('collapsed');
  if (result === 'started') return { ok: true, status: 'started' };
  const after = changesAiState();
  const row = file !== undefined ? after?.files.find(item => item.path === file) : undefined;
  return done(after ? { view: after.view, scope: after.scope, ...(row ? { file: shown(row.path, 200), collapsed: row.collapsed } : {}) } : {});
};

const changeReviewViewed: Handler = async (args, _pane, context) => {
  const until = callUntil(context);
  const file = str(args, 'file');
  const viewed = args.viewed;
  if (!file) return invalid('file');
  if (typeof viewed !== 'boolean') return invalid('viewed');
  const folder = callerFolder(context);
  const now = changesReady();
  // Never take over another folder's open view, including Git subtabs such as status.
  if (now && !isSameFolder(folder, now.folder)) return fail('failed', st('appActions.screen.changesOtherFolder'));
  const panel = gitPanelMemo();
  if (!now && panel && !isSameFolder(folder, panel.folder)) return fail('failed', st('appActions.screen.changesOtherFolder'));
  const background = !now && document.hidden;
  if (!now) {
    if (!folder) return fail('failed', st('appActions.screen.noFolder'));
    // Only in visible windows open a closed changes list and await fresh data.
    if (!background) {
      const opened = openChangesList(folder);
      if (!opened) return changesReady() ? fail('failed', st('appActions.screen.changesViewUnavailable')) : fail('hidden', st('appActions.screen.changesClosed'));
      if (!(await waitChangesList(opened, until))) {
        return changesReady() ? fail('failed', st('appActions.screen.changesViewUnavailable'), { timedOut: Date.now() >= until }) : fail('hidden', st('appActions.screen.changesClosed'));
      }
    }
  }
  const outcome = background && folder
    ? await setClosedChangesViewedForAi(folder, file, viewed, until)
    : await setChangesViewedForAi(file, viewed, until, folder);
  if (outcome.result === 'done') return done({ file: shown(outcome.path, 200), viewed: outcome.viewed });
  // Leave markers unchanged if file revisions miss the deadline.
  if (outcome.result === 'late') return fail('failed', st('appActions.screen.changesViewedUnread'), { timedOut: true });
  if (outcome.result === 'closed') return fail('hidden', st('appActions.screen.changesClosed'));
  if (outcome.result === 'unavailable') return fail('failed', st('appActions.screen.changesViewUnavailable'));
  if (outcome.result === 'missing') return fail('failed', st('appActions.screen.changesFileMissing'));
  // A path spanning two lines leaves the file ambiguous.
  if (outcome.result === 'ambiguous') return fail('failed', st('appActions.screen.invalid', { name: 'file' }), { ambiguous: true });
  return fail('failed', st(outcome.result === 'unsaved' ? 'appActions.screen.changesViewedUnsaved' : 'appActions.screen.changesViewedUnread'));
};

// Project view

const projectViewState: Handler = async args => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const resolved = resolveProjectView();
  const selection = resolved.selection;
  // Mark rule-selected groups with selected. Represent no group via rule.noGroup because it lacks a row.
  const picked = new Set<string>(resolved.rule.groupIds ?? []);
  const items = [
    ...projectFilterList().map(filter => ({ type: 'filter', id: filter.id, name: shown(filter.name, 80) })),
    // folderKey enables sidebar-folder-collapsed even for filtered groups missing from the DOM.
    ...projectGroupList().map(group => ({ type: 'group', id: group.id, name: shown(group.name, 80), selected: picked.has(group.id), folderKey: projectGroupFoldKey(group.id) })),
  ];
  const data = pagedData('items', items, offset, {
    selection: selection.kind === 'custom' ? { kind: 'custom' } : { kind: selection.kind, id: selection.id },
    rule: { states: resolved.rule.states ?? [], activity: resolved.rule.activity ?? null, groupCount: picked.size, noGroup: picked.has(PROJECT_GROUP_NONE) },
    defaults: DEFAULT_PROJECT_FILTERS.map(item => item.id), total: items.length,
  });
  return data ? done(data) : fail('failed', st('appActions.screen.readFailed'));
};

const splitList = (text: string): string[] => text.split(',').map(part => part.trim()).filter(Boolean);

const projectViewSet: Handler = async args => {
  const filterId = str(args, 'filterId');
  const states = str(args, 'states');
  const activity = str(args, 'activity');
  const groupIds = str(args, 'groupIds');
  const hasRule = states !== undefined || activity !== undefined || groupIds !== undefined;
  // Accept either a saved or built-in filter ID or ad hoc criteria exclusively.
  if ((filterId !== undefined) === hasRule) return invalid('filterId');

  if (filterId !== undefined) {
    const preset = DEFAULT_PROJECT_FILTERS.find(item => item.id === filterId);
    if (preset) setProjectView({ kind: 'default', id: preset.id });
    else if (projectFilterList().some(item => item.id === filterId)) setProjectView({ kind: 'saved', id: filterId });
    else return fail('failed', st('appActions.screen.projectFilterMissing'));
  } else {
    const wantedStates = splitList(states ?? '');
    const pickedStates = PROJECT_FILTER_STATES.filter(item => wantedStates.includes(item));
    if (pickedStates.length !== new Set(wantedStates).size) return invalid('states', PROJECT_FILTER_STATES);
    const pickedActivity = activity ? PROJECT_FILTER_ACTIVITIES.find(item => item === activity) : undefined;
    if (activity && !pickedActivity) return invalid('activity', PROJECT_FILTER_ACTIVITIES);
    const groups = splitList(groupIds ?? '');
    const known = new Set<string>([...projectGroupList().map(group => group.id), PROJECT_GROUP_NONE]);
    if (groups.some(id => !known.has(id))) return invalid('groupIds');
    const rule: ProjectFilterRule = { ...(pickedStates.length ? { states: pickedStates } : {}), ...(pickedActivity ? { activity: pickedActivity } : {}), ...(groups.length ? { groupIds: groups } : {}) };
    // Empty criteria match everything as in the filter popover.
    setProjectView(Object.keys(rule).length ? { kind: 'custom', rule } : { kind: 'default', id: 'all' });
  }
  const selection = currentProjectView();
  return done({ selection: selection.kind === 'custom' ? { kind: 'custom' } : { kind: selection.kind, id: selection.id } });
};

// New chat location

/** New chat folder and unchanged working folder options for work root panes. These panes lack registered projects and reject projectId. */
const chatFolderPlace = (projectId: string | undefined, place: 'new-folder' | 'here'): Awaited<ReturnType<Handler>> => {
  const root = app.snapshot?.workspace.path;
  if (projectId !== undefined || !root || !chatFolderRoot(root)) return fail('failed', st('appActions.screen.placeUnavailable'));
  setChatFolderHere(root, place === 'here');
  scheduleRender();
  return done({ place: chatFolderHere(root) ? 'here' : 'new-folder' });
};

const newChatPlace: Handler = async args => {
  const projectId = str(args, 'projectId');
  const places = SCREEN_AI_COMMANDS['new-chat-place'].args.place.values;
  const place = places.find(item => item === str(args, 'place'));
  const base = str(args, 'base');
  if (!place) return invalid('place', places);
  if (base !== undefined && (!base || place !== 'worktree')) return invalid('base');
  if (place === 'new-folder' || place === 'here') return chatFolderPlace(projectId, place);
  if (!projectId) return invalid('projectId');
  const project = app.snapshot?.projects.find(item => item.id === projectId);
  if (!project) return fail('failed', st('appActions.screen.projectMissing'));
  const kind = folderKind(project.path);
  if (kind === 'loading') return fail('failed', st('appActions.screen.placeChecking'));
  // Match UI choices. Git repositories offer current folder or new worktree. Others offer current folder or isolated copy.
  const allowed: PlaceChoice[] = kind === 'git' ? ['folder', 'worktree'] : kind === 'plain' ? ['folder', 'copy'] : [];
  if (!allowed.includes(place)) return fail('failed', st('appActions.screen.placeUnavailable'));
  // Validate the base branch against actual candidates before changing location to avoid partial application.
  if (base !== undefined && !(await freshBaseCandidates(project.path)).includes(base)) return fail('failed', st('appActions.screen.placeBaseMissing'));
  setPlaceChoice(project.path, place);
  const now = placeChoice(project.path);
  if (now === place && base !== undefined) setBaseChoice(project.path, base);
  scheduleRender();
  if (now !== place) return fail('failed', st('appActions.screen.notSaved'));
  const isolation = isolationFor(project.path);
  const chosenBase = isolation?.kind === 'worktree' ? isolation.base ?? currentBranch(project.path) : undefined;
  return done({ projectId: project.id, place: now, ...(chosenBase ? { base: shown(chosenBase, 250) } : {}) });
};

// Panel width, diffs and canvas

const rightPanelWidth: Handler = async args => {
  const width = num(args, 'width');
  const reset = args.reset === true;
  if ((width !== undefined) === reset) return invalid('width');
  if (width !== undefined && !Number.isInteger(width)) return invalid('width');
  try {
    const result = setRightPanelWidth(width ?? null);
    return done({ ...result, ...(width !== undefined && result.width !== width ? { clamped: true } : {}) });
  } catch { return fail('failed', st('appActions.screen.notSaved')); }
};

const diffDisplay: Handler = async args => {
  const tabKey = str(args, 'tabKey');
  const sideBySide = args.sideBySide;
  const context = args.context;
  if (!tabKey) return invalid('tabKey');
  if (sideBySide !== undefined && typeof sideBySide !== 'boolean') return invalid('sideBySide');
  if (context !== undefined && typeof context !== 'boolean') return invalid('context');
  if (sideBySide === undefined && context === undefined) return fail('failed', st('appActions.screen.noChange'));
  const result = setMdDiffDisplay(tabKey, { ...(typeof sideBySide === 'boolean' ? { sideBySide } : {}), ...(typeof context === 'boolean' ? { context } : {}) });
  if (result === 'hidden') return fail('hidden', st('appActions.screen.diffNotShown'));
  if (result === 'unsupported') return fail('failed', st('appActions.screen.diffContextUnsupported'));
  return done(result);
};

const canvasInternetOff: Handler = async args => {
  const tabId = str(args, 'tabId');
  if (!tabId) return invalid('tabId');
  const result = await turnCanvasInternetOff(tabId);
  if (result === 'missing') return fail('failed', st('appActions.screen.canvasMissing'));
  if (result === 'failed') return fail('failed', st('appActions.screen.canvasFailed'));
  return done({ internet: false, changed: result === 'off' });
};

export const VIEW_COMMAND_HANDLERS = {
  'change-review-state': changeReviewState,
  'change-review-set': changeReviewSet,
  'change-review-viewed': changeReviewViewed,
  'project-view-state': projectViewState,
  'project-view-set': projectViewSet,
  'editor-buffer-read': editorBufferRead,
  'editor-buffer-edit': editorBufferEdit,
  'new-chat-place': newChatPlace,
  'library-filter': libraryFilter,
  'library-layout': libraryLayout,
  'right-panel-width': rightPanelWidth,
  'diff-display': diffDisplay,
  'terminal-find': terminalFind,
  'terminal-clear-view': terminalClearView,
  'canvas-internet-off': canvasInternetOff,
} satisfies Partial<Record<ScreenAiCommandId, Handler>>;
