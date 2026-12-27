// Register selected folders as projects and fork conversations to resume them in Lair.
// Depend only on WorkRunDeps and return codes without UI text.
// Run one migration at a time in folder order. Check cancellation between folders and conversations. Read and write progress via migrate_runs and migrate_items.
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import type { Session } from '../../shared/contracts';
import { ENGINE_IMPORT_ENGINES, type EngineImportEngine } from '../../shared/engine-import';
import { MCP_SOURCES, type McpSourceKind } from '../../shared/mcp-types';
import { wire, wireLocal, wireOf } from '../../shared/i18n/wire';
import type {
  MigrateHistoryView, MigrateItemCode, MigrateItemView, MigrateMovedChat, MigrateOutcome, MigrateRunState, MigrateRunSummary, MigrateRunView,
  MigrateThreadRow, MigrateThreadsView, MigrateUndoCode, MigrateUndoPreview, MigrateUndoResult, MigrateFirstWorkRequest, MigrateFirstWorkResult, MigrateWorkRunRequest, MigrateWorkRunResult, WorkScanOther, WorkScanRow,
  MigrateRulesApplyRequest, MigrateRulesApplyResult, RuleToolId, RuleWriteAction,
  MemoryPasteApp, MemoryToolId, MigrateMemoryApplyRequest, MigrateMemoryApplyResult, MigrateMemoryOrigin, MigrateMemoryPasteView, MigrateMemoryScanView, MigrateSuggestAddRow,
} from '../../shared/requests/migrate';
import { MEMORY_PASTE_APPS } from '../../shared/requests/migrate';
import type { CommonRulesResult } from '../../shared/rules-types';
import {
  EngineImportError, IMPORT_LIMITS, findSource, importSources, listExternal, makeCodexRunDeps, boundSessionIndex,
  type ImportReadOptions, type ImportSource, type ImportSourceDeps,
} from '../engine-import';
import { canonicalPath } from '../broad-scope';
import { isPublicEngine } from '../../logic/engines';
import { comparePaths } from '../path-compare';
import { sensitivePath } from '../sensitive-paths';
import type { MigrateItemCompletion, MigrateItemRow, MigrateLedger, MigrateRunRow } from '../store-migrate';
import { createArchive } from './archive';
import { setArchiveFactsReader } from './archive-facts';
import { createWorkCheckup } from './work-checkup';
import { createWorkMcp, type WorkMcpPort } from './work-mcp';
import { createWorkMemory } from './work-memory';
import { createWorkRules, type WorkRulesPort } from './work-rules';
import { createWorkUndo, threadBaseline, type WorkUndoDeps, type WorkUndoSettings } from './work-undo';

/** Run items per page. */
const ITEMS_PAGE = 200;
/** History entries per page. */
const HISTORY_PAGE = 50;
/** Conversations per expanded page. */
const THREADS_PAGE = 200;

/** Dependencies for sources, conversation lists, ledger access, scan row lookup, project registration and opening conversations. */
export interface WorkRunDeps extends ImportSourceDeps {
  sessionList(): Iterable<Session>;
  isTemporary(id: string): boolean;
  /** Find a conversation by ID. */
  session(id: string): Session | undefined;
  /** Ledger storage may throw after closing. */
  ledger(): MigrateLedger;
  /** Look up a row by scan and row IDs, returning undefined if absent. */
  lineOf(scanId: string, rowId: string): WorkScanRow | undefined;
  /** Is an app workspace already set? Initial setup requires none. */
  hasWorkspace(): boolean;
  /** Trust this folder using first-run trust logic. Throw on refusal. */
  trustFirstFolder(path: string): Promise<unknown>;
  /** Register the folder or return its existing project via ensureProject in requests/projects.ts. */
  ensureProject(path: string, trust: boolean): { project: { id: string; path: string }; created: boolean };
  /** Registered project ID for this path during recovery. */
  projectIdOfPath(path: string): string | undefined;
  projectExists(projectId: string): boolean;
  /** Is the engine executable available locally? */
  engineInstalled(engine: EngineImportEngine): Promise<boolean>;
  /** Open an external conversation as a new Lair conversation via engine-import-open, always in fork mode. */
  openThread(request: { source: string; folder: string; thread: string }, signal?: AbortSignal): Promise<{ sessionId: string; existing?: true }>;
  /** Dependencies for work-undo.ts share the ledger and conversation readers above. */
  undo: Omit<WorkUndoDeps, 'ledger' | 'session' | 'sessionList' | 'mcp'> & {
    /** Five MCP operations used by migration, three also used for undo. */
    mcp: WorkMcpPort;
    /** Rule file read, replace and delete operations and shared rule requests used by migration and undo. */
    rules: WorkRulesPort;
  };
}

