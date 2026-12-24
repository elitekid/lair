// Bottom status bar. At left place engine quota chips, remote access and running tasks in order.
// Show current conversation context at right. All cells are buttons. Chips and running tasks open upward popovers.
// Read existing snapshots, check-limits requests and remote access notifications without backend or contract changes.
import { uiLanguage } from '../shared/i18n/core.js';
import { ENGINE_IDS, ENGINE_LABELS, type EngineAccountView, type EngineId, type EngineInfo, type LimitWindow, type SessionSummary } from '../shared/contracts.js';
import { engineIdOf } from './engine-label.js';
import { isEngineOn, managedDefaultAccount } from '../logic/engines.js';
import { webOpenUrl, type RemoteHostAction, type RemoteStatus } from '../remote/shared.js';
import { listenFailed, reachableWebOrigins } from '../remote/reachable.js';
import { engineBrand } from './brand.js';
import { closeContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { renderDelegationSummary } from './delegation.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { icon } from './icon-render.js';
import { creditsAvailable } from '../logic/limit-now.js';
import { creditNotes, limitLevel, limitNotes, limitsHead, limitsPending, limitsRequesting, olderNote, passed, percentLabel, refreshLimits, sortedWindows, subscription, topWindow, whenLabel, windowLabel, windowStale, windowText } from './limits-view.js';
import { confirmDialog, toast } from './modals.js';
import { accountProbe, resetCreditBusy, resetCreditOffered, resetCreditsLabel, useResetCredit } from './reset-credit.js';
import { openSettings } from './settings-view.js';
import { tokenLabel } from './panels.js';
import type { AutoCompactOver } from '../shared/requests/auto-compact.js';
import { autoCompactOverOf, compactOverText, effectiveAutoCompact, exactTokens, sessionCompactRange } from './auto-compact-settings.js';
import { app, focusedPane, onStateAccepted, paneSession, refreshAllAndWait, revealSession } from './state.js';
import { createBusyGroup, SLOW_CHECK_DELAY } from './busy.js';
import { t as engineText } from '../shared/i18n/engines.js';
import { escapeHtml, messageOf, node } from './util.js';
import { guestConnected, onInputOpenChange } from './view-only.js';
import { uiZoomPercent, uiZoomUsable, zoomPopChange, zoomPopClick, zoomPopHtml } from './ui-zoom.js';
import { remoteEnableNotice, remoteListenFailures, remoteProblemText } from './remote-status-text.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { t as miscText } from '../shared/i18n/work-misc.js';
import { t as remoteText } from '../shared/i18n/remote.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { openConnectNew, remoteMenuOpen, wireRemoteQuick } from './remote-quick.js';
import { wireRemoteSwitcher } from './remote-switcher.js';
import { wireDesktopSendToComputer } from './send-to-computer.js';
import { currentSetId, currentSetName, isManualSet, onSetsChange, setCount } from './pane-sets.js';
import { setModeLabel, toggleOverview } from './pane-sets-overview.js';
import { resourcesCellView } from './resources-cell.js';
import { onResourcesChange, setPollMode } from './resources-poll.js';
import { mountResourcesPopover, type ResourcesPopoverHandle } from './resources-popover.js';

const STORAGE_KEY = 'lair-next.status-bar';
/** Show enabled known engines. Only signed-in ready engines open chips. Display unknown for unreadable quotas. */
const limitEngines = (): EngineId[] => ENGINE_IDS.filter(id => isEngineOn(id, app.snapshot?.engineEnabled));
const POLL_MS = 15 * 60_000;

// ---------------------------------------------------------------------------
// Persist this window's disabled bar setting and hidden cell list.
// ---------------------------------------------------------------------------
interface Prefs { off: boolean; hidden: string[] }
const cellOfEngine = (engine: EngineId) => `limit:${engine}`;

function loadPrefs(): Prefs {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Partial<Prefs>;
    return { off: value.off === true, hidden: Array.isArray(value.hidden) ? value.hidden.map(String) : [...DEFAULT_HIDDEN] };
  } catch { return { off: false, hidden: [...DEFAULT_HIDDEN] }; }
}
function savePrefs() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); } catch { /* On save failure apply only for this run. */ } }

/** Unsaved windows default to engine quotas and context. Reenable set name, running tasks and zoom via context menu. */
const DEFAULT_HIDDEN = ['set', 'running', 'zoom'];
let prefs: Prefs = { off: false, hidden: [...DEFAULT_HIDDEN] };
let wired = false;
let bar: HTMLElement | null = null;
let leftEl: HTMLElement | null = null;
let rightEl: HTMLElement | null = null;

const shown = (id: string) => !prefs.hidden.includes(id);
/** Individually toggle CPU, memory, GPU and disk via res-cpu, res-memory, res-gpu and res-disk. */
const resourcesOn = (): boolean => shown('resources') && (shown('res-cpu') || shown('res-memory') || shown('res-gpu') || shown('res-disk'));
const resourceParts = () => ({ cpu: shown('res-cpu'), memory: shown('res-memory'), gpu: shown('res-gpu'), disk: shown('res-disk') });
const infoOf = (engine: EngineId): EngineInfo | undefined => app.snapshot?.engines?.[engine];
const eligible = (info: EngineInfo | undefined): info is EngineInfo => Boolean(info?.available && info.state !== 'checking' && subscription(info));
/** Extra accounts cannot query quotas while signing in, signed out or checking. */
const accountReady = (view: EngineAccountView) => view.available && view.state !== 'checking' && view.state !== 'login-required' && (!view.login || view.login.state === 'failed');
/** Open chips, details and menus for a ready default account or ready extra account even with a signed-out or API key default. */
const chipEligible = (info: EngineInfo | undefined): info is EngineInfo => Boolean(info && (eligible(info) || ((info as EngineInfo).accounts ?? []).some(accountReady)));

// ---------------------------------------------------------------------------
// Avoid current status claims while disconnected. Resume normal display only on a fresh snapshot after reconnection.
// ---------------------------------------------------------------------------
let degraded = false;
let droppedSnapshot: unknown = null;

function isLive(): boolean {
  const connected = !app.backendUnavailable && !document.documentElement.classList.contains('lair-web-offline') && guestConnected();
  if (!connected) {
    if (!degraded) { degraded = true; droppedSnapshot = app.snapshot; }
    return false;
  }
  if (degraded && app.snapshot !== droppedSnapshot) degraded = false;
  return !degraded;
}

// ---------------------------------------------------------------------------
// Cell data
// ---------------------------------------------------------------------------
interface Cell {
  id: string;
  /** Key visible values excluding compression level. Leave DOM untouched for identical keys. */
  key: string;
  className: string;
  html: (level: number) => string;
  title: string;
  /** Screen reader text defaults to title. */
  aria?: string;
  popup?: boolean;
  /** Width key based on text length and display level. Refit only on changes. Fall back to key when absent. */
  fitKey?: string;
  click: () => void;
}

const remaining = (iso: string) => {
  const minutes = Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / 60_000));
  const hours = Math.floor(minutes / 60);
  // Use days and hours from 24 hours onward, omitting zero hours (5 days or 5 days 19 hours).
  if (hours >= 24) return hours % 24 ? panesText('panes.time.dh', { d: Math.floor(hours / 24), h: hours % 24 }) : panesText('panes.time.d', { d: Math.floor(hours / 24) });
  return hours ? (minutes % 60 ? panesText('panes.time.hm', { h: hours, m: minutes % 60 }) : panesText('panes.time.h', { h: hours })) : panesText('panes.time.m', { m: minutes });
};

/** Short chip name. For five-hour windows show time until reset or five hours if unknown. */
function shortName(window: LimitWindow): string {
  if (window.label) return wireLocal(window.labelI18n, window.label);
  const minutes = window.minutes;
  if (minutes === 300 || window.id === 'five_hour') return window.resetsAt && !passed(window) ? remaining(window.resetsAt) : panesText('panes.time.h', { h: 5 });
  if (minutes === 10080 || window.id === 'seven_day') return panesText('panes.limit.weekly');
  if (minutes === 1440) return panesText('panes.limit.daily');
  if (minutes && minutes % 1440 === 0) return panesText('panes.time.d', { d: minutes / 1440 });
  if (minutes && minutes % 60 === 0) return panesText('panes.time.h', { h: minutes / 60 });
  return minutes ? panesText('panes.time.m', { m: minutes }) : panesText('panes.limit.noPeriod');
}

interface WinView { name: string; pct: number | null; level: 'ok' | 'warn' | 'danger'; stale: boolean }
/** One account cell per multi-account chip. Without win show short code text. failed marks a failed refresh with previous data using an exclamation mark. */
interface AcctView { name: string; code: '' | 'login' | 'needLogin' | 'checking' | 'failed' | 'noValue'; win: WinView | null; failed: boolean; credit?: string }
interface ChipView { engine: EngineId; credit: string; windows: WinView[]; accts: AcctView[]; empty: '' | 'checking' | 'failed' | 'unknown' | 'extra'; extra: number; limited: boolean; old: boolean; failed: boolean; worst: 'ok' | 'warn' | 'danger'; title: string; aria: string }

const hasAccounts = (info: EngineInfo) => Boolean(info.accounts?.length);
/** Use the engine login alias or short or long default account label. */
const loginName = (engine: EngineId, fallbackKey: 'panes.limit.defaultShort' | 'panes.limit.popDefault') =>
  app.snapshot?.engineLogins?.[engine]?.name?.trim() || panesText(fallbackKey);
const loginAlias = (engine: EngineId) => app.snapshot?.engineLogins?.[engine]?.name?.trim() || '';
const detailTitle = (engine: EngineId, info: EngineInfo) =>
  hasAccounts(info) ? (loginAlias(engine) ? panesText('panes.limit.titleLogin', { engine: ENGINE_LABELS[engine], name: loginAlias(engine) }) : panesText('panes.limit.titleDefault', { engine: ENGINE_LABELS[engine] })) : panesText('panes.limit.name', { engine: ENGINE_LABELS[engine] });
/** Display text for missing chip value codes. */
const emptyLabel = (empty: ChipView['empty']) => empty ? panesText(`panes.limit.empty.${empty}`) : '';
const timeOrUnknown = (iso: string | undefined) => iso ? whenLabel(iso) : panesText('panes.limit.timeUnknown');

/** Extra account line shows name and highest window usage percentage or checking, login required or failed with timestamped previous data. */
function accountLine(view: EngineAccountView, live: boolean): string {
  // Show credit balance only in details. Mark quota plus credits since usage incurs charges.
  const base = accountLineBase(view, live);
  return view.state === 'usage-limit' && creditsAvailable(view.limits) ? `${base} · ${panesText('panes.limit.creditInUse')}` : base;
}

