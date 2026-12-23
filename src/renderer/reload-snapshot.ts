// Restore view-only state when reloading the workspace after a language change.
// Use only window sessionStorage. Never persist temporary conversations to disk.
import { syncComposer } from './composer.js';
import { layoutSignature, setReloadPreserved, takeLanguageReload, type PaneKey } from './reload-intent.js';
import { applyPaneScroll, paneScrollState, scroller } from './panes.js';
import { settingsPageNow, openSettings, type SettingsPage } from './settings-view.js';
import { toast } from './modals.js';
import { t } from '../shared/i18n/shell.js';
import type { EngineId } from '../shared/contracts.js';
import { app, allPanes, carryRestoredNewText, chooseNewChatTarget, flushLayoutSave, newChatTexts, previewInput, restorePreviewInput, newChoice, focusedPane, focusPane, isTemporarySession, openSession, refreshPane, scheduleRender, setCarriedNewChoice, setNewChatIssue, setNewChatProjectPath, setNewChatText, setNewTemporary, setTurnWindow, rememberDraft, TURN_WINDOW, type NewChoice, type Pane } from './state.js';

const KEY = 'lair.reloadSnapshot';
const VERSION = 3;
const MAX_AGE_MS = 30_000;
// sessionStorage typically allows about 5MB of characters. Limit use to 4MB for headroom.
const MAX_BYTES = 4_000_000;

// Match by pane.id preserved in the layout across reloads, independent of order. Skip per-pane data on layout signature mismatch.
interface SavedPane { paneId: string; sessionId: string; top: number; follow: boolean; focused: boolean; turnLimit: number; turnId: string | null; msgId: string | null; turnOffset: number;
  /** Reserved space and aligned position for pinned sent questions. Default missing legacy fields to zero or absent. */
  sentRoom?: number; sentTop?: number | null; sentHeld?: boolean; sentMsg?: string | null }
interface SavedNewPane { paneId: string; temporary: boolean; text?: string; choice?: Omit<SavedNewChat, 'projectPath'> }
interface SavedTerminalDraft { paneId: string; id: string; draft: string }
interface SavedNewChat { projectPath: string; engine: EngineId; model: string; account: string | null; accountPicked?: boolean; effort: string | null; speed?: string | null; chosen: boolean; issue: { folder: string; number: number; } | null }
interface Snapshot {
  version: typeof VERSION; savedAt: number; layout: string; panes: SavedPane[]; newPanes: SavedNewPane[]; terminals: SavedTerminalDraft[];
  settingsPage: string | null; newChatText: string; newChat: SavedNewChat | null;
  /** Input of the new chat preview, which is outside the layout. */
  preview?: ReturnType<typeof previewInput>;
}

function storage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

/** Match layoutPanes serialization for the layout signature, treating temporary conversation panes as empty. */
function paneKeys(): PaneKey[] {
  return allPanes().map((pane): PaneKey => pane.terminal ? { id: pane.id, kind: 'terminal', key: '' }
    : pane.sessionId && !pane.showingNew && !isTemporarySession(pane.sessionId) ? { id: pane.id, kind: 'chat', key: pane.sessionId } : { id: pane.id, kind: 'new', key: '' });
}

/** Clear the one-use recovery snapshot when language application is deferred or reload skipped. */
export function discardReloadSnapshot(): void {
  setReloadPreserved([]);
  try { storage()?.removeItem(KEY); } catch { /* Nothing to clear. */ }
}

/**
 * Called during every close preparation, before unsaved work is checked, including app shutdown where sessionStorage disappears.
 * On language changes, fail close preparation if new conversation text or terminal input cannot be preserved. Never drop that input.
 * The LAIR_CLOSE_UNCONFIRMED prefix makes the main process show only a back action and defer the language change.
 */
function savedChoice(chat: NewChoice): Omit<SavedNewChat, 'projectPath'> {
  return { engine: chat.engine, model: chat.model, account: chat.account ?? null, accountPicked: chat.accountPicked === true, effort: chat.effort, speed: chat.speed, chosen: chat.chosen, issue: chat.issue ?? null };
}

/** Restore saved new conversation selections in the pane. Restore engine and model only for explicit choices, otherwise follow current defaults. */
function restoreChoice(pane: Pane, saved: Omit<SavedNewChat, 'projectPath'>, withIssue: boolean): void {
  const chat = newChoice(pane);
  if (saved.chosen && !chat.chosen) {
    // Legacy snapshots lack accountPicked (false). Ignore stored accounts without an explicit choice and use the current default.
    const picked = saved.accountPicked === true;
    chooseNewChatTarget({ engine: saved.engine, model: saved.model, account: picked ? saved.account ?? undefined : undefined, accountPicked: picked, effort: saved.effort, speed: saved.speed ?? null }, pane);
  }
  if (saved.issue && !chat.issue && withIssue) setNewChatIssue(saved.issue, pane);
}

