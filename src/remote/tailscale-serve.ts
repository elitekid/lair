/**
 * Tailscale Serve shell. State, ownership and CLI runs live in native/processes/tailscale.pruv.
 * Only translation happens here.
 */
import { processes } from '../backend/process-native';
import { t } from '../shared/i18n/desktop-remote';
import type { TailscaleServeState } from './shared';
import { tailscaleSocket } from './tailscale-cli';

/** Only accept HTTPS approval and login URLs on login.tailscale.com. */
export function isApprovalUrl(value: string): boolean { return processes().tsApprovalUrl(value); }

/** Native state carries the message as a key. */
export type NativeServeState = TailscaleServeState & { detailKey?: string; detailArgs?: Record<string, string | number> };

/** Translate a message key returned by native code. */
export function nativeText(key: string, args?: Record<string, string | number>): string {
  return (t as unknown as (key: string, args?: Record<string, string | number>) => string)(key, args);
}

export function serveState({ detailKey, detailArgs, ...state }: NativeServeState): TailscaleServeState {
  if (detailKey) state.detail = nativeText(detailKey, detailArgs);
  return state;
}

/**
 * Store one ownership record for app-created entries under remote/tailscale-serve-owned.json in the data directory.
 * canvasPort records the separate HTTPS origin for web HTML canvases only when opened by the app.
 */
export interface ServeOwnedMark { nodeId: string; servePort: number; path: '/'; target: string; canvasPort?: number }

/** Return null for a missing or corrupt ownership record. */
export async function readOwnedMark(markerPath: string): Promise<ServeOwnedMark | null> {
  const text = processes().tsMark(markerPath);
  return text ? JSON.parse(text) as ServeOwnedMark : null;
}

export interface ServeReadOptions {
  /** Ownership file under remote/tailscale-serve-owned.json in the data directory */
  markerPath: string;
  /** Configured servePort defaults to 443. A matching device record takes precedence. */
  settingsServePort?: number;
  /** Explicit port for opening a new port or closing the old one. Overrides ownership and settings. */
  viewPort?: number;
}

/** Read status once on opening the view. */
export async function readState(port: number, options: ServeReadOptions): Promise<TailscaleServeState> {
  const input = JSON.stringify({ port, socket: tailscaleSocket(), ...options });
  const native = processes();
  return serveState(JSON.parse(await native.tsState(new native.PruvCancel(), input)) as NativeServeState);
}
