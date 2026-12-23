/**
 * Map app data to the independent phone contract.
 * Copy only contract fields and add a one-line Korean summary to each item with a kind or status.
 * As in visibleReply from reply-blocks, strip trailing block separators and hide partial separators during streaming.
 */
import { isAbsolute, relative, sep } from 'node:path';
import type {
  Activity, Approval, Attachment, AttentionItem, BaseFileView, FileVersionList, FileVersionView, Compaction, CommonMemory, CommonMemorySource, CommonMemoryResult, Delegation, DelegationApplyPreview, DelegationChangeResult, DocLocView, DocStateView, Draft, EngineInfo, EvidenceOpen, FolderStatus,
  ProjectSourceList, QueuedRequest, Relocation, RestoreMark, Session, SessionState, SettingsProposal, SettingsProposalItem, Steer, Turn, TurnEvidence, UpdateStatus, WebEvidence,
  DocumentView, ProjectFilesResult,
} from '../shared/contracts';
import { SETTINGS, isSettingId } from '../shared/settings-catalog';
import { settingsTopicsView } from '../logic/settings-topics';
import type { BrowserWait } from '../shared/browser-wait';
import { BROWSER_ORIGIN_SCOPES } from '../shared/schedule-lists';
import { raiseToFullAllowed } from '../logic/approval-raise-offer';
import { sendCancelTarget } from '../logic/send-cancel';
import { autoApprovalOf, budgetViewOf, chatRefsOf, lastCanceledOf, nativeAgentsOf } from './phone-chat-more';
import type { AppActionRecord } from '../shared/app-action-wire';
import type { RequestBudget, WorkCard } from '../shared/request-budget';
import type { ScheduleRepeat, ScheduleRun, ScheduleView } from '../shared/schedules';
import type { SCHEDULE_REPEAT_KINDS } from './phone-contract';
import { scheduleFailureUnseen, scheduleRunEvent } from '../logic/schedule-details';
import { displayText, turnDisplay } from '../logic/narration';
import { asyncReplyDisplay } from '../shared/async-reply';
import type { RemoteMeta, RemoteOpen, RemoteRow, RemoteRows } from './shared';
import { isWireText, wire, wireLocal } from '../shared/i18n/wire';
import { t as browserText } from '../shared/i18n/browser';
import { answeredSource } from '../logic/answered-source';
import { unlistedAutoApprovals } from '../logic/approval-rows';

export interface Rev { epoch: string; n: number }
/** Host lookup from registered project ID to name. Undefined until the list arrives. */
export type ProjectNames = ReadonlyMap<string, string>;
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

const ROW_STATUS: Record<string, string> = {
  idle: '쉬는 중', running: '답하는 중', 'waiting-approval': '승인 기다리는 중', stopping: '멈추는 중', completed: '끝남', failed: '실패',
  interrupted: '중단됨', unknown: '결과 불명',
};
const APPROVAL_STATUS: Record<string, string> = { pending: '기다리는 중', accepted: '허용함', declined: '거절함', expired: '만료됨' };
/** Match app approval wording to the session instruction language. The backend already localizes titles, step names and targets. */
export type PhoneLanguage = 'ko' | 'en';
const tx = (language: PhoneLanguage, ko: string, en: string): string => language === 'ko' ? ko : en;
const APPROVAL_STATUS_EN: Record<string, string> = { pending: 'waiting', accepted: 'allowed', declined: 'declined', expired: 'expired' };
/** Korean and English plan and step status labels. */
const PLAN_STATE: Record<string, [string, string]> = { waiting: ['허용 기다리는 중', 'Waiting for approval'], running: ['실행 중', 'Running'],
  finished: ['끝남', 'Finished'], stopped: ['멈춤', 'Stopped'], rejected: ['거절·취소됨', 'Declined or cancelled'] };
const PLAN_STEP_STATUS: Record<string, [string, string]> = { pending: ['대기', 'waiting'], running: ['실행 중', 'running'], done: ['완료', 'done'],
  failed: ['실패', 'failed'], skipped: ['건너뜀', 'skipped'], 'not-run': ['실행 안 함', 'not run'] };
const PLAN_STEPS_MAX = 30;
const PLAN_STEP_LINE_MAX = 300;

type PlanCardStep = NonNullable<NonNullable<Approval['appAction']>['plan']>['steps'][number];

/** Format step number, name, target, status, irreversible and problem flags, then result. Truncate at 300 characters, cutting the result first. */
function planStepLine(step: PlanCardStep, number: number, language: PhoneLanguage): string {
  const parts = [`${number}. ${step.title}`];
  if (step.target) parts.push(step.target);
  parts.push(PLAN_STEP_STATUS[step.status]?.[language === 'ko' ? 0 : 1] ?? step.status);
  if (step.irreversible) parts.push(tx(language, '되돌릴 수 없음', 'cannot be undone'));
  if (step.problem) parts.push(`${tx(language, '문제', 'problem')}: ${firstLine(wireLocal(step.problemI18n, step.problem, language), 160)}`);
  if (step.result) parts.push(firstLine(wireLocal(step.resultI18n, step.result, language), 160));
  return cut(parts.join(' · '), PLAN_STEP_LINE_MAX);
}

const PLAN_PREVIEW_STEP_MAX = 600;
/** Cap plan details at 30 steps of 300 characters plus 300 extra characters. */
const PLAN_DETAILS_MAX = PLAN_STEPS_MAX * PLAN_STEP_LINE_MAX + 300;
/**
 * Essential worktree preview lines from app-actions.ts cover automatic commits, method, commit message, base branch, actual path,
 * discarded changes and branch deletion during cleanup. Reserve these across steps first (120 characters per line), then fill remaining space.
 */
const PLAN_PREVIEW_KEEP = /커밋|commit|방식|method|message|기준|base|원본|source|경로|path|→|버립니다|지웁니다|discard|delete/i;
const previewLine = (raw: string, keep: boolean): string => `   ${firstLine(raw, keep ? 120 : 200)}`;
/**
 * Identify essential lines only in app-generated worktree merge and project registration previews. Other previews summarize AI arguments,
 * where arbitrary keyword matches could crowd out essential lines.
 */
const PLAN_KEEP_STEP = /^request\.(worktree-merge|add-project)$/;
const keepsLine = (step: PlanCardStep, raw: string): boolean => PLAN_KEEP_STEP.test(step.action) && PLAN_PREVIEW_KEEP.test(raw);

/** Count essential characters per step to reserve space up front. */
function planPreviewKeepSize(step: PlanCardStep): number {
  return (step.preview ?? []).reduce((sum, raw) => keepsLine(step, raw) ? sum + previewLine(raw, true).length + 1 : sum, 0);
}

/**
 * The phone renders only command for command approvals, omitting reason and details.
 * Include decision information in a multiline command for app approvals too. Cap its length because the phone expands it fully.
 * On overflow, end with the remaining line count and a prompt to check the PC. Keep reason and details in the payload.
 */
const PHONE_COMMAND_MAX = 1500;
function phoneCommandText(lines: string[], language: PhoneLanguage): string {
  const out: string[] = [];
  let size = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    // Reserve 80 characters for the closing line.
    if (size + line.length + 1 > PHONE_COMMAND_MAX - 80) {
      const rest = lines.length - index;
      out.push(tx(language, `… ${rest}줄 더 있습니다. PC 의 Lair 앱에서 확인하세요.`, `… ${rest} more ${rest === 1 ? 'line' : 'lines'}. Check them in the Lair app on the PC.`));
      break;
    }
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n');
}

/**
 * Indent preview lines and always include essential ones. Take other lines in order within 600 characters per step and the remaining budget.
 * Mark truncation on overflow. used counts only nonessential characters.
 */
function planPreviewLines(step: PlanCardStep, budget: number, language: PhoneLanguage): { lines: string[]; used: number } {
  const preview = step.preview;
  if (!preview?.length) return { lines: [], used: 0 };
  const room = Math.min(PLAN_PREVIEW_STEP_MAX, Math.max(0, budget));
  const lines: string[] = [];
  let used = 0;
  let trimmed = false;
  for (const raw of preview) {
    const keep = keepsLine(step, raw);
    const line = previewLine(raw, keep);
    if (keep) lines.push(line);
    else if (used + line.length + 1 <= room) { lines.push(line); used += line.length + 1; }
    else trimmed = true;
  }
  if (trimmed) lines.push(tx(language, '   … (미리보기 줄임)', '   … (preview shortened)'));
  return { lines, used };
}

const RUN_STATUS: Record<string, string> = {
  running: '도는 중', completed: '끝남', failed: '실패', interrupted: '중단됨', unknown: '결과 불명', timeout: '시간 초과', stopped: '멈춤',
};
const ACTIVITY_KIND: Record<string, string> = {
  note: '설명', reasoning: '추론', plan: '계획', command: '명령', 'file-change': '파일 변경', tool: '도구', 'web-search': '웹 검색', image: '이미지',
  agent: '보조 에이전트', notice: '알림',
};
const ATTENTION_KIND: Record<string, string> = {
  approval: '승인', question: '질문', failed: '실패', unknown: '결과 불명', held: '멈춘 대기', result: '새 결과', delegation: '위임 승인',
  checks: '검사 결과',
  budget: /* i18n-keep: Fixed legacy phone summary label like adjacent entries. */ '예산 한도',
};

