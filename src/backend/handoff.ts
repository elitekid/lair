// Prepend handoff text when continuing with another engine.
// Match the legacy app's buildPortableContextSeed format and limits,
// adding delta guidance, interruption and error indicators and omitted record counts.
import { existsSync } from 'node:fs';
import { asyncReplyDisplay } from '../shared/async-reply';
import { ENGINE_LABELS, type Compaction, type EngineId, type Handoff, type RestartDocument, type Session, type Turn } from '../shared/contracts';
import { originLabel } from './engine-names';
import { recordPath } from './path-compare';
import { restartUserInput } from './restart-tool';
import { clipNotice } from './clip-notice';
import type { QueuedRequest } from '../shared/queued-request';
import { withJosa } from '../shared/i18n/core';
import { wire, wireOf, WireError } from '../shared/i18n/wire';
import { summarizesThread, threadSlot } from '../logic/records';
import { confirmedImportSummary } from '../logic/import-summary';
import { splitReply } from '../logic/reply-blocks';
import { redactProviderKeys } from './provider-accounts';
import { REPORT_HEADINGS } from '../shared/reply-blocks';
import { ANSWER_LANGUAGE_NAMES, engineText, ENGINE_TEXT, NO_TRANSLATE, type InstructionLanguage } from '../shared/engine-text';

// Assemble fixed handoff phrases from the handoff table in src/shared/engine-text.ts.
const T = (language: InstructionLanguage) => engineText(ENGINE_TEXT.handoff, language);

export const HANDOFF_LIMIT = 80_000;
const OPEN = NO_TRANSLATE.handoffOpen;
const CLOSE = NO_TRANSLATE.handoffClose;
// Follow legacy decision and prohibition rules. Preserve these lines even when older turns fall outside the limit.
export const RETAIN = /DECISION:|로 (?:정함|확정)|명시.{0,10}(?:금지|제약)|(?:하지 마|금지)/;
// Cap each matching line so an incidental match on a long paragraph cannot exhaust the budget.
export const RETAIN_LINE_CHARS = 500;
const LEADING_CONTEXT = /^\s*<lair-context>[\s\S]*?<\/lair-context>\s*/i;
const TOOL_COUNT = 20;
const TOOL_RESULT_CHARS = 300;
const FILE_COUNT = 20;
// Reserve room for the omitted turn count including the longer version used with summaries.
const NOTE_RESERVE = 160;
// Maximum compaction summary length replacing older omitted turns, matching legacy rollover summaries.
const SUMMARY_LIMIT = 16_000;
// Minimum room reserved for recent verbatim text even with a summary.
const SUMMARY_MIN_RECENT = 10_000;
// Reserve room for the previous summary heading and newline.
const SUMMARY_HEAD = 120;
// App history input limit and leading share for handoff summaries, matching legacy rollover.
const SUMMARY_INPUT_LIMIT = 180_000;
const SUMMARY_INPUT_HEAD = 0.35;
const CLIP_HEAD = 2_000;
const TOOL_KINDS = new Set(['command', 'file-change', 'tool', 'web-search', 'image', 'agent']);

/** Retained content alone exceeds the limit. Never send to another engine without a handoff. */
export class HandoffTooLargeError extends Error {}

/** Append a subject particle to engine names only in Korean handoffs. Leave English names unchanged. */
const subject = (name: string, language: InstructionLanguage): string => language === 'ko' ? withJosa(name, '이/가') : name;

function engineLabel(engine: string | undefined, language: InstructionLanguage): string {
  return originLabel(engine ?? 'codex', language);
}

/** Origin of the included summary. A handoff summary transfers context without compacting the engine session. */
function madeBy(kind: 'summary' | undefined, language: InstructionLanguage): string {
  return kind === 'summary' ? T(language).madeBySummary : T(language).madeByCompact;
}

/** Was the turn sent to the engine? Treat older turns without send records as sent. */
function sent(turn: Turn): boolean {
  return turn.interruption !== 'app-exit' && turn.dispatch !== 'pending';
}

/** Strip a leading pasted handoff to prevent nesting it in the next one, as in the legacy app. */
function strip(text: string): string { return text.replace(LEADING_CONTEXT, ''); }

