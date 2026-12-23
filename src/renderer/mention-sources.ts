// Three additional composer @ categories cover terminals, changes and notes.
// Build candidates, helper text and attachments after selection here. mention.ts just calls this module.
// Avoid importing UI modules that cycle through composer.ts such as terminal-chat and result-card. Receive their data through the mention.ts host.
// sourceEntries synchronously reads only UI memory (host terminals, files from this reply and local caches).
// refreshSources queries disk, Git and search separately after input. Read terminal output, note bodies and per-file diffs only after selection.
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import type { ChangeEntry, ChangesList, NoteSearchHit, NoteSummary } from '../shared/contracts.js';
import { matchScore } from '../logic/search-match.js';
import type { Range } from './md-changes/diff.js';
import type { TurnFileRow } from './composer-sources.js';
import { formatRelativeTime, messageOf } from './util.js';

export type MentionKind = 'terminal' | 'changes' | 'note';

/** One open terminal pane supplied by the host from UI state. */
export interface SourceTerminal { id: string; label: string; running: boolean; lastOutputAt: number | null }
/** Candidate row identified within its kind by terminal ID, 'all'/'turn' or note ID. */
export interface SourceRow { kind: MentionKind; id: string; title: string; meta: string }
/** One candidate or a trailing More row for its kind, with more counting hidden items. */
export interface SourceEntry { kind: MentionKind; row?: SourceRow; more?: number }
/**
 * Attachment path bound by the host to the conversation ID and attachment lock at selection time. notify reports failures and empty results.
 * fileName builds names for .txt and .md attachments.
 */
/** Read text held by the notepad including unsaved edits, or undefined if absent. The notepad registers this on load to avoid a composer import cycle. */
let heldNoteBody: (id: string) => string | undefined = () => undefined;
export function registerHeldNoteBody(read: (id: string) => string | undefined): void { heldNoteBody = read; }
export interface SourceSink {
  text(name: string, text: string): Promise<void>;
  terminal(id: string): Promise<void>;
  fileName(base: string, ext: '.txt' | '.md'): string;
  notify(message: string): void;
}
export interface SourceInput {
  filter: string;
  tokens: string[];
  folder: string;
  /** Category expanded via More */
  expanded: MentionKind | null;
  terminals: SourceTerminal[];
  turnFiles: TurnFileRow[];
  /** Skip candidates hidden by snapshot.viewOptions.mentionHidden settings. */
  hidden: readonly string[];
  /** Category selected with Tab. Expand only this category and retain input as its search filter. */
  pick?: MentionKind;
}

const KINDS: MentionKind[] = ['terminal', 'changes', 'note'];
const EMPTY_PER_KIND = 2;
const TYPED_PER_KIND = 5;
/** Maximum shown at once for an exact category name or expansion via More. Omit More at this limit. */
const LONG_PER_KIND = 200;
const NOTES_TTL_MS = 10_000;
const CHANGES_TTL_MS = 10_000;
const HITS_KEPT = 30;
const MAX_DIFF_FILES = 40;
const MAX_DIFF_CHARS = 300_000;
const MAX_FILE_CHARS = 60_000;
const CONTEXT_LINES = 3;

const HEAD: Record<MentionKind, { key: 'composer.mention.terminals' | 'composer.mention.changes' | 'composer.mention.notes'; icon: string }> = {
  terminal: { key: 'composer.mention.terminals', icon: 'terminal-window' },
  changes: { key: 'composer.mention.changes', icon: 'git-branch' },
  note: { key: 'composer.mention.notes', icon: 'note-pencil' },
};

/** Group heading and icon name. */
export function sourceHead(kind: MentionKind): { text: string; icon: string } {
  return { text: composerText(HEAD[kind].key), icon: HEAD[kind].icon };
}

/** Settings category name (plural in English). Recognize both this and the group heading even when different. */
const SETTING_NAME: Record<MentionKind, 'shell.mentionKind.terminal' | 'shell.mentionKind.changes' | 'shell.mentionKind.note'> = {
  terminal: 'shell.mentionKind.terminal', changes: 'shell.mentionKind.changes', note: 'shell.mentionKind.note',
};

/** Expand only the category matching the exact heading or settings name for terminals, changes or notes. Never match hidden categories even by name. */
export function kindFromFilter(filter: string, hidden: readonly string[] = []): MentionKind | undefined {
  const typed = filter.trim().toLowerCase();
  if (!typed) return undefined;
  return KINDS.find(kind => !hidden.includes(kind) && [composerText(HEAD[kind].key), shellText(SETTING_NAME[kind])].some(name => name.toLowerCase() === typed));
}

