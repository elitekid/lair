// Notepad header button and right split panel.
// Keep the existing horizontal tabs and plain textarea. Closing a tab leaves the note intact.
// Find all notes via list or search. Input updates memory and saves after 600 ms. Only redraw the active tab title when the first line changes.
import { NOTE_MAX_CHARS, type Note, type NoteChange, type NoteSearchHit, type NoteSummary } from '../shared/contracts.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/notepad.js';
import { closeContextMenuIn, openContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { copySelectionItem, copyText, focusedDraftTarget, insertDraft, quoteSelectionItem } from './context-menu-actions.js';
import { registerDictationField } from './dictation-field.js';
import { icon } from './icon-render.js';
import { confirmDialog, toast } from './modals.js';
import { setPanel } from './panels.js';
import { noteOpener } from './right-panels.js';
import { closeSchedulePanel, schedulePanelOpen } from './schedule-panel.js';
import { panelNav, panelRow, panelState, type PanelNav } from './panel-kit.js';
import { app, scheduleRender } from './state.js';
import { refreshTransferPeers, transferMenuGroup } from './transfer-menu.js';
import { registerHeldNoteBody } from './mention-sources.js';
import { escapeHtml, messageOf, node } from './util.js';
import { inputOpen, } from './view-only.js';
import { isWebClient } from './web-notify.js';

const TABS_KEY = 'lair-next.notepad-tabs';
const ACTIVE_KEY = 'lair-next.notepad-active';
const CONFLICT_PREFIX = 'LAIR_NOTE_CONFLICT:';
const MISSING_PREFIX = 'LAIR_NOTE_MISSING:';
const SAVE_DELAY_MS = 600;
const SEARCH_DELAY_MS = 250;
const TITLE_CHARS = 40;
const ERROR_TOAST_GAP_MS = 5000;

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** One tab's note. Use the saved ID as key or 'draft-N' before the first character. */
interface Doc {
  key: string;
  id: string | null;
  body: string;
  /** Last body synced with the server. A different body indicates editing. */
  savedBody: string;
  revision: number;
  title: string;
  /** Whether the body has loaded. Keep input read-only until then. */
  loaded: boolean;
  loading: boolean;
  /** Promise for the active save loop, serializing saves. */
  run: Promise<void> | null;
  timer: number;
  /** Current server note returned on conflict. Pause autosave and show guidance while present. */
  conflict: Note | null;
  /** Local edits remain after deletion elsewhere. Pause autosave and offer keep or discard. */
  missing: boolean;
  /** Force another send on overwrite with local text even if the body matches. */
  force: boolean;
  /** Deleted or removed from tabs. Prevent late saves and reads from touching the UI. */
  gone: boolean;
  errorAt: number;
  selStart: number;
  selEnd: number;
  scroll: number;
}

/** Open state for this window. Like the schedule panel, notepad tracks its own state because app.panel lacks a notepad type. */
let open = false;
let built = false;
let tabs: string[] = [];
let active = '';
let showingList = false;
let draftSeq = 0;
let openTicket = 0;
let summaries: NoteSummary[] = [];
const byId = new Map<string, NoteSummary>();
const docs = new Map<string, Doc>();
let hits: NoteSearchHit[] | null = null;
let searchTimer = 0;
let searchSeq = 0;
let listError = 0;
let wired = false;
let focusOnShow = false;

let conflictBar: HTMLElement;
let conflictText: HTMLElement;
let conflictButtons: HTMLElement[] = [];
let missingButtons: HTMLElement[] = [];
let tabsHost: HTMLElement;
let editorHost: HTMLElement;
let listHost: HTMLElement;
let rowsHost: HTMLElement;
let searchInput: HTMLInputElement;
let listNav: PanelNav;
let listFailure = '';
/** List read sequence. Only the latest read updates listFailure. */
let listSeq = 0;
let searchFailure = '';
let textarea: HTMLTextAreaElement;

// ---- Pure helpers ----

/** First 40 characters of the first nonblank line, matching server noteTitle. Scan from the first nonspace through that line only without splitting the entire body. */
function titleOf(body: string): string {
  const first = body.search(/\S/);
  if (first < 0) return '';
  let end = body.indexOf('\n', first);
  if (end < 0) end = body.length;
  let out = '';
  let count = 0;
  for (const char of body.slice(first, end).trimEnd()) {
    if (++count > TITLE_CHARS) break;
    out += char;
  }
  return out;
}

const shownTitle = (title: string) => title || t('notepad.untitled');

function conflictOf(reason: unknown): { marked: boolean; note: Note | null } {
  const text = reason instanceof Error ? reason.message : String(reason);
  const at = text.indexOf(CONFLICT_PREFIX);
  if (at < 0) return { marked: false, note: null };
  try {
    const note = JSON.parse(text.slice(at + CONFLICT_PREFIX.length)) as Note;
    return { marked: true, note: note && typeof note.id === 'string' && typeof note.body === 'string' ? note : null };
  } catch { return { marked: true, note: null }; }
}

function missingOf(reason: unknown): boolean {
  const text = reason instanceof Error ? reason.message : String(reason);
  return text.includes(MISSING_PREFIX);
}

function summaryOf(note: Note | NoteSummary): NoteSummary {
  return { id: note.id, title: note.title, createdAt: note.createdAt, updatedAt: note.updatedAt, revision: note.revision, size: note.size };
}

function upsertSummary(next: NoteSummary) {
  const at = summaries.findIndex(item => item.id === next.id);
  if (at >= 0) summaries[at] = next; else summaries.push(next);
  summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  byId.set(next.id, next);
}

function setSummaries(list: NoteSummary[]) {
  summaries = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  byId.clear();
  for (const item of summaries) byId.set(item.id, item);
}

function closeMenuIn(host: HTMLElement) {
  closeContextMenuIn(host);
}

const current = (): Doc | null => docs.get(active) ?? null;
// Treat deleted notes as edited until kept or discarded even if the body matches the last save. Never reload or remove their tabs meanwhile.
const dirty = (doc: Doc) => doc.body !== doc.savedBody || Boolean(doc.run) || doc.missing;
/** Autosave paused due to conflict or deletion. */
const held = (doc: Doc) => Boolean(doc.conflict || doc.missing);
/** Text still absent from the server after saving due to conflict, failure, deletion or an unsaved new note. */
const unsaved = (doc: Doc) => !doc.gone && (held(doc) || doc.body !== doc.savedBody || (doc.id === null && doc.body !== ''));

function newDoc(key: string, id: string | null): Doc {
  return { key, id, body: '', savedBody: '', revision: 0, title: '', loaded: id === null, loading: false, run: null, timer: 0, conflict: null, missing: false, force: false,
    gone: false, errorAt: 0, selStart: 0, selEnd: 0, scroll: 0 };
}

/** Saved note tab placeholder. Load the body on activation. */
function docFor(id: string): Doc {
  let doc = docs.get(id);
  if (!doc) {
    doc = newDoc(id, id);
    doc.title = byId.get(id)?.title ?? '';
    docs.set(id, doc);
  }
  return doc;
}

function idOf(key: string): string | null {
  const doc = docs.get(key);
  if (doc) return doc.id;
  return byId.has(key) ? key : null;
}

function titleFor(key: string): string {
  const doc = docs.get(key);
  return shownTitle(doc ? doc.title : byId.get(key)?.title ?? '');
}

function persistTabs() {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(tabs.map(key => docs.get(key)?.id).filter((id): id is string => Boolean(id))));
    localStorage.setItem(ACTIVE_KEY, docs.get(active)?.id ?? '');
  } catch { /* The server retains the note even without local storage. */ }
}

