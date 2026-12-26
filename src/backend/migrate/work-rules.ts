// Find other tools' rules, rules unreadable by this folder's engines and personal rules for a scan row. Build before and after text for targets.
// Depend only on WorkRulesDeps and return codes without UI text.
// Reuse work-checkup.ts verdicts directly. Scan once when expanding a row and once when opening the panel, keeping bulk listings separate.
// apply looks up findPlans results by key and groups writes by file. work-rules-undo.ts handles undo.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type {
  CheckupRuleMove, MigrateRulesApplyRequest, MigrateRulesApplyResult, MigrateRulesPreviewView, MigrateRulesScanView, MigrateRunView, RuleApplyCode,
  RuleApplyOutcome, RuleCandidate, RuleCandidateKind, RuleCandidateWrite, RuleCommonView, RuleNote, RuleRefuseCode, RuleScanProblem,
  RuleToolId, RuleWriteAction, WorkScanRow,
} from '../../shared/requests/migrate';
import { COMMON_MEMORY_LIMITS, sensitiveReason } from '../../shared/common-memory';
import type { CommonRulesView } from '../../shared/rules-types';
import { COMMON_RULES_LIMIT, rulesOverLimit } from '../common-rules';
import type { FileAccess } from '../files';
import type { MigrateLedger } from '../store-migrate';
import { migrateNative, platformCode, type NativeRulePlan, type NativeRulePlanAsk, type NativeRuleWrite } from './native';
import { DETAIL_LIMIT, RULE_FILE_LIMIT, TOOL_RULE_NAMES, collectToolRules } from './other-tool-rules';
import type { CheckupRulesFacts } from './work-checkup';

/** Per-process salt for candidate stamps. Restarting the app invalidates old keys. */
const SALT = randomBytes(8).toString('hex');
/** Convert code point ranges to regex character ranges. */
const span = (from: number, to: number): string => `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`;

/** Rule write operations shared with undo (work-undo), including three file access functions and shared rule requests. */
export interface WorkRulesPort {
  selection(): { enabled(id: string): boolean; allowed(path: string): boolean };
  files: Pick<FileAccess, 'readRuleTarget' | 'replaceRuleFile' | 'removeRuleFile'>;
  commonRules(value: unknown): Promise<CommonRulesView>;
}

export interface WorkRulesDeps {
  lineOf(scanId: string, rowId: string): WorkScanRow | undefined;
  env: NodeJS.ProcessEnv;
  /** Check real path sensitivity as in the migration check. */
  sensitive(realPath: string): boolean;
  /** Shared rule requests, limited here to reads. */
  commonRules: WorkRulesPort['commonRules'];
  selection: WorkRulesPort['selection'];
  /** Check results from work-checkup.ts rulesFacts. */
  facts(line: WorkScanRow): Promise<CheckupRulesFacts>;
  /** Replace a rule file via FileAccess.replaceRuleFile during apply. */
  replaceFile: WorkRulesPort['files']['replaceRuleFile'];
  /** Ledger storage may throw after closing. */
  ledger(): MigrateLedger;
  /** Is undo running? */
  undoRunning(): boolean;
  /** Read the initial run snapshot from the ledger. */
  read(runId: string, offset: number): MigrateRunView;
}

// Last scan slot for approval cards

/** Approval cards use the latest scan to show each source, target, added line count, lost conditions and first 2,000 added characters. */
export interface LastRulesScan {
  scanId: string;
  rowId: string;
  candidates: RuleCandidate[];
  /** First 2,000 added characters by candidate key. */
  added: Map<string, string>;
  /** Keys of candidates whose full memory text looks sensitive. */
  sensitive: Set<string>;
  /** Current user shared rule state for displaying actual shared file paths on the approval card. */
  common?: RuleCommonView;
}

let lastScan: LastRulesScan | undefined;

export function lastRulesScan(): LastRulesScan | undefined { return lastScan; }

// Planning runs in native/checkpoints/work_rules.pruv. It reads the targets and builds their text there.

