import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BoardCard, Note } from '../../shared/contracts';
import { BOARD_MAX_CARDS } from '../../shared/contracts';
import type { TransferApplyResult, TransferChanges, TransferChoice, TransferPreviewItem, TransferRequest, TransferSelection } from '../../shared/requests/transfer';
import type { AppRequestHandlers } from '../requests/types';
import type { LocalKind } from '../store-transfer';
import { directory, exportFolderPackage, exportPackage, exportSkillsPackage, isLegacyThemeTransfer, MAX_BYTES, openPackage, packagePath, safeId } from './package';
import { applyFolder, planFolder, restoreFolderFile, type FolderUndoRecord } from './folder';
import { applyMcp, collectMcp, previewMcp, type TransferMcpDeps } from './mcp';
import { previewFolderPackage, previewPackage, previewSkillsPackage, type TransferStore } from './preview';
import { applySkills, listSkillCandidates, planSkills, type TransferSkillDeps } from './skills';
import { applyPaneSets, checkPaneSetsUndo, collectPaneSets, undoPaneSets, type PaneSetAccess } from './pane-sets';
import { applySessions, collectSessions, transferSessionDeps, undoSessions, type TransferSessionDeps, type TransferSessionInputs } from './sessions';
import { transferError, transferUndoBlockedError } from './i18n';
import { BOARD_UNDO_KEEP_MS } from '../board-retention';
export { sweepTransferPackages } from './package';

/** For approval cards only, read set names from local pane set packages (out for sending, in for receiving). Return an empty list on open failure. */
export function transferPaneSetNames(root: string, packageId: string, side: 'in' | 'out'): string[] {
  try {
    const pkg = openPackage(root, packageId, side);
    try { return (pkg.manifest.paneSets ?? []).map(set => set.name); } finally { pkg.close(); }
  } catch { return []; }
}
export { transferExtras } from './extras';
export type TransferKind = TransferRequest['kind'];

