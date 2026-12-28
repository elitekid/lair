import type { WireText } from './i18n/wire';

export interface FileInfo { name: string; path: string; size: number }
/** UI file metadata for result cards such as "PNG · 412KB". Returns null on failure. Extended by the bridge interface in contracts.ts. */
export interface FileInfoBridge<Target> { fileInfo(target: Target): Promise<FileInfo | null> }
/**
 * File library thumbnail source for the main process only. The backend applies preview checks and returns the real path, size,
 * modification time (nanoseconds as text) and header-based type. media is null except for images, videos and PDFs.
 */
export interface ThumbnailSource { path: string; size: number; modified: string; media: 'image' | 'video' | 'audio' | 'pdf' | 'document' | null;
  /** Base64 bytes from the same validated handle for result, generated and inline reply images up to 12 MiB. For document, include the embedded thumbnail only on explicit byte requests. */
  bytes?: string;
  /** Image exceeds 12 MiB, so bytes are omitted. */
  noBytes?: true;
  /** Possible inline SVG in a reply. This call omitted bytes and validation is pending. */
  svgCandidate?: true;
  /** Render aspect ratio for a validated SVG when bytes were requested. bytes holds the original SVG. */
  svg?: { width: number; height: number };
  /** Verified file's device:inode pair for comparison when remote streaming reopens the file. */
  file?: string }
export interface FilePreview extends FileInfo {
  /** ISO modification time from stat on the file already open for preview. Absent if unreadable. */
  modifiedAt?: string;
  /**
   * Header bytes identify video, audio and PDF files. The preview omits their contents.
   * The UI obtains a URL through fileMedia.
   */
  kind: 'text' | 'image' | 'video' | 'audio' | 'pdf' | 'unsupported' | 'docx' | 'sheet' | 'text-large';
  text?: string; dataUrl?: string; notice?: string; noticeI18n?: WireText;
  /** File opened read-only outside the workspace and registered projects. The preview header indicates it is outside the workspace. */
  outside?: true;
  /**
   * Validated inline reply SVG source (base64) and aspect ratio. kind is 'image' and dataUrl is absent.
   * Desktop converts it to PNG, fills dataUrl and removes this field before passing the result to the UI.
   */
  svg?: { bytes: string; width: number; height: number };
  /** The file named in a reply is gone: names left in the nearest folder that still exists, which the notice names. Folders end with a slash. */
  folderEntries?: string[];
  /** folderEntries lists the written folder itself, so its items can be opened. */
  folderOpens?: true;
}
