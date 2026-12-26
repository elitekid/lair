// Check eligibility before deleting projects and imported conversations created by a migration run. The order of
// items and checks is in native/checkpoints/work_undo.pruv; this reads the app state one fact at a time.
// Remove only items created by that run without later user activity. Skip uncertain cases and preserve original terminal history.
// Depend only on WorkUndoDeps and return codes without UI text.
// Avoid await between evaluation and deletion. Build reference sets and inspect rule files via lstatSync
// in the same turn as evaluation and immediate deletion to prevent intervening edits.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_RULE_NAMES, type Project, type Session, type SessionFolder } from '../../shared/contracts';
import type { MigrateUndoCode, MigrateUndoPreview, MigrateUndoPreviewItem } from '../../shared/requests/migrate';
import { ENGINE_IMPORT_ENGINES } from '../../shared/engine-import';
import { removeGrokCopy } from '../engine-import';
import { samePath } from '../path-compare';
import { defaultFolderName } from '../project-default-folder';
import { relocateScope, type RelocateScopeDeps } from '../project-relocate/scope';
import { mcpOAuthSecretKey, mcpSecretKeysOf } from '../mcp-registry';
import type { SessionStore } from '../store';
import type { MigrateItemRow, MigrateLedger, MigrateRunRow } from '../store-migrate';
import { mcpBaseline, type WorkMcpPort } from './work-mcp';
import type { WorkRulesPort } from './work-rules';
import { createRulesUndo } from './work-rules-undo';
import { migrateNative } from './native';


/** Items per yield and reference set rebuild. */
const BATCH = 50;
/** Preview items per page. */
const PREVIEW_PAGE = 200;

/** Allow only conversation fields expected immediately after import. Skip unknown fields even as Session grows. */
const THREAD_ALLOWED: ReadonlySet<string> = new Set([
  'id', 'title', 'projectPath', 'engine', 'model', 'account', 'effort', 'speed', 'mode', 'web', 'createdAt', 'updatedAt', 'seenAt', 'turns',
  'instructionLanguage', 'folderId', 'projectId', 'externalThread', 'engineThreads',
]);
/** Allowed project fields. */
const PROJECT_ALLOWED: ReadonlySet<string> = new Set(['id', 'name', 'path', 'createdAt', 'defaultFolderId', 'rolePolicyRevision']);

/** Only app settings fields needed to read project scope. */
export interface WorkUndoSettings {
  mcpServers?: ReadonlyArray<{ scope: { kind: string; projectId?: string } }>;
  lairCustomSkills?: ReadonlyArray<{ projectId?: string }>;
}

/** Dependencies for ledger access, conversation and project reads, eligibility checks and deletion. */
export interface WorkUndoDeps {
  ledger(): MigrateLedger;
  session(id: string): Session | undefined;
  sessionList(): Iterable<Session>;
  project(id: string): Project | undefined;
  projectList(): Iterable<Project>;
  folder(id: string): SessionFolder | undefined;
  /** Registration naming function for comparing default project names. */
  projectName(path: string): string;
  /** Inputs to project impact calculations. */
  relocate: RelocateScopeDeps;
  store: Pick<SessionStore, 'readDraft' | 'readSchedules' | 'readProjectSources' | 'commonMemory' | 'mcpCallExists'>;
  /** Three narrow functions from work-mcp.ts for reading and deleting MCP servers. */
  mcp: Pick<WorkMcpPort, 'mcpServerList' | 'mcpHasSecret' | 'mcpRemove'>;
  /** Rule file reads, replacement, deletion and shared rule requests for work-rules-undo.ts. */
  rules: WorkRulesPort;
  settings(): WorkUndoSettings;
  /** Match conversation deletion blocks for running, preparing, compacting, delegating and pending result saves. */
  deleteBlocked(session: Session): boolean;
  /** Backup or import from production Lair in progress. */
  appBusy(): boolean;
  /** Delete and clean up a conversation without touching the restore slot or calling changed. */
  removeImportedSession(session: Session): void;
  removeProject(projectId: string): void;
  removeFolder(folderId: string): void;
  /** App home containing Grok copies (target) and original home (source). */
  grokHomes(session: Session): { target: string; source: string };
  /** Include conversation IDs deleted in this batch so split-pane sets can be pruned. */
  changed(removedSessionIds: readonly string[]): void;
  /** After shared memory deletion bump the fingerprint so the UI and future requests use fresh memory. Also notify in place of changed. */
  memoryChanged(): void;
}