function accountLineBase(view: EngineAccountView, live: boolean): string {
  if (view.login && view.login.state !== 'failed') return panesText('panes.limit.acctLogin', { name: view.name });
  if (view.state === 'login-required' || !view.available) return panesText('panes.limit.acctNeedLogin', { name: view.name });
  const limits = view.limits;
  const top = topWindow(limits);
  const old = top && (!live || windowStale(top)) ? panesText('panes.limit.oldParen', { when: whenLabel(top.checkedAt) }) : '';
  if (limits?.checking && !top) return panesText('panes.limit.acctChecking', { name: view.name });
  if (limits?.error) return top ? panesText('panes.limit.acctRecheckFailed', { name: view.name, pct: percentLabel(top.usedPercent), when: timeOrUnknown(limits.checkedAt) }) : panesText('panes.limit.acctCheckFailed', { name: view.name, error: wireLocal(limits.errorI18n, limits.error) });
  if (top) return `${view.name} · ${windowLabel(top)} ${percentLabel(top.usedPercent)}${old}${limits?.checking ? ` · ${panesText('panes.limit.checkingShort')}` : ''}`;
  return limits?.windows.length ? panesText('panes.limit.acctReset', { name: view.name }) : panesText('panes.limit.acctNoValue', { name: view.name });
}

/** Show one highest-usage window per extra account as in accountLine, or a short status code without data. */
function acctView(view: EngineAccountView, live: boolean): AcctView {
  const name = view.name;
  if (view.login && view.login.state !== 'failed') return { name, code: 'login', win: null, failed: false };
  if (view.state === 'login-required' || !view.available) return { name, code: 'needLogin', win: null, failed: false };
  const limits = view.limits;
  const credit = view.state === 'usage-limit' && creditsAvailable(limits) ? panesText('panes.limit.creditInUse') : '';
  const top = topWindow(limits);
  if (top) return { name, code: '', win: { name: shortName(top), pct: top.usedPercent, level: limitLevel(top.usedPercent), stale: !live || windowStale(top) || Boolean(limits?.error) }, failed: Boolean(limits?.error), credit };
  if (limits?.checking) return { name, code: 'checking', win: null, failed: false, credit };
  if (limits?.error) return { name, code: 'failed', win: null, failed: false, credit };
  if (limits?.windows.length) return { name, code: '', win: { name: '', pct: null, level: 'ok', stale: false }, failed: false, credit };
  return { name, code: 'noValue', win: null, failed: false, credit };
}

function chipView(engine: EngineId, info: EngineInfo, live: boolean): ChipView {
  const label = ENGINE_LABELS[engine];
  const base = eligible(info);
  const limits = base ? info.limits : undefined;
  const sorted = limits ? sortedWindows(limits) : [];
  // For engines like agy reporting only model groups, pick the highest usage unexpired group per period as in topWindow to avoid false unknowns.
  const used = (window: LimitWindow) => passed(window) ? -1 : window.usedPercent;
  const windows = sorted.some(window => !window.scope) ? sorted.filter(window => !window.scope)
    : sorted.filter((window, index) => !sorted.some((other, at) => other.id === window.id && (used(other) > used(window) || (used(other) === used(window) && at < index))));
  const accounts = info.accounts ?? [];
  const views: WinView[] = windows.map(window => {
    const gone = passed(window);
    return { name: gone ? '' : shortName(window), pct: gone ? null : window.usedPercent, level: gone ? 'ok' : limitLevel(window.usedPercent), stale: !live || windowStale(window) };
  });
  const empty: ChipView['empty'] = views.length ? '' : !base ? 'extra' : limits?.checking ? 'checking' : limits?.error ? 'failed' : 'unknown';
  const limited = info.state === 'usage-limit';
  // Without engine login, if new chats use a signed-in Lair account show only that account to avoid a spurious default login prompt.
  const managed = Boolean(managedDefaultAccount(info, app.snapshot?.newChatDefault.accounts?.[engine]));
  const lines: string[] = [];
  if (limited) lines.push(info.limitResetsAt ? panesText('panes.limit.limitedUntil', { when: whenLabel(info.limitResetsAt) }) : panesText('panes.limit.limited'));
  if (!live) lines.push(panesText('panes.limit.stale'));
  lines.push(managed ? panesText('panes.limit.name', { engine: label }) : detailTitle(engine, info));
  if (!base && !managed) lines.push(panesText('panes.limit.noBase'));
  windows.forEach((window, index) => lines.push(windowText(window, label) + (views[index].stale ? ` · ${panesText('panes.limit.receivedAt', { when: whenLabel(window.checkedAt) })}` : '')));
  if (limits?.error) lines.push(windows.length ? panesText('panes.limit.recheckFailedLast', { error: wireLocal(limits.errorI18n, limits.error), when: timeOrUnknown(limits.checkedAt) }) : panesText('panes.limit.checkFailed', { error: wireLocal(limits.errorI18n, limits.error) }));
  else if (empty === 'checking') lines.push(panesText('panes.limit.checkingNow'));
  else if (empty === 'unknown') lines.push(panesText('panes.limit.notReported', { engine: label }));
  const credit = limited && creditsAvailable(limits) ? panesText('panes.limit.creditInUse') : '';
  if (credit) lines.push(credit);
  lines.push(...accounts.map(view => accountLine(view, live)));
  const topView = [...views].filter(view => view.pct !== null).sort((a, b) => b.pct! - a.pct!)[0];
  // Share severity across mark color, exclamation and ARIA. Danger at limit or 100% and above, caution on query failure even with old data or at 80% and above, otherwise engine color.
  const topDefault = topView ?? views[0];
  const baseFailed = Boolean(windows.length && limits?.error);
  // Connected API key, custom endpoint and local accounts lack subscription quotas. Omit empty chip cells and show only in popovers and tooltips.
  const limitAccounts = accounts.filter(view => !view.provider && !view.providerInvalid);
  const accts: AcctView[] = limitAccounts.length ? [
    ...(managed ? [] : [<AcctView>{ name: loginName(engine, 'panes.limit.defaultShort'), win: topDefault ?? null, failed: baseFailed,
      code: topDefault ? '' : empty === 'checking' ? 'checking' : empty === 'failed' ? 'failed' : empty === 'extra' && info.account?.kind !== 'api-key' && info.account?.kind !== 'bedrock' ? 'needLogin' : 'noValue', credit }]),
    ...limitAccounts.map(view => acctView(view, live))] : [];
  const levels = [...views.map(view => view.level), ...accts.flatMap(acct => acct.win ? [acct.win.level] : [])];
  // Extra account fetch failures also count as caution with or without old values.
  const acctFailed = accts.some(acct => acct.failed || acct.code === 'failed');
  const worst: 'ok' | 'warn' | 'danger' = limited || levels.includes('danger') ? 'danger'
    : limits?.error || acctFailed || levels.includes('warn') ? 'warn' : 'ok';
  const risk = worst === 'danger' ? panesText('panes.limit.riskDanger') : worst === 'warn' ? panesText('panes.limit.riskWarn') : '';
  const alias = loginAlias(engine);
  const aria = [panesText('panes.limit.name', { engine: label }), topView ? (accounts.length ? (alias ? panesText('panes.limit.ariaLogin', { name: alias, pct: percentLabel(topView.pct!) }) : panesText('panes.limit.ariaDefault', { pct: percentLabel(topView.pct!) })) : percentLabel(topView.pct!)) : empty === 'extra' && !managed ? (alias ? panesText('panes.limit.ariaNoLogin', { name: alias }) : panesText('panes.limit.ariaNoDefault')) : emptyLabel(empty),
    risk, credit, accounts.length ? panesText('panes.limit.ariaExtra', { n: accounts.length }) : '', panesText('panes.limit.ariaPress')].filter(Boolean).join(', ');
  return { engine, credit, windows: views, accts, empty, extra: accounts.length, limited, old: views.some(view => view.stale), failed: baseFailed || acctFailed, worst, title: lines.join('\n'), aria };
}

/** Short account cell status without data. */
const acctCodeLabel = (code: AcctView['code']) => code === 'checking' ? panesText('panes.limit.empty.checking') : code === 'failed' ? panesText('panes.limit.empty.failed')
  : panesText(`panes.limit.acctShort.${code === 'login' ? 'login' : code === 'needLogin' ? 'needLogin' : 'noValue'}`);

/** Keep one cell per account. Level 0 shows name, bar, percentage and window. Level 1 drops bar. Level 2 keeps short name and percentage. Level 3 keeps only mark plus exclamation for danger or failure.
 *  Color only account bars and percentages for warnings. Show query failure exclamations per cell. Never combine accounts' values or periods. */
function acctChipHtml(view: ChipView, level: number, mark: string, bang: string): string {
  // Keep paid credit usage indicators alongside account names even in reduced layouts and without values.
  if (level >= 3) {
    const credits = view.accts.filter(acct => acct.credit)
      .map(acct => `<span class="status-chip-acct"><span class="status-chip-acct-name is-short">${escapeHtml(acct.name)}</span><span class="status-text is-warn">${escapeHtml(acct.credit)}</span></span>`)
      .join('');
    return `${mark}${credits}${view.failed || view.worst !== 'ok' ? bang : ''}`;
  }
  // Apply limit backgrounds only to affected default cells so other accounts appear available.
  const cells = view.accts.map((acct, index) => {
    const win = acct.win;
    const limited = index === 0 && view.limited ? ' is-limited' : '';
    const label = `<span class="status-chip-acct-name${level >= 2 ? ' is-short' : ''}">${escapeHtml(acct.name)}</span>`;
    if (!win) return `<span class="status-chip-acct${limited}">${label}<span class="status-text${acct.code === 'failed' ? ' is-warn' : ''}">${escapeHtml(acctCodeLabel(acct.code))}</span>${acct.credit ? `<span class="status-text is-warn">${escapeHtml(acct.credit)}</span>` : ''}</span>`;
    const pct = win.pct === null ? `<span class="status-pct">${escapeHtml(panesText('panes.limit.reset'))}</span>` : `<span class="status-pct is-${win.level}">${percentLabel(win.pct)}</span>`;
    const meter = level >= 1 ? '' : `<span class="status-meter is-${win.level}" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, win.pct ?? 0))}%"></i></span>`;
    const name = level >= 2 || !win.name ? '' : `<span class="status-name">${escapeHtml(win.name)}</span>`;
    const credit = acct.credit ? `<span class="status-text is-warn">${escapeHtml(acct.credit)}</span>` : '';
    return `<span class="status-chip-acct${win.stale ? ' is-stale' : ''}${limited}">${label}<span class="status-win">${meter}${pct}${name}</span>${credit}${acct.failed ? bang : ''}</span>`;
  }).join('');
  return `${mark}${cells}`;
}

