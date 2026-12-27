// Identify the Windows notification sender by app name and icon.
// For non-MSIX apps, Electron 44 creates <product name>.lnk with an AUMID in the Start menu Programs root on first notification.
// Read ProductName from executable version info. Packaging sets it to Lair via scripts/set-windows-exe-icon.mjs.
// Older builds used ProductName "Electron". At startup packaged builds remove only their own leftover Programs\Electron.lnk.
// Windows drops notifications immediately after a shortcut first receives an AUMID. Prepare the shortcut at startup before the first notification.
// Fix the toast activation CLSID so Electron avoids generating a new one and rewriting the shortcut on every run.
import { app, Notification, shell } from 'electron';
import { existsSync } from 'node:fs';
import { access, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import identity from '../shared/app-identity.json';

/** Call before creating windows. Has no effect outside Windows. */
export function setupWindowsAppIdentity(): void {
  if (process.platform !== 'win32') return;
  // Use the development executable path to prevent development shortcuts from overwriting the installed Lair.lnk AUMID.
  app.setAppUserModelId(app.isPackaged ? identity.appId : process.execPath);
  if (!app.isPackaged) return;
  app.setToastActivatorCLSID(identity.toastActivatorClsid);
  void app.whenReady().then(() => {
    void ensureStartMenuShortcut();
    // The UI loads in a WebContentsView while the frame's webContents stays empty. Run once on the first webContents to finish loading and unsubscribe.
    let done = false;
    const watch = (_event: unknown, contents: Electron.WebContents): void => {
      if (done) return;
      contents.once('did-finish-load', () => {
        if (done) return;
        done = true;
        app.removeListener('web-contents-created', watch);
        void removeStaleElectronShortcut();
      });
    };
    app.on('web-contents-created', watch);
  }).catch(error => console.warn('옛 Electron 바로 가기를 확인하지 못했어', error));
}

let ownedElsewhere: boolean | undefined;

/**
 * True for a packaged copy that is not installed while the Start menu Lair.lnk points to an installed Lair.
 * Electron's Windows notification presenter rewrites that shortcut and the toast activator's LocalServer32 to the running executable,
 * so such a copy must never create it. A ZIP-only copy with no installed Lair keeps its notifications.
 */
export function notificationsOwnedElsewhere(): boolean {
  return ownedElsewhere ??= findInstalledOwner();
}

/** Use instead of Notification.isSupported, which already creates the presenter. */
export function notificationsSupported(): boolean {
  return !notificationsOwnedElsewhere() && Notification.isSupported();
}

function findInstalledOwner(): boolean {
  if (process.platform !== 'win32' || !app.isPackaged || isInstalled(process.execPath)) return false;
  try { return isInstalled(shell.readShortcutLink(startMenuLink()).target); } catch { return false; }
}

/** Installed builds are $INSTDIR\app\Lair.exe with Uninstall.exe in the parent. */
function isInstalled(executable: string): boolean {
  return existsSync(join(dirname(executable), '..', 'Uninstall.exe'));
}

function startMenuLink(): string {
  return join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Lair.lnk');
}

/**
 * Set Start menu Programs\Lair.lnk to this executable, AUMID and CLSID. Preserve working shortcuts pointing to other Lair installations.
 * Update only installed builds. A shortcut to an extracted copy would break on deletion.
 */
async function ensureStartMenuShortcut(): Promise<void> {
  try {
    if (!isInstalled(process.execPath)) return;
    const link = startMenuLink();
    const wanted = { target: process.execPath, appUserModelId: identity.appId, toastActivatorClsid: identity.toastActivatorClsid };
    let exists = true;
    try { await access(link); } catch { exists = false; }
    if (!exists) { shell.writeShortcutLink(link, 'create', { ...wanted, icon: process.execPath, iconIndex: 0 }); return; }
    const now = shell.readShortcutLink(link);
    const mine = now.target.toLowerCase() === process.execPath.toLowerCase();
    if (!mine) {
      try { await access(now.target); return; } catch { /* Redirect stale shortcuts with missing targets to this executable. */ }
      shell.writeShortcutLink(link, 'replace', { ...wanted, icon: process.execPath, iconIndex: 0 });
      return;
    }
    if (now.appUserModelId !== wanted.appUserModelId || (now.toastActivatorClsid ?? '').toLowerCase() !== wanted.toastActivatorClsid.toLowerCase()) {
      shell.writeShortcutLink(link, 'update', wanted);
    }
  } catch (error) {
    console.warn('시작 메뉴 바로 가기를 맞추지 못했어', error);
  }
}

/** Remove only legacy Electron.lnk shortcuts targeting this executable. Preserve other Electron apps' shortcuts. */
async function removeStaleElectronShortcut(): Promise<void> {
  try {
    const link = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Electron.lnk');
    try {
      await access(link);
    } catch {
      return;
    }
    const { target } = shell.readShortcutLink(link);
    if (target.toLowerCase() !== process.execPath.toLowerCase()) return;
    await unlink(link);
  } catch (error) {
    console.warn('옛 Electron 바로 가기를 치우지 못했어', error);
  }
}
