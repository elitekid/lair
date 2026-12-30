/**
 * Handle tailscale-serve gateway requests to enable, disable or change ports and save settings together.
 * The whole change and the settings patch are decided in native/processes/tailscale.pruv.
 * Accept only the required values and functions from services and settings.
 * Leave settings unchanged on needs-approval or failure. On success use one save-settings call for a single gateway restart.
 * Serialize the entire operation from closing the old port to saving. Share results for matching on and servePort values and reject other requests.
 */
import { t } from '../../shared/i18n/desktop-remote';
import { processes } from '../../backend/process-native';
import type { RemoteHostAction, TailscaleServeState, WebBinding } from '../../remote/shared';
import { tailscaleSocket } from '../../remote/tailscale-cli';
import { nativeText, serveState, type NativeServeState } from '../../remote/tailscale-serve';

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

/** Result of one native change before the settings save. */
interface Change { errorKey?: string; errorArgs?: Record<string, string | number>; origin?: string }

interface Patched {
  state: NativeServeState;
  patch: { addresses?: string[]; tailscale?: SaveSettings['tailscale']; bindings?: Array<[number, boolean]> } | null;
}

/** Only the binding fields the decision reads cross to native code. */
function view({ addresses, tailscaleEnabled, servePort, bindings }: TailscaleSettingsView) {
  return { addresses, tailscaleEnabled, servePort, bindings: bindings?.map(({ tunnel, channelOrigin }) => ({ tunnel, channelOrigin })) };
}

async function runOnce(input: TailscaleServeInput): Promise<TailscaleServeState> {
  const { request } = input;
  const native = processes();
  const result = await native.tsChange(new native.PruvCancel(), JSON.stringify({
    port: input.receivePort, markerPath: input.markerPath, socket: tailscaleSocket(), maxAddresses: input.maxAddresses,
    on: request.on === true, servePort: request.servePort, force: request.force === true, view: view(input.current()),
  }));
  const change = JSON.parse(result) as Change;
  if (change.errorKey) throw new Error(nativeText(change.errorKey, change.errorArgs));
  // Read settings again because the change may have waited on the CLI.
  const now = input.current();
  const { state, patch } = JSON.parse(native.tsPatch(result, JSON.stringify(view(now)))) as Patched;
  if (patch) {
    const { bindings, ...settings } = patch;
    const save: SaveSettings = settings;
    if (bindings) {
      const origin = change.origin!;
      save.web = { bindings: bindings.map(([index, moved]) => moved
        ? { ...now.bindings![index], channelOrigin: origin, upstreamHost: new URL(origin).host } : now.bindings![index]) };
    }
    await input.save(save);
  }
  return serveState(state);
}
