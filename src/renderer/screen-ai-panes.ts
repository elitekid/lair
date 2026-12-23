// AI pane layout handlers for solo view, resizing and splitting beside terminals. See src/shared/screen-ai-commands.ts.
// Use one-based leaf order as in pane-list. All three target numbered panes, so the shared runner leaves focus off the caller's pane unless already there.
// pane-solo also skips target lookup and hidden pane checks so callers hidden by solo view can restore the layout.
import { t } from '../shared/i18n/app-actions.js';
import { paneGestureActive, setPaneShare } from './pane-drag.js';
import { leaves, SIZE_A_MAX, SIZE_A_MIN } from '../logic/pane-layout-tree.js';
import { workspaceCovered } from './settings-view.js';
import { imageViewerOpen } from './image-viewer.js';
import { setPaneSolo } from './panes.js';
import { done, fail, invalid, noTarget, num, str, type Failure, type Handler, st } from './screen-ai-result.js';
import { openInNamedPane, openInSetOf, openQuietHere } from './pane-place.js';
import { currentSetId, heldInOtherSet, layoutOfSet, paneKeysOfSet, setsSettled } from './pane-sets.js';
import { hiddenPaneNotice } from './pane-hidden-notice.js';
import { confirmedOutcome, keyedSet, resizeInSet, revOfSet, waitWithin } from './screen-ai-pane-layout.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { isTemporarySession, app, focusedPane, paneTargetSession, paneVisible, peekPane, refreshPane, sessionExists, splitPane, type Pane, flushPendingLayoutSave } from './state.js';

const RESIZE_AXES = SCREEN_AI_COMMANDS['pane-resize'].args.axis.values;
const SPLIT_DIRECTIONS: readonly string[] = SCREEN_AI_COMMANDS['terminal-pane-split'].args.direction.values;

/** Resolve a one-based pane number. Report a helpful error for nonintegers or out-of-range values. */
function paneAt(number: number | undefined): Pane | Failure {
  const order = leaves(app.tree);
  const id = number !== undefined && Number.isInteger(number) && number >= 1 && number <= order.length ? order[number - 1] : undefined;
  const pane = id ? app.panes.find(candidate => candidate.id === id) : undefined;
  return pane ?? fail('failed', st('appActions.screen.paneNumber'));
}

/** Explain each kept reason when pane-open-session skips opening. */
const KEPT_NOTE = { setting: 'appActions.screen.openNotOpened', room: 'appActions.screen.openNoRoom', terminal: 'appActions.screen.openTerminalKept' } as const;

const isFailure = (value: Pane | Failure): value is Failure => 'ok' in value;

/** Solo pane number or null. */
function soloNumber(): number | null {
  const at = app.soloId ? leaves(app.tree).indexOf(app.soloId) : -1;
  return at >= 0 ? at + 1 : null;
}

/** Caller pane, visible or hidden. Also match terminal panes by engine terminal conversation ID. */
function callerPane(sessionId: string | undefined): Pane | undefined {
  if (!sessionId) return undefined;
  return app.panes.find(pane => (!pane.showingNew && !pane.terminal && pane.sessionId === sessionId) || pane.terminal?.sessionId === sessionId);
}

const PANE_LOOKUP = { lookupAction: 'screen.pane-set-list' };

function placementVisible(pane: Pane | undefined, context: Parameters<Handler>[2]): boolean {
  return !!pane && !context?.windowHidden && !document.hidden && !workspaceCovered() && !imageViewerOpen() && paneVisible(pane);
}

/**
 * Open a named pane without awaiting between set, rev and pane key validation and insertion. Check after refreshing conversations immediately before insertion.
 * Return the post-insertion paneKey and omit it for kept results.
 */
