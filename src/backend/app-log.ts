// Only the main process writes logs/lair.log in the data directory. The runner reads the tail for diagnostics.
// Keep filenames and line formatting consistent across reads and writes.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { redact } from './diagnostics';
import { redactProviderKeys } from './provider-accounts';

export type LogSource = 'main' | 'backend' | 'speech' | 'screen' | 'terminal';

/** Keep the current file and two older logs. The .log extension supports double-clicking on Windows. */
export const LOG_FILES = ['lair.log', 'lair.1.log', 'lair.2.log'] as const;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_LINE = 2000;

let directory = '';
let directoryReady = false;
let size = -1;
let dropped = 0;
let forward: ((source: LogSource, text: string) => void) | null = null;

/** Processes without an open directory forward lines to the main process, the sole writer. */
export function setLogForward(fn: ((source: LogSource, text: string) => void) | null): void {
  forward = fn;
}

export function logDirectory(dataDirectory: string): string {
  return join(dataDirectory, 'logs');
}

/** Open once after the main process acquires the single-instance lock. Discard earlier lines. */
export function openAppLog(dataDirectory: string): void {
  const next = logDirectory(dataDirectory);
  if (next === directory) return;
  directory = next;
  directoryReady = false;
  size = -1;
}

/** Local time in YYYY-MM-DD HH:mm:ss.SSS format. The startup line gives the time zone. */
function stamp(date = new Date()): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `.${pad(date.getMilliseconds(), 3)}`;
}

/** Time zone for the startup line, e.g. UTC+09:00. */
export function utcOffset(date = new Date()): string {
  const minutes = -date.getTimezoneOffset();
  const pad = (value: number) => String(Math.floor(value)).padStart(2, '0');
  return `UTC${minutes >= 0 ? '+' : '-'}${pad(Math.abs(minutes) / 60)}:${pad(Math.abs(minutes) % 60)}`;
}

/** Before exceeding 5 MB, rotate lair.log → lair.1.log → lair.2.log and delete the oldest log. */
function rotate(): void {
  const [current, first, second] = LOG_FILES.map(name => join(directory, name)) as [string, string, string];
  rmSync(second, { force: true });
  try { renameSync(first, second); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  renameSync(current, first);
  size = 0;
}

function append(text: string): void {
  if (!directoryReady) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    directoryReady = true;
  }
  const file = join(directory, LOG_FILES[0]);
  if (size < 0) {
    try { size = statSync(file).size; } catch { size = 0; }
  }
  const bytes = Buffer.byteLength(text);
  if (size > 0 && size + bytes > MAX_BYTES) rotate();
  // Close the file after each batch so rotation works on Windows.
  appendFileSync(file, text, { mode: 0o600 });
  size += bytes;
}

/**
 * Timestamp and tag each line with its source. Apply the same redaction as diagnostics before writing.
 * Drop failed lines without interrupting the app and report the count when writes resume.
 */
export function logLine(source: LogSource, text: string): void {
  writeLog(source, text);
}

function writeLog(source: LogSource, text: string, echo?: (text: string) => void): void {
  if (!directory) {
    if (forward) { try { forward(source, text); } catch { /* Drop lines that failed to forward. */ } }
    if (!echo) return;
  }
  const lines = redact(redactProviderKeys(text)).text.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean)
    .map(line => line.length > MAX_LINE ? `${line.slice(0, MAX_LINE).replace(/[\uD800-\uDBFF]$/, '')}…` : line);
  if (!lines.length) return;
  if (directory) {
    const at = stamp();
    const notice = dropped ? `${at} [main] 로그 ${dropped}줄을 쓰지 못했어.\n` : '';
    const body = lines.map(line => `${at} [${source}] ${line}\n`).join('');
    try {
      append(notice + body);
      dropped = 0;
    } catch {
      dropped += lines.length;
      size = -1;
    }
  }
  echo?.(lines.join('\n') + '\n');
}

