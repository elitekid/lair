import { uiLanguage } from '../../shared/i18n/core';
import { t } from '../../shared/i18n/desktop-browser';

const DEBUGGER_STEP_MS = 5000;
/** The initial blank page needs a longer timeout than one debugger step. Renderer startup can exceed 5 seconds after launch or at low priority. */
export const RENDERER_START_MS = 30000;

/** Debugger timeout. describeError resolves the command name or engine text entry in label using the call language. */
export type TimeoutLabel = string | { readonly ko: string; readonly en: string };
export class DebuggerTimeout extends Error {
  /** Use the main process UI locale for message in tab creation notices and UI IPC errors. */
  constructor(readonly label: TimeoutLabel) {
    super(t('desktopBrowser.error.timedOut', { label: typeof label === 'string' ? label : label[uiLanguage()] }));
    this.name = 'DebuggerTimeout';
  }
}

export function withTimeout<T>(work: Promise<T>, label: TimeoutLabel, ms = DEBUGGER_STEP_MS): Promise<T> {
  return new Promise<T>((done, fail) => {
    const timer = setTimeout(() => fail(new DebuggerTimeout(label)), ms);
    work.then(value => { clearTimeout(timer); done(value); }, error => { clearTimeout(timer); fail(error); });
  });
}
