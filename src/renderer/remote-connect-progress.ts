/**
 * Progress checklist for connecting to another computer.
 * Show invitation verification, acceptance, device connection, workspace service and readiness in plain text with the responsible computer for each.
 * Use only known renderer state (connecting, success or failure code). Leave unobserved steps waiting.
 * Classify failures solely by code. The main process has no path yet to deliver a service-off rejection code to the renderer,
 * so include it under reach instead of a separate category.
 * Accept values and callbacks as arguments to avoid importing remote-settings.ts and creating cycles.
 */
import { node } from './util.js';
import { t } from '../shared/i18n/remote.js';

/** Failures include invite for verification, refused for account or permission mismatch at registration, approval for pending device approval, local for denied local Tailscale permission and reach for routing. */
export type ProgressFail = 'invite' | 'refused' | 'approval' | 'local' | 'reach';

type StepState = 'done' | 'active' | 'wait' | 'blocked' | 'fail';
type StepKey = 'invite' | 'accept' | 'device' | 'service' | 'reach';

export interface ProgressInput {
  connecting: boolean;
  connected: boolean;
  fail: ProgressFail | null;
  /** One-line failure reason supplied by the caller. Use only on failure. */
  cause: string;
  /** Retry via existing connect(). */
  retry(): void;
}

const STEPS: ReadonlyArray<{ key: StepKey; owner: 'this' | 'peer' | 'both' }> = [
  { key: 'invite', owner: 'this' },
  { key: 'accept', owner: 'peer' },
  { key: 'device', owner: 'both' },
  { key: 'service', owner: 'peer' },
  { key: 'reach', owner: 'this' },
];

/** Step states by failure type. Use wait for unobserved steps. */
const FAIL_STATES: Record<ProgressFail, readonly StepState[]> = {
  invite: ['fail', 'wait', 'wait', 'wait', 'wait'],
  refused: ['done', 'fail', 'wait', 'wait', 'wait'],
  approval: ['done', 'wait', 'blocked', 'wait', 'wait'],
  local: ['done', 'wait', 'fail', 'wait', 'wait'],
  reach: ['done', 'wait', 'fail', 'wait', 'wait'],
};

function statesOf(input: ProgressInput): readonly StepState[] | null {
  if (input.fail) return FAIL_STATES[input.fail];
  if (input.connecting) return ['done', 'active', 'wait', 'wait', 'wait'];
  if (input.connected) return ['done', 'done', 'done', 'done', 'done'];
  return null;
}

/** Progress checklist or null when hidden. */
export function progressList(input: ProgressInput): HTMLElement | null {
  const states = statesOf(input);
  if (!states) return null;
  const box = node('div', 'lair-remote-progress');
  box.setAttribute('role', 'list');
  STEPS.forEach((step, index) => {
    const line = node('div', 'sp-desc lair-wrap', t('remote.progress.line', {
      n: String(index + 1),
      step: t(`remote.progress.step.${step.key}`),
      owner: t(`remote.progress.owner.${step.owner}`),
      state: t(`remote.progress.state.${states[index]}`),
    }));
    line.setAttribute('role', 'listitem');
    box.append(line);
  });
  if (input.fail) {
    // Use ordinary informational text for pending approval because it only requires waiting.
    const waiting = input.fail === 'approval';
    box.append(node('p', 'sp-desc lair-wrap', t(`remote.progress.kind.${input.fail}`)));
    const cause = node('p', waiting ? 'sp-desc lair-wrap lair-remote-form-note' : 'sp-desc lair-wrap lair-remote-form-note is-error', input.cause);
    cause.setAttribute('role', waiting ? 'status' : 'alert');
    box.append(cause);
    const retry = node('button', 'btn btn-ghost', t('remote.progress.retry'));
    retry.type = 'button';
    retry.dataset.role = 'progress-retry';
    retry.addEventListener('click', input.retry);
    const actions = node('div', 'rs-actions');
    actions.append(retry);
    box.append(actions);
  }
  return box;
}
