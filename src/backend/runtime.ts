import { warmResourceSummary } from './system-resources/sample';
import { taskFramesExchange } from './automation/frame-exchange';
import { taskOpsExchange } from './automation/task-browser';
import { randomUUID } from 'node:crypto';
import { SessionStore, STORE_VERSION } from './store';
import { backupBeforeUpgrade, backupOutcomeOf } from './backup';
import { swapCompactCandidate } from './store-compact';
import { SessionService, SendReceiptPendingError } from './service';
import { runSessionEdits } from './requests/session-edits';
import { aiCallScope, leanScope, readSentFrom } from './app-actions';
import { clipFramesExchange } from './clip-frames-exchange';
import { bindComputer, receiveComputerResult } from './computer-tool';
import { createHistoryRequests } from './requests/history';
import type { DomainRequest } from './requests/types';
import { childrenDetail } from './sub-sessions';
import { createCodexEngine } from './codex-engine';
import { createClaudeEngine } from './claude-engine';
import { createAcpEngine } from './acp/engine';
import { AGENTS } from './acp/agents';
import { createAgyEngine } from './agy-engine';
import { createGrokEngine } from './grok-engine';
import { FileAccess } from './files';
import { acceptProviderKeys, releaseProviderKeysEmpty } from './provider-accounts';
import { recordAppError } from './diagnostics';
import type { UpgradeStep } from '../shared/startup-record';
import { startupRecord } from './startup-record';
import { logNotice, logRequestFailure } from './runtime-log';
import { FileWatch, WorkspaceWatch } from './workspace-files';
import { setSortLanguage } from './checkpoint-native';
import { withinPath } from './path-compare';
import { mapWatchPaths } from './project-relocate/watch-suspend';
import { applyKnownDiff, diffSnapshot, packOlderIds } from './turn-diff';
import { createViewSigCache } from './view-sig-cache';
import { readRecordScope } from './session-record-view';
import { DOOR_READS } from '../remote/shared';
import type { Session, SessionState, Snapshot, UpdateStatus } from '../shared/contracts';
import { TURN_WINDOW } from '../shared/contracts';
import { wire, WireError, wireOf, type WireText } from '../shared/i18n/wire';
import { createLocalDiff } from './local-diff';
import { CHANGE_WAIT_KINDS } from '../shared/change-stamp';
import { PAGE_SUBSCRIBER } from '../shared/page-subscriber';
import type { AiReadMark } from '../shared/core-types';
import { aiReadTurns } from './ai-read';
import { stopTransferCopies } from './transfer/native';
import { stopBoardCopies } from './boards';
import { delegationsOf } from './live-copies';

export interface ParentPort {
  postMessage(message: unknown): void;
  onMessage(callback: (data: unknown, door?: DoorPort) => void): void;
}
/** Direct channel to the remote gateway. Accept reads only. */
export interface DoorPort {
  postMessage(message: unknown): void;
  onMessage(callback: (data: unknown) => void): void;
  onClose(callback: () => void): void;
  start(): void;
  close(): void;
}

export interface BackendRuntimeStartOptions {
  directory: string;
  port: ParentPort;
  onShutdown: () => void;
  readyMeta: { node: string; pid: number };
  /** Trusted hostId and bootGeneration supplied by the host. Reject prepare-send without them. */
  hostContext?: { hostId: string; bootGeneration: number };
  /** Whether this runtime has a desktop preview browser. Reject browser tools with a reason when unavailable (Node server). */
  previewBrowser?: boolean;
  /** Update job ID for a trial startup, recorded in the pre-update backup manifest. */
  updateJobId?: string;
}

/** Parent-port request envelope. Use requestId and expectedContentHash for receipt lookup. */
interface BackendRequestEnvelope {
  id: string;
  /** Only the main process sets this flag for remote requests after shared checks. */
  remote?: boolean;
  /** Meaningful only with remote. The main process sets this only for gateway requests allowed to view temporary conversations. Skip temporary conversation rejection and filtering. */
  tempVisible?: boolean;
  /** Meaningful only with remote: this caller may not see files outside the workspace. */
  insideOnly?: boolean;
  /** SentFrom origin set by the main process. Discard invalid values and treat the origin as unknown. */
  sentFrom?: unknown;
  /** True for AI app actions sent by the main process. Return a compact result instead of a full Snapshot. */
  appAction?: boolean;
  request?: {
    kind?: string;
    sessionId?: string;
    requestId?: string;
    items?: unknown;
    expectedContentHash?: string;
    brief?: unknown;
    run?: unknown;
    paths?: unknown;
    target?: unknown;
    bytes?: unknown;
    text?: unknown;
    expectedRevision?: unknown;
    version?: unknown;
    action?: unknown;
    destination?: unknown;
    insideOnly?: unknown;
    /** SaveTarget commit mode supplied only by the local main process from the save dialog. Discard on remote requests. */
    saveTarget?: unknown;
    announceFolder?: boolean;
    scope?: unknown;
    connectionId?: string;
    query?: unknown;
    filter?: unknown;
    uploads?: unknown;
    uploadId?: unknown;
    /** Multi-conversation send stage ID (main-process-only stage-files envelope). */
    stageId?: unknown;
    turnId?: unknown;
    turnLimit?: unknown;
    /** Optional session-state and snapshot delta fingerprints. Return the full response when absent. */
    known?: unknown;
    localKnown?: import('../shared/turn-diff').LocalKnown;
    /** Optional session-state delegation and compaction fingerprints. Use only with known. */
    records?: unknown;
    /** Optional session-state delegation and compaction scope. readRecordScope accepts only 'view' and { anchor: [first, last request IDs] }. */
    recordScope?: unknown;
    /** Include associated delegations and compactions in session-turns only when explicitly true. */
    withRecords?: unknown;
    /** AiReadMark flags AI reads of search-sessions and session-turns for local masking before truncation. */
    aiRead?: unknown;
    turnIds?: unknown;
    targets?: unknown;
    compactionId?: unknown;
    delegationId?: unknown;
    path?: unknown;
    folder?: unknown;
    sections?: unknown;
    diagnosticsId?: unknown;
    source?: unknown;
    message?: unknown;
    name?: unknown;
    subscriber?: unknown;
    /** Maintenance requests (maintenance-start, status and cancel) forwarded by the host from the management socket. */
    reason?: unknown;
    stopRunning?: unknown;
    purpose?: unknown;
    maintenanceId?: unknown;
    versionId?: unknown;
    /** Note requests (note-read, note-save, note-delete, note-export-info and export-note). */
    id?: unknown;
    body?: unknown;
    /** Capture board requests (boards-list, board-read, board-create, board-rename, board-duplicate, board-delete, board-add-text, board-add-image, board-set-thumb, board-move, board-save-text, board-delete-cards, board-restore-cards, board-transfer and board-attach). */
    boardId?: unknown;
    fromBoardId?: unknown;
    toBoardId?: unknown;
    cardId?: unknown;
    cardIds?: unknown;
    cards?: unknown;
    input?: unknown;
    /** WebP thumbnail for board-set-thumb with version specified above. */
    thumb?: unknown;
    /** Main-process AI app action flag and continuation fields. Return pages or summaries for forAi history requests. */
    forAi?: unknown;
    /** Set on remote-open when the answer shows the conversation, not only its head. An archived one that cannot be read is then refused with the reason. */
    showsTurns?: unknown;
    offset?: unknown;
    part?: unknown;
  };
}

