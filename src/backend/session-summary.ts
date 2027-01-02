// Session summary logic from service.ts summaryOf.
import type { WireText } from '../shared/i18n/wire';
import type { ApprovalMode, AttentionItem, Session, SessionSummary } from '../shared/contracts';
import { canSummarizeConversation } from './requests/conversation-summary';
import type { AppliedAutoCompact } from './context-cap';
import { hasOpenQuestion, progressParentTurn } from './sub-sessions';
import { turnCount, unreadFacts } from './turn-facts';
import { delegationsOf, queueOf } from './live-copies';

/** Precomputed service values. Never read service or settings directly here. */
export interface SummaryParts {
  /** this.effectiveApproval(session) for the next turn (session-approval.ts) */
  approval: ApprovalMode;
  /** this.lockedFields(session) */
  locked: { lockedReason: string | undefined; lockedReasonI18n?: WireText };
  /** session.temporary && this.ending.has(session.id) */
  ending: boolean;
  /** this.worktrees.get(session.worktreeId)?.sourceRoot when session.worktreeId exists */
  sourceRoot: string | undefined;
  /** Whether session.parent exists and this.sessions.has(session.parent.sessionId) */
  parentLive: boolean;
  /** this.subSessionDeps.isRunning(session.id) indicates an active turn for openQuestion */
  running: boolean;
  /** Compaction threshold after project and global inheritance, fitted to the current model. */
  autoCompact: AppliedAutoCompact;
}

// Map order breaks ties. Fall back to standard stable sorting for additions, deletions, reordering or multiple changed rows.
const orders = new WeakMap<Map<string, Session>, {
  inputs: { id: string; pinned: boolean; at: string }[]; indices: number[];
}>();

export function sortedSessions(sessions: Map<string, Session>, hideTemporary: boolean): Session[] {
  const rows = [...sessions.values()];
  const last = orders.get(sessions);
  let reset = last?.inputs.length !== rows.length;
  let moved = -1;
  if (last && !reset) {
    for (let i = 0; i < rows.length; i++) {
      const prev = last.inputs[i], row = rows[i];
      if (prev.id !== row.id) { reset = true; break; }
      if (prev.at === row.updatedAt && prev.pinned === Boolean(row.pinned)) continue;
      if (moved >= 0) { reset = true; break; }
      moved = i;
    }
  }
  const compare = (a: number, b: number) => Number(rows[b].pinned ?? false) - Number(rows[a].pinned ?? false)
    || rows[b].updatedAt.localeCompare(rows[a].updatedAt) || a - b;
  const input = (row: Session) => ({ id: row.id, pinned: Boolean(row.pinned), at: row.updatedAt });
  const order = !last || reset ? { inputs: rows.map(input), indices: rows.map((_, i) => i).sort(compare) } : last;
  if (order !== last) orders.set(sessions, order);
  else if (moved >= 0) {
    const { indices } = order;
    indices.splice(indices.indexOf(moved), 1);
    let lo = 0, hi = indices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compare(indices[mid], moved) < 0) lo = mid + 1;
      else hi = mid;
    }
    indices.splice(lo, 0, moved);
    order.inputs[moved] = input(rows[moved]);
  }
  const sorted = order.indices.map(i => rows[i]);
  return hideTemporary ? sorted.filter(row => !row.temporary) : sorted;
}

/** Share immutable rows until transport cloning only in delta responses. Preserve normal response cloning boundaries. */
export function snapshotRows(sorted: Session[], summary: (session: Session) => SessionSummary, reuse: boolean): SessionSummary[] {
  const rows = sorted.map(summary);
  return reuse ? rows : structuredClone(rows);
}

// Modification times miss parent deletion and locking. Compare primitive values just before assembly.
// Clone rows containing mutable objects or requiring separate checks without reusing them.
const summaries = new WeakMap<Session, { inputs: unknown[]; row: SessionSummary }>();