function cardDirectory(root: string, id: string): string {
  const path = join(directory(root, 'boards'), safeId(id));
  if (existsSync(path) && (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())) throw new Error('transfer-invalid-directory');
  return path;
}
/** Group changed notes, boards and sessions into receiver UI notifications. Notify the board list once and group cards by board. */
function changeLog(store: TransferStore) {
  const notes = new Set<string>();
  const cards = new Map<string, string[]>();
  const sessions = new Set<string>();
  let list = false;
  return {
    note: (id: string) => { notes.add(id); },
    board: () => { list = true; },
    card: (boardId: string, id: string) => { cards.set(boardId, [...cards.get(boardId) ?? [], id]); },
    session: (id: string) => { sessions.add(id); },
    result: (): TransferChanges => ({
      notes: [...notes].flatMap(id => { const note = store.readNote(id); if (!note) return []; const { body: _body, ...summary } = note; return [summary]; }),
      boards: [...(list ? [{ boardId: null, revision: 0 }] : []), ...[...cards].map(([boardId, cardIds]) => ({ boardId, revision: 0, cardIds }))],
      ...(sessions.size ? { sessions: [...sessions] } : {}),
    }),
  };
}
type OpenedPackage = ReturnType<typeof openPackage>;
/** Reuse and close an open package to read its header only once. */
async function apply(store: TransferStore, pkg: OpenedPackage, request: Extract<TransferRequest, { kind: 'transfer-apply' }>, language: string, sessions?: TransferSessionDeps, paneSets?: PaneSetAccess): Promise<TransferApplyResult> {
  try {
    if (sessions?.restore && (pkg.manifest.kind === 'sessions' || pkg.manifest.kind === 'pane-sets')) {
      const choices = new Map(request.choices.map(entry => [entry.key, entry.choice]));
      for (const item of previewPackage(store, pkg.manifest, request.packageId, pkg.size, language, undefined, sessions, paneSets).items) {
        if (item.itemKind === 'session' && item.existing && (choices.get(item.key) ?? item.defaultChoice) === 'append') await sessions.restore(item.existing.id);
      }
    }
    await pkg.stage(); // Stop yielding here. Recompute the preview and finish import synchronously.
    const shown = previewPackage(store, pkg.manifest, request.packageId, pkg.size, language, undefined, sessions, paneSets);
    const preview = request.boardTarget === undefined ? shown : previewPackage(store, pkg.manifest, request.packageId, pkg.size, language, request.boardTarget, sessions, paneSets);
    const selected = new Map(request.choices.map(entry => [entry.key, entry.choice]));
    if (selected.size !== request.choices.length || [...selected].some(([key, choice]) => !preview.items.some(item => item.key === key
      && (item.choices.includes(choice) || (item.choices.length > 1 && choice === 'copy' && shown.items.some(original => original.key === key && original.choices.includes(choice))))))) throw new Error('transfer-invalid-choice');
    const log = changeLog(store);
    const result: TransferApplyResult = { packageId: request.packageId, changes: { notes: [], boards: [] }, counts: { create: 0, copy: 0, skip: 0, overwrite: 0, append: 0 }, items: [], undoId: null };
    const undoId = randomUUID();
    if (pkg.manifest.kind === 'sessions' || pkg.manifest.kind === 'pane-sets') {
      if (!sessions) throw new Error('transfer-unsupported');
      const input = { store, deps: sessions, manifest: pkg.manifest, extract: pkg.extract, items: preview.items, selected, undoId, result,
        projectTarget: request.projectTarget ?? preview.projectTargets?.defaultTarget ?? 'none', changed: (id: string) => log.session(id) };
      if (pkg.manifest.kind === 'sessions') applySessions(input);
      else if (paneSets) applyPaneSets({ ...input, paneSets });
      else throw new Error('transfer-unsupported');
      rmSync(packagePath(store.directory, 'in', request.packageId));
      result.changes = log.result();
      return result;
    }
    const board = pkg.manifest.boards?.[0];
    let target = request.boardTarget ?? preview.boardTargets?.defaultTarget ?? 'new';
    let skipBoard = false;
    let copiedBoard = false;
    const now = Date.now();
    const origin = (kind: LocalKind, id: string, sourceId: string, updatedAt: number) => ({
      local_kind: kind, local_id: id, source_computer: pkg.manifest.source.computerId, source_id: sourceId,
      source_updated_at: updatedAt, sent_at: pkg.manifest.source.sentAt, received_at: now,
    });
    for (const item of preview.items) {
      const implicit: TransferChoice = copiedBoard && item.itemKind === 'card' && item.choices.length > 1
        ? (item.choices.includes('create') ? 'create' : 'copy') : item.defaultChoice;
      const choice: TransferChoice = skipBoard ? 'skip' : selected.get(item.key) ?? implicit;
      if (choice === 'skip') {
        if (item.itemKind === 'board' && target === 'new') skipBoard = true;
        result.counts.skip++;
        result.items.push({ key: item.key, choice, localId: null });
        continue;
      }
      const sourceId = item.key.slice(item.key.indexOf(':') + 1);
      const localId = choice === 'overwrite' ? item.existing?.id : randomUUID();
      let stage: string | undefined;
      let destination: string | undefined;
      let backup: string | undefined;
      let installed = false;
      let moved = false;
      let backedUp = false;
      try {
        if (!localId) throw new Error('transfer-missing-target');
        if (item.itemKind === 'note') {
          const source = pkg.manifest.notes!.find(note => note.sourceId === sourceId)!;
          const note: Note = { id: localId, title: choice === 'copy' ? item.copyTitle : source.title, body: source.body,
            createdAt: source.createdAt, updatedAt: now, revision: 1, size: source.body.length };
          store.transfer.receiveNote(note, origin('note', localId, sourceId, source.updatedAt), undoId, choice === 'overwrite');
          log.note(localId);
        } else if (item.itemKind === 'board') {
          if (request.boardTarget && request.boardTarget !== 'new' && choice !== 'overwrite') {
            target = request.boardTarget;
            copiedBoard = choice === 'copy';
            result.counts[choice]++;
            result.items.push({ key: item.key, choice, localId: target });
            continue;
          }
          store.transfer.receiveBoard(choice === 'copy' ? item.copyTitle : board!.name, origin('board', localId, sourceId, item.updatedAt), undoId, choice === 'overwrite');
          log.board();
          target = localId;
          copiedBoard = choice !== 'overwrite';
        } else {
          const source = board!.cards.find(card => card.sourceId === sourceId)!;
          if (target === 'new') { target = store.boardCreate(randomUUID(), board!.name, now).id; log.board(); }
          const targetBoard = store.boardGet(target);
          if (!targetBoard || (choice !== 'overwrite' && targetBoard.cardCount >= BOARD_MAX_CARDS)) throw new Error('limit');
          if (choice === 'overwrite' && store.boardCardsByIds([localId])[0]?.boardId !== target) throw new Error('transfer-missing-target');
          const root = directory(directory(store.directory, 'transfer'), 'staging');
          stage = directory(root, randomUUID());
          for (const file of source.files) pkg.extract(file, join(stage, basename(file)));
          if (source.kind === 'image' && !existsSync(join(stage, `${source.version}-original.png`))) throw new Error('missing-file');
          if (source.kind === 'video' && (!source.clip || !existsSync(join(stage, `${source.version}-clip.${source.clip.mime === 'video/mp4' ? 'mp4' : 'webm'}`)))) throw new Error('missing-file');
          destination = cardDirectory(store.directory, localId);
          // Commit recovery rows before moving files to preserve links between original rows and files across interruptions.
          if (choice === 'overwrite') {
            store.transfer.backup(undoId, 'card', localId, now);
            backedUp = true;
          }
          if (choice === 'overwrite' && existsSync(destination)) {
            backup = join(directory(directory(directory(store.directory, 'transfer'), 'undo'), undoId), localId);
            renameSync(destination, backup);
            moved = true;
          }
          renameSync(stage, destination);
          installed = true;
          const card: BoardCard = { ...source, id: localId, boardId: target, rev: 1, createdAt: now, updatedAt: now };
          store.transfer.receiveCard(card, origin('card', localId, sourceId, source.updatedAt), choice === 'overwrite');
          log.card(target, localId);
        }
        if (choice === 'overwrite') result.undoId = undoId;
        result.counts[choice]++;
        result.items.push({ key: item.key, choice, localId });
      } catch (error) {
        if (installed && destination) rmSync(destination, { recursive: true, force: true });
        if (moved && backup && destination) renameSync(backup, destination);
        if (stage) rmSync(stage, { recursive: true, force: true });
        if (backedUp && localId) store.transfer.deleteUndoItem(undoId, 'card', localId);
        if (item.itemKind === 'board') skipBoard = true;
        const code = error instanceof Error ? error.message : '';
        result.items.push({ key: item.key, choice, localId: null, errorCode: code === 'hash-mismatch' || code === 'missing-file' || code === 'limit' ? code : 'write-failed' });
      }
    }
    rmSync(packagePath(store.directory, 'in', request.packageId));
    result.changes = log.result();
    return result;
  } finally { pkg.close(); }
}

