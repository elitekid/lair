// Shared progress indicators.
// Lock buttons immediately to prevent duplicate runs. Show the spinner (busy-shown) only after 250 ms and keep it visible for at least 400 ms.
// Change only classes and attributes without layout reads, rAF or observers. Clear the display delay and elapsed-second timers on completion.
import { t } from '../shared/i18n/common.js';
import { formatElapsed } from './util.js';

const SHOW_AFTER_MS = 250;
const MIN_SHOWN_MS = 400;
const ELAPSED_AFTER_S = 3;

/** Shared hidden screen reader status for buttons without progress labels, including icons. Create it at step start so it exists before updates. */
let liveRegion: HTMLElement | null = null;
/** Last state to write the hidden status. Never clear another owner's message even if identical. */
let liveOwner: object | null = null;
const ensureLiveRegion = (): HTMLElement => {
  if (!liveRegion || !liveRegion.isConnected) {
    liveRegion = document.createElement('div');
    liveRegion.className = 'sr-only';
    liveRegion.setAttribute('role', 'status');
    document.body.append(liveRegion);
  }
  return liveRegion;
};

type Target = HTMLElement | (() => HTMLElement | null | undefined);
/** In manual mode wrap only actual waits and return the wrapped promise's result unchanged. */
export type BusyStep = <U>(text: string, promise: Promise<U>) => Promise<U>;

export interface Busy {
  readonly running: boolean;
  run<T>(work: (step: BusyStep) => Promise<T>, options?: { manual?: boolean }): Promise<T | undefined>;
  /** Called when recreating a button to apply current state. Do nothing when idle. */
  paint(button: HTMLElement): void;
  /** Remove only busy styling and progress description from a repurposed button. Preserve disabled as set by its renderer. */
  forget(button: HTMLElement): void;
}

/** Display delays from step start. Defaults show the spinner after 250 ms and status alongside it. */
export interface BusyDelay {
  /** Milliseconds before showing the spinner (busy-shown). Defaults to 250. */
  ringAfterMs?: number;
  /** Milliseconds before showing .busy-status. Defaults to the spinner delay. */
  statusAfterMs?: number;
}

/** For potentially slow checks and lookups, show the spinner after one second and status after three. */
export const SLOW_CHECK_DELAY: BusyDelay = { ringAfterMs: 1000, statusAfterMs: 3000 };

export interface BusyOptions {
  /** Status label parent. If missing or null, announce only through hidden status. */
  status?: () => HTMLElement | null;
  look?: 'spin' | 'dim';
  delay?: BusyDelay;
}

