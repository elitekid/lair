// Populate delegation policy revision, policy project and effective auto-compaction threshold only on conversation view copies.
// Never persist these fields. Accept only required values and callbacks without the service object.
import type { AutoCompactTokens, Project, Session } from '../shared/contracts';
import { policyProject } from './role-policy-resolve';

export interface SessionLayerDeps {
  projects: ReadonlyMap<string, Project>;
  /** Compute delegationPolicy.revision('session', id, inherited). inherited is the project inherited by an unassigned conversation or null. */
  revision(id: string, inherited: Project | null | undefined): string;
  /** Effective auto-compaction threshold for this conversation (null disables it). Resolve layers only in context-cap.ts. */
  autoCompact(view: Session): AutoCompactTokens | null;
}

export function addSessionLayerFields(view: Session & { rolePolicyRaw?: unknown }, deps: SessionLayerDeps): void {
  delete view.rolePolicyRaw; // Never expose raw policy to the UI or remote clients.
  // Select the project once for both revision and view copy so the policy UI matches the backend without normalizing paths itself.
  const shownPolicyProject = view.projectId ? undefined : policyProject(view, deps.projects) ?? null;
  view.rolePolicyRevision = deps.revision(view.id, shownPolicyProject); // View copy only. Never persist.
  if (shownPolicyProject) view.policyProjectId = shownPolicyProject.id;
  view.effectiveAutoCompactTokens = deps.autoCompact(view); // Read-only value resolved through parent, project and global settings, distinct from stored autoCompactTokens.
}
