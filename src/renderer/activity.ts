// Each turn has one log after the reply, collapsed by default including narration. Toggles appear on the bottom progress line, result header and footer.
// Expanding shows narration and tool headers chronologically. Click a tool header to see the stored command and output.
// The chip above the reply was removed.
// Approval status, live command output and reasoning summaries extend the original display.
import { syncChatFold } from './chat-folds.js';
import { chatRefDisplay } from './chat-ref-display.js';
import { outcomeMark } from './work-line.js';
import type { Activity, NativeAgent, Session, Turn } from '../shared/contracts.js';
import { nativeAgentCard } from './delegation.js';
import { icon } from './icon-render.js';
import { renderMarkdown } from './markdown.js';
import { openRules, rulesSummary } from './panels.js';
import { splitReply } from '../logic/reply-blocks.js';
import { TOOL_KINDS, unlistedAutoApprovals } from '../logic/approval-rows.js';
import { narrationOn, stripMarkers, turnDisplay } from '../logic/narration.js';
import { activityOutcome, finishedState, type ActivityOutcome } from '../shared/turn-outcome.js';
import { active, app, openSession, scheduleRender } from './state.js';
import { basename, formatElapsed, node } from './util.js';
import { endedProgressKey } from './backend-text.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t } from '../shared/i18n/work-git.js';
import { chatRefNoteText, isRetryNoticeTitle, isThinkingTitle } from './backend-text.js';
import { t as wireText, wire, wireLocal } from '../shared/i18n/wire.js';
import { appActionTitle, knownLabel } from './app-action-title.js';
import { makeImageOpenable, openConversationImage, openViewedImages } from './image-gallery.js';
import { createThumbCache } from './thumbs.js';
import { viewedImageMissed, type ViewedImage, type ViewedImageGroup } from './work-viewed.js';
import { answerDetail } from './answer-detail.js';
import { activityFilePath, collectFileRows, fileRowKey, appendFileStats, type FileRow, addToKind, kindGroupOf, kindSections, type KindBuckets } from './activity-kinds.js';

/** Only user toggles set notes. Otherwise follow the reply detail level (expanded in detailed view). */
interface OpenState { notes?: boolean; rows: Set<string>; groups: Set<string>; scroll?: number; /** False while the user reads earlier live entries. Do not scroll to the bottom on redraw. */ stick?: boolean }
/** Keep expansion and log scroll positions across renders without persisting them. */
const opened = new Map<string, OpenState>();
function openState(key: string): OpenState {
  let state = opened.get(key);
  if (!state) { state = { rows: new Set(), groups: new Set() }; opened.set(key, state); }
  return state;
}

/** True if a drag selection overlaps this row. Releasing a selection must not expand it. */
function selectionTouches(line: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  return selection.getRangeAt(0).intersectsNode(line);
}

/** Localize fixed progress messages for finished turns (see backend-text.ts for compatibility). Preserve other messages. */
function progressText(turn: Turn): string {
  const trimmed = turn.progress.trim();
  if (turn.progressI18n) return wireLocal(turn.progressI18n, trimmed);
  const key = endedProgressKey(trimmed);
  return key ? t(key) : trimmed;
}
/**
 * Exclude completed Claude thinking rows containing only the thinking label from both the log and count.
 * Keep other engines' rows. Codex puts one-line summaries only in titles and Grok supplies actual reasoning text.
 */
function hiddenEntry(turn: Turn, entry: Activity): boolean {
  return turn.execution?.engine === 'claude' && entry.kind === 'reasoning' && entry.status !== 'running'
    && !entry.detail?.trim() && (entry.titleI18n?.key === 'wireWork.activity.thinking' || isThinkingTitle(entry.title));
}
const approvalSuffix = (status: 'pending' | 'accepted' | 'declined' | 'expired') => t(`workGit.act.approval.${status}`);

/** Older Antigravity records keep "call_mcp_tool server.tool". Show them as new records without rewriting them. */
function unwrapped(activity: Activity): Activity {
  const called = activity.kind === 'tool' ? /^call_mcp_tool (\S+)$/.exec(activity.title)?.[1] : undefined;
  if (!called) return activity;
  const tool = /^lair_app\.([a-z_]+)$/.exec(called)?.[1];
  const key = `wireWork.activity.appTool.${tool}`;
  const names = { suffixKo: '', suffixEn: '' };
  const titleI18n = tool === 'run_app_action' ? wire('wireWork.activity.runAppAction', names) : tool && wireText.has(key) ? { key } : undefined;
  return { ...activity, title: called, ...(titleI18n ? { titleI18n } : {}) };
}

/** Show only the browser tool name. Use the same transport dictionary for older entries without keys. */
function browserToolName(activity: Activity): string | undefined {
  if (activity.kind !== 'tool') return undefined;
  if (activity.titleI18n?.key.startsWith('wireWork.activity.appTool.browser_')) return wireLocal(activity.titleI18n, activity.title);
  const found = /^(?:mcp__)?lair_app(?:__|\.)(browser_[a-z_]+)$/.exec(activity.title);
  return found ? wireText.plain(`wireWork.activity.appTool.${found[1]}`) : undefined;
}

function toolLabel(activity: Activity): string {
  switch (activity.kind) {
    case 'command':
      return activity.action === 'read' ? t('workGit.act.tool.read') : activity.action === 'search' ? t('workGit.act.tool.search')
        : activity.action === 'list' ? t('workGit.act.tool.list') : t('workGit.act.tool.command');
    case 'file-change': return t('workGit.act.tool.fileChange');
    case 'web-search': return t('workGit.act.tool.webSearch');
    case 'image': return t('workGit.act.tool.image');
    case 'agent': return t('workGit.act.tool.agent');
    default: return t('workGit.act.tool.other');
  }
}

/** Show the filename for a single path, otherwise the first 60 characters of line one. Tooltip shows full input. Append line counts for file edits. */
function shortInput(activity: Activity, full = wireLocal(activity.titleI18n, activity.title)): { short: string; full: string } {
  if (!full) return { short: '', full: '' };
  if (activity.kind === 'file-change' || activity.kind === 'image') {
    const names = full.split(', ').map(path => basename(path.split(' → ').at(-1) ?? path)).join(', ');
    const stat = activity.diffStat ? ` +${activity.diffStat.added} -${activity.diffStat.removed}` : '';
    return { short: `${names.length > 60 ? `${names.slice(0, 60).replace(/[\uD800-\uDBFF]$/, '')}…` : names}${stat}`, full: `${full}${stat}` };
  }
  if (full.includes('/') && !full.includes(' ')) return { short: basename(full), full };
  const first = full.split('\n', 1)[0].trim();
  return { short: first.length > 60 ? `${first.slice(0, 60).replace(/[\uD800-\uDBFF]$/, '')}…` : first, full };
}

