// Lair shared memory UI covering the memory panel, saved lines below replies and delivery history in applied rules.
// Reuse Claude auto memory panel components and classes (memory.ts) for the shell, rows and buttons. Use confirmDialog for confirmation.
import { COMMON_MEMORY_LIMITS, memoryChars } from '../shared/common-memory.js';
import type { AppActionRecord, CommonMemory, CommonMemoryAction, CommonMemoryLogEntry, CommonMemoryResult, CommonMemoryScope, Session, Turn } from '../shared/contracts.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { originText } from './migrate-memory-list.js';
import { confirmDialog, toast } from './modals.js';
import { panelNav, panelRow, panelState, setRowOpen } from './panel-kit.js';
import { afterLeavingSettings } from './panels.js';
export { openInstructions } from './panels.js';
import { openListedSession } from './sidebar.js';
import { app, scheduleRender, sessionExists } from './state.js';
import { messageOf, node } from './util.js';
import { isPublicEngine } from '../logic/engines.js';
import { afterTyping, armExpiryTimer, clearExpiryTimer, noteHostNow, sweepFeatureWatches, typingInForm, expirySupported, expiredFold, expiryField, expiryRequestValue, extendBox, isExpired, isTimed, monthDay, newExpiryState, rowTitle, searchText, untilDay, untilText, type ExpiryState, type MemoryGroup } from './expiry-ui.js';
import { engineNames, memoryOptionFields, memoryOptionsSupported, newMemoryOptions, sameEngines, type MemoryOptions } from './memory-fields.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as settingsText } from '../shared/i18n/settings.js';
import { t as startText } from '../shared/i18n/start.js';
import { wireLocal } from '../shared/i18n/wire.js';

type Listed = Extract<CommonMemoryResult, { ok: true; kind: 'list' }>;
type Failed = Extract<CommonMemoryResult, { ok: false }>;

/** Sync host time only from accepted responses so discarded late replies cannot roll back the offset. Estimate response time midway between sending and receiving. */
const call = (action: CommonMemoryAction): Promise<CommonMemoryResult> => window.lair.commonMemory(action);
const content = () => document.getElementById('ai-memory')!;
const count = (value: number) => value.toLocaleString(uiLocale());
/** Store only keys for status and guidance. Call t() on use. */
const HOW_KEY = { manual: 'start.memory.how.manual', candidate: 'start.memory.how.candidate', auto: 'start.memory.how.auto', imported: 'start.memory.how.imported' } as const;
const ACTION_KEY = { add: 'start.memory.action.add', edit: 'start.memory.action.edit', move: 'start.memory.action.move', delete: 'start.memory.action.delete' } as const;
/** Failure text categories used to build failure and limit message keys. */
type What = 'save' | 'move' | 'delete' | 'undo';
/** Character counts appear only once usage reaches 80% of the limit. */
const nearLimit = (used: number, limit: number) => used * 100 >= limit * 80;
/** Editor counter, empty while far from the item limit. */
const counterText = (used: number, max: number) => nearLimit(used, max) ? startText('start.memory.counter', { used: count(used), max: count(max) }) : '';
/** Date and time without seconds. */
const shortTime = (value: string) => new Date(value).toLocaleString(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' });
/** Engine note for a memory limited to some engines. */
function engineLimit(engines: CommonMemory['engines']): string | null {
  const names = engineNames(engines);
  if (!names) return null;
  return engines!.filter(isPublicEngine).length === 1 ? startText('start.memory.onlyEngine', { name: names }) : names;
}

function button(label: string, className = 'lair-handoff-open'): HTMLButtonElement {
  const b = node('button', className, label) as HTMLButtonElement;
  b.type = 'button';
  return b;
}

/** Localize failure reasons via errorI18n when supplied, otherwise use the received sentence. */
const reasonOf = (result: Failed) => wireLocal(result.errorI18n, result.error);

/** Shared write handling returns true on success. Callers handle sensitive confirmations. Notify on other failures. */
function failureToast(result: Failed, what: What) {
  if (result.code === 'limit') {
    const used = result.usage !== undefined ? ` ${startText('start.memory.limitUsed', { used: count(result.usage) })}` : '';
    toast(`${startText(`start.memory.limit.${what}`)}${used} ${startText('start.memory.limitItem', { item: count(COMMON_MEMORY_LIMITS.item), scope: count(COMMON_MEMORY_LIMITS.scope) })}`, 6000);
  } else toast(startText(`start.memory.fail.${what}`, { reason: reasonOf(result) }).trim(), 5000);
}

/** Failure message for thrown errors. */
const failedText = (what: What, reason: unknown) => startText(`start.memory.fail.${what}`, { reason: messageOf(reason) });

async function confirmSensitive(reason: string | undefined): Promise<boolean> {
  return confirmDialog({ title: startText('start.memory.sensitiveTitle'), body: `${reason ? `${reason}\n` : ''}${startText('start.memory.sensitiveBody')}`, confirmLabel: commonText('common.save'), danger: true, defaultCancel: true });
}

function sourceButton(sessionId: string | undefined): HTMLElement | null {
  if (!sessionId) return null;
  const open = button(startText('start.memory.sourceChat'));
  if (!sessionExists(sessionId)) { open.disabled = true; open.title = startText('start.memory.sourceGone'); return open; }
  open.title = startText('start.memory.sourceGo');
  open.addEventListener('click', () => afterLeavingSettings(() => openListedSession(sessionId)));
  return open;
}

// Memory panel

interface PanelCtx { opener: HTMLElement; sessionId?: string; ticket: number; data: Listed; toSession?: boolean }
/**
 * Keep edit drafts, initial versions for detecting save conflicts and selected durations (key, date, time) across renders.
 * saving holds submitted text and duration as JSON. sync updates the current editor button lock even if a list redraw rebuilt the editor.
 */
let editing = new Map<string, { text: string; rev: number; until?: ExpiryState; options?: MemoryOptions; changed?: boolean; saving?: string; sync?: () => void }>();
/** Open memory panel. Refresh on shared memory snapshot changes. */
let openPanel: { opener: HTMLElement; sessionId?: string; ticket: number; status?: string; toSession?: boolean; projectId?: string } | undefined;
let logOpen = false;

type MemorySeg = 'all' | 'global' | 'project' | 'session';
/** Navigation values survive panel reopening and reset on app restart. */
const memoryView = { query: '', seg: 'all' as MemorySeg };
/** Reset expanded inline memories, add form state and draft, and collapsed groups on each panel open. */
let openRows = new Set<string>();
let adding = false;
let addDraft = '';
let addScope: string | undefined;
const foldOpen = { others: false, removed: false, expired: false };
/** Preserve the add form expiration selection across redraws. */
let addExpiry: ExpiryState = newExpiryState();
/** Name and engines chosen in the add form across redraws. */
let addOptions: MemoryOptions = newMemoryOptions();
/** Controls to open, clear and sync buttons on the current add form. Absent during loading. */
let addControl: { form: HTMLElement; open: () => void; reset: () => void; sync: () => void } | undefined;
/** Update current navigation and refilter displayed items without fetching. Shared by clear filters and successful additions. */
let showView: ((seg: MemorySeg) => void) | undefined;
/** Pending addition text, scope and duration as JSON. Keep outside the form so redraws cannot reenable Save. */
let addSaving: string | undefined;
const addSnapshot = () => JSON.stringify([addDraft, addScope, addExpiry, addOptions]);

/** Open memory with a one-line status from the previous action. toSession filters by conversation and defaults additions to this conversation across redraws. */
type MemoryPlace = { opener: HTMLElement; sessionId?: string; status?: string; toSession?: boolean };
let visit: (place: MemoryPlace) => void;
export function setMemoryDestination(open: typeof visit) { visit = open; }
export function openCommonMemory(opener: HTMLElement, sessionId?: string, status?: string, toSession?: boolean) {
  visit({ opener, sessionId, status, toSession });
}

let sequence = 0;
const textPanelCurrent = (ticket: number) => openPanel?.ticket === ticket && !app.backendUnavailable;
export const memoryEditing = () => Boolean(addDraft || addOptions.title || [...editing.values()].some(item => item.changed) || openExtends.size);
export const memorySaving = () => Boolean(addSaving || [...editing.values()].some(item => item.saving) || [...openExtends.values()].some(item => item.busy));
export function unmountMemory() {
  clearExpiryTimer();
  editing.clear();
  openExtends.clear();
  addDraft = '';
  addOptions = newMemoryOptions();
  replaceContent();
  titleAction()?.remove();
}

/** The section title row around the list, when the page has one. */
const titleRow = () => content().parentElement?.querySelector<HTMLElement>(':scope > .cv-section-head');
const titleAction = () => titleRow()?.querySelector<HTMLElement>(':scope > [data-memory-actions]');

/** Keep the add button on the title row, outside the redrawn list, and refresh its label. */
function showTitleAction() {
  const head = titleRow();
  if (!head) return;
  let box = titleAction();
  if (!box) {
    box = node('div', 'cv-actions');
    box.dataset.memoryActions = '';
    const add = button('', 'btn sv2-btn is-small');
    add.addEventListener('click', toggleAdd);
    box.append(add);
    head.append(box);
  }
  box.firstElementChild!.textContent = startText('start.memory.add');
}

export async function mountMemory(opener: HTMLElement, sessionId?: string, status?: string, toSession?: boolean, projectId?: string) {
  if (app.backendUnavailable || app.restarting) return;
  editing = new Map();
  openRows = new Set();
  adding = false;
  addDraft = '';
  addScope = undefined;
  addControl = undefined;
  showView = undefined;
  openExtends.clear();
  foldOpen.others = false;
  foldOpen.removed = false;
  foldOpen.expired = false;
  addExpiry = newExpiryState();
  addOptions = newMemoryOptions();
  clearExpiryTimer();
  if (toSession) { memoryView.seg = 'session'; memoryView.query = ''; }
  const ticket = ++sequence;
  replaceContent(node('p', 'lair-preview-notice', startText('start.memory.loading')));
  showTitleAction();
  openPanel = { opener, projectId, ...(sessionId ? { sessionId } : {}), ticket, ...(status ? { status } : {}), ...(toSession ? { toSession } : {}) };
  // Install the leave hook first to release openPanel and its opener even before the first list arrives.
  armPanel([], ticket);
  await paint(opener, sessionId, ticket);
}

/** Close any context menu opened from a memory row here before replacing window content. */
function replaceContent(...nodes: HTMLElement[]) {
  closeContextMenuIn(content());
  content().replaceChildren(...nodes);
}

/** Remember keyboard focus on search, add fields, row text fields and buttons, filters and switches before rendering. */
function focusSpot(): { selector: string; start: number | null; end: number | null } | undefined {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !content().contains(active)) return undefined;
  let selector: string | undefined;
  const row = active.closest<HTMLElement>('.lair-cm-row[data-id]');
  if (row?.dataset.id) {
    const head = `.lair-cm-row[data-id="${CSS.escape(row.dataset.id)}"] `;
    if (active instanceof HTMLTextAreaElement) selector = `${head}textarea`;
    else if (active.classList.contains('lair-cm-name')) selector = `${head}.lair-cm-name`;
    else if (active.classList.contains('cron-card-toggle')) selector = `${head}.cron-card-toggle`;
    else if (active.classList.contains('pk-more')) selector = `${head}.pk-more`;
    else selector = `${head}.pk-main`;
  } else if (active.closest('.pk-nav')) {
    if (active.classList.contains('fl-search')) selector = '.pk-nav .fl-search';
    else if (active.classList.contains('cron-card-toggle')) selector = '.pk-nav .cron-card-toggle';
    else if (active.classList.contains('se-opt') && active.parentElement) {
      const n = Array.prototype.indexOf.call(active.parentElement.children, active) + 1;
      if (n > 0) selector = `.pk-nav .se-opt:nth-child(${n})`;
    }
  } else if (active.closest('.lair-cm-add')) {
    if (active instanceof HTMLTextAreaElement) selector = '.lair-cm-add textarea';
    else if (active.classList.contains('lair-cm-name')) selector = '.lair-cm-add .lair-cm-name';
    else if (active instanceof HTMLSelectElement) selector = '.lair-cm-add select';
    else if (!active.closest('.lair-cm-add[hidden]')) selector = '.lair-cm-add textarea';
  }
  if (!selector) return undefined;
  const typed = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  return { selector, start: typed ? active.selectionStart : null, end: typed ? active.selectionEnd : null };
}

