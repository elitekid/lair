import type { FrameRef } from './frames';

// Resolve scoped browser_read tree targets to backendNodeId via caller-validated refs or the first top-document selector match.
// Inject functions independently of Electron and tab types.

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export type ScopeRequest = { ref: string } | { selector: string };
/** Scoped root element ID with a frame marker only for elements inside frames. */
export interface ScopeTarget { backendNodeId: number; frame?: FrameRef }
/** stale means invalid or missing ref, none means no selector match and unreadable means selector syntax failure. */
export interface ScopeFailure { fail: 'stale' | 'none' | 'unreadable' }

export interface ScopeResolverDeps<T, C> {
  /** Resolve a valid ref for the current read and document or return null. */
  refEntry(tab: T, ref: string): { backendNodeId: number; frame?: FrameRef } | null;
  /** One top debugger command with per-call cancellation checks and timeout. */
  cdp(tab: T, ctx: C, method: string, params?: Params): Promise<Params>;
  /** Timed release command without abort checks. */
  sendQuiet(tab: T, method: string, params?: Params): Promise<Params>;
}

/** Number selector object groups per call so late cleanup after cancellation cannot release the next read's objects. */
const SCOPE_OBJECT_GROUP = 'lair-read-scope';
let scopeGroupSeq = 0;

export type ScopeResolver<T, C> = (tab: T, ctx: C, scope: ScopeRequest) => Promise<ScopeTarget | ScopeFailure>;

export function createScopeResolver<T, C>(deps: ScopeResolverDeps<T, C>): ScopeResolver<T, C> {
  const { refEntry, cdp, sendQuiet } = deps;
  return async (tab, ctx, scope) => {
    if ('ref' in scope) {
      const entry = refEntry(tab, scope.ref);
      return entry ? { backendNodeId: entry.backendNodeId, ...(entry.frame ? { frame: entry.frame } : {}) } : { fail: 'stale' };
    }
    // Resolve the first top-document match in the default world to a node ID. Always release the object group.
    const group = `${SCOPE_OBJECT_GROUP}-${++scopeGroupSeq}`;
    try {
      const found = await cdp(tab, ctx, 'Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(scope.selector)})`, objectGroup: group });
      if (found.exceptionDetails) return { fail: 'unreadable' };
      const objectId = found.result?.objectId;
      if (typeof objectId !== 'string') return { fail: 'none' };
      const backendNodeId = (await cdp(tab, ctx, 'DOM.describeNode', { objectId })).node?.backendNodeId;
      return typeof backendNodeId === 'number' ? { backendNodeId } : { fail: 'none' };
    } finally {
      // Dispatch release without waiting or checking cancellation. Catch synchronous errors to preserve the result above.
      void Promise.resolve().then(() => sendQuiet(tab, 'Runtime.releaseObjectGroup', { objectGroup: group })).catch(() => undefined);
    }
  };
}
