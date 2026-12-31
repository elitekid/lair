import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserCall, BrowserOutcome, BrowserResult } from '../../shared/preview-agent';
import { editCandidate } from './agent-type';
import { draggableBackends, type DraggableScope } from './read-extra-targets';
import { frameKey, frameOrigin, refOf, type FrameFact, type FrameRef, type FrameSend, type FrameSessions } from './frames';
import { AUX_LINE_LIMIT, DIFF_MAX_BYTES, DIFF_MAX_LINES, DRAGGABLE_LIMIT, FRAME_DEPTH, FRAME_LIMIT, READ_OUTPUT_BYTES } from './read-limits';
import { baselineProblem, buildBaseline, formatTree, lineKey, mostlyChanged, planDiff, renderDiff, TOP_FRAME, type Baseline, type DiffMeta, type WalkLine } from './read-diff';
import { createScopeResolver, type ScopeRequest, type ScopeResolver, type ScopeTarget } from './read-scope';
import { sensitiveField } from './sensitive-field';
import { redactSecretText, secretCaptureState, secretCaptureNodes, secretRevision } from './secret-guard';

// Accessibility tree and diff reads use injected fields and functions independent of Electron and tab types.

/** Assign refs to these roles even without names so fill and upload can target unlabeled file and selection controls. */
/** Use one row for date, time, datetime-local, month and week inputs. Skip inner year, month and day spinbuttons. */
export const DATE_ROLES = new Set(['Date', 'DateTime', 'InputTime']);
export const FORM_ROLES = new Set(['textbox', 'checkbox', 'radio', 'combobox', 'searchbox', 'slider', 'spinbutton', 'switch', 'listbox', 'PopUpButton', ...DATE_ROLES]);
export const INTERACTIVE_ROLES = new Set([...FORM_ROLES, 'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab',
  'option', 'treeitem', 'DisclosureTriangle', 'ListBoxOption']);
const SKIPPED_ROLES = new Set(['generic', 'none', 'InlineTextBox', 'LineBreak', 'RootWebArea']);
// Check DOM attributes for input roles because AX properties may omit HTML autocomplete purposes.
const TEXT_INPUT_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox']);
type ReadBaseline = Baseline & { secretRevision?: number };

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Nested elements carry frame session and document generation for their backendNodeId. Document changes invalidate the ref. */
export interface TreeRefEntry { backendNodeId: number; doc: number; read: number; frame?: FrameRef }

/** Tab fields used by tree and diff reads. */
export interface TreeTab {
  doc: number;
  readSeq: number;
  refs: Map<string, TreeRefEntry>;
  readBase: ReadBaseline | 'over' | null;
  restoreGen: number;
  shareGen: number;
  mainFrameId: string | null;
  frames: FrameSessions;
}

/** Call context fields needed for tree and diff reads. */
export interface TreeContext {
  language: BrowserCall['language'];
}

export interface TreeReaderDeps<T extends TreeTab, C extends TreeContext> {
  /** Advance and return the read sequence, invalidating old refs. */
  nextRead(): number;
  /** One debugger command with per-call cancellation checks and timeout. */
  cdp(tab: T, ctx: C, method: string, params?: Params): Promise<Params>;
  /** Timed object release command without abort checks. */
  sendQuiet(tab: T, method: string, params?: Params, sessionId?: string): Promise<Params>;
  /** Create a frame session command sender. */
  frameSend(tab: T, ctx: C): FrameSend;
  /** Enable Accessibility only during a single accessibility read. */
  withAccessibility<R>(tab: T, work: () => Promise<R>): Promise<R>;
  /** Must cancellation or timeout propagate to the caller? */
  isFatal(error: unknown): boolean;
  /** Does this origin pass navigation origin checks? */
  framePasses(tab: T, origin: string): boolean;
  /** Read result URL and title header. */
  readHeadOf(tab: T, language: BrowserCall['language']): string;
  /** Recheck participating frames immediately before returning and collect mismatched frame IDs. */
  staleFrames(tab: T, ctx: C, refs: readonly FrameRef[]): Promise<Set<string>>;
  /** Resolve scoped refs only for the current read, document and frame document. Otherwise return null. */
  refEntry(tab: T, ref: string): TreeRefEntry | null;
  /** Build the page result with tab and result headers. */
  pageResult(call: BrowserCall, tab: T, ctx: C, outcome: BrowserOutcome, body: string): BrowserResult;
}

