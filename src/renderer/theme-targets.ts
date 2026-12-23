// Apply individual pane set and conversation background images in this view.
// Reuse initial and broadcast snapshots from theme-custom.ts without another subscription. Map entries only for this view's host.
// Apply --bg-set-* to the visible .pane-grid and --bg-pane-* inline variables with data-target-bg to visible .pane-host elements with conversation backgrounds.
// Remove variables and markers from detached hidden sets, collapsed panes and panes excluded from single-pane mode to drop background-image and release decoded copies.
// app.ts render calls syncTargetBackgrounds for at most 16 pane Map lookups. Skip unchanged elements and avoid layout reads.
// The main process bakes blur into saved images. Skip CSS filters and set blur to 0px.
// Only local and connected windows run pruneGoneTargets. Check conversations against a directly fetched sessionsComplete snapshot and sets against host-confirmed IDs and local window sets.
import { THEME_BG_FIT } from '../logic/theme-apply.js';
import { themeAssetUrl } from '../logic/theme-values.js';
import type { ThemeBackground, ThemeResult, ThemeTargetKind, ThemeTargetsFile } from '../shared/theme-catalog.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { toast } from './modals.js';
import { currentSetId, hostConfirmedSetIds, listSets, paneSetsSynced } from './pane-sets.js';
import { app } from './state.js';
import { sendTheme, themeErrorText } from './theme-actions.js';
import { isWebClient } from './web-notify.js';

/**
 * Use local for backgrounds in local windows and the destination ID in main process host format for connected windows.
 * Web reads and writes the host's local data subject to host connection permissions. Web never runs pruneGoneTargets.
 */
export function targetHost(): string | null {
  if (isWebClient()) return 'local';
  const remote = (window.lair as unknown as { remote?: { mode?: string; hostId?: string | null } } | undefined)?.remote;
  if (remote?.mode === 'remote') return remote.hostId ? `h-${remote.hostId}` : null;
  return 'local';
}

/** Whether this view can request background changes. Include web views where sendTheme returns internal if the bridge is absent. */
export const targetWritable = (): boolean => true;

const FIELDS = ['image', 'opacity', 'size', 'repeat', 'pos', 'blur'] as const;
/** Application marker used by theme-areas.css to enable the layer and opaque background. */
const MARK = 'targetBg';

/** Backgrounds for this host keyed by `${kind}:${id}`. */
let entries = new Map<string, ThemeBackground>();
let entriesRevision = -1;
/** Run pruneGoneTargets once on first receipt if requested before the first snapshot. */
let prunePending = false;
/** Track styled elements and applied value keys to skip unchanged writes and clean up detached elements. */
const decorated = new Map<HTMLElement, string>();

const keyOf = (kind: ThemeTargetKind, id: string): string => `${kind}:${id}`;

/** Synchronous background presence check for menu providers without IPC. */
export function hasTargetBackground(kind: ThemeTargetKind, id: string | undefined | null): boolean {
  return Boolean(id && entries.get(keyOf(kind, id))?.image);
}

/** Offer background removal only when a background exists and this view can modify it. */
export const canRemoveTargetBackground = (kind: ThemeTargetKind, id: string | undefined | null): boolean => targetWritable() && hasTargetBackground(kind, id);

/**
 * theme-custom.ts forwards each snapshot. Discard older targets revisions and sync immediately on changes.
 * Track targets revisions separately since backgrounds can change without a theme revision change.
 */
export function receiveTargets(targets: ThemeTargetsFile | null | undefined): void {
  if (!targets || !Array.isArray(targets.items) || typeof targets.revision !== 'number') return;
  // On rare repeated revisions rebuild only the Map. write skips unchanged elements.
  if (targets.revision < entriesRevision) return;
  entriesRevision = targets.revision;
  const host = targetHost();
  const next = new Map<string, ThemeBackground>();
  if (host) for (const item of targets.items) if (item.host === host && item.bg?.image) next.set(keyOf(item.kind, item.id), item.bg);
  entries = next;
  syncTargetBackgrounds();
  if (prunePending) {
    prunePending = false;
    pruneGoneTargets();
  }
}

function valuesOf(bg: ThemeBackground): Record<typeof FIELDS[number], string> {
  const fit = THEME_BG_FIT[bg.fit] ?? THEME_BG_FIT.cover;
  return {
    image: `url("${themeAssetUrl('target', bg.image ?? '', undefined, isWebClient())}")`, opacity: String(bg.opacity),
    size: fit.size, repeat: fit.repeat, pos: bg.position,
    // Blur is baked in at save time. Skip layer filters to avoid painting filters across 16 panes.
    blur: '0px',
  };
}

function prefixOf(element: HTMLElement): 'set' | 'pane' {
  return element.classList.contains('pane-grid') ? 'set' : 'pane';
}

function clear(element: HTMLElement): void {
  const prefix = prefixOf(element);
  for (const field of FIELDS) element.style.removeProperty(`--bg-${prefix}-${field}`);
  delete element.dataset[MARK];
  decorated.delete(element);
}

function write(element: HTMLElement, bg: ThemeBackground): void {
  const values = valuesOf(bg);
  const key = FIELDS.map(field => values[field]).join('|');
  if (decorated.get(element) === key) return;
  const prefix = prefixOf(element);
  for (const field of FIELDS) element.style.setProperty(`--bg-${prefix}-${field}`, values[field]);
  element.dataset[MARK] = '';
  decorated.set(element, key);
}