async function openNamed(args: Parameters<Handler>[0], paneKey: string, id: string, context: Parameters<Handler>[2]): ReturnType<Handler> {
  const target = keyedSet(args);
  if (!target) return fail('failed', st('appActions.screen.openTargetTriple'), PANE_LOOKUP);
  if ('ok' in target) return target;
  const layout = layoutOfSet(target.id);
  const index = paneKeysOfSet(target.id).indexOf(paneKey);
  const paneId = layout && index >= 0 ? leaves(layout.tree)[index] : undefined;
  const changed = (): Failure => fail('failed', st('appActions.screen.openTargetChanged'), PANE_LOOKUP);
  if (!paneId) return changed();
  // Layout persistence in state.ts excludes temporary conversation IDs. Keep them out of other sets' saved layouts.
  if (isTemporarySession(id) && target.id !== currentSetId()) return fail('failed', st('appActions.screen.openTargetTemporary'), PANE_LOOKUP);
  const notice = hiddenPaneNotice(context?.windowHidden);
  const placed = openInNamedPane(target.id, paneId, id);
  if (placed.result === 'changed') return changed();
  if (placed.result === 'elsewhere') return fail('failed', st('appActions.screen.openTargetElsewhere'), PANE_LOOKUP);
  if (placed.result === 'opened' && placed.set.current) notice?.('changed', true);
  const set = { id: placed.set.id, number: placed.set.number, name: placed.set.name, current: placed.set.current };
  const base = { result: placed.result, panes: placed.set.panes, set, setKey: target.id };
  if (placed.result === 'kept') return done({ ...base, rev: revOfSet(target.id), visible: false, note: t(KEPT_NOTE.terminal) });
  // Wait for save confirmation. If another window filled the same vacancy first, this placement loses during merge.
  if (target.id === currentSetId()) flushPendingLayoutSave();
  const { state: settled, setId } = await setsSettled(waitWithin(context), target.id, context?.hurry);
  if (settled === 'late') return fail('failed', st('appActions.screen.layoutUnconfirmed'));
  // Verify that the pane contains the conversation after insertion.
  const after = paneKeysOfSet(setId).find(key => key === `${paneId}:${id}`);
  if (after === undefined) return changed();
  const shownPane = setId === currentSetId() ? app.panes.find(candidate => candidate.id === paneId) : undefined;
  return done({ ...base, setKey: setId, paneKey: after, rev: revOfSet(setId), visible: placementVisible(shownPane, context) });
}

/**
 * pane-open-session opens targetSessionId in an empty pane. Report focused for an existing current-set pane,
 * opened for a vacancy or follow the child opening preference when full. Report kept without failure if opening is disabled.
 * Quiet AI opens preserve user input focus and current set. NO_PANE_FOCUS in screen-commands.ts prevents focusing the caller.
 * When the caller is open only in another set, use a vacancy there via openInSetOf in pane-place.ts.
 * Select the destination here when the shared runner finds no current pane.
 * Return the actual destination set number, name and current flag.
 * With setKey, paneKey and rev, use openNamed exclusively for that pane instead of automatic placement.
 */
export const paneOpenSession: Handler = async (args, _pane, context) => {
  const id = str(args, 'targetSessionId');
  if (id === undefined || !id.trim()) return invalid('targetSessionId');
  // Provide all three of setKey, paneKey and rev or none.
  const named = args.setKey !== undefined || args.paneKey !== undefined || args.rev !== undefined;
  const paneKey = str(args, 'paneKey')?.trim();
  if (named && (str(args, 'setKey') === undefined || str(args, 'rev') === undefined || !paneKey)) return fail('failed', st('appActions.screen.openTargetTriple'), PANE_LOOKUP);
  // A placement command just after child creation may precede the update notification. Refresh and recheck once only if missing locally.
  if (!sessionExists(id)) await refreshPane(focusedPane());
  if (!sessionExists(id)) return fail('failed', st('appActions.screen.openSessionNone'), PANE_LOOKUP);
  if (named && paneKey) return openNamed(args, paneKey, id, context);
  const caller = callerPane(context?.sessionId)
    ?? (peekPane && context?.sessionId && paneTargetSession(peekPane) === context.sessionId && !heldInOtherSet(context.sessionId) ? peekPane : undefined);
  // Open in the current set if it contains the caller, the caller is only in the preview over it, or no caller was supplied.
  // If a set elsewhere holds the caller, previewed or not, use that set's vacancy without switching. Reject if absent from every set.
  const notice = hiddenPaneNotice(context?.windowHidden);
  const placed = !context?.sessionId || caller ? openQuietHere(id) : openInSetOf(context.sessionId, id);
  if (placed.result === 'elsewhere') return fail('failed', st('appActions.screen.openTargetElsewhere'), PANE_LOOKUP);
  if (placed.result === 'none' || !placed.set) return noTarget();
  if (placed.result === 'full') return fail('failed', st('appActions.screen.openFull'));
  if (placed.result === 'opened' && placed.set.current) notice?.('changed', true);
  // visible indicates current onscreen visibility. Settings, solo view or a narrow screen can obscure the conversation.
  // After adding a pane, wait for the deferred scheduleRender microtask to update display.leafIds before checking.
  await Promise.resolve();
  const shownPane = callerPane(id);
  const visible = placementVisible(shownPane, context);
  return done({ result: placed.result, panes: placed.set.panes, set: { id: placed.set.id, number: placed.set.number, name: placed.set.name, current: placed.set.current }, visible, ...(placed.result === 'kept' ? { note: t(KEPT_NOTE[placed.reason ?? 'setting']) } : {}) });
};

