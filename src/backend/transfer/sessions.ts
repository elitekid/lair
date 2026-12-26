// Collect, preview, import and undo session packages.
// Inject only TransferSessionDeps. package.ts handles package structure and blobs, and schema.ts validates shape.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AppRequest, Session, Snapshot, Turn } from '../../shared/contracts';
import type { Delegation } from '../../shared/delegation-types';
import type { Project } from '../../shared/project';
import type { SessionFolder } from '../../shared/requests/projects';
import {
  CONVERSATION_COLORS, CONVERSATION_HEX_PATTERN, CONVERSATION_LEGACY_COLORS, CONVERSATION_TAG_NAME_MAX, DEFAULT_CONVERSATION_COLOR,
  type ConversationColor, type ConversationTag,
} from '../../shared/conversation-color';
import type {
  TransferApplyResult, TransferAttachmentFile, TransferChoice, TransferDelegationText, TransferPreviewItem, TransferProjectTargets, TransferSelection,
} from '../../shared/requests/transfer';
import type { TransferManifest, TransferSession } from '../../shared/requests/transfer-package';
import { createConversationTagRequests, type ConversationTagDraft } from '../requests/conversation-tags';
import type { SessionStore } from '../store';
import type { Origin, UndoRow } from '../store-transfer';
import { copyOnDisk } from '../path-compare';
import { screenWorkOf } from '../sub-sessions';
import { directory, safeId, type CollectedSessions } from './package';
import { ID, plainFileName, transferFileName } from './schema';
import { copyTitle } from './i18n';
import { transferDelegation, transferTurn } from './records';

type CreateSessionRequest = Extract<AppRequest, { kind: 'create-session' }>;
export type SessionTransferStore = Pick<SessionStore, 'directory' | 'transfer' | 'withDetails' | 'readDelegationText' | 'readDelegationTask' | 'putDelegationTexts'>;

/** Service dependencies for session transfers assembled by transferSessionDeps. */
export interface TransferSessionDeps {
  /** In-memory session or undefined if absent. */
  session(id: string): Session | undefined;
  /** Sessions locked against changes by active or pending turns, running delegations, queued work or similar activity. */
  busy(id: string): boolean;
  /** Whether a result of the session still waits to be saved. Deletion is refused while it does. */
  unsaved(id: string): boolean;
  /** Whether the receiver trusts the working root. Otherwise new session imports return write-failed with an advance preview warning. */
  trusted(): boolean;
  /** Map parent IDs to nontemporary children referencing them. Scan sessions once per call. */
  childIndex(): ReadonlyMap<string, readonly Session[]>;
  /** Use createSessionFrom validation and default organizational folder selection. seed populates fields before saving. */
  createSession(request: CreateSessionRequest, seed: (session: Session) => void): Session;
  /** Save edits to an existing session, update the in-memory list and notify listeners. */
  commitSession(id: string, mutate: (next: Session) => void): void;
  /** Service session deletion path. */
  removeSession(id: string): void;
  projects(): Project[];
  /** App working root or null if unset. */
  workRoot(): string | null;
  /** Find a tag ID by trimmed case-insensitive name or create one and return its ID. */
  tagIdFor(name: string, color: ConversationColor): string | undefined;
  tagOf(id: string): ConversationTag | undefined;
  /** Matching organizational folder ID or undefined without creating a folder. */
  folderIdByName(name: string): string | undefined;
  folderNameOf(id: string): string | undefined;
  /** Where the copy of an attachment lies while its conversation is archived. */
  copyPath?(sessionId: string, attachmentId: string, name: string): string | undefined;
  /** Bring an archived conversation back before its turns change. */
  restore?(sessionId: string): Promise<void>;
}

