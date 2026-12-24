// Video capture attachment groups.
// Attachments sharing a scene.clipId appear as one composer chip with a scene panel and one collapsed message chip. composer.ts and chat.ts just call this module.
// Collapsed chips process at most 16 attachments without file IPC. Fetch thumbnails only when expanding the panel or message and cache URLs here to avoid repeat requests.
// No timers or observers. Attach one document keydown listener for Esc only while the panel is open and remove it on close.
import type { Attachment, DocStateView, FileTarget, Session } from '../shared/contracts.js';
import type { BoardClipFrameKind } from '../shared/board-video.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as boardText } from '../shared/i18n/board.js';
import { icon } from './icon-render.js';
import { closeContextMenuIn } from './context-menu.js';
import type { ViewerItem } from './image-viewer.js';
import { toast } from './modals.js';
import { app, focusedPane, paneSession, refreshAllAndWait, scheduleRender, sessionPanes, setAttachmentBusy, type Pane } from './state.js';
import { messageOf, node } from './util.js';

// Grouping (pure functions)

/** Scenes captured from one video */
export interface ClipGroup {
  clipId: string;
  /** Total video duration in milliseconds */
  durationMs: number;
  /** Scenes to send in pending attachment order */
  sent: Attachment[];
  /** Excluded scenes in Session.excludedScenes order */
  off: Attachment[];
  /** Included and excluded scenes by timestamp, preserving input order for ties */
  all: Attachment[];
}

/** One regular attachment or group */
export type AttachmentEntry = { attachment: Attachment; clip?: undefined } | { clip: ClipGroup; attachment?: undefined };

/**
 * Split attachments into an ordered list of regular attachments and groups. Place each group at its first scene.
 * Append groups with only excluded scenes and none pending (0/6). Pass regular attachments through unchanged.
 */
export function groupAttachments(pending: readonly Attachment[], excluded: readonly Attachment[] = []): AttachmentEntry[] {
  const groups = new Map<string, ClipGroup>();
  const entries: AttachmentEntry[] = [];
  const groupOf = (attachment: Attachment): ClipGroup => {
    const scene = attachment.scene!;
    let group = groups.get(scene.clipId);
    if (!group) {
      group = { clipId: scene.clipId, durationMs: scene.durationMs, sent: [], off: [], all: [] };
      groups.set(scene.clipId, group);
      entries.push({ clip: group });
    }
    return group;
  };
  for (const attachment of pending) {
    if (!attachment.scene) entries.push({ attachment });
    else groupOf(attachment).sent.push(attachment);
  }
  for (const attachment of excluded) {
    if (attachment.scene) groupOf(attachment).off.push(attachment);
  }
  for (const group of groups.values()) group.all = [...group.sent, ...group.off].sort((a, b) => a.scene!.ms - b.scene!.ms);
  return entries;
}

// Labels

const seconds = (ms: number): string => (ms / 1000).toFixed(1);
const atText = (ms: number): string => composerText('composer.clip.at', { sec: seconds(ms) });
const kindText = (kind: BoardClipFrameKind): string => boardText(`board.clip.kind.${kind}` as const);
const sceneLabel = (attachment: Attachment): string => `${atText(attachment.scene!.ms)} ${kindText(attachment.scene!.kind)}`;

/** Chip label like 'Video capture · 12.4 s · 6 frames' (5/6 with exclusions). Return the count separately so the chip can dim it. */
function chipTexts(group: ClipGroup): { head: string; count: string; partial: boolean } {
  const partial = group.off.length > 0;
  return {
    head: composerText('composer.clip.chipHead', { sec: seconds(group.durationMs) }),
    count: partial ? composerText('composer.clip.countPartial', { n: group.sent.length, total: group.all.length }) : composerText('composer.clip.count', { n: group.sent.length }),
    partial,
  };
}

// Thumbnails (loaded only on expansion)

/** UI dependencies supplied by chat.ts to avoid cycles. image-gallery and sources lead back to the composer through panels. */
export interface ClipHost {
  badge(state: DocStateView | undefined): HTMLElement | null;
  previewUrl(target: SceneTarget): Promise<string>;
  copy(target: SceneTarget): ViewerItem['copy'];
  open(options: { items: ViewerItem[]; index: number; opener: HTMLElement }): void;
}
type SceneTarget = Extract<FileTarget, { attachmentId: string }>;
let host: ClipHost | undefined;
export function wireClipHost(value: ClipHost) { host = value; }

const THUMB_KEEP = 96;
/** Cached thumbnail URLs in insertion order. Evict the oldest first on overflow. */
const thumbUrls = new Map<string, string>();
const thumbLoads = new Map<string, Promise<string | null>>();

const targetKey = (target: SceneTarget): string => `${target.sessionId}\n${target.turnId ?? ''}\n${target.attachmentId}`;

