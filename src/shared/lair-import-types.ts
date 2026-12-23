import type { WireText } from './i18n/wire';

/** Preview of a history import from the production Lair app. */
export interface LairImportPreview {
  folder: string;
  /** Number of conversation files read and the conversations and messages they contain. */
  files: number;
  conversations: number;
  messages: number;
  /** New conversations to import and previously imported ones to skip. */
  fresh: number;
  already: number;
  /** Previously imported conversations excluded because they were deleted. */
  removed: number;
  /** Unreadable files and reasons for failure. */
  unreadable: Array<{ file: string; reason: string; reasonI18n?: WireText }>;
  /** Folder assignments and favorites among new conversations. */
  folders: LairImportFolders;
  favorites: number;
  /**
   * Attachments in new conversations. uploads is the folder to search for originals and found counts files available to copy.
   * Both are null if no folder was selected.
   */
  attachments: { total: number; found: number | null; uploads: string | null };
}

/** created lists new folders, merged lists matches by name, and filed counts conversations assigned to these folders. */
export interface LairImportFolders { created: string[]; merged: string[]; filed: number }

/** Production Lair history import results, including failure counts and reasons. */
export interface LairImportResult {
  imported: number;
  turns: number;
  skipped: number;
  /** Deleted imports skipped to avoid restoring them. */
  removed: number;
  failed: Array<{ file: string; reason: string; reasonI18n?: WireText }>;
  folderName: string;
  /** Imported folder structure and number of conversations marked as favorites. */
  folders: LairImportFolders;
  favorites: number;
  /** Attachments copied, attachments recorded by name only, and progress events omitted. */
  attachmentCopies: number;
  attachmentNotes: number;
  toolEvents: number;
  /** Mid-run inputs kept as steers, canceled inputs hidden in production and skipped here, and delegation notices trimmed to one line. */
  steers: number;
  hiddenInputs: number;
  notices: number;
}