/** Service values and functions used to build TransferSessionDeps. */
export interface TransferSessionInputs {
  sessions: ReadonlyMap<string, Session>;
  folders: ReadonlyMap<string, SessionFolder>;
  projects: ReadonlyMap<string, Project>;
  workRoot: () => string | null;
  tags: () => readonly ConversationTag[];
  commitSettings: (edit: (draft: ConversationTagDraft) => void) => void;
  busy: (id: string) => boolean;
  unsaved: (id: string) => boolean;
  trusted: () => boolean;
  create: (request: CreateSessionRequest, seed: (session: Session) => void) => Session;
  commit: (id: string, mutate: (next: Session) => void) => void;
  remove: (id: string) => void;
  changed: () => void;
  snapshot: () => Snapshot;
  copyPath?: TransferSessionDeps['copyPath'];
  restore?: TransferSessionDeps['restore'];
}

export function transferSessionDeps(input: TransferSessionInputs): TransferSessionDeps {
  const nameKey = (name: string) => name.trim().toLowerCase();
  const tagByName = (name: string) => input.tags().find(tag => typeof tag.name === 'string' && nameKey(tag.name) === nameKey(name));
  return {
    session: id => input.sessions.get(id),
    busy: input.busy,
    unsaved: input.unsaved,
    trusted: input.trusted,
    childIndex() {
      const index = new Map<string, Session[]>();
      for (const session of input.sessions.values()) {
        if (!session.parent || session.temporary) continue;
        const siblings = index.get(session.parent.sessionId);
        if (siblings) siblings.push(session);
        else index.set(session.parent.sessionId, [session]);
      }
      return index;
    },
    createSession: input.create,
    commitSession: input.commit,
    removeSession: input.remove,
    projects: () => [...input.projects.values()],
    workRoot: input.workRoot,
    tagIdFor(name, color) {
      const found = tagByName(name);
      if (found) return found.id;
      // Apply session tag count and duplicate-name checks. Return only the new ID without attaching the tag.
      createConversationTagRequests({ tags: input.tags, commitSettings: input.commitSettings, session: () => undefined, saveHead: () => undefined,
        changed: input.changed, snapshot: input.snapshot }).createTag(name, color);
      return tagByName(name)?.id;
    },
    tagOf: id => input.tags().find(tag => tag.id === id),
    folderIdByName: name => [...input.folders.values()].find(folder => folder.name === name)?.id,
    folderNameOf: id => input.folders.get(id)?.name,
    copyPath: input.copyPath, restore: input.restore,
  };
}

const FINISHED = new Set<Turn['status']>(['completed', 'failed', 'interrupted', 'unknown']);
const time = (iso: string): number => Math.max(0, Date.parse(iso) || 0);
const iso = (ms: number): string => { const date = new Date(ms); return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString(); };

