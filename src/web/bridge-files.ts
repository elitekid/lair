/** Browser files, chunked uploads, browsing, selection and media URLs. */
import type { FileInfo, FilePreview, FileTarget, HostPickPurpose, ProjectSourceList, StagedFile } from '../shared/contracts';
import type { AttachConfirmed } from '../shared/session-run';
import type { ThemePackageInspectResult } from '../shared/theme-catalog';
import type { IpcChannel } from '../shared/ipc-channels';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { WEB_CANVAS_PING_PATH, WEB_CONTRACT } from '../remote/shared';
import { t } from '../shared/i18n/web';
import { isWireText } from '../shared/i18n/wire';
import { localizeCallError, WsCallError } from './ws-client';
import { fetchFreshCsrf, fileTargetQuery, triggerBrowserDownload, webFetch as hostFetch, WebUiError } from './util';
import { uploadBegin, uploadDone, uploadProgress } from '../renderer/attach-upload';

const LARGE = 100 * 1024 * 1024;

type WebFileChannel = IpcChannel | `remote:${string}`;

export interface WebFileBridgeDeps {
  call(channel: WebFileChannel, args: unknown[], options: { mutate: boolean; long?: boolean }): Promise<unknown>;
  connected(): boolean;
  /** Dedicated canvas origin from the session response, or null. */
  canvasOrigin?: string | null;
  /** Expected probe response for that origin. Skip the dedicated origin without this value. */
  canvasProbe?: string | null;
}

async function webFetch(path: string, init?: RequestInit): Promise<Response> {
  const response = await hostFetch(path, { credentials: 'same-origin', ...init, headers: { 'x-lair-web': WEB_CONTRACT, ...(init?.headers ?? {}) } });
  if (response.status === 403 && init?.headers && 'x-lair-web-csrf' in (init.headers as Record<string, string>)) {
    throw new WebUiError(t('web.files.mutationRejected'));
  }
  return response;
}

/** Fetch a fresh CSRF token for each mutation and use it once. Never retry writes automatically, even on 403 or unknown outcomes. */
async function mutateFetch(path: string, init: RequestInit): Promise<Response> {
  const csrf = await fetchFreshCsrf();
  return webFetch(path, { ...init, headers: { ...(init.headers ?? {}), 'x-lair-web-csrf': csrf } });
}

/** HTTP /lair/web/upload follows the remote upload contract. */
export async function uploadBrowserFile(file: File, sessionId: string, deps: WebFileBridgeDeps, requestId?: string, onSent?: (sent: number) => void): Promise<string> {
  // Reuse the key when retrying the same File so the server returns any committed upload without duplicating it.
  let clientKey = attachKeys.get(file);
  if (!clientKey) attachKeys.set(file, clientKey = crypto.randomUUID());
  const startBody: Record<string, unknown> = { sessionId, name: file.name, size: file.size, clientKey };
  if (requestId) startBody.requestId = requestId;
  const attachmentId = (await uploadChunks(file, startBody, hasString('attachmentId'), t('web.files.commitAttachFailed'), false, onSent)).attachmentId;
  // Clear the key after attachment so deliberately attaching the same file again creates a new attachment.
  attachKeys.delete(file);
  return attachmentId;
}

const attachKeys = new WeakMap<File, string>();

/** Upload a terminal copy (purpose 'terminal') outside a conversation and return the path confirmed by the host. */
export async function uploadTerminalCopy(file: File): Promise<string> {
  return (await uploadChunks(file, { purpose: 'terminal', name: file.name, size: file.size }, hasString('path'), t('web.files.commitCopyFailed'))).path;
}

/** Upload one project source (purpose 'source') outside a conversation and return the list after the host adds the copy. */
export async function uploadSourceFile(projectId: string, file: File): Promise<ProjectSourceList> {
  const isList = (value: unknown): value is ProjectSourceList => typeof value === 'object' && value !== null
    && typeof (value as { projectId?: unknown }).projectId === 'string' && Array.isArray((value as { items?: unknown }).items);
  return uploadChunks(file, { purpose: 'source', projectId, name: file.name, size: file.size }, isList, t('web.files.commitSourceFailed'));
}

