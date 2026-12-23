// Capture the Lair web UI via DOM, SVG foreignObject, canvas and PNG.
// Simulate nested scrolling by shifting children (shiftScrolled) instead of using negative margins. Remeasuring offscreen blocks and content-visibility:auto elements in the clone can accumulate scroll errors. When no descendants paint in the region, freeze the actual size and skip interiors with content-visibility:hidden, preserving tags, attributes and children for :has(). Render normally if margin collapsing would change.
// board-panel.ts supplies all visible text via t(). Callers report thrown errors.

export interface LairRegion { x: number; y: number; w: number; h: number }

/** Mark the selection overlay for removal from the clone. */
const PICK_ATTR = 'data-lair-capture-pick';
/** Mark the cloned html element. Since it is no longer the root, replace :root with this equally specific attribute selector. */
const ROOT_ATTR = 'data-lair-capture-root';
const MIN_PICK = 8;
const MAX_SIDE = 16000;
const FRAME_WAIT_MS = 10000;
const SHARE_RATIO_TOLERANCE = 0.02;
const XML_NAME = /^[A-Za-z_][\w.:-]*$/;
const XML_BAD_CHAR = /[^\t\n\r -�]/g;
const URL_PATTERN = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/g;
const VIEWPORT_UNIT = /(-?\d*\.?\d+)(dvh|svh|lvh|vh|dvw|svw|lvw|vw|vmin|vmax)\b/g;
/** Display values safe to replace with empty boxes of the measured size offscreen. Exclude inline, contents, table variants and none to preserve line and table layout. */
const BOX_DISPLAY = new Set(['block', 'flow-root', 'list-item', 'flex', 'grid']);
const FREEZE_CSS = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }';

type DataUrlCache = Map<string, Promise<string | null>>;

/** Fetch each URL once, including same-origin URLs authenticated by cookies. Return null on failure. */
function toDataUrl(url: string, cache: DataUrlCache): Promise<string | null> {
  let hit = cache.get(url);
  if (!hit) {
    hit = (async () => {
      try {
        const response = await fetch(url, { credentials: 'same-origin' });
        if (!response.ok) return null;
        const blob = await response.blob();
        return await new Promise<string | null>(resolve => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        });
      } catch { return null; }
    })();
    cache.set(url, hit);
  }
  return hit;
}

/** Resolve url() in rules and inline styles against the sheet URL and inline same-origin resources as data URLs. */
async function inlineUrls(text: string, base: string, cache: DataUrlCache): Promise<string> {
  const found = new Map<string, string>();
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    if (!raw || raw.startsWith('data:') || raw.startsWith('#')) continue;
    try {
      const resolved = new URL(raw, base);
      if (resolved.origin === location.origin) found.set(raw, resolved.href);
    } catch { /* Leave unresolvable URLs intact. */ }
  }
  if (!found.size) return text;
  const done = new Map<string, string | null>();
  await Promise.all(Array.from(found).map(async ([raw, href]) => { done.set(raw, await toDataUrl(href, cache)); }));
  return text.replace(URL_PATTERN, (whole: string, a?: string, b?: string, c?: string) => {
    const data = done.get(a ?? b ?? c ?? '');
    return data ? `url("${data}")` : whole;
  });
}

