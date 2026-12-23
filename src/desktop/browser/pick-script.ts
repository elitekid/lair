import { t } from '../../shared/i18n/desktop-browser';

export const PICK_WORLD = 1700;

/**
 * The isolated picking overlay exposes nothing to the page main world. Desktop polls the isolated selection queue at short intervals.
 * Match the Lair focus color (--focus-ring) for labels.
 */
export const PICK_HEAD = `(() => {
  if (window.__lairPick) return;
  const queue = [];
  const COLOR = '#4ea1ff';
  const host = document.createElement('div');
  host.setAttribute('data-lair-pick', '');
  host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;box-sizing:border-box;border:2px solid ' + COLOR + ';background:rgba(78,161,255,.12);pointer-events:none;display:none;';
  const label = document.createElement('div');
  label.style.cssText = 'position:fixed;background:' + COLOR + ';color:#fff;font:11px/1.4 system-ui,sans-serif;padding:1px 6px;border-radius:3px;pointer-events:none;white-space:nowrap;display:none;';
  host.append(box, label);
  document.documentElement.appendChild(host);
  let hovered = null;
  const place = (el) => {
    const r = el.getBoundingClientRect();
    box.style.cssText += ';display:block;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;';
    label.textContent = el.tagName.toLowerCase() + ' · ' + Math.round(r.width) + 'x' + Math.round(r.height);
    label.style.display = 'block';
    label.style.left = Math.max(0, r.left) + 'px';
    label.style.top = (r.top >= 22 ? r.top - 22 : r.bottom + 2) + 'px';
  };
  const hit = (event) => { const el = document.elementFromPoint(event.clientX, event.clientY); return el && el !== host && el !== document.documentElement ? el : null; };
`;

/** Define collect(el) for both PICK_SCRIPT and the remotePickAt one-shot script to keep masking rules consistent. */
export const PICK_COLLECT = `  const esc =(value) => (window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&'));
  const unique = (selector) => { try { return document.querySelectorAll(selector).length === 1; } catch (error) { return false; } };
  const selectorOf = (el) => {
    if (el.id && unique('#' + esc(el.id))) return '#' + esc(el.id);
    const testid = el.getAttribute('data-testid');
    if (testid && unique('[data-testid="' + testid.replace(/["\\\\]/g, '\\\\$&') + '"]')) return '[data-testid="' + testid.replace(/["\\\\]/g, '\\\\$&') + '"]';
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement && parts.length < 8) {
      let part = node.tagName.toLowerCase();
      if (node.id && unique('#' + esc(node.id))) { parts.unshift('#' + esc(node.id)); break; }
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      if (unique(parts.join(' > '))) break;
      node = parent;
    }
    return parts.join(' > ');
  };
  const SECRET_ATTR = /token|secret|password|key|auth/i;
  const cleanHtml = (el) => {
    const clone = el.cloneNode(true);
    for (const item of [clone, ...clone.querySelectorAll('*')]) {
      if (item.hasAttribute('value')) item.setAttribute('value', '***');
      for (const name of item.getAttributeNames()) if (name.startsWith('data-') && SECRET_ATTR.test(name)) item.setAttribute(name, '***');
    }
    return clone.outerHTML.slice(0, 2048).replace(/[\\uD800-\\uDBFF]$/, '');
  };
  const STYLE_PROPS = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height',
    'border', 'border-radius', 'gap', 'flex-direction', 'justify-content', 'align-items', 'overflow', 'z-index'];
  const DEFAULTS = { display: /^inline$/, position: /^static$/, margin: /^0px$/, padding: /^0px$/, 'background-color': /^rgba\\(0, 0, 0, 0\\)$/, 'font-weight': /^400$/,
    'line-height': /^normal$/, border: /^0px /, 'border-radius': /^0px$/, gap: /^normal( normal)?$/, 'flex-direction': /^row$/, 'justify-content': /^normal$/,
    'align-items': /^normal$/, overflow: /^visible$/, 'z-index': /^auto$/ };
  const stylesOf = (el) => {
    const computed = getComputedStyle(el);
    const out = {};
    for (const name of STYLE_PROPS) {
      const value = computed.getPropertyValue(name);
      if (value && !(DEFAULTS[name] && DEFAULTS[name].test(value))) out[name] = value;
    }
    return out;
  };
  const sourceOf = (el) => {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const direct = node.getAttribute('data-source');
      if (direct) return direct;
      const path = node.getAttribute('data-inspector-relative-path');
      const line = node.getAttribute('data-inspector-line');
      if (path && line) return path + ':' + line;
    }
    return undefined;
  };
  const collect = (el) => {
    const r = el.getBoundingClientRect();
    return { selector: selectorOf(el), tag: el.tagName.toLowerCase(), text: String(el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80).replace(/[\\uD800-\\uDBFF]$/, ''), html: cleanHtml(el), styles: stylesOf(el),
      rect: { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 }, source: sourceOf(el) };
  };
`;

