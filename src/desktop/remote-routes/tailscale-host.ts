/**
 * Handle tailscale-serve gateway requests to enable, disable or change ports and save settings together.
 * Accept only the required values and functions from services and settings.
 * Leave settings unchanged on needs-approval or failure. On success use one save-settings call for a single gateway restart.
 * Serialize the entire operation from closing the old port to saving. Share results for matching on and servePort values and reject other requests.
 */
import { t } from '../../shared/i18n/desktop-remote';
import { channelOrigin, TAILSCALE_CANVAS_SERVE_PORT, type RemoteHostAction, type TailscaleServeState, type WebBinding } from '../../remote/shared';
import { isValidServePort } from '../../remote/route-guide';
import { readOwnedMark, readState, serveOff, serveOn, type ServeReadOptions } from '../../remote/tailscale-serve';

type SaveSettings = Extract<RemoteHostAction, { kind: 'save-settings' }>['settings'];

export interface TailscaleServeRequest {
  on: boolean;
  servePort?: number;
  force?: boolean;
}

/** Read settings on demand to refresh them after awaits. */
export interface TailscaleSettingsView {
  addresses: string[];
  tailscaleEnabled: boolean;
  servePort: number | undefined;
  bindings: readonly WebBinding[] | undefined;
}

export interface TailscaleServeInput {
  request: TailscaleServeRequest;
  /** Local Tailscale listening port for this gateway (127.0.0.1). */
  receivePort: number;
  /** Ownership marker file path. */
  markerPath: string;
  maxAddresses: number;
  current(): TailscaleSettingsView;
  /** Save with one save-settings call. The caller validates, saves atomically and restarts the gateway. */
  save(settings: SaveSettings): Promise<void>;
}

function replaceOrigin(list: string[], from: string, to: string): string[] {
  const mapped = list.map(item => item === from ? to : item);
  return mapped.filter((item, index) => mapped.indexOf(item) === index);
}

let running: { on: boolean; servePort: number | undefined; promise: Promise<TailscaleServeState> } | null = null;

/** Serialize entire operations. Share pending results for identical on and servePort values and reject others as busy. */
export function runTailscaleServe(input: TailscaleServeInput): Promise<TailscaleServeState> {
  const on = input.request.on === true;
  const servePort = input.request.servePort;
  if (running) {
    if (running.on === on && running.servePort === servePort) return running.promise;
    return Promise.reject(new Error(t('desktopRemote.tsServe.busy')));
  }
  const promise = runOnce(input).finally(() => { running = null; });
  running = { on, servePort, promise };
  return promise;
}

