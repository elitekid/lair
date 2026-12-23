// Paired updates in connected windows, including the local row and actions for both computers.
// Receive dependencies only through arguments to avoid a cycle with update.ts.
import type { UpdateStatus } from '../../shared/contracts.js';
import { wireLocal } from '../../shared/i18n/wire.js';
import { t as spText } from '../../shared/i18n/settings-panels.js';
import { t as shellText } from '../../shared/i18n/shell.js';
import { closeContextMenu, contextMenuTarget } from '../context-menu.js';
import { toast } from '../modals.js';
import { messageOf, node } from '../util.js';

export type PairPlan = 'waiting' | 'both-get' | 'preparing' | 'both-ready' | 'own';
type Side = 'other' | 'get' | 'prep' | 'ready';

/** Classify one side into four states by first matching condition, independent of wording. */
function sideOf(status: UpdateStatus): Side {
  if (status.waiting || status.available?.downloadUrl || status.available?.savedPath || !status.canApply) return 'other';
  switch (status.phase) {
    case 'available': return 'get';
    case 'downloading': case 'verifying': return 'prep';
    case 'ready': return 'ready';
    default: return 'other';
  }
}

/** Pure plan for both computers. waiting means restarting both is in progress. */
export function pairPlan(input: { host: UpdateStatus | null | undefined; own: UpdateStatus | null | undefined; hostControl: boolean; waiting: boolean }): PairPlan {
  if (input.waiting) return 'waiting';
  if (!input.hostControl || !input.host || !input.own) return 'own';
  const host = sideOf(input.host);
  const own = sideOf(input.own);
  if (host === 'other' || own === 'other') return 'own';
  if (host === 'ready' && own === 'ready') return 'both-ready';
  if (host === 'get' || own === 'get') return 'both-get';
  return 'preparing';
}

/** Keep restart failures visible through these phases, including immediate downloads when a newer version blocks restart. Shared with update.ts. */
export const keepsApplyError = (phase: UpdateStatus['phase'] | undefined): boolean => phase === 'ready' || phase === 'downloading' || phase === 'verifying';

const STOP_KEY = {
  hostFailed: 'settingsPanels.update.pair.stop.hostFailed',
  mismatch: 'settingsPanels.update.pair.stop.mismatch',
  lost: 'settingsPanels.update.pair.stop.lost',
  unconfirmed: 'settingsPanels.update.pair.stop.unconfirmed',
  ownFailed: 'settingsPanels.update.pair.stop.ownFailed',
} as const;

/** Local row text drawn from the needed parts of updateLine in update.ts. */
export interface PairLine {
  text: string;
  tone: string;
  button: 'check' | 'download' | 'cancel' | 'apply' | 'folder' | null;
  label?: string;
}

export interface PairInput {
  plan: PairPlan;
  host: UpdateStatus | undefined;
  own: UpdateStatus;
  line: PairLine;
  version: string;
  busy: { own: boolean; host: boolean };
  /** Remaining local restart failure text from applyError.own in update.ts. */
  ownError: string | undefined;
  /** Click the existing row button by ID such as upd-download. */
  press: (id: string) => void;
}

export function pairWaiting(own: UpdateStatus | null | undefined): boolean {
  return own?.pair?.phase === 'waiting' || own?.pair?.phase === 'applying';
}

/** Show the same failure reason and button in device settings even when connection is blocked. */
export function pairFailure(own: UpdateStatus): string {
  const pair = own.pair;
  if (!pair || pair.hostId !== window.lair.remote.hostId || !keepsApplyError(own.phase)) return '';
  switch (pair.phase) {
    case 'waiting': case 'applying': case 'cancelled': return '';
    case 'requestFailed': return `${spText('settingsPanels.update.applyFailed')} ${messageOf(wireLocal(pair.i18n, pair.detail ?? ''))}`;
    case 'ownFailed': return spText(STOP_KEY.ownFailed, { reason: messageOf(pair.detail ?? '') });
    default: return spText(STOP_KEY[pair.phase]);
  }
}

async function restart(build?: string, fromResult?: string) {
  try {
    await window.lair.remote.guest(build === undefined ? { kind: 'pair-cancel' } : { kind: 'pair-restart', build, fromResult });
  } catch (reason) {
    toast(messageOf(reason), 6000);
  }
}

