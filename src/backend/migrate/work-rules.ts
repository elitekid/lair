// Find other tools' rules, rules unreadable by this folder's engines and personal rules for a scan row. Build before and after text for targets.
// Depend only on WorkRulesDeps and return codes without UI text.
// Reuse work-checkup.ts verdicts directly. Scan once when expanding a row and once when opening the panel, keeping bulk listings separate.
// apply looks up findPlans results by key and groups writes by file. work-rules-undo.ts handles undo.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import type {
  CheckupRuleMove, MigrateRulesApplyRequest, MigrateRulesApplyResult, MigrateRulesPreviewView, MigrateRulesScanView, MigrateRunView, RuleApplyCode,
  RuleApplyOutcome, RuleCandidate, RuleCandidateKind, RuleCandidateWrite, RuleCommonView, RuleCondition, RuleNote, RuleRefuseCode, RuleScanProblem,
  RuleToolId, RuleWriteAction, RuleWritePreview, WorkScanRow,
} from '../../shared/requests/migrate';
import { sensitiveReason } from '../../shared/common-memory';
import type { CommonRulesView } from '../../shared/rules-types';
import { COMMON_RULES_LIMIT, RULES_END, findBlock, normalizeBody, removeBlock, rulesOverLimit } from '../common-rules';
import type { FileAccess } from '../files';
import { samePath, withinPath } from '../path-compare';
import type { MigrateLedger } from '../store-migrate';
import { RULE_FILE_LIMIT, classify, collectToolRules, pointsAtToolRule, splitFrontmatter } from './other-tool-rules';
import { bridgeSourceOf, hasAgentsLink, linkTargetOf, targetsFor, type TargetFile } from './rule-targets';
import type { CheckupRulesFacts } from './work-checkup';

/** Per-process salt for candidate stamps. Restarting the app invalidates old keys. */
const SALT = randomBytes(8).toString('hex');
/** Added text preview length for approval cards. */
const ADDED_TEXT_LIMIT = 2000;
const EXCERPT_LIMIT = 200;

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
  /** Read a rule file via FileAccess.readRuleTarget. */
  readTarget: FileAccess['readRuleTarget'];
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

type TargetRead = Awaited<ReturnType<WorkRulesDeps['readTarget']>>;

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

// Pure text operations

const LINE_BREAK = /\r\n|\n|\r/;
const sha16 = (...parts: string[]): string => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
const slash = (path: string): string => path.split(sep).join('/');

/** Use CRLF if more frequent, otherwise LF. */
function newlineOf(text: string): string {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(^|[^\r])\n/g) ?? []).length;
  return crlf > lf ? '\r\n' : '\n';
}

function lineCount(text: string): number {
  return text === '' ? 0 : text.replace(/(?:\r\n|\n|\r)$/, '').split(LINE_BREAK).length;
}

/** Normalize line endings and trim text for duplicate checks. */
const flat = (text: string): string => text.replace(/\r\n?/g, '\n').trim();
const contains = (haystack: string, body: string): boolean => body.trim() !== '' && flat(haystack).includes(flat(body));

/** Source comment with newlines and --> removed from the path. */
const commentOf = (from: string): string | undefined => (/[\r\n]|-->/.test(from) ? undefined : `<!-- from ${from} -->`);

/** LF body without leading blank lines or trailing line breaks. */
const bodyOf = (text: string): string => normalizeBody(text).replace(/^(?:[ \t]*\n)+/, '');

/**
 * Append one blank line, an optional source comment when from is present and the fragment. Preserve line endings and existing text including managed blocks.
 * Text excludes the BOM. The writer restores the original byte order mark.
 */
function appendPiece(before: string, from: string | undefined, piece: string): string {
  const nl = newlineOf(before);
  const comment = from === undefined ? undefined : commentOf(from);
  const lines = [...(comment ? [comment] : []), ...bodyOf(piece).split('\n')].join(nl);
  if (before.trim() === '') return lines + nl;
  const trailing = (before.match(/(?:\r\n|\n|\r)*$/)![0].match(/\r\n|\n|\r/g) ?? []).length;
  return before + nl.repeat(Math.max(0, 2 - trailing)) + lines + nl;
}

