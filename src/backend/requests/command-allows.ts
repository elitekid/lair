// Read and remove persistent per-conversation command approvals through injected callbacks.
// approval-respond.ts adds entries. Removal also works during active conversations.
import { WireError, wire } from '../../shared/i18n/wire';
import type { Session, Snapshot } from '../../shared/contracts';
import type { CommandAllowList, CommandAllowRequest } from '../../shared/requests/command-allows';
import { commandAllowPage, removeCommandAllow } from '../command-allows';
import type { AppRequestHandlers } from './types';

export type CommandAllowKind = CommandAllowRequest['kind'];

export interface CommandAllowDeps {
  session(id: string): Session | undefined;
  /** Save only the conversation header, preserving request rows. Throw on failure. */
  saveHead(session: Session): void;
  changed(sessionId: string): void;
  snapshot(sessionId: string): Snapshot;
}

export function createCommandAllowRequests(deps: CommandAllowDeps) {
  function known(sessionId: string): Session {
    const session = deps.session(sessionId);
    if (!session) throw new WireError(wire('wireWork.commandAllows.noSession'));
    return session;
  }

  return {
    list(sessionId: string, offset: unknown): CommandAllowList {
      return commandAllowPage(known(sessionId).commandAllows, offset);
    },

    /** Update memory only after saving. Reject missing entries that may already have been removed. */
    remove(sessionId: string, allowId: string): Snapshot {
      const session = known(sessionId);
      const { items, removed } = removeCommandAllow(session.commandAllows, allowId);
      if (!removed) throw new WireError(wire('wireWork.commandAllows.missing'));
      const next = { ...session };
      if (items.length) next.commandAllows = items; else delete next.commandAllows;
      deps.saveHead(next);
      if (items.length) session.commandAllows = items; else delete session.commandAllows;
      deps.changed(sessionId);
      return deps.snapshot(sessionId);
    },
  };
}

export type CommandAllowRequests = ReturnType<typeof createCommandAllowRequests>;

/** Request handlers by kind. */
export function commandAllowHandlers(allows: CommandAllowRequests): AppRequestHandlers<CommandAllowKind> {
  return {
    'command-allows-list': request => allows.list(request.sessionId, request.offset),
    'command-allow-remove': request => allows.remove(request.sessionId, request.allowId),
  };
}
