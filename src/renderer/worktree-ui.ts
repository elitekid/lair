// Worktree UI for new conversation location selection, pane header indicators, worktree popovers and project worktree groups.
// The backend handles creation and status. The UI only sends requests and displays snapshot worktrees and sessions[].worktreeId.
import { plainText } from './pseudo-locale.js';
import type { AppRequest, BranchInfo, BranchResult, CopyApplyPreview, CopyChangeResult, CopyCleanPreview, FolderStatus, Project, Session, SessionSummary, WorktreeIncludePreview, WorktreeMergeMethod, WorktreeMergeResult, WorktreeSettings, WorktreeStatus, WorktreeView } from '../shared/contracts.js';
import { openChanges, openFolderInEditor, prChipFor, prCleanButton, prCreateButton, readGithubQuiet } from './changes.js';
import { fillComposer } from './composer.js';
import type { MenuItem } from './context-menu.js';
import { startTrigger } from './new-chat-row.js';
import { hostSupports } from './host-features.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { remoteTempOpen } from './remote-secrets.js';
import { GUEST_FEATURE_CHAT_FOLDER, GUEST_FEATURE_REMOTE_EDITOR } from '../remote/shared.js';
import { confirmDialog, toast } from './modals.js';
import { createBusyGroup, type BusyStep } from './busy.js';
import { branchSvg, generalChat, projectOf } from './projects.js';
import { app, chatFolderHereChosen, refreshAllAndWait, revealSession, scheduleRender } from './state.js';
import { escapeHtml, formatRelativeTime, messageOf, node } from './util.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/work-git.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { forgetRemoteRead } from './git-remote-read.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';

// ---------------------------------------------------------------------------
// New conversations default to this folder. Offer a new worktree for Git repositories or an isolated copy for other folders. Remember the last choice per project or folder.
// ---------------------------------------------------------------------------
const CHOICE_KEY = 'lair-next.new-chat.isolation';

