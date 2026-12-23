// Display chat references in the input. Drafts, sending, queues and the backend exchange only raw `@[title](chat:UUID)` text.
// Each reference appears as a numbered marker such as "[Ref 1]" or "[Ref 1: title]" without a chip row. Chips carry titles. Delete markers atomically and keep the caret outside.
// Track each span's start, end, title, UUID, number and label in UI state and reconcile the changed range on every input. Numbers never enter raw text.
// Derive edits from the beforeinput value and selection. On mismatch, e.g. a programmatic change, compare common prefixes and suffixes instead.
// Handle adjacent undo/redo steps with identical text but different spans locally, as when pasting another chat with the same title over a reference.
// Works with textarea and input without invisible characters.
import { chatRefText, splitChatRefs } from '../shared/chat-ref.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { icon } from './icon-render.js';
import { node } from './util.js';

/** n is the display number and label is fixed at creation (end = start + label.length). */
interface Span { start: number; end: number; title: string; id: string; n: number; label: string }
/** Format a marker from number and title. */
type MarkerMaker = (n: number, title: string) => string;
/** Edit replacing [a,b) in the old value with ins characters. */
interface Region { a: number; b: number; ins: number }
/** Value and selection immediately before input. */
interface Edit { value: string; start: number; end: number; type: string }

export interface ChatRefFieldOptions {
  /** Render one chip per span here. Without a row, track spans alone as in the queue editor. */
  chipsHost?: HTMLElement;
  /** Notify when editing breaks a reference, waiting for any active composition to finish. */
  onReleased?: () => void;
  /** Called after chip contents change so the input can reposition the row. */
  onChipsChanged?: () => void;
}

/** Clipboard format preserving raw references within the app. */
const CLIPBOARD_TYPE = 'application/x-lair-chat-ref';
/** Limit both snapshot count and total value length for undoable input states containing values and spans. */
const HISTORY_KEPT = 50;
const HISTORY_CHARS = 200000;
/** Selection boundary markers used only in a scratch copy to locate the caret during normalization. */
const MARK_START = '\uE000';
const MARK_END = '\uE001';

const sameSpans = (a: Span[], b: Span[]): boolean =>
  a.length === b.length && a.every((span, index) => span.start === b[index].start && span.end === b[index].end && span.id === b[index].id && span.title === b[index].title && span.n === b[index].n);

/** Smallest unused positive integer. */
const pickNumber = (used: Iterable<number>): number => {
  const taken = new Set(used);
  let n = 1;
  while (taken.has(n)) n += 1;
  return n;
};
/** Measure one raw reference starting here, matching REF in chat-ref.ts. */
const REF_AT = /@\[(?:\\[\\[\]]|[^\\[\]\n])*\]\(chat:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)/y;

/** Display title with line breaks replaced by spaces and no escaping, as in chatRefText. */
const visibleTitle = (title: string): string => title.replace(/\s*[\r\n]+\s*/g, ' ');

/** Convert raw text to display text and spans. Pass through values without "@[". splitChatRefs leaves references in code as text. Allocate lowest numbers outside used and known, reusing known numbers and labels for matching IDs and titles in source order. */
function toVisible(raw: string, mark: MarkerMaker, used: number[], known: Span[] = []): { value: string; spans: Span[] } {
  if (!raw.includes('@[')) return { value: raw, spans: [] };
  let value = '';
  const spans: Span[] = [];
  const taken = used.concat(known.map(span => span.n));
  let from = 0;
  for (const piece of splitChatRefs(raw)) {
    if ('text' in piece) { value += piece.text; continue; }
    const title = visibleTitle(piece.title);
    const kept = known.findIndex((span, index) => index >= from && span.id === piece.id && span.title === title);
    if (kept >= 0) from = kept + 1;
    const n = kept >= 0 ? known[kept].n : pickNumber(taken);
    if (kept < 0) taken.push(n);
    const label = kept >= 0 ? known[kept].label : mark(n, title);
    spans.push({ start: value.length, end: value.length + label.length, title, id: piece.id, n, label });
    value += label;
  }
  return { value, spans };
}