export function saveReloadSnapshot(): void {
  // Write only during language-change close preparation. Shutdown and remote switches lack the flag.
  const store = storage();
  setReloadPreserved([]);
  if (!takeLanguageReload()) { try { store?.removeItem(KEY); } catch { /* Nothing to clear. */ } return; }
  // Flush pending layouts first. Even if saving silently fails, skip per-pane data when signatures differ after reload.
  try { flushLayoutSave(); } catch { /* Layout persistence is optional. */ }
  const terminals: SavedTerminalDraft[] = [];
  allPanes().forEach(pane => {
    if (pane.terminal?.draft.trim()) terminals.push({ paneId: pane.id, id: pane.terminal.id, draft: pane.terminal.draft });
  });
  const mustKeep = newChatTexts().length > 0 || terminals.length > 0;
  const fail = (): never => { throw new Error(`LAIR_CLOSE_UNCONFIRMED: ${t('shell.language.holdState')}`); };
  let text = '';
  try {
    const focused = focusedPane().id;
    const panes: SavedPane[] = [];
    const newPanes: SavedNewPane[] = [];
    allPanes().forEach(pane => {
      if (pane.terminal) return;
      if (pane.sessionId) {
        const scroll = paneScrollState(pane);
        panes.push({ paneId: pane.id, sessionId: pane.sessionId, top: scroll?.top ?? 0, follow: scroll?.follow ?? true, focused: pane.id === focused,
          turnLimit: scroll?.turnLimit ?? TURN_WINDOW, turnId: scroll?.turnId ?? null, msgId: scroll?.msgId ?? null, turnOffset: scroll?.turnOffset ?? 0,
          sentRoom: scroll?.sentRoom ?? 0, sentTop: scroll?.sentTop ?? null, sentHeld: scroll?.sentHeld ?? false, sentMsg: scroll?.sentMsg ?? null });
      } else if (pane.showingNew) newPanes.push({ paneId: pane.id, temporary: pane.newTemporary === true, ...(pane.newText?.trim() ? { text: pane.newText } : {}), ...(pane.newChoice ? { choice: savedChoice(pane.newChoice) } : {}) });
    });
    const chat = app.newChat;
    const snapshot: Snapshot = { version: VERSION, savedAt: Date.now(), layout: layoutSignature(paneKeys()), panes, newPanes, terminals, settingsPage: settingsPageNow(), newChatText: chat.text, preview: previewInput(),
      newChat: { projectPath: chat.projectPath, ...savedChoice(chat) } };
    text = JSON.stringify(snapshot);
    // If oversized, reduce the snapshot by dropping text only when no input needs preservation. Never omit required input.
    if (text.length > MAX_BYTES && !mustKeep) text = JSON.stringify({ ...snapshot, layout: '', panes: [], newPanes: [], terminals: [], newChatText: '', preview: null });
  } catch { if (mustKeep) fail(); return; }
  if (text.length > MAX_BYTES) { if (mustKeep) fail(); try { store?.removeItem(KEY); } catch { /* Nothing to clear. */ } return; }
  try {
    if (!store) throw new Error('no storage');
    store.setItem(KEY, text);
    // Exclude preserved input from unsaved text only after saving succeeds.
    setReloadPreserved([...newChatTexts(), ...terminals.map(item => item.draft)].filter(item => item.trim()));
  } catch { if (mustKeep) fail(); /* Other recovery is optional and must not block close preparation. */ }
}

function read(): Snapshot | null {
  const store = storage();
  if (!store) return null;
  let raw: string | null = null;
  try { raw = store.getItem(KEY); store.removeItem(KEY); } catch { return null; }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Snapshot>;
    if (!value || value.version !== VERSION || typeof value.savedAt !== 'number') return null;
    const age = Date.now() - value.savedAt;
    if (age < 0 || age > MAX_AGE_MS || !Array.isArray(value.panes) || typeof value.layout !== 'string') return null;
    const panes = value.panes.filter((item): item is SavedPane => Boolean(item) && typeof item.sessionId === 'string' && typeof item.paneId === 'string'
      && typeof item.top === 'number' && typeof item.follow === 'boolean' && typeof item.turnLimit === 'number');
    const newPanes = (Array.isArray(value.newPanes) ? value.newPanes : []).filter((item): item is SavedNewPane => Boolean(item) && typeof item.paneId === 'string' && typeof item.temporary === 'boolean');
    const terminals = (Array.isArray(value.terminals) ? value.terminals : []).filter((item): item is SavedTerminalDraft => Boolean(item) && typeof item.paneId === 'string'
      && typeof item.id === 'string' && typeof item.draft === 'string');
    const chat = value.newChat;
    const newChat = chat && typeof chat === 'object' && typeof chat.engine === 'string' && typeof chat.model === 'string' ? chat : null;
    const input = value.preview?.input;
    const preview = value.preview && input && typeof input.text === 'string' && typeof input.temporary === 'boolean' && typeof input.workspace === 'string' ? value.preview : null;
    return { version: VERSION, savedAt: value.savedAt, layout: value.layout, panes, newPanes, terminals, settingsPage: typeof value.settingsPage === 'string' ? value.settingsPage : null,
      newChatText: typeof value.newChatText === 'string' ? value.newChatText : '', newChat, preview };
  } catch { return null; }
}

