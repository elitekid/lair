// Selection tray rendering moved unchanged from browser-panel.ts. Access panel state only through deps.
import type { PreviewConsoleEntry, PreviewPick, PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { previewBridge } from './browser-bridge.js';
import { button } from './browser-buttons.js';
import { diagnosticsSection, type DiagnosticsData } from './browser-quote.js';
import { icon } from './icon-render.js';
import { node } from './util.js';

/** Destination chat as read by the tray (matches panel Aim) */
export interface TrayAim { paneId: string; sessionId: string }
/** Collected element as read by the tray (matches panel Picked) */
export interface TrayPicked { pick: PreviewPick; note: string }

export interface PickTrayDeps {
  /** Tray container, null without a panel */
  tray(): HTMLElement | null;
  /** Call on each read to get the changing selection list. */
  picks(): TrayPicked[];
  /** Remove this element and let the panel rebuild picks. */
  removePick(item: TrayPicked): void;
  aim(): TrayAim | null;
  aimProblem(target: TrayAim | null): string;
  aimTitle(target: TrayAim): string;
  /** Tab ID during selection, otherwise null */
  picking(): string | null;
  /** True for region selection */
  pickArea(): boolean;
  chipsAvailable(): boolean;
  /** True while the panel builds chips, preventing concurrent diagnostics */
  busy(): boolean;
  /**
   * Insert one Markdown chip combining element annotations plus cropped images. Add user notes to the input as lines like "Element 1: note".
   * If slots run short, notify without inserting anything. When chipsAvailable is false, follow the text insertion path.
   */
  insertPicks(): void;
  /** Append diagnostics (the Diagnostics section or an empty string) to picksText. */
  insertPicksText(opener: HTMLElement, diagnostics: string): void;
  tabOf(tabId: string): PreviewTab | undefined;
  stage(): HTMLElement | null | undefined;
  schedule(): void;
}

export interface PickTray {
  paint(): void;
  /** Clear the signature to force the next paint. */
  clearSignature(): void;
  /** Diagnostics section for enabled options. Return empty without requests if all are off. */
  diagnostics(tabId: string): Promise<string>;
}

/** Diagnostic options default off and persist only for this app session. */
export interface DiagnosticsChoice { errors: boolean; failed: boolean; page: boolean }
const choice: DiagnosticsChoice = { errors: false, failed: false, page: false };
/** Current diagnostic selections */
export const diagnosticsChoice = (): DiagnosticsChoice => ({ ...choice });

/** Number of trailing console lines to include */
const DIAG_COUNT = 5;
const DIAG_ITEMS = [
  { key: 'errors', label: 'browser.panel.diagErrors', hint: 'browser.panel.diagErrorsHint' },
  { key: 'failed', label: 'browser.panel.diagFailed', hint: 'browser.panel.diagFailedHint' },
  { key: 'page', label: 'browser.panel.diagPage', hint: 'browser.panel.diagPageHint' },
] as const;

export function createPickTray(deps: PickTrayDeps): PickTray {
  const { tray, picks, removePick, aim, aimProblem, aimTitle, picking, pickArea, chipsAvailable, busy, insertPicks, insertPicksText, tabOf, stage, schedule } = deps;
  let traySignature = '';
  /** Prevent overlapping insertion actions during collection. */
  let collecting = false;

  async function diagnostics(tabId: string): Promise<string> {
    const { errors, failed, page } = diagnosticsChoice();
    if (!errors && !failed && !page) return '';
    const data: DiagnosticsData = { at: Date.now() };
    if (errors || failed) {
      let entries: PreviewConsoleEntry[] | null = null;
      // Read the first selection's tab console. The same bridge forwards requests to the peer in remote windows.
      try { entries = await previewBridge()!.console(tabId); } catch { entries = null; }
      const last = (levels: string[]) => entries && entries.filter(entry => levels.includes(entry.level)).slice(-DIAG_COUNT);
      if (errors) data.errors = last(['error', 'exception']);
      if (failed) data.failed = last(['network']);
    }
    if (page) {
      const tab = tabOf(tabId);
      const rect = stage()?.getBoundingClientRect();
      data.page = { url: tab?.url ?? '', width: tab?.width, zoom: tab?.zoom, stage: rect ? { w: Math.round(rect.width), h: Math.round(rect.height) } : null };
    }
    return diagnosticsSection(data);
  }

  /** Collect diagnostics before inserting. Accept only one action during collection. */
  async function withDiagnostics(run: (diagnostics: string) => void) {
    const snapshot = picks().slice();
    const first = snapshot[0];
    if (!first || collecting || busy()) return;
    collecting = true;
    let text = '';
    try { text = await diagnostics(first.pick.tabId); } finally { collecting = false; }
    // Silently discard stale diagnostics if the selection changed while waiting.
    const now = picks();
    if (now.length !== snapshot.length || now.some((item, index) => item !== snapshot[index])) return;
    run(text);
  }

  /** Render inside the panel below the toolbar, off the page. Redraw only on row structure changes to preserve note input. */
  function paintTray() {
    const box = tray();
    if (!box) return;
    const list = picks();
    const target0 = aim();
    const problem = aimProblem(target0);
    const elementPicking = Boolean(picking()) && !pickArea();
    const signature = JSON.stringify([list.map(item => [item.pick.at, item.pick.selector]), target0 && aimTitle(target0), problem, elementPicking]);
    if (signature === traySignature) return;
    traySignature = signature;
    box.hidden = !list.length && !elementPicking;
    if (box.hidden) { box.replaceChildren(); schedule(); return; }
    const head = node('div', 'browser-tray-head');
    const target = node('span', `browser-tray-aim${problem ? ' is-warn' : ''}`);
    const targetText = problem || (target0 ? aimTitle(target0) : '');
    if (!problem && target0) {
      const plane = node('span', 'browser-tray-aim-icon');
      plane.innerHTML = icon('paper-plane-tilt', 13);
      target.append(plane);
    }
    target.append(node('span', 'browser-tray-aim-title', targetText));
    target.title = targetText;
    const insert = button(t('browser.panel.pickInsert') + (list.length ? ` · ${list.length}` : ''), 'lair-handoff-open primary browser-tray-insert');
    insert.disabled = !list.length || Boolean(problem);
    // Without chip support, Insert follows the text insertion path.
    insert.addEventListener('click', () => {
      if (!aim() || !picks().length || collecting || busy()) return;
      if (chipsAvailable()) insertPicks();
      else void withDiagnostics(text => insertPicksText(insert, text));
    });
    if (chipsAvailable()) insert.title = t('browser.panel.pickInsertHint');
    const diag = node('div', 'browser-tray-diag');
    diag.append(node('span', 'browser-tray-diag-label', t('browser.panel.diagLabel')));
    for (const item of DIAG_ITEMS) {
      const label = node('label', 'browser-tray-diag-item');
      const box = node('input', 'browser-console-pick');
      box.type = 'checkbox';
      box.checked = choice[item.key];
      box.addEventListener('change', () => { choice[item.key] = box.checked; });
      label.title = t(item.hint, { n: DIAG_COUNT });
      label.append(box, node('span', '', t(item.label)));
      diag.append(label);
    }
    head.append(target);
    // Only offer a second text insertion button (editable preview to input) with chip support. Otherwise Insert already does this.
    if (chipsAvailable()) {
      const asText = button('', 'lair-handoff-open browser-tray-secondary');
      asText.innerHTML = icon('text-aa', 13);
      asText.append(node('span', '', t('browser.panel.pickInsertText')));
      asText.disabled = !list.length || Boolean(problem);
      asText.title = t('browser.panel.pickInsertTextHint');
      asText.addEventListener('click', () => { void withDiagnostics(text => insertPicksText(asText, text)); });
      head.append(asText);
    }
    head.append(insert);
    const rows = list.map((item, index) => {
      const row = node('div', 'browser-pick-row');
      const main = node('div', 'browser-pick-main');
      const top = node('div', 'browser-pick-top');
      const shown = item.pick.text.replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
      const text = node('span', `browser-pick-text${shown ? '' : ' is-empty'}`, shown || t('browser.panel.pickNoText'));
      text.title = item.pick.selector;
      const remove = node('button', 'browser-tab-close browser-pick-remove');
      remove.innerHTML = icon('x', 12);
      remove.type = 'button';
      remove.title = t('browser.panel.pickRemove');
      remove.setAttribute('aria-label', t('browser.panel.pickRemoveN', { n: index + 1 }));
      remove.addEventListener('click', () => { removePick(item); traySignature = ''; paintTray(); });
      top.append(node('span', 'browser-pick-number', String(index + 1)), node('code', 'browser-pick-tag', item.pick.tag), text);
      const bottom = node('div', 'browser-pick-bottom');
      let thumb: HTMLElement;
      if (item.pick.image) {
        const img = node('img', 'browser-pick-thumb');
        img.src = item.pick.image;
        img.alt = '';
        thumb = img;
      } else thumb = node('span', 'browser-pick-thumb is-blank');
      const memo = node('input', 'browser-line-input browser-pick-memo');
      memo.type = 'text';
      memo.maxLength = 200;
      memo.placeholder = t('browser.panel.memoPlaceholder');
      memo.value = item.note;
      memo.setAttribute('aria-label', t('browser.panel.memoN', { n: index + 1 }));
      memo.addEventListener('input', () => { item.note = memo.value; });
      bottom.append(memo);
      main.append(top, bottom);
      row.append(thumb, main, remove);
      return row;
    });
    const hint = elementPicking && !list.length ? [node('p', 'browser-tray-hint', t('browser.panel.pickTrayHint'))] : [];
    const listBox = rows.length ? [node('div', 'browser-pick-list')] : [];
    listBox[0]?.append(...rows);
    box.replaceChildren(head, diag, ...hint, ...listBox);
    schedule();
  }

  return { paint: paintTray, clearSignature: () => { traySignature = ''; }, diagnostics };
}
