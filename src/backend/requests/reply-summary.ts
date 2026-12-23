// Summarize sessions and replies with the session's engine and account, without tools, MCP or shared memory.
// Save only reply and selection summaries. Retry once if length or format validation fails.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { splitProgress, turnDisplay } from '../../logic/narration';
import type { EngineId, ProviderConfig, Session, Turn, TurnStatus } from '../../shared/contracts';
import type { InstructionLanguage } from '../../shared/engine-text';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';
import { REPLY_SUMMARY_LIMITS, type ReplySummaryErrorCode, type ReplySummaryItem, type ReplySummaryResult, type ReplySummaryScope } from '../../shared/requests/reply-summary';
import type { AccountRef, SummarizeInput, SummarizeResult } from '../engine-contract';
import { engineGateError } from '../engine-blocked';
import type { ReplySummaryTables } from '../store-reply-summaries';
import { conversationPrompt, conversationSource, formatConversation } from './conversation-summary';
import type { AppRequestHandlers } from './types';

/** Empty summary directory under app data. Avoid the session folder so project AGENTS.md and CLAUDE.md stay unread. */
const SUMMARY_CWD = 'reply-summary-cwd';
const { selectionMin: SELECTION_MIN, selectionMax: SELECTION_MAX, replyMin: REPLY_MIN, replyMax: REPLY_MAX } = REPLY_SUMMARY_LIMITS;
const QUOTE_CHARS = 80;
/** Match the engine timeout (5 minutes for Claude). */
const CALL_TIMEOUT_MS = 5 * 60_000;
/** Turn states in active use. */
const GROWING: ReadonlySet<TurnStatus> = new Set<TurnStatus>(['running', 'waiting-approval', 'stopping']);
/** Lightweight model patterns in priority order. Exclude 'fast' because it can denote an expensive variant. */
const LIGHT_PATTERNS = ['haiku', 'luna', 'mini', 'flash-lite', 'lite', 'flash', 'small', 'terra'];

/** Only the storage methods used here. */
export type ReplySummaryStorage = Pick<ReplySummaryTables, 'turns' | 'items' | 'find' | 'save' | 'remove' | 'models' | 'setModels'>;

export interface ReplySummaryDeps {
  /** In-memory session by ID or undefined. */
  session(sessionId: string): Session | undefined;
  /** Reply summary storage and per-engine model settings. */
  storage: ReplySummaryStorage;
  /** App data directory containing the summary working directory. */
  directory(): string;
  /** Validate targets as for sending. Removed logins are unavailable. */
  targetOf(session: Session): { engine: EngineId; account?: { provider?: Pick<ProviderConfig, 'kind'> }; problem?: string; problemI18n?: WireText } | undefined;
  filledCopies(session: Session, turns: readonly Turn[]): Turn[];
  /** Engine summary call or undefined if absent or capabilities.summary is false. */
  summarizer(engine: EngineId): ((input: SummarizeInput) => Promise<SummarizeResult>) | undefined;
  /** Model IDs advertised for the session account or default account, or undefined if unreported. */
  accountModels(engine: EngineId, account: string | undefined): readonly string[] | undefined;
  /** Engine default model. */
  defaultModel(engine: EngineId): string;
  /** Resolve the runtime by session account ID. Throw if unavailable without switching accounts. */
  accountRef(account: string | undefined): AccountRef | undefined;
  /** Language for user-facing text in this session. */
  textLanguageOf(session: Session): InstructionLanguage;
  /** Instruction language for this session. */
  engineLanguageOf(session: Session): InstructionLanguage;
}

