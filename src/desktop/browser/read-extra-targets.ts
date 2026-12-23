// Find draggable elements lacking ref-eligible accessibility roles for read-tree.ts.
import { DRAGGABLE_LIMIT } from './read-limits';

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
/** Release object groups even on cancellation using dispatch without abort checks. */
type Release = (group: string, session?: string) => Promise<unknown>;
type Send = (method: string, params?: Params, sessionId?: string) => Promise<Params>;

/** Search the session's top document, a same-process iframe via frameOwner or a scoped element. */
export interface DraggableScope { session?: string; frameOwner?: number; element?: number }

const GROUP = 'lair-draggable';
/** Stop in-page traversal at the limit and return an array or null, avoiding transfer of every node ID. */
const PICK = `const pick = (root, limit) => { const list = []; if (root.matches && root.matches('[draggable="true"]')) list.push(root);
  const walker = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let el = walker.nextNode(); el && list.length < limit; el = walker.nextNode()) if (el.getAttribute('draggable') === 'true') list.push(el);
  return list.length ? list : null; };`;

/**
 * Return up to limit backendNodeIds for draggable="true" within scope. Batch element checks for 2 to 4 round trips per scope.
 * tried counts attempted candidates including failures for deduction from the caller's shared budget.
 * Skip individual vanished elements. Propagate only cancellation and timeouts (isFatal) and let other failures yield empty results.
 */
export async function draggableBackends(send: Send, release: Release, isFatal: (error: unknown) => boolean, scope: DraggableScope, limit: number = DRAGGABLE_LIMIT): Promise<{ found: Set<number>; tried: number }> {
  const found = new Set<number>();
  let tried = 0;
  if (limit <= 0) return { found, tried };
  let fatal: unknown;
  try {
    let list: Params;
    if (scope.frameOwner !== undefined || scope.element !== undefined) {
      const { object } = await send('DOM.resolveNode', { backendNodeId: scope.frameOwner ?? scope.element, objectGroup: GROUP }, scope.session);
      const body = scope.frameOwner !== undefined ? 'const d = this.contentDocument; return d ? pick(d, limit) : null;' : 'return pick(this, limit);';
      list = await send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: `function (limit) { ${PICK} ${body} }`, arguments: [{ value: limit }], objectGroup: GROUP }, scope.session);
    } else list = await send('Runtime.evaluate', { expression: `(() => { ${PICK} return pick(document, ${Math.floor(limit)}); })()`, objectGroup: GROUP }, scope.session);
    const arrayId = list.result?.objectId as string | undefined;
    if (arrayId) {
      const { result } = await send('Runtime.getProperties', { objectId: arrayId, ownProperties: true }, scope.session);
      const items = ((result ?? []) as Params[]).filter(item => /^\d+$/.test(String(item.name)) && typeof item.value?.objectId === 'string');
      tried = items.length;
      await Promise.all(items.map(async item => {
        try {
          const { node } = await send('DOM.describeNode', { objectId: item.value.objectId }, scope.session);
          if (typeof node?.backendNodeId === 'number') found.add(node.backendNodeId);
        } catch (error) { if (isFatal(error)) fatal ??= error; }
      }));
    }
  } catch (error) { tried = Math.max(tried, 1); if (isFatal(error)) fatal ??= error; }
  finally { await release(GROUP, scope.session).catch(() => undefined); }
  if (fatal !== undefined) throw fatal;
  return { found, tried };
}