function restoreFocus(spot: ReturnType<typeof focusSpot>) {
  if (!spot) return;
  const root = content();
  let target = root.querySelector<HTMLElement>(spot.selector);
  if (!target || target.closest('[hidden]')) target = root.querySelector<HTMLElement>('.pk-nav .fl-search');
  if (!target) return;
  target.focus({ preventScroll: true });
  if (spot.start !== null && spot.end !== null && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value) {
    try { target.setSelectionRange(spot.start, spot.end); } catch { /* Focus remains even if selection restoration fails */ }
  }
}

/**
 * Allow one list request at a time. If another is needed (again), fetch once more afterward and render only the last result.
 * Refresh only on write counter changes (commonMemoryStamp minus commonMemoryEdges), version conflicts or expiration. Local changes also refresh via the counter without a separate fetch after response.
 */
let listing: { ticket: number; again: boolean } | undefined;

/** Refresh the open memory list. If fetching, flag one follow-up only. */
function refreshPanel() {
  const panel = openPanel;
  if (!panel || !textPanelCurrent(panel.ticket)) return;
  if (listing?.ticket === panel.ticket) { listing.again = true; return; }
  // Defer and coalesce refreshes during input, even across multiple expirations, since replies would be discarded. Keep the post-fetch input check.
  if (typingInForm()) { afterTyping(refreshPanel); return; }
  void paint(panel.opener, panel.sessionId, panel.ticket);
}

async function paint(opener: HTMLElement, sessionId: string | undefined, ticket: number) {
  const mine = { ticket, again: false };
  listing = mine;
  const current = () => listing === mine && textPanelCurrent(ticket);
  // With a rendered list, show errors only in the status line and preserve forms and drafts even on failure during input. Retries share pending reads.
  const failed = (reason: string) => {
    const title = startText('start.memory.openFailed', { reason }).trim();
    const line = content().querySelector<HTMLElement>('.lair-cm-body') ? content().querySelector<HTMLElement>('.lair-rule-status') : null;
    if (line) {
      // Failed expiration refreshes leave stale active rows. Offer retry in the status line. A reconnect handshake also refreshes.
      const retry = button(commonText('common.retry'));
      retry.addEventListener('click', refreshPanel);
      line.replaceChildren(`${title} `, retry);
      line.hidden = false;
      return;
    }
    armPanel([], ticket);
    replaceContent(panelState({ kind: 'error', title, action: { label: commonText('common.retry'), run: refreshPanel } }));
  };
  try {
    let result: CommonMemoryResult;
    let sent: number;
    // During time or text selection, discard results without syncing the clock and refresh once after input. Check before again
    // to avoid repeated reads during input.
    for (;;) {
      mine.again = false; sent = Date.now(); result = await call({ kind: 'list', ...(sessionId ? { sessionId } : {}) });
      if (!current()) return;
      if (typingInForm()) { afterTyping(refreshPanel); return; }
      if (!mine.again) break;
    }
    if (!result.ok || result.kind !== 'list') { failed(result.ok ? '' : reasonOf(result)); return; }
    if (openPanel?.projectId) result = { ...result, currentProjectId: openPanel.projectId };
    noteHostNow(result.now, sent);
    // Reset conversation scope to all when the conversation disappears.
    if (memoryView.seg === 'session' && !result.session) memoryView.seg = 'all';
    const ctx: PanelCtx = { opener, ...(sessionId ? { sessionId } : {}), ticket, data: result, ...(openPanel?.ticket === ticket && openPanel.toSession ? { toSession: true } : {}) };
    const spot = focusSpot();
    // Rerendered rows reattach controls. Release edit and extension DOM for removed rows.
    releaseDom(false);
    replaceContent(...panelNodes(ctx, openPanel?.ticket === ticket ? openPanel.status : undefined));
    showTitleAction();
    sweepFeatureWatches();
    restoreFocus(spot);
    // Reset one timer per render for the nearest expiration or display boundary.
    armPanel(result.memories, ticket);
  } catch (reason) {
    if (current()) failed(messageOf(reason));
  } finally {
    if (listing === mine) listing = undefined;
    scheduleRender();
  }
}

/** Install the expiration timer and leave hook. With no list, use an empty list and install only the hook. */
function armPanel(items: CommonMemory[], ticket: number) {
  armExpiryTimer(items, () => textPanelCurrent(ticket) && openPanel?.ticket === ticket, refreshPanel, () => releaseDom(true));
}

/** Release controls retaining rendered DOM. Panel cleanup on leave also releases filtering and add form controls. */
function releaseDom(leave: boolean) {
  for (const entry of editing.values()) delete entry.sync;
  for (const entry of openExtends.values()) delete entry.sync;
  // Release openPanel.opener on leave too. openCommonMemory sets a new one after clearExpiryTimer on reopening.
  if (leave) { showView = undefined; addControl = undefined; openPanel = undefined; if (logCache) delete logCache.list; }
}

