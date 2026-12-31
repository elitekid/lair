import { join } from 'node:path';
import { getSystemErrorName } from 'node:util';

let loaded: unknown;

/** The Pruv module of the preview browser stores (native/browser). Each store declares the entries it calls. */
export function browserNative<T>(): T {
  loaded ??= require(join(__dirname, '../documents/native', `browser-${process.platform}-${process.arch}.node`));
  return loaded as T;
}

/** Pruv names file errors on Windows and returns "errno N" on POSIX, where the host names them. */
export const fileError = (error: string): string => error.replace(/^errno (\d+)$/, (_all, errno: string) => getSystemErrorName(-Number(errno)));
