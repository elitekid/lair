// AI computer and local window commands in src/shared/screen-ai-commands.ts include
// switch-computer, open-computer-window, disconnect-computer and open-window. All require user confirmation for changes. Previews only resolve targets and return summaries without side effects.
import type { ScreenCommandResult } from '../shared/app-action-wire.js';
import type { ComputerEntry, TargetSwitchOutcome, TargetWindowOpened } from '../shared/window-bridge.js';
import { t } from '../shared/i18n/app-actions.js';
import { isLocalWindow } from './local-bridge.js';
import { done, fail, invalid, isFailure, isPreview, previewDone, shown, reasonArgs, str, withReasonKey, type Failure, type Handler, type HandlerContext, st } from './screen-ai-result.js';

export const scanRemoteQr: Handler = async args => {
  if (!isLocalWindow()) return fail('closed', st('appActions.screen.unavailableHere'));
  if (isPreview(args)) return previewDone(t('appActions.name.screen.remote-scan-qr'));
  const { openInviteScanner } = await import('./remote-settings.js');
  return openInviteScanner() ? done({ started: true }) : fail('closed', st('appActions.screen.unavailableHere'));
};

/** Maximum first paint wait within both the ten-second command deadline and main process window load limit */
const OPEN_WAIT_MS = 7000;
/** Maximum switch wait. Report unconfirmed on timeout. */
const SWITCH_WAIT_MS = 7000;
/** Reserve time before context.deadline */
const ANSWER_MARGIN_MS = 1500;

/** Wait for the shorter of limit and remaining reply time after reserve. Use limit without a deadline. */
function waitWithin(limit: number, context: HandlerContext | undefined): number {
  if (context?.deadline === undefined) return limit;
  return Math.max(0, Math.min(limit, context.deadline - Date.now() - ANSWER_MARGIN_MS));
}

/** Resolve local to this computer. Otherwise match host ID or exact case-insensitive registered name. Never match the local display name. */
async function resolveComputer(args: Parameters<Handler>[0]): Promise<ComputerEntry | Failure> {
  const asked = str(args, 'computer')?.trim();
  if (!asked) return invalid('computer');
  let list: ComputerEntry[];
  try { list = await window.lair.computers!(); }
  catch { return fail('failed', st('appActions.screen.computerListFailed')); }
  const key = asked.toLowerCase();
  const matches = key === 'local'
    ? list.filter(item => item.targetId === 'local')
    : list.filter(item => item.targetId !== 'local' && (item.targetId.toLowerCase() === key || item.name.toLowerCase() === key));
  if (matches.length === 1) return matches[0];
  const names = shown(list.map(item => (item.targetId === 'local' ? 'local' : `${item.name} (${item.targetId})`)).join(', '), 500);
  if (matches.length === 0) return fail('failed', st('appActions.screen.computerUnknown', { names }));
  return fail('failed', st('appActions.screen.computerAmbiguous', { names: shown(matches.map(item => `${item.name} (${item.targetId})`).join(', '), 500) }));
}

/**
 * Switch wait outcomes include completion with the previous page intact (older connections omit reasons), thrown failure, confirmed replacement start for the target,
 * or unconfirmed on timeout during slow connections or close confirmation.
 */
type SwitchWait = { kind: 'settled'; outcome: TargetSwitchOutcome | void } | { kind: 'failed'; reason: unknown } | { kind: 'started' } | { kind: 'unconfirmed' };

/** Receive one replacement target and return a promise resolving after this reply finishes sending. */
type ReplaceNotice = (targetId: string) => Promise<void>;
/** Install this page's main-window.ts announceReplace callback only during pending switches. The main process calls it just before committing replacement. */
type ReplaceNoticeHost = { __lairSwitchReplacing?: ReplaceNotice };
/** screen-commands.ts provides context. replied resolves after sending the command reply and is absent outside the runner. */
type SwitchContext = HandlerContext & { replied?: Promise<void> };

/** Register and remove each overlapping AI switch independently. One global callback distributes notifications. */
const replaceWaiters = new Set<ReplaceNotice>();
const dispatchReplace: ReplaceNotice = async targetId => {
  await Promise.all([...replaceWaiters].map(waiter => waiter(targetId)));
};

