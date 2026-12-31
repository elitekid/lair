import { join } from 'node:path';

let loaded: unknown;

/** The Pruv module of the preview browser stores (native/browser). Each store declares the entries it calls. */
export function browserNative<T>(): T {
  loaded ??= require(join(__dirname, '../documents/native', `browser-${process.platform}-${process.arch}.node`));
  return loaded as T;
}
