/** Toggle web notifications per browser via localStorage independently of host OS settings. */
import type { AttentionEvent } from '../shared/contracts.js';
import { t as mt } from '../shared/i18n/work-misc.js';

const STORE_KEY = 'lair-web-notify';

export const isWebClient = (): boolean => window.lair?.appInfo.version === 'web';

export function webNotifyOn(): boolean {
  try { return localStorage.getItem(STORE_KEY) === '1'; } catch { return false; }
}

export function webNotifyPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** Request browser notification permission on enablement. If denied leave off and return the reason. */
export async function setWebNotify(on: boolean): Promise<{ on: boolean; problem?: string }> {
  if (!on) { try { localStorage.removeItem(STORE_KEY); } catch { /* Browser blocks storage */ } return { on: false }; }
  if (typeof Notification === 'undefined') return { on: false, problem: mt('workMisc.web.unsupported') };
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  if (permission !== 'granted') return { on: false, problem: mt('workMisc.web.blocked') };
  try { localStorage.setItem(STORE_KEY, '1'); } catch { return { on: false, problem: mt('workMisc.web.saveFailed') }; }
  return { on: true };
}

/** When the tab is hidden show one item requiring attention via browser notification. Click to open that conversation. Return true if shown. */
export function notifyBrowser(event: AttentionEvent, open: () => void): boolean {
  if (!isWebClient() || !webNotifyOn() || webNotifyPermission() !== 'granted' || !document.hidden) return false;
  try {
    const note = new Notification(event.title || mt('workMisc.state.chat'), { body: event.body, icon: '/lair/web/icons/apple-touch-icon.png', badge: '/lair/web/icons/notification-badge.png', tag: `lair-${event.sessionId || 'schedule:' + event.scheduleId}` });
    note.onclick = () => { window.focus(); note.close(); open(); };
    return true;
  } catch { return false; }
}