/** Align scroll after body rendering, retrying each frame for up to three seconds. Cancel if the pane closes or switches conversations. */
function settleScroll(pane: Pane, item: SavedPane): void {
  const until = Date.now() + 3000;
  // Default missing legacy fields to zero or absent. Ignore nonnumeric position values.
  const sent = { room: typeof item.sentRoom === 'number' && item.sentRoom > 0 ? item.sentRoom : 0, top: typeof item.sentTop === 'number' ? item.sentTop : null, held: item.sentHeld === true, msgId: typeof item.sentMsg === 'string' ? item.sentMsg : null };
  const settle = () => {
    if (!allPanes().includes(pane) || pane.sessionId !== item.sessionId) return;
    if (applyPaneScroll(pane, item.top, item.follow, { id: item.turnId, msgId: item.msgId, offset: item.turnOffset }, sent)) {
      // Realign once for delayed height changes above from syntax highlighting or formatting unless the user scrolled meanwhile.
      const settledTop = scroller(pane)?.scrollTop;
      setTimeout(() => {
        if (!allPanes().includes(pane) || pane.sessionId !== item.sessionId || scroller(pane)?.scrollTop !== settledTop) return;
        applyPaneScroll(pane, item.top, item.follow, { id: item.turnId, msgId: item.msgId, offset: item.turnOffset }, sent);
      }, 400);
      return;
    }
    if (Date.now() > until) return;
    requestAnimationFrame(settle);
  };
  requestAnimationFrame(settle);
}

/** Call once after rendering initial state. Delete immediately on read and silently skip temporary conversations missing from the runtime. */
export function restoreReloadSnapshot(): void {
  const snapshot = read();
  if (!snapshot) return;
  const saved = snapshot.newChat;
  if (saved?.projectPath && !app.newChat.projectPath) setNewChatProjectPath(saved.projectPath);
  // Match temporary selection, scroll and terminal input by pane ID only for identical layouts. Skip unmatched panes.
  const same = snapshot.layout === layoutSignature(paneKeys());
  const byId = (id: string) => (same ? allPanes().find(pane => pane.id === id) : undefined);
  for (const item of snapshot.newPanes) {
    const pane = byId(item.paneId);
    if (pane) {
      setNewTemporary(pane, item.temporary);
      if (typeof item.text === 'string' && !pane.newText) setNewChatText(item.text, pane);
      if (item.choice) restoreChoice(pane, item.choice, Boolean(item.text));
    }
  }
  // Restore text from closed panes or older formats into an empty focused new conversation pane. Otherwise the next new chat takes it.
  const target = focusedPane();
  if (snapshot.newChatText && target.showingNew && !target.terminal && !target.newText) setNewChatText(snapshot.newChatText, target);
  else if (snapshot.newChatText) carryRestoredNewText(snapshot.newChatText);
  // Apply selections without pane mappings from old formats or closed panes once to the focused new conversation pane.
  if (saved) {
    if (target.showingNew && !target.terminal && !snapshot.newPanes.some(item => item.paneId === target.id && item.choice)) restoreChoice(target, saved, Boolean(snapshot.newChatText));
    // If focus is on an existing conversation or a pane with its own selection, seed the next new pane with the closed pane's selection.
    else if (saved.chosen && !app.newChat.chosen) setCarriedNewChoice({ ...saved, account: saved.accountPicked === true ? saved.account ?? undefined : undefined }, saved.chosen);
  }
  // Restore terminal input only on matching pane and terminal IDs with no fallback.
  let lost = 0;
  for (const item of snapshot.terminals) {
    const target = byId(item.paneId);
    if (target?.terminal?.id === item.id) { if (!target.terminal.draft) rememberDraft(item.draft, target); }
    else lost += 1;
  }
  const live = new Set((app.snapshot?.sessions ?? []).filter(item => item.temporary).map(item => item.id));
  let focusTarget: Pane | undefined;
  for (const item of snapshot.panes) {
    let pane = byId(item.paneId);
    if (!pane) continue;
    if (live.has(item.sessionId)) {
      // Layouts store temporary conversations as empty panes. Reopen only in empty chat panes with the same ID.
      if (pane.terminal || (pane.sessionId && pane.sessionId !== item.sessionId)) continue;
      pane = openSession(item.sessionId, pane);
    } else if (pane.terminal || pane.sessionId !== item.sessionId) continue;
    if (item.focused) focusTarget = pane;
    // Restore the previously expanded request range before aligning to the request being read.
    if (item.turnLimit > pane.turnLimit && item.turnLimit <= 100_000) { setTurnWindow(pane, item.turnLimit); pane.follow = false; void refreshPane(pane); }
    settleScroll(pane, item);
  }
  if (focusTarget) focusPane(focusTarget);
  // Reopen last because focusing a pane closes the preview.
  if (snapshot.preview) restorePreviewInput(snapshot.preview);
  if (snapshot.settingsPage) {
    try { openSettings({ page: snapshot.settingsPage as SettingsPage }); } catch { /* Restore the rest even if settings fail to open. */ }
  }
  syncComposer();
  scheduleRender();
  if (lost) toast(t('shell.language.terminalLost'), 8000);
}