/** Apply replacement of [a,b) by ins characters. Keep earlier spans, shift later ones and detach overlapping ones. */
function shift(spans: Span[], { a, b, ins }: Region): { kept: Span[]; lost: Span[] } {
  const delta = ins - (b - a);
  const kept: Span[] = [];
  const lost: Span[] = [];
  for (const span of spans) {
    if (span.end <= a) kept.push(span);
    else if (span.start >= b) kept.push(delta ? { ...span, start: span.start + delta, end: span.end + delta } : span);
    else lost.push(span);
  }
  return { kept, lost };
}

/** Find one edit from the shared prefix and suffix of previous and current values. */
function compareRegion(prev: string, value: string): Region {
  const max = Math.min(prev.length, value.length);
  let head = 0;
  while (head + 512 <= max && prev.slice(head, head + 512) === value.slice(head, head + 512)) head += 512;
  while (head < max && prev.charCodeAt(head) === value.charCodeAt(head)) head += 1;
  let tail = 0;
  while (tail + 512 <= max - head &&
    prev.slice(prev.length - tail - 512, prev.length - tail) === value.slice(value.length - tail - 512, value.length - tail)) tail += 512;
  while (tail < max - head && prev.charCodeAt(prev.length - 1 - tail) === value.charCodeAt(value.length - 1 - tail)) tail += 1;
  return { a: head, b: prev.length - tail, ins: value.length - tail - head };
}

export class ChatRefField {
  private prev: string;
  private spans: Span[] = [];
  /** Record values and spans on changes and track the current history position. Restore exact spans when undo or redo returns to a recorded value. */
  private history: { value: string; spans: Span[] }[] = [];
  private cursor = -1;
  private historyChars = 0;
  /** Whether this refresh restored history via undo or redo. */
  private navigated = false;
  /** Edit used to reconcile spans this refresh, or null for history navigation. */
  private lastRegion: Region | null = null;
  /** Value and selection at composition start. */
  private comp: { value: string; a: number; b: number } | null = null;
  /** Increment on span changes to invalidate the build cache. */
  private version = 0;
  private memo: { value: string; version: number; raw: string; real: boolean[] } | null = null;
  private painted = '';
  private paintedCount = 0;
  private composing = false;
  private quiet = false;
  private plain = false;
  /** Last beforeinput value and selection, consumed once by the next input. */
  private edit: Edit | null = null;
  /** Spans inserted by insertRef or paste. Add them in new coordinates while reconciling that input event. */
  private pending: Span[] = [];

  constructor(private readonly el: HTMLTextAreaElement | HTMLInputElement, private readonly options: ChatRefFieldOptions = {}) {
    this.prev = el.value;
    this.history = [{ value: el.value, spans: [] }];
    this.cursor = 0;
    this.historyChars = el.value.length;
    el.addEventListener('beforeinput', event => {
      if (this.composing || this.plain) { this.edit = null; return; }
      const kind = event instanceof InputEvent ? event.inputType : '';
      // Browsers skip adjacent history steps differing only in spans. Restore those manually and leave ordinary text edits alone.
      if ((kind === 'historyUndo' || kind === 'historyRedo') && this.stepSpansOnly(kind === 'historyUndo' ? -1 : 1)) {
        event.preventDefault();
        return;
      }
      // Treat markers atomically. Delete the whole marker from a collapsed caret at its edge or inside, and move internal insertions to its end.
      if (this.spans.length) {
        const at = el.selectionStart ?? 0;
        if (at === (el.selectionEnd ?? 0)) {
          const value = el.value;
          const erase = kind.startsWith('delete');
          const back = erase && kind.includes('Backward');
          const forward = erase && kind.includes('Forward');
          for (const span of this.spans) {
            const inside = span.start < at && at < span.end;
            if (!inside && !(back && at === span.end) && !(forward && at === span.start)) continue;
            if (value.slice(span.start, span.end) !== span.label) break;
            // Expand deletion to the entire marker for one native undo step. Move the caret to the end for insertion.
            if (erase) el.setSelectionRange(span.start, span.end);
            else if (kind.startsWith('insert')) el.setSelectionRange(span.end, span.end);
            break;
          }
        }
      }
      this.edit = { value: el.value, start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0, type: (event as InputEvent).inputType };
    });
    // Snap internal carets to the nearer edge and expand selection starts backward and ends forward to marker boundaries.
    const snap = (): void => {
      if (this.composing || this.plain || !this.spans.length) return;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      let nextStart = start;
      let nextEnd = end;
      for (const span of this.spans) {
        if (start === end) {
          if (span.start < start && start < span.end) {
            nextStart = nextEnd = start - span.start <= span.end - start ? span.start : span.end;
            break;
          }
          continue;
        }
        if (span.start < start && start < span.end) nextStart = span.start;
        if (span.start < end && end < span.end) nextEnd = span.end;
      }
      if (nextStart !== start || nextEnd !== end) el.setSelectionRange(nextStart, nextEnd, el.selectionDirection ?? undefined);
    };
    for (const type of ['keyup', 'mouseup', 'focus']) el.addEventListener(type, snap);
    // Fallback for noncancelable beforeinput. Handling here prevents the default action and suppresses beforeinput.
    el.addEventListener('keydown', event => {
      if (!(event instanceof KeyboardEvent) || event.isComposing || this.composing || this.plain || event.altKey) return;
      const key = event.key.toLowerCase();
      const redo = key === 'z' ? event.shiftKey : key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey;
      const undo = key === 'z' && !event.shiftKey;
      if (!(event.metaKey || event.ctrlKey) || !(undo || redo)) return;
      if (this.stepSpansOnly(undo ? -1 : 1)) event.preventDefault();
    });
    el.addEventListener('input', event => this.refresh((event as InputEvent).inputType));
    el.addEventListener('compositionstart', () => {
      if (!this.composing) this.refresh();
      this.composing = true;
      this.edit = null;
      this.comp = { value: el.value, a: el.selectionStart ?? el.value.length, b: el.selectionEnd ?? el.selectionStart ?? el.value.length };
    });
    el.addEventListener('compositionend', () => {
      this.composing = false;
      this.refresh();
    });
    el.addEventListener('copy', event => this.copy(event as ClipboardEvent, false));
    el.addEventListener('cut', event => this.copy(event as ClipboardEvent, true));
    el.addEventListener('paste', event => this.paste(event as ClipboardEvent));
  }

