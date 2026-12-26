// Release notes by version.
// Handle sorting, update highlights, Settings > About history and the post-update changes card. Bundled renderer constants require no IPC or disk reads.
import { RELEASE_NOTE_KIND_ORDER, type ReleaseChanges, type ReleaseNoteItem, type ReleaseNoteKind, type ReleaseNotesVersion } from '../shared/release-notes.js';
import { uiLanguage } from '../shared/i18n/core.js';
import { t as spText } from '../shared/i18n/settings-panels.js';
import { t as commonText } from '../shared/i18n/common.js';
import { closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { showNews } from './panels/update-notice.js';
import { toast } from './modals.js';
import { app } from './state.js';
import { isWebClient } from './web-notify.js';
import { node } from './util.js';

/** scripts/build.mjs and build-web.mjs inject finalized releases newest first via esbuild define. Only this module reads the constant. */
declare const __LAIR_RELEASE_NOTES__: ReleaseNotesVersion[];
const knownVersions = (): readonly ReleaseNotesVersion[] => typeof __LAIR_RELEASE_NOTES__ === 'undefined' ? [] : __LAIR_RELEASE_NOTES__;

const KIND_KEY = {
  notice: 'settingsPanels.rn.kind.notice',
  new: 'settingsPanels.rn.kind.new',
  improved: 'settingsPanels.rn.kind.improved',
  fixed: 'settingsPanels.rn.kind.fixed',
} as const satisfies Record<ReleaseNoteKind, string>;

/** Initial highlight count in the update row */
const HIGHLIGHT_COUNT = 3;

// ---------------------------------------------------------------------------
// Sorting and text
// ---------------------------------------------------------------------------

/** Group by RELEASE_NOTE_KIND_ORDER and preserve stored order within groups. */
export function sortedReleaseItems(items: readonly ReleaseNoteItem[]): ReleaseNoteItem[] {
  return RELEASE_NOTE_KIND_ORDER.flatMap(kind => items.filter(item => item.kind === kind));
}

/** Prefer en for English and ko otherwise. Fall back to the other language if empty. */
function itemText(item: ReleaseNoteItem): string {
  const en = uiLanguage() === 'en';
  return ((en ? item.en : item.ko) || (en ? item.ko : item.en) || '').trim();
}

function sectionsOf(items: readonly ReleaseNoteItem[]): { kind: ReleaseNoteKind; items: ReleaseNoteItem[] }[] {
  return RELEASE_NOTE_KIND_ORDER.map(kind => ({ kind, items: items.filter(item => item.kind === kind) })).filter(section => section.items.length > 0);
}

/** Plain text for copying with one header line, category headings and '- ' items */
function plainText(entry: ReleaseNotesVersion): string {
  const lines = [entry.date ? `Lair ${entry.version} · ${entry.date}` : `Lair ${entry.version}`];
  for (const section of sectionsOf(entry.items)) {
    lines.push('', spText(KIND_KEY[section.kind]), ...section.items.map(item => `- ${itemText(item)}`));
  }
  return lines.join('\n');
}

/** Numeric x.y.z tuple or null for other formats */
function parseVersion(text: string | null | undefined): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Update row highlights
// ---------------------------------------------------------------------------

const changesOf = new WeakMap<HTMLElement, ReleaseChanges>();

/**
 * Below the row show the first three sorted items with category pills, one per line. Toggle overflow between Show all (N) and Collapse.
 * Hide without changes. Skip identical renders during two-second remote refreshes.
 */
export function renderChangesList(host: HTMLElement, changes: ReleaseChanges | undefined): void {
  const items = changes ? sortedReleaseItems(changes.items) : [];
  if (!changes || items.length === 0) {
    changesOf.delete(host);
    if (host.dataset.sig) { host.dataset.sig = ''; host.replaceChildren(); }
    if (!host.hidden) host.hidden = true;
    return;
  }
  changesOf.set(host, changes);
  const open = host.dataset.open === '1';
  const sig = `${changes.version}|${uiLanguage()}|${open ? 1 : 0}|${items.map(itemText).join('\n')}`;
  if (host.hidden) host.hidden = false;
  if (host.dataset.sig === sig) return;
  const refocus = host.contains(document.activeElement);
  host.dataset.sig = sig;
  const list = node('ul', 'rn-list');
  for (const item of open ? items : items.slice(0, HIGHLIGHT_COUNT)) {
    const row = node('li', 'rn-item');
    row.append(node('span', 'rn-kind', spText(KIND_KEY[item.kind])), node('span', 'rn-text lair-wrap upd-selectable', itemText(item)));
    list.append(row);
  }
  host.replaceChildren(list);
  if (items.length > HIGHLIGHT_COUNT) {
    const more = node('button', 'sv2-link rn-more', open ? spText('settingsPanels.rn.collapse') : spText('settingsPanels.rn.showAll', { n: items.length })) as HTMLButtonElement;
    more.type = 'button';
    more.setAttribute('aria-expanded', String(open));
    more.addEventListener('click', () => {
      host.dataset.open = host.dataset.open === '1' ? '0' : '1';
      renderChangesList(host, changesOf.get(host));
    });
    host.append(more);
    if (refocus) more.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------------------
// Settings > About switch text and update history
// ---------------------------------------------------------------------------

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
const setText = (target: HTMLElement | null, text: string) => { if (target && target.textContent !== text) target.textContent = text; };

/** Version tagged as current in the group header, supplied on every About render */
let aboutVersion: string | undefined;
/** Rendered history key (version and locale). Skip redraws on snapshots with matching keys. */
let historyKey = '';

/** Active timers resetting copied button labels. Clear all before removing release groups. */
const copyTimers = new Set<ReturnType<typeof setTimeout>>();
/** Map group elements to release data for direct context menu lookup without array scans. */
const entryOfGroup = new WeakMap<Element, ReleaseNotesVersion>();

function copyButton(entry: ReleaseNotesVersion): HTMLButtonElement {
  const button = node('button', 'btn sv2-btn is-small rn-copy', spText('settingsPanels.rn.copy')) as HTMLButtonElement;
  button.type = 'button';
  let timer: ReturnType<typeof setTimeout> | undefined;
  button.addEventListener('click', event => {
    // Prevent the button inside summary from also toggling expansion.
    event.preventDefault();
    event.stopPropagation();
    void window.lair.copyText(plainText(entry)).then(() => {
      // Skip timer creation if the group disappeared while copying.
      if (!button.isConnected) return;
      button.textContent = spText('settingsPanels.rn.copied');
      if (timer !== undefined) { clearTimeout(timer); copyTimers.delete(timer); }
      const mine = setTimeout(() => { copyTimers.delete(mine); button.textContent = spText('settingsPanels.rn.copy'); }, 1500);
      timer = mine;
      copyTimers.add(mine);
    }, () => toast(commonText('common.copyFailed'), 3500));
  });
  return button;
}

/** Clear rendered groups by closing their menus first, canceling copy timers and removing groups. */
function clearGroups(groups: HTMLElement): void {
  closeContextMenuIn(groups);
  for (const timer of copyTimers) clearTimeout(timer);
  copyTimers.clear();
  groups.replaceChildren();
}

function sectionNodes(items: readonly ReleaseNoteItem[]): HTMLElement[] {
  return sectionsOf(items).map(section => {
    const block = node('div', 'rn-section');
    block.append(node('div', 'rn-section-title', spText(KIND_KEY[section.kind])));
    const list = node('ul', 'rn-list');
    for (const item of section.items) list.append(node('li', 'rn-item', itemText(item)));
    block.append(list);
    return block;
  });
}

function makeGroup(entry: ReleaseNotesVersion, current: boolean): HTMLDetailsElement {
  const group = node('details', 'rn-group');
  group.dataset.version = entry.version;
  entryOfGroup.set(group, entry);
  const head = node('summary', 'rn-group-head');
  head.append(node('span', 'rn-ver', entry.version));
  if (entry.date) head.append(node('span', 'rn-date', entry.date));
  if (current) head.append(node('span', 'rn-now', spText('settingsPanels.rn.current')));
  head.append(copyButton(entry));
  const body = node('div', 'rn-body');
  group.append(head, body);
  // Render collapsed releases on expansion.
  const fill = () => { if (group.open && !body.firstChild) body.append(...sectionNodes(entry.items)); };
  group.addEventListener('toggle', fill);
  group.open = current;
  fill();
  return group;
}

/** Additional update history data from each update.ts render. host indicates a connected window displaying another computer's app. */
interface HistorySources {
  host: boolean;
  /** Known new version highlights (available.changes) and publication time */
  latest?: { changes: ReleaseChanges; publishedAt: string };
  /** Connected computer's current release entry, absent on older hosts */
  current?: ReleaseNotesVersion;
}
let sources: HistorySources = { host: false };

/** Called each update render. Redraw only for open history with changed releases per ensureHistory key. */
export function setReleaseHistorySources(next: HistorySources): void {
  sources = next;
  ensureHistory();
}

/** List newest first. In connected windows exclude bundled releases newer than displayed and prefer the host's current entry. Prepend discovered releases unless already listed. */
function historyEntries(version: string | undefined): readonly ReleaseNotesVersion[] {
  let list: readonly ReleaseNotesVersion[] = knownVersions();
  if (sources.host) {
    const now = parseVersion(version);
    if (now) list = list.filter(entry => { const at = parseVersion(entry.version); return !at || compareVersions(at, now) <= 0; });
    const current = sources.current;
    if (current && current.version === version) list = [current, ...list.filter(entry => entry.version !== current.version)];
  }
  const latest = sources.latest;
  if (latest && !list.some(entry => entry.version === latest.changes.version)) {
    const date = /^\d{4}-\d{2}-\d{2}/.exec(latest.publishedAt)?.[0] ?? '';
    list = [{ version: latest.changes.version, date, items: latest.changes.items }, ...list];
  }
  return list;
}

/** Lightweight redraw key fragment tracking changes to update data alone. */
function sourcesKey(): string {
  const { latest, current, host } = sources;
  return `${host ? 1 : 0}|${latest ? `${latest.changes.version}:${latest.publishedAt}:${latest.changes.items.map(item => `${item.kind}${item.ko}${item.en}`).join('\u0001')}` : ''}|${current ? `${current.version}:${current.items.length}` : ''}`;
}

/** Render groups only while history is open and redraw only for version, locale or list changes. Clear rendered groups when closed. */
function ensureHistory(): void {
  const details = byId<HTMLDetailsElement>('rn-history');
  const groups = byId('rn-groups');
  if (!details || !groups) return;
  const version = aboutVersion ?? (isWebClient() || window.lair.remote.mode === 'remote' ? undefined : window.lair.appInfo.version);
  if (!details.open) {
    if (historyKey) { clearGroups(groups); historyKey = ''; }
    return;
  }
  const key = `${version ?? ''}|${uiLanguage()}|${sourcesKey()}`;
  if (key === historyKey) return;
  historyKey = key;
  clearGroups(groups);
  // Initially build five recent releases. Append the rest on request for older versions.
  const all = historyEntries(version);
  const rest = all.slice(HISTORY_FIRST);
  groups.replaceChildren(...all.slice(0, HISTORY_FIRST).map(entry => makeGroup(entry, entry.version === version)));
  if (!rest.length) return;
  const older = node('button', 'sv2-link rn-more rn-older', spText('settingsPanels.rn.olderVersions', { n: rest.length })) as HTMLButtonElement;
  older.type = 'button';
  older.addEventListener('click', () => {
    older.replaceWith(...rest.map(entry => makeGroup(entry, entry.version === version)));
  });
  groups.append(older);
}

/** Initial release count for history */
const HISTORY_FIRST = 5;

/**
 * Called on About render. hidden hides history while settings hides the switch row. All callers currently pass false since connected windows match web.
 * version matches the current version on the first About row.
 */
export function renderReleaseNotesAbout(version: string | undefined, hidden: boolean): void {
  aboutVersion = version;
  setText(byId('rn-after-name'), spText('settingsPanels.rn.afterName'));
  // The switch name says enough, so its description slot stays empty.
  const afterDesc = byId('rn-after-desc');
  if (afterDesc && !afterDesc.hidden) afterDesc.hidden = true;
  byId('rn-after')?.setAttribute('aria-label', spText('settingsPanels.rn.afterName'));
  setText(byId('rn-history-summary'), spText('settingsPanels.rn.history'));
  const row = byId('rn-row-history');
  if (row && row.hidden !== hidden) row.hidden = hidden;
  if (hidden) { const groups = byId('rn-groups'); if (groups && historyKey) { clearGroups(groups); historyKey = ''; } return; }
  ensureHistory();
}

/** app.ts supplies the Settings > About opener to avoid cyclic settings imports. */
let openAbout: () => void = () => undefined;

/** Open Settings > About and expand update history from the changes card's full history action. */
function openHistory(): void {
  const details = byId<HTMLDetailsElement>('rn-history');
  if (details) details.open = true;
  openAbout();
}

function copyText(text: string): void {
  void window.lair.copyText(text).then(() => toast(commonText('common.copied'), 2000), () => toast(commonText('common.copyFailed'), 3500));
}

/** Install once for history toggle rendering and a shared group header context menu with one copy-release action. */
export function wireReleaseNotes(): void {
  byId('rn-history')?.addEventListener('toggle', ensureHistory);
  // Read only bundled release constants already in memory without IPC or disk access.
  registerContextMenu({
    selector: '.rn-group-head',
    longPress: true,
    build: head => {
      const group = head.closest('.rn-group');
      const entry = group ? entryOfGroup.get(group) : undefined;
      return entry ? [[{ label: spText('settingsPanels.rn.copyVersion'), icon: 'copy', run: () => copyText(plainText(entry)) }]] : null;
    },
  });
}

// ---------------------------------------------------------------------------
// Post-update changes card
// ---------------------------------------------------------------------------

let cardStarted = false;
let closeCard: (() => void) | null = null;

function markSeen(version: string): void {
  window.lair.request({ kind: 'release-notes-seen', version }).then(() => undefined, reason => console.warn('본 버전 기록에 실패했어', reason));
}

function showCard(entry: ReleaseNotesVersion): void {
  closeCard?.();
  const title = spText('settingsPanels.rn.cardTitle', { version: entry.version });
  const card = node('div', 'rn-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', title);
  const body = node('div', 'rn-card-body');
  body.append(...sectionNodes(entry.items));
  const full = node('button', 'btn sv2-btn', spText('settingsPanels.rn.viewAll')) as HTMLButtonElement;
  const close = node('button', 'btn sv2-btn is-primary', spText('settingsPanels.rn.close')) as HTMLButtonElement;
  full.type = 'button';
  close.type = 'button';
  card.append(node('div', 'rn-card-title', title), node('div', 'rn-card-meta', spText('settingsPanels.rn.cardMeta', { date: entry.date })), body, node('div', 'rn-card-foot'));
  card.lastElementChild!.append(full, close);
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); } };
  const onPointer = (event: Event) => { if (event.target instanceof Node && !card.contains(event.target)) dismiss(); };
  function dismiss(): void {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onPointer, true);
    card.remove();
    closeCard = null;
    if (previous?.isConnected && (document.activeElement === document.body || !document.activeElement)) previous.focus({ preventScroll: true });
  }
  closeCard = dismiss;
  close.addEventListener('click', dismiss);
  full.addEventListener('click', () => { dismiss(); openHistory(); });
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onPointer, true);
  document.body.append(card);
  close.focus({ preventScroll: true });
}

