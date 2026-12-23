/**
 * Frame checks for autofill using a flattened Page.getFrameTree result.
 * Only manual login fill may target a same-session cross-origin child matching the entry origin exactly. Other fills require a same-origin chain to the top.
 */

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** CDP frame ID, document loaderId and securityOrigin (empty string for missing or 'null'). */
export interface FillFrameInfo { id: string; loaderId: string; origin: string; parentId: string | null }
export interface FillFrameTree { top: FillFrameInfo; all: FillFrameInfo[] }

/**
 * Recheck field and top frame IDs and loaderIds plus the field frame origin immediately before input.
 * For manual cross-origin login fill, crossTopOrigin must still match the original top origin and the field frame must remain a connected descendant.
 * Otherwise the top and the entire chain must match origin.
 */
export interface FillFrameGuard { frameId: string; loaderId: string; topFrameId: string; topLoaderId: string; origin: string; crossTopOrigin?: string }

/** Require a connected active field in its own document. ownersFocused checks inaccessible cross-origin parents via CDP. */
export const FIELD_FOCUS = `function () { return this === document.activeElement && this.isConnected; }`;
/** Is the owning iframe active in its parent document? */
const OWNER_FOCUS = `function () { return this.isConnected && this.ownerDocument.activeElement === this; }`;

/** Require the frame and every ancestor through the top to match origin exactly for same-origin fill. */
export function sameOriginChain(tree: { all: FillFrameInfo[] }, frameId: string, origin: string): boolean {
  let cursor: string | null = frameId;
  for (let depth = 0; cursor !== null && depth < 16; depth++) {
    const frame: FillFrameInfo | undefined = tree.all.find(each => each.id === cursor);
    if (!frame || frame.origin !== origin) return false;
    cursor = frame.parentId;
  }
  return cursor === null;
}

/** Is this a child connected through its parents to the top frame regardless of origin? */
export function reachesTop(tree: { all: FillFrameInfo[] }, frameId: string): boolean {
  let cursor: string | null = frameId;
  for (let depth = 0; cursor !== null && depth < 16; depth++) {
    const frame: FillFrameInfo | undefined = tree.all.find(each => each.id === cursor);
    if (!frame) return false;
    if (frame.parentId === null) return depth > 0;
    cursor = frame.parentId;
  }
  return false;
}

/** Compare the current tree with guard for top and field frame IDs, loaderIds, origins and ancestry. */
export function frameHolds(now: FillFrameTree | null, guard: FillFrameGuard): boolean {
  if (!now || now.top.id !== guard.topFrameId || now.top.loaderId !== guard.topLoaderId) return false;
  const target = now.all.find(each => each.id === guard.frameId);
  if (!target || target.loaderId !== guard.loaderId || target.origin !== guard.origin) return false;
  if (guard.crossTopOrigin !== undefined) return now.top.origin === guard.crossTopOrigin && reachesTop(now, guard.frameId);
  return now.top.origin === guard.origin && sameOriginChain(now, guard.frameId, guard.origin);
}

/**
 * Check that each owning iframe is active in its parent through the top. CDP provides owner nodes across origin boundaries.
 * Use DOM.getFrameOwner and the parent's isolated world. Return false for missing or inactive owners. Propagate errors for the caller to block as 'changed'.
 */
export async function ownersFocused(send: (method: string, params?: Params) => Promise<Params>, tree: FillFrameTree, frameId: string, objectGroup: string): Promise<boolean> {
  await send('DOM.enable');
  let cursor = frameId;
  for (let depth = 0; depth < 16; depth++) {
    const frame = tree.all.find(each => each.id === cursor);
    if (!frame) return false;
    if (frame.parentId === null) return depth > 0;
    const owner = await send('DOM.getFrameOwner', { frameId: cursor });
    if (typeof owner.backendNodeId !== 'number') return false;
    const world = await send('Page.createIsolatedWorld', { frameId: frame.parentId, worldName: objectGroup });
    const node = await send('DOM.resolveNode', { backendNodeId: owner.backendNodeId, executionContextId: world.executionContextId, objectGroup });
    const objectId = node.object?.objectId;
    if (typeof objectId !== 'string') return false;
    const read = await send('Runtime.callFunctionOn', { objectId, functionDeclaration: OWNER_FOCUS, returnByValue: true });
    if (read.exceptionDetails || read.result?.value !== true) return false;
    cursor = frame.parentId;
  }
  return false;
}
