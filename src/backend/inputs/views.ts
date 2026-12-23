// Validate five requests for file views, conversation images and the browser. Schemas check shape (fits). Readers build results.
import { isAbsolute } from 'node:path';
import * as v from 'valibot';
import type { AppRequest, DocTarget } from '../../shared/contracts';
import { SCREEN_AI_COMMANDS } from '../../shared/screen-ai-commands';
import { fits, idSchema, sha256Schema, validId, type InputReaders } from './common';

type ViewsInputKind = 'source-change' | 'source-view' | 'session-images' | 'browser-stop' | 'browser-capture';

const sessionImageSchema = v.object({
  sessionId: idSchema,
  turnId: v.optional(idSchema),
  key: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(SCREEN_AI_COMMANDS['image-viewer-open'].args.key.max))),
});
const browserTurnSchema = v.object({ sessionId: idSchema, turnId: idSchema });
const browserCaptureSchema = v.object({
  sessionId: idSchema,
  turnId: idSchema,
  captureId: v.pipe(v.string(), v.regex(/^[A-Za-z0-9-]{8,64}$/)),
  thumb: v.optional(v.boolean()),
});

const sourceProjectSchema = v.object({ projectId: idSchema });
const sourceAddSchema = v.object({
  action: v.literal('add'),
  path: v.custom<string>(value => typeof value === 'string' && value.length > 0 && value.length <= 32768 && isAbsolute(value) && !value.includes('\0')),
});
const sourceReadSchema = v.object({ action: v.picklist(['remove', 'reread']), sourceId: idSchema });

const sourceListSchema = v.object({ action: v.literal('list'), projectId: idSchema });
const atLeastOneSchema = v.custom<number>(value => Number.isSafeInteger(value) && (value as number) >= 1);
const sourceEvidenceSchema = v.object({ action: v.literal('evidence'), sessionId: idSchema, turnId: idSchema, s: atLeastOneSchema, c: atLeastOneSchema });

const size = (value: unknown, max: number) => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max);
// The existing object checks also accept arrays for target and view.
const docTargetSchema = v.custom<Record<string, unknown>>(value => {
  const target = value as Record<string, unknown> | null | undefined;
  return target !== null && typeof target === 'object'
    && ((validId(target.projectId) && validId(target.sourceId)) || typeof target.sessionId === 'string' || typeof target.workspacePath === 'string');
});
const docViewSchema = v.custom<Record<string, unknown>>(value => {
  const view = value as Record<string, unknown> | null | undefined;
  return view !== null && typeof view === 'object' && (view.kind === 'docx'
    || (view.kind === 'sheet' && (view.sheet === undefined || (typeof view.sheet === 'string' && view.sheet.length <= 200)) && size(view.row, 10_000_000) && size(view.col, 100_000) && size(view.rows, 1000) && size(view.cols, 200))
    || (view.kind === 'text' && size(view.line, 2_000_000_000) && view.line !== undefined && size(view.before, 5000) && size(view.after, 5000)));
});
const sourceDocumentSchema = v.object({
  action: v.literal('document'),
  target: docTargetSchema,
  view: docViewSchema,
  expectSource: v.optional(sha256Schema),
});

export const VIEWS_INPUTS = {
  'source-change': r => {
    if (!fits(sourceProjectSchema, r)) return undefined;
    if (fits(sourceAddSchema, r)) return { kind: 'source-change', action: 'add', projectId: r.projectId as string, path: r.path as string };
    if (fits(sourceReadSchema, r)) return { kind: 'source-change', action: r.action as 'remove' | 'reread', projectId: r.projectId as string, sourceId: r.sourceId as string };
    return undefined;
  },
  'source-view': r => {
    if (fits(sourceListSchema, r)) return { kind: 'source-view', action: 'list', projectId: r.projectId as string };
    if (fits(sourceEvidenceSchema, r)) {
      return { kind: 'source-view', action: 'evidence', sessionId: r.sessionId as string, turnId: r.turnId as string, s: r.s as number, c: r.c as number, ...(r.excerpt === true ? { excerpt: true } : {}) };
    }
    if (fits(sourceDocumentSchema, r)) {
      // The main process adds the remote external-file flag (before the gateway on servers) and strips values from local windows.
      return { kind: 'source-view', action: 'document', target: r.target as DocTarget, view: r.view as Extract<AppRequest, { action: 'document' }>['view'],
        ...(typeof r.expectSource === 'string' ? { expectSource: r.expectSource } : {}),
        ...(r.remoteOutsideOk === true ? { remoteOutsideOk: true } : {}), ...(typeof r.byDevice === 'string' && validId(r.byDevice) ? { byDevice: r.byDevice } : {}) } as unknown as Extract<AppRequest, { kind: 'source-view' }>;
    }
    return undefined;
  },
  'session-images': r => {
    if (!fits(sessionImageSchema, r) || (r.turnId !== undefined && r.key !== undefined)) return undefined;
    return { kind: 'session-images', sessionId: r.sessionId as string,
      ...(typeof r.turnId === 'string' ? { turnId: r.turnId } : {}),
      ...(typeof r.key === 'string' ? { key: r.key } : {}) };
  },
  'browser-stop': r => {
    if (!fits(browserTurnSchema, r)) return undefined;
    return { kind: 'browser-stop', sessionId: r.sessionId as string, turnId: r.turnId as string };
  },
  'browser-capture': r => {
    if (!fits(browserCaptureSchema, r)) return undefined;
    return { kind: 'browser-capture', sessionId: r.sessionId as string, turnId: r.turnId as string, captureId: r.captureId as string, ...(r.thumb === true ? { thumb: true } : {}) };
  },
} satisfies InputReaders<ViewsInputKind>;