/** Map WireError.code or an i18n key to a result reason without comparing messages. */
const CODE_BY_ERROR_CODE: Record<string, MigrateItemCode> = {
  'no-workspace': 'no-workspace', 'broad-scope-consent': 'folder-broad', 'broad-scope-ai': 'folder-broad', 'folder-missing': 'folder-missing',
};
const CODE_BY_KEY: Record<string, MigrateItemCode> = {
  'wireWork.folder.trustRequired': 'folder-outside',
  'wireWork.folder.broadConsent': 'folder-broad',
  'wireWork.folder.broadAi': 'folder-broad',
  'wireWork.workspace.noneChosen': 'no-workspace',
  'wireRequests.service.projectLimit': 'project-limit',
  'wireWork.engineImport.notFound': 'not-found',
  'wireWork.engineImport.sourceUnknown': 'not-found',
  'wireWork.engineImport.codexUnsupported': 'codex-unsupported',
  'wireWork.engineImport.grokExists': 'grok-exists',
  'wireWork.engineImport.grokLoadFailed': 'grok-load-failed',
  'wireWork.engineImport.timeout': 'timeout',
  'wireWork.engineImport.engineMissing': 'engine-missing',
  'wireWork.engineImport.readFailed': 'read-failed',
  'wireWork.engineImport.busy': 'busy',
  'wireWork.engineImport.folder': 'folder-refused',
};
const ENGINE_IMPORT_CODES: Record<string, MigrateItemCode> = {
  'not-found': 'not-found', 'codex-unsupported': 'codex-unsupported', 'grok-exists': 'grok-exists', 'grok-load-failed': 'grok-load-failed',
  'timeout': 'timeout', 'engine-missing': 'engine-missing', 'read-failed': 'read-failed',
};
/** Reasons that allow resuming after manual intervention. */
const NEEDS_ACTION: ReadonlySet<MigrateItemCode> = new Set(['engine-missing', 'codex-unsupported', 'folder-outside', 'folder-broad', 'project-limit', 'no-workspace']);

function codeOf(error: unknown, fallback: MigrateItemCode): MigrateItemCode {
  if ((error as Error | undefined)?.name === 'AbortError') return 'timeout';
  if (error instanceof EngineImportError) return ENGINE_IMPORT_CODES[error.code] ?? fallback;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && CODE_BY_ERROR_CODE[code]) return CODE_BY_ERROR_CODE[code];
  const key = wireOf(error)?.key;
  if (key && CODE_BY_KEY[key]) return CODE_BY_KEY[key];
  // Folder validation errors include the problem field.
  const problem = (error as { problem?: unknown } | null)?.problem;
  if (problem === 'missing') return 'folder-missing';
  return fallback;
}

const outcomeOf = (code: MigrateItemCode): MigrateOutcome => (NEEDS_ACTION.has(code) ? 'needs_action' : 'failed');

/** Map ledger item types to UI types, defaulting unknown types to project. */
const itemKindOf = (kind: string): MigrateItemView['kind'] => (kind === 'thread' || kind === 'mcp' || kind === 'rule-file' || kind === 'common-rule' || kind === 'memory' ? kind : 'project');

const MEMORY_TOOLS: ReadonlySet<string> = new Set<MemoryToolId>(['claude', 'codex', 'qwen', 'gemini', 'grok', 'windsurf']);
const MEMORY_APPS: ReadonlySet<string> = new Set<string>(MEMORY_PASTE_APPS);

/** Convert ledger detail.origin for display, discarding unknown values. The ledger stores no text. */
function memoryOriginOf(value: unknown): MigrateMemoryOrigin | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const text = (entry: unknown): string | undefined => (typeof entry === 'string' && entry ? entry : undefined);
  const tool = text(source.tool);
  const app = text(source.app);
  const display = text(source.display);
  const section = text(source.section);
  const origin: MigrateMemoryOrigin = {
    ...(tool && MEMORY_TOOLS.has(tool) ? { tool: tool as MemoryToolId } : {}), ...(app && MEMORY_APPS.has(app) ? { app: app as MemoryPasteApp } : {}),
    ...(display ? { display } : {}), ...(section ? { section } : {}),
  };
  return Object.keys(origin).length ? origin : undefined;
}

const RULE_ACTIONS: ReadonlySet<string> = new Set<RuleWriteAction>(['create', 'append', 'link-create', 'link-append', 'replace-link', 'strip']);
const RULE_TOOLS: ReadonlySet<string> = new Set<RuleToolId>(['cursor', 'windsurf', 'devin', 'gemini', 'copilot', 'aider', 'cline', 'roo']);

/** Per-folder input includes folder and engines recovered from the scan row and selected conversations. */
interface RunRowPlan {
  folder: string;
  /** Reason the scan collapsed this row. Disable selection and skip registration for temporary or indeterminate folders. */
  other?: WorkScanOther;
  engines: EngineImportEngine[];
  threads?: Array<{ source: string; thread: string }>;
  /** Project item sequence number. */
  seq: number;
}

