import type { PreviewTab } from '../shared/contracts.js';

/** Use desktop order within the project when available. Preserve current order on ties because per-tab reorder events can briefly overlap. */
export function sortByOrder(list: PreviewTab[]): void {
  if (!list.some(tab => tab.order !== undefined)) return;
  const at = new Map(list.map((tab, index) => [tab.id, index]));
  list.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || at.get(a.id)! - at.get(b.id)!);
}