/** Managed block lines only, empty if absent. */
function blockLinesOf(text: string): string[] {
  const found = findBlock(text);
  return found.block ? text.split(LINE_BREAK).slice(found.block.startLine, found.block.endLine + 1) : [];
}

/** Keep only the import line and managed blocks. */
function replaceWithLink(before: string, line: string): string {
  const nl = newlineOf(before);
  const block = blockLinesOf(before);
  return [line, ...(block.length ? ['', ...block] : [])].join(nl) + nl;
}

const hasMarker = (text: string): boolean => text.includes(RULES_END) || /<!--\s*lair:rules:start/.test(text);

/** Convert code point ranges to regex character ranges. */
const span = (from: number, to: number): string => `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`;
/** Bidirectional controls, zero-width characters and tag characters. */
export const HIDDEN = new RegExp(
  `[${span(0x200b, 0x200f)}${span(0x202a, 0x202e)}${span(0x2060, 0x2064)}${span(0x2066, 0x2069)}${String.fromCodePoint(0xfeff)}]|[${span(0xe0000, 0xe007f)}]`, 'gu',
);
/** Body @path references at line start or after whitespace with / or . in the path. */
const AT_REFERENCE = /(?:^|\s)@[\w.~/-]*[/.][\w.~/-]*/m;

const excerptOf = (body: string): string => [...body.trim().slice(0, EXCERPT_LIMIT * 2)].slice(0, EXCERPT_LIMIT).join('');

/** Map read problems to candidate rejection reasons. */
function readProblemCode(read: TargetRead): RuleRefuseCode {
  const key = read.problemI18n?.key;
  if (key === 'wireWork.rules.targetTooLarge') return 'too-large';
  if (key === 'wireWork.rules.targetNotUtf8') return 'not-utf8';
  return 'unreadable';
}

// Planning

/** Computed result for one target file. */
interface PlannedWrite extends RuleWritePreview {
  exists: boolean;
  /** Version read (null if absent), required for replacement. */
  version: string | null;
  addedLines: number;
  removedLines: number;
  /** Apply this candidate to the BOM-free text of the version read. Supports sequential changes to one file. */
  build: (text: string) => string;
}

interface Plan {
  candidate: RuleCandidate;
  writes: PlannedWrite[];
  /** User shared rule text before and after, plus the version read. */
  common?: { before: string; after: string; revision: number; covered: Set<string> };
  /** First 2,000 added characters for the card. */
  added: string;
  /** Full source body for appending to shared rules. */
  body: string;
}

interface Found {
  plans: Plan[];
  problems: RuleScanProblem[];
  more: boolean;
  common?: RuleCommonView;
}

/** Per-file request. body appends text, link adds one import, replace-link substitutes an import for the body. */
interface StepSpec {
  op: 'body' | 'link' | 'replace-link';
  path: string;
  display: string;
  /** Path relative to the row folder for the body source comment. */
  from?: string;
  /** Line used by link and replace-link. */
  line?: string;
  /** Project files must resolve inside the row folder's real path. */
  inside: boolean;
  /** Check combined size after writing files read by Codex. */
  codex?: boolean;
}

/** Inputs for one candidate. */
interface Source {
  kind: RuleCandidateKind;
  tool?: RuleToolId;
  scope: 'project' | 'user';
  display: string;
  size: number;
  condition: 'always' | RuleCondition;
  conditionDetail?: string;
  body: string;
  /** Stamp the entire source including front matter so header-only edits also change the key. */
  raw?: string;
  /** Text for the line count and first 200 characters even with an empty body. Link candidates preview AGENTS.md. */
  shown?: string;
  /** Reason the source is unusable. */
  problem?: RuleRefuseCode;
  group?: string;
  sourceEngine?: 'claude' | 'codex';
  notes?: RuleNote[];
}

