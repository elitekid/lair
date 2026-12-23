// Compute lanes and branch colors from loaded commits in child-before-parent order and render an SVG history graph cell per row.
// Never insert synthetic commit rows. The caller recomputes the full graph after loading more.

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Lane spacing in pixels. */
export const LANE_GAP = 12;
/** Number of branch colors (--git-lane-0 through --git-lane-7). Cycle through them for new branches. */
export const LANE_COLORS = 8;
/** Fixed height in pixels shared with list rows. */
export const ROW_HEIGHT = 28;
/** Left padding for the unpushed arrow 11 px left of the dot and the HEAD ring of radius 7. */
const PAD_LEFT = 14;
const PAD_RIGHT = 10;

export interface GraphCommit { oid: string; parents: string[] }

/** Line layout per row. Lanes start at zero on the left. Branch colors range from 0 to 7. */
export interface GraphRow {
  /** Lane containing this commit's dot. */
  lane: number;
  /** Color index of this commit's branch. */
  color: number;
  /** Lane count for this row, one past the rightmost lane containing a line. */
  lanes: number;
  /** Lanes converging from the top edge on this dot while awaiting this commit, with line colors. */
  join: number[];
  joinColors: number[];
  /** Lanes passing straight through independently of this dot, with line colors. */
  through: number[];
  throughColors: number[];
  /** Outgoing lanes below the dot, one per parent. The first parent uses this branch's color and merges use the parent branch's color. */
  out: number[];
  outColors: number[];
  merge: boolean;
  /** Last row awaiting a parent that never appears. End lines early and draw a hollow dot. */
  ends: boolean;
}

/**
 * When head is present, pin its first-parent chain to lane 0 with color 0 so the current branch stays leftmost.
 * Colors follow branches across lanes. Keep the same color along first parents and assign the next color to new branches.
 * If more is false, lanes remaining on the final row await parents that never appear.
 */
export function layoutGraph(commits: GraphCommit[], head: string | undefined, more: boolean): GraphRow[] {
  const active: Array<{ oid: string; color: number } | null> = [];
  let reserved = head !== undefined;
  let nextColor = head !== undefined ? 1 : 0;
  const fresh = () => {
    const color = nextColor % LANE_COLORS;
    nextColor += 1;
    return color;
  };
  const put = (lane: number, oid: string, color: number) => {
    while (active.length <= lane) active.push(null);
    active[lane] = { oid, color };
  };
  const free = () => {
    for (let at = reserved ? 1 : 0; at < active.length; at += 1) if (active[at] === null) return at;
    return Math.max(active.length, reserved ? 1 : 0);
  };
  return commits.map((commit, index) => {
    const before = active.slice();
    let lane = commit.oid === head ? 0 : before.findIndex(slot => slot?.oid === commit.oid);
    if (lane < 0) lane = free();
    if (commit.oid === head) reserved = false;
    const color = commit.oid === head ? 0 : before[lane]?.color ?? fresh();
    const join: number[] = [];
    const joinColors: number[] = [];
    const through: number[] = [];
    const throughColors: number[] = [];
    before.forEach((slot, at) => {
      if (!slot) return;
      if (slot.oid === commit.oid) { join.push(at); joinColors.push(slot.color); }
      else { through.push(at); throughColors.push(slot.color); }
    });
    for (const at of join) active[at] = null;
    const out: number[] = [];
    const outColors: number[] = [];
    commit.parents.forEach((parent, at) => {
      let target = lane;
      let lineColor = color;
      if (at > 0) {
        target = active.findIndex(slot => slot?.oid === parent);
        if (target < 0) {
          target = free();
          lineColor = fresh();
        } else lineColor = active[target]!.color;
      }
      put(target, parent, lineColor);
      out.push(target);
      outColors.push(lineColor);
    });
    while (active.length && active[active.length - 1] === null) active.pop();
    const used = [lane, ...join, ...through, ...out];
    return { lane, color, lanes: Math.max(...used) + 1, join, joinColors, through, throughColors, out, outColors, merge: commit.parents.length > 1, ends: index === commits.length - 1 && !more };
  });
}

