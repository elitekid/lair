// Pure conversation reply language lookup extracted from service.ts.
import type { Session } from '../shared/contracts';
import type { EngineLanguage } from '../shared/engine-text';

/** Last reply language applied in this conversation, including requests copied into a branch, or undefined if none. */
export function previousAnswerLanguage(session: Session): EngineLanguage | undefined {
  for (let index = session.turns.length - 1; index >= 0; index--) {
    const applied = session.turns[index].answerLanguage;
    if (applied) return applied.code;
  }
  return undefined;
}
