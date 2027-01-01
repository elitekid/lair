import { createHash } from 'node:crypto';
import { asyncReplyDisplay } from '../shared/async-reply';
import type { Session, Turn } from '../shared/contracts';
import { fileKind, normalizeQuery } from '../shared/file-types';
import { UI_LANGUAGES } from '../shared/i18n/core';
import { foldText } from './fold-text';
import { delegationsOf, recoveryOf } from './live-copies';
import { searchFields } from './requests/search';
import { turnFileItems } from './session-file-items';
import { PackUnreadable } from './pack-reader';
import { openIndex, type ContentRows, type FileQuery, type IndexDoc, type IndexFileStore } from './store-native-index';
import { turnsOnce, unreadFacts } from './turn-facts';

interface ContentIndexDeps {
  path: string;
  rows: ContentRows;
  sessions: ReadonlyMap<string, Session>;
  /** Storage errors and shutdown. */
  paused(): boolean;
}

/** Startup finishes first. A search or file list before that opens the index itself. */
const OPEN_MS = 5_000;
const CHECK_MS = 30_000;
/** Bytes of turns read at a time. */
const STEP_BYTES = 256 * 1024;
/** Small conversations share one step until it has taken this long. */
const STEP_MS = 10;
const REST_MIN_MS = 20;
/** Rest this many times as long as the step took. */
const REST_RATIO = 3;
/** Different three-letter pieces of the words to look up. More only narrow the candidates further. */
const PIECES_MAX = 32;
/** Save number of a conversation whose first reading is not over. No stored conversation has it. */
const UNFINISHED = -1;

const printOf = (text: string) => createHash('sha1').update(text).digest('base64');
/** The blank lines at the end give the last one and two letters a three-letter piece of their own. */
const indexed = (text: string) => `${foldText(text).replaceAll('\0', ' ')}\n\n`;

function turnDoc(session: Session, key: string, record: string, print: string): IndexDoc {
  const turn = JSON.parse(record) as Turn;
  const words: string[] = [];
  for (const { value } of searchFields(() => [], turn, () => new Map())) if (value) words.push(value);
  // Answers to asynchronous questions are shown, and searched, with labels in the UI language.
  for (const text of [turn.prompt, ...(turn.steers ?? []).map(steer => steer.text)]) for (const language of UI_LANGUAGES) {
    const shown = asyncReplyDisplay(text, language);
    if (shown !== text) words.push(shown);
  }
  const origin = turn.copiedFrom ? `${turn.copiedFrom.sessionId}/${turn.copiedFrom.turnId}` : '';
  const files = turnFileItems({ id: session.id, title: '' }, turn, Number(key)).map(({ sessionTitle: _title, ...item }) => ({
    at: item.createdAt, kind: item.kind, changed: item.change ? 1 as const : 0 as const, fileKind: fileKind(item.name),
    needle: `${normalizeQuery(item.name)}\n${normalizeQuery(item.path)}`, origin, copy: item.mode === 'copy' ? item.attachmentId ?? '' : '', item: JSON.stringify(item),
  }));
  return { key, turn: turn.id, print, text: indexed(words.join('\n')), files };
}

/** An expression that every text containing the words matches, or the range of three-letter pieces that start with one or two letters. */
function lookup(text: string): { expression: string; range: [string, string] } | undefined {
  if (/\0|\p{Surrogate}/u.test(text)) return undefined;
  const letters = [...foldText(text)];
  if (letters.length < 3) { const start = letters.join(''); return { expression: '', range: [start, `${start}\u{10FFFF}`] }; }
  const pieces = new Set<string>();
  for (let at = 0; at + 3 <= letters.length && pieces.size < PIECES_MAX; at++) pieces.add(letters.slice(at, at + 3).join(''));
  return { expression: [...pieces].map(piece => `"${piece.replaceAll('"', '""')}"`).join(' AND '), range: ['', ''] };
}