/**
 * Sync visible set and pane backgrounds on app.ts render and snapshot receipt.
 * Skip DOM access without backgrounds or styled elements. Two panes showing one conversation share the same image URL and decode once.
 */
export function syncTargetBackgrounds(): void {
  if (!entries.size && !decorated.size) return;
  const want = new Map<HTMLElement, ThemeBackground>();
  if (entries.size) {
    // panes.ts renderPanes creates one grid directly under #view-container. The new conversation welcome screen has none.
    const grid = document.getElementById('view-container')?.querySelector<HTMLElement>(':scope > .pane-grid') ?? null;
    const setBg = entries.get(keyOf('set', currentSetId()));
    if (grid && setBg) want.set(grid, setBg);
    for (const pane of app.panes) {
      const host = pane.host;
      // Skip detached panes cached in hidden sets, collapsed at narrow widths or excluded from single-pane mode.
      if (!host?.isConnected || pane.terminal || pane.showingNew || !pane.sessionId) continue;
      const bg = entries.get(keyOf('session', pane.sessionId));
      if (bg) want.set(host, bg);
    }
  }
  for (const element of [...decorated.keys()]) if (!want.has(element)) clear(element);
  for (const [element, bg] of want) write(element, bg);
}

/** Request removal for just this target. Notify the result and resync via broadcast. */
export async function removeTargetBackground(kind: ThemeTargetKind, id: string): Promise<void> {
  const host = targetHost();
  if (!host || !targetWritable()) return;
  const result: ThemeResult = await sendTheme({ op: 'target-background', host, kind, id, remove: true });
  if (result.ok) toast(panesText('panes.targetBg.removed'), 4000);
  else toast(panesText('panes.targetBg.failed', { reason: themeErrorText(result.code, result.limit) }), 5000);
}

/**
 * Ask the main process to clean up backgrounds only for backend-confirmed conversation or set deletions. Never call on archival.
 * The main process returns ok without recording missing entries. Skip sending if absent locally since most deletions have no background.
 */
export function forgetTarget(kind: ThemeTargetKind, id: string): void {
  const host = targetHost();
  if (!host || !targetWritable() || !entries.has(keyOf(kind, id))) return;
  void sendTheme({ op: 'target-forget', host, kind, id });
}

/** Collect background IDs by kind from current entries in one pass when fixing cleanup candidates. */
function idsOf(kind: ThemeTargetKind): Set<string> {
  const prefix = `${kind}:`;
  const ids = new Set<string>();
  for (const key of entries.keys()) if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
  return ids;
}

/**
 * Run once after app.ts openFirstScreen at startup to remove backgrounds absent from current set and conversation lists.
 * Conversation deletion via sidebar, AI or other devices becomes final only after undo expires. Sets also have multiple deletion paths, so avoid per-path hooks
 * and compare against surviving lists next startup. Until then deleted targets lack panes to display their backgrounds.
 * Local and connected windows (host 'h-<hostId>' with their own storage) handle cleanup. Skip web views because they use the host's own
 * storage (host 'local'). The host hides deleted conversations from web and accepts web target-forget only for visible conversations (desktop/remote-pc.ts).
 * The host's local window cleans that storage at startup using the complete list.
 * First freeze conversation candidates from current session IDs in entries. Immediately request one snapshot directly and compare only against its response to exclude earlier
 * requests and ensure idle windows also clean up. Require sessionsComplete supplied solely by backend/runtime.ts,
 * no snapshotDiff and an unchanged viewed computer before removing backgrounds for missing candidates. If the marker is absent (read-only connection,
 * pending undo or older host) or the request fails, delete nothing. Wait until next startup without retrying.
 * Keep this response out of app.snapshot and retain neither subscriptions nor snapshot references.
 * After applying authoritative backend sets (paneSetsSynced true), delete only sets absent from both the host's last confirmed IDs and this window's current listSets
 * to protect local edits still saving. Without explicit partial false (unreadable rows omitted or older host), the confirmed list is null so skip cleanup.
 * Never infer deletion from read errors, older hosts or incomplete data. If backgrounds have yet to arrive, run on first receipt.
 * The main process omits target-forget from undo history (desktop/theme/targets.ts). Send only confirmed deletions.
 */
export function pruneGoneTargets(): void {
  if (isWebClient()) return;
  const host = targetHost();
  if (!host || !targetWritable()) return;
  if (entriesRevision < 0) {
    prunePending = true;
    return;
  }
  const sessionIds = idsOf('session');
  if (sessionIds.size) {
    void window.lair.request({ kind: 'snapshot' }).then(value => {
      if (value?.sessionsComplete !== true || value.snapshotDiff || !Array.isArray(value.sessions) || host !== targetHost()) return;
      const live = new Set(value.sessions.map(item => item.id));
      for (const id of sessionIds) if (!live.has(id)) forgetTarget('session', id);
    }, () => { /* Delete nothing on fetch failure. Reconcile next startup. */ });
  }
  const setIds = idsOf('set');
  if (!setIds.size) return;
  void paneSetsSynced().then(synced => {
    const confirmed = synced ? hostConfirmedSetIds() : null;
    if (!confirmed?.length || host !== targetHost()) return;
    const live = new Set([...confirmed, ...listSets().map(set => set.id)]);
    for (const id of setIds) if (!live.has(id)) forgetTarget('set', id);
  });
}
