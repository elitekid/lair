// Show changes in Markdown preview.
// Manage the bar, list, side-by-side view, navigation, context menus and per-tab enablement. Lazy-loaded diff.ts computes comparisons and builds DOM.
// panels/viewer.ts calls this module. Receive dependencies via ctx to avoid importing the viewer.
// On each viewer render syncMdChanges only stores values and updates button state. Schedule comparisons and revision refreshes asynchronously as needed without synchronous I/O, DOM rebuilds or layout reads.
import { MD_DIFF_HISTORY_LIMIT as LABEL_VERSIONS_MAX } from '../../shared/ipc-channels.js';
import type { CheckpointExcludeReason, FileVersionLine, FileVersionView } from '../../shared/file-version-types.js';
import { t as fpText } from '../../shared/i18n/file-preview.js';
import { uiLanguage, uiLocale } from '../../shared/i18n/core.js';
import { wireLocal } from '../../shared/i18n/wire.js';
import type { CommandId } from '../../shared/commands.js';
import { registerContextMenu, type MenuGroup, type MenuItem } from '../context-menu.js';
import { engineDisplayName } from '../engine-label.js';
import { app } from '../state.js';
import { keyLabel } from '../keybindings.js';
import { icon } from '../icon-render.js';
import { basename, formatRelativeTime, messageOf, node } from '../util.js';

import type { CodeChangeKind, CodeCompare, CodeViewOptions } from './code-diff.js';

type DiffModule = typeof import('./diff.js');
type CodeModule = typeof import('./code-diff.js');
type ChangeKind = CodeChangeKind;
type ChangeFormat = 'md' | 'code';

export interface MdChangesContext {
  /** Viewer tab object keyed for enablement */
  tab: object;
  /** Text currently rendering */
  text: string;
  /** Markdown preview or code view */
  format: ChangeFormat;
  /** Code highlighting function returning undefined for plain text */
  highlight?: (text: string) => string | undefined;
  /** Whether code view wraps long lines */
  wrap?: boolean;
  /** Project folder and relative path for project files */
  project?: { folder: string; rel: string };
  /** Files outside conversation folders and registered projects lack history storage. Show the button but only explain on click, without comparison or revision requests. */
  outside?: boolean;
  /** Viewer-supplied hints for explaining absent history. Avoid scanning app.snapshot here. */
  hint?: () => MdChangesHint | undefined;
  /** Redraw only the body */
  rerender: () => void;
}

export interface MdChangesHint {
  /** This file belongs to a temporary conversation */
  temporary?: boolean;
  /** For original repository files in worktree conversations, provide the worktree folder and slash-separated relative path of the corresponding file */
  worktree?: { dir: string; rel: string };
}

/** Map revision exclusion codes to message keys. Branch on codes without comparing backend text. */
const EXCLUDE_KEY = {
  ignored: 'filePreview.mdChg.noHistory.ignored',
  'default-exclude': 'filePreview.mdChg.noHistory.defaultExclude',
  size: 'filePreview.mdChg.noHistory.size',
  'sub-repo': 'filePreview.mdChg.noHistory.subRepo',
  special: 'filePreview.mdChg.noHistory.special',
  unreadable: 'filePreview.mdChg.noHistory.special',
} as const satisfies Record<CheckpointExcludeReason, string>;

/** Baseline option for latest record to present. Revision IDs are nonempty */
const LATEST_VALUE = '';

/** Maximum cached text-to-block arrays */
const BLOCKS_MAX = 3;
type MarkdownBlock = { type: string; raw: string; html: string };
/** Wait before comparing changed text to reduce IPC while typing drafts */
const RECOMPUTE_DELAY_MS = 300;
/** Duration of focus outline on the destination block */
const CURRENT_MS = 1400;

const KIND_KEY = {
  mod: 'filePreview.mdChg.kind.mod',
  add: 'filePreview.mdChg.kind.add',
  del: 'filePreview.mdChg.kind.del',
} as const;
const KIND_SIGN: Record<ChangeKind, string> = { mod: '~', add: '+', del: '−' };
const KINDS: readonly ChangeKind[] = ['mod', 'add', 'del'];
const LINE_KEY = {
  op: 'filePreview.mdChg.line.op',
  app: 'filePreview.mdChg.line.app',
  outside: 'filePreview.mdChg.line.outside',
  overlap: 'filePreview.mdChg.line.overlap',
  first: 'filePreview.mdChg.line.first',
  now: 'filePreview.mdChg.line.now',
} as const;

interface Computed {
  root: HTMLElement;
  marks: HTMLElement[];
  counts: { mod: number; add: number; del: number };
  ops?: import('./diff.js').Op[];
  /** Map chip labels to rows for opening requests. Use text only for lookup, never branching. */
  labelLines: Map<string, FileVersionLine>;
  /** Code line comparison and number column. Changes-only and side-by-side views rebuild DOM from these without recomputing. */
  cmp?: CodeCompare;
  codeLabels?: CodeLabels;
}

interface CodeLabels { labels: number[]; labelText: (k: number) => string | undefined }

/** One comparison result. Without computed, show only message below the bar. */
interface Outcome {
  text: string;
  computed?: Computed;
  message?: string;
  /** Show an action appropriate to missing history in the bar, such as opening the worktree file. */
  action?: { label: string; run: (opener: HTMLElement) => void };
  notes: string[];
}

interface SideView { el: HTMLElement; pairs: [HTMLElement, HTMLElement][]; marks: HTMLElement[]; /** Cancel scheduled scroll synchronization frame */ stop: () => void }

interface State {
  on: boolean;
  /** Automatically enabled by settings before any manual button click */
  auto: boolean;
  /** Whether history has a default baseline (ai or op row). Undefined before loading. Show automatic changes only when true. */
  hasHistory?: boolean;
  /** Without a default baseline use latest recorded contents for unrecorded manual edits after initial recording. Set top to -1 with no rows after baseline. */
  latestBase: boolean;
  /** Revision response now.unrecorded detects baseline changes after refresh */
  unrecorded: boolean;
  /** Revision response excluded triggers recomparison on a new exclusion reason even with unchanged history */
  excluded?: CheckpointExcludeReason;
  /** Last request completion generation (finishGen) applied to this tab. Reload history on mismatch. */
  genSeen: number;
  /** History refresh in progress. Fetch newer generations after it finishes. */
  rereading: boolean;
  ctx?: MdChangesContext;
  projectKey: string;
  /** User-selected row whose immediately preceding revision is the baseline. Otherwise use default */
  baseId?: string;
  listOpen: boolean;
  side: boolean;
  /** Changing view mode clears only results and preserves history and revision text */
  format: ChangeFormat;
  /** Remember code view changes-only mode per tab */
  context: boolean;
  /** History newest first excluding now, and baseline row index marking the inclusive comparison boundary */
  hist: FileVersionLine[];
  top: number;
  outcome?: Outcome;
  /** Text submitted or already compared. Avoid duplicate comparisons */
  wantText?: string;
  token: number;
  codeAbort?: AbortController;
  timer?: number;
  currentTimer?: number;
  current: number;
  sideView?: SideView;
  posEl?: HTMLElement;
  /** Cache immutable revision text by revision ID for reuse */
  texts: Map<string, { text: string } | { reason: string }>;
  /** Cache the last BLOCKS_MAX markdownBlocks results by text */
  blocks: Map<string, MarkdownBlock[]>;
}