// Local row DOM.
interface Spec { text: string; act: string; run: () => void; disabled: boolean }
interface Parts { row: HTMLElement; dot: HTMLElement; state: HTMLElement; note: HTMLElement; cancel: HTMLButtonElement; ghost: HTMLButtonElement; primary: HTMLButtonElement }
let parts: Parts | undefined;
/** Last rendered plan and button type signature. Close menus opened from this row on change. Progress alone leaves it unchanged. */
let drawnMark = '';
const actions: { ghost?: () => void; primary?: () => void } = {};

/** Accept transitions between restart actions, such as a host returning from lock wait, without treating them as rapid clicks after download. */
const RESTART_ACTS = new Set(['own-apply', 'both-restart', 'upd2-apply']);

/** Track each button's last action ID and transition time to prevent rapid clicks triggering the next action. Rerender alone leaves these unchanged. */
const labelSince = new WeakMap<HTMLButtonElement, { act: string; at: number }>();
const SETTLE_MS = 1000;
const settling = (button: HTMLButtonElement): boolean => Date.now() - (labelSince.get(button)?.at ?? 0) < SETTLE_MS;

const setText = (target: HTMLElement, text: string) => { if (target.textContent !== text) target.textContent = text; };
const setHidden = (target: HTMLElement, hidden: boolean) => { if (target.hidden !== hidden) target.hidden = hidden; };

/** Create once on demand directly after update-card. Skip creation without the reference row. */
function ensureRow(): Parts | undefined {
  if (parts?.row.isConnected) return parts;
  const anchor = document.getElementById('update-card');
  if (!anchor) return undefined;
  const row = node('div', 'sp-row');
  row.id = 'update-pair-row';
  const label = node('div', 'sp-label');
  const dot = node('span', 'upd-dot');
  dot.id = 'update-pair-dot';
  dot.setAttribute('aria-hidden', 'true');
  const state = node('span', 'cv-name lair-wrap');
  state.id = 'update-pair-state';
  state.setAttribute('role', 'status');
  label.append(dot, state);
  const side = node('div', 'lair-setup-side');
  const ghost = node('button', 'btn btn-ghost lair-engine-recheck');
  ghost.type = 'button';
  ghost.id = 'update-pair-ghost';
  ghost.addEventListener('click', () => { if (settling(ghost)) return; actions.ghost?.(); });
  const primary = node('button', 'btn btn-primary lair-engine-recheck');
  primary.type = 'button';
  primary.id = 'update-pair-primary';
  primary.addEventListener('click', () => { if (settling(primary)) return; actions.primary?.(); });
  side.append(ghost, primary);
  const note = node('div', 'cv-desc lair-wrap');
  note.id = 'update-pair-note';
  note.setAttribute('role', 'status');
  const cancel = node('button', 'btn btn-ghost lair-engine-recheck');
  cancel.type = 'button';
  cancel.id = 'update-pair-cancel';
  cancel.addEventListener('click', () => { void restart(); });
  row.append(label, side, note, cancel);
  anchor.after(row);
  parts = { row, dot, state, note, cancel, ghost, primary };
  return parts;
}

/** Hide the row when the local side disappears, for example on disconnect. */
export function hidePairRow(): void {
  if (parts?.row.isConnected) setHidden(parts.row, true);
}

function showSpec(button: HTMLButtonElement, spec: Spec | null) {
  setHidden(button, !spec);
  if (!spec) return;
  const known = labelSince.get(button);
  if (!known) labelSince.set(button, { act: spec.act, at: 0 });
  else if (known.act !== spec.act) {
    // Allow clicks immediately after switching from a lock-wait stop button because this is unrelated to rapid clicks after download.
    // Preserve timing across restart actions. Keep any remaining one-second post-download guard without restarting expired guards.
    if (known.act.endsWith('-wait')) known.at = 0;
    else if (!(RESTART_ACTS.has(known.act) && RESTART_ACTS.has(spec.act))) known.at = Date.now();
    known.act = spec.act;
  }
  setText(button, spec.text);
  if (button.disabled !== spec.disabled) button.disabled = spec.disabled;
}

