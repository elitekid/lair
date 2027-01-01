// Checks that a path about to be trashed still holds what the backend inspected.
import { checkpoints, writeIoError } from '../backend/checkpoint-native';
import type { ProjectTrashApproval } from '../shared/project-files-types';

export async function checkTrash(path: string, approval: ProjectTrashApproval): Promise<number> {
  const { expect } = approval;
  const query = { path, parent: approval.parentReal, dev: approval.dev, ino: approval.ino,
    expected: !!expect, link: expect?.kind === 'link',
    size: expect?.size ?? 0, sha: expect?.sha256 ?? '' };
  type Api = { desktopTrash(q: typeof query): Promise<{ code: number; why: { call: string; at: string } }> };
  const { code, why } = await (checkpoints() as unknown as Api).desktopTrash(query);
  if (why.call) throw writeIoError(code, why.call, why.at);
  return code;
}
