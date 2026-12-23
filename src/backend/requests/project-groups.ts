// Seven handlers create, update and delete project groups and saved filters and assign projects to groups.
// Store projectGroups and projectFilters in settings and groupId in project records. projectGroupHandlers uses only injected callbacks.
import { randomUUID } from 'node:crypto';
import { WireError, wire } from '../../shared/i18n/wire';
import type { Snapshot } from '../../shared/contracts';
import type { Project } from '../../shared/project';
import { PROJECT_FILTER_MAX, PROJECT_GROUP_MAX, PROJECT_GROUP_NONE, type ProjectFilter, type ProjectFilterRule, type ProjectGroup } from '../../shared/requests/project-groups';
import type { AppSettings } from '../store';
import type { AppRequestHandlers } from './types';

/** Editable settings fields in the commitSettings draft. */
export type ProjectGroupDraft = Pick<AppSettings, 'projectGroups' | 'projectFilters'>;

export interface ProjectGroupDeps {
  /** Read-only in-memory projectGroups. */
  groups(): readonly ProjectGroup[];
  /** Read-only in-memory projectFilters. */
  filters(): readonly ProjectFilter[];
  /** Replace arrays in edit and persist once. Preserve memory on failure. */
  commitSettings(edit: (draft: ProjectGroupDraft) => void): void;
  /** In-memory project by ID, or undefined. */
  project(projectId: string): Project | undefined;
  /** Read-only view of all in-memory projects. */
  projects(): Iterable<Project>;
  /** Save the project before updating memory. Throw on failure and preserve memory. */
  commitProject(next: Project): void;
  /** Broadcast changes. */
  changed(): void;
  /** Current service snapshot. */
  snapshot(): Snapshot;
}

const groupNotFound = (): WireError => new WireError(wire('wireWork.projectGroups.notFound'), '그룹을 찾을 수 없어.');
const filterNotFound = (): WireError => new WireError(wire('wireWork.projectFilters.notFound'), '저장한 필터를 찾을 수 없어.');
const projectNotFound = (): WireError => new WireError(wire('wireWork.projectGroups.projectNotFound'), '그룹으로 옮길 프로젝트를 찾을 수 없어.');

/** Reject duplicate names of the same type after trimming and ignoring case. Skip exceptId. */
function assertNameFree(items: ReadonlyArray<{ id: string; name: string }>, name: string, taken: () => WireError, exceptId?: string): void {
  const key = name.trim().toLowerCase();
  if (items.some(item => item.id !== exceptId && item.name.trim().toLowerCase() === key)) throw taken();
}

const groupNameTaken = (): WireError => new WireError(wire('wireWork.projectGroups.nameTaken'), '같은 이름의 그룹이 이미 있어.');
const filterNameTaken = (): WireError => new WireError(wire('wireWork.projectFilters.nameTaken'), '같은 이름의 필터가 이미 있어.');

