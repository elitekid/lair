import { createHash } from 'node:crypto';
import { asyncReplyDisplay } from '../shared/async-reply';
import type { Attachment, Session, SessionFileCount, SessionFileFilter, SessionFileItem, SessionFileList, Turn } from '../shared/contracts';
import { fileKind, matchesFileName, normalizeQuery } from '../shared/file-types';
import type { ContentIndex } from './content-index';
import { fileItemKey } from './file-item-key';
import { queueOf } from './live-copies';
import { copyKey } from './inputs/session-files';
import { recordPath } from './path-compare';
import { checkSessionFileItems, placeFileItems } from './session-file-checks';
import { turnFileItems, waitingFileItems } from './session-file-items';
import type { FileQuery } from './store-native-index';
import { hasTurn, turnsMissing, turnsOnce, unreadFacts, type TurnFacts } from './turn-facts';

interface KeptFiles { files: Attachment[] }
interface LooseCopy { sessionId: string; attachmentId: string; name: string; path: string; size: number; modifiedAt: string }

interface SessionFilesDeps {
  sessions: ReadonlyMap<string, Session>;
  /** Attachment copies retained from deleted conversations. */
  kept: ReadonlyMap<string, KeptFiles>;
  index: ContentIndex;
  copyKept(turn: Pick<Turn, 'copiedFrom'>): boolean;
  /** Counts file edits of a running request. */
  eventSeq(sessionId: string): number;
  preparing: ReadonlySet<string>;
  importing(): boolean;
  /** Whether the conversation is in the trash. Its copies belong to it. */
  trashed(sessionId: string): boolean;
  scanCopies(known: (sessionId: string, attachmentId: string) => boolean): Promise<LooseCopy[]>;
  workspacePath(): string | undefined | null;
  dataDir(): string;
  copyHome(sessionId: string): string | undefined;
  outsideProject(path: string): unknown;
  /** Where the copy of an attachment lies while its conversation is archived. */
  copyPath?(sessionId: string, attachmentId: string, name: string): string | undefined;
}

/** Files returned by one listing. */
const PAGE = 1000;
/** Check every matching file on disk up to this many. Above it, check from the newest until the page is full. */
const CHECK_ALL = 5000;

const newestFirst = (a: SessionFileItem, b: SessionFileItem) => b.createdAt.localeCompare(a.createdAt);
/** Values of an item that change without its key. */
const itemStamp = (item: SessionFileItem) => [item.key ?? '', item.resultSource ?? '', item.via ?? '', item.change ?? ''].join('\u0002');

function matchesFilter(item: SessionFileItem, filter: SessionFileFilter): boolean {
  return (!filter.source || (filter.source === 'changed' ? item.change !== undefined : item.kind === filter.source))
    && (!filter.kind || fileKind(item.name) === filter.kind) && (matchesFileName(item.name, filter.query) || matchesFileName(item.path, filter.query));
}

/** Other requests get their turn after this long while conversations are read. */
const READ_MS = 20;

/** What the list needs from the turns of one conversation. */
interface TurnFiles { files: Array<Pick<Turn, 'copiedFrom'> & { items: SessionFileItem[] }>; states: string[] }

