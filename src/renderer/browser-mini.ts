// One floating browser card at the bottom right of each conversation pane replaces the progress row's view browser chip and stop button.
// Place the card in normal flow inside a sticky slot just before the progress row in .chat-container. At the bottom it occupies space above the row without overlap. Scrolling up pins it to the visible lower right.
// browser-thumb.ts still loads and observes images, using the card body as the chip. No timers or subscriptions here.
import type { PreviewTab } from '../shared/contracts.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { dropBrowserThumb, syncBrowserThumb } from './browser-thumb.js';
import { node } from './util.js';

export interface BrowserMiniInput {
  sessionId: string;
  /** Tab awaiting user action, taken over or being controlled (browserTabFor). Without one, keep only the header with Stop. */
  tab?: PreviewTab;
  /** Whether this conversation is using the browser (browserUse) */
  using: boolean;
  onObserve: (tab: PreviewTab) => void;
  onStop: () => void;
}

const ANCHOR = ':scope > .browser-mini-anchor';

function build(): HTMLElement {
  const anchor = node('div', 'browser-mini-anchor');
  const card = node('div', 'browser-mini si-browser-view');
  const head = node('div', 'bm-head');
  const stop = node('button', 'si-browser-stop bm-stop', panesText('panes.live.browserStop'));
  stop.type = 'button';
  stop.dataset.bm = 'stop';
  stop.title = panesText('panes.live.browserStopTip');
  head.append(stop);
  const body = node('button', 'bm-body');
  body.type = 'button';
  body.dataset.bm = 'body';
  // Preserve the first click in an unfocused pane. The panes.ts pointerdown handler skips data-pane-action targets.
  body.dataset.paneAction = 'browser-view';
  // CSS hides this text when .si-browser-thumb appears. Show text alone for missing, failed or disabled thumbnails.
  const view = node('span', 'bm-view');
  view.dataset.bm = 'view';
  body.append(view);
  card.append(head, body);
  anchor.append(card);
  return anchor;
}

function part<T extends HTMLElement>(card: HTMLElement, key: string): T {
  return card.querySelector<T>(`[data-bm="${key}"]`)!;
}

/** Create the card or update only text and attributes. Reuse existing DOM. */
export function syncBrowserMini(container: HTMLElement, input: BrowserMiniInput) {
  let anchor = container.querySelector<HTMLElement>(ANCHOR);
  if (!anchor) {
    anchor = build();
    // Insert just before the progress row so the card takes its own space above it at the bottom without covering anything.
    const indicator = container.querySelector<HTMLElement>(':scope > [data-role="streaming-indicator"]');
    if (indicator) indicator.before(anchor); else container.append(anchor);
  }
  const card = anchor.firstElementChild as HTMLElement;
  const { sessionId, tab } = input;
  const stop = part<HTMLButtonElement>(card, 'stop');
  const body = part<HTMLButtonElement>(card, 'body');
  const view = part<HTMLElement>(card, 'view');
  stop.classList.toggle('hidden', !input.using);
  stop.onclick = input.onStop;
  // No body is needed without a tab (Stop only).
  body.classList.toggle('hidden', !tab);
  if (!tab) {
    delete card.dataset.sessionId; delete card.dataset.tabId; delete card.dataset.url;
    dropBrowserThumb(body);
    return;
  }
  const viewText = browserText('browser.panel.stateView');
  if (view.textContent !== viewText) view.textContent = viewText;
  body.setAttribute('aria-label', viewText);
  // The context menu reads conversation and tab IDs from the card and the address from the current tab.
  card.dataset.sessionId = sessionId;
  card.dataset.tabId = tab.id;
  // If a separate window renders the browser, observeTab selects the tab without opening the panel, then raises the window without focus.
  body.onclick = () => input.onObserve(tab);
  // Show only text while awaiting user action or after takeover (hold in browser-thumb.ts).
  syncBrowserThumb(body, tab);
}

/** Remove the card and stop observing the image when the request ends, conditions cease to apply or the pane closes. */
export function removeBrowserMini(container: HTMLElement | null | undefined) {
  const anchor = container?.querySelector<HTMLElement>(ANCHOR);
  if (!anchor) return;
  const body = anchor.querySelector<HTMLElement>('[data-bm="body"]');
  if (body) dropBrowserThumb(body);
  anchor.remove();
}
