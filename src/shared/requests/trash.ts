/** Deleted conversations that can still be taken back. */
export type TrashRequest =
  /** Take a deleted chat back. Returns Snapshot. */
  | { kind: 'undo-delete-session'; sessionId: string }
  | { kind: 'read-trash' }
  /** Delete conversations in the trash for good. Never available to the AI. */
  | { kind: 'purge-trash'; sessionIds: string[] }
  | { kind: 'set-trash-keep'; days: number | null };

export interface TrashItem {
  id: string;
  title: string;
  /** Epoch milliseconds. */
  movedAt: number;
  /** When it is deleted for good, or null to keep it. */
  deleteAt: number | null;
  /** Size on disk, known once the conversation is packed. */
  bytes?: number;
  /** Conversations of delegated screen work that are deleted for good along with this one. */
  screenWork?: number;
}

export interface TrashView { items: TrashItem[]; keepDays: number | null }

/** Days offered for keeping deleted conversations. null keeps them until the user deletes them. */
export const TRASH_KEEP_DAYS = [7, 30, 90] as const;
export const TRASH_KEEP_DEFAULT = 30;
export const TRASH_PURGE_MAX = 500;
