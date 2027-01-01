// Shared display logic for progress markers.
// Pure functions run in Node and browsers so the renderer, backend and remote clients show the same text.
import type { Activity, Turn } from '../shared/contracts';
import { splitReply, visibleReply } from './reply-blocks.js';

const MARK = '› ';
// Ignore markers in indented lines, block quotes, lists and tables.
// Top-level lines cannot begin with a space or tab.
const INDENTED = /^[ \t]/;
const QUOTE = /^>/;
const LIST = /^(?:[-*+]|\d{1,9}[.)]) /;
const TABLE = /^\|/;
const SEPARATOR_CELL = /^\s*:?-{3,}:?\s*$/;

/** Each pipe-separated cell in a table delimiter row needs at least three hyphens and may include alignment colons. */
function isSeparator(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.every(cell => SEPARATOR_CELL.test(cell));
}
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// " › " after a sentence starts a progress line. Capture and reattach the final character to avoid lookbehind in older browsers.
const INLINE = /[.!?。…] › /g;

function splitInline(text: string): string[] {
  const pieces: string[] = [];
  let from = 0;
  INLINE.lastIndex = 0;
  for (let found = INLINE.exec(text); found; found = INLINE.exec(text)) {
    pieces.push(text.slice(from, found.index + 1));
    from = found.index + found[0].length;
  }
  pieces.push(text.slice(from));
  return pieces;
}

type Item = { kind: 'body'; line: string; fenced: boolean } | { kind: 'progress'; text: string } | { kind: 'hidden' };

/** Separate markers from body text line by line. Closing fences must use the same character and be at least as long as the opener. */
function scan(text: string, streaming: boolean): Item[] {
  const lines = text.split('\n');
  const items: Item[] = [];
  let fence = '';
  let inTable = false;
  lines.forEach((line, at) => {
    if (fence) {
      const close = FENCE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length && !close[2].trim()) fence = '';
      items.push({ kind: 'body', line, fenced: true });
      return;
    }
    const open = FENCE.exec(line);
    if (open) {
      fence = open[1];
      inTable = false;
      items.push({ kind: 'body', line, fenced: true });
      return;
    }
    // Stay in a table only while lines contain "|". Blank, whitespace-only or pipeless lines end it immediately regardless of indentation.
    if (!line.includes('|')) inTable = false;
    else if (!INDENTED.test(line) && (isSeparator(line) || isSeparator(lines[at + 1] ?? '') || inTable)) {
      inTable = true;
      items.push({ kind: 'body', line, fenced: false });
      return;
    }
    if (INDENTED.test(line) || QUOTE.test(line) || LIST.test(line) || TABLE.test(line)) {
      items.push({ kind: 'body', line, fenced: false });
      return;
    }
    if (streaming && at === lines.length - 1 && line === '›') {
      items.push({ kind: 'hidden' });
      return;
    }
    const marked = line.startsWith(MARK);
    const pieces = splitInline(marked ? line.slice(MARK.length) : line);
    pieces.forEach((piece, index) => {
      if (index === 0 && !marked) items.push({ kind: 'body', line: piece, fenced: false });
      else items.push({ kind: 'progress', text: piece });
    });
  });
  return items;
}

const blank = (item: Item) => item.kind === 'body' && !item.fenced && !item.line.trim();

/**
 * Split a reply into progress lines without markers and the remaining body.
 * While streaming, temporarily hide a final line containing only "›". endsWithProgress tracks whether the last nonempty line is progress.
 */
export function splitProgress(text: string, streaming: boolean): { body: string; progress: string[]; endsWithProgress: boolean } {
  // Avoid line arrays for plain text with a single trailing progress line. Parse tables, fences and other structures below.
  const mark = text.indexOf('›');
  if (!/^\s|\n{4}|\n[^\S\n]+\n/.test(text) && (mark < 0 ||
      (text[mark - 1] === '\n' && text.startsWith(MARK, mark) && !text.includes('\n', mark)
        && !text.includes('›', mark + 1) && !text.includes('|', mark) && !text.includes('```') && !text.includes('~~~')))) {
    const body = mark < 0 ? text : text.slice(0, mark - 1);
    const last = mark < 0 ? '' : text.slice(mark + MARK.length);
    // Remove only trailing blank lines. Preserve spaces at line ends for Markdown breaks.
    const cut = body.indexOf('\n', body.trimEnd().length);
    return { body: cut < 0 ? body : body.slice(0, cut), progress: last.trim() ? [last] : [], endsWithProgress: mark >= 0 };
  }

  const progress: string[] = [];
  const lines: string[] = [];
  let blanks = 0;
  let endsWithProgress = false;
  for (const item of scan(text, streaming)) {
    if (item.kind === 'hidden') continue;
    if (item.kind === 'progress') {
      if (item.text.trim()) progress.push(item.text);
      endsWithProgress = true;
      // Remove preceding blank lines and restore just one if more body text follows.
      lines.length -= blanks;
      blanks = 0;
      continue;
    }
    if (blank(item)) {
      if (!lines.length || endsWithProgress || blanks === 2) continue;
      blanks++;
    } else {
      if (endsWithProgress && lines.length) lines.push('');
      blanks = 0;
      endsWithProgress = false;
    }
    lines.push(item.line);
  }
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return { body: lines.join('\n'), progress, endsWithProgress };
}

