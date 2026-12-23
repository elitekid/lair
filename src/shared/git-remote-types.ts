// Git remote status and header badge result types (read-remote and read-badge), re-exported by contracts.ts. Keep decision logic elsewhere.
import type { GIT_FAILURE_CODES } from './schedule-lists';
export interface GitChangeBridge {
  onGitChanged?(listener: () => void): () => void;
}
/** Git remote failure categories. The UI supplies the wording. */
export type GitFailureCode = (typeof GIT_FAILURE_CODES)[number];
/** Push target. source explains how the remote was selected. */
export interface PushTarget {
  remote: string; branch: string; urls: string[];
  source: 'branch.pushRemote' | 'remote.pushDefault' | 'upstream' | 'single-remote' | 'origin' | 'none';
  /** Whether the target remote-tracking ref exists locally. */
  exists: boolean;
}
/** read-badge result for the header Git button. Counts appear only when git is ok and match read-remote's ahead, behind and unpushed. */
export interface GitBadge {
  git: 'ok' | 'none' | 'missing' | 'empty';
  ahead?: number;
  behind?: number;
  unpushed?: number;
  /** false: the repository could not be watched for external ref changes. */
  watchingRefs?: boolean;
}
/** read-remote result with user information stripped from URLs. */
export interface GitRemoteStatus {
  git: 'missing' | 'none' | 'empty' | 'ok';
  note?: string;
  /** Absent for detached HEAD. */
  branch?: string;
  head?: string;
  remotes: Array<{ name: string; fetchUrls: string[]; pushUrls: string[] }>;
  upstream?: { ref: string; remote: string; exists: boolean; oid?: string };
  push?: PushTarget;
  /** Remote-tracking branches sorted by name (e.g. origin/main), excluding symbolic refs, up to 2,000. */
  remoteBranches?: Array<{ name: string; remote: string; oid: string }>;
  ahead?: number;
  behind?: number;
  unpushed?: number;
  truncated?: boolean;
  lastFetch?: { at: number; ok: boolean; code?: GitFailureCode; by: 'app' | 'git' };
}
