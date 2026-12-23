// Group expanded activity under collapsible headings for reads, file changes, commands, app actions, delegations and web activity.
// Show only the kind, total and failed, pending and running counts. Omit per-row success marks. activity.ts builds and classifies rows.
import { syncChatFold } from './chat-folds.js';
import type { Activity } from '../shared/contracts.js';
import { t } from '../shared/i18n/work-git.js';
import { answerDetail } from './answer-detail.js';
import { icon } from './icon-render.js';
import { node } from './util.js';

export type KindGroup = 'read' | 'changed' | 'command' | 'app' | 'delegate' | 'web';
const ORDER: KindGroup[] = ['changed', 'command', 'read', 'app', 'delegate', 'web'];
const ICON: Record<KindGroup, string> = { read: 'eye', changed: 'pencil-simple', command: 'terminal-window', app: 'squares-four', delegate: 'git-branch', web: 'globe' };
/** Expand these kinds initially. Others expand on failure, pending or running activity. Users rarely inspect commands, so keep them collapsed and use CSS to show only failures below the heading. */
const OPEN_BY_DEFAULT = new Set<KindGroup>(['changed']);

export function kindGroupOf(activity: Activity): KindGroup {
  switch (activity.kind) {
    case 'file-change': return 'changed';
    case 'web-search': return 'web';
    case 'agent': return 'delegate';
    // Only generated images (with a prompt key) count as app actions. Viewed images count as reads even in older records without a path field.
    case 'image': return activity.titleI18n ? 'app' : 'read';
    case 'command': case 'tool': return activity.action === 'read' || activity.action === 'search' || activity.action === 'list' ? 'read' : activity.kind === 'command' ? 'command' : 'app';
    default: return 'app';
  }
}

export interface FileRow {
  path: string;
  calls: number;
  /** Last call represented by the row. It supplies the status, body and approval display. */
  last: Activity;
  mark: 'ok' | 'running' | 'waiting' | 'failed';
  stat?: Activity['diffStat'];
  counted: boolean;
}

/** After truncation, per-file counts and line totals from retained activity are lower bounds. Exclude checkpoint comparisons via statFromActivity=false. Mark both file lists alike. */
export function appendFileStats(row: HTMLElement, calls: number, stat: { added?: number; removed?: number } | undefined, activityDropped?: number, statFromActivity = true): void {
  const partial = (activityDropped ?? 0) > 0;
  if (calls > 1 || (partial && calls > 0)) {
    const repeat = node('span', 'tl-file-repeat', t(partial ? 'workGit.act.fileRepeatMin' : 'workGit.act.fileRepeat', { n: calls }));
    if (partial) repeat.title = t('workGit.act.statPartial');
    row.append(repeat);
  }
  if (stat) {
    const sum = node('span', 'tl-file-stat');
    sum.append(node('span', '', '+' + stat.added), ' ', node('span', '', '-' + stat.removed));
    if (partial && statFromActivity) {
      sum.append(' ', t('workGit.act.statMin'));
      sum.title = t('workGit.act.statPartial');
    }
    row.append(sum);
  }
}

/**
 * Path of the single file referenced by an activity. Prefer the path field, falling back only to a title consisting of one absolute path. Use ordinary rows for multiple files or sentence titles.
 */
export function activityFilePath(activity: Activity): string | undefined {
  const path = (activity as Activity & { path?: unknown }).path;
  if (typeof path === 'string' && path) return path;
  // For engines without a path field, accept only a single absolute path as the title. Use ordinary rows for multiple files or sentences.
  const title = activity.title.trim();
  return /^(?:\/|[A-Za-z]:[\\/])/.test(title) && !title.includes(', ') && !title.includes(' → ') ? title : undefined;
}

/** Separate the file expansion key with NUL to avoid collisions with regular activity IDs. */
export function fileRowKey(path: string): string {
  return `\u0000file\u0000${path}`;
}