/** For activity notes, strip only the "› " prefix. Keep lines in place and preserve any splits. */
export function stripMarkers(text: string): string {
  return scan(text, false).flatMap(item => item.kind === 'body' ? [item.line] : item.kind === 'progress' ? [item.text] : []).join('\n');
}

/** Check whether the turn uses progress markers. Render older turns without this convention unchanged. */
export function narrationOn(turn: Turn): boolean {
  return turn.rules?.app?.narration === true;
}

// Size limits for folding short text between tool calls into progress lines in the UI.
const FOLD_LINES = 4;
const FOLD_CHARS = 400;
// Keep text visible immediately before question cards, plan handoffs and restart scheduling tools.
// Use Activity.asksUser for new records. These titles support older records without that field.
// They match the values produced by describe in src/backend/claude-activity.ts.
// Recognize the initial title with an empty input when a streamed tool block starts.
// Also recognize the generic pending title that toolStart derives from the tool name before input arrives.
const ASKING_TITLE = /^(?:질문 ·|새로 시작 예약 ·)(?: |$)|^(?:질문|새로 시작 예약) 준비 중$/;
const PLAN_HANDOFF_TITLE = /* i18n-keep: Match the plan handoff title stored by src/backend/claude-activity.ts in activity records. Never displayed directly. */ '계획을 앱에 넘겼어';
const PLAN_HANDOFF_PENDING_TITLE = /* i18n-keep: Match the pending title from toolStart in claude-activity.ts before plan handoff input arrives. */ '계획 넘김 준비 중';

/**
 * Fold short intermediate notes into progress when a tool call follows in the same turn.
 * Claude records notes only for messages with tool calls, so a subsequent tool entry establishes that the call followed the text.
 * Exclude progress-only notes (Codex commentary), truncated notes, text over four lines or 400 characters and text before a question tool.
 * Engines without identifiable following calls are unaffected. Grok concatenates the reply without recording notes.
 * For legacy turns without narrationOn, turnDisplay skips this check. Only the trailing reply note (replyTailNoteId) appeared in the body.
 */
export function foldsAsProgress(turn: Turn, note: Activity): boolean {
  if (note.kind !== 'note' || note.progressOnly || note.truncated) return false;
  const text = (note.detail || note.title).trim();
  if (!text || text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES) return false;
  // Fold whole notes only when unmarked. Otherwise split by line so only marked lines become progress.
  if (splitProgress(text, false).progress.length) return false;
  const items = turn.activity ?? [];
  const at = items.indexOf(note);
  if (at < 0) return false;
  // Consider tools after this note up to the next note or the end of the log.
  const rest = items.slice(at + 1);
  const next = rest.findIndex(item => item.kind === 'note');
  const tools = (next < 0 ? rest : rest.slice(0, next)).filter(item => item.kind !== 'reasoning' && item.kind !== 'notice');
  // Tools in the same message share a note ID. For older records and other engines, fall back to tools without IDs before the next note.
  // Keep the note visible if neither method identifies a group.
  const group = tools.filter(item => item.noteId === note.id);
  const following = group.length ? group : tools.filter(item => !item.noteId);
  if (!following.length) return false;
  return !following.some(tool => asksUser(turn, tool));
}

/** Keep text immediately before a question, plan handoff or restart tool visible. */
function asksUser(turn: Turn, tool: Activity): boolean {
  if (tool.asksUser === true) return true;
  // Check titles only when older records or other engines omit asksUser. An explicit false skips title matching.
  if (tool.asksUser === undefined && (ASKING_TITLE.test(tool.title) || (tool.kind === 'plan' && (tool.title === PLAN_HANDOFF_TITLE || tool.title === PLAN_HANDOFF_PENDING_TITLE)))) return true;
  return (turn.approvals ?? []).some(approval => approval.itemId === tool.id && (approval.kind === 'question' || approval.kind === 'elicitation'));
}

