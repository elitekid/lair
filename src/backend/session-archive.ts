// Connects the archive with the running app: which conversations are archived, which requests bring one back, and what is loaded before a read.
import { realpath, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { AppRequest, Schedule, Session } from '../shared/contracts';
import { REQUEST_POLICY } from '../shared/request-policy';
import { ARCHIVE_CHATS_MAX, type ArchiveChat, type ArchiveSettings, type ArchiveView } from '../shared/requests/archive';
import { logLine } from './app-log';
import { createArchive } from './archive';
import { hasOpenWait } from './browser-wait';
import { queueOf, recoveryOf } from './live-copies';
import { chosenRoot, packRoot, rootAnswers } from './pack-root';
import { PackUnreadable, type PackPlace } from './pack-reader';
import type { Packing } from './packing';
import { cutName } from './path-compare';
import { hasPreview, previewOf } from './session-preview';
import type { SessionStore } from './store';
import { fileLocation } from './trash-files';
import { endsUnknown, turnCount, unreadFacts } from './turn-facts';

const DAY_MS = 24 * 60 * 60_000;
/** A request can work on a conversation after its handler returned or while it waits. Leave the conversation alone for this long. */
const IN_USE_MS = 60 * 60_000;
/** Work done at a time while the previews of a list are read. */
const SLICE_MS = 10;

type Kind = AppRequest['kind'];

/** Requests that change no turn but take something from the turns. They need a pack that can be read, and the conversation stays archived. */
const READS_TURNS: ReadonlySet<Kind> = new Set<Kind>([
  'branch-create', 'transfer-export', 'reply-summary-run', 'conversation-summary-run', 'session-set-parent',
  'relocate-session', 'discard-prepared', 'dismiss-prepared',
]);

/** Requests that change only the head of a conversation or something stored outside it. The conversation stays archived. */
const HEAD_ONLY: ReadonlySet<Kind> = new Set<Kind>([
  ...READS_TURNS,
  'rename-session', 'set-session-pinned', 'move-session-folder', 'set-session-project', 'set-session-tag', 'create-tag',
  'set-session-model', 'set-session-effort', 'set-session-speed', 'local-model-connect', 'set-session-approval', 'command-allow-remove',
  'set-session-web', 'set-session-memory', 'set-session-sources', 'set-session-mcp', 'mcp-mentionable', 'set-auto-compact-override', 'set-role-policy',
  'remove-attachment', 'attachment-clip-remove', 'attachment-scene-set', 'set-file-favorite', 'file-favorite-seen', 'reply-summary-delete',
  'session-detach-parent', 'delete-session', 'stop', 'stop-delegation',
]);

/** Reads whose answer is made from the turns. Without the pack they fail with the reason instead of answering as if there were none. */
const PRODUCES: ReadonlySet<string> = new Set([
  'export-session', 'export-delegation', 'export-browser-record', 'export-file', 'browser-record-export-info', 'delegation-export-info',
  'read-handoff', 'read-delivery', 'read-turn', 'read-delegation', 'session-images', 'browser-capture', 'delegation-view', 'source-view',
  'preview-file', 'thumbnail-source', 'file-info', 'import-summary-preview', 'local-handoff-draft',
  'attachment-attach', 'generated-attach', 'save-generated-image', 'save-browser-record',
  'session-turns', 'find-in-session', 'list-session-files',
]);
/** Sent on every pause while typing, and needs no turn. */
const NEEDS_NO_TURNS: ReadonlySet<string> = new Set(['save-draft']);

export interface SessionArchiveDeps {
  store: Pick<SessionStore, 'trash' | 'directory' | 'sessionSizes' | 'readSchedules'>;
  /** Shared with the trash. */
  packing: Packing;
  sessions: ReadonlyMap<string, Session>;
  settings(): ArchiveSettings;
  save(settings: ArchiveSettings): void;
  running(id: string): boolean;
  /** Whether work is going on or waiting in the conversation. Everything that also refuses a deletion counts. */
  occupied(session: Session): boolean;
  changed(id: string): void;
}

/** What refers to conversations from outside. Read once for all candidates. */
interface Links { conversations: Set<string>; schedules: Set<string>; parents: Set<string> }

/** Last activity, without reading a turn that is not in memory. A time that cannot be read counts as now. */
function lastUsed(session: Session): number {
  const facts = unreadFacts(session);
  const last = facts ? undefined : session.turns.at(-1);
  const at = facts ? facts.last?.at : last?.completedAt ?? last?.createdAt;
  const times = [at, session.updatedAt].map(time => time ? Date.parse(time) : 0);
  return times.some(Number.isNaN) ? Infinity : Math.max(...times);
}

/** The browser waits for a person. The end of that wait is written into the last turn. */
function waitsForPerson(session: Session): boolean {
  const facts = unreadFacts(session);
  return facts ? facts.waits > 0 : hasOpenWait(session.turns.at(-1));
}

/** Every conversation a schedule continues, listens to, created last or is starting now. Paused schedules count. */
function scheduled(schedule: Schedule): Array<string | undefined> {
  const { chat } = schedule;
  const trigger = schedule.script?.on;
  return [
    chat?.kind === 'same' ? chat.sessionId : undefined,
    trigger?.source === 'delegation' ? trigger.sessionId : undefined,
    schedule.lastSessionId,
    ...schedule.runs.filter(run => run.phase === 'starting').map(run => run.sessionId),
  ];
}

export function createSessionArchive(deps: SessionArchiveDeps) {
  const { store, sessions, packing } = deps;
  /** When a request last worked on the turns of a conversation. */
  const touched = new Map<string, number>();
  /** Stored attachments of an archived conversation: `<attachment id>/<name>` to content hash. Kept as long as its pack. */
  const packedCopies = new WeakMap<PackPlace, Map<string, string>>();

  function linksNow(): Links {
    const links: Links = { conversations: new Set(), schedules: new Set(), parents: new Set() };
    for (const schedule of store.readSchedules()) {
      links.schedules.add(schedule.id);
      for (const id of scheduled(schedule)) if (id !== undefined) links.conversations.add(id);
    }
    for (const session of sessions.values()) if (session.parent && deps.running(session.id)) links.parents.add(session.parent.sessionId);
    return links;
  }

  /** The one rule for archiving. Cheap checks first: it runs for every conversation. */
  function unused(session: Session, links: Links, now: number): boolean {
    const { afterDays } = deps.settings();
    const { id } = session;
    if (afterDays === null || now - lastUsed(session) < afterDays * DAY_MS) return false;
    if (session.temporary || session.pinned || session.parent || recoveryOf(session)) return false;
    if (queueOf(session)?.length || session.pendingAttachments?.length || session.excludedScenes?.length) return false;
    if (links.conversations.has(id) || links.parents.has(id) || (session.scheduled && links.schedules.has(session.scheduled.scheduleId))) return false;
    if (now - (touched.get(id) ?? 0) < IN_USE_MS) return false;
    return turnCount(session) > 0 && !endsUnknown(session) && !waitsForPerson(session) && !deps.occupied(session);
  }

  const archive = createArchive({
    packing, session: id => sessions.get(id), changed: deps.changed,
    eligible(id) {
      const session = sessions.get(id);
      return !!session && unused(session, linksNow(), Date.now());
    },
  });

  /** Oldest first. Computed once per run: the archive asks `eligible` again before each one, and one that came back meanwhile is not in the list. */
  function candidates(): () => string[] {
    let list: string[] | undefined;
    return () => {
      if (list) return list;
      const links = linksNow();
      const now = Date.now();
      list = [...sessions.values()].filter(session => !store.trash.readsPack(session.id) && unused(session, links, now))
        .map(session => ({ id: session.id, at: lastUsed(session) })).sort((a, b) => a.at - b.at).map(item => item.id);
      return list;
    };
  }

  async function folderAnswers(folder: string): Promise<boolean> {
    const root = await chosenRoot(store.directory, folder);
    return root !== undefined && rootAnswers(root);
  }

  async function view(): Promise<ArchiveView> {
    const { afterDays, compress, folder } = deps.settings();
    const folderMissing = folder !== null && !await folderAnswers(folder);
    // A drive can have been connected or removed since the last read.
    await store.trash.checkRoots();
    const sizes = store.sessionSizes();
    const chats: ArchiveChat[] = [];
    let archived = 0;
    let bytes = 0;
    let problems = 0;
    for (const session of sessions.values()) {
      if (session.temporary) continue;
      const packed = archive.packed(session.id);
      const problem = archive.state(session.id)?.problem;
      const size = packed?.bytes ?? sizes.get(session.id) ?? 0;
      bytes += size;
      if (packed) archived++;
      if (problem) problems++;
      chats.push({ id: session.id, title: session.title, bytes: size, ...(packed ? { archivedAt: packed.at } : {}), ...(problem ? { problem } : {}) });
    }
    // A chat with a problem stays in the list even when it is small.
    chats.sort((a, b) => Number(!!b.problem) - Number(!!a.problem) || b.bytes - a.bytes);
    return { afterDays, compress, folder, folderMissing, archived, chats: chats.slice(0, ARCHIVE_CHATS_MAX), total: { count: chats.length, bytes, problems } };
  }

  async function set(next: ArchiveSettings): Promise<ArchiveView> {
    const before = deps.settings();
    if (next.folder !== null) {
      // Changing only the days or the compression must not touch the folder: its drive may be away.
      const chosenAgain = next.folder === before.folder && next.afterDays === before.afterDays && next.compress === before.compress;
      if (next.folder !== before.folder || (chosenAgain && !await folderAnswers(next.folder)
        && (await stat(next.folder).catch(() => undefined))?.isDirectory())) await archive.openRoot(next.folder);
    }
    deps.save({ afterDays: next.afterDays, compress: next.compress, folder: next.folder });
    return view();
  }

  /** The daily pass. Never rejects. False when it has to go on later. */
  async function run(): Promise<boolean> {
    try {
      const { afterDays, compress, folder } = deps.settings();
      if (afterDays === null) return true;
      const root = folder === null ? null : await chosenRoot(store.directory, folder);
      if (root === undefined) return true;
      return await archive.run(candidates(), { root, compress });
    } catch (error) { logLine('backend', `archive: pass failed: ${error}`); return true; }
  }

  /** Load the turns and fail with the reason when the pack cannot be read. */
  async function readable(id: string): Promise<void> {
    await archive.prepare(id);
    const place = store.trash.archived(id);
    const problem = place && store.trash.problem(id);
    if (place && problem) throw new PackUnreadable(problem, place);
  }

  async function each(ids: readonly string[], work: (id: string) => Promise<void>): Promise<void> {
    for (const id of ids) await work(id);
  }

  async function restore(id: string): Promise<void> {
    // Also when it is not archived: the daily pass must not take it while the caller works on it.
    touched.set(id, Date.now());
    if (!archive.has(id)) return;
    await archive.restore(id);
  }

  /** The conversations a transfer package is made of. */
  function exported(selection: Extract<AppRequest, { kind: 'transfer-export' }>['selection']): string[] {
    if (selection.kind !== 'sessions') return [];
    const ids = new Set(selection.ids);
    for (let known = -1; selection.withChildren && known !== ids.size;) {
      known = ids.size;
      for (const session of sessions.values()) if (session.parent && ids.has(session.parent.sessionId)) ids.add(session.id);
    }
    return [...ids];
  }

  function named(request: AppRequest): string[] {
    if (request.kind === 'transfer-export') return exported(request.selection);
    const { sessionId } = request as { sessionId?: unknown };
    return typeof sessionId === 'string' ? [sessionId] : [];
  }

  /**
   * Before a request changes a conversation: bring an archived one back, or only load it when its turns stay as they are.
   * Undefined when there is nothing to wait for. `lean` requests answer without the conversation, so they do not load it.
   */
  function beforeChange(request: AppRequest, lean: boolean): Promise<void> | undefined {
    const { kind } = request;
    if (REQUEST_POLICY[kind].access !== 'change') return undefined;
    const ids = named(request);
    const archived = ids.filter(archive.has);
    if (HEAD_ONLY.has(kind)) {
      if (!archived.length) return undefined;
      if (READS_TURNS.has(kind)) return each(archived, readable);
      return lean || kind === 'delete-session' ? undefined : each(archived, archive.prepare);
    }
    for (const id of ids) if (sessions.has(id)) touched.set(id, Date.now());
    return archived.length ? each(archived, restore) : undefined;
  }

  /** Read the previews a phone list shows, in small steps. Each takes only the end of its pack. */
  async function warmPreviews(list: Session[]): Promise<void> {
    await store.trash.checkRoots();
    let started = performance.now();
    for (const session of list) {
      if (!archive.has(session.id) || store.trash.problem(session.id)) continue;
      previewOf(session, []);
      if (performance.now() - started < SLICE_MS) continue;
      await setImmediate();
      started = performance.now();
    }
  }

  /**
   * Before a read: load the turns of the archived conversations it names, so the synchronous reads behind it do not hold up the app.
   * Undefined when none is archived. Requests that change something pass `beforeChange` instead.
   */
  function beforeRead(value: unknown): Promise<void> | undefined {
    const request = (value ?? {}) as { kind?: unknown; forAi?: unknown; showsTurns?: unknown; sessionId?: unknown; target?: { sessionId?: unknown } | null; action?: { kind?: unknown; sessionId?: unknown } | null };
    const action = request.kind === 'changes' ? request.action : undefined;
    const kind = action?.kind ?? request.kind;
    if (typeof kind !== 'string' || NEEDS_NO_TURNS.has(kind)) return undefined;
    if (Object.hasOwn(REQUEST_POLICY, kind) && REQUEST_POLICY[kind as Kind].access === 'change') return undefined;
    if (kind === 'remote-rows') {
      const list = [...sessions.values()].filter(session => archive.has(session.id) && !hasPreview(session));
      return list.length ? warmPreviews(list) : undefined;
    }
    const archived = [request.sessionId, request.target?.sessionId, action?.sessionId].filter((id): id is string => typeof id === 'string' && archive.has(id));
    if (!archived.length) return undefined;
    // The app's own window shows the problem next to an empty conversation. An AI and a phone have no place for it.
    const needed = PRODUCES.has(kind) || request.showsTurns === true || (kind === 'session-state' && request.forAi === true);
    return each(archived, needed ? readable : archive.prepare);
  }

  /** Where the copy of an attachment lies while its conversation is archived. Undefined when it is in the usual place. */
  function copyPath(sessionId: string, attachmentId: string, name: string): string | undefined {
    const place = store.trash.archived(sessionId);
    if (!place) return undefined;
    let files = packedCopies.get(place);
    if (!files) {
      // One read for all of them: a list of files asks for every archived conversation in turn.
      for (const row of store.trash.packed()) {
        const at = store.trash.archived(row.sessionId);
        if (at) packedCopies.set(at, new Map((row.tables?.files ?? []).map(file => [file.path, file.sha256])));
      }
      files = packedCopies.get(place);
    }
    const sha = files?.get(`${attachmentId}/${name}`) ?? files?.get(`${attachmentId}/${cutName(name)}`);
    return sha && join(packRoot(store.directory, place.root).path, fileLocation(sha));
  }

  async function reachable(place: PackPlace, path: string): Promise<string> {
    if (place.root !== undefined && !await rootAnswers(place.root)) throw new PackUnreadable('folder-missing', place);
    // Only the way to the root may contain links. Whoever opens the file refuses links below it.
    const root = packRoot(store.directory, place.root).path;
    return join(await realpath(root), relative(root, path));
  }

  return {
    has: archive.has,
    state: archive.state,
    recover: archive.recover,
    view, set, run, restore, beforeChange, beforeRead, copyPath,
    /** `copyPath` for opening the file. Undefined, without a wait, when the copy is in the usual place. */
    openCopy(sessionId: string, attachmentId: string, name: string): Promise<string> | undefined {
      const place = store.trash.archived(sessionId);
      const path = place && copyPath(sessionId, attachmentId, name);
      return place && path ? reachable(place, path) : undefined;
    },
  };
}

export type SessionArchive = ReturnType<typeof createSessionArchive>;
