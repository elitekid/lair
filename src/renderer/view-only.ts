// Central read-only check shared by rendering, input handling and mutation calls.
// Identify local hosts by runtime mode and always allow them. Browser and installed remote guests require a connected session with confirmed full permission.
import type { RemoteConnection } from '../remote/shared.js';
import { t as attentionText } from '../shared/i18n/attention.js';
import { elementHooks } from './element-hooks.js';

export type GuestGate = Pick<RemoteConnection, 'permission' | 'phase'>;

/**
 * Pure function shared by the web bridge and UI to check whether a remote guest can modify the host.
 * Deny access before handshake when permission is missing and during reconnection.
 */
export function guestMayChange(state: GuestGate | null | undefined): boolean {
  return state?.permission === 'full' && state.phase === 'connected';
}

/**
 * Localized restriction reason or empty text when allowed. Resolve t() at call time since the web bridge imports before window globals are ready.
 * Set input true for composer, dictation or voice to append a draft retention message. Use false for other actions.
 */
export function guestBlockReason(state: GuestGate | null | undefined, input = false): string {
  if (guestMayChange(state)) return '';
  if (state?.phase === 'revoked') return attentionText(input ? 'attention.guest.revoked' : 'attention.guest.revokedAction');
  if (!state || !state.permission) return attentionText(input ? 'attention.guest.checking' : 'attention.guest.checkingAction');
  if (state.phase !== 'connected') return attentionText(input ? 'attention.guest.disconnected' : 'attention.guest.disconnectedAction');
  return attentionText(input ? 'attention.guest.viewOnly' : 'attention.guest.viewOnlyAction');
}

let connection: RemoteConnection | null = null;
const listeners = new Set<(open: boolean) => void>();

const remoteWindow = () => window.lair?.remote.mode === 'remote';

/** Whether this view is a browser or installed remote guest. False locally. */
export function remoteGuestWindow(): boolean { return remoteWindow(); }

/** Whether a remote guest is connected to its host (phase connected). Local hosts always count as connected for the status bar. */
export function guestConnected(): boolean { return !remoteWindow() || connection?.phase === 'connected'; }

/**
 * Require both connection and permission from the current handshake. On disconnect main clears permission before changing phase,
 * so treat that interval and reconnection before handshake as disconnected.
 */
export function guestLinked(): boolean { return guestConnected() && (!remoteWindow() || Boolean(connection?.permission)); }

/** Whether input and host changes are currently allowed. Always true locally. */
export function inputOpen(): boolean {
  return !remoteWindow() || guestMayChange(connection);
}

/** Current restriction reason. Set input true for composer, dictation or voice to append a draft retention message and false otherwise. */
export function inputBlockReason(input = false): string {
  return remoteWindow() ? guestBlockReason(connection, input) : '';
}

/** Notify on access changes. Call the returned function to unsubscribe. */
export function onInputOpenChange(listener: (open: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const elementOpenHooks = elementHooks();
let elementOpenHooked = false;

/** Bind input availability updates to the element's lifetime. */
export function onInputOpenChangeFor(element: Element, hook: () => void): void {
  if (!remoteWindow()) return;
  elementOpenHooks.add(element, hook);
  if (elementOpenHooked) return;
  elementOpenHooked = true;
  listeners.add(() => elementOpenHooks.run());
}


function accept(next: RemoteConnection) {
  const before = inputOpen();
  const reasonBefore = inputBlockReason();
  connection = next;
  const after = inputOpen();
  // Notify even when only the restriction reason changes from pending to read-only so initial guidance renders.
  if (before !== after || reasonBefore !== inputBlockReason()) for (const listener of listeners) listener(after);
}

/** Subscribe once to connection state for remote guests. Do nothing locally. */
let wired = false;
export function wireViewOnly() {
  if (wired || !remoteWindow()) return;
  wired = true;
  window.lair.remote.onConnection(accept);
  // Installed guests miss pre-subscription state, so query it explicitly. Ignore unsupported web requests. If main cannot respond yet
  // and returns nothing or fails, retry several times until initial status arrives to prevent full-access input remaining disabled.
  const ask = (left: number) => {
    if (connection || left <= 0) return;
    void window.lair.remote.guest({ kind: 'state' }).then(state => {
      const value = state as RemoteConnection | null;
      if (value && typeof value.phase === 'string') { if (!connection) accept(value); return; }
      setTimeout(() => ask(left - 1), 1000);
    }, () => { setTimeout(() => ask(left - 1), 1000); });
  };
  ask(10);
}