function undo(store: TransferStore, undoId: string, sessions?: TransferSessionDeps, paneSets?: PaneSetAccess): { restored: number; restoredSets: number; restoredSessions: number; changes: TransferChanges } {
  safeId(undoId);
  const log = changeLog(store);
  let restored = 0;
  let restoredSets = 0;
  let restoredSessions = 0;
  const rows = store.transfer.undoRows(undoId);
  const sessionRows = rows.filter(item => item.local_kind === 'session' || item.local_kind === 'turn');
  const paneSetRows = rows.filter(item => item.local_kind === 'pane-set');
  if (sessionRows.length || paneSetRows.length) {
    if (!sessions || (paneSetRows.length && !paneSets)) throw new Error('transfer-unsupported');
    // Preserve sets if session undo fails its initial checks. Validate all sessions before making changes.
    if (paneSets) checkPaneSetsUndo(paneSets, paneSetRows);
    if (sessionRows.length) { const done = undoSessions(store, sessions, undoId, sessionRows, id => log.session(id)); restored += done.restored; restoredSessions = done.sessions; }
    if (paneSetRows.length && paneSets) restoredSets = undoPaneSets(store, paneSets, undoId, paneSetRows);
    restored += restoredSets;
  }
  for (const item of rows) {
    if (item.local_kind === 'session' || item.local_kind === 'turn' || item.local_kind === 'pane-set') continue;
    let destination: string | undefined;
    let backup: string | undefined;
    let displaced: string | undefined;
    let moved = false;
    let boardId: string | undefined;
    if (item.local_kind === 'card') {
      destination = cardDirectory(store.directory, item.local_id);
      backup = join(directory(directory(directory(store.directory, 'transfer'), 'undo'), undoId), safeId(item.local_id));
      if (existsSync(backup) && (!lstatSync(backup).isDirectory() || lstatSync(backup).isSymbolicLink())) throw new Error('transfer-invalid-directory');
      const before = JSON.parse(item.record) as { row: { kind: string; board_id: string } };
      boardId = before.row.board_id;
      if (!store.boardGet(before.row.board_id) || (before.row.kind !== 'text' && !existsSync(backup))) throw new Error('missing-file');
      if (existsSync(destination)) {
        displaced = join(directory(directory(store.directory, 'transfer'), 'staging'), randomUUID());
        renameSync(destination, displaced);
      }
    }
    try {
      if (backup && destination && existsSync(backup)) {
        renameSync(backup, destination);
        moved = true;
      }
      store.transfer.restore(item, Date.now());
    } catch (error) {
      if (moved && destination && backup) renameSync(destination, backup);
      if (displaced && destination) renameSync(displaced, destination);
      throw error;
    }
    if (displaced) rmSync(displaced, { recursive: true, force: true });
    if (item.local_kind === 'note') log.note(item.local_id);
    else if (item.local_kind === 'board') log.board();
    else if (boardId) log.card(boardId, item.local_id);
    restored++;
  }
  return { restored, restoredSets, restoredSessions, changes: log.result() };
}

