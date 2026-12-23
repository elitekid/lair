// Hide macOS traffic lights during full-window overlays for enlarged images, action history or board videos.
// On Windows set window-covered on the document so CSS hides renderer title bar buttons visible through translucent overlays.
// Restore controls only after the last stacked overlay closes.
// Immediate removal lets a quick second click reach underlying title bar actions including new chat and Windows Close.
// For mouse dismissals restore immediately on all platforms and briefly retain only a transparent shield.

/** Covers default double-click intervals of 500ms on macOS and 400ms on GNOME and KDE. Also absorbs one intentional click during that time. */
const SHIELD_MS = 500;

let covers = 0;
let pendingRestore: { timer: number; shield: HTMLElement } | null = null;

function cancelPendingRestore(): void {
  if (!pendingRestore) return;
  window.clearTimeout(pendingRestore.timer);
  pendingRestore.shield.remove();
  pendingRestore = null;
}

/** Call on opening and invoke the returned function on close. Repeated calls take effect only once. */
export function coverWindowButtons(): () => void {
  // Cancel any deferred restoration when a new overlay opens.
  cancelPendingRestore();
  covers += 1;
  if (covers === 1) {
    document.documentElement.classList.add('window-covered');
    window.lair?.setWindowButtonsHidden?.(true);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    covers -= 1;
    if (covers !== 0) return;
    const restore = () => {
      document.documentElement.classList.remove('window-covered');
      window.lair?.setWindowButtonsHidden?.(false);
    };
    // Use window.event to inspect input centrally without adding parameters to every close path across three overlays.
    // PointerEvent extends MouseEvent. Nonmouse dismissals such as Esc or programmatic closes from AI commands or pane changes
    // have no second click so restore immediately without shielding or delay.
    if (!(window.event instanceof MouseEvent)) {
      restore();
      return;
    }
    restore();
    // Cancel cleanup on new overlays. Reload or crash discards it with the page
    // and closing the window ends it too.
    cancelPendingRestore();
    const shield = document.createElement('div');
    shield.className = 'window-cover-shield';
    shield.setAttribute('aria-hidden', 'true');
    document.body.appendChild(shield);
    const timer = window.setTimeout(() => cancelPendingRestore(), SHIELD_MS);
    pendingRestore = { timer, shield };
  };
}
