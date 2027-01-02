// Search past requests and results.
// Use closure state, local functions and injected dependencies without importing the service or runtime.
import { asyncReplyDisplay } from '../../shared/async-reply';
import { CHAT_REF_SOURCE } from '../../shared/chat-ref';
import { wire, WireError } from '../../shared/i18n/wire';
import type { FindDetailResult, FindItem } from '../../shared/session-search';
import type { Delegation, FindResult, SearchHit, SearchResult, SearchSession, SearchWhere, Session, Turn } from '../../shared/contracts';
import { redactProviderKeys } from '../provider-accounts';
import { turnsOnce, unreadFacts } from '../turn-facts';
import { clipChars } from './ai-result';
import { childResultsOf, delegationOf, delegationsOf } from '../live-copies';

/** Truncate delegation and child names so each AI result fits the response budget. */
const NAME_CHARS = 40;
/** Include up to 3 delegation and 3 child names of 40 characters each per result. Count remaining names only. */
const LISTED_NAMES = 3;

/** Remote phone read budget in milliseconds. Scan to completion if absent or invalid. */
function budgetOf(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Infinity; }
/** Whether the budget is spent. Reads no clock without a budget: it is asked per conversation and field. */
function overOf(started: number, budget: number): () => boolean { return budget === Infinity ? () => false : () => performance.now() - started > budget; }
/** Conversations passed between two yields when none of them has a match. */
const YIELD_EVERY = 32;
/** Run to completion without yielding for the app window. */
function finishRun<T>(run: Generator<void, T>): T { for (;;) { const step = run.next(); if (step.done) return step.value; } }
/** Yield roughly every 20 ms for expensive remote phone reads. */
async function slicedRun<T>(run: Generator<void, T>): Promise<T> {
  const done = await slicedRunUnless(run, () => false);
  return done as T;
}
/** Like slicedRun, check cancelled before each step and return CANCELLED after abandoning a canceled desktop session search. */
const CANCELLED = Symbol('cancelled');
async function slicedRunUnless<T>(run: Generator<void, T>, cancelled: () => boolean): Promise<T | typeof CANCELLED> {
  let mark = performance.now();
  for (;;) {
    if (cancelled()) { run.return(undefined as T); return CANCELLED; }
    const step = run.next();
    if (step.done) return step.value;
    if (performance.now() - mark > 20) { await new Promise(resolve => setImmediate(resolve)); mark = performance.now(); }
  }
}

