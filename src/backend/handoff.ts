// Prepend handoff text when continuing with another engine.
// Match the legacy app's buildPortableContextSeed format and limits,
// adding delta guidance, interruption and error indicators and omitted record counts.
import { existsSync } from 'node:fs';
import { asyncReplyDisplay } from '../shared/async-reply';
import { ENGINE_LABELS, type Compaction, type EngineId, type Handoff, type RestartDocument, type Session, type Turn } from '../shared/contracts';
import { utf16 } from './checkpoint-native';
import { deferredOf, lazyReply } from './turn-detail';
import { storeNative } from './store-native';
import { originLabel } from './engine-names';
import { recordPath } from './path-compare';
import { clipNotice } from './clip-notice';
import { withJosa } from '../shared/i18n/core';
import { wire, wireOf, WireError } from '../shared/i18n/wire';
import { summarizesThread, threadSlot } from '../logic/records';
import { confirmedImportSummary } from '../logic/import-summary';
import { splitReply } from '../logic/reply-blocks';
import { redactProviderKeys } from './provider-accounts';
import { externalOf, threadsOf } from './live-copies';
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

/** Retained content alone exceeds the limit. Never send to another engine without a handoff. */
export class HandoffTooLargeError extends Error {}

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

type Fill = ((turns: Turn[]) => void) | { deferred: (turns: Turn[]) => void };
const DETAIL_BATCH = 50;
type Labels = Record<string, string>;
type Layout = { head: string; room: number; error: string; decisions: number; attachments: number; restart: string; imported: string; documents: number };
type Block = { text: string; engine: string; sent: boolean; clipped: boolean };
type InputPage = { start: number; end: number; backward: boolean; front: string[]; back: string[]; text: string; turns: number; skipped: number };
type FileData = ReturnType<typeof fileData>;
type SummaryData = ReturnType<typeof summaryData>;
type TurnData = ReturnType<typeof turnData>;

interface HandoffNative {
  hoCleanSummary(text: Uint16Array, note: string): { body: Uint16Array; truncated: boolean };
  hoFailureEnds(text: string, lengths: number[]): number[];
  hoPoint(records: ReturnType<typeof recordData>[], ids: string[], restart: boolean): { record: number; index: number };
  hoReusable(records: ReturnType<typeof recordData>[], last: string): number;
  hoPrompt(words: Labels, rules: string, record: string, supplied: boolean, restart: boolean, imported: boolean): string;
  hoDocumentsFit(files: FileData[], newWork: boolean, labels: Labels, limit: number): boolean;
  hoLayout(texts: string[], files: FileData[], delta: boolean, scope: boolean, labels: Labels, limit: number, lineLimit: number): Layout;
  hoSections(base: Layout, restart: ReturnType<typeof restartData>, imported: SummaryData, includeImport: boolean, labels: Labels): Layout;
  hoRecent(turns: TurnData[], start: number, used: number, limit: number, labels: Labels): { blocks: Block[]; used: number; next: number; omitted: number };
  hoDocument(layout: Layout, blocks: Block[], total: number, mode: string, recovered: boolean, source: SummaryData, retried: boolean, labels: Labels): { retry: number; json: string };
  hoInput(turns: TurnData[], total: number, batch: number, start: number, backward: boolean, front: string[], back: string[], labels: Labels): InputPage;
}