export function uploadThemePackage(file: File): Promise<ThemePackageInspectResult> {
  const isInspection = (value: unknown): value is ThemePackageInspectResult => {
    const result = value as ThemePackageInspectResult | null;
    return result?.ok === true ? typeof result.preview?.packageId === 'string'
      : result?.ok === false && typeof result.code === 'string';
  };
  return uploadChunks(file, { purpose: 'theme-package', name: 'theme.lairtheme', size: file.size }, isInspection, t('web.files.uploadUnavailable'), true);
}

const hasString = <K extends string>(key: K) => (value: unknown): value is Record<K, string> => typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>)[key] === 'string';

/** Map error.i18n from a failed response to the WebSocket call error format. Return null without a reason to convey. */
async function refusalOf(response: Response): Promise<unknown> {
  const body = await response.json().catch(() => ({}));
  if (typeof body?.error?.message !== 'string') return null;
  return localizeCallError(new WsCallError(body.error.message, typeof body.error.code === 'string' ? body.error.code : 'rejected', body.error.detail, true, isWireText(body.error.i18n) ? body.error.i18n : undefined));
}

async function uploadChunks<R>(file: File, startBody: Record<string, unknown>, valid: (value: unknown) => value is R, commitFailed: string, cleanupOnError = false, onSent?: (sent: number) => void): Promise<R> {
  const start = await mutateFetch('/lair/web/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(startBody),
  });
  if (!start.ok) throw (await refusalOf(start)) ?? new Error(t('web.files.uploadUnavailable'));
  const started = await start.json() as { uploadId: string; chunkSize?: number; received?: number };
  try {
    const chunk = Math.min(8 * 1024 * 1024, Math.max(64 * 1024, Number(started.chunkSize) || 1024 * 1024));
    // If the server returned a committed upload (received === size), skip the chunks and go straight to finalization.
    let offset = started.received === file.size ? file.size : 0;
    while (offset < file.size) {
      const slice = file.slice(offset, offset + chunk);
      const put = await mutateFetch(`/lair/web/upload/${started.uploadId}?offset=${offset}`, {
        method: 'PUT',
        body: slice,
      });
      if (!put.ok) throw new WebUiError(t('web.files.uploadInterrupted'));
      const state = await put.json() as { received: number };
      offset = state.received;
      onSent?.(offset);
    }
    const commit = await mutateFetch(`/lair/web/upload/${started.uploadId}/commit`, { method: 'POST' });
    if (!commit.ok) throw (await refusalOf(commit)) ?? new WebUiError(commitFailed);
    const result: unknown = await commit.json();
    if (!valid(result)) throw new WebUiError(t('web.files.badReply'));
    return result;
  } catch (error) {
    if (cleanupOnError) {
      await mutateFetch('/lair/web/upload/' + started.uploadId, { method: 'DELETE' }).catch(() => undefined);
    }
    throw error;
  }
}

/** Return committed conversation attachment IDs. The UI refetches the list and releases queued sends only when all IDs appear. */
export async function attachBrowserFiles(sessionId: string, files: File[], deps: WebFileBridgeDeps): Promise<AttachConfirmed | null> {
  if (!deps.connected()) throw new WebUiError(t('web.files.attachNotConnected'));
  if (!files.length) return null;
  if (files.length > ATTACHMENTS_PER_REQUEST) throw new WebUiError(t('web.files.attachCount', { max: ATTACHMENTS_PER_REQUEST }));
  if (files.some(file => file.size >= LARGE)) throw new WebUiError(t('web.files.attachTooLarge'));
  // Show named placeholders immediately and advance progress per chunk. Upload sequentially and attach each file as it finishes.
  uploadBegin(sessionId, files);
  const attachmentIds: string[] = [];
  for (const [index, file] of files.entries()) {
    attachmentIds.push(await uploadBrowserFile(file, sessionId, deps, undefined, sent => uploadProgress(sessionId, index, sent)));
    uploadDone(sessionId, index);
  }
  return { attachmentIds };
}

/** Read one clipboard image as a File for pasteBrowserImage and pastes in stageBrowserFiles. */
export async function clipboardImageFile(): Promise<File> {
  const items = await navigator.clipboard.read().catch(() => null);
  if (!items) throw new WebUiError(t('web.files.clipboardDenied'));
  for (const item of items) {
    const type = item.types.find(candidate => candidate === 'image/png' || candidate === 'image/jpeg');
    if (!type) continue;
    const blob = await item.getType(type);
    const ext = type === 'image/png' ? 'png' : 'jpg';
    return new File([blob], `clipboard-${Date.now()}.${ext}`, { type });
  }
  throw new WebUiError(t('web.files.clipboardNoImage'));
}