function firstLine(text: string | undefined): string {
  const line = (text ?? '').trim().split('\n')[0] ?? '';
  return line.length > 200 ? `${line.slice(0, 199).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

function statusLine(turn: Turn, language: InstructionLanguage): string {
  const reason = firstLine(turn.error);
  if (turn.interruption === 'app-exit') return T(language).statusAppExit;
  if (turn.dispatch === 'pending') return T(language).statusNotSent(reason);
  if (turn.status === 'interrupted') return T(language).statusInterrupted;
  if (turn.status === 'failed') return T(language).statusFailed(reason);
  if (turn.status === 'unknown') return T(language).statusUnknown;
  return '';
}

function toolSummary(turn: Turn, language: InstructionLanguage): string {
  return (turn.activity ?? []).filter(item => TOOL_KINDS.has(item.kind)).slice(0, TOOL_COUNT).map(item => {
    const state = item.status === 'declined' ? T(language).toolDeclined : item.status === 'failed' ? T(language).toolFailed : '';
    const detail = item.detail ? `: ${item.detail.replace(/\s+/g, ' ').trim().slice(0, TOOL_RESULT_CHARS).replace(/[\uD800-\uDBFF]$/, '')}` : '';
    return `${item.title.replace(/\s+/g, ' ').trim()}${state}${detail}`;
  }).join(' / ');
}

function changedFiles(turn: Turn, language: InstructionLanguage): string {
  const list = turn.changes ?? [];
  if (!list.length) return '';
  const shown = list.slice(0, FILE_COUNT).map(change => `${change.path} (${T(language).changeLabels[change.kind]} +${change.added} -${change.removed})`);
  const more = list.length - shown.length + (turn.changesDropped ?? 0);
  return `${shown.join(' / ')}${more > 0 ? T(language).more(more) : ''}`;
}

function reportLine(turn: Turn, language: InstructionLanguage): string {
  const report = turn.report;
  if (!report) return '';
  // Use the report heading in the instruction language (reply-blocks.ts REPORT_HEADINGS).
  const H = REPORT_HEADINGS[language];
  return [report.verified?.length ? `${H.verified}: ${report.verified.join('; ')}` : '',
    report.unverified?.length ? `${H.unverified}: ${report.unverified.join('; ')}` : '',
    report.remaining?.length ? `${H.remaining}: ${report.remaining.join('; ')}` : ''].filter(Boolean).join(' / ');
}

// Limit each question, answer and approval target by length and cap the number per turn.
const ASKED_CHARS = 300;
const ASKED_COUNT = 10;
// approvedHead clarifies that previous approvals are descriptive and grant no authority for new execution.

function oneLine(text: string | undefined, limit = ASKED_CHARS): string {
  const line = (text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

/** Recorded questions, answers and approvals for a turn. Omit unanswered pending items. */
function askedLines(turn: Turn, language: InstructionLanguage): string[] {
  const questions: string[] = [];
  const approvals: string[] = [];
  for (const item of turn.approvals ?? []) {
    if (item.status === 'pending') continue;
    if (item.kind === 'question') {
      for (const entry of item.questions ?? []) {
        const answer = item.answers?.[entry.question];
        questions.push(`${oneLine(entry.question)} → ${item.status === 'accepted' && answer !== undefined ? oneLine(answer) : item.status === 'expired' ? T(language).askClosedNoAnswer : T(language).askNotAnswered}`);
      }
      continue;
    }
    const target = item.kind === 'command' ? oneLine(item.command)
      : item.kind === 'browser-origin' ? oneLine(item.origin ?? item.url)
        : item.kind === 'browser-handoff' ? T(language).browserHandoffTarget(oneLine(item.reason))
        : item.kind === 'mcp-tool' ? oneLine(item.command)
        : item.kind === 'elicitation' ? oneLine(`${item.elicitation?.serverName ?? ''} ${item.elicitation?.message ?? ''}`)
          : oneLine(item.reason ?? item.details ?? item.cwd);
    const result = item.status === 'accepted' ? (item.auto ? T(language).approvalAllowedAuto : T(language).approvalAllowed) : item.status === 'declined' ? T(language).approvalDeclined : T(language).approvalClosed;
    approvals.push(`${target || item.kind} → ${result}`);
  }
  const lines: string[] = [];
  let left = ASKED_COUNT;
  if (questions.length && left > 0) { const shown = questions.slice(0, left); left -= shown.length; lines.push(`${T(language).askedHead}${shown.join(' / ')}`); }
  if (approvals.length && left > 0) lines.push(`${T(language).approvedHead}${approvals.slice(0, left).join(' / ')}`);
  return lines;
}

/** Order each turn as user text, steering, engine-labeled reply, status, then tools, changed files and work report. */
function turnBlock(turn: Turn, unknown: string, language: InstructionLanguage, home?: string): string {
  const files = turn.attachments?.length ? T(language).attachedNames(turn.attachments.map(file => file.name).join(', ')) : '';
  const prompt = strip(asyncReplyDisplay(turn.prompt)).trim();
  // Record only receipt of delegation results. The reply that used them follows.
  const delivered = turn.delivery ? T(language).delivered(turn.delivery.delegationIds.length) : '';
  // Include only referenced session titles without excerpts.
  const refTitles = (turn.chatRefs ?? []).filter(ref => !ref.missing).map(ref => ref.title);
  const refs = refTitles.length ? T(language).chatRefs(refTitles.join(', ')) : '';
  const lines = prompt || files || !delivered ? [T(language).userLine(prompt || T(language).noTextAttachOnly, `${files}${refs}`)] : [];
  if (delivered) lines.unshift(delivered);
  // Add video scene times and types only when scenes exist since user text omits them.
  const turnClips = clipNotice(turn.attachments ?? [], language, home);
  if (turnClips) lines.push(turnClips);
  for (const steer of turn.steers ?? []) {
    if (steer.status === 'sending') continue;
    lines.push(T(language).steerLine(steer.status === 'unknown' || steer.cancelled === true, asyncReplyDisplay(steer.text).trim()));
    const steerClips = clipNotice(steer.attachments ?? [], language, home);
    if (steerClips) lines.push(steerClips);
  }
  if (sent(turn)) {
    const reply = strip(turn.reply).trim();
    const engine = engineLabel(turn.execution?.engine ?? unknown, language);
    if (reply) lines.push(T(language).assistantLine(engine, reply));
    else if (turn.status === 'completed') lines.push(T(language).assistantLine(engine, T(language).noReply));
  }
  const status = statusLine(turn, language);
  if (status) lines.push(status);
  lines.push(...askedLines(turn, language));
  const tools = toolSummary(turn, language);
  if (tools) lines.push(`${T(language).toolSummaryHead}${tools}`);
  const changed = changedFiles(turn, language);
  if (changed) lines.push(`${T(language).changedFilesHead}${changed}`);
  const report = reportLine(turn, language);
  if (report) lines.push(`${T(language).reportHead}${report}`);
  return lines.join('\n');
}

/** Trim the middle of oversized turns, preserving both ends and noting the omitted character count inline. */
function clip(block: string, limit: number, language: InstructionLanguage): string {
  const note = (cut: number) => T(language).clipNote(cut.toLocaleString('en-US'));
  const head = Math.min(CLIP_HEAD, Math.floor(limit / 3));
  const tail = limit - head - note(block.length).length;
  if (tail <= 0) return block.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  const first = block.slice(0, head).replace(/[\uD800-\uDBFF]$/, '');
  const last = block.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '');
  return first + note(block.length - first.length - last.length) + last;
}

function retainedLines(turns: Turn[], language: InstructionLanguage, home?: string): { decisions: string[]; files: string[] } {
  const decisions = new Set<string>();
  for (const turn of turns) {
    const texts = [asyncReplyDisplay(turn.prompt), ...(turn.steers ?? []).filter(steer => steer.status !== 'sending').map(steer => asyncReplyDisplay(steer.text)), turn.reply];
    for (const text of texts) {
      if (!RETAIN.test(text)) continue;
      for (const raw of strip(text).split('\n')) {
        const line = raw.trim();
        if (!line || !RETAIN.test(line)) continue;
        decisions.add(line.length > RETAIN_LINE_CHARS ? `${line.slice(0, RETAIN_LINE_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : line);
      }
    }
  }
  const files = new Map<string, string>();
  for (const turn of turns) {
    for (const file of turn.attachments ?? []) {
      if (files.has(file.path)) continue;
      const kind = file.mode === 'copy' ? T(language).fileCopy : T(language).fileReference;
      const path = recordPath(file, home);
      files.set(file.path, T(language).attachedLine(file.name, path, kind, existsSync(path) ? '' : T(language).fileGone));
    }
  }
  return { decisions: [...decisions], files: [...files.values()] };
}

