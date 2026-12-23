import type { ApprovalMode, EngineId } from './core-types';


/**
 * Choices fixed when an attempt starts. sandbox describes command isolation. Codex uses read-only isolation and Claude runs
 * with user privileges without isolation. Both require per-request approval for file changes and commands.
 */
export interface TurnExecution { engine: EngineId; model: string; projectPath: string; approvalPolicy: 'on-request'; sandbox: 'read-only' | 'none' | 'workspace-write' | 'full-access';
    /** Effective approval mode fixed at send time. Legacy records default to ask. */
    approval?: ApprovalMode;
    /** Extra account and display name at send time. Omission indicates the default account. */
    account?: { id: string; name: string };
    /** Engine login alias if present at send time. account is reserved for extra accounts. */
    engineLoginName?: string;
    /** Effort sent, including explicit engine defaults. Null when omitted. */
    effort?: string | null;
    /** Speed tier ID sent. Absent for the implicit engine default. */
    speed?: string;
    /** Request-specific target for scheduled runs overriding session defaults. Recovery, automatic compaction and restarts carry it forward. */
    requestScoped?: true;
    /** Resolved extra directories fixed at launch for Claude and Codex. Omit for the default directory alone. */
    folders?: string[];
    /** Resolved output directory fixed at launch for standalone results in source sessions. Keep outside folders and merge only for engine input and main auto-approval. */
    outputFolder?: string;
  }