interface ThreadPick { source: string; thread: string; title?: string }

interface ListedRow {
  threads: MigrateThreadRow[];
  engines: MigrateThreadsView['engines'];
}

const zeroCounts = { imported: 0, importedProjects: 0, already: 0, needsAction: 0, failed: 0, planned: 0, undone: 0, undoable: 0 };

export function createWorkRuns(deps: WorkRunDeps) {
  let disposed = false;
  let active: { runId: string; cancelled: boolean; abort: AbortController } | undefined;
  // Lock undo against migration and MCP imports. Block migration while undo runs.
  // Resolve mutual dependencies lazily at call time to avoid construction order issues.
  const undo = createWorkUndo({ ...deps.undo, ledger: deps.ledger, session: deps.session, sessionList: deps.sessionList }, { busy: () => active !== undefined || mcpWork.running() || rulesWork.running() || memoryWork.running() });
  const mcpWork = createWorkMcp({
    lineOf: deps.lineOf, ledger: deps.ledger, mcp: deps.undo.mcp, projectIdOfPath: deps.projectIdOfPath, undoRunning: () => undo.running() || rulesWork.running() || memoryWork.running(), read: (runId, offset) => read(runId, offset),
  });
  // Read-only check. Select just the two MCP switches from the full app settings returned by undo.settings.
  const checkup = createWorkCheckup({
    lineOf: deps.lineOf, env: deps.env, dataDir: deps.dataDir, accounts: deps.accounts,
    mcpServers: () => deps.undo.mcp.mcpServerList(),
    settings: () => {
      const x = deps.undo.settings() as WorkUndoSettings & { claudeUserMcp?: boolean; codexUserMcp?: boolean };
      return { claudeUserMcp: x.claudeUserMcp, codexUserMcp: x.codexUserMcp };
    },
    rulesMove: (line, facts) => rulesWork.summary(line, facts),
    memoryMove: line => memoryWork.summary(line),
  });
  // Rule discovery uses check verdicts and checkup calls the row summary above. Resolve both directions lazily.
  const rulesWork = createWorkRules({
    lineOf: deps.lineOf, env: deps.env, sensitive: real => sensitivePath(real, { home: homedir(), dataDir: deps.dataDir, reuse: true }),
    selection: deps.undo.rules.selection,
    commonRules: value => deps.undo.rules.commonRules(value), readTarget: (path, allowed) => deps.undo.rules.files.readRuleTarget(path, allowed),
    facts: line => checkup.rulesFacts(line),
    replaceFile: (path, version, build, kind) => deps.undo.rules.files.replaceRuleFile(path, version, build, kind),
    ledger: deps.ledger, undoRunning: () => undo.running() || active !== undefined || mcpWork.running() || memoryWork.running(), read: (runId, offset) => read(runId, offset),
  });
  // Archive app exports and Markdown in a separate database. It serializes jobs internally without the ledger or its locks.
  const archive = createArchive({ dataDir: deps.dataDir, sensitive: real => sensitivePath(real, { home: homedir(), dataDir: deps.dataDir, reuse: true }) });
  const unhookFacts = setArchiveFactsReader(offset => archive.sources(offset));
  // Import other tools' memory files or pasted text into shared memory. Enforce mutual exclusion with migration, MCP, rules and undo.
  const memoryWork = createWorkMemory({
    lineOf: deps.lineOf, env: deps.env, sensitive: real => sensitivePath(real, { home: homedir(), dataDir: deps.dataDir, reuse: true }),
    tables: deps.undo.store.commonMemory, projects: () => deps.undo.projectList(), projectIdOfPath: deps.projectIdOfPath,
    ledger: deps.ledger, undoRunning: () => undo.running() || active !== undefined || mcpWork.running() || rulesWork.running(), read: (runId, offset) => read(runId, offset),
    memoryChanged: () => deps.undo.memoryChanged(),
  });
  /** Abort signals for active conversation list and read calls. Cancel all on close. */
  const controllers = new Set<AbortController>();

  /** Ignore ledger errors after shutdown because storage may already be closed. */
  const led = <T>(work: (ledger: MigrateLedger) => T, fallback: T): T => {
    if (disposed) { try { return work(deps.ledger()); } catch { return fallback; } }
    return work(deps.ledger());
  };

  /** Time out individual reads after 20 seconds and always clear the timer on completion. */
  async function timed<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), IMPORT_LIMITS.rpcMs);
    try { return await work(controller.signal); } finally { clearTimeout(timer); controllers.delete(controller); }
  }

  async function readOptions(source: ImportSource, signal: AbortSignal): Promise<ImportReadOptions> {
    return { signal, env: deps.env, ...(source.engine === 'codex' ? { codex: await makeCodexRunDeps(source, deps.dataDir) } : {}) };
  }

  /** Check installation once per engine per batch. */
  const installProbe = (): ((engine: EngineImportEngine) => Promise<boolean>) => {
    const seen = new Map<EngineImportEngine, Promise<boolean>>();
    return engine => {
      let known = seen.get(engine);
      if (!known) { known = deps.engineInstalled(engine); seen.set(engine, known); }
      return known;
    };
  };

  /** List only conversations available to move. Report uninstalled engines as missing and skip their reads. */
  async function listRow(folder: string, engines: readonly EngineImportEngine[], installed: (engine: EngineImportEngine) => Promise<boolean>, cancel?: AbortSignal): Promise<ListedRow> {
    const wanted = new Set(engines);
    const state = new Map<EngineImportEngine, 'ok' | 'missing' | 'failed'>();
    const threads: MigrateThreadRow[] = [];
    for (const source of importSources(deps).filter(entry => isPublicEngine(entry.engine))) {
      if (cancel?.aborted) break;
      if (!wanted.has(source.engine) || disposed) continue;
      if (!(await installed(source.engine))) { if (!state.has(source.engine)) state.set(source.engine, 'missing'); continue; }
      if (cancel?.aborted) break;
      try {
        const items = await timed(async timeout => {
          const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
          return listExternal(source, folder, await readOptions(source, signal));
        });
        if (cancel?.aborted) break;
        state.set(source.engine, 'ok');
        for (const item of items) {
          if (item.origin === 'lair') continue;
          threads.push({
            source: source.source, engine: source.engine, ...(source.accountName ? { accountName: source.accountName } : {}), thread: item.thread,
            title: item.title,
            ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}), ...(item.messages !== undefined ? { messages: item.messages } : {}),
            ...(item.maybeOpen ? { maybeOpen: true as const } : {}),
          });
        }
      } catch { if (state.get(source.engine) !== 'ok') state.set(source.engine, 'failed'); }
    }
    if (cancel?.aborted || disposed) return { threads: [], engines: [] };
    // A session may have been linked while waiting for the engines. Filter before sorting and paging.
    const bound = boundSessionIndex(deps.sessionList(), deps.isTemporary);
    const available = threads.filter(item => !bound.has(`${item.engine}:${item.thread}`));
    available.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    return { threads: available, engines: [...state].map(([engine, value]) => ({ engine, state: value })) };
  }

  // Read operations

  function movedChats(): MigrateMovedChat[] {
    const moved: MigrateMovedChat[] = [];
    for (const sessionId of led(ledger => ledger.movedSessionIds(), [] as string[])) {
      const session = deps.session(sessionId);
      if (!session?.externalThread || session.temporary || deps.isTemporary(sessionId)) continue;
      moved.push({ sessionId, title: session.title, folderName: basename(session.projectPath) || session.projectPath });
    }
    return moved;
  }

  function itemView(item: MigrateItemRow): MigrateItemView {
    const detail = item.detail;
    const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
    const view: MigrateItemView = {
      seq: item.seq, kind: itemKindOf(item.kind), folder: text(detail.folder) ?? '', state: item.state === 'done' ? 'done' : 'planned',
    };
    if (item.outcome) view.outcome = item.outcome as MigrateOutcome;
    if (item.code) view.code = item.code as MigrateItemCode;
    // Read undo results from ledger undo metadata. Omit targetGone for undone items whose targets are expected to be absent.
    const undone = typeof item.undo === 'object' && item.undo !== null ? item.undo as Record<string, unknown> : {};
    if (typeof undone.undoneAt === 'string') view.undo = 'undone';
    else if (typeof undone.skipped === 'string') { view.undo = 'skipped'; view.undoCode = undone.skipped as MigrateUndoCode; }
    if (undone.copyLeft === true) view.copyLeft = true;
    const engine = text(detail.engine);
    const knownEngine = ENGINE_IMPORT_ENGINES.find(candidate => candidate === engine);
    if (knownEngine) view.engine = knownEngine;
    const title = text(detail.title);
    if (title) view.title = title;
    const projectId = view.kind === 'project' ? item.targetRef : text(detail.projectId);
    if (projectId) view.projectId = projectId;
    if (view.kind === 'thread' && item.targetRef) view.sessionId = item.targetRef;
    if (detail.omittedBefore === true) view.omittedBefore = true;
    // Show rule paths, write types, sources and shared rule application results. Never expose original bytes from undo.before.
    if (view.kind === 'rule-file' || view.kind === 'common-rule') {
      const display = text(detail.display);
      if (display) view.display = display;
      if (typeof detail.action === 'string' && RULE_ACTIONS.has(detail.action)) view.action = detail.action as RuleWriteAction;
      if (Array.isArray(detail.sources)) {
        const sources: NonNullable<MigrateItemView['sources']> = [];
        for (const entry of detail.sources) {
          if (typeof entry !== 'object' || entry === null) continue;
          const source = entry as Record<string, unknown>;
          const sourceDisplay = text(source.display);
          if (!sourceDisplay) continue;
          const tool = text(source.tool);
          sources.push({
            display: sourceDisplay, ...(tool && RULE_TOOLS.has(tool) ? { tool: tool as RuleToolId } : {}), ...(source.conditionLost === true ? { conditionLost: true as const } : {}),
          });
        }
        if (sources.length) view.sources = sources;
      }
      if (Array.isArray(detail.applied)) view.applied = detail.applied as CommonRulesResult[];
    }
    // Show only memory source, scope and edit status. The ledger omits text and target_ref identifies the saved memory.
    if (view.kind === 'memory') {
      const origin = memoryOriginOf(detail.origin);
      if (origin) view.origin = origin;
      if (detail.scope === 'global' || detail.scope === 'project') view.memoryScope = detail.scope;
      if (detail.edited === true) view.edited = true;
      if (item.targetRef) view.memoryId = item.targetRef;
    }
    const sourceKind = text(detail.sourceKind);
    if (view.kind === 'mcp' && sourceKind && Object.hasOwn(MCP_SOURCES, sourceKind)) view.sourceKind = sourceKind as McpSourceKind;
    if (view.undo !== 'undone' && item.state === 'done' && item.targetRef && (item.outcome === 'imported' || item.outcome === 'already')) {
      const target = item.targetRef;
      if (view.kind === 'project') { if (!deps.projectExists(target)) view.targetGone = true; }
      else if (view.kind === 'mcp') { if (!deps.undo.mcp.mcpServerList().some(server => server.id === target)) view.targetGone = true; }
      else if (view.kind === 'thread' && !deps.session(target)) view.targetGone = true;
      else if (view.kind === 'memory' && !deps.undo.store.commonMemory.get(target)) view.targetGone = true;
    }
    return view;
  }

  const summaryOf = (run: MigrateRunRow): MigrateRunSummary => ({
    id: run.id, kind: run.kind === 'mcp' ? 'mcp' : run.kind === 'rules' ? 'rules' : run.kind === 'memory' ? 'memory' : 'work', startedAt: run.startedAt, ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    state: run.state as MigrateRunState, folders: run.folders, counts: { ...run.counts },
  });

  function read(runId: string, offset: number): MigrateRunView {
    const run = led(ledger => ledger.readRun(runId), undefined);
    if (!run) {
      return { id: runId, kind: 'work', startedAt: '', state: 'failed', folders: 0, counts: { ...zeroCounts }, gone: true, items: [], nextOffset: offset, more: false };
    }
    const rows = led(ledger => ledger.readItems(runId, offset, ITEMS_PAGE + 1), [] as MigrateItemRow[]);
    const page = rows.slice(0, ITEMS_PAGE);
    return { ...summaryOf(run), items: page.map(itemView), nextOffset: offset + page.length, more: rows.length > ITEMS_PAGE };
  }

  // Execution

  async function runFolder(runId: string, plan: RunRowPlan, state: { cancelled: boolean; abort: AbortController }, trust: boolean, next: () => number, installed: (engine: EngineImportEngine) => Promise<boolean>): Promise<void> {
    const complete = (seq: number, result: MigrateItemCompletion): void => led(ledger => ledger.completeItem(runId, seq, result), undefined);
    const insert = (seq: number, kind: 'thread', sourceRef: string, detail: Record<string, unknown>): void => led(ledger => ledger.insertItem(runId, { seq, kind, sourceRef, detail }), undefined);
    if (state.cancelled) { complete(plan.seq, { outcome: 'skipped', code: 'cancelled' }); return; }
    if (plan.other === 'temporary' || plan.other === 'unknown') { complete(plan.seq, { outcome: 'failed', code: 'folder-refused' }); return; }

    // Users cannot edit history paths, so restore on-disk casing for case-only Windows differences. Keep rejecting mismatched user input.
    let folder = plan.folder;
    if (process.platform === 'win32') {
      try { const real = canonicalPath(folder); if (comparePaths(real, folder) === 'case') folder = real; } catch { /* Registration reports missing or inaccessible folders. */ }
    }

    let projectId: string;
    try {
      const { project, created } = deps.ensureProject(folder, trust);
      projectId = project.id;
      complete(plan.seq, { outcome: created ? 'imported' : 'already', targetRef: projectId, detail: { folder, projectId }, ...(created ? { undo: { created: true, path: project.path } } : {}) });
    } catch (error) {
      const code = codeOf(error, 'folder-refused');
      complete(plan.seq, { outcome: outcomeOf(code), code });
      return;
    }

    // An empty selection registers only the project. Omission picks the newest available external chat, if any.
    let picks: ThreadPick[] = [];
    if (plan.threads) picks = plan.threads;
    else {
      const listed = await listRow(folder, plan.engines, installed, state.abort.signal);
      if (state.cancelled || disposed) return;
      const [first] = listed.threads;
      if (first) picks = [{ source: first.source, thread: first.thread, title: first.title }];
      // Report one row per unreadable engine because conversations may exist. Without IDs these rows cannot be recovered.
      for (const entry of listed.engines) {
        if (entry.state === 'ok') continue;
        const seq = next();
        insert(seq, 'thread', `${entry.engine}\n`, { folder, engine: entry.engine, projectId });
        complete(seq, entry.state === 'missing' ? { outcome: 'needs_action', code: 'engine-missing' } : { outcome: 'failed', code: 'read-failed' });
      }
    }

    for (const pick of picks) {
      if (disposed) return;
      const source = findSource(importSources(deps).filter(entry => isPublicEngine(entry.engine)), pick.source);
      const seq = next();
      insert(seq, 'thread', `${pick.source}\n${pick.thread}`, { folder, ...(source ? { engine: source.engine } : {}), ...(pick.title ? { title: pick.title } : {}), projectId });
      if (state.cancelled) { complete(seq, { outcome: 'skipped', code: 'cancelled' }); continue; }
      if (!source) { complete(seq, { outcome: 'failed', code: 'not-found' }); continue; }
      if (!(await installed(source.engine))) { complete(seq, { outcome: 'needs_action', code: 'engine-missing' }); continue; }
      try {
        const opened = await deps.openThread({ source: pick.source, folder, thread: pick.thread }, state.abort.signal);
        const session = deps.session(opened.sessionId);
        const title = pick.title || session?.title;
        complete(seq, {
          outcome: opened.existing ? 'already' : 'imported', targetRef: opened.sessionId,
          detail: { folder, engine: source.engine, ...(title ? { title } : {}), projectId, ...(session?.externalThread?.omittedBefore ? { omittedBefore: true } : {}) },
          // Record settings immediately after import so undo can detect later edits. Omit undo for unreadable conversations to exclude them from rollback.
          ...(opened.existing || !session ? {} : { undo: { created: true, baseline: threadBaseline(session) } }),
        });
      } catch (error) {
        if (state.cancelled && (error as Error | undefined)?.name === 'AbortError') { complete(seq, { outcome: 'skipped', code: 'cancelled' }); continue; }
        const code = codeOf(error, 'open-failed');
        complete(seq, { outcome: outcomeOf(code), code });
      }
    }
  }

  /** Background worker that contains all exceptions. */
  async function execute(runId: string, plans: RunRowPlan[], trust: boolean, state: { runId: string; cancelled: boolean; abort: AbortController }): Promise<void> {
    let seq = plans.length;
    const next = (): number => ++seq;
    let ending: MigrateRunState = 'done';
    try {
      const installed = installProbe();
      for (const plan of plans) {
        // Stop without touching the ledger during shutdown. Reconcile remaining items on next startup.
        if (disposed) return;
        await runFolder(runId, plan, state, trust, next, installed);
      }
      if (disposed) return;
      if (state.cancelled) ending = 'cancelled';
    } catch { ending = 'failed'; }
    finally { if (active === state) active = undefined; }
    try { led(ledger => ledger.finishRun(runId, ending, new Date().toISOString()), undefined); } catch { /* Recovery handles ledger write failures. */ }
  }

  /** Start and immediately return the initial snapshot. Return busy for an active run or scan-gone for missing scans or rows. Apply identical trust and registration for users and AI. */
  function start(request: MigrateWorkRunRequest): MigrateWorkRunResult {
    if (disposed || active || undo.running() || rulesWork.running() || memoryWork.running()) return { refused: 'busy' };
    const seen = new Set<string>();
    const plans: RunRowPlan[] = [];
    for (const row of request.rows) {
      if (seen.has(row.rowId)) continue;
      seen.add(row.rowId);
      const line = deps.lineOf(request.id, row.rowId);
      if (!line) return { refused: 'scan-gone' };
      plans.push({ folder: line.folder, ...(line.other ? { other: line.other } : {}), engines: line.engines.map(entry => entry.engine), ...(row.threads ? { threads: row.threads } : {}), seq: plans.length + 1 });
    }
    const runId = randomUUID();
    led(ledger => {
      ledger.insertRun({ id: runId, kind: 'work', startedAt: new Date().toISOString(), folders: plans.length });
      for (const plan of plans) ledger.insertItem(runId, { seq: plan.seq, kind: 'project', sourceRef: plan.folder, detail: { folder: plan.folder, ...(deps.projectIdOfPath(plan.folder) ? { existed: true } : {}) } });
    }, undefined);
    const state = { runId, cancelled: false, abort: new AbortController() };
    active = state;
    void execute(runId, plans, true, state);
    return { run: read(runId, 0) };
  }

  return {
    start,
    /**
     * During initial setup trust the scan row's folder as the app workspace and start migration. Resolve the path from the row without accepting request paths.
     * Refusal before trust changes nothing. Propagate trust rejection. Return trusted if only the subsequent start fails.
     */
    async startFirst(request: MigrateFirstWorkRequest): Promise<MigrateFirstWorkResult> {
      if (disposed || active || undo.running() || rulesWork.running() || memoryWork.running()) return { refused: 'busy' };
      if (deps.hasWorkspace()) return { refused: 'has-workspace' };
      const line = deps.lineOf(request.id, request.rowId);
      if (!line || line.other || line.broad) return { refused: 'scan-gone' };
      await deps.trustFirstFolder(line.folder);
      const started = start({ kind: 'migrate-work-run', id: request.id, rows: [{ rowId: request.rowId }] });
      return 'refused' in started ? { refused: started.refused, trusted: true } : started;
    },
    /**
     * During setup trust and register only backend-discovered suggestable folders. Mark others refused. Mark registration failures failed individually and continue.
     * Mark registered folders already. Use translation keys for reason text and omit run history.
     */
    suggestAdd(folders: readonly string[], suggestable: (folder: string) => boolean): MigrateSuggestAddRow[] {
      const out: MigrateSuggestAddRow[] = [];
      const seen = new Set<string>();
      for (const path of folders) {
        if (seen.has(path)) continue;
        seen.add(path);
        if (disposed || !suggestable(path)) { const text = wire('wireRequests.suggest.notCandidate'); out.push({ path, outcome: 'refused', reason: wireLocal(text, ''), reasonI18n: text }); continue; }
        try {
          const { created } = deps.ensureProject(path, true);
          out.push({ path, outcome: created ? 'added' : 'already' });
        } catch (error) {
          const fallback = error instanceof Error ? error.message : '';
          const text = wireOf(error) ?? wire('wireRequests.suggest.addFailed');
          out.push({ path, outcome: 'failed', reason: wireLocal(text, fallback), reasonI18n: text });
        }
      }
      return out;
    },
    read,
    /** Preview deletions and skips for undo without saving. */
    undoPreview(runId: string, offset: number): Promise<MigrateUndoPreview> { return undo.preview(runId, offset); },
    /** Wait for undo to finish and return the result snapshot. */
    async undoRun(runId: string): Promise<MigrateUndoResult> {
      const result = await undo.run(runId);
      return 'refused' in result ? result : { run: read(runId, 0), ...result };
    },
    /** Unique folder names for approval labels from items created by this run and still pending undo. */
    undoFolders(runId: string): string[] {
      const folders = led(ledger => ledger.undoItems(runId), [] as MigrateItemRow[])
        .filter(item => { const record = item.undo as Record<string, unknown> | undefined; return record?.created === true && record.undoneAt === undefined; })
        .map(item => item.detail.folder);
      return [...new Set(folders.filter((folder): folder is string => typeof folder === 'string' && folder !== ''))];
    },
    /** Request cancellation and return current status. Abort active conversation reads, keep saved conversations and skip remaining folders and conversations. */
    cancel(runId: string): MigrateRunView {
      if (active && active.runId === runId) { active.cancelled = true; active.abort.abort(); }
      return read(runId, 0);
    },
    history(offset: number): MigrateHistoryView {
      const rows = led(ledger => ledger.listRuns(offset, HISTORY_PAGE + 1), [] as MigrateRunRow[]);
      const page = rows.slice(0, HISTORY_PAGE);
      return { runs: page.map(summaryOf), nextOffset: offset + page.length, more: rows.length > HISTORY_PAGE, ...(offset === 0 ? { moved: movedChats() } : {}) };
    },
    /** Resumable conversations for a folder row, newest first in pages of 200. */
    async threads(scanId: string, rowId: string, offset = 0): Promise<MigrateThreadsView> {
      const line = deps.lineOf(scanId, rowId);
      if (!line) return { gone: true, rowId, folder: '', threads: [], nextOffset: offset, more: false, engines: [] };
      const listed = await listRow(line.folder, line.engines.map(entry => entry.engine), installProbe());
      const at = Math.min(Math.max(0, Math.floor(offset)), listed.threads.length);
      const page = listed.threads.slice(at, at + THREADS_PAGE);
      return { rowId, folder: line.folder, threads: page, nextOffset: at + page.length, more: at + page.length < listed.threads.length, engines: listed.engines };
    },
    /** Read rule files and personal MCP status for one folder row without saving. */
    checkup: checkup.checkup,
    /** One body chunk from a rule file returned by the check. */
    checkupRule: checkup.rule,
    /** Find importable MCP servers for one folder row without writing or running commands. */
    mcpScan: mcpWork.scan,
    /** Add selected candidates to Lair and log them. */
    mcpImport: mcpWork.importInto,
    /** Find other tools' rules, rules unreadable by local engines and personal rules for one folder row without writing. */
    rulesScan: rulesWork.scan,
    /** Before and after file text for previewing a candidate's changes. */
    rulesPreview: rulesWork.preview,
    /** Write selected candidates via apply in work-rules.ts. */
    rulesApply(request: MigrateRulesApplyRequest): Promise<MigrateRulesApplyResult> { return rulesWork.apply(request); },
    /** Read other tools' memory candidates for one folder row. Page large results using offset. */
    memoryScan(scanId: string, rowId: string, offset?: number): Promise<MigrateMemoryScanView> { return memoryWork.scan(scanId, rowId, offset); },
    /** Split pasted memory text into candidates without writing or calling a model. */
    memoryPaste(app: MemoryPasteApp, text: string, offset?: number): MigrateMemoryPasteView { return memoryWork.paste(app, text, offset); },
    /** Add selected candidates to shared memory and log them via apply in work-memory.ts. */
    memoryApply(request: MigrateMemoryApplyRequest): Promise<MigrateMemoryApplyResult> { return memoryWork.apply(request); },
    /** archive.ts handles imported file and conversation reads, import, resume, deletion and cancellation. */
    archive,
    /** At startup reconcile planned items in unfinished runs against projects and bindings and close runs as failed. */
    recover(): void {
      try {
        const runs = led(ledger => ledger.runningRuns(), [] as string[]);
        if (!runs.length) return;
        const boundIndex = boundSessionIndex(deps.sessionList(), deps.isTemporary);
        for (const runId of runs) {
          const startedAt = led(ledger => ledger.readRun(runId), undefined)?.startedAt ?? '';
          for (const item of led(ledger => ledger.plannedItems(runId), [] as MigrateItemRow[])) {
            const done = (result: MigrateItemCompletion): void => led(ledger => ledger.completeItem(runId, item.seq, result), undefined);
            if (item.kind === 'project') {
              const projectId = deps.projectIdOfPath(item.sourceRef);
              if (projectId) {
                // Projects predating the run belong elsewhere even if only their creation time establishes this.
                const createdAt = deps.undo.project(projectId)?.createdAt;
                if (item.detail.existed === true || (createdAt !== undefined && createdAt < startedAt)) done({ outcome: 'already', targetRef: projectId });
                else done({ outcome: 'imported', targetRef: projectId, undo: { created: true } });
              } else done({ outcome: 'failed', code: 'interrupted' });
              continue;
            }
            // MCP saves record completion in the same turn. Treat planned MCP items as interrupted and exclude them from conversation handling.
            if (item.kind === 'mcp') { done({ outcome: 'failed', code: 'interrupted' }); continue; }
            // Memory additions also record completion in the same turn, so remaining planned items were interrupted.
            if (item.kind === 'memory') { done({ outcome: 'failed', code: 'interrupted' }); continue; }
            // Close rule items as interrupted. Omitting undo from completeItem preserves pre-write metadata for undo to evaluate partial writes.
            if (item.kind === 'rule-file' || item.kind === 'common-rule') { done({ outcome: 'failed', code: 'interrupted' }); continue; }
            const engine = typeof item.detail.engine === 'string' ? item.detail.engine : item.sourceRef.slice(0, item.sourceRef.indexOf(':'));
            const thread = item.sourceRef.slice(item.sourceRef.indexOf('\n') + 1);
            const bound = thread ? boundIndex.get(`${engine}:${thread}`) : undefined;
            if (bound) {
              // A binding alone cannot establish ownership. Attribute a conversation to this run only if imported after the run started.
              const boundSession = deps.session(bound);
              const importedAt = boundSession?.externalThread?.importedAt;
              if (boundSession && importedAt !== undefined && importedAt >= startedAt) done({ outcome: 'imported', targetRef: bound, undo: { created: true, baseline: threadBaseline(boundSession) } });
              else done({ outcome: 'already', targetRef: bound });
            } else done({ outcome: 'failed', code: 'interrupted' });
          }
          led(ledger => ledger.finishRun(runId, 'failed', new Date().toISOString()), undefined);
        }
      } catch { /* Allow startup and retry recovery next time. */ }
    },
    /** Abort pending reads on close. Active runs stop before the next item for startup recovery. Ignore later ledger errors. */
    dispose(): void {
      disposed = true;
      unhookFacts();
      archive.dispose();
      undo.dispose();
      for (const controller of controllers) controller.abort();
      controllers.clear();
    },
  };
}

export type WorkRuns = ReturnType<typeof createWorkRuns>;
