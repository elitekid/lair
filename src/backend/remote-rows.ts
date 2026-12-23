// Remote gateway list and single-row reads for opening conversations. Receive required functions via deps without importing the service.
import type { Draft, FolderStatus, Session, SessionFolder } from '../shared/contracts';
import type { ConversationTag } from '../shared/conversation-color';
import type { Project } from '../shared/project';
import { wire, WireError } from '../shared/i18n/wire';
import { buildScheduleMarks, type ScheduleMark, type ScheduleMarkSource } from '../logic/schedule-marks';
import { identifier } from './requests/common';
import { sortedFolders } from './session-folder-order';

/** Narrow service dependencies for list reads. The service defines Row so the backend never imports remote types (backend-no-ui). */
export interface RemoteRowsDeps<Row> {
  /** All conversations in memory. */
  sessions(): Iterable<Session>;
  session(id: string): Session | undefined;
  isTemporary(id: string): boolean;
  /** Use scheduleRequests.views() to compute scheduleMarks as in the desktop sidebar (logic/schedule-marks.ts). */
  scheduleViews(): readonly ScheduleMarkSource[];
  row(session: Session): Row;
  /** Conversation draft for opening a session. */
  draft(sessionId: string): Draft;
  folders(): Iterable<SessionFolder>;
  /** Projects for display from projectsForView. */
  projects(): Project[];
  tags(): ConversationTag[];
  folderStatus(paths: string[]): Record<string, FolderStatus>;
  workspacePath(): string | undefined | null;
  /** Registered project paths. */
  projectPaths(): string[];
}

/** Map session IDs to schedules they represent once per read. Only non-temporary sessions in memory exist for the remote interface. */
function scheduleMarksOf<Row>(deps: Pick<RemoteRowsDeps<Row>, 'scheduleViews' | 'session' | 'isTemporary'>): Map<string, ScheduleMark[]> {
  return buildScheduleMarks(deps.scheduleViews(), id => deps.session(id) !== undefined && !deps.isTemporary(id)).marks;
}

/**
 * Remote gateway reads only. Call exclusively through the direct gateway channel.
 * Given IDs, return only those rows. Otherwise return every row plus conversation folders, projects and folder status. Build one-line previews only here.
 * Include scheduleMarks on every row, defaulting to an empty list. Put deleted or unknown IDs in missing.
 */
export function readRemoteRows<Row extends object>(sessionIds: unknown, deps: Pick<RemoteRowsDeps<Row>, 'sessions' | 'session' | 'isTemporary' | 'scheduleViews' | 'row' | 'folders' | 'projects' | 'tags' | 'folderStatus' | 'workspacePath' | 'projectPaths'>): { rows: (Row & { scheduleMarks: ScheduleMark[] })[]; missing: string[]; folders?: SessionFolder[]; projects?: Project[]; folderStatus?: Record<string, FolderStatus>; tags?: ConversationTag[] } {
  const all = sessionIds === undefined || sessionIds === null;
  if (!all && (!Array.isArray(sessionIds) || sessionIds.length > 1000 || sessionIds.some(id => typeof id !== 'string' || !identifier.test(id)))) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
  const chosen = all
    ? [...deps.sessions()].filter(session => !session.temporary).sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false) || b.updatedAt.localeCompare(a.updatedAt))
    : (sessionIds as string[]).flatMap(id => deps.session(id) ?? []).filter(session => !session.temporary);
  const marks = scheduleMarksOf(deps);
  const rows = chosen.map(session => ({ ...deps.row(session), scheduleMarks: marks.get(session.id) ?? [] }));
  // Treat temporary conversations as unknown remotely.
  const missing = all ? [] : (sessionIds as string[]).filter(id => !deps.session(id) || deps.isTemporary(id));
  if (!all) return structuredClone({ rows, missing });
  const folders = sortedFolders(deps.folders());
  return structuredClone({ rows, missing,
    folders,
    projects: deps.projects(),
    tags: deps.tags(),
    folderStatus: deps.folderStatus([deps.workspacePath() ?? '', ...deps.projectPaths(),
      ...folders.flatMap(folder => folder.path ? [folder.path] : []), ...chosen.map(session => session.projectPath)]) });
}

/**
 * Remote session.open reads view state, row, draft and workspace status together. Missing conversations have a null row.
 * Treat temporary conversations as unknown (state(true) returns an empty view). Include schedule marks as in list reads so mobile merges preserve them.
 */
export function readRemoteOpen<State, Row extends object>(sessionId: unknown, state: (hidden: boolean) => State, deps: Pick<RemoteRowsDeps<Row>, 'session' | 'isTemporary' | 'scheduleViews' | 'row' | 'draft' | 'folderStatus'>): { state: State; row: (Row & { scheduleMarks: ScheduleMark[] }) | null; draft: Draft | null; folderStatus?: FolderStatus } {
  const hidden = typeof sessionId === 'string' && deps.isTemporary(sessionId);
  const view = state(hidden);
  const session = hidden || typeof sessionId !== 'string' ? undefined : deps.session(sessionId);
  if (!session) return { state: view, row: null, draft: null };
  const marks = scheduleMarksOf(deps);
  return { state: view, row: structuredClone({ ...deps.row(session), scheduleMarks: marks.get(session.id) ?? [] }), draft: deps.draft(session.id),
    folderStatus: deps.folderStatus([session.projectPath])[session.projectPath] };
}
