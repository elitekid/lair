// Expose Chrome extension tabs to AI browser tools. Other browser_* tools accept 'chrome:<browserId>:<tabId>' directly.
// Translate calls into bridge commands. Only bridgePageAccess in page-access.ts decides access.
// Desktop startup supplies just the connection list and request function via setChromeBridge.
import { createHash, randomUUID } from 'node:crypto';
import { nativeImage, screen, BrowserWindow } from 'electron';
import { engineText } from '../../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../../shared/engine-text-browser-results';
import { SERVICE_ENGINE_TEXT } from '../../../shared/engine-text-service';
import type { ChromeActivity } from '../../../shared/browser-chrome';
import type { BrowserHumanNote } from '../../../shared/browser-wait';
import type { BrowserCall, BrowserResult, BrowserForget, PageAccess } from '../../../shared/preview-agent';
import { redactAgentText, redactAgentTitle, redactAgentUrl, redactText, redactUrl } from '../net-redact';
import { withinPath } from '../../../backend/path-compare';
import { createNavGuard, originOf } from '../nav-guard';
import { isLocalUrl, normalizeAddress } from '../address';
import { tabUsable } from '../closed-tabs';
import { parseKey } from '../keys';
import { stepOpLabel } from '../step-op-label';
import { uploadCopies } from '../upload-copies';
import { isBlankAddress, openedPendingText } from '../open-text';
import { dialogSignature, judgeDialog, buildRisk, classifyWords, createRiskTokens, grantsCover, judgeFacts, judgePress, normalizeAction, pressKind, readFacts, riskFocusExpression, riskPointExpression, targetSignature } from '../action-risk';
import { bridgePageAccess, type BridgePageSignals } from '../page-access';
import { markdownScript, mdCopyFits, mdPage, parseMarkdownRead, settleMarkdownUrls, type MdCopy } from '../read-markdown';
import { READ_OUTPUT_BYTES, SHOT_BYTES, SHOT_LONG_SIDE, SHOT_THUMB_SIDE } from '../read-limits';
import type { BridgeConnectionInfo } from './server';
import type { BoardShotSink } from '../../preview-browser';
import { encodePng } from '../../board-png';
import { chromeFillLogin, chromeLogins, expectFieldOf } from './login';
import { chromeBrowserPrefix, chromeTabId, isChromeTabId, parseChromeTabId } from './tab-id';
import { setChromeSeenProbe } from './seen-here';

export { chromeTabId, isChromeTabId, parseChromeTabId };

