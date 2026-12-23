// Renderer support for sending the same text to multiple split-pane conversations.
// state.ts owns pane selection and mutations. Handle Shift+click, multiText, shared staged attachment chips and sending rules here.
// Receive composer.ts internals via wireMultiSend to avoid circular imports.
import type { MultiSendResult, MultiSendTarget, Session, StagedFile } from '../shared/contracts.js';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { DRAFT_MAX, draftTooLongMessage } from './drafts.js';
import { composerTile, forgetVisibleWithin, paintImage } from './attach-preview.js';
import { fileBadgeIcon, icon as iconSvg } from './icon-render.js';
import { toast } from './modals.js';
import {
  app, budgetChoiceOf, ensureApprovalConsent, focusPane, paneSession, paneTargetSession, scheduleRender, sessionBlock, setMultiDraftHook, setSending, showLatestWindow,
  toggleMultiPane, type Pane,
} from './state.js';
import { dropSentWait, holdSentPin } from './sent-pin.js';
import { sendToTerminalWithPaths, terminalSettings } from './terminal.js';
import { formatSize, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { pickLocalFiles } from './pick-files.js';

/** Receive composer.ts internal functions at initialization without importing composer.ts. */
export interface MultiSendDeps {
  composerOpen(session: Session | null): boolean;
  holdSendForSetup(): boolean;
  compactCommand(text: string): boolean;
  syncComposer(): void;
}

export interface MultiTarget { pane: Pane; sessionId: string; session: Session | null; cli: boolean }

let deps: MultiSendDeps | null = null;
/** Keep multi-send text only in renderer memory, never on disk. Retain it across mode changes and resume when at least two panes are selected. */
let text = '';
/** Window stage ID. Attachments belong to no conversation until linked to recipients on send. */
let stageId = crypto.randomUUID();
let staged: StagedFile[] = [];
let staging = false;
let sending = false;
interface Gesture { pane: Pane; x: number; y: number; hadSelection: boolean; end: () => void }
let gesture: Gesture | null = null;
let chipsKey = '';
/** Map staged file IDs to scaled File data URLs. Staged files lack a conversation thumbnail endpoint and desktop CSP blocks blob URLs. renderMultiChips removes previews when files leave staging. */
const stagedThumbs = new Map<string, string>();

/** Multi-send requires at least two selected panes. */
export function multiActive(): boolean { return app.multiPanes.size > 1; }

/** Multi-send text displayed in the composer. */
export function multiText(): string { return text; }

/** Check shared attachment capacity so pasting does not block filename text. */
export function multiAttachFull(): boolean { return staged.length >= ATTACHMENTS_PER_REQUEST; }

/** Return 'staging' or 'sending' while busy, otherwise null. Paste checks this before capacity. */
export function multiAttachBusy(): 'staging' | 'sending' | null { return staging ? 'staging' : sending ? 'sending' : null; }

/** Selected panes in pane order. Linear scan over at most 16 panes. */
export function multiTargets(): MultiTarget[] {
  const targets: MultiTarget[] = [];
  for (const pane of app.panes) {
    const sessionId = app.multiPanes.get(pane.id);
    if (sessionId) targets.push({ pane, sessionId, session: pane.terminal ? null : paneSession(pane), cli: Boolean(pane.terminal) });
  }
  return targets;
}

/** renderMultiComposer reads selection count, send availability (text or attachments while not sending), sending and staging. */
export function multiComposerState(): { count: number; canSend: boolean; sending: boolean; staging: boolean } {
  // Check the input value as well as text because interim dictation bypasses input events, matching renderComposer's hasText.
  const boxText = document.querySelector<HTMLTextAreaElement>('#prompt-input')?.value ?? '';
  return { count: app.multiPanes.size, canSend: !sending && !staging && (Boolean(text.trim()) || Boolean(boxText.trim()) || staged.length > 0), sending, staging };
}

// Shift+click gesture.

/** True until the gesture ends. panes.ts suppresses focusin activation during movement. */
export function multiGesturing(): boolean { return gesture !== null; }

/** Shift extends existing DOM or xterm selections in this pane. */
function paneHasSelection(pane: Pane): boolean {
  if (pane.terminal?.term?.hasSelection()) return true;
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && pane.host && selection.anchorNode && pane.host.contains(selection.anchorNode));
}

