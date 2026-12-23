// Three-dot loading and failure overlays for chat panes loading chats or older requests.
// renderPane computes want on every reply chunk. Do nothing when unchanged.
import { livePane, retryPaneLoad, type Pane } from './state.js';
import { node } from './util.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as panesText } from '../shared/i18n/panes.js';

const SHOW_DELAY_MS = 250;

type WaitKind = 'chat' | 'turns' | 'failed';

interface WaitState {
  kind: WaitKind | null;
  timer: number;
  sessionId?: string;
  shown: boolean;
  /** Last rendered failure reason. Avoid rebuilding for the same reason. */
  reason?: string;
}

const states = new WeakMap<Pane, WaitState>();

function layerKind(kind: WaitKind | null): boolean { return kind === 'chat' || kind === 'failed'; }

function dots(): HTMLElement {
  const box = node('div', 'pane-load-dots');
  box.setAttribute('aria-hidden', 'true');
  for (const delay of ['0s', '0.15s', '0.3s']) {
    const dot = node('span', 'pane-load-dot');
    dot.style.animationDelay = delay;
    box.append(dot);
  }
  return box;
}

function chatLayer(): HTMLElement {
  const layer = node('div', 'pane-placeholder-inner is-loading');
  layer.dataset.role = 'pane-wait';
  layer.setAttribute('role', 'status');
  layer.append(node('span', 'pane-placeholder-a11y', panesText('panes.wait.chat')), dots());
  return layer;
}

function failedLayer(pane: Pane, reason: string): HTMLElement {
  const layer = node('div', 'pane-placeholder-inner pane-wait-failed');
  layer.dataset.role = 'pane-wait';
  layer.setAttribute('role', 'alert');
  const retry = node('button', 'btn btn-ghost', commonText('common.retry'));
  retry.type = 'button';
  retry.addEventListener('click', () => retryPaneLoad(pane));
  layer.append(node('span', 'pane-placeholder-text', panesText('panes.wait.failed')));
  if (reason) layer.append(node('span', 'pane-wait-reason', reason));
  layer.append(retry);
  return layer;
}

function pill(): HTMLElement {
  const box = node('div', 'pane-wait-pill');
  box.dataset.role = 'pane-wait-pill';
  box.setAttribute('role', 'status');
  box.append(node('span', 'pane-placeholder-a11y', panesText('panes.wait.turns')), dots());
  return box;
}

/** Remove the visible overlay or pill and restore hints. Return true if an overlay existed. renderPane controls placeholder and chat row visibility. */
function removeVisual(host: HTMLElement): boolean {
  const layer = host.querySelector<HTMLElement>('[data-role="pane-wait"]');
  host.querySelector('[data-role="pane-wait-pill"]')?.remove();
  if (!layer) return false;
  layer.remove();
  host.querySelector('[data-role="pane-placeholder"] > .pane-placeholder-inner')?.classList.remove('hidden');
  return true;
}

function showVisual(pane: Pane, host: HTMLElement, kind: WaitKind, reason: string) {
  if (kind === 'turns') { host.append(pill()); return; }
  const placeholder = host.querySelector<HTMLElement>('[data-role="pane-placeholder"]');
  const chat = host.querySelector<HTMLElement>('.chat-container');
  if (!placeholder) return;
  placeholder.classList.remove('hidden');
  placeholder.querySelector('.pane-placeholder-inner')?.classList.add('hidden');
  placeholder.append(kind === 'chat' ? chatLayer() : failedLayer(pane, reason));
  if (!chat) return;
  chat.classList.add('hidden');
  chat.classList.remove('pane-chat-reveal');
  if (kind === 'chat') chat.setAttribute('aria-busy', 'true'); else chat.removeAttribute('aria-busy');
}

function reveal(host: HTMLElement) {
  const chat = host.querySelector<HTMLElement>('.chat-container');
  if (!chat) return;
  chat.removeAttribute('aria-busy');
  chat.classList.add('pane-chat-reveal');
}

/**
 * Sync to want and report whether a chat or failed placeholder overlay is visible. Pills leave content visible and return false.
 * Show chat and turns only after 250 ms unchanged. Show failed immediately.
 */
export function syncPaneWait(pane: Pane, host: HTMLElement, want: WaitKind | null, opts: { failedReason?: string; changed: () => void }): boolean {
  let state = states.get(pane);
  if (!state) { state = { kind: null, timer: 0, shown: false }; states.set(pane, state); }
  const reason = want === 'failed' ? opts.failedReason ?? '' : '';
  const sessionId = pane.sessionId ?? undefined;
  // Treat a chat change as a fresh wait even for the same kind so the previous timer cannot suppress the new indicator.
  if (state.kind === want && state.sessionId === sessionId && (want !== 'failed' || state.reason === reason)) return state.shown && layerKind(state.kind);

  const previous = state.kind;
  const wasShown = state.shown;
  if (state.timer) { window.clearTimeout(state.timer); state.timer = 0; }
  const hadLayer = removeVisual(host);
  state.kind = want;
  state.reason = reason;
  state.sessionId = sessionId;
  state.shown = false;

  // Called inside renderPane. The full render repositions input hints after panes, so skip hint updates here.
  if (want === null) {
    if (hadLayer) reveal(host);
    return false;
  }
  // Switch visible dots immediately across chats or from overlay to pill. Retrying a failure starts a fresh 250 ms wait.
  if (want === 'failed' || (wasShown && previous !== 'failed')) {
    state.shown = true;
    showVisual(pane, host, want, reason);
    if (hadLayer && want === 'turns' && layerKind(previous)) reveal(host);
    return layerKind(want);
  }
  const remembered = sessionId;
  const id = window.setTimeout(() => {
    const current = states.get(pane);
    if (!current || current.timer !== id) return;
    current.timer = 0;
    if (!(livePane(pane) && !pane.terminal && host.isConnected && pane.sessionId === remembered)) {
      current.kind = null;
      return;
    }
    current.shown = true;
    showVisual(pane, host, want, '');
    // For slow loads the overlay appeared outside rendering. Render once to move the input hint inside.
    opts.changed();
  }, SHOW_DELAY_MS);
  state.timer = id;
  return false;
}

/** Visible chat or failed overlay used by composer.ts to attach input restriction hints. */
export function paneWaitLayer(pane: Pane): HTMLElement | null {
  const state = states.get(pane);
  if (!state?.shown || !layerKind(state.kind)) return null;
  return pane.host?.querySelector<HTMLElement>('[data-role="pane-placeholder"] > [data-role="pane-wait"]') ?? null;
}
