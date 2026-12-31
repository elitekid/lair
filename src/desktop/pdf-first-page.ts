import { BrowserWindow, type NativeImage } from 'electron';
import { pathToFileURL } from 'node:url';
import { requireAssets } from './assets-native';

// Linux lacks nativeImage.createThumbnailFromPath. Open Chromium's built-in PDF viewer in a hidden window
// and use capturePage after the first page renders.
// thumbnails.ts supplies a backend-verified path. Restrict file reads to that path.

/** Per-window deadline. Return null on timeout so the UI retains the format badge. */
const TIME_LIMIT_MS = 8000;
/** Interval between rendering checks. */
const POLL_MS = 250;
/** Portrait window dimensions sized for one page. */
const WINDOW = { width: 800, height: 1000 };
/** Allow schemes required by the built-in PDF viewer. */
const VIEWER_SCHEMES = new Set(['chrome-extension:', 'chrome-untrusted:', 'chrome:', 'blob:', 'data:', 'devtools:']);

/**
 * Serialize captures to limit memory and process growth to one window at a time.
 * Set LAIR_FORCE_PDF_CAPTURE=1 to make thumbnails.ts try this path first on macOS.
 */
let queue: Promise<unknown> = Promise.resolve();

/** Consider the scaled bitmap painted if at least 3% of pixels differ from the first edge pixel, excluding solid blank windows. */
function painted(image: NativeImage): boolean {
  if (image.isEmpty()) return false;
  const small = image.resize({ width: 40, height: 50 });
  const { width, height } = small.getSize();
  return requireAssets().previewPagePainted(small.toBitmap(), width, height);
}

/** Crop the viewer background using the first corner pixel's color. Full-resolution bounds come from a few rows and columns. */
function trimBackdrop(image: NativeImage): NativeImage {
  const scale = image.getScaleFactors()[0] || 1;
  const { width, height } = image.getSize(scale);
  const crop = requireAssets().previewBackdrop(image.toBitmap({ scaleFactor: scale }), width, height, scale);
  return crop.ok ? image.crop({ x: crop.x, y: crop.y, width: crop.width, height: crop.height }) : image;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function capture(path: string): Promise<NativeImage | null> {
  const base = pathToFileURL(path).href;
  const deadline = Date.now() + TIME_LIMIT_MS;
  // Verify painting with show:false in tests. paintWhenInitiallyHidden defaults to true but the plugin may skip hidden windows.
  // Use an isolated nonpersistent session.
  const win = new BrowserWindow({
    show: false, ...WINDOW, useContentSize: true, skipTaskbar: true, focusable: false, frame: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, partition: 'lair-pdf-first-page', spellcheck: false }
  });
  let limit: ReturnType<typeof setTimeout> | undefined;
  // Keep the session from creation so handlers can be removed even after timeout destroys the window.
  const session = win.webContents.session;
  try {
    const contents = win.webContents;
    // Allow only this PDF and built-in viewer resources. Block network and other file requests.
    contents.session.webRequest.onBeforeRequest((details, callback) => {
      let allow = false;
      try {
        const url = new URL(details.url);
        allow = details.url.split('#')[0] === base || VIEWER_SCHEMES.has(url.protocol);
      } catch { allow = false; }
      callback({ cancel: !allow });
    });
    contents.session.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    // Hide toolbar and sidebar and fit one page to the window.
    // Destroy the window at the deadline to unblock stalled loadURL or capturePage. Clear the timer in finally.
    limit = setTimeout(() => { if (!win.isDestroyed()) win.destroy(); }, TIME_LIMIT_MS);
    const loaded = contents.loadURL(`${base}#toolbar=0&navpanes=0&scrollbar=0&view=Fit`);
    loaded.catch(() => undefined);
    await loaded;
    while (Date.now() < deadline) {
      if (win.isDestroyed()) return null;
      await sleep(POLL_MS);
      if (win.isDestroyed()) return null;
      const first = await contents.capturePage();
      if (!painted(first)) continue;
      // Wait once more and recapture because the first page may render progressively.
      await sleep(POLL_MS);
      if (win.isDestroyed()) return null;
      const last = await contents.capturePage();
      return trimBackdrop(painted(last) ? last : first);
    }
    return null;
  } finally {
    if (limit) clearTimeout(limit);
    // Remove the handler holding the last path because the partition is reused.
    if (!win.isDestroyed()) win.destroy();
    session.webRequest.onBeforeRequest(null);
    session.setPermissionRequestHandler(null);
  }
}

/**
 * Capture the first PDF page. Return null on failure, timeout or shutdown for a format badge. The caller resizes and converts.
 * The caller supplies only backend-verified absolute paths.
 */
export function pdfFirstPage(path: string, isQuitting: () => boolean): Promise<NativeImage | null> {
  const run = queue.then(async () => {
    if (isQuitting()) return null;
    try { return await capture(path); } catch { return null; }
  });
  queue = run.catch(() => undefined);
  return run;
}