/** Graph cell width in pixels shared across rows. cap limits visible lanes. */
export function graphWidth(rows: GraphRow[], cap: number): number {
  const lanes = rows.reduce((most, row) => Math.max(most, row.lanes), 1);
  return PAD_LEFT + (Math.min(lanes, cap) - 1) * LANE_GAP + PAD_RIGHT;
}

/** CSS value for a branch color index. */
export const laneColor = (color: number) => `var(--git-lane-${color % LANE_COLORS})`;

function shape(tag: 'path' | 'circle', attrs: Record<string, string>, className: string): SVGElement {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
  element.setAttribute('class', className);
  return element;
}

export interface GraphRowOptions {
  /** Incoming commit with a dashed ring for the dot. */
  incoming: boolean;
  /** Unpushed commit with a small up arrow left of the dot. */
  unpushed: boolean;
  /** Outer ring for the current HEAD commit. */
  head: boolean;
}

/**
 * Graph cell for one row with fixed ROW_HEIGHT. Curves meet at row boundaries and lane changes bend within half of the dot's row.
 * Clip lanes beyond width.
 */
export function graphRowSvg(row: GraphRow, width: number, options: GraphRowOptions): HTMLElement {
  const cell = document.createElement('span');
  cell.className = 'history-graph';
  cell.style.width = `${width}px`;
  cell.style.height = `${ROW_HEIGHT}px`;
  const root = document.createElementNS(SVG_NS, 'svg');
  cell.append(root);
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(ROW_HEIGHT));
  root.setAttribute('aria-hidden', 'true');
  root.setAttribute('focusable', 'false');
  const x = (lane: number) => PAD_LEFT + lane * LANE_GAP;
  const mid = ROW_HEIGHT / 2;
  const edge = (d: string, color: number) => {
    const path = shape('path', { d }, 'history-graph-edge');
    path.style.stroke = laneColor(color);
    root.append(path);
  };
  row.through.forEach((lane, at) => edge(`M${x(lane)} 0V${row.ends ? mid : ROW_HEIGHT}`, row.throughColors[at]));
  row.join.forEach((lane, at) => {
    const from = x(lane);
    const to = x(row.lane);
    edge(from === to ? `M${from} 0V${mid}` : `M${from} 0C${from} ${mid - 5} ${to} ${mid - 9} ${to} ${mid}`, row.joinColors[at]);
  });
  row.out.forEach((lane, at) => {
    const from = x(row.lane);
    const to = x(lane);
    const bottom = row.ends ? mid + 7 : ROW_HEIGHT;
    const rise = (bottom - mid) * 0.6;
    edge(from === to ? `M${from} ${mid}V${bottom}` : `M${from} ${mid}C${from} ${mid + rise} ${to} ${bottom - rise} ${to} ${bottom}`, row.outColors[at]);
  });
  const hollow = options.incoming || (row.ends && row.out.length > 0);
  const cx = x(row.lane);
  const color = laneColor(row.color);
  if (hollow) {
    const ring = shape('circle', { cx: String(cx), cy: String(mid), r: '4.5' }, 'history-graph-dot is-hollow');
    ring.style.stroke = color;
    root.append(ring);
  } else {
    const dot = shape('circle', { cx: String(cx), cy: String(mid), r: row.merge ? '3' : '4' }, 'history-graph-dot');
    dot.style.fill = color;
    root.append(dot);
  }
  if (options.head) {
    const ring = shape('circle', { cx: String(cx), cy: String(mid), r: '7' }, 'history-graph-ring');
    ring.style.stroke = color;
    root.append(ring);
  }
  if (options.unpushed) {
    const ax = cx - 11;
    const arrow = shape('path', { d: `M${ax} ${mid + 3.5}V${mid - 3}M${ax - 2.5} ${mid - 0.5}L${ax} ${mid - 3.5}L${ax + 2.5} ${mid - 0.5}` }, 'history-graph-arrow');
    arrow.style.stroke = color;
    root.append(arrow);
  }
  return cell;
}