/** Create tree and diff readers. Markdown is handled separately. */
export function createTreeReader<T extends TreeTab, C extends TreeContext>(deps: TreeReaderDeps<T, C>): (call: BrowserCall, tab: T, ctx: C) => Promise<BrowserResult> {
  const resolveScope = createScopeResolver<T, C>({ refEntry: deps.refEntry, cdp: deps.cdp, sendQuiet: deps.sendQuiet });
  return (call, tab, ctx) => readTreeLines(deps, resolveScope, call, tab, ctx);
}

/** Identify nodes by frame ID and document generation (empty for top level) plus backendNodeId. */
const nodeKey = (frame: FrameRef | undefined, node: number): string => `${frame ? `${frame.frameId}:${frame.frameDoc}:${frame.sessionId ?? ''}:${frame.targetGen}` : ''}|${node}`;

/**
 * Read the top frame accessibility tree as indented rows and build a ref table.
 * Full tree reads start a new sequence and table. Continuations and scoped reads reuse valid names and sequence numbers, adding only new nodes.
 */
async function readTreeLines<T extends TreeTab, C extends TreeContext>(deps: TreeReaderDeps<T, C>, resolveScope: ScopeResolver<T, C>, call: BrowserCall, tab: T, ctx: C): Promise<BrowserResult> {
  const { cdp, frameSend, withAccessibility, isFatal, framePasses, readHeadOf, staleFrames, pageResult } = deps;
  const doc = tab.doc;
  const revision = secretRevision(tab);
  const fields = secretCaptureNodes(tab);
  const recorded = fields.length ? new Set(fields.map(field => field.backendNodeId)) : undefined;
  const mode = call.action.op === 'read' ? call.action.mode ?? 'tree' : 'tree';
  const asked = call.action.op === 'read' ? call.action : null;
  // Only tree accepts offset continuation and ref or selector scope. Diff argument validation rejects them.
  const offset = mode === 'tree' ? asked?.offset ?? 0 : 0;
  const scopeAsked: ScopeRequest | null = mode !== 'tree' ? null : asked?.ref !== undefined ? { ref: asked.ref } : asked?.selector !== undefined ? { selector: asked.selector } : null;
  let target: ScopeTarget | null = null;
  if (scopeAsked) {
    const found = await resolveScope(tab, ctx, scopeAsked);
    if ('fail' in found) {
      const stale = found.fail === 'stale';
      return pageResult(call, tab, ctx, stale ? 'stale' : 'refused', engineText(stale ? RT.staleRef : found.fail === 'none' ? RT.scopeNone : RT.selectorUnreadable, ctx.language));
    }
    target = found;
  }
  /** Preserve names and sequence on continuation or scoped reads only with at least one current read entry for this document. */
  const seq = tab.readSeq;
  const carried = new Map<string, string>();
  let renamed = false;
  if ((offset > 0 || scopeAsked) && seq > 0) {
    const invalid: string[] = [];
    for (const [name, entry] of tab.refs) {
      if (entry.doc === tab.doc && entry.read === seq && (!entry.frame || tab.frames.valid(entry.frame))) carried.set(nodeKey(entry.frame, entry.backendNodeId), name);
      else invalid.push(name);
    }
    // Restart with a fresh sequence and table below when the table becomes too large.
    if (carried.size > 0 && tab.refs.size > DIFF_MAX_LINES * 2) { carried.clear(); renamed = true; }
    else for (const name of invalid) tab.refs.delete(name);
  }
  const keeping = carried.size > 0;
  const send = frameSend(tab, ctx);
  const release = (group: string, session?: string): Promise<unknown> => deps.sendQuiet(tab, 'Runtime.releaseObjectGroup', { objectGroup: group }, session);
  let walked: WalkLine[] = [];
  /** Map each row's frame key to the frame marker attached to its refs. */
  const frameByKey = new Map<string, FrameRef>();
  /** Map frame keys to iframe rows and names. Replace the row with a change notice if the frame changes during reading. */
  const frameLines = new Map<string, { line: WalkLine; name: string }>();
  let read = 0;
  let cost = 0;
  let overflow = false;
  let framesRead = 0;
  let framesTried = 0;
  let framesUnread = 0;
  let facts: Map<string, FrameFact> | null = null;
  let attachTried = false;
  const oneLine = (value: unknown, limit: number): string => {
    const text = redactSecretText(tab, String(value ?? ''));
    return (/^\s|\s$|[^\S ]|  /.test(text) ? text.replace(/\s+/g, ' ').trim() : text).slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  };
  const head = readHeadOf(tab, ctx.language);
  const keys: string[] = [];
  let auxUsed = 0;
  let dragLeft = DRAGGABLE_LIMIT;
  /** Stop traversal by returning false beyond 3,000 rows or 256 KB. Exclude focus-only and drag-only rows from the baseline to avoid displacement. */
  const emit = (line: WalkLine, aux = false): boolean => {
    walked.push(line);
    const key = lineKey(line.frame, doc, line.node, line.body);
    keys.push(key);
    if (aux) { auxUsed++; return true; }
    cost += Buffer.byteLength(key);
    if (keys.length - auxUsed > DIFF_MAX_LINES || cost > DIFF_MAX_BYTES) { overflow = true; return false; }
    return true;
  };
  /**
   * Read iframe contents and assign refs only if the effective frame origin passes navigation checks.
   * Skip opaque sandbox or data: origins and frames beyond 10 frames or depth 3. Enable auto-attach at the first frame absent from the top session tree.
   */
  type FrameVerdict = { kind: 'read'; fact: FrameFact; origin: string } | { kind: 'denied'; origin: string } | { kind: 'opaque' } | { kind: 'skipped' };
  const frameVerdict = async (session: string | undefined, nesting: number, backend: number | undefined): Promise<FrameVerdict> => {
    // Cap inspection attempts too so pages with many iframes cannot require commands for every frame even with a 10-frame read limit.
    if (backend === undefined || framesRead >= FRAME_LIMIT || nesting + 1 > FRAME_DEPTH || ++framesTried > FRAME_LIMIT * 4) return { kind: 'skipped' };
    try {
      const frameId = await tab.frames.ownerFrame(send, session, backend);
      if (frameId === null) return { kind: 'skipped' };
      let known = facts ??= await tab.frames.scan(send);
      let fact = known.get(frameId);
      if (!fact && !attachTried) {
        attachTried = true;
        if (await tab.frames.acquire('frames')) { known = facts = await tab.frames.scan(send); fact = known.get(frameId); }
      }
      if (!fact) return { kind: 'skipped' };
      const origin = frameOrigin(fact, known);
      if (origin === null) return { kind: 'opaque' };
      return framePasses(tab, origin) ? { kind: 'read', fact, origin } : { kind: 'denied', origin };
    } catch (error) {
      if (isFatal(error)) throw error;
      return { kind: 'skipped' };
    }
  };
  interface Scope { frameId: string | undefined; key: string; session: string | undefined; nesting: number; drag?: DraggableScope }
  /** Walk one frame's accessibility nodes in document order. Read other documents separately below their iframe rows. False indicates the baseline limit. */
  const backendOf = (node: Params): number | undefined => typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : undefined;
  const walkTree = async (nodes: Params[], scope: Scope, startDepth: number, rootNode?: Params): Promise<boolean> => {
    const byId = new Map<string, Params>();
    const root = rootNode ?? nodes.find(node => !node.parentId) ?? nodes[0];
    const protectedFields = new Set<Params>();
    // Parent AX names may incorporate child input values.
    const containsField = new Set<string>();
    const inspections: Promise<void>[] | undefined = secretCaptureState(tab) ? [] : undefined;
    for (const node of nodes) {
      byId.set(String(node.nodeId), node);
      const isField = (scope.session === undefined && recorded?.has(node.backendDOMNodeId))
        || (node.properties ?? []).some((property: Params) =>
          (property.name === 'protected' && property.value?.value === true)
          || (property.name === 'autocomplete' && String(property.value?.value).toLowerCase().split(/\s+/).includes('one-time-code')));
      if (isField) protectedFields.add(node);
      else if (inspections && node.backendDOMNodeId && (TEXT_INPUT_ROLES.has(node.role?.value) || node.role?.value === 'button')) {
        inspections.push(send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId }, scope.session).then(({ node: element }) => {
          const attributes = element.attributes ?? [];
          const attrs = new Map<string, string>();
          for (let i = 0; i < attributes.length; i += 2) attrs.set(attributes[i], attributes[i + 1]);
          if (sensitiveField(element.nodeName, attrs.get('type') ?? '', attrs.get('autocomplete') ?? '')) protectedFields.add(node);
        }));
      }
    }
    if (inspections) await Promise.all(inspections);
    for (const node of protectedFields) {
      let parent = node.parentId;
      while (parent !== undefined && !containsField.has(String(parent))) {
        containsField.add(String(parent));
        parent = byId.get(String(parent))?.parentId;
      }
    }
    // Apply full-read masking even when a selector or ref directly targets StaticText inside an input.
    if (rootNode) {
      let parent = byId.get(String(rootNode.parentId));
      while (parent) {
        if (protectedFields.has(parent)) return true;
        parent = byId.get(String(parent.parentId));
      }
    }
    // Search the DOM for roleless draggable targets only in the current document, allowed frame or scoped element. Share the candidate budget across the read.
    const picked = scope.drag && dragLeft > 0 ? await draggableBackends(send, release, isFatal, scope.drag, dragLeft) : { found: new Set<number>(), tried: 0 };
    const draggable = picked.found;
    dragLeft -= picked.tried;
    // Traverse up to 3,000 rows or 256 KB independently of the 8 KB output. Omit the baseline if exceeded.
    const stack: Array<{ node: Params; depth: number; parentName?: string }> = root ? [{ node: root, depth: startDepth }] : [];
    while (stack.length) {
      const { node, depth, parentName } = stack.pop()!;
      if (typeof node.frameId === 'string' && scope.frameId !== undefined && node.frameId !== scope.frameId) continue;
      let childDepth = depth;
      let shownName: string | undefined;
      const role = String(node.role?.value ?? '');
      const hiddenValue = protectedFields.has(node);
      // AX may expose value as name after an input becomes a button.
      const valueName = (hiddenValue && (node.name?.value === node.value?.value || role === 'button')) ||
        (node.name?.sources ?? []).some((source: Params) => !source.superseded && source.value !== undefined && (
          hiddenValue && source.attribute === 'value' || source.type === 'contents' && (hiddenValue || containsField.has(String(node.nodeId)))));
      const name = node.ignored || valueName ? '' : oneLine(node.name?.value, 120);
      const backend = backendOf(node);
      if (/^iframe/i.test(role)) {
        // Insert a separate frame document read beneath this row instead of traversing node children. Never include denied frame contents.
        if (node.ignored) continue;
        const verdict = await frameVerdict(scope.session, scope.nesting, backend);
        const body = verdict.kind === 'read' ? engineText(RT.frameRead, ctx.language)(name, verdict.origin)
          : verdict.kind === 'denied' ? engineText(RT.frameDenied, ctx.language)(name, verdict.origin)
            : verdict.kind === 'opaque' ? engineText(RT.frameOpaque, ctx.language)(name) : engineText(RT.frameSkipped, ctx.language)(name);
        const frameLine: WalkLine = { frame: scope.key, depth, node: backend, eligible: false, body };
        if (!emit(frameLine)) return false;
        let inner: Params[] | null = null;
        if (verdict.kind === 'read') {
          try { inner = await tab.frames.tree(send, verdict.fact); } catch (error) { if (isFatal(error)) throw error; }
        }
        if (verdict.kind === 'read' && inner) {
          framesRead++;
          const ref = refOf(verdict.fact);
          const key = frameKey(ref);
          frameByKey.set(key, ref);
          frameLines.set(key, { line: frameLine, name });
          const drag: DraggableScope = ref.sessionId !== undefined ? { session: ref.sessionId } : { session: scope.session, frameOwner: backend };
          if (!await walkTree(inner, { frameId: ref.frameId, key, session: ref.sessionId, nesting: scope.nesting + 1, drag }, depth + 1)) return false;
        } else framesUnread++;
        continue;
      }
      // Show focusable richtext or plaintext editable nodes as textboxes with refs even for generic or none roles. Use existing attributes only.
      const { editor, richtext, focusable } = editCandidate(node.properties as Params[] | undefined);
      // Also assign refs to tabindex focus targets such as hover menu triggers and to draggable elements. Preserve displayed roles.
      const dragTarget = backend !== undefined && draggable.has(backend);
      const focusTarget = !editor && focusable;
      // Mark focus-only and drag-only rows as auxiliary. Cap focus-only rows in document order and include draggable targets under their separate 60-candidate budget.
      const aux = !editor && SKIPPED_ROLES.has(role) && (dragTarget || focusTarget);
      if (!node.ignored && role && (!SKIPPED_ROLES.has(role) || editor || (aux && (dragTarget || auxUsed < AUX_LINE_LIMIT)))) {
        if (!(role === 'StaticText' && (!name || (parentName && parentName.includes(name))))) {
          const states: string[] = richtext ? ['richtext'] : [];
          if (dragTarget) states.push('draggable');
          for (const property of (node.properties ?? []) as Params[]) {
            const value = property.value?.value;
            if (property.name === 'checked' && (value === true || value === 'true')) states.push('checked');
            else if (property.name === 'checked' && value === 'mixed') states.push('checked=mixed');
            else if (property.name === 'disabled' && value === true) states.push('disabled');
            else if (property.name === 'focused' && value === true) states.push('focused');
          }
          const value = hiddenValue ? '' : oneLine(node.value?.value, 120);
          // Unique r<read>-<n> names prevent old refs from targeting new elements. Only approved frame rows reach this point.
          const line: WalkLine = { frame: scope.key, depth, node: backend, eligible: (INTERACTIVE_ROLES.has(role) || editor || dragTarget || focusTarget) && backend !== undefined,
            body: `${SKIPPED_ROLES.has(role) ? (editor ? 'textbox' : dragTarget ? 'draggable' : 'focusable') : role}${name ? ` "${name}"` : ''}${value ? engineText(RT.readValue, ctx.language)(JSON.stringify(value)) : ''}${states.length ? ` (${states.join(', ')})` : ''}` };
          if (!emit(line, aux)) return false;
          shownName = name;
          childDepth = depth + 1;
        }
      }
      if (hiddenValue || DATE_ROLES.has(role)) continue;
      const children = node.childIds ?? [];
      for (let index = children.length - 1; index >= 0; index--) {
        const child = byId.get(String(children[index]));
        if (child) stack.push({ node: child, depth: childDepth, parentName: shownName });
      }
    }
    return true;
  };
  // Keep Accessibility enabled through frame reads. Each read has its own reason so other reads can finish independently.
  let missing = false;
  await withAccessibility(tab, async () => {
    const tree = target?.frame ? null : await cdp(tab, ctx, 'Accessibility.getFullAXTree');
    const mainFrame = target?.frame ? undefined : (await cdp(tab, ctx, 'Page.getFrameTree')).frameTree?.frame?.id as string | undefined;
    // Reuse the current read sequence for valid continuation and scoped tables. Obtain a separate prefix only for new nodes.
    if (keeping) read = seq;
    else read = tab.readSeq = deps.nextRead();
    if (!target) {
      await walkTree((tree?.nodes ?? []) as Params[], { frameId: mainFrame ?? tab.mainFrameId ?? undefined, key: TOP_FRAME, session: undefined, nesting: 0, drag: {} }, 0);
      return;
    }
    if (!target.frame) {
      const nodes = (tree?.nodes ?? []) as Params[];
      const root = nodes.find(node => node.backendDOMNodeId === target!.backendNodeId);
      if (!root) { missing = true; return; }
      await walkTree(nodes, { frameId: mainFrame ?? tab.mainFrameId ?? undefined, key: TOP_FRAME, session: undefined, nesting: 0, drag: { element: target!.backendNodeId } }, 0, root);
      return;
    }
    // Locate nested elements in their frame document tree and include that frame in the final recheck.
    const want = target.frame;
    const fact = (facts ??= await tab.frames.scan(send)).get(want.frameId);
    if (!fact || !tab.frames.valid(want) || fact.frameDoc !== want.frameDoc || fact.targetGen !== want.targetGen || fact.sessionId !== want.sessionId) { missing = true; return; }
    const inner = await tab.frames.tree(send, fact);
    const root = inner.find(node => node.backendDOMNodeId === target!.backendNodeId);
    if (!root) { missing = true; return; }
    const ref = refOf(fact);
    const key = frameKey(ref);
    frameByKey.set(key, ref);
    await walkTree(inner, { frameId: ref.frameId, key, session: ref.sessionId, nesting: Math.max(1, fact.depth), drag: { session: ref.sessionId, element: target!.backendNodeId } }, 0, root);
  });
  if (missing) return pageResult(call, tab, ctx, scopeAsked && 'ref' in scopeAsked ? 'stale' : 'refused', engineText(scopeAsked && 'ref' in scopeAsked ? RT.staleRef : RT.scopeNotInTree, ctx.language));
  // Recheck all participating frames before output. Retain only the iframe row if document generation, session or origin checks fail.
  const staleIds = await staleFrames(tab, ctx, [...frameByKey.values()]);
  if (secretRevision(tab) !== revision) return pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
  const staleKeys = new Set([...frameByKey].filter(([, ref]) => staleIds.has(ref.frameId)).map(([key]) => key));
  const frameChanged = staleKeys.size > 0;
  if (frameChanged) {
    walked = walked.filter(line => !staleKeys.has(line.frame));
    for (const key of staleKeys) {
      const found = frameLines.get(key);
      if (found) found.line.body = engineText(RT.frameStale, ctx.language)(found.name);
    }
  }
  const frameTail = [framesUnread > 0 ? engineText(RT.frameUnreadable, ctx.language)(framesUnread) : '', frameChanged ? engineText(RT.frameChanged, ctx.language) : ''].filter(Boolean);
  const meta: DiffMeta = { sessionId: call.sessionId, doc, restoreGen: tab.restoreGen, shareGen: tab.shareGen };
  /** Convert formatTree or renderDiff refAt names indexed by row into ref entries with frame markers where applicable. */
  const registered = (refAt: ReadonlyArray<string | undefined>, entries = new Map<string, TreeRefEntry>()): Map<string, TreeRefEntry> => {
    walked.forEach((line, index) => {
      const ref = refAt[index];
      if (ref === undefined || line.node === undefined) return;
      const frame = line.frame === TOP_FRAME ? undefined : frameByKey.get(line.frame);
      entries.set(ref, { backendNodeId: line.node, doc, read, ...(frame ? { frame } : {}) });
    });
    return entries;
  };
  let intro = '';
  // Frame changes omit rows, so skip both diff generation and baseline storage.
  if (mode === 'diff' && !frameChanged) {
    const previous = tab.readBase;
    const base = previous && previous !== 'over' && (previous.secretRevision ?? 0) !== revision ? null : previous;
    let problem = baselineProblem(base, meta) ?? (overflow ? 'limit' : null);
    if (!problem && base && base !== 'over') {
      const plan = planDiff(base, keys, walked);
      if (mostlyChanged(plan, base.keys.length, walked.length)) problem = 'half';
      else {
        const out = renderDiff(plan, walked, { language: ctx.language, head, read, limit: READ_OUTPUT_BYTES });
        tab.refs = registered(out.refAt);
        // Clear the baseline after truncated diffs to force a full read on the next diff.
        tab.readBase = out.truncated || tab.doc !== doc ? null : buildBaseline(meta, walked, keys, out.refAt);
        if (tab.readBase && revision) tab.readBase.secretRevision = revision;
        return pageResult(call, tab, ctx, 'done', [out.text, ...frameTail].join('\n'));
      }
    }
    if (problem) intro = `${engineText(RT.diffFull, ctx.language)(engineText(RT.diffReason, ctx.language)(problem))}\n`;
  }
  const total = walked.length;
  const scopeLine = scopeAsked ? engineText(RT.treeScope, ctx.language)('ref' in scopeAsked ? 'ref' : 'selector', oneLine('ref' in scopeAsked ? scopeAsked.ref : scopeAsked.selector, 120)) : '';
  // When continuing a valid table, keep old names and assign a fresh prefix only to new nodes without advancing the read sequence.
  let fresh = 0;
  let prefix = 0;
  const keepName = (line: WalkLine): string | undefined => {
    if (!line.eligible || line.node === undefined) return undefined;
    const key = nodeKey(line.frame === TOP_FRAME ? undefined : frameByKey.get(line.frame), line.node);
    let name = carried.get(key);
    if (name === undefined) {
      if (!prefix) prefix = deps.nextRead();
      name = `r${prefix}-${++fresh}`;
      carried.set(key, name);
    }
    return name;
  };
  const renamedLine = renamed ? engineText(RT.refsRenamed, ctx.language) : '';
  // Reserve 400 for the final line.
  const output = formatTree(walked, read, Buffer.byteLength(head) + (scopeLine ? Buffer.byteLength(scopeLine) + 1 : 0) + (renamedLine ? Buffer.byteLength(renamedLine) + 1 : 0) + 400, READ_OUTPUT_BYTES, offset, keeping ? keepName : undefined);
  // Append only scoped reads to the previous table. Replace the table after full traversals to remove vanished nodes.
  if (keeping && scopeAsked) registered(output.refAt, tab.refs);
  else tab.refs = registered(output.refAt);
  // Refresh diff baselines only for full trees including continuations. Leave them unchanged for scoped reads.
  if (!scopeAsked) {
    tab.readBase = tab.doc !== doc || frameChanged ? null : overflow ? 'over' : buildBaseline(meta, walked, keys, output.refAt);
    if (tab.readBase && tab.readBase !== 'over' && revision) tab.readBase.secretRevision = revision;
  }
  const shown = offset > 0 && offset >= total ? [engineText(RT.treeNoMore, ctx.language)(total)] : output.out;
  const tail = [output.truncated ? engineText(RT.treeMore, ctx.language)(output.next, total) : '', overflow ? engineText(RT.treeOverflow, ctx.language)(total) : '', ...frameTail].filter(Boolean);
  return pageResult(call, tab, ctx, 'done', intro + [head, ...(renamedLine ? [renamedLine] : []), ...(scopeLine ? [scopeLine] : []), ...shown, ...tail].join('\n'));
}
