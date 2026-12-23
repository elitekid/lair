// Preserve preview branch order while including the message key, branch code and current stage.
import type { AttentionItem, Project, Session, Turn, WorktreeRecord } from '../shared/contracts';
import { withinPath } from './path-compare';
import type { ROW_PREVIEW_KINDS } from '../shared/schedule-lists';
import { wire, wireKo, type WireKey, type WireText } from '../shared/i18n/wire';
import { displayText, narrationOn, turnDisplay } from '../logic/narration';
import { firstLine } from './requests/common';
import { lastTurn, unreadFacts, type TurnFacts } from './turn-facts';

/** Preview row kind. The mobile contract's ROW_PREVIEW_KINDS is authoritative and generates src/shared/schedule-lists.ts. */
export type RowPreviewKind = (typeof ROW_PREVIEW_KINDS)[number];
export interface RowPreview { preview: string; previewI18n?: WireText; previewKind: RowPreviewKind }

/** For keyed rows, preview contains the Korean value for older mobile clients. Strip trailing ': ' from tool rows with empty arguments. */
function keyed(previewKind: RowPreviewKind, previewI18n: WireText): RowPreview {
  return { preview: wireKo(previewI18n).replace(/: $/, ''), previewI18n, previewKind };
}

/** Active tool kind key. Classify commands by engine-interpreted action. Other activities have no key. */
function toolKey(item: NonNullable<Turn['activity']>[number]): WireKey | undefined {
  if (item.kind === 'command') return item.action === 'read' ? 'wireWork.rowPreview.read' : item.action === 'search' ? 'wireWork.rowPreview.search' : item.action === 'list' ? 'wireWork.rowPreview.list' : 'wireWork.rowPreview.command';
  if (item.kind === 'file-change') return 'wireWork.rowPreview.fileChange';
  if (item.kind === 'web-search') return 'wireWork.rowPreview.webSearch';
  if (item.kind === 'image') return 'wireWork.rowPreview.image';
  if (item.kind === 'tool') return 'wireWork.rowPreview.tool';
  return undefined;
}

/** Prioritize approval, subtasks, active tools, progress text, then answering. Search tools backwards to the first match. */
function runningPreview(turn: Turn): RowPreview {
  let earliest: NonNullable<Turn['approvals']>[number] | undefined;
  for (const item of turn.approvals ?? []) if (item.status === 'pending' && (!earliest || item.createdAt < earliest.createdAt)) earliest = item;
  if (earliest) return earliest.kind === 'question' ? keyed('question', wire('wireWork.rowPreview.question')) : keyed('approval', wire('wireWork.rowPreview.approval'));
  const activity = turn.activity ?? [];
  let agents = 0;
  let lastAgent: (typeof activity)[number] | undefined;
  for (const item of activity) if (item.kind === 'agent' && item.status === 'running') { agents += 1; lastAgent = item; }
  if (lastAgent) {
    const title = firstLine(lastAgent.title, 60);
    // Pass app-generated title keys such as delegation preparation directly. For multiple items send only a count to avoid nesting keys.
    if (lastAgent.titleI18n) return agents === 1 ? { preview: title, previewI18n: lastAgent.titleI18n, previewKind: 'sub' } : keyed('sub', wire('wireWork.rowPreview.subCount', { n: agents }));
    return agents === 1 ? keyed('sub', wire('wireWork.rowPreview.subOne', { title })) : keyed('sub', wire('wireWork.rowPreview.subMany', { n: agents, title }));
  }
  for (let index = activity.length - 1; index >= 0; index -= 1) {
    const item = activity[index];
    if (item.status !== 'running') continue;
    const key = toolKey(item);
    if (!key) continue;
    // Reuse app-generated title keys such as command preparation before input. Put only raw engine titles (commands or paths) in detail.
    if (item.titleI18n) return { preview: firstLine(item.title, 60), previewI18n: item.titleI18n, previewKind: 'tool' };
    return keyed('tool', { key, args: { detail: firstLine(item.title, 60) } });
  }
  const progress = firstLine(turn.progress, 120);
  if (progress) return { preview: progress, ...(turn.progressI18n ? { previewI18n: turn.progressI18n } : {}), previewKind: 'progress' };
  return keyed('working', wire('wireWork.rowPreview.working'));
}

/** Previews of conversations whose turns are not in memory. The totals are replaced whenever the turns are read or change. */
const previews = new WeakMap<TurnFacts, RowPreview>();

/** Whether the preview is ready without reading a turn. */
export function hasPreview(session: Session): boolean {
  const facts = unreadFacts(session);
  return !facts || previews.has(facts);
}

