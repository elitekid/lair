// Result cards and per-pane follow-up chips.
// Separate engine records (changed files, commands and checklists) from agent reports on finished requests. Never present unverified items as app-verified.
import { fileThumbnailRemembered } from './thumbs.js';
import { LOCAL_MODELS_PUBLIC } from '../shared/engine-release-data.js';
import { type EngineId, type FailureKind, type FileChangeSummary, type FileTarget, type GeneratedImage, type Session, type Turn } from '../shared/contracts.js';
import { engineDisplayName } from './engine-label.js';
import { engineIdOf } from './engine-label.js';
import { attachWorkspacePath, focusComposer, setPromptRaw } from './composer.js';
import { setMentionTurnFiles } from './composer-sources.js';
import { browserEvidence, browserEvidenceText } from './browser-evidence.js';
import { fileIcon, icon } from './icon-render.js';
import { toast } from './modals.js';
import { askWithGeneratedImage, fileRefMenuGroup, generatedGroup, generatedKey, openPreview, saveGeneratedImage, sourceBoth } from './panels.js';
import { openConversationImage } from './image-gallery.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup } from './context-menu.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as viewerText } from '../shared/i18n/image-viewer.js';
import { engineAccountRowId, revealSetting, type SettingsPlace } from './settings-view.js';
import { openChanges, type ChangesTurn } from './changes.js';
import { versionFolder } from './version-folder.js';
import { failedCommands, finishedState } from '../shared/turn-outcome.js';
import { finishedElapsed, logButton } from './activity.js';
import { displayText, turnDisplay } from '../logic/narration.js';
import { openInEmptyPane } from './pane-place.js';
import { app, createAccountField, drafts, isTemporarySession, ensureApprovalConsent, focusPane, livePane, openSession, paneSession, refreshAllAndWait, refreshPane, scheduleRender, sessionBlock, type Pane } from './state.js';
import { syncChatFold } from './chat-folds.js';
import { basename, messageOf, node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as resultText } from '../shared/i18n/result.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { otherAccounts, recoveryCard, turnLimitResetsAt } from './recovery-view.js';
import { answerDetail } from './answer-detail.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';

/** Use the request's engine name in failure guidance. */
function failureText(kind: FailureKind, engine: EngineId): string {
  const name = engineDisplayName(engine);
  switch (kind) {
    case 'usage-limit': return resultText('result.fail.usageLimit', { name });
    case 'context-window': return resultText('result.fail.contextWindow');
    case 'retry-later': return resultText('result.fail.retryLater', { name });
    case 'auth': return resultText('result.fail.auth', { name });
    case 'policy': return resultText('result.fail.policy', { name });
    case 'sandbox': return resultText('result.fail.sandbox');
    default: return resultText('result.fail.other');
  }
}
/**
 * For authentication failures open settings at the engine and account pinned to the request. Target the account row when available ('default' for engine login),
 * otherwise the engine row. Report a missing row for deleted accounts without redirecting to another account.
 */
function authSettingsPlace(turn: Turn, engine: EngineId): SettingsPlace {
  if (!app.snapshot?.engines?.[engine]?.capabilities?.accounts) return { page: 'engines', row: `row-${engine}` };
  return { page: 'engines', detail: engine, row: engineAccountRowId(engine, turn.execution?.account?.id ?? 'default') };
}
/** Translate failure categories with t() at use time. */
function failureLabel(kind: FailureKind): string { return resultText(`result.failLabel.${kind}`); }
const SUGGEST_KEY = 'lair-next-suggestions';
const busy = new Set<string>();
const expanded = new Set<string>();

/**
 * Include this request's file expansion state in the render key so only its reply fragment rebuilds on toggle.
 * Keep the pane cache intact.
 */
export function cardExpansionKey(turnId: string): string {
  return expanded.has(turnId) ? '1' : '0';
}

type CardState = 'completed' | 'partial' | 'failed' | 'interrupted' | 'unknown';

/** Unfinished engine plan steps from progress rows marked [>] or [ ]. */
function unfinishedPlan(turn: Turn): string[] {
  const plan = turn.activity?.find(entry => entry.kind === 'plan');
  return (plan?.detail ?? '').split('\n').filter(line => /^\[( |>)\]\s/.test(line)).map(line => line.slice(4).trim()).filter(Boolean);
}

function commandFacts(turn: Turn) {
  const commands = (turn.activity ?? []).filter(entry => entry.kind === 'command');
  // Count rejected commands separately because they never ran.
  const declined = commands.filter(entry => entry.status === 'declined');
  // Count read, search and list entries with action separately from executed commands.
  const ran = commands.filter(entry => entry.status !== 'declined' && !entry.action);
  const looked = commands.filter(entry => entry.status !== 'declined' && entry.action);
  // Match chip and tool row failure criteria. Exclude searches with no matches (exit code 1).
  return { total: commands.length, ran, looked, failed: failedCommands(turn), declined };
}

/** One changed file row. Only checkpoint entries have source. */
type CardFile = FileChangeSummary & { counted: boolean; source?: 'both' | 'observed' | 'engine'; uncertain?: true };

/**
 * Prefer checkpoint files already merged with engine summaries at request end, then engine turn-wide changes,
 * then change-check result files with unknown line counts.
 */
export function changedFiles(turn: Turn): CardFile[] {
  const listed = turn.checkpoint?.files;
  const files: CardFile[] = listed
    ? listed.map(file => ({ ...file, added: file.added ?? 0, removed: file.removed ?? 0, counted: file.added !== undefined && file.removed !== undefined }))
    : (turn.changes ?? []).map(change => ({ ...change, counted: true }));
  if (!turn.resultFiles?.length) return files;
  // Append only changes missing from the baseline list. Preserve order and duplicates among result files.
  const have = files.length ? new Set(files.map(file => file.path)) : undefined;
  for (const file of turn.resultFiles) {
    if (file.source === 'changed' && !have?.has(file.path)) {
      files.push({ path: file.path, kind: 'modified', added: 0, removed: 0, counted: false });
    }
  }
  return files;
}