/** Import folders asynchronously. Revalidate destination and choices as in assessment and back up files in the undo directory before overwriting. */
async function applyFolderPackage(store: TransferStore, workRoot: string, pkg: OpenedPackage, request: Extract<TransferRequest, { kind: 'transfer-apply' }>, language: string): Promise<TransferApplyResult> {
  try {
    const input = { workRoot, target: request.target, computerName: pkg.manifest.source.computerName, language };
    const plan = await planFolder(pkg.manifest, input);
    if (plan.target.problem) throw new Error('transfer-invalid-target');
    const selected = new Map(request.choices.map(entry => [entry.key, entry.choice]));
    const allowed = new Map(plan.items.map(item => [item.preview.key, item.preview.choices]));
    if (selected.size !== request.choices.length || [...selected].some(([key, choice]) => !allowed.get(key)?.includes(choice))) throw new Error('transfer-invalid-choice');
    const undoId = randomUUID();
    const now = Date.now();
    const done = await applyFolder(pkg.manifest, plan, selected, { ...input, packageFile: pkg.file, blobStart: pkg.blobStart,
      undoDirectory: () => directory(directory(directory(store.directory, 'transfer'), 'undo'), undoId),
      backup: (index, record) => store.transfer.backupFile(undoId, index, JSON.stringify(record), now),
      unbackup: index => store.transfer.deleteFileUndo(undoId, index) });
    rmSync(packagePath(store.directory, 'in', request.packageId));
    return { packageId: request.packageId, changes: { notes: [], boards: [] }, counts: done.counts, items: done.items, undoId: done.overwritten ? undoId : null };
  } finally { pkg.close(); }
}
/** Restore overwritten files and retain newly created ones. */
async function undoFolderFiles(store: TransferStore, workRootOf: () => string, undoId: string): Promise<number> {
  safeId(undoId);
  const rows = store.transfer.undoFileRows(undoId);
  if (!rows.length) return 0;
  const workRoot = workRootOf();
  const undoDirectory = directory(directory(directory(store.directory, 'transfer'), 'undo'), undoId);
  let restored = 0;
  for (const row of rows) {
    await restoreFolderFile(workRoot, undoDirectory, JSON.parse(row.record) as FolderUndoRecord);
    store.transfer.deleteFileUndo(undoId, row.local_id);
    restored++;
  }
  return restored;
}