function finishGesture(current: Gesture, up: PointerEvent | null) {
  current.end();
  const { pane } = current;
  if (!up || !app.panes.includes(pane)) return;
  const sameHost = Boolean(pane.host && up.target instanceof Node && pane.host.contains(up.target));
  const moved = Math.hypot(up.clientX - current.x, up.clientY - current.y) > 4;
  // Movement, prior selection or release in another pane indicates text selection. Activate the pane normally without toggling.
  if (moved || current.hadSelection || !sameHost) { focusPane(pane); return; }
  if (!toggleMultiPane(pane)) return;
  // After toggling, clear browser-created selection and restore only input focus to the composer.
  window.getSelection()?.removeAllRanges();
  pane.terminal?.term?.clearSelection();
  document.getElementById('prompt-input')?.focus({ preventScroll: true });
}

/**
 * On pane pointerdown, start a gesture and return true for Shift plus left mouse on a selectable pane. The caller skips activation
 * and prevents pane button clicks. Otherwise return false. End on window pointerup or pointercancel and remove both listeners.
 */
export function multiHandleGesture(event: PointerEvent, pane: Pane): boolean {
  if (event.pointerType !== 'mouse' || event.button !== 0 || !event.shiftKey) return false;
  if (app.panes.length < 2 || app.soloId || app.display.narrow || !paneTargetSession(pane)) return false;
  gesture?.end();
  const onUp = (up: PointerEvent) => finishGesture(current, up);
  const onCancel = () => finishGesture(current, null);
  const current: Gesture = {
    pane, x: event.clientX, y: event.clientY, hadSelection: paneHasSelection(pane),
    end: () => {
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (gesture === current) gesture = null;
    },
  };
  gesture = current;
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  return true;
}

// Shared attachment chips.

function titleOf(target: MultiTarget): string {
  return target.session?.title || app.snapshot?.sessions.find(item => item.id === target.sessionId)?.title || target.pane.terminal?.title || target.sessionId;
}

async function removeStaged(file: StagedFile) {
  if (staging || sending || !inputOpen()) return;
  staging = true; scheduleRender();
  try { staged = await window.lair.request({ kind: 'multi-stage-remove', stageId, attachmentId: file.id }); }
  catch (reason) { toast(composerText('composer.attach.removeFailed', { reason: messageOf(reason) }), 6000); }
  finally { staging = false; scheduleRender(); }
}

/**
 * Render shared attachments as large tiles in the pending list (#file-preview). composer.ts placeAttachments positions it at the focused pane's bottom
 * like ordinary tiles. Reuse unchanged content. Omit data-attachment-id to keep the conversation chip menu from handling staged files.
 */
export function renderMultiChips(list: HTMLElement) {
  const removable = inputOpen() && !staging && !sending && !app.backendUnavailable;
  const key = JSON.stringify([staged, staging, removable]);
  if (key === chipsKey && list.dataset.multiStage === 'true') return;
  chipsKey = key;
  for (const id of stagedThumbs.keys()) if (!staged.some(file => file.id === id)) stagedThumbs.delete(id);
  list.dataset.multiStage = 'true';
  // Stop lazy loading observers on outgoing tiles left from regular mode first.
  forgetVisibleWithin(list);
  list.replaceChildren();
  for (const file of staged) {
    const item = node('div', 'file-preview-item');
    item.dataset.stageFile = file.id;
    // Render shared names and images without buttons because there is no destination to open.
    const name = node('span', 'file-preview-name', file.name);
    name.title = [file.name, formatSize(file.size)].filter(Boolean).join(' · ');
    const remove = node('button', 'remove-file');
    remove.innerHTML = iconSvg('x', 12);
    remove.type = 'button';
    remove.title = composerText('composer.attach.removeTitle');
    remove.setAttribute('aria-label', composerText('composer.attach.removeAria', { name: file.name }));
    remove.disabled = !removable;
    remove.addEventListener('click', () => { void removeStaged(file); });
    // Staged files bypass conversation thumbnail and size endpoints (source: true). Render images from received Files and others with type icons and reported sizes.
    composerTile(item, { target: { sessionId: '', attachmentId: file.id }, name: file.name, size: file.size, source: true, iconHtml: fileBadgeIcon(file.name, undefined, 40), nameButton: name, inert: true, remove, state: null, mark: null });
    const thumb = stagedThumbs.get(file.id);
    const pic = item.querySelector<HTMLElement>('.lair-att-pic');
    if (thumb && pic) paintImage(pic, thumb);
    list.append(item);
  }
  if (staging) {
    const item = node('div', 'file-preview-item is-preparing');
    item.append(node('span', 'file-preview-name', composerText('composer.attach.preparingUnnamed')));
    list.append(item);
  }
  list.classList.toggle('hidden', !list.childElementCount);
}

