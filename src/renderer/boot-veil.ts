// Remove the static #boot-veil from the initial HTML once rendering finishes.
// Desktop index.html and remote work.html share this veil and logic to hide empty panes, loading messages and sidebar population.

/** Remove after this timeout even if startup stalls. */
const CAP_MS = 20_000;
/** If still covered after this delay, show a subtle line below the logo. */
const HINT_MS = 3_000;
/** Fade duration matches .boot-veil.is-leaving in app.css. */
const FADE_MS = 250;

let hintTimer: ReturnType<typeof setTimeout> | undefined;
let capTimer: ReturnType<typeof setTimeout> | undefined;
let finished = false;
let readyTimer: ReturnType<typeof setTimeout> | undefined;
let started = performance.now();
let readyRequested = false;
let frame: number | undefined;
let fly: Element | null = null;
let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
/** Minimum greeting and letter assembly times match the last lg-rise delay plus duration in styles/boot-veil.css. */
const GREET_MS = 1_000;
const JOIN_MS = 820;
/** Logo flight time matches the .ob-fly transition. */
const FLY_MS = 460;

/** Remove the flying logo and reveal the board logo. An html class hides even a rerendered board logo during flight to avoid duplicates. */
function cleanupFly(): void {
  if (frame !== undefined) cancelAnimationFrame(frame);
  frame = undefined;
  fly?.remove();
  fly = null;
  document.documentElement.classList.remove('is-logo-flying');
}
/** Elements made inert under the veil. Exclude previously inert elements so they stay inert afterward. */
let inerted: HTMLElement[] = [];

/** Block keys from reaching focused elements and window shortcuts under the veil. The main process handles OS menu shortcuts such as Quit. */
function swallowKey(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}
const KEY_EVENTS = ['keydown', 'keypress', 'keyup'] as const;

/** The veil created by showRestartVeil or the text element it changed on the boot veil. hideRestartVeil restores the previous state. */
let restartElement: HTMLElement | null = null;
let changedWait: HTMLElement | null = null;

const veil = () => document.getElementById('boot-veil');

/** Finish removing the veil exactly once. */
function leave(fade: boolean, preserveFly = false): void {
  if (finished) return;
  finished = true;
  clearTimeout(hintTimer);
  clearTimeout(capTimer);
  clearTimeout(readyTimer);
  clearTimeout(cleanupTimer);
  if (!preserveFly) cleanupFly();
  document.documentElement.classList.remove('is-booting');
  // Restore interaction as soon as fading starts.
  for (const type of KEY_EVENTS) window.removeEventListener(type, swallowKey, true);
  for (const item of inerted) item.inert = false;
  inerted = [];
  const element = veil();
  if (!element) return;
  if (!fade) { element.remove(); return; }
  element.classList.add('is-leaving');
  if (preserveFly) {
    element.classList.add('is-flying');
    cleanupTimer = setTimeout(() => { element.remove(); cleanupFly(); }, FLY_MS);
  } else {
    cleanupTimer = setTimeout(() => element.remove(), FADE_MS + 30);
  }
}

/** Once at startup, schedule the hint and timeout. Remove immediately if the renderer bridge (window.lair) is absent. */
export function armBootVeil(): void {
  started = performance.now();
  if (!window.lair) { leave(false); return; }
  // Make siblings inert and swallow keystrokes to keep focus and keyboard actions off the hidden screen.
  const element = veil();
  for (const sibling of Array.from(element?.parentElement?.children ?? [])) {
    if (sibling === element || !(sibling instanceof HTMLElement) || sibling.inert) continue;
    sibling.inert = true;
    inerted.push(sibling);
  }
  if (element) for (const type of KEY_EVENTS) window.addEventListener(type, swallowKey, true);
  // When launched by the updater, show the update message immediately without waiting three seconds. applyStaticText fills it via data-i18n.
  if (window.lair?.startupUpdate === true) {
    const wait = element?.querySelector<HTMLElement>('.boot-veil-wait');
    if (wait) { wait.dataset.i18n = 'shell.boot.updated'; wait.hidden = false; }
  }
  hintTimer = setTimeout(() => {
    const wait = veil()?.querySelector<HTMLElement>('.boot-veil-wait');
    if (wait) wait.hidden = false;
  }, HINT_MS);
  capTimer = setTimeout(() => leave(true), CAP_MS);
}

/** Replace the line below the logo and show it at once. */
export function noteBootVeil(text: string): void {
  const wait = veil()?.querySelector<HTMLElement>('.boot-veil-wait');
  if (!wait || finished) return;
  delete wait.dataset.i18n;
  wait.textContent = text;
  wait.hidden = false;
}

/**
 * The old app is about to exit for an update. Prepend a full-window veil with a logo, animated bar and one line of text to #app.
 * If the boot veil remains, change only its text. Leave it until the window closes on exit. The app.css failsafe removes it after 21 seconds if exit stalls.
 */