/** Update the single status line in place and store it in panel state across redraws. The change counter refreshes the list separately. */
function setPanelStatus(ticket: number, status: string) {
  if (openPanel?.ticket !== ticket || !textPanelCurrent(ticket)) return;
  openPanel.status = status;
  const line = content().querySelector<HTMLElement>('.lair-rule-status');
  if (line) { line.textContent = status; line.hidden = false; }
}

/** Components in the currently rendered memory row, including its replacement after redraw. */
const rowPart = (id: string, selector: string) => content().querySelector<HTMLElement>(`.lair-cm-row[data-id="${CSS.escape(id)}"] ${selector}`);

function projectName(data: Listed, id: string | undefined): string {
  const found = data.projects.find(item => item.id === id);
  if (!found) return startText('start.memory.scope.project');
  // Unregistered projects have empty names. Distinguish them by the first eight ID characters.
  return found.name || (found.registered ? startText('start.memory.scope.project') : startText('start.memory.scope.removedNamed', { id: found.id.slice(0, 8) }));
}

/** Conversation title from UI state or empty string. */
const sessionTitleOf = (id: string) => app.snapshot?.sessions.find(item => item.id === id)?.title ?? '';
/** Current conversation heading at the top of the panel. Omit the name if unknown. */
const sessionGroupTitle = (id: string) => { const title = sessionTitleOf(id); return title ? startText('start.memory.scope.sessionNamed', { title }) : startText('start.memory.scope.session'); };

/** Memory scope label. Use this conversation for conversation scope. */
function scopeName(data: Listed, scope: CommonMemoryScope, projectId: string | undefined): string {
  if (scope === 'global') return startText('start.memory.scope.global');
  if (scope === 'session') return startText('start.memory.scope.session');
  return projectName(data, projectId);
}

/** Collapsible groups for other projects, deleted projects and past entries. Only the past group uses title for the visible count. */
interface MemoryFold { el: HTMLDetailsElement; key: 'others' | 'removed' | 'expired'; groups: MemoryGroup[]; title?: HTMLElement }

/** Normalize both sides identically for search. */
const searchKey = (text: string) => text.normalize('NFC').toLowerCase();

function panelNodes(ctx: PanelCtx, status?: string): HTMLElement[] {
  const { data } = ctx;
  const makeGroup = (seg: MemoryGroup['seg'], title: string, used: number, items: CommonMemory[]): MemoryGroup => {
    const el = node('div', 'pk-grp');
    const head = node('div', 'pk-group');
    head.append(node('span', '', title));
    if (nearLimit(used, data.limits.scope)) head.append(node('span', 'pk-usage', startText('start.memory.usage', { used: count(used), max: count(data.limits.scope) })));
    el.append(head);
    const rows = items.map(item => ({ item, text: searchKey(searchText(item)) }));
    if (!items.length) {
      el.append(node('p', 'lair-preview-notice', startText('start.memory.empty')));
      return { el, seg, rows };
    }
    const list = node('ul', 'pk-rows');
    el.append(list);
    return { el, seg, rows, list };
  };
  const past: CommonMemory[] = [];
  const global: CommonMemory[] = [];
  const session: CommonMemory[] = [];
  const projects = new Map<string, CommonMemory[]>();
  for (const item of data.memories) {
    if (isExpired(item)) past.push(item);
    else if (item.scope === 'global') global.push(item);
    else if (item.scope === 'session') session.push(item);
    else if (item.projectId) {
      const items = projects.get(item.projectId);
      if (items) items.push(item);
      else projects.set(item.projectId, [item]);
    }
  }
  const of = (projectId: string) => projects.get(projectId) ?? [];
  const groups: MemoryGroup[] = [makeGroup('global', startText('start.memory.scope.global'), data.usage.global, global)];
  const current = data.currentProjectId ? data.projects.find(item => item.id === data.currentProjectId && item.registered) : undefined;
  if (current) groups.push(makeGroup('project', startText('start.memory.scope.projectNamed', { name: current.name }), data.usage.projects[current.id] ?? 0, of(current.id)));
  if (data.session) {
    const group = makeGroup('session', sessionGroupTitle(data.session.id), data.session.usage, session);
    const titleEl = group.el.querySelector<HTMLElement>('.pk-group > span');
    if (titleEl) titleEl.dataset.sessionTitle = data.session.id; // syncNames updates only this text on rename
    groups.push(group);
  }
  const folds: MemoryFold[] = [];
  const addFold = (key: MemoryFold['key'], title: string, lead: HTMLElement[], members: Array<{ title: string; id: string }>) => {
    const inner = members.map(member => makeGroup('project', member.title, data.usage.projects[member.id] ?? 0, of(member.id)));
    const total = members.reduce((sum, member) => sum + of(member.id).length, 0);
    const el = folded(title, [...lead, ...inner.map(group => group.el)], false, startText('start.ai.count', { n: total }));
    folds.push({ el, key, groups: inner });
  };
  const others = data.projects.filter(item => item.registered && item.id !== current?.id && of(item.id).length);
  if (others.length) addFold('others', startText('start.memory.scope.others'), [], others.map(item => ({ title: item.name, id: item.id })));
  const gone = data.projects.filter(item => !item.registered && of(item.id).length);
  if (gone.length) addFold('removed', startText('start.memory.scope.removed'), [node('p', 'lair-preview-notice', startText('start.memory.scope.removedNote'))], gone.map(item => ({ title: projectName(data, item.id), id: item.id })));

  if (past.length) {
    const pastTitles = new Map<string, string>(); // Compute each scope name once
    // Skip building collapsed rows outside search. apply builds them on expansion or search matches.
    const fold = expiredFold(past, item => { const key = `${item.scope}:${item.projectId ?? ''}`; let title = pastTitles.get(key); if (title === undefined) { title = scopeName(data, item.scope, item.projectId); pastTitles.set(key, title); } return { key, title }; }, searchKey, foldOpen.expired);
    folds.push({ el: fold.el, key: 'expired', groups: fold.groups, title: fold.title });
  }

  const body = node('div', 'lair-cm-body');
  body.append(...groups.map(group => group.el), ...folds.map(fold => fold.el));
  const logPart = logSection(ctx);
  const log = logPart.el;
  const emptyState = panelState({ kind: 'empty', title: startText('start.memory.empty'), action: { label: startText('start.memory.add'), run: () => addControl?.open() } });
  const noMatch = panelState({ kind: 'no-match', title: startText('start.memory.noMatch'), action: { label: commonText('common.clearFilter'), run: () => showView?.('all') } });

  const visibleIn = (group: MemoryGroup, q: string, build = true): number => {
    let shown = 0;
    const seg = memoryView.seg;
    const inScope = seg === 'all' || seg === group.seg;
    // Insert backward to preserve order without moving existing rows or drafts on search changes.
    let after: HTMLElement | null = null;
    for (let i = group.rows.length - 1; i >= 0; i--) {
      const row = group.rows[i];
      const show = inScope && (!q || row.text.includes(q));
      if (build && show && !row.el && group.list) {
        row.el = memoryRow(ctx, row.item, current?.id);
        group.list.insertBefore(row.el, after);
      }
      if (row.el) after = row.el;
      if (row.el && row.el.hidden === show) row.el.hidden = !show;
      if (show) shown += 1;
    }
    if (build && shown === group.rows.length) group.list = undefined;
    return shown;
  };

  // Forget search-forced expansion. Skip rescanning populated lists on reopening.
  for (const { el, key, groups: inner } of folds) {
    el.addEventListener('toggle', () => {
      if (!el.isConnected || memoryView.query.trim() || foldOpen[key] === el.open) return;
      foldOpen[key] = el.open;
      if (!el.open) return;
      for (const group of inner) {
        if (group.list && !group.el.hidden) visibleIn(group, '');
      }
    });
  }

  /** Change visibility only. Preserve drafts, expansion and focus by reusing rows. Avoid requests and layout reads. */
  function apply() {
    const q = searchKey(memoryView.query.trim());
    const seg = memoryView.seg;
    const keepEmpty = seg === 'all' && !q && data.memories.length > 0;
    let total = 0;
    for (const group of groups) {
      const shown = visibleIn(group, q);
      total += shown;
      const visible = shown > 0 || keepEmpty;
      if (group.el.hidden === visible) group.el.hidden = !visible;
    }
    for (const fold of folds) {
      let shown = 0;
      const build = Boolean(q) || foldOpen[fold.key];
      for (const group of fold.groups) {
        const n = visibleIn(group, q, build);
        shown += n;
        if (group.el.hidden === (n > 0)) group.el.hidden = n === 0;
      }
      total += shown;
      if (fold.title) {
        const title = startText('start.expiry.past', { n: shown });
        if (fold.title.textContent !== title) fold.title.textContent = title;
      }
      // Keep other projects' memories accessible even in project scope.
      const visible = (seg === 'all' || seg === 'project' || fold.key === 'expired') && shown > 0;
      if (fold.el.hidden === visible) fold.el.hidden = !visible;
      const open = q ? true : foldOpen[fold.key];
      if (fold.el.open !== open) fold.el.open = open;
    }
    const logVisible = seg === 'all' && !q;
    if (log.hidden === logVisible) log.hidden = !logVisible;
    if (logVisible) logPart.show();
    const none = total === 0;
    if (emptyState.hidden === (none && !q)) emptyState.hidden = !(none && !q);
    if (noMatch.hidden === (none && !!q)) noMatch.hidden = !(none && !!q);
  }

  const segOptions: Array<{ value: MemorySeg; label: string }> = [
    { value: 'all', label: startText('start.memory.seg.all') },
    { value: 'global', label: startText('start.memory.scope.global') },
    { value: 'project', label: startText('start.memory.scope.project') },
    ...(data.session ? [{ value: 'session' as const, label: startText('start.memory.seg.session') }] : []),
  ];
  const nav = panelNav({
    search: { placeholder: startText('start.memory.search'), label: startText('start.memory.search'), value: memoryView.query, onInput: query => { memoryView.query = query; apply(); } },
    seg: { label: startText('start.memory.segLabel'), value: memoryView.seg, options: segOptions, onChange: value => { memoryView.seg = value as MemorySeg; apply(); } },
  });
  showView = seg => { memoryView.query = ''; memoryView.seg = seg; nav.setQuery(''); nav.setSeg(seg); apply(); };
  // Keep the status line mounted but hidden when empty for in-place results.
  const line = node('p', 'lair-rule-status', status ?? '');
  line.setAttribute('role', 'status');
  line.hidden = !status;
  const card = node('div', 'sp-card cv-card lair-cm-card');
  card.append(nav.el, line, addForm(ctx), body, log, emptyState, noMatch);
  apply();
  return [card];
}

