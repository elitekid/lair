import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { HostPickPurpose, SentFrom } from '../shared/contracts';
import { prepareLiveRestore, RestorePrepareError } from '../backend/restore';
import { readDirBounded } from '../backend/broad-scope';
import { workspaceOrProjectFolderOf } from '../host/workspace-folder';
import { createRequestGate, INTERNAL_READ_CHANNELS, type Origin, type PickPurpose } from '../host/request-gate';
import { wireRefusal, type RemoteChannel } from '../host/remote-channels/common';
import { createDownloadChannels } from '../host/remote-channels/downloads';
import { createFileChannels, HOST_BROWSE_LIMITS, PICK_PURPOSES, type RemotePicks } from '../host/remote-channels/files';
import { createNoteChannels } from '../host/remote-channels/notes';
import { createRecordsChannels } from '../host/remote-channels/records';
import { boardChanges } from '../logic/board-changes';
import type { RegistryAuthContext, RegistryDeviceLiveAuth } from '../remote/shared';
import type { IpcChannel, IpcEventChannel } from '../shared/ipc-channels';
import type { NodeTerminalHost } from './node-terminal-host';
import { wire, type WireText } from '../shared/i18n/wire';

const DOOR_INTERNAL_READ_DEVICE = '00000000-0000-4000-8000-000000000000';

function insideFolder(path: string, root: string): boolean {
  let base: string;
  try { base = realpathSync(root); } catch { return false; }
  return path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
}

export function remoteRefusal(code: string, message: string, detail?: unknown): Error {
  return Object.assign(new Error(message), { code, detail });
}


/**
 * Strip client flags for viewing files outside the workspace. The server has no opt-out, so enable this for remote requests and include the device ID.
 */
function markOutside(origin: Origin, request: unknown): unknown {
  const candidate = request as { kind?: unknown; action?: unknown; remoteOutsideOk?: boolean; byDevice?: string } | null;
  if (candidate && typeof candidate === 'object' && candidate.kind === 'source-view' && candidate.action === 'document') {
    delete candidate.remoteOutsideOk; delete candidate.byDevice;
    if (origin.kind === 'remote') { candidate.remoteOutsideOk = true; candidate.byDevice = origin.deviceId; }
  }
  return request;
}

function rejectChannel(code: string, i18n: WireText, message: string) {
  return { run: async () => { throw wireRefusal(code, i18n, message); } };
}

export interface NodeConsumerDeps {
  dataDirectory: string;
  callBackend: (request: unknown, options?: { remoteBeforePost?: () => void; remote?: true; sentFrom?: SentFrom }) => Promise<unknown>;
  terminals: () => NodeTerminalHost | null;
  getQuitting: () => boolean;
  getRemoteTransition: () => boolean;
  getBackendFailure: () => string | null | undefined;
  getRemoteDoorInstanceId: () => string;
  doorEpochState: (instanceId?: string) => {
    doorInstanceId: string;
    registryEpoch: number;
    cleanupBarrier: { cleanupId: string; staleEpoch: number } | null;
    cleanupDone: Set<string>;
    deviceAuth: Map<string, RegistryDeviceLiveAuth>;
    lastAuthRevision: number;
  } | null;
  remotePicks: RemotePicks;
  selectedWorkspace: () => string | null;
  onRemoteRestart?: (kind: 'restart' | 'restore', by: string) => void;
  /** Notify other connections of note saves and deletions, excluding the sender. Without this hook no event is sent. */
  sendAppEvent?: (channel: IpcEventChannel, args: unknown[], exceptDeviceId?: string) => void;
}

