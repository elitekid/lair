// Screen request deciding which written paths are drawn as links: those that a click would open now.
import { outsideFolder, resolvedTarget, type FileTargetDeps } from '../file-targets';
import { expandPathGroups } from '../reply-paths';
import { locateCache, openableFolder, type LocateCache } from '../reply-locate';
import type { ReplyPathItem, ReplyPathState } from '../../shared/requests/reply-paths';
import type { AppRequestHandlers } from './types';

/** Paths checked side by side. */
const PARALLEL = 4;

/** What one request shares between its paths. insideOnly is set for a remote caller that may not open files outside the workspace. */
interface Check { deps: FileTargetDeps; sessionId: string; insideOnly: boolean; cache: LocateCache }

/** Runs the same resolution and file checks as opening the link. */
async function opens({ deps, sessionId, insideOnly, cache }: Check, item: ReplyPathItem): Promise<boolean | 'folder'> {
  try {
    const target = { sessionId, turnId: item.turnId, replyPath: item.path, ...(item.delegationId ? { delegationId: item.delegationId } : {}) };
    const resolved = await resolvedTarget(deps, target, true, false, cache);
    if (await openableFolder(resolved.file.path, deps.dataDir())) return insideOnly && outsideFolder(deps, resolved.file.path) ? false : 'folder';
    const info = await deps.files(resolved.sessionId).info(resolved.root ?? deps.fileRoot(resolved.file), resolved.sessionId, resolved.file);
    return !(insideOnly && info.outside);
  } catch { return false; }
}

async function stateOf(check: Check, item: ReplyPathItem): Promise<ReplyPathState> {
  const own = await opens(check, item);
  if (own) return own;
  const found: string[] = [];
  for (const path of expandPathGroups(item.path)) if (await opens(check, { ...item, path })) found.push(path);
  return found.length ? found : false;
}

export function replyPathHandlers(deps: FileTargetDeps): AppRequestHandlers<'reply-paths-check'> {
  return {
    'reply-paths-check': async (r, remote) => {
      const check: Check = { deps, sessionId: r.sessionId, insideOnly: remote && r.remoteOutsideOk === false, cache: locateCache() };
      const states: ReplyPathState[] = new Array(r.items.length);
      let next = 0;
      const work = async () => {
        while (next < r.items.length) {
          const at = next++;
          states[at] = await stateOf(check, r.items[at]);
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, r.items.length) }, work));
      return { states };
    },
  };
}