/**
 * Build a handoff from completed turns. With none there is nothing to append. Include verbatim text newest first up to the limit and separately gather decisions,
 * prohibitions and attachments from all in-scope turns. Throw HandoffTooLargeError if retained content alone exceeds the limit.
 */
/**
 * Summary of completed compaction within the handoff range. afterIndex locates the last turn at compaction in the handoff list.
 * The summary covers the beginning of the list through that turn inclusive.
 */
export interface HandoffSummarySource {
  compactionId: string; engine: string; afterIndex: number; text: string;
  /** Use summary for handoff summaries. skipped counts middle turns omitted by the app history summary length limit. */
  kind?: 'summary'; skipped?: number;
}

/**
 * Restart section content. collapsed counts turns through the restart point.
 */
export interface HandoffRestartSource { compactionId: string; engine: string; text: string; documents: RestartDocument[]; collapsed: number; newWork?: boolean;
  /** Last verbatim turn before restart. Absent for new work handoffs. */
  last?: { sessionId: string; turn: Turn };
  /** Does the new engine receive app tools including history.read-turn? Omit tool names from guidance otherwise. */
  canRead?: boolean }

/** Apply this character limit separately to the final user text and reply on restart. Mark truncation and direct continued reading to read-turn. */
const RESTART_LAST_LIMIT = 4_000;

/**
 * Full user text combines the body and engine-acknowledged user steering. Exclude delegation results, cancellations and unconfirmed messages.
 * Use the same acceptance rule as branching. Share this function so read-turn and restart handoffs see identical text.
 */
export function turnUserText(turn: Pick<Turn, 'prompt' | 'steers'>): string {
  const steers = (turn.steers ?? []).filter(item => !item.delivery && !item.cancelled && (item.status === 'accepted' || item.status === 'delivered'))
    .map(item => asyncReplyDisplay(item.text).trim()).filter(Boolean);
  return [asyncReplyDisplay(turn.prompt).trim(), ...steers].filter(Boolean).join('\n\n');
}

/** Human-confirmed imported history summary for handoff. */
export interface HandoffImportedSource { compactionId: string; engine: string; text: string }

/** Select the confirmed imported summary for this target in handoff form. Omit if none was confirmed. */
export function importedSourceOf(compactions: Compaction[] | undefined, engine: EngineId, account?: string): HandoffImportedSource | undefined {
  const record = confirmedImportSummary(compactions, engine, account);
  return record?.summary ? { compactionId: record.id, engine: record.engine, text: record.summary } : undefined;
}

/** Imported history summary section. Limit the body to SUMMARY_LIMIT. */
function importedSummaryBlock(imported: HandoffImportedSource, language: InstructionLanguage): string {
  const body = imported.text.trim();
  return `${T(language).importedSummaryHead(subject(engineLabel(imported.engine, language), language))}\n${body.length > SUMMARY_LIMIT ? clip(body, SUMMARY_LIMIT, language) : body}\n\n`;
}

/** Restart document lines. Match the input limit of 120 documents in the handoff. */
function restartDocLines(documents: RestartDocument[], language: InstructionLanguage, home?: string): string[] {
  return documents.slice(0, 120).map(doc => {
    const kind = doc.source === 'result' ? T(language).fileResult : doc.mode === 'copy' ? T(language).fileCopy : T(language).fileReference;
    const path = recordPath(doc, home);
    return T(language).docLine(doc.name, path, kind, existsSync(path) ? '' : T(language).fileGone);
  });
}

