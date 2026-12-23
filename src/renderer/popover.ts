import { closeContextMenu, isContextMenuOpen, setContextMenuPopoverHook } from './context-menu.js';

// Manage only the open lifetime of button or input popovers without creating or moving DOM.
// Handle outside clicks, Escape, anchor removal and resize positioning. Allow one popover at a time, mutually exclusive with shared context menus.

export type PopoverCloseReason = 'escape' | 'outside' | 'detached' | 'replaced' | 'external';

export interface PopoverOptions {
  /** Anchor such as the opener. Treat as inside and close on detachment */
  anchor: HTMLElement;
  /** Content already created and shown by the caller. Treat as inside */
  content: HTMLElement;
  /** Called exactly once on every close path after observers are removed */
  onClose: (reason: PopoverCloseReason) => void;
  /** Reposition once on open, on window resize and when observed elements resize */
  place?: () => void;
  /** Additional elements considered inside, such as another chip opening the same popup */
  inside?: readonly Element[];
  /** Call place when these elements resize. Skip observation for empty lists or missing place */
  observe?: readonly Element[];
  /** Restore focus here on Escape. Default to anchor, null skips restoration */
  returnFocus?: HTMLElement | null;
  /** Default false ignores Escape during IME composition such as Korean (isComposing or keyCode 229) */
  escapeWhileComposing?: boolean;
  /** Default 'close' closes on anchor detachment. 'keep' skips detachment monitoring across redraws */
  detached?: 'close' | 'keep';
}

export interface PopoverHandle {
  /** Whether this handle's popover remains open */
  readonly open: boolean;
  /** Default 'external'. Ignore if closed or another popover is open */
  close(reason?: PopoverCloseReason): void;
  /** Replace anchor or content elements after redraw */
  rebind(anchor: HTMLElement, content?: HTMLElement): void;
  /** Call place once only while open */
  reposition(): void;
}

interface OpenState {
  handle: PopoverHandle;
  options: PopoverOptions;
  anchor: HTMLElement;
  content: HTMLElement;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
  resize: ResizeObserver | null;
  mutation: MutationObserver | null;
}

/** At most one popover can be open across the module. */
let current: OpenState | null = null;
let generation = 0;

setContextMenuPopoverHook({ close: () => closePopover('replaced'), open: isPopoverOpen });

export function isPopoverOpen(): boolean {
  return current !== null;
}

/** Increment on open, close and closePopover to detect intervening changes during async requests. */
export function popoverGeneration(): number {
  return generation;
}

/** Close the current popover. Advance the generation even if none is open. */
export function closePopover(reason: PopoverCloseReason = 'external'): void {
  if (!current) {
    generation++;
    return;
  }
  closeState(current, reason);
}

function closeState(state: OpenState, reason: PopoverCloseReason): void {
  if (current !== state) return;
  current = null;
  state.abort.abort();
  if (state.timer !== null) clearTimeout(state.timer);
  state.timer = null;
  state.resize?.disconnect();
  state.mutation?.disconnect();
  generation++;
  if (reason === 'escape') {
    const target = state.options.returnFocus === undefined ? state.anchor : state.options.returnFocus;
    if (target?.isConnected) target.focus({ preventScroll: true });
  }
  try { state.options.onClose(reason); } catch (error) { console.error('popover onClose failed', error); }
}

/** Watch only child removals along the anchor ancestor chain from parentNode to documentElement. Skip subtree observation. */
function watchDetach(state: OpenState): void {
  const root = state.anchor.ownerDocument.documentElement;
  const mutation = state.mutation ?? new MutationObserver(() => {
    if (current === state && !state.anchor.isConnected) closeState(state, 'detached');
  });
  state.mutation = mutation;
  for (let node: Node | null = state.anchor.parentNode; node; node = node.parentNode) {
    mutation.observe(node, { childList: true });
    if (node === root) break;
  }
}

function isNode(value: EventTarget | null): value is Node {
  return value !== null && typeof (value as Node).nodeType === 'number';
}

export function openPopover(options: PopoverOptions): PopoverHandle | null {
  generation++;
  if (!options.anchor.isConnected) return null;
  // Close the menu and previous popover. Abort this opening if their close callbacks opened a new menu or popover.
  const prior = current;
  closeContextMenu();
  if (current !== prior || isContextMenuOpen()) return null;
  if (current) closeState(current, 'replaced');
  if (current || isContextMenuOpen()) return null;
  // Close callbacks may have detached the anchor.
  if (!options.anchor.isConnected) return null;

  const doc = options.anchor.ownerDocument;
  const view = doc.defaultView ?? window;
  const abort = new AbortController();
  const { signal } = abort;
  const handle: PopoverHandle = {
    get open() { return current?.handle === handle; },
    close(reason = 'external') {
      if (current?.handle === handle) closeState(current, reason);
    },
    rebind(anchor, content) {
      const state = current;
      if (!state || state.handle !== handle) return;
      state.anchor = anchor;
      if (content) state.content = content;
      // disconnect discards queued mutations too, preventing redraw records from closing against the new anchor.
      state.mutation?.disconnect();
      if (options.detached === 'keep') return;
      if (!anchor.isConnected) {
        closeState(state, 'detached');
        return;
      }
      watchDetach(state);
    },
    reposition() {
      if (current?.handle === handle) current.options.place?.();
    },
  };
  const state: OpenState = {
    handle, options, anchor: options.anchor, content: options.content,
    abort, timer: null, resize: null, mutation: null,
  };
  current = state;

  const { place } = options;
  if (place) view.addEventListener('resize', () => place(), { signal });
  if (place && options.observe?.length) {
    state.resize = new ResizeObserver(() => place());
    for (const el of options.observe) state.resize.observe(el);
  }
  if (options.detached !== 'keep') watchDetach(state);
  if (place) place();
  if (current !== state) return handle;

  // Defer one task so the opening click or key cannot immediately close it.
  state.timer = setTimeout(() => {
    state.timer = null;
    if (signal.aborted) return;
    doc.addEventListener('pointerdown', event => {
      const target = event.target;
      if (!isNode(target) || !target.isConnected) return;
      if (state.content.contains(target) || state.anchor.contains(target)) return;
      if (options.inside?.some(el => el.contains(target))) return;
      closeState(state, 'outside');
    }, { capture: true, signal });
    doc.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      if (!options.escapeWhileComposing && (event.isComposing || event.keyCode === 229)) return;
      event.preventDefault();
      event.stopPropagation();
      closeState(state, 'escape');
    }, { capture: true, signal });
  }, 0);
  return handle;
}