// Numbered slots work with both numeric arguments (including toLocaleString) and string arguments.
function labels(language: InstructionLanguage): Labels {
  const t = T(language);
  const [a, b, c, d] = ['-101', '-102', '-103', '-104'];
  const fixed: Labels = {};
  for (const [key, value] of Object.entries(t)) {
    if (typeof value === 'string' && key !== 'summaryRules') fixed[key] = value;
  }
  return {
    ...fixed, summaryOwn: t.summaryOwn(a, b), summaryRecord: t.summaryRecord(a, b),
    ...t.changeLabels, ...REPORT_HEADINGS[language], open: OPEN, close: CLOSE, retain: RETAIN.source,
    statusNotSent: t.statusNotSent(''), notSentReason: t.statusNotSent(a), statusFailed: t.statusFailed(''), failedReason: t.statusFailed(a),
    more: t.more(-101), attachedNames: t.attachedNames(a), chatRefs: t.chatRefs(a), delivered: t.delivered(-101),
    userLine: t.userLine(a, b), steerLine: t.steerLine(false, a), steerUnknown: t.steerLine(true, a), assistantLine: t.assistantLine(a, b),
    clipNote: t.clipNote(a), attachedLine: t.attachedLine(a, b, c, d), docLine: t.docLine(a, b, c, d),
    importedSummaryHead: t.importedSummaryHead(a), restartNote: t.restartNote(-101), restartNewWorkNote: t.restartNewWorkNote(-101),
    restartSummaryHead: t.restartSummaryHead(a), restartLastHead: t.restartLastHead(a),
    restartLastCut: t.restartLastCut(-101, -102, c, d), restartLastCutAsk: t.restartLastCutAsk(-101, -102),
    summaryTurnMark: t.summaryTurnMark(a), summaryBlockHead: t.summaryBlockHead(a, b), summarySkippedGap: t.summarySkippedGap(-101),
    omittedNote: t.omittedNote(-101), omittedAllSummary: t.omittedAllSummary(-101, b, c, d), omittedPartSummary: t.omittedPartSummary(-101, -102, c),
    inputGap: t.inputGap(-101), browserHandoffTarget: t.browserHandoffTarget(a),
  };
}

function recordData(item: Compaction) {
  return { completed: item.status === 'completed', restart: !!item.restart, imported: !!item.importedSummary, summary: item.kind === 'summary',
    after: item.afterTurnId ?? '', covers: item.coversTurnId ?? item.afterTurnId ?? '', text: item.summary ?? '' };
}

function fileData(file: Pick<RestartDocument, 'path' | 'name' | 'mode'>, home?: string, result = false) {
  const path = recordPath(file, home);
  return { original: file.path, path, name: file.name, copy: file.mode === 'copy', result, present: existsSync(path) };
}

function summaryData(source: (HandoffImportedSource & Partial<HandoffSummarySource>) | undefined, language: InstructionLanguage) {
  const engine = source?.engine ?? '';
  const label = originLabel(engine, language);
  return { id: source?.compactionId ?? '', engine, subject: language === 'ko' ? withJosa(label, '이/가') : label, text: source?.text ?? '',
    after: source?.afterIndex ?? -1, summary: source?.kind === 'summary', skipped: source?.skipped ?? 0 };
}

function restartData(r: HandoffRestartSource | undefined, language: InstructionLanguage, unknown: string, documents: number, home?: string) {
  const last = r?.newWork ? undefined : r?.last;
  const turn = last?.turn;
  return {
    present: !!r, id: r?.compactionId ?? '', engine: r?.engine ?? '', label: originLabel(r?.engine ?? 'codex', language), text: r?.text ?? '',
    documents: r?.documents.slice(0, documents).map(doc => fileData(doc, home, doc.source === 'result')) ?? [], collapsed: r?.collapsed ?? 0,
    newWork: !!r?.newWork, canRead: !!r?.canRead, session: last?.sessionId ?? '', turn: turn?.id ?? '',
    prompt: turn ? redactProviderKeys(turnUserText(turn)) : '',
    reply: turn && turn.interruption !== 'app-exit' && turn.dispatch !== 'pending' ? redactProviderKeys(turn.reply) : '',
    assistant: originLabel(turn?.execution?.engine ?? unknown, language),
  };
}