// Key state by file tab key so reopening a file in its existing tab preserves state.
// pruneMdChanges removes absent keys. Closing or replacing a temporary tab restores settings-based enablement next time.
const stateMap = new Map<unknown, State>();
const keyOf = (tab: object): unknown => { const key = (tab as { key?: unknown }).key; return typeof key === 'string' ? key : tab; };
const states = {
  get(tab: object | undefined): State | undefined { return tab ? stateMap.get(keyOf(tab)) : undefined; },
  set(tab: object, state: State): void {
    stateMap.set(keyOf(tab), state);
  },
};
/** Increment request completion generation on each drop in running conversation count. Count only on conversation array changes to avoid scanning every render. */
let finishGen = 0;
let sessionsSeen: unknown;
let runningSeen = 0;
let shownCtx: MdChangesContext | undefined;
let diffModule: DiffModule | undefined;
let codeModule: CodeModule | undefined;
let button: HTMLButtonElement | undefined;
let buttonShown: boolean | undefined;
let buttonPressed: boolean | undefined;

/** Initialize according to settings. auto means the user has yet to click the button. */
function newState(ctx: MdChangesContext): State {
  return { on: true, auto: true, latestBase: false, unrecorded: false, genSeen: finishGen, rereading: false, ctx, projectKey: projectKeyOf(ctx), listOpen: false, side: false, format: ctx.format, context: false, hist: [], top: -1, token: 0, current: -1, texts: new Map(), blocks: new Map() };
}

function projectKeyOf(ctx: MdChangesContext): string {
  return ctx.project ? `${ctx.project.folder}\0${ctx.project.rel}` : '';
}

function shownState(): State | undefined {
  return shownCtx ? states.get(shownCtx.tab) : undefined;
}

function clearTimers(state: State): void {
  if (state.timer !== undefined) { window.clearTimeout(state.timer); state.timer = undefined; }
  if (state.currentTimer !== undefined) { window.clearTimeout(state.currentTimer); state.currentTimer = undefined; }
}

function resetResult(state: State): void {
  state.codeAbort?.abort();
  state.token += 1;
  state.outcome = undefined;
  state.wantText = undefined;
  dropSide(state);
  state.current = -1;
  state.posEl = undefined;
}

function dropSide(state: State): void {
  state.sideView?.stop();
  state.sideView = undefined;
}

/** On tab eviction cancel timers and scheduled frames and invalidate pending comparisons. */
function disposeState(state: State): void {
  clearTimers(state);
  dropSide(state);
  state.codeAbort?.abort();
  state.token += 1;
  state.texts.clear();
  state.blocks.clear();
}

// ---- Viewer entry points ----

/**
 * Automatic mode takes effect only after comparison finds change history. Keep the normal view while waiting, without history or with unsaved editor changes.
 * This prevents flicker for files without history and avoids remounting code editors.
 */
function effectiveOn(state: State | undefined): boolean {
  if (!state?.on) return false;
  if (!state.auto) return true;
  return state.hasHistory === true && (state.ctx?.tab as { dirty?: boolean } | undefined)?.dirty !== true;
}

/** Count running conversations only when the array changes and advance completion generation if the count drops. */
function noteFinishedRequests(): void {
  const sessions = app.snapshot?.sessions;
  if (sessions === sessionsSeen) return;
  sessionsSeen = sessions;
  let count = 0;
  for (const session of sessions ?? []) {
    const status = session.status;
    if (status === 'running' || status === 'waiting-approval' || status === 'stopping') count += 1;
  }
  if (count < runningSeen) finishGen += 1;
  runningSeen = count;
}

/** Check revision IDs, order and unrecorded current text status because these can change baseline selection. */
function historyChanged(state: State, next: FileVersionLine[], unrecorded: boolean, excluded: CheckpointExcludeReason | undefined): boolean {
  if (unrecorded !== state.unrecorded) return true;
  if (excluded !== state.excluded) return true;
  if (next.length !== state.hist.length) return true;
  return next.some((line, index) => line.id !== state.hist[index].id);
}

/** Refresh history after request completion. Preserve results and compare again only if the default baseline or row count changes. */
async function rereadHistory(state: State): Promise<void> {
  const project = state.ctx?.project;
  if (!project || state.rereading) return;
  state.rereading = true;
  const gen = finishGen;
  // Mark this generation handled to prevent immediate retries even on read failure.
  state.genSeen = gen;
  const token = state.token;
  try {
    const { versions: list } = await window.lair.changes({ kind: 'list-file-versions', folder: project.folder, path: project.rel });
    if (!mdChangesEnabled() || !state.on) return;
    // A newer comparison started meanwhile handles its own list read.
    if (state.token !== token) return;
    const next: FileVersionLine[] = (list?.versions ?? []).filter(line => line.kind !== 'now');
    if (!historyChanged(state, next, list?.now?.unrecorded === true, list?.excluded)) return;
    resetResult(state);
    // When active, redraw to request comparison. Otherwise keep the automatic view without history unchanged and request comparison only. done redraws on completion.
    if (effectiveOn(state)) { if (shownCtx?.tab && states.get(shownCtx.tab) === state) state.ctx?.rerender(); }
    else if (state.ctx) request(state, state.ctx.text);
  } catch {
    // Keep previous results on refresh failure.
  } finally {
    state.rereading = false;
    // Read again if another request finished during loading and this tab remains visible.
    if (finishGen !== gen && state.on && shownCtx?.tab && states.get(shownCtx.tab) === state) void rereadHistory(state);
  }
}

/** Discard state for absent tab keys. Small tab and state counts allow calling on every render. */
export function pruneMdChanges(tabs: readonly object[]): void {
  if (!stateMap.size) return;
  const keys = tabs.map(keyOf);
  for (const [key, state] of stateMap) {
    if (keys.includes(key)) continue;
    stateMap.delete(key);
    disposeState(state);
  }
}

