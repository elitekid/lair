// Build memory migration candidates from other tools' files in a scan row's folder or by splitting pasted text.
// Add selected candidates to shared memory and log them. Use only WorkMemoryDeps and return codes without UI text.
// Candidates, duplicate and state judgments and summaries are in native/checkpoints/work_memory.pruv. This file supplies the
// shared memory list and sensitive judgments. Apply stays here with the storage it calls: a native step per check cost the main thread more.
// Rebuild candidates deterministically on every read. apply rereads by stamped key and returns memory-stale on a miss. No model calls.
// Keep source files read-only and text out of the ledger so deleting shared memory also clears its saved history text.
// judgeMemory in work-undo.ts deletes only memories whose version still matches the saved version.
import { randomBytes, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineImportEngine } from '../../shared/engine-import';
import { COMMON_MEMORY_LIMITS, SHORT_MEMORY_LIMIT, memoryChars, sensitiveReason } from '../../shared/common-memory';
import { singleLineMemory } from '../../logic/memory-line';
import {
  MIGRATE_RUN_LIMITS,
  type CheckupMemoryMove, type MemoryApplyCode, type MemoryApplyOutcome, type MemoryGuide, type MemoryPasteApp, type MemoryScopeUsage, type MemoryToolId,
  type MigrateMemoryApplyRequest, type MigrateMemoryApplyResult, type MigrateMemoryCandidate, type MigrateMemoryPasteView, type MigrateMemoryScanView,
  type MigrateRunView, type WorkScanRow,
} from '../../shared/requests/migrate';
import type { CommonMemoryTables } from '../common-memory-store';
import type { MigrateLedger } from '../store-migrate';
import { migrateNative, type NativeMemoryCandidate, type NativeMemoryCandidateAsk, type NativeMemoryRow } from './native';
import { readMemoryFacts, startToolMemories, type MemoryCollectInput, type MemoryFacts } from './other-tool-memory';

/** Per-process salt for candidate stamps. Restarting the app invalidates old keys. */
const SALT = randomBytes(8).toString('hex');
/** Display path for pasted candidates without a file path. */
const PASTE_DISPLAY = 'paste';

export interface WorkMemoryDeps {
  lineOf(scanId: string, rowId: string): WorkScanRow | undefined;
  env: NodeJS.ProcessEnv;
  /** Check real path sensitivity as in the migration check. */
  sensitive(realPath: string): boolean;
  /** Shared memory table access limited to reads, additions and exact text lookup. */
  tables: Pick<CommonMemoryTables, 'list' | 'addThen' | 'findSame'>;
  /** Registered project IDs and names only. */
  projects(): Iterable<{ id: string; name: string }>;
  /** Registered project ID containing this path, or undefined. */
  projectIdOfPath(path: string): string | undefined;
  /** Ledger storage may throw after closing. */
  ledger(): MigrateLedger;
  /** Is another migration, MCP import, rule operation or undo running? */
  undoRunning(): boolean;
  /** Read the initial run snapshot from the ledger. */
  read(runId: string, offset: number): MigrateRunView;
  /** Signal a memory change by updating the fingerprint and notifying the UI. */
  memoryChanged(): void;
}

// Last scan slot for approval cards

/** Approval cards look up file candidates' sources and text by key in the latest scan. They split pastes directly. */
export interface LastMemoryScan {
  scanId: string;
  rowId: string;
  candidates: MigrateMemoryCandidate[];
}

let lastScan: LastMemoryScan | undefined;

export function lastMemoryScan(): LastMemoryScan | undefined { return lastScan; }

const STATES = { on: 0, off: 1, unknown: 2 } as const;
const CANDIDATE_STATES = ['ready', 'too-long', 'already'] as const;
const CANDIDATE_GROUPS = ['candidate', 'noise', 'in-use'] as const;
const GLOBAL = 'global';

/** Split pasted text and generate keys. Approval cards use this function to match keys. */
export function pasteItemsOf(app: MemoryPasteApp, text: string): Array<{ key: string; text: string; section?: string; noise?: true }> {
  return migrateNative().wmPasteItems(SALT, app, text, MIGRATE_RUN_LIMITS.memoryPaste, MIGRATE_RUN_LIMITS.memoryCandidates)
    .map(item => ({ key: item.key, text: item.text, ...(item.section ? { section: item.section } : {}), ...(item.noise ? { noise: true as const } : {}) }));
}

