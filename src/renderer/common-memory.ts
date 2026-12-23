// Lair shared memory UI covering the memory panel, candidate box and delivery history in applied rules.
// Reuse Claude auto memory panel components and classes (memory.ts) for the shell, rows and buttons. Use confirmDialog for confirmation.
import { COMMON_MEMORY_LIMITS, CANDIDATE_TURNS_MAX, memoryChars } from '../shared/common-memory.js';
import type { CommonMemory, CommonMemoryAction, CommonMemoryLogEntry, CommonMemoryResult, CommonMemoryScope, MemoryCandidate, MemoryCandidateView, Session, Turn } from '../shared/contracts.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { originText } from './migrate-memory-list.js';
import { confirmDialog, toast } from './modals.js';
import { panelNav, panelRow, panelState, setRowOpen } from './panel-kit.js';
import { afterLeavingSettings } from './panels.js';
export { openInstructions } from './panels.js';
import { openListedSession } from './sidebar.js';
import { app, scheduleRender, sessionExists } from './state.js';
import { messageOf, node } from './util.js';
import { afterTyping, armExpiryTimer, clearExpiryTimer, dropWatchGroup, noteHostNow, sweepFeatureWatches, typingInForm, expirySupported, expiredFold, expiryField, expiryRequestValue, extendBox, isExpired, isTimed, newExpiryState, rowTitle, untilText, watchExpiry, type ExpiryState, type MemoryGroup } from './expiry-ui.js';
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
type What = 'toggle' | 'save' | 'move' | 'delete' | 'undo' | 'dismiss';
/** Engine product names stay outside the UI dictionary. */
const CLAUDE_NAME = 'Claude';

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
let editing = new Map<string, { text: string; rev: number; until?: ExpiryState; changed?: boolean; saving?: string; sync?: () => void }>();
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
/** Controls to open, clear and sync buttons on the current add form. Absent during loading. */
let addControl: { form: HTMLElement; open: () => void; reset: () => void; sync: () => void } | undefined;
/** Update current navigation and refilter displayed items without fetching. Shared by clear filters and successful additions. */
let showView: ((seg: MemorySeg) => void) | undefined;
/** Pending addition text, scope and duration as JSON. Keep outside the form so redraws cannot reenable Save. */
let addSaving: string | undefined;
const addSnapshot = () => JSON.stringify([addDraft, addScope, addExpiry]);

/** Open memory with a one-line status from the previous action. toSession filters by conversation and defaults additions to this conversation across redraws. */
type MemoryPlace = { opener: HTMLElement; sessionId?: string; status?: string; toSession?: boolean };
let visit: (place: MemoryPlace) => void;
export function setMemoryDestination(open: typeof visit) { visit = open; }
export function openCommonMemory(opener: HTMLElement, sessionId?: string, status?: string, toSession?: boolean) {
  visit({ opener, sessionId, status, toSession });
}

let sequence = 0;
const textPanelCurrent = (ticket: number) => openPanel?.ticket === ticket && !app.backendUnavailable;
export const memoryEditing = () => Boolean(addDraft || [...editing.values()].some(item => item.changed) || openExtends.size);
export const memorySaving = () => Boolean(addSaving || [...editing.values()].some(item => item.saving) || [...openExtends.values()].some(item => item.busy));
export function unmountMemory() {
  clearExpiryTimer();
  editing.clear();
  openExtends.clear();
  addDraft = '';
  replaceContent();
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
  clearExpiryTimer();
  if (toSession) { memoryView.seg = 'session'; memoryView.query = ''; }
  else if (projectId) memoryView.seg = 'project';
  const ticket = ++sequence;
  replaceContent(node('p', 'lair-preview-notice', startText('start.memory.loading')));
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
    else if (active.classList.contains('pk-more')) selector = `${head}.pk-more`;
    else if (active.classList.contains('pk-act')) selector = `${head}.pk-act:not(.pk-more)`;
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
    head.append(node('span', '', title), node('span', 'pk-usage', startText('start.memory.usage', { used: count(used), max: count(data.limits.scope) })));
    el.append(head);
    const rows = items.map(item => ({ item, text: searchKey(item.text) }));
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
    const el = folded(title, [...lead, ...inner.map(group => group.el)]);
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
    trailing: autoSaveSwitch(ctx),
  });
  showView = seg => { memoryView.query = ''; memoryView.seg = seg; nav.setQuery(''); nav.setSeg(seg); apply(); };
  const add = button(startText('start.memory.add'), 'sv2-link');
  add.addEventListener('click', toggleAdd);
  const tools = node('div', 'sv2-foot');
  tools.append(node('span', '', startText('start.memory.notice', { claude: CLAUDE_NAME })), add);
  const limits = settingsText('settings.ai.limits', { item: count(data.limits.item), scope: count(data.limits.scope) });
  const nodes: HTMLElement[] = [nav.el, node('p', 'lair-rules-note', limits), tools];
  // Keep the status line mounted but hidden when empty for in-place results.
  const line = node('p', 'lair-rule-status', status ?? '');
  line.setAttribute('role', 'status');
  line.hidden = !status;
  nodes.push(line);
  nodes.push(addForm(ctx), body, log, emptyState, noMatch);
  apply();
  return nodes;
}