// In-memory caches for this app session populated only by refreshSources.

let noteList: NoteSummary[] | null = null;
let noteListAt = 0;
let noteHits: { query: string; hits: NoteSearchHit[] } | null = null;
const changeCache = new Map<string, { at: number; list: ChangesList }>();

const folderKey = (folder: string) => folder.replace(/[\\/]+$/, '');

function changeEntries(folder: string) {
  const list = folder ? changeCache.get(folderKey(folder))?.list : undefined;
  return list?.git === 'ok' ? list.entries : [];
}

function terminalRows(input: SourceInput): SourceRow[] {
  const byRecent = (a: SourceTerminal, b: SourceTerminal) => Number(b.running) - Number(a.running) || (b.lastOutputAt ?? 0) - (a.lastOutputAt ?? 0);
  return input.terminals.filter(item => matchScore(input.tokens, item.label) >= 0).sort(byRecent).map(item => ({
    kind: 'terminal' as const, id: item.id, title: item.label,
    meta: item.running ? composerText('composer.mention.terminalRunning') : item.lastOutputAt ? formatRelativeTime(item.lastOutputAt) : composerText('composer.mention.terminalEnded'),
  }));
}

function changeRows(input: SourceInput): SourceRow[] {
  const rows: SourceRow[] = [];
  const entries = changeEntries(input.folder);
  if (entries.length) {
    const added = entries.reduce((sum, entry) => sum + (entry.added ?? 0), 0);
    const removed = entries.reduce((sum, entry) => sum + (entry.removed ?? 0), 0);
    const title = composerText('composer.mention.changesAll');
    // Search titles and changed filenames so a filename alone can surface this row.
    if (matchScore(input.tokens, `${title} ${entries.map(entry => entry.rel).join(' ')}`) >= 0) {
      // Count files present in both staged and unstaged changes only once.
      rows.push({ kind: 'changes', id: 'all', title, meta: composerText('composer.mention.changesStat', { added, removed, files: new Set(entries.map(entry => entry.path)).size }) });
    }
  }
  if (input.turnFiles.length) {
    const title = composerText('composer.mention.changesTurn');
    if (matchScore(input.tokens, `${title} ${input.turnFiles.map(file => file.path).join(' ')}`) >= 0) {
      rows.push({ kind: 'changes', id: 'turn', title, meta: composerText('composer.mention.filesCount', { files: input.turnFiles.length }) });
    }
  }
  return rows;
}

/** Return up to limit note candidates and the total. For empty @ read only the first limit entries from the recency-ordered cache without sorting. */
function noteRows(input: SourceInput, limit: number): { rows: SourceRow[]; total: number } {
  const untitled = composerText('composer.mention.noteUntitled');
  const rowOf = (row: { id: string; title: string; updatedAt: number }): SourceRow => ({ kind: 'note', id: row.id, title: row.title || untitled, meta: formatRelativeTime(row.updatedAt) });
  const all = noteList ?? [];
  if (!input.tokens.length) return { rows: all.slice(0, limit).map(rowOf), total: all.length };
  const listed = all.map(note => ({ id: note.id, title: note.title, updatedAt: note.updatedAt, value: matchScore(input.tokens, note.title) }))
    .filter(row => row.value >= 0).sort((a, b) => b.value - a.value || b.updatedAt - a.updatedAt);
  // Append body matches only for notes missing from title matches. Search asynchronously after input and use only results for the same query.
  const seen = new Set(listed.map(row => row.id));
  const live = new Set(all.map(note => note.id));
  const found = noteHits?.query === input.filter.trim() ? noteHits.hits.filter(hit => !seen.has(hit.id) && live.has(hit.id)) : [];
  const merged = [...listed, ...found];
  return { rows: merged.slice(0, limit).map(rowOf), total: merged.length };
}

/** Whether note body search is pending. Keep waiting for @ queries containing spaces even with an empty list. Return false for hidden notes, category names alone or slash queries because they skip search. */
export function noteSearchPending(filter: string, hidden: readonly string[], explicit = false): boolean {
  const query = filter.trim();
  return Boolean(query) && !filter.includes('/') && !hidden.includes('note') && (explicit || !kindFromFilter(filter, hidden)) && noteHits?.query !== query;
}

/**
 * Build rows synchronously from UI memory alone without IPC, disk or Git.
 * Put active terminals and nonempty changes first in hot. Insert rest between MCP and conversations.
 * For a category name alone (only), expand just that category in hot. Show two per category for empty @ or five with text, appending More for overflow.
 */
