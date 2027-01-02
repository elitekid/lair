// buildSourceBundle assembles request sources with its own constants and read record types, extracted unchanged from service.ts.
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { asyncReplyDisplay } from '../shared/async-reply';
import { ACTIVITY_DETAIL_LIMITS } from '../shared/session-run';
/** Re-export the shared expanded activity text limit to avoid another import in service.ts. */
export { ACTIVITY_DETAIL_LIMITS };
/** Activity title during source preparation, extracted from service.ts. */
export const SOURCES_TITLE = '자료 준비 중';
import { wire, type WireText, type WireTexts } from '../shared/i18n/wire';
import type { Activity, Attachment, DocKindView, DocLocView, EvidenceItem, EvidenceSkipped, EvidenceSource, ProjectSourceHealth, Session, Turn, TurnEvidence } from '../shared/contracts';
import type { DocChunkInfo, DocJob, DocRef, DocStatus } from '../documents/types';
import type { DocumentsClient } from './documents';
import type { ProjectSourceRecord } from './store';
import { sourceBudget } from './source-budget';
import { extentText, locLabel, omittedText } from './evidence';
import { PROJECT_CHUNK_LIMIT_REASON, type DocRead } from './project-source-state';
import { wireReason } from './wire-reason';
import { retitleActivity, setActivityDetailItems } from './turn-state';

/** Total per-request wait for sources still being read. */
const SOURCE_WAIT_MS = 20_000;
/** Overall per-request preparation deadline. Chunk listing, search and reads honor this deadline and the abort signal. */
const SOURCE_PREPARE_MS = 30_000;
const SOURCE_TIMEOUT_REASON = '자료 준비 시간을 넘었어';
const REREAD_MISSING_REASON = '보관이 없어 다시 읽는 중이라 이번 요청에는 넣지 못했어';
export class SourceAborted extends Error {}
const PROJECT_SHARE = 0.2;
const PROJECT_SHARE_MAX = 16_000;
/**
 * Heuristic minimum project source score (absolute BM25 score from each source's own index) and maximum chunks per batch.
 * Too high excludes small single-chunk sources (about 0.6 for one word). Too low admits irrelevant chunks from large sources on one common word.
 */
const PROJECT_MIN_SCORE = 0.8;
const PROJECT_MAX_HITS = 12;
/** Estimated characters per chunk for headers and source lines. */
const CHUNK_HEAD_CHARS = 48;

type DetailItem = NonNullable<Activity['detailItemsI18n']>[number];
/** Evidence line with raw text and nullable UI key. Split into parallel arrays at the boundary. */
interface Line { text: string; i18n: WireText | null }
const line = (text: string, i18n?: WireText): Line => ({ text, i18n: i18n ?? null });
/** Pair extractor or stored raw lines with corresponding keys. Discard keys on length mismatch. */
const keyedLines = (texts: string[], pairs: WireTexts | undefined): Line[] => texts.map((text, index) => line(text, pairs?.length === texts.length ? pairs[index] ?? undefined : undefined));
/** Split items into two boundary arrays. Omit the companion array when keyed is false. */
const splitLines = (lines: Line[]): { texts: string[]; keys: WireTexts; keyed: boolean } => ({ texts: lines.map(item => item.text), keys: lines.map(item => item.i18n), keyed: lines.some(item => item.i18n !== null) });

/** One omitted source with a reason key if available. */
const skipEntry = (name: string, origin: 'request' | 'project', reason: string, reasonI18n?: WireText): EvidenceSkipped => ({ name, origin, reason, ...(reasonI18n ? { reasonI18n } : {}) });

/**
 * For failed or partial reads, render keyed inner reasons in Korean and English as reason and reasonEn. Only this outer key uses language-specific arguments.
 * Without a key use the raw text for both. Truncate arguments to the 500-character storage validation limit.
 */