/** Rebuild eligibility inputs for each batch. */
export interface UndoCtx {
  deps: WorkUndoDeps;
  startedAt: string;
  /** Conversation IDs referenced by parent, branch or settingsAssistant in other conversations. */
  sessionRefs: ReadonlySet<string>;
  /** Conversation IDs referenced by schedules. */
  scheduleRefs: ReadonlySet<string>;
  /** Project IDs with shared memory. */
  memoryProjects: ReadonlySet<string>;
}

export type WorkUndoOutcome = { refused: 'gone' | 'running' | 'busy' | 'nothing' } | { undone: number; skipped: number };

const yieldNow = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

function undoRecord(item: MigrateItemRow): Record<string, unknown> {
  return typeof item.undo === 'object' && item.undo !== null && !Array.isArray(item.undo) ? item.undo as Record<string, unknown> : {};
}

/** Ledger kinds as the native item bytes number them; other kinds are 0. */
const KINDS: ReadonlyMap<string, number> = new Map([['memory', 1], ['mcp', 2], ['thread', 3], ['project', 4], ['rule-file', 5], ['common-rule', 6]]);

/** Items this run created and has not undone, in the order they are handled. A run leaves out items recorded as gone. */
function selectItems(items: MigrateItemRow[], preview: boolean) {
  const rows = new Uint8Array(items.length);
  items.forEach((item, index) => {
    const record = undoRecord(item);
    rows[index] = (KINDS.get(item.kind) ?? 0) * 8 + (record.created === true ? 1 : 0) + (record.undoneAt !== undefined ? 2 : 0) + (record.skipped === 'gone' ? 4 : 0);
  });
  const picked = migrateNative().wuSelect(rows, preview);
  const at = (index: number): MigrateItemRow => items[index] as MigrateItemRow;
  return { ordered: picked.ordered.map(at), ruleItems: picked.rules.map(at) };
}

/** Reason codes in the order of the native judgment numbers. */
const CODES: ReadonlyArray<MigrateUndoCode | undefined> = [
  undefined, 'gone', 'running', 'thread-requests', 'thread-draft', 'thread-attachments', 'thread-changed', 'unknown', 'thread-linked',
  'mcp-applied', 'mcp-called', 'mcp-changed', 'memory-changed', 'project-existed', 'project-chats', 'project-sources', 'project-folders',
  'project-rules', 'project-changed', 'project-linked',
];

/** The native checks of each kind, read once. */
const checks: Array<ReturnType<ReturnType<typeof migrateNative>['wuChecks']> | undefined> = [];

/** Read the facts in the order of the native checks until one keeps the item. */
function decide(kind: number, fact: (check: number) => boolean, taken = false): MigrateUndoCode | undefined {
  for (const check of (checks[kind] ??= migrateNative().wuChecks(kind))) {
    if ((check.fact === 0 ? taken : fact(check.fact)) === check.fails) return CODES[check.code];
  }
  return undefined;
}

/** The same judgment where a failed read means the state is unknown. */
function judged(kind: number, fact: (check: number) => boolean, taken: boolean): MigrateUndoCode | undefined {
  try { return decide(kind, fact, taken); } catch { return 'unknown'; }
}

const isRecord = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

function emptyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

/** Is any field outside the allowlist nonempty? */
function foreignField(value: object, allowed: ReadonlySet<string>): string | undefined {
  for (const [key, entry] of Object.entries(value)) if (!allowed.has(key) && !emptyValue(entry)) return key;
  return undefined;
}

/** Save post-import conversation settings in ledger undo to detect edits even to allowed fields. Keep field order fixed for JSON.stringify comparisons. */
export function threadBaseline(session: Session): Record<string, unknown> {
  const source = session as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['model', 'account', 'effort', 'speed', 'mode', 'web', 'folderId', 'projectId']) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

