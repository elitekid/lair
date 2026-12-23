import { t as shellText } from '../shared/i18n/shell.js';
import { app } from './state.js';
import { messageOf } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';

/**
 * Inline save indicators for settings rows.
 * Show saving and saved states beside the name and failures at the row end. Each row's existing saving flag locks controls during saves.
 * Retry calls the caller's normal save entry point to build a fresh request from current saved values without resending the old request.
 */

interface RowSaveState {
  phase: 'saving' | 'saved' | 'failed';
  reason: string;
  retry: () => unknown;
  keptDraft: boolean;
  retryClosed?: () => string | null;
  timer?: number;
}

export interface RowSaveOptions {
  /** Rows such as shell delegation scripts retain edits on failure. Report that the value was kept instead of reverted. */
  keptDraft?: boolean;
  /**
   * For settings outside the connected computer (remote dictation language and computer), return a reason to disable retry or null to enable it.
   * By default use connected computer rules, disabling retry when input is locked or the backend is unavailable.
   */
  retryClosed?: () => string | null;
}

const SAVED_MS = 2500;
/** State by row ID. paintRowSaves restores it even after remote windows rerender rows. */
const states = new Map<string, RowSaveState>();

function feedbackOf(row: HTMLElement, create: boolean): HTMLElement | null {
  let fb = row.querySelector<HTMLElement>('[data-row-fb]');
  if (fb || !create) return fb;
  fb = document.createElement('span');
  fb.className = 'cv-fb';
  fb.setAttribute('data-row-fb', '');
  fb.setAttribute('role', 'status');
  fb.setAttribute('aria-live', 'polite');
  const label = row.querySelector<HTMLElement>('.sp-label');
  const name = label?.querySelector<HTMLElement>(':scope > span');
  if (name) name.after(fb);
  else if (label) label.after(fb);
  else row.prepend(fb);
  return fb;
}

function errorOf(row: HTMLElement, create: boolean): HTMLElement | null {
  let err = row.querySelector<HTMLElement>('[data-row-err]');
  if (err || !create) return err;
  err = document.createElement('div');
  err.className = 'cv-err';
  err.setAttribute('data-row-err', '');
  err.setAttribute('role', 'alert');
  err.hidden = true;
  row.append(err);
  return err;
}

function paint(rowId: string): void {
  const row = document.getElementById(rowId);
  if (!row) return;
  const state = states.get(rowId);
  const fb = feedbackOf(row, Boolean(state));
  const err = errorOf(row, state?.phase === 'failed');
  if (fb) {
    const text = state?.phase === 'saving' ? shellText('shell.rowSave.saving') : state?.phase === 'saved' ? shellText('shell.rowSave.saved') : '';
    if (fb.textContent !== text) fb.textContent = text;
    fb.classList.toggle('is-saved', state?.phase === 'saved');
  }
  if (!err) return;
  if (state?.phase !== 'failed') {
    if (err.dataset.sig) { err.replaceChildren(); delete err.dataset.sig; }
    err.hidden = true;
    return;
  }
  // Reuse text and buttons for the same failure to avoid repeated screen reader announcements and preserve retry focus.
  // Refresh only the retry button's disabled state each render. Disable when input is locked or the backend is unavailable.
  const sig = `${state.keptDraft ? 'kept' : 'restored'}|${state.reason}`;
  err.hidden = false;
  if (err.dataset.sig === sig) { syncRetry(err, state); return; }
  err.dataset.sig = sig;
  const failed = document.createElement('span');
  failed.textContent = shellText(state.keptDraft ? 'shell.rowSave.failedKept' : 'shell.rowSave.failed');
  const reason = document.createElement('span');
  reason.className = 'cv-err-reason';
  reason.textContent = shellText('shell.rowSave.reason', { reason: state.reason });
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn btn-sm btn-ghost';
  retry.textContent = shellText('shell.rowSave.retry');
  retry.setAttribute('data-row-retry', '');
  // Retry removes this button while saving and remote settings may rerender the row. Restore lost focus to the row afterward.
  retry.addEventListener('click', () => { if (!retry.disabled) void Promise.resolve(state.retry()).finally(() => restoreRowFocus(rowId)); });
  err.replaceChildren(failed, ' ', reason, ' ', retry);
  syncRetry(err, state);
}