/** A fold row inside the memory card. Its content lives in the last child. */
function folded(title: string, body: HTMLElement[], open = false, meta?: string): HTMLDetailsElement {
  const box = node('details', 'cv-fold lair-cm-fold') as HTMLDetailsElement;
  box.open = open;
  const head = node('summary', 'sp-row');
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', title));
  if (meta) label.append(node('span', 'cv-desc', meta));
  head.append(label, node('span', 'cv-chev'));
  const inner = node('div', 'cv-fold-body');
  inner.append(...body);
  box.append(head, inner);
  return box;
}

/** Current conversation value in the add scope picker, distinct from project IDs. */
const SESSION_OPTION = 'scope:session';

/** Default additions to the filter scope. For all, prefer this conversation, then current project, then global. */
function defaultAddScope(ctx: PanelCtx): string {
  const { data } = ctx;
  const current = data.projects.find(item => item.id === data.currentProjectId && item.registered);
  if (memoryView.seg === 'global') return 'global';
  if (memoryView.seg === 'project') return current?.id ?? data.projects.find(item => item.registered)?.id ?? 'global';
  if (memoryView.seg === 'session') return data.session ? SESSION_OPTION : 'global';
  if (ctx.toSession && data.session) return SESSION_OPTION;
  return current?.id ?? 'global';
}

/** Header plus button toggles the add form. Ignore while loading without a form. Hide on close and keep the draft. */
function toggleAdd() {
  const control = addControl;
  if (!control || !control.form.isConnected) return;
  if (adding) { adding = false; control.form.hidden = true; return; }
  control.open();
}

function addForm(ctx: PanelCtx): HTMLElement {
  const { data } = ctx;
  const form = node('div', 'lair-cm-add');
  form.hidden = !adding;
  const scope = node('select', 'lair-cm-scope') as HTMLSelectElement;
  scope.setAttribute('aria-label', startText('start.memory.addScope'));
  const add = (value: string, label: string) => { const option = node('option', '', label) as HTMLOptionElement; option.value = value; scope.append(option); };
  add('global', startText('start.memory.scope.global'));
  for (const item of data.projects.filter(item => item.registered)) add(item.id, startText('start.memory.scope.projectNamed', { name: item.name }));
  if (data.session) add(SESSION_OPTION, startText('start.memory.scope.session'));
  const known = (value: string | undefined) => value !== undefined && Array.from(scope.options).some(option => option.value === value);
  scope.value = known(addScope) ? addScope! : defaultAddScope(ctx);
  scope.addEventListener('change', () => { addScope = scope.value; });
  const text = node('textarea', 'lair-rule-editor lair-cm-editor') as HTMLTextAreaElement;
  text.placeholder = startText('start.memory.addPlaceholder');
  text.setAttribute('aria-label', startText('start.memory.addAria'));
  text.rows = 3;
  text.value = addDraft;
  const bar = node('div', 'lair-rule-editbar');
  const length = node('span', 'lair-cm-count');
  const cancel = button(commonText('common.cancel'), 'btn btn-ghost');
  const save = button(startText('start.memory.addButton'), 'btn btn-primary');
  const sync = () => {
    const trimmed = text.value.trim();
    length.textContent = counterText(memoryChars(text.value), ctx.data.limits.item);
    length.classList.toggle('is-over', memoryChars(text.value) > ctx.data.limits.item);
    save.disabled = addSaving !== undefined || !trimmed || memoryChars(text.value) > ctx.data.limits.item || !until.valid() || !options.valid();
  };
  const options = memoryOptionFields(addOptions, { onChange: () => sync() });
  const until = expiryField(addExpiry, { allowKeep: false, onChange: () => sync() });
  text.addEventListener('input', () => { addDraft = text.value; sync(); });
  sync();
  const reset = () => {
    adding = false;
    addDraft = '';
    addScope = undefined;
    // Clear the object held by the form in place so the form and save handler read the same selection.
    Object.assign(addExpiry, newExpiryState());
    Object.assign(addOptions, newMemoryOptions());
    until.refresh();
    options.refresh();
    text.value = '';
    sync();
    if (document.activeElement instanceof HTMLElement && form.contains(document.activeElement)) document.activeElement.blur();
    form.hidden = true;
    sweepFeatureWatches();
  };
  cancel.addEventListener('click', reset);
  const open = () => {
    adding = true;
    form.hidden = false;
    // Keep the selected scope for existing drafts.
    const chosen = addScope === undefined || !addDraft ? defaultAddScope(ctx) : addScope;
    addScope = chosen;
    if (known(chosen)) scope.value = chosen;
    form.scrollIntoView({ block: 'nearest' });
    text.focus({ preventScroll: true });
  };
  addControl = { form, open, reset, sync };
  save.addEventListener('click', () => {
    void (async () => {
      const target: { scope: CommonMemoryScope; projectId?: string; sessionId?: string } = scope.value === 'global' ? { scope: 'global' }
        : scope.value === SESSION_OPTION && data.session ? { scope: 'session', sessionId: data.session.id } : { scope: 'project', projectId: scope.value };
      const picked = expiryRequestValue(addExpiry);
      if (picked === 'invalid') { sync(); return; }
      // Omit expiresAt for no expiration (null). Include only for limited durations.
      const base = { kind: 'add' as const, ...target, text: text.value, ...(typeof picked === 'string' ? { expiresAt: picked } : {}),
        ...(memoryOptionsSupported() ? { ...(addOptions.title.trim() ? { title: addOptions.title.trim() } : {}), ...(addOptions.engines ? { engines: addOptions.engines } : {}) } : {}) };
      if (addSaving !== undefined) return;
      // Keep Save locked despite deadline or text edits during submission. Rebuilt forms also check addSaving. Clear only drafts matching submitted values on response.
      addDraft = text.value;
      const sent = addSnapshot();
      addSaving = sent;
      sync();
      try {
        let result = await call(base);
        if (!result.ok && result.code === 'sensitive') {
          if (!await confirmSensitive(result.sensitive)) return;
          result = await call({ ...base, confirmSensitive: true });
        }
        if (!result.ok) { failureToast(result, 'save'); return; }
        if (!textPanelCurrent(ctx.ticket)) return;
        // Clear the current form in place only if the draft stayed unchanged during submission. Refresh the list via the change counter.
        if (addSnapshot() === sent) {
          if (addControl?.form.isConnected) addControl.reset(); else { adding = false; addDraft = ''; addScope = undefined; Object.assign(addExpiry, newExpiryState()); Object.assign(addOptions, newMemoryOptions()); }
          // Clear only UI filters so search and filters cannot hide the saved memory. Refresh once via the counter.
          const seg = memoryView.seg !== 'all' && target.scope !== memoryView.seg ? 'all' : memoryView.seg;
          if (memoryView.query || seg !== memoryView.seg) { if (showView) showView(seg); else { memoryView.query = ''; memoryView.seg = seg; } }
        }
        setPanelStatus(ctx.ticket, startText('start.memory.added'));
      } catch (reason) { toast(failedText('save', reason), 5000); }
      finally { if (addSaving === sent) addSaving = undefined; addControl?.sync(); }
    })();
  });
  bar.append(length, cancel, save);
  form.append(options.title, scope, text, options.engines, until.el, bar);
  return form;
}

