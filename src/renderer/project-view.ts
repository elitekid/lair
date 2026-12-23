// Project views, filters and per-project totals.
// Manage the view dropdown below sidebar project search, its built-in and saved filters, criteria picker and save action, criteria popover,
// saved filter renaming and deletion, and single-pass conversation totals per project. project-groups.ts handles groups.
// Keep the selected view only in window-specific hostScoped localStorage. Share only saved filters through app settings.
import {
  PROJECT_FILTER_ACTIVITIES, PROJECT_FILTER_STATES, PROJECT_GROUP_NAME_MAX, PROJECT_GROUP_NONE,
  type ProjectFilter, type ProjectFilterActivity, type ProjectFilterRule, type ProjectFilterState, type ProjectGroup,
} from '../shared/requests/project-groups.js';
import type { ProjectGroupRequest } from '../shared/requests/project-groups.js';
import type { Project, SessionSummary, WorktreeView } from '../shared/contracts.js';
import {
  computeProjectStats, effectiveRule as effectiveRuleOf, groupOfProject, projectMatches, ruleIsEmpty, viewClock,
  type ProjectStat, type ViewClock,
} from '../logic/project-view.js';
import { GUEST_FEATURE_SESSION_PROJECT } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as commonText } from '../shared/i18n/common.js';
import { icon } from './icon-render.js';
import { openContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { openPopover } from './popover.js';
import { homeProject } from './project-paths.js';
import { acceptSnapshot, app, metadataBlocked, scheduleRender } from './state.js';
import { hostScoped } from './storage-scope.js';
import { escapeHtml, messageOf, node } from './util.js';
import { } from './view-only.js';

// Re-export pure aggregation and filtering functions from src/logic/project-view.ts for existing renderer imports.
export { groupOfProject, projectMatches, ruleIsEmpty, viewClock };
export type { ProjectStat, ViewClock };

// ---- Read groups and filters from view state ----

const NO_GROUPS: ProjectGroup[] = [];
/** Project groups in array display order or an empty array if absent. */
export function projectGroupList(): ProjectGroup[] { return app.snapshot?.projectGroups ?? NO_GROUPS; }
/** Saved project filters in menu order or an empty array if absent. */
export function projectFilterList(): ProjectFilter[] { return app.snapshot?.projectFilters ?? []; }

/** Send group or filter requests and retain returned state. Return true on success and notify on failure. */
export async function sendProjectRequest(request: ProjectGroupRequest): Promise<boolean> {
  if (metadataBlocked()) { toast(sidebarText(app.backendUnavailable ? 'sidebar.projects.blocked.offline' : 'sidebar.projects.blocked.busy'), 3500); return false; }
  try {
    acceptSnapshot(await window.lair.request(request));
    scheduleRender();
    return true;
  } catch (reason) { toast(messageOf(reason), 5000); return false; }
}

// ---- Per-project totals ----

let statCache: { sessions: unknown; projects: unknown; worktrees: unknown; attention: unknown; map: Map<string, ProjectStat> } | null = null;

// Cache conversation membership because incremental responses create new sessions arrays per snapshot, frequently missing the aggregate cache.
// Store results by conversation ID to avoid repeated linear project scans by homeProject.
// Reuse decisions while projectId, path, worktree, original folder and the project list ID/path signature match.
let projectsSigCache: { projects: unknown; sig: string } | null = null;
let homeMemo: { sig: string; hostKnows: boolean; worktrees: unknown; byId: Map<string, { key: string; id: string }> } | null = null;

/** Rebuild the project ID/path signature only when the array reference changes. */
function projectsSignature(projects: Project[]): string {
  if (projectsSigCache?.projects !== projects) projectsSigCache = { projects, sig: projects.map(project => `${project.id}\n${project.path}`).join('\0') };
  return projectsSigCache.sig;
}

/** Cache homeProject by conversation ID. Return the owning project ID or '' for none. */
export function sessionProjectId(summary: SessionSummary, projects: Project[] | undefined = app.snapshot?.projects, worktrees: WorktreeView[] | undefined = app.snapshot?.worktrees): string {
  if (!projects) return '';
  const hostKnows = hostSupports(GUEST_FEATURE_SESSION_PROJECT);
  const sig = projectsSignature(projects);
  // Invalidate on worktree list reference changes only for older hosts whose rules also consult worktree history.
  const tree = hostKnows ? null : worktrees;
  if (!homeMemo || homeMemo.sig !== sig || homeMemo.hostKnows !== hostKnows || homeMemo.worktrees !== tree) homeMemo = { sig, hostKnows, worktrees: tree, byId: new Map() };
  const key = `${summary.projectId ?? ''}\0${summary.projectPath ?? ''}\0${summary.worktreeId ?? ''}\0${summary.sourceRoot ?? ''}`;
  const known = homeMemo.byId.get(summary.id);
  if (known?.key === key) return known.id;
  const id = homeProject(summary, projects, worktrees ?? [], hostKnows)?.id ?? '';
  homeMemo.byId.set(summary.id, { key, id });
  return id;
}

/**
 * Compute totals by project ID in one conversation pass. Reuse the map while conversation, project, worktree and attention list references match.
 * The '' entry holds conversations without a project in the conversation workspace. Include even projects with no conversations.
 * Match projects.ts newsByWorkspace for busy, attention and unread. Exclude temporary conversations, omit result notices from attention and exclude delegation-only activity from busy.
 */
export function projectStats(): Map<string, ProjectStat> {
  const snapshot = app.snapshot;
  if (!snapshot) return new Map();
  const { sessions, projects, worktrees, attention } = snapshot;
  if (statCache && statCache.sessions === sessions && statCache.projects === projects && statCache.worktrees === worktrees && statCache.attention === attention) return statCache.map;
  const map = computeProjectStats(sessions, projects, attention, summary => sessionProjectId(summary, projects, worktrees));
  statCache = { sessions, projects, worktrees, attention, map };
  return map;
}

// ---- Filter evaluation ----

/** Remove nonexistent group IDs from rules. Empty fields impose no condition. Preserve 'none'. */
export function effectiveRule(rule: ProjectFilterRule, groupIds: ReadonlySet<string> = new Set(projectGroupList().map(group => group.id))): ProjectFilterRule {
  return effectiveRuleOf(rule, groupIds);
}

// ---- Built-in filters and current view ----

export type DefaultProjectFilterId = 'all' | 'attention' | 'recent7';
/** Built-in UI filter constants. label() resolves names in the current language. */
export const DEFAULT_PROJECT_FILTERS: ReadonlyArray<{ id: DefaultProjectFilterId; label: () => string; rule: ProjectFilterRule }> = [
  { id: 'all', label: () => sidebarText('sidebar.projectView.all'), rule: {} },
  { id: 'attention', label: () => sidebarText('sidebar.projectView.attention'), rule: { states: ['attention'] } },
  { id: 'recent7', label: () => sidebarText('sidebar.projectView.recent7'), rule: { activity: '7d' } },
];

/** Current view using a built-in filter, saved filter or ad hoc criteria. */
export type ProjectViewSelection =
  | { kind: 'default'; id: DefaultProjectFilterId }
  | { kind: 'saved'; id: string }
  | { kind: 'custom'; rule: ProjectFilterRule };
const ALL_VIEW: ProjectViewSelection = { kind: 'default', id: 'all' };
const STATES = PROJECT_FILTER_STATES;
const ACTIVITIES = PROJECT_FILTER_ACTIVITIES;

function cleanRule(value: unknown): ProjectFilterRule {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const states = Array.isArray(raw.states) ? STATES.filter(state => (raw.states as unknown[]).includes(state)) : [];
  const activity = ACTIVITIES.find(item => item === raw.activity);
  const groupIds = Array.isArray(raw.groupIds) ? (raw.groupIds as unknown[]).filter((id): id is string => typeof id === 'string') : [];
  return { ...(states.length ? { states } : {}), ...(activity ? { activity } : {}), ...(groupIds.length ? { groupIds } : {}) };
}

let viewCache: ProjectViewSelection | null = null;
function loadView(): ProjectViewSelection {
  try {
    const value = JSON.parse(localStorage.getItem(hostScoped(VIEW_KEY)) || 'null') as { kind?: string; id?: unknown; rule?: unknown } | null;
    if (value?.kind === 'default' && DEFAULT_PROJECT_FILTERS.some(item => item.id === value.id)) return { kind: 'default', id: value.id as DefaultProjectFilterId };
    if (value?.kind === 'saved' && typeof value.id === 'string') return { kind: 'saved', id: value.id };
    if (value?.kind === 'custom') return { kind: 'custom', rule: cleanRule(value.rule) };
  } catch { /* Show all on read failure */ }
  return ALL_VIEW;
}
const VIEW_KEY = 'lair-next.sidebar.project-view';

/** Stored selection. resolveProjectView checks whether the saved filter was deleted. */
export function currentProjectView(): ProjectViewSelection {
  viewCache ??= loadView();
  return viewCache;
}

/** Change the view, save it for this window and redraw. */
export function setProjectView(view: ProjectViewSelection): void {
  viewCache = view;
  try { localStorage.setItem(hostScoped(VIEW_KEY), JSON.stringify(view)); } catch { /* Start with all next run if persistence fails */ }
  scheduleRender();
}

/** Current view name and rules, falling back to all for missing saved filters. active indicates any applied criterion. */
export interface ResolvedProjectView { selection: ProjectViewSelection; name: string; rule: ProjectFilterRule; active: boolean }
export function resolveProjectView(): ResolvedProjectView {

  const selection = currentProjectView();
  const groupIds = new Set(projectGroupList().map(group => group.id));
  let name = DEFAULT_PROJECT_FILTERS[0]!.label();
  let rule: ProjectFilterRule = {};
  let shown = selection;
  if (selection.kind === 'default') {
    const found = DEFAULT_PROJECT_FILTERS.find(item => item.id === selection.id) ?? DEFAULT_PROJECT_FILTERS[0]!;
    name = found.label(); rule = found.rule;
  } else if (selection.kind === 'saved') {
    const found = projectFilterList().find(item => item.id === selection.id);
    if (found) { name = found.name; rule = found.rule; } else shown = ALL_VIEW;
  } else {
    name = sidebarText('sidebar.projectView.custom'); rule = selection.rule;
  }
  rule = effectiveRule(rule, groupIds);
  const active = !ruleIsEmpty(rule);
  if (!active && shown.kind === 'custom') { name = DEFAULT_PROJECT_FILTERS[0]!.label(); shown = ALL_VIEW; }
  return { selection: shown, name, rule, active };
}

/** Include current view and saved filter names and criteria in the list key. Rebuild only on change. */
export function projectViewShape(): unknown {
  return [currentProjectView(), projectFilterList()];
}

// ---- View row ----

/** Recreate the named view dropdown on each list render. Include a clear button only with active criteria. */
export function projectViewLine(): HTMLElement {
  const resolved = resolveProjectView();
  const line = node('div', `project-view-line${resolved.active ? ' is-active' : ''}`);
  const button = node('button', 'project-view-button') as HTMLButtonElement;
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', sidebarText('sidebar.projectView.aria', { name: resolved.name }));
  button.title = resolved.name;
  button.innerHTML = `<span class="project-view-prefix">${escapeHtml(sidebarText('sidebar.projectView.prefix'))}</span><span class="project-view-name">${escapeHtml(resolved.name)}</span>${icon('caret-down', 12, 'ic-inline')}`;
  button.addEventListener('click', () => { openProjectViewMenu(button); });
  line.append(button);
  if (resolved.active) {
    const clear = node('button', 'icon-btn project-view-clear') as HTMLButtonElement;
    clear.type = 'button';
    clear.title = sidebarText('sidebar.projectView.clear');
    clear.setAttribute('aria-label', sidebarText('sidebar.projectView.clear'));
    clear.innerHTML = icon('x', 12);
    clear.addEventListener('click', () => { setProjectView(ALL_VIEW); });
    line.append(clear);
  }
  return line;
}

// ---- View menu ----

/** Build shared menu groups from memory only for built-in filters, saved filters, choosing and saving criteria, and renaming or deleting the selected saved filter. */
export function projectViewMenuGroups(): MenuGroup[] {
  const resolved = resolveProjectView();
  const selected = resolved.selection;
  const defaults: MenuItem[] = DEFAULT_PROJECT_FILTERS.map(item => ({
    label: item.label(),
    checked: selected.kind === 'default' && selected.id === item.id,
    run: () => { setProjectView({ kind: 'default', id: item.id }); },
  }));
  const saved = projectFilterList();
  const savedItems: MenuItem[] = saved.map(filter => ({
    label: filter.name,
    checked: selected.kind === 'saved' && selected.id === filter.id,
    run: () => { setProjectView({ kind: 'saved', id: filter.id }); },
  }));
  const tail: MenuItem[] = [
    { label: sidebarText('sidebar.projectView.pick'), run: ctx => { openProjectViewPopover(anchorOf(ctx.target)); } },
    { label: sidebarText('sidebar.projectView.save'), disabled: resolved.active ? undefined : sidebarText('sidebar.projectView.saveNeedRule'), run: () => { void saveCurrentProjectView(); } },
  ];
  const groups: MenuGroup[] = [defaults, savedItems, tail];
  // Shared menus cannot nest twice. Put rename and delete directly in the final section only when viewing a saved filter.
  const current = selected.kind === 'saved' ? saved.find(filter => filter.id === selected.id) : undefined;
  if (current) {
    groups.push([
      { label: sidebarText('sidebar.projectView.renameNamed', { name: current.name }), run: () => { void renameProjectFilter(current.id); } },
      { label: sidebarText('sidebar.projectView.deleteNamed', { name: current.name }), danger: true, run: () => { void deleteProjectFilter(current.id); } },
    ]);
  }
  return groups;
}

/** Find the popover anchor view button from the menu opener, using its replacement after list redraw. */
function anchorOf(target: Element): HTMLElement {
  const live = document.querySelector<HTMLElement>('.project-view-button');
  return live ?? (target as HTMLElement);
}

/** Open below the button and return true on success. Restore button aria-expanded on close. */
export function openProjectViewMenu(anchor: HTMLElement): boolean {
  const opened = openContextMenu(projectViewMenuGroups(), anchor, {
    title: sidebarText('sidebar.projectView.menuTitle'),
    onClose: () => { anchor.setAttribute('aria-expanded', 'false'); },
  });
  if (opened) anchor.setAttribute('aria-expanded', 'true');
  return opened;
}

// ---- Saved filter actions ----

/** Trim the name from promptModal and return null on cancellation or empty input. */
export async function askProjectName(title: string, value: string, placeholder: string): Promise<string | null> {
  const answer = await promptModal({ title, value, placeholder, maxLength: PROJECT_GROUP_NAME_MAX });
  const name = answer?.normalize('NFC').trim() ?? '';
  return name || null;
}

/** Name and save current criteria, then select the filter immediately. With no criteria show guidance only. */
export async function saveCurrentProjectView(): Promise<void> {
  const rule = resolveProjectView().rule;
  if (ruleIsEmpty(rule)) { toast(sidebarText('sidebar.projectView.saveNeedRule'), 4000); return; }
  const name = await askProjectName(sidebarText('sidebar.projectView.saveTitle'), '', sidebarText('sidebar.projectView.namePlaceholder'));
  if (!name) return;
  if (!await sendProjectRequest({ kind: 'create-project-filter', name, rule })) return;
  const made = projectFilterList().find(filter => filter.name === name);
  if (made) setProjectView({ kind: 'saved', id: made.id });
}

/** Rename saved filters only when the name changes. */
export async function renameProjectFilter(filterId: string): Promise<void> {
  const filter = projectFilterList().find(item => item.id === filterId);
  if (!filter) return;
  const name = await askProjectName(sidebarText('sidebar.projectView.renameTitle'), filter.name, sidebarText('sidebar.projectView.namePlaceholder'));
  if (!name || name === filter.name) return;
  await sendProjectRequest({ kind: 'update-project-filter', filterId, name });
}

/** Confirm deletion once. Return to all if the deleted filter was selected. */
export async function deleteProjectFilter(filterId: string): Promise<void> {
  const filter = projectFilterList().find(item => item.id === filterId);
  if (!filter) return;
  const ok = await confirmDialog({ title: sidebarText('sidebar.projectView.deleteTitle'), body: sidebarText('sidebar.projectView.deleteConfirm', { name: filter.name }),
    confirmLabel: sidebarText('sidebar.projectView.deleteTitle'), cancelLabel: commonText('common.cancel'), danger: true, defaultCancel: true });
  if (!ok) return;
  if (await sendProjectRequest({ kind: 'delete-project-filter', filterId })) {
    const selection = currentProjectView();
    if (selection.kind === 'saved' && selection.id === filterId) setProjectView(ALL_VIEW);
  }
}

// ---- Criteria popover ----

/**
 * Offer four status checkboxes, recent activity radio buttons and group checkboxes including ungrouped. Apply switches to ad hoc criteria and closes
 * or shows all for empty criteria. Anchor below the button and dismiss on outside click or Escape via popover.ts.
 */
export function openProjectViewPopover(anchor: HTMLElement): void {
  const current = resolveProjectView().rule;
  const groups = projectGroupList();
  const pop = node('div', 'project-view-pop');
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', sidebarText('sidebar.projectView.pop.aria'));
  pop.append(node('div', 'project-view-pop-title', sidebarText('sidebar.projectView.pop.title')));

  const stateLabels: Record<ProjectFilterState, string> = {
    attention: sidebarText('sidebar.projectView.pop.state.attention'),
    running: sidebarText('sidebar.projectView.pop.state.running'),
    unread: sidebarText('sidebar.projectView.pop.state.unread'),
    failed: sidebarText('sidebar.projectView.pop.state.failed'),
  };
  const activityLabels: Record<ProjectFilterActivity, string> = {
    today: sidebarText('sidebar.projectView.pop.activity.today'),
    '7d': sidebarText('sidebar.projectView.pop.activity.7d'),
    '30d': sidebarText('sidebar.projectView.pop.activity.30d'),
  };

  const section = (title: string): HTMLElement => {
    const box = node('div', 'project-view-pop-section');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', title);
    box.append(node('div', 'project-view-pop-label', title));
    pop.append(box);
    return box;
  };
  const choice = (box: HTMLElement, type: 'checkbox' | 'radio', name: string, label: string, checked: boolean): HTMLInputElement => {
    const row = node('label', 'project-view-pop-row');
    const input = node('input') as HTMLInputElement;
    input.type = type; input.name = name; input.checked = checked;
    row.append(input, node('span', 'project-view-pop-text', label));
    box.append(row);
    return input;
  };

  const stateBox = section(sidebarText('sidebar.projectView.pop.states'));
  const stateInputs = STATES.map(state => ({ state, input: choice(stateBox, 'checkbox', 'state', stateLabels[state], Boolean(current.states?.includes(state))) }));

  const activityBox = section(sidebarText('sidebar.projectView.pop.activity'));
  const activityInputs = [
    { value: undefined as ProjectFilterActivity | undefined, input: choice(activityBox, 'radio', 'activity', sidebarText('sidebar.projectView.pop.activity.any'), !current.activity) },
    ...ACTIVITIES.map(value => ({ value: value as ProjectFilterActivity | undefined, input: choice(activityBox, 'radio', 'activity', activityLabels[value], current.activity === value) })),
  ];

  const groupBox = section(sidebarText('sidebar.projectView.pop.groups'));
  const groupInputs: Array<{ id: string; input: HTMLInputElement }> = [];
  if (groups.length) {
    for (const group of groups) groupInputs.push({ id: group.id, input: choice(groupBox, 'checkbox', 'group', group.name, Boolean(current.groupIds?.includes(group.id))) });
    groupInputs.push({ id: PROJECT_GROUP_NONE, input: choice(groupBox, 'checkbox', 'group', sidebarText('sidebar.projectGroup.none'), Boolean(current.groupIds?.includes(PROJECT_GROUP_NONE))) });
  } else groupBox.append(node('div', 'project-view-pop-empty', sidebarText('sidebar.projectView.pop.noGroups')));

  const apply = node('button', 'project-view-pop-apply', sidebarText('sidebar.projectView.pop.apply')) as HTMLButtonElement;
  apply.type = 'button';
  pop.append(apply);
  document.body.append(pop);

  const place = () => {
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(260, window.innerWidth - 12);
    pop.style.position = 'fixed';
    pop.style.width = `${width}px`;
    pop.style.left = `${Math.round(Math.max(6, Math.min(rect.left, window.innerWidth - width - 6)))}px`;
    const below = rect.bottom + 4;
    pop.style.top = `${Math.round(Math.max(6, Math.min(below, window.innerHeight - pop.offsetHeight - 6)))}px`;
  };
  const handle = openPopover({
    anchor, content: pop, place,
    onClose: () => { pop.remove(); },
  });
  if (!handle) { pop.remove(); return; }
  apply.addEventListener('click', () => {
    const states = stateInputs.filter(item => item.input.checked).map(item => item.state);
    const activity = activityInputs.find(item => item.input.checked)?.value;
    const groupIds = groupInputs.filter(item => item.input.checked).map(item => item.id);
    const rule: ProjectFilterRule = { ...(states.length ? { states } : {}), ...(activity ? { activity } : {}), ...(groupIds.length ? { groupIds } : {}) };
    setProjectView(ruleIsEmpty(rule) ? ALL_VIEW : { kind: 'custom', rule });
    handle.close();
  });
  pop.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.target instanceof HTMLInputElement) { event.preventDefault(); apply.click(); }
  });
  (pop.querySelector<HTMLElement>('input') ?? apply).focus({ preventScroll: true });
}
