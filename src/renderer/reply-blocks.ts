// Enhance only existing tables and checklists in completed replies. Do nothing if neither exists.
import { t } from '../shared/i18n/reply-blocks.js';
import { buildReplyChart, canBuildReplyChart, type ReplyChartData } from './reply-chart.js';

const CHECK_PREFIX = 'lair.replyCheck.';
const CHECK_INDEX = 'lair.replyCheckIndex';
const CHECK_KEEP = 200;
const MIN_ROWS = 2;
const MAX_ROWS = 20;

// Checklists

/** One key per reply stores checkbox bits such as "0101". Return null if absent to use the original checked state. */
function readChecks(key: string, total: number): boolean[] | null {
  try {
    const raw = localStorage.getItem(key);
    if (typeof raw !== 'string' || raw.length !== total || /[^01]/.test(raw)) return null;
    return Array.from(raw, ch => ch === '1');
  } catch { return null; }
}

function writeChecks(key: string, states: boolean[]): void {
  try {
    localStorage.setItem(key, states.map(on => (on ? '1' : '0')).join(''));
    let order: string[] = [];
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(CHECK_INDEX) ?? '[]');
      if (Array.isArray(parsed)) order = parsed.filter((item): item is string => typeof item === 'string');
    } catch { /* Rebuild a corrupt index. */ }
    order = order.filter(item => item !== key);
    order.push(key);
    while (order.length > CHECK_KEEP) {
      const old = order.shift();
      if (old) localStorage.removeItem(old);
    }
    localStorage.setItem(CHECK_INDEX, JSON.stringify(order));
  } catch { /* Without storage, changes last only in this view. */ }
}

function outermostList(input: HTMLInputElement, content: HTMLElement): HTMLElement | null {
  let list = input.closest<HTMLElement>('ul, ol');
  while (list) {
    const parent: HTMLElement | null = list.parentElement?.closest<HTMLElement>('ul, ol') ?? null;
    if (!parent || !content.contains(parent)) break;
    list = parent;
  }
  return list;
}

function decorateChecklists(content: HTMLElement, sessionId: string, turnId: string): void {
  const inputs = Array.from(content.querySelectorAll<HTMLInputElement>('li > input[type="checkbox"], li > p:first-child > input[type="checkbox"]'));
  if (!inputs.length) return;
  content.dataset.replyCheckTurn = turnId;
  const groups = new Map<HTMLElement, HTMLInputElement[]>();
  const key = `${CHECK_PREFIX}${sessionId}:${turnId}`;
  const states = inputs.map(input => input.checked);
  const saved = readChecks(key, inputs.length);
  inputs.forEach((input, index) => {
    if (input.dataset.replyCheck) return;
    const list = outermostList(input, content);
    if (!list) return;
    input.dataset.replyCheck = String(index);
    (input.closest('li') as HTMLElement | null)?.classList.add('reply-check-item');
    input.disabled = false;
    if (saved) { input.checked = saved[index]; states[index] = saved[index]; }
    if (!input.hasAttribute('aria-label')) {
      const label = (input.closest('li')?.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
      if (label) input.setAttribute('aria-label', label);
    }
    input.addEventListener('change', () => {
      // Overlay only this item on stored values to preserve other items saved by another tab.
      const latest = readChecks(key, inputs.length) ?? states;
      latest[index] = input.checked;
      states[index] = input.checked;
      writeChecks(key, latest);
    });
    const group = groups.get(list);
    if (group) group.push(input);
    else groups.set(list, [input]);
  });
  for (const [list, boxes] of groups) {
    const progress = document.createElement('p');
    progress.className = 'reply-check-progress';
    progress.dataset.replyProgress = '1';
    const update = (): void => {
      progress.textContent = t('replyBlocks.checkProgress', { done: boxes.filter(box => box.checked).length, total: boxes.length });
    };
    update();
    for (const box of boxes) box.addEventListener('change', update);
    list.before(progress);
  }
}

export interface ReplyCheckItem { turnId: string; index: number; checked: boolean; text: string }

const CHECK_TURN = '[data-reply-check-turn]';

/** Rendered reply checkboxes under root for reply-checklist. Limit to turnId if supplied. Rendered values already reflect saved state. */
export function replyChecks(root: HTMLElement, turnId?: string): ReplyCheckItem[] {
  const selector = turnId === undefined ? CHECK_TURN : `[data-reply-check-turn="${CSS.escape(turnId)}"]`;
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).flatMap(content =>
    Array.from(content.querySelectorAll<HTMLInputElement>('input[data-reply-check]'), input => ({
      turnId: content.dataset.replyCheckTurn!, index: Number(input.dataset.replyCheck), checked: input.checked,
      // Read item text from the body because accessible names are truncated to 80 characters.
      text: (input.closest('li')?.textContent ?? '').trim().replace(/\s+/g, ' '),
    })));
}

