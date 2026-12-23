import { BrowserWindow, nativeImage, session, type NativeImage } from 'electron';

// Rasterize reply SVGs in a separate hidden rendering window.
// Isolate SVG parsing from the chat renderer and enforce a timeout. The GPU process and system memory remain shared
// and app-wide GPU acceleration stays enabled. Open on demand and close after 30 idle seconds to avoid persistent overhead.
const PARTITION = 'lair-svg-raster';
const QUEUE_LIMIT = 24;
const JOB_LIMIT = 3000;
const GONE_LIMIT = 2000;
const BLANK_GAP = 50;
const BLANK_LIMIT = 1000;
const IDLE_LIMIT = 30_000;

export interface SvgRaster {
  /** Image on success, cacheable null for render failure or timeout, and noncacheable undefined for queue overflow or shutdown. */
  rasterize(svg: Buffer, box: { width: number; height: number }): Promise<NativeImage | null | undefined>;
  dispose(): void;
}

interface Job {
  svg: Buffer;
  box: { width: number; height: number };
  resolve(result: NativeImage | null | undefined): void;
}

/** Signal 0 failing with ESRCH confirms the OS process is gone. */
function processGone(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Round to the nearest even size with a minimum of 2 because odd window dimensions can cause timeouts. */
export function rasterSide(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

/**
 * Different pixel values indicate rendering. Treat a uniform frame as blank only when fully transparent or opaque white (Linux).
 * Broken SVG backgrounds leave this blank frame. A completely white SVG may therefore retain its text description.
 */
function painted(bitmap: Buffer): boolean {
  if (bitmap.length < 8) return false;
  const r = bitmap[0], g = bitmap[1], b = bitmap[2], a = bitmap[3];
  if (a !== 0 && !(r === 255 && g === 255 && b === 255 && a === 255)) return true;
  if (bitmap[4] !== r || bitmap[5] !== g || bitmap[6] !== b || bitmap[7] !== a) return true;
  // Equal ranges offset by one pixel imply all pixels match.
  const end = bitmap.length - bitmap.length % 4;
  return end > 8 && bitmap.compare(bitmap, 4, end, 0, end - 4) !== 0;
}

/** Failed img elements show a broken image icon and border even with alt="". A failed CSS background draws nothing. */
function page(svg: Buffer, box: { width: number; height: number }): string {
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`
    + `<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}`
    + `div{width:${box.width}px;height:${box.height}px;background:url('data:image/svg+xml;base64,${svg.toString('base64')}') no-repeat 0 0 / 100% 100%}</style>`
    + `<div></div>`;
  return `data:text/html;base64,${Buffer.from(html).toString('base64')}`;
}

export function createSvgRaster(deps: { mainPid(): number | undefined; isQuitting(): boolean }): SvgRaster {
  const queue: Job[] = [];
  let window: BrowserWindow | null = null;
  let sessionReady = false;
  /** Number of blocked requests from the render window to URLs outside data:. */
  let blocked = 0;
  let sequence = 0;
  let running = false;
  let disposed = false;
  /** Disable rendering and new windows for this run if forced termination cannot be verified. */
  let stopped = false;
  let idleTimer: NodeJS.Timeout | null = null;
  /** Finish the current job on disposal or renderer death. */
  let active: ((result: NativeImage | null | undefined) => void) | null = null;
  /** End pending termination verification on disposal. */
  let killing: ((gone: boolean) => void) | null = null;

  function prepareSession(): void {
    if (sessionReady) return;
    sessionReady = true;
    const raster = session.fromPartition(PARTITION);
    raster.webRequest.onBeforeRequest((details, callback) => {
      const cancel = !details.url.startsWith('data:');
      if (cancel) blocked += 1;
      callback({ cancel });
    });
    raster.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    raster.setPermissionCheckHandler(() => false);
  }

  function open(box: { width: number; height: number }): BrowserWindow {
    prepareSession();
    const created = new BrowserWindow({
      show: false, skipTaskbar: true, transparent: true, frame: false, backgroundColor: '#00000000', useContentSize: true,
      // macOS shrinks windows to fit the screen, causing timeouts for large images. Other platforms ignore this option.
      enableLargerThanScreen: true,
      width: box.width, height: box.height,
      webPreferences: {
        offscreen: { deviceScaleFactor: 1 }, sandbox: true, javascript: false, contextIsolation: true, nodeIntegration: false,
        webgl: false, plugins: false, spellcheck: false, images: true, partition: PARTITION,
      },
    });
    const contents = created.webContents;
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // If the renderer crashes independently, fail the current job and recreate the discarded window on the next one.
    contents.on('render-process-gone', () => {
      if (window !== created) return;
      window = null;
      active?.(null);
      if (!created.isDestroyed()) created.destroy();
    });
    return created;
  }

  function discard(): void {
    const current = window;
    window = null;
    if (current && !current.isDestroyed()) current.destroy();
  }

  /** Force renderer termination, discard the window and verify process exit within 2 seconds. */
  function kill(target: BrowserWindow, pid: number): Promise<boolean> {
    return new Promise(resolve => {
      let done = false;
      const finish = (gone: boolean): void => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(limit);
        if (killing === finish) killing = null;
        resolve(gone);
      };
      killing = finish;
      const poll = setInterval(() => { if (processGone(pid)) finish(true); }, 100);
      const limit = setTimeout(() => finish(processGone(pid)), GONE_LIMIT);
      if (target.isDestroyed()) { finish(processGone(pid)); return; }
      target.webContents.once('render-process-gone', () => finish(true));
      try { target.webContents.forcefullyCrashRenderer(); } catch { /* Rely on destroy and verification below. */ }
      if (!target.isDestroyed()) target.destroy();
    });
  }

  function draw(svg: Buffer, box: { width: number; height: number }): Promise<NativeImage | null | undefined> {
    if (stopped) return Promise.resolve(null);
    // Linux offscreen windows lose transparency on document reload (https://github.com/electron/electron/issues/48931). Use a fresh window per job.
    if (process.platform === 'linux') discard();
    const target = window && !window.isDestroyed() ? window : (window = open(box));
    const contents = target.webContents;
    target.setContentSize(box.width, box.height);
    contents.setFrameRate(30);
    const id = ++sequence;
    return new Promise(resolve => {
      let settled = false;
      let ready = false;
      let pid = 0;
      /** Start of the BLANK_LIMIT grace period for correctly sized blank frames. */
      let readyAt = 0;
      /** Retry timer for repainting after a blank frame. Clear on every completion path. */
      let gap: NodeJS.Timeout | null = null;
      const clearGap = (): void => { if (gap) { clearTimeout(gap); gap = null; } };
      const settle = (result: NativeImage | null | undefined): void => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        clearGap();
        contents.off('paint', paint);
        active = null;
        // Stop and clear the document so animated SVGs cannot keep rendering until the next job or idle shutdown.
        // Overlapping loadURL calls can render only the last job. Resolve after clearing settles, whether it succeeds or fails.
        if (target.isDestroyed() || contents.isDestroyed()) { resolve(result); return; }
        contents.stopPainting();
        // Also finish on destroyed because loadURL may never settle if the window disappears during clearing.
        const done = (): void => { contents.off('destroyed', done); resolve(result); };
        contents.once('destroyed', done);
        contents.loadURL('data:text/html,').then(done, done);
      };
      // Accept only frames after load and invalidate(). Discard frames from previous jobs by ID.
      const paint = (_event: unknown, _dirty: unknown, image: NativeImage): void => {
        if (settled || !ready || id !== sequence) return;
        const size = image.getSize();
        if (size.width !== box.width || size.height !== box.height) { contents.invalidate(); return; }
        const bitmap = image.toBitmap();
        if (painted(bitmap)) { settle(nativeImage.createFromBitmap(bitmap, size)); return; }
        // Blank frames may reflect slow decoding. Schedule one short retry at a time until BLANK_LIMIT has elapsed since readiness.
        if (Date.now() - readyAt >= BLANK_LIMIT) { settle(null); return; }
        if (gap) return;
        gap = setTimeout(() => {
          gap = null;
          if (settled || contents.isDestroyed()) return;
          contents.invalidate();
        }, BLANK_GAP);
      };
      const limit = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearGap();
        contents.off('paint', paint);
        active = null;
        if (window === target) window = null;
        void kill(target, pid || (contents.isDestroyed() ? 0 : contents.getOSProcessId())).then(gone => {
          if (!gone) stopped = true;
          resolve(null);
        });
      }, JOB_LIMIT);
      active = settle;
      contents.on('paint', paint);
      contents.startPainting();
      contents.loadURL(page(svg, box)).then(() => {
        if (settled) return;
        // Verify process isolation once the first load supplies a PID. Skip rendering if the chat renderer shares this process.
        pid = contents.getOSProcessId();
        let mainPid: number | undefined;
        try { mainPid = deps.mainPid(); } catch { mainPid = undefined; }
        if (!pid || pid === mainPid) { settle(null); if (window === target) discard(); return; }
        ready = true;
        readyAt = Date.now();
        contents.invalidate();
      }, () => settle(null));
    });
  }

  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    try {
      while (queue.length) {
        const job = queue.shift()!;
        if (disposed || deps.isQuitting()) { job.resolve(undefined); continue; }
        // Even synchronous window creation errors fail only this job. Continue with the next one.
        job.resolve(await Promise.resolve().then(() => draw(job.svg, job.box)).catch(() => null));
      }
    } finally { running = false; }
    if (!disposed) idleTimer = setTimeout(() => { idleTimer = null; if (!running) discard(); }, IDLE_LIMIT);
  }

  return {
    rasterize(svg, box) {
      if (disposed || deps.isQuitting()) return Promise.resolve(undefined);
      if (stopped) return Promise.resolve(null);
      if (queue.length >= QUEUE_LIMIT) return Promise.resolve(undefined);
      return new Promise(resolve => {
        queue.push({ svg, box, resolve });
        void pump();
      });
    },
    dispose() {
      disposed = true;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      for (const job of queue.splice(0)) job.resolve(undefined);
      active?.(undefined);
      // Clear polling and timeout timers for forced termination checks. Treat the process as present until exit is confirmed.
      killing?.(false);
      discard();
      if (sessionReady) {
        sessionReady = false;
        const raster = session.fromPartition(PARTITION);
        raster.webRequest.onBeforeRequest(null);
        raster.setPermissionRequestHandler(null);
        raster.setPermissionCheckHandler(null);
      }
    },
  };
}