function wrappedReason(key: 'wireDocs.evidence.unreadableWith' | 'wireDocs.evidence.partialWith', reason: string, inner?: WireText): WireText {
  const drawn = wireReason(inner ? Object.assign(new Error(reason), { i18n: inner }) : new Error(reason));
  const reasons = { reason: drawn.reason.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), reasonEn: drawn.reasonEn.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') };
  return wire(key, reasons);
}

/** Create fixed preparation reason and note keys once per module. Their raw text corresponds to the constants below. */
const KEY = {
  timeout: wire('wireDocs.evidence.timeout'), rereadMissing: wire('wireDocs.evidence.rereadMissing'), chunkLimit: wire('wireWork.sources.chunkLimit'),
  fileOpenFailed: wire('wireDocs.evidence.fileOpenFailed'), stillReading: wire('wireDocs.evidence.stillReading'), unsupported: wire('wireDocs.reason.unsupported'),
  reasonUnknown: wire('wireDocs.evidence.reasonUnknown'), noTextRead: wire('wireDocs.evidence.noTextRead'), originalMissing: wire('wireDocs.evidence.originalMissing'),
  notReadYet: wire('wireDocs.evidence.notReadYet'), overBudget: wire('wireDocs.evidence.overBudget'), staleUsed: wire('wireDocs.evidence.staleUsed'),
  partial: wire('wireDocs.evidence.partial'), notAdded: wire('wireDocs.summary.notAdded'), notEnoughRoom: wire('wireDocs.summary.notEnoughRoom'),
};
const partialNote = (reason?: string, reasonI18n?: WireText): Line => (reason ? line(`일부만 읽음: ${reason}`, wrappedReason('wireDocs.evidence.partialWith', reason, reasonI18n)) : line('일부만 읽음', KEY.partial));
const UNKNOWN_REASON = '이유를 알 수 없어';

/** Summary heading keys by combination of request and project source counts. */
function summaryHeadKey(requests: number, projects: number, chunks: number): WireText {
  if (requests && projects) return wire('wireDocs.summary.addedBoth', { requests, projects, chunks });
  if (requests) return wire('wireDocs.summary.addedRequest', { requests, chunks });
  if (projects) return wire('wireDocs.summary.addedProject', { projects, chunks });
  return wire('wireDocs.summary.addedChunks', { chunks });
}

/**
 * Fit activity items to storage limits. Keep the first items up to the count limit and truncate each raw value to its character limit.
 * Drop the first item exceeding the expanded text total including newlines and everything after it. Return an empty array (field absent) if no items or keyed text remain.
 */
function fitDetailItems(items: DetailItem[]): DetailItem[] {
  const limits = ACTIVITY_DETAIL_LIMITS;
  const kept: DetailItem[] = [];
  let used = 0;
  for (const item of items.slice(0, limits.items)) {
    const raw = item.raw.slice(0, limits.itemRaw).replace(/[\uD800-\uDBFF]$/, '');
    used += (kept.length ? 1 : 0) + raw.length;
    if (used > limits.chars) break;
    kept.push(raw === item.raw ? item : { ...item, raw });
  }
  return kept.some(item => item.text) ? kept : [];
}

/** Copy the preparation title (first summary line), key and expanded items to the progress row in service.ts prepareSources. Clear the title key if absent. */
export function applySourceSummary(target: Activity, built: { summary: string; titleI18n?: WireText; detailItems?: DetailItem[] }, fallbackTitle: string): void {
  retitleActivity(target, built.summary.split('\n')[0] || fallbackTitle, built.titleI18n);
  if (built.detailItems?.length) setActivityDetailItems(target, built.detailItems);
}


/** Fixed in-memory source bundle per request. Send text to the engine and use excerpts when finalizing evidence. */
export interface SourceBundle {
  text: string;
  excerpts: Map<string, string>;
  refs: DocRef[];
}

