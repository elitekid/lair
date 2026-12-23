// Browser evidence on result cards records agent actions without implying app verification.
// Click to expand thumbnails with URLs and times. Click a thumbnail for full size.
import { chatRefDisplay } from './chat-ref-display.js';
import { icon } from './icon-render.js';
import type { Session, Turn, TurnBrowserStep } from '../shared/contracts.js';
import type { BrowserRecordExportBridge } from '../shared/web-gap-bridge.js';
import { GUEST_FEATURE_BROWSER_RECORD_EXPORT } from '../remote/shared.js';
import { hostOfUrl, openTurnTab } from './browser-panel.js';
import { hostSupports } from './host-features.js';
import { } from './view-only.js';
import { openContextMenu, type MenuItem } from './context-menu.js';
import { confirmDialog, toast } from './modals.js';
import { captureItem, openConversationItem } from './image-gallery.js';
import { app } from './state.js';
import { messageOf, node } from './util.js';
import { BROWSER_STEP_LABEL_KEYS, BROWSER_STEP_REASON_LABEL_KEY } from '../shared/preview-agent.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/browser.js';
import { t as commonText } from '../shared/i18n/common.js';
import { coverWindowButtons } from './window-cover.js';

const SHOWN_MAX = 20;
/** Expanded requests stay open across card redraws. */
const opened = new Set<string>();

/** Omit zero counts for steps, captures, actions, blocked navigations and takeovers. Return empty text if all are zero. */
export function browserEvidenceText(turn: Turn): string {
  const browser = turn.browser;
  if (!browser) return '';
  const parts = [browser.steps?.length ? t('browser.evidence.steps', { n: browser.steps.length }) : '', browser.captures.length ? t('browser.evidence.captures', { n: browser.captures.length }) : '',
    browser.actions ? t('browser.evidence.actions', { n: browser.actions }) : '', browser.blocked ? t('browser.evidence.blocked', { n: browser.blocked }) : '',
    browser.handoffs ? t('browser.evidence.handoffs', { n: browser.handoffs }) : '']
    .filter(Boolean);
  return parts.length ? t('browser.evidence.summary', { parts: parts.join(' · ') }) : '';
}

async function capture(session: Session, turn: Turn, captureId: string, thumb: boolean): Promise<string> {
  const { dataUrl } = await window.lair.request({ kind: 'browser-capture', sessionId: session.id, turnId: turn.id, captureId, ...(thumb ? { thumb: true } : {}) });
  return dataUrl;
}

/** Open the selected capture first and allow browsing others from the same turn. */
function showLarge(session: Session, turn: Turn, shot: NonNullable<Turn['browser']>['captures'][number], thumb: string | undefined, opener: HTMLElement) {
  openConversationItem(session.id, turn.id, 'browser-evidence', captureItem(session.id, turn.id, shot.id, shot.url, thumb), opener);
}

function timeText(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const REPLAY_MS = 1200;
const outcomeLabel = (key: string): string | undefined => t.has(`browser.evidence.outcome.${key}`) ? t(`browser.evidence.outcome.${key}` as 'browser.evidence.outcome.done') : undefined;
const humanEndLabel = (key: string): string | undefined => t.has(`browser.evidence.humanEnd.${key}`) ? t(`browser.evidence.humanEnd.${key}` as 'browser.evidence.humanEnd.done') : undefined;
const noImageLabel = (key: string): string | undefined => t.has(`browser.evidence.noImage.${key}`) ? t(`browser.evidence.noImage.${key}` as 'browser.evidence.noImage.external') : undefined;

function isHumanOp(step: TurnBrowserStep): boolean { return step.op === 'handoff-start' || step.op === 'handoff-end' || step.op === 'takeover-start' || step.op === 'takeover-end'; }

/** For user takeover steps the backend stores the label as op for the UI to translate. */
function stepLabel(step: TurnBrowserStep): string {
  if (!Object.hasOwn(BROWSER_STEP_LABEL_KEYS, step.op)) return chatRefDisplay(step.label);
  if (step.op === 'handoff-start' && step.reason) {
    // Older records have masked reference digits or truncated sentences.
    const reason = chatRefDisplay(step.reason)
      .replace(/@\[((?:\\[\\[\]]|[^\\[\]\n])*)\]\(chat:[a-f0-9•-]*(?:\)|$)/g, (_match, title: string) => `@${title.replace(/\\([\\[\]])/g, '$1')}`)
      .replace(/(^|\s)chat:[a-f0-9•-]{8,}(?=[\s.,)]|$)/g, '$1@…');
    return t(BROWSER_STEP_REASON_LABEL_KEY, { reason });
  }
  return t(BROWSER_STEP_LABEL_KEYS[step.op as keyof typeof BROWSER_STEP_LABEL_KEYS]);
}

