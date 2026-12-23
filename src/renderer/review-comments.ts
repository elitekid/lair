// Keep diff comments in renderer memory. On reload reattach only at a unique match for the selected text
// and two surrounding lines on either side. code-view places range blocks while this module owns comment text and state.
import type { EditorQuote, LineBlock, MergeHandle } from './code-view/api.js';
import { node } from './util.js';
import { t as mt } from '../shared/i18n/work-misc.js';
import { t as changesText } from '../shared/i18n/changes.js';
import { MAC_KEYS } from './mac-keys.js';

/** Saved, inserted into composer, resolved or detached */
export type CommentStatus = 'saved' | 'inserted' | 'resolved' | 'lost';

export interface ReviewComment {
  id: string;
  folder: string;
  /** View scope key for unstaged, staged or turn:session:turn */
  scope: string;
  rel: string;
  abs: string;
  /** Comment on staged changes */
  staged: boolean;
  from: number;
  to: number;
  /** Entire selected text with two context lines before and after as line arrays */
  text: string;
  before: string[];
  after: string[];
  /** File revision at that time (working file hash or stage ID) */
  version?: string;
  /** Committed text. Empty means a new box never saved. */
  body: string;
  /** Draft text while creating or editing. Clear on save or cancellation. */
  draft?: string;
  status: CommentStatus;
  /** Location verified for the current diff only until reload. */
  verified: boolean;
}

const store: ReviewComment[] = [];
const listeners = new Set<() => void>();
let counter = 0;

export function onReviewChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notify() { for (const listener of [...listeners]) listener(); }

const sameView = (c: ReviewComment, folder: string, scope: string) => c.folder === folder && c.scope === scope;
const live = (c: ReviewComment) => c.status !== 'resolved' && c.body !== '';

/** All comments in this view */
export function commentsIn(folder: string, scope: string): ReviewComment[] {
  return store.filter(c => sameView(c, folder, scope));
}

/** Include only committed, unresolved and located comments in the composer. */
export function insertable(folder: string, scope: string): ReviewComment[] {
  return commentsIn(folder, scope).filter(c => live(c) && c.status !== 'lost')
    .sort((a, b) => a.rel.localeCompare(b.rel) || a.from - b.from || a.to - b.to);
}

export function lostIn(folder: string, scope: string): ReviewComment[] {
  return commentsIn(folder, scope).filter(c => c.status === 'lost' && (c.body !== '' || (c.draft ?? '').trim() !== ''));
}

/** Does this file in this view have unresolved comments or open boxes? */
export function hasOpenComments(folder: string, scope: string, rel: string): boolean {
  return commentsIn(folder, scope).some(c => c.rel === rel && (live(c) || c.draft !== undefined));
}

export function markInserted(ids: string[]) {
  for (const c of store) if (ids.includes(c.id) && c.status === 'saved') c.status = 'inserted';
  notify();
}

export function removeComment(id: string) {
  const at = store.findIndex(c => c.id === id);
  if (at >= 0) store.splice(at, 1);
  notify();
}

/** Detach comments on files missing from this view's rendered files. Delete resolved ones. */
export function loseMissing(folder: string, scope: string, present: Set<string>) {
  for (const c of commentsIn(folder, scope)) {
    if (present.has(c.rel)) continue;
    if (c.status === 'resolved') removeComment(c.id);
    else { c.status = 'lost'; c.verified = false; }
  }
  notify();
}

/** Uncommitted drafts and unresolved comments for desktop close warnings and web navigation checks */
export function unresolvedCount(): number {
  return store.filter(live).length;
}

export function pendingBoxTexts(): string[] {
  return store.filter(c => (c.draft ?? '').trim() !== '').map(c => mt('workMisc.review.draftText', { rel: c.rel, from: c.from, to: c.to, draft: c.draft ?? '' }));
}

/** Close warning text explaining loss of unsaved comments unless inserted into the composer */
export function warningTexts(): string[] {
  return [...store.filter(live).map(c => mt('workMisc.review.noteText', { rel: c.rel, from: c.from, to: c.to, body: c.body })), ...pendingBoxTexts()];
}

export function warningNames(): string[] {
  const unresolved = unresolvedCount();
  const boxes = store.filter(c => (c.draft ?? '').trim() !== '').length;
  return [...(unresolved ? [mt('workMisc.review.namesUnresolved', { n: unresolved })] : []), ...(boxes ? [mt('workMisc.review.namesBoxes', { n: boxes })] : [])];
}

// Reattaching comments

const splitLines = (text: string) => text.split(/\r\n|\r|\n/);
/** Remove the empty entry after a trailing newline consistently when building and matching context lines. */
const docLines = (text: string) => { const lines = splitLines(text); if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop(); return lines; };

function contextOf(lines: string[], from: number, to: number): { before: string[]; after: string[] } {
  return { before: lines.slice(Math.max(0, from - 3), from - 1), after: lines.slice(to, to + 2) };
}