export function syncMdChanges(ctx: MdChangesContext | undefined): void {
  shownCtx = ctx;
  // Count even while hidden to reflect intervening completions on return. Exit immediately for the same conversation array.
  if (mdChangesEnabled()) noteFinishedRequests();
  if (ctx) {
    let state = states.get(ctx.tab);
    if (!state && ctx.project && mdChangesEnabled()) {
      // With the setting enabled, open files with project history in changes mode. done redraws when comparison completes.
      state = newState(ctx);
      states.set(ctx.tab, state);
    }
    if (state) {
      state.ctx = ctx;
      // Refresh history for completions missing from this tab, including while viewing other tabs.
      if (state.on && state.genSeen !== finishGen) void rereadHistory(state);
      if (state.format !== ctx.format) { state.format = ctx.format; resetResult(state); }
      const key = projectKeyOf(ctx);
      if (key !== state.projectKey) {
        state.projectKey = key;
        state.baseId = undefined;
        state.hasHistory = undefined;
        state.latestBase = false;
        state.unrecorded = false;
        state.excluded = undefined;
        state.hist = [];
        state.top = -1;
        state.texts.clear();
        state.blocks.clear();
        resetResult(state);
      }
      // Inactive automatic mode uses the normal body so mdChangesBody never requests comparison. Request it here and let request skip identical text.
      if (state.on && !effectiveOn(state) && state.auto && state.outcome?.text !== ctx.text) request(state, ctx.text);
    }
  }
  paintButton();
}

/** Check snapshot.viewOptions.changeMarks. Default to enabled before saving or on older hosts missing the value. */
export function mdChangesEnabled(): boolean {
  return app.snapshot?.viewOptions?.changeMarks !== false;
}

export function mdChangesAvailable(): boolean {
  return mdChangesEnabled() && Boolean(shownCtx?.project || shownCtx?.outside);
}

export function mdChangesOn(): boolean {
  return mdChangesEnabled() && Boolean((shownCtx?.project || shownCtx?.outside) && effectiveOn(shownState()));
}

/** Effective per-tab enablement controls project editor fallback to read view. Automatic mode requires recorded changes. */
export function mdChangesShownFor(tab: object): boolean {
  return mdChangesEnabled() && effectiveOn(states.get(tab));
}

let enabledSeen = true;

/**
 * Called on each render after settings updates through app.ts snapshot refresh. Ignore unchanged values.
 * On disable clear all tabs' enablement, timers, comparison results and revision text caches. Hide the button and redraw the visible body.
 * On enable restore the button and restart the visible tab enabled according to settings.
 * Other tabs also start enabled when shown because disabling cleared their state.
 */
export function syncMdChangesEnabled(): void {
  const enabled = mdChangesEnabled();
  if (enabled === enabledSeen) return;
  enabledSeen = enabled;
  if (!enabled) {
    for (const state of stateMap.values()) disposeState(state);
    stateMap.clear();
  }
  // After enabling, the next syncMdChanges creates fresh enabled state for the visible tab.
  paintButton();
  shownCtx?.rerender();
}

export function toggleMdChanges(): void {
  const ctx = shownCtx;
  if (!(ctx?.project || ctx?.outside) || !mdChangesEnabled()) return;
  let state = states.get(ctx.tab);
  if (!state) { state = newState(ctx); states.set(ctx.tab, state); }
  state.ctx = ctx;
  // Toggle effective state and clear auto on manual click. In automatic mode without history, clicking shows the bar and missing history message.
  const wasOn = effectiveOn(state);
  state.on = !wasOn;
  state.auto = false;
  if (state.on) resetResult(state);
  else {
    // On disable clear loaded text, results and side-by-side mode, retaining only enablement and baseline choice.
    clearTimers(state);
    resetResult(state);
    state.texts.clear();
    state.blocks.clear();
  }
  paintButton();
  ctx.rerender();
}

/** Viewer supplies rendering and navigation functions to prevent circular imports through the command table via markdown.ts or file-library.ts. */
export interface MdChangesDeps {
  renderMarkdown: (text: string) => string;
  markdownBlocks: (text: string) => { type: string; raw: string; html: string }[];
  jumpToTurn: (sessionId: string, turnId: string, kind: 'result', fileName?: string) => void;
  /** Open a worktree file in a viewer tab by folder and relative path. The opener handles existence checks. */
  openFile: (folder: string, rel: string, opener: HTMLElement) => void;
}
let deps: MdChangesDeps | undefined;

export function mountMdChangesButton(anchor: HTMLElement, wired: MdChangesDeps): void {
  deps = wired;
  if (button?.isConnected) return;
  const made = node('button', 'file-tab-btn', fpText('filePreview.mdChg.button'));
  made.type = 'button';
  made.id = 'file-md-changes';
  made.title = fpText('filePreview.mdChg.buttonHint');
  made.hidden = true;
  made.setAttribute('aria-pressed', 'false');
  made.addEventListener('click', () => toggleMdChanges());
  anchor.after(made);
  button = made;
  buttonShown = undefined;
  buttonPressed = undefined;
  paintButton();
}

function paintButton(): void {
  if (!button) return;
  const shown = mdChangesAvailable();
  const pressed = mdChangesOn();
  if (shown !== buttonShown) { buttonShown = shown; button.hidden = !shown; }
  if (pressed !== buttonPressed) {
    buttonPressed = pressed;
    button.classList.toggle('active', pressed);
    button.setAttribute('aria-pressed', String(pressed));
  }
  const label = fpText('filePreview.mdChg.button');
  if (button.textContent !== label) { button.textContent = label; button.title = fpText('filePreview.mdChg.buttonHint'); }
}

