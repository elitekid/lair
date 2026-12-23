// Placement for notifications, explicit empty pane requests and AI screen commands. The backend handles automatic child placement.
// User navigation via openSession without target switches to a set already showing the conversation (state.ts). Quiet AI opens keep the current set
// and use an empty pane in the parent or caller's set. Prefer the current set, otherwise update the other set's saved layout via openInSetOf.
// Use only pane-sets.ts for set reads and switches and growPane in state.ts for expansion.
// Imports pane-sets.ts and state.ts, neither of which imports this module, avoiding cycles.
import { t as panesText } from '../shared/i18n/panes.js';
import { toast } from './modals.js';
import { canGrowSet, createAndSwitch, createSet, currentSetId, currentSetName, dropSessionElsewhere, dropSessionHere, heldInOtherSet, keepPlacedHere, layoutOfSet, listSets, placeInPaneOfSet, placeInSet, removeFromSet, setNumber, setRank, switchTo, type PlaceResult } from './pane-sets.js';
import { type SavedLayout } from './pane-tree.js';
import { leaves, MAX_LEAVES } from '../logic/pane-layout-tree.js';
import { app, growPane, hasNewChatInput, openSession, placeSessionInPane, type Pane } from './state.js';
import type { EmptyPaneOpen } from '../shared/requests/view-options.js';

export type { PlaceResult };

/** One set showing the conversation and its first matching chat pane in display order. paneNumber follows the one-based pane map. */
export interface SetPlace { setId: string; name: string; current: boolean; layout: SavedLayout; paneId: string; paneNumber: number }

/** Read snapshot.viewOptions.emptyPaneOpen, defaulting to grow until state arrives. */
function emptyPaneSetting(): EmptyPaneOpen {
  return app.snapshot?.viewOptions?.emptyPaneOpen ?? 'grow';
}

/**
 * First empty chat pane in current display order (app.panes). Terminals never count as empty.
 * Quiet AI opens protect the focused pane and any pane with text in its new conversation composer.
 */
function firstEmptyChatPane(quiet = false, protectDraft = false): Pane | undefined {
  return app.panes.find(pane => !pane.terminal && pane.showingNew && !(quiet && pane.id === app.focusedId)
    && !((quiet || protectDraft) && hasNewChatInput(pane)));
}

/** Does a current chat or engine terminal pane show the conversation? */
function shownHere(sessionId: string): boolean {
  return app.panes.some(pane => (!pane.showingNew && !pane.terminal && pane.sessionId === sessionId) || pane.terminal?.sessionId === sessionId);
}

/**
 * Collect matching chat panes per set, excluding terminals. Follow setRank in pane-sets.ts, current first, then most recently left, then remaining list order.
 * Scan layouts only on user notification clicks (revealAcrossSets) or AI pane-open-session (openInSetOf). Avoid scanning on state updates.
 */
export function setsShowing(sessionId: string): SetPlace[] {
  const ordered = listSets().map(set => ({ set, rank: setRank(set.id) })).sort((a, b) => a.rank - b.rank);
  const places: SetPlace[] = [];
  for (const { set } of ordered) {
    const layout = layoutOfSet(set.id);
    if (!layout) continue;
    const ids = leaves(layout.tree);
    const at = ids.findIndex(paneId => {
      const entry: SavedLayout['panes'][string] | undefined = layout.panes[paneId];
      return entry !== undefined && !entry.terminal && entry.sessionId === sessionId;
    });
    if (at >= 0) places.push({ setId: set.id, name: set.name, current: set.current, layout, paneId: ids[at], paneNumber: at + 1 });
  }
  return places;
}

/**
 * Focus an existing current-set conversation or open in the first empty chat pane in display order.
 * With no vacancy, emptyPaneOpen controls placement. grow fills the shortest row or, on ties across all rows, chooses a new or first row for panes closest to 4:3. Stop at capacity. sidebar skips opening. new-set creates, switches and opens.
 * Quiet AI opens preserve input focus and current set. Leave existing panes alone, add panes without focus and create new sets without switching.
 * Handle only the current set. For parents open only elsewhere, openInSetOf updates that set's saved layout.
 */
export function openInEmptyPane(sessionId: string, options: { quiet?: boolean } = {}): PlaceResult {
  // User opens should focus the composer too. New panes lock it until the conversation loads, losing any focus requested during loading.
  // Focus the composer before switching panes so focusBeforeLock in composer.ts restores focus on unlock.
  if (options.quiet !== true) focusPromptInput();
  return placeInEmptyPane(sessionId, options.quiet === true).result;
}

/**
 * Focus prompt-input if unlocked, matching focusComposer in composer.ts.
 * Look up the element directly to avoid a circular import through composer.ts and sub-sessions.
 */
export function focusPromptInput(): void {
  const input = document.getElementById('prompt-input');
  if (input instanceof HTMLTextAreaElement && !input.disabled) input.focus();
}

/** Reasons for kept include setting (sidebar prevents expansion), room (no space) and terminal (engine terminal conversations cannot open as chat panes). */
export type KeptReason = 'setting' | 'room' | 'terminal';

