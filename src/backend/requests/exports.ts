// Conversation exports and diagnostics.
// The runtime dispatches via exportHandlers. Use closures, local functions and deps without service or runtime imports. Diagnostics reads only four settings.
import { randomUUID } from 'node:crypto';
import { effectiveAutoCompact } from '../context-cap';
import { release } from 'node:os';
import { isAbsolute } from 'node:path';
import { DIAGNOSTICS_SECTIONS, ENGINE_IDS, ENGINE_LABELS, LAIR_ORIGIN, type Attachment, type Diagnostics, type EngineId, type EngineInfo, type FileExport, type Session, type WorkspaceState, type Snapshot } from '../../shared/contracts';
import type { Delegation } from '../../shared/delegation-types';
import type { UiLanguage } from '../../shared/i18n/core';
import { wire, WireError } from '../../shared/i18n/wire';
import { originLabel } from '../engine-names';
import { queueOf } from '../live-copies';
import { refusedBeforeWrite, SAVE_REFUSED } from '../save-commit';
import { sessionExportName, sessionMarkdown } from '../session-export';
import { buildDiagnosticsText, type DiagnosticsInput, type FailureWriter } from '../diagnostics';
import { browserRecordFile, browserRecordName, browserRecordTurn } from '../browser-record';
import { readLogTail } from '../app-log';
import { startupRecord } from '../startup-record';
import { turnCount } from '../turn-facts';
import type { SessionStore, AppSettings } from '../store';
import type { McpServerConfig } from '../../shared/contracts';
import { alignOffset, fitSlice, offsetOf } from './ai-result';
import type { DomainHandlers } from './types';

export type CopyTarget = { sessionId: string | null; file: Attachment | { path: string }; root?: string };

/** Call service-supplied arrow functions on demand with read-only access to four diagnostic settings. */
export interface ExportDeps {
  /** Look up a conversation via sessions.get. */
  session(id: string): Session | undefined;
  /** Copy with actions, approvals and delivered text populated. Fall back to session. */
  sessionWithDetails?(id: string): Session | undefined;
  /** Conversation memory text from store.commonMemory.listSession. Omit the export section if unavailable. */
  sessionMemories?(sessionId: string): string[];
  /** Delegation with archived instructions and results restored from viewDelegation. Fall back to recorded text. */
  delegationView?(sessionId: string, item: Delegation): Delegation;
  /** Local app UI language via newChatLanguage(). */
  screenLanguage(): UiLanguage;
  /** Iterate sessions.values() without copying. */
  sessionList(): Iterable<Session>;
  /** Read the service closing flag. */
  closing(): boolean;
  /** Read the exporting lock shared by notes, copy saves, workspace changes and shutdown. */
  exporting(): boolean;
  /** Acquire or release the exporting lock. */
  setExporting(value: boolean): void;
  /** Write text to the selected location via files.exportText, shared with notes. */
  exportText(destination: string, text: string | Buffer, saveTarget?: unknown): Promise<FileExport>;
  /** Read the unused file cleanup flag. */
  cleaning(): boolean;
  /** Resolve copy targets via resolvedTarget(value, false, true). Open originals here for untracked copies and project resources. */
  copyTarget(value: unknown): Promise<CopyTarget>;
  /** Copy via filesFor(sessionId).exportCopy under a caller-held lock. */
  exportCopy(target: CopyTarget, destination: string, insideOnly: boolean, saveTarget?: unknown): Promise<FileExport>;
  /** Engine status from engineInfo[id]. */
  engineInfo(id: EngineId): EngineInfo;
  /** Data directory from store.directory. */
  storeDirectory(): string;
  /** Unmodified store.health() result. */
  storeHealth(): ReturnType<SessionStore['health']>;
  /** Folder count from folders.size. */
  folderCount(): number;
  /** Pending result count from pendingResults.size. */
  pendingResultCount(): number;
  /** Current storageError message or an empty string. */
  storageError(): string;
  /** New chat defaults via newChatDefault(). */
  newChatDefault(): Snapshot['newChatDefault'];
  /** Delegation settings via delegationPolicy.setting(). */
  delegationSetting(): Snapshot['delegation'];
  /** Read current MCP configuration via mcpRequests.servers() on every call. */
  mcpServers(): McpServerConfig[];
  /** Only path and pendingPath from the service workspace. */
  workspace(): Pick<WorkspaceState, 'path' | 'pendingPath'>;
  /** Diagnostics has read-only access to autoCompactTokens, osNotifications, claudeUserMcp and codexUserMcp. */
  diagnosticsSettings(): Readonly<Pick<AppSettings, 'autoCompactTokens' | 'osNotifications' | 'claudeUserMcp' | 'codexUserMcp'>>;
}

