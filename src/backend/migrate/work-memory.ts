// Build memory migration candidates from other tools' files in a scan row's folder or by splitting pasted text.
// Add selected candidates to shared memory and log them. Use only WorkMemoryDeps and return codes without UI text.
// Rebuild candidates deterministically on every read. apply rereads by stamped key and returns memory-stale on a miss. No model calls.
// Keep source files read-only and text out of the ledger so deleting shared memory also clears its saved history text.
// judgeMemory in work-undo.ts deletes only memories whose version still matches the saved version.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineImportEngine } from '../../shared/engine-import';
import { COMMON_MEMORY_LIMITS, SHORT_MEMORY_LIMIT, memoryChars, sensitiveReason } from '../../shared/common-memory';
import { singleLineMemory } from '../../logic/memory-line';
import {
  MIGRATE_RUN_LIMITS,
  type CheckupMemoryMove, type MemoryApplyCode, type MemoryApplyOutcome, type MemoryCandidateNote, type MemoryGuide, type MemoryPasteApp, type MemoryScopeUsage, type MemoryToolId,
  type MigrateMemoryApplyRequest, type MigrateMemoryApplyResult, type MigrateMemoryCandidate, type MigrateMemoryOrigin, type MigrateMemoryPasteView, type MigrateMemoryScanView,
  type MigrateRunView, type WorkScanRow,
} from '../../shared/requests/migrate';
import type { CommonMemoryTables } from '../common-memory-store';
import type { MigrateLedger } from '../store-migrate';
import { splitMemoryText } from './memory-split';
import { collectToolMemories, readMemoryFacts, type MemoryCollectInput, type MemoryFacts } from './other-tool-memory';
import { HIDDEN } from './work-rules';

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

// Pure candidate construction

const sha16 = (...parts: string[]): string => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
/** Candidate key format is tool-or-app:display-path:stamp. Stamp the process salt, source and split text. */
const keyOf = (id: string, display: string, text: string): string => `${id}:${display}:${sha16(SALT, id, display, text)}`;

/** Split pasted text and generate keys. Approval cards use this function to match keys. */
export function pasteItemsOf(app: MemoryPasteApp, text: string): Array<{ key: string; text: string; section?: string; noise?: true }> {
  if (text.length > MIGRATE_RUN_LIMITS.memoryPaste) return [];
  return splitMemoryText(text).items.slice(0, MIGRATE_RUN_LIMITS.memoryCandidates).map(item => ({ key: keyOf(app, PASTE_DISPLAY, item.text), ...item }));
}

/** Does the text contain an external HTTP(S) URL? */
const hasLink = (text: string): boolean => /https?:\/\/[^\s]/i.test(text);

function notesOf(text: string): MemoryCandidateNote[] {
  const notes: MemoryCandidateNote[] = [];
  if (sensitiveReason(text) !== undefined) notes.push('sensitive');
  if ((text.match(HIDDEN) ?? []).length > 0) notes.push('hidden-chars');
  if (hasLink(text)) notes.push('has-link');
  return notes;
}

/** Does the engine already read this file? Report unknown for unreadable settings or inconclusive documentation. */
// Exclude OpenCode because its official rules and ecosystem documentation specify no automatic memory.
function usageOf(tool: MemoryToolId, engines: readonly EngineImportEngine[], facts: MemoryFacts, engineReads: boolean): { usedBy?: EngineImportEngine[]; usedUnknown?: EngineImportEngine[] } {
  if (tool === 'claude' && engines.includes('claude')) {
    // With a custom memory directory, unread default files are ordinary candidates.
    if (!engineReads) return {};
    return facts.claude === 'on' ? { usedBy: ['claude'] } : facts.claude === 'unknown' ? { usedUnknown: ['claude'] } : {};
  }
  if (tool === 'codex' && engines.includes('codex')) {
    return facts.codex === 'on' ? { usedBy: ['codex'] } : facts.codex === 'unknown' ? { usedUnknown: ['codex'] } : {};
  }
  // Tests show Qwen includes global and project memories in requests. Disabled settings are unaccounted for.
  if (tool === 'qwen' && engines.includes('qwen')) return { usedBy: ['qwen'] };
  // Conflicting official sources leave Grok unknown. Gemini is absent from row engines, so avoid claiming active use.
  // Keep MemoryToolId unchanged. Kiro lacks a documented automatic memory location and agy lacks automatic memory (/learn suggests rules).
  if (tool === 'grok' && engines.includes('grok')) return { usedUnknown: ['grok'] };
  return {};
}

