// Approval, question, tool form and app action plan card types re-exported by contracts.
import type { BrowserActionRisk, BrowserApprovalFill, BrowserApprovalOp, BrowserOriginScope } from './browser-origins';
import type { ApprovalMode } from './core-types';
import type { WireText } from './i18n/wire';
import type { COMMAND_ALLOW_TOOLS, ELICITATION_FIELD_FORMATS, ELICITATION_FIELD_TYPES, ELICITATION_MODES } from './schedule-lists';
/** One engine question for the user. The protocol allows 1–4 questions at once with 2–4 options each. */
export interface ApprovalQuestion {
  question: string;
  /** Short heading. */
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
}

/** One tool form field from an MCP server, adapted from the app server's flat request schema for rendering. */
export type ElicitationValue = string | number | boolean | string[];
export interface ElicitationField {
  name: string;
  label: string;
  description?: string;
  required: boolean;
  type: (typeof ELICITATION_FIELD_TYPES)[number];
  options?: { value: string; label: string }[];
  format?: (typeof ELICITATION_FIELD_FORMATS)[number];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  default?: ElicitationValue;
}
/**
 * Tool elicitation. The tool supplies message, serverName, field names and descriptions.
 * form renders fields, url opens a completion page and unsupported offers only decline or cancel for schemas the app cannot render.
 */
export interface ElicitationRequest {
  serverName: string;
  mode: (typeof ELICITATION_MODES)[number];
  message: string;
  fields?: ElicitationField[];
  url?: string;
  elicitationId?: string;
}

/** Plan step with a readable action title, target (chat name, branch or path) and preview lines. */
export interface AppActionPlanStep {
  action: string;
  title: string;
  target?: string;
  preview?: string[];
  /** Ordered literal and localized fragments per preview line. Render in the current language when present, otherwise display preview. */
  previewI18n?: Array<Array<string | WireText>>;
  irreversible?: boolean;
  /** Reasons known at card creation that prevent execution. Any reason blocks approval. */
  problem?: string;
  problemI18n?: WireText;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'not-run';
  /** One-line outcome for a finished step, including failure reason, conflict count or remaining state. */
  result?: string;
  /** Localization key for fixed app errors in result. Older records and external text display result verbatim. */
  resultI18n?: WireText;
}
/** Plan card. state covers the entire plan and stopRequested stops execution after the current step. */
export interface AppActionPlanCard {
  id: string;
  title: string;
  steps: AppActionPlanStep[];
  state: 'waiting' | 'running' | 'stopped' | 'finished' | 'rejected';
  stopRequested?: boolean;
  /** One-line summary when stopped. */
  summary?: string;
}

/** Approval or question response source. 'local' means a local Lair window and 'device' a remote device. */
export type AnsweredFrom = 'local' | 'device';

/** respond-approval result flag indicating the first successful save of a missing turn source. The gate always strips it after reading. */
export interface AnswerOriginMark { originAdopted?: true }

/** Respond to an approval request or question (the 'respond-approval' member of AppRequest). */
export interface RespondApprovalRequest {
  kind: 'respond-approval';
  sessionId: string;
  turnId: string;
  attemptId: string;
  approvalId: string;
  decision: 'accept' | 'decline' | 'cancel';
  scope?: BrowserOriginScope;
  remember?: true;
  /** Always allow this command in this chat when accepting a command approval marked repeat. Reject for other types or denials. */
  allowFor?: 'session';
  /** Let AI take over instead of a person when accepting a browser handoff. Reject unless accepting a handoff. */
  handoff?: 'agent';
  /**
   * When allowing a regular command or file change once (accept), save full access as the chat's approvalOverride
   * and grant full access to the running request too. Reject unless the decision is accept and no other option fields are set.
   */
  raiseToFull?: true;
  answers?: Record<string, string>;
  content?: Record<string, ElicitationValue>;
  by?: string;
  byDevice?: string;
  noElicitation?: true;
}