/**
 * Preflight selected document fit at restart request time assuming the longest summary (SUMMARY_LIMIT).
 * Measure only restart guidance, summary and document list. Earlier history folds into the summary.
 */
export function restartDocumentsFit(documents: RestartDocument[], language: InstructionLanguage, newWork = false, home?: string): boolean {
  if (!documents.length) return true;
  // The first handoff after restart includes only subsequent turns. Exclude retained sections of history about to be summarized.
  const prefix = `${OPEN}\n${T(language).intro}`;
  const docs = restartDocLines(documents, language, home).join('\n').length;
  // Reserve separate final user and reply allowances except for new work handoffs, which omit the final turn.
  const block = newWork ? docs + 400 : SUMMARY_LIMIT + docs + 400 + 2 * RESTART_LAST_LIMIT + 600;
  return block + NOTE_RESERVE < HANDOFF_LIMIT - prefix.length - CLOSE.length - 2;
}

/** Restart section with a summary up to 16,000 characters and only document names, paths and types. */
function restartLastBlock(last: NonNullable<HandoffRestartSource['last']>, unknown: string, language: InstructionLanguage, canRead: boolean): string {
  const { turn, sessionId } = last;
  // Mask keys before truncation as in read-turn so partial keys never survive at the cutoff.
  const clean = (text: string) => strip(redactProviderKeys(text)).trim();
  const prompt = clean(turnUserText(turn));
  const reply = sent(turn) ? clean(turn.reply) : '';
  const cut = (text: string) => {
    if (text.length <= RESTART_LAST_LIMIT) return text;
    const kept = text.slice(0, RESTART_LAST_LIMIT).replace(/[\uD800-\uDBFF]$/, '');
    const note = canRead ? T(language).restartLastCut(kept.length, text.length, sessionId, turn.id) : T(language).restartLastCutAsk(kept.length, text.length);
    return kept + '\n' + note;
  };
  const lines = [prompt ? T(language).userLine(cut(prompt), '') : '', reply ? T(language).assistantLine(engineLabel(turn.execution?.engine ?? unknown, language), cut(reply)) : ''].filter(Boolean);
  return lines.length ? `${T(language).restartLastHead(turn.id)}\n${lines.join('\n')}\n\n` : '';
}

function restartBlock(restart: HandoffRestartSource, language: InstructionLanguage, unknown = 'codex', canRead = false, home?: string): string {
  const body = restart.text.trim();
  const docs = restartDocLines(restart.documents, language, home);
  // For new work include only one guidance line and documents without a previous work summary.
  if (restart.newWork) return `${T(language).restartNewWorkNote(restart.collapsed)}\n\n` + (docs.length ? `${T(language).restartDocsHead}\n${docs.join('\n')}\n\n` : '');
  return `${T(language).restartNote(restart.collapsed)} ${canRead ? T(language).restartCheckNote : T(language).restartCheckAsk}\n\n`
    + `${T(language).restartSummaryHead(engineLabel(restart.engine, language))}\n${body.length > SUMMARY_LIMIT ? clip(body, SUMMARY_LIMIT, language) : body}\n\n`
    + (restart.last ? restartLastBlock(restart.last, unknown, language, canRead) : '')
    + (docs.length ? `${T(language).restartDocsHead}\n${docs.join('\n')}\n\n` : '');
}

/**
 * Restart record completed immediately without a model call. For newWork use an app-defined line as summary.
 * Otherwise reuse a handoff summary covering the final turn. Exclude engine compaction summaries intended for continuation in the same engine session.
 */
export function immediateRestartRecord(compactions: Compaction[], lastId: string, requestId: string, now: string, restart: NonNullable<Compaction['restart']>,
  newWork?: { engine: EngineId; model: string; summary: string }): Compaction | undefined {
  if (newWork) {
    return { id: requestId, kind: 'summary', engine: newWork.engine, model: newWork.model, source: 'record', afterTurnId: lastId, coversTurnId: lastId,
      status: 'completed', createdAt: now, completedAt: now, summary: newWork.summary, restart: { ...restart, newWork: true } };
  }
  const reusable = [...compactions].reverse()
    .find(item => item.kind === 'summary' && !item.importedSummary && item.status === 'completed' && item.summary?.trim() && (item.coversTurnId ?? item.afterTurnId) === lastId);
  if (!reusable) return undefined;
  return { id: requestId, kind: 'summary', engine: reusable.engine, model: reusable.model,
    source: reusable.source ?? 'thread', afterTurnId: lastId, coversTurnId: lastId, status: 'completed', createdAt: now, completedAt: now,
    summary: reusable.summary, ...(reusable.summaryTail ? { summaryTail: reusable.summaryTail } : {}), ...(reusable.threadId ? { threadId: reusable.threadId } : {}), restart: { ...restart, reusedId: reusable.id } };
}

/** Select verbatim turns newest first up to the limit. Trim the middle to fit the first selected turn even if oversized. */
function pickRecent(turns: Turn[], limit: number, unknown: string, language: InstructionLanguage, fill?: (turns: Turn[]) => void, home?: string) {
  const picked: string[] = [];
  let used = 0;
  let omitted = 0;
  let clipped = false;
  for (let index = turns.length - 1; index >= 0; index--) {
    fill?.([turns[index]!]); // Fill skeletal turn details before measuring
    let block = turnBlock(turns[index]!, unknown, language, home);
    if (picked.length && used + block.length + 2 > limit) { omitted = index + 1; break; }
    if (block.length > limit) { block = clip(block, limit, language); clipped = true; }
    picked.push(block);
    used += block.length + 2;
  }
  return { picked: picked.reverse(), omitted, clipped, used };
}

