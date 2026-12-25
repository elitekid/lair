// Memory splitter shared by files and pasted text (native/checkpoints/memory_split.pruv). Map input text to entries.
// No filesystem or model calls. Deterministic output lets clients resubmit pasted text and match keys without server state.
// Keep suspected non-memory items as noise for manual selection.
import { MIGRATE_RUN_LIMITS } from '../../shared/requests/migrate';
import { migrateNative, type NativeMemoryItem } from './native';

export interface MemorySplitItem {
  /** Join lines with spaces as in storage. Truncate at 2,000 characters. Entries over 500 still require editing before selection. */
  text: string;
  /** Source section name (up to 80 characters). */
  section?: string;
  /** Possible non-memory text. */
  noise?: true;
}

export interface MemorySplitResult {
  items: MemorySplitItem[];
  /** Nonempty lines excluded outside code fences. */
  dropped: number;
  /** Truncated after 200 entries. */
  more: boolean;
}

export const memoryItemOf = (item: NativeMemoryItem): MemorySplitItem => ({
  text: item.text, ...(item.section ? { section: item.section } : {}), ...(item.noise ? { noise: true as const } : {}),
});

/** Split memory text into entries. */
export function splitMemoryText(input: string): MemorySplitResult {
  const result = migrateNative().memorySplit(input, MIGRATE_RUN_LIMITS.memoryCandidates);
  return { items: result.items.map(memoryItemOf), dropped: result.dropped, more: result.more };
}
