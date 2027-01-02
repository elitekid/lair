import { app } from 'electron';
import { checkpoints, writeIoError } from '../backend/checkpoint-native';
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
  const deadline = Date.now() + HOST_BROWSE_LIMITS.readMs;
  const query = { value: typeof value === 'string' ? value : '', purpose, home: app.getPath('home'), workspace: workspace ?? '', hidden,
    extensions: ARCHIVE_FILE_EXTENSIONS, limit: HOST_BROWSE_LIMITS.readEntries, shown: HOST_BROWSE_LIMITS.shown, deadline };
  type Entry = { name: string; path: string; kind: 'dir' | 'file'; size?: number };
  type Batch = { code: number; why: { call: string; at: string }; folder: string; parent: string; entries: Entry[]; done: boolean; truncated: boolean };
  const flag = new (checkpoints().PruvCancel)();
  const api = checkpoints() as unknown as {
    desktopBrowseNew(q: typeof query): object;
    desktopBrowseStep(job: object, stop: typeof flag): Promise<Batch>;
  };
  const job = api.desktopBrowseNew(query);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>(resolve => {
    timer = setTimeout(() => { resolve(null); flag.cancel(); }, Math.max(0, deadline - Date.now()));
  });
  const step = () => Promise.race([api.desktopBrowseStep(job, flag), late]);
  try {
    const opened = await step();
    if (!opened) throw doorRefusal('rejected', wire('wireRemote.refuse.folderTimeout'), '그 폴더가 5초 안에 열리지 않았어. 잠시 뒤 다시 해 줘.');
    if (opened.code === 10) throw doorRefusal('not-found', wire('wireRemote.refuse.folderOpenFailed'), '그 폴더를 열 수 없어.');
    if (opened.code === 11) throw doorRefusal('rejected', wire('wireRemote.refuse.noWorkspace'), '연결한 컴퓨터에 앱 작업 폴더가 없어. 연결한 컴퓨터의 설정에서 먼저 정해 줘.');
    if (opened.code === 12) throw doorRefusal('rejected', wire('wireRemote.refuse.newChatOutsideWorkspace'), '새 대화 폴더는 연결한 컴퓨터의 앱 작업 폴더 안에서 골라 줘.');
    if (opened.code) throw writeIoError(opened.code, opened.why.call, opened.why.at);
    const entries: Entry[] = [];
    let truncated = true;
    for (;;) {
      const batch = await step();
      if (!batch) break;
      if (batch.code) throw doorRefusal('rejected', wire('wireRemote.refuse.folderNoPermission'), '이 폴더의 내용을 읽을 권한이 없어.');
      for (const item of batch.entries) {
        if (item.kind === 'dir') delete item.size;
        entries.push(item);
      }
      if (batch.done) { truncated = batch.truncated; break; }
    }
    // Electron's ICU and ICU4X can order Han characters differently.
    const order = new Intl.Collator('ko').compare;
    entries.sort((a, b) => a.kind === b.kind ? order(a.name, b.name) : a.kind === 'dir' ? -1 : 1);
    return { path: opened.folder, parent: opened.parent || null, entries: entries.slice(0, HOST_BROWSE_LIMITS.shown), truncated };
  } finally { clearTimeout(timer); }
}
