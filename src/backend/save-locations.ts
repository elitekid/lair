// Validate result and new worktree directories separately from scope checks because they may lie outside app work roots.
// Require existing directories. Never create a path on internal storage when an external volume is disconnected or silently fall back to defaults.
import { realpath, stat } from 'node:fs/promises';
import { WireError, wire } from '../shared/i18n/wire';
import { samePath } from './path-compare';
import { checkFolderRoot } from './workspace';

/** Before saving settings require an existing absolute, link-free directory without broad scope or overlap with app data. Return its canonical path. */
export function checkSaveRoot(path: string, dataDirectory: string): string {
  const checked = checkFolderRoot(path, dataDirectory);
  // Reject paths that store.ts readSaveRoot would reject on reload so settings cannot disappear after restart.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(checked.path)) throw new WireError(wire('wireWork.saveRoot.control'), '이름에 제어 문자가 든 위치는 쓸 수 없어. 다른 폴더를 골라 줘.');
  if (!checked.exists) throw new WireError(wire('wireWork.saveRoot.missing', { path }), `지정한 위치(${path})가 없어. 폴더를 먼저 만들거나 외장 디스크를 연결해 줘.`);
  return checked.path;
}

/** Just before writing, confirm the saved location is still a real directory without links. Otherwise throw without creating it or reverting to defaults. */
export async function realSaveRoot(path: string): Promise<string> {
  try {
    const real = await realpath(path);
    if (!(await stat(real)).isDirectory()) throw new Error('not directory');
    if (!samePath(real, path)) throw new WireError(wire('wireWork.saveRoot.linked', { path }), `지정한 위치(${path})가 링크이거나 다른 폴더를 가리켜서 쓸 수 없어.`);
    return real;
  } catch (error) {
    if (error instanceof WireError) throw error;
    throw new WireError(wire('wireWork.saveRoot.missing', { path }), `지정한 위치(${path})가 없어. 폴더를 먼저 만들거나 외장 디스크를 연결해 줘.`);
  }
}
