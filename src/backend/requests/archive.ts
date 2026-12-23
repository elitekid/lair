import type { ArchiveRequest, ArchiveSettings, ArchiveView } from '../../shared/requests/archive';
import type { AppRequestHandlers } from './types';

export type ArchiveKind = ArchiveRequest['kind'];

export function archiveHandlers(archive: { view(): ArchiveView | Promise<ArchiveView>; set(next: ArchiveSettings): Promise<ArchiveView> }): AppRequestHandlers<ArchiveKind> {
  return {
    'read-archive': () => archive.view(),
    'set-archive': ({ afterDays, compress, folder }) => archive.set({ afterDays, compress, folder }),
  };
}
