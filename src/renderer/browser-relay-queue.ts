// Combine waiting text inputs into one remote send to avoid delays from one round trip per character.
// Queue key, mouse and wheel events separately to preserve order.
import type { RemoteBrowserInput } from '../shared/contracts.js';
import type { RemoteBrowserInputDone } from '../shared/preview-bridge.js';
import { REMOTE_TEXT_TOTAL_MAX } from '../shared/input-limits.js';
import { t } from '../shared/i18n/browser.js';
import { messageOf } from './util.js';

interface Pending {
  input: RemoteBrowserInput;
  /** Code point count for text input. */
  count: number;
  started: boolean;
}

/** Maximum code points shown in failure notices. */
const FAILED_TEXT_PREVIEW = 80;

/** Last item per queue, marked started on execution. */
const lastPending = new WeakMap<object, Pending>();

function countOf(input: RemoteBrowserInput): number {
  return input.type === 'text' ? Array.from(input.text).length : 0;
}

export function queueRelayInput(
  line: { queue: Promise<void> },
  input: RemoteBrowserInput,
  run: (input: RemoteBrowserInput) => Promise<void> | undefined,
  done: () => void,
  fail: (reason: unknown, failed: RemoteBrowserInput) => void,
): void {
  const last = lastPending.get(line);
  const added = countOf(input);
  if (last && !last.started && last.input.type === 'text' && input.type === 'text'
    && last.count + added <= REMOTE_TEXT_TOTAL_MAX) {
    last.input = { ...last.input, text: last.input.text + input.text };
    last.count += added;
    return;
  }
  const item: Pending = { input, count: added, started: false };
  lastPending.set(line, item);
  line.queue = line.queue.then(() => { item.started = true; return run(item.input); }).then(done, reason => fail(reason, item.input));
}

/** Queue one input. Skip sending in view-only mode. Report failures and continue the queue.
 *  If supplied, call copied once with selected reply text or undefined if unsent, failed or empty. */
export function sendRelayInput(
  view: { tabId: string; stopped: boolean; queue: Promise<void> },
  input: RemoteBrowserInput,
  deps: {
    inputOpen(): boolean;
    picking(): string | null;
    input(tabId: string, input: RemoteBrowserInput): Promise<RemoteBrowserInputDone | void>;
    poke(): void;
    toast(message: string, duration: number): void;
  },
  copied?: (text: string | undefined) => void,
): void {
  // During selection on this tab suppress remote image mouse and keyboard events except mouse up to prevent stuck presses.
  const release = (item: RemoteBrowserInput) => item.type === 'mouse' && item.phase === 'up';
  const skip = (): undefined => { copied?.(undefined); return undefined; };
  if (view.stopped || !deps.inputOpen()) { skip(); return; }
  if (deps.picking() === view.tabId && !release(input)) { skip(); return; }
  queueRelayInput(
    view,
    input,
    item => {
      // Discard queued inputs too if their turn arrives during selection.
      if (view.stopped) return skip();
      if (deps.picking() === view.tabId && !release(item)) return skip();
      return deps.input(view.tabId, item).then(result => { copied?.(result ? result.copied : undefined); });
    },
    deps.poke,
    (reason, failed) => {
      copied?.(undefined);
      if (failed.type !== 'text') {
        deps.toast(messageOf(reason), 4000);
        return;
      }
      const points = Array.from(failed.text);
      const shown = points.length > FAILED_TEXT_PREVIEW ? `${points.slice(0, FAILED_TEXT_PREVIEW).join('')}…` : failed.text;
      deps.toast(t('browser.panel.relayTextFailed', { text: shown, reason: messageOf(reason) }), 8000);
    },
  );
}
