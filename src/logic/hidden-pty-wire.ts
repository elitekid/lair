// The desktop main process and server host share validation and conversion of hidden PTY messages defined in src/shared/terminal-protocol.ts.
import { HIDDEN_PTY_ID, type HiddenPtyEventMessage, type HiddenPtyRequest, type TerminalHostCommand, type TerminalHostEvent } from '../shared/terminal-protocol';

const HIDDEN_ENV_KEYS = 1024;
const HIDDEN_WRITE_MAX = 64 * 1024;

/** Both parents validate and copy backend messages here. Return null for invalid shapes. */
export function parseHiddenPtyRequest(value: unknown): HiddenPtyRequest | null {
  const message = value as Partial<Record<string, unknown>> | null;
  if (!message || message.kind !== 'hidden-pty' || typeof message.id !== 'string' || !HIDDEN_PTY_ID.test(message.id)) return null;
  const id = message.id;
  if (message.op === 'kill') return { kind: 'hidden-pty', op: 'kill', id };
  if (message.op === 'write') return typeof message.d === 'string' && message.d.length <= HIDDEN_WRITE_MAX ? { kind: 'hidden-pty', op: 'write', id, d: message.d } : null;
  if (message.op !== 'start') return null;
  const { file, args, cwd, env, cols, rows } = message;
  if (typeof file !== 'string' || !file || file.length > 4096 || typeof cwd !== 'string' || !cwd || cwd.length > 4096) return null;
  if (!Array.isArray(args) || args.length > 64 || !args.every(item => typeof item === 'string' && item.length <= 4096)) return null;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return null;
  const copy: Record<string, string> = {};
  const entries = Object.entries(env as Record<string, unknown>);
  if (entries.length > HIDDEN_ENV_KEYS) return null;
  for (const [key, item] of entries) {
    if (typeof item !== 'string') return null;
    copy[key] = item;
  }
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || (cols as number) < 2 || (cols as number) > 1000 || (rows as number) < 1 || (rows as number) > 500) return null;
  return { kind: 'hidden-pty', op: 'start', id, file, args: [...(args as string[])], cwd, env: copy, cols: cols as number, rows: rows as number };
}

/** Convert a validated request to a helper process command. */
export function hiddenPtyCommand(request: HiddenPtyRequest): TerminalHostCommand {
  if (request.op === 'start') return { type: 'hidden-create', id: request.id, file: request.file, args: request.args, cwd: request.cwd, env: request.env, cols: request.cols, rows: request.rows };
  return request.op === 'write' ? { type: 'hidden-write', id: request.id, d: request.d } : { type: 'hidden-kill', id: request.id };
}

/** Convert a helper process event to a backend message. Return null for events unrelated to hidden PTYs. */
export function hiddenPtyEvent(event: TerminalHostEvent): HiddenPtyEventMessage | null {
  if (event.type === 'hidden-data') return { kind: 'hidden-pty-event', id: event.id, event: 'data', d: event.d };
  if (event.type === 'hidden-exit') return { kind: 'hidden-pty-event', id: event.id, event: 'exit', code: event.code, signal: event.signal, ...(event.reason ? { reason: event.reason } : {}) };
  if (event.type === 'hidden-failed') return { kind: 'hidden-pty-event', id: event.id, event: 'failed', error: event.error };
  return null;
}
