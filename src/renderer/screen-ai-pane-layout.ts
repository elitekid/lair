// AI screen commands for detailed pane set reads, batch arrangement and moves, swaps and resizing with setKey and rev.
// Use state.ts for the current set and edit only saved layouts via setTreeOfSet in pane-sets.ts for inactive sets. Never switch sets or close panes.
import type { ScreenCommandArgs, ScreenCommandResult } from '../shared/app-action-wire.js';
import type { SessionSummary } from '../shared/contracts.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { hiddenPaneNotice } from './pane-hidden-notice.js';
import { paneGestureActive } from './pane-drag.js';
import { formatLayout, parseLayoutSpec, treeFromSpec, type LayoutSpecError } from '../logic/pane-layout-spec.js';
import { paneGridBox } from './pane-move.js';
import { measuredAutoTree, briefsOfSet, currentSetId, isManualSet, layoutOfSet, listSets, paneKeysOfSet, savedLayoutOfSet, sessionMap, setsSettled, setTreeOfSet, type SetBrief } from './pane-sets.js';
import { dividerPx, type SavedLayout } from './pane-tree.js';
import {
  pathToLeaf, dockFits, equalizeSizes, getNodeAtPath, layoutRev, leaves, leavesFitBox, moveLeaf, setSizeAtPath, SIZE_A_MAX, SIZE_A_MIN, swapLeaves, treeFingerprint, treeRequiredWidth,
  type DockEdge, type SplitDir, type TreeNode,
} from '../logic/pane-layout-tree.js';
import { done, fail, invalid, num, pageOffset, pagedData, shown, str, type Failure, type HandlerContext, st } from './screen-ai-result.js';
import { isWorking } from './session-working.js';
import { app, arrangePanes, flushPendingLayoutSave, focusedPane, newPaneId, refreshFailureCount, refreshPane } from './state.js';

const MOVE_EDGES: readonly string[] = SCREEN_AI_COMMANDS['move-pane'].args.edge.values;
const RESIZE_AXES: readonly string[] = SCREEN_AI_COMMANDS['pane-resize'].args.axis.values;

export function layoutModeOfSet(setId: string): 'manual' | 'auto' {
  return isManualSet(setId) ? 'manual' : 'auto';
}

export function revOfSet(setId: string): string {
  const tree = layoutOfSet(setId)?.tree ?? null;
  return layoutRev(paneKeysOfSet(setId), tree);
}

const setOfKey = (setKey: string): SetBrief | undefined => listSets().find(set => set.id === setKey.trim());

const stale = (): Failure => fail('failed', st('appActions.screen.layoutStale'));

/** Maximum save confirmation and hidden window refresh wait plus margin before response deadline. */
const SETTLE_MS = 3000;
const ANSWER_MARGIN_MS = 1500;
export const waitWithin = (context: HandlerContext | undefined): number => context?.deadline === undefined ? SETTLE_MS
  : Math.max(0, Math.min(SETTLE_MS, context.deadline - Date.now() - ANSWER_MARGIN_MS));

/**
 * Tie setKey layout responses to save confirmation. Capture layout immediately after changes and wait one save cycle.
 * If concurrent edits let backend layout win merging, fail with current layout. Hosts unreachable before initial sync cause unconfirmed saves to fail as 'late'. Only windows without sync may succeed locally.
 */