export function showRestartVeil(text: string): void {
  const existing = veil();
  const existingWait = existing?.querySelector<HTMLElement>('.boot-veil-wait');
  if (existing && existingWait && !finished) {
    delete existingWait.dataset.i18n;
    existingWait.textContent = text;
    existingWait.hidden = false;
    changedWait = existingWait;
    return;
  }
  existing?.remove();
  restartElement = null;
  changedWait = null;
  const host = document.getElementById('app');
  if (!host) return;
  const element = document.createElement('div');
  element.id = 'boot-veil';
  element.className = 'boot-veil';
  element.setAttribute('role', 'status');
  element.setAttribute('aria-live', 'polite');
  const logo = document.createElement('div');
  logo.className = 'boot-veil-logo';
  logo.setAttribute('aria-hidden', 'true');
  // Reuse the startup speech bubble and wordmark unchanged from scripts/brand.mjs.
  logo.append(...Array.from(document.querySelector('.start-logo')?.childNodes ?? [], node => node.cloneNode(true)));
  const bar = document.createElement('div');
  bar.className = 'boot-veil-bar';
  bar.setAttribute('aria-hidden', 'true');
  bar.append(document.createElement('span'));
  const wait = document.createElement('p');
  wait.className = 'boot-veil-wait';
  wait.textContent = text;
  element.append(logo, bar, wait);
  host.prepend(element);
  restartElement = element;
}

/** If restart fails and the window stays open, undo only showRestartVeil changes. Remove a new veil or hide the boot message and restore its key. */
export function hideRestartVeil(): void {
  if (restartElement) {
    restartElement.remove();
    restartElement = null;
  }
  if (changedWait) {
    changedWait.hidden = true;
    changedWait.dataset.i18n = 'shell.boot.wait';
    changedWait = null;
  }
}

/** Fly the veil logo to the board's welcome logo. Return false if there is no destination so the veil simply fades. */
function flyToBoard(element: HTMLElement): boolean {
  const logo = Array.from(element.querySelectorAll<SVGSVGElement>('.lair-veil-logo')).find(item => item.getBoundingClientRect().height > 0);
  const target = document.querySelector<HTMLElement>('.sb-hero-logo');
  if (!logo || !target || !target.getClientRects().length) return false;
  // Disable the board logo's scale-in animation before measuring. The flying logo replaces it, so never replay it.
  target.style.animation = 'none';
  const targetSvg = Array.from(target.querySelectorAll<SVGSVGElement>('svg')).find(item => item.getBoundingClientRect().height > 0);
  const from = logo.getBoundingClientRect();
  const to = targetSvg?.getBoundingClientRect();
  if (!to || !from.width || !from.height || !to.width || !to.height) return false;
  const clone = logo.cloneNode(true) as SVGSVGElement;
  clone.classList.add('ob-fly');
  clone.setAttribute('aria-hidden', 'true');
  // Preserve descendant styles as they leave the veil's CSS scope. Skip the svg itself so it uses the .ob-fly origin (0 0).
  const sourceNodes = logo.querySelectorAll<SVGElement>('*');
  const copyNodes = clone.querySelectorAll<SVGElement>('*');
  sourceNodes.forEach((source, index) => {
    const style = getComputedStyle(source);
    const copy = copyNodes[index];
    copy.style.opacity = style.opacity;
    copy.style.transform = style.transform;
    copy.style.transformOrigin = style.transformOrigin;
    copy.style.fill = style.fill;
    copy.style.animation = 'none';
  });
  Object.assign(clone.style, { left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px` });
  document.body.append(clone);
  // Force initial layout so the next frame's transform transitions smoothly without jumping.
  void clone.getBoundingClientRect();
  logo.style.visibility = 'hidden';
  document.documentElement.classList.add('is-logo-flying');
  fly = clone;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    const scale = to.height / from.height;
    clone.style.transform = `translate(${to.left + (to.width - from.width * scale) / 2 - from.left}px, ${to.top - from.top}px) scale(${scale})`;
  });
  return true;
}

/**
 * Assemble the letters. The bubble and typing dots loop until here, and stopping a loop in CSS snaps to the resting style,
 * so ease each one from where it is now to the .is-ready style in styles/boot-veil.css.
 */
function assemble(element: HTMLElement): void {
  const moving = Array.from(element.querySelectorAll<SVGElement>('.lair-veil-logo .b2, .lair-veil-logo .dot'), node => {
    const { opacity, transform } = getComputedStyle(node);
    return { node, from: { opacity, transform, offset: 0 } };
  });
  element.classList.add('is-ready');
  for (const { node, from } of moving) node.animate([from], { duration: node.classList.contains('dot') ? 160 : 240, easing: 'ease-out' });
}

/** After rendering, greet for at least one second, assemble the letters and fly to the welcome logo if present while removing the veil. Fade immediately for reduced motion. */
export function bootVeilReady(): void {
  if (finished || readyRequested) return;
  readyRequested = true;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (reduced) { leave(true); return; }
  readyTimer = setTimeout(() => {
    const element = veil();
    if (!element || finished) { leave(false); return; }
    assemble(element);
    readyTimer = setTimeout(() => {
      if (flyToBoard(element)) leave(true, true);
      else leave(true);
    }, JOIN_MS);
  }, Math.max(0, GREET_MS - (performance.now() - started)));
}

/** When startup, settings or a runtime error needs attention, remove after just the minimum greeting. Fly to the welcome logo if present. */
export function releaseBootVeil(): void {
  bootVeilReady();
}