/** For skills and MCP accept only preview rows and choices allowed for each row. Throw on invalid input. */
function chosenFrom(request: Extract<TransferRequest, { kind: 'transfer-apply' }>, items: readonly TransferPreviewItem[]): Map<string, TransferChoice> {
  const selected = new Map(request.choices.map(entry => [entry.key, entry.choice]));
  if (selected.size !== request.choices.length || [...selected].some(([key, choice]) => !items.some(item => item.key === key && item.choices.includes(choice)))) throw new Error('transfer-invalid-choice');
  return selected;
}

/** Reassess skills and validate choices asynchronously, extract under <transfer in>/stage, verify hashes and register through the existing path. No overwrite or undo. */
async function applySkillsPackage(store: TransferStore, pkg: OpenedPackage, request: Extract<TransferRequest, { kind: 'transfer-apply' }>, deps: TransferSkillDeps | undefined): Promise<TransferApplyResult> {
  try {
    if (!deps) throw new Error('transfer-unsupported');
    const plan = await planSkills(deps, pkg.manifest, MAX_BYTES);
    const selected = chosenFrom(request, plan.map(item => item.preview));
    const done = await applySkills({ manifest: pkg.manifest, plan, selected, packageFile: pkg.file, blobStart: pkg.blobStart, deps, limitBytes: MAX_BYTES,
      stageRoot: () => directory(directory(directory(store.directory, 'transfer'), 'in'), 'stage') });
    rmSync(packagePath(store.directory, 'in', request.packageId));
    return { packageId: request.packageId, changes: { notes: [], boards: [] }, counts: done.counts, items: done.items, undoId: null };
  } finally { pkg.close(); }
}

/** Reassess MCP choices and save disabled servers without values. No overwrite or undo. */
function applyMcpPackage(store: TransferStore, pkg: OpenedPackage, request: Extract<TransferRequest, { kind: 'transfer-apply' }>, language: string, deps: TransferMcpDeps | undefined): TransferApplyResult {
  try {
    if (!deps) throw new Error('transfer-unsupported');
    const items = previewMcp(deps, pkg.manifest, language);
    const done = applyMcp({ manifest: pkg.manifest, items, selected: chosenFrom(request, items), deps });
    rmSync(packagePath(store.directory, 'in', request.packageId));
    return { packageId: request.packageId, changes: { notes: [], boards: [] }, counts: done.counts, items: done.items, undoId: null };
  } finally { pkg.close(); }
}

/**
 * Narrow service inputs for session copies via transferSessionDeps in sessions.ts. Reject session packages without inputs.
 * extras supplies TransferSkillDeps and TransferMcpDeps from skills.ts and mcp.ts. Reject corresponding packages when missing.
 */