/** One destination scope per memory row. args supplies move scope fields. label and done are button and completion message keys. */
interface MoveTarget { label: 'start.memory.moveToGlobal' | 'start.memory.moveToProject' | 'start.memory.moveToSession'; done: 'start.memory.movedToGlobal' | 'start.memory.movedToProject' | 'start.memory.movedToSession'; args: { scope: CommonMemoryScope; projectId?: string; sessionId?: string } }

/** Exclude the current scope from global, current project (registered only) and this conversation (only if visible). */
function moveTargets(data: Listed, item: CommonMemory, currentProjectId: string | undefined): MoveTarget[] {
  const targets: MoveTarget[] = [];
  if (item.scope !== 'global') targets.push({ label: 'start.memory.moveToGlobal', done: 'start.memory.movedToGlobal', args: { scope: 'global' } });
  if (currentProjectId && !(item.scope === 'project' && item.projectId === currentProjectId)) targets.push({ label: 'start.memory.moveToProject', done: 'start.memory.movedToProject', args: { scope: 'project', projectId: currentProjectId } });
  if (data.session && item.scope !== 'session') targets.push({ label: 'start.memory.moveToSession', done: 'start.memory.movedToSession', args: { scope: 'session', sessionId: data.session.id } });
  return targets;
}

/** Row context menu actions share the row button functions and are rebuilt with the row. */
const rowMenus = new WeakMap<Element, { text: string; edit: () => void; remove: () => void; moves: Array<{ label: MoveTarget['label']; run: () => void }>; expiry: () => Array<{ label: string; run: () => void }> }>();

/** Shared memory row menu offers edit, copy text, move per available scope and delete. Read only cached row values. */
export function memoryRowMenuGroups(row: Element, copy: (text: string) => void): MenuGroup[] | null {
  const entry = rowMenus.get(row);
  if (!entry) return null;
  return [
    [{ label: startText('start.memory.menu.edit'), icon: 'pencil-simple', run: entry.edit },{ label: commonText('common.copy'), icon: 'copy', run: () => copy(entry.text) }],
    entry.moves.map(move => ({ label: startText(move.label), run: move.run })),
    ...(() => { const own = entry.expiry(); return own.length ? [own.map(item => ({ label: item.label, run: item.run }))] : []; })(),
    [{ label: `${commonText('common.delete')}…`, icon: 'trash', danger: true, run: entry.remove }],
  ];
}

/** Open extension and restoration boxes by memory ID. Remove on apply, cancel or disappearance. busy and sync correspond to editor saving and sync. */
interface ExtendEntry { labelKey: 'start.expiry.extend' | 'start.expiry.revive'; state: ExpiryState; rev: number; busy?: boolean; sync?: () => void }
const openExtends = new Map<string, ExtendEntry>();

function memoryRow(ctx: PanelCtx, item: CommonMemory, currentProjectId: string | undefined): HTMLElement {
  const { data } = ctx;
  const wasOpen = openRows.has(item.id);
  // Expand inline for details and source buttons. Offer view, move and delete only in the menu.
  const detail = node('div', `lair-cm-detail pk-open${wasOpen ? '' : ' hidden'}`);
  const times = { rev: item.rev, created: shortTime(item.createdAt), updated: shortTime(item.updatedAt) };
  const chars = memoryChars(item.text);
  detail.append(node('p', 'lair-rules-note', nearLimit(chars, data.limits.item) ? startText('start.memory.detail', { chars: count(chars), ...times }) : startText('start.memory.detailShort', times)));
  const from = sourceButton(item.source?.sessionId);
  if (from) detail.append(from);
  // One text-only source line for imported memory from the import ledger
  const origin = item.how === 'imported' ? data.origins?.[item.id] : undefined;
  if (origin) detail.append(node('p', 'lair-rules-note', startText('start.memory.origin', { from: originText(origin), at: shortTime(origin.at) })));
  const beginEdit = () => {
    if (editing.has(item.id)) {
      // If already editing, just focus without overwriting the draft.
      const box = row.querySelector<HTMLTextAreaElement>(`${EDIT_BOX} textarea`);
      if (box) { box.focus(); return; }
    } else editing.set(item.id, { text: item.text, rev: item.rev });
    showEditor(ctx, row, item);
  };
  const toggleOpen = (target: HTMLElement) => {
    const open = detail.classList.contains('hidden');
    detail.classList.toggle('hidden', !open);
    if (open) openRows.add(item.id); else openRows.delete(item.id);
    setRowOpen(target, open);
  };
  // Manual entry is the normal case, so only other origins are named.
  const origins = item.source?.turnId && (item.how === 'manual' || item.how === 'auto')
    ? settingsText('settings.ai.byAi', { chat: sessionTitleOf(item.source.sessionId) || item.source.sessionId })
    : item.how === 'manual' ? null : startText(HOW_KEY[item.how]);
  const notes = [origins, engineLimit(item.engines), item.place === 'workspace' && !item.projectId ? startText('start.memory.workFolderOnly') : null].filter(note => note !== null);
  const row = panelRow({
    tag: 'li',
    cls: `lair-rules-file lair-cm-row${item.enabled === false ? ' is-off' : ''}`,
    key: item.id,
    title: rowTitle(item),
    meta: notes.join(' · '),
    ...(memoryOptionsSupported() && !isExpired(item) ? { control: enabledSwitch(ctx, item) } : {}),
    onOpen: toggleOpen,
    expanded: wasOpen,
    more: { label: commonText('common.moreActions') },
  });
  // Shared menu registration targets .lair-cm-row[data-id].
  row.dataset.id = item.id;
  row.append(detail);
  if (wasOpen) setRowOpen(row, true);
  // Offer moves to global, current project and this conversation except the current scope via menu items.
  const moveTo = async (target: MoveTarget) => {
    try {
      const result = await call({ kind: 'move', id: item.id, rev: item.rev, ...target.args });
      if (!result.ok) { handleFailure(ctx, result, 'move'); return; }
      setPanelStatus(ctx.ticket, startText(target.done));
    } catch (reason) { toast(failedText('move', reason), 5000); }
  };
  const targets = moveTargets(data, item, currentProjectId);
  const remove = async () => {
    if (!await confirmDialog({ title: startText('start.memory.deleteTitle'), body: startText('start.memory.deleteBody'), confirmLabel: commonText('common.delete'), danger: true, defaultCancel: true })) return;
    try {
      const result = await call({ kind: 'delete', id: item.id, rev: item.rev });
      if (!result.ok) { handleFailure(ctx, result, 'delete'); return; }
      openExtends.delete(item.id);
      setPanelStatus(ctx.ticket, startText('start.memory.deleted'));
    } catch (reason) { toast(failedText('delete', reason), 5000); }
  };
  // End limited entries early immediately. Pick times inline for extension or restoration of past entries.
  // On version conflict close only this operation's extension box (entry). Preserve text drafts. Early termination has no box.
  const expiryFailed = (result: Failed, entry?: ExtendEntry) => {
    if (result.code === 'stale' || result.code === 'not-found') { handleFailure(ctx, result, 'save', () => { if (openExtends.get(item.id) === entry) openExtends.delete(item.id); }); return; }
    if (result.code === 'limit') { toast(startText('start.expiry.reviveLimit'), 6000); return; }
    toast(startText('start.expiry.fail', { reason: reasonOf(result) }).trim(), 5000);
  };
  const endNow = async () => {
    try {
      const result = await call({ kind: 'expire', id: item.id, rev: item.rev });
      if (!result.ok) { expiryFailed(result); return; }
      openExtends.delete(item.id);
      setPanelStatus(ctx.ticket, startText('start.expiry.ended.done'));
    } catch (reason) { toast(startText('start.expiry.fail', { reason: messageOf(reason) }).trim(), 5000); }
  };
  const runExtend = async (entry: ExtendEntry, expiresAt: string | null) => {
    // Keep the pending lock outside the box in entry. Close on unchanged selection after response, otherwise continue selecting against the new version.
    const sent = JSON.stringify(entry.state);
    entry.busy = true;
    entry.sync?.();
    try {
      const result = await call({ kind: 'extend', id: item.id, rev: entry.rev, expiresAt });
      if (!result.ok) { expiryFailed(result, entry); return; }
      if (openExtends.get(item.id) === entry) {
        if (JSON.stringify(entry.state) === sent) { openExtends.delete(item.id); rowPart(item.id, '.lair-cm-extend')?.remove(); sweepFeatureWatches(); }
        else if (result.kind === 'changed' && result.memory) entry.rev = result.memory.rev;
      }
      setPanelStatus(ctx.ticket, startText(entry.labelKey === 'start.expiry.revive' ? 'start.expiry.revived' : 'start.expiry.extended'));
    } catch (reason) { toast(startText('start.expiry.fail', { reason: messageOf(reason) }).trim(), 5000); }
    finally { entry.busy = false; if (openExtends.get(item.id) === entry) entry.sync?.(); }
  };
  const pickExpiry = (labelKey: 'start.expiry.extend' | 'start.expiry.revive', keep?: ExtendEntry) => {
    row.querySelector('.lair-cm-extend')?.remove();
    // Keep extension selections and locks across redraws when other memories expire. rev captures the initial version so intervening edits elsewhere cause conflicts on apply.
    // Reuse the progress object when reopening the same extension even during submission to preserve its lock and selection.
    const open = openExtends.get(item.id);
    const entry: ExtendEntry = keep ?? (open?.labelKey === labelKey ? open : { labelKey, state: newExpiryState('unset'), rev: item.rev });
    openExtends.set(item.id, entry);
    const box = extendBox({
      labelKey: entry.labelKey,
      state: entry.state,
      busy: () => entry.busy === true,
      cancel: () => { openExtends.delete(item.id); box.el.remove(); sweepFeatureWatches(); },
      run: expiresAt => { void runExtend(entry, expiresAt); },
    });
    entry.sync = box.sync;
    row.append(box.el);
  };
  // Active limited entries offer extension and early termination. Past entries offer only restoration since it shares the extension request. Put Delete last.
  // Omit these options in windows without expiration support (connected to older hosts).
  // Check on menu open to include late capability flags.
  const expiryItems = (): Array<{ label: string; run: () => void }> => !expirySupported() ? [] : isExpired(item)
    ? [{ label: startText('start.expiry.revive'), run: () => pickExpiry('start.expiry.revive') }]
    : isTimed(item) ? [{ label: startText('start.expiry.extend'), run: () => pickExpiry('start.expiry.extend') }, { label: startText('start.expiry.endNow'), run: () => { void endNow(); } }] : [];
  rowMenus.set(row, { text: item.text, edit: beginEdit, remove: () => { void remove(); }, moves: targets.map(target => ({ label: target.label, run: () => { void moveTo(target); } })), expiry: expiryItems });
  if (editing.has(item.id)) showEditor(ctx, row, item);
  const reopen = openExtends.get(item.id);
  // Preserve open boxes, selections and locks even if entries become permanent or expire after submission. Close in windows without expiration support.
  if (reopen && expirySupported()) pickExpiry(reopen.labelKey, reopen); else openExtends.delete(item.id);
  return row;
}