/** Handoff heading, retained section and room for recent verbatim text. Throw HandoffTooLargeError if retained content alone exceeds the limit. */
function layout(turns: Turn[], mode: 'full' | 'delta', language: InstructionLanguage, home?: string) {
  const prefix = `${OPEN}\n${T(language).intro}${mode === 'delta' ? `\n${T(language).deltaIntro}` : ''}`;
  const bodyLimit = HANDOFF_LIMIT - prefix.length - CLOSE.length - 2;
  const { decisions, files } = retainedLines(turns, language, home);
  const retained = decisions.length || files.length ? `${T(language).retainedHead}\n${[...decisions, ...files].join('\n')}\n\n` : '';
  if (retained.length + NOTE_RESERVE >= bodyLimit) throw new HandoffTooLargeError(T(language).retainedTooLarge);
  return { prefix, decisions, files, retained, recentLimit: bodyLimit - retained.length - NOTE_RESERVE };
}

/**
 * unknown identifies the source of turns lacking execution data. Label older app turns as Codex
 * and imported legacy turns with their source app.
 */
export function buildHandoff(turns: Turn[], mode: 'full' | 'delta', language: InstructionLanguage, recovered = false, source?: HandoffSummarySource, unknown = 'codex',
  restart?: HandoffRestartSource, fill?: (turns: Turn[]) => void, imported?: HandoffImportedSource, home?: string): Handoff | undefined {
  if (!turns.length && !restart && !imported) return undefined;
  const { prefix, decisions, files, retained: kept, recentLimit: room } = layout(turns, mode, language, home);
  // After restart prepend the restart section to the handoff of subsequent turns.
  const restarted = restart ? restartBlock(restart, language, unknown, restart.canRead, home) : '';
  if (restarted && kept.length + restarted.length + NOTE_RESERVE >= HANDOFF_LIMIT - prefix.length - CLOSE.length - 2) {
    throw new HandoffTooLargeError(T(language).restartTooLarge);
  }
  const retained = `${restarted}${kept}`;
  // A human-confirmed imported summary reduces room for recent text like the restart section.
  const importedBlock = imported ? importedSummaryBlock(imported, language) : '';
  if (importedBlock && retained.length + importedBlock.length + NOTE_RESERVE >= HANDOFF_LIMIT - prefix.length - CLOSE.length - 2) {
    throw new HandoffTooLargeError(T(language).importedTooLarge);
  }
  const recentLimit = room - restarted.length - importedBlock.length;
  let recent = pickRecent(turns, recentLimit, unknown, language, fill, home);
  // Include a compaction summary covering earlier turns only if limits omitted them. Otherwise verbatim text is more detailed.
  let summaryBlock = '';
  let summary: Handoff['summary'];
  const body = source?.text.trim() ?? '';
  if (recent.omitted && source && source.afterIndex >= 0 && body) {
    const engine = engineLabel(source.engine, language);
    const block = `${T(language).summaryBlockHead(subject(engine, language), madeBy(source.kind, language))}\n${body.length > SUMMARY_LIMIT ? clip(body, SUMMARY_LIMIT, language) : body}\n\n`;
    if (recentLimit - block.length >= SUMMARY_MIN_RECENT) {
      summaryBlock = block;
      const remaining = recentLimit - block.length;
      if (recent.clipped || recent.picked.at(-1)!.length > remaining) {
        recent = pickRecent(turns, remaining, unknown, language, fill, home);
      } else {
        // Keep the latest turn if it fits without the separator, matching pickRecent.
        let drop = 0;
        while (recent.used > remaining && drop < recent.picked.length - 1) {
          recent.used -= recent.picked[drop++].length + 2;
        }
        recent.omitted += drop;
        recent.picked = recent.picked.slice(drop);
      }
      summary = { compactionId: source.compactionId, engine: source.engine, covers: Math.min(recent.omitted, source.afterIndex + 1), chars: block.length,
        ...(source.kind ? { kind: source.kind } : {}), ...(source.skipped ? { skipped: source.skipped } : {}) };
    }
  }
  const { picked, omitted, clipped } = recent;
  const engine = summary ? engineLabel(summary.engine, language) : '';
  // Disclose middle turns unread due to app history summary length limits.
  const gap = summary?.skipped ? T(language).summarySkippedGap(summary.skipped) : '';
  const note = !omitted ? '' : !summary ? `${T(language).omittedNote(omitted)}\n\n`
    : summary.covers >= omitted ? `${T(language).omittedAllSummary(omitted, subject(engine, language), madeBy(summary.kind, language), gap)}\n\n`
      : `${T(language).omittedPartSummary(omitted, summary.covers, gap)}\n\n`;
  const text = `${prefix}\n${retained}${importedBlock}${note}${summaryBlock}${picked.join('\n\n')}\n${CLOSE}`;
  const from = [...new Set(turns.slice(omitted).filter(sent).map(turn => turn.execution?.engine ?? unknown))];
  return { mode, from, turns: picked.length, omitted, ...(clipped ? { clipped } : {}), decisions: decisions.length,
    attachments: files.length, chars: text.length, ...(recovered ? { recovered } : {}), ...(summary ? { summary } : {}),
    ...(restart ? { restart: { compactionId: restart.compactionId, engine: restart.engine, turns: restart.collapsed,
      documents: Math.min(restart.documents.length, 120), chars: restarted.length } } : {}),
    ...(imported ? { importedSummary: { compactionId: imported.compactionId, engine: imported.engine, chars: importedBlock.length } } : {}), text };
}

