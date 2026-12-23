import { randomUUID } from 'node:crypto';
import { rmSync, statSync } from 'node:fs';
import { mkdir as mkdirAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Origin } from '../request-gate';
import { wire } from '../../shared/i18n/wire';
import { wireRefusal, type RemoteChannel } from './common';

/**
 * Create temporary files in per-device directories. The remote gateway serves /lair/download/<id> only to that device for one hour.
 */
export async function makeDownload(dataDirectory: string, deviceId: string, wanted: unknown, fallback: string, write: (destination: string) => Promise<unknown>): Promise<{ downloadId: string; name: string; size: number }> {
  const cleaned = typeof wanted === 'string' ? basename(wanted).replace(/[\\/\u0000-\u001f\u007f:]/g, '_').slice(0, 200) : '';
  const name = !cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('.') ? fallback : cleaned;
  const downloadId = randomUUID();
  const folder = join(dataDirectory, 'remote', 'downloads', deviceId, downloadId);
  await mkdirAsync(folder, { recursive: true, mode: 0o700 });
  try {
    await write(join(folder, name));
    return { downloadId, name, size: statSync(join(folder, name)).size };
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

export interface DownloadChannelDeps {
  dataDirectory: string;
  callRemote(request: unknown, origin: Origin): Promise<unknown>;
  /** Version copy refusal message. Defaults to the server message. */
  versionText?(which: 'unknown' | 'content'): string;
  log?(line: string): void;
}

export function createDownloadChannels(deps: DownloadChannelDeps): Record<'remote:export-session' | 'remote:export-delegation' | 'remote:export-note' | 'remote:export-browser-record' | 'remote:version-copy', RemoteChannel> {
  return {
    // For session exports the host creates a temporary file. The guest downloads it via /lair/download and uses its own save dialog.
    'remote:export-session': { run: async (origin, [sessionId]) => {
      if (origin.kind !== 'remote') throw wireRefusal('invalid-args', wire('wireRemote.refuse.remoteOnly'), '원격 기기의 창구야.');
      const info = await deps.callRemote({ kind: 'session-export-info', sessionId }, origin) as { name?: unknown };
      return makeDownload(deps.dataDirectory, origin.deviceId, info?.name, 'lair-conversation.md', destination => deps.callRemote({ kind: 'export-session', sessionId, destination }, origin));
    } },
    // Save delegation results like session exports. The backend looks up the delegation within the session to verify membership.
    'remote:export-delegation': { run: async (origin, [sessionId, delegationId]) => {
      if (origin.kind !== 'remote') throw wireRefusal('invalid-args', wire('wireRemote.refuse.remoteOnly'), '원격 기기의 창구야.');
      const info = await deps.callRemote({ kind: 'delegation-export-info', sessionId, delegationId }, origin) as { name?: unknown };
      return makeDownload(deps.dataDirectory, origin.deviceId, info?.name, 'lair-delegation.md', destination => deps.callRemote({ kind: 'export-delegation', sessionId, delegationId, destination }, origin));
    } },
    // Notes follow the session export flow. The host stages a temporary file for the guest to download.
    'remote:export-note': { run: async (origin, [id]) => {
      if (origin.kind !== 'remote') throw wireRefusal('invalid-args', wire('wireRemote.refuse.remoteOnly'), '원격 기기의 창구야.');
      const info = await deps.callRemote({ kind: 'note-export-info', id }, origin) as { name?: unknown };
      return makeDownload(deps.dataDirectory, origin.deviceId, info?.name, 'lair-note.md', destination => deps.callRemote({ kind: 'export-note', id, destination }, origin));
    } },
    // Download the browser action log as one HTML file using the session export flow.
    'remote:export-browser-record': { run: async (origin, [sessionId, turnId]) => {
      if (origin.kind !== 'remote') throw wireRefusal('invalid-args', wire('wireRemote.refuse.remoteOnly'), '원격 기기의 창구야.');
      if (typeof sessionId !== 'string' || typeof turnId !== 'string') throw wireRefusal('invalid-args', wire('wireWork.export.sessionMissing'), '대화와 요청을 확인하지 못했어.');
      const info = await deps.callRemote({ kind: 'browser-record-export-info', sessionId, turnId }, origin) as { name?: unknown };
      return makeDownload(deps.dataDirectory, origin.deviceId, info?.name, 'browser-record.html', destination => deps.callRemote({ kind: 'export-browser-record', sessionId, turnId, destination }, origin));
    } },
    // Version copies use the same backend as the local channel.
    'remote:version-copy': { run: async (origin, [value]) => {
      if (origin.kind !== 'remote') throw wireRefusal('invalid-args', wire('wireRemote.refuse.remoteOnly'), '원격 기기의 창구야.');
      const request = (value ?? {}) as { folder?: unknown; path?: unknown; id?: unknown };
      const { folder, path, id } = request;
      if (typeof folder !== 'string' || typeof path !== 'string' || typeof id !== 'string') throw wireRefusal('invalid-args', wire('wireRemote.refuse.versionUnknown'), deps.versionText?.('unknown') ?? '저장할 버전을 확인하지 못했어.');
      const found = await deps.callRemote({ kind: 'read-version-bytes', folder, path, versionId: id }, origin) as { name?: unknown; bytes?: unknown };
      if (!found || typeof found.name !== 'string' || !(found.bytes instanceof Uint8Array) || found.bytes.byteLength > 20 * 1024 * 1024) throw wireRefusal('internal', wire('wireRemote.refuse.versionContent'), deps.versionText?.('content') ?? '버전 내용을 확인하지 못했어.');
      const bytes = found.bytes;
      const made = await makeDownload(deps.dataDirectory, origin.deviceId, found.name, 'lair-version-copy', destination => writeFileAsync(destination, bytes, { flag: 'wx', mode: 0o600 }));
      deps.log?.(`원격 버전 사본 · ${origin.deviceName} · ${made.size}B`);
      return made;
    } },
  };
}
