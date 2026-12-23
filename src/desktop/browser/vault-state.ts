import type { WebContents } from 'electron';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { t } from '../../shared/i18n/desktop-browser';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { PreviewLoginState, PreviewTab } from '../../shared/preview-tab';
import type { LoginCapture } from './login-capture';
import { isPlainHttpOrigin, isStorableOrigin, type Vault, type VaultSaveFailure } from './vault';

/**
 * Login vault state and renderer integration.
 * Centralize tab vault state, renderer notifications, two-factor QR screenshots and save offer failures.
 * Structural types expose only fields read here.
 */

/** Required tab fields. Pass Tab from preview-browser.ts directly. */
export interface VaultStateTab {
  closed: boolean;
  suspended: boolean;
  parked: boolean;
  partition: string;
  view: { webContents: WebContents };
  info: Pick<PreviewTab, 'id'>;
}

export interface VaultStateDeps<T extends VaultStateTab> {
  /** Iterate over tabs from preview-browser.ts without mutating the map. */
  tabs: Pick<Map<string, T>, 'values'>;
  /** Guest windows have no vault access. */
  guest: boolean;
  /** Read current browser disposal state. */
  disposed(): boolean;
  /** Share the last vault state sent per tab to suppress duplicate notifications. */
  loginSent: Map<string, string>;
  loginCapture: Pick<LoginCapture, 'stateOf'>;
  vault: Pick<Vault, 'count' | 'codeCount' | 'profileCount'>;
  send(channel: IpcEventChannel, payload: unknown): void;
  /** URL origin via originOf in preview-browser.ts. */
  originOf(url: string): string;
  withTimeout<V>(work: Promise<V>, label: typeof RT.labelScreenCapture): Promise<V>;
}

export function createVaultState<T extends VaultStateTab>(deps: VaultStateDeps<T>) {
  const { tabs, guest, disposed, loginSent, loginCapture, vault, send, originOf, withTimeout } = deps;

  /**
   * Include save offers and in-memory login counts for candidate origins (top level and eligible child frames in the same session).
   * Count codes and profiles by top origin. login-capture tracks frame origins in memory and signals changes via changed.
   */
  function loginState(tab: T, offersOnly?: boolean): PreviewLoginState {
    const origin = tab.closed || tab.suspended || tab.view.webContents.isDestroyed() ? '' : originOf(tab.view.webContents.getURL());
    const pending = loginCapture.stateOf(tab.info.id);
    // Count codes and profiles in memory without decryption or disk access.
    const storable = !guest && isStorableOrigin(origin);
    const loginOrigins = guest ? [] : [...new Set([...(storable ? [origin] : []), ...pending.origins])].sort();
    const insecureOrigins = loginOrigins.filter(each => isPlainHttpOrigin(each));
    // Skip vault aggregation for remote offersOnly requests and return zero counts.
    return { tabId: tab.info.id, logins: offersOnly ? 0 : loginOrigins.reduce((sum, each) => sum + vault.count(tab.partition, each), 0), codes: storable && !offersOnly ? vault.codeCount(tab.partition, origin) : 0,
      profiles: guest || offersOnly ? 0 : vault.profileCount(tab.partition), loginOrigins, ...(insecureOrigins.length > 0 ? { insecureOrigins } : {}), offer: pending.offer, ...(pending.unavailable ? { unavailable: pending.unavailable } : {}) };
  }
  /** Notify the local renderer only on vault changes. Guest windows have no vault. */
  function sendLogin(tab: T): void {
    if (tab.closed || disposed() || guest) return;
    const state = loginState(tab);
    const key = JSON.stringify(state);
    if (loginSent.get(tab.info.id) === key) return;
    loginSent.set(tab.info.id, key);
    send('lair:browser-login', state);
  }
  function refreshLogins(partition: string): void {
    for (const tab of tabs.values()) if (tab.partition === partition) sendLogin(tab);
  }
  /**
   * Capture the tab directly with capturePage for human-initiated two-factor QR reading.
   * Decode only in the main process and never export the image. Return null for parked, suspended, closed or otherwise invisible tabs.
   */
  async function captureForQr(tab: T): Promise<Electron.NativeImage | null> {
    if (tab.closed || tab.suspended || tab.parked || tab.view.webContents.isDestroyed()) return null;
    // Enforce HTTP(S) here because the renderer does not validate URLs.
    if (!isStorableOrigin(originOf(tab.view.webContents.getURL()))) return null;
    try {
      const image = await withTimeout(tab.view.webContents.capturePage(), RT.labelScreenCapture);
      return image.isEmpty() ? null : image;
    } catch { return null; }
  }

  /** Error text for failed save offer replies. */
  const SAVE_FAILED: Record<'failed' | VaultSaveFailure, () => string> = {
    'no-keyring': () => t('desktopBrowser.vault.saveFailed.no-keyring'), unavailable: () => t('desktopBrowser.vault.saveFailed.unavailable'),
    full: () => t('desktopBrowser.vault.saveFailed.full'), 'too-long': () => t('desktopBrowser.vault.saveFailed.too-long'),
    'bad-origin': () => t('desktopBrowser.vault.saveFailed.bad-origin'), broken: () => t('desktopBrowser.vault.saveFailed.broken'),
    'save-failed': () => t('desktopBrowser.vault.saveFailed.save-failed'), failed: () => t('desktopBrowser.vault.saveFailed.failed'),
  };

  return { loginState, sendLogin, refreshLogins, captureForQr, SAVE_FAILED };
}
