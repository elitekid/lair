// Bundle the diff editor separately from the app UI and load it on first use.
// Extend CodeMirror 6 unifiedMergeView (@codemirror/merge) with syntax highlighting, search, undo and Cmd+S saving. Export globally as LairCodeView.
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, drawSelection, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, showTooltip, type Tooltip, WidgetType } from '@codemirror/view';
import { getChunks, getOriginalDoc, unifiedMergeView } from '@codemirror/merge';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { closeSearchPanel, findNext, findPrevious, getSearchQuery, highlightSelectionMatches, openSearchPanel, search, searchKeymap, SearchQuery, searchPanelOpen, setSearchQuery } from '@codemirror/search';
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { t as mt } from '../../shared/i18n/work-misc.js';
import { html } from '@codemirror/lang-html';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import type { EditorHandle, EditorOptions, EditorQuote, EditorSelection, LineBlock, MergeHandle, MergeOptions } from './api.js';
import { MAC_KEYS } from '../mac-keys.js';

function language(name: string): Extension {
  switch (name.toLowerCase().split('.').pop() ?? '') {
    case 'js': case 'mjs': case 'cjs': return javascript();
    case 'jsx': return javascript({ jsx: true });
    case 'ts': case 'mts': case 'cts': return javascript({ typescript: true });
    case 'tsx': return javascript({ jsx: true, typescript: true });
    case 'json': case 'jsonc': return json();
    case 'css': case 'scss': case 'less': return css();
    case 'html': case 'htm': case 'vue': case 'svelte': return html();
    case 'md': case 'markdown': case 'mdx': return markdown();
    case 'py': case 'pyw': return python();
    default: return [];
  }
}

/** Localized search bar, folded line and hunk button text requested at editor creation */
const phrases = (): Record<string, string> => ({
  'Accept': mt('workMisc.code.phrase.accept'), 'Reject': mt('workMisc.code.phrase.reject'), 'Revert this chunk': mt('workMisc.code.phrase.revertChunk'),
  '$ unchanged lines': mt('workMisc.code.phrase.unchangedLines'),
  'Find': mt('workMisc.code.phrase.find'), 'Replace': mt('workMisc.code.phrase.replaceTitle'), 'next': mt('workMisc.code.phrase.next'),
  'previous': mt('workMisc.code.phrase.previous'), 'all': mt('workMisc.code.phrase.all'), 'match case': mt('workMisc.code.phrase.matchCase'),
  'regexp': mt('workMisc.code.phrase.regexp'), 'by word': mt('workMisc.code.phrase.byWord'), 'replace': mt('workMisc.code.phrase.replace'),
  'replace all': mt('workMisc.code.phrase.replaceAll'), 'close': mt('workMisc.code.phrase.close'), 'current match': mt('workMisc.code.phrase.currentMatch'),
  'on line': mt('workMisc.code.phrase.onLine'), 'replaced $ matches': mt('workMisc.code.phrase.replacedMatches'),
  'replaced match on line $': mt('workMisc.code.phrase.replacedOnLine'), 'Go to line': mt('workMisc.code.phrase.goToLine'), 'go': mt('workMisc.code.phrase.go'),
});

/** Match the GitHub theme colors used for code in chat. */
function highlight() {
  const c = { kw: 'var(--code-kw)', str: 'var(--code-str)', com: 'var(--code-com)', num: 'var(--code-num)', fn: 'var(--code-fn)', type: 'var(--code-type)', tag: 'var(--code-tag)', bad: 'var(--code-bad)' };
  return HighlightStyle.define([
    { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.self], color: c.kw },
    { tag: [t.string, t.special(t.string), t.regexp, t.character, t.url], color: c.str },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment, t.meta], color: c.com },
    { tag: [t.number, t.bool, t.null, t.atom, t.propertyName, t.attributeName, t.constant(t.variableName), t.standard(t.variableName)], color: c.num },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], color: c.fn },
    { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], color: c.type },
    { tag: [t.tagName, t.angleBracket], color: c.tag },
    { tag: t.heading, color: c.num, fontWeight: 'bold' },
    { tag: t.link, color: c.str, textDecoration: 'underline' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strong, fontWeight: 'bold' },
    { tag: t.invalid, color: c.bad },
  ]);
}