export function createBusy(target: Target, options: BusyOptions = {}): Busy {
  const dim = options.look === 'dim';
  const ringAfter = options.delay?.ringAfterMs ?? SHOW_AFTER_MS;
  const statusAfter = options.delay?.statusAfterMs;
  const resolve = (): HTMLElement | null => (typeof target === 'function' ? target() ?? null : target);
  /** Button values before locking. Restore each button's own values even after recreation. */
  const saved = new WeakMap<HTMLElement, { disabled: boolean; title: string }>();
  let running = false;
  let shown = false;
  /** Button description while busy. Null outside the display period restores the original. */
  let titleNow: string | null = null;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let elapsedTimer: ReturnType<typeof setInterval> | undefined;
  let reattachQueued = false;
  const clearTimers = (): void => {
    if (showTimer !== undefined) { clearTimeout(showTimer); showTimer = undefined; }
    if (statusTimer !== undefined) { clearTimeout(statusTimer); statusTimer = undefined; }
    if (elapsedTimer !== undefined) { clearInterval(elapsedTimer); elapsedTimer = undefined; }
  };
  let shownAt = 0;
  let sectionOpen = false;
  let statusEl: HTMLElement | null = null;
  /** Hidden status owner token. */
  const owner = {};

  // Use the same button update logic for state changes and paint().
  const apply = (button: HTMLElement): void => {
    const control = button as HTMLButtonElement;
    if (running) {
      button.setAttribute('aria-busy', 'true');
      button.style.cursor = 'progress';
      if (dim) {
        // Dim only. Leave disabled and the description unchanged.
        button.classList.toggle('busy-dim', shown);
        return;
      }
      if (!saved.has(button)) saved.set(button, { disabled: control.disabled, title: button.title });
      const before = saved.get(button)!;
      control.disabled = true;
      button.classList.toggle('busy-shown', shown);
      button.title = titleNow ?? before.title;
      return;
    }
    const before = saved.get(button);
    if (before) {
      control.disabled = before.disabled;
      button.title = before.title;
      saved.delete(button);
    }
    button.removeAttribute('aria-busy');
    button.style.cursor = '';
    button.classList.remove('busy-shown', 'busy-dim');
  };
  const applyNow = (): void => { const button = resolve(); if (button) apply(button); };

  const announce = (): void => {
    ensureLiveRegion().textContent = titleNow ?? t('common.busy.working');
    liveOwner = owner;
  };

  /** Attach status once. Return false if there is nowhere to attach it so hidden status can announce it. */
  const showStatus = (text: string, startedAt: number): boolean => {
    if (statusEl) return true;
    const parent = text ? options.status?.() ?? null : null;
    if (!parent) return false;
    const line = document.createElement('p');
    line.className = 'busy-status';
    const fixed = document.createElement('span');
    fixed.setAttribute('role', 'status');
    fixed.textContent = text;
    const elapsed = document.createElement('span');
    elapsed.setAttribute('aria-hidden', 'true');
    line.append(fixed, elapsed);
    parent.append(line);
    statusEl = line;
    elapsedTimer = setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      if (seconds >= ELAPSED_AFTER_S) elapsed.textContent = ` · ${formatElapsed(seconds)}`;
    }, 1000);
    return true;
  };

  const showSection = (text: string, startedAt: number): void => {
    shown = true;
    shownAt = Date.now();
    applyNow();
    // If status has a separate delay, attach it then. Announce via hidden status here only if there is no mount point.
    if (statusAfter === undefined) { if (!showStatus(text, startedAt)) announce(); }
    else if (!text || !options.status) announce();
  };

  const beginSection = (text: string): void => {
    if (sectionOpen) return;
    sectionOpen = true;
    titleNow = text || t('common.busy.working');
    applyNow();
    if (!options.status) ensureLiveRegion();
    const startedAt = Date.now();
    showTimer = setTimeout(() => { showTimer = undefined; showSection(text, startedAt); }, ringAfter);
    if (statusAfter !== undefined && text && options.status) {
      statusTimer = setTimeout(() => { statusTimer = undefined; if (!showStatus(text, startedAt)) announce(); }, statusAfter);
    }
  };

  /** Move the single status label to its current parent after rerenders. Check only once per tick across multiple paints. */
  const keepStatus = (): void => {
    if (reattachQueued) return;
    reattachQueued = true;
    queueMicrotask(() => {
      reattachQueued = false;
      if (!statusEl || !running) return;
      const parent = options.status?.() ?? null;
      if (parent && statusEl.parentElement !== parent) parent.append(statusEl);
    });
  };

  const endSection = async (): Promise<void> => {
    if (!sectionOpen) return;
    sectionOpen = false;
    clearTimers();
    // Hide the spinner and progress label together after the minimum display time.
    if (shown) {
      const wait = MIN_SHOWN_MS - (Date.now() - shownAt);
      if (wait > 0) await new Promise<void>(done => { setTimeout(done, wait); });
    }
    statusEl?.remove();
    statusEl = null;
    if (liveOwner === owner) { if (liveRegion) liveRegion.textContent = ''; liveOwner = null; }
    shown = false;
    titleNow = null;
    applyNow();
  };

  const state: Busy = {
    get running() { return running; },
    paint(button) {
      if (!running) return;
      apply(button);
      if (statusEl) keepStatus();
    },
    forget(button) {
      const before = saved.get(button);
      if (before) { button.title = before.title; saved.delete(button); }
      button.removeAttribute('aria-busy');
      button.style.cursor = '';
      button.classList.remove('busy-shown', 'busy-dim');
    },
    async run<T>(work: (step: BusyStep) => Promise<T>, runOptions?: { manual?: boolean }): Promise<T | undefined> {
      if (running) return undefined;
      const manual = runOptions?.manual === true;
      const start = resolve();
      const hadFocus = Boolean(start) && document.activeElement === start;
      running = true;
      applyNow();
      const step: BusyStep = async (text, promise) => {
        if (!manual) return promise;
        beginSection(text);
        try { return await promise; } finally { await endSection(); }
      };
      if (!manual) beginSection('');
      try {
        return await work(step);
      } finally {
        try { await endSection(); } finally {
          const button = resolve();
          running = false;
          shown = false;
          titleNow = null;
          clearTimers();
          if (button) {
            apply(button);
            const active = document.activeElement;
            if (hadFocus && (!active || active === document.body)) button.focus();
          }
        }
      }
    },
  };
  return state;
}