/**
 * On stale versions abort and show current text, explicitly refreshing since the counter is unchanged. Notify on other failures.
 * drop closes only the failed operation's draft. If the panel reopened before response (different ticket), preserve the new panel's draft and state.
 */
function handleFailure(ctx: PanelCtx, result: Failed, what: What, drop?: () => void) {
  if (result.code === 'stale' || result.code === 'not-found') {
    if (openPanel?.ticket !== ctx.ticket) return;
    drop?.();
    setPanelStatus(ctx.ticket, startText('start.memory.stale'));
    refreshPanel();
    return;
  }
  failureToast(result, what);
}

/** On/off switch of a row. A write refreshes the list through the change counter, so only failures restore the switch here. */
function enabledSwitch(ctx: PanelCtx, item: CommonMemory): HTMLElement {
  const wrap = node('label', 'cron-card-toggle-wrap');
  const input = node('input', 'cron-card-toggle') as HTMLInputElement;
  input.type = 'checkbox';
  input.checked = item.enabled !== false;
  input.setAttribute('aria-label', startText('start.memory.enabledAria', { name: item.title || item.text.slice(0, 60) }));
  input.addEventListener('change', () => {
    void (async () => {
      const enabled = input.checked;
      input.disabled = true;
      try {
        const result = await call({ kind: 'edit', id: item.id, rev: item.rev, enabled });
        if (result.ok) {
          // An open draft of this row continues on the version this switch just wrote.
          const draft = editing.get(item.id);
          if (draft?.rev === item.rev && result.kind === 'changed' && result.memory) draft.rev = result.memory.rev;
          return;
        }
        input.checked = !enabled;
        handleFailure(ctx, result, 'save');
      } catch (reason) { input.checked = !enabled; toast(failedText('save', reason), 5000); }
      finally { input.disabled = false; }
    })();
  });
  wrap.append(input, node('span', 'cron-card-toggle-slider'));
  return wrap;
}

const EDIT_BOX = '.lair-cm-editbox:not(.lair-cm-extend)';

function showEditor(ctx: PanelCtx, row: HTMLElement, item: CommonMemory) {
  // Extension boxes also use .lair-cm-editbox. Remove only the editor and preserve extension state and DOM.
  row.querySelector(EDIT_BOX)?.remove();
  const box = node('div', 'lair-cm-editbox pk-open');
  // Callers (beginEdit and memoryRow) insert the entry first. Update the same object across redraws.
  const entry = editing.get(item.id) ?? { text: item.text, rev: item.rev };
  editing.set(item.id, entry);
  const text = node('textarea', 'lair-rule-editor lair-cm-editor') as HTMLTextAreaElement;
  text.value = entry.text;
  text.rows = 3;
  text.setAttribute('aria-label', startText('start.memory.editAria'));
  const bar = node('div', 'lair-rule-editbar');
  const dirty = node('span', 'lair-rule-dirty');
  const length = node('span', 'lair-cm-count');
  const cancel = button(commonText('common.cancel'), 'btn btn-ghost');
  const save = button(commonText('common.save'), 'btn btn-primary');
  // Default to keeping current settings. Other choices send expiresAt (null for no expiration). Store with the draft across redraws.
  entry.until ??= newExpiryState('keep');
  const untilState = entry.until;
  entry.options ??= newMemoryOptions(item);
  const optionState = entry.options;
  /** Send only what changed so engines hidden from this list stay as saved. */
  const optionEdits = () => !memoryOptionsSupported() ? {} : {
    ...(optionState.title.trim() !== (item.title ?? '') ? { title: optionState.title.trim() } : {}),
    ...(sameEngines(optionState.engines, item.engines) ? {} : { engines: optionState.engines }),
  };
  const sync = () => {
    entry.text = text.value;
    const changed = text.value !== item.text || untilState.key !== 'keep' || Object.keys(optionEdits()).length > 0;
    entry.changed = changed;
    dirty.textContent = changed ? startText('start.memory.unsaved') : '';
    length.textContent = counterText(memoryChars(text.value), ctx.data.limits.item);
    length.classList.toggle('is-over', memoryChars(text.value) > ctx.data.limits.item);
    save.disabled = entry.saving !== undefined || !changed || !text.value.trim() || memoryChars(text.value) > ctx.data.limits.item || !until.valid() || !options.valid();
  };
  entry.sync = sync;
  const options = memoryOptionFields(optionState, { saved: item.engines, onChange: () => sync() });
  const until = expiryField(untilState, { allowKeep: true, onChange: () => sync() });
  text.addEventListener('input', sync);
  cancel.addEventListener('click', () => { editing.delete(item.id); box.remove(); sweepFeatureWatches(); });
  const snapshot = () => JSON.stringify([entry.text, entry.until, entry.options]);
  save.addEventListener('click', () => {
    void (async () => {
      if (entry.saving !== undefined) return;
      const expiresAt = expiryRequestValue(untilState);
      if (expiresAt === 'invalid') { sync(); return; }
      const base = { kind: 'edit' as const, id: item.id, rev: entry.rev, text: text.value, ...(expiresAt !== undefined ? { expiresAt } : {}), ...optionEdits() };
      const sent = snapshot();
      entry.saving = sent;
      sync();
      try {
        let result = await call(base);
        if (!result.ok && result.code === 'sensitive') {
          if (!await confirmSensitive(result.sensitive)) return;
          result = await call({ ...base, confirmSensitive: true });
        }
        if (!result.ok) { handleFailure(ctx, result, 'save', () => { if (editing.get(item.id) === entry) editing.delete(item.id); }); return; }
        // Close for unchanged submitted text and duration. Continue later edits against the new version. Refresh via the change counter.
        if (editing.get(item.id) === entry) {
          if (snapshot() === sent) { editing.delete(item.id); rowPart(item.id, EDIT_BOX)?.remove(); sweepFeatureWatches(); }
          else if (result.kind === 'changed' && result.memory) entry.rev = result.memory.rev;
        }
        setPanelStatus(ctx.ticket, startText('start.memory.edited'));
      } catch (reason) { toast(failedText('save', reason), 5000); }
      finally { entry.saving = undefined; if (editing.get(item.id) === entry) entry.sync?.(); } // Do not revive drafts cleared after saving
    })();
  });
  bar.append(dirty, length, cancel, save);
  box.append(options.title, text, options.engines, until.el, bar);
  row.append(box);
  sync();
  text.focus();
}

