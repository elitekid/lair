// Validate child conversation relationships. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { fits, idSchema, sessionSchema, type InputReaders } from './common';

const turnSchema = v.object({ sessionId: idSchema, turnId: idSchema });
const setParentSchema = v.object({ sessionId: idSchema, parentSessionId: idSchema });

export const SESSION_PARENT_INPUTS = {
  'session-set-parent': r => {
    if (!fits(setParentSchema, r)) return undefined;
    return { kind: 'session-set-parent', sessionId: r.sessionId as string, parentSessionId: r.parentSessionId as string };
  },
  // Child conversation relationships.
  'session-detach-parent': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: 'session-detach-parent', sessionId: r.sessionId as string };
  },
  'session-children': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: 'session-children', sessionId: r.sessionId as string };
  },
  'report-to-parent': r => {
    if (!fits(sessionSchema, r)) return undefined;
    return { kind: 'report-to-parent', sessionId: r.sessionId as string };
  },
  'local-handoff-draft': r => {
    if (!fits(turnSchema, r)) return undefined;
    return { kind: 'local-handoff-draft', sessionId: r.sessionId as string, turnId: r.turnId as string };
  },
} satisfies InputReaders<'session-set-parent' | 'session-detach-parent' | 'session-children' | 'report-to-parent' | 'local-handoff-draft'>;
