// Choose conversation language by audience.
// text covers human-readable UI, cards, activity, notifications, saved display text, titles, exports, sharing and imports.
// engine covers model-facing app instructions, tool descriptions, schemas and results, worker instructions, summary prompts, refusals and context headers. It defaults to English regardless of UI language.
// Session.instructionLanguage stores only the conversation's text language.
// To revert, put screen in the app data directory's instruction-language file so engine follows text. Restart the app because it reads this once at startup.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '../shared/contracts';
import { answerLanguageLine, storedInstructionLanguage, type AppliedAnswerLanguage, type InstructionLanguage } from '../shared/engine-text';

export type LanguageSession = Pick<Session, 'instructionLanguage'> | undefined;

export interface ConversationLanguages {
  textLanguageOf: (session: LanguageSession) => InstructionLanguage;
  engineLanguageOf: (session: LanguageSession) => InstructionLanguage;
  /** Both language fields for EngineInput, WorkerInput and SummarizeInput. */
  ofRun: (session: LanguageSession) => { instructionLanguage: InstructionLanguage; textLanguage: InstructionLanguage };
  /** Reply language line for workers. For direct delegation without a parent turn, infer it from the task text. */
  workerAnswerLine: (calling: { answerLanguage?: AppliedAnswerLanguage } | undefined, session: Session, task: string, earlierId?: string) => string | undefined;
}

export interface ConversationLanguageHost {
  /** Use the new conversation language (current UI language) when there is no conversation. */
  screen: () => InstructionLanguage;
  /** App data directory. */
  directory: () => string;
  /** Effective reply language for a single user message. */
  answerFor: (session: Session, text: string) => AppliedAnswerLanguage;
}

function followsScreenMarker(directory: string): boolean {
  try { return readFileSync(join(directory, 'instruction-language'), 'utf8').trim() === 'screen'; } catch { return false; }
}

export function conversationLanguages(host: ConversationLanguageHost): ConversationLanguages {
  let followsScreen: boolean | undefined;
  const textLanguageOf = (session: LanguageSession): InstructionLanguage => session ? storedInstructionLanguage(session.instructionLanguage) : host.screen();
  const engineLanguageOf = (session: LanguageSession): InstructionLanguage => (followsScreen ??= followsScreenMarker(host.directory())) ? textLanguageOf(session) : 'en';
  const ofRun = (session: LanguageSession) => ({ instructionLanguage: engineLanguageOf(session), textLanguage: textLanguageOf(session) });
  const workerAnswerLine: ConversationLanguages['workerAnswerLine'] = (current, session, task, earlierId) => {
    // Retries inherit the reply language of the turn that invoked the original delegation (retryOf), falling back to the instruction text.
    const earlier = current || !earlierId ? undefined : session.delegations?.find(item => item.id === earlierId);
    const first = earlier?.retryOf ? session.delegations?.find(item => item.id === earlier.retryOf) ?? earlier : earlier;
    const asked = first ? session.turns.find(turn => turn.id === first.turnId)?.answerLanguage : undefined;
    const applied = current ? current.answerLanguage : asked ?? host.answerFor(session, task);
    return applied ? answerLanguageLine({ ...applied, changedFrom: undefined }, engineLanguageOf(session)) : undefined;
  };
  return { textLanguageOf, engineLanguageOf, ofRun, workerAnswerLine };
}
