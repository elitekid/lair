// Archive migration request types for app exports and Markdown imports.
export type ArchiveState = 'absent' | 'ready' | 'newer' | 'broken';
export type ArchiveSourceState = 'importing' | 'done';
export type ArchiveJobKind = 'import' | 'resume' | 'delete';
export type ArchiveErrorCode = 'format-unknown' | 'format-later' | 'origin-missing' | 'disk-full' | 'zip-invalid' | 'zip-limit' | 'zip-encrypted' | 'too-many-files' | 'not-file' | 'sensitive' | 'read-failed' | 'worker-failed' | 'newer';
export interface ArchiveCounts { added: number; updated: number; same: number; older: number; skipped: number; unreadable: number; replacedChars: number }
export interface ArchiveSourceRow { id: string; app: string; fileName: string; fileCount: number; fileSize: number; importedAt: number; endedAt?: number; state: ArchiveSourceState; conversations: number; counts: ArchiveCounts; errorCode?: ArchiveErrorCode }
export interface ArchiveJob { kind: ArchiveJobKind; sourceId?: string; startedAt: number; phase: 'check' | 'read' | 'delete'; bytesRead: number; bytesTotal: number; conversations: number }
export interface ArchiveLastJob { kind: ArchiveJobKind; sourceId?: string; ok: boolean; stopped?: boolean; errorCode?: ArchiveErrorCode; counts?: ArchiveCounts; endedAt: number }
export interface ArchiveSourcesView { state: ArchiveState; job?: ArchiveJob; lastJob?: ArchiveLastJob; sources: ArchiveSourceRow[]; total: number; offset: number; nextOffset: number; more: boolean }
export interface ArchiveConversationRow { id: number; app: string; title: string; createdAt?: number; updatedAt?: number; messageCount: number; byteSize: number }
export interface ArchiveConversationsView { state: ArchiveState; conversations: ArchiveConversationRow[]; total: number; offset: number; nextOffset: number; more: boolean }
/** Maximum files per selection. */
export const ARCHIVE_IMPORT_LIMIT = 1000;
/** from gives the starting UTF-8 byte offset within a message. cut indicates more content follows. */
export interface ArchiveMessage { seq: number; role: string; createdAt?: number; text: string; from: number; cut: boolean }
/** nextFrom gives the UTF-8 byte offset for the next read within message nextOffset. */
export interface ArchiveReadView { state: ArchiveState; conversation?: ArchiveConversationRow & { externalId: string; model?: string; sourceNames: string[] }; messages: ArchiveMessage[]; offset: number; nextOffset: number; nextFrom: number; more: boolean }
export type ArchiveStartResult = { started: true; kind: ArchiveJobKind } | { refused: 'busy' | ArchiveErrorCode };
