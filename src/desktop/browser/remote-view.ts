import { createHash } from 'node:crypto';
import { BaseWindow, powerMonitor } from 'electron';
import { t } from '../../shared/i18n/desktop-browser';
import { WireError, wire } from '../../shared/i18n/wire';
import { REMOTE_TEXT_TOTAL_MAX } from '../../shared/input-limits';
import { noteGiveBackInput } from './give-back';
import { readRemoteSelection } from './remote-copy';
import { holdMenuKeys, releaseMenuKeys } from './tab-view';
import { zoomLayout } from './zoom';
import type { PreviewPick, PreviewTab, RemoteBrowserCapture, RemoteBrowserInput, RemoteBrowserPickAt, RemoteBrowserRect } from '../../shared/contracts';

/**
 * Remote browser viewing includes leases, captures, input, element inspection, downloaded files and view termination.
 * Use a structural subset of tab fields and inject lookup, parking, restoration and debugger operations through deps.
 * Inject BrowserInputError and DebuggerTimeout classes for instanceof checks and throwing.
 */

/** Keep the tab parked for this lease interval after the last remote capture or input. */
const REMOTE_LEASE_MS = 15_000;
/** Default longest edge to REMOTE_SHOT_SIDE or clamp the viewer's longest edge times scale between REMOTE_SHOT_SIDE and REMOTE_SHOT_SIDE_MAX. */
const REMOTE_SHOT_SIDE = 1280;
const REMOTE_SHOT_SIDE_MAX = 2880;
/** Preserve text strokes with higher JPEG quality when viewer size is supplied. Keep existing quality for legacy requests without view. */
const REMOTE_SHOT_QUALITY = 84;
const REMOTE_SHOT_QUALITY_LEGACY = 70;
/** CSS pixel threshold for refitting parked emulation to the viewer and delay for subsequent page layout. */
const REMOTE_EMU_SLACK = 4;
const REMOTE_EMU_SETTLE_MS = 80;
/** Recent input window in seconds for local presence. After expiry, capture even locally displayed tabs at remote size. */
const HOST_PRESENT_IDLE_S = 60;
const REMOTE_TEXT_MAX = 2000;
const REMOTE_MODIFIER_BITS = { alt: 1, control: 2, meta: 4, shift: 8 } as const;
type RemoteModifier = keyof typeof REMOTE_MODIFIER_BITS;

/** Validate remote mouse and key modifiers. Return undefined if absent, the list for recognized names among four options or null for rejection. */
export function remoteModifiersOf(value: unknown): RemoteModifier[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 4) return null;
  return value.every(name => typeof name === 'string' && Object.hasOwn(REMOTE_MODIFIER_BITS, name)) ? value as RemoteModifier[] : null;
}

/** Refresh lastUsed only after this interval because changing it on every lease renewal redraws the viewer's entire tab list. */
const REMOTE_TOUCH_MS = 5000;
/**
 * Treat the connected panel as visible within this interval after image receipt. The UI refreshes about every second and retries after 3 seconds while retaining the image.
 * Allow longer than one failed refresh. Hidden or disconnected windows lose visibility after this interval.
 */
