// Project groups support named collapsible sections, persisted collapse state, header menus,
// a Move to group submenu on project rows and drag and drop. Groups cannot nest and each project belongs to at most one.
// Store window collapse state only under a dedicated hostScoped localStorage key separate from conversation folders and project sections.
// Read group lists and membership from app settings via projectGroupList in project-view.ts.
import type { Project } from '../shared/contracts.js';
import type { ProjectGroup } from '../shared/requests/project-groups.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as commonText } from '../shared/i18n/common.js';
import { icon } from './icon-render.js';
import type { MenuGroup, MenuItem } from './context-menu.js';
import { confirmDialog, toast } from './modals.js';
import { askProjectName, projectGroupList, sendProjectRequest } from './project-view.js';
import { projectGroupFoldKey } from './sidebar-list-model.js';
import { app } from './state.js';
import { hostScoped } from './storage-scope.js';
import { inputOpen } from './view-only.js';
import { escapeHtml, node } from './util.js';

// ---- Persist collapse state ----

const COLLAPSED_KEY = 'lair-next.sidebar.project-groups-collapsed';
/** Dedicated drag type distinct from conversation rows (application/x-lair-session). */
export const PROJECT_DRAG_TYPE = 'application/x-lair-project';

let collapsedIds: Set<string> | null = null;
function collapsedSet(): Set<string> {
  if (collapsedIds) return collapsedIds;
  collapsedIds = new Set();
  try {
    const value: unknown = JSON.parse(localStorage.getItem(hostScoped(COLLAPSED_KEY)) || '[]');
    if (Array.isArray(value)) for (const id of value) if (typeof id === 'string') collapsedIds.add(id);
  } catch { /* Expand all on read failure */ }
  return collapsedIds;
}
/** Return true on save. Apply manual changes for this run even on failure, but report failure for AI screen commands. */
function saveCollapsed(): boolean {
  try { localStorage.setItem(hostScoped(COLLAPSED_KEY), JSON.stringify([...collapsedSet()])); return true; } catch { return false; }
}

/** Whether this window remembers the group as collapsed. */
export function isProjectGroupCollapsed(groupId: string): boolean { return collapsedSet().has(groupId); }

/** Rendered group section or null. */
function drawnSection(groupId: string): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>('.folder-section.project-group')).find(item => item.dataset.projectGroupId === groupId) ?? null;
}

function paintCollapsed(section: HTMLElement, now: boolean): void {
  const header = section.querySelector<HTMLElement>(':scope > .folder-header');
  const body = section.querySelector<HTMLElement>(':scope > .folder-body');
  section.classList.toggle('collapsed', now);
  const toggle = header?.querySelector('.folder-toggle');
  if (toggle) toggle.innerHTML = icon(now ? 'caret-right' : 'caret-down', 10);
  header?.setAttribute('aria-expanded', String(!now));
  if (body) body.hidden = now;
}

/** Persist collapse changes in this window and update rendered sections in place without rebuilding the list. Exclude collapse from the list key. */
export function setProjectGroupCollapsed(groupId: string, now: boolean, options: { /** Roll back and return false on save failure */ requireSave?: boolean } = {}): boolean {
  const set = collapsedSet();
  if (now === set.has(groupId)) return true;
  if (now) set.add(groupId); else set.delete(groupId);
  if (!saveCollapsed() && options.requireSave) {
    if (now) set.delete(groupId); else set.add(groupId);
    return false;
  }
  const section = drawnSection(groupId);
  if (section) paintCollapsed(section, now);
  return true;
}

// ---- Group actions ----

function groupById(groupId: string): ProjectGroup | undefined { return projectGroupList().find(group => group.id === groupId); }

/** Prompt for a new group name and immediately move the project there if projectId is supplied. */
export async function createProjectGroup(projectId?: string): Promise<void> {
  const name = await askProjectName(sidebarText('sidebar.projectGroup.newTitle'), '', sidebarText('sidebar.projectGroup.namePlaceholder'));
  if (!name) return;
  if (!await sendProjectRequest({ kind: 'create-project-group', name, ...(projectId ? { projectId } : {}) })) return;
  const project = projectId ? app.snapshot?.projects.find(item => item.id === projectId) : undefined;
  if (project) toast(sidebarText('sidebar.projectGroup.moved', { name: project.name, group: name }), 3000);
}

/** Rename the group. Skip requests for unchanged names. */
export async function renameProjectGroup(groupId: string): Promise<void> {
  const group = groupById(groupId);
  if (!group) return;
  const name = await askProjectName(sidebarText('sidebar.projectGroup.renameTitle'), group.name, sidebarText('sidebar.projectGroup.namePlaceholder'));
  if (!name || name === group.name) return;
  await sendProjectRequest({ kind: 'update-project-group', groupId, name });
}

