import { homedir } from 'node:os';
import { checkpoints, platformCode, writeIoError } from '../../../backend/checkpoint-native';
import { BRIDGE_EXTENSIONS } from '../../../shared/browser-chrome';

export const BRIDGE_HOST_NAME = 'com.lair.browser_bridge';
/** Extension IDs for manifest allowed_origins (development, Chrome Web Store and Edge Add-ons) come from shared BRIDGE_EXTENSIONS. */
export const BRIDGE_EXTENSION_IDS: readonly string[] = Object.values(BRIDGE_EXTENSIONS);

export interface BridgeRegisterInput {
  dataDirectory: string;
  /** App executable (process.execPath). */
  executable: string;
  /** AppImage mount folder holding the executable, when the app runs from an AppImage. */
  appImageMount?: string;
  /** Absolute path to bundled dist/desktop/browser-bridge-host.cjs. */
  hostScript: string;
  /** Custom data directories skip global registration. */
  customData: boolean;
  /** Directory supplied by --browser-bridge-hosts-dir or undefined. */
  hostsDirOverride: string | undefined;
  /** Additional test extension ID (--browser-bridge-extension-id). */
  extraExtensionIds: readonly string[];
}

export interface BridgeRegisterResult {
  /** Count locations with newly written or already correct manifests. Zero means no registered browsers. */
  places: number;
  wrapper: string;
  errors: string[];
}

interface BridgeFailure {
  location: string;
  os: number;
  errorName: string;
  call: string;
  at: string;
  message: string;
}

interface BridgeReply {
  places: number;
  wrapper: string;
  errors: BridgeFailure[];
  why: BridgeFailure;
}

/** The native worker registers the launcher, manifests and per-user Windows keys. */
export async function registerBridgeHost(input: BridgeRegisterInput, bridgeFile: string): Promise<BridgeRegisterResult> {
  const request = {
    dataDirectory: input.dataDirectory, executable: input.executable, appImageMount: input.appImageMount ?? '',
    hostScript: input.hostScript, bridgeFile, customData: input.customData, hostsDirOverride: input.hostsDirOverride ?? '',
    hostName: BRIDGE_HOST_NAME, extensionIds: [...BRIDGE_EXTENSION_IDS, ...input.extraExtensionIds],
    platform: platformCode(process.platform), home: homedir(), xdgConfigHome: process.env.XDG_CONFIG_HOME ?? '',
  };
  const native = checkpoints() as unknown as { registerBridgeHost(input: typeof request): Promise<BridgeReply> };
  const { why, places, wrapper, errors } = await native.registerBridgeHost(request);
  if (why.call) throw writeIoError(why, why.call, why.at);
  return { places, wrapper, errors: errors.map(e =>
    `${e.location}: ${e.call ? writeIoError(e, e.call, e.at).message : e.message}`) };
}
