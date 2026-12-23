// Provide transfer actions for notepad and capture board context menus.
// Local windows offer sending to another computer. Remote windows offer importing to this computer. Omit on web workspaces and phones lacking transfer dialog IPC.
// Keep transferMenuGroup synchronous and lightweight. Read only peers cached by refreshTransferPeers on panel open, without IPC or awaiting.
import type { TransferPeer, TransferSelection } from '../shared/requests/transfer.js';
import { t } from '../shared/i18n/transfer.js';
import type { MenuGroup } from './context-menu.js';
import { openTransferPreview, transferBridge } from './transfer-preview.js';
import { isWebClient } from './web-notify.js';

/** Cached peers. Null means pending. Keep the action enabled since the dialog checks again on open. */
let peers: TransferPeer[] | null = null;
let seq = 0;
/** Last peer request time. Sidebar and file tree folder menus lack a panel, so trigger a refresh there if stale. */
let peersAt = 0;
const PEERS_STALE_MS = 30_000;

/** Check for a remote desktop guest window. Web is filtered separately and ignores this flag. */
const connectedWindow = (): boolean => window.lair?.remote.mode === 'remote';

/** Offer transfers only in non-web desktop windows with transfer dialog IPC. */
export function transferAvailable(): boolean {
  return !isWebClient() && transferBridge() !== null;
}

/** Prefetch peers on panel open. Preserve previous values on failure. */
export function refreshTransferPeers(): void {
  const bridge = transferBridge();
  if (!bridge || isWebClient()) return;
  const id = ++seq;
  peersAt = Date.now();
  void Promise.resolve().then(() => bridge.transferPeers()).then(list => { if (id === seq) { peers = list; for (const listener of [...peerListeners]) listener(); } }, () => { /* Keep the previous list. */ });
}

/** Notify after peer cache changes so existing buttons such as card header actions can update only disabled state. Return an unsubscribe function. */
const peerListeners = new Set<() => void>();
export function onTransferPeersChanged(listener: () => void): () => void {
  peerListeners.add(listener);
  return () => { peerListeners.delete(listener); };
}

/**
 * Offer sending a project folder to another computer only in local windows with at least one previously contacted peer in the cache.
 * Omit in remote windows and clients lacking destination and progress IPC (web, phones, older desktops). Read cached peers synchronously without waiting for IPC.
 */
export function transferFolderMenuGroup(path: string): MenuGroup {
  if (!transferAvailable() || connectedWindow()) return [];
  const bridge = window.lair;
  if (!bridge?.transferRetarget || !bridge.onTransferProgress) return [];
  if (Date.now() - peersAt > PEERS_STALE_MS) refreshTransferPeers();
  if (!peers?.length) return [];
  const why = peers.some(peer => peer.supported) ? undefined : t(peers.some(peer => peer.online) ? 'transfer.menu.outdated' : 'transfer.menu.offline');
  return [{
    label: t('transfer.menu.send'),
    icon: 'paper-plane-tilt',
    disabled: why,
    run: () => openTransferPreview({ direction: 'send', selection: { kind: 'folder', path, git: true } }),
  }];
}

/** Return a single-action group or an empty group where unsupported. scopeChoice enables scope selection when opened from a note row. */
export function transferMenuGroup(request: { selection: TransferSelection; scopeChoice?: boolean; blocked?: string; hasChildren?: () => boolean }): MenuGroup {
  if (!transferAvailable()) return [];
  // Remote windows list the peer's items, so selection IDs already identify remote notes, boards and chats. Use the same import flow for chats.
  const direction = connectedWindow() ? 'import' as const : 'send' as const;
  // Disable for an empty peer cache. If none are connected, explain how to connect. If all connected peers are outdated, explain the upgrade requirement.
  const why = request.blocked ?? (peers === null ? undefined
    : !peers.length ? t('transfer.menu.noPeer')
      : peers.some(peer => peer.supported && peer.kinds.includes(request.selection.kind)) ? undefined : t(peers.some(peer => peer.online) ? 'transfer.menu.outdated' : 'transfer.menu.offline'));
  return [{
    label: t(direction === 'send' ? 'transfer.menu.send' : 'transfer.menu.import'),
    icon: direction === 'send' ? 'paper-plane-tilt' : 'download-simple',
    disabled: why,
    run: () => openTransferPreview({ direction, selection: request.selection, scopeChoice: request.scopeChoice, hasChildren: request.hasChildren?.() }),
  }];
}