/** Last reply containing checkboxes. */
export function lastReplyCheckTurn(root: HTMLElement): string | undefined {
  return Array.from(root.querySelectorAll<HTMLElement>(CHECK_TURN)).at(-1)?.dataset.replyCheckTurn;
}

/** Use the same change event as a click to save and update progress. Return false if the item is missing. */
export function setReplyCheck(root: HTMLElement, turnId: string, index: number, checked: boolean): boolean {
  const input = root.querySelector<HTMLInputElement>(`[data-reply-check-turn="${CSS.escape(turnId)}"] input[data-reply-check="${index}"]`);
  if (!input) return false;
  // Save even if the displayed value matches because another tab may have changed storage.
  input.checked = checked;
  input.dispatchEvent(new Event('change'));
  return true;
}

// Tables to charts

const UNIT_KO = /* i18n-keep: Literal Korean magnitude characters for recognizing and converting model output */ '조억만천';
// Do not scale k, m or b because they can denote units such as meters. Compare unchanged when consistent throughout a column.
const SCALES: Record<string, number> = {};
UNIT_KO.split('').forEach((ch, i) => { SCALES[ch] = [1e12, 1e8, 1e4, 1e3][i]; });
const NUMBER_CELL = new RegExp(`^([$€£¥₩]?)\\s*([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+))\\s*([${UNIT_KO}])?\\s*([%％]|[^\\d\\s+\\-.,]{0,6})$`, 'i');

/** Strip commas and parse numbers with an optional unit. Scale only Korean multiples of 10^12, 10^8, 10^4 and 10^3. Return null for mixed text. Use unit to check column consistency. */
function parseNumber(raw: string): { value: number; unit: string } | null {
  const text = raw.replace(/(\d),(?=\d)/g, '$1').trim();
  const match = NUMBER_CELL.exec(text);
  if (!match) return null;
  const scale = match[3] ? SCALES[match[3].toLowerCase()] : 1;
  const value = Number(match[2]) * scale;
  if (!Number.isFinite(value) || scale === undefined) return null;
  return { value, unit: `${match[1]}${match[4].toLowerCase()}` };
}

const DATE_LABEL = /^(\d{4}([-./]\d{1,2}([-./]\d{1,2})?)?(년|년\s*\d{1,2}월)?|\d{1,2}월|Q[1-4]|[1-4]분기|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?)$/i;

function isOrderedLabels(labels: string[]): boolean {
  if (labels.every(label => DATE_LABEL.test(label.trim()))) return true;
  const nums = labels.map(label => (/^-?\d+(\.\d+)?$/.test(label.trim()) ? Number(label) : NaN));
  return nums.every((v, i) => !Number.isNaN(v) && (i === 0 || v > nums[i - 1]));
}

/** Exclude horizontal axis labels such as years and dates by header or when every cell is a four-digit year. */
const AXIS_HEAD = new RegExp(/* i18n-keep: Literal pattern for recognizing Korean table headers in model output */ '^(연도|년도|년|연월|날짜|일자|월|year|date|month)$', 'i');
function isAxisColumn(head: string, cells: string[], others: boolean): boolean {
  return AXIS_HEAD.test(head.trim()) || others && cells.every(cell => /^(19|20)\d{2}(년)?$/.test(cell.trim()));
}