export interface ChromeBridge {
  connections(): BridgeConnectionInfo[];
  request(browserId: string, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  /** Fire-and-forget input.* notification. AI and manual drags use the same path. */
  notify(browserId: string, method: string, params: Record<string, unknown>): void;
}

export interface TabInfo {
  openerTabId?: number;
  conversation?: string;
  transferred?: boolean;
  dialog?: { type: string; message: string; defaultPrompt?: string };
  downloads?: { name: string; state: string }[];
  tabId: number; windowId: number; url: string; title: string; active: boolean; attached: boolean; lairOwned: boolean; status: string }
interface ReadElement { ref: string; role: string; name: string; value?: string; checked?: boolean; disabled?: boolean; href?: string; type?: string; autocomplete?: string; multiple?: boolean; draggable?: boolean; hidden?: boolean; box?: { x: number; y: number; w: number; h: number } }
interface PageRead { url: string; title: string; text: string; truncated: boolean; elements: ReadElement[]; signals?: BridgePageSignals; documentId?: string }

/** Page scroll distance in CSS pixels. Lair sets it so the extension need not know the viewport. */
const PAGE_SCROLL = 700;

let bridge: ChromeBridge | null = null;
/** Prefer the browser last used by a person or AI when opening a tab without an explicit connection. */
let lastUsedBrowserId: string | null = null;
export function chromeBrowserUsed(browserId: string): void { lastUsedBrowserId = browserId; }
/** Last capture URL, CSS viewport and image size for coordinate clicks. Clear on tab close. */
interface ShotBase { url: string; viewW: number; viewH: number; imageW: number; imageH: number; documentId?: string }
const shotScale = new Map<string, Map<string, ShotBase>>();
/** Measure the URL and CSS viewport with the same expression at capture and just before clicking. */
const VIEW_EXPRESSION = '({ url: location.href, w: innerWidth, h: innerHeight })';
/** Abort controllers for pending Chrome calls. Stop all when the runner exits. */
const running = new Set<AbortController>();
const owners = new Map<string, Pick<BrowserCall, 'sessionId' | 'projectKey' | 'folder'> & { transferred?: boolean }>();
/** Conversations can share an attached tab. Check by tab ID to prevent overlap between manual control and AI calls. */
const handoffs = new Map<string, Pick<BrowserCall, 'sessionId' | 'projectKey' | 'folder' | 'generation' | 'attemptId' | 'callId'> & { reason?: string }>();

export function chromeHandoff(id: string) {
  const handoff = handoffs.get(id);
  if (handoff?.reason !== undefined) return { callId: handoff.callId, reason: handoff.reason };
}

export function returnChromeHandoff(id: string, callId: string): void {
  const handoff = handoffs.get(id);
  if (handoff?.reason === undefined || handoff.callId !== callId) return;
  handoffs.delete(id);
  humanNote?.({ kind: 'browser-human-end', sessionId: handoff.sessionId, tabId: id, why: 'returned' });
  onVerdict?.();
}
const tabCalls = new Map<string, number>();
const transferring = new Set<string>();

/** Block actions from the previous conversation during transfer to the selected conversation. */
export function beginChromeTransfer(id: string): (() => void) | undefined {
  if (tabCalls.has(id) || handoffs.has(id) || transferring.has(id)) return;
  transferring.add(id);
  return () => transferring.delete(id);
}
let humanNote: ((note: BrowserHumanNote) => void) | undefined;

export function setChromeHumanNote(send: (note: BrowserHumanNote) => void): void {
  humanNote = send;
}
/** Last AI documentId per tab from page.read or page.navigate. The extension checks it before acting on refs. */
const documents = new Map<string, string>();
/** Cache the last AI read per tab if scoped by selector. The extension reassigns refs on each read, restarting at e1 for full reads.
 * Use the cached result for internal reads to avoid redirecting scoped refs to different elements. */
const scopedReads = new Map<string, { read: Pick<PageRead, 'url' | 'documentId' | 'elements'>; changes: number }>();
/** Actions that preserve scoped checks, boxes and names. Increment changes for every other action, including waits and handoffs. */
const SCOPED_KEEPS: ReadonlySet<string> = new Set(['console', 'read', 'screenshot', 'board-shot', 'logins']);
/** Last reader per tab. The extension shares one ref table per tab, so another conversation's read can redirect refs. */
const readers = new Map<string, Pick<BrowserCall, 'sessionId' | 'projectKey' | 'folder'>>();
/** Count sent and pending page.read calls per tab. Block refs just before sending if another read may have renumbered them. */
const readCounts = new Map<string, number>();
const readsInFlight = new Map<string, number>();
/** Tabs collecting console output and lines left from initial collection or beyond the tool output limit. */
const markdownCopies = new Map<string, MdCopy & { url: string }>();
const consoleRest = new Map<string, { sessionId: string; origin: string; lines: string[]; initial?: boolean }>();
/** Send this impossible document ID after a mismatch until the next read so the extension keeps returning document_changed. */
const STALE_DOCUMENT = 'lair-stale-document';
/** Definite pre-upload rejections. Keep copies on timeouts, disconnects and internal errors because upload may have succeeded. */
const UPLOAD_NOT_APPLIED: ReadonlySet<string> = new Set(['document_changed', 'bad_params', 'ref_not_found', 'unknown_method', 'busy', 'no_tab']);
/** Last browser session per browserId (hello sessionId) and whether ownership is on hold after disconnect. */
interface RemovedScope { sessions: Set<string>; projects: Set<string> }
const sessions = new Map<string, { sessionId?: string; parked: boolean; removed?: RemovedScope }>();
const tokens = createRiskTokens({ now: Date.now, newToken: randomUUID });
const isWebUrl = (url: string) => /^https?:\/\//i.test(url);
const { callAllows } = createNavGuard({ isWebUrl, isLocalUrl, hasLiveAttempt: () => false, fileInside: () => false });

/** Bind the original project to the conversation identifier echoed by the extension without sending folder paths. */
function projectHash(key: string): string { return createHash('sha256').update(key).digest('base64url'); }

export function chromeConversation(owner: Pick<BrowserCall, 'sessionId' | 'projectKey'>): string {
  return owner.sessionId + '.' + projectHash(owner.projectKey);
}

/** Also match early preview tabs that stored only the conversation ID. */
export function chromeOwnerSession(conversation: string): string {
  return conversation.replace(/\.[A-Za-z0-9_-]{43}$/, '');
}

function usable(call: BrowserCall, browserId: string, tab: TabInfo): boolean {
  const id = chromeTabId(browserId, tab.tabId);
  if (transferring.has(id)) return false;
  if (tab.conversation) {
    if (chromeOwnerSession(tab.conversation) !== call.sessionId) return false;
    if (tab.transferred && !tab.attached) return false;
    const previous = owners.get(id);
    // Tabs transferred before the first prompt belong to the root preceding automatic conversation folder creation.
    // Inherit them only in the first backend-confirmed folder, never on arbitrary folder moves.
    const root = tab.transferred && call.chatFolderRoot;
    if ((tab.lairOwned || tab.transferred) && (!previous || (root && previous.projectKey === root && previous.sessionId === call.sessionId))) {
      if (tab.conversation !== call.sessionId && tab.conversation !== chromeConversation(call)
        && (!root || tab.conversation !== chromeConversation({ sessionId: call.sessionId, projectKey: root }))) return false;
      owners.set(id, { sessionId: call.sessionId, projectKey: call.projectKey, folder: call.folder, transferred: tab.transferred });
    }
  }
  const owner = owners.get(id);
  if (owner || tab.lairOwned || tab.transferred) return !!owner && (owner.transferred ? !!tab.transferred && tab.attached : tab.lairOwned) && tabUsable(call, {
    closed: false, info: { projectKey: owner.projectKey, ownerSessionId: owner.sessionId },
  });
  return tab.attached;
}

/**
 * Before using a connection, restore held ownership for the same sessionId. Discard it after browser or extension restarts because tab IDs can be reused.
 * An extension restart preserves tabs and form files. Release copies only for tabs missing from the next complete list.
 */
export function settleChromeConnection(connection: BridgeConnectionInfo): void {
  const seen = sessions.get(connection.browserId);
  if (seen && !seen.parked && seen.sessionId === connection.sessionId) return;
  if (seen?.parked && (!seen.sessionId || seen.sessionId !== connection.sessionId)) dropBrowser(connection.browserId);
  sessions.set(connection.browserId, { sessionId: connection.sessionId, parked: false });
  if (bridge && seen?.removed && seen.sessionId === connection.sessionId) {
    cleanAssignedTabs(bridge, connection, seen.removed);
  }
}

export function rememberTransferredTab(
  connection: BridgeConnectionInfo, id: string, owner: Pick<BrowserCall, 'sessionId' | 'projectKey' | 'folder'>, transferred: boolean,
): void {
  settleChromeConnection(connection);
  forgetChromeTab(id);
  owners.set(id, { ...owner, transferred });
  chromeBrowserUsed(connection.browserId);
}

export function hasChromeHandoffs(browserId: string): boolean {
  const prefix = chromeBrowserPrefix(browserId);
  for (const id of handoffs.keys()) if (id.startsWith(prefix)) return true;
  return false;
}

export function chromeTabListMark(connection: BridgeConnectionInfo) {
  settleChromeConnection(connection);
  const prefix = chromeBrowserPrefix(connection.browserId);
  return { uploads: uploadCopies.mark(), handoffs: handoffs.size ? [...handoffs].filter(([id]) => id.startsWith(prefix)) : null };
}

/** Release copies and manual control for missing tabs. Preserve handoffs started while waiting for the full list. */
export function keepListedChromeTabs(browserId: string, tabs: readonly { tabId: number }[], mark: ReturnType<typeof chromeTabListMark>): void {
  let live: string[] | undefined;
  const liveIds = () => (live ??= tabs.map(tab => chromeTabId(browserId, tab.tabId)));
  uploadCopies.keepOnly(chromeBrowserPrefix(browserId), liveIds, mark.uploads);
  if (!mark.handoffs?.length) return;
  const listed = new Set(liveIds());
  for (const [id, handoff] of mark.handoffs) {
    if (handoffs.get(id) === handoff && !listed.has(id)) forgetChromeTab(id);
  }
}

function destination(call: BrowserCall, input: string): string | BrowserResult {
  const base = { kind: 'browser-result' as const, callId: call.callId };
  let url: string;
  try { url = normalizeAddress(input); } catch {
    return { ...base, outcome: 'refused', text: engineText(RT.badAddress, call.language)(redactAgentUrl(input)) };
  }
  if (callAllows(call, url)) return url;
  const origin = originOf(url);
  return { ...base, outcome: 'needs-origin', origin, url, text: engineText(RT.needsOrigin, call.language)(origin) };
}

/** Last AI access decision and URL per Chrome tab for block and login cards. Clear on URL change or close. */
const verdicts = new Map<string, { access: PageAccess; url: string }>();
let onVerdict: (() => void) | null = null;
/** Notify the desktop bridge of decision changes for UI updates. Set to null when the bridge closes. */
export function setChromeVerdictListener(listener: (() => void) | null): void { onVerdict = listener; }

/** Conversation, sequence and destination for showing a new AI tab in a pane. Clear when closed or forgotten. */
const agentMarks = new Map<string, { sessionId: string; seq: number; remote: boolean }>();
let agentSeq = 0;
// The acting conversation may differ from the opener. Prefer the most recently started concurrent call.
const activities = new Map<string, ChromeActivity[]>();
export const chromeActivity = (id: string): ChromeActivity | undefined => activities.get(id)?.at(-1);
export const chromeAgentMark = (id: string): { sessionId: string; seq: number; remote: boolean } | undefined => agentMarks.get(id);

function startActivity(id: string, call: Pick<BrowserCall, 'sessionId' | 'turnId' | 'action'>): ChromeActivity {
  const list = activities.get(id) ?? [];
  const prev = list.find(item => item.sessionId === call.sessionId && item.turnId === call.turnId);
  const activity: ChromeActivity = {
    sessionId: call.sessionId, turnId: call.turnId, op: call.action.op,
    step: (prev?.step ?? 0) + 1, start: prev?.start ?? Date.now(), phase: 'running',
  };
  // Keep steps moving forward when overlapping calls in one request reveal an earlier call again.
  for (const item of list) {
    if (item.sessionId === call.sessionId && item.turnId === call.turnId) item.step = activity.step;
  }
  if (list[0]?.phase !== 'running') list.length = 0;
  list.push(activity);
  activities.set(id, list);
  door?.activityChanged(id);
  return activity;
}

function endActivity(id: string, activity: ChromeActivity, done: boolean): void {
  const list = activities.get(id);
  if (!list) return;
  const index = list.indexOf(activity);
  if (index < 0) return;
  const shown = index === list.length - 1;
  if (list.length > 1) list.splice(index, 1);
  else activity.phase = done ? 'done' : 'stopped';
  if (shown) door?.activityChanged(id);
}

/** Desktop UI hooks for local and remote visibility, frozen view recovery and extension updates. Null on close. */
interface DoorProbe { activityChanged(id: string): void; viewers(id?: string): { local: boolean; remote: boolean }; revive(id: string): void; updateNeeded(): string | null }
let door: DoorProbe | null = null;
export function setChromeDoorProbe(probe: DoorProbe | null): void {
  door = probe;
  setChromeSeenProbe(probe ? () => probe.viewers().local : null);
}
/** Board sink for browser_screenshot boardId, shared with Lair tabs via browserRoutes in main-window.ts. */
let boardSink: BoardShotSink | null = null;
export function setChromeBoardSink(sink: BoardShotSink | null): void { boardSink = sink; }
/** Longest source edge for board images (page.screenshot maxWidth). Preserve screen resolution as for Lair tabs. */
const BOARD_SHOT_SIDE = 4096;
/** Show the same extension update notice as the UI when a version mismatch leaves no connection. */
function updateLine(lang: BrowserCall['language']): string {
  const version = door?.updateNeeded();
  return version ? engineText(RT.chromeUpdateNeeded, lang)(version) : '';
}
/** Timeout and polling interval for showing a newly opened tab in a pane. */
const SHOW_WAIT_MS = 2500;
const POLL_MS = 150;
/** Wake immediately on abort and release both timer and abort listener on wake. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const wake = (): void => { clearTimeout(timer); signal.removeEventListener('abort', wake); resolve(); };
    const timer = setTimeout(wake, ms);
    signal.addEventListener('abort', wake, { once: true });
  });
}
/** Wait briefly for the UI to display the tab and report its location as for Lair tabs. */
async function shownLine(id: string, call: BrowserCall, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + SHOW_WAIT_MS;
  for (;;) {
    const seen = door?.viewers(id);
    if (seen?.local) return engineText(RT.panelShown, call.language);
    if (seen?.remote) return engineText(RT.remoteShown, call.language);
    if (!door || signal.aborted || Date.now() >= deadline) return engineText(RT.chromePanelHidden, call.language);
    await pause(POLL_MS, signal);
  }
}
export const chromeVerdict = (id: string): PageAccess | undefined => verdicts.get(id)?.access;
const bareUrl = (url: string): string => url.split('#')[0]!;
/** Update the decision only on a successful signal read. Keep the previous decision on failure. */
function rememberVerdict(id: string, signals: BridgePageSignals | undefined, access: PageAccess | undefined): void {
  if (!signals) return;
  const before = verdicts.get(id)?.access;
  if (access) verdicts.set(id, { access, url: bareUrl(signals.finalUrl || signals.url || '') });
  else verdicts.delete(id);
  if (before !== access) onVerdict?.();
}
/** Clear stale cards when the URL changes after a decision, e.g. after manual login. */
export function chromeTabMoved(id: string, url: unknown): void {
  if (typeof url === 'string' && markdownCopies.get(id)?.url !== url) markdownCopies.delete(id);
  const verdict = verdicts.get(id);
  if (!verdict || typeof url !== 'string' || bareUrl(url) === verdict.url) return;
  verdicts.delete(id);
  onVerdict?.();
}

export function setChromeBridge(next: ChromeBridge | null): void {
  if (bridge !== next) {
    shotScale.clear();
    owners.clear();
    agentMarks.clear();
    activities.clear();
    documents.clear();
    // Reject scoped refs as stale until reread so an internal full read on the new connection cannot renumber them.
    for (const id of scopedReads.keys()) documents.set(id, STALE_DOCUMENT);
    scopedReads.clear();
    readers.clear();
    readCounts.clear();
    markdownCopies.clear();
    consoleRest.clear();
    sessions.clear();
    handoffs.clear();
    verdicts.clear();
    tokens.clear(() => true);
    lastUsedBrowserId = null;
  }
  bridge = next;
}
/** Register a Chrome call's abort controller. Invoke the returned function when the call ends. */
export function trackChromeCall(controller: AbortController): () => void {
  running.add(controller);
  return () => { running.delete(controller); };
}
/** Stop all pending Chrome calls when the runner exits. */
export function abortChromeCalls(): void {
  for (const controller of running) controller.abort();
}
/** Even an identical subsequent dialog needs its own approval. */
export function chromeDialogOpened(id: string): void {
  tokens.clear(record => record.tabId === id);
}

/** Record manual disconnects via the debugging banner, extension popup or Lair. Report the reason to AI callers until close or reattachment. */
const canceledTabs = new Set<string>();
const CANCELED_TABS_MAX = 64;
export function chromeTabCanceled(id: string): void {
  canceledTabs.delete(id);
  canceledTabs.add(id);
  if (canceledTabs.size > CANCELED_TABS_MAX) canceledTabs.delete(canceledTabs.values().next().value!);
}

export function chromeTabDetached(id: string, reason?: unknown): void {
  markdownCopies.delete(id);
  consoleRest.delete(id);
  if (owners.get(id)?.transferred) forgetChromeTab(id);
  if (reason === 'canceled_by_user') chromeTabCanceled(id);
}

export function forgetChromeTab(id: string): void {
  canceledTabs.delete(id);
  const handoff = handoffs.get(id);
  if (handoff && handoffs.delete(id)) humanNote?.({ kind: 'browser-human-end', tabId: id, sessionId: handoff.sessionId, why: 'closed' });
  shotScale.delete(id);
  owners.delete(id);
  agentMarks.delete(id);
  activities.delete(id);
  documents.delete(id);
  scopedReads.delete(id);
  readers.delete(id);
  readCounts.delete(id);
  markdownCopies.delete(id);
  consoleRest.delete(id);
  if (verdicts.delete(id)) onVerdict?.();
  tokens.clear(record => record.tabId === id);
}

function dropBrowser(browserId: string): void {
  for (const id of [...owners.keys(), ...agentMarks.keys(), ...activities.keys(), ...shotScale.keys(), ...verdicts.keys(), ...documents.keys(), ...scopedReads.keys(), ...readers.keys(), ...readCounts.keys(), ...handoffs.keys(), ...consoleRest.keys(), ...markdownCopies.keys(), ...canceledTabs]) {
    if (parseChromeTabId(id)?.browserId === browserId) forgetChromeTab(id);
  }
  tokens.clear(record => parseChromeTabId(record.tabId)?.browserId === browserId);
}

/** On disconnect, retain only owners for settle on reconnect. Drop capture scales, decisions, document markers and risk approvals immediately. */
export function forgetChromeBrowser(browserId: string): void {
  const seen = sessions.get(browserId);
  if (!seen?.sessionId) { dropBrowser(browserId); sessions.delete(browserId); return; }
  for (const id of [...activities.keys(), ...shotScale.keys(), ...verdicts.keys(), ...documents.keys(), ...scopedReads.keys(), ...consoleRest.keys(), ...markdownCopies.keys()]) {
    if (parseChromeTabId(id)?.browserId !== browserId) continue;
    activities.delete(id);
    shotScale.delete(id);
    // Keep scoped refs stale across reconnect until reread to prevent internal full reads from renumbering them from e1.
    if (scopedReads.delete(id)) documents.set(id, STALE_DOCUMENT);
    else documents.delete(id);
    markdownCopies.delete(id);
    consoleRest.delete(id);
    if (verdicts.delete(id)) onVerdict?.();
  }
  tokens.clear(record => parseChromeTabId(record.tabId)?.browserId === browserId);
  seen.parked = true;
}

export function forgottenChromeScope(message: BrowserForget, owner: Pick<BrowserCall, 'sessionId' | 'projectKey' | 'folder'>): boolean {
  return message.sessionIds.includes(owner.sessionId) || message.projectKeys.includes(owner.projectKey) || message.folders.some(folder => withinPath(folder, owner.folder));
}

/** After restart, use the extension's conversation and project to find unread tabs and their children. */
function cleanAssignedTabs(current: ChromeBridge, connection: BridgeConnectionInfo, scope: RemovedScope, removed?: Set<string>): void {
  const { browserId } = connection;
  void current.request(browserId, 'tabs.list', {}, 3000).then(result => {
    if (bridge !== current || !current.connections().includes(connection)) return;
    for (const tab of (result as { tabs?: TabInfo[] }).tabs ?? []) {
      if (!tab.conversation || (!tab.lairOwned && !tab.transferred)) continue;
      const session = chromeOwnerSession(tab.conversation);
      if (!scope.sessions.has(session) && !scope.projects.has(tab.conversation.slice(session.length + 1))) continue;
      const id = chromeTabId(browserId, tab.tabId);
      if (removed?.has(id) || transferring.has(id)) continue;
      const owner = owners.get(id);
      if (owner && owner.sessionId !== session) continue;
      forgetChromeTab(id);
      void current.request(browserId, tab.transferred ? 'tab.detach' : 'tabs.close', { tabId: tab.tabId }).catch(() => undefined);
    }
  }).catch(() => undefined);
}

export function forgetChromeSessions(message: BrowserForget): void {
  const current = bridge;
  const connections = current?.connections() ?? [];
  for (const connection of connections) settleChromeConnection(connection);
  const scope = { sessions: new Set(message.sessionIds), projects: new Set(message.projectKeys.map(projectHash)) };
  const removed = new Set<string>();
  for (const [id, handoff] of handoffs) {
    if (forgottenChromeScope(message, handoff) && handoffs.delete(id)) onVerdict?.();
  }
  for (const [id, owner] of owners) {
    if (!forgottenChromeScope(message, owner)) continue;
    const where = parseChromeTabId(id);
    removed.add(id);
    forgetChromeTab(id);
    if (!where) continue;
    const seen = sessions.get(where.browserId);
    if (seen?.parked) {
      // Confirm conversation assignment in the same browser session before closing by tab ID.
      (seen.removed ??= { sessions: new Set(), projects: new Set() }).sessions.add(owner.sessionId);
    } else void current?.request(where.browserId, owner.transferred ? 'tab.detach' : 'tabs.close', { tabId: where.tabId }).catch(() => undefined);
  }
  for (const scales of shotScale.values()) for (const session of scope.sessions) scales.delete(session);
  for (const [id, copy] of markdownCopies) if (scope.sessions.has(copy.sessionId)) markdownCopies.delete(id);
  for (const [id, rest] of consoleRest) if (scope.sessions.has(rest.sessionId)) consoleRest.delete(id);
  // Drop deleted conversations' scoped page text. Keep reader markers and invalidate surviving refs until reread to prevent mismatches.
  for (const [id, reader] of readers) if (forgottenChromeScope(message, reader) && scopedReads.delete(id)) documents.set(id, STALE_DOCUMENT);
  if (!current || (!scope.sessions.size && !scope.projects.size)) return;
  for (const seen of sessions.values()) {
    if (!seen.parked) continue;
    const pending = seen.removed ??= { sessions: new Set(), projects: new Set() };
    for (const session of scope.sessions) pending.sessions.add(session);
    for (const project of scope.projects) pending.projects.add(project);
  }
  for (const connection of connections) cleanAssignedTabs(current, connection, scope, removed);
}

const WAIT_POLL_MS = 250;
/** Split AI drags into manual-style movements over about 0.3 seconds so page drag handlers can follow. */
const DRAG_STEPS = 10;
const DRAG_STEP_MS = 30;
/** Wait condition with JSON-only substitutions. Visible elements must have size and be unhidden. */
function waitExpression(selector: string | undefined, text: string | undefined, gone: boolean): string {
  const test = selector
    ? `[...document.querySelectorAll(${JSON.stringify(selector)})].some(e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; })`
    : `(document.body?.innerText ?? '').includes(${JSON.stringify(text ?? '')})`;
  return gone ? `!${test}` : test;
}

/** Dispatch paste to the focused element without the OS clipboard. Return false if handled via preventDefault. */
function pasteExpression(text: string, html: string | undefined): string {
  return `(() => {
    let target = document.activeElement || document.body;
    while (target.shadowRoot && target.shadowRoot.activeElement) target = target.shadowRoot.activeElement;
    const data = new DataTransfer();
    data.setData('text/plain', ${JSON.stringify(text)});
    const html = ${JSON.stringify(html ?? null)};
    if (html !== null) data.setData('text/html', html);
    return target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
  })()`;
}

/** Strip HTML tags but preserve line and cell breaks. Decode references (&amp;, &euro;, &#128;) per fragment via decodeEntitiesExpression to avoid joining across elements. */
function htmlPieces(html: string): string[] {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .split(/(<[^>]*>)/)
    .map(piece => !piece.startsWith('<') ? piece : /^<br\b|^<\/(p|div|li|tr|h[1-6])>/i.test(piece) ? '\n' : /^<\/(td|th)>/i.test(piece) ? '\t' : '');
}

/** Decode each fragment with the page's HTML parser before joining. A textarea keeps tags and scripts inert. Return null if site policy blocks decoding. */
function decodeEntitiesExpression(pieces: string[]): string {
  return `(() => { try { const t = document.createElement('textarea'); return ${JSON.stringify(pieces)}.map(p => { if (!p.includes('&')) return p; t.innerHTML = p; return t.value; }).join('').trim(); } catch { return null; } })()`;
}

/** Possible select roles. Check the actual tag in-page because comboboxes can accept text. */
const SELECT_ROLES = new Set(['combobox', 'listbox', 'select']);
const TOGGLE_ROLES = new Set(['checkbox', 'radio', 'switch']);
/** Structured input types. Require extension values support and verify by rereading because older extensions may leave fields empty. */
/** CDP input commands rejected with tab_hidden on hidden tabs. Only page.scroll calls with dx or dy can trigger it. */
const HIDDEN_INPUTS = new Set(['page.click', 'page.hover', 'page.type', 'page.press', 'page.scroll']);
const VALUE_INPUTS = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
/** Select by value or visible text at the recorded box. Return 'not-select' for no select or 'ambiguous' for multiple equally matching overlapping selects. */
function selectExpression(box: NonNullable<ReadElement['box']>, value: string): string {
  return `(() => {
    const box = ${JSON.stringify(box)};
    const gap = r => Math.abs(box.x - r.x) + Math.abs(box.y - r.y) + Math.abs(box.w - r.width) + Math.abs(box.h - r.height);
    const found = [...document.querySelectorAll('select')].map(e => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => box.x >= r.x - 2 && box.y >= r.y - 2 && box.x + box.w <= r.right + 2 && box.y + box.h <= r.bottom + 2 && box.w >= r.width / 2)
      .sort((a, b) => gap(a.r) - gap(b.r));
    if (found.length > 1 && gap(found[0].r) === gap(found[1].r)) return 'ambiguous';
    const best = found[0];
    if (!best) return 'not-select';
    const select = best.e;
    const want = ${JSON.stringify(value)};
    const options = [...select.options].filter(o => !o.disabled);
    const option = options.find(o => o.value === want) || options.find(o => o.text.trim() === want.trim());
    if (!option || select.disabled) return 'no-option';
    for (const each of select.options) each.selected = each === option;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return 'set';
  })()`;
}

const cut = (text: string): string => Buffer.byteLength(text) <= READ_OUTPUT_BYTES ? text
  : Buffer.from(text).subarray(0, READ_OUTPUT_BYTES).toString('utf8').replace(/�+$/, '');

const errorOf = (error: unknown): { code: string; message: string } => {
  const value = error as { code?: unknown; message?: unknown } | null;
  return { code: typeof value?.code === 'string' ? value.code : 'internal', message: typeof value?.message === 'string' ? value.message : String(error) };
};

/** Use the preview tab helper and app locale for step labels. Omit element names for brevity and shorten URLs with stepUrl. */
const stepOf = (call: BrowserCall, value: BrowserResult): string => redactAgentText(stepOpLabel(call.action, {}, value));

// The extension drains read lines. Process leftovers first even when initial collection overlaps a tool read.
const consoleReads = new Map<string, Promise<void>>();
async function inConsoleOrder<T>(id: string, read: () => Promise<T>): Promise<T> {
  const before = consoleReads.get(id);
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  consoleReads.set(id, done);
  try {
    if (before) await before;
    return await read();
  } finally {
    release();
    if (consoleReads.get(id) === done) consoleReads.delete(id);
  }
}

// Some v1 extensions share versions and capabilities. Cache only missing-method replies for this connection.
const noConsole = new WeakSet<BridgeConnectionInfo>();

// The first page.console starts collection. Save any initial lines for the next read.
async function startConsole(current: ChromeBridge, connection: BridgeConnectionInfo, tabId: number, call: BrowserCall, url: string): Promise<void> {
  if (noConsole.has(connection)) return;
  const { browserId } = connection;
  const id = chromeTabId(browserId, tabId);
  if (consoleRest.has(id)) return;
  await inConsoleOrder(id, async () => {
    if (consoleRest.has(id)) return;
    const state = { sessionId: call.sessionId, origin: originOf(url), lines: [] as string[], initial: true };
    consoleRest.set(id, state);
    try {
      const result = await current.request(browserId, 'page.console', { tabId, turnId: call.turnId }, 1500) as { lines: string[] };
      state.lines = result.lines.map(line => redactAgentText(line));
    } catch (error) {
      if (errorOf(error).code === 'unknown_method') noConsole.add(connection);
      // Keep older extensions and open dialogs from failing the original action.
      if (consoleRest.get(id) === state) consoleRest.delete(id);
    }
  });
}

function dialogText(call: BrowserCall, dialog: TabInfo['dialog'], fallback = ''): string {
  return engineText(RT.dialogOpen, call.language)(dialog?.type ?? 'dialog', redactAgentText((dialog?.message ?? fallback).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '')));
}

