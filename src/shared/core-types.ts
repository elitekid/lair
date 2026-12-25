/** Approval mode defaults to the host setting, then full if neither chat nor host specifies one. */
export type ApprovalMode = 'ask' | 'workspace' | 'full';
/** Higher approval ranks grant broader access. */
export const APPROVAL_RANK: Readonly<Record<ApprovalMode, number>> = { ask: 0, workspace: 1, full: 2 };

/** Engines integrated with the app. */
export type EngineId = 'codex' | 'claude' | 'grok' | 'agy' | AcpEngineId;
/**
 * Agent Client Protocol (ACP) engines share src/backend/acp/ with engine-specific configuration.
 * Grok also uses ACP but requires separate home directory, hook and billing handling.
 */
export type AcpEngineId = 'opencode' | 'kiro' | 'qwen' | 'gemini' | 'copilot' | 'cursor';

/**
 * User request source, either this computer or a remote device.
 * Use sentFrom to avoid confusion with Approval.origin for browser origins.
 * scheduled means a local scheduled start. With no sending page, UI commands go to the foreground window.
 */
/** remoteRun marks Run Now from connected windows, web or phone. Local execution keeps via local. Only browser panel auto-opening treats it as remote. */
export type SentFromRoot = { via: 'local'; scheduled?: true; remoteRun?: true } | { via: 'remote'; deviceId: string; deviceName?: string; ai?: RemoteAiSender };

/**
 * Display marker for AI requests from a connected computer via request.send {computer}. Apply the same permissions, budgets and approvals as for remote human requests.
 * The sender sets aiSender in the send body. The receiving gate moves it to ai on the remote origin (via remote) and removes it from the body.
 * Optional sending chat title (sessionTitle), up to 120 characters.
 */
export type RemoteAiSender = { sessionTitle?: string; sessionId?: string };
/** Shared RemoteAiSender field in cross-computer send bodies for app-action-bridge.ts, ai-computer-route.ts and request-gate.ts. */
export const AI_SENDER_FIELD = 'aiSender';
/** Third argument marking AI chat searches and request reads. The receiving computer redacts via its registry. Supply part, activityId or activityOffset to retrieve only the selected portion. */
export type AiReadMark = { ai: true; part?: unknown; activityId?: unknown; activityOffset?: unknown };
/** Shared RemoteAiSender.sessionTitle limit for the receiving gate, envelope parser and storage reader. The sender already trims to 120 characters when building the via ai origin. */
export const REMOTE_AI_TITLE_MAX = 120;

/**
 * Request origin. ai identifies instructions sent by another chat's AI via app tools.
 * chainId identifies the initiating user request, chainCount the AI instruction's position in the chain and root the original user source.
 */
export type SentFrom = SentFromRoot
  | { via: 'ai'; sessionId: string; turnId: string; sessionTitle?: string; chainId: string; chainCount: number; root: SentFromRoot;
    /** Sender approval mode stamped by the backend on receipt to restrict access after sender chat deletion. Never accepted from the envelope. */
    senderApproval?: ApprovalMode };

/** Authentication check result for engines whose installation alone cannot establish login. */
export interface EngineLoginEvidence { loginConfirmed?: boolean }

/**
 * Execution target for one scheduled request. Preserve Session engine, model, effort and account defaults.
 * Recovery, automatic restart and wakeup reuse this target.
 */
export interface RequestExecution { engine: EngineId; model: string; effort?: string; account?: string }