export function mdChangesBody(text: string, tab: object | undefined, format: ChangeFormat): HTMLElement[] | null {
  if (!tab || !mdChangesEnabled()) return null;
  const state = states.get(tab);
  if (!state?.on || !(state.ctx?.project || state.ctx?.outside)) return null;
  // Keep automatic tabs in normal view until results show recorded changes. syncMdChanges initiates comparison.
  if (!effectiveOn(state)) return null;
  // Discard results for other modes and request a comparison in this mode.
  if (state.format !== format) { state.format = format; resetResult(state); }
  // Without revision storage show only the bar and guidance. Skip comparison and revision requests.
  if (!state.ctx.project) {
    // For original paths in unregistered repository worktree conversations show worktree guidance and action. Otherwise explain the file is outside the folder.
    const worktree = state.ctx.hint?.()?.worktree;
    const action = worktree ? { label: fpText('filePreview.mdChg.noHistory.openWorktree'), run: (opener: HTMLElement) => deps?.openFile(worktree.dir, worktree.rel, opener) } : undefined;
    const notice = fpText(worktree ? 'filePreview.mdChg.noHistory.worktree' : 'filePreview.mdChg.noHistory.outside');
    return [buildBar(state, text, action), node('p', 'lair-preview-notice', notice), state.format === 'code' ? plainCodeBody(state, text) : plainBody(text)];
  }
  request(state, text);
  const bar = buildBar(state, text);
  const outcome = state.outcome;
  if (!outcome || outcome.text !== text) return [bar, node('p', 'lair-preview-notice md-chg-loading', fpText('filePreview.mdChg.loading'))];
  const computed = outcome.computed;
  if (!computed) return [bar, node('p', 'lair-preview-notice', outcome.message ?? ''), state.format === 'code' ? plainCodeBody(state, text) : plainBody(text)];
  if (state.side) {
    const side = sideView(state, computed);
    // The bar precedes side-by-side results. Refresh position text once navigation targets exist.
    if (side && state.posEl) state.posEl.textContent = positionText(state);
    return side ? [bar, side.el] : [bar, node('p', 'lair-preview-notice', fpText('filePreview.mdChg.tooLarge'))];
  }
  const parts: HTMLElement[] = [bar];
  if (!computed.marks.length) parts.push(node('p', 'lair-preview-notice', fpText('filePreview.mdChg.noChange')));
  parts.push(computed.root);
  return parts;
}

function changeTarget(dir: 1 | -1) {
  const state = shownState();
  if (!effectiveOn(state) || !state || !mdChangesEnabled()) return;
  const total = currentMarks(state).length;
  if (!total) return;
  const next = state.current < 0 ? (dir > 0 ? 0 : total - 1) : state.current + dir;
  if (next < 0 || next >= total) return;
  return { state, next };
}

export function canGotoMdChange(dir: 1 | -1): boolean { return Boolean(changeTarget(dir)); }

export function gotoMdChange(dir: 1 | -1): void {
  const target = changeTarget(dir);
  if (target) focusMark(target.state, target.next);
}

/** Register once at module load. disposeMdChanges calls the cleanup function. */
let unregisterMenu: (() => void) | undefined = registerContextMenu({
  selector: '.md-chg-bar, .md-chg, .code-chg-hunk, .code-chg-row, .code-chg-side',
  longPress: true,
  build: menuGroups,
});

export function disposeMdChanges(): void {
  unregisterMenu?.();
  unregisterMenu = undefined;
}

// ---- Navigation ----

function focusMark(state: State, index: number): void {
  const computed = state.outcome?.computed;
  if (!computed) return;
  if (!state.side) computed.marks[state.current]?.classList.remove('is-current');
  state.current = index;
  if (state.currentTimer !== undefined) window.clearTimeout(state.currentTimer);
  const target = currentMarks(state)[index];
  const mark = computed.marks[index];
  if (target?.isConnected) target.scrollIntoView({ block: 'center' });
  if (!state.side && mark) {
    mark.classList.add('is-current');
    state.currentTimer = window.setTimeout(() => { mark.classList.remove('is-current'); state.currentTimer = undefined; }, CURRENT_MS);
  }
  if (state.posEl?.isConnected) state.posEl.textContent = positionText(state);
}

/** Use side-by-side marks in split view and inline marks otherwise */
function currentMarks(state: State): HTMLElement[] {
  return (state.side ? state.sideView?.marks : state.outcome?.computed?.marks) ?? [];
}

function positionText(state: State): string {
  const total = currentMarks(state).length;
  return `${state.current >= 0 ? state.current + 1 : '–'}/${total}`;
}

// ---- Comparison ----

/** Submit unseen text immediately for initial results and after a short delay for subsequent edits. */
function request(state: State, text: string): void {
  if (!mdChangesEnabled() || state.wantText === text) return;
  state.wantText = text;
  if (state.timer !== undefined) { window.clearTimeout(state.timer); state.timer = undefined; }
  state.codeAbort?.abort();
  const token = ++state.token;
  if (!state.outcome) { void compute(state, text, token); return; }
  state.timer = window.setTimeout(() => { state.timer = undefined; void compute(state, text, token); }, RECOMPUTE_DELAY_MS);
}

async function readText(state: State, folder: string, rel: string, id: string): Promise<{ text: string } | { reason: string }> {
  const cached = state.texts.get(id);
  if (cached) return cached;
  const { version } = await window.lair.changes({ kind: 'read-file-version', folder, path: rel, id });
  const view: FileVersionView | undefined = version;
  const made = view && view.viewable && typeof view.text === 'string'
    ? { text: view.text }
    : { reason: wireLocal(view?.reasonI18n, view?.reason ?? fpText('filePreview.mdChg.unviewable')) };
  if ('text' in made) state.texts.set(id, made);
  return made;
}

/** For the oldest row omit base in read-file-version to get prior baseText. Use empty text for absent files. */
async function readOlder(folder: string, rel: string, id: string): Promise<{ text: string } | { reason: string }> {
  const { version } = await window.lair.changes({ kind: 'read-file-version', folder, path: rel, id });
  const view: FileVersionView | undefined = version;
  if (view && typeof view.baseText === 'string') return { text: view.baseText };
  if (view && view.baseState === 'absent') return { text: '' };
  return { reason: wireLocal(view?.reasonI18n, view?.reason ?? fpText('filePreview.mdChg.noHistory')) };
}

/** Cache markdownBlocks by text up to BLOCKS_MAX, evicting least recently used entries first. Treat returned arrays as read-only. */
function cachedBlocks(state: State): MdChangesDeps['markdownBlocks'] {
  return text => {
    const hit = state.blocks.get(text);
    if (hit) { state.blocks.delete(text); state.blocks.set(text, hit); return hit; }
    const made = deps!.markdownBlocks(text);
    state.blocks.set(text, made);
    if (state.blocks.size > BLOCKS_MAX) state.blocks.delete(state.blocks.keys().next().value as string);
    return made;
  };
}

