// Checks that a path about to be trashed still holds what the backend inspected.
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { readFile, readlink } from 'node:fs/promises';
import { gitLinkTarget } from '../backend/link-target';
import type { ProjectTrashApproval } from '../shared/project-files-types';

export async function matchesExpected(path: string, info: Stats, expect: NonNullable<ProjectTrashApproval['expect']>): Promise<boolean> {
  const link = info.isSymbolicLink();
  if (link !== (expect.kind === 'link')) return false;
  const matches = (bytes: Buffer) => bytes.length === expect.size && createHash('sha256').update(bytes).digest('hex') === expect.sha256;
  if (!link) return info.isFile() && matches(await readFile(path));
  const target = await readlink(path);
  // Kept files record the target as the system reports it, snapshots as Git records it.
  return matches(Buffer.from(target)) || matches(Buffer.from(gitLinkTarget(target)));
}
