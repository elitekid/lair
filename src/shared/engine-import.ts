// Shared types and data for resuming external terminal chats. Used by Turn and Session in contracts.ts.
export type EngineImportEngine = 'claude' | 'codex' | 'grok' | 'agy' | 'opencode' | 'qwen';

/** Engines in resume and import display order. Data only. */
export const ENGINE_IMPORT_ENGINES: readonly EngineImportEngine[] = ['claude', 'codex', 'grok', 'opencode', 'qwen', 'agy'];

/** Limits on items and characters per item in the last recorded plan. */
export const LAST_PLAN_LIMITS = { items: 30, text: 200 } as const;

/** One item from the last recorded plan. Omit unknown status. */
export interface LastPlanItem { text: string; status?: 'pending' | 'in_progress' | 'completed' }

/** Last plan from external history. at records the latest incorporated timestamp and more counts items dropped at the limit. */
export interface LastPlan { at?: string; items: LastPlanItem[]; more?: number }

/** External chat origin. thread is the original external ID and forks holds up to 20 confirmed branch IDs. */
export interface ExternalThread {
  engine: EngineImportEngine;
  source: string;
  thread: string;
  mode: 'fork' | 'same';
  importedAt: string;
  forks?: string[];
  /** The import limit excluded the start of external history. */
  omittedBefore?: true;
  /** Last plan found during import, if any. Subsequent completion is unknown. */
  lastPlan?: LastPlan;
}

/** Read-only request imported from a terminal. */
export interface ImportedMark {
  engine: EngineImportEngine;
  /** Tool use count for this request. Omit zero. */
  tools?: number;
  /** User text or reply was truncated at the limit. */
  clipped?: true;
}

/** Input for engine-import-sources. */
export interface EngineImportSourcesRequest { kind: 'engine-import-sources' }

/** Request for engine-import-list. */
export interface EngineImportListRequest extends EngineImportListInput { kind: 'engine-import-list' }

/** Request for engine-import-open. */
export interface EngineImportOpenRequest extends EngineImportOpenInput { kind: 'engine-import-open' }

/** Three requests for resuming external terminal chats. */
export type EngineImportRequest = EngineImportSourcesRequest | EngineImportListRequest | EngineImportOpenRequest;

/** engine-import-sources result. */
export interface EngineImportSourcesResult {
  sources: Array<{ source: string; engine: EngineImportEngine; account?: string; label: string }>;
}

/** engine-import-list input. */
export interface EngineImportListInput {
  source: string;
  folder: string;
}

/** engine-import-list result. */
export interface EngineImportListResult {
  items: Array<{
    thread: string;
    title: string;
    updatedAt?: string;
    size?: number;
    messages?: number;
    path?: string;
    boundSessionId?: string;
    maybeOpen?: true;
  }>;
}

/** engine-import-open input. */
export interface EngineImportOpenInput {
  source: string;
  folder: string;
  thread: string;
  mode: 'fork' | 'same';
  targetAccount?: string;
}

/** engine-import-open result. */
export interface EngineImportOpenResult {
  sessionId: string;
  existing?: true;
}
