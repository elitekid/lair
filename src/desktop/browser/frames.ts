// Frame sessions and coordinates for one tab.
// Use the top session for same-process frames and auto-attached child sessions across processes. Inject commands without Electron or tab type dependencies.
// Increment the global frameDoc sequence on every frame document change so refs cannot point into old documents.
// Enable auto-attach on first cross-process read ('frames'). Disable and discard sessions on navigation, stop, close, debugger detach or agent release.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FrameParams = Record<string, any>;
/** One debugger command. Omitted sessionId targets the top session. */
export type FrameSend = (method: string, params?: FrameParams, sessionId?: string) => Promise<FrameParams>;

/** Forget oldest frame document generations above this limit, invalidating their refs. */
const DOC_KEEP = 400;
/** Pixel tolerance for treating the owner box as an axis-aligned rectangle. */
const AXIS_EPS = 0.5;
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] };
const AUTO_DETACH = { autoAttach: false, waitForDebuggerOnStart: false, flatten: true };
const HTTP_ORIGIN = /^https?:\/\/[^/]+$/i;

export interface FrameDeps {
  /** Send a timed debugger command without cancellation checks for event cleanup. */
  send: FrameSend;
  attached(): boolean;
  /** Debugger connection generation. */
  round(): number;
  mainFrameId(): string | null;
  /** Whether cancellation or timeout requires propagating the error. */
  fatal(error: unknown): boolean;
  /** Canceled a child session dialog because the app cannot respond to that frame. */
  dialogCanceled(): void;
  log(message: string): void;
}

/** Frame marker carried by refs. Missing sessionId denotes a same-process frame in the top session. */
export interface FrameRef { frameId: string; sessionId?: string; frameDoc: number; targetGen: number }

/** Frame metadata. Root depth is 0 and child sessions start at their session chain length. */
export interface FrameFact extends FrameRef { parentId: string | null; url: string; securityOrigin: string; name: string; depth: number }

export interface Point { x: number; y: number }
export interface AimOptions {
  /** Scroll the target and owning iframe into view. */
  scroll: boolean;
  /** Hit-test source. owner binds this to the iframe and accepts (x, y). self checks its bound target's first box center within the frame. Both return { ok }. */
  hit: { owner: string; self: string } | null;
}
/**
 * Cross-process input uses frame coordinates in this session. Top coordinates equal (ax + bx * frameX, ay + by * frameY).
 * Background tabs lack compositor hit data for top-level routing across processes. Top-level input reached 0/3 targets versus 3/3 via frame sessions.
 */
export interface InputRoute { sessionId: string; ax: number; ay: number; bx: number; by: number }
export type AimResult = { ok: true; point: Point; route: InputRoute | null } | { ok: false; why: 'stale' | 'hidden' | 'tilted' | 'covered' };

interface Child { sessionId: string; parent: string; gen: number; rootFrameId: string | null; ready: Promise<boolean>; ax: number; axOn: Promise<boolean> | null }
interface World { sessionId: string | undefined; doc: number; id: number }

/** Frame component of a diff row key, formatted as 'frame target generation:frame document generation'. */
export const frameKey = (ref: FrameRef): string => `${ref.targetGen}:${ref.frameDoc}`;
/** Extract only ref markers, excluding read data such as URL and name. */
export const refOf = (fact: FrameRef): FrameRef => ({ frameId: fact.frameId, ...(fact.sessionId !== undefined ? { sessionId: fact.sessionId } : {}), frameDoc: fact.frameDoc, targetGen: fact.targetGen });

/**
 * Return the effective HTTP(S) frame origin or null for other origins, including opaque sandbox and data: origins.
 * Prefer debugger securityOrigin and use the URL only when absent. about:blank and srcdoc inherit the parent origin.
 */
