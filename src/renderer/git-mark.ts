import type { ChangeEntry } from '../shared/contracts.js';
import { t } from '../shared/i18n/git.js';
import { node } from './util.js';

/** Git markers stay the same in Korean UI. Tooltips explain them. */
export type GitMark = NonNullable<ChangeEntry['mark']>;
/** Folders show one dot for child conflict, modification or addition. */
export type GitDirMark = 'M' | 'U' | '!';
export type GitShown = GitMark | 'ignored' | `dir-${GitDirMark}`;

const NAMES: Record<GitMark | 'ignored', () => string> = {
  M: () => t('git.name.modified'), U: () => t('git.name.untracked'), A: () => t('git.name.added'), D: () => t('git.name.deleted'),
  R: () => t('git.name.renamed'), '!': () => t('git.name.conflict'), ignored: () => t('git.name.ignored'),
};
const DIR_NAMES: Record<GitDirMark, () => string> = { M: () => t('git.dir.modified'), U: () => t('git.dir.untracked'), '!': () => t('git.dir.conflict') };
/** Prioritize conflicts, then modifications, then new files. Never propagate deletions. */
const RANK: Record<GitDirMark, number> = { '!': 3, M: 2, U: 1 };

/** Use kind for legacy change entries when the runtime omits mark. */
export function markOf(entry: Pick<ChangeEntry, 'mark' | 'kind' | 'untracked'>): GitMark {
  if (entry.mark) return entry.mark;
  return entry.kind === 'conflict' ? '!' : entry.kind === 'deleted' ? 'D' : entry.kind === 'added' ? (entry.untracked ? 'U' : 'A') : 'M';
}

/** File status propagated to folders excludes deletions (uncolored). Incoming new files and renames count as additions. */
export function dirMarkOf(mark: GitMark): GitDirMark | undefined {
  return mark === 'D' ? undefined : mark === '!' ? '!' : mark === 'M' ? 'M' : 'U';
}

export function strongerDir(a: GitDirMark | undefined, b: GitDirMark | undefined): GitDirMark | undefined {
  return !a ? b : !b ? a : RANK[b] > RANK[a] ? b : a;
}

/** Tooltip status names describe children for folder dots. */
export function gitMarkName(shown: GitShown): string {
  return shown.startsWith('dir-') ? DIR_NAMES[shown.slice(4) as GitDirMark]() : NAMES[shown as GitMark | 'ignored']();
}

/** Fill one rightmost cell with M, U, A, D, R, ! or a folder dot. Ignored entries have no marker. */
export function fillGitMark(el: HTMLElement, shown: GitShown, note?: string) {
  const dir = shown.startsWith('dir-');
  el.textContent = shown === 'ignored' ? '' : dir ? '•' : shown;
  el.title = note ? `${gitMarkName(shown)} · ${note}` : gitMarkName(shown);
}

export interface GitPaint {
  /** Row element receiving the marker cell, tooltip and status attribute. */
  row: HTMLElement;
  /** Strike deleted names only in change lists and path chips. */
  strike?: boolean;
  /** Extra tooltip text such as incoming. */
  note?: string;
}

/**
 * Set data-git on the row for shared app.css name color, strike and dimming. Place .git-mark at the right edge. Remove when shown is absent.
 * Ignored entries only dim the name and append a title without a marker. Remember the original title to avoid repeated additions.
 */
export function paintGitMark(paint: GitPaint, shown: GitShown | undefined) {
  const { row } = paint;
  for (const old of Array.from(row.querySelectorAll(':scope > .git-mark'))) old.remove();
  row.dataset.gitBase ??= row.title;
  row.title = row.dataset.gitBase;
  if (!shown) {
    delete row.dataset.git;
    delete row.dataset.gitStrike;
    return;
  }
  row.dataset.git = shown;
  if (paint.strike && shown === 'D') row.dataset.gitStrike = '1'; else delete row.dataset.gitStrike;
  if (shown === 'ignored') {
    row.title = row.dataset.gitBase ? `${row.dataset.gitBase}\n${gitMarkName(shown)}` : gitMarkName(shown);
    return;
  }
  const mark = node('span', 'git-mark');
  fillGitMark(mark, shown, paint.note);
  row.append(mark);
}

/** Path chips and empty-view lists use .file-path-git with the same marker, color and tooltip. The chip itself carries data-git. */
export function gitChip(mark: GitMark): HTMLElement {
  const chip = node('span', 'file-path-git git-mark');
  chip.dataset.git = mark;
  fillGitMark(chip, mark);
  return chip;
}
