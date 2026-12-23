// Unified address suggestions extracted intact from the browser panel.
// Module-level cache, generation, timers, rendered suggestions, highlight and history results survive panel rerenders. The panel clears them via resetSuggest.
// The panel retains input, blur and pointerdown handlers and renderCleanups. Read current UI, editing and tabs only through readers supplied once via setSuggestDeps.
import type { PreviewCandidates, PreviewTab } from '../shared/contracts.js';
import type { PreviewHistorySuggestion } from '../shared/preview-tab.js';
import { addressAiLock } from './browser-address-lock.js';
import { previewBridge } from './browser-bridge.js';
import type { BookmarkStore } from './browser-library.js';
import { icon } from './icon-render.js';
import { node } from './util.js';
import { t } from '../shared/i18n/browser.js';

/** Panel UI subset used by suggestions. */
export interface SuggestUi {
  key: string;
  suggest: HTMLElement;
  address: HTMLInputElement;
  bookmarks: BookmarkStore;
}

/** Lazy panel readers and actions access current values. Read again after await. */
export interface SuggestDeps {
  /** Current panel UI or null without a panel. */
  panelUi: () => SuggestUi | null;
  /** Is the user editing the address? */
  isEditing: () => boolean;
  /** Is the panel missing or inactive (!current || !alive(current))? */
  panelGone: () => boolean;
  webRelay: () => boolean;
  relayTab: (tab: PreviewTab | undefined) => boolean;
  relayBlock: (tab?: PreviewTab) => string;
  newTabBlock: () => string;
  currentTab: () => PreviewTab | undefined;
  /** Tabs for the project key (tabsByKey.get). */
  tabsOf: (key: string) => PreviewTab[] | undefined;
  tabName: (tab: PreviewTab) => string;
  selectTabNow: (tab: PreviewTab) => void;
  submit: (text: string) => Promise<void>;
  schedule: () => void;
  paintEmpty: () => void;
  /** Key, folder and port for the pinned or focused browser target. */
  browserTarget: () => { key: string; folder: string; port?: number };
}

let suggestDeps: SuggestDeps | null = null;

export function setSuggestDeps(deps: SuggestDeps): void {
  suggestDeps = deps;
}

function dep(): SuggestDeps {
  if (!suggestDeps) throw new Error('suggest deps not set');
  return suggestDeps;
}

const panelUi = () => dep().panelUi();
const relayBlock = (tab?: PreviewTab) => dep().relayBlock(tab);
const newTabBlock = () => dep().newTabBlock();
const currentTab = () => dep().currentTab();
const tabName = (tab: PreviewTab) => dep().tabName(tab);
const selectTabNow = (tab: PreviewTab) => dep().selectTabNow(tab);
const submit = (text: string) => dep().submit(text);
const schedule = () => dep().schedule();
const paintEmpty = () => dep().paintEmpty();
const browserTarget = () => dep().browserTarget();
const bridge = () => previewBridge()!;

let candidates: PreviewCandidates = { detected: [], ports: [], recent: [] };
/** Whether local suggestions have loaded. History changes drop the cache and reset this flag. */
let candidatesLoaded = false;
/**
 * Increment the suggestion generation on input, blur, panel render, project change, visible tab change or history change.
 * Render history and local results only if generation, project, panel closure state and input all match.
 */
let candGen = 0;
/** Query once after 80ms of idle input. Cancel on blur, rerender or close. */
let suggestTimer: ReturnType<typeof setTimeout> | undefined;
const SUGGEST_DELAY_MS = 80;
/** Five per group and twelve overall. */
const SUGGEST_GROUP_MAX = 5;
const SUGGEST_TOTAL_MAX = 12;

export type SuggestKind = 'tab' | 'bookmark' | 'history' | 'local';
export interface SuggestItem { key: string; kind: SuggestKind; url: string; label: string; tab?: PreviewTab }
interface SuggestGroup { title: string; items: SuggestItem[] }
/** Rendered suggestions for Up and Down and the highlighted index. */
let suggestItems: SuggestItem[] = [];
let suggestIndex = -1;
/** After Escape or selection, prevent late results from reopening until typing or a new focus or arrow query. */
let suggestClosed = false;
/** Reuse the last history response only for matching generation, project and input. */
let suggestHistory: { gen: number; key: string; text: string; items: PreviewHistorySuggestion[] } | null = null;