/** Merge file activity with a path into one row per file. Return true if merged or false for a pathless ordinary row. keyOf normalizes alternate spellings. */
export function collectFileRows(files: Map<string, FileRow>, activity: Activity, mark: FileRow['mark'], keyOf: (path: string) => string = path => path): boolean {
  const path = activityFilePath(activity);
  if (!path) return false;
  const key = keyOf(path);
  const file = files.get(key) ?? { path, calls: 0, last: activity, mark, counted: true };
  file.calls++;
  file.last = activity;
  file.mark = mark;
  if (!activity.diffStat) file.counted = false;
  if (file.counted && activity.diffStat) {
    file.stat ??= { added: 0, removed: 0 };
    file.stat.added += activity.diffStat.added;
    file.stat.removed += activity.diffStat.removed;
  } else file.stat = undefined;
  files.set(key, file);
  return true;
}

export interface KindBucket { rows: HTMLElement[]; failed: number; waiting: number; running: number }
export type KindBuckets = Map<KindGroup, KindBucket>;

/** Add a row to its group and tally its status. */
export function addToKind(buckets: KindBuckets, group: KindGroup, row: HTMLElement, state: 'ok' | 'failed' | 'waiting' | 'running'): void {
  let bucket = buckets.get(group);
  if (!bucket) { bucket = { rows: [], failed: 0, waiting: 0, running: 0 }; buckets.set(group, bucket); }
  bucket.rows.push(row);
  if (state !== 'ok') bucket[state] += 1;
}

/** Render group headings and a body that counts each file once. */
export function kindSections(buckets: KindBuckets, fileApproval: boolean, toggled: Set<string>, onToggle: (id: string, open: boolean) => void): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const group of ORDER) {
    const bucket = buckets.get(group);
    if (!bucket) continue;
    const id = `kind:${group}`;
    const approval = bucket.waiting > 0 || (group === 'changed' && fileApproval);
    const simple = answerDetail() === 'simple';
    const base = simple ? approval : OPEN_BY_DEFAULT.has(group) || bucket.waiting + bucket.running + (group === 'command' ? 0 : bucket.failed) > 0;
    const section = node('div', `tl-kind tl-kind-${group}${bucket.failed ? ' has-failed' : ''}`);
    const head = node('div', 'tl-kind-head');
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    head.title = t('workGit.act.kindTip');
    head.insertAdjacentHTML('beforeend', `<span class="tool-item-icon">${icon(ICON[group], 14)}</span>`);
    head.append(node('span', 'tl-kind-name', t(`workGit.act.kind.${group}` as 'workGit.act.kind.read')));
    head.append(node('span', 'tl-kind-count', t('workGit.act.kind.count', { n: bucket.rows.length })));
    if (bucket.failed) head.append(node('span', 'tl-kind-failed', t('workGit.act.kind.failed', { n: bucket.failed })));
    if (bucket.waiting) head.append(node('span', 'tl-kind-waiting', t('workGit.act.kind.waiting', { n: bucket.waiting })));
    if (bucket.running) head.append(node('span', 'tl-kind-running', t('workGit.act.kind.running', { n: bucket.running })));
    head.insertAdjacentHTML('beforeend', `<span class="tl-kind-arrow">${icon('caret-right', 12)}</span>`);
    const body = node('div', 'tl-kind-body');
    body.append(...bucket.rows);
    const paint = (open: boolean) => {
      head.classList.toggle('open', open); body.classList.toggle('open', open);
      syncChatFold(head, open, body);
    };
    paint(simple && approval ? true : toggled.has(`${id}:open`) ? true : toggled.has(`${id}:shut`) ? false : base);
    const toggle = () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(head)) return;
      const next = !head.classList.contains('open');
      paint(next);
      onToggle(id, next);
    };
    head.addEventListener('click', toggle);
    section.append(head, body);
    out.push(section);
  }
  return out;
}