function chipHtml(view: ChipView, level: number): string {
  const brand = engineBrand(view.engine, 12);
  // Always use engine color for marks. Reserve warning colors for bars, percentages and exclamations. Signal danger with an exclamation at mark-only level.
  const markLevel = view.worst;
  const mark = `<span class="status-mark engine-${view.engine}">${brand}</span>`;
  const bang = '<span class="status-bang" aria-hidden="true">!</span>';
  const plus = view.extra && level < 3 ? `<span class="status-plus" aria-hidden="true">+${view.extra}</span>` : '';
  // Retain paid credit usage indicators even at reduced levels and without data.
  const credit = view.credit ? `<span class="status-text is-warn">${escapeHtml(view.credit)}</span>` : '';
  if (view.accts.length) return acctChipHtml(view, level, mark, bang);
  // At level 3 even empty chips retain only the mark, using caution color for failed checks.
  if (view.empty) return level >= 3 ? `${mark}${credit}${markLevel !== 'ok' ? bang : ''}` : `${mark}<span class="status-text${view.empty === 'failed' ? ' is-warn' : ''}">${escapeHtml(emptyLabel(view.empty))}</span>${credit}${plus}`;
  if (level >= 3) return `${mark}${credit}${view.failed || markLevel !== 'ok' ? bang : ''}`;
  let shownWindows = view.windows;
  if (level >= 1) {
    const top = [...view.windows].filter(item => item.pct !== null).sort((a, b) => b.pct! - a.pct!)[0] ?? view.windows[0];
    shownWindows = top ? [top] : [];
  }
  const parts = shownWindows.map(window => {
    const pct = window.pct === null ? `<span class="status-pct">${escapeHtml(panesText('panes.limit.reset'))}</span>` : `<span class="status-pct is-${window.level}">${percentLabel(window.pct)}</span>`;
    const meter = level >= 2 ? '' : `<span class="status-meter is-${window.level}" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, window.pct ?? 0))}%"></i></span>`;
    const name = level >= 2 || !window.name ? '' : `<span class="status-name">${escapeHtml(window.name)}</span>`;
    return `<span class="status-win${window.stale ? ' is-stale' : ''}">${meter}${pct}${name}</span>`;
  }).join('');
  return `${mark}${parts}${credit}${view.old && level < 2 ? `<span class="status-old">${escapeHtml(panesText('panes.limit.oldChip'))}</span>` : ''}${view.failed ? bang : ''}${plus}`;
}

/** Count running conversations only once each. */
interface RunningRow { id: string; title: string; engine: EngineId; text: string; at: string }

function baseStatus(item: SessionSummary): string {
  if (item.status === 'stopping') return panesText('panes.run.stopping');
  if (item.summarizing) return panesText('panes.run.summarizing');
  if (item.compacting) return panesText('panes.run.compacting');
  if (item.status === 'running') return panesText('panes.run.replying');
  if (item.status === 'waiting-approval') return item.asking ? panesText('panes.run.asking') : panesText('panes.run.approval');
  return '';
}

let rowsMemo: { snapshot: unknown; rows: RunningRow[] } | null = null;

/** Recount only when the entire snapshot changes. Each received snapshot is a new object. */
function runningRows(): RunningRow[] {
  if (rowsMemo && rowsMemo.snapshot === app.snapshot) return rowsMemo.rows;
  const rows = computeRunningRows();
  rowsMemo = { snapshot: app.snapshot, rows };
  return rows;
}

