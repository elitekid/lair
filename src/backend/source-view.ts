import { wire, WireError, wireOf } from '../shared/i18n/wire';
import { EVIDENCE_LIMITS, type AppRequest, type Attachment, type DocLocView, type DocTarget, type DocumentView, type EvidenceCite,
  type EvidenceOpen, type EvidenceSource, type FileTarget, type ProjectSourceList, type Session, type Turn } from '../shared/contracts';
import type { DocOwner, DocStatus } from '../documents/types';
import type { DocumentsClient } from './documents';
import { attachmentRoot, resolvedTarget, type FileTargetDeps } from './file-targets';
import { hashFile } from './project-source-state';
import { message } from './requests/common';
import type { ProjectSourceRecord } from './store';

export function createSourceViews(deps: {
  targets: FileTargetDeps;
  documents: Pick<DocumentsClient, 'chunk' | 'sheetWindow' | 'textAround' | 'read' | 'docxPreview'>;
  readProjectSources(projectId: string): ProjectSourceRecord[];
  projectSourceFile(record: ProjectSourceRecord): Promise<{ path: string }>;
  tempDocumentsDir(sessionId: string): Promise<string>;
  isTemporary(sessionId: string): boolean;
  hasProject(projectId: string): boolean;
  projectSourceList(projectId: string, kick: boolean): Promise<ProjectSourceList>;
}) {
  // ---- Opening evidence and viewing documents ----

  /** Find an attachment by ID in this session and its request ID if no longer pending. */
  function findAttachment(session: Session, attachmentId: string): { file: Attachment; turnId?: string } | undefined {
    for (const turn of session.turns) {
      const file = turn.attachments?.find(item => item.id === attachmentId);
      if (file) return { file, turnId: turn.id };
    }
    const pending = session.pendingAttachments?.find(item => item.id === attachmentId);
    return pending ? { file: pending } : undefined;
  }

  /** Resolve source, location, and excerpt for evidence ID s-c, searching this request then earlier ones in reverse order. */
  function findEvidence(session: Session, turn: Turn, s: number, c: number): { source: EvidenceSource; loc: DocLocView; excerpt?: string; excerptAt?: EvidenceCite['excerptAt']; definedIn: string; recordedIn: string } | undefined {
    const at = session.turns.findIndex(item => item.id === turn.id);
    const turns = session.turns.slice(0, at < 0 ? undefined : at + 1).reverse();
    let loc: DocLocView | undefined;
    let recordedIn = '';
    let excerpt: string | undefined;
    let excerptAt: EvidenceCite['excerptAt'];
    for (const item of turns) {
      const evidence = item.evidence;
      if (!evidence) continue;
      const cite = evidence.cited.find(entry => entry.s === s && entry.c === c);
      const placed = evidence.items.find(entry => entry.s === s && entry.c === c);
      if (!loc && (cite || placed)) { loc = cite?.loc ?? placed?.loc; recordedIn = item.id; }
      if (!excerpt && cite?.excerpt) { excerpt = cite.excerpt; excerptAt = cite.excerptAt; }
      if (loc && excerpt) break;
    }
    for (const item of turns) {
      const source = item.evidence?.sources.find(entry => entry.n === s);
      if (source && loc) return { source, loc, ...(excerpt ? { excerpt, ...(excerptAt ? { excerptAt } : {}) } : {}), definedIn: item.id, recordedIn };
    }
    return undefined;
  }

  async function evidenceOpen(request: Extract<AppRequest, { kind: 'source-view'; action: 'evidence' }>): Promise<EvidenceOpen> {
    const session = deps.targets.session(request.sessionId);
    if (!session) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    const turn = session.turns.find(item => item.id === request.turnId);
    if (!turn?.evidence) throw new WireError(wire('wireRequests.service.evidenceNone'), '이 요청에는 근거 기록이 없어.');
    const found = findEvidence(session, turn, request.s, request.c);
    if (!found) throw new WireError(wire('wireRequests.service.evidenceNumberMissing'), '이 번호는 근거 기록에 없어.');
    const { source, loc, definedIn } = found;
    let excerpt = found.excerpt;
    const base = { s: request.s, c: request.c, name: source.name, kind: source.kind, origin: source.origin, loc, definedIn, sourceVersion: source.sourceVersion };
    // Fall back to stored chunks for missing excerpts. Leave empty if unavailable.
    const stored = async (): Promise<string | undefined> => {
      if (excerpt) return excerpt;
      try {
        const root = session.temporary ? await deps.tempDocumentsDir(session.id) : undefined;
        const chunk = await deps.documents.chunk({ version: source.version, ...(root ? { root } : {}) }, request.c);
        return chunk?.text.slice(0, EVIDENCE_LIMITS.excerpt).replace(/[\uD800-\uDBFF]$/, '') || undefined;
      } catch { return undefined; }
    };
    const withExcerpt = async <T extends object>(value: T): Promise<T & { excerpt?: string; excerptAt?: EvidenceCite['excerptAt'] }> => {
      excerpt = await stored();
      return excerpt ? { ...value, excerpt, ...(found.excerpt && found.excerptAt ? { excerptAt: found.excerptAt } : {}) } : value;
    };
    try {
      if (source.origin === 'project') {
        const record = deps.readProjectSources(source.projectId!).find(item => item.id === source.sourceId);
        if (!record) return await withExcerpt({ ...base, match: false, reason: 'removed' as const, reasonText: '이 자료는 프로젝트에서 빠졌어.' });
        const file = await deps.projectSourceFile(record).catch(() => null);
        if (!file) return await withExcerpt({ ...base, match: false, reason: 'missing' as const, reasonText: '자료 파일이 없어졌어.' });
        const target: DocTarget = { projectId: record.projectId, sourceId: record.id };
        if (await hashFile(file.path) === source.sourceVersion) return request.excerpt ? await withExcerpt({ ...base, match: true, target }) : { ...base, match: true, target };
        return await withExcerpt({ ...base, match: false, reason: 'changed' as const, reasonText: '이 근거를 뽑은 뒤 파일이 바뀌었어.', current: target });
      }
      const located = findAttachment(session, source.attachmentId!);
      if (!located) return await withExcerpt({ ...base, match: false, reason: 'removed' as const, reasonText: '이 첨부를 찾을 수 없어.' });
      const target: FileTarget = located.turnId ? { sessionId: session.id, turnId: located.turnId, attachmentId: located.file.id } : { sessionId: session.id, attachmentId: located.file.id };
      let sha: string | undefined;
      try { sha = (await deps.targets.files(session.id).currentSha256(attachmentRoot(deps.targets, session.id), session.id, located.file)).sha256; } catch { sha = undefined; }
      if (!sha) return await withExcerpt({ ...base, match: false, reason: 'missing' as const, reasonText: '첨부 파일이 없어졌거나 열 수 없어.' });
      if (sha === source.sourceVersion) return request.excerpt ? await withExcerpt({ ...base, match: true, target }) : { ...base, match: true, target };
      return await withExcerpt({ ...base, match: false, reason: 'changed' as const, reasonText: '이 근거를 뽑은 뒤 파일이 바뀌었어.', current: target });
    } catch (error) {
      return await withExcerpt({ ...base, match: false, reason: 'unavailable' as const, reasonText: `원본을 확인하지 못했어. ${message(error)}` });
    }
  }

  /** Resolve document targets with existing file boundary, real path, and link checks. Use IDs for project sources and standard file targets for attachments, results, and workspace files. */
  async function resolveDocTarget(target: DocTarget): Promise<{ path: string; name: string; sessionId?: string; temporary: boolean; owner: DocOwner; outside?: true }> {
    if ('projectId' in target) {
      const record = deps.readProjectSources(target.projectId).find(item => item.id === target.sourceId);
      if (!record) throw new WireError(wire('wireRequests.service.sourceNotFound'), '프로젝트 자료를 찾을 수 없어.');
      const file = await deps.projectSourceFile(record);
      return { path: file.path, name: record.name, temporary: false, owner: { projectId: record.projectId, sourceId: record.id } };
    }
    // Resolve documents in read-only view mode so view-only answer paths and inline images can open even for docx, tables, and large text.
    const { sessionId, file, root } = await resolvedTarget(deps.targets, target, true);
    const info = await deps.targets.files(sessionId).info(root ?? deps.targets.fileRoot(file), sessionId, file);
    const temporary = sessionId !== null && deps.isTemporary(sessionId);
    return { path: info.path, name: info.name, ...(sessionId ? { sessionId } : {}), temporary, owner: { ...(sessionId ? { sessionId } : {}), ...(temporary ? { temporary: true } : {}) },
      ...(info.outside ? { outside: true as const } : {}) };
  }

  async function documentView(request: Extract<AppRequest, { kind: 'source-view'; action: 'document' }>, remote = false): Promise<DocumentView> {
    if (deps.targets.closing()) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    const limited = remote && (request as { remoteOutsideOk?: unknown }).remoteOutsideOk !== true;
    const resolved = await resolveDocTarget(limited ? Object.assign({}, request.target, { insideOnly: true }) : request.target);
    // Allow remote viewing of external documents only when the main process supplies an enabled remote setting. Log each opening.
    // Reject if the value is absent, including server paths that omit it.
    if (remote && resolved.outside) {
      const marked = request as { remoteOutsideOk?: unknown; byDevice?: unknown };
      if (marked.remoteOutsideOk !== true) throw new WireError(wire('wireWork.fileNote.outsideRemoteOff'), '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.');
    }
    const { name, path } = resolved;
    const view = request.view;
    try {
      if (view.kind === 'sheet') {
        const result = await deps.documents.sheetWindow({ path, name, ...(view.sheet !== undefined ? { sheet: view.sheet } : {}), ...(view.row !== undefined ? { row: view.row } : {}),
          ...(view.col !== undefined ? { col: view.col } : {}), ...(view.rows !== undefined ? { rows: view.rows } : {}), ...(view.cols !== undefined ? { cols: view.cols } : {}),
          ...(request.expectSource ? { expectSource: request.expectSource } : {}) });
        return { kind: 'sheet', ok: result.ok, ...(result.reason ? { reason: result.reason } : {}), ...(result.reasonI18n ? { reasonI18n: result.reasonI18n } : {}), name, ...(result.sourceVersion ? { sourceVersion: result.sourceVersion } : {}),
          sheets: result.sheets, sheet: result.sheet, row: result.row, col: result.col, rowCount: result.rowCount, colCount: result.colCount, totalRows: result.totalRows, totalCols: result.totalCols,
          cells: result.cells, cut: result.cut };
      }
      if (view.kind === 'text') {
        const result = await deps.documents.textAround({ path, line: view.line, ...(view.before !== undefined ? { before: view.before } : {}), ...(view.after !== undefined ? { after: view.after } : {}),
          ...(request.expectSource ? { expectSource: request.expectSource } : {}) });
        return { kind: 'text', ok: result.ok, ...(result.reason ? { reason: result.reason } : {}), ...(result.reasonI18n ? { reasonI18n: result.reasonI18n } : {}), name, ...(result.sourceVersion ? { sourceVersion: result.sourceVersion } : {}),
          totalLines: result.totalLines, from: result.from, to: result.to, target: result.target, text: result.text, truncated: result.truncated,
          ...(result.targetTruncated ? { targetTruncated: true } : {}) };
      }
      // Build docx previews from the stored extraction's location map. Read first if missing, reusing stored identical bytes.
      const tempDir = resolved.temporary && resolved.sessionId ? await deps.tempDocumentsDir(resolved.sessionId) : undefined;
      const job = deps.documents.read({ path, name, owner: resolved.owner, ...(tempDir ? { tempDir } : {}) });
      const status = await Promise.race([job.done, new Promise<DocStatus | undefined>(done => setTimeout(() => done(undefined), 60_000).unref())]);
      if (!status) return { kind: 'docx', ok: false, reason: '문서를 읽는 데 시간이 걸려 미리보기를 만들지 못했어. 잠시 뒤 다시 열어 줘.', reasonI18n: wire('wireWork.documents.preview.pending'), name, html: '', blocks: 0 };
      if (request.expectSource && status.sourceVersion && status.sourceVersion !== request.expectSource) return { kind: 'docx', ok: false, reason: 'changed', name, html: '', blocks: 0 };
      // A failed read has a ref but no preview. Show why it failed.
      if (!status.ref || status.state === 'failed') return { kind: 'docx', ok: false, reason: status.reason ?? '이 문서를 읽지 못했어.', ...(status.reason ? (status.reasonI18n ? { reasonI18n: status.reasonI18n } : {}) : { reasonI18n: wire('wireWork.documents.preview.unreadable') }), name, html: '', blocks: 0 };
      const preview = await deps.documents.docxPreview(status.ref);
      return { kind: 'docx', ok: preview.ok, ...(preview.reason ? { reason: preview.reason } : {}), ...(preview.reasonI18n ? { reasonI18n: preview.reasonI18n } : {}), name, html: preview.html, blocks: preview.blocks };
    } catch (error) {
      const reason = message(error);
      const reasonI18n = wireOf(error);
      if (view.kind === 'sheet') return { kind: 'sheet', ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), name, sheets: [], sheet: '', row: 1, col: 1, rowCount: 0, colCount: 0, totalRows: 0, totalCols: 0, cells: [], cut: [] };
      if (view.kind === 'text') return { kind: 'text', ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), name, totalLines: 0, from: 0, to: 0, target: view.line, text: '', truncated: false };
      return { kind: 'docx', ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), name, html: '', blocks: 0 };
    }
  }

  async function sourceView(request: Extract<AppRequest, { kind: 'source-view' }>, remote = false): Promise<ProjectSourceList | EvidenceOpen | DocumentView> {
    if (request.action === 'list') {
      if (!deps.hasProject(request.projectId)) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
      return deps.projectSourceList(request.projectId, true);
    }
    if (request.action === 'evidence') return evidenceOpen(request);
    return documentView(request, remote);
  }

  return { findEvidence, sourceView };
}