// ---------------------------------------------------------------------------
// List rows and session headers
// ---------------------------------------------------------------------------

function statusText(status: string, asking?: boolean): string {
  if (status === 'waiting-approval' && asking) return '질문 기다리는 중';
  return ROW_STATUS[status] ?? status;
}

/**
 * Always include counts and booleans in list rows to clear stale values when merging patches.
 */
export function rowOf(row: RemoteRow, rev: Rev, names?: ProjectNames, cleared = false): Json {
  const out: Json = {
    id: row.id, title: row.title, pinned: row.pinned === true, projectPath: row.projectPath, model: row.model, updatedAt: row.updatedAt, status: row.status,
    unread: row.unread === true, queued: row.queued ?? 0, held: row.held ?? 0, compacting: row.compacting === true, summarizing: row.summarizing === true,
    asking: row.asking === true, delegating: row.delegating ?? 0, preview: row.preview, rev,
    summary: cut(`${row.title} · ${statusText(row.status, row.asking)}`),
  };
  put(out, 'folderId', row.folderId);
  out.noFolder = row.noFolder === true;
  // Send null for absent tags to clear stale tags when merging patches.
  out.tagId = row.tagId ?? null;
  // Always include child session markers, clearing them with null or false on completion. The backend derives browserWait from session attention items.
  out.parentId = row.parentId ?? null;
  out.openQuestion = row.openQuestion === true;
  out.browserWait = row.browserWait === true;
  // Copy the unread result from the PC session summary or send null to clear a stale value.
  out.unreadOutcome = row.unreadOutcome ? { at: row.unreadOutcome.at, answerOnly: row.unreadOutcome.answerOnly } : null;
  // Always send all four list markers. Resolve the backend's worktreeOriginProjectId via names. Use null outside worktree sessions.
  out.delegatingCommands = row.delegatingCommands ?? 0;
  // Always include the session folder path for empty-session detection. Send null to clear it.
  out.chatFolderPath = row.chatFolderPath ?? null;
  // Always include all three row markers. Compute schedule markers like the PC sidebar clock (logic/schedule-marks.ts), defaulting to an empty list.
  // Use null for a missing branch group root ID.
  out.scheduleMarks = (row.scheduleMarks ?? []).map(mark => ({ id: mark.id, name: mark.name, kind: mark.kind, ...(mark.nextAt !== undefined ? { nextAt: mark.nextAt } : {}), ...(mark.paused ? { paused: true } : {}) }));
  out.branchRootId = row.branch?.rootId ?? null;
  const origin = row.worktreeOriginProjectId ?? null;
  out.worktree = row.worktreeOriginProjectId === undefined ? null : origin === null ? { projectId: null } : { projectId: origin, ...(names?.get(origin) !== undefined ? { projectName: names.get(origin) } : {}) };
  // Send project ID and name together. Omit both for unregistered IDs. Send just the ID while awaiting the list.
  // cleared means previous membership ended. Send null for both ID and name in the patch.
  if (row.projectId && (!names || names.has(row.projectId))) {
    out.projectId = row.projectId;
    put(out, 'projectName', names?.get(row.projectId));
  } else if (cleared) {
    out.projectId = null;
    out.projectName = null;
  }
  put(out, 'engine', row.engine);
  put(out, 'account', row.account);
  // Creation time orders the phone drawer. Older host summaries omit it.
  put(out, 'createdAt', row.createdAt);
  // Optional current phase fields include start time, preview kind and preview wire key.
  put(out, 'workingSince', row.workingSince);
  put(out, 'previewKind', row.previewKind);
  putI18n(out, 'preview', row, 'preview');
  // approval reflects PC settings. Always send effort without put because null means engine default.
  put(out, 'approval', row.approval);
  out.effort = row.effort ?? null;
  put(out, 'lockedReason', row.lockedReason);
  if (row.lockedReason !== undefined && row.lockedReason !== null) putI18n(out, 'lockedReason', row, 'lockedReason');
  if (row.terminal) {
    const terminal: Json = {};
    if (!row.noFolder) terminal.cwd = row.projectPath;
    put(terminal, 'state', row.terminal.state);
    put(terminal, 'started', row.terminal.started);
    put(terminal, 'doneAt', row.terminal.doneAt);
    out.terminal = terminal;
  }
  return out;
}

export function attachmentOf(item: Attachment): Json {
  const out: Json = { id: item.id, name: item.name, path: item.path, size: item.size, mode: item.mode, createdAt: item.createdAt };
  // Exclude the source video path (video) and cardId from video scenes.
  if (item.scene) out.scene = { clipId: item.scene.clipId, ms: item.scene.ms, kind: item.scene.kind, durationMs: item.scene.durationMs };
  put(out, 'durationMs', item.durationMs);
  return out;
}

/** Shared wait summary for engine updates, maintenance and child session concurrency limits. */
const TASK_WAIT_WORD = '작업 대기';

/** Queue text categories mirror folder, preparation and task waits in desktop src/renderer/queue.ts. */
function waitKindOf(waitingFor: NonNullable<QueuedRequest['waitingFor']>): { kind: 'folder' | 'prep' | 'admin' | 'engine-update' | 'children'; word: string } {
  if (waitingFor.prep) return { kind: 'prep', word: '준비 대기' };
  // Sibling concurrency limits share the task wait summary. Distinguish them by waitKind.
  if (waitingFor.children) return { kind: 'children', word: TASK_WAIT_WORD };
  if (waitingFor.engineUpdate) return { kind: 'engine-update', word: TASK_WAIT_WORD };
  if (waitingFor.admin) return { kind: 'admin', word: TASK_WAIT_WORD };
  return { kind: 'folder', word: '폴더 대기' };
}

export function queueOf(item: QueuedRequest): Json {
  const wait = item.state === 'waiting' && item.waitingFor ? waitKindOf(item.waitingFor) : undefined;
  const waitText = item.state === 'waiting' ? ` · ${wait?.word ?? '폴더 대기'}${item.waitingFor ? `: ${firstLine(item.waitingFor.stuck || item.waitingFor.title, 60)}` : ''}` : '';
  const heldText = item.state === 'held' ? ` · 멈춤${item.heldReason ? `: ${firstLine(item.heldReason, 60)}` : ''}` : '';
  const out: Json = { id: item.id, text: item.text, createdAt: item.createdAt, state: item.state,
    summary: cut(item.delivery?.length ? `위임 결과 전달 ${item.delivery.length}개${heldText}` : `대기 요청: ${firstLine(item.text, 150) || '(글 없음)'}${heldText || (item.state === 'waiting' ? waitText : '')}`) };
  if (item.attachments?.length) out.attachments = item.attachments.map(attachmentOf);
  put(out, 'heldReason', item.heldReason);
  putI18n(out, 'heldReason', item, 'heldReason');
  if (item.delivery) out.delivery = [...item.delivery];
  put(out, 'continuation', item.continuation);
  if (wait && item.waitingFor) {
    out.waitKind = wait.kind;
    // Wait target uses the same waitKind and PC ID (task name, session ID or worktree ID). Omit empty values.
    const waitId = item.waitingFor.admin || item.waitingFor.sessionId;
    out.waitingFor = waitId ? { kind: wait.kind, id: waitId } : { kind: wait.kind };
    out.waitTitle = item.waitingFor.title;
    putI18n(out, 'waitTitle', item.waitingFor, 'title');
    put(out, 'waitStuck', item.waitingFor.stuck);
    putI18n(out, 'waitStuck', item.waitingFor, 'stuck');
  }
  return out;
}

export function compactionOf(item: Compaction): Json {
  const what = item.restart ? '여기서 새로 시작' : item.kind === 'summary' ? '넘길 요약' : 'context 압축';
  const out: Json = { id: item.id, engine: item.engine, model: item.model, status: item.status, createdAt: item.createdAt,
    summary: cut(`${what} · ${RUN_STATUS[item.status] ?? item.status}${item.error ? ` · ${firstLine(item.error, 80)}` : ''}`) };
  for (const key of ['trigger', 'kind', 'source', 'completedAt', 'preTokens', 'postTokens', 'hasSummary', 'summaryChars', 'error', 'afterTurnId', 'durationMs'] as const) put(out, key, item[key]);
  putI18n(out, 'error', item, 'error');
  if (item.restart) {
    const restart: Json = { documents: item.restart.documents.map(doc => { const entry: Json = { name: doc.name, path: doc.path, source: doc.source }; put(entry, 'mode', doc.mode); return entry; }) };
    put(restart, 'auto', item.restart.auto);
    put(restart, 'reason', item.restart.reason);
    if (item.restart.newWork) restart.newWork = true;
    out.restart = restart;
  }
  return out;
}

export function relocationOf(item: Relocation): Json {
  const out: Json = { id: item.id, from: item.from, to: item.to, at: item.at };
  put(out, 'afterTurnId', item.afterTurnId);
  put(out, 'deliveredTurnId', item.deliveredTurnId);
  return out;
}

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

