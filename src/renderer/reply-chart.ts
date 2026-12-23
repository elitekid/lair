// Render reply tables as SVG charts directly without libraries. reply-blocks.ts supplies parsed data.

export interface ReplyChartData {
  labels: string[];
  /** Up to three column names and values with null for nonnumeric cells. */
  series: { name: string; values: Array<number | null> }[];
  kind: 'line' | 'bar';
  ariaLabel: string;
}

const NS = 'http://www.w3.org/2000/svg';
// Distinct colors for up to three lines or bars per chart, independent of engine colors.
const COLORS = ['#3b82f6', '#d99a1e', '#a855f7', '#10b981', '#ec4899', '#64748b'];
const W = 640;
const H = 260;
const M = { left: 52, right: 14, top: 14, bottom: 40 };

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function fmt(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function niceStep(range: number, count: number): number {
  const raw = range / count;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const frac = raw / pow;
  return (frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10) * pow;
}

function shorten(text: string): string {
  return text.length > 10 ? `${text.slice(0, 9).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
}

const MAX_TICKS = 10;

/** Tick range. Return null and skip charting if values exceed floating-point precision or ticks are invalid. */
function scaleOf(data: ReplyChartData): { lo: number; hi: number; step: number; ticks: number } | null {
  const all = data.series.flatMap(s => s.values).filter((v): v is number => v !== null);
  if (!all.length || !all.every(Number.isFinite)) return null;
  let min = Math.min(...all);
  let max = Math.max(...all);
  if (data.kind === 'bar' || min > 0 && min < max * 0.5) { min = Math.min(min, 0); max = Math.max(max, 0); }
  if (min === max) { max = min + 1; }
  const range = max - min;
  if (!Number.isFinite(range) || range <= 0 || range < Math.max(Math.abs(min), Math.abs(max)) * 1e-9) return null;
  const step = niceStep(range, 4);
  if (!Number.isFinite(step) || step <= 0) return null;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = Math.round((hi - lo) / step);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo || ticks < 1 || ticks > MAX_TICKS) return null;
  return { lo, hi, step, ticks };
}

export function canBuildReplyChart(data: ReplyChartData): boolean {
  return scaleOf(data) !== null;
}

/** colorStart counts colors used by earlier charts from the same table. Continue assigning distinct colors across charts. */
export function buildReplyChart(data: ReplyChartData, colorStart = 0): HTMLElement {
  const box = document.createElement('div');
  box.className = 'reply-chart';
  const scale = scaleOf(data);
  if (!scale) return box;
  const { lo, hi, step, ticks } = scale;
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const y = (v: number): number => M.top + plotH - ((v - lo) / (hi - lo)) * plotH;

  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': data.ariaLabel, class: 'reply-chart-svg', preserveAspectRatio: 'xMidYMid meet' });
  for (let i = 0; i <= ticks; i += 1) {
    const v = lo + i * step;
    const yy = y(v);
    root.append(svg('line', { x1: M.left, x2: W - M.right, y1: yy, y2: yy, stroke: 'var(--border)', 'stroke-width': 1 }));
    const tick = svg('text', { x: M.left - 6, y: yy + 4, 'text-anchor': 'end', class: 'reply-chart-text' });
    tick.textContent = fmt(Number(v.toPrecision(12)));
    root.append(tick);
  }

  const n = data.labels.length;
  const slot = plotW / n;
  const every = Math.ceil(n / 10);
  data.labels.forEach((label, i) => {
    if (i % every !== 0) return;
    const text = svg('text', { x: M.left + slot * (i + 0.5), y: H - M.bottom + 16, 'text-anchor': 'middle', class: 'reply-chart-text' });
    text.textContent = shorten(label);
    root.append(text);
  });

  const count = data.series.length;
  const showValues = data.kind === 'bar' && n * count <= 12;
  data.series.forEach((series, si) => {
    const color = COLORS[(colorStart + si) % COLORS.length];
    if (data.kind === 'bar') {
      const group = slot * 0.7;
      const barW = group / count;
      series.values.forEach((v, i) => {
        if (v === null) return;
        const x = M.left + slot * i + (slot - group) / 2 + barW * si;
        const top = y(Math.max(v, 0));
        const bottom = y(Math.min(v, 0));
        root.append(svg('rect', { x, y: top, width: Math.max(barW - 1, 1), height: Math.max(bottom - top, 1), fill: color }));
        if (showValues) {
          const label = svg('text', { x: x + barW / 2, y: (v >= 0 ? top - 4 : bottom + 12), 'text-anchor': 'middle', class: 'reply-chart-text' });
          label.textContent = fmt(v);
          root.append(label);
        }
      });
    } else {
      let path = '';
      let pen = false;
      const dots: SVGElement[] = [];
      series.values.forEach((v, i) => {
        if (v === null) { pen = false; return; }
        const x = M.left + slot * (i + 0.5);
        path += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y(v).toFixed(1)} `;
        pen = true;
        dots.push(svg('circle', { cx: x, cy: y(v), r: 3, fill: color }));
      });
      if (path) root.append(svg('path', { d: path.trim(), fill: 'none', stroke: color, 'stroke-width': 2 }));
      root.append(...dots);
    }
  });
  {
    const legend = document.createElement('div');
    legend.className = 'reply-chart-legend';
    data.series.forEach((series, si) => {
      const item = document.createElement('span');
      const swatch = document.createElement('span');
      swatch.className = 'reply-chart-swatch';
      swatch.style.background = COLORS[(colorStart + si) % COLORS.length];
      item.append(swatch, document.createTextNode(series.name));
      legend.append(item);
    });
    box.append(legend);
  }
  // Place legends above charts to avoid confusion with the next chart's legend when grouping by unit.
  box.append(root);
  return box;
}
