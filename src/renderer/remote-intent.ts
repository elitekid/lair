/**
 * Two setup cards on the first screen for using other devices in settings.
 * To access this computer elsewhere, enable remote access if needed, generate a pairing code and show the existing link, QR and code section.
 * To connect to another computer, open the existing screen for pasting a link or code.
 * Add no requests. remote-settings.ts supplies components and callbacks to avoid circular imports. No local state needs adding to the render key.
 * Read enablement and code from state each time.
 */
import type { RemoteStatus } from '../remote/shared.js';
import type { WizardDeps } from './remote-wizard.js';
import { node } from './util.js';
import { t } from '../shared/i18n/remote.js';

/** Cards use selected wizard components and three callbacks for enabling, generating codes and opening connection setup. */
export interface IntentDeps extends Pick<WizardDeps, 'cvRow' | 'cvSection' | 'cvCard' | 'descText' | 'button' | 'pairPanel' | 'status' | 'busy' | 'locked'> {
  /** Enable remote access via enable. Return true when enabled. */
  prepare(): Promise<boolean>;
  turnOn(): Promise<boolean>;
  /** Generate a connection code via pairing-code. */
  makeCode(): Promise<unknown>;
  /** Open the existing screen for connecting to another computer. */
  openConnect(): void;
}

/** Reuse a valid code when already enabled. */
const hasLiveCode = (value: RemoteStatus): boolean => Boolean(value.pairing) && !value.pairing?.ended;

/** Return true when ready to show an invitation, false on lock or enablement or code generation failure. */
export async function showInvite(d: IntentDeps): Promise<boolean> {
  const value = d.status();
  if (!value || d.locked()) return false;
  if (value.state !== 'on' && !(await d.turnOn())) return false;
  if (!hasLiveCode(d.status() ?? value)) await d.makeCode();
  return true;
}

/** First section contains two cards. Show the existing code section below the host card when a code exists. */
export function intentSection(d: IntentDeps): HTMLElement {
  const value = d.status();
  const hostRows: Node[] = [
    d.cvRow('row-remote-intent-host', t('remote.intent.hostTitle'), [d.descText(t('remote.intent.hostDesc'))],
      d.button(t('remote.intent.hostButton'), () => { void d.prepare(); }, { primary: true, disabled: !value || d.busy() || d.locked(), role: 'intent-host' })),
  ];
  const panel = value && value.state === 'on' ? d.pairPanel(value) : null;
  if (panel) {
    const holder = node('div', 'sp-row');
    holder.id = 'row-remote-intent-invite';
    holder.append(panel);
    hostRows.push(holder);
  }
  const connect = d.cvRow('row-remote-intent-connect', t('remote.intent.connectTitle'), [d.descText(t('remote.intent.connectDesc'))],
    d.button(t('remote.intent.connectButton'), () => d.openConnect(), { role: 'intent-connect' }));
  return d.cvSection('cv-h-remote-intent', t('remote.intent.title'), d.cvCard(...hostRows), d.cvCard(connect));
}
