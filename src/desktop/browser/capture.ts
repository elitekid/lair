import { nativeImage } from 'electron';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { t } from '../../shared/i18n/desktop-browser';
import { WireError, wire } from '../../shared/i18n/wire';
import type { RemoteBrowserRect } from '../../shared/preview-bridge';
import { encodePng } from '../board-png';
import { captureFrameTree, forgetSecretNode, resolveSecretNode, unknownSecretNodes, secretCaptureNodes, secretTextValues, secretCaptureState, secretRevision } from './secret-guard';
import { onStage, type StageView } from './stage';

/**
 * Tab screenshots via grab, captureTab, cropCss and boardShot.
 * Use a structural tab subset and inject parking, restoration and highlight hiding via deps.
 */

/** Fields used here from preview-browser.ts Tab. */
export interface CaptureTab {
  closed: boolean;
  capturing: number;
  /** Input waits for debugger capture completion because Chromium changes view scale during capture, shifting mouse coordinates. */
  shooting?: Promise<void>;
  parked: boolean;
  shown: boolean;
  /** Page size emulation for parked tabs or visible local tabs sized by remote views. */
  emulated: boolean;
  emuSize: { width: number; height: number } | null;
  view: StageView;
}

/** Board card data matches preview-browser.ts BoardBrowserShot. The renderer generates thumbnails from originals. */
export interface TabBoardShot { original: Uint8Array; thumb: null; pxW: number; pxH: number }

export interface TabCaptureDeps<T extends CaptureTab> {
  /** Reopen suspended tabs under the same ID. */
  revive(tab: T): Promise<void>;
  park(tab: T): Promise<void>;
  unpark(tab: T): void;
  withoutGlow<R>(tab: T, work: () => Promise<R>): Promise<R>;
  withTimeout<R>(work: Promise<R>, label: typeof RT.labelScreenCapture | typeof RT.labelAreaCapture): Promise<R>;
  fitImage(image: Electron.NativeImage, side: number): Electron.NativeImage;
  /** Visible CSS dimensions matching remote attachments in remote-view.ts. */
  cssViewport(tab: T): Promise<{ width: number; height: number }>;
  suspender: { request(): void };
  ATTACH_IMAGE_SIDE: number;
}

const unitOf = (value: number): number => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

interface MaskRect { left: number; top: number; right: number; bottom: number }
export const SECRET_CAPTURE_UNAVAILABLE = 'SECRET_CAPTURE_UNAVAILABLE';
const captureUnavailable = () => new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'), SECRET_CAPTURE_UNAVAILABLE);

// Node-bound effects suppress pixel compositing through scrolling, transforms and relayout.
// Effects expire even if CDP disconnects before cleanup. Leave page inline styles intact.
const HIDE_CAPTURE_FIELD = `function () {
  const field = this;
  const effect = new Animation(new KeyframeEffect(field, [{ opacity: 0 }, { opacity: 0 }], { duration: 15000, fill: 'backwards' }), document.timeline);
  let lost = false;
  const lostEffect = () => { lost = true; };
  const intact = () => !lost && field.isConnected && field.ownerDocument === document
    && effect.playState === 'running' && getComputedStyle(field).opacity === '0';
  return {
    begin() {
      if (!field.isConnected) return false;
      if (field.ownerDocument !== document) throw new Error('SECRET_DOCUMENT_CHANGED');
      lost = false;
      effect.addEventListener('cancel', lostEffect);
      effect.addEventListener('finish', lostEffect);
      effect.play();
      return true;
    },
    intact,
    painted: () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(intact())))),
    release() {
      effect.removeEventListener('cancel', lostEffect);
      effect.removeEventListener('finish', lostEffect);
      effect.cancel();
    }
  };
}`;

// Also redact plaintext copied into DOM text and inputs. Image, canvas and closed shadow root pixels cannot be searched.
const HIDE_CAPTURE_TEXT = `function (values) {
  const masks = [];
  const elements = new Set();
  let changed = false;
  const observer = new MutationObserver(() => { changed = true; });
  const timer = setTimeout(() => { changed = true; observer.disconnect(); }, 15000);
  const visit = root => {
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeType === Node.TEXT_NODE) {
        if (values.some(value => (node.textContent || '').includes(value)) && node.parentElement) elements.add(node.parentElement);
      } else {
        if (typeof node.value === 'string' && values.some(value => node.value.includes(value))) elements.add(node);
        if (node.shadowRoot) visit(node.shadowRoot);
      }
    }
  };
  visit(document);
  for (const element of elements) masks.push((${HIDE_CAPTURE_FIELD}).call(element));
  const intact = () => !changed && observer.takeRecords().length === 0 && masks.every(mask => mask.intact());
  return {
    begin: () => masks.every(mask => mask.begin()),
    intact,
    painted: async () => { await Promise.all(masks.map(mask => mask.painted())); return intact(); },
    release: () => { clearTimeout(timer); observer.disconnect(); masks.forEach(mask => mask.release()); }
  };
}`;

