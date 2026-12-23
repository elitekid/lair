import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchiveConversationsView, ArchiveCounts, ArchiveReadView, ArchiveSourcesView, ArchiveState } from '../../shared/requests/migrate-archive';
import { backupNative, decoded } from '../store-native-backup';

export const ARCHIVE_VERSION = 1;
export const SOURCES_PAGE = 50;
export const CONVERSATIONS_PAGE = 100;
/** UTF-8 bytes returned per conversation read. */
export const READ_BYTE_BUDGET = 256 * 1024;

export function archivePaths(dataDir: string): { dir: string; db: string; files: string } {
  const dir = join(dataDir, 'archive');
  return { dir, db: join(dir, 'archive.sqlite'), files: join(dir, 'files') };
}

/** One conversation prepared by the adapter for archive storage. */
export interface ArchiveDraft {
  externalId: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  model?: string;
  messages: { seq: number; role: string; createdAt?: number; text: string; meta?: unknown }[];
}

const ZERO_COUNTS: ArchiveCounts = { added: 0, updated: 0, same: 0, older: 0, skipped: 0, unreadable: 0, replacedChars: 0 };
export function emptyCounts(): ArchiveCounts { return { ...ZERO_COUNTS }; }

export function openArchiveRead(dataDir: string): { state: ArchiveState; db?: string } {
  const { db } = archivePaths(dataDir);
  if (!existsSync(db)) return { state: 'absent' };
  const result = backupNative().sbArchiveState(db);
  if (result.code) return { state: result.code === 1 ? 'newer' : 'broken' };
  return { state: 'ready', db };
}

export function querySources(db: string, offset: number): Omit<ArchiveSourcesView, 'state' | 'job' | 'lastJob'> {
  return decoded(backupNative().sbSources(db, JSON.stringify({ offset, limit: SOURCES_PAGE })));
}

export function sourceOrigin(db: string, sourceId: string): { state: 'importing' | 'done'; origin: string[] } | undefined {
  return decoded<{ state: 'importing' | 'done'; origin: string[] } | null>(backupNative().sbOrigin(db, sourceId)) ?? undefined;
}

export function queryConversations(db: string, offset: number, sourceId?: string): Omit<ArchiveConversationsView, 'state'> {
  return decoded(backupNative().sbConversations(db, JSON.stringify({ offset, sourceId, limit: CONVERSATIONS_PAGE })));
}

export function queryRead(db: string, id: number, offset: number, from: number): Omit<ArchiveReadView, 'state'> {
  return decoded(backupNative().sbRead(db, JSON.stringify({ id, offset, from, budget: READ_BYTE_BUDGET })));
}
