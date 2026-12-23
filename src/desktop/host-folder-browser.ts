import { app } from 'electron';
import { dirname, extname, isAbsolute, join, sep } from 'node:path';
import { readdir as readdirAsync, realpath as realpathAsync, stat as statAsync } from 'node:fs/promises';
import type { HostPickPurpose } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { wireRefusal as doorRefusal } from '../host/remote-channels/common';
import { ARCHIVE_FILE_EXTENSIONS, HOST_BROWSE_LIMITS } from '../host/remote-channels/files';

/** Start at the host home directory and return up to 500 non-hidden folders sorted by name. */
/**
 * For pc.browse, restrict new chats to the app workspace. Other purposes use the same scope as the picker.
 * Only imports show hidden entries and start in the production Lair conversations folder, like local imports.
 */
export async function browseHostFolder(value: unknown, purpose: HostPickPurpose, workspace: string | null, hidden = false): Promise<{ path: string; parent: string | null; entries: Array<{ name: string; path: string; kind: 'dir' | 'file'; size?: number }>; truncated: boolean }> {
  // Browse asynchronously to keep the main process responsive. Report truncation after 5 seconds.
  // Stop at the deadline even if a slow volume is still reading. Discard late results.
  const deadline = Date.now() + HOST_BROWSE_LIMITS.readMs;
  const LATE = Symbol('late');
  const within = <T,>(work: Promise<T>): Promise<T | typeof LATE> => {
    // Handle reads that reject after the deadline.
    work.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<typeof LATE>(resolve => { timer = setTimeout(() => resolve(LATE), Math.max(0, deadline - Date.now())); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };
  // Apply the same deadline to starting directory and workspace checks. Reject if an unresponsive mount prevents validation.
  const slow = () => doorRefusal('rejected', wire('wireRemote.refuse.folderTimeout'), '그 폴더가 5초 안에 열리지 않았어. 잠시 뒤 다시 해 줘.');
  const lairSessions = join(app.getPath('home'), '.lair', 'lair-sessions');
  // Fall back to home only if the production conversations folder is confirmed missing. Reject on timeout.
  const hasSessions = purpose === 'import' ? await within(statAsync(lairSessions).then(() => true, () => false)) : false;
  if (hasSessions === LATE) throw slow();
  const home = hasSessions ? lairSessions : purpose === 'new-chat' && workspace ? workspace : app.getPath('home');
  const start = typeof value === 'string' && isAbsolute(value) ? value : home;
  const opened = await within(realpathAsync(start).then(async path => (await statAsync(path)).isDirectory() ? path : null, () => null));
  if (opened === LATE) throw slow();
  if (opened === null) throw doorRefusal('not-found', wire('wireRemote.refuse.folderOpenFailed'), '그 폴더를 열 수 없어.');
  const folder = opened;
  let root: string | null = null;
  if (purpose === 'new-chat') {
    if (!workspace) throw doorRefusal('rejected', wire('wireRemote.refuse.noWorkspace'), '연결한 컴퓨터에 앱 작업 폴더가 없어. 연결한 컴퓨터의 설정에서 먼저 정해 줘.');
    const real = await within(realpathAsync(workspace));
    if (real === LATE) throw slow();
    root = real;
    if (folder !== root && !folder.startsWith(root + sep)) throw doorRefusal('rejected', wire('wireRemote.refuse.newChatOutsideWorkspace'), '새 대화 폴더는 연결한 컴퓨터의 앱 작업 폴더 안에서 골라 줘.');
  }
  // Show files after folders only for PC attachments (files, attach.pcFiles) and allowed archive extensions (archive).
  const fileShown = (name: string): boolean => purpose === 'files' || (purpose === 'archive' && (ARCHIVE_FILE_EXTENSIONS as readonly string[]).includes(extname(name).slice(1).toLowerCase()));
  const names: string[] = [];
  const files: Array<{ name: string; size: number }> = [];
  let listed;
  try { listed = await within(readdirAsync(folder, { withFileTypes: true })); }
  catch { throw doorRefusal('rejected', wire('wireRemote.refuse.folderNoPermission'), '이 폴더의 내용을 읽을 권한이 없어.'); }
  let late = listed === LATE;
  // Filter and sort only the first 20,000 entries to bound synchronous main-process work. Report truncation above that limit.
  // Track count truncation separately from timeouts. Check all selected entries while time remains.
  const LIST_MAX = HOST_BROWSE_LIMITS.readEntries;
  const seen = listed === LATE ? [] : listed;
  const many = seen.length > LIST_MAX;
  // Check link targets and file sizes in batches of 64.
  const checks: Array<{ name: string; link: boolean }> = [];
  for (const entry of seen.slice(0, LIST_MAX)) {
    if (entry.name.startsWith('.') && purpose !== 'import' && !hidden) continue;
    if (entry.isDirectory()) names.push(entry.name);
    else if (entry.isSymbolicLink()) checks.push({ name: entry.name, link: true });
    else if (entry.isFile() && fileShown(entry.name)) checks.push({ name: entry.name, link: false });
  }
  for (let index = 0; index < checks.length && !late; index += 64) {
    const batch = checks.slice(index, index + 64);
    const infos = await within(Promise.all(batch.map(item => statAsync(join(folder, item.name)).catch(() => null))));
    if (infos === LATE) { late = true; break; }
    batch.forEach((item, at) => {
      const info = infos[at];
      if (info?.isDirectory() && item.link) names.push(item.name);
      else if (info?.isFile() && fileShown(item.name) && files.length <= 2000) files.push({ name: item.name, size: info.size });
    });
  }
  const order = new Intl.Collator('ko').compare;
  names.sort(order);
  files.sort((a, b) => order(a.name, b.name));
  const parent = dirname(folder);
  const entries = [...names.map(name => ({ name, path: join(folder, name), kind: 'dir' as const })),
    ...files.map(item => ({ name: item.name, path: join(folder, item.name), kind: 'file' as const, size: item.size }))];
  return { path: folder, parent: parent === folder || folder === root ? null : parent, entries: entries.slice(0, HOST_BROWSE_LIMITS.shown), truncated: late || many || entries.length > HOST_BROWSE_LIMITS.shown };
}