/** Forward error codes such as EACCES so the gateway maps them to protocol codes without sending raw OS errors to devices. */
function errorCode(error: unknown): { code?: string; i18n?: WireText } {
  const code = (error as { code?: unknown } | null)?.code;
  // Add optional wire message key and arguments while preserving the error text field.
  const i18n = wireOf(error);
  return { ...(typeof code === 'string' ? { code } : {}), ...(i18n ? { i18n } : {}) };
}

/** Optional fields only on backup error responses. Leave other response shapes unchanged. */
function backupFields(error: unknown): { backupKind?: string; backupFolder?: string; backupDeleted?: boolean; backupDetail?: string; backupDetailI18n?: WireText } {
  const outcome = backupOutcomeOf(error);
  if (!outcome) return {};
  return { backupKind: outcome.kind, ...(outcome.folder ? { backupFolder: outcome.folder } : {}),
    ...(typeof outcome.deleted === 'boolean' ? { backupDeleted: outcome.deleted } : {}), backupDetail: outcome.detail,
    ...(outcome.detailI18n ? { backupDetailI18n: outcome.detailI18n } : {}) };
}

export async function startBackendRuntime(options: BackendRuntimeStartOptions): Promise<void> {
  const { directory, port, onShutdown, readyMeta } = options;
  // Before upgrading the storage format, create a pre-update backup beside the data directory.
  // If unverified, stop startup without changing anything.
  startupRecord.stage('open');
  let store = new SessionStore(directory, { upgrade: false });
  // Backups may be slow. Notify the main process to pause the 20-second startup limit only while a pre-update backup actually runs.
  const versionBefore = store.formatVersion();
  const upgrading = versionBefore < STORE_VERSION;
  const step = (phase: UpgradeStep | 'opening') => port.postMessage({ kind: 'startup-phase', phase });
  if (upgrading) step('backup');
  startupRecord.format(versionBefore, STORE_VERSION);
  startupRecord.stage('backup');
  const upgradeBackup = await backupBeforeUpgrade(store, STORE_VERSION, options.updateJobId);
  if (upgradeBackup) console.log(`Lair upgrade backup ${upgradeBackup.ok ? 'ok' : 'unverified'} ${upgradeBackup.path}`);
  startupRecord.stage('convert');
  // Build the startup index once from all existing requests even without a format change.
  const indexing = !upgrading && store.needsTurnStartIndex();
  if (upgrading) step('convert');
  else if (indexing) step('index');
  store.upgrade();
  // Post-migration cleanup can take time on large databases. Report it only when it runs. This also pauses the 20-second timer.
  let paused = upgrading || indexing;
  startupRecord.stage('compact');
  const compacted = store.compactAfterBulkMigration(versionBefore, () => {
    paused = true;
    step('compact');
  });
  if (compacted) {
    // Install the candidate with verification and completion markers. Reopen on either outcome. On failure preserve the original and retry at next startup.
    store.close();
    const swapped = swapCompactCandidate(directory);
    console.log(swapped ? 'Lair store compaction swapped in the compacted database' : 'Lair store compaction could not swap in the compacted database; continuing with the original');
    store = new SessionStore(directory, { upgrade: false });
  }
  if (paused) step('opening');
  startupRecord.stage('load');
  // Keep the app-specific Grok directory under the records directory.
  // Start each runtime with a fresh ID and change sequence zero. Persist neither.
  const changeEpoch = randomUUID();
  let changeSeq = 0;
  // Cache element fingerprints for conversation state queries. Advance the version on each change notification.
  const viewSigs = createViewSigCache();
  const localDiff = createLocalDiff();
  const viewSigScope = (request: { sessionId?: unknown; recordScope?: unknown }) => {
    if (typeof request.sessionId !== 'string') return undefined;
    // Key scopes by view for the latest window, anchor for any included earlier range and all for unrestricted reads.
    // Separate keys per earlier range would churn the per-conversation LRU across views and force recomputation even for the latest window.
    // Share session.turns because it always covers the latest window. Fingerprints depend only on element content and version, so only earlier delegations and compactions need recomputing.
    const scope = readRecordScope(request.recordScope);
    return viewSigs.scope(request.sessionId, scope === 'view' ? 'v:view' : scope ? 'v:anchor' : 'v:all');
  };
  // Include the conversation ID for changes affecting a single conversation.
  // Mark temporary conversation signals with temporary so the main process keeps them local.
  // Increment the sequence once per notification and include it with the ID.
  const notifyChanged = (sessionId?: string, turnId?: string, scope?: import('../shared/change-stamp').ChangeScope) => {
    if (scope === 'git') { port.postMessage({ kind: 'changed', scope }); return; }
    viewSigs.changed(sessionId, turnId);
    localDiff.changed(sessionId, turnId);
    changeSeq += 1;
    port.postMessage(sessionId ? { kind: 'changed', sessionId, ...(store.isTemporary(sessionId) ? { temporary: true } : {}), changeEpoch, changeSeq } : { kind: 'changed', changeEpoch, changeSeq, ...(scope ? { scope } : {}) });
  };
  const service = new SessionService(store, { codex: createCodexEngine(directory), claude: createClaudeEngine(), grok: createGrokEngine(directory), opencode: createAcpEngine(AGENTS.opencode, { dataDir: directory }), kiro: createAcpEngine(AGENTS.kiro), agy: createAgyEngine({ dataDir: directory }), qwen: createAcpEngine(AGENTS.qwen), gemini: createAcpEngine(AGENTS.gemini), copilot: createAcpEngine(AGENTS.copilot), cursor: createAcpEngine(AGENTS.cursor) },
    notifyChanged,
    (message, i18n) => { logNotice(message); port.postMessage({ kind: 'notice', error: message, ...(i18n ? { i18n } : {}) }); }, new FileAccess(directory),
    // The main process displays attention notices and counts via OS notifications, in-window alerts and the Dock badge.
    message => port.postMessage(message), options.hostContext);
  // Limit local run history notifications to 'schedules' so the UI reloads only schedules and open history. Schedule saves and deletions remain global.
  service.scheduleRequests.useLocalChanged(() => notifyChanged(undefined, undefined, 'schedules'));
  // Pass only narrow bound service callbacks for AI app actions history.<kind> marked forAi.
  const historyForAi = createHistoryRequests({
    readHandoff: (sessionId, turnId) => service.readHandoff(sessionId, turnId),
    readCompaction: (sessionId, compactionId) => service.readCompaction(sessionId, compactionId),
    readDelegation: (sessionId, delegationId) => store.removedDelegationBody(sessionId, delegationId) ?? service.readDelegation(sessionId, delegationId),
    readDelivery: (sessionId, turnId) => service.readTurnText(sessionId, turnId, 'delivery'),
    readTurn: (sessionId, turnId, part) => service.readTurnText(sessionId, turnId, part),
    findInSession: (sessionId, query) => service.search.findInSessionDetailed(sessionId, query),
    sessionBrief: (sessionId, recent) => service.sessionBrief(sessionId, recent),
    readDraft: sessionId => store.readDraft(sessionId),
    copyHome: sessionId => service.copyHome(sessionId),
    copyPath: (sessionId, attachmentId, name) => service.archive.copyPath(sessionId, attachmentId, name),
    isTemporary: sessionId => store.isTemporary(sessionId),
    listSessionFiles: (sessionId, filter, from) => service.listSessionFiles(sessionId, filter, from),
    listFileSessions: () => service.listFileSessions(),
    removeUnusedFiles: targets => service.removeUnusedFiles(targets),
    listProjects: () => service.projectsForView().map(p => ({ id: p.id, name: p.name, path: p.path })),
    listTags: () => store.readSettings().tags ?? [],
    listProjectGroups: () => {
      const settings = store.readSettings();
      return { groups: settings.projectGroups ?? [], filters: settings.projectFilters ?? [], projects: service.projectsForView().map(p => ({ id: p.id, name: p.name, ...(p.groupId ? { groupId: p.groupId } : {}) })) };
    },
    sessionTagId: sessionId => {
      const session = service.subSessionDeps.session(sessionId);
      return session ? { ...(session.tagId ? { tagId: session.tagId } : {}) } : undefined;
    },
    listAttention: () => service.attention(),
    listSchedules: () => service.scheduleRequests.views(),
    listEffects: (offset, limit, filter) => store.automation.effects(offset, limit, filter),
    listWorktrees: () => service.worktreeViews(),
    listChatFolders: () => [...service.folders.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    folderRoot: () => service.folderRootPath(),
    // Select by sessionId (empty array if missing), or all conversations when unspecified.
    sessionDelegations: (sessionId, withRemoved) => {
      const sessions = sessionId === undefined ? service.subSessionDeps.sessions() : [service.subSessionDeps.session(sessionId)].filter((s): s is Session => s !== undefined);
      const groups = sessions.map(s => ({ sessionId: s.id, sessionTitle: s.title, delegations: delegationsOf(s) ?? [] }));
      if (sessionId === undefined || !withRemoved || !groups.length) return groups;
      // Append deleted children's delegations only for parent ID reads. Skip pending-only reads because deleted delegations cannot be pending.
      return [...groups, ...store.removedChildDelegations(sessionId).map(group => ({ ...group, removed: true as const }))];
    },
    delegationWait: id => {
      const pending = service.delegationApprovals.get(id)?.pending;
      return { ...(pending ? { approval: { command: pending.command, cwd: pending.cwd, reason: pending.reason } } : {}) };
    },
    listChildren: id => childrenDetail(id, service.subSessionDeps),
    providerModels: id => service.accountRequests.providerModels(id),
  });
  // Listen before initialize so linked account keys can arrive before account checks. Without an Electron parent the server resolves with an empty set at startup.
  // The service sends account IDs to the parent after reading storage and after account creation or deletion.
  port.onMessage(data => {
    const message = data as { kind?: unknown; keys?: unknown; secrets?: unknown; grants?: unknown; id?: unknown; ok?: unknown; error?: unknown } | null;
    if (message?.kind === 'provider-keys') acceptProviderKeys(message.keys);
    // Keep the complete MCP secret set only in memory and register it for masking.
    if (message?.kind === 'mcp-secrets') service.acceptMcpSecrets(message.secrets);
    // Base locale for replies following the UI language. Reissue status only and preserve languages for requests in progress.
    // Sort names using the same app language.
    if (message?.kind === 'ui-locale') {
      const { locale, uiLanguage } = message as { locale?: unknown; uiLanguage?: unknown };
      service.acceptUiLocale(locale, uiLanguage);
      setSortLanguage(uiLanguage, locale);
    }
    // On desktop sleep and wake, the local task runner pauses timers and resumes with a recorded gap.
    if (message?.kind === 'power') {
      const { state, at } = message as { state?: unknown; at?: unknown };
      service.scheduleRequests.power(state, at);
      if (state === 'resume') warmResourceSummary(directory, true);
    }
    // Resolve the service's pending secret save confirmation by request ID.
    if (message?.kind === 'mcp-secret-stored') service.acceptMcpSecretStored({ id: message.id as string, ok: message.ok === true, ...(typeof message.error === 'string' ? { error: message.error } : {}) });
    // Linked account key save results report only success or failure without values.
    if (message?.kind === 'provider-key-stored') service.accountRequests.acceptKeyStored({ id: message.id as string, ok: message.ok === true, ...(typeof message.error === 'string' ? { error: message.error } : {}) });
  });
  const server = !options.previewBrowser;
  if (server) releaseProviderKeysEmpty();
  service.bindProviderBridge(server ? undefined : message => port.postMessage(message), server);
  // Send preview browser commands to the main process via the notifications and changed channel. Receive 'browser-result'.
  if (options.previewBrowser) service.bindBrowserBridge(message => port.postMessage(message));
  // Notify the desktop to close the hidden script task tab.
  if (options.previewBrowser) taskFramesExchange.bind(message => port.postMessage(message));
  // Script tab actions and human handoff share the hidden tab and bind only on desktop. Results arrive via 'task-op-result' and 'task-handoff-closed'.
  if (options.previewBrowser) taskOpsExchange.bind(message => port.postMessage(message));
  // Receive extracted video card segment frames via 'clip-frames-result'.
  if (options.previewBrowser) clipFramesExchange.bind(message => port.postMessage(message));
  // Computer use needs the helper that ships with the desktop app. The Linux bridge works on X11 only and refuses Wayland with the same test.
  const wayland = process.platform === 'linux' && (process.env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland'
    || process.env.XDG_SESSION_TYPE?.toLowerCase() !== 'x11' && process.env.WAYLAND_DISPLAY !== undefined);
  if (options.previewBrowser && ['darwin', 'win32', 'linux'].includes(process.platform) && !wayland) bindComputer(message => port.postMessage(message));
  // Likewise forward AI app actions to the main process and receive 'app-action-result'. Without this channel server tools reject with a reason.
  if (!server) service.bindAppActionBridge(message => port.postMessage(message));
  warmResourceSummary(directory);
  startupRecord.stage('prepare');
  await service.initialize();
  // Give the host window ('window') and remote devices (device IDs) independent subscriptions. Disabling or disconnecting removes only that subscription.
  // Watch the workspace folder while its file library view is open.
  const workspaceWatches = new Map<string, WorkspaceWatch>();
  /** Last scope and connection per subscriber for restoration after renames and cleanup on disconnect. */
  const workspaceScopes = new Map<string, { scope: unknown; connectionId?: string }>();
  const sessionStateFor = (request: NonNullable<BackendRequestEnvelope['request']>, remote: boolean) => {
    const { sessionId, turnLimit, known, localKnown, records } = request;
    const scope = readRecordScope(request.recordScope);
    if (known == null) {
      const reuse = !remote && localKnown && records == null && typeof sessionId === 'string'
        ? localDiff.reuse(sessionId, localKnown, turnLimit, changeEpoch, changeSeq) : undefined;
      return service.sessionView(sessionId, turnLimit, scope, reuse);
    }
    return applyKnownDiff(select => service.sessionView(sessionId, turnLimit, scope, select), known, records, viewSigScope(request));
  };
  /** What a local composer needs after creating a conversation: its state and draft, without the list. */
  const newSessionReply = (created: unknown) => {
    const id = (created as Snapshot).session!.id;
    return { ...service.sessionView(id, TURN_WINDOW), draft: store.readDraft(id) };
  };
  /** Read request bodies. For marked AI reads select only required parts and mask local secrets. */
  const sessionTurnsFor = async (request: { sessionId?: unknown; turnIds?: unknown; withRecords?: unknown; aiRead?: unknown }) => {
      const result = service.sessionTurns(request.sessionId, request.turnIds, request.withRecords === true);
    const mark = request.aiRead as AiReadMark | undefined;
    return mark?.ai === true && Array.isArray(result) ? aiReadTurns(result, mark) : result;
  };
  // Accept legacy 'window', local 'window:<number>', remote device UUID or guest page '<uuid>/<number>'. Default other values to 'window'.
  const subscriberOf = (value: unknown): string => typeof value === 'string' && (value === 'window' || PAGE_SUBSCRIBER.test(value)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/[1-9][0-9]{0,9})?$/.test(value)) ? value : 'window';
  /** When releasing a device UUID, include its '<uuid>/<number>' page keys so connection and device cleanup can release all with one ID. */
  const pagesUnder = <T>(keys: Iterable<[string, T]>, subscriber: string): string[] =>
    subscriber.includes('/') || subscriber.includes(':') || subscriber === 'window' ? [] : [...keys].map(([key]) => key).filter(key => key.startsWith(`${subscriber}/`));
  /** Stop without a scope. On folder validation failure stop watching the old folder and return an error. */
  const watchWorkspace = (scope: unknown, subscriber: string, connectionId?: string): boolean => {
    let watch = workspaceWatches.get(subscriber);
    if (scope == null) {
      if (connectionId && workspaceScopes.get(subscriber)?.connectionId !== connectionId) return false;
      for (const key of pagesUnder(workspaceWatches, subscriber)) { workspaceWatches.get(key)?.stop(); workspaceWatches.delete(key); workspaceScopes.delete(key); }
      watch?.stop(); workspaceWatches.delete(subscriber); workspaceScopes.delete(subscriber); return false;
    }
    workspaceScopes.set(subscriber, { scope, connectionId });
    if (!watch) {
      watch = new WorkspaceWatch(stopped => port.postMessage(stopped ? { kind: 'workspace-changed', stopped, subscriber } : { kind: 'workspace-changed', subscriber }));
      workspaceWatches.set(subscriber, watch);
    }
    let folder: string;
    try { folder = service.workspaceFolder(scope); } catch (error) { watch.stop(); throw error; }
    return watch.watch(folder);
  };
  // Watch one project file shown in the file panel after the same location checks used by the panel.
  // Increment per request so late path checks from older requests cannot change the watch.
  const fileWatches = new Map<string, { watch: FileWatch; ticket: number; target?: unknown; remote?: boolean; connectionId?: string }>();
  const watchFile = async (target: unknown, subscriber: string, remote = false, connectionId?: string): Promise<boolean> => {
    let entry = fileWatches.get(subscriber);
    if (target == null) {
      if (connectionId && entry?.connectionId !== connectionId) return false;
      for (const key of pagesUnder(fileWatches, subscriber)) { fileWatches.get(key)?.watch.stop(); fileWatches.delete(key); }
      entry?.watch.stop(); fileWatches.delete(subscriber); return false;
    }
    if (!entry) {
      entry = { watch: new FileWatch(file => {
        const now = fileWatches.get(subscriber);
        if (!now) return;
        port.postMessage({ kind: 'file-changed', path: file, subscriber });
      }), ticket: 0 };
      fileWatches.set(subscriber, entry);
    }
    const current = entry;
    const ticket = ++current.ticket;
    current.target = target;
    current.remote = remote;
    current.connectionId = connectionId;
    const value = typeof target === 'object' ? target as { folder?: unknown; path?: unknown; file?: unknown } : {};
    // { file } identifies nonproject documents (reply paths, results or workspace files). Watch the path after preview-equivalent checks.
    const byFile = value.file !== undefined && value.folder === undefined && value.path === undefined;
    // Reject remote { file } requests because they bypass external file and temporary conversation checks.
    if (byFile ? remote || typeof value.file !== 'object' || value.file === null : typeof value.folder !== 'string' || typeof value.path !== 'string' || !value.path) { current.watch.stop(); throw new WireError(wire('wireRequests.runtime.watchFileInvalid'), '지켜볼 파일을 확인해 줘.'); }
    let abs: string | undefined;
    try { abs = byFile ? (await service.fileInfo(value.file)).path : (await service.projectFiles({ kind: 'locate', folder: value.folder as string, path: value.path as string })).abs; }
    catch (error) { if (ticket === current.ticket) current.watch.stop(); throw error; }
    if (fileWatches.get(subscriber) !== current || ticket !== current.ticket) return false;
    return abs ? current.watch.watch(abs) : (current.watch.stop(), false);
  };
  const unwatchRemotePages = (connectionId?: string): void => {
    for (const [subscriber, saved] of workspaceScopes) {
      if (saved.connectionId && (!connectionId || saved.connectionId === connectionId)) watchWorkspace(null, subscriber);
    }
    for (const [subscriber, entry] of fileWatches) {
      if (entry.connectionId && (!connectionId || entry.connectionId === connectionId)) void watchFile(null, subscriber);
    }
  };
  // Windows watcher handles block project folder renames. Temporarily close only watchers inside the path and restore the latest requests afterward.
  // Resolve scopes again against surviving paths (new on success, old after rollback). Leave watchers alone if the UI resubscribed or disabled them meanwhile.
  service.watchSuspends.add(paths => {
    const inside = (path: string | null): boolean => path !== null && paths.some(root => withinPath(root, path));
    const workspaces = [...workspaceWatches].filter(([, watch]) => inside(watch.current));
    const files = [...fileWatches].filter(([, entry]) => inside(entry.watch.current));
    for (const [, watch] of workspaces) watch.stop();
    for (const [, entry] of files) entry.watch.stop();
    return map => {
      for (const [subscriber, watch] of workspaces) {
        const saved = workspaceScopes.get(subscriber);
        if (workspaceWatches.get(subscriber) !== watch || watch.current !== null || saved == null) continue;
        // Update absolute paths in the saved scope to surviving paths before watching. watchWorkspace also stores the updated scope in the map.
        const scope = mapWatchPaths(saved.scope, map);
        let ok = false;
        try { ok = watchWorkspace(scope, subscriber, saved.connectionId); } catch { ok = false; }
        // If restoration fails (e.g. an obsolete path no longer resolves), signal that watching stopped so the UI can resubscribe and refresh.
        if (!ok) port.postMessage({ kind: 'workspace-changed', stopped: true, subscriber });
      }
      for (const [subscriber, entry] of files) {
        if (fileWatches.get(subscriber) !== entry || entry.watch.current !== null || entry.target == null) continue;
        // watchFile stores the updated target back in entry.target.
        void watchFile(mapWatchPaths(entry.target, map), subscriber, entry.remote, entry.connectionId).catch(() => undefined);
      }
    };
  });
  // The main process provides a new channel whenever the remote gateway restarts.
  // Accept only reads such as rows, conversation opening, turns, search and full history. Mutations pass the same main process checks and arrive via the channel above.
  let doorPort: DoorPort | null = null;
  const doorReads = new Set<string>(DOOR_READS);
  const attachDoor = (next: DoorPort) => {
    try { doorPort?.close(); } catch { /* Already closed. */ }
    doorPort = next;
    next.onMessage(data => {
      const envelope = data as { id?: unknown; request?: { kind?: unknown; sessionIds?: unknown; sessionId?: unknown; turnLimit?: unknown; turnIds?: unknown;
        items?: unknown; query?: unknown; turnId?: unknown; compactionId?: unknown; delegationId?: unknown; budgetMs?: unknown; id?: unknown; withRecords?: unknown; recordScope?: unknown } } | null;
      if (!envelope || typeof envelope.id !== 'string') return;
      const request = envelope.request ?? {};
      const answer = (value: unknown) => next.postMessage({ id: envelope.id, value });
      const fail = (error: unknown) => next.postMessage({ id: envelope.id, error: error instanceof Error ? error.message : String(error), ...errorCode(error) });
      const serve = () => {
        try {
          const kind = typeof request.kind === 'string' && doorReads.has(request.kind) ? request.kind : '';
          // Mobile search is expensive. Yield between steps within its budget and answer other reads immediately.
          if (kind === 'search-sessions') { service.search.searchSessionsSliced(request.query, request.budgetMs).then(answer, fail); return; }
          if (kind === 'find-in-session') { service.search.findInSessionSliced(request.sessionId, request.query, request.budgetMs).then(answer, fail); return; }
          // This channel is always remote. Treat temporary IDs as missing. The service filters remote-rows, remote-open, remote-meta and remote-find-requests.
          if (['session-turns', 'read-handoff', 'read-compaction', 'read-delegation', 'read-delivery', 'attention-pending'].includes(kind)
            && typeof request.sessionId === 'string' && store.isTemporary(request.sessionId)) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
          const value = kind === 'remote-rows' ? service.remoteRows(request.sessionIds)
            : kind === 'remote-open' ? service.remoteOpen(request.sessionId, request.turnLimit, request.recordScope === 'view' ? 'view' : undefined)
            : kind === 'remote-meta' ? service.remoteMeta()
            : kind === 'remote-find-requests' ? service.remoteFindRequests(request.items)
            : kind === 'session-turns' ? service.sessionTurns(request.sessionId, request.turnIds, request.withRecords === true)
            : kind === 'read-handoff' ? service.readHandoff(request.sessionId, request.turnId)
            : kind === 'read-compaction' ? service.readCompaction(request.sessionId, request.compactionId)
            : kind === 'read-delegation' ? service.readDelegation(request.sessionId, request.delegationId, true)
            : kind === 'read-delivery' ? service.readTurnText(request.sessionId, request.turnId, 'delivery')
            : kind === 'attention-pending' ? service.attentionPending(request.sessionId, request.query)
            : (() => { throw new WireError(wire('wireRequests.runtime.doorRequestUnsupported'), '원격 문 통로에서 받지 않는 부탁이야.'); })();
          answer(value);
        } catch (error) {
          fail(error);
        }
      };
      const opening = service.archive.beforeRead(request);
      if (opening) opening.then(serve, fail); else serve();
    });
    next.onClose(() => { if (doorPort === next) doorPort = null; });
    next.start();
  };
  port.onMessage((data, door) => {
    const hostBind = data as { kind?: unknown; hostId?: unknown; bootGeneration?: unknown } | null;
    if (hostBind?.kind === 'host-context' && typeof hostBind.hostId === 'string' && typeof hostBind.bootGeneration === 'number') {
      service.bindTrustedHostContext({ hostId: hostBind.hostId, bootGeneration: hostBind.bootGeneration });
      return;
    }
    if ((data as { kind?: unknown } | null)?.kind === 'app-update') {
      service.setAppUpdate((data as { status: UpdateStatus }).status);
      return;
    }
    if ((data as { kind?: unknown } | null)?.kind === 'browser-result') {
      service.receiveBrowserResult(data);
      return;
    }
    if ((data as { kind?: unknown } | null)?.kind === 'task-op-result' || (data as { kind?: unknown } | null)?.kind === 'task-handoff-closed') {
      taskOpsExchange.receive(data);
      return;
    }
    if ((data as { kind?: unknown } | null)?.kind === 'computer-result') {
      receiveComputerResult(data);
      return;
    }
    if ((data as { kind?: unknown } | null)?.kind === 'clip-frames-result') {
      clipFramesExchange.receive(data);
      return;
    }
    // The desktop signals tab takeover start and human turn end (return, tab closure, etc.). The receiver validates the shape.
    if ((data as { kind?: unknown } | null)?.kind === 'browser-human-end' || (data as { kind?: unknown } | null)?.kind === 'browser-human-start') {
      service.receiveBrowserHuman(data);
      return;
    }
    if ((data as { kind?: unknown } | null)?.kind === 'app-action-result') {
      service.receiveAppActionResult((data as { reply?: unknown }).reply);
      return;
    }
    if ((data as { kind?: unknown } | null)?.kind === 'door-port') {
      if (door) attachDoor(door);
      return;
    }
    const envelope = data as BackendRequestEnvelope;
    if (!envelope || typeof envelope.id !== 'string') return;
    startupRecord.working(envelope.request?.kind);
    // Capture the sequence before awaiting. Read responses reflect the change boundary at processing start.
    const startSeq = changeSeq;
    void (async () => {
      try {
        if (envelope.request?.kind === 'close') {
          for (const watch of workspaceWatches.values()) watch.stop();
          for (const entry of fileWatches.values()) entry.watch.stop();
          taskFramesExchange.bind(null);
          taskOpsExchange.bind(null);
          clipFramesExchange.bind(null);
          const closed = await service.close();
          // Process exit waits for native copies on the thread pool, so stop a transfer export or board copy still writing.
          stopTransferCopies();
          stopBoardCopies();
          // Include a value only when backup cancellation, completion or deletion could not be confirmed. The parent logs it or adjusts the exit code.
          port.postMessage({ kind: 'response', id: envelope.id, value: closed.backupUnconfirmed ? { backupUnconfirmed: closed.backupUnconfirmed } : null });
          // Terminate the backend only after close() confirms the sign-in child's close event.
          onShutdown();
        } else {
          // Treat temporary IDs as missing on remote reads and writes too. service.handle checks requests routed through handle separately.
          // FileTarget target.sessionId and targets[].sessionId also identify conversations for file-info, export-file, watch-file and remove-unused-files.
          const tempVisible = envelope.remote === true && envelope.tempVisible === true;
          if (envelope.remote === true) {
            // Only the local save dialog may authorize replacement. Discard remote saveTarget overrides to allow saving under new names only.
            if (envelope.request) delete envelope.request.saveTarget;
            // Rule, memory and instruction file requests have no target, so they carry the mark on the request.
            const kind = envelope.request?.kind;
            const limited = kind === 'read-rule-file' || kind === 'write-rule-file' || kind === 'memory' || kind === 'project-rules' ? envelope.request : (envelope.request as { target?: unknown } | undefined)?.target;
            if (envelope.insideOnly && limited && typeof limited === 'object') Object.assign(limited, { insideOnly: true });
            const loose =envelope.request as { sessionId?: unknown; target?: { sessionId?: unknown } | null; targets?: unknown; action?: { sessionId?: unknown; targetSessionId?: unknown; kind?: unknown } | null } | undefined;
            // Also check conversation IDs inside nested actions such as version-attach and link-issue.
            const ids = [loose?.sessionId, loose?.target?.sessionId, loose?.action?.sessionId, loose?.action?.targetSessionId,
              ...(Array.isArray(loose?.targets) ? loose.targets.map(item => (item as { sessionId?: unknown } | null)?.sessionId) : [])];
            // Allow snapshot here because the service omits temporary conversations as if absent.
            if (!tempVisible && envelope.request?.kind !== 'snapshot' && ids.some(id => typeof id === 'string' && store.isTemporary(id))) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
            // Never send image versions remotely because they contain large data URLs.
            if (envelope.request?.kind === 'changes' && loose?.action?.kind === 'read-file-version-image') throw new WireError(wire('wireRequests.runtime.imageVersionDesktopOnly'), '그림 버전은 이 컴퓨터의 Lair 앱에서 볼 수 있어.');
            // Reject remote action recording saves because they write to the local workspace.
            if (envelope.request?.kind === 'changes' && loose?.action?.kind === 'save-browser-record') throw new WireError(wire('wireRequests.runtime.browserRecordDesktopOnly'), '브라우저 동작 기록 저장은 이 컴퓨터의 Lair 앱에서 할 수 있어.');
          }
          // Accept maintenance only from the host through the same OS user's management socket. Deny remote origins.
          // read-version-bytes is absent from the gateway allowlist. Remote devices can only use the main process remote:version-copy endpoint.
          // versionBytes applies identical scope checks regardless of origin.
          if (envelope.remote === true && typeof envelope.request?.kind === 'string' && (envelope.request.kind.startsWith('maintenance-') || envelope.request.kind === 'ops-summary' || envelope.request.kind === 'stage-files')) throw new WireError(wire('wireRequests.service.notAllowedRequest'), '허용되지 않은 요청이야.');
          // The one place where reads of an archived conversation wait for its pack. Undefined for every other conversation.
          const opening = service.archive.beforeRead(envelope.request);
          if (opening) await opening;
          const appActionAttach = envelope.appAction === true && envelope.remote !== true;
          // Mark AI attachment origins as ai even for remote calls. Exclude remote calls only from lean responses.
          const aiOrigin = <T>(run: () => Promise<T>): Promise<T> => (envelope.appAction === true ? aiCallScope.run(true, run) : run());
          // Dispatch domains such as notes and capture boards via src/backend/requests. Use synchronous results directly and await only promises.
          // This try also routes synchronous throws to the shared error response below. Unrecognized kinds fall through to the existing chain.
          const requestKind = envelope.request?.kind;
          // Only forAi conversation history requests use paging and summaries. Keep UI requests on the existing dispatch path below.
          // Mobile worktree-list reuses listing logic excluding temporary conversations unless the device has remote temporary viewing access.
          const domainHandler = requestKind === 'worktree-list' ? (request: DomainRequest) => historyForAi.handlers['list-worktrees']({ ...request, hideTemporary: !tempVisible })
            : requestKind === 'list-effects' ? historyForAi.handlers[requestKind]
            : envelope.request?.forAi === true && historyForAi.isAiKind(requestKind) ? historyForAi.handlers[requestKind]
            : typeof requestKind === 'string' && Object.hasOwn(service.domainRequests, requestKind) ? service.domainRequests[requestKind] : undefined;
          // Exclude temporary conversations even from remote reads scanning all conversations, as with forRemote.
          const hideTemporary = envelope.remote === true && !tempVisible && envelope.request?.forAi === true && historyForAi.isAiKind(requestKind);
          const sendKnown = requestKind === 'send' && envelope.remote !== true && envelope.appAction !== true ? envelope.request?.known : undefined;
          const briefCreate = requestKind === 'create-session' && envelope.request?.brief === true && envelope.remote !== true && envelope.appAction !== true;
          const domainResult: unknown = domainHandler ? domainHandler(hideTemporary ? { ...envelope.request!, hideTemporary: true } : envelope.request!) : undefined;
          const value: unknown = domainHandler ? (domainResult instanceof Promise ? await domainResult : domainResult)
            : requestKind === 'session-edits' && !envelope.remote && !envelope.appAction
              ? await runSessionEdits(envelope.request?.items, item => leanScope.run(() => service.handle(item)))
            : envelope.request?.kind === 'status' ? service.status()
            : envelope.request?.kind === 'maintenance-start' ? service.startMaintenance(String(envelope.request.reason ?? ''), envelope.request.stopRunning === true, envelope.request.purpose === 'restore')
            : envelope.request?.kind === 'maintenance-status' ? service.maintenanceStatus(String(envelope.request.maintenanceId ?? ''))
            : envelope.request?.kind === 'maintenance-cancel' ? service.cancelMaintenance(String(envelope.request.maintenanceId ?? ''))
            : envelope.request?.kind === 'ops-summary' ? service.opsSummary()
            // The main process already logged this error known only to it.
            : envelope.request?.kind === 'record-app-error' ? (recordAppError(envelope.request.source, String(envelope.request.message ?? '')), null)
            // For local AI app action attachment envelopes return only { ok, sessionId, attachments } instead of the full Snapshot. Exclude remote origins.
            : envelope.request?.kind === 'import-files' ? (appActionAttach
              ? await service.attachedForAppAction(envelope.request.sessionId, () => service.importFiles(envelope.request!.sessionId, envelope.request!.paths, envelope.request!.uploadId))
              : await aiOrigin(() => service.importFiles(envelope.request!.sessionId, envelope.request!.paths, envelope.request!.uploadId)))
            // Stage files for multi-conversation sends. Only the main process sends this envelope, so remote origins are blocked above.
            : envelope.request?.kind === 'stage-files' ? await service.multiSend.stageFiles({ stageId: envelope.request.stageId, paths: envelope.request.paths, bytes: envelope.request.bytes, name: envelope.request.name })
            : envelope.request?.kind === 'find-upload' ? service.findUpload(envelope.request.sessionId, envelope.request.uploadId)
            : envelope.request?.kind === 'import-image' ? (appActionAttach
              ? await service.attachedForAppAction(envelope.request.sessionId, () => service.importImage(envelope.request!.sessionId, envelope.request!.bytes, envelope.request!.name))
              : await aiOrigin(() => service.importImage(envelope.request!.sessionId, envelope.request!.bytes, envelope.request!.name)))
            : envelope.request?.kind === 'import-text' ? (appActionAttach
              ? await service.attachedForAppAction(envelope.request.sessionId, () => service.importText(envelope.request!.sessionId, envelope.request!.name, envelope.request!.text))
              : await aiOrigin(() => service.importText(envelope.request!.sessionId, envelope.request!.name, envelope.request!.text)))
            : envelope.request?.kind === 'save-draft' ? service.saveDraft(envelope.request.sessionId, envelope.request.text, envelope.request.expectedRevision)
            : envelope.request?.kind === 'preview-file' ? await service.previewFile(envelope.request.target)
            // Validate the file library thumbnail source. The main process generates the thumbnail.
            : envelope.request?.kind === 'thumbnail-source' ? await service.thumbnailSource(envelope.request.target, envelope.request.bytes === true)
            : envelope.request?.kind === 'read-handoff' ? service.readHandoff(envelope.request.sessionId, envelope.request.turnId)
            : envelope.request?.kind === 'read-compaction' ? service.readCompaction(envelope.request.sessionId, envelope.request.compactionId)
            : envelope.request?.kind === 'read-delegation' ? service.readDelegation(envelope.request.sessionId, envelope.request.delegationId)
            : envelope.request?.kind === 'read-delivery' ? service.readTurnText(envelope.request.sessionId, envelope.request.turnId, 'delivery')
            : envelope.request?.kind === 'search-sessions' ? (
              await (envelope.remote === true ? service.search.searchSessionsSliced(envelope.request.query, undefined, envelope.request.offset, Boolean(envelope.request.aiRead)) : service.search.searchSessionsLatest(envelope.request.query, envelope.request.offset, Boolean(envelope.request.aiRead))))
            : envelope.request?.kind === 'find-in-session' ? (service.search.findInSession(envelope.request.sessionId, envelope.request.query))
            : envelope.request?.kind === 'changes' ? await aiOrigin(() => service.changes(envelope.request!.action))
            : envelope.request?.kind === 'project-files' ? await service.projectFiles(envelope.request.action)
            : envelope.request?.kind === 'terminal-launch-guard' ? service.terminalLaunchGuard(envelope.request.sessionId)
            : envelope.request?.kind === 'terminal-launch' ? await service.terminalLaunch(envelope.request.sessionId)
            : envelope.request?.kind === 'terminal-closed' ? service.terminalClosed(envelope.request.sessionId)
            : envelope.request?.kind === 'terminal-exited' ? service.terminalExited(envelope.request.sessionId, envelope.request.run)
            : envelope.request?.kind === 'file-info' ? await service.fileInfo(envelope.request.target)
            : envelope.request?.kind === 'read-version-bytes' ? await service.versionBytes(envelope.request.folder, envelope.request.path, envelope.request.versionId)
            : envelope.request?.kind === 'session-state' ? sessionStateFor(envelope.request, envelope.remote === true)
            : envelope.request?.kind === 'session-turns' ? await sessionTurnsFor(envelope.request)
            : envelope.request?.kind === 'list-workspace-files' ? await service.listWorkspaceFiles(envelope.request.scope, envelope.request.query)
            : envelope.request?.kind === 'watch-workspace' ? watchWorkspace(envelope.request.scope, subscriberOf(envelope.request.subscriber), envelope.request.connectionId)
            : envelope.request?.kind === 'watch-file' ? await watchFile(envelope.request.target, subscriberOf(envelope.request.subscriber), envelope.remote === true, envelope.request.connectionId)
            : envelope.request?.kind === 'unwatch-connection' && envelope.request.connectionId ? unwatchRemotePages(envelope.request.connectionId)
            : envelope.request?.kind === 'unwatch-remote-pages' ? unwatchRemotePages()
            : envelope.request?.kind === 'list-session-files' ? await service.listSessionFiles(envelope.request.sessionId, envelope.request.filter)
            : envelope.request?.kind === 'list-file-sessions' ? service.listFileSessions()
            : envelope.request?.kind === 'remove-unused-files' ? await service.removeUnusedFiles(envelope.request.targets)
            : envelope.request?.kind === 'attach-workspace-files' ? (appActionAttach
              ? await service.attachedForAppAction(envelope.request.sessionId, () => service.attachWorkspaceFiles(envelope.request!.sessionId, envelope.request!.paths))
              : await aiOrigin(() => service.attachWorkspaceFiles(envelope.request!.sessionId, envelope.request!.paths)))
            : envelope.request?.kind === 'backup-records' ? await service.backupRecords(envelope.request.destination, envelope.request.announceFolder === true
              ? folder => port.postMessage({ kind: 'backup-folder', id: envelope.id, folder }) : undefined)
            : envelope.request?.kind === 'inspect-lair-import' ? await service.inspectLairImport(envelope.request.folder, envelope.request.uploads)
            : envelope.request?.kind === 'import-lair' ? await service.importLair(envelope.request.folder, envelope.request.uploads)
            // A local window that sent its fingerprints gets the full state once, with reused list rows, instead of a fresh copy of every row.
            : sendKnown !== undefined ? (await leanScope.run(() => service.handle(envelope.request, { sentFrom: readSentFrom(envelope.sentFrom) })),
              service.snapshot(envelope.request!.sessionId, undefined, false, undefined, true))
            // The local composer reads only the new conversation and its draft. The list row follows with the next full state.
            : briefCreate ? newSessionReply(await leanScope.run(() => service.handle(envelope.request, { sentFrom: readSentFrom(envelope.sentFrom) })))
            // Read sentFrom and appAction only from the envelope. Ignore identically named request body fields.
            : await service.handle(envelope.request, { remote: envelope.remote === true, tempVisible, sentFrom: readSentFrom(envelope.sentFrom), appAction: envelope.appAction === true });
          // Filter direct remote responses (attachments, drafts, etc.) as in service.handle. Reapplying the filter to handle results is harmless.
          // Connections with temporary viewing access retain temporary conversations but still exclude Codex sandbox recovery commands.
          const filtered = envelope.remote === true ? service.forRemoteDevice(value as never, tempVisible) : value;
          // Set sessionsComplete only here on filtered snapshot responses
          // for local requests or connections allowed to see temporary conversations, and only while the trash is empty: conversations in it can come back.
          // Only with this flag does theme-targets.ts pruneGoneTargets treat unlisted conversations as deleted when cleaning up backgrounds.
          const complete = envelope.request?.kind === 'snapshot'
            && (envelope.remote !== true || tempVisible) && filtered !== null && typeof filtered === 'object'
            && Array.isArray((filtered as Partial<Snapshot>).sessions)
            && !service.trash.trash.sessions.size;
          const delivered: unknown = complete ? { ...(filtered as Snapshot), sessionsComplete: true } : filtered;
          // Compute full-state deltas on final filtered values only for snapshot and local send requests with known. Leave all other requests unchanged.
          const known = envelope.request?.kind === 'snapshot' ? envelope.request.known : sendKnown;
          const answered: unknown = known !== undefined ? diffSnapshot(delivered as Snapshot, known) : delivered;
          // Shallow-copy the sequence into the final filtered delta result because remote connections discard outer fields. Use start sequence for reads and post-processing sequence for metadata changes.
          const answeredKind = envelope.request?.kind;
          const stamped = answered === null || typeof answered !== 'object' || Array.isArray(answered) ? answered
            : answeredKind === 'snapshot' || answeredKind === 'session-state' ? { ...answered, changeEpoch, changeSeq: startSeq }
            : typeof answeredKind === 'string' && CHANGE_WAIT_KINDS.includes(answeredKind) ? { ...answered, changeEpoch, afterChangeSeq: changeSeq }
            : answered;
          const read = envelope.request;
          let outgoing = stamped;
          if (read?.localKnown && startSeq === changeSeq && !envelope.remote && read.records == null
              && (answeredKind === 'session-state' || answeredKind === 'snapshot') && stamped) {
            const state = stamped as Snapshot;
            if (read.known == null) {
              outgoing = localDiff.encode(state, read.localKnown, read.turnLimit);
            } else if (answeredKind === 'snapshot' && state.snapshotDiff && state.session && !state.turnOrder) {
              // The list already contains fingerprint deltas. Pass only conversations retaining complete requests to the local baseline.
              const { sessions, ...withoutList } = state;
              outgoing = { ...localDiff.encode(withoutList, read.localKnown, read.turnLimit), sessions };
            }
          }
          const response = outgoing && (answeredKind === 'snapshot' || answeredKind === 'session-state')
            ? packOlderIds(outgoing as SessionState, read?.localKnown ?? (answeredKind === 'snapshot' ? read?.known : read?.records))
            : outgoing;
          port.postMessage({ kind: 'response', id: envelope.id, value: response });
        }
      } catch (error) {
        // Draft conflicts include raw JSON text. Return it unchanged to the UI but log only the header.
        const loggable = (message: string): string => message.replace(/^(LAIR_[A-Z_]+):\{[\s\S]*$/, '$1');
        const kind = typeof envelope.request?.kind === 'string' ? envelope.request.kind.slice(0, 60) : '알 수 없는 요청';
        // Log request kind. For expected rejections log only the code on a rejection line. For other failures log the first line plus call site for programming errors.
        const refused = logRequestFailure(kind, error, loggable, value => value instanceof SendReceiptPendingError);
        // Keep current-run app errors in memory only for diagnostics.
        // Exclude expected rejections and cancellations from app errors while retaining rejection lines in the log.
        if (!refused) recordAppError(envelope.request?.kind, loggable(error instanceof Error ? error.message : String(error)), wireOf(error));
        port.postMessage({ kind: 'response', id: envelope.id, error: error instanceof Error ? error.message : String(error), ...errorCode(error),
          ...(envelope.request?.kind === 'backup-records' ? backupFields(error) : {}),
          rejectedSend: envelope.request?.kind === 'send' && !(error instanceof SendReceiptPendingError) });
      }
    })();
  });
  startupRecord.stage('ready');
  port.postMessage({ kind: 'ready', node: readyMeta.node, pid: readyMeta.pid });
}
