// Local and remote update cards and web requests awaiting review.
import { wireLocal } from '../../shared/i18n/wire.js';
import { type UpdateStatus, type RequestReceiptView } from '../../shared/contracts.js';
import type { ReleaseChanges } from '../../shared/release-notes.js';
import { renderChangesList, setReleaseHistorySources, wireReleaseNotes } from '../release-notes-view.js';
import { syncComposer } from '../composer.js';
import { isWebClient } from '../web-notify.js';
import { uiLocale } from '../../shared/i18n/core.js';
import { updateReasonText } from '../backend-text.js';
import { t as spText } from '../../shared/i18n/settings-panels.js';
import type { RemoteConnection } from '../../remote/shared.js';
import { confirmDialog, toast } from '../modals.js';
import { closeContextMenu, contextMenuTarget, registerContextMenu, type MenuGroup, type MenuItem } from '../context-menu.js';
import { t as shellText } from '../../shared/i18n/shell.js';
import { t as webText } from '../../shared/i18n/web.js';
import { guestLinked, inputOpen, onInputOpenChange } from '../view-only.js';
import { hostSupports } from '../host-features.js';
import { active, app, drafts as sessionDrafts, focusedPane, openSession, paneSession, refreshAllAndWait, scheduleRender, setPending } from '../state.js';
import { messageOf, node } from '../util.js';
import { openSettings, settingsOpen, onSettingsClose, onSettingsShown } from '../settings-view.js';
import { el } from './viewer.js';
import { syncReadyNotice, wireUpdateNotices } from './update-notice.js';
import { drawPairRow, hidePairRow, keepsApplyError, pairFailure, pairPlan, pairWaiting } from './update-pair.js';

/**
 * Shared web/bridge-prepared.ts row menu reads only in-memory data attributes without host calls.
 * Dispatch events to rows since the web connection bundle cannot exchange functions directly with this menu registry.
 */
function preparedRowMenu(row: HTMLElement): MenuGroup[] | null {
  const kind = row.dataset.kind;
  if (!row.dataset.requestId || (kind !== 'waiting' && kind !== 'sent' && kind !== 'unclear')) return null;
  const send = (action: 'open' | 'copy' | 'discard' | 'dismiss') => () => { row.dispatchEvent(new CustomEvent('lair-prepared-row', { detail: { action } })); };
  const groups: MenuGroup[] = [[{ label: webText('web.prepared.menu.open'), icon: 'arrow-square-out', run: send('open') }]];
  if (row.dataset.hasText) groups.push([{ label: webText('web.prepared.copy'), icon: 'copy', run: send('copy') }]);
  groups.push([kind === 'waiting'
    ? { label: webText('web.prepared.discard'), icon: 'trash', danger: true, run: send('discard') }
    : { label: webText('web.prepared.dismiss'), icon: 'x', run: send('dismiss') }]);
  return groups;
}

function applyPreparedHint(item: RequestReceiptView): void {
  // Restore only unsent prepared requests including attachment-only ones. Otherwise just open the chat.
  if (item.state !== 'prepared') return;
  openSession(item.sessionId, undefined, 'human');
  void refreshAllAndWait().then(async () => {
    const text = item.text ?? '';
    const attachmentIds = item.attachmentIds ?? [];
    const revision = item.draftRevision ?? 0;
    // Open the target chat first and ask before replacing differing drafts, attachments or pending retries. Cancellation leaves the chat open unchanged.
    const current = sessionDrafts.get(item.sessionId);
    const waiting = app.pending.get(item.sessionId);
    const shown = paneSession(focusedPane());
    const nowAttachments = shown?.id === item.sessionId ? (shown.pendingAttachments ?? []).map(file => file.id) : [];
    const otherWaiting = waiting !== undefined && waiting.requestId !== item.requestId;
    const hasOwn = Boolean(current?.text.trim()) || nowAttachments.length > 0 || otherWaiting;
    const differs = (current?.text ?? '') !== text || JSON.stringify(nowAttachments) !== JSON.stringify(attachmentIds) || otherWaiting;
    if (hasOwn && differs && !await confirmDialog({ title: webText('web.prepared.replace.title'), body: webText('web.prepared.replace.body'),
      confirmLabel: webText('web.prepared.replace.confirm'), danger: true, defaultCancel: true })) return;
    // Reread drafts after waiting. Never lower the current revision. Use the original request revision only when sending.
    const state = sessionDrafts.get(item.sessionId);
    if (state) state.text = text;
    else sessionDrafts.receive(item.sessionId, { text, revision });
    setPending(item.sessionId, {
      requestId: item.requestId,
      text,
      draftRevision: revision,
      attachmentIds: item.attachmentIds ?? [],
    });
    syncComposer();
    scheduleRender();
    toast(spText('settingsPanels.preparedHint'), 6000);
  });
}

// ---------------------------------------------------------------------------
// Version and updates
// ---------------------------------------------------------------------------

/** Main process update state for this app. Null on web. */
let ownUpdate: UpdateStatus | null = null;
/** Remote update snapshot. Control requires advertised remote-update support and enabled input. Otherwise display only. */
let hostUpdate: UpdateStatus | undefined;
/** Independent action locks for local (own) and connected (host) computers. */
const updateBusy = { own: false, host: false };
/** Identify the target. Only upd in remote mode refers to the connected computer. */
const slotOf = (prefix: string): 'own' | 'host' => (prefix === 'upd' && window.lair.remote.mode === 'remote' ? 'host' : 'own');
/** Lock for this section. */
const busyOf = (prefix: string) => updateBusy[slotOf(prefix)];
/** Section restarting. Show restart preparation from click through completion. */
const applying = { own: false, host: false };
/** Keep the last restart error under each row until retry or leaving download and preparation phases. */
const applyError: { own?: string; host?: string } = {};
/** Remote version snapshot for row B in connected windows. */
let hostVersionCopy: string | undefined;
let hostIdentity: { version: string; build: string } | undefined;
/** One remote progress timer only during download, checking or verification. Track active reads to prevent overlap. */
let hostUpdatePoll: ReturnType<typeof setInterval> | undefined;
let hostUpdateReading: number | undefined;
let hostLinkGeneration = 0;
/** Row B rendered offline. Read its state directly once on reconnect. */
let hostLinkLost = false;
/** Silently check once per window when one side has an update and the other remains unchecked. */
let otherSideAsked = false;
/** Track transition to Restart per prefix to prevent repeated download clicks from restarting immediately. Redraw alone never resets it. */
const applySince = new Map<string, { name: UpdateButtonName | null; at: number; waited: boolean }>();
const APPLY_SETTLE_MS = 1000;
const applySettling = (prefix: string): boolean => { const since = applySince.get(prefix); return since?.name === 'apply' && Date.now() - since.at < APPLY_SETTLE_MS; };