export async function chromeDownloads(call: BrowserCall, signal: AbortSignal): Promise<string> {
  const current = bridge;
  if (!current || call.action.op !== 'downloads') return '';
  const deadline = Date.now() + (call.action.wait ?? 0) * 1000;
  const groups = await Promise.all(current.connections().map(async connection => {
    const { browserId } = connection;
    settleChromeConnection(connection);
    let delay = 1000;
    for (;;) {
      const result = await current.request(browserId, 'tabs.list', { downloadsFor: call.turnId }, 3000).catch(() => null) as { tabs: TabInfo[] } | null;
      signal.throwIfAborted();
      if (!Array.isArray(result?.tabs) || !current.connections().includes(connection)) {
        return [`${connection.browser.name} · ${engineText(RT.chromeDownloadsFailed, call.language)}`];
      }
      const files = result.tabs.flatMap(tab => tab.downloads?.length && usable(call, browserId, tab)
        ? tab.downloads.map(file => ({ ...file, id: chromeTabId(browserId, tab.tabId) })) : []);
      if (Date.now() >= deadline || !files.some(file => file.state === 'inProgress')) {
        return files.map(file => {
          const status = file.state === 'completed' ? RT.dlDone : file.state === 'canceled' ? RT.dlCancelled : RT.dlProgress;
          return `${file.id} · ${redactAgentText(file.name)} · ${engineText(status, call.language)}`;
        });
      }
      await pause(Math.min(delay, Math.max(0, deadline - Date.now())), signal);
      delay = Math.min(4000, delay * 2);
      signal.throwIfAborted();
    }
  }));
  return cut(groups.flat().join('\n'));
}

/**
 * Append one browser_list header per Chrome connection and its Lair-opened or attached tabs. Allow up to 3 seconds per connection.
 * Report list failures in the header and omit connections lost during the query.
 * With no connections, return an update notice or empty text. onlyConnections means all lists arrived without any tab rows.
 */
export async function chromeTabLines(call: BrowserCall): Promise<{ text: string; onlyConnections: boolean }> {
  const current = bridge;
  if (!current?.connections().length) return { text: updateLine(call.language), onlyConnections: false };
  const groups = await Promise.all(current.connections().map(async connection => {
    const head = engineText(RT.chromeBrowserLine, call.language)(connection.browserId, connection.browser.name, connection.browser.version);
    try {
      const mark = chromeTabListMark(connection);
      const result = await current.request(connection.browserId, 'tabs.list', {}, 3000) as { tabs?: TabInfo[] };
      if (Array.isArray(result.tabs) && current.connections().includes(connection)) {
        keepListedChromeTabs(connection.browserId, result.tabs, mark);
        const tabs = result.tabs.filter(tab => usable(call, connection.browserId, tab)).map(tab =>
          `${chromeTabId(connection.browserId, tab.tabId)} · ${redactAgentUrl(tab.url)} · ${redactAgentTitle(tab.title) || engineText(RT.untitled, call.language)} · ${engineText(RT.chromeTab, call.language)} (${connection.browser.name})${tab.dialog ? ' · ' + dialogText(call, tab.dialog) : ''}`);
        return { connection, head, tabs, listed: true };
      }
    } catch { /* Report the lookup failure below. */ }
    return { connection, head: `${head} · ${engineText(RT.chromeListFailed, call.language)}`, tabs: [], listed: false };
  }));
  // Omit disconnected peers and mark newly connected, unqueried peers as lookup failures to avoid claiming they have no tabs.
  const connected = current.connections();
  const alive = groups.filter(group => connected.includes(group.connection));
  for (const connection of connected) {
    if (groups.some(group => group.connection === connection)) continue;
    const head = engineText(RT.chromeBrowserLine, call.language)(connection.browserId, connection.browser.name, connection.browser.version);
    alive.push({ connection, head: `${head} · ${engineText(RT.chromeListFailed, call.language)}`, tabs: [], listed: false });
  }
  if (!alive.length) return { text: updateLine(call.language), onlyConnections: false };
  return {
    text: alive.flatMap(group => [group.head, ...group.tabs]).join('\n'),
    onlyConnections: alive.every(group => group.listed && !group.tabs.length),
  };
}

