import * as v from 'valibot';
import { REPLY_PATH_CHECK_MAX, type ReplyPathRequest } from '../../shared/requests/reply-paths';
import { idSchema, pathTextSchema, type InputReaders } from './common';

const item = v.object({ turnId: idSchema, path: v.pipe(pathTextSchema, v.nonEmpty()), delegationId: v.optional(idSchema) });
const check = v.object({ sessionId: idSchema, items: v.pipe(v.array(item), v.maxLength(REPLY_PATH_CHECK_MAX)), remoteOutsideOk: v.optional(v.boolean()) });

export const REPLY_PATH_INPUTS = {
  'reply-paths-check': r => {
    const result = v.safeParse(check, r);
    if (result.success) return { kind: 'reply-paths-check', ...result.output };
  },
} satisfies InputReaders<ReplyPathRequest['kind']>;