/** Show remote controls only in remote mode with advertised support and input enabled. Older versions and view-only connections can only observe. */
const hostUpdateControl = () => window.lair.remote.mode === 'remote' && hostSupports('remote-update') && inputOpen();

const updateTime = (iso: string) => { const at = new Date(iso); return Number.isNaN(at.getTime()) ? iso : at.toLocaleString(uiLocale()); };

/** Show just now within a minute, then elapsed minutes, hours or days using one unit. */
function updateAgo(iso: string): string {
  const at = new Date(iso).getTime();
  if (Number.isNaN(at)) return iso;
  const minutes = Math.floor((Date.now() - at) / 60000);
  if (minutes < 1) return spText('settingsPanels.update.agoNow');
  const relative = new Intl.RelativeTimeFormat(uiLocale(), { numeric: 'always' });
  if (minutes < 60) return relative.format(-minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relative.format(-hours, 'hour');
  return relative.format(-Math.floor(hours / 24), 'day');
}

function updateResultText(status: UpdateStatus): string {
  const result = status.lastResult;
  if (!result) return '';
  const when = `${updateTime(result.at)} · `;
  const detail = `${result.reason ? spText('settingsPanels.update.reasonPart', { reason: updateReasonText(result.reason, result.why) }) : ''}${result.logPath ? spText('settingsPanels.update.logPart', { path: result.logPath }) : ''}${result.previousPath ? spText('settingsPanels.update.previousPart', { path: result.previousPath }) : ''}`;
  if (result.outcome === 'updated') return spText('settingsPanels.update.updated', { when, build: result.toBuild });
  if (result.outcome === 'rolled-back') return spText('settingsPanels.update.rolledBack', { when, build: result.toBuild, detail });
  if (result.outcome === 'held') return spText('settingsPanels.update.held', { when, detail });
  // A reason may indicate replacement itself failed. Avoid assuming the new version launched.
  if (result.reason) return spText('settingsPanels.update.unconfirmed', { when, detail });
  return spText('settingsPanels.update.notVerified', { when, detail });
}

type UpdateButtonName = 'check' | 'download' | 'cancel' | 'apply' | 'folder';
/** One status line with colored dot, one button and a preparation progress bar. Hide phase names and badges. */
interface UpdateLine {
  text: string;
  tone: 'ok' | 'busy' | 'action' | 'error' | 'neutral';
  button: UpdateButtonName | null;
  /** Labels for check, download, apply and cancel. Default cancel to Stop and keep folder fixed. */
  label?: string;
  /** percent shows known download progress and wait shows indeterminate progress. */
  bar?: 'percent' | 'wait';
  percent?: number;
}

/** While restarting replace the Restart row text with progress in the caller to keep updateLine pure. */
function withRestarting(line: UpdateLine, restarting: boolean): UpdateLine {
  if (!restarting || line.button !== 'apply') return line;
  return { ...line, text: spText('settingsPanels.update.line.restarting'), tone: 'busy' };
}

/** Shell-quote installation arguments in single quotes, escaping embedded apostrophes by closing, backslash-escaping and reopening for safe pasted paths with spaces or parentheses. */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Map off, idle, checking, available, downloading, verifying, ready, applying and error to one line. Share wording for download and verification. */
function updateLine(status: UpdateStatus): UpdateLine {
  const check = { button: 'check' as const, label: spText('settingsPanels.update.btn.check') };
  // Prioritize queue status and Stop since lock-deferred checks can occur anywhere checks are accepted outside download, verification and application.
  if (status.waiting && (status.phase === 'idle' || status.phase === 'checking' || status.phase === 'available' || status.phase === 'ready' || status.phase === 'error')) {
    return { text: spText(status.waiting === 'install' ? 'settingsPanels.update.line.finishingWait' : 'settingsPanels.update.line.otherWindowWait'), tone: 'busy', button: 'cancel', label: spText('settingsPanels.update.btn.cancelCheck') };
  }
  switch (status.phase) {
    case 'off': return { text: spText('settingsPanels.update.line.off', { reason: status.disabledReason ? wireLocal(status.disabledReasonI18n, status.disabledReason) : spText('settingsPanels.update.offDefault') }), tone: 'neutral', button: null };
    case 'idle': case 'checking':
      if (status.phase === 'checking') return { text: spText('settingsPanels.update.line.checking'), tone: 'busy', button: null };
      // Show confirmed past operations only in the result row below. Show the latest feed check and observations here.
      if (status.startupUpdate === 'observing') return { text: spText('settingsPanels.update.line.observing'), tone: 'busy', ...check };
      if (status.lastCheckedAt) return { text: spText('settingsPanels.update.line.idleChecked', { ago: updateAgo(status.lastCheckedAt) }), tone: 'ok', ...check };
      return { text: spText('settingsPanels.update.line.idleNever'), tone: 'neutral', ...check };
    // Linux link mode with a download URL saves to Downloads and offers installation instructions and folder access. Users install manually.
    case 'available': if (status.available?.savedPath) {
      const file = status.available.savedPath.split(/[\\/]/).pop() ?? '';
      return {
        text: status.available.linkReason === 'sandbox'
          ? spText('settingsPanels.update.line.savedSandbox', { version: status.available.version, file })
          : spText('settingsPanels.update.line.savedDeb', { version: status.available.version, path: shellQuote(`./${file}`) }),
        tone: 'ok', button: 'folder',
      };
    }
    if (status.available?.downloadUrl) return {
      text: status.available.linkReason === 'sandbox'
        ? spText('settingsPanels.update.line.availableSandbox', { version: status.available.version })
        : spText('settingsPanels.update.line.availableLink', { version: status.available.version }),
      tone: 'action', button: 'download', label: spText('settingsPanels.update.btn.get'),
    };
    return {
      // Use display versions and reserve release sequence for advanced details. Omit version wording when unavailable.
      text: status.available?.version
        ? spText('settingsPanels.update.line.availableVersion', { version: status.available.version })
        : spText('settingsPanels.update.line.availableUnknown'),
      tone: 'action', button: 'download', label: spText('settingsPanels.update.btn.update'),
    };
    case 'downloading': {
      const progress = status.progress;
      if (progress && progress.total > 0) {
        const percent = Math.min(100, Math.floor(progress.received / progress.total * 100));
        return { text: spText('settingsPanels.update.line.preparingPercent', { percent }), tone: 'busy', button: 'cancel', bar: 'percent', percent };
      }
      return { text: spText('settingsPanels.update.line.preparing'), tone: 'busy', button: 'cancel', bar: 'wait' };
    }
    case 'verifying': return { text: spText('settingsPanels.update.line.preparing'), tone: 'busy', button: null, bar: 'wait' };
    case 'ready': return status.canApply
      ? { text: spText('settingsPanels.update.line.readyApply'), tone: 'ok', button: 'apply', label: spText('settingsPanels.update.btn.restart') }
      : { text: spText('settingsPanels.update.line.readyManual'), tone: 'ok', button: 'folder' };
    // No active path sets applying. Display only finalization if received.
    case 'applying': return { text: spText('settingsPanels.update.line.finishing'), tone: 'busy', button: null };
    // Retry the operation identified by failed from main. Show raw errors only in Details without parsing.
    case 'error': return status.failed === 'download'
      ? { text: spText('settingsPanels.update.line.error'), tone: 'error', button: 'download', label: spText('settingsPanels.update.btn.retry') }
      : { text: spText('settingsPanels.update.line.error'), tone: 'error', button: 'check', label: spText('settingsPanels.update.btn.retry') };
  }
}

/** Write text, visibility and attributes only on change to avoid redundant two-second remote redraws. */
const setText = (node: HTMLElement, text: string) => { if (node.textContent !== text) node.textContent = text; };
const setHidden = (node: HTMLElement, hidden: boolean) => { if (node.hidden !== hidden) node.hidden = hidden; };

/** Create and attach missing elements. Lazily create both update notices once without HTML placeholders. */
function updateExtra(id: string, make: () => HTMLElement, place: (made: HTMLElement) => void): HTMLElement {
  const found = document.getElementById(id);
  if (found) return found;
  const made = make();
  made.id = id;
  place(made);
  return made;
}

/** Open change URLs externally or toggle inline text below the row. */
function openUpdateNotes(link: HTMLElement, body: HTMLElement) {
  const text = link.dataset.notes ?? '';
  if (/^https?:\/\/\S+$/.test(text)) {
    if (isWebClient()) window.open(text, '_blank', 'noopener');
    else void window.lair.terminal.openLink(text).catch(reason => toast(`${spText('settingsPanels.update.openNotesFailed')} ${messageOf(reason)}`, 4000));
    return;
  }
  const open = body.hidden;
  setText(body, text);
  setHidden(body, !open);
  link.setAttribute('aria-expanded', String(open));
}

/** Cache latest highlights per section across downloads and restart waits when available is cleared. */
const keptChanges = new Map<string, ReleaseChanges>();
const KEEP_CHANGES_PHASES: readonly UpdateStatus['phase'][] = ['available', 'downloading', 'verifying', 'ready', 'applying'];

/** Show the first three ordered release highlights and a link to all below the row. Suppress the legacy link when present. Return visibility. */
function fillUpdateChanges(prefix: string, status: UpdateStatus, sharedChanges?: ReleaseChanges): boolean {
  // When available exists its changes are authoritative, including empty, and replace cache. Reuse cache only while available is absent during download or waiting.
  let changes: ReleaseChanges | undefined;
  if (status.available) {
    changes = status.available.changes;
    if (changes) keptChanges.set(prefix, changes); else keptChanges.delete(prefix);
  } else if (KEEP_CHANGES_PHASES.includes(status.phase) && status.phase !== 'available') changes = keptChanges.get(prefix);
  else keptChanges.delete(prefix);
  const host = updateExtra(`${prefix}-changes`, () => node('div', 'rn-changes'), made => {
    const after = document.getElementById(`${prefix}-notes-body`) ?? document.getElementById(`${prefix}-cancel`);
    (after ?? el(`${prefix}-note`)).after(made);
  });
  renderChangesList(host, changes?.version === sharedChanges?.version ? undefined : changes);
  return !host.hidden;
}

/** Only for downloadable updates show a small first-launch history format warning below the row if applicable and a changes link beside status if present. Add no buttons. */
function fillUpdateExtras(prefix: string, status: UpdateStatus) {
  const info = status.phase === 'available' ? status.available : undefined;
  const state = el(`${prefix}-state`);
  const row = el(`${prefix}-note`).parentElement;
  if (!row) return;
  const store = updateExtra(`${prefix}-store-note`, () => node('span', 'cv-desc lair-wrap'), made => { el(`${prefix}-note`).after(made); });
  setText(store, info?.storeChanges ? spText('settingsPanels.update.storeChangesNote') : '');
  setHidden(store, !store.textContent);
  const body = updateExtra(`${prefix}-notes-body`, () => node('span', 'cv-desc lair-wrap upd-selectable'), made => { made.hidden = true; store.after(made); });
  const link = updateExtra(`${prefix}-notes-link`, () => {
    const made = node('button', 'sv2-link upd-notes-link') as HTMLButtonElement;
    made.type = 'button';
    made.setAttribute('aria-expanded', 'false');
    made.addEventListener('click', () => openUpdateNotes(made, body));
    return made;
  }, made => { state.after(made); });
  // Prefer per-version changes and fall back to the raw release text link only when missing.
  const hasChanges = fillUpdateChanges(prefix, status);
  const notes = hasChanges ? '' : info?.notes.trim() ?? '';
  link.dataset.notes = notes;
  setText(link, spText('settingsPanels.update.notesLink'));
  setHidden(link, !notes);
  // Update expanded release text via setText if changed. Collapse for missing text or URLs.
  if (!body.hidden) {
    if (!notes || /^https?:\/\/\S+$/.test(notes)) { body.hidden = true; link.setAttribute('aria-expanded', 'false'); }
    else setText(body, notes);
  }
}

/** Render one update row. A false interactive flag makes remote status view-only. controlNote explains remote controls. */
function fillUpdateCard(prefix: string, status: UpdateStatus, interactive: boolean, controlNote = '', pair?: { version: string | undefined; plan: ReturnType<typeof pairPlan> }, lost = false) {
  const phase = status.phase;
  const slot = slotOf(prefix);
  const line = withRestarting(updateLine(status), applying[slot]);
  // Disable this restart while both await restart to enforce remote-first order.
  const waitingPair = pairWaiting(ownUpdate) && (slot === 'own' || ownUpdate?.pair?.hostId === window.lair.remote.hostId);
  const retry = prefix === 'upd2' ? pairFailure(status) : '';
  const busy = updateBusy[slot];
  // Timestamp only transitions to Restart. Use zero after a lock-wait Stop button since download did not just finish.
  const since = applySince.get(prefix);
  const waitedNow = Boolean(status.waiting);
  if (!since) applySince.set(prefix, { name: line.button, at: 0, waited: waitedNow });
  else {
    if (since.name !== line.button) {
      const fromWait = since.name === 'cancel' && since.waited;
      since.name = line.button;
      since.at = line.button === 'apply' && !fromWait ? Date.now() : 0;
    }
    since.waited = waitedNow;
  }
  // Include remote computer and version in connected row B when pair exists.
  setText(el(`${prefix}-state`), pair
    ? (pair.version ? spText('settingsPanels.update.pair.hostLine', { version: pair.version, line: line.text }) : spText('settingsPanels.update.pair.hostLineNoVersion', { line: line.text }))
    : line.text);
  const dot = el(`${prefix}-dot`);
  if (dot.dataset.tone !== line.tone) dot.dataset.tone = line.tone;
  const names: UpdateButtonName[] = ['check', 'download', 'cancel', 'apply', 'folder'];
  for (const name of names) {
    const button = el<HTMLButtonElement>(`${prefix}-${name}`);
    const on = interactive && line.button === name && !(pair && waitingPair && name === 'apply');
    setHidden(button, !on);
    // Disable all remote buttons including Stop while disconnected. Otherwise only Stop bypasses locking.
    const disabled = (on && (lost || (busy && name !== 'cancel'))) || (name === 'apply' && waitingPair);
    if (button.disabled !== disabled) button.disabled = disabled;
    // With a primary action for both computers show remote-only download and restart as secondary.
    const lowered = (pair?.plan === 'both-get' && name === 'download')
      || ((pair?.plan === 'both-get' || pair?.plan === 'both-ready') && name === 'apply');
    if (name === 'download' || name === 'apply') {
      button.classList.toggle('btn-primary', !lowered);
      button.classList.toggle('btn-ghost', lowered);
    }
    if (on && retry && name === 'apply') setText(button, spText('settingsPanels.update.pair.ownRestart'));
    else if (on && pair && name === 'apply') setText(button, spText('settingsPanels.update.pair.hostRestart'));
    else if (lowered) setText(button, spText('settingsPanels.update.pair.hostOnly'));
    else if (on && name === 'cancel') setText(button, line.label ?? shellText('shell.stopBtn.title'));
    else if (on && line.label && (name === 'check' || name === 'download' || name === 'apply')) setText(button, line.label);
  }
  // Show percentage during download and indeterminate progress without aria-valuenow during verification.
  const bar = el(`${prefix}-prog-bar`);
  const fill = el(`${prefix}-prog-fill`);
  setHidden(bar, !line.bar);
  if (line.bar === 'percent' && line.percent !== undefined) {
    bar.classList.remove('is-wait');
    const width = `${line.percent}%`;
    if (fill.style.width !== width) fill.style.width = width;
    if (bar.getAttribute('aria-valuenow') !== String(line.percent)) bar.setAttribute('aria-valuenow', String(line.percent));
  } else if (line.bar === 'wait') {
    bar.classList.add('is-wait');
    if (fill.style.width) fill.style.width = '';
    bar.removeAttribute('aria-valuenow');
  }
  const note = el(`${prefix}-note`);
  const failedApply = applyError[slot] || retry;
  setText(note, lost ? spText('settingsPanels.update.lostNote')
    : interactive ? (failedApply ? failedApply : phase === 'ready' && status.canApply ? controlNote : '')
    : spText('settingsPanels.update.remoteNote'));
  setHidden(note, !note.textContent);
  // Keep raw lastError only in collapsed Details.
  const more = el<HTMLDetailsElement>(`${prefix}-error-more`);
  const failed = phase === 'error';
  setHidden(more, !failed);
  if (!failed && more.open) more.open = false;
  setText(el(`${prefix}-error-text`), failed ? status.lastError ?? spText('settingsPanels.update.errorUnknown') : '');
  const auto = el<HTMLInputElement>(`${prefix}-auto`);
  // When unavailable show updates as off on About regardless of preference. Preserve stored value and change handling.
  const autoChecked = status.autoCheck && !(prefix === 'upd' && phase === 'off');
  if (auto.checked !== autoChecked) auto.checked = autoChecked;
  const autoDisabled = !interactive || phase === 'off' || busy || lost;
  if (auto.disabled !== autoDisabled) auto.disabled = autoDisabled;
  const autoReason = document.getElementById(`${prefix}-auto-reason`);
  if (autoReason) {
    setText(autoReason, prefix === 'upd' && phase === 'off' ? spText('settingsPanels.update.autoOffReason') : '');
    setHidden(autoReason, !autoReason.textContent);
  }
  fillUpdateExtras(prefix, status);
  const result = updateResultText(status);
  setText(el(`${prefix}-result`), result);
  setHidden(el(`${prefix}-row-result`), !result);
}

/**
 * Shared update row menu registered by context-menu-panels.ts for upd (app or remote) and upd2 (local).
 * Synchronously read cached state only. Activate existing buttons to preserve behavior and target connection.
 * Only one button is visible so the menu keeps checking available even with an update pending.
 */
export function updateRowMenuGroups(row: Element): MenuGroup[] | null {
  // For the paired local row mirror visible buttons without host calls.
  if (row.id === 'update-pair-row') {
    const why = row.querySelector('#update-pair-state')?.textContent ?? '';
    const shown = Array.from(row.querySelectorAll<HTMLButtonElement>('button')).filter(button => !button.hidden);
    return shown.length ? [shown.map(button => ({ label: button.textContent ?? '', disabled: button.disabled ? why : undefined, run: () => { button.click(); } }))] : null;
  }
  const prefix = row.id === 'upd2-row-state' ? 'upd2' : 'upd';
  const remote = window.lair.remote.mode === 'remote';
  const status = prefix === 'upd2' ? (remote && !isWebClient() ? ownUpdate : null) : (remote ? hostUpdate : ownUpdate);
  const interactive = prefix === 'upd2' || !remote || hostUpdateControl();
  if (!status || !interactive || status.phase === 'off') return null;
  const line = updateLine(status);
  const working = status.phase === 'checking' || status.phase === 'downloading' || status.phase === 'verifying' || status.phase === 'applying' || Boolean(status.waiting);
  const press = (name: UpdateButtonName) => () => { el<HTMLButtonElement>(`${prefix}-${name}`).click(); };
  const busy = busyOf(prefix);
  const busyWhy = working ? line.text : busy ? spText('settingsPanels.update.line.checking') : undefined;
  const items: MenuItem[] = [{ label: spText('settingsPanels.update.btn.check'), disabled: busyWhy, run: press('check') }];
  const primary = line.button === 'download' || line.button === 'apply' || line.button === 'folder' || (line.button === 'check' && status.phase === 'error');
  if (primary && line.button) {
    const label = line.button === 'folder' ? shellText('shell.updFolder') : line.label;
    if (label) items.push({ label, disabled: busy ? busyWhy : undefined, run: press(line.button) });
  }
  return [items];
}

/** Poll remote progress every two seconds since about.update reports only phase changes. Stop at phase end, hiding or disconnect. */
function syncHostUpdatePoll() {
  const phase = hostUpdate?.phase;
  const want = hostUpdateControl() && (phase === 'checking' || phase === 'downloading' || phase === 'verifying') && el('update-card').getClientRects().length > 0;
  if (!want) { stopHostUpdatePoll(); return; }
  if (hostUpdatePoll !== undefined) return;
  hostUpdatePoll = setInterval(() => { void readHostUpdate(true); }, 2000);
}

/** Immediately stop polling on settings close, disconnect or hiding. */
function stopHostUpdatePoll() {
  if (hostUpdatePoll !== undefined) { clearInterval(hostUpdatePoll); hostUpdatePoll = undefined; }
}

/** Reconcile a single two-second timer when settings navigation reveals updates again. */
export function resumeHostUpdatePoll(): void { syncHostUpdatePoll(); }

/** For fromTimer recheck visibility immediately before requesting. If settings closed stop polling without reading. */
async function readHostUpdate(fromTimer = false) {
  const generation = hostLinkGeneration;
  if (hostUpdateReading === generation) return;
  if (fromTimer && el('update-card').getClientRects().length === 0) { stopHostUpdatePoll(); return; }
  hostUpdateReading = generation;
  try {
    const status = await window.lair.remote.guest({ kind: 'update', action: 'status' }) as UpdateStatus | null;
    // Use the direct result as the snapshot and render it.
    if (generation === hostLinkGeneration && status && matchesHostBuild(status)) { hostUpdate = status; renderUpdate(); }
  } catch {
    // After disconnect wait for UI state on reconnect before rereading.
    if (generation === hostLinkGeneration) stopHostUpdatePoll();
  } finally { if (hostUpdateReading === generation) hostUpdateReading = undefined; }
}

const matchesHostBuild = (status: UpdateStatus) => !hostIdentity?.build || status.current.build === hostIdentity.build;

/** Accept row B snapshots but retain direct download progress when sparse snapshot values are missing or lower. */
function takeHostCopy(copy: UpdateStatus): UpdateStatus {
  const mine = hostUpdate?.progress;
  if (copy.phase === 'downloading' && hostUpdate?.phase === 'downloading' && mine && (!copy.progress || copy.progress.received < mine.received)) return { ...copy, progress: mine };
  return copy;
}

/** Version settings control the local app locally and control or display the remote host on web or remote windows. Connected desktop clients get a separate local section. */
export function renderUpdate(hostStatus?: UpdateStatus, hostVersion?: string) {
  if (hostStatus && matchesHostBuild(hostStatus)) hostUpdate = takeHostCopy(hostStatus);
  if (hostVersion !== undefined) hostVersionCopy = hostVersion;
  const remote = window.lair.remote.mode === 'remote';
  // Label offline B state as last known and disable controls. The connection listener reads directly once on reconnect.
  const lost = remote && !guestLinked();
  if (lost) hostLinkLost = true;
  const web = isWebClient();
  // Clear retained restart errors after leaving download and preparation phases.
  if (!keepsApplyError(ownUpdate?.phase)) applyError.own = undefined;
  if (!keepsApplyError(hostUpdate?.phase)) applyError.host = undefined;
  const shown = remote ? hostUpdate : ownUpdate;
  const control = remote && hostUpdateControl();
  // Only connected desktop windows add the paired local row. Keep web and local windows unchanged.
  const paired = remote && !web;
  const version = hostIdentity?.version || hostVersionCopy;
  if (remote && version) setText(el('about-name'), spText('settingsPanels.about.name', { version }));
  // Show only display versions here. Keep release sequence and build in advanced settings.ts details.
  const own = paired ? ownUpdate : null;
  const plan = paired && own ? pairPlan({ host: hostUpdate, own, hostControl: control, waiting: pairWaiting(ownUpdate) }) : 'own';
  setHidden(el('update-card'), !shown);
  setHidden(el('upd-row-auto'), !shown);
  if (shown) fillUpdateCard('upd', shown, !remote || control,
    control && plan === 'own' ? spText('settingsPanels.update.remoteControlNote') : '',
    paired ? { version, plan } : undefined, lost);
  else setHidden(el('upd-prog-bar'), true);
  // Hide only local update rows. The version row in the same card stays visible.
  for (const id of ['upd2-row-state', 'upd2-row-auto']) setHidden(el(id), !own);
  if (!own) setHidden(el('upd2-row-result'), true);
  if (own) {
    fillUpdateCard('upd2', own, true);
    drawPairRow({
      plan, host: hostUpdate, own, line: withRestarting(updateLine(own), applying.own || own.pair?.phase === 'applying'), version: window.lair.appInfo.version,
      busy: updateBusy, ownError: applyError.own, press: id => { el<HTMLButtonElement>(id).click(); },
    });
    if (document.getElementById('update-pair-note')) fillUpdateChanges('update-pair', own, shown ? keptChanges.get('upd') : undefined);
  } else if (paired) hidePairRow();
  syncUpdateDot();
  const local = downloaded(ownUpdate) ? ownUpdate : undefined;
  const other = control && !lost && downloaded(hostUpdate) ? hostUpdate : undefined;
  const target = local ?? other;
  const versionReady = target?.available?.version ?? '';
  const both = plan === 'both-ready' && !lost;
  const manual = target && updateLine(target).button === 'folder';
  const label = manual ? spText('settingsPanels.update.details')
    : both ? spText('settingsPanels.update.pair.bothRestart')
    : !local ? spText('settingsPanels.update.pair.hostRestart')
    : paired ? spText('settingsPanels.update.pair.ownRestart') : spText('settingsPanels.update.now');
  const busy = both ? updateBusy.own || updateBusy.host : local ? updateBusy.own : updateBusy.host;
  syncReadyNotice(pairWaiting(ownUpdate) ? '' : versionReady, label, busy,
    spText(manual ? 'settingsPanels.update.manual' : 'settingsPanels.update.install', { version: versionReady }), () => {
      if (manual) {
        openSettings(local && paired ? { page: 'about-device' } : { page: 'data-about' });
        return;
      }
      void requestRestart(both ? 'both' : local && paired ? 'upd2' : 'upd');
    });
  syncHostUpdatePoll();
  // Supply About update history with highlights for the displayed app (remote in connected windows) and remote current release entries.
  setReleaseHistorySources({
    host: remote,
    ...(shown?.available?.changes ? { latest: { changes: shown.available.changes, publishedAt: shown.available.publishedAt } } : {}),
    ...(remote && shown?.currentNotes ? { current: shown.currentNotes } : {}),
  });
  // If only one side has a known update, silently check the unchecked side once per window via asynchronous IPC without recursion or repetition.
  if (paired && own && !otherSideAsked) {
    const fresh = (status: UpdateStatus | null | undefined) => status?.phase === 'available' || status?.phase === 'ready';
    const unchecked = (status: UpdateStatus | null | undefined, other: UpdateStatus | null | undefined) => status?.phase === 'idle'
      && (!status.lastCheckedAt || Date.parse(status.lastCheckedAt) < Date.parse(other?.available?.publishedAt ?? ''));
    if (fresh(hostUpdate) && unchecked(own, hostUpdate)) { otherSideAsked = true; void checkOtherSide('upd'); }
    else if (fresh(own) && control && unchecked(hostUpdate, own)) { otherSideAsked = true; void checkOtherSide('upd2'); }
  }
}

function downloaded(status: UpdateStatus | null | undefined): boolean {
  return !status?.waiting && (status?.phase === 'ready' || (status?.phase === 'available' && !!status.available?.savedPath));
}

/** Even with settings closed reflect only remote download completion and reset transitions across the row. */
export function syncUpdateDot(hostStatus?: UpdateStatus): void {
  const remote = window.lair.remote.mode === 'remote';
  if (remote && hostStatus && matchesHostBuild(hostStatus)) {
    const prev = hostUpdate;
    hostUpdate = takeHostCopy(hostStatus);
    if (!settingsOpen() && (downloaded(prev) !== downloaded(hostUpdate)
        || (downloaded(hostUpdate) && prev?.available?.build !== hostUpdate.available?.build))) {
      renderUpdate();
      return;
    }
  }
  const ready = (status: UpdateStatus | null | undefined) => status?.phase === 'available' || status?.phase === 'ready';
  const hostDot = remote && !isWebClient() && hostUpdateControl() && ready(hostUpdate);
  el('settings-btn').classList.toggle('has-update', ready(ownUpdate) || hostDot);
  document.body.classList.toggle('has-app-update', remote ? hostUpdateControl() && downloaded(hostUpdate) : downloaded(ownUpdate));
  document.body.classList.toggle('has-device-update', remote && downloaded(ownUpdate));
}

/** When users check or download on one side, directly check the other once only if idle or error. No lock, recursion or failure notice. */
async function checkOtherSide(pressed: 'upd' | 'upd2') {
  if (window.lair.remote.mode !== 'remote' || isWebClient()) return;
  const quiet = (status: UpdateStatus | null | undefined) => status?.phase === 'idle' || status?.phase === 'error';
  try {
    if (pressed === 'upd') {
      if (!quiet(ownUpdate)) return;
      const status = await window.lair.update.check();
      if (status) { ownUpdate = status; renderUpdate(); }
    } else {
      if (!hostUpdateControl() || !quiet(hostUpdate)) return;
      const generation = hostLinkGeneration;
      const status = await window.lair.remote.guest({ kind: 'update', action: 'check' }) as UpdateStatus | null;
      if (status && generation === hostLinkGeneration && matchesHostBuild(status)) { hostUpdate = status; renderUpdate(); }
    }
  } catch { /* Silently ignore secondary check failures. */ }
}

function setOwnUpdate(status: UpdateStatus | null) {
  ownUpdate = status;
  renderUpdate();
}

type RestartTarget = 'upd' | 'upd2' | 'both';
let requestRestart: (target: RestartTarget) => Promise<void>;
function wireUpdate() {
  wireUpdateNotices();
  // Web has no local app. Wire only remote buttons and never call window.lair.update.
  const web = isWebClient();
  if (!web) {
    void window.lair.update.status().then(setOwnUpdate, () => undefined);
    window.lair.update.onStatus(setOwnUpdate);
  }
  /** Disabling moves focus to body. If still unfocused afterward restore the button or first visible row button if hidden. Preserve deliberate focus moves. */
  const restoreUpdateFocus = (id: string, card: Element | null) => {
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const usable = (button: HTMLButtonElement | null) => button !== null && !button.disabled && !button.closest('[hidden]') && button.offsetParent !== null;
    const same = document.getElementById(id) as HTMLButtonElement | null;
    const target = usable(same) ? same : Array.from(card?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(usable);
    target?.focus({ preventScroll: true });
  };
  /** apply indicates restart. Show progress in that section and retain failure reasons inline. */
  const act = async (run: () => Promise<UpdateStatus | void>, failure: string, host = false, apply = false): Promise<void> => {
    const slot = host ? 'host' : 'own';
    if (updateBusy[slot]) return;
    const pressed = document.activeElement;
    const refocus = pressed instanceof HTMLButtonElement && /^upd2?-(check|download|apply|folder)$/.test(pressed.id) ? { id: pressed.id, card: pressed.closest('#update-card, #upd2-row-state') } : null;
    const generation = hostLinkGeneration;
    updateBusy[slot] = true;
    if (apply) { applyError[slot] = undefined; applying[slot] = true; }
    renderUpdate();
    try {
      const status = await run();
      if (status) {
        if (!host) ownUpdate = status;
        else if (generation === hostLinkGeneration && matchesHostBuild(status)) hostUpdate = status;
      }
    } catch (reason) {
      toast(`${failure} ${messageOf(reason)}`, 6000);
      if (apply) applyError[slot] = `${failure} ${messageOf(reason)}`;
    }
    finally { updateBusy[slot] = false; applying[slot] = false; renderUpdate(); if (refocus) restoreUpdateFocus(refocus.id, refocus.card); }
  };
  /** Local and remote automatic check saves return state plus saved. On failure only notify since returned state is authoritative. */
  const settleAuto = (result: unknown): UpdateStatus | undefined => {
    const status = result as (UpdateStatus & { saved?: boolean }) | null | undefined;
    if (!status) return undefined;
    if (status.saved === false) toast(spText('settingsPanels.update.autoFailed'), 6000);
    return status;
  };
  /** Route remote clicks to the host instead of window.lair.update. Show folder paths and delegate restart checks and guidance to bridge and remote window. */
  const hostAct = (action: 'check' | 'download' | 'auto' | 'folder' | 'apply', failure: string, on?: boolean) => act(async () => {
    const result = await window.lair.remote.guest({ kind: 'update', action, ...(on === undefined ? {} : { on }) });
    if (action === 'folder') {
      const path = (result as { path?: unknown } | null)?.path;
      // Report the location of files downloaded in link mode.
      if (typeof path === 'string' && path) toast(path === hostUpdate?.available?.savedPath ? spText('settingsPanels.update.hostSaved', { path }) : spText('settingsPanels.update.hostFolder', { path }), 10000);
      return undefined;
    }
    if (action === 'auto') return settleAuto(result);
    return action === 'apply' ? undefined : result as UpdateStatus | undefined;
  }, failure, true, action === 'apply');
  const forHost = (prefix: string) => slotOf(prefix) === 'host';
  // Reuse restart handling. Discard the original choice if version or connection changes during confirmation.
  let confirming = false;
  let confirmedPair = false;
  requestRestart = async target => {
    const retry = () => toast(spText('settingsPanels.update.retryRestart'));
    if (confirming || pairWaiting(ownUpdate)) return retry();
    const both = target === 'both';
    const remote = window.lair.remote.mode === 'remote';
    const host = both || forHost(target);
    const generation = hostLinkGeneration;
    const ownBuild = ownUpdate?.available?.build;
    const hostBuild = hostUpdate?.available?.build;
    const valid = () => !pairWaiting(ownUpdate) && generation === hostLinkGeneration
      && (!both || pairPlan({ host: hostUpdate, own: ownUpdate, hostControl: hostUpdateControl(), waiting: false }) === 'both-ready')
      && (!host || (guestLinked() && hostUpdateControl() && !updateBusy.host && hostUpdate?.available?.build === hostBuild && hostUpdate && updateLine(hostUpdate).button === 'apply'))
      && ((!both && host) || (!updateBusy.own && ownUpdate?.available?.build === ownBuild && ownUpdate && updateLine(ownUpdate).button === 'apply'));
    if (!valid()) return retry();
    confirming = true;
    try {
      const connected = remote || await window.lair.remote.host({ kind: 'status' }).then(result => (result.status.connected ?? 0) > 0, () => true);
      const running = (!remote || host) && app.snapshot?.sessions.some(session =>
        (session.status !== 'idle' && active(session.status)) || session.delegating || session.workingSince);
      if (connected || running) {
        const body = [running && spText('settingsPanels.update.running'), both && spText('settingsPanels.update.pair.bothRestartNote'),
          connected && spText('settingsPanels.update.disconnect')].filter(Boolean).join('\n');
        const confirmLabel = both ? spText('settingsPanels.update.pair.bothRestart')
          : host ? spText('settingsPanels.update.pair.hostRestart') : remote ? spText('settingsPanels.update.pair.ownRestart') : spText('settingsPanels.update.now');
        if (!await confirmDialog({ title: spText(both ? 'settingsPanels.update.askBoth' : 'settingsPanels.update.ask'), body,
          confirmLabel, cancelLabel: spText('settingsPanels.update.later'), defaultCancel: true })) return;
      }
      if (!valid()) return retry();
      if (both) {
        confirmedPair = true;
        try { el<HTMLButtonElement>('update-pair-primary').click(); }
        finally { confirmedPair = false; }
      } else if (host) await hostAct('apply', spText('settingsPanels.update.applyFailed'));
      else await act(() => window.lair.update.apply(), spText('settingsPanels.update.applyFailed'), false, true);
    } finally { confirming = false; }
  };
  // Paired rows share a download and restart button. Show guidance only when both devices are ready.
  const beforePair = (event: Event) => {
    if (confirmedPair || !(event.target instanceof Element) || !event.target.closest('#update-pair-primary')) return;
    if (pairPlan({ host: hostUpdate, own: ownUpdate, hostControl: hostUpdateControl(), waiting: pairWaiting(ownUpdate) }) !== 'both-ready') return;
    event.stopImmediatePropagation();
    void requestRestart('both');
  };
  el('settings-panel').addEventListener('click', beforePair, true);
  window.addEventListener('pagehide', () => el('settings-panel').removeEventListener('click', beforePair, true), { once: true });
  for (const prefix of ['upd', 'upd2'] as const) {
    el(`${prefix}-check`).addEventListener('click', () => {
      void (forHost(prefix) ? hostAct('check', spText('settingsPanels.update.checkFailed')) : act(() => window.lair.update.check(), spText('settingsPanels.update.checkFailed')));
      void checkOtherSide(prefix === 'upd' ? 'upd' : 'upd2');
    });
    el(`${prefix}-download`).addEventListener('click', () => {
      // Link mode uses the same download IPC to save in Downloads.
      void (forHost(prefix) ? hostAct('download', spText('settingsPanels.update.downloadFailed')) : act(() => window.lair.update.download(), spText('settingsPanels.update.downloadFailed')));
      void checkOtherSide(prefix === 'upd' ? 'upd' : 'upd2');
    });
    // Always send Stop independently of duplicate download prevention.
    el(`${prefix}-cancel`).addEventListener('click', () => {
      if (forHost(prefix)) {
        const generation = hostLinkGeneration;
        void (window.lair.remote.guest({ kind: 'update', action: 'cancel' }) as Promise<UpdateStatus | null>).then(status => {
          if (status && generation === hostLinkGeneration && matchesHostBuild(status)) { hostUpdate = status; renderUpdate(); }
        },
          reason => toast(spText('settingsPanels.update.cancelFailed', { reason: messageOf(reason) }), 6000));
        return;
      }
      window.lair.update.cancel().then(status => { if (status) { ownUpdate = status; renderUpdate(); } }, reason => toast(spText('settingsPanels.update.cancelFailed', { reason: messageOf(reason) }), 6000));
    });
    el(`${prefix}-apply`).addEventListener('click', () => {
      // Ignore repeated clicks for one second after download changes the button to Restart.
      if (applySettling(prefix)) return;
      void requestRestart(prefix);
    });
    el(`${prefix}-folder`).addEventListener('click', () => {
      void (forHost(prefix) ? hostAct('folder', spText('settingsPanels.update.folderFailed')) : act(() => window.lair.update.openFolder(), spText('settingsPanels.update.folderFailed')));
    });
    el<HTMLInputElement>(`${prefix}-auto`).addEventListener('change', event => {
      const on = (event.currentTarget as HTMLInputElement).checked;
      void (forHost(prefix) ? hostAct('auto', spText('settingsPanels.update.autoFailed'), on) : act(async () => settleAuto(await window.lair.update.setAutoCheck(on)), spText('settingsPanels.update.autoFailed')));
    });
  }
}

export function wireUpdateStart() {
  wireUpdate();
  // About update history with collapsible groups and a shared group header menu for copying release contents.
  wireReleaseNotes();
  // One shared web/bridge-prepared.ts request menu registration covers right-click, Shift+F10 and long press.
  registerContextMenu({ selector: '.lair-web-prepared-row[data-request-id]', longPress: true, build: row => preparedRowMenu(row as HTMLElement) });
  // Close the list's menu on redraw or close to remove stale row actions.
  document.addEventListener('lair-prepared-rerender', () => {
    if (contextMenuTarget()?.closest('.lair-web-prepared')) closeContextMenu();
  });
}

export function wireUpdateRemote() {
  if (window.lair?.remote.mode === 'remote') {
    window.lair.remote.onEvent((channel, value) => {
      if (channel === 'lair:open-session' && typeof value === 'string') {
        openSession(value, undefined, 'human');
        scheduleRender();
        return;
      }
      if (channel === 'lair:prepared-hint' && value && typeof value === 'object' && typeof (value as RequestReceiptView).sessionId === 'string') {
        applyPreparedHint(value as RequestReceiptView);
      }
    });
  }
}

export function wireUpdateAbout() {
  // Reconcile polling when returning to About from another settings page.
  onSettingsShown(resumeHostUpdatePoll);
  // Stop B progress polling immediately on settings close since closed settings no longer render.
  const stopClose = onSettingsClose(stopHostUpdatePoll);
  const paired = window.lair?.remote.mode === 'remote' && !isWebClient();
  let linked = false;
  const stopConnection = paired ? window.lair.remote.onConnection((state: RemoteConnection) => {
    const nextLinked = state.phase === 'connected' && state.permission !== null;
    if (linked === nextLinked && (!nextLinked || hostIdentity?.build === state.hostBuild)) return;
    linked = nextLinked;
    hostLinkGeneration++;
    if (linked) {
      hostIdentity = { version: state.hostVersion, build: state.hostBuild };
      if (hostUpdate && !matchesHostBuild(hostUpdate)) {
        hostUpdate = undefined;
        keptChanges.delete('upd');
      }
      void readHostUpdate();
    }
    renderUpdate();
  }) : undefined;
  // Redraw on connection changes and read B directly once after reconnect. Unsubscribe on leaving the page.
  const stopLink = window.lair?.remote.mode === 'remote' ? onInputOpenChange(() => {
    if (hostLinkLost && guestLinked()) { hostLinkLost = false; if (!paired) void readHostUpdate(); }
    renderUpdate();
  }) : undefined;
  window.addEventListener('pagehide', () => { stopClose(); stopLink?.(); stopConnection?.(); stopHostUpdatePoll(); }, { once: true });
}
