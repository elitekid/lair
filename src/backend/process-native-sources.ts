import type { EngineId, EngineSourceKind } from '../shared/contracts';

export interface SourceReply {
  kind: EngineSourceKind; guide: string; command: string; material: 'self-update' | 'installer' | 'brew' | 'npm' | 'winget' | '';
  file: string; args: string[]; prefix: string; packageName: string; cask: string;
  homeLabel: boolean; selfUpdates: boolean; envKey: string; envValue: string; identity: string;
  request: '' | 'exists' | 'statSize' | 'realpath' | 'listDir' | 'readText'; path: string;
}

interface Cli {
  installer: string; channel: string; hasInstaller: boolean; hasChannel: boolean;
  ambiguous: boolean;
}

/** The reply crosses as one NUL-separated text, with the arguments last. */
export function sourceReply(text: string): SourceReply {
  const [kind, guide, command, material, file, prefix, packageName, cask, homeLabel, selfUpdates, envKey, envValue, identity, request, path, ...args] = text.split('\0');
  return { kind, guide, command, material, file, prefix, packageName, cask, homeLabel: !!homeLabel, selfUpdates: !!selfUpdates,
    envKey, envValue, identity, request, path, args } as SourceReply;
}

interface LatestPlan { reader: string; key: string; url: string; channel: string; directory: string }
interface PathFailure { code: number; call: number; os: number; name: string; path: string; dest: string }
interface ProbeReply {
  reason: '' | 'missing' | 'directory' | 'broken-link' | 'not-executable' | 'windows-exe' | 'wrong-program' | 'too-old';
  version: string; warn: boolean;
}

export interface SourcesNative {
  /** ask: NUL-separated fields in the order of so_ask in sources.pruv. */
  engineSource(ask: string, extra: string[], requests: string[], answers: string[], listing: string[]): string;
  grokConfig(text: string): Cli;
  grokDownload(name: string): boolean;
  realFolder(path: string): string;
  latestPlan(engine: EngineId, kind: EngineSourceKind | 'directory', packageName: string, cask: string,
    channel: string, platform: string, arch: string, home: string, config: string): LatestPlan;
  latestRead(reader: string, text: string): string;
  versionOrder(first: string, second: string): -1 | 0 | 1 | 2;
  enginePathsRead(directory: string, platform: string, home: string, ids: readonly EngineId[]): { blocked: boolean; entries: string[] };
  enginePathsWrite(directory: string, body: string): Promise<PathFailure>;
  engineProbe(stage: 'path' | 'file' | 'selection' | 'output', engine: string, chosen: string,
    value: string, success: boolean, minimum: string): ProbeReply;
}

export const SOURCES_NATIVE = [
  'engineSource', 'grokConfig', 'grokDownload', 'realFolder', 'latestPlan', 'latestRead', 'versionOrder',
  'enginePathsRead', 'enginePathsWrite', 'engineProbe',
] as const satisfies readonly (keyof SourcesNative)[];