function clip(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}…` : flat;
}

/** Replies may still grow while running, awaiting approval or stopping, as in chat.ts. */
function growing(turn: Turn): boolean {
  return turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping';
}

/** Progress lines removed from the reply for the final log section, only for turns following the convention. */
function replyProgressOf(turn: Turn): string[] {
  return narrationOn(turn) ? turnDisplay(turn, growing(turn)).replyProgress : [];
}

/**
 * Bottom progress line priority starts with the oldest pending request, then running subtasks, running tools,
 * last non-final narration (without the convention only), writing, thinking, completed tools, narration alone and turn progress text.
 * For exactly one running subtask include subStartedAt. The progress line updates elapsed seconds separately.
 */
export interface LiveLabel {
  label: string;
  title: string;
  subStartedAt?: string;
  /** Compact view only. Omit generic working labels when progress text exists. */
  generic?: boolean;
  /** Compact view only. Retain the previous label when nothing new arrives to prevent flicker. */
  keep?: boolean;
}

/** Describe the tool in compact view without internal names or raw commands. */
function simpleToolLabel(activity: Activity): string {
  const key = activity.titleI18n?.key;
  if (key === 'wireWork.activity.runAppAction' || key?.startsWith('wireWork.activity.appTool.')) return wireLocal(activity.titleI18n, activity.title);
  const browser = browserToolName(activity);
  if (browser) return browser;
  const byAction = activity.action === 'read' ? t('workGit.act.simple.read') : activity.action === 'search' ? t('workGit.act.simple.search')
    : activity.action === 'list' ? t('workGit.act.simple.list') : '';
  switch (activity.kind) {
    case 'command': return byAction || t('workGit.act.simple.command');
    case 'file-change': return t('workGit.act.simple.fileChange');
    case 'web-search': return t('workGit.act.live.webChecking');
    case 'image': return t('workGit.act.simple.image');
    default: return byAction || t('workGit.act.simple.other');
  }
}

/** Cache counts per activity array. Skip the settled prefix of non-running entries on each streaming update. */
const progressTally = new WeakMap<Activity[], { settled: number; edge?: Activity; webs: number; reads: number; seen: Set<string> }>();

/**
 * Count completed web checks and file reads. Only read actions count, once per engine path or fallback target text.
 * Search, open and find are indistinguishable web checks. Cache seen only through settled and count past running entries on a copy.
 */
function progressCounts(list: Activity[]): { webs: number; reads: number } {
  let tally = progressTally.get(list);
  if (!tally || tally.settled > list.length || (tally.settled > 0 && list[tally.settled - 1] !== tally.edge)) {
    tally = { settled: 0, webs: 0, reads: 0, seen: new Set() };
    progressTally.set(list, tally);
  }
  let webs = tally.webs;
  let reads = tally.reads;
  let later: Set<string> | undefined;
  let settling = true;
  for (let index = tally.settled; index < list.length; index += 1) {
    const entry = list[index];
    if (entry.status === 'running' && settling) {
      settling = false;
    }
    if (entry.status === 'completed') {
      if (entry.kind === 'web-search') webs += 1;
      else if ((entry.kind === 'command' || entry.kind === 'tool') && entry.action === 'read') {
        // Use readPaths from engine events, falling back to the target title or one per activity if empty.
        const keys = entry.readPaths?.length ? entry.readPaths : [wireLocal(entry.titleI18n, entry.title).trim() || `#${index}`];
        for (const key of keys) {
          if (tally.seen.has(key) || later?.has(key)) continue;
          if (settling) tally.seen.add(key);
          else (later ??= new Set()).add(key);
          reads += 1;
        }
      }
    }
    if (settling) { tally.settled = index + 1; tally.edge = entry; tally.webs = webs; tally.reads = reads; }
  }
  return { webs, reads };
}

/** Compact progress combines running tool intent and completed counts (Checking the web · 3 checked). Use only kind, action and status. Skip if noFolder is false. */
function simpleProgressLabel(running: Activity, list: Activity[]): string {
  const { webs, reads } = progressCounts(list);
  const parts = [simpleToolLabel(running)];
  if (webs) parts.push(t('workGit.act.live.webCount', { n: webs }));
  if (reads) parts.push(t('workGit.act.live.fileCount', { n: reads }));
  return parts.join(' · ');
}

/** Use the running app action title while awaiting approval too. */
function pendingAppActionTitle(pending: NonNullable<Turn['approvals']>[number]): string {
  const name = pending.appAction?.action === 'plan' ? undefined : knownLabel(pending);
  const suffix = name ? ` · ${name}` : '';
  const names = { suffixKo: suffix, suffixEn: suffix };
  return wireLocal(wire('wireWork.activity.runAppAction', names), '');
}

/** Compact pending label (Approval needed · Allow file changes). Never show raw commands. */
function simplePendingText(pending: NonNullable<Turn['approvals']>[number]): string {
  const join = (head: string, rest?: string) => (rest ? `${head} · ${rest}` : head);
  switch (pending.kind) {
    case 'question': return join(t('workGit.act.simple.questionNeeded'), clip(pending.questions?.[0]?.question ?? ''));
    case 'elicitation': return join(t('workGit.act.simple.elicitationNeeded'), clip(pending.elicitation?.message ?? ''));
    case 'browser-handoff': return join(t('workGit.act.simple.handoffNeeded'), clip(chatRefDisplay(pending.reason ?? '')));
    case 'browser-origin': return join(t('workGit.act.simple.approvalNeeded'), t('workGit.act.simple.allowOrigin'));
    case 'app-action': return join(t('workGit.act.simple.approvalNeeded'), pendingAppActionTitle(pending));
    case 'command': return join(t('workGit.act.simple.approvalNeeded'), t('workGit.act.simple.allowCommand'));
    case 'file-change': return join(t('workGit.act.simple.approvalNeeded'), t('workGit.act.simple.allowFileChange'));
    default: return join(t('workGit.act.simple.approvalNeeded'), t('workGit.act.simple.allowOther'));
  }
}