export async function confirmedOutcome(setId: string, extra: Record<string, unknown>, context: HandlerContext | undefined, reset = false): Promise<ScreenCommandResult> {
  // Flush pending scheduleLayoutSave first because current layouts reach the set list after 300 ms. Avoid rewriting saved layouts.
  if (setId === currentSetId()) flushPendingLayoutSave();
  const appliedLayout = layoutOfSet(setId);
  const applied = appliedLayout?.tree;
  const { state: settled, setId: id } = await setsSettled(waitWithin(context), setId, context?.hurry);
  if (settled === 'late') return fail('failed', st('appActions.screen.layoutUnconfirmed'));
  // Automatic restore saves can open pending children too. Match saved results to the final view then.
  const current = layoutOfSet(id);
  const now = current?.tree;
  const wanted = reset && now ? measuredAutoTree(leaves(now)) : applied;
  if (settled === 'ok' && wanted && (!now || !sameTree(wanted, now))) return fail('failed', st('appActions.screen.layoutOverridden'), setOutcome(id));
  // Current tree comparisons can pass even when waiting for initial state skipped list updates. Also compare against the confirmed list record's layout.
  // Match by pane contents because displaying a cloned set can change pane IDs.
  const saved = savedLayoutOfSet(id);
  const expected = reset ? current : appliedLayout;
  if (settled === 'ok' && (!expected || !saved || !sameContent(expected, saved))) return fail('failed', st('appActions.screen.layoutUnconfirmed'));
  return done({ ...extra, ...setOutcome(id) });
}

/** Target set for setKey and rev. Both absent return undefined for existing behavior. Reject partial pairs, missing sets or mismatched revisions. */
export function keyedSet(args: ScreenCommandArgs): { id: string; current: boolean } | Failure | undefined {
  if (args.setKey === undefined && args.rev === undefined) return undefined;
  const setKey = str(args, 'setKey');
  const rev = str(args, 'rev');
  if (setKey === undefined || rev === undefined) return fail('failed', st('appActions.screen.layoutPair'));
  const set = setOfKey(setKey);
  if (!set || revOfSet(set.id) !== rev.trim()) return stale();
  return { id: set.id, current: set.id === currentSetId() };
}

/** Read the listed chat ID code from a pane key (pane ID:contents). Use keys because temporary chats appear empty in saved layouts. */
function sessionCode(paneId: string, key: string | undefined): string {
  const mark = key?.slice(paneId.length + 1) ?? 'empty';
  if (mark.startsWith('terminal:')) return 'terminal';
  return mark === 'gone' ? 'empty' : mark;
}

/** Layout after arrangement or movement. Layout pane numbers and panes order use new numbering. */
export function setOutcome(setId: string): Record<string, unknown> {
  const layout = layoutOfSet(setId);
  if (!layout) return { setKey: setId };
  const order = leaves(layout.tree);
  const keys = paneKeysOfSet(setId);
  const panes = order.map((id, index) => sessionCode(id, keys[index]));
  return { setKey: setId, rev: revOfSet(setId), layout: formatLayout(layout.tree, order), panes };
}

/** Chat status codes prioritize pending approvals and questions over running. Treat unknown results as failed. */
function statusOf(summary: SessionSummary | undefined): 'working' | 'needs-check' | 'failed' | 'done' | 'idle' {
  if (!summary) return 'idle';
  if (summary.status === 'waiting-approval' || summary.openQuestion || summary.terminal?.state === 'asking') return 'needs-check';
  if (isWorking(summary) || summary.terminal?.state === 'working') return 'working';
  if (summary.status === 'failed' || summary.status === 'unknown') return 'failed';
  return summary.unread ? 'done' : 'idle';
}

/** Read one set in detail via pane-set-list with setKey. Continue large results with offset. */
export async function paneSetDetail(args: ScreenCommandArgs, _pane?: unknown, context?: HandlerContext): Promise<ScreenCommandResult> {
  // Hidden windows miss per-chat notifications. Refresh once before reading pane state and never return stale state on failure.
  // Fail likewise if a hidden window already lost its backend connection because its state is stale.
  if (document.hidden && (app.backendUnavailable || await refreshWithin(waitWithin(context), context?.hurry) === 'stale')) return fail('failed', st('appActions.screen.layoutHiddenStale'));
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const setKey = str(args, 'setKey');
  const set = setKey === undefined ? undefined : setOfKey(setKey);
  const layout = set && layoutOfSet(set.id);
  if (!set || !layout) return stale();
  const order = leaves(layout.tree);
  const keys = paneKeysOfSet(set.id);
  const sessions = sessionMap();
  const panes = briefsOfSet(set.id).map((brief, index) => {
    const terminal = layout.panes[order[index]]?.terminal !== undefined;
    const code = sessionCode(order[index], keys[index]);
    // Engine terminal panes use terminal for session and the chat's status.
    const sessionId = brief.sessionId ?? (code === 'empty' || code === 'terminal' ? null : code);
    const status = sessionId ? statusOf(sessions.get(sessionId)) : terminal ? 'idle' : 'empty';
    return { number: index + 1, title: shown(brief.title, 40), session: brief.sessionId ?? code, key: keys[index] ?? '', status };
  });
  const page = pagedData('panes', panes, offset, {
    layoutMode: layoutModeOfSet(set.id),
    number: set.number, key: set.id, name: shown(set.name, 40), current: set.current, rev: revOfSet(set.id), layout: formatLayout(layout.tree, order),
  });
  return page ? done(page) : fail('failed', st('appActions.screen.readFailed'));
}

