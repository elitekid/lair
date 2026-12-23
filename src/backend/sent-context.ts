// Decide when to omit app blocks (common memory, delegation rules and results directory guidance) already delivered successfully to the same engine conversation.
// Centralize decisions here and expose only narrow functions to the service.
import { createHash } from 'node:crypto';
import type { EngineThread, Session } from '../shared/contracts';

export type SentContext = NonNullable<EngineThread['sentContext']>;
export type ContextBlock = keyof SentContext;
/** Text for three blocks, with undefined for empty blocks. */
export type ContextBlocks = { [block in ContextBlock]?: string };

const BLOCKS: readonly ContextBlock[] = ['memory', 'rules', 'output'];

/**
 * Engines eligible to omit blocks beyond memory preserve context on resume and report compaction via compacted events.
 * Grok, ACP (kiro, opencode, qwen), agy and similar engines can silently shorten context, so omit only memory.
 */
const RESENDLESS_ENGINES: ReadonlySet<string> = new Set(['claude', 'codex']);

/** Block fingerprint using the first 16 hexadecimal characters of SHA-256. */
export const contextFingerprint = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

export interface ContextPick {
  /** Blocks to include in this request, with undefined for omitted fields. */
  send: ContextBlocks;
  /** Fingerprints to record on success, excluding blocks without text. */
  pending: SentContext;
  resumeThreadId: string | undefined;
  /** At least one block was omitted. */
  skipped: boolean;
}

/**
 * Omit a block only for memory or a supported engine, with an available resume ID matching the binding ID,
 * no pending fork or rewind on the binding and a stored fingerprint matching current text. Otherwise include it.
 */
export function pickContextBlocks(engine: string, resumeThreadId: string | undefined, binding: EngineThread | undefined, blocks: ContextBlocks): ContextPick {
  const listed = RESENDLESS_ENGINES.has(engine);
  const reusable = Boolean(resumeThreadId) && binding?.threadId === resumeThreadId && !binding?.fork && !binding?.rewind;
  const send: ContextBlocks = {};
  const pending: SentContext = {};
  let skipped = false;
  for (const block of BLOCKS) {
    const text = blocks[block];
    if (text === undefined) continue;
    const print = contextFingerprint(text);
    const once = listed || block === 'memory';
    if (once) pending[block] = print;
    if (once && reusable && binding?.sentContext?.[block] === print) skipped = true;
    else send[block] = text;
  }
  return { send, pending, resumeThreadId, skipped };
}

/** Return a new binding object with only sentContext removed. */
export function withoutSentContext(binding: EngineThread | undefined): EngineThread {
  const { sentContext: _stale, ...rest } = binding ?? {};
  return rest;
}

interface PendingContext { pick: ContextPick; compacted: boolean }

/** Keep pending fingerprints by turn.id in memory until completion writes them to the binding. Restart loses pending records so the next request resends the blocks. */
export class SentContexts {
  private readonly pending = new Map<string, PendingContext>();

  /** Called during request context assembly. Overwrite when rebuilding the same request after engine conversation loss. */
  pick(turnId: string, engine: string, resumeThreadId: string | undefined, binding: EngineThread | undefined, blocks: ContextBlocks): ContextBlocks {
    const pick = pickContextBlocks(engine, resumeThreadId, binding, blocks);
    this.pending.set(turnId, { pick, compacted: false });
    return pick.send;
  }

  /** On engine compaction clear the slot binding's record and mark this request's pending fingerprints to skip recording at completion. */
  markCompacted(session: Session, slot: string, turnId: string): void {
    const waiting = this.pending.get(turnId);
    if (waiting) waiting.compacted = true;
    const binding = session.engineThreads?.[slot];
    if (binding?.sentContext) {
      const { sentContext: _stale, ...rest } = binding;
      session.engineThreads = { ...session.engineThreads, [slot]: rest };
    }
  }

  /**
   * Record fingerprints on successful completion when the binding after bindThread matches the result ID.
   * For matching resume and result IDs keep all pending fingerprints. For a new conversation keep only those actually sent.
   */
  recordCompleted(session: Session, slot: string, turnId: string, threadId: string): void {
    const waiting = this.pending.get(turnId);
    const binding = session.engineThreads?.[slot];
    if (!waiting || waiting.compacted || !binding || binding.threadId !== threadId) return;
    const { pick } = waiting;
    const kept: SentContext = {};
    for (const block of BLOCKS) {
      const print = pick.pending[block];
      if (print !== undefined && (pick.resumeThreadId === threadId || pick.send[block] !== undefined)) kept[block] = print;
    }
    const { sentContext: _old, ...rest } = binding;
    session.engineThreads = { ...session.engineThreads, [slot]: Object.keys(kept).length ? { ...rest, sentContext: kept } : rest };
  }

  /** Discard pending fingerprints when the request ends. */
  forget(turnId: string): void {
    this.pending.delete(turnId);
  }
}