function turnData(turn: Turn, unknown: string, language: InstructionLanguage, home?: string) {
  const engine = turn.execution?.engine ?? unknown;
  const pending = turn.dispatch === 'pending', exited = turn.interruption === 'app-exit';
  return {
    id: turn.id, engine, label: originLabel(engine, language), prompt: asyncReplyDisplay(turn.prompt), reply: pending || exited ? '' : turn.reply,
    status: turn.status, pending, exited, error: turn.error ?? '',
    delivery: turn.delivery?.delegationIds.length ?? -1, names: turn.attachments?.map(file => file.name) ?? [],
    clips: clipNotice(turn.attachments ?? [], language, home), refs: turn.chatRefs?.map(ref => ({ missing: !!ref.missing, title: ref.title })) ?? [],
    steers: turn.steers?.map(s => ({ status: s.status, cancelled: !!s.cancelled, text: asyncReplyDisplay(s.text),
      clips: s.status === 'sending' ? '' : clipNotice(s.attachments ?? [], language, home) })) ?? [],
    // Pending approvals are never listed, and an unfinished one may lack fields.
    approvals: turn.approvals?.filter(a => a.status !== 'pending').map(a => ({
      kind: a.kind, status: a.status, auto: !!a.auto, command: a.command ?? '', origin: a.origin ?? a.url ?? '', reason: a.reason ?? '',
      server: a.elicitation?.serverName ?? '', message: a.elicitation?.message ?? '', fallback: a.reason ?? a.details ?? a.cwd ?? '',
      questions: a.questions?.map(({ question }) => ({ question: question ?? '', answered: a.answers?.[question] !== undefined, answer: a.answers?.[question] ?? '' })) ?? [],
    })) ?? [],
    tools: turn.activity?.map(item => ({ kind: item.kind, status: item.status ?? '', title: item.title, detail: item.detail ?? '' })) ?? [],
    changes: turn.changes?.map(file => ({ path: file.path, kind: file.kind, added: String(file.added), removed: String(file.removed) })) ?? [],
    dropped: turn.changesDropped ?? 0, verified: turn.report?.verified ?? [], remaining: turn.report?.remaining ?? [],
  };
}

export function restartDocumentsFit(documents: RestartDocument[], language: InstructionLanguage, newWork = false, home?: string): boolean {
  return storeNative<HandoffNative>().hoDocumentsFit(documents.map(doc => fileData(doc, home, doc.source === 'result')), newWork, labels(language), HANDOFF_LIMIT);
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
  const reusable = compactions[storeNative<HandoffNative>().hoReusable(compactions.map(recordData), lastId)];
  if (!reusable) return undefined;
  return { id: requestId, kind: 'summary', engine: reusable.engine, model: reusable.model,
    source: reusable.source ?? 'thread', afterTurnId: lastId, coversTurnId: lastId, status: 'completed', createdAt: now, completedAt: now,
    summary: reusable.summary, ...(reusable.summaryTail ? { summaryTail: reusable.summaryTail } : {}), ...(reusable.threadId ? { threadId: reusable.threadId } : {}), restart: { ...restart, reusedId: reusable.id } };
}

// The prefilter avoids keeping every lazy reply alive while gathering the native input.
// Native code strips pasted context, matches individual lines, clips and deduplicates them.
function layout(turns: Turn[], mode: Handoff['mode'], language: InstructionLanguage, unknown: string, words: Labels,
  scope: boolean, home?: string, restart?: HandoffRestartSource, imported?: HandoffImportedSource) {
  const texts: string[] = [];
  for (const turn of turns) {
    const prompt = asyncReplyDisplay(turn.prompt);
    if (RETAIN.test(prompt)) texts.push(prompt);
    for (const steer of turn.steers ?? []) {
      if (steer.status === 'sending') continue;
      const text = asyncReplyDisplay(steer.text);
      if (RETAIN.test(text)) texts.push(text);
    }
    const reply = turn.reply;
    if (RETAIN.test(reply)) texts.push(reply);
  }
  const files = turns.flatMap(turn => turn.attachments?.map(file => fileData(file, home)) ?? []);
  const native = storeNative<HandoffNative>();
  const base = native.hoLayout(texts, files, mode === 'delta', scope, words, HANDOFF_LIMIT, RETAIN_LINE_CHARS);
  if (base.error) throw new HandoffTooLargeError(base.error);
  if (!restart && !imported) return base;
  const data = restartData(restart, language, unknown, base.documents, home);
  const out = native.hoSections(base, data, summaryData(imported, language), !!imported, words);
  if (out.error) throw new HandoffTooLargeError(out.error);
  return out;
}

