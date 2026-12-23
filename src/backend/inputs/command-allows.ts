// Validate conversation requests for persistently allowed commands. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { fits, idSchema, type InputReaders } from './common';

type CommandAllowInputKind = 'command-allows-list' | 'command-allow-remove';

const offsetSchema = v.custom<number>(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
const listSchema = v.object({ sessionId: idSchema, offset: v.optional(offsetSchema) });
const removeSchema = v.object({ sessionId: idSchema, allowId: idSchema });

export const COMMAND_ALLOWS_INPUTS = {
  'command-allows-list': r => {
    if (!fits(listSchema, r)) return undefined;
    return { kind: 'command-allows-list', sessionId: r.sessionId as string, ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'command-allow-remove': r => {
    if (!fits(removeSchema, r)) return undefined;
    return { kind: 'command-allow-remove', sessionId: r.sessionId as string, allowId: r.allowId as string };
  },
} satisfies InputReaders<CommandAllowInputKind>;
