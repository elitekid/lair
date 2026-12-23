// Compact view lists changed filenames inside expanded work rows. Collapsed rows show only counts and warnings in work-line.ts.
// Reuse result card changedFiles and openPreview for file opening. Leave the result card file list unchanged.
import type { Session, Turn } from '../shared/contracts.js';
import { app } from './state.js';
import { appendFileStats, collectFileRows, type FileRow } from './activity-kinds.js';
import { basename, node } from './util.js';
import { t } from '../shared/i18n/work-git.js';
import { t as gitText } from '../shared/i18n/git.js';

/** chat.ts supplies dependencies because direct calls to result-card.ts or panels.ts would create a cycle with chat.ts. */
export interface FilesDeps {
  /** Open files using the result card name preview. chat.ts builds this from panels.ts components. */
  openFile: (path: string, opener: HTMLElement) => void;
  /** Attach shared context menu data to name buttons. chat.ts also handles menu registration. */
  bindMenu: (button: HTMLElement, path: string) => void;
  /** chat.ts supplies expansion state from activity.ts. Without it start collapsed and retain no state. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
}

/** Prefix relative paths with the project path and keep absolute paths unchanged for consistent file keys. */
function absoluteKey(path: string, projectPath: string): string {
  const slashed = path.replace(/\\/g, '/');
  if (/^(?:\/|[A-Za-z]:\/)/.test(slashed)) return slashed;
  return `${projectPath.replace(/[\\/]+$/, '').replace(/\\/g, '/')}/${slashed.replace(/^\.\//, '')}`;
}

/** Check if the completed list covers a file regardless of relative or absolute activity paths. Omit activity rows only for covered files. */
export function listedPaths(files: { path: string }[], projectPath: string): (path: string) => boolean {
  const keys = new Set(files.map(file => absoluteKey(file.path, projectPath)));
  return path => keys.has(absoluteKey(path, projectPath));
}

/** Display filenames by default and prepend one parent folder for duplicate names. */
function shownNames(paths: string[]): string[] {
  const counts = new Map<string, number>();
  for (const path of paths) counts.set(basename(path), (counts.get(basename(path)) ?? 0) + 1);
  return paths.map(path => {
    const name = basename(path);
    if ((counts.get(name) ?? 0) < 2) return name;
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${name}` : name;
  });
}

/** Whether only some changed files were verified, determining the collapsed work row warning. */
export function filesPartial(turn: Turn, files: { uncertain?: boolean }[]): boolean {
  return Boolean(turn.checkpoint?.filesPartial) || files.some(file => file.uncertain);
}

/** Borderless clickable filenames visible only in expanded work rows. Return null without changed files. */
export function changedFilesList(files: { path: string; kind?: string; counted?: boolean; added?: number; removed?: number }[], deps: FilesDeps, turn: Turn, projectPath: string): HTMLElement | null {
  if (!files.length) return null;
  const names = shownNames(files.map(file => file.path));
  const root = node('div', 'work-files-list');
  const edits = new Map<string, FileRow>();
  for (const activity of turn.activity ?? []) {
    if (activity.kind === 'file-change') collectFileRows(edits, activity, 'ok', path => absoluteKey(path, projectPath));
  }
  files.forEach((file, index) => {
    const row = node('div', 'work-file-row');
    root.append(row);
    const edit = edits.get(absoluteKey(file.path, projectPath));
    if (file.kind === 'deleted') {
      // Deleted files cannot open. Dim without strikethrough and explain via title.
      const plain = node('span', 'work-file-name is-deleted', names[index]);
      plain.title = `${file.path}\n${gitText('git.name.deleted')}`;
      row.append(plain);
    } else {
      const button = node('button', 'work-file-name', names[index]);
      button.type = 'button';
      button.title = file.path;
      button.disabled = app.backendUnavailable;
      button.addEventListener('click', () => deps.openFile(file.path, button));
      deps.bindMenu(button, file.path);
      row.append(button);
    }
    const stat = edit?.stat ?? (file.counted ? file : undefined);
    appendFileStats(row, edit?.calls ?? 0, stat, turn.activityDropped, Boolean(edit?.stat));
  });
  const section = node('details', 'tl-kind tl-kind-changed');
  // Preserve user expansion across redraws.
  if (deps.open) section.open = true;
  section.addEventListener('toggle', () => deps.onToggle?.(section.open));
  const head = node('summary', 'tl-kind-head');
  head.append(node('span', 'tl-kind-name', t('workGit.act.kind.changed')),
    node('span', 'tl-kind-count', t('workGit.act.kind.count', { n: files.length })),
    node('span', 'tl-kind-arrow', '›'));
  section.append(head, root);
  return section;
}