/** Normalize the query to NFC and build a case-insensitive substring matcher. */
function searchPattern(query: unknown): { text: string; needle: RegExp } {
  if (typeof query !== 'string') throw new WireError(wire('wireRequests.search.queryInvalid'), '찾을 말을 확인할 수 없어.');
  const text = query.normalize('NFC').trim();
  if (!text || text.length > 200) throw new WireError(wire('wireRequests.search.queryLength'), '찾을 말을 200자 안으로 적어 줘.');
  return { text, needle: new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') };
}

/** Scan chunk length. Yield and check the budget at each boundary even within a single long reply. */
const SEARCH_SLICE = 1 << 16;
type SearchSpot = { index: number; length: number };

/** Initial context length around a match to retain enough visible characters after stripping tags. */
const SNIPPET_REACH = 400;
/** Tag-like tokens to remove from snippet context, such as </invoke> and <parameter name="x">. */
const SNIPPET_TAG = /<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?\/?>/g;
/** Trailing unclosed tag fragments, including tags longer than the window. */
const SNIPPET_TAG_OPEN_TAIL = /<\/?[A-Za-z][^<>]*$/;
const SNIPPET_CHAT_REF = new RegExp(CHAT_REF_SOURCE, 'g');

/**
 * Find the first occurrence in chunks, yielding and checking the budget between chunks of long text.
 * Overlap by the longest possible match (two code units per character) to catch boundary matches. Return 'cut' on budget exhaustion.
 */
function* searchSpot(value: string, needle: RegExp, text: string, over: () => boolean): Generator<void, SearchSpot | null | 'cut'> {
  const reach = text.length * 2;
  for (let start = 0; start === 0 || start < value.length; start += SEARCH_SLICE) {
    if (start > 0) { yield; if (over()) return 'cut'; }
    // Extend split surrogate pairs by one unit at either edge to avoid false matches on isolated halves.
    const lowAt = (at: number) => { const unit = value.charCodeAt(at); return unit >= 0xdc00 && unit <= 0xdfff; };
    const highAt = (at: number) => { const unit = value.charCodeAt(at); return unit >= 0xd800 && unit <= 0xdbff; };
    const from = start > 0 && lowAt(start) && highAt(start - 1) ? start - 1 : start;
    let end = start + SEARCH_SLICE + reach;
    if (end < value.length && highAt(end - 1) && lowAt(end)) end++;
    const found = needle.exec(value.length <= SEARCH_SLICE ? value : value.slice(from, end));
    if (found) return { index: from + found.index, length: found[0].length };
  }
  return null;
}

/** Resume remaining delegations on the next turn after a first match. Regroup from scratch on list replacement or length changes. */
function delegationsByTurn(session: Session) {
  let source: Delegation[] | undefined;
  let size = 0;
  let next = 0;
  const groups = new Map<string, Delegation[]>();
  return function* (turnId: string) {
    const items = delegationsOf(session);
    if (!items?.length) return;
    if (items !== source || items.length !== size) {
      groups.clear();
      source = items;
      size = items.length;
      next = 0;
    }
    const seen = groups.get(turnId);
    if (seen) yield* seen;
    while (next < items.length) {
      const item = items[next++];
      const group = groups.get(item.turnId);
      if (group) group.push(item);
      else groups.set(item.turnId, [item]);
      if (item.turnId === turnId) yield item;
    }
  };
}

/** Searchable fields and positions in display order: request, attachments, extra instructions, reply, result files and delegations. */
export function* searchFields(delegations: (turnId: string) => Iterable<Delegation>, turn: Turn, archivedTasks: () => ReadonlyMap<string, string>, withCode = true): Generator<{ where: SearchWhere; target: string; value: string }> {
  // Search Codex asynchronous answers as user text to exclude tags and call IDs.
  yield { where: 'prompt', target: turn.id, value: asyncReplyDisplay(turn.prompt) };
  for (const file of turn.attachments ?? []) yield { where: 'attachment', target: turn.id, value: file.name.normalize('NFC') };
  for (const steer of turn.steers ?? []) yield { where: 'steer', target: `steer:${steer.id}`, value: asyncReplyDisplay(steer.text) };
  yield { where: 'reply', target: `${turn.id}:reply`, value: turn.reply ?? '' };
  for (const file of turn.resultFiles ?? []) yield { where: 'result', target: `${turn.id}:reply`, value: file.path.normalize('NFC') };
  // Search existing AI action logs for action names, rejection codes, result summaries and reasons without additional storage.
  for (const record of turn.appActions ?? []) yield { where: 'tool', target: `${turn.id}:reply`, value: `${record.action} ${withCode ? record.code ?? '' : ''} ${record.summary} ${record.display?.detail ?? ''}` };
  for (const item of delegations(turn.id)) {
    // Search archived delegation instructions in full, falling back to the in-memory preview for missing rows.
    yield { where: 'delegation', target: `delegation:${item.id}`, value: item.archived?.task ? archivedTasks().get(item.id) ?? item.task : item.task };
  }
}

/** Lazily read archived instructions once per session. */
function onceTasks(read: () => ReadonlyMap<string, string>): () => ReadonlyMap<string, string> {
  let loaded: ReadonlyMap<string, string> | undefined;
  return () => loaded ??= read();
}

/** Call service dependencies wrapped in arrow functions at construction as needed. */
export interface SearchDeps {
  /** All sessions via sessions.values() without copying. */
  sessionList(): Iterable<Session>;
  /** Look up a session by ID via sessions.get. */
  session(id: string): Session | undefined;
  /** Matching records in turn order, false for no candidates, unknown for a full scan. */
  mayContain(text: string, sessions: Session[]): ((at: number) => readonly Turn[] | 'unknown' | false) | undefined;
  /** Whether the original of a copied request remains (copyKept). */
  copyKept(turn: Turn): boolean;
  /** Whether the session is temporary (store.isTemporary). */
  isTemporary(id: string): boolean;
  /** Full archived instructions by delegation ID via store.readDelegationTasks. Read only for sessions containing archived.task delegations. */
  archivedTasks(sessionId: string): ReadonlyMap<string, string>;
  /** Result text prepended to requests by ID from stored detail copies. Read only when present. */
  deliveryTexts(session: Session): ReadonlyMap<string, string>;
}

export function createSearchRequests(deps: SearchDeps) {
  let desktopSearchSeq = 0;

  /**
   * Search titles, working folders, requests, replies, extra instructions, attachment names, result paths and delegation instructions case-insensitively.
   * The index only rules out sessions without the text. The others are scanned. Return up to 50 sessions by latest change, with the 3 latest matches per session and a count of remaining matches.
   */
  function searchSessions(query: unknown): SearchResult { return finishRun(searchRun(query, Infinity)); }

  /**
   * Desktop search matches searchSessions results, order and counts, yielding about every 20 ms to avoid blocking other requests.
   * Cancel previous searches on new input. Return empty truncated results for the UI to discard by ID.
   */
  async function searchSessionsLatest(query: unknown, skip?: unknown, hide = false): Promise<SearchResult> {
    const seq = ++desktopSearchSeq;
    const run = searchRun(query, Infinity, typeof skip === 'number' && Number.isSafeInteger(skip) && skip > 0 ? skip : 0, hide);
    const result = await slicedRunUnless(run, () => seq !== desktopSearchSeq);
    if (result === CANCELLED) return { query: typeof query === 'string' ? query : '', sessions: [], truncated: true, tookMs: 0 };
    return result;
  }


  /**
   * Remote phone search scans within its time budget, checking each request and reporting truncation.
   * Yield about every 20 ms to keep the runtime responsive to streaming desktop replies.
   */
  function searchSessionsSliced(query: unknown, budgetMs: unknown, skip?: unknown, hide = false): Promise<SearchResult> { return slicedRun(searchRun(query, budgetOf(budgetMs), typeof skip === 'number' && Number.isSafeInteger(skip) && skip > 0 ? skip : 0, hide)); }

  /**
   * skip omits initial matching sessions for AI pagination. Apply the 50-session cap only to returned sessions.
   * hide masks entire fields before slicing AI snippets without affecting matching.
   */
  function* searchRun(query: unknown, budget: number, skip = 0, hide = false): Generator<void, SearchResult> {
    const { text, needle } = searchPattern(query);
    const started = performance.now();
    const over = overOf(started, budget);
    const snippet = (value: string, spot: SearchSpot): string => {
      // Keep leading context short so matches fit within two lines in a narrow sidebar.
      // Replace tag-like tokens with spaces while preserving matches even inside tags.
      // Search only a widened window for 14 visible characters before and 70 after the match once tags are removed.
      const matchEnd = spot.index + spot.length;
      const highAt = (text: string, at: number) => { const unit = text.charCodeAt(at); return unit >= 0xd800 && unit <= 0xdbff; };
      const lowAt = (text: string, at: number) => { const unit = text.charCodeAt(at); return unit >= 0xdc00 && unit <= 0xdfff; };
      let from = Math.max(0, spot.index - SNIPPET_REACH);
      let to = Math.min(value.length, matchEnd + SNIPPET_REACH);
      // Extend window edges by one code unit to preserve surrogate pairs.
      if (from > 0 && lowAt(value, from) && highAt(value, from - 1)) from--;
      if (to < value.length && highAt(value, to - 1) && lowAt(value, to)) to++;
      // Restrict further scans to span and at most SNIPPET_REACH preceding characters.
      const span = value.slice(from, to);
      const matchFrom = spot.index - from;
      const matchTo = matchEnd - from;
      // Mark characters for removal except the match itself, even inside a tag.
      let blank: Uint8Array | undefined;
      const erase = (start: number, end: number) => {
        blank ??= new Uint8Array(span.length);
        for (let at = start; at < end; at++) if (at < matchFrom || at >= matchTo) blank[at] = 1;
      };
      SNIPPET_TAG.lastIndex = 0;
      for (let token = SNIPPET_TAG.exec(span); token; token = SNIPPET_TAG.exec(span)) erase(token.index, token.index + token[0].length);
      // At the left edge, remove through the first '>' if it precedes '<' and the last '<' within SNIPPET_REACH preceding characters starts an unclosed tag.
      if (from > 0) {
        const lead = value.slice(Math.max(0, from - SNIPPET_REACH), from);
        const open = lead.lastIndexOf('<');
        if (open >= 0 && lead.indexOf('>', open) < 0 && /^<\/?[A-Za-z]/.test(lead.slice(open) + span.slice(0, 2))) {
          const close = span.indexOf('>');
          const next = span.indexOf('<');
          if (close >= 0 && (next < 0 || close < next)) erase(0, close + 1);
        }
      }
      // Remove trailing unclosed tag fragments, including tags longer than the window.
      // Require '>' before '<' within SNIPPET_REACH following characters to confirm closure outside the window and preserve comparisons like x<y.
      if (to < value.length) {
        const open = SNIPPET_TAG_OPEN_TAIL.exec(span);
        if (open) {
          const trail = value.slice(to, to + SNIPPET_REACH);
          const close = trail.indexOf('>');
          const next = trail.indexOf('<');
          if (close >= 0 && (next < 0 || close < next)) erase(open.index, span.length);
        }
      }
      // Retain only session reference titles before slicing UI snippets. Preserve original references for matching and AI snippets.
      const omitRefSyntax = 2;
      if (!hide && span.includes('@[')) {
        for (const ref of span.matchAll(SNIPPET_CHAT_REF)) {
          blank ??= new Uint8Array(span.length);
          blank[ref.index + 1] = omitRefSyntax;
          blank.fill(omitRefSyntax, ref.index + 2 + ref[1].length, ref.index + ref[0].length);
        }
      }
      // Clean preceding context, match and following context separately to preserve match position.
      const part = (start: number, end: number) => {
        if (!blank) return span.slice(start, end);
        let text = '';
        for (let at = start; at < end; at++) {
          if (blank[at] !== omitRefSyntax) text += blank[at] ? ' ' : span[at];
        }
        return text;
      };
      const before = part(0, matchFrom).replace(/\s+/g, ' ');
      const after = part(matchTo, span.length).replace(/\s+/g, ' ');
      // Shorten by one code unit if truncation splits a surrogate pair.
      let headStart = Math.max(0, before.length - 14);
      if (headStart > 0 && lowAt(before, headStart) && highAt(before, headStart - 1)) headStart++;
      let tailEnd = Math.min(70, after.length);
      if (tailEnd < after.length && highAt(after, tailEnd - 1) && lowAt(after, tailEnd)) tailEnd--;
      const head = before.slice(headStart);
      const tail = after.slice(0, tailEnd);
      // Add '…' where original text continues on either side.
      const cutHead = from > 0 || head.length < before.length;
      const cutTail = to < value.length || tail.length < after.length;
      const body = `${head}${part(matchFrom, matchTo)}${tail}`.replace(/\s+/g, ' ');
      return `${cutHead ? '…' : ''}${body}${cutTail ? '…' : ''}`;
    };
    const results: SearchSession[] = [];
    let truncated = false;
    let skipped = 0;
    // Exclude temporary sessions from sidebar search too.
    const sessions = [...deps.sessionList()].filter(session => !session.temporary);
    // Fixed-width UTC timestamps can differ only at ASCII digit positions.
    if (sessions.every(item => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.updatedAt))) {
      sessions.sort((a, b) => a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);
    } else sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const mayContain = deps.mayContain(text, sessions);
    for (let pos = 0; pos < sessions.length; pos++) {
      const session = sessions[pos];
      // Check the budget per session and field, and yield every few sessions and after each field, to handle many empty sessions or large fields.
      if (pos % YIELD_EVERY === 0) yield;
      if (over()) { truncated = true; break; }
      const titleMatch = needle.test(session.title) || needle.test(session.projectPath.normalize('NFC'));
      // For skipped sessions only confirm a match. Skip requests on title matches and otherwise stop at the first hit.
      const skipping = skipped < skip;
      if (skipping && titleMatch) { skipped++; continue; }
      // Leave the requests of sessions without the text in the database.
      const indexed = mayContain ? mayContain(pos) : 'unknown';
      if (indexed === false && !titleMatch) continue;
      // The turns were read, but all of them may be copies that the loop below passes over.
      yield;
      const turns = indexed === 'unknown' ? turnsOnce(session) : indexed || [];
      const unreadMatch = indexed !== 'unknown' && indexed !== false && !turns.length && !!unreadFacts(session)?.count;
      const hits: SearchHit[] = [];
      let count = 0;
      let cut = false;
      const delegations = delegationsByTurn(session);
      const archivedTasks = onceTasks(() => deps.archivedTasks(session.id));
      // Search newest requests first and follow display order within each request.
      for (let index = turns.length - 1; index >= 0 && !cut && !(skipping && count > 0); index--) {
        const turn = turns[index];
        // Exclude copied requests from global search while their originals remain.
        if (deps.copyKept(turn)) continue;
        for (const { where, target, value } of searchFields(delegations, turn, archivedTasks)) {
          if (over()) { cut = true; break; }
          const spot = value ? yield* searchSpot(value, needle, text, over) : null;
          yield;
          if (spot === 'cut') { cut = true; break; }
          if (!spot) continue;
          count++;
          if (skipping) break;
          if (hits.length >= 3) continue;
          const shown = hide ? redactProviderKeys(value) : value;
          let at = spot;
          if (shown !== value) {
            // Locate the match again in masked text. Use the beginning if masking concealed it.
            const again = yield* searchSpot(shown, needle, text, () => false);
            at = again && again !== 'cut' ? again : { index: 0, length: 0 };
          }
          hits.push({ turnId: turn.id, target, where, snippet: snippet(shown, at), at: turn.createdAt });
        }
      }
      if (count || titleMatch || unreadMatch) {
        if (skipped < skip) skipped++;
        else if (results.length >= 50) { truncated = true; break; }
        else results.push({ sessionId: session.id, title: hide ? redactProviderKeys(session.title) : session.title, engine: session.engine ?? 'codex', updatedAt: session.updatedAt, titleMatch, hits,
          more: Math.max(0, count - hits.length) });
      }
      // Include the current session and report truncation if the budget expires mid-session.
      if (cut) { truncated = true; break; }
    }
    // Omit sessions deleted while yielding.
    const alive = results.filter(item => deps.session(item.sessionId) !== undefined);
    return { query: text, sessions: alive, truncated, tookMs: Math.round(performance.now() - started), ...(skip > 0 ? { skipped: skip } : {}) };
  }

  /**
   * Search the open session including requests outside the UI's loaded window.
   * Return matching request IDs oldest first using the same fields as session search.
   */
  function findInSession(sessionId: unknown, query: unknown): FindResult { return finishRun(findRun(sessionId, query, Infinity)); }

  /** Remote phone search within a session yields like session search and reports truncation with matches found within budget. */
  function findInSessionSliced(sessionId: unknown, query: unknown, budgetMs: unknown): Promise<FindResult> {
    // This route is always remote. Report temporary sessions as unavailable.
    if (typeof sessionId === 'string' && deps.isTemporary(sessionId)) return Promise.reject(new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.'));
    return slicedRun(findRun(sessionId, query, budgetOf(budgetMs)));
  }

  /**
   * AI in-session search includes prepended result text and reports matching fields and which requests carried results.
   * Empty queries return every request carrying results. Read results once only if present, without changing requests in memory.
   */
  function findInSessionDetailed(sessionId: unknown, query: unknown): FindDetailResult {
    const found = finishRun(findRun(sessionId, query, Infinity, true));
    return { query: found.query, sessionId: found.sessionId, items: found.items ?? [], ...(found.truncated ? { truncated: true } : {}) };
  }

  function* findRun(sessionId: unknown, query: unknown, budget: number, detail = false): Generator<void, FindResult & { items?: FindItem[] }> {
    const session = typeof sessionId === 'string' ? deps.session(sessionId) : undefined;
    if (!session) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    const listing = detail && typeof query === 'string' && !query.trim();
    const { text, needle } = listing ? { text: '', needle: /(?:)/ } : searchPattern(query);
    const started = performance.now();
    const over = overOf(started, budget);
    const turnIds: string[] = [];
    const items: FindItem[] = [];
    let truncated = false;
    const delegations = delegationsByTurn(session);
    const archivedTasks = onceTasks(() => deps.archivedTasks(session.id));
    let delivered: ReadonlyMap<string, string> | undefined;
    outer: for (const turn of session.turns) {
      const where: FindItem['where'] = [];
      if (!listing) for (const field of searchFields(delegations, turn, archivedTasks, detail)) {
        if (over()) { truncated = true; break outer; }
        const spot = yield* searchSpot(field.value, needle, text, over);
        yield;
        if (spot === 'cut') { truncated = true; break outer; }
        if (spot) { where.push(field.where); break; }
      }
      if (detail && turn.delivery) {
        if (over()) { truncated = true; break; }
        if (!listing) delivered ??= deps.deliveryTexts(session);
        const spot = listing ? null : yield* searchSpot(delivered?.get(turn.id) ?? '', needle, text, over);
        yield;
        if (spot === 'cut') { truncated = true; break; }
        if (listing || spot) where.push('delivery');
      }
      if (!where.length) continue;
      turnIds.push(turn.id);
      if (detail) items.push({ turnId: turn.id, where, ...(turn.delivery ? { delivery: {
        chars: turn.delivery.chars,
        delegationCount: turn.delivery.delegationIds.length - (turn.delivery.childIds?.length ?? 0),
        childCount: turn.delivery.childIds?.length ?? 0,
        delegations: turn.delivery.delegationIds.filter(id => !turn.delivery?.childIds?.includes(id)).slice(0, LISTED_NAMES).map(id => { const item = delegationOf(session, id); return { id, name: clipChars(item?.description || item?.task || id, NAME_CHARS) }; }),
        children: (turn.delivery.childIds ?? []).flatMap(id => { const result = childResultsOf(session)?.find(one => one.id === id); return result ? [{ id: result.childSessionId, title: clipChars(result.childTitle, NAME_CHARS) }] : []; }).slice(0, LISTED_NAMES),
      } } : {}) });
    }
    // Discard the search if the session disappeared while yielding.
    if (deps.session(session.id) === undefined) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    return { query: text, sessionId: session.id, turnIds, ...(detail ? { items } : {}), ...(truncated ? { truncated: true } : {}) };
  }

  // The runtime calls eight methods via service.search. Keep remaining functions private.
  return {
    searchSessions,
    searchSessionsLatest,
    searchSessionsSliced,
    findInSession,
    findInSessionDetailed,
    findInSessionSliced,
  };
}

export type SearchRequests = ReturnType<typeof createSearchRequests>;
