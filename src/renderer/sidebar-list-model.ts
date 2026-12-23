// Compute collapsible conversation sections (favorites, folders, unfiled) and project group headers without the DOM.
// Share this model between rendering (listBlocks and renderProjectList) and hidden queries (folderFoldRows and projectGroupFoldRows).
// Accept caller inputs to avoid circular imports from sidebar.ts, projects.ts and project-groups.ts.
import type { Project, SessionFolder, SessionSummary } from '../shared/contracts.js';
import { PROJECT_GROUP_NONE, type ProjectGroup } from '../shared/requests/project-groups.js';
import { groupOfProject } from '../logic/project-view.js';
import { isWorking } from './session-working.js';

/** Fold key (data-folder-key) for virtual favorites. */
export const FAV_FOLD_KEY = '__fav__';
/** Fold key (data-folder-key) for virtual unfiled entries, present only when folders exist. */
export const UNFILED_FOLD_KEY = '__unfiled__';
/** Project group fold key prefix. */
export const PROJECT_GROUP_KEY_PREFIX = 'project-group:';

/** Group header fold key (data-folder-key). */
export function projectGroupFoldKey(groupId: string): string { return `${PROJECT_GROUP_KEY_PREFIX}${groupId}`; }
/** Group ID for a group fold key, otherwise null. */
export function projectGroupIdOfKey(key: string): string | null { return key.startsWith(PROJECT_GROUP_KEY_PREFIX) ? key.slice(PROJECT_GROUP_KEY_PREFIX.length) : null; }
/** Is this a virtual conversation section key that can persist folding without a stored folder? */
export function isVirtualFoldKey(key: string): boolean { return key === FAV_FOLD_KEY || key === UNFILED_FOLD_KEY; }

/** Collapsible conversation groups outside search. Rendering determines order within groups. */
export interface SessionListModel {
  favorites: SessionSummary[];
  folders: { folder: SessionFolder; members: SessionSummary[] }[];
  unfiled: SessionSummary[];
  /** Without folders, group by date and omit the unfiled fold key. */
  unfiledAsDates: boolean;
}

/**
 * sessions is scoped and all is unfiltered by scope. When scoped, exclude folders containing only other projects' conversations but keep truly empty folders.
 */
export function sessionListModel(sessions: SessionSummary[], all: SessionSummary[], folders: SessionFolder[], scoped: boolean): SessionListModel {
  const favorites: SessionSummary[] = [];
  const unfiled: SessionSummary[] = [];
  const byFolder = new Map<string, SessionSummary[]>();
  for (const folder of folders) byFolder.set(folder.id, []);
  for (const summary of sessions) {
    if (summary.pinned) favorites.push(summary);
    else {
      const members = summary.folderId && byFolder.get(summary.folderId);
      (members || unfiled).push(summary);
    }
  }
  const shownFolders: SessionListModel['folders'] = [];
  let occupied: Set<string | undefined> | undefined;
  for (const folder of folders) {
    const members = byFolder.get(folder.id)!;
    if (scoped && !members.length) {
      occupied ??= new Set(all.map(summary => summary.folderId));
      if (occupied.has(folder.id)) continue;
    }
    shownFolders.push({ folder, members });
  }
  return { favorites, folders: shownFolders, unfiled, unfiledAsDates: !folders.length };
}

/**
 * Exclude shadow rows promoted to current work from group counts while active or in the delegation grace period.
 * grace is the sidebar.ts delegation grace table from the last render. Share this check between listBlocks and hidden folderFoldRows queries.
 */
export function isActiveShadow(summary: SessionSummary, grace: { has(id: string): boolean }): boolean {
  return isWorking(summary) || grace.has(summary.id);
}

/** One conversation group with a fold header in render order. Preserve the members array for in-place sorting by the renderer. */
export interface SessionFoldGroup { key: string; kind: 'virtual' | 'manual' | 'unfiled'; folder?: SessionFolder; members: SessionSummary[] }

/** Build fold rows for favorites if any, folders, then unfiled if folders and unfiled conversations exist. Date groups (unfiledAsDates) have no fold row. */
export function sessionFoldGroups(model: SessionListModel): SessionFoldGroup[] {
  const groups: SessionFoldGroup[] = [];
  if (model.favorites.length) groups.push({ key: FAV_FOLD_KEY, kind: 'virtual', members: model.favorites });
  for (const { folder, members } of model.folders) groups.push({ key: folder.id, kind: 'manual', folder, members });
  if (!model.unfiledAsDates && model.unfiled.length) groups.push({ key: UNFILED_FOLD_KEY, kind: 'unfiled', members: model.unfiled });
  return groups;
}

/** Project view predicate from projectFilterMatcher in projects.ts. */
export interface ProjectListFilter { active: boolean; matches: (project: Project) => boolean; groupIds: Set<string> }

/** Rendered group header with all members and the matching subset in shown. */
export interface ProjectGroupModel { group: ProjectGroup; members: Project[]; shown: Project[] }

/**
 * Project group headers and matching ungrouped projects. Use an empty groups array for a flat list when groups or projects are absent.
 * When filtered omit groups without matches. Otherwise keep empty groups as drop targets.
 */
export function projectListModel(projects: Project[], groups: ProjectGroup[], filter: ProjectListFilter): { groups: ProjectGroupModel[]; loose: Project[] } {
  if (!projects.length || !groups.length) return { groups: [], loose: projects.filter(filter.matches) };
  const byGroup = new Map<string, Project[]>();
  for (const group of groups) byGroup.set(group.id, []);
  const loose: Project[] = [];
  for (const project of projects) {
    const id = groupOfProject(project, filter.groupIds);
    if (id === PROJECT_GROUP_NONE) {
      if (filter.matches(project)) loose.push(project);
    } else byGroup.get(id)?.push(project);
  }
  const rows: ProjectGroupModel[] = [];
  for (const group of groups) {
    const members = byGroup.get(group.id)!;
    const shown = members.filter(filter.matches);
    if (filter.active && !shown.length) continue;
    rows.push({ group, members, shown });
  }
  return { groups: rows, loose };
}
