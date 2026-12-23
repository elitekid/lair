// Overlay the screen image (e.g. canvas) to show where the AI will click or type.
// Leave the page DOM untouched. Keep this independent of transport so both the Chrome tab view (browser-chrome-view.ts) and Lair browser automation can use it.
// The extension's brief Overlay may disappear before the next frame. Draw input boxes in the same coordinates as the pointer.
// Avoid per-frame redraws. Update a few transforms only on pointer events and let the browser run Web Animations.
import type { AgentPointerAction } from '../shared/browser-chrome.js';
import { node } from './util.js';

/** Travel time between positions, matching the extension's roughly 150 ms mouse movement. */
const MOVE_MS = 180;
/** Click ripple duration. */
const RIPPLE_MS = 520;
/** Input target box duration. */
const BOX_MS = 1600;
/** Delay before fading after the last pointer event. */
const IDLE_MS = 4000;

export interface AgentPointer { x: number; y: number; action: AgentPointerAction; box?: { x: number; y: number; w: number; h: number } }
/** Page and displayed layer dimensions in CSS pixels. */
export interface AgentPointerSize { pageWidth: number; pageHeight: number; width: number; height: number }

export interface AgentPointerLayer {
  /** Layer inside a parent matching the image element's size (position:absolute; inset:0). */
  el: HTMLElement;
  /** Show one AI pointer event. Drop it if dimensions are unknown before the first frame. */
  place(at: AgentPointer, size: AgentPointerSize | null): void;
  /** Reposition at the last location without animation when display dimensions change. */
  resize(size: AgentPointerSize | null): void;
  /** Clear the pointer on tab switches or view closure. */
  clear(): void;
  dispose(): void;
}

const ARROW = '<svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M3 2 L3 16 L7 12.5 L9.6 18 L12 17 L9.4 11.6 L14.5 11.6 Z"/></svg>';

export function createAgentPointer(): AgentPointerLayer {
  const el = node('div', 'browser-agent-pointer');
  el.setAttribute('aria-hidden', 'true');
  const box = node('div', 'browser-agent-box');
  const ripple = node('div', 'browser-agent-ripple');
  const cursor = node('div', 'browser-agent-cursor');
  cursor.innerHTML = ARROW;
  el.append(box, ripple, cursor);
  el.hidden = true;
  box.hidden = true;

  let last: AgentPointer | null = null;
  let shownAt: { x: number; y: number } | null = null;
  let move: Animation | null = null;
  let spread: Animation | null = null;
  let boxTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const scaleOf = (size: AgentPointerSize): { sx: number; sy: number } | null =>
    size.pageWidth > 0 && size.pageHeight > 0 && size.width > 0 && size.height > 0 ? { sx: size.width / size.pageWidth, sy: size.height / size.pageHeight } : null;
  const clampTo = (value: number, high: number): number => Math.min(high, Math.max(0, value));
  const translate = (x: number, y: number): string => `translate(${Math.round(x)}px, ${Math.round(y)}px)`;

  function putBox(at: AgentPointer, scale: { sx: number; sy: number }): void {
    if (!at.box) { box.hidden = true; return; }
    box.style.transform = translate(at.box.x * scale.sx, at.box.y * scale.sy);
    box.style.width = `${Math.max(2, Math.round(at.box.w * scale.sx))}px`;
    box.style.height = `${Math.max(2, Math.round(at.box.h * scale.sy))}px`;
    box.hidden = false;
  }

  function place(at: AgentPointer, size: AgentPointerSize | null): void {
    const scale = size && scaleOf(size);
    if (!size || !scale) return;
    // Enter sent with text immediately triggers press too. Keystrokes at the same location must not shorten the outline's lifetime.
    const keepBox = at.action === 'press' && !box.hidden && last?.box
      && Math.abs(last.x - at.x) < 1 && Math.abs(last.y - at.y) < 1;
    last = keepBox ? { ...at, box: last?.box } : at;
    const to = { x: clampTo(at.x * scale.sx, size.width), y: clampTo(at.y * scale.sy, size.height) };
    const toTransform = translate(to.x, to.y);
    move?.cancel();
    move = null;
    // Slide from the previous position if visible. Appear directly at the target initially or after fading.
    if (shownAt && !el.hidden && !el.classList.contains('is-idle')) {
      move = cursor.animate([{ transform: translate(shownAt.x, shownAt.y) }, { transform: toTransform }], { duration: MOVE_MS, easing: 'ease-out' });
    }
    cursor.style.transform = toTransform;
    shownAt = to;
    el.hidden = false;
    el.classList.remove('is-idle');

    if (at.action === 'click') {
      spread?.cancel();
      ripple.style.transform = toTransform;
      // Delay the ripple by the travel time so it starts after the slide.
      spread = ripple.animate([{ transform: `${toTransform} scale(0.2)`, opacity: 0.9 }, { transform: `${toTransform} scale(1.6)`, opacity: 0 }],
        { duration: RIPPLE_MS, delay: move ? MOVE_MS : 0, easing: 'ease-out', fill: 'both' });
    }
    if (at.action === 'type' && at.box) {
      putBox(at, scale);
      if (boxTimer) clearTimeout(boxTimer);
      boxTimer = setTimeout(() => { boxTimer = undefined; box.hidden = true; }, BOX_MS);
    } else if (!keepBox) {
      box.hidden = true;
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { idleTimer = undefined; el.classList.add('is-idle'); }, IDLE_MS);
  }

  function resize(size: AgentPointerSize | null): void {
    const scale = size && scaleOf(size);
    if (!last || !size || !scale || el.hidden) return;
    move?.cancel();
    move = null;
    shownAt = { x: clampTo(last.x * scale.sx, size.width), y: clampTo(last.y * scale.sy, size.height) };
    cursor.style.transform = translate(shownAt.x, shownAt.y);
    if (!box.hidden) putBox(last, scale);
  }

  function clear(): void {
    move?.cancel();
    spread?.cancel();
    move = null;
    spread = null;
    if (boxTimer) clearTimeout(boxTimer);
    if (idleTimer) clearTimeout(idleTimer);
    boxTimer = undefined;
    idleTimer = undefined;
    last = null;
    shownAt = null;
    box.hidden = true;
    el.hidden = true;
    el.classList.remove('is-idle');
  }

  return { el, place, resize, clear, dispose: clear };
}