/** Synchronously check for project rule changes since registration in the same turn as evaluation. */
function projectRulesState(project: Project): 'rules' | 'unknown' | undefined {
  const since = Date.parse(project.createdAt);
  let state: 'rules' | 'unknown' | undefined = Number.isNaN(since) ? 'unknown' : undefined;
  for (const name of PROJECT_RULE_NAMES) {
    try {
      const info = lstatSync(join(project.path, name), { throwIfNoEntry: false });
      if (info && !(info.mtimeMs < since)) return 'rules';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Missing paths, including those below a file, count as absent. Treat other errors conservatively as unreadable.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') state ??= 'unknown';
    }
  }
  return state;
}

/** Return undefined for eligible conversations, a reason code for skips and unknown on exceptions. */
export function judgeThread(item: MigrateItemRow, ctx: UndoCtx, taken = false): MigrateUndoCode | undefined {
  const { deps } = ctx;
  let session: Session | undefined;
  let thread = '';
  let folder = '';
  let fields = 0;
  return judged(0, stage => {
    if (stage === 1) { session = item.targetRef ? deps.session(item.targetRef) : undefined; return session !== undefined; }
    const found = session as Session;
    if (stage === 2) return deps.deleteBlocked(found);
    // The turn skeleton retains imported and status. Only three heavy fields are stored separately, so skip body reads.
    if (stage === 3) return found.turns.some(turn => !turn.imported || turn.status !== 'completed');
    if (stage === 4) return deps.store.readDraft(found.id).text.trim() !== '';
    if (stage === 5) {
      for (const [key, value] of Object.entries(found)) {
        if (THREAD_ALLOWED.has(key) || emptyValue(value)) continue;
        fields |= key === 'pendingAttachments' || key === 'excludedScenes' ? 1 : 2;
      }
      return (fields & 1) !== 0;
    }
    if (stage === 6) return (fields & 2) !== 0;
    // Without a baseline, keep the item because edits cannot be detected.
    if (stage === 7) { const baseline = undoRecord(item).baseline; return isRecord(baseline) && JSON.stringify(baseline) === JSON.stringify(threadBaseline(found)); }
    if (stage === 8) {
      const split = item.sourceRef.indexOf('\n');
      thread = split < 0 ? '' : item.sourceRef.slice(split + 1);
      folder = typeof item.detail.folder === 'string' ? item.detail.folder : '';
      return thread !== '' && folder !== '';
    }
    // Conversations with importedAt before run start belong to an earlier operation.
    if (stage === 9) { const origin = found.externalThread; return origin !== undefined && origin.thread === thread && !(origin.importedAt < ctx.startedAt); }
    if (stage === 10) return samePath(found.projectPath, folder);
    if (stage === 11) {
      const slots = Object.values(found.engineThreads ?? {});
      const slot = slots[0];
      return slots.length === 1 && slot !== undefined && slot.threadId === thread && slot.lastTurnId === found.turns.at(-1)?.id;
    }
    if (stage === 12) return ctx.sessionRefs.has(found.id) || ctx.scheduleRefs.has(found.id);
    return deps.store.commonMemory.listSession(found.id).length > 0;
  }, taken);
}

/** Return undefined for eligible MCP servers, a reason code for skips and unknown on exceptions. Ignore the latest connection test (lastCheck). */
export function judgeMcp(item: MigrateItemRow, ctx: UndoCtx, taken = false): MigrateUndoCode | undefined {
  const { deps } = ctx;
  let server: ReturnType<WorkUndoDeps['mcp']['mcpServerList']>[number] | undefined;
  let own = new Set<string>();
  /** A secret or login the import did not create. */
  const added = (key: string): boolean => !own.has(key) && deps.mcp.mcpHasSecret(key);
  return judged(1, stage => {
    if (stage === 1) { server = item.targetRef ? deps.mcp.mcpServerList().find(entry => entry.id === item.targetRef) : undefined; return server !== undefined; }
    const found = server as NonNullable<typeof server>;
    if (stage === 2) return Object.values(found.engines).some(on => on) || found.engineApplied === true;
    if (stage === 3) return deps.store.mcpCallExists(found.id);
    if (stage === 4) { const baseline = undoRecord(item).baseline; return isRecord(baseline) && JSON.stringify(baseline) === JSON.stringify(mcpBaseline(found)); }
    if (stage === 5) return Object.keys(found.tools).length > 0;
    if (stage === 6) {
      const keys = undoRecord(item).secretKeys;
      own = new Set(Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []);
      // Preserve secrets and logins added after import.
      return mcpSecretKeysOf(found).some(added);
    }
    // Preserve OAuth secrets (client-secret and client) supplied by users after import.
    if (stage === 7) return (['client-secret', 'client'] as const).some(part => added(mcpOAuthSecretKey(found.id, part)));
    return deps.mcp.mcpHasSecret(mcpOAuthSecretKey(found.id, 'token'));
  }, taken);
}