function outcomeText(step: TurnBrowserStep): string {
  if (step.op === 'handoff-start') return t('browser.evidence.handoffStart');
  if (step.op === 'takeover-start') return t('browser.evidence.takeoverStart');
  if (step.op === 'takeover-end') return humanEndLabel(step.outcome) ?? step.outcome;
  if (step.op === 'handoff-end') return humanEndLabel(step.outcome) ?? step.outcome;
  return outcomeLabel(step.outcome) ?? step.outcome;
}

function noImageText(step: TurnBrowserStep): string {
  if (step.noImage === 'human') return isHumanOp(step) ? t('browser.evidence.noImage.humanTurn') : t('browser.evidence.noImage.humanTab');
  return (step.noImage && noImageLabel(step.noImage)) || t('browser.evidence.noImage.default');
}

/** Action recording viewer uses .lightbox. Left/right step through, Space toggles playback and Esc closes. */
function showRecord(session: Session, turn: Turn, opener: HTMLElement) {
  const steps = turn.browser?.steps ?? [];
  if (!steps.length) return;
  const cache = new Map<string, Promise<string>>();
  const load = (step: TurnBrowserStep): Promise<string> | null => {
    if (!step.image) return null;
    let found = cache.get(step.image.id);
    if (!found) { found = capture(session, turn, step.image.id, false); cache.set(step.image.id, found); }
    return found;
  };
  const box = node('div', 'lightbox rc-record');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', t('browser.evidence.record.aria'));
  const close = node('button', 'lightbox-close');
  close.innerHTML = icon('x', 18);
  close.type = 'button';
  close.setAttribute('aria-label', commonText('common.close'));
  const panel = node('div', 'rc-record-panel');
  const stage = node('div', 'rc-record-stage');
  const meta = node('div', 'rc-record-meta');
  const line = node('div', 'rc-record-line');
  const where = node('div', 'rc-record-url');
  meta.append(line, where);
  const controls = node('div', 'rc-record-controls');
  const button = (label: string) => { const b = node('button', 'rc-record-btn', label); b.type = 'button'; return b; };
  const prev = button(t('browser.evidence.record.prev'));
  const play = button(t('browser.evidence.record.play'));
  const next = button(t('browser.evidence.record.next'));
  controls.append(prev, play, next);
  panel.append(stage, meta, controls);
  box.append(panel, close);

  let index = 0;
  let seq = 0;
  let timer: number | null = null;
  const stopPlay = () => { if (timer !== null) { window.clearInterval(timer); timer = null; } play.textContent = t('browser.evidence.record.play'); };
  const marker = (point: { x: number; y: number }) => {
    const dot = node('span', 'rc-record-point');
    dot.style.left = `${point.x * 100}%`;
    dot.style.top = `${point.y * 100}%`;
    dot.title = t('browser.evidence.record.point');
    dot.setAttribute('aria-label', t('browser.evidence.record.point'));
    return dot;
  };
  const placeholder = (text: string) => { stage.replaceChildren(node('div', 'rc-record-empty', text)); };
  const render = (step: TurnBrowserStep, url: string) => {
    const wrap = node('div', 'rc-record-shot');
    const image = node('img');
    image.alt = t('browser.evidence.record.screen', { label: stepLabel(step) });
    image.src = url;
    wrap.append(image);
    if (!step.moved && step.point) {
      if (step.to) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'rc-record-link');
        const edge = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        edge.setAttribute('x1', `${step.point.x * 100}%`);
        edge.setAttribute('y1', `${step.point.y * 100}%`);
        edge.setAttribute('x2', `${step.to.x * 100}%`);
        edge.setAttribute('y2', `${step.to.y * 100}%`);
        const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
        title.textContent = t('browser.evidence.record.point');
        svg.append(title, edge);
        wrap.append(svg);
      }
      wrap.append(marker(step.point));
      if (step.to) wrap.append(marker(step.to));
    }
    stage.replaceChildren(wrap);
  };
  const show = (to: number) => {
    index = Math.max(0, Math.min(steps.length - 1, to));
    const step = steps[index]!;
    const mine = ++seq;
    const parts = [`${index + 1}/${steps.length}`, timeText(step.at), stepLabel(step), outcomeText(step)];
    if (step.moved) parts.push(t('browser.evidence.record.moved'));
    line.textContent = parts.filter(Boolean).join(' · ');
    where.textContent = step.url;
    where.title = step.url;
    prev.disabled = index === 0;
    next.disabled = index === steps.length - 1;
    if (next.disabled) stopPlay();
    const current = load(step);
    if (!current) placeholder(noImageText(step));
    else {
      placeholder(t('browser.evidence.record.loading'));
      current.then(url => { if (mine === seq) render(step, url); }).catch(() => { if (mine === seq) placeholder(t('browser.evidence.record.erased')); });
    }
    const after = steps[index + 1];
    if (after) load(after)?.catch(() => undefined);
  };
  let uncover: () => void = () => undefined;
  const finish = () => {
    stopPlay();
    seq += 1;
    uncover();
    box.remove();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('keyup', onKeyUp, true);
    if (opener.isConnected) opener.focus();
  };
  const toggle = () => {
    if (timer !== null) { stopPlay(); return; }
    if (index >= steps.length - 1) return;
    play.textContent = t('browser.evidence.record.pause');
    timer = window.setInterval(() => show(index + 1), REPLAY_MS);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); stopPlay(); show(index - 1); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); event.stopPropagation(); stopPlay(); show(index + 1); }
    else if (event.key === ' ') { event.preventDefault(); event.stopPropagation(); if (!event.repeat) toggle(); }
  };
  // Prevent Space from triggering a keyup click even on a focused button.
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === ' ') { event.preventDefault(); event.stopPropagation(); }
  };
  close.addEventListener('click', finish);
  prev.addEventListener('click', () => { stopPlay(); show(index - 1); });
  next.addEventListener('click', () => { stopPlay(); show(index + 1); });
  play.addEventListener('click', toggle);
  box.addEventListener('click', event => { if (event.target === box) finish(); });
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('keyup', onKeyUp, true);
  document.body.append(box);
  uncover = coverWindowButtons();
  show(0);
  play.focus();
}

