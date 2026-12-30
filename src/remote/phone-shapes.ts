/**
 * Map app data to the independent phone contract.
 * Copy only contract fields and add a one-line Korean summary to each item with a kind or status.
 * As in visibleReply from reply-blocks, strip trailing block separators and hide partial separators during streaming.
 */
import { isAbsolute, relative, sep } from 'node:path';
import type {
  BaseFileView, FileVersionList, FileVersionView, CommonMemory, CommonMemorySource, CommonMemoryResult, Delegation, DelegationApplyPreview, DelegationChangeResult, DocLocView, DocStateView, EngineInfo, EvidenceOpen,
  ProjectSourceList, UpdateStatus,
  DocumentView, ProjectFilesResult,
} from '../shared/contracts';
import type { ScheduleRepeat, ScheduleRun, ScheduleView } from '../shared/schedules';
import type { SCHEDULE_REPEAT_KINDS } from './phone-contract';
import { scheduleFailureUnseen, scheduleRunEvent } from '../logic/schedule-details';
import { isWireText, wire, wireLocal } from '../shared/i18n/wire';

type Json = Record<string, unknown>;

const cut = (text: string, max = 200) => text.length > max ? `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
/** First line without Markdown heading or list markers. */
export function firstLine(text: string | undefined, max = 120): string {
  const line = (text ?? '').split('\n').map(item => item.trim()).find(Boolean) ?? '';
  return cut(line.replace(/^(#{1,6}\s+|[-*>]\s+|\d+\.\s+)/, '').replace(/\*\*/g, '').trim(), max);
}
/** Include optional contract fields only when present. */
function put(target: Json, key: string, value: unknown): void {
  if (value !== undefined && value !== null) target[key] = value;
}

/** Copy valid runtime fooI18n wire keys and arguments alongside foo as outKey + 'I18n'. */
export function putI18n(target: Json, outKey: string, source: unknown, field: string, scrubArgs = false): void {
  const value = (source as Record<string, unknown> | null | undefined)?.[`${field}I18n`];
  if (isWireText(value)) target[`${outKey}I18n`] = { key: value.key, ...(value.args ? { args: scrubArgs ? scrubWireArgs(value.args) : { ...value.args } } : {}) };
}

/** Copy fooI18n only for valid WireTexts matching the source array length, with null for missing keys. Apply scrubArgs when requested. Mismatches fall back to source text. */
export function putI18nList(target: Json, outKey: string, source: unknown, field: string, rawLength: number, scrubArgs = false): void {
  const value = (source as Record<string, unknown> | null | undefined)?.[`${field}I18n`];
  if (!Array.isArray(value) || value.length !== rawLength) return;
  if (!value.every(item => item === null || isWireText(item))) return;
  if (!value.some(item => item !== null)) return;
  target[`${outKey}I18n`] = value.map(item => item === null ? null
    : { key: item.key, ...(item.args ? { args: scrubArgs ? scrubWireArgs(item.args) : { ...item.args } } : {}) });
}

const RUN_STATUS: Record<string, string> = {
  running: '실행 중', completed: '끝남', failed: '실패', interrupted: '중단됨', unknown: '결과 확인 안 됨', timeout: '시간 초과', stopped: '멈춤',
};

/** Copy only present fields, omitting null and missing keys. */
function pickSet(source: object, keys: readonly string[]): Json {
  const out: Json = {};
  for (const key of keys) put(out, key, (source as Json)[key]);
  return out;
}

const TARGET_KEYS = ['engine', 'model', 'effort', 'account'] as const;
type WriteRecord = NonNullable<Delegation['write']>;

/** Include only declared contract fields for a v2 candidate file. */
function writeFileOf(file: NonNullable<WriteRecord['attempts'][number]['files']>[number]): Json {
  const out: Json = { path: file.path, kind: file.kind, ...pickSet(file, ['added', 'removed', 'binary']) };
  putScrubbed(out, 'reason', file.reason);
  putI18n(out, 'reason', file, 'reason', true);
  return out;
}

/** Scrub present OS error fields that may contain absolute paths. */
function putScrubbed(target: Json, key: string, value: unknown): void {
  if (typeof value === 'string') target[key] = scrub(value);
  else put(target, key, value);
}

/** Project v2 apply and undo records to DelegationWriteOp, excluding internal checkpoints. Use the same projection for change result op. */
export function writeOpOf(op: NonNullable<WriteRecord['ops']>[number]): Json {
  const out: Json = { id: op.id, kind: op.kind, attemptId: op.attemptId, stage: op.stage, startedAt: op.startedAt, ...pickSet(op, ['by', 'undoOf', 'completedAt']),
    files: op.files.map(file => { const entry: Json = { path: file.path, action: file.action, result: file.result, ...pickSet(file, ['merged']) }; putScrubbed(entry, 'reason', file.reason); return entry; }) };
  putScrubbed(out, 'error', op.error);
  return out;
}

/** Map present DelegationApplyPreview fields to DelegationApplyPreviewShape. */
export function delegationPreviewOf(preview: DelegationApplyPreview): Json {
  const out: Json = { version: preview.version,
    items: preview.items.map(item => { const entry: Json = { path: item.path, action: item.action, state: item.state }; putScrubbed(entry, 'reason', item.reason); putI18n(entry, 'reason', item, 'reason', true); return entry; }),
    write: preview.write, remove: preview.remove, same: preview.same, conflicts: preview.conflicts };
  putScrubbed(out, 'error', preview.error);
  put(out, 'blocked', preview.blocked);
  putI18n(out, 'blocked', preview, 'blocked');
  return out;
}

/** Map DelegationChangeResult to DelegationChangeShape using writeOpOf for operation records. */
export function delegationChangeOf(result: DelegationChangeResult): Json {
  const out: Json = { outcome: result.outcome };
  putScrubbed(out, 'message', result.message);
  putI18n(out, 'message', result, 'message', true);
  if (result.op) out.op = writeOpOf(result.op);
  return out;
}

/** Exclude copy locations, checkpoints and PIDs from v2 write delegation records. */
function writeOf(write: WriteRecord): Json {
  const out: Json = { attempts: write.attempts.map(attempt => {
    // ignoredNew lists paths only when new files in ignored folders caused a copy to be retained.
    const entry: Json = { id: attempt.id, index: attempt.index, engine: attempt.engine, model: attempt.model, status: attempt.status, startedAt: attempt.startedAt,
      ...pickSet(attempt, ['completedAt', 'resultUnknown', 'reply', 'partialReply', 'error', 'ignoredNew']) };
    // Scrub absolute paths from OS file validation and blocking errors and from localization arguments.
    putScrubbed(entry, 'filesError', attempt.filesError);
    putScrubbed(entry, 'blocked', attempt.blocked);
    // Omit dir. Report only whether the PC record indicates a retained copy, without checking disk.
    putI18n(entry, 'filesError', attempt, 'filesError', true);
    putI18n(entry, 'blocked', attempt, 'blocked', true);
    entry.hasPlace = Boolean(attempt.place);
    if (attempt.files) entry.files = attempt.files.map(writeFileOf);
    return entry;
  }) };
  if (write.ops) out.ops = write.ops.map(writeOpOf);
  const outcome = write.outcome;
  if (outcome) out.outcome = outcome.kind === 'applied' ? { kind: outcome.kind, at: outcome.at, attemptId: outcome.attemptId, opId: outcome.opId, ...pickSet(outcome, ['by']) } : { kind: outcome.kind, at: outcome.at };
  return out;
}

/** Send these optional delegation fields only on v2 connections and only when present. */
function delegationExtrasOf(out: Json, item: Delegation): void {
  out.executor = { kind: item.mode === 'command' ? 'shell' : 'worker' };
  for (const key of ['unknownReleasedAt', 'task', 'command', 'description', 'timeoutMinutes', 'role', 'policySource', 'effort', 'fallback', 'origin', 'retryOf', 'attempt'] as const) put(out, key, item[key]);
  // Preserve null exit codes for signal termination or unknown status.
  if (item.exitCode !== undefined) out.exitCode = item.exitCode;
  if (item.fallback) putI18n(out, 'fallback', item, 'fallback');
  put(out, 'startChoice', item.startChoice);
  if (item.account) out.account = { id: item.account.id, name: item.account.name };
  if (item.requested) {
    const requested = pickSet(item.requested, ['role', 'mode', 'folder', 'timeoutMinutes']);
    if (item.requested.target) requested.target = pickSet(item.requested.target, TARGET_KEYS);
    out.requested = requested;
  }
  if (item.direct) {
    const direct = pickSet(item.direct, ['requestId', 'clientRequestId', 'task', 'at', 'approval', 'role', 'mode', 'folder', 'timeoutMinutes']);
    if (item.direct.target) direct.target = pickSet(item.direct.target, TARGET_KEYS);
    out.direct = direct;
  }
  // Preserve backend by value 'auto' because the enum is open.
  if (item.resolved) out.resolved = item.resolved.filled ? { by: item.resolved.by, filled: [...item.resolved.filled] } : { by: item.resolved.by };
  if (item.pendingApproval) out.pendingApproval = { id: item.pendingApproval.id, command: item.pendingApproval.command, cwd: item.pendingApproval.cwd, reason: item.pendingApproval.reason, at: item.pendingApproval.at };
  if (item.write) out.write = writeOf(item.write);
  // Include delegation state only when present.
  if (item.mainApply) out.mainApply = { attempt: item.mainApply.attempt, at: item.mainApply.at, state: item.mainApply.state,
    ...pickSet(item.mainApply, item.mainApply.state === 'conflict' ? ['by', 'conflicts'] : ['detail', 'by', 'conflicts']) };
  for (const key of ['deadlineAt', 'correctedAt', 'correctionDeliveredTurnId'] as const) put(out, key, item[key]);
  if (item.handoffs?.length) out.handoffs = item.handoffs.map(event => ({ from: event.from, to: event.to, reason: event.reason, ...pickSet(event, ['cause', 'id', 'at']) }));
  if (item.deliveryWait) out.deliveryWait = true;
  if (item.deliveryCanceled) out.deliveryCanceled = true;
  // Include follow-up lineage without followupTarget.
  for (const key of ['followupOf', 'followupCount'] as const) put(out, key, item[key]);
  put(out, 'continueOf', item.direct?.continueOf);
  if (item.followupAllowed) out.followupAllowed = true;
  if (item.activitySummary) out.activitySummary = pickSet(item.activitySummary, ['total', 'read', 'search', 'list', 'command', 'web', 'edit', 'other', 'failed', 'unconfirmed', 'capped']);
}

/** contract defaults to 1. Version 1 maps command, check and write to research and omits optional v2 fields. */
export function delegationOf(item: Delegation, contract = 1): Json {
  // Command mode requires engine and model on the wire. Use the first engine placeholder and describe the command in text. In v2, executor identifies the shell.
  const command = item.mode === 'command';
  const lowered = contract < 2 && (command || item.mode === 'check' || item.mode === 'write');
  const out: Json = { id: item.id, turnId: item.turnId, engine: item.engine ?? 'claude', model: item.model ?? 'shell', mode: lowered ? 'research' : item.mode, directory: item.directory, status: item.status,
    createdAt: item.createdAt, usage: item.usage ?? null,
    summary: cut(`위임(${command ? '명령' : item.mode === 'research' || item.mode === 'check' ? '조사' : '생성'}) · ${RUN_STATUS[item.status] ?? item.status}${item.error ? ` · ${firstLine(item.error, 80)}` : ''}`) };
  for (const key of ['completedAt', 'hasResult', 'resultTruncated', 'error', 'costUsd', 'deliveredTurnId', 'outcome'] as const) put(out, key, item[key]);
  if (item.error) putI18n(out, 'error', item, 'error');
  // Include optional reason, localized message and process check so phones can distinguish running, absent and unverifiable processes for unknown outcomes.
  if (item.unknownReason) {
    put(out, 'unknownReason', item.unknownReason);
    putI18n(out, 'unknownReason', item, 'unknownReason');
  }
  if (item.unknownProcess === 'alive' || item.unknownProcess === 'gone' || item.unknownProcess === 'unchecked') out.unknownProcess = item.unknownProcess;
  if (contract >= 2) delegationExtrasOf(out, item);
  return out;
}

/** Copy only declared phone fields from FileVersionList, preserving names. */
export function fileVersionListOf(list: FileVersionList): Json {
  const untitledOf = (value: { delegations: number; children: number; attachments: number }): Json => ({ delegations: value.delegations, children: value.children, attachments: value.attachments });
  const versions = list.versions.map(line => {
    const out: Json = { id: line.id, kind: line.kind, at: line.at, state: line.state, flags: [...line.flags] };
    for (const key of ['fileKind', 'size', 'sha256', 'sessionId', 'turnId', 'title', 'engine', 'model', 'deleted', 'added', 'removed'] as const) put(out, key, line[key]);
    if (line.untitled) out.untitled = untitledOf(line.untitled);
    if (line.sources) {
      out.sources = line.sources.map(source => {
        const entry: Json = { id: source.id, at: source.at };
        for (const key of ['sessionId', 'turnId', 'title', 'deleted'] as const) put(entry, key, source[key]);
        if (source.untitled) entry.untitled = untitledOf(source.untitled);
        return entry;
      });
    }
    return out;
  });
  const now: Json = { state: list.now.state, unrecorded: list.now.unrecorded, app: list.now.app };
  put(now, 'size', list.now.size);
  put(now, 'sha256', list.now.sha256);
  const out: Json = { name: list.name, versions, now };
  put(out, 'more', list.more);
  return out;
}

/** File version contents. Image versions have only an image marker because image reads are unsupported. */
export function fileVersionViewOf(view: FileVersionView): Json {
  const out: Json = { id: view.id, baseId: view.baseId, state: view.state, baseState: view.baseState, viewable: view.viewable };
  put(out, 'reason', view.reason);
  putI18n(out, 'reason', view, 'reason');
  put(out, 'text', view.text);
  put(out, 'baseText', view.baseText);
  put(out, 'image', view.image);
  return out;
}

/** Flatten the PC's { baseFile } wrapper for before and after views of delegation candidates. */
export function delegationFileOf(file: BaseFileView): Json {
  const out: Json = { path: file.path, kind: file.kind, before: file.before, after: file.after, viewable: file.viewable };
  put(out, 'reason', file.reason);
  return out;
}

// ---------------------------------------------------------------------------
// Document evidence, project sources, web evidence and shared memory
// Exclude absolute and file paths, inserted items, character budget and web excerpt text.
// ---------------------------------------------------------------------------

/**
 * Truncate free-form errors and reasons at the first path or URL before sending them to phones.
 * Keeping only the basename may expose parts of paths with spaces, UNC paths and URLs.
 * Slashes within words such as read/write follow a letter and do not match.
 */
const PATH_START = /(?<=^|[\s"'(:=[,])(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|[A-Za-z]:[\\/]|\\\\|~\/|\/(?=\S))/;
/** Apply the same scrub to string arguments for localized messages, preserving numbers. */
export function scrubWireArgs(args: Record<string, string | number>): Record<string, string | number> {
  return Object.fromEntries(Object.entries(args).map(([name, value]) => [name, typeof value === 'string' ? scrub(value) : value]));
}

export function scrub(text: string): string {
  let out = text;
  for (let guard = 0; guard < 20; guard++) {
    const found = PATH_START.exec(out);
    if (!found) return out;
    // For quoted or parenthesized paths, redact only the enclosed text to preserve surrounding reasons and next steps.
    const before = out[found.index - 1];
    const close = before === '(' ? ')' : before === '"' || before === "'" ? before : '';
    let end = -1;
    if (close === ')') {
      // Match the closing parenthesis even when the path contains nested parentheses.
      let depth = 0;
      for (let i = found.index; i < out.length; i++) {
        if (out[i] === '(') depth++;
        else if (out[i] === ')') { if (depth === 0) { end = i; break; } depth--; }
      }
    } else if (close) end = out.indexOf(close, found.index);
    if (end >= 0) { out = `${out.slice(0, found.index)}경로는 그 컴퓨터에서 확인${out.slice(end)}`; continue; }
    const head = out.slice(0, found.index).replace(/[\s"'(:=[,]+$/, '');
    return `${head}${head ? ' ' : ''}(경로·주소는 그 컴퓨터에서 확인해 주세요)`;
  }
  return out;
}

function docLocOf(loc: DocLocView): Json {
  const source = loc as unknown as Json;
  const out: Json = { kind: loc.kind };
  for (const key of ['page', 'from', 'to', 'sheet', 'range', 'row1', 'row2', 'col1', 'col2']) put(out, key, source[key]);
  return out;
}

function sourceReadOf(read: DocStateView): Json {
  const out: Json = { state: read.state, kind: read.kind, missing: read.missing.map(scrub), notes: read.notes.map(scrub) };
  putI18nList(out, 'missing', read, 'missing', read.missing.length, true);
  putI18nList(out, 'notes', read, 'notes', read.notes.length, true);
  if (read.progress) {
    const progress: Json = { done: read.progress.done, total: read.progress.total, unit: read.progress.unit };
    putI18n(progress, 'unit', read.progress, 'unit', true);
    out.progress = progress;
  }
  if (read.reason) { out.reason = scrub(read.reason); putI18n(out, 'reason', read, 'reason', true); }
  for (const key of ['chunkCount', 'charCount', 'pages', 'lines', 'blocks', 'finishedAt'] as const) put(out, key, read[key]);
  if (read.sheets) out.sheets = read.sheets.map(item => ({ name: item.name, rows: item.rows, cols: item.cols }));
  if (read.ocr) out.ocr = { units: read.ocr.units, confidence: read.ocr.confidence, blurry: read.ocr.blurry };
  return out;
}

/** Return a slash-separated project-relative path, or undefined for copies and external files so only the name appears. */
function projectRelative(projectPath: string | undefined, path: string, mode: string): string | undefined {
  if (mode !== 'reference' || !projectPath || !path) return undefined;
  const rel = relative(projectPath, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

/** Share the projection for sources.list, add, reread and remove. Include only project-relative paths. */
export function sourceListOf(list: ProjectSourceList, projectPath: string | undefined): Json {
  return { projectId: list.projectId, limit: list.limit,
    items: list.items.map(item => {
      const entry: Json = { id: item.id, name: item.name, kind: item.kind, mode: item.mode, addedAt: item.addedAt, health: item.health };
      put(entry, 'path', projectRelative(projectPath, item.path, item.mode));
      put(entry, 'size', item.size);
      put(entry, 'readAt', item.readAt);
      if (item.read) entry.read = sourceReadOf(item.read);
      return entry;
    }) };
}

/** sources.evidence returns saved excerpt, location text and match status. Omit target, current and source version. */
export function evidenceOpenOf(open: EvidenceOpen): Json {
  const out: Json = { s: open.s, c: open.c, name: open.name, kind: open.kind, origin: open.origin, loc: docLocOf(open.loc), definedIn: open.definedIn, match: open.match };
  put(out, 'reason', open.reason);
  if (open.reasonText) out.reasonText = scrub(open.reasonText);
  put(out, 'excerpt', open.excerpt);
  if (open.excerptAt) { const at: Json = { offset: open.excerptAt.offset }; put(at, 'line', open.excerptAt.line); out.excerptAt = at; }
  return out;
}

/**
 * Preserve PC field names for project.replacePreview. Scrub paths in skip and truncation reasons.
 * Keep folder-relative file paths unchanged. The PC handles parsing and limits.
 */
export function replacePreviewOf(preview: NonNullable<ProjectFilesResult['replacePreview']>): Json {
  const out: Json = {
    files: preview.files.map(file => ({ path: file.path, version: file.version,
      matches: file.matches.map(match => { const entry: Json = { line: match.line, start: match.start, end: match.end, text: match.text, after: match.after, lineText: match.lineText }; put(entry, 'lineOffset', match.lineOffset); return entry; }) })),
    skipped: preview.skipped.map(item => { const entry: Json = { path: item.path, reason: scrub(item.reason) }; putI18n(entry, 'reason', item, 'reason', true); return entry; }),
    truncated: preview.truncated,
  };
  if (preview.truncatedReason) { out.truncatedReason = scrub(preview.truncatedReason); putI18n(out, 'truncatedReason', preview, 'truncatedReason', true); }
  return out;
}

/** project.replaceApply reports per-file replacement counts and skips with line numbers when available. */
export function replacedOf(replaced: NonNullable<ProjectFilesResult['replaced']>): Json {
  return {
    files: replaced.files.map(file => ({ path: file.path, count: file.count })),
    skipped: replaced.skipped.map(item => { const entry: Json = { path: item.path }; put(entry, 'line', item.line); entry.reason = scrub(item.reason); putI18n(entry, 'reason', item, 'reason', true); return entry; }),
  };
}

/** Preserve DocumentView field names for file.document. Scrub paths only in failure reasons. */
export function documentViewOf(view: DocumentView): Json {
  const out: Json = { kind: view.kind, ok: view.ok, name: view.name };
  if (view.reason) { out.reason = scrub(view.reason); putI18n(out, 'reason', view, 'reason', true); }
  if (view.kind === 'docx') { out.html = view.html; out.blocks = view.blocks; return out; }
  put(out, 'sourceVersion', view.sourceVersion);
  if (view.kind === 'sheet') {
    Object.assign(out, { sheets: view.sheets.map(item => ({ name: item.name, rows: item.rows, cols: item.cols })), sheet: view.sheet, row: view.row, col: view.col, rowCount: view.rowCount, colCount: view.colCount,
      totalRows: view.totalRows, totalCols: view.totalCols, cells: view.cells, cut: view.cut });
    return out;
  }
  Object.assign(out, { totalLines: view.totalLines, from: view.from, to: view.to, target: view.target, text: view.text, truncated: view.truncated });
  if (view.targetTruncated) out.targetTruncated = true;
  return out;
}

/** Omit session and turn IDs for temporary or deleted memory sources hidden from PC remote-rows. */
function memorySourceOf(source: CommonMemorySource | undefined, hidden: ReadonlySet<string>): Json | undefined {
  if (!source) return undefined;
  if (hidden.has(source.sessionId)) return {};
  const out: Json = { sessionId: source.sessionId };
  put(out, 'turnId', source.turnId);
  return out;
}

function memoryItemOf(item: CommonMemory, hidden: ReadonlySet<string>): Json {
  // text is required. Send an empty string for session memory owned by a hidden session.
  // Mark redacted items hidden in v2. Omit the flag for global or project memories with only their source hidden.
  const owned = ownedByHidden(item.scope, item.sessionId, hidden);
  const out: Json = { id: item.id, scope: item.scope, text: owned ? '' : item.text, rev: item.rev, createdAt: item.createdAt, updatedAt: item.updatedAt, how: item.how };
  if (owned) out.hidden = true;
  put(out, 'projectId', item.projectId);
  put(out, 'sessionId', memoryOwnerOf(item.sessionId, hidden));
  put(out, 'source', memorySourceOf(item.source, hidden));
  put(out, 'expiresAt', item.expiresAt);
  put(out, 'expired', item.expired);
  return out;
}

/** Suppress session memory text when the owning session is hidden from phones. */
function ownedByHidden(scope: string | undefined, sessionId: string | undefined, hidden: ReadonlySet<string>): boolean {
  return scope === 'session' && sessionId !== undefined && hidden.has(sessionId);
}

/** The owning session may differ from the source. Omit deleted and temporary session IDs. */
function memoryOwnerOf(sessionId: string | undefined, hidden: ReadonlySet<string>): string | undefined {
  return sessionId !== undefined && !hidden.has(sessionId) ? sessionId : undefined;
}

/** Source and owner session IDs referenced by one memory. */
function memorySessionIdsOf(item: { sessionId?: string; source?: CommonMemorySource }): string[] {
  return [...(item.source ? [item.source.sessionId] : []), ...(item.sessionId !== undefined ? [item.sessionId] : [])];
}

/** Collect session IDs from shared memory lists, history, successful memory and conflicting current values to check for temporary sessions. */
export function memorySessionIds(result: CommonMemoryResult): string[] {
  if (!result.ok) return result.current ? memorySessionIdsOf(result.current) : [];
  if (result.kind === 'list') return result.memories.flatMap(memorySessionIdsOf);
  if (result.kind === 'list-log') return result.entries.flatMap(memorySessionIdsOf);
  if (result.kind === 'changed') return result.memory ? memorySessionIdsOf(result.memory) : [];
  if (result.kind === 'read-revisions') return result.items.flatMap(item => item.sessionId !== undefined ? [item.sessionId] : []);
  return [];
}

/** Use one shared memory projection for items, history, successful memory values and conflict responses' current values. */
export function memoryResultOf(result: CommonMemoryResult, hidden: ReadonlySet<string>): Json {
  if (!result.ok) {
    const out: Json = { ok: false, code: result.code, error: result.error };
    putI18n(out, 'error', result, 'error');
    if (result.current) out.current = memoryItemOf(result.current, hidden);
    put(out, 'usage', result.usage);
    put(out, 'sensitive', result.sensitive);
    return out;
  }
  if (result.kind === 'list') {
    const out: Json = { ok: true, kind: 'list', memories: result.memories.map(item => memoryItemOf(item, hidden)),
      projects: result.projects.map(item => ({ id: item.id, name: item.name, registered: item.registered })),
      usage: { global: result.usage.global, projects: { ...result.usage.projects } }, limits: { item: result.limits.item, scope: result.limits.scope },
      // Older phones require this field.
      autoSave: false };
    put(out, 'currentProjectId', result.currentProjectId);
    if (result.session) out.session = { id: result.session.id, usage: result.session.usage };
    return out;
  }
  if (result.kind === 'list-log') {
    return { ok: true, kind: 'list-log', entries: result.entries.filter(item => !ownedByHidden(item.scope, item.sessionId, hidden)).map(item => {
      const entry: Json = { seq: item.seq, memoryId: item.memoryId, rev: item.rev, action: item.action, how: item.how, scope: item.scope, at: item.at };
      put(entry, 'projectId', item.projectId);
      put(entry, 'sessionId', memoryOwnerOf(item.sessionId, hidden));
      put(entry, 'text', item.text);
      put(entry, 'expiresAt', item.expiresAt);
      put(entry, 'source', memorySourceOf(item.source, hidden));
      return entry;
    }) };
  }
  if (result.kind === 'read-revisions') {
    return { ok: true, kind: 'read-revisions', items: result.items.map(item => {
      const entry: Json = { id: item.id, rev: item.rev };
      put(entry, 'scope', item.scope);
      if (!ownedByHidden(item.scope, item.sessionId, hidden)) { put(entry, 'text', item.text); put(entry, 'expiresAt', item.expiresAt); }
      if (item.deleted) entry.deleted = true;
      return entry;
    }) };
  }
  const out: Json = { ok: true, kind: 'changed' };
  if (result.memory) out.memory = memoryItemOf(result.memory, hidden);
  put(out, 'removedId', result.removedId);
  return out;
}
// Event, end reason, phase and skip reason types derive directly from src/shared/schedule-lists.ts and need no comparison.
// Recurrence uses a handwritten discriminated union. Fail compilation if its kinds diverge from the phone contract.
type Covers<Listed extends string, Actual extends string> = [Exclude<Actual, Listed>] extends [never] ? [Exclude<Listed, Actual>] extends [never] ? true : never : never;
const SCHEDULE_LISTS_MATCH: [
  Covers<(typeof SCHEDULE_REPEAT_KINDS)[number], ScheduleRepeat['kind']>,
] = [true];
void SCHEDULE_LISTS_MATCH;

/**
 * Include only ScheduleRunLine fields shown by runLine in renderer/schedule-list.ts.
 * Include failure text and precheck kind only for failed runs and labels only for issue-labeled events. Merge errorTail into the failure text as on PC.
 * Include turnId only for started runs with sessionId. Preserve the existing sessionId condition.
 */
function scheduleRunOf(run: ScheduleRun): Json {
  const line: Json = { phase: run.phase, at: run.at };
  put(line, 'start', run.start);
  put(line, 'trigger', run.trigger);
  put(line, 'skip', run.skip);
  put(line, 'sessionId', run.sessionId);
  if (run.sessionId && run.phase === 'started') put(line, 'turnId', run.turnId);
  put(line, 'count', run.count);
  if (run.event) {
    const event: Json = { kind: run.event.kind, number: run.event.number, title: cut(run.event.title) };
    if (run.event.ready) event.ready = true;
    if (run.event.kind === 'issue-labeled') put(event, 'label', run.event.label);
    line.event = event;
  }
  put(line, 'errorCode', run.errorCode);
  if (run.phase !== 'failed') return line;
  put(line, 'precheckFail', run.precheckFail);
  if (run.error) line.error = cut(run.error);
  // Append the stderr tail to localized precheck failure reasons in both languages using the PC attention failureDetail key.
  if (run.precheckFail && run.errorTail && isWireText(run.errorI18n)) {
    const tail = wire('wireWork.schedule.precheckTail', { tail: run.errorTail });
    const reasons = { reason: cut(`${wireLocal(run.errorI18n, run.error ?? '', 'ko')} ${wireLocal(tail, '', 'ko')}`), reasonEn: cut(`${wireLocal(run.errorI18n, run.error ?? '', 'en')} ${wireLocal(tail, '', 'en')}`) };
    putI18n(line, 'error', { errorI18n: wire('wireWork.schedule.failureDetail', reasons) }, 'error');
  } else putI18n(line, 'error', run, 'error');
  return line;
}

/** Omit precheck presence and contents and GitHub watch status. Reuse PC UI checks for the current run target and failure filtering. */
export function scheduleOf(view: ScheduleView): Json {
  const repeat: Json = { kind: view.repeat.kind };
  switch (view.repeat.kind) {
    case 'once': repeat.at = view.repeat.at; break;
    case 'hourly': repeat.minute = view.repeat.minute; break;
    case 'daily': case 'weekdays': repeat.time = view.repeat.time; break;
    case 'weekly': repeat.day = view.repeat.day; repeat.time = view.repeat.time; break;
    case 'github':
      repeat.event = view.repeat.event;
      put(repeat, 'branch', view.repeat.branch);
      put(repeat, 'labels', view.repeat.labels ? [...view.repeat.labels] : undefined);
      break;
    case 'every': repeat.seconds = view.repeat.seconds; break;
  }
  const out: Json = { id: view.id, name: view.name, prompt: cut(view.prompt), repeat, engine: view.engine, model: view.model, projectPath: view.projectPath,
    paused: view.paused === true, done: view.done === true, startedRuns: view.startedRuns ?? 0, running: view.running === true,
    runs: view.runs.map(scheduleRunOf),
    // Summarize by name only. The phone localizes status using paused, done and running.
    summary: cut(view.name),
    // Use localState already in the list for local jobs to avoid rereading the runner.
    matchesFailureFilter: scheduleFailureUnseen(view) };
  const picked = scheduleRunEvent(view);
  if (picked) out.runEvent = { key: picked.event.key, number: picked.event.number, title: cut(picked.event.title), at: picked.event.at, pending: picked.pending };
  put(out, 'engineAny', view.engineAny);
  put(out, 'account', view.account);
  put(out, 'startFallback', view.startFallback);
  put(out, 'doneReason', view.doneReason);
  put(out, 'doneAt', view.doneAt);
  put(out, 'doneNote', view.doneNote);
  put(out, 'nextAt', view.nextAt);
  // Include only display fields for local and script jobs. Omit raw commands.
  if (view.local) out.local = { timeoutSeconds: view.local.timeoutSeconds };
  if (view.script) out.script = view.script.waiting ? { waiting: true } : {};
  if (view.localState) {
    const { running, lastAt, lastResult, gapCount, lastGap } = view.localState;
    out.localState = {
      running, gapCount, ...(lastAt ? { lastAt } : {}), ...(lastResult ? { lastResult } : {}),
      ...(lastGap ? { lastGap: { from: lastGap.from, to: lastGap.to, cause: lastGap.cause } } : {}),
    };
  }
  if (view.stop) {
    const stop: Json = {};
    put(stop, 'maxRuns', view.stop.maxRuns);
    put(stop, 'until', view.stop.until);
    put(stop, 'when', view.stop.when);
    out.stop = stop;
  }
  return out;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// Copy limits verbatim. Missing credits or resetCredits indicate unknown values on the PC, distinct from zero.

/** Scrub engine and account sign-out text and include its wire message only when text is present. */
function putLogoutNote(target: Json, source: { logoutNote?: unknown }): void {
  if (typeof source.logoutNote !== 'string') return;
  target.logoutNote = scrub(source.logoutNote);
  putI18n(target, 'logoutNote', source, 'logoutNote', true);
}

/**
 * Copy existing EngineInfo fields unchanged and project optional engine version fields.
 * Exclude command strings, installer output and locate diagnostics. The contract includes binaryPath.
 */
function engineOf(info: EngineInfo): Json {
  // Version check failures may append the executable path to detail.
  const out: Json = { available: info.available, state: info.state, detail: typeof info.detail === 'string' ? scrub(info.detail) : info.detail, minimumVersion: info.minimumVersion };
  if (typeof info.detail === 'string') putI18n(out, 'detail', info, 'detail', true);
  putLogoutNote(out, info);
  for (const key of ['version', 'account', 'models', 'defaultModel', 'capabilities', 'limitResetsAt', 'checkedAt', 'limits', 'appLogin', 'login'] as const) {
    if (info[key] !== undefined && info[key] !== null) out[key] = clone(info[key]);
  }
  // Include only contract fields for extra accounts, including linked provider address, model, key requirement and hasKey. PC data contains no key values.
  if (info.accounts) {
    out.accounts = info.accounts.map(account => {
      const picked: Json = { id: account.id, engine: account.engine, name: account.name, createdAt: account.createdAt, available: account.available,
        state: account.state, detail: account.detail, usedBy: account.usedBy };
      if (typeof account.detail === 'string') putI18n(picked, 'detail', account, 'detail');
      putLogoutNote(picked, account);
      for (const key of ['email', 'plan', 'models', 'limits', 'limitResetsAt', 'checkedAt', 'login'] as const) {
        if (account[key] !== undefined && account[key] !== null) picked[key] = clone(account[key]);
      }
      if (account.provider) {
        const config = account.provider;
        picked.provider = { kind: config.kind, ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}), ...(config.auth !== undefined ? { auth: config.auth } : {}),
          ...(config.api !== undefined ? { api: config.api } : {}), models: [...config.models], needsKey: config.needsKey };
      }
      if (account.hasKey !== undefined) picked.hasKey = account.hasKey;
      if (account.creditUse === true) picked.creditUse = true;
      return picked;
    });
  }
  put(out, 'versionFull', info.versionFull);
  put(out, 'channel', info.channel);
  if (info.latest) {
    const latest: Json = {};
    put(latest, 'version', info.latest.version);
    put(latest, 'newer', info.latest.newer);
    put(latest, 'checkedAt', info.latest.checkedAt);
    put(latest, 'problem', info.latest.problem === undefined ? undefined : scrub(info.latest.problem));
    if (info.latest.problem !== undefined) putI18n(latest, 'problem', info.latest, 'problem', true);
    out.latest = latest;
  }
  if (info.update) {
    const update: Json = { ok: info.update.ok, text: scrub(info.update.text) };
    putI18n(update, 'text', info.update, 'text', true);
    put(update, 'from', info.update.from);
    put(update, 'to', info.update.to);
    out.update = update;
  }
  // Include only Linux Codex sandbox status, cause and scrubbed text. Arguments may contain paths and commands. Omit recovery commands.
  if (info.sandbox) {
    const sandbox: Json = { state: info.sandbox.state, cause: info.sandbox.cause, text: scrub(info.sandbox.text) };
    putI18n(sandbox, 'text', info.sandbox, 'text', true);
    out.sandbox = sandbox;
  }
  if (info.source) {
    const source: Json = { kind: info.source.kind, label: info.source.label };
    putI18n(source, 'label', info.source, 'label');
    put(source, 'by', info.source.update?.by);
    out.source = source;
  }
  // Include executable path and origin only when present.
  if (info.binaryPath) out.binaryPath = { path: info.binaryPath.path, from: info.binaryPath.from };
  if (info.install) {
    const install: Json = { phase: info.install.phase, jobId: info.install.jobId };
    put(install, 'action', info.install.action);
    out.install = install;
  }
  return out;
}

/** Share the engine projection for engines.status reads and engines.changed events. */
export function enginesOf(engines: Record<string, EngineInfo>): Json {
  return Object.fromEntries(Object.entries(engines).map(([id, info]) => [id, engineOf(info)]));
}

/**
 * Only app-update-control peers use canApply, failed, waiting, startupUpdate, available.changes and linkReason. Older phones ignore these optional fields.
 * Share the projection between about.update and update.* results. Omit logPath, previousPath, savedPath, downloadUrl and signatures.
 */
export function updateViewOf(update: UpdateStatus): Json {
  const view: Json = { phase: update.phase, autoCheck: update.autoCheck, canApply: update.canApply, current: { build: update.current.build, release: update.current.release } };
  put(view, 'disabledReason', update.disabledReason === undefined ? undefined : scrub(update.disabledReason));
  if (update.disabledReason !== undefined) putI18n(view, 'disabledReason', update, 'disabledReason', true);
  put(view, 'lastCheckedAt', update.lastCheckedAt);
  put(view, 'lastError', update.lastError === undefined ? undefined : scrub(update.lastError));
  put(view, 'failed', update.failed);
  put(view, 'startupUpdate', update.startupUpdate);
  put(view, 'waiting', update.waiting);
  if (update.available) {
    const item = update.available;
    const available: Json = { release: item.release, build: item.build, version: item.version, publishedAt: item.publishedAt, notes: item.notes, size: item.size, storeChanges: item.storeChanges };
    if (item.changes) available.changes = { version: item.changes.version, items: item.changes.items.map(note => ({ kind: note.kind, ko: note.ko, en: note.en })) };
    put(available, 'linkReason', item.linkReason);
    view.available = available;
  }
  if (update.progress) view.progress = { received: update.progress.received, total: update.progress.total };
  if (update.lastResult) {
    const result = update.lastResult;
    const last: Json = { jobId: result.jobId, outcome: result.outcome, fromBuild: result.fromBuild, toBuild: result.toBuild, at: result.at };
    put(last, 'reason', result.reason === undefined ? undefined : scrub(result.reason));
    view.lastResult = last;
  }
  return view;
}