export const HIDDEN = new RegExp(
  `[${span(0x200b, 0x200f)}${span(0x202a, 0x202e)}${span(0x2060, 0x2064)}${span(0x2066, 0x2069)}${String.fromCodePoint(0xfeff)}]|[${span(0xe0000, 0xe007f)}]`, 'gu',
);

interface Plan {
  candidate: RuleCandidate;
  writes: NativeRuleWrite[];
  /** User shared rule text after the change, plus the version read. */
  common?: { after: string; revision: number; covered: Set<string> };
  /** First 2,000 added characters for the card. */
  added: string;
  /** Full source body for the write transforms, filled for apply only. */
  body: string;
}

interface Found {
  plans: Plan[];
  problems: RuleScanProblem[];
  more: boolean;
  common?: RuleCommonView;
}

function planOf(plan: NativeRulePlan, revision: number): Plan {
  const writes: RuleCandidateWrite[] = plan.writes.map(item => ({
    path: item.path, display: item.display, action: item.action as RuleWriteAction, addedLines: item.addedLines, removedLines: item.removedLines,
  }));
  const candidate: RuleCandidate = {
    key: plan.key, kind: plan.kind as RuleCandidateKind, ...(plan.tool ? { tool: plan.tool as RuleToolId } : {}), scope: plan.scope as RuleCandidate['scope'],
    display: plan.display, verdict: plan.verdict as RuleCandidate['verdict'], ...(plan.refused ? { refused: plan.refused as RuleRefuseCode } : {}),
    condition: plan.condition as RuleCandidate['condition'], ...(plan.detail ? { conditionDetail: plan.detail } : {}),
    size: plan.size, lines: plan.lines, excerpt: plan.excerpt,
    notes: plan.notes.map(note => (note.count < 0 ? { code: note.code } : { code: note.code, count: note.count }) as RuleNote), writes,
    ...(plan.hasCommon ? { common: { addedLines: plan.commonAdded } } : {}),
    ...(plan.group ? { group: plan.group } : {}), ...(plan.sourceEngine ? { sourceEngine: plan.sourceEngine as 'claude' | 'codex' } : {}),
  };
  return {
    candidate, writes: plan.writes, added: plan.added, body: plan.body,
    ...(plan.hasCommon ? { common: { after: plan.commonAfter, revision, covered: new Set(plan.covered) } } : {}),
  };
}