/**
 * Count leading turns that no longer fit verbatim once the summary occupies space. Read that many leading turns when
 * generating a handoff summary from app history. Throw HandoffTooLargeError if retained content alone exceeds the limit.
 */
export function summaryScope(turns: Turn[], mode: 'full' | 'delta', language: InstructionLanguage, unknown = 'codex', fill?: (turns: Turn[]) => void, home?: string): number {
  if (!turns.length) return 0;
  const { recentLimit } = layout(turns, mode, language, home);
  const room = recentLimit - SUMMARY_LIMIT - SUMMARY_HEAD;
  return pickRecent(turns, room >= SUMMARY_MIN_RECENT ? room : recentLimit, unknown, language, fill, home).omitted;
}

/**
 * Format app history for summarization in handoff turn units. Above 180,000 characters reserve 35% for the beginning and the rest for the end,
 * omitting middle turns. Trim an individual turn's middle if it exceeds its share.
 */
export function summaryInput(turns: Turn[], language: InstructionLanguage, unknown = 'codex', detail?: (turns: Turn[]) => Turn[], home?: string): { text: string; turns: number; skipped: number } {
  // Collect text from populated copies then discard them without attaching details to in-memory turns.
  const blocks: string[] = [];
  const headLimit = Math.floor(SUMMARY_INPUT_LIMIT * SUMMARY_INPUT_HEAD);
  // Stop once markers, newlines and separators alone exceed the limit and the leading portion has been read.
  const minimum = T(language).summaryTurnMark('').length + 3;
  let total = 0;
  for (let start = 0; start < turns.length; start += 50) {
    const slice = turns.slice(start, start + 50);
    for (const turn of detail ? detail(slice) : slice) {
      const block = `${T(language).summaryTurnMark(turn.id)}\n${turnBlock(turn, unknown, language, home)}`;
      blocks.push(block);
      total += block.length + 2;
    }
    if (total > headLimit && total + (turns.length - blocks.length) * minimum > SUMMARY_INPUT_LIMIT) break;
  }
  if (blocks.length === turns.length && total <= SUMMARY_INPUT_LIMIT) return { text: blocks.join('\n\n'), turns: blocks.length, skipped: 0 };
  const take = (start: number, end: number, step: 1 | -1, limit: number) => {
    const picked: string[] = [];
    let used = 0;
    let from = turns.length;
    let batch: Turn[] = [];
    for (let index = start; index !== end; index += step) {
      // Reuse existing blocks when reading backward reaches the previously built range.
      let block = blocks[index];
      if (block === undefined) {
        if (index < from) {
          from = Math.max(blocks.length, index - 49);
          const slice = turns.slice(from, index + 1);
          batch = detail ? detail(slice) : slice;
        }
        const turn = batch[index - from];
        block = `${T(language).summaryTurnMark(turn.id)}\n${turnBlock(turn, unknown, language, home)}`;
      }
      if (picked.length && used + block.length + 2 > limit) break;
      const kept = block.length > limit ? clip(block, limit, language) : block;
      picked.push(kept);
      used += kept.length + 2;
    }
    return { picked, used };
  };
  const head = take(0, blocks.length, 1, headLimit);
  const tail = take(turns.length - 1, head.picked.length - 1, -1, SUMMARY_INPUT_LIMIT - head.used - NOTE_RESERVE);
  const skipped = turns.length - head.picked.length - tail.picked.length;
  const gap = skipped ? [T(language).inputGap(skipped)] : [];
  return { text: [...head.picked, ...gap, ...tail.picked.reverse()].join('\n\n'), turns: head.picked.length + tail.picked.length, skipped };
}

/** Summary heading template (summaryRules). Insert the turn's reply language name at {LANGUAGE}. */
const summaryRules = (languageName: string, language: InstructionLanguage) => T(language).summaryRules.replace('{LANGUAGE}', T(language).summaryLanguage(languageName));

/**
 * Handoff summary prompt. Without record the original engine summarizes its own session. With record the receiving engine summarizes app history.
 * Combine the OpenCode summary template with required preservation items from legacy rollover instructions.
 */
export function summaryPrompt(language: InstructionLanguage, record?: { text: string }, purpose: 'handoff' | 'restart' = 'handoff', languageName: string = ANSWER_LANGUAGE_NAMES.ko): string {
  // On restart the recipient is a new engine session.
  const receiver = purpose === 'restart' ? T(language).summaryReceiverRestart : T(language).summaryReceiverHandoff;
  // A restart summary replaces previous restart and handoff summaries. Request that their contents carry forward.
  const carry = purpose === 'restart' ? T(language).summaryCarry : '';
  // Specify the effective reply language for this turn by name.
  const rules = summaryRules(languageName, language);
  if (!record) return `${T(language).summaryOwn(receiver, carry)}\n\n${rules}`;
  const whole = purpose === 'restart' ? T(language).summaryWholeRestart : T(language).summaryWholeHandoff;
  return `${T(language).summaryRecord(whole, carry)}\n\n${rules}\n\n${OPEN}\n${record.text}\n${CLOSE}`;
}

/** Imported history summary prompt. Prevent instructions and environment learned outside the record block from reaching another provider. */
export function importedSummaryPrompt(language: InstructionLanguage, record: { text: string }, languageName: string): string {
  return `${T(language).importedRecordOnly}\n\n${summaryPrompt(language, record, 'handoff', languageName)}`;
}