/** Panel resetView discards in-flight results when the visible target tab changes. */
export function bumpSuggestGen(): void {
  candGen += 1;
}

/** Panel input increments the generation and resets dismissal on text change. */
export function suggestInputChanged(): void {
  candGen += 1;
  suggestClosed = false;
}

/** On blur, advance the generation to discard pending results, clear timer and history response, then collapse. */
export function suggestBlurred(): void {
  candGen += 1;
  clearSuggestTimer();
  suggestHistory = null;
  hideSuggest();
}

/** Panel refresh discards the previous project's local cache and history suggestions on project change. */
export function resetCandidates(): void {
  candidates = { detected: [], ports: [], recent: [] };
  candidatesLoaded = false;
  suggestHistory = null;
}

/** Rendered count for Up and Down. */
export function suggestItemCount(): number {
  return suggestItems.length;
}

/** Highlighted index for Up and Down. */
export function suggestActiveIndex(): number {
  return suggestIndex;
}

/** Highlighted suggestion for Enter, or undefined. */
export function suggestPicked(): SuggestItem | undefined {
  return suggestItems[suggestIndex];
}

export async function loadCandidates() {
  const target = browserTarget();
  if (!target.key) return;
  const gen = candGen;
  const text = typedText();
  try {
    const found = await bridge().candidates(target.key, target.folder, target.port ? [target.port] : undefined);
    // Accept only matching generation, project, panel closure state and input so stale responses cannot overwrite new suggestions.
    const live = panelUi();
    if (gen !== candGen || !live || live.key !== target.key || dep().panelGone() || typedText() !== text) return;
    candidates = found;
    candidatesLoaded = true;
  } catch { /* Ignore failures for optional suggestions. */ }
  if (panelUi()) {
    paintEmpty();
    if (isAddressFocused()) paintSuggest();
  }
}

/** Title and URL groups shared by the empty view and address list. Remove URLs already in earlier groups. */
export function candidateGroups(keep: (url: string) => boolean = () => true): [string, string[]][] {
  const seen = new Set<string>();
  const groups: [string, string[]][] = [[t('browser.panel.candDetected'), candidates.detected], [t('browser.panel.candPorts'), candidates.ports], [t('browser.panel.candRecent'), candidates.recent]];
  return groups.map(([label, urls]): [string, string[]] => [label, urls.filter(url => { if (seen.has(url) || !keep(url)) return false; seen.add(url); return true; })]).filter(([, urls]) => urls.length > 0);
}

/** Selection navigates the current tab or opens one when absent. Check both current relay and new tab locks. */
export const candidateBlock = (): string => relayBlock(currentTab()) || addressAiLock(currentTab()) || newTabBlock();

// Unified address suggestions.

const isAddressFocused = (): boolean => {
  const ui = panelUi();
  return Boolean(ui && ui.address.ownerDocument.activeElement === ui.address);
};

/** Treat the query as empty before editing on focus to show current local suggestions and recent bookmarks. */
const typedText = (): string => {
  const ui = panelUi();
  return ui && dep().isEditing() ? ui.address.value.trim().toLowerCase() : '';
};

export function clearSuggestTimer(): void {
  if (suggestTimer) { clearTimeout(suggestTimer); suggestTimer = undefined; }
}

/** On rerender, advance generation and clear timer, rendered suggestions and history response. */
export function resetSuggest(): void {
  candGen += 1;
  clearSuggestTimer();
  suggestItems = [];
  suggestIndex = -1;
  suggestHistory = null;
}

export function scheduleSuggest(): void {
  clearSuggestTimer();
  suggestTimer = setTimeout(() => { suggestTimer = undefined; askSuggest(); }, SUGGEST_DELAY_MS);
}

/** History requires historySuggest. Host tabs use the host library so the host must advertise support. */
function historySuggestible(): boolean {
  return Boolean(panelUi() && typeof previewBridge()?.historySuggest === 'function');
}

