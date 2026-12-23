import { appendFileSync, chmodSync, lstatSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const LOG_DIR = 'logs';
const LOG_FILE = 'host.log';
const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 3;

/**
 * Mirror serve's process.stderr output, including [lair-host] lines and backend logs, to <data>/logs/host.log.
 * Use 0700 for directories and 0600 for files. Rotate through host.log.1–3 above 5 MB. Report write failures once on stderr and keep serving.
 * The returned function restores stderr.
 */
export function teeStderrToHostLog(dataDir: string): () => void {
  const dir = join(dataDir, LOG_DIR);
  const file = join(dir, LOG_FILE);
  let size = 0;
  let broken = false;
  let atLineStart = true;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('logs 가 실제 폴더가 아니야.');
    chmodSync(dir, 0o700);
    try { size = statSync(file).size; } catch { size = 0; }
  } catch (error) {
    broken = true;
    process.stderr.write(`[lair-host] host.log 를 쓸 수 없어 stderr 로만 남겨 · ${(error as Error).message}\n`);
  }

  const rotate = (): void => {
    rmSync(`${file}.${KEEP}`, { force: true });
    for (let n = KEEP - 1; n >= 1; n -= 1) {
      try { renameSync(`${file}.${n}`, `${file}.${n + 1}`); } catch { /* Skip missing generations */ }
    }
    renameSync(file, `${file}.1`);
    size = 0;
  };

  const record = (text: string): void => {
    if (broken || !text) return;
    try {
      if (size >= MAX_BYTES) rotate();
      let out = '';
      for (const piece of text.split(/(?<=\n)/)) {
        out += atLineStart ? `${new Date().toISOString()} ${piece}` : piece;
        atLineStart = piece.endsWith('\n');
      }
      appendFileSync(file, out, { mode: 0o600 });
      chmodSync(file, 0o600);
      size += Buffer.byteLength(out);
    } catch (error) {
      broken = true;
      originalWrite(`[lair-host] host.log 쓰기에 실패해 stderr 로만 남겨 · ${(error as Error).message}\n`);
    }
  };

  const originalWrite = process.stderr.write.bind(process.stderr) as (chunk: unknown, ...rest: unknown[]) => boolean;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    record(typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : '');
    return originalWrite(chunk, ...rest);
  }) as typeof process.stderr.write;
  return () => { process.stderr.write = originalWrite as typeof process.stderr.write; };
}