/** Move one position up (-1) or down (1). */
export async function moveProjectGroup(groupId: string, move: -1 | 1): Promise<void> {
  await sendProjectRequest({ kind: 'update-project-group', groupId, move });
}

/** Confirm group deletion once. Keep its projects and mark them ungrouped. */
export async function deleteProjectGroup(groupId: string): Promise<void> {
  const group = groupById(groupId);
  if (!group) return;
  const ok = await confirmDialog({ title: sidebarText('sidebar.projectGroup.deleteTitle'), body: sidebarText('sidebar.projectGroup.deleteConfirm', { name: group.name }),
    confirmLabel: sidebarText('sidebar.projectGroup.deleteTitle'), cancelLabel: commonText('common.cancel'), danger: true, defaultCancel: true });
  if (!ok) return;
  if (await sendProjectRequest({ kind: 'delete-project-group', groupId })) {
    if (collapsedSet().delete(groupId)) saveCollapsed();
  }
}

/** Move the project to the group or ungroup with null. Skip if already there. */
export async function moveProjectToGroup(project: Project, groupId: string | null): Promise<void> {
  const groups = projectGroupList();
  const current = project.groupId && groups.some(group => group.id === project.groupId) ? project.groupId : null;
  if (current === groupId) return;
  if (!await sendProjectRequest({ kind: 'set-project-group', projectId: project.id, groupId })) return;
  const target = groupId ? groupById(groupId) : undefined;
  toast(target ? sidebarText('sidebar.projectGroup.moved', { name: project.name, group: target.name }) : sidebarText('sidebar.projectGroup.movedNone', { name: project.name }), 3000);
}

// ---- Menu items ----

/**
 * Group header context menu offers rename, collapse or expand, move up or down (disabled at boundaries) and delete.
 * disabled gives a blocking reason such as read-only mode. Return an empty array for missing groups. Use memory only.
 */
export function projectGroupMenuGroups(groupId: string, disabled?: string): MenuGroup[] {
  const groups = projectGroupList();
  const at = groups.findIndex(group => group.id === groupId);
  if (at < 0) return [];
  const folded = isProjectGroupCollapsed(groupId);
  return [
    [
      { label: sidebarText('sidebar.projectGroup.renameTitle'), disabled, run: () => { void renameProjectGroup(groupId); } },
      { label: sidebarText(folded ? 'sidebar.projectGroup.expand' : 'sidebar.projectGroup.collapse'), run: () => { setProjectGroupCollapsed(groupId, !folded); } },
    ],
    [
      { label: sidebarText('sidebar.projectGroup.moveUp'), disabled: disabled ?? (at === 0 ? sidebarText('sidebar.projectGroup.atTop') : undefined), run: () => { void moveProjectGroup(groupId, -1); } },
      { label: sidebarText('sidebar.projectGroup.moveDown'), disabled: disabled ?? (at === groups.length - 1 ? sidebarText('sidebar.projectGroup.atBottom') : undefined), run: () => { void moveProjectGroup(groupId, 1); } },
    ],
    [{ label: sidebarText('sidebar.projectGroup.delete'), danger: true, disabled, run: () => { void deleteProjectGroup(groupId); } }],
  ];
}

/**
 * Project row Move to group submenu lists groups, ungrouped and new group. Check the current group.
 * disabled gives a blocking reason such as read-only mode.
 */
export function projectGroupMoveItem(project: Project, disabled?: string): MenuItem {
  const groups = projectGroupList();
  const current = project.groupId && groups.some(group => group.id === project.groupId) ? project.groupId : null;
  const submenu: MenuItem[] = groups.map(group => ({
    label: group.name, checked: current === group.id, disabled,
    run: () => { void moveProjectToGroup(project, group.id); },
  }));
  submenu.push({ label: sidebarText('sidebar.projectGroup.none'), checked: current === null, disabled, run: () => { void moveProjectToGroup(project, null); } });
  submenu.push({ label: sidebarText('sidebar.projectGroup.new'), disabled, run: () => { void createProjectGroup(project.id); } });
  return { label: sidebarText('sidebar.projectGroup.moveMenu'), disabled, submenu };
}

// ---- Drag and drop ----

const hasProjectDrag = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes(PROJECT_DRAG_TYPE);