function computeRunningRows(): RunningRow[] {
  const rows: RunningRow[] = [];
  for (const item of app.snapshot?.sessions ?? []) {
    const delegating = item.delegating ?? 0;
    const active = item.status === 'running' || item.status === 'stopping' || item.compacting || item.summarizing || delegating > 0;
    if (!active) continue;
    const commands = item.delegatingCommands ?? 0;
    const text = [baseStatus(item), delegating ? panesText('panes.run.delegating', { n: delegating, commands }) : '', item.queued ? panesText('panes.run.queued', { n: item.queued }) : ''].filter(Boolean).join(' · ');
    rows.push({ id: item.id, title: item.temporary ? panesText('panes.run.temporary') : item.title, engine: engineIdOf(item.engine), text, at: item.updatedAt });
  }
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** Use only context data reported by completed turns in the focused conversation. Never estimate. */
interface ContextView {
  tokens: number; max: number; limit: number | null;
  /** The engine's own compaction point when known. */
  engineDefault: number | undefined;
  /** Chosen threshold the current model does not accept. */
  over: AutoCompactOver | undefined;
  /** At or above the chosen threshold, false for the engine default. */
  warn: boolean;
  /** Close to what the model accepts. */
  danger: boolean;
  title: string;
  sessionId: string;
  /** Disable popover buttons while this conversation runs, compacts or summarizes. */
  running: boolean;
  /** Show compaction only for supporting engines and non-temporary conversations. */
  canCompact: boolean;
  next: string;
  stale: boolean;
}

function contextView(live: boolean): ContextView | null {
  const pane = focusedPane();
  if (!pane || pane.terminal) return null;
  const session = paneSession(pane);
  if (!session) return null;
  const turns = session.turns ?? [];
  let at = turns.length - 1;
  while (at >= 0 && !turns[at].context) at -= 1;
  if (at < 0) return null;
  const turn = turns[at];
  const { tokens, max } = turn.context!;
  if (!(max > 0) || !Number.isFinite(tokens)) return null;
  // After handoff the new engine's context remains unknown until the next turn finishes.
  const ran = turn.execution?.engine;
  if (ran && ran !== engineIdOf(session.engine)) return null;
  // If subsequent compaction or a fresh start (summary with restart) is running or complete, reduced size remains unknown. Preserve values on failure or stop.
  // Skip summaries without restart used in engine handoffs since they do not shrink context.
  const reduced = (session.compactions ?? []).some(item => {
    if ((item.kind === 'summary' && item.restart === undefined) || (item.status !== 'running' && item.status !== 'completed')) return false;
    if (!item.afterTurnId) return false;
    return item.afterTurnId === turn.id || turns.findIndex(entry => entry.id === item.afterTurnId) > at;
  });
  if (reduced) return null;
  // Prefer conversation effectiveAutoCompactTokens. Null is the engine default without fallback. Only missing values use global settings, mapping older host ratios via table.
  const limit = effectiveAutoCompact(session);
  const warn = limit !== null && tokens >= limit;
  // The model's highest usable threshold marks the danger zone. Without one below the window use the last tenth of the window.
  const range = sessionCompactRange(session), over = autoCompactOverOf(session);
  const danger = tokens >= (range && range.max < max ? range.max : max * 0.9);
  const engine = engineIdOf(session.engine);
  const head = panesText('panes.context.head', { used: tokenLabel(tokens), max: tokenLabel(max) });
  const tail = limit === null
    ? (over?.max ? panesText('panes.context.autoTooHigh', { limit: exactTokens(over.tokens), max: exactTokens(over.max) })
      : over ? panesText('panes.context.autoUnsent', { limit: exactTokens(over.tokens) }) : panesText('panes.context.autoDefault'))
    : (warn ? panesText('panes.context.autoOver', { limit: tokenLabel(limit) }) : panesText('panes.context.autoOn', { limit: tokenLabel(limit) }));
  const title = `${head} · ${tail}${live ? '' : ` · ${panesText('panes.context.stale')}`}`;
  const summary = app.snapshot?.sessions.find(item => item.id === session.id);
  const running = Boolean(summary && (summary.status === 'running' || summary.status === 'stopping' || summary.status === 'waiting-approval' || summary.compacting || summary.summarizing));
  const canCompact = !session.temporary && Boolean(infoOf(engine)?.capabilities?.compaction);
  const next = danger ? panesText(canCompact ? 'panes.context.nextLimit' : 'panes.context.nextLimitNoCompact')
    : limit === null ? panesText('panes.context.nextDefault')
    : warn ? panesText(canCompact ? 'panes.context.nextOver' : 'panes.context.nextOverNoCompact')
    : panesText('panes.context.nextOk');
  return { tokens, max, limit, engineDefault: range?.default, over, warn, danger, title, sessionId: session.id, running, canCompact, next, stale: !live };
}

let remote: RemoteStatus | null = null;

function buildCells(live: boolean): { left: Cell[]; right: Cell[] } {
  const left: Cell[] = [];
  const right: Cell[] = [];
  // Quota chips come first at left. Ready extra accounts allow opening even for signed-out or API key defaults.
  for (const engine of limitEngines()) {
    const info = infoOf(engine);
    if (!shown(cellOfEngine(engine)) || !chipEligible(info)) continue;
    const view = chipView(engine, info, live);
    left.push({ id: cellOfEngine(engine), key: JSON.stringify(view), className: `status-cell status-chip${view.limited && !view.accts.length ? ' is-limited' : ''}`, title: view.title, aria: `${view.aria}. ${view.title}`, popup: true,
      html: level => chipHtml(view, level), click: () => togglePop({ kind: 'engine', engine }) });
  }
  // Local remote access cell remains clickable when off. Cell toggles cannot hide the screen viewer indicator.
  if (remote && window.lair?.remote.mode !== 'remote') {
    const viewer = remote.screen.viewer;
    const failures = remoteListenFailures(remote);
    const door = !shown('remote') ? '' : remote.state === 'on' ? (failures.length ? 'listen' : 'on') : remote.state === 'starting' ? 'starting' : remote.state === 'off' ? 'off' : 'problem';
    if (viewer || door) {
      const problemText = remoteProblemText(remote);
      // Enabled and port failure differ only in heading. Device count and last connection share a suffix.
      const onTail = door === 'on' || door === 'listen'
        ? `${panesText('panes.remote.devices', { n: remote.devices.filter(device => !device.revokedAt).length })}${remote.lastAccess ? ` · ${panesText('panes.remote.lastAccess', { name: remote.lastAccess.name, when: whenLabel(remote.lastAccess.at) })}` : ''}` : '';
      const doorTitle = door === 'on' ? `${panesText('panes.remote.onTitle')} · ${onTail}`
        : door === 'listen' ? `${panesText('panes.remote.listenFailedTitle')} · ${failures.join(' · ')} · ${onTail}`
        : door === 'starting' ? panesText('panes.remote.startingTitle')
        : door === 'off' ? panesText('panes.remote.offTitle')
        : door === 'problem' ? `${panesText('panes.remote.problemTitle')}${problemText ? ` · ${problemText}` : ''}` : '';
      const title = [viewer ? panesText('panes.remote.viewing', { name: viewer }) : '', doorTitle].filter(Boolean).join(' · ');
      const doorHtml = !door ? '' : door === 'on' ? `${icon('shield-check', 12)}<span class="status-text">${escapeHtml(panesText('panes.remote.cellOn'))}</span>`
        : door === 'listen' ? `<span class="status-text is-warn">${icon('warning', 12)}${escapeHtml(panesText('panes.remote.cellListenFailed'))}</span>`
        : door === 'starting' ? `${icon('circle-notch', 12)}<span class="status-text">${escapeHtml(panesText('panes.remote.cellStarting'))}</span>`
        : door === 'off' ? `<span class="status-remote-off">${icon('shield-check', 12)}<span class="status-text">${escapeHtml(panesText('panes.remote.cellOff'))}</span></span>`
        : `<span class="status-text is-danger">${icon('warning', 12)}${escapeHtml(panesText('panes.remote.cellProblem'))}</span>`;
      left.push({ id: 'remote', key: JSON.stringify([viewer, door, title]), className: 'status-cell', title, popup: true,
        html: () => `${viewer ? `<span class="status-viewing"><span class="status-viewer">${escapeHtml(viewer)}</span><span class="status-viewing-tail">${escapeHtml(panesText('panes.remote.viewingTail', { name: viewer }))}</span></span>` : ''}${doorHtml}`,
        click: () => togglePop({ kind: 'remote' }) });
    }
  }
  // Current set name follows remote access. Show even for one set and open overview on click.
  if (shown('set') && setCount() > 0) {
    const name = currentSetName();
    const mode = setModeLabel(isManualSet(currentSetId()));
    const title = panesText('panes.sets.cellTitle', { name: `${name} · ${mode.text}` });
    left.push({ id: 'set', key: JSON.stringify([name, title]), className: 'status-cell', title,
      html: () => `${icon('squares-four', 12)}<span class="status-text">${escapeHtml(name)}</span><span class="${mode.className}">${escapeHtml(mode.text)}</span>`,
      click: () => toggleOverview(document.querySelector('[data-cell="set"]')) });
  }
  // Omit running tasks at zero and avoid definitive status during disconnection.
  if (shown('running')) {
    if (!live) {
      left.push({ id: 'running', key: `degraded:${uiLanguage()}`, className: 'status-cell', title: `${panesText('panes.run.degraded')} · ${panesText('panes.run.degradedTip')}`,
        html: () => `<span class="status-text is-warn">${escapeHtml(panesText('panes.run.degraded'))}</span>`, click: () => undefined });
    } else {
      const rows = runningRows();
      if (rows.length) {
        const delegations = rows.reduce((sum, row) => sum + (app.snapshot?.sessions.find(item => item.id === row.id)?.delegating ?? 0), 0);
        const text = `${panesText('panes.run.cell', { n: rows.length })}${delegations ? ` · ${panesText('panes.run.cellDelegations', { n: delegations })}` : ''}`;
        left.push({ id: 'running', key: JSON.stringify(text), className: 'status-cell', title: `${text} · ${panesText('panes.run.listTip')}`, popup: true,
          html: () => `<span class="status-spin">${icon('circle-notch', 12)}</span><span class="status-text">${escapeHtml(text)}</span>`, click: () => togglePop({ kind: 'running' }) });
      }
    }
  }
  // Show this window's host memory, GPU and disk after readings arrive. Key only visible values.
  const resources = resourcesOn() ? resourcesCellView(resourceParts()) : null;
  if (resources) {
    right.push({ id: 'resources', key: resources.key, className: 'status-cell', title: resources.title, aria: resources.aria, popup: true, fitKey: resources.fitKey,
      html: resources.html, click: () => togglePop({ kind: 'resources' }) });
  }
  // Context belongs at right. Key only ratio, threshold and text to avoid DOM updates while streaming.
  const context = shown('context') ? contextView(live) : null;
  if (context) {
    const cellText = context.limit === null
      ? panesText('panes.context.cellOff', { used: tokenLabel(context.tokens) })
      : panesText('panes.context.cell', { used: tokenLabel(context.tokens), limit: tokenLabel(context.limit) });
    const tone = context.danger ? ' is-danger' : context.warn ? ' is-warn' : '';
    right.push({ id: 'context', key: JSON.stringify([context.tokens, context.limit, context.title]), className: 'status-cell', title: context.title, popup: true,
      html: () => `<span class="status-text${tone}">${escapeHtml(cellText)}</span>`, click: () => togglePop({ kind: 'context' }) });
  }
  // Zoom follows context. Key only percentage to skip unrelated DOM updates. Hide until known or on failure.
  const zoom = shown('zoom') && uiZoomUsable() ? uiZoomPercent() : null;
  if (zoom !== null) {
    right.push({ id: 'zoom', key: String(zoom), className: 'status-cell', title: panesText('panes.zoom.cell', { pct: zoom }), popup: true,
      html: () => `${icon('magnifying-glass', 12)}<span class="status-text">${zoom}%</span>`, click: () => togglePop({ kind: 'zoom' }) });
  }
  return { left, right };
}

// ---------------------------------------------------------------------------
// Skip DOM changes for matching per-cell render keys.
// ---------------------------------------------------------------------------
interface Mounted { el: HTMLButtonElement; key: string; cell: Cell }
const mounted = new Map<string, Mounted>();
let current: { left: Cell[]; right: Cell[] } = { left: [], right: [] };
let contentKey = '';
/** Cell width key when fitting was last scheduled. */
let fitKeyPrev = '';
let lastWidth = 0;
let eligibleKey = '';
/** Last reduction level and pending frame. */
let fitLevel = 0;
let fitFrame: number | undefined;

function sync(container: HTMLElement, cells: Cell[], level: number) {
  const wanted = new Set(cells.map(cell => cell.id));
  for (const [id, item] of mounted) {
    if (item.el.parentElement === container && !wanted.has(id)) { item.el.remove(); mounted.delete(id); }
  }
  cells.forEach((cell, index) => {
    let item = mounted.get(cell.id);
    if (!item) {
      const el = node('button', cell.className);
      el.type = 'button';
      el.dataset.cell = cell.id;
      el.addEventListener('click', () => mounted.get(cell.id)?.cell.click());
      item = { el, key: '', cell };
      mounted.set(cell.id, item);
    }
    item.cell = cell;
    const key = `${cell.key}|${level}`;
    if (item.key !== key) {
      item.key = key;
      item.el.className = cell.className;
      item.el.innerHTML = cell.html(level);
      item.el.title = cell.title;
      item.el.setAttribute('aria-label', (cell.aria ?? cell.title).replace(/\n/g, '. '));
    }
    if (cell.popup) {
      item.el.setAttribute('aria-haspopup', 'dialog');
      item.el.setAttribute('aria-expanded', String(popupCell() === cell.id && !fromHeader(pop?.what)));
    }
    if (container.children[index] !== item.el) container.insertBefore(item.el, container.children[index] ?? null);
  });
}

const isChip = (cell: Cell) => cell.id.startsWith('limit:');

/** Return 3 with reducible quota or resource cells, otherwise 0 for a single level. */
const maxLevel = (): number => (current.left.some(isChip) || current.right.some(cell => cell.id === 'resources') ? 3 : 0);

function overflowing(): boolean { return Boolean(bar && bar.scrollWidth > bar.clientWidth + 1); }

/** Try levels 0 through 3 in order and choose the first fit. Run only on width or content changes. */
function fit() {
  if (!bar || !leftEl || !rightEl || prefs.off) return;
  const last = maxLevel();
  // Prevent left group shrinking during measurement to expose overflow. Ellipsize left text only if even the last level overflows.
  // Without reducible quota or resource cells only one level exists. Avoid measurements and temporary class writes.
  if (last > 0) bar.classList.add('is-fitting');
  for (let level = 0; level <= last; level += 1) {
    fitLevel = level;
    sync(leftEl, current.left, level);
    sync(rightEl, current.right, level);
    // Skip unused final measurements since reading scrollWidth forces layout.
    if (level === last || !overflowing()) break;
  }
  if (last > 0) bar.classList.remove('is-fitting');
}

/** On content changes sync only content, buttons and click targets at the last level without reads. Defer reselection to the next frame. */
function syncCurrent() {
  if (!leftEl || !rightEl) return;
  const level = Math.min(fitLevel, maxLevel());
  sync(leftEl, current.left, level);
  sync(rightEl, current.right, level);
}

/** Cancel pending reselection and fit immediately. Return whether the level changed. */
function fitNow(): boolean {
  if (fitFrame !== undefined) { window.cancelAnimationFrame(fitFrame); fitFrame = undefined; }
  const before = fitLevel;
  fit();
  return fitLevel !== before;
}

/** Reselect once next frame. Then realign anchor and position if level changed or popover remains open. */
function scheduleFit() {
  if (fitFrame !== undefined) return;
  fitFrame = window.requestAnimationFrame(() => {
    fitFrame = undefined;
    const moved = fitNow();
    if (moved || pop) renderPopup(true);
  });
}

/** Always show the remote header button in local and remote desktop windows. Open remote-quick.ts on click. Share RemoteStatus with the bar for icon, dot, count and tooltip. */
let remoteBtnIcon = '';
/** Remote menu cleanup returned by wireRemoteQuick. */
let releaseRemoteQuick: (() => void) | null = null;
function renderRemoteBtn() {
  const btn = remoteBtn();
  if (!btn) return;
  const here = Boolean(window.lair?.remote);
  if (btn.hidden !== !here) btn.hidden = !here; // Avoid redundant writes on every streaming render.
  if (!here) return;
  const expanded = String(remoteMenuOpen() || fromHeader(pop?.what));
  const state = remote?.state;
  const viewer = remote?.screen.viewer ?? null;
  // Use default appearance and remote tooltip alone in remote windows, before status arrives or when off without screen viewing. Skip device count and description calculations.
  if (window.lair.remote.mode === 'remote' || !remote || (state === 'off' && viewer === null)) {
    setRemoteBtnIcon(btn, 'monitor');
    const dot = document.getElementById('remote-dot');
    if (dot && dot.className !== 'remote-dot hidden') dot.className = 'remote-dot hidden';
    const count = document.getElementById('remote-count');
    if (count) {
      if (count.className !== 'remote-count hidden') count.className = 'remote-count hidden';
      if (count.textContent !== '') count.textContent = '';
    }
    btn.classList.toggle('is-off', state === 'off');
    const plainTitle = remoteText('remote.quick.title');
    if (btn.title !== plainTitle) btn.title = plainTitle;
    if (btn.getAttribute('aria-label') !== plainTitle) btn.setAttribute('aria-label', plainTitle);
    if (btn.getAttribute('aria-expanded') !== expanded) btn.setAttribute('aria-expanded', expanded);
    return;
  }
  const failures = remoteListenFailures(remote);
  const door = state === 'on' ? (failures.length ? 'listen' : 'on') : state === 'starting' ? 'starting' : state === 'off' ? 'off' : 'problem';
  setRemoteBtnIcon(btn, door === 'starting' ? 'circle-notch' : door === 'problem' || door === 'listen' ? 'warning' : 'monitor');
  const tone = door === 'problem' ? 'danger' : door === 'listen' ? 'warn' : viewer ? 'warn' : door === 'on' ? 'success' : '';
  // Use host-reported connected device count. At one or more show a number badge and hide the overlapping dot.
  const n = remote?.connected ?? 0;
  const dot = document.getElementById('remote-dot');
  if (dot) {
    const dotClass = `remote-dot${n >= 1 ? ' hidden' : tone ? ` is-${tone}` : ' hidden'}`;
    if (dot.className !== dotClass) dot.className = dotClass;
  }
  const count = document.getElementById('remote-count');
  if (count) {
    const countClass = n >= 1 ? `remote-count${tone === 'danger' ? ' is-danger' : tone === 'warn' ? ' is-warn' : ''}` : 'remote-count hidden';
    const countText = n >= 1 ? (n > 9 ? '9+' : String(n)) : '';
    if (count.className !== countClass) count.className = countClass;
    if (count.textContent !== countText) count.textContent = countText;
  }
  btn.classList.toggle('is-off', door === 'off');
  const live = remote?.devices.filter(device => !device.revokedAt).length ?? 0;
  const head = panesText('panes.remote.title');
  const connectedText = n >= 1 ? panesText('panes.remote.connected', { n }) : '';
  const problemText = remote ? remoteProblemText(remote) : null;
  // Enabled and port failure differ only in heading. Share connection and device counts and last connection suffix.
  const onTail = door === 'on' || door === 'listen'
    ? `${connectedText ? `${connectedText} · ` : ''}${panesText('panes.remote.devices', { n: live })}${remote?.lastAccess ? ` · ${panesText('panes.remote.lastAccess', { name: remote.lastAccess.name, when: whenLabel(remote.lastAccess.at) })}` : ''}` : '';
  const text = door === 'on' ? `${head} · ${panesText('panes.remote.stateOn')} · ${onTail}`
    : door === 'listen' ? `${panesText('panes.remote.btnListenFailed')} · ${failures.join(' · ')} · ${onTail}`
    : door === 'starting' ? panesText('panes.remote.btnStarting')
    : door === 'off' ? `${head} · ${panesText('panes.remote.stateOff')}`
    : door === 'problem' ? `${panesText('panes.remote.btnProblem')}${problemText ? ` · ${problemText}` : ''}` : head;
  const viewing = viewer ? `${text} · ${panesText('panes.remote.viewing', { name: viewer })}` : text;
  // Enabled text includes connection count. Append it for startup, issues and screen viewing to match the badge.
  const title = connectedText && door !== 'on' && door !== 'listen' ? `${viewing} · ${connectedText}` : viewing;
  if (btn.title !== title) btn.title = title;
  const label = title.replace(/\n/g, '. ');
  if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
  if (btn.getAttribute('aria-expanded') !== expanded) btn.setAttribute('aria-expanded', expanded);
}

/** Change remote icon only when its name changes. */
function setRemoteBtnIcon(btn: HTMLElement, name: string) {
  if (name === remoteBtnIcon) return;
  const svg = btn.querySelector('svg, [data-licon]');
  if (svg) { svg.outerHTML = icon(name, 16); remoteBtnIcon = name; }
}

/** Select incoming connection text by status code without parsing translations. Return null in remote windows or before status arrives. */
function incomingState(): { text: string } | null {
  if (!remote || window.lair.remote.mode === 'remote') return null;
  if (remote.state === 'off') return { text: panesText('panes.remote.stateOff') };
  if (remote.state === 'starting') return { text: remoteText('remote.door.startingBadge') };
  if (remote.state === 'on' && remoteListenFailures(remote).length === 0) return { text: panesText('panes.remote.stateOn') };
  return { text: remoteText('remote.door.problemBadge') };
}

export function renderStatusBar() {
  renderRemoteBtn();
  // Refresh delegation summaries below pane headers here too, even with the bar disabled.
  renderDelegationSummary();
  // Refresh remote popovers opened from the header even when the bar is disabled.
  if (wired && bar && prefs.off && fromHeader(pop?.what)) renderPopup();
  syncResourcesPoll();
  if (!wired || !bar || prefs.off) return;
  const live = isLive();
  const next = buildCells(live);
  const key = JSON.stringify([live, next.left.map(cell => cell.key), next.right.map(cell => cell.key)]);
  current = next;
  // Check quotas when visible chip engine membership changes on first snapshot, eligibility, cell reenabling or fresh snapshot after reconnect.
  const ids = live ? next.left.filter(isChip).map(cell => cell.id).join(',') : '';
  if (ids !== eligibleKey) { eligibleKey = ids; if (ids) pollLimits(); }
  // Refit only on width changes. Update only content when resource numbers change without changing text length.
  const widthKey = JSON.stringify([live, next.left.map(cell => cell.fitKey ?? cell.key), next.right.map(cell => cell.fitKey ?? cell.key)]);
  const changed = key !== contentKey;
  if (changed) {
    contentKey = key;
    syncCurrent();
    if (widthKey !== fitKeyPrev) { fitKeyPrev = widthKey; scheduleFit(); }
  }
  renderPopup();
  scheduleTick();
}

function pollLimits() {
  if (prefs.off || document.hidden || degraded) return;
  for (const engine of limitEngines()) {
    if (!shown(cellOfEngine(engine))) continue;
    refreshLimits(engine, infoOf(engine));
    // Check extra accounts for visible engines on the same schedule at least five minutes apart. Skip signing-in and signed-out accounts.
    pollAccounts(engine);
  }
}

function pollAccounts(engine: EngineId) {
  const info = infoOf(engine);
  if (!info) return;
  for (const view of info.accounts ?? []) if (accountReady(view)) refreshLimits(engine, accountProbe(info, view), view.id);
}

// ---------------------------------------------------------------------------
// Minute boundary timer updates remaining text, elapsed resets, 30-minute boundaries and open details.
// ---------------------------------------------------------------------------
let tick: number | undefined;
function scheduleTick() {
  window.clearTimeout(tick);
  tick = undefined;
  if (prefs.off || document.hidden || (!current.right.length && !current.left.some(isChip) && !pop)) return;
  tick = window.setTimeout(() => { tick = undefined; renderStatusBar(); }, 60_000 - (Date.now() % 60_000) + 50);
}

// ---------------------------------------------------------------------------
// Use the model picker's skills-popover family with fixed positioning above cells.
// ---------------------------------------------------------------------------
/** Open remote popovers from the status cell or header button (from: 'header'). */
type PopKind = { kind: 'engine'; engine: EngineId } | { kind: 'running' } | { kind: 'context' } | { kind: 'zoom' } | { kind: 'remote'; from?: 'header' } | { kind: 'resources' };
let pop: { el: HTMLElement; what: PopKind; html: string } | null = null;
let popHandle: PopoverHandle | null = null;
/** Resource content from resources-popover.ts. Call dispose on close to release subscriptions and registrations. */
let resourcesHandle: ResourcesPopoverHandle | null = null;

/**
 * Sync resource reading mode. resources-poll.ts manages timers and subscriptions.
 * Use popover every two seconds while open, otherwise cell every 15 seconds only when visible. Turn off when hidden, disabled or disconnected.
 * Call on opening, closing and each bar render. Ignore unchanged modes.
 */
function syncResourcesPoll(): void {
  if (!wired || !bar) { setPollMode('off'); return; }
  if (pop?.what.kind === 'resources') { setPollMode('popover'); return; }
  setPollMode(!prefs.off && resourcesOn() && isLive() ? 'cell' : 'off');
}
/** Anchor registered with the shared popover to detect chip replacement on redraw. */
let popAnchorEl: HTMLElement | null = null;

const popupCell = () => pop ? (pop.what.kind === 'engine' ? cellOfEngine(pop.what.engine) : pop.what.kind) : '';
const fromHeader = (what: PopKind | undefined) => what?.kind === 'remote' && what.from === 'header';
const remoteBtn = () => document.getElementById('remote-btn') as HTMLButtonElement | null;
/** Anchor to the header button when opened there, otherwise the status cell. */
const popAnchor = (): HTMLElement | null => fromHeader(pop?.what) ? (remoteBtn()?.hidden === false ? remoteBtn() : null) : mounted.get(popupCell())?.el ?? null;

function contextPopHtml(live: boolean): string {
  const view = contextView(live);
  const title = `<p class="status-pop-title">${escapeHtml(panesText('panes.context.popTitle'))}</p>`;
  if (!view) return `${title}<p class="lair-model-note">${escapeHtml(panesText('panes.context.popCant'))}</p>`;
  const row = (key: 'panes.context.popUsed' | 'panes.context.popLimit' | 'panes.context.popLimitDefaultAt' | 'panes.context.popWindow', value: string, tone = '') => `<p class="lair-model-note${tone}">${escapeHtml(panesText(key, { value }))}</p>`;
  const rows = row('panes.context.popUsed', tokenLabel(view.tokens), view.danger ? ' is-danger' : view.warn ? ' is-warn' : '')
    + (view.limit !== null ? row('panes.context.popLimit', tokenLabel(view.limit)) : view.engineDefault ? row('panes.context.popLimitDefaultAt', tokenLabel(view.engineDefault)) : `<p class="lair-model-note">${escapeHtml(panesText('panes.context.popLimitDefault'))}</p>`)
    + (view.over ? `<p class="lair-model-note">${escapeHtml(compactOverText(view.over))}</p>` : '')
    + row('panes.context.popWindow', tokenLabel(view.max));
  // Disable controls during contextBusy requests or active conversations.
  const off = view.running || !live || contextBusy ? ' disabled' : '';
  const buttons = (view.canCompact ? `<button type="button" class="se-opt" data-act="context-compact"${off}>${escapeHtml(panesText('panes.context.compactNow'))}</button>` : '')
    + `<button type="button" class="se-opt" data-act="context-restart"${off}>${escapeHtml(panesText('panes.context.restartNow'))}</button>`;
  return `${title}${rows}<p class="status-pop-head">${escapeHtml(view.next)}${view.stale ? ` · ${escapeHtml(panesText('panes.context.stale'))}` : ''}</p>`
    + `<div class="status-pop-actions">${buttons}</div>`;
}

/** Pending context popover action prevents repeat clicks. */
let contextBusy = false;

/** Use composer.ts /compact and chat.ts fresh start arguments for the two buttons with empty document lists. */
function contextClick(target: HTMLElement): boolean {
  const act = target.closest<HTMLButtonElement>('[data-act^="context-"]');
  if (!act) return false;
  if (act.disabled || contextBusy || !isLive()) return true;
  const view = contextView(true);
  if (!view || view.running) return true;
  const sessionId = view.sessionId;
  // Read the last turn ID from the focused conversation on click, matching chat.ts fresh start afterTurnId.
  const pane = focusedPane();
  const lastTurnId = pane && paneSession(pane)?.id === sessionId ? paneSession(pane)?.turns.at(-1)?.id : undefined;
  void (async () => {
    if (act.dataset.act === 'context-restart') {
      const ok = await confirmDialog({ title: panesText('panes.context.restartConfirmTitle'), body: panesText('panes.context.restartConfirmBody'), confirmLabel: panesText('panes.context.restartNow') });
      if (!ok) return;
    }
    contextBusy = true;
    renderPopup();
    try {
      if (act.dataset.act === 'context-compact') await window.lair.request({ kind: 'compact', sessionId, requestId: crypto.randomUUID() });
      else {
        await window.lair.request({ kind: 'restart-session', sessionId, requestId: crypto.randomUUID(), documents: [], ...(lastTurnId ? { afterTurnId: lastTurnId } : {}) });
      }
      closePop();
    } catch (reason) {
      toast(messageOf(reason), 6000);
    } finally {
      contextBusy = false;
      await refreshAllAndWait();
      renderStatusBar();
    }
  })();
  return true;
}

/** Disable remote controls during activation and deactivation. Keep failure text until another action or closure. */
let remoteBusy: '' | 'enable' | 'disable' = '';
let remoteError = '';

// Build the same web opening list for rendering and copying.
function remoteWebUrls(): string[] {
  if (!remote || remote.state !== 'on') return [];
  return reachableWebOrigins(remote.settings, listenFailed(remote.listening), remote.webOrigins ?? []).map(webOpenUrl);
}

function remotePopHtml(): string {
  const title = `<p class="status-pop-title">${escapeHtml(panesText('panes.remote.title'))}</p>`;
  if (!remote) return `${title}<p class="lair-model-note">${escapeHtml(panesText('panes.remote.reading'))}</p>`;
  const live = remote.devices.filter(device => !device.revokedAt);
  const problemText = remoteProblemText(remote);
  const recent = [...live].sort((a, b) => (Date.parse(b.lastSeenAt ?? '') || 0) - (Date.parse(a.lastSeenAt ?? '') || 0)).slice(0, 3);
  const failures = remoteListenFailures(remote);
  const state = remote.state === 'on' ? `${panesText(failures.length ? 'panes.remote.stateListenFailed' : 'panes.remote.stateOn')} · ${panesText('panes.remote.devices', { n: live.length })}${remote.lastAccess ? ` · ${panesText('panes.remote.lastAccess', { name: remote.lastAccess.name, when: whenLabel(remote.lastAccess.at) })}` : ''}`
    : remote.state === 'starting' ? panesText('panes.remote.stateStarting') : remote.state === 'off' ? panesText('panes.remote.stateOff')
    : `${panesText('panes.remote.stateProblem')}${problemText ? ` · ${problemText}` : ''}`;
  const first = !remote.settings.tailscale.enabled && !remote.settings.cloudflare.enabled;
  const on = remote.state === 'on' || remote.state === 'starting';
  const busy = remoteBusy ? ' disabled' : '';
  const main = on ? `<button type="button" class="se-opt" data-act="remote-disable"${busy}>${panesText(remoteBusy === 'disable' ? 'panes.remote.disabling' : 'panes.remote.disable')}</button>`
    : first ? `<button type="button" class="se-opt" data-act="remote-setup"${busy}>${panesText('panes.remote.setup')}</button>`
    : `<button type="button" class="se-opt" data-act="remote-enable"${busy}>${panesText(remoteBusy === 'enable' ? 'panes.remote.enabling' : 'panes.remote.enable')}</button>`;
  const urls = remoteWebUrls();
  return title + `<p class="status-pop-head">${escapeHtml(state)}</p>`
    + failures.map(text => `<p class="lair-model-note is-warn" role="status">${escapeHtml(text)}</p>`).join('')
    + (remote.screen.viewer ? `<p class="lair-model-note">${escapeHtml(panesText('panes.remote.screenViewer'))} · ${escapeHtml(remote.screen.viewer)} <button type="button" class="se-opt" data-act="remote-viewer">${escapeHtml(panesText('panes.remote.viewInSettings'))}</button></p>` : '')
    + (remoteError ? `<p class="lair-model-note is-danger" role="alert">${escapeHtml(remoteError)}</p>` : '')
    + `<div class="status-pop-actions">${main}</div>`
    + (urls.length ? `<div class="status-pop-group"><p class="status-pop-head">${escapeHtml(panesText('panes.remote.browserAddress'))}</p>${urls.map((url, index) => `<div class="status-remote-url"><span class="status-remote-url-text" title="${escapeHtml(url)}">${escapeHtml(url)}</span><button type="button" class="se-opt" data-act="remote-copy" data-index="${index}">${escapeHtml(panesText('panes.remote.copyAddress'))}</button></div>`).join('')}</div>` : '')
    + (recent.length ? `<div class="status-pop-group"><p class="status-pop-head">${escapeHtml(panesText('panes.remote.recent'))}</p><ul class="status-pop-accounts">${recent.map(device => `<li>${escapeHtml(device.name)}</li>`).join('')}</ul></div>` : '')
    + `<div class="status-pop-actions status-remote-links"><button type="button" class="se-opt" data-act="remote-pair">${escapeHtml(panesText('panes.remote.pair'))}</button><button type="button" class="se-opt" data-act="remote-settings">${escapeHtml(panesText('panes.remote.moreSettings'))}</button></div>`;
}

async function runRemote(kind: 'enable' | 'disable') {
  if (remoteBusy || !window.lair?.remote) return;
  remoteBusy = kind;
  remoteError = '';
  renderPopup();
  try {
    const action: RemoteHostAction = { kind };
    remote = (await window.lair.remote.host(action)).status;
    toast(kind === 'enable' ? remoteEnableNotice(remote) ?? panesText('panes.remote.enabled') : panesText('panes.remote.disabled'));
  } catch (reason) {
    remoteError = panesText(kind === 'enable' ? 'panes.remote.enableFailed' : 'panes.remote.disableFailed', { reason: reason instanceof Error ? reason.message : String(reason) });
    toast(remoteError);
  }
  remoteBusy = '';
  renderStatusBar();
}

function remoteClick(target: HTMLElement): boolean {
  const act = target.closest<HTMLElement>('[data-act^="remote-"]')?.dataset.act;
  if (!act) return false;
  if (act === 'remote-enable') void runRemote('enable');
  else if (act === 'remote-disable') {
    // Confirm as in settings. Disabling disconnects all computers, web clients and phones connected to this host.
    void confirmDialog({ title: panesText('panes.remote.confirmTitle'), body: panesText('panes.remote.confirmBody'), confirmLabel: panesText('panes.remote.disable'), danger: true })
      .then(ok => { if (ok) void runRemote('disable'); });
  }
  else if (act === 'remote-copy') {
    const url = remoteWebUrls()[Number(target.closest<HTMLElement>('[data-index]')?.dataset.index)];
    if (url) void window.lair.copyText(url).then(() => toast(panesText('panes.remote.copied')), () => toast(panesText('panes.remote.copyFailed')));
  } else {
    closePop();
    openSettings(act === 'remote-setup' || act === 'remote-settings' ? { page: 'remote' }
      : act === 'remote-pair' ? { page: 'remote', row: 'row-remote-pair' } : { page: 'remote-screen', row: 'row-remote-viewer' });
  }
  return true;
}

/** Reset credits are available only for Codex. Show the button only for a known positive balance and disable when offline or processing here. */
function resetRowHtml(engine: EngineId, id: string, limits: EngineInfo['limits'], live: boolean): string {
  const label = resetCreditsLabel(limits);
  if (!label) return '';
  const off = !live || resetCreditBusy(engine, id);
  const action = resetCreditOffered(limits)
    ? ` <button type="button" class="se-opt" data-act="reset-credit" data-account="${escapeHtml(id)}"${off ? ' disabled' : ''}>${escapeHtml(miscText('workMisc.reset.button'))}</button>` : '';
  return `<p class="lair-model-note">${escapeHtml(label)}${action}</p>`;
}

/** Gauge for one quota window using the monitor bar layout. */
function gaugeHtml(window: LimitWindow, engine: EngineId, limits: NonNullable<EngineInfo['limits']>, live: boolean): string {
  const gone = passed(window);
  const level = gone ? 'ok' : limitLevel(window.usedPercent);
  const pct = gone ? panesText('panes.limit.reset') : percentLabel(window.usedPercent);
  const old = !live || windowStale(window) ? panesText('panes.limit.receivedAt', { when: whenLabel(window.checkedAt) }) : '';
  const sub = (gone ? windowText(window, ENGINE_LABELS[engine])
    : [window.resetsAt ? `${panesText('panes.limit.resetAt', { when: whenLabel(window.resetsAt) })} · ${panesText('panes.limit.remainingLeft', { time: remaining(window.resetsAt) })}` : window.resetsText ? panesText('panes.limit.resetText', { text: window.resetsText }) : '', old].filter(Boolean).join(' · '))
    + (gone ? '' : olderNote(limits, window));
  return `<div class="status-gauge"><div class="status-gauge-top"><span>${escapeHtml(windowLabel(window))}</span><span class="is-${level}">${escapeHtml(pct)}</span></div>`
    + `<div class="status-gauge-bar is-${level}"><i style="width:${gone ? 0 : Math.max(0, Math.min(100, window.usedPercent))}%"></i><b aria-hidden="true"></b></div>`
    + (sub ? `<div class="status-gauge-sub">${escapeHtml(sub)}</div>` : '') + '</div>';
}

/** Extra account details include name, per-window bars, status and account-specific recheck disabled while checking or unready. */
function accountPopHtml(engine: EngineId, view: EngineAccountView, live: boolean): string {
  const limits = view.limits;
  const windows = limits ? sortedWindows(limits) : [];
  const ready = accountReady(view);
  const state = view.login && view.login.state !== 'failed' ? panesText('panes.limit.popLoginBusy') : !ready ? panesText('panes.limit.popNeedLogin') : '';
  const note = state || (limits?.error ? (windows.length ? panesText('panes.limit.popRecheckFailedLast', { error: wireLocal(limits.errorI18n, limits.error) }) : panesText('panes.limit.popCheckFailed', { error: wireLocal(limits.errorI18n, limits.error) }))
    : limits?.checking && !windows.length ? panesText('panes.limit.checkingNow') : !windows.length ? panesText('panes.limit.popNoValue') : '');
  const busy = !live || !ready || Boolean(limits?.checking) || limitsRequesting(engine, view.id);
  const head = limits?.checkedAt && windows.length ? panesText(limits.checking ? 'panes.limit.popLastCheckedBusy' : 'panes.limit.popLastChecked', { when: whenLabel(limits.checkedAt) }) : '';
  const who = [view.email, view.plan].filter(Boolean).join(' · ');
  return `<section class="status-acct" aria-label="${escapeHtml(panesText('panes.limit.popAccountAria', { name: view.name }))}"><div class="status-acct-head"><span class="status-acct-name">${escapeHtml(view.name)}</span>`
    + `<button type="button" class="se-opt" data-act="recheck-account" data-account="${escapeHtml(view.id)}"${busy ? ' disabled' : ''}>${escapeHtml(panesText('panes.limit.popRecheck'))}</button></div>`
    + (who ? `<p class="status-pop-head">${escapeHtml(who)}</p>` : '')
    + (head ? `<p class="status-pop-head">${escapeHtml(head)}</p>` : '')
    + windows.map(window => gaugeHtml(window, engine, limits!, live)).join('')
    + (note ? `<p class="lair-model-note">${escapeHtml(note)}</p>` : '')
    + creditNotes(view.limits, view.state).map(line => `<p class="lair-model-note">${escapeHtml(line)}</p>`).join('')
    + resetRowHtml(engine, view.id, view.limits, live) + '</section>';
}

function enginePopHtml(engine: EngineId, live: boolean): string {
  const info = infoOf(engine);
  if (!chipEligible(info)) return `<p class="status-pop-title">${escapeHtml(panesText('panes.limit.name', { engine: ENGINE_LABELS[engine] }))}</p><p class="lair-model-note">${escapeHtml(panesText('panes.limit.popCant'))}</p>`;
  const base = eligible(info);
  const limits = base ? info.limits : undefined;
  const windows = limits ? sortedWindows(limits) : [];
  const head = limitsHead(engine, limits, windows, false);
  const notes = base ? [...(live ? [] : [panesText('panes.limit.stale')]), ...limitNotes(engine, info, windows)]
    : [...(live ? [] : [panesText('panes.limit.stale')]), panesText('panes.limit.noBaseExtra')];
  const accounts = info.accounts ?? [];
  const busy = !live || !base || Boolean(limits?.checking) || limitsRequesting(engine);
  const source = engine === 'grok' && base ? `<p class="lair-model-note">${escapeHtml(panesText('panes.limit.popSource', { engine: ENGINE_LABELS.grok }))}</p>` : '';
  // With extra accounts show the default account in the same group format with default label, email and plan when available.
  if (accounts.length) {
    const who = [info.account?.email, info.account?.plan].filter(Boolean).join(' · ');
    const defaultName = loginName(engine, 'panes.limit.popDefault');
    const defaultSection = `<section class="status-acct" aria-label="${escapeHtml(panesText('panes.limit.popAccountAria', { name: defaultName }))}"><div class="status-acct-head"><span class="status-acct-name">${escapeHtml(defaultName)}</span>`
      + `<button type="button" class="se-opt" data-act="recheck"${busy ? ' disabled' : ''}>${escapeHtml(panesText('panes.limit.popRecheck'))}</button></div>`
      + (who ? `<p class="status-pop-head">${escapeHtml(who)}</p>` : '')
      + (head && base ? `<p class="status-pop-head">${escapeHtml(head)}</p>` : '')
      + windows.map(window => gaugeHtml(window, engine, limits!, live)).join('')
      + notes.map(note => `<p class="lair-model-note">${escapeHtml(note)}</p>`).join('') + source + resetRowHtml(engine, 'default', limits, live) + '</section>';
    return `<p class="status-pop-title">${escapeHtml(panesText('panes.limit.name', { engine: ENGINE_LABELS[engine] }))}</p>`
      + `<div class="status-pop-accts">${defaultSection}${accounts.map(view => accountPopHtml(engine, view, live)).join('')}</div>`;
  }
  return `<p class="status-pop-title">${escapeHtml(detailTitle(engine, info))}</p>`
    + (head && base ? `<p class="status-pop-head">${escapeHtml(head)}</p>` : '')
    + windows.map(window => gaugeHtml(window, engine, limits!, live)).join('')
    + notes.map(note => `<p class="lair-model-note">${escapeHtml(note)}</p>`).join('') + source + resetRowHtml(engine, 'default', limits, live)
    + `<div class="status-pop-actions"><button type="button" class="se-opt" data-act="recheck"${busy ? ' disabled' : ''}>${escapeHtml(panesText('panes.limit.popRecheck'))}</button></div>`;
}

function runningPopHtml(): string {
  const rows = runningRows();
  if (!rows.length) return `<p class="status-pop-title">${escapeHtml(panesText('panes.run.popTitleEmpty'))}</p><p class="lair-model-note">${escapeHtml(panesText('panes.run.popNone'))}</p>`;
  return `<p class="status-pop-title">${escapeHtml(panesText('panes.run.popTitle'))}</p><ul class="status-run-list">`
    + rows.map(row => `<li><button type="button" class="status-run-row" data-session="${escapeHtml(row.id)}">${engineBrand(row.engine, 12)}`
      + `<span class="status-run-title">${escapeHtml(row.title || panesText('panes.run.untitled'))}</span><span class="status-run-state">${escapeHtml(row.text)}</span></button></li>`).join('') + '</ul>';
}

function placePop() {
  if (!pop || !bar) return;
  const anchor = popAnchor();
  const width = pop.el.offsetWidth;
  const rect = anchor?.getBoundingClientRect();
  if (fromHeader(pop.what)) {
    // Place 6px below the header button with right edges aligned.
    const top = rect ? rect.bottom + 6 : 44;
    const wantRight = rect ? rect.right - width : 8;
    pop.el.style.left = `${Math.round(Math.max(8, Math.min(wantRight, window.innerWidth - width - 8)))}px`;
    pop.el.style.top = `${Math.round(top)}px`;
    pop.el.style.bottom = 'auto';
    pop.el.style.maxHeight = `${Math.max(120, Math.round(window.innerHeight - top - 16))}px`;
    return;
  }
  pop.el.style.top = 'auto';
  const barTop = bar.getBoundingClientRect().top;
  const wantLeft = rect ? (pop.what.kind === 'engine' ? rect.right - width : rect.left) : 8;
  pop.el.style.left = `${Math.round(Math.max(8, Math.min(wantLeft, window.innerWidth - width - 8)))}px`;
  pop.el.style.bottom = `${Math.round(window.innerHeight - barTop + 6)}px`;
  pop.el.style.maxHeight = `${Math.max(120, Math.round(barTop - 16))}px`;
}

/** Manual quota check progress includes button lock, spinner and status. Apply paint per button after full popover content redraw. */
const limitBusy = createBusyGroup({
  delay: SLOW_CHECK_DELAY,
  root: () => pop?.el ?? document,
  status: from => from.closest<HTMLElement>('.status-acct') ?? from.parentElement,
});
/** Keep buttons locked after completion until renderPopup reflects actual status. */
const stayLocked = () => false;
/** Count active manual indicators. Skip paint after redraw at zero. */
let limitRuns = 0;
/** Completion callbacks for pending checks. Release subscriptions and timers on closure or disconnection. */
const limitWaiters = new Set<() => void>();
const LIMIT_WAIT_MAX_MS = 120_000;
const releaseLimitWaits = (): void => { for (const finish of [...limitWaiters]) finish(); };

function limitsChecking(engine: EngineId, account?: string): boolean {
  const info = infoOf(engine);
  return Boolean((account ? info?.accounts?.find(view => view.id === account)?.limits : info?.limits)?.checking);
}

/** Wait for both request response and account quota completion via state subscriptions alone without polling. */
function waitForLimits(engine: EngineId, account: string | undefined, sent: Promise<void>): Promise<void> {
  return new Promise<void>(resolve => {
    let received = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let off: (() => void) | undefined;
    const finish = (): void => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      off?.();
      off = undefined;
      limitWaiters.delete(finish);
      resolve();
    };
    const check = (): void => { if (received && !limitsChecking(engine, account)) finish(); };
    off = onStateAccepted(check);
    limitWaiters.add(finish);
    timer = setTimeout(finish, LIMIT_WAIT_MAX_MS);
    sent.then(() => { received = true; check(); }, finish);
  });
}