/** Session attachments and results for the all-files view. Conversations the index covers are never read from the database. */
export function createSessionFiles(deps: SessionFilesDeps) {
  const itemsOf = (session: Session): SessionFileItem[] => [...turnsOnce(session).flatMap((turn, at) => turnFileItems(session, turn, at)), ...waitingFileItems(session)];

  const statesOf = (turns: readonly Turn[]) => turns.map(turn => `${turn.id}:${turn.status}:${turn.completedAt ?? ''}`);

  function turnFilesOf(session: Session): TurnFiles {
    const turns = turnsOnce(session);
    const files = turns.map((turn, at) => ({ copiedFrom: turn.copiedFrom, items: turnFileItems(session, turn, at) })).filter(({ items }) => items.length > 0);
    return { files, states: statesOf(turns) };
  }

  /** Read the unread conversations the index does not cover in short steps. Stored totals are replaced whenever turns are read or saved, so they tell whether an entry still holds. */
  async function readAhead(sessions: Session[], covers?: (session: Session) => boolean): Promise<Map<TurnFacts, TurnFiles>> {
    const read = new Map<TurnFacts, TurnFiles>();
    let mark = performance.now();
    for (const session of sessions) {
      const facts = unreadFacts(session);
      if (!facts || covers?.(session)) continue;
      const files = turnFilesOf(session);
      read.set(facts, files);
      // Looking up an original can read its conversation. Do it here, where other requests get their turn, so the answer is at hand when merging.
      for (const turn of files.files) deps.copyKept(turn);
      if (performance.now() - mark < READ_MS) continue;
      await new Promise(resolve => setImmediate(resolve));
      mark = performance.now();
    }
    return read;
  }

  /** Attachment copies retained from deleted sessions without titles or request text. */
  const keptItems = (): SessionFileItem[] => [...deps.kept].flatMap(([sessionId, kept]) => kept.files.map(file => ({ sessionId, sessionTitle: '', kind: 'attachment' as const,
    attachmentId: file.id, name: file.name, path: file.path, mode: file.mode, size: file.size, createdAt: file.createdAt, available: false,
    key: fileItemKey('unused', sessionId, file.id, '') })));

  const addCopies = (keys: Set<string>, sessionId: string, list: Attachment[] | undefined) => {
    for (const file of list ?? []) if (file.mode === 'copy') keys.add(copyKey(sessionId, file.id));
  };
  const addTurnCopies = (keys: Set<string>, session: Session) => {
    for (const turn of turnsOnce(session)) {
      addCopies(keys, session.id, turn.attachments);
      for (const steer of turn.steers ?? []) addCopies(keys, session.id, steer.attachments);
    }
  };
  const addWaitingCopies = (keys: Set<string>, session: Session) => {
    for (const item of queueOf(session) ?? []) addCopies(keys, session.id, item.attachments);
    addCopies(keys, session.id, session.pendingAttachments);
    addCopies(keys, session.id, session.excludedScenes);
  };

  /** Copy locations that requests, queued requests and pending attachments of these conversations use, read from the records themselves. */
  function usedCopies(sessionIds: Iterable<string>): Set<string> {
    const wanted = new Set([...sessionIds].map(id => id.toLowerCase()));
    const keys = new Set<string>();
    for (const session of deps.sessions.values()) {
      if (!wanted.has(session.id.toLowerCase())) continue;
      addTurnCopies(keys, session);
      addWaitingCopies(keys, session);
    }
    return keys;
  }

  /** Whether the conversation is archived in a pack that cannot be read now. Any of its copies can be in use then. */
  function unreadable(sessionId: string): boolean {
    const wanted = sessionId.toLowerCase();
    for (const session of deps.sessions.values()) if (session.id.toLowerCase() === wanted) return turnsMissing(session);
    return false;
  }

  /** Whether a request, a waiting attachment or a deleted conversation's record refers to this copy. */
  function recordedCopy(sessionId: string, attachmentId: string): boolean {
    const key = copyKey(sessionId, attachmentId);
    if (unreadable(sessionId) || usedCopies([sessionId]).has(key)) return true;
    const keys = new Set<string>();
    for (const [id, kept] of deps.kept) addCopies(keys, id, kept.files);
    return keys.has(key);
  }

  /** Every recorded copy, including those retained from deleted conversations. For listing only: deletion checks with usedCopies. */
  function recordedCopies(): Set<string> {
    const keys = new Set<string>();
    const view = deps.index.view();
    const indexed = view && deps.index.guarded(() => view.copies(view.skip()));
    for (const [sessionId, attachmentId] of indexed ?? []) keys.add(copyKey(sessionId, attachmentId));
    for (const session of deps.sessions.values()) {
      if (!indexed || !view?.covers(session)) addTurnCopies(keys, session);
      addWaitingCopies(keys, session);
    }
    for (const [sessionId, kept] of deps.kept) addCopies(keys, sessionId, kept.files);
    return keys;
  }

  /**
   * Unused files include retained deleted session copies and unrecorded copies.
   * Exclude folders preparing attachments and unrecorded copies during production Lair imports because records may still be pending.
   */
  async function unusedItems(): Promise<SessionFileItem[]> {
    const items = keptItems();
    if (deps.importing()) return items;
    const recorded = recordedCopies();
    const loose = (await deps.scanCopies((sessionId, attachmentId) => deps.preparing.has(sessionId) || deps.trashed(sessionId) || recorded.has(copyKey(sessionId, attachmentId))))
      .filter(copy => !unreadable(copy.sessionId));
    return items.concat(loose.map(copy => ({ sessionId: copy.sessionId, sessionTitle: '', kind: 'attachment' as const, attachmentId: copy.attachmentId,
      name: copy.name, path: copy.path, mode: 'copy' as const, size: copy.size, createdAt: copy.modifiedAt, available: false, loose: true,
      key: fileItemKey('unused', copy.sessionId, copy.attachmentId, 'loose') })));
  }

  const check = (items: SessionFileItem[], filter: SessionFileFilter) => checkSessionFileItems(items, { root: deps.workspacePath(), forRestart: filter.forRestart,
    dataDir: deps.dataDir(), copyHome: id => deps.copyHome(id), outsideProject: path => deps.outsideProject(path),
    storedAt: item => item.kind === 'attachment' && item.mode === 'copy' && item.attachmentId ? deps.copyPath?.(item.sessionId, item.attachmentId, item.name) : undefined });

  const place = (shown: SessionFileItem[], sessions: Session[]) => placeFileItems(shown, sessions.map(session => ({ id: session.id, projectPath: session.projectPath })),
    item => recordPath(item, deps.copyHome(item.sessionId)));

  /** The indexed part of the listing for all conversations. */
  function indexedFiles(filter: SessionFileFilter) {
    const view = deps.index.view();
    return view && deps.index.guarded(() => {
      const skip = view.skip();
      const hidden = view.origins().filter(({ origin, kept }) => {
        const at = origin.indexOf('/');
        const source = deps.sessions.get(origin.slice(0, at));
        return source && (view.covers(source) ? kept : hasTurn(source, origin.slice(at + 1)));
      }).map(({ origin }) => origin);
      const query: FileQuery = { skip, hidden, source: filter.source, kind: filter.kind, words: normalizeQuery(filter.query) };
      return { covers: view.covers, revision: view.revision, stamp: JSON.stringify([view.revision, skip, hidden]), ...view.fileCount(query),
        read: (limit: number, offset: number) => deps.index.guarded(() => view.files(query, limit, offset).flatMap(({ sessionId, item }) => {
          const session = deps.sessions.get(sessionId);
          return session ? [{ ...JSON.parse(item) as SessionFileItem, sessionTitle: session.title }] : [];
        })) };
    });
  }

  /** Fingerprint records before filtering. On a match with the UI's previous fingerprint report unchanged without disk checks.
   * Include change to detect classifications added after request completion.
   * Include event sequence, request state, and completion time to detect repeat edits even when path records stay identical. */
  function stampOf(items: SessionFileItem[], sessions: Array<{ id: string; states: string[] }>, indexed = ''): string {
    const events = sessions.map(({ id, states }) => [id, deps.eventSeq(id), ...states].join('\u0003')).join('\n');
    return createHash('sha1').update(items.map(itemStamp).join('\n')).update('\u0004').update(events).update(indexed).digest('hex').slice(0, 16);
  }

  /** Inspect all filtered items to count and hide inaccessible files before limiting to one page. */
  async function checkedPage(items: SessionFileItem[], filter: SessionFileFilter, from: number) {
    items.sort(newestFirst);
    await check(items, filter);
    const broken = items.reduce((count, item) => count + (item.available ? 0 : 1), 0);
    const visible = filter.hideBroken ? items.filter(item => item.available) : items;
    return { shown: visible.slice(from, from + PAGE), visible, broken };
  }

  /** Files of one conversation, or copies no conversation uses. */
  async function list(session: Session | null, filter: SessionFileFilter, from: number): Promise<SessionFileList> {
    // An open conversation is asked for again and again, so its turns stay in memory.
    const turns = session?.turns ?? [];
    const listed = session ? itemsOf(session) : await unusedItems();
    const stamp = session ? stampOf(listed, [{ id: session.id, states: statesOf(turns) }]) : undefined;
    // Include the latest request only for single-session queries. IDs, states, and completion times in the fingerprint already detect new and updated requests.
    const lastEntry = turns[turns.length - 1];
    const lastTurn = session && lastEntry
      ? { lastTurn: { id: lastEntry.id, index: turns.length, status: lastEntry.status, createdAt: lastEntry.createdAt, prompt: asyncReplyDisplay(lastEntry.prompt).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } }
      : {};
    if (stamp && filter.since === stamp) return { items: [], total: 0, broken: 0, unchanged: true, stamp, listed: listed.length, at: new Date().toISOString(), ...lastTurn };
    // Filter before limiting to the latest 1,000 so older files remain searchable across the full scope.
    const { shown, visible, broken } = await checkedPage(listed.filter(item => matchesFilter(item, filter)), filter, from);
    const size = session ? {} : { size: visible.reduce((sum, item) => sum + (item.size ?? 0), 0) };
    if (session) await place(shown, [session]);
    return { items: shown, total: visible.length, broken, ...size, ...(stamp ? { stamp } : {}), listed: listed.length, at: new Date().toISOString(), ...lastTurn };
  }

  /** Files of every conversation except temporary ones. */
  async function listAll(filter: SessionFileFilter, from: number, useIndex = true): Promise<SessionFileList> {
    const listable = () => [...deps.sessions.values()].filter(session => !session.temporary);
    const ahead = await readAhead(listable(), useIndex ? deps.index.view()?.covers : undefined);
    const sessions = listable();
    const indexed = useIndex ? indexedFiles(filter) : undefined;
    const direct: Array<{ id: string; states: string[] }> = [];
    const own = sessions.flatMap(session => {
      if (indexed?.covers(session)) return waitingFileItems(session);
      const facts = unreadFacts(session);
      const { files, states } = (facts && ahead.get(facts)) ?? turnFilesOf(session);
      direct.push({ id: session.id, states });
      // Skip copied requests whose originals remain to prevent duplicate files. An original can go or return while conversations are read ahead.
      return files.flatMap(turn => deps.copyKept(turn) ? [] : turn.items).concat(waitingFileItems(session));
    });
    const stamp = stampOf(own, direct, indexed?.stamp);
    const listed = own.length + (indexed?.listed ?? 0);
    if (filter.since === stamp) return { items: [], total: 0, broken: 0, unchanged: true, stamp, listed, at: new Date().toISOString() };
    const matching = own.filter(item => matchesFilter(item, filter));
    const matched = matching.length + (indexed?.matched ?? 0);
    const answer = async (shown: SessionFileItem[], total: number, broken: number): Promise<SessionFileList> => {
      await place(shown, sessions);
      return { items: shown, total, broken, stamp, listed, at: new Date().toISOString() };
    };
    if (!indexed || matched <= CHECK_ALL) {
      const stored = indexed ? indexed.read(CHECK_ALL, 0) : [];
      if (!stored) return listAll(filter, from, false);
      const { shown, visible, broken } = await checkedPage(matching.concat(stored), filter, from);
      return answer(shown, visible.length, broken);
    }
    // Too many to check them all. Read from the newest and stop once the page is full. `broken` counts the checked files only.
    matching.sort(newestFirst);
    const visible: SessionFileItem[] = [];
    let broken = 0;
    for (let offset = 0, next = 0; visible.length < from + PAGE; offset += PAGE) {
      const stored = indexed.read(PAGE, offset);
      if (!stored) return listAll(filter, from, false);
      // Files newer than the oldest one read so far are complete. On the last page take the rest.
      const until = stored.length === PAGE ? stored[PAGE - 1].createdAt : '';
      const start = next;
      while (next < matching.length && matching[next].createdAt >= until) next++;
      const batch = matching.slice(start, next).concat(stored).sort(newestFirst);
      await check(batch, filter);
      for (const item of batch) {
        if (!item.available) broken++;
        if (item.available || !filter.hideBroken) visible.push(item);
      }
      // A conversation indexed again meanwhile would shift the following pages.
      if (stored.length < PAGE || deps.index.revision() !== indexed.revision) break;
    }
    return answer(visible.slice(from, from + PAGE), filter.hideBroken ? matched - broken : matched, broken);
  }

  /** List only sessions with files in the scope menu, most recent file first. Skip disk access. */
  function counts(): SessionFileCount[] {
    const view = deps.index.view();
    const indexed = view && deps.index.guarded(() => new Map(view.fileSessions(view.skip()).map(row => [row.sessionId, row])));
    const rows: SessionFileCount[] = [];
    for (const session of deps.sessions.values()) {
      if (session.temporary) continue;
      const covered = indexed && view?.covers(session);
      const items = covered ? waitingFileItems(session) : itemsOf(session);
      const stored = covered ? indexed.get(session.id) : undefined;
      const count = items.length + (stored?.count ?? 0);
      if (!count) continue;
      const lastAt = items.reduce((latest, item) => item.createdAt > latest ? item.createdAt : latest, stored?.lastAt ?? '');
      rows.push({ sessionId: session.id, title: session.title, count, lastAt });
    }
    return rows.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  }

  return { list, listAll, counts, usedCopies, unreadable, recordedCopy };
}
