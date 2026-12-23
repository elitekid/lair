import { transferFileName } from '../../backend/transfer/schema';
import { pickNewFile } from '../file-output';
/** Register lair:theme-read and lair:theme-request and broadcast lair:theme-custom. Store device-specific themes under themes/ in the data directory. */
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, dialog, type IpcMainInvokeEvent } from 'electron';
import { createThemeAssets, type ThemePeekResult } from '../../host/theme-assets';
import { buildThemeApply } from '../../logic/theme-apply';
import { t } from '../../shared/i18n/settings';
import type { ThemeExportFailure } from '../../shared/requests/transfer';
import type { ThemePackageFailure, ThemePackageImportResult } from '../../shared/theme-catalog';
import { isFontId, isThemeId, themeToken } from '../../logic/theme-values';
import { THEME_ASSET_KINDS, THEME_LIMITS, THEME_PACKAGE, THEME_VIDEO_TYPES, type ThemeApplyList, type ThemeAssetKind, type ThemeFontAsset, type ThemeIconsRequest, type ThemeRequest, type ThemeResult, type ThemeSnapshot, type ThemeViewer } from '../../shared/theme-catalog';
import type { IpcRegister } from '../ipc-register';
import type { ConnectionRegistry } from '../targets/connection-registry';
import type { Send } from '../targets/send';
import type { WindowRegistry } from '../targets/window-registry';
import { checkFontLoads } from './font-check';
import { importFont } from './font-import';
import { importIcons, warmIconChecks } from './icon-import';
import { measureThemeImage, processThemeImage } from './image';
import { createThemeTransfer } from './transfer';
import { createThemePackage, themeExportErrorCode } from './package';
import { remotePeek, remoteRelease, type RemoteCall } from './remote-assets';
import { createThemeRemoteView } from './remote-view';
import { createThemePackageActions, insideSessionFolders } from './package-actions';
import { createThemeStore, type ThemeRequestPrepare } from './store';
import { renderVideoPoster } from './image-render';
import { prepareThemeVideo, sweepVideoStaging, type PreparedThemeVideo, type ThemeVideoSource } from './video';

export interface ThemeCustomDeps {
  dataDirectory: string;
  /** Broadcast per target. Local windows get the local snapshot and connected windows also get their host's themes. */
  send: Pick<Send, 'toTarget'>;
  /** On successful save, tell remote web clients to reload without sending a snapshot. */
  onRemoteChange?: () => void;
  autoName: (index: number) => string;
  /** Read the full backend state only to locate the uploading conversation's working directory. */
  workFolder: (sessionId: string, turnId?: string) => Promise<unknown>;
  /** Test directory containment after resolving symlinks. */
  insideFolder: (path: string, folder: string) => boolean;
  /** Sender target ('local' for this computer) and windows by target. Connected windows use only their host's asset IDs. */
  registry: Pick<WindowRegistry, 'fromSender' | 'entry' | 'pages'>;
  /** Host connection, name and status for the connected window's host theme list. */
  connections: Pick<ConnectionRegistry, 'get' | 'host' | 'state'>;
  log: (line: string) => void;
  /** Defer icon validation warmup until first paint or 10 seconds, whichever comes first. Run once unless quitting. */
  afterFirstPaint: (run: () => void) => void;
}

/** Variables for new windows before first paint. Read the store once, then use the cache updated on broadcasts. */
export interface ThemeWindowApply {
  /** Read active theme variables after ready. Return null for defaults or read failures. Use host variables when targetId is viewing a host theme. */
  current(targetId?: string): ThemeApplyList | null;
  sceneSelection(targetId: string): { active: string | null; source: 'local' | 'host' };
  ready(): Promise<void>;
}

type AssetRequest = Extract<ThemeRequest, { op: 'background' | 'target-background' }>;
const carriesPatch = (request: ThemeRequest): request is AssetRequest => request.op === 'background' || request.op === 'target-background';

type Resolved = { request: ThemeRequest; assetIds: string[]; /** For 'set' only, track asset IDs per key to delete only those used by applied keys. */ keyIds?: Map<string, string[]>; video?: PreparedThemeVideo };
type PrepareVideo = (source: ThemeVideoSource) => ReturnType<typeof prepareThemeVideo>;
const ASSET_KINDS: ReadonlySet<string> = new Set(THEME_ASSET_KINDS);
type Peek = (assetId: unknown, kind: ThemeAssetKind) => ThemePeekResult | Promise<ThemePeekResult>;