/**
 * Collect runner and speech processor console output by line, reassembling characters and lines across chunks.
 * If supplied, keep filters the lines to write.
 */
export function logStream(source: LogSource, keep?: (line: string) => boolean, echo?: (text: string) => void): { write(chunk: Buffer | string): void; end(): void } {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  let oversized = false;
  const flush = (lines: string[]) => {
    const kept = keep ? lines.filter(keep) : lines;
    if (kept.length) writeLog(source, kept.join('\n'), echo);
  };
  const consume = (text: string, ending = false) => {
    const parts = (rest + text).split('\n');
    rest = ending ? '' : parts.pop() ?? '';
    // Skip oversized runner output up to the next line break.
    if (source === 'backend') {
      if (oversized && parts.length) { parts.shift(); oversized = false; }
      if (rest.length > MAX_LINE) oversized = true;
      if (oversized) rest = '';
      flush(parts.filter(line => line.length <= MAX_LINE));
      return;
    }
    if (rest.length > MAX_LINE) { parts.push(rest); rest = ''; }
    flush(parts.map(line => line.replace(/\r$/, '')));
  };
  return {
    write(chunk) {
      consume(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    },
    end() {
      consume(decoder.end(), true);
      oversized = false;
    },
  };
}

export interface LogTail {
  directory: string;
  files: Array<{ name: string; bytes: number }>;
  lines: string[];
  error?: string;
}

/** Read up to limit bytes from the end. Discard the partial first line when starting mid-file. */
function readEnd(file: string, limit: number, need: number): string[] {
  const handle = openSync(file, 'r');
  try {
    const length = fstatSync(handle).size;
    const start = Math.max(0, length - limit);
    const buffer = Buffer.alloc(length - start);
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(handle, buffer, read, buffer.length - read, start + read);
      if (!count) break;
      read += count;
    }
    const lines: string[] = [];
    while (read > 0 && lines.length < need) {
      const newline = buffer.lastIndexOf(0x0a, read - 1);
      if (newline < 0 && start > 0) break;
      const line = buffer.toString('utf8', newline + 1, read).trimEnd();
      if (line) lines.push(line);
      read = newline;
    }
    return lines.reverse();
  } finally {
    closeSync(handle);
  }
}

/** Collect the last count lines for diagnostics, starting with the current log and working backward. */
export function readLogTail(dataDirectory: string, count: number): LogTail {
  const folder = logDirectory(dataDirectory);
  const tail: LogTail = { directory: folder, files: [], lines: [] };
  try {
    for (const name of LOG_FILES) {
      const file = join(folder, name);
      let bytes: number;
      try { bytes = statSync(file).size; } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      tail.files.push({ name, bytes });
      const need = count - tail.lines.length;
      if (need > 0) tail.lines.unshift(...readEnd(file, 512 * 1024, need));
    }
  } catch (error) {
    tail.error = error instanceof Error ? error.message : String(error);
  }
  return tail;
}

/** Log only confirmed switches. Omit account names and login details. */
export function logTargetSwitch(sessionId: string, change: import('../shared/start-choice').StartChoice | import('../shared/recovery-types').TurnRecovery): void {
  if ('allBlocked' in change && change.allBlocked) return;
  const from = 'kind' in change ? change.from : { engine: change.engine, account: change.fromAccount?.id };
  const to = 'kind' in change ? change.to : { engine: change.toEngine ?? change.engine, account: change.toAccount?.id };
  const credit = 'kind' in change ? change.to?.credit : change.credit;
  if (!from || !to || (!credit && from.engine === to.engine && from.account === to.account)) return;
  const reason = credit ? 'usage-limit-credit' : 'kind' in change ? (change.kind === 'fallback' ? 'usage-limit' : change.kind) : change.reason;
  logLine('backend', `target-switch chat=${sessionId.slice(0, 8)} from=${from.engine}/${from.account ?? 'default'} to=${to.engine}/${to.account ?? 'default'} reason=${reason}`);
}