export function sourceEntries(input: SourceInput): { hot: SourceEntry[]; rest: SourceEntry[]; only: boolean } {
  const onlyKind = input.pick ?? kindFromFilter(input.filter, input.hidden);
  const query: SourceInput = onlyKind && !input.pick ? { ...input, tokens: [] } : input;
  const hotKinds = new Set<MentionKind>();
  if (input.terminals.some(item => item.running)) hotKinds.add('terminal');
  if (changeEntries(input.folder).length || input.turnFiles.length) hotKinds.add('changes');
  const hot: SourceEntry[] = [];
  const rest: SourceEntry[] = [];
  for (const kind of onlyKind ? [onlyKind] : KINDS.filter(item => !input.hidden.includes(item))) {
    const long = Boolean(onlyKind) || input.expanded === kind;
    const limit = long ? LONG_PER_KIND : input.tokens.length ? TYPED_PER_KIND : EMPTY_PER_KIND;
    const built = kind === 'note' ? noteRows(query, limit) : (rows => ({ rows, total: rows.length }))(kind === 'terminal' ? terminalRows(query) : changeRows(query));
    const entries: SourceEntry[] = built.rows.slice(0, limit).map(row => ({ kind, row }));
    // Show expanded categories up to LONG_PER_KIND at once. Omit ineffective More rows at the cap.
    if (built.total > limit && !long) entries.push({ kind, more: built.total - limit });
    (onlyKind || hotKinds.has(kind) ? hot : rest).push(...entries);
  }
  return { hot, rest, only: Boolean(onlyKind) };
}

function sourceSignature(): string {
  const notes = noteList ? noteList.map(note => `${note.id}:${note.revision}`).join(',') : '-';
  const hits = noteHits ? `${noteHits.query}:${noteHits.hits.map(hit => hit.id).join(',')}` : '-';
  const changes = [...changeCache].map(([folder, value]) => `${folder}:${value.list.git}:${value.list.entries.map(entry => `${entry.path}:${entry.group}:${entry.added ?? 0}:${entry.removed ?? 0}`).join(',')}`).join(';');
  return `${notes}|${hits}|${changes}`;
}

/**
 * Asynchronously refresh notes, note body search and folder Git changes after input. Skip fresh caches.
 * Ignore failures silently, preserving caches and other selectable candidates. Return true if results could change the UI.
 * Avoid duplicate pending requests. Update each cache only from its newest request ID. The caller in mention.ts uses its own ID for rendering.
 */
export type RefreshInput = { folder: string; query: string; hidden: readonly string[]; /** Category fixed by typing its name alone. Query only that category. */ only?: MentionKind };

// Reuse identical pending requests. Cache only the latest request ID to prevent stale responses overwriting newer data.
let running: { sig: string; promise: Promise<boolean> } | null = null;
let noteListReq = 0;
let noteHitsReq = 0;
let changeReq = 0;
const changeLatest = new Map<string, number>();
const changeInflight = new Map<string, Promise<void>>();

export function refreshSources(input: RefreshInput): Promise<boolean> {
  const sig = `${folderKey(input.folder)}\n${input.query}\n${input.hidden.join(',')}\n${input.only ?? ''}`;
  if (running?.sig === sig) return running.promise;
  const promise: Promise<boolean> = fetchSources(input).finally(() => { if (running?.promise === promise) running = null; });
  running = { sig, promise };
  return promise;
}