function paintLimitButtons(): void {
  if (!pop || pop.what.kind !== 'engine') return;
  const engine = pop.what.engine;
  pop.el.querySelectorAll<HTMLElement>('[data-act="recheck"],[data-act="recheck-account"]').forEach(el => {
    const account = el.dataset.act === 'recheck-account' ? el.dataset.account : undefined;
    limitBusy.paint(`${engine}:${account ?? ''}`, 'recheck', el, stayLocked);
  });
}

/** Show recheck progress until both request and quota lookup complete. Release progress before redrawing the popover. */
function recheckLimits(engine: EngineId, info: EngineInfo, account?: string): void {
  if (!refreshLimits(engine, info, account, true)) return;
  const sent = limitsPending(engine, account);
  if (!sent) return;
  limitRuns++;
  void limitBusy.run(`${engine}:${account ?? ''}`, 'recheck', async step => {
    renderPopup();
    paintLimitButtons();
    await step(engineText('engines.progress.checkingLimits'), waitForLimits(engine, account, sent));
  }, { manual: true }).finally(() => {
    limitRuns--;
    // Keep released buttons disabled per stayLocked. Clear comparison cache to force one actual state render even for identical HTML.
    if (pop) pop.html = '';
    renderPopup();
  });
}

/** Focus restoration target after recheck loses focus while disabled during lookup. */
let refocusRecheck = '';

