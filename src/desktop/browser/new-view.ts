import { WebContentsView } from 'electron';
import { followLoginUserAgent } from './login-user-agent';
import { keepSessionCookies } from './session-cookies';

/**
 * Round the web view corners to 5 px because the view sits 3 px inside an 8 px stage radius.
 * Disable focusOnNavigation because Chromium otherwise focuses every committed navigation, including hidden tabs opened or navigated by AI in other conversations.
 * This steals input focus on macOS, Windows and Linux. Like Chrome, openTyped focuses the page only after manual address entry.
 */
export function newView(partition: string, adopt?: Electron.WebContents): WebContentsView {
  const view = new WebContentsView(adopt ? { webContents: adopt } : { webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    backgroundThrottling: false, spellcheck: false, focusOnNavigation: false, disableHtmlFullscreenWindowResize: true } });
  keepSessionCookies(view.webContents.session);
  followLoginUserAgent(view.webContents, Boolean(adopt));
  view.setBorderRadius(5);
  return view;
}

/** Set focus only for addresses typed in this window. Remote and AI navigation preserve local focus. */
export function openTyped(contents: Electron.WebContents, url: string, focus: boolean): void {
  contents.loadURL(url).catch(() => undefined);
  if (focus) contents.focus();
}