// Create a fresh image with only the redacted bitmap so other scale representations cannot retain secret pixels.
function maskPixels(image: Electron.NativeImage, rects: MaskRect[], cssWidth: number, cssHeight: number): Electron.NativeImage {
  const scaleFactor = Math.max(...image.getScaleFactors());
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) throw captureUnavailable();
  const { width, height } = image.getSize(scaleFactor);
  const bitmap = image.toBitmap({ scaleFactor });
  if (width < 1 || height < 1 || bitmap.length !== width * height * 4) throw captureUnavailable();
  const sx = width / cssWidth, sy = height / cssHeight;
  // Avoid guessing positions from invalid view sizes such as 1x1 captures during parking transitions.
  if (Math.abs(width - cssWidth * sy) > Math.max(2, 2 * sy)) throw captureUnavailable();
  for (const rect of rects) {
    const left = Math.max(0, Math.floor((rect.left - 1) * sx));
    const right = Math.min(width, Math.ceil((rect.right + 1) * sx));
    const top = Math.max(0, Math.floor((rect.top - 1) * sy));
    const bottom = Math.min(height, Math.ceil((rect.bottom + 1) * sy));
    if (right <= left) continue;
    for (let y = top; y < bottom; y++) bitmap.fill(0xff, (y * width + left) * 4, (y * width + right) * 4);
  }
  return nativeImage.createFromBitmap(bitmap, { width, height, scaleFactor });
}

/** Convert a CSS rectangle to image DIP and crop within bounds. scale is image DIP per CSS pixel. */
function cropScaled(image: Electron.NativeImage, rect: { x: number; y: number; width: number; height: number }, scale: number): Electron.NativeImage {
  const size = image.getSize(1);
  const x = Math.min(size.width - 1, Math.max(0, Math.floor(rect.x * scale)));
  const y = Math.min(size.height - 1, Math.max(0, Math.floor(rect.y * scale)));
  const width = Math.min(size.width - x, Math.ceil(rect.width * scale));
  const height = Math.min(size.height - y, Math.ceil(rect.height * scale));
  return width < 1 || height < 1 ? nativeImage.createEmpty() : image.crop({ x, y, width, height });
}