/** Summary failure with a UI-readable ReplySummaryErrorCode and a wire message key. */
function failure(code: ReplySummaryErrorCode, reason?: string): WireError {
  switch (code) {
    case 'reply-growing': return new WireError(wire('wireEngine.replySummary.growing'), '이 답은 아직 쓰이는 중이라 요약할 수 없어.', code);
    case 'too-short': return new WireError(wire('wireEngine.replySummary.tooShort'), '요약할 글이 너무 짧아.', code);
    case 'too-long': return new WireError(wire('wireEngine.replySummary.tooLong'), '요약할 글이 너무 길어.', code);
    case 'unsupported-engine': return new WireError(wire('wireEngine.replySummary.unsupportedEngine'), '이 대화의 엔진은 답 요약을 지원하지 않아.', code);
    case 'no-reply': return new WireError(wire('wireEngine.replySummary.noReply'), '요약할 답을 찾지 못했어.', code);
    default: return new WireError(wire('wireEngine.replySummary.failed', { reason: reason ?? '' }), '답 요약에 실패했어.', code);
  }
}

/** Match lightweight model names case-insensitively. Match 'mini' as a whole word to exclude gemini. */
function matchesPattern(id: string, pattern: string): boolean {
  const lower = id.toLowerCase();
  return pattern === 'mini' ? /(?:^|[^a-z])mini(?:[^a-z]|$)/.test(lower) : lower.includes(pattern);
}

/** Pick the first match in pattern order or the engine default. Skip names containing 'fast'. */
function lightestModel(ids: readonly string[] | undefined, fallback: string): string {
  const candidates = (ids ?? []).filter(id => !id.toLowerCase().includes('fast'));
  for (const pattern of LIGHT_PATTERNS) {
    const found = candidates.find(id => matchesPattern(id, pattern));
    if (found) return found;
  }
  return fallback;
}

/** Choose the model instruction language from the writing system in the first 4000 characters. */
function languageRule(text: string): string {
  // This choice affects model instructions only, independent of user-facing wording.
  const sample = text.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '');
  const letters = sample.match(/\p{L}/gu)?.length ?? 0;
  if (letters === 0) return '- Write the bullets in the same language as the text.';
  const count = (pattern: RegExp): number => sample.match(pattern)?.length ?? 0;
  if (count(/[぀-ヿ]/gu) / letters >= 0.05) return '- Write every bullet in Japanese.';
  if (count(/[가-힣]/gu) / letters >= 0.2) return '- Write every bullet in Korean.';
  if (count(/[㐀-鿿]/gu) / letters >= 0.3) return '- Write every bullet in Chinese.';
  return '- Write the bullets in the same language as the text.';
}

/** Ask the model for only a short list in the source language. */
function summaryPrompt(text: string): string {
  return [
    'Summarize the text between the <<<TEXT and TEXT>>> markers in 1 to 5 short bullet points. Use less than half the original length.',
    languageRule(text),
    '- Start every line with "- ". Output only the list: no heading, no closing remark.',
    '- Group repetitive lists. Keep only essential names, paths, commands, numbers and units. Copy those you keep exactly.',
    '- Never flip the meaning of a negation (for example "did not", "no", "could not").',
    '- Do not add anything that is not in the text.',
    '',
    '<<<TEXT',
    text,
    'TEXT>>>',
  ].join('\n');
}