/**
 * Resolve 'set' font values {file: temporary asset ID, license, source?, notice?: temporary asset ID} into fontAssets (asset ID to bytes).
 * Skip stored 16-character font IDs. Report keys with expired IDs in preRejected and continue with other keys. The store validates value shapes.
 * Pass each font and notice pair separately, staging it under a combined font and notice ID when a notice exists.
 * The store knows which entries passed validation and can detect conflicting notices for the same font across entries and keys.
 * Include rejected keys in keyIds so shared IDs survive cleanup and callers can retry with corrected values.
 */
const withoutHeld = (request: Extract<ThemeRequest, { op: 'set' }>): Extract<ThemeRequest, { op: 'set' }> => { const { preRejected: _outside, ...bare } = request; return bare; };

async function resolveFonts(request: Extract<ThemeRequest, { op: 'set' }>, peek: Peek): Promise<Resolved | ThemeResult> {
  const values = request.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { request: withoutHeld(request), assetIds: [] };
  const fontAssets: Record<string, ThemeFontAsset> = { ...request.fontAssets };
  const keyIds = new Map<string, string[]>();
  const { preRejected: heldByScreen, ...bare } = request;
  const preRejected: NonNullable<Extract<ThemeRequest, { op: 'set' }>['preRejected']> = [];
  const kept: Record<string, unknown> = { ...values };
  const peeked = new Map<string, Promise<ThemePeekResult>>();
  const peekOnce = (id: string, kind: ThemeAssetKind): Promise<ThemePeekResult> => {
    const key = `${kind}:${id}`;
    let found = peeked.get(key);
    if (!found) { found = Promise.resolve(peek(id, kind)); peeked.set(key, found); }
    return found;
  };
  // Skip keys rejected by the UI but retain their assets for resubmission after corrections.
  const held = new Set(Array.isArray(heldByScreen) ? heldByScreen.filter(item => item?.code === 'font-missing' || item?.code === 'font-unchecked').map(item => item.key) : []);
  for (const [key, value] of Object.entries(values)) {
    if (themeToken(key)?.kind !== 'font' || !Array.isArray(value)) { if (held.has(key)) delete kept[key]; continue; }
    // Record all references first so an early failure cannot expose later shared fonts or notices to cleanup by successful keys.
    const refs = new Set<string>();
    for (const entry of value) {
      const item = entry as { file?: unknown; notice?: unknown } | null;
      if (typeof item?.file === 'string' && !isFontId(item.file) && !Object.hasOwn(request.fontAssets ?? {}, item.file)) { refs.add(item.file); if (typeof item.notice === 'string') refs.add(item.notice); }
    }
    if (refs.size) keyIds.set(key, [...refs]);
    if (held.has(key)) { delete kept[key]; continue; }
    // The store rejects oversized lists as a whole. Skip fetching and storing bytes after recording references.
    if (value.length > THEME_LIMITS.fontListMax) continue;
    const local = new Map<string, ThemeFontAsset>();
    const list: unknown[] = [];
    let failure: 'font-missing' | 'bad-license' | null = null;
    for (const entry of value) {
      const file = (entry as { file?: unknown } | null)?.file;
      if (typeof file !== 'string' || isFontId(file) || Object.hasOwn(request.fontAssets ?? {}, file)) { list.push(entry); continue; }
      const noticeId = (entry as { notice?: unknown }).notice;
      if (noticeId !== undefined && typeof noticeId !== 'string') { failure = 'bad-license'; break; }
      const font = await peekOnce(file, 'font');
      // If the download timed out, stop processing all keys and release the save queue.
      if (!font.ok && font.code === 'timed-out') return { ok: false, code: 'timed-out' };
      // On host-unreachable, skip only the affected font key and save the others, including colors.
      if (!font.ok) { failure = 'font-missing'; break; }
      let notice: Uint8Array | null = null;
      if (noticeId !== undefined) {
        const found = await peekOnce(noticeId, 'notice');
        if (!found.ok && found.code === 'timed-out') return { ok: false, code: 'timed-out' };
        if (!found.ok) { failure = 'font-missing'; break; }
        notice = found.bytes;
      }
      // Distinct staging names prevent notices from overwriting each other. The store checks for conflicts across entries and keys.
      const stage = noticeId === undefined ? file : `${file}+${noticeId}`;
      if (!local.has(stage)) local.set(stage, { bytes: font.bytes, ...(notice ? { notice } : {}) });
      list.push(stage === file ? entry : { ...(entry as object), file: stage });
    }
    if (failure) { preRejected.push({ key, code: failure }); delete kept[key]; continue; }
    kept[key] = list;
    for (const [stage, asset] of local) fontAssets[stage] = asset;
  }
  if (!keyIds.size && !preRejected.length && !held.size) return { request: bare, assetIds: [] };
  return { request: { ...bare, values: kept, fontAssets, ...(preRejected.length ? { preRejected } : {}) }, assetIds: [...new Set([...keyIds.values()].flat())], keyIds };
}

