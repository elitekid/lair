// Git deduplicates new objects within a repository. Count legacy repository hard links only once when measuring usage.
import { lstat, mkdir, readdir, rename, statfs } from 'node:fs/promises';
import { join } from 'node:path';

export const STORE_LIMIT_BYTES = 3 * 1024 ** 3;
export const SIZE_CHECK_MS = 10 * 60_000;
const FANOUT = 24;

// Legacy names have no suffix. New indexes pair with temporary object directories by key.
export function checkpointScratch(repo: string, hash = '') {
  const suffix = hash ? '-' + hash : '';
  return { indexFile: join(repo, 'lair-index' + suffix), incoming: join(repo, 'lair-incoming' + suffix) };
}

export function scratchName(name: string) {
  const match = /^lair-(index|incoming)(?:-([a-f0-9]{16}))?$/.exec(name);
  return match && { kind: match[1], hash: match[2] };
}

type File = { bytes: number; inode?: string };
const allocated = (size: number, blocks: number) => Math.max(size, (blocks || 0) * 512);

// Bound async calls and memory to one directory at a time even for large existing archives.
async function walk(root: string, visit: (file: File) => void, skipIncoming = false): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (let i = 0; i < entries.length; i += FANOUT) {
    await Promise.all(entries.slice(i, i + FANOUT).filter(e => !e.isDirectory()).map(async entry => {
      const path = join(root, entry.name);
      const stat = await lstat(path, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (stat) visit({ bytes: allocated(Number(stat.size), Number(stat.blocks)),
        inode: stat.isFile() && stat.nlink > 1n && stat.ino ? `${stat.dev}:${stat.ino}` : undefined });
    }));
  }
  for (const entry of entries) if (entry.isDirectory() && !(skipIncoming && scratchName(entry.name)?.kind === 'incoming')) {
    await walk(join(root, entry.name), visit);
  }
}

export async function placeBytes(dir: string): Promise<number> {
  let bytes = 0;
  await walk(dir, file => { bytes += file.bytes; });
  return bytes;
}

export class CheckpointObjects {
  private readonly usage = new Map<string, { bytes: number; linked: File[] }>();
  private readonly publishedRepos = new Map<string, number>();
  private readonly dirty = new Set<string>();
  private reserved = 0;
  private publishedBytes = 0;
  private checkedAt = 0;
  private checking?: Promise<void>;
  bytes = 0;
  limit = STORE_LIMIT_BYTES;
  free = Infinity;

  constructor(private readonly root: string) {}

  // Shared by periodic cleanup and first save. Remeasure missing directories on the next call.
  refreshLimit(afterWriteFailure = false): Promise<void> {
    if (!afterWriteFailure && Date.now() - this.checkedAt < SIZE_CHECK_MS) return Promise.resolve();
    return this.checking ??= statfs(this.root).then(stat => {
      this.free = stat.bavail * stat.bsize;
      this.limit = Math.min(STORE_LIMIT_BYTES, Math.floor(this.free / 10));
      this.checkedAt = Date.now();
    }).catch(() => { this.checkedAt = Date.now() - SIZE_CHECK_MS + 10_000; }).finally(() => { this.checking = undefined; });
  }

  // Apply exclusions before Git selects candidates and keep them even if the snapshot is later rejected.
  chargeExclude(repo: string, growth: number): void {
    const usage = this.usage.get(repo) ?? { bytes: 0, linked: [] };
    growth = Math.max(-usage.bytes, growth);
    usage.bytes += growth;
    this.usage.set(repo, usage);
    this.bytes += growth;
  }

  published(repo: string): boolean {
    return this.publishedRepos.has(repo);
  }

  end(repo: string): void {
    this.reserved -= this.publishedRepos.get(repo) ?? 0;
    this.publishedRepos.delete(repo);
  }

  async reconcile(): Promise<boolean> {
    for (const repo of [...this.dirty]) await this.measure(repo);
    return !this.dirty.size;
  }

  // Measurement leaves saves unlocked. Preserve incremental counts for repositories written during traversal.
  async measure(only?: string): Promise<number> {
    const repos = only ? [only] : (await readdir(this.root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name)).map(entry => join(this.root, entry.name));
    for (const repo of repos) {
      this.dirty.add(repo);
      // A scan started immediately after reservation may see only some files being moved.
      if (this.published(repo)) continue;
      let bytes = 0;
      const linked: File[] = [];
      const start = this.usage.get(repo)?.bytes;
      try {
        await walk(repo, file => {
          if (file.inode) linked.push(file);
          else bytes += file.bytes;
        }, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          // Complete the initial scan, then remeasure only repositories with uncertain totals.
          if (only) throw error;
          continue;
        }
        if (await lstat(repo).then(() => true, () => false)) continue;
        if (start === this.usage.get(repo)?.bytes) {
          this.usage.delete(repo);
          this.dirty.delete(repo);
        }
        continue;
      }
      if (!this.published(repo) && start === this.usage.get(repo)?.bytes) {
        this.usage.set(repo, { bytes, linked });
        this.dirty.delete(repo);
      }
    }
    return this.recount();
  }

  private recount(): number {
    const seen = new Set<string>();
    let total = 0;
    for (const { bytes, linked } of this.usage.values()) {
      total += bytes;
      for (const file of linked) {
        if (!seen.has(file.inode!)) total += file.bytes;
        seen.add(file.inode!);
      }
    }
    this.bytes = total;
    return total;
  }

  /** Compare only guaranteed space and new objects against the budget so reclaimable history cannot block saves. */
  async publish(repo: string, incoming: string, indexFile: string, oldIndex: number, combinedSize?: () => Promise<number>): Promise<number | undefined> {
    const bytes = await placeBytes(incoming);
    const index = await lstat(indexFile).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const extra = bytes + 16 * 1024 + (oldIndex ? 0 : 256 * 1024)
      + Math.max(0, (index ? allocated(index.size, index.blocks) : 0) - oldIndex);
    if (combinedSize && this.bytes + extra > this.limit) {
      if (extra > this.limit) return undefined;
      const pending = this.reserved;
      const start = this.publishedBytes;
      const combined = await combinedSize();
      // The union includes new content. Add index and ref reservations separately.
      const projected = Math.max(combined, bytes) + (extra - bytes);
      if (projected + pending + (this.publishedBytes - start) > this.limit) return undefined;
    }
    // Reserve before the next await so concurrent repositories cannot claim the same free space.
    this.publishedRepos.set(repo, extra);
    this.reserved += extra;
    this.publishedBytes += extra;
    const usage = this.usage.get(repo) ?? { bytes: 0, linked: [] };
    usage.bytes += extra;
    this.usage.set(repo, usage);
    this.bytes += extra;
    for (const dir of await readdir(incoming)) {
      const dest = join(repo, 'objects', dir);
      await mkdir(dest, { recursive: true });
      const src = join(incoming, dir);
      const names = await readdir(src);
      for (let i = 0; i < names.length; i += FANOUT) {
        await Promise.all(names.slice(i, i + FANOUT).map(name => rename(join(src, name), join(dest, name))));
      }
    }
    return extra;
  }
}