/**
 * Keeps index.sqlite in step with the stored turns. Only conversations whose turns are not in memory are indexed: the others are read directly,
 * so finishing a reply costs nothing here. A conversation counts as indexed only while its save number is the one it was read at.
 */
export function createContentIndex(deps: ContentIndexDeps) {
  let store: IndexFileStore | undefined;
  /** Save number each conversation was indexed at. */
  let done = new Map<string, number>();
  let revision = Date.now();
  /** Counts changes to the save numbers in the index. */
  let edition = 0;
  // A fill can replace rowids between search slices, before finish updates the save number.
  let generation = 0;
  const rewritten = new WeakMap<Session, number>();
  let stopped = false;
  /** Conversations with a record the index cannot read. They are read directly until they change. */
  const unreadable = new Map<string, number>();
  let run: Generator<void, void> | undefined;

  function* fill(target: IndexFileStore): Generator<void, void> {
    const seqs = deps.rows.seqs();
    for (const id of [...done.keys()]) {
      if (seqs.has(id)) continue;
      target.remove(id);
      edition++;
      done.delete(id);
      revision++;
      yield;
    }
    for (const [id, seq] of seqs) {
      const session = deps.sessions.get(id);
      if (!session || session.temporary || done.get(id) === seq || unreadable.get(id) === seq || !unreadFacts(session)) continue;
      const prints = target.prints(id);
      const keys: string[] = [];
      let changed = false;
      const put = (docs: IndexDoc[]) => {
        if (!docs.length) return;
        // Rows without a save number belong to nobody: they would be listed twice and outlive the conversation.
        if (!done.has(id)) { target.finish(id, UNFINISHED, []); edition++; done.set(id, UNFINISHED); }
        rewritten.set(session, ++generation);
        target.put(id, docs);
        changed = true;
      };
      try {
        for (let from = 0; ;) {
          const rows = deps.rows.turns(id, from, STEP_BYTES);
          if (!rows.length) break;
          from = Number(rows[rows.length - 1][0]) + 1;
          put(rows.flatMap(([key, , record]) => {
            keys.push(key);
            const print = printOf(record);
            return prints.get(key) === print ? [] : [turnDoc(session, key, record, print)];
          }));
          yield;
        }
        put(deps.rows.delegations(id).flatMap(([delegation, task]) => {
          const key = `d:${delegation}`;
          keys.push(key);
          const print = printOf(task);
          return prints.get(key) === print ? [] : [{ key, turn: '', print, text: indexed(task), files: [] }];
        }));
      } catch (error) {
        // The archive drive is not connected. Keep what the index has and read the conversation on a later pass.
        if (error instanceof PackUnreadable && error.problem === 'folder-missing') continue;
        console.warn('Lair search index skipped a conversation', error);
        unreadable.set(id, seq);
        continue;
      }
      rewritten.set(session, ++generation);
      target.finish(id, seq, keys);
      edition++;
      done.set(id, seq);
      if (changed || prints.size !== keys.length) revision++;
      yield;
    }
  }

  function open(): IndexFileStore {
    if (!store) {
      store = openIndex(deps.path);
      done = store.indexed();
    }
    return store;
  }

  function step(): void {
    if (stopped) return;
    let rest = CHECK_MS;
    if (!deps.paused()) {
      const started = performance.now();
      try {
        run ??= fill(open());
        let more = !run.next().done;
        while (more && performance.now() - started < STEP_MS) more = !run.next().done;
        if (more) rest = Math.max(REST_MIN_MS, (performance.now() - started) * REST_RATIO);
        else run = undefined;
      } catch (error) {
        // Without the index, search and file lists read the turns.
        console.warn('Lair search index stopped', error);
        stop();
        return;
      }
    }
    timer = setTimeout(step, rest).unref();
  }
  let timer = setTimeout(step, OPEN_MS).unref();

  function stop(): void {
    stopped = true;
    clearTimeout(timer);
    store?.close();
    store = undefined;
  }

  /** What the index can answer right now, or undefined when everything has to be read directly. */
  function view() {
    if (stopped || deps.paused()) return undefined;
    const target = open();
    const stale = deps.rows.stale(deps.path, edition);
    const covers = (session: Session) => !!unreadFacts(session) && done.has(session.id) && !stale.has(session.id);
    return {
      revision, covers,
      /** Indexed conversations it cannot answer for: gone, in memory or changed since. */
      skip: () => [...done.keys()].filter(id => { const session = deps.sessions.get(id); return !session || session.temporary || !covers(session); }),
      origins: () => target.origins(),
      fileCount: (query: FileQuery) => target.fileCount(query),
      files: (query: FileQuery, limit: number, offset: number) => target.files(query, limit, offset),
      fileSessions: (skip: string[]) => target.fileSessions(skip),
      copies: (skip: string[]) => target.copies(skip),
    };
  }

  function matchingTurns(target: IndexFileStore, session: Session, keys: string[]): readonly Turn[] {
    const facts = unreadFacts(session);
    if (!facts || facts.open || recoveryOf(session)) return turnsOnce(session);
    const positions = new Set<number>();
    const tasks = new Set<string>();
    for (const key of keys) {
      if (key.startsWith('d:')) tasks.add(key.slice(2));
      else positions.add(Number(key));
    }
    if (tasks.size) {
      const ids = (delegationsOf(session) ?? []).filter(item => tasks.has(item.id)).map(item => item.turnId);
      if (ids.length !== tasks.size) return turnsOnce(session);
      const delegated = guarded(() => target.positions(session.id, ids));
      if (!delegated || delegated.length < new Set(ids).size) return turnsOnce(session);
      for (const key of delegated) positions.add(Number(key));
    }
    if (!positions.size) return turnsOnce(session);
    try {
      const records = deps.rows.records(session.id, done.get(session.id)!, [...positions]);
      if (records.length === positions.size) return records;
    } catch (error) {
      if (error instanceof PackUnreadable) return [];
    }
    return turnsOnce(session);
  }

  /** Only the current batch and its search bitmap live across yields. */
  function mayContain(text: string, sessions: Session[]) {
    const words = lookup(text);
    const now = words && view();
    if (!now) return undefined;
    const snapshot = generation;
    const target = store!;
    const { bits, cells } = target.match(words.expression, words.range);
    const found = new Map<string, string[]>();
    function group(pairs: string[]) {
      found.clear();
      for (let i = 0; i < pairs.length; i += 2) {
        const keys = found.get(pairs[i]);
        if (keys) keys.push(pairs[i + 1]);
        else found.set(pairs[i], [pairs[i + 1]]);
      }
    }
    group(cells);
    let end = 0;
    return (at: number): readonly Turn[] | false | 'unknown' => {
      const session = sessions[at];
      if (stopped || deps.paused() || !now.covers(session)) return 'unknown';
      if (generation !== snapshot && ((rewritten.get(session) ?? 0) > snapshot || deps.sessions.get(session.id) !== session)) return 'unknown';
      if (bits.length && at >= end) {
        // A search lists 50 conversations, so common words end in a small first batch.
        end = at + (end ? 256 : 64);
        const pairs = guarded(() => target.batch(sessions.slice(at, end).map(item => item.id), bits));
        if (!pairs) return 'unknown';
        group(pairs);
      }
      const keys = found.get(session.id);
      if (!keys) return false;
      return matchingTurns(target, session, keys);
    };
  }

  /** Errors in the index never fail a request: drop it and read directly. */
  function guarded<T>(read: () => T | undefined): T | undefined {
    try { return read(); }
    catch (error) {
      console.warn('Lair search index stopped', error);
      stop();
      return undefined;
    }
  }

  return { view: () => guarded(view), mayContain: (text: string, sessions: Session[]) => guarded(() => mayContain(text, sessions)), guarded, revision: () => revision, stop };
}
export type ContentIndex = ReturnType<typeof createContentIndex>;
