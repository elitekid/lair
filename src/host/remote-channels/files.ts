import { commitTransferFile, transferFileSource, transferPackageId } from '../transfer-files';
import { lstat } from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';
import { THEME_PACKAGE, type ThemePackageInspectResult } from '../../shared/theme-catalog';
import type { HostPickPurpose } from '../../shared/contracts';
import type { Origin, PickPurpose } from '../request-gate';
import { wire } from '../../shared/i18n/wire';
import { guestPageNumberOf } from '../guest-page-number';
import { wireRefusal, type RemoteChannel } from './common';

export const PICK_PURPOSES: HostPickPurpose[] = ['workspace', 'new-chat', 'project', 'relocate', 'terminal', 'backup', 'restore', 'import', 'save', 'files', 'folder-root', 'custom-skill', 'browse', 'archive'];

/** Archive extensions without dots, shared by the desktop picker (file-picks.ts) and the phone's archive picker. */
export const ARCHIVE_FILE_EXTENSIONS = ['md', 'markdown', 'txt', 'zip'] as const;

// Desktop and server share this host folder browsing limit.
export const HOST_BROWSE_LIMITS = { readEntries: 20000, readMs: 5000, shown: 500 } as const;

/** Map each device ID to ten-minute grants for its selected folders and files. */
export type RemotePicks = Map<string, Array<{ path: string; purpose: PickPurpose; expiresAt: number; registryEpoch: number; keyHash: string }>>;

type RemoteOrigin = Extract<Origin, { kind: 'remote' }>;

// Keep theme files under a separate temporary root per transfer, out of reach of ordinary package paths.
const themeTransfers = new Map<string, { owner: string; side: 'in' | 'out'; scope: string }>();
const themeTransferKey = (root: string, id: unknown) => root + '\0' + transferPackageId(id).toLowerCase();

export function registerThemeTransfer(root: string, id: string, owner: string, side: 'in' | 'out', scope: string): () => void {
  const key = themeTransferKey(root, id);
  if (themeTransfers.has(key)) throw new Error('invalid-args');
  themeTransfers.set(key, { owner, side, scope });
  return () => { themeTransfers.delete(key); };
}

export function themeTransferDevice(origin: Origin): string {
  if (origin.kind !== 'remote' || origin.deviceKind !== 'desktop' || origin.ctx.webTrusted ||
    origin.permission !== 'full') throw new Error('invalid-args');
  return 'device:' + origin.deviceId;
}

function themeTransferScope(root: string, id: unknown, origin: Origin, side: 'in' | 'out', expected?: string | null): string | undefined {
  const flow = themeTransfers.get(themeTransferKey(root, id));
  if (typeof expected === 'string' && flow?.scope !== expected) {
    throw wireRefusal('not-found', wire('wireRemote.refuse.fileNotFound'), '테마 받기 예약을 찾지 못했어.');
  }
  if (!flow) return undefined;
  if (expected === null || flow.side !== side || flow.owner !== themeTransferDevice(origin)) throw new Error('invalid-args');
  return flow.scope;
}

export function themeTransferSource(root: string, id: string, origin: Origin) {
  const scope = themeTransferScope(root, id, origin, 'out');
  return scope ? transferFileSource(scope, id.toLowerCase()) : undefined;
}

export interface FileChannelDeps {
  /** Upload location under app data is remote/uploads/<device>/<id>/file/<name>. */
  dataDirectory: string;
  remotePicks: RemotePicks;
  assertCurrent(origin: RemoteOrigin): void;
  /** Both watch operations and uploaded file lookup. */
  callRemote(request: unknown, origin: Origin): Promise<unknown>;
  /** Called after checking the real path and type, before checking credentials. */
  beforePick?(real: string, purpose: PickPurpose): Promise<void>;
  inspectThemeUpload?(origin: RemoteOrigin, path: string): Promise<ThemePackageInspectResult>;
  importUpload(origin: RemoteOrigin, sessionId: unknown, path: string, uploadId: string, commit: () => void): Promise<unknown>;
  /** Reject upload confirmation from a window with 'upload-id' on desktop or 'remote-only' on the server. */
  windowUploadRefusal: 'upload-id' | 'remote-only';
  log?(line: string): void;
}