function normalizeFamily(family: string): string { return family.trim().replace(/^["']|["']$/g, ''); }
function normalizeWeight(weight: string): string {
  const value = weight.trim().toLowerCase();
  return value === '' || value === 'normal' ? '400' : value === 'bold' ? '700' : value;
}
const fontKey = (family: string, weight: string) => `${normalizeFamily(family)}|${normalizeWeight(weight)}`;

/** Fetch resources in url() rules only if the selector matches the document after stripping pseudo-elements and states. Fetch if unsure. */
function selectorUsed(rule: CSSStyleRule): boolean {
  try { return document.querySelector(rule.selectorText.replace(/::?[\w-]+(\([^)]*\))?/g, '')) !== null; }
  catch { return true; }
}

interface CssPiece { text: string; base: string; inline: boolean }

/** Combine document styles, expanding only matching @media rules and including @font-face only for loaded fonts. */
async function buildCss(width: number, height: number, cache: DataUrlCache): Promise<string> {
  const loaded = new Set<string>();
  document.fonts?.forEach(face => { if (face.status === 'loaded') loaded.add(fontKey(face.family, face.weight)); });
  const pieces: CssPiece[] = [];
  const seen = new Set<CSSStyleSheet>();
  const addRules = (rules: CSSRuleList, base: string) => {
    Array.from(rules).forEach(rule => {
      if (rule instanceof CSSImportRule) { if (rule.styleSheet) addSheet(rule.styleSheet); return; }
      if (rule instanceof CSSFontFaceRule) {
        const key = fontKey(rule.style.getPropertyValue('font-family'), rule.style.getPropertyValue('font-weight'));
        if (loaded.has(key)) pieces.push({ text: rule.cssText, base, inline: true });
        return;
      }
      if (rule instanceof CSSMediaRule) { if (matchMedia(rule.media.mediaText).matches) addRules(rule.cssRules, base); return; }
      const hasUrl = rule.cssText.includes('url(');
      pieces.push({ text: rule.cssText, base, inline: hasUrl && (!(rule instanceof CSSStyleRule) || selectorUsed(rule)) });
    });
  };
  const addSheet = (sheet: CSSStyleSheet) => {
    if (seen.has(sheet) || sheet.disabled) return;
    seen.add(sheet);
    if (sheet.media.mediaText && !matchMedia(sheet.media.mediaText).matches) return;
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { return; } // Cross-origin sheets are unreadable.
    addRules(rules, sheet.href ?? document.baseURI);
  };
  Array.from(document.styleSheets).forEach(addSheet);
  document.adoptedStyleSheets?.forEach(addSheet);
  const viewport = (_whole: string, amount: string, unit: string) => {
    const side = unit.endsWith('vh') ? height : unit.endsWith('vw') ? width : unit === 'vmax' ? Math.max(width, height) : Math.min(width, height);
    return `${side * parseFloat(amount) / 100}px`;
  };
  const texts = await Promise.all(pieces.map(async piece => {
    // Freeze vh and vw in current viewport pixels since SVG may use the outer dimensions scaled by device pixel ratio.
    const text = piece.text.replace(/:root\b/g, `[${ROOT_ATTR}]`).replace(VIEWPORT_UNIT, viewport);
    return piece.inline ? inlineUrls(text, piece.base, cache) : text;
  }));
  return texts.join('\n');
}

function pageBackground(): string {
  for (const element of [document.documentElement, document.body]) {
    const color = getComputedStyle(element).backgroundColor;
    if (color && color !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(color)) return color;
  }
  return '#ffffff';
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => { if (blob) resolve(blob); else reject(new Error('lair-capture-blob')); }, 'image/png');
  });
}

function clampRegion(region: LairRegion, width: number, height: number): LairRegion {
  const x = Math.min(Math.max(region.x, 0), width - 1);
  const y = Math.min(Math.max(region.y, 0), height - 1);
  return { x, y, w: Math.max(1, Math.min(region.w, width - x)), h: Math.max(1, Math.min(region.h, height - y)) };
}

/** Offset cloned children by the scroll distance on both axes. Moving them avoids ::before and margin collapse effects. Translate absolute children and position sticky header copies absolutely where displayed, hiding the originals to preserve space. */
function shiftScrolled(from: Element, to: Element, x: number, y: number): void {
  let at = 0;
  Array.from(to.childNodes).forEach(node => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as HTMLElement;
      const origin = from.children[at];
      at += 1;
      if (!origin) return;
      const cs = getComputedStyle(origin);
      if (cs.position === 'static' || cs.position === 'relative') {
        child.style.position = 'relative';
        child.style.left = `${(parseFloat(cs.left) || 0) - x}px`;
        child.style.top = `${(parseFloat(cs.top) || 0) - y}px`;
      } else if (cs.position === 'absolute') {
        child.style.translate = `${-x}px ${-y}px`;
      } else if (cs.position === 'sticky') {
        // Keep the hidden header in flow and position its copy absolutely relative to `to` at the actual sticky position.
        const a = origin.getBoundingClientRect();
        const f = from.getBoundingClientRect();
        const pin = child.cloneNode(true) as HTMLElement;
        child.style.visibility = 'hidden';
        pin.style.position = 'absolute';
        pin.style.margin = '0';
        pin.style.left = `${a.left - f.left - from.clientLeft}px`;
        pin.style.top = `${a.top - f.top - from.clientTop}px`;
        pin.style.width = `${a.width}px`;
        pin.style.height = `${a.height}px`;
        if (getComputedStyle(from).position === 'static') (to as HTMLElement).style.position = 'relative';
        to.append(pin);
      }
    } else if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
      const span = document.createElement('span');
      span.style.position = 'relative';
      span.style.left = `${-x}px`;
      span.style.top = `${-y}px`;
      node.replaceWith(span);
      span.append(node);
    }
  });
}

