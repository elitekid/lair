// delegation-steer-text reconstructs the delegation result sent in one steer message.
// The backend owns report lines and recipient rules. Reuse composeDelivery in the same language as steerDeliveries.
// Inject only two functions. inputs/delegation.ts validates input first.
import type { Session } from '../../shared/contracts';
import type { AppRequestHandlers } from './types';

export interface DelegationSteerTextDeps {
  /** Look up a conversation via sessions.get. */
  session(id: string): Session | undefined;
  /** Return composeDelivery steerText and included IDs, including previously delivered IDs. The service binds deliveryDeps. */
  compose(session: Session, ids: string[], cutLong: boolean): { steerText: string; included: string[] };
  /** For older records without delivery options, derive truncation from current app action settings via appActionToolsOn. */
  legacyCut(session: Session, engine: string | undefined): boolean;
}

export type DelegationSteerTextKind = 'delegation-steer-text';

export function delegationSteerTextHandlers(deps: DelegationSteerTextDeps): AppRequestHandlers<DelegationSteerTextKind> {
  return {
    'delegation-steer-text': request => {
      const session = deps.session(request.sessionId);
      const turn = session?.turns.find(entry => entry.id === request.turnId);
      const steer = turn?.steers?.find(entry => entry.id === request.steerId);
      // Report missing without text if the conversation, request or steer is absent, the steer has no delegation IDs or all records were deleted.
      if (!session || !turn || !steer?.delivery?.length) return { text: '', blocks: 0, missing: true as const };
      // Rebuild with saved delivery options. Fall back to current truncation settings for older records without deliveryCut.
      const composed = deps.compose(session, steer.delivery, steer.deliveryCut ?? deps.legacyCut(session, turn.execution?.engine));
      if (!composed.included.length) return { text: '', blocks: 0, missing: true as const };
      return { text: composed.steerText, blocks: composed.included.length, ...(steer.deliveryCut === undefined ? { estimated: true as const } : {}) };
    },
  };
}