function restoreTabs() {
  try {
    const raw = JSON.parse(localStorage.getItem(TABS_KEY) || '[]') as unknown;
    const ids = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string' && Boolean(item)) : [];
    tabs = [...new Set(ids)];
    active = localStorage.getItem(ACTIVE_KEY) || '';
  } catch { tabs = []; active = ''; }
  for (const id of tabs) docFor(id);
  if (!tabs.includes(active)) active = tabs[0] ?? '';
}

// ---- Saving ----

function schedule(doc: Doc) {
  window.clearTimeout(doc.timer);
  doc.timer = window.setTimeout(() => { void persist(doc); }, SAVE_DELAY_MS);
}

/** Allow one save per note at a time. Send updated text again after completion if edited during saving. Resolve on completion or blockage. */
function persist(doc: Doc): Promise<void> {
  window.clearTimeout(doc.timer);
  if (doc.run) return doc.run;
  doc.run = drain(doc).finally(() => { doc.run = null; });
  return doc.run;
}

async function drain(doc: Doc): Promise<void> {
  for (;;) {
    if (doc.gone || held(doc)) return;
    if (doc.id === null && !doc.body) return;
    if (!doc.force && doc.body === doc.savedBody) return;
    const sent = doc.body;
    doc.force = false;
    let saved: Note;
    try { saved = await window.lair.saveNote(doc.id, sent, doc.revision); }
    catch (reason) { await failed(doc, reason); return; }
    if (doc.gone) return;
    applySaved(doc, saved, sent);
  }
}

function applySaved(doc: Doc, saved: Note, sent: string) {
  doc.revision = saved.revision;
  doc.savedBody = sent;
  upsertSummary(summaryOf(saved));
  // Use the saved title with secrets masked for the tab too. If edited again meanwhile, sync on the next save.
  if (doc.body === sent && saved.title !== doc.title) { doc.title = saved.title; setTabLabel(doc); }
  if (doc.id === null) {
    const old = doc.key;
    doc.id = saved.id;
    // First character created a note. Replace the tab key with the returned ID by updating only its marker without rerendering tabs.
    if (docs.get(old) === doc) {
      // Close any context menu inside the tab strip because it holds the changing key.
      closeMenuIn(tabsHost);
      docs.delete(old);
      doc.key = saved.id;
      docs.set(saved.id, doc);
      tabs = tabs.map(key => (key === old ? saved.id : key));
      if (active === old) active = saved.id;
      tabsHost.querySelector<HTMLElement>(`.np-tab[data-note-id="${CSS.escape(old)}"]`)?.setAttribute('data-note-id', saved.id);
      persistTabs();
    }
  }
  if (showingList && !searchInput.value.trim()) renderList();
}

/** Preserve edited text and mark the note deleted if removed elsewhere. Remove it from lists and search. */
function markMissing(doc: Doc) {
  window.clearTimeout(doc.timer);
  doc.missing = true;
  doc.conflict = null;
  if (doc.id !== null) forget(doc.id);
  if (current() === doc) paintConflict();
  if (showingList) renderList();
}