async function fetchSources(input: RefreshInput): Promise<boolean> {
  const now = Date.now();
  const jobs: Promise<void>[] = [];
  // Skip note list, body search and Git changes IPC for hidden categories and those excluded by a fixed selection.
  const wants = (kind: MentionKind) => !input.hidden.includes(kind) && (!input.only || input.only === kind);
  if (wants('note') && (!noteList || now - noteListAt > NOTES_TTL_MS)) {
    const mine = ++noteListReq;
    // Cache newest first so empty @ can read from the front without sorting everything.
    jobs.push(Promise.resolve().then(() => window.lair.listNotes()).then(list => { if (mine === noteListReq) { noteList = [...list].sort((a, b) => b.updatedAt - a.updatedAt); noteListAt = Date.now(); noteHits = null; } }, () => undefined));
  }
  if (wants('note') && input.query && noteHits?.query !== input.query) {
    const query = input.query;
    const mine = ++noteHitsReq;
    // Cache failures as completed searches with no results so the waiting popup can close.
    jobs.push(Promise.resolve().then(() => window.lair.searchNotes(query)).then(hits => { if (mine === noteHitsReq) noteHits = { query, hits: hits.slice(0, HITS_KEPT) }; }, () => { if (mine === noteHitsReq) noteHits = { query, hits: [] }; }));
  }
  if (input.folder && wants('changes')) {
    const key = folderKey(input.folder);
    // Remove expired entries for other folders on access. Fresh responses replace this folder's entry.
    for (const [folder, value] of changeCache) if (folder !== key && now - value.at > CHANGES_TTL_MS) changeCache.delete(folder);
    const hit = changeCache.get(key);
    if (!hit || now - hit.at > CHANGES_TTL_MS) {
      // Wait for an existing list request for the same folder when only the query changed.
      let flying = changeInflight.get(key);
      if (!flying) {
        const mine = ++changeReq;
        changeLatest.set(key, mine);
        flying = Promise.resolve().then(() => window.lair.changes({ kind: 'list', folder: input.folder })).then(result => {
          if (changeLatest.get(key) !== mine) return;
          changeLatest.delete(key);
          if (result.list) changeCache.set(key, { at: Date.now(), list: result.list });
        }, () => { if (changeLatest.get(key) === mine) changeLatest.delete(key); }).finally(() => { changeInflight.delete(key); });
        changeInflight.set(key, flying);
      }
      jobs.push(flying);
    }
  }
  if (!jobs.length) return false;
  // Responses enter the cache after the next microtask, so this read captures the pre-query state.
  const before = sourceSignature();
  await Promise.all(jobs);
  return sourceSignature() !== before;
}

// After selection, read the content and attach it to this conversation.

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Build a unified diff for one file with three context lines each side and nearby hunks merged. Return empty text for no changes.
 * oldLabel is the previous path for renames and defaults to label. Report a final newline difference alone on one line when all lines match.
 */
function unifiedDiff(label: string, oldLabel: string, before: string, after: string, diffItems: (a: string[], b: string[]) => Range[]): string {
  const a = splitLines(before);
  const b = splitLines(after);
  const ranges = diffItems(a, b);
  const headers = [`--- a/${oldLabel}`, `+++ b/${label}`];
  if (!ranges.length) return before === after ? '' : [...headers, `# ${composerText('composer.mention.diffEol')}`].join('\n');
  const out = headers;
  let from = 0;
  while (from < ranges.length) {
    let to = from;
    while (to + 1 < ranges.length && ranges[to + 1].fromA - ranges[to].toA <= CONTEXT_LINES * 2) to++;
    const first = ranges[from];
    const last = ranges[to];
    const startA = Math.max(0, first.fromA - CONTEXT_LINES);
    const startB = startA + (first.fromB - first.fromA);
    const endA = Math.min(a.length, last.toA + CONTEXT_LINES);
    const body: string[] = [];
    let at = startA;
    let removed = 0;
    let added = 0;
    for (let index = from; index <= to; index++) {
      const range = ranges[index];
      for (; at < range.fromA; at++) body.push(` ${a[at]}`);
      for (let line = range.fromA; line < range.toA; line++) body.push(`-${a[line]}`);
      for (let line = range.fromB; line < range.toB; line++) body.push(`+${b[line]}`);
      removed += range.toA - range.fromA;
      added += range.toB - range.fromB;
      at = range.toA;
    }
    for (; at < endA; at++) body.push(` ${a[at]}`);
    const lengthA = endA - startA;
    out.push(`@@ -${startA + 1},${lengthA} +${startB + 1},${lengthA - removed + added} @@`, ...body);
    from = to + 1;
  }
  return out.join('\n');
}

/** Working file byte size for an unstaged entry only when stamp has modification-time:size format. Return null if unknown. */
function workFileSize(entry: ChangeEntry): number | null {
  const match = entry.group === 'unstaged' ? /^\d+:(\d+)$/.exec(entry.stamp ?? '') : null;
  return match ? Number(match[1]) : null;
}

