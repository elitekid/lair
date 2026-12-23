import type { WebContents } from 'electron';

/** Time limit in ms for reading page-world component data before discarding it. */
const PROBE_MS = 200;

export interface ComponentProbe { component?: string; source?: string }

/**
 * Locate the isolated world's selection via temporary data-lair-pick-probe and read React, Vue 3 or Svelte component names and source locations.
 * Always remove the attribute, even on error. Leave no globals and return only serialized { component?, source? }.
 */
function probeCode(probe: string): string {
  return `(() => {
  const el = document.querySelector('[data-lair-pick-probe=' + JSON.stringify(${JSON.stringify(probe)}) + ']');
  try {
    if (!el) return null;
    const out = {};
    const keys = Object.keys(el);
    const fiberKey = keys.find((key) => key.startsWith('__reactFiber$'));
    if (fiberKey) {
      for (let fiber = el[fiberKey], hops = 0; fiber && hops < 200; fiber = fiber.return, hops++) {
        if (typeof fiber.type !== 'function') continue;
        const name = fiber.type.displayName || fiber.type.name;
        if (name) out.component = String(name);
        const src = fiber._debugSource;
        if (src && src.fileName) out.source = String(src.fileName) + (src.lineNumber ? ':' + src.lineNumber : '');
        break;
      }
    } else if (el.__vueParentComponent) {
      const type = el.__vueParentComponent.type || {};
      const name = type.__name || type.name;
      if (name) out.component = String(name);
      if (type.__file) out.source = String(type.__file);
    } else if (el.__svelte_meta && el.__svelte_meta.loc) {
      const loc = el.__svelte_meta.loc;
      if (loc.file) out.source = String(loc.file) + ':' + loc.line + ':' + loc.column;
    }
    return out.component || out.source ? out : null;
  } catch (error) { return null; }
  finally { if (el) el.removeAttribute('data-lair-pick-probe'); }
})()`;
}

/** Read page-world component details once. Return an empty result on failure or after 200 ms. */
export async function readComponent(contents: WebContents, probe: string): Promise<ComponentProbe> {
  if (!/^[a-z0-9]{1,40}$/.test(probe) || contents.isDestroyed()) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      contents.executeJavaScript(probeCode(probe)) as Promise<unknown>,
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), PROBE_MS); }),
    ]);
    if (!raw || typeof raw !== 'object') return {};
    const { component, source } = raw as Record<string, unknown>;
    return {
      ...(typeof component === 'string' && component ? { component: component.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') } : {}),
      ...(typeof source === 'string' && source ? { source: source.slice(0, 400).replace(/[\uD800-\uDBFF]$/, '') } : {}),
    };
  } catch { return {}; }
  finally { if (timer) clearTimeout(timer); }
}
