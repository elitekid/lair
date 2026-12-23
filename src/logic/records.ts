import type { EngineId } from '../shared/contracts';

/** Is this a read-only request copied or imported from a terminal? */
export function copiedTurn(turn: { copiedFrom?: unknown; imported?: unknown }): boolean { return Boolean(turn.copiedFrom || turn.imported); }

/** Bind a chat to its engine conversation. Default accounts use the engine ID alone for compatibility with older records. */
export function threadSlot(engine: EngineId, account?: string): string {
  return account ? `${engine}:${account}` : engine;
}

/**
 * capabilities.summary indicates general summary support. Only Claude currently supports summarizing a fork of an engine conversation.
 * Otherwise use app history. The runtime and confirmation dialog share this choice.
 */
export function summarizesThread(engine: EngineId): boolean {
  return engine === 'claude';
}