/** Use the Lair palette with green additions and red deleted hunks matching the result card +/- colors. */
function theme(dark: boolean) {
  const [add, addText, del, delText] = ['add', 'add-text', 'del', 'del-text'].map(name => `var(--code-${name})`);
  return EditorView.theme({
    '&': { height: '100%', fontSize: '12.5px', backgroundColor: 'var(--bg-primary)', color: 'var(--text-primary)' },
    '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.55' },
    '.cm-content': { caretColor: 'var(--text-primary)', paddingBottom: '24px' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text-primary)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--code-selection)' },
    '.cm-gutters': { backgroundColor: 'var(--bg-primary)', color: 'var(--text-tertiary)', border: 'none', borderRight: '1px solid var(--border)' },
    '.cm-activeLine': { backgroundColor: 'var(--code-active-line)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-secondary)' },
    '&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine': { backgroundColor: add },
    '&.cm-merge-b .cm-changedText': { background: addText },
    '& .cm-deletedChunk': { backgroundColor: del, paddingLeft: '6px', minHeight: '1px' },
    '& .cm-deletedChunk .cm-deletedText': { background: delText },
    '&.cm-merge-b .cm-changedLineGutter': { background: 'var(--success)' },
    '& .cm-deletedLineGutter': { background: 'var(--danger)' },
    // Give buttons their own row above each hunk to keep line endings visible in narrow panels.
    '& .cm-deletedChunk .cm-chunkButtons': { position: 'static', display: 'flex', justifyContent: 'flex-end', gap: '4px', padding: '3px 6px 2px 0' },
    '& .cm-deletedChunk button': {
      font: '600 11px var(--font-sans)', padding: '1px 8px', borderRadius: 'var(--ux-r-row)', cursor: 'pointer', margin: '0',
      background: 'var(--bg-tertiary)', color: 'var(--text-primary)', border: '1px solid var(--border)',
    },
    '& .cm-deletedChunk button[name=accept]': { color: 'var(--success)', background: 'var(--bg-tertiary)' },
    '& .cm-deletedChunk button[name=reject]': { color: 'var(--danger)', background: 'var(--bg-tertiary)' },
    '& .cm-deletedChunk button:hover': { borderColor: 'var(--border-strong)' },
    '& .cm-collapsedLines': { color: 'var(--text-secondary)', background: 'var(--bg-secondary)', fontFamily: 'var(--font-sans)', fontSize: '11.5px' },
    '.cm-panels': { backgroundColor: 'var(--bg-secondary)', color: 'var(--text-primary)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
    '.cm-search': { fontFamily: 'var(--font-sans)', fontSize: '12px' },
    '.cm-textfield': { backgroundColor: 'var(--bg-primary)', color: 'var(--text-primary)', border: '1px solid var(--border)', borderRadius: 'var(--ux-r-control)' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-primary)', border: '1px solid var(--border)', borderRadius: 'var(--ux-r-control)' },
    '.cm-searchMatch': { backgroundColor: 'var(--code-match)' },
    '.cm-searchMatch-selected': { backgroundColor: 'var(--code-match-selected)' },
    // Conversation quote chip
    '.cm-tooltip.cm-lair-quote': { border: 'none', backgroundColor: 'transparent' },
    '.cm-lair-quote button': {
      font: '600 11px var(--font-sans)', padding: '2px 9px', borderRadius: 'var(--ux-r-row)', cursor: 'pointer', whiteSpace: 'nowrap',
      background: 'var(--bg-tertiary)', color: 'var(--text-primary)', border: '1px solid var(--border-strong)', boxShadow: 'var(--shadow-hard-box, 0 2px 8px rgb(from var(--shadow-user-color) r g b / calc(0.28 * alpha * var(--shadow-k))))',
    },
    '.cm-lair-quote button:hover': { borderColor: 'var(--accent)' },
    '.cm-lair-quote': { display: 'flex', gap: '4px' },
    // Show the gutter plus only on line hover.
    '.cm-lair-comment-gutter': { width: '18px' },
    '.cm-lair-comment-gutter .cm-gutterElement': { cursor: 'pointer', textAlign: 'center' },
    '.cm-lair-plus': { opacity: '0', color: 'var(--text-secondary)', font: '600 13px var(--font-sans)' },
    '.cm-lair-comment-gutter .cm-gutterElement:hover .cm-lair-plus': { opacity: '1' },
  }, { dark });
}