function candidateOf(item: NativeMemoryCandidate): MigrateMemoryCandidate {
  const section = item.section ? { section: item.section } : {};
  return {
    key: item.key, text: item.text, chars: item.chars,
    origin: item.app ? { app: item.app as MemoryPasteApp, ...section } : { tool: item.tool as MemoryToolId, display: item.display, ...section },
    state: CANDIDATE_STATES[item.state]!, group: CANDIDATE_GROUPS[item.group]!,
    ...(item.usedBy ? { usedBy: [item.usedBy as EngineImportEngine] } : {}),
    ...(item.usedUnknown ? { usedUnknown: [item.usedUnknown as EngineImportEngine] } : {}),
    notes: [
      ...(sensitiveReason(item.text) !== undefined ? ['sensitive' as const] : []),
      ...(item.hidden ? ['hidden-chars' as const] : []),
      ...(item.link ? ['has-link' as const] : []),
    ],
    scopeHint: item.inProject ? 'project' : 'global',
  };
}

const scopesOf = (scopes: NativeMemoryRow['scopes']): MemoryScopeUsage[] => scopes.map(entry => entry.project
  ? { scope: 'project', projectId: entry.project, name: entry.name, used: entry.used }
  : { scope: 'global', used: entry.used });

export function createWorkMemory(deps: WorkMemoryDeps) {
  const home = homedir();
  const claudeHome = (): string => deps.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const codexHome = (): string => deps.env.CODEX_HOME?.trim() || join(home, '.codex');
  const limits = { item: SHORT_MEMORY_LIMIT, scope: COMMON_MEMORY_LIMITS.scope };

  /** The shared memory list and row facts that candidates are judged against. Rules have their own size limit. */
  function askOf(engines: readonly EngineImportEngine[] = [], facts?: MemoryFacts, projectId?: string): NativeMemoryCandidateAsk {
    const has = (engine: EngineImportEngine): boolean => engines.includes(engine);
    return {
      salt: SALT, claude: has('claude'), codex: has('codex'), qwen: has('qwen'), grok: has('grok'),
      claudeState: STATES[facts?.claude ?? 'off'], codexState: STATES[facts?.codex ?? 'off'],
      project: projectId ?? '', hasProject: projectId !== undefined,
      // Exclude expired memories from quota and duplicate checks.
      memories: deps.tables.list(Date.now()).filter(memory => !memory.place).map(memory => ({
        owner: memory.scope === 'project' ? memory.projectId ?? '' : GLOBAL, text: singleLineMemory(memory.text) ?? '',
        counted: !memory.engines && memory.enabled !== false, chars: memoryChars(memory.text),
      })),
      projects: [...deps.projects()].map(project => ({ id: project.id, name: project.name })),
      shortLimit: SHORT_MEMORY_LIMIT, limit: MIGRATE_RUN_LIMITS.memoryCandidates,
    };
  }

  interface RowRead {
    candidates: MigrateMemoryCandidate[]; guides: MemoryGuide[]; problems: number; truncated: boolean; projectId?: string;
    scopes: MemoryScopeUsage[]; tools: NativeMemoryRow['tools']; pending: number; inUse: number;
  }

  /** Build up to 200 memory candidates for the scan row folder. Return an empty result for an unusable folder. */
  async function readRow(line: WorkScanRow): Promise<RowRead> {
    const native = migrateNative();
    const empty = (): RowRead => ({ candidates: [], guides: [], problems: 0, truncated: false, scopes: scopesOf(native.wmScopes(askOf())), tools: [], pending: 0, inUse: 0 });
    let realFolder: string;
    try { realFolder = await realpath(line.folder); } catch { return empty(); }
    if (deps.sensitive(realFolder)) return empty();
    const input: MemoryCollectInput = { folder: line.folder, home, env: deps.env, platform: process.platform, claudeHome: claudeHome(), codexHome: codexHome(), sensitive: real => deps.sensitive(real) };
    const facts = await readMemoryFacts(input);
    const collect = await startToolMemories(input, facts);
    const projectId = deps.projectIdOfPath(line.folder);
    const ask = askOf(line.engines.map(entry => entry.engine), facts, projectId);
    // The plan runs without the memory list, which only the reading call needs.
    const paths = await native.wmPlan(collect.state, collect.flag);
    const row = await native.wmRow(collect.state, collect.flag, paths.map(path => input.sensitive(path)), ask);
    return {
      candidates: row.candidates.map(candidateOf), guides: row.windsurf ? [{ tool: 'windsurf', reason: 'unreadable-format' }] : [],
      problems: row.problems, truncated: row.truncated, ...(projectId ? { projectId } : {}),
      scopes: scopesOf(row.scopes), tools: row.tools, pending: row.pending, inUse: row.inUse,
    };
  }

  /** Candidates from pasted text. App selection affects only source display. */
  function readPaste(app: MemoryPasteApp, text: string): { candidates: MigrateMemoryCandidate[]; dropped: number; truncated: boolean; scopes: MemoryScopeUsage[] } {
    const row = migrateNative().wmPaste(app, text, MIGRATE_RUN_LIMITS.memoryPaste, askOf());
    return { candidates: row.candidates.map(candidateOf), dropped: row.dropped, truncated: row.truncated, scopes: scopesOf(row.scopes) };
  }

  function pageOf(all: MigrateMemoryCandidate[], offset: number): Pick<MigrateMemoryScanView, 'candidates' | 'total' | 'offset' | 'nextOffset' | 'more'> {
    const at = Math.min(Math.max(0, Math.floor(Number.isFinite(offset) ? offset : 0)), all.length);
    const page = all.slice(at, at + MIGRATE_RUN_LIMITS.memoryCandidates);
    return { candidates: page, total: all.length, offset: at, nextOffset: at + page.length, more: at + page.length < all.length };
  }

  /** Summarize once on row expansion. Return undefined without selectable or active memories, notices or unreadable files. */
  async function summary(line: WorkScanRow): Promise<CheckupMemoryMove | undefined> {
    const found = await readRow(line);
    // Show the row even without candidates for unsupported formats (Windsurf) or unreadable files.
    if (found.pending === 0 && found.inUse === 0 && found.guides.length === 0 && found.problems === 0) return undefined;
    return { pending: found.pending, inUse: found.inUse, tools: found.tools.map(entry => ({ ...entry, tool: entry.tool as MemoryToolId })), guides: found.guides, problems: found.problems };
  }

  // Apply selected memories

  let applying = false;
  /** Use only for final records where ledger failure cannot roll back completed work. */
  const quiet = (work: () => void): void => { try { work(); } catch { /* Recovery and undo reconcile from surviving records. */ } };

  function applyItems(request: MigrateMemoryApplyRequest, candidates: MigrateMemoryCandidate[]): MigrateMemoryApplyResult {
    const byKey = new Map(candidates.map(candidate => [candidate.key, candidate]));
    const registered = new Set([...deps.projects()].map(project => project.id));
    const results: MemoryApplyOutcome[] = [];
    const doneKeys = new Set<string>();
    const ledger = (): MigrateLedger => deps.ledger();
    let runId: string | undefined;
    let seqNo = 0;
    let items = 0;
    let wrote = false;
    const begin = (): boolean => {
      if (runId) return true;
      try {
        const id = randomUUID();
        ledger().insertRun({ id, kind: 'memory', startedAt: new Date().toISOString(), folders: request.source.kind === 'row' ? 1 : 0 });
        runId = id;
        return true;
      } catch { return false; }
    };
    const fail = (key: string, code: MemoryApplyCode, result: 'failed' | 'needs_action' = 'failed'): void => { results.push({ key, result, code }); };

    for (const item of request.items) {
      // Treat repeated keys as already processed.
      if (doneKeys.has(item.key)) { results.push({ key: item.key, result: 'already' }); continue; }
      doneKeys.add(item.key);
      const candidate = byKey.get(item.key);
      if (!candidate) { fail(item.key, 'memory-stale'); continue; }
      const text = item.text === undefined ? candidate.text : singleLineMemory(item.text);
      if (text === undefined) { fail(item.key, 'empty'); continue; }
      if (memoryChars(text) > SHORT_MEMORY_LIMIT) { fail(item.key, 'too-long'); continue; }
      const projectId = item.scope === 'project' ? item.projectId : undefined;
      if (item.scope === 'project' && (!projectId || !registered.has(projectId))) { fail(item.key, 'project-unregistered'); continue; }
      if (sensitiveReason(text) !== undefined && item.confirmSensitive !== true) { fail(item.key, 'sensitive', 'needs_action'); continue; }
      try {
        if (deps.tables.findSame(item.scope, projectId, text)) { results.push({ key: item.key, result: 'already' }); continue; }
      } catch { fail(item.key, 'write-failed'); continue; }

      // Log planned outside the transaction, then commit memory and ledger completion together. Failure leaves no memory and interrupted runs close planned as interrupted.
      if (!begin()) { fail(item.key, 'write-failed'); continue; }
      const id = runId as string;
      const seq = ++seqNo;
      const detail: Record<string, unknown> = {
        origin: candidate.origin, scope: item.scope, ...(projectId ? { projectId } : {}), ...(text !== candidate.text ? { edited: true } : {}),
      };
      try {
        ledger().insertItem(id, { seq, kind: 'memory', sourceRef: `${candidate.origin.tool ?? candidate.origin.app ?? ''}:${candidate.origin.display ?? PASTE_DISPLAY}`, detail });
      } catch { fail(item.key, 'write-failed'); continue; }
      items += 1;
      try {
        const written = deps.tables.addThen({ scope: item.scope, ...(projectId ? { projectId } : {}), text, how: 'imported' },
          { runId: id, seq });
        if (written.ok) {
          wrote = true;
          results.push({ key: item.key, result: 'written', memoryId: written.memory.id });
        } else {
          const code: MemoryApplyCode = written.code === 'limit' ? 'limit' : 'write-failed';
          quiet(() => ledger().completeItem(id, seq, { outcome: 'failed', code }));
          fail(item.key, code);
        }
      } catch {
        quiet(() => ledger().completeItem(id, seq, { outcome: 'failed', code: 'write-failed' }));
        fail(item.key, 'write-failed');
      }
    }

    if (wrote) quiet(() => deps.memoryChanged());
    if (runId) quiet(() => ledger().finishRun(runId as string, 'done', new Date().toISOString()));
    if (!runId || items === 0) return { refused: 'none', results };
    return { run: deps.read(runId, 0), results };
  }

  return {
    /** Read other tools' memory candidates from the row folder and cache the latest scan. */
    async scan(scanId: string, rowId: string, offset = 0): Promise<MigrateMemoryScanView> {
      const line = deps.lineOf(scanId, rowId);
      if (!line) return { gone: true, candidates: [], total: 0, offset, nextOffset: offset, more: false, guides: [], scopes: [], limits };
      const found = await readRow(line);
      lastScan = { scanId, rowId, candidates: found.candidates };
      return {
        ...pageOf(found.candidates, offset), ...(found.truncated ? { truncated: true as const } : {}),
        guides: found.guides, scopes: found.scopes, limits, ...(found.projectId ? { projectId: found.projectId } : {}),
      };
    },

    /** Split pasted text into candidates without file or database access. */
    paste(app: MemoryPasteApp, text: string, offset = 0): MigrateMemoryPasteView {
      const found = readPaste(app, text);
      return {
        ...pageOf(found.candidates, offset), ...(found.truncated ? { truncated: true as const } : {}),
        guides: [], scopes: found.scopes, limits, dropped: found.dropped,
      };
    },

    summary,

    /** Reread selections by key, add to shared memory and log them. Return busy during another write. */
    async apply(request: MigrateMemoryApplyRequest): Promise<MigrateMemoryApplyResult> {
      if (deps.undoRunning() || applying) return { refused: 'busy' };
      const source = request.source;
      let line: WorkScanRow | undefined;
      if (source.kind === 'row') {
        line = deps.lineOf(source.id, source.rowId);
        if (!line) return { refused: 'scan-gone' };
      }
      applying = true;
      try {
        const candidates = source.kind === 'row' ? (await readRow(line as WorkScanRow)).candidates : readPaste(source.app, source.text).candidates;
        return applyItems(request, candidates);
      } finally { applying = false; }
    },

    running(): boolean { return applying; },
  };
}

export type WorkMemory = ReturnType<typeof createWorkMemory>;