async function compute(state: State, text: string, token: number): Promise<void> {
  const live = () => mdChangesEnabled() && state.on && state.token === token;
  // If previously comparing, redraw the normal view even when the new result has no history.
  const shownBefore = effectiveOn(state);
  const project = state.ctx?.project;
  if (!project) return;
  const done = (outcome: Outcome) => {
    if (!live()) return;
    state.outcome = outcome;
    dropSide(state);
    state.current = -1;
    if (shownCtx?.tab && states.get(shownCtx.tab) === state) {
      paintButton();
      // Skip redraw when automatic mode remains inactive without history because the view is unchanged.
      if (effectiveOn(state) || shownBefore) state.ctx?.rerender();
    }
  };
  try {
    const { versions: list } = await window.lair.changes({ kind: 'list-file-versions', folder: project.folder, path: project.rel });
    if (!live()) return;
    const hist: FileVersionLine[] = (list?.versions ?? []).filter(line => line.kind !== 'now');
    // Evict cached text for revision IDs absent from the current list.
    const known = new Set(hist.map(line => line.id));
    for (const id of [...state.texts.keys()]) if (!known.has(id)) state.texts.delete(id);
    state.hist = hist;
    // Update baseline position with the list so the bar reads the new position on every exit path.
    let top = state.baseId ? hist.findIndex(line => line.id === state.baseId) : -1;
    if (top < 0) top = hist.findIndex(line => line.kind === 'ai' || line.kind === 'op');
    // For manually edited files use the latest non-request change row (outside requests, app or overlap) as baseline row.
    if (top < 0) top = hist.findIndex(line => line.kind === 'outside' || line.kind === 'app' || line.kind === 'overlap');
    // If none exists and manual edits since initial recording remain unrecorded, compare latest recorded content with current text without subsequent rows.
    const unrecorded = list?.now?.unrecorded === true;
    const latest = top < 0 && unrecorded && hist.length > 0;
    state.top = top;
    state.latestBase = latest;
    state.unrecorded = unrecorded;
    state.excluded = list?.excluded;
    // Determine history availability before size checks so large files without history stay out of automatic mode.
    state.hasHistory = top >= 0 || latest;
    // Stop before reading revisions if current text alone exceeds limits.
    const mod = diffModule ?? (diffModule = await import('./diff.js'));
    if (!live()) return;
    const format = state.format;
    const code = format === 'code' ? (codeModule ?? (codeModule = await import('./code-diff.js'))) : undefined;
    if (!live()) return;
    // Choose the message by character limit first, then line limit. Paragraph limits are known after comparison. Omit numeric limits because diff.ts and code-diff.ts do not export them.
    const limitKey = (before: string, now: string) => mod.exceedsCompareLimit(before, now) ? 'filePreview.mdChg.tooLarge.chars' as const
      : code?.exceedsCodeLimit(before, now) ? 'filePreview.mdChg.tooLarge.lines' as const : undefined;
    const bigKey = limitKey('', text);
    if (bigKey) { done({ text, message: fpText(bigKey), notes: [] }); return; }
    if (top < 0 && !latest) { done(noHistoryOutcome(text, list?.excluded, state.ctx?.hint?.())); return; }
    // Use the revision preceding the baseline row. For the oldest row use its prior baseText or empty text for an absent file.
    // For latest use the most recent row's contents with no subsequent rows.
    // Read subsequent revision texts oldest first alongside the baseline. Skip subsequent reads above eight rows.
    const baseLine = latest ? hist[0] : hist[top + 1];
    const range = latest ? [] : hist.slice(0, top + 1).reverse();
    const [base, reads] = await Promise.all([
      baseLine
        ? readText(state, project.folder, project.rel, baseLine.id)
        : readOlder(project.folder, project.rel, hist[top].id),
      range.length > LABEL_VERSIONS_MAX
        ? Promise.resolve([] as ({ text: string } | { reason: string })[])
        : Promise.all(range.map(line => readText(state, project.folder, project.rel, line.id))),
    ]);
    if (!live()) return;
    if (!('text' in base)) { done({ text, message: base.reason, notes: [] }); return; }
    if (!deps) return;
    const blocks = cachedBlocks(state);
    // Check main comparison size before computing numbers.
    const baseBigKey = limitKey(base.text, text);
    if (baseBigKey) { done({ text, message: fpText(baseBigKey), notes: [] }); return; }
    const ops = code ? undefined : await mod.compareMarkdown(base.text, text, blocks, live);
    if (!live()) return;
    if (ops === null) { done({ text, message: fpText('filePreview.mdChg.tooLarge.blocks'), notes: [] }); return; }
    // Build numbered chips only for at most eight history rows when all are readable.
    const notes: string[] = [];
    let labels: (string | undefined)[] | undefined;
    let codeLabels: CodeLabels | undefined;
    const labelLines = new Map<string, FileVersionLine>();
    const nowLabel = fpText('filePreview.mdChg.now');
    let versions: string[] | undefined;
    let hasNow = false;
    if (range.length > LABEL_VERSIONS_MAX) notes.push(fpText('filePreview.mdChg.noLabels.many'));
    else if (range.length) {
      const texts: string[] = [];
      for (const read of reads) if ('text' in read) texts.push(read.text);
      if (texts.length !== range.length) notes.push(fpText('filePreview.mdChg.noLabels.unread'));
      else {
        hasNow = texts[texts.length - 1] !== text;
        versions = hasNow ? [base.text, ...texts, text] : [base.text, ...texts];
      }
    }
    const abort = code ? state.codeAbort = new AbortController() : undefined;
    const comparison = code ? await code.compareCode(base.text, text, versions, state.ctx?.highlight ?? (() => undefined), live, abort?.signal) : undefined;
    if (state.codeAbort === abort) state.codeAbort = undefined;
    if (!live()) return;
    if (versions) {
      const idx = code ? comparison?.labels : await mod.blockLabelIndexes(versions, blocks, ops!, live);
      if (!live()) return;
      if (idx?.length) {
        const labelOf = (k: number): string | undefined => (k <= 0 ? undefined : hasNow && k > range.length ? nowLabel : String(k));
        if (code) codeLabels = { labels: idx, labelText: labelOf };
        else labels = idx.map(labelOf);
        for (let k = 1; k <= range.length; k += 1) labelLines.set(String(k), range[k - 1]);
      } else notes.push(fpText('filePreview.mdChg.noLabels.many'));
    }
    if (code) {
      const cmp = comparison?.cmp;
      if (!cmp) { done({ text, message: fpText('filePreview.mdChg.tooLarge.lines'), notes }); return; }
      const built = code.buildCodeView(cmp, codeOptions(state, codeLabels));
      done({ text, notes, computed: { root: built.root, marks: built.marks, counts: cmp.counts, labelLines, cmp, ...(codeLabels ? { codeLabels } : {}) } });
      return;
    }
    const view = mod.buildMarkedView(ops!, {
      ...(labels ? { labels } : {}),
      collapsedText: count => fpText('filePreview.mdChg.collapsed', { n: count }),
      kindLabel: kind => fpText(KIND_KEY[kind]),
    });
    done({ text, notes, computed: { root: view.root, marks: view.marks, counts: view.counts, ops, labelLines } });
  } catch (reason) {
    done({ text, message: fpText('filePreview.mdChg.loadFailed', { reason: messageOf(reason) }), notes: [] });
  }
}

