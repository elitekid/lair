// Compute list-chat-folder-projects candidates from registered projects, chat folders and new folder location history without writes.
import type { ChatFolderProjectCandidate, ChatFolderProjectsInspection, Project, SessionFolder } from '../shared/contracts';
import { within } from './workspace';

/**
 * For the startup prompt, require the registered project's canonical path string to match a chat folder path exactly
 * and appear in new folder location history. Leave removal to remove-project.
 */
export function chatFolderProjectCandidates(projects: Iterable<Project>, folders: Iterable<SessionFolder>, history: string[]): ChatFolderProjectsInspection {
  const candidates: ChatFolderProjectCandidate[] = [];
  const folderList = [...folders];
  for (const project of [...projects].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) {
    const folder = folderList.find(item => item.path === project.path);
    if (folder && history.some(root => within(root, project.path))) {
      candidates.push({ projectId: project.id, name: project.name, path: project.path, folderName: folder.name });
    }
  }
  return { candidates };
}
