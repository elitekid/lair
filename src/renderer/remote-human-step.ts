/**
 * Guidance for steps requiring user action outside the app.
 * Embed in the step description with an action line, numbered steps, rationale, automatic continuation notice and buttons.
 * SSH sharing setup, Cloudflare login and Tailscale approval share text and button inputs. Keep no state or listeners.
 */
import { node } from './util.js';
import { t } from '../shared/i18n/remote.js';

export interface HumanStepButton {
  label: string;
  onClick: () => void;
  /** Primary button, typically one. Defaults to secondary. */
  primary?: boolean;
  disabled?: boolean;
  /** data-role for testing and accessibility */
  role?: string;
}

export interface HumanStepText {
  /** Single action line prefixed with the current task label */
  now: string;
  /** Optional numbered steps */
  steps?: readonly string[];
  /** Reason prefixed with the rationale label */
  why?: string;
  /** Explain that the app detects completion and continues automatically */
  auto?: string;
}

/** Single blue-bordered box with optional row ID attached. */
export function humanStepBox(text: HumanStepText, buttons: readonly HumanStepButton[] = [], id?: string): HTMLElement {
  const box = node('div', 'rs-human');
  if (id) box.id = id;
  box.setAttribute('role', 'group');
  box.append(node('p', 'rs-human-now', t('remote.human.now', { text: text.now })));
  if (text.steps?.length) {
    const list = node('ol', 'rs-human-list');
    for (const step of text.steps) list.append(node('li', '', step));
    box.append(list);
  }
  if (text.why) box.append(node('p', 'rs-human-why', t('remote.human.why', { text: text.why })));
  if (text.auto) box.append(node('p', 'rs-human-auto', text.auto));
  if (buttons.length) {
    const actions = node('div', 'rs-actions rs-wiz-actions rs-human-actions');
    for (const spec of buttons) {
      const button = node('button', `btn ${spec.primary ? 'btn-primary' : 'btn-ghost'}`, spec.label);
      button.type = 'button';
      button.disabled = Boolean(spec.disabled);
      if (spec.role) button.dataset.role = spec.role;
      button.addEventListener('click', spec.onClick);
      actions.append(button);
    }
    box.append(actions);
  }
  return box;
}
