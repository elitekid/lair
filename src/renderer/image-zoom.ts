// Typed image zoom controls.
// Use the first image's display bounds for zoom and pan coordinates even after replacing it with the original.
// Compute wheel and drag updates using cached dimensions and apply scale and position in rAF.

const MAX_SCALE = 16;
const PINCH_WHEEL_RATE = 0.002;
const WHEEL_LINE_PX = 16;
/** Zoom factor per button or key press */
const STEP = 1.25;
const DOUBLE_MS = 300;
const DOUBLE_PX = 30;
/** Minimum movement distinguishing a drag from a tap */
const MOVE_SLOP = 6;
const EPSILON = 1e-6;

export interface ZoomOptions {
  /** Default true binds keydown on the stage document. With false the window calls handleKey. */
  keys?: boolean;
  /** When keys is enabled return true to skip events such as those with a shared menu open. */
  skipKey?: (event: KeyboardEvent) => boolean;
}

type ImageSize = { width: number; height: number };

export interface ZoomController {
  /** Position a replacement image for the same item immediately. Update the 100% baseline when original dimensions arrive. */
  show(image: HTMLImageElement, originalSize?: ImageSize): void;
  /** Update the baseline when the list provides original dimensions after thumbnail display. */
  setOriginalSize(size: ImageSize): void;
  /** Discard the coordinate basis before showing another item. */
  reset(): void;
  /** Center and fit without enlarging beyond original size. */
  fit(): void;
  /** Clamp zoom to limits around stage center or supplied stage coordinates. */
  setScale(scale: number, center?: { x: number; y: number }): void;
  zoomIn(): void;
  zoomOut(): void;
  /** Original size (100%) */
  actual(): void;
  /** Current scale (1.0 at original size) */
  scale(): number;
  /** Notify once per rAF after zoom or position changes. Return unsubscribe. */
  onChange(callback: (scale: number) => void): () => void;
  /** Handle + = - _ 0 F and return true on success. Return false in inputs or with modifiers. */
  handleKey(event: KeyboardEvent): boolean;
  /** Disconnect listeners, scheduled rAF and ResizeObserver. */
  detach(): void;
}

function isTyping(target: EventTarget | null): boolean {
  const element = target as Element | null;
  if (!element || typeof element.tagName !== 'string') return false;
  const tag = element.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (element as HTMLElement).isContentEditable === true;
}

