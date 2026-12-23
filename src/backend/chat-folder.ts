import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import type { Session } from '../shared/contracts';
import { chatRefPlain } from '../shared/chat-ref';
import { message } from './requests/common';
import { samePath } from './path-compare';
import { realFolderName } from './workspace';
import { wireReason } from './wire-reason';
import { copySession } from './turn-detail';

/** Directory directly under the app workspace root that contains chat folders. */
export const CHAT_FOLDER_PARENT = 'Lair Chats';
/** Keep existing legacy directories. Use a language-independent name for new ones. */
export const LEGACY_CHAT_FOLDER_PARENT = 'Lair 대화';

/** Service values and functions required for chat folder handling. */
export interface ChatFolderDeps {
  /** Read the current app workspace root on every call. */
  workspacePath(): string | null | undefined;
  /** Registered project paths. */
  projectPaths(): string[];
  /** Currently open chats. */
  sessions(): Iterable<Session>;
  /** Save a single chat. */
  save(session: Session): void;
  changed(): void;
  noticeWith(text: string, i18n: WireText): string;
}

export interface ChatFolders {
  isChatFolderRoot(path: string): boolean;
  makeChatFolder(session: Session, text: string): Promise<string | undefined>;
}

export function createChatFolders(deps: ChatFolderDeps): ChatFolders {
  /** Create chat folders only at the app workspace root when no registered project shares its real path. */
  function isChatFolderRoot(path: string): boolean {
    const root = deps.workspacePath();
    if (!root) return false;
    const real = (value: string): string => { try { return realpathSync(value); } catch { return resolve(value); } };
    const realRoot = real(root);
    if (!samePath(realRoot, real(path))) return false;
    return !deps.projectPaths().some(item => samePath(realRoot, real(item)));
  }

  /**
   * On first request acceptance, atomically create <root>/Lair Chats/<date> <request excerpt> as the chat workspace. Honor an existing or reserved legacy parent name.
   * Save the intended path before creation. On failure continue at the root, store the reason and return a notification.
   */
  async function makeChatFolder(session: Session, text: string): Promise<string | undefined> {
    const reserve = session.chatFolder;
    if (!reserve || reserve.made || reserve.fallback !== undefined) return undefined;
    if (session.temporary || session.terminal || session.isolation || session.worktreeId || session.branch || session.projectPath !== reserve.root) return undefined;
    const save = (chatFolder: NonNullable<Session['chatFolder']>, projectPath: string) => {
      const next = copySession(session);
      next.chatFolder = chatFolder;
      next.projectPath = projectPath;
      deps.save(next);
      session.chatFolder = chatFolder;
      session.projectPath = projectPath;
      deps.changed();
    };
    try {
      const realRoot = await realpath(reserve.root);
      // Preserve the reserved path's parent name. Otherwise use the legacy name only if that directory exists.
      const reservedParent = reserve.path ? basename(dirname(reserve.path)) : undefined;
      const parentName = reservedParent === CHAT_FOLDER_PARENT || reservedParent === LEGACY_CHAT_FOLDER_PARENT ? reservedParent
        : (await lstat(join(reserve.root, LEGACY_CHAT_FOLDER_PARENT)).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; })) ? LEGACY_CHAT_FOLDER_PARENT : CHAT_FOLDER_PARENT;
      const parent = join(reserve.root, parentName);
      const info = await lstat(parent).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
      if (!info) await mkdir(parent).catch(async (error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      const checked = info ?? await lstat(parent);
      if (checked.isSymbolicLink() || !checked.isDirectory()) throw new WireError(wire('wireWork.notice.chatFolderParentInvalid', { name: parentName }), `'${parentName}'가 폴더가 아니거나 링크야.`);
      const day = new Date();
      const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      const piece = Array.from(chatRefPlain(text).replace(/[\r\n]+/g, ' ')).slice(0, 24).join('').trim();
      const reserved = reserve.path;
      const first = reserved ?? join(parent, `${date} ${piece ? realFolderName(piece) : '대화'}`);
      const base = basename(first);
      // Skip paths reserved or used by other chats so identical first messages on the same day cannot share an empty directory.
      const claimed = (path: string) => [...deps.sessions()].some(other => other.id !== session.id && (other.chatFolder?.path === path || other.projectPath === path));
      for (let n = 1; n <= 50; n++) {
        const path = n === 1 ? first : join(parent, `${base} ${n}`);
        if (claimed(path)) continue;
        if (session.chatFolder?.path !== path) save({ root: reserve.root, path }, session.projectPath);
        let usable = false;
        try { await mkdir(path); usable = true; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          // Reuse an empty directory created by this reservation before a retry or restart.
          if (path === reserved) {
            const found = await lstat(path).catch(() => undefined);
            usable = Boolean(found && found.isDirectory() && !found.isSymbolicLink() && (await readdir(path)).length === 0);
          }
        }
        if (!usable) continue;
        const real = await realpath(path);
        if (!samePath(join(realRoot, parentName, basename(path)), real)) throw new WireError(wire('wireWork.notice.chatFolderNotExpected'), '만든 폴더가 예상한 자리가 아니야.');
        save({ root: reserve.root, path, made: true }, path);
        return deps.noticeWith(`이 대화의 폴더를 만들었어: ${path}`, wire('wireWork.notice.chatFolderMade', { path }));
      }
      throw new WireError(wire('wireWork.notice.chatFolderTooMany'), '같은 이름의 폴더가 너무 많아.');
    } catch (error) {
      const reason = message(error).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
      const shown = wireReason(error);
      const args = { reason: shown.reason.slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''), reasonEn: shown.reasonEn.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') };
      save({ root: reserve.root, ...(session.chatFolder?.path ? { path: session.chatFolder.path } : {}), fallback: reason }, reserve.root);
      return deps.noticeWith(`대화 폴더를 만들지 못해 작업 폴더 그대로에서 시작했어. ${reason}`, wire('wireWork.notice.chatFolderFailed', args));
    }
  }

  return { isChatFolderRoot, makeChatFolder };
}