/**
 * Open browser_open target 'chrome' in the dedicated Lair window. Require an explicit browserId to exist, otherwise prefer the last browser then the first connection.
 * Chrome tabs persist until conversation deletion, so keep is always honored.
 */
export async function openChromeTab(call: BrowserCall, input: string, signal: AbortSignal): Promise<BrowserResult> {
  const base = { kind: 'browser-result' as const, callId: call.callId };
  const current = bridge;
  const connections = current?.connections() ?? [];
  const wanted = call.action.op === 'open' ? call.action.browserId : undefined;
  const connection = wanted !== undefined
    ? connections.find(item => item.browserId === wanted)
    : connections.find(item => item.browserId === lastUsedBrowserId) ?? connections[0];
  if (!current || !connections.length) return { ...base, outcome: 'refused', text: [engineText(RT.chromeNotConnected, call.language), updateLine(call.language)].filter(Boolean).join('\n') };
  if (!connection) return { ...base, outcome: 'refused', text: engineText(RT.chromeBrowserGone, call.language)(wanted!) };
  settleChromeConnection(connection);
  let openedId: string | undefined;
  let opening: ChromeActivity | undefined;
  let openedStep: BrowserResult['step'];
  let done = false;
  try {
    const url = destination(call, input);
    if (typeof url !== 'string') return url;
    const win = BrowserWindow.getFocusedWindow();
    const { x, y, width, height } = (win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay()).workArea;
    const half = Math.floor(width / 2);
    await current.request(connection.browserId, 'window.ensure', { left: x + half, top: y, width: width - half, height, focused: true });
    signal.throwIfAborted();
    const opened = await current.request(connection.browserId, 'tabs.open', { url, conversation: chromeConversation(call), turnId: call.turnId }) as { tab: TabInfo };
    const id = chromeTabId(connection.browserId, opened.tab.tabId);
    const { sessionId, projectKey, folder } = call;
    const step = { label: stepOf(call, { ...base, outcome: 'done', text: '', page: { url, title: '', newErrors: 0 } }) }; // Use the requested URL while the new tab still shows about:blank.
    owners.set(id, { sessionId, projectKey, folder });
    chromeBrowserUsed(connection.browserId);
    openedId = id;
    openedStep = step;
    opening = startActivity(id, call);
    agentMarks.set(id, { sessionId, seq: ++agentSeq, remote: call.remote === true });
    onVerdict?.();
    if (signal.aborted) return { ...base, tabId: id, acted: true, step, outcome: 'cancelled', text: engineText(RT.cancelledCommand, call.language) };
    // Limit each reread to 1 second so a slow extension cannot delay opening for long.
    const readSignals = (timeoutMs?: number) => current.request(connection.browserId, 'page.signals', { tabId: opened.tab.tabId, turnId: call.turnId }, timeoutMs).catch(error => {
      if (errorOf(error).code === 'dialog_open') throw error;
      return undefined;
    }) as Promise<BridgePageSignals | undefined>;
    const addressOf = (read: BridgePageSignals | undefined): string => read?.finalUrl || read?.url || opened.tab.url || '';
    await startConsole(current, connection, opened.tab.tabId, call, url);
    signal.throwIfAborted();
    let signals = await readSignals();
    // Retry about:blank a few times within 1 second, then report the requested URL as pending if still blank.
    const until = Date.now() + 1000;
    while (isBlankAddress(addressOf(signals)) && !isBlankAddress(url) && !signal.aborted && Date.now() < until) {
      await pause(250, signal);
      if (signal.aborted) break;
      signals = await readSignals(Math.max(1, until - Date.now())) ?? signals;
    }
    const pageAccess = signals ? await accessOf(signals, (method, params, timeout) => {
      signal.throwIfAborted();
      return current.request(connection.browserId, method, { tabId: opened.tab.tabId, turnId: call.turnId, ...params }, timeout);
    }) : 'unknown';
    rememberVerdict(id, signals, signals ? pageAccess : undefined);
    const now = addressOf(signals);
    const pending = openedPendingText(call.language, id, now, url);
    const page = { url: redactAgentUrl(pending ? now || 'about:blank' : now || url), title: redactAgentTitle(opened.tab.title), newErrors: 0 };
    const shown = await shownLine(id, call, signal);
    done = !signal.aborted;
    const popup = opened.tab.conversation ? '' : '[popup_tracking_unavailable] ' + engineText(RT.chromePopupTracking, call.language);
    const kept = call.action.op === 'open' && call.action.keep ? `\n${engineText(RT.chromeKeptAlways, call.language)}` : '';
    return { ...base, tabId: id, outcome: 'done', page, pageAccess, acted: true, step,
      ...(popup ? { events: [popup] } : {}),
      text: `${id} · ${page.url} · ${engineText(RT.chromeTab, call.language)} (${connection.browser.name})${pending ? `\n${pending} · ${page.url}` : ''}\n${shown}${kept}${popup ? `\n${popup}` : ''}` };
  } catch (error) {
    const { code, message } = errorOf(error);
    if (openedId && code === 'dialog_open') {
      done = true;
      const dialog = (error as { data?: TabInfo['dialog'] }).data;
      return { ...base, tabId: openedId, outcome: 'dialog', acted: true, step: openedStep, text: `${openedId} · ${dialogText(call, dialog, message)}` };
    }
    return { ...base, outcome: 'refused', text: engineText(RT.chromeFailed, call.language)(code, message) };
  } finally {
    if (openedId && opening) endActivity(openedId, opening, done);
  }
}

function readText(call: BrowserCall, read: PageRead): string {
  const lines = (read.elements ?? []).map(element => {
    // Use English argument names for field properties (type=file for files, hidden for hidden fields usable only via upload).
    const states = [element.type && element.type !== 'text' ? `type=${element.type}` : '', element.autocomplete ? `autocomplete=${element.autocomplete}` : '',
      element.multiple ? 'multiple' : '', element.draggable ? 'draggable' : '', element.hidden ? 'hidden' : '', element.checked ? 'checked' : '', element.disabled ? 'disabled' : ''].filter(Boolean);
    const value = element.value ? engineText(RT.readValue, call.language)(JSON.stringify(redactAgentText(element.value))) : '';
    return `${element.role}${element.name ? ` "${redactAgentText(element.name)}"` : ''}${value}${states.length ? ` (${states.join(', ')})` : ''} [${element.ref}]`;
  });
  const body = [...lines, '', redactAgentText(read.text ?? '')].join('\n');
  // Split long lines into output lines so reads can resume.
  const rows = body.split('\n').flatMap(line => line.match(/.{1,1000}/gsu) ?? ['']);
  const offset = call.action.op === 'read' ? Math.max(0, Math.floor(call.action.offset ?? 0)) : 0;
  const out = [redactAgentUrl(read.url).slice(0, 512), redactAgentTitle(read.title).slice(0, 256).replace(/[\uD800-\uDBFF]$/, '')];
  let bytes = Buffer.byteLength(out.join('\n')) + 256;
  let next = offset;
  while (next < rows.length) {
    const row = rows[next]!;
    bytes += Buffer.byteLength(row) + 1;
    if (bytes > READ_OUTPUT_BYTES) break;
    out.push(row);
    next++;
  }
  if (next < rows.length) out.push(engineText(RT.treeMore, call.language)(next, rows.length));
  if (offset >= rows.length) out.push(engineText(RT.treeNoMore, call.language)(rows.length));
  if (read.truncated) out.push(engineText(RT.truncated, call.language));
  return out.join('\n');
}

/** Split 'Control+Shift+K' into extension key and modifiers after parseKey validation and clipboard restrictions. */
function splitKey(key: string): { key: string; modifiers: string[] } {
  const parts = key.split('+').filter(Boolean);
  const named: Record<string, string> = { mod: process.platform === 'darwin' ? 'Meta' : 'Control', ctrl: 'Control', control: 'Control', cmd: 'Meta', meta: 'Meta', command: 'Meta', alt: 'Alt', option: 'Alt', shift: 'Shift' };
  const last = parts.length > 1 ? parts[parts.length - 1]! : key;
  return { key: last, modifiers: parts.slice(0, -1).map(part => named[part.toLowerCase()] ?? part) };
}

