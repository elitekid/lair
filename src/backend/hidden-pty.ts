// The terminal helper runs the backend's hidden PTY. As with browser-call/browser-result, the backend exchanges only
// {kind:'hidden-pty', op} and {kind:'hidden-pty-event', event} with its parent (desktop main process or server host). Startup fails without a connected parent.
import { randomUUID } from 'node:crypto';
import { parseHiddenPtyRequest } from '../logic/hidden-pty-wire';
import type { HiddenPtyRequest } from '../shared/terminal-protocol';

export interface HiddenPtyExit {
  code: number | null;
  signal: number;
  /** Raw reason for creation failure or a parent or helper failure. */
  failed?: string;
  /** Helper terminated the PTY because cumulative output exceeded 1 MB. */
  overflow?: boolean;
}

export interface HiddenPty {
  readonly id: string;
  write(text: string): void;
  /** Request termination once even on repeated calls. The exit event follows later. */
  kill(): void;
  /** Subscribe to raw text chunks and return an unsubscribe function. */
  onData(listener: (chunk: string) => void): () => void;
  /** Subscribe to exit or failure. Invoke once immediately if already finished. Return an unsubscribe function. */
  onExit(listener: (exit: HiddenPtyExit) => void): () => void;
}

export interface HiddenPtyStart { file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number }

interface Entry { data: Set<(chunk: string) => void>; exit: Set<(exit: HiddenPtyExit) => void>; ended: HiddenPtyExit | null; timer?: NodeJS.Timeout }

let send: ((message: HiddenPtyRequest) => void) | null = null;
const entries = new Map<string, Entry>();

/** The entry point supplies the parent channel. Skip when running without a parent. */
export function bindHiddenPty(post: (message: HiddenPtyRequest) => void): void { send = post; }

/** The entry point offers incoming parent messages here first. Handle hidden PTY events and return true for them. */
export function acceptHiddenPtyEvent(data: unknown): boolean {
  const message = data as { kind?: unknown; id?: unknown; event?: unknown; d?: unknown; code?: unknown; signal?: unknown; reason?: unknown; error?: unknown } | null;
  if (message?.kind !== 'hidden-pty-event') return false;
  if (typeof message.id !== 'string') return true;
  const entry = entries.get(message.id);
  if (!entry) return true;
  if (message.event === 'data') {
    if (typeof message.d !== 'string' || entry.data.size === 0) return true;
    if (entry.data.size === 1) {
      // Deliver this chunk only to the first selected listener even if subscriptions change during the call.
      const listener = entry.data.values().next().value;
      try { listener?.(message.d); } catch { /* Listener errors must not interrupt delivery. */ }
    } else {
      for (const listener of [...entry.data]) {
        try { listener(message.d); } catch { /* Continue notifying other subscribers. */ }
      }
    }
    return true;
  }
  if (message.event === 'exit') settle(message.id, entry, { code: typeof message.code === 'number' ? message.code : null, signal: typeof message.signal === 'number' ? message.signal : 0,
    ...(message.reason === 'overflow' ? { overflow: true } : {}) });
  else if (message.event === 'failed') settle(message.id, entry, { code: null, signal: 0, failed: typeof message.error === 'string' ? message.error : 'failed' });
  return true;
}

function settle(id: string, entry: Entry, exit: HiddenPtyExit): void {
  if (entry.ended) return;
  entry.ended = exit;
  clearTimeout(entry.timer);
  entries.delete(id);
  for (const listener of [...entry.exit]) { try { listener(exit); } catch { /* Listener error. */ } }
  entry.data.clear();
  entry.exit.clear();
}

/** Start a hidden PTY. Throw without a parent connection. Parent events are asynchronous, so subscribing immediately after return misses none. */
export function startHiddenPty(options: HiddenPtyStart): HiddenPty {
  if (!send) throw new Error('no parent process to host a hidden PTY');
  const post = send;
  const id = `h-${randomUUID()}`;
  const request = parseHiddenPtyRequest({ ...options, kind: 'hidden-pty', op: 'start', id });
  if (!request) throw new Error('failed');
  const entry: Entry = { data: new Set(), exit: new Set(), ended: null };
  entries.set(id, entry);
  let killed = false;
  try { post(request); }
  catch (error) { entries.delete(id); throw error; }
  return {
    id,
    write(text) {
      if (entry.ended || killed) return;
      try { post({ kind: 'hidden-pty', op: 'write', id, d: text }); } catch { /* Parent shutting down. */ }
    },
    kill() {
      if (killed || entry.ended) return;
      killed = true;
      try { post({ kind: 'hidden-pty', op: 'kill', id }); } catch { /* Parent shutting down. */ }
      // Release subscriptions even if the exit event never arrives.
      entry.timer = setTimeout(() => settle(id, entry, { code: null, signal: 0, failed: 'kill-unconfirmed' }), 30_000);
      entry.timer.unref();
    },
    onData(listener) {
      if (!entry.ended) entry.data.add(listener);
      return () => { entry.data.delete(listener); };
    },
    onExit(listener) {
      if (entry.ended) { queueMicrotask(() => listener(entry.ended!)); return () => undefined; }
      entry.exit.add(listener);
      return () => { entry.exit.delete(listener); };
    },
  };
}