export async function pasteBrowserImage(sessionId: string, deps: WebFileBridgeDeps): Promise<AttachConfirmed | null> {
  return attachBrowserFiles(sessionId, [await clipboardImageFile()], deps);
}

/**
 * Stage files for multiple conversations. Upload each as a terminal copy outside any conversation, then call multi-stage-add.
 * Use the same batch count and size limits as attachBrowserFiles. Return null for an empty selection (picker canceled).
 */
export async function stageBrowserFiles(stageId: string, files: File[], deps: WebFileBridgeDeps): Promise<StagedFile[] | null> {
  if (!deps.connected()) throw new WebUiError(t('web.files.attachNotConnected'));
  if (!files.length) return null;
  if (files.length > ATTACHMENTS_PER_REQUEST) throw new WebUiError(t('web.files.attachCount', { max: ATTACHMENTS_PER_REQUEST }));
  if (files.some(file => file.size >= LARGE)) throw new WebUiError(t('web.files.attachTooLarge'));
  const paths: string[] = [];
  for (const file of files) paths.push(await uploadTerminalCopy(file));
  return deps.call('lair:request', [{ kind: 'multi-stage-add', stageId, paths }], { mutate: true }) as Promise<StagedFile[]>;
}

export async function browseHost(purpose: HostPickPurpose, path: string | undefined, deps: WebFileBridgeDeps): Promise<unknown> {
  return deps.call('remote:browse', [{ purpose, ...(path ? { path } : {}) }], { mutate: false });
}

export async function pickHost(path: string, purpose: HostPickPurpose, deps: WebFileBridgeDeps): Promise<unknown> {
  return deps.call('remote:pick', [{ path, purpose }], { mutate: true });
}

export async function fileMediaUrl(target: FileTarget, deps: WebFileBridgeDeps): Promise<string | null> {
  const value = await deps.call('lair:file-media', [target], { mutate: false }).catch(() => null) as { media?: unknown } | null;
  if (typeof value?.media !== 'string') return null;
  return fileTargetQuery(target);
}

export async function fileThumbnailUrl(target: FileTarget, deps: WebFileBridgeDeps): Promise<string | null> {
  // Rethrow transient disconnects and timeouts to prevent caching. Return null only when the host refuses the image.
  const data = await deps.call('lair:file-thumbnail', [target], { mutate: false }).catch(error => {
    if (error instanceof WsCallError && (error.code === 'disconnected' || error.code === 'timeout')) throw error;
    return null;
  });
  if (typeof data === 'string' && data.startsWith('data:')) return data;
  if (data && typeof data === 'object') return fileTargetQuery(target);
  return null;
}

export async function previewFileWeb(target: FileTarget, deps: WebFileBridgeDeps): Promise<FilePreview> {
  const preview = await deps.call('lair:preview-file', [target], { mutate: false, long: true }) as FilePreview & { remoteImage?: boolean };
  if (preview?.kind === 'image' && preview.remoteImage) {
    const { remoteImage: _r, ...rest } = preview;
    return { ...rest, dataUrl: fileTargetQuery(target) };
  }
  return preview;
}

export async function fileAudioBytes(url: string, deps: WebFileBridgeDeps): Promise<Uint8Array | null> {
  const match = /^\/lair\/web\/file\?t=([^&]+)/.exec(url);
  if (!match) return null;
  const response = await webFetch(`/lair/web/file?t=${match[1]}`);
  if (!response.ok) return null;
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > 64 * 1024 * 1024) return null;
  return new Uint8Array(buffer);
}