/** Resolve when eligibility is determined or this window is excluded. True if the what's new notice appeared. */
let settleCardVerdict: (shown: boolean) => void = () => undefined;
const cardVerdict = new Promise<boolean>(resolve => { settleCardVerdict = resolve; });

/** True when the what's new notice appeared */
function decideCard(): boolean {
  const view = app.snapshot?.releaseNotes;
  if (!view) return false;
  const version = window.lair.appInfo.version;
  const now = parseVersion(version);
  if (!now) return false;
  if (view.seen === '') { markSeen(version); return false; }
  if (!view.showAfterUpdate) { if (view.seen !== version) markSeen(version); return false; }
  if (view.seen === version) return false;
  const seen = parseVersion(view.seen);
  // On rollback below the recorded version, update the record without a card.
  if (seen && compareVersions(seen, now) > 0) { markSeen(version); return false; }
  const entry = knownVersions().find(item => item.version === version);
  if (!entry) { markSeen(version); return false; }
  showNews(version, () => showCard(entry));
  // Record immediately on display to prevent repeats after reload or window recreation.
  markSeen(version);
  return true;
}

/**
 * Determine whether the what's new notice replaces desktop's first-launch update success notification (app.ts onBackendError, update-updated).
 * Await the card decision. True suppresses the notification and false shows it. Web and remote host windows immediately skip the card.
 * Resolve on decision or default to showing after 30 seconds. Clear the timer either way.
 */
export async function holdUpdatedNotice(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 30_000); });
  try { return await Promise.race([cardVerdict, limit]); } finally { clearTimeout(timer); }
}

/**
 * Called once by app.ts after startup. Decide after the first snapshot arrives and the startup overlay clears.
 * Include only local desktop windows. Exclude web workspaces and windows viewing other computers.
 */
export function startReleaseNotesCard(openAboutPage: () => void): void {
  if (cardStarted) return;
  cardStarted = true;
  openAbout = openAboutPage;
  if (isWebClient() || window.lair.remote.mode === 'remote') { settleCardVerdict(false); return; }
  const deadline = Date.now() + 25_000;
  const wait = () => {
    if (document.getElementById('boot-veil') && Date.now() < deadline) { setTimeout(wait, 150); return; }
    settleCardVerdict(decideCard());
  };
  wait();
}