export function liveLabel(turn: Turn, list: Activity[], writing: boolean | undefined, simple: boolean, noFolder: boolean): LiveLabel {
  const agents = list.filter(entry => entry.kind === 'agent' && activityOutcome(entry) === 'running');
  const subStartedAt = agents.length === 1 ? agents[0].startedAt : undefined;
  const result = (text: string, label = clip(text)) => ({ label, title: text, ...(subStartedAt ? { subStartedAt } : {}) });
  const working = () => ({ ...result(t('workGit.act.live.working')), generic: true });
  const pending = (turn.approvals ?? []).filter(approval => approval.status === 'pending')
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  if (pending && simple) return result(simplePendingText(pending));
  if (pending) {
    const text = pending.kind === 'question' ? `${t('workGit.act.live.question')}: ${pending.questions?.[0]?.question ?? ''}`.replace(/: $/, '')
      : pending.kind === 'elicitation' ? `${t('workGit.act.live.elicitation')}: ${pending.elicitation?.message ?? ''}`.replace(/: $/, '')
        : pending.kind === 'browser-handoff' ? `${t('workGit.act.live.handoff')}: ${chatRefDisplay(pending.reason ?? '')}`.replace(/: $/, '')
          : pending.kind === 'browser-origin' ? `${t('workGit.act.live.approval')}: ${t('workGit.act.live.openOrigin')} · ${pending.origin || pending.url || ''}`.replace(/ · $/, '')
            : pending.kind === 'app-action' ? `${t('workGit.act.live.approval')}: ${pendingAppActionTitle(pending)}`
            : pending.kind === 'command' ? `${t('workGit.act.live.approval')}: ${pending.command || t('workGit.act.live.runCommand')}`
              : `${t('workGit.act.live.approval')}: ${pending.command || t('workGit.act.live.fileChange')}`;
    return result(text);
  }
  if (agents.length) {
    const last = agents[agents.length - 1];
    const recent = wireLocal(last.titleI18n, last.title);
    const text = agents.length === 1 ? t('workGit.act.live.subOne', { recent }) : t('workGit.act.live.subMany', { n: agents.length, recent });
    return result(text);
  }
  const latest = [...list].reverse().find(entry => TOOL_KINDS.has(entry.kind) && activityOutcome(entry) === 'running');
  const running = latest && unwrapped(latest);
  if (running && simple && noFolder) return result(simpleProgressLabel(running, list));
  if (running?.kind === 'command' && simple) return result(simpleToolLabel(running));
  if (running) {
    const browser = browserToolName(running);
    if (browser) return result(browser);
    const label = toolLabel(running);
    const full = wireLocal(running.titleI18n, running.title);
    const { short } = shortInput(running, full);
    return result(full ? `${label}: ${full}` : label, clip(short ? `${label}: ${short}` : label) || t('workGit.act.live.working'));
  }
  const applied = narrationOn(turn);
  if (!applied) {
    const note = [...list].reverse().find(entry => entry.kind === 'note' && entry.title.trim());
    if (note && note.id !== replyTailNoteId(turn)) return result(note.title);
  }
  const view = turnDisplay(turn, growing(turn));
  // Only while the reply actually grows (panes reports growth within two seconds).
  if (growing(turn) && writing === true && view.body.trim() && !view.live) return result(t('workGit.act.live.writing'));
  // Without active tools or narration, prefer active thinking or the next step after a completed tool over initial progress.
  if (list.some(entry => entry.kind === 'reasoning' && entry.status === 'running')) return result(t('workGit.act.live.thinking'));
  if (list.some(entry => TOOL_KINDS.has(entry.kind))) return simple ? { ...result(t('workGit.act.live.next')), keep: true } : result(t('workGit.act.live.next'));
  // Use initial progress only for empty replies with notices alone. An active notice title takes priority. Any post-send notice
  // (such as compaction or retry) makes pre-send progress stale, so omit it. Retain sending text
  // if only pre-send notices such as material preparation or conversation references exist.
  if (!(turn.reply ?? '').trim()) {
    const sentAt = turn.dispatchedAt ? Date.parse(turn.dispatchedAt) : NaN;
    let runningNotice: Activity | undefined;
    let afterSend = false;
    for (const entry of list) {
      if (entry.kind !== 'notice') return working();
      if (entry.status === 'running') runningNotice = entry;
      if (Date.parse(entry.startedAt) >= sentAt) afterSend = true;
    }
    if (runningNotice) return result(wireLocal(runningNotice.titleI18n, runningNotice.title));
    if (!afterSend) return progressText(turn) ? result(progressText(turn)) : working();
  }
  return working();
}

