import { join } from 'node:path';
import { getSystemErrorMap, getSystemErrorName } from 'node:util';

let loaded: unknown;

/** The Pruv module of the preview browser stores (native/browser). Each store declares the entries it calls. */
export function browserNative<T>(): T {
  loaded ??= require(join(__dirname, '../documents/native', `browser-${process.platform}-${process.arch}.node`));
  return loaded as T;
}

/** Pruv names file errors on Windows and returns "errno N" on POSIX, where the host names them. */
export const fileError = (error: string): string => error.replace(/^errno (\d+)$/, (_all, errno: string) => getSystemErrorName(-Number(errno)));

/** A failed native file operation in the shape and wording of Node's file errors. */
export function systemError(error: string, syscall: string, path: string): Error {
  const code = fileError(error);
  const known = [...getSystemErrorMap().values()].find(([name]) => name === code);
  return Object.assign(new Error(`${code}: ${known ? `${known[1]}, ` : ''}${syscall} '${path}'`), { code, path, syscall });
}
