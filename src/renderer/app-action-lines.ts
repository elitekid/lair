// List AI app actions below the reply by readable name, merging consecutive identical rows as ×N.
// Call app-action-approval.ts to register approval cards and context menus without circular imports.
import type { AppActionRecord, Turn } from '../shared/contracts.js';
import { appActionName, ensureContextMenus, openProjectPicker } from './app-action-approval.js';
import { icon } from './icon-render.js';
import { canChooseFolders } from './local-bridge.js';
import { toast } from './modals.js';
import { hasPaneSizeMemo, restorePaneSizes } from './state.js';
import { node } from './util.js';
import { t } from '../shared/i18n/app-actions.js';
import { wireLocal } from '../shared/i18n/wire.js';
import type { WireText } from '../shared/i18n/wire.js';
import { keyedText } from './keyed-text.js';

/** Collapse plan summaries longer than this character limit. */
const PLAN_SUMMARY_LONG = 80;
/** Synthetic action displaying the app's summary verbatim instead of a dictionary name. */
const SYNTHETIC = new Set(['plan', 'plan.needs-pick']);

/** Request IDs with expanded action counts in compact mode. Preserve across renders and evict oldest first at capacity. */
const openTurns = new Set<string>();
const OPEN_TURNS_MAX = 500;

interface Entry {
  item: AppActionRecord;
  /** Row text */
  text: string;
  /** Mergeable success showing only the name */
  simple: boolean;
  /** Row using summary because no name is available */
  raw: boolean;
  /** Merged record count */
  count: number;
}

/** Localize screen command failures via keyed-text.ts and other activity text via the transmission dictionary. */
function lineText(value: WireText | undefined, fallback: string): string {
  return keyedText(value) ?? wireLocal(value, fallback);
}

function outcomeName(outcome: string): string {
  return t.plain(`appActions.activity.outcome.${outcome}`) ?? '';
}

/** Text for one record. The UI does not interpret summary contents. */
function entryOf(item: AppActionRecord, simple: boolean): Entry {
  const display = item.display;
  const key = display?.detailI18n?.key;
  const summary = SYNTHETIC.has(item.action) && (!simple || key?.startsWith('wireWork.appAction.planLine'));
  const name = summary ? undefined : appActionName(item.action) ?? (simple ? t('appActions.live.fallback') : undefined);
  if (!name || (!simple && !item.ok && !display)) {
    const text = display?.detailI18n ? lineText(display.detailI18n, item.summary).trim() || item.summary : item.summary;
    return { item, text, simple: false, raw: true, count: 1 };
  }
  const outcome = display?.outcome;
  // Plan step reasons and invalid action or argument messages may include model-facing names.
  const reason = !item.ok && key && key !== 'wireWork.appAction.planStep'
    && !key.startsWith('wireWork.appAction.planBlocked') && !key.startsWith('wireWork.appAction.unknownAction')
    && item.code !== 'invalid';
  const detail = simple ? (reason ? lineText(display?.detailI18n, '').trim() : undefined)
    : display?.detail === undefined ? undefined : lineText(display.detailI18n, display.detail).trim();
  if (item.ok && (!outcome || outcome === 'done') && !detail) return { item, text: name, simple: true, raw: false, count: 1 };
  const shown = outcome && outcome !== 'done' ? outcome : item.ok ? '' : 'failed';
  const tail = [shown ? outcomeName(shown) : '', detail ?? ''].filter(Boolean).join(' ');
  return { item, text: tail ? `${name} · ${tail}` : name, simple: false, raw: false, count: 1 };
}

/** Can this row merge with the immediately preceding row? */
function mergeable(prev: Entry, next: Entry): boolean {
  const a = prev.item, b = next.item;
  if (!a.ok || !b.ok || a.action !== b.action || SYNTHETIC.has(a.action)) return false;
  if (a.undo || b.undo || Boolean(a.auto) !== Boolean(b.auto)) return false;
  if (a.display?.effect !== b.display?.effect) return false;
  if (prev.raw || next.raw) return false;
  return prev.simple && next.simple;
}