/** Elapsed time for finished turns. Omit for unknown outcomes and unsent turns. */
export function finishedElapsed(turn: Turn): string {
  if (active(turn.status) || turn.status === 'unknown' || turn.interruption === 'app-exit' || !turn.completedAt) return '';
  const seconds = (Date.parse(turn.completedAt) - Date.parse(turn.createdAt)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? formatElapsed(seconds) : '';
}

function rowBody(activity: Activity): string {
  const meta: string[] = [];
  if (activity.exitCode !== undefined) meta.push(t('workGit.act.row.exitCode', { code: activity.exitCode }));
  if (activity.durationMs !== undefined) meta.push(activity.durationMs < 1000 ? `${activity.durationMs}ms` : formatElapsed(activity.durationMs / 1000));
  if (activity.truncated) meta.push(activity.kind === 'command' ? t('workGit.act.row.headCut') : t('workGit.act.row.tailCut'));
  // Show the entire stored command and flag truncation. Older entries without a flag have unknown truncation. Use existing fields only.
  // A newly started tool still preparing input is not an old entry. Omit that message.
  const command = activity.kind === 'command' && activity.title
    ? [activity.title, activity.titleCut === true ? t('workGit.act.row.commandCut')
      : activity.titleCut === undefined && activity.status !== 'running' ? t('workGit.act.row.commandCutUnknown') : ''].filter(Boolean).join('\n') : '';
  return [command, meta.join(' · '), wireLocal(activity.detailI18n, activity.detail ?? '')].filter(Boolean).join('\n\n');
}

/** Map placeholders to images to fetch. Entries disappear with their elements. */
const viewedImages = new WeakMap<Element, { image: ViewedImage; group?: ViewedImageGroup }>();
/** Limit previews per turn, newest first, to avoid bursts when expanding hundreds of image views. */
const VIEWED_PER_TURN = 30;
/** Cache thumbnail URLs (null on failure) across bubble redraws. Allow ample space for 30 per turn across open panes. */
const VIEWED_URL_LIMIT = 300;
const viewedImageUrls = createThumbCache(VIEWED_URL_LIMIT, false);
/** Queue rows and placeholders, retaining only the latest four placeholders per row. Fetch at most three concurrently. */
const viewedWaiting = new Map<string, { image: ViewedImage; slots: HTMLElement[] }>();
const viewedInFlight = new Set<string>();
const VIEWED_CONCURRENCY = 3;

/** Include the log row number so reopening an overwritten file in the same turn fetches the new image. */
const viewedKey = (image: ViewedImage) => `${image.sessionId}\n${image.turnId}\n${image.activityId}`;

/** Insert thumbnails using inline reply image markup shared by the enlarged view and common menu. */
function fillViewedImage(slot: HTMLElement, image: ViewedImage, url: string) {
  const { sessionId, turnId, path } = image;
  const group = viewedImages.get(slot)?.group;
  const holder = node('div', 'inline-screenshot');
  holder.dataset.sessionId = sessionId;
  holder.dataset.turnId = turnId;
  holder.dataset.replyImage = path;
  const img = document.createElement('img');
  img.alt = basename(path);
  img.addEventListener('click', () => {
    const target = { sessionId, turnId, replyImage: path };
    if (group) {
      const paths = group.rows.filter(item => !group.missed.has(item.activityId)).map(item => item.path);
      openViewedImages(target, paths, img, img.src);
    } else {
      openConversationImage(sessionId, target, img, { label: img.alt, thumb: img.src, viewed: true, canSave: true });
    }
  });
  img.addEventListener('error', () => {
    const key = viewedKey(image);
    if (viewedImageUrls.get(key) === url) viewedImageUrls.set(key, null);
    removeViewedImage(slot, image);
  }, { once: true });
  img.src = url;
  makeImageOpenable(img, img.alt);
  holder.append(img);
  slot.append(holder);
}

function removeViewedImage(slot: HTMLElement, image: ViewedImage) {
  const parent = slot.parentElement;
  slot.remove();
  const group = viewedImages.get(slot)?.group;
  if (!group) return;
  group.missed.add(image.activityId);
  viewedImageMissed(parent, group.missed.size);
}

/** Fill even detached placeholders in hidden panes so images appear on reattachment. Remove placeholders on failure. */
function settleViewedImage(slot: HTMLElement, image: ViewedImage, url: string | null) {
  if (slot.dataset.state === 'loaded') return;
  delete slot.dataset.state;
  if (!url) { removeViewedImage(slot, image); return; }
  fillViewedImage(slot, image, url);
  slot.dataset.state = 'loaded';
}

/** Fetch queued rows in order, cache results and fill all placeholders for each row. */
function pumpViewedImages() {
  for (const [key, waiting] of viewedWaiting) {
    if (viewedInFlight.size >= VIEWED_CONCURRENCY) return;
    if (viewedInFlight.has(key)) continue;
    viewedInFlight.add(key);
    const { image } = waiting;
    void window.lair.fileThumbnail({ sessionId: image.sessionId, turnId: image.turnId, replyImage: image.path }).catch(() => null).then(url => {
      viewedInFlight.delete(key);
      viewedImageUrls.set(key, url);
      const done = viewedWaiting.get(key);
      viewedWaiting.delete(key);
      for (const slot of done?.slots ?? []) settleViewedImage(slot, image, url);
      pumpViewedImages();
    });
  }
}

/** Fetch the placeholder thumbnail or fill immediately from cache without a request. */
function loadViewedImage(slot: HTMLElement) {
  const image = viewedImages.get(slot)?.image;
  if (!image || slot.dataset.state) return;
  const key = viewedKey(image);
  if (viewedImageUrls.has(key)) { settleViewedImage(slot, image, viewedImageUrls.get(key)!); return; }
  slot.dataset.state = 'loading';
  const waiting = viewedWaiting.get(key) ?? { image, slots: [] };
  waiting.slots = [...waiting.slots.slice(-3), slot];
  viewedWaiting.set(key, waiting);
  pumpViewedImages();
}

let viewedImageSeenWired = false;

/**
 * Avoid fetching every image at once in long logs automatically expanded in detailed view.
 * Fetch when viewed-image-seen starts, which happens only near the viewport outside content-visibility:auto skipping.
 * No listener filter is needed. loadViewedImage ignores unregistered and already loaded (data-state) elements.
 */
function wireViewedImageSeen() {
  if (viewedImageSeenWired) return;
  viewedImageSeenWired = true;
  document.addEventListener('animationstart', event => {
    if ((event as AnimationEvent).animationName !== 'viewed-image-seen') return;
    if (event.target instanceof HTMLElement) loadViewedImage(event.target);
  });
}

/** Fetch outstanding previews only for expanded logs on expansion and after rendering. Never request collapsed logs. */
function loadViewedImagesIn(wrapper: HTMLElement) {
  wrapper.querySelectorAll<HTMLElement>('.tool-item-image:not([data-state])').forEach(loadViewedImage);
}

/**
 * Placeholder for an image viewed by the AI. Fill cached images immediately, otherwise fetch only while expanded.
 * toggleLog fetches on expansion. Request each row once without awaiting the result.
 */
export function viewedImageSlot(image: ViewedImage, open: boolean, group?: ViewedImageGroup): HTMLElement | null {
  const remembered = viewedImageUrls.get(viewedKey(image));
  if (remembered === null) {
    group?.missed.add(image.activityId);
    return null;
  }
  wireViewedImageSeen();
  const slot = node('div', 'tool-item-image');
  viewedImages.set(slot, { image, group });
  if (remembered !== undefined) settleViewedImage(slot, image, remembered);
  else if (open) loadViewedImage(slot);
  return slot;
}

/** Preview row indices for the latest 30 completed image rows in this turn. */
export function viewedRowIds(list: Activity[]): Set<string> {
  const ids = new Set<string>();
  for (let index = list.length - 1; index >= 0 && ids.size < VIEWED_PER_TURN; index--) {
    const entry = list[index];
    if (entry.status === 'completed' && entry.imagePath) ids.add(entry.id);
  }
  return ids;
}

/** Delegation header totals count only failures as failed and starting or running tasks as active. */
function agentMark(agent: NativeAgent): 'ok' | 'failed' | 'running' {
  return agent.state === 'failed' ? 'failed' : agent.state === 'starting' || agent.state === 'running' ? 'running' : 'ok';
}

function toolRow(sessionId: string, turn: Turn, activity: Activity, finished: boolean, state: OpenState | undefined, key: string, preview = false, file?: FileRow): HTMLElement {
  // Use the same predicate for row color. Empty searches are successful. Show MCP errors and denials directly here.
  // The last call (file.last === activity) supplies file row status, approval and body together.
  const representative = unwrapped(activity);
  const outcome: ActivityOutcome = activityOutcome(representative);
  const unsettled = finished && outcome === 'running';
  const rowClass = unsettled ? 'unknown' : outcome === 'running' ? 'running' : outcome === 'ok' ? 'done'
    : outcome === 'no-result' ? 'no-result' : 'error';
  const row = node('div', `tool-item ${rowClass}`);
  row.dataset.activityId = activity.id;
  const header = node('div', 'tool-item-header');
  const rowIcon = unsettled ? 'warning' : rowClass === 'running' ? 'circle-notch' : rowClass === 'done' || rowClass === 'no-result' ? 'check' : 'x';
  header.insertAdjacentHTML('beforeend', `<span class="tool-item-icon">${icon(rowIcon, 14)}</span>`);
  const approval = (turn.approvals ?? []).filter(item => item.itemId === representative.id).at(-1);
  // Prefix engine shell commands invoking a delegation script with a badge. Insert its name as plain text only.
  const shellDelegated = activity.kind === 'command' && Boolean(activity.shellDelegation);
  const suffix = [shellDelegated ? t('workGit.act.shellDelegation', { name: activity.shellDelegation! }) : '', approval && !(approval.auto && approval.status === 'accepted') ? approvalSuffix(approval.status) : '', unsettled ? t('workGit.act.unsettled') : outcome === 'no-result' ? t('workGit.act.noResult') : representative.status === 'declined' && !approval ? t('workGit.act.declined') : '']
    .filter(Boolean).join(' · ');
  if (suffix) row.classList.add('has-suffix');
  const browser = browserToolName(representative);
  const name = browser ?? toolLabel(representative);
  const label = node('span', 'tool-item-label', suffix ? `${name} · ${suffix}` : name);
  if (shellDelegated) label.title = t('workGit.act.shellDelegationTip');
  header.append(label);
  const { short, full } = file ? { short: basename(file.path), full: file.path }
    : browser ? { short: '', full: '' } : shortInput(representative);
  if (short) {
    const input = node('span', 'tool-item-input', short);
    input.title = full;
    header.append(input);
  }
  if (file) {
    appendFileStats(header, file.calls, file.stat, turn.activityDropped);
  }
  row.append(header);
  // Keep image previews outside the header so clicks do not expand the row.
  if (preview && activity.imagePath) {
    const slot = viewedImageSlot({ sessionId, turnId: turn.id, activityId: activity.id, path: activity.imagePath }, Boolean(state?.notes));
    if (slot) row.append(slot);
  }
  const body = rowBody(activity);
  if (body) {
    header.insertAdjacentHTML('beforeend', '<span class="tool-item-chevron">›</span>');
    const output = node('div', 'tool-item-body', body);
    row.append(output);
    header.setAttribute('role', 'button');
    header.tabIndex = 0;
    const rowId = file ? fileRowKey(file.path) : activity.id;
    if (state?.rows.has(rowId)) row.classList.add('expanded');
    syncChatFold(header, row.classList.contains('expanded'), output);
    header.addEventListener('click', () => {
      if (selectionTouches(header)) return;
      const expanded = row.classList.toggle('expanded');
      syncChatFold(header, expanded, output);
      const current = openState(key);
      if (expanded) current.rows.add(rowId); else current.rows.delete(rowId);
    });
  }
  return row;
}

/**
 * Resolve expanded progress text once, preferring detailItemsI18n (label prefix plus localized or raw text per item), then detailI18n, then detail.
 * Use that result for first-line cleanup, expansion eligibility and display.
 */
function progressDetail(activity: Activity): string {
  const items = activity.detailItemsI18n;
  if (items?.length) {
    return items.map(item => {
      const body = item.text ? wireLocal(item.text, item.raw) : item.raw;
      return item.label ? `${item.label}: ${body}` : body;
    }).join('\n');
  }
  return wireLocal(activity.detailI18n, activity.detail ?? '');
}

/** Reasoning summary, plan or notice row (.tl-progress). Click to expand when full text exists. */
function progressRow(activity: Activity, finished: boolean, state: OpenState | undefined, key: string): HTMLElement {
  const row = node('div', 'tl-note tl-progress');
  row.dataset.activityId = activity.id;
  // Expand to full text. Strip Markdown emphasis only on line one and allow expansion only for content beyond the title.
  const lines = progressDetail(activity).split(/\r?\n/);
  const first = lines.findIndex(item => item.trim());
  if (first >= 0) lines[first] = lines[first].trim().replace(/^#+\s*/, '').replace(/^\*\*(.+)\*\*$/, '$1');
  // Convert plan markers ([x], [>], [ ]) to words and display a checklist.
  const marks: Record<string, string> = { '[x]': t('workGit.act.plan.done'), '[>]': t('workGit.act.plan.doing'), '[ ]': t('workGit.act.plan.todo') };
  const shown = activity.kind === 'plan'
    ? lines.map(line => line.replace(/^\[(x|>| )\] /, (mark: string) => `${marks[mark.trim()] ?? ''} · `))
    : lines;
  const full = first >= 0 ? shown.slice(first).join('\n').trim() : '';
  const titleText = wireLocal(activity.titleI18n, chatRefNoteText(activity.title));
  const expandable = Boolean(full) && full !== activity.title && full !== titleText;
  const line = node('div', `tl-note-line${expandable ? '' : ' tl-note-flat'}`);
  const pulse = !finished && activity.status === 'running' ? ' tl-progress-icon-pulse' : '';
  const iconName = activity.kind === 'notice' && (activity.titleI18n ? activity.titleI18n.key.startsWith('wireWork.activity.retrying') : isRetryNoticeTitle(activity.title)) ? 'warning' : 'gear-six';
  line.insertAdjacentHTML('beforeend', `<span class="tl-note-icon${pulse}">${icon(iconName, 14)}</span>`);
  // Localize conversation reference progress in the UI language.
  // Show the translated status title collapsed and reveal referenced conversation titles on expansion.
  const chatRef = activity.id.startsWith('chatref:');
  line.append(node('span', 'tl-note-text', expandable && !chatRef ? full : titleText));
  // If a start notice points to another listed conversation, add a small navigation button as in result notices.
  const peerId = activity.kind === 'notice' ? activity.sessionId : undefined;
  if (peerId && app.snapshot?.sessions.some(entry => entry.id === peerId)) {
    const go = node('button', 'rc-file-btn', t('workGit.act.goChat'));
    go.type = 'button';
    go.addEventListener('click', event => { event.stopPropagation(); openSession(peerId, undefined, 'human'); scheduleRender(); });
    line.append(' ', go);
  }
  if (expandable) {
    line.insertAdjacentHTML('beforeend', '<span class="tool-item-chevron">›</span>');
    if (state?.rows.has(activity.id)) row.classList.add('open');
    line.setAttribute('role', 'button');
    line.tabIndex = 0;
    line.addEventListener('click', () => {
      if (selectionTouches(line)) return;
      const isOpen = row.classList.toggle('open');
      syncChatFold(line, isOpen, row);
      const current = openState(key);
      if (isOpen) current.rows.add(activity.id); else current.rows.delete(activity.id);
    });
  }
  row.append(line);
  if (expandable && chatRef) row.append(node('div', 'tl-note-text tl-chatref-detail', full));
  if (expandable) syncChatFold(line, row.classList.contains('open'), row);
  return row;
}

/** Model narration between tools, shown chronologically when the chip expands. */
function noteRow(activity: Activity, tail: boolean, narration: boolean): HTMLElement {
  const row = node('div', `tl-note${tail ? ' tl-note-tail' : ''}${activity.status === 'running' ? ' tl-note-running' : ''}`);
  row.dataset.activityId = activity.id;
  const text = node('div', 'tl-narration');
  // Strip the “› ” marker for turns following the convention.
  const source = activity.detail ?? activity.title;
  // Intermediate narration may contain memory, follow-up and report blocks. Render only the body and select candidates only from the final reply.
  const body = splitReply(source).body;
  text.innerHTML = renderMarkdown(narration ? stripMarkers(body) : body);
  row.append(text);
  return row;
}

/**
 * Show applied rules first in the expanded log. Click to open the applied rules panel.
 */
function rulesRow(session: Session, turn: Turn): HTMLElement {
  const row = node('div', 'tl-note tl-progress lair-rules-row');
  const line = node('div', 'tl-note-line');
  line.setAttribute('role', 'button');
  line.tabIndex = 0;
  line.insertAdjacentHTML('beforeend', `<span class="tl-note-icon">${icon('book-open', 14)}</span>`);
  line.append(node('span', 'tl-note-text', rulesSummary(turn)));
  line.insertAdjacentHTML('beforeend', '<span class="tool-item-chevron">›</span>');
  line.addEventListener('click', () => { if (!selectionTouches(line)) openRules(session.id, turn, line); });
  line.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openRules(session.id, turn, line); }
  });
  row.append(line);
  return row;
}