/**
 * Resolve assetId to image bytes. Return asset-expired for missing or expired IDs and bad-request for mismatched types or simultaneous image and assetId.
 * For 'icons', resolve assetId to data and noticeAssetId to notice. Delete all resolved IDs on success.
 * For background media 'video', prepare a temporary file and first frame separately as video to keep bytes out of the request.
 */
async function resolveAsset(request: ThemeRequest, peek: Peek, prepareVideo: PrepareVideo): Promise<Resolved | ThemeResult> {
  if (!request || typeof request !== 'object') return { request, assetIds: [] };
  if (request.op === 'background' && request.media !== undefined) {
    // Reject invalid combinations before generating a frame. The store validates the shape again.
    if (request.assetId === undefined) return { request, assetIds: [] };
    const { assetId, ...rest } = request;
    if (typeof assetId !== 'string' || rest.media !== 'video' || rest.scope !== 'window' || rest.remove !== undefined
      || [rest.image, rest.fit, rest.position, rest.blur].some(value => value !== undefined)) return { ok: false, code: 'bad-request' };
    const asset = await peek(assetId, 'video');
    if (!asset.ok) return { ok: false, code: asset.code };
    const made = await prepareVideo({ bytes: asset.bytes, name: asset.name ?? '' });
    if (!made.ok) return { ok: false, code: made.code === 'not-found' ? 'internal' : made.code };
    return { request: rest, assetIds: [assetId], video: made.video };
  }
  if (request.op === 'icons') {
    const { assetId, noticeAssetId, ...rest } = request;
    const assetIds: string[] = [];
    let next: ThemeIconsRequest = rest;
    if (assetId !== undefined) {
      if (typeof assetId !== 'string' || rest.data !== undefined) return { ok: false, code: 'bad-request' };
      const asset = await peek(assetId, 'icons');
      if (!asset.ok) return { ok: false, code: asset.code };
      next = { ...next, data: asset.bytes };
      assetIds.push(assetId);
    }
    if (noticeAssetId !== undefined) {
      if (typeof noticeAssetId !== 'string' || rest.notice !== undefined) return { ok: false, code: 'bad-request' };
      const asset = await peek(noticeAssetId, 'notice');
      if (!asset.ok) return { ok: false, code: asset.code };
      next = { ...next, notice: asset.bytes };
      assetIds.push(noticeAssetId);
    }
    return { request: next, assetIds };
  }
  if (request.op === 'set') return await resolveFonts(request, peek);
  if (request.op === 'scene' && request.assetId !== undefined) {
    const { assetId, ...rest } = request;
    if (typeof assetId !== 'string' || rest.data !== undefined) return { ok: false, code: 'bad-request' };
    const asset = await peek(assetId, 'scene');
    if (!asset.ok) return { ok: false, code: asset.code };
    return { request: { ...rest, data: asset.bytes }, assetIds: [assetId] };
  }
  if (!carriesPatch(request) || request.assetId === undefined) return { request, assetIds: [] };
  const { assetId, ...rest } = request;
  if (typeof assetId !== 'string' || rest.image !== undefined) return { ok: false, code: 'bad-request' };
  const asset = await peek(assetId, 'image');
  if (!asset.ok) return { ok: false, code: asset.code };
  return { request: { ...rest, image: asset.bytes }, assetIds: [assetId] };
}

/**
 * Local windows and web requests share asset resolution and cleanup. On success, pass only assets used by applied keys to release.
 * Keep rejected font keys' assets until expiry so callers can retry with corrected values.
 */