function lineOf(entry: Entry): HTMLElement {
  const { item } = entry;
  // Compact mode collapses quiet rows with success, a completed or absent result and no undo or folder selection button.
  const quiet = item.ok && (!item.display?.outcome || item.display.outcome === 'done') && item.action !== 'plan.needs-pick'
    && !(item.undo?.kind === 'layout' && hasPaneSizeMemo(item.undo.id));
  const line = node('li', `laa-line${item.ok ? '' : ' is-failed'}${quiet ? ' is-quiet' : ''}`);
  const mark = node('span', 'laa-line-icon');
  mark.setAttribute('role', 'img');
  const started = item.ok && item.display?.outcome && item.display.outcome !== 'done';
  mark.setAttribute('aria-label', started ? outcomeName(item.display!.outcome!) : t(item.ok ? 'appActions.activity.okLabel' : 'appActions.activity.failed'));
  mark.innerHTML = icon(item.ok ? 'check-circle' : 'x-circle', 13);
  line.append(mark);
  // Plan summaries can list many long step names. Collapse to one expandable line.
  const foldable = item.action === 'plan' && entry.text.length > PLAN_SUMMARY_LONG;
  const text = node('span', `laa-line-text${foldable ? ' is-clamped' : ''}`, entry.text);
  line.append(text);
  if (foldable) {
    const toggle = node('button', 'btn btn-ghost laa-line-action', t('appActions.details.more'));
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.addEventListener('click', event => {
      event.stopPropagation();
      const expanded = text.classList.toggle('is-clamped') === false;
      toggle.textContent = t(expanded ? 'appActions.details.less' : 'appActions.details.more');
      toggle.setAttribute('aria-expanded', String(expanded));
      // Keep user-expanded rows visible even in compact mode. CSS checks is-expanded.
      line.classList.toggle('is-expanded', expanded);
    });
    line.append(toggle);
  }
  if (entry.count > 1) {
    const repeat = node('span', 'laa-badge laa-repeat', t('appActions.activity.repeat', { n: entry.count }));
    repeat.setAttribute('aria-label', t('appActions.activity.repeatAria', { n: entry.count }));
    line.append(repeat);
  }
  // Mark failures only when the text omits the result name, as in older records or verbatim summaries.
  if (!item.ok && entry.raw) line.append(node('span', 'laa-badge is-failed', t('appActions.activity.failed')));
  if (item.auto && item.display?.effect === 'change') {
    const badge = node('span', 'laa-badge', t('appActions.activity.auto'));
    badge.title = t('appActions.activity.autoTitle');
    line.append(badge);
  }
  // Show Undo only while the record applied by this UI remains in memory, including on the web.
  const undoId = item.undo?.kind === 'layout' ? item.undo.id : '';
  if (undoId && hasPaneSizeMemo(undoId)) {
    line.dataset.undo = undoId;
    const undo = node('button', 'btn btn-ghost laa-line-action laa-undo', t('appActions.activity.undo'));
    undo.type = 'button';
    undo.addEventListener('click', event => {
      event.stopPropagation();
      if (undo.disabled) return;
      const result = restorePaneSizes(undoId);
      if (result === 'restored') { undo.disabled = true; toast(t('appActions.activity.undone'), 2500); }
      else toast(t(result === 'changed' ? 'appActions.activity.undoChanged' : 'appActions.activity.undoMissing'), 4000);
    });
    line.append(undo);
  }
  if (item.action === 'plan.needs-pick') {
    if (canChooseFolders()) {
      const pick = node('button', 'btn btn-ghost laa-line-action', t('appActions.activity.pickFolders'));
      pick.type = 'button';
      pick.addEventListener('click', event => { event.stopPropagation(); openProjectPicker(); });
      line.append(pick);
    } else line.append(node('span', 'laa-line-note', t('appActions.activity.pickNote')));
  }
  return line;
}

/**
 * Show one row per AI app tool action for this request below the reply, or return null if none.
 * Merge consecutive identical rows in one pass.
 */
export function appActionLines(turn: Turn, simple = false): HTMLElement | null {
  // Memories saved at the user's word have their own line (memorySavedLines).
  const list = turn.appActions?.filter(item => !(item.ok && item.undo?.kind === 'memory'));
  if (!list?.length) return null;
  ensureContextMenus();
  const entries: Entry[] = [];
  for (const item of list) {
    const entry = entryOf(item, simple);
    const last = entries[entries.length - 1];
    if (last && mergeable(last, entry)) last.count++;
    else entries.push(entry);
  }
  const box = node('ul', 'laa-activity');
  box.setAttribute('aria-label', t('appActions.activity.aria'));
  const lines = entries.map(lineOf);
  const quiet = lines.filter(line => line.classList.contains('is-quiet')).length;
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  const failed = entries.reduce((sum, entry) => sum + (entry.item.ok ? 0 : entry.count), 0);
  if (quiet > 0) {
    // CSS shows this summary only in compact mode. Clicking expands quiet rows. Remember expansion by request ID across renders.
    const summary = node('li', 'laa-summary');
    const toggle = node('button', 'tl-toggle');
    toggle.type = 'button';
    const paint = (open: boolean): void => {
      box.classList.toggle('is-open', open);
      toggle.textContent = open ? t('appActions.activity.summaryHide') : t('appActions.activity.summary', { n: total, failed });
      toggle.setAttribute('aria-expanded', String(open));
    };
    toggle.addEventListener('click', () => {
      const open = !box.classList.contains('is-open');
      if (open) {
        openTurns.delete(turn.id);
        openTurns.add(turn.id);
        if (openTurns.size > OPEN_TURNS_MAX) openTurns.delete(openTurns.values().next().value as string);
      } else openTurns.delete(turn.id);
      paint(open);
    });
    paint(openTurns.has(turn.id));
    summary.append(toggle);
    box.append(summary);
  }
  box.append(...lines);
  return box;
}