/** Reposition only on opening, content changes or moved bar layout. Width and window size changes call placePop separately. */
function renderPopup(moved = false) {
  if (!pop) return;
  const live = isLive();
  if (!live) releaseLimitWaits();
  // Do not open list popovers during disconnection.
  if (pop.what.kind === 'running' && (!live || !mounted.has('running'))) { closePop(); return; }
  const anchor = popAnchor();
  if (pop.what.kind !== 'running' && !anchor) {
    // Disabling connection hides the header button and closes the popover. Restore internal focus to command search then composer to avoid dropping to body.
    const hadFocus = pop.el.contains(document.activeElement);
    closePop();
    if (hadFocus) {
      document.getElementById('palette-btn')?.focus({ preventScroll: true });
      if (document.activeElement === document.body) document.getElementById('prompt-input')?.focus({ preventScroll: true });
    }
    return;
  }
  if (anchor && anchor !== popAnchorEl && popHandle) {
    // Notify the component of replacement anchors after chip redraws.
    popAnchorEl = anchor;
    popHandle.rebind(anchor);
    if (!popHandle?.open) return;
  }
  if (pop.what.kind === 'resources') {
    // resources-popover.ts patches only changed content. Here position only on opening and bar layout changes without rebuilding.
    if (moved || pop.html === '') { pop.html = 'resources'; placePop(); }
    return;
  }
  const html = pop.what.kind === 'engine' ? enginePopHtml(pop.what.engine, live) : pop.what.kind === 'context' ? contextPopHtml(live) : pop.what.kind === 'zoom' ? zoomPopHtml() : pop.what.kind === 'remote' ? remotePopHtml() : runningPopHtml();
  const changed = html !== pop.html;
  if (changed) {
    const act = (document.activeElement as HTMLElement | null)?.closest?.('[data-act],[data-session]') as HTMLElement | null;
    const focusKey = act && pop.el.contains(act) ? (act.dataset.act ? `[data-act="${act.dataset.act}"]${act.dataset.account ? `[data-account="${act.dataset.account}"]` : ''}` : `[data-session="${act.dataset.session}"]`) : '';
    pop.html = html;
    pop.el.innerHTML = html;
    if (limitRuns) paintLimitButtons();
    const target = focusKey ? pop.el.querySelector<HTMLButtonElement>(focusKey) : null;
    if (target?.disabled) {
      // Focus the popover while the button is disabled and return focus to it once enabled.
      pop.el.focus();
      refocusRecheck = focusKey.startsWith('[data-act="recheck') ? focusKey : '';
    } else target?.focus();
  }
  if (refocusRecheck) {
    const button = pop.el.querySelector<HTMLButtonElement>(refocusRecheck);
    const active = document.activeElement;
    // Leave focus alone if the user moved it elsewhere meanwhile.
    if (active !== pop.el && active !== document.body) refocusRecheck = '';
    else if (button && !button.disabled) { button.focus(); refocusRecheck = ''; }
  }
  if (changed || moved) placePop();
}