  /** Load raw text in display form, resetting spans and undo history. */
  setRaw(raw: string): void {
    const next = toVisible(raw, this.marker, []);
    this.resetHistory();
    this.adopt(next.value, next.spans);
    this.plain = false;
  }

  /** Set literal text for fields such as terminal panes. Skip spans and raw syntax processing until the next setRaw. */
  setValue(text: string): void {
    this.resetHistory();
    this.adopt(text, []);
    this.plain = true;
  }

  get isPlain(): boolean { return this.plain; }

  /** Use only the number with a chip row, otherwise include the title. */
  private readonly marker: MarkerMaker = (n, title) =>
    composerText(this.options.chipsHost ? 'composer.chatRef.marker' : 'composer.chatRef.markerTitled', { n, title });

  /**
   * For sending or saving, restore raw syntax only where the marker still matches and parses as a real reference in context.
   * During composition, compute provisionally without changing committed state. Treat overwritten spans as plain text only in this result.
   */
  raw(): string {
    if (this.composing && !this.plain) return this.provisionalRaw();
    this.refresh();
    return this.build();
  }

  /**
   * Reconcile spans against one edit. The next call catches direct assignments by other code.
   * Keep earlier spans, shift later spans by the length delta and detach overlaps. Commit nothing during composition.
   */
  refresh(inputType = ''): void {
    const value = this.el.value;
    if (this.plain) { this.prev = value; this.edit = null; return; }
    if (this.composing) return;
    const region = this.takeRegion(value, inputType) ?? this.takeComp(value);
    let lost: Span[] = [];
    this.navigated = false;
    this.lastRegion = null;
    if (value !== this.prev || (region && region.b > region.a)) lost = this.follow(value, inputType, region);
    this.prev = value;
    const added = this.applyPending();
    const written = this.lastRegion as Region | null;
    // For pasted or typed raw syntax, rebuild the entire raw value before redisplaying so code context covers the full text.
    if (value.includes('](chat:')) this.normalize();
    this.record(this.navigated);
    this.paint();
    // Replacing a reference with itself or another reference does not count as detachment.
    const released = lost.filter(span => !added.some(item =>
      (item.id === span.id && item.title === span.title) || (written !== null && item.start >= written.a && item.end <= written.a + written.ins))).length;
    if (released && !this.quiet) this.options.onReleased?.();
  }