/** Narrow service callbacks and values required by buildSourceBundle. */
export interface SourceBundleDeps {
  textLanguageOf: (session: Session) => InstructionLanguage;
  engineLanguageOf: (session: Session) => InstructionLanguage;
  turnSlot: (turn: Turn) => string;
  ensureAttachmentRead: (session: Session, file: Attachment) => Promise<DocRead | undefined>;
  documents: Pick<DocumentsClient, 'wait' | 'status' | 'heads' | 'chunks' | 'search'>;
  session: (id: string) => Session | undefined;
  readProjectSources: (projectId: string) => ProjectSourceRecord[];
  projectOverLimit: (projectId: string) => Set<string>;
  projectSourceCheck: (record: ProjectSourceRecord) => Promise<{ health: ProjectSourceHealth; size?: number; archived: boolean; failedSame: boolean }>;
  kickProjectRead: (record: ProjectSourceRecord, force?: boolean) => Promise<void>;
}

/** Prepare sources. Return undefined on cancellation. With no included sources, the record may contain only skipped without a bundle. */
export async function buildSourceBundle(deps: SourceBundleDeps, session: Session, turn: Turn, prior: Turn[], requestFiles: Attachment[], reattached: Attachment[], projectOn: boolean, controller: AbortController, reserve = 0):
  Promise<{ bundle?: SourceBundle; evidence?: TurnEvidence; summary: string; titleI18n?: WireText; detailItems?: DetailItem[]; empty?: boolean } | undefined> {
    // Use engine language for source text sent to the engine and text language for visible stored evidence and progress rows.
    const language = deps.engineLanguageOf(session);
    const textLanguage = deps.textLanguageOf(session);
    const text = engineText(ENGINE_TEXT.sourceContext, language);
    const shownText = engineText(ENGINE_TEXT.sourceContext, textLanguage);
    const skipped: EvidenceSkipped[] = [];
    const base = sourceBudget(session, deps.turnSlot(turn), prior);
    // Deduct characters added to context by referenced conversations, including headings and separators, from the document budget.
    const budget = reserve > 0 ? { ...base, chars: Math.max(0, base.chars - reserve) } : base;
    // Bound document worker calls by the abort signal and overall 30-second deadline. Return undefined on expiry to skip that source. Throw on cancellation.
    const startedMs = Date.now();
    const bounded = async <T>(work: () => Promise<T>): Promise<{ value: T } | undefined> => {
      if (controller.signal.aborted) throw new SourceAborted();
      const left = SOURCE_PREPARE_MS - (Date.now() - startedMs);
      if (left <= 0) return undefined;
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const limit = new Promise<'timeout'>(done => { timer = setTimeout(() => done('timeout'), left); });
      const stop = new Promise<'aborted'>(done => { onAbort = () => done('aborted'); controller.signal.addEventListener('abort', onAbort, { once: true }); });
      try {
        const out = await Promise.race([work().then(value => ({ value })), limit, stop]);
        if (out === 'aborted') throw new SourceAborted();
        return out === 'timeout' ? undefined : out;
      } finally { clearTimeout(timer); if (onAbort) controller.signal.removeEventListener('abort', onAbort); }
    };

    // Request only four indexes or full texts at a time per stage. bounded starts no work after the deadline.
    const readStage = async <T>(sources: readonly { ref: DocRef }[], read: (ref: DocRef) => Promise<T>) => {
      const limit = 4;
      const results: Array<{ value: T } | undefined> = [];
      for (let i = 0; i < sources.length; i += limit) {
        const batch = sources.slice(i, i + limit);
        results.push(...await Promise.all(batch.map(source => bounded(() => read(source.ref)))));
      }
      return results;
    };

    // Start reading request sources unless already started and wait up to 20 seconds.
    interface Ready { file: Attachment; status: DocStatus; ref: DocRef; prior: boolean }
    const reads = await Promise.all([...requestFiles.map(file => deps.ensureAttachmentRead(session, file).then(entry => ({ file, entry, prior: false }))),
      ...reattached.map(file => deps.ensureAttachmentRead(session, file).then(entry => ({ file, entry, prior: true })))]);
    const jobs = reads.flatMap(item => item.entry ? [item.entry.job] : []);
    if (jobs.length) {
      const waited = await deps.documents.wait(jobs, { timeoutMs: SOURCE_WAIT_MS, signal: controller.signal });
      if (waited.reason === 'aborted' || controller.signal.aborted) return undefined;
    }
    const ready: Ready[] = [];
    for (const item of reads) {
      const status = item.entry ? deps.documents.status(item.entry.job.id) ?? item.entry.status : undefined;
      if (!status) { if (!item.prior) skipped.push(skipEntry(item.file.name, 'request', '파일을 열지 못해 읽지 못했어', KEY.fileOpenFailed)); continue; }
      if (status.state === 'queued' || status.state === 'reading') { skipped.push(skipEntry(item.file.name, 'request', '아직 읽는 중이라 이번 요청에는 넣지 못했어', KEY.stillReading)); continue; }
      if (status.state === 'unsupported') { if (!item.prior) skipped.push(skipEntry(item.file.name, 'request', status.reason ?? '이 형식은 아직 읽지 않아', status.reason ? status.reasonI18n : KEY.unsupported)); continue; }
      if (status.state === 'failed' || !status.ref || !status.sourceVersion || !status.version) {
        skipped.push(skipEntry(item.file.name, 'request', `못 읽음: ${status.reason ?? UNKNOWN_REASON}`,
          wrappedReason('wireDocs.evidence.unreadableWith', status.reason ?? UNKNOWN_REASON, status.reason ? status.reasonI18n : KEY.reasonUnknown)));
        continue;
      }
      if (!status.chunkCount) { skipped.push(skipEntry(item.file.name, 'request', '읽은 글이 없어', KEY.noTextRead)); continue; }
      ready.push({ file: item.file, status, ref: status.ref, prior: item.prior });
    }

    // Recheck project source registration, removal and disabled status at assembly. Use listing checks for size, mtime, original, archive and extractor version per source.
    // On change or missing archive, start rereading. For this request use the previous version with a rereading note only if archived, otherwise omit it.
    const liveSession = deps.session(session.id);
    const projectUse: Array<{ record: ProjectSourceRecord; stale: boolean }> = [];
    if (projectOn && liveSession && !liveSession.sourcesOff) {
      const over = deps.projectOverLimit(session.projectId!);
      for (const record of deps.readProjectSources(session.projectId!)) {
        if (over.has(record.id)) { skipped.push(skipEntry(record.name, 'project', PROJECT_CHUNK_LIMIT_REASON, KEY.chunkLimit)); continue; }
        const checked = await bounded(() => deps.projectSourceCheck(record));
        if (!checked) { skipped.push(skipEntry(record.name, 'project', SOURCE_TIMEOUT_REASON, KEY.timeout)); continue; }
        const check = checked.value;
        if (check.health === 'original-missing') { skipped.push(skipEntry(record.name, 'project', '원본을 찾을 수 없어 넣지 못했어', KEY.originalMissing)); continue; }
        if (check.health === 'ok') { if (record.version && record.sourceVersion) projectUse.push({ record, stale: false }); continue; }
        if (check.failedSame) {
          skipped.push(skipEntry(record.name, 'project', `못 읽음: ${record.reason ?? UNKNOWN_REASON}`,
            wrappedReason('wireDocs.evidence.unreadableWith', record.reason ?? UNKNOWN_REASON, record.reason ? record.reasonI18n : KEY.reasonUnknown)));
          continue;
        }
        void deps.kickProjectRead(record);
        if (check.health !== 'unread' && check.archived && record.version && record.sourceVersion) projectUse.push({ record, stale: true });
        else if (check.health === 'unread') skipped.push(skipEntry(record.name, 'project', '아직 읽지 않아 이번 요청에는 넣지 못했어', KEY.notReadYet));
        else skipped.push(skipEntry(record.name, 'project', REREAD_MISSING_REASON, KEY.rereadMissing));
      }
    }
    // Allocate source numbers from prior conversation evidence using max plus one without recycling. Keep the number for the same source and extraction version.
    // Search backward only for current versions. Retain the latest number per ID even when several IDs share a version.
    const pending = new Map<string, Set<string>>();
    const want = (version: string, id: string) => {
      const ids = pending.get(version);
      if (ids) ids.add(id);
      else pending.set(version, new Set([id]));
    };
    for (const { file, status } of ready) want(status.version!, `request:${file.id}`);
    for (const { record } of projectUse) want(record.version!, `project:${record.projectId}:${record.id}`);
    const numbered = new Map<string, number>();
    let maxN = 0;
    for (let i = prior.length - 1; i >= 0; i--) {
      const evidence = prior[i].evidence;
      if (!evidence) continue;
      for (let j = evidence.sources.length - 1; j >= 0; j--) {
        const source = evidence.sources[j];
        maxN = Math.max(maxN, source.n);
        const ids = pending.get(source.version);
        if (!ids) continue;
        const id = source.origin === 'project' ? `project:${source.projectId}:${source.sourceId}` : `${source.origin}:${source.attachmentId}`;
        if (!ids.delete(id)) continue;
        numbered.set(`${id}:${source.version}`, source.n);
        if (!ids.size) pending.delete(source.version);
      }
      for (const cite of evidence.cited) maxN = Math.max(maxN, cite.s);
      for (const key of evidence.unknown) maxN = Math.max(maxN, Number(key.slice(1).split('-')[0]) || 0);
    }
    const numberFor = (key: string): number => { const known = numbered.get(key); if (known) return known; maxN += 1; numbered.set(key, maxN); return maxN; };

    const projectShare = projectUse.length ? Math.min(PROJECT_SHARE_MAX, Math.floor(budget.chars * PROJECT_SHARE)) : 0;
    const requestBudget = Math.max(0, budget.chars - projectShare);
    // Search documents with user text, leaving engine input unchanged.
    const queryText = asyncReplyDisplay(turn.prompt);

    interface Picked { n: number; origin: 'request' | 'project'; name: string; kind: DocKindView; status: Pick<DocStatus, 'pages' | 'blocks' | 'lines' | 'sheets' | 'locKind'>; ref: DocRef;
      sourceVersion: string; version: string; mode: 'full' | 'search'; total: number; heads: DocChunkInfo[]; chunks: Array<{ n: number; loc: DocLocView; chars: number; text: string }>;
      notes: Line[]; missing: Line[]; attachmentId?: string; projectId?: string; sourceId?: string }
    const picked: Picked[] = [];
    let requestSources: Picked[] = [];
    const indexes = await readStage(ready, ref => deps.documents.heads(ref));
    for (const [index, item] of ready.entries()) {
      const status = item.status;
      const headsDone = indexes[index];
      if (!headsDone) { skipped.push(skipEntry(item.file.name, 'request', SOURCE_TIMEOUT_REASON, KEY.timeout)); continue; }
      const heads = headsDone.value;
      requestSources.push({ n: numberFor(`request:${item.file.id}:${status.version}`), origin: 'request', name: item.file.name, kind: status.kind as DocKindView,
        status: { pages: status.pages, blocks: status.blocks, lines: status.lines, sheets: status.sheets, locKind: status.locKind }, ref: item.ref,
        sourceVersion: status.sourceVersion!, version: status.version!, mode: 'full', total: heads.length, heads, chunks: [],
        notes: [...keyedLines(status.notes, status.notesI18n), ...(status.state === 'partial' ? [partialNote(status.reason, status.reasonI18n)] : [])],
        missing: keyedLines(status.missing, status.missingI18n), attachmentId: item.file.id });
    }
    // Include full text if it fits. On overflow or sources reattached from earlier requests, search by prompt up to budget. Start from the first chunks if none match.
    const sumChars = requestSources.reduce((total, source) => total + source.heads.reduce((part, head) => part + head.chars + CHUNK_HEAD_CHARS, 0), 0);
    const hasReattached = ready.some(item => item.prior);
    if (requestSources.length) {
      if (!hasReattached && sumChars <= requestBudget) {
        const timedOut = new Set<Picked>();
        const bodies = await readStage(requestSources, ref => deps.documents.chunks(ref));
        for (const [index, source] of requestSources.entries()) {
          const all = bodies[index];
          if (!all) { timedOut.add(source); skipped.push(skipEntry(source.name, 'request', SOURCE_TIMEOUT_REASON, KEY.timeout)); continue; }
          source.chunks = all.value.map(chunk => ({ n: chunk.n, loc: chunk.loc as DocLocView, chars: chunk.chars, text: chunk.text }));
        }
        requestSources = requestSources.filter(source => !timedOut.has(source));
      } else {
        for (const source of requestSources) source.mode = 'search';
        const query = queryText.trim() || requestSources.map(source => source.name).join(' ');
        const searchDone = requestBudget > 0
          ? await bounded(() => deps.documents.search({ refs: requestSources.map(source => source.ref), query, budgetChars: Math.floor(requestBudget * 0.9), minScore: 0, maxHits: 200 })) : undefined;
        if (requestBudget > 0 && !searchDone) {
          for (const source of requestSources) skipped.push(skipEntry(source.name, 'request', SOURCE_TIMEOUT_REASON, KEY.timeout));
          requestSources = [];
        }
        for (const hit of searchDone?.value.hits ?? []) {
          const owner = requestSources.find(source => source.ref.version === hit.ref.version && source.ref.root === hit.ref.root);
          owner?.chunks.push({ n: hit.n, loc: hit.loc as DocLocView, chars: hit.chars, text: hit.text });
        }
        if (requestSources.length && !requestSources.some(source => source.chunks.length) && requestBudget > 0) {
          // Divide equally per source, rounding down. Determine the last included index first so excerpts avoid retaining full text.
          const share = Math.floor(requestBudget * 0.9 / requestSources.length);
          const timedOut = new Set<Picked>();
          for (const source of requestSources) {
            let used = 0;
            let last = 0;
            for (const head of source.heads) {
              const cost = head.chars + CHUNK_HEAD_CHARS;
              if (used + cost > share) break;
              used += cost;
              last = head.n;
            }
            if (!last) continue;
            const prefix = await bounded(() => deps.documents.chunks(source.ref, 1, last));
            if (!prefix) { timedOut.add(source); skipped.push(skipEntry(source.name, 'request', SOURCE_TIMEOUT_REASON, KEY.timeout)); continue; }
            source.chunks = prefix.value.map(chunk => ({ n: chunk.n, loc: chunk.loc as DocLocView, chars: chunk.chars, text: chunk.text }));
          }
          requestSources = requestSources.filter(source => !timedOut.has(source));
        }
      }
    }
    picked.push(...requestSources);

    // Always search project sources and omit results below the minimum score.
    if (projectUse.length && projectShare > 0 && queryText.trim()) {
      const byVersion = new Map<string, { record: ProjectSourceRecord; stale: boolean }>();
      for (const use of projectUse) byVersion.set(use.record.version!, use);
      const searchDone = await bounded(() => deps.documents.search({ refs: [...byVersion.keys()].map(version => ({ version })), query: queryText, budgetChars: Math.floor(projectShare * 0.9),
        minScore: PROJECT_MIN_SCORE, maxHits: PROJECT_MAX_HITS }));
      if (!searchDone) for (const use of projectUse) skipped.push(skipEntry(use.record.name, 'project', SOURCE_TIMEOUT_REASON, KEY.timeout));
      const searched = searchDone?.value;
      for (const ref of searched?.missingRefs ?? []) {
        const use = byVersion.get(ref.version);
        if (use) { skipped.push(skipEntry(use.record.name, 'project', REREAD_MISSING_REASON, KEY.rereadMissing)); void deps.kickProjectRead(use.record, true); }
      }
      const grouped = new Map<string, NonNullable<typeof searched>['hits']>();
      for (const hit of searched?.hits ?? []) grouped.set(hit.ref.version, [...(grouped.get(hit.ref.version) ?? []), hit]);
      for (const [version, hits] of grouped) {
        const { record, stale } = byVersion.get(version)!;
        const headsDone = await bounded(() => deps.documents.heads({ version }));
        if (!headsDone) { skipped.push(skipEntry(record.name, 'project', SOURCE_TIMEOUT_REASON, KEY.timeout)); continue; }
        const heads = headsDone.value;
        const first = hits[0];
        const notes = [...(stale ? [line('이전 버전으로 넣었어(다시 읽는 중)', KEY.staleUsed)] : []), ...(record.state === 'partial' ? [partialNote(record.reason, record.reasonI18n)] : []),
          ...keyedLines(record.notes ?? [], record.notesI18n)];
        picked.push({ n: numberFor(`project:${record.projectId}:${record.id}:${version}`), origin: 'project', name: record.name, kind: record.kind,
          status: { pages: undefined, blocks: undefined, lines: undefined, sheets: undefined, locKind: first.loc.kind }, ref: { version },
          sourceVersion: record.sourceVersion!, version, mode: 'search', total: heads.length, heads,
          chunks: hits.map(hit => ({ n: hit.n, loc: hit.loc as DocLocView, chars: hit.chars, text: hit.text })), notes, missing: record.state === 'partial' ? keyedLines(record.missing ?? [], record.missingI18n) : [],
          projectId: record.projectId, sourceId: record.id });
      }
    }

    // Build text and records in chunk number order. If final text including instructions, source lines, missing ranges and notes exceeds budget, remove trailing chunks first and record omitted ranges.
    const ordered = picked.sort((a, b) => a.n - b.n);
    for (const source of ordered) source.chunks.sort((a, b) => a.n - b.n);
    let excerpts = new Map<string, string>();
    let sources: EvidenceSource[] = [];
    let items: EvidenceItem[] = [];
    // Split notes and missing ranges into raw and key arrays only once per source. Reuse them across compose calls.
    const prepared = new Map<Picked, { notes: ReturnType<typeof splitLines>; missing: ReturnType<typeof splitLines> }>();
    for (const source of ordered) prepared.set(source, { notes: splitLines(source.notes), missing: splitLines(source.missing) });
    const compose = (): string => {
      excerpts = new Map(); sources = []; items = [];
      const blocks: string[] = [];
      for (const source of ordered) {
        const includedSet = new Set(source.chunks.map(chunk => chunk.n));
        const fixed = prepared.get(source)!;
        const heads = source.heads.length > includedSet.size ? source.heads.map(head => ({ n: head.n, loc: head.loc as DocLocView })) : undefined;
        const rest = heads ? omittedText(heads, includedSet, language) : undefined;
        const shownRest = heads && textLanguage !== language ? omittedText(heads, includedSet, textLanguage) : rest;
        // Combine missing and excluded ranges in omitted, concatenating keys in the same order. Preserve engine text and store corresponding ranges in text language.
        const omitted = [...fixed.missing.texts, ...(rest?.text ?? [])];
        const shownOmitted = [...fixed.missing.texts, ...(shownRest?.text ?? [])];
        const omittedI18n = fixed.missing.keyed || rest?.i18n.length ? [...fixed.missing.keys, ...(rest?.i18n ?? [])] : undefined;
        sources.push({ n: source.n, name: source.name, kind: source.kind, origin: source.origin, ...(source.attachmentId ? { attachmentId: source.attachmentId } : {}),
          ...(source.projectId ? { projectId: source.projectId, sourceId: source.sourceId } : {}), sourceVersion: source.sourceVersion, version: source.version, mode: source.mode,
          included: source.chunks.length, total: source.total, omitted: shownOmitted, ...(omittedI18n ? { omittedI18n } : {}),
          notes: fixed.notes.texts, ...(fixed.notes.keyed ? { notesI18n: fixed.notes.keys } : {}) } as EvidenceSource);
        const modeText = source.mode === 'full' ? text.mode.full : text.mode.search(source.chunks.length, source.total);
        const head = [text.sourceLine(source.n, source.name, extentText(source.status, language) || '', text.origin[source.origin], modeText),
          ...omitted.map(item => text.omittedLine(item)), ...fixed.notes.texts.map(note => text.noteLine(note))];
        const body = source.chunks.map(chunk => {
          excerpts.set(`${source.n}-${chunk.n}`, chunk.text);
          items.push({ s: source.n, c: chunk.n, loc: chunk.loc, chars: chunk.chars });
          return `[S${source.n}-${chunk.n}] ${locLabel(chunk.loc, language)}\n${chunk.text}`;
        });
        blocks.push([head.join('\n'), ...body].join('\n\n'));
      }
      return [text.intro, ...blocks].join('\n\n');
    };
    let bundleText = compose();
    while (bundleText.length > budget.chars) {
      const last = [...ordered].reverse().find(source => source.chunks.length);
      if (last) { last.chunks.pop(); last.mode = 'search'; }
      else {
        const gone = ordered.pop();
        if (!gone) break;
        skipped.push(skipEntry(gone.name, gone.origin, '글자 예산을 넘어 이번 요청에는 넣지 못했어', KEY.overBudget));
      }
      bundleText = compose();
    }
    const evidence: TurnEvidence = { sources, items, cited: [], unknown: [], ...(skipped.length ? { skipped } : {}),
      budget: { chars: budget.chars, known: budget.known, note: budget.note, noteI18n: budget.noteI18n } };
    const used = ordered.reduce((total, source) => total + source.chunks.length, 0);
    // Show preparation in progress as the title, then summarize included source and chunk counts. Leave no row when nothing was included or skipped.
    const requestCount = requestSources.filter(source => ordered.includes(source)).length;
    const projectCount = ordered.filter(source => source.origin === 'project').length;
    if (!ordered.length && !skipped.length) return { evidence, summary: '', empty: true };
    const headline = used
      ? `자료 넣음${requestCount ? ` · 요청 자료 ${requestCount}개` : ''}${projectCount ? ` · 프로젝트 자료 ${projectCount}개` : ''} · 조각 ${used}개`
      : '자료를 넣지 못함';
    // Add up to the first five source notes (such as using a previous version), one per line with the source name.
    const noteLines = ordered.flatMap(source => source.notes.map(note => ({ name: source.name, note }))).slice(0, 5);
    const summaryLines = [headline, budget.note, ...skipped.map(item => `${item.name}: ${item.reason}`), ...noteLines.map(item => `${item.name}: ${item.note.text}`)];
    // Represent the same lines as raw text and UI key pairs. Joining raw values reproduces detail.
    const headKey = used ? summaryHeadKey(requestCount, projectCount, used) : KEY.notAdded;
    const detailItems: DetailItem[] = [{ raw: headline, text: headKey }, { raw: budget.note, text: budget.noteI18n },
      ...skipped.map((item): DetailItem => ({ raw: `${item.name}: ${item.reason}`, ...(item.reasonI18n ? { text: item.reasonI18n, label: item.name } : {}) })),
      ...noteLines.map((item): DetailItem => ({ raw: `${item.name}: ${item.note.text}`, ...(item.note.i18n ? { text: item.note.i18n, label: item.name } : {}) }))];
    if (!used) {
      if (!budget.chars) detailItems.push({ raw: shownText.notEnoughRoom, text: KEY.notEnoughRoom });
      return { evidence, summary: [...summaryLines, budget.chars ? '' : shownText.notEnoughRoom].filter(Boolean).join('\n'), titleI18n: headKey, detailItems: fitDetailItems(detailItems.filter(item => item.raw)) };
    }
    return { bundle: { text: bundleText, excerpts, refs: ordered.map(source => source.ref) }, evidence, summary: summaryLines.join('\n'), titleI18n: headKey, detailItems: fitDetailItems(detailItems) };
}