export function createProjectGroupRequests(deps: ProjectGroupDeps) {
  /** Save groups and remove projectGroups when empty. */
  const saveGroups = (next: ProjectGroup[]): void => deps.commitSettings(draft => { if (next.length) draft.projectGroups = next; else delete draft.projectGroups; });
  /** Save filters and remove projectFilters when empty. */
  const saveFilters = (next: ProjectFilter[]): void => deps.commitSettings(draft => { if (next.length) draft.projectFilters = next; else delete draft.projectFilters; });
  /** Save the new groupId before changing the in-memory project. */
  const attach = (project: Project, groupId: string | null): void => {
    const next: Project = { ...project };
    if (groupId === null) delete next.groupId; else next.groupId = groupId;
    deps.commitProject(next);
  };
  /** For creation and edits, require at least one condition and restrict groupIds to existing IDs or 'none'. Return a copy without empty fields. */
  const cleanRule = (rule: ProjectFilterRule): ProjectFilterRule => {
    const states = rule.states ?? [];
    const groupIds = rule.groupIds ?? [];
    if (!states.length && !rule.activity && !groupIds.length) throw new WireError(wire('wireWork.projectFilters.ruleEmpty'), '필터에는 조건이 하나 이상 있어야 해.');
    const known = deps.groups();
    if (groupIds.some(id => id !== PROJECT_GROUP_NONE && !known.some(group => group.id === id))) throw groupNotFound();
    return { ...(states.length ? { states: [...states] } : {}), ...(rule.activity ? { activity: rule.activity } : {}), ...(groupIds.length ? { groupIds: [...groupIds] } : {}) };
  };
  return {
    /** Create a group and move the specified project immediately. Verify projectId first and roll back creation if moving fails. */
    createGroup(name: string, projectId?: string): Snapshot {
      const before = deps.groups();
      if (before.length >= PROJECT_GROUP_MAX) throw new WireError(wire('wireWork.projectGroups.tooMany', { max: PROJECT_GROUP_MAX }), `그룹은 ${PROJECT_GROUP_MAX}개까지 만들 수 있어.`);
      assertNameFree(before, name, groupNameTaken);
      const project = projectId === undefined ? undefined : deps.project(projectId);
      if (projectId !== undefined && !project) throw projectNotFound();
      const group: ProjectGroup = { id: randomUUID(), name };
      saveGroups([...before, group]);
      if (project) {
        try { attach(project, group.id); } catch (error) { try { saveGroups([...before]); } catch { /* If rollback also fails, only the group remains. */ } throw error; }
      }
      deps.changed();
      return deps.snapshot();
    },

    /** Rename or move one position within bounds. Skip unchanged writes. */
    updateGroup(groupId: string, name: string | undefined, move: -1 | 1 | undefined): Snapshot {
      const groups = deps.groups();
      const index = groups.findIndex(group => group.id === groupId);
      if (index < 0) throw groupNotFound();
      if (name === undefined && move === undefined) throw new WireError(wire('wireWork.request.projectGroupChange'), '그룹의 이름을 바꾸거나 순서를 옮겨 줘(name, move 중 하나 이상).');
      if (name !== undefined) assertNameFree(groups, name, groupNameTaken, groupId);
      const next = groups.map(group => group.id === groupId && name !== undefined ? { ...group, name } : group);
      const target = move === undefined ? index : index + move;
      if (target !== index && target >= 0 && target < next.length) { const [moved] = next.splice(index, 1); next.splice(target, 0, moved); }
      const same = next.length === groups.length && next.every((group, i) => group.id === groups[i].id && group.name === groups[i].name);
      if (!same) {
        saveGroups(next);
        deps.changed();
      }
      return deps.snapshot();
    },

    /** Delete the group and clear member groupId fields without deleting projects. Stale references resolve as ungrouped even if project writes fail. */
    deleteGroup(groupId: string): Snapshot {
      const groups = deps.groups();
      if (!groups.some(group => group.id === groupId)) throw groupNotFound();
      saveGroups(groups.filter(group => group.id !== groupId));
      try {
        for (const project of [...deps.projects()]) if (project.groupId === groupId) attach(project, null);
      } finally { deps.changed(); }
      return deps.snapshot();
    },

    /** Assign by groupId or ungroup with null. Reject missing groups or projects and skip unchanged writes. */
    setProjectGroup(projectId: string, groupId: string | null): Snapshot {
      const project = deps.project(projectId);
      if (!project) throw projectNotFound();
      if (groupId !== null && !deps.groups().some(group => group.id === groupId)) throw groupNotFound();
      if ((project.groupId ?? null) !== groupId) {
        attach(project, groupId);
        deps.changed();
      }
      return deps.snapshot();
    },

    /** Require at least one of states, activity or groupIds. Accept only existing group IDs or 'none'. */
    createFilter(name: string, rule: ProjectFilterRule): Snapshot {
      const before = deps.filters();
      if (before.length >= PROJECT_FILTER_MAX) throw new WireError(wire('wireWork.projectFilters.tooMany', { max: PROJECT_FILTER_MAX }), `필터는 ${PROJECT_FILTER_MAX}개까지 저장할 수 있어.`);
      assertNameFree(before, name, filterNameTaken);
      saveFilters([...before, { id: randomUUID(), name, rule: cleanRule(rule) }]);
      deps.changed();
      return deps.snapshot();
    },

    /** Change the saved filter name or replace the entire rule. Skip unchanged writes. */
    updateFilter(filterId: string, name: string | undefined, rule: ProjectFilterRule | undefined): Snapshot {
      const filters = deps.filters();
      const found = filters.find(filter => filter.id === filterId);
      if (!found) throw filterNotFound();
      if (name !== undefined) assertNameFree(filters, name, filterNameTaken, filterId);
      const next: ProjectFilter = { ...found, ...(name !== undefined ? { name } : {}), ...(rule !== undefined ? { rule: cleanRule(rule) } : {}) };
      if (next.name !== found.name || JSON.stringify(next.rule) !== JSON.stringify(found.rule)) {
        saveFilters(filters.map(filter => filter.id === filterId ? next : filter));
        deps.changed();
      }
      return deps.snapshot();
    },

    /** Delete only the saved filter, preserving projects and groups. */
    deleteFilter(filterId: string): Snapshot {
      const filters = deps.filters();
      if (!filters.some(filter => filter.id === filterId)) throw filterNotFound();
      saveFilters(filters.filter(filter => filter.id !== filterId));
      deps.changed();
      return deps.snapshot();
    },
  };
}

export type ProjectGroupRequests = ReturnType<typeof createProjectGroupRequests>;

/** Request kinds matching projectGroupHandlers entries. */
export type ProjectGroupKind = 'create-project-group' | 'update-project-group' | 'delete-project-group' | 'set-project-group'
  | 'create-project-filter' | 'update-project-filter' | 'delete-project-filter';

export function projectGroupHandlers(a: ProjectGroupRequests): AppRequestHandlers<ProjectGroupKind> {
  return {
    'create-project-group': request => a.createGroup(request.name, request.projectId),
    'update-project-group': request => a.updateGroup(request.groupId, request.name, request.move),
    'delete-project-group': request => a.deleteGroup(request.groupId),
    'set-project-group': request => a.setProjectGroup(request.projectId, request.groupId),
    'create-project-filter': request => a.createFilter(request.name, request.rule),
    'update-project-filter': request => a.updateFilter(request.filterId, request.name, request.rule),
    'delete-project-filter': request => a.deleteFilter(request.filterId),
  };
}
