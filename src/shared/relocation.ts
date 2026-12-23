// Conversation working directory relocation records re-exported by contracts.ts.

/**
 * afterTurnId identifies the last request when the working directory moved.
 * deliveredTurnId identifies the request that notified the engine.
 */
export interface Relocation {
  id: string;
  from: string;
  to: string;
  at: string;
  afterTurnId?: string;
  deliveredTurnId?: string;
}