/**
 * Explain missing baselines without inventing marks. Check the excluded response code first, then temporary conversations,
 * then original files in worktree conversations (offer opening the worktree file), then the default no-history message.
 */
function noHistoryOutcome(text: string, excluded: CheckpointExcludeReason | undefined, hint: MdChangesHint | undefined): Outcome {
  if (excluded && EXCLUDE_KEY[excluded]) return { text, message: fpText(EXCLUDE_KEY[excluded]), notes: [] };
  if (hint?.temporary) return { text, message: fpText('filePreview.mdChg.noHistory.temporary'), notes: [] };
  const worktree = hint?.worktree;
  if (worktree) {
    return {
      text,
      message: fpText('filePreview.mdChg.noHistory.worktree'),
      action: { label: fpText('filePreview.mdChg.noHistory.openWorktree'), run: opener => deps?.openFile(worktree.dir, worktree.rel, opener) },
      notes: [],
    };
  }
  return { text, message: fpText('filePreview.mdChg.noHistory'), notes: [] };
}

/** Code view options for side-by-side controls, folding text and number column */
function codeOptions(state: State, codeLabels: CodeLabels | undefined): CodeViewOptions {
  return {
    context: state.context,
    wrap: state.ctx?.wrap ?? false,
    ...(codeLabels ? { labels: codeLabels.labels, labelText: codeLabels.labelText } : {}),
    collapsedText: n => fpText('filePreview.mdChg.code.collapsed', { n }),
    unchangedText: n => fpText('filePreview.mdChg.code.unchanged', { n }),
    kindLabel: kind => fpText(KIND_KEY[kind]),
  };
}

/** Apply both changes-only and side-by-side options before a single redraw. Rebuild the body from existing results on context changes without recomparing. */
function changeDisplay(state: State, want: { context?: boolean; sideBySide?: boolean }): void {
  const context = want.context ?? state.context;
  const side = want.sideBySide ?? state.side;
  if (context === state.context && side === state.side) return;
  const computed = state.outcome?.computed;
  computed?.marks[state.current]?.classList.remove('is-current');
  if (context !== state.context) {
    state.context = context;
    const code = codeModule;
    if (computed?.cmp && code) {
      const built = code.buildCodeView(computed.cmp, codeOptions(state, computed.codeLabels));
      computed.root = built.root;
      computed.marks = built.marks;
    }
  }
  state.side = side;
  dropSide(state);
  state.current = -1;
  state.ctx?.rerender();
}

function pickBase(state: State, id: string | undefined): void {
  // Clear automatic mode on manual baseline selection to keep comparison visible while recalculating.
  state.auto = false;
  state.baseId = id;
  resetResult(state);
  state.ctx?.rerender();
}

// ---- Rendering ----

/** If comparison fails show code text without change marks, highlighting when available */
function plainCodeBody(state: State, text: string): HTMLElement {
  const pre = node('pre', `file-code-content${state.ctx?.wrap ? ' is-wrapped' : ''}`);
  const code = node('code', 'hljs');
  const colored = state.ctx?.highlight?.(text);
  if (colored !== undefined) code.innerHTML = colored;
  else code.textContent = text;
  pre.append(code);
  return pre;
}

function plainBody(text: string): HTMLElement {
  const view = node('div', 'lair-preview-markdown');
  view.innerHTML = deps ? deps.renderMarkdown(text) : '';
  return view;
}

function requestOf(line: FileVersionLine): { sessionId: string; turnId: string } | undefined {
  const source = line.sources?.[0];
  const sessionId = source ? source.sessionId : line.sessionId;
  const turnId = source ? source.turnId : line.turnId;
  const deleted = source ? source.deleted : line.deleted;
  if ((line.kind === 'ai' || line.kind === 'overlap') && sessionId && turnId && !deleted) return { sessionId, turnId };
  return undefined;
}

// Timestamp for textless requests (month-day and hour-minute). Reuse one formatter per UI language.
const shortTimeFormats = new Map<string, Intl.DateTimeFormat>();
function shortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const language = uiLanguage();
  let format = shortTimeFormats.get(language);
  if (!format) {
    format = new Intl.DateTimeFormat(uiLocale(language), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    shortTimeFormats.set(language, format);
  }
  return format.format(date);
}

/** Name textless requests by type and count and append the time. */
function untitledName(untitled: { delegations: number; children: number; attachments: number }, at: string | undefined): string {
  let what: string;
  if (untitled.delegations > 0 && untitled.children > 0) {
    what = fpText('filePreview.mdChg.noText.both', { d: untitled.delegations, c: untitled.children });
  } else if (untitled.delegations > 0) {
    what = fpText('filePreview.mdChg.noText.delegations', { n: untitled.delegations });
  } else if (untitled.children > 0) {
    what = fpText('filePreview.mdChg.noText.children', { n: untitled.children });
  } else if (untitled.attachments > 0) {
    what = fpText('filePreview.mdChg.noText.attachments');
  } else {
    what = fpText('filePreview.mdChg.noText.empty');
  }
  const time = at ? shortTime(at) : '';
  return time ? fpText('filePreview.mdChg.noText.at', { what, time }) : what;
}

/** Describe requests by conversation title and other rows by type */
function lineWhat(line: FileVersionLine): string {
  if (line.kind === 'ai' || line.kind === 'overlap') {
    const source = line.sources?.[0];
    const deleted = source ? source.deleted : line.deleted;
    if (deleted) return fpText('filePreview.mdChg.deletedChat');
    const untitled = source ? source.untitled : line.untitled;
    if (untitled) return untitledName(untitled, line.at || source?.at);
    return (source?.title ?? line.title) || fpText('filePreview.mdChg.untitled');
  }
  return fpText(LINE_KEY[line.kind]);
}

/** Baseline label covers immediately before this row through now. number counts requests across history and is absent outside the comparison range */
function baseText(line: FileVersionLine, n: number | undefined): string {
  const what = lineWhat(line);
  if (n === undefined) return fpText('filePreview.mdChg.baseEarlier', { what });
  return line.kind === 'ai' ? fpText('filePreview.mdChg.baseRequest', { n, title: what }) : fpText('filePreview.mdChg.baseOther', { n, what });
}

/** Allow rows with older predecessors. The oldest uses read-file-version baseText, so block only first. */
function isPickable(state: State, index: number): boolean {
  return index + 1 < state.hist.length || state.hist[index]?.kind !== 'first';
}

function numberOf(state: State, index: number): number | undefined {
  return index >= 0 && index <= state.top ? state.hist.length - index : undefined;
}