/** Internal placeInEmptyPane result. setId identifies a set created by quiet new-set, otherwise assume current. reason applies only to kept. */
interface InnerPlace { result: PlaceResult; setId?: string; reason?: KeptReason }

function placeInEmptyPane(sessionId: string, quiet: boolean, dropMode?: 'grow'): InnerPlace {
  if (shownHere(sessionId)) { if (!quiet) openSession(sessionId, undefined, 'human'); return { result: 'focused' }; }
  // openSession handles engine terminal conversations under terminal pane rules.
  if (app.snapshot?.sessions.find(item => item.id === sessionId)?.terminal) { if (quiet) return { result: 'kept', reason: 'terminal' }; openSession(sessionId, undefined, 'human'); return { result: 'opened' }; }
  if (heldInOtherSet(sessionId)) {
    if (quiet) return { result: 'kept' };
    openSession(sessionId, undefined, 'human');
    return { result: 'focused' };
  }
  const empty = firstEmptyChatPane(quiet, quiet || dropMode !== undefined);
  if (empty) { if (quiet) placeSessionInPane(empty, sessionId); else openSession(sessionId, empty, 'human'); return { result: 'opened' }; }
  const mode = dropMode ?? emptyPaneSetting();
  if (mode === 'sidebar') return { result: 'kept', reason: 'setting' };
  if (mode === 'new-set') {
    if (quiet) {
      const created = createSet(undefined, [sessionId]);
      return created ? { result: 'opened', setId: created.id } : { result: 'full' };
    }
    // createSet reports the set limit.
    if (!createAndSwitch(undefined, [sessionId])) return { result: 'full' };
    openSession(sessionId, undefined, 'human');
    return { result: 'opened' };
  }
  // growPane reports the pane limit. Skip opening on narrow screens or without space.
  if (dropMode && app.panes.length >= MAX_LEAVES) return { result: 'full' };
  if (app.panes.length < MAX_LEAVES && !canGrowSet(currentSetId(), app.panes.length)) return { result: 'kept', reason: 'room' };
  const before = new Set(app.panes.map(pane => pane.id));
  const grown = growPane({ keepFocus: quiet, carry: !quiet && dropMode === undefined });
  if (grown === 'max') return { result: 'full' };
  if (grown !== 'ok') return { result: 'kept', reason: 'room' };
  const added = app.panes.find(pane => !before.has(pane.id));
  if (!added) return { result: 'kept', reason: 'room' };
  if (quiet) placeSessionInPane(added, sessionId); else openSession(sessionId, added, 'human');
  return { result: 'opened' };
}

/**
 * openInSetOf result. none leaves the decision to the caller when no set contains the anchor. set identifies the destination, including newly created sets,
 * the existing set for focused or the attempted anchor set for kept or full. panes counts its panes and is absent for none. reason explains kept.
 */
export interface SetPlaceResult { result: PlaceResult | 'none' | 'elsewhere'; set?: { id: string; number: number; name: string; current: boolean; panes: number }; reason?: KeptReason }

/**
 * Place an AI-opened conversation in an empty pane of the set showing anchorSessionId (parent or caller).
 * If a current chat pane shows the anchor, open quietly here. Otherwise use placeInSet in pane-sets.ts on the first other saved layout from setsShowing.
 * Return none without an anchor, focused without changes for existing targets and kept for engine terminals. Preserve the visible set, input focus and screen.
 * Scan layouts only for pane-open-session.
 */
export function openInSetOf(anchorSessionId: string, sessionId: string): SetPlaceResult {
  const places = setsShowing(anchorSessionId);
  if (places.some(place => place.current)) {
    return openQuietHere(sessionId);
  }
  const place = places[0];
  if (!place) return { result: 'none' };
  const already = Object.values(place.layout.panes).some(entry => entry.terminal?.sessionId === sessionId || (!entry.terminal && entry.sessionId === sessionId));
  if (already) return { result: 'focused', set: setBrief(place.setId) };
  if (shownHere(sessionId) || heldInOtherSet(sessionId)) return { result: 'elsewhere' };
  if (app.snapshot?.sessions.find(item => item.id === sessionId)?.terminal) return { result: 'kept', set: setBrief(place.setId), reason: 'terminal' };
  const mode = emptyPaneSetting();
  const placed = placeInSet(place.setId, sessionId, mode);
  // placeInSet runs only on other sets, so kept indicates sidebar or insufficient space.
  return { result: placed.result, set: setBrief(placed.setId), ...(placed.result === 'kept' ? { reason: mode === 'sidebar' ? 'setting' : 'room' } as const : {}) };
}

/**
 * AI pane-close uses removeFromSet in pane-sets.ts to close the caller's saved pane when sessionId appears only in another set's chat pane.
 * Preserve the user's set and view. Return none if absent everywhere or last for the set's final pane.
 */
export function closeInSetOf(sessionId: string): 'ok' | 'last' | 'none' {
  const place = setsShowing(sessionId).find(item => !item.current);
  if (!place) return 'none';
  const result = removeFromSet(place.setId, sessionId);
  return result === 'missing' ? 'none' : result;
}