/** Omit WorkCard.by. pending counts unknown targets and planned checks. halted is true only when the budget limit stopped work. */
function workCardOf(card: WorkCard, halted: boolean, autoContinue: RequestBudget['autoContinue']): Json {
  const out: Json = { deliverable: card.deliverable, done: [...card.done], updatedAt: card.updatedAt,
    pending: (card.targets?.unknown ?? 0) + (card.verify?.filter(item => item.status === 'planned').length ?? 0) };
  if (card.targets) out.targets = pickSet(card.targets, ['confirmed', 'candidate', 'unknown', 'note']);
  if (card.verify) out.verify = card.verify.map(item => ({ label: item.label, status: item.status }));
  if (card.conflicts) out.conflicts = [...card.conflicts];
  put(out, 'state', card.state);
  if (halted) out.halted = true;
  put(out, 'turnId', card.by?.turnId);
  if (autoContinue) out.autoContinue = { count: autoContinue.count, ...(autoContinue.stopped ? { stopped: true } : {}) };
  return out;
}

/** Omit window-local undo state from AppActionRecord. Include only present display fields. */
function appActionLineOf(record: AppActionRecord): Json {
  const out: Json = { id: record.id, action: record.action, summary: record.summary, at: record.at, ok: record.ok, auto: record.auto };
  if (record.display) {
    const display = pickSet(record.display, ['effect', 'outcome', 'detail']);
    putI18n(display, 'detail', record.display, 'detail');
    if (Object.keys(display).length) out.display = display;
  }
  return out;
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

/** Cache large delegation candidate lists once per source array and connection version. A new array naturally changes the cache key. */
const delegationViews = new WeakMap<object, Partial<Record<number, Json[]>>>();
function delegationsOf(items: Delegation[] | undefined, contract: number): Json[] {
  if (!items?.length) return [];
  const cached = delegationViews.get(items) ?? {};
  return cached[contract] ??= (delegationViews.set(items, cached), items.map(item => delegationOf(item, contract)));
}

/** Session header and view state with contract-shaped turns. contract selects the delegation version and defaults to 1. */
export function viewOf(open: RemoteOpen, rev: Rev, turns: Json[], names?: ProjectNames, contract = 1): Json {
  const row = open.row!;
  const state: SessionState = open.state;
  const session = state.session!;
  const out: Json = { ...rowOf(row, rev, names) };
  delete out.terminal;
  put(out, 'customTitle', session.customTitle);
  out.createdAt = session.createdAt;
  put(out, 'seenAt', session.seenAt);
  put(out, 'lockReason', state.sessionLockReason);
  out.relocatable = state.sessionRelocatable === true;
  out.steerable = state.steerable === true;
  put(out, 'handoffPlan', state.handoffPlan ? { to: state.handoffPlan.to, by: state.handoffPlan.by, omitted: state.handoffPlan.omitted,
    covered: state.handoffPlan.covered, source: state.handoffPlan.source } : undefined);
  out.draft = draftOf(open.draft);
  out.pendingAttachments = (session.pendingAttachments ?? []).map(attachmentOf);
  // Omit empty scenes removed from the composer. VIEW_OPTIONAL in phone-events signals removal with null.
  if (session.excludedScenes?.length) out.excludedScenes = session.excludedScenes.map(attachmentOf);
  // Send null to clear session approval mode. Use the same fixed-mode check as approval escalation for the settings assistant.
  out.approvalOverride = session.approvalOverride ?? null;
  out.approvalFixed = !raiseToFullAllowed('command', session, 'ask');
  // Always send speed and disabled MCP servers, defaulting to null and an empty list to clear stale state.
  out.speed = session.speed ?? null;
  out.mcpOff = [...(session.mcpOff ?? [])];
  // VIEW_OPTIONAL signals removed send cancellation and budget fields with null. foreign comes from the PC summary.
  if (session.lastCanceled) out.lastCanceled = lastCanceledOf(session.lastCanceled);
  put(out, 'sendCancelTarget', sendCancelTarget(session));
  const budgetView = session.budget ? budgetViewOf(session.budget, Date.now()) : undefined;
  if (budgetView) out.budget = budgetView;
  out.queue = (session.queue ?? []).map(queueOf);
  out.compactions = (session.compactions ?? []).map(compactionOf);
  out.relocations = (session.relocations ?? []).map(relocationOf);
  out.delegations = delegationsOf(session.delegations, contract);
  // Scan the existing delegation array once. Keep progress separate to avoid resending the full list for updates up to once per second.
  if (contract >= 2) {
    let progress: Record<string, Json> | undefined;
    for (const item of session.delegations ?? []) if (item.status === 'running' && item.progress) (progress ??= {})[item.id] = pickSet(item.progress, ['tools', 'last', 'at']);
    if (progress) out.delegationProgress = progress;
  }
  // Match PC budget-bar visibleParts. Show the work card only with a budget, an open state and a card. VIEW_OPTIONAL sends null on removal.
  if (session.budget && session.budget.state !== 'closed' && session.budget.card) out.workCard = workCardOf(session.budget.card, session.budget.state === 'halted', session.budget.autoContinue);
  // For scoped responses, compactions and delegations above are partial. These counts cover all records.
  if (state.recordScope) out.recordScope = { delegations: state.recordScope.delegations, compactions: state.recordScope.compactions };
  if (session.terminal) {
    const terminal: Json = {};
    for (const key of ['state', 'started', 'stateAt', 'lastPrompt', 'doneAt', 'launchedAt'] as const) put(terminal, key, session.terminal[key]);
    out.terminal = terminal;
  }
  put(out, 'usage', state.usage);
  put(out, 'folderStatus', folderStatusOf(open.folderStatus));
  // Omit unset document, web and memory settings. VIEW_OPTIONAL in phone-events signals removal with null.
  if (session.sourcesOff === true) out.sourcesOff = true;
  if (session.web) {
    const web: Json = {};
    if (session.web.off === true) web.off = true;
    if (session.web.sites) web.sites = [...session.web.sites];
    out.web = web;
  }
  if (session.memoryOff === true) out.memoryOff = true;
  const restores = (session.restores ?? []).slice(-20);
  if (restores.length) out.restores = restores.map(restoreMarkOf);
  put(out, 'startChoice', session.startChoice);
  if (session.branch) {
    const branch: Json = { rootId: session.branch.rootId, fromSessionId: session.branch.fromSessionId, atTurnId: session.branch.atTurnId, kind: session.branch.kind };
    put(branch, 'startOp', session.branch.startOp);
    out.branch = branch;
  }
  // Include nonempty settings assistant suggestions and topic status as computed by the PC. Older PCs omit these.
  if (session.settingsProposals?.length) out.settingsProposals = session.settingsProposals.map(settingsProposalOf);
  if (session.settingsAssistant) {
    // Match topicsBusy in src/renderer/settings-topics.ts for running or queued sessions. The runtime lacks the UI's local sending state.
    const busy = session.turns.some(turn => turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping') || (session.queue?.length ?? 0) > 0;
    const topics = settingsTopicsView(session, busy);
    out.settingsTopics = { items: topics.items.map(item => ({ id: item.id, done: item.done, current: item.current })), showEnd: topics.showEnd };
  }
  out.turns = turns;
  // Include older turns read outside the transmitted window in the ID list. Using olderTurns alone would omit them from both content and IDs.
  const shown = new Set(turns.map(turn => String(turn.id)));
  const skipped = (session.turns ?? []).filter(turn => !shown.has(turn.id));
  out.olderTurnIds = [...(state.olderTurns?.ids ?? []), ...skipped.map(turn => turn.id)];
  out.olderHasFiles = state.olderTurns?.files === true || skipped.some(turn => Boolean(turn.attachments?.length || turn.resultFiles?.length));
  return out;
}

/** Send suggestion codes and values without names, descriptions or backend-only fields before, fromKey, actualKey, beforeRecord and applyingAt. */
function settingsProposalItemOf(item: SettingsProposalItem): Json {
  const out: Json = { id: item.id, risk: item.risk, reason: item.reason, state: item.state };
  // Use PC catalog application modes and locations. Unknown legacy IDs use 'open' without a location to prevent an apply button.
  const def = isSettingId(item.id) ? SETTINGS[item.id] : undefined;
  out.apply = def?.apply ?? 'open';
  if (def?.apply === 'open') out.open = { page: def.page, ...(def.row ? { row: def.row } : {}) };
  if (item.target) {
    const target: Json = {};
    put(target, 'sessionId', item.target.sessionId);
    put(target, 'projectId', item.target.projectId);
    out.target = target;
  }
  for (const key of ['from', 'to', 'actual', 'needs', 'problem', 'at'] as const) put(out, key, item[key]);
  if (item.detail) out.detail = scrub(item.detail);
  return out;
}

function settingsProposalOf(proposal: SettingsProposal): Json {
  const out: Json = { id: proposal.id, turnId: proposal.turnId, createdAt: proposal.createdAt, items: proposal.items.map(settingsProposalItemOf) };
  for (const key of ['note', 'topic', 'revertedAt'] as const) put(out, key, proposal[key]);
  return out;
}

/** Rewind summary for the result row and undo button. */
function restoreMarkOf(mark: RestoreMark): Json {
  const out: Json = { opId: mark.id, kind: mark.kind, stage: mark.stage, wrote: mark.wrote, trashed: mark.trashed, skipped: mark.skipped, at: mark.at };
  put(out, 'turnId', mark.targetTurnId);
  put(out, 'unknown', mark.unknown);
  put(out, 'resolved', mark.resolved);
  return out;
}

export function draftOf(draft: Draft | null | undefined): Draft {
  return { text: draft?.text ?? '', revision: draft?.revision ?? 0 };
}

export function folderStatusOf(status: FolderStatus | undefined): Json | undefined {
  if (!status) return undefined;
  const out: Json = {};
  put(out, 'missing', status.missing);
  put(out, 'branch', status.branch);
  put(out, 'commit', status.commit);
  put(out, 'worktree', status.worktree);
  return out;
}

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

const STREAMING = new Set(['running', 'stopping', 'waiting-approval']);

const STEER_DELIVERY_STATE: Record<Steer['status'], string> = { sending: '이 요청에 보내는 중', accepted: '엔진이 받음',
  delivered: '이 요청에 들어감', unknown: '전달 여부 확인 못 함' };

export function steerOf(item: Steer): Json {
  const out = steerBaseOf(item);
  // Attachments included with this steering message use existing attachment targets for file downloads.
  if (item.attachments?.length) out.attachments = item.attachments.map(attachmentOf);
  return out;
}

function steerBaseOf(item: Steer): Json {
  // Delegation result batches lack text. Include count and status in text and summary for older clients.
  if (item.delivery?.length) {
    const text = `위임 결과 ${item.delivery.length}건 · ${STEER_DELIVERY_STATE[item.status]}`;
    // Include the delegation ID array. Older phones ignore the unknown field.
    return { id: item.id, text, createdAt: item.createdAt, status: item.status, summary: cut(text), delivery: [...item.delivery] };
  }
  const line = firstLine(asyncReplyDisplay(item.text), 150);
  // Map accepted instructions cancelled on engine stop to cancelled. Older phones display the summary for unfamiliar statuses.
  if (item.cancelled) return { id: item.id, text: item.text, createdAt: item.createdAt, status: 'cancelled', summary: cut(`${/* i18n-keep: Fixed legacy phone summary label like the adjacent line. */ '추가 지시(중단하며 취소됨)'}: ${line}`) };
  return { id: item.id, text: item.text, createdAt: item.createdAt, status: item.status, summary: cut(`추가 지시: ${line}`) };
}

/** Validate expanded detailItemsI18n entries. Scrub source text with scrub and arguments with scrubWireArgs. Preserve data names in label. */
function putDetailItems(target: Json, item: Activity): void {
  const items = (item as unknown as { detailItemsI18n?: unknown }).detailItemsI18n;
  if (!Array.isArray(items)) return;
  const out: Json[] = [];
  for (const entry of items) {
    const found = entry as { raw?: unknown; text?: unknown; label?: unknown } | null;
    if (!found || typeof found.raw !== 'string') continue;
    const shaped: Json = { raw: scrub(found.raw) };
    if (isWireText(found.text)) shaped.text = { key: found.text.key, ...(found.text.args ? { args: scrubWireArgs(found.text.args) } : {}) };
    if (typeof found.label === 'string') shaped.label = found.label;
    out.push(shaped);
  }
  if (out.length) target.detailItemsI18n = out;
}

export function activityOf(item: Activity): Json {
  const out: Json = { id: item.id, kind: item.kind, status: item.status, title: item.title, startedAt: item.startedAt,
    summary: cut(`${ACTIVITY_KIND[item.kind] ?? item.kind}: ${firstLine(item.title, 180)}`) };
  for (const key of ['action', 'detail', 'truncated', 'exitCode', 'durationMs', 'diffStat', 'completedAt', 'searchExempt', 'titleCut', 'progressOnly'] as const) put(out, key, item[key]);
  // Copy saved PC activity fields. The phone uses the stored shell delegation marker.
  for (const key of ['imagePath', 'shellDelegation', 'sessionId'] as const) put(out, key, item[key]);
  putI18n(out, 'title', item, 'title');
  putI18n(out, 'detail', item, 'detail');
  putDetailItems(out, item);
  return out;
}

/**
 * Encode answeredBy as PC for local app windows and as device for remote devices with an ID.
 * For legacy records, prefer device ID, then a stored host window label for PC. Omit device names without IDs.
 */
function putAnsweredBy(out: Json, item: Approval): void {
  const src = answeredSource(item);
  if (!src) return;
  if (src.from !== 'local' && src.deviceId) out.answeredBy = { by: 'device', deviceId: src.deviceId, name: src.name };
  else if (src.from === 'local' || (src.from === 'legacy' && src.hostText)) out.answeredBy = { by: 'pc' };
}

/**
 * For structured peers (v2 plus approvals-v2), copy present app action fields and omit missing keys.
 * The contract has no text cap. Use existing limits of 30 steps, 300 characters per step line, 600 per preview and 2,000 per argument summary. Flag truncated on clipping.
 */
const APP_ACTION_DETAILS_MAX = 2000;
const APP_ACTION_PREVIEW_LINE_MAX = 200;
function appActionOf(info: NonNullable<Approval['appAction']>): Json {
  let truncated = false;
  const fit = (text: string, max: number): string => {
    if (text.length <= max) return text;
    truncated = true;
    return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
  };
  const out: Json = { action: info.action, title: info.title };
  if (info.targets) out.targets = [...info.targets];
  if (info.change) {
    const change: Json = { from: info.change.from, to: info.change.to };
    // Include available fragments for from, to and undo because these fields are never truncated.
    put(change, 'fromI18n', info.change.fromI18n);
    put(change, 'toI18n', info.change.toI18n);
    out.change = change;
  }
  put(out, 'undo', info.undo);
  put(out, 'undoI18n', info.undoI18n);
  put(out, 'irreversible', info.irreversible);
  put(out, 'external', info.external);
  if (info.details !== undefined) {
    out.details = fit(info.details, APP_ACTION_DETAILS_MAX);
    // Include fragments only for intact text. Fall back to plain text so fragments cannot restore clipped content.
    if (info.detailsI18n && out.details === info.details) out.detailsI18n = info.detailsI18n;
  }
  const plan = info.plan;
  if (plan) {
    const shown = plan.steps.slice(0, PLAN_STEPS_MAX);
    if (plan.steps.length > shown.length) truncated = true;
    const steps = shown.map(step => {
      const entry: Json = { action: step.action, title: step.title, status: step.status };
      put(entry, 'target', step.target);
      put(entry, 'irreversible', step.irreversible);
      if (step.problem !== undefined) entry.problem = fit(step.problem, PLAN_STEP_LINE_MAX);
      if (step.result !== undefined) entry.result = fit(step.result, PLAN_STEP_LINE_MAX);
      // As with details, include wire keys only for untruncated text.
      if (entry.problem === step.problem) putI18n(entry, 'problem', step, 'problem');
      if (entry.result === step.result) putI18n(entry, 'result', step, 'result');
      if (step.preview?.length) {
        // Use step kind to keep every app-generated worktree merge and project registration line. Take other lines in order within the step budget.
        const mustKeep = PLAN_KEEP_STEP.test(step.action);
        let room = PLAN_PREVIEW_STEP_MAX;
        const lines: string[] = [];
        for (const raw of step.preview) {
          const line = fit(raw, APP_ACTION_PREVIEW_LINE_MAX);
          if (mustKeep) lines.push(line);
          else if (line.length + 1 <= room) { lines.push(line); room -= line.length + 1; }
          else truncated = true;
        }
        if (lines.length) entry.preview = lines;
      }
      return entry;
    });
    const card: Json = { id: plan.id, title: plan.title, steps, state: plan.state };
    put(card, 'stopRequested', plan.stopRequested);
    if (plan.summary !== undefined) card.summary = fit(plan.summary, PLAN_STEP_LINE_MAX);
    out.plan = card;
  }
  const chain = info.chain;
  if (chain) {
    const card: Json = { count: chain.count, limit: chain.limit, extend: chain.extend, path: [...chain.path] };
    if (chain.next !== undefined) card.next = fit(chain.next, PLAN_STEP_LINE_MAX);
    out.chain = card;
  }
  if (truncated) out.truncated = true;
  return out;
}

/**
 * Include browser approval data when browser-approvals was advertised.
 * Set canRaise only for pending approvals using the PC UI check in src/logic/approval-raise-offer.ts.
 */
export interface ApprovalMore { browser?: boolean; canRaise?: boolean }

/** Structured peers receive persistent session grants (allowedFor) and approvals accepted by the app (allowedBy). */
export function approvalOf(item: Approval, language: PhoneLanguage = 'ko', structured = false, more: ApprovalMore = {}): Json {
  const out = approvalBaseOf(item, language, structured);
  if (structured) {
    if (item.allowedFor === 'session') out.allowedFor = 'session';
    if (item.allowedBy === 'session') out.allowedBy = 'session';
  }
  if (more.canRaise !== undefined) out.canRaise = more.canRaise;
  if (more.browser === true) browserApprovalOf(out, item, language);
  return out;
}

/**
 * For browser-approvals phones, summarize external URL and takeover approvals with the PC card's browser.approval.* keys from src/renderer/browser-approval.ts.
 * Include title, URL and status for external URLs. Include status and a path-scrubbed reason for takeover, using the PC fallback for missing reasons.
 */
function browserSummaryOf(item: Approval, language: PhoneLanguage): string | undefined {
  if (item.kind === 'browser-origin') {
    return cut(`${browserText.in(language, 'browser.approval.origin.title')}: ${firstLine(item.origin || item.url, 150)} · ${browserText.in(language, `browser.approval.status.${item.status}`)}`);
  }
  if (item.kind === 'browser-handoff') {
    const status = browserText.in(language, item.status === 'accepted' && item.handoffNext === 'agent' ? 'browser.approval.handoff.status.agent' : `browser.approval.handoff.status.${item.status}`);
    return cut(`${status}: ${firstLine(scrub(item.reason ?? ''), 150) || browserText.in(language, 'browser.approval.handoff.noReason')}`);
  }
  return undefined;
}

/** Risky browser actions include evidence ID, dimensions and position (image, rect). Phones fetch pixels via record.browserCapture. Preserve PC page text. */
function browserActionOf(info: NonNullable<Approval['browserAction']>): Json {
  const out: Json = { risks: [...info.risks], op: info.op, origin: info.origin, url: info.url };
  if (info.target) out.target = { role: info.target.role, name: info.target.name };
  for (const key of ['destination', 'text', 'dialog'] as const) put(out, key, info[key]);
  if (info.fill) {
    const fill: Json = { part: info.fill.part, kinds: [...info.fill.kinds], count: info.fill.count };
    put(fill, 'section', info.fill.section);
    put(fill, 'index', info.fill.index);
    out.fill = fill;
  }
  if (info.insecure === true) out.insecure = true;
  if (info.remember === true) out.remember = true;
  if (info.files) out.files = info.files.map(file => ({ name: file.name, size: file.size }));
  if (info.image) out.image = { id: info.image.id, width: info.image.width, height: info.image.height };
  if (info.rect) out.rect = { x: info.rect.x, y: info.rect.y, width: info.rect.width, height: info.rect.height };
  return out;
}

/**
 * Include response fields only for pending external URL, risky action and takeover approvals. Match the PC card's available scopes.
 * External URLs allow all scopes. Risky actions allow once and add project only when the PC supplies remember.
 */
function browserApprovalOf(out: Json, item: Approval, language: PhoneLanguage): void {
  if (item.kind !== 'browser-origin' && item.kind !== 'browser-handoff' && item.kind !== 'browser-action') return;
  const summary = browserSummaryOf(item, language);
  if (summary !== undefined) out.summary = summary;
  put(out, 'url', item.url);
  put(out, 'tabId', item.tabId);
  put(out, 'handoffNext', item.handoffNext);
  put(out, 'scope', item.scope);
  if (item.kind === 'browser-action' && item.browserAction) out.browserAction = browserActionOf(item.browserAction);
  if (item.status !== 'pending') return;
  if (item.kind === 'browser-origin') out.scopes = BROWSER_ORIGIN_SCOPES.filter(scope => scope !== 'project-all');
  if (item.kind === 'browser-action') out.scopes = BROWSER_ORIGIN_SCOPES.filter(scope => scope === 'once' || (scope === 'project' && item.browserAction?.remember === true));
}

/** Scrub paths from reasons and omit tab IDs in Turn.browserWaits entries awaiting browser return. */
function browserWaitsOf(waits: BrowserWait[]): Json[] {
  return waits.map(wait => {
    const out: Json = { id: wait.id, kind: wait.kind, at: wait.at, state: wait.state };
    if (typeof wait.reason === 'string') out.reason = scrub(wait.reason);
    put(out, 'url', wait.url);
    put(out, 'endedAt', wait.endedAt);
    put(out, 'auto', wait.auto);
    return out;
  });
}

function approvalBaseOf(item: Approval, language: PhoneLanguage, structured: boolean): Json {
  const status = APPROVAL_STATUS[item.status] ?? item.status;
  // Structured connections receive app actions directly. Skip folding and summarize with status and title only.
  if (structured && item.kind === 'app-action' && item.appAction) {
    const out: Json = { id: item.id, attemptId: item.attemptId, kind: 'app-action', cwd: item.cwd, status: item.status, createdAt: item.createdAt,
      summary: cut(`${tx(language, status, APPROVAL_STATUS_EN[item.status] ?? item.status)}: ${firstLine(item.appAction.title, 150)}`), appAction: appActionOf(item.appAction) };
    put(out, 'itemId', item.itemId); put(out, 'resolvedAt', item.resolvedAt);
    putAnsweredBy(out, item);
    return out;
  }
  // Represent mcp-tool approvals as existing command approvals to preserve the phone format fingerprint.
  if (item.kind === 'mcp-tool') {
    const command = `MCP ${item.mcp?.label ?? ''} · ${item.mcp?.tool ?? ''}`;
    const out: Json = { id: item.id, attemptId: item.attemptId, kind: 'command', cwd: item.cwd, status: item.status, createdAt: item.createdAt,
      summary: cut(`명령 승인 ${status}: ${firstLine(command, 150)}`), command: firstLine(command, 300) };
    put(out, 'itemId', item.itemId); put(out, 'resolvedAt', item.resolvedAt);
    putAnsweredBy(out, item);
    return out;
  }
  // Likewise, present app-action approvals as command approvals so older phones recognize the kind.
  // Put title, action, target, changed values, undo and argument summary into command, reason and details as readable text.
  if (item.kind === 'app-action') {
    const info = item.appAction;
    const plan = info?.plan;
    const chain = info?.chain;
    const t = (ko: string, en: string) => tx(language, ko, en);
    const approvalStatus = tx(language, status, APPROVAL_STATUS_EN[item.status] ?? item.status);
    let command: string;
    let reasonLines: string[];
    let details: string | undefined;
    // Append plan steps and essential preview lines after reason in command, or the first six argument summary lines for other actions.
    let phoneLines: string[] = [];
    if (plan) {
      // Include up to 30 plan steps of 300 characters each with number, name, target, status, irreversible and problem markers.
      const shown = plan.steps.slice(0, PLAN_STEPS_MAX);
      const lines: string[] = [];
      // Keep every step line including warnings, then add previews in step order within the remaining budget.
      const baseLines = shown.map((step, index) => planStepLine(step, index + 1, language));
      // Reserve essential previews across all steps first so trimming starts with less important lines in later steps.
      let budget = PLAN_DETAILS_MAX - 300 - baseLines.reduce((sum, line) => sum + line.length + 1, 0)
        - shown.reduce((sum, step) => sum + planPreviewKeepSize(step), 0);
      shown.forEach((step, index) => {
        lines.push(baseLines[index]);
        const preview = planPreviewLines(step, budget, language);
        for (const line of preview.lines) lines.push(line);
        budget -= preview.used;
      });
      if (plan.steps.length > shown.length) lines.push(t(`… 외 ${plan.steps.length - shown.length}단계`, `… and ${plan.steps.length - shown.length} more steps`));
      const stateLabel = PLAN_STATE[plan.state]?.[language === 'ko' ? 0 : 1] ?? plan.state;
      command = `${t('앱 기능 계획', 'App action plan')} · ${info?.title ?? plan.title} · ${t(`${plan.steps.length}단계`, `${plan.steps.length} steps`)}`;
      reasonLines = [
        `${t('계획 상태', 'Plan state')}: ${stateLabel}${plan.stopRequested && plan.state === 'running' ? t(' · 멈추기 요청함(지금 단계가 끝나면 멈춥니다)', ' · stop requested (stops when the current step ends)') : ''}`,
        plan.summary ? firstLine(plan.summary, 300) : '',
        info?.irreversible || plan.steps.some(step => step.irreversible) ? t('되돌리기: 되돌릴 수 없는 단계가 있습니다', 'Undo: some steps cannot be undone') : '',
        plan.steps.some(step => step.problem) ? t('문제가 있는 단계가 있어 허용해도 실행되지 않습니다', 'Some steps have problems, so allowing will not run them') : '',
        info?.external ? t('이 요청에서 AI 가 바깥 웹 자료를 읽었습니다', 'The AI read outside web material in this request') : '',
      ].filter(Boolean);
      details = lines.join('\n');
      if (info?.details) details += `\n${firstLine(info.details, 300)}`;
      // Include only step lines and essential preview lines in the phone command.
      // Reserve all essential lines first. Divide remaining space evenly across step lines, allowing 16–200 characters each.
      // Long early titles and targets cannot displace later essential lines.
      const more = plan.steps.length > shown.length ? t(`… 외 ${plan.steps.length - shown.length}단계`, `… and ${plan.steps.length - shown.length} more steps`) : '';
      const reserved = [firstLine(command, 300), ...reasonLines, more].reduce((sum, line) => sum + line.length + 1, 0)
        + shown.reduce((sum, step) => sum + planPreviewKeepSize(step), 0);
      // Keep at least 16 characters for the number and start of each name even at 30 steps. A 40-character minimum clipped essential lines.
      const width = Math.max(16, Math.min(200, Math.floor((PHONE_COMMAND_MAX - 80 - reserved) / Math.max(1, shown.length)) - 1));
      shown.forEach((step, index) => {
        phoneLines.push(cut(baseLines[index], width));
        for (const raw of step.preview ?? []) if (keepsLine(step, raw)) phoneLines.push(previewLine(raw, true));
      });
      if (more) phoneLines.push(more);
    } else if (chain) {
      // Chain card includes count, increase, visited sessions and intended message.
      command = `${t('앱 기능', 'App action')} · ${info?.title ?? ''}`;
      reasonLines = [
        `${t('횟수', 'Count')}: ${chain.count}/${chain.limit}`,
        `${t('허용하면 늘어날 횟수', 'Added if allowed')}: ${chain.extend}`,
        chain.path.length ? `${t('지나온 대화', 'Chats passed')}: ${chain.path.map(name => cut(name, 80)).join(' → ')}` : '',
        chain.next ? `${t('보내려던 글', 'Text to send')}: ${firstLine(chain.next, 300)}` : '',
      ].filter(Boolean);
    } else {
      command = `${t('앱 기능', 'App action')} · ${info?.title ?? ''}${info?.action ? ` (${info.action})` : ''}`;
      reasonLines = [
        info?.targets?.length ? `${t('대상', 'Target')}: ${info.targets.join(', ')}` : '',
        info?.change ? `${t('바뀌는 값', 'Change')}: ${info.change.from} → ${info.change.to}` : '',
        info?.irreversible || !info?.undo ? t('되돌리기: 되돌릴 수 없습니다', 'Undo: cannot be undone') : `${t('되돌리기', 'Undo')}: ${info.undo}`,
        info?.external ? t('이 요청에서 AI 가 바깥 웹 자료를 읽었습니다', 'The AI read outside web material in this request') : '',
      ].filter(Boolean);
      if (info?.details) details = info.details.length > 2000 ? `${info.details.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, '')}…` : info.details;
      // Include the first six key-value lines because the target session may appear on the second line.
      if (info?.details) phoneLines = info.details.split('\n').slice(0, 6).map(line => firstLine(line, 200));
    }
    const out: Json = { id: item.id, attemptId: item.attemptId, kind: 'command', cwd: item.cwd, status: item.status, createdAt: item.createdAt,
      summary: cut(`${t('명령 승인', 'Command approval')} ${approvalStatus}: ${firstLine(command, 150)}`),
      command: phoneCommandText([firstLine(command, 300), ...reasonLines, ...phoneLines], language), reason: reasonLines.join('\n') };
    if (details) out.details = details;
    put(out, 'itemId', item.itemId); put(out, 'resolvedAt', item.resolvedAt);
    putAnsweredBy(out, item);
    return out;
  }
  const what = item.kind === 'elicitation' ? `도구 요청 ${status}: ${firstLine(item.elicitation?.message, 150)}`
    : item.kind === 'browser-origin' ? `브라우저 바깥 주소 승인 ${status}: ${firstLine(item.origin, 150)} · 앱에서 답해 줘`
    : item.kind === 'browser-handoff' ? `브라우저 넘겨받기 ${status}: ${firstLine(scrub(item.reason ?? ''), 150)} · 이 컴퓨터의 Lair 앱에서 해 줘`
    : item.kind === 'question' ? `질문 ${status}: ${firstLine(item.questions?.[0]?.question, 150)}`
    : item.kind === 'file-change' ? `파일 변경 승인 ${status}` : `명령 승인 ${status}: ${firstLine(item.command, 150)}`;
  const out: Json = { id: item.id, attemptId: item.attemptId, kind: item.kind, cwd: item.cwd, status: item.status, createdAt: item.createdAt, summary: cut(what) };
  for (const key of ['itemId', 'command', 'reason', 'details', 'origin', 'resolvedAt'] as const) put(out, key, item[key]);
  if (item.kind === 'browser-handoff' && typeof out.reason === 'string') out.reason = scrub(out.reason);
  // Copy the reason wire key only when preserving the original reason. Omit it for scrubbed takeover reasons.
  if (item.kind !== 'browser-handoff') putI18n(out, 'reason', item, 'reason');
  if (item.questions) out.questions = item.questions.map(question => ({ question: question.question, header: question.header, multiSelect: question.multiSelect,
    options: question.options.map(option => ({ label: option.label, description: option.description })) }));
  if (item.answers) out.answers = { ...item.answers };
  if (item.elicitation) out.elicitation = structuredClone(item.elicitation);
  if (item.action) out.action = item.action;
  if (item.content) out.content = structuredClone(item.content);
  // For structured connections, use the original persistent grant marker and command only for actual shell command approvals.
  if (structured && item.kind === 'command' && item.repeat && item.command) out.repeat = { tool: item.repeat.tool };
  putAnsweredBy(out, item);
  return out;
}

/** Session values for checking turn rewind availability. Omit the field without context. */
export interface TurnContext { projectPath: string; worktreeId?: string; /** Session instruction language for phone app approval text. Defaults to ko. */ language?: PhoneLanguage;
  /** Session values for Approval.canRaise indicating whether the approval mode is fixed. */
  approvalSession?: Pick<Session, 'settingsAssistant'> }

/** Add optional turn data for advertised capabilities such as browser-approvals. Preserve the legacy shape when absent. */
export interface TurnMore { browser?: boolean }

/**
 * Check rewind availability before this turn like restoreAvailability in desktop restore-ui.ts without creating a snapshot.
 * Omit for copied turns. Non-execution turns or missing checkpoints prevent file restoration but still allow session-only branching.
 */
function rewindOf(turn: Turn, context: TurnContext | undefined): Json | undefined {
  if (turn.copiedFrom || turn.imported || !context) return undefined;
  if (!turn.execution || !turn.checkpoint) return { available: false };
  const slot = turn.checkpoint;
  if (!slot.before && !(Array.isArray(slot.kept?.entries) && slot.kept.entries.length)) return { available: false, ...(slot.beforeMissing ? { reason: `이 요청 앞의 파일 상태를 남기지 못해 되돌릴 수 없어. ${slot.beforeMissing}` } : {}) };
  if (slot.dir !== context.projectPath || (slot.worktreeId ?? '') !== (context.worktreeId ?? '')) return { available: false, reason: '대화가 다른 폴더로 옮겨져 이 요청 앞으로는 되돌릴 수 없어.' };
  return { available: true };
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

/** Extract turn decision inputs from an opened session. */
export function turnContextOf(open: RemoteOpen): TurnContext | undefined {
  const session = open.state.session;
  return session ? { projectPath: session.projectPath, ...(session.worktreeId ? { worktreeId: session.worktreeId } : {}), language: session.instructionLanguage === 'en' ? 'en' : 'ko',
    approvalSession: { settingsAssistant: session.settingsAssistant } } : undefined;
}

/**
 * structured (v2 plus approvals-v2) includes structured app approvals and completed approvals accepted through the session allowlist.
 * more adds advertised features such as browser approvals and Turn.browserWaits. Omit for the legacy shape.
 */
export function turnOf(turn: Turn, context?: TurnContext, structured = false, more: TurnMore = {}): Json {
  const status = ROW_STATUS[turn.status] ?? turn.status;
  const out: Json = {
    id: turn.id, prompt: turn.prompt, createdAt: turn.createdAt, reply: displayText(turnDisplay(turn, STREAMING.has(turn.status))),
    progress: turn.progress ?? '', status: turn.status, usage: turn.usage ?? null,
    summary: cut(`${firstLine(asyncReplyDisplay(turn.prompt), 80) || '요청'} · ${status}${turn.status === 'failed' && turn.error ? ` · ${firstLine(turn.error, 80)}` : ''}`),
  };
  putI18n(out, 'progress', turn, 'progress');
  if (turn.attachments?.length) out.attachments = turn.attachments.map(attachmentOf);
  if (turn.merged?.length) out.merged = turn.merged.map(item => ({ id: item.id, text: item.text, createdAt: item.createdAt }));
  if (turn.steers?.length) out.steers = turn.steers.map(steerOf);
  if (turn.activity?.length) out.activity = turn.activity.map(activityOf);
  for (const key of ['activityDropped', 'completedAt', 'error', 'failure', 'changesDropped', 'costUsd', 'dispatch', 'interruption', 'unknownResolvedAt',
    'persistenceError'] as const) put(out, key, turn[key]);
  if (turn.changes) out.changes = turn.changes.map(item => ({ path: item.path, kind: item.kind, added: item.added, removed: item.removed }));
  if (turn.resultFiles) out.resultFiles = turn.resultFiles.map(item => ({ path: item.path, source: item.source }));
  if (turn.suggestions) out.suggestions = [...turn.suggestions];
  if (turn.report) out.report = { ...turn.report };
  // Omit automatic grants except completed session allowlist approvals on structured connections.
  const manual = (turn.approvals ?? []).filter(item => !item.auto || (structured && item.allowedBy === 'session' && item.status === 'accepted'));
  if (manual.length) {
    const language = context?.language ?? 'ko';
    const executionApproval = turn.execution?.approval ?? 'ask';
    // Use the same in-memory check per approval as the PC UI in src/logic/approval-raise-offer.ts.
    out.approvals = manual.map(item => approvalOf(item, language, structured, {
      ...(more.browser === true ? { browser: true } : {}),
      ...(item.status === 'pending' && context?.approvalSession ? { canRaise: raiseToFullAllowed(item.kind, context.approvalSession, executionApproval) } : {}),
    }));
  }
  if (more.browser === true && turn.browser?.waits?.length) out.browserWaits = browserWaitsOf(turn.browser.waits);
  // Copy PC activity records. Include automatic grants here separately from the legacy approvals projection.
  const autos = (turn.approvals ?? []).filter(item => item.auto);
  if (autos.length) {
    // Determine rowless automatic grant groups once per turn from original activities and approvals using the PC's src/logic/approval-rows.ts.
    const rowless = new Set(unlistedAutoApprovals(turn));
    out.autoApprovals = autos.map(item => autoApprovalOf(approvalBaseOf(item, context?.language ?? 'ko', false), rowless.has(item)));
  }
  if (turn.nativeAgents?.length) out.nativeAgents = nativeAgentsOf(turn.nativeAgents);
  put(out, 'continuation', turn.continuation);
  put(out, 'startChoice', turn.startChoice);
  if (turn.chatRefs?.length) out.chatRefs = chatRefsOf(turn.chatRefs);
  if (turn.execution) {
    const execution: Json = { engine: turn.execution.engine, model: turn.execution.model, projectPath: turn.execution.projectPath, sandbox: turn.execution.sandbox };
    if (turn.execution.account) execution.account = { id: turn.execution.account.id, name: turn.execution.account.name };
    else if (typeof turn.execution.engineLoginName === 'string') execution.engineLoginName = scrub(turn.execution.engineLoginName);
    // Include only values captured at turn start. Omit fields absent from older records.
    put(execution, 'approval', turn.execution.approval);
    if (turn.execution.effort !== undefined) execution.effort = turn.execution.effort;
    out.execution = execution;
  }
  if (turn.engineModels) out.engineModels = [...turn.engineModels];
  if (turn.context) out.context = { tokens: turn.context.tokens, max: turn.context.max };
  if (turn.handoff) {
    const { text: _text, ...handoff } = turn.handoff;
    out.handoff = handoff;
  }
  if (turn.relocated) out.relocated = { from: turn.relocated.from, to: turn.relocated.to };
  if (turn.delivery) {
    out.delivery = { delegationIds: [...turn.delivery.delegationIds], chars: turn.delivery.chars };
    if (turn.delivery.childIds?.length) (out.delivery as Json).childIds = [...turn.delivery.childIds];
  }
  if (turn.appActions?.length) out.appActions = turn.appActions.map(appActionLineOf);
  // Array order numbers asynchronous questions. Answers are ordinary messages without structured fields.
  if (turn.asyncQuestions?.length) {
    out.asyncQuestions = turn.asyncQuestions.map(item => {
      const entry: Json = { id: item.id, at: item.at, questions: item.questions.map(question => { const line: Json = { title: question.title }; if (question.options) line.options = [...question.options]; return line; }) };
      put(entry, 'text', item.text);
      return entry;
    });
  }
  if (turn.restartAsk) {
    const ask = turn.restartAsk;
    const restartAsk: Json = { id: ask.id, next: ask.next, documents: ask.documents.map(doc => { const entry: Json = { name: doc.name, path: doc.path, source: doc.source }; put(entry, 'mode', doc.mode); return entry; }),
      askedAt: ask.askedAt, state: ask.state };
    put(restartAsk, 'reason', ask.reason);
    put(restartAsk, 'stateReason', ask.stateReason);
    out.restartAsk = restartAsk;
  }
  if (turn.copiedFrom) out.copiedFrom = { sessionId: turn.copiedFrom.sessionId, turnId: turn.copiedFrom.turnId };
  // The phone uses this marker alongside copiedFrom to identify read-only turns imported from terminals.
  if (turn.imported) out.imported = { engine: turn.imported.engine, ...(turn.imported.tools ? { tools: turn.imported.tools } : {}), ...(turn.imported.clipped ? { clipped: true } : {}) };
  // Include only via, remote device name or AI session ID and title, and chainCount. Omit device and request IDs, approval data, chainId and root. Absence means unknown origin.
  if (turn.sentFrom) {
    const from = turn.sentFrom;
    const sent: Json = { via: from.via };
    if (from.via === 'remote') put(sent, 'deviceName', from.deviceName);
    else if (from.via === 'ai') { sent.sessionId = from.sessionId; put(sent, 'sessionTitle', from.sessionTitle); put(sent, 'chainCount', from.chainCount); }
    out.sentFrom = sent;
  }
  const files = turn.checkpoint?.files;
  if (files) {
    out.changedFiles = files.map(file => { const item: Json = { path: file.path, kind: file.kind, source: file.source }; put(item, 'added', file.added); put(item, 'removed', file.removed); if (file.uncertain) item.uncertain = true; return item; });
    put(out, 'changedFilesDropped', turn.checkpoint?.filesDropped);
    if (turn.checkpoint?.filesPartial) out.changedFilesPartial = true;
  }
  // Keep only kind for temporary sessions, omitting names and IDs.
  const overlaps = turn.checkpoint?.crossEdits;
  if (overlaps?.length) out.overlaps = overlaps.map(item => {
    // Redact marked records regardless of kind, preserving kind. For unmarked legacy records redact only temporary sessions.
    if (item.kind === 'temporary' || item.temporary) return { kind: item.kind };
    const entry: Json = { sessionId: item.sessionId, title: item.title, kind: item.kind };
    put(entry, 'turnId', item.turnId);
    if (item.paths) entry.paths = [...item.paths];
    put(entry, 'more', item.more);
    return entry;
  });
  put(out, 'rewind', rewindOf(turn, context));
  // Answer language applied to this turn.
  if (turn.answerLanguage) {
    const language: Json = { code: turn.answerLanguage.code, name: turn.answerLanguage.name, reason: turn.answerLanguage.reason };
    put(language, 'changedFrom', turn.answerLanguage.changedFrom);
    out.answerLanguage = language;
  }
  // Document and web evidence and shared memory.
  if (turn.evidence) out.evidence = evidenceOf(turn.evidence);
  if (turn.memory) {
    const memory: Json = { state: turn.memory.state };
    put(memory, 'reason', turn.memory.reason);
    if (turn.memory.items) memory.count = turn.memory.items.length;
    out.memory = memory;
  }
  if (turn.memoryCandidates?.length) {
    out.memoryCandidates = turn.memoryCandidates.map(item => { const entry: Json = { key: item.key, text: item.text, scope: item.scope }; put(entry, 'projectId', item.projectId); put(entry, 'sensitive', item.sensitive); put(entry, 'expiresAt', item.expiresAt); return entry; });
  }
  if (turn.memoryAuto === true) out.memoryAuto = true;
  if (turn.rules) {
    const rules: Json = { app: { version: turn.rules.app.version, chars: turn.rules.app.chars } };
    if (turn.rules.files) rules.files = turn.rules.files.map(file => { const entry: Json = { path: file.path, kind: file.kind }; put(entry, 'label', file.label); put(entry, 'tokens', file.tokens); return entry; });
    put(rules, 'memoryDir', turn.rules.memoryDir);
    out.rules = rules;
  }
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
    return `${head}${head ? ' ' : ''}(경로·주소는 그 컴퓨터에서 확인해 줘)`;
  }
  return out;
}

function docLocOf(loc: DocLocView): Json {
  const source = loc as unknown as Json;
  const out: Json = { kind: loc.kind };
  for (const key of ['page', 'from', 'to', 'sheet', 'range', 'row1', 'row2', 'col1', 'col2']) put(out, key, source[key]);
  return out;
}

function webEvidenceOf(web: WebEvidence): Json {
  const policy: Json = { control: web.policy.control };
  if (web.policy.off === true) policy.off = true;
  if (web.policy.sites) policy.sites = [...web.policy.sites];
  const out: Json = {
    policy,
    searches: web.searches.map(item => { const entry: Json = { i: item.i, q: item.q, status: item.status }; if (item.error) entry.error = scrub(item.error); return entry; }),
    sources: web.sources.map(item => { const entry: Json = { n: item.n, url: item.url, host: item.host }; put(entry, 'title', item.title); if (item.outOfScope) entry.outOfScope = true; return entry; }),
    cited: web.cited.map(item => {
      const entry: Json = { url: item.url, state: item.state };
      if (item.ref) { const ref: Json = { n: item.ref.n }; put(ref, 'turnId', item.ref.turnId); entry.ref = ref; }
      if (item.outOfScope) entry.outOfScope = true;
      return entry;
    }),
  };
  if (web.dropped) out.dropped = { ...web.dropped };
  return out;
}

/** Include evidence even for web-only turns, with an empty sources array. */
export function evidenceOf(evidence: TurnEvidence): Json {
  const out: Json = {
    sources: evidence.sources.map(source => {
      const entry: Json = { n: source.n, name: source.name, kind: source.kind, origin: source.origin };
      for (const key of ['attachmentId', 'projectId', 'sourceId', 'mode', 'included', 'total'] as const) put(entry, key, source[key]);
      if (source.omitted?.length) { entry.omitted = source.omitted.map(scrub); putI18nList(entry, 'omitted', source, 'omitted', source.omitted.length, true); }
      if (source.notes?.length) { entry.notes = source.notes.map(scrub); putI18nList(entry, 'notes', source, 'notes', source.notes.length, true); }
      return entry;
    }),
    cited: evidence.cited.map(item => { const entry: Json = { s: item.s, c: item.c, loc: docLocOf(item.loc) }; put(entry, 'turnId', item.turnId); return entry; }),
    unknown: [...evidence.unknown],
  };
  for (const key of ['citedDropped', 'itemsDropped', 'sourcesDropped'] as const) put(out, key, evidence[key]);
  if (evidence.skipped?.length) {
    out.skipped = evidence.skipped.map(item => {
      const entry: Json = { name: item.name, origin: item.origin, reason: scrub(item.reason) };
      putI18n(entry, 'reason', item, 'reason', true);
      return entry;
    });
  }
  if (evidence.web) out.web = webEvidenceOf(evidence.web);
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

/** Share the project projection for sessions.list and sessions.changed. Convert extra folders from { path } objects to path strings. */
export function projectsOf(projects: RemoteRows['projects']): Json[] {
  return (projects ?? []).map(project => ({ ...project, ...(project.folders ? { folders: project.folders.map(folder => folder.path) } : {}) }));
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
  if (result.kind === 'list-candidates') return result.items.flatMap(item => item.ownerSessionId !== undefined ? [item.ownerSessionId] : []);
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
      usage: { global: result.usage.global, projects: { ...result.usage.projects } }, limits: { item: result.limits.item, scope: result.limits.scope }, autoSave: result.autoSave };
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
  if (result.kind === 'list-candidates') {
    return { ok: true, kind: 'list-candidates', items: result.items.map(item => {
      const entry: Json = { turnId: item.turnId, key: item.key, state: item.state };
      // Omit ID, revision and current text for memory now owned by a hidden session. An ID could expose the text through a move.
      const owned = ownedByHidden('session', item.ownerSessionId, hidden);
      for (const key of ['memoryId', 'rev', 'how', 'undoable', 'blocked', 'autoSkipped', 'shownText', 'edited'] as const) {
        if (!owned || (key !== 'memoryId' && key !== 'rev' && key !== 'shownText' && key !== 'undoable')) put(entry, key, item[key]);
      }
      if (item.removed) entry.removed = true;
      put(entry, 'expired', item.expired);
      return entry;
    }) };
  }
  const out: Json = { ok: true, kind: 'changed' };
  if (result.memory) out.memory = memoryItemOf(result.memory, hidden);
  put(out, 'removedId', result.removedId);
  return out;
}

// ---------------------------------------------------------------------------
// Attention, engines and settings
// ---------------------------------------------------------------------------

/**
 * Filter lists, change events and badges through this function because schedule failures lack a phone attention kind.
 * attentionProblemsOf exposes them separately in problems.
 * Send browser-wait items only to peers advertising browser-approvals. Older phones return tabs via new messages.
 * Use the filtered list length for counts.
 */
export function phoneAttention(items: AttentionItem[], browser = false): AttentionItem[] {
  return items.filter(item => item.kind !== 'schedule' && (browser || item.kind !== 'browser-wait'));
}

/**
 * Project schedule failures excluded by phoneAttention as separate AttentionProblem entries, including rows without sessions.
 * Preserve PC attention order and omit entries missing category fields. An empty array means no problems.
 */
export function attentionProblemsOf(items: AttentionItem[]): Json[] {
  const out: Json[] = [];
  for (const item of items) {
    let branch: Json;
    if (item.kind === 'schedule' && item.scheduleId) branch = { kind: 'schedule', scheduleId: item.scheduleId };
    else continue;
    const problem: Json = { key: item.key, at: item.at, detail: item.detail, sessionTitle: item.sessionTitle, ...branch };
    putI18n(problem, 'detail', item, 'detail');
    put(problem, 'count', item.count);
    out.push(problem);
  }
  return out;
}

/** Only pending app action approvals require distinct attention text for structured and unstructured connections. */
export function attentionDiffers(items: AttentionItem[]): boolean {
  return items.some(item => item.approval?.kind === 'app-action');
}

/**
 * Compact approvals contain only id, attemptId, kind, command, cwd, reason and origin. Preserve app-action kind for structured peers.
 * Fold other app actions and MCP tool approvals into command as before.
 */
export function attentionOf(item: AttentionItem, structured = false, browser = false): Json {
  // Takeover requires browser-approvals. Scrub paths from reasons and omit tab IDs. Send PC text unchanged to supported phones.
  const handoffPc = item.approval?.kind === 'browser-handoff' && !browser;
  const handoffAny = item.approval?.kind === 'browser-handoff';
  // Browser-wait text may contain raw paths in handoff reasons. Scrub source, localized arguments and summary as for Turn.browserWaits.reason.
  const scrubbed = handoffAny || item.kind === 'browser-wait';
  const detail = handoffPc ? `브라우저 넘겨받기 · ${firstLine(scrub(item.approval?.reason ?? item.detail ?? ''), 150)} · 이 컴퓨터의 Lair 앱에서 해 줘` : scrubbed && typeof item.detail === 'string' ? scrub(item.detail) : item.detail;
  const out: Json = { key: item.key, kind: item.kind, sessionId: item.sessionId, sessionTitle: item.sessionTitle, detail, at: item.at,
    summary: cut(`${ATTENTION_KIND[item.kind] ?? item.kind}: ${item.sessionTitle}${detail ? ` · ${firstLine(detail, 120)}` : ''}`) };
  for (const key of ['turnId', 'queueItemId', 'request', 'count', 'approvalId', 'delegationId'] as const) put(out, key, item[key]);
  if (!scrubbed) putI18n(out, 'detail', item, 'detail');
  else if (browser) putI18n(out, 'detail', item, 'detail', true);
  putI18n(out, 'request', item, 'request');
  if (item.approval) {
    const kind = item.approval.kind === 'mcp-tool' || (item.approval.kind === 'app-action' && !structured) ? 'command' : item.approval.kind;
    const approval: Json = { id: item.approval.id, attemptId: item.approval.attemptId, kind, cwd: item.approval.cwd };
    put(approval, 'command', item.approval.command);
    put(approval, 'reason', item.approval.kind === 'browser-handoff' && typeof item.approval.reason === 'string' ? scrub(item.approval.reason) : item.approval.reason);
    put(approval, 'origin', item.approval.origin);
    out.approval = approval;
  }
  if (item.checks) out.checks = { number: item.checks.number, outcome: item.checks.outcome };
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

/** For v1 reads and events, omit engine keys with null default accounts for new chats. */
export function withoutNullAccounts(accounts: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(accounts).filter(([, value]) => value !== null));
}

export interface ScreenSettings { terminal: { shellId?: string; look: string; theme: string; fontSize: number; composer: boolean }; sidebarMode: string }

/**
 * Project only about.update within about, preserving the other fields.
 * Exclude logPath, previousPath, download URLs and signatures. Share the projection across settingsOf and settings.changed.
 */
export function settingsMetaOf(settings: RemoteMeta['settings'], contract = 1): Json {
  const out = clone(settings) as unknown as Json;
  // Only v2 supports null for no default account on new chats. Omit that engine key for v1.
  const defaults = contract < 2 ? out.newChatDefault as { accounts?: Record<string, unknown> } | undefined : undefined;
  if (defaults?.accounts) defaults.accounts = withoutNullAccounts(defaults.accounts);
  // mcp lists connection summaries from remote settings snapshots without commands, addresses, environment, headers or secrets.
  // Include only name and removed for engine login aliases. Scrub path and key patterns from user-supplied names.
  if (settings.engineLogins) {
    const logins: Json = {};
    for (const [engine, item] of Object.entries(settings.engineLogins)) {
      const picked: Json = {};
      if (typeof item?.name === 'string') picked.name = scrub(item.name);
      if (item?.removed === true) picked.removed = true;
      if (item?.creditUse === true) picked.creditUse = true;
      if (Object.keys(picked).length) logins[engine] = picked;
    }
    if (Object.keys(logins).length) out.engineLogins = logins; else delete out.engineLogins;
  }
  const about = out.about as Json | undefined;
  const update = (settings.about as { update?: UpdateStatus } | undefined)?.update;
  if (about && 'update' in about) {
    delete about.update;
    if (update) about.update = updateViewOf(update);
  }
  return out;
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

/** Screen settings reflect values reported by the host window. */
export function settingsOf(settings: RemoteMeta['settings'], screen: ScreenSettings, contract = 1): Json {
  return { ...settingsMetaOf(settings, contract), screen: clone(screen) };
}
