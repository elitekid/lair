// Project registration and removal use injected values and functions without importing the service or runtime.
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import type { Project, Session, Snapshot, WorktreeRecord } from '../../shared/contracts';
import type { ProjectPlaceRequest } from '../../shared/requests/projects';
import type { ProjectSourceRecord } from '../store';
import { within } from '../workspace';
import { wire, WireError } from '../../shared/i18n/wire';
import { copySession } from '../turn-detail';

export interface ProjectDeps {
  projects: Map<string, Project>;
  sessions: ReadonlyMap<string, Session>;
  /** Maximum number of registered projects. */
  maxProjects: number;
  projectName(path: string): string;
  /** Validate the folder and return its canonical path. broad records user consent in the broad scope dialog. */
  projectFolder(path: string, trust: boolean, broad: boolean): string;
  relinkedTo(project: Project, registered: ReadonlySet<string>): WorktreeRecord[];
  commitWorktree(record: WorktreeRecord): void;
  saveProject(project: Project, relinked: WorktreeRecord[]): void;
  removeProject(projectId: string, unlinked: Session[]): void;
  readProjectSources(projectId: string): ProjectSourceRecord[];
  dropSourceFiles(records: ProjectSourceRecord[], wholeProject?: string): Promise<void>;
  forgetBrowser(sessionIds: string[], folders: string[], projectKeys: string[]): void;
  changed(): void;
  snapshot(): Snapshot;
}

/** Use the folder name, replacing control characters and truncating at 255 characters so record validation cannot block startup. */
export function projectName(path: string): string {
  const name = (basename(path) || path).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '\ufffd');
  return name.slice(0, 255).replace(/[\uD800-\uDBFF]$/, '') || '프로젝트';
}

/** New project record shared by explicit registration and session creation. */
export function newProject(path: string, name: string): Project {
  return { id: randomUUID(), name, path, createdAt: new Date().toISOString() };
}

/** Find an enclosing external project (with ID) or prior new-folder location (no ID or inherited broad consent). Compare stored canonical paths lexically, skip workspace paths and read history lazily. */
export function outsideProjectOf(workspacePath: string | null | undefined, projects: Iterable<Project>, history: () => string[], path: string): { path: string; id?: string } | undefined {
  if (!workspacePath || typeof path !== 'string' || !isAbsolute(path) || within(workspacePath, path)) return undefined;
  const project = [...projects].find(item => within(item.path, path));
  if (project) return project;
  // Previously selected new-folder locations qualify like registered projects. An imported session's projectPath alone is untrusted.
  const historyRoot = history().find(item => within(item, path));
  return historyRoot ? { path: historyRoot } : undefined;
}

// Register each path once. External projects require explicit trust confirmation.
// Removal deletes only the registration and revokes trust for external projects.
export function addProject(deps: ProjectDeps, request: Extract<ProjectPlaceRequest, { kind: 'add-project' }>): Snapshot {
  const path = deps.projectFolder(request.path, request.trust === true, request.broad === true);
  if ([...deps.projects.values()].some(project => project.path === path)) throw new WireError(wire('wireRequests.projects.alreadyRegistered'), '이미 등록한 프로젝트야.');
  registerProject(deps, path);
  return deps.snapshot();
}

/**
 * Register a folder or return the existing project at or above it with created set to false.
 * Share projectFolder validation and registration with addProject. Skip snapshot and let the caller determine trust.
 */
export function ensureProject(deps: ProjectDeps, path: string, trust: boolean): { project: Project; created: boolean } {
  const checked = deps.projectFolder(path, trust, false);
  const existing = [...deps.projects.values()].find(project => project.path === checked || within(project.path, checked));
  if (existing) return { project: existing, created: false };
  return { project: registerProject(deps, checked), created: true };
}

/** Check the limit and register a project for addProject and ensureProject. */
function registerProject(deps: ProjectDeps, path: string): Project {
  if (deps.projects.size >= deps.maxProjects) throw new WireError(wire('wireRequests.service.projectLimit', { max: deps.maxProjects }), `프로젝트는 ${deps.maxProjects}개까지 등록할 수 있어. 안 쓰는 프로젝트를 해제해 줘.`);
  const project = newProject(path, deps.projectName(path));
  // On re-registration, relink worktrees sourced from this path to the new project ID without restoring session membership.
  const relinked = deps.relinkedTo(project, new Set(deps.projects.keys()));
  deps.saveProject(project, relinked);
  for (const record of relinked) deps.commitWorktree(record);
  deps.projects.set(project.id, project);
  deps.changed();
  return project;
}

export function removeProject(deps: ProjectDeps, request: Extract<ProjectPlaceRequest, { kind: 'remove-project' }>): Snapshot {
  removeProjectRecord(deps, request.projectId);
  return deps.snapshot();
}

/** Remove a project without taking a snapshot for every item during import rollback. */
export function removeProjectRecord(deps: ProjectDeps, projectId: string): void {
  const request = { projectId };
  if (!deps.projects.has(request.projectId)) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
  // Clear only projectId on member sessions in the same batch. Preserve organizational folders, working paths and worktree records.
  // Update membership only after saving, keeping active sessions and turns in place.
  const members = [...deps.sessions.values()].filter(session => session.projectId === request.projectId);
  // Exclude temporary sessions from persistence and clear their membership only in memory.
  const unlinked = members.filter(session => !session.temporary).map(session => {
    const next = copySession(session);
    delete next.projectId;
    return next;
  });
  const removedPath = deps.projects.get(request.projectId)!.path;
  const droppedSources = deps.readProjectSources(request.projectId);
  deps.removeProject(request.projectId, unlinked);
  // The store removes source listings in the same transaction. Remove copies and unused archives too. Running requests recheck registration when building the bundle.
  void deps.dropSourceFiles(droppedSources, request.projectId);
  for (const session of members) delete session.projectId;
  deps.projects.delete(request.projectId);
  deps.forgetBrowser([], [], [removedPath]);
  deps.changed();
}