/** Open for AI relative to the current set like quiet openInEmptyPane. set identifies the new set created by new-set or the current set otherwise. */
export function openQuietHere(sessionId: string): SetPlaceResult {
  if (heldInOtherSet(sessionId)) return { result: 'elsewhere' };
  const placed = placeInEmptyPane(sessionId, true);
  // Protect current placement until the backend receives it. Saving a newly created set uploads its placement.
  if (placed.result === 'opened' && !placed.setId) keepPlacedHere(sessionId);
  return { result: placed.result, set: setBrief(placed.setId ?? currentSetId()), ...(placed.reason ? { reason: placed.reason } : {}) };
}

/** openInNamedPane results include changed for missing or occupied panes and elsewhere if another pane in that set already shows the conversation. */
export interface NamedPlaceResult { result: 'opened' | 'focused' | 'kept' | 'changed' | 'elsewhere'; set: NonNullable<SetPlaceResult['set']> }

/**
 * AI pane-open-session targets only paneId in setId. Never add panes or substitute another pane or new set.
 * Keep the current set and input focus. Protect focused panes and new conversation drafts in the current set as in quiet firstEmptyChatPane.
 * Return kept for engine terminals without opening a chat pane. The caller checks the pane key and rev first.
 */
export function openInNamedPane(setId: string, paneId: string, sessionId: string): NamedPlaceResult {
  const answer = (result: NamedPlaceResult['result']): NamedPlaceResult => ({ result, set: setBrief(setId) });
  const layout = layoutOfSet(setId);
  if (!layout || !leaves(layout.tree).includes(paneId)) return answer('changed');
  const current = setId === currentSetId();
  const holds = (entry: SavedLayout['panes'][string] | undefined): boolean => entry !== undefined && (entry.terminal?.sessionId === sessionId || (!entry.terminal && entry.sessionId === sessionId));
  const pane = current ? app.panes.find(candidate => candidate.id === paneId) : undefined;
  const here = current
    ? pane !== undefined && !pane.terminal && !pane.showingNew && pane.sessionId === sessionId
    : holds(layout.panes[paneId]);
  if (here) return answer('focused');
  const elsewhere = current ? shownHere(sessionId) : Object.values(layout.panes).some(holds);
  if (elsewhere || shownHere(sessionId) || heldInOtherSet(sessionId)) return answer('elsewhere');
  if (app.snapshot?.sessions.find(item => item.id === sessionId)?.terminal) return answer('kept');
  if (!current) return answer(placeInPaneOfSet(setId, paneId, sessionId) ? 'opened' : 'changed');
  if (!pane || pane.terminal || !pane.showingNew || pane.id === app.focusedId || hasNewChatInput(pane)) return answer('changed');
  placeSessionInPane(pane, sessionId);
  keepPlacedHere(sessionId, paneId);
  return answer('opened');
}

/** Set ID, number, name, current flag and pane count. Count visible app.panes for the current set. */
function setBrief(setId: string): { id: string; number: number; name: string; current: boolean; panes: number } {
  const current = setId === currentSetId();
  const name = current ? currentSetName() : listSets().find(item => item.id === setId)?.name ?? '';
  return { id: setId, number: setNumber(setId), name, current, panes: current ? app.panes.length : leaves(layoutOfSet(setId)?.tree ?? null).length };
}

/** Place a conversation dropped on a set name in that set. */
export function placeDroppedSession(setId: string, sessionId: string): PlaceResult {
  if (setId === currentSetId()) return dropSessionHere(sessionId, () => placeInEmptyPane(sessionId, false, 'grow').result);
  return dropSessionElsewhere(setId, sessionId);
}

/** Report failed context menu opens due to no vacancy, settings or inability to grow. Splitting and set creation already report capacity limits. */
export function openInEmptyPaneFromMenu(sessionId: string): void {
  if (openInEmptyPane(sessionId) === 'kept') toast(panesText('panes.place.notOpened'), 3000);
}

/** Switch sets first if needed, then focus the conversation pane. Return false on switch failure to avoid changing the wrong pane. */
function goToPlace(sessionId: string, place: SetPlace): boolean {
  if (!place.current && !switchTo(place.setId, 'human', place.paneId)) return false;
  openSession(sessionId, undefined, 'human');
  return true;
}

/**
 * Reveal a conversation, for example on notification click. If absent, use an empty current pane or fall back to the focused pane. Otherwise use the first setsShowing match.
 * Focus locally if possible, otherwise switch to the most recently used matching set and focus there. Never show a chooser for multiple matches. Return false if switching fails.
 */
export function revealAcrossSets(sessionId: string): Promise<boolean> {
  const places = setsShowing(sessionId);
  if (!places.length) {
    const empty = app.snapshot?.sessions.find(item => item.id === sessionId)?.terminal ? undefined : firstEmptyChatPane();
    openSession(sessionId, empty, 'human');
    return Promise.resolve(true);
  }
  return Promise.resolve(goToPlace(sessionId, places[0]));
}