async function failed(doc: Doc, reason: unknown) {
  if (missingOf(reason)) {
    // Ignore late errors for the old ID while preserving as a new note.
    if (!doc.gone && doc.id !== null) markMissing(doc);
    return;
  }
  const found = conflictOf(reason);
  if (found.marked) {
    let note = found.note;
    if (!note && doc.id) { try { note = await window.lair.readNote(doc.id); } catch { note = null; } }
    if (note && !doc.gone) {
      doc.conflict = note;
      if (current() === doc) paintConflict();
      return;
    }
  }
  if (doc.gone) return;
  const now = Date.now();
  if (now - doc.errorAt < ERROR_TOAST_GAP_MS) return;
  doc.errorAt = now;
  toast(t('notepad.error.save', { reason: messageOf(reason) }), 5000);
}

/** Immediately save edits on tab switch, panel close, window hide or window close. */
function flushAll() {
  for (const doc of docs.values()) if (doc.body !== doc.savedBody && !held(doc)) void persist(doc);
}

/** Send saves, wait for completion and check for unsaved text. True means everything was saved. */
async function settle(doc: Doc): Promise<boolean> {
  if (!held(doc)) await persist(doc).catch(() => undefined);
  return !unsaved(doc);
}

/** Before window close or app exit, await all active and queued note saves and return tab titles for unsaved notes. */
export async function flushNotes(): Promise<string[]> {
  const list = [...docs.values()];
  await Promise.all(list.map(doc => settle(doc)));
  return list.filter(unsaved).map(doc => shownTitle(doc.title));
}

// ---- Rendering ----

function setTabLabel(doc: Doc) {
  const label = tabsHost.querySelector<HTMLElement>(`.np-tab[data-note-id="${CSS.escape(doc.key)}"] .np-tab-label`);
  if (!label) return;
  label.textContent = shownTitle(doc.title);
  if (label.parentElement) label.parentElement.title = label.textContent;
}

