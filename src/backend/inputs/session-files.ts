// Validate file filters and unused copy deletion targets independently of services, runtime and storage classes.
import * as v from 'valibot';
import type { SessionFileFilter, UnusedFileTarget } from '../../shared/contracts';
import { SESSION_FILE_SOURCES, type SessionFileSource } from '../../shared/workspace-files-types';
import { WireError, wire } from '../../shared/i18n/wire';
import { SEARCH_NAME_MAX, fits, idSchema, refuseSearchName } from './common';

/** Maximum unused copies per deletion request. */
const UNUSED_REMOVE_MAX = 500;

// Schemas check shape via fits. The functions below build results.
const queryTextSchema = v.pipe(v.string(), v.maxLength(SEARCH_NAME_MAX));
const sourceSchema = v.picklist(SESSION_FILE_SOURCES);
const kindTextSchema = v.pipe(v.string(), v.maxLength(20));
const flagSchema = v.boolean();
const sinceSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const unusedTargetSchema = v.object({ sessionId: idSchema, attachmentId: idSchema, name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)) });

/** Validate file filters with the same 200-character query limit as working directory searches. */
export function sessionFileFilter(value: unknown): SessionFileFilter {
  const filter = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const { query = '', source = '', kind = '', hideBroken = false, unused = false, forRestart = false, since } = filter;
  if (!fits(queryTextSchema, query)) refuseSearchName();
  if (!fits(sourceSchema, source)) throw new WireError(wire('wireWork.request.files.source'), '파일 출처가 올바르지 않아.');
  if (!fits(kindTextSchema, kind)) throw new WireError(wire('wireWork.request.files.kind'), '파일 종류가 올바르지 않아.');
  if (!fits(flagSchema, hideBroken)) throw new WireError(wire('wireWork.request.files.hideBroken'), '숨기기 값이 올바르지 않아.');
  if (!fits(flagSchema, unused)) throw new WireError(wire('wireWork.request.files.unused'), '미사용 파일 보기 값이 올바르지 않아.');
  if (!fits(flagSchema, forRestart)) throw new WireError(wire('wireWork.request.files.forRestart'), '새로 시작 조회 값이 올바르지 않아.');
  // The previous response stamp is an optimization hint. Ignore malformed stamps and repeat the full check.
  const sinceStamp = fits(sinceSchema, since) ? since as string : undefined;
  return { query: (query as string).trim(), source: source as SessionFileSource, kind: kind as string, hideBroken: hideBroken as boolean, unused: unused as boolean,
    ...(forRestart ? { forRestart: forRestart as boolean } : {}), ...(sinceStamp ? { since: sinceStamp } : {}) };
}

/** Lowercase conversation-ID/attachment-ID key. Copies always reside under the conversation ID directory. */
export const copyKey = (sessionId: string, attachmentId: string) => `${sessionId}/${attachmentId}`.toLowerCase();

/** Validate up to 500 distinct unused copies per deletion request, counting duplicates once. */
export function unusedTargets(value: unknown): UnusedFileTarget[] {
  if (!Array.isArray(value) || !value.length) throw new WireError(wire('wireWork.request.files.removeNone'), '지울 파일을 골라 줘.');
  if (value.length > UNUSED_REMOVE_MAX) throw new WireError(wire('wireWork.request.files.removeLimit', { limit: UNUSED_REMOVE_MAX }), '한 번에 500개까지 지울 수 있어.');
  const seen = new Set<string>();
  const targets: UnusedFileTarget[] = [];
  for (const item of value) {
    const target = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    if (!fits(unusedTargetSchema, target)) throw new WireError(wire('wireWork.request.files.removeTarget'), '지울 파일 정보가 올바르지 않아.');
    const sessionId = target.sessionId as string;
    const attachmentId = target.attachmentId as string;
    const key = copyKey(sessionId, attachmentId);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ sessionId, attachmentId, name: target.name as string });
  }
  return targets;
}
