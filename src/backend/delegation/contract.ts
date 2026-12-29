// Delegation contract input and report presentation. Settlement evaluates reports in store_report.pruv.
// Pure functions accept only required values. Model-facing text lives in texts.ts.
import { randomBytes } from 'node:crypto';
import {
  CONTRACT_LIMITS, FOLLOWUP_LIMIT,
  type Delegation, type DelegationOutcome, type DelegationRun, type ReportOutcome, type WorkerReport,
} from '../../shared/delegation-types';
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import type { WorkerCapabilities } from '../../shared/worker-capabilities';
import { remainingFollowups } from './followup';
import { DELEGATION_TEXT } from './texts';

/** Parse done and returns from tool input. Return a rejection with a leading code on invalid input. */
export function parseContractInput(args: { done?: unknown; returns?: unknown }, mode: string, language: InstructionLanguage):
  { contract: { done: string[]; doneSource: 'input' | 'task'; returns?: string }; error?: undefined } | { error: string } {
  const refuse = engineText(DELEGATION_TEXT.refuse, language);
  const given = (value: unknown) => value !== undefined && value !== null;
  if (mode === 'command' && (given(args.done) || given(args.returns))) return { error: refuse.badInput };

  let done: string[] = [];
  if (given(args.done)) {
    if (!Array.isArray(args.done) || args.done.some(item => typeof item !== 'string')) return { error: refuse.badDone(CONTRACT_LIMITS.doneItems, CONTRACT_LIMITS.doneChars) };
    // Trim and discard empty entries before counting and measuring. Zero entries mean done is absent.
    done = (args.done as string[]).map(item => item.trim()).filter(Boolean);
    if (done.length > CONTRACT_LIMITS.doneItems || done.some(item => item.length > CONTRACT_LIMITS.doneChars)) return { error: refuse.badDone(CONTRACT_LIMITS.doneItems, CONTRACT_LIMITS.doneChars) };
  }

  let returns: string | undefined;
  if (given(args.returns)) {
    if (typeof args.returns !== 'string') return { error: refuse.badReturns(CONTRACT_LIMITS.returnsChars) };
    const trimmed = args.returns.trim();
    if (trimmed.length > CONTRACT_LIMITS.returnsChars) return { error: refuse.badReturns(CONTRACT_LIMITS.returnsChars) };
    if (trimmed) returns = trimmed;
  }

  return { contract: { done, doneSource: done.length ? 'input' : 'task', ...(returns ? { returns } : {}) } };
}

/** Report marker run ID consisting of r and eight hex digits. */
export function newRunId(): string {
  return `r${randomBytes(4).toString('hex')}`;
}

/** Choose completion guidance by shell type, command output limit and file read access. */
function methodLines(have: WorkerCapabilities, text: typeof DELEGATION_TEXT.contract.ko): string[] {
  const lines: string[] = [];
  if (have.shell === 'none') lines.push(have.search === false ? text.finishNoSearch : text.finishNoShell);
  else {
    const shell = text.shellLine(have.shell);
    if (shell) lines.push(shell);
    lines.push(text.finishShell(have.commandOutputLimit));
  }
  if (have.files !== 'none') lines.push(text.finishParallel);
  return lines;
}

