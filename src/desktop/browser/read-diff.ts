import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { engineText, type EngineLanguage, type EngineTextEntry } from '../../shared/engine-text';

// Pure browser_read diff calculations without services, tabs or settings.
// Tree reads store a per-tab row key baseline separately from 8 KB output. Diff reads compare it against new rows as multisets.

/** read-limits.ts defines baseline row and key byte limits DIFF_MAX_LINES and DIFF_MAX_BYTES. */
/** Maximum removed rows to display. Omitting more marks truncation and clears the baseline. */
export const DIFF_REMOVED_SHOWN = 40;
/** Top frame target generation. Nested reads store their frame key here. */
export const TOP_FRAME = 'top';

const SEP = '\u0001';

/** One traversed row. depth is indentation, body excludes indentation and ref, node is backendDOMNodeId and eligible permits a ref. */
export interface WalkLine { frame: string; depth: number; body: string; node: number | undefined; eligible: boolean }

/** Fields that must match between baseline creation and comparison. */
export interface DiffMeta { sessionId: string; doc: number; restoreGen: number; shareGen: number }

/** Parallel row arrays for keys, assigned refs or undefined and backendDOMNodeId. */
export interface Baseline extends DiffMeta { keys: string[]; refs: Array<string | undefined>; nodes: Array<number | undefined> }

export type DiffFallback = 'none' | 'session' | 'doc' | 'restore' | 'share' | 'half' | 'limit';

export const lineKey = (frame: string, doc: number, node: number | undefined, body: string): string => `${frame}${SEP}${doc}${SEP}${node ?? ''}${SEP}${body}`;
const bodyOfKey = (key: string): string => { let at = -1; for (let step = 0; step < 3; step++) at = key.indexOf(SEP, at + 1); return key.slice(at + 1); };
/** out holds up to 8 KB from start, refAt and refs cover all traversed rows and next is the resume offset after the last emitted row. */
export interface TreeOutput { out: string[]; refAt: Array<string | undefined>; refs: Array<[string, number]>; truncated: boolean; next: number }

/**
 * Render indented rows with refs from start within limit (8 KB), accounting for spent header bytes. Preserve byte-identical tree output within budget.
 * Assign r<read>-<n> to all traversed rows in order regardless of output. Optional nameOf preserves earlier names on continuation.
 */
export function formatTree(lines: readonly WalkLine[], read: number, spent: number, limit: number, start = 0, nameOf?: (line: WalkLine, index: number) => string | undefined): TreeOutput {
  const refAt: Array<string | undefined> = [];
  const refs: Array<[string, number]> = [];
  let fresh = 0;
  lines.forEach((line, index) => {
    const ref = nameOf ? nameOf(line, index) : line.eligible && line.node !== undefined ? `r${read}-${++fresh}` : undefined;
    refAt.push(ref);
    if (ref !== undefined && line.node !== undefined) refs.push([ref, line.node]);
  });
  const out: string[] = [];
  let bytes = spent;
  let truncated = false;
  let next = Math.min(Math.max(start, 0), lines.length);
  for (let index = next; index < lines.length; index++) {
    const line = lines[index]!;
    const ref = refAt[index];
    const text = `${'  '.repeat(Math.min(line.depth, 20))}${line.body}${ref ? ` [${ref}]` : ''}`;
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > limit) { truncated = true; break; }
    out.push(text);
    next = index + 1;
  }
  return { out, refAt, refs, truncated, next };
}

export function buildBaseline(meta: DiffMeta, lines: readonly WalkLine[], keys: string[], refAt: ReadonlyArray<string | undefined>): Baseline {
  return { ...meta, keys, refs: lines.map((_line, index) => refAt[index]), nodes: lines.map(line => line.node) };
}

/** Reason the baseline is unusable or null if usable. 'over' indicates the previous tree exceeded baseline limits. */
export function baselineProblem(base: Baseline | 'over' | null, meta: DiffMeta): DiffFallback | null {
  if (base === null) return 'none';
  if (base === 'over') return 'limit';
  if (base.sessionId !== meta.sessionId) return 'session';
  if (base.doc !== meta.doc) return 'doc';
  if (base.restoreGen !== meta.restoreGen) return 'restore';
  if (base.shareGen !== meta.shareGen) return 'share';
  return null;
}

export interface DiffPlan {
  /** Positions of added rows in new document order, including ambiguous ref rows. */
  added: number[];
  /** Removed row text in old document order. */
  removed: string[];
  same: number;
  /** Map unchanged ref positions in the new read to old names and node IDs. */
  reuse: Map<number, { ref: string; node: number }>;
}