/** Clear the list marker on leaving multi-send. The regular composer rebuilds after clearing previewCache in composer.ts. */
export function hideMultiChips(list?: HTMLElement) {
  if (list?.dataset.multiStage) { delete list.dataset.multiStage; forgetVisibleWithin(list); list.replaceChildren(); }
  chipsKey = '';
}

/** Cache a transparent PNG scaled to twice the 84px tile image size and repaint the chip. Keep the type icon on decode failure. */
async function stageThumb(id: string, file: File) {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 168 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    if (!staged.some(item => item.id === id)) return;
    const url = canvas.toDataURL('image/png');
    stagedThumbs.set(id, url);
    // Update only the tile image without scheduling a global render or changing the chip key. stagedThumbs supplies future list rebuilds.
    const tile = Array.from(document.querySelectorAll<HTMLElement>('#file-preview[data-multi-stage] [data-stage-file]')).find(item => item.dataset.stageFile === id);
    const pic = tile?.querySelector<HTMLElement>('.lair-att-pic');
    if (pic) paintImage(pic, url);
  } catch { /* Keep the type icon for unreadable images. */ }
}

/** Stage composer picker, paste and drop attachments for this window outside individual conversation queues. */
export async function attachMulti(asked: 'choose' | 'paste' | 'drop', files: File[] = []) {
  if (!inputOpen()) return;
  // Notify on pastes or drops during staging or sending to avoid silent loss.
  // Use distinct messages for staging and sending.
  if (staging || sending) { if (asked !== 'choose') toast(composerText(staging ? 'composer.attach.multiBusy' : 'composer.attach.multiSending'), 5000); return; }
  // Use the view's file input for picking and the same staging path as drops. Keep the File to generate thumbnails as with paste and drop.
  let method = asked;
  if (asked === 'choose') {
    files = await pickLocalFiles(true);
    if (!files.length || !inputOpen() || staging || sending) return;
    method = 'drop';
  }
  if (staged.length + files.length > ATTACHMENTS_PER_REQUEST) {
    toast(composerText('composer.attach.max', { max: ATTACHMENTS_PER_REQUEST }), 5000); return;
  }
  staging = true; scheduleRender();
  try {
    const next = await window.lair.stageFiles(stageId, method, files);
    if (next) {
      // Match received Files to new staged files for image previews. Pair by order when counts match
      // because sanitized names such as report?.png and report_.png can collide. If counts differ after deduplication or similar,
      // match only names unique on both sides. Keep type icons for ambiguous matches to avoid displaying the wrong image.
      const added = next.filter(file => !staged.some(old => old.id === file.id) && !stagedThumbs.has(file.id));
      const byOrder = added.length === files.length;
      added.forEach((file, index) => {
        const named = files.filter(item => item.name === file.name);
        const image = byOrder ? files[index]! : named.length === 1 && added.filter(item => item.name === file.name).length === 1 ? named[0]! : null;
        if (image?.type.startsWith('image/')) void stageThumb(file.id, image);
      });
      staged = next;
    }
  } catch (reason) {
    toast(asked === 'choose'
      ? composerText('composer.attach.chooseFailed', { reason: messageOf(reason) })
      : composerText('composer.attach.addFailed', { reason: messageOf(reason) }), 6000);
  } finally { staging = false; scheduleRender(); }
}

// Sending.

/** Return a per-target blocking reason or null. Skip only the blocked target. */
function skipReason(target: MultiTarget): string | null {
  const { pane, session } = target;
  const generic = composerText('composer.block.sendNow');
  if (target.cli) {
    const state = pane.terminal;
    return terminalSettings().composer && state?.status === 'running' ? null : composerText('composer.multi.skippedCli', { title: titleOf(target) });
  }
  if (!session) return composerText('composer.multi.skippedBlocked', { title: titleOf(target), reason: generic });
  if (!deps!.composerOpen(session)) {
    return composerText('composer.multi.skippedBlocked', { title: titleOf(target), reason: inputBlockReason(true) || generic });
  }
  const block = sessionBlock(pane);
  if (block || app.attachmentBusy.has(session.id) || app.sending.has(session.id) || app.pending.has(session.id)) {
    return composerText('composer.multi.skippedBlocked', { title: titleOf(target), reason: block || generic });
  }
  return null;
}

