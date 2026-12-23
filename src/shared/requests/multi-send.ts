// Requests to send identical text across split-pane conversations, handled by src/backend/requests/multi-send.ts.
import type { BudgetSize } from '../request-budget';
import type { WireText } from '../i18n/wire';

/** File staged before sending. id identifies the attachment within staging. */
export interface StagedFile { id: string; name: string; size: number }

/** The renderer assigns requestId per target. For terminal engine CLI panes, only create links and return paths. */
export interface MultiSendTarget { sessionId: string; requestId: string; budgetSize?: BudgetSize; terminal?: true }

/** Per-target failure code matches screenCodeOf. For WireError, i18n supplies the UI message. */
export type MultiSendTargetResult =
  | { sessionId: string; ok: true; paths?: string[] }
  | { sessionId: string; ok: false; code?: string; message: string; i18n?: WireText };

/** Process targets independently and return multi-send results in targets order. */
export interface MultiSendResult { results: MultiSendTargetResult[] }

/** Send to multiple conversations. */
export type MultiSendRequest =
  /** Stage files uploaded from remote clients (connected windows or web). Accept paths only inside the host's <data directory>/remote/terminal-copies. Apply the attachment limit. Return all staged files as StagedFile[]. */
  | { kind: 'multi-stage-add'; stageId: string; paths: string[] }
  /** Remove one staged file. Return all remaining files as StagedFile[]. */
  | { kind: 'multi-stage-remove'; stageId: string; attachmentId: string }
  /** Clear staging, preserving files already linked to target chats. Return an empty StagedFile[]. */
  | { kind: 'multi-stage-clear'; stageId: string }
  /** Send identical text and staged files to 1–16 targets. For chats, hard-link files into target storage and use normal send. For CLI targets, return only link paths. Returns MultiSendResult. */
  | { kind: 'multi-send'; stageId?: string; text: string; targets: MultiSendTarget[] };