/** Mirror the local row button, using primary styling for download and restart and secondary styling otherwise. */
function ownSpecs(input: PairInput, press: (id: string) => () => void): [Spec | null, Spec | null] {
  const button = input.line.button;
  if (!button) return [null, null];
  const text = button === 'cancel' ? input.line.label ?? shellText('shell.stopBtn.title') : button === 'folder' ? shellText('shell.updFolder')
    : button === 'apply' ? spText('settingsPanels.update.pair.ownRestart') : input.line.label ?? '';
  const waitMark = button === 'cancel' && input.own.waiting ? '-wait' : '';
  const spec: Spec = { text, act: `own-${button}${waitMark}`, run: press(`upd2-${button}`), disabled: input.busy.own && button !== 'cancel' };
  return button === 'download' || button === 'apply' ? [null, spec] : [spec, null];
}

/** Render the local row, writing only changed values. */
export function drawPairRow(input: PairInput): void {
  const view = ensureRow();
  if (!view) return;
  setHidden(view.row, false);
  const pair = input.own.pair?.hostId === window.lair.remote.hostId ? input.own.pair : undefined;
  const failure = pairFailure(input.own);
  const mark = `${input.plan}:${input.line.button ?? ''}:${pair?.phase ?? ''}`;
  if (mark !== drawnMark) {
    drawnMark = mark;
    if (contextMenuTarget()?.closest('#update-pair-row')) closeContextMenu();
  }
  setText(view.state, spText('settingsPanels.update.pair.ownLine', { version: input.version, line: input.line.text }));
  if (view.dot.dataset.tone !== input.line.tone) view.dot.dataset.tone = input.line.tone;
  const press = (id: string) => () => { input.press(id); };
  const busyAny = input.busy.own || input.busy.host;
  const ownOnly = (id: string): Spec => ({ text: spText('settingsPanels.update.pair.ownOnly'), act: id, run: press(id), disabled: input.busy.own });
  let ghost: Spec | null = null;
  let primary: Spec | null = null;
  let planNote = '';
  switch (input.plan) {
    case 'waiting':
      if (pair?.phase === 'waiting') planNote = spText('settingsPanels.update.pair.waitingNote');
      break;
    case 'both-get':
      if (input.own.phase === 'available') ghost = ownOnly('upd2-download');
      // Check locks only on available sides starting with this click. Already downloading sides do not block it.
      primary = {
        text: spText('settingsPanels.update.pair.bothUpdate'),
        act: 'both-get',
        disabled: (input.host?.phase === 'available' && input.busy.host) || (input.own.phase === 'available' && input.busy.own),
        run: () => {
          if (input.host?.phase === 'available') input.press('upd-download');
          if (input.own.phase === 'available') input.press('upd2-download');
        },
      };
      planNote = spText('settingsPanels.update.pair.bothGetNote');
      break;
    case 'both-ready':
      ghost = { text: spText('settingsPanels.update.pair.ownRestart'), act: 'upd2-apply', run: press('upd2-apply'), disabled: input.busy.own };
      primary = { text: spText('settingsPanels.update.pair.bothRestart'), act: 'both-restart', run: () => { if (input.host?.available) void restart(input.host.available.build, input.host.lastResult?.jobId); }, disabled: busyAny };
      planNote = spText('settingsPanels.update.pair.bothRestartNote');
      break;
    case 'preparing':
    case 'own':
      [ghost, primary] = ownSpecs(input, press);
      break;
  }
  if (failure && input.line.button === 'apply') {
    const retry = { text: spText('settingsPanels.update.pair.ownRestart'), act: 'upd2-apply', run: press('upd2-apply'), disabled: input.busy.own };
    if (input.plan === 'both-get' || input.plan === 'both-ready') ghost = retry;
    else primary = retry;
  }
  actions.ghost = ghost?.run;
  actions.primary = primary?.run;
  showSpec(view.ghost, ghost);
  showSpec(view.primary, primary);
  setText(view.cancel, spText('settingsPanels.update.pair.cancelOwnRestart'));
  setHidden(view.cancel, pair?.phase !== 'waiting');
  const notice = pair?.phase === 'cancelled' && keepsApplyError(input.own.phase)
    ? spText('settingsPanels.update.pair.ownRestartCancelled') : failure;
  setText(view.note, input.plan === 'waiting' ? planNote : input.ownError || notice || planNote);
  setHidden(view.note, !view.note.textContent);
}