export const paneSolo: Handler = async (args, _pane, context) => {
  const on = args.on;
  if (typeof on !== 'boolean') return invalid('on');
  let target: Pane | undefined;
  if (on) {
    const number = num(args, 'pane');
    const found = number !== undefined ? paneAt(number) : callerPane(context?.sessionId) ?? noTarget();
    if (isFailure(found)) return found;
    target = found;
  }
  if (leaves(app.tree).length < 2) return fail('failed', st('appActions.screen.soloSingle'));
  if (paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  const notice = hiddenPaneNotice(context?.windowHidden);
  const previous = app.soloId;
  if (!setPaneSolo(target ?? null, on)) return fail('failed', st('appActions.screen.paneGone'));
  if (app.soloId !== previous) notice?.('solo');
  return done({ soloPane: soloNumber() });
};

export const paneResize: Handler = async (args, _pane, context) => {
  // Target the set supplied by setKey and rev. Use the existing path below for the current set or edit the saved layout otherwise. Await save confirmation for both.
  const keyed = keyedSet(args);
  if (keyed && 'ok' in keyed) return keyed;
  if (keyed && !keyed.current) return resizeInSet(keyed.id, args, context);
  const target = paneAt(num(args, 'pane'));
  if (isFailure(target)) return target;
  const given = str(args, 'axis');
  const axis = RESIZE_AXES.find(item => item === given);
  if (axis === undefined) return invalid('axis');
  const percent = num(args, 'percent');
  if (percent === undefined || !Number.isFinite(percent) || percent < SIZE_A_MIN * 100 || percent > SIZE_A_MAX * 100) return invalid('percent');
  const notice = hiddenPaneNotice(context?.windowHidden);
  const result = setPaneShare(target.id, axis, percent);
  if (!result.ok) {
    const key = result.reason === 'gesture' ? 'appActions.screen.paneGesture' : result.reason === 'hidden' ? 'appActions.screen.resizeHidden'
      : result.reason === 'range' ? 'appActions.screen.resizeNoRange' : 'appActions.screen.resizeNoSplit';
    return fail('failed', st(key));
  }
  notice?.();
  const resized = { pane: num(args, 'pane'), axis, percent: result.percent, previous: result.previous };
  return keyed ? confirmedOutcome(keyed.id, resized, context) : done(resized);
};

export const terminalPaneSplit: Handler = async (args, _pane, context) => {
  const target = paneAt(num(args, 'pane'));
  if (isFailure(target)) return target;
  if (!target.terminal) return fail('failed', st('appActions.screen.terminalPaneOnly'));
  const direction = str(args, 'direction');
  if (direction !== undefined && !SPLIT_DIRECTIONS.includes(direction)) return invalid('direction');
  if (paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  // Split like the terminal context menu. Create only a new conversation pane without launching a shell or moving focus.
  const focused = document.activeElement;
  const notice = hiddenPaneNotice(context?.windowHidden);
  const result = splitPane(target.id, direction === 'down' ? 'v' : 'h', { keepFocus: true });
  // Only if remounting pane DOM lost browser focus, restore input focus once after two frames. Respect any intervening user focus change.
  if (result === 'ok' && focused instanceof HTMLElement) {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const now = document.activeElement;
      const lost = !now || now === document.body || now === document.documentElement;
      if (lost && focused.isConnected) focused.focus({ preventScroll: true });
    }));
  }
  if (result === 'max') return fail('failed', st('appActions.screen.splitMax'));
  if (result === 'narrow') return fail('failed', st('appActions.screen.splitNarrow'));
  if (result === 'short') return fail('failed', st('appActions.screen.splitShort'));
  if (result === 'missing') return fail('failed', st('appActions.screen.paneGone'));
  notice?.();
  return done({ panes: app.panes.length });
};