/** Trim whitespace and enclosing code fences from the model response. */
function cleanReply(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^(?:```|~~~)[^\n]*\n([\s\S]*?)\n?(?:```|~~~)$/.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

export function createReplySummaryRequests(deps: ReplySummaryDeps) {
  /** Concurrent calls with the same key share one in-flight summary and result. */
  const inFlight = new Map<string, Promise<{ item: ReplySummaryItem; saved: boolean }>>();
  /** Create the summary directory once. Clear the promise on failure so the next call can retry. */
  let cwdReady: Promise<string> | undefined;
  function summaryCwd(): Promise<string> {
    if (!cwdReady) {
      const path = join(deps.directory(), SUMMARY_CWD);
      cwdReady = mkdir(path, { recursive: true, mode: 0o700 }).then(() => path, (error: unknown) => { cwdReady = undefined; throw error; });
    }
    return cwdReady;
  }

  /** Strip any remaining progress markers and use only the final reply body. */
  function replyBody(turn: Turn): string {
    return splitProgress(turnDisplay(turn, false).body, false).body.trim();
  }

  function resolveTurn(session: Session, givenTurnId: string | undefined, scope: ReplySummaryScope): { turnId: string; body: string } {
    if (givenTurnId !== undefined) {
      const turn = session.turns.find(item => item.id === givenTurnId);
      if (!turn) throw failure('no-reply');
      if (GROWING.has(turn.status)) throw failure('reply-growing');
      return { turnId: turn.id, body: scope === 'selection' ? '' : replyBody(turn) };
    }
    // If the turn is omitted, even selection summaries use the last completed turn with text.
    for (let index = session.turns.length - 1; index >= 0; index -= 1) {
      const turn = session.turns[index];
      if (GROWING.has(turn.status)) continue;
      const body = replyBody(turn);
      if (body) return { turnId: turn.id, body };
    }
    throw failure('no-reply');
  }

  /** Use supplied text for selection and the stored turn body for reply. */
  function targetOf(body: string, scope: ReplySummaryScope, given: string | undefined): { text: string; quote?: string } {
    if (scope === 'selection') {
      const text = (given ?? '').trim();
      if (text.length < SELECTION_MIN) throw failure('too-short');
      if (text.length > SELECTION_MAX) throw failure('too-long');
      return { text, quote: text.slice(0, QUOTE_CHARS).replace(/[\uD800-\uDBFF]$/, '') };
    }
    if (body.length < REPLY_MIN) throw failure(body ? 'too-short' : 'no-reply');
    return { text: body.length > REPLY_MAX ? body.slice(0, REPLY_MAX).replace(/[\uD800-\uDBFF]$/, '') : body };
  }

  async function generate(session: Session, prompt: string, accept: (raw: string) => string | undefined) {
    const target = deps.targetOf(session);
    if (target?.problemI18n) throw new WireError(target.problemI18n, target.problem);
    if (target?.problem) throw failure('unsupported-engine');
    const gate = target && engineGateError(target.engine, target.account?.provider);
    if (gate) throw gate;
    const engine = target?.engine;
    const account = session.account;
    const call = engine ? deps.summarizer(engine) : undefined;
    if (!engine || !call) throw failure('unsupported-engine');
    try {
      const configured = deps.storage.models()[engine];
      const model = configured || lightestModel(deps.accountModels(engine, account), deps.defaultModel(engine));
      const engineAccount = account ? deps.accountRef(account) : undefined;
      const instructionLanguage = deps.engineLanguageOf(session);
      const textLanguage = deps.textLanguageOf(session);
      const projectPath = await summaryCwd();
      const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
      for (let attempt = 0; attempt < 2; attempt++) {
        const live = deps.session(session.id);
        const current = live && deps.targetOf(live);
        if (!live || current?.engine !== engine || current.problem || live.account !== account) throw failure('unsupported-engine');
        const result = await call({ projectPath, model, signal,
          prompt: attempt ? 'The previous summary was invalid. Follow the exact format and use much shorter phrases.\n' + prompt : prompt,
          userMcp: false, appActions: false, commonMemory: false, minimal: true, web: { off: true },
          account: engineAccount, instructionLanguage, textLanguage });
        const text = accept(cleanReply(result.text));
        if (text) return { text, engine, model };
      }
      throw failure('failed');
    } catch (error) {
      if (error instanceof WireError && error.code !== undefined) throw error;
      throw failure('failed', (error instanceof Error ? error.message : String(error)).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''));
    }
  }

  /** Save only reply summaries on the turn. */
  async function summarize(session: Session, turnId: string, scope: ReplySummaryScope, target: { text: string; quote?: string }, hash: string): Promise<{ item: ReplySummaryItem; saved: boolean }> {
    const { text, engine, model } = await generate(session, summaryPrompt(target.text), value => value.length < target.text.length ? value : undefined);
    const draft: ReplySummaryItem = { id: randomUUID(), sessionId: session.id, turnId, scope, ...(target.quote !== undefined ? { quote: target.quote } : {}),
      text, engine, model, createdAt: new Date().toISOString() };
    // On save failure, return the summary with saved false without calling the model again.
    // Skip saving if the session or turn disappeared during generation. Storage also rejects orphan rows when the session is missing.
    const live = deps.session(session.id);
    if (!live || !live.turns.some(turn => turn.id === turnId)) return { item: draft, saved: false };
    try { return { item: deps.storage.save(draft, hash), saved: true }; } catch { return { item: draft, saved: false }; }
  }

  const conversations = new Map<string, Promise<{ text: string }>>();
  return {
    async conversation(sessionId: string): Promise<{ text: string }> {
      const session = deps.session(sessionId);
      if (!session) throw failure('no-reply');
      const source = conversationSource(session, deps.filledCopies);
      if (!source) throw failure('too-short');
      const language = deps.textLanguageOf(session);
      const key = JSON.stringify([sessionId, session.engine, session.account, language, source.limit, source.data]);
      let running = conversations.get(key);
      if (!running) {
        const prompt = conversationPrompt(source.data, language, source.limit);
        running = generate(session, prompt, raw => formatConversation(raw, language, source.limit))
          .then(({ text }) => ({ text })).finally(() => { conversations.delete(key); });
        conversations.set(key, running);
      }
      return running;
    },

    /** Turns with saved summaries and their count. */
    list(sessionId: string): ReplySummaryResult { return { turns: deps.storage.turns(sessionId) }; },

    /** Saved summaries for one turn, reply first and then selections newest first. */
    get(sessionId: string, turnId: string): ReplySummaryResult { return { items: deps.storage.items(sessionId, turnId) }; },

    /** Generate a summary. Reuse a saved match without calling the model unless refresh is requested. */
    async run(sessionId: string, givenTurnId: string | undefined, scope: ReplySummaryScope, text: string | undefined, refresh: boolean): Promise<ReplySummaryResult> {
      const session = deps.session(sessionId);
      if (!session) throw failure('no-reply');
      const { turnId, body } = resolveTurn(session, givenTurnId, scope);
      const target = targetOf(body, scope, text);
      const hash = createHash('sha256').update(target.text).digest('hex');
      if (!refresh) {
        const stored = deps.storage.find(sessionId, turnId, scope, hash);
        if (stored && stored.text.length < target.text.length) return { item: stored, cached: true, saved: true };
      }
      const key = [sessionId, session.engine, session.account, turnId, scope, hash].join('\u0001');
      let running = inFlight.get(key);
      if (!running) {
        running = summarize(session, turnId, scope, target, hash).finally(() => { inFlight.delete(key); });
        inFlight.set(key, running);
      }
      return { ...(await running), cached: false };
    },

    /** Delete one summary. */
    remove(sessionId: string, turnId: string, id: string): ReplySummaryResult { deps.storage.remove(sessionId, turnId, id); return { ok: true }; },

    /** Per-engine summary model settings. */
    settings(): ReplySummaryResult { return { models: deps.storage.models() }; },

    /** Replace all per-engine summary model settings. */
    setSettings(models: Partial<Record<string, string>>): ReplySummaryResult {
      deps.storage.setModels(Object.fromEntries(Object.entries(models).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')));
      return { models: deps.storage.models() };
    },
  };
}

export type ReplySummaryRequests = ReturnType<typeof createReplySummaryRequests>;

/** App request kinds matching the keys of replySummaryHandlers. */
export type ReplySummaryKind = 'conversation-summary-run' | 'reply-summary-list' | 'reply-summary-get' | 'reply-summary-run' | 'reply-summary-delete' | 'reply-summary-settings' | 'reply-summary-settings-set';

export function replySummaryHandlers(a: ReplySummaryRequests): AppRequestHandlers<ReplySummaryKind> {
  return {
    'conversation-summary-run': request => a.conversation(request.sessionId),
    'reply-summary-list': request => a.list(request.sessionId),
    'reply-summary-get': request => a.get(request.sessionId, request.turnId),
    'reply-summary-run': request => a.run(request.sessionId, request.turnId, request.scope ?? 'reply', request.text, request.refresh === true),
    'reply-summary-delete': request => a.remove(request.sessionId, request.turnId, request.id),
    'reply-summary-settings': () => a.settings(),
    'reply-summary-settings-set': request => a.setSettings(request.models),
  };
}