/** Stable receiver ID for each local session and source ID pair so appended turns can reference previously imported turns and delegations. */
function derivedId(localSessionId: string, kind: 'turn' | 'delegation', sourceId: string): string {
  const hex = createHash('sha256').update(`lair-transfer\0${kind}\0${localSessionId}\0${sourceId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Collect selected sessions and children when withChildren is set. Include only headers for locked sessions such as active ones so previews show exclusions. */
export function collectSessions(store: SessionTransferStore, deps: TransferSessionDeps, selection: Extract<TransferSelection, { kind: 'sessions' }>): CollectedSessions {
  const picked = new Map<string, Session>();
  const allChildren = selection.withChildren ? deps.childIndex() : undefined;
  const visit = (id: string): void => {
    if (picked.has(id)) return;
    const session = deps.session(safeId(id));
    if (!session || session.temporary) throw new Error('transfer-missing-session');
    picked.set(id, session);
    for (const child of allChildren?.get(id) ?? []) visit(child.id);
  };
  for (const id of selection.ids) visit(id);
  // Place parents first for creation on the receiver. Build a parent-to-child index once for selected sessions.
  const pickedChildren = new Map<string, Session[]>();
  for (const session of picked.values()) {
    if (!session.parent) continue;
    const siblings = pickedChildren.get(session.parent.sessionId);
    if (siblings) siblings.push(session);
    else pickedChildren.set(session.parent.sessionId, [session]);
  }
  const ordered: Session[] = [];
  const placed = new Set<string>();
  const place = (session: Session): void => {
    if (placed.has(session.id)) return;
    placed.add(session.id);
    ordered.push(session);
    for (const child of pickedChildren.get(session.id) ?? []) place(child);
  };
  for (const session of picked.values()) if (!session.parent || !picked.has(session.parent.sessionId)) place(session);
  for (const session of picked.values()) place(session);
  const at = new Map(ordered.map((session, index) => [session.id, index]));
  const projects = deps.projects();
  const files: CollectedSessions['files'] = [];
  const fileNames = new Set<string>();
  const sessions = ordered.map((session, index): TransferSession => {
    const parentAt = session.parent ? at.get(session.parent.sessionId) : undefined;
    const tag = session.tagId ? deps.tagOf(session.tagId) : undefined;
    const folderName = session.folderId ? deps.folderNameOf(session.folderId) : undefined;
    const projectName = session.projectId ? projects.find(project => project.id === session.projectId)?.name : undefined;
    const head: TransferSession = {
      sourceId: session.id, ...(session.parent && parentAt !== undefined && parentAt < index ? { parentSourceId: session.parent.sessionId, ...(session.parent.role ? { parentRole: session.parent.role } : {}) } : {}),
      title: session.title, ...(session.customTitle ? { customTitle: true } : {}),
      ...(tag?.name ? { tag: { name: tag.name, color: tag.color } } : {}),
      ...(folderName !== undefined ? { folderName } : {}), ...(projectName !== undefined ? { projectName } : {}), projectPath: session.projectPath,
      ...(session.noFolder ? { noFolder: true as const } : {}),
      ...(session.engine ? { engine: session.engine } : {}), model: session.model, ...(session.effort !== undefined ? { effort: session.effort } : {}),
      createdAt: time(session.createdAt), updatedAt: time(session.updatedAt),
      turns: [], delegations: [], delegationTexts: [], attachments: [],
    };
    if (deps.busy(session.id)) { head.excluded = 'running'; return head; }
    const full = store.withDetails(session);
    head.turns = full.turns.filter(turn => FINISHED.has(turn.status)).map(transferTurn);
    if (!head.turns.length) head.excluded = 'empty';
    const turnIds = new Set(head.turns.map(turn => turn.id));
    head.delegations = (full.delegations ?? []).filter(item => item.status !== 'running' && turnIds.has(item.turnId)).map(transferDelegation);
    head.delegationTexts = head.delegations.flatMap((item): TransferDelegationText[] => {
      const saved = store.readDelegationText(session.id, item.id);
      const task = store.readDelegationTask(session.id, item.id);
      if (saved?.result === undefined && saved?.partialResult === undefined && task === undefined) return [];
      return [{ delegationId: item.id, ...(saved?.result !== undefined ? { result: saved.result } : {}),
        ...(saved?.partialResult !== undefined ? { partialResult: saved.partialResult } : {}), ...(task !== undefined ? { task } : {}) }];
    });
    // Include physical files only for app-managed copies. Keep reference attachments as path text in turns.
    // Downgrade missing or mismatched copies to references. The receiver rejects packages containing copies without files.
    // Preview has no warning field for this downgrade.
    const nameOf = new Map<string, string>();
    for (const turn of head.turns) for (const attachment of turn.attachments ?? []) {
      if (attachment.mode !== 'copy') continue;
      // Sanitize local-only names containing characters such as ?, * or : for other operating systems. Read files using original names.
      const sent = transferFileName(attachment.name);
      const name = `${session.id}/${attachment.id}/${sent}`;
      const stored = copyOnDisk(attachment.name);
      const path = deps.copyPath?.(session.id, attachment.id, stored) ?? join(store.directory, 'attachments', session.id, attachment.id, stored);
      if (!ID.test(session.id) || !ID.test(attachment.id) || !plainFileName(sent) || attachment.name.length > 255 || attachment.name.includes('/')
        || (nameOf.get(attachment.id) ?? sent) !== sent || (!fileNames.has(name) && !existsSync(path))) {
        attachment.mode = 'reference';
        continue;
      }
      if (!fileNames.has(name)) {
        fileNames.add(name);
        files.push({ name, path });
      }
      attachment.name = sent;
      nameOf.set(attachment.id, sent);
      head.attachments.push({ turnId: turn.id, attachmentId: attachment.id, blob: name });
    }
    return head;
  });
  return { sessions, files };
}

/** Remaining sessions imported from the same source. */
function localOf(store: SessionTransferStore, deps: TransferSessionDeps, computer: string, sourceId: string): { origin: Origin; session: Session } | undefined {
  for (const origin of store.transfer.origins('session', computer, sourceId)) {
    const session = deps.session(origin.local_id);
    if (session && !session.temporary) return { origin, session };
  }
  return undefined;
}
/** Source turns still missing from the receiver's local session. */
function unreceived(store: SessionTransferStore, computer: string, source: TransferSession, local: Session): Turn[] {
  const received = store.transfer.receivedTurns(computer, source.sourceId, local.id);
  const present = new Set(local.turns.map(turn => turn.id));
  return source.turns.filter(turn => !received.has(turn.id) && !present.has(derivedId(local.id, 'turn', turn.id)));
}

export function previewSessions(store: SessionTransferStore, deps: TransferSessionDeps, manifest: TransferManifest, language: string): { items: TransferPreviewItem[]; projectTargets: TransferProjectTargets } {
  const computer = manifest.source.computerId;
  const blobBytes = new Map(manifest.blobs.map(blob => [blob.name, blob.bytes]));
  const items = (manifest.sessions ?? []).map((source): TransferPreviewItem => {
    const files = new Set(source.attachments.map(entry => entry.blob));
    const bytes = [...files].reduce((sum, name) => sum + (blobBytes.get(name) ?? 0), 0) + Buffer.byteLength(JSON.stringify(source.turns));
    const base = { key: `session:${source.sourceId}`, itemKind: 'session' as const, bytes, turnCount: source.turns.length,
      ...(source.parentSourceId !== undefined ? { parentKey: `session:${source.parentSourceId}` } : {}), updatedAt: source.updatedAt,
      copyTitle: copyTitle(source.title, manifest.source.computerName, language) };
    if (!source.turns.length) return { ...base, title: source.title, ...(source.excluded !== undefined ? { excluded: source.excluded } : {}), state: 'new', defaultChoice: 'skip', choices: ['skip'] };
    const local = localOf(store, deps, computer, source.sourceId);
    if (!local) return { ...base, title: source.title, state: 'new', defaultChoice: 'create', choices: ['create', 'skip'] };
    const newTurnCount = unreceived(store, computer, source, local.session).length;
    return { ...base, title: source.title, newTurnCount, state: local.origin.source_updated_at === source.updatedAt ? 'received' : 'received-changed',
      defaultChoice: newTurnCount > 0 ? 'append' : 'skip', choices: ['append', 'copy', 'skip'],
      existing: { id: local.session.id, title: local.session.title, updatedAt: time(local.session.updatedAt) } };
  });
  const first = manifest.sessions?.[0];
  const sourceProject = first?.projectName;
  const projects = deps.projects();
  const match = sourceProject === undefined ? undefined : projects.find(project => project.name === sourceProject);
  return { items, projectTargets: { options: projects.map(project => ({ id: project.id, name: project.name, path: project.path })), defaultTarget: match?.id ?? 'none',
    ...(sourceProject !== undefined ? { sourceProjectName: sourceProject } : {}), sourcePath: first?.projectPath ?? '' } };
}

export interface SessionApplyInput {
  store: SessionTransferStore;
  deps: TransferSessionDeps;
  manifest: TransferManifest;
  extract(name: string, destination: string): void;
  items: readonly TransferPreviewItem[];
  selected: ReadonlyMap<string, TransferChoice>;
  /** Receiver project ID or 'none' for the app working root. */
  projectTarget: string;
  undoId: string;
  result: TransferApplyResult;
  changed(sessionId: string): void;
}

/** Remap source turns and delegations selected for import to receiver IDs. Resolve references against the complete source session. */
function convert(dataDir: string, localId: string, source: TransferSession, turns: readonly Turn[], delegations: readonly Delegation[]): { turns: Turn[]; delegations: Delegation[] } {
  const known = new Set(source.turns.map(turn => turn.id));
  const delegationIds = new Set(source.delegations.map(item => item.id));
  const turnId = (id: string | undefined): string | undefined => id !== undefined && known.has(id) ? derivedId(localId, 'turn', id) : undefined;
  const delegationId = (id: string): string => delegationIds.has(id) ? derivedId(localId, 'delegation', id) : id;
  const outTurns = turns.map(turn => {
    const next = transferTurn(turn);
    next.id = derivedId(localId, 'turn', turn.id);
    if (next.autoContinue) {
      const of = turnId(next.autoContinue.of);
      if (of) next.autoContinue = { ...next.autoContinue, of }; else delete next.autoContinue;
    }
    if (next.delivery) next.delivery = { ...next.delivery, delegationIds: next.delivery.delegationIds.map(delegationId),
      ...(next.delivery.childIds ? { childIds: next.delivery.childIds.map(delegationId) } : {}) };
    if (next.attachments) next.attachments = next.attachments.map(item => item.mode === 'copy' ? { ...item, path: join(dataDir, 'attachments', localId, item.id, item.name) } : item);
    return next;
  });
  const outDelegations = delegations.filter(item => known.has(item.turnId)).map(item => {
    const next = transferDelegation(item);
    next.id = derivedId(localId, 'delegation', item.id);
    next.turnId = derivedId(localId, 'turn', item.turnId);
    const delivered = turnId(item.deliveredTurnId), corrected = turnId(item.correctionDeliveredTurnId);
    if (delivered) next.deliveredTurnId = delivered; else delete next.deliveredTurnId;
    if (corrected) next.correctionDeliveredTurnId = corrected; else delete next.correctionDeliveredTurnId;
    if (item.retryOf !== undefined && delegationIds.has(item.retryOf)) next.retryOf = delegationId(item.retryOf); else delete next.retryOf;
    if (item.followupOf !== undefined && delegationIds.has(item.followupOf)) next.followupOf = delegationId(item.followupOf); else delete next.followupOf;
    return next;
  });
  return { turns: outTurns, delegations: outDelegations };
}

type DelegationTextRow = { delegationId: string; record?: { result?: string; partialResult?: string }; task?: string };
function textsFor(source: TransferSession, localId: string, included: ReadonlySet<string>): DelegationTextRow[] {
  return source.delegationTexts.filter(item => included.has(item.delegationId)).map(item => {
    const row: DelegationTextRow = { delegationId: derivedId(localId, 'delegation', item.delegationId) };
    if (item.result !== undefined || item.partialResult !== undefined) {
      row.record = {};
      if (item.result !== undefined) row.record.result = item.result;
      if (item.partialResult !== undefined) row.record.partialResult = item.partialResult;
    }
    if (item.task !== undefined) row.task = item.task;
    return row;
  });
}

/** Extract attachments into receiver staging directories with hash checks in extract. dirs maps attachment IDs to directories. */
function stageFiles(input: SessionApplyInput, entries: readonly TransferAttachmentFile[]): { root: string; dirs: Map<string, string> } {
  const root = directory(directory(directory(input.store.directory, 'transfer'), 'staging'), randomUUID());
  const dirs = new Map<string, string>();
  try {
    for (const entry of entries) {
      if (dirs.has(entry.attachmentId)) continue;
      const folder = directory(root, entry.attachmentId);
      input.extract(entry.blob, join(folder, entry.blob.slice(entry.blob.lastIndexOf('/') + 1)));
      dirs.set(entry.attachmentId, folder);
    }
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
  return { root, dirs };
}
/** Move extracted directories to <data>/attachments/<session>/<attachment>. Preserve existing attachment directories. */
function install(store: SessionTransferStore, stage: { dirs: Map<string, string> }, localId: string): void {
  const sessionRoot = directory(directory(store.directory, 'attachments'), localId);
  for (const [id, folder] of stage.dirs) {
    const destination = join(sessionRoot, safeId(id));
    if (!existsSync(destination)) renameSync(folder, destination);
  }
}

function tagColor(value: string | undefined): ConversationColor {
  if (value !== undefined && ((CONVERSATION_COLORS as readonly string[]).includes(value) || (CONVERSATION_LEGACY_COLORS as readonly string[]).includes(value) || CONVERSATION_HEX_PATTERN.test(value))) return value as ConversationColor;
  return DEFAULT_CONVERSATION_COLOR;
}
function tagFor(deps: TransferSessionDeps, tag: TransferSession['tag']): string | undefined {
  const name = tag?.name.trim().slice(0, CONVERSATION_TAG_NAME_MAX).replace(/[\uD800-\uDBFF]$/, '');
  if (!name) return undefined;
  // Import without tags if creation fails, for example at the tag limit.
  try { return deps.tagIdFor(name, tagColor(tag?.color)); } catch { return undefined; }
}

function createFrom(input: SessionApplyInput, source: TransferSession, title: string, customTitle: boolean, parentId: string | undefined, project: Project | undefined, now: number): string {
  const { store, deps } = input;
  // Preserve folderless sessions using the receiver's neutral directory unless the receiver selected a project.
  const noFolder = !project && source.noFolder === true;
  const projectPath = project?.path ?? deps.workRoot();
  if (!projectPath && !noFolder) throw new Error('transfer-missing-target');
  const stage = stageFiles(input, source.attachments);
  try {
    const folderId = source.folderName === undefined ? undefined : deps.folderIdByName(source.folderName);
    const tagId = tagFor(deps, source.tag);
    const request: CreateSessionRequest = { kind: 'create-session', ...(noFolder ? { noFolder: true as const } : { projectPath: projectPath! }), model: source.model ?? '',
      ...(source.engine ? { engine: source.engine } : {}), ...(source.effort !== undefined ? { effort: source.effort } : {}),
      ...(project ? { projectId: project.id } : {}), ...(folderId !== undefined ? { folderId } : {}), ...(parentId !== undefined ? { parentSessionId: parentId, ...(source.parentRole ? { parentRole: source.parentRole } : {}) } : {}) };
    const session = deps.createSession(request, created => {
      const converted = convert(store.directory, created.id, source, source.turns, source.delegations);
      created.title = title;
      if (customTitle) created.customTitle = true; else delete created.customTitle;
      if (tagId !== undefined) created.tagId = tagId;
      created.turns = converted.turns;
      if (converted.delegations.length) created.delegations = converted.delegations;
      created.createdAt = iso(source.createdAt);
      created.updatedAt = iso(source.updatedAt);
      created.seenAt = created.updatedAt;
    });
    try {
      install(store, stage, session.id);
      store.putDelegationTexts(session.id, textsFor(source, session.id, new Set(source.delegations.map(item => item.id))));
      const origins: import('../store-transfer').Origin[] = [];
      origins.push({ local_kind: 'session', local_id: session.id, source_computer: input.manifest.source.computerId, source_id: source.sourceId,
        source_updated_at: source.updatedAt, sent_at: input.manifest.source.sentAt, received_at: now });
      for (const turn of source.turns) origins.push({ local_kind: 'turn', local_id: `${session.id}/${derivedId(session.id, 'turn', turn.id)}`,
        source_computer: input.manifest.source.computerId, source_id: `${source.sourceId}/${turn.id}`, source_updated_at: source.updatedAt, sent_at: input.manifest.source.sentAt, received_at: now });
      // Record imported turn IDs so undo can verify that this transfer supplied all turns.
      const turns = source.turns.map(turn => derivedId(session.id, 'turn', turn.id));
      store.transfer.receiveSession(origins, input.undoId, now, [{ kind: 'session', id: session.id, record: JSON.stringify({ created: true, turns }) }]);
    } catch (error) {
      try { deps.removeSession(session.id); } catch { /* Failed deletion leaves the session without an import record. */ }
      store.transfer.deleteSessionOrigins(session.id);
      throw error;
    }
    return session.id;
  } finally { rmSync(stage.root, { recursive: true, force: true }); }
}

/** Append only missing turns and their referenced delegations and attachments to a previously imported session. Return false if no turns were added. */
function appendTo(input: SessionApplyInput, source: TransferSession, localId: string | undefined, now: number): boolean {
  const { store, deps } = input;
  const session = localId === undefined ? undefined : deps.session(localId);
  if (!session || localId === undefined) throw new Error('transfer-missing-target');
  if (deps.busy(localId)) throw new Error('transfer-busy');
  const computer = input.manifest.source.computerId;
  const turns = unreceived(store, computer, source, session);
  if (!turns.length) return false;
  const added = new Set(turns.map(turn => turn.id));
  const referenced = new Set(turns.flatMap(turn => turn.delivery?.delegationIds ?? []));
  const present = new Set((session.delegations ?? []).map(item => item.id));
  const delegations = source.delegations.filter(item => (added.has(item.turnId) || referenced.has(item.id)) && !present.has(derivedId(localId, 'delegation', item.id)));
  const converted = convert(store.directory, localId, source, turns, delegations);
  const stage = stageFiles(input, source.attachments.filter(entry => added.has(entry.turnId)));
  try {
    install(store, stage, localId);
    deps.commitSession(localId, next => {
      next.turns = [...next.turns, ...converted.turns];
      if (converted.delegations.length) next.delegations = [...(next.delegations ?? []), ...converted.delegations];
      next.updatedAt = iso(now);
    });
    try {
      store.putDelegationTexts(localId, textsFor(source, localId, new Set(delegations.map(item => item.id))));
      const origins: import('../store-transfer').Origin[] = [];
      const undo: Array<{ kind: 'turn'; id: string; record: string }> = [];
      origins.push({ local_kind: 'session', local_id: localId, source_computer: computer, source_id: source.sourceId,
        source_updated_at: source.updatedAt, sent_at: input.manifest.source.sentAt, received_at: now });
      for (const turn of turns) {
        const local = `${localId}/${derivedId(localId, 'turn', turn.id)}`;
        origins.push({ local_kind: 'turn', local_id: local, source_computer: computer, source_id: `${source.sourceId}/${turn.id}`,
          source_updated_at: source.updatedAt, sent_at: input.manifest.source.sentAt, received_at: now });
        undo.push({ kind: 'turn', id: local, record: JSON.stringify({ sessionId: localId }) });
      }
      store.transfer.receiveSession(origins, input.undoId, now, undo);
    } catch (error) {
      const drop = new Set(converted.turns.map(turn => turn.id));
      try {
        deps.commitSession(localId, next => {
          next.turns = next.turns.filter(turn => !drop.has(turn.id));
          if (next.delegations) next.delegations = next.delegations.filter(item => !drop.has(item.turnId));
        });
      } catch { /* Failed removal leaves appended turns without an import record. */ }
      throw error;
    }
    return true;
  } finally { rmSync(stage.root, { recursive: true, force: true }); }
}

/** Import sessions independently. Link children to the local parent created or extended during import. */
export function applySessions(input: SessionApplyInput): void {
  const { deps, result } = input;
  const project = input.projectTarget === 'none' ? undefined : deps.projects().find(value => value.id === input.projectTarget);
  if (input.projectTarget !== 'none' && !project) throw new Error('transfer-missing-target');
  const sources = new Map((input.manifest.sessions ?? []).map(source => [source.sourceId, source]));
  const local = new Map<string, string>();
  const now = Date.now();
  for (const item of input.items) {
    const choice = input.selected.get(item.key) ?? item.defaultChoice;
    const source = sources.get(item.key.slice('session:'.length));
    if (choice === 'skip' || !source) {
      result.counts.skip++;
      result.items.push({ key: item.key, choice: 'skip', localId: null });
      continue;
    }
    try {
      let localId: string;
      let recorded = true;
      if (choice === 'append') {
        localId = item.existing?.id ?? '';
        recorded = appendTo(input, source, item.existing?.id, now);
      } else if (choice === 'create' || choice === 'copy') {
        const parentId = source.parentSourceId === undefined ? undefined : local.get(source.parentSourceId);
        localId = choice === 'copy' ? createFrom(input, source, item.copyTitle, true, parentId, project, now)
          : createFrom(input, source, source.title, source.customTitle === true, parentId, project, now);
      } else throw new Error('transfer-invalid-choice');
      local.set(source.sourceId, localId);
      if (recorded) {
        result.undoId = input.undoId;
        input.changed(localId);
      }
      result.counts[choice]++;
      result.items.push({ key: item.key, choice, localId });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      result.items.push({ key: item.key, choice, localId: null, errorCode: code === 'hash-mismatch' || code === 'missing-file' || code === 'limit' ? code : 'write-failed' });
    }
  }
}

/** Imported turn IDs recorded for undoing session creation. Older undo rows yield an empty list. */
function createdTurns(row: UndoRow): Set<string> {
  const record = JSON.parse(row.record) as { turns?: unknown };
  return new Set(Array.isArray(record.turns) ? record.turns.filter((id): id is string => typeof id === 'string') : []);
}

/**
 * Undo appended turns and their delegations and delete newly created sessions. Preserve created tags and return the number of items undone.
 * Validate everything first. If any session is active, delegated screen work of a new session is active,
 * or a new session contains turns added later by users or another transfer,
 * reject with 'transfer-undo-blocked' without changes. Undo appends only by the turn IDs added in this transfer.
 */
export function undoSessions(store: SessionTransferStore, deps: TransferSessionDeps, undoId: string, rows: readonly UndoRow[], changed: (sessionId: string) => void): { restored: number; sessions: number } {
  let restored = 0;
  const turns = new Map<string, string[]>();
  for (const row of rows) {
    if (row.local_kind !== 'turn') continue;
    const cut = row.local_id.indexOf('/');
    if (cut <= 0) throw new Error('transfer-invalid-undo');
    const sessionId = row.local_id.slice(0, cut);
    turns.set(sessionId, [...(turns.get(sessionId) ?? []), row.local_id.slice(cut + 1)]);
  }
  for (const sessionId of turns.keys()) {
    if (deps.session(sessionId) && deps.busy(sessionId)) throw new Error('transfer-undo-blocked');
  }
  const children = deps.childIndex();
  for (const row of rows) {
    if (row.local_kind !== 'session') continue;
    const session = deps.session(row.local_id);
    if (!session) continue;
    const inserted = createdTurns(row);
    if (deps.busy(row.local_id) || session.turns.some(turn => !inserted.has(turn.id))
      || deps.unsaved(row.local_id) || screenWorkOf(row.local_id, id => children.get(id) ?? []).some(item => deps.busy(item.id) || deps.unsaved(item.id))) throw new Error('transfer-undo-blocked');
  }
  const touched = new Set<string>(turns.keys());
  for (const [sessionId, ids] of turns) {
    if (deps.session(sessionId)) {
      const drop = new Set(ids);
      deps.commitSession(sessionId, next => {
        next.turns = next.turns.filter(turn => !drop.has(turn.id));
        if (next.delegations) next.delegations = next.delegations.filter(item => !drop.has(item.turnId));
      });
      changed(sessionId);
    }
    for (const id of ids) {
      store.transfer.deleteOrigin('turn', `${sessionId}/${id}`);
      store.transfer.deleteUndoItem(undoId, 'turn', `${sessionId}/${id}`);
      restored++;
    }
  }
  for (const row of rows) {
    if (row.local_kind !== 'session') continue;
    if (deps.session(row.local_id)) {
      deps.removeSession(row.local_id);
      changed(row.local_id);
    }
    store.transfer.deleteSessionOrigins(row.local_id);
    store.transfer.deleteUndoItem(undoId, 'session', row.local_id);
    touched.add(row.local_id);
    restored++;
  }
  return { restored, sessions: touched.size };
}