async function resolveAndSettle(raw: ThemeRequest, peek: Peek, release: (ids: string[]) => void, prepareVideo: PrepareVideo): Promise<Awaited<ReturnType<ThemeRequestPrepare>>> {
  const resolved = await resolveAsset(raw, peek, prepareVideo);
  if ('ok' in resolved) return resolved;
  const { assetIds, keyIds, video } = resolved;
  if (!assetIds.length) return { request: resolved.request };
  return { request: resolved.request, ...(video ? { video } : {}), done: (result: ThemeResult) => {
    const applied = new Set(result.applied ?? []);
    // Preserve shared notice and font IDs still referenced by rejected keys.
    const kept = new Set(keyIds ? [...keyIds].filter(([key]) => !applied.has(key)).flatMap(([, list]) => list) : []);
    release((keyIds ? [...keyIds].filter(([key]) => applied.has(key)).flatMap(([, list]) => list) : assetIds).filter(id => !kept.has(id)));
  } };
}
const sessionOf = (raw: ThemeRequest): string | undefined => (raw && typeof raw === 'object' && typeof raw.sessionId === 'string' ? raw.sessionId : undefined);

export function createThemeCustom(deps: ThemeCustomDeps) {
  const assets = createThemeAssets({ now: () => Date.now(), newId: () => randomBytes(12).toString('hex') });
  const videoStaging = join(deps.dataDirectory, 'theme-video-staging');
  const prepareVideo: PrepareVideo = source => prepareThemeVideo(source, { staging: videoStaging, render: renderVideoPoster });
  let latest: ThemeApplyList | null = null;
  let latestSnapshot: ThemeSnapshot | null = null;
  const remember = (snapshot: ThemeSnapshot): void => { latestSnapshot = snapshot; latest = snapshot.current ? buildThemeApply(snapshot.current) : null; };
  const connectionOf = (hostId: string) => deps.connections.get(hostId);
  const view = createThemeRemoteView({
    file: join(deps.dataDirectory, 'theme-remote-view.json'),
    callOf: hostId => { const connection = connectionOf(hostId); return connection ? (channel, args, options) => connection.call(channel, args, options) : null; },
    hostOf: hostId => { const host = deps.connections.host(hostId); return host ? { name: host.hostName, connected: deps.connections.state(hostId)?.phase === 'connected' } : null; },
    local: async active => active === undefined
      ? latestSnapshot ?? store.read().then(snapshot => { remember(snapshot); return snapshot; })
      : store.read({ active }),
    sendTo: (hostId, snapshot) => { deps.send.toTarget(hostId, 'lair:theme-custom', [snapshot]); },
    shownTargets: () => deps.registry.pages().map(page => page.ctx.targetId),
    log: deps.log,
  });
  /** Host ID if the sender is a connected window. */
  const remoteOf = (event: unknown): string | null => { const target = deps.registry.fromSender(event as never); return target && target.targetId !== 'local' ? target.targetId : null; };
  const store = createThemeStore({
    // Launch switch for recovery if a scene obscures the UI.
    effectsDisabled: process.argv.includes('--disable-theme-effects'),
    root: join(deps.dataDirectory, 'themes'), now: () => new Date(), newId: () => `t-${randomBytes(9).toString('hex').slice(0, 12)}`,
    process: processThemeImage, measure: measureThemeImage, importIcons, importFont: bytes => importFont(bytes, checkFontLoads), autoName: deps.autoName, onChange: snapshot => { remember(snapshot); deps.send.toTarget('local', 'lair:theme-custom', [snapshot]); view.localChanged(snapshot); deps.onRemoteChange?.(); },
  });
  const themePackage = createThemePackage({
    dataRoot: deps.dataDirectory,
    appVersion: app.getVersion(),
    copyThemeForExport: store.copyThemeForExport,
    importTheme: store.importTheme,
    importThemes: store.importThemes,
    process: processThemeImage,
    loads: checkFontLoads,
    renderVideo: renderVideoPoster,
  });
  const packageWindow = (event: IpcMainInvokeEvent) => {
    const page = deps.registry.fromSender(event);
    return page ? deps.registry.entry(page)?.window : undefined;
  };
  const filters = () => [{ name: t('settings.themePackage.fileType'), extensions: ['lairtheme'] }];

  const packageActions = createThemePackageActions({
    ...themePackage, dataDirectory: deps.dataDirectory, read: () => store.read(),
    workFolder: deps.workFolder, insideFolder: deps.insideFolder,
  });
  const transfer = createThemeTransfer({ root: deps.dataDirectory, read: () => store.read(),
    exportTheme: themePackage.exportTheme, inspectPackage: themePackage.inspectPackage,
    commitImports: themePackage.commitImports, discardImport: themePackage.discardImport,
  });

  // Read once when creating the first window. On failure, use the default appearance and leave files intact.
  let warm: Promise<void> | null = null;
  // Clear warm on failure so the next window retries.
  const ready = (): Promise<void> => (warm ??= Promise.all([store.read().then(remember), view.ready()]).then(() => undefined, () => { warm = null; }));
  const apply: ThemeWindowApply = {
    current: targetId => {
      const selected = targetId && targetId !== 'local' ? view.windowApply(targetId) : undefined;
      return selected === undefined ? latest : selected;
    },
    sceneSelection: targetId => view.selection(targetId) ?? { active: latest?.themeId ?? null, source: 'local' },
    ready,
  };
  // Resolve and delete assets in the store's serial queue. If concurrent requests share an assetId and the first succeeds, the second gets asset-expired.
  // Delete single-use assets on success. On failure retain them until expiry for retries with corrected values.
  const localRequest = (event: unknown, request: ThemeRequest, hostId: string | null): Promise<ThemeResult> => store.request(request, async raw => {
    const target = deps.registry.fromSender(event as never);
    // Resolve connected windows' asset IDs only on their host. Report a connection error if disconnected.
    const remote = target !== null && target.targetId !== 'local';
    const connection = remote ? connectionOf(target.targetId) : null;
    // Both local and remote stores require the request's sessionId to match the conversation that staged the asset.
    const session = sessionOf(raw);
    const callHost: RemoteCall | null = connection ? (channel, args, options) => connection.call(channel, args, options) : null;
    // Use the store's deadline. If it expires during a remote chunk transfer, stop and release the queue with timed-out.
    const deadline = raw && typeof raw === 'object' && typeof raw.deadline === 'number' && Number.isFinite(raw.deadline) ? raw.deadline : undefined;
    const peek: Peek = !remote ? (id, kind) => assets.peek(id, kind, session) : callHost ? remotePeek(callHost, session, deadline) : () => ({ ok: false, code: 'host-unreachable' });
    // Release consumed host assets via the read channel to free quota. The host expires them after 10 minutes if release fails.
    const release = (ids: string[]): void => {
      if (remote) { if (callHost && ids.length) void remoteRelease(callHost, ids, session); return; }
      for (const id of ids) assets.release(id, session);
    };
    return resolveAndSettle(raw, peek, release, prepareVideo);
  }, hostId ? { viewer: view.localViewer(hostId) ?? { active: latest?.themeId ?? null } } : undefined);
  return {
    registerIpc(ipc: { handle: IpcRegister['handle'] }): void {
      // Warm up native code pages after first paint to avoid disk stalls on the first icon check or during startup.
      deps.afterFirstPaint(warmIconChecks);
      // Optional { active: theme ID } uses the store's viewer read for a one-off snapshot without saving or broadcasting. Ignore malformed arguments.
      // Merge local and host themes for connected windows. Read host theme IDs on the host with that theme selected.
      ipc.handle('lair:theme-read', async (event, viewer?: unknown) => {
        const active = (viewer as { active?: unknown } | null | undefined)?.active;
        const hostId = remoteOf(event);
        if (hostId && !isThemeId(active)) return view.read(hostId);
        if (hostId && isThemeId(active)) { const hosted = await view.readAs(hostId, active); if (hosted) return hosted; }
        return store.read(isThemeId(active) ? { active } : undefined);
      });
      // The host view handles host theme activation and writes first. Route remaining requests to the local store.
      ipc.handle('lair:theme-request', async (event, request: ThemeRequest) => {
        const hostId = remoteOf(event);
        const selectionEpoch = hostId ? view.selectionEpoch(hostId) : 0;
        const routed = hostId ? await view.request(hostId, request) : null;
        if (routed) return routed;
        const result = await localRequest(event, request, hostId);
        return hostId ? view.localDone(hostId, result, selectionEpoch) : result;
      });
      void themePackage.sweepExpiredStaging().catch(() => undefined);
      void sweepVideoStaging(videoStaging);

      // Pick new background videos in a local window. The main process opens the file and keeps its bytes out of the renderer.
      ipc.handle('lair:theme-video-pick', async (event): Promise<ThemeResult> => {
        const owner = packageWindow(event);
        if (!owner || owner.isDestroyed() || remoteOf(event)) return { ok: false, code: 'unavailable' };
        const sender = event.sender;
        try {
          // Apply only to the theme active when the picker opened.
          const { active } = await store.read();
          const selected = await dialog.showOpenDialog(owner, {
            properties: ['openFile'],
            filters: [{ name: 'MP4 · WebM', extensions: Object.keys(THEME_VIDEO_TYPES) }],
          });
          const path = selected.filePaths[0];
          if (selected.canceled || !path) return { ok: false, code: 'cancelled' };
          if (sender.isDestroyed()) return { ok: false, code: 'unavailable' };
          const made = await prepareVideo({ path });
          if (!made.ok) return { ok: false, code: made.code === 'not-found' ? 'internal' : made.code };
          if (sender.isDestroyed()) { await made.video.discard(); return { ok: false, code: 'unavailable' }; }
          return await store.request({ op: 'background', scope: 'window', media: 'video' }, async request => ({ request, video: made.video, expectActive: active }));
        } catch {
          return { ok: false, code: 'internal' };
        }
      });

      ipc.handle('lair:theme-export-file', async (event, themeId: unknown, source?: unknown): Promise<{ ok: true } | ThemeExportFailure> => {
        if (!isThemeId(themeId)) return { ok: false, code: 'unknown-theme' };
        const hostId = source === 'host' ? remoteOf(event) : null;
        const connection = hostId ? connectionOf(hostId) : null;
        const owner = packageWindow(event);
        if (!owner || owner.isDestroyed() || (hostId && !connection)) return { ok: false, code: 'unavailable' };
        const sender = event.sender;
        const abort = new AbortController();
        const onDestroyed = () => abort.abort();
        sender.once('destroyed', onDestroyed);
        let packageId: string | undefined;
        try {
          let filename: string;
          if (connection) {
            const candidates = await connection.call('remote:theme-transfer', [{ kind: 'candidates' }], { mutate: false }) as { id: string; title: string }[];
            const entry = candidates.find(candidate => candidate.id === themeId);
            if (!entry) return { ok: false, code: 'unknown-theme' };
            filename = transferFileName(entry.title + '.lairtheme');
          } else {
            const file = await packageActions.filename(themeId);
            if (!file.ok) return file;
            filename = file.name;
          }
          const stillOpen = () => {
            if (owner.isDestroyed() || abort.signal.aborted) throw new Error('window-closed');
          };
          stillOpen();
          const picked = await pickNewFile(owner, {
            title: t('settings.themePackage.export'), defaultPath: filename, filters: filters(),
          }, stillOpen);
          if (!picked) return { ok: false, code: 'cancelled' };
          if (!connection) return await themePackage.exportTheme(themeId, picked.path, { target: picked.target });
          const id = packageId = randomUUID();
          const made = await connection.call('remote:theme-transfer', [{ kind: 'export-file', packageId: id, ids: [themeId] }],
            { mutate: true, long: true }) as ({ ok: true; bytes: number } | ThemeExportFailure);
          if (!made.ok) return made;
          stillOpen();
          await connection.receiveTo((range, ifRange) => connection.fetchFile({ transferPackage: id }, range, ifRange, abort.signal),
            picked.path, picked.target, abort.signal, undefined, { bytes: made.bytes, max: THEME_PACKAGE.inputBytes });
          return { ok: true };
        } catch (error) {
          return { ok: false, code: themeExportErrorCode(error) };
        } finally {
          sender.removeListener('destroyed', onDestroyed);
          if (connection && packageId) await connection.call('remote:theme-transfer', [{ kind: 'discard', packageId, side: 'out' }],
            { mutate: true }).catch(() => undefined);
        }
      });

      const watchingImportOwners = new WeakSet<IpcMainInvokeEvent['sender']>();
      ipc.handle('lair:theme-import-file-inspect', async (event): ReturnType<typeof themePackage.inspectPackage> => {
        const owner = packageWindow(event);
        if (!owner || owner.isDestroyed()) return { ok: false, code: 'unavailable' };
        const sender = event.sender;
        const ownerId = sender.id;
        if (!watchingImportOwners.has(sender)) {
          watchingImportOwners.add(sender);
          sender.once('destroyed', () => {
            watchingImportOwners.delete(sender);
            void themePackage.discardOwner(ownerId).catch(() => undefined);
          });
        }
        let stagedId: string | undefined;
        try {
          const selected = await dialog.showOpenDialog(owner, {
            title: t('settings.themePackage.pick'),
            properties: ['openFile'],
            filters: filters(),
          });
          const path = selected.filePaths[0];
          if (selected.canceled || !path) return { ok: false, code: 'cancelled' };
          if (sender.isDestroyed()) return { ok: false, code: 'unavailable' };
          const result = await themePackage.inspectPackage(path, ownerId);
          if (!result.ok) return result;
          stagedId = result.preview.packageId;
          if (event.sender.isDestroyed()) {
            await themePackage.discardImport(stagedId, ownerId);
            return { ok: false, code: 'unavailable' };
          }
          return result;
        } catch {
          if (stagedId) await themePackage.discardImport(stagedId, ownerId).catch(() => undefined);
          return { ok: false, code: 'internal' };
        }
      });

      ipc.handle('lair:theme-import-file', async (event, packageId: unknown, name?: unknown): Promise<ThemePackageImportResult> => {
        if (typeof packageId !== 'string') return { ok: false, code: 'unavailable' };
        if (name !== undefined && typeof name !== 'string') return { ok: false, code: 'bad-name' };
        return themePackage.commitImport(packageId, event.sender.id, name);
      });

      ipc.handle('lair:theme-import-file-discard', async (event, packageId: unknown): Promise<{ ok: true } | ThemePackageFailure> => {
        if (typeof packageId !== 'string') return { ok: false, code: 'unavailable' };
        await themePackage.discardImport(packageId, event.sender.id);
        return { ok: true };
      });
    },
    apply,
    transfer,
    packageActions,
    /** Host themes or connectivity changed for a connected window (remote:theme-changed or connection status). */
    hostChanged: (hostId: string): void => view.hostChanged(hostId),
    /** remote-pc.ts handlers for asset chunks (remote:theme-asset-read), viewer snapshots (remote:theme-read) and web writes (remote:theme-request). */
    remote: {
      transfer,
      packageFile: packageActions.web,
      /**
       * Serve chunks of assets staged by a connected window on its host via remote:theme-asset-read.
       * A null sessionId marks a legacy call without a conversation argument. Skip the conversation check for both reads and releases.
       */
      readAsset: (assetId: unknown, assetKind: unknown, offset: unknown, sessionId?: unknown, release?: unknown) => {
        const session = sessionId === null ? null : typeof sessionId === 'string' ? sessionId : undefined;
        // When release is true, delete consumed assets only for the staging conversation. Use the read response format.
        if (release === true) { if (typeof assetId === 'string') assets.release(assetId, session); return { ok: true as const, total: 0, data: '' }; }
        return typeof assetKind === 'string' && ASSET_KINDS.has(assetKind) ? assets.read(assetId, assetKind as ThemeAssetKind, offset, session) : { ok: false as const, code: 'bad-request' as const };
      },
      readSnapshot: (viewer: ThemeViewer | null | undefined) => store.read(viewer),
      /**
       * Always use web mode to preserve the host's active theme. A null viewer uses that theme as current.
       * Resolve local temporary assets using request.sessionId and delete on success, as for local desktop windows.
       */
      request: (request: ThemeRequest, viewer: ThemeViewer | null) => store.request(request, raw => {
        const session = sessionOf(raw);
        return resolveAndSettle(raw, (id, kind) => assets.peek(id, kind, session), ids => { for (const id of ids) assets.release(id, session); }, prepareVideo);
      }, { viewer }),
    },
    /** app.theme-asset-stage accepts only the requesting conversation's working directory and the request's output directory. Deny missing conversations or directories and bind assets to the conversation. */
    stageAsset: (path: unknown, callerSessionId: string | undefined, files?: unknown, callerTurnId?: string) => assets.stage(path, async realPath =>
      callerSessionId !== undefined && insideSessionFolders(realPath, await deps.workFolder(callerSessionId, callerTurnId), deps.insideFolder),
    callerSessionId, files),
  };
}
