/** Old conversations kept in packs. They stay in the list and are read from the pack until the next message brings them back. */
export type ArchiveRequest =
  | { kind: 'read-archive' }
  /** Choose when conversations are archived, whether packs are compressed and where new packs go. Returns ArchiveView. */
  | { kind: 'set-archive'; afterDays: number | null; compress: boolean; folder: string | null };

/** Stored only when the user changed it. */
export interface ArchiveSettings {
  /** Days without activity before a conversation is archived. Null turns archiving off. */
  afterDays: number | null;
  compress: boolean;
  /** Folder the user chose for new packs. Null keeps them in the app data folder. Packs made earlier stay where they are. */
  folder: string | null;
}

/** Why the pack of an archived conversation cannot be read. */
export type ArchiveProblem = 'folder-missing' | 'damaged';

export interface ArchiveChat {
  id: string;
  title: string;
  /** Size on disk: the conversation rows and copied attachments, or the pack and its attachments. */
  bytes: number;
  /** Epoch milliseconds, for archived conversations. */
  archivedAt?: number;
  problem?: ArchiveProblem;
}

export interface ArchiveView extends ArchiveSettings {
  /** The chosen folder cannot be reached now. */
  folderMissing: boolean;
  archived: number;
  /** Chats with a problem first, then largest first, at most ARCHIVE_CHATS_MAX. */
  chats: ArchiveChat[];
  /** Totals over every conversation, not only those listed. `problems` is absent when an older connected computer answers. */
  total: { count: number; bytes: number; problems?: number };
}

/** Sent with the state of an archived conversation. */
export interface ArchivedState { at: number; problem?: ArchiveProblem }

export const ARCHIVE_DAYS = [30, 90, 180] as const;
export const ARCHIVE_DAYS_MAX = 3650;
export const ARCHIVE_DEFAULT: ArchiveSettings = { afterDays: 90, compress: true, folder: null };
export const ARCHIVE_CHATS_MAX = 200;