/**
 * Cache history with its change counter. Reuse across panel renders including expiration refreshes while the write counter stays unchanged.
 * Automatic expiration leaves history unchanged. Clear on counter changes in syncCommonMemoryStamp.
 */
let logCache: { stamp: number; reply: Promise<CommonMemoryResult>; list?: HTMLElement; session?: string } | undefined;

/** Load collapsible history only when expanded and actually visible (show called by apply). */
function logSection(ctx: PanelCtx): { el: HTMLElement; show: () => void } {
  const box = folded(startText('start.memory.log'), [node('p', 'lair-preview-notice', startText('start.memory.logLoading'))], logOpen);
  let loaded = false;
  // Share pending requests for the same counter across redraws and move existing rows to the new section without rebuilding them.
  const load = async () => {
    if (loaded || box.hidden || !box.open) return;
    loaded = true;
    const stamp = writeStamp();
    if (!logCache || logCache.stamp !== stamp) logCache = { stamp, reply: call({ kind: 'list-log', limit: 200 }) };
    const cache = logCache;
    const session = ctx.data.session?.id;
    try {
      const result = await cache.reply;
      // If closing or redrawing detached this section before response, skip building and retaining rows. The new section uses the same response.
      if (!box.isConnected) { loaded = false; return; }
      if (!result.ok || result.kind !== 'list-log') {
        if (logCache === cache) logCache = undefined;
        box.lastElementChild?.replaceChildren(node('p', 'lair-inline-error', startText('start.memory.logFailed', { reason: result.ok ? '' : reasonOf(result) }).trim()));
        return;
      }
      if (!cache.list || cache.session !== session) {
        cache.list = result.entries.length ? logList(ctx.data, result.entries) : node('p', 'lair-preview-notice', startText('start.memory.logEmpty'));
        cache.session = session;
      } else renameLogRows(cache.list);
      box.lastElementChild?.replaceChildren(cache.list);
    } catch (reason) {
      loaded = false;
      if (logCache === cache) logCache = undefined;
      box.lastElementChild?.replaceChildren(node('p', 'lair-inline-error', startText('start.memory.logFailed', { reason: messageOf(reason) })));
    }
  };
  box.addEventListener('toggle', () => { logOpen = (box as HTMLDetailsElement).open; void load(); });
  return { el: box, show: () => { void load(); } };
}

function logList(data: Listed, entries: CommonMemoryLogEntry[]): HTMLElement {
  const list = node('ul', 'lair-rules-files lair-cm-log-list');
  // Build the conversation ID to title map once to avoid per-row scans.
  const titles = new Map((app.snapshot?.sessions ?? []).map(item => [item.id, item.title] as const));
  // Walk the newest-first list backward tracking each memory's previous expiration to detect versions removing limits.
  const cleared = new Set<CommonMemoryLogEntry>();
  const lastEnd = new Map<string, string | undefined>();
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const entry = entries[at];
    if (entry.cleared || (!entry.expiresAt && lastEnd.get(entry.memoryId) && entry.action !== 'delete')) cleared.add(entry);
    lastEnd.set(entry.memoryId, entry.expiresAt);
  }
  for (const entry of entries) {
    const row = node('li', 'sp-row lair-cm-log');
    const label = node('div', 'sp-label');
    label.append(node('span', `cv-name lair-cm-text${entry.text === undefined ? ' is-dim' : ''}`, entry.text ?? startText('start.memory.logRemoved')));
    const when = node('span', '', monthDay(new Date(entry.at)));
    when.title = shortTime(entry.at);
    const parts = [when, node('span', '', startText(ACTION_KEY[entry.action]))];
    // The shared scope is the normal case. Other conversations keep their title in the tooltip.
    const other = entry.scope === 'session' && entry.sessionId && entry.sessionId !== data.session?.id ? entry.sessionId : undefined;
    if (other) {
      const scope = node('span', '', startText('start.memory.scope.otherSession'));
      scope.dataset.other = other;
      scope.title = otherSessionName(titles.get(other) ?? '');
      parts.push(scope);
    } else if (entry.scope !== 'global') parts.push(node('span', '', scopeName(data, entry.scope, entry.projectId)));
    if (entry.how !== 'manual') parts.push(node('span', '', startText(HOW_KEY[entry.how])));
    const engines = engineLimit(entry.engines);
    if (engines) parts.push(node('span', '', engines));
    // Show expiration recorded in that version or indicate removal in the version that cleared it.
    const until = entry.expiresAt ? untilDay(entry.expiresAt) : cleared.has(entry) ? startText('start.expiry.logCleared') : null;
    if (until) parts.push(node('span', '', until));
    const meta = node('span', 'cv-desc');
    meta.append(...parts.flatMap<Node | string>((part, index) => index ? [' · ', part] : [part]));
    label.append(meta);
    row.append(label);
    const from = sourceButton(entry.source?.sessionId);
    if (from) {
      from.dataset.source = entry.source!.sessionId!;
      const side = node('div', 'cv-side');
      side.append(from);
      row.append(side);
    }
    list.append(row);
  }
  return list;
}

const otherSessionName = (title: string) => title ? startText('start.memory.scope.otherSessionNamed', { title }) : startText('start.memory.scope.otherSession');

/**
 * When reattaching cached rows, refresh only conversation-dependent labels and source conversation button availability.
 * Reusing rows requires updating renamed or deleted conversations to avoid stale values.
 */
function renameLogRows(list: HTMLElement) {
  const titles = new Map((app.snapshot?.sessions ?? []).map(item => [item.id, item.title] as const));
  list.querySelectorAll<HTMLElement>('[data-other]').forEach(span => {
    const text = otherSessionName(titles.get(span.dataset.other!) ?? '');
    if (span.title !== text) span.title = text;
  });
  list.querySelectorAll<HTMLButtonElement>('button[data-source]').forEach(old => {
    const id = old.dataset.source!;
    if (old.disabled === !titles.has(id)) return;
    const next = sourceButton(id);
    if (next) { next.dataset.source = id; old.replaceWith(next); }
  });
}

// Saved lines below replies

/** Latest known revision per memory saved by an AI. undefined marks a deleted memory. Ask again after a shared memory change. */
const savedLatest = new Map<string, number | undefined>();
const savedBoxes = new Set<SavedLines>();
let savedChecking = false;
let savedDirty = false;
/** Last processed change counter. null forces refresh on next render because a restarted remote host counts from one again and may reuse a value. */
let seenStamp: number | undefined | null;

/**
 * After a new remote handshake skip one counter comparison and refresh saved lines and panel on the next render.
 * Recover saved line and list reads failed during disconnection here alone to avoid duplicate reads on open and handshake.
 */
export function forgetCommonMemoryStamp() {
  if (seenStamp !== undefined) seenStamp = null;
  logCache = undefined;
  scheduleRender();
}

/** Subtract automatic expiration boundaries from the snapshot counter for the write counter. Modern windows handle expiration locally without refetching. Subtract zero for older hosts missing this field. */
const writeStamp = () => (app.snapshot?.commonMemoryStamp ?? 0) - (app.snapshot?.commonMemoryEdges ?? 0) + (app.snapshot?.rulesStamp ?? 0);