/**
 * Index of the last narration still in the body for older logs and engines without phase values. Hide its duplicate log row.
 * Keep progressOnly narration absent from the body and narration from turns ending without a final answer.
 * Also used to decide whether to update the bubble in place on reply-only renders.
 */
export function replyTailNoteId(turn: Turn): string | undefined {
  const lastNote = [...(turn.activity ?? [])].reverse().find(entry => entry.kind === 'note');
  return lastNote && !lastNote.progressOnly && !lastNote.truncated && turn.reply.trim()
    && turn.reply.trim().endsWith((lastNote.detail ?? lastNote.title).trim()) ? lastNote.id : undefined;
}

/**
 * Group automatic approvals without rows. Expand or hover for types and first lines of the first 30, plus a count of any others.
 * Place last in the log, even when this is the only row. Return null if absent.
 */
export function unlistedAutoRow(session: Session, turn: Turn): HTMLElement | null {
  const list = unlistedAutoApprovals(turn);
  if (!list.length) return null;
  const key = `${session.id}:${turn.id}`;
  const lines = list.slice(0, 30).map((approval, index) => {
    const first = (approval.command ? wireLocal(approval.commandI18n, approval.command) : '').split('\n').find(line => line.trim())?.trim() ?? '';
    // MCP command already contains the server and tool, so omit the type prefix.
    if (approval.kind === 'mcp-tool') return `${index + 1}) ${first || t('workGit.act.autoKind.mcp')}`;
    if (approval.kind === 'app-action') return `${index + 1}) ${appActionTitle(approval)}`;
    const kindLabel = approval.kind === 'command' ? t('workGit.act.autoKind.command') : t('workGit.act.autoKind.file');
    return `${index + 1}) ${first ? `${kindLabel} · ${first}` : kindLabel}`;
  });
  if (list.length > 30) lines.push(t('workGit.act.autoMore', { n: list.length - 30 }));
  const detail = lines.join('\n');
  const row = progressRow({ id: 'auto-unlisted', kind: 'notice', status: 'completed', startedAt: turn.createdAt,
    title: t('workGit.act.autoUnlisted', { n: list.length }), detail: `${t('workGit.act.autoUnlisted', { n: list.length })}\n${detail}` }, true, opened.get(key), key);
  row.title = detail;
  return row;
}