/**
 * Download recordings locally via the web bridge when available. In a connected desktop window, if the host advertises browser-record-export,
 * use the local main process save flow (remote.guest). Return the downloaded filename or null on cancellation.
 */
function recordExporter(): BrowserRecordExportBridge['exportBrowserRecord'] | undefined {
  const web = (window.lair as unknown as BrowserRecordExportBridge).exportBrowserRecord;
  if (typeof web === 'function') return web;
  if (window.lair.remote.mode !== 'remote' || window.lair.appInfo.version === 'web' || !hostSupports(GUEST_FEATURE_BROWSER_RECORD_EXPORT)) return undefined;
  return async (sessionId, turnId) => {
    const name = await window.lair.remote.guest({ kind: 'export-browser-record', sessionId, turnId });
    return typeof name === 'string' ? name : null;
  };
}

function actions(session: Session, turn: Turn): HTMLElement | null {
  const steps = turn.browser?.steps ?? [];
  const dropped = turn.browser?.stepsDropped ?? 0;
  if (!steps.length && !dropped) return null;
  const wrap = node('div', 'rc-browser-actions');
  if (steps.length) {
    const row = node('div', 'rc-browser-buttons');
    const view = node('button', 'rc-file-btn', t('browser.evidence.record.view'));
    view.type = 'button';
    view.addEventListener('click', () => showRecord(session, turn, view));
    row.append(view);
    if (window.lair.remote.mode === 'local') {
      const save = node('button', 'rc-file-btn', t('browser.evidence.record.save'));
      save.type = 'button';
      save.title = t('browser.evidence.record.saveWarn');
      save.disabled = app.backendUnavailable;
      save.addEventListener('click', () => {
        if (save.disabled) return;
        save.disabled = true;
        void confirmDialog({ title: t('browser.evidence.record.confirmTitle'), body: t('browser.evidence.record.confirmBody'), confirmLabel: commonText('common.save') })
          .then(ok => ok ? window.lair.changes({ kind: 'save-browser-record', sessionId: session.id, turnId: turn.id })
            .then(result => toast(t('browser.evidence.record.saved', { name: result.saved?.name ?? t('browser.evidence.record.fileFallback') }), 4000)) : undefined)
          .catch(reason => toast(t('browser.evidence.record.saveFailed', { reason: messageOf(reason) }), 4000))
          .finally(() => { save.disabled = app.backendUnavailable; });
      });
      row.append(save);
    } else {
      // Web and remote hosts download to this device. The bridge exposes the method only for connections advertising support.
      const exportRecord = recordExporter();
      if (exportRecord) {
        const receive = node('button', 'rc-file-btn', t('browser.evidence.record.download'));
        receive.type = 'button';
        receive.title = t('browser.evidence.record.downloadWarn');
        receive.disabled = app.backendUnavailable;
        receive.addEventListener('click', () => {
          if (receive.disabled) return;
          receive.disabled = true;
          void confirmDialog({ title: t('browser.evidence.record.downloadConfirmTitle'), body: t('browser.evidence.record.downloadConfirmBody'), confirmLabel: t('browser.evidence.record.download') })
            .then(ok => ok ? exportRecord(session.id, turn.id)
              .then(name => { if (name) toast(t('browser.evidence.record.downloaded', { name }), 4000); }) : undefined)
            .catch(reason => toast(t('browser.evidence.record.downloadFailed', { reason: messageOf(reason) }), 4000))
            .finally(() => { receive.disabled = app.backendUnavailable; });
        });
        row.append(receive);
      }
    }
    wrap.append(row);
  }
  if (dropped) wrap.append(node('p', 'rc-note', t('browser.evidence.droppedSteps', { n: dropped })));
  return wrap;
}

