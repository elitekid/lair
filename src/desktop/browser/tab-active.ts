import type { PreviewTab } from '../../shared/preview-tab';

// Track the last visible user tab per window. Read active (index in saved tabs) to reselect it on restart.
// tab-store recordKey separates window ordinals. Preserve legacy restoration when active is absent.

/** Subset of tab-store ProjectRecord used here. */
interface SavedTabs { tabs: string[]; pins?: number[]; active?: number }

/** Read active, treating anything except a nonnegative integer as absent. */
export function readActive(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

/** Keep saved order but open the active tab last. During restoration browser-agent-reveal (whileReading) skips incoming tabs and selects by the latest lastUsed from reopened. */
export function restoreOrder(saved: SavedTabs): Array<[number, string]> {
  const order = [...saved.tabs.entries()];
  const at = saved.active;
  if (at === undefined || at >= order.length) return order;
  return [...order.filter(([index]) => index !== at), order[at]!];
}

export function createActiveTabs<T extends { info: PreviewTab; closed: boolean }>(deps: {
  list(projectKey: string): T[];
  move(tab: T, toIndex: number): void;
  setPinned(tab: T, on: boolean): void;
  notify(tab: T): void;
  save(projectKey: string): void;
}) {
  /** Last visible user tab ID per project in this window. */
  const active = new Map<string, string>();
  /** Saved position to opened tab for the project being restored. */
  const reopening = new Map<string, Map<number, T>>();
  return {
    /** Called by show for each visible tab. Update last use and save only when the unassigned tab changes. */
    shown(tab: T): void {
      tab.info.lastUsed = Date.now();
      if (tab.info.ownerSessionId || active.get(tab.info.projectKey) === tab.info.id) return;
      active.set(tab.info.projectKey, tab.info.id);
      deps.save(tab.info.projectKey);
    },
    /** Active index among user tabs being saved (owned), or undefined if absent or excluded. */
    indexIn(projectKey: string, owned: readonly T[]): number | undefined {
      const id = active.get(projectKey);
      const at = id ? owned.findIndex(tab => tab.info.id === id) : -1;
      return at < 0 ? undefined : at;
    },
    /** Restore pinning. Move the active tab (opened last by restoreOrder) to its saved position and mark it most recently used. */
    reopened(projectKey: string, tab: T, index: number, saved: SavedTabs): void {
      if (saved.pins?.includes(index)) deps.setPinned(tab, true);
      const opened = reopening.get(projectKey) ?? new Map<number, T>();
      opened.set(index, tab);
      reopening.set(projectKey, opened);
      if (index !== saved.active) return;
      // Insert before the next restored tab in saved order, or leave at the end if none follows.
      let after: T | undefined;
      let afterIndex = Infinity;
      for (const [at, other] of opened) if (at > index && at < afterIndex && !other.closed) { after = other; afterIndex = at; }
      if (after) deps.move(tab, after.info.order ?? 0);
      // Give it the latest timestamp so the renderer fallback (lastUserTab) selects it.
      let latest = Date.now();
      for (const other of deps.list(projectKey)) if (other !== tab && other.info.lastUsed >= latest) latest = other.info.lastUsed + 1;
      tab.info.lastUsed = latest;
      active.set(projectKey, tab.info.id);
      deps.notify(tab);
    },
    /** After marking the project restored, clear temporary mappings and reconcile saved state. */
    restoreDone(projectKey: string): void {
      reopening.delete(projectKey);
      deps.save(projectKey);
    },
  };
}