function loadThumb(target: SceneTarget): Promise<string | null> {
  const key = targetKey(target);
  const known = thumbUrls.get(key);
  if (known) return Promise.resolve(known);
  let load = thumbLoads.get(key);
  if (!load) {
    load = window.lair.fileThumbnail(target).catch(() => null).then(url => {
      thumbLoads.delete(key);
      if (url) {
        thumbUrls.set(key, url);
        if (thumbUrls.size > THUMB_KEEP) thumbUrls.delete(thumbUrls.keys().next().value as string);
      }
      return url;
    });
    thumbLoads.set(key, load);
  }
  return load;
}

/** Fill the thumbnail slot. Keep the image icon while loading or on failure. */
function fillThumb(holder: HTMLElement, target: SceneTarget, alt: string) {
  const placeholder = node('span', 'lair-clip-placeholder');
  placeholder.setAttribute('aria-hidden', 'true');
  placeholder.innerHTML = icon('image', 20);
  holder.replaceChildren(placeholder);
  void loadThumb(target).then(url => {
    if (!url || !holder.isConnected) return;
    const image = document.createElement('img');
    image.src = url;
    image.alt = alt;
    image.draggable = false;
    holder.replaceChildren(image);
  });
}

/** Open all scenes in the viewer. Fetch only the original currently on display. */
function openScenes(scenes: Attachment[], index: number, sessionId: string, turnId: string | undefined, opener: HTMLElement) {
  const items: ViewerItem[] = scenes.map(attachment => {
    const target: SceneTarget = { sessionId, ...(turnId ? { turnId } : {}), attachmentId: attachment.id };
    return { key: `clip:${targetKey(target)}`, label: sceneLabel(attachment), thumb: thumbUrls.get(targetKey(target)), load: () => host!.previewUrl(target), copy: host!.copy(target) };
  });
  host?.open({ items, index, opener });
}

/** Scene card with a clickable thumbnail for enlargement and the timestamp and type below */
function frameCard(scenes: Attachment[], index: number, sessionId: string, turnId: string | undefined, className: string): { card: HTMLElement; thumb: HTMLButtonElement } {
  const attachment = scenes[index];
  const label = sceneLabel(attachment);
  const card = node('div', className);
  card.dataset.frameId = attachment.id;
  const thumb = node('button', 'lair-clip-thumb');
  thumb.type = 'button';
  thumb.title = composerText('composer.clip.thumbTitle');
  thumb.setAttribute('aria-label', composerText('composer.clip.thumbAria', { label }));
  fillThumb(thumb, { sessionId, ...(turnId ? { turnId } : {}), attachmentId: attachment.id }, label);
  thumb.addEventListener('click', () => { openScenes(scenes, index, sessionId, turnId, thumb); });
  const cap = node('div', 'lair-clip-cap');
  cap.append(node('span', '', atText(attachment.scene!.ms)), node('span', '', kindText(attachment.scene!.kind)));
  card.append(thumb, cap);
  return { card, thumb };
}

// Composer chips and scene panel

/** One expanded group per pane (pane number to clipId). Keep panel state local to this module. */
const openByPane = new Map<string, string>();

/** Last chip and panel render context, used to sync the panel on chip clicks. */
export interface ClipPopContext {
  pane: Pane;
  /** Conversation in this pane. Close the panel if absent. */
  session: Session | null;
  /** Attachment row (#composer-attachments) hosting the panel as a sibling of the strip (.att-scroll), outside it. */
  zone: HTMLElement;
  groups: ClipGroup[];
  /** Whether removal is currently blocked, matching removalBlocked in composer.ts. Check on every click. */
  blocked: () => boolean;
}

let lastContext: ClipPopContext | null = null;
let popElement: HTMLElement | null = null;
let popKey = '';

/** Follow removeAttachment handling in order. Check blocking and conversation, mark progress, request removal, report failure and refresh. */
async function guarded(sessionId: string, blocked: () => boolean, call: () => Promise<unknown>, failKey: 'composer.attach.removeFailed' | 'composer.clip.sceneFailed') {
  if (paneSession(focusedPane())?.id !== sessionId || blocked()) return;
  setAttachmentBusy(sessionId, true); scheduleRender();
  try { await call(); }
  catch (reason) { toast(composerText(failKey, { reason: messageOf(reason) }), 6000); }
  finally { await refreshAllAndWait(); setAttachmentBusy(sessionId, false); scheduleRender(); }
}

function removeClip(sessionId: string, clipId: string, blocked: () => boolean) {
  return guarded(sessionId, blocked, () => window.lair.request({ kind: 'attachment-clip-remove', sessionId, clipId }), 'composer.attach.removeFailed');
}

function setScene(sessionId: string, attachmentId: string, included: boolean, blocked: () => boolean) {
  return guarded(sessionId, blocked, () => window.lair.request({ kind: 'attachment-scene-set', sessionId, attachmentId, included }), 'composer.clip.sceneFailed');
}