function strip(session: Session, turn: Turn): HTMLElement {
  const list = node('ul', 'rc-browser-shots');
  const captures = turn.browser!.captures.slice(0, SHOWN_MAX);
  /** Fetched thumbnail URLs by capture ID, displayed while the viewer loads full captures. */
  const thumbs = new Map<string, string>();
  for (const shot of captures) {
    const item = node('li', 'rc-browser-shot');
    const open = node('button', 'rc-browser-thumb');
    open.type = 'button';
    open.title = t('browser.evidence.thumb.open');
    open.setAttribute('aria-label', t('browser.evidence.thumb.aria', { url: shot.url }));
    open.disabled = app.backendUnavailable;
    const image = node('img');
    image.alt = '';
    image.loading = 'lazy';
    open.append(image);
    void capture(session, turn, shot.id, true).then(url => { thumbs.set(shot.id, url); image.src = url; }).catch(() => { open.classList.add('is-missing'); open.title = t('browser.evidence.thumb.missing'); });
    open.addEventListener('click', () => { showLarge(session, turn, shot, thumbs.get(shot.id), open); });
    const where = node('span', 'rc-browser-url', shot.url);
    where.title = shot.url;
    item.append(open, where, node('span', 'rc-browser-time', timeText(shot.at)));
    list.append(item);
  }
  return list;
}

