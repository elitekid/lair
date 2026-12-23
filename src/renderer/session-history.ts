// One app-wide history for back and forward navigation between chats.
// Never import state.ts or app here. Query pane and chat state only through the probe registered by state.ts.

export type NavDir = 'back' | 'forward';
export type NavOrigin = 'dom' | 'command';

/** History interface for reading and changing panes and chats. state.ts registers once at startup. */
export interface NavProbe {
  paneExists(paneId: string): boolean;
  isChatPane(paneId: string): boolean;
  sessionLive(sessionId: string): boolean;
  /** Current pane set ID. Replay only matching entries since pane IDs can repeat across sets. */
  currentSet(): string;
  /** Is the chat open in another pane of this set or in another set? */
  shownInOtherPane(sessionId: string, paneId: string): boolean;
  apply(paneId: string, sessionId: string): void;
  focus(paneId: string): void;
}

/** One pane's chat change. setId identifies its set at that time. */
interface NavEntry { setId: string; paneId: string; from: string; to: string }

const LIMIT = 50;
/** Window in milliseconds for duplicate same-direction requests from different sources. */
const DUPLICATE_MS = 150;

let probe: NavProbe | null = null;
const entries: NavEntry[] = [];
/** Absolute index of entries[0]. Increases when capacity eviction removes leading entries. */
let base = 0;
/** Absolute cursor from base through base + entries.length inclusive. Smaller indices have already been traversed. */
let cursor = 0;
/** Increment whenever history or cursor changes. */
let version = 0;
/** Increment on each invalidateNav call for snapshot updates or pane chat changes. */
let epoch = 0;
/** Increment on pane layout changes including opening, closing and changing chats. */
let paneAssignment = 0;
/** True during replay. Suppress recordNav and notify only once at completion. */
let replaying = false;

const changeListeners = new Set<() => void>();
const pushListeners = new Set<(cursor: number) => void>();
/** Map pane IDs to the chat and set left when clearing to a new chat screen. */
const pending = new Map<string, { setId: string; sessionId: string }>();

export function setNavProbe(next: NavProbe): void { probe = next; }

export function navCursor(): number { return cursor; }
export function navBase(): number { return base; }
/** End index (furthest forward cursor) used by web navigation to detect the boundary. */
export function navEnd(): number { return base + entries.length; }

export function onNavChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}
export function onNavPush(listener: (cursor: number) => void): () => void {
  pushListeners.add(listener);
  return () => { pushListeners.delete(listener); };
}
function notifyChange() { for (const listener of [...changeListeners]) listener(); }

/** Mark a pane layout change. invalidateNav handles notification. */
export function bumpPaneAssignment(): void { paneAssignment += 1; }

/**
 * Mark snapshot or layout changes. Notify only on actual navigation button availability changes. Skip computation for empty history.
 * This runs on every state update, so notify only on changes and recompute just two plans once.
 */
export function invalidateNav(): void {
  epoch += 1;
  if (entries.length === 0 || replaying) return;
  const before = `${memoBack !== null}${memoForward !== null}`;
  const key = `${version}:${epoch}:${paneAssignment}`;
  if (key !== memoKey) { memoKey = key; memoBack = backTarget(); memoForward = forwardTarget(); }
  if (before !== `${memoBack !== null}${memoForward !== null}`) notifyChange();
}

/** Record session replacements and discard forward history beyond the cursor. */
export function recordNav(paneId: string, from: string, to: string): void {
  if (replaying || from === to) return;
  entries.length = Math.max(0, cursor - base);
  entries.push({ setId: probe?.currentSet() ?? '', paneId, from, to });
  if (entries.length > LIMIT) { entries.shift(); base += 1; }
  cursor = base + entries.length;
  version += 1;
  for (const listener of [...pushListeners]) listener(cursor);
  notifyChange();
}

/** Chat IDs in history for single-pass liveness checks in state.ts. History is capped at 50. */
export function navIds(): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) { ids.add(entry.from); ids.add(entry.to); }
  return ids;
}

export function notePendingFrom(paneId: string, sessionId: string): void { pending.set(paneId, { setId: probe?.currentSet() ?? '', sessionId }); }
/** Return only departures from the same set to avoid linking another set's same-numbered pane into this history. */
export function takePendingFrom(paneId: string): string | null {
  const found = pending.get(paneId);
  pending.delete(paneId);
  return found && found.setId === (probe?.currentSet() ?? '') ? found.sessionId : null;
}
export function clearPending(paneId: string): void { pending.delete(paneId); }

/** When sync renumbers the current set to its backend ID without changing layout, migrate its history and pending values and report button availability again. */
export function renameNavSet(from: string, to: string): void {
  if (from === to) return;
  for (const entry of entries) if (entry.setId === from) entry.setId = to;
  for (const value of pending.values()) if (value.setId === from) value.setId = to;
  version += 1;
  invalidateNav();
}

/** Can this pane display this chat? Never replay entries from other sets even with matching pane IDs. */
function playable(entry: NavEntry, sessionId: string, setId: string): boolean {
  return Boolean(probe && entry.setId === setId && probe.paneExists(entry.paneId) && probe.isChatPane(entry.paneId) && probe.sessionLive(sessionId) && !probe.shownInOtherPane(sessionId, entry.paneId));
}

