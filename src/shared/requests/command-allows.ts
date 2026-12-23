// Conversation command allowance types and limits. src/backend/command-allows.ts handles decisions.
// Only users can add allowances via respond-approval allowFor. These requests list and remove entries.
import type { AnsweredFrom } from '../approval';
import type { EngineId } from '../core-types';
import type { COMMAND_ALLOW_TOOLS } from '../schedule-lists';

/** Per-conversation allowance limit. Evict oldest first. */
export const COMMAND_ALLOWS_MAX = 50;

/** Maximum command length in characters. Hide the ongoing approval option for longer commands. */
export const COMMAND_ALLOW_COMMAND_MAX = 4000;

/** Allowance entries per page. */
export const COMMAND_ALLOWS_PAGE = 20;

/**
 * Skip repeat prompts only for identical conversation, engine, tool type, command text and working directory.
 * Record the run's engine, shell tool, approval cwd, time (at) and source code (from) in conversation history. Permission is temporary.
 */
export interface CommandAllow {
  id: string;
  engine: EngineId;
  tool: (typeof COMMAND_ALLOW_TOOLS)[number];
  command: string;
  cwd: string;
  at: string;
  from?: AnsweredFrom;
}

/** List and remove allowances. Only approval responses can add them. */
export type CommandAllowRequest =
  /** List commands always allowed in this chat verbatim, 20 at a time. Pass nextOffset as offset to continue. */
  | { kind: 'command-allows-list'; sessionId: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number }
  /** Remove one always-allowed command from this chat by id from command-allows-list. Prompt a person again next time. */
  | { kind: 'command-allow-remove'; sessionId: string;
      /** ID of the entry to remove. */
      allowId: string };

/** total counts all allowances. Include nextOffset only when more entries remain. */
export interface CommandAllowList {
  items: CommandAllow[];
  total: number;
  nextOffset?: number;
}