function folded(title: string, body: HTMLElement[], open = false): HTMLDetailsElement {
  const box = node('details', 'lair-cm-fold') as HTMLDetailsElement;
  box.open = open;
  box.append(node('summary', 'lair-rules-heading', title), ...body);
  return box;
}

/** Autosave switch at the end of navigation. Lock during requests and revert on failure. */
function autoSaveSwitch(ctx: PanelCtx): HTMLElement {
  const row = node('label', 'pk-switch');
  row.title = startText('start.memory.autoNote');
  const wrap = node('span', 'cron-card-toggle-wrap');
  const box = node('input', 'cron-card-toggle') as HTMLInputElement;
  box.type = 'checkbox';
  box.setAttribute('aria-label', startText('start.memory.autoSave'));
  box.checked = ctx.data.autoSave;
  box.addEventListener('change', () => {
    void (async () => {
      box.disabled = true;
      try {
        const result = await call({ kind: 'set-auto-save', on: box.checked });
        if (!result.ok) { box.checked = !box.checked; failureToast(result, 'toggle'); }
      } catch (reason) { box.checked = !box.checked; toast(failedText('toggle', reason), 5000); }
      finally { box.disabled = false; }
    })();
  });
  wrap.append(box, node('span', 'cron-card-toggle-slider'));
  row.append(document.createTextNode(startText('start.memory.autoSaveShort')), wrap);
  return row;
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
    length.textContent = startText('start.memory.counter', { used: count(memoryChars(text.value)), max: count(COMMON_MEMORY_LIMITS.item) });
    length.classList.toggle('is-over', memoryChars(text.value) > COMMON_MEMORY_LIMITS.item);
    save.disabled = addSaving !== undefined || !trimmed || memoryChars(text.value) > COMMON_MEMORY_LIMITS.item || !until.valid();
  };
  const until = expiryField(addExpiry, { allowKeep: false, onChange: () => sync() });
  text.addEventListener('input', () => { addDraft = text.value; sync(); });
  sync();
  const reset = () => {
    adding = false;
    addDraft = '';
    addScope = undefined;
    // Clear the object held by the form in place so the form and save handler read the same selection.
    Object.assign(addExpiry, newExpiryState());
    until.refresh();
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
      const base = { kind: 'add' as const, ...target, text: text.value, ...(typeof picked === 'string' ? { expiresAt: picked } : {}) };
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
          if (addControl?.form.isConnected) addControl.reset(); else { adding = false; addDraft = ''; addScope = undefined; Object.assign(addExpiry, newExpiryState()); }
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
  form.append(scope, text, until.el, bar);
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
    [{ label: commonText('common.edit'), icon: 'pencil-simple', run: entry.edit }, { label: commonText('common.copy'), icon: 'copy', run: () => copy(entry.text) }],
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
  detail.append(node('p', 'lair-rules-note', startText('start.memory.detail', { chars: count(memoryChars(item.text)), rev: item.rev, created: new Date(item.createdAt).toLocaleString(uiLocale()), updated: new Date(item.updatedAt).toLocaleString(uiLocale()) })));
  const from = sourceButton(item.source?.sessionId);
  if (from) detail.append(from);
  // One text-only source line for imported memory from the import ledger
  const origin = item.how === 'imported' ? data.origins?.[item.id] : undefined;
  if (origin) detail.append(node('p', 'lair-rules-note', startText('start.memory.origin', { from: originText(origin), at: new Date(origin.at).toLocaleString(uiLocale()) })));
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
  const row = panelRow({
    tag: 'li',
    cls: 'lair-rules-file lair-cm-row',
    key: item.id,
    title: rowTitle(item),
    meta: item.source?.turnId && (item.how === 'manual' || item.how === 'auto')
      ? settingsText('settings.ai.byAi', { chat: sessionTitleOf(item.source.sessionId) || item.source.sessionId })
      : startText(HOW_KEY[item.how]),
    primary: { icon: 'pencil-simple', label: startText('start.memory.editAria'), run: beginEdit },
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
  const sync = () => {
    entry.text = text.value;
    const changed = text.value !== item.text || untilState.key !== 'keep';
    entry.changed = changed;
    dirty.textContent = changed ? startText('start.memory.unsaved') : '';
    length.textContent = startText('start.memory.counter', { used: count(memoryChars(text.value)), max: count(COMMON_MEMORY_LIMITS.item) });
    length.classList.toggle('is-over', memoryChars(text.value) > COMMON_MEMORY_LIMITS.item);
    save.disabled = entry.saving !== undefined || !changed || !text.value.trim() || memoryChars(text.value) > COMMON_MEMORY_LIMITS.item || !until.valid();
  };
  entry.sync = sync;
  const until = expiryField(untilState, { allowKeep: true, onChange: () => sync() });
  text.addEventListener('input', sync);
  cancel.addEventListener('click', () => { editing.delete(item.id); box.remove(); sweepFeatureWatches(); });
  const snapshot = () => JSON.stringify([entry.text, entry.until]);
  save.addEventListener('click', () => {
    void (async () => {
      if (entry.saving !== undefined) return;
      const expiresAt = expiryRequestValue(untilState);
      if (expiresAt === 'invalid') { sync(); return; }
      const base = { kind: 'edit' as const, id: item.id, rev: entry.rev, text: text.value, ...(expiresAt !== undefined ? { expiresAt } : {}) };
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
  box.append(text, until.el, bar);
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
        box.lastElementChild?.replaceWith(node('p', 'lair-inline-error', startText('start.memory.logFailed', { reason: result.ok ? '' : reasonOf(result) }).trim()));
        return;
      }
      if (!cache.list || cache.session !== session) {
        cache.list = result.entries.length ? logList(ctx.data, result.entries) : node('p', 'lair-preview-notice', startText('start.memory.logEmpty'));
        cache.session = session;
      } else renameLogRows(cache.list);
      box.lastElementChild?.replaceWith(cache.list);
    } catch (reason) {
      loaded = false;
      if (logCache === cache) logCache = undefined;
      box.lastElementChild?.replaceWith(node('p', 'lair-inline-error', startText('start.memory.logFailed', { reason: messageOf(reason) })));
    }
  };
  box.addEventListener('toggle', () => { logOpen = (box as HTMLDetailsElement).open; void load(); });
  return { el: box, show: () => { void load(); } };
}

function logList(data: Listed, entries: CommonMemoryLogEntry[]): HTMLElement {
  const list = node('ul', 'lair-rules-files');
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
    const row = node('li', 'lair-rules-file lair-cm-row lair-cm-log');
    // Mark other conversation-scoped history as another conversation and append its title only if known.
    const other = entry.scope === 'session' && entry.sessionId && entry.sessionId !== data.session?.id ? entry.sessionId : undefined;
    const title = other ? titles.get(other) ?? '' : '';
    const scope = other ? otherSessionName(title) : scopeName(data, entry.scope, entry.projectId);
    const scopeEl = node('span', 'lair-rules-kind', scope);
    if (other) scopeEl.dataset.other = other;
    row.append(node('span', 'lair-rules-tokens', new Date(entry.at).toLocaleString(uiLocale())), node('span', 'lair-rules-kind', startText(ACTION_KEY[entry.action])),
      scopeEl, node('span', 'lair-rules-tokens', startText(HOW_KEY[entry.how])),
      node('span', `lair-cm-text${entry.text === undefined ? ' is-dim' : ''}`, entry.text ?? startText('start.memory.logRemoved')));
    // Show expiration recorded in that version or indicate removal in the version that cleared it.
    const until = entry.expiresAt ? untilText(entry.expiresAt) : cleared.has(entry) ? startText('start.expiry.logCleared') : null;
    if (until) row.append(node('span', 'lair-cm-expiry', until));
    const from = sourceButton(entry.source?.sessionId);
    if (from) { from.dataset.source = entry.source!.sessionId!; row.append(from); }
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
    if (span.textContent !== text) span.textContent = text;
  });
  list.querySelectorAll<HTMLButtonElement>('button[data-source]').forEach(old => {
    const id = old.dataset.source!;
    if (old.disabled === !titles.has(id)) return;
    const next = sourceButton(id);
    if (next) { next.dataset.source = id; old.replaceWith(next); }
  });
}

// Candidate boxes

/**
 * Per-conversation candidate state. boxes tracks mounted boxes in this document via immediate attachment and detachment notifications.
 * Drop state and stop watching when the last box detaches on pane close, pane set switch or navigation away from candidates. Fetch afresh on return.
 */
/** Look up views by turn and candidate uiKey. asked tracks last requested or pending turns until all their boxes detach. Request again on reattachment. */
/** settling indicates one reconciliation of mounted turns scheduled after this DOM batch to avoid per-box scans. */
interface CandidateState { views: Map<string, MemoryCandidateView>; asked: Set<string>; inflight: boolean; dirty: boolean; failed?: string; boxes: Set<CandidateBox>; settling?: boolean }
interface CandidateUi { scope?: CommonMemoryScope; rules?: boolean; editing?: boolean; draft?: string; busy?: boolean; error?: string }
const candidateStates = new Map<string, CandidateState>();
const candidateUi = new Map<string, CandidateUi>();
/** Last processed change counter. null forces refresh on next render because a restarted remote host counts from one again and may reuse a value. */
let seenStamp: number | undefined | null;

/**
 * After a new remote handshake skip one counter comparison and refresh candidates and panel on the next render.
 * Recover candidate and list reads failed during disconnection here alone to avoid duplicate reads on open and handshake.
 */
export function forgetCommonMemoryStamp() {
  if (seenStamp !== undefined) seenStamp = null;
  logCache = undefined;
  scheduleRender();
}

/** Subtract automatic expiration boundaries from the snapshot counter for the write counter. Modern windows handle expiration locally without refetching. Subtract zero for older hosts missing this field. */
const writeStamp = () => (app.snapshot?.commonMemoryStamp ?? 0) - (app.snapshot?.commonMemoryEdges ?? 0);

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
 * On shared memory snapshot changes (commonMemoryStamp), refresh candidates for conversations with mounted boxes and the open memory panel.
 * Called on every render. Fetch only on changes to avoid repeated requests while streaming.
 */
export function syncCommonMemoryStamp() {
  syncNames();
  const stamp = writeStamp();
  if (seenStamp === undefined) { seenStamp = stamp; return; }
  if (stamp === seenStamp) return;
  seenStamp = stamp;
  logCache = undefined;
  for (const [sessionId, state] of candidateStates) {
    state.asked.clear();
    if (state.boxes.size) void fetchCandidates(sessionId); else candidateStates.delete(sessionId);
  }
  // Refresh the open panel once per counter change from any window or phone. If already fetching, follow up once afterward.
  refreshPanel();
}

/** Refresh candidates immediately after toggling conversation memory, or on next attachment if no boxes are mounted. */
export function refreshCandidates(sessionId: string) {
  const state = candidateStates.get(sessionId);
  if (!state) return;
  state.asked.clear();
  if (state.boxes.size) void fetchCandidates(sessionId); else releaseSession(sessionId);
}

const BLOCKED_KEY = {
  'unsaved-result': 'start.candidate.blocked.unsavedResult',
  temporary: 'start.candidate.blocked.temporary',
  'session-off': 'start.candidate.blocked.sessionOff',
} as const;
const SKIPPED_KEY = { sensitive: 'start.candidate.skipped.sensitive', limit: 'start.candidate.skipped.limit', scope: 'start.candidate.skipped.scope' } as const;

function stateOf(sessionId: string): CandidateState {
  let state = candidateStates.get(sessionId);
  if (!state) { state = { views: new Map(), asked: new Set(), inflight: false, dirty: false, boxes: new Set() }; candidateStates.set(sessionId, state); }
  return state;
}

/**
 * Refresh only turns with mounted boxes. If another request becomes necessary mid-fetch, discard the response and fetch once more.
 * Fetch and apply only for registered state with mounted boxes so late operations and responses cannot revive discarded conversations.
 */
async function fetchCandidates(sessionId: string): Promise<void> {
  const state = candidateStates.get(sessionId);
  if (!state || !state.boxes.size) return;
  const live = () => candidateStates.get(sessionId) === state && state.boxes.size > 0;
  if (state.inflight) { state.dirty = true; return; }
  state.inflight = true;
  try {
    do {
      state.dirty = false;
      const turnIds = [...new Set([...state.boxes].map(box => box.turn.id))];
      for (const id of turnIds) state.asked.add(id);
      const sent = Date.now();
      let failed: string | undefined;
      try {
        // Split oversized requests and update atomically only if all succeed. Treat any failure as overall failure.
        const parts: string[][] = [];
        for (let at = 0; at < turnIds.length; at += CANDIDATE_TURNS_MAX) parts.push(turnIds.slice(at, at + CANDIDATE_TURNS_MAX));
        const results = await Promise.all(parts.map(part => call({ kind: 'list-candidates', sessionId, turnIds: part })));
        const bad = results.find(result => !result.ok || result.kind !== 'list-candidates');
        if (bad) failed = bad.ok ? startText('start.candidate.stateFailed') : reasonOf(bad);
        else if (!state.dirty && live()) {
          const views = new Map<string, MemoryCandidateView>();
          let now: number | undefined;
          for (const result of results) if (result.ok && result.kind === 'list-candidates') {
            if (result.now !== undefined) now = Math.max(now ?? result.now, result.now);
            for (const view of result.items) views.set(uiKey(view.turnId, view.key), view);
          }
          if (now !== undefined) noteHostNow(now, sent);
          state.views = views;
          delete state.failed;
        }
      } catch (reason) { failed = messageOf(reason); }
      if (failed !== undefined && !state.dirty) { state.failed = failed; state.views = new Map(); state.asked.clear(); }
    } while (state.dirty && live());
  } finally { state.inflight = false; }
  if (!live()) return;
  watchBoxes(sessionId, state);
  paintBoxes(sessionId);
}

/** Watch only the earliest automatic change among mounted cards using backend changesAt. Stop watching if none have one. */
function watchBoxes(sessionId: string, state: CandidateState) {
  let next: string | undefined;
  for (const box of state.boxes) for (const candidate of box.turn.memoryCandidates ?? []) {
    const at = state.views.get(uiKey(box.turn.id, candidate.key))?.changesAt;
    if (at && (next === undefined || Date.parse(at) < Date.parse(next))) next = at;
  }
  watchExpiry(sessionId, next, () => refreshAtExpiry(sessionId));
}

/**
 * After box attachment or detachment reconcile mounted turns once per conversation at the end of this DOM batch.
 * Drop state if empty, forget detached turns in asked and fetch newly mounted unrequested turns. Otherwise watch the earliest remaining deadline.
 * A move within one render (immediate reattachment) also needs just this reconciliation.
 */
function settleBoxes(sessionId: string, state: CandidateState) {
  if (state.settling) return;
  state.settling = true;
  queueMicrotask(() => {
    state.settling = false;
    if (candidateStates.get(sessionId) !== state) return;
    if (!state.boxes.size) { releaseSession(sessionId); return; }
    const attached = new Set<string>();
    for (const box of state.boxes) attached.add(box.turn.id);
    for (const id of state.asked) if (!attached.has(id)) state.asked.delete(id);
    let missing = false;
    for (const id of attached) if (!state.asked.has(id)) { missing = true; break; }
    if (missing) void fetchCandidates(sessionId);
    else if (!state.inflight) watchBoxes(sessionId, state);
  });
}

/** Stop watching and drop state for conversations without mounted boxes. Fetch on reattachment to avoid stale buttons for candidates expired while hidden. */
function releaseSession(sessionId: string) {
  dropWatchGroup(sessionId);
  candidateStates.delete(sessionId);
}

function paintBoxes(sessionId: string) {
  const state = candidateStates.get(sessionId);
  if (state) for (const box of state.boxes) paintBox(box, state);
}

/**
 * The browser reports candidate element attachment and detachment, avoiding pane and box scans on each render.
 * Defer detachment checks by a microtask to preserve state across moves within one render when reusing request fragments.
 */
class CandidateBox extends HTMLElement {
  sessionId = '';
  turn!: Turn;
  rows = new Map<string, { sig: string; el: HTMLElement }>();
  connectedCallback() {
    if (!this.turn) return;
    const state = stateOf(this.sessionId);
    state.boxes.add(this);
    // Compare each box's last rendered row signatures (sig in rows) with current state. Update only changed rows. If hidden state was dropped or another box refreshed,
    // replace stale Save buttons with loading or the new state.
    paintBox(this, state);
    settleBoxes(this.sessionId, state);
  }
  disconnectedCallback() {
    const state = candidateStates.get(this.sessionId);
    if (!state?.boxes.delete(this)) return;
    settleBoxes(this.sessionId, state);
  }
}
if (!customElements.get('lair-memory-candidates')) customElements.define('lair-memory-candidates', CandidateBox);

/** Show candidate boxes only for completed requests with candidates. Skip streaming replies. Fetch when mounted. */
export function memoryCandidateBox(session: Session, turn: Turn): HTMLElement | null {
  const items = turn.memoryCandidates;
  if (!items?.length) return null;
  if (turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping') return null;
  syncCommonMemoryStamp();
  const el = document.createElement('lair-memory-candidates') as CandidateBox;
  el.className = 'lair-memory-candidates';
  el.setAttribute('aria-label', startText('start.candidate.box'));
  el.sessionId = session.id;
  el.turn = turn;
  const head = node('div', 'lair-mc-head');
  head.append(node('span', 'lair-mc-title', startText('start.candidate.box')), node('span', 'lair-rules-tokens', startText('start.candidate.hint')));
  el.append(head);
  const state = candidateStates.get(session.id);
  if (state) paintBox(el, state);
  return el;
}

const uiKey = (turnId: string, key: string) => `${turnId}:${key}`;
function uiOf(turnId: string, key: string): CandidateUi {
  const id = uiKey(turnId, key);
  let ui = candidateUi.get(id);
  if (!ui) { ui = {}; candidateUi.set(id, ui); }
  return ui;
}

/** Compare only values affecting row appearance and replace changed rows alone to preserve active fields and cursors when other candidates expire. */
function paintBox(box: CandidateBox, state: CandidateState) {
  const { sessionId, turn } = box;
  for (const candidate of turn.memoryCandidates ?? []) {
    const view = state.views.get(uiKey(turn.id, candidate.key));
    const ui = uiOf(turn.id, candidate.key);
    const sig = JSON.stringify([view ?? null, view ? null : state.failed ?? null, ui.scope, ui.rules, ui.editing, ui.busy, ui.error]);
    const old = box.rows.get(candidate.key);
    if (old && old.sig === sig) continue;
    const el = candidateRow(sessionId, turn, candidate, view, state);
    if (old) old.el.replaceWith(el); else box.append(el);
    box.rows.set(candidate.key, { sig, el });
  }
}

/** Refresh candidates when the conversation's cards are due to change. Drop state without mounted boxes. */
function refreshAtExpiry(sessionId: string) {
  if (candidateStates.get(sessionId)?.boxes.size) void fetchCandidates(sessionId); else releaseSession(sessionId);
}

function candidateRow(sessionId: string, turn: Turn, candidate: MemoryCandidate, view: MemoryCandidateView | undefined, state: CandidateState): HTMLElement {
  const ui = uiOf(turn.id, candidate.key);
  const row = node('div', 'lair-mc-row');
  // Redraw visible conversation boxes so updates survive detachment of this row during an operation.
  const redraw = () => paintBoxes(sessionId);
  const changed = view?.state === 'saved' && !view.removed && view.shownText !== undefined ? view : undefined;
  const textLine = node('p', 'lair-mc-text', changed?.shownText ?? candidate.text);
  row.append(textLine);
  if (!view) {
    row.append(node('p', 'lair-rules-note', state.failed ? startText('start.candidate.stateFailedWith', { reason: state.failed }) : startText('start.candidate.stateLoading')));
    if (state.failed) {
      const retry = node('button', 'btn btn-ghost', commonText('common.retry')) as HTMLButtonElement;
      retry.type = 'button';
      retry.addEventListener('click', () => refreshCandidates(sessionId));
      row.append(retry);
    }
    return row;
  }
  if (view.state === 'dismissed') { row.classList.add('is-dim'); row.append(node('p', 'lair-rules-note', startText('start.candidate.dismissed'))); return row; }
  if (view.state === 'duplicate') { row.append(node('p', 'lair-rules-note', startText('start.candidate.duplicate'))); return row; }
  if (view.state === 'saved' && view.removed) {
    row.classList.add('is-dim');
    row.append(node('p', 'lair-rules-note', startText('start.candidate.savedRemoved')));
    return row;
  }
  if (view.state === 'saved') {
    if (view.how === 'rules') { row.append(node('p', 'lair-rules-note', `${startText('start.candidate.savedRules')} `)); return row; }
    const line = node('p', 'lair-rules-note', `${[
      ...(changed ? [startText(changed.edited === 'later' ? 'start.candidate.savedEditedLater' : 'start.candidate.savedEdited')] : []),
      startText(view.how === 'auto' ? 'start.candidate.savedAuto' : 'start.candidate.savedManual'), view.expired === true ? startText('start.candidate.savedExpired') : startText('start.candidate.appliesNext')].join(' · ')} `);
    const see = button(startText('start.candidate.openMemory'));
    see.addEventListener('click', () => { void openCommonMemory(see, sessionId); });
    line.append(see);
    if (view.undoable) {
      const undo = button(startText('start.candidate.undo'));
      undo.addEventListener('click', () => { void act(sessionId, turn, candidate, ui, redraw, { kind: 'candidate-undo', sessionId, turnId: turn.id, key: candidate.key }, 'undo'); });
      line.append(undo);
    }
    row.append(line);
    if (changed) {
      const original = node('details', 'lair-rules-note');
      original.append(node('summary', '', startText('start.candidate.original')), node('p', 'lair-mc-text', candidate.text));
      row.append(original);
    }
    if (ui.error) row.append(node('p', 'lair-inline-error', ui.error));
    return row;
  }
  // pending
  const blocked = view.blocked ? startText(BLOCKED_KEY[view.blocked]) : '';
  if (candidate.sensitive) row.append(node('p', 'lair-rule-dirty', startText('start.candidate.sensitive', { reason: candidate.sensitive })));
  if (view.autoSkipped) row.append(node('p', 'lair-rules-note', startText(SKIPPED_KEY[view.autoSkipped])));
  // For expired candidates show plain guidance and disable Save while keeping Discard. Trust only the backend expired flag.
  const past = view.expired === true;
  if (past) row.append(node('p', 'lair-rules-note', startText('start.candidate.expired')));
  if (view.similar) {
    const line = node('p', 'lair-rules-note', `${startText('start.candidate.similar', { scope: startText(`start.memory.scope.${view.similar.scope}`), text: view.similar.text })} `);
    const see = button(startText('start.candidate.similarOpen'));
    // Clear residual search and scope filters before opening so the indicated memory remains visible.
    see.addEventListener('click', () => { memoryView.query = ''; memoryView.seg = 'all'; void openCommonMemory(see, sessionId); });
    line.append(see);
    row.append(line);
  }
  // Default to candidate scope. Fall back to this conversation (session) for project candidates without a registered projectId.
  const defaultScope: CommonMemoryScope = candidate.scope === 'project' && !candidate.projectId ? 'session' : candidate.scope;
  const scope = ui.scope ?? defaultScope;
  // Default rows labeled as rules to project rules. Explicit user selections take precedence.
  // Candidates with expirations cannot become project rules because rule files cannot store deadlines.
  const timed = candidate.expiresAt !== undefined;
  const rules = !timed && (ui.rules ?? candidate.rule === true);
  const ruleScope = (value: CommonMemoryScope) => !rules && scope === value;
  const picker = node('div', 'skills-model-options ux-seg lair-mc-scope');
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', startText('start.candidate.scopeAria'));
  const pick = (value: CommonMemoryScope, label: string, disabled: boolean) => {
    const option = button(label, `se-opt${ruleScope(value) ? ' active' : ''}`);
    option.setAttribute('aria-pressed', String(ruleScope(value)));
    option.disabled = disabled || Boolean(blocked) || ui.busy === true;
    option.addEventListener('click', () => { ui.scope = value; ui.rules = false; redraw(); });
    picker.append(option);
  };
  pick('global', startText('start.memory.scope.global'), false);
  pick('project', startText('start.candidate.thisProject'), !candidate.projectId);
  pick('session', startText('start.candidate.thisSession'), false);
  const ruleOption = button(startText('start.candidate.projectRules'), `se-opt${rules ? ' active' : ''}`);
  ruleOption.setAttribute('aria-pressed', String(rules));
  ruleOption.disabled = Boolean(blocked) || ui.busy === true || timed;
  ruleOption.addEventListener('click', () => { ui.rules = true; redraw(); });
  picker.append(ruleOption);
  row.append(picker);
  if (timed) {
    const endAt = new Date(candidate.expiresAt!);
    if (!Number.isNaN(endAt.getTime())) row.append(node('p', 'lair-rules-note', startText('start.expiry.sumAt', { when: endAt.toLocaleString(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' }), zone: Intl.DateTimeFormat().resolvedOptions().timeZone })));
    row.append(node('p', 'lair-rules-note', startText('start.candidate.rulesNoExpiry')));
  }
  if (rules) row.append(node('p', 'lair-rules-note', startText(candidate.projectId ? 'start.candidate.rulesHint' : 'start.candidate.rulesNeedProject')));
  else if (!candidate.projectId) row.append(node('p', 'lair-rules-note', startText('start.candidate.notRegistered')));
  if (blocked) row.append(node('p', 'lair-rules-note', blocked));
  if (ui.error) row.append(node('p', 'lair-inline-error', ui.error));
  const off = Boolean(blocked) || ui.busy === true;
  if (ui.editing) {
    const text = node('textarea', 'lair-rule-editor lair-cm-editor') as HTMLTextAreaElement;
    text.value = ui.draft ?? candidate.text;
    text.rows = 3;
    text.setAttribute('aria-label', startText('start.candidate.editAria'));
    const bar = node('div', 'lair-rule-editbar');
    const length = node('span', 'lair-cm-count');
    const cancel = button(commonText('common.cancel'), 'btn btn-ghost');
    const save = button(startText('start.candidate.editSave'), 'btn btn-primary');
    const sync = () => {
      ui.draft = text.value;
      length.textContent = startText('start.memory.counter', { used: count(memoryChars(text.value)), max: count(COMMON_MEMORY_LIMITS.item) });
      length.classList.toggle('is-over', memoryChars(text.value) > COMMON_MEMORY_LIMITS.item);
      save.disabled = off || past || !text.value.trim() || memoryChars(text.value) > COMMON_MEMORY_LIMITS.item;
    };
    text.addEventListener('input', sync);
    cancel.addEventListener('click', () => { ui.editing = false; delete ui.draft; redraw(); });
    save.addEventListener('click', () => { void act(sessionId, turn, candidate, ui, redraw, { kind: 'candidate-save', sessionId, turnId: turn.id, key: candidate.key, scope, text: text.value, ...(rules ? { rules: true as const } : {}) }, 'save'); });
    bar.append(length, cancel, save);
    row.append(text, bar);
    sync();
    return row;
  }
  const actions = node('div', 'lair-mc-actions');
  const save = button(commonText('common.save'), 'btn btn-primary');
  save.disabled = off || past;
  save.addEventListener('click', () => { void act(sessionId, turn, candidate, ui, redraw, { kind: 'candidate-save', sessionId, turnId: turn.id, key: candidate.key, scope, ...(rules ? { rules: true as const } : {}) }, 'save'); });
  const fix = button(startText('start.candidate.editSave'), 'btn btn-ghost');
  fix.disabled = off || past;
  fix.addEventListener('click', () => { ui.editing = true; ui.draft = candidate.text; redraw(); });
  const drop = button(commonText('common.discard'), 'btn btn-ghost');
  drop.disabled = off;
  drop.addEventListener('click', () => { void act(sessionId, turn, candidate, ui, redraw, { kind: 'candidate-dismiss', sessionId, turnId: turn.id, key: candidate.key }, 'dismiss'); });
  actions.append(save, fix, drop);
  row.append(actions);
  return row;
}

/** Perform one candidate action. Confirm and resubmit if sensitive, then refresh state on completion. */
async function act(sessionId: string, turn: Turn, candidate: MemoryCandidate, ui: CandidateUi, redraw: () => void, action: CommonMemoryAction, what: What) {
  if (app.backendUnavailable || app.restarting || ui.busy) return;
  // Conversation state at submission. If all boxes detached and state was recreated before response, skip refreshing since the new state already fetches.
  const sentState = candidateStates.get(sessionId);
  ui.busy = true; delete ui.error; redraw();
  try {
    let result = await call(action);
    if (!result.ok && result.code === 'sensitive' && action.kind === 'candidate-save') {
      if (await confirmSensitive(result.sensitive ?? candidate.sensitive)) result = await call({ ...action, confirmSensitive: true });
      else { ui.busy = false; redraw(); return; }
    }
    if (!result.ok) {
      if (result.code === 'limit') {
        const used = result.usage !== undefined ? ` ${startText('start.memory.limitUsed', { used: count(result.usage) })}` : '';
        ui.error = `${startText(`start.memory.limit.${what}`)}${used} ${startText('start.memory.limitScope', { scope: count(COMMON_MEMORY_LIMITS.scope) })}`;
      } else if (result.code === 'stale' && action.kind === 'candidate-undo') {
        ui.error = `${startText('start.memory.staleUndo')}${result.current ? ` ${startText('start.memory.staleCurrent', { text: result.current.text })}` : ''}`;
      } else ui.error = startText(`start.memory.fail.${what}`, { reason: reasonOf(result) });
    } else { ui.editing = false; delete ui.draft; }
  } catch (reason) { ui.error = failedText(what, reason); }
  ui.busy = false;
  if (sentState && candidateStates.get(sessionId) === sentState) await fetchCandidates(sessionId);
  redraw();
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