/** Back target is the first replayable index scanning backward from immediately before the cursor, or null. */
function backTarget(): number | null {
  const setId = probe?.currentSet() ?? '';
  for (let number = cursor - 1; number >= base; number -= 1) {
    const entry = entries[number - base];
    if (playable(entry, entry.from, setId)) return number;
  }
  return null;
}

/** Forward target is one past the first replayable index scanning forward from the cursor, or null. */
function forwardTarget(): number | null {
  const setId = probe?.currentSet() ?? '';
  for (let number = cursor; number < base + entries.length; number += 1) {
    const entry = entries[number - base];
    if (playable(entry, entry.to, setId)) return number + 1;
  }
  return null;
}

let memoKey = '';
let memoBack: number | null = null;
let memoForward: number | null = null;

/** Compute once per combination of history version, state update and layout revision without moving the cursor. */
function plan(dir: NavDir): number | null {
  const key = `${version}:${epoch}:${paneAssignment}`;
  if (key !== memoKey) {
    memoKey = key;
    memoBack = backTarget();
    memoForward = forwardTarget();
  }
  return dir === 'back' ? memoBack : memoForward;
}

// Previews add no history and intercept only back navigation while open.
let peekBack: (() => void) | undefined;
export function setPeekBack(close?: () => void): void {
  peekBack = close;
  notifyChange();
}

export function closePeekOnBack(): boolean {
  if (!peekBack) return false;
  peekBack();
  return true;
}

export function canNav(dir: NavDir): boolean {
  return peekBack ? dir === 'back' : plan(dir) !== null;
}

let lastDir: NavDir | null = null;
let lastOrigin: NavOrigin | null = null;
let lastAt = 0;

/** Drop the later same-direction request from another source within 150 ms. Do nothing without a destination. */
export function requestNav(dir: NavDir, origin: NavOrigin): void {
  const now = performance.now();
  if (lastDir === dir && lastOrigin !== origin && now - lastAt < DUPLICATE_MS) return;
  lastDir = dir; lastOrigin = origin; lastAt = now;
  if (dir === 'back' ? closePeekOnBack() : peekBack) return;
  const target = plan(dir);
  if (target === null) return;
  seekDriver(target);
}

let seekDriver: (targetCursor: number) => void = target => { seekTo(target); };
/** Override navigation execution (history.go on web). null restores seekTo. */
export function setSeekDriver(driver: ((targetCursor: number) => void) | null): void {
  seekDriver = driver ?? (target => { seekTo(target); });
}

/** Collect only current-set entries with existing chat panes and live chats. Check occupancy during application while varying pane order. */
function viable(entry: NavEntry, sessionId: string, setId: string): boolean {
  return Boolean(probe && entry.setId === setId && probe.paneExists(entry.paneId) && probe.isChatPane(entry.paneId) && probe.sessionLive(sessionId));
}

/** Move cursor to target and apply each pane's final chat once across the range. Skip unplayable entries. Return count of panes actually changed. */
export function seekTo(targetCursor: number): number {
  const target = Math.min(Math.max(targetCursor, base), base + entries.length);
  if (target === cursor) return 0;
  // Collect candidates per pane in encounter order. Prefer the last and fall back to earlier ones if another pane occupies it.
  const wants = new Map<string, string[]>();
  const setId = probe?.currentSet() ?? '';
  const want = (entry: NavEntry, sessionId: string) => {
    if (!viable(entry, sessionId, setId)) return;
    const list = wants.get(entry.paneId);
    if (list) list.push(sessionId); else wants.set(entry.paneId, [sessionId]);
  };
  if (target < cursor) {
    for (let number = cursor - 1; number >= target; number -= 1) want(entries[number - base], entries[number - base].from);
  } else {
    for (let number = cursor; number < target; number += 1) want(entries[number - base], entries[number - base].to);
  }
  let applied = 0;
  replaying = true;
  try {
    // Retry panes with all candidates occupied since earlier changes may free chats. Skip remaining panes when progress stops.
    let waiting = [...wants];
    let focusPane: string | null = null;
    while (waiting.length && probe) {
      const blocked: [string, string[]][] = [];
      for (const [paneId, candidates] of waiting) {
        if (!probe.paneExists(paneId) || !probe.isChatPane(paneId)) continue;
        let pick: string | null = null;
        for (let index = candidates.length - 1; index >= 0; index -= 1) {
          if (!probe.shownInOtherPane(candidates[index], paneId)) { pick = candidates[index]; break; }
        }
        if (pick === null) { blocked.push([paneId, candidates]); continue; }
        probe.apply(paneId, pick);
        focusPane = paneId;
        applied += 1;
      }
      if (blocked.length === waiting.length) break;
      waiting = blocked;
    }
    if (focusPane) probe?.focus(focusPane);
  } finally {
    replaying = false;
  }
  cursor = target;
  version += 1;
  notifyChange();
  return applied;
}