/** Check memory synchronously for immediate deletion. Return undefined on success, gone if missing or memory-changed on version mismatch. Edits and moves both advance the version. */
export function judgeMemory(item: MigrateItemRow, ctx: UndoCtx, taken = false): MigrateUndoCode | undefined {
  let memory: ReturnType<WorkUndoDeps['store']['commonMemory']['get']> | undefined;
  return judged(2, stage => {
    if (stage === 1) { memory = item.targetRef ? ctx.deps.store.commonMemory.get(item.targetRef) : undefined; return Boolean(memory); }
    const rev = undoRecord(item).rev;
    return typeof rev === 'number' && memory?.rev === rev;
  }, taken);
}

/** Check project eligibility. willGo contains conversation IDs being deleted together. */
export function judgeProject(item: MigrateItemRow, ctx: UndoCtx, willGo: ReadonlySet<string>, taken = false): MigrateUndoCode | undefined {
  const { deps } = ctx;
  let project: Project | undefined;
  let scope: ReturnType<typeof relocateScope> | undefined;
  let rules: ReturnType<typeof projectRulesState>;
  return judged(3, stage => {
    if (stage === 1) { project = item.targetRef ? deps.project(item.targetRef) : undefined; return project !== undefined; }
    const found = project as Project;
    if (stage === 2) return found.createdAt < ctx.startedAt;
    if (stage === 3) { scope = relocateScope(deps.relocate, found, found.path); return scope.sessionIds.some(id => !willGo.has(id)); }
    if (stage === 4) return deps.store.readProjectSources(found.id).length > 0;
    if (stage === 5) return Boolean(found.folders?.length);
    if (stage === 6) { rules = projectRulesState(found); return rules === 'rules'; }
    if (stage === 7) {
      const registered = undoRecord(item).path;
      return foreignField(found, PROJECT_ALLOWED) !== undefined || found.name !== deps.projectName(found.path)
        || (typeof registered === 'string' && registered !== found.path);
    }
    if (stage === 8) {
      const counts = (scope as ReturnType<typeof relocateScope>).counts;
      return counts.worktrees > 0 || counts.schedules > 0 || counts.browserKeys > 0 || counts.checkpoints > 0 || counts.githubPrs > 0
        || counts.ruleTargets > 0 || counts.delegations > 0;
    }
    if (stage === 9) {
      const settings = deps.settings();
      return ctx.memoryProjects.has(found.id)
        || (settings.mcpServers ?? []).some(server => server.scope.kind === 'project' && server.scope.projectId === found.id)
        || (settings.lairCustomSkills ?? []).some(skill => skill.projectId === found.id);
    }
    return rules === 'unknown';
  }, taken);
}

/** After project deletion remove the default organizational folder only if eligible. */
function removeDefaultFolder(deps: WorkUndoDeps, project: Project): void {
  const id = project.defaultFolderId;
  if (!id) return;
  let folder: SessionFolder | undefined;
  const kept = decide(4, stage => {
    if (stage === 1) { folder = deps.folder(id); return folder !== undefined && folder.auto === true && !(folder.createdAt < project.createdAt); }
    const found = folder as SessionFolder;
    // Require the original default name and path to preserve folders edited by users.
    if (stage === 2) return found.name === defaultFolderName(project.name) && found.path === project.path;
    if (stage === 3) { for (const session of deps.sessionList()) if (session.folderId === id) return true; return false; }
    for (const other of deps.projectList()) if (other.defaultFolderId === id) return true;
    return false;
  });
  if (kept === undefined) deps.removeFolder(id);
}