export const PICK_SCRIPT =
  `${PICK_HEAD}${PICK_COLLECT}  const stop = (event) => { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); };
  // target is the highlighted element, which can differ from hovered after keyboard navigation. trail stores children visited before moving up.
  let target = null;
  const trail = [];
  // pointer tracks the mouse. anchor stores its position at keyboard selection until movement exceeds 4px.
  let pointer = null;
  let anchor = null;
  const pickEl = (el) => {
    // Hide the overlay until the next mouse move to keep it out of the crop.
    box.style.display = 'none';
    label.style.display = 'none';
    try {
      const item = collect(el);
      // Component names are visible only in the page world. The desktop reads and removes this temporary marker.
      const probe = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      el.setAttribute('data-lair-pick-probe', probe);
      item.probe = probe;
      queue.push(item);
    } catch (error) { /* Could not read this element. */ }
  };
  const handlers = {
    mousemove: (event) => {
      const el = hit(event);
      pointer = { x: event.clientX, y: event.clientY };
      if (el !== hovered) { trail.length = 0; anchor = null; hovered = el; target = el; }
      else if (target === el) { anchor = null; /* Same element. Refresh only the highlight. */ }
      else {
        // Keep the keyboard highlight through 4px of mouse movement, then highlight the element under the pointer.
        if (!anchor) anchor = { x: pointer.x, y: pointer.y };
        if (Math.hypot(pointer.x - anchor.x, pointer.y - anchor.y) <= 4) return;
        trail.length = 0;
        anchor = null;
        target = el;
      }
      if (el) place(el); else { box.style.display = 'none'; label.style.display = 'none'; }
    },
    click: (event) => {
      stop(event);
      const under = hit(event);
      // Use the keyboard target if the mouse has not moved to another element.
      const el = target && target !== hovered && (under || hovered) === hovered ? target : (under || hovered);
      if (!el) return;
      trail.length = 0;
      hovered = under || hovered;
      target = el;
      pickEl(el);
    },
    keydown: (event) => {
      if (event.key === 'Escape') { stop(event); queue.push({ end: true }); return; }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Enter') {
        stop(event);
        if (!target || !target.isConnected) return;
        if (event.key === 'Enter') { pickEl(target); return; }
        anchor = pointer ? { x: pointer.x, y: pointer.y } : null;
        if (event.key === 'ArrowUp') {
          const parent = target.parentElement;
          if (!parent || parent === document.body || parent === document.documentElement) return;
          trail.push(target);
          target = parent;
        } else {
          if (!trail.length) return;
          target = trail.pop();
        }
        place(target);
      }
    },
  };
  for (const name of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'dblclick', 'contextmenu', 'touchstart', 'touchend', 'submit']) handlers[name] = stop;
  for (const name of Object.keys(handlers)) window.addEventListener(name, handlers[name], true);
  window.__lairPick = {
    drain: () => queue.splice(0),
    stop: () => { for (const name of Object.keys(handlers)) window.removeEventListener(name, handlers[name], true); host.remove(); for (const left of document.querySelectorAll('[data-lair-pick-probe]')) left.removeAttribute('data-lair-pick-probe'); delete window.__lairPick; },
  };
})()`;

