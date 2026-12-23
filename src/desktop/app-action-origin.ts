import type { SentFrom, SentFromRoot } from '../shared/contracts';
import type { Origin } from '../host/request-gate';
import { wire, wireLocal, type WireText } from '../shared/i18n/wire';
import type { BoardBrowserShot, BoardShotSink } from './preview-browser';
import type { createDoorEpochs } from './remote-door';
import type { RemoteHost } from './remote-host';
import type { PageContext } from './targets/window-registry';

const WINDOW_ORIGIN: Origin = { kind: 'window' };

/**
 * Window IPC lair:request identifies the local window and sending page, matching remote pageId.
 * The gateway remembers that page for the conversation's AI screen commands. Unregistered senders omit the ID and use the front window.
 */
export function windowOrigin(page: Pick<PageContext, 'pageId'> | null): Origin {
  return page ? { kind: 'window', pageId: page.pageId } : WINDOW_ORIGIN;
}

interface OriginDeps {
  /** Read only live remote credentials and the gateway instance ID. */
  doorEpochs: Pick<ReturnType<typeof createDoorEpochs>, 'state' | 'instanceId'>;
  /** Look up the current remote status lazily. It may be undefined. */
  remoteHost(): Pick<RemoteHost, 'status'> | undefined;
}

/**
 * Resolve an app action's root sender to its current origin.
 * Recheck remote permissions against the registry and live gateway credentials instead of trusting the call.
 * Return a refusal reason if the gateway is off or the device is missing, revoked or view-only.
 */
export function createAppActionOrigin(deps: OriginDeps): (root: SentFromRoot, callId: string) => Origin | { refused: string; refusedI18n: WireText } {
  const { doorEpochs } = deps;
  return (root, callId) => {
    if (root.via === 'local') return WINDOW_ORIGIN;
    const remoteHost = deps.remoteHost();
    const state = doorEpochs.state();
    const live = state?.deviceAuth.get(root.deviceId);
    const device = remoteHost?.status.devices.find(item => item.deviceId === root.deviceId);
    const notConnected = { refused: /* i18n-keep: Model-only AI app action result. Localization by instruction language is pending. */ '요청을 보낸 원격 기기가 지금 연결되어 있지 않습니다.', refusedI18n: wire('wireDoor.appAction.originNotConnected') };
    if (remoteHost?.status.state !== 'on' || !state || !device || device.revokedAt) return notConnected;
    if (live?.revokedAt) return notConnected;
    // Treat browser devices without live credentials as disconnected.
    if (!live && device.webCredential) return notConnected;
    // Wait for the first credential table after startup. An empty key context would fail gateway validation once it arrives.
    if (!live && state.lastAuthRevision === 0) return notConnected;
    if (device.permission !== 'full' || (live && live.permission !== 'full')) return { refused: /* i18n-keep: Model-only AI app action result. Localization by instruction language is pending. */ '보기만 할 수 있는 기기라 앱 동작을 쓸 수 없습니다.', refusedI18n: wire('wireDoor.appAction.originViewOnly') };
    // The gateway refreshes all credentials on registration, key, permission or revocation changes. Only missing entries leave keyHash empty, disabling remote pick evidence (picked).
    const ctx = live
      ? { registryEpoch: live.registryEpoch, deviceId: live.deviceId, keyHash: live.keyHash, permission: live.permission, ...(live.webCredential ? { webTrusted: true } : {}) }
      : { registryEpoch: state.registryEpoch, deviceId: device.deviceId, keyHash: '', permission: device.permission };
    // AI app actions run with local privileges and can see temporary chats. The gateway handles phone requests separately.
    return {
      kind: 'remote', deviceId: device.deviceId, deviceName: device.name, permission: 'full', deviceKind: device.kind, tempVisible: true,
      ctx,
      doorInstanceId: doorEpochs.instanceId(), requestId: callId, accept: () => undefined,
    };
  };
}

interface BoardShotDeps {
  /** Apply the app action origin check. Only registered remote devices with full access may modify board images. */
  resolveOrigin(root: SentFromRoot, callId: string): Origin | { refused: string; refusedI18n?: WireText };
  /** Save only the board registration result. */
  save(origin: Origin, boardId: string, shot: BoardBrowserShot): Promise<{ cardId: string }>;
}

/** Include both languages so the browser tool can match the conversation. Preserve the original message without a key. */
const refusedText = (i18n: WireText | undefined, fallback: string): { refused: { ko: string; en: string } } =>
  ({ refused: { ko: wireLocal(i18n, fallback, 'ko'), en: wireLocal(i18n, fallback, 'en') } });

/**
 * Save an AI browser_screenshot to boardId. Recheck remote sender (sentFrom) permissions immediately before saving.
 * Skip unknown senders. Return refusal text in refused instead of throwing.
 */
export function createAgentBoardShot(deps: BoardShotDeps): BoardShotSink {
  return async (boardId, shot, sentFrom: SentFrom | undefined, callId) => {
    if (!sentFrom) return refusedText(wire('wireDoor.appAction.boardShotNoSender'), '');
    const origin = deps.resolveOrigin(sentFrom.via === 'ai' ? sentFrom.root : sentFrom, callId);
    // Remote images use uploads and have no regular channel entry. Check write access through the origin above.
    if ('refused' in origin) return refusedText(origin.refusedI18n, origin.refused);
    return deps.save(origin, boardId, shot);
  };
}
