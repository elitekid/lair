// Move large completed delegation texts out of the header into delegation_texts and read them back.
// Access tables only through supplied functions without a service object or SessionStore.
import type { Delegation, DelegationActivity, Session } from '../shared/contracts';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import { wire, WireError } from '../shared/i18n/wire';
import { writeApplyWaiting } from './delegation-write';
import { delegationPathAbsolute } from './reply-paths';
import { deliveryPending } from './run-record';
import { redactProviderKeys, redactProviderKeysDeep } from './provider-accounts';
import { identifier } from './requests/common';
import type { DelegationTextRecord } from './store';

/** Storage operations (SessionStore.putDelegationTexts and readDelegationText). Writes may throw. */
export interface DelegationTextTable {
  put(sessionId: string, items: Array<{ delegationId: string; record?: DelegationTextRecord; task?: string }>): void;
  read(sessionId: string, delegationId: string): DelegationTextRecord | undefined;
  /** Full archived instructions from delegation_tasks, or undefined if the row is missing. */
  readTask(sessionId: string, delegationId: string): string | undefined;
}

/** Header preview length matches UI snapshot truncation. Move longer instructions to the table in full. */
export const TASK_PREVIEW_CHARS = 300;

/** State for selecting texts to move. The caller builds runningTurnIds once for all active turns. */
export interface ArchiveContext {
  table: DelegationTextTable;
  temporary: boolean;
  storageError: boolean;
  runningDelegationIds: ReadonlySet<string>;
  runningTurnIds: ReadonlySet<string>;
  now: string;
}

/** Currently running turn IDs excluding exceptTurnId, which is just finishing. */
export function runningTurnIdSet(active: Iterable<{ turnId?: string }>, exceptTurnId?: string): Set<string> {
  const ids = new Set<string>();
  for (const run of active) if (run.turnId && run.turnId !== exceptTurnId) ids.add(run.turnId);
  return ids;
}

/** Current delegation IDs per session. Storage removes all other rows via pruneDelegationRecords. */
export function keepDelegationIds(sessions: Iterable<Session>): Map<string, Set<string>> {
  return new Map([...sessions].map(session => [session.id, new Set((session.delegations ?? []).map(item => item.id))] as const));
}

/** Texts eligible to move, or undefined if none. Ignore empty strings. */
function movableTexts(item: Delegation): DelegationTextRecord | undefined {
  const out: DelegationTextRecord = {};
  if (item.result) out.result = item.result;
  if (item.partialResult) out.partialResult = item.partialResult;
  if (item.activity?.length) out.activity = item.activity;
  for (const attempt of item.write?.attempts ?? []) {
    if (!attempt.reply && !attempt.partialReply) continue;
    (out.attempts ??= {})[attempt.id] = { ...(attempt.reply ? { reply: attempt.reply } : {}), ...(attempt.partialReply ? { partialReply: attempt.partialReply } : {}) };
  }
  return out.result || out.partialResult || out.activity || out.attempts ? out : undefined;
}

/** Can this delegation's texts be moved? */
function movable(item: Delegation, context: ArchiveContext): boolean {
  if (item.status === 'running' || item.status === 'unknown' || deliveryPending(item) || item.mainApply?.state === 'scheduled') return false;
  if (context.runningDelegationIds.has(item.id)) return false;
  for (const turnId of [item.deliveredTurnId, item.correctionDeliveredTurnId]) if (turnId && context.runningTurnIds.has(turnId)) return false;
  return true;
}

/**
 * Insert a session's completed texts in one batch. Only after success remove them from memory and set markers. If insertion throws, change nothing and return false.
 * The caller saves the header. Return true if anything changed.
 */
export function archiveDelegations(session: Session, context: ArchiveContext): boolean {
  if (context.temporary || context.storageError || !session.delegations?.length) return false;
  const picked: Array<{ item: Delegation; texts?: DelegationTextRecord; task?: string }> = [];
  for (const item of session.delegations) {
    if (!movable(item, context)) continue;
    const texts = movableTexts(item);
    // An archived task already holds a preview. Never store that preview again.
    const task = !item.archived?.task && item.task.length > TASK_PREVIEW_CHARS ? item.task : undefined;
    if (texts || task !== undefined) picked.push({ item, ...(texts ? { texts } : {}), ...(task !== undefined ? { task } : {}) });
  }
  if (!picked.length) return false;
  try {
    // Merge new text into archived values before overwriting so INSERT OR REPLACE preserves existing text.
    // When moving only instructions, skip both reads and writes to delegation_texts.
    context.table.put(session.id, picked.map(({ item, texts, task }) => {
      if (!texts) return { delegationId: item.id, ...(task !== undefined ? { task } : {}) };
      const before = item.archived ? context.table.read(session.id, item.id) : undefined;
      if (!before) return { delegationId: item.id, record: texts, ...(task !== undefined ? { task } : {}) };
      // Merge each candidate field by field to preserve its other fields.
      const attempts = { ...before.attempts };
      for (const [id, saved] of Object.entries(texts.attempts ?? {})) attempts[id] = { ...attempts[id], ...saved };
      return { delegationId: item.id, record: { ...before, ...texts, ...(Object.keys(attempts).length ? { attempts } : {}) }, ...(task !== undefined ? { task } : {}) };
    }));
  } catch { return false; }
  for (const { item, texts, task } of picked) {
    item.archived = { at: context.now, ...(texts?.result || item.archived?.result ? { result: true as const } : {}), ...(texts?.partialResult || item.archived?.partialResult ? { partialResult: true as const } : {}),
      ...(texts?.activity || item.archived?.activity ? { activity: true as const } : {}), ...(task !== undefined || item.archived?.task ? { task: true as const } : {}) };
    if (task !== undefined) item.task = task.slice(0, TASK_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, '');
    delete item.result;
    delete item.partialResult;
    delete item.activity;
    for (const attempt of item.write?.attempts ?? []) { delete attempt.reply; delete attempt.partialReply; }
  }
  return true;
}

