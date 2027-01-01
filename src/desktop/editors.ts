// Discover installed external editors for selection and pass line numbers where supported.
// Always offer the default app and Finder or Explorer. HTML also supports a runtime-only default browser ID omitted from the list.
import { execFile, spawn } from 'node:child_process';
import { processes } from '../backend/process-native';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, shell } from 'electron';
import type { ExternalEditor } from '../shared/contracts.js';
import { BROWSER_EDITOR_ID, CHOOSE_EDITOR_ID, HTML_FILE_PATTERN } from '../shared/external-open';
import { t } from '../shared/i18n/desktop';


function editorPlan(selected = '', target = '', line?: number) {
  return processes().desktopEditors({
    platform: process.platform, home: homedir(), local: process.env.LOCALAPPDATA ?? '',
    hasPrograms: process.env.ProgramFiles !== undefined, programs: process.env.ProgramFiles ?? '', path: process.env.PATH ?? '',
    selected, target, line: typeof line === 'number' ? String(line) : '',
  });
}

/** Display list with the default app and Finder or Explorer last. */
export function listEditors(): ExternalEditor[] {
  return [...editorPlan().editors,
    { id: 'default', name: t('desktop.editor.default'), line: false },
    { id: 'reveal', name: process.platform === 'darwin' ? t('desktop.editor.revealMac') : process.platform === 'win32' ? t('desktop.editor.revealWin') : t('desktop.editor.revealOther'), line: false }];
}

function launch(file: string, args: string[], opts: { windowsHide?: boolean; verbatim?: boolean } = {}): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: Boolean(opts.windowsHide),
      windowsVerbatimArguments: Boolean(opts.verbatim),
    });
    child.once('error', rejectPromise);
    child.once('spawn', () => { child.unref(); resolvePromise(); });
  });
}

/**
 * Open HTML in the local default browser. shell.openPath may select an editor for .html, so resolve the HTTPS handler.
 * Exclude it from listEditors to keep it out of settings, AI editor defaults and folder sheets.
 */
async function openInBrowser(abs: string): Promise<void> {
  // Await open, which exits immediately after handoff independently of the browser process.
  const runToExit = (file: string, args: string[]): Promise<void> => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, args, { stdio: 'ignore', shell: false });
    child.once('error', rejectPromise);
    child.once('close', code => { if (code === 0) resolvePromise(); else rejectPromise(new Error(`${file} exited with ${code}`)); });
  });
  if (!HTML_FILE_PATTERN.test(abs)) throw new Error(t('desktop.editor.browserHtmlOnly'));
  const url = pathToFileURL(abs).href;
  if (process.platform !== 'linux') {
    const info = await app.getApplicationInfoForProtocol('https://').catch(() => null);
    const path = info?.path;
    if (path) {
      try {
        if (process.platform === 'darwin') await runToExit('/usr/bin/open', ['-a', path, abs]);
        else if (process.platform === 'win32') await launch(path, [url]);
        else throw new Error('unsupported platform');
        return;
      } catch { /* Use the fallback below. */ }
    }
  }
  try {
    await shell.openExternal(url);
  } catch (error) {
    throw new Error(t('desktop.editor.browserFailed', { problem: error instanceof Error ? error.message : String(error) }));
  }
}

/**
 * Open the file in a locally selected app. Treat cancellation as a no-op.
 * Use a .app picker and open -a on macOS, native Open With on Windows and an executable picker on Linux.
 * The open-in-editor caller already checked paths and sensitive locations.
 */
async function openWithChosen(abs: string): Promise<void> {
  if (process.platform === 'win32') {
    // OpenAs_RunDLL treats the remaining command line as a literal path. Pass it unquoted because quotes close the dialog for paths with spaces.
    await launch('rundll32.exe', [`shell32.dll,OpenAs_RunDLL ${abs}`], { windowsHide: true, verbatim: true });
    return;
  }
  const mac = process.platform === 'darwin';
  const options: Electron.OpenDialogOptions = {
    title: t('desktop.editor.chooseTitle'),
    defaultPath: mac ? '/Applications' : '/usr/bin',
    properties: ['openFile'],
    ...(mac ? { filters: [{ name: t('desktop.editor.chooseFilterApp'), extensions: ['app'] }] } : {}),
  };
  const parent = BrowserWindow.getFocusedWindow();
  const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  const chosen = picked.filePaths[0];
  if (picked.canceled || !chosen) return;
  if (mac) {
    // Await open because it exits immediately after handing off to the app.
    await new Promise<void>((resolvePromise, rejectPromise) => {
      execFile('/usr/bin/open', ['-a', chosen, abs], error => (error ? rejectPromise(error) : resolvePromise()));
    });
    return;
  }
  await launch(chosen, [abs]);
}

/** Open a verified absolute path. line is one-based. */
export async function openInEditor(abs: string, editorId: string, line?: number): Promise<void> {
  if (editorId === 'reveal') { shell.showItemInFolder(abs); return; }
  if (editorId === CHOOSE_EDITOR_ID) { await openWithChosen(abs); return; }
  if (editorId === BROWSER_EDITOR_ID) { await openInBrowser(abs); return; }
  if (editorId === 'default') {
    const problem = await shell.openPath(abs);
    if (problem) throw new Error(t('desktop.editor.openFailed', { problem }));
    return;
  }
  const { file, args } = editorPlan(editorId, abs, line);
  if (!file) throw new Error(t('desktop.editor.notFound'));
  await launch(file, args);
}