// Expose the same changed-file calculation to @ change candidates in composer-sources.ts.
setMentionTurnFiles(turn => changedFiles(turn).map(file => ({ path: file.path, added: file.added, removed: file.removed, counted: file.counted })));

function relative(session: Session, path: string): string {
  const root = session.projectPath.replace(/[\\/]+$/, '');
  return path.startsWith(`${root}/`) || path.startsWith(`${root}\\`) ? path.slice(root.length + 1) : path;
}

type CrossEdit = NonNullable<NonNullable<Turn['checkpoint']>['crossEdits']>[number];

/** Another chat's command or terminal in the same folder asks nothing of the user, so it stays off the card. */
const crossRunOnly = (item: CrossEdit): boolean => item.kind === 'command' || item.kind === 'terminal';

function crossRunText(item: CrossEdit): string {
  const title = item.title || resultText('result.cross.untitled');
  return resultText(item.kind === 'command' ? 'result.cross.command' : 'result.cross.terminal', { title });
}

/** Notify about concurrent conversations in this folder. Link to the other conversation if still listed. */
function crossEditNote(session: Session, item: CrossEdit): HTMLElement {
  const title = item.title || resultText('result.cross.untitled');
  let text: string;
  if (item.kind === 'both') {
    const names = (item.paths ?? []).map(path => relative(session, path)).join(', ');
    text = resultText('result.cross.both', { title, names, more: item.more ?? 0 });
  } else if (item.kind === 'unsure') text = resultText('result.cross.unsure', { title });
  else text = resultText('result.cross.temporary');
  const line = node('p', 'rc-note rc-cross', text);
  if (item.kind !== 'temporary' && item.sessionId !== session.id && app.snapshot?.sessions.some(entry => entry.id === item.sessionId)) {
    const go = node('button', 'rc-text-btn', resultText('result.cross.go'));
    go.type = 'button';
    go.addEventListener('click', () => { openSession(item.sessionId, undefined, 'human'); scheduleRender(); });
    line.append(' ', go);
  }
  return line;
}

/** Explain command exit codes in plain language. The caller puts numbers in title. Keep a generic failure label without a code. */
function exitLabel(code: number | undefined): string {
  switch (code) {
    case undefined: return resultText('result.section.exitFailed');
    case 2: return resultText('result.exit.usage');
    case 126: return resultText('result.exit.cannotRun');
    case 127: return resultText('result.exit.notFound');
    case 130: return resultText('result.exit.interrupted');
    case 137: return resultText('result.exit.killed');
    case 143: return resultText('result.exit.terminated');
    default: return resultText('result.exit.error');
  }
}