/**
 * The isolated region picker queues { area: { x, y, width, height } } in viewport-relative CSS px after dragging and hides the overlay. Esc queues { end: true }.
 * Share window.__lairPick queue and stop with element picking so desktop can reuse draining and termination.
 */
export const areaScript = (): string =>
  `(() => {
  if (window.__lairPick) return;
  const queue = [];
  const COLOR = '#4ea1ff';
  const host = document.createElement('div');
  host.setAttribute('data-lair-pick', '');
  host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483647;cursor:crosshair;pointer-events:auto;';
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;box-sizing:border-box;border:1px solid ' + COLOR + ';box-shadow:0 0 0 100000px rgba(0,0,0,.35);pointer-events:none;display:none;';
  const label = document.createElement('div');
  label.style.cssText = 'position:fixed;background:' + COLOR + ';color:#fff;font:11px/1.4 system-ui,sans-serif;padding:1px 6px;border-radius:3px;pointer-events:none;white-space:nowrap;display:none;';
  const hint = document.createElement('div');
  hint.textContent = ${JSON.stringify(t('desktopBrowser.pick.areaHint'))};
  hint.style.cssText = 'position:fixed;left:50%;top:8px;transform:translateX(-50%);background:rgba(0,0,0,.7);color:#fff;font:12px/1.4 system-ui,sans-serif;padding:3px 10px;border-radius:4px;pointer-events:none;';
  host.append(box, label, hint);
  document.documentElement.appendChild(host);
  let start = null;
  const clampX = (value) => Math.min(Math.max(value, 0), window.innerWidth);
  const clampY = (value) => Math.min(Math.max(value, 0), window.innerHeight);
  const rectOf = (event) => {
    const x = clampX(event.clientX), y = clampY(event.clientY);
    return { x: Math.min(start.x, x), y: Math.min(start.y, y), width: Math.abs(start.x - x), height: Math.abs(start.y - y) };
  };
  const draw = (r) => {
    box.style.display = 'block';
    box.style.left = r.x + 'px'; box.style.top = r.y + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px';
    label.textContent = Math.round(r.width) + 'x' + Math.round(r.height);
    label.style.display = 'block';
    label.style.left = r.x + 'px';
    label.style.top = (r.y >= 22 ? r.y - 22 : r.y + r.height + 2) + 'px';
  };
  const stop = (event) => { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); };
  const handlers = {
    // Use pointer events for dragging because canceling pointerdown suppresses compatibility mouse events.
    pointerdown: (event) => {
      stop(event);
      if (event.button !== 0) return;
      start = { x: clampX(event.clientX), y: clampY(event.clientY) };
      try { host.setPointerCapture(event.pointerId); } catch (error) { /* Window events continue even if capture fails. */ }
      hint.style.display = 'none';
      draw({ x: start.x, y: start.y, width: 0, height: 0 });
    },
    pointermove: (event) => { stop(event); if (start) draw(rectOf(event)); },
    pointerup: (event) => {
      stop(event);
      if (!start) return;
      const r = rectOf(event);
      start = null;
      if (r.width < 4 || r.height < 4) { box.style.display = 'none'; label.style.display = 'none'; hint.style.display = 'block'; return; }
      // Hide the overlay before capturing the crop.
      host.style.display = 'none';
      queue.push({ area: r });
    },
    keydown: (event) => { if (event.key === 'Escape') { stop(event); queue.push({ end: true }); } },
  };
  for (const name of ['click', 'mousedown', 'mousemove', 'mouseup', 'auxclick', 'dblclick', 'contextmenu', 'touchstart', 'touchend', 'submit']) handlers[name] = stop;
  for (const name of Object.keys(handlers)) window.addEventListener(name, handlers[name], true);
  window.__lairPick = {
    drain: () => queue.splice(0),
    stop: () => { for (const name of Object.keys(handlers)) window.removeEventListener(name, handlers[name], true); host.remove(); delete window.__lairPick; },
  };
})()`;
