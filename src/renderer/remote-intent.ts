/** First connection actions share the nearby computers card. Invitations appear in step three. */
import type { RemoteStatus } from '../remote/shared.js';
import type { WizardDeps } from './remote-wizard.js';
import { node } from './util.js';
import { t } from '../shared/i18n/remote.js';

export interface IntentDeps extends Pick<WizardDeps, 'cvRow' | 'button' | 'status' | 'busy' | 'locked'> {
  prepare(): Promise<void>;
  turnOn(): Promise<boolean>;
  /** Generate a connection code via pairing-code. */
  makeCode(preferredAddress?: string): Promise<unknown>;
  /** Open the existing screen for connecting to another computer. */
  openConnect(): void;
}

/** Reuse a valid code when already enabled. */
const hasLiveCode = (value: RemoteStatus): boolean => Boolean(value.pairing) && !value.pairing?.ended;

/** Return true when ready to show an invitation, false on lock or enablement or code generation failure. */
export async function showInvite(d: IntentDeps, preferredAddress?: string): Promise<boolean> {
  const value = d.status();
  if (!value || d.locked()) return false;
  if (value.state !== 'on' && !(await d.turnOn())) return false;
  if (preferredAddress || !hasLiveCode(d.status() ?? value)) {
    if (!(await d.makeCode(preferredAddress))) return false;
  }
  const after = d.status();
  return !!after && hasLiveCode(after);
}

export function intentRows(d: IntentDeps): HTMLElement[] {
  const title = node('div', 'rs-intent-title', t('remote.intent.title'));
  title.id = 'cv-h-remote-intent';
  return [
    title,
    d.cvRow('row-remote-intent-host', t('remote.intent.hostTitle'), [],
      d.button(t('remote.intent.hostButton'), () => { void d.prepare(); }, { primary: true, disabled: !d.status() || d.busy() || d.locked(), role: 'intent-host' })),
    d.cvRow('row-remote-intent-connect', t('remote.intent.connectTitle'), [],
      d.button(t('remote.intent.connectButton'), () => d.openConnect(), { role: 'intent-connect' })),
  ];
}
