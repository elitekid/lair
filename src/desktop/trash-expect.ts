// Checks that a path about to be trashed still holds what the backend inspected.
import type { Stats } from 'node:fs';
import { checkpoints, writeIoError } from '../backend/checkpoint-native';
import type { ProjectTrashApproval } from '../shared/project-files-types';

export async function checkTrash(path: string, info: Stats | null, expect: ProjectTrashApproval['expect'], approval?: ProjectTrashApproval): Promise<number> {
  const query = { path, approval: !!approval, parent: approval?.parentReal ?? '', dev: approval?.dev ?? 0, ino: approval?.ino ?? 0,
    kind: info?.isSymbolicLink() ? 3 : info?.isFile() ? 1 : 0, expected: !!expect, link: expect?.kind === 'link',
    size: expect?.size ?? 0, sha: expect?.sha256 ?? '' };
  type Api = { desktopTrash(q: typeof query): Promise<{ code: number; why: { call: string; at: string } }> };
  const { code, why } = await (checkpoints() as unknown as Api).desktopTrash(query);
  if (why.call) throw writeIoError(code, why.call, why.at);
  return code;
}

export async function matchesExpected(path: string, info: Stats, expect: NonNullable<ProjectTrashApproval['expect']>): Promise<boolean> {
  return await checkTrash(path, info, expect) === 0;
}