/** View copy with restored texts and a missing archive flag. Return inline header texts unchanged. */
export function viewDelegation(table: DelegationTextTable, sessionId: string, item: Delegation): { item: Delegation; missing: boolean } {
  const archived = item.archived;
  if (!archived) return { item, missing: false };
  // If full instructions are missing, retain the task preview and flag the missing row.
  const task = archived.task ? table.readTask(sessionId, item.id) : undefined;
  const taskMissing = Boolean(archived.task && task === undefined);
  // Skip the text row for instruction-only archives without result or other text markers.
  if (!archived.result && !archived.partialResult && !archived.activity && !item.write) return { item: task !== undefined ? { ...item, task } : item, missing: taskMissing };
  const row = table.read(sessionId, item.id);
  if (!row) return { item: task !== undefined ? { ...item, task } : item, missing: Boolean(archived.result || archived.partialResult) || taskMissing };
  const view: Delegation = { ...item, ...(task !== undefined ? { task } : {}) };
  if (view.result === undefined && row.result !== undefined) view.result = row.result;
  if (view.partialResult === undefined && row.partialResult !== undefined) view.partialResult = row.partialResult;
  if (view.activity === undefined && row.activity !== undefined) view.activity = row.activity;
  if (item.write && row.attempts) {
    view.write = { ...item.write, attempts: item.write.attempts.map(attempt => {
      const saved = row.attempts?.[attempt.id];
      return saved ? { ...attempt, ...(attempt.reply === undefined && saved.reply !== undefined ? { reply: saved.reply } : {}),
        ...(attempt.partialReply === undefined && saved.partialReply !== undefined ? { partialReply: saved.partialReply } : {}) } : attempt;
    }) };
  }
  // Flag missing text even with a row if a marked field could not be restored because its type was invalid.
  return { item: view, missing: taskMissing || Boolean((archived.result && view.result === undefined) || (archived.partialResult && view.partialResult === undefined)) };
}

/**
 * Mask linked account keys in outgoing command delegation copies across command, instructions, description, result, partial reply and activity. Preserve originals for retry and recovery.
 * Return the same object for other delegations or when no keys need masking. Detail reads, delegation tools, phone details and parent deliveries all use this path.
 */
export function redactedCommandItem(item: Delegation): Delegation {
  if (item.mode !== 'command') return item;
  const picked = { directory: item.directory, command: item.command, task: item.task, description: item.description, result: item.result, partialResult: item.partialResult, activity: item.activity,
    error: item.error, errorI18n: item.errorI18n, unknownReason: item.unknownReason, outputFileError: item.outputFileError, outputFileErrorI18n: item.outputFileErrorI18n, resultFileError: item.resultFileError };
  const clean = redactProviderKeysDeep(picked);
  const changed = Object.entries(clean).filter(([name, value]) => value !== picked[name as keyof typeof picked]);
  return changed.length ? { ...item, ...Object.fromEntries(changed) } : item;
}

/** Resolve replyPath only for delegations matching the turn ID in this session. Restore archived text and check against it and the delegation working directory. */
export function delegationReplyPath(table: DelegationTextTable, session: Session, delegationId: unknown, turnId: string, value: unknown): string {
  if (typeof delegationId !== 'string' || !identifier.test(delegationId)) throw new WireError(wire('wireWork.delegation.recordNotFound'));
  const head = session.delegations?.find(entry => entry.id === delegationId && entry.turnId === turnId);
  if (!head) throw new WireError(wire('wireWork.delegation.recordNotFound'));
  return delegationPathAbsolute(viewDelegation(table, session.id, head).item, value);
}

/** Full instructions. Read archived instructions from the table and return undefined for a missing row without falling back to the preview. */
export function archivedTask(table: DelegationTextTable, sessionId: string, item: Delegation): string | undefined {
  return item.archived?.task ? table.readTask(sessionId, item.id) : item.task;
}

/**
 * Prepare delegation and result text for delivery. If archived text is missing, put the engine message in both result (completed) and partial reply (otherwise).
 * For incomplete delegations delivery reads the partial reply field and ignores the result argument (src/shared/delivery-text.ts).
 */