/**
 * Refresh hidden windows before reading. One full snapshot suffices, so fetch only the focused pane. Cap waiting at limitMs to protect the command response deadline.
 * Return 'stale' on timeout or any refresh failure while waiting, matching freshenHiddenPane in screen-ai-commands.ts. Conservatively use renderer-wide failure counts.
 */
async function refreshWithin(limitMs: number, hurry?: Promise<void>): Promise<'ok' | 'stale'> {
  const failures = refreshFailureCount();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), limitMs); });
  const pane = focusedPane();
  const received = (async () => {
    await refreshPane(pane, false);
    await (pane.refreshAgain ?? pane.refreshing);
    return 'ok' as const;
  })().catch(() => 'late' as const);
  // Treat main process hurry as the same deadline because hidden windows delay limit timers.
  const hurried = hurry ? [hurry.then(() => 'late' as const)] : [];
  const got = await Promise.race([received, limit, ...hurried]).finally(() => clearTimeout(timer));
  // Treat panes detached to another window layout during refresh as unfetched because the ticket discarded the result.
  return got === 'late' || app.backendUnavailable || refreshFailureCount() !== failures || !app.panes.includes(pane) ? 'stale' : 'ok';
}

/**
 * Check minimum sizes for inactive sets using pane space if the window expanded to the screen work area.
 * Unrendered sets can open in enlarged windows. Using current dimensions wrongly rejected 2×2 arrangements from small windows.
 */
function unseenBox(measured = paneGridBox()): { width: number; height: number } {
  const box = measured ?? { width: window.innerWidth, height: window.innerHeight };
  // Work area and outer dimensions use device-independent pixels. Convert to pane CSS pixels by dividing by outer/inner width under zoom. Window borders slightly inflate the ratio for safety.
  const scale = window.innerWidth > 0 && window.outerWidth > 0 ? Math.max(1, window.outerWidth / window.innerWidth) : 1;
  return {
    width: box.width + Math.max(0, window.screen.availWidth - window.outerWidth) / scale,
    height: box.height + Math.max(0, window.screen.availHeight - window.outerHeight) / scale,
  };
}

/** Compare tree panes, directions and ratios directly to preserve small resizes lost in rounded layout text. */
function sameTree(left: TreeNode, right: TreeNode): boolean {
  if (left.type === 'leaf') return right.type === 'leaf' && left.paneId === right.paneId;
  return right.type === 'split' && left.dir === right.dir && Math.abs(left.sizeA - right.sizeA) < 1e-9 && sameTree(left.a, right.a) && sameTree(left.b, right.b);
}

/** Compare shape, ratios and pane contents (chat or terminal) while ignoring pane IDs. */
function sameContent(left: SavedLayout, right: SavedLayout): boolean {
  const held = (layout: SavedLayout, id: string): string => { const entry = layout.panes[id]; return JSON.stringify([entry?.sessionId ?? null, entry?.terminal?.shellId ?? null, entry?.terminal?.cwd ?? null]); };
  const walk = (a: TreeNode, b: TreeNode): boolean => a.type === 'leaf'
    ? b.type === 'leaf' && held(left, a.paneId) === held(right, b.paneId)
    : b.type === 'split' && a.dir === b.dir && Math.abs(a.sizeA - b.sizeA) < 1e-9 && walk(a.a, b.a) && walk(a.b, b.b);
  return walk(left.tree, right.tree);
}

