// Validate conversation approval mode requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import type { ApprovalMode } from '../../shared/core-types';
import { approvalModeSchema, fits, idSchema, type InputReaders } from './common';

const schema = v.object({ sessionId: idSchema, approval: v.nullable(approvalModeSchema) });

export const SESSION_APPROVAL_INPUTS = {
  'set-session-approval': r => {
    if (!fits(schema, r)) return undefined;
    return { kind: 'set-session-approval', sessionId: r.sessionId as string, approval: r.approval as ApprovalMode | null };
  },
} satisfies InputReaders<'set-session-approval'>;