/** Include a toggle for activities, missing records, rules or grouped automatic approvals. Only old turns lacking all content omit it. */
export function hasLogContent(turn: Turn): boolean {
  return Boolean(turn.activity?.some(entry => !hiddenEntry(turn, entry)) || turn.activityDropped || turn.rules || unlistedAutoApprovals(turn).length || replyProgressOf(turn).length
    || turn.nativeAgents?.length);
}

/** Built-in subagent card limit per turn, matching storage. */
const NATIVE_CARD_LIMIT = 10;

/**
 * Match each card to a row by callId and id, then a start row with matching startedAt and path in the title if available.
 * Collect unmatched cards in loose by start time. Build a Map in one pass and compare at most ten cards.
 */
function nativePlaces(list: Activity[], agents: NativeAgent[]): { after: Map<string, NativeAgent[]>; loose: NativeAgent[] } {
  const after = new Map<string, NativeAgent[]>();
  const loose: NativeAgent[] = [];
  const shown = agents.slice(0, NATIVE_CARD_LIMIT);
  if (!shown.length) return { after, loose };
  const byId = new Map<string, Activity>();
  const started = new Map<string, Activity[]>();
  for (const entry of list) {
    byId.set(entry.id, entry);
    if (entry.kind === 'agent' && entry.id.endsWith(':started')) {
      const same = started.get(entry.startedAt);
      if (same) same.push(entry); else started.set(entry.startedAt, [entry]);
    }
  }
  for (const agent of shown) {
    const line = (agent.callId ? byId.get(agent.callId) : undefined)
      ?? started.get(agent.startedAt)?.find(entry => !agent.path || entry.title.includes(agent.path));
    if (!line) { loose.push(agent); continue; }
    const placed = after.get(line.id);
    if (placed) placed.push(agent); else after.set(line.id, [agent]);
  }
  loose.sort((a, b) => (Date.parse(a.startedAt) - Date.parse(b.startedAt)) || 0);
  return { after, loose };
}

/** Include the pane number in log IDs to distinguish split views of the same conversation. */
export function logElementId(paneId: string, turnId: string): string {
  return `tl-log-${paneId}-${turnId}`;
}

/** Whether this log is expanded. Exclude from render keys since toggles update DOM directly and rerendering loses the focused button. */
export function logOpen(sessionId: string, turnId: string, paneId?: string): boolean {
  if (paneId) return opened.get(`${paneId}:${sessionId}:${turnId}`)?.notes ?? false;
  return opened.get(`${sessionId}:${turnId}`)?.notes ?? (answerDetail() === 'full');
}

/** Remember compact completed-work file list expansion across renders. Undefined means collapsed by default. */
export function workFilesOpen(sessionId: string, turnId: string): boolean | undefined {
  const groups = opened.get(`${sessionId}:${turnId}`)?.groups;
  return groups?.has('list:changed:open') ? true : groups?.has('list:changed:shut') ? false : undefined;
}

export function setWorkFilesOpen(sessionId: string, turnId: string, open: boolean): void {
  const groups = openState(`${sessionId}:${turnId}`).groups;
  groups.delete('list:changed:open'); groups.delete('list:changed:shut');
  groups.add(`list:changed:${open ? 'open' : 'shut'}`);
}

/** Log toggle label without a number when zero. */
function logText(open: boolean, count: number): string {
  if (open) return convoText('convo.log.hide');
  return count ? convoText('convo.log.showCount', { n: count }) : convoText('convo.log.show');
}

/** Sync text and ARIA to turn state. Count visible activities plus collected progress lines. At zero show only the log label. */
export function syncLogToggle(button: HTMLButtonElement, paneId: string, session: Session, turn: Turn) {
  const open = logOpen(session.id, turn.id);
  const count = (turn.activity?.filter(entry => !hiddenEntry(turn, entry)).length ?? 0) + replyProgressOf(turn).length;
  button.dataset.sessionId = session.id;
  button.dataset.turnId = turn.id;
  button.dataset.count = String(count);
  const text = logText(open, count);
  if (button.textContent !== text) button.textContent = text;
  syncChatFold(button, open);
  button.setAttribute('aria-controls', logElementId(paneId, turn.id));
}

/** Sync logs and toggles across all panes displaying the same conversation and turn. */
function toggleLog(button: HTMLButtonElement) {
  const { sessionId, turnId } = button.dataset;
  if (!sessionId || !turnId) return;
  // Save the inverse of current visibility (expanded in detailed view) as the user choice.
  setLogOpen(sessionId, turnId, !logOpen(sessionId, turnId));
}