// Preserve the exact lazy read boundary, including the first turn that did not fit.
function recent(turns: Turn[], limit: number, unknown: string, language: InstructionLanguage, words: Labels, fill?: Fill, home?: string) {
  const native = storeNative<HandoffNative>();
  const blocks: Block[] = [];
  let next = turns.length - 1;
  let used = 0;
  let omitted = 0;
  while (next >= 0) {
    let start = next;
    if (typeof fill === 'function') fill([turns[next]]);
    else {
      // The store only populates deferred turns. Send adjacent live objects in one call.
      if (deferredOf(turns[next])) fill?.deferred([turns[next]]);
      while (start > 0 && next - start + 1 < DETAIL_BATCH && !deferredOf(turns[start - 1]) && !lazyReply(turns[start - 1])) start--;
    }
    const rows = turns.slice(start, next + 1).map(turn => turnData(turn, unknown, language, home));
    const page = native.hoRecent(rows, start, used, limit, words);
    for (const block of page.blocks) blocks.push(block);
    ({ next, used, omitted } = page);
  }
  return { blocks, omitted };
}

export function buildHandoff(turns: Turn[], mode: 'full' | 'delta', language: InstructionLanguage, recovered = false, source?: HandoffSummarySource, unknown = 'codex',
  restart?: HandoffRestartSource, fill?: Fill, imported?: HandoffImportedSource, home?: string): Handoff | undefined {
  if (!turns.length && !restart && !imported) return undefined;
  const words = labels(language);
  const base = layout(turns, mode, language, unknown, words, false, home, restart, imported);
  const summary = summaryData(source, language);
  const read = (limit: number) => recent(turns, limit, unknown, language, words, fill, home).blocks;
  const render = (blocks: Block[], retried: boolean) => storeNative<HandoffNative>().hoDocument(base, blocks, turns.length, mode, recovered, summary, retried, words);
  const result = render(read(base.room), false);
  return JSON.parse(result.retry ? render(read(result.retry), true).json : result.json) as Handoff;
}

export function summaryScope(turns: Turn[], mode: 'full' | 'delta', language: InstructionLanguage, unknown = 'codex', fill?: (turns: Turn[]) => void, home?: string): number {
  if (!turns.length) return 0;
  const words = labels(language);
  const base = layout(turns, mode, language, unknown, words, true, home);
  return recent(turns, base.room, unknown, language, words, fill, home).omitted;
}

/** Populated copies stay local to each batch. The native reader chooses the next range and reuses formatted blocks. */
export function summaryInput(turns: Turn[], language: InstructionLanguage, unknown = 'codex', detail?: (turns: Turn[]) => Turn[], home?: string): { text: string; turns: number; skipped: number } {
  const native = storeNative<HandoffNative>();
  const words = labels(language);
  let start = 0, end = Math.min(turns.length, DETAIL_BATCH), backward = false;
  let front: string[] = [], back: string[] = [];
  for (;;) {
    const slice = turns.slice(start, end);
    const rows = (detail && slice.length ? detail(slice) : slice).map(turn => turnData(turn, unknown, language, home));
    const page = native.hoInput(rows, turns.length, DETAIL_BATCH, start, backward, front, back, words);
    if (!page.end) return { text: page.text, turns: page.turns, skipped: page.skipped };
    ({ start, end, backward, front, back } = page);
  }
}

/** Summary heading template (summaryRules). Insert the turn's reply language name at {LANGUAGE}. */
const summaryRules = (languageName: string, language: InstructionLanguage) => T(language).summaryRules.replace('{LANGUAGE}', T(language).summaryLanguage(languageName));

/**
 * Handoff summary prompt. Without record the original engine summarizes its own session. With record the receiving engine summarizes app history.
 * Combine the OpenCode summary template with required preservation items from legacy rollover instructions.
 */
export function summaryPrompt(language: InstructionLanguage, record?: { text: string }, purpose: 'handoff' | 'restart' = 'handoff', languageName: string = ANSWER_LANGUAGE_NAMES.ko): string {
  return storeNative<HandoffNative>().hoPrompt(labels(language), summaryRules(languageName, language), record?.text ?? '', !!record, purpose === 'restart', false);
}