function formatReset(value: string | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  return new Date(value).toLocaleString(uiLocale(), { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Format the request account's limit reset time. Return '' for unrelated failures or unknown times. */
export function limitResetLabel(turn: Turn): string { return formatReset(turnLimitResetsAt(turn)); }

function section(label: string, className = ''): HTMLElement {
  const box = node('div', `rc-section${className ? ` ${className}` : ''}`);
  box.append(node('div', 'rc-label', label));
  return box;
}

async function resend(pane: Pane, session: Session, turn: Turn) {
  const key = `resend:${turn.id}`;
  if (busy.has(key) || app.backendUnavailable) return;
  // Redraw the pane body immediately to reflect card button changes.
  if (!await ensureApprovalConsent()) return;
  busy.add(key); pane.renderedKey = ''; scheduleRender();
  // Send verbatim because Codex asynchronous answers must continue the same conversation by question ID.
  try { await window.lair.request({ kind: 'send', sessionId: session.id, requestId: crypto.randomUUID(), text: turn.prompt }); }
  catch (reason) { toast(resultText('result.resendFailed', { reason: messageOf(reason) }), 5000); }
  finally { busy.delete(key); pane.renderedKey = ''; await refreshAllAndWait(); scheduleRender(); }
}

/** After local input context overflow create a conversation with the failing local account and model. Populate a draft without running automatically. */
async function localHandoff(pane: Pane, session: Session, turn: Turn) {
  const key = `handoff:${turn.id}`;
  if (busy.has(key) || app.backendUnavailable) return;
  busy.add(key); pane.renderedKey = ''; scheduleRender();
  try {
    const draft = await window.lair.request({ kind: 'local-handoff-draft', sessionId: session.id, turnId: turn.id });
    if (!draft.ok) { toast(resultText(draft.reason === 'target-missing' ? 'result.handoff.targetMissing' : 'result.handoff.unavailable'), 6000); return; }
    const value = await window.lair.request({ kind: 'create-session', projectPath: session.projectPath, ...(session.projectId ? { projectId: session.projectId } : {}),
      ...(session.folderId ? { folderId: session.folderId } : {}), engine: draft.engine, model: draft.model, ...createAccountField({ engine: draft.engine, account: draft.accountId, accountPicked: true }),
      ...(session.temporary ? { temporary: true as const } : {}) });
    const created = value.session;
    if (!created) throw new Error(resultText('result.handoff.notCreated'));
    drafts.receive(created.id, value.draft || { text: '', revision: 0 });
    drafts.edit(created.id, draft.text);
    // With no empty pane or an already open conversation, show the new draft without replacing this pane's current conversation.
    if (openInEmptyPane(created.id) !== 'opened') { await refreshAllAndWait(); openSession(created.id, undefined, 'human'); }
    toast(resultText(draft.dropped ? 'result.handoff.openedDropped' : 'result.handoff.opened', { n: draft.dropped }), 5000);
  } catch (reason) { toast(resultText('result.handoff.failed', { reason: messageOf(reason) }), 5000); }
  finally { busy.delete(key); pane.renderedKey = ''; scheduleRender(); }
}

/** Record that the person checked the outcome while retaining unknown status. New messages do not depend on it. */
async function confirmUnknown(pane: Pane, session: Session, turn: Turn) {
  const key = `resolve:${turn.id}`;
  if (busy.has(key) || app.backendUnavailable) return;
  busy.add(key); pane.renderedKey = ''; scheduleRender();
  try { await window.lair.request({ kind: 'resolve-unknown', sessionId: session.id, turnId: turn.id }); }
  catch (reason) { toast(resultText('result.resolveFailed', { reason: messageOf(reason) }), 5000); }
  finally { busy.delete(key); pane.renderedKey = ''; await refreshAllAndWait(); scheduleRender(); }
}

/** Restore original input without overwriting existing drafts. Remind users to reattach files. */
function editAndSend(pane: Pane, turn: Turn) {
  focusPane(pane);
  const prompt = document.getElementById('prompt-input') as HTMLTextAreaElement | null;
  if (!prompt || prompt.disabled) { toast(resultText('result.edit.noInput'), 3000); return; }
  if (prompt.value.trim()) { toast(resultText('result.edit.hasDraft'), 3500); return; }
  setPromptRaw(asyncReplyDisplay(turn.prompt));
  prompt.dispatchEvent(new Event('input', { bubbles: true }));
  focusComposer();
  if (turn.attachments?.length) toast(resultText('result.edit.reattach'), 4500);
}

/**
 * Show relative paths in changed file rows. Include full path, line count and possible concurrent edits in title.
 * Click opens the right file panel. Deleted files use nonclickable spans. The shared context menu reads rowActions below.
 */
function fileName(pane: Pane, session: Session, turn: Turn, file: CardFile, review: ChangesTurn, canCompare: boolean): HTMLElement {
  const deleted = file.kind === 'deleted';
  const el: HTMLElement = deleted ? node('span', `rc-file kind-${file.kind} is-deleted`) : node('button', `rc-file kind-${file.kind}`);
  if (el instanceof HTMLButtonElement) { el.type = 'button'; el.disabled = app.backendUnavailable; }
  // Keep deleted files focusable for Shift+F10 menus without an open action.
  else el.tabIndex = 0;
  const lines = [file.path];
  // Omit line counts from engine-reported filenames because those rows are excluded from totals.
  if (file.counted && file.source !== 'engine') lines.push(`+${file.added} −${file.removed} ${resultText('result.lines.unit')}`);
  if (file.uncertain) {
    lines.push(resultText('result.file.uncertainTitle'));
    const dot = node('span', 'rc-dot');
    dot.setAttribute('aria-hidden', 'true');
    el.append(dot);
    el.setAttribute('aria-description', resultText('result.file.uncertainTitle'));
  }
  el.title = lines.join('\n');
  el.append(relative(session, file.path));
  // Shared menu actions include opening existing files plus hidden row actions for comparison, version history and requests using this file.
  const extras: RowExtra[] = [];
  // Open Git changes directly and scroll to this file within the current turn.
  if (canCompare) extras.push({ label: resultText('result.file.compare'), run: () => { void openChanges(session.projectPath, el, file.path, { scope: 'turn', turn: review }); } });
  // Open result versions by folder-relative path. Omit the item outside the folder.
  const versioned = versionFolder(session.projectPath, file.path);
  if (versioned) extras.push({ label: resultText('result.file.versions'), run: () => { void openChanges(versioned.folder, el, undefined, { versions: { file: versioned.rel } }); } });
  if (!deleted) {
    extras.push({ label: resultText('result.file.askAbout'), run: () => { focusPane(pane); void attachWorkspacePath(pane, file.path).then(attached => { if (attached) focusComposer(); }); } });
    const target = { sessionId: session.id, turnId: turn.id, resultPath: file.path };
    const open = () => {
      void openPreview(target, el, { sessionId: session.id, turnId: turn.id, prompt: turn.prompt, jumpKind: 'result', ...sourceBoth(language => resultText.in(language, 'result.file.changedSource')), showFollowUp: true, ...(versioned ? { history: versioned } : {}) });
    };
    el.addEventListener('click', open);
    rowActions.set(el, { target, path: file.path, open, extras });
  } else rowActions.set(el, { path: file.path, extras });
  return el;
}

/** Full containing folder path or empty text if no separator identifies a folder. */
function dirOf(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut > 0 ? path.slice(0, cut) : cut === 0 ? path.slice(0, 1) : '';
}

/** Separate secondary line items with a middle dot. */
function metaLine(items: HTMLElement[]): HTMLElement {
  const line = node('div', 'rc-file-meta');
  items.forEach((item, index) => {
    if (index) {
      const dot = node('span', 'rc-file-sep', '·');
      dot.setAttribute('aria-hidden', 'true');
      line.append(dot);
    }
    line.append(item);
  });
  return line;
}

/** Per-thumbnail preview and open-file actions. Menu providers read only these in-memory values. */
const thumbActions = new WeakMap<HTMLElement, { view: () => void; file: () => void }>();

/** Add comparison, version history and request-with-file actions to filename menus. */
interface RowExtra { label: string; run: () => void }

/** Per-file shared menu data. Only openable files have target and open, excluding deleted files. Nested .rc-file-thumb menus avoid overlap. */
const rowActions = new WeakMap<HTMLElement, { target?: FileTarget; path: string; open?: () => void; extras: RowExtra[] }>();

registerContextMenu({
  selector: '.rc-file',
  longPress: true,
  build: el => {
    const actions = rowActions.get(el as HTMLElement);
    if (!actions) return null;
    const groups: MenuGroup[] = [];
    if (actions.target && actions.open) groups.push(fileRefMenuGroup(actions.target, actions.path, actions.open));
    // Read lightweight values once on menu open. Avoid per-file observers and timers during rendering.
    const busy = app.backendUnavailable ? contextText('contextMenu.blocked.busy') : undefined;
    if (actions.extras.length) groups.push(actions.extras.map(extra => ({ label: extra.label, disabled: busy, run: extra.run })));
    return groups.length ? groups : null;
  },
});

registerContextMenu({
  selector: '.rc-file-thumb',
  longPress: true,
  build: el => {
    const actions = thumbActions.get(el as HTMLElement);
    if (!actions) return null;
    const busy = (el as HTMLButtonElement).disabled ? contextText('contextMenu.blocked.busy') : undefined;
    return [[
      { label: contextText('contextMenu.image.open'), icon: 'arrow-square-out', disabled: busy, run: actions.view },
      { label: viewerText('imageViewer.openAsFile'), disabled: busy, run: actions.file },
    ]];
  },
});

/**
 * Load the thumbnail asynchronously and replace its slot with an image button. Preserve the slot on failure.
 * Click enlarges through conversation images. The adjacent openFile button and context menu file action open the file panel.
 */
async function thumbnailButton(slot: HTMLElement, sessionId: string, target: FileTarget, title: string, label: string, openFile: () => void): Promise<void> {
  const url = await fileThumbnailRemembered(target);
  if (!url || !slot.isConnected) return;
  const thumb = node('button', 'rc-file-thumb');
  thumb.type = 'button';
  thumb.title = title;
  thumb.disabled = app.backendUnavailable;
  const img = document.createElement('img');
  img.src = url;
  img.alt = '';
  thumb.append(img);
  const view = () => { openConversationImage(sessionId, target, thumb, { label, thumb: url }); };
  thumb.addEventListener('click', view);
  thumbActions.set(thumb, { view, file: openFile });
  slot.replaceWith(thumb);
}

/** Keep the Codex-generated image row even without a thumbnail. */
function generatedRow(session: Session, turn: Turn, image: GeneratedImage): HTMLElement {
  const row = node('li', 'rc-file rc-generated');
  const target = { sessionId: session.id, turnId: turn.id, generatedPath: image.path };
  const slot = node('span', 'rc-file-icon');
  slot.setAttribute('aria-hidden', 'true');
  slot.innerHTML = fileIcon(basename(image.path), undefined, 14);
  row.append(slot);
  const main = node('div', 'rc-file-main');
  const path = node('span', 'rc-file-path', basename(image.path));
  path.title = image.prompt ? image.prompt : image.path;
  main.append(path);
  const dir = dirOf(image.path);
  if (dir) main.append(node('span', 'rc-file-dir', dir));
  // The Codex-generated badge identifies the source and matches the generated image section title.
  const tag = node('span', 'rc-mode-tag', resultText('result.gen.tag'));
  if (image.prompt) tag.title = image.prompt;
  main.append(metaLine([tag]));
  const actionRow = node('div', 'rc-file-actions');
  const open = node('button', 'rc-file-btn is-primary', resultText('result.file.open'));
  open.type = 'button';
  open.disabled = app.backendUnavailable;
  open.addEventListener('click', () => {
    void openPreview(target, open, { sessionId: session.id, turnId: turn.id, prompt: turn.prompt, jumpKind: 'result', ...sourceBoth(language => resultText.in(language, 'result.gen.source')) });
  });
  actionRow.append(open);
  // Lock save and attach together with header buttons for the same image to prevent overlapping requests.
  const key = generatedKey(session.id, turn.id, image.path);
  const enabled = (): boolean => !app.backendUnavailable;
  if (!isTemporarySession(session.id)) {
    const save = node('button', 'rc-file-btn', resultText('result.gen.save'));
    save.type = 'button';
    save.disabled = !enabled();
    save.addEventListener('click', () => { void generatedGroup.run(key, 'card:save', () => saveGeneratedImage(session.id, turn.id, image.path)); });
    generatedGroup.paint(key, 'card:save', save, enabled);
    actionRow.append(save);
  }
  const ask = node('button', 'rc-file-btn', resultText('result.gen.ask'));
  ask.type = 'button';
  ask.title = resultText('result.gen.askTitle');
  ask.disabled = !enabled();
  ask.addEventListener('click', () => { void generatedGroup.run(key, 'card:ask', () => askWithGeneratedImage(session.id, turn.id, image.path)); });
  generatedGroup.paint(key, 'card:ask', ask, enabled);
  actionRow.append(ask);
  main.append(actionRow);
  row.append(main);
  void thumbnailButton(slot, session.id, target, image.prompt ?? '', image.prompt || basename(image.path), () => open.click());
  return row;
}

/** Render result cards for finished requests. Skip completed requests with nothing to display. */
export function resultCard(pane: Pane, session: Session, turn: Turn, preparedFiles?: CardFile[]): HTMLElement | null {
  if (turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping') return null;
  const files = preparedFiles ?? changedFiles(turn);
  // For display only, scan files once for the pinned output folder prefix including its separator.
  const outputRoot = turn.execution?.outputFolder;
  // Normalize slash variants in reply paths, lowercase drive paths and compare at trailing slash boundaries.
  const slashed = (path: string): string => { const flat = path.replace(/\\/g, '/'); return /^[A-Za-z]:/.test(flat) ? flat.toLowerCase() : flat; };
  const underOutput = (path: string): boolean => slashed(path).startsWith(`${slashed(outputRoot ?? '').replace(/\/+$/, '')}/`);
  const inOutputFolder = Boolean(outputRoot) && (files.some(file => underOutput(file.path)) || (turn.resultFiles ?? []).some(file => underOutput(file.path)));
  let outputNoted = false;
  const commands = commandFacts(turn);
  const plan = unfinishedPlan(turn);
  // Older records may hold only retired report lines.
  const report = turn.report?.verified?.length || turn.report?.remaining?.length ? turn.report : undefined;
  const state: CardState = turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'interrupted'
    : turn.status === 'unknown' ? 'unknown' : plan.length ? 'partial' : 'completed';
  // Show partial verification warnings even with an empty checkpoint list.
  // Show mixed notices only in button or title descriptions for existing files. Without files this notice alone creates no card.
  // Show concurrent file change notices in the changed files section even when the list is empty and only the notice remains.
  const notice = turn.checkpoint?.restoreNotice;
  const largeNotice = turn.checkpoint?.large && !turn.checkpoint.before && turn.checkpoint.beforeMissing && notice !== 'silent';
  const missing = (!largeNotice && !turn.checkpoint?.before && turn.checkpoint?.beforeMissing
    ? wireLocal(turn.checkpoint.beforeMissingI18n, turn.checkpoint.beforeMissing)
    : !turn.checkpoint?.after && turn.checkpoint?.afterMissing ? wireLocal(turn.checkpoint.afterMissingI18n, turn.checkpoint.afterMissing) : '').replace(/[\r\n\u2028\u2029]+/g, ' ');
  const note = notice === 'silent' ? '' : notice === 'disk' ? resultText('result.section.disk')
    : missing && !turn.checkpoint?.broad ? resultText('result.section.missing', { detail: missing }) : missing;
  const crossNotes = turn.checkpoint?.crossEdits?.filter(item => !crossRunOnly(item)) ?? [];
  const checkpointNotes = Boolean(turn.checkpoint?.files && turn.checkpoint.filesPartial) || Boolean(crossNotes.length) || Boolean(note);
  // Removing legacy large-folder guidance must leave adjacent files, command summaries and output folder notices expanded and visible.
  const keepVisible = checkpointNotes || (largeNotice && (files.length || commands.total || inOutputFolder));
  if (state === 'completed' && !files.length && !keepVisible && !report && !turn.generated?.length && !commands.failed.length && !browserEvidenceText(turn)) return null;

  const outcome = finishedState(turn);
  // Distinguish requests unsent due to shutdown from user stops.
  const notSent = state === 'interrupted' && turn.interruption === 'app-exit';
  // Omit headers for normal completions excluding unsent requests. The chat.ts footer shows elapsed time and progress history.
  const headless = state === 'completed' && !notSent;
  // In simple view apply is-quiet only to normal completions with no details needed to understand the reply. chat.ts folds these cards into the work row.
  // Keep cards visible for generated images, reports, partial completion, failed commands or browser confirmation text.
  // Keep command errors, browser confirmations and concurrent file notices on the card. Derive headers from request status and evidence of incomplete work.
  const incomplete = outcome?.tone === 'warn' || Boolean(turn.browser?.blocked);
  const quiet = headless && !incomplete && !commands.failed.length && !turn.generated?.length && !keepVisible && !report && !browserEvidenceText(turn);
  const simple = answerDetail() === 'simple';
  const simpleCompleted = simple && state === 'completed';
  const simpleWarning = simpleCompleted && incomplete;
  const simpleHeadline = simpleWarning ? resultText('result.simple.partial') : undefined;
  const warnedCard = (outcome?.tone === 'warn' && state !== 'unknown') || (!headless && simpleWarning);
  const card = node('section', `lair-result-card is-${state}${outcome ? ` tone-${outcome.tone}` : ''}${warnedCard ? ' is-warned' : ''}${headless ? ' is-headless' : ''}${quiet ? ' is-quiet' : ''}`);
  card.dataset.resultTurn = turn.id;
  card.setAttribute('aria-label', resultText('result.card.label'));
  // In simple view only, add a top status line to visible cards without headers to clarify state.
  if (headless && !quiet && simple) {
    const stateText = simpleHeadline ?? (turn.generated?.length ? resultText('result.simple.generated') : outcome?.label ?? resultText('result.card.done'));
    card.append(node('p', simpleWarning ? 'rc-simple-state is-warned' : 'rc-simple-state', stateText));
  }
  if (!headless) {
    const head = node('div', 'rc-head');
    const warned = outcome?.tone === 'warn' || notSent || simpleWarning;
    const stateIcon = warned ? 'warning' : state === 'failed' ? 'x-circle' : state === 'interrupted' ? 'stop' : 'check-circle';
    head.insertAdjacentHTML('beforeend', `<span class="rc-icon" aria-hidden="true">${icon(stateIcon, 14)}</span>`);
    const failLabel = turn.failure ? failureLabel(turn.failure) : '';
    // Keep remaining plan steps in a separate section below the header.
    const stateText = state === 'failed' ? `${resultText('result.card.failed')}${failLabel ? ` · ${failLabel}` : ''}`
      : notSent ? resultText('result.card.notSent') : simpleHeadline ?? outcome?.label ?? resultText('result.card.done');
    head.append(node('span', simpleWarning ? 'rc-state is-warned' : 'rc-state', stateText));
    // Put file and line counts in the body changes row. Place elapsed time after status except for unsent or unknown outcomes (finishedElapsed).
    // Place the progress history button on the header right.
    // For failed requests in simple view show time and progress history only in the work row. Keep them on cards in default and detailed views without that row.
    const inWorkLine = state === 'failed' && simple;
    const elapsed = notSent || inWorkLine ? '' : finishedElapsed(turn);
    if (elapsed) head.append(node('span', 'rc-meta rc-time', `· ${elapsed}`));
    const toggle = inWorkLine ? null : logButton(pane.id, session, turn, 'rc-log-toggle');
    if (toggle) head.append(toggle);
    card.append(head);
  }

  const engine: EngineId = engineIdOf(turn.execution?.engine);
  const recovery = state === 'failed' ? recoveryCard(session, turn, engine, Boolean(sessionBlock(pane)) || app.backendUnavailable) : { notes: [], actions: [], accounts: [] };
  const recoveryNotes = recovery.notes;
  if (state === 'failed') {
    const reset = limitResetLabel(turn);
    const shown = turnDisplay(turn, false);
    const kept = [shown.body.trim() || shown.notes.length ? resultText('result.card.keptReply') : '', files.length ? resultText('result.card.keptFiles', { n: files.length }) : ''].filter(Boolean);
    // Show cause, remaining reply and files, then next actions with recovery guidance and buttons below.
    // Identify backend interruption separately in request errors. Never attribute it to engine server issues.
    if (turn.failureCause !== 'backend-exit') {
      card.append(node('p', 'rc-note rc-fail-cause', [failureText(turn.failure ?? 'other', engine), reset ? resultText('result.card.resetsAt', { time: reset }) : ''].filter(Boolean).join(' ')));
    }
    if (kept.length) card.append(node('p', 'rc-note rc-fail-kept', resultText('result.card.kept', { items: kept.join(', ') })));
    // Scheduled recovery and reasons for skipping recovery
    card.append(...recoveryNotes);
  } else if (notSent) {
    card.append(node('p', 'rc-note', resultText('result.card.notSentNote')));
  } else if (state === 'interrupted') {
    card.append(node('p', 'rc-note', resultText(files.length ? 'result.card.stoppedFiles' : 'result.card.stopped')));
  } else if (state === 'unknown') {
    card.append(node('p', 'rc-note', resultText('result.card.unknownNote')));
    if (turn.unknownResolvedAt) card.append(node('p', 'rc-note rc-resolved', resultText('result.card.resolved', { time: formatReset(turn.unknownResolvedAt) })));
  }

  // One body table without headings lists changes, agent-reported checks and remaining work, then commands. Reports are agent-authored without app verification.
  const table = node('dl', 'rc-table');
  if (files.length || checkpointNotes) {
    const dt = node('dt', '', resultText('result.section.changed'));
    const dd = node('dd');
    // Show this turn's file comparisons together in one scrollable Changes tab.
    const review: ChangesTurn = { sessionId: session.id, turnId: turn.id, paths: files.map(file => file.path), label: asyncReplyDisplay(turn.prompt).trim().slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') };
    // Omit comparison and Show all for checkpoints if the folder was outside Git before the request.
    const canCompare = !turn.checkpoint?.files || Boolean(turn.checkpoint.git);
    const mixedNote = [turn.checkpoint?.files && turn.checkpoint.mixed ? resultText('result.section.mixed') : '',
      ...(turn.checkpoint?.crossEdits?.filter(crossRunOnly).map(crossRunText) ?? [])].filter(Boolean).join('\n');
    const names = node('div', 'rc-names');
    const open = expanded.has(turn.id);
    files.slice(0, open ? files.length : 5).forEach(file => {
      const row = node('div');
      row.append(fileName(pane, session, turn, file, review, canCompare));
      if (!file.counted) {
        const key = file.kind === 'added' ? 'added' : file.kind === 'deleted' ? 'deleted' : 'changed';
        row.append(node('span', 'rc-names-total', resultText(`result.kind.${key}`)));
      } else {
        const lines = node('span', 'rc-names-total');
        lines.append(node('span', 'rc-add', '+' + file.added), ' ', node('span', 'rc-del', '−' + file.removed));
        row.append(lines);
      }
      names.append(row);
    });
    if (files.length && !turn.checkpoint?.filesPartial && !(turn.checkpoint?.files ? turn.checkpoint.filesDropped : turn.changesDropped)) {
      // Exclude engine-reported rows from totals. Omit totals for any unknown line count.
      const counted = files.filter(file => file.counted && file.source !== 'engine');
      const unknown = files.some(file => !file.counted && file.source !== 'engine');
      if (counted.length && !unknown) {
        const total = node('span', 'rc-names-total');
        total.append(node('span', 'rc-add', `+${counted.reduce((sum, file) => sum + file.added, 0)}`), ' ', node('span', 'rc-del', `−${counted.reduce((sum, file) => sum + file.removed, 0)}`), ` ${resultText('result.lines.unit')}`);
        names.append(total);
      }
    }
    let mixedPlaced = false;
    if (canCompare && files.length) {
      const all = node('button', 'rc-text-btn', resultText('result.section.reviewAll'));
      all.type = 'button';
      // Put mixed delegated command and terminal change notices in the button tooltip and accessible description only.
      const allTitle = [resultText('result.section.reviewAllTitle'), mixedNote].filter(Boolean).join('\n');
      all.title = allTitle;
      all.setAttribute('aria-description', allTitle);
      mixedPlaced = Boolean(mixedNote);
      all.disabled = app.backendUnavailable;
      all.addEventListener('click', () => { void openChanges(session.projectPath, all, undefined, { scope: 'turn', turn: review }); });
      names.append(all);
    }
    const hidden = files.length - 5 + (turn.checkpoint?.files ? turn.checkpoint.filesDropped ?? 0 : turn.changesDropped ?? 0);
    if (!open && files.length > 5) {
      const more = node('button', 'rc-more', resultText('result.section.moreFiles', { n: hidden }));
      more.type = 'button';
      more.addEventListener('click', () => { expanded.add(turn.id); scheduleRender(); });
      names.append(more);
    }
    if (names.childNodes.length) dd.append(names);
    for (const item of crossNotes) dd.append(crossEditNote(session, item));
    if (!(!open && files.length > 5)) {
      const droppedCount = turn.checkpoint?.files ? turn.checkpoint.filesDropped : turn.changesDropped;
      if (droppedCount) dd.append(node('p', 'rc-note', resultText('result.section.dropped', { n: droppedCount })));
    }
    if (!note && turn.checkpoint?.files && turn.checkpoint.filesPartial) dd.append(node('p', 'rc-note', resultText('result.section.partial')));
    if (note) dd.append(node('p', 'rc-note', note));
    if (inOutputFolder) { dd.append(node('p', 'rc-note', resultText('result.section.outputFolder'))); outputNoted = true; }
    // Claude and Grok lack turn-wide changes. Collect only file tool changes and sum reported line counts per edit.
    // Keep this notice in the changes label tooltip and accessible description only.
    // Checkpoint lists compare folder states before and after a request, so omit engine-specific explanations.
    let hint = '';
    if (turn.checkpoint?.files) hint = resultText('result.section.checkpointHint');
    else if (engine === 'claude' || engine === 'grok') hint = resultText(commands.ran.length ? 'result.section.toolHintRan' : 'result.section.toolHint', { name: engineDisplayName(engine) });
    if (mixedNote && !mixedPlaced) hint = [hint, mixedNote].filter(Boolean).join('\n');
    if (hint) { dt.title = hint; dt.setAttribute('aria-description', hint); }
    table.append(dt, dd);
  }
  if (report) {
    for (const key of ['verified', 'remaining'] as const) {
      (report[key] ?? []).forEach((line, index) => {
        // Write each group title once and align subsequent rows in the same column.
        const name = node('dt', `rc-report-${key}`, index ? '' : resultText(`result.report.${key}`));
        if (!index) name.title = resultText('result.report.sourceTip');
        else name.setAttribute('aria-hidden', 'true');
        table.append(name, node('dd', '', line));
      });
    }
  }
  if (commands.total && state !== 'failed') {
    // Use one muted command button to expand engine record guidance and failed commands below. Always start collapsed even on failure.
    const facts = [commands.ran.length ? resultText('result.card.ran', { n: commands.ran.length }) : '', commands.looked.length ? resultText('result.card.looked', { n: commands.looked.length }) : ''].filter(Boolean);
    if (!facts.length) facts.push(resultText('result.section.noCommands'));
    if (commands.failed.length) facts.push(resultText('result.section.failedCommands', { n: commands.failed.length }));
    if (commands.declined.length) facts.push(resultText('result.card.declined', { n: commands.declined.length }));
    const runKey = `run:${turn.id}`;
    const toggle = node('button', 'rc-cmd-btn', facts.join(' · '));
    toggle.type = 'button';
    const detail = node('div', 'rc-run-open');
    detail.hidden = !expanded.has(runKey);
    toggle.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      syncChatFold(toggle, !detail.hidden, detail);
      if (detail.hidden) expanded.delete(runKey); else expanded.add(runKey);
    });
    detail.append(node('p', 'rc-note', resultText('result.section.log', { name: engineDisplayName(engine) })));
    if (commands.failed.length) {
      // Show only actual failures with a one-line 60-character preview. Expand to show all retained text and any truncation indicator.
      const list = node('ul', 'rc-lines');
      for (const entry of commands.failed.slice(0, 5)) {
        const item = node('li', 'rc-command');
        const flat = entry.title.replace(/\s+/g, ' ').trim();
        const line = node('button', 'rc-command-line');
        line.type = 'button';
        const code = node('span', 'rc-code', exitLabel(entry.exitCode));
        if (entry.exitCode !== undefined) code.title = resultText('result.section.exitCode', { code: entry.exitCode });
        line.append(node('code', '', flat.length > 60 ? `${flat.slice(0, 60).replace(/[\uD800-\uDBFF]$/, '')}…` : flat), code);
        const full = node('pre', 'rc-command-full', [entry.title,
          entry.titleCut === true ? resultText('result.section.cutYes')
            : entry.titleCut === undefined ? resultText('result.section.cutUnknown') : ''].filter(Boolean).join('\n'));
        full.hidden = true;
        syncChatFold(line, false, full);
        line.addEventListener('click', () => {
          full.hidden = !full.hidden;
          syncChatFold(line, !full.hidden, full);
        });
        item.append(line, full);
        list.append(item);
      }
      detail.append(list);
      if (commands.failed.length > 5) detail.append(node('p', 'rc-note', resultText('result.section.moreFailed', { n: commands.failed.length - 5 })));
      detail.append(node('p', 'rc-note', resultText('result.section.failedNote')));
    }
    const dd = node('dd');
    dd.append(toggle, detail);
    syncChatFold(toggle, !detail.hidden, detail);
    table.append(node('dt', '', resultText('result.section.commands')), dd);
  }
  if (table.childElementCount) card.append(table);

  if (plan.length) {
    const box = section(resultText('result.section.remainingPlan', { name: engineDisplayName(engine) }));
    const list = node('ul', 'rc-lines');
    for (const step of plan.slice(0, 8)) list.append(node('li', '', step));
    box.append(list);
    card.append(box);
  }

  // For output folder files explain that undo excludes them. Place directly on the card without a changes section.
  if (inOutputFolder && !outputNoted) card.append(node('p', 'rc-note', resultText('result.section.outputFolder')));
  if (turn.generated?.length) {
    const box = section(resultText('result.gen.section', { n: turn.generated.length }), 'rc-generated-group');
    const list = node('ul', 'rc-files');
    for (const image of turn.generated) list.append(generatedRow(session, turn, image));
    box.append(list);
    card.append(box);
  }

  const actions = node('div', 'rc-actions');
  const blocked = Boolean(sessionBlock(pane)) || app.backendUnavailable;
  if ((state === 'failed' || state === 'interrupted') && turn.prompt.trim()) {
    if (LOCAL_MODELS_PUBLIC && turn.failureCause === 'local-input' && session.turns[session.turns.length - 1] === turn) {
      const handoff = node('button', 'btn btn-ghost', resultText('result.action.localHandoff'));
      handoff.type = 'button';
      handoff.title = resultText('result.action.localHandoffTitle');
      handoff.disabled = blocked || busy.has(`handoff:${turn.id}`);
      handoff.addEventListener('click', () => { void localHandoff(pane, session, turn); });
      actions.append(handoff);
    } else if (!turn.attachments?.length && turn.failure !== 'policy') {
      const again = node('button', 'btn btn-ghost', resultText(busy.has(`resend:${turn.id}`) ? 'result.action.resending' : 'result.action.resend'));
      again.type = 'button';
      again.title = resultText('result.action.resendTitle');
      again.disabled = blocked || busy.has(`resend:${turn.id}`);
      again.addEventListener('click', () => { void resend(pane, session, turn); });
      actions.append(again);
    }
    const edit = node('button', 'btn btn-ghost', resultText('result.action.editSend'));
    edit.type = 'button';
    edit.title = resultText('result.action.editSendTitle');
    edit.disabled = blocked;
    edit.addEventListener('click', () => editAndSend(pane, turn));
    actions.append(edit);
  }
  actions.append(...recovery.actions);
  for (const { id, name } of recovery.accounts) {
    const key = `account:${session.id}`;
    const other = node('button', 'btn btn-ghost', resultText('result.action.otherAccount', { name }));
    other.type = 'button';
    other.dataset.continueAccount = id ?? 'default';
    other.title = resultText('result.action.otherAccountTitle');
    other.disabled = blocked;
    other.addEventListener('click', async () => {
      // Read the clicked pane's latest conversation and model because bubbles may be reused.
      const current = paneSession(pane);
      const last = current?.turns.at(-1);
      if (!livePane(pane) || !current || current.id !== session.id || last?.id !== turn.id || sessionBlock(pane) || busy.has(key)) return;
      if (!otherAccounts(current, last, engine).some(choice => choice.id === id && !choice.limited)) return;
      busy.add(key);
      other.disabled = true;
      try {
        await window.lair.request({ kind: 'set-session-model', sessionId: current.id, model: current.model, account: id });
        const shown = paneSession(pane);
        if (livePane(pane) && shown?.id === current.id && shown.account === current.account) await refreshPane(pane, true);
      } catch (reason) {
        toast(resultText('result.accountSwitchFailed', { reason: messageOf(reason) }), 5000);
      } finally {
        busy.delete(key);
        other.disabled = false;
      }
    });
    actions.append(other);
  }
  if (state === 'failed' && turn.failure === 'auth') {
    const settings = node('button', 'btn btn-ghost', resultText('result.action.openSettings'));
    settings.type = 'button';
    settings.addEventListener('click', () => revealSetting(authSettingsPlace(turn, engine)));
    actions.append(settings);
  }
  // For unknown outcomes offer edit and send, plus acknowledgment until confirmed. Never offer resend.
  if (state === 'unknown') {
    if (!turn.unknownResolvedAt) {
      const saving = busy.has(`resolve:${turn.id}`);
      const confirm = node('button', 'btn btn-ghost', resultText(saving ? 'result.action.confirming' : 'result.action.confirm'));
      confirm.type = 'button';
      confirm.title = resultText('result.action.confirmTitle');
      confirm.disabled = app.backendUnavailable || saving;
      confirm.addEventListener('click', () => { void confirmUnknown(pane, session, turn); });
      actions.append(confirm);
    }
    if (turn.prompt.trim()) {
      const edit = node('button', 'btn btn-ghost', resultText('result.action.editSend'));
      edit.type = 'button';
      edit.title = resultText('result.action.editSendTitle');
      edit.disabled = blocked;
      edit.addEventListener('click', () => editAndSend(pane, turn));
      actions.append(edit);
    }
  }
  const evidence = browserEvidence(session, turn);
  if (evidence) card.append(evidence);
  if (actions.childElementCount) card.append(actions);
  return card;
}

export function suggestionsEnabled(): boolean {
  try { return localStorage.getItem(SUGGEST_KEY) !== '0'; } catch { return true; }
}

export function setSuggestionsEnabled(on: boolean) {
  try { localStorage.setItem(SUGGEST_KEY, on ? '1' : '0'); } catch { /* Only affects display preferences */ }
  scheduleRender();
}

async function sendSuggestion(session: Session, text: string) {
  const key = `suggest:${session.id}`;
  if (busy.has(key) || app.backendUnavailable) return;
  if (!await ensureApprovalConsent()) return;
  busy.add(key); scheduleRender();
  // Send directly to that conversation without touching the input draft.
  try { await window.lair.request({ kind: 'send', sessionId: session.id, requestId: crypto.randomUUID(), text }); }
  catch (reason) { toast(resultText('result.suggest.failed', { reason: messageOf(reason) }), 5000); }
  finally { busy.delete(key); await refreshAllAndWait(); scheduleRender(); }
}

/**
 * Show follow-ups immediately below the last reply only when the latest request completed and nothing is running or pending.
 * Hide while viewing earlier history. Structure .next-suggest-wrap with heading and role=group list of row buttons.
 */
export function renderSuggestions(pane: Pane, host: HTMLElement) {
  const wrap = host.querySelector<HTMLElement>('[data-role="suggest-strip"]');
  if (!wrap) return;
  const session = paneSession(pane);
  const last = session?.turns.at(-1);
  const sending = Boolean(session && busy.has(`suggest:${session.id}`));
  const show = Boolean(session && last && last.status === 'completed' && last.suggestions?.length && suggestionsEnabled()
    && !session.queue?.length && !app.backendUnavailable && !sessionBlock(pane) && !pane.anchor && !pane.showingNew);
  // Always sync visibility regardless of key so returning from a terminal pane restores visibility.
  wrap.classList.toggle('hidden', !show);
  const key = JSON.stringify([show, session?.id, last?.id, last?.suggestions, sending]);
  if (wrap.dataset.key === key) return;
  wrap.dataset.key = key;
  closeContextMenuIn(wrap);
  wrap.replaceChildren();
  if (!show || !session || !last?.suggestions) return;
  const titleId = `next-suggest-title-${pane.id}`;
  const title = node('div', 'next-suggest-title', resultText('result.suggest.title'));
  title.id = titleId;
  const group = node('div', 'next-suggest-strip');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-labelledby', titleId);
  for (const text of last.suggestions) {
    const row = node('button', 'next-suggestion-row');
    row.type = 'button';
    row.title = resultText('result.suggest.rowTitle');
    row.disabled = sending;
    row.dataset.sessionId = session.id;
    const arrow = node('span', 'next-suggestion-arrow');
    arrow.innerHTML = icon('arrow-elbow-down-right', 12);
    arrow.setAttribute('aria-hidden', 'true');
    row.append(arrow, node('span', 'next-suggestion-text', text));
    // Focus the pane before sending to its conversation even for keyboard and screen reader activation.
    row.addEventListener('click', () => { focusPane(pane); void sendSuggestion(session, text); });
    group.append(row);
  }
  wrap.append(title, group);
}