export interface BusyGroup {
  running(key: string): boolean;
  /** Return undefined immediately if the same key is running, even under another role. */
  run<T>(key: string, role: string, work: (step: BusyStep) => Promise<T>, options?: { manual?: boolean }): Promise<T | undefined>;
  /** Call after computing the button's own disabled state. enabled indicates current clickability and defaults to true. */
  paint(key: string, role: string, el: HTMLElement, enabled?: () => boolean): void;
}

/** Store each button's current eligibility check in a WeakMap to avoid retaining buttons. */
const groupEnabled = new WeakMap<HTMLElement, () => boolean>();
let groupSeq = 0;

/** Group operations with multiple rerendered buttons, such as per-tab or per-card lists, by key (target) and role (button type). */
export interface BusyGroupOptions {
  look?: 'spin' | 'dim';
  root?: () => ParentNode;
  delay?: BusyDelay;
  /** Find the status parent from the active button, including replacements after rerender. Fall back to hidden status alone. */
  status?: (button: HTMLElement) => HTMLElement | null;
}

export function createBusyGroup(options: BusyGroupOptions = {}): BusyGroup {
  const look = options.look ?? 'spin';
  const spin = look === 'spin';
  const id = ++groupSeq;
  const records = new Map<string, { role: string; busy: Busy }>();
  const selector = (key: string): string => `[data-busy="${CSS.escape(`${id}|${key}`)}"]`;
  // Pass the button's document as root when rendered elsewhere, such as a separate browser window.
  const root = (): ParentNode => options.root?.() ?? document;
  const find = (key: string): NodeListOf<HTMLElement> => root().querySelectorAll<HTMLElement>(selector(key));

  return {
    running: key => records.has(key),
    paint(key, role, el, enabled) {
      // Clear old styling when reusing a button for another target, such as a generated image header. Cleanup by the previous key will miss it.
      const before = el.getAttribute('data-busy');
      const prefix = `${id}|`;
      if (before && before !== `${id}|${key}` && before.startsWith(prefix)) records.get(before.slice(prefix.length))?.busy.forget(el);
      el.setAttribute('data-busy', `${id}|${key}`);
      el.setAttribute('data-busy-role', role);
      if (enabled) groupEnabled.set(el, enabled); else groupEnabled.delete(el);
      const record = records.get(key);
      if (!record) return;
      if (record.role === role) record.busy.paint(el);
      else if (spin) (el as HTMLButtonElement).disabled = true;
    },
    async run<T>(key: string, role: string, work: (step: BusyStep) => Promise<T>, runOptions?: { manual?: boolean }): Promise<T | undefined> {
      if (records.has(key)) return undefined;
      const current = (): HTMLElement | null => root().querySelector<HTMLElement>(`${selector(key)}[data-busy-role="${CSS.escape(role)}"]`);
      const statusOf = options.status;
      const busy = createBusy(current, {
        look,
        ...(options.delay ? { delay: options.delay } : {}),
        ...(statusOf ? { status: () => { const button = current(); return button ? statusOf(button) : null; } } : {}),
      });
      records.set(key, { role, busy });
      if (spin) {
        find(key).forEach(el => { if (el.getAttribute('data-busy-role') !== role) (el as HTMLButtonElement).disabled = true; });
      }
      try {
        return await busy.run(work, runOptions);
      } finally {
        records.delete(key);
        if (spin) {
          find(key).forEach(el => { (el as HTMLButtonElement).disabled = !(groupEnabled.get(el)?.() ?? true); });
        }
      }
    },
  };
}
