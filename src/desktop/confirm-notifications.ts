// Confirmation notification when enabling notifications.
import { Notification } from 'electron';
import { t } from '../shared/i18n/desktop';
import { notificationIconPath } from './app-icon';

/**
 * Return empty on display or no response within 3 s. Return the reason on OS rejection.
 * macOS rejects notifications from unsigned development builds without a permission prompt (UNErrorDomain 1).
 */
export function confirmNotifications(): Promise<string> {
  if (!Notification.isSupported()) return Promise.resolve(t('desktop.notify.unsupported'));
  return new Promise(resolve => {
    const notifyIcon = notificationIconPath();
    const notification = new Notification({ title: t('desktop.notify.testTitle'), body: t('desktop.notify.testBody'), ...(notifyIcon ? { icon: notifyIcon } : {}) });
    const timer = setTimeout(() => resolve(''), 3000);
    notification.once('show', () => { clearTimeout(timer); resolve(''); });
    notification.once('failed', (_event, error) => {
      clearTimeout(timer);
      resolve(process.platform === 'darwin'
        ? t('desktop.notify.macDenied', { error: String(error) })
        : t('desktop.notify.osDenied', { error: String(error) }));
    });
    notification.show();
  });
}
