/**
 * Close the startup gate while local windows show initial choices, connection or preparation.
 * Header buttons, menus, shortcuts, palette, notifications, drops and settings workspace links must check here before any action,
 * including settings exit checks. When blocked change nothing and show one line on the foremost settings or startup screen.
 * Avoid circular UI imports. Startup injects checks, notices, focus targets and connection navigation.
 */
interface StartGateHooks {
  closed(): boolean;
  tell(): void;
  focus(): HTMLElement | null;
  canConnect(): boolean;
  connect(): boolean;
}

let hooks: StartGateHooks = { closed: () => false, tell: () => undefined, focus: () => null, canConnect: () => false, connect: () => false };

export function wireStartGate(next: StartGateHooks): void { hooks = next; }

/** Is startup visible and blocking? Also used for pane visibility checks. */
export function startGateClosed(): boolean { return hooks.closed(); }

/** When closed show one line on the front surface and return true. Callers must then do nothing. */
export function startBlocked(): boolean {
  if (!hooks.closed()) return false;
  hooks.tell();
  return true;
}

/** Restore focus after settings or confirmation to the last startup control or first choice. No target when open. */
export function startFocus(): HTMLElement | null { return hooks.closed() ? hooks.focus() : null; }

/**
 * Accept connection menu actions on choice and connection screens only. Return false during preparation. If settings cover startup, check before leaving
 * to preserve settings and drafts when navigation is unavailable.
 */
export function startCanConnect(): boolean { return hooks.closed() && hooks.canConnect(); }
/** Navigate to startup connection from the menu. Return false when unavailable. */
export function startMenuConnect(): boolean { return startCanConnect() && hooks.connect(); }

/** Dim blocked header buttons during startup except settings. Show one line on click. */
export const START_GATED = '#sidebar-toggle, #palette-btn, #git-btn, #browser-btn, #attention-btn, #file-btn, #pane-split-btn, #new-chat-btn, .logo';