const EMPTY_FAILURES: readonly never[] = [];

interface RecentFailure<T> { at: string; item: T; session: Session }

/** Keep the latest 20 per type, preserving read order for ties. */
function keepRecentFailure<T>(list: RecentFailure<T>[], at: string, item: T, session: Session): void {
  if (!list.length) {
    list.push({ at, item, session });
    return;
  }
  const limit = 20;
  if (list.length === limit) {
    if (at.localeCompare(list[limit - 1].at) <= 0) return;
    list.pop();
  }
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (at.localeCompare(list[mid].at) > 0) high = mid;
    else low = mid + 1;
  }
  list.splice(low, 0, { at, item, session });
}

export function createExportRequests(deps: ExportDeps) {
  /** Cache the latest five generated reports and save their exact text by ID. */
  const diagnosticsTexts = new Map<string, string>();
  startupRecord.countWith(() => {
    let chats = 0;
    let requests = 0;
    for (const session of deps.sessionList()) if (!session.temporary) { chats++; requests += turnCount(session); }
    return { chats, requests };
  });

  /** Default filename for the save dialog. */
  function sessionExportInfo(sessionId: unknown): { name: string } {
    const session = typeof sessionId === 'string' ? deps.session(sessionId) : undefined;
    if (!session) throw new WireError(wire('wireWork.export.sessionMissing'));
    if (session.temporary) throw new WireError(wire('wireWork.export.temporary'));
    return { name: sessionExportName(session, new Date(), deps.screenLanguage()) };
  }

  /** Resolve the allowed artwork upload workspace without a snapshot. Return null for missing or temporary conversations. Like session-export-info, this string-only lookup is internal to main process backend-link, outside AppRequest, input readers, REQUEST_POLICY and app actions. The gateway rejects unlisted kinds. */
  function sessionWorkFolder(sessionId: unknown, turnId?: unknown): { path: string | null; outputFolder?: string } {
    const session = typeof sessionId === 'string' ? deps.session(sessionId) : undefined;
    if (!session || session.temporary) return { path: null };
    const turn = typeof turnId === 'string'
      ? session.turns.find(item => item.id === turnId) : undefined;
    return { path: session.projectPath || null, outputFolder: turn?.execution?.outputFolder };
  }

  /** Conversations whose copies lie in the data folder. */
  function savedChats(): string[] { return [...deps.sessionList()].filter(session => !session.temporary).map(session => session.id); }

  /** Export every request regardless of UI windowing to one Markdown file. Serialize writes as for copy saves. */
  async function exportSession(sessionId: unknown, destination: unknown, saveTarget?: unknown): Promise<FileExport> {
    if (deps.closing() || deps.exporting()) throw new WireError(wire('wireWork.save.exportLocked'), undefined, SAVE_REFUSED);
    const session = typeof sessionId === 'string' ? (deps.sessionWithDetails ?? deps.session)(sessionId) : undefined;
    if (!session) throw new WireError(wire('wireWork.export.sessionMissing'), undefined, SAVE_REFUSED);
    if (session.temporary) throw new WireError(wire('wireWork.export.temporary'), undefined, SAVE_REFUSED);
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 32768 || destination.includes('\0')) {
      throw new WireError(wire('wireWork.export.targetAgain'), undefined, SAVE_REFUSED);
    }
    deps.setExporting(true);
    try { return await deps.exportText(destination, sessionMarkdown(session, new Date(), deps.sessionMemories?.(session.id) ?? [], deps.screenLanguage(), item => deps.delegationView?.(session.id, item).task, session.temporary ? undefined : deps.storeDirectory(), savedChats()), saveTarget); }
    finally { deps.setExporting(false); }
  }

  /** Default delegation filename combines 40 filename-safe characters from the first instruction line, a hyphen and the first 8 ID characters. */
  function delegationExportInfo(sessionId: unknown, delegationId: unknown): { name: string } {
    const item = typeof sessionId === 'string' && typeof delegationId === 'string' ? deps.session(sessionId)?.delegations?.find(entry => entry.id === delegationId) : undefined;
    if (!item) throw new WireError(wire('wireWork.export.delegationMissing'));
    const head = item.id.slice(0, 8);
    const title = (deps.delegationView?.(sessionId as string, item).task ?? item.task).split(/\r?\n/, 1)[0].slice(0, 40)
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim();
    return { name: title ? `${title}-${head}.md` : `delegation-${head}.md` };
  }

  /** Export full delegation results to Markdown with the same checks and lock as conversation export. */
  async function exportDelegation(sessionId: unknown, delegationId: unknown, destination: unknown, saveTarget?: unknown): Promise<FileExport> {
    if (deps.closing() || deps.exporting()) throw new WireError(wire('wireWork.save.exportLocked'), undefined, SAVE_REFUSED);
    const session = typeof sessionId === 'string' ? deps.session(sessionId) : undefined;
    if (!session) throw new WireError(wire('wireWork.export.sessionMissing'), undefined, SAVE_REFUSED);
    if (session.temporary) throw new WireError(wire('wireWork.export.temporary'), undefined, SAVE_REFUSED);
    const found = typeof delegationId === 'string' ? session.delegations?.find(entry => entry.id === delegationId) : undefined;
    if (!found) throw new WireError(wire('wireWork.export.delegationMissing'), undefined, SAVE_REFUSED);
    const shown = deps.delegationView?.(session.id, found) ?? found;
    // For unfinished delegations without results, save the partial answer verbatim as in the results panel.
    const text = shown.result === undefined && shown.status !== 'completed' && shown.partialResult ? shown.partialResult : shown.result;
    if (!text || !text.trim()) throw new WireError(wire('wireWork.export.delegationEmpty'), undefined, SAVE_REFUSED);
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 32768 || destination.includes('\0')) {
      throw new WireError(wire('wireWork.export.targetAgain'), undefined, SAVE_REFUSED);
    }
    deps.setExporting(true);
    try { return await deps.exportText(destination, text, saveTarget); }
    finally { deps.setExporting(false); }
  }

  /** Default browser action history filename. Reject temporary conversations as for conversation exports. */
  async function browserRecordExportInfo(sessionId: unknown, turnId: unknown): Promise<{ name: string }> {
    const session = typeof sessionId === 'string' ? deps.session(sessionId) : undefined;
    if (session?.temporary) throw new WireError(wire('wireWork.export.temporary'));
    const found = browserRecordTurn(session, turnId);
    return { name: browserRecordName(found.turn) };
  }

  /** Write browser action history to one new file with conversation export locking, validation and return values. */
  async function exportBrowserRecord(sessionId: unknown, turnId: unknown, destination: unknown): Promise<FileExport> {
    if (deps.closing() || deps.exporting()) throw new WireError(wire('wireWork.save.exportLocked'), undefined, SAVE_REFUSED);
    const session = typeof sessionId === 'string' ? deps.session(sessionId) : undefined;
    if (session?.temporary) throw new WireError(wire('wireWork.export.temporary'), undefined, SAVE_REFUSED);
    const found = browserRecordTurn(session, turnId);
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 32768 || destination.includes('\0')) {
      throw new WireError(wire('wireWork.export.targetAgain'), undefined, SAVE_REFUSED);
    }
    deps.setExporting(true);
    try {
      const file = await browserRecordFile({ directory: deps.storeDirectory(), language: deps.screenLanguage() }, found.session.id, found.turn);
      return await deps.exportText(destination, file.bytes);
    } finally { deps.setExporting(false); }
  }

  // Share accessors across requests and read only selected values per request.
  class DiagnosticSnapshot implements DiagnosticsInput {
    readonly sections: DiagnosticsInput['sections'];
    readonly language: UiLanguage;
    readonly now: Date;
    statuses?: Record<string, number>;
    failureKinds?: Record<string, number>;
    turnFailures?: RecentFailure<Session['turns'][number]>[];
    delegationFailures?: RecentFailure<Delegation>[];
    compactionFailures?: RecentFailure<NonNullable<Session['compactions']>[number]>[];
    sessions = 0;
    turns = 0;
    queued = 0;
    held = 0;

    constructor(chosen: DiagnosticsInput['sections'], language: UiLanguage) {
      this.sections = chosen;
      this.language = language;
      const storage = chosen.includes('storage');
      const failures = chosen.includes('failures');
      // Exclude temporary conversations from both metrics and raw errors.
      // Index inner arrays because per-conversation for...of iterators in this generator doubled heap use at 300 conversations.
      for (const session of storage || failures ? deps.sessionList() : EMPTY_FAILURES) {
        if (session.temporary) continue;
        if (storage) {
          this.sessions++;
          const queue = queueOf(session) ?? EMPTY_FAILURES;
          for (let q = 0; q < queue.length; q++) {
            if (queue[q].state !== 'held') this.queued++; else this.held++;
          }
        }
        const turnList = session.turns;
        for (let t = 0; t < turnList.length; t++) {
          const turn = turnList[t];
          if (storage) {
            this.turns++;
            const statuses: Record<string, number> = this.statuses ??= {};
            statuses[turn.status] = (statuses[turn.status] ?? 0) + 1;
            if (turn.status === 'failed') {
              const kinds: Record<string, number> = this.failureKinds ??= {};
              const key = turn.failure ?? 'other';
              kinds[key] = (kinds[key] ?? 0) + 1;
            }
          }
          if (!failures) continue;
          if (turn.status !== 'failed' && turn.status !== 'interrupted' && turn.status !== 'unknown') continue;
          keepRecentFailure(this.turnFailures ??= [], turn.completedAt ?? turn.createdAt, turn, session);
        }
        if (!failures) continue;
        const delegations = session.delegations ?? EMPTY_FAILURES;
        for (let d = 0; d < delegations.length; d++) {
          const item = delegations[d];
          if (item.status !== 'failed' && item.status !== 'timeout' && item.status !== 'interrupted' && item.status !== 'unknown') continue;
          keepRecentFailure(this.delegationFailures ??= [], item.completedAt ?? item.createdAt, item, session);
        }
        const compactions = session.compactions ?? EMPTY_FAILURES;
        for (let c = 0; c < compactions.length; c++) {
          const item = compactions[c];
          if (item.status !== 'failed' && item.status !== 'interrupted' && item.status !== 'unknown') continue;
          keepRecentFailure(this.compactionFailures ??= [], item.completedAt ?? item.createdAt, item, session);
        }
      }
      this.now = new Date();
    }

    get app() {
      const versions = process.versions as NodeJS.ProcessVersions & { electron?: string; chrome?: string };
      return { version: process.env.LAIR_NEXT_APP_VERSION ?? '', packaged: process.env.LAIR_NEXT_PACKAGED === '1',
        chrome: versions.chrome, node: versions.node, platform: process.platform, release: release(), osVersion: process.env.LAIR_NEXT_OS_VERSION ?? '',
        arch: process.arch, locale: process.env.LAIR_NEXT_LOCALE ?? '', uptimeSeconds: process.uptime(), startups: startupRecord.list() };
    }
    get engines() {
      return ENGINE_IDS.map(id => ({ label: ENGINE_LABELS[id], info: deps.engineInfo(id) }));
    }
    get storage() {
      return { dataDir: deps.storeDirectory(), ...deps.storeHealth(), sessions: this.sessions, turns: this.turns, folders: deps.folderCount(), queued: this.queued, held: this.held,
        pendingResults: deps.pendingResultCount(), storageError: deps.storageError(), statuses: this.statuses ?? {}, failureKinds: this.failureKinds ?? {} };
    }
    failures(writer: FailureWriter) {
      for (const { at, item, session } of this.turnFailures ?? EMPTY_FAILURES) {
        // Attribute imported requests to production Lair because execution metadata is absent.
        const source = item.execution?.engine ?? (session.importedFrom?.source === 'lair' ? LAIR_ORIGIN : session.engine ?? 'codex');
        writer.failure(at, 'turn', originLabel(source, this.language), item.execution?.model, item.status, item.failure, item.error);
      }
      for (const { at, item } of this.delegationFailures ?? EMPTY_FAILURES) {
        writer.failure(at, 'delegation', item.engine ? originLabel(item.engine, this.language) : null,
          item.model, item.status, undefined, item.error ?? item.unknownReason);
      }
      for (const { at, item } of this.compactionFailures ?? EMPTY_FAILURES) {
        writer.failure(at, item.restart ? 'restart' : item.kind === 'summary' ? 'summary' : 'compaction',
          originLabel(item.engine, this.language), item.model, item.status, undefined, item.error);
      }
    }
    get settings() {
      const newChat = deps.newChatDefault();
      const settings = deps.diagnosticsSettings();
      const servers = deps.mcpServers();
      let enabled = 0;
      for (const server of servers) if (server.enabled) enabled++;
      return { newChat: `${ENGINE_LABELS[newChat.engine]} ${newChat.model}`, autoCompact: effectiveAutoCompact(settings.autoCompactTokens),
        delegation: deps.delegationSetting().enabled, notifications: settings.osNotifications, claudeUserMcp: settings.claudeUserMcp === true,
        mcp: { servers: servers.length, enabled, codexUserMcp: settings.codexUserMcp !== false } };
    }
    get workspace() { return deps.workspace(); }
    get log() { return readLogTail(deps.storeDirectory(), 200); }
  }

  function readDiagnostics(chosen: DiagnosticsInput['sections'], language: UiLanguage) {
    return new DiagnosticSnapshot(chosen, language);
  }

  /** Build selected diagnostics using only states, counts and first error lines without reading conversation text. */
  function buildDiagnostics(sections: unknown): Diagnostics {
    if (!Array.isArray(sections)) throw new WireError(wire('wireWork.export.sectionsAgain'));
    const built = buildDiagnosticsText(sections, deps.screenLanguage(), readDiagnostics);
    const id = randomUUID();
    diagnosticsTexts.set(id, built.text);
    for (const key of diagnosticsTexts.keys()) {
      if (diagnosticsTexts.size <= 5) break;
      diagnosticsTexts.delete(key);
    }
    return { id, text: built.text, sections: built.sections, redactions: built.redactions };
  }

  /**
   * For app.build-diagnostics with forAi and an ID, page cached text from offset before validation or regeneration. Request rebuilding if absent from the last five.
   * Without an ID, generate once and include id, sections and redactions on the first page. Reuse for continuation.
   */
  function buildDiagnosticsForAi(id: unknown, sections: unknown, offset: unknown): Record<string, unknown> {
    const from = offsetOf(offset);
    if (id !== undefined && id !== null) {
      const text = typeof id === 'string' ? diagnosticsTexts.get(id) : undefined;
      if (text === undefined) throw new WireError(wire('wireWork.aiResult.diagnosticsGone'), '진단 자료를 찾지 못했습니다(최근 5개만 보관합니다). id 없이 다시 만드세요.');
      const start = alignOffset(text, from);
      const build = (body: string, end: number) => ({ id, offset: start, end, total: text.length, ...(end < text.length ? { nextOffset: end } : {}), text: body });
      const { body, end } = fitSlice(text, start, build);
      return build(body, end);
    }
    const built = buildDiagnostics(sections === undefined || sections === null ? DIAGNOSTICS_SECTIONS.filter(item => item.on).map(item => item.id) : sections);
    const build = (body: string, end: number) => ({ id: built.id, sections: built.sections, redactions: built.redactions, offset: 0, end, total: built.text.length,
      ...(end < built.text.length ? { nextOffset: end } : {}), text: body });
    const { body, end } = fitSlice(built.text, 0, build);
    return build(body, end);
  }

  /** Serialize report writes as for conversation exports. Permit overwrite only with a saveTarget from the local save dialog. */
  async function saveDiagnostics(id: unknown, destination: unknown, saveTarget?: unknown): Promise<FileExport> {
    if (deps.closing() || deps.exporting()) throw new WireError(wire('wireWork.save.exportLocked'), undefined, SAVE_REFUSED);
    const text = typeof id === 'string' ? diagnosticsTexts.get(id) : undefined;
    if (text === undefined) throw new WireError(wire('wireWork.export.diagnosticsMissing'), undefined, SAVE_REFUSED);
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 32768 || destination.includes('\0')) {
      throw new WireError(wire('wireWork.export.targetAgain'), undefined, SAVE_REFUSED);
    }
    deps.setExporting(true);
    try { return await deps.exportText(destination, text, saveTarget); }
    finally { deps.setExporting(false); }
  }

  /** With insideOnly, remote copies must remain within the workspace root if inside at lookup time. */
  async function exportFile(value: unknown, destination: unknown, insideOnly = false, saveTarget?: unknown): Promise<FileExport> {
    if (deps.closing() || deps.exporting()) throw new WireError(wire('wireWork.save.exportLocked'), undefined, SAVE_REFUSED);
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 32768 || destination.includes('\0')) {
      throw new WireError(wire('wireWork.export.targetAgain'), undefined, SAVE_REFUSED);
    }
    // Avoid overlapping cleanup so copies being deleted cannot be saved.
    if (deps.cleaning()) throw new WireError(wire('wireWork.save.cleaningLocked'), undefined, SAVE_REFUSED);
    deps.setExporting(true);
    try {
      const target = await deps.copyTarget(value).catch(refusedBeforeWrite);
      return await deps.exportCopy(target, destination, insideOnly, saveTarget);
    } finally { deps.setExporting(false); }
  }

  // The runtime calls these five functions through exportHandlers. Keep the report Map private to this closure.
  return {
    sessionExportInfo,
    sessionWorkFolder,
    exportSession,
    delegationExportInfo,
    exportDelegation,
    browserRecordExportInfo,
    exportBrowserRecord,
    buildDiagnostics,
    buildDiagnosticsForAi,
    saveDiagnostics,
    exportFile,
  };
}