export function deliveryView(view: { item: Delegation; missing: boolean }, language: InstructionLanguage): { item: Delegation; result: string } {
  if (!view.missing) return { item: view.item, result: view.item.result ?? '' };
  const note = engineText(ENGINE_TEXT.delivery, language).resultMissing;
  return { item: view.item.archived?.partialResult ? { ...view.item, partialResult: note } : view.item, result: view.item.archived?.result ? note : view.item.result ?? '' };
}

/** Progress and pending approval lookups shared by UI snapshots (session-record-view) and phone detail snapshots. */
export interface DelegationViewLookups {
  progress: (delegationId: string) => Delegation['progress'];
  pendingApproval: (delegationId: string) => Delegation['pendingApproval'];
}

/** Destructure out large texts and shallow-copy the remaining detail fields without structuredClone. */
function detailOf(source: Delegation, lookups: DelegationViewLookups): Omit<Delegation, 'task'> {
  // Also mask command delegation keys in folder and error fields on the outgoing phone copy. Preserve actual records.
  const item = redactedCommandItem(source);
  const { result: _result, partialResult: _partial, activity: _activity, runs: _runs, archived, task: _task, ...rest } = item;
  const out: Omit<Delegation, 'task'> = { ...rest, ...(item.result !== undefined || archived?.result || rest.hasResult ? { hasResult: true } : {}) };
  const live = item.status === 'running' ? lookups.progress(item.id) : undefined;
  if (live) out.progress = live;
  const waiting = lookups.pendingApproval(item.id);
  if (waiting) out.pendingApproval = { id: waiting.id, command: redactProviderKeys(waiting.command), cwd: redactProviderKeys(waiting.cwd), reason: redactProviderKeys(waiting.reason), at: waiting.at };
  if (writeApplyWaiting(item)) out.applyWaiting = true;
  return out;
}

/**
 * Full delegation instructions and results, including native subagents with native: IDs. partialResult holds raw partial text and missing flags unavailable archived text.
 * Include delegation only for detail requests from remote phones. Shallow-copy details excluding result, partialResult, activity, runs, archived and task.
 * Attach in-memory pending approvals and progress as in session-record-view slimDelegations. Omit delegation for desktop, web and native reads.
 */
export function readDelegationBody(sessions: ReadonlyMap<string, Session>, table: DelegationTextTable, languageOfReader: (session: Session) => InstructionLanguage,
  sessionId: unknown, delegationId: unknown, detail?: DelegationViewLookups): { task: string; result: string; partialResult?: string; activity?: DelegationActivity[]; missing?: true; delegation?: Omit<Delegation, 'task'> } {
  // Native subagent IDs use native:<turn ID>:<child session ID>. Search only that turn because later turns can reuse the child.
  const native = typeof delegationId === 'string' ? /^native:([^:]+):([^:]+)$/.exec(delegationId) : null;
  if (native && typeof sessionId === 'string' && identifier.test(sessionId) && identifier.test(native[1]) && identifier.test(native[2])) {
    const agent = sessions.get(sessionId)?.turns.find(turn => turn.id === native[1])?.nativeAgents?.find(entry => entry.id === native[2]);
    if (!agent) throw new WireError(wire('wireWork.delegation.recordNotFound'));
    return { task: agent.task ?? '', result: agent.result ?? '' };
  }
  // Accept partial IDs of at least eight characters only when unique in this session. Treat ambiguous matches as missing.
  const prefix = typeof delegationId === 'string' && !identifier.test(delegationId) && /^[a-f\d-]{8,35}$/i.test(delegationId);
  if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof delegationId !== 'string' || (!prefix && !identifier.test(delegationId))) {
    throw new WireError(wire('wireWork.delegation.readTargetInvalid'));
  }
  const found = sessions.get(sessionId);
  const matches = prefix ? (found?.delegations ?? []).filter(entry => entry.id.toLowerCase().startsWith(delegationId.toLowerCase())) : [];
  const head = prefix ? (matches.length === 1 ? matches[0] : undefined) : found?.delegations?.find(entry => entry.id === delegationId);
  if (!found || !head) throw new WireError(wire('wireWork.delegation.recordNotFound'));
  const viewed = viewDelegation(table, sessionId, head);
  const item = redactedCommandItem(viewed.item);
  const missing = viewed.missing;
  const extra = { ...(item.partialResult ? { partialResult: item.partialResult } : {}), ...(item.activity?.length ? { activity: item.activity } : {}), ...(missing ? { missing: true as const } : {}),
    ...(detail ? { delegation: detailOf(viewed.item, detail) } : {}) };
  // Incomplete delegations lack a result. Return any partial reply marked incomplete.
  if (item.result === undefined && item.status !== 'completed' && item.partialResult) {
    return { task: item.task, result: engineText(ENGINE_TEXT.delivery, languageOfReader(found)).partialBody(item.partialResult), ...extra };
  }
  return { task: item.task, result: item.result ?? '', ...extra };
}
