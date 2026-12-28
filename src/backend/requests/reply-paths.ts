// Screen request deciding which written paths are drawn as links: those that a click would open now.
import { wireOf, type WireText } from '../../shared/i18n/wire';
import { outsideFolder, resolvedTarget, type FileTargetDeps } from '../file-targets';
import { expandPathGroups } from '../reply-paths';
import { locateCache, openableFolder, type LocateCache } from '../reply-locate';
import type { ReplyPathItem, ReplyPathState } from '../../shared/requests/reply-paths';
import type { AppRequestHandlers } from './types';

/** Paths checked side by side. */
const PARALLEL = 4;

/** What one request shares between its paths. insideOnly is set for a remote caller that may not open files outside the workspace. */
interface Check { deps: FileTargetDeps; sessionId: string; insideOnly: boolean; cache: LocateCache }

interface Opened { state: boolean | 'folder'; reason?: WireText }

/** Names written like a file or an explicit folder. Missing words such as docs or a command line are left plain without a reason. */
const NAMES_A_FILE = /\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}$|[\\/]$/;
const COMMAND_LIKE = /^[^\\/]*\s[^\\/]*$/;
/** Library names such as Node.js or Node.js/Express.js look like files, so a missing one stays plain too. */
const LIBRARY_NAMES = /^[^\\/]+\.js(?:[\\/][^\\/]+\.js)*$/i;

/** The reason shown beside a path that does not open. A connected computer limited to the workspace gets none: it would tell what exists outside. */
function refusal({ insideOnly }: Check, item: ReplyPathItem, error: unknown): WireText | undefined {
  const text = insideOnly ? undefined : wireOf(error);
  if (text?.key === 'wireExtra.files.replyPathMissing' && (!NAMES_A_FILE.test(item.path) || COMMAND_LIKE.test(item.path) || LIBRARY_NAMES.test(item.path))) return undefined;
  return text;
}

/** Runs the same resolution and file checks as opening the link. */
async function opens(check: Check, item: ReplyPathItem): Promise<Opened> {
  const { deps, sessionId, insideOnly, cache } = check;
  const allowed = (outside: boolean, state: true | 'folder'): Opened => ({ state: insideOnly && outside ? false : state });
  try {
    const target = { sessionId, turnId: item.turnId, replyPath: item.path, ...(item.delegationId ? { delegationId: item.delegationId } : {}) };
    const resolved = await resolvedTarget(deps, target, true, false, cache);
    if (await openableFolder(resolved.file.path, deps.dataDir())) return allowed(insideOnly && outsideFolder(deps, resolved.file.path), 'folder');
    const info = await deps.files(resolved.sessionId).info(resolved.root ?? deps.fileRoot(resolved.file), resolved.sessionId, resolved.file);
    return allowed(info.outside === true, true);
  } catch (error) { return { state: false, reason: refusal(check, item, error) }; }
}

async function stateOf(check: Check, item: ReplyPathItem): Promise<{ state: ReplyPathState; reason: WireText | null }> {
  const own = await opens(check, item);
  if (own.state) return { state: own.state, reason: null };
  const found: string[] = [];
  for (const path of expandPathGroups(item.path)) if ((await opens(check, { ...item, path })).state) found.push(path);
  return found.length ? { state: found, reason: null } : { state: false, reason: own.reason ?? null };
}

export function replyPathHandlers(deps: FileTargetDeps): AppRequestHandlers<'reply-paths-check'> {
  return {
    'reply-paths-check': async (r, remote) => {
      const check: Check = { deps, sessionId: r.sessionId, insideOnly: remote && r.remoteOutsideOk === false, cache: locateCache() };
      const states: ReplyPathState[] = new Array(r.items.length);
      const reasons: (WireText | null)[] = new Array(r.items.length);
      let next = 0;
      const work = async () => {
        while (next < r.items.length) {
          const at = next++;
          ({ state: states[at], reason: reasons[at] } = await stateOf(check, r.items[at]));
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, r.items.length) }, work));
      return { states, reasons };
    },
  };
}