export type ExportRequests = ReturnType<typeof createExportRequests>;

export type ExportKind = 'session-export-info' | 'session-work-folder' | 'export-session' | 'delegation-export-info' | 'export-delegation' | 'browser-record-export-info' | 'export-browser-record' | 'build-diagnostics' | 'save-diagnostics' | 'export-file';

/** Handlers preserve runtime.ts arguments and returns. The runtime awaits promises. */
export function exportHandlers(x: ExportRequests): DomainHandlers<ExportKind> {
  return {
    'session-export-info': request => x.sessionExportInfo(request.sessionId),
    'session-work-folder': request => x.sessionWorkFolder(request.sessionId, request.turnId),
    'export-session': request => x.exportSession(request.sessionId, request.destination, request.saveTarget),
    'delegation-export-info': request => x.delegationExportInfo(request.sessionId, request.delegationId),
    'export-delegation': request => x.exportDelegation(request.sessionId, request.delegationId, request.destination, request.saveTarget),
    'browser-record-export-info': request => x.browserRecordExportInfo(request.sessionId, request.turnId),
    'export-browser-record': request => x.exportBrowserRecord(request.sessionId, request.turnId, request.destination),
    'build-diagnostics': request => request.forAi === true ? x.buildDiagnosticsForAi(request.id, request.sections, request.offset) : x.buildDiagnostics(request.sections),
    'save-diagnostics': request => x.saveDiagnostics(request.diagnosticsId, request.destination, request.saveTarget),
    'export-file': request => x.exportFile(request.target, request.destination, request.insideOnly === true, request.saveTarget),
  };
}