function pollForPop(what: PopKind) {
  if (what.kind !== 'engine' || !isLive()) return;
  const info = infoOf(what.engine);
  if (!info) return;
  // Check default and extra accounts under the five-minute rule when opening a chip popover.
  refreshLimits(what.engine, info);
  pollAccounts(what.engine);
}

function togglePop(what: PopKind) {
  // The open-resources shortcut can activate hidden buttons. Skip opening when the bar or resource cell is hidden.
  if (what.kind === 'resources' && !pop && (prefs.off || !shown('resources') || !current.right.some(cell => cell.id === 'resources'))) return;
  const same = pop && pop.what.kind === what.kind && (what.kind !== 'engine' || (pop.what.kind === 'engine' && pop.what.engine === what.engine))
    && (what.kind !== 'remote' || (pop.what.kind === 'remote' && pop.what.from === what.from));
  const focusEl = popAnchor();
  closePop();
  refocusRecheck = '';
  remoteError = '';
  if (same) { focusEl?.focus(); return; }
  const el = node('div', 'skills-popover lair-status-pop');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', what.kind === 'engine' ? panesText('panes.limit.name', { engine: ENGINE_LABELS[what.engine] }) : what.kind === 'context' ? panesText('panes.context.popTitle') : what.kind === 'zoom' ? panesText('panes.zoom.title') : what.kind === 'remote' ? panesText('panes.remote.title') : what.kind === 'resources' ? panesText('panes.res.title') : panesText('panes.run.popTitle'));
  if (what.kind === 'resources') el.classList.add('is-resources');
  el.tabIndex = -1;
  el.addEventListener('change', event => { zoomPopChange(event.target); });
  el.addEventListener('click', event => {
    const target = event.target as HTMLElement;
    if (remoteClick(target) || zoomPopClick(target) || contextClick(target)) return;
    const row = target.closest<HTMLElement>('[data-session]');
    if (row) { const id = row.dataset.session!; closePop(); revealSession(id); return; }
    const resetButton = target.closest<HTMLButtonElement>('[data-act="reset-credit"]');
    if (resetButton) {
      // Confirm irreversible use via useResetCredit. Never send when offline or disabled.
      if (resetButton.disabled || !isLive() || pop?.what.kind !== 'engine') return;
      const engine = pop.what.engine;
      const info = infoOf(engine);
      const id = resetButton.dataset.account ?? 'default';
      if (!info) return;
      if (id === 'default') { if (resetCreditOffered(info.limits)) void useResetCredit(engine, 'default', loginName(engine, 'panes.limit.popDefault'), info, info.limitResetsAt); return; }
      const view = info.accounts?.find(item => item.id === id);
      if (view && resetCreditOffered(view.limits)) void useResetCredit(engine, id, view.name, accountProbe(info, view), view.limitResetsAt);
      return;
    }
    if (target.closest('[data-act="recheck"]') && pop?.what.kind === 'engine') {
      const info = infoOf(pop.what.engine);
      if (info) recheckLimits(pop.what.engine, info);
    }
    // Recheck only one account.
    const account = target.closest<HTMLElement>('[data-act="recheck-account"]');
    if (account && pop?.what.kind === 'engine') {
      const info = infoOf(pop.what.engine);
      const view = info?.accounts?.find(item => item.id === account.dataset.account);
      if (info && view && accountReady(view)) recheckLimits(pop.what.engine, accountProbe(info, view), view.id);
    }
  });
  document.body.append(el);
  pop = { el, what, html: '' };
  const anchor = popAnchor();
  anchor?.setAttribute('aria-expanded', 'true');
  const handle = anchor ? openPopover({
    anchor, content: el, place: placePop,
    onClose: () => {
      const closing = popAnchor();
      releaseLimitWaits();
      resourcesHandle?.dispose();
      resourcesHandle = null;
      el.remove();
      pop = null;
      popHandle = null;
      popAnchorEl = null;
      refocusRecheck = '';
      closing?.setAttribute('aria-expanded', 'false');
      // On resource popover closure stop two-second reads immediately and return to cell polling or off.
      syncResourcesPoll();
    },
  }) : null;
  if (!anchor || !handle) {
    anchor?.setAttribute('aria-expanded', 'false');
    el.remove();
    pop = null;
    return;
  }
  popHandle = handle;
  popAnchorEl = anchor;
  if (what.kind === 'resources') {
    resourcesHandle = mountResourcesPopover(el, { close: closePop });
    syncResourcesPoll();
  }
  pollForPop(what);
  renderPopup();
  el.focus();
  scheduleTick();
}