export interface Approval {
  id: string;
  attemptId: string;
  /** Engine item ID linking approval status to the corresponding progress entry. */
  itemId?: string;
  kind: 'command' | 'file-change' | 'question' | 'elicitation' | 'browser-origin' | 'browser-handoff' | 'browser-action' | 'mcp-tool' | 'app-action';
  command?: string;
  /** Localized fallback for command when the tool name is missing. Keep command in Korean and preserve actual tool names and input verbatim. */
  commandI18n?: WireText;
  /**
   * Marks commands eligible for persistent approval in this chat.
   * Only the engine adapter can mark verified shell commands with complete, unredacted command text within the length limit. tool identifies the shell.
   */
  repeat?: { tool: (typeof COMMAND_ALLOW_TOOLS)[number] };
  /** The user granted ongoing approval in this chat. The app will approve repeated commands from the chat allowlist. */
  allowedFor?: 'session';
  /** The chat allowlist permitted the command without prompting. Recorded alongside auto. */
  allowedBy?: 'session';
  /** Audit trail for approval that elevated both the chat and active request to full access. from records the previous request mode. */
  raisedToFull?: { from: ApprovalMode };
  /**
   * AI app tool approval (app-action) uses the existing response flow.
   * action is route.kind, title labels the card, targets lists names, change shows old and proposed values and undo describes reversal if possible.
   * external records whether the AI read external web content during this request.
   */
  appAction?: { action: string; title: string; targets?: string[];
    /** Old and proposed values. fromI18n and toI18n use ordered fragments like detailsI18n for desktop and web. Older clients and phones fall back to from/to. */
    change?: { from: string; to: string; fromI18n?: Array<string | WireText>; toI18n?: Array<string | WireText> }; undo?: string; irreversible?: boolean; external?: boolean;
    /** Summary of actual execution arguments for informed approval (secrets masked, 2000 characters). */
    details?: string;
    /** Localization key for undo on desktop and web. Older clients fall back to undo. */
    undoI18n?: WireText;
    /** Ordered literal and localized fragments for desktop and web. Older clients fall back to details. */
    detailsI18n?: Array<string | WireText>;
    /** Render the plan step table when present and update individual rows as steps run. */
    plan?: AppActionPlanCard;
    /** Accepting the continuation card extends this chain's limit once. */
    chain?: { count: number; limit: number; extend: number; path: string[]; next?: string } };
  /**
   * Tool call from the app MCP relay (mcp-tool). Input is redacted JSON text (4 KB).
   * remember records ongoing approval for this tool, accepted only from a local Lair window.
   */
  mcp?: { serverId: string; label: string; slug: string; tool: string; title?: string; readOnly?: boolean; fingerprint: string; revision: number; input?: string; changed?: true; remember?: true;
    /** Server marks the write as hard to reverse (destructiveHint true). */
    destructive?: true;
    /** confirmWrites required a prompt even in a full-access chat. */
    writeConfirm?: true;
    /** Authentication generation at card creation. Skip execution if it changed by the final check after approval. */
    authGen?: number };
  cwd: string;
  /** External origin and URL requested by the preview browser (browser-origin). scope records the accepted range. */
  origin?: string;
  url?: string;
  scope?: BrowserOriginScope;
  /**
   * Risky agent action (browser-action) on tabId. scope is once or project to suppress future prompts for this action type on this site.
   * image identifies evidence read via browser-capture and rect locates the target relative to it (0–1). Render page-supplied names and text as plain text only.
   */
  browserAction?: { risks: BrowserActionRisk[]; op: BrowserApprovalOp; origin: string; url: string; target?: { role: string; name: string };
    destination?: string; text?: string; dialog?: string; image?: { id: string; width: number; height: number }; rect?: { x: number; y: number; width: number; height: number };
    /** Structured fill-* fields exclude raw page text. */
    fill?: BrowserApprovalFill;
    /** True for fields originating over unencrypted HTTP. Display only on the card. */
    insecure?: boolean;
    /** The backend decides at prompt creation whether to offer persistent site approval. Defaults to one-time approval. */
    remember?: true;
    /** Upload files with names and byte sizes only, excluding full paths. */
    files?: Array<{ name: string; size: number }> };
  /** Tab handed to a user (browser-handoff), with reason and current url. Accept signals completion and decline stops the task. */
  tabId?: string;
  reason?: string;
  /** Localized reason for the current UI. Preserve Korean reason for older clients and phones. */
  reasonI18n?: WireText;
  /** The user accepted handoff by returning the tab to the agent without manual intervention. The UI displays this status. */
  handoffNext?: 'agent';
  details?: string;
  /** Ordered literal and localized fragments rendered in the current language. details retains Korean text for older clients. */
  detailsI18n?: Array<string | WireText>;
  /** Questions and answers keyed by full question text. Answers appear only after a response. */
  questions?: ApprovalQuestion[];
  answers?: Record<string, string>;
  /** Tool-supplied elicitation text. */
  elicitation?: ElicitationRequest;
  /** User response to a tool request. Distinguish decline from cancel even though both have status declined. Accepted form values appear in content. */
  action?: 'accept' | 'decline' | 'cancel';
  content?: Record<string, ElicitationValue>;
  status: 'pending' | 'accepted' | 'declined' | 'expired';
  /** Responding host window or device name. Other devices close their cards as answered elsewhere. Use answeredFrom to determine origin. */
  answeredBy?: string;
  /** Responding remote device ID, absent for host window replies. */
  answeredDevice?: string;
  /** Gate-assigned source. 'local' means a local Lair window and 'device' a remote device. src/logic/answered-source.ts handles older records without this field. */
  answeredFrom?: AnsweredFrom;
  /** Chat and request IDs for AI app action replies. Absent for human replies. */
  answeredAi?: { sessionId: string; turnId: string };
  /** Automatic approval based on approval mode, bypassing waiting and notification flows. */
  auto?: true;
  createdAt: string;
  resolvedAt?: string;
}
