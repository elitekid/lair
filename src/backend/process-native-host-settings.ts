// Desktop host settings, readiness decisions, screen cache and logs (desktop_host.pruv).
import type { LifeFault } from './process-native-life';

type HostProblem = '' | 'addressListType' | 'addressNull' | 'addressType' | 'portType'
  | 'tunnelAddress' | 'tooManyAddresses' | 'invalidPort' | 'canvasPortReserved' | 'lockedWhileOpen'
  | 'webShape' | 'webTunnel' | 'webDevPackaged' | 'webSshShape' | 'webSshOff' | 'webSshMixed' | 'webChannelOrigin'
  | 'webSshOrigin' | 'webUpstreamHost' | 'webTailscaleOnce' | 'webCloudflareOnce' | 'webSharedAll' | 'portsSeparate';

type Verdict = {
  result: 'match' | 'mismatch' | 'unknown';
  reason: 'notSelf' | 'notServed' | 'notHttps' | 'notProxy' | 'targetUnparsable' | 'notHttp' | 'localhost'
    | 'ipv6' | 'otherHost' | 'noTargetPort' | 'wrongPort' | 'hasPath' | 'match';
  arg: string;
  hostPort: string;
};

/** For parse, arg is a quoted JS string so even an invalid proxy retains its original UTF-16 units. */
export type HostRoute = Verdict | { result: 'unknown'; reason: 'parse'; arg: string; hostPort: string };

export interface HostSettingsNative {
  hostSettingsWrite(path: string, token: string, text: string): LifeFault;
  hostSettingsAccess(path: string): { value: string; malformed: boolean; unreadable: boolean };
  hostSettingsRead(path: string, host: string, machine: string, fallback: string, packaged: boolean): {
    base: string; value: string; numbered: string; skipped: string[]; missing: boolean; unreadable: boolean; invalidPort: boolean; save: boolean;
  };
  /** JSON of {current, next}. Zero indicates no active app-owned share. */
  hostSettingsCandidate(input: string, packaged: boolean, lockedServe: number): { value: string; problem: HostProblem; urls: string[] };
  hostSettingsTargets(enabled: boolean, hosts: string[]): { reason: '' | 'tunnelOff' | 'noTailscaleAddress'; indices: number[] };
  hostSettingsRoutes(serve: string, local: string, names: string[], ports: string[]): { items: HostRoute[] };
  hostSettingsTarget(hostPort: string, expected: number, protocol: string, host: string, port: string, path: string, search: string, hash: string): Verdict;
  hostSettingsSummary(route: boolean, results: string[]): {
    reason: '' | 'noTailscaleAddress' | 'someMatch' | 'noAddress' | 'someLair'; index: number; hits: number;
  };
  hostSettingsCacheSave(path: string, text: string): boolean;
  hostSettingsCacheRead(path: string): { value: string; sidebar: 'overlay' | 'push'; migrate: boolean };
  hostSettingsLogs(folder: string, names: readonly string[]): { files: { name: string; size: number; modified: number }[] };
  hostSettingsLogRead(path: string, size: number, requested: number): Promise<Omit<LifeFault, 'dest'> & { text: string; truncated: boolean }>;
}

export const HOST_SETTINGS_NATIVE = [
  'hostSettingsWrite', 'hostSettingsAccess', 'hostSettingsRead', 'hostSettingsCandidate',
  'hostSettingsTargets', 'hostSettingsRoutes', 'hostSettingsTarget', 'hostSettingsSummary',
  'hostSettingsCacheSave', 'hostSettingsCacheRead', 'hostSettingsLogs', 'hostSettingsLogRead',
] as const satisfies readonly (keyof HostSettingsNative)[];