/** Snapshot of normalized text sets and character usage built once per scope. */
interface Snapshot {
  sets: Map<string, Set<string>>;
  used: Map<string, number>;
}

const GLOBAL = 'global';

export function createWorkMemory(deps: WorkMemoryDeps) {
  const home = homedir();
  const claudeHome = (): string => deps.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const codexHome = (): string => deps.env.CODEX_HOME?.trim() || join(home, '.codex');
  const limits = { item: SHORT_MEMORY_LIMIT, scope: COMMON_MEMORY_LIMITS.scope };

  function snapshot(): Snapshot {
    const sets = new Map<string, Set<string>>();
    const used = new Map<string, number>();
    for (const memory of deps.tables.list(Date.now())) { // Exclude expired memories from quota and duplicate checks.
      if (memory.place) continue; // Rules have their own size limit.
      const owner = memory.scope === 'project' ? memory.projectId ?? '' : GLOBAL;
      let set = sets.get(owner);
      if (!set) { set = new Set(); sets.set(owner, set); }
      if (!memory.engines && memory.enabled !== false) set.add(singleLineMemory(memory.text) ?? '');
      used.set(owner, (used.get(owner) ?? 0) + memoryChars(memory.text));
    }
    return { sets, used };
  }

  function scopesOf(snap: Snapshot): MemoryScopeUsage[] {
    const scopes: MemoryScopeUsage[] = [{ scope: 'global', used: snap.used.get(GLOBAL) ?? 0 }];
    for (const project of deps.projects()) scopes.push({ scope: 'project', projectId: project.id, name: project.name, used: snap.used.get(project.id) ?? 0 });
    return scopes;
  }

  /** Build one candidate. Check scope sets for duplicates globally or in the suggested project. */
  function candidateOf(snap: Snapshot, input: {
    id: string; origin: MigrateMemoryOrigin; text: string; noise: boolean; hint: string | undefined; usage: ReturnType<typeof usageOf>;
  }): MigrateMemoryCandidate {
    const { text } = input;
    const chars = memoryChars(text);
    const already = snap.sets.get(GLOBAL)?.has(text) === true || (input.hint !== undefined && snap.sets.get(input.hint)?.has(text) === true);
    const inUse = (input.usage.usedBy?.length ?? 0) > 0;
    return {
      key: keyOf(input.id, input.origin.display ?? PASTE_DISPLAY, text), text, chars, origin: input.origin,
      state: already ? 'already' : chars > SHORT_MEMORY_LIMIT ? 'too-long' : 'ready',
      group: input.noise ? 'noise' : inUse ? 'in-use' : 'candidate',
      ...(input.usage.usedBy?.length ? { usedBy: input.usage.usedBy } : {}),
      ...(input.usage.usedUnknown?.length ? { usedUnknown: input.usage.usedUnknown } : {}),
      notes: notesOf(text),
      scopeHint: input.hint !== undefined ? 'project' : 'global',
    };
  }

  /** Build up to 200 memory candidates for the scan row folder. Return an empty result for an unusable folder. */
  async function readRow(line: WorkScanRow, snap: Snapshot): Promise<{ candidates: MigrateMemoryCandidate[]; guides: MemoryGuide[]; problems: number; truncated: boolean; projectId?: string }> {
    const empty = { candidates: [], guides: [], problems: 0, truncated: false };
    let realFolder: string;
    try { realFolder = await realpath(line.folder); } catch { return empty; }
    if (deps.sensitive(realFolder)) return empty;
    const input: MemoryCollectInput = { folder: line.folder, home, env: deps.env, platform: process.platform, claudeHome: claudeHome(), codexHome: codexHome(), sensitive: real => deps.sensitive(real) };
    const facts = await readMemoryFacts(input);
    const found = await collectToolMemories(input, facts);
    const engines = line.engines.map(entry => entry.engine);
    const projectId = deps.projectIdOfPath(line.folder);
    const candidates: MigrateMemoryCandidate[] = [];
    const seen = new Set<string>();
    let truncated = found.more;
    // Visit active locations first so deduplication keeps the active candidate when defaults contain identical text.
    for (const source of [...found.sources].sort((a, b) => Number(b.engineReads) - Number(a.engineReads))) {
      if (source.more) truncated = true;
      const usage = usageOf(source.tool, engines, facts, source.engineReads);
      const hint = source.scope === 'repo' ? projectId : undefined;
      for (const item of source.items) {
        // Keep identical text once per tool, including matches between the folder and Git root.
        const once = `${source.tool}\0${item.text}`;
        if (seen.has(once)) continue;
        seen.add(once);
        if (candidates.length >= MIGRATE_RUN_LIMITS.memoryCandidates) { truncated = true; continue; }
        candidates.push(candidateOf(snap, {
          id: source.tool, text: item.text, noise: item.noise === true, hint, usage,
          origin: { tool: source.tool, display: source.display, ...(item.section ? { section: item.section } : {}) },
        }));
      }
    }
    return { candidates, guides: found.guides, problems: found.problems.length, truncated, ...(projectId ? { projectId } : {}) };
  }

  /** Candidates from pasted text. App selection affects only source display. */
  function readPaste(app: MemoryPasteApp, text: string, snap: Snapshot): { candidates: MigrateMemoryCandidate[]; dropped: number; truncated: boolean } {
    if (text.length > MIGRATE_RUN_LIMITS.memoryPaste) return { candidates: [], dropped: 0, truncated: true };
    const split = splitMemoryText(text);
    const candidates = split.items.map(item => candidateOf(snap, {
      id: app, text: item.text, noise: item.noise === true, hint: undefined, usage: {},
      origin: { app, ...(item.section ? { section: item.section } : {}) },
    }));
    return { candidates, dropped: split.dropped, truncated: split.more };
  }

  function pageOf(all: MigrateMemoryCandidate[], offset: number): Pick<MigrateMemoryScanView, 'candidates' | 'total' | 'offset' | 'nextOffset' | 'more'> {
    const at = Math.min(Math.max(0, Math.floor(Number.isFinite(offset) ? offset : 0)), all.length);
    const page = all.slice(at, at + MIGRATE_RUN_LIMITS.memoryCandidates);
    return { candidates: page, total: all.length, offset: at, nextOffset: at + page.length, more: at + page.length < all.length };
  }

  /** Summarize once on row expansion. Return undefined without selectable or active memories, notices or unreadable files. */
  async function summary(line: WorkScanRow): Promise<CheckupMemoryMove | undefined> {
    const snap = snapshot();
    const found = await readRow(line, snap);
    const tools = new Map<MemoryToolId, { count: number; ready: number; inUse: number }>();
    let pending = 0;
    let inUse = 0;
    for (const item of found.candidates) {
      const tool = item.origin.tool;
      if (!tool || item.state === 'already' || item.group === 'noise') continue;
      const entry = tools.get(tool) ?? { count: 0, ready: 0, inUse: 0 };
      entry.count += 1;
      if (item.group === 'in-use') { entry.inUse += 1; inUse += 1; } else { entry.ready += 1; pending += 1; }
      tools.set(tool, entry);
    }
    // Show the row even without candidates for unsupported formats (Windsurf) or unreadable files.
    if (pending === 0 && inUse === 0 && found.guides.length === 0 && found.problems === 0) return undefined;
    return { pending, inUse, tools: [...tools].map(([tool, entry]) => ({ tool, ...entry })), guides: found.guides, problems: found.problems };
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
      const snap = snapshot();
      const found = await readRow(line, snap);
      lastScan = { scanId, rowId, candidates: found.candidates };
      return {
        ...pageOf(found.candidates, offset), ...(found.truncated ? { truncated: true as const } : {}),
        guides: found.guides, scopes: scopesOf(snap), limits, ...(found.projectId ? { projectId: found.projectId } : {}),
      };
    },

    /** Split pasted text into candidates without file or database access. */
    paste(app: MemoryPasteApp, text: string, offset = 0): MigrateMemoryPasteView {
      const snap = snapshot();
      const found = readPaste(app, text, snap);
      return {
        ...pageOf(found.candidates, offset), ...(found.truncated ? { truncated: true as const } : {}),
        guides: [], scopes: scopesOf(snap), limits, dropped: found.dropped,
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
        const snap = snapshot();
        const candidates = source.kind === 'row' ? (await readRow(line as WorkScanRow, snap)).candidates : readPaste(source.app, source.text, snap).candidates;
        return applyItems(request, candidates);
      } finally { applying = false; }
    },

    running(): boolean { return applying; },
  };
}

export type WorkMemory = ReturnType<typeof createWorkMemory>;
