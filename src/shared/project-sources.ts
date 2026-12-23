// Project source types re-exported by contracts.ts.
import type { DocKindView, DocStateView } from './session-run';

/** needs-reread indicates missing cached content, e.g. after restore. original-missing indicates a missing reference target. */
export type ProjectSourceHealth = 'ok' | 'unread' | 'needs-reread' | 'changed' | 'original-missing';

export const PROJECT_SOURCE_LIMIT = 200;

/** Project source entry in source-view list. */
export interface ProjectSourceView {
  id: string;
  projectId: string;
  name: string;
  kind: DocKindView;
  /** reference points to a project original. copy resides in app data. */
  mode: 'reference' | 'copy';
  /** Real path for references. For copies, an optional hint identifying only the originally selected filename. */
  path: string;
  addedAt: string;
  size?: number;
  /** ISO time of the last read, omitted until first read. */
  readAt?: string;
  health: ProjectSourceHealth;
  /** Latest saved read summary or current read progress. */
  read?: DocStateView;
}

export interface ProjectSourceList { projectId: string; items: ProjectSourceView[]; limit: number }
