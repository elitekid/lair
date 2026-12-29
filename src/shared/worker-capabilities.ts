/**
 * Worker capability types and per-mode requirements.
 * These are requested capabilities. src/backend/delegation/capabilities.ts determines effective engine capabilities.
 */
import type { WorkerModeId } from './role-policy';

/** File reads within the session working directory (scope), writable copy (copy) or disabled (none). */
export type WorkerFiles = 'scope' | 'copy' | 'none';
/** Shell access via read-only sandbox, per-command approval, writable copy or none. */
export type WorkerShell = 'none' | 'read-only' | 'approval' | 'copy';
export type WorkerWrite = 'none' | 'copy';
/** Web access follows session policy or is disabled. */
export type WorkerWeb = 'policy' | 'none';

/** Worker capabilities. No current worker has appTools, priorResults or followup. */
export interface WorkerCapabilities {
  files: WorkerFiles;
  shell: WorkerShell;
  write: WorkerWrite;
  web: WorkerWeb;
  appTools: false;
  priorResults: false;
  followup: false;
  /** False when the engine can read a known path but cannot list folders, find files or search contents. Omitted otherwise. */
  search?: false;
  /** Approximate command output characters delivered to the model, omitted if unknown. */
  commandOutputLimit?: number;
}

/** Required capabilities by mode. Omitted fields such as shellNetwork and ruleFiles are unspecified for that mode. */
export interface ModeRequirement {
  files: WorkerFiles;
  shell: WorkerShell;
  write: WorkerWrite;
  web: WorkerWeb;
  shellNetwork?: boolean;
  appTools?: boolean;
  ruleFiles?: boolean;
}

export const MODE_REQUIREMENTS: Record<WorkerModeId, ModeRequirement> = {
  research: { files: 'scope', shell: 'read-only', write: 'none', shellNetwork: false, web: 'policy', appTools: false, ruleFiles: false },
  generate: { files: 'none', shell: 'none', write: 'none', shellNetwork: false, web: 'none' },
  check: { files: 'scope', shell: 'approval', write: 'none', web: 'none' },
  write: { files: 'copy', shell: 'none', write: 'copy', web: 'none' },
};