/** Set log or work line expansion for buttons and AI screen commands across all panes showing this turn. */
export function setLogOpen(sessionId: string, turnId: string, next: boolean, work?: { paneId: string; group: HTMLElement; opener: HTMLElement }) {
  if (work) {
    // Distinguish opening row details from opening the work log even within one pane.
    const showLog = next && work.opener.classList.contains('work-line');
    if (logOpen(sessionId, turnId, work.paneId) !== showLog) openState(`${work.paneId}:${sessionId}:${turnId}`).notes = showLog;
    paintWorkGroup(work.group, next, work.opener);
    return;
  }
  const state = openState(`${sessionId}:${turnId}`);
  state.notes = next;
  // Sync all panes showing this turn using attribute selectors to avoid scanning and comparing the entire document.
  const same = `[data-session-id="${CSS.escape(sessionId)}"][data-turn-id="${CSS.escape(turnId)}"]`;
  const wrappers = Array.from(document.querySelectorAll<HTMLElement>(`.tool-log-wrapper${same}`));
  // Finish class writes before reading scrollHeight to avoid forced layouts from interleaved reads and writes.
  for (const wrapper of wrappers) wrapper.classList.toggle('notes-open', next);
  document.querySelectorAll<HTMLButtonElement>(`[data-log-toggle]${same}`).forEach(item => paintToggle(item, next));
  if (!next) return;
  for (const wrapper of wrappers) loadViewedImagesIn(wrapper);
  for (const wrapper of wrappers) {
    if (wrapper.classList.contains('finished')) continue;
    const log = wrapper.querySelector<HTMLElement>('.tool-log');
    if (!log) continue;
    state.stick = true;
    log.scrollTop = log.scrollHeight;
  }
}

/** Sync the work-line.ts expansion indicator. */
function paintWorkGroup(group: HTMLElement, open: boolean, opener: HTMLElement) {
  group.classList.toggle('is-open', open);
  const line = group.querySelector<HTMLButtonElement>(':scope > .work-line-row > button.work-line');
  const body = group.querySelector<HTMLElement>('.work-detail');
  if (line && body) {
    syncChatFold(line, open);
    syncChatFold(opener, open);
    const showLog = open && !body.querySelector('.progress-log[hidden]');
    body.querySelectorAll('.progress-log .tool-log-wrapper').forEach(wrapper => wrapper.classList.toggle('notes-open', showLog));
    if (showLog) loadViewedImagesIn(body);
  }
}

/** Sync button text and aria-expanded with expansion state. Read count from data-count. */
function paintToggle(item: HTMLButtonElement, open: boolean) {
  const text = logText(open, Number(item.dataset.count));
  if (item.textContent !== text) item.textContent = text;
  const wrapper = document.getElementById(item.getAttribute('aria-controls') ?? '');
  const log = item.classList.contains('rc-log-toggle') ? wrapper?.firstElementChild : undefined;
  syncChatFold(item, open, log instanceof HTMLElement ? log : undefined, wrapper ?? item);
}

/** syncLogToggle fills the button. The bottom progress line creates it once and updates only text and ARIA. */
export function createLogToggle(extraClass = ''): HTMLButtonElement {
  const button = node('button', `tl-toggle${extraClass ? ` ${extraClass}` : ''}`);
  button.type = 'button';
  button.dataset.logToggle = 'true';
  button.addEventListener('click', () => toggleLog(button));
  return button;
}

/** Result card or footer toggle. Return null without content. */
export function logButton(paneId: string, session: Session, turn: Turn, extraClass = ''): HTMLButtonElement | null {
  if (!hasLogContent(turn)) return null;
  const button = createLogToggle(extraClass);
  syncLogToggle(button, paneId, session, turn);
  return button;
}

/**
 * Finished turn footer for absent or headerless result cards includes status icon, text, elapsed time and log toggle.
 * Successful turns (tone ok) show only elapsed time and the toggle without status icon or text.
 * Use finishedState text, icon and color otherwise. Omit time for unknown results and unsent turns.
 */
export function tailLine(paneId: string, session: Session, turn: Turn, keepElapsed = false): HTMLElement | null {
  const outcome = finishedState(turn);
  if (!outcome) return null;
  // Skip the footer for successful turns without log content or a card since time and usage already appear.
  // Headerless cards (keepElapsed) retain footer time even without a log.
  if (outcome.tone === 'ok' && !hasLogContent(turn) && !(keepElapsed && finishedElapsed(turn))) return null;
  const line = node('div', `tl-tail tone-${outcome.tone}`);
  const elapsed = finishedElapsed(turn);
  if (outcome.tone === 'ok') {
    // Successful turns show only elapsed time and the log toggle without an icon or completion label.
    line.append(outcomeMark('ok'));
    if (elapsed) line.append(node('span', 'tl-tail-label', elapsed));
  } else {
    const iconName = outcome.tone === 'warn' ? 'warning' : outcome.tone === 'error' ? 'x-circle' : 'stop';
    line.insertAdjacentHTML('beforeend', `<span class="tl-tail-icon" aria-hidden="true">${icon(iconName, 14)}</span>`);
    line.append(node('span', 'tl-tail-label', `${outcome.label}${elapsed ? ` · ${elapsed}` : ''}`));
  }
  const button = logButton(paneId, session, turn);
  if (button) line.append(button);
  return line;
}

/**
 * One log after each reply, collapsed by default. Omit empty logs on older turns.
 * Remember log and row expansion and internal scroll position for restoration after rendering (followActivityLogs).
 */
