import type { Project, SessionSummary } from '../shared/contracts.js';

/** Where a new terminal opens. With noFolder an engine terminal gets its own neutral folder; path may still name a chat's neutral folder for a shell. */
export interface SetTerminalDest { path: string; noFolder?: true; projectId?: string }

/**
 * A new terminal follows the pane set, never the selected pane or the last picked folder.
 * The set's one lead chat (a chat with sub-chats) decides; else the project shared by every chat in the set; else no project and no folder.
 */
export function setTerminalDest(chatIds: readonly string[], sessions: readonly SessionSummary[], projects: readonly Project[]): SetTerminalDest {
  const byId = new Map(sessions.map(item => [item.id, item]));
  const parents = new Set(sessions.flatMap(item => item.parentId ? [item.parentId] : []));
  const chats = chatIds.flatMap(id => byId.get(id) ?? []);
  const leads = new Set(chats.filter(chat => parents.has(chat.id)));
  // A sub-chat with its own sub-chats belongs to the lead above it.
  const top = [...leads].filter(chat => {
    const seen = new Set<string>();
    for (let id = chat.parentId; id && !seen.has(id); id = byId.get(id)?.parentId) {
      seen.add(id);
      const above = byId.get(id);
      if (above && leads.has(above)) return false;
    }
    return true;
  });
  if (top.length === 1) {
    const lead = top[0];
    return { path: lead.projectPath, ...(lead.noFolder ? { noFolder: true as const } : {}), ...(lead.projectId ? { projectId: lead.projectId } : {}) };
  }
  const shared = !top.length && chats.length && chats.every(chat => chat.projectId === chats[0].projectId) ? chats[0].projectId : undefined;
  const project = shared ? projects.find(item => item.id === shared) : undefined;
  return project ? { path: project.path, projectId: project.id } : { path: '', noFolder: true };
}