function find(view: EditorView, action: 'open' | 'next' | 'previous') {
  if (action === 'open') openSearchPanel(view);
  else if (action === 'next') findNext(view);
  else findPrevious(view);
}

/** Match count limit for screen search commands. */
const SEARCH_COUNT_MAX = 1000;

/**
 * Set the query, open search and navigate forward or backward (close dismisses it). Restore the original focus after opening search.
 * Count matches in one pass up to 1000. Use the match spanning the selection for the current index or null if absent from the first 1000.
 */
function searchEditor(view: EditorView, query: { query: string; caseSensitive?: boolean; regexp?: boolean; wholeWord?: boolean } | null, direction: 'next' | 'previous' | 'close') {
  if (direction === 'close' || !query) {
    closeSearchPanel(view);
    return { matches: 0, index: 0, capped: false };
  }
  const next = new SearchQuery({ search: query.query, caseSensitive: query.caseSensitive === true, literal: true, regexp: query.regexp === true, wholeWord: query.wholeWord === true });
  if (!next.valid) return 'invalid' as const;
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // Open search before setting the query because CodeMirror resets it to the selection on open.
  if (!searchPanelOpen(view.state)) openSearchPanel(view);
  view.dispatch({ effects: setSearchQuery.of(next) });
  if (direction === 'next') findNext(view);
  else findPrevious(view);
  if (before && before !== document.body && before.isConnected) before.focus();
  else if (document.activeElement instanceof HTMLElement && view.dom.contains(document.activeElement)) document.activeElement.blur();
  const selection = view.state.selection.main;
  const cursor = next.getCursor(view.state);
  let matches = 0;
  let index: number | null = null;
  let capped = false;
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    if (matches >= SEARCH_COUNT_MAX) { capped = true; break; }
    matches++;
    if (index === null && step.value.from === selection.from && step.value.to === selection.to) index = matches;
  }
  if (!matches) index = 0;
  return { matches, index, capped };
}

/** Remember Cmd+S (Ctrl+S on Windows and Linux) during composition and save when it ends. Shared by merge and editor. */
function saveAfterComposition(view: EditorView, save: () => void): () => void {
  const mac = MAC_KEYS;
  let pressed = 0;
  const onKey = (event: KeyboardEvent) => {
    if ((mac ? event.metaKey : event.ctrlKey) && event.code === 'KeyS' && (event.isComposing || event.keyCode === 229)) pressed = Date.now();
  };
  const onEnd = () => {
    if (pressed && Date.now() - pressed < 1000) setTimeout(save, 50);
    pressed = 0;
  };
  view.dom.addEventListener('keydown', onKey, true);
  view.dom.addEventListener('compositionend', onEnd, true);
  return () => { view.dom.removeEventListener('keydown', onKey, true); view.dom.removeEventListener('compositionend', onEnd, true); };
}