export async function fileCanvasWeb(target: FileTarget, deps: WebFileBridgeDeps): Promise<string | null> {
  const made = await deps.call('lair:file-canvas', [target], { mutate: false }).catch(() => null);
  if (typeof made === 'string') {
    if (made.startsWith('/lair/web/grant/')) return made;
    const tokenMatch = /^lair-canvas:\/\/([^/]+)\/(.+)$/.exec(made);
    if (tokenMatch) return `/lair/web/grant/${encodeURIComponent(tokenMatch[1])}/${tokenMatch[2]}`;
    return null;
  }
  if (!made || typeof made !== 'object') return null;
  const rawGrant = (made as { grant?: unknown; canvasId?: unknown }).grant ?? (made as { canvasId?: unknown }).canvasId;
  // The remote gateway returns grants as { grantId, expiresAt }.
  const grantId = rawGrant && typeof rawGrant === 'object' ? (rawGrant as { grantId?: unknown }).grantId : undefined;
  const grant = typeof grantId === 'string' && grantId ? grantId : rawGrant;
  const entry = (made as { entry?: unknown; path?: unknown }).entry ?? (made as { path?: unknown }).path;
  if (typeof grant !== 'string' || typeof entry !== 'string') return null;
  const segments = entry.split('/').map(part => encodeURIComponent(part)).join('/');
  const path = `/lair/web/grant/${encodeURIComponent(grant)}/${segments}`;
  const url = deps.canvasOrigin && deps.canvasProbe && await canvasOriginReachable(deps.canvasOrigin, deps.canvasProbe) ? `${deps.canvasOrigin}${path}` : path;
  const canvasId = (made as { canvasId?: unknown }).canvasId;
  if (typeof canvasId === 'string') rememberCanvas(url, canvasId);
  return url;
}

/**
 * Check that the dedicated canvas origin reaches this gateway in case the Tailscale HTTPS port is unavailable or occupied.
 * Send no grant ID, filename or cookies. Require the probe to match the session value and cache for only 60s in case port ownership changes.
 */
const CANVAS_PROBE_KEEP_MS = 60_000;
let canvasProbe: { key: string; at: number; result: Promise<boolean> } | null = null;

function canvasOriginReachable(origin: string, expected: string): Promise<boolean> {
  const key = `${origin} ${expected}`;
  const now = Date.now();
  if (canvasProbe?.key !== key || now - canvasProbe.at > CANVAS_PROBE_KEEP_MS) {
    const result = fetch(`${origin}${WEB_CANVAS_PING_PATH}`, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(4000) })
      .then(async response => response.ok && (await response.text()) === expected)
      .catch(() => false);
    canvasProbe = { key, at: now, result };
  }
  return canvasProbe.result;
}

/** Map a canvas URL to canvasId for the button that enables internet access via canvas-internet on the host. */
const canvasIds = new Map<string, string>();

function rememberCanvas(url: string, canvasId: string): void {
  canvasIds.delete(url);
  canvasIds.set(url, canvasId);
  while (canvasIds.size > 64) {
    const oldest = canvasIds.keys().next().value;
    if (oldest === undefined) break;
    canvasIds.delete(oldest);
  }
}

export async function setCanvasInternetWeb(url: string, on: boolean, deps: WebFileBridgeDeps): Promise<boolean> {
  const canvasId = canvasIds.get(url);
  if (!canvasId || typeof on !== 'boolean') return false;
  try {
    return await deps.call('lair:canvas-internet', [canvasId, on], { mutate: true }) === true;
  } catch {
    return false;
  }
}

export async function downloadViaHost(call: WebFileBridgeDeps['call'], channel: WebFileChannel, args: unknown[], fallbackName: string): Promise<{ path: string; size: number; sha256: string } | null> {
  const made = await call(channel, args, { mutate: false, long: true }) as { downloadId?: string; name?: string; size?: number } | null;
  if (!made?.downloadId) throw new WebUiError(t('web.files.downloadFailed'));
  const name = typeof made.name === 'string' && made.name ? made.name : fallbackName;
  triggerBrowserDownload(`/lair/web/download/${encodeURIComponent(made.downloadId)}`, name);
  return { path: name, size: Number(made.size) || 0, sha256: '' };
}

/** Fetch result card metadata via remote:file-info. Return null on failure. */
export async function fileInfoWeb(target: FileTarget, deps: WebFileBridgeDeps): Promise<FileInfo | null> {
  return await deps.call('remote:file-info', [target], { mutate: false }).catch(() => null) as FileInfo | null;
}

export async function downloadFileTarget(target: FileTarget, deps: WebFileBridgeDeps): Promise<{ path: string; size: number; sha256: string } | null> {
  const info = await deps.call('remote:file-info', [target], { mutate: false }) as FileInfo;
  if (!info?.name) throw new WebUiError(t('web.files.saveInfoFailed'));
  triggerBrowserDownload(fileTargetQuery(target), info.name);
  return { path: info.name, size: info.size, sha256: '' };
}

export async function cancelBrowserUpload(uploadId: string, deps: WebFileBridgeDeps): Promise<void> {
  await mutateFetch(`/lair/web/upload/${uploadId}`, { method: 'DELETE' });
}
