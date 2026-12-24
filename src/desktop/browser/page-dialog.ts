// Page dialogs (alert, confirm, prompt) answered in the browser panel instead of a native box.
import type { BrowserWindow, WebContentsView } from 'electron';
import { screenContentsOf } from '../targets/screen-page';
import { withTimeout } from './debugger-timeout';

type DialogReply = (accept: boolean, text: string) => void;

export interface DialogTab {
  closed: boolean;
  pageEnabled: boolean;
  dialogCallback: DialogReply | null;
  view: WebContentsView;
}

const messageOf = (error: unknown): unknown => (error as Error)?.message ?? error;

/** Start at the clock so that a number shown before an app restart matches no later dialog. */
let dialogSeq = Date.now();
export const nextDialogSeq = (): number => ++dialogSeq;

/** Cancel the saved dialog callback once with (false, '') and return true if one existed. */
export function cancelStoredDialog(tab: DialogTab, log: (line: string) => void): boolean {
  const callback = tab.dialogCallback;
  tab.dialogCallback = null;
  if (!callback) return false;
  try { callback(false, ''); } catch (error) { log(`page dialog callback cancel failed · ${messageOf(error)}`); }
  return true;
}

/**
 * Replace Electron's native '-run-dialog' handler with the app handler. This internal event is untyped.
 * Replace only a single handler and forward unexpected arguments unchanged to the original.
 */
export function replaceDialogHandler(tab: DialogTab, log: (line: string) => void, canceled: () => void): void {
  const emitter = tab.view.webContents as unknown as NodeJS.EventEmitter;
  const originals = emitter.listeners('-run-dialog') as Array<(...args: unknown[]) => void>;
  if (originals.length !== 1) { log(`page dialog has ${originals.length} handlers · left unchanged`); return; }
  const original = originals[0]!;
  emitter.removeListener('-run-dialog', original);
  emitter.on('-run-dialog', function (this: unknown, ...args: unknown[]) {
    const [info, callback] = args;
    const type = (info as { dialogType?: unknown } | null)?.dialogType;
    if (typeof info !== 'object' || info === null || typeof type !== 'string' || typeof callback !== 'function') {
      log('page dialog arguments unexpected · passed to the original handler');
      original.apply(this, args);
      return;
    }
    if (type !== 'alert' && type !== 'confirm' && type !== 'prompt') { original.apply(this, args); return; }
    const reply = callback as DialogReply;
    if (tab.closed || !tab.pageEnabled || !tab.view.webContents.debugger.isAttached()) {
      try { reply(false, ''); } catch (error) { log(`page dialog callback cancel failed · ${messageOf(error)}`); }
      canceled();
      return;
    }
    cancelStoredDialog(tab, log);
    tab.dialogCallback = reply;
  });
}

/** Pages whose keyboard focus went to the panel popup, and whether the person has answered it. */
const lentFocus = new WeakMap<object, 'lent' | 'answered'>();

/** The covered page view keeps native focus. Hand it to the popup, and back to the page once the person has answered. */
export function moveDialogFocus(tab: { view: WebContentsView; info: { dialog?: unknown } }, covered: boolean, window: BrowserWindow): void {
  const page = tab.view.webContents;
  if (window.isDestroyed() || page.isDestroyed()) return;
  const panel = screenContentsOf(window);
  if (covered && tab.info.dialog) {
    if (page.isFocused()) { lentFocus.set(tab, 'lent'); panel.focus(); }
  } else if (!covered && lentFocus.has(tab)) {
    const answered = lentFocus.get(tab) === 'answered';
    lentFocus.delete(tab);
    if (answered && window.isFocused() && panel.isFocused()) page.focus();
  }
}

export function noteDialogAnswer(tab: object): void {
  if (lentFocus.has(tab)) lentFocus.set(tab, 'answered');
}

const WORLD = 'lair-prompt';
/**
 * Electron makes prompt() throw in the page world of top-level frames, but an isolated world still has the original.
 * Events are delivered synchronously across worlds, so the page's prompt() asks through one and blocks as usual.
 */
const ASK_SCRIPT = String.raw`(() => {
  if (window !== window.top || globalThis.__lairPromptInstalled) return;
  globalThis.__lairPromptInstalled = true;
  addEventListener('lair-prompt-ask', (event) => {
    event.stopImmediatePropagation();
    const [message, value] = JSON.parse(event.detail);
    const answer = window.prompt(message, value);
    dispatchEvent(new CustomEvent('lair-prompt-answer', { detail: JSON.stringify(answer) }));
  }, true);
})();`;
const PAGE_SCRIPT = String.raw`(() => {
  if (window !== window.top) return;
  window.prompt = function prompt(message = '', value = '') {
    let answer = null;
    const take = (event) => { event.stopImmediatePropagation(); answer = JSON.parse(event.detail); };
    addEventListener('lair-prompt-answer', take, true);
    try { dispatchEvent(new CustomEvent('lair-prompt-ask', { detail: JSON.stringify([String(message), String(value)]) })); }
    finally { removeEventListener('lair-prompt-answer', take, true); }
    return answer;
  };
})();`;

/** Give top-level pages a working prompt(). Call once per debugger attachment. */
export async function installPagePrompt(tab: DialogTab, log: (line: string) => void): Promise<void> {
  const { debugger: cdp } = tab.view.webContents;
  try {
    // A page already showing a dialog may not reply until it is answered. Queue both and do not hold up the tab.
    await withTimeout(Promise.all([
      cdp.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: ASK_SCRIPT, worldName: WORLD, runImmediately: true }),
      cdp.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SCRIPT, runImmediately: true }),
    ]), 'Page.addScriptToEvaluateOnNewDocument');
  } catch (error) { log(`page prompt script install failed · ${messageOf(error)}`); }
}