/** Last name-synced conversation list reference. Renames leave memory counters unchanged, so update only open history and panel titles on list changes. */
let namedFor: unknown;
function syncNames() {
  const sessions = app.snapshot?.sessions;
  if (sessions === namedFor) return;
  namedFor = sessions;
  const list = logCache?.list;
  if (list?.isConnected) renameLogRows(list);
  if (!openPanel || !textPanelCurrent(openPanel.ticket)) return;
  const span = content().querySelector<HTMLElement>('[data-session-title]');
  const text = span ? sessionGroupTitle(span.dataset.sessionTitle!) : undefined;
  if (span && span.textContent !== text) span.textContent = text!;
}

/**
 * On shared memory snapshot changes (commonMemoryStamp), refresh mounted saved lines and the open memory panel.
 * Called on every render. Fetch only on changes to avoid repeated requests while streaming.
 */
export function syncCommonMemoryStamp() {
  syncNames();
  const stamp = writeStamp();
  if (seenStamp === undefined) { seenStamp = stamp; return; }
  if (stamp === seenStamp) return;
  seenStamp = stamp;
  logCache = undefined;
  savedLatest.clear();
  if (savedBoxes.size) void checkSaved();
  // Refresh the open panel once per counter change from any window or phone. If already fetching, follow up once afterward.
  refreshPanel();
}

type SavedUndo = Extract<NonNullable<AppActionRecord['undo']>, { kind: 'memory' }>;
const savedRecords = (turn: Turn) => (turn.appActions ?? []).flatMap(item => item.ok && item.undo?.kind === 'memory' ? [{ item, undo: item.undo }] : []);

/** Read the latest revisions of memories shown by mounted lines. A change during a read repeats it once more. */
async function checkSaved(): Promise<void> {
  if (savedChecking) { savedDirty = true; return; }
  savedChecking = true;
  try {
    do {
      savedDirty = false;
      const items = new Map<string, { id: string; rev: number }>();
      for (const box of savedBoxes) for (const { undo } of savedRecords(box.turn)) if (!savedLatest.has(undo.id)) items.set(`${undo.id}:${undo.rev}`, { id: undo.id, rev: undo.rev });
      if (!items.size) break;
      const result = await call({ kind: 'read-revisions', items: [...items.values()].slice(0, 500) });
      if (savedDirty) continue;
      if (!result.ok || result.kind !== 'read-revisions') break;
      for (const entry of result.items) {
        if (entry.deleted) savedLatest.set(entry.id, undefined);
        else if (entry.latest) savedLatest.set(entry.id, entry.rev);
      }
    } while (savedDirty);
  } catch { /* Keep the undo button hidden until the state is known. */ }
  finally { savedChecking = false; }
  for (const box of savedBoxes) box.paint();
}

/** The browser reports attachment, so detached replies are neither read nor repainted. */
class SavedLines extends HTMLElement {
  turn!: Turn;
  sessionId = '';
  connectedCallback() {
    if (!this.turn) return;
    savedBoxes.add(this);
    this.paint();
    if (savedRecords(this.turn).some(({ undo }) => !savedLatest.has(undo.id))) void checkSaved();
  }
  disconnectedCallback() { savedBoxes.delete(this); }
  paint() {
    this.replaceChildren(...savedRecords(this.turn).map(({ item, undo }) => {
      const line = node('p', 'lair-inline-note');
      line.append(node('span', '', startText(savedLatest.has(undo.id) && !savedLatest.get(undo.id) ? 'start.saved.deleted' : undo.rev > 1 ? 'start.saved.edited' : 'start.saved.added', { text: item.display?.detail ?? '', scope: startText(`start.memory.scope.${undo.scope}`) })));
      if (savedLatest.get(undo.id) === undo.rev) {
        const back = button(startText('start.saved.undo'));
        back.addEventListener('click', () => { back.disabled = true; void undoSaved(undo).finally(() => { back.disabled = false; }); });
        line.append(' ', back);
      }
      const see = button(startText('start.saved.open'));
      see.addEventListener('click', () => { void openCommonMemory(see, this.sessionId); });
      line.append(' ', see);
      return line;
    }));
  }
}
if (!customElements.get('lair-memory-saved')) customElements.define('lair-memory-saved', SavedLines);

/** Show what an AI saved to memory in this request at the user's word, with undo while the memory is unchanged. */
export function memorySavedLines(session: Session, turn: Turn): HTMLElement | null {
  if (!savedRecords(turn).length) return null;
  syncCommonMemoryStamp();
  const el = document.createElement('lair-memory-saved') as SavedLines;
  el.turn = turn;
  el.sessionId = session.id;
  return el;
}

/** Delete a memory added by the request or restore the text before its edit. The revision check rejects memories changed since. */
async function undoSaved({ id, rev }: SavedUndo): Promise<void> {
  if (app.backendUnavailable || app.restarting) return;
  try {
    let result: CommonMemoryResult;
    if (rev === 1) result = await call({ kind: 'delete', id, rev });
    else {
      const read = await call({ kind: 'read-revisions', items: [{ id, rev: rev - 1 }] });
      const before = read.ok && read.kind === 'read-revisions' ? read.items[0] : undefined;
      if (!before?.text) { toast(startText('start.saved.undoMissing'), 4000); return; }
      result = await call({ kind: 'edit', id, rev, text: before.text, expiresAt: before.expiresAt ?? null, engines: before.engines ?? null, enabled: before.enabled !== false, title: before.title ?? '', confirmSensitive: true });
    }
    if (result.ok) toast(startText('start.saved.undone'), 2500);
    else if (result.code === 'stale' || result.code === 'not-found') toast(startText('start.saved.undoChanged'), 4000);
    else failureToast(result, 'undo');
  } catch (reason) { toast(failedText('undo', reason), 5000); }
}

// Delivery history in the applied rules panel

function deliveryLine(turn: Turn): string {
  const memory = turn.memory!;
  if (memory.reused) return settingsText('settings.ai.reused');
  if (memory.state === 'sent') {
    const items = memory.items ?? [];
    const global = items.filter(item => item.scope === 'global').length;
    const session = items.filter(item => item.scope === 'session').length;
    return startText('start.delivery.sent', { version: (memory.version ?? '').slice(0, 6), global, project: items.length - global - session, session, chars: memory.chars !== undefined ? count(memory.chars) : '' });
  }
  if (memory.state === 'withdrawn') return startText('start.delivery.withdrawn');
  return memory.reason === 'temporary' ? startText('start.delivery.temporary') : memory.reason === 'session-off' ? startText('start.delivery.sessionOff') : startText('start.delivery.none');
}

/** Lair shared memory section for applied rules. Empty for older requests without delivery history. */
export function commonMemoryRulesNodes(sessionId: string, turn: Turn): HTMLElement[] {
  if (!turn.memory) return [];
  const nodes: HTMLElement[] = [node('p', 'lair-rules-heading', startText('start.delivery.heading'))];
  const line = node('p', 'lair-rules-note', `${deliveryLine(turn)} `);
  const open = button(startText('start.delivery.open'));
  open.addEventListener('click', () => { void openCommonMemory(open, sessionId); });
  line.append(open);
  nodes.push(line);
  const items = turn.memory.items ?? [];
  if (turn.memory.state === 'sent' && !turn.memory.reused && items.length) {
    const list = node('ul', 'lair-rules-files');
    list.append(node('li', 'lair-rules-file', startText('start.delivery.loading')));
    nodes.push(list);
    void (async () => {
      try {
        const result = await call({ kind: 'read-revisions', items: items.map(item => ({ id: item.id, rev: item.rev })) });
        if (!result.ok || result.kind !== 'read-revisions') throw new Error(result.ok ? '' : reasonOf(result));
        const rows = items.map(item => {
          const found = result.items.find(entry => entry.id === item.id && entry.rev === item.rev);
          const row = node('li', 'lair-rules-file lair-cm-row');
          const scope = found?.scope ?? item.scope;
          row.append(node('span', 'lair-rules-kind', startText(scope === 'global' ? 'start.memory.scope.global' : scope === 'session' ? 'start.memory.scope.session' : 'start.memory.scope.project')));
          row.append(node('span', `lair-cm-text${found?.text === undefined ? ' is-dim' : ''}`, found?.text ?? startText('start.delivery.deletedItem')));
          const until = found?.expiresAt ? untilText(found.expiresAt) : null;
          if (until) row.append(node('span', 'lair-cm-expiry', until));
          return row;
        });
        list.replaceChildren(...rows);
      } catch (reason) { list.replaceChildren(node('li', 'lair-inline-error', startText('start.delivery.failed', { reason: messageOf(reason) }))); }
    })();
  }
  return nodes;
}