/** Enable project row dragging only outside read-only mode. Use only PROJECT_DRAG_TYPE to distinguish conversation drags. */
export function wireProjectRowDrag(row: HTMLElement, project: Project): void {
  row.draggable = true;
  row.addEventListener('dragstart', event => {
    if (!inputOpen() || !event.dataTransfer) { event.preventDefault(); return; }
    event.dataTransfer.setData(PROJECT_DRAG_TYPE, project.id);
    event.dataTransfer.effectAllowed = 'move';
    row.classList.add('dragging');
    // Show the ungrouped drop zone only during drags.
    document.querySelectorAll<HTMLElement>('.project-group-drop-none').forEach(zone => { zone.hidden = false; });
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging');
    document.querySelectorAll<HTMLElement>('.project-group-drop-none').forEach(zone => { zone.hidden = true; });
    document.querySelectorAll('.project-group-drop.drop-target').forEach(target => target.classList.remove('drop-target'));
  });
}

/** Dropping a project on el moves it to this group or ungroups it for null. */
export function wireProjectDrop(el: HTMLElement, groupId: string | null): void {
  el.classList.add('project-group-drop');
  el.addEventListener('dragover', event => {
    if (!hasProjectDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    el.classList.add('drop-target');
  });
  el.addEventListener('dragleave', event => {
    if (!(event.relatedTarget instanceof Node) || !el.contains(event.relatedTarget)) el.classList.remove('drop-target');
  });
  el.addEventListener('drop', event => {
    if (!hasProjectDrag(event)) return;
    event.preventDefault();
    el.classList.remove('drop-target');
    if (!inputOpen()) return;
    const id = event.dataTransfer?.getData(PROJECT_DRAG_TYPE);
    const project = app.snapshot?.projects.find(item => item.id === id);
    if (project) void moveProjectToGroup(project, groupId);
  });
}

// ---- Group section DOM ----

/** shown counts matching projects, total counts all group projects, attention counts visible projects needing review and filtered indicates active criteria. */
export interface ProjectGroupCounts { shown: number; total: number; attention: number; filtered: boolean }

/**
 * Collapsible group structure matches conversation folder classes .folder-section.project-group > .folder-header.folder-header-band + .folder-body.
 * Show name, count (matched/total when filtered) and attention badge hidden by CSS when expanded like conversation folders. Set data-project-group-id
 * so context menus can call projectGroupMenuGroups. Insert project rows into the returned body. Toggle by header click, Enter or Space.
 */
export function projectGroupSection(group: ProjectGroup, counts: ProjectGroupCounts): { section: HTMLElement; body: HTMLElement } {
  const folded = isProjectGroupCollapsed(group.id);
  const section = node('div', `folder-section project-group${folded ? ' collapsed' : ''}`);
  section.dataset.projectGroupId = group.id;
  section.dataset.folderKey = projectGroupFoldKey(group.id);
  const header = node('div', 'folder-header folder-header-band');
  header.dataset.projectGroupId = group.id;
  header.tabIndex = 0;
  header.setAttribute('role', 'button');
  header.setAttribute('aria-expanded', String(!folded));
  header.setAttribute('aria-label', sidebarText('sidebar.projectGroup.headerAria', { name: group.name }));
  const countText = counts.filtered ? `${counts.shown}/${counts.total}` : String(counts.total);
  const countTitle = counts.filtered ? sidebarText('sidebar.projectGroup.countFilteredTitle', { shown: counts.shown, total: counts.total }) : sidebarText('sidebar.projectGroup.countTitle', { n: counts.total });
  const badge = counts.attention
    ? `<span class="folder-badge"><span class="folder-badge-unread" title="${escapeHtml(sidebarText('sidebar.projectGroup.attentionTitle', { n: counts.attention }))}">${escapeHtml(sidebarText('sidebar.projectGroup.attention', { n: counts.attention }))}</span></span>`
    : '';
  header.innerHTML = `<span class="folder-toggle" aria-hidden="true">${icon(folded ? 'caret-right' : 'caret-down', 10)}</span><span class="folder-name">${icon('folder', undefined, 'ic-inline folder-sec-icon')}`
    + `<span class="folder-label">${escapeHtml(group.name)}</span></span>${badge}<span class="folder-count" title="${escapeHtml(countTitle)}">${escapeHtml(countText)}</span>`;
  const body = node('div', 'folder-body');
  body.hidden = folded;
  const toggle = () => { setProjectGroupCollapsed(group.id, !isProjectGroupCollapsed(group.id)); };
  header.addEventListener('click', toggle);
  header.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target === header) { event.preventDefault(); toggle(); }
  });
  wireProjectDrop(section, group.id);
  section.append(header, body);
  return { section, body };
}

/** Place the drag-only ungrouped drop hint at the list bottom when no ungrouped projects are visible. */
export function projectNoGroupDropZone(): HTMLElement {
  const zone = node('div', 'project-group-drop-none', sidebarText('sidebar.projectGroup.dropNone'));
  zone.hidden = true;
  wireProjectDrop(zone, null);
  return zone;
}

/** Include group order and names in the list key. Omit in-place collapse state. projects includes group membership. */
export function projectGroupsShape(): unknown {
  return projectGroupList();
}
