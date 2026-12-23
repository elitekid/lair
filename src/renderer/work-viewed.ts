// Compact view adds a viewed image count and small thumbnails below the work row.
// Reuse viewedImageSlot from activity.ts for preview loading, thumbnails and enlargement.
// Create slots with open=false. Populate previously fetched images immediately and load others near the viewport via viewed-image-seen animation.
import type { Session, Turn } from '../shared/contracts.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { node } from './util.js';

/** Thumbnail limit. Show only the first few on overflow and report total count in the heading. */
const THUMBS_MAX = 3;

export interface ViewedImage { sessionId: string; turnId: string; activityId: string; path: string }
export interface ViewedImageGroup { rows: readonly ViewedImage[]; missed: Set<string> }

/** Have chat.ts supply components as in work-line.ts to avoid circular imports from calling activity.ts directly. */
export interface ViewedDeps {
  viewedImageSlot: (image: ViewedImage, open: boolean, group: ViewedImageGroup) => HTMLElement | null;
}

/** AI-viewed images row with one latest entry per path, or null if none. */
export function viewedImagesRow(session: Pick<Session, 'id'>, turn: Turn, running: boolean, deps: ViewedDeps, all = false): HTMLElement | null {
  const list = turn.activity ?? [];
  const seen = new Set<string>();
  const rows: ViewedImage[] = [];
  // Scan newest first to deduplicate paths, then restore opening order for display.
  for (let index = list.length - 1; index >= 0; index--) {
    const entry = list[index];
    if (entry.status !== 'completed' || !entry.imagePath || seen.has(entry.imagePath)) continue;
    seen.add(entry.imagePath);
    rows.push({ sessionId: session.id, turnId: turn.id, activityId: entry.id, path: entry.imagePath });
  }
  if (!rows.length) return null;
  rows.reverse();
  const row = node('div', `work-viewed-row${running ? ' is-running' : ''}`);
  row.dataset.total = String(rows.length);
  const thumbs = node('span', 'work-thumbs');
  const group: ViewedImageGroup = { rows, missed: new Set() };
  for (const item of all ? rows : rows.slice(-THUMBS_MAX)) {
    const slot = deps.viewedImageSlot(item, false, group);
    if (!slot) continue;
    slot.classList.add('work-thumb');
    thumbs.append(slot);
  }
  if (!thumbs.childElementCount) return null;
  if (group.missed.size) row.dataset.missed = String(group.missed.size);
  row.append(thumbs, node('span', 'work-viewed-label', convoText('convo.progress.images') + ' ' + (rows.length - group.missed.size)));
  return row;
}

/** Pass the parent row when removing a failed thumbnail slot. Count only readable images, remove empty rows and do nothing outside viewed image rows. */
export function viewedImageMissed(parent: Element | null, missed: number) {
  const row = parent?.closest<HTMLElement>('.work-viewed-row');
  if (!row) return;
  row.dataset.missed = String(missed);
  const left = Number(row.dataset.total) - missed;
  // Remove the row when all visible thumbnails (latest three) disappear even if the count remains positive.
  if (left <= 0 || !row.querySelector('.work-thumb')) { row.remove(); return; }
  const label = row.querySelector('.work-viewed-label');
  if (label) label.textContent = convoText('convo.progress.images') + ' ' + left;
}
