import { closeSync, mkdirSync, openSync } from 'node:fs';
import { extname, join } from 'node:path';
import { safeDownloadName } from './format';

// Reserve download paths for manual, agent and task tabs.

/** Reserve a name with an empty file in the download directory and return its path. Throw on failure. */
export function reserveFile(directory: string, rawName: string): string {
  const base = safeDownloadName(rawName);
  const extension = extname(base);
  const stem = extension && extension !== base ? base.slice(0, base.length - extension.length) : base;
  const suffix = extension && extension !== base ? extension : '';
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (let number = 1; number <= 9999; number++) {
    const candidate = join(directory, number === 1 ? `${stem}${suffix}` : `${stem} (${number})${suffix}`);
    try { closeSync(openSync(candidate, 'wx')); return candidate; } catch (error) { if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error; }
  }
  throw new Error(
    /* i18n-keep: Logged only by the caller. User messages use reserveFailed and t(). */ '빈 파일 이름을 찾지 못했어');
}

export const segmentOf = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || '_';