/**
 * One-line list preview for mobile clients.
 * Use the last answer's first line, the current stage before an answer (approval, subtask, active tool or progress), or the error on failure. previewKind identifies the branch and previewI18n carries the wire key.
 * Hide incoming delimiters in streaming answers like the UI. Engine terminal conversations use the last prompt's first line.
 */
export function previewOf(session: Session, attention: AttentionItem[]): RowPreview {
  const facts = unreadFacts(session);
  const known = facts && previews.get(facts);
  if (known) return known;
  const turn = lastTurn(session);
  const preview = turnPreview(session, turn, attention);
  // Still unread: only the last turn was taken from a pack.
  if (facts && turn && unreadFacts(session) === facts) previews.set(facts, preview);
  return preview;
}

function turnPreview(session: Session, turn: Turn | undefined, attention: AttentionItem[]): RowPreview {
  if (!turn) return { preview: session.terminal?.lastPrompt ? firstLine(session.terminal.lastPrompt, 120) : '', previewKind: 'prompt' };
  // Later delimiters cannot affect the first line of completed plain text. Still apply redaction and length limits.
  if (turn.status === 'completed' && turn.reply && !narrationOn(turn)) {
    const end = turn.reply.indexOf('\n');
    const line = end < 0 ? turn.reply : turn.reply.slice(0, end);
    if (/^[가-힣a-zA-Z0-9]/.test(line) && !/[<>`~]/.test(line)) {
      return { preview: firstLine(line, 120), previewKind: 'reply' };
    }
  }
  const streaming = turn.status === 'running' || turn.status === 'stopping' || turn.status === 'waiting-approval';
  const reply = firstLine(displayText(turnDisplay(turn, streaming)).split('\n').filter(line => !/^\s*(`{3,}|~{3,})/.test(line)).join('\n'), 120);
  if (turn.status === 'waiting-approval') return attention.some(item => item.kind === 'question') ? keyed('question', wire('wireWork.rowPreview.question')) : keyed('approval', wire('wireWork.rowPreview.approval'));
  if (turn.status === 'failed') {
    const error = firstLine(turn.error, 120);
    return error ? { preview: error, previewKind: 'failed' } : keyed('failed', wire('wireWork.rowPreview.failed'));
  }
  if (reply) return { preview: reply, previewKind: 'reply' };
  if (turn.status === 'running') return runningPreview(turn);
  if (turn.status === 'stopping') return keyed('stopping', wire('wireWork.rowPreview.stopping'));
  if (turn.status === 'interrupted') return keyed('interrupted', wire('wireWork.rowPreview.interrupted'));
  if (turn.status === 'unknown') return keyed('unknown', wire('wireWork.rowPreview.unknown'));
  return { preview: '', previewKind: 'reply' };
}

/**
 * Resolve the source project ID for mobile SessionRow.worktree using desktop sidebar worktreeOrigin rules.
 * Prefer the record's projectId, then the deepest registered project containing the record's or conversation's sourceRoot. Return null on no match and undefined for non-worktree conversations.
 */
function worktreeOriginOf(session: Session, record: Pick<WorktreeRecord, 'projectId' | 'sourceRoot'> | undefined, projects: ReadonlyMap<string, Project>): string | null | undefined {
  if (!session.worktreeId) return undefined;
  if (record?.projectId && projects.has(record.projectId)) return record.projectId; // Project IDs key the registered project map, allowing direct lookup without copying.
  const root = record?.sourceRoot; // The summary gets sourceRoot from this record too, so both are absent without it.
  let best: Project | undefined;
  if (root) for (const project of projects.values()) if (withinPath(project.path, root) && (!best || project.path.length > best.path.length)) best = project;
  return best?.id ?? null;
}

/** Remote row fields include a one-line preview, browser tab awaiting return (SessionRow.browserWait) and worktreeOriginProjectId. Use only precomputed attention, worktree records and registered projects. */
export function remoteRowTail(session: Session, attention: AttentionItem[], record?: Pick<WorktreeRecord, 'projectId' | 'sourceRoot'>, projects: ReadonlyMap<string, Project> = new Map()): RowPreview & { browserWait?: true; worktreeOriginProjectId?: string | null } {
  const origin = worktreeOriginOf(session, record, projects);
  return { ...(attention.some(item => item.kind === 'browser-wait') ? { browserWait: true as const } : {}), ...(origin !== undefined ? { worktreeOriginProjectId: origin } : {}), ...previewOf(session, attention) };
}
