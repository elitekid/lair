// Show only a status icon for resolved approvals (allowed, denied or expired) in the card header, then append scope and source text (rest) unchanged.
// Put the icon's status in aria-label and title. The caller renders pending and responding states as plain text.
import type { Approval } from '../shared/contracts.js';
import { icon } from './icon-render.js';
import { node } from './util.js';

const RESULT_ICON = { accepted: 'check-circle', declined: 'x-circle', expired: 'clock' } as const;

/** label describes status for screen readers and tooltips. rest contains scope and source or an empty string. */
export function approvalStatusEl(status: Approval['status'], label: string, rest: string): HTMLElement {
  const state = node('span', 'lair-approval-status');
  state.setAttribute('role', 'status');
  if (status === 'pending') { state.textContent = rest ? `${label} · ${rest}` : label; return state; }
  const mark = node('span', `lair-approval-result is-${status}`);
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', label);
  mark.title = label;
  mark.innerHTML = icon(RESULT_ICON[status], 16);
  state.append(mark);
  if (rest) state.append(node('span', 'lair-approval-result-rest', `· ${rest}`));
  return state;
}
