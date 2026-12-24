// Dialogs open on Chrome tabs, numbered so that an answer reaches only the dialog it was given for.
// The extension reports openings as events. Closings show only as a tab list without the dialog.
import type { ChromeDialog } from '../../../shared/browser-chrome';
import { chromeBrowserPrefix } from './tab-id';

const TYPES: ReadonlySet<unknown> = new Set<ChromeDialog['type']>(['alert', 'confirm', 'prompt', 'beforeunload']);

export function createChromeDialogs() {
  const open = new Map<string, ChromeDialog>();
  /** Dialogs with an answer on its way, by tab. */
  const answering = new Map<string, number>();
  let count = 0;
  /** Tab lists requested before the latest answer may still show the answered dialog. */
  let settled = 0;
  const add = (id: string, raw: { type?: unknown; message?: unknown; defaultPrompt?: unknown }): void => {
    open.set(id, {
      type: TYPES.has(raw.type) ? raw.type as ChromeDialog['type'] : 'alert',
      message: typeof raw.message === 'string' ? raw.message : '',
      ...(typeof raw.defaultPrompt === 'string' ? { defaultPrompt: raw.defaultPrompt } : {}),
      seq: ++count,
    });
  };
  return {
    get: (id: string): ChromeDialog | undefined => open.get(id),
    opened: add,
    /** Take before requesting a tab list and pass to listed. */
    mark: (): number => count,
    /** Match a tab list. A list requested before the dialog opened says nothing about it. */
    listed(id: string, dialog: { type: string; message: string; defaultPrompt?: string } | undefined, mark: number): void {
      if (mark < settled) return;
      const known = open.get(id);
      if (known && known.seq > mark) return;
      if (!dialog) open.delete(id);
      else if (known?.type !== dialog.type || known.message !== dialog.message) add(id, dialog);
    },
    /** Claim a dialog before answering it. A second answer would reach the page's next dialog, which nobody has seen. */
    claim(id: string, seq: number): boolean {
      if (open.get(id)?.seq !== seq || answering.get(id) === seq) return false;
      answering.set(id, seq);
      return true;
    },
    /** End a claim. A dialog that did not take the answer can be answered again. */
    settle(id: string, seq: number, answered: boolean): void {
      if (answering.get(id) === seq) answering.delete(id);
      if (!answered) return;
      if (open.get(id)?.seq === seq) open.delete(id);
      settled = ++count;
    },
    forget(id: string): void { open.delete(id); },
    inBrowser: (browserId: string): boolean => [...open.keys()].some(id => id.startsWith(chromeBrowserPrefix(browserId))),
    forgetBrowser(browserId: string): void { for (const id of [...open.keys()]) if (id.startsWith(chromeBrowserPrefix(browserId))) open.delete(id); },
    /** Changes whenever a dialog opens or closes. Empty without dialogs. */
    signature: (): string => [...open.values()].map(dialog => dialog.seq).join(),
  };
}
