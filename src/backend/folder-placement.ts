// Resolve the actual directory to attach using only required values and callbacks in deps.
import type { Project } from '../shared/contracts';
import type { FolderPlace } from '../shared/requests/projects';
import { checkBroad } from './broad-scope';
import { message } from './requests/common';
import { wire, WireError } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';
import { noWorkspaceError } from './file-targets';
import { outsideProblem, sessionPathWithin, validateOutsideProject, within } from './workspace';

export interface PlaceDeps {
  workspaceRoot: string | null | undefined;
  dataDirectory: string;
  projectFor: (path: string) => Project | undefined;
  verifyPlaced: (target: string, project?: Project) => void;
  /** Containing registered project outside the workspace (with ID) or new directory location history (without ID). */
  outsideProject: (path: string) => { path: string; id?: string } | undefined;
  createRealFolder: (name: string) => string;
}

/**
 * Create a directory for new or validate an existing {path, trust} through the add-project flow. Register existing directories outside both the app workspace
 * and registered projects. Trust new directories via location history without registering them, retaining blocked-directory checks. Create no records if creation or validation fails.
 * If only the physical directory remains, include its path in the error. This function does not persist records.
 */
export function placeFolder(place: FolderPlace, name: string, deps: PlaceDeps): { path: string; created: boolean; project?: Project } {
  const root = deps.workspaceRoot;
  if (!root) throw noWorkspaceError();
  if (place !== 'new') {
    let target: string;
    try { target = projectFolder(place.path, place.trust === true, { ...deps, broad: place.broad === true }); }
    catch (error) {
      // Reuse trust within registered external projects. Still check blocked directories.
      // Inherit broad scope consent from project registration (inherited). Keep pseudo-filesystem and data directory checks.
      // Otherwise propagate projectFolder errors including broad scope consent without masking them as trust errors.
      if (place.trust === true || place.broad === true) throw error;
      let outside: string;
      let inherited = false;
      try { outside = validateOutsideProject(place.path, deps.dataDirectory); } catch (inner) {
        if ((inner as { code?: unknown }).code !== 'broad-scope-consent') throw error;
        try { outside = validateOutsideProject(place.path, deps.dataDirectory, { consent: 'inherited' }); } catch { throw error; }
        inherited = true;
      }
      const owner = deps.outsideProject(outside);
      // Inherit broad scope consent only from registered projects with IDs. New directory location history never obtained such consent.
      if (!owner || (inherited && !owner.id)) throw error;
      target = outside;
    }
    const project = deps.projectFor(target);
    deps.verifyPlaced(target, project);
    return { path: target, created: false, ...(project ? { project } : {}) };
  }
  // New directories need no project registration. Location history grants the same standing as workspace and registered project paths.
  const path = deps.createRealFolder(name);
  try {
    if (!within(root, path)) validateOutsideProject(path, deps.dataDirectory);
    deps.verifyPlaced(path);
    return { path, created: true };
  } catch (error) { throw new WireError(wire('wireRequests.service.folderSaveFailedKept', { path, ...wireReason(error) }), `${message(error)} 만든 실제 폴더(${path})는 그대로 남아 있어.`); }
}

/**
 * Validate project registration with checkBroad on canonical paths even within the workspace.
 * Require trust outside the workspace. Broad consent includes trust. If missing, report the broad consent error before any trust error.
 * Apply the same checks to AI app actions and human requests. The gateway supplies consent.
 */
export function projectFolder(path: string, trust: boolean, deps: { workspaceRoot: string | null | undefined; dataDirectory: string; broad?: boolean }): string {
  if (!deps.workspaceRoot) throw noWorkspaceError();
  const options = deps.broad ? { consent: 'human' as const } : {};
  try {
    const inner = sessionPathWithin(deps.workspaceRoot, path, '프로젝트 폴더');
    checkBroad(inner, { dataDirectory: deps.dataDirectory, ...options });
    return inner;
  } catch (error) { if (!outsideProblem(error)) throw error; }
  if (trust) return validateOutsideProject(path, deps.dataDirectory, options);
  try { validateOutsideProject(path, deps.dataDirectory); } catch (error) {
    // For broad scopes allow consent or raise the consent error. Preserve trust error precedence for other rejections.
    if ((error as { code?: unknown }).code === 'broad-scope-consent') {
      if (!deps.broad) throw error;
      return validateOutsideProject(path, deps.dataDirectory, options);
    }
  }
  throw new WireError(wire('wireWork.folder.trustRequired'), '앱 작업 폴더 밖 폴더는 믿고 등록한다고 확인해야 등록할 수 있어.');
}