/** Unique top document nodes in the same order preclude identical keys at different positions. */
function alignedDiff(base: Baseline, nextKeys: readonly string[], next: readonly WalkLine[]): DiffPlan | null {
  if (base.keys.length !== next.length) return null;
  const seen = new Set<number>();
  // Avoid building and discarding earlier comparisons and refs if duplicates or child frames appear later.
  for (let index = 0; index < next.length; index++) {
    const { frame, node, eligible } = next[index]!;
    const old = base.keys[index]!;
    if (frame !== TOP_FRAME || !old.startsWith(TOP_FRAME + SEP) ||
        node === undefined || node !== base.nodes[index] || seen.has(node)) return null;
    if (eligible && base.refs[index] === undefined && old === nextKeys[index]) return null;
    seen.add(node);
  }
  const plan: DiffPlan = { added: [], removed: [], same: 0, reuse: new Map() };
  for (let index = 0; index < next.length; index++) {
    const old = base.keys[index]!;
    if (old !== nextKeys[index]) {
      plan.added.push(index);
      plan.removed.push(bodyOfKey(old));
      continue;
    }
    const line = next[index]!;
    if (line.eligible) plan.reuse.set(index, { ref: base.refs[index]!, node: line.node! });
    plan.same++;
  }
  return plan;
}

/** Compare key multiplicities ignoring order. Reuse refs only for rows with nodes and unique keys in both reads. */
export function planDiff(base: Baseline, nextKeys: readonly string[], next: readonly WalkLine[]): DiffPlan {
  const aligned = alignedDiff(base, nextKeys, next);
  if (aligned) return aligned;
  const baseAt = new Map<string, { indices: number[]; used: number; nextCount: number }>();
  base.keys.forEach((key, index) => {
    const group = baseAt.get(key);
    if (group) group.indices.push(index);
    else baseAt.set(key, { indices: [index], used: 0, nextCount: 0 });
  });
  for (const key of nextKeys) {
    const group = baseAt.get(key);
    if (group) group.nextCount++;
  }
  const taken = new Uint8Array(base.keys.length);
  const plan: DiffPlan = { added: [], removed: [], same: 0, reuse: new Map() };
  next.forEach((line, index) => {
    const group = baseAt.get(nextKeys[index]!);
    if (!group || group.used >= group.indices.length) { plan.added.push(index); return; }
    const at = group.indices[group.used++]!;
    taken[at] = 1;
    if (!line.eligible) { plan.same++; return; }
    const oldRef = base.refs[at];
    if (group.indices.length === 1 && group.nextCount === 1 && oldRef !== undefined && line.node !== undefined) {
      plan.same++;
      plan.reuse.set(index, { ref: oldRef, node: line.node });
      return;
    }
    plan.added.push(index);
  });
  base.keys.forEach((key, index) => { if (!taken[index]) plan.removed.push(bodyOfKey(key)); });
  return plan;
}

/** Prefer a full read if more than half the rows changed. */
export const mostlyChanged = (plan: DiffPlan, baseLines: number, nextLines: number): boolean =>
  Math.max(plan.added.length, plan.removed.length) * 2 > Math.max(baseLines, nextLines);

export interface DiffOutput { text: string; truncated: boolean; refAt: Array<string | undefined>; refs: Array<[string, number]> }

/** Render header, summary, indented additions with new refs, up to 40 removed text rows and ref guidance. Mark truncated for 8 KB clipping or omitted removals. */
export function renderDiff(plan: DiffPlan, next: readonly WalkLine[], options: { language: EngineLanguage; head: string; read: number; limit: number }): DiffOutput {
  const say = <V>(entry: EngineTextEntry<V>): V => engineText(entry, options.language);
  const refAt: Array<string | undefined> = next.map(() => undefined);
  const refs: Array<[string, number]> = [];
  for (const [index, kept] of plan.reuse) { refAt[index] = kept.ref; refs.push([kept.ref, kept.node]); }
  const lines: string[] = [options.head];
  let bytes = Buffer.byteLength(options.head) + 400;
  let truncated = false;
  const push = (text: string): boolean => {
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > options.limit) { truncated = true; return false; }
    lines.push(text);
    return true;
  };
  push(say(RT.diffSummary)(plan.added.length, plan.removed.length, plan.same));
  let fresh = 0;
  if (plan.added.length && push(say(RT.diffAddedHead))) {
    for (const index of plan.added) {
      const line = next[index]!;
      const ref = line.eligible && line.node !== undefined ? `r${options.read}-${fresh + 1}` : '';
      if (!push(`${'  '.repeat(Math.min(line.depth, 20))}${line.body}${ref ? ` [${ref}]` : ''}`)) break;
      if (ref) { fresh++; refAt[index] = ref; refs.push([ref, line.node!]); }
    }
  }
  if (!truncated && plan.removed.length && push(say(RT.diffRemovedHead))) {
    for (const body of plan.removed.slice(0, DIFF_REMOVED_SHOWN)) if (!push(body)) break;
    if (!truncated && plan.removed.length > DIFF_REMOVED_SHOWN) { truncated = true; push(say(RT.diffRemovedMore)(plan.removed.length - DIFF_REMOVED_SHOWN)); }
  }
  if (truncated) lines.push(say(RT.truncated));
  else if (plan.reuse.size) lines.push(say(RT.diffKeepRefs));
  return { text: lines.join('\n'), truncated, refAt, refs };
}