/**
 * Send the switch and wait once. Defer replies during close preparation including unsaved changes checks because users can still cancel.
 * Cancellation leaves the previous page and returns cancelled. Continuing triggers a main process notification with the target just before replacement.
 * Report started for a matching target. A different target chosen in this window supersedes the request. Replacement removes the page and its reply.
 * Report unconfirmed on timeout. Release the timer and this request's callback on every exit.
 */
function waitSwitch(switchTarget: (targetId: string, callId?: string) => Promise<TargetSwitchOutcome | void>, targetId: string, waitMs: number, replied: Promise<void> | undefined, callId: string | undefined): Promise<SwitchWait> {
  return new Promise(resolve => {
    const host = window as unknown as ReplaceNoticeHost;
    let finished = false;
    const timer = setTimeout(() => finish({ kind: 'unconfirmed' }), waitMs);
    // Return a promise resolving after reply transmission so the main process waits up to its limit before replacing the page.
    // Defer one tick when called outside the runner without a transmission promise.
    const notice: ReplaceNotice = async announced => {
      if (finished) return;
      finish(announced === targetId ? { kind: 'started' } : { kind: 'settled', outcome: 'superseded' });
      if (replied) await replied;
      else await new Promise<void>(next => { setTimeout(next, 0); });
    };
    function finish(value: SwitchWait): void {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      replaceWaiters.delete(notice);
      if (replaceWaiters.size === 0 && host.__lairSwitchReplacing === dispatchReplace) delete host.__lairSwitchReplacing;
      resolve(value);
    }
    replaceWaiters.add(notice);
    host.__lairSwitchReplacing = dispatchReplace;
    // Send the call ID so the main process records actual outcomes after started or unconfirmed for screen.call-result.
    switchTarget(targetId, callId).then(outcome => finish({ kind: 'settled', outcome }), reason => finish({ kind: 'failed', reason }));
  });
}

/**
 * Switch this window to the target. Replacement destroys the reply page, so report started on commitment immediately before replacement.
 * Report failures while the old page remains (connection, new screen or timeout) and cancellations (returning from unsaved changes, supersession or rejection) as failures.
 * On wait expiry including open close prompts, report unconfirmed without claiming started. The computer pill separately announces later outcomes.
 * After started or unconfirmed the main process records actual outcomes by call ID via screen-command-wait.ts settleSwitch.
 */
export const switchComputer: Handler = async (args, _pane, context) => {
  const { switchTarget, computers } = window.lair;
  if (typeof switchTarget !== 'function' || typeof computers !== 'function') return fail('closed', st('appActions.screen.unavailableHere'));
  const found = await resolveComputer(args);
  if (isFailure(found)) return found;
  if (isPreview(args)) return previewDone(t('appActions.screen.switchComputerSummary', { name: found.name }));
  if (found.targetId === (window.lair.remote.hostId ?? 'local')) return done({ computer: found.name, switched: false });
  const waited = await waitSwitch(switchTarget, found.targetId, waitWithin(SWITCH_WAIT_MS, context), (context as SwitchContext | undefined)?.replied, context?.callId);
  if (waited.kind === 'started') return { ok: true, status: 'started', data: { computer: found.name } };
  // Neither commitment nor completion arrived in time, possibly due to slow connection or close confirmation. Outcome remains unknown.
  if (waited.kind === 'unconfirmed') return fail('unconfirmed', st('appActions.screen.failed', { reason: 'switch-wait-timeout' }), { computer: found.name });
  if (waited.kind === 'failed') return fail('failed', st('appActions.screen.failed', reasonArgs(waited.reason, 120)), { computer: found.name });
  const outcome = waited.outcome;
  if (outcome === 'same') return done({ computer: found.name, switched: false });
  if (outcome === 'switched') return done({ computer: found.name, switched: true });
  // The old page remains after cancellation, supersession or rejection. Older connections resolve without a reason but still did not switch.
  const reason = withReasonKey(new Error(outcome ?? 'not-switched'), 'desktop.switch.cancelled');
  return fail('failed', st('appActions.screen.failed', reasonArgs(reason, 120)), { computer: found.name, switched: false, ...(outcome ? { outcome } : {}) });
};