/** Expand selection to whole lines. Exclude the final line if selection ends at its start. */
function quoteOf(state: EditorState): EditorQuote | null {
  const range = state.selection.main;
  if (range.empty) return null;
  const first = state.doc.lineAt(range.from);
  let last = state.doc.lineAt(range.to);
  if (range.to === last.from && last.number > first.number) last = state.doc.line(last.number - 1);
  return { from: first.number, to: last.number, text: state.doc.sliceString(first.from, last.to) };
}

/** Conversation quote chip and Cmd+L. Show the chip at the selection end only with editor focus and a nonempty selection. */
function quoteExtension(onQuote: ((quote: EditorQuote) => void) | undefined, label: string, comment?: { run(quote: EditorQuote): void; label: string }): Extension {
  const setFocus = StateEffect.define<boolean>();
  const focused = StateField.define<boolean>({
    create: () => false,
    update: (value, tr) => { for (const effect of tr.effects) if (effect.is(setFocus)) return effect.value; return value; },
  });
  const tip = (state: EditorState): Tooltip | null => {
    const range = state.selection.main;
    if (range.empty || !state.field(focused)) return null;
    return {
      pos: range.head, above: range.head < range.anchor, strictSide: false, arrow: false,
      create: view => {
        const dom = document.createElement('div');
        dom.className = 'cm-lair-quote';
        if (onQuote) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          // Prevent focus changes on press so the editor keeps focus and the chip stays visible.
          button.onmousedown = event => { event.preventDefault(); const quote = quoteOf(view.state); if (quote) onQuote(quote); };
          dom.append(button);
        }
        if (comment) {
          const note = document.createElement('button');
          note.type = 'button';
          note.className = 'cm-lair-comment-button';
          note.textContent = comment.label;
          note.onmousedown = event => { event.preventDefault(); const quote = quoteOf(view.state); if (quote) comment.run(quote); };
          dom.append(note);
        }
        return { dom };
      },
    };
  };
  const tooltip = StateField.define<Tooltip | null>({
    create: () => null,
    update: (value, tr) => tr.docChanged || tr.selection || tr.effects.some(effect => effect.is(setFocus)) ? tip(tr.state) : value,
    provide: field => showTooltip.from(field),
  });
  return [
    focused, tooltip,
    EditorView.focusChangeEffect.of((_state, focusing) => setFocus.of(focusing)),
    onQuote ? Prec.high(keymap.of([{ key: 'Mod-l', preventDefault: true, run: view => { const quote = quoteOf(view.state); if (!quote) return false; onQuote(quote); return true; } }])) : [],
  ];
}



const observers = new WeakMap<HTMLElement, ResizeObserver>();

/** One block below a line range. Changes builds the inner DOM and the editor only positions it. */
class BlockWidget extends WidgetType {
  constructor(readonly id: string, readonly dom: HTMLElement) { super(); }
  eq(other: BlockWidget) { return other.id === this.id && other.dom === this.dom; }
  // Use wrapper padding because margins escape widget height and misalign the gutter. Remeasure on height changes from textarea resizing or wrapping.
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lair-block';
    wrap.append(this.dom);
    const observer = new ResizeObserver(() => view.requestMeasure());
    observer.observe(wrap);
    observers.set(wrap, observer);
    return wrap;
  }
  destroy(dom: HTMLElement) { observers.get(dom)?.disconnect(); observers.delete(dom); }
  // Ignore events inside the box so text fields receive keyboard and mouse events directly.
  ignoreEvent() { return true; }
}

/** One gutter plus per document line. Deleted line widgets have no marker. CSS controls visibility on line hover. */
class PlusMarker extends GutterMarker {
  toDOM() {
    const plus = document.createElement('span');
    plus.className = 'cm-lair-plus';
    plus.textContent = '+';
    return plus;
  }
}
const plusMarker = new PlusMarker();