/** Run shared checks once and individual checks per target. Skip only blocked targets and list them on separate lines in one toast. */
export async function sendMulti(): Promise<void> {
  if (!deps || sending || staging || !multiActive()) return;
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return; }
  const body = text;
  if (!body.trim() && !staged.length) return;
  if (deps.holdSendForSetup()) return;
  if (body.length > DRAFT_MAX) { toast(draftTooLongMessage(body.length), 6000); return; }
  if (deps.compactCommand(body)) { toast(composerText('composer.multi.noCompact'), 4000); return; }
  const lines: string[] = [];
  const ready: MultiTarget[] = [];
  sending = true; scheduleRender();
  const marked: Session[] = [];
  try {
    for (const target of multiTargets()) {
      const reason = skipReason(target);
      if (reason) { lines.push(reason); continue; }
      // Ask for approval consent sequentially per target. Skip only the target whose consent was denied.
      if (target.session && !await ensureApprovalConsent(target.session)) {
        lines.push(composerText('composer.multi.skippedBlocked', { title: titleOf(target), reason: composerText('composer.block.sendNow') }));
        continue;
      }
      ready.push(target);
    }
    if (!ready.length) { if (lines.length) toast(lines.join('\n'), 8000); return; }
    // Mark conversations as sending and follow the bottom. Let change notifications update panes without calling refreshPane.
    for (const target of ready) {
      if (!target.session) continue;
      target.pane.follow = true;
      holdSentPin(target.pane, target.session);
      showLatestWindow(target.pane);
      setSending(target.session.id, true);
      marked.push(target.session);
    }
    scheduleRender();
    const withStage = staged.length > 0;
    const request: MultiSendTarget[] = ready.map(target => ({
      sessionId: target.sessionId, requestId: crypto.randomUUID(),
      ...(target.cli ? { terminal: true as const } : { budgetSize: budgetChoiceOf(target.sessionId) }),
    }));
    let results: MultiSendResult['results'];
    try {
      results = (await window.lair.request({ kind: 'multi-send', ...(withStage ? { stageId } : {}), text: body, targets: request })).results;
    } catch (reason) {
      // A lost response leaves delivery uncertain. Preserve text and attachments without automatic retries to prevent duplicates.
      toast(`${composerText('composer.multi.unconfirmed')}\n${messageOf(reason)}`, 8000);
      return;
    }
    const sent: MultiTarget[] = [];
    let failed = false;
    for (const target of ready) {
      const result = results.find(item => item.sessionId === target.sessionId);
      if (!result) { failed = true; lines.push(composerText('composer.multi.failed', { title: titleOf(target), reason: composerText('composer.multi.unconfirmed') })); continue; }
      if (!result.ok) {
        // This pane's request was rejected. Release the pending pin so it cannot capture a later request from another path.
        if (target.session) dropSentWait(target.pane, target.session.id);
        failed = true;
        lines.push(composerText('composer.multi.failed', { title: titleOf(target), reason: wireLocal(result.i18n, messageOf(result.message)) }));
        continue;
      }
      if (target.cli) {
        // A closed terminal or failed shell path conversion prevents delivery. Report it as skipped.
        if (!target.pane.terminal || !sendToTerminalWithPaths(target.pane.terminal, body, result.paths ?? [])) {
          lines.push(composerText('composer.multi.skippedCli', { title: titleOf(target) }));
          continue;
        }
      }
      sent.push(target);
    }
    if (failed) {
      // On partial failure deselect only successes and retain text and attachments. Stop toggling once one pane remains and the mode ends.
      for (const target of sent) if (app.multiPanes.has(target.pane.id)) toggleMultiPane(target.pane);
    } else if (sent.length) {
      if (text === body) text = '';
      await clearStage();
    }
    if (lines.length) toast(lines.join('\n'), 8000);
  } finally {
    for (const session of marked) setSending(session.id, false);
    sending = false;
    deps.syncComposer();
    scheduleRender();
  }
}

/** Clear staging while preserving linked content. On failure switch to a fresh stage ID to prevent reattaching old files. */
async function clearStage() {
  const had = staged.length > 0;
  staged = [];
  if (!had) return;
  try { await window.lair.request({ kind: 'multi-stage-clear', stageId }); }
  catch { stageId = crypto.randomUUID(); }
}

/**
 * Called by wireComposer in composer.ts. Bind rememberDraft and return cleanup, removing any prior binding first.
 * Cleanup also removes gesture listeners and chip elements. Preserve staged content for the window lifetime.
 */
export function wireMultiSend(next: MultiSendDeps): () => void {
  deps = next;
  setMultiDraftHook((value, pane, wasMulti) => {
    // In multi-send route focused pane input to multiText without changing its conversation draft. Dictation, typing and close-time saves all pass here.
    if (!wasMulti && (!multiActive() || pane.id !== app.focusedId)) return false;
    text = value;
    return true;
  });
  return () => {
    setMultiDraftHook(undefined);
    gesture?.end();
    chipsKey = '';
    deps = null;
  };
}