const SPEC_ERRORS = {
  syntax: 'appActions.screen.layoutSyntax', panes: 'appActions.screen.layoutPanes', max: 'appActions.screen.splitMax', ratio: 'appActions.screen.layoutRatio',
} as const satisfies Record<LayoutSpecError, string>;

/** Restore input focus once after two frames only if DOM reattachment during redraw lost browser focus. Leave intervening user choices alone. */
function keepInputFocus(): void {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement)) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const now = document.activeElement;
    const lost = !now || now === document.body || now === document.documentElement;
    if (lost && focused.isConnected) focused.focus({ preventScroll: true });
  }));
}

export async function paneSetArrange(args: ScreenCommandArgs, _pane?: unknown, context?: HandlerContext): Promise<ScreenCommandResult> {
  const text = str(args, 'layout');
  if (text === undefined) return invalid('layout');
  const target = keyedSet(args);
  if (!target) return fail('failed', st('appActions.screen.layoutPair'));
  if ('ok' in target) return target;
  const layout = layoutOfSet(target.id);
  if (!layout) return stale();
  const order = leaves(layout.tree);
  // Check identical resubmitted text before parsing because interpreting rounded shares can slightly alter ratios.
  // Confirm saves even for identical layouts so retries after unconfirmed saves cannot falsely succeed.
  if (text.replace(/\s+/g, '') === formatLayout(layout.tree, order)) return confirmedOutcome(target.id, {}, context);
  const parsed = parseLayoutSpec(text, order.length);
  if (!parsed.ok) return fail('failed', st(SPEC_ERRORS[parsed.error]));
  const currentBox = target.current ? paneGridBox() : null;
  if (target.current) {
    if (currentBox?.visible && app.display.narrow) return fail('failed', st('appActions.screen.moveNarrow'));
    if (app.soloId) return fail('failed', st('appActions.screen.moveSolo'));
    if (paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  }
  const tree = treeFromSpec(parsed.spec, pane => order[pane - 1], newPaneId);
  // Avoid rebuilding unchanged grids to preserve keyboard focus on dividers. New '+' panes always add IDs and change the grid.
  if (sameTree(tree, layout.tree)) return confirmedOutcome(target.id, {}, context);
  const box = target.current ? currentBox : unseenBox();
  const gap = dividerPx();
  if (target.current && !currentBox?.visible && box && treeRequiredWidth(layout.tree, gap) > box.width) return fail('failed', st('appActions.screen.moveNarrow'));
  if (!box || !leavesFitBox(tree, box, gap)) return fail('failed', st('appActions.screen.moveTooSmall'));
  if (target.current) {
    keepInputFocus();
    const notice = hiddenPaneNotice(context?.windowHidden);
    arrangePanes(tree, box.width);
    notice?.();
  } else if (!setTreeOfSet(target.id, tree)) return stale();
  return confirmedOutcome(target.id, {}, context);
}

/** Is this one-based pane number in order? */
const usable = (value: number | undefined, order: readonly string[]): value is number => value !== undefined && Number.isInteger(value) && value >= 1 && value <= order.length;

/** Update an inactive set's tree and return results after save confirmation. */
function commit(setId: string, tree: TreeNode, extra: Record<string, unknown>, context: HandlerContext | undefined): Promise<ScreenCommandResult> | ScreenCommandResult {
  return setTreeOfSet(setId, tree) ? confirmedOutcome(setId, extra, context) : stale();
}

export async function swapInSet(setId: string, args: ScreenCommandArgs, context?: HandlerContext): Promise<ScreenCommandResult> {
  const layout = layoutOfSet(setId);
  if (!layout) return stale();
  const order = leaves(layout.tree);
  const source = num(args, 'sourcePane');
  const target = num(args, 'targetPane');
  if (!usable(source, order) || !usable(target, order) || source === target) return fail('failed', st('appActions.screen.swapPaneNumbers'));
  return commit(setId, swapLeaves(layout.tree, order[source - 1], order[target - 1]), { sourcePane: source, targetPane: target }, context);
}

/** Match movePanes in state.ts by leaving correctly positioned panes alone and equalizing sizes after moving. */
export async function moveInSet(setId: string, args: ScreenCommandArgs, context?: HandlerContext): Promise<ScreenCommandResult> {
  const layout = layoutOfSet(setId);
  if (!layout) return stale();
  const order = leaves(layout.tree);
  const source = num(args, 'sourcePane');
  const target = num(args, 'targetPane');
  const edge = str(args, 'edge');
  if (!usable(source, order) || !usable(target, order) || edge === undefined || !MOVE_EDGES.includes(edge)) return fail('failed', st('appActions.screen.moveArgs'));
  if (source === target) return fail('failed', st('appActions.screen.moveSame'));
  const extra = { sourcePane: source, targetPane: target, edge };
  const moved = moveLeaf(layout.tree, order[source - 1], order[target - 1], edge as DockEdge);
  if (moved === layout.tree) return fail('failed', st('appActions.screen.moveMissing'));
  if (treeFingerprint(moved) === treeFingerprint(layout.tree)) return confirmedOutcome(setId, extra, context);
  // Size moves that fit using current pane space as if the set were open here. Only check and size against expanded dimensions when necessary.
  const now = paneGridBox();
  const gap = dividerPx();
  const fitsNow = now && dockFits(layout.tree, order[source - 1], order[target - 1], edge as DockEdge, now, gap);
  const box = now && fitsNow ? now : unseenBox(now);
  if (!fitsNow && !dockFits(layout.tree, order[source - 1], order[target - 1], edge as DockEdge, box, gap)) return fail('failed', st('appActions.screen.moveTooSmall'));
  return commit(setId, equalizeSizes(moved, box, gap), extra, context);
}

/**
 * Apply setPaneShare from pane-drag.ts to the tree alone. Assign percent to the pane's side of the nearest matching ancestor split (width='h', height='v').
 * Without rendered pixel bounds for clamping, reject changes that break minimum sizes in previously fitting layouts.
 */
export async function resizeInSet(setId: string, args: ScreenCommandArgs, context?: HandlerContext): Promise<ScreenCommandResult> {
  const layout = layoutOfSet(setId);
  if (!layout) return stale();
  const order = leaves(layout.tree);
  const pane = num(args, 'pane');
  if (!usable(pane, order)) return fail('failed', st('appActions.screen.paneNumber'));
  const axis = str(args, 'axis');
  if (axis === undefined || !RESIZE_AXES.includes(axis)) return invalid('axis');
  const percent = num(args, 'percent');
  if (percent === undefined || !Number.isFinite(percent) || percent < SIZE_A_MIN * 100 || percent > SIZE_A_MAX * 100) return invalid('percent');
  const dir: SplitDir = axis === 'height' ? 'v' : 'h';
  const leafPath = pathToLeaf(layout.tree, order[pane - 1]) ?? [];
  for (let length = leafPath.length - 1; length >= 0; length -= 1) {
    const path = leafPath.slice(0, length);
    const split = getNodeAtPath(layout.tree, path);
    if (split?.type !== 'split' || split.dir !== dir) continue;
    const second = leafPath[length] === 'b';
    const next = setSizeAtPath(layout.tree, path, second ? 1 - percent / 100 : percent / 100);
    const box = unseenBox();
    const gap = dividerPx();
    if (!leavesFitBox(next, box, gap) && leavesFitBox(layout.tree, box, gap)) return fail('failed', st('appActions.screen.resizeNoRange'));
    const share = (value: number) => Math.round((second ? 1 - value : value) * 100);
    const applied = getNodeAtPath(next, path);
    return commit(setId, next, { pane, axis, percent: share(applied?.type === 'split' ? applied.sizeA : split.sizeA), previous: share(split.sizeA) }, context);
  }
  return fail('failed', st('appActions.screen.resizeNoSplit'));
}