export function createWorkUndo(deps: WorkUndoDeps, lock: { busy(): boolean }) {
  let disposed = false;
  let going = false;
  const rulesUndo = createRulesUndo({ rules: deps.rules, ledger: deps.ledger });

  /** Cache the latest preview to avoid repeating all checks for later pages. */
  let cached: { runId: string; undo: MigrateUndoPreview['undo']; skip: MigrateUndoPreview['skip']; alreadyKept: number; rows: MigrateUndoPreviewItem[] } | undefined;

  /** Build batch inputs synchronously in the same turn as evaluation. */
  async function batchCtx(run: MigrateRunRow): Promise<UndoCtx> {
    const sessionRefs = new Set<string>();
    for (const session of deps.sessionList()) {
      for (const id of [session.parent?.sessionId, session.branch?.fromSessionId, session.branch?.rootId, session.settingsAssistant?.fromSessionId]) if (id) sessionRefs.add(id);
    }
    const scheduleRefs = new Set<string>();
    for (const schedule of deps.store.readSchedules()) {
      const chat = schedule.chat?.kind === 'same' ? schedule.chat.sessionId : undefined;
      if (chat) {
        scheduleRefs.add(chat);
        // Schedules reporting results to a parent also reference the conversation's parent.
        const parent = schedule.notifyParent ? deps.session(chat)?.parent?.sessionId : undefined;
        if (parent) scheduleRefs.add(parent);
      }
      for (const entry of schedule.runs) if (entry.sessionId) scheduleRefs.add(entry.sessionId);
      if (schedule.doneRun) scheduleRefs.add(schedule.doneRun.sessionId);
      if (schedule.lastSessionId) scheduleRefs.add(schedule.lastSessionId);
    }
    return { deps, startedAt: run.startedAt, sessionRefs, scheduleRefs, memoryProjects: new Set(deps.store.commonMemory.projectIdsWithMemory()) };
  }

  /** Slice one page of results. Clear the cache on the last page (more is false). */
  function pageOf(base: MigrateUndoPreview, from: NonNullable<typeof cached>, offset: number): MigrateUndoPreview {
    const at = Math.min(Math.max(0, Math.floor(offset)), from.rows.length);
    const page = from.rows.slice(at, at + PREVIEW_PAGE);
    const more = at + page.length < from.rows.length;
    if (!more) cached = undefined;
    return { ...base, undo: from.undo, skip: from.skip, alreadyKept: from.alreadyKept, items: page, nextOffset: at + page.length, more };
  }

  const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

  return {
    /** Preview current undo eligibility without saving. */
    async preview(runId: string, offset: number): Promise<MigrateUndoPreview> {
      const base: MigrateUndoPreview = {
        runId, undo: { projects: 0, threads: 0, mcps: 0, rules: 0, memories: 0 }, skip: { projects: 0, threads: 0, mcps: 0, rules: 0, memories: 0 },
        alreadyKept: 0, items: [], nextOffset: offset, more: false,
      };
      const ledger = deps.ledger();
      const run = ledger.readRun(runId);
      if (!run) return { ...base, gone: true };
      if (run.state === 'running') return { ...base, refused: 'running' };
      if (disposed || going) return { ...base, refused: 'busy' };
      // Reuse the same run's cached preview for later pages. Always reevaluate offset zero.
      const kept = offset !== 0 && cached?.runId === runId ? cached : undefined;
      if (kept) return pageOf(base, kept, offset);
      cached = undefined;
      const items = ledger.undoItems(runId);
      const { ordered, ruleItems } = selectItems(items, true);
      const verdicts = new Map<number, MigrateUndoCode | undefined>();
      const willGo = new Set<string>();
      const passed = new Set<string>();
      for (let at = 0; at < ordered.length; at += BATCH) {
        await yieldNow();
        if (disposed) return { ...base, refused: 'busy' };
        const batch = ordered.slice(at, at + BATCH);
        const ctx = await batchCtx(run);
        for (const item of batch) {
          // A second item pointing to the same ID loses its target when the first deletes it.
          const taken = item.targetRef !== undefined && passed.has(item.targetRef);
          const code = item.kind === 'mcp' ? judgeMcp(item, ctx, taken) : item.kind === 'thread' ? judgeThread(item, ctx, taken)
            : item.kind === 'memory' ? judgeMemory(item, ctx, taken) : judgeProject(item, ctx, willGo, taken);
          if (code === undefined && item.targetRef) { passed.add(item.targetRef); if (item.kind === 'thread') willGo.add(item.targetRef); }
          verdicts.set(item.seq, code);
        }
      }
      // Rule items need file reads, so evaluate them separately outside the synchronous loop above.
      if (ruleItems.length) {
        await yieldNow();
        if (disposed) return { ...base, refused: 'busy' };
        for (const [seq, code] of await rulesUndo.judge(ruleItems)) verdicts.set(seq, code);
        if (disposed) return { ...base, refused: 'busy' };
      }
      // Every selected item has a verdict. Rows keep the ledger order, skipped ones listed before undoable ones.
      const rows: MigrateUndoPreviewItem[] = [];
      for (const item of items) {
        if (!verdicts.has(item.seq)) continue;
        const code = verdicts.get(item.seq);
        const kind = item.kind === 'mcp' ? 'mcp' : item.kind === 'thread' ? 'thread' : item.kind === 'rule-file' ? 'rule-file' : item.kind === 'common-rule' ? 'common-rule' : item.kind === 'memory' ? 'memory' : 'project';
        const engine = ENGINE_IMPORT_ENGINES.find(candidate => candidate === text(item.detail.engine));
        const title = text(item.detail.title);
        rows.push({
          seq: item.seq, kind, folder: text(item.detail.folder) ?? '', ...(title ? { title } : {}),
          ...(engine ? { engine } : {}),
          verdict: code ? 'skip' : 'undo', ...(code ? { code } : {}),
        });
      }
      const marks = new Uint8Array(rows.length);
      rows.forEach((row, index) => { marks[index] = (KINDS.get(row.kind) ?? 0) * 2 + (row.verdict === 'skip' ? 1 : 0); });
      const sorted = migrateNative().wuPreviewOrder(marks);
      const count = (values: number[]): MigrateUndoPreview['undo'] => ({ projects: values[0] ?? 0, threads: values[1] ?? 0, mcps: values[2] ?? 0, rules: values[3] ?? 0, memories: values[4] ?? 0 });
      const all = sorted.order.map(index => rows[index] as MigrateUndoPreviewItem);
      const fresh = { runId, undo: count(sorted.undo), skip: count(sorted.skip), alreadyKept: ledger.alreadyProjects(runId), rows: all };
      const result = pageOf(base, fresh, offset);
      cached = result.more ? fresh : undefined;
      return result;
    },

    /** Delete only items that pass the check. Log each immediately so closing the app midway requires no recovery. */
    async run(runId: string): Promise<WorkUndoOutcome> {
      if (disposed || lock.busy() || deps.appBusy() || going) return { refused: 'busy' };
      const ledger = deps.ledger();
      const run = ledger.readRun(runId);
      if (!run) return { refused: 'gone' };
      if (run.state === 'running') return { refused: 'running' };
      const { ordered, ruleItems } = selectItems(ledger.undoItems(runId), false);
      if (!ordered.length && !ruleItems.length) return { refused: 'nothing' };
      going = true;
      cached = undefined;
      let undone = 0;
      let skipped = 0;
      const gone = new Set<string>();
      try {
        // Process rule items separately before the synchronous loop below because they require file reads.
        if (ruleItems.length && !disposed && !deps.appBusy()) {
          try {
            const done = await rulesUndo.run(runId, ruleItems, () => disposed || deps.appBusy());
            undone += done.undone;
            skipped += done.skipped;
          } catch { /* Items were logged individually. Reevaluate remaining items on retry. */ }
        }
        for (let at = 0; at < ordered.length; at += BATCH) {
          await yieldNow();
          // Stop before touching remaining items if backup or import started during undo.
          if (disposed || deps.appBusy()) break;
          const batch = ordered.slice(at, at + BATCH);
          const ctx = await batchCtx(run);
          if (disposed || deps.appBusy()) break;
          const copies: Array<{ seq: number; undo: Record<string, unknown>; folder: string; thread: string; target: string; source: string }> = [];
          let memoryRemoved = false;
          const removedSessions: string[] = [];
          // No await below. Evaluate and delete in the same turn as reference set construction.
          for (const item of batch) {
            const record = undoRecord(item);
            try {
              const code = item.kind === 'mcp' ? judgeMcp(item, ctx) : item.kind === 'thread' ? judgeThread(item, ctx) : item.kind === 'memory' ? judgeMemory(item, ctx) : judgeProject(item, ctx, gone);
              if (code) { ledger.setItemUndo(runId, item.seq, { ...record, skipped: code }); skipped++; continue; }
              const id = item.targetRef as string;
              let copy: { folder: string; thread: string; target: string; source: string } | undefined;
              let copyLeft = false;
              if (item.kind === 'memory') {
                // The version should still match in this turn. Skip on rejection if storage just changed.
                const removed = deps.store.commonMemory.remove(id, undoRecord(item).rev as number);
                if (!removed.ok) { ledger.setItemUndo(runId, item.seq, { ...record, skipped: 'memory-changed' }); skipped++; continue; }
                memoryRemoved = true;
              } else if (item.kind === 'mcp') {
                deps.mcp.mcpRemove(id);
              } else if (item.kind === 'thread') {
                const session = deps.session(id) as Session;
                if (session.externalThread?.engine === 'grok') {
                  try {
                    const homes = deps.grokHomes(session);
                    copy = { folder: String(item.detail.folder), thread: item.sourceRef.slice(item.sourceRef.indexOf('\n') + 1), target: homes.target, source: homes.source };
                  } catch { copyLeft = true; }
                }
                deps.removeImportedSession(session);
                gone.add(id);
                removedSessions.push(id);
              } else {
                const project = deps.project(id) as Project;
                deps.removeProject(id);
                removeDefaultFolder(deps, project);
              }
              const { skipped: _dropped, ...rest } = record;
              const next = { ...rest, undoneAt: new Date().toISOString() };
              // Record copyLeft before deleting copies so leftovers remain visible across shutdown. Clear it on success below.
              ledger.setItemUndo(runId, item.seq, copyLeft || copy ? { ...next, copyLeft: true } : next);
              undone++;
              if (copy) copies.push({ seq: item.seq, undo: next, ...copy });
            } catch {
              // Record individual exceptions as unknown for that item and continue.
              skipped++;
              try { ledger.setItemUndo(runId, item.seq, { ...record, skipped: 'unknown' }); } catch { /* Reevaluate on retry if logging fails. */ }
            }
          }
          try { deps.changed(removedSessions); } catch { /* Continue undo despite notification failure. */ }
          // After memory deletion bump the fingerprint to refresh the UI and subsequent requests.
          if (memoryRemoved) { try { deps.memoryChanged(); } catch { /* Continue undo despite notification failure. */ } }
          // Await Grok copy file deletions after the batch. Clear copyLeft only on success.
          for (const copy of copies) {
            const removed = await removeGrokCopy(copy.target, copy.source, copy.folder, copy.thread).catch(() => false);
            if (removed) {
              try { ledger.setItemUndo(runId, copy.seq, copy.undo); } catch { /* Conservatively retain the leftover copy flag on write failure. */ }
            }
          }
        }
        if (!disposed) {
          const after = ledger.readRun(runId);
          if (after && after.counts.undoable === 0 && after.counts.undone > 0) ledger.setRunState(runId, 'undone');
        }
      } finally { going = false; }
      return { undone, skipped };
    },

    running(): boolean { return going; },
    dispose(): void { disposed = true; cached = undefined; },
  };
}

export type WorkUndo = ReturnType<typeof createWorkUndo>;
