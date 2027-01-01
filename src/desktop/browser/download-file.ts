import { join } from 'node:path';
import { browserNative, systemError } from './library-native';

interface Reservation { path: string; error: string; operation: string; name: number[]; at: number; extra: string }

/** Reserve an empty file for manual, agent and task tabs. */
export function reserveFile(directory: string, rawName: string): string {
  if (directory.includes('\0')) throw Object.assign(new TypeError('Invalid directory'), { code: 'ERR_INVALID_ARG_VALUE' });
  const { path, error, operation, name, at, extra } =
    browserNative<{ fsReserve(directory: string, raw: string): Reservation }>().fsReserve(directory, rawName);
  if (error) throw systemError(error, operation, path);
  if (name.length) {
    // Preserve JS spelling when Node's UTF-8 path conversion replaced a surrogate.
    const base = String.fromCharCode(...name);
    return join(directory, base.slice(0, at) + extra + base.slice(at));
  }
  if (path) return path;
  throw new Error(
    /* i18n-keep: Logged only by the caller. User messages use reserveFailed and t(). */ '빈 파일 이름을 찾지 못했어');
}

export const segmentOf = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || '_';
