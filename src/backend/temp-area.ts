import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { wire, WireError } from '../shared/i18n/wire';

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

function requireUuid(value: string, key: 'wireWork.tempArea.bootIdInvalid' | 'wireRequests.service.sessionIdInvalid', label: string): void {
  if (typeof value !== 'string' || !UUID.test(value)) throw new WireError(wire(key), `${label} 번호가 올바르지 않아.`);
}

/** Check whether a real path lies strictly below parent. Compare components without normalizing case or spelling. */
function strictlyBelow(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Dedicated file storage for temporary conversations.
 * Create <temp>/lair-temp-<data directory hash>/<boot ID>/ with mode 0700. FileAccess stores copies beneath it
 * as attachments/<session>/<attachment>/<name>. Clean up previous startup directories on restart.
 * Mode 0700 does not guarantee access restrictions on Windows, where enforcement is unverified. Check ownership and permissions only on POSIX.
 */
export class TempArea {
  readonly root: string;
  private readonly parent: string;
  private readonly bootId: string;

  constructor(dataDirectory: string, bootId: string, base: string = tmpdir()) {
    requireUuid(bootId, 'wireWork.tempArea.bootIdInvalid', '기동');
    if (!isAbsolute(dataDirectory) || !isAbsolute(base)) throw new WireError(wire('wireWork.tempArea.absolutePathRequired'), '임시 보관소의 전체 경로가 필요해.');
    const hash = createHash('sha256').update(realpathSync(dataDirectory)).digest('hex').slice(0, 16);
    this.bootId = bootId;
    this.parent = join(realpathSync(base), `lair-temp-${hash}`);
    this.root = join(this.parent, bootId);
  }

  /** Create root and its parent with mode 0700. For existing paths require owned directories with mode 0700 and no links or throw. */
  async ensure(): Promise<string> {
    for (const path of [this.parent, this.root]) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      await this.check(path);
    }
    return this.root;
  }

  private async check(path: string): Promise<void> {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new WireError(wire('wireWork.tempArea.notFolder'), '임시 보관소 위치가 폴더가 아니거나 링크야.');
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new WireError(wire('wireWork.tempArea.ownerMismatch'), '임시 보관소 폴더의 소유자가 달라.');
      if ((info.mode & 0o777) !== 0o700) throw new WireError(wire('wireWork.tempArea.badMode'), '임시 보관소 폴더의 권한이 0700 이 아니야.');
    }
    if (await realpath(path) !== path) throw new WireError(wire('wireWork.tempArea.realPathMismatch'), '임시 보관소의 실제 위치가 달라.');
  }

  sessionDirectory(sessionId: string): string {
    requireUuid(sessionId, 'wireRequests.service.sessionIdInvalid', '대화');
    return join(this.root, 'attachments', sessionId);
  }

  /** Remove the conversation's copy directory. Treat absence as success and throw on other failures. also cleans external session directories such as neutral directories for folderless temporary chats. */
  async removeSession(sessionId: string, also?: () => Promise<void>): Promise<void> {
    await this.removeBelow(this.root, this.sessionDirectory(sessionId));
    await also?.();
  }

  /** Remove prior startup directories except the current one. Stay within the same hash directory. */
  async sweepPrevious(): Promise<{ removed: string[]; failed: Array<{ path: string; reason: string }> }> {
    const removed: string[] = [];
    const failed: Array<{ path: string; reason: string }> = [];
    let names: string[];
    try { await this.check(this.parent); names = await readdir(this.parent); }
    catch (error) {
      if (missing(error)) return { removed, failed };
      throw error;
    }
    for (const name of names) {
      if (name === this.bootId) continue;
      const path = join(this.parent, name);
      try {
        const info = await lstat(path);
        if (process.platform !== 'win32' && typeof process.getuid === 'function' && info.uid !== process.getuid()) {
          throw new Error('소유자가 달라 지우지 않았어.');
        }
        await this.removeBelow(this.parent, path);
        removed.push(path);
      } catch (error) { failed.push({ path, reason: error instanceof Error ? error.message : String(error) }); }
    }
    return { removed, failed };
  }

  /** Run sweepPrevious and report only failing paths without conversation contents. Never propagate exceptions. */
  async sweepPreviousLogged(report: (text: string) => void): Promise<void> {
    try {
      const swept = await this.sweepPrevious();
      for (const item of swept.failed) report(`지난 임시 보관소를 지우지 못했습니다: ${item.path}`);
    } catch { report(`지난 임시 보관소를 확인하지 못했습니다: ${this.root}`); }
  }

  /** Remove the entire current startup directory on clean shutdown. */
  async removeAll(): Promise<void> {
    await this.removeBelow(this.parent, this.root);
  }

  /** Delete only real paths strictly under boundary. For a final link delete only the link without following it. */
  private async removeBelow(boundary: string, target: string): Promise<void> {
    if (!strictlyBelow(boundary, target)) throw new Error('임시 보관소 밖의 경로는 지우지 않아.');
    let info;
    try { info = await lstat(target); } catch (error) { if (missing(error)) return; throw error; }
    if (!info.isSymbolicLink()) {
      // Skip deletion if a link redirects the path elsewhere.
      if (!strictlyBelow(await realpath(boundary), await realpath(target))) throw new WireError(wire('wireWork.tempArea.realPathOutside'), '임시 보관소 밖의 실제 경로는 지우지 않아.');
    }
    await rm(target, { recursive: true, force: false });
  }
}