export interface TurnDisplay {
  body: string;
  notes: Array<{ id: string; text: string; truncated: boolean }>;
  live?: string;
  last?: string;
  replyProgress: string[];
}

/** Compute all display text for one turn. Preserve the visible reply unchanged when narration is off. */
export function turnDisplay(turn: Turn, growing: boolean): TurnDisplay {
  const reply = visibleReply(turn.reply ?? '', growing);
  if (!narrationOn(turn)) return { body: reply, notes: [], replyProgress: [] };
  const split = splitProgress(reply, growing);
  const replyRaw = (turn.reply ?? '').trim();
  const noteText = (item: { detail?: string; title: string }) => item.detail || item.title;
  const items = (turn.activity ?? []).filter(item => item.kind === 'note');
  // Fold short notes between tool calls into progress even without markers, excluding them from public notes.
  const folded = new Set(items.filter(item => foldsAsProgress(turn, item)).map(item => item.id));
  // Keep nonempty public notes after stripping marked lines. Skip progress-only notes and untruncated copies of the reply.
  const notes = items.flatMap(item => {
    if (item.progressOnly || folded.has(item.id)) return [];
    const text = splitProgress(splitReply(noteText(item)).body, false).body;
    if (!text.trim() || (!item.truncated && noteText(item).trim() === replyRaw)) return [];
    return [{ id: item.id, text, truncated: Boolean(item.truncated) }];
  });
  const lastNote = items.at(-1);
  // Prefer trailing reply progress, then progress from the last note (first line for Codex commentary).
  // While streaming (full), show short folded notes in full so the current task remains clear in the collapsed log.
  // The first line alone may omit what the engine is doing.
  const recent = (full = false): string | undefined => {
    if (split.progress.length && split.endsWithProgress) return split.progress.at(-1);
    if (!lastNote) return undefined;
    const text = noteText(lastNote);
    if (folded.has(lastNote.id)) return splitProgress(text, false).progress.at(-1)
      ?? (full ? text.trim() : text.split('\n').map(line => line.trim()).find(Boolean));
    if (lastNote.progressOnly) return text.split('\n').map(line => line.replace(/^› /, '').trim()).find(Boolean);
    return splitProgress(text, false).progress.at(-1);
  };
  // Treat a reply matching the last folded note as progress while subsequent tools run.
  // Exempt only completed turns' final replies. Keep the last folded note as progress for stopped, failed or indeterminate turns.
  const replyFolded = Boolean((growing || turn.status !== 'completed') && lastNote && folded.has(lastNote.id) && !lastNote.truncated && noteText(lastNote).trim() === replyRaw);
  const out: TurnDisplay = { body: replyFolded ? '' : split.body, notes, replyProgress: replyFolded ? [] : split.progress };
  // Avoid repeating progress extracted from the reply when the log already contains that note.
  if (lastNote && !lastNote.truncated && noteText(lastNote).trim() === replyRaw) out.replyProgress = [];
  if (growing && (split.endsWithProgress || !out.body.trim())) {
    const live = recent(true);
    if (live) out.live = live;
  }
  if (!growing && !out.body.trim() && !notes.length) {
    const last = (replyFolded ? undefined : split.progress.at(-1)) ?? recent();
    if (last) out.last = last;
  }
  return out;
}

/**
 * The newest finished progress line of a running turn, for voice chat to say aloud. Reasoning entries are never used.
 * closed: no more text will join the reply's last message. Otherwise its unfinished last line waits.
 */
export function latestProgress(turn: Turn, closed: boolean): string | undefined {
  const reply = closed ? turn.reply : turn.reply.slice(0, turn.reply.lastIndexOf('\n') + 1);
  // A note still being written (Codex commentary) waits until it is whole.
  const activity = (turn.activity ?? []).filter(item => item.kind !== 'note' || item.status !== 'running');
  if (narrationOn(turn)) return turnDisplay({ ...turn, reply, activity }, true).live;
  // Without the marker rules only commentary that never becomes part of the reply counts.
  const note = activity.filter(item => item.kind === 'note').at(-1);
  if (!note?.progressOnly) return undefined;
  return (note.detail || note.title).split('\n').map(line => line.replace(/^› /, '').trim()).find(Boolean);
}

/** For copying, notifications, mobile and list summaries, join public notes and body with blank lines. Fall back to the last progress line if both are empty. */
export function displayText(view: Pick<TurnDisplay, 'body' | 'notes' | 'last'>): string {
  const text = [...view.notes.map(note => note.text), view.body].filter(part => part.trim()).join('\n\n');
  return text || view.last || '';
}