  /** Replace [from,to) with a marker and one space and add its span. Match typing for undo and input events. */
  insertRef(title: string, id: string, from: number, to: number): void {
    this.refresh();
    const shown = visibleTitle(title);
    const n = pickNumber(this.spans.map(span => span.n));
    const label = this.marker(n, shown);
    this.pending = [{ start: from, end: from + label.length, title: shown, id, n, label }];
    this.typeIn(`${label} `, from, to);
    this.refresh();
    this.pending = [];
  }

  /** Raw text and whether each span parses as a reference. Cache by value and spans. */
  private compose(value: string, spans: Span[]): { raw: string; real: boolean[] } {
    if (!spans.length) return { raw: value, real: [] };
    const starts = spans.map(() => -1);
    const make = (accept: boolean[]): string => {
      let out = '';
      let at = 0;
      spans.forEach((span, index) => {
        if (!accept[index]) return;
        out += value.slice(at, span.start);
        starts[index] = out.length;
        out += chatRefText(span.title, span.id);
        at = span.end;
      });
      return out + value.slice(at);
    };
    const intact = spans.map(span => value.slice(span.start, span.end) === span.label);
    let raw = make(intact);
    let real = intact;
    if (intact.some(Boolean)) {
      // Accumulate fragment lengths to locate raw references and accept only spans matching their raw offsets.
      // Send visible text for spans inside code where reference syntax is inactive.
      const hits = new Set<number>();
      let at = 0;
      for (const piece of splitChatRefs(raw)) {
        if ('text' in piece) { at += piece.text.length; continue; }
        hits.add(at);
        REF_AT.lastIndex = at;
        const match = REF_AT.exec(raw);
        at += match ? match[0].length : chatRefText(piece.title, piece.id).length;
      }
      real = intact.map((flag, index) => flag && hits.has(starts[index]));
      if (real.some((flag, index) => flag !== intact[index])) raw = make(real);
    }
    return { raw, real };
  }

  private info(): { raw: string; real: boolean[] } {
    const value = this.el.value;
    if (this.memo && this.memo.value === value && this.memo.version === this.version) return this.memo;
    const made = this.compose(value, this.spans);
    this.memo = { value, version: this.version, ...made };
    return this.memo;
  }

  private build(): string {
    return this.spans.length ? this.info().raw : this.el.value;
  }

  /** Compute provisional raw text from the difference since composition started, leaving committed state untouched. */
  private provisionalRaw(): string {
    const value = this.el.value;
    if (!this.spans.length) return value;
    if (value === this.prev) return this.build();
    return this.compose(value, shift(this.spans, this.compRegion(value) ?? compareRegion(this.prev, value)).kept).raw;
  }

  /** Derive the edit from the initial composition selection without consuming it. Return null on prefix or suffix mismatch. */
  private compRegion(value: string): Region | null {
    const comp = this.comp;
    if (!comp || comp.value !== this.prev) return null;
    const a = Math.min(comp.a, comp.b);
    const b = Math.max(comp.a, comp.b);
    const ins = value.length - (comp.value.length - (b - a));
    if (a < 0 || b > comp.value.length || ins < 0) return null;
    if (comp.value.slice(0, a) !== value.slice(0, a) || comp.value.slice(b) !== value.slice(a + ins)) return null;
    return { a, b, ins };
  }

  /** Consume composition state once to find the final edit. Cancellation restores the starting value, so return null and detach nothing. */
  private takeComp(value: string): Region | null {
    const comp = this.comp;
    if (!comp) return null;
    this.comp = null;
    if (value === comp.value) return null;
    return this.compRegion(value);
  }

  /** Consume beforeinput value and selection once to derive the edit. Return null on prefix or suffix mismatch to fall back to comparison. */
  private takeRegion(value: string, inputType: string): Region | null {
    const edit = this.edit;
    this.edit = null;
    if (!edit || edit.value !== this.prev) return null;
    const type = inputType || edit.type;
    if (type === 'historyUndo' || type === 'historyRedo' || type === 'insertFromDrop' || type === 'deleteByDrag') return null;
    const prev = this.prev;
    const s = edit.start;
    const e = edit.end;
    let a: number;
    let b: number;
    let ins: number;
    if (s !== e) {
      a = s; b = e; ins = value.length - (prev.length - (e - s));
    } else if (type.startsWith('delete')) {
      const k = prev.length - value.length;
      if (k <= 0) return null;
      if (type.includes('Backward')) { a = s - k; b = s; }
      else if (type.includes('Forward')) { a = s; b = s + k; }
      else return null;
      ins = 0;
    } else {
      a = s; b = s; ins = value.length - prev.length;
    }
    if (a < 0 || b > prev.length || a > b || ins < 0) return null;
    if (prev.slice(0, a) !== value.slice(0, a) || prev.slice(b) !== value.slice(a + ins)) return null;
    return { a, b, ins };
  }

