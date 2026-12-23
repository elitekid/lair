// Folder controls for the copy preview dialog. transfer-preview.ts owns flow state and this module only renders.
// Backend determines status, defaults, available choices and blocks. Select wording only by state, blocked, problem and reason codes. Show colored status text without borders or background.
import type { TransferChoice, TransferFolderExcluded, TransferFolderScan, TransferFolderTarget, TransferItemState, TransferPreviewItem, TransferProgress } from '../shared/requests/transfer.js';
import { t } from '../shared/i18n/transfer.js';
import { pickSection } from './computer-pick.js';
import { formatSize, node } from './util.js';

const size = (bytes: number): string => formatSize(bytes) || '0B';

const BLOCKED_KEYS = {
  'case-conflict': 'transfer.blocked.case-conflict',
  'bad-name': 'transfer.blocked.bad-name',
  'long-path': 'transfer.blocked.long-path',
  'type-conflict': 'transfer.blocked.type-conflict',
  'no-engine': 'transfer.blocked.no-engine',
} as const satisfies Record<NonNullable<TransferPreviewItem['blocked']>, string>;

/** Blocking reasons selected solely by code for folder and skill rows. */
export function blockedText(blocked: NonNullable<TransferPreviewItem['blocked']>): string {
  return t(BLOCKED_KEYS[blocked]);
}

const PROBLEM_KEYS = {
  'outside-root': 'transfer.folder.target.problem.outside-root',
  'not-folder': 'transfer.folder.target.problem.not-folder',
  link: 'transfer.folder.target.problem.link',
} as const satisfies Record<NonNullable<TransferFolderTarget['problem']>, string>;

const EXCLUDED_KEYS = {
  default: 'transfer.folder.excluded.default',
  git: 'transfer.folder.excluded.git',
  'outside-link': 'transfer.folder.excluded.outside-link',
  special: 'transfer.folder.excluded.special',
  'not-chosen': 'transfer.folder.excluded.not-chosen',
  secret: 'transfer.folder.excluded.secret',
} as const satisfies Record<TransferFolderExcluded['reason'], string>;

/** Destination issue message or empty string. */
export function folderProblemText(target: TransferFolderTarget): string {
  return target.problem ? t(PROBLEM_KEYS[target.problem]) : '';
}

// Destination and .git

export interface FolderTargetOptions {
  target: TransferFolderTarget; draft: string; git: boolean; busy: boolean;
  onDraft: (value: string) => void; onApply: () => void; onGit: (value: boolean) => void;
}

/** Destination input confirmed by Enter or Apply and an include .git checkbox. Avoid redraw while typing. */
export function folderTargetSection(options: FolderTargetOptions): HTMLElement[] {
  const line = node('div', 'tp-target-line');
  const input = node('input', 'lair-input tp-target');
  input.type = 'text'; input.value = options.draft; input.spellcheck = false; input.disabled = options.busy;
  input.setAttribute('aria-label', t('transfer.folder.target.aria'));
  input.addEventListener('input', () => options.onDraft(input.value));
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
    event.preventDefault(); options.onApply();
  });
  const apply = node('button', 'btn btn-ghost', t('transfer.folder.target.apply'));
  apply.type = 'button'; apply.disabled = options.busy;
  apply.addEventListener('click', options.onApply);
  line.append(input, apply);
  const view: HTMLElement[] = [pickSection(t('transfer.folder.target'), line)];
  if (options.busy) view.push(node('div', 'stc-note', t('transfer.folder.target.checking')));
  const problem = folderProblemText(options.target);
  if (problem) { const text = node('p', 'lair-inline-error', problem); text.setAttribute('role', 'alert'); view.push(text); }
  const git = node('label', 'tp-check');
  const box = node('input'); box.type = 'checkbox'; box.checked = options.git; box.disabled = options.busy;
  box.addEventListener('change', () => options.onGit(box.checked));
  git.append(box, node('span', '', t('transfer.folder.git')));
  view.push(git);
  return view;
}

// File and link rows

export interface FolderListLabels { state: (state: TransferItemState) => string; choice: (choice: TransferChoice) => string }

export interface FolderFileList {
  element: HTMLElement;
  /** Count rows supporting this choice, excluding blocked rows. */
  selectable: (choice: TransferChoice) => number;
  /** Apply only to eligible rows. Update dropdown values without redrawing rows. */
  setAll: (choice: TransferChoice) => void;
}

