// Project source listing (projectSourceViews) and read result storage (recordProjectRead), moved unchanged from service.ts.
import { wire, type WireText, type WireTexts } from '../shared/i18n/wire';
import type { DocStateView, ProjectSourceHealth, ProjectSourceView } from '../shared/contracts';
import type { DocJob, DocStatus } from '../documents/types';
import { extractorVersionFor } from '../documents/versions';
import { message } from './requests/common';
import { wireReason } from './wire-reason';
import { docStateView } from './evidence';
import { sizedWireText, wirePairsOf, type ProjectSourceRecord } from './store';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** Stream SHA-256 of file contents using the same byte hashing as source versions. Moved unchanged from service.ts. */
export function hashFile(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const input = createReadStream(path);
    input.on('data', chunk => hash.update(chunk));
    input.on('error', reject);
    input.on('end', () => resolveHash(hash.digest('hex')));
  });
}

/** Ephemeral state for one read. Attachment key a:<chat>:<attachment>, project source key p:<project>:<source>. */
export interface DocRead {
  key: string;
  job: DocJob;
  status: DocStatus;
  settled: boolean;
  path: string;
  name: string;
  temporary: boolean;
  sessionId?: string;
  attachmentId?: string;
  projectId?: string;
  sourceId?: string;
  /** Size and modification time at read start for detecting possible project source changes. */
  size?: number;
  mtimeMs?: number;
}

export const PROJECT_CHUNK_LIMIT_REASON = '프로젝트 자료 한도(조각 2만 개)를 넘어 쓰지 않아';

/** Return up to 50 key pairs for storage only if the original length matches, the shape is valid and at least one key exists. */
function storedKeys(pairs: WireTexts | undefined, length: number): WireTexts | undefined {
  const kept = wirePairsOf(pairs, length)?.slice(0, 50);
  return kept?.some(item => item !== null) ? kept : undefined;
}

/** Limited service functions required by projectSourceViews. */
export interface ProjectSourceViewsDeps {
  projectOverLimit: (projectId: string) => Set<string>;
  readProjectSources: (projectId: string) => ProjectSourceRecord[];
  projectSourceCheck: (record: ProjectSourceRecord) => Promise<{ health: ProjectSourceHealth; size?: number; archived: boolean; failedSame: boolean }>;
  docRead: (key: string) => DocRead | undefined;
}

export async function projectSourceViews(deps: ProjectSourceViewsDeps, projectId: string): Promise<ProjectSourceView[]> {
    const views: ProjectSourceView[] = [];
    const over = deps.projectOverLimit(projectId);
    for (const record of deps.readProjectSources(projectId)) {
      const check = await deps.projectSourceCheck(record);
      const size = check.size ?? record.size;
      // If the same file already failed to read, show the failure and reason instead of requesting a reread.
      const health: ProjectSourceHealth = check.failedSame ? 'ok' : check.health;
      const live = deps.docRead(`p:${projectId}:${record.id}`);
      const stored: DocStateView | undefined = record.state ? { state: record.state, kind: record.kind, missing: record.missing ?? [], ...(record.missingI18n ? { missingI18n: record.missingI18n } : {}),
        notes: record.notes ?? [], ...(record.notesI18n ? { notesI18n: record.notesI18n } : {}),
        ...(record.reason ? { reason: record.reason } : {}), ...(record.reasonI18n ? { reasonI18n: record.reasonI18n } : {}), ...(record.chunkCount !== undefined ? { chunkCount: record.chunkCount } : {}), ...(record.charCount !== undefined ? { charCount: record.charCount } : {}) } : undefined;
      let read = live ? docStateView(live.status) : stored;
      if (read && over.has(record.id) && read.state !== 'reading' && read.state !== 'queued') read = { ...read, reason: PROJECT_CHUNK_LIMIT_REASON, reasonI18n: wire('wireWork.sources.chunkLimit') };
      views.push({ id: record.id, projectId, name: record.name, kind: record.kind, mode: record.mode, path: record.mode === 'reference' ? record.path : record.from ?? record.name,
        addedAt: record.addedAt, ...(size !== undefined ? { size } : {}), ...(record.readAt ? { readAt: record.readAt } : {}), health, ...(read ? { read } : {}) });
    }
    return views;
}

/** Limited service functions and values required by recordProjectRead. */
export interface ProjectReadRecordDeps {
  closing: () => boolean;
  readProjectSources: (projectId: string) => ProjectSourceRecord[];
  saveProjectSource: (record: ProjectSourceRecord) => void;
  reportError: (text: string, i18n?: WireText) => void;
}

/** Save the last read version and summary on completion unless the source was removed meanwhile. Preserve the previous version on failure or cancellation. */
export function recordProjectRead(deps: ProjectReadRecordDeps, entry: DocRead, status: DocStatus): void {
    if (deps.closing()) return;
    try {
      const record = deps.readProjectSources(entry.projectId!).find(item => item.id === entry.sourceId);
      if (!record) return;
      const next: ProjectSourceRecord = { ...record, state: status.state, readAt: new Date(status.finishedAt ?? Date.now()).toISOString() };
      delete next.reason; delete next.reasonI18n; delete next.missing; delete next.missingI18n; delete next.notes; delete next.notesI18n; delete next.chunkCount; delete next.charCount;
      if (status.reason) {
        next.reason = status.reason.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
        if (sizedWireText(status.reasonI18n)) next.reasonI18n = status.reasonI18n;
      }
      // Trim key pairs at the same 50-entry cutoff as the originals. Omit pairs if lengths differ or no keys exist.
      if (status.missing.length) {
        next.missing = status.missing.slice(0, 50).map(text => text.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''));
        const keys = storedKeys(status.missingI18n, status.missing.length);
        if (keys) next.missingI18n = keys;
      }
      if (status.notes.length) {
        next.notes = status.notes.slice(0, 50).map(text => text.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''));
        const keys = storedKeys(status.notesI18n, status.notes.length);
        if (keys) next.notesI18n = keys;
      }
      if (status.chunkCount !== undefined) next.chunkCount = status.chunkCount;
      if (status.charCount !== undefined) next.charCount = status.charCount;
      if ((status.state === 'done' || status.state === 'partial') && status.sourceVersion && status.version) {
        next.sourceVersion = status.sourceVersion; next.version = status.version;
        if (entry.size !== undefined) next.size = entry.size;
        if (entry.mtimeMs !== undefined) next.mtimeMs = entry.mtimeMs;
        next.extractor = extractorVersionFor(next.kind);
        delete next.failedSize; delete next.failedMtimeMs;
      } else if ((status.state === 'failed' || status.state === 'unsupported') && !status.cancelled) {
        // Retain the failed source candidate to prevent automatic retries for the same file in lists and requests. Allow manual rereads.
        if (entry.size !== undefined) next.failedSize = entry.size; else delete next.failedSize;
        if (entry.mtimeMs !== undefined) next.failedMtimeMs = entry.mtimeMs; else delete next.failedMtimeMs;
      }
      deps.saveProjectSource(next);
    } catch (error) { deps.reportError(`프로젝트 자료 읽기 결과를 저장하지 못했어. ${message(error)}`, wire('wireRequests.service.sourcesResultNotSaved', wireReason(error))); }
}