async function runOnce(input: TailscaleServeInput): Promise<TailscaleServeState> {
  const { request, receivePort, markerPath } = input;
  if (request.servePort !== undefined && !isValidServePort(request.servePort)) throw new Error(t('desktopRemote.tsServe.invalidPort'));
  const servePort = request.servePort;
  const base = (): ServeReadOptions => ({ markerPath, settingsServePort: input.current().servePort });

  if (request.on !== true) {
    const off = await serveOff(receivePort, { ...base(), ...(servePort !== undefined ? { viewPort: servePort } : {}), force: request.force === true });
    const origin = off.address ? channelOrigin(off.address) : null;
    if (origin && off.phase === 'ready' && input.current().addresses.includes(origin)) {
      await input.save({ addresses: input.current().addresses.filter(item => item !== origin) });
    }
    return off;
  }
  // Keep canvas ports separate from workspace ports to avoid mixing storage for different roles on one origin.
  if (servePort === TAILSCALE_CANVAS_SERVE_PORT) throw new Error(t('desktopRemote.tsServe.canvasPortReserved', { port: TAILSCALE_CANVAS_SERVE_PORT }));

  // A different app-owned port in the marker indicates a move. Verify the new port is available before closing the old entry.
  let moving: { port: number; origin: string | null } | null = null;
  const mark = servePort !== undefined ? await readOwnedMark(markerPath) : null;
  if (servePort !== undefined && mark && mark.servePort !== servePort) {
    const old = await readState(receivePort, { ...base(), viewPort: mark.servePort });
    if (old.phase === 'on' && old.owned === true) {
      moving = { port: mark.servePort, origin: old.address ? channelOrigin(old.address) : null };
    } else if (old.phase !== 'ready' && old.phase !== 'on' && old.phase !== 'conflict') {
      return old;
    }
  }

  // Check the new port first. During a move, return any non-ready state without closing anything.
  const peek = await readState(receivePort, { ...base(), ...(servePort !== undefined ? { viewPort: servePort } : {}) });
  if (moving && peek.phase !== 'ready') return peek;
  // If the address list is full, skip closing and running commands unless replacing an existing address keeps the count unchanged.
  const peekOrigin = peek.address ? channelOrigin(peek.address) : null;
  const addresses = input.current().addresses;
  const replacing = moving?.origin != null && addresses.includes(moving.origin);
  if (peek.phase === 'ready' && peekOrigin && !addresses.includes(peekOrigin) && !replacing && addresses.length >= input.maxAddresses) {
    return { ...peek, phase: 'error', detail: t('desktopRemote.tsServe.addressesFull') };
  }

  let oldOrigin: string | null = null;
  if (moving) {
    const closed = await serveOff(receivePort, { ...base(), viewPort: moving.port });
    if (closed.phase !== 'ready') {
      return closed.phase === 'error' ? { ...closed, detail: t('desktopRemote.tsServe.closeOldFailed', { port: moving.port }) } : closed;
    }
    oldOrigin = moving.origin;
  }

  let served = await serveOn(receivePort, { ...base(), ...(servePort !== undefined ? { viewPort: servePort } : {}) });
  if (moving && served.phase !== 'on') {
    // The old entry is closed and the new port failed to open (including needs-approval). Try reopening the old port once to restore its marker.
    const back = await serveOn(receivePort, { ...base(), viewPort: moving.port });
    if (back.phase !== 'on' && oldOrigin && input.current().addresses.includes(oldOrigin)) {
      // Reopening failed too. Remove the old address from settings to reflect the closed port.
      await input.save({ addresses: input.current().addresses.filter(item => item !== oldOrigin) });
    }
    return served;
  }
  const origin = served.address ? channelOrigin(served.address) : null;
  if (served.phase !== 'on' || !origin) return served;

  const now = input.current();
  const patch: SaveSettings = {};
  let addressesFull = false;
  const hasNew = now.addresses.includes(origin);
  if (oldOrigin && now.addresses.includes(oldOrigin)) {
    patch.addresses = replaceOrigin(now.addresses, oldOrigin, origin);
  } else if (!hasNew) {
    if (now.addresses.length >= input.maxAddresses) addressesFull = true;
    else patch.addresses = [...now.addresses, origin];
  }
  const tailscalePatch: NonNullable<SaveSettings['tailscale']> = {};
  if (!now.tailscaleEnabled) tailscalePatch.enabled = true;
  if (servePort !== undefined && servePort !== (now.servePort ?? 443)) tailscalePatch.servePort = servePort;
  if (Object.keys(tailscalePatch).length) patch.tailscale = tailscalePatch;
  // Update an explicit web origin only when it matches both the old address and route.
  if (oldOrigin && now.bindings?.some(item => item.tunnel === 'tailscale' && item.channelOrigin === oldOrigin)) {
    const moved = now.bindings.map(item => item.tunnel === 'tailscale' && item.channelOrigin === oldOrigin
      ? { ...item, channelOrigin: origin, upstreamHost: new URL(origin).host } : item);
    patch.web = { bindings: moved.filter((item, index) => !(item.tunnel === 'tailscale' && moved.findIndex(other => other.tunnel === 'tailscale' && other.channelOrigin === item.channelOrigin) !== index)) };
  }
  if (addressesFull) served = { ...served, detail: t('desktopRemote.tsServe.addressesFullOpen') };
  if (Object.keys(patch).length) await input.save(patch);
  return served;
}
