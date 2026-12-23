import type { SentFrom, WorktreeView } from '../shared/contracts';
import type { BrowserAction, BrowserCall } from '../shared/preview-agent';
import { isNeutralFolder } from './broad-scope';
import { withinPath } from './path-compare';

/** Check for a connected window, web or phone sender, including immediate scheduled runs and the initiator of an AI instruction chain. Unknown legacy senders return false. */
export function sentRemotely(sentFrom: SentFrom | undefined): boolean {
  const root = sentFrom?.via === 'ai' ? sentFrom.root : sentFrom;
  return root?.via === 'remote' || (root?.via === 'local' && root.remoteRun === true);
}

/**
 * Mark all BrowserCall actions remote for connected window, web or phone requests. Include the sender for board-shot so the desktop can recheck permissions before saving.
 * Only list with candidates includes the chat's assigned port for checking open ports.
 */
export function browserCallExtras(action: BrowserAction, sentFrom: SentFrom | undefined, port: number | undefined): Pick<BrowserCall, 'sentFrom' | 'port' | 'remote'> {
  return {
    ...(sentRemotely(sentFrom) ? { remote: true as const } : {}),
    ...(action.op === 'board-shot' && sentFrom ? { sentFrom } : {}),
    ...(action.op === 'list' && action.candidates === true && port !== undefined ? { port } : {}),
  };
}

/**
 * Match targetOf in browser-panel. Use the registered project directory as key and the worktree's assigned port.
 * Read the port exclusively from WorktreeRecord.port.
 */
export function browserTargetOf(folder: string, projects: Iterable<{ path: string }>, views: Iterable<WorktreeView>): { key: string; port?: number } {
  // Key folderless chats by their neutral directory even when an ancestor such as home is registered as a project.
  if (isNeutralFolder(folder)) return { key: folder };
  const list = [...projects];
  const deepest = (path: string) => list.filter(item => withinPath(item.path, path)).sort((a, b) => b.path.length - a.path.length)[0];
  let found: WorktreeView | undefined;
  for (const record of views) {
    // Isolated copies are excluded from worktrees, matching worktreeForFolder in the UI.
    if (record.stage === 'removed' || record.outOfRoot || record.kind === 'copy' || !withinPath(record.dir, folder)) continue;
    if (!found || record.dir.length > found.dir.length) found = record;
  }
  if (found) return { key: deepest(found.sourceRoot)?.path ?? found.sourceRoot, ...(found.port !== undefined ? { port: found.port } : {}) };
  return { key: deepest(folder)?.path ?? folder };
}