type ChromeRequest = (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

async function accessOf(signals: BridgePageSignals | undefined, ask: ChromeRequest): Promise<PageAccess | undefined> {
  if (!signals) return undefined;
  return bridgePageAccess(signals, async expression => {
    const result = await ask('page.evaluate', { expression, expectOrigin: originOf(signals.finalUrl) }, 1500).catch(error => {
      if (errorOf(error).code === 'dialog_open') throw error;
      return undefined;
    }) as { value?: unknown } | undefined;
    return result?.value;
  });
}

/** scopedFresh indicates no potentially mutating action since the scoped read before this call. Meaningless without a scoped read. */
async function riskApproval(call: BrowserCall, tab: TabInfo, id: string, ask: ChromeRequest, scopedFresh: boolean, point?: { x?: number; y?: number }): Promise<BrowserResult | null> {
  const action = call.action;
  if (action.op !== 'click' && action.op !== 'type' && action.op !== 'press') return null;
  const pressing = action.op === 'press' ? pressKind(action.key) : null;
  const base = { kind: 'browser-result' as const, callId: call.callId, tabId: id };
  const stale = (): BrowserResult => {
    if (action.grant !== undefined) tokens.drop(action.grant);
    return { ...base, outcome: 'stale', retryable: false, text: engineText(RT.riskStale, call.language) };
  };
  if (isLocalUrl(tab.url) || (action.op === 'type' && !action.submit) || (action.op === 'press' && !pressing)) {
    if (action.grant === undefined) return null;
    return stale();
  }

  const ref = 'ref' in action ? action.ref : undefined;
  let element: ReadElement | undefined;
  const scoped = scopedReads.get(id);
  if (ref) {
    // Full reads renumber scoped refs. Use the scoped name and URL only if the page could not have changed since.
    if (scoped && !scopedFresh) {
      if (action.grant !== undefined) tokens.drop(action.grant);
      return { ...base, outcome: 'stale', text: engineText(RT.chromeScopedReadAgain, call.language) };
    }
    const page = scoped?.read ?? await ask('page.read', { maxChars: 1 }) as PageRead;
    element = page.elements?.find(item => item.ref === ref);
    if (!element || page.url !== tab.url) return stale();
  }
  const inspect = point?.x !== undefined && point.y !== undefined ? riskPointExpression(point.x, point.y) : riskFocusExpression();
  // Extension refs lack DOM inspection, so apply both name checks and the unknown verdict.
  const probe = await ask('page.evaluate', {
    expression: `({doc: performance.timeOrigin, url: location.href, facts: ${ref ? 'null' : inspect}})`,
  }) as { value?: { doc?: number; url?: string; facts?: unknown } };
  const doc = probe.value?.doc;
  if (typeof doc !== 'number' || !Number.isFinite(doc) || probe.value?.url !== tab.url) return stale();
  const read = readFacts(probe.value?.facts);
  const facts = read.state === 'ok' ? read.facts : null;
  const risks = pressing ? judgePress(facts, pressing) : judgeFacts(facts, { implicit: action.op === 'type' });
  const targetUrl = element?.href || facts?.dest;
  if (targetUrl) {
    const target = new URL(targetUrl, tab.url).href;
    if (isWebUrl(target) && !callAllows(call, target)) {
      if (action.grant !== undefined) tokens.drop(action.grant);
      return { ...base, outcome: 'refused', text: engineText(RT.chromeTargetOrigin, call.language)(originOf(target)) };
    }
  }
  if (element) risks.push(...classifyWords(element.name));
  const origin = originOf(tab.url);
  const expected = {
    attempt: JSON.stringify([call.generation, call.sessionId, call.turnId, call.attemptId]), tabId: id, doc, frame: tab.url,
    shareGen: 0, humanGen: 0, action: normalizeAction(action), risks: risks.join(','),
    target: facts ? targetSignature(facts) : JSON.stringify([element?.ref, element?.role, element?.name, element?.href]),
  };
  if (action.grant !== undefined) return tokens.take(action.grant, expected) ? null : stale();
  if (!risks.length || grantsCover(origin, risks, call.actionGrants, call.riskModes)) return null;
  // No action ran while awaiting approval. Restore prior state so the approved retry can reuse the scoped read.
  if (scoped && scopedFresh) scoped.changes -= 1;
  const risk = buildRisk({ risks, op: action.op, token: tokens.issue(expected), origin, url: redactAgentUrl(tab.url), facts });
  if (element) risk.target = { role: element.role, name: redactAgentText(element.name).slice(0, 120).replace(/[\uD800-\uDBFF]$/, '') };
  return { ...base, outcome: 'needs-approval', risk, text: engineText(RT.riskNeedsApproval, call.language)(risks.join(', ')) };
}

/** Handle Chrome tabId calls. Only validated reads and actions update the last browser, excluding rejections and pending approvals. */
export async function answerChromeTab(call: BrowserCall, id: string, signal: AbortSignal): Promise<BrowserResult> {
  const { action, language } = call;
  const base = { kind: 'browser-result' as const, callId: call.callId, tabId: id };
  const handoff = handoffs.get(id);
  if (action.op === 'handoff-end') {
    // Cancel only the originating attempt. Accept normal returns even after the wait moves to a new request.
    if (handoff?.sessionId === call.sessionId && (action.result !== 'cancel' || (handoff.generation === call.generation && handoff.attemptId === call.attemptId))) {
      handoffs.delete(id);
      onVerdict?.();
    }
    return { ...base, outcome: 'done', text: engineText(RT.handoffEnded, language) };
  }
  if (handoff) return { ...base, outcome: 'refused', text: engineText(SERVICE_ENGINE_TEXT.browserHumanTurn, language) };
  const starting = action.op === 'handoff-start';
  if (transferring.has(id) || (starting && tabCalls.has(id))) return { ...base, outcome: 'refused', text: engineText(RT.handoffBusy, language) };
  if (starting) handoffs.set(id, call);
  else tabCalls.set(id, (tabCalls.get(id) ?? 0) + 1);

  let done = false;
  let activity: ChromeActivity | undefined;
  try {
    const result = await runChromeTab(call, id, signal, () => {
      if (starting) {
        if (activities.delete(id)) door?.activityChanged(id);
      } else if (action.op !== 'close') activity = startActivity(id, call);
    });
    // Tab removal may arrive while raising the window. Avoid restarting a completed handoff.
    if (starting && result.outcome === 'done' && handoffs.get(id) !== call) return { ...base, outcome: 'refused', text: engineText(RT.handoffTabClosed, language) };
    done = (result.outcome === 'done' || (result.outcome === 'dialog' && !!result.acted)) && !signal.aborted;
    const where = parseChromeTabId(id);
    if (starting && done && handoffs.get(id) === call) {
      const { sessionId, projectKey, folder, generation, attemptId, callId } = call;
      handoffs.set(id, { sessionId, projectKey, folder, generation, attemptId, callId, reason: redactAgentText(action.reason) });
      onVerdict?.();
    }
    if (where && (done || result.acted)) chromeBrowserUsed(where.browserId);
    return result;
  } finally {
    if (activity) endActivity(id, activity, done);
    if (starting) {
      if (!done && handoffs.get(id) === call) handoffs.delete(id);
    } else {
      const count = tabCalls.get(id) ?? 1;
      if (count === 1) tabCalls.delete(id);
      else tabCalls.set(id, count - 1);
    }
  }
}

async function runChromeTab(call: BrowserCall, id: string, signal: AbortSignal, begin: () => void): Promise<BrowserResult> {
  const base = { kind: 'browser-result' as const, callId: call.callId, tabId: id };
  const lang = call.language;
  const where = parseChromeTabId(id);
  const current = bridge;
  const connection = where ? current?.connections().find(item => item.browserId === where.browserId) : undefined;
  if (!current || !where || !connection) {
    return { ...base, outcome: 'refused', text: engineText(current?.connections().length ? RT.chromeTabGone : RT.chromeNotConnected, lang) };
  }
  settleChromeConnection(connection);
  // Before sending a ref, require the initial read count plus only this call's reads. Other reads, pending reads or a changed reader
  // may indicate renumbering (refs_renumbered maps to stale). Enable guardRefs for actions using refs after the checks below.
  const readBase = readCounts.get(id) ?? 0;
  let ownReads = 0;
  let guardRefs = false;
  const askOnce = (method: string, params: Record<string, unknown> = {}, timeoutMs?: number) => {
    signal.throwIfAborted();
    const send = () => current.request(where.browserId, method, { tabId: where.tabId, turnId: call.turnId, ...params }, timeoutMs);
    if (method === 'page.read') {
      ownReads += 1;
      readCounts.set(id, (readCounts.get(id) ?? 0) + 1);
      readsInFlight.set(id, (readsInFlight.get(id) ?? 0) + 1);
      return send().finally(() => {
        const left = (readsInFlight.get(id) ?? 1) - 1;
        if (left > 0) readsInFlight.set(id, left);
        else readsInFlight.delete(id);
      });
    }
    if (guardRefs && params.ref !== undefined && ((readCounts.get(id) ?? 0) !== readBase + ownReads || readsInFlight.has(id) || readers.get(id)?.sessionId !== call.sessionId)) {
      return Promise.reject({ code: 'refs_renumbered', message: 'another read may have renumbered refs' });
    }
    return send();
  };
  // Chrome drops CDP input to background tabs and minimized windows, so the extension rejects it first with tab_hidden.
  // For Lair windows, activate hidden tabs or raise minimized or unknown windows based on reason, then retry up to twice.
  // Without reason on older extensions, activate first and raise second. Pass through rejections for user windows unchanged.
  let surfacing = 0;
  /** Whether the current tab belongs to a dedicated Lair window, determined after listing tabs. */
  let lairWindow = false;
  const surface = async (reason: unknown): Promise<boolean> => {
    if (!lairWindow || !connection.capabilities.includes('activate') || surfacing >= 2) return false;
    surfacing += 1;
    if (reason === 'hidden' || (reason === undefined && surfacing === 1)) return ((await askOnce('tabs.activate', { by: 'agent' }, 3000)) as { activated?: boolean }).activated === true;
    const listed = await current.request(where.browserId, 'tabs.list', {}, 3000) as { tabs: TabInfo[] };
    const found = listed.tabs.find(item => item.tabId === where.tabId);
    if (!found?.lairOwned || !Number.isInteger(found.windowId) || found.windowId < 0) return false;
    await current.request(where.browserId, 'window.show', { windowId: found.windowId }, 3000);
    return true;
  };
  const ask = async (method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> => {
    for (;;) {
      try {
        return await askOnce(method, params, timeoutMs);
      } catch (error) {
        // Preserve the original tab_hidden error if raising the window fails.
        const reason = (error as { data?: { reason?: unknown } }).data?.reason;
        if (errorOf(error).code !== 'tab_hidden' || !HIDDEN_INPUTS.has(method) || !await surface(reason).catch(() => false)) throw error;
      }
    }
  };
  // For ref typing, bad_params without data means disabled or read-only. Rejected structured values include {type, expected, value}.
  let lockedField = false;
  const typeInto = async (params: Record<string, unknown>): Promise<unknown> => {
    try {
      return await ask('page.type', params);
    } catch (error) {
      if (params.ref !== undefined && errorOf(error).code === 'bad_params' && (error as { data?: unknown }).data === undefined) lockedField = true;
      throw error;
    }
  };
  const consoleUnsupported = (): BrowserResult => ({
    ...base, outcome: 'refused', text: '[unknown_method] ' + engineText(RT.chromeNeedsExtension, lang)('page.console'),
  });
  const unsupported = (what: string): BrowserResult => ({ ...base, outcome: 'refused', text: engineText(RT.chromeUnsupported, lang)(what) });
  // For unsupported actions or modes without ref or coordinate alternatives, suggest only a Lair browser tab.
  const opUnsupported = (what: string): BrowserResult => ({ ...base, outcome: 'refused', text: engineText(RT.chromeOpUnsupported, lang)(what) });
  const remember = (documentId: unknown) => { scopedReads.delete(id); readers.set(id, { sessionId: call.sessionId, projectKey: call.projectKey, folder: call.folder }); if (typeof documentId === 'string' && documentId) documents.set(id, documentId); else documents.delete(id); };
  const action = call.action;
  // Get the post-action URL, title and access decision in one signal read.
  const finish = async (text: string): Promise<BrowserResult> => {
    const signals = await ask('page.signals').catch(error => {
      if (errorOf(error).code === 'dialog_open') throw error;
      return undefined;
    }) as BridgePageSignals | undefined;
    const access = await accessOf(signals, ask);
    rememberVerdict(id, signals, access);
    const page = signals ? { url: redactAgentUrl(signals.finalUrl || signals.url), title: redactAgentTitle(signals.title), newErrors: 0 } : undefined;
    return { ...base, outcome: 'done', ...(page ? { page } : {}), ...(access ? { pageAccess: access } : {}), text };
  };
  let acted = false;
  const step = { label: stepOf(call, { ...base, outcome: 'done', text: '' }) };
  const done = async (op: string) => {
    acted = true;
    return { ...await finish(engineText(lairWindow ? RT.chromeDoneLair : RT.chromeDone, lang)(op)), acted, step };
  };
  try {
    const listed = await current.request(where.browserId, 'tabs.list', {}) as { tabs: TabInfo[] };
    signal.throwIfAborted();
    const tab = listed.tabs.find(item => item.tabId === where.tabId);
    if (!tab || !usable(call, where.browserId, tab)) return { ...base, outcome: 'refused', text: engineText(tab && canceledTabs.has(id) ? RT.chromeTabCanceled : RT.tabNotUsable, lang) };
    lairWindow = tab.lairOwned;
    // Recover obscured frozen views as when manually showing Chrome so AI actions appear in the pane.
    if (action.op !== 'handoff-start') door?.revive(id);
    // Before execution the extension checks the evaluated origin and, for refs, the original document. Older extensions ignore unknown fields.
    const expect = (documentId?: string): Record<string, string> => ({ expectOrigin: originOf(tab.url), ...(documentId ? { expectDocumentId: documentId } : {}) });
    const usesRef = action.op === 'fill' || (action.op === 'drag' && Boolean(action.from.ref || action.to.ref)) || ('ref' in action && Boolean(action.ref));
    const refDocument = usesRef ? documents.get(id) : undefined;
    if (action.op !== 'close' && !(action.op === 'navigate' && action.url) && !(isWebUrl(tab.url) && callAllows(call, tab.url))) {
      // Request URL approval for web addresses as in Lair and reject other schemes such as chrome://.
      const asked = isWebUrl(tab.url) ? destination(call, tab.url) : null;
      return asked && typeof asked !== 'string' ? { ...asked, tabId: id } : { ...base, outcome: 'refused', text: engineText(RT.outsideAddress, lang) };
    }
    if ((action.op === 'click' && action.text !== undefined) || (action.op === 'fill' && action.fields.some(field => field.label !== undefined))) {
      return { ...base, outcome: 'refused', text: engineText(RT.chromeTextTarget, lang) };
    }
    // Refs belong to the last reader. Reject invalidated or superseded refs before an internal read can renumber them.
    // Extension waits and older extensions lack document checks, so enforce this here.
    // Treat refs without read history after reconnect or forgetting a tab as stale too. Discard approval tokens for stale refs.
    const earlyStale = usesRef && (refDocument === STALE_DOCUMENT ? RT.chromeDocumentChanged : readers.get(id)?.sessionId !== call.sessionId ? RT.chromeRefsReadElsewhere : undefined);
    if (earlyStale) {
      if ('grant' in action && action.grant !== undefined) tokens.drop(action.grant);
      return { ...base, outcome: 'stale', text: engineText(earlyStale, lang) };
    }
    guardRefs = usesRef;
    if (action.op !== 'console' && action.op !== 'close' && action.op !== 'dialog' && action.op !== 'handoff-start' && !tab.dialog) {
      await startConsole(current, connection, where.tabId, call, tab.url);
      signal.throwIfAborted();
    }
    begin();
    // After a potentially mutating action, consider scoped checks and boxes stale but keep the refs.
    const scoped = scopedReads.get(id);
    const scopedFresh = scoped !== undefined && scoped.changes === 0;
    if (scoped && !SCOPED_KEEPS.has(action.op)) scoped.changes += 1;
    const scopedStale = (): BrowserResult => ({ ...base, outcome: 'stale', ...(acted ? { acted, step } : {}), text: engineText(RT.chromeScopedReadAgain, lang) });
    switch (action.op) {
      case 'console': return await inConsoleOrder(id, async (): Promise<BrowserResult> => {
        signal.throwIfAborted();
        if (noConsole.has(connection)) return consoleUnsupported();
        const origin = originOf(tab.url);
        const rest = consoleRest.get(id);
        const lines = rest?.sessionId === call.sessionId && rest.origin === origin ? rest.lines : [];
        if (!lines.length || rest?.initial) {
          const result = await ask('page.console') as { lines: string[] };
          lines.push(...result.lines.map(line => redactAgentText(line)));
        }
        const more = engineText(RT.netMore, lang);
        const page: string[] = [];
        let left = READ_OUTPUT_BYTES - Buffer.byteLength(more) - 1;
        for (const line of lines) {
          const size = Buffer.byteLength(line) + (page.length ? 1 : 0);
          if (size > left && page.length) break;
          // Protocol lines are limited to 1000 characters each.
          page.push(line);
          left -= size;
        }
        if (page.length < lines.length) {
          consoleRest.set(id, { sessionId: call.sessionId, origin, lines: lines.slice(page.length) });
          page.push(more);
        } else consoleRest.set(id, { sessionId: call.sessionId, origin, lines: [] });
        return { ...base, outcome: 'done', text: cut(page.join('\n')) || engineText(RT.consoleNone, lang) };
      });
      case 'dialog': {
        if (!tab.dialog) return { ...base, outcome: 'refused', text: engineText(RT.noDialog, lang) };
        const { type, message } = tab.dialog;
        if (action.grant !== undefined || (action.accept && !isLocalUrl(tab.url))) {
          const risks = judgeDialog(type, message);
          const origin = originOf(tab.url);
          const expected = {
            attempt: JSON.stringify([call.generation, call.sessionId, call.turnId, call.attemptId]), tabId: id,
            doc: 0, frame: tab.url, shareGen: 0, humanGen: 0, action: normalizeAction(action),
            risks: risks.join(','), target: dialogSignature(type, message),
          };
          if (action.grant !== undefined) {
            if (!tokens.take(action.grant, expected)) return { ...base, outcome: 'stale', retryable: false, text: engineText(RT.riskStale, lang) };
          } else if (risks.length && !grantsCover(origin, risks, call.actionGrants, call.riskModes)) {
            const risk = buildRisk({ risks, op: action.op, token: tokens.issue(expected), origin, url: redactAgentUrl(tab.url), facts: null, dialog: redactAgentText(message) });
            return { ...base, outcome: 'needs-approval', risk, text: engineText(RT.riskNeedsApproval, lang)(risks.join(', ')) };
          }
        }
        await ask('page.dialog', { accept: action.accept, text: action.text });
        return { ...base, outcome: 'done', text: engineText(RT.dialogAnswered, lang), acted: true, step };
      }
      case 'handoff-start': {
        if (!connection.capabilities.includes('activate')) return { ...base, outcome: 'refused', text: engineText(RT.chromeNeedsExtension, lang)('tabs.activate') };
        const changed = { ...base, outcome: 'refused' as const, text: engineText(RT.handoffTabChanged, lang) };
        const readTarget = async () => {
          signal.throwIfAborted();
          const currentList = await current.request(where.browserId, 'tabs.list', {}, 3000) as { tabs: TabInfo[] };
          signal.throwIfAborted();
          const found = currentList.tabs.find(item => item.tabId === where.tabId);
          if (found?.active && Number.isInteger(found.windowId) && found.windowId >= 0
            && usable(call, where.browserId, found) && originOf(found.url) === originOf(tab.url)) return found;
          return undefined;
        };
        const activation = await ask('tabs.activate', { by: 'user' }, 3000) as { activated?: boolean };
        if (!activation.activated) return changed;
        const target = await readTarget();
        if (!target) return changed;
        await current.request(where.browserId, 'window.show', { windowId: target.windowId }, 3000);
        const shown = await readTarget();
        if (!shown || shown.windowId !== target.windowId) return changed;
        return { ...base, outcome: 'done', url: redactAgentUrl(shown.url), text: engineText(RT.handoffStarted, lang) };
      }
      case 'read': {
        if (action.ref) return opUnsupported('ref');
        // Send selector only for tree reads with readSelector support. Older extensions ignore it and return the full page.
        if (action.selector && action.mode === 'markdown') return opUnsupported('selector');
        if (action.selector && !connection.capabilities.includes('readSelector')) return { ...base, outcome: 'refused', text: engineText(RT.chromeNeedsExtension, lang)('read selector') };
        if (action.mode === 'markdown') {
          const whole = action.whole === true;
          const offset = action.offset ?? 0;
          const body = offset > 0 ? 'null' : markdownScript({ whole, frames: false, language: lang });
          const expression = `({url:location.href,doc:performance.timeOrigin,read:${body}})`;
          const { value } = await ask('page.evaluate', { expression, ...expect() }) as { value?: { url: string; doc: number; read: unknown } };
          signal.throwIfAborted();
          if (!value || typeof value.doc !== 'number' || value.url !== tab.url) return await finish(engineText(RT.mdRestart, lang));
          const key = { sessionId: call.sessionId, doc: value.doc, whole };
          const head = redactUrl(tab.url).slice(0, 512);
          if (offset > 0) {
            const copy = markdownCopies.get(id);
            return await finish(copy?.url === value.url && mdCopyFits(copy, key)
              ? mdPage(copy, offset, head, lang) : engineText(RT.mdRestart, lang));
          }
          const read = parseMarkdownRead(value.read);
          if (!read) return { ...base, outcome: 'refused', text: engineText(RT.mdFailed, lang) };
          const text = settleMarkdownUrls(read.text, redactUrl, redactText);
          const copy = { ...key, url: value.url, area: read.area, text, truncated: read.truncated, frames: read.frames };
          markdownCopies.set(id, copy);
          return await finish(mdPage(copy, 0, head, lang));
        }
        if (action.mode && action.mode !== 'tree') return opUnsupported(action.mode);
        if (action.whole) return opUnsupported('whole');
        let read: PageRead;
        try {
          read = await ask('page.read', { maxChars: 40000, ...(action.selector ? { selector: action.selector } : {}) }) as PageRead;
        } catch (error) {
          // Match built-in tab errors for invalid selectors (bad_params) and missing matches (ref_not_found).
          const code = action.selector ? errorOf(error).code : '';
          if (code === 'bad_params' || code === 'ref_not_found') return { ...base, outcome: 'refused', text: engineText(code === 'bad_params' ? RT.selectorUnreadable : RT.scopeNone, lang) };
          // A lost reply or timeout may hide a successful renumbering. Invalidate scoped refs until reread.
          if (scopedReads.delete(id)) documents.set(id, STALE_DOCUMENT);
          throw error;
        }
        remember(read.documentId);
        // Keep only fields needed for internal reads and discard body text.
        if (action.selector) scopedReads.set(id, { read: { url: read.url, documentId: read.documentId, elements: read.elements }, changes: 0 });
        const access = await accessOf(read.signals, ask);
        rememberVerdict(id, read.signals, access);
        const page = { url: redactAgentUrl(read.url), title: redactAgentTitle(read.title), newErrors: 0 };
        return { ...base, outcome: 'done', page, ...(access ? { pageAccess: access } : {}), text: cut(readText(call, read)) };
      }
      case 'screenshot': {
        const scales = shotScale.get(id) ?? new Map<string, ShotBase>();
        shotScale.set(id, scales);
        scales.delete(call.sessionId);
        const shot = await ask('page.screenshot', { format: 'jpeg', quality: 70, maxWidth: SHOT_LONG_SIDE }) as { data: string; width: number; height: number; documentId?: string };
        let image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
        if (image.isEmpty()) return { ...base, outcome: 'refused', text: engineText(RT.emptyCapture, lang) };
        const fit = (source: Electron.NativeImage, side: number): Electron.NativeImage => {
          const { width, height } = source.getSize();
          const long = Math.max(width, height);
          return long <= side ? source : source.resize({ width: Math.max(1, Math.round(width * side / long)), height: Math.max(1, Math.round(height * side / long)), quality: 'best' });
        };
        image = fit(image, SHOT_LONG_SIDE);
        let jpeg: Buffer = Buffer.from(shot.data, 'base64');
        const size = image.getSize();
        if (size.width !== shot.width || jpeg.length > SHOT_BYTES) for (const quality of [70, 50, 30]) { jpeg = image.toJPEG(quality); if (jpeg.length <= SHOT_BYTES) break; }
        if (jpeg.length > SHOT_BYTES) return { ...base, outcome: 'refused', text: engineText(RT.captureTooBig, lang) };
        const viewport = await ask('page.evaluate', { expression: VIEW_EXPRESSION }).catch(() => undefined) as { value?: { url?: unknown; w?: unknown; h?: unknown } } | undefined;
        const seen = viewport?.value;
        const measured: ShotBase | undefined = typeof seen?.url === 'string' && typeof seen.w === 'number' && typeof seen.h === 'number'
          && Number.isFinite(seen.w) && Number.isFinite(seen.h) && seen.w > 0 && seen.h > 0
          ? { url: seen.url, viewW: seen.w, viewH: seen.h, imageW: size.width, imageH: size.height, ...(typeof shot.documentId === 'string' ? { documentId: shot.documentId } : {}) } : undefined;
        const note = measured === undefined ? engineText(RT.captureChangedNote, lang) : '';
        const result = await finish(engineText(RT.shotTaken, lang)(size.width, size.height, Math.ceil(jpeg.length / 1024), note));
        if (!signal.aborted && measured !== undefined) scales.set(call.sessionId, measured);
        else scales.delete(call.sessionId);
        return { ...result, step: { label: stepOf(call, result) }, image: { data: jpeg.toString('base64'), width: size.width, height: size.height, thumb: fit(image, SHOT_THUMB_SIDE).toJPEG(70).toString('base64') } };
      }
      case 'board-shot': {
        // As in boardShotForAgent, insert the original PNG as an image card. Convert JPEG from older extensions to PNG.
        if (!boardSink) return { ...base, outcome: 'refused', text: engineText(RT.boardNone, lang) };
        const shot = await ask('page.screenshot', { format: 'png', maxWidth: BOARD_SHOT_SIDE }) as { data: string };
        signal.throwIfAborted();
        // Read PNG dimensions directly from IHDR in the main process. Decode only JPEG and encode via encodePng on a worker as for Lair tabs.
        const bytes = Buffer.from(shot.data, 'base64');
        const png = bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString('latin1', 12, 16) === 'IHDR';
        const image = png ? null : nativeImage.createFromBuffer(bytes);
        const size = image ? image.getSize() : { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
        if (image?.isEmpty() || !size.width || !size.height) return { ...base, outcome: 'refused', text: engineText(RT.emptyCapture, lang) };
        let added: Awaited<ReturnType<BoardShotSink>>;
        try {
          const original = image ? await encodePng(image) : bytes;
          signal.throwIfAborted();
          added = await boardSink(action.boardId, { original, thumb: null, pxW: size.width, pxH: size.height }, call.sentFrom, call.callId);
        } catch (error) {
          if (signal.aborted) throw error;
          return { ...base, outcome: 'refused', text: engineText(RT.boardShotFailed, lang)((error as Error)?.message ?? String(error)) };
        }
        if (!added) return { ...base, outcome: 'refused', text: engineText(RT.boardNone, lang) };
        if ('refused' in added) return { ...base, outcome: 'refused', text: engineText(added.refused, lang) };
        // Report the inserted card even if a dialog or abort blocks subsequent signals, preventing duplicate captures.
        const text = engineText(RT.boardShotAdded, lang)(added.cardId);
        try { return await finish(text); } catch { return { ...base, outcome: 'done', text }; }
      }
      case 'navigate': {
        if (action.action === 'reload-hard') return opUnsupported('reload-hard');
        if (action.url !== undefined) {
          const url = destination(call, action.url);
          if (typeof url !== 'string') return { ...url, tabId: id };
          const moved = (await ask('page.navigate', { url, waitUntil: 'load' }) as { documentId?: unknown }).documentId;
          // Invalidate old refs after navigation until reread. Keep reader history to protect refs from other conversations.
          if (scopedReads.delete(id)) documents.set(id, STALE_DOCUMENT);
          else if (typeof moved === 'string' && moved) documents.set(id, moved);
          else documents.delete(id);
          return await done('navigate');
        }
        if (action.action === 'back' || action.action === 'forward') {
          const delta = action.action === 'back' ? -1 : 1;
          const entry = await ask('page.evaluate', { expression: `navigation.entries().find(e => e.index === navigation.currentEntry.index + (${delta}))?.url` }) as { value?: string };
          if (!entry.value || !isWebUrl(entry.value) || !callAllows(call, entry.value)) return { ...base, outcome: 'refused', text: engineText(RT.outsideAddress, lang) };
        }
        const method = action.action === 'back' ? 'page.back' : action.action === 'forward' ? 'page.forward' : 'page.reload';
        await ask(method);
        return await done(action.action ?? 'reload');
      }
      case 'click': {
        if (action.selector) return unsupported('selector');
        const shot = shotScale.get(id)?.get(call.sessionId);
        if (!action.ref && !shot) return { ...base, outcome: 'refused', text: engineText(RT.needShot, lang) };
        if (!action.ref && (action.x === undefined || action.y === undefined)) return unsupported('click');
        if (!action.ref && shot && action.x !== undefined && action.y !== undefined) {
          if (action.x < 0 || action.y < 0 || action.x >= shot.imageW || action.y >= shot.imageH) {
            return { ...base, outcome: 'refused', text: engineText(RT.outsideImage, lang)(shot.imageW, shot.imageH) };
          }
          // Discard the capture scale if the URL or viewport dimensions changed.
          const now = (await ask('page.evaluate', { expression: VIEW_EXPRESSION }) as { value?: { url?: unknown; w?: unknown; h?: unknown } }).value;
          if (now?.url !== shot.url || now.w !== shot.viewW || now.h !== shot.viewH) return { ...base, outcome: 'stale', text: engineText(RT.shotStale, lang) };
        }
        const point = action.ref ? { ref: action.ref } : shot && action.x !== undefined && action.y !== undefined
          ? { x: action.x * shot.viewW / shot.imageW, y: action.y * shot.viewH / shot.imageH } : null;
        if (!point) return unsupported('click');
        const held = await riskApproval(call, tab, id, ask, scopedFresh, 'x' in point ? point : undefined);
        if (held) return held;
        await ask('page.click', { ...point, button: action.button ?? 'left', clickCount: action.double ? 2 : 1, ...expect('ref' in point ? refDocument : shot?.documentId) });
        return await done('click');
      }
      case 'type': {
        const held = await riskApproval(call, tab, id, ask, scopedFresh);
        if (held) return held;
        // Dispatch paste first and insert directly if unhandled. For HTML, try insertHTML at focus and fall back to text.
        const rich = action.html !== undefined;
        let plain = action.text ?? '';
        if (!plain && action.html !== undefined) {
          const pieces = htmlPieces(action.html);
          const stripped = pieces.join('').trim();
          const decoded = stripped.includes('&') ? (await ask('page.evaluate', { expression: decodeEntitiesExpression(pieces), ...expect(refDocument) }) as { value?: unknown }).value : stripped;
          plain = typeof decoded === 'string' ? decoded : stripped;
        }
        // For paste or HTML, focus the ref with empty text first. Pasting without a ref keeps current focus.
        if (!action.paste || action.ref) {
          const focusOnly = rich || action.paste;
          await typeInto({
            ...(action.ref ? { ref: action.ref, clear: !focusOnly } : {}),
            text: focusOnly ? '' : action.text,
            ...expect(refDocument),
          });
        }
        let handled = false;
        if (action.paste) {
          const sent = await ask('page.evaluate', { expression: pasteExpression(plain, action.html), ...expect(refDocument) }) as { value?: unknown };
          handled = sent.value === false;
        }
        if (!handled && (rich || action.paste)) {
          let inserted = false;
          if (rich) {
            const put = await ask('page.evaluate', { expression: `document.execCommand('insertHTML', false, ${JSON.stringify(action.html)})`, ...expect(refDocument) }) as { value?: unknown };
            inserted = put.value === true;
          }
          if (!inserted) await ask('page.type', { text: plain, ...expect(refDocument) });
        }
        acted = true;
        if (action.submit) await ask('page.press', { key: 'Enter', ...expect(refDocument) });
        return await done('type');
      }
      case 'press': {
        const parsed = parseKey(action.key, process.platform === 'darwin');
        if (!parsed) return { ...base, outcome: 'refused', text: engineText(RT.keyUnusable, lang)(action.key.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')) };
        if (parsed.clipboard) return { ...base, outcome: 'refused', text: engineText(RT.clipboardKey, lang) };
        const held = await riskApproval(call, tab, id, ask, scopedFresh);
        if (held) return held;
        await ask('page.press', { ...splitKey(action.key), ...expect() });
        return await done('press');
      }
      case 'fill': {
        // Clear text before typing (page.type clear), toggle only mismatched checks or radios and select options. Require page.select for multiple list values.
        const canSelect = connection.capabilities.includes('select');
        // Send the recorded field type when the extension can check it before execution to prevent filling the wrong field (field_changed).
        const checked = (element: ReadElement | undefined) => connection.capabilities.includes('field') ? expectFieldOf(element) : {};
        if (!canSelect && action.fields.some(field => field.values !== undefined)) return { ...base, outcome: 'refused', text: engineText(RT.chromeNeedsExtension, lang)('values') };
        // Return stale on document mismatch even within one origin to avoid using the previous document's checked state.
        const readElements = async (): Promise<ReadElement[] | null> => {
          const read = scopedReads.get(id)?.read ?? await ask('page.read', { maxChars: 1 }) as PageRead;
          return refDocument && read.documentId && read.documentId !== refDocument ? null : read.elements ?? [];
        };
        const changed = (): BrowserResult => ({ ...base, outcome: 'stale', ...(acted ? { acted, step } : {}), text: engineText(acted ? RT.chromeDocumentChangedAfterType : RT.chromeDocumentChanged, lang) });
        let elements = await readElements();
        if (!elements) return changed();
        const refused = (text: { readonly ko: string; readonly en: string }): BrowserResult => ({ ...base, outcome: 'refused', ...(acted ? { acted, step } : {}), text: engineText(text, lang) });
        for (const field of action.fields) {
          let element: ReadElement | undefined = elements.find(item => item.ref === field.ref);
          if (element && TOGGLE_ROLES.has(element.role)) {
            if (scoped && !scopedFresh) return scopedStale();
            if (field.value !== 'true' && field.value !== 'false') return refused(RT.boolValue);
            if (element.role === 'radio' && field.value === 'false') return refused(RT.radioNoUncheck);
            if ((element.checked === true) !== (field.value === 'true')) {
              await ask('page.click', { ref: field.ref, button: 'left', clickCount: 1, ...expect(refDocument) });
              acted = true;
              // Repeated fills of the same field in one request use the state after the click.
              const toggled: ReadElement = element;
              elements = elements.map((item): ReadElement => item === toggled ? { ...item, checked: field.value === 'true' } : item);
            }
            continue;
          }
          if (element && SELECT_ROLES.has(element.role)) {
            // Reread for older extensions that select by box because earlier fills may shift the layout. page.select uses refs.
            if (acted && !canSelect) {
              const again = await readElements();
              if (!again) return changed();
              elements = again;
              element = elements.find(item => item.ref === field.ref);
            }
            const wanted = field.values?.length ? field.values : field.value !== undefined ? [field.value] : [];
            // Use page.select by ref when supported, including multiple selection. Route inputs with a type to typing.
            if (element && element.type === undefined && canSelect) {
              if (!wanted.length) return refused(RT.selectNeedsValue);
              // Earlier changes may affect multiple, so check for incomplete selection below instead of filtering ahead.
              let selected: unknown;
              try {
                selected = (await ask('page.select', { ref: field.ref, values: wanted, ...expect(refDocument), ...checked(element) }) as { selected?: unknown }).selected;
              } catch (error) {
                // The extension returns bad_params for non-select comboboxes such as contenteditable. Handle those by typing below.
                if (errorOf(error).code !== 'bad_params') throw error;
                selected = undefined;
              }
              if (Array.isArray(selected)) {
                if (!selected.length) return refused(RT.selectNoMatch);
                acted = true;
                // Count every returned value, including duplicates, since each represents one selected match. Omit indices because visible labels cannot be paired with values.
                const count = selected.length;
                if (count < new Set(wanted).size) return { ...base, outcome: 'refused', acted, step, text: engineText(RT.chromeSelectPartial, lang)(wanted.length, count) };
                continue;
              }
            } else if (wanted.length > 1) {
              // Requests with values on older extensions have already been filtered out.
              return refused(RT.selectMultiple);
            }
            if (element?.box && element.type === undefined && !canSelect) {
              // Rereading preserves scoped boxes. Avoid positional selection after page changes or earlier fills.
              if (scoped && (acted || !scopedFresh)) return scopedStale();
              if (field.value === undefined) return refused(RT.selectNeedsValue);
              const picked = await ask('page.evaluate', { expression: selectExpression(element.box, field.value), ...expect(refDocument) }) as { value?: unknown };
              if (picked.value === 'no-option') return refused(RT.selectNoMatch);
              if (picked.value === 'ambiguous') return refused(RT.chromeSelectAmbiguous);
              if (picked.value === 'set') {
                acted = true;
                continue;
              }
            }
          }
          // Reject values outside lists because they would only clear text fields.
          if (field.values !== undefined) return refused(RT.selectMultiple);
          if (element?.type && VALUE_INPUTS.has(element.type) && !connection.capabilities.includes('values')) return { ...base, outcome: 'refused', ...(acted ? { acted, step } : {}), text: engineText(RT.chromeNeedsExtension, lang)(`${element.type} fill`) };
          await typeInto({ ref: field.ref, text: field.value ?? '', clear: true, ...expect(refDocument), ...checked(element) });
          acted = true;
        }
        return await done('fill');
      }
      case 'drag': {
        // Use manual input.mouse press, move and release. Endpoints use ref box centers, first selector match centers or capture pixel x/y.
        const ends: Array<{ x: number; y: number }> = [];
        const shot = shotScale.get(id)?.get(call.sessionId);
        // Identify the document before measuring endpoints and verify through the final move. On document_changed only release. Never press without a known document.
        const usesShot = [action.from, action.to].some(end => !end.ref && !end.selector);
        const shotDocument = usesShot ? shot?.documentId : undefined;
        if (refDocument && shotDocument && shotDocument !== refDocument) return { ...base, outcome: 'stale', text: engineText(RT.chromeDocumentChanged, lang) };
        // Reuse boxes from the document lookup for ref endpoints to avoid a second page read.
        let boxes: ReadElement[] | undefined;
        let dragDocument = refDocument ?? shotDocument;
        if (!dragDocument) {
          const read = scopedReads.get(id)?.read ?? await ask('page.read', { maxChars: 1 }) as PageRead;
          dragDocument = read.documentId;
          boxes = read.elements ?? [];
        }
        if (!dragDocument) return { ...base, outcome: 'stale', text: engineText(RT.chromeDocumentChanged, lang) };
        for (const end of [action.from, action.to]) {
          if (end.ref) {
            if (!boxes) {
              const read = scopedReads.get(id)?.read ?? await ask('page.read', { maxChars: 1 }) as PageRead;
              if (read.documentId !== dragDocument) return { ...base, outcome: 'stale', text: engineText(RT.chromeDocumentChanged, lang) };
              boxes = read.elements ?? [];
            }
            if (scoped && !scopedFresh) return scopedStale();
            const found = boxes.find(item => item.ref === end.ref);
            const box = found && !found.hidden ? found.box : undefined;
            if (!box) return { ...base, outcome: 'stale', text: engineText(RT.chromeDocumentChanged, lang) };
            ends.push({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
          } else if (end.selector) {
            const at = await ask('page.evaluate', { expression: `(() => { const e = document.querySelector(${JSON.stringify(end.selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`, ...expect(dragDocument) }) as { value?: { x?: unknown; y?: unknown } | null };
            if (typeof at.value?.x !== 'number' || typeof at.value.y !== 'number') return { ...base, outcome: 'refused', text: engineText(RT.chromeWaitMissed, lang) };
            ends.push({ x: at.value.x, y: at.value.y });
          } else if (end.x !== undefined && end.y !== undefined) {
            if (!shot) return { ...base, outcome: 'refused', text: engineText(RT.needShot, lang) };
            if (end.x < 0 || end.y < 0 || end.x >= shot.imageW || end.y >= shot.imageH) return { ...base, outcome: 'refused', text: engineText(RT.outsideImage, lang)(shot.imageW, shot.imageH) };
            ends.push({ x: end.x * shot.viewW / shot.imageW, y: end.y * shot.viewH / shot.imageH });
          } else return unsupported('drag');
        }
        const [from, to] = ends as [{ x: number; y: number }, { x: number; y: number }];
        const mouse = (params: Record<string, unknown>): void => current.notify(where.browserId, 'input.mouse', { tabId: where.tabId, ...params });
        // input.mouse notifications lack document checks. Verify with an empty expression before pressing and at each move.
        await ask('page.evaluate', { expression: 'true', ...expect(dragDocument) });
        mouse({ kind: 'move', ...from, button: 'none' });
        mouse({ kind: 'down', ...from, button: 'left', clickCount: 1 });
        acted = true;
        let held = from;
        try {
          for (let i = 1; i <= DRAG_STEPS; i += 1) {
            await pause(DRAG_STEP_MS, signal);
            signal.throwIfAborted();
            await ask('page.evaluate', { expression: 'true', ...expect(dragDocument) });
            held = { x: from.x + (to.x - from.x) * i / DRAG_STEPS, y: from.y + (to.y - from.y) * i / DRAG_STEPS };
            mouse({ kind: 'move', ...held, button: 'left' });
          }
        } finally {
          // Always release, using the last position on cancellation.
          mouse({ kind: 'up', ...held, button: 'left', clickCount: 1 });
        }
        await pause(DRAG_STEP_MS, signal);
        return await done('drag');
      }
      case 'upload': {
        // Use page.upload only with the upload capability. Paths point to temporary copies validated and created by the backend.
        // The extension advertises upload only with file URL access. Prompt to enable it for fileAccess false or update if absent.
    if (!connection.capabilities.includes('upload')) {
      return { ...base, outcome: 'refused', text: connection.fileAccess === false ? engineText(RT.chromeFileAccessOff, lang) : engineText(RT.chromeNeedsExtension, lang)('upload') };
    }
        // Register copies before sending since a lost reply may still mean success. Keep them until tab close in door.ts.
        if (!uploadCopies.hold(id, action.files)) throw { code: 'internal', message: 'upload copy record could not be saved' };
        await ask('page.upload', { ref: action.ref, files: action.files, ...expect(refDocument) }, 30_000).catch((error: unknown) => {
          // Release only this call's copies on definite pre-upload rejection. Keep them on uncertain outcomes such as timeouts or disconnects.
          if (UPLOAD_NOT_APPLIED.has(errorOf(error).code)) uploadCopies.unhold(id, action.files);
          throw error;
        });
        return await done('upload');
      }
      case 'hover':
        if (action.selector || !action.ref) return unsupported(action.selector ? 'selector' : 'hover');
        await ask('page.hover', { ref: action.ref, ...expect(refDocument) });
        return await done('hover');
      case 'scroll': {
        const amount = PAGE_SCROLL * Math.max(0.1, Math.min(action.pages ?? 1, 10));
        const direction = action.direction ?? 'down';
        const delta = action.ref && !action.direction ? {}
          : direction === 'up' ? { dy: -amount } : direction === 'left' ? { dx: -amount } : direction === 'right' ? { dx: amount } : { dy: amount };
        await ask('page.scroll', { ...(action.ref ? { ref: action.ref } : {}), ...delta, ...expect(refDocument) });
        return await done('scroll');
      }
      case 'wait': {
        const ms = Math.round((action.seconds ?? 5) * 1000);
        // Poll fixed expressions for selector and disappearance waits using Lair visibility rules. Reject ref disappearance because refs cannot resolve to DOM elements.
        if (action.selector || (action.gone && action.text)) {
          const expression = waitExpression(action.selector, action.text, action.gone === true);
          const deadline = Date.now() + ms;
          for (;;) {
            // Limit each request to the remaining wait with a 1-second minimum. Report request timeouts as wait timeouts.
            const probe = await ask('page.evaluate', { expression, ...expect() }, Math.max(1000, deadline - Date.now())).catch((error: unknown) => {
              if (errorOf(error).code !== 'timeout') throw error;
              return null;
            }) as { value?: unknown } | null;
            // Late replies cannot establish that the condition held before the deadline.
            const late = Date.now() > deadline;
            if (probe?.value === true && !late) return await finish(engineText(RT.chromeWaitMatched, lang));
            if (!probe || late || Date.now() >= deadline) return { ...base, outcome: 'timeout', text: engineText(RT.chromeWaitMissed, lang) };
            await pause(WAIT_POLL_MS, signal);
            signal.throwIfAborted();
          }
        }
        if (action.gone) return opUnsupported('gone');
        const conditional = Boolean(action.text || action.ref);
        const result = await ask('page.wait', conditional ? { text: action.text, ref: action.ref, timeoutMs: ms } : { ms }, ms + 5000) as { matched?: boolean };
        if (!conditional) return await finish(engineText(RT.chromeWaited, lang));
        if (result.matched !== true) return { ...base, outcome: 'timeout', text: engineText(RT.chromeWaitMissed, lang) };
        return await finish(engineText(RT.chromeWaitMatched, lang));
      }
      case 'evaluate': {
        if (!tab.lairOwned && !tab.transferred) return { ...base, outcome: 'refused', text: engineText(RT.evalUserTab, lang) };
        const result = await ask('page.evaluate', { expression: action.expression, awaitPromise: true, ...expect() }) as { value?: unknown };
        return { ...base, outcome: 'done', acted: true, step, text: cut(redactAgentText(JSON.stringify(result.value ?? null) ?? 'null')) };
      }
      case 'close':
        if (!tab.lairOwned) return { ...base, outcome: 'refused', text: engineText(RT.userTabNoClose, lang) };
        await ask('tabs.close');
        forgetChromeTab(id);
        return { ...base, outcome: 'done', acted: true, step, text: step.label };
      case 'logins':
        return await chromeLogins(call, id, tab.url);
      case 'fill-login': {
        // Set acted for any inserted text, even if only the username was entered or an exception followed, to record the action.
        const filled = await chromeFillLogin(call, id, tab.url, async (method, params = {}) => {
          // Login fill performs a full read that renumbers from e1. Invalidate scoped AI refs until reread.
          if (method === 'page.read' && scopedReads.delete(id)) documents.set(id, STALE_DOCUMENT);
          const value = await ask(method, { ...params, ...expect() });
          if (method === 'page.type') acted = true;
          return value;
        }, tokens, connection.capabilities.includes('fields'), connection.capabilities.includes('field'));
        return filled.outcome === 'done' ? { ...await finish(filled.text), acted: true, step } : acted ? { ...filled, acted, step } : filled;
      }
      default:
        return opUnsupported(action.op);
    }
  } catch (error) {
    const { code, message } = errorOf(error);
    if (signal.aborted) return { ...base, outcome: 'cancelled', ...(acted ? { acted, step } : {}), text: engineText(RT.cancelledCommand, lang) };
    if (code === 'dialog_open') {
      const dialog = (error as { data?: TabInfo['dialog'] }).data;
      return { ...base, outcome: 'dialog', ...(acted ? { acted, step } : {}), text: dialogText(call, dialog, message) };
    }
    if (action.op === 'console' && code === 'unknown_method') {
      noConsole.add(connection);
      return consoleUnsupported();
    }
    // Withhold the ref because another read may have renumbered it during this action.
    if (code === 'refs_renumbered') return { ...base, outcome: 'stale', ...(acted ? { acted, step } : {}), text: engineText(RT.chromeRefsReadElsewhere, lang) };
    if (code === 'document_changed') {
      // Keep a mismatching marker to prevent retries without document validation before rereading.
      documents.set(id, STALE_DOCUMENT);
      return { ...base, outcome: 'stale', ...(acted ? { acted, step } : {}), text: engineText(acted ? RT.chromeDocumentChangedAfterType : RT.chromeDocumentChanged, lang) };
    }
    if (code === 'field_changed') {
      // The field type changed since reading. Keep a mismatch marker as for document changes to prevent reuse until reread.
      documents.set(id, STALE_DOCUMENT);
      return { ...base, outcome: 'stale', ...(acted ? { acted, step } : {}), text: engineText(acted ? RT.chromeFieldChangedAfterType : RT.chromeFieldChanged, lang) };
    }
    // A date, time, color or range field rejected the value (bad_params with {type, expected, value}). The extension skips values Chrome would clear, round or clamp.
    // Page reversions after insertion look identical, so report a possible change via acted.
    if (code === 'bad_params' && lockedField) return { ...base, outcome: 'refused', ...(acted ? { acted, step } : {}), text: engineText(RT.chromeFieldLocked, lang) };
    const notTaken = code === 'bad_params' && (action.op === 'fill' || action.op === 'type') ? (error as { data?: { type?: unknown; expected?: unknown; value?: unknown } }).data : undefined;
    if (notTaken && typeof notTaken.type === 'string' && typeof notTaken.expected === 'string') {
      return { ...base, outcome: 'refused', acted: true, step, text: engineText(RT.chromeValueNotTaken, lang)(notTaken.type, notTaken.expected, typeof notTaken.value === 'string' ? notTaken.value : '') };
    }
    if (code === 'tab_hidden') {
      return { ...base, outcome: 'refused', ...(acted ? { acted, step } : {}), text: engineText(lairWindow ? RT.chromeTabHiddenLair : RT.chromeTabHiddenUser, lang) };
    }
    if (code === 'no_tab') { forgetChromeTab(id); return { ...base, outcome: 'refused', ...(acted ? { acted, step } : {}), text: engineText(RT.chromeTabGone, lang) }; }
    return { ...base, outcome: 'refused', ...(acted ? { acted, step } : {}), text: engineText(RT.chromeFailed, lang)(code, message) };
  }
}