/** Group steps with tabId, including user turns, by tab in first-seen order. Use each tab's last URL. */
function usedTabs(turn: Turn): { tabId: string; url: string }[] {
  const found = new Map<string, string>();
  for (const step of turn.browser?.steps ?? []) {
    if (!step.tabId) continue;
    found.set(step.tabId, step.url || found.get(step.tabId) || '');
  }
  return Array.from(found, ([tabId, url]) => ({ tabId, url }));
}

/** Show the View tab and host chip even when collapsed. For multiple tabs show the first chip and a menu for the rest. */
function tabChips(session: Session, turn: Turn): HTMLElement | null {
  const tabs = usedTabs(turn);
  if (!tabs.length) return null;
  const row = node('span', 'rc-browser-tabs');
  const chip = (tab: { tabId: string; url: string }) => {
    // Omit the host for tabs with only URL-less steps (denied or failed Chrome actions). 'about:blank' would suggest a blank tab was opened.
    const host = hostOfUrl(tab.url);
    const button = node('button', 'rc-file-btn rc-browser-tab', host ? t('browser.evidence.tab.chip', { host }) : t('browser.evidence.tab.chipPlain'));
    button.type = 'button';
    button.title = tab.url || tab.tabId;
    button.dataset.sessionId = session.id;
    button.dataset.tabId = tab.tabId;
    button.dataset.url = tab.url;
    button.disabled = app.backendUnavailable;
    button.addEventListener('click', () => { void openTurnTab(session.id, tab.tabId, tab.url, button); });
    return button;
  };
  row.append(chip(tabs[0]!));
  if (tabs.length > 1) {
    const rest = tabs.slice(1);
    const more = node('button', 'rc-file-btn', t('browser.evidence.tab.more', { n: rest.length }));
    more.type = 'button';
    more.title = t('browser.evidence.tab.moreTip');
    more.disabled = app.backendUnavailable;
    more.addEventListener('click', () => {
      const items: MenuItem[] = rest.map(tab => ({ label: tab.url || tab.tabId, run: () => { void openTurnTab(session.id, tab.tabId, tab.url, more); } }));
      openContextMenu([items], more);
    });
    row.append(more);
  }
  return row;
}

/** Evidence section for a result card, or null if empty. */
export function browserEvidence(session: Session, turn: Turn): HTMLElement | null {
  const text = browserEvidenceText(turn);
  if (!text) return null;
  const box = node('div', 'rc-section rc-browser');
  const toggle = node('button', 'rc-browser-toggle', text);
  toggle.type = 'button';
  const has = Boolean(turn.browser?.captures.length || turn.browser?.steps?.length);
  toggle.disabled = !has;
  toggle.setAttribute('aria-expanded', String(has && opened.has(turn.id)));
  const chips = tabChips(session, turn);
  if (chips) {
    const head = node('div', 'rc-browser-head');
    head.append(toggle, chips);
    box.append(head);
  } else box.append(toggle);
  const body = node('div', 'rc-browser-body');
  body.hidden = !(has && opened.has(turn.id));
  let built = false;
  const fill = () => {
    if (built || body.hidden) return;
    built = true;
    const bar = actions(session, turn);
    if (bar) body.append(bar);
    if (turn.browser!.captures.length) body.append(strip(session, turn));
    if (turn.browser!.captures.length > SHOWN_MAX) body.append(node('p', 'rc-note', t('browser.evidence.shownOf', { total: turn.browser!.captures.length, shown: SHOWN_MAX })));
  };
  toggle.addEventListener('click', () => {
    const now = body.hidden;
    body.hidden = !now;
    if (now) opened.add(turn.id); else opened.delete(turn.id);
    toggle.setAttribute('aria-expanded', String(now));
    fill();
  });
  fill();
  box.append(body);
  return box;
}