const REMOTE_SEEN_MS = 5000;

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Read JPEG pixel dimensions from SOF markers FFC0, FFC1 or FFC2 in the first 4096 base64 characters. Return null if absent. */
export function jpegSize(base64: string): { width: number; height: number } | null {
  const bytes = Buffer.from(base64.slice(0, 4096), 'base64');
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (at + 9 > bytes.length) return null;
      const height = bytes.readUInt16BE(at + 5);
      const width = bytes.readUInt16BE(at + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

/** Structural subset of Tab in preview-browser.ts used here. */
export interface RemoteViewTab {
  closed: boolean;
  doc: number;
  humanGen: number;
  humanRight: object | null;
  /** Present during manual control to indicate whether remote input already triggered takeover. */
  human: unknown;
  run: object | null;
  remoteLease: NodeJS.Timeout | null;
  /** Input waits for this pending debugger capture promise to avoid mouse coordinate drift during scale changes. */
  shooting?: Promise<void>;
  /** Parking, local panel visibility, emulation and CSS size, selected width and manual zoom for viewer sizing. */
  parked: boolean;
  shown: boolean;
  emulated: boolean;
  emuSize: { width: number; height: number } | null;
  width: number | null;
  userZoom: number;
  view: { webContents: Electron.WebContents };
  info: {
    id: string;
    lastUsed: number;
    dialog?: object;
    takeover?: { state: 'starting' | 'held' };
    /** Automatic return deadline managed by give-back.ts during manual control. */
    giveBackAt?: number;
    download?: { id: string; name: string; state: 'progress' | 'done' | 'failed' | 'cancelled' | 'limit'; path?: string };
  };
}

export interface RemoteViewDeps<T extends RemoteViewTab> {
  find(tabId: string): T;
  /** Look up a tab by ID in the owner's list or return undefined. */
  tabs: { get(tabId: string): T | undefined };
  touch(tab: T): void;
  /** Reopen a suspended tab with the same ID. */
  revive(tab: T): Promise<void>;
  park(tab: T): Promise<void>;
  unpark(tab: T): void;
  /** Clear page size emulation via park.ts to prevent late changes persisting on tabs that became visible while waiting. */
  clearEmulation(tab: T): void;
  grab(tab: T): Promise<Electron.NativeImage>;
  /** Capture a parked tab directly as base64 JPEG or return null for unparked tabs or empty output. */
  grabJpeg(tab: T, quality: number): Promise<string | null>;
  viewKeyOf(tab: T): Promise<string | undefined>;
  attachDebugger(tab: T): Promise<void>;
  glowOff(tab: T): void;
  raiseUserTurn(tab: T): void;
  agentUses(tab: T): boolean;
  /** Start takeover and wait for held. Throw unless the tab is AI-controlled. */
  startTakeover(tab: T): Promise<void>;
  snapshot(tab: T): PreviewTab;
  /** page-basics.ts provides find invalidation and remote right-click recording after humanGen advances, plus cleanup. */
  pageRemote: { findEpoch(tab: T, owner?: string): number; rightPress(tab: T, id: string, phase: 'down' | 'up', before: number): void; endPress(tab: T): void };
  suspender: { request(): void };
  withTimeout<R>(work: Promise<R>, label: string): Promise<R>;
  fitImage(image: Electron.NativeImage, side: number): Electron.NativeImage;
  cropCss(tab: T, rect: { x: number; y: number; width: number; height: number }): Promise<Electron.NativeImage>;
  pickImage(tab: T, rect: PreviewPick['rect']): Promise<string | undefined>;
  keySpec(key: string): { key: string; code: string; vk: number; text?: string } | null;
  redactUrl(url: string): string;
  redactText(text: string): string;
  PICK_COLLECT: string;
  PICK_WORLD: number;
  ATTACH_IMAGE_SIDE: number;
  BrowserInputError: new (code: 'remoteKey' | 'remoteTextLong', params: Record<string, string | number>) => Error;
  DebuggerTimeout: new (label: string) => Error;
}

export function createRemoteView<T extends RemoteViewTab>(deps: RemoteViewDeps<T>) {
  const { find, tabs, touch, revive, park, unpark, clearEmulation, grab, grabJpeg, viewKeyOf, attachDebugger, glowOff, raiseUserTurn, agentUses, startTakeover, snapshot, pageRemote, suspender, withTimeout, fitImage, cropCss, pickImage, keySpec, redactUrl, redactText, PICK_COLLECT, PICK_WORLD, ATTACH_IMAGE_SIDE, BrowserInputError, DebuggerTimeout } = deps;

  /** Start or renew the lease. Keep the tab parked until expiry, then unpark. */
  function leaseRemote(tab: T): void {
    if (tab.remoteLease) clearTimeout(tab.remoteLease);
    tab.humanRight = null; // Suppress local page menus during remote viewing.
    if (Date.now() - tab.info.lastUsed > REMOTE_TOUCH_MS) touch(tab);
    // On expiry restore local sizing for tabs visible in the local panel.
    tab.remoteLease = setTimeout(() => { tab.remoteLease = null; pageRemote.endPress(tab); clearShownFit(tab); unpark(tab); suspender.request(); }, REMOTE_LEASE_MS);
  }
  /**
   * Last time a connected computer or web window held the tab image. Record only after sending an image or confirming its existing one matches.
   * Exclude PDF, printing (holdRemote), input, dialogs before first capture and failed captures. Discard with the tab.
   */
  const seenAt = new WeakMap<T, number>();
  /** Count view endings per tab to prevent late captures started earlier from restoring visibility after the UI discards them. */
  const endCount = new WeakMap<T, number>();
  /** Whether the connected panel displays this tab image for tool visibility messages. */
  function remoteShown(tab: T): boolean {
    const at = seenAt.get(tab);
    return at !== undefined && Date.now() - at <= REMOTE_SEEN_MS;
  }
  /** Track active remote input counts per tab until tab removal. */
  const sending = new WeakMap<T, number>();
  /** Suppress duplicate intervention increments from input-event during remote dispatch. */
  const remoteSending = (tab: T): boolean => sending.has(tab);
  /**
   * Track the viewer owning parked size, the exact tab.emuSize object and scale for the tab lifetime. Only the owner can resize to prevent competing viewers alternating sizes.
   * Local show or emulateParked at scale 0 replaces tab.emuSize, triggering reapplication on the next capture.
   */
  const fitBy = new WeakMap<T, { owner: string; at: number; emu: { width: number; height: number } | null; scale: number }>();
  /**
   * Match parked emulation to the viewer aspect ratio to avoid bottom gaps. Keep size silently on failure. Defer to applyLayout when the tab becomes locally visible.
   * Only the current owner or a viewer claiming missing or expired ownership may resize. Others use current size because normalized 0 to 1 image coordinates remain valid.
   * Use viewer scale for deviceScaleFactor, reducing to fit the pixel limit with a floor of 0.5. Capture near target resolution to avoid decoding and shrinking large images.
   */
  /**
   * A locally visible tab has a local viewer when its window has focus, the screen is unlocked and input is recent.
   * Otherwise allow remote sizing to avoid bottom gaps. Check once per remote capture, about every second.
   */
  function hostWatching(tab: T): boolean {
    const front = BaseWindow.getFocusedWindow();
    if (!front || front.isDestroyed() || front.isMinimized() || !front.contentView.children.some(child => child === (tab.view as unknown))) return false;
    // Treat unknown state on some Linux sessions like failure and assume local presence to preserve local sizing.
    try { const state = powerMonitor.getSystemIdleState(HOST_PRESENT_IDLE_S); return state === 'active' || state === 'unknown'; } catch { return true; }
  }
  /** Clear remaining remote emulation on a locally visible tab. clearEmulation restores layout and zoom. */
  function clearShownFit(tab: T): void {
    const kept = fitBy.get(tab);
    if (!tab.shown || tab.closed || !tab.emulated || !kept?.emu || tab.emuSize !== kept.emu) return;
    fitBy.delete(tab);
    clearEmulation(tab);
  }
  async function fitParkedEmulation(tab: T, view: { width: number; height: number; scale: number }, owner: string, side: number): Promise<void> {
    if (tab.closed || tab.view.webContents.isDestroyed()) return;
    // Preserve local panel sizing while viewed locally. Otherwise fit to the remote viewer as for parked tabs.
    if (tab.shown && hostWatching(tab)) { clearShownFit(tab); return; }
    if (!tab.parked && !tab.shown) return;
    // If navigation layout reapplies zoom on a visible remotely sized tab, reset to 1 even for non-owner captures. clearEmulation restores layout.
    if (tab.shown && tab.emulated && tab.view.webContents.getZoomFactor() !== 1) tab.view.webContents.setZoomFactor(1);
    const now = Date.now();
    const mine = fitBy.get(tab);
    if (mine && mine.owner !== owner && now - mine.at <= REMOTE_LEASE_MS) return;
    // Refresh the timestamp on claiming ownership or repeating the owner's request. Record size only on success.
    fitBy.set(tab, { owner, at: now, emu: mine?.emu ?? null, scale: mine?.scale ?? 0 });
    const css = zoomLayout(view.width, view.height, tab.width, tab.userZoom).css;
    const longSide = Math.max(css.width, css.height);
    let dsf = Math.min(2, Math.max(1, view.scale));
    if (longSide * dsf > side) dsf = Math.max(0.5, side / longSide);
    const near = (a: number, b: number): boolean => Math.abs(a - b) <= REMOTE_EMU_SLACK;
    const kept = fitBy.get(tab)!;
    // Refit if emulation exceeds the new limit. Avoid repeating the same size when already at the scale floor.
    if (tab.emulated && kept.emu && tab.emuSize === kept.emu
      && near(kept.emu.width, css.width) && near(kept.emu.height, css.height)
      && Math.abs(kept.scale - dsf) <= 0.01
      && Math.max(kept.emu.width, kept.emu.height) * kept.scale <= Math.max(side, longSide * dsf) + REMOTE_EMU_SLACK) return;
    // Selected width may already set zoom on a visible tab. Reset to 1 and emulate CSS size directly as in emulateParked.
    if (tab.shown && tab.view.webContents.getZoomFactor() !== 1) tab.view.webContents.setZoomFactor(1);
    try {
      await withTimeout(tab.view.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: css.width, height: css.height, deviceScaleFactor: dsf, mobile: false }) as Promise<unknown>, 'Emulation.setDeviceMetricsOverride');
    } catch {
      // Timed-out emulation may apply late. Clear visible tabs and restore zoom so the next capture can reapply it.
      if (tab.shown && !tab.closed) clearEmulation(tab);
      return;
    }
    // Immediately clear emulation if viewing ended during the wait through view-end or lease expiry, or if the local user returned.
    if (tab.shown && (!fitBy.has(tab) || !tab.remoteLease || hostWatching(tab))) { if (!tab.closed) clearEmulation(tab); return; }
    if (tab.closed) return;
    tab.emulated = true;
    tab.emuSize = css;
    fitBy.set(tab, { owner, at: Date.now(), emu: css, scale: dsf });
    await new Promise<void>(resolve => setTimeout(resolve, REMOTE_EMU_SETTLE_MS));
  }
  // Remote requests without screen reads such as PDF need leasing, restoration and parking. Renew after lengthy restoration to cover PDF creation and unpark on expiry.
  async function holdRemote(tab: T): Promise<void> {
    leaseRemote(tab);
    await revive(tab);
    leaseRemote(tab);
    await park(tab);
  }
  async function remoteCapture(tabId: string, since?: string, owner?: string, view?: { width: number; height: number; scale: number }): Promise<RemoteBrowserCapture> {
    const tab = find(tabId);
    leaseRemote(tab);
    // Mark visible only when the window already has this image (since) or the reply includes it.
    const ends = endCount.get(tab) ?? 0;
    const sawIt = (): void => { if ((endCount.get(tab) ?? 0) === ends) seenAt.set(tab, Date.now()); };
    // If a dialog blocks capture, send only tab metadata and retain the last image. Without a prior image nothing is visible.
    const dialogSame = (): RemoteBrowserCapture => {
      if (since) sawIt();
      return { same: true, etag: since ?? '', tab: snapshot(tab), findEpoch: pageRemote.findEpoch(tab, owner) };
    };
    await revive(tab); // Restore suspended tabs under the same ID. The active lease prevents suspension during restoration.
    // Clear remote sizing on local return even for dialog responses or sizeless captures that skip remeasurement.
    if (tab.shown && tab.emulated && hostWatching(tab)) clearShownFit(tab);
    // An open dialog blocks capture. Retain the last image and return only tab metadata.
    if (tab.info.dialog) return dialogSame();
    await park(tab);
    const side = view ? Math.min(REMOTE_SHOT_SIDE_MAX, Math.max(REMOTE_SHOT_SIDE, Math.round(Math.max(view.width, view.height) * view.scale))) : REMOTE_SHOT_SIDE;
    if (view) await fitParkedEmulation(tab, view, owner ?? '', side);
    // Include document generation and viewport key only if present and unchanged across capture. The UI compares them with agentOp when drawing points.
    const docBefore = tab.doc;
    const keyBefore = await viewKeyOf(tab);
    const failed = (error: unknown): never => {
      // Use the same reply for failures caused by dialogs opening during capture. The caller checks dialogSame first.
      if (error instanceof DebuggerTimeout) throw new WireError(wire('wireRemote.browser.captureTimedOut'), error.message);
      throw error;
    };
    // Both paths return same on matching etag or the image and capture keys otherwise.
    const reply = (etag: string, base64: string, width: number, height: number, keyAfter: string | undefined): RemoteBrowserCapture => {
      sawIt();
      if (since === etag) return { same: true, etag, tab: snapshot(tab), findEpoch: pageRemote.findEpoch(tab, owner) };
      const keyed = keyBefore !== undefined && keyBefore === keyAfter && tab.doc === docBefore ? { doc: docBefore, viewKey: keyBefore } : {};
      return { etag, image: `data:image/jpeg;base64,${base64}`, width, height, tab: snapshot(tab), findEpoch: pageRemote.findEpoch(tab, owner), ...keyed };
    };
    // For parked tabs with viewer dimensions, send JPEG directly without NativeImage. Fall back to grab on null.
    // Even on a locally visible tab, capture the remotely emulated viewport via the debugger using its emulated dimensions.
    if (view && (tab.parked || tab.emulated)) {
      let data: string | null;
      try {
        data = await grabJpeg(tab, REMOTE_SHOT_QUALITY);
      } catch (error) {
        if (tab.info.dialog) return dialogSame();
        return failed(error);
      }
      const size = data ? jpegSize(data) : null;
      if (data && size && Math.max(size.width, size.height) <= side + REMOTE_EMU_SLACK) {
        const keyAfter = await viewKeyOf(tab);
        return reply(createHash('sha1').update(data).digest('hex').slice(0, 16), data, size.width, size.height, keyAfter);
      }
    }
    let image: Awaited<ReturnType<typeof grab>>;
    try {
      image = await grab(tab);
    } catch (error) {
      if (tab.info.dialog) return dialogSame();
      return failed(error);
    }
    const keyAfter = await viewKeyOf(tab);
    if (image.isEmpty()) throw new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'));
    const fit = fitImage(image, side);
    const jpeg = fit.toJPEG(view ? REMOTE_SHOT_QUALITY : REMOTE_SHOT_QUALITY_LEGACY);
    const size = fit.getSize();
    return reply(createHash('sha1').update(jpeg).digest('hex').slice(0, 16), jpeg.toString('base64'), size.width, size.height, keyAfter);
  }
  /** Send one input and return the selection read before copy or cut, or undefined if absent. */
  async function remoteInput(tabId: string, input: RemoteBrowserInput): Promise<string | undefined> {
    const tab = find(tabId);
    // Hold remote input during takeover until AI action cleanup completes.
    if (tab.info.takeover?.state === 'starting') throw new WireError(wire('wireRemote.browser.takeoverStarting'), t('desktopBrowser.error.takeoverStarting'));
    const keySpecOf = input.type === 'key' ? keySpec(input.key) : null;
    if (input.type === 'key' && !keySpecOf) throw new BrowserInputError('remoteKey', { key: input.key.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') });
    // Split by code point to preserve surrogate pairs. Reject oversized input without truncation.
    const points = input.type === 'text' ? Array.from(input.text) : [];
    if (points.length > REMOTE_TEXT_TOTAL_MAX) throw new BrowserInputError('remoteTextLong', { max: REMOTE_TEXT_TOTAL_MAX });
    if (input.type === 'text' && !points.length) return;
    // Presses, keys and text take over AI tabs. Wait for cleanup so press and menu evidence use the new generation. Skip canceled takeovers. Wheel, motion and release never initiate takeover.
    if ((input.type === 'mouse' && input.phase === 'down' || input.type === 'key' || input.type === 'text') && !tab.info.takeover && !tab.human && agentUses(tab)) {
      await startTakeover(tab);
      if (!tab.info.takeover && !tab.human) return;
    }
    // Reset manual return timing on release and also mark touched on press, wheel, key or text. Duplicate input-event calls only refresh the timestamp.
    // Ignore drag movements to match local pointer motion handling in human-input.ts.
    if (!(input.type === 'mouse' && input.phase === 'move')) noteGiveBackInput(tab, (input.type === 'mouse' && input.phase === 'down') || input.type === 'wheel' || input.type === 'key' || input.type === 'text');
    leaseRemote(tab);
    await revive(tab); // Restore suspended tabs before obtaining contents because restoration creates a new view.
    const contents = tab.view.webContents;
    if (!contents.isDestroyed() && !contents.debugger.isAttached()) await attachDebugger(tab);
    await park(tab);
    if (tab.closed || contents.isDestroyed()) throw new WireError(wire('wireRemote.browser.tabMissing'), t('desktopBrowser.error.tabMissing'));
    // Start manual control like local user input without incrementing dispatching.
    glowOff(tab);
    const genBefore = tab.humanGen;
    tab.humanGen++;
    if ((agentUses(tab) || tab.run) && !tab.info.takeover) raiseUserTurn(tab);
    // Record paired right-click evidence after all humanGen increments. Menus require this evidence. genBefore detects intervening input before release.
    if (input.type === 'mouse' && input.button === 'right' && input.press && input.phase !== 'move') pageRemote.rightPress(tab, input.press, input.phase, genBefore);
    // Mark remote dispatch to prevent local input-event from incrementing humanGen again for the same input.
    const dispatch = async (method: string, params: Params): Promise<Params> => {
      sending.set(tab, (sending.get(tab) ?? 0) + 1);
      // Disable local app menu shortcuts during dispatch because unhandled synthetic remote keys can reach them.
      holdMenuKeys(contents);
      try {
        if (method === 'Input.dispatchMouseEvent') while (tab.shooting) await tab.shooting;
        return await withTimeout(contents.debugger.sendCommand(method, params) as Promise<Params>, method);
      } finally {
        const left = (sending.get(tab) ?? 1) - 1;
        if (left > 0) sending.set(tab, left); else sending.delete(tab);
        releaseMenuKeys(contents);
      }
    };
    if (input.type === 'text') {
      for (let at = 0; at < points.length; at += REMOTE_TEXT_MAX) await dispatch('Input.insertText', { text: points.slice(at, at + REMOTE_TEXT_MAX).join('') });
      return;
    }
    if (keySpecOf && input.type === 'key') {
      const modifiers = (input.modifiers ?? []).reduce((bits, name) => bits | (REMOTE_MODIFIER_BITS[name] ?? 0), 0);
      // Ctrl, Alt and Cmd combinations do not insert characters.
      const text = keySpecOf.text && !(modifiers & (REMOTE_MODIFIER_BITS.alt | REMOTE_MODIFIER_BITS.control | REMOTE_MODIFIER_BITS.meta)) ? keySpecOf.text : undefined;
      const base = { key: keySpecOf.key, code: keySpecOf.code, windowsVirtualKeyCode: keySpecOf.vk, nativeVirtualKeyCode: keySpecOf.vk, modifiers };
      // Include commands for page editing shortcuts. Exclude paste because remote text arrives as text input.
      const mac = process.platform === 'darwin';
      const chord = modifiers & (mac ? REMOTE_MODIFIER_BITS.meta : REMOTE_MODIFIER_BITS.control) && !(modifiers & (REMOTE_MODIFIER_BITS.shift | REMOTE_MODIFIER_BITS.alt));
      const shiftedRedo = mac && !!(modifiers & REMOTE_MODIFIER_BITS.meta) && !(modifiers & (REMOTE_MODIFIER_BITS.control | REMOTE_MODIFIER_BITS.alt)) && modifiers & REMOTE_MODIFIER_BITS.shift && keySpecOf.key.toLowerCase() === 'z';
      const commandOf: Record<string, string> = { a: 'selectAll', c: 'copy', x: 'cut', z: 'undo', y: 'redo' };
      const named = chord ? commandOf[keySpecOf.key.toLowerCase()] : shiftedRedo ? 'redo' : undefined;
      const commands = named ? [named] : undefined;
      // Read the selection before copy or cut for the viewer clipboard because cutting removes it.
      const copied = named === 'copy' || named === 'cut' ? await readRemoteSelection((method, params) => withTimeout(contents.debugger.sendCommand(method, params) as Promise<Params>, method)) : undefined;
      await dispatch('Input.dispatchKeyEvent', { ...base, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}), ...(commands ? { commands } : {}) });
      await dispatch('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
      return copied;
    }
    if (input.type !== 'mouse' && input.type !== 'wheel') return;
    const metrics = await dispatch('Page.getLayoutMetrics', {});
    const view = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
    const width = Number(view?.clientWidth);
    const height = Number(view?.clientHeight);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'));
    const unit = (value: number): number => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    const x = unit(input.x) * width;
    const y = unit(input.y) * height;
    if (input.type === 'wheel') {
      await dispatch('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: Number.isFinite(input.dx) ? input.dx : 0, deltaY: Number.isFinite(input.dy) ? input.dy : 0 });
      return;
    }
    const pressedBits = { left: 1, right: 2, middle: 4 } as const;
    const named = input.button ?? (input.phase === 'move' ? undefined : 'left');
    const buttons = input.phase === 'up' ? 0 : named ? pressedBits[named] : 0;
    const clickCount = input.phase === 'move' ? 0 : Math.max(1, Math.min(3, Math.round(input.clickCount ?? 1)));
    const type = input.phase === 'down' ? 'mousePressed' : input.phase === 'up' ? 'mouseReleased' : 'mouseMoved';
    const mouseModifiers = (input.modifiers ?? []).reduce((bits, name) => bits | (REMOTE_MODIFIER_BITS[name] ?? 0), 0);
    try {
      await dispatch('Input.dispatchMouseEvent', { type, x, y, button: named ?? 'none', buttons, clickCount, ...(mouseModifiers ? { modifiers: mouseModifiers } : {}) });
    } catch (error) {
      // A press opening a dialog delays the reply until dismissal, as for agent input. Treat an open dialog as successful dispatch.
      if (!(error instanceof DebuggerTimeout && tab.info.dialog)) throw error;
    }
  }
  /** Prepare lease, debugger and parking and return visible CSS dimensions using the input conversion basis. */
  async function remoteViewport(tab: T): Promise<{ width: number; height: number }> {
    leaseRemote(tab);
    await revive(tab);
    const contents = tab.view.webContents;
    if (!contents.isDestroyed() && !contents.debugger.isAttached()) await attachDebugger(tab);
    await park(tab);
    if (tab.closed || contents.isDestroyed()) throw new WireError(wire('wireRemote.browser.tabMissing'), t('desktopBrowser.error.tabMissing'));
    return await cssViewport(tab);
  }
  /** Measure visible CSS dimensions after caller setup for leasing, restoration and parking. Board crops share the remote attachment sizing basis. */
  async function cssViewport(tab: T): Promise<{ width: number; height: number }> {
    const contents = tab.view.webContents;
    if (!contents.isDestroyed() && !contents.debugger.isAttached()) await attachDebugger(tab);
    const metrics = await withTimeout(contents.debugger.sendCommand('Page.getLayoutMetrics', {}) as Promise<Params>, 'Page.getLayoutMetrics');
    const view = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
    const width = Number(view?.clientWidth);
    const height = Number(view?.clientHeight);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'));
    return { width, height };
  }
  const unitOf = (value: number): number => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  async function remotePickAt(tabId: string, x: number, y: number, peek?: boolean): Promise<RemoteBrowserPickAt | null> {
    const tab = find(tabId);
    leaseRemote(tab);
    if (tab.info.dialog) return null;
    const { width, height } = await remoteViewport(tab);
    const contents = tab.view.webContents;
    const cx = unitOf(x) * width;
    const cy = unitOf(y) * height;
    const code = `(() => {
  ${PICK_COLLECT}
  const cx = ${JSON.stringify(cx)}, cy = ${JSON.stringify(cy)}, peek = ${JSON.stringify(peek === true)};
  const list = document.elementsFromPoint(cx, cy);
  const el = list.find((item) => item !== document.documentElement && !(item.closest && item.closest('[data-lair-pick]')));
  if (!el) return null;
  if (peek) {
    const r = el.getBoundingClientRect();
    return { tag: el.tagName.toLowerCase(), rect: { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 } };
  }
  return collect(el);
})()`;
    const raw = await withTimeout(contents.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code }]) as Promise<unknown>, 'pick-at') as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || typeof raw.tag !== 'string') return null;
    const rect = raw.rect as PreviewPick['rect'] | undefined;
    if (!rect || [rect.x, rect.y, rect.width, rect.height].some(value => typeof value !== 'number' || !Number.isFinite(value))) return null;
    const left = unitOf(rect.x / width);
    const top = unitOf(rect.y / height);
    const box = { x: left, y: top, width: Math.max(0, unitOf((rect.x + rect.width) / width) - left), height: Math.max(0, unitOf((rect.y + rect.height) / height) - top) };
    if (peek) return { tag: raw.tag, box };
    if (typeof raw.selector !== 'string') return null;
    const image = await pickImage(tab, rect);
    const pick: PreviewPick = {
      tabId: tab.info.id, url: redactUrl(contents.getURL()), at: Date.now(), selector: raw.selector, tag: raw.tag,
      text: redactText(String(raw.text ?? '').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')), html: redactText(String(raw.html ?? '').slice(0, 2048).replace(/[\uD800-\uDBFF]$/, '')),
      styles: (raw.styles ?? {}) as Record<string, string>, rect,
      ...(typeof raw.source === 'string' ? { source: raw.source } : {}), ...(image ? { image } : {}),
    };
    return { tag: raw.tag, box, pick };
  }
  /** Crop a normalized 0 to 1 rectangle at source resolution and return PNG bytes capped at 1600 px. */
  async function remoteCrop(tab: T, rect: RemoteBrowserRect): Promise<Uint8Array> {
    let image: Awaited<ReturnType<typeof cropCss>>;
    try {
      const { width, height } = await remoteViewport(tab);
      const left = unitOf(rect.x);
      const top = unitOf(rect.y);
      const css = { x: left * width, y: top * height, width: Math.min(unitOf(rect.width), 1 - left) * width, height: Math.min(unitOf(rect.height), 1 - top) * height };
      image = await cropCss(tab, css);
    } catch (error) {
      if (error instanceof DebuggerTimeout) throw new WireError(wire('wireRemote.browser.captureTimedOut'), error.message);
      throw error;
    }
    if (image.isEmpty()) throw new WireError(wire('wireRemote.browser.captureEmpty'), t('desktopBrowser.error.captureEmpty'));
    return new Uint8Array(fitImage(image, ATTACH_IMAGE_SIDE).toPNG());
  }
  function downloadFile(tabId: string, id: string): { path: string; name: string } | null {
    const download = find(tabId).info.download;
    return download && download.id === id && download.state === 'done' && download.path ? { path: download.path, name: download.name } : null;
  }
  function remoteViewEnd(tabId: string): void {
    const tab = tabs.get(tabId);
    if (!tab) return;
    if (tab.remoteLease) { clearTimeout(tab.remoteLease); tab.remoteLease = null; }
    seenAt.delete(tab);
    endCount.set(tab, (endCount.get(tab) ?? 0) + 1);
    pageRemote.endPress(tab);
    clearShownFit(tab);
    fitBy.delete(tab); // Signal view termination to captures applying emulation. Another viewer can claim ownership on its next capture.
    unpark(tab);
    suspender.request();
  }

  return { remoteCapture, remoteInput, remotePickAt, remoteCrop, cssViewport, downloadFile, remoteViewEnd, remoteSending, holdRemote, remoteShown };
}