  /** Find one edit, shift or detach spans and return detached spans. */
  private follow(value: string, inputType: string, region: Region | null): Span[] {
    if (inputType === 'historyUndo' || inputType === 'historyRedo') {
      // Search backward for undo or forward for redo from the current position. Restore spans from the nearest matching value and discard text mismatches.
      const step = inputType === 'historyUndo' ? -1 : 1;
      for (let index = this.cursor + step; index >= 0 && index < this.history.length; index += step) {
        const entry = this.history[index];
        if (entry.value !== value) continue;
        this.spans = entry.spans.filter(span => value.slice(span.start, span.end) === span.label);
        this.cursor = index;
        this.navigated = true;
        this.version += 1;
        return [];
      }
    }
    const effective = region ?? compareRegion(this.prev, value);
    this.lastRegion = effective;
    const { kept, lost } = shift(this.spans, effective);
    this.spans = kept;
    this.version += 1;
    return lost;
  }

  private applyPending(): Span[] {
    if (!this.pending.length) return [];
    const value = this.el.value;
    const added: Span[] = [];
    for (const span of this.pending) {
      if (value.slice(span.start, span.end) !== span.label) continue;
      if (this.spans.some(item => item.start < span.end && span.start < item.end)) continue;
      this.spans.push(span);
      added.push(span);
    }
    this.pending = [];
    if (!added.length) return added;
    this.spans.sort((a, b) => a.start - b.start);
    this.version += 1;
    return added;
  }