/** Comment request gutter and blocks below line ranges. Comment content and state are external. */
function commentExtension(onComment: (range: EditorQuote) => void): { extension: Extension; setBlocks: (view: EditorView, blocks: LineBlock[]) => void } {
  const setBlocks = StateEffect.define<LineBlock[]>();
  const place = (state: EditorState, blocks: LineBlock[]): DecorationSet => {
    const ranges = blocks.map(block => {
      const line = state.doc.line(Math.max(1, Math.min(block.to, state.doc.lines)));
      return Decoration.widget({ widget: new BlockWidget(block.id, block.dom), block: true, side: 1 }).range(line.to);
    });
    return Decoration.set(ranges, true);
  };
  const field = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update: (value, tr) => {
      for (const effect of tr.effects) if (effect.is(setBlocks)) return place(tr.state, effect.value);
      return tr.docChanged ? value.map(tr.changes) : value;
    },
    provide: f => EditorView.decorations.from(f),
  });
  /** Exclude the empty line after a final newline from comment targets, matching docLines in review-comments. */
  const trailingBlank = (doc: { lines: number; lineAt(pos: number): { number: number; length: number } }, pos: number) => {
    const at = doc.lineAt(pos);
    return doc.lines > 1 && at.number === doc.lines && at.length === 0;
  };
  const plus = gutter({
    class: 'cm-lair-comment-gutter',
    lineMarker: (view, line) => (trailingBlank(view.state.doc, line.from) ? null : plusMarker),
    initialSpacer: () => plusMarker,
    domEventHandlers: {
      mousedown: (view, line, event) => {
        event.preventDefault();
        if (trailingBlank(view.state.doc, line.from)) return true;
        const number = view.state.doc.lineAt(line.from).number;
        onComment({ from: number, to: number, text: view.state.doc.line(number).text });
        return true;
      },
    },
  });
  return { extension: [field, plus], setBlocks: (view, blocks) => { view.dispatch({ effects: setBlocks.of(blocks) }); view.requestMeasure(); } };
}

/**
 * Group syntax highlighting and editor theme in one compartment so app theme changes recolor open editors and diffs.
 * Share one compartment across editors since each state stores its own value.
 */
const colors = new Compartment();
const liveViews = new Set<EditorView>();
function colorExtensions(dark: boolean): Extension { return [syntaxHighlighting(highlight()), theme(dark)]; }
new MutationObserver(() => {
  const dark = document.documentElement.dataset.theme !== 'light';
  for (const view of liveViews) view.dispatch({ effects: colors.reconfigure(colorExtensions(dark)) });
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-rev'] });

function baseExtensions(name: string, dark: boolean, readOnly: boolean, save: () => void, roSlot?: Compartment): Extension[] {
  return [
    lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), drawSelection(), indentOnInput(), bracketMatching(),
    highlightActiveLine(), highlightSelectionMatches(), EditorView.lineWrapping,
    colors.of(colorExtensions(dark)), language(name), search({ top: true }),
    keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { save(); return true; } }, ...searchKeymap, ...historyKeymap, ...defaultKeymap]),
    roSlot ? roSlot.of(EditorState.readOnly.of(readOnly)) : EditorState.readOnly.of(readOnly), EditorState.phrases.of(phrases()),
  ];
}

function clampPos(doc: EditorState['doc'], pos: number) {
  return Math.max(0, Math.min(pos, doc.length));
}

function clampSelection(doc: EditorState['doc'], selection: EditorSelection): EditorSelection {
  const anchor = clampPos(doc, selection.anchor);
  const head = clampPos(doc, selection.head);
  return anchor === selection.anchor && head === selection.head ? selection : { anchor, head };
}


/** Treat missing saved text or differing lengths as dirty. Compare full text only for equal lengths. */
function differs(doc: EditorState['doc'], text: string | undefined): boolean {
  if (text === undefined) return true;
  return doc.length !== text.length || doc.toString() !== text;
}