/** Session list row shared by full state and remote gateway listings. */
export function sessionSummary(session: Session, attention: AttentionItem[], canDeleteWithSchedule: (session: Session) => boolean, parts: SummaryParts, reuse = false): SessionSummary {
  const queue = queueOf(session) ?? [];
  // Count directory waits as automatically queued since the app wakes and starts them.
  const queued = queue.filter(item => item.state !== 'held').length;
  const held = queue.length - queued;
  const facts = unreadFacts(session);
  const last = facts ? facts.last : session.turns.at(-1);
  const status = last?.status ?? 'idle';
  const parentTurnId = parts.parentLive ? progressParentTurn(session) : undefined;
  let outcome: AttentionItem | undefined;
  for (const item of attention) {
    if (item.kind !== 'result' && item.kind !== 'failed' && item.kind !== 'unknown') continue;
    if (!outcome || Date.parse(item.at) > Date.parse(outcome.at)) outcome = item;
  }
  // Earliest active start by direct ISO string comparison. Exclude turns awaiting human approval.
  const earlier = (current: string | undefined, at: string) => (current === undefined || at < current ? at : current);
  let workingSince = status === 'running' || status === 'stopping' ? session.turns.at(-1)?.createdAt : undefined;
  let compacting = false;
  let summarizing = false;
  for (const item of session.compactions ?? []) {
    if (item.status !== 'running') continue;
    compacting = true;
    if (item.kind === 'summary') summarizing = true;
    workingSince = earlier(workingSince, item.createdAt);
  }
  let delegating = 0;
  let delegatingCommands = 0;
  for (const item of delegationsOf(session) ?? []) {
    if (item.status !== 'running') continue;
    delegating += 1;
    if (item.mode === 'command') delegatingCommands += 1;
    workingSince = earlier(workingSince, item.createdAt);
  }
  const unread = Boolean(outcome);
  const asking = attention.some(item => item.kind === 'question');
  const openQuestion = (facts ? facts.asks > 0 : hasOpenQuestion(session.turns.at(-1))) && !parts.running;
  const inputs = reuse && !session.branch && !session.scheduled ? [
    session.id, session.title, session.temporary, session.settingsAssistant, parts.ending, session.pinned, session.folderId,
    session.projectId, session.tagId, session.noFolder, session.projectPath, session.engine, session.model, session.createdAt, session.updatedAt,
    status, parts.approval, parts.locked.lockedReason, parts.locked.lockedReasonI18n?.key, session.chatFolder?.made, session.chatFolder?.path, session.worktreeId, parts.sourceRoot,
    unread, outcome?.at, outcome?.kind, attention.length, asking, session.parent?.sessionId, parts.parentLive, parentTurnId, parentTurnId && last?.id, session.autoCompactTokens,
    parts.autoCompact.tokens, parts.autoCompact.over?.tokens, parts.autoCompact.over?.max, openQuestion, session.approvalOverride, turnCount(session),
    queued, held, compacting, summarizing, workingSince, delegating,
    delegatingCommands, session.importedFrom?.source, session.terminal?.state, session.terminal?.started, session.terminal?.doneAt,
  ] : null;
  if (inputs) {
    const prior = summaries.get(session);
    if (prior && inputs.every((v, i) => v === prior.inputs[i])) return prior.row;
  }
  const row: SessionSummary = { id: session.id, title: session.title, ...(session.temporary ? { temporary: true as const } : {}), ...(session.settingsAssistant ? { settingsAssistant: true as const } : {}), ...(session.temporary && parts.ending ? { ending: true as const } : {}), pinned: session.pinned ?? false, folderId: session.folderId,
    // Use stored project membership without inferring it from paths.
    ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
    ...(session.tagId ? { tagId: session.tagId } : {}),
    ...(session.noFolder ? { noFolder: true as const } : {}),
    projectPath: session.projectPath, engine: session.engine ?? 'codex', model: session.model, createdAt: session.createdAt, updatedAt: session.updatedAt,
    ...(canSummarizeConversation(session) ? { canSummarizeConversation: true as const } : {}),
    status, approval: parts.approval, ...parts.locked,
    // Group worktree sessions with the original project.
    ...(session.chatFolder?.made && session.chatFolder.path && session.chatFolder.path === session.projectPath ? { chatFolderPath: session.chatFolder.path } : {}),
    ...(session.worktreeId ? { worktreeId: session.worktreeId, ...(parts.sourceRoot !== undefined ? { sourceRoot: parts.sourceRoot } : {}) } : {}),
    // Keep conflict copies unread so opening them sends a read receipt and clears the attention item.
    ...(unread ? { unread: true } : {}),
    ...(outcome ? { unreadOutcome: { at: outcome.at, answerOnly: outcome.kind === 'result' && attention.length === 1 } } : {}),
    ...(asking ? { asking: true } : {}),
    ...(session.branch ? { branch: session.branch } : {}),
    ...(session.parent && parts.parentLive ? { parentId: session.parent.sessionId } : {}),
    ...(parentTurnId ? { parentTurnId, childTurnId: last?.id } : {}),
    ...(session.autoCompactTokens !== undefined ? { autoCompactTokens: session.autoCompactTokens } : {}),
    effectiveAutoCompactTokens: parts.autoCompact.tokens,
    ...(parts.autoCompact.over ? { autoCompactOver: parts.autoCompact.over } : {}),
    ...(openQuestion ? { openQuestion: true as const } : {}),
    ...(session.scheduled ? { scheduled: { scheduleId: session.scheduled.scheduleId, name: session.scheduled.name, ...(canDeleteWithSchedule(session) ? { onlyScheduled: true as const } : {}) } } : {}),
    ...(session.approvalOverride ? { approvalOverride: session.approvalOverride } : {}),
    ...(queued ? { queued } : {}), ...(held ? { held } : {}), ...(compacting ? { compacting: true } : {}), ...(summarizing ? { summarizing: true } : {}),
    ...(workingSince !== undefined ? { workingSince } : {}),
    ...(delegating ? { delegating } : {}), ...(delegatingCommands ? { delegatingCommands } : {}), ...(session.importedFrom?.source === 'lair' ? { fromLair: true as const } : {}),
    ...(session.terminal ? { terminal: { state: session.terminal.state, started: session.terminal.started, doneAt: session.terminal.doneAt } } : {}) };
  if (!reuse) return row;
  if (!inputs) return structuredClone(row);
  if (row.unreadOutcome) Object.freeze(row.unreadOutcome);
  if (row.terminal) Object.freeze(row.terminal);
  // Its arguments are the ones already written into lockedReason, which is compared above.
  if (row.lockedReasonI18n) { Object.freeze(row.lockedReasonI18n.args); Object.freeze(row.lockedReasonI18n); }
  summaries.set(session, { inputs, row: Object.freeze(row) });
  return row;
}