export function attachZoom(stage: HTMLElement, opts: ZoomOptions = {}): ZoomController {
  const doc = stage.ownerDocument;
  const view = doc.defaultView ?? window;
  const abort = new AbortController();
  const { signal } = abort;
  const listeners = new Set<(scale: number) => void>();
  const previousTouchAction = stage.style.touchAction;
  stage.style.touchAction = 'none';

  let img: HTMLImageElement | null = null;
  let imageW = 0;
  let imageH = 0;
  /** Original pixel ratio relative to coordinate basis, null until dimensions are known. */
  let pixelScale: number | null = null;
  let stageW = 0;
  let stageH = 0;
  let dpr = view.devicePixelRatio || 1;
  let rectLeft = 0;
  let rectTop = 0;
  let fitScale = 1;
  let min = 1;
  let max = MAX_SCALE;
  let scale = 1;
  let paintedScale = 0;
  /** Anchor for 1:1 requested before original dimensions arrive. */
  let pendingActual: { x: number; y: number } | null = null;
  let x = 0;
  let y = 0;
  /** User zoom or pan determines whether stage resize refits. */
  let touched = false;
  let frame = 0;
  let resizeFrame = 0;
  let detached = false;

  const pointers = new Map<number, { x: number; y: number }>();
  let drag: { startX: number; startY: number; baseX: number; baseY: number } | null = null;
  let pinch: { dist: number; scale: number; imgX: number; imgY: number } | null = null;
  let moved = false;
  let lastTap: { at: number; x: number; y: number } | null = null;
  let lastToggleAt = -Infinity;

  const now = () => view.performance.now();
  const actualScale = () => (pixelScale ?? 1) / dpr;

  /** Only layout read, on initial display, stage resize and drag start. */
  function measure() {
    const rect = stage.getBoundingClientRect();
    rectLeft = rect.left;
    rectTop = rect.top;
    stageW = rect.width;
    stageH = rect.height;
    dpr = view.devicePixelRatio || 1;
  }

  function recomputeLimits() {
    if (!imageW || stageW <= 0 || stageH <= 0) return;
    fitScale = Math.min(pixelScale === null ? Infinity : actualScale(), stageW / imageW, stageH / imageH);
    min = Math.min(fitScale, actualScale()) * 0.1;
    max = MAX_SCALE * (pixelScale === null ? Math.max(fitScale, 1) : actualScale());
  }

  function clamp() {
    const w = imageW * scale;
    const h = imageH * scale;
    x = w <= stageW ? (stageW - w) / 2 : Math.min(0, Math.max(stageW - w, x));
    y = h <= stageH ? (stageH - h) / 2 : Math.min(0, Math.max(stageH - h, y));
  }

  function flush() {
    frame = 0;
    if (detached || !img) return;
    // Rasterize at actual display size. Avoid rewriting dimensions during pan.
    if (paintedScale !== scale) {
      img.style.width = `${imageW * scale}px`;
      img.style.height = `${imageH * scale}px`;
      paintedScale = scale;
    }
    img.style.transform = `translate(${x}px, ${y}px)`;
    stage.classList.toggle('zoomable', imageW * scale > stageW + EPSILON || imageH * scale > stageH + EPSILON);
    for (const callback of listeners) callback(scale / actualScale());
  }

  function schedule() {
    if (!frame && !detached) frame = view.requestAnimationFrame(flush);
  }

  function fit(keepPendingActual = false) {
    if (!img || stageW <= 0 || stageH <= 0) return;
    if (!keepPendingActual) pendingActual = null;
    recomputeLimits();
    scale = fitScale;
    touched = false;
    clamp();
    schedule();
  }

  /** Keep the image point under stage coordinates (cx, cy) fixed while zooming. */
  function zoomAt(next: number, cx: number, cy: number) {
    if (!img) return;
    pendingActual = null;
    const target = Math.min(Math.max(next, min), max);
    if (Math.abs(target - scale) < EPSILON) return;
    const ratio = target / scale;
    x = cx - (cx - x) * ratio;
    y = cy - (cy - y) * ratio;
    scale = target;
    touched = true;
    clamp();
    schedule();
  }

  function zoomCenter(next: number) {
    zoomAt(next, stageW / 2, stageH / 2);
  }

  function actualAt(cx = stageW / 2, cy = stageH / 2) {
    if (!img) return;
    if (pixelScale === null) pendingActual = { x: cx, y: cy };
    else zoomAt(actualScale(), cx, cy);
  }

  /** Double-click or double-tap toggles from fit to 100% at pointer, otherwise back to fit. */
  function toggleAt(cx: number, cy: number) {
    lastToggleAt = now();
    if (Math.abs(scale - fitScale) < EPSILON) actualAt(cx, cy);
    else fit();
  }

  function sizeImage(originalSize?: ImageSize) {
    paintedScale = 0;
    if (originalSize) {
      pixelScale = Math.max(originalSize.width / imageW, originalSize.height / imageH);
      const width = originalSize.width / pixelScale;
      const height = originalSize.height / pixelScale;
      // Center actual bounds within existing display bounds if thumbnail aspect differs.
      if (Math.abs(width - imageW) > EPSILON || Math.abs(height - imageH) > EPSILON) {
        const beforeX = x;
        const beforeY = y;
        x += (imageW - width) * scale / 2;
        y += (imageH - height) * scale / 2;
        imageW = width;
        imageH = height;
        clamp();
        if (drag) {
          drag.baseX += x - beforeX;
          drag.baseY += y - beforeY;
        }
        if (pinch) {
          pinch.imgX += (beforeX - x) / scale;
          pinch.imgY += (beforeY - y) / scale;
        }
      }
    }
  }

  function fitOrKeep(first = false) {
    const actual = pendingActual;
    const refit = first || !touched;
    if (refit) fit();
    else recomputeLimits();
    if (actual) actualAt(actual.x, actual.y);
    if (!refit && !actual) return;
    if (drag) {
      drag.baseX = x;
      drag.baseY = y;
    }
    if (pinch && pointers.size === 2) startPinch();
  }

  function show(image: HTMLImageElement, originalSize?: ImageSize) {
    const first = img === null;
    img = image;
    if (first) {
      imageW = originalSize?.width ?? image.naturalWidth;
      imageH = originalSize?.height ?? image.naturalHeight;
      measure();
    }
    sizeImage(originalSize);
    // Refit to decoded original dimensions if pressed without moving.
    fitOrKeep(first);
    // Apply previous position and zoom before DOM insertion.
    if (frame) view.cancelAnimationFrame(frame);
    flush();
  }

  // Refit on stage resize unless manually zoomed or panned. Batch callbacks into one rAF.
  function measureNextFrame() {
    if (resizeFrame || detached) return;
    resizeFrame = view.requestAnimationFrame(() => {
      resizeFrame = 0;
      if (detached) return;
      measure();
      if (!img) return;
      if (!touched) { fit(true); return; }
      recomputeLimits();
      scale = Math.min(Math.max(scale, min), max);
      clamp();
      schedule();
    });
  }
  const Observer = (view as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver ?? (typeof ResizeObserver === 'undefined' ? undefined : ResizeObserver);
  const observer = Observer ? new Observer(measureNextFrame) : null;
  observer?.observe(stage);
  let resolution: MediaQueryList;
  function watchResolution() {
    resolution?.removeEventListener('change', watchResolution);
    resolution = view.matchMedia(`(resolution: ${view.devicePixelRatio}dppx)`);
    resolution.addEventListener('change', watchResolution);
    measureNextFrame();
  }
  watchResolution();

  stage.addEventListener('wheel', event => {
    if (!img) return;
    event.preventDefault();
    const mode = event.deltaMode;
    const deltaX = event.deltaX * (mode === 1 ? WHEEL_LINE_PX : mode === 2 ? stageW : 1);
    const deltaY = event.deltaY * (mode === 1 ? WHEEL_LINE_PX : mode === 2 ? stageH : 1);
    if (event.ctrlKey) {
      zoomAt(scale * Math.exp(-deltaY * PINCH_WHEEL_RATE), event.clientX - rectLeft, event.clientY - rectTop);
      return;
    }
    const beforeX = x;
    const beforeY = y;
    x -= deltaX;
    y -= deltaY;
    clamp();
    if (x === beforeX && y === beforeY) return;
    pendingActual = null;
    touched = true;
    schedule();
  }, { passive: false, signal });

  stage.addEventListener('dblclick', event => {
    if (!img || now() - lastToggleAt < 400) return;
    event.preventDefault();
    toggleAt(event.clientX - rectLeft, event.clientY - rectTop);
  }, { signal });

  function startDrag(point: { x: number; y: number }) {
    drag = { startX: point.x, startY: point.y, baseX: x, baseY: y };
  }

  function startPinch() {
    const [a, b] = Array.from(pointers.values());
    const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    const midX = (a.x + b.x) / 2 - rectLeft;
    const midY = (a.y + b.y) / 2 - rectTop;
    pinch = { dist, scale, imgX: (midX - x) / scale, imgY: (midY - y) / scale };
    drag = null;
    moved = true;
  }

  stage.addEventListener('pointerdown', event => {
    if (!img || (event.pointerType === 'mouse' && event.button !== 0)) return;
    if (!pointers.size) { measure(); moved = false; }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try { stage.setPointerCapture(event.pointerId); } catch { /* Pointer already ended */ }
    if (pointers.size === 1) {
      startDrag({ x: event.clientX, y: event.clientY });
    } else if (pointers.size === 2) startPinch();
  }, { signal });

  stage.addEventListener('pointermove', event => {
    const point = pointers.get(event.pointerId);
    if (!point) return;
    point.x = event.clientX;
    point.y = event.clientY;
    const beforeX = x;
    const beforeY = y;
    const beforeScale = scale;
    if (pointers.size === 1 && drag) {
      const dx = point.x - drag.startX;
      const dy = point.y - drag.startY;
      if (!moved && Math.hypot(dx, dy) > MOVE_SLOP) moved = true;
      if (!moved) return;
      x = drag.baseX + dx;
      y = drag.baseY + dy;
    } else if (pointers.size === 2 && pinch) {
      const [a, b] = Array.from(pointers.values());
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const next = Math.min(Math.max(pinch.scale * dist / pinch.dist, min), max);
      const midX = (a.x + b.x) / 2 - rectLeft;
      const midY = (a.y + b.y) / 2 - rectTop;
      scale = next;
      x = midX - pinch.imgX * next;
      y = midY - pinch.imgY * next;
    } else return;
    clamp();
    if (x === beforeX && y === beforeY && Math.abs(scale - beforeScale) < EPSILON) return;
    pendingActual = null;
    touched = true;
    schedule();
  }, { signal });

  function end(event: PointerEvent) {
    if (!pointers.delete(event.pointerId)) return;
    try { stage.releasePointerCapture(event.pointerId); } catch { /* Already released */ }
    pinch = null;
    if (pointers.size === 1) {
      // Continue dragging with the remaining finger after pinch. Reset the anchor to prevent jumps.
      const rest = pointers.values().next().value as { x: number; y: number };
      startDrag(rest);
      moved = true;
      return;
    }
    drag = null;
    if (pointers.size || event.type !== 'pointerup' || event.pointerType !== 'touch' || moved) return;
    // Double-tap within 300ms and 30px toggles fit and 100%.
    const at = now();
    if (lastTap && at - lastTap.at < DOUBLE_MS && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < DOUBLE_PX) {
      lastTap = null;
      toggleAt(event.clientX - rectLeft, event.clientY - rectTop);
    } else {
      lastTap = { at, x: event.clientX, y: event.clientY };
    }
  }
  stage.addEventListener('pointerup', end, { signal });
  stage.addEventListener('pointercancel', end, { signal });
  stage.addEventListener('lostpointercapture', end, { signal });

  function handleKey(event: KeyboardEvent): boolean {
    if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return false;
    switch (event.key) {
      case '+': case '=': zoomCenter(scale * STEP); return true;
      case '-': case '_': zoomCenter(scale / STEP); return true;
      case '0': actualAt(); return true;
      case 'f': case 'F': fit(); return true;
      default: return false;
    }
  }

  if (opts.keys !== false) {
    doc.addEventListener('keydown', event => {
      if (opts.skipKey?.(event)) return;
      if (handleKey(event)) event.preventDefault();
    }, { signal });
  }

  return {
    show,
    setOriginalSize(size) {
      if (!img) return;
      sizeImage(size);
      fitOrKeep();
      schedule();
    },
    reset() {
      img = null;
      pixelScale = null;
      scale = 1;
      pendingActual = null;
      pointers.clear();
      drag = null;
      pinch = null;
      lastTap = null;
      lastToggleAt = -Infinity;
      stage.classList.remove('zoomable');
    },
    fit,
    setScale(next, center) { zoomAt(next * actualScale(), center?.x ?? stageW / 2, center?.y ?? stageH / 2); },
    zoomIn() { zoomCenter(scale * STEP); },
    zoomOut() { zoomCenter(scale / STEP); },
    actual: actualAt,
    scale: () => scale / actualScale(),
    onChange(callback) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    handleKey,
    detach() {
      if (detached) return;
      detached = true;
      abort.abort();
      observer?.disconnect();
      resolution.removeEventListener('change', watchResolution);
      if (frame) view.cancelAnimationFrame(frame);
      if (resizeFrame) view.cancelAnimationFrame(resizeFrame);
      frame = 0;
      resizeFrame = 0;
      listeners.clear();
      pointers.clear();
      drag = null;
      pinch = null;
      stage.style.touchAction = previousTouchAction;
      stage.classList.remove('zoomable');
    },
  };
}
