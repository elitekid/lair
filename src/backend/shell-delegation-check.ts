import { storeNative } from './store-native';

// Parsing rules, platform differences and known gaps are documented in native/shell-check.pruv.
export type ShellDelegationHit = { name: string; kind: 'script' | 'engine' };

/** Registered scripts forbidden in shell commands. Map lowercase extensionless lookup keys to original names for interception filenames. */
const shellScriptNames = new Map<string, string>();

/** Strip extensions and lowercase for comparison. Command words go through the same native rule. */
export const shellScriptKey = (name: string): string => storeNative<{ shdKey(name: string): string }>().shdKey(name);

/** Replace the full script list at app startup or settings save. Trim surrounding whitespace only and keep the first name for duplicate keys. */
export function configureShellScripts(names: readonly string[]): void {
  shellScriptNames.clear();
  for (const raw of names) {
    const name = raw.trim();
    const key = shellScriptKey(name);
    if (key && !shellScriptNames.has(key)) shellScriptNames.set(key, name);
  }
}

/** Original registered names for interception filenames. First name wins for duplicate keys. */
export function shellScripts(): string[] {
  return [...shellScriptNames.values()];
}

type NativeHit = ShellDelegationHit | { name: ''; kind: 'none' };

export function shellDelegationTarget(source: string, platform: NodeJS.Platform = process.platform): ShellDelegationHit | undefined {
  const hit = storeNative<{
    shdTarget(source: string, windows: boolean, keys: string[]): NativeHit;
  }>().shdTarget(source, platform === 'win32', [...shellScriptNames.keys()]);
  return hit.kind === 'none' ? undefined : { name: hit.name, kind: hit.kind };
}

/** Progress label only. Ignore potentially uncalled function bodies. */
export function shellDelegationMark(source: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const hit = storeNative<{
    shdMark(source: string, windows: boolean, keys: string[]): NativeHit;
  }>().shdMark(source, platform === 'win32', [...shellScriptNames.keys()]);
  return hit.kind === 'none' ? undefined : hit.name;
}
