// Update file formats shared by the main process, helper scripts and publishing tools.
// See src/shared/contracts.ts for UpdateStatus and UpdateResult used by UI and remote clients.

import type { DESKTOP_ASSET_KEYS, LINK_ASSET_KEYS } from './asset-keys';
import type { ReleaseChanges } from '../../shared/release-notes';

export const UPDATE_CHANNEL = 'preview';
export const FEED_FILE_NAME = 'lair-update-preview.json';

/** Desktop asset keys for in-app replacement, defined in asset-keys.ts. */
export type UpdatePlatform = typeof DESKTOP_ASSET_KEYS[number];
/** Link-only asset keys (Linux .deb and .rpm), defined in asset-keys.ts. */
export type LinkAssetKey = typeof LINK_ASSET_KEYS[number];

/** Server package keys separate from desktop UpdatePlatform. Include darwin-arm64 for Apple Silicon Mac checks. */
export type ServerAssetKey = 'server-linux-x64' | 'server-linux-arm64' | 'server-darwin-arm64';
export const SERVER_ASSET_KEYS: readonly ServerAssetKey[] = ['server-linux-x64', 'server-linux-arm64', 'server-darwin-arm64'];

/** Packaged build.json. Skip update checks if release or updateFeed is missing. */
export interface AppBuildInfo {
  build: string;
  /** Monotonically increasing sequence assigned by the publisher via LAIR_RELEASE at packaging time. */
  release?: number;
  /** Update feed URL (LAIR_UPDATE_FEED). */
  updateFeed?: string;
  /** Test packages only. app.setName uses LAIR_STORAGE_NAME to separate secure storage from installed builds. */
  storageName?: string;
}

/** Signed feed envelope. payload is the exact UpdateInfo JSON text. signature is the base64 Ed25519 signature over its UTF-8 bytes. */
export interface SignedFeed {
  format: 1;
  keyId: string;
  payload: string;
  signature: string;
}

export interface UpdateAsset {
  url: string;
  sha256: string;
  size: number;
  /** Build from the package's build.json. */
  build: string;
  /** macOS bundle identifier, which must match the current app. */
  bundleId?: string;
  /** Signed executable name for each desktop asset. Require the current name or another allowlisted name. */
  executable?: string;
}

/** Update information covered by the signature. */
export interface UpdateInfo {
  format: 1;
  channel: string;
  release: number;
  version: string;
  /** Storage format for this release (STORE_VERSION). */
  storeVersion: number;
  publishedAt: string;
  notes: string;
  /** Optional per-version release notes. Discard only this field if malformed. */
  changes?: ReleaseChanges;
  assets: Partial<Record<UpdatePlatform | LinkAssetKey, UpdateAsset>>;
  /** Server package assets for server updates. Older installed apps ignore this field. */
  serverAssets?: Partial<Record<ServerAssetKey, UpdateAsset>>;
}

/** Helper and subsequent launches use the update stage to resume or roll back. */
export type JobStage = 'downloaded' | 'verified' | 'helper-started' | 'waiting-exit' | 'swapped' | 'launched'
  | 'healthy' | 'rolled-back' | 'held' | 'failed';

/** Work directory job.json tracks one job ID from download through installation. */
export interface UpdateJob {
  jobId: string;
  stage: JobStage;
  platform: UpdatePlatform;
  /** Resolved installation directory or AppImage file. */
  installPath: string;
  fromBuild: string;
  fromRelease: number;
  toBuild: string;
  toRelease: number;
  /** Download path before extraction or moving the AppImage into staging. */
  zipPath: string;
  /** Hidden staging directory beside the installation (.lair-update-<job ID>). */
  stagingDir: string;
  /** Staged app directory or AppImage file. */
  stagedApp: string;
  /** Previous build after swap (.lair-previous/<name>). */
  previousPath: string;
  /** Failed new build during rollback (.lair-failed-<job ID>/<name>). */
  failedPath: string;
  /** Verified SHA-256 of package-manifest.json or the entire AppImage for the helper to recheck before installation. */
  manifestSha256: string;
  /** Current macOS team ID and bundle identifier for helper revalidation. */
  team?: string;
  bundleId?: string;
  /** Legacy executable field read only when resuming older jobs. New jobs use fromExecutable and toExecutable. */
  executable?: string;
  /** Installed executable name from CFBundleExecutable on macOS or the running file elsewhere. */
  fromExecutable?: string;
  /** Verified new executable name. */
  toExecutable?: string;
  /** Windows certificate thumbprint verified by the OS for this installation. Compare again before swapping. */
  windowsPublisher?: string;
  /** On Linux carry the old setuid chrome-sandbox into the new build only for identical contents. */
  carrySandbox?: boolean;
  /** Resolved data directory in use by the app. */
  dataDir: string;
  launch: {
    /** open runs macOS open -n, kickstart uses launchctl kickstart for login items, start-process targets Windows and exec starts the installed Linux executable directly. */
    kind: 'open' | 'kickstart' | 'start-process' | 'exec';
    /** kickstart target gui/<uid>/<label>. */
    target?: string;
    /** Arguments for the new app with a resolved --data-dir path. */
    args: string[];
  };
  /** Remote listener enabled before update. The new app waits for listener readiness before marking healthy. */
  remoteWasOn: boolean;
  waitExitSeconds: number;
  healthTimeoutSeconds: number;
  observeSeconds: number;
  /** Stage timestamps for diagnostics and result messages. */
  stamps: Partial<Record<JobStage, string>>;
  /** startHelper records the helper PID after launch so the next startup can check liveness. */
  helperPid?: number;
  createdAt: string;
  logPath: string;
}

/** Update lock file contents. */
export interface LockRecord {
  pid: number;
  startedAt: string;
  /** OS start time of the owning process in milliseconds. App instances record it and helper-owned locks omit it. */
  start?: number;
}

/** Health marker written by the new app (health-<job ID>.json). */
export interface HealthMark { jobId: string; build: string; pid: number; at: string; start?: number }

/** Confirmed startup failure marker written by the new app (fail-<job ID>.json). */
export interface FailMark { jobId: string; build: string; reason: string; at: string }

