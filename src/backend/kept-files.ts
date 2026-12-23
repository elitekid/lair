import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, readlink, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { KeptState } from '../shared/session-run';
import { MAX_FILE_BYTES } from './checkpoint-size-policy';

const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const safeId = (id: string): boolean => /^[a-z\d_-][a-z\d._-]*$/i.test(id) && !id.endsWith('.') && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(id);

function relativePath(dir: string, path: string): string | undefined {
  if (!path || path.includes('\0') || path.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) return undefined;
  const rel = relative(dir, resolve(dir, path));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

/** Never follow intermediate directory links. Allow missing parents for new file paths. */
export async function keptPath(dir: string, path: string): Promise<string | undefined> {
  const rel = relativePath(dir, path);
  if (!rel) return undefined;
  try {
    let parent = dir;
    for (const part of rel.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if ((await lstat(parent)).isSymbolicLink()) return undefined;
    }
    return rel;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? rel : undefined;
  }
}

type Probe = { state: KeptState; bytes?: Buffer };
const unreadable = (): Probe => ({ state: { kind: 'skipped', why: 'unreadable' } });

export class KeptFileStore {
  constructor(private readonly root: string) {}

  async probe(dir: string, path: string): Promise<{ state: KeptState; bytes?: Buffer }> {
    const rel = relativePath(dir, path);
    return rel ? await this.inspect(dir, rel) ?? unreadable() : unreadable();
  }

  // Preserve the link contents themselves without reading another tree through intermediate directory links.
  private async inspect(dir: string, rel: string): Promise<Probe | undefined> {
    try {
      if (!await keptPath(dir, rel)) return undefined;
      const path = join(dir, rel);
      const info = await lstat(path);
      let bytes: Buffer;
      let kind: 'file' | 'exec' | 'link';
      if (info.isSymbolicLink()) {
        kind = 'link';
        bytes = await readlink(path, { encoding: 'buffer' });
      } else {
        if (!info.isFile()) return { state: { kind: 'skipped', why: 'notFile' } };
        if (info.size > MAX_FILE_BYTES) return { state: { kind: 'skipped', why: 'tooBig' } };
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) return unreadable();
          if (stat.size > MAX_FILE_BYTES) return { state: { kind: 'skipped', why: 'tooBig' } };
          kind = stat.mode & 0o111 ? 'exec' : 'file';
          bytes = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) return unreadable();
            offset += bytesRead;
          }
          const end = await handle.stat();
          if (end.size !== stat.size || end.ctimeMs !== stat.ctimeMs) return unreadable();
        } finally { await handle.close(); }
      }
      return { state: { kind, blob: digest(bytes), size: bytes.length }, bytes };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: { kind: 'absent' } } : unreadable();
    }
  }

  async read(sessionId: string, blob: string): Promise<Buffer | undefined> {
    if (!safeId(sessionId) || !/^[a-f0-9]{64}$/.test(blob)) return undefined;
    try {
      const dir = join(this.root, sessionId);
      if (!(await lstat(dir)).isDirectory()) return undefined;
      const file = join(dir, blob);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
      const bytes = await readFile(file);
      return digest(bytes) === blob ? bytes : undefined;
    } catch { return undefined; }
  }

  async prune(liveSessions: ReadonlySet<string>, startedAt: number): Promise<void> {
    for (const entry of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || liveSessions.has(entry.name)) continue;
      const dir = join(this.root, entry.name);
      const info = await lstat(dir).catch(() => undefined);
      if (info?.isDirectory() && info.mtimeMs < startedAt && info.birthtimeMs < startedAt) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
}
