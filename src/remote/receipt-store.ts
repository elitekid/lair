/**
 * Persist remote request receipts in a dedicated SQLite file separate from the main lair.sqlite database.
 * Store only request IDs, content digests and results. Omit raw request bodies.
 * Convert values here. native/checkpoints/store_side.pruv owns SQL and retention limits (24 hours, 10,000 records, 16 MB).
 * Log database errors and return null or false on failure.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sqliteError, storeNative, type SessionDb, type StoreResult } from '../backend/store-native';

/** Above this JSON size, store only the done status. */
export const RESULT_STORE_LIMIT = 1_048_576;

export interface StoredReceipt {
  hash: string;
  /** interrupted means the previous process exited mid-request and execution is uncertain. */
  state: 'processing' | 'done' | 'interrupted';
  result?: unknown;
}

interface Cells { code: number; value: number; message: string; cells: string[] }

interface ReceiptNative {
  sdReceiptOpen(path: string, now: string): SessionDb;
  sdReceiptSince(db: SessionDb): number;
  sdReceiptGet(db: SessionDb, device: string, request: string): Cells;
  sdReceiptBegin(db: SessionDb, args: string[]): StoreResult;
  sdReceiptFinish(db: SessionDb, args: string[]): StoreResult;
  sdReceiptTrim(db: SessionDb, args: string): StoreResult;
  sdReceiptDropped(db: SessionDb): StoreResult;
}

function checked<T extends { code: number; value: number; message: string }>(result: T): T {
  if (result.code !== 0) throw sqliteError(result);
  return result;
}

export class ReceiptStore {
  private readonly native = storeNative<ReceiptNative>();
  private readonly sinceAt: number;

  private constructor(private readonly db: SessionDb, private readonly log: (line: string) => void) {
    this.sinceAt = this.native.sdReceiptSince(db);
  }

  /** Log open failures and return null so the caller can use in-memory receipts alone. */
  static open(dataDir: string, log: (line: string) => void): ReceiptStore | null {
    try {
      const directory = join(dataDir, 'remote');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const native = storeNative<ReceiptNative>();
      const db = native.sdReceiptOpen(join(directory, 'receipts.sqlite'), String(Date.now()));
      checked(native.storeOpenResult(db));
      return new ReceiptStore(db, log);
    } catch (error) {
      log(`접수 장부 파일을 열지 못해 메모리 장부만 써 · ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private fail(what: string, error: unknown): void {
    this.log(`접수 장부 파일 ${what}에 실패했어 · ${error instanceof Error ? error.message : String(error)}`);
  }

  private wrote(what: string, run: () => StoreResult): boolean {
    try {
      checked(run());
      return true;
    } catch (error) {
      this.fail(what, error);
      return false;
    }
  }

  /** Return null for missing records and 'error' for failed reads to avoid accidental re-execution. */
  get(deviceId: string, requestId: string): StoredReceipt | null | 'error' {
    try {
      const { cells } = checked(this.native.sdReceiptGet(this.db, deviceId, requestId));
      if (cells.length === 0) return null;
      const [hash, state, result] = cells as [string, StoredReceipt['state'], string];
      if (result === '') return { hash, state };
      try { return { hash, state, result: JSON.parse(result) as unknown }; }
      catch { return { hash, state }; }
    } catch (error) {
      this.fail('읽기', error);
      return 'error';
    }
  }

  begin(deviceId: string, requestId: string, hash: string, at: number): boolean {
    return this.wrote('기록', () => this.native.sdReceiptBegin(this.db, [deviceId, requestId, hash, String(at)]));
  }

  /** A null resultJson marks a completed request whose result could not be stored. */
  finish(deviceId: string, requestId: string, resultJson: string | null, size: number): boolean {
    return this.wrote('완료 기록', () => this.native.sdReceiptFinish(this.db, [deviceId, requestId, resultJson ?? '', String(size)]));
  }

  /** Remove expired and excess rows, preserving running requests. */
  trim(deviceId: string, now: number): boolean {
    return this.wrote('정리', () => this.native.sdReceiptTrim(this.db, JSON.stringify([deviceId, now])));
  }

  /** Receipt store creation time in ms. */
  since(): number { return this.sinceAt; }

  /** Latest at value evicted due to limits, or 0 if unreadable. */
  droppedBefore(): number {
    try {
      return checked(this.native.sdReceiptDropped(this.db)).value;
    } catch (error) {
      this.fail('읽기', error);
      return 0;
    }
  }

  close(): void {
    try { this.native.storeClose(this.db); } catch (error) { this.fail('닫기', error); }
  }
}
