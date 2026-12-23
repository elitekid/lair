// Desktop mouse side buttons navigate conversation history. Leave web workspaces to native browser handling.
// Forward only button numbers. requestNav in session-history.ts plans navigation and deduplicates within 150 ms.
import { requestNav } from './session-history.js';
import { remoteScreenOpen } from './remote-screen.js';
import { isWebClient } from './web-notify.js';

/** Leave side buttons inside browser relay areas, remote screens and text inputs to those surfaces. */
const SKIP_TARGET = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, [class*="browser-relay"]';

function onMouseUp(event: MouseEvent) {
  if (event.button !== 3 && event.button !== 4) return;
  // Foreground remote screens own side buttons, matching the command path guard.
  if (remoteScreenOpen()) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(SKIP_TARGET)) return;
  event.preventDefault();
  requestNav(event.button === 3 ? 'back' : 'forward', 'dom');
}

/** Attach one listener and return its disposer. Attach nothing on web workspaces. */
export function wireSessionHistoryInput(): () => void {
  if (isWebClient()) return () => {};
  window.addEventListener('mouseup', onMouseUp);
  return () => window.removeEventListener('mouseup', onMouseUp);
}
