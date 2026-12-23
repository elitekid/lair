/**
 * Keep weak element references and store update callbacks in a WeakMap keyed by element
 * to avoid retaining discarded elements. Root replacement or disposal needs no cleanup, watchers or timers.
 */
export function elementHooks() {
  const refs = new Set<WeakRef<Element>>();
  const hooks = new WeakMap<Element, Array<() => void>>();
  let pruneAt = 64;
  return {
    /** Register a callback for run while the element lives. */
    add(element: Element, hook: () => void): void {
      const list = hooks.get(element);
      if (list) { list.push(hook); return; }
      hooks.set(element, [hook]);
      refs.add(new WeakRef(element));
      if (refs.size > pruneAt) {
        for (const ref of Array.from(refs)) if (!ref.deref()) refs.delete(ref);
        pruneAt = Math.max(64, refs.size * 2);
      }
    },
    /** Invoke only attached elements' callbacks. Remove collected entries and skip detached live elements. */
    run(): void {
      for (const ref of Array.from(refs)) {
        const element = ref.deref();
        if (!element) { refs.delete(ref); continue; }
        if (!element.isConnected) continue;
        for (const hook of hooks.get(element) ?? []) hook();
      }
    },
  };
}