/**
 * Backend watch subscribers use '<device ID>/<subscription ID>' for non-participant guests with a positive integer page subscription ID.
 * Otherwise use the device ID alone. Prefixing connection-local IDs prevents interference with other devices' subscriptions.
 */
function watchSubscriber(origin: Origin, pageSub: unknown): { subscriber: string; connectionId?: string } {
  if (origin.kind !== 'remote') return { subscriber: 'window' };
  const page = guestPageNumberOf(pageSub);
  if (page === undefined) return { subscriber: origin.deviceId };
  return { subscriber: `${origin.deviceId}/${page}`, connectionId: origin.connectionId };
}

/** Desktop and server share remote folder selection, workspace and file watches, and upload confirmation. */
export function createFileChannels(deps: FileChannelDeps): Record<'remote:pick' | 'lair:watch-workspace' | 'lair:watch-file' | 'internal:commit-upload', RemoteChannel> {
  return {
    'remote:pick': { run: async (origin, [value]) => {
      const { path, purpose } = (value ?? {}) as { path?: unknown; purpose?: unknown };
      if (origin.kind !== 'remote' || typeof path !== 'string' || !isAbsolute(path) || !PICK_PURPOSES.includes(purpose as HostPickPurpose)) throw wireRefusal('invalid-args', wire('wireRemote.refuse.browsePathCheck'), '고를 폴더와 목적을 확인해 줘.');
      let real: string;
      // Attachments (files) and archive picks require regular files. Check archive extensions too. All other purposes require directories.
      const fileLike = purpose === 'files' || purpose === 'archive';
      try {
        real = realpathSync(path); const info = statSync(real);
        if (fileLike ? !info.isFile() : !info.isDirectory()) throw new Error('unexpected file type');
        if (purpose === 'archive' && !(ARCHIVE_FILE_EXTENSIONS as readonly string[]).includes(extname(real).slice(1).toLowerCase())) throw new Error('unexpected file extension');
      }
      catch { throw wireRefusal('not-found', wire(fileLike ? 'wireRemote.refuse.fileNotFound' : 'wireRemote.refuse.folderNotFound'), fileLike ? '그 파일을 찾지 못했어.' : '그 폴더를 찾지 못했어.'); }
      await deps.beforePick?.(real, purpose as PickPurpose);
      deps.assertCurrent(origin);
      const list = (deps.remotePicks.get(origin.deviceId) ?? []).filter(item => item.expiresAt > Date.now()).slice(-31);
      list.push({ path: real, purpose: purpose as PickPurpose, expiresAt: Date.now() + 10 * 60_000, registryEpoch: origin.ctx.registryEpoch, keyHash: origin.ctx.keyHash });
      deps.remotePicks.set(origin.deviceId, list);
      deps.log?.(`원격 폴더 고르기 · ${origin.deviceName} · ${String(purpose)}`);
      return real;
    } },
    // Protocol 31 tracks watches per device and guest page subscription ID. Older requests without IDs share one subscription per device.
    // Disconnecting removes that connection's watches. Device-wide cancellation without a subscription ID clears all watches for the device.
    'lair:watch-workspace': { run: async (origin, [scope, pageSub]) => {
      if (origin.kind === 'remote') deps.assertCurrent(origin);
      return deps.callRemote({ kind: 'watch-workspace', scope, ...watchSubscriber(origin, pageSub) }, origin);
    } },
    'lair:watch-file': { run: async (origin, [target, pageSub]) => {
      if (origin.kind === 'remote') deps.assertCurrent(origin);
      return deps.callRemote({ kind: 'watch-file', target, ...watchSubscriber(origin, pageSub) }, origin);
    } },
    // Confirm a resumable upload by importing the completed file as a stored attachment and returning its new ID.
    'internal:commit-upload': { run: async (origin, [value]) => {
      if (origin.kind !== 'remote') {
        if (deps.windowUploadRefusal === 'remote-only') throw wireRefusal('invalid-args', wire('wireRemote.refuse.remoteOnly'), '원격 기기의 창구야.');
        throw wireRefusal('invalid-args', wire('wireRemote.refuse.uploadIdInvalid'), '올린 파일 번호가 올바르지 않아.');
      }
      deps.assertCurrent(origin);
      const request = (value ?? {}) as {
        sessionId?: unknown;
        uploadId?: unknown;
        name?: unknown;
        purpose?: unknown;
        packageId?: unknown;
        checkTransfer?: boolean;
        themeTransferScope?: string | null;
      };
      if (request.purpose === 'transfer' && request.checkTransfer === true) {
        return themeTransferScope(deps.dataDirectory, request.packageId, origin, 'in') ?? null;
      }
      if (typeof request.uploadId !== 'string' || !/^[0-9a-f-]{36}$/.test(request.uploadId)
        || typeof request.name !== 'string' || basename(request.name) !== request.name || request.name.startsWith('.')) {
        throw wireRefusal('invalid-args', wire('wireRemote.refuse.uploadIdInvalid'), '올린 파일 번호가 올바르지 않아.');
      }
      const path = join(deps.dataDirectory, 'remote', 'uploads', origin.deviceId, request.uploadId, 'file', request.name);
      if (request.purpose === 'theme-package') {
        if (!deps.inspectThemeUpload || !origin.ctx.webTrusted || origin.permission !== 'full') {
          return { ok: false, code: 'unavailable' } satisfies ThemePackageInspectResult;
        }
        origin.accept();
        return deps.inspectThemeUpload(origin, path);
      }
      if (request.purpose === 'transfer') {
        const id = transferPackageId(request.packageId);
        const scope = themeTransferScope(deps.dataDirectory, id, origin, 'in', request.themeTransferScope);
        try {
          if (scope && (await lstat(path)).size > THEME_PACKAGE.inputBytes) throw new Error('too-large');
          await commitTransferFile(scope ?? deps.dataDirectory, scope ? id.toLowerCase() : id, path, () => {
            themeTransferScope(deps.dataDirectory, id, origin, 'in', scope ?? null);
            deps.assertCurrent(origin);
            origin.accept();
          });
        } catch (error) {
          // Removing the reservation directory during confirmation can cause the file operation to fail first.
          if (scope) themeTransferScope(deps.dataDirectory, id, origin, 'in', scope);
          throw error;
        }
        return { attachmentId: request.packageId };
      }
      const uploadId = request.uploadId;
      // Search the entire session for this upload ID, including pending attachments, queued requests and sent turns. UI reads cover only recent turns.
      // If the gateway stopped during confirmation, a retry returns the original attachment ID to avoid creating a duplicate.
      const find = () => deps.callRemote({ kind: 'find-upload', sessionId: request.sessionId, uploadId }, origin) as Promise<{ attachmentId: string | null } | null>;
      const earlier = await find();
      if (!earlier) throw wireRefusal('not-found', wire('wireRemote.refuse.attachChatNotFound'), '첨부할 대화를 찾지 못했어.');
      if (earlier.attachmentId) return { attachmentId: earlier.attachmentId };
      await deps.importUpload(origin, request.sessionId, path, uploadId, () => {
        deps.assertCurrent(origin);
        origin.accept();
      });
      const made = await find();
      if (!made?.attachmentId) throw wireRefusal('rejected', wire('wireRemote.refuse.attachFailed'), '올린 파일을 첨부하지 못했어.');
      deps.log?.(`원격 첨부 · ${origin.deviceName}`);
      return { attachmentId: made.attachmentId };
    } },
  };
}
