// Per-session approval request types. See src/backend/session-approval.ts for rules and src/backend/requests/session-approval.ts for handlers.
import type { ApprovalMode } from '../core-types';

/** Per-session approval mode requests. */
export type SessionApprovalRequest =
  /** Set chat approval mode (ask, workspace or full) or clear it (null inherits app settings). AI cannot clear it and may choose workspace only to narrow access. full requires prior human consent in the app. Apply from the next request without changing active requests. */
  | { kind: 'set-session-approval'; sessionId: string;
      /** Approval mode to set. null clears the chat override and inherits app settings. */
      approval: ApprovalMode | null };