/** Per-editor getter normalizing saved line endings to document LF only when the source string changes. */
function savedReader(saved: (() => string) | undefined): () => string | undefined {
  let raw: string | undefined;
  let normalized = '';
  return () => {
    if (!saved) return undefined;
    const now = saved();
    if (now !== raw) { raw = now; normalized = now.includes('\r') ? now.replace(/\r\n?/g, '\n') : now; }
    return normalized;
  };
}

function editor(options: EditorOptions): EditorHandle {
  let dirty = false;
  let revision = 0;
  const savedText = savedReader(options.saved);
  const setDirty = (value: boolean) => { if (dirty !== value) { dirty = value; options.onDirty(value); } };
  const save = () => { options.onSave(); };
  const roSlot = new Compartment();
  const view = new EditorView({
    parent: options.parent,
    state: EditorState.create({
      doc: options.text,
      extensions: [...baseExtensions(options.name, options.dark, options.readOnly, save, roSlot),
        options.onQuote
          ? quoteExtension(options.onQuote ? quote => options.onQuote?.(quote) : undefined, options.quoteLabel ?? mt('workMisc.code.quote'))
          : [],
        EditorView.updateListener.of(update => { if (update.docChanged) setDirty(differs(update.state.doc, savedText())); }),
        // Count all document changes, local and collaborative, for screen command bufferRev.
        EditorView.updateListener.of(update => { if (update.docChanged) revision++; })],
    }),
  });
  const goto = (at: number) => {
    const line = view.state.doc.line(Math.max(1, Math.min(at, view.state.doc.lines)));
    view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
  };
  const place = (selection: EditorSelection) => {
    const clamped = clampSelection(view.state.doc, selection);
    view.dispatch({ selection: clamped, effects: EditorView.scrollIntoView(clamped.head, { y: 'center' }) });
  };
  if (options.selection) place(options.selection);
  else if (options.line && options.line > 0) goto(options.line);
  if (options.dirty) {
    // If the initial draft matches saved text, setDirty emits nothing. Notify the owner once to clear any existing dirty tab marker.
    if (differs(view.state.doc, savedText())) setDirty(true);
    else options.onDirty(false);
  }
  const stop = saveAfterComposition(view, save);
  liveViews.add(view);
  return {
    text: () => view.state.doc.toString(),
    length: () => view.state.doc.length,
    slice: (from, to) => view.state.doc.sliceString(from, to),
    replace: (from, to, insert) => view.dispatch({ changes: { from, to, insert }, userEvent: 'input', annotations: isolateHistory.of('full') }),
    // Recheck current text against the current baseline to preserve undo before a save response. Treat unknown saved text as clean.
    setReadOnly: on => view.dispatch({ effects: roSlot.reconfigure(EditorState.readOnly.of(on)) }),
    markSaved: () => setDirty(options.saved ? differs(view.state.doc, savedText()) : false),
    dirty: () => dirty,
    line: () => view.state.doc.lineAt(view.state.selection.main.head).number,
    selection: () => {
      const range = view.state.selection.main;
      return { anchor: range.anchor, head: range.head };
    },
    goto,
    place,
    focus: () => view.focus(),
    find: action => find(view, action),
    rev: () => revision,
    search: (query, direction) => searchEditor(view, query, direction),
    searchState: () => ({ open: searchPanelOpen(view.state), query: getSearchQuery(view.state).search }),
    destroy: () => { stop(); liveViews.delete(view); view.destroy(); },
  };
}

