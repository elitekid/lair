import type { EngineId } from './core-types';
import type { WireText } from './i18n/wire';
import type { FILE_VERSION_FILE_KINDS, FILE_VERSION_FLAGS, FILE_VERSION_KINDS, FILE_VERSION_NOW_STATES, FILE_VERSION_STATES } from './schedule-lists';

/** Exclusions include ignore rules, default exclusions, size, nested repositories, special files and failed checks. */
export type CheckpointExcludeReason = 'ignored' | 'default-exclude' | 'size' | 'sub-repo' | 'special' | 'unreadable';
/** One side of an image comparison. Images up to 8 MiB get a data URL or same-origin web download URL. Otherwise a reason is provided. */
export type VersionImageSide = { dataUrl: string; size: number } | { reason: string; reasonI18n?: WireText; size?: number };
/** ai marks turn edits, app in-app edits, outside edits between turns, op undo/apply, overlap uncertain attribution due to concurrent writes, first the earliest record and now unrecorded content. */
export type FileVersionKind = (typeof FILE_VERSION_KINDS)[number];
/** present includes fileKind, absent means missing, unknown means excluded and gone means the snapshot commit is unreadable despite an app record. */
export type FileVersionState = (typeof FILE_VERSION_STATES)[number];
/** mixed may include other conversations, incomplete requires direct byte comparison, unrecorded awaits recording and app means the now row matches an app write. */
export type FileVersionFlag = (typeof FILE_VERSION_FLAGS)[number];
export interface FileVersionSource {
  /** Checkpoint ID for this record. */
  id: string;
  at: string;
  /** Only for existing, non-temporary conversations. */
  sessionId?: string;
  turnId?: string;
  title?: string;
  /** Turn type in place of title when there is no user text. The UI supplies the label. */
  untitled?: { delegations: number; children: number; attachments: number };
  /** Turn from a deleted or temporary conversation. Omit its ID and title. */
  deleted?: true;
}
export interface FileVersionLine {
  /** Representative checkpoint ID. Use the latest for collapsed rows and 'now' for current content. */
  id: string;
  kind: FileVersionKind;
  at: string;
  state: FileVersionState;
  fileKind?: (typeof FILE_VERSION_FILE_KINDS)[number];
  size?: number;
  sha256?: string;
  /** Latest turn origin (ai or overlap). */
  sessionId?: string;
  turnId?: string;
  title?: string;
  /** Turn type in place of title when there is no user text. The UI supplies the label. */
  untitled?: { delegations: number; children: number; attachments: number };
  engine?: EngineId;
  model?: string;
  /** Set for turns from deleted conversations with no ID or title. */
  deleted?: true;
  added?: number;
  removed?: number;
  /** Origins of rows collapsed for identical bytes, newest first, up to 20. The UI shows the first as the original request and counts the rest. */
  sources?: FileVersionSource[];
  flags: FileVersionFlag[];
}
export interface FileVersionNow {
  state: (typeof FILE_VERSION_NOW_STATES)[number];
  size?: number;
  sha256?: string;
  /** Content differs from the latest record and is still unrecorded. */
  unrecorded: boolean;
  /** Current content matches an app write record. */
  app: boolean;
}
export interface FileVersionList {
  /** File name from the actual path within the folder. */
  name: string;
  versions: FileVersionLine[];
  /** Older records may exist. Count unknown. */
  more?: true;
  now: FileVersionNow;
  /** Reason this path was excluded from the latest version record, such as ignore rules, a nested repository or size. Absent on older hosts. */
  excluded?: CheckpointExcludeReason;
}
export interface FileVersionView {
  id: string;
  baseId: string;
  state: FileVersionState;
  baseState: FileVersionState;
  viewable: boolean;
  /** Display failure reason (over 2 MiB, NUL, link, excluded, missing or lost record). */
  reason?: string;
  reasonI18n?: WireText;
  text?: string;
  baseText?: string;
  /** The version's leading bytes identify an image. Use read-file-version-image to view it. */
  image?: true;
}
