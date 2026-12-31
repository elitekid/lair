import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserAction, BrowserCall, BrowserResult } from '../../shared/preview-agent';
import { editCandidate } from './agent-type';
import { DATE_ROLES, FORM_ROLES, INTERACTIVE_ROLES, type TreeRefEntry, type TreeTab } from './read-tree';
import { redactSecretText, secretCaptureNodes } from './secret-guard';

/** Refs targeted by the action for frame checks. */
export function frameRefsOf(action: BrowserAction): Array<string | undefined> {
  switch (action.op) {
    case 'click': case 'hover': case 'scroll': case 'type': case 'upload': case 'wait': return [action.ref];
    case 'fill': return Array.isArray(action.fields) ? action.fields.map(field => field?.ref) : [];
    case 'drag': return [action.from?.ref, action.to?.ref];
    default: return [];
  }
}

interface AXNode {
  nodeId: string;
  parentId?: string;
  childIds?: string[];
  frameId?: string;
  backendDOMNodeId?: number;
  ignored?: boolean;
  name?: { value?: string };
  role?: { value?: string };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
}

type TargetTab = Pick<TreeTab, 'doc' | 'readSeq' | 'refs' | 'mainFrameId'>;
const normalize = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

// CDP may return nodes in breadth-first order. Count matches in document order.
function candidates(tab: TargetTab, nodes: AXNode[], form: boolean) {
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const root = nodes.find(node => !node.parentId) ?? nodes[0];
  const frame = tab.mainFrameId ?? root?.frameId;
  const secrets = new Set(secretCaptureNodes(tab).map(field => field.backendNodeId));
  const found: Array<{ name: string; id: number; interactive: boolean }> = [];
  const control = (node: AXNode) => INTERACTIVE_ROLES.has(node.role?.value ?? '') || editCandidate(node.properties).editor;
  const holding = new Map<string, boolean>();
  const holdsControl = (node: AXNode): boolean => {
    let held = holding.get(node.nodeId);
    if (held === undefined) {
      held = (node.childIds ?? []).some(childId => {
        const child = byId.get(childId);
        return !!child && (control(child) || holdsControl(child));
      });
      holding.set(node.nodeId, held);
    }
    return held;
  };
  const stack: Array<{ node: AXNode; parent?: AXNode }> = root ? [{ node: root }] : [];
  while (stack.length) {
    const { node, parent } = stack.pop()!;
    const role = node.role?.value ?? '';
    if ((node.frameId && frame && node.frameId !== frame) || /^iframe/i.test(role) || (parent && role === 'RootWebArea')) continue;
    const has = (key: string) => node.properties?.some(p => p.name === key && p.value?.value === true);
    if (has('hidden')) continue;
    const { editor } = editCandidate(node.properties);
    const id = role === 'StaticText' ? parent?.backendDOMNodeId : node.backendDOMNodeId;
    const protectedField = has('protected') || (id !== undefined && secrets.has(id));
    if (!node.ignored && id && node.name?.value && role !== 'RootWebArea' && role !== 'InlineTextBox'
      && (!form || editor || FORM_ROLES.has(role)) && !(role === 'StaticText' && parent?.ignored)) {
      const name = normalize(node.name.value);
      const interactive = control(node);
      const box = role === 'StaticText' ? parent! : node;
      if (name && redactSecretText(tab, node.name.value) === node.name.value && (interactive || control(box) || !holdsControl(box))) {
        found.push({ name, id, interactive });
      }
    }
    // Never treat an input value or a date control's internal spin buttons as a target.
    if (protectedField || editor || DATE_ROLES.has(role) || role === 'textbox' || role === 'searchbox') continue;
    for (let i = (node.childIds?.length ?? 0) - 1; i >= 0; i--) {
      const child = byId.get(node.childIds![i]);
      if (child) stack.push({ node: child, parent: node });
    }
  }
  return found;
}

function match(items: ReturnType<typeof candidates>, text: string, nth?: number) {
  const query = normalize(text);
  const exact = items.filter(item => item.name === query);
  const interactive = exact.filter(item => item.interactive);
  const matches = interactive.length ? interactive : exact.length ? exact : items.filter(item => item.name.includes(query));
  const ids = [...new Set(matches.map(item => item.id))];
  const id = ids.length > 1 && (!nth || !exact.length) ? undefined : ids[(nth ?? 1) - 1];
  return { id, count: ids.length };
}

export function needsTextTarget(action: BrowserAction) {
  return action.op === 'click' ? action.text !== undefined : action.op === 'fill' && action.fields.some(field => field.label !== undefined);
}

/** Resolve the entire action before checking CAPTCHA, arming the chooser or signing an approval. */
export async function withTextTargets(call: BrowserCall, tab: TargetTab, tree: () => Promise<AXNode[]>,
  refuse: (outcome: 'stale' | 'refused', reason: string) => BrowserResult, run: (resolved: BrowserCall) => Promise<BrowserResult>): Promise<BrowserResult> {
  const { action, language } = call;
  if (action.op !== 'click' && action.op !== 'fill') return run(call);
  const fail = (outcome: 'stale' | 'refused', reason: string) => ({ ...refuse(outcome, reason), retryable: true });
  const { doc, readSeq: read, refs } = tab;
  const nodes = await tree();
  if (doc !== tab.doc || read !== tab.readSeq || refs !== tab.refs) return fail('stale', engineText(RT.staleRef, language));
  const items = candidates(tab, nodes, action.op === 'fill');
  const added = new Map<string, TreeRefEntry>();
  const resolve = (text: string, nth?: number) => {
    const { id, count } = match(items, text, nth);
    if (!id) return fail('refused', engineText(RT.targetCount, language)(count));
    // Keep the signed action stable across the approval round trip without advancing the read sequence.
    const ref = `ax-${id}`;
    added.set(ref, { backendNodeId: id, doc, read });
    return ref;
  };
  let resolved: BrowserAction;
  if (action.op === 'click') {
    const { text, nth, ...rest } = action;
    const ref = resolve(text!, nth);
    if (typeof ref !== 'string') return ref;
    resolved = { ...rest, ref };
  } else {
    const fields = [];
    for (const { label, nth, ...field } of action.fields) {
      if (label === undefined) fields.push(field);
      else {
        const ref = resolve(label, nth);
        if (typeof ref !== 'string') return ref;
        fields.push({ ...field, ref });
      }
    }
    resolved = { ...action, fields };
  }
  for (const [key, entry] of added) refs.set(key, entry);
  try {
    return await run({ ...call, action: resolved });
  } finally {
    for (const [key, entry] of added) if (refs.get(key) === entry) refs.delete(key);
  }
}
