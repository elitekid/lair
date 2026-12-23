// Phone and tablet remote screens (PATHS.screen) share the desktop viewer's video handler, openScreenViewer in runtime.ts.
// Handle access checks for phone authentication and close refused connections after upgrade.
import type { WebSocket } from 'ws';
import { wire, wireKo, type WireText } from '../shared/i18n/wire';
import { REMOTE_SCREEN_CLOSE, type ReasonCode, type RemoteScreenServerMessage } from './phone-contract';
import type { DeviceRecord } from './registry';

export interface PhoneScreenRefusal { reason: ReasonCode; i18n: WireText }
type ScreenDevice = Pick<DeviceRecord, 'kind' | 'permission'>;

/** Return null to allow viewing. Require full access and enabled settings as on desktop, and reject headless servers. */
export function phoneScreenRefusal(device: Pick<ScreenDevice, 'permission'>, screenOn: boolean, supported: boolean): PhoneScreenRefusal | null {
  if (device.permission !== 'full') return { reason: 'view-only', i18n: wire('wireDoor.refuse.screenViewOnly') };
  if (!supported) return { reason: 'feature-off', i18n: wire('wireDoor.refuse.unsupported') };
  if (!screenOn) return { reason: 'screen-off', i18n: wire('wireDoor.refuse.screenOffSettings') };
  return null;
}

/** After WebSocket upgrade, send one localized notice and close with the contract's refused status and reason code. */
export function closeRefusedPhoneScreen(socket: WebSocket, refusal: PhoneScreenRefusal): void {
  const notice: RemoteScreenServerMessage = { t: 'notice', message: wireKo(refusal.i18n), i18n: refusal.i18n };
  try {
    socket.send(JSON.stringify(notice));
    socket.close(REMOTE_SCREEN_CLOSE.refused, refusal.reason);
  } catch { /* Already disconnected. */ }
}
