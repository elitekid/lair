// Thumbnail for the chat pane's View browser chip, moved unchanged from browser-panel.ts.
// Request only on the local desktop with bridge thumb support, when both chip and document are visible and the tab action sequence differs from the last displayed sequence.
// No timers or polling. Stop observing removed chips and clear images on takeover or the user's turn.
import type { PreviewBrowserBridge, PreviewTab } from '../shared/contracts.js';
import { isHostTabId } from './browser-bridge.js';
import { node } from './util.js';

interface ThumbState {
  tabId: string;
  /** Action sequence currently targeted by the chip, updated by sync. */
  want: number | undefined;
  /** Sequence of the displayed image. */
  shown: number | undefined;
  /** Sequence being requested. */
  asking: number | undefined;
  /** Failed or discarded stale sequence. Avoid requesting it again. */
  tried: number | undefined;
  visible: boolean;
  /** Suppress images during the user's turn or after takeover. */
  hold: boolean;
  img?: HTMLImageElement;
}
const thumbs = new Map<HTMLElement, ThumbState>();
/** One observer shared by all chips. */
let thumbObserver: IntersectionObserver | null = null;

/** Get thumb from the local desktop bridge. Unavailable on the web, in remote windows and on older versions. */
function thumbBridge(): PreviewBrowserBridge | undefined {
  const lair = window.lair.browser;
  return lair && typeof lair.thumb === 'function' && !lair.relay ? lair : undefined;
}

function clearThumb(chip: HTMLElement, state: ThumbState) {
  state.img?.remove();
  state.img = undefined;
  state.shown = undefined;
  chip.classList.remove('has-thumb');
}

function requestThumb(chip: HTMLElement, state: ThumbState) {
  const lair = thumbBridge();
  const seq = state.want;
  if (!lair || state.hold || !state.visible || document.hidden || seq === undefined) return;
  if (seq === state.shown || seq === state.asking || seq === state.tried) return;
  const tabId = state.tabId;
  state.asking = seq;
  const done = () => { if (state.asking === seq) state.asking = undefined; };
  // On genuine failure for the requested sequence, clear the old page image to reveal View browser. Ignore late results for superseded sequences.
  const fail = () => {
    state.tried = seq;
    if (chip.isConnected && thumbs.get(chip) === state && !state.hold && state.tabId === tabId && state.want === seq) clearThumb(chip, state);
  };
  void lair.thumb!(tabId).then(result => {
    done();
    // Attach only if the chip still targets the same tab and sequence. Otherwise discard.
    if (!result || !chip.isConnected || thumbs.get(chip) !== state || state.hold || state.tabId !== tabId || state.want !== result.seq || !result.image.startsWith('data:image/')) {
      fail();
      return;
    }
    if (!state.img) {
      state.img = node('img', 'si-browser-thumb'); state.img.alt = ''; state.img.draggable = false;
      state.img.onerror = () => clearThumb(chip, state);
    }
    state.img.src = result.image;
    state.shown = result.seq;
    chip.classList.add('has-thumb');
    if (state.img.parentElement !== chip) chip.append(state.img);
  }, () => { done(); fail(); });
}

function thumbWatcher(): IntersectionObserver {
  thumbObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const chip = entry.target as HTMLElement;
      const state = thumbs.get(chip);
      if (!state || !chip.isConnected) { thumbObserver?.unobserve(chip); thumbs.delete(chip); continue; }
      state.visible = entry.isIntersecting;
      if (state.visible) requestThumb(chip, state);
    }
  });
  return thumbObserver;
}

/** Hide thumbnails without support, on the web, on remote tabs in connected windows, after takeover, pending handback or during the user's turn. Images show the last AI action only. */
export function thumbHeld(tab: PreviewTab): boolean {
  return Boolean(!thumbBridge() || isHostTabId(tab.id) || tab.takeover || tab.handoff || tab.userTurn);
}

/** Run on each chip render. Do nothing for the same tab and sequence. */
export function syncBrowserThumb(chip: HTMLElement, tab: PreviewTab) {
  if (thumbHeld(tab)) { dropBrowserThumb(chip); return; }
  let state = thumbs.get(chip);
  if (!state) {
    state = { tabId: tab.id, want: undefined, shown: undefined, asking: undefined, tried: undefined, visible: false, hold: false };
    thumbs.set(chip, state);
    thumbWatcher().observe(chip);
  }
  if (state.tabId !== tab.id) { clearThumb(chip, state); state.tabId = tab.id; state.asking = undefined; state.tried = undefined; }
  state.want = tab.agentOp?.seq;
  // Reattach an image removed when rewriting chip text.
  if (state.img && state.img.parentElement !== chip) chip.append(state.img);
  requestThumb(chip, state);
}

/** Stop observing and clear the image when the chip disappears. */
export function dropBrowserThumb(chip: HTMLElement) {
  const state = thumbs.get(chip);
  if (!state) return;
  thumbObserver?.unobserve(chip);
  clearThumb(chip, state);
  thumbs.delete(chip);
}