function closePop() {
  popHandle?.close();
}

// ---------------------------------------------------------------------------
// Cell visibility checkboxes in the shared context-menu.ts menu.
// ---------------------------------------------------------------------------
export function toggleCell(id: string) {
  prefs.hidden = prefs.hidden.includes(id) ? prefs.hidden.filter(item => item !== id) : [...prefs.hidden, id];
  savePrefs();
  if (!shown(id) && popupCell() === id && !fromHeader(pop?.what)) closePop();
  contentKey = '';
  renderStatusBar();
}

/** Whether the entire status bar is enabled. */
export function statusBarOn(): boolean { return !prefs.off; }

/** Toggleable cells and current visibility shared by the menu and settings. */
export function statusBarCells(): Array<{ id: string; label: string; checked: boolean }> {
  if (!bar) return [];
  const cell = (label: string, id: string) => ({ id, label, checked: shown(id) });
  return [
    ...(window.lair?.remote.mode !== 'remote' ? [cell(panesText('panes.menu.remote'), 'remote')] : []),
    cell(panesText('panes.menu.set'), 'set'),
    cell(panesText('panes.menu.running'), 'running'),
    cell(panesText('panes.menu.resources'), 'resources'),
    ...(['cpu', 'memory', 'gpu', 'disk'] as const).map(part => cell(panesText('panes.menu.resPart', { part: panesText(`panes.res.${part}`) }), `res-${part}`)),
    cell(panesText('panes.menu.context'), 'context'),
    ...(uiZoomUsable() ? [cell(panesText('panes.menu.zoom'), 'zoom')] : []),
    ...limitEngines().filter(engine => { const info = infoOf(engine); return Boolean(info && (subscription(info) || (info.accounts ?? []).some(accountReady))); })
      .map(engine => cell(panesText('panes.menu.engineLimits', { engine: ENGINE_LABELS[engine] }), cellOfEngine(engine))),
  ];
}

/**
 * context-menu-panels.ts registers cell visibility groups on '#status-bar' for right-click, Shift+F10 and the menu key.
 * Return null when disabled. Use checkboxes and close existing popovers on opening as before.
 */
export function statusBarMenuGroups(): MenuGroup[] | null {
  if (!bar || prefs.off) return null;
  closePop();
  const cells: MenuItem[] = statusBarCells().map(cell => ({ label: cell.label, checked: cell.checked, run: () => { toggleCell(cell.id); bar?.focus(); } }));
  return [cells, [{ label: panesText('panes.menu.hide'), run: () => { setOff(true); bar?.focus(); } }]];
}

// ---------------------------------------------------------------------------
// Visibility toggles
// ---------------------------------------------------------------------------
function applyOff() {
  document.documentElement.dataset.statusBar = prefs.off ? 'off' : 'on';
  if (bar) bar.hidden = prefs.off;
  const toggle = document.getElementById('status-bar-toggle') as HTMLInputElement | null;
  if (toggle) toggle.checked = !prefs.off;
}

function setOff(off: boolean) {
  prefs.off = off;
  savePrefs();
  applyOff();
  if (off) { if (!fromHeader(pop?.what)) closePop(); closeContextMenu(); window.clearTimeout(tick); tick = undefined; eligibleKey = ''; syncResourcesPoll(); return; }
  // Reenabling the bar also triggers a check.
  contentKey = '';
  fitKeyPrev = '';
  eligibleKey = '';
  renderStatusBar();
}

export function wireStatusBar() {
  if (wired) return;
  bar = document.getElementById('status-bar');
  if (!bar) return;
  prefs = loadPrefs();
  bar.setAttribute('aria-label', shellText('shell.statusBar.aria'));
  bar.tabIndex = 0;
  leftEl = node('div', 'status-left');
  rightEl = node('div', 'status-right');
  bar.replaceChildren(leftEl, rightEl);
  wired = true;
  applyOff();

  // Shared '#status-bar' registration in context-menu-panels.ts handles right-click, Shift+F10 and the menu key.
  const toggle = document.getElementById('status-bar-toggle') as HTMLInputElement | null;
  toggle?.addEventListener('change', () => setOff(!toggle.checked));

  // Reselect reduction level only on bar width changes.
  new ResizeObserver(() => {
    if (!bar || prefs.off) return;
    const width = bar.clientWidth;
    if (width === lastWidth) return;
    lastWidth = width;
    fitNow();
    placePop();
  }).observe(bar);
  // Redraw on web offline flag or remote window connection changes.
  new MutationObserver(() => renderStatusBar()).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  onInputOpenChange(() => renderStatusBar());
  // Sync set cells on name, count or active set changes. Unsubscribe on teardown.
  const offSets = onSetsChange(() => renderStatusBar());
  window.addEventListener('pagehide', offSets, { once: true });
  // Check when visible again, on focus and every 15 minutes while visible.
  const wake = () => { if (document.hidden) { window.clearTimeout(tick); tick = undefined; return; } pollLimits(); renderStatusBar(); };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('focus', wake);
  window.setInterval(() => { if (!document.hidden) pollLimits(); }, POLL_MS);
  // Redraw only when resource changes affect displayed text. Unsubscribe and stop reading on teardown.
  let resourcesKey = '';
  const offResources = onResourcesChange(() => {
    const key = resourcesOn() ? resourcesCellView(resourceParts())?.key ?? '' : '';
    if (key === resourcesKey) return;
    resourcesKey = key;
    renderStatusBar();
  });
  window.addEventListener('pagehide', () => { offResources(); setPollMode('off'); }, { once: true });

  // One per window lifetime. Remove click handlers and menu registrations on teardown.
  const button = remoteBtn();
  if (button) {
    releaseRemoteQuick = wireRemoteQuick({ button, incoming: incomingState, openIncoming: () => togglePop({ kind: 'remote', from: 'header' }), onOpenChange: () => renderRemoteBtn() });
    window.addEventListener('pagehide', () => { releaseRemoteQuick?.(); releaseRemoteQuick = null; }, { once: true });
  }
  // Desktop header computer pill and list in remote-switcher.ts. Release subscriptions and registrations on teardown.
  const releaseSwitcher = wireRemoteSwitcher({ connectNew: openConnectNew });
  if (releaseSwitcher) window.addEventListener('pagehide', releaseSwitcher, { once: true });
  // Desktop conversation menu route for sending to another computer via send-to-computer.ts. Unsubscribe on teardown.
  const releaseSendTo = wireDesktopSendToComputer();
  if (releaseSendTo) window.addEventListener('pagehide', releaseSendTo, { once: true });
  // Read remote access status once then redraw only on notifications. Remote windows omit this cell.
  if (window.lair?.remote && window.lair.remote.mode !== 'remote') {
    window.lair.remote.onHostStatus(next => { remote = next; renderStatusBar(); });
    void window.lair.remote.host({ kind: 'status' }).then(result => { remote = result.status; renderStatusBar(); }, () => undefined);
  }
  renderStatusBar();
}