function readChoices(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(CHOICE_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

/** Key preferences by project path or by folder path outside projects. */
function choiceKey(path: string): string { return projectOf(path)?.path ?? path; }

export type PlaceChoice = 'folder' | 'worktree' | 'copy';

// New conversations opened at the app working root offer a new conversation folder by default or the unchanged working folder.
// Keep the choice only in memory without persisting it. Hide worktree and copy options even for a Git root to keep choices simple.

/** Whether this path is the app working root without a registered project there. Remote views require the host to advertise chat-folder, retaining legacy behavior otherwise. */
export function chatFolderRoot(path: string): boolean {
  if (!hostSupports(GUEST_FEATURE_CHAT_FOLDER)) return false;
  const root = app.snapshot?.workspace.path;
  return Boolean(root && path === root && !app.snapshot?.projects.some(item => item.path === path));
}

/** Whether the new conversation pane currently uses the working folder unchanged. */
export function chatFolderHere(path: string): boolean { return chatFolderHereChosen.has(path); }

/** Choose a new conversation folder or the unchanged working folder. Shared by the UI button and new-chat-place command. */
export function setChatFolderHere(path: string, here: boolean) {
  if (here) chatFolderHereChosen.add(path); else chatFolderHereChosen.delete(path);
}

/** Send 'here' in create-session only for an unchanged working folder at the root. Otherwise defer to backend defaults. Clear selection after sending. */
export function placeFor(path: string): 'here' | undefined {
  const here = chatFolderRoot(path) && chatFolderHereChosen.has(path);
  chatFolderHereChosen.clear();
  return here ? 'here' : undefined;
}

// Prefer snapshot folder status, then the short-lived UI cache. Start a lookup if neither exists.
type FolderMemo = { state: 'loading' } | { state: 'done'; value: FolderStatus | null; at: number; refreshing?: boolean };
const folderMemo = new Map<string, FolderMemo>();
const FOLDER_FRESH_MS = 10_000;
export type KnownFolder = { state: 'loading' } | { state: 'none' } | { state: 'ready'; status: FolderStatus };

function lookupFolder(path: string, previous?: FolderMemo) {
  folderMemo.set(path, previous?.state === 'done' ? { ...previous, refreshing: true } : { state: 'loading' });
  // Use the folder-status request defined by the contract. Null or failure yields 'none' and hides the row.
  void window.lair.request({ kind: 'folder-status', path }).then(
    value => { folderMemo.set(path, { state: 'done', value: value ?? null, at: Date.now() }); scheduleRender(); },
    () => { folderMemo.set(path, { state: 'done', value: null, at: Date.now() }); scheduleRender(); });
}

export function knownFolder(path: string): KnownFolder {
  const snap = app.snapshot?.folderStatus?.[path];
  if (snap) return { state: 'ready', status: snap };
  if (!path) return { state: 'none' };
  const memo = folderMemo.get(path);
  if (!memo) { lookupFolder(path); return { state: 'loading' }; }
  if (memo.state === 'loading') return { state: 'loading' };
  if (!memo.refreshing && Date.now() - memo.at > FOLDER_FRESH_MS) lookupFolder(path, memo);
  return memo.value ? { state: 'ready', status: memo.value } : { state: 'none' };
}

/** Folder type is Git repository (never split existing worktrees again), regular folder, unknown (none) or pending (loading). */
export function folderKind(path: string): 'git' | 'plain' | 'none' | 'loading' {
  const known = knownFolder(path);
  if (known.state !== 'ready') return known.state;
  const status = known.status;
  if (status.missing || status.worktree) return 'none';
  return status.branch || status.commit ? 'git' : 'plain';
}

/** Known Git repository status requires a branch or commit. Never split an existing worktree again. */
export function gitFolder(path: string): boolean { return folderKind(path) === 'git'; }

/** Offer isolated copies only for regular non-Git folders with known status and neither branch nor commit. */
export function plainFolder(path: string): boolean { return folderKind(path) === 'plain'; }

/** Last component of the folder path. */
export function folderName(path: string): string { return path.split(/[\\/]/).filter(Boolean).pop() ?? path; }

/** Current folder branch or first seven commit characters when detached. */
export function currentBranch(path: string): string {
  const known = knownFolder(path);
  const status = known.state === 'ready' ? known.status : undefined;
  return status?.branch ?? status?.commit ?? '';
}

/** Selected location. Fall back to this folder for incompatible choices such as worktrees outside Git. */
export function placeChoice(path: string): PlaceChoice {
  const saved = readChoices()[choiceKey(path)];
  if (saved === 'worktree' && gitFolder(path)) return 'worktree';
  if (saved === 'copy' && plainFolder(path)) return 'copy';
  return 'folder';
}

export function setPlaceChoice(path: string, choice: PlaceChoice) {
  const all = readChoices();
  if (choice !== 'folder') all[choiceKey(path)] = choice; else delete all[choiceKey(path)];
  try { localStorage.setItem(CHOICE_KEY, JSON.stringify(all)); } catch { /* Use the default next time if persistence fails. */ }
}

// Local base branch for new conversation worktrees. Default to the current branch and keep selections only in memory.
const baseChosen = new Map<string, string>();
const baseLists = new Map<string, { at: number; names: string[]; current?: string; loading?: Promise<string[]> }>();
const BASE_LIST_FRESH_MS = 10_000;

/** Fetch and cache base branch candidates. Return an empty list on failure and share pending requests for the same folder. */
function readBaseList(path: string): Promise<string[]> {
  const known = baseLists.get(path);
  if (known?.loading) return known.loading;
  const loading = window.lair.request({ kind: 'branch-view', action: 'list', folder: path }).then(
    result => {
      const names = (result.branches ?? []).map(item => item.name);
      baseLists.set(path, { at: Date.now(), names, ...(result.branch ? { current: result.branch } : {}) });
      scheduleRender();
      return names;
    },
    () => { baseLists.set(path, { at: Date.now(), names: [] }); return []; });
  baseLists.set(path, { at: known?.at ?? 0, names: known?.names ?? [], ...(known?.current ? { current: known.current } : {}), loading });
  return loading;
}

/** Known base branch candidates, empty before first read. Refresh stale data and rerender after loading. */
function baseCandidates(path: string): string[] {
  const known = baseLists.get(path);
  if (!known?.loading && (!known || Date.now() - known.at > BASE_LIST_FRESH_MS)) void readBaseList(path);
  return baseLists.get(path)?.names ?? [];
}

/** Candidates for selection validation. Reuse fresh cache or fetch if absent or stale. */
export async function freshBaseCandidates(path: string): Promise<string[]> {
  const known = baseLists.get(path);
  if (known && !known.loading && Date.now() - known.at <= BASE_LIST_FRESH_MS) return known.names;
  return readBaseList(path);
}

/** Selecting the current base branch restores the default by clearing the preference. Shared by the selector and new-chat-place command. */
export function setBaseChoice(path: string, name: string) {
  if (name === currentBranch(path)) baseChosen.delete(choiceKey(path));
  else baseChosen.set(choiceKey(path), name);
}

/** New conversation render key includes location selection, base branch candidates and selected base. */
export function placeKey(path: string): string {
  if (chatFolderRoot(path)) return JSON.stringify(['chat-folder', chatFolderHereChosen.has(path)]);
  const choice = placeChoice(path);
  // Include folder type and lookup state in the key so the row updates on response.
  // Include actual values to rerender even when refresh changes only branch or commit or replaces candidate names without changing count.
  const known = knownFolder(path);
  const where = known.state === 'ready' ? [known.status.branch ?? '', known.status.commit ?? ''] : [];
  const list = baseLists.get(path);
  return JSON.stringify([folderKind(path), where, choice, choice === 'worktree' ? [baseChosen.get(choiceKey(path)) ?? '', list ? [list.names, list.current ?? ''] : -1] : 0]);
}

/** Omit create-session isolation for this folder. Send the selected branch as base only if it still exists. */
export function isolationFor(path: string): { kind: 'worktree'; base?: string } | { kind: 'copy' } | undefined {
  if (chatFolderRoot(path)) return undefined;
  if (placeChoice(path) === 'copy') return { kind: 'copy' };
  if (placeChoice(path) !== 'worktree') return undefined;
  const base = baseChosen.get(choiceKey(path));
  return { kind: 'worktree', ...(base && baseLists.get(path)?.names.includes(base) ? { base } : {}) };
}

const copyPlaceNote = () => convoText('convo.place.copyNote');

/** One location text button. Build items on click and mark the selected one checked. */
function placeTrigger(options: ReadonlyArray<readonly [string, string, string]>, chosen: string, disabled: boolean, pick: (value: string) => void): HTMLElement {
  const name = convoText('convo.place.label');
  const current = options.find(([value]) => value === chosen) ?? options[0];
  return startTrigger({
    name,
    value: current[1],
    title: current[2],
    disabled,
    stamp: options.map(([value]) => value).join(','),
    items: () => options.map(([value, label, hint]): MenuItem => ({
      label, hint, checked: value === chosen,
      run: () => { if (value !== chosen) { pick(value); scheduleRender(); } },
    })),
  });
}

function chatFolderRow(path: string, disabled: boolean): PlaceRow {
  const here = chatFolderHereChosen.has(path);
  const options = [['new', t('workGit.wt.chatFolder.new'), t('workGit.wt.chatFolder.newHint')],
    ['here', t('workGit.wt.chatFolder.here'), t('workGit.wt.chatFolder.hereHint')]] as const;
  return { trigger: placeTrigger(options, here ? 'here' : 'new', disabled, value => setChatFolderHere(path, value === 'here')) };
}

/** Combine new conversation folder and unchanged working folder choices in one button for new conversation panes using the root without a project. */
export function chatFolderChoice(path: string, disabled: boolean): { value: string; title: string; stamp: string; items: () => MenuItem[] } {
  const here = chatFolderHereChosen.has(path);
  const pick = (next: boolean) => { if (next !== chatFolderHereChosen.has(path)) { setChatFolderHere(path, next); scheduleRender(); } };
  return {
    value: here ? folderName(path) : t('workGit.wt.chatFolder.new'),
    title: here ? path : t('workGit.wt.chatFolder.newHint'),
    stamp: here ? 'chat-folder:here' : 'chat-folder:new',
    // MenuItem.disabled holds a reason string. Use the item's guidance when disabled.
    items: () => [
      { label: t('workGit.wt.chatFolder.new'), hint: t('workGit.wt.chatFolder.newHint'), checked: !here, ...(disabled ? { disabled: t('workGit.wt.chatFolder.newHint') } : {}), run: () => pick(false) },
      { label: t('workGit.wt.chatFolder.here'), hint: t('workGit.wt.chatFolder.hereHint'), checked: here, ...(disabled ? { disabled: t('workGit.wt.chatFolder.hereHint') } : {}), run: () => pick(true) },
    ],
  };
}

/** Location button (trigger) and guidance below the row after selection (note with copy details or base branch). */
export interface PlaceRow { trigger: HTMLElement; note?: HTMLElement }

/** New conversation location offers a new worktree for Git and isolated copy otherwise. Return null for unknown folder status. */
export function placeRow(path: string, disabled: boolean): PlaceRow | null {
  if (path && chatFolderRoot(path)) return chatFolderRow(path, disabled);
  const kind = path ? folderKind(path) : 'none';
  if (kind === 'none') return null;
  if (kind === 'loading') {
    // Keep the button visible but disabled during checks. Sending still uses the current folder.
    return { trigger: startTrigger({ name: convoText('convo.place.label'), value: t('workGit.wt.place.checking'), title: t('workGit.wt.place.checking'), disabled: true, items: () => [] }) };
  }
  const git = kind === 'git';
  const choice = placeChoice(path);
  const options = git
    ? [['folder', convoText('convo.place.folder'), convoText('convo.place.folderHint')], ['worktree', convoText('convo.place.worktree'), convoText('convo.place.worktreeHint')]] as const
    : [['folder', convoText('convo.place.folder'), convoText('convo.place.folderHint')], ['copy', convoText('convo.place.copy'), copyPlaceNote()]] as const;
  const row: PlaceRow = { trigger: placeTrigger(options, choice, disabled, value => setPlaceChoice(path, value as PlaceChoice)) };
  if (choice === 'copy') row.note = node('p', 'lair-place-note', copyPlaceNote());
  if (choice === 'worktree') {
    const names = baseCandidates(path);
    const key = choiceKey(path);
    const chosen = baseChosen.get(key);
    const base = chosen && names.includes(chosen) ? chosen : '';
    const note = node('p', 'lair-place-note');
    note.append(document.createTextNode(t('workGit.wt.place.baseLead')));
    if (names.length) {
      const pick = node('select', 'lair-place-base') as HTMLSelectElement;
      pick.disabled = disabled;
      pick.setAttribute('aria-label', t('workGit.wt.place.baseLabel'));
      pick.title = t('workGit.wt.place.baseTitle');
      const now = currentBranch(path);
      for (const name of names) {
        const option = node('option', '', name === now ? t('workGit.wt.place.now', { name }) : name) as HTMLOptionElement;
        option.value = name;
        pick.append(option);
      }
      pick.value = base || (names.includes(now) ? now : names[0]);
      pick.addEventListener('change', () => setBaseChoice(path, pick.value));
      note.append(pick);
    } else note.append(document.createTextNode(currentBranch(path)));
    note.append(document.createTextNode(t('workGit.wt.place.baseTail')));
    row.note = note;
  }
  return row;
}

// ---------------------------------------------------------------------------
// Pane header folder and branch row showing worktree · <branch> ← <base>.
// ---------------------------------------------------------------------------
export function worktreeOf(id: string | undefined): WorktreeView | undefined {
  return id ? app.snapshot?.worktrees?.find(item => item.id === id) : undefined;
}

/** Base name or first seven base commit characters for nonbranch bases. */
export function baseLabel(record: WorktreeView): string { return record.baseRef || record.baseOid.slice(0, 7); }

/** Pane header indicator. Return null outside worktree conversations to use ordinary folder and branch labels. The key selects the window opened by the chip. */
export function worktreeWhere(session: Session | null): { html: string; title: string; worktree: string } | null {
  if (!session) return null;
  if (session.worktreeId) {
    const record = worktreeOf(session.worktreeId);
    // Show only the isolated copy label in the header and the original folder name in the tooltip.
    if (record?.kind === 'copy') {
      return { html: `<span class="pane-where-name">${escapeHtml(t('workGit.wt.where.copyShort'))}</span>`,
        title: t('workGit.wt.where.copyTitle', { source: record.sourceRoot, dir: record.dir }), worktree: session.worktreeId };
    }
    // Keep branch and base in the tooltip only. Place the icon outside the name to remain visible when narrow panes hide names.
    return { html: `<span class="pane-where-branch">${branchSvg()}<span class="pane-where-name">${escapeHtml(t('workGit.wt.where.worktree'))}</span></span>`,
      title: record ? t('workGit.wt.where.worktreeTitle', { branch: record.branch, base: baseLabel(record), dir: record.dir }) : t('workGit.wt.where.worktree'), worktree: session.worktreeId };
  }
  if (session.isolation?.kind === 'copy') {
    return { html: `<span class="pane-where-name">${escapeHtml(t('workGit.wt.where.copyReserved'))}</span>`, title: t('workGit.wt.where.copyReservedTitle'), worktree: 'reserved' };
  }
  if (session.isolation) {
    return { html: `<span class="pane-where-name">${escapeHtml(t('workGit.wt.where.worktreeReserved'))}</span>`, title: t('workGit.wt.where.worktreeReservedTitle'), worktree: 'reserved' };
  }
  return null;
}

/** Conversation folder headers show the conversation folder label and folder name. Click to see changed files there. */
export function chatFolderWhere(session: Session | null): { html: string; title: string; hint?: string; aria?: string } | null {
  // Regular conversations without projects show only the general conversation label. Find the actual path in the tooltip and files tab.
  if (session && generalChat(session)) {
    const made = session.chatFolder?.made;
    return { html: `<span class="pane-where-name">${escapeHtml(t('workGit.wt.where.general'))}</span>`,
      title: made ? t('workGit.wt.where.generalTitle', { path: session.projectPath }) : t('workGit.wt.where.generalWaiting'),
      hint: t('workGit.wt.where.generalTip'), aria: t('workGit.wt.where.generalAria') };
  }
  // Use the normal location indicator after reconnecting a moved folder when working and conversation folder paths differ.
  const made = session?.chatFolder?.made && session.chatFolder.path === session.projectPath ? session.chatFolder.path : undefined;
  if (!made) return null;
  return { html: `<span class="pane-where-name">${escapeHtml(t('workGit.wt.where.chatFolder', { name: folderName(made) }))}</span>`, title: t('workGit.wt.where.chatFolderTitle', { path: made }) };
}

// ---------------------------------------------------------------------------
// Small floating worktree window. Esc or outside clicks close it and restore focus to the opener.
// ---------------------------------------------------------------------------
let pop: { el: HTMLElement; opener: HTMLElement; key: string } | null = null;
let popSeq = 0;
/** Expanded setup output in the worktree window. Clear on close. */
let popOutput: string | null = null;
/** Call on close to cancel status subscriptions and timers active while open. */
let popWatchStop: (() => void) | null = null;

/** Shared popover handle. The component manages outside presses, Esc and repositioning on resize. */
let popHandle: PopoverHandle | null = null;

function closeWindow(refocus = true) {
  if (!pop) return;
  const { opener } = pop;
  popHandle?.close();
  if (refocus && opener.isConnected) opener.focus();
}
/** Open the created window as a shared popover. Remove it and return false on failure. */
function mountWindow(el: HTMLElement, opener: HTMLElement, key: string): boolean {
  pop = { el, opener, key };
  const handle = openPopover({
    anchor: opener, content: el, place: placeWindow, detached: 'keep',
    onClose: () => {
      pop = null;
      popHandle = null;
      popSeq++;
      popOutput = null;
      popWatchStop?.();
      popWatchStop = null;
      el.remove();
    },
  });
  if (!handle) { pop = null; el.remove(); return false; }
  if (pop?.el === el) popHandle = handle;
  return true;
}
function placeWindow() {
  if (!pop) return;
  const rect = pop.opener.getBoundingClientRect();
  const viewW = document.documentElement.clientWidth;
  const width = Math.min(340, viewW - 16);
  pop.el.style.width = `${width}px`;
  pop.el.style.left = `${Math.max(8, Math.min(rect.left, viewW - 8 - width))}px`;
  pop.el.style.top = `${rect.bottom + 6}px`;
  pop.el.style.maxHeight = `${Math.max(120, document.documentElement.clientHeight - rect.bottom - 14)}px`;
}

/** List and window status text. Always report locations outside the app working root regardless of stage. */
export function stageLabel(record: WorktreeView): string { return record.outOfRoot ? t('workGit.wt.stage.outOfRoot') : t(`workGit.wt.stage.${record.stage}`); }

/**
 * Project worktree list states are merged, unmerged, recovery required and cleaned up. A usable worktree with a merge record counts as merged.
 * The final check before cleanup recounts commits added after merging.
 */
export function listStateLabel(record: WorktreeView): string {
  if (record.stage === 'removed') return t('workGit.wt.list.cleaned');
  if (record.outOfRoot || record.stage !== 'ready') return stageLabel(record);
  if (record.kind === 'copy') return record.copy?.lastApply ? t('workGit.wt.list.applied') : t('workGit.wt.list.notApplied');
  return record.merged?.length ? t('workGit.wt.list.merged') : t('workGit.wt.list.notMerged');
}

function row(label: string, value: string | HTMLElement): HTMLElement {
  const line = node('div', 'lair-wt-row');
  line.append(node('span', 'lair-wt-label', label));
  const holder = node('span', 'lair-wt-value');
  if (typeof value === 'string') holder.textContent = value; else holder.append(value);
  line.append(holder);
  return line;
}

/** Request setup retry or skip and start, then refresh the snapshot. */
export async function prepAction(action: 'rerun' | 'skip', worktreeId: string): Promise<boolean> {
  if (!inputOpen()) { toast(inputBlockReason(), 3500); return false; }
  try { await window.lair.request({ kind: 'worktree-prep', action, worktreeId }); }
  catch (reason) { toast(t('workGit.wt.failToast', { head: action === 'rerun' ? t('workGit.wt.prepRerunFail') : t('workGit.wt.prepSkipFail'), reason: messageOf(reason) }), 5000); return false; }
  finally { await refreshAllAndWait(); scheduleRender(); }
  return true;
}

/** Display stored errors in the current language using paired translation keys for fixed app messages. Preserve original Git or unkeyed text. Return empty text without errors. */
function errorText(error: string | undefined, i18n: unknown): string { return error ? wireLocal(i18n, error) : ''; }

/** Setup command failure guidance. The recorded error contains the exit code. */
export function setupFailureText(record: WorktreeView): string { return errorText(record.error, record.errorI18n) || t('workGit.wt.setupFailed'); }

function paint(el: HTMLElement, record: WorktreeView, status: WorktreeStatus | null, failure: string) {
  if (record.kind === 'copy') { paintCopy(el, record, status, failure); return; }
  const body: HTMLElement[] = [];
  body.push(node('p', 'status-pop-title', t('workGit.wt.pop.title')));
  const branch = status?.branch ?? record.branch;
  body.push(row(t('workGit.wt.pop.branch'), status?.ownBranch === false ? t('workGit.wt.pop.notOwnBranch', { branch }) : branch));
  body.push(row(t('workGit.wt.pop.base'), baseLabel(record)));
  // Render the PR chip from saved records. Hide the row without an open PR. Click to open the PR section of the changed files panel.
  const prChip = prChipFor(record.dir, () => { const opener = pop?.opener ?? prChip; closeWindow(false); void openChanges(record.dir, opener, undefined, { pr: true }); });
  // Beside the chip offer PR creation without an open PR and worktree cleanup after merging. Hide the row when all controls are hidden.
  const prOpener = pop?.opener;
  const showPr = () => { const opener = prOpener?.isConnected ? prOpener : prChip; closeWindow(false); void openChanges(record.dir, opener, undefined, { pr: true }); };
  const prHolder = node('span', 'pr-row-actions');
  prHolder.append(prChip);
  if (record.stage === 'ready' && !record.outOfRoot) prHolder.append(prCreateButton(record.dir, showPr));
  if (record.stage !== 'removed' && !record.outOfRoot) prHolder.append(prCleanButton(record.dir, () => { closeWindow(false); void openCleanDialog(record.id); }));
  const prRow = row('PR', prHolder);
  prRow.hidden = Array.from(prHolder.querySelectorAll('button')).every(item => item.hidden);
  body.push(prRow);
  const dir = node('span', 'lair-wt-dir');
  dir.append(node('span', 'lair-wt-path', record.dir));
  const copy = node('button', 'lair-banner-action lair-wt-copy', commonText('common.copy'));
  copy.type = 'button';
  copy.addEventListener('click', () => {
    navigator.clipboard.writeText(record.dir).then(() => toast(t('workGit.wt.pop.dirCopied'), 2000), () => toast(t('workGit.wt.pop.copyFail'), 3000));
  });
  dir.append(copy);
  (dir.firstElementChild as HTMLElement).title = record.dir;
  body.push(row(t('workGit.wt.pop.dir'), dir));
  body.push(row(t('workGit.wt.pop.state'), stageLabel(record)));
  const lastMerged = record.merged?.at(-1);
  if (lastMerged) body.push(row(t('workGit.wt.pop.mergedRecord'), t('workGit.wt.pop.mergedLine', { method: lastMerged.method === 'squash' ? t('workGit.wt.pop.squash') : t('workGit.wt.pop.mergeCommit'), oid: lastMerged.resultOid.slice(0, 7), time: formatRelativeTime(lastMerged.at) })));
  if (record.stage === 'merging') body.push(node('p', 'lair-wt-note', t('workGit.wt.pop.merging')));
  if (record.stage === 'recovery-needed') {
    body.push(node('p', 'lair-wt-note lair-wt-error', errorText(record.error, record.errorI18n) || t('workGit.wt.pop.recoveryHint')));
    if (record.recoveryStatus) body.push(node('pre', 'lair-wt-output', record.recoveryStatus));
  }
  if (record.port !== undefined) body.push(row(t('workGit.wt.pop.port'), t('workGit.wt.pop.portRange', { from: record.port, to: record.port + 9 })));
  if (record.stage === 'setup-failed') body.push(node('p', 'lair-wt-note lair-wt-error', setupFailureText(record)));
  if (record.outOfRoot || status?.outOfRoot) {
    body.push(node('p', 'lair-wt-note', t('workGit.wt.pop.outOfRoot')));
  } else if (record.stage === 'broken' || status?.error) {
    body.push(node('p', 'lair-wt-note lair-wt-error', errorText(status?.error, status?.errorI18n) || errorText(record.error, record.errorI18n) || t('workGit.wt.pop.broken')));
  } else if (status?.missing) {
    body.push(node('p', 'lair-wt-note lair-wt-error', t('workGit.wt.pop.missing')));
  } else if (status) {
    body.push(row(t('workGit.wt.pop.vsBase'), status.ahead === undefined || status.behind === undefined ? t('workGit.wt.pop.unread') : t('workGit.wt.pop.aheadBehind', { ahead: status.ahead, behind: status.behind })));
    body.push(row(t('workGit.wt.pop.dirtyLabel'), status.dirty === undefined ? t('workGit.wt.pop.unread') : t('workGit.wt.pop.count', { n: status.dirty })));
  } else if (failure) {
    body.push(node('p', 'lair-wt-note lair-wt-error', failure));
  } else {
    body.push(node('p', 'lair-wt-note', t('workGit.wt.pop.readingState')));
  }
  const actions = node('div', 'status-pop-actions');
  // Omit folder opening on older remote computers that did not advertise support.
  if (!remoteGuestWindow() || hostSupports(GUEST_FEATURE_REMOTE_EDITOR)) {
    const open = node('button', 'lair-banner-action', t('workGit.wt.pop.openFolder'));
    open.type = 'button';
    open.disabled = Boolean(record.outOfRoot || status?.missing || record.stage === 'removed');
    if (!inputOpen()) { open.disabled = true; open.title = inputBlockReason(); }
    open.addEventListener('click', () => { void openFolderInEditor(record.dir); });
    actions.append(open);
  }
  // Open the changes panel in comparison against the base.
  const compare = node('button', 'lair-banner-action', t('workGit.wt.pop.compare'));
  compare.type = 'button';
  compare.disabled = Boolean(record.outOfRoot || status?.missing || (record.stage !== 'ready' && record.stage !== 'preparing' && record.stage !== 'setup-failed'));
  compare.title = t('workGit.wt.pop.compareTitle');
  compare.addEventListener('click', () => { const opener = pop?.opener ?? compare; closeWindow(false); void openChanges(record.dir, opener, undefined, { base: true }); });
  actions.append(compare);
  // Merge only usable worktrees. Unless merging, allow cleanup even outside the working root or when the folder is missing.
  if (record.stage === 'ready' && !record.outOfRoot && !status?.missing) {
    const merge = node('button', 'lair-banner-action', t('workGit.wt.pop.merge'));
    merge.type = 'button';
    merge.disabled = !record.baseRef;
    merge.title = record.baseRef ? t('workGit.wt.pop.mergeInto', { ref: record.baseRef }) : t('workGit.wt.pop.noBase');
    if (!inputOpen()) { merge.disabled = true; merge.title = inputBlockReason(); }
    merge.addEventListener('click', () => {
      if (!inputOpen()) return;
      runFromWindow(record.id, 'merge', () => readMergePreview(record.id), reason => t('workGit.wt.merge.previewFail', { reason }), (first, step) => openMergeDialog(record.id, first, step));
    });
    wtBusy.paint(record.id, 'merge', merge, () => inputOpen() && Boolean(record.baseRef));
    actions.append(merge);
    // Show base branch updates under the same conditions as merging. Explain disabled states in title. Unknown behind counts must not block updates.
    const sync = node('button', 'lair-banner-action', t('workGit.wt.pop.syncBase'));
    sync.type = 'button';
    const branchMismatch = Boolean(status && (status.branch === undefined || status.ownBranch === false || status.branch !== record.branch) && !status.error && !status.missing && !status.outOfRoot);
    sync.disabled = true;
    if (!record.baseRef) sync.title = t('workGit.wt.pop.syncBaseNoBase');
    else if (!inputOpen()) sync.title = inputBlockReason();
    else if (branchMismatch) sync.title = t('workGit.wt.pop.syncBaseBranch');
    else if (status?.behind === 0) sync.title = t('workGit.wt.pop.syncBaseUpToDate');
    else {
      sync.disabled = false;
      sync.title = status?.behind !== undefined ? t('workGit.wt.pop.syncBaseBehind', { n: status.behind }) : t('workGit.wt.pop.syncBaseTitle');
    }
    const syncReady = !sync.disabled;
    sync.addEventListener('click', () => {
      if (!inputOpen() || wtBusy.running(record.id)) return;
      closeWindow(false);
      // Lock from confirmation through completion. Show progress only for the request after confirmation.
      void runWt(record.id, 'sync', async step => {
        const ok = await confirmDialog({ title: t('workGit.wt.pop.syncBase'), body: t('workGit.wt.pop.syncBaseBody', { base: record.baseRef || t('workGit.wt.merge.baseFallback'), branch: record.branch }), confirmLabel: t('workGit.wt.pop.syncBase'), cancelLabel: commonText('common.close') });
        if (ok) await syncBase(record.id, step);
      });
    });
    wtBusy.paint(record.id, 'sync', sync, () => inputOpen() && syncReady);
    actions.append(sync);
  }
  if (record.stage === 'recovery-needed') {
    const recheck = node('button', 'lair-banner-action', t('workGit.wt.pop.recheck'));
    recheck.type = 'button';
    recheck.title = t('workGit.wt.pop.recheckTitle');
    if (!inputOpen()) { recheck.disabled = true; recheck.title = inputBlockReason(); }
    recheck.addEventListener('click', () => { if (!inputOpen()) return; void runWt(record.id, 'recheck', step => mergeAction({ kind: 'worktree-merge', action: 'recheck', worktreeId: record.id }, t('workGit.wt.pop.recheckFail'), step)).then(result => { if (result) toast(wireLocal(result.messageI18n, result.message), 7000); if (pop?.el === el) paint(el, worktreeOf(record.id) ?? record, status, failure); }); });
    wtBusy.paint(record.id, 'recheck', recheck, () => inputOpen());
    actions.append(recheck);
  }
  if (record.stage === 'ready' || record.stage === 'setup-failed' || record.stage === 'broken' || record.stage === 'recovery-needed') {
    const clean = node('button', 'lair-banner-action', t('workGit.wt.pop.clean'));
    clean.type = 'button';
    clean.title = t('workGit.wt.pop.cleanTitle');
    if (!inputOpen()) { clean.disabled = true; clean.title = inputBlockReason(); }
    clean.addEventListener('click', () => {
      if (!inputOpen()) return;
      runFromWindow(record.id, 'clean', () => readCleanPreview(record.id), reason => t('workGit.wt.clean.previewFail', { reason }), (first, step) => openCleanDialog(record.id, first, step));
    });
    wtBusy.paint(record.id, 'clean', clean, () => inputOpen());
    actions.append(clean);
  }
  // After setup failure offer retry, skip and start, or view output. Allow rerunning setup when usable. Only output is available during setup.
  const stage = record.stage;
  // Omit the rerun action for worktrees that have never run setup commands to avoid an empty action.
  if (!record.outOfRoot && ((stage === 'ready' && record.setup) || stage === 'setup-failed')) {
    const rerun = node('button', 'lair-banner-action', stage === 'ready' ? t('workGit.wt.pop.rerunSetup') : t('workGit.wt.pop.rerun'));
    rerun.type = 'button';
    if (!inputOpen()) { rerun.disabled = true; rerun.title = inputBlockReason(); }
    rerun.addEventListener('click', () => { if (!inputOpen()) return; void runWt(record.id, 'prep', step => step('', prepAction('rerun', record.id))).then(() => { if (pop?.el === el) paint(el, worktreeOf(record.id) ?? record, status, failure); }); });
    wtBusy.paint(record.id, 'prep', rerun, () => inputOpen());
    actions.append(rerun);
  }
  if (!record.outOfRoot && stage === 'setup-failed') {
    const skip = node('button', 'lair-banner-action', t('workGit.wt.pop.skip'));
    skip.type = 'button';
    if (!inputOpen()) { skip.disabled = true; skip.title = inputBlockReason(); }
    skip.addEventListener('click', () => { if (!inputOpen()) return; void runWt(record.id, 'skip', step => step('', prepAction('skip', record.id))).then(() => { if (pop?.el === el) paint(el, worktreeOf(record.id) ?? record, status, failure); }); });
    wtBusy.paint(record.id, 'skip', skip, () => inputOpen());
    actions.append(skip);
  }
  if (record.setup && (stage === 'preparing' || stage === 'setup-failed' || stage === 'ready')) {
    const output = node('button', 'lair-banner-action', popOutput === null ? t('workGit.wt.pop.showOutput') : t('workGit.wt.pop.hideOutput'));
    output.type = 'button';
    output.addEventListener('click', () => { void toggleSetupOutput(el, record, status, failure); });
    actions.append(output);
  }
  appendSessionButton(actions, record);
  body.push(actions);
  if (popOutput !== null) body.push(node('pre', 'lair-wt-output', popOutput || t('workGit.wt.pop.noOutput')));
  replaceKeepingFocus(el, body);
}

/** Restoring focus after rendering. watchWorktreeStatus must ignore this focusin as an entry event. */
let refocusing = false;

/** Replace window contents and restore keyboard focus to a button with matching text if a button inside previously had focus. */
function replaceKeepingFocus(el: HTMLElement, body: HTMLElement[]) {
  const active = document.activeElement;
  // Undo development pseudolocalization before comparison because it changes text after rendering.
  const label = active instanceof HTMLElement && active !== el && el.contains(active) ? plainText(active.textContent ?? '').trim() : undefined;
  el.replaceChildren(...body);
  if (!label) return;
  const same = Array.from(el.querySelectorAll<HTMLElement>('button, a, input, select')).find(item => item.textContent?.trim() === label && !(item as HTMLButtonElement).disabled);
  refocusing = true;
  try { same?.focus(); } finally { refocusing = false; }
}

/** Isolated copy window with source and copy directories, included and excluded counts and actions to apply to source, clean up and open folder. */
function paintCopy(el: HTMLElement, record: WorktreeView, status: WorktreeStatus | null, failure: string) {
  const body: HTMLElement[] = [];
  body.push(node('p', 'status-pop-title', t('workGit.wt.copy.title')));
  body.push(row(t('workGit.wt.copy.source'), node('span', 'lair-wt-path', record.sourceRoot)));
  (body[1].querySelector('.lair-wt-path') as HTMLElement).title = record.sourceRoot;
  const dir = node('span', 'lair-wt-dir');
  dir.append(node('span', 'lair-wt-path', record.dir));
  const copy = node('button', 'lair-banner-action lair-wt-copy', commonText('common.copy'));
  copy.type = 'button';
  copy.addEventListener('click', () => {
    navigator.clipboard.writeText(record.dir).then(() => toast(t('workGit.wt.pop.dirCopied'), 2000), () => toast(t('workGit.wt.pop.copyFail'), 3000));
  });
  dir.append(copy);
  (dir.firstElementChild as HTMLElement).title = record.dir;
  body.push(row(t('workGit.wt.copy.dir'), dir));
  body.push(row(t('workGit.wt.pop.state'), stageLabel(record)));
  const info = record.copy;
  if (info) {
    body.push(row(t('workGit.wt.copy.scope'), t('workGit.wt.copy.scopeValue', { included: info.included.toLocaleString('en-US'), size: sizeText(info.bytes), excluded: info.excluded.toLocaleString('en-US') })));
    if (info.lastApply) {
      const last = info.lastApply;
      body.push(row(t('workGit.wt.copy.lastApply'), t('workGit.wt.copy.lastApplyValue', { time: formatRelativeTime(last.at), written: last.written, skipped: last.skipped, failed: last.failed })));
      if (last.backupDir) body.push(row(t('workGit.wt.copy.backup'), node('span', 'lair-wt-path', last.backupDir)));
    }
  }
  if (record.outOfRoot || status?.outOfRoot) {
    body.push(node('p', 'lair-wt-note', t('workGit.wt.copy.outOfRoot')));
  } else if (record.stage === 'broken') {
    body.push(node('p', 'lair-wt-note lair-wt-error', errorText(record.error, record.errorI18n) || t('workGit.wt.copy.broken')));
  } else if (status?.missing) {
    body.push(node('p', 'lair-wt-note lair-wt-error', t('workGit.wt.copy.missing')));
  } else if (!status && failure) {
    body.push(node('p', 'lair-wt-note lair-wt-error', failure));
  }
  const actions = node('div', 'status-pop-actions');
  const apply = node('button', 'lair-banner-action', t('workGit.wt.copy.apply'));
  apply.type = 'button';
  apply.disabled = Boolean(record.stage !== 'ready' || record.outOfRoot || status?.outOfRoot || status?.missing);
  apply.title = t('workGit.wt.copy.applyTitle');
  if (!inputOpen()) { apply.disabled = true; apply.title = inputBlockReason(); }
  apply.addEventListener('click', () => {
    if (!inputOpen()) return;
    runFromWindow(record.id, 'copy', () => window.lair.request({ kind: 'copy-view', action: 'apply', worktreeId: record.id }), reason => t('workGit.wt.cp.previewFail', { reason }), (first, step) => openCopyApplyDialog(record.id, first, step));
  });
  wtBusy.paint(record.id, 'copy', apply, () => inputOpen() && !(record.stage !== 'ready' || record.outOfRoot || status?.outOfRoot || status?.missing));
  actions.append(apply);
  if (record.stage === 'ready' || record.stage === 'broken') {
    const clean = node('button', 'lair-banner-action', t('workGit.wt.pop.clean'));
    clean.type = 'button';
    clean.title = t('workGit.wt.copy.cleanTitle');
    if (!inputOpen()) { clean.disabled = true; clean.title = inputBlockReason(); }
    clean.addEventListener('click', () => {
      if (!inputOpen()) return;
      runFromWindow(record.id, 'copyClean', () => window.lair.request({ kind: 'copy-view', action: 'clean', worktreeId: record.id }), reason => t('workGit.wt.clean.previewFail', { reason }), (first, step) => openCopyCleanDialog(record.id, first, step));
    });
    wtBusy.paint(record.id, 'copyClean', clean, () => inputOpen());
    actions.append(clean);
  }
  // Omit folder opening on older remote computers that did not advertise support.
  if (!remoteGuestWindow() || hostSupports(GUEST_FEATURE_REMOTE_EDITOR)) {
    const open = node('button', 'lair-banner-action', t('workGit.wt.pop.openFolder'));
    open.type = 'button';
    open.disabled = Boolean(record.outOfRoot || status?.missing || record.stage === 'removed');
    if (!inputOpen()) { open.disabled = true; open.title = inputBlockReason(); }
    open.addEventListener('click', () => { void openFolderInEditor(record.dir); });
    actions.append(open);
  }
  appendSessionButton(actions, record);
  body.push(actions);
  replaceKeepingFocus(el, body);
}

/** Linked conversation button. List rows open this window regardless of conversation. Show this navigation button inside only if the conversation still exists. */
function appendSessionButton(actions: HTMLElement, record: WorktreeView) {
  const linked = record.sessions[0];
  const alive = linked ? app.snapshot?.sessions.find((item: SessionSummary) => item.id === linked.id) : undefined;
  if (!alive) return;
  const button = node('button', 'lair-banner-action', t('workGit.wt.pop.openChat'));
  button.type = 'button';
  button.title = alive.title;
  button.addEventListener('click', () => { closeWindow(false); revealSession(alive.id); });
  actions.append(button);
}

async function toggleSetupOutput(el: HTMLElement, record: WorktreeView, status: WorktreeStatus | null, failure: string) {
  if (popOutput !== null) popOutput = null;
  else {
    try { popOutput = (await window.lair.request({ kind: 'worktree-prep-view', action: 'output', worktreeId: record.id })).output ?? ''; }
    catch (reason) { toast(t('workGit.wt.pop.outputFail', { reason: messageOf(reason) }), 5000); return; }
  }
  if (pop?.el === el) { paint(el, worktreeOf(record.id) ?? record, status, failure); placeWindow(); }
}

/** Open via the pane header chip. For 'reserved' IDs show only the reservation explanation before creation. */
export function openWorktreeWindow(id: string, opener: HTMLElement, session: Session | null, showOutput = false) {
  const same = pop?.key === id && pop.opener === opener;
  closeWindow();
  if (same) return;
  const el = node('div', 'skills-popover lair-status-pop lair-wt-pop');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('workGit.wt.pop.title'));
  el.tabIndex = -1;
  document.body.append(el);
  if (!mountWindow(el, opener, id)) return;
  if (id === 'reserved') {
    const path = session?.projectPath ?? '';
    if (session?.isolation?.kind === 'copy') {
      el.append(node('p', 'status-pop-title', t('workGit.wt.reserved.copyTitle')),
        node('p', 'lair-wt-note', t('workGit.wt.reserved.copyNote', { name: folderName(path) })));
      placeWindow();
      el.focus();
      return;
    }
    const base = session?.isolation?.base || currentBranch(path);
    el.append(node('p', 'status-pop-title', t('workGit.wt.reserved.worktreeTitle')),
      node('p', 'lair-wt-note', t('workGit.wt.reserved.worktreeNote', { base: base ?? '' })));
    placeWindow();
    el.focus();
    return;
  }
  const record = worktreeOf(id);
  if (!record) {
    el.append(node('p', 'status-pop-title', t('workGit.wt.pop.title')), node('p', 'lair-wt-note lair-wt-error', t('workGit.wt.noRecord')));
    placeWindow();
    el.focus();
    return;
  }
  const seq = ++popSeq;
  paint(el, record, null, '');
  placeWindow();
  el.focus();
  if (record.kind !== 'copy') readGithubQuiet(record.dir, () => pop?.el === el && seq === popSeq);
  if (showOutput && record.setup) void toggleSetupOutput(el, record, null, '');
  // While open, records follow snapshot changes including stage and location outside the working root. Read status once after opening.
  const alive = () => pop?.el === el && seq === popSeq;
  let reading = false;
  let again = false;
  const read = () => {
    if (!alive()) return;
    if (reading) { again = true; return; } // Coalesce reads requested during a pending read into one additional read after completion.
    reading = true;
    void window.lair.request({ kind: 'worktree-status', worktreeId: id }).then(
      status => { if (alive()) { paint(el, worktreeOf(id) ?? record, status, ''); placeWindow(); } },
      reason => { if (alive()) paint(el, worktreeOf(id) ?? record, null, t('workGit.wt.readStatusFail', { reason: messageOf(reason) })); },
    ).finally(() => { reading = false; if (again) { again = false; read(); } });
  };
  read();
  watchWorktreeStatus(el, record, alive, read);
}

/**
 * While open, refresh status when a conversation using this worktree folder changes state.
 * Batch events for two seconds but read within ten seconds of the first event. Read once on focus regain. Cancel all subscriptions and timers on close.
 */
function watchWorktreeStatus(el: HTMLElement, record: WorktreeView, alive: () => boolean, read: () => void) {
  // Refresh when the changed conversation uses this worktree folder or its descendants. Avoid summary status filters because reply chunks update only that conversation,
  // leaving app.snapshot.sessions status potentially stale even at request completion. Notifications without conversation IDs (full refresh) also trigger reads.
  const dir = record.dir.replace(/[\\/]+$/, '');
  const concerns = (sessionId?: string) => {
    if (!sessionId) return true;
    const path = app.snapshot?.sessions.find(item => item.id === sessionId)?.projectPath;
    return Boolean(path && (path === dir || path.startsWith(`${dir}/`) || path.startsWith(`${dir}\\`)));
  };
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let cap: ReturnType<typeof setTimeout> | undefined;
  const clear = () => { clearTimeout(quiet); clearTimeout(cap); quiet = cap = undefined; };
  const fire = () => {
    clear();
    if (alive()) read();
  };
  // Read after two quiet seconds or within ten seconds of the first notification under continuous activity, roughly every ten seconds during replies.
  const unsubscribe = window.lair.onChanged((sessionId, _change, scope) => {
    if (scope === 'pane-sets' || scope === 'schedules' || !alive() || !concerns(sessionId)) return;
    clearTimeout(quiet);
    quiet = setTimeout(fire, 2000);
    cap ??= setTimeout(fire, 10_000);
  });
  const onFocus = () => { if (alive()) { clear(); read(); } };
  // Refresh only on focus entering from outside. Ignore Tab navigation between buttons inside.
  // Also ignore focus restoration to the same button after rendering. Detached button focus falls back to the document and returns like outside focus.
  // Without this guard, reading, rendering and restoring focus would continuously trigger new reads.
  const onFocusIn = (event: FocusEvent) => {
    if (refocusing) return;
    const from = event.relatedTarget;
    if (from instanceof Node && (el.contains(from) || !from.isConnected)) return;
    onFocus();
  };
  el.addEventListener('focusin', onFocusIn);
  window.addEventListener('focus', onFocus);
  popWatchStop = () => {
    clear();
    unsubscribe();
    el.removeEventListener('focusin', onFocusIn);
    window.removeEventListener('focus', onFocus);
  };
}

// ---------------------------------------------------------------------------
// Project worktree count group shows only worktrees created and tracked by the app.
// ---------------------------------------------------------------------------

/** Worktree records for this project excluding deleted ones, in snapshot order by recent use. */
export function projectWorktrees(project: Project): WorktreeView[] {
  // Show only the five most recent removed entries as cleaned up.
  let removed = 0;
  // Resolve independently of conversation membership. Use the recorded source ID if registered, otherwise match by sourceRoot.
  // Registering the same path again relinks the record to the new ID.
  const registered = new Set((app.snapshot?.projects ?? []).map(item => item.id));
  return (app.snapshot?.worktrees ?? []).filter(item => (item.projectId && registered.has(item.projectId) ? item.projectId === project.id : projectOf(item.sourceRoot)?.id === project.id)
    && (item.stage !== 'removed' || ++removed <= 5));
}

let listCollapsed = false;
export function worktreeListCollapsed(): boolean { return listCollapsed; }
export function toggleWorktreeList() { listCollapsed = !listCollapsed; }

/** Row with branch, linked conversation title, status and last use. Open the linked conversation or, if absent, the worktree window for merge, cleanup and folder access. The trailing menu button also opens it. */
/**
 * Sidebar worktree PR chip shows #N, status and check summary for open PRs. It shares the row click action without a separate button.
 * Truncate to one line to maintain row height. Use the same semantic colors as .pr-chip.
 */
const PR_ROW_SUMMARY = () => ({ pass: t('workGit.wt.row.pass'), fail: t('workGit.wt.row.fail'), pending: t('workGit.wt.row.pending'), cancel: t('workGit.wt.row.cancel'), 'skip-only': t('workGit.wt.row.skipOnly'), none: '', unknown: '' }) as const;
const PR_ROW_TONE = { pass: ' is-pass', fail: ' is-fail', pending: ' is-pending', cancel: ' is-pending', 'skip-only': '', none: '', unknown: '' } as const;
function worktreeRowChip(record: WorktreeView): string {
  const pr = record.pr;
  if (!pr || record.stage === 'removed') return '';
  const open = pr.state === 'OPEN';
  const state = pr.state === 'MERGED' ? t('workGit.wt.row.merged') : pr.state === 'CLOSED' ? t('workGit.wt.row.closed') : pr.isDraft ? t('workGit.wt.row.draft') : t('workGit.wt.row.open');
  const summary = open ? PR_ROW_SUMMARY()[pr.checksSummary] : '';
  const text = `#${pr.number} ${summary ? `${summary}` : state}`;
  const title = t('workGit.wt.row.chipTitle', { n: pr.number, state, summary: open ? summary : '' });
  return `<span class="pr-chip pr-row-chip${open ? PR_ROW_TONE[pr.checksSummary] : ''}" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
}

export function worktreeRow(record: WorktreeView, options: { selected?: boolean; afterPick?: () => void } = {}): HTMLElement {
  const linked = record.sessions[0];
  const alive = linked ? app.snapshot?.sessions.find((item: SessionSummary) => item.id === linked.id) : undefined;
  const line = node('button', `lair-wt-item${record.stage === 'broken' || record.stage === 'recovery-needed' ? ' broken' : ''}${record.stage === 'removed' ? ' removed' : ''}`) as HTMLButtonElement;
  line.type = 'button';
  const title = alive ? alive.title : t('workGit.wt.row.noChat');
  const branchName = record.kind === 'copy' ? t('workGit.wt.where.copy', { name: folderName(record.sourceRoot) }) : record.branch;
  const label = record.kind === 'copy' ? `<span class="lair-wt-item-branch">${escapeHtml(branchName)}</span>` : `<span class="pane-where-branch">${branchSvg()}<span class="lair-wt-item-branch">${escapeHtml(branchName)}</span></span>`;
  const stateText = listStateLabel(record);
  const timeText = formatRelativeTime(record.lastUsedAt);
  // One line with branch, status and PR chips and time. Move the conversation title to the tooltip. The accessible name includes visible PR chip text.
  line.innerHTML = `<span class="lair-wt-item-top">${label}`
    + `<span class="lair-wt-item-state">${escapeHtml(stateText)}${worktreeRowChip(record)}</span>`
    + `<span class="lair-wt-item-time">${escapeHtml(timeText)}</span></span>`;
  line.title = [record.dir, errorText(record.error, record.errorI18n), title].filter(Boolean).join('\n');
  // Open the linked conversation if present. Focus tracking moves Git location and sidebar history to this worktree. Otherwise open the worktree window.
  line.addEventListener('click', () => {
    if (alive) { revealSession(alive.id); options.afterPick?.(); return; }
    openWorktreeWindow(record.id, line, null);
  });
  // Always offer the worktree window via the trailing button. Wrap the row to avoid nested buttons.
  const more = node('button', 'lair-wt-row-more') as HTMLButtonElement;
  more.type = 'button';
  more.title = t('workGit.wt.row.more');
  more.setAttribute('aria-label', t('workGit.wt.row.more'));
  more.innerHTML = '<span aria-hidden="true">…</span>';
  more.addEventListener('click', () => { openWorktreeWindow(record.id, more, null); });
  const row = node('div', `lair-wt-row${options.selected ? ' is-selected' : ''}`);
  row.dataset.worktreeId = record.id;
  row.dataset.hasChat = alive ? 'true' : 'false';
  if (options.selected) line.setAttribute('aria-current', 'true');
  row.append(line, more);
  paintWorktreeRow(record.id, row);
  return row;
}

// ---------------------------------------------------------------------------
// Project worktree settings dialog for entering and saving setup commands and previewing and approving the copy list.
// ---------------------------------------------------------------------------
const MB = 1024 * 1024;
const sizeText = (bytes: number) => bytes >= MB ? `${(bytes / MB).toFixed(1)}MB` : bytes >= 1024 ? `${Math.ceil(bytes / 1024)}KB` : `${bytes}B`;

function paintSettings(el: HTMLElement, project: Project, settings: WorktreeSettings | null, preview: WorktreeIncludePreview | null, failure: string) {
  const body: HTMLElement[] = [node('p', 'status-pop-title', t('workGit.wt.set.title'))];
  if (failure) { body.push(node('p', 'lair-wt-note lair-wt-error', failure)); el.replaceChildren(...body); return; }
  if (!settings) { body.push(node('p', 'lair-wt-note', t('workGit.wt.set.reading'))); el.replaceChildren(...body); return; }
  body.push(node('p', 'lair-wt-label lair-wt-head', t('workGit.wt.set.setupHead')));
  const input = node('textarea', 'lair-wt-input') as HTMLTextAreaElement;
  input.rows = 3;
  input.maxLength = 10_000;
  input.spellcheck = false;
  input.placeholder = t('workGit.wt.set.setupPlaceholder');
  input.value = settings.setupCommand ?? '';
  input.setAttribute('aria-label', t('workGit.wt.set.setupLabel'));
  body.push(input);
  body.push(node('p', 'lair-wt-note', t('workGit.wt.set.setupNote')));
  // Allow remote edits only for connections supporting temporary preview. Otherwise keep fields read-only and explain why.
  const open = inputOpen();
  const editable = remoteTempOpen() && open;
  if (window.lair.remote.mode === 'remote') body.push(node('p', 'lair-wt-note', !open ? inputBlockReason() : t(editable ? 'workGit.wt.set.runsRemote' : 'workGit.wt.set.readOnlyRemote')));
  input.readOnly = !editable;
  const actions = node('div', 'status-pop-actions');
  const save = node('button', 'lair-banner-action', commonText('common.save'));
  save.type = 'button';
  save.disabled = !editable;
  if (!open) save.title = inputBlockReason();
  save.addEventListener('click', () => {
    if (!inputOpen()) return;
    save.disabled = true;
    void window.lair.request({ kind: 'worktree-prep', action: 'save-command', sourceRoot: project.path, command: input.value })
      .then(result => { toast(result.settings?.setupCommand ? t('workGit.wt.set.setupSaved') : t('workGit.wt.set.setupCleared'), 2500); },
        reason => { toast(t('workGit.wt.set.saveFail', { reason: messageOf(reason) }), 5000); })
      .finally(() => { save.disabled = !editable; });
  });
  actions.append(save);
  body.push(actions);
  body.push(node('p', 'lair-wt-label lair-wt-head', t('workGit.wt.set.copyHead')));
  if (!preview) body.push(node('p', 'lair-wt-note', t('workGit.wt.set.copyReading')));
  else if (!preview.hasPatternFile) body.push(node('p', 'lair-wt-note', t('workGit.wt.set.noPattern')));
  else {
    body.push(node('p', 'lair-wt-note', t('workGit.wt.set.matchCount', { n: preview.count, size: sizeText(preview.bytes) })));
    if (preview.files.length) {
      const list = node('ul', 'lair-wt-files');
      for (const file of preview.files) {
        const item = node('li', 'lair-wt-file');
        item.append(node('span', 'lair-wt-file-path', file.path), node('span', 'lair-wt-file-size', sizeText(file.size)));
        list.append(item);
      }
      body.push(list);
    }
    if (preview.skipped.length) {
      const list = node('ul', 'lair-wt-files lair-wt-skipped');
      for (const item of preview.skipped) {
        const line = node('li', 'lair-wt-file');
        line.append(node('span', 'lair-wt-file-path', item.path), node('span', 'lair-wt-file-size', wireLocal(item.reasonI18n, item.reason)));
        list.append(line);
      }
      body.push(list);
    }
    if (preview.overLimit) body.push(node('p', 'lair-wt-note lair-wt-error', wireLocal(preview.overLimitI18n, preview.overLimit)));
    else if (preview.approved) body.push(node('p', 'lair-wt-note', t('workGit.wt.set.approved')));
    else if (preview.changed) body.push(node('p', 'lair-wt-note lair-wt-error', t('workGit.wt.set.changed')));
    else if (preview.count) body.push(node('p', 'lair-wt-note', t('workGit.wt.set.notApproved')));
    const approve = node('button', 'lair-banner-action', t('workGit.wt.set.approve'));
    approve.type = 'button';
    approve.disabled = !editable || Boolean(preview.overLimit) || preview.approved || preview.count === 0;
    if (!open) approve.title = inputBlockReason();
    approve.addEventListener('click', () => {
      if (!inputOpen()) return;
      approve.disabled = true;
      void window.lair.request({ kind: 'worktree-prep', action: 'approve', sourceRoot: project.path, hash: preview.hash })
        .then(result => { toast(t('workGit.wt.set.approvedToast'), 2500); if (pop?.el === el && result.settings && result.preview) { paintSettings(el, project, result.settings, result.preview, ''); placeWindow(); } },
          reason => { toast(t('workGit.wt.set.approveFail', { reason: messageOf(reason) }), 5000); approve.disabled = false; });
    });
    const row2 = node('div', 'status-pop-actions');
    row2.append(approve);
    body.push(row2);
  }
  el.replaceChildren(...body);
}

/** Open from the settings button in the project worktree group header. */
export function openWorktreeSettings(project: Project, opener: HTMLElement) {
  const key = `settings:${project.id}`;
  const same = pop?.key === key && pop.opener === opener;
  closeWindow();
  if (same) return;
  const el = node('div', 'skills-popover lair-status-pop lair-wt-pop');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('workGit.wt.set.title'));
  el.tabIndex = -1;
  document.body.append(el);
  if (!mountWindow(el, opener, key)) return;
  const seq = ++popSeq;
  paintSettings(el, project, null, null, '');
  placeWindow();
  el.focus();
  const alive = () => pop?.el === el && seq === popSeq;
  void window.lair.request({ kind: 'worktree-prep-view', action: 'settings', sourceRoot: project.path }).then(
    result => {
      if (!alive() || !result.settings) return;
      const settings = result.settings;
      paintSettings(el, project, settings, null, ''); placeWindow();
      void window.lair.request({ kind: 'worktree-prep-view', action: 'preview', sourceRoot: project.path }).then(
        full => { if (alive() && full.preview) { paintSettings(el, project, settings, full.preview, ''); placeWindow(); } },
        reason => { if (alive()) { paintSettings(el, project, settings, null, ''); el.append(node('p', 'lair-wt-note lair-wt-error', t('workGit.wt.set.copyListFail', { reason: messageOf(reason) }))); placeWindow(); } });
    },
    reason => { if (alive()) { paintSettings(el, project, null, null, t('workGit.wt.set.readFail', { reason: messageOf(reason) })); placeWindow(); } });
}

// ---------------------------------------------------------------------------
// Click the branch name in the changes panel header to list, search, switch, create or rename branches. Show rejection messages as toasts.
// ---------------------------------------------------------------------------

/** Worktree records using this folder or a descendant as working directory. Exclude deleted records and locations outside the working root. */
export function worktreeForFolder(folder: string): WorktreeView | undefined {
  const trim = (path: string) => path.replace(/[\\/]+$/, '');
  const here = trim(folder);
  let found: WorktreeView | undefined;
  for (const record of app.snapshot?.worktrees ?? []) {
    // Isolated copies are outside Git worktrees and skip base comparisons and branch views.
    if (record.stage === 'removed' || record.outOfRoot || record.kind === 'copy') continue;
    const dir = trim(record.dir);
    if (here !== dir && !here.startsWith(`${dir}/`) && !here.startsWith(`${dir}\\`)) continue;
    if (!found || dir.length > found.dir.length) found = record;
  }
  return found;
}

interface BranchPane { list: BranchInfo[] | null; current?: string; commit?: string; query: string; mode: 'list' | 'create' | 'rename'; busy: boolean; failure: string }

function paintBranches(el: HTMLElement, folder: string, state: BranchPane, after: () => void) {
  const body: HTMLElement[] = [node('p', 'status-pop-title', t('workGit.wt.br.title'))];
  if (state.failure) body.push(node('p', 'lair-wt-note lair-wt-error', state.failure));
  if (!state.list) {
    if (!state.failure) body.push(node('p', 'lair-wt-note', t('workGit.wt.br.reading')));
    el.replaceChildren(...body);
    return;
  }
  const act = (request: { action: 'create' | 'switch' | 'rename'; name: string; from?: string }) => {
    if (state.busy || !inputOpen()) return;
    state.busy = true;
    paintBranches(el, folder, state, after);
    const send = () => window.lair.request({ kind: 'branch-change', folder, ...request } as Extract<AppRequest, { kind: 'branch-change' }>);
    const succeed = (result: unknown) => {
      const done = (result as BranchResult).done;
      forgetRemoteRead(folder);
      if (pop?.el === el) closeWindow();
      if (done) toast(done, 4000);
      after();
      void refreshAllAndWait().then(() => scheduleRender());
    };
    const settle = () => { state.busy = false; if (pop?.el === el) { paintBranches(el, folder, state, after); placeWindow(); } };
    const fail = (reason: unknown) => { toast(messageOf(reason), 6000); settle(); };
    void send().then(succeed, fail);
  };
  if (state.mode === 'list') {
    const find = node('input', 'lair-wt-input') as HTMLInputElement;
    find.type = 'search';
    find.placeholder = t('workGit.wt.br.find');
    find.setAttribute('aria-label', t('workGit.wt.br.find'));
    find.value = state.query;
    body.push(find);
    const listEl = node('div', 'lair-branch-list');
    listEl.setAttribute('role', 'listbox');
    const fill = () => {
      const words = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const shown = state.list!.filter(item => words.every(word => item.name.toLowerCase().includes(word)));
      listEl.replaceChildren(...(shown.length ? shown.map(item => branchLine(item, state, act)) : [node('p', 'lair-wt-note', t('workGit.wt.br.noMatch'))]));
    };
    find.addEventListener('input', () => { state.query = find.value; fill(); });
    fill();
    body.push(listEl);
    if (!state.current) body.push(node('p', 'lair-wt-note', t('workGit.wt.br.detached', { commit: state.commit ?? '' })));
    const actions = node('div', 'status-pop-actions');
    const create = node('button', 'lair-banner-action', t('workGit.wt.br.create'));
    create.type = 'button';
    create.title = t('workGit.wt.br.createTitle');
    create.disabled = state.busy || !inputOpen();
    if (!inputOpen()) create.title = inputBlockReason();
    create.addEventListener('click', () => { if (!inputOpen()) return; state.mode = 'create'; paintBranches(el, folder, state, after); placeWindow(); });
    const rename = node('button', 'lair-banner-action', t('workGit.wt.br.rename'));
    rename.type = 'button';
    rename.title = t('workGit.wt.br.renameTitle');
    rename.disabled = state.busy || !state.current || !inputOpen();
    if (!inputOpen()) rename.title = inputBlockReason();
    rename.addEventListener('click', () => { if (!inputOpen()) return; state.mode = 'rename'; paintBranches(el, folder, state, after); placeWindow(); });
    actions.append(create, rename);
    body.push(actions);
    el.replaceChildren(...body);
    return;
  }
  const rename = state.mode === 'rename';
  body.push(node('p', 'lair-wt-label lair-wt-head', rename ? t('workGit.wt.br.renameHead', { name: state.current ?? '' }) : t('workGit.wt.br.newName')));
  const input = node('input', 'lair-wt-input') as HTMLInputElement;
  input.type = 'text';
  input.maxLength = 200;
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.setAttribute('aria-label', rename ? t('workGit.wt.br.newName') : t('workGit.wt.br.name'));
  input.value = rename ? state.current ?? '' : '';
  input.disabled = state.busy;
  body.push(input);
  body.push(node('p', 'lair-wt-note', rename ? t('workGit.wt.br.renameNote') : t('workGit.wt.br.createNote')));
  const submit = () => {
    if (!inputOpen()) return;
    const name = input.value.trim();
    if (!name) { toast(t('workGit.wt.br.nameRequired'), 3000); return; }
    act(rename ? { action: 'rename', name, ...(state.current ? { from: state.current } : {}) } : { action: 'create', name });
  };
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit(); } });
  const actions = node('div', 'status-pop-actions');
  const ok = node('button', 'lair-banner-action', rename ? t('workGit.wt.br.rename') : t('workGit.wt.br.make'));
  ok.type = 'button';
  ok.disabled = state.busy || !inputOpen();
  if (!inputOpen()) ok.title = inputBlockReason();
  ok.addEventListener('click', submit);
  const back = node('button', 'lair-banner-action', commonText('common.cancel'));
  back.type = 'button';
  back.disabled = state.busy;
  back.addEventListener('click', () => { state.mode = 'list'; paintBranches(el, folder, state, after); placeWindow(); });
  actions.append(ok, back);
  body.push(actions);
  el.replaceChildren(...body);
  input.focus();
  input.select();
}

function branchLine(item: BranchInfo, state: BranchPane, act: (request: { action: 'switch'; name: string }) => void): HTMLElement {
  const line = node('button', `lair-branch-item${item.current ? ' current' : ''}`) as HTMLButtonElement;
  line.type = 'button';
  line.setAttribute('role', 'option');
  line.setAttribute('aria-selected', String(Boolean(item.current)));
  const sub = item.usedBy ? t('workGit.wt.br.usedByOther') : [item.time ? formatRelativeTime(item.time) : '', item.subject ?? ''].filter(Boolean).join(' · ');
  line.innerHTML = `<span class="lair-branch-item-top"><span class="pane-where-branch">${branchSvg()}<span class="lair-wt-item-branch">${escapeHtml(item.name)}</span></span>`
    + `${item.current ? `<span class="lair-wt-item-state">${escapeHtml(t('workGit.wt.br.current'))}</span>` : ''}</span>`
    + `${sub ? `<span class="lair-branch-item-sub">${escapeHtml(sub)}</span>` : ''}`;
  line.title = [item.name, item.usedBy ? t('workGit.wt.br.usedBy', { name: item.usedBy }) : ''].filter(Boolean).join('\n');
  line.disabled = state.busy || Boolean(item.usedBy) || !inputOpen();
  if (!inputOpen()) line.title = inputBlockReason();
  if (!item.current) line.addEventListener('click', () => act({ action: 'switch', name: item.name }));
  return line;
}

/** Open from the changes panel header branch name. The caller uses after to reload the list following changes. */
export function openBranchWindow(folder: string, opener: HTMLElement, after: () => void) {
  const key = `branch:${folder}`;
  const same = pop?.key === key && pop.opener === opener;
  closeWindow();
  if (same) return;
  const el = node('div', 'skills-popover lair-status-pop lair-wt-pop lair-branch-pop');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('workGit.wt.br.title'));
  el.tabIndex = -1;
  document.body.append(el);
  if (!mountWindow(el, opener, key)) return;
  const seq = ++popSeq;
  const state: BranchPane = { list: null, query: '', mode: 'list', busy: false, failure: '' };
  paintBranches(el, folder, state, after);
  placeWindow();
  el.focus();
  void window.lair.request({ kind: 'branch-view', action: 'list', folder }).then(
    result => {
      if (pop?.el !== el || seq !== popSeq) return;
      state.list = result.branches ?? [];
      if (result.branch) state.current = result.branch;
      if (result.commit) state.commit = result.commit;
      paintBranches(el, folder, state, after);
      placeWindow();
      el.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    },
    reason => { if (pop?.el === el && seq === popSeq) { state.failure = t('workGit.wt.br.readFail', { reason: messageOf(reason) }); paintBranches(el, folder, state, after); placeWindow(); } });
}

// ---------------------------------------------------------------------------
// Merge and cleanup use the standard confirmDialog. The backend recomputes previews on every open.
// ---------------------------------------------------------------------------

/** Group merge, cleanup, apply and copy cleanup buttons by worktree ID. Allow only one operation per worktree at a time. */
const wtBusy = createBusyGroup();
/** Whether a worktree operation such as merge, base update or cleanup is running. External callers including child conversation chip menus match button locks. */
export function worktreeBusy(id: string): boolean { return wtBusy.running(id); }
/** Dim sidebar worktree rows (.lair-wt-row) for the same request interval and key (worktree ID) as wtBusy. */
const wtRowBusy = createBusyGroup({ look: 'dim' });
const ROW_ROLE = 'row';

/** Apply current dimming when sidebar worktree rows rerender. */
function paintWorktreeRow(id: string, row: HTMLElement): void { wtRowBusy.paint(id, ROW_ROLE, row); }

/**
 * Run button locking and row dimming together in manual mode. Lock throughout and show progress only during step.
 * The returned step wraps the same request promise with both indicators so the request runs once.
 */
function runWt<T>(id: string, role: string, work: (step: BusyStep) => Promise<T>): Promise<T | undefined> {
  return wtBusy.run(id, role, outer => wtRowBusy.run(id, ROW_ROLE, inner => work((text, promise) => outer(text, inner(text, promise))), { manual: true }), { manual: true });
}

/** If provided, step wraps only one request without a dialog. */
const stepWrap = <U>(step: BusyStep | undefined, promise: Promise<U>): Promise<U> => step ? step('', promise) : promise;

/**
 * On worktree window button click, capture the current window element and await only the initial preview with locked buttons and spinner.
 * If the window closed or changed before the response, skip confirmation. Otherwise close it, restore focus to its opener and start confirmation.
 * Confirmation and result dialogs remain outside step. Keep the lock until the flow ends.
 */
function runFromWindow<P>(id: string, role: string, read: () => Promise<P>, failText: (reason: string) => string, open: (first: P, step: BusyStep) => Promise<void>): void {
  const el = pop?.el;
  runPreviewed(id, role, read, failText, open, () => {
    if (!el || pop?.el !== el) return false;
    closeWindow(true);
    return true;
  });
}

/**
 * Await the first preview inside runWt. Notify on failure and start confirmation if proceed returns true. Window buttons (runFromWindow) and
 * external callers (startMergeDialog) share this order. Limit proceed to entry-specific window identity checks and closing.
 */
function runPreviewed<P>(id: string, role: string, read: () => Promise<P>, failText: (reason: string) => string, open: (first: P, step: BusyStep) => Promise<void>,
  proceed: () => boolean = () => true): void {
  void runWt(id, role, async step => {
    let first: P;
    try { first = await step('', read()); }
    catch (reason) { toast(failText(messageOf(reason)), 6000); return; }
    if (!proceed()) return;
    await open(first, step);
  });
}

/**
 * Open merge from outside the worktree window via a child conversation strip chip menu. Follow the same runPreviewed sequence, skipping only the window check because there is no window to close.
 */
export function startMergeDialog(id: string): void {
  if (!inputOpen()) return;
  runPreviewed(id, 'merge', () => readMergePreview(id), reason => t('workGit.wt.merge.previewFail', { reason }), (first, step) => openMergeDialog(id, first, step));
}

/** Request merge or cleanup and refresh the snapshot. Notify and return null on rejection. Optional step covers only request and refresh, excluding confirmation. */
async function mergeAction(request: Extract<AppRequest, { kind: 'worktree-merge' }>, failure: string, step?: BusyStep): Promise<WorktreeMergeResult | null> {
  if (!inputOpen()) { toast(inputBlockReason(), 3500); return null; }
  const wrap = <U>(promise: Promise<U>): Promise<U> => step ? step('', promise) : promise;
  try { const done = await wrap(window.lair.request(request)); forgetRemoteRead(); return done; }
  catch (reason) { toast(`${failure} ${messageOf(reason)}`, 7000); return null; }
  finally { await wrap(refreshAllAndWait()); scheduleRender(); }
}

const kindMark = (kind: 'added' | 'deleted' | 'modified') => t(`workGit.wt.kind.${kind}`);

function mergeContent(preview: Awaited<ReturnType<typeof readMergePreview>> & object, record: WorktreeView | undefined): { content: HTMLElement; read: () => { method: WorktreeMergeMethod; message: string } } {
  const content = node('div', 'lair-merge');
  const name = `lair-merge-method-${Date.now()}`;
  const methods = node('div', 'lair-merge-methods');
  const radios: Array<{ input: HTMLInputElement; method: WorktreeMergeMethod }> = [];
  for (const [method, label, hint] of [['squash', t('workGit.wt.pop.squash'), t('workGit.wt.merge.squashHint')], ['merge', t('workGit.wt.pop.mergeCommit'), t('workGit.wt.merge.commitHint')]] as const) {
    const line = node('label', 'lair-merge-method');
    const input = node('input') as HTMLInputElement;
    input.type = 'radio'; input.name = name; input.checked = method === 'squash';
    radios.push({ input, method });
    line.append(input, node('span', '', t('workGit.wt.merge.methodLine', { label, hint })));
    methods.append(line);
  }
  const message = node('textarea', 'lair-wt-input lair-merge-message') as HTMLTextAreaElement;
  message.rows = 3;
  message.value = preview.message;
  message.setAttribute('aria-label', t('workGit.wt.merge.messageLabel'));
  message.spellcheck = false;
  content.append(methods, node('p', 'lair-wt-note', t('workGit.wt.merge.messageLabel')), message);
  if (preview.dirty > 0) content.append(node('p', 'lair-wt-note', t('workGit.wt.merge.dirty', { n: preview.dirty })));
  content.append(node('p', 'lair-wt-note', t('workGit.wt.merge.files', { n: preview.files.length + preview.dropped, base: preview.base, behind: preview.behind ?? 0 })));
  const list = node('ul', 'lair-wt-files');
  for (const entry of preview.files) {
    const item = node('li', 'lair-wt-file');
    item.append(node('span', 'lair-wt-file-path', entry.path), node('span', 'lair-wt-file-size', entry.binary ? t('workGit.wt.merge.binary', { kind: kindMark(entry.kind) }) : `${kindMark(entry.kind)}${entry.added !== undefined ? ` +${entry.added} -${entry.removed ?? 0}` : ''}`));
    list.append(item);
  }
  if (preview.dropped) list.append(node('li', 'lair-wt-file', t('workGit.wt.merge.more', { n: String(preview.dropped) })));
  if (!preview.files.length) list.append(node('li', 'lair-wt-file', record ? t('workGit.wt.merge.noCommitted') : t('workGit.wt.merge.noFiles')));
  content.append(list);
  return { content, read: () => ({ method: radios.find(item => item.input.checked)?.method ?? 'squash', message: message.value }) };
}

async function readMergePreview(id: string) {
  return await window.lair.request({ kind: 'worktree-merge-view', action: 'merge', worktreeId: id });
}

/** Confirm merge into the base branch. If source requirements fail, show only the reason and block execution. Recheck reloads conditions. */
async function openMergeDialog(id: string, first?: Awaited<ReturnType<typeof readMergePreview>>, step?: BusyStep) {
  if (!inputOpen()) { toast(inputBlockReason(), 3500); return; }
  for (let again = 0; again < 20; again++) {
    let preview: Awaited<ReturnType<typeof readMergePreview>>;
    try { preview = again === 0 && first ? first : await stepWrap(step, readMergePreview(id)); }
    catch (reason) { toast(t('workGit.wt.merge.previewFail', { reason: messageOf(reason) }), 6000); return; }
    if (preview.error) { await confirmDialog({ title: t('workGit.wt.merge.cannotTitle'), body: errorText(preview.error, preview.errorI18n), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') }); return; }
    if (preview.problems.length) {
      const body = t('workGit.wt.merge.cannotBody', { base: preview.base, problems: preview.problems.map((text, index) => `· ${wireLocal(preview.problemsI18n?.[index], text)}`).join('\n') });
      if (!await confirmDialog({ title: t('workGit.wt.merge.cannotTitle'), body, confirmLabel: t('workGit.wt.pop.recheck'), cancelLabel: commonText('common.close') })) return;
      continue;
    }
    const record = worktreeOf(id);
    const form = mergeContent(preview, record);
    const ok = await confirmDialog({ title: t('workGit.wt.merge.title'), confirmLabel: t('workGit.wt.merge.confirm'), content: form.content,
      body: t('workGit.wt.merge.body', { branch: record?.branch ?? t('workGit.wt.clean.fallbackName'), base: preview.base, original: !(preview.sourceBranch && preview.sourceBranch !== preview.base), ahead: preview.ahead }) });
    if (!ok) return;
    const { method, message } = form.read();
    if (!message.trim()) { toast(t('workGit.wt.merge.messageRequired'), 4000); return; }
    const result = await mergeAction({ kind: 'worktree-merge', action: 'merge', worktreeId: id, method, message, expectHead: preview.head }, t('workGit.wt.merge.fail'), step);
    if (result) await showMergeResult(id, result, step);
    return;
  }
}

/** Merge outcomes include success (suggest cleanup), conflict (update from base in the worktree to resolve), recovery required (source state and actions) and others. */
async function showMergeResult(id: string, result: WorktreeMergeResult, step?: BusyStep) {
  if (result.outcome === 'merged') {
    if (await confirmDialog({ title: t('workGit.wt.merge.doneTitle'), body: wireLocal(result.messageI18n, result.message), confirmLabel: t('workGit.wt.merge.cleanNow'), cancelLabel: t('workGit.wt.merge.later') })) await openCleanDialog(id, undefined, step);
    return;
  }
  if (result.outcome === 'conflict') {
    const files = result.conflicts ?? [];
    const body = t('workGit.wt.merge.conflictBody', { message: wireLocal(result.messageI18n, result.message), files: files.slice(0, 20).map(file => `· ${file}`).join('\n'), more: files.length - 20 });
    if (await confirmDialog({ title: t('workGit.wt.merge.conflictTitle'), body, confirmLabel: t('workGit.wt.merge.syncResolve'), cancelLabel: commonText('common.close') })) await syncBase(id, step);
    return;
  }
  if (result.outcome === 'recovery-needed') {
    await confirmDialog({ title: t('workGit.wt.merge.recoveryTitle'), body: `${wireLocal(result.messageI18n, result.message)}${result.status?.length ? `\n\ngit status --short\n${result.status.join('\n')}` : ''}`, confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close'), danger: true });
    return;
  }
  await confirmDialog({ title: result.outcome === 'blocked' ? t('workGit.wt.merge.blockedTitle') : t('workGit.wt.merge.failedTitle'), body: wireLocal(result.messageI18n, result.message), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') });
}

/** After conflicts, pull the base into the worktree. On conflict fill the conversation composer with a resolution request without sending it. */
async function syncBase(id: string, step?: BusyStep) {
  const record = worktreeOf(id);
  const result = await mergeAction({ kind: 'worktree-merge', action: 'sync-base', worktreeId: id }, t('workGit.wt.merge.syncFail'), step);
  if (!result) return;
  if (result.outcome !== 'sync-conflict') {
    if (result.outcome === 'synced') toast(wireLocal(result.messageI18n, result.message), 6000);
    else await confirmDialog({ title: result.outcome === 'blocked' ? t('workGit.wt.merge.syncBlocked') : t('workGit.wt.merge.syncFail'), body: wireLocal(result.messageI18n, result.message), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') });
    return;
  }
  const files = result.conflicts ?? [];
  const sessionId = record?.sessions[0]?.id;
  if (!sessionId) { toast(t('workGit.wt.merge.noChat', { message: wireLocal(result.messageI18n, result.message), files: files.join(', ') }), 9000); return; }
  revealSession(sessionId);
  await stepWrap(step, refreshAllAndWait());
  const base = record?.baseRef || t('workGit.wt.merge.baseFallback');
  const filled = await fillComposer(sessionId, t('workGit.wt.merge.fixRequest', { base, files: files.join(', ') }));
  toast(filled ? t('workGit.wt.merge.filled', { n: files.length }) : t('workGit.wt.merge.left', { n: files.length, files: files.join(', ') }), 7000);
}

/** Cleanup confirmation lists losses. Offer delete alone if empty or discard all and delete otherwise. For branches without automatic deletion offer optional branch deletion, off by default. */
async function openCleanDialog(id: string, first?: Awaited<ReturnType<typeof readCleanPreview>>, step?: BusyStep) {
  if (!inputOpen()) { toast(inputBlockReason(), 3500); return; }
  let preview: Awaited<ReturnType<typeof readCleanPreview>>;
  try { preview = first ?? await stepWrap(step, readCleanPreview(id)); }
  catch (reason) { toast(t('workGit.wt.clean.previewFail', { reason: messageOf(reason) }), 6000); return; }
  if (preview.error) { await confirmDialog({ title: t('workGit.wt.clean.cannotTitle'), body: errorText(preview.error, preview.errorI18n), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') }); return; }
  const record = worktreeOf(id);
  const content = node('div', 'lair-merge');
  const lose = preview.lose;
  // With remote merge evidence, explain above the loss list that the PR's commits were excluded from losses.
  if (preview.remoteMerged) {
    const merged = preview.remoteMerged;
    const line = node('p', 'lair-wt-note pr-merged-note');
    line.append(t('workGit.wt.clean.remoteMerged', { n: merged.number }));
    if (/^https?:\/\//i.test(merged.url)) {
      const open = node('button', 'lair-handoff-open pr-small', t('workGit.wt.clean.openOnGithub')) as HTMLButtonElement;
      open.type = 'button';
      open.title = t('workGit.wt.clean.openUrl', { url: merged.url });
      open.addEventListener('click', () => { void window.lair.terminal.openLink(merged.url).catch((reason: unknown) => toast(t('workGit.wt.clean.openLinkFail', { reason: messageOf(reason) }), 4000)); });
      line.append(' ', open);
    }
    content.append(line);
  }
  if (lose.count > 0) {
    content.append(node('p', 'lair-wt-note lair-wt-error', t('workGit.wt.clean.lose', { n: lose.count })));
    const list = node('ul', 'lair-wt-files');
    lose.names.forEach((text, at) => list.append(node('li', 'lair-wt-file', wireLocal(lose.namesI18n?.[at], text))));
    if (lose.count > lose.names.length) list.append(node('li', 'lair-wt-file', t('workGit.wt.merge.more', { n: String(lose.count - lose.names.length) })));
    content.append(list);
  }
  let branchBox: HTMLInputElement | null = null;
  if (preview.branch.exists && preview.branch.autoDelete) {
    content.append(node('p', 'lair-wt-note', t('workGit.wt.clean.branchSame', { name: preview.branch.name })));
  } else if (preview.branch.exists) {
    const line = node('label', 'lair-merge-method');
    branchBox = node('input') as HTMLInputElement;
    branchBox.type = 'checkbox';
    line.append(branchBox, node('span', '', t('workGit.wt.clean.branchAlso', { name: preview.branch.name })));
    content.append(line);
  }
  const wtName = record?.branch ?? t('workGit.wt.clean.fallbackName');
  const body = preview.missing ? t('workGit.wt.clean.bodyMissing') : lose.count > 0
    ? t('workGit.wt.clean.bodyLose', { name: wtName }) : t('workGit.wt.clean.bodySafe', { name: wtName });
  const ok = await confirmDialog({ title: t('workGit.wt.clean.title'), body, content, confirmLabel: lose.count > 0 ? t('workGit.wt.clean.discardAll') : t('workGit.wt.clean.delete'), danger: lose.count > 0, defaultCancel: lose.count > 0 });
  if (!ok) return;
  const result = await mergeAction({ kind: 'worktree-merge', action: 'clean', worktreeId: id, discard: lose.count > 0, deleteBranch: Boolean(branchBox?.checked) }, t('workGit.wt.clean.fail'), step);
  if (!result) return;
  if (result.outcome === 'cleaned') toast(wireLocal(result.messageI18n, result.message), 7000);
  else await confirmDialog({ title: t('workGit.wt.clean.notDone'), body: wireLocal(result.messageI18n, result.message), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') });
}

async function readCleanPreview(id: string) {
  return await window.lair.request({ kind: 'worktree-merge-view', action: 'clean', worktreeId: id });
}

// ---------------------------------------------------------------------------
// Isolated copy application and cleanup use the same confirmDialog as merge and cleanup. The backend recomputes previews on every open.
// ---------------------------------------------------------------------------
const COPY_ROWS = 200;

/** Request application or cleanup and refresh the snapshot. Notify and return null on rejection. */
async function copyAction(request: Extract<AppRequest, { kind: 'copy-change' }>, failure: string, step?: BusyStep): Promise<CopyChangeResult | null> {
  if (!inputOpen()) { toast(inputBlockReason(), 3500); return null; }
  const wrap = <U>(promise: Promise<U>): Promise<U> => step ? step('', promise) : promise;
  try { const done = await wrap(window.lair.request(request)); forgetRemoteRead(); return done; }
  catch (reason) { toast(`${failure} ${messageOf(reason)}`, 7000); return null; }
  finally { await wrap(refreshAllAndWait()); scheduleRender(); }
}

/** Heading with count and one list. Show up to 200 rows per list and only the remaining count. */
function copyList(content: HTMLElement, title: string, rows: Array<{ path: string; note?: string }>, error = false) {
  if (!rows.length) return;
  content.append(node('p', `lair-wt-note${error ? ' lair-wt-error' : ''}`, t('workGit.wt.cp.list', { title, n: rows.length.toLocaleString('en-US') })));
  const list = node('ul', 'lair-wt-files');
  for (const item of rows.slice(0, COPY_ROWS)) {
    const line = node('li', 'lair-wt-file');
    line.append(node('span', 'lair-wt-file-path', item.path));
    if (item.note) line.append(node('span', 'lair-wt-file-size', item.note));
    list.append(line);
  }
  if (rows.length > COPY_ROWS) list.append(node('li', 'lair-wt-file', t('workGit.wt.merge.more', { n: (rows.length - COPY_ROWS).toLocaleString('en-US') })));
  content.append(list);
}

function copyApplyContent(preview: CopyApplyPreview): HTMLElement {
  const content = node('div', 'lair-merge');
  const writes = preview.items.filter(item => item.action === 'write');
  const conflicts = preview.items.filter(item => item.action === 'conflict');
  copyList(content, t('workGit.wt.cp.write'), writes.map(item => ({ path: item.path, note: t('workGit.wt.cp.item', { kind: item.kind === 'changed' ? t('workGit.wt.cp.changed') : t('workGit.wt.cp.new'), extra: sizeText(item.size) }) })));
  copyList(content, t('workGit.wt.cp.conflicts'), conflicts.map(item => ({ path: item.path, note: t('workGit.wt.cp.item', { kind: item.kind === 'changed' ? t('workGit.wt.cp.changed') : t('workGit.wt.cp.new'), extra: wireLocal(item.reasonI18n, item.reason ?? t('workGit.wt.cp.conflict')) }) })), true);
  copyList(content, t('workGit.wt.cp.deleted'), preview.deleted.map(path => ({ path })));
  copyList(content, t('workGit.wt.cp.skippedFiles'), preview.skipped.map(item => ({ path: item.path, note: wireLocal(item.reasonI18n, item.reason) })));
  if (writes.length) content.append(node('p', 'lair-wt-note', t('workGit.wt.cp.backupNote')));
  return content;
}

/** Confirm application to the original folder with lists and counts for writes, conflicts and deletions in the copy. Offer only recheck when nothing can be applied. */
async function openCopyApplyDialog(id: string, first?: CopyApplyPreview, step?: BusyStep) {
  if (!inputOpen()) { toast(inputBlockReason(), 3500); return; }
  for (let again = 0; again < 20; again++) {
    let preview: CopyApplyPreview;
    try { preview = again === 0 && first ? first : await stepWrap(step, window.lair.request({ kind: 'copy-view', action: 'apply', worktreeId: id })); }
    catch (reason) { toast(t('workGit.wt.cp.previewFail', { reason: messageOf(reason) }), 6000); return; }
    if (preview.missing || preview.error) { await confirmDialog({ title: t('workGit.wt.cp.cannotApplyTitle'), body: preview.missing ? t('workGit.wt.cp.copyMissing') : errorText(preview.error, preview.errorI18n), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') }); return; }
    const record = worktreeOf(id);
    const name = record ? folderName(record.sourceRoot) : t('workGit.wt.cp.originalFallback');
    const content = copyApplyContent(preview);
    if (!preview.write) {
      const body = t('workGit.wt.cp.nothing', { name, conflicts: preview.conflicts });
      if (!await confirmDialog({ title: t('workGit.wt.cp.cannotApplyTitle'), body, content, confirmLabel: t('workGit.wt.pop.recheck'), cancelLabel: commonText('common.close') })) return;
      continue;
    }
    const ok = await confirmDialog({ title: t('workGit.wt.cp.applyTitle'), content, confirmLabel: t('workGit.wt.cp.applyCount', { n: preview.write }),
      body: t('workGit.wt.cp.applyBody', { name, n: preview.write, conflicts: preview.conflicts }) });
    if (!ok) return;
    const result = await copyAction({ kind: 'copy-change', action: 'apply', worktreeId: id, expect: preview.version }, t('workGit.wt.cp.applyFail'), step);
    if (!result) return;
    if (result.outcome === 'stale') {
      if (await confirmDialog({ title: t('workGit.wt.cp.notApplied'), body: wireLocal(result.messageI18n, result.message), confirmLabel: t('workGit.wt.cp.reopen'), cancelLabel: commonText('common.close') })) continue;
      return;
    }
    await showCopyResult(result);
    return;
  }
}

/** Report per-file writes, skips, failures and reasons plus backup location. Include files already written on partial failure. */
async function showCopyResult(result: CopyChangeResult) {
  const content = node('div', 'lair-merge');
  const results = result.results ?? [];
  const mark = { written: t('workGit.wt.cp.written'), skipped: t('workGit.wt.cp.skipped'), failed: t('workGit.wt.cp.failed') } as const;
  const rows = (kind: 'written' | 'skipped' | 'failed') => results.filter(item => item.result === kind).map(item => ({ path: item.path, note: item.reason !== undefined ? wireLocal(item.reasonI18n, item.reason) : mark[kind] }));
  copyList(content, t('workGit.wt.cp.writtenList'), rows('written'));
  copyList(content, t('workGit.wt.cp.failed'), rows('failed'), true);
  copyList(content, t('workGit.wt.cp.skipped'), rows('skipped'));
  if (result.backupDir) content.append(node('p', 'lair-wt-note', t('workGit.wt.cp.backupAt', { dir: result.backupDir })));
  const bad = result.outcome === 'partial' || result.outcome === 'failed';
  await confirmDialog({ title: bad ? t('workGit.wt.cp.stopped') : result.outcome === 'applied' ? t('workGit.wt.cp.applied') : t('workGit.wt.cp.notApplied'), body: wireLocal(result.messageI18n, result.message), content, confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close'), danger: bad });
}

/** Use the same cleanup confirmation layout. Unapplied changed and new files count as losses and require explicit discard-all-and-delete confirmation. */
async function openCopyCleanDialog(id: string, first?: CopyCleanPreview, step?: BusyStep) {
  if (!inputOpen()) { toast(inputBlockReason(), 3500); return; }
  let preview: CopyCleanPreview;
  try { preview = first ?? await stepWrap(step, window.lair.request({ kind: 'copy-view', action: 'clean', worktreeId: id })); }
  catch (reason) { toast(t('workGit.wt.clean.previewFail', { reason: messageOf(reason) }), 6000); return; }
  if (preview.error) { await confirmDialog({ title: t('workGit.wt.clean.cannotTitle'), body: errorText(preview.error, preview.errorI18n), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') }); return; }
  const record = worktreeOf(id);
  const content = node('div', 'lair-merge');
  const lose = preview.lose;
  if (lose.count > 0) {
    content.append(node('p', 'lair-wt-note lair-wt-error', t('workGit.wt.cp.loseCopy', { n: lose.count })));
    const list = node('ul', 'lair-wt-files');
    lose.names.forEach((text, at) => list.append(node('li', 'lair-wt-file', wireLocal(lose.namesI18n?.[at], text))));
    if (lose.count > lose.names.length) list.append(node('li', 'lair-wt-file', t('workGit.wt.merge.more', { n: String(lose.count - lose.names.length) })));
    content.append(list);
  }
  content.append(node('p', 'lair-wt-note', t('workGit.wt.cp.backupKept')));
  const name = record ? folderName(record.sourceRoot) : t('workGit.wt.cp.copyFallback');
  const body = preview.missing ? t('workGit.wt.cp.cleanMissing') : lose.count > 0
    ? t('workGit.wt.cp.cleanLose', { name }) : t('workGit.wt.cp.cleanSafe', { name });
  const ok = await confirmDialog({ title: t('workGit.wt.cp.cleanTitle'), body, content, confirmLabel: lose.count > 0 ? t('workGit.wt.clean.discardAll') : t('workGit.wt.clean.delete'), danger: lose.count > 0, defaultCancel: lose.count > 0 });
  if (!ok) return;
  const result = await copyAction({ kind: 'copy-change', action: 'clean', worktreeId: id, discard: lose.count > 0 }, t('workGit.wt.clean.fail'), step);
  if (!result) return;
  if (result.outcome === 'cleaned') toast(wireLocal(result.messageI18n, result.message), 7000);
  else await confirmDialog({ title: t('workGit.wt.clean.notDone'), body: wireLocal(result.messageI18n, result.message), confirmLabel: commonText('common.confirm'), cancelLabel: commonText('common.close') });
}