function tipWithKey(label: string, id: 'md-change-previous' | 'md-change-next'): string {
  const key = keyLabel(id as CommandId);
  return key ? `${label} (${key})` : label;
}

function barButton(label: string, cls = ''): HTMLButtonElement {
  const made = node('button', `file-tab-btn md-chg-btn${cls ? ` ${cls}` : ''}`, label);
  made.type = 'button';
  return made;
}

function buildBar(state: State, text: string, extraAction?: Outcome['action']): HTMLElement {
  const bar = node('div', 'md-chg-bar');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', fpText('filePreview.mdChg.bar'));
  const row = node('div', 'md-chg-bar-row');
  bar.append(row);
  const outcome = state.outcome?.text === text ? state.outcome : undefined;
  const computed = outcome?.computed;

  // List baseline options oldest first. Allow rows with predecessors or the oldest row unless marked first.
  const candidates: number[] = [];
  for (let index = state.hist.length - 1; index >= 0; index -= 1) if (isPickable(state, index)) candidates.push(index);
  if ((state.top >= 0 || state.latestBase) && (candidates.length || state.latestBase)) {
    const select = node('select', 'md-chg-base');
    select.setAttribute('aria-label', fpText('filePreview.mdChg.baseLabel'));
    let earlier = 0;
    for (const index of candidates) {
      const option = node('option', '', baseText(state.hist[index], numberOf(state, index)));
      option.value = state.hist[index].id;
      select.append(option);
      if (index > state.top) earlier += 1;
    }
    // Place the latest-record option last at the newest end when applicable.
    if (state.latestBase) {
      const latest = node('option', '', fpText('filePreview.mdChg.baseLatest'));
      latest.value = LATEST_VALUE;
      select.append(latest);
    }
    select.value = state.latestBase ? LATEST_VALUE : state.hist[state.top].id;
    select.addEventListener('change', () => pickBase(state, select.value === LATEST_VALUE ? undefined : select.value));
    row.append(select);
    if (earlier > 0 && !state.latestBase) {
      const oldestId = state.hist[candidates[0]].id;
      const more = barButton(fpText('filePreview.mdChg.earlier', { n: earlier }), 'md-chg-earlier');
      const tip = fpText('filePreview.mdChg.earlierTip');
      more.title = tip;
      more.setAttribute('aria-label', tip);
      more.addEventListener('click', () => pickBase(state, oldestId));
      row.append(more);
    }
  }

  if (computed) {
    const stats = node('span', 'md-chg-stats');
    for (const kind of KINDS) {
      const stat = node('span', 'md-chg-stat');
      stat.dataset.kind = kind;
      stat.title = fpText(KIND_KEY[kind]);
      stat.append(node('span', 'md-chg-stat-sign', KIND_SIGN[kind]), document.createTextNode(String(computed.counts[kind])));
      stats.append(stat);
    }
    const prev = barButton('', 'md-chg-prev');
    const next = barButton('', 'md-chg-next');
    prev.innerHTML = icon('arrow-up', 12);
    next.innerHTML = icon('arrow-down', 12);
    prev.title = tipWithKey(fpText('filePreview.mdChg.prev'), 'md-change-previous');
    next.title = tipWithKey(fpText('filePreview.mdChg.next'), 'md-change-next');
    prev.setAttribute('aria-label', fpText('filePreview.mdChg.prev'));
    next.setAttribute('aria-label', fpText('filePreview.mdChg.next'));
    prev.addEventListener('click', () => gotoMdChange(-1));
    next.addEventListener('click', () => gotoMdChange(1));
    const pos = node('span', 'md-chg-pos', positionText(state));
    pos.setAttribute('aria-live', 'polite');
    state.posEl = pos;
    row.append(stats, prev, pos, next);

    if (state.format === 'code') {
      const around = barButton(fpText('filePreview.mdChg.code.context'), 'md-chg-context-btn');
      around.title = fpText('filePreview.mdChg.code.contextHint');
      around.setAttribute('aria-pressed', String(state.context));
      around.classList.toggle('active', state.context);
      around.addEventListener('click', () => changeDisplay(state, { context: !state.context }));
      row.append(around);
    }
    const side = barButton(fpText('filePreview.mdChg.sideBySide'), 'md-chg-side-btn');
    side.setAttribute('aria-pressed', String(state.side));
    side.classList.toggle('active', state.side);
    side.addEventListener('click', () => changeDisplay(state, { sideBySide: !state.side }));
    row.append(side);
  }

  if (state.hist.length) {
    const list = barButton(fpText('filePreview.mdChg.list'), 'md-chg-list-btn');
    list.setAttribute('aria-pressed', String(state.listOpen));
    list.setAttribute('aria-expanded', String(state.listOpen));
    list.classList.toggle('active', state.listOpen);
    list.addEventListener('click', () => { state.listOpen = !state.listOpen; state.ctx?.rerender(); });
    row.append(list);
  }
  const action = outcome?.action ?? extraAction;
  if (action) {
    const open = barButton(action.label, 'md-chg-action');
    open.addEventListener('click', () => action.run(open));
    row.append(open);
  }
  const off = barButton(fpText('filePreview.mdChg.off'), 'md-chg-off');
  off.addEventListener('click', () => toggleMdChanges());
  row.append(off);

  for (const note of outcome?.notes ?? []) bar.append(node('p', 'md-chg-note', note));
  if (state.listOpen && state.hist.length) bar.append(buildList(state));
  return bar;
}

/** Number post-baseline rows oldest first, then append older rows without numbers. */
function buildList(state: State): HTMLElement {
  const list = node('div', 'md-chg-list');
  list.setAttribute('role', 'list');
  list.setAttribute('aria-label', fpText('filePreview.mdChg.listLabel'));
  for (let index = state.hist.length - 1; index >= 0; index -= 1) {
    const line = state.hist[index];
    const n = numberOf(state, index);
    const row = node('button', 'md-chg-row');
    row.type = 'button';
    row.setAttribute('role', 'listitem');
    row.classList.toggle('is-base', index === state.top);
    row.classList.toggle('is-out', n === undefined);
    row.append(node('span', 'md-chg-row-n', n === undefined ? '' : String(n)));
    const what = node('span', 'md-chg-row-what', lineWhat(line));
    what.title = what.textContent ?? '';
    row.append(what);
    if (line.kind === 'ai' && line.engine) row.append(node('span', 'md-chg-row-engine', engineDisplayName(line.engine)));
    row.append(node('span', 'md-chg-row-time', formatRelativeTime(line.at)));
    if (n !== undefined && line.kind === 'ai') row.title = fpText('filePreview.mdChg.rowRequest', { n });
    const pickable = isPickable(state, index);
    if (pickable) {
      row.addEventListener('click', () => pickBase(state, line.id));
      if (!row.title) row.title = fpText('filePreview.mdChg.pickBase');
    } else row.disabled = true;
    list.append(row);
  }
  return list;
}

