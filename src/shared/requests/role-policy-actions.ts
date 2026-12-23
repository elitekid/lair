// Types for reading and saving role-based delegation policies, re-exported by contracts.ts.
import type { RolePolicy } from '../role-policy';

export type RolePolicyActionRequest =
  /**
   * Save the role delegation policy. Set policy to null to clear this scope.
   * project requires projectId and session requires sessionId. Changes apply from the next request onward.
   */
  | { kind: 'set-role-policy'; scope: 'global' | 'project' | 'session'; projectId?: string; sessionId?: string; policy: RolePolicy | null;
    /** Revision when the editor loaded the draft. If present, compare immediately before saving and reject mismatches. Internal callers that omit it (quick settings and settings assistant) skip the check. */
    expectedRevision?: string }
  /**
   * Read the role delegation policy stored at the specified scope (global, project or session) without changes.
   * As in set-role-policy, project requires projectId and session requires sessionId. Pass revision unchanged as expectedRevision to set-role-policy.
   * offset resumes reading the policy JSON at a UTF-16 position.
   */
  | { kind: 'role-policy-read'; scope: 'global' | 'project' | 'session'; projectId?: string; sessionId?: string;
    /** UTF-16 offset. Pass nextOffset from the result. */
    offset?: number };

/**
 * role-policy-read returns scope, revision and read status before the policy text so truncation preserves revision.
 * unreadable appears only when the stored text at this scope cannot be read. The raw text is omitted.
 * policyJson is a bounded slice from offset of the stored policy serialized with JSON.stringify and registration keys masked, or null if unset.
 * policyTotal counts UTF-16 code units in the masked JSON (0 if unset). Pass nextOffset as offset to continue when available.
 * Compare revision across pages. If it changes, restart without offset.
 */
export interface RolePolicyReadResult {
  scope: 'global' | 'project' | 'session';
  projectId?: string;
  sessionId?: string;
  revision: string;
  unreadable?: true;
  policyTotal: number;
  offset: number;
  nextOffset?: number;
  policyJson: string | null;
}