function renderTabs() {
  closeMenuIn(tabsHost);
  tabsHost.innerHTML = tabs.map(key => {
    const title = escapeHtml(titleFor(key));
    const on = key === active;
    return `<div class="np-tab${on ? ' active' : ''}" role="tab" aria-selected="${on}" data-note-id="${escapeHtml(key)}">`
      + `<button class="np-tab-name" type="button" title="${title}"><span class="np-tab-label">${title}</span></button>`
      + `<button class="np-tab-close" type="button" title="${escapeHtml(t('notepad.tab.close'))}" aria-label="${escapeHtml(t('notepad.tab.close'))}">${icon('x', 11)}</button></div>`;
  }).join('');
  tabsHost.querySelector('.np-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** Offer server or local text on conflict and keep or discard on deletion. */
function paintConflict() {
  const doc = current();
  const missing = Boolean(doc?.missing);
  conflictBar.classList.toggle('hidden', !doc || !(doc.conflict || missing));
  conflictText.textContent = missing ? t('notepad.missing.text') : t('notepad.conflict.text');
  for (const button of conflictButtons) button.classList.toggle('hidden', missing);
  for (const button of missingButtons) button.classList.toggle('hidden', !missing);
}

function paintView() {
  editorHost.classList.toggle('hidden', showingList);
  listHost.classList.toggle('hidden', !showingList);
  const button = el('notepad-list');
  button.classList.toggle('active', showingList);
  button.setAttribute('aria-pressed', String(showingList));
}

/** Sync input to the active note on tab switch, load completion or server version selection. Restore its last caret and scroll positions. */
function paintEditor() {
  const doc = current();
  if (!doc) return;
  if (textarea.value !== doc.body) textarea.value = doc.body;
  textarea.readOnly = !doc.loaded || !inputOpen();
  const end = textarea.value.length;
  textarea.setSelectionRange(Math.min(doc.selStart, end), Math.min(doc.selEnd, end));
  textarea.scrollTop = doc.scroll;
  paintConflict();
}

function renderList() {
  closeMenuIn(rowsHost);
  const format = new Intl.DateTimeFormat(uiLocale(), { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const query = searchInput.value.trim();
  const openRow = (row: HTMLElement) => { const id = row.dataset.noteId; if (id) openNote(id); };
  const rowOf = (id: string, title: string, at: number, snippet?: string) => {
    const row = panelRow({ cls: 'np-row', key: id, title: shownTitle(title), sub: snippet || undefined, meta: format.format(at), onOpen: openRow, more: { label: commonText('common.more') } });
    row.dataset.noteId = id;
    return row;
  };
  const failure = query ? searchFailure : listFailure;
  const nodes: HTMLElement[] = [];
  if (failure) {
    nodes.push(panelState({ kind: 'error', title: t('notepad.error.list', { reason: failure }),
      action: { label: commonText('common.retry'), run: () => { if (searchInput.value.trim()) runSearch(); else void reloadList(); } } }));
  } else if (query && hits) {
    for (const hit of hits) nodes.push(rowOf(hit.id, hit.title, hit.updatedAt, hit.snippet));
    if (!hits.length) {
      nodes.push(panelState({ kind: 'no-match', title: t('notepad.list.noHit'),
        action: { label: commonText('common.clearFilter'), run: () => { listNav.setQuery(''); runSearch(); searchInput.focus(); } } }));
    }
  } else {
    for (const item of summaries) nodes.push(rowOf(item.id, item.title, item.updatedAt));
    if (!summaries.length) nodes.push(panelState({ kind: 'empty', title: t('notepad.list.empty') }));
  }
  rowsHost.replaceChildren(...nodes);
}

function runSearch() {
  window.clearTimeout(searchTimer);
  const query = searchInput.value.trim();
  const seq = ++searchSeq;
  if (!query) { searchFailure = ''; hits = null; renderList(); return; }
  searchTimer = window.setTimeout(() => {
    void window.lair.searchNotes(query).then(result => {
      if (seq !== searchSeq) return;
      searchFailure = '';
      hits = result;
      renderList();
    }, reason => {
      if (seq !== searchSeq) return;
      searchFailure = messageOf(reason);
      hits = null;
      renderList();
    });
  }, SEARCH_DELAY_MS);
}

/** Reload the list after failure. Discard late responses using the panel revision. */
async function reloadList() {
  const ticket = openTicket;
  const seq = ++listSeq;
  try {
    const list = await window.lair.listNotes();
    if (seq !== listSeq || ticket !== openTicket || !open) return;
    listFailure = '';
    setSummaries(list);
  } catch (reason) {
    if (seq !== listSeq || ticket !== openTicket || !open) return;
    listFailure = messageOf(reason);
  }
  if (showingList) renderList();
}

// ---- Tab actions ----

function stash(doc: Doc) {
  doc.selStart = textarea.selectionStart;
  doc.selEnd = textarea.selectionEnd;
  doc.scroll = textarea.scrollTop;
}

function dropTab(key: string) {
  const doc = docs.get(key);
  if (doc) {
    if (doc.body !== doc.savedBody && !held(doc)) void persist(doc);
    window.clearTimeout(doc.timer);
    doc.gone = doc.gone || !doc.run;
    docs.delete(key);
  }
  tabs = tabs.filter(item => item !== key);
}

async function load(doc: Doc) {
  if (doc.loaded || doc.loading || doc.id === null) return;
  doc.loading = true;
  let note: Note | null;
  try { note = await window.lair.readNote(doc.id); }
  catch (reason) {
    doc.loading = false;
    toast(t('notepad.error.read', { reason: messageOf(reason) }), 4000);
    return;
  }
  doc.loading = false;
  if (doc.gone || docs.get(doc.key) !== doc) return;
  if (!note) { removeLocal(doc.id, false); return; }
  fill(doc, note);
  if (current() === doc) paintEditor();
}

function fill(doc: Doc, note: Note) {
  doc.body = note.body;
  doc.savedBody = note.body;
  doc.revision = note.revision;
  doc.title = note.title;
  doc.loaded = true;
  doc.conflict = null;
  doc.missing = false;
  upsertSummary(summaryOf(note));
  setTabLabel(doc);
}

function activate(key: string, focus = true) {
  const next = docs.get(key);
  if (!next) return;
  const prev = current();
  if (prev && prev !== next) {
    // The hidden editor reports scrollTop zero in list view. Preserve the value saved when opening the list.
    if (!showingList) stash(prev);
    if (prev.body !== prev.savedBody && !held(prev)) void persist(prev);
    // On leaving an untouched empty draft, remove its tab without saving.
    if (prev.id === null && !prev.body && !prev.run) dropTab(prev.key);
  }
  active = next.key;
  showingList = false;
  persistTabs();
  renderTabs();
  paintView();
  paintEditor();
  void load(next);
  if (focus) textarea.focus({ preventScroll: true });
}

function newDraft(focus = true) {
  let doc = [...tabs].map(key => docs.get(key)).find(item => item && item.id === null && !item.body);
  if (!doc) {
    doc = newDoc(`draft-${++draftSeq}`, null);
    docs.set(doc.key, doc);
    tabs.push(doc.key);
  }
  activate(doc.key, focus);
}

function openNote(id: string, focus = true) {
  docFor(id);
  if (!tabs.includes(id)) tabs.push(id);
  activate(id, focus);
}

/** After waiting for saves, keep tabs with unsaved text open, switch to them and notify the user. */
function holdTab(doc: Doc, goTo = true) {
  if (docs.get(doc.key) !== doc || !tabs.includes(doc.key)) return;
  // AI close preserves the active tab to prevent unauthorized cleanup of an empty draft on departure.
  if (goTo) activate(doc.key, false);
  toast(t('notepad.toast.closeBlocked'), 4000);
}

async function closeTab(key: string, goToHeld = true) {
  const doc = docs.get(key);
  if (!doc || !tabs.includes(key)) return;
  if (!(await settle(doc))) { holdTab(doc, goToHeld); return; }
  // Read the current key again because a new note may have received its real ID while waiting.
  const now = doc.key;
  const at = tabs.indexOf(now);
  if (at < 0 || docs.get(now) !== doc) return;
  const wasActive = now === active;
  dropTab(now);
  // If AI close (goToHeld false) removes the last tab, create a blank note without taking input focus.
  if (!tabs.length) { newDraft(goToHeld); return; }
  if (wasActive) { active = ''; activate(tabs[Math.min(at, tabs.length - 1)], false); } else { persistTabs(); renderTabs(); }
}

async function closeOthers(key: string) {
  const keep = docs.get(key);
  const others = tabs.filter(item => item !== key).map(item => docs.get(item)).filter((doc): doc is Doc => Boolean(doc));
  await Promise.all(others.map(doc => settle(doc)));
  const kept: Doc[] = [];
  // Recheck state at close time because other tabs may have received edits or conflicts while waiting.
  others.forEach(doc => {
    if (docs.get(doc.key) !== doc) return;
    if (!unsaved(doc) && !doc.run) dropTab(doc.key); else kept.push(doc);
  });
  if (!tabs.length) { newDraft(); return; }
  const target = kept[0]?.key ?? (keep && docs.get(keep.key) === keep ? keep.key : tabs[0]);
  if (!docs.has(active)) active = '';
  if (active !== target) activate(target, false); else { persistTabs(); renderTabs(); }
  if (kept.length) toast(t('notepad.toast.closeBlocked'), 4000);
}

/** Note tab entry for AI UI commands. key changes from 'draft-N' before first input to the note ID on save. */
export interface NoteTabRow { key: string; title: string; active: boolean; unsaved: boolean; saving: boolean }

/** Read open note tabs from memory only. Empty in windows where the panel has never opened. */
export function noteTabRows(): NoteTabRow[] {
  return tabs.map(key => {
    const doc = docs.get(key);
    return { key, title: titleFor(key), active: key === active, unsaved: doc ? unsaved(doc) : false, saving: Boolean(doc?.run) };
  });
}

/** AI UI commands prepare the panel and open or reuse the saved note's tab. Return false if creation is unavailable (participant view). Preserve user input focus. */
export function openNoteTab(id: string): boolean {
  openNotepadPanel(false);
  if (!built) return false;
  openNote(id, false);
  return true;
}

/**
 * AI UI commands close only listed keys. Capture all document objects by key at start to follow tabs even if saving replaces draft-N with a note ID.
 * Wait for saves and protect unsaved text as in closeTab. Count closed tabs in closed, unsaved tabs retained in kept and keys absent initially or lost while waiting in gone.
 */
export async function closeNoteTabsByKeys(keys: string[]): Promise<{ closed: number; kept: number; gone: number }> {
  const picked: Doc[] = [];
  let gone = 0;
  for (const key of keys) {
    const doc = docs.get(key);
    if (built && doc && tabs.includes(key) && !picked.includes(doc)) picked.push(doc); else gone++;
  }
  let closed = 0;
  let kept = 0;
  for (const doc of picked) {
    if (docs.get(doc.key) !== doc || !tabs.includes(doc.key)) { gone++; continue; }
    await closeTab(doc.key, false);
    if (docs.get(doc.key) !== doc) closed++; else kept++;
  }
  return { closed, kept, gone };
}

/** Remove a note from lists and search results. */
function forget(id: string) {
  summaries = summaries.filter(item => item.id !== id);
  byId.delete(id);
  if (hits) hits = hits.filter(item => item.id !== id);
}

/** Remove notes deleted locally or elsewhere from tabs, lists and search results. */
/** focus=false indicates deletion in another window or on the web. A new blank note must preserve input focus even after the last tab disappears. */
function removeLocal(id: string, focus = true) {
  const at = tabs.indexOf(id);
  const doc = docs.get(id);
  if (doc) doc.gone = true;
  forget(id);
  if (at >= 0) {
    const wasActive = id === active;
    window.clearTimeout(doc?.timer ?? 0);
    docs.delete(id);
    tabs = tabs.filter(item => item !== id);
    if (!tabs.length) newDraft(focus);
    else if (wasActive) { active = ''; activate(tabs[Math.min(at, tabs.length - 1)], false); } else { persistTabs(); renderTabs(); }
  }
  if (showingList) renderList();
}

// ---- Context menu and button actions ----

function wireNotepadSelectionMenu(field: HTMLTextAreaElement): void {
  const selected = () => field.value.slice(field.selectionStart, field.selectionEnd);
  if (isWebClient()) {
    field.addEventListener('contextmenu', event => {
      if (event.defaultPrevented || event.shiftKey || (event.button !== 2 && !event.ctrlKey)) return;
      const text = selected();
      if (!text.trim()) return;
      const groups = [[copySelectionItem(text)], [quoteSelectionItem(focusedDraftTarget(), text)]];
      if (openContextMenu(groups, { x: event.clientX, y: event.clientY }, { target: field })) event.preventDefault();
    });
    return;
  }

  // Capture selection and focused field when opening the native menu. Keep body text in the renderer and return only labels and enabled states to the main process.
  let pending: { id: number; run: () => void } | undefined;
  const nativeMenu = {
    prepare(id: number, x: number, y: number) {
      pending = undefined;
      if (!open || showingList || document.elementFromPoint(x, y) !== field) return null;
      const text = selected();
      if (!text.trim()) return null;
      const item = quoteSelectionItem(focusedDraftTarget(), text);
      if (!item.disabled) pending = { id, run: item.run };
      return { label: item.label, enabled: !item.disabled };
    },
    run(id: number) {
      if (pending?.id !== id) return;
      const { run } = pending;
      pending = undefined;
      run();
    },
  };
  (window as Window & { __lairNotepadSelectionMenu?: typeof nativeMenu }).__lairNotepadSelectionMenu = nativeMenu;
}

async function bodyOf(key: string): Promise<string | null> {
  const doc = docs.get(key);
  if (doc && (doc.loaded || doc.body)) return doc.body;
  const id = idOf(key);
  if (!id) return doc?.body ?? '';
  try { return (await window.lair.readNote(id))?.body ?? ''; }
  catch (reason) { toast(t('notepad.error.read', { reason: messageOf(reason) }), 4000); return null; }
}

/** For the @ note picker, return only unsaved edits without creating state. The caller reads saved text directly because a closed panel may have a stale copy. */
function noteBodyInPanel(id: string): string | undefined {
  const doc = docs.get(id);
  return doc && dirty(doc) ? doc.body : undefined;
}
registerHeldNoteBody(noteBodyInPanel);

/** Keys of notes being exported. The OS save dialog appears first, so just prevent duplicate exports without showing an indicator. */
const exporting = new Set<string>();
/** Note IDs being deleted, starting before confirmation. */
const removing = new Set<string>();

async function exportNote(key: string) {
  if (exporting.has(key)) return;
  exporting.add(key);
  try {
    const doc = docs.get(key);
    // After waiting for saves, never export stale server text if edits remain due to conflict, failure or deletion.
    if (doc && !(await settle(doc))) { toast(t('notepad.toast.exportBlocked'), 5000); return; }
    const id = doc ? doc.id : idOf(key);
    if (!id) return;
    try {
      const out = await window.lair.exportNote(id);
      if (out) toast(t('notepad.toast.exported', { path: out.path }), 4000);
    } catch (reason) { toast(t('notepad.error.export', { reason: messageOf(reason) }), 5000); }
  } finally { exporting.delete(key); }
}

async function removeNote(key: string) {
  const id = idOf(key);
  if (!id || removing.has(id)) return;
  removing.add(id);
  try {
    // Skip confirmation only when both edited and saved bodies are blank. Titles derive from bodies. Ask on read failure (null).
    const doc = docs.get(key);
    const body = await bodyOf(key);
    // Recheck the current document after awaiting in case the user opened and edited it. Ask if the object changed.
    const now = docs.get(key);
    const empty = body !== null && !body.trim() && now === doc && (!now || (!now.body.trim() && !now.savedBody.trim()));
    const ok = empty || await confirmDialog({ title: t('notepad.delete.title'), body: t('notepad.delete.body', { title: titleFor(key) }),
      confirmLabel: commonText('common.delete'), danger: true, defaultCancel: true });
    if (!ok) return;
    try { await window.lair.deleteNote(id); }
    catch (reason) { toast(t('notepad.error.delete', { reason: messageOf(reason) }), 5000); return; }
    removeLocal(id);
    toast(t('notepad.toast.deleted'), 2500);
  } finally { removing.delete(id); }
}

/**
 * Shared context menu for tabs (.np-tab) and all note rows (.np-row). Groups include open (rows only), insert into chat, copy all and export as .md,
 * close tab and close other tabs (tabs only), then delete. build reads only in-memory summaries without IPC or await. Read the body on click.
 */
export function notepadMenuGroups(target: Element): MenuGroup[] | null {
  const holder = target.closest<HTMLElement>('[data-note-id]');
  const key = holder?.dataset.noteId;
  if (!holder || !key) return null;
  const isTab = holder.classList.contains('np-tab');
  const doc = docs.get(key);
  if (!doc && !byId.has(key)) return null;
  const saved = idOf(key) !== null;
  const unsaved = saved ? undefined : t('notepad.blocked.unsaved');
  const emptyDraft = !saved && !doc?.body ? unsaved : undefined;
  const chat = focusedDraftTarget();
  // The first save may change the key. Have run read the Doc's current key on click instead of capturing it.
  const now = () => doc?.key ?? key;
  const opener: MenuItem[] = isTab ? [] : [{ label: commonText('common.open'), icon: 'arrow-square-out', run: () => openNote(now()) }];
  const content: MenuItem[] = [
    { label: t('notepad.menu.toChat'), icon: 'chat-circle', disabled: chat.reason ?? emptyDraft,
      run: () => { void bodyOf(now()).then(body => { if (body !== null) void insertDraft(chat, body); }); } },
    { label: t('notepad.menu.copyAll'), icon: 'copy', disabled: emptyDraft,
      run: () => { void bodyOf(now()).then(body => { if (body !== null) copyText(body); }); } },
    { label: t('notepad.menu.export'), icon: 'export', disabled: unsaved, run: () => { void exportNote(now()); } },
  ];
  const tabItems: MenuItem[] = isTab ? [
    { label: t('notepad.menu.closeTab'), icon: 'x', run: () => { void closeTab(now()); } },
    { label: t('notepad.menu.closeOthers'), disabled: tabs.length < 2 ? t('notepad.blocked.onlyTab') : undefined, run: () => { void closeOthers(now()); } },
  ] : [];
  const remove: MenuItem[] = saved ? [{ label: `${commonText('common.delete')}…`, icon: 'trash', danger: true, run: () => { void removeNote(now()); } }] : [];
  // Copy to another computer defaults to all notes from tabs and one from rows. Preview offers one or all. Unsaved new notes cannot be sent.
  const rowId = idOf(key);
  const transfer: MenuItem[] = isTab ? transferMenuGroup({ selection: { kind: 'notes', ids: 'all' } })
    : rowId !== null ? transferMenuGroup({ selection: { kind: 'notes', ids: [rowId] }, scopeChoice: true }) : [];
  const groups = [opener, content, transfer, tabItems, remove].filter(group => group.length > 0);
  return groups.length ? groups : null;
}

// ---- Server events ----

/** Saves and deletions from other windows or the web. Replace open unedited bodies while preserving caret and scroll. Leave edits for conflict detection on next save. */
function onChanged(change: NoteChange) {
  if (!open) return;
  if (change.kind === 'deleted') {
    // Keep edited notes marked deleted. Remove unedited tabs.
    const doc = docs.get(change.id);
    if (doc && !doc.gone && dirty(doc)) markMissing(doc); else removeLocal(change.id, false);
    return;
  }
  const summary = change.note;
  const doc = docs.get(summary.id);
  upsertSummary(summary);
  // Only sync the list for local or stale events and edited notes, which will conflict on the next save.
  if (doc && summary.revision > doc.revision && !dirty(doc)) {
    if (doc === current() && doc.loaded) void refresh(doc);
    else { doc.loaded = false; doc.title = summary.title; setTabLabel(doc); }
  }
  if (showingList) { if (searchInput.value.trim()) runSearch(); else renderList(); }
}

async function refresh(doc: Doc) {
  if (doc.id === null) return;
  let note: Note | null;
  try { note = await window.lair.readNote(doc.id); } catch { return; }
  if (!note || doc.gone || dirty(doc) || note.revision <= doc.revision) return;
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const top = textarea.scrollTop;
  fill(doc, note);
  if (current() !== doc) return;
  textarea.value = doc.body;
  const length = doc.body.length;
  textarea.setSelectionRange(Math.min(start, length), Math.min(end, length));
  textarea.scrollTop = top;
}

// ---- Opening and closing ----

function setSplit(on: boolean) {
  document.getElementById('workspace')?.classList.toggle('split', on);
  document.getElementById('app')?.classList.toggle('panel-open', on);
}

function build() {
  if (built) return;
  built = true;
  conflictBar = node('div', 'np-conflict hidden');
  conflictBar.setAttribute('role', 'alert');
  conflictText = node('span', 'np-conflict-text', t('notepad.conflict.text'));
  const theirs = node('button', 'np-conflict-btn', t('notepad.conflict.theirs'));
  theirs.type = 'button';
  const mine = node('button', 'np-conflict-btn', t('notepad.conflict.mine'));
  mine.type = 'button';
  const keep = node('button', 'np-conflict-btn hidden', t('notepad.missing.keep'));
  keep.type = 'button';
  const discard = node('button', 'np-conflict-btn hidden', t('notepad.missing.discard'));
  discard.type = 'button';
  conflictButtons = [theirs, mine];
  missingButtons = [keep, discard];
  conflictBar.append(conflictText, theirs, mine, keep, discard);

  tabsHost = node('div', 'np-tabs');
  tabsHost.setAttribute('role', 'tablist');
  tabsHost.setAttribute('aria-label', t('notepad.tabs.aria'));

  editorHost = node('div', 'np-editor');
  textarea = node('textarea', 'np-text');
  textarea.maxLength = NOTE_MAX_CHARS;
  textarea.placeholder = t('notepad.body.placeholder');
  textarea.setAttribute('aria-label', t('notepad.body.aria'));
  wireNotepadSelectionMenu(textarea);
  // Switching tabs, opening the list or closing the panel closes the dictation field, stops listening and sends text to the clipboard.
  // The Doc object survives ID changes on first save, so current() === doc suffices.
  registerDictationField(textarea, { key: 'notepad', begin: () => {
    const doc = current();
    if (!doc || showingList) return null;
    return () => notepadPanelOpen() && !showingList && current() === doc;
  } });
  editorHost.append(textarea);

  listHost = node('div', 'np-list hidden');
  listNav = panelNav({ search: { placeholder: t('notepad.search.placeholder'), label: t('notepad.search.aria'), onInput: () => runSearch() } });
  searchInput = listNav.el.querySelector<HTMLInputElement>('input')!;
  searchInput.autocomplete = 'off';
  rowsHost = node('div', 'np-rows');
  listHost.append(listNav.el, rowsHost);

  el('notepad-body').replaceChildren(conflictBar, tabsHost, editorHost, listHost);

  // Input updates memory only and refreshes the active title only on first-line changes. Create on first character and debounce subsequent saves by 600 ms.
  // Block and report input or pastes over 50,000 characters to prevent silent truncation. This limit keeps plain text input and switching within one frame.
  textarea.addEventListener('beforeinput', event => {
    const added = event.data ?? event.dataTransfer?.getData('text/plain') ?? '';
    if (!added) return;
    const next = textarea.value.length - (textarea.selectionEnd - textarea.selectionStart) + added.length;
    if (next <= NOTE_MAX_CHARS) return;
    event.preventDefault();
    toast(t('notepad.toast.tooLong', { max: NOTE_MAX_CHARS.toLocaleString() }), 5000);
  });
  textarea.addEventListener('input', () => {
    const doc = current();
    if (!doc || !doc.loaded) return;
    doc.body = textarea.value;
    // Reverting to saved text skips saving again, so use the saved title with secrets masked.
    const title = (doc.body === doc.savedBody ? byId.get(doc.key)?.title : undefined) ?? titleOf(doc.body);
    if (title !== doc.title) { doc.title = title; setTabLabel(doc); }
    if (held(doc)) return;
    if (doc.id === null) { void persist(doc); return; }
    schedule(doc);
  });
  // Tab indents two spaces. Preserve default focus navigation during Korean composition or with Shift.
  textarea.addEventListener('keydown', event => {
    if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || textarea.readOnly) return;
    event.preventDefault();
    if (!document.execCommand('insertText', false, '  ')) {
      textarea.setRangeText('  ', textarea.selectionStart, textarea.selectionEnd, 'end');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  textarea.addEventListener('blur', () => { const doc = current(); if (doc) stash(doc); });

  // Use one handler for the whole tab strip. panelRow's onOpen handles list rows.
  tabsHost.addEventListener('click', event => {
    const tab = (event.target as Element).closest<HTMLElement>('.np-tab');
    const key = tab?.dataset.noteId;
    if (!key) return;
    if ((event.target as Element).closest('.np-tab-close')) void closeTab(key); else activate(key);
  });

  theirs.addEventListener('click', () => {
    const doc = current();
    if (!doc?.conflict) return;
    window.clearTimeout(doc.timer);
    fill(doc, doc.conflict);
    paintEditor();
  });
  mine.addEventListener('click', () => {
    const doc = current();
    if (!doc?.conflict) return;
    doc.revision = doc.conflict.revision;
    doc.conflict = null;
    doc.force = true;
    paintConflict();
    void persist(doc);
  });
  // Preserve deleted text by saving the body as a new note without ID at version zero and updating the tab with the returned ID. Discard removes the tab.
  keep.addEventListener('click', () => {
    const doc = current();
    if (!doc?.missing) return;
    if (!doc.body) { removeLocal(doc.key); return; }
    doc.id = null;
    doc.revision = 0;
    doc.missing = false;
    doc.force = true;
    paintConflict();
    // Wait for pending saves using the old ID before sending as a new note.
    void (doc.run ?? Promise.resolve()).catch(() => undefined).then(() => persist(doc));
  });
  discard.addEventListener('click', () => {
    const doc = current();
    if (doc?.missing) removeLocal(doc.key);
  });
  paintView();
}

/** Open the panel and read the list once. Load only the active tab's body. */
async function begin() {
  const ticket = ++openTicket;
  // Reload unedited notes because they may have changed while closed.
  for (const doc of docs.values()) if (doc.id !== null && !dirty(doc)) doc.loaded = false;
  if (!tabs.length) restoreTabs();
  const known = new Set<Doc>([...docs.values()].filter(doc => doc.id !== null));
  if (!current() && tabs.length) active = tabs[0];
  if (tabs.length) {
    renderTabs(); paintEditor(); paintView();
    const first = current();
    if (first) void load(first);
  }
  let list: NoteSummary[] | null = null;
  let failure = '';
  const seq = ++listSeq;
  try { list = await window.lair.listNotes(); }
  catch (reason) {
    failure = messageOf(reason);
  }
  if (ticket !== openTicket || !open) return;
  // Discard this response, success or failure, if a retry already obtained a newer list.
  if (seq === listSeq) listFailure = failure;
  else { failure = ''; list = null; }
  if (failure && !showingList) {
    const now = Date.now();
    if (now - listError > ERROR_TOAST_GAP_MS) { listError = now; toast(t('notepad.error.list', { reason: failure }), 4000); }
  }
  if (list) {
    setSummaries(list);
    // Remove tabs deleted elsewhere unless edited, in which case preserve text and mark deleted. Sync names to list titles.
    // Skip notes assigned IDs while waiting because this list may omit them.
    for (const key of [...tabs]) {
      const doc = docs.get(key);
      if (!doc || doc.id === null) continue;
      const summary = byId.get(doc.id);
      if (!summary) {
        if (!known.has(doc)) continue;
        if (dirty(doc)) markMissing(doc);
        else { doc.gone = true; docs.delete(key); tabs = tabs.filter(item => item !== key); }
        continue;
      }
      if (!doc.loaded) doc.title = summary.title;
    }
  }
  // With no open tabs, open the most recent note or one blank draft if none exist.
  if (!tabs.length) {
    const latest = summaries[0];
    if (latest) { docFor(latest.id); tabs.push(latest.id); active = latest.id; } else { newDraft(false); return; }
  }
  if (!tabs.includes(active)) active = tabs[0];
  persistTabs();
  renderTabs();
  paintEditor();
  if (showingList) renderList();
  const doc = current();
  if (doc) void load(doc);
}

/** When focus is false (AI UI command), preserve focus on first panel display. */
export function openNotepadPanel(focus = true) {

  // Capture the opener before changing state because rendering moves focus to the input.
  noteOpener();
  build();
  // Prefetch peers for synchronous access by the copy-to-another-computer menu.
  refreshTransferPeers();
  if (!open) {
    // Close other right panels first to keep only one open.
    if (schedulePanelOpen()) closeSchedulePanel();
    if (app.panel !== null) setPanel(null);
    open = true;
    focusOnShow = focus;
    setSplit(true);
    void begin();
  }
  scheduleRender();
}

export function closeNotepadPanel() {
  if (!open) return;
  open = false;
  openTicket++;
  flushAll();
  const doc = current();
  if (doc && built) stash(doc);
  if (built) closeMenuIn(el('notepad-panel'));
  if (app.panel === null && !schedulePanelOpen()) setSplit(false);
  scheduleRender();
}

export function notepadPanelOpen(): boolean { return open; }

export function renderNotepadPanel() {
  const button = el('notepad-btn');
  // When another right panel opens, close this one and let that panel manage the split indicator.
  if (open && (app.panel !== null || schedulePanelOpen())) { open = false; openTicket++; flushAll(); }
  button.classList.toggle('active', open);
  const panel = el('notepad-panel');
  panel.classList.toggle('hidden', !open);
  if (!open) return;
  build();
  // Maintain the split while open even if disabled elsewhere.
  if (!document.getElementById('workspace')?.classList.contains('split')) setSplit(true);
  const doc = current();
  const readOnly = !doc?.loaded || !inputOpen();
  if (textarea.readOnly !== readOnly) textarea.readOnly = readOnly;
  // Focus the input (search in list view) only once when the panel becomes visible.
  if (focusOnShow) {
    focusOnShow = false;
    (showingList ? searchInput : textarea).focus({ preventScroll: true });
  }
}

export function wireNotepadPanel() {
  if (wired) return;
  wired = true;
  el('notepad-btn').addEventListener('click', () => { if (open) closeNotepadPanel(); else openNotepadPanel(); });
  el('notepad-panel-close').addEventListener('click', closeNotepadPanel);
  el('notepad-new').addEventListener('click', () => { build(); newDraft(); });
  el('notepad-list').addEventListener('click', () => {
    build();
    const doc = current();
    if (doc && !showingList) stash(doc);
    showingList = !showingList;
    paintView();
    if (showingList) { renderList(); searchInput.focus(); } else textarea.focus({ preventScroll: true });
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(); });
  window.addEventListener('beforeunload', flushAll);
  if (window.lair?.onNotesChanged) window.lair.onNotesChanged(onChanged);
}
