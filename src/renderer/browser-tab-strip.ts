// Browser panel tab strip.
// Each notification is a full tab snapshot. Compare it with the row's last rendered Look and update only changed fields.
// Move DOM nodes only for additions, removals or reordering. Leave unchanged DOM alone. browser-panel.ts supplies row and group header context menus.
import type { EngineId, PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { closeContextMenuIfDetached, closeContextMenuIn } from './context-menu.js';
import { icon } from './icon-render.js';
import { node } from './util.js';
import { MAC_KEYS } from './mac-keys.js';
import { chatRefDisplay } from './chat-ref-display.js';

function hostOf(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

/** Tab label for chips, suggestions and detached window titles. Use the title, then the URL host, then the new-tab label for blank tabs. */
export function tabName(tab: PreviewTab): string {
  const title = tab.title && tab.title !== 'about:blank' ? tab.title : '';
  return title || (tab.url && tab.url !== 'about:blank' ? hostOf(tab.url) : t('browser.panel.newTab'));
}

/** Panel dependencies. The panel owns selection, chat list and read-only state. The strip only reads them. */
export interface TabStripDeps {
  /** Tab ID currently visible in the panel. */
  active(): string | undefined;
  name(tab: PreviewTab): string;
  /** Check memory for a login save suggestion on this tab. */
  offer(tab: PreviewTab): boolean;
  chat(sessionId: string): { title: string; engine: EngineId };
  /** Remote tab on a remote window's mixed bridge. */
  isHost(tab: PreviewTab): boolean;
  /** Reason closing is blocked, or an empty string. */
  closeBlock(tab: PreviewTab): string;
  /** Reason opening a tab is blocked, or an empty string. */
  newBlock(): string;
  /** Check bridge move and mute support, using the tab's side for move. Hide unavailable drag and audio controls in web or remote windows. */
  canMove(tab: PreviewTab): boolean;
  canMute(): boolean;
  select(tab: PreviewTab): void;
  close(tab: PreviewTab): void;
  mute(tab: PreviewTab): void;
  move(tab: PreviewTab, toIndex: number): void;
  newTab(): void;
  /** Redraw after collapsing or expanding a group. */
  refresh(): void;
  /** Bind the closing indicator to this button once at row creation. */
  paintClose(tab: () => PreviewTab, button: HTMLElement): void;
  paintPlus(button: HTMLElement): void;
}

export interface TabStripInput {
  /** Project key shown in this strip. Rebuild the strip when it changes. */
  key: string;
  /** Local tabs in desktop order. Outside remote windows this includes all tabs. */
  own: PreviewTab[];
  /** Remote computer's tabs in a remote window. */
  remote: PreviewTab[];
}

export interface TabStrip {
  el: HTMLElement;
  update(input: TabStripInput): void;
  /** Last tab snapshot rendered on a .browser-tab element. */
  tabOf(item: Element): PreviewTab | undefined;
  /** Visible tabs in last rendered order after grouping and collapsing. */
  visibleTabs(): PreviewTab[];
  /** Last rendered tabs in a chat's first contiguous run. Header count, collapse and close-all use the same set. */
  groupMembers(sessionId: string): PreviewTab[];
}

/** Collapsed agent groups by chat ID, kept only in UI memory. */
const collapsedGroups = new Set<string>();
export const groupCollapsed = (sessionId: string): boolean => collapsedGroups.has(sessionId);

/** Responsible chat ID in priority order: chat requesting human input, owner, then sharing chat. */
export function ownersOf(tab: PreviewTab): string[] {
  return [tab.handoff?.sessionId, tab.takeover?.sessionId, tab.ownerSessionId, tab.sharedSessionId].filter((id): id is string => Boolean(id));
}
/** Most recently viewed or used unassigned user tab by highest lastUsed. */
export function lastUserTab(list: PreviewTab[]): PreviewTab | undefined {
  let best: PreviewTab | undefined;
  for (const tab of list) {
    if (ownersOf(tab).length === 0 && (!best || tab.lastUsed > best.lastUsed)) best = tab;
  }
  return best;
}
export function toggleGroup(sessionId: string): void {
  if (!collapsedGroups.delete(sessionId)) collapsedGroups.add(sessionId);
}
/** Display the reopen shortcut as Command+Shift+T or Ctrl+Shift+T per keyboard. Root keydown accepts both. browser-panel.ts supplies the menu. */
export const reopenShortcut = (): string => (MAC_KEYS ? '⇧⌘T' : 'Ctrl+Shift+T');

const DRAG_TYPE = 'application/x-lair-browser-tab';
const TAB_SELECTOR = '.browser-tab[data-tab-id]';

/** Last rendered row values. Compare only these to identify changed fields. */
interface Look {
  active: boolean; agentActive: boolean; pinned: boolean; suspended: boolean; grouped: boolean; host: boolean; draggable: boolean;
  ec: string; tip: string; label: string; favicon: string; loading: boolean; engine: EngineId | '';
  sharedText: string; sharedTip: string; handoffText: string; handoffTip: string; takeover: string; takeoverText: string; takeoverTip: string; keep: boolean; dialogText: string; dialogTip: string;
  live: boolean; liveTip: string; userTurn: boolean; line: string; permTip: string; offer: boolean;
  sound: boolean; muted: boolean; soundTip: string; closeTip: string; closeAria: string; closeBlock: string;
}

interface Row {
  el: HTMLElement;
  tab: PreviewTab;
  look: Look | null;
  name: HTMLButtonElement;
  loading: HTMLElement;
  favicon: HTMLImageElement;
  glyph: HTMLElement;
  mark: HTMLElement;
  label: HTMLElement;
  offer: HTMLElement;
  shared: HTMLElement;
  handoff: HTMLElement;
  taken: HTMLElement;
  takenText: HTMLElement;
  live: HTMLElement;
  perm: HTMLElement;
  dialog: HTMLElement;
  sound: HTMLButtonElement;
  close: HTMLButtonElement;
}

interface HeadLook { collapsed: boolean; engine: EngineId; n: number; tip: string; perm: boolean }
interface Head {
  el: HTMLButtonElement;
  look: HeadLook | null;
  caret: HTMLElement;
  mark: HTMLElement;
  count: HTMLElement;
  perm: HTMLElement;
}

/** One transparent wrapper per chat for grouped AI tabs. Reuse tab elements and color only their underlines. */
interface Group { el: HTMLElement; engine: EngineId | '' }

type Entry = { kind: 'tab'; tab: PreviewTab; grouped: boolean } | { kind: 'head'; sessionId: string; n: number; perm: boolean } | { kind: 'sep' };

function tabElement(target: EventTarget | null): HTMLElement | null {
  const found = target as Element | null;
  return found && typeof found.closest === 'function' ? found.closest<HTMLElement>(TAB_SELECTOR) : null;
}

export function createTabStrip(deps: TabStripDeps): TabStrip {
  const el = node('div', 'browser-tabs');
  el.setAttribute('role', 'tablist');
  const rows = new Map<string, Row>();
  const heads = new Map<string, Head>();
  const groups = new Map<string, Group>();
  /** Last selected tab scrolled into view. Reveal again only on selection changes. */
  let shownActive: string | undefined;
  /** Just-expanded group by chat ID. Reveal its tab only on the next update. */
  let expanded = '';
  /** Chat ID to tabs rendered under its header, populated by addPart. */
  const runs = new Map<string, PreviewTab[]>();
  const sep = node('span', 'browser-tab-sep');
  sep.setAttribute('aria-hidden', 'true');
  const plus = node('button', 'icon-btn browser-btn browser-tab-plus');
  plus.type = 'button';
  plus.innerHTML = icon('plus', 14);
  plus.addEventListener('click', () => deps.newTab());
  deps.paintPlus(plus);
  let plusLook = '';
  let key = '';
  let own: PreviewTab[] = [];
  let remote: PreviewTab[] = [];
  let shown: PreviewTab[] = [];
  /** Visible tab ID for this update, read once per update. */
  let activeNow: string | undefined;

  function lookOf(tab: PreviewTab, grouped: boolean): Look {
    const owner = tab.ownerSessionId ? deps.chat(tab.ownerSessionId) : undefined;
    const sharer = !owner && tab.sharedSessionId ? deps.chat(tab.sharedSessionId) : undefined;
    const user = owner ?? sharer;
    const host = deps.isHost(tab);
    const label = deps.name(tab);
    const sharedTip = sharer ? t('browser.panel.sharedWith', { title: sharer.title }) : '';
    let tip = owner ? t('browser.panel.agentTab', { title: owner.title }) : sharer ? `${sharedTip}\n${tab.url || label}` : tab.url || label;
    if (host) tip = `${t('browser.remote.hostTab')}\n${tip}`;
    // Put the name first in the tooltip since pinned tabs hide it.
    if (tab.pinned) tip = `${label}\n${tip}`;
    // Dim suspended tabs whose live view was discarded. Clicking reopens the same tab on desktop.
    if (tab.suspended) tip = `${tip}\n${t('browser.tabs.suspendedTip')}`;
    if (tab.keep) tip = `${tip}\n${t('browser.tabs.keepTip')}`;
    const block = deps.closeBlock(tab);
    const muted = Boolean(tab.muted);
    return {
      active: tab.id === activeNow,
      agentActive: Boolean(tab.agentActive),
      pinned: Boolean(tab.pinned),
      suspended: Boolean(tab.suspended),
      grouped,
      host,
      draggable: deps.canMove(tab),
      ec: tab.agentActive && user ? `var(--engine-${user.engine})` : '',
      tip,
      label,
      favicon: tab.favicon && tab.favicon.startsWith('data:') ? tab.favicon : '',
      loading: Boolean(tab.loading),
      engine: owner ? owner.engine : '',
      sharedText: sharer ? t('browser.panel.sharedBadge') : '',
      sharedTip,
      // Show human takeover text in the handoff badge position. Agent handoff takes precedence.
      handoffText: tab.handoff ? t('browser.panel.handoffBadge') : '',
      handoffTip: tab.handoff ? t('browser.panel.handoffTitle', { reason: chatRefDisplay(tab.handoff.reason) }) : '',
      takeover: tab.takeover?.state ?? '',
      takeoverText: !tab.handoff && tab.takeover ? t('browser.panel.takeoverBadge') : '',
      takeoverTip: !tab.handoff && tab.takeover ? t(tab.takeover.state === 'starting' ? 'browser.panel.takeoverStarting' : 'browser.panel.takeoverHeld') : '',
      live: Boolean((tab.agentActive || tab.userTurn) && user),
      liveTip: !user ? '' : tab.userTurn ? t('browser.panel.userTurn') : tab.agentActive ? t('browser.tabs.agentLive') : '',
      userTurn: Boolean(tab.userTurn),
      // Use the engine color for the AI tab underline.
      line: owner ? `var(--engine-${owner.engine})` : '',
      permTip: tab.permission ? t('browser.tabs.permissionWaiting') : '',
      offer: deps.offer(tab),
      keep: Boolean(tab.keep),
      dialogText: tab.dialog ? t('browser.panel.dialogBadge') : '',
      dialogTip: tab.dialog ? t('browser.panel.dialogTitle') : '',
      sound: deps.canMute() && Boolean(tab.audible || muted),
      muted,
      soundTip: muted ? t('browser.tabs.unmute') : t('browser.tabs.mute'),
      closeTip: block || t('browser.panel.closeTab'),
      closeAria: t('browser.panel.closeTabNamed', { name: label }),
      closeBlock: block,
    };
  }

  function createRow(tab: PreviewTab): Row {
    const item = node('div', 'browser-tab');
    item.dataset.tabId = tab.id;
    const name = node('button', 'browser-tab-name');
    name.type = 'button';
    name.setAttribute('role', 'tab');
    if (deps.isHost(tab)) {
      const monitor = node('span', 'browser-tab-engine');
      monitor.setAttribute('aria-hidden', 'true');
      monitor.innerHTML = icon('monitor', 12);
      name.append(monitor);
    }
    const loading = node('span', 'browser-tab-loading');
    const favicon = node('img', 'browser-tab-favicon');
    favicon.alt = '';
    favicon.draggable = false;
    favicon.setAttribute('aria-hidden', 'true');
    const glyph = node('span', 'browser-tab-glyph');
    glyph.setAttribute('aria-hidden', 'true');
    glyph.innerHTML = icon('globe', 14);
    const mark = node('span', 'browser-tab-engine');
    const label = node('span', 'browser-tab-label');
    const offer = node('span', 'browser-tab-offer');
    offer.setAttribute('role', 'img');
    offer.setAttribute('aria-label', t('browser.vault.offer.tabBadge'));
    offer.title = t('browser.vault.offer.tabBadge');
    offer.innerHTML = icon('user', 12);
    const shared = node('span', 'browser-tab-shared');
    const handoff = node('span', 'browser-tab-handoff');
    const taken = node('span', 'browser-tab-takeover');
    taken.innerHTML = `${icon('user', 12)}<span class="browser-tab-takeover-text"></span>`;
    const takenText = taken.lastElementChild as HTMLElement;
    const live = node('span', 'browser-tab-live');
    live.setAttribute('aria-hidden', 'true');
    const perm = node('span', 'browser-tab-perm');
    const dialog = node('span', 'browser-tab-handoff browser-tab-dialog');
    for (const optional of [loading, favicon, glyph, mark, offer, shared, handoff, taken, live, perm, dialog]) optional.hidden = true;
    name.append(loading, favicon, glyph, mark, offer, label, shared, handoff, taken, live, perm, dialog);
    const sound = node('button', 'browser-tab-sound');
    sound.type = 'button';
    sound.hidden = true;
    sound.innerHTML = icon('speaker-simple-high', 13);
    const close = node('button', 'browser-tab-close');
    close.innerHTML = icon('x', 11);
    close.type = 'button';
    item.append(name, sound, close);
    const row: Row = { el: item, tab, look: null, name, loading, favicon, glyph, mark, label, offer, shared, handoff, taken, takenText, live, perm, dialog, sound, close };
    // Bind handlers once per row and always use the latest row.tab.
    name.addEventListener('click', () => deps.select(row.tab));
    sound.addEventListener('click', event => { event.stopPropagation(); deps.mute(row.tab); });
    close.addEventListener('click', event => { event.stopPropagation(); deps.close(row.tab); });
    favicon.addEventListener('error', () => { favicon.hidden = true; glyph.hidden = !row.tab.pinned; });
    return row;
  }

  function patchRow(row: Row, tab: PreviewTab, grouped: boolean, created: boolean): void {
    row.tab = tab;
    const next = lookOf(tab, grouped);
    const last = row.look;
    row.look = next;
    const changed = (...keys: Array<keyof Look>): boolean => !last || keys.some(name => last[name] !== next[name]);
    const item = row.el;
    if (changed('active')) { item.classList.toggle('active', next.active); row.name.setAttribute('aria-selected', String(next.active)); }
    if (changed('agentActive')) item.classList.toggle('is-agent-active', next.agentActive);
    if (changed('pinned')) item.classList.toggle('is-pinned', next.pinned);
    if (changed('suspended')) item.classList.toggle('is-suspended', next.suspended);
    if (changed('grouped')) item.classList.toggle('in-group', next.grouped);
    if (changed('host')) item.classList.toggle('browser-tab-host', next.host);
    if (changed('draggable')) item.draggable = next.draggable;
    if (changed('ec')) { if (next.ec) item.style.setProperty('--ec', next.ec); else item.style.removeProperty('--ec'); }
    if (changed('tip')) row.name.title = next.tip;
    if (changed('label')) row.label.textContent = next.label;
    if (changed('loading')) { row.loading.hidden = !next.loading; item.classList.toggle('is-loading', next.loading); }
    if (changed('userTurn')) item.classList.toggle('is-user-turn', next.userTurn);
    if (changed('line')) { if (next.line) item.style.setProperty('--ae', next.line); else item.style.removeProperty('--ae'); item.classList.toggle('is-ai', Boolean(next.line)); }
    if (changed('favicon')) {
      if (next.favicon) row.favicon.src = next.favicon; else row.favicon.removeAttribute('src');
      row.favicon.hidden = !next.favicon;
    }
    if (changed('favicon', 'pinned')) row.glyph.hidden = !next.pinned || Boolean(next.favicon);
    // The group underline identifies the responsible chat in place of the engine icon.
    if (changed('engine', 'grouped')) {
      row.mark.hidden = !next.engine || next.grouped;
      if (next.engine) { row.mark.style.color = engineMarkColor(next.engine); row.mark.innerHTML = engineBrand(next.engine, 11); }
    }
    if (changed('sharedText', 'sharedTip')) { row.shared.hidden = !next.sharedText; row.shared.textContent = next.sharedText; row.shared.title = next.sharedTip; }
    if (changed('handoffText', 'handoffTip')) { row.handoff.hidden = !next.handoffText; row.handoff.textContent = next.handoffText; row.handoff.title = next.handoffTip; }
    if (changed('takeover')) item.classList.toggle('is-takeover', Boolean(next.takeover));
    if (changed('takeoverText', 'takeoverTip')) { row.taken.hidden = !next.takeoverText; row.takenText.textContent = next.takeoverText; row.taken.title = next.takeoverTip; }
    if (changed('live', 'liveTip')) { row.live.hidden = !next.live; row.live.title = next.liveTip; }
    if (changed('offer')) row.offer.hidden = !next.offer;
    if (changed('permTip')) { row.perm.hidden = !next.permTip; row.perm.title = next.permTip; }
    if (changed('dialogText', 'dialogTip')) { row.dialog.hidden = !next.dialogText; row.dialog.textContent = next.dialogText; row.dialog.title = next.dialogTip; }
    if (changed('sound', 'muted', 'soundTip')) {
      row.sound.hidden = !next.sound;
      row.sound.classList.toggle('is-muted', next.muted);
      row.sound.title = next.soundTip;
      row.sound.setAttribute('aria-label', next.soundTip);
      row.sound.setAttribute('aria-pressed', String(next.muted));
    }
    if (changed('pinned')) row.close.hidden = next.pinned;
    if (changed('closeTip', 'closeAria', 'closeBlock')) {
      row.close.title = next.closeTip;
      row.close.setAttribute('aria-label', next.closeAria);
      row.close.disabled = Boolean(next.closeBlock);
    }
    // Bind the closing indicator once after creating the button. Closing looks it up again by tab ID.
    if (created) deps.paintClose(() => row.tab, row.close);
  }

  function createHead(sessionId: string): Head {
    const head = node('button', 'browser-tab-group-head');
    head.type = 'button';
    head.dataset.group = sessionId;
    const caret = node('span', 'browser-tab-group-caret');
    caret.setAttribute('aria-hidden', 'true');
    const mark = node('span', 'browser-tab-engine');
    const count = node('span', 'browser-tab-group-count');
    const perm = node('span', 'browser-tab-perm');
    perm.hidden = true;
    // Compact button with engine mark and count, plus an arrow and any pending permission dot when collapsed. Show the chat name only in the tooltip and aria-label.
    head.append(mark, count, caret, perm);
    head.addEventListener('click', () => {
      toggleGroup(sessionId);
      if (!groupCollapsed(sessionId)) {
        expanded = sessionId;
        // When expanding a group with a pending permission dot, select the requesting tab so reveal scrolls to its row.
        const asking = runs.get(sessionId)?.find(tab => tab.permission);
        if (asking) deps.select(asking);
      }
      deps.refresh();
    });
    return { el: head, look: null, caret, mark, count, perm };
  }

  function patchHead(head: Head, sessionId: string, n: number, perm: boolean): void {
    const info = deps.chat(sessionId);
    const collapsed = groupCollapsed(sessionId);
    const next: HeadLook = { collapsed, engine: info.engine, n, tip: t('browser.tabs.groupHint', { title: info.title, n }), perm: collapsed && perm };
    const last = head.look;
    head.look = next;
    if (!last || last.collapsed !== next.collapsed) {
      head.caret.innerHTML = icon(next.collapsed ? 'caret-right' : 'caret-down', 11);
      head.el.setAttribute('aria-expanded', String(!next.collapsed));
    }
    if (!last || last.engine !== next.engine) {
      head.el.style.setProperty('--ec', `var(--engine-${next.engine})`);
      head.mark.style.color = engineMarkColor(next.engine);
      head.mark.innerHTML = engineBrand(next.engine, 11);
    }
    if (!last || last.n !== next.n) head.count.textContent = String(next.n);
    if (!last || last.tip !== next.tip) { head.el.title = next.tip; head.el.setAttribute('aria-label', next.tip); }
    if (!last || last.perm !== next.perm) { head.perm.hidden = !next.perm; head.perm.title = next.perm ? t('browser.tabs.permissionWaiting') : ''; }
  }

  /** Set the engine underline color (--gc) once per chat wrapper for tabs to inherit. Each tab's --ec colors its activity dot. */
  function groupOf(sessionId: string): Group {
    let group = groups.get(sessionId);
    if (!group) { group = { el: node('div', 'browser-tab-group'), engine: '' }; groups.set(sessionId, group); }
    const engine = deps.chat(sessionId).engine;
    if (group.engine !== engine) { group.engine = engine; group.el.style.setProperty('--gc', `var(--engine-${engine})`); }
    return group;
  }

  /** Align children of parent with wanted, leaving correctly placed nodes untouched. Return true if extra children were removed. */
  function place(parent: HTMLElement, wanted: Node[]): boolean {
    let removed = false;
    let ref: ChildNode | null = parent.firstChild;
    for (const wantedEl of wanted) {
      if (wantedEl === ref) ref = ref.nextSibling;
      else parent.insertBefore(wantedEl, ref);
    }
    while (ref) { const next: ChildNode | null = ref.nextSibling; ref.remove(); ref = next; removed = true; }
    return removed;
  }

  /**
   * Group agent tabs under a header per ownerSessionId. Preserve stored order and the pinned boundary first.
   * Group only consecutive tabs with the same chat and pin state at the first such run. Keep only the visible tab when collapsed.
   * Since each chat has one header, render later disjoint tabs of that chat ungrouped in place.
   */
  function addPart(tabs: PreviewTab[], out: Entry[]): void {
    const active = activeNow;
    const started = new Set<string>();
    let at = 0;
    while (at < tabs.length) {
      const tab = tabs[at]!;
      const owner = tab.ownerSessionId;
      if (!owner || started.has(owner)) {
        out.push({ kind: 'tab', tab, grouped: false });
        at += 1;
        continue;
      }
      started.add(owner);
      let end = at + 1;
      while (end < tabs.length && tabs[end]!.ownerSessionId === owner && Boolean(tabs[end]!.pinned) === Boolean(tab.pinned)) end += 1;
      const members = tabs.slice(at, end);
      if (!runs.has(owner)) runs.set(owner, members);
      out.push({ kind: 'head', sessionId: owner, n: members.length, perm: members.some(member => Boolean(member.permission)) });
      const collapsed = groupCollapsed(owner);
      for (const member of members) if (!collapsed || member.id === active) out.push({ kind: 'tab', tab: member, grouped: true });
      at = end;
    }
  }

  function update(input: TabStripInput): void {
    if (input.key !== key) {
      // On project changes, close strip menus before rebuilding the strip because their targets will disappear.
      closeContextMenuIn(el);
      rows.clear();
      heads.clear();
      groups.clear();
      el.replaceChildren();
      plusLook = '';
      shownActive = undefined;
      expanded = '';
      key = input.key;
    }
    own = input.own;
    remote = input.remote;
    activeNow = deps.active();
    const entries: Entry[] = [];
    runs.clear();
    addPart(input.own, entries);
    if (input.own.length && input.remote.length) entries.push({ kind: 'sep' });
    addPart(input.remote, entries);
    shown = entries.flatMap(entry => (entry.kind === 'tab' ? [entry.tab] : []));
    const total = input.own.length + input.remote.length;

    const wanted: HTMLElement[] = [];
    const liveRows = new Set<string>();
    const liveHeads = new Set<string>();
    const liveGroups = new Set<string>();
    /** Tab elements inside each chat's wrapper. */
    const members = new Map<string, HTMLElement[]>();
    for (const entry of entries) {
      if (entry.kind === 'sep') { wanted.push(sep); continue; }
      if (entry.kind === 'head') {
        let head = heads.get(entry.sessionId);
        if (!head) { head = createHead(entry.sessionId); heads.set(entry.sessionId, head); }
        patchHead(head, entry.sessionId, entry.n, entry.perm);
        liveHeads.add(entry.sessionId);
        wanted.push(head.el);
        continue;
      }
      let row = rows.get(entry.tab.id);
      const created = !row;
      if (!row) { row = createRow(entry.tab); rows.set(entry.tab.id, row); }
      patchRow(row, entry.tab, entry.grouped, created);
      liveRows.add(entry.tab.id);
      const owner = entry.grouped ? entry.tab.ownerSessionId : undefined;
      if (!owner) { wanted.push(row.el); continue; }
      let inside = members.get(owner);
      if (!inside) {
        inside = [];
        members.set(owner, inside);
        liveGroups.add(owner);
        wanted.push(groupOf(owner).el);
      }
      inside.push(row.el);
    }
    if (total) {
      const block = deps.newBlock();
      const look = `${t('browser.panel.newTab')}|${block}`;
      if (look !== plusLook) {
        plusLook = look;
        plus.title = block || t('browser.panel.newTab');
        plus.setAttribute('aria-label', t('browser.panel.newTab'));
        plus.disabled = Boolean(block);
        deps.paintPlus(plus);
      }
      wanted.push(plus);
    }
    if (el.hidden !== !total) el.hidden = !total;

    let removed = false;
    for (const [id, row] of rows) if (!liveRows.has(id)) { row.el.remove(); rows.delete(id); removed = true; }
    for (const [id, head] of heads) if (!liveHeads.has(id)) { head.el.remove(); heads.delete(id); removed = true; }
    for (const [id, group] of groups) if (!liveGroups.has(id)) { group.el.remove(); groups.delete(id); }
    // Move only misplaced nodes, with zero writes if unchanged. Reconcile tabs inside wrappers before the strip.
    for (const [id, inside] of members) place(groups.get(id)!.el, inside);
    if (place(el, wanted)) removed = true;
    // Partial updates reuse elements, so close menus only when their targets actually disappear.
    if (removed) closeContextMenuIfDetached('.browser-tab, .browser-tab-group-head');

    // Reveal the tab only on selection changes or immediately after expanding a group.
    let reveal: HTMLElement | undefined;
    if (activeNow !== shownActive) {
      shownActive = activeNow;
      reveal = activeNow ? rows.get(activeNow)?.el : undefined;
    }
    if (expanded) {
      const inside = members.get(expanded);
      reveal = (activeNow && inside?.find(item => item.dataset.tabId === activeNow)) || inside?.[0] || reveal;
      expanded = '';
    }
    if (reveal && typeof reveal.scrollIntoView === 'function') reveal.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Reorder within this strip only. Update just the target highlight during drag and compute the position once on drop before calling move.
  let dragId = '';
  let overEl: HTMLElement | null = null;
  const clearOver = () => { overEl?.classList.remove('is-drop-target'); overEl = null; };
  const endDrag = () => {
    rows.get(dragId)?.el.classList.remove('is-dragging');
    dragId = '';
    clearOver();
  };
  /** Accept another row only on the same side as the dragged tab, local or remote. */
  const dropRow = (target: HTMLElement | null): Row | undefined => {
    const row = target ? rows.get(target.dataset.tabId ?? '') : undefined;
    return row && row.tab.id !== dragId && row.look?.host === rows.get(dragId)?.look?.host ? row : undefined;
  };
  el.addEventListener('dragstart', event => {
    const item = tabElement(event.target);
    const row = item ? rows.get(item.dataset.tabId ?? '') : undefined;
    if (!row || !row.look?.draggable || !event.dataTransfer) { event.preventDefault(); return; }
    dragId = row.tab.id;
    event.dataTransfer.effectAllowed = 'move';
    // Use only our custom format so text fields cannot accept dragged tabs as text.
    event.dataTransfer.setData(DRAG_TYPE, row.tab.id);
    row.el.classList.add('is-dragging');
  });
  el.addEventListener('dragover', event => {
    if (!dragId) return;
    const item = tabElement(event.target);
    const row = dropRow(item);
    if (!row || !item) { clearOver(); return; }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (overEl !== item) { clearOver(); overEl = item; item.classList.add('is-drop-target'); }
  });
  el.addEventListener('drop', event => {
    if (!dragId) return;
    const row = dropRow(tabElement(event.target));
    const dragged = rows.get(dragId);
    event.preventDefault();
    if (row && dragged) {
      // Move to the target row's zero-based project position. Desktop enforces the pinned boundary.
      const at = row.tab.order ?? (row.look?.host ? remote : own).findIndex(other => other.id === row.tab.id);
      if (at >= 0) deps.move(dragged.tab, at);
    }
    endDrag();
  });
  el.addEventListener('dragend', endDrag);

  return { el, update, tabOf: item => rows.get((item as HTMLElement).dataset?.tabId ?? '')?.tab, visibleTabs: () => shown, groupMembers: sessionId => runs.get(sessionId) ?? [] };
}