export function createTabCapture<T extends CaptureTab>(deps: TabCaptureDeps<T>) {
  const { revive, park, unpark, withoutGlow, withTimeout, fitImage, cssViewport, suspender, ATTACH_IMAGE_SIDE } = deps;

  // Hidden or minimized windows lack compositing and time out after 5 seconds. Temporarily capture the tab view in an auxiliary window (stage.ts).
  // Fail immediately with a reason when macOS app hiding or Linux Wayland prevents concealing the auxiliary window.
  const hostHidden = () => new WireError(wire('wireRemote.browser.captureHostHidden'), t('desktopBrowser.error.captureHostHidden'));
  const staged = <R>(tab: T, work: () => Promise<R>): Promise<R> => onStage(tab.view, () => tab.closed, hostHidden, work);

  async function stable<R>(tab: T, work: () => Promise<R>): Promise<R> {
    const revision = secretRevision(tab);
    const result = await work();
    if (secretRevision(tab) !== revision) throw captureUnavailable();
    return result;
  }

  const maskCommand = (tab: T, method: string, params?: Record<string, unknown>) =>
    withTimeout(tab.view.webContents.debugger.sendCommand(method, params), RT.labelScreenCapture);

  const installed = new WeakMap<object, string>();
  let maskGroup = 0;
  async function withFieldsHidden<R>(tab: T, work: () => Promise<R>): Promise<R> {
    const handles: string[] = [];
    const textGroup = 'lair-capture-text-' + ++maskGroup;
    const send = (method: string, params?: Record<string, unknown>) => maskCommand(tab, method, params);
    const call = (objectId: string, fn: string) => send('Runtime.callFunctionOn', { objectId, functionDeclaration: fn, returnByValue: true, awaitPromise: true });
    async function check(fn: string): Promise<void> {
      const results = await Promise.all(handles.map(id => call(id, fn)));
      if (results.some(result => result.exceptionDetails || result.result?.value !== true)) throw captureUnavailable();
    }
    try {
      for (const node of secretCaptureNodes(tab)) {
        let id = installed.get(node);
        if (!id) {
          const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: node.frameId, worldName: 'lair-capture' });
          const objectGroup = 'lair-capture-' + ++maskGroup;
          const release = () => {
            installed.delete(node);
            node.releaseCapture = undefined;
            void send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
          };
          try {
            const objectId = await resolveSecretNode(tab, node, send, executionContextId, objectGroup);
            if (!objectId) { release(); continue; }
            const handle = await send('Runtime.callFunctionOn', { objectId, functionDeclaration: HIDE_CAPTURE_FIELD, objectGroup });
            if (handle.exceptionDetails || typeof handle.result?.objectId !== 'string' || !secretCaptureNodes(tab).includes(node)) throw captureUnavailable();
            const handleId: string = handle.result.objectId;
            installed.set(node, handleId);
            node.releaseCapture = release;
            id = handleId;
          } catch (error) {
            release();
            throw error;
          }
        }
        handles.push(id);
        const started = await call(id, 'function () { return this.begin(); }');
        if (started.exceptionDetails) throw captureUnavailable();
        if (started.result?.value === false) {
          handles.pop();
          forgetSecretNode(tab, node);
        } else if (started.result?.value !== true) throw captureUnavailable();
      }

      const values = secretTextValues(tab);
      if (values.length) {
        const tree = await captureFrameTree(send);
        const installText = async (frame: typeof tree): Promise<void> => {
          const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: 'lair-capture' });
          const result = await send('Runtime.callFunctionOn', { executionContextId, functionDeclaration: HIDE_CAPTURE_TEXT,
            arguments: [{ value: values }], objectGroup: textGroup });
          if (result.exceptionDetails || typeof result.result?.objectId !== 'string') throw captureUnavailable();
          handles.push(result.result.objectId);
          const started = await call(result.result.objectId, 'function () { return this.begin(); }');
          if (started.exceptionDetails || started.result?.value !== true) throw captureUnavailable();
          for (const child of frame.childFrames ?? []) await installText(child);
        };
        await installText(tree);
      }
      await check('function () { return this.painted(); }');
      const result = await work();
      await check('function () { return this.intact(); }');
      return result;
    } finally {
      await Promise.allSettled(handles.map(id => call(id, 'function () { this.release(); }')));
      await send('Runtime.releaseObjectGroup', { objectGroup: textGroup }).catch(() => undefined);
    }
  }

  async function maskLayout(tab: T) {
    const send = (method: string, params?: Record<string, unknown>) => maskCommand(tab, method, params);
    const nodes = secretCaptureNodes(tab);
    if (!nodes.length) throw captureUnavailable();
    const frameTree = await captureFrameTree(send);
    const loaders = new Map<string, string>();
    const visit = (tree: typeof frameTree): void => {
      loaders.set(tree.frame.id, tree.frame.loaderId);
      tree.childFrames?.forEach(visit);
    };
    visit(frameTree);
    const rects: MaskRect[] = [];
    for (const node of nodes) {
      if (frameTree.frame.id !== node.topFrameId || frameTree.frame.loaderId !== node.topLoaderId || loaders.get(node.frameId) !== node.loaderId) throw captureUnavailable();
      // Top-level autofill CDP border quads use top viewport coordinates even for same-process child frames.
      const { model } = await send('DOM.getBoxModel', { backendNodeId: node.backendNodeId });
      const quad: unknown = model?.border;
      if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(Number.isFinite)) throw captureUnavailable();
      const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]];
      const rect = { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
      if (rect.right <= rect.left || rect.bottom <= rect.top) throw captureUnavailable();
      rects.push(rect);
    }
    const metrics = await send('Page.getLayoutMetrics');
    const visual = metrics.cssVisualViewport;
    if (visual?.scale !== 1 || visual.offsetX !== 0 || visual.offsetY !== 0) throw captureUnavailable();
    // innerWidth and innerHeight give actual renderer CSS dimensions including scrollbars. Convert using these dimensions and final bitmap pixels
    // even with combined display scaling, tab zoom and device emulation.
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'lair-capture' });
    if (!Number.isSafeInteger(executionContextId) || executionContextId <= 0) throw captureUnavailable();
    const viewport = await send('Runtime.callFunctionOn', { executionContextId, returnByValue: true,
      functionDeclaration: 'function () { return [window.innerWidth, window.innerHeight]; }' });
    const size: unknown = viewport.result?.value;
    if (!Array.isArray(size) || size.length !== 2 || !size.every(n => Number.isFinite(n) && n > 0)) throw captureUnavailable();
    return { rects, width: size[0] as number, height: size[1] as number, loader: frameTree.frame.loaderId, scrollX: visual.pageX, scrollY: visual.pageY };
  }

  const masking = new WeakSet<T>();
  async function grab(tab: T): Promise<Electron.NativeImage> {
    return stable(tab, () => withoutGlow(tab, () => staged(tab, async () => {
      if (unknownSecretNodes(tab) || masking.has(tab)) throw captureUnavailable();
      if (!secretCaptureNodes(tab).length) return grabNow(tab);
      masking.add(tab);
      try {
        return await withFieldsHidden(tab, async () => {
          if (!secretCaptureNodes(tab).length) return grabNow(tab);
          const before = await maskLayout(tab);
          const image = await grabNow(tab, true);
          const after = await maskLayout(tab);
          if (JSON.stringify(before) !== JSON.stringify(after)) throw captureUnavailable();
          return maskPixels(image, before.rects, before.width, before.height);
        });
      } catch { throw captureUnavailable(); } finally { masking.delete(tab); }
    })));
  }
  /** Set tab.shooting during Page.captureScreenshot and clear it even on failure. */
  async function shoot(tab: T, params: Record<string, unknown>): Promise<{ data?: unknown }> {
    let done!: () => void;
    const mine = new Promise<void>(resolve => { done = resolve; });
    tab.shooting = mine;
    try { return await withTimeout(tab.view.webContents.debugger.sendCommand('Page.captureScreenshot', params) as Promise<{ data?: unknown }>, RT.labelScreenCapture); } finally {
      done();
      if (tab.shooting === mine) tab.shooting = undefined;
    }
  }
  async function grabNow(tab: T, guarded = false): Promise<Electron.NativeImage> {
    // Reassess once if parking changes during capture (detach or show) to avoid a 1x1 corner capture.
    // Use debugger capture for visible remotely sized tabs too so the image reflects the emulated viewport.
    for (let round = 0; ; round++) {
      const parkedNow = tab.parked || tab.emulated;
      let image: Electron.NativeImage;
      if (!parkedNow) image = await withTimeout(tab.view.webContents.capturePage(), RT.labelScreenCapture);
      else {
        const shot = await shoot(tab, { format: 'png' });
        image = typeof shot?.data === 'string' ? nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64')) : nativeImage.createEmpty();
      }
      if ((tab.parked || tab.emulated) === parkedNow || round >= 1 || tab.closed) return image;
      if (guarded) throw captureUnavailable();
    }
  }
  /**
   * For parked tabs return debugger JPEG base64 directly to remote views without PNG decoding, resizing or re-encoding.
   * Also capture emulated visible tabs. Return null for ordinary tabs or empty data to fall back to grab. Reassess changes once like grabNow.
   */
  async function grabJpeg(tab: T, quality: number): Promise<string | null> {
    return withoutGlow(tab, () => staged(tab, async () => {
      for (let round = 0; ; round++) {
        const parkedNow = tab.parked || tab.emulated;
        if (!parkedNow) return null;
        const shot = await shoot(tab, { format: 'jpeg', quality, optimizeForSpeed: true });
        if ((tab.parked || tab.emulated) === parkedNow || round >= 1 || tab.closed) return typeof shot?.data === 'string' && shot.data ? shot.data : null;
      }
    }));
  }
  async function captureTab(tab: T): Promise<Uint8Array> {
    tab.capturing++;
    try {
      await revive(tab);
      const parkedHere = !tab.shown && !tab.parked;
      await park(tab);
      try {
        let image: Electron.NativeImage;
        try {
          image = await grab(tab);
        } catch (error) {
          // Identify DebuggerTimeout by its own name since preview-browser.ts does not inject the class.
          if (error instanceof Error && error.name === 'DebuggerTimeout') throw new WireError(wire('wireRemote.browser.captureTimedOut'), error.message);
          throw error;
        }
        if (image.isEmpty()) throw new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'));
        return new Uint8Array(fitImage(image, ATTACH_IMAGE_SIDE).toPNG());
      } finally { if (parkedHere) unpark(tab); }
    } finally { tab.capturing--; suspender.request(); }
  }

  /**
   * Crop viewport-relative CSS rectangles. Visible in-place tabs use capturePage with window DIP equal to CSS pixels times zoom.
   * For parked or emulated tabs scale by image width divided by emulated CSS width and crop the full debugger capture within bounds.
   */
  async function cropCss(tab: T, rect: { x: number; y: number; width: number; height: number }): Promise<Electron.NativeImage> {
    const contents = tab.view.webContents;
    if (!tab.parked && !tab.emulated && !secretCaptureState(tab)) {
      const zoom = contents.getZoomFactor();
      const x = Math.max(0, Math.floor(rect.x * zoom));
      const y = Math.max(0, Math.floor(rect.y * zoom));
      const width = Math.ceil(rect.width * zoom);
      const height = Math.ceil(rect.height * zoom);
      if (width < 1 || height < 1) return nativeImage.createEmpty();
      return stable(tab, () => withoutGlow(tab, () => staged(tab, () => withTimeout(contents.capturePage({ x, y, width, height }), RT.labelAreaCapture))));
    }
    const full = await grab(tab);
    if (full.isEmpty()) return full;
    const scale = tab.parked || tab.emulated ? (tab.emuSize ? full.getSize().width / tab.emuSize.width : 1) : contents.getZoomFactor();
    return cropScaled(full, rect, scale);
  }

  /**
   * Capture remote board images as native-resolution PNGs of the tab or normalized 0–1 rect without resizing to 1600px.
   * Restore and park as in captureTab. Calculate the region while prepared using the same CSS dimensions as remoteCrop.
   */
  async function boardShot(tab: T, rect?: RemoteBrowserRect): Promise<TabBoardShot> {
    tab.capturing++;
    try {
      await revive(tab);
      const parkedHere = !tab.shown && !tab.parked;
      await park(tab);
      try {
        const css = rect ? await cssViewport(tab) : null;
        let image = await grab(tab);
        if (image.isEmpty()) throw new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'));
        if (rect && css) {
          const left = unitOf(rect.x);
          const top = unitOf(rect.y);
          const area = { x: left * css.width, y: top * css.height, width: Math.min(unitOf(rect.width), 1 - left) * css.width, height: Math.min(unitOf(rect.height), 1 - top) * css.height };
          image = cropScaled(image, area, tab.parked || tab.emulated ? (tab.emuSize ? image.getSize().width / tab.emuSize.width : 1) : tab.view.webContents.getZoomFactor());
          if (image.isEmpty()) throw new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'));
        }
        const size = image.getSize(Math.max(1, ...image.getScaleFactors()));
        const original = await encodePng(image);
        return { original, thumb: null, pxW: size.width, pxH: size.height };
      } finally { if (parkedHere) unpark(tab); }
    } finally { tab.capturing--; suspender.request(); }
  }

  /**
   * For board captures use asynchronous capturePage on visible tabs and encodePng in a worker to keep the main process responsive.
   * Debugger captureScreenshot blocks proportionally to size. area is a viewport-relative CSS rectangle. The renderer creates thumbnails from originals.
   */
  async function panelBoardShot(tab: T, area?: { x: number; y: number; width: number; height: number }): Promise<TabBoardShot> {
    const contents = tab.view.webContents;
    if (tab.closed || contents.isDestroyed()) throw new Error(t('desktopBrowser.error.tabMissing'));
    if (!tab.shown) throw new Error(t('desktopBrowser.error.boardNoTab'));
    let rect: { x: number; y: number; width: number; height: number } | undefined;
    if (area) {
      const zoom = contents.getZoomFactor();
      rect = { x: Math.max(0, Math.floor(area.x * zoom)), y: Math.max(0, Math.floor(area.y * zoom)), width: Math.ceil(area.width * zoom), height: Math.ceil(area.height * zoom) };
      if (rect.width < 1 || rect.height < 1) throw new Error(t('desktopBrowser.error.captureEmpty'));
    }
    const image = secretCaptureState(tab)
      ? await (area ? cropCss(tab, area) : grab(tab))
      : await stable(tab, () => withoutGlow(tab, () => staged(tab, () => withTimeout(rect ? contents.capturePage(rect) : contents.capturePage(), RT.labelAreaCapture))));
    if (image.isEmpty()) throw new Error(t('desktopBrowser.error.captureEmpty'));
    const size = image.getSize(Math.max(1, ...image.getScaleFactors()));
    const original = await encodePng(image);
    return { original, thumb: null, pxW: size.width, pxH: size.height };
  }

  return {
    grab, grabJpeg, cropCss,
    grabRemote: (tab: T) => withoutGlow(tab, () => staged(tab, () => grabNow(tab))),
    coverImage: (tab: T) => secretCaptureState(tab)
      ? grab(tab)
      : stable(tab, () => withoutGlow(tab, () => tab.view.webContents.capturePage())),
    captureTab: (tab: T) => stable(tab, () => captureTab(tab)),
    boardShot: (tab: T, rect?: RemoteBrowserRect) => stable(tab, () => boardShot(tab, rect)),
    panelBoardShot: (tab: T, area?: Electron.Rectangle) => stable(tab, () => panelBoardShot(tab, area)),
  };
}