/** Sync chip expansion indicators and ARIA attributes with the expanded group without rebuilding the list. */
function paintChips() {
  if (!lastContext) return;
  const openId = openByPane.get(lastContext.pane.id);
  lastContext.zone.querySelectorAll<HTMLElement>('.lair-clip-chip').forEach(chip => {
    const open = chip.dataset.clipId === openId;
    chip.classList.toggle('open', open);
    chip.querySelector('.lair-clip-name')?.setAttribute('aria-expanded', String(open));
  });
}

function toggleClip(paneId: string, clipId: string) {
  if (openByPane.get(paneId) === clipId) openByPane.delete(paneId);
  else {
    openByPane.set(paneId, clipId);
    // Forget expansion state for closed panes.
    for (const id of openByPane.keys()) if (!sessionPanes().some(pane => pane.id === id)) openByPane.delete(id);
  }
  paintChips();
  syncClipPop(lastContext);
}

/** Close the open scene panel and return true if closed. The app handles this before stopping a request on Esc. */
export function clipPopEscape(): boolean {
  if (!lastContext || !openByPane.delete(lastContext.pane.id)) return false;
  paintChips();
  syncClipPop(lastContext);
  return true;
}

function closeClipPop() {
  if (popElement) { closeContextMenuIn(popElement); popElement.remove(); popElement = null; }
  popKey = '';
}

/** Composer group chip with file-preview-item dimensions and styling. Set data-clip-id and omit data-attachment-id. */
export function clipChip(group: ClipGroup, ctx: { pane: Pane; sessionId: string; blocked: () => boolean }): HTMLElement {
  const open = openByPane.get(ctx.pane.id) === group.clipId;
  const { head, count, partial } = chipTexts(group);
  const item = node('div', `file-preview-item lair-clip-chip${open ? ' open' : ''}`);
  item.dataset.clipId = group.clipId;
  const mark = node('span', 'file-preview-icon');
  mark.setAttribute('aria-hidden', 'true');
  mark.innerHTML = icon('video-camera', 13);
  item.append(mark);
  // Show a dot for only the first incomplete read state among the scenes.
  for (const attachment of group.sent) {
    const badge = host?.badge(ctx.pane.documents?.[attachment.id] as DocStateView | undefined);
    if (badge && !badge.classList.contains('is-done')) { badge.setAttribute('aria-hidden', 'true'); item.append(badge); break; }
  }
  const name = node('button', 'file-preview-name lair-file-preview-open lair-clip-name');
  name.type = 'button';
  const label = node('span', 'lair-clip-label');
  label.append(`${head} · `, node('span', partial ? 'lair-clip-count lair-clip-count-partial' : 'lair-clip-count', count));
  const chevron = node('span', 'lair-clip-chev');
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML = icon('caret-down', 11);
  name.append(label, chevron);
  const fullLabel = `${head} · ${count}`;
  name.title = `${fullLabel}\n${composerText('composer.clip.chipHint')}`;
  name.setAttribute('aria-label', fullLabel);
  name.setAttribute('aria-expanded', String(open));
  name.addEventListener('click', () => { toggleClip(ctx.pane.id, group.clipId); });
  const remove = node('button', 'remove-file');
  remove.innerHTML = icon('x', 10);
  remove.type = 'button';
  remove.title = composerText('composer.clip.removeTitle');
  remove.setAttribute('aria-label', composerText('composer.clip.removeAria', { label: fullLabel }));
  remove.disabled = ctx.blocked();
  remove.addEventListener('click', () => { void removeClip(ctx.sessionId, group.clipId, ctx.blocked); });
  item.append(name, remove);
  return item;
}

/**
 * Sync the scene panel after each chip list render. Close it if no group is selected for expansion or the group disappeared.
 * Reuse the panel while its key is unchanged (pane, conversation, group, scene IDs and exclusion flags, blocked state).
 */