/** Group numeric columns in each table by unit. Plot different units such as °C and mm on separate charts to avoid mixing scales. */
function chartData(table: HTMLTableElement): ReplyChartData[] {
  const headRow = table.querySelector('thead tr');
  const bodyRows = Array.from(table.querySelectorAll('tbody tr'));
  if (!headRow || bodyRows.length < MIN_ROWS || bodyRows.length > MAX_ROWS) return [];
  const heads = Array.from(headRow.children).map(cell => (cell.textContent ?? '').trim());
  if (heads.length < 2) return [];
  const rows = bodyRows.map(row => Array.from(row.children).map(cell => (cell.textContent ?? '').trim()));
  const groups = new Map<string, ReplyChartData['series']>();
  let taken = 0;
  for (let col = 1; col < heads.length && taken < 6; col += 1) {
    if (isAxisColumn(heads[col], rows.map(row => row[col] ?? ''), heads.length > 2)) continue;
    const cells = rows.map(row => (col < row.length ? parseNumber(row[col]) : null));
    const values = cells.map(cell => (cell ? cell.value : null));
    const units = new Set<string>();
    for (const cell of cells) if (cell) units.add(cell.unit);
    if (units.size !== 1 || values.filter(v => v !== null).length < Math.ceil(rows.length * 0.8)) continue;
    // Read units from cell suffixes or header parentheses. Combine both when present to distinguish units.
    const unit = `${Array.from(units)[0]}|${/[(（]([^)）]+)[)）]\s*$/.exec(heads[col])?.[1] ?? ''}`;
    const list = groups.get(unit) ?? [];
    if (list.length >= 3) continue;
    list.push({ name: heads[col] || String(col + 1), values });
    groups.set(unit, list);
    taken += 1;
  }
  const labels = rows.map(row => row[0] ?? '');
  const kind = isOrderedLabels(labels) ? 'line' : 'bar';
  const out: ReplyChartData[] = [];
  for (const series of groups.values()) {
    const data: ReplyChartData = { labels, series, kind, ariaLabel: t('replyBlocks.chartAria', { columns: series.map(s => s.name).join(', ') }) };
    if (canBuildReplyChart(data)) out.push(data);
  }
  return out;
}

function decorateTable(table: HTMLTableElement): void {
  const wrapper = table.closest<HTMLElement>('.md-table') ?? table.closest<HTMLElement>('.md-table-scroll');
  if (!wrapper || wrapper.dataset.replyChart) return;
  const data = chartData(table);
  if (!data.length) return;
  wrapper.dataset.replyChart = '1';

  const bar = document.createElement('div');
  bar.className = 'reply-chart-toggle';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', t('replyBlocks.viewGroup'));
  const tableButton = document.createElement('button');
  const chartButton = document.createElement('button');
  for (const [button, key] of [[tableButton, 'replyBlocks.viewTable'], [chartButton, 'replyBlocks.viewChart']] as const) {
    button.type = 'button';
    button.textContent = t(key);
  }
  let chart: HTMLElement | null = null;
  const show = (asChart: boolean): void => {
    if (asChart && !chart) {
      // Stack separate charts for different units in one container.
      chart = document.createElement('div');
      chart.className = 'reply-charts';
      let used = 0;
      for (const item of data) { chart.append(buildReplyChart(item, used)); used += item.series.length; }
      wrapper.after(chart);
    }
    wrapper.hidden = asChart;
    if (chart) chart.hidden = !asChart;
    tableButton.setAttribute('aria-pressed', String(!asChart));
    chartButton.setAttribute('aria-pressed', String(asChart));
  };
  tableButton.addEventListener('click', () => show(false));
  chartButton.addEventListener('click', () => show(true));
  tableButton.setAttribute('aria-pressed', 'true');
  chartButton.setAttribute('aria-pressed', 'false');
  bar.append(tableButton, chartButton);
  wrapper.before(bar);
}

/**
 * Dim disabled checkboxes during streaming via CSS under data-check-wait and add hover hints.
 * Disabled inputs cannot receive pointer events. Attach hints only to hovered parent li elements without scanning the body, even after full rebuilds.
 * Do not remember clicks because item order may change. On completion, rerender and let decorateChecklists enable the inputs.
 */
export function watchStreamingChecks(content: HTMLElement): void {
  if (content.dataset.checkWait) return;
  content.dataset.checkWait = '1';
  content.addEventListener('mouseover', event => {
    const item = (event.target as Element | null)?.closest('li');
    if (item && !item.title && item.querySelector('input[type="checkbox"]:disabled')) item.title = t('replyBlocks.checkWaiting');
  });
}

export function decorateReplyBlocks(content: HTMLElement, sessionId: string, turnId: string): void {
  // Source buttons below the reply show domains. Omit inline domain and destination labels in this conversation to preserve readability. Keep URLs in link tooltips.
  for (const note of Array.from(content.querySelectorAll('.md-link-note'))) note.remove();
  decorateChecklists(content, sessionId, turnId);
  for (const table of Array.from(content.querySelectorAll<HTMLTableElement>('.md-table-scroll > table'))) decorateTable(table);
}