/** Combine all working folder Git changes into one text with per-file unstaged and staged diffs. Return null if nothing can be attached. */
async function changesDiff(folder: string, sink: SourceSink): Promise<string | null> {
  const list = (await window.lair.changes({ kind: 'list', folder })).list;
  const entries = list?.git === 'ok' ? list.entries : [];
  if (!entries.length) { sink.notify(composerText('composer.mention.changesEmpty')); return null; }
  // Load diff computation lazily here at first use to keep it off the list opening path.
  const { diffItems } = await import('./md-changes/diff.js');
  const parts: string[] = [];
  let total = 0;
  const done = new Set<string>();
  const cutPaths = new Set<string>();
  const seenPath = new Set<string>();
  const both = new Set<string>();
  for (const entry of entries) { if (seenPath.has(entry.path)) both.add(entry.path); seenPath.add(entry.path); }
  for (const entry of entries) {
    // Apply file count and total length limits before reading. Count staged and unstaged entries for the same path as one file.
    if (total >= MAX_DIFF_CHARS || (!done.has(entry.path) && done.size >= MAX_DIFF_FILES)) { if (!done.has(entry.path)) cutPaths.add(entry.path); continue; }
    done.add(entry.path);
    const label = entry.rel;
    // Label each diff on one line when a file has both staged and unstaged changes.
    const side = both.has(entry.path) ? `# ${composerText(entry.group === 'unstaged' ? 'composer.mention.diffUnstaged' : 'composer.mention.diffStaged')}` : '';
    const renamed = entry.oldPath && entry.oldPath !== entry.path ? `# ${composerText('composer.mention.diffRenamed', { from: entry.oldRel ?? entry.oldPath, to: label })}` : '';
    // Character count is at least bytes divided by three, so detect oversized files before reading.
    const size = workFileSize(entry);
    const tooBig = size !== null && size / 3 > MAX_FILE_CHARS;
    const view = entry.binary || entry.submodule || tooBig ? undefined : (await window.lair.changes({ kind: 'read', folder, path: entry.path, group: entry.group })).view;
    const text = view?.viewable && view.original.length + view.current.length <= MAX_FILE_CHARS ? unifiedDiff(label, entry.oldRel ?? label, view.original, view.current, diffItems) : '';
    const part = [side, renamed, text].filter(Boolean).join('\n') || `# ${composerText('composer.mention.diffSkipped', { path: label })}`;
    parts.push(part);
    total += part.length;
  }
  // Include entries omitted by the list response's 500-item limit in the omitted count.
  const cut = cutPaths.size + (list?.dropped ?? 0);
  if (cut) parts.push(`# ${composerText('composer.mention.diffCut', { n: cut })}`);
  return `${parts.join('\n\n')}\n`;
}

/** Markdown list of files changed in this reply. Shorten paths relative to the working folder when applicable. */
function turnFilesMarkdown(folder: string, files: TurnFileRow[]): string {
  const root = folderKey(folder);
  const relative = (path: string) => (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`) ? path.slice(root.length + 1) : path);
  const lines = files.map(file => `- ${relative(file.path)}${file.counted ? ` (+${file.added} −${file.removed})` : ''}`);
  return `# ${composerText('composer.mention.changesTurn')}\n\n${lines.join('\n')}\n`;
}

/**
 * Attach the selection to this conversation after the caller removes the typed @ query. First read content here.
 * Report failures and empty results via sink.notify. sink.text and sink.terminal report attachment failures themselves.
 */
export async function pickSource(row: SourceRow, context: { folder: string; turnFiles: TurnFileRow[]; sink: SourceSink }): Promise<void> {
  const { sink } = context;
  if (row.kind === 'terminal') { await sink.terminal(row.id); return; }
  if (row.kind === 'note') {
    // Prefer unsaved text held by the notepad. Read saved text only if absent.
    let body = heldNoteBody(row.id);
    if (body === undefined) {
      try { body = (await window.lair.readNote(row.id))?.body ?? ''; }
      catch (reason) { sink.notify(composerText('composer.mention.noteFailed', { reason: messageOf(reason) })); return; }
    }
    if (!body.trim()) { sink.notify(composerText('composer.mention.noteEmpty')); return; }
    await sink.text(sink.fileName(row.title, '.md'), body.endsWith('\n') ? body : `${body}\n`);
    return;
  }
  if (row.id === 'turn') {
    if (!context.turnFiles.length) { sink.notify(composerText('composer.mention.changesEmpty')); return; }
    await sink.text(sink.fileName(composerText('composer.mention.fileTurn'), '.md'), turnFilesMarkdown(context.folder, context.turnFiles));
    return;
  }
  let diff: string | null;
  try { diff = await changesDiff(context.folder, sink); }
  catch (reason) { sink.notify(composerText('composer.mention.changesFailed', { reason: messageOf(reason) })); return; }
  // Text attachments accept only .txt and .md. Give diffs a .txt extension while preserving unified diff format.
  if (diff) await sink.text(sink.fileName(composerText('composer.mention.fileChanges'), '.txt'), diff);
}
