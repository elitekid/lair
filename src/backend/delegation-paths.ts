// Leaf module for write delegation path checks shared by store.ts and delegation-write.ts to avoid circular imports.
import { snapshotValidNative } from './checkpoint-native';

/** Is the snapshot path safely relative, with '/' separators and no .git component? */
export function safeParts(path: string): string[] | undefined {
  return snapshotValidNative(path) ? path.split('/') : undefined;
}

export const inScope = (path: string, scopeRel: string) => snapshotValidNative(path) && (!scopeRel || path === scopeRel || path.startsWith(`${scopeRel}/`));

/** Limit text to max characters, ending with '…' if truncated. */
export const clipText = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
