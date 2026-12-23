import { backupNative, cancellable, decoded } from './store-native-backup';

export interface RecordDigest { userVersion: number; schema: string; tables: Record<string, { rows: number; sha256: string }> }
export interface SessionCopy { sessionId: string; id: string; name: string; size: number; sha256: string }
export interface ProjectCopy { projectId: string; id: string; name: string; size?: number; sha256?: string }

export interface CopyCheck { integrity: string; valid: boolean; digest: RecordDigest; copies: SessionCopy[]; projectCopies: ProjectCopy[] }

export async function inspectCopy(path: string, ...signals: (AbortSignal | undefined)[]): Promise<CopyCheck> {
  return decoded(await cancellable(signals, flag => backupNative().sbInspectAsync(flag, path, true, '{}')));
}

export async function digestRecords(path: string, expected: { userVersion: unknown; schema?: string; tables: unknown }): Promise<{
  integrity: string; valid: boolean; digest: RecordDigest; matches: boolean;
}> {
  return decoded(await cancellable([], flag => backupNative().sbInspectAsync(flag, path, false, JSON.stringify(expected))));
}