/** On dismissal, invalidate pending results by advancing generation, cancel the timer and prevent reopening until another query. */
export function closeSuggest(): void {
  candGen += 1;
  suggestClosed = true;
  clearSuggestTimer();
  suggestHistory = null;
  hideSuggest();
}

export function hideSuggest(): void {
  suggestIndex = -1;
  const ui = panelUi();
  if (!ui) return;
  ui.suggest.hidden = true;
  ui.address.setAttribute('aria-expanded', 'false');
  ui.address.removeAttribute('aria-activedescendant');
}

/**
 * Render in-memory groups (open tabs, bookmarks and cached local suggestions) immediately and repaint on history response.
 * Render history only for matching generation, project, panel closure state and input.
 */
export function askSuggest(fromFocus = false): void {
  const ui = panelUi();
  if (!ui || !isAddressFocused()) return;
  suggestClosed = false;
  const gen = candGen;
  const key = ui.key;
  const text = typedText();
  if (fromFocus || !candidatesLoaded) void loadCandidates();
  paintSuggest();
  if (!text || !historySuggestible()) return;
  void bridge().historySuggest!(key, text).then(items => {
    const live = panelUi();
    if (gen !== candGen || !live || live.key !== key || dep().panelGone() || typedText() !== text || !isAddressFocused()) return;
    suggestHistory = { gen, key, text, items };
    paintSuggest();
  }).catch(() => undefined);
}

/** History changes invalidate pending requests, remove visible history and recent URL rows and drop the local cache. */
export function historyChanged(): void {
  if (!panelUi()) return;
  candGen += 1;
  suggestHistory = null;
  candidates = { detected: [], ports: [], recent: [] };
  candidatesLoaded = false;
  if (isAddressFocused() && !suggestClosed) { paintSuggest(); scheduleSuggest(); }
  // Refill empty-view suggestions too since they share this cache.
  if (!currentTab()) { paintEmpty(); void loadCandidates(); }
}

/** Order open tabs, bookmarks, history, then local servers. Limit to five per group and twelve total. Keep exact URL matches only in the earliest group. */
function suggestGroups(typed: string): SuggestGroup[] {
  const ui = panelUi();
  if (!ui) return [];
  const groups: SuggestGroup[] = [];
  const seen = new Set<string>();
  let total = 0;
  const add = (title: string, source: Iterable<SuggestItem>): void => {
    if (total >= SUGGEST_TOTAL_MAX) return;
    const items: SuggestItem[] = [];
    for (const item of source) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      items.push(item);
      total += 1;
      if (items.length >= SUGGEST_GROUP_MAX || total >= SUGGEST_TOTAL_MAX) break;
    }
    if (items.length) groups.push({ title, items });
  };
  const match = (...texts: string[]): boolean => texts.some(text => text.toLowerCase().includes(typed));
  if (typed) {
    const shown = currentTab();
    add(t('browser.suggest.tab'), (dep().tabsOf(ui.key) ?? [])
      .filter(tab => tab.id !== shown?.id && tab.url && tab.url !== 'about:blank' && match(tab.title ?? '', tab.url))
      .map((tab): SuggestItem => ({ key: `tab:${tab.id}`, kind: 'tab', url: tab.url, label: tabName(tab), tab })));
  }
  if (ui.bookmarks.available()) {
    const marks = typed ? ui.bookmarks.list() : ui.bookmarks.recent(SUGGEST_GROUP_MAX);
    function* matchingBookmarks(): IterableIterator<SuggestItem> {
      for (const mark of marks) {
        if (seen.has(mark.url) || (typed && !match(mark.title, mark.url))) continue;
        yield { key: 'bookmark:' + mark.url, kind: 'bookmark', url: mark.url, label: mark.title || mark.url };
      }
    }
    add(t('browser.suggest.bookmark'), matchingBookmarks());
  }
  if (typed && suggestHistory && suggestHistory.gen === candGen && suggestHistory.key === ui.key && suggestHistory.text === typed) {
    add(t('browser.suggest.history'), suggestHistory.items.map((hit): SuggestItem => ({ key: `history:${hit.url}`, kind: 'history', url: hit.url, label: hit.title || hit.url })));
  }
  for (const [label, urls] of candidateGroups(url => !typed || (url.toLowerCase().includes(typed) && url.toLowerCase() !== typed))) {
    add(label, urls.map((url): SuggestItem => ({ key: `local:${url}`, kind: 'local', url, label: url })));
  }
  return groups;
}