/**
 * If focus is lost after retry because the button was removed, move it to the new retry button on another failure
 * or the row's first control (switch, picker, input or button) otherwise. Preserve focus if the user moved it elsewhere.
 */
function restoreRowFocus(rowId: string): void {
  const active = document.activeElement;
  if (active && active !== document.body && active.isConnected) return;
  const row = document.getElementById(rowId);
  if (!row) return;
  const retry = states.get(rowId)?.phase === 'failed' ? row.querySelector<HTMLButtonElement>('[data-row-retry]:not(:disabled)') : null;
  const control = row.querySelector<HTMLElement>('input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled):not([data-row-retry])');
  (retry ?? control)?.focus({ preventScroll: true });
}

/** Match retry availability to input state. Disable in read-only mode or when the backend is unavailable and put the reason in title. */
function syncRetry(err: HTMLElement, state: RowSaveState): void {
  const button = err.querySelector<HTMLButtonElement>('[data-row-retry]');
  if (!button) return;
  const own = state.retryClosed ? state.retryClosed() : undefined;
  const closed = own !== undefined ? own !== null : !inputOpen() || app.backendUnavailable;
  const why = own !== undefined ? own ?? '' : closed ? inputBlockReason() : '';
  if (button.disabled !== closed) button.disabled = closed;
  if (button.title !== why) button.title = why;
}

/**
 * Run one save with indicators. Return true on success and display failure at the row end without throwing.
 * Call after once the status is recorded on either outcome to reload and render saved values.
 * On retry, call the row's regular save entry point with the same user intent. Never rerun task directly.
 */
export async function runRowSave(rowId: string, task: () => Promise<unknown>, after: (() => Promise<void> | void) | undefined, retry: () => unknown, options: RowSaveOptions = {}): Promise<boolean> {
  const previous = states.get(rowId);
  if (previous?.timer !== undefined) window.clearTimeout(previous.timer);
  const state: RowSaveState = { phase: 'saving', reason: '', retry, keptDraft: Boolean(options.keptDraft), ...(options.retryClosed ? { retryClosed: options.retryClosed } : {}) };
  states.set(rowId, state);
  paint(rowId);
  let ok = false;
  try {
    await task();
    ok = true;
    state.phase = 'saved';
    state.timer = window.setTimeout(() => {
      if (states.get(rowId) !== state) return;
      states.delete(rowId);
      paint(rowId);
    }, SAVED_MS);
  } catch (reason) {
    state.phase = 'failed';
    state.reason = messageOf(reason);
  }
  if (states.get(rowId) === state) paint(rowId);
  try { await after?.(); } finally { if (states.get(rowId) === state) paint(rowId); }
  return ok;
}

/** Restore indicators from retained state after rerenders. Called at the end of renderSettings. */
export function paintRowSaves(): void {
  for (const rowId of states.keys()) paint(rowId);
}

/**
 * Clear any remaining failure when the save entry point exits because the desired value is already saved,
 * for example when another view saved it before retry.
 */
export function settleRowSave(rowId: string): void {
  if (states.get(rowId)?.phase !== 'failed') return;
  states.delete(rowId);
  paint(rowId);
}

/** Rows starting a save without indicators (display language) clear all previous saved and failure indicators to avoid showing stale results. */
export function clearRowSave(rowId: string): void {
  const state = states.get(rowId);
  if (!state) return;
  if (state.timer !== undefined) window.clearTimeout(state.timer);
  states.delete(rowId);
  paint(rowId);
}
