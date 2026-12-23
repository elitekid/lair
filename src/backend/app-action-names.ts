// Note titles and board names for AI app action approval targets.
// Use bound service lookups only when displaying a card. Omit unresolved IDs and empty names while keeping IDs in details.
import { ENGINE_LABELS, type EngineId } from '../shared/contracts';
import { noteTitle } from './store';

export interface AppActionNameProbes {
  noteTitle(id: string): string | undefined;
  boardNames(ids: string[]): Map<string, string>;
  cardBoards(cardIds: string[]): string[];
  scheduleName(id: string): string | undefined;
  project(id: string): { name: string; path: string } | undefined;
  /** Resolve folder paths by scan ID and row IDs, skipping missing rows. */
  workFolders(scanId: string, rowIds: string[]): string[];
  /** Unique folder names to restore by migration run ID. Unknown IDs yield an empty list. */
  undoFolders(runId: string): string[];
  /** Session title by ID, if found. */
  sessionTitle(id: string): string | undefined;
  /** MCP server label by ID, if found. */
  mcpServerLabel(id: string): string | undefined;
  /** Split-pane set name by ID, if found. */
  paneSetName(id: string): string | undefined;
  /** Set names in local outgoing (out) or incoming (in) packages. Return an empty list if unreadable. */
  paneSetPackageNames(packageId: string, side: 'in' | 'out'): string[];
}

/** Maximum folder paths on a migration approval label. */
const WORK_FOLDERS_MAX = 10;

/** Maximum card IDs per lookup. */
const CARD_IDS_MAX = 20;

function text(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

export function actionTargetNames(name: string, args: Record<string, unknown>, probes: AppActionNameProbes): string[] {
  const names: string[] = [];
  if (name === 'notes.note-save' || name === 'notes.note-delete') {
    if (text(args.id)) names.push(probes.noteTitle(args.id) ?? '');
    else if (name === 'notes.note-save' && args.id === null && typeof args.body === 'string') names.push(noteTitle(args.body));
  } else if (name === 'request.schedule-link') {
    if (text(args.id)) names.push(probes.scheduleName(args.id) ?? '');
  } else if (name === 'request.set-session-project') {
    if (typeof args.projectId === 'string') {
      const found = probes.project(args.projectId);
      if (found) names.push(`${found.name} — ${found.path}`);
    }
  } else if (name === 'request.migrate-work-run') {
    if (text(args.id) && Array.isArray(args.rows)) {
      const rowIds: string[] = [];
      for (const row of args.rows) {
        const rowId = (row as { rowId?: unknown } | null)?.rowId;
        if (text(rowId)) rowIds.push(rowId);
      }
      names.push(...probes.workFolders(args.id, rowIds).slice(0, WORK_FOLDERS_MAX));
    }
  } else if (name === 'request.migrate-undo-run') {
    if (text(args.runId)) names.push(...probes.undoFolders(args.runId).slice(0, WORK_FOLDERS_MAX));
  } else if (name === 'request.import-summary-start' || name === 'request.import-summary-decide') {
    if (text(args.sessionId)) names.push(probes.sessionTitle(args.sessionId) ?? '');
    // Show the destination engine so the approver knows which provider receives the text.
    if (text(args.to)) names.push(ENGINE_LABELS[args.to as EngineId] ?? args.to);
  } else if (name === 'request.mcp-login' || name === 'request.secret-store' || name === 'request.mcp-save') {
    // Show the MCP server name as the card target, falling back to its ID.
    let serverId: string | undefined;
    if (name === 'request.mcp-login') serverId = text(args.id) ? args.id : undefined;
    else if (name === 'request.secret-store') serverId = text(args.key) ? args.key.split('/')[0] : undefined;
    else if (args.server !== null && typeof args.server === 'object') { const id = (args.server as { id?: unknown }).id; serverId = text(id) ? id : undefined; }
    if (serverId) names.push(probes.mcpServerLabel(serverId) ?? serverId);
  } else if (name === 'request.transfer-pane-sets-inspect' || name === 'request.transfer-pane-sets') {
    // Show set names from inspection ids or outgoing selection keys (paneSet:<id>, sender names only).
    // Without a selection, use set titles from the packageId preview (create all by default). Look in out for exports and in for imports.
    const ids: unknown[] = Array.isArray(args.ids) ? args.ids : Array.isArray(args.choices) ? args.choices.map(choice => (choice as { key?: unknown } | null)?.key).filter((key): key is string => text(key) && key.startsWith('paneSet:')).map(key => key.slice('paneSet:'.length)) : [];
    if (name === 'request.transfer-pane-sets' && !ids.length && text(args.packageId) && (args.direction === 'send' || args.direction === 'import')) names.push(...probes.paneSetPackageNames(args.packageId, args.direction === 'send' ? 'out' : 'in').slice(0, CARD_IDS_MAX));
    else if (args.direction === 'send') for (const id of ids.slice(0, CARD_IDS_MAX)) if (text(id)) names.push(probes.paneSetName(id) ?? '');
  } else if (name.startsWith('boards.') || name === 'app.board-capture-screen' || name === 'app.board-record' || name === 'app.board-add-image') {
    const boardIds = new Set<string>();
    for (const value of [args.boardId, args.fromBoardId, args.toBoardId]) if (text(value)) boardIds.add(value);
    const cardIds: string[] = [];
    if (name === 'boards.board-save-text' && text(args.cardId)) cardIds.push(args.cardId);
    if (name === 'boards.board-attach' && Array.isArray(args.cardIds)) for (const id of args.cardIds.slice(0, CARD_IDS_MAX)) if (text(id)) cardIds.push(id);
    if (cardIds.length) for (const id of probes.cardBoards(cardIds)) boardIds.add(id);
    if (boardIds.size) {
      const found = probes.boardNames([...boardIds]);
      for (const id of boardIds) names.push(found.get(id) ?? '');
    }
  }
  return [...new Set(names.map(item => item.trim()).filter(item => item))];
}