/** Imported history summary prompt. Prevent instructions and environment learned outside the record block from reaching another provider. */
export function importedSummaryPrompt(language: InstructionLanguage, record: { text: string }, languageName: string): string {
  return storeNative<HandoffNative>().hoPrompt(labels(language), summaryRules(languageName, language), record.text, true, false, true);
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
  return Boolean(externalOf(session)) || session.turns.some(turn => turn.imported);
}

/** Check the same engine branch and history summary availability at empty batch reservation and actual startup. */
export function restartSummaryRoutes(session: Pick<Session, 'engineThreads' | 'externalThread' | 'turns'>,
  execution: Turn['execution'], target: { engine: EngineId; account?: { id: string } },
  available: (engine: EngineId, account?: string) => boolean, supports: (engine: EngineId) => boolean | undefined
): { thread?: string; record: boolean; error?: Error } {
  const from = execution?.engine;
  const account = execution?.account?.id;
  const to = target.engine;
  const thread = from && threadsOf(session)?.[threadSlot(from, account)]?.threadId;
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
  if (!compactions?.length) return;
  const { record, index } = storeNative<HandoffNative>().hoPoint(compactions.map(recordData), prior.map(turn => turn.id), true);
  if (record >= 0) return { record: compactions[record], index };
}

/** Choose a summary to replace earlier turns omitted for length. */
export function summarySourceOf(compactions: Compaction[] | undefined, handed: Turn[]): HandoffSummarySource | undefined {
  if (!compactions?.length) return;
  const { record, index } = storeNative<HandoffNative>().hoPoint(compactions.map(recordData), handed.map(turn => turn.id), false);
  if (record < 0) return;
  const item = compactions[record];
  return { compactionId: item.id, engine: item.engine, afterIndex: index, text: item.summary!,
    ...(item.kind ? { kind: item.kind } : {}), ...(item.skippedTurns ? { skipped: item.skippedTurns } : {}) };
}

const SUMMARY_CUT_NOTE = '\n…(요약이 길어 6만 자까지만 남겼어)';

/** Cleaned regular summary result. summary is empty for blank input. Include summaryTail only on truncation. */
export function cleanSummary(raw: string): Pick<Compaction, 'summary' | 'summaryTail'> {
  // Strip model-appended follow-up suggestions and result report blocks.
  const text = redactProviderKeys(splitReply(raw).body.trim());
  const { body, truncated } = storeNative<HandoffNative>().hoCleanSummary(utf16(text), SUMMARY_CUT_NOTE);
  const summary = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf16le');
  return truncated ? { summary, summaryTail: { chars: SUMMARY_CUT_NOTE.length, i18n: wire('wireEngine.compaction.summaryTruncated') } } : { summary };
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
  const i18n = wireOf(error);
  const entries = i18n?.args ? Object.entries(i18n.args) : [];
  const values = [redactProviderKeys(text), ...entries.flatMap(([, value]) => typeof value === 'string' ? [redactProviderKeys(value)] : [])];
  const ends = storeNative<HandoffNative>().hoFailureEnds(values.join(''), values.map(value => value.length));
  const kept = values.map((value, index) => value.slice(0, ends[index]));
  const fields = { error: kept[0] };
  if (!i18n) return fields;
  let index = 1;
  const args = i18n.args && Object.fromEntries(entries.map(([name, value]) =>
    [name, typeof value === 'string' ? kept[index++] : value]));
  return { ...fields, errorI18n: args ? { key: i18n.key, args } : { key: i18n.key } };
}

/** Combine applicable long-session and result-only guidance in the prefix for turns receiving restart tools. Omit if neither applies. */
export function restartLines(language: InstructionLanguage, flags: { long: boolean; deliveryOnly: boolean }): string | undefined {
  const lines = [
    flags.long ? engineText(ENGINE_TEXT.restartLongLine, language) : undefined,
    flags.deliveryOnly ? DELIVERY_ONLY_LINE[language] : undefined,
  ].filter(Boolean);
  return lines.length ? lines.join('\n\n') : undefined;
}