export function frameOrigin(fact: FrameFact, byId: ReadonlyMap<string, FrameFact>): string | null {
  if (HTTP_ORIGIN.test(fact.securityOrigin)) return fact.securityOrigin.toLowerCase();
  if (fact.securityOrigin !== '') return null;
  if (/^about:(blank|srcdoc)/i.test(fact.url)) {
    const parent = fact.parentId === null ? undefined : byId.get(fact.parentId);
    return parent ? frameOrigin(parent, byId) : null;
  }
  try {
    const url = new URL(fact.url);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch { return null; }
}

/** Return position and size for an axis-aligned eight-number content quad, 'tilted' for rotation, skew or reflection and null for zero size. */
function axisRect(quad: unknown): { left: number; top: number; width: number; height: number } | 'tilted' | null {
  if (!Array.isArray(quad) || quad.length < 8 || !quad.every(value => typeof value === 'number' && Number.isFinite(value))) return null;
  const q = quad as number[];
  const flat = Math.abs(q[1]! - q[3]!) <= AXIS_EPS && Math.abs(q[5]! - q[7]!) <= AXIS_EPS && Math.abs(q[0]! - q[6]!) <= AXIS_EPS && Math.abs(q[2]! - q[4]!) <= AXIS_EPS;
  if (!flat) return 'tilted';
  const width = q[2]! - q[0]!;
  const height = q[7]! - q[1]!;
  if (width < -AXIS_EPS || height < -AXIS_EPS) return 'tilted';
  if (width <= 0 || height <= 0) return null;
  return { left: q[0]!, top: q[1]!, width, height };
}

const contains = (node: FrameParams, frameId: string): boolean =>
  node.frame?.id === frameId || ((node.childFrames ?? []) as FrameParams[]).some(child => contains(child, frameId));

export function createFrameSessions(deps: FrameDeps) {
  const children = new Map<string, Child>();
  /** Map frame IDs to globally unique generations renewed on document changes. */
  const docs = new Map<string, number>();
  /** Cache isolated worlds by frame ID only while document and session match. */
  const worlds = new Map<string, World>();
  const reasons = new Set<string>();
  let auto: Promise<boolean> | null = null;
  let autoRound = -1;
  let docSeq = 0;
  let targetSeq = 0;
  /** Debugger generation that enabled DOM in the top session. */
  let topDomRound = -1;

  const remember = (frameId: string): number => {
    const next = ++docSeq;
    docs.set(frameId, next);
    if (docs.size > DOC_KEEP) docs.delete(docs.keys().next().value as string);
    return next;
  };
  const docOf = (frameId: string): number => docs.get(frameId) ?? remember(frameId);
  const bump = (frameId: string): void => { remember(frameId); worlds.delete(frameId); };

  function detach(sessionId: string): void {
    if (!children.delete(sessionId)) return;
    for (const [frameId, world] of worlds) if (world.sessionId === sessionId) worlds.delete(frameId);
    for (const [id, child] of children) if (child.parent === sessionId) detach(id);
  }

  function attach(params: FrameParams, parent: string): void {
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return;
    const info = (params.targetInfo ?? {}) as FrameParams;
    if (info.type !== 'iframe') {
      deps.send('Target.detachFromTarget', { sessionId }, parent || undefined).catch(() => undefined);
      return;
    }
    const child: Child = { sessionId, parent, gen: ++targetSeq, rootFrameId: null, ready: Promise.resolve(false), ax: 0, axOn: null };
    children.set(sessionId, child);
    // Wait for Page, Runtime and optionally DOM before use. Apply auto-attach recursively to child sessions for nested frames.
    child.ready = (async () => {
      try {
        await deps.send('Page.enable', {}, sessionId);
        await deps.send('Runtime.enable', {}, sessionId);
        await deps.send('DOM.enable', {}, sessionId);
        const framed = await deps.send('Page.getFrameTree', {}, sessionId);
        const root = framed.frameTree?.frame?.id;
        child.rootFrameId = typeof root === 'string' ? root : typeof info.targetId === 'string' ? info.targetId : null;
        await deps.send('Target.setAutoAttach', AUTO_ATTACH, sessionId);
        return children.get(sessionId) === child && child.rootFrameId !== null;
      } catch (error) {
        deps.log(`틀 세션 준비 실패 · ${(error as Error)?.message ?? error}`);
        return false;
      }
    })();
  }

  /** Handle frequent debugger events in O(1). Empty sessionId indicates the top session. */
  function onMessage(method: string, params: FrameParams, sessionId: string): void {
    switch (method) {
      case 'Target.attachedToTarget': attach(params, sessionId); return;
      case 'Target.detachedFromTarget': if (typeof params.sessionId === 'string') detach(params.sessionId); return;
      case 'Page.frameNavigated': {
        // did-navigate resets top-level navigation. Advance generations on new subframe documents, including child session roots.
        const frame = params.frame as FrameParams | undefined;
        if (frame && typeof frame.id === 'string' && (sessionId !== '' || typeof frame.parentId === 'string')) bump(frame.id);
        return;
      }
      case 'Page.frameDetached': if (typeof params.frameId === 'string') bump(params.frameId); return;
      case 'Page.javascriptDialogOpening':
        // Enabling Page routes child dialogs here outside the app handler. Cancel them because the app cannot respond.
        if (sessionId !== '') {
          deps.send('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => undefined);
          deps.dialogCanceled();
        }
        return;
      default: return;
    }
  }

  /** Disable auto-attach and discard sessions, generations and worlds on top navigation, stop, close, detach or agent release. */
  function reset(): void {
    const wasOn = auto !== null;
    reasons.clear();
    auto = null;
    autoRound = -1;
    children.clear();
    worlds.clear();
    docs.clear();
    topDomRound = -1;
    if (wasOn && deps.attached()) deps.send('Target.setAutoAttach', AUTO_DETACH).catch(() => undefined);
  }

  /** Wait for attached child sessions to initialize and repeat if nested sessions appeared meanwhile. */
  async function settle(): Promise<void> {
    for (let round = 0; round < 3; round++) {
      const waiting = [...children.values()].map(child => child.ready);
      await Promise.all(waiting);
      if (children.size === waiting.length) return;
    }
  }

  /** On encountering a cross-process frame, enable auto-attach if needed and wait for attached sessions. Return false if enabling fails. */
  async function acquire(reason: string): Promise<boolean> {
    if (!deps.attached()) return false;
    reasons.add(reason);
    const round = deps.round();
    if (auto === null || autoRound !== round) {
      autoRound = round;
      auto = deps.send('Target.setAutoAttach', AUTO_ATTACH).then(() => true, (error: unknown) => {
        deps.log(`틀 자동 붙기 켜기 실패 · ${(error as Error)?.message ?? error}`);
        return false;
      });
    }
    const running = auto;
    if (!await running) {
      if (auto === running) { auto = null; autoRound = -1; }
      return false;
    }
    await settle();
    return reasons.has(reason) && auto === running;
  }

  /** Remove a reason. When none remain, disable auto-attach and discard sessions. */
  function release(reason: string): void {
    reasons.delete(reason);
    if (reasons.size === 0 && auto !== null) reset();
  }

  const valid = (ref: FrameRef): boolean => {
    if (ref.sessionId !== undefined) {
      const child = children.get(ref.sessionId);
      if (!child || child.gen !== ref.targetGen) return false;
    }
    return docs.get(ref.frameId) === ref.frameDoc;
  };

  /** Merge top and ready child session frame trees, preferring child data for duplicate frame IDs. */
  async function scan(send: FrameSend): Promise<Map<string, FrameFact>> {
    const facts = new Map<string, FrameFact>();
    const add = (node: FrameParams | undefined, parentId: string | null, sessionId: string | undefined, targetGen: number, depth: number): void => {
      const frame = node?.frame as FrameParams | undefined;
      if (!node || !frame || typeof frame.id !== 'string') return;
      facts.set(frame.id, {
        frameId: frame.id, ...(sessionId !== undefined ? { sessionId } : {}), targetGen, frameDoc: docOf(frame.id), depth,
        parentId: typeof frame.parentId === 'string' ? frame.parentId : parentId,
        url: String(frame.url ?? '').slice(0, 2048), securityOrigin: typeof frame.securityOrigin === 'string' ? frame.securityOrigin : '', name: String(frame.name ?? '').slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''),
      });
      for (const child of (node.childFrames ?? []) as FrameParams[]) add(child, frame.id, sessionId, targetGen, depth + 1);
    };
    /** Session chain length from the top to this child. */
    const sessionDepth = (child: Child): number => {
      let depth = 1;
      for (let parent = children.get(child.parent); parent && depth < 16; parent = children.get(parent.parent)) depth++;
      return depth;
    };
    const top = await send('Page.getFrameTree');
    add(top.frameTree, null, undefined, 0, 0);
    await Promise.all([...children.values()].map(async child => {
      if (!await child.ready) return;
      try { add((await send('Page.getFrameTree', {}, child.sessionId)).frameTree, null, child.sessionId, child.gen, sessionDepth(child)); } catch (error) {
        if (deps.fatal(error)) throw error;
      }
    }));
    return facts;
  }

  /** Resolve an iframe backendNodeId in its session to a frame ID or null if unknown. */
  async function ownerFrame(send: FrameSend, sessionId: string | undefined, backendNodeId: number): Promise<string | null> {
    const described = await send('DOM.describeNode', { backendNodeId }, sessionId);
    const frameId = described.node?.frameId;
    return typeof frameId === 'string' ? frameId : null;
  }

  /** Read the frame document accessibility tree. Enable Accessibility in child sessions only during the read. */
  async function tree(send: FrameSend, ref: FrameRef): Promise<FrameParams[]> {
    const read = async (): Promise<FrameParams[]> => ((await send('Accessibility.getFullAXTree', { frameId: ref.frameId }, ref.sessionId)).nodes ?? []) as FrameParams[];
    if (ref.sessionId === undefined) return read();
    const child = children.get(ref.sessionId);
    if (!child) throw new Error('frame session is gone');
    child.ax++;
    try {
      child.axOn ??= send('Accessibility.enable', {}, child.sessionId).then(() => true, () => false);
      await child.axOn;
      return await read();
    } finally {
      if (--child.ax === 0) {
        child.axOn = null;
        if (children.get(child.sessionId) === child) deps.send('Accessibility.disable', {}, child.sessionId).catch(() => undefined);
      }
    }
  }

  /** Reuse the frame's isolated world while document and session match. */
  async function world(send: FrameSend, at: { frameId: string; sessionId?: string }): Promise<number> {
    const doc = docOf(at.frameId);
    const cached = worlds.get(at.frameId);
    if (cached && cached.sessionId === at.sessionId && cached.doc === doc) return cached.id;
    const made = await send('Page.createIsolatedWorld', { frameId: at.frameId, worldName: 'lair-agent' }, at.sessionId);
    const id = made.executionContextId;
    if (typeof id !== 'number') throw new Error('isolated world was not created');
    if (docOf(at.frameId) === doc) worlds.set(at.frameId, { sessionId: at.sessionId, doc, id });
    return id;
  }
  /** Recreate and retry once only if the reused world's context disappeared. */
  async function inWorld<R>(send: FrameSend, at: { frameId: string; sessionId?: string }, run: (contextId: number) => Promise<R>): Promise<R> {
    const reused = worlds.has(at.frameId);
    try { return await run(await world(send, at)); } catch (error) {
      const gone = error instanceof Error && /context/i.test(error.message) && /(find|destroyed|not found|no such)/i.test(error.message);
      if (!reused || !gone || deps.fatal(error)) throw error;
      worlds.delete(at.frameId);
      return await run(await world(send, at));
    }
  }

  /** Run a single-value function on an element in its frame's isolated world. Return null if the element vanished. */
  async function callOn(send: FrameSend, at: { frameId: string; sessionId?: string }, backendNodeId: number, fn: string, args: unknown[] = []): Promise<FrameParams | null> {
    let objectId: string | undefined;
    try {
      objectId = (await inWorld(send, at, executionContextId => send('DOM.resolveNode', { backendNodeId, executionContextId }, at.sessionId))).object?.objectId;
    } catch (error) {
      if (deps.fatal(error)) throw error;
      return null;
    }
    if (!objectId) return null;
    const called = await send('Runtime.callFunctionOn', { objectId, functionDeclaration: fn, arguments: args.map(value => ({ value })), returnByValue: true }, at.sessionId);
    return called.exceptionDetails ? null : (called.result?.value ?? null) as FrameParams | null;
  }
  /** Run callOn only while the frame document remains unchanged. */
  const callOnRef = (send: FrameSend, ref: FrameRef, backendNodeId: number, fn: string, args: unknown[] = []): Promise<FrameParams | null> =>
    valid(ref) ? callOn(send, ref, backendNodeId, fn, args) : Promise.resolve(null);

  /** Evaluate an expression in the frame's isolated world only while its document remains unchanged. */
  async function evaluate(send: FrameSend, ref: FrameRef, expression: string): Promise<FrameParams | null> {
    if (!valid(ref)) return null;
    const evaluated = await inWorld(send, ref, contextId => send('Runtime.evaluate', { expression, contextId, returnByValue: true }, ref.sessionId));
    return evaluated.exceptionDetails ? null : evaluated;
  }

  async function ensureDom(send: FrameSend, sessionId: string | undefined): Promise<void> {
    if (sessionId !== undefined) return;
    const round = deps.round();
    if (topDomRound === round) return;
    await send('DOM.enable');
    topDomRound = round;
  }

  /**
   * Find the element center in top coordinates. Top-session getContentQuads already uses these coordinates for same-process frames.
   * Across each process boundary, convert outward using the owner's content offset and separate ratios of box to layout width and height.
   * With hit enabled, check the target, the outermost owner and deepest frame at the point for same-process descendants, and the owner at every boundary.
   * Leave tab zoom, responsive scaling and DPR unchanged as for top-level input.
   */
  async function aim(send: FrameSend, ref: FrameRef, backendNodeId: number, options: AimOptions): Promise<AimResult> {
    const stale: AimResult = { ok: false, why: 'stale' };
    const covered: AimResult = { ok: false, why: 'covered' };
    if (!valid(ref)) return stale;
    if (options.scroll) await send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, ref.sessionId);
    const quads = ((await send('DOM.getContentQuads', { backendNodeId }, ref.sessionId)).quads ?? []) as number[][];
    const quad = quads[0];
    if (!quad || quad.length < 8) return { ok: false, why: 'hidden' };
    const local: Point = { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
    if (options.hit) {
      const own = await callOnRef(send, ref, backendNodeId, options.hit.self);
      if (own?.ok !== true) return covered;
      // For same-process frames below the session root, the outermost owning iframe must be hit at this point.
      const framed = await send('Page.getFrameTree', {}, ref.sessionId);
      const root = framed.frameTree as FrameParams | undefined;
      const rootId = root?.frame?.id;
      if (typeof rootId !== 'string') return stale;
      if (rootId !== ref.frameId) {
        const outer = ((root?.childFrames ?? []) as FrameParams[]).find(child => contains(child, ref.frameId))?.frame?.id;
        if (typeof outer !== 'string') return stale;
        await ensureDom(send, ref.sessionId);
        const owner = await send('DOM.getFrameOwner', { frameId: outer }, ref.sessionId);
        if (typeof owner.backendNodeId !== 'number') return stale;
        const hit = await callOn(send, { frameId: rootId, ...(ref.sessionId !== undefined ? { sessionId: ref.sessionId } : {}) }, owner.backendNodeId, options.hit.owner, [local.x, local.y]);
        if (hit?.ok !== true) return covered;
        // Detect nested parent overlays by requiring the deepest frame hit at the top coordinates to match the target.
        // An overlay covering any owning iframe makes its parent the deepest hit instead.
        // Add session document scroll to viewport coordinates for getNodeForLocation, which expects document coordinates and subtracts scroll internally.
        try {
          const metrics = await send('Page.getLayoutMetrics', {}, ref.sessionId);
          const scroll = (metrics.cssLayoutViewport ?? {}) as { pageX?: unknown; pageY?: unknown };
          const scrollX = typeof scroll.pageX === 'number' ? scroll.pageX : 0;
          const scrollY = typeof scroll.pageY === 'number' ? scroll.pageY : 0;
          const reached = await send('DOM.getNodeForLocation', { x: Math.floor(local.x + scrollX), y: Math.floor(local.y + scrollY) }, ref.sessionId);
          if (reached.frameId !== ref.frameId) return covered;
        } catch (error) {
          if (deps.fatal(error)) throw error;
          return covered;
        }
      }
    }
    let at = local;
    let current = ref.sessionId;
    // Compose linear transforms from frame to top coordinates using at = box left + at * scale at each boundary.
    let ax = 0, ay = 0, bx = 1, by = 1;
    while (current !== undefined) {
      const child = children.get(current);
      if (!child || child.rootFrameId === null) return stale;
      const parent = child.parent === '' ? undefined : child.parent;
      await ensureDom(send, parent);
      const owner = await send('DOM.getFrameOwner', { frameId: child.rootFrameId }, parent);
      const ownerNode = owner.backendNodeId;
      if (typeof ownerNode !== 'number') return stale;
      if (options.scroll) await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: ownerNode }, parent);
      const box = await send('DOM.getBoxModel', { backendNodeId: ownerNode }, parent);
      const rect = axisRect(box.model?.content);
      if (rect === 'tilted') return { ok: false, why: 'tilted' };
      if (rect === null) return { ok: false, why: 'hidden' };
      const metrics = await send('Page.getLayoutMetrics', {}, current);
      const width = metrics.cssLayoutViewport?.clientWidth;
      const height = metrics.cssLayoutViewport?.clientHeight;
      if (typeof width !== 'number' || !(width > 0) || typeof height !== 'number' || !(height > 0)) return stale;
      // Divide owner box dimensions by frame layout dimensions independently to handle nonuniform scaling.
      const kx = rect.width / width, ky = rect.height / height;
      at = { x: rect.left + at.x * kx, y: rect.top + at.y * ky };
      ax = rect.left + ax * kx; bx *= kx;
      ay = rect.top + ay * ky; by *= ky;
      if (options.hit) {
        const parentRoot = parent === undefined ? deps.mainFrameId() : children.get(parent)?.rootFrameId ?? null;
        if (parentRoot === null) return stale;
        const hit = await callOn(send, { frameId: parentRoot, ...(parent !== undefined ? { sessionId: parent } : {}) }, ownerNode, options.hit.owner, [at.x, at.y]);
        if (hit?.ok !== true) return covered;
      }
      current = parent;
    }
    const route = ref.sessionId !== undefined && bx > 0 && by > 0 ? { sessionId: ref.sessionId, ax, ay, bx, by } : null;
    return { ok: true, point: at, route };
  }

  return { onMessage, reset, acquire, release, valid, scan, ownerFrame, tree, callOn: callOnRef, evaluate, aim };
}

export type FrameSessions = ReturnType<typeof createFrameSessions>;
