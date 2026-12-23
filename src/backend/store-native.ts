import { checkpoints } from './checkpoint-native';

/**
 * SQLite storage connection (native/checkpoints/store_open.pruv SessionDb). The backend uses only this .node module's bridge/sqlite.
 * TypeScript bindings for native/checkpoints/store_*.pruv live in src/backend/store-native-*.ts and call storeNative() here.
 */
export interface SessionDb { readonly __sessionDb: unique symbol }

/** Codes 0 success, 1 newer format, 2 SQLite error, 4 legacy migration failure. value holds format version or SQLite code. missing indicates an absent file. */
export interface StoreResult { code: number; value: number; message: string; missing: boolean }

interface OpenNative {
  SessionDb: abstract new () => SessionDb;
  storeOpen(path: string, upgrade: boolean, nowIso: string, values: string): SessionDb;
  storeOpenResult(db: SessionDb): StoreResult;
  storeUpgrade(db: SessionDb, nowIso: string): StoreResult;
  storeFormat(path: string): StoreResult;
  storeFormatVersion(db: SessionDb): StoreResult;
  storeNeedsTurnStartIndex(db: SessionDb): StoreResult;
  storeClose(db: SessionDb): boolean;
}

/** Convert a SQLite error result into a matching error with code ERR_SQLITE_ERROR, errcode and errstr. */
export function sqliteError(r: { value: number; message: string }): Error {
  const error = new Error(r.message) as Error & { code: string; errcode: number; errstr: string };
  error.code = 'ERR_SQLITE_ERROR';
  error.errcode = r.value;
  error.errstr = r.message;
  return error;
}

/** Binding modules receive the module with their own interface T. Name mismatches surface as TypeError at call time. */
export function storeNative<T>(): T & OpenNative {
  return checkpoints() as unknown as T & OpenNative;
}
