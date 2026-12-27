// OS notifications for items requiring attention.
import { BrowserWindow, Notification } from 'electron';
import type { AttentionEvent, AttentionTarget } from '../shared/contracts';
import { wireLocal } from '../shared/i18n/wire';
import type { Send } from './targets/send';
import type { WindowRegistry } from './targets/window-registry';
import { testHidden } from './test-hidden';
import { notificationsSupported } from './windows-app-id';

export interface OsAttentionDeps {
  registry: Pick<WindowRegistry, 'lastFocused' | 'byWindow'>;
  send: Pick<Send, 'toOwner'>;
  /** Open a work window for 'local' or a host ID, connecting first for remote targets. Throw on failure. */
  openTargetWindow(targetId: string): Promise<void>;
  /** Prevent notification clicks from creating windows during or after shutdown. */
  unavailable(): boolean;
  notificationIconPath(): string | undefined;
  reportError(kind: string, message: string): void;
}

export function createOsAttention(deps: OsAttentionDeps) {
  // Retain one notification per target and session or schedule ID to receive click events.
  const shownNotifications = new Map<string, { notification: Notification; rank: number; targetId: string; scope: string }>();

  /** On click, navigate in the target's last focused window or open a new one. Preserve the current window's computer. */
  async function open(targetId: string, target: AttentionTarget): Promise<void> {
    if (deps.unavailable()) return;
    let page = deps.registry.lastFocused(targetId);
    if (page) {
      const window = page.window;
      if (!testHidden()) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      }
    } else {
      try { await deps.openTargetWindow(targetId); }
      catch (error) { deps.reportError('os-notification', `open target window failed: ${error instanceof Error ? error.message : String(error)}`); return; }
      if (deps.unavailable()) return;
      page = deps.registry.lastFocused(targetId);
    }
    if (!page) return;
    const found = page;
    const send = (): void => { deps.send.toOwner(found.ctx, 'lair:open-target', target); };
    if (found.contents.isLoading()) found.contents.once('did-finish-load', send);
    else send();
  }

  /** Keep more urgent alerts for the same target and session. Use ATTENTION_RANK from main.ts. */
  function show(event: AttentionEvent, rank: number, targetId: string = 'local'): void {
    // Omit completion alerts for turns the user did not send. Keep list and badge entries.
    if (event.auto) return;
    if (!notificationsSupported()) return;
    // Scheduled items lack sessions. Prefix schedule IDs with target IDs to prevent cross-computer collisions.
    const scope = event.sessionId || `schedule:${event.scheduleId ?? ''}`;
    const groupKey = `${targetId}:${scope}`;
    const current = shownNotifications.get(groupKey);
    if (current && current.rank < rank) return;
    current?.notification.close();
    const notifyIcon = deps.notificationIconPath();
    // When titleI18n exists, title by status and show only content in the body. Otherwise preserve legacy title and body keys.
    const title = event.titleI18n ? wireLocal(event.titleI18n, event.title || 'Lair') : event.title || 'Lair';
    const body = event.titleI18n ? wireLocal(event.detailI18n, wireLocal(event.bodyI18n, event.body)) : wireLocal(event.bodyI18n, event.body);
    const notification = new Notification({ title, body: body.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), ...(notifyIcon ? { icon: notifyIcon } : {}) });
    const target: AttentionTarget = { sessionId: event.sessionId, kind: event.kind, turnId: event.turnId, queueItemId: event.queueItemId, approvalId: event.approvalId,
      delegationId: event.delegationId, ...(event.scheduleId ? { scheduleId: event.scheduleId } : {}) };
    notification.on('click', () => {
      if (shownNotifications.get(groupKey)?.notification === notification) shownNotifications.delete(groupKey);
      void open(targetId, target);
    });
    notification.on('close', () => {
      if (shownNotifications.get(groupKey)?.notification === notification) shownNotifications.delete(groupKey);
    });
    notification.on('failed', (_event, error) => {
      if (shownNotifications.get(groupKey)?.notification === notification) shownNotifications.delete(groupKey);
      deps.reportError('os-notification', `notification failed: ${String(error)}`);
    });
    shownNotifications.set(groupKey, { notification, rank, targetId, scope });
    notification.show();
  }

  /**
   * Mark the focused target as seen, optionally limited to sessionId. Notification Center may omit close events, so raise rank to allow replacement.
   * Preserve other targets and retain references for click events.
   */
  function markSeen(targetId: string, sessionId?: string): void {
    for (const entry of shownNotifications.values()) {
      if (entry.targetId === targetId && (sessionId === undefined || entry.scope === sessionId)) entry.rank = Number.POSITIVE_INFINITY;
    }
  }

  /** On work window focus, mark only that target's alerts seen. Ignore other windows. */
  function markFrontSeen(): void {
    const focused = BrowserWindow.getFocusedWindow();
    const page = focused ? deps.registry.byWindow(focused) : null;
    if (page) markSeen(page.ctx.targetId);
  }

  return { show, markSeen, markFrontSeen };
}