/** Wrap research, generation and verification in the contract. For writing, append only completion and format sections after task. */
export function workerTask(input: { task: string; folder?: string; mode: 'research' | 'generate' | 'check' | 'write'; contract: { done: string[]; returns?: string }; runId: string; language: InstructionLanguage;
  /** Capabilities select research and verification guidance. Omit guidance when absent. Writing has no completion instructions section. */
  capabilities?: WorkerCapabilities;
  /** For follow-ups, prepend carryReport output and the write baseline as reference material when available. */
  carry?: string; baseline?: string }): string {
  const text = engineText(DELEGATION_TEXT.contract, input.language);
  const { done, returns } = input.contract;
  const doneSection = done.length ? `${text.doneHead}\n${done.map((item, index) => `${index + 1}. ${item}`).join('\n')}` : undefined;
  const returnsSection = returns ? `${text.returnsHead}\n${returns}` : undefined;
  const reference = [input.carry, input.baseline].filter((part): part is string => Boolean(part));

  if (input.mode === 'write') {
    // Evaluate writing via changed files and cleanup verification without requiring a report block.
    const conditions = [doneSection, returnsSection].filter((part): part is string => Boolean(part));
    return [...reference, input.task, `${text.premise}\n${text.writeTests}`, ...(conditions.length ? [text.writeConditions, ...conditions] : [])].join('\n\n');
  }

  const withScope = input.mode !== 'generate' && Boolean(input.folder);
  const finish = [text.premise, text.finishAll, ...(input.mode === 'generate' || !input.capabilities ? [] : methodLines(input.capabilities, text)), text.finishPartial, text.finishScope];
  const parts = [
    ...reference,
    `${text.goalHead}\n${input.task}`,
    ...(withScope ? [`${text.scopeHead}\n${text.scopeLine(input.folder!)}`] : []),
    `${text.doneHead}\n${done.length ? done.map((item, index) => `${index + 1}. ${item}`).join('\n') : text.doneNone}`,
    `${text.returnsHead}\n${returns ?? text.returnsDefault}`,
    `${text.finishHead}\n${finish.map(line => `- ${line}`).join('\n')}`,
    `${text.reportHow}\n${text.reportExample(input.runId)}\n${text.reportFields}`,
  ];
  return parts.join('\n\n');
}

/** Body and total character limits for previous reports in follow-ups. */
export const FOLLOWUP_CARRY_CHARS = 4_000;
export const FOLLOWUP_CARRY_TOTAL = 6_000;

/**
 * Include the previous report as reference. Above FOLLOWUP_CARRY_TOTAL, shorten body, evidence and summary in order while preserving missing items.
 * For unstructured or empty reports, include only the opening text and a missing-format notice.
 */
export function carryReport(prev: { body: string; reportState: 'structured' | 'unstructured' | 'empty'; report?: WorkerReport }, language: InstructionLanguage): string {
  const text = engineText(DELEGATION_TEXT.followup, language);
  const report = prev.reportState === 'structured' ? prev.report : undefined;
  const outcomeNames: Record<ReportOutcome, string> = { done: text.outcomeDone, partial: text.outcomePartial, blocked: text.outcomeBlocked };

  let bodyLen = Math.min(prev.body.length, FOLLOWUP_CARRY_CHARS);
  let evidenceCount = report?.evidence.length ?? 0;
  let summaryLen = report?.summary.length ?? 0;

  const render = (): string => {
    const lines = [text.carryHead];
    if (report) {
      lines.push(text.outcome(outcomeNames[report.outcome] ?? report.outcome));
      if (summaryLen) lines.push(`${text.summaryLabel}: ${report.summary.slice(0, summaryLen).replace(/[\uD800-\uDBFF]$/, '')}`);
      if (report.missing.length) {
        lines.push(`${text.missingLabel}:`);
        report.missing.forEach((entry, index) => lines.push(`${index + 1}) ${entry.item}${entry.reason ? ` — ${entry.reason}` : ''}`));
      }
      if (evidenceCount) lines.push(`${text.evidenceLabel}:`, ...report.evidence.slice(0, evidenceCount).map(entry => `- ${entry}`));
    } else lines.push(text.noFormat);
    if (bodyLen) lines.push(`${text.bodyLabel}:\n${prev.body.slice(0, bodyLen).replace(/[\uD800-\uDBFF]$/, '')}${bodyLen < prev.body.length ? `\n${text.notFull}` : ''}`);
    lines.push(text.priority);
    return lines.join('\n');
  };

  let out = render();
  // Trim body, evidence and summary in order. Render again to account for a possible omission notice.
  while (out.length > FOLLOWUP_CARRY_TOTAL && bodyLen > 0) { bodyLen = Math.max(0, bodyLen - (out.length - FOLLOWUP_CARRY_TOTAL)); out = render(); }
  while (out.length > FOLLOWUP_CARRY_TOTAL && evidenceCount > 0) { evidenceCount -= 1; out = render(); }
  while (out.length > FOLLOWUP_CARRY_TOTAL && summaryLen > 0) { summaryLen = Math.max(0, summaryLen - (out.length - FOLLOWUP_CARRY_TOTAL)); out = render(); }
  return out;
}

