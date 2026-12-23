// Adjust macOS traffic light positions for UI zoom because native window controls stay the same size while web content scales.
// On Windows the UI draws matching controls at the right end of the header.
// 48 matches --header-height in ui-style-main.css and ui-style-line.css.
import type { BrowserWindow } from 'electron';
import { release } from 'node:os';

/** Center macOS traffic lights vertically in the header (48 CSS px times zoom). Buttons measure 14 px on Tahoe (Darwin 25) and later and 16 px earlier. */
export function macButtonPosition(zoom: number): { x: number; y: number } {
  const buttonHeight = Number(release().split('.')[0]) >= 25 ? 14 : 16;
  return { x: 18, y: Math.round((48 * zoom - buttonHeight) / 2) };
}

/**
 * Hide macOS traffic lights while a full-window overlay is open and restore them on close.
 * Windows overlays already cover the controls drawn by the UI.
 * Linux uses system window frames and requires no adjustment.
 */
export function setWindowButtonsHidden(window: BrowserWindow, hidden: boolean): void {
  if (process.platform !== 'darwin') return;
  window.setWindowButtonVisibility(!hidden);
  // Reapply the saved position on show because Tahoe rendered y:17 at y:9.
  const position = hidden ? null : window.getWindowButtonPosition();
  if (position) window.setWindowButtonPosition(position);
}

export function fitWindowButtons(window: BrowserWindow, zoom: number): void {
  if (process.platform === 'darwin') window.setWindowButtonPosition(macButtonPosition(zoom));
}
