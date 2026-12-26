// Which files a restart may hand to the new conversation. Moved from service.ts.
import { basename } from 'node:path';
import { wire, WireError } from '../shared/i18n/wire';
import type { RestartDocument, Session } from '../shared/contracts';
import { RESTART_DOCUMENT_LIMIT } from './inputs/app-request';
import { recordPath } from './path-compare';

/** Attachments and results eligible as restart documents, deduplicated by path with first occurrence winning. */
export function knownDocuments(session: Session): Map<string, RestartDocument> {
  const known = new Map<string, RestartDocument>();
  for (const turn of session.turns) {
    for (const file of turn.attachments ?? []) if (!known.has(file.path)) known.set(file.path, { name: file.name, path: file.path, source: 'attachment', mode: file.mode });
    for (const file of turn.resultFiles ?? []) if (!known.has(file.path)) known.set(file.path, { name: basename(file.path), path: file.path, source: 'result' });
  }
  return known;
}

/**
 * Accept only this session's attachments and results plus documents from any restart suggestion, including project sources.
 * Accept at most 120. Reject excess without silent truncation.
 */
export function restartDocuments(session: Session, paths: string[], asked: RestartDocument[] | undefined, home: string | undefined): RestartDocument[] {
  const known = knownDocuments(session);
  for (const doc of asked ?? []) if (!known.has(doc.path)) known.set(doc.path, doc);
  const chosen: RestartDocument[] = [];
  for (const path of new Set(paths)) {
    const doc = known.get(path) ?? [...known.values()].find(item => recordPath(item, home) === path);
    if (!doc) throw new WireError(wire('wireRequests.service.restartDocMissing'), '고른 문서를 이 대화의 첨부·결과 파일에서 찾지 못했어. 목록을 다시 열어 골라 줘.');
    chosen.push(doc);
  }
  if (chosen.length > RESTART_DOCUMENT_LIMIT) throw new WireError(wire('wireWork.request.restartDocLimit', { limit: RESTART_DOCUMENT_LIMIT }), `새로 시작에 넘길 문서는 ${RESTART_DOCUMENT_LIMIT}개까지야. 줄여서 다시 골라 줘.`);
  return chosen;
}
