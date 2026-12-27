// Prepare an editable retry draft in a new local conversation after a local model context overflow.
// Use injected callbacks without sending, changing state or invoking cloud summaries.
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import type { EngineAccount, Session, Turn } from '../../shared/contracts';
import type { LocalHandoffDraft } from '../../shared/requests/session-parent';
import { dropImported, RETAIN, RETAIN_LINE_CHARS, turnUserText } from '../handoff';
import { baseLoadTokens, engineCompactAt, localLimits, readCachedContext } from '../local-context';
import { grokModelId } from '../provider-accounts';

const TEXT = {
  head: { ko: /* i18n-keep: Draft text for the user input field */ '[이전 대화에서 이어 가는 지시]', en: '[Instructions carried over from the previous chat]' },
  dropped: {
    ko: (n: number) => /* i18n-keep: Draft text for the user input field */ `(Context 길이 때문에 지시 ${n}줄을 포함하지 못했습니다. 이전 대화에서 확인해 필요하면 직접 붙여 넣으세요.)`,
    en: (n: number) => `(${n} instruction line${n === 1 ? '' : 's'} could not fit in the context. Check the previous chat and paste them if needed.)`,
  },
  attach: { ko: /* i18n-keep: Draft text for the user input field */ '(이전 요청의 첨부는 옮기지 않았습니다. 필요하면 다시 붙이세요.)', en: '(Attachments of the previous request were not carried over. Attach them again if needed.)' },
  request: { ko: /* i18n-keep: Draft text for the user input field */ '[다시 보낼 요청]', en: '[Request to resend]' },
};

/** Estimate one token per two characters conservatively because Korean and code can approach one per character. */
const tokensOf = (text: string): number => Math.ceil(text.length / 2);

/** Reserve half the target's effective compaction headroom for the retry. Unknown context allows zero prior instruction tokens and opens only the failed request. */
export function handoffBudget(engine: string, context: number | undefined, userCompact?: number): number {
  if (!context) return 0;
  const limit = engineCompactAt(engine, context);
  const compact = userCompact ? Math.min(userCompact, limit) : limit;
  const base = baseLoadTokens(context);
  return Math.max(0, Math.min(Math.floor(context * 0.25), Math.floor((compact - base) / 2), context - localLimits(context).output - base));
}

/** Select decisions and prohibitions from prior user messages newest first within budget. Skip canceled instructions, engine replies and imports. Count oversized lines as omitted without splitting. */
function keptLines(turns: Turn[], budget: number): { lines: string[]; dropped: number } {
  const picked: string[] = [];
  let dropped = 0;
  let used = 0;
  const seen = new Set<string>();
  for (const turn of [...dropImported(turns).handed].reverse()) {
    const lines = turnUserText(turn).split('\n').map(line => line.trim()).filter(line => line && RETAIN.test(line));
    for (const line of lines.reverse()) {
      if (seen.has(line)) continue;
      seen.add(line);
      const cost = tokensOf(line);
      if (line.length > RETAIN_LINE_CHARS || used + cost > budget) { dropped += 1; continue; }
      picked.unshift(line);
      used += cost;
    }
  }
  return { lines: picked, dropped };
}

export interface LocalHandoffDeps {
  session(id: string): Session | undefined;
  account(id: string): EngineAccount | undefined;
  textLanguageOf(session: Session): InstructionLanguage;
  /** Resolve the token threshold in conversation, project and global order. Return undefined for the engine default. */
  autoCompact(session: Session): number | undefined;
}

export async function localHandoffDraft(sessionId: string, turnId: string, deps: LocalHandoffDeps): Promise<LocalHandoffDraft> {
  const session = deps.session(sessionId);
  const index = session ? session.turns.findIndex(turn => turn.id === turnId) : -1;
  const turn = session && index >= 0 ? session.turns[index] : undefined;
  if (!session || !turn) return { ok: false, reason: 'turn-missing' };
  if (turn.failureCause !== 'local-input' || index !== session.turns.length - 1) return { ok: false, reason: 'not-local-input' };
  const account = turn.execution?.account ? deps.account(turn.execution.account.id) : undefined;
  const link = account?.provider;
  const picked = turn.execution?.model;
  // Map the recorded model (hashed ID for Grok) back to its saved connection name. A missing entry means the target is gone.
  const model = picked ? link?.models.find(name => name === picked || grokModelId(name) === picked) : undefined;
  if (!account || !link || link.kind !== 'local' || !link.baseUrl || !model) return { ok: false, reason: 'target-missing' };
  const context = await readCachedContext(link.baseUrl, model);
  const { lines, dropped } = context ? keptLines(session.turns.slice(0, index), handoffBudget(turn.execution!.engine, context, deps.autoCompact(session))) : { lines: [], dropped: 0 };
  const language = deps.textLanguageOf(session);
  const request = turnUserText(turn);
  const attach = turn.attachments?.length ? [engineText(TEXT.attach, language)] : [];
  const parts = lines.length || dropped
    ? [engineText(TEXT.head, language), ...lines.map(line => `- ${line}`), ...(dropped ? [engineText(TEXT.dropped, language)(dropped)] : []), '', engineText(TEXT.request, language), request, ...attach]
    : [request, ...attach];
  return { ok: true, text: parts.join('\n'), dropped, engine: turn.execution!.engine, accountId: account.id, model };
}
