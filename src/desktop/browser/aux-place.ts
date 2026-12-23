// Adjust detached window placement.
// Read only Electron screen data and keep no state.
import { screen } from 'electron';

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
export function primaryFit(bounds: Rect): Rect {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height };
}
/** Move to the primary display if no screen intersects the strip. Otherwise return the same object. */
export const keepOnScreen = (bounds: Rect): Rect => bandFits(bounds) ? bounds : primaryFit(bounds);