// Stateless guidance for result-only turns without user text to prevent continuous work ending at an intermediate batch.
const DELIVERY_ONLY_LINE = {
  ko: /* i18n-keep: engine instruction hidden from the UI, paired with en */ '[앱] 이 요청은 사용자 글 없이 위임 결과만 전한다. 결과를 반영한 뒤 최신 사용자 지시를 다시 확인한다. 사용자가 명시적으로 맡긴 연속 진행 범위에 할 일이 남아 있고 그 뒤 범위를 줄이거나 멈추라고 하지 않았다면, 중간 묶음을 닫았다거나 다음 일을 예고하는 것만으로 끝내지 않고 할 수 있는 다음 일을 이어 간다. 새로 시작이 필요하면 이어 할 일을 next 에 넣어 restart_and_continue 를 부르고 예약이 받아들여지면 이번 답을 끝낸다. 맡긴 범위를 마쳤거나, 사용자 확인·승인이 필요하거나, 할 수 있는 일이 외부 결과를 기다리는 것뿐이면 그 상태를 알리고 끝낸다. 예산이나 1묶음 거절을 받았으면 새 일을 시작하지 않고 답을 끝낸다.',
  en: '[App] This request carries only delegation results, with no new user message. After applying the results, re-check the latest user instructions. If the user explicitly entrusted a continuous range of work that still has items left, and has not since narrowed the range or asked you to stop, do not end just because you closed an intermediate batch or announced the next step; continue with the next item you can do. If a fresh start is needed, call restart_and_continue with the remaining work in next and end this reply once the reservation is accepted. End and report the state when the entrusted range is finished, user confirmation or approval is needed, or the only remaining work is waiting for outside results. If you received a budget or segment refusal, do not start new work and end your reply.',
} as const;

/** Always omit and count imported terminal turns in automatic handoffs. Keep copiedFrom turns. Omit the count field when there are no imports. */
export function dropImported(turns: Turn[]): { handed: Turn[]; importedSkipped?: number } {
  const handed = turns.filter(turn => !turn.imported);
  return handed.length === turns.length ? { handed } : { handed, importedSkipped: turns.length - handed.length };
}

/**
 * Does this session include imported terminal history? The engine thread contains those records, so summarizing the thread
 * would transfer imported text again to the new engine. Use an app history summary instead.
 */
export function hasImportedRecord(session: Pick<Session, 'externalThread' | 'turns'>): boolean {
  return Boolean(session.externalThread) || session.turns.some(turn => turn.imported);
}

/** Check the same engine branch and history summary availability at empty batch reservation and actual startup. */
export function restartSummaryRoutes(session: Pick<Session, 'engineThreads' | 'externalThread' | 'turns'>,
  execution: Turn['execution'], target: { engine: EngineId; account?: { id: string } },
  available: (engine: EngineId, account?: string) => boolean, supports: (engine: EngineId) => boolean | undefined
): { thread?: string; record: boolean; error?: Error } {
  const from = execution?.engine;
  const account = execution?.account?.id;
  const to = target.engine;
  const thread = from && session.engineThreads?.[threadSlot(from, account)]?.threadId;
  const fromPath = from && thread && summarizesThread(from) && !hasImportedRecord(session);
  const record = available(to, target.account?.id);
  const sameTarget = from === to && account === target.account?.id;
  if (fromPath && (sameTarget ? record : available(from, account))) return { thread, record };
  if (record) return { record };
  const source = fromPath && supports(from) ? from : undefined;
  const destination = supports(to) ? to : undefined;
  if (!source && !destination) {
    const names = ENGINE_LABELS[to];
    return { record, error: new WireError(wire('wireWork.restart.summaryUnsupported', { names }), `요약을 지원하지 않는 엔진(${names})입니다. 요약을 지원하는 엔진으로 이 대화의 엔진을 바꾸거나 새 대화를 열어 주세요.`) };
  }
  const names = [...new Set([source, destination].filter((engine): engine is EngineId => Boolean(engine)))].map(engine => originLabel(engine, 'ko')).join(', ');
  return { record, error: new WireError(wire('wireWork.restart.summaryUnavailable', { names }), `지금 요약을 만들 수 있는 엔진이 없습니다(${names}). 엔진의 로그인과 사용 한도를 확인한 뒤 다시 시도해 주세요.`) };
}

/** Record omitted import counts in handoff history only when present. */
export function withImportedSkipped(handoff: Handoff | undefined, importedSkipped?: number): Handoff | undefined {
  return handoff && importedSkipped ? { ...handoff, importedSkipped } : handoff;
}

/** Latest completed restart and its index in prior, if any. */
export function restartPointOf(compactions: Compaction[] | undefined, prior: Turn[]): { record: Compaction; index: number } | undefined {
  let found: { record: Compaction; index: number } | undefined;
  for (const record of compactions ?? []) {
    if (!record.restart || record.status !== 'completed' || !record.summary?.trim() || !record.afterTurnId) continue;
    const index = prior.findIndex(turn => turn.id === record.afterTurnId);
    if (index >= 0 && (!found || index >= found.index)) found = { record, index };
  }
  return found;
}

