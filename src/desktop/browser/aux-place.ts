// Adjust detached window placement.
// Read only Electron screen data and keep no state.
import { screen, type BrowserWindow } from 'electron';
import { WINDOW_DEFAULT, WINDOW_MIN } from './window-file';

type Rect = Electron.Rectangle;

const TITLE_BAND = 32;
const TITLE_EDGE = 40;
const TITLE_MIN_WIDTH = 100;

// Require at least 100 DIP of horizontal overlap between a display workArea and the top 32 DIP title strip excluding 40 DIP at each end.
function bandFits(bounds: Rect): boolean {
  const left = bounds.x + TITLE_EDGE;
  const right = bounds.x + bounds.width - TITLE_EDGE;
  return screen.getAllDisplays().some(display => {
    const area = display.workArea;
    if (bounds.y < area.y || bounds.y + TITLE_BAND > area.y + area.height) return false;
    return Math.min(right, area.x + area.width) - Math.max(left, area.x) >= TITLE_MIN_WIDTH;
  });
}
/** Center in the primary workArea and shrink to fit. */
function primaryFit(bounds: Rect): Rect {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height };
}
/** Move to the primary display if no screen intersects the strip. Otherwise return the same object. */
const keepOnScreen = (bounds: Rect): Rect => bandFits(bounds) ? bounds : primaryFit(bounds);

/** Move to the primary display when forced or when the title strip is offscreen after monitor removal or restoration. */
export function placeDetached(win: BrowserWindow, force: boolean): void {
  if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  if (force && win.isMaximized()) win.unmaximize();
  const bounds = win.getBounds();
  const next = force ? primaryFit(bounds) : keepOnScreen(bounds);
  if (next !== bounds) win.setBounds(next);
}
/** Use saved bounds adjusted to fit onscreen, otherwise center on the main window's display. */
export function detachedBounds(saved: Rect | null, main: BrowserWindow): Rect {
  if (saved) return keepOnScreen({ ...saved, width: Math.max(WINDOW_MIN.width, saved.width), height: Math.max(WINDOW_MIN.height, saved.height) });
  const area = screen.getDisplayMatching(main.getBounds()).workArea;
  const width = Math.min(WINDOW_DEFAULT.width, area.width);
  const height = Math.min(WINDOW_DEFAULT.height, area.height);
  return { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height };
}