export function createTransferRequests(store: TransferStore, language: () => string, inputs?: TransferSessionInputs & { paneSets: PaneSetAccess }, extras?: { skills?: TransferSkillDeps; mcp?: TransferMcpDeps }): AppRequestHandlers<TransferKind> {
  const skillDeps = (): TransferSkillDeps => { if (!extras?.skills) throw new Error('transfer-unsupported'); return extras.skills; };
  const sessions: TransferSessionDeps | undefined = inputs && transferSessionDeps(inputs);
  const paneSets: PaneSetAccess | undefined = inputs?.paneSets;
  /** Folder transfers require an app working root. guard converts missing roots to transfer errors. */
  const workRoot = (): string => { const root = inputs?.workRoot() ?? null; if (!root) throw new Error('transfer-no-work-root'); return root; };
  async function guard<T>(run: () => T | Promise<T>): Promise<T> {
    try {
      for (const id of store.transfer.expiredUndo(Date.now() - BOARD_UNDO_KEEP_MS)) {
        const root = directory(directory(directory(store.directory, 'transfer'), 'undo'), safeId(id));
        rmSync(root, { recursive: true, force: true });
        store.transfer.deleteUndo(id);
      }
      return await run();
    } catch (error) {
      if (error instanceof Error && error.message === 'transfer-undo-blocked') throw transferUndoBlockedError(language());
      // An archived conversation could not be read or brought back. The user can do something about that reason.
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && code.startsWith('archive-')) throw error;
      throw transferError(language());
    }
  }
  // Track folder package cancellation by exportId → AbortController. Remove in finally on success or failure.
  const exporting = new Map<string, AbortController>();
  const exportFolder = async (selection: Extract<TransferSelection, { kind: 'folder' }>) => {
    const id = selection.exportId;
    const controller = new AbortController();
    if (id) exporting.set(id, controller);
    try { return await exportFolderPackage(store, selection, workRoot(), controller.signal); }
    finally { if (id && exporting.get(id) === controller) exporting.delete(id); }
  };
  return {
    // Run reads outside guard because it deletes old undo records.
    'transfer-skill-candidates': async request => {
      try { return await listSkillCandidates(skillDeps(), request.query); }
      catch { throw transferError(language()); }
    },
    'transfer-export': request => guard(() => {
      if (request.selection.kind === 'themes') throw new Error('transfer-unsupported');
      return request.selection.kind === 'folder' ? exportFolder(request.selection)
        : request.selection.kind === 'skills' ? exportSkillsPackage(store, request.selection, skillDeps())
        : exportPackage(store, request.selection, sessions && (selection => collectSessions(store, sessions, selection)), extras?.mcp && (selection => collectMcp(extras.mcp!, selection)),
          sessions && paneSets && (selection => collectPaneSets(store, sessions, paneSets, selection)));
    }),
    'transfer-export-cancel': request => guard(() => { exporting.get(request.exportId)?.abort(); return null; }),
    'transfer-inspect': request => guard(() => {
      const pkg = openPackage(store.directory, request.packageId);
      if (pkg.manifest.kind === 'themes') { pkg.close(); throw new Error('transfer-unsupported'); }
      if (pkg.manifest.kind === 'folder') return previewFolderPackage(pkg.manifest, request.packageId, pkg.size, language(), workRoot(), request.target).finally(() => pkg.close());
      if (pkg.manifest.kind === 'skills') {
        try { return previewSkillsPackage(pkg.manifest, request.packageId, pkg.size, MAX_BYTES, skillDeps()).finally(() => pkg.close()); }
        catch (error) { pkg.close(); throw error; }
      }
      try { return previewPackage(store, pkg.manifest, request.packageId, pkg.size, language(), undefined, sessions, paneSets, extras?.mcp); }
      finally { pkg.close(); }
    }),
    // Open once to inspect the package kind and pass it on for the recipient to close. Folders also require the destination working root.
    'transfer-apply': request => guard(() => {
      const pkg = openPackage(store.directory, request.packageId);
      if (pkg.manifest.kind === 'themes') { pkg.close(); throw new Error('transfer-unsupported'); }
      if (pkg.manifest.kind === 'skills') return applySkillsPackage(store, pkg, request, extras?.skills);
      if (pkg.manifest.kind === 'mcp') return applyMcpPackage(store, pkg, request, language(), extras?.mcp);
      if (pkg.manifest.kind !== 'folder') return apply(store, pkg, request, language(), sessions, paneSets);
      let root: string;
      try { root = workRoot(); } catch (error) { pkg.close(); throw error; }
      return applyFolderPackage(store, root, pkg, request, language());
    }),
    'transfer-discard': request => guard(async () => {
      const path = packagePath(store.directory, request.side, request.packageId);
      if (await isLegacyThemeTransfer(path)) throw new Error('transfer-unsupported');
      rmSync(path, { force: true });
      return null;
    }),
    'transfer-undo': request => guard(async () => {
      const rows = store.transfer.undoRows(safeId(request.undoId)).filter(row => row.local_kind === 'session' || row.local_kind === 'turn');
      for (const id of new Set(rows.map(row => row.local_id.split('/')[0]))) if (sessions?.session(id)) await sessions.restore?.(id);
      const files = await undoFolderFiles(store, workRoot, request.undoId);
      const rest = undo(store, request.undoId, sessions, paneSets);
      return { restored: rest.restored + files, restoredSets: rest.restoredSets, restoredSessions: rest.restoredSessions, changes: rest.changes };
    }),
  };
}