/** Render only backend file and link rows, including blocked empty folders that cannot be created. Append one fragment and avoid full redraw on dropdown changes. */
export function folderFileList(items: TransferPreviewItem[], choices: Map<string, TransferChoice>, labels: FolderListLabels): FolderFileList {
  const picks: { item: TransferPreviewItem; select: HTMLSelectElement }[] = [];
  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const row = node('div', 'tp-row');
    row.dataset.key = item.key;
    const main = node('div', 'tp-main');
    main.append(node('div', 'tp-title', item.title));
    const meta = node('div', 'tp-meta');
    const bytes = item.itemKind === 'file' ? size(item.bytes) : '';
    if (bytes) meta.append(node('span', 'tp-size', bytes));
    meta.append(node('span', `tp-state tp-state-${item.state}`, labels.state(item.state)));
    main.append(meta);
    if (item.blocked) main.append(node('div', 'tp-blocked', t(BLOCKED_KEYS[item.blocked])));
    const pick = node('div', 'tp-pick');
    const current = choices.get(item.key) ?? item.defaultChoice;
    if (item.choices.length > 1) {
      const select = node('select', 'lair-input lair-auto-compact tp-select');
      select.setAttribute('aria-label', t('transfer.choice.aria', { title: item.title }));
      for (const choice of item.choices) select.append(new Option(labels.choice(choice), choice));
      select.value = current;
      select.addEventListener('change', () => { choices.set(item.key, select.value as TransferChoice); });
      pick.append(select);
      picks.push({ item, select });
    } else pick.append(node('span', 'tp-fixed', labels.choice(current)));
    row.append(main, pick);
    fragment.append(row);
  }
  const element = node('div', 'tp-list');
  element.setAttribute('role', 'group'); element.setAttribute('aria-label', t('transfer.folder.files.aria'));
  element.append(fragment);
  const usable = (choice: TransferChoice) => picks.filter(pick => pick.item.state !== 'blocked' && pick.item.choices.includes(choice));
  return {
    element,
    selectable: choice => usable(choice).length,
    setAll: choice => { for (const { item, select } of usable(choice)) { select.value = choice; choices.set(item.key, choice); } },
  };
}

/** Collapsed omitted items list or null when empty. */
export function folderExcluded(excluded: TransferFolderExcluded[] | undefined): HTMLElement | null {
  if (!excluded?.length) return null;
  const details = node('details', 'tp-excluded');
  details.append(node('summary', '', t('transfer.folder.excluded', { n: excluded.length })));
  const fragment = document.createDocumentFragment();
  for (const item of excluded) fragment.append(node('div', 'tp-excluded-line', t('transfer.folder.excludedLine', { path: item.path, reason: t(EXCLUDED_KEYS[item.reason]) })));
  details.append(fragment);
  return details;
}

// Subfolder selection for oversized transfers

/** Total selected subfolders plus files directly under root that always transfer. */
export function pickedBytes(scan: TransferFolderScan, picked: ReadonlySet<string>): number {
  return scan.rootFiles.bytes + scan.subfolders.reduce((sum, folder) => sum + (picked.has(folder.path) ? folder.bytes : 0), 0);
}

/** Size guidance and subfolder checklist. Update only total text on checkbox changes and notify via onChange. */
export function tooLargeView(scan: TransferFolderScan, picked: Set<string>, onChange: () => void): HTMLElement[] {
  const head = node('div', 'stc-note', t('transfer.large.head', { total: size(scan.totalBytes), limit: size(scan.limitBytes) }));
  const sum = node('div', 'tp-large-sum');
  const over = node('p', 'lair-inline-error', t('transfer.large.over'));
  const refresh = () => {
    const bytes = pickedBytes(scan, picked);
    sum.textContent = t('transfer.large.sum', { sum: size(bytes), limit: size(scan.limitBytes) });
    over.hidden = bytes <= scan.limitBytes;
  };
  const list = node('div', 'tp-list');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', t('transfer.large.list'));
  for (const folder of scan.subfolders) {
    const row = node('label', 'tp-row tp-large-row');
    const box = node('input'); box.type = 'checkbox'; box.checked = picked.has(folder.path);
    box.addEventListener('change', () => { if (box.checked) picked.add(folder.path); else picked.delete(folder.path); refresh(); onChange(); });
    const main = node('div', 'tp-main');
    main.append(node('div', 'tp-title', folder.path), node('div', 'tp-meta', t('transfer.large.row', { size: size(folder.bytes), files: folder.files })));
    row.append(box, main);
    list.append(row);
  }
  refresh();
  const root = node('div', 'stc-note', t('transfer.large.root', { files: scan.rootFiles.files, size: size(scan.rootFiles.bytes) }));
  return [head, root, pickSection(t('transfer.large.list'), list), sum, over];
}

// Progress

export interface ProgressBox { element: HTMLElement; update: (progress: TransferProgress | null) => void }

/** Show only text for packing and applying, and n / N size with a bar for moving. Reuse elements across dialog renders and update values only. */
export function createProgressBox(): ProgressBox {
  const element = node('div', 'tp-progress');
  const text = node('div', 'stc-note');
  const bar = node('div', 'tp-bar');
  bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', t('transfer.progress.aria'));
  bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
  const fill = node('div', 'tp-bar-fill');
  bar.append(fill);
  element.append(text, bar);
  element.hidden = true;
  const update = (progress: TransferProgress | null) => {
    if (!progress) { element.hidden = true; return; }
    element.hidden = false;
    if (progress.phase === 'moving') {
      text.textContent = progress.total > 0
        ? t('transfer.progress.moving', { done: size(progress.done), total: size(progress.total) })
        : t('transfer.progress.movingUnknown', { done: size(progress.done) });
      const percent = progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
      bar.hidden = progress.total <= 0;
      fill.style.width = `${percent}%`;
      bar.setAttribute('aria-valuenow', String(percent));
    } else {
      text.textContent = t(progress.phase === 'packing' ? 'transfer.progress.packing' : 'transfer.progress.applying');
      bar.hidden = true;
    }
  };
  update(null);
  return { element, update };
}