// Return the body start line only for a unique match including context.
function uniqueStarts(text: string, items: ReviewComment[]): (number | null)[] {
  if (!items.length) return [];
  const doc = text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
  const patterns = items.map(c => [...c.before, ...splitLines(c.text), ...c.after]);
  if (items.length <= 3) {
    // The trailing newline bounds the last line. Even overlapping second matches count as duplicates.
    const body = '\n' + doc + (doc.endsWith('\n') ? '' : '\n');
    return patterns.map((lines, index) => {
      const key = '\n' + lines.join('\n') + '\n';
      const at = body.indexOf(key);
      if (at < 0 || body.indexOf(key, at + 1) >= 0) return null;
      let line = 1 + items[index].before.length;
      for (let pos = doc.indexOf('\n'); pos >= 0 && pos < at; pos = doc.indexOf('\n', pos + 1)) line++;
      return line;
    });
  }
  const lines = doc.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const candidates = new Map<string, number[]>();
  for (const pattern of patterns) candidates.set(pattern[0], []);
  for (let i = 0; i < lines.length; i++) candidates.get(lines[i])?.push(i);
  return patterns.map((pattern, index) => {
    let found: number | null = null;
    candidate: for (const at of candidates.get(pattern[0])!) {
      for (let i = 1; i < pattern.length; i++) if (lines[at + i] !== pattern[i]) continue candidate;
      if (found !== null) return null;
      found = at + 1 + items[index].before.length;
    }
    return found;
  });
}

/** Reattach this file's comments after loading or editing the diff. Mark ambiguous or missing matches detached. */
export function reattach(folder: string, scope: string, rel: string, doc: string) {
  const items = commentsIn(folder, scope).filter(c => c.rel === rel);
  const starts = uniqueStarts(doc, items);
  for (const [index, c] of items.entries()) {
    const start = starts[index];
    if (start === null) {
      c.verified = false;
      if (c.status === 'resolved') removeComment(c.id);
      else c.status = 'lost';
      continue;
    }
    const size = splitLines(c.text).length;
    c.from = start;
    c.to = start + size - 1;
    c.verified = true;
    if (c.status === 'lost') c.status = 'saved';
  }
  notify();
}

/** Clear stale verification flags for this view when starting a new diff read. */
export function unverify(folder: string, scope: string) {
  for (const c of commentsIn(folder, scope)) c.verified = false;
}

// Composer text

/** Combine comments using the same path and code fence helpers as quoting (Cmd+L). */
export function reviewText(items: ReviewComment[], parts: (c: ReviewComment) => { head: string; fenced: string | null }): string {
  const lines = [changesText('changes.quote.head', { n: items.length }), ''];
  items.forEach((c, index) => {
    const part = parts(c);
    lines.push(`${index + 1}. ${part.head}${c.staged ? changesText('changes.quote.staged') : ''}`);
    if (part.fenced !== null) lines.push(part.fenced.replace(/\n$/, ''));
    lines.push(changesText('changes.quote.comment', { body: c.body }), '');
  });
  return lines.join('\n').replace(/\n+$/, '\n');
}

// Editor UI

export interface BoardOptions {
  folder: string;
  scope: string;
  rel: string;
  abs: string;
  staged: boolean;
  version?: string;
  handle: MergeHandle;
  /** Cmd+Enter (Ctrl+Enter on Windows) saves and then inserts all comments into the composer. */
  insertAll(): void;
}

export interface ReviewBoard {
  /** Open a range comment box or focus the existing open box for that range. */
  open(range: EditorQuote): void;
  /** Reattach and redraw comments against edited text. */
  reanchor(): void;
  destroy(): void;
}

const isMac = () => MAC_KEYS;

function actionButton(label: string, title: string, run: () => void, className = ''): HTMLButtonElement {
  const button = node('button', `lair-handoff-open review-button ${className}`.trim(), label);
  button.type = 'button';
  button.title = title;
  // Prevent focus transfer on press so the editor cannot take focus.
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', run);
  return button;
}

const rangeLabel = (c: ReviewComment) => c.to > c.from ? mt('workMisc.review.rangeSpan', { from: c.from, to: c.to }) : mt('workMisc.review.rangeOne', { from: c.from });
const firstLine = (text: string) => { const line = splitLines(text)[0] ?? ''; return line.length > 80 ? `${line.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')}…` : line; };

