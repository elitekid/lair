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
import { COMMON_RULES_LIMIT } from '../common-rules';
import { providerRedactionForms } from '../provider-accounts';
import type { FileAccess } from '../files';
import type { MigrateLedger } from '../store-migrate';
import { migrateNative, platformCode, type NativeRulePlan, type NativeRulePlanAsk, type NativeRulePlanner, type NativeRuleRef, type NativeRuleWrite } from './native';
import { DETAIL_LIMIT, RULE_FILE_LIMIT, TOOL_RULE_NAMES, collectToolRules } from './other-tool-rules';
import type { CheckupRulesFacts } from './work-checkup';

/** Per-process salt for candidate stamps. Restarting the app invalidates old keys. */
const SALT = randomBytes(8).toString('hex');
/** Plans converted per turn of the main thread. */
const PLAN_PAGE = 8;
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
  /** The planner holding the plans for apply. */
  state?: NativeRulePlanner;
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
  async function findPlans(line: WorkScanRow, known?: CheckupRulesFacts, want: { preview?: string; body?: boolean; keep?: boolean } = {}): Promise<Found> {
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
        previewKey: want.preview ?? '', hasPreview: want.preview !== undefined, wantBody: want.body === true, keep: want.keep === true, secrets: providerRedactionForms(),
      };
    const native = migrateNative();
    const state = native.wrNew();
    const targets = await native.wrGather(state, new native.PruvCancel(), ask, collected.files.some(file => !file.user));
    if (!targets.ran) return { plans: [], problems: [], more: false };
    const allow = targets.paths.map(path => allowed(path));
    const secret = targets.paths.map((path, at) => allow[at] === true && targets.checks[at] === true && deps.sensitive(path));
    // Files cross in pages with a turn between them, as the plans do on the way back.
    for (let at = 0; at < collected.files.length; at += PLAN_PAGE) {
      if (at > 0) await new Promise(resolve => setImmediate(resolve));
      native.wrFiles(state, collected.files.slice(at, at + PLAN_PAGE));
    }
    const built = await native.wrPlan(state, new native.PruvCancel(), ask, collected.problemTools, collected.problemPaths, allow, secret);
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
    // Plans cross in pages with a turn between them. Apply leaves them in the state.
    const plans: Plan[] = [];
    while (!want.keep) {
      const page = native.wrTake(state, PLAN_PAGE);
      for (const plan of page) plans.push(planOf(plan, revision));
      if (page.length < PLAN_PAGE) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    return {
      plans, more: collected.more, ...(common ? { common } : {}), ...(want.keep ? { state } : {}),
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

  /** Replace after checking the version. Count exceptions as success if the file already contains the new text. */
  async function replaceNow(path: string, version: string | null, next: Buffer): Promise<0 | 1 | 2> {
    try {
      if (!deps.selection().allowed(path)) return 2;
      const done = await deps.replaceFile(path, version, () => next);
      return done.conflict ? 1 : 0;
    } catch {
      try { const now = await readBytes(path); if (now?.equals(next)) return 0; } catch { /* Fall through to failed. */ }
      return 2;
    }
  }

  const refsOf = (sources: NativeRuleRef[]): Array<{ key: string; display: string; tool?: RuleToolId; conditionLost?: true }> => sources.map(source => ({
    key: source.key, display: source.display, ...(source.tool ? { tool: source.tool as RuleToolId } : {}), ...(source.lost ? { conditionLost: true as const } : {}),
  }));

  /** Run the ledger, file and shared rule steps that work_rules_apply.pruv asks for, in its order. */
  async function applyRules(line: WorkScanRow, request: MigrateRulesApplyRequest): Promise<MigrateRulesApplyResult> {
    const folder = line.folder;
    const found = await findPlans(line, undefined, { body: true, keep: true });
    const native = migrateNative();
    const { enabled } = deps.selection();
    // A folder that could not be planned has no plans, so every key is stale.
    const run = native.wrApplyStart(found.state ?? native.wrNew(), request.keys, request.commonEngines ?? [], (['claude', 'codex'] as const).filter(enabled));
    const ledger = (): MigrateLedger => deps.ledger();
    const undoBySeq = new Map<number, Record<string, unknown>>();
    let runId = '';
    let bytes: Buffer | undefined;
    let next: Buffer = Buffer.alloc(0);
    let current: CommonRulesView['scopes']['user'] | undefined;
    const kept = (): CommonRulesView['scopes']['user']['blocks'] => (current!.updatedAt ? current!.blocks : []);

    let action = native.wrApplyFirst(run);
    try {
      while (action.op !== 0) {
        let status = 0;
        if (action.hasNext) next = encode(action.next, bomOf(bytes));
        if (action.op === 1) {
          try { bytes = await readBytes(action.path); } catch { action = native.wrApplyNext(run, 2); continue; }
          const real = await stillReal(action.path, bytes !== undefined);
          let text = '';
          let textOk = true;
          if (!bytes || bytes.length <= RULE_FILE_LIMIT) {
            try { text = decode(bytes); } catch { textOk = false; }
          }
          action = native.wrApplyRead(run, bytes !== undefined, real, bytes?.length ?? 0, bytes ? sha256(bytes) : '', text, textOk, bomOf(bytes), RULE_FILE_LIMIT);
          continue;
        }
        if (action.op === 9) {
          try { current = (await deps.commonRules({ kind: 'read' })).scopes.user; } catch {
            action = native.wrApplyCommon(run, 1, 0, 0, [], [], 0, 0);
            continue;
          }
          const selection = deps.selection();
          action = native.wrApplyCommon(run, 0, current.revision, found.common?.revision ?? 0,
            kept().map(block => ({ text: block.text, project: block.projectId ?? '', hasProject: block.projectId !== undefined })),
            (['claude', 'codex'] as const).filter(selection.enabled), COMMON_MEMORY_LIMITS.item, COMMON_MEMORY_LIMITS.scope);
          continue;
        }
        try {
          if (action.op === 2) {
            const id = randomUUID();
            ledger().insertRun({ id, kind: 'rules', startedAt: new Date().toISOString(), folders: 1 });
            runId = id;
          } else if (action.op === 3) {
            const sources = refsOf(action.sources);
            ledger().insertItem(runId, action.shared
              ? { seq: action.seq, kind: 'common-rule', sourceRef: 'user', detail: { folder, title: 'user', sources } }
              : { seq: action.seq, kind: 'rule-file', sourceRef: action.title, detail: { folder, title: action.title, display: action.title, action: action.act, sources } });
          } else if (action.op === 4) {
            const undo: Record<string, unknown> = action.shared
              ? { created: true, scope: 'user', before: { revision: current!.revision, blocks: current!.blocks }, afterRevision: current!.revision + 1, sourceSeqs: [] }
              : {
                created: true, existed: bytes !== undefined, path: action.path,
                ...(bytes ? { before: bytes.toString('base64'), beforeHash: sha256(bytes) } : {}), afterHash: sha256(next),
                ...(action.pairs.length ? { pairSeqs: action.pairs } : {}),
              };
            ledger().setItemUndo(runId, action.seq, undo);
            undoBySeq.set(action.seq, undo);
          } else if (action.op === 5) {
            const merged = { ...undoBySeq.get(action.seq), pairSeqs: action.pairs };
            undoBySeq.set(action.seq, merged);
            ledger().setItemUndo(runId, action.seq, merged);
          } else if (action.op === 6) {
            status = await replaceNow(action.path, action.hasVersion ? action.version : null, next);
          } else if (action.op === 7) {
            ledger().completeItem(runId, action.seq, {
              outcome: action.outcome, ...(action.code ? { code: action.code } : {}), ...(action.target ? { targetRef: action.target } : {}),
              ...(action.detail ? { detail: { folder, title: action.title, sources: refsOf(action.sources) } } : {}),
            });
          } else if (action.op === 8) {
            ledger().setItemUndo(runId, action.seq, {});
          } else {
            await deps.commonRules({
              kind: 'save', scope: 'user', expectedRevision: current!.revision,
              blocks: [...kept(), ...action.blocks.map(block => ({ text: block.text, engines: block.engines as Array<'claude' | 'codex'>, enabled: true, imported: true }))],
            });
          }
        } catch { status = 2; }
        action = native.wrApplyNext(run, status);
      }
    } catch {
      action = native.wrApplyNext(run, -1);
    }

    const results = action.results.map((entry): RuleApplyOutcome => ({
      key: entry.key, result: entry.result as RuleApplyOutcome['result'], ...(entry.code ? { code: entry.code as RuleApplyCode } : {}),
      ...(entry.lost ? { conditionLost: true as const } : {}), ...(entry.writes.length ? { writes: entry.writes } : {}),
    }));
    if (action.ran) quiet(() => ledger().finishRun(runId, 'done', new Date().toISOString()));
    if (!action.ran || action.inserted === 0) return { refused: 'none', results };
    return { run: deps.read(runId, 0), results };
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
