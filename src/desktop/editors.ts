// Discover installed external editors for selection and pass line numbers where supported.
// Always offer the default app and Finder or Explorer. HTML also supports a runtime-only default browser ID omitted from the list.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, shell } from 'electron';
import type { ExternalEditor } from '../shared/contracts.js';
import { BROWSER_EDITOR_ID, CHOOSE_EDITOR_ID, HTML_FILE_PATTERN } from '../shared/external-open';
import { t } from '../shared/i18n/desktop';

/** goto: -g path:line (VS Code family), colon: path:line (Zed and Sublime), jetbrains: --line line path. */
type LineStyle = 'goto' | 'colon' | 'jetbrains';
interface Found extends ExternalEditor { app?: string; exe?: string; style: LineStyle }

const MAC_EDITORS: { id: string; name: string; apps: string[]; cli?: string; style: LineStyle }[] = [
  { id: 'vscode', name: 'VS Code', apps: ['Visual Studio Code.app'], cli: 'Contents/Resources/app/bin/code', style: 'goto' },
  { id: 'cursor', name: 'Cursor', apps: ['Cursor.app'], cli: 'Contents/Resources/app/bin/cursor', style: 'goto' },
  { id: 'windsurf', name: 'Windsurf', apps: ['Windsurf.app'], cli: 'Contents/Resources/app/bin/windsurf', style: 'goto' },
  { id: 'zed', name: 'Zed', apps: ['Zed.app'], cli: 'Contents/MacOS/cli', style: 'colon' },
  { id: 'sublime', name: 'Sublime Text', apps: ['Sublime Text.app'], cli: 'Contents/SharedSupport/bin/subl', style: 'colon' },
  ...['IntelliJ IDEA', 'IntelliJ IDEA Ultimate', 'IntelliJ IDEA CE', 'WebStorm', 'PyCharm', 'PyCharm Professional Edition', 'PyCharm CE', 'GoLand',
    'CLion', 'Rider', 'RubyMine', 'PhpStorm', 'RustRover', 'Android Studio']
    .map(name => ({ id: `jetbrains-${name.toLowerCase().replace(/\s+/g, '-')}`, name, apps: [`${name}.app`], style: 'jetbrains' as const })),
];

function macEditors(): Found[] {
  const roots = ['/Applications', join(homedir(), 'Applications'), join(homedir(), 'Applications', 'JetBrains Toolbox')];
  const found: Found[] = [];
  for (const editor of MAC_EDITORS) {
    const app = roots.flatMap(root => editor.apps.map(name => join(root, name))).find(path => existsSync(path));
    if (!app) continue;
    const cli = editor.cli ? join(app, editor.cli) : undefined;
    found.push({ id: editor.id, name: editor.name, app, ...(cli && existsSync(cli) ? { exe: cli } : {}), style: editor.style,
      line: editor.style === 'jetbrains' || Boolean(cli && existsSync(cli)) });
  }
  return found;
}

function windowsEditors(): Found[] {
  const local = process.env.LOCALAPPDATA ?? '';
  const program = process.env.ProgramFiles ?? 'C:\\Program Files';
  const candidates: { id: string; name: string; paths: string[]; style: LineStyle }[] = [
    { id: 'vscode', name: 'VS Code', paths: [join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'), join(program, 'Microsoft VS Code', 'Code.exe')], style: 'goto' },
    { id: 'cursor', name: 'Cursor', paths: [join(local, 'Programs', 'cursor', 'Cursor.exe')], style: 'goto' },
    { id: 'windsurf', name: 'Windsurf', paths: [join(local, 'Programs', 'Windsurf', 'Windsurf.exe')], style: 'goto' },
    { id: 'zed', name: 'Zed', paths: [join(local, 'Programs', 'Zed', 'Zed.exe')], style: 'colon' },
    { id: 'sublime', name: 'Sublime Text', paths: [join(program, 'Sublime Text', 'subl.exe')], style: 'colon' },
  ];
  return candidates.flatMap(item => {
    const exe = item.paths.find(path => path && existsSync(path));
    return exe ? [{ id: item.id, name: item.name, exe, style: item.style, line: true }] : [];
  });
}

function linuxEditors(): Found[] {
  const folders = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const which = (name: string) => folders.map(folder => join(folder, name)).find(path => existsSync(path));
  return ([['vscode', 'VS Code', 'code', 'goto'], ['cursor', 'Cursor', 'cursor', 'goto'], ['zed', 'Zed', 'zed', 'colon'], ['sublime', 'Sublime Text', 'subl', 'colon']] as const)
    .flatMap(([id, name, bin, style]) => { const exe = which(bin); return exe ? [{ id, name, exe, style, line: true }] : []; });
}

function installed(): Found[] {
  return process.platform === 'darwin' ? macEditors() : process.platform === 'win32' ? windowsEditors() : linuxEditors();
}

/** Display list with the default app and Finder or Explorer last. */
export function listEditors(): ExternalEditor[] {
  return [...installed().map(({ id, name, line }) => ({ id, name, line })),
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
  const editor = installed().find(item => item.id === editorId);
  if (!editor) throw new Error(t('desktop.editor.notFound'));
  const at = line && Number.isInteger(line) && line > 0 ? line : undefined;
  if (editor.style === 'jetbrains' && editor.app) {
    await launch('/usr/bin/open', at ? ['-na', editor.app, '--args', '--line', String(at), abs] : ['-a', editor.app, abs]);
  } else if (editor.exe) {
    const target = at ? `${abs}:${at}` : abs;
    await launch(editor.exe, editor.style === 'goto' ? (at ? ['-g', target] : [abs]) : [target]);
  } else if (editor.app) {
    await launch('/usr/bin/open', ['-a', editor.app, abs]);
  }
}
