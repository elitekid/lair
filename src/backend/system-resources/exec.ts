// Serialize external resource monitoring commands in one queue with per-command time and output limits.
import type { ResourceKind } from '../process-native-system';
import { resourcePolicy } from './hardware';
import { processes } from '../process-native';

/** Maximum command runtime before forced termination. */
export const COMMAND_TIMEOUT_MS = 3_000;
/** Windows PowerShell timeout allows for slow startup and CIM queries. */
export const POWERSHELL_TIMEOUT_MS = 8_000;
/** Output limit per command in bytes. Terminate and report failure on overflow. */
export const COMMAND_OUTPUT_MAX = 2 * 1024 * 1024;

/** Start even the first request in an empty queue at the same microtask boundary. */
const idle = Promise.resolve();
let tail: Promise<unknown> = idle;
let pendingCommands = 0;

/**
 * Queue an external command and return stdout. Return null without throwing for missing commands, timeouts, output overflow or nonzero exits.
 * Set LC_ALL=C for consistent output. Override locale with C.UTF-8 for non-ASCII command text. Track retry times per sample.
 */
export function runCommand(file: string, args: readonly string[], timeoutMs: number = COMMAND_TIMEOUT_MS, locale = 'C'): Promise<string | null> {
  return enqueue(() => processes().runCommand(file, args, timeoutMs, locale, COMMAND_OUTPUT_MAX));
}

export function runCommandBytes(file: string, args: readonly string[], timeoutMs = COMMAND_TIMEOUT_MS, locale = 'C'): Promise<Uint8Array | null> {
  return enqueue(() => processes().runCommandBytes(file, args, timeoutMs, locale, COMMAND_OUTPUT_MAX));
}

const noIds = new Float64Array();

export function runColumns(
  kind: ResourceKind, file: string, args: readonly string[], timeout = COMMAND_TIMEOUT_MS, ids: Float64Array = noIds, expected = '',
): Promise<ResourceColumns | null> {
  return enqueue(async () => {
    const bytes = await processes().resourceCommand(kind, file, args, timeout, COMMAND_OUTPUT_MAX, ids, expected);
    return bytes ? new ResourceColumns(bytes) : null;
  });
}

export function enqueue<T>(read: () => Promise<T | null>): Promise<T | null> {
  pendingCommands++;
  const request = runQueued(read);
  tail = request;
  return request;
}

async function runQueued<T>(read: () => Promise<T | null>): Promise<T | null> {
  await tail;
  try {
    return await read();
  } catch {
    return null;
  } finally {
    pendingCommands--;
    if (pendingCommands === 0) tail = idle;
  }
}

/**
 * Coalesce identical reads for 1 second. Concurrent callers across windows share the same in-flight promise.
 * Reuse results for 1 second after completion. Discard failed reads.
 */
export function cacheForOneSecond<T>(produce: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  /** Read completion time, undefined while pending. */
  let settledAt: number | undefined;
  return () => {
    if (pending && (settledAt === undefined || Date.now() - settledAt < resourcePolicy().sample)) return pending;
    settledAt = undefined;
    const next = produce();
    pending = next;
    next.then(() => { if (pending === next) settledAt = Date.now(); }, () => { if (pending === next) pending = undefined; });
    return next;
  };
}

const emptyNumbers = new Float64Array();
const emptyText = Buffer.alloc(0);

// Both numeric sections of pack_columns share the original buffer. Decode strings only for needed rows.
export class ResourceColumns {
  readonly rows: Float64Array;
  readonly extra: Float64Array;
  readonly text: Buffer;

  field(i: number): string {
    return this.text.toString('utf8', i ? this.extra[i - 1] : 0, this.extra[i]);
  }

  constructor(bytes: Uint8Array) {
    // Read the first two little-endian u32 values directly from bytes without a DataView.
    const count = (bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24) >>> 0;
    const aux = (bytes[4] | bytes[5] << 8 | bytes[6] << 16 | bytes[7] << 24) >>> 0;
    const start = 8 + (count + aux) * 8;
    // For unaligned input copy only numeric sections and borrow the original UTF-8 body.
    const aligned = bytes.byteOffset % 8 === 0;
    const buffer = aligned ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset + 8, bytes.byteOffset + start);
    const offset = aligned ? bytes.byteOffset + 8 : 0;
    this.rows = count ? new Float64Array(buffer, offset, count) : emptyNumbers;
    this.extra = aux ? new Float64Array(buffer, offset + count * 8, aux) : emptyNumbers;
    this.text = start === bytes.byteLength ? emptyText : Buffer.from(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start);
  }
}