export function activityLog(paneId: string, session: Session, turn: Turn, listed?: (path: string) => boolean): HTMLElement | null {
  if (!hasLogContent(turn)) return null;
  const list = turn.activity ?? [];
  const key = `${session.id}:${turn.id}`;
  const state = opened.get(key);
  const finished = !active(turn.status);
  const outcomeState = finished ? finishedState(turn) : undefined;
  // Mirror the bottom progress line's waiting state on the log while approval is pending.
  const waiting = !finished && (turn.approvals ?? []).some(approval => approval.status === 'pending');

  const wrapper = node('div', `tool-log-wrapper${finished ? ` finished tone-${outcomeState?.tone ?? 'ok'}` : ''}${waiting ? ' needs-you' : ''}${logOpen(session.id, turn.id) ? ' notes-open' : ''}`);
  wrapper.id = logElementId(paneId, turn.id);
  wrapper.dataset.sessionId = session.id;
  wrapper.dataset.turnId = turn.id;

  const log = node('div', 'tool-log');
  log.addEventListener('scroll', () => {
    const own = openState(key);
    own.scroll = log.scrollTop;
    own.stick = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  });
  if (turn.rules) log.append(rulesRow(session, turn));
  // Include final narration in the log for turns following the convention since marked lines were removed from the reply.
  const narration = narrationOn(turn);
  const tailId = narration ? undefined : replyTailNoteId(turn);
  const previews = viewedRowIds(list);
  const places = nativePlaces(list, turn.nativeAgents ?? []);
  const loose = [...places.loose];
  // Collapse tool rows and delegation cards by category (reads, changes, commands) below headers. Keep narration and other rows above in chronological order.
  const pendingIds = new Set<string>();
  for (const approval of turn.approvals ?? []) if (approval.status === 'pending' && approval.itemId) pendingIds.add(approval.itemId);
  const files = new Map<string, FileRow>();
  let fileApproval = (turn.approvals ?? []).some(approval => approval.status === 'pending' && approval.kind === 'file-change' && !approval.itemId);
  const buckets: KindBuckets = new Map();
  const flushLoose = (before?: Activity) => {
    // Insert unmatched cards by start time before the first later row or at the end.
    while (loose.length && (!before || Date.parse(loose[0].startedAt) < Date.parse(before.startedAt))) {
      { const agent = loose.shift()!; addToKind(buckets, 'delegate', nativeAgentCard(session, turn, agent), agentMark(agent)); }
    }
  };
  for (const entry of list) {
    flushLoose(entry);
    if (hiddenEntry(turn, entry)) {
      // Even hidden rows anchor cards.
      for (const agent of places.after.get(entry.id) ?? []) addToKind(buckets, 'delegate', nativeAgentCard(session, turn, agent), agentMark(agent));
      continue;
    }
    const attached = places.after.get(entry.id) ?? [];
    // Replace redundant start notices with their cards.
    if (!(attached.length && entry.id.endsWith(':started'))) {
      if (entry.kind === 'note') log.append(noteRow(entry, entry.id === tailId, narration));
      else if (TOOL_KINDS.has(entry.kind)) {
        const outcome = activityOutcome(entry);
        const mark = pendingIds.has(entry.id) ? 'waiting' : outcome === 'running' ? (finished ? 'ok' : 'running') : outcome === 'ok' || outcome === 'no-result' ? 'ok' : 'failed';
        if (entry.kind === 'file-change') {
          // Skip only files covered by listed. Keep unknown paths and unlisted files, including denials and failures.
          const path = activityFilePath(entry);
          if (!(path && listed?.(path)) && !collectFileRows(files, entry, mark)) addToKind(buckets, 'changed', toolRow(session.id, turn, entry, finished, state, key), mark);
          if (mark === 'waiting') fileApproval = true;
        } else addToKind(buckets, kindGroupOf(entry), toolRow(session.id, turn, entry, finished, state, key, previews.has(entry.id)), mark);
      } else log.append(progressRow(entry, finished, state, key));
    }
    for (const agent of attached) addToKind(buckets, 'delegate', nativeAgentCard(session, turn, agent), agentMark(agent));
  }
  flushLoose();
  for (const file of files.values()) {
    addToKind(buckets, 'changed', toolRow(session.id, turn, file.last, finished, state, key, false, file), file.mark);
  }
  // Store only categories differing from default expansion in OpenState.groups across renders.
  log.append(...kindSections(buckets, fileApproval, state?.groups ?? new Set(), (id, open) => { const own = openState(key); own.groups.delete(`${id}:open`); own.groups.delete(`${id}:shut`); own.groups.add(`${id}:${open ? 'open' : 'shut'}`); }));
  if (turn.activityDropped) {
    log.append(progressRow({ id: 'dropped', kind: 'notice', status: 'completed', startedAt: turn.createdAt,
      title: t('workGit.act.dropped', { n: turn.activityDropped }) }, finished, state, key));
  }
  const unlisted = unlistedAutoRow(session, turn);
  if (unlisted) log.append(unlisted);
  paintCollected(log, turn);
  wrapper.append(log);
  return wrapper;
}

/** Redraw only the final narration section from current replyProgress on initial render and in-place bubble updates. */
export function paintCollected(log: HTMLElement, turn: Turn) {
  log.querySelectorAll('.tl-collected-head, .tl-collected').forEach(item => item.remove());
  const collected = replyProgressOf(turn);
  if (!collected.length) return;
  log.append(node('div', 'tl-collected-head', t('workGit.act.collected')));
  for (const text of collected) {
    const row = node('div', 'tl-note tl-collected');
    const body = node('div', 'tl-narration');
    body.innerHTML = renderMarkdown(text);
    row.append(body);
    log.append(row);
  }
}

/**
 * Restore expanded log scrolling after rendering. Follow the newest live entry at the bottom.
 * Restore the reading position in completed logs even when redrawn at completion.
 */
export function followActivityLogs(container: HTMLElement) {
  // Bubble keys omit expansion so cached nodes may retain stale state after another pane toggles. Sync with remembered state.
  container.querySelectorAll<HTMLElement>('.tool-log-wrapper').forEach(wrapper => {
    if (wrapper.closest('.progress-log')) return;
    const open = logOpen(wrapper.dataset.sessionId ?? '', wrapper.dataset.turnId ?? '');
    if (wrapper.classList.contains('notes-open') !== open) wrapper.classList.toggle('notes-open', open);
  });
  container.querySelectorAll<HTMLButtonElement>('[data-log-toggle]').forEach(item => {
    paintToggle(item, logOpen(item.dataset.sessionId ?? '', item.dataset.turnId ?? ''));
  });
  const paneId = container.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
  if (paneId) container.querySelectorAll<HTMLElement>('.work-group').forEach(group => {
    const open = logOpen(group.dataset.sessionId ?? '', group.dataset.turnId ?? '', paneId);
    if (group.classList.contains('is-open') === open || group.querySelector('.progress-log[hidden]')) return;
    const line = group.querySelector<HTMLElement>('.work-line');
    if (line) paintWorkGroup(group, open, line);
  });
  container.querySelectorAll<HTMLElement>('.tool-log-wrapper.notes-open').forEach(wrapper => {
    // Fetch previews for logs opened here via a remembered user toggle in another pane too.
    // Skip automatic detailed expansion to avoid request bursts in long logs. toggleLog fetches on manual expansion.
    if (opened.get(`${wrapper.dataset.sessionId}:${wrapper.dataset.turnId}`)?.notes === true) loadViewedImagesIn(wrapper);
    const log = wrapper.querySelector<HTMLElement>('.tool-log');
    if (!log) return;
    const own = opened.get(`${wrapper.dataset.sessionId}:${wrapper.dataset.turnId}`);
    // Follow live logs unless the user scrolled up (stick false), in which case restore their reading position.
    if (!wrapper.classList.contains('finished') && own?.stick !== false) { log.scrollTop = log.scrollHeight; return; }
    const saved = own?.scroll;
    if (saved !== undefined && log.scrollTop !== saved) log.scrollTop = saved;
  });
}

/** Sync log expansion across existing conversation panes on detail level changes without recreating elements. */
export function repaintActivityLogs(): void {
  document.querySelectorAll<HTMLElement>('.messages').forEach(followActivityLogs);
}