export function createWorkRules(deps: WorkRulesDeps) {
  const home = homedir();

  /** Rediscover candidates for scans, diffs and apply by key. Reuse check verdicts when facts is supplied. */
  async function findPlans(line: WorkScanRow, known?: CheckupRulesFacts, want: { preview?: string; body?: boolean } = {}): Promise<Found> {
    const { enabled, allowed } = deps.selection();
    const facts = known ?? await deps.facts(line);
    const lineEngines = facts.lineEngines.filter(enabled);
    if (facts.folderProblem) return { plans: [], problems: [], more: false };
    const folder = line.folder;
    let commonView: CommonRulesView['scopes']['user'] | undefined;
    try { commonView = (await deps.commonRules({ kind: 'read' })).scopes.user; } catch { commonView = undefined; }
    const revision = commonView?.revision ?? 0;
    const { has } = facts;
    const codexVerdict = facts.engines.find(item => item.engine === 'codex')?.verdict;

    // The collector reads the other tools' files first; the planner then resolves the targets and builds their text.
    const collected = await collectToolRules({ enabled, allowed, folder, home, env: deps.env, platform: process.platform, sensitive: real => deps.sensitive(real) });
    const ask: NativeRulePlanAsk = {
        folder, home, platform: platformCode(process.platform), salt: SALT, engines: [...lineEngines],
        claudeOn: enabled('claude'), codexOn: enabled('codex'), commonOn: commonView !== undefined, revision,
        blocks: (commonView?.blocks ?? []).map(block => ({
          text: block.text, engines: [...block.engines], enabled: block.enabled, project: block.projectId ?? '', hasProject: block.projectId !== undefined,
        })),
        members: (commonView?.targets ?? []).map(item => ({
          engine: item.engine, path: item.path, real: item.realPath ?? '', hasReal: item.realPath !== undefined, present: item.exists, state: item.state, consented: item.consented,
        })),
        has: {
          agents: has.agents, extra: has.override, claude: has.claude, nested: has.claudeNested, qwen: has.qwen === true, local: has.claudeLocal === true,
          above: has.opencodeAbove === 'agents' ? 1 : has.opencodeAbove === 'claude' ? 2 : 0,
        },
        claudeAbove: facts.claudeAbove, linked: facts.linked, claudeChanged: facts.claudeMode === 'changed',
        agentsShadowed: facts.agentsClaude === 'shadowed' || (facts.agentsClaude === 'unknown' && facts.claudeMode === 'changed'),
        codexUnread: codexVerdict === 'none' || codexVerdict === 'unread', codexAbove: facts.codexAbove,
        fileLimit: RULE_FILE_LIMIT, codexLimit: COMMON_RULES_LIMIT, itemLimit: COMMON_MEMORY_LIMITS.item, scopeLimit: COMMON_MEMORY_LIMITS.scope,
        detailLimit: DETAIL_LIMIT, ...TOOL_RULE_NAMES,
        previewKey: want.preview ?? '', hasPreview: want.preview !== undefined, wantBody: want.body === true,
      };
    const native = migrateNative();
    const state = native.wrNew();
    const targets = await native.wrGather(state, new native.PruvCancel(), ask, collected.files.some(file => !file.user));
    if (!targets.ran) return { plans: [], problems: [], more: false };
    const allow = targets.paths.map(path => allowed(path));
    const secret = targets.paths.map((path, at) => allow[at] === true && targets.checks[at] === true && deps.sensitive(path));
    const built = await native.wrPlan(state, new native.PruvCancel(), ask, collected.files, collected.problemTools, collected.problemPaths, allow, secret);
    if (built.failed) {
      // Report the same file system error as inspecting the entry again.
      await lstat(built.failed);
      throw new Error(`cannot inspect ${built.failed}`);
    }
    const common: RuleCommonView | undefined = commonView
      ? {
        revision: commonView.revision,
        engines: (['claude', 'codex'] as const).filter(enabled),
        targets: commonView.targets.map(item => ({ engine: item.engine, path: item.path, realPath: item.realPath, exists: item.exists, state: item.state, consented: item.consented })),
      }
      : undefined;
    return {
      plans: built.plans.map(plan => planOf(plan, revision)), more: collected.more, ...(common ? { common } : {}),
      problems: built.problems.map(item => ({ tool: item.tool as RuleToolId, display: item.display, code: 'unreadable' as const })),
    };
  }

  /** Summarize once on row expansion. Return undefined if no candidate can migrate. */
  async function summary(line: WorkScanRow, facts: CheckupRulesFacts): Promise<CheckupRuleMove | undefined> {
    const found = await findPlans(line, facts);
    const ready = found.plans.map(plan => plan.candidate).filter(item => item.verdict === 'ready');
    if (ready.length === 0) return undefined;
    const tools = new Map<RuleToolId, { count: number; always: number; conditional: number }>();
    for (const item of ready) {
      if (item.kind !== 'tool' || !item.tool) continue;
      const entry = tools.get(item.tool) ?? { count: 0, always: 0, conditional: 0 };
      entry.count += 1;
      if (item.condition === 'always') entry.always += 1; else entry.conditional += 1;
      tools.set(item.tool, entry);
    }
    const bridgeGroups = new Set(ready.filter(item => item.kind === 'copy' || item.kind === 'move').map(item => item.group ?? item.key));
    return {
      pending: ready.length,
      tools: [...tools].map(([tool, entry]) => ({ tool, ...entry })),
      bridge: ready.filter(item => item.kind === 'link').length + bridgeGroups.size,
      user: ready.filter(item => item.kind === 'user-move' || item.kind === 'user-copy').length,
      problems: found.plans.filter(plan => plan.candidate.verdict === 'refused').length + found.problems.length,
    };
  }

  // Apply rule changes

  let applying = false;
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
  const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
  /** Use only for final records where ledger failure cannot roll back completed work. */
  const quiet = (work: () => void): void => { try { work(); } catch { /* Recovery and undo reconcile from surviving records. */ } };

  /** File bytes, or undefined if absent. */
  async function readBytes(path: string): Promise<Buffer | undefined> {
    try { return await readFile(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  /** Does the real path still match the scan, with no intervening link substitution? */
  async function stillReal(path: string, exists: boolean): Promise<boolean> {
    try { return exists ? (await realpath(path)) === path : join(await realpath(dirname(path)), basename(path)) === path; } catch { return false; }
  }

  const bomOf = (bytes: Buffer | undefined): boolean => bytes !== undefined && bytes.subarray(0, 3).equals(BOM);
  /** Strip the BOM and throw on invalid UTF-8. */
  const decode = (bytes: Buffer | undefined): string => (bytes ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : '');
  const encode = (text: string, bom: boolean): Buffer => (bom ? Buffer.concat([BOM, Buffer.from(text, 'utf8')]) : Buffer.from(text, 'utf8'));

  /** Group candidates by file for one write per file. */
  interface FileJob {
    path: string;
    version: string | null;
    entries: Array<{ plan: Plan; write: NativeRuleWrite }>;
  }

  /** Progress for one candidate. */
  interface PlanState { written: string[]; code?: RuleApplyCode; need?: true; common?: true; done?: true }

  const sourceOf = (plan: Plan): { key: string; display: string; tool?: RuleToolId; conditionLost?: true } => ({
    key: plan.candidate.key, display: plan.candidate.display, ...(plan.candidate.tool ? { tool: plan.candidate.tool } : {}),
    ...(plan.candidate.condition !== 'always' ? { conditionLost: true as const } : {}),
  });

  async function applyRules(line: WorkScanRow, request: MigrateRulesApplyRequest): Promise<MigrateRulesApplyResult> {
    const folder = line.folder;
    const found = await findPlans(line, undefined, { body: true });
    const byKey = new Map(found.plans.map(plan => [plan.candidate.key, plan]));
    const { enabled } = deps.selection();
    const commonEngines = (request.commonEngines ?? []).filter((engine, at, list) => (engine === 'claude' || engine === 'codex') && enabled(engine) && list.indexOf(engine) === at);
    const keys = [...new Set(request.keys)];

    const early = new Map<string, RuleApplyOutcome>();
    const states = new Map<Plan, PlanState>();
    const stateOf = (plan: Plan): PlanState => {
      let state = states.get(plan);
      if (!state) { state = { written: [] }; states.set(plan, state); }
      return state;
    };
    const fail = (plan: Plan, code: RuleApplyCode, need = false): void => {
      const state = stateOf(plan);
      state.code ??= code;
      if (need) state.need = true;
    };

    // 1. Rediscover and filter candidates by key.
    const accepted: Plan[] = [];
    const groups = new Set<string>();
    for (const key of keys) {
      const plan = byKey.get(key);
      if (!plan) { early.set(key, { key, result: 'failed', code: 'rule-stale' }); continue; }
      const candidate = plan.candidate;
      if (candidate.verdict === 'refused') { early.set(key, { key, result: 'failed', code: candidate.refused ?? 'rule-stale' }); continue; }
      if (candidate.verdict === 'already') { early.set(key, { key, result: 'already' }); continue; }
      if (candidate.group && groups.has(candidate.group)) { early.set(key, { key, result: 'failed', code: 'rule-stale' }); continue; }
      const user = candidate.kind === 'user-move' || candidate.kind === 'user-copy';
      if (user && (commonEngines.length === 0 || (candidate.kind === 'user-move' && (!candidate.sourceEngine || !commonEngines.includes(candidate.sourceEngine))))) {
        early.set(key, { key, result: 'failed', code: 'common-not-applied' });
        continue;
      }
      if (candidate.group) groups.add(candidate.group);
      accepted.push(plan);
    }

    // Create the ledger run when recording the first item.
    let runId: string | undefined;
    let items = 0;
    let seqNo = 0;
    const ledger = (): MigrateLedger => deps.ledger();
    const begin = (): boolean => {
      if (runId) return true;
      try {
        const id = randomUUID();
        ledger().insertRun({ id, kind: 'rules', startedAt: new Date().toISOString(), folders: 1 });
        runId = id;
        return true;
      } catch { return false; }
    };
    /** Log item and undo metadata before writing. Return undefined on failure so the caller skips the file. */
    const record = (kind: 'rule-file' | 'common-rule', sourceRef: string, detail: Record<string, unknown>, undo: Record<string, unknown>): number | undefined => {
      if (!begin()) return undefined;
      const id = runId as string;
      const seq = ++seqNo;
      try { ledger().insertItem(id, { seq, kind, sourceRef, detail }); } catch { return undefined; }
      items++;
      try { ledger().setItemUndo(id, seq, undo); } catch {
        quiet(() => ledger().completeItem(id, seq, { outcome: 'failed', code: 'write-failed' }));
        return undefined;
      }
      return seq;
    };
    const setUndo = (seq: number, undo: unknown): void => quiet(() => ledger().setItemUndo(runId as string, seq, undo));
    const complete = (seq: number, outcome: string, code?: string, extra: { targetRef?: string; detail?: Record<string, unknown> } = {}): void =>
      quiet(() => ledger().completeItem(runId as string, seq, { outcome, ...(code ? { code } : {}), ...extra }));
    /** Clear undo metadata and close unwritten items. */
    const drop = (seq: number, code: RuleApplyCode, outcome: 'failed' | 'needs_action' = 'failed'): void => { setUndo(seq, {}); complete(seq, outcome, code); };

    /** Replace after checking the version. Count exceptions as success if the file already contains the new text. */
    async function replaceNow(path: string, version: string | null, next: Buffer): Promise<'ok' | 'conflict' | 'failed'> {
      try {
        if (!deps.selection().allowed(path)) return 'failed';
        const done = await deps.replaceFile(path, version, () => next);
        return done.conflict ? 'conflict' : 'ok';
      } catch {
        try { const now = await readBytes(path); if (now?.equals(next)) return 'ok'; } catch { /* Fall through to failed. */ }
        return 'failed';
      }
    }

    /** Map move candidates to written file sequence numbers and numbers to saved undo metadata for adding pair references. */
    const moveSeqs = new Map<Plan, number[]>();
    const undoBySeq = new Map<number, Record<string, unknown>>();

    /** For each project file check the version, apply candidate transforms in order, log and write. */
    async function writeJob(job: FileJob): Promise<{ code?: RuleApplyCode; wrote: boolean }> {
      const { path } = job;
      let bytes: Buffer | undefined;
      try { bytes = await readBytes(path); } catch { return { code: 'rule-stale', wrote: false }; }
      if (job.version === null ? bytes !== undefined : bytes === undefined || sha256(bytes) !== job.version) return { code: 'rule-stale', wrote: false };
      if (!(await stillReal(path, bytes !== undefined))) return { code: 'rule-stale', wrote: false };
      if (bytes && bytes.length > RULE_FILE_LIMIT) return { code: 'target-too-large', wrote: false };
      let next: Buffer;
      try {
        let text = decode(bytes);
        const native = migrateNative();
        for (const { plan, write } of job.entries) text = native.wrApplyText(text, write.op, write.from, write.hasFrom, write.line, plan.body);
        next = encode(text, bomOf(bytes));
      } catch { return { code: 'rule-stale', wrote: false }; }
      if (next.length > RULE_FILE_LIMIT) return { code: 'target-too-large', wrote: false };
      if (bytes?.equals(next)) return { wrote: false };

      const first = job.entries[0].write;
      const sources = [...new Map(job.entries.map(entry => [entry.plan.candidate.key, sourceOf(entry.plan)])).values()];
      // Cross-reference the AGENTS.md copy and source via pairSeqs so undo restores the source first and leaves the copy intact on failure.
      const moves = [...new Set(job.entries.filter(entry => entry.plan.candidate.kind === 'move').map(entry => entry.plan))];
      const pairs = [...new Set(moves.flatMap(plan => moveSeqs.get(plan) ?? []))];
      const undo: Record<string, unknown> = {
        created: true, existed: bytes !== undefined, path,
        ...(bytes ? { before: bytes.toString('base64'), beforeHash: sha256(bytes) } : {}), afterHash: sha256(next),
        ...(pairs.length ? { pairSeqs: pairs } : {}),
      };
      // Mark items removing text as replace-link so undo restores sources first.
      const action = job.entries.some(entry => entry.write.action === 'replace-link') ? 'replace-link' : first.action;
      const seq = record('rule-file', first.display, { folder, title: first.display, display: first.display, action, sources }, undo);
      if (seq === undefined) return { code: 'write-failed', wrote: false };
      undoBySeq.set(seq, undo);
      for (const plan of moves) moveSeqs.set(plan, [...(moveSeqs.get(plan) ?? []), seq]);
      // Add this number to the earlier paired record before writing.
      for (const other of pairs) {
        const prev = undoBySeq.get(other);
        if (!prev) continue;
        const merged = { ...prev, pairSeqs: [...new Set([...(Array.isArray(prev.pairSeqs) ? prev.pairSeqs as number[] : []), seq])] };
        undoBySeq.set(other, merged);
        setUndo(other, merged);
      }
      const outcome = await replaceNow(path, job.version, next);
      if (outcome === 'ok') { complete(seq, 'imported', undefined, { targetRef: path }); return { wrote: true }; }
      const code: RuleApplyCode = outcome === 'conflict' ? 'conflict' : 'write-failed';
      drop(seq, code);
      return { code, wrote: false };
    }

    try {
      // 2. Write each project file once. Write destinations before removing source text (replace-link).
      const projectPlans = accepted.filter(plan => plan.candidate.kind !== 'user-move' && plan.candidate.kind !== 'user-copy');
      const jobs = new Map<string, FileJob>();
      for (const plan of projectPlans) {
        for (const write of plan.writes) {
          const job = jobs.get(write.path) ?? { path: write.path, version: write.hasVersion ? write.version : null, entries: [] };
          job.entries.push({ plan, write });
          jobs.set(write.path, job);
        }
      }
      for (const lossy of [false, true]) {
        for (const job of jobs.values()) {
          if (job.entries.some(entry => entry.write.action === 'replace-link') !== lossy) continue;
          // Prevent data loss by retaining source text for candidates with failed earlier writes.
          if (lossy) job.entries = job.entries.filter(entry => !stateOf(entry.plan).code);
          if (!job.entries.length) continue;
          const result = await writeJob(job);
          for (const entry of job.entries) {
            const state = stateOf(entry.plan);
            if (result.code) fail(entry.plan, result.code);
            else if (result.wrote) state.written.push(entry.write.display);
          }
        }
      }
      for (const plan of projectPlans) stateOf(plan).done = true;

      // 3. Shared rules (user-*)
      const userPlans = accepted.filter(plan => plan.candidate.kind === 'user-move' || plan.candidate.kind === 'user-copy');
      if (userPlans.length) await commonPhase(userPlans);
      for (const plan of userPlans) stateOf(plan).done = true;
      return finish();
    } catch {
      return finish();
    }

    /** Copy text from engine files only into settings. Continue reading existing undo ledgers unchanged. */
    async function commonPhase(userPlans: Plan[]): Promise<void> {
      const failAll = (code: RuleApplyCode): void => { for (const plan of userPlans) fail(plan, code); };
      let current: CommonRulesView['scopes']['user'];
      try { current = (await deps.commonRules({ kind: 'read' })).scopes.user; } catch { return failAll('rule-stale'); }
      const revision = userPlans[0].common?.revision ?? 0;
      if (current.revision !== revision) return failAll('rule-stale');
      const blocks = current.updatedAt ? [...current.blocks] : [];
      const kept: Plan[] = [];
      for (const plan of userPlans) {
        const engines = commonEngines.filter(engine => !plan.common?.covered.has(engine));
        if (!engines.length || !plan.common) continue;
        const currentSelection = deps.selection();
        if (!engines.every(currentSelection.enabled)) { fail(plan, 'rule-stale'); continue; }
        const text = plan.common.after;
        if (rulesOverLimit([...blocks, { text }])) { fail(plan, 'common-too-large'); continue; }
        blocks.push({ text, engines, enabled: true, imported: true });
        kept.push(plan);
      }
      if (!kept.length) return;
      const commonSeq = record('common-rule', 'user', { folder, title: 'user', sources: kept.map(sourceOf) }, {
        created: true, scope: 'user',
        before: { revision: current.revision, blocks: current.blocks },
        afterRevision: revision + 1, sourceSeqs: [],
      });
      if (commonSeq === undefined) {
        for (const plan of kept) fail(plan, 'write-failed');
        return;
      }
      try {
        await deps.commonRules({ kind: 'save', scope: 'user', blocks, expectedRevision: revision });
      } catch {
        drop(commonSeq, 'rule-stale');
        for (const plan of kept) fail(plan, 'rule-stale');
        return;
      }
      complete(commonSeq, 'imported', undefined, { targetRef: 'user', detail: { folder, title: 'user', sources: kept.map(sourceOf) } });
      for (const plan of kept) stateOf(plan).common = true;
    }

    /** Collect results in key order and close the run. */
    function finish(): MigrateRulesApplyResult {
      const results: RuleApplyOutcome[] = keys.map((key): RuleApplyOutcome => {
        const earlyResult = early.get(key);
        if (earlyResult) return earlyResult;
        const plan = byKey.get(key) as Plan;
        const state = stateOf(plan);
        const lost = plan.candidate.condition !== 'always' ? { conditionLost: true as const } : {};
        const writes = state.written.length ? { writes: [...state.written] } : {};
        // Report unfinished candidates after exceptions as write failures.
        if (!state.done && !state.code) return { key, result: 'failed', code: 'write-failed', ...lost, ...writes };
        if (state.code) return { key, result: state.need ? 'needs_action' : 'failed', code: state.code, ...lost, ...writes };
        return { key, result: state.written.length || state.common ? 'written' : 'already', ...lost, ...writes };
      });
      if (runId) quiet(() => ledger().finishRun(runId as string, 'done', new Date().toISOString()));
      if (!runId || items === 0) return { refused: 'none', results };
      return { run: deps.read(runId, 0), results };
    }
  }

  return {
    /** Find rule candidates in the row folder without writing and cache the latest scan. */
    async scan(scanId: string, rowId: string): Promise<MigrateRulesScanView> {
      const line = deps.lineOf(scanId, rowId);
      if (!line) return { gone: true, candidates: [], problems: [], more: false };
      const found = await findPlans(line);
      const candidates = found.plans.map(plan => plan.candidate);
      lastScan = { scanId, rowId, candidates, added: new Map(found.plans.map(plan => [plan.candidate.key, plan.added])),
        sensitive: new Set(found.plans.filter(plan => plan.common && sensitiveReason(plan.common.after)).map(plan => plan.candidate.key)), ...(found.common ? { common: found.common } : {}) };
      return { candidates, problems: found.problems, more: found.more, ...(found.common ? { common: found.common } : {}) };
    },

    /** Before and after text for a candidate key's target files, for diff display. */
    async preview(scanId: string, rowId: string, key: string): Promise<MigrateRulesPreviewView> {
      const line = deps.lineOf(scanId, rowId);
      if (!line) return { gone: true, writes: [] };
      const plan = (await findPlans(line, undefined, { preview: key })).plans.find(item => item.candidate.key === key);
      if (!plan || plan.candidate.verdict === 'refused') return { stale: true, writes: [] };
      return {
        writes: plan.writes.map(item => ({ path: item.path, display: item.display, action: item.action as RuleWriteAction, before: item.before, after: item.after })),
        ...(plan.common ? { common: { before: '', after: plan.common.after } } : {}),
      };
    },

    summary,

    /** Rediscover selected keys, write and log them. Return busy during undo or another apply. */
    async apply(request: MigrateRulesApplyRequest): Promise<MigrateRulesApplyResult> {
      if (deps.undoRunning() || applying) return { refused: 'busy' };
      const line = deps.lineOf(request.id, request.rowId);
      if (!line) return { refused: 'scan-gone' };
      applying = true;
      try { return await applyRules(line, request); } finally { applying = false; }
    },

    running(): boolean { return applying; },
  };
}

export type WorkRules = ReturnType<typeof createWorkRules>;