// ---- AI screen command (diff-display) ----

/** Use the same controls as manual side-by-side and changes-only toggles. Return hidden outside a tab or with marks off, unsupported for context outside code view. */
export function setMdDiffDisplay(tabKey: string, want: { sideBySide?: boolean; context?: boolean }): { sideBySide: boolean; context: boolean } | 'hidden' | 'unsupported' {
  const ctx = shownCtx;
  if (!ctx || !mdChangesOn() || keyOf(ctx.tab) !== tabKey) return 'hidden';
  const state = states.get(ctx.tab);
  if (!state) return 'hidden';
  if (want.context !== undefined && state.format !== 'code') return 'unsupported';
  changeDisplay(state, want);
  return { sideBySide: state.side, context: state.context };
}

// ---- Side-by-side view ----

function sideView(state: State, computed: Computed): SideView | undefined {
  if (state.sideView) return state.sideView;
  if (state.format === 'code') {
    // Code panes share one scroll area and need no synchronization. stop does nothing.
    if (!computed.cmp || !codeModule) return undefined;
    const codeSide = codeModule.buildCodeSide(computed.cmp, {
      ...codeOptions(state, computed.codeLabels),
      beforeHead: fpText('filePreview.mdChg.code.sideBefore', { n: computed.cmp.beforeLines }),
      nowHead: fpText('filePreview.mdChg.code.sideNow', { n: computed.cmp.nowLines }),
    });
    const codeMade: SideView = { el: codeSide.el, pairs: [], marks: codeSide.marks, stop: () => {} };
    state.sideView = codeMade;
    return codeMade;
  }
  const mod = diffModule;
  if (!mod || !computed.ops) return undefined;
  const built = mod.buildSideBySide(computed.ops);
  const wrap = node('div', 'md-chg-side');
  const left = sidePane(fpText('filePreview.mdChg.sideBefore'), built.left);
  const right = sidePane(fpText('filePreview.mdChg.sideNow'), built.right);
  wrap.append(left.col, right.col);
  const stop = wireSideScroll(left.pane, right.pane, built.pairs);
  const made: SideView = { el: wrap, pairs: built.pairs, marks: built.marks, stop };
  state.sideView = made;
  return made;
}

function sidePane(label: string, content: HTMLElement): { col: HTMLElement; pane: HTMLElement } {
  const col = node('div', 'md-chg-side-col');
  const pane = node('div', 'md-chg-side-pane');
  pane.append(content);
  col.append(node('div', 'md-chg-side-head', label), pane);
  return { col, pane };
}

/** Align the opposite pane to the counterpart of the scrolled pane's top block. Listeners live only on the two pane elements and disappear with them. */
function wireSideScroll(left: HTMLElement, right: HTMLElement, pairs: [HTMLElement, HTMLElement][]): () => void {
  let frame = 0;
  let muted: HTMLElement | null = null;
  const follow = (from: HTMLElement, to: HTMLElement, a: 0 | 1) => {
    if (muted === from) { muted = null; return; }
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const top = from.scrollTop;
      let want = 0;
      if (top <= 0) {
        want = 0;
      } else if (from.scrollTop + from.clientHeight >= from.scrollHeight - 1) {
        want = to.scrollHeight - to.clientHeight;
      } else {
        let pair = pairs[pairs.length - 1];
        for (const item of pairs) {
          if (item[a].offsetTop + item[a].offsetHeight > top) { pair = item; break; }
        }
        if (!pair) return;
        const source = pair[a];
        const target = pair[a === 0 ? 1 : 0];
        const inside = Math.min(Math.max(0, top - source.offsetTop), target.offsetHeight);
        want = Math.max(0, Math.round(target.offsetTop + inside));
      }
      const before = Math.round(to.scrollTop);
      if (Math.abs(before - want) <= 1) return;
      muted = to;
      to.scrollTop = want;
      if (Math.round(to.scrollTop) === before) muted = null;
    });
  };
  left.addEventListener('scroll', () => follow(left, right, 0), { passive: true });
  right.addEventListener('scroll', () => follow(right, left, 1), { passive: true });
  return () => { if (frame) { cancelAnimationFrame(frame); frame = 0; } };
}

// ---- Context menu ----

/** Keep synchronous work small by checking only the hit element and existing state. */
function menuGroups(el: Element): MenuGroup[] | null {
  const state = shownState();
  if (!state || !effectiveOn(state) || !state.ctx?.project) return null;
  const computed = state.outcome?.computed;
  const moves: MenuItem[] = [
    { label: fpText('filePreview.mdChg.prev'), shortcut: keyLabel('md-change-previous' as CommandId) || undefined, run: () => gotoMdChange(-1) },
    { label: fpText('filePreview.mdChg.next'), shortcut: keyLabel('md-change-next' as CommandId) || undefined, run: () => gotoMdChange(1) },
  ];
  if (!computed) moves.forEach(item => { item.disabled = fpText('filePreview.mdChg.loading'); });
  else if (!currentMarks(state).length && !(state.side && !state.sideView)) moves.forEach(item => { item.disabled = fpText('filePreview.mdChg.noChange'); });
  const isCode = state.format === 'code';
  const group: MenuItem[] = [...moves, { label: fpText('filePreview.mdChg.sideBySide'), checked: state.side, run: () => changeDisplay(state, { sideBySide: !state.side }) }];
  if (isCode) group.push({ label: fpText('filePreview.mdChg.code.context'), checked: state.context, run: () => changeDisplay(state, { context: !state.context }) });
  const hunk = isCode ? el.closest<HTMLElement>('[data-hunk]')?.dataset.hunk : undefined;
  const chip = isCode ? (hunk ? (el.closest('.code-chg-side') ?? el.closest('.code-chg'))?.querySelector(`[data-hunk="${hunk}"] .md-chg-req`) : null) :el.closest('.md-chg')?.querySelector(':scope > .md-chg-req');
  const line = chip && computed ? computed.labelLines.get(chip.textContent ?? '') : undefined;
  const origin = line ? requestOf(line) : undefined;
  const file = state.ctx?.project?.rel;
  if (origin && file) group.push({ label: fpText(isCode ? 'filePreview.mdChg.code.openRequest' : 'filePreview.mdChg.openRequest'), run: () => deps?.jumpToTurn(origin.sessionId, origin.turnId, 'result', basename(file)) });
  return [group, [{ label: fpText('filePreview.mdChg.off'), run: () => toggleMdChanges() }]];
}