  /**
   * Handle and return true only for an adjacent history step with identical text but different spans (numbers). Otherwise return false for native handling.
   * On the following input, refresh sees prev unchanged and no edit, so it skips follow. record matches the current position and appends nothing.
   */
  private stepSpansOnly(direction: -1 | 1): boolean {
    const el = this.el;
    if (this.composing || this.plain || el.value !== this.prev) return false;
    const index = this.cursor + direction;
    const entry = this.history[index];
    if (index < 0 || !entry || entry.value !== el.value || sameSpans(entry.spans, this.spans)) return false;
    this.cursor = index;
    this.spans = entry.spans.slice();
    this.version += 1;
    this.edit = null;
    this.paint();
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  private resetHistory(): void {
    this.history = [];
    this.cursor = -1;
    this.historyChars = 0;
  }

  /**
   * Append value and spans, even for identical text if spans differ. Discard redo history beyond the current position.
   * History restoration only moves the cursor. Append nothing. Evict oldest states beyond 50 entries or 200,000 characters and adjust the cursor.
   */
  private record(navigated = false): void {
    if (navigated) return;
    const value = this.el.value;
    const current = this.history[this.cursor];
    if (current && current.value === value && sameSpans(current.spans, this.spans)) return;
    while (this.history.length > this.cursor + 1) this.historyChars -= this.history.pop()!.value.length;
    this.history.push({ value, spans: this.spans.slice() });
    this.historyChars += value.length;
    this.cursor = this.history.length - 1;
    while (this.history.length > 1 && (this.history.length > HISTORY_KEPT || this.historyChars > HISTORY_CHARS)) {
      this.historyChars -= this.history.shift()!.value.length;
      this.cursor -= 1;
    }
  }

  /**
   * If raw syntax is present, rebuild raw text and convert back to display form.
   * Position the caret by converting just the preceding text through the same span-to-raw and display steps and measuring its length.
   */
  private normalize(): void {
    const el = this.el;
    const length = el.value.length;
    const start = el.selectionStart ?? length;
    const end = el.selectionEnd ?? length;
    const next = toVisible(this.build(), this.marker, [], this.spans);
    const changed = next.value !== el.value;
    const caret = (at: number): number => toVisible(this.rawRange(0, at).raw, this.marker, [], this.spans).value.length;
    const marked = changed ? this.markedCarets(start, end, next.value) : null;
    const from = marked ? marked.from : changed ? caret(start) : start;
    const to = marked ? marked.to : changed ? (end === start ? from : caret(end)) : end;
    this.adopt(next.value, next.spans);
    if (changed) el.setSelectionRange(Math.min(from, next.value.length), Math.min(to, next.value.length));
  }

  /**
   * Insert invisible caret markers in a scratch copy, convert through raw and display form using build rules and read the new offsets.
   * Return null for fallback if either marker occurs other than once, alters the result or lies inside a span. Leave actual text and spans untouched.
   */
  private markedCarets(start: number, end: number, expected: string): { from: number; to: number } | null {
    if (this.spans.some(span => (span.start < start && start < span.end) || (span.start < end && end < span.end))) return null;
    let text = this.el.value;
    let spans = this.spans;
    const put = (at: number, mark: string): void => {
      text = text.slice(0, at) + mark + text.slice(at);
      spans = spans.map(span => (span.start >= at ? { ...span, start: span.start + 1, end: span.end + 1 } : span));
    };
    if (end > start) put(end, MARK_END);
    put(start, MARK_START);
    const visible = toVisible(this.compose(text, spans).raw, this.marker, [], spans).value;
    const once = (mark: string): boolean => visible.indexOf(mark) >= 0 && visible.indexOf(mark) === visible.lastIndexOf(mark);
    if (!once(MARK_START) || (end > start && !once(MARK_END))) return null;
    if (visible.split(MARK_START).join('').split(MARK_END).join('') !== expected) return null;
    const from = visible.indexOf(MARK_START);
    if (end <= start) return { from, to: from };
    const second = visible.indexOf(MARK_END);
    return { from, to: second - (from < second ? 1 : 0) };
  }

  /** Set value and spans together. Avoid rewriting identical text to preserve caret and undo history. */
  private adopt(value: string, spans: Span[]): void {
    if (this.el.value !== value) this.el.value = value;
    this.prev = value;
    this.spans = spans;
    this.version += 1;
    this.pending = [];
    this.edit = null;
    this.record();
    this.paint();
  }

  /** Select [from,to) and insert via execCommand. On failure assign directly and dispatch input as in mention.ts. */
  private typeIn(text: string, from: number, to: number): void {
    const el = this.el;
    el.focus();
    el.setSelectionRange(from, to);
    // Browsers may skip beforeinput and input for identical replacements. Save the range first and let beforeinput override it if fired.
    this.edit = { value: el.value, start: from, end: to, type: 'insertText' };
    if (document.execCommand('insertText', false, text)) return;
    const value = el.value;
    this.edit = { value, start: from, end: to, type: 'insertText' };
    el.value = value.slice(0, from) + text + value.slice(to);
    el.setSelectionRange(from + text.length, from + text.length);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Convert only references wholly inside [from,to) to raw form and return the text and count. */
  private rawRange(from: number, to: number): { raw: string; refs: number } {
    const value = this.el.value;
    let out = '';
    let at = from;
    let refs = 0;
    for (const span of this.spans) {
      if (span.start < from || span.end > to || value.slice(span.start, span.end) !== span.label) continue;
      out += value.slice(at, span.start) + chatRefText(span.title, span.id);
      at = span.end;
      refs += 1;
    }
    return { raw: out + value.slice(at, to), refs };
  }

  private copy(event: ClipboardEvent, cut: boolean): void {
    const el = this.el;
    this.refresh();
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (start === end || !event.clipboardData) return;
    const { raw, refs } = this.rawRange(start, end);
    // Use native handling if no complete references are selected because visible text is sufficient.
    if (!refs) return;
    event.clipboardData.setData('text/plain', el.value.slice(start, end));
    event.clipboardData.setData(CLIPBOARD_TYPE, JSON.stringify({ v: 1, raw }));
    event.preventDefault();
    if (cut && !el.readOnly && !el.disabled) document.execCommand('delete');
  }

  private paste(event: ClipboardEvent): void {
    const el = this.el;
    if (this.plain || el.readOnly || el.disabled) return;
    const data = event.clipboardData?.getData(CLIPBOARD_TYPE);
    if (!data) return;
    let raw: unknown;
    try {
      const parsed = JSON.parse(data) as { v?: unknown; raw?: unknown };
      raw = parsed && parsed.v === 1 ? parsed.raw : undefined;
    } catch { return; }
    if (typeof raw !== 'string') return;
    event.preventDefault();
    this.refresh();
    const from = el.selectionStart ?? el.value.length;
    const to = el.selectionEnd ?? from;
    const next = toVisible(raw, this.marker, this.spans.map(span => span.n));
    this.pending = next.spans.map(span => ({ ...span, start: span.start + from, end: span.end + from }));
    this.typeIn(next.value, from, to);
    this.refresh();
    this.pending = [];
  }

  /** Current span by chip index, counting only valid references. */
  private chipSpan(ordinal: number): Span | undefined {
    this.refresh();
    if (!this.spans.length) return undefined;
    const { real } = this.info();
    let seen = 0;
    for (let index = 0; index < this.spans.length; index += 1) {
      if (!real[index]) continue;
      if (seen === ordinal) return this.spans[index];
      seen += 1;
    }
    return undefined;
  }

  /** Select the span without moving focus. */
  private select(ordinal: number): void {
    const span = this.chipSpan(ordinal);
    if (span) this.el.setSelectionRange(span.start, span.end);
  }

  /** Delete just this span as one undoable edit without a detachment notice. */
  private remove(ordinal: number): void {
    const el = this.el;
    if (el.readOnly || el.disabled) return;
    const span = this.chipSpan(ordinal);
    if (span) this.removeSpan(span);
  }

  /** Select and delete a span via execCommand. On failure splice directly and dispatch input. Suppress detachment notices. */
  private removeSpan(span: Span): void {
    const el = this.el;
    el.focus();
    el.setSelectionRange(span.start, span.end);
    this.quiet = true;
    try {
      this.edit = { value: el.value, start: span.start, end: span.end, type: 'deleteContentBackward' };
      if (!document.execCommand('delete')) {
        const value = el.value;
        this.edit = { value, start: span.start, end: span.end, type: 'deleteContentBackward' };
        el.value = value.slice(0, span.start) + value.slice(span.end);
        el.setSelectionRange(span.start, span.start);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } finally { this.quiet = false; }
    this.refresh();
  }

  /** Redraw chips and close any expansion only when valid span order, titles or numbers change. Ignore position shifts alone. */
  private paint(): void {
    const host = this.options.chipsHost;
    if (!host) return;
    let shown: Span[] = [];
    if (this.spans.length) {
      const { real } = this.info();
      shown = this.spans.filter((_, index) => real[index]);
    }
    const key = shown.map(span => `${span.id}\n${span.n}\n${span.title}`).join('\n\n');
    if (key === this.painted) return;
    this.painted = key;
    host.classList.toggle('hidden', !shown.length);
    host.replaceChildren(...shown.map((span, ordinal) => this.chip(span, ordinal)));
    this.options.onChipsChanged?.();
    // Scroll the single-line container (host's parent) to the end to reveal newly inserted references.
    const grew = shown.length > this.paintedCount;
    this.paintedCount = shown.length;
    const scroller = host.parentElement;
    if (grew && scroller) scroller.scrollLeft = scroller.scrollWidth;
  }

  private chip(span: Span, ordinal: number): HTMLElement {
    const shown = span.title || chatText('chat.ref.untitled');
    const item = node('span', 'lair-chat-ref-item');
    const open = node('button', 'chat-ref-chip');
    open.type = 'button';
    open.title = shown;
    open.setAttribute('aria-label', shown);
    open.setAttribute('aria-expanded', 'false');
    open.insertAdjacentHTML('beforeend', `<span class="chat-ref-chip-icon" aria-hidden="true">${icon('chat-circle', 14)}</span>`);
    open.append(node('span', 'chat-ref-chip-name', `${span.n}. ${shown}`));
    open.addEventListener('click', () => {
      open.setAttribute('aria-expanded', open.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');
      this.select(ordinal);
    });
    const label = composerText('composer.chatRef.removeAria', { title: shown });
    const remove = node('button', 'lair-chat-ref-remove');
    remove.type = 'button';
    remove.title = label;
    remove.setAttribute('aria-label', label);
    remove.innerHTML = icon('x', 12);
    // Keep focus in the input by preventing button focus on press.
    remove.addEventListener('mousedown', event => event.preventDefault());
    remove.addEventListener('click', () => this.remove(ordinal));
    item.append(open, remove);
    return item;
  }
}