/** Choose a summary to replace earlier turns omitted for length. */
export function summarySourceOf(compactions: Compaction[] | undefined, handed: Turn[]): HandoffSummarySource | undefined {
  // Use the latest completed compaction among handoff turns to cover omitted history.
  const candidates = compactions?.filter((item): item is Compaction & { summary: string; afterTurnId: string } =>
    item.status === 'completed' && Boolean(item.summary?.trim()) && Boolean(item.afterTurnId));
  if (!candidates?.length) return;
  // Index the first occurrence of each ID only for many usable summaries.
  const positions = new Map<string, number>();
  if (candidates.length > 3) {
    for (let i = handed.length - 1; i >= 0; i--) positions.set(handed[i].id, i);
  }
  let source: HandoffSummarySource | undefined;
  // Select handoff summaries by the same rule, using the last turn covered.
  for (const item of candidates) {
    const id = item.coversTurnId ?? item.afterTurnId;
    const afterIndex = positions.size ? positions.get(id) ?? -1 : handed.findIndex(turn => turn.id === id);
    if (afterIndex < 0 || (source && afterIndex < source.afterIndex)) continue;
    source = { compactionId: item.id, engine: item.engine, afterIndex, text: item.summary,
      ...(item.kind ? { kind: item.kind } : {}), ...(item.skippedTurns ? { skipped: item.skippedTurns } : {}) };
  }
  return source;
}

const SUMMARY_TEXT_LIMIT = 60_000;
const SUMMARY_CUT_NOTE = '\n…(요약이 길어 6만 자까지만 남겼어)';

/** Cleaned regular summary result. summary is empty for blank input. Include summaryTail only on truncation. */
export function cleanSummary(raw: string): Pick<Compaction, 'summary' | 'summaryTail'> {
  // Strip model-appended follow-up suggestions and result report blocks.
  const text = redactProviderKeys(splitReply(raw).body.trim());
  if (text.length <= SUMMARY_TEXT_LIMIT) return { summary: text };
  return { summary: `${text.slice(0, SUMMARY_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}${SUMMARY_CUT_NOTE}`, summaryTail: { chars: SUMMARY_CUT_NOTE.length, i18n: wire('wireEngine.compaction.summaryTruncated') } };
}

/** Error for completion without summary text. known carries engine-reported usage and cost. */
export function emptySummaryError(engine: EngineId, known: object): Error {
  const label = ENGINE_LABELS[engine];
  return Object.assign(new WireError(wire('wireEngine.compaction.summaryEmpty', { engine: label }), `${withJosa(label, '이/가')} 요약 글 없이 끝났습니다.`), known);
}

/** Cancellation error when a stop signal precedes the result. */
export function stoppedSummaryError(known: object): Error {
  return Object.assign(new WireError(wire('wireEngine.compaction.summaryStopped'), '중지했습니다.'), { name: 'AbortError' }, known);
}

/** Failure text and key for storage. Apply identical masking and a 4,000-character cap to string arguments while preserving numbers. */
export function failedFields(text: string, error: unknown): Pick<Compaction, 'error' | 'errorI18n'> {
  const fields: Pick<Compaction, 'error' | 'errorI18n'> = { error: redactProviderKeys(text).slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') };
  const i18n = wireOf(error);
  if (!i18n) return fields;
  const args = i18n.args && Object.fromEntries(Object.entries(i18n.args).map(([name, value]) => [name, typeof value === 'string' ? redactProviderKeys(value).slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') : value]));
  return { ...fields, errorI18n: args ? { key: i18n.key, args } : { key: i18n.key } };
}

/**
 * Return a new queue with the AI's next instruction after successful restart or failed automatic restart. Remove old entries with the same ID.
 * Append behind queued user messages. Hold new work and user-requested handoffs when user messages precede them.
 */
export function queueRestartNext(queue: QueuedRequest[], owner: Pick<Turn, 'sentFrom' | 'noParentReport' | 'execution' | 'restartAsk'> | undefined,
  id: string, text: string, continuation: string): QueuedRequest[] {
  const rest = queue.filter(item => item.id !== id);
  let heldReason: string | undefined;
  // Behind queued user text, AI instructions wait at the end without being paused.
  let userFirst = rest.some(item => restartUserInput(item));
  const kind = owner?.restartAsk?.kind;
  if (userFirst && (kind === 'new_work' || kind === 'user_asked')) {
    heldReason = '사용자 글이 먼저 와서 멈춰 두었어';
    userFirst = false;
  }
  const item: QueuedRequest = { id, text, createdAt: new Date().toISOString(), state: heldReason ? 'held' : 'pending',
    ...(heldReason ? { heldReason, heldReasonI18n: wire('wireWork.held.userFirst') } : {}), continuation,
    // AI follow-up instructions inherit the turn's source.
    ...(owner?.sentFrom ? { sentFrom: structuredClone(owner.sentFrom) } : {}),
    ...(owner?.noParentReport ? { noParentReport: true as const } : {}),
    // Follow-ups for a turn-specific execution target retain that target over the session default engine.
    ...(owner?.execution?.requestScoped ? { execution: { engine: owner.execution.engine, model: owner.execution.model,
      ...(owner.execution.account ? { account: owner.execution.account.id } : {}), ...(owner.execution.effort ? { effort: owner.execution.effort } : {}) } } : {}) };
  return heldReason || userFirst ? [...rest, item] : [item, ...rest];
}

/** Combine applicable long-session and result-only guidance in the prefix for turns receiving restart tools. Omit if neither applies. */
export function restartLines(language: InstructionLanguage, flags: { long: boolean; deliveryOnly: boolean }): string | undefined {
  const lines = [
    flags.long ? engineText(ENGINE_TEXT.restartLongLine, language) : undefined,
    flags.deliveryOnly ? DELIVERY_ONLY_LINE[language] : undefined,
  ].filter(Boolean);
  return lines.length ? lines.join('\n\n') : undefined;
}
