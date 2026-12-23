// Approval cards use this lookup for import names and conversation counts. Card text in app-action-change.ts stays independent of the archive manager.
// createWorkRuns in work-run.ts registers the reader on creation and removes it on close. An absent reader yields no match.
import type { ArchiveSourceRow, ArchiveSourcesView } from '../../shared/requests/migrate-archive';

export interface ArchiveSourceFact { fileName: string; fileCount: number; conversations: number }

let reader: ((offset: number) => ArchiveSourcesView) | undefined;

/** Register the import list reader (undefined clears it). Return a function to unregister it. */
export function setArchiveFactsReader(next: ((offset: number) => ArchiveSourcesView) | undefined): () => void {
  reader = next;
  return () => { if (reader === next) reader = undefined; };
}

/** Look up the name, file count and conversation count by import ID. Search up to 50 pages and return undefined on a miss. */
export function archiveSourceFact(sourceId: string): ArchiveSourceFact | undefined {
  if (!reader) return undefined;
  try {
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const view = reader(offset);
      const hit = view.sources.find((row: ArchiveSourceRow) => row.id === sourceId);
      if (hit) return { fileName: hit.fileName, fileCount: hit.fileCount, conversations: hit.conversations };
      if (!view.more || view.nextOffset <= offset) return undefined;
      offset = view.nextOffset;
    }
  } catch { /* Fall back to a generic card on lookup failure. */ }
  return undefined;
}