function merge(options: MergeOptions): MergeHandle {
  const { mode } = options;
  const readOnly = mode !== 'unstaged';
  let dirty = false;
  const savedText = savedReader(options.saved);
  const setDirty = (value: boolean) => { if (dirty !== value) { dirty = value; options.onDirty(value); } };
  const controls = mode === 'view' ? false : (type: 'accept' | 'reject', action: (event: MouseEvent) => void) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.name = type;
    // Offer only unstaging for staged changes. Committing accepts them.
    if (mode === 'staged' && type === 'accept') { button.hidden = true; return button; }
    button.textContent = type === 'accept' ? mt('workMisc.code.chunk.accept') : mode === 'staged' ? mt('workMisc.code.chunk.unaccept') : mt('workMisc.code.chunk.revert');
    button.title = type === 'accept' ? mt('workMisc.code.chunk.acceptTitle') : mode === 'staged' ? mt('workMisc.code.chunk.unacceptTitle') : mt('workMisc.code.chunk.revertTitle');
    button.onmousedown = event => {
      event.preventDefault();
      const reason = options.blocked();
      if (reason) { options.onBlocked(reason); return; }
      action(event);
    };
    return button;
  };
  const comments = options.onComment ? commentExtension(range => options.onComment?.(range)) : null;
  const view = new EditorView({
    parent: options.parent,
    state: EditorState.create({
      doc: options.current,
      extensions: [
        ...baseExtensions(options.name, options.dark, readOnly, () => options.onSave()),

        unifiedMergeView({ original: options.original, mergeControls: controls, highlightChanges: true, gutter: true, syntaxHighlightDeletions: true,
          collapseUnchanged: { margin: 3, minSize: 4 } }),
        // For stacked files, let editors grow with content and the outer panel handle scrolling.
        options.autoHeight ? Prec.highest(EditorView.theme({ '&': { height: 'auto' }, '.cm-content': { paddingBottom: '2px' } })) : [],
        options.onJump ? Prec.highest(keymap.of([
          { key: MAC_KEYS ? 'Mod-Alt-ArrowDown' : 'Alt-PageDown', preventDefault: true, run: () => { options.onJump?.(1); return true; } },
          { key: MAC_KEYS ? 'Mod-Alt-ArrowUp' : 'Alt-PageUp', preventDefault: true, run: () => { options.onJump?.(-1); return true; } },
        ])) : [],
        comments?.extension ?? [],
        options.onQuote ? quoteExtension(quote => options.onQuote?.(quote), options.quoteLabel ?? mt('workMisc.code.quote'),
          options.onComment ? { run: quote => options.onComment?.(quote), label: options.commentLabel ?? mt('workMisc.code.opinion') } : undefined) : [],
        EditorView.updateListener.of(update => {
          let edited = false;
          for (const tr of update.transactions) {
            if (tr.isUserEvent('accept')) options.onAccept(getOriginalDoc(update.state).toString());
            else if (tr.isUserEvent('revert')) options.onReject(update.state.doc.toString());
            else if (tr.docChanged) edited = true;
          }
          // Compare only once per update.
          if (edited) setDirty(differs(update.state.doc, savedText()));
        }),
      ],
    }),
  });
  if (options.dirty) {
    if (differs(view.state.doc, savedText())) setDirty(true);
    else options.onDirty(false);
  }
  // During Korean two-set input, the IME consumes Cmd+S to commit composition before editor shortcuts receive it.
  // Bind directly to the editor wrapper because CodeMirror skips its key handlers during composition.
  const stop = saveAfterComposition(view, () => options.onSave());
  liveViews.add(view);
  return {
    setBlocks: blocks => comments?.setBlocks(view, blocks),
    text: () => view.state.doc.toString(),
    original: () => getOriginalDoc(view.state).toString(),
    markSaved: () => setDirty(options.saved ? differs(view.state.doc, savedText()) : false),
    discardEdits: () => setDirty(false),
    dirty: () => dirty,
    chunks: () => getChunks(view.state)?.chunks.length ?? 0,
    line: () => view.state.doc.lineAt(view.state.selection.main.head).number,
    focus: () => view.focus(),
    find: action => find(view, action),
    destroy: () => { stop(); liveViews.delete(view); view.destroy(); },
  };
}

(globalThis as unknown as { LairCodeView?: import('./api.js').CodeViewApi }).LairCodeView = { merge, editor };
