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

/** Reply language of the most recently updated conversation that has one. Turns of older conversations are not read once one is found. */
export function latestAnswerLanguage(sessions: Iterable<Session>): EngineLanguage | undefined {
  const list = [...sessions];
  let newest: Session | undefined;
  for (const session of list) if (!newest || session.updatedAt >= newest.updatedAt) newest = session;
  const code = newest && previousAnswerLanguage(newest);
  if (code) return code;
  // Later entries win ties, as in the pass above.
  list.reverse().sort((a, b) => a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);
  for (const session of list) {
    const found = previousAnswerLanguage(session);
    if (found) return found;
  }
  return undefined;
}