/** Move the highlight and sync aria-activedescendant. Scroll into view only for keyboard movement. */
export function setSuggestIndex(index: number, scroll = false): void {
  const ui = panelUi();
  if (!ui) return;
  suggestIndex = index;
  const options = Array.from(ui.suggest.querySelectorAll<HTMLElement>('[role="option"]'));
  options.forEach((option, at) => {
    const on = at === index;
    option.classList.toggle('is-active', on);
    option.setAttribute('aria-selected', String(on));
  });
  const active = options[index];
  if (active) {
    ui.address.setAttribute('aria-activedescendant', active.id);
    if (scroll) active.scrollIntoView({ block: 'nearest' });
  } else ui.address.removeAttribute('aria-activedescendant');
}

function suggestOption(item: SuggestItem, index: number, group: string, block: string): HTMLElement {
  const option = node('div', 'browser-candidate browser-suggest-option');
  option.id = `browser-suggest-option-${index}`;
  option.setAttribute('role', 'option');
  option.setAttribute('aria-selected', 'false');
  option.setAttribute('aria-label', t('browser.suggest.optionAria', { group, name: item.kind === 'local' ? item.url : `${item.label} ${item.url}` }));
  if (item.kind === 'bookmark' || item.kind === 'history') {
    const mark = node('span', 'browser-suggest-icon');
    mark.innerHTML = icon(item.kind === 'bookmark' ? 'star-fill' : 'clock', 12);
    option.append(mark);
  }
  option.append(node('span', 'browser-suggest-label', item.label));
  if (item.kind !== 'local' && item.label !== item.url) option.append(node('span', 'browser-suggest-url', item.url));
  if (item.kind === 'tab') option.append(node('span', 'browser-suggest-hint', t('browser.suggest.switchTab')));
  option.title = item.url;
  // Switching tabs leaves URLs unchanged so locks do not apply.
  if (block && item.kind !== 'tab') {
    option.setAttribute('aria-disabled', 'true');
    option.classList.add('is-disabled');
    option.title = `${item.url}\n${block}`;
  }
  option.addEventListener('mousedown', event => event.preventDefault());
  option.addEventListener('mousemove', () => { if (suggestIndex !== index) setSuggestIndex(index); });
  option.addEventListener('click', () => chooseSuggest(item));
  return option;
}

/** Switch to an open tab or navigate to the selected URL, creating a tab if absent. */
export function chooseSuggest(item: SuggestItem): void {
  const ui = panelUi();
  if (!ui) return;
  closeSuggest();
  if (item.kind === 'tab' && item.tab) {
    const tab = item.tab;
    if ((dep().tabsOf(ui.key) ?? []).some(each => each.id === tab.id)) selectTabNow(tab);
    ui.address.blur();
    return;
  }
  if (candidateBlock()) return;
  ui.address.value = item.url;
  void submit(item.url);
  ui.address.blur();
}

export function paintSuggest(): void {
  const ui = panelUi();
  if (!ui) return;
  const kept = suggestItems[suggestIndex]?.key;
  const groups = suggestGroups(typedText());
  const block = candidateBlock();
  suggestItems = groups.flatMap(group => group.items);
  let index = 0;
  ui.suggest.replaceChildren(...groups.map(group => {
    const section = node('div', 'browser-candidates');
    section.setAttribute('role', 'group');
    section.setAttribute('aria-label', group.title);
    section.append(node('div', 'browser-candidates-title', group.title), ...group.items.map(item => suggestOption(item, index++, group.title, block)));
    return section;
  }));
  ui.suggest.hidden = suggestClosed || !isAddressFocused() || !suggestItems.length;
  ui.address.setAttribute('aria-expanded', String(!ui.suggest.hidden));
  // Preserve the highlighted suggestion across renders by matching its URL.
  setSuggestIndex(kept ? suggestItems.findIndex(item => item.key === kept) : -1);
  schedule();
}
