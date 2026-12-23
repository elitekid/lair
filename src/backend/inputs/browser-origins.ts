// Validate external browser origin permissions. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { isAbsolute } from 'node:path';
import { BROWSER_ACTION_RISKS, type BrowserActionRisk, type BrowserAllowBlockedScope } from '../../shared/browser-origins';
import { fits,FILE_PATH_MAX, type InputReaders } from './common';

type BrowserOriginsInputKind = 'browser-origins';

/** HTTP or HTTPS scheme://host[:port] only, up to 300 characters without path, query or user info. */
const originSchema = v.pipe(v.string(), v.maxLength(300), v.regex(/^https?:\/\/[^\s/?#@\\]+$/i));
const folderSchema = v.custom<string>(value => typeof value === 'string' && value.length <= FILE_PATH_MAX && isAbsolute(value));

const listSchema = v.object({ folder: folderSchema, action: v.literal('list') });
const removeSchema = v.object({ folder: folderSchema, action: v.literal('remove'), origin: originSchema });
const removeGrantSchema = v.object({ folder: folderSchema, action: v.literal('remove-grant'), origin: originSchema, risk: v.picklist(BROWSER_ACTION_RISKS) });
const idSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const allowBlockedSchema = v.object({ folder: folderSchema, action: v.literal('allow-blocked'), origin: originSchema, scope: v.picklist(['once', 'project']), sessionId: idSchema, turnId: idSchema, attemptId: idSchema });

export const BROWSER_ORIGINS_INPUTS = {
  'browser-origins': r => {
    if (fits(allowBlockedSchema, r)) {
      return { kind: 'browser-origins', folder: r.folder as string, action: 'allow-blocked', origin: r.origin as string, scope: r.scope as BrowserAllowBlockedScope,
        sessionId: r.sessionId as string, turnId: r.turnId as string, attemptId: r.attemptId as string };
    }
    if (fits(listSchema, r)) return { kind: 'browser-origins', folder: r.folder as string, action: 'list' };
    if (fits(removeSchema, r)) return { kind: 'browser-origins', folder: r.folder as string, action: 'remove', origin: r.origin as string };
    if (fits(removeGrantSchema, r)) return { kind: 'browser-origins', folder: r.folder as string, action: 'remove-grant', origin: r.origin as string, risk: r.risk as BrowserActionRisk };
    return undefined;
  },
} satisfies InputReaders<BrowserOriginsInputKind>;
