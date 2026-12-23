// Pure placement logic shared by the backend and UI for cards added without coordinates.

/** Spacing between cards and along board edges in pixels. */
export const BOARD_PICK_GAP = 16;

// Place new cards beside or below the bottommost card. Leave gaps above it open.
export function freeBoardSpot(cards: ReadonlyArray<{ x: number; y: number; w: number; h: number }>, w: number, h: number, limit: number): { x: number; y: number } {
  const right = Math.max(limit, w + 48);
  let bottom = 0;
  let top = 0;
  for (const card of cards) {
    if (card.y + card.h > bottom) {
      bottom = card.y + card.h;
      top = card.y;
    }
  }
  for (let y = Math.max(BOARD_PICK_GAP, top); y < bottom; y += 24) {
    for (let x = BOARD_PICK_GAP; x + w <= right || x === BOARD_PICK_GAP; x += 24) {
      if (!cards.some(card => x < card.x + card.w && x + w > card.x && y < card.y + card.h && y + h > card.y)) return { x, y };
      if (x + 24 + w > right) break;
    }
  }
  return { x: BOARD_PICK_GAP, y: bottom + BOARD_PICK_GAP };
}
