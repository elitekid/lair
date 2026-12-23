// AI action markers and image fitting for the remote browser view, extracted unchanged from browser-panel.ts.
// RelayOpView exposes only the fields needed from RelayView, avoiding a panel import.
import type { PreviewTab } from '../shared/contracts.js';
import { relayViewport } from './browser-relay-input.js';

export type AgentOp = NonNullable<PreviewTab['agentOp']>;
/** How long the marker stays over the image. */
export const RELAY_OP_MS = 1500;

const unit = (value: number): number => Math.min(1, Math.max(0, value));

export interface RelayOpView {
  root: HTMLElement;
  image: HTMLImageElement;
  natural: { width: number; height: number } | null;
  /** Document generation and viewport key at capture time, absent on older hosts. */
  shot: { doc?: number; viewKey?: string };
  /** Keep an AI marker candidate for RELAY_OP_MS from first seeing its seq on this window's clock. */
  op: { op: AgentOp; at: number } | null;
  /** Has this view received any tab update? The initial action predates opening and is ineligible. */
  opSeen: boolean;
  opLayer: HTMLElement;
  opDot: HTMLElement;
  opTo: HTMLElement;
  opTimer: ReturnType<typeof setTimeout> | undefined;
  syncPick: () => void;
}

/**
 * Within RELAY_OP_MS, overlay a marker only with a point and both doc and viewKey matching the current image exactly.
 * Skip missing or mismatched keys, including older hosts.
 */
export function paintRelayOp(view: RelayOpView) {
  const { op } = view;
  if (!op || Date.now() - op.at >= RELAY_OP_MS || !op.op.point || op.op.doc === undefined || op.op.viewKey === undefined
    || op.op.doc !== view.shot.doc || op.op.viewKey !== view.shot.viewKey || view.image.hidden) {
    view.opDot.hidden = true;
    view.opTo.hidden = true;
    return;
  }
  view.opLayer.style.height = `${view.image.offsetHeight}px`;
  const put = (element: HTMLElement, at: { x: number; y: number } | undefined) => {
    element.hidden = !at;
    if (!at) return;
    element.style.left = `${(unit(at.x) * 100).toFixed(2)}%`;
    element.style.top = `${(unit(at.y) * 100).toFixed(2)}%`;
  };
  put(view.opDot, op.op.point);
  put(view.opTo, op.op.to);
}

/** Track a new seq from its first tab update until expiration. Modify only the view. */
export function noteRelayOp(view: RelayOpView, tab: PreviewTab) {
  const op = tab.agentOp;
  const first = !view.opSeen;
  view.opSeen = true;
  if (!op) return;
  if (view.op?.op.seq !== op.seq) {
    // The initial action predates opening. Set its start time to zero to suppress it.
    view.op = { op, at: first ? 0 : Date.now() };
    if (view.opTimer) clearTimeout(view.opTimer);
    view.opTimer = setTimeout(() => { view.opTimer = undefined; paintRelayOp(view); }, RELAY_OP_MS);
  }
  paintRelayOp(view);
}

/** Fit the entire image proportionally inside the view. Its bounding rectangle matches the image so coordinates remain accurate. */
export function fitRelay(view: RelayOpView) {
  const stage = view.root.parentElement;
  const size = view.natural ?? (view.image.naturalWidth ? { width: view.image.naturalWidth, height: view.image.naturalHeight } : null);
  let width = '';
  let height = '';
  if (stage && size && size.width > 0 && size.height > 0) {
    const inner = relayViewport(view.root);
    if (inner) {
      const scale = Math.min(inner.width / size.width, inner.height / size.height);
      width = `${Math.max(1, Math.floor(size.width * scale))}px`;
      height = `${Math.max(1, Math.floor(size.height * scale))}px`;
    }
  }
  if (view.image.style.width === width && view.image.style.height === height) return;
  view.image.style.width = width;
  view.image.style.height = height;
  view.root.style.width = width;
  view.syncPick();
  paintRelayOp(view);
}