export function syncClipPop(ctx: ClipPopContext | null) {
  lastContext = ctx;
  const openId = ctx ? openByPane.get(ctx.pane.id) : undefined;
  const group = ctx && openId ? ctx.groups.find(item => item.clipId === openId) : undefined;
  if (ctx && openId && ctx.session && !group) { openByPane.delete(ctx.pane.id); paintChips(); }
  if (!ctx || !ctx.session || !group) { closeClipPop(); return; }
  const session = ctx.session;
  const blocked = ctx.blocked();
  const key = JSON.stringify([ctx.pane.id, session.id, group.clipId, group.all.map(attachment => [attachment.id, group.off.includes(attachment)]), blocked]);
  if (popElement && popKey === key && popElement.parentElement === ctx.zone) return;
  // Close any context menu opened from the old panel before replacing it.
  if (popElement) { closeContextMenuIn(popElement); popElement.remove(); }
  const head = composerText('composer.clip.popHead', { sec: seconds(group.durationMs) });
  const pop = node('div', 'lair-clip-pop');
  pop.setAttribute('role', 'group');
  pop.setAttribute('aria-label', head);
  const title = node('div', 'lair-clip-pop-head');
  title.append(node('b', '', head), node('span', 'lair-clip-sub', composerText('composer.clip.popSub', { n: group.sent.length, total: group.all.length })));
  const grid = node('div', 'lair-clip-frames');
  group.all.forEach((attachment, index) => {
    const off = group.off.includes(attachment);
    const label = sceneLabel(attachment);
    const { card } = frameCard(group.all, index, session.id, undefined, `lair-clip-frame${off ? ' lair-clip-off' : ''}`);
    const toggle = node('button', 'lair-clip-fx');
    if (off) toggle.textContent = composerText('composer.clip.sceneRestore');
    else toggle.innerHTML = icon('x', 10);
    toggle.type = 'button';
    toggle.title = off ? composerText('composer.clip.sceneRestoreTitle') : composerText('composer.clip.sceneRemoveTitle');
    toggle.setAttribute('aria-label', composerText(off ? 'composer.clip.sceneRestoreAria' : 'composer.clip.sceneRemoveAria', { label }));
    toggle.disabled = blocked;
    toggle.addEventListener('click', () => { void setScene(session.id, attachment.id, off, ctx.blocked); });
    card.append(toggle);
    grid.append(card);
  });
  pop.append(title, grid, node('div', 'lair-clip-pop-foot', composerText('composer.clip.popFoot')));
  ctx.zone.append(pop);
  popElement = pop;
  popKey = key;
}

/** Close the panel when clearing the composer and its chip list because there is no conversation. */
export function resetClipPop() {
  lastContext = null;
  closeClipPop();
}

// Message bubbles, collapsed chips and sent scenes

/** Expanded groups keyed by turnId+clipId. Preserve across message renders. */
const bubbleOpen = new Set<string>();
const BUBBLE_OPEN_KEEP = 256;

function bubbleClip(sessionId: string, turnId: string, group: ClipGroup): HTMLElement {
  const key = `${turnId}\n${group.clipId}`;
  const { head, count } = chipTexts(group);
  const full = `${head} · ${count}`;
  const holder = node('div', 'message-attachment lair-clip-att');
  const toggle = node('button', 'lair-clip-bubble-toggle');
  toggle.type = 'button';
  toggle.dataset.clipId = group.clipId;
  toggle.title = `${full}\n${composerText('composer.clip.chipHint')}`;
  toggle.setAttribute('aria-label', full);
  const mark = node('span', 'lair-clip-bubble-icon');
  mark.setAttribute('aria-hidden', 'true');
  mark.innerHTML = icon('video-camera', 13);
  const chevron = node('span', 'lair-clip-chev');
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML = icon('caret-down', 11);
  toggle.append(mark, node('span', 'lair-clip-label', full), chevron);
  const frames = node('div', 'lair-clip-bubble-frames');
  // Create thumbnails only on first expansion. Collapsed chips use no file IPC.
  const fill = () => {
    if (frames.childElementCount) return;
    group.all.forEach((_attachment, index) => { frames.append(frameCard(group.all, index, sessionId, turnId, 'lair-clip-frame').card); });
  };
  const paint = (open: boolean) => { holder.classList.toggle('open', open); toggle.setAttribute('aria-expanded', String(open)); };
  const open = bubbleOpen.has(key);
  paint(open);
  if (open) fill();
  toggle.addEventListener('click', () => {
    const now = !holder.classList.contains('open'); // Collapse according to visible state even if the cache evicted this entry.
    if (now) {
      bubbleOpen.add(key);
      // Evict oldest entries first to bound retained state for vanished conversations.
      if (bubbleOpen.size > BUBBLE_OPEN_KEEP) bubbleOpen.delete(bubbleOpen.values().next().value as string);
      fill();
    } else bubbleOpen.delete(key);
    paint(now);
  });
  holder.append(toggle, frames);
  return holder;
}

/**
 * Message attachment slots. plain builds individual chips for regular attachments. Attachments with scene get one collapsed chip per group.
 * Target {sessionId, turnId, attachmentId}. Older records lack scene and keep individual chips.
 */
export function bubbleAttachmentHolders(sessionId: string, turnId: string, attachments: readonly Attachment[], plain: (attachment: Attachment) => HTMLElement): HTMLElement[] {
  return groupAttachments(attachments).map(entry => {
    if (entry.clip) return bubbleClip(sessionId, turnId, entry.clip);
    const holder = node('div', 'message-attachment');
    holder.append(plain(entry.attachment));
    return holder;
  });
}