/** Render the viewport as PNG, optionally cropped. missed counts visible elements left blank or replaced with placeholders. */
export async function captureLairScreen(region?: LairRegion): Promise<{ blob: Blob; missed: number }> {
  const root = document.documentElement;
  const width = root.clientWidth;
  const height = root.clientHeight;
  if (width < 1 || height < 1) throw new Error('lair-capture-size');
  const scale = Math.min(window.devicePixelRatio || 1, MAX_SIDE / Math.max(width, height));
  const area = region ? clampRegion(region, width, height) : { x: 0, y: 0, w: width, h: height };
  const cache: DataUrlCache = new Map();
  const jobs: Promise<unknown>[] = [];
  const scrolled: Array<[Element, Element]> = [];
  let missed = 0;

  // Clone the full viewport at its original size and crop only the output. Layout depends on positions.
  const clone = root.cloneNode(true) as HTMLElement;
  const sources = [root, ...Array.from(root.querySelectorAll('*'))];
  const copies = [clone, ...Array.from(clone.querySelectorAll('*'))];
  const shown = (rect: DOMRect) => rect.width > 0 && rect.height > 0
    && rect.right > area.x && rect.left < area.x + area.w && rect.bottom > area.y && rect.top < area.y + area.h;
  /** Insert a replacement of the same size in place of the original. */
  const swap = (from: Element, to: Element, node: HTMLElement, rect: DOMRect) => {
    const cls = from.getAttribute('class');
    const style = from.getAttribute('style');
    if (cls) node.setAttribute('class', cls);
    if (style) node.setAttribute('style', style);
    node.style.width = `${rect.width}px`;
    node.style.height = `${rect.height}px`;
    to.replaceWith(node);
  };
  const picture = (from: Element, to: Element, url: string, rect: DOMRect) => {
    const img = document.createElement('img');
    img.setAttribute('src', url);
    swap(from, to, img, rect);
  };
  const blank = (from: Element, to: Element, rect: DOMRect, count: boolean) => {
    const box = document.createElement('div');
    const display = getComputedStyle(from).display;
    box.style.display = display === 'inline' ? 'inline-block' : display;
    box.style.boxSizing = 'border-box';
    box.style.background = 'rgba(128, 128, 128, 0.15)';
    box.style.border = '1px dashed rgba(128, 128, 128, 0.5)';
    swap(from, to, box, rect);
    if (count && shown(rect)) missed += 1;
  };

  const rects = sources.map(element => element.getBoundingClientRect());
  // Keep elements painted in the region and their ancestors. Offscreen parents can have absolutely positioned children in view.
  const keep = new Set<Element>();
  sources.forEach((element, index) => {
    if (!shown(rects[index])) return;
    for (let at: Element | null = element; at && !keep.has(at); at = at.parentElement) keep.add(at);
  });
  /** Can we skip this offscreen block's contents and freeze its size without affecting dimensions or margin collapse? */
  const emptiable = (from: Element, cs: CSSStyleDeclaration, rect: DOMRect): boolean => {
    if (!(rect.width > 0 && rect.height > 0)) return false;
    if (cs.position !== 'static' && cs.position !== 'relative') return false;
    if (!BOX_DISPLAY.has(cs.display)) return false;
    if (cs.display === 'flex' || cs.display === 'grid' || cs.display === 'flow-root') return true;
    if (cs.overflowX !== 'visible' && cs.overflowY !== 'visible') return true;
    if ((parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0) > 0
      && (parseFloat(cs.borderBottomWidth) || 0) + (parseFloat(cs.paddingBottom) || 0) > 0) return true;
    return Array.from(from.children).every(child => {
      const display = getComputedStyle(child).display;
      return display.startsWith('inline') || display === 'none';
    });
  };

  const frozen = new Set<Element>();
  sources.forEach((from, index) => {
    const to = copies[index];
    if (!to) return;
    Array.from(to.attributes).forEach(attr => { if (/^on/i.test(attr.name) || !XML_NAME.test(attr.name)) to.removeAttribute(attr.name); });
    if (to.parentElement && frozen.has(to.parentElement)) { frozen.add(to); return; } // Descendants of frozen elements need no rendering or further processing.
    const tag = from.localName;
    if (tag === 'script' || tag === 'noscript' || tag === 'style' || tag === 'link') return;
    if (!clone.contains(to)) return; // An ancestor was already removed.
    if (from !== root) {
      // Remeasuring offscreen blocks and content-visibility:auto elements can cause cumulative scroll drift. If no descendants paint in the region, freeze the measured size and use content-visibility:hidden to skip contents while preserving tags, attributes and children for :has(). Render normally if margin collapse would change.
      const cs = getComputedStyle(from);
      const rect = rects[index];
      const auto = cs.contentVisibility === 'auto';
      if (!keep.has(from) && (auto || emptiable(from, cs, rect))) {
        const box = to as HTMLElement;
        box.style.setProperty('content-visibility', 'hidden', 'important');
        frozen.add(to);
        box.style.setProperty('width', `${rect.width}px`, 'important');
        box.style.setProperty('height', `${rect.height}px`, 'important');
        box.style.setProperty('box-sizing', 'border-box', 'important');
        box.style.setProperty('flex', 'none', 'important');
        return;
      }
      // Render visible content-visibility:auto elements immediately in the clone for accurate heights. Leave hidden settings sections alone.
      if (auto) (to as HTMLElement).style.setProperty('content-visibility', 'visible');
    }
    const inlineStyle = to.getAttribute('style');
    if (inlineStyle?.includes('url(')) jobs.push(inlineUrls(inlineStyle, document.baseURI, cache).then(text => to.setAttribute('style', text)));
    if (tag === 'canvas') {
      const canvas = from as HTMLCanvasElement;
      const rect = rects[index];
      let url: string | null = null;
      if (canvas.width && canvas.height) { try { url = canvas.toDataURL('image/png'); } catch { url = null; } }
      if (url) picture(from, to, url, rect); else blank(from, to, rect, Boolean(canvas.width && canvas.height));
    } else if (tag === 'video') {
      const video = from as HTMLVideoElement;
      const rect = rects[index];
      let url: string | null = null;
      try {
        const frame = document.createElement('canvas');
        frame.width = video.videoWidth;
        frame.height = video.videoHeight;
        if (frame.width && frame.height) {
          frame.getContext('2d')?.drawImage(video, 0, 0);
          url = frame.toDataURL('image/png');
        }
      } catch { url = null; }
      if (url) picture(from, to, url, rect); else blank(from, to, rect, true);
      // Video frames omit playback controls, so count visible videos with controls as missed.
      if (url && video.controls && shown(rect)) missed += 1;
    } else if (tag === 'iframe' || tag === 'object' || tag === 'embed') {
      blank(from, to, rects[index], true);
    } else if (tag === 'img') {
      const raw = (from as HTMLImageElement).currentSrc || from.getAttribute('src') || '';
      if (!raw || raw.startsWith('data:')) return;
      const visible = shown(rects[index]);
      jobs.push((async () => {
        let href: string;
        try { href = new URL(raw, document.baseURI).href; } catch { return; }
        const data = await toDataUrl(href, cache);
        if (!data) { if (visible) missed += 1; return; }
        to.removeAttribute('srcset');
        to.removeAttribute('sizes');
        to.setAttribute('src', data);
        to.parentElement?.querySelectorAll(':scope > source').forEach(source => source.remove());
      })());
    } else if (tag === 'textarea') {
      const area0 = from as HTMLTextAreaElement;
      if (area0.scrollTop > 0) {
        // Replace scrolled fields with divs and shift the inner div up by the scroll offset to capture the visible text.
        const box = document.createElement('div');
        const inner = document.createElement('div');
        const id = from.getAttribute('id');
        if (id) box.setAttribute('id', id);
        inner.textContent = area0.value;
        inner.style.marginTop = `${-area0.scrollTop}px`;
        box.append(inner);
        swap(from, to, box, rects[index]);
        box.style.overflow = 'hidden';
        box.style.whiteSpace = 'pre-wrap';
        box.style.overflowWrap = 'anywhere';
        return;
      }
      to.textContent = area0.value;
    } else if (tag === 'input') {
      const input = from as HTMLInputElement;
      if (input.type === 'checkbox' || input.type === 'radio') {
        if (input.checked) to.setAttribute('checked', ''); else to.removeAttribute('checked');
      } else if (input.type !== 'file') to.setAttribute('value', input.value);
    } else if (tag === 'select') {
      const options = to.querySelectorAll('option');
      Array.from((from as HTMLSelectElement).options).forEach((option, at) => {
        if (option.selected) options[at]?.setAttribute('selected', ''); else options[at]?.removeAttribute('selected');
      });
    }
    if (from !== root && (from.scrollTop || from.scrollLeft)) scrolled.push([from, to]);
  });

  let css = '';
  jobs.push(buildCss(width, height, cache).then(text => { css = text; }));
  await Promise.all(jobs);

  // Clip nested scrollers with overflow hidden and offset children by the scroll distance without changing layout.
  scrolled.forEach(([from, to]) => {
    if (!clone.contains(to)) return;
    (to as HTMLElement).style.overflow = 'hidden';
    shiftScrolled(from, to, from.scrollLeft, from.scrollTop);
  });
  // Remove the selection overlay, notifications, scripts and original sheets from the clone and insert the collected rules in one style element.
  clone.querySelectorAll(`script, noscript, link, base, style, [${PICK_ATTR}], #toast`).forEach(node => node.remove());
  const merged = document.createElement('style');
  merged.textContent = `${css}\n${FREEZE_CSS}`;
  (clone.querySelector('head') ?? clone).append(merged);
  clone.setAttribute(ROOT_ATTR, '');
  clone.style.setProperty('width', `${width}px`);
  clone.style.setProperty('height', `${height}px`);
  clone.style.setProperty('overflow', 'hidden');

  const xhtml = new XMLSerializer().serializeToString(clone).replace(XML_BAD_CHAR, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">`
    + `<foreignObject x="0" y="0" width="${width}" height="${height}">${xhtml}</foreignObject></svg>`;
  /** Load SVG from one URL, draw the region and encode it as PNG. */
  const render = async (src: string): Promise<Blob> => {
    const image = new Image();
    let out: HTMLCanvasElement | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('lair-capture-image'));
        image.src = src;
      });
      out = document.createElement('canvas');
      out.width = Math.max(1, Math.round(area.w * scale));
      out.height = Math.max(1, Math.round(area.h * scale));
      const context = out.getContext('2d');
      if (!context) throw new Error('lair-capture-context');
      context.fillStyle = pageBackground();
      context.fillRect(0, 0, out.width, out.height);
      const k = image.naturalWidth / width || scale;
      context.drawImage(image, area.x * k, area.y * k, area.w * k, area.h * k, 0, 0, out.width, out.height);
      return await canvasBlob(out);
    } finally {
      image.onload = null;
      image.onerror = null;
      if (out) { out.width = 0; out.height = 0; }
    }
  };
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    try { return { blob: await render(url), missed }; }
    catch (reason) {
      // WebKit may taint a canvas drawn from a blob: SVG with foreignObject. Retry once with data: only in that case.
      if (!(reason instanceof DOMException && reason.name === 'SecurityError')) throw reason;
      return { blob: await render(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`), missed };
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Drag on a transparent full-screen overlay to select a rectangle. Return null on Esc, tiny selections, right-click or resize. */
export function pickLairRegion(): Promise<LairRegion | null> {
  return new Promise(resolve => {
    const root = document.documentElement;
    const veil = document.createElement('div');
    veil.className = 'board-lair-pick';
    veil.setAttribute(PICK_ATTR, '');
    const box = document.createElement('div');
    box.className = 'board-lair-pick-rect';
    box.hidden = true;
    veil.append(box);
    let start: { x: number; y: number } | null = null;
    let region: LairRegion | null = null;
    let done = false;
    const limit = (value: number, max: number) => Math.min(Math.max(Math.round(value), 0), max);

    function finish(value: LairRegion | null) {
      if (done) return;
      done = true;
      veil.removeEventListener('pointerdown', onDown);
      veil.removeEventListener('pointermove', onMove);
      veil.removeEventListener('pointerup', onUp);
      veil.removeEventListener('pointercancel', onCancel);
      veil.removeEventListener('contextmenu', onCancel);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onCancel);
      veil.remove();
      resolve(value);
    }
    function onCancel(event?: Event) { event?.preventDefault(); finish(null); }
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finish(null);
    }
    function onDown(event: PointerEvent) {
      if (event.button !== 0 || start) return;
      event.preventDefault();
      start = { x: limit(event.clientX, root.clientWidth), y: limit(event.clientY, root.clientHeight) };
      try { veil.setPointerCapture(event.pointerId); } catch { /* Dragging within the overlay suffices. */ }
    }
    function onMove(event: PointerEvent) {
      if (!start) return;
      const x = limit(event.clientX, root.clientWidth);
      const y = limit(event.clientY, root.clientHeight);
      region = { x: Math.min(start.x, x), y: Math.min(start.y, y), w: Math.abs(x - start.x), h: Math.abs(y - start.y) };
      box.hidden = false;
      box.style.left = `${region.x}px`;
      box.style.top = `${region.y}px`;
      box.style.width = `${region.w}px`;
      box.style.height = `${region.h}px`;
    }
    function onUp(event: PointerEvent) {
      if (!start) return;
      onMove(event);
      finish(region && region.w >= MIN_PICK && region.h >= MIN_PICK ? region : null);
    }

    veil.addEventListener('pointerdown', onDown);
    veil.addEventListener('pointermove', onMove);
    veil.addEventListener('pointerup', onUp);
    veil.addEventListener('pointercancel', onCancel);
    veil.addEventListener('contextmenu', onCancel);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onCancel);
    document.body.append(veil);
  });
}

/** Screen sharing requires a secure context and getDisplayMedia. Callers omit the button if unavailable. */
export function canShareScreen(): boolean {
  return window.isSecureContext && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

/** Draw the first shared frame to canvas. Return null on cancellation and always stop the tracks. */
async function grabShareFrame(region?: LairRegion): Promise<HTMLCanvasElement | null> {
  // Widen the type to pass preferCurrentTab and selfBrowserSurface hints missing from standard types.
  const options: DisplayMediaStreamOptions & { preferCurrentTab: boolean; selfBrowserSurface: string } = {
    video: true, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include',
  };
  let stream: MediaStream;
  try { stream = await navigator.mediaDevices.getDisplayMedia(options); }
  catch (reason) {
    if (reason instanceof DOMException && reason.name === 'NotAllowedError') return null;
    throw reason;
  }
  const video = document.createElement('video') as HTMLVideoElement & { requestVideoFrameCallback?: (callback: () => void) => number };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    const frame = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('lair-capture-frame')), FRAME_WAIT_MS);
      if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(() => resolve());
      else video.addEventListener('loadeddata', () => requestAnimationFrame(() => resolve()), { once: true });
    });
    await video.play();
    await frame;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) throw new Error('lair-capture-frame');
    const track = stream.getVideoTracks()[0];
    const surface = (track?.getSettings() as MediaTrackSettings & { displaySurface?: string } | undefined)?.displaySurface;
    // Crop the scaled region only for this tab with an aspect ratio within 2% of the viewport. Otherwise use the full frame.
    const ratioOk = Math.abs((vw / vh) / (window.innerWidth / window.innerHeight) - 1) <= SHARE_RATIO_TOLERANCE;
    const k = vw / window.innerWidth;
    let crop = { x: 0, y: 0, w: vw, h: vh };
    if (surface === 'browser' && ratioOk && region) {
      // Intersect the crop with [0,vw] x [0,vh]. Use the full frame if either dimension falls below one.
      const left = Math.max(0, region.x * k);
      const top = Math.max(0, region.y * k);
      const right = Math.min(vw, (region.x + region.w) * k);
      const bottom = Math.min(vh, (region.y + region.h) * k);
      if (right - left >= 1 && bottom - top >= 1) crop = { x: left, y: top, w: right - left, h: bottom - top };
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(crop.w));
    canvas.height = Math.max(1, Math.round(crop.h));
    canvas.getContext('2d')?.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    clearTimeout(timer);
    stream.getTracks().forEach(track => track.stop());
    video.srcObject = null;
  }
}

/** Capture a shared frame for content the DOM cannot render. Return null on cancellation. */
export async function captureByScreenShare(region?: LairRegion): Promise<Blob | null> {
  if (!canShareScreen()) return null;
  const canvas = await grabShareFrame(region);
  if (!canvas) return null;
  try { return await canvasBlob(canvas); }
  finally { canvas.width = 0; canvas.height = 0; }
}