/**
 * Map new window results to done after first paint, started when skipping the wait or missing an older connection's reply,
 * unconfirmed on timeout with the window retained, and failure on closure or load failure. Always include known window IDs.
 */
function openedResult(opened: TargetWindowOpened | void, base: Record<string, unknown>): ScreenCommandResult {
  if (!opened) return { ok: true, status: 'started', data: base };
  if (opened.state === 'unavailable') return fail('closed', st('appActions.screen.unavailableHere'), base);
  const data = { ...base, windowSlot: opened.windowSlot };
  if (opened.state === 'painted') return done(data);
  if (opened.state === 'opened') return { ok: true, status: 'started', data };
  if (opened.state === 'timeout') return fail('unconfirmed', st('appActions.screen.failed', { reason: 'window-paint-timeout' }), { ...data, state: opened.state });
  return fail('failed', st('appActions.screen.failed', { reason: opened.state === 'closed' ? 'window-closed' : 'window-load-failed' }), { ...data, state: opened.state });
}

/**
 * open-window uses the computer list's targeted window path for a local window without changing the user menu action.
 * Return windowSlot and wait once for first paint to determine success. Never report success outside a local computer window where opening is unavailable.
 */
export const openLocalWindow: Handler = async (args, _pane, context) => {
  const { openTargetWindow } = window.lair;
  if (!isLocalWindow() || typeof openTargetWindow !== 'function') return fail('closed', st('appActions.screen.unavailableHere'));
  if (isPreview(args)) return previewDone(t('appActions.screen.newWindowSummary'));
  let opened: TargetWindowOpened | void;
  try { opened = await openTargetWindow('local', { waitMs: waitWithin(OPEN_WAIT_MS, context) }); }
  catch (reason) { return fail('failed', st('appActions.screen.failed', reasonArgs(reason, 120))); }
  return openedResult(opened, {});
};

/** Open a new target window, connecting first if needed. Preserve existing windows. This app action also works from connected windows like the computer list action. */
export const openComputerWindow: Handler = async args => {
  const { openTargetWindow, computers } = window.lair;
  if (typeof openTargetWindow !== 'function' || typeof computers !== 'function') return fail('closed', st('appActions.screen.unavailableHere'));
  const found = await resolveComputer(args);
  if (isFailure(found)) return found;
  if (isPreview(args)) return previewDone(t('appActions.screen.openComputerWindowSummary', { name: found.name }));
  let opened: TargetWindowOpened | void;
  try { opened = await openTargetWindow(found.targetId); }
  catch (reason) { return fail('failed', st('appActions.screen.failed', reasonArgs(reason, 120))); }
  // Treat unavailable during shutdown as failure as for open-window.
  // Report done on creation without waiting for first paint. Include the window ID if known.
  if (!opened) return done({ computer: found.name });
  if (opened.state === 'unavailable') return openedResult(opened, { computer: found.name });
  return done({ computer: found.name, windowSlot: opened.windowSlot });
};

/**
 * Disconnect without unregistering, matching lair:computer-disconnect. Local disconnection is forbidden. If a window views the target, the main process
 * rejects as for user actions. Return that reason as failure. Like switch-computer this app action also works from connected windows.
 */
export const disconnectComputer: Handler = async args => {
  const { disconnectComputer: disconnect, computers } = window.lair;
  if (typeof disconnect !== 'function' || typeof computers !== 'function') return fail('closed', st('appActions.screen.unavailableHere'));
  const found = await resolveComputer(args);
  if (isFailure(found)) return found;
  if (found.targetId === 'local') return fail('failed', st('appActions.screen.disconnectLocal'));
  if (isPreview(args)) return previewDone(t('appActions.screen.disconnectComputerSummary', { name: found.name }));
  try { await disconnect(found.targetId); }
  catch (reason) { return fail('failed', st('appActions.screen.failed', reasonArgs(reason, 120))); }
  return done({ computer: found.name });
};