export function createWorkRules(deps: WorkRulesDeps) {
  const home = homedir();

  const displayOf = (path: string, folder: string, scope: 'project' | 'user'): string => {
    if (scope === 'user') {
      const part = relative(home, path);
      return part && part !== '..' && !part.startsWith(`..${sep}`) && !/^[A-Za-z]:/.test(part) && !part.startsWith(sep) ? `~/${slash(part)}` : path;
    }
    return slash(relative(folder, path));
  };

  async function writable(read: TargetRead): Promise<boolean> {
    try { await access(read.exists ? read.realPath : dirname(read.realPath), constants.W_OK); return true; } catch { return false; }
  }

  /** Rediscover candidates for scans, diffs and apply by key. Reuse check verdicts when facts is supplied. */
  async function findPlans(line: WorkScanRow, known?: CheckupRulesFacts): Promise<Found> {
    const { enabled, allowed } = deps.selection();
    const facts = known ?? await deps.facts(line);
    const lineEngines = facts.lineEngines.filter(enabled);
    if (facts.folderProblem) return { plans: [], problems: [], more: false };
    const folder = line.folder;
    let realFolder: string;
    try { realFolder = await realpath(folder); } catch { return { plans: [], problems: [], more: false }; }

    const reads = new Map<string, Promise<TargetRead>>();
    const read = (path: string): Promise<TargetRead> => {
      let hit = reads.get(path);
      if (!hit) { hit = deps.readTarget(path, allowed); reads.set(path, hit); }
      return hit;
    };

    const collected = await collectToolRules({ enabled, allowed, folder, home, env: deps.env, platform: process.platform, sensitive: real => deps.sensitive(real) });
    /** Resolve other tools' rule paths once per scan, excluding unresolved files. */
    let toolReal: Promise<string[]> | undefined;
    const toolRealPaths = (): Promise<string[]> => {
      toolReal ??= Promise.all(collected.files.map(async file => { try { return await realpath(file.path); } catch { return undefined; } }))
        .then(list => list.filter((item): item is string => item !== undefined));
      return toolReal;
    };
    let commonView: CommonRulesView['scopes']['user'] | undefined;
    try { commonView = (await deps.commonRules({ kind: 'read' })).scopes.user; } catch { commonView = undefined; }
    const commonRevision = commonView?.revision ?? 0;
    const commonTargetsKey = (commonView?.targets ?? []).map(item => `${item.engine}:${item.realPath ?? ''}:${item.state}:${String(item.consented)}`).join('|');
    const codexLine = lineEngines.includes('codex');
    const plans: Plan[] = [];

    /** Compute a single file write or return a rejection reason. */
    async function evaluate(spec: StepSpec, body: string): Promise<{ refuse: RuleRefuseCode; version: string } | { write: PlannedWrite; already: boolean; version: string; codexBytes?: number }> {
      const target = await read(spec.path);
      const version = target.version ?? 'none';
      if (!allowed(spec.path) || !allowed(target.realPath)) return { refuse: 'target-other-tool', version };
      if (target.problem) return { refuse: target.problemI18n?.key === 'wireWork.rules.targetTooLarge' ? 'target-too-large' : 'target-broken', version };
      if (spec.inside && !withinPath(realFolder, target.realPath)) return { refuse: 'target-outside', version };
      // Reject local links pointing to another tool's rules (e.g. .cursorrules) to avoid editing the original.
      // Exclude differences caused solely by the folder itself being under a link.
      if (target.realPath !== spec.path && target.realPath !== (spec.inside ? join(realFolder, relative(folder, spec.path)) : spec.path)) {
        const others = await toolRealPaths();
        // Also check path components with pointsAtToolRule because capped listings can omit files.
        if (pointsAtToolRule(target.realPath) || others.some(real => samePath(real, target.realPath))) return { refuse: 'target-other-tool', version };
      }
      const before = target.text ?? '';
      if (findBlock(before).error) return { refuse: 'target-broken', version };
      let after = before;
      let action: RuleWriteAction;
      let already = false;
      let build: (text: string) => string = text => text;
      if (spec.op === 'body') {
        action = target.exists ? 'append' : 'create';
        already = target.exists && contains(before, body);
        if (!already) { after = appendPiece(before, spec.from, body); build = text => appendPiece(text, spec.from, body); }
      } else if (spec.op === 'link') {
        action = target.exists ? 'link-append' : 'link-create';
        already = target.exists && hasAgentsLink(before, spec.display);
        if (!already) { after = appendPiece(before, undefined, spec.line ?? ''); build = text => appendPiece(text, undefined, spec.line ?? ''); }
      } else {
        action = 'replace-link';
        after = replaceWithLink(before, spec.line ?? '');
        build = text => replaceWithLink(text, spec.line ?? '');
      }
      if (!already && Buffer.byteLength(after, 'utf8') > RULE_FILE_LIMIT) return { refuse: 'target-too-large', version };
      if (!already && !(await writable(target))) return { refuse: 'target-unwritable', version };
      const beforeLines = lineCount(before);
      const afterLines = lineCount(after);
      const addedLines = action === 'replace-link' ? 1 : Math.max(0, afterLines - beforeLines);
      const removedLines = action === 'replace-link' ? Math.max(0, beforeLines - (afterLines - 1)) : Math.max(0, beforeLines - afterLines);
      return {
        write: { path: target.realPath, display: spec.display, action, before, after, exists: target.exists, version: target.version ?? null, addedLines, removedLines, build },
        already, version, ...(spec.codex ? { codexBytes: Buffer.byteLength(after, 'utf8') } : {}),
      };
    }

    /** Evaluate a candidate and build its plan. */
    async function makePlan(src: Source, specs: StepSpec[], toCommon: boolean): Promise<Plan> {
      const notes: RuleNote[] = [...(src.notes ?? [])];
      const hidden = (src.body.match(HIDDEN) ?? []).length;
      if (hidden) notes.push({ code: 'hidden-chars', count: hidden });
      if (AT_REFERENCE.test(src.body)) notes.push({ code: 'at-reference' });
      const fromTool = src.kind === 'tool' || src.kind === 'user-copy';
      if (fromTool) {
        if (src.condition !== 'always' && src.condition !== 'off') notes.push({ code: 'condition-lost' });
        notes.push({ code: 'source-kept' });
      }
      if (src.kind === 'user-move') notes.push({ code: 'already-reads' }, { code: 'source-kept' });

      const versions: string[] = [];
      const writes: PlannedWrite[] = [];
      let refused: RuleRefuseCode | undefined = src.problem;
      if (!refused && src.condition === 'off') refused = 'off';
      if (!refused && hasMarker(src.body)) refused = 'marker';
      let allAlready = specs.length > 0 || toCommon;
      let codexBytes: number | undefined;
      if (!refused) {
        for (const spec of specs) {
          const got = await evaluate(spec, src.body);
          versions.push(got.version);
          if ('refuse' in got) { refused = got.refuse; break; }
          writes.push(got.write);
          if (!got.already) allAlready = false;
          if (got.codexBytes !== undefined) codexBytes = got.codexBytes;
        }
      }
      let commonPlan: Plan['common'];
      if (!refused && toCommon) {
        const after = appendPiece('', src.display, src.body);
        const covered = new Set(commonView?.blocks.flatMap(block => block.enabled && contains(block.text, src.body) ? block.engines : []));
        if (!covered.has('claude') || !covered.has('codex')) allAlready = false;
        if (!allAlready && rulesOverLimit([...commonView?.blocks ?? [], { text: after }])) refused = 'common-too-large';
        else commonPlan = { before: '', after, revision: commonRevision, covered };
      }
      if (codexLine && codexBytes !== undefined && facts.codexAbove + codexBytes > COMMON_RULES_LIMIT) notes.push({ code: 'codex-limit' });
      // Replacing a body with a link means migration is still needed.
      if (writes.some(item => item.action === 'replace-link')) allAlready = false;

      const verdict: RuleCandidate['verdict'] = refused ? 'refused' : allAlready ? 'already' : 'ready';
      // Stamp full source, conditions, target real paths and shapes, plus shared rule targets for user-* so any change invalidates the key.
      const stamp = sha16(
        SALT, src.kind, src.display, src.raw ?? src.body, src.body, src.condition, src.conditionDetail ?? '', ...versions,
        ...writes.map(item => `${item.path}\n${item.action}`), toCommon || src.kind === 'user-move' ? commonTargetsKey : '', String(commonRevision),
      );
      const candidateWrites: RuleCandidateWrite[] = refused ? [] : writes.map(item => ({
        path: item.path, display: item.display, action: item.action, addedLines: item.addedLines, removedLines: item.removedLines,
      }));
      const shown = src.shown ?? src.body;
      const candidate: RuleCandidate = {
        key: `${src.kind}:${src.display}:${stamp}`, kind: src.kind, ...(src.tool ? { tool: src.tool } : {}), scope: src.scope, display: src.display, verdict,
        ...(refused ? { refused } : {}), condition: src.condition, ...(src.conditionDetail ? { conditionDetail: src.conditionDetail } : {}),
        size: src.size, lines: lineCount(shown), excerpt: excerptOf(shown), notes, writes: candidateWrites,
        ...(commonPlan && !refused ? { common: { addedLines: Math.max(0, lineCount(commonPlan.after) - lineCount(commonPlan.before)) } } : {}),
        ...(src.group ? { group: src.group } : {}), ...(src.sourceEngine ? { sourceEngine: src.sourceEngine } : {}),
      };
      return { candidate, writes: refused ? [] : writes, ...(commonPlan && !refused ? { common: commonPlan } : {}), added: src.body.slice(0, ADDED_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/, ''), body: src.body };
    }

    const stepOf = (file: TargetFile, from: string): StepSpec => {
      const path = join(folder, ...file.rel.split('/'));
      if (file.role === 'link') return { op: 'link', path, display: file.rel, line: file.line ?? '', inside: true };
      const codexFile = file.rel === 'AGENTS.md' || file.rel === 'AGENTS.override.md';
      return { op: 'body', path, display: file.rel, from, inside: true, ...(codexLine && codexFile ? { codex: true } : {}) };
    };

    // 1. Link rules this folder's engines cannot read.
    const { has } = facts;
    const claudeLine = lineEngines.includes('claude');
    if (claudeLine && has.agents && (facts.agentsClaude === 'shadowed' || (facts.agentsClaude === 'unknown' && facts.claudeMode === 'changed'))) {
      const agents = await read(join(folder, 'AGENTS.md'));
      const linkFile = linkTargetOf(has);
      // If AGENTS.md links to this file, the text is identical and an import would reference itself.
      if (allowed(agents.realPath) && !samePath(agents.realPath, (await read(join(folder, ...linkFile.rel.split('/')))).realPath)) {
        // Preview AGENTS.md so users can see what the link imports even though no body moves.
        plans.push(await makePlan({
          kind: 'link', scope: 'project', display: 'AGENTS.md', size: agents.size ?? 0, condition: 'always', body: '', raw: agents.text ?? '', shown: bodyOf(agents.text ?? ''),
        }, [stepOf(linkFile, 'AGENTS.md')], false));
      }
    }

    // 2. Offer copy and move when Codex cannot read local rules and the folder contains CLAUDE.md.
    const codexVerdict = facts.engines.find(item => item.engine === 'codex')?.verdict;
    const bridgeFrom = bridgeSourceOf(has);
    if (codexLine && enabled('claude') && (codexVerdict === 'none' || codexVerdict === 'unread') && bridgeFrom) {
      const sourcePath = join(folder, ...bridgeFrom.split('/'));
      const source = await read(sourcePath);
      let problem: RuleRefuseCode | undefined;
      let body = '';
      if (source.problem) problem = readProblemCode(source);
      else if (!withinPath(realFolder, source.realPath) && deps.sensitive(source.realPath)) problem = 'sensitive';
      else if ((source.size ?? 0) > RULE_FILE_LIMIT) problem = 'too-large';
      else {
        try { body = bodyOf(removeBlock(source.text ?? '')); } catch { problem = 'target-broken'; }
      }
      if (allowed(source.realPath) && (problem || body.trim() !== '')) {
        const base: Source = { kind: 'copy', scope: 'project', display: bridgeFrom, size: source.size ?? 0, condition: 'always', body, raw: source.text ?? '', ...(problem ? { problem } : {}), group: `bridge:${bridgeFrom}` };
        const agentsStep: StepSpec = { op: 'body', path: join(folder, 'AGENTS.md'), display: 'AGENTS.md', from: bridgeFrom, inside: true, codex: true };
        plans.push(await makePlan(base, [agentsStep], false));
        plans.push(await makePlan({ ...base, kind: 'move' }, [agentsStep, { op: 'replace-link', path: sourcePath, display: bridgeFrom, line: bridgeFrom === '.claude/CLAUDE.md' ? '@../AGENTS.md' : '@AGENTS.md', inside: true }], false));
      }
    }

    // 3. Other tools' rules use tool for projects and user-copy for user scope.
    const targetPlan = targetsFor({
      engines: lineEngines,
      has: enabled('claude') ? has : {
        ...has, claude: false, claudeNested: false, claudeLocal: false,
        opencodeAbove: has.opencodeAbove === 'claude' ? undefined : has.opencodeAbove,
      },
      claudeAbove: enabled('claude') && facts.claudeAbove, linked: facts.linked, claudeChanged: facts.claudeMode === 'changed',
    });
    const toolNotes: RuleNote[] = targetPlan.notes.map(code => ({ code }));
    for (const file of collected.files) {
      const user = file.scope === 'user';
      if (user ? !commonView || !enabled('claude') && !enabled('codex') : !lineEngines.length) continue;
      const display = displayOf(file.path, folder, file.scope);
      const kind: RuleCandidateKind = user ? 'user-copy' : 'tool';
      if (file.problem) {
        plans.push(await makePlan({ kind, tool: file.tool, scope: file.scope, display, size: file.size, condition: 'always', body: '', problem: file.problem }, [], false));
        continue;
      }
      // Always-on files such as GEMINI.md lack front matter, so use the entire file as the body.
      const split = file.judge === 'always' ? { body: file.text ?? '', front: undefined } : splitFrontmatter(file.text ?? '');
      const body = bodyOf(split.body);
      if (body.trim() === '') continue;
      const sorted = classify(file, split.front);
      // Roo reads .roorules only as a fallback. Mark it off when files under .roo/rules in the same base folder shadow it.
      const roorulesOff = file.tool === 'roo' && file.scope === 'project' && file.rel === '.roorules'
        && collected.files.some(other => other.tool === 'roo' && other.scope === 'project' && other.base === file.base && other.rel.startsWith('.roo/rules/'));
      const sort: { condition: 'always' | RuleCondition; detail?: string } = roorulesOff ? { condition: 'off' } : sorted;
      const src: Source = {
        kind, tool: file.tool, scope: file.scope, display, size: file.size, condition: sort.condition, ...(sort.detail ? { conditionDetail: sort.detail } : {}), body, raw: file.text ?? '',
        ...(user ? {} : { notes: toolNotes }),
      };
      plans.push(await makePlan(src, user ? [] : targetPlan.files.map(item => stepOf(item, display)), user));
    }

    // 4. Move personal rules into shared rules (user-move) using text outside managed blocks in shared rule targets.
    if (commonView) {
      const movable: Array<{ plan: Plan; text: string }> = [];
      for (const target of commonView.targets) {
        if ((target.engine !== 'claude' && target.engine !== 'codex') || !target.exists || (target.state !== 'plain' && target.state !== 'block' && target.state !== 'drift')) continue;
        const targetRead = await read(target.path);
        if (!allowed(targetRead.realPath) || targetRead.problem || targetRead.text === undefined) continue;
        const display = displayOf(target.path, folder, 'user');
        // For links to sensitive locations, neither import nor remove their text.
        if (targetRead.realPath !== target.path && deps.sensitive(targetRead.realPath)) {
          plans.push(await makePlan({ kind: 'user-move', scope: 'user', display, size: targetRead.size ?? 0, condition: 'always', body: '', problem: 'sensitive', sourceEngine: target.engine }, [], false));
          continue;
        }
        let outside: string;
        try { outside = bodyOf(removeBlock(targetRead.text)); } catch { continue; }
        if (outside.trim() === '') continue;
        const plan = await makePlan(
          { kind: 'user-move', scope: 'user', display, size: targetRead.size ?? 0, condition: 'always', body: outside, raw: targetRead.text, sourceEngine: target.engine },
          [], true,
        );
        plans.push(plan);
        movable.push({ plan, text: outside });
      }
      // Flag duplicate text across two target files.
      for (const item of movable) {
        if (movable.some(other => other !== item && (contains(other.text, item.text) || contains(item.text, other.text)))) item.plan.candidate.notes.push({ code: 'overlap' });
      }
    }

    // Flag candidates with matching bodies except copy and move, which share a source.
    const sameBody = new Map<string, Plan[]>();
    for (const plan of plans) {
      if (plan.candidate.kind !== 'tool' && plan.candidate.kind !== 'user-copy') continue;
      const key = flat(plan.added);
      if (!key) continue;
      sameBody.set(key, [...(sameBody.get(key) ?? []), plan]);
    }
    for (const list of sameBody.values()) if (list.length > 1) for (const plan of list) plan.candidate.notes.push({ code: 'same-body' });

    const commonOut: RuleCommonView | undefined = commonView
      ? {
        revision: commonView.revision,
        engines: (['claude', 'codex'] as const).filter(enabled),
        targets: commonView.targets.map(item => ({ engine: item.engine, path: item.path, realPath: item.realPath, exists: item.exists, state: item.state, consented: item.consented })),
      }
      : undefined;
    return {
      plans, more: collected.more, ...(commonOut ? { common: commonOut } : {}),
      problems: collected.problems.map(item => ({ tool: item.tool, display: displayOf(item.path, folder, item.path.startsWith(folder) ? 'project' : 'user'), code: 'unreadable' as const })),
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
    entries: Array<{ plan: Plan; write: PlannedWrite }>;
  }

  /** Progress for one candidate. */
  interface PlanState { written: string[]; code?: RuleApplyCode; need?: true; common?: true; done?: true }

  const sourceOf = (plan: Plan): { key: string; display: string; tool?: RuleToolId; conditionLost?: true } => ({
    key: plan.candidate.key, display: plan.candidate.display, ...(plan.candidate.tool ? { tool: plan.candidate.tool } : {}),
    ...(plan.candidate.condition !== 'always' ? { conditionLost: true as const } : {}),
  });

  async function applyRules(line: WorkScanRow, request: MigrateRulesApplyRequest): Promise<MigrateRulesApplyResult> {
    const folder = line.folder;
    const found = await findPlans(line);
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
        for (const entry of job.entries) text = entry.write.build(text);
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
          const job = jobs.get(write.path) ?? { path: write.path, version: write.version, entries: [] };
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
      const plan = (await findPlans(line)).plans.find(item => item.candidate.key === key);
      if (!plan || plan.candidate.verdict === 'refused') return { stale: true, writes: [] };
      return {
        writes: plan.writes.map(item => ({ path: item.path, display: item.display, action: item.action, before: item.before, after: item.after })),
        ...(plan.common ? { common: { before: plan.common.before, after: plan.common.after } } : {}),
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