export function createNodeRequestGate(deps: NodeConsumerDeps) {
  // Log one app entry when a remote device opens a file outside the workspace.
  // The server always enables this and only logs the event.
  const outsideCall = <T extends unknown[]>(build: (...args: T) => unknown) => ({
    run: async (origin: Origin, args: unknown[]) => {
      const result = await deps.callBackend(build(...(args as T)), origin.kind === 'remote' ? { remote: true } : undefined) as { outside?: true; path?: unknown } | null;
      if (origin.kind === 'remote' && result?.outside) {
      }
      return result;
    },
  });
  const backendCall = <T extends unknown[]>(build: (...args: T) => unknown) => ({
    // Mark remote requests so the backend can reject temporary conversation IDs and maintenance requests.
    run: (origin: Origin, args: unknown[]) => deps.callBackend(build(...(args as T)), origin.kind === 'remote' ? { remote: true } : undefined),
  });

  const callRemote = (request: unknown, origin: Origin) => deps.callBackend(request, origin.kind === 'remote' ? { remote: true } : undefined);
  // Build requests here and let the shared desktop boardChanges compute notifications. Notify all but the sender on success.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const boardCalls = (builders: Record<string, (...args: any[]) => unknown>): Record<string, RemoteChannel> => Object.fromEntries(Object.entries(builders).map(([channel, build]) => [channel, {
    run: async (origin: Origin, args: unknown[]) => {
      const request = build(...args) as Record<string, unknown>;
      const result = await deps.callBackend(request, origin.kind === 'remote' ? { remote: true } : undefined);
      for (const change of boardChanges(request, result)) deps.sendAppEvent?.('lair:boards-changed', [change], origin.kind === 'remote' ? origin.deviceId : undefined);
      return result;
    },
  }]));

  const assertRemoteRegistryContext = (ctx: RegistryAuthContext, doorInstanceId?: string, options?: { channel?: string; allowInternalRead?: boolean }) => {
    if (doorInstanceId !== undefined && doorInstanceId !== deps.getRemoteDoorInstanceId()) throw wireRefusal('registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
    if (ctx.registryEpoch === -1 && ctx.deviceId === DOOR_INTERNAL_READ_DEVICE && ctx.keyHash === '') {
      if (!options?.allowInternalRead || !options.channel || !INTERNAL_READ_CHANNELS.has(options.channel)) throw wireRefusal('registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
      return;
    }
    const state = deps.doorEpochState(doorInstanceId);
    if (state?.cleanupBarrier && ctx.registryEpoch <= state.cleanupBarrier.staleEpoch) throw wireRefusal('registry-blocked', wire('wireRemote.refuse.registryChanging'), '등록부가 바뀌는 중이야. 잠시 뒤 다시 해 줘.');
    if (state && state.registryEpoch > 0 && ctx.registryEpoch !== state.registryEpoch) throw wireRefusal('registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
    const live = state?.deviceAuth.get(ctx.deviceId);
    if (live) {
      if (live.revokedAt || live.registryEpoch !== ctx.registryEpoch || live.keyHash !== ctx.keyHash || live.permission !== ctx.permission) {
        throw wireRefusal('not-registered', wire('wireRemote.refuse.deviceCredentialChanged'), '기기 자격이 바뀌었어. 다시 등록해 줘.');
      }
      if (live.webCredential && Date.parse(live.webCredential.expiresAt) <= Date.now()) throw wireRefusal('device-expired', wire('wireRemote.refuse.webCredentialExpired'), '브라우저 자격이 만료됐어.');
    }
  };

  const picked = (origin: Origin, path: string, purpose: PickPurpose): boolean => {
    if (origin.kind !== 'remote') return false;
    let real: string;
    try { real = realpathSync(path); } catch { return false; }
    try { assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId); } catch { return false; }
    return (deps.remotePicks.get(origin.deviceId) ?? []).some(item => item.expiresAt > Date.now() && item.path === real && real === path
      && item.registryEpoch === origin.ctx.registryEpoch && item.keyHash === origin.ctx.keyHash
      && (item.purpose === purpose || (purpose === 'project' && (item.purpose === 'new-chat' || item.purpose === 'relocate'))));
  };

  const workspaceOrProjectFolder = workspaceOrProjectFolderOf({ callBackend: deps.callBackend, insideFolder, dataDirectory: deps.dataDirectory });

  const remoteChannels: Record<string, { run: (origin: Origin, args: unknown[]) => Promise<unknown> }> = {
    'lair:save-draft': backendCall((sessionId, text, revision) => ({ kind: 'save-draft', sessionId, text, expectedRevision: revision })),
    // After a successful note save or deletion, notify every connection except the sender.
    'lair:notes-list': backendCall(() => ({ kind: 'notes-list' })),
    'lair:note-read': backendCall(id => ({ kind: 'note-read', id })),
    'lair:notes-search': backendCall(query => ({ kind: 'notes-search', query })),
    ...createNoteChannels({ callRemote,
      publish: (origin, change) => deps.sendAppEvent?.('lair:notes-changed', [change], origin.kind === 'remote' ? origin.deviceId : undefined) }),
    // Capture board requests match src/desktop/board.ts. boardChanges builds notifications.
    // The remote gateway finalizes image uploads (purpose 'board') via lair:request, which also sends the notification.
    'lair:boards-list': backendCall(language => ({ kind: 'boards-list', ...(language === undefined ? {} : { language }) })),
    'lair:board-read': backendCall(boardId => ({ kind: 'board-read', boardId })),
    ...boardCalls({
      'lair:board-create': (name, language) => ({ kind: 'board-create', name, ...(language === undefined ? {} : { language }) }),
      'lair:board-rename': (boardId, name) => ({ kind: 'board-rename', boardId, name }),
      'lair:board-duplicate': (boardId, language) => ({ kind: 'board-duplicate', boardId, ...(language === undefined ? {} : { language }) }),
      'lair:board-delete': boardId => ({ kind: 'board-delete', boardId }),
      'lair:board-add-text': (boardId, input) => ({ kind: 'board-add-text', boardId, input }),
      'lair:board-move': (boardId, cards) => ({ kind: 'board-move', boardId, cards }),
      'lair:board-save-text': (cardId, text) => ({ kind: 'board-save-text', cardId, text }),
      'lair:board-delete-cards': (boardId, cardIds) => ({ kind: 'board-delete-cards', boardId, cardIds }),
      'lair:board-restore-cards': (boardId, cardIds) => ({ kind: 'board-restore-cards', boardId, cardIds }),
      'lair:board-transfer': (fromBoardId, toBoardId, cardIds) => ({ kind: 'board-transfer', fromBoardId, toBoardId, cardIds }),
    }),
    'lair:board-attach': backendCall((sessionId, cardIds) => ({ kind: 'board-attach', sessionId, cardIds })),
    'lair:session-state': backendCall((sessionId, turnLimit, known, records, recordScope) => ({ kind: 'session-state', sessionId, turnLimit, known, records, ...(recordScope === 'view' || (typeof recordScope === 'object' && recordScope !== null) ? { recordScope } : {}) })),
    'lair:session-turns': backendCall((sessionId, turnIds, extra) => ({ kind: 'session-turns', sessionId, turnIds, ...(extra === true ? { withRecords: extra } : { aiRead: extra }) })),
    'lair:read-handoff': backendCall((sessionId, turnId) => ({ kind: 'read-handoff', sessionId, turnId })),
    'lair:read-compaction': backendCall((sessionId, compactionId) => ({ kind: 'read-compaction', sessionId, compactionId })),
    'lair:read-delegation': backendCall((sessionId, delegationId) => ({ kind: 'read-delegation', sessionId, delegationId })),
    'lair:read-delivery': backendCall((sessionId, turnId) => ({ kind: 'read-delivery', sessionId, turnId })),
    'lair:read-rule-file': backendCall((sessionId, turnId, path) => ({ kind: 'read-rule-file', sessionId, turnId, path })),
    'lair:write-rule-file': backendCall((sessionId, turnId, path, version, text) => ({ kind: 'write-rule-file', sessionId, turnId, path, version, text })),
    'lair:common-rules': backendCall(action => ({ kind: 'common-rules', action })),
    'lair:memory': backendCall(action => ({ kind: 'memory', action })),
    'lair:common-memory': backendCall(action => ({ kind: 'common-memory', action })),
    'lair:project-rules': backendCall(action => ({ kind: 'project-rules', action })),
    // This host has no trash, so reject deletion and omit project-trash from the handshake.
    'lair:project-files': { run: async (origin: Origin, [action]: unknown[]) => {
      if ((action as { kind?: unknown } | null)?.kind === 'trash') throw wireRefusal('unsupported', wire('wireRemote.refuse.unsupportedDelete'), '연결한 컴퓨터는 삭제를 지원하지 않아.');
      return deps.callBackend({ kind: 'project-files', action }, origin.kind === 'remote' ? { remote: true } : undefined);
    } },
    'lair:changes': backendCall(action => ({ kind: 'changes', action })),
    'lair:search-sessions': backendCall((query, offset, aiRead) => ({ kind: 'search-sessions', query, aiRead, ...(typeof offset === 'number' ? { offset } : {}) })),
    'lair:find-in-session': backendCall((sessionId, query) => ({ kind: 'find-in-session', sessionId, query })),
    'lair:list-workspace-files': backendCall((scope, query) => ({ kind: 'list-workspace-files', scope, query })),
    'lair:list-session-files': backendCall((sessionId, filter) => ({ kind: 'list-session-files', sessionId, filter })),
    'lair:list-file-sessions': backendCall(() => ({ kind: 'list-file-sessions' })),
    'lair:remove-unused-files': backendCall(targets => ({ kind: 'remove-unused-files', targets })),
    'lair:attach-text': backendCall((sessionId, name, text) => ({ kind: 'import-text', sessionId, name, text })),
    'lair:preview-file': outsideCall(target => ({ kind: 'preview-file', target })),
    'lair:file-thumbnail': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyThumbnail'), '연결한 컴퓨터는 썸네일 미리보기를 아직 지원하지 않아.'),
    // document only identifies a thumbnail type. Return null because it has no playback or viewing URL.
    'lair:file-media': { run: async (origin: Origin, args: unknown[]) => {
      const value = await outsideCall(target => ({ kind: 'thumbnail-source', target })).run(origin, args) as { media?: unknown } | null;
      return value?.media === 'document' ? null : value;
    } },
    'remote:file-info': outsideCall(target => ({ kind: 'file-info', target })),
    'remote:speech': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyDictation'), '연결한 컴퓨터는 받아쓰기를 지원하지 않아.'),
    'internal:dictation': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyDictation'), '연결한 컴퓨터는 받아쓰기를 지원하지 않아.'),
    'lair:file-canvas': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyHtmlCanvas'), '연결한 컴퓨터는 HTML 캔버스를 아직 지원하지 않아.'),
    'lair:canvas-internet': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyHtmlCanvas'), '연결한 컴퓨터는 HTML 캔버스를 아직 지원하지 않아.'),
    'internal:canvas-source': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyHtmlCanvas'), '연결한 컴퓨터는 HTML 캔버스를 아직 지원하지 않아.'),
    'internal:file-source': outsideCall(target => ({ kind: 'thumbnail-source', target })),
    // Share the desktop factory for folder selection, both watchers and resumable upload finalization.
    ...createFileChannels({ dataDirectory: deps.dataDirectory, remotePicks: deps.remotePicks, windowUploadRefusal: 'remote-only',
      assertCurrent: origin => assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId), callRemote,
      importUpload: (origin, sessionId, path, uploadId, commit) => deps.callBackend({ kind: 'import-files', sessionId, paths: [path], uploadId }, { remoteBeforePost: commit, remote: true }) }),
    // Conversation and note exports and version copies use per-device directories for temporary files.
    ...createDownloadChannels({ dataDirectory: deps.dataDirectory, callRemote }),
    'remote:theme-asset-read': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyScreenSettings'), '연결한 컴퓨터는 꾸미기 자산을 받지 않아.'),
    'remote:theme-read': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyScreenSettings'), '연결한 컴퓨터는 꾸미기 테마를 읽어 주지 않아.'),
    'remote:theme-transfer': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyScreenSettings'), '연결한 컴퓨터는 테마 복사를 지원하지 않아.'),
    'remote:theme-package': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyScreenSettings'), '연결한 컴퓨터는 테마 파일을 지원하지 않아.'),
    'remote:theme-request': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyScreenSettings'), '연결한 컴퓨터는 꾸미기 테마를 바꿔 주지 않아.'),
    'remote:screen-settings': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyScreenSettings'), '연결한 컴퓨터는 화면 설정 창이 없어.'),
    'remote:save-file': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlySaveDialog'), '연결한 컴퓨터는 OS 저장창이 없어.'),
    'remote:export-session-to': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlySaveDialog'), '연결한 컴퓨터는 OS 저장창이 없어.'),
    'remote:save-diagnostics': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlySaveDialog'), '연결한 컴퓨터는 OS 저장창이 없어.'),
    'remote:attach-pc-files': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyAttachPcFiles'), '연결한 컴퓨터는 PC 파일 첨부를 아직 지원하지 않아.'),
    'remote:logs': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyLogExport'), '연결한 컴퓨터는 로그 내보내기를 아직 지원하지 않아.'),
    // Only the local desktop host supports browsing and attaching from other folders. Omit other-folder from the server handshake.
    'lair:list-folder': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyAttachPcFiles'), '연결한 컴퓨터는 PC 파일 첨부를 아직 지원하지 않아.'),
    'lair:attach-folder-files': rejectChannel('pc-only', wire('wireRemote.refuse.pcOnlyAttachPcFiles'), '연결한 컴퓨터는 PC 파일 첨부를 아직 지원하지 않아.'),
    'remote:restart': { run: async (origin) => {
      deps.onRemoteRestart?.('restart', origin.kind === 'remote' ? origin.deviceName : '');
      return { restarting: true };
    } },
    ...createRecordsChannels({ dataDirectory: deps.dataDirectory, picked, callBackend: request => deps.callBackend(request),
      currentSessions: () => deps.callBackend({ kind: 'snapshot' }) as Promise<{ sessions: unknown[] }>, runRecordsJob: (_job, _origin, run) => run() }),
    'remote:restore': { run: async (origin, [value]) => {
      const request = (value ?? {}) as { path?: unknown; confirmed?: unknown; restoreId?: unknown };
      if (typeof request.path !== 'string' || !picked(origin, request.path, 'restore')) throw wireRefusal('invalid-args', wire('wireRemote.refuse.restoreFolderPick'), '복원할 백업 폴더를 연결한 컴퓨터 폴더 고르기로 골라 줘.');
      if (request.confirmed !== true) throw wireRefusal('confirm-required', wire('wireRemote.refuse.restoreConfirm'), '복원은 바뀌는 범위를 확인한 뒤 보내 줘.');
      const restoreId = typeof request.restoreId === 'string' && /^[0-9a-f-]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.restoreId) ? request.restoreId : randomUUID();
      // As in management socket restore, reject active work or block new requests through validation, pre-restore backup and plan writing. Unblock on failure.
      try { await prepareLiveRestore({ dataDirectory: deps.dataDirectory, path: request.path, restoreId, call: deps.callBackend }); }
      catch (error) {
        if (error instanceof RestorePrepareError) throw wireRefusal('rejected', error.i18n, error.message);
        throw error;
      }
      deps.onRemoteRestart?.('restore', origin.kind === 'remote' ? origin.deviceName : '');
      return { restarting: true, restoreId };
    } },
    'remote:browse': { run: async (_origin, [value]) => {
      const { path, purpose } = (value ?? {}) as { path?: unknown; purpose?: unknown };
      if (!PICK_PURPOSES.includes(purpose as HostPickPurpose)) throw wireRefusal('invalid-args', wire('wireRemote.refuse.browsePurposeCheck'), '둘러볼 목적을 확인해 줘.');
      const start = typeof path === 'string' && isAbsolute(path) ? path : homedir();
      let folder: string;
      try { folder = realpathSync(start); if (!statSync(folder).isDirectory()) throw new Error('not dir'); }
      catch { throw wireRefusal('not-found', wire('wireRemote.refuse.folderOpenFailed'), '그 폴더를 열 수 없어.'); }
      let workspaceRoot = deps.selectedWorkspace();
      if (purpose === 'new-chat') {
        if (!workspaceRoot) {
          const state = await deps.callBackend({ kind: 'snapshot' }) as { workspace: { path: string | null } };
          workspaceRoot = state.workspace.path;
        }
        if (!workspaceRoot) throw wireRefusal('rejected', wire('wireRemote.refuse.noWorkspaceHostInit'), '연결한 컴퓨터에 앱 작업 폴더가 없어. 그 서버에서 host init으로 workspace를 정해 줘.');
        const root = realpathSync(workspaceRoot);
        if (folder !== root && !folder.startsWith(root + sep)) throw wireRefusal('rejected', wire('wireRemote.refuse.newChatOutsideWorkspace'), '새 대화 폴더는 연결한 컴퓨터의 앱 작업 폴더 안에서 골라 줘.');
      }
      // Read in batches with the desktop browser's limit so large directories cannot stall the server.
      let bounded: Awaited<ReturnType<typeof readDirBounded>>;
      try { bounded = await readDirBounded(folder, HOST_BROWSE_LIMITS.readEntries, HOST_BROWSE_LIMITS.readMs); }
      catch { throw wireRefusal('rejected', wire('wireRemote.refuse.folderNoPermission'), '이 폴더의 내용을 읽을 권한이 없어.'); }
      const order = new Intl.Collator('ko').compare;
      const names = bounded.entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name).sort(order);
      return { path: folder, parent: dirname(folder), entries: names.slice(0, HOST_BROWSE_LIMITS.shown).map(name => ({ name, path: join(folder, name), kind: 'dir' as const })), truncated: Boolean(bounded.limited) || names.length > HOST_BROWSE_LIMITS.shown };
    } },
    'lair:attach-workspace-files': backendCall((sessionId, paths) => ({ kind: 'attach-workspace-files', sessionId, paths })),
    'lair:terminal-shells': { run: async () => deps.terminals()?.shells() ?? { shells: [], defaultId: '' } },
    'lair:terminal-list': { run: async () => deps.terminals()?.list() ?? [] },
    'lair:terminal-status': { run: async () => deps.terminals()?.status() ?? [] },
    'lair:terminal-command': rejectChannel('rejected', wire('wireRemote.refuse.terminalCommandIpc'), '연결한 컴퓨터는 터미널 command IPC를 아직 지원하지 않아.'),
    'lair:terminal-kill': { run: async (_origin, [id]) => { deps.terminals()?.kill(String(id)); } },
    'lair:build-diagnostics': backendCall(sections => ({ kind: 'build-diagnostics', sections })),
  } satisfies Partial<Record<IpcChannel | `remote:${string}` | `internal:${string}`, { run: (origin: Origin, args: unknown[]) => Promise<unknown> }>>;

  const gateHolder: { gate?: ReturnType<typeof createRequestGate> } = {};
  const gate = createRequestGate({
    getQuitting: deps.getQuitting,
    getRemoteTransition: deps.getRemoteTransition,
    getBackendFailure: deps.getBackendFailure,
    callBackend: deps.callBackend,
    remoteRefusal,
    assertRemoteRegistryContext,
    picked,
    getSelectedFolders: () => [],
    insideFolder,
    workspaceOrProjectFolder,
    getRemoteDoorInstanceId: deps.getRemoteDoorInstanceId,
    doorEpochState: deps.doorEpochState,
    isInternalReadContext: ctx => ctx.registryEpoch === -1 && ctx.deviceId === DOOR_INTERNAL_READ_DEVICE,
    lookupChannel: channel => {
      if (channel === 'lair:request') return { run: (origin, [request]) => gateHolder.gate!.appRequest(origin, markOutside(origin, request)) };
      return Object.prototype.hasOwnProperty.call(remoteChannels, channel) ? remoteChannels[channel] : undefined;
    },
  });
  gateHolder.gate = gate;

  remoteChannels['lair:request'] = { run: (origin, [request]) => gate.appRequest(origin, markOutside(origin, request)) };
  remoteChannels['lair:terminal-create'] = { run: async (origin, [id, request]) => {
    const term = deps.terminals();
    if (!term) throw wireRefusal('rejected', wire('wireDoor.server.terminalNotReady'), '터미널이 준비되지 않았어.');
    return term.create(String(id), request, path => gate.terminalFolderAllowed(origin, path), gate.terminalBeforeSend(origin));
  } };

  return gate;
}
