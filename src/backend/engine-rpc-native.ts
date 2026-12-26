import { engineEvents, longLine, withRecords } from './engine-events-native';

export interface RpcChunks {
  session(): string | undefined;
  ignore(): boolean;
  message(body: string): void;
  thought?(body: string, title: string, trimmed: string, needsClip: boolean): void;
}

const chunkKinds: ReadonlySet<unknown> = new Set(['agent_message_chunk', 'agent_thought_chunk']);

export function rpcReader(acp: boolean, limit: number, handlers: RpcChunks & {
  raw(value: Record<string, unknown>): void;
  over(): void;
  failed(error: unknown): void;
}) {
  const api = engineEvents();
  const state = api.start(limit, 0, acp ? 4 : 3);
  const long = longLine();
  let session: string | undefined, ignore = false;
  function configure() {
    const id = handlers.session() ?? '', skip = handlers.ignore();
    if (id === session && skip === ignore) return false;
    api.configure(state, session = id, ignore = skip, !handlers.thought);
    return true;
  }

  /** again marks a line that was read once and is written anew. */
  function feed(bytes: Buffer, again = false): void {
    configure();
    withRecords(out => {
      let from = 0;
      do {
        const all = api.feed(state, bytes, from, 0, false, out);
        from = out[1];
        let pos = 0;
        const take = (width: number) => all.slice(pos, pos += width);
        for (let at = 4; at < out[0];) {
          const kind = out[at], count = out[at + 6];
          if (kind === 2) {
            at += 12;
            for (let i = 0; i < count; i++) {
              const part = take(out[at++]);
              try { if (!handlers.ignore()) handlers.message(part); } catch (e) { handlers.failed(e); }
            }
            continue;
          }
          const first = take(out[at + 2]);
          if (kind === 10) {
            const title = take(out[at + 3]), trimmed = take(out[at + 4]);
            try { if (!handlers.ignore()) handlers.thought?.(first, title, trimmed, !!out[at + 7]); } catch (e) { handlers.failed(e); }
          } else {
            const line = long.read(bytes, out, at, first);
            if (line !== undefined) {
              let value;
              try { value = JSON.parse(acp ? line : line.trim()); } catch { at += 12; continue; }
              // A repeated or escaped key can hide a chunk from the native reader. Written anew it has neither.
              if (!again && chunkKinds.has(value?.params?.update?.sessionUpdate)) {
                feed(Buffer.from(`${JSON.stringify(value)}\n`), true);
                at += 12;
                continue;
              }
              try { if (value && typeof value === 'object' && !Array.isArray(value)) handlers.raw(value); }
              catch (e) { handlers.failed(e); }
              const after = out[at + 9];
              if (configure() && after && after < bytes.length) { from = after; break; }
            }
          }
          at += 12;
        }
        if (out[2] === 2) {
          if (acp || !long.units() || long.units() > limit) handlers.over();
          return;
        }
        if (out[2]) throw new Error(`engine-events failed with code ${out[2]}`);
      } while (from);
    });
  }

  return {
    resetThought() { api.resetThought(state); },
    feed: (bytes: Buffer) => feed(bytes),
  };
}

export interface AgyUsage { inputTokens: number; outputTokens: number; thinkingTokens: number; cacheReadTokens: number }
export interface AgyDenied { action: string; displayName: string }
export interface AgyResult { status: string; response: string; usage?: AgyUsage; denied: AgyDenied[]; error?: string }

/** Repeated events for a step share an ID. Count only the last usage per ID when totaling without a final result. */
export interface AgyStepUsage { id: string; usage: AgyUsage }

export type AgyEvent =
  | { kind: 'init'; conversationId?: string; model?: string; cwd?: string }
  /** agy recorded the request, after its last read of the MCP settings. */
  | { kind: 'input' }
  | { kind: 'text'; delta: string; stepUsage?: AgyStepUsage }
  | { kind: 'tool'; id: string; name: string; target?: string; steps?: unknown; state: 'active' | 'done' | 'error' | 'other'; stepUsage?: AgyStepUsage }
  | { kind: 'usage'; stepUsage: AgyStepUsage | undefined; checkpoint?: AgyUsage }
  | { kind: 'result'; result: AgyResult };

const toolStates = ['other', 'active', 'done', 'error'] as const;

export function agyReader(limit: number, onEvent: (event: AgyEvent) => void) {
  const api = engineEvents();
  const state = api.start(limit, 0, 5);
  let overflow = false;
  let denied: AgyDenied[] = [];
  let pending: AgyEvent[] = [];

  function read(bytes: Buffer, end: boolean) {
    if (overflow) return;
    let failure: unknown, failed = false;
    function deliver(event: AgyEvent) {
      if (failed) { pending.push(event); return; }
      try { onEvent(event); } catch (e) { failed = true; failure = e; }
    }
    if (pending.length) {
      const events = pending;
      pending = [];
      if (!end || events.length === 1) events.forEach(deliver);
    }
    withRecords(out => {
      let from = 0;
      do {
        const all = api.feed(state, bytes, from, 0, end, out);
        from = out[1];
        let pos = 0;
        const take = (width: number) => all.slice(pos, pos += width);
        for (let at = 4; at < out[0]; at += 12) {
          const kind = out[at], mask = out[at + 7];
          const a = take(out[at + 2]), b = take(out[at + 3]), c = take(out[at + 4]);
          if (kind === 11) {
            deliver({ kind: 'init', conversationId: mask & 1 ? a : undefined, model: mask & 2 ? b : undefined, cwd: mask & 4 ? c : undefined });
            continue;
          }
          if (kind === 16) { denied.push({ action: a, displayName: b }); continue; }
          if (kind === 17) { deliver({ kind: 'input' }); continue; }
          const usage = (mask & 1 || (kind === 14 && mask & 2)) ? {
            inputTokens: out[at + 8], outputTokens: out[at + 9], thinkingTokens: out[at + 10], cacheReadTokens: out[at + 11],
          } : undefined;
          if (kind === 15) {
            const error = mask & 4 ? JSON.stringify(JSON.parse(c)).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') : mask & 2 ? c : undefined;
            const result = { status: a, response: b, ...(usage ? { usage } : {}), denied, ...(error !== undefined ? { error } : {}) };
            denied = [];
            deliver({ kind: 'result', result });
            continue;
          }
          const id = mask & 8 ? String(out[at + 1]) : mask & 4 ? a.slice(0, 100) : undefined;
          const stepUsage = usage && id !== undefined ? { id, usage } : undefined;
          if (kind === 12) deliver({ kind: 'text', delta: b, ...(stepUsage ? { stepUsage } : {}) });
          else if (kind === 13) deliver({ kind: 'tool', id: id ?? `${b}:${c}`, name: b, ...(!c ? {} : b === 'update_steps' ? { steps: JSON.parse(c).steps } : { target: c }),
            state: toolStates[mask >> 4], ...(stepUsage ? { stepUsage } : {}) });
          else if (kind === 14) deliver({ kind: 'usage', stepUsage, ...(mask & 2 ? { checkpoint: usage } : {}) });
        }
        if (out[2] === 2) { overflow = true; break; }
        if (out[2]) throw new Error(`engine-events failed with code ${out[2]}`);
      } while (from);
    });
    if (failed) throw failure;
  }

  return {
    push: (chunk: Buffer) => read(chunk, false),
    end: () => read(Buffer.alloc(0), true),
    get overflow() { return overflow; },
  };
}