/**
 * Format delivery report lines from the latest run. Validate each field to tolerate corrupt storage.
 * Return undefined for empty results or absent outcomes. The failure body covers empty results.
 */
export function reportLines(item: { outcome?: DelegationOutcome; runs?: DelegationRun[] }, language: InstructionLanguage): string | undefined {
  const text = engineText(DELEGATION_TEXT.report, language);
  if (item.outcome === 'unstructured') return text.unstructured;
  if (item.outcome !== 'done' && item.outcome !== 'partial' && item.outcome !== 'blocked') return undefined;
  const runs: unknown = item.runs;
  if (!Array.isArray(runs) || !runs.length) return undefined;
  const last: unknown = runs[runs.length - 1];
  const report: unknown = last && typeof last === 'object' ? (last as { report?: unknown }).report : undefined;
  if (!report || typeof report !== 'object') return undefined;
  const fields = report as { summary?: unknown; missing?: unknown; formatIssues?: unknown };

  const summary = typeof fields.summary === 'string' ? fields.summary : '';
  const issues = Array.isArray(fields.formatIssues) && fields.formatIssues.length > 0;
  const first = text.line(text[item.outcome], summary) + (issues ? ` ${text.formatIssue}` : '');

  const entries: string[] = [];
  if (Array.isArray(fields.missing)) {
    for (const entry of fields.missing as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const { item: name, reason } = entry as { item?: unknown; reason?: unknown };
      if (typeof name !== 'string') continue;
      entries.push(`${entries.length + 1}) ${name}${typeof reason === 'string' && reason ? ` — ${reason}` : ''}`);
    }
  }
  return entries.length ? `${first}\n${text.missing(entries.join('; '))}` : first;
}

/**
 * Generate one recipient rule from research, generation and verification outcomes. Pass undefined for abnormal endings without outcomes.
 * Write-only and command-only batches pass an empty array and receive no rule.
 */
export function receivingRule(outcomes: (DelegationOutcome | undefined)[], language: InstructionLanguage): string | undefined {
  if (!outcomes.length) return undefined;
  const text = engineText(DELEGATION_TEXT.receive, language);
  return outcomes.every(outcome => outcome === 'done') ? text.allDone : text.notDone;
}

/** For follow-ups, show count, limit and previous ID prefix (eight characters). Otherwise return undefined. */
export function followupChainLine(item: Pick<Delegation, 'followupOf' | 'followupCount'>, language: InstructionLanguage): string | undefined {
  if (!item.followupOf) return undefined;
  return engineText(DELEGATION_TEXT.followup, language).chainLine(item.followupCount ?? 1, FOLLOWUP_LIMIT, item.followupOf);
}

/** After notDone, list each incomplete delegation's eight-character ID prefix and remaining follow-ups. */
export function remainingLines(items: Pick<Delegation, 'id' | 'mode' | 'followupCount'>[], language: InstructionLanguage): string[] {
  const text = engineText(DELEGATION_TEXT.followup, language);
  return items.map(item => `${item.id.slice(0, 8)}: ${text.remaining(remainingFollowups(item))}`);
}

/** When delivering partial results at timeout, list running siblings by eight-character ID prefix, mode and elapsed minutes. */
export function stillRunningLines(items: Pick<Delegation, 'id' | 'mode' | 'createdAt'>[], now: number, language: InstructionLanguage): string[] {
  const text = engineText(DELEGATION_TEXT.receive, language);
  const modeNames: Record<string, string> = engineText(DELEGATION_TEXT.ability, language).modeNames;
  return items.map(item => {
    const started = Date.parse(item.createdAt);
    return text.stillRunning(item.id, modeNames[item.mode] ?? item.mode, Number.isNaN(started) ? 0 : Math.max(0, Math.floor((now - started) / 60_000)));
  });
}

/** Fallback text for requests without user text. */
export function deliveryOnlyText(language: InstructionLanguage): string {
  return engineText(DELEGATION_TEXT.receive, language).deliveryOnly;
}
