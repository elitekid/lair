/**
 * Multiple owners share inert. The settings overlay and modal backdrop can independently lock and unlock the same element.
 * Keep it inert while any owner holds a lock. Always use this helper instead of setting inert directly.
 */
const owners = new WeakMap<HTMLElement, Set<string>>();

export function setInert(element: HTMLElement, owner: string, on: boolean): void {
  let set = owners.get(element);
  if (!set) { set = new Set(); owners.set(element, set); }
  if (on) set.add(owner); else set.delete(owner);
  const inert = set.size > 0;
  if (element.inert !== inert) element.inert = inert;
}