export function mountBoard(options: BoardOptions): ReviewBoard {
  const { folder, scope, rel, handle } = options;
  /** Map comment IDs to display keys and DOM. Reuse unchanged blocks to preserve draft text and focus. */
  const cache = new Map<string, { sig: string; dom: HTMLElement }>();
  let focusAfter = '';
  let dead = false;

  const mine = () => commentsIn(folder, scope).filter(c => c.rel === rel && c.status !== 'lost');

  const finishBox = (c: ReviewComment, save: boolean) => {
    const text = (c.draft ?? '').trim();
    if (save) {
      if (!text) return;
      c.body = text;
      if (c.status === 'inserted') c.status = 'saved';
    }
    c.draft = undefined;
    if (!c.body) removeComment(c.id);
    else notify();
    refresh();
  };

  const boxDom = (c: ReviewComment): HTMLElement => {
    const box = node('div', 'review-box');
    const head = node('div', 'review-head');
    head.append(node('span', 'review-range', rangeLabel(c)), node('span', 'review-hint',
      mt('workMisc.review.hint', { mod: isMac() ? '⌘' : 'Ctrl+' })));
    const input = node('textarea', 'review-input');
    input.rows = 3;
    input.placeholder = mt('workMisc.review.placeholder');
    input.value = c.draft ?? '';
    input.addEventListener('input', () => { c.draft = input.value; notify(); });
    input.addEventListener('keydown', event => {
      // Leave Enter and Escape to the IME during Korean composition.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') { event.preventDefault(); finishBox(c, false); return; }
      if (event.key !== 'Enter') return;
      const mod = isMac() ? event.metaKey : event.ctrlKey;
      if (event.shiftKey) return;
      event.preventDefault();
      if (!(c.draft ?? '').trim()) return;
      finishBox(c, true);
      if (mod) options.insertAll();
    });
    const actions = node('div', 'review-actions');
    actions.append(actionButton(mt('workMisc.review.cancel'), mt('workMisc.review.cancelTitle'), () => finishBox(c, false)),
      actionButton(mt('workMisc.review.save'), mt('workMisc.review.saveTitle'), () => finishBox(c, true)));
    box.append(head, input, actions);
    if (focusAfter === c.id) { focusAfter = ''; queueMicrotask(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }); }
    return box;
  };

  const pinnedDom = (c: ReviewComment): HTMLElement => {
    if (c.status === 'resolved') {
      const row = node('div', 'review-comment is-resolved');
      row.append(node('span', 'review-range', rangeLabel(c)), node('span', 'review-resolved-text', mt('workMisc.review.resolvedRow', { text: firstLine(c.body) })),
        actionButton(mt('workMisc.review.reopen'), mt('workMisc.review.reopenTitle'), () => { c.status = 'saved'; notify(); refresh(); }),
        actionButton(mt('workMisc.review.delete'), mt('workMisc.review.deleteTitle'), () => { removeComment(c.id); refresh(); }, 'danger'));
      return row;
    }
    const row = node('div', `review-comment${c.status === 'inserted' ? ' is-inserted' : ''}`);
    const head = node('div', 'review-head');
    head.append(node('span', 'review-range', rangeLabel(c)));
    if (c.status === 'inserted') head.append(node('span', 'review-state', mt('workMisc.review.inserted')));
    const body = node('div', 'review-body', c.body);
    const actions = node('div', 'review-actions');
    actions.append(
      actionButton(mt('workMisc.review.edit'), mt('workMisc.review.editTitle'), () => { c.draft = c.body; focusAfter = c.id; notify(); refresh(); }),
      actionButton(mt('workMisc.review.resolve'), mt('workMisc.review.resolveTitle'), () => { c.status = 'resolved'; notify(); refresh(); }),
      actionButton(mt('workMisc.review.delete'), mt('workMisc.review.deleteTitle'), () => { removeComment(c.id); refresh(); }, 'danger'));
    row.append(head, body, actions);
    return row;
  };

  const shape = () => mine().map(c => `${c.id}|${c.verified}|${c.from}|${c.to}|${c.draft !== undefined ? 'edit' : `${c.status}|${c.body}`}`).join('\n');
  let lastShape = '';

  function refresh() {
    if (dead) return;
    lastShape = shape();
    const blocks: LineBlock[] = [];
    const seen = new Set<string>();
    for (const c of mine()) {
      if (!c.verified) continue;
      const sig = c.draft !== undefined ? 'edit' : `${c.status}|${c.body}`;
      let entry = cache.get(c.id);
      if (!entry || entry.sig !== sig) { entry = { sig, dom: c.draft !== undefined ? boxDom(c) : pinnedDom(c) }; cache.set(c.id, entry); }
      seen.add(c.id);
      blocks.push({ id: c.id, from: c.from, to: c.to, dom: entry.dom });
    }
    for (const id of [...cache.keys()]) if (!seen.has(id)) cache.delete(id);
    handle.setBlocks(blocks);
  }

  const reanchor = () => { reattach(folder, scope, rel, handle.text()); refresh(); };
  reanchor();
  // On external changes such as composer insertion, rebuild only changed comments. Stable keys preserve active drafts and focus.
  const unsubscribe = onReviewChange(() => { if (!dead && shape() !== lastShape) refresh(); });

  return {
    open(range) {
      const lines = docLines(handle.text());
      const existing = mine().find(c => c.verified && c.draft !== undefined && c.from === range.from && c.to === range.to);
      if (existing) { const input = cache.get(existing.id)?.dom.querySelector('textarea'); input?.focus(); return; }
      const context = contextOf(lines, range.from, range.to);
      const comment: ReviewComment = { id: `rc-${++counter}`, folder, scope, rel, abs: options.abs, staged: options.staged, from: range.from, to: range.to,
        text: range.text, ...context, ...(options.version ? { version: options.version } : {}), body: '', draft: '', status: 'saved', verified: true };
      store.push(comment);
      focusAfter = comment.id;
      notify();
      refresh();
    },
    reanchor,
    destroy() { dead = true; unsubscribe(); cache.clear(); },
  };
}
