// Central UI state. Each window has one list, header and composer. Panes only display conversations.
// The backend owns execution order and persistence. The UI renders snapshots and makes requests using only request IDs and draft versions.
import { ENGINE_LABELS, TURN_WINDOW, type ApprovalMode, type Compaction, type Delegation, type DocStateView, type EngineId, type HandoffPlan, type Session, type SessionState, type SessionSummary, type SessionUsage, type Snapshot, type Turn, type TurnStatus } from '../shared/contracts.js';
import { localRead } from './local-diff.js';
import { engineIdOf } from './engine-label.js';
import { isEngineOn } from '../logic/engines.js';
import { budgetDefaultSize } from '../logic/budget-display.js';
import { Drafts } from './drafts.js';
import { confirmDialog, toast } from './modals.js';
import {
  dividerPx, loadLayout, migrateScreen, saveLayout,
  type SavedLayout, type SavedTerminal,
} from './pane-tree.js';
import {
  autoPaneTree, canon, createLeaf, leaves, MAX_LEAVES, boxAtPath, pathToLeaf, PANE_MIN_H, PANE_MIN_V, removeLeaf, siblingFirstLeaf, splitLeaf, splitSizes, swapLeaves,
  dockFits, dockNewFits, equalizeSizes, growTree, leavesFitBox, moveLeaf, treeFingerprint, treeRequiredHeight, treeRequiredWidth, withSplitSizes,
  type DockEdge, type SplitDir, type TreeNode,
} from '../logic/pane-layout-tree.js';
import { paneGridBox } from './pane-move.js';
import { homeProject, insideFolder } from './project-paths.js';
import { hostSupports } from './host-features.js';
import { GUEST_FEATURE_ACCOUNTS_V2, GUEST_FEATURE_SESSION_PROJECT, GUEST_FEATURE_START_PICK } from '../remote/shared.js';
import { NO_FOLDER_CHATS_DIR, NO_FOLDER_LEGACY_DIR } from '../shared/no-folder-names.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { busyTerminals, disposeTerminal, newEngineTerminalState, newTerminalState, setTerminalVisible, type TerminalState } from './terminal.js';
import { parkShell, shellEnded, takeParkedShell } from './shell-terminals.js';
import { setTerminalDest } from '../logic/set-terminal-dest.js';
import { messageOf } from './util.js';
import { t as workMiscText } from '../shared/i18n/work-misc.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { t as commonText } from '../shared/i18n/common.js';
import { wireLocal } from '../shared/i18n/wire.js';
import type { BudgetSize } from '../shared/request-budget.js';
import type { ArchiveProblem } from '../shared/requests/archive.js';
import { ATTACHMENTS_PER_REQUEST, type SessionRun, type SessionRunBlock } from '../shared/session-run.js';
import { hostScoped } from './storage-scope.js';
import { withoutReloadPreserved } from './reload-intent.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';
import { isWebClient } from './web-notify.js';
import { OLDER_ID_SEPARATOR, RECORD_DIFF_KNOWN_MAX, TURN_DIFF_KNOWN_MAX, type RecordDiffKnown, type RecordScopeRequest } from '../shared/turn-diff.js';
import { localBridge } from './local-bridge.js';
import type { ChangeStamp, ChangeStamped, SessionEdit, SessionEditResult } from '../shared/change-stamp.js';
import { restoreSnapshot, snapshotKnownOf } from './snapshot-diff.js';
import { bumpPaneAssignment, clearPending as clearNavPending, invalidateNav, navIds, notePendingFrom, recordNav, setNavProbe, takePendingFrom } from './session-history.js';

/** Last sidebar selection. '' means conversations. Independent of pane layout. Only migrateScreen in pane-tree.ts uses it to choose the initial legacy layout. */
const WORKSPACE_KEY = hostScoped('lair-next.workspace');
function readWorkspace(): string {
  try { return localStorage.getItem(WORKSPACE_KEY) ?? ''; } catch { return ''; }
}
function saveWorkspace(id: string) {
  try { if (id) localStorage.setItem(WORKSPACE_KEY, id); else localStorage.removeItem(WORKSPACE_KEY); } catch { /* Fall back to conversations next time if storage fails. */ }
}

/** A group of body elements and its key. */
export interface NodeGroup { key: string; nodes: HTMLElement[] }

/**
 * Keep request elements from the date divider through additional instructions, the reply bubble, and delegation cards and compaction rows
 * in separate groups. Rebuild only changed groups. Cache visible reply text to update only the body on append. nodes concatenates all three in order.
 */
export interface TurnNodes { head: NodeGroup; reply: NodeGroup & { text: string }; tail: NodeGroup; nodes: HTMLElement[] }

/** New conversation destination. No projectId means unassigned. Use folderId for organization if supplied, otherwise the backend chooses the default. */
/** noFolder starts without a working directory. path is only a terminal and file browser placeholder. Omit it from creation and persistence since reopening uses the same default. */
export interface NewChatDest { projectId?: string; path: string; folderId?: string; noFolder?: true }

/**
 * Sent question pin. known holds existing request and inserted instruction IDs while pending, then becomes null after alignment at top.
 * held indicates active pinning. After user release, retain only top and padding until padding reaches zero.
 */
export interface SentPin { sessionId: string; known: ReadonlySet<string> | null; top: number; held: boolean;
  /** Pinned user bubble's data-msg-id. Compute padding from its current position. Null before alignment or for older restores. */
  msgId: string | null }

/**
 * Rendering, scroll listeners and resize observers mutate pane display state directly. state.ts only resets or cleans it up and never bases decisions on it.
 * Other fields declared directly on Pane hold conversation state. Change them only through state.ts functions.
 */
export interface PaneDisplay {
  /** Restart record expanded in this pane. Collapse earlier requests unless this is the latest restart. */
  expandedRestart: string;
  host: HTMLElement | null;
  /** Last full body render key. Clearing it forces even per-request fragments to rerender next time. */
  renderedKey: string;
  /** Inputs last used for renderedKey. Compare objects by identity and primitives by value to skip building a large key when unchanged. Ignore if renderedKey is empty. */
  renderedInputs: readonly unknown[] | null;
  /** Rendered body fragments and keys per request. Reuse groups with matching keys. */
  turnNodes: Map<string, TurnNodes>;
  /** Trailing compaction rows and pending bubbles with render keys by message ID. */
  rowNodes: Map<string, { key: string; node: HTMLElement }>;
  /** Request ID while navigation to an older request refetches a wider recent window, otherwise 0. */
  turnsWait: number;
  /** Follow new content near the bottom and pause when the user scrolls up to read. */
  follow: boolean;
  /** Last automatic scroll position. panes.ts disables following only above this position. Update on every scroll to bottom. */
  followTop: number;
  /**
   * Sending sets known to existing IDs. Rendering aligns the new, previously unknown user bubble with the pane top,
   * clears known and holds the aligned top. Null when absent. Change only via setSentPin in state.ts called by sent-pin.ts.
   */
  sentPin: SentPin | null;
  /** Extra bottom padding in pixels for pinning. Keep after release to avoid scroll jumps and reset to zero on returning to the bottom. */
  sentRoom: number;
  /** Disconnect scroll monitoring when the pane disappears. */
  dispose?: () => void;
}

export interface PaneScrollMemory {
  top: number;
  follow: boolean;
  sessionId: string | null;
  anchor?: { id: string; off: number };
  turnLimit: number;
  jumpAt: number;
  prior?: string[];
  expandedRestart: string;
  sent?: { room: number; pin: SentPin };
}

export interface Pane extends PaneDisplay {
  id: string;
  sessionId?: string;
  /** New conversation pane showing the start screen when alone or an empty pane prompt in splits. */
  showingNew: boolean;
  /** Start a temporary conversation in this pane. Independent per pane and meaningful only while showingNew. */
  newTemporary?: boolean;
  /** Per-pane new conversation draft, valid only while showingNew. app.newChat.text holds only text left by closed panes. */
  newText?: string;
  /** Per-pane engine, model, account, reasoning effort, speed and issue choices. newChoice initializes on first read. Valid only while showingNew. */
  newChoice?: NewChoice;
  /**
   * Capture the destination project, physical directory and sidebar folder when opening this new chat pane. Sidebar changes do not reset it.
   * Changing the working location affects only this pane. Clear the destination when creating the conversation
   * or leaving the new conversation pane.
   */
  dest?: NewChatDest;
  /** Validate restored projects and folders against initial state. If missing, choose from the sidebar then. */
  destUnchecked?: boolean;
  session: Session | null;
  lockReason: string;
  /** A working directory problem locks this conversation and allows moving it elsewhere. */
  relocatable: boolean;
  /** The next handoff omits earlier requests due to limits and can include a generated summary. */
  handoffPlan: HandoffPlan | null;
  /** Additional instructions can be inserted into this pane's current run. */
  steerable: boolean;
  /** Backend permissions for conversation execution and attachments. Null for older hosts. */
  run: SessionRun | null;
  ticket: number;
  /** Recent request count rendered in the body. Reset to default when opening another conversation. */
  turnLimit: number;
  /** IDs of earlier requests omitted from the received window, oldest first. */
  olderTurnIds: string[];
  /**
   * When navigating to an older request, fetch only its surrounding range separately. While present, render these requests
   * in place of the recent window while continuing to receive recent state. Fetch once because all requests are complete.
   */
  anchor: Turn[] | null;
  /**
   * Delegation and compaction records fetched with the earlier range. Use only while the host's scoped state (recordScope) excludes that range.
   * Once recordScope.anchor matches the current earlier range, clear these records and render only pane state arrays to reflect deletions and status changes.
   * Keep and discard with the earlier requests. Clear when closing the range or switching conversations.
   */
  anchorRecords: { delegations: Delegation[]; compactions: Compaction[] } | null;
  /** Whether the last pane response included recordScope for delegation and compaction. Determines whether to refetch after changing the earlier range. */
  recordScoped: boolean;
  /** Earlier range key (first and last request IDs) sent with the last state request, or null without a range. Prevents repeated requests for the same range. */
  recordAsked: string | null;
  /** Request ID for the earlier range being fetched. Coalesce repeated navigation to the same target. */
  anchorLoading: { ids: string[]; ticket: number; veil?: boolean } | null;
  /** Conversation load failure reason, or null if loading has not failed. */
  loadFailed: string | null;
  /** Why this archived conversation cannot be read. Absent otherwise. */
  archiveProblem?: ArchiveProblem;
  /** Total usage for this conversation reported in received state. */
  usage: SessionUsage | null;
  /** Document read status by attachment ID from Snapshot.documents. Transient display state. */
  documents?: Record<string, DocStateView>;
  /** Shell terminal for a terminal pane. Terminal panes never open conversations. */
  terminal?: TerminalState;
  /** Run one state request per pane at a time. If notified during a request, fetch current state once more afterward. */
  refreshing: Promise<void> | null;
  refreshTicket: number;
  refreshAgain: Promise<void> | null;
  /** The next batched request needs full state because a notification lacked an ID. */
  refreshFull: boolean;
  /** Change sequence included in the last state applied here. Clear on conversation switch. */
  stamp?: ChangeStamp;
  /** Highest sequence and presence of unsequenced notifications the next batched request must cover. */
  refreshWant?: RefreshWant;
  /** Notifications accumulated while batching reply fragments, consumed when paceTimer expires. */
  paceWant?: RefreshWant;
  /** Unfocused pane updated only from lightweight responses without drafts. Sync drafts from full state on focus. */
  draftStale: boolean;
  /** Count lightweight updates setting the flag so an earlier full request cannot clear a later flag. */
  draftMark: number;
  /** Reply fragment batching timer and start time of the last fetch. */
  paceTimer: ReturnType<typeof setTimeout> | undefined;
  pacedAt: number;
  /** Scheduled paceTimer expiry. On focus, compare remaining delay with the new interval. */
  paceDue?: number;
  /** Renderer cost of lightweight updates in milliseconds, exponentially averaged. Reset on conversation or request change. */
  paceCost?: { sessionId: string; turnId: string; cost: number };
}

/** budgetSize selected at send time. Include even a single unit. Missing size means unknown and opens with the default. Bind to the request ID and reuse on retry. */
export interface PendingSend { requestId: string; text: string; draftRevision: number; attachmentIds: string[]; budgetSize?: BudgetSize;
  /** Omit missing additional folders when sending. Reuse the same value for retries. */
  omitMissingFolders?: true;
  /** Said in voice chat. */
  spoken?: true }

/** Send definitively rejected for missing additional folders. Show message and an option to omit them above the input while text stays unchanged. */
export interface FolderHold { sessionId: string; message: string; text: string }

/** Initial recent request count per pane and increment for each Show more. */
export { TURN_WINDOW };

export const app = {
  snapshot: null as Snapshot | null,
  /**
   * Sidebar selection. '' means conversations, otherwise the selected project ID. Only the sidebar list and tree change.
   * Keep pane layout, focus, right panel and new conversation defaults unchanged on the single screen.
   */
  workspace: readWorkspace(),
  /** All panes on the screen in layout tree order, left and top first. */
  panes: [] as Pane[],
  /** Split tree allowing horizontal or vertical splits of any pane up to the pane limit. */
  tree: null as TreeNode | null,
  /** Pane enlarged by double-clicking its title. Transient display state leaves the layout intact. */
  soloId: null as string | null,
  /** Fit available width by hiding trailing panes first without changing layout. */
  display: { width: 0, leafIds: null as string[] | null, requiredIds: null as string[] | null, narrow: false, resetHysteresis: false },
  focusedId: 'pane-1',
  /** Previously focused pane for keyboard navigation, or '' if none. focusPane updates on each focus change. Never persisted. */
  previousFocusedId: '',
  /** Last selected chat pane. Open conversations here when a terminal pane is selected. */
  lastChatId: '',
  backendUnavailable: false,
  backendFailure: '',
  restarting: false,
  workspaceSaving: false,
  workspaceChoosing: false,
  retryingSave: false,
  metadataBusy: false,
  preparingClose: false,
  creating: false,
  sidebarOpen: false,
  search: '',
  panel: null as null | 'library' | 'materials' | 'file' | 'browser',
  engineChecking: false,
  notificationsSaving: false,
  relocating: false,
  /** Conversation awaiting acceptance of a handoff summary request */
  summarizing: new Set<string>(),
  /** Conversation awaiting acceptance of a restart from here */
  restartBusy: new Set<string>(),
  userMcpSaving: false,
  autoCompactSaving: false,
  /** Saving the AI restart and continue setting */
  /** Saving the separate output folder setting */
  outputFolderSaving: false,
  /** Saving delegation settings or displaying the opt-in prompt */
  delegationSaving: false,
  delegationConsent: false,
  /** Return to the library when closing a viewer opened there. */
  libraryOpen: false,
  /** Return to work materials when closing a viewer opened there. Independent of libraryOpen. */
  materialsOpen: false,
  /** Input and choices before a conversation exists. Transfer to its draft on creation. */
  // New conversation engine and model selected in the model button popover.
  // chosen indicates an explicit selection for this conversation. Otherwise follow new conversation defaults.
  /**
   * account identifies an additional account for the new conversation. Omission uses the engine login.
   * accountPicked indicates an explicit composer selection, including engine login. If this engine has no default (null),
   * newChatAccount requires either this flag or an account to send.
   */
  newChat: { text: '', projectPath: '', engine: 'codex' as EngineId, model: 'gpt-6-astra', account: undefined as string | undefined, accountPicked: false, effort: null as string | null, chosen: false,
    /** Speed tier ID selected for this new conversation. Null uses the engine default. New conversation defaults omit speed. */
    speed: null as string | null,
    /** Pending issue for a chat started from an issue. Record via link-issue and clear once the first send creates the conversation. */
    issue: undefined as { folder: string; number: number; } | undefined,
  },
  pending: new Map<string, PendingSend>(),
  /** Composer budget sizes differing from defaults, keyed by budgetChoiceKey (conversation ID or pane:<id> for new chats). */
  budgetChoice: new Map<string, BudgetSize>(),
  sending: new Set<string>(),
  /** Single missing-folder rejection notice. Clear on conversation switch or text edit. */
  folderHold: null as FolderHold | null,
  /** Conversation whose next request uses omitMissingFolders after choosing to send without missing folders */
  omitMissingFolders: new Set<string>(),
  stopping: new Set<string>(),
  /** Send cancellation flag by conversation ID or pane:<id> for first sends. send() checks after each await and clears it when the attempt ends. */
  cancelSend: new Set<string>(),
  attachmentBusy: new Set<string>(),
  responding: new Set<string>(),
  approvalErrors: new Map<string, string>(),
  /** Multi-send maps pane IDs to conversation IDs at selection time. Multi-send mode requires at least two panes. Mutate only in this file. */
  multiPanes: new Map<string, string>(),
  /** Increment the generation on every selection change. Dictation captures it at start and skips insertion if it changes. */
  multiGeneration: 0,
  /** Settings chat IDs with the topic chip row expanded above the composer. UI state only, never stored in conversations. */
  settingsTopicsOpen: new Set<string>(),
};

const hooks = { render: () => {}, syncComposer: () => {}, renderSession: (_panes: Pane[]) => {}, renderDraft: () => {},
  onPeekChange: () => {},
  /** Receive multi-send input. Returning true leaves drafts untouched. Bound by multi-send.ts. */
  multiDraft: undefined as ((text: string, pane: Pane, wasMulti: boolean) => boolean) | undefined };
/** Bind a hook at the start of rememberDraft. Pass undefined to unbind. */
export function setMultiDraftHook(hook: ((text: string, pane: Pane, wasMulti: boolean) => boolean) | undefined) { hooks.multiDraft = hook; }
export function setRenderHooks(render: () => void, syncComposer: () => void, renderSession: (panes: Pane[]) => void, renderDraft: () => void, onPeekChange: () => void) {
  hooks.render = render; hooks.syncComposer = syncComposer; hooks.renderSession = renderSession; hooks.renderDraft = renderDraft;
  hooks.onPeekChange = onPeekChange;
}
let resetGrid: (fresh?: readonly Pane[]) => void = () => {};
/** Bind the panes.ts function that rebuilds the grid next render when only ratios change. */
export function bindGridReset(reset: typeof resetGrid) { resetGrid = reset; }
let peekTerminal: (sessionId: string) => boolean = () => false;
/** Bind panes.ts tryPeek for temporary engine terminal conversation previews. Return true if opened. */
export function bindTerminalPeek(open: typeof peekTerminal) { peekTerminal = open; }
let shellPeek: (terminal: TerminalState) => boolean = () => false;
export function bindShellPeek(open: typeof shellPeek) { shellPeek = open; }
/** How a user action opens a new chat. dest comes from a sidebar folder; keepChoice keeps the selected engine and model. */
type NewChatOpen = { temporary: boolean; dest?: NewChatDest; keepChoice?: boolean };
let peekNewChat: (open: NewChatOpen) => boolean = () => false;
/** Bind the panes.ts function that previews an unsent new chat outside the set. Return true if opened. */
export function bindNewChatPeek(open: typeof peekNewChat) { peekNewChat = open; }
/** Whether to clear panel memory on explicit close or message navigation, or preserve it when the library hides the viewer. */
export type FilePanelMemory = 'remember' | 'forget';
/** Callbacks before closing or replacing the right file viewer. Panel memory captures the view immediately before hiding. */
const leaveFileHooks: ((next: typeof app.panel, memory: FilePanelMemory) => void)[] = [];
/** Register a hook. Optionally call the returned function to remove it. */
export function onLeaveFilePanel(hook: (next: typeof app.panel, memory: FilePanelMemory) => void): () => void {
  leaveFileHooks.push(hook);
  return () => { const at = leaveFileHooks.indexOf(hook); if (at >= 0) leaveFileHooks.splice(at, 1); };
}
/** Before changing app.panel, notify only when leaving the file viewer or browser panel. next is null on close. */
export function leavingPanel(next: typeof app.panel, memory: FilePanelMemory = next === 'library' ? 'remember' : 'forget') {
  if ((app.panel === 'file' || app.panel === 'browser') && next !== app.panel) for (const hook of [...leaveFileHooks]) hook(next, memory);
}

/** Single screen's new conversation input and choices, shaped like app.newChat. */
type NewChatState = typeof app.newChat;
/** One new pane's choices, equivalent to app.newChat without text or default path. */
export type NewChoice = Omit<NewChatState, 'text' | 'projectPath'>;

/** All panes on the single screen for enforcing one pane per conversation and counting engine terminals. No hidden workspaces. */
export function allPanes(): Pane[] {
  return app.panes;
}

/** Workspace name for notifications. */
export function workspaceLabel(id: string): string {
  if (!id) return workMiscText('workMisc.state.chat');
  const project = app.snapshot?.projects.find(item => item.id === id);
  return project ? workMiscText('workMisc.state.projectOf', { name: project.name }) : workMiscText('workMisc.state.project');
}

/** Conversation workspace from stored homeProject, falling back to the conversations tab. */
export function homeWorkspace(sessionId: string): string {
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  return summary ? homeProject(summary, app.snapshot?.projects ?? [], app.snapshot?.worktrees)?.id ?? '' : '';
}

const showsSession = (pane: Pane, sessionId: string) =>
  (!pane.showingNew && !pane.terminal && pane.sessionId === sessionId) || pane.terminal?.sessionId === sessionId;

/**
 * Find the pane showing a conversation in the current set only. Ignore other sets' parked panes and saved layouts. openSession handles switching via setsLink.
 * Return undefined if absent.
 */
export function paneShowing(sessionId: string): Pane | undefined {
  return app.panes.find(pane => showsSession(pane, sessionId));
}

/** Cache navigation history existence checks. Clear when the snapshot.sessions array reference changes and populate only history IDs in one pass on first lookup. */
let liveSessions: SessionSummary[] | null = null;
let liveChecked = new Map<string, boolean>();

// session-history.ts uses this interface for pane and conversation state during back and forward navigation. Treat no conversations as live before initial state.
setNavProbe({
  paneExists: paneId => app.panes.some(pane => pane.id === paneId),
  isChatPane: paneId => app.panes.some(pane => pane.id === paneId && !pane.terminal),
  sessionLive: sessionId => {
    const list = app.snapshot?.sessions;
    if (!list) return false;
    if (list !== liveSessions) {
      liveSessions = list; liveChecked = new Map();
      // Scan once for up to 100 history IDs to avoid building a Set of all conversations.
      const wanted = navIds();
      for (const id of wanted) liveChecked.set(id, false);
      for (const item of list) if (wanted.has(item.id)) liveChecked.set(item.id, true);
    }
    const known = liveChecked.get(sessionId);
    if (known !== undefined) return known;
    // Look up and cache each ID added to history after the scan only once.
    const found = list.some(item => item.id === sessionId);
    liveChecked.set(sessionId, found);
    return found;
  },
  currentSet: () => setsLink?.currentSetId() ?? '',
  // Skip restoring conversations already open in other sets too.
  shownInOtherPane: (sessionId, paneId) =>
    app.panes.some(pane => pane.id !== paneId && showsSession(pane, sessionId)) || Boolean(setsLink?.heldInOtherSet(sessionId)),
  apply: (paneId, sessionId) => {
    const pane = app.panes.find(item => item.id === paneId);
    if (pane) applyPaneSession(pane, sessionId);
  },
  focus: paneId => {
    const pane = app.panes.find(item => item.id === paneId);
    if (pane) focusOpenPane(pane);
  },
});

let renderQueued = false;
export function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => {
    renderQueued = false;
    if (sessionFrame) {
      cancelAnimationFrame(sessionFrame);
      sessionFrame = 0;
      sessionDirty.clear();
    }
    hooks.render();
  });
}

/**
 * On draft status changes (saving, failure or conflict), repaint only the composer hint and disconnect banner.
 * Skip when a scheduled full render already covers them.
 */
let draftRenderQueued = false;
function scheduleDraftRender() {
  if (draftRenderQueued) return;
  draftRenderQueued = true;
  queueMicrotask(() => { draftRenderQueued = false; if (!renderQueued) hooks.renderDraft(); });
}

/**
 * Batch panes receiving individual conversation state and repaint only those panes.
 * Skip when a scheduled full render already covers every pane.
 */
const sessionDirty = new Set<Pane>();
let sessionRenderQueued = false;
let sessionFrame = 0;
function renderDirtySessions() {
  sessionFrame = 0;
  sessionRenderQueued = false;
  const panes = [...sessionDirty].filter(item => livePane(item) && !item.showingNew);
  sessionDirty.clear();
  if (!renderQueued && panes.length) hooks.renderSession(panes);
}

function scheduleSessionRender(pane: Pane, batch: boolean) {
  sessionDirty.add(pane);
  if (sessionRenderQueued) return;
  // Batch only restore and bulk query responses per frame. Normal switches and live updates proceed immediately.
  if (batch && !document.hidden) {
    if (!sessionFrame) sessionFrame = requestAnimationFrame(renderDirtySessions);
    return;
  }
  if (sessionFrame) cancelAnimationFrame(sessionFrame);
  sessionFrame = 0;
  sessionRenderQueued = true;
  queueMicrotask(renderDirtySessions);
}

/**
 * Check list membership before potentially opening deleted conversations from pending items, message navigation or continuation.
 * Allow opening until the list arrives.
 */
export function sessionExists(id: string): boolean {
  return !app.snapshot || app.snapshot.sessions.some(session => session.id === id);
}

// One window-wide owner manages draft versions and unsaved input.
export const drafts = new Drafts(async (id, text, revision) => {

  if (app.backendUnavailable) throw new Error(workMiscText('workMisc.state.draftBackendDown'));
  // Never send to the host without full remote guest permissions. Keep text in memory and verify the latest version before saving once full access returns.
  if (!inputOpen()) throw new Error(inputBlockReason());
  // After access returns, fetch the remote computer's latest draft version and finish conflict checks before saving. Never overwrite with an old version.
  // Keep saves pending if verification fails and repeat verification on retry.
  if (draftRecheck.has(id)) { draftRecheckHook?.(id); throw new Error(workMiscText('workMisc.state.draftRecheck')); }
  return window.lair.saveDraft(id, text, revision);
}, () => {
  scheduleDraftRender();
  // The web bridge uses this single check for the unsaved draft indicator.
  window.dispatchEvent(new CustomEvent('lair-drafts-unsaved', { detail: { ids: drafts.unsavedIds() } }));
});

/** Drafts awaiting latest version verification before saving. */
const draftRecheck = new Set<string>();
let draftRecheckHook: ((id: string) => void) | null = null;
export function holdDraftForRecheck(id: string) { draftRecheck.add(id); }
export function releaseDraftRecheck(id: string) { draftRecheck.delete(id); }
export function draftNeedsRecheck(id: string) { return draftRecheck.has(id); }
export function onDraftRecheckRetry(hook: (id: string) => void) { draftRecheckHook = hook; }

/** IDs of drafts with unsaved text, including drafts left behind after switching conversations. */
export function unsavedDraftIds(): string[] {
  // Count from draft memory directly. Even if another device deletes a conversation from lists and panes, keep text until copied or discarded.
  return drafts.unsavedIds();
}

/**
 * All unsaved text including open and inactive conversation drafts, new chats and terminal input. Share this list for exit prompts, copying and rechecking after permission restoration.
 */
export function unsavedTexts(): string[] {
  const texts: string[] = [];
  const add = (text: unknown) => { if (typeof text === 'string' && text.trim()) texts.push(text); };
  for (const id of unsavedDraftIds()) add(drafts.get(id)?.text);
  for (const item of newChatTexts()) add(item);
  for (const pane of allPanes()) add(pane.terminal?.draft);
  // Exclude text protected by the one-time language switch recovery bundle because reload-intent.ts restores it after reload.
  return withoutReloadPreserved(texts);
}

let paneCounter = 0;
export type SetSwitchSource = 'human' | 'ai' | 'automatic';
/**
 * initPaneSets in pane-sets.ts supplies callbacks to avoid circular imports from state.ts.
 * reservedIds prevents collisions with saved layouts and parked panes in other sets. claimTerminal retrieves the same engine terminal pane parked elsewhere.
 */
let setsLink: { resizeAuto(width: number, height: number): void; markManual(): void; isManualSet(id: string): boolean; reservedIds(): Iterable<string>; claimTerminal(sessionId: string): Pane | null; revealInOtherSet(sessionId: string, source: SetSwitchSource): boolean; heldInOtherSet(sessionId: string): boolean; currentSetId(): string; activeSetMark(): { setId: string; base?: string } | null; layoutSaved(): void; closeChild(sessionId: string): void } | null = null;
export function resizeAutoLayout(width: number, height: number) { setsLink?.resizeAuto(width, height); }
export function markManualLayout() { setsLink?.markManual(); }
function autoLayout() { return setsLink && !setsLink.isManualSet(setsLink.currentSetId()); }
export function linkPaneSets(link: typeof setsLink) { setsLink = link; }
/** ID distinct from current panes. The grid uses IDs to decide when to rebuild. */
function nextPaneId(reserve = true): string {
  const used = new Set(allPanes().map(pane => pane.id));
  for (const id of setsLink?.reservedIds() ?? []) used.add(id);
  let number = paneCounter;
  let id: string;
  do {
    id = `pane-${++number}`;
  } while (used.has(id));
  if (reserve) paneCounter = number;
  return id;
}

function makePane(showingNew: boolean, id: string): Pane {
  return { id, showingNew, ...(showingNew ? { dest: openingDest() } : {}), session: null, lockReason: '', relocatable: false, handoffPlan: null, expandedRestart: '', steerable: false, run: null, ticket: 0, host: null, renderedKey: '', renderedInputs: null,
    turnLimit: TURN_WINDOW, turnNodes: new Map(), rowNodes: new Map(), olderTurnIds: [], anchor: null, anchorRecords: null, recordScoped: false, recordAsked: null, anchorLoading: null, loadFailed: null, turnsWait: 0, usage: null,
    follow: true, followTop: 0, sentPin: null, sentRoom: 0, refreshing: null, refreshTicket: 0, refreshAgain: null, refreshFull: false, draftStale: false, draftMark: 0, paceTimer: undefined, pacedAt: 0 };
}

// Temporary previews share only queries and input. Exclude them from set pane lists and navigation history.
export let peekPane: (Pane & { peek: PeekControls }) | null = null;
export type PeekControls = {
  keepOnBlur?: boolean;
  close(switching?: boolean): void;
  expand(): void;
  follow(id: string): void;
  rename(title: string): void;
  full(): boolean;
  resize(width: number): void;
  updateAction(): void;
  insert(target?: Pane): boolean;
  size(): { full: boolean; width: number };
};

/** Panes for conversation content and input. Use only app.panes for layout. */
export function sessionPanes(): Pane[] {
  return peekPane ? [...app.panes, peekPane] : app.panes;
}

export function isFocusedPane(pane: Pane): boolean {
  return peekPane ? pane === peekPane : pane.id === app.focusedId;
}

export function livePane(pane: Pane): boolean {
  return pane === peekPane || app.panes.includes(pane);
}

/** Unsent new chat input. budget is present only when it differs from the default. */
export type NewChatInput = { text: string; temporary: boolean; workspace: string; choice?: NewChoice; dest?: NewChatDest; budget?: BudgetSize };
/** Input left by a closed new chat preview. Kept apart from app.newChat so new set panes never take it. */
let heldNewChat: NewChatInput | null = null;
export function newChatInput(pane: Pane): NewChatInput {
  return { text: newChatText(pane), temporary: pane.newTemporary === true, workspace: app.workspace, choice: pane.newChoice, dest: pane.dest, budget: app.budgetChoice.get(budgetChoiceKey(pane)) };
}
function applyNewChatInput(pane: Pane, input: NewChatInput) {
  pane.newText = input.text; pane.newChoice = input.choice;
  // A preview reopened from another project keeps its text but starts in that project.
  if (input.dest && input.workspace === app.workspace) pane.dest = input.dest;
  if (input.budget !== undefined) setBudgetChoice(budgetChoiceKey(pane), input.budget);
}
/** Apply how the preview was opened. Written input keeps its engine, model and destination. */
function settleNewPeek(pane: Pane, open: NewChatOpen) {
  const written = hasNewChatInput(pane);
  followNewChatDefault(!written && !open.temporary && !open.keepChoice, pane);
  pane.newTemporary = open.temporary;
  if (open.dest) pane.dest = open.dest;
  else if (!written) pane.dest = openingDest();
  const choice = newChoice(pane);
  if (choice.issue && choice.issue.folder !== pane.dest?.path) choice.issue = undefined;
  pane.renderedKey = '';
}

/** Preview a new chat before its first send, continuing input left by the last closed preview. */
export function beginNewPeek(open: NewChatOpen, peek: PeekControls): Pane {
  drafts.flushScheduled(focusedPane().sessionId);
  clearMultiPanes();
  const pane = Object.assign(makePane(true, `peek-${++paneCounter}`), { peek });
  if (heldNewChat) applyNewChatInput(pane, heldNewChat);
  heldNewChat = null;
  if (!pane.newText) takeCarriedNewText(pane);
  settleNewPeek(pane, open);
  peekPane = pane;
  hooks.onPeekChange();
  hooks.syncComposer();
  scheduleRender();
  return pane;
}

export function beginPeek(summary: SessionSummary, peek: PeekControls): Pane {
  drafts.flushScheduled(focusedPane().sessionId);
  clearMultiPanes();
  // Distinguish drawer IDs so layouts from other windows cannot change actual pane IDs tied to budget choices.
  const pane = Object.assign(makePane(false, `peek-${++paneCounter}`), { peek });
  if (summary.terminal) pane.terminal = takeEngineTerminal(summary);
  else pane.sessionId = summary.id;
  peekPane = pane;
  hooks.onPeekChange();
  hooks.syncComposer();
  scheduleRender();
  if (!pane.terminal) void refreshPane(pane);
  return pane;
}

export function beginShellPeek(terminal: TerminalState, peek: PeekControls): Pane {
  drafts.flushScheduled(focusedPane().sessionId);
  clearMultiPanes();
  const pane = Object.assign(makePane(false, `peek-${++paneCounter}`), { peek });
  pane.terminal = terminal;
  peekPane = pane;
  hooks.onPeekChange();
  hooks.syncComposer();
  scheduleRender();
  return pane;
}

export function endPeek(pane: Pane) {
  if (peekPane !== pane) return;
  drafts.flushScheduled(pane.sessionId);
  if (pane.showingNew && !pane.terminal && hasNewChatInput(pane)) heldNewChat = newChatInput(pane);
  peekPane = null;
  hooks.onPeekChange();
  // Keep the CLI awaiting approval even after outside clicks or opening another notification. A running shell stays open in the sidebar list.
  if (pane.terminal) {
    if (pane.terminal.sessionId) disposeTerminal(pane.terminal, 'detach');
    else if (shellEnded(pane.terminal)) disposeTerminal(pane.terminal);
    else parkShell(pane.terminal);
    pane.terminal = undefined;
  }
  discardPane(pane);
  hooks.syncComposer();
  scheduleRender();
}

/** carry=false prevents inheriting closed pane text so empty AI-created panes cannot take stored user drafts. */
export function createPane(showingNew: boolean, id = nextPaneId(), carry = true): Pane {
  const number = /^pane-(\d+)$/.exec(id);
  if (number) paneCounter = Math.max(paneCounter, Number(number[1]));
  const pane = makePane(showingNew, id);
  app.panes.push(pane);
  if (showingNew && carry) takeCarriedNewText(pane);
  notePaneAssignment();
  return pane;
}

/** Current earlier range key (first and last request IDs), or null if absent. */
const anchorKeyOf = (pane: Pane): string | null => pane.anchor?.length ? `${pane.anchor[0].id}\u0000${pane.anchor[pane.anchor.length - 1].id}` : null;

/** Select delegation and compaction scope and record the sent earlier range key in pane.recordAsked. Include recent and earlier windows when browsing history, otherwise use 'view'. */
function askRecordScope(pane: Pane): RecordScopeRequest {
  pane.recordAsked = anchorKeyOf(pane);
  return pane.anchor?.length ? { anchor: [pane.anchor[0].id, pane.anchor[pane.anchor.length - 1].id] } : 'view';
}

/** After changing the earlier range, refetch once if the pane received scoped records and its last request omitted the current range. */
export function followAnchorRecords(pane: Pane) {
  if (pane.anchor && pane.recordScoped && pane.recordAsked !== anchorKeyOf(pane)) void refreshPane(pane, true);
}

/** Close the earlier range and render recent requests starting next render. */
export function closeAnchor(pane: Pane) {
  pane.anchor = null; pane.anchorRecords = null; pane.anchorLoading = null; pane.recordAsked = null;
}

/** Return to recent requests. Return true only if the window was enlarged beforehand, regardless of an open earlier range. */
export function showLatestWindow(pane: Pane): boolean {
  const wide = pane.turnLimit > TURN_WINDOW;
  closeAnchor(pane);
  pane.turnLimit = TURN_WINDOW;
  return wide;
}

/** Change this pane's sent question pin. Called only by sent-pin.ts. */
export function setSentPin(pane: Pane, pin: SentPin | null) {
  pane.sentPin = pin;
}

/** Record bottom padding height. sent-pin.ts sets the element height. */
export function setSentRoom(pane: Pane, room: number) {
  pane.sentRoom = room;
}

/** Set how many recent requests the pane fetches and renders. */
export function setTurnWindow(pane: Pane, limit: number) {
  pane.turnLimit = limit;
}

let anchorTicket = 0;

/** Start fetching an earlier range, mark it loading and return its ID. */
export function beginAnchorLoad(pane: Pane, ids: string[], veil: boolean): number {
  const ticket = ++anchorTicket;
  pane.anchorLoading = { ids, ticket, veil };
  return ticket;
}

/** Clear the loading indicator and return true if the ID matches. */
export function endAnchorLoad(pane: Pane, ticket: number): boolean {
  if (pane.anchorLoading?.ticket !== ticket) return false;
  pane.anchorLoading = null;
  return true;
}

/** Show the fetched earlier range and reset recent window size. Apply requests and records together so cards appear immediately. */
export function showAnchor(pane: Pane, turns: Turn[], records: Pane['anchorRecords'] = null) {
  pane.anchor = turns; pane.anchorRecords = records; pane.turnLimit = TURN_WINDOW;
}

/** Discard late state responses. */
export function dropPaneReplies() {
  for (const pane of allPanes()) ++pane.ticket;
}

/** Change the new pane destination and schedule rendering and layout persistence. */
export function setPaneDest(pane: Pane, dest: NewChatDest) {
  pane.dest = dest; pane.renderedKey = ''; scheduleRender(); scheduleLayoutSave();
  noteDestChanged(pane);
}

/** Toggle temporary mode only for a new conversation pane. */
export function setNewTemporary(pane: Pane, temporary: boolean) {
  if (!pane.terminal && pane.showingNew && !pane.sessionId) pane.newTemporary = temporary;
}

/** Refetch a stale conversation pane draft. */
export function refreshStaleDraft(pane: Pane | undefined, session: Session | null | undefined) {
  if (pane?.draftStale && (session || (pane.sessionId && !pane.showingNew)) && !pane.terminal) { pane.draftStale = false; void refreshPane(pane); }
}

/** Apply received state and restore the stale flag if a lightweight update set it meanwhile (draftMark). */
export function acceptMarked(pane: Pane, value: Snapshot, mark: number) {
  accept(pane, value);
  if (pane.draftMark !== mark) pane.draftStale = true;
}

/** Reset the window and per-request fragments on conversation switch or transition to a new conversation pane. */
function resetWindow(pane: Pane) {
  pane.stamp = undefined;
  pane.turnLimit = TURN_WINDOW; pane.turnNodes.clear(); pane.rowNodes.clear(); pane.olderTurnIds = []; pane.usage = null;
  // Also clear load failures and window expansion indicators on conversation switch or transition to a new chat or terminal pane.
  pane.turnsWait = 0; pane.loadFailed = null; pane.archiveProblem = undefined;
  closeAnchor(pane);
}

/**
 * Restore layout, pane conversations and focus at startup. Convert missing conversations to new chat panes when initial state arrives.
 * On first run, migrate legacy per-workspace layouts via migrateScreen in pane-tree.ts.
 * Without a valid saved layout, start with one pane opening the latest conversation.
 */
export function restorePanes(pick?: (live: SavedLayout | null) => SavedLayout | null) {
  migrateScreen();
  const live = loadLayout();
  const built = panesFromLayout(pick ? pick(live) : live);
  app.tree = built.tree;
  app.focusedId = built.focusedId;
}

/**
 * Add panes from the saved layout to the current list. Without one, open the latest conversation from initial state in one pane.
 * normalizeLayout in pane-tree.ts already deduplicated conversation and terminal IDs on read.
 */
/** carry=false prevents new panes inheriting closed pane text during set switches and reattachment via attachPanes. */
function panesFromLayout(saved: SavedLayout | null, carry = true): { tree: TreeNode; focusedId: string } {
  if (!saved) {
    const pane = createPane(false);
    return { tree: createLeaf(pane.id), focusedId: pane.id };
  }
  for (const id of leaves(saved.tree)) {
    if (app.panes.some(pane => pane.id === id)) continue; // Preserve surviving panes when undoing a collapse.
    const terminal = saved.panes[id]?.terminal;
    // After window reload, reconnect terminal panes using saved IDs. If a terminal no longer exists after an app restart,
    // open a new shell with the same directory and shell type. Resume engine terminal CLI conversations when their panes become visible.
    if (terminal) {
      createPane(false, id).terminal = savedTerminalState(terminal, true);
      continue;
    }
    const sessionId = saved.panes[id]?.sessionId ?? undefined;
    const pane = createPane(!sessionId, id, carry);
    pane.sessionId = sessionId;
    // The saved destination was fixed when the new pane opened. Verify project and folder existence against initial state.
    const dest = saved.panes[id]?.dest;
    if (!sessionId && dest) { pane.dest = { path: dest.path, ...(dest.projectId ? { projectId: dest.projectId } : {}), ...(dest.folderId ? { folderId: dest.folderId } : {}) }; pane.destUnchecked = true; }
  }
  return { tree: saved.tree, focusedId: saved.focusedPaneId };
}

let projectPathsRef: unknown; let projectPaths = new Set<string>();
let realPathsRef: unknown;
let realPaths = new Set<string>();
/**
 * Detect neutral directories for folderless chats by ignoring trailing separators and checking for the old shared directory name or a parent named for the per-conversation root.
 * Use this single lightweight string check even without conversation summaries, including older schedules, approvals and saved layouts.
 */
export function isNoFolderPathShape(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (parts[parts.length - 1] !== NO_FOLDER_LEGACY_DIR && parts[parts.length - 2] !== NO_FOLDER_CHATS_DIR) return false;
  // Real directories with matching names (registered projects or working directories of folder-backed chats) are never neutral.
  const trimmed = path.replace(/[\\/]+$/, '');
  const snapshot = app.snapshot;
  if (!snapshot) return true;
  if (projectPathsRef !== snapshot.projects) { // Rebuild only on project list changes to avoid scanning all projects per candidate.
    projectPathsRef = snapshot.projects;
    projectPaths = new Set(snapshot.projects.map(project => project.path.replace(/[\\/]+$/, '')));
  }
  if (projectPaths.has(trimmed)) return false;
  if (realPathsRef !== snapshot.sessions) { // Rebuild only on conversation list changes to avoid scanning all conversations per candidate.
    realPathsRef = snapshot.sessions;
    realPaths = new Set(snapshot.sessions.filter(item => !item.noFolder).map(item => item.projectPath.replace(/[\\/]+$/, '')));
  }
  return !realPaths.has(trimmed);
}

/** Replace saved neutral engine terminal paths with the conversation's current working directory so per-conversation paths supersede the old shared path. */
function currentEngineCwd(sessionId: string, cwd: string): string {
  if (!cwd || !isNoFolderPathShape(cwd)) return cwd;
  return app.snapshot?.sessions.find(item => item.id === sessionId)?.projectPath || cwd;
}

/** Correct neutral engine terminal paths restored before the first snapshot to current conversation directories. Build the ID map once only if needed. */
function realignEngineTerminalCwds() {
  const stale = app.panes.filter(pane => pane.terminal?.sessionId && pane.terminal.cwd && isNoFolderPathShape(pane.terminal.cwd));
  if (!stale.length || !app.snapshot) return;
  const byId = new Map(app.snapshot.sessions.map(item => [item.id, item.projectPath] as const));
  for (const pane of stale) {
    const terminal = pane.terminal!;
    const current = byId.get(terminal.sessionId!);
    if (current && current !== terminal.cwd) terminal.cwd = current;
  }
}

/** Restore saved terminal state by ID if available. Open a new terminal if another pane already uses it. */
function savedTerminalState(terminal: SavedTerminal, restored: boolean): TerminalState {
  const adopted = terminal.sessionId && terminal.engine ? adoptPeekTerminal(held => held.sessionId === terminal.sessionId)
    : terminal.id ? takeParkedShell(terminal.id) ?? adoptPeekTerminal(held => !held.sessionId && held.id === terminal.id) : null;
  if (adopted) return adopted;
  const state = terminal.sessionId && terminal.engine
    ? { ...newEngineTerminalState(terminal.sessionId, terminal.engine, currentEngineCwd(terminal.sessionId, terminal.cwd)), restored } : newTerminalState(terminal.cwd, terminal.shellId);
  if (terminal.id && !app.panes.some(pane => pane.terminal?.id === terminal.id)) { state.id = terminal.id; state.reattach = true; }
  return state;
}

/** Order panes to match the layout tree. */
function orderPanes() {
  app.panes = leaves(app.tree).map(id => app.panes.find(pane => pane.id === id)).filter((pane): pane is Pane => Boolean(pane));
}

/** Lightweight subscription to splits, collapses, ratio, focus and conversation changes emitted centrally when scheduling saves. Sidebar set cards redraw previews. Returns an unsubscribe function. */
const layoutListeners = new Set<() => void>();
export function onLayoutChanged(listener: () => void): () => void {
  layoutListeners.add(listener);
  return () => { layoutListeners.delete(listener); };
}
function noteLayoutChanged() {
  if (hiddenMove && hiddenMove.after !== app.tree) hiddenMove = undefined;
  for (const listener of [...layoutListeners]) listener();
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** Batch splits, closures, ratio changes, conversation opens and focus changes into one layout, conversation and focus write after 300 ms. */
export function scheduleLayoutSave() {
  noteLayoutChanged();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushLayoutSave, 300);
}

/** Flush only pending layout saves to avoid rewriting saved layouts. */
export function flushPendingLayoutSave() {
  if (saveTimer !== undefined) flushLayoutSave();
}

export function flushLayoutSave() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  // Before initial state, panes lack conversation targets. Saving now would start the next launch with a new chat.
  if (!app.tree || app.panes.some(pane => !pane.terminal && !pane.showingNew && !pane.sessionId)) return;
  // Record this window's current set layout in the set list and send it to the backend before reading base so it references the new layout.
  setsLink?.layoutSaved();
  const mark = setsLink?.activeSetMark();
  if (!setsLink || mark) saveLayout(app.tree, layoutFocus().id, layoutPanes(app.panes), mark?.setId, mark?.base);
}

/** Persist IDs only for attached terminals, those awaiting reattachment and shells still connecting, whose set must be findable
 * by ID if it is left before the connection. Suspended or failed panes reopen fresh terminals next time. */
export function savedTerminalId(terminal: NonNullable<Pane['terminal']>) {
  const connecting = terminal.status === 'starting' && !terminal.sessionId;
  return !terminal.resting && terminal.status !== 'failed' && (terminal.attached || terminal.reattach || connecting) ? terminal.id : undefined;
}

function layoutPanes(list: Pane[]): SavedLayout['panes'] {
  const panes: SavedLayout['panes'] = {};
  for (const pane of list) {
    const terminal = pane.terminal;
    const live = terminal && savedTerminalId(terminal);
    panes[pane.id] = terminal ? { sessionId: null, terminal: { shellId: terminal.shellId, cwd: terminal.sessionId ? currentEngineCwd(terminal.sessionId, terminal.cwd) : terminal.cwd,
      ...(terminal.sessionId && terminal.engine ? { sessionId: terminal.sessionId, engine: terminal.engine as EngineId } : {}), ...(live ? { id: live } : {}) } }
      // Save temporary chat panes as empty. Never leave their conversation IDs in UI storage.
      : { sessionId: pane.showingNew || isTemporarySession(pane.sessionId) ? null : pane.sessionId ?? null, ...(pane.showingNew && pane.dest && !pane.dest.noFolder ? { dest: pane.dest } : {}) };
  }
  return panes;
}

/**
 * Switch only the sidebar between conversations and a selected project. Preserve layout, focus, right panel,
 * new conversation defaults and each pane's destination.
 */
export function switchWorkspace(target: string) {
  if (target === app.workspace) return;
  app.workspace = target;
  saveWorkspace(target);
  scheduleRender();
}

/**
 * Navigate from pending items using openSession. Switch sets only if the conversation is open elsewhere
 * and absent from the current set.
 */
export function revealSession(sessionId: string): Pane {
  return openSession(sessionId, undefined, 'human');
}

/** Following a conversation link within the board must not displace set panes. */
export function followChatLink(id: string): void {
  if (peekPane && !paneShowing(id)) peekPane.peek.follow(id);
  else openSession(id, undefined, 'human');
}

export function focusedPane(): Pane {
  return peekPane ?? layoutFocus();
}

function layoutFocus(): Pane {
  return app.panes.find(pane => pane.id === app.focusedId) || app.panes[0];
}

export function isSplit() { return app.panes.length > 1; }

export function active(status: TurnStatus) {
  return status === 'running' || status === 'waiting-approval' || status === 'stopping';
}

/** Active context compaction occupies this conversation's execution slot. */
export function runningCompaction(session: Session | null | undefined): Compaction | undefined {
  return session?.compactions?.find(item => item.status === 'running');
}

/** The engine is compacting inside a running request. Text sent now waits for it. */
export function turnCompacting(turn: Turn | undefined): boolean {
  return Boolean(turn?.compacting && active(turn.status));
}

/** Conversation visible in the pane, absent for new panes or before loading. */
/** Exclude temporary conversations from lists, search, projects, favorites, recent items and notification dots. */
export function listedSessions(): SessionSummary[] {
  return (app.snapshot?.sessions ?? []).filter(item => !item.temporary);
}

const listTimes = new WeakMap<SessionSummary, number>();

// Preserve the baseline list for any ongoing local read.

/** Sort the sidebar by creation time, falling back to last activity for older host summaries without creation time. */
export function listOrderAt(summary: SessionSummary): number {
  const known = listTimes.get(summary);
  if (known !== undefined) return known;
  const at = Date.parse(summary.createdAt || summary.updatedAt);
  listTimes.set(summary, at);
  return at;
}

/** Sort newest first by creation time and break ties by conversation ID. */
export function byListOrder(a: SessionSummary, b: SessionSummary): number {
  return listOrderAt(b) - listOrderAt(a) || a.id.localeCompare(b.id);
}

/** Temporary chats at the sidebar top stay in newest-first creation order regardless of clicks, reads or request completion. */
export function temporarySessions(): SessionSummary[] {
  return (app.snapshot?.sessions ?? []).filter(item => item.temporary).sort(byListOrder);
}

/** Track IDs ever listed as temporary this run. Keep blocking persistence after ended conversations disappear from the list. */
const seenTemporary = new Set<string>();

function noteTemporary(value: Snapshot) {
  for (const item of value.sessions) if (item.temporary) seenTemporary.add(item.id);
  if (value.session?.temporary) seenTemporary.add(value.session.id);
}

/** Was this conversation ever temporary this run? Avoid scanning the list. */
export function seenAsTemporary(sessionId: string): boolean { return seenTemporary.has(sessionId); }

/** Filter temporary IDs from saved layouts and panel memory. Continue treating ended temporary conversations as temporary. */
export function isTemporarySession(sessionId: string | undefined | null): boolean {
  return Boolean(sessionId && (seenTemporary.has(sessionId) || app.snapshot?.sessions.some(item => item.id === sessionId && item.temporary)));
}

export function paneSession(pane: Pane): Session | null {
  return !pane.showingNew && pane.session && pane.session.id === pane.sessionId ? pane.session : null;
}

export function executionBlock(): string {
  const snapshot = app.snapshot;
  if (app.backendUnavailable) return workMiscText('workMisc.state.block.backendDown');
  if (!snapshot) return workMiscText('workMisc.state.block.connecting');
  if (app.workspaceSaving || app.restarting) return workMiscText('workMisc.state.block.workspaceSaving');
  if (snapshot.workspace.restartRequired) return workMiscText('workMisc.state.block.restartRequired');
  if (snapshot.workspace.problem) return wireLocal(snapshot.workspace.problemI18n, snapshot.workspace.problem);
  if (!snapshot.workspace.path) return workMiscText('workMisc.state.block.noWorkspace');
  if (snapshot.storage.error || snapshot.storage.pendingResults) return workMiscText('workMisc.state.block.pendingResults');
  return '';
}

/** Temporary conversation IDs currently being ended by this UI via temporary-end.ts. */
export const endingNow = new Set<string>();

/** Is the backend ending this temporary chat or blocking requests after a failed end? Read narrowly until a contract field exists. */
export function temporaryEnding(sessionId: string): boolean {
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  return Boolean(summary?.temporary && (summary as { ending?: true }).ending === true);
}

// Through lockedFolder, read backend execution and attachment permissions from pane.run.
// When pane.run is null, preserve fallback checks for older hosts using remote versions 3–6.
function runBlockText(block: SessionRunBlock | undefined, session: Session): string {
  if (!block) return '';
  if (block.code === 'ending') return endingNow.has(session.id) ? workMiscText('workMisc.state.ending') : workMiscText('workMisc.state.endFailed');
  if (block.code === 'storage') return workMiscText('workMisc.state.block.pendingResults');
  return wireLocal(block.i18n, block.text);
}

export function sessionBlock(pane: Pane): string {
  const session = paneSession(pane);
  if (session && pane.run) return executionBlock() || runBlockText(pane.run.block, session);
  const endingText = session?.temporary && temporaryEnding(session.id)
    ? (endingNow.has(session.id) ? workMiscText('workMisc.state.ending') : workMiscText('workMisc.state.endFailed')) : '';
  return executionBlock() || endingText || (session ? pane.lockReason : '') || '';
}

/** Pane lock notice only. Ending and save errors appear elsewhere. */
export function paneLockNotice(pane: Pane): string {
  const block = pane.run?.block;
  if (!pane.run) return pane.lockReason;
  return block && block.code !== 'ending' && block.code !== 'storage' ? wireLocal(block.i18n, block.text) : '';
}

/** Can Send now insert attachments into the current run? Without a pane use the last request's engine. Return false if unknown. */
export function steerFilesOf(pane: Pane): boolean {
  if (pane.run) return pane.run.steerFiles;
  const session = pane.showingNew ? null : paneSession(pane);
  const turn = session?.turns[session.turns.length - 1];
  if (!turn || (turn.status !== 'running' && turn.status !== 'waiting-approval')) return false;
  const engine = turn.execution?.engine;
  return engine ? Boolean(app.snapshot?.engines?.[engine]?.capabilities?.steerAttachments) : false;
}

/** Number of additional pending attachments the composer can accept */
export function attachSlotsOf(pane: Pane): number {
  return pane.run ? pane.run.attachSlots : Math.max(0, ATTACHMENTS_PER_REQUEST - (paneSession(pane)?.pendingAttachments?.length ?? 0));
}

/** Does this block warrant a move working directory button? block is the sessionBlock text. */
export function lockedFolder(pane: Pane, block: string): boolean {
  return pane.run ? pane.run.block?.code === 'folder' : block === pane.lockReason;
}

export function metadataBlocked(): boolean {
  const snapshot = app.snapshot;
  return !snapshot || app.creating || app.metadataBusy || app.preparingClose || app.backendUnavailable || app.restarting
    || app.workspaceSaving || Boolean(snapshot.workspace.restartRequired || snapshot.storage.error || snapshot.storage.pendingResults);
}

function workspaceNeedsAttention(previous: Snapshot['workspace'] | undefined, next: Snapshot['workspace']) {
  return (!previous && (!next.path || next.restartRequired || next.problem))
    || (next.restartRequired && !previous?.restartRequired)
    || (next.problem && next.problem !== previous?.problem);
}

/** Clear retry waiting only on confirmed acceptance of the same request ID. Disconnection invalidates confirmation. */
export function clearPending(sessionId: string, requestId: string) {
  if (app.backendUnavailable) return;
  const sent = app.pending.get(sessionId);
  if (sent?.requestId !== requestId) return;
  app.pending.delete(sessionId);
  // After confirming a sized request, remove its conversation entry to reset the chip to defaults. Include snapshot confirmations after lost responses.
  if (sent.budgetSize) app.budgetChoice.delete(sessionId);
}

/** Entry point when a working directory needs attention. Settings opens working directories and rules. */
let workspaceAttention: () => void = () => undefined;
export function setWorkspaceAttention(run: () => void) { workspaceAttention = run; }

/**
 * First-run guidance location. Use board for local setup, first return, pending route selection or remote windows,
 * start for connection or deferred decisions, and none after completion or in read-only remote windows. The start module decides using host history.
 * It also supplies initial evaluation after first state and the board opener.
 */
type GuidePlace = 'board' | 'start' | 'none';
let guidePlace: (value: Snapshot) => GuidePlace = value => value.firstRun.finished ? 'none' : 'board';
let afterAccept: () => void = () => undefined;
let openBoard: () => void = () => undefined;
export function setGuidePlace(place: (value: Snapshot) => GuidePlace, accepted: () => void, open: () => void) { guidePlace = place; afterAccept = accepted; openBoard = open; }

export function accept(pane: Pane, value: Snapshot) { acceptSnapshot(value); acceptPane(pane, value); }

/** Subscribe to applied snapshots and conversation drafts to await state without polling. Returns an unsubscribe function. */
const acceptedListeners = new Set<() => void>();
export function onStateAccepted(listener: () => void): () => void {
  acceptedListeners.add(listener);
  return () => { acceptedListeners.delete(listener); };
}
function noteStateAccepted() { for (const listener of [...acceptedListeners]) listener(); }

/** Subscribe to new pane destination changes with the updated path. The caller distinguishes the source. Returns an unsubscribe function. */
const destListeners = new Set<(pane: Pane, path: string) => void>();
export function onPaneDestChanged(listener: (pane: Pane, path: string) => void): () => void {
  destListeners.add(listener);
  return () => { destListeners.delete(listener); };
}
/** New pane composition ended on closure or reopening as a new conversation. Discard pending link preparation for that pane. */
const newEndListeners = new Set<(pane: Pane) => void>();
export function onPaneNewEnded(listener: (pane: Pane) => void): () => void {
  newEndListeners.add(listener);
  return () => { newEndListeners.delete(listener); };
}
function noteNewEnded(pane: Pane) { for (const listener of [...newEndListeners]) listener(pane); }
function noteDestChanged(pane: Pane) { for (const listener of [...destListeners]) listener(pane, pane.dest?.path ?? ''); }

/** Apply global guidance and folder warnings against the previous snapshot, assign the snapshot, track temporary chats, run callbacks and apply new chat defaults. */
export function acceptSnapshot(value: Snapshot): void {
  // When local setup or first return calls for the setup board, open it instead of settings at startup and when the working directory needs attention.
  // Preserve panels such as diagnostics opened via menus before initial state.
  // Do not open during connection or deferred decisions. The start module handles delayed initial evaluation when host history arrives late.
  // After guidance, including in remote windows, open working directory settings without changing the right pane or touching settings drafts during automatic updates.
  const place = guidePlace(value);
  const attention = workspaceNeedsAttention(app.snapshot?.workspace, value.workspace);
  if (place === 'board' && ((!app.snapshot && !app.panel) || attention)) openBoard();
  else if (attention && place === 'none') queueMicrotask(workspaceAttention);
  const sessionsChanged = app.snapshot?.sessions !== value.sessions;
  app.snapshot = value;
  if (sessionsChanged) {
    for (const [pane, check] of missingTerminals) {
      if (pane.terminal !== check.terminal || value.sessions.some(item => item.id === check.id)) missingTerminals.delete(pane);
    }
    realignEngineTerminalCwds();
    invalidateNav();
    // Discard deleted conversations' budget choices. Clear pane:<id> keys when new panes close.
    if (app.budgetChoice.size) {
      const alive = new Set(value.sessions.map(item => item.id));
      if (value.session) alive.add(value.session.id);
      for (const key of [...app.budgetChoice.keys()]) if (!key.startsWith('pane:') && !alive.has(key)) app.budgetChoice.delete(key);
    }
  }
  noteTemporary(value);
  afterAccept();
  followNewChatDefault();
  // New panes share the focused pane's global response. Validate restored destinations once here.
  for (const pane of sessionPanes()) {
    if (!pane.showingNew || pane.terminal) continue;
    if (pane.dest && pane.destUnchecked) {
      pane.destUnchecked = false;
      const gone = (pane.dest.projectId && !value.projects.some(item => item.id === pane.dest!.projectId))
        || (pane.dest.folderId && !value.folders.some(item => item.id === pane.dest!.folderId));
      if (gone) pane.dest = openingDest();
    } else if (!pane.dest) pane.dest = openingDest();
  }
  noteStateAccepted();
}

/** Apply the incoming snapshot to one pane. */
export function acceptPane(pane: Pane, value: Snapshot) {
  if (!pane.terminal && !pane.showingNew && !pane.sessionId) {
    // Open the latest conversation from the first snapshot unless already open elsewhere, in which case keep a new chat pane.
    const id = value.session?.id;
    if (id && !setsLink?.heldInOtherSet(id) && !allPanes().some(other => other !== pane && showsSession(other, id))) pane.sessionId = id;
    else { pane.showingNew = true; pane.newTemporary = false; pane.dest = openingDest(); }
    notePaneAssignment(); invalidateNav();
    scheduleLayoutSave();
  } else if (!pane.showingNew && pane.sessionId && !value.session) {
    // With multiple panes, close panes for deleted conversations even if never loaded or in reopened sets. Apply normal layout and focus rules for closure.
    // Reduced permissions can also leave temporary chats without a session. Do not infer deletion. Preserve focus unless closing the focused pane.
    // A preview always closes, leaving the set behind it untouched.
    if ((pane === peekPane || (app.panes.length > 1 && !isTemporarySession(pane.sessionId))) && closePane(pane, { keepFocus: true }) === 'ok') return;
    // Convert the last remaining pane to a new chat and save the layout.
    noteNewEnded(pane);
    pane.showingNew = true; pane.newTemporary = false; pane.dest = openingDest(); pane.sessionId = undefined; pane.session = null; pane.lockReason = ''; pane.run = null; pane.relocatable = false; pane.handoffPlan = null; pane.renderedKey = ''; resetWindow(pane);
    clearNavPending(pane.id); notePaneAssignment(); invalidateNav();
    scheduleLayoutSave();
  }
  if (!pane.showingNew && value.session && value.session.id === pane.sessionId) {
    applySession(pane, value.session, value);
    drafts.receive(value.session.id, value.draft || { text: '', revision: 0 });
    pane.draftStale = false;
  }
  hooks.syncComposer();
  scheduleRender();
  noteStateAccepted();
}

// New conversation input setters. The caller renders.
/**
 * Each new pane independently inherits choices from a closed pane via app.newChat once on first read, then resets the source to defaults
 * as takeCarriedNewText does for text. With carry=false, preserve stored choices and use defaults only for this pane.
 */
export function newChoice(pane: Pane, carry = true): NewChoice {
  if (pane.newChoice) return pane.newChoice;
  const { text: _text, projectPath: _path, ...carried } = app.newChat;
  pane.newChoice = carried;
  if (carried.chosen || carried.issue) {
    const reset = carry ? app.newChat : pane.newChoice;
    reset.issue = undefined;
    applyNewChatDefault(reset, true);
  }
  return pane.newChoice;
}
export function chooseNewChatTarget(choice: { engine?: EngineId; model?: string; account?: string; accountPicked?: boolean; effort?: string | null; speed?: string | null }, pane = focusedPane()) {
  const target = newChoice(pane);
  if ('engine' in choice) target.engine = choice.engine!;
  if ('model' in choice) target.model = choice.model!;
  if ('account' in choice) target.account = choice.account;
  if ('accountPicked' in choice) target.accountPicked = choice.accountPicked!;
  if ('effort' in choice) target.effort = choice.effort!;
  if ('speed' in choice) target.speed = choice.speed!;
  target.chosen = true;
}
/** When no pane exists yet, keep choices restored on reload as closed pane choices for the next new pane to inherit. */
export function setCarriedNewChoice(saved: { engine: EngineId; model: string; account?: string; accountPicked?: boolean; effort: string | null; speed?: string | null }, chosen: boolean) {
  const target = app.newChat;
  target.engine = saved.engine; target.model = saved.model; target.account = saved.account; target.accountPicked = saved.accountPicked === true;
  target.effort = saved.effort; target.speed = saved.speed ?? null; target.chosen = chosen;
}
/** Independent input draft for each new conversation pane. */
export function newChatText(pane: Pane): string { return pane.newText ?? ''; }
export function setNewChatText(text: string, pane: Pane = focusedPane()) { pane.newText = text; }
/** All unsaved new conversation text, including every new pane draft and text left by closed panes and previews. */
export function newChatTexts(): string[] {
  return [app.newChat.text, heldNewChat?.text ?? '', ...sessionPanes().filter(pane => pane.showingNew && !pane.terminal).map(pane => pane.newText ?? '')].filter(item => item.trim());
}
/** Unsent input of the open or last closed new chat preview, for the reload snapshot. */
export function previewInput(): { input: NewChatInput; open: boolean } | null {
  if (peekPane?.showingNew && !peekPane.terminal && hasNewChatInput(peekPane)) return { input: newChatInput(peekPane), open: true };
  return heldNewChat && { input: heldNewChat, open: false };
}
/** Put back previewInput after a reload, reopening the preview if it was open. */
export function restorePreviewInput({ input, open }: { input: NewChatInput; open: boolean }) {
  heldNewChat = input;
  if (open) peekNewChat({ temporary: input.temporary, keepChoice: true });
}
/** Leave text restored after a reload for the next new chat. */
export function carryRestoredNewText(text: string) { if (!app.newChat.text) app.newChat.text = text; }
/** Pass closed pane text to the next new chat pane so closing and reopening a sole pane preserves text. */
function takeCarriedNewText(pane: Pane) {
  if (!app.newChat.text) return;
  if (!pane.newText) pane.newText = app.newChat.text;
  app.newChat.text = '';
}
/** Transfer drafts from discarded new panes that cannot be restored. Append to existing carried text so simultaneous transfers preserve every draft. */
export function carryNewText(pane: Pane, text = pane.showingNew && !pane.terminal ? pane.newText : undefined) {
  if (text?.trim()) app.newChat.text = app.newChat.text.trim() ? `${app.newChat.text}\n\n${text}` : text;
}
export function setNewChatIssue(issue: NewChoice['issue'], pane = focusedPane()) { newChoice(pane).issue = issue; }
export function setNewChatProjectPath(path: string) { app.newChat.projectPath = path; }

// UI state setters. The caller renders.
/** Toggle the busy indicator. */
export type BusyFlag = 'restarting' | 'retryingSave' | 'preparingClose' | 'creating' | 'relocating' | 'metadataBusy' | 'delegationSaving' | 'autoCompactSaving' | 'outputFolderSaving' | 'notificationsSaving' | 'workspaceChoosing' | 'workspaceSaving' | 'engineChecking' | 'userMcpSaving';
export function setBusy(name: BusyFlag, on: boolean) { app[name] = on; }
/** Toggle the busy indicator per conversation. */
export type SessionBusyFlag = 'summarizing' | 'restartBusy';
export function setSessionBusy(name: SessionBusyFlag, sessionId: string, on: boolean) {
  if (on) app[name].add(sessionId); else app[name].delete(sessionId);
}
/** Right panel and return flags for the library and work materials. Change only supplied fields. */
export function setRightPanel(change: { panel?: typeof app.panel; library?: boolean; materials?: boolean }) {
  if ('panel' in change) app.panel = change.panel!;
  if (change.library !== undefined) app.libraryOpen = change.library;
  if (change.materials !== undefined) app.materialsOpen = change.materials;
}
/** Pane enlarged in solo mode. */
export function setSoloPane(id: string | null) {
  if (id === app.soloId) return;
  if (id && peekPane) {
    if (id === peekPane.id) return peekPane.peek.expand();
    peekPane.peek.close();
  }
  hiddenMove = undefined;
  app.soloId = id;
}
/** Available width for panes. */
export function setDisplayWidth(width: number) { app.display.width = width; }
/** Discard expansion hysteresis on the next visibility calculation. */
export function markDisplayReset() { app.display.resetHysteresis = true; }
/** Apply width-based visibility. Clear required pane flags when space is unconstrained. */
export function applyDisplayFit(fit: { leafIds: string[]; constrained: boolean }) {
  app.display.resetHysteresis = false;
  app.display.leafIds = fit.leafIds;
  app.display.narrow = fit.constrained;
  if (!fit.constrained) app.display.requiredIds = null;
}
/** Pane layout tree. */
export function setTree(tree: TreeNode | null) {
  if (tree !== app.tree) hiddenMove = undefined;
  app.tree = tree;
}
/** Composer transmission flags for sending, stopping and cancellation. */
export function setSending(sessionId: string, on: boolean) { if (on) app.sending.add(sessionId); else app.sending.delete(sessionId); }
export function setStopping(sessionId: string, on: boolean) { if (on) app.stopping.add(sessionId); else app.stopping.delete(sessionId); }
export function setCancelSend(key: string, on: boolean) { if (on) app.cancelSend.add(key); else app.cancelSend.delete(key); }
/** Remember the request being sent. */
export function setPending(sessionId: string, request: PendingSend) { app.pending.set(sessionId, request); }
/** Set the missing additional folder notice (null clears it) or toggle omission for the next request. */
export function setFolderHold(hold: FolderHold | null) { app.folderHold = hold; }
export function setOmitMissingFolders(sessionId: string, on: boolean) { if (on) app.omitMissingFolders.add(sessionId); else app.omitMissingFolders.delete(sessionId); }
/** Forget only a matching request ID regardless of runtime state. */
export function dropPending(sessionId: string, requestId: string) {
  if (app.pending.get(sessionId)?.requestId === requestId) app.pending.delete(sessionId);
}
/** Budget size key by conversation ID or pane ID for new conversations. */
export function budgetChoiceKey(pane: Pane): string { return pane.showingNew ? `pane:${pane.id}` : pane.sessionId ?? ''; }

export function hasNewChatInput(pane: Pane): boolean {
  return newChatText(pane).trim() !== '' || app.budgetChoice.has(budgetChoiceKey(pane));
}
/** Default size is 'unlimited' for unlimited budgets and one unit otherwise. */
export function defaultBudgetSize(): BudgetSize { return budgetDefaultSize(app.snapshot?.budgetUnit); }
export function budgetChoiceOf(key: string): BudgetSize { return app.budgetChoice.get(key) ?? defaultBudgetSize(); }
/** Remove entries matching the default. Store only overrides. */
export function setBudgetChoice(key: string, size: BudgetSize) {
  if (!key) return;
  if (size === defaultBudgetSize()) app.budgetChoice.delete(key); else app.budgetChoice.set(key, size);
}
/** Attachment busy indicator. */
export function setAttachmentBusy(id: string, on: boolean) { if (on) app.attachmentBusy.add(id); else app.attachmentBusy.delete(id); }
/** Clear prior approval errors on response start, retain errors on failure and clear the responding flag on completion. */
export function startApprovalResponse(key: string) { app.responding.add(key); app.approvalErrors.delete(key); }
export function setApprovalError(key: string, message: string) { app.approvalErrors.set(key, message); }
export function endApprovalResponse(key: string) { app.responding.delete(key); }
/** Toggle the settings topic chip row and return whether it is expanded. */
export function toggleSettingsTopics(sessionId: string): boolean {
  if (app.settingsTopicsOpen.has(sessionId)) { app.settingsTopicsOpen.delete(sessionId); return false; }
  app.settingsTopicsOpen.add(sessionId);
  // Above 50 entries, evict earliest expansions first using Set insertion order to limit retained deleted conversations.
  while (app.settingsTopicsOpen.size > 50) app.settingsTopicsOpen.delete(app.settingsTopicsOpen.values().next().value as string);
  return true;
}
/** Runtime state. */
export function setBackendState(unavailable: boolean, failure: string) {
  // Increment generation on every reconnect so conversation list consumers such as automatic AI child opening can recognize refetches.
  if (app.backendUnavailable && !unavailable) backendGeneration += 1;
  app.backendUnavailable = unavailable;
  app.backendFailure = failure;
}
let backendGeneration = 0;
/** Read-only runtime reconnection count. */
export function backendGenerationNow(): number { return backendGeneration; }
/** Sidebar search, open state and last selected chat pane. */
export function setSearch(text: string) { app.search = text; }
export function setSidebarOpen(open: boolean) { app.sidebarOpen = open; }
export function setLastChatId(id: string) { app.lastChatId = id; }


/** Map request objects to backend fingerprints. Include only fingerprinted requests in known. */
const turnSignatures = new WeakMap<Turn, string>();

/** From pane requests at fetch time, build known (ID to fingerprint, newest first up to the limit) and an ID to object map. */
function knownTurnsOf(turns: Turn[] | undefined): { known: Record<string, string>; byId: Map<string, Turn> } {
  const known: Record<string, string> = {};
  const byId = new Map<string, Turn>();
  let count = 0;
  for (let index = (turns?.length ?? 0) - 1; turns && index >= 0; index -= 1) {
    const turn = turns[index];
    byId.set(turn.id, turn);
    const sig = turnSignatures.get(turn);
    if (sig !== undefined && count < TURN_DIFF_KNOWN_MAX) { known[turn.id] = sig; count += 1; }
  }
  return { known, byId };
}

/** Map delegation and compaction objects to backend fingerprints. Include only fingerprinted entries in records. */
const recordSignatures = new WeakMap<object, string>();

/** From the conversation at fetch time, build known for delegation and compaction (ID to fingerprint up to each array's limit) and ID to entry maps. */
function knownRecordsOf(session: Session | null | undefined): { known: RecordDiffKnown; byDel: Map<string, Delegation>; byComp: Map<string, Compaction> } {
  const delegations: Record<string, string> = {};
  const compactions: Record<string, string> = {};
  const byDel = new Map<string, Delegation>();
  const byComp = new Map<string, Compaction>();
  let delCount = 0;
  let compCount = 0;
  for (const item of session?.delegations ?? []) {
    byDel.set(item.id, item);
    const sig = recordSignatures.get(item);
    if (sig !== undefined && delCount < RECORD_DIFF_KNOWN_MAX) { delegations[item.id] = sig; delCount += 1; }
  }
  for (const item of session?.compactions ?? []) {
    byComp.set(item.id, item);
    const sig = recordSignatures.get(item);
    if (sig !== undefined && compCount < RECORD_DIFF_KNOWN_MAX) { compactions[item.id] = sig; compCount += 1; }
  }
  return { known: { packOlderIds: true, delegations, compactions }, byDel, byComp };
}

/** Merge one array delta in order. Without order, return undefined so the caller preserves the received array. Return null on mismatch. */
function mergeRecordArray<T extends { id: string }>(received: T[] | undefined, order: string[] | undefined, sigs: Record<string, string> | undefined, kept: Map<string, T>): T[] | undefined | null {
  if (!Array.isArray(order)) return undefined;
  const fresh = new Map<string, T>();
  for (const item of received ?? []) fresh.set(item.id, item);
  const merged: T[] = [];
  for (const id of order) {
    const item = fresh.get(id);
    if (item) {
      const sig = sigs?.[id];
      if (typeof sig === 'string') recordSignatures.set(item, sig);
      merged.push(item);
      continue;
    }
    const old = kept.get(id);
    if (!old) return null;
    merged.push(old);
  }
  return merged;
}

/** Merge delegation and compaction deltas into two arrays, omitting fields for unchanged full arrays. Return null for IDs absent from both response and map. */
function mergeRecordDiff(session: Session, diff: NonNullable<SessionState['recordDiff']>, byDel: Map<string, Delegation>, byComp: Map<string, Compaction>): { delegations?: Delegation[]; compactions?: Compaction[] } | null {
  const delegations = mergeRecordArray(session.delegations, diff.delegationOrder, diff.delegationSigs, byDel);
  const compactions = mergeRecordArray(session.compactions, diff.compactionOrder, diff.compactionSigs, byComp);
  if (delegations === null || compactions === null) return null;
  return { ...(delegations ? { delegations } : {}), ...(compactions ? { compactions } : {}) };
}

/** Merge the delta into a fresh request array in turnOrder. Return null for IDs absent from both response and map. */
function mergeTurnDiff(value: SessionState, byId: Map<string, Turn>): Turn[] | null {
  const order = value.turnOrder;
  if (!value.session || !Array.isArray(order)) return null;
  const received = new Map<string, Turn>();
  for (const turn of value.session.turns) received.set(turn.id, turn);
  const merged: Turn[] = [];
  for (const id of order) {
    const fresh = received.get(id);
    if (fresh) {
      const sig = value.turnSigs?.[id];
      if (typeof sig === 'string') turnSignatures.set(fresh, sig);
      merged.push(fresh);
      continue;
    }
    const kept = byId.get(id);
    if (!kept) return null;
    merged.push(kept);
  }
  return merged;
}

function unpackOlderIds(value: SessionState) {
  if (value.olderTurns && typeof value.packedOlderIds === 'string') {
    value.olderTurns.ids = value.packedOlderIds.split(OLDER_ID_SEPARATOR);
    delete value.packedOlderIds;
  }
}

/** Apply conversation state to a pane for both full state and individual conversation updates during streaming. */
function applySession(pane: Pane, session: Session, value: SessionState) {
  pane.session = session;
  pane.loadFailed = null; // Receiving conversation state clears the load failure overlay.
  pane.archiveProblem = value.archived?.problem;
  pane.lockReason = value.sessionLockReason || '';
  pane.relocatable = Boolean(value.sessionRelocatable);
  pane.handoffPlan = value.handoffPlan ?? null;
  pane.steerable = Boolean(value.steerable);
  pane.run = value.sessionRun ?? null;
  // IDs of earlier requests outside the window.
  pane.olderTurnIds = value.olderTurns?.ids ?? [];
  pane.usage = value.usage ?? null;
  pane.recordScoped = Boolean(value.recordScope);
  pane.documents = value.documents?.attachments;
  if (pane.anchor) {
    // Close inconsistent earlier ranges after changes such as restores. Switch to the normal window when expansion reaches the first request of the earlier range.
    const ids = [...pane.olderTurnIds, ...session.turns.map(turn => turn.id)];
    const start = ids.indexOf(pane.anchor[0].id);
    if (start < 0 || pane.anchor.some((turn, offset) => ids[start + offset] !== turn.id) || start >= pane.olderTurnIds.length) closeAnchor(pane);
  }
  if (pane.anchor) {
    // Full responses without recordScope and scopes covering the earlier range make pane arrays authoritative. Discard separately fetched records to reflect deletions and status changes.
    const covered = value.recordScope?.anchor;
    if (!value.recordScope || (covered && covered[0] === pane.anchor[0].id && covered[1] === pane.anchor[pane.anchor.length - 1].id)) pane.anchorRecords = null;
    // If the scope misses the current earlier range after navigation, request coverage once unless already in flight.
    else if (pane.recordAsked !== anchorKeyOf(pane)) void refreshPane(pane, true);
  }
  const waiting = app.pending.get(session.id);
  if (waiting && session.turns.some(turn => turn.id === waiting.requestId)) clearPending(session.id, waiting.requestId);
}

/** Whether a global refresh is scheduled after pane removal. Start once even for multiple removals. */
let globalRefreshQueued = false;

/** Count suppressed state request failures so the readiness signal can verify initial state actually arrived. */
let refreshFailures = 0;
export const refreshFailureCount = () => refreshFailures;

/**
 * Track pending changes by highest sequence (target) and presence of unsequenced notifications (blind).
 * Never skip a fetch based on sequence when blind.
 */
interface RefreshWant { target: ChangeStamp | null; blind: boolean }

function addWant(want: RefreshWant | undefined, stamp: ChangeStamp | undefined): RefreshWant {
  const next = want ?? { target: null, blind: false };
  if (!stamp) next.blind = true;
  else if (!next.target || next.target.changeEpoch !== stamp.changeEpoch || stamp.changeSeq > next.target.changeSeq) next.target = stamp;
  return next;
}

/** Sequence from the response, or undefined for older peers. */
function stampOf(value: unknown): ChangeStamp | undefined {
  const { changeEpoch, changeSeq } = value as ChangeStamped;
  return typeof changeEpoch === 'string' && typeof changeSeq === 'number' ? { changeEpoch, changeSeq } : undefined;
}

/** Does have cover stamp? Require the same runtime and a sequence at least as high. */
function covers(have: ChangeStamped | null | undefined, stamp: ChangeStamp): boolean {
  return have?.changeEpoch === stamp.changeEpoch && have.changeSeq !== undefined && have.changeSeq >= stamp.changeSeq;
}

/** Is next older than have within the same runtime? Treat different runtimes as new and return false. */
function behind(have: ChangeStamped | null | undefined, next: ChangeStamp): boolean {
  return have?.changeEpoch === next.changeEpoch && have.changeSeq !== undefined && next.changeSeq < have.changeSeq;
}

/** Read the global sequence directly from applied full state without duplicating it. */
const globalStamp = () => app.snapshot as (Snapshot & ChangeStamped) | null;
/** Reregister file and folder watches on runtime changes even for unchanged targets. */
export const backendEpoch = () => globalStamp()?.changeEpoch ?? '';

/** Does current state cover stamp for the next response? Require global coverage for full or conversationless panes and pane sequence coverage for displayed conversations. */
function paneCovered(pane: Pane, stamp: ChangeStamp, full: boolean): boolean {
  const hasSession = !pane.showingNew && !pane.terminal && Boolean(pane.sessionId);
  if ((full || !hasSession) && !covers(globalStamp(), stamp)) return false;
  return !hasSession || covers(pane.stamp, stamp);
}

/**
 * Fetch current pane state. Allow one request per pane and batch notifications arriving during it into one subsequent fetch even when every fragment triggers one.
 * Resolve after applying state following this call. On conversation switch, issue a new request without waiting.
 * light fetches only conversation state for reply fragments. Any full notification in a batch requires full state.
 * stamp identifies the triggering change sequence. Run a queued refetch only for unsequenced notifications or when the applied sequence falls short of the target.
 * Calls without a sequence always refetch.
 */
export function refreshPane(pane: Pane, light = false, stamp?: ChangeStamp, batchRender = false): Promise<void> {
  if (app.backendUnavailable) return Promise.resolve();
  const current = pane.refreshing;
  if (current && pane.refreshTicket === pane.ticket) {
    if (!light) pane.refreshFull = true;
    pane.refreshWant = addWant(pane.refreshWant, stamp);
    if (!pane.refreshAgain) {
      const coalescedSessionId = pane.sessionId;
      const coalescedShowingNew = pane.showingNew;
      const again: Promise<void> = current.then(() => {
        if (pane.refreshAgain === again) pane.refreshAgain = null;
        const full = pane.refreshFull;
        const want = pane.refreshWant;
        pane.refreshFull = false;
        pane.refreshWant = undefined;
        if (!livePane(pane) || pane.sessionId !== coalescedSessionId || pane.showingNew !== coalescedShowingNew
          || app.backendUnavailable || app.restarting) return;
        if (want && !want.blind && want.target && paneCovered(pane, want.target, full)) return;
        return refreshPane(pane, !full);
      });
      pane.refreshAgain = again;
    }
    return pane.refreshAgain;
  }
  pane.refreshAgain = null;
  pane.refreshFull = false;
  pane.refreshWant = undefined;
  const ticket = ++pane.ticket;
  // Clear any previous failure overlay when starting a request and rerender once if cleared.
  if (pane.loadFailed !== null) { pane.loadFailed = null; scheduleRender(); }
  pane.refreshTicket = ticket;
  // Fetch lightweight conversation state by ID even immediately after startup before restored panes have state.
  // Generating full backend state serially for every pane delays dismissal of the startup overlay.
  const sessionId = light && !pane.showingNew && !pane.terminal && (paneSession(pane) || pane.sessionId) ? pane.sessionId : undefined;
  const tracked: Promise<void> = (async () => {
    try {
      if (sessionId) {
        // Only web workspaces and remote connection windows send existing request fingerprints to receive changed requests only.
        // Send delegation and compaction fingerprints as the fourth argument under the same conditions. Older hosts ignore them and return everything.
        const sent = isWebClient() || remoteGuestWindow() ? knownTurnsOf(paneSession(pane)?.turns) : null;
        const sentRecords = sent ? knownRecordsOf(paneSession(pane)) : null;
        // The fifth argument limits delegation and compaction records to recent and visible earlier ranges plus global display exceptions. Older hosts return everything.
        const scope = askRecordScope(pane);
        const local = !sent ? localRead(paneSession(pane)) : undefined;
        let value = sent && sentRecords ? await window.lair.sessionState(sessionId, pane.turnLimit, sent.known, sentRecords.known, scope) : await window.lair.sessionState(sessionId, pane.turnLimit, undefined, undefined, scope, local?.known);
        let arrivedAt = performance.now();
        if (ticket !== pane.ticket || !livePane(pane)) return;
        if (local) value = local.restore(value);
        if (value.session?.id !== sessionId) {
          // When another local pane confirms deletion, let the focused pane fetch the global list and clean up only this pane.
          const got = stampOf(value);
          if (!isWebClient() && !remoteGuestWindow() && !value.session && app.snapshot && pane !== focusedPane()
            && got && !behind(globalStamp(), got)) {
            if (behind(pane.stamp, got)) return;
            // Close the pane using the received response. Preserve separately scheduled refreshAgain.
            pane.refreshing = null;
            acceptPane(pane, { ...app.snapshot, session: null });
          } else void refreshPane(pane);
          return;
        }
        let session: Session = value.session;
        if (sent && value.turnOrder) {
          const merged = mergeTurnDiff(value, sent.byId);
          // Without recordDiff, older hosts return full arrays. Otherwise merge and handle mismatches like request delta mismatches.
          const records = merged && sentRecords && value.recordDiff ? mergeRecordDiff(value.session, value.recordDiff, sentRecords.byDel, sentRecords.byComp) : {};
          if (merged && records) session = { ...value.session, turns: merged, ...records };
          else {
            // On mismatch, refetch once without known and repeat the checks.
            value = await window.lair.sessionState(sessionId, pane.turnLimit, undefined, undefined, askRecordScope(pane));
            arrivedAt = performance.now();
            if (ticket !== pane.ticket || !livePane(pane)) return;
            if (value.session?.id !== sessionId) { void refreshPane(pane); return; }
            session = value.session;
          }
        }
        // Never apply state older than already applied state from the same runtime.
        const got = stampOf(value);
        if (got && behind(pane.stamp, got)) return;
        unpackOlderIds(value);
        applySession(pane, session, value);
        pane.stamp = got;
        scheduleSessionRender(pane, batchRender);
        measurePaneCost(pane, sessionId, arrivedAt);
        return;
      }
      // Limit recent requests to the pane window size.
      // Preserve stale flags raised after this request started.
      const mark = pane.draftMark;
      // All views use list fingerprints. Conversation bodies use local baselines locally and request and record fingerprints in web and connection windows.
      // Capture app.snapshot and the pane's request map before fetching. Use request fingerprints only when the pane matches the requested conversation.
      let base = app.snapshot;
      // Request ID grouping even on initial fetch without a saved layout because it includes the latest conversation.
      const remote = isWebClient() || remoteGuestWindow();
      const reading = !pane.showingNew && !pane.terminal;
      const diffing = remote && reading && Boolean(pane.sessionId);
      const turnsKnown = () => diffing && paneSession(pane)?.id === pane.sessionId ? knownTurnsOf(paneSession(pane)?.turns) : null;
      // Capture delegation and compaction fingerprints alongside request fingerprints under identical conditions.
      const recordsKnown = () => diffing && paneSession(pane)?.id === pane.sessionId ? knownRecordsOf(paneSession(pane)) : null;
      let sentTurns = turnsKnown();
      let sentRecords = recordsKnown();
      // Include recordScope for recent and visible earlier ranges only with sessionId. Older hosts ignore it and return everything.
      // Never confirm deletion from a fetch started before detecting the omission.
      const checks = missingTerminals.size ? [...missingTerminals] : undefined;
      const request = !reading ? { kind: 'snapshot' as const }
        : { kind: 'snapshot' as const, sessionId: pane.sessionId, turnLimit: pane.turnLimit, ...(pane.sessionId ? { recordScope: askRecordScope(pane) } : {}) };
      const local = !remote && reading ? localRead(paneSession(pane)) : undefined;
      const readSnapshot = () => window.lair.request({
        ...request, known: snapshotKnownOf(base, sentTurns?.known, sentRecords?.known),
        ...(local ? { localKnown: local.known } : {}),
      });
      let value = await readSnapshot();
      // If another response changed global state while waiting, refetch once against current state to avoid reverting it with the old baseline.
      if (ticket === pane.ticket && livePane(pane) && value.snapshotDiff && app.snapshot !== base) {
        base = app.snapshot;
        sentTurns = turnsKnown();
        sentRecords = recordsKnown();
        value = await readSnapshot();
      }
      // Restore the local body first because it copies the response and list restoration attaches the order fingerprint to the final object.
      if (local && ticket === pane.ticket && livePane(pane)) value = local.restore(value);
      if (ticket === pane.ticket && livePane(pane) && value.snapshotDiff) {
        const turns = sentTurns && Array.isArray(value.turnOrder) ? mergeTurnDiff(value, sentTurns.byId) : undefined;
        // Delegation and compaction deltas return undefined without recordDiff to preserve response arrays, or null on mismatch.
        const records = sentRecords && value.recordDiff && value.session ? mergeRecordDiff(value.session, value.recordDiff, sentRecords.byDel, sentRecords.byComp) : undefined;
        // If global state changed again during the retry, fall through to a full fetch without restoring against the stale baseline.
        const restored = app.snapshot === base ? restoreSnapshot(value, base, turns, records) : null;
        if (restored) value = restored;
        else {
          // On mismatch, refetch once without known and repeat the checks.
          value = await window.lair.request(request);
        }
      }
      if (ticket === pane.ticket && livePane(pane)) {
        // Discard this response if global state or this pane has applied newer state from the same runtime.
        const got = stampOf(value);
        if (got && behind(pane.stamp, got)) return;
        // If only another pane's newer global state invalidates this response, schedule one more full pane fetch without overwriting global state.
        // Lightweight fetches omit drafts, leaving newly opened drafts empty and blocking input saves. Fetch full state.
        // The retry starts after applying that global state, so its starting sequence is at least as high and the same cause cannot invalidate it again.
        if (got && behind(globalStamp(), got)) {
          // Do not await the current request from itself. Queue the refetch and let refreshAllAndWait wait for it too.
          // Recheck terminal pane deletion once after that new state as well.
          if ((!pane.showingNew && !pane.terminal && pane.sessionId) || (checks && pane.terminal)) void refreshPane(pane, false);
          return;
        }
        unpackOlderIds(value);
        // Apply the closing pane's global response below so dropPane need not refetch.
        if (!value.session && pane.sessionId && !pane.showingNew) pane.refreshing = null;
        acceptMarked(pane, value, mark);
        pane.stamp = !pane.showingNew && !pane.terminal && pane.sessionId ? got : undefined;
        // Remote windows without temporary chat access lack a completeness flag. Confirm via response as with older unsequenced hosts. These windows have no temporary panes.
        if (checks && (remote || (got && value.sessionsComplete)) && app.snapshot === value) {
          for (const [target, check] of checks) {
            if (missingTerminals.get(target) !== check) continue;
            missingTerminals.delete(target);
            if (!livePane(target) || target.terminal !== check.terminal || value.sessions.some(item => item.id === check.id)) continue;
            // Terminate the shell even for deleted conversations in temporary previews.
            if (target === peekPane) disposeTerminal(check.terminal);
            closePane(target, { keepFocus: true });
          }
        }
      }
    } catch (reason) {
      if (ticket === pane.ticket) pane.recordAsked = null;
      refreshFailures += 1;
      // For panes without conversation state, display failures in a pane overlay instead of a toast.
      if (ticket === pane.ticket && livePane(pane) && !pane.showingNew && !pane.terminal && pane.sessionId && !paneSession(pane)) {
        pane.loadFailed = messageOf(reason);
        scheduleRender();
      } else if (ticket === pane.ticket) toast(workMiscText('workMisc.state.refreshFailed', { reason: messageOf(reason) }));
    }
  })().finally(() => { if (pane.refreshing === tracked) pane.refreshing = null; });
  pane.refreshing = tracked;
  return tracked;
}

/** Retry from the overlay by clearing failure state and refetching the same pane. */
export function retryPaneLoad(pane: Pane): void {
  pane.loadFailed = null; scheduleRender(); void refreshPane(pane);
}

/** Minimum fragment fetch interval and allowance per streaming pane. */
const PACE_MS = 50;
const PACE_PER_PANE_MS = 16;
/** Renderer cost pacing parameters include budget B, exponential average sample weight and caps for focused and other panes. */
const PACE_BUDGET = 0.4;
const PACE_COST_ALPHA = 0.3;
const PACE_FOCUS_MAX_MS = 200;
const PACE_OTHER_MAX_MS = 1000;

/** Use this pane's latest request to identify which request owns cost samples. */
function lastTurnOf(pane: Pane) {
  return paneSession(pane)?.turns.at(-1);
}

/** Last window visibility change. Discard measurements spanning a change because they include hidden time. */
let paceShownAt = 0;
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { paceShownAt = performance.now(); });

/**
 * Measure lightweight renderer cost for pacing active requests only. Measure from receipt through the frame after pane rendering
 * using a MessageChannel message posted inside rAF to include style, layout and paint. Skip hidden windows because rAF pauses.
 */
function measurePaneCost(pane: Pane, sessionId: string, arrivedAt: number) {
  const turn = lastTurnOf(pane);
  if (turn?.status !== 'running' || document.hidden) return;
  const turnId = turn.id;
  requestAnimationFrame(() => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      // Discard samples spanning a hide and restore because they include hidden time.
      if (document.hidden || paceShownAt > arrivedAt || !livePane(pane) || pane.sessionId !== sessionId) return;
      const cost = performance.now() - arrivedAt;
      const prev = pane.paceCost;
      pane.paceCost = prev && prev.sessionId === sessionId && prev.turnId === turnId
        ? { sessionId, turnId, cost: prev.cost + (cost - prev.cost) * PACE_COST_ALPHA }
        : { sessionId, turnId, cost };
    };
    channel.port2.postMessage(0);
  });
}

/** Extend the default pane interval only during an active latest request with matching conversation and request cost samples. */
function paceInterval(pane: Pane) {
  const running = app.panes.filter(other => lastTurnOf(other)?.status === 'running').length;
  const focused = isFocusedPane(pane);
  const base = focused ? PACE_MS : Math.max(PACE_MS, running * PACE_PER_PANE_MS);
  const turn = lastTurnOf(pane);
  const record = pane.paceCost;
  if (!turn || turn.status !== 'running' || !record || record.sessionId !== pane.sessionId || record.turnId !== turn.id) return base;
  const wanted = focused
    ? Math.min(PACE_FOCUS_MAX_MS, record.cost * (running + 1) / (2 * PACE_BUDGET))
    : Math.min(PACE_OTHER_MAX_MS, record.cost * (running + 1) / PACE_BUDGET);
  return Math.max(base, wanted);
}

function armPace(pane: Pane, interval: number) {
  const now = performance.now();
  const delay = Math.max(0, pane.pacedAt + interval - now);
  pane.paceDue = now + delay;
  pane.paceTimer = setTimeout(() => {
    pane.paceTimer = undefined;
    pane.paceDue = undefined;
    pane.pacedAt = performance.now();
    const want = pane.paceWant;
    pane.paceWant = undefined;
    if (!livePane(pane)) return;
    // Skip refetching if state received while waiting covers every batched notification.
    const target = want && !want.blind ? want.target : null;
    if (target && covers(pane.stamp, target)) return;
    void refreshPane(pane, true, target ?? undefined);
  }, delay);
}

let paceFocusedId: string | undefined;

/** Change focus and record the old pane in previousFocusedId only when focus actually changes. */
function setFocusedId(id: string): void {
  if (app.focusedId !== id) {
    drafts.flushScheduled(app.panes.find(pane => pane.id === app.focusedId)?.sessionId);
    app.previousFocusedId = app.focusedId;
  }
  app.focusedId = id;
}

/** On focus gain, reschedule at the new interval if shorter than the remaining wait. Called from notifications and focusPane clicks. */
function repaceFocused() {
  if (app.focusedId === paceFocusedId) return;
  paceFocusedId = app.focusedId;
  const focused = app.panes.find(pane => pane.id === paceFocusedId);
  if (!focused || focused.paceTimer === undefined || focused.paceDue === undefined) return;
  const interval = paceInterval(focused);
  if (focused.paceDue - performance.now() <= interval) return;
  clearTimeout(focused.paceTimer);
  focused.paceTimer = undefined;
  armPace(focused, interval);
}

/**
 * On single-conversation engine events only panes showing that conversation fetch its state.
 * Fetch the focused pane every 50 ms and others every 16 ms times the number of streaming panes, with a 50 ms minimum. Across panes this averages
 * one pane per display refresh. paceInterval extends this for active replies based on rendering cost. Coalesce notifications into one fetch at interval end
 * to include the last fragment. On focus gain, reschedule if the new interval is shorter than the remaining delay.
 */
export function refreshSession(sessionId: string, stamp?: ChangeStamp) {
  repaceFocused();
  for (const pane of sessionPanes()) {
    if (pane.showingNew || pane.sessionId !== sessionId) continue;
    // Skip fetching when the pane already covers the supplied sequence.
    if (stamp && covers(pane.stamp, stamp)) continue;
    pane.paceWant = addWant(pane.paceWant, stamp);
    if (pane.paceTimer !== undefined) continue;
    armPace(pane, paceInterval(pane));
  }
}

/**
 * Refresh all panes, requesting the focused pane first.
 * Skip panes when global and pane state already cover notification stamp. Always fetch without stamp.
 */
export function refreshAll(stamp?: ChangeStamp, scope?: import('../shared/change-stamp').ChangeScope) {
  const focused = focusedPane();
  if (!stamp || !paneCovered(focused, stamp, true)) void refreshPane(focused, false, stamp);
  // For list-only changes, fetch full state for the focused pane's sidebar list only. Preserve other panes' sequences and draft flags.
  if (scope === 'list') return;
  // Terminal and new panes lack conversations and fetch only app state when focused.
  // The focused pane's full response refreshes global state. Fetch only lightweight conversation state elsewhere.
  for (const pane of app.panes) if (pane !== focused && !pane.terminal && !pane.showingNew && (!stamp || !paneCovered(pane, stamp, false))) void refreshPane(pane, lightRefreshMarked(pane), stamp);
}

/**
 * After 'schedules' notifications, sync local and script task run summaries and completion flags with global state.
 * List results omit full run history. Update only necessary fields and rerender only on change.
 */
export function applyScheduleLocalStates(views: readonly import('../shared/schedules.js').ScheduleView[]): void {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  const fresh = new Map(views.filter(view => view.local || view.script).map(view => [view.id, view]));
  let changed = false;
  const schedules = snapshot.schedules.map((item): Snapshot['schedules'][number] => {
    const view = fresh.get(item.id);
    if ((!item.local && !item.script) || !view) return item;
    const { localState, running, done, doneReason, doneAt, updatedAt, script } = view;
    // Also sync scripts awaiting users or decisions (conversation waits or daily limits) from the same notification.
    const sameWaiting = Boolean(script?.waiting) === Boolean(item.script?.waiting) && script?.judgeWait === item.script?.judgeWait;
    if (sameWaiting && running === item.running && done === item.done && doneReason === item.doneReason && doneAt === item.doneAt
      && updatedAt === item.updatedAt && JSON.stringify(localState ?? null) === JSON.stringify(item.localState ?? null)) return item;
    changed = true;
    const { localState: _old, done: _done, doneReason: _reason, doneAt: _at, ...rest } = item;
    return { ...rest, running, updatedAt, ...(localState ? { localState } : {}), ...(!sameWaiting && script ? { script } : {}),
      ...(done !== undefined ? { done } : {}), ...(doneReason !== undefined ? { doneReason } : {}), ...(doneAt !== undefined ? { doneAt } : {}) };
  });
  if (!changed) return;
  app.snapshot = { ...snapshot, schedules };
  scheduleRender();
}

/**
 * Mark drafts stale when starting a lightweight refresh because its response omits drafts. Account for focus gained while waiting
 * by marking at request start, only for panes with conversations taking the lightweight path.
 * Always return true to request a lightweight refresh.
 */
export function lightRefreshMarked(pane: Pane): true {
  if (!pane.showingNew && !pane.terminal && (paneSession(pane) || pane.sessionId)) { pane.draftStale = true; pane.draftMark += 1; }
  return true;
}

/**
 * Assistants use ask. Created conversations follow summary.approval for the next request, resolved by the backend from conversation then app settings.
 * All other cases follow global settings.
 * Look up the summary by target ID or the focused pane's conversation ID.
 */
export function effectiveApproval(session: (Pick<Session, 'settingsAssistant'> & { id?: string }) | (Pick<SessionSummary, 'settingsAssistant'> & { id?: string }) | null | undefined = paneSession(focusedPane())): ApprovalMode {
  if (session?.settingsAssistant) return 'ask';
  const own = session?.id ? app.snapshot?.sessions.find(item => item.id === session.id)?.approval : undefined;
  return own ?? app.snapshot?.newChatDefault.approval ?? 'full';
}

/** Before consent, treat full access defaults (including absent defaults) as unselected. Never imply the user chose full access. */
export function approvalUnchosen(snapshot: Pick<Snapshot, 'approvalConsented' | 'newChatDefault'>): boolean {
  return !snapshot.approvalConsented && (snapshot.newChatDefault.approval ?? 'full') === 'full';
}

/**
 * Skip consent for assistants. Otherwise check initial consent for full access.
 * Calls without targets such as queue operations use the focused pane's conversation.
 * Return true if sending is allowed. On cancellation or failure to record consent, return false and preserve input.
 */
export async function ensureApprovalConsent(session: (Pick<Session, 'settingsAssistant'> & { id?: string }) | (Pick<SessionSummary, 'settingsAssistant'> & { id?: string }) | null | undefined = paneSession(focusedPane())): Promise<boolean> {
  const mode = effectiveApproval(session);
  if (!app.snapshot || app.snapshot.approvalConsented || mode !== 'full') return true;
  let choice = 'cancel' as 'full' | 'ask' | 'cancel';
  const content = document.createElement('div');
  content.className = 'modal-body';
  const askButton = document.createElement('button');
  askButton.type = 'button'; askButton.className = 'btn btn-ghost lair-approval-ask'; askButton.textContent = workMiscText('workMisc.state.approval.askButton');
  content.append(askButton);
  const pending = confirmDialog({ title: workMiscText('workMisc.state.approval.title'),
    body: workMiscText('workMisc.state.approval.body'),
    confirmLabel: workMiscText('workMisc.state.approval.confirm'), cancelLabel: workMiscText('workMisc.state.approval.cancel'), defaultCancel: true, content });
  askButton.addEventListener('click', () => { choice = 'ask'; (document.querySelector('.modal-overlay[data-confirm] .modal-confirm') as HTMLElement | null)?.click(); });
  if (await pending) { if (choice !== 'ask') choice = 'full'; }
  if (choice === 'cancel') return false;
  try {
    if (choice === 'full') await window.lair.request({ kind: 'set-approval-consent' });
    else await window.lair.request({ kind: 'set-new-chat-approval', approval: 'ask' });
  } catch (reason) {
    toast(workMiscText('workMisc.state.approval.saveFailed', { reason: messageOf(reason) }), 6000);
    return false;
  }
  await refreshAllAndWait();
  return true;
}

export async function refreshAllAndWait(scope?: import('../shared/change-stamp').ChangeScope) {
  const focusedId = focusedPane()?.id;
  const targets = sessionPanes().filter(pane => pane.id === focusedId || (scope !== 'list' && !pane.terminal && !pane.showingNew));
  // Only the focused pane receives full state. Others receive lightweight conversation state.
  await Promise.all(targets.map(pane => refreshPane(pane, pane.id !== focusedId && lightRefreshMarked(pane), undefined, targets.length > 1)));
  // A missing conversation in a lightweight response schedules a full retry. Wait for remaining pane refreshes after the initial wait to avoid self-dependency.
  await Promise.all(targets.map(pane => pane.refreshAgain ?? pane.refreshing).filter((pending): pending is Promise<void> => pending !== null));
}

/**
 * Refresh global state after sidebar metadata changes. If the response includes afterChangeSeq and a runtime ID matching current global state,
 * stop if covered. Otherwise wait for ongoing refreshes, recheck the applied sequence and fetch directly once only if still behind. Never loop.
 * Always fetch directly for missing sequences, runtime mismatches, failures or non-object responses.
 */
export async function refreshAllAfter(response: unknown, scope?: import('../shared/change-stamp').ChangeScope) {
  const { changeEpoch, afterChangeSeq } = (typeof response === 'object' && response !== null ? response : {}) as ChangeStamped;
  const have = globalStamp();
  if (typeof changeEpoch !== 'string' || typeof afterChangeSeq !== 'number' || have?.changeEpoch !== changeEpoch) { await refreshAllAndWait(scope); return; }
  const wanted = { changeEpoch, changeSeq: afterChangeSeq };
  if (covers(have, wanted)) return;
  const pending = app.panes.map(pane => pane.refreshAgain ?? pane.refreshing).filter((item): item is Promise<void> => item !== null);
  // Waiting for a refresh started before the mutation is insufficient. Check the actual applied sequence afterward.
  if (pending.length) { await Promise.all(pending); if (covers(globalStamp(), wanted)) return; }
  await refreshAllAndWait(scope);
  // If pane switching or similar invalidated that fetch and global state still lags, fetch exactly once more and stop regardless of outcome.
  // Even the second fetch may fall short. Never claim the change was applied in that case.
  if (globalStamp()?.changeEpoch === changeEpoch && !covers(globalStamp(), wanted)) await refreshAllAndWait(scope);
}

/** Release the lock only after reaching the batch's final sequence. */
export async function metadata<T>(run: () => Promise<T>, failure: string, success?: string, scope?: import('../shared/change-stamp').ChangeScope): Promise<T | undefined> {
  // Read locks at interaction time. Render the list once caught up.
  setBusy('metadataBusy', true);
  let response: T | undefined;
  try {
    response = await run();
    if (success) toast(success, 2500);
    return response;
  } catch (reason) {
    toast([failure, messageOf(reason)].filter(Boolean).join(' '), 5000);
    return undefined;
  } finally {
    try { await refreshAllAfter(response, scope); }
    finally { setBusy('metadataBusy', false); }
  }
}

/** Same-kind changes with predetermined targets. Keep individual requests on web and connection windows for peer compatibility. */
export async function editSessions(items: SessionEdit<import('../shared/contracts').AppRequest>[], failure: string): Promise<SessionEditResult | undefined> {
  if (!items.length || metadataBlocked()) return;
  const send = async (): Promise<SessionEditResult> => {
    const edit = localBridge().editSessions;
    if (edit) return edit(items);
    const ids: string[] = [];
    let last: ChangeStamped = {};
    for (const item of items) {
      try { last = await window.lair.request(item) as ChangeStamped; }
      catch (error) {
        if (!ids.length) throw error;
        return { ids, failure: { message: messageOf(error) } };
      }
      ids.push(item.sessionId);
    }
    return { ids, changeEpoch: last.changeEpoch, afterChangeSeq: last.afterChangeSeq };
  };
  const result = await metadata(() => items[0].kind === 'delete-session'
    ? drafts.deleteSessions(items.map(item => item.sessionId), send) : send(), failure);
  if (result?.failure) toast([failure, wireLocal(result.failure.i18n, result.failure.message)].filter(Boolean).join(' '), 5000);
  return result;
}

/** Record composer input as the current pane's conversation draft or new conversation text. */
export function rememberDraft(text: string, pane = focusedPane(), wasMulti?: boolean) {
  if (wasMulti !== false && (hooks.multiDraft?.(text, pane, Boolean(wasMulti)) || wasMulti)) return;
  if (pane.terminal) { pane.terminal.draft = text; return; }
  const session = paneSession(pane);
  if (session) {
    if (drafts.get(session.id) && drafts.get(session.id)?.text !== text) drafts.edit(session.id, text);
  } else if (pane.showingNew) {
    pane.newText = text;
    // Clearing the text breaks the new chat's association with its originating issue.
    if (!text.trim() && pane.newChoice) pane.newChoice.issue = undefined;
  }
}

/**
 * Central conversation opener for conversation and project tabs, search, pending items, branch handoffs, worktree windows, welcome cards,
 * palette, file navigation, queue bar and first run. Focus an existing pane in the current set showing this conversation, switching solo view
 * to it if necessary. Otherwise open in target or the focused pane. For terminal targets, chatPaneFor applies last chat pane and split rules.
 * If already open in another set, switch there even with an explicit pane. Return the pane actually displaying the conversation.
 */
export function openSession(sessionId: string, target?: Pane, source: SetSwitchSource = 'automatic'): Pane {
  // Automatic opens preserve drawer input and target the actual pane behind it.
  const base = !target || target === peekPane ? layoutFocus() : target;
  if (source === 'human') peekPane?.peek.close();
  // Signal the enlarged viewer to close even when only focusing an existing conversation. While modal, only notifications or other devices can trigger this.
  // image-viewer.ts listens only while open. Use an event to avoid circular imports.
  document.dispatchEvent(new CustomEvent('lair:pane-change'));
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  let shown = paneShowing(sessionId);
  if (!shown && summary && setsLink?.heldInOtherSet(sessionId)) {
    if (setsLink.revealInOtherSet(sessionId, source)) shown = paneShowing(sessionId);
    if (!shown) return layoutFocus();
  }
  if (shown) return focusOpenPane(shown);
  // Opening chat from a terminal may target the last chat pane. Newly split panes behind the drawer also leave stored drafts untouched.
  const behindPeek = source !== 'human' && peekPane !== null;
  let pane = summary?.terminal ? base : chatPaneFor(base, !behindPeek);
  if (!pane) return base;
  if (behindPeek && !pane.terminal && pane.showingNew && hasNewChatInput(pane)) {
    const empty = app.panes.find(other => !other.terminal && other.showingNew && !hasNewChatInput(other));
    if (!empty) return base;
    pane = empty;
  }
  if (summary?.terminal) return openTerminalSession(sessionId, pane) ?? base;
  if (pane.sessionId !== sessionId || pane.showingNew) attachSession(pane, sessionId, null);
  setFocusedId(pane.id);
  finishPaneChange(pane);
  return pane;
}

/**
 * Central replacement path for openSession, adoptCreatedSession and applyPaneSession. Record the previous conversation in navigation history.
 * For new chat panes use the departed conversation saved by showNewChat. Ignore history writes during navigation replay.
 */
function attachSession(pane: Pane, sessionId: string, session: Session | null) {
  const left = takePendingFrom(pane.id);
  const from = pane.showingNew ? null : pane.sessionId ?? null;
  drafts.flushScheduled(pane.sessionId);
  pane.sessionId = sessionId; pane.showingNew = false; pane.dest = undefined; pane.session = session; pane.lockReason = ''; pane.run = null; pane.relocatable = false; pane.handoffPlan = null; pane.renderedKey = ''; resetWindow(pane);
  ++pane.ticket;
  notePaneAssignment();
  const origin = from ?? left;
  if (origin) recordNav(pane.id, origin, sessionId); else invalidateNav();
}

/** Sync input, render, save layout and fetch state after pane replacement. */
function finishPaneChange(pane: Pane) {
  hooks.syncComposer();
  scheduleRender();
  scheduleLayoutSave();
  void refreshPane(pane);
}

/** Back and forward navigation attach this conversation to exactly this pane. Never choose another pane, split or move focus. probe.focus handles focus. */
function applyPaneSession(pane: Pane, sessionId: string) {
  if (pane.terminal || (pane.sessionId === sessionId && !pane.showingNew)) return;
  attachSession(pane, sessionId, null);
  finishPaneChange(pane);
}

/** Attach here without shifting focus for AI-opened child conversations in pane-place.ts. Do nothing for terminal panes. */
export function placeSessionInPane(pane: Pane, sessionId: string): void { applyPaneSession(pane, sessionId); }

/** Focus the pane already showing this conversation and enlarge it if solo mode is active. */
function focusOpenPane(owner: Pane): Pane {
  if (app.soloId && app.soloId !== owner.id) app.soloId = owner.id;
  if (app.focusedId !== owner.id) scheduleLayoutSave();
  setFocusedId(owner.id);
  hooks.syncComposer();
  scheduleRender();
  return owner;
}

/**
 * Place a newly created conversation in the pane that created it.
 * Never sync the composer before the pane has conversation content. Otherwise the first typed message is overwritten and saved as an empty draft.
 */
/** Use default engine and model unless explicitly selected. reset discards explicit choices and restores defaults. */
export function followNewChatDefault(reset = false, only?: Pane) {
  applyNewChatDefault(app.newChat, reset);
  for (const pane of only ? [only] : sessionPanes()) if (pane.newChoice) applyNewChatDefault(pane.newChoice, reset);
}

function applyNewChatDefault(target: NewChoice, reset: boolean) {
  if (reset) target.chosen = false;
  const next = app.snapshot?.newChatDefault;
  // Replace explicitly selected disabled engines with an enabled new conversation default.
  if (!next || (target.chosen && isEngineOn(target.engine, app.snapshot?.engineEnabled))) return;
  target.engine = next.engine;
  target.model = next.model;
  // Store only explicit account choices in account. newChatAccount always rereads inherited choices from current defaults.
  target.account = undefined;
  target.accountPicked = false;
  target.effort = next.efforts?.[next.engine] ?? null;
  // Use default speed only when present in that account's current model list. Never fall back to the default account's list.
  const account = next.accounts?.[next.engine] ?? undefined;
  const info = app.snapshot?.engines[next.engine];
  const speed = next.speeds?.[next.engine];
  target.speed = speed && (account ? info?.accounts?.find(item => item.id === account)?.models : info?.models)?.find(item => item.id === next.model)?.speeds?.some(item => item.id === speed) ? speed : null;
}

/** Resolve engine login ('login'), additional account ('account'), no selection without a default ('none') or removed engine login ('removed'). */
export type NewChatAccount = { kind: 'login' } | { kind: 'account'; id: string } | { kind: 'none' } | { kind: 'removed' };

/** Share new conversation account resolution across composer display, sending and creation from attachments. */
export function newChatAccount(chat: { engine: EngineId; account?: string; accountPicked?: boolean } = app.newChat): NewChatAccount {
  const snapshot = app.snapshot;
  let account = chat.account;
  // Ignore account without explicit selection. Follow current engine settings, where absent means engine login and null means no default.
  if (!chat.accountPicked) {
    const fallback = snapshot?.newChatDefault.accounts?.[chat.engine];
    if (fallback === null) return { kind: 'none' };
    account = fallback ?? undefined;
  }
  if (account) return { kind: 'account', id: account };
  if (snapshot?.engineLogins?.[chat.engine]?.removed) return { kind: 'removed' };
  return { kind: 'login' };
}

/** Actual additional account ID for a new conversation, absent for engine login or blocked states. */
export function newChatAccountId(chat: { engine: EngineId; account?: string; accountPicked?: boolean } = app.newChat): string | undefined {
  const state = newChatAccount(chat);
  return state.kind === 'account' ? state.id : undefined;
}

/** Account problem blocking conversation creation, or empty text if none. */
export function newChatAccountProblem(chat: { engine: EngineId; account?: string; accountPicked?: boolean } = app.newChat): string {
  const state = newChatAccount(chat);
  if (state.kind === 'none') return composerText('composer.account.pick', { engine: ENGINE_LABELS[chat.engine] });
  if (state.kind === 'removed') return composerText('composer.account.removed', { engine: ENGINE_LABELS[chat.engine] });
  return '';
}

/**
 * For create-session send the additional account ID or explicit 'default' for engine login.
 * Omit the field for older hosts lacking accounts-v2 support that do not recognize 'default'.
 */
export function createAccountField(chat: { engine: EngineId; account?: string; accountPicked?: boolean } = app.newChat): { account?: string; accountAuto?: true } {
  const id = newChatAccountId(chat);
  const auto = chat.accountPicked !== true && hostSupports(GUEST_FEATURE_START_PICK) ? { accountAuto: true as const } : {};
  if (id) return { ...auto, account: id };
  return hostSupports(GUEST_FEATURE_ACCOUNTS_V2) ? { ...auto, account: 'default' } : auto;
}

/**
 * After sending a new conversation, reset input and defaults only clearing text if unchanged. Preserve text entered meanwhile.
 */
export function finishNewChat(sent: string, pane: Pane) {
  const target = newChoice(pane);
  if (pane.newText === sent) pane.newText = '';
  // The preview closed while its chat was being created. The text now lives in that chat.
  if (pane !== peekPane && !app.panes.includes(pane) && heldNewChat?.text === sent) heldNewChat = null;
  target.issue = undefined;
  applyNewChatDefault(target, true);
}

export function adoptCreatedSession(pane: Pane, session: Session) {
  attachSession(pane, session.id, session);
  // Previews stay outside the layout, so the selected set pane must not change.
  if (app.panes.includes(pane)) setFocusedId(pane.id);
  finishPaneChange(pane);
}

/**
 * Use the selected sidebar project and its folder on project tabs. On the conversations tab use the current default path without project membership
 * even inside a project directory. Defer selection until initial state identifies the project.
 */
export function openingDest(): NewChatDest | undefined {
  const snapshot = app.snapshot;
  if (!snapshot) return undefined;
  const project = app.workspace ? snapshot.projects.find(item => item.id === app.workspace) : undefined;
  // Older hosts omit projectId on creation. Keep only the project path so membership display, return button, engine terminal and sending share one destination.
  if (project && !hostSupports(GUEST_FEATURE_SESSION_PROJECT)) return { path: project.path };
  if (project) return { projectId: project.id, path: project.path };
  // Outside project or folder openings, default to no folder. Use a path only for a selected folder.
  // Leave folderless destinations pathless. Supplying the app work root would expose it to the pane's terminal and library.
  return app.newChat.projectPath ? { path: app.newChat.projectPath } : { path: '', noFolder: true };
}

/** New pane destination. Compute it now if unset before initial state. */
export function paneDest(pane: Pane): NewChatDest | undefined {
  return pane.showingNew ? pane.dest ?? openingDest() : undefined;
}

/**
 * Changing the working location updates only this pane's destination and preserves project membership.
 * For unassigned panes also remember the default path for subsequent chats. An empty path restores the default.
 * Remove the organizational folderId inherited from a folder header because the changed path invalidates it.
 */
export function setPaneDestPath(pane: Pane, path: string) {
  if (!pane.showingNew) return;
  const current = pane.dest ?? openingDest();
  const project = current?.projectId ? app.snapshot?.projects.find(item => item.id === current.projectId) : undefined;
  if (!current?.projectId) app.newChat.projectPath = path;
  // Resetting an unassigned pane defaults to no folder.
  applyPaneDest(pane, { ...(current?.projectId ? { projectId: current.projectId } : {}),
    path: path || project?.path || '', ...(!path && !project ? { noFolder: true as const } : {}) });
}

/** Remove the new pane's working folder and project membership. Clear the default path so subsequent chats inherit no folder. */
export function setPaneDestNoFolder(pane: Pane) {
  if (!pane.showingNew) return;
  app.newChat.projectPath = '';
  applyPaneDest(pane, { path: '', noFolder: true });
}

/**
 * Replace the entire destination, including project membership when selecting a registered project in the folder picker.
 * Without projectId remove membership and remember the new chat default path. Drop folderId from the folder header.
 */
export function setPaneDestTarget(pane: Pane, target: { path: string; projectId?: string }) {
  if (!pane.showingNew) return;
  // As in openingDest, omit membership for older hosts whose creation requests exclude projectId.
  const projectId = hostSupports(GUEST_FEATURE_SESSION_PROJECT) ? target.projectId : undefined;
  if (!projectId) app.newChat.projectPath = target.path;
  applyPaneDest(pane, { ...(projectId ? { projectId } : {}), path: target.path });
}

/** Path selected to keep the working directory unchanged at a work root in worktree-ui.ts. Hold only in memory until sending. */
export const chatFolderHereChosen = new Set<string>();

/**
 * Called once by start-board.ts finishNow after completing setup via Get started. Preselect the trusted folder only for an untouched focused new pane without folder or draft.
 * Set only this destination. Leave app.newChat.projectPath unset so subsequent chats remain folderless.
 */
export function prefillFirstChatFolder() {
  const snapshot = app.snapshot;
  if (!snapshot?.firstRun.trusted) return;
  const { path, restartRequired, problem } = snapshot.workspace;
  if (!path || restartRequired || problem) return;
  const pane = focusedPane();
  if (pane.terminal || !pane.showingNew || pane.newText || app.newChat.projectPath) return;
  // Preserve panes with an existing project, organizational folder or path selection.
  if (!paneDest(pane)?.noFolder) return;
  applyPaneDest(pane, { path });
  // Trusted work roots normally default to new subdirectories. Start directly in the newly trusted folder.
  chatFolderHereChosen.add(path);
}

function applyPaneDest(pane: Pane, dest: NewChatDest) {
  pane.dest = dest;
  // Clear the pending issue for issue-based chats when switching destinations.
  if (pane.newChoice?.issue && pane.newChoice.issue.folder !== dest.path) pane.newChoice.issue = undefined;
  pane.renderedKey = '';
  scheduleRender();
  scheduleLayoutSave();
  noteDestChanged(pane);
}

/** The new chat that openNewChat reuses instead of opening a preview: an open new chat preview, or a sole pane already showing a new chat. */
export function reusableNewChat(): Pane | undefined {
  if (peekPane?.showingNew && !peekPane.terminal) return peekPane;
  const sole = app.panes.length === 1 && !peekPane ? app.panes[0] : undefined;
  return sole?.showingNew && !sole.terminal ? sole : undefined;
}

/**
 * Open a new chat from a user action without changing the current set. It opens as a preview and joins the set only through "Add to set".
 * showNewChat remains the way to clear one specific pane. Return the pane showing the new chat, or null if none could open.
 */
export function openNewChat(temporary = false, options: Omit<NewChatOpen, 'temporary'> = {}): Pane | null {
  const open = { temporary, ...options };
  const reused = reusableNewChat();
  if (reused && reused === peekPane) {
    settleNewPeek(reused, open);
    noteDestChanged(reused);
    hooks.syncComposer();
    scheduleRender();
    return reused;
  }
  if (!reused && peekNewChat(open)) return peekPane;
  const held = reused && !hasNewChatInput(reused) ? heldNewChat : null;
  if (held) heldNewChat = null;
  showNewChat(reused, temporary, options.keepChoice, held ? { input: held } : undefined);
  const pane = focusedPane();
  if (!pane.showingNew) return null;
  if (options.dest) applyPaneDest(pane, options.dest);
  return pane;
}

/** "Add to set" before the first send: turn this pane into a new chat holding the preview's input. */
export function placeNewChatInput(target: Pane, input: NewChatInput): boolean {
  // Closing the preview also held this input.
  heldNewChat = null;
  showNewChat(target, input.temporary, true, { input });
  const pane = focusedPane();
  if (input.dest && pane.showingNew) applyPaneDest(pane, input.dest);
  return pane.showingNew;
}

/** Resolve the reason Grok cannot run in temporary chats in the current UI language at use time. */
export function temporaryGrokNote(): string { return workMiscText('workMisc.state.temporaryGrok'); }

/** Block temporary chats when the selected new chat engine is Grok. Return empty text if allowed. Without a pane, check what openNewChat would open. */
export function temporaryChatBlock(pane?: Pane): string {
  if (!pane) {
    const reused = reusableNewChat();
    const choice = reused && (hasNewChatInput(reused) || !heldNewChat) ? newChoice(reused) : heldNewChat?.choice ?? app.newChat;
    return choice.engine === 'grok' ? temporaryGrokNote() : '';
  }
  // Check the actual target (chatPaneFor for terminals). Use its choices for an existing new pane, otherwise the choices it would inherit.
  const opened = pane.terminal ? existingChatPane() : pane;
  return (opened?.showingNew ? newChoice(opened) : app.newChat).engine === 'grok' ? temporaryGrokNote() : '';
}

export function showNewChat(target = focusedPane(), temporary = false, keepChoice = false, options?: { keepFocus?: boolean; input?: NewChatInput }) {
  const pane = chatPaneFor(target);
  if (!pane) return;
  // Inactive panes cleared after switching sets never take composer input or closed panes' drafts and choices.
  const background = options?.keepFocus && pane !== focusedPane();
  drafts.flushScheduled(pane.sessionId);
  // Preserve the selected new chat engine and model on temporary opening. Block Grok beforehand.
  // keepChoice also preserves selections when CLI or link prompts show a new pane to confirm replacement (link-prefill.ts).
  if (!background) followNewChatDefault(!temporary && !keepChoice, pane);
  // Remember the departing conversation when clearing an attached pane. Record it in navigation history when the next conversation attaches.
  if (pane.sessionId && !pane.showingNew) notePendingFrom(pane.id, pane.sessionId);
  if (!pane.showingNew) { pane.newText = ''; pane.newChoice = undefined; noteNewEnded(pane); }
  pane.showingNew = true; pane.newTemporary = temporary; pane.dest = openingDest();
  if (background) {
    newChoice(pane, false);
  } else {
    if (options?.input) applyNewChatInput(pane, options.input); else takeCarriedNewText(pane);
    // Opening another destination also clears the pending issue for issue-based chats.
    const choice = newChoice(pane);
    if (choice.issue && choice.issue.folder !== pane.dest?.path) choice.issue = undefined;
  }
  pane.sessionId = undefined; pane.session = null; pane.lockReason = ''; pane.run = null; pane.relocatable = false; pane.handoffPlan = null; pane.renderedKey = ''; resetWindow(pane);
  ++pane.ticket;
  notePaneAssignment(); invalidateNav();
  if (!background) {
    setFocusedId(pane.id);
    hooks.syncComposer();
  }
  scheduleRender();
  scheduleLayoutSave();
}

/**
 * Terminal panes cannot become chats. Prefer the last selected chat pane, then another chat pane, then a new split beside the terminal.
 * Notify and return null if no further split is possible.
 */
function existingChatPane(): Pane | undefined {
  const chats = app.panes.filter(other => !other.terminal);
  return chats.find(other => other.id === app.lastChatId) ?? chats.find(other => other.showingNew) ?? chats[0];
}
export function chatPaneFor(pane: Pane, carry = true): Pane | null {
  if (pane === peekPane) {
    peekPane.peek.close();
    pane = layoutFocus();
  }
  if (!pane.terminal) return pane;
  const found = existingChatPane();
  if (found) return found;
  if (!app.tree || app.display.narrow || app.panes.length >= MAX_LEAVES) { toast(workMiscText('workMisc.state.noRoomChat'), 3000); return null; }
  const added = createPane(true, undefined, carry);
  app.tree = splitLeaf(app.tree, pane.id, 'h', added.id);
  orderPanes();
  resetDisplay([pane.id, added.id]);
  return added;
}

/**
 * Detect neutral directories for folderless conversations so Files and Git panels explain the missing working directory instead of warning about broad scope.
 * Use isNoFolderPathShape independently of backend messages. Recognize both per-conversation and legacy shared directories.
 */
export function noFolderChatAt(folder: string): boolean {
  return Boolean(folder) && isNoFolderPathShape(folder);
}

/** Is the new pane folderless before its first send? No conversation directory exists yet. */
export function newPaneNoFolder(pane: Pane): boolean {
  return pane.showingNew && !pane.terminal && paneDest(pane)?.noFolder === true;
}

/**
 * Resolve the pane directory from terminal, conversation, new chat selection and app working directory in that order.
 * Folderless panes before first send return empty text without falling back to the app work root.
 */
export function paneFolder(pane: Pane): string {
  const terminal = pane.terminal;
  const known = (terminal?.sessionId ? currentEngineCwd(terminal.sessionId, terminal.cwd) : terminal?.cwd) || paneSession(pane)?.projectPath;
  if (known) return known;
  if (newPaneNoFolder(pane)) return '';
  return (pane.showingNew ? paneDest(pane)?.path || app.newChat.projectPath : '') || app.snapshot?.workspace.path || '';
}

/**
 * Open a shell terminal in the selected pane if it is an empty new chat. Otherwise split it
 * side by side and open in the new pane using the selected pane's directory.
 */
/** Is the pane visible, accounting for solo mode and the right panel? */
export function paneVisible(pane: Pane): boolean {
  if (pane === peekPane) return true;
  // Match displayTree in panes.ts. One pane always fits, so render only the solo pane even at reduced width.
  const ids = app.soloId ? [app.soloId] : app.display.leafIds ?? app.panes.map(other => other.id);
  return ids.includes(pane.id);
}

/**
 * Whether a terminal takes over this pane. When opened from the preview, the user did not pick the set pane behind it,
 * so a new chat with unsent input there is kept and the terminal splits instead.
 */
function terminalReuses(pane: Pane, keepInput: boolean): boolean {
  return pane.showingNew && !pane.terminal && !(keepInput && hasNewChatInput(pane));
}

/** Reason no terminal slot is available. Reuse a new chat pane or require a possible split. */
function terminalSlotProblem(from: Pane, keepInput?: boolean): string | null {
  const reason = terminalSlotReason(from, keepInput);
  if (reason === 'narrow') return workMiscText('workMisc.state.narrow');
  if (reason === 'max') return workMiscText('workMisc.state.maxPanels', { max: MAX_LEAVES });
  return null;
}

/** Classify insufficient width or pane limit, returning null if placement is possible. */
export function terminalSlotReason(from: Pane, keepInput = from === peekPane): 'narrow' | 'max' | null {
  if (terminalReuses(from === peekPane ? layoutFocus() : from, keepInput)) return null;
  if (!app.tree || app.display.narrow) return 'narrow';
  if (app.panes.length >= MAX_LEAVES) return 'max';
  return null;
}

/** Reuse a new chat pane for the terminal or split alongside it. Notify and return null if splitting fails. keepInput protects a pane holding unsent input. */
function terminalSlot(from: Pane, keepInput = from === peekPane): Pane | null {
  const problem = terminalSlotProblem(from, keepInput);
  if (from === peekPane) {
    peekPane!.peek.close();
    from = layoutFocus();
  }
  if (terminalReuses(from, keepInput)) return from;
  if (problem || !app.tree) { toast(problem ?? workMiscText('workMisc.state.narrow'), 3000); return null; }
  const pane = createPane(false);
  app.tree = splitLeaf(app.tree, from.id, 'h', pane.id);
  orderPanes();
  resetDisplay([from.id, pane.id]);
  return pane;
}

/** keepFocus prevents AI-created terminals from taking focus during typing. If already focused, sync only the composer. */
function showTerminal(pane: Pane, terminal: TerminalState, keepFocus = false) {
  pane.terminal = terminal;
  pane.showingNew = false; pane.dest = undefined; pane.sessionId = undefined; pane.session = null; pane.lockReason = ''; pane.run = null; pane.relocatable = false; pane.handoffPlan = null; pane.renderedKey = '';
  resetWindow(pane);
  ++pane.ticket;
  clearNavPending(pane.id); notePaneAssignment(); invalidateNav();
  if (!keepFocus) setFocusedId(pane.id);
  if (!keepFocus || app.focusedId === pane.id) hooks.syncComposer();
  scheduleRender();
  scheduleLayoutSave();
}

/** Open a listed engine terminal conversation or switch to its existing pane. Start or resume its CLI when visible. */
export function openTerminalSession(sessionId: string, from = focusedPane(), options: { keepFocus?: boolean; keepInput?: boolean } = {}): Pane | null {
  const owner = app.panes.find(pane => pane.terminal?.sessionId === sessionId);
  if (owner) return options.keepFocus ? owner : focusOpenPane(owner);
  if (setsLink?.heldInOtherSet(sessionId)) {
    if (options.keepFocus || !setsLink.revealInOtherSet(sessionId, 'human')) return null;
    return paneShowing(sessionId) ?? null;
  }
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  if (!summary?.terminal) return null;
  const pane = terminalSlot(from, options.keepInput);
  if (!pane) return null;
  showTerminal(pane, takeEngineTerminal(summary), options.keepFocus);
  return pane;
}

/** Add a previewed engine terminal conversation to the selected set pane, keeping its previous conversation listed. Reattach the shell detached by the preview. */
export function placeTerminalSession(sessionId: string, pane: Pane): Pane | null {
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  if (!summary?.terminal || !app.panes.includes(pane) || pane.terminal || paneShowing(sessionId)) return null;
  showTerminal(pane, takeEngineTerminal(summary));
  return pane;
}

// This may be a late unsequenced response. Wait for the next normal update if pending undo or similar leaves the list incomplete.
const missingTerminals = new Map<Pane, { terminal: TerminalState; id: string }>();

export function checkMissingTerminal(pane: Pane) {
  const terminal = pane.terminal;
  if (!terminal?.sessionId || missingTerminals.get(pane)?.terminal === terminal || app.backendUnavailable) return;
  missingTerminals.set(pane, { terminal, id: terminal.sessionId });
  void refreshPane(pane);
}

/** Transfer a matching previewed terminal's state to the pane and close the drawer so two listeners cannot compete or disconnect the shared shell on closure. */
function adoptPeekTerminal(same: (terminal: TerminalState) => boolean): TerminalState | null {
  const pane = peekPane;
  const terminal = pane?.terminal;
  if (!pane || !terminal || terminal.disposed || !same(terminal)) return null;
  pane.terminal = undefined;
  // Use the drawer's own close path to clean up the composer, listeners and layer together.
  pane.peek.close();
  return terminal;
}

function takeEngineTerminal(summary: SessionSummary) {
  const sessionId = summary.id;
  const adopted = adoptPeekTerminal(terminal => terminal.sessionId === sessionId);
  if (adopted) return adopted;
  // Claim matching engine terminal state parked in another set to avoid duplicate attachments replacing output listeners or closing the shared shell when one is removed.
  const held = setsLink?.claimTerminal(sessionId);
  const moved = held?.terminal;
  if (held) held.terminal = undefined;
  if (held) discardPane(held);
  return moved ?? newEngineTerminalState(sessionId, engineIdOf(summary.engine), summary.projectPath);
}

/**
 * Use a new chat pane's destination unchanged for engine terminals. Otherwise use paneFolder and inherit saved project membership
 * from a chat or engine terminal conversation only for the same working directory. For shell or conversationless panes use the selected sidebar project
 * only if it contains the folder. Otherwise leave unassigned. Use only a supplied organizational folder or let the backend choose the project's default.
 */
function engineTerminalDest(from: Pane, cwd: string): { path: string; projectId?: string; folderId?: string } {
  if (from.showingNew && !from.terminal) {
    const dest = paneDest(from);
    if (dest) return dest;
  }
  const snapshot = app.snapshot;
  const sessionId = from.terminal?.sessionId ?? paneSession(from)?.id;
  const summary = sessionId ? snapshot?.sessions.find(item => item.id === sessionId) : undefined;
  if (summary) return { path: cwd, ...(summary.projectPath === cwd && summary.projectId ? { projectId: summary.projectId } : {}) };
  const project = app.workspace ? snapshot?.projects.find(item => item.id === app.workspace) : undefined;
  return { path: cwd, ...(project && insideFolder(cwd, project.path) ? { projectId: project.id } : {}) };
}

/** setTerminalDest over the chats of the panes in the current set, excluding the preview. */
function currentSetDest() {
  const chats = app.panes.flatMap(pane => pane.terminal ? pane.terminal.sessionId ?? [] : !pane.showingNew && pane.sessionId ? pane.sessionId : []);
  return setTerminalDest(chats, app.snapshot?.sessions ?? [], app.snapshot?.projects ?? []);
}

/**
 * A terminal a user opens goes to the preview when the set has several panes, unless it fills an empty new chat pane,
 * and whenever it is opened from the preview. An account login prefers the preview over an empty new chat.
 */
export function prefersPeek(from: Pane, login = false): boolean {
  if (!setsLink?.currentSetId()) return false;
  return from === peekPane || app.panes.length > 1 && (login || !(from.showingNew && !from.terminal && !hasNewChatInput(from)));
}

/**
 * Create an engine terminal conversation and open its pane.
 * Use the engine's default new chat account and model. A user's terminal follows the pane set (currentSetDest).
 * AI commands keep their dest, or the calling pane's folder and membership (engineTerminalDest).
 */
export async function openEngineTerminal(engine: EngineId, from = focusedPane(), accountId?: string | null, options: { inPlaceWhenFull?: boolean; peek?: boolean } = {}) {
  const result = await createEngineTerminal(engine, from, accountId, options);
  if (!result.ok && result.message) toast(result.message, result.toastMs);
}

/** Terminal creation result. Failures include user message (empty suppresses notification) and display duration. AI branches on reason. */
export type TerminalOpenResult =
  | { ok: true; pane: Pane }
  | { ok: false; reason: 'unavailable' | 'workspace' | 'narrow' | 'max' | 'account' | 'failed' | 'gone'; message: string; toastMs: number; /** Original backend rejection error to preserve bilingual AI failure messages. */ cause?: unknown; /** Conversation ID if creation succeeded but pane opening failed. */ createdSessionId?: string };

/** Track AI engine terminal creation with keepFocus separately because app.creating locks new chat input and interrupts typing. */
let quietTerminalCreating = false;

const terminalOpenFailure = (reason: Extract<TerminalOpenResult, { ok: false }>['reason'], message = '', toastMs = 3000, cause?: unknown): TerminalOpenResult => ({ ok: false, reason, message, toastMs, ...(cause !== undefined ? { cause } : {}) });

/** Create an engine terminal conversation and open its pane for openEngineTerminal. Return results without notifications. */
export async function createEngineTerminal(engine: EngineId, from = focusedPane(), accountId?: string | null, options: { inPlaceWhenFull?: boolean; /** In multi-pane sets prefer a temporary preview so account login leaves visible panes intact. Fall back to placement below on failure. */ peek?: boolean; /** Preserve pane focus for AI screen commands. */ keepFocus?: boolean; /** Override the selected pane destination with the AI command target conversation. */ dest?: { path: string; noFolder?: true; projectId?: string; folderId?: string }; /** Recheck AI target placement after the final await. If absent, do not open or fall back to from or the focused pane. */ placeAfter?: () => Pane | undefined } = {}): Promise<TerminalOpenResult> {

  if (app.backendUnavailable || app.creating) return terminalOpenFailure('unavailable');
  // Explain ongoing AI creation to users trying to open a terminal because only manual creation visibly disables buttons and menus.
  if (quietTerminalCreating) return terminalOpenFailure('unavailable', options.keepFocus ? '' : workMiscText('workMisc.state.terminalBusy'));
  const given = options.dest ?? (options.keepFocus ? undefined : currentSetDest());
  const cwd = given ? given.path : paneFolder(from);
  const snapshot = app.snapshot;
  // With no folder, pass noFolder instead of a path so the backend assigns a dedicated neutral directory.
  const noFolder = given ? given.noFolder === true : newPaneNoFolder(from);
  if ((!cwd && !noFolder) || !snapshot) return terminalOpenFailure('workspace', workMiscText('workMisc.state.block.noWorkspace'));
  // Avoid creating a conversation without pane space to prevent empty list entries.
  // Only account login via inPlaceWhenFull can reuse an existing pane when full to keep login accessible.
  // Prefer an empty new chat, then the focused nonterminal pane, then the first other nonterminal pane. Block if every pane is a terminal.
  const pickInPlacePane = () => app.panes.find(pane => pane.showingNew && !pane.terminal)
    ?? (() => { const focus = layoutFocus(); return focus.terminal ? undefined : focus; })()
    ?? app.panes.find(pane => !pane.terminal);
  const peek = options.peek === true && prefersPeek(from, options.inPlaceWhenFull);
  const problem = terminalSlotProblem(from);
  const inPlacePane = problem && options.inPlaceWhenFull ? pickInPlacePane() : undefined;
  const inPlace = Boolean(inPlacePane);
  if (problem && !inPlace && !peek) return terminalOpenFailure(terminalSlotReason(from) === 'max' ? 'max' : 'narrow', problem);
  // Account row login supplies accountId (null selects the default account). Omission uses new chat defaults.
  // Block missing defaults (null) and removed engine logins without substituting engine login.
  const fallback = snapshot.newChatDefault.accounts?.[engine];
  const picked = accountId === undefined ? fallback : accountId ?? undefined;
  if (picked === null || (!picked && snapshot.engineLogins?.[engine]?.removed)) {
    return terminalOpenFailure('account', newChatAccountProblem({ engine, account: undefined, accountPicked: false }) || composerText('composer.account.pick', { engine: ENGINE_LABELS[engine] }), 5000);
  }
  const account = picked;
  const model = snapshot.newChatDefault.models?.[engine] ?? app.newChat.model;
  const before = new Set(snapshot.sessions.map(item => item.id));
  // Capture the destination before waiting. Sidebar changes during creation cannot alter this request.
  const dest: { path: string; projectId?: string; folderId?: string } = given ?? engineTerminalDest(from, cwd);
  const projectId = dest.projectId;
  const folderId = dest.folderId;
  // Lock new chat input during user-triggered terminal creation only. AI creation leaves input available.
  const quiet = options.keepFocus === true;
  if (quiet) quietTerminalCreating = true; else { app.creating = true; scheduleRender(); }
  let created: string | undefined;
  let failure: TerminalOpenResult | null = null;
  try {
    const value = await window.lair.request({ kind: 'create-session', ...(noFolder ? { noFolder: true as const } : { projectPath: cwd }), engine, model, terminal: true,
      ...createAccountField({ engine, account, accountPicked: true }), ...(projectId ? { projectId } : {}), ...(folderId ? { folderId } : {}) });
    const made = value.sessions.find(item => !before.has(item.id) && item.terminal);
    created = made?.id;
    await refreshAllAndWait();
  } catch (reason) {
    failure = terminalOpenFailure('failed', workMiscText('workMisc.state.terminalFailed', { engine: ENGINE_LABELS[engine], reason: messageOf(reason) }), 5000, reason);
  } finally { if (quiet) quietTerminalCreating = false; else { app.creating = false; scheduleRender(); } }
  if (!created) return failure ?? terminalOpenFailure('failed');
  // Report list refresh failures and open only conversations confirmed in the latest list.
  if (failure && !failure.ok && failure.message) toast(failure.message, failure.toastMs);
  if (options.placeAfter) {
    // Reevaluate placement because the user may have closed a pane or switched it to a new chat during creation.
    const place = options.placeAfter();
    const alreadyOpen = app.panes.some(pane => pane.terminal?.sessionId === created);
    const placed = place && (alreadyOpen || !terminalSlotReason(place)) ? openTerminalSession(created, place, { keepFocus: options.keepFocus }) : null;
    return placed ? { ok: true, pane: placed } : { ok: false, reason: 'gone', message: '', toastMs: 3000, createdSessionId: created };
  }
  if (peek && peekTerminal(created) && peekPane) return { ok: true, pane: peekPane };
  // If the chosen pane disappeared during creation, repeat selection in the same order and fall back to openTerminalSession if still unavailable.
  const inPlaceTarget = inPlacePane && (app.panes.includes(inPlacePane) ? inPlacePane : pickInPlacePane());
  // A preview or pane closed during creation leaves another pane as the target. Its unsent input must survive.
  const closed = !livePane(from);
  const target = inPlaceTarget ?? (closed ? layoutFocus() : from);
  if (inPlace && inPlaceTarget && !inPlaceTarget.terminal) {
    // Open in place without splitting. Keep the previous conversation in the list.
    const owner = app.panes.find(pane => pane.terminal?.sessionId === created);
    if (owner) return { ok: true, pane: options.keepFocus ? owner : focusOpenPane(owner) };
    const summary = app.snapshot?.sessions.find(item => item.id === created);
    // List refresh failure was already reported above. Include the ID so the AI can remember the created conversation.
    if (!summary?.terminal) return { ok: false, reason: 'gone', message: '', toastMs: 3000, createdSessionId: created };
    showTerminal(inPlaceTarget, takeEngineTerminal(summary), options.keepFocus);
    return { ok: true, pane: inPlaceTarget };
  }
  const opened = openTerminalSession(created, target, { keepFocus: options.keepFocus, ...(closed ? { keepInput: true } : {}) });
  return opened ? { ok: true, pane: opened } : terminalOpenFailure('gone');
}

/** A saved terminal ID from an earlier layout is live only if listed by the terminal helper process. */
export async function terminalAlive(id: string): Promise<boolean> {
  try { return (await window.lair.terminal.status()).some(item => item.id === id); } catch { return false; }
}

/**
 * Reattach legacy shell terminal panes by live ID. Never create a shell based solely on the folder.
 * Notify without opening for missing or expired IDs. Focus an existing pane for that ID. Engine terminals use openSession as conversations.
 */
export async function openLegacyTerminal(saved: SavedTerminal, from = focusedPane()): Promise<Pane | null> {
  if (saved.sessionId && saved.engine) return openSession(saved.sessionId, from, 'human');
  const owner = saved.id ? app.panes.find(pane => pane.terminal?.id === saved.id) : undefined;
  if (owner) return focusOpenPane(owner);
  if (!saved.id || !await terminalAlive(saved.id)) { toast(workMiscText('workMisc.state.terminalGone'), 4000); return null; }
  const pane = terminalSlot(app.panes.includes(from) ? from : layoutFocus());
  if (!pane) return null;
  const state = savedTerminalState(saved, false);
  // Never start a new shell based on the folder if the ID disappears before attachment (terminal.ts onGone).
  if (state.reattach) state.reattachOnly = true;
  showTerminal(pane, state);
  return pane;
}

/** Use options.cwd if supplied and type command immediately after shell startup only for commands selected by the user via buttons. */
export function openShellTerminal(from = focusedPane(), options: { cwd?: string; command?: string; /** Type without pressing Enter for terminal login. */ typeOnly?: boolean; /** Login only. Reuse a nonterminal pane when full. */ inPlaceWhenFull?: boolean } = {}) {
  const result = createShellTerminal(from, { ...options, peek: true });
  if (!result.ok && result.message) toast(result.message, result.toastMs);
}

/** Create a shell pane for openShellTerminal using the configured shell when shellId is absent. Return results without notifications. Access the attached terminal via pane.terminal. */
export function createShellTerminal(from = focusedPane(), options: { cwd?: string; shellId?: string; command?: string; typeOnly?: boolean; /** Login only. Reuse a nonterminal pane when full. */ inPlaceWhenFull?: boolean; /** A user's terminal: open it in the preview when prefersPeek says so. */ peek?: boolean; /** Preserve pane focus for AI screen commands. */ keepFocus?: boolean } = {}): TerminalOpenResult {

  // Without a given folder follow the pane set. A shell needs a directory, so one with no folder starts at the app work root.
  const cwd = options.cwd || currentSetDest().path || app.snapshot?.workspace.path || '';
  if (!cwd) return terminalOpenFailure('workspace', workMiscText('workMisc.state.block.noWorkspace'));
  const newState = () => {
    const terminal = newTerminalState(cwd, options.shellId);
    if (options.command) { terminal.pendingCommand = options.command; terminal.pendingTypeOnly = options.typeOnly; }
    return terminal;
  };
  if (options.peek && prefersPeek(from, options.inPlaceWhenFull) && shellPeek(newState()) && peekPane) return { ok: true, pane: peekPane };
  // As in terminalSlot, a shell placed from the preview goes into the set behind it.
  const fromPeek = from === peekPane;
  if (fromPeek) {
    peekPane!.peek.close();
    from = layoutFocus();
  }
  let pane = from;
  if (!terminalReuses(from, fromPeek)) {
    const failure = !app.tree || app.display.narrow ? terminalOpenFailure('narrow', workMiscText('workMisc.state.narrow'))
      : app.panes.length >= MAX_LEAVES ? terminalOpenFailure('max', workMiscText('workMisc.state.maxPanels', { max: MAX_LEAVES }), 2500) : null;
    if (failure) {
      // Only login via inPlaceWhenFull may reuse a nonterminal pane when full. Follow engine terminal priority and skip running panes.
      const free = (candidate: Pane): boolean => !candidate.terminal && !candidate.run;
      const target = options.inPlaceWhenFull
        ? app.panes.find(candidate => candidate.showingNew && free(candidate)) ?? (free(layoutFocus()) ? layoutFocus() : undefined) ?? app.panes.find(free)
        : undefined;
      if (!target) return failure;
      pane = target;
    } else {
      pane = createPane(false);
      app.tree = splitLeaf(app.tree!, from.id, 'h', pane.id);
      orderPanes();
      resetDisplay([from.id, pane.id]);
    }
  }
  showTerminal(pane, newState(), options.keepFocus);
  return { ok: true, pane };
}

/** Open a shell that no pane shows, by the same placement rule as a new terminal. */
export function reopenShell(terminal: TerminalState) {
  const from = focusedPane();
  takeParkedShell(terminal.id);
  if (prefersPeek(from) && shellPeek(terminal)) return;
  const pane = terminalSlot(from);
  if (pane) showTerminal(pane, terminal);
  else parkShell(terminal);
}

/** Add a previewed shell to a set pane. */
export function placeShellTerminal(terminal: TerminalState, pane: Pane): boolean {
  if (terminal.disposed || !app.panes.includes(pane) || pane.terminal) return false;
  takeParkedShell(terminal.id);
  showTerminal(pane, terminal);
  return true;
}

export function focusPane(pane: Pane) {
  if (pane === peekPane) return;
  // Choose the return pane first because endPeek restores the composer when closing the drawer.
  const changed = app.focusedId !== pane.id;
  if (changed) setFocusedId(pane.id);
  const closing = peekPane?.peek.keepOnBlur ? null : peekPane;
  closing?.peek.close();
  if (!changed) return;
  repaceFocused();
  if (!closing) {
    hooks.syncComposer();
    scheduleRender();
  }
  scheduleLayoutSave();
}

// Selected panes for multi-send

/** Multi-send conversation ID from the engine CLI terminal or open chat. Return null for regular shells and new chats. */
export function paneTargetSession(pane: Pane): string | null {
  if (pane.terminal) return pane.terminal.sessionId ?? null;
  return pane.showingNew ? null : pane.sessionId ?? null;
}

/**
 * Shift toggles selection. Initially include the focused pane too. If it is ineligible, only move focus to the clicked pane.
 * When deselecting the focused pane, focus a remaining selection. Exit below two panes. Return true on change.
 */
export function toggleMultiPane(pane: Pane): boolean {
  const sessionId = paneTargetSession(pane);
  if (!sessionId || app.soloId || app.display.narrow || !paneVisible(pane)) return false;
  const picked = app.multiPanes;
  if (!picked.size) {
    const first = focusedPane();
    const firstSession = first ? paneTargetSession(first) : null;
    if (!first || !firstSession || !paneVisible(first)) { focusPane(pane); return false; }
    if (first.id === pane.id) return false;
    picked.set(first.id, firstSession);
    picked.set(pane.id, sessionId);
  } else if (picked.has(pane.id)) {
    picked.delete(pane.id);
  } else {
    picked.set(pane.id, sessionId);
  }
  app.multiGeneration += 1;
  if (picked.size > 0 && !picked.has(app.focusedId)) {
    // Focus even a sole remaining pane. normalizeMultiPanes in syncComposer exits the mode and restores its draft.
    const next = app.panes.find(other => picked.has(other.id));
    if (next) { focusPane(next); scheduleRender(); return true; }
  }
  hooks.syncComposer();
  scheduleRender();
  return true;
}

/** Clear all selections and return true on change. The caller invokes syncComposer. */
export function clearMultiPanes(): boolean {
  if (!app.multiPanes.size) return false;
  app.multiPanes.clear();
  app.multiGeneration += 1;
  scheduleRender();
  return true;
}

/**
 * Remove missing, hidden or switched panes. Clear all in solo mode, narrow windows, when focus leaves selection or when fewer than two remain.
 * Return true on change. Call at syncComposer entry and during composer rendering. If rendering detects changes, call syncComposer again to restore the original draft.
 */
export function normalizeMultiPanes(): boolean {
  const picked = app.multiPanes;
  if (!picked.size) return false;
  const before = picked.size;
  if (app.soloId || app.display.narrow) picked.clear();
  else {
    for (const [paneId, sessionId] of picked) {
      const pane = app.panes.find(other => other.id === paneId);
      if (!pane || !paneVisible(pane) || paneTargetSession(pane) !== sessionId) picked.delete(paneId);
    }
    if (picked.size < 2 || !picked.has(app.focusedId)) picked.clear();
  }
  if (picked.size === before) return false;
  app.multiGeneration += 1;
  scheduleRender();
  return true;
}

/**
 * Remove the pane and clean up scroll monitoring and UI elements. Keep its conversation, execution and draft in the runtime and draft store.
 * Pending or scheduled refreshes may lose global sidebar and settings responses. Fetch full state once after the caller chooses the new focused pane.
 */
function dropPane(pane: Pane) {
  missingTerminals.delete(pane);
  drafts.flushScheduled(pane.sessionId);
  const pendingRefresh = pane.refreshing !== null || pane.refreshAgain !== null;
  app.panes = app.panes.filter(other => other !== pane);
  noteNewEnded(pane);
  // Discard budget selections when closing a new pane before sending.
  app.budgetChoice.delete(`pane:${pane.id}`);
  carryNewText(pane);
  // Pass nondefault choices from closed new panes to the next new pane via newChoice.
  const left = pane.showingNew && !pane.terminal ? pane.newChoice : undefined;
  if (left && (left.chosen || left.issue)) Object.assign(app.newChat, left);
  clearNavPending(pane.id); notePaneAssignment(); invalidateNav();
  if (pendingRefresh && !globalRefreshQueued) {
    globalRefreshQueued = true;
    queueMicrotask(() => {
      globalRefreshQueued = false;
      const next = focusedPane();
      if (next && app.panes.includes(next) && !app.backendUnavailable) void refreshPane(next);
    });
  }
  if (pane.terminal) disposeTerminal(pane.terminal);
  ++pane.ticket;
  pane.dispose?.();
  pane.host?.remove();
}

/** Exit solo mode and recompute visible panes on structural changes. */
function resetDisplay(requiredIds: string[] | null) {
  app.soloId = null;
  app.display.requiredIds = requiredIds;
  app.display.resetHysteresis = true;
}

/**
 * Split and focus a new chat pane. When limited width hides panes, block only side-by-side splits.
 * For vertical splits require both panes to meet minimum readable height. Use actual visible heights or grid dimensions and saved ratios for hidden windows.
 */
export function splitAvailability(paneId: string, dir: SplitDir): 'ok' | 'max' | 'narrow' | 'short' | 'missing' {
  const target = app.panes.find(pane => pane.id === paneId);
  if (!target) return 'missing';
  if (!app.tree) return 'narrow';
  // Calculate hidden pane dimensions from the grid and saved tree.
  const shown = !document.hidden && paneVisible(target) && (dir !== 'v' || (target.host?.clientHeight ?? 0) > 0);
  if (shown && dir === 'h' && app.display.narrow) return 'narrow';
  if (app.panes.length >= MAX_LEAVES) return 'max';
  const gap = dividerPx();
  if (shown) {
    if (dir === 'v' && (target.host?.clientHeight ?? 0) < PANE_MIN_V * 2 + gap) return 'short';
  } else {
    const grid = paneGridBox();
    const path = pathToLeaf(app.tree, paneId);
    const box = grid && path && boxAtPath(app.tree, path, grid, gap);
    if (dir === 'v' && (!box || box.height < PANE_MIN_V * 2 + gap)) return 'short';
    if (dir === 'h' && (!box || box.width < PANE_MIN_H * 2 + gap)) return 'narrow';
  }
  return 'ok';
}

export function splitPane(paneId: string, dir: SplitDir, options?: { keepFocus?: boolean }): ReturnType<typeof splitAvailability> {
  const status = splitAvailability(paneId, dir);
  if (status === 'max' && !options?.keepFocus) toast(workMiscText('workMisc.state.maxPanels', { max: MAX_LEAVES }), 2500);
  if (status !== 'ok' || !app.tree) return status;
  const added = createPane(true);
  markManualLayout();
  app.tree = splitLeaf(app.tree, paneId, dir, added.id);
  // Keep both newly split panes visible even when insufficient width hides other panes.
  finishAddedPane(added.id, [paneId, added.id], options?.keepFocus);
  hooks.syncComposer();
  scheduleRender();
  scheduleLayoutSave();
  return 'ok';
}

/**
 * When no empty pane exists, growTree in pane-tree.ts appends to the shortest row. On ties choose a new or first row to approach a 4:3 pane aspect ratio.
 * Return 'short' before creation if the pane area cannot accommodate minimum sizes.
 * Require only one visible pane. Protecting two in different columns could hide other panes in those columns.
 * With keepFocus protect the current focused pane even if width hides the new pane. Otherwise protect the new pane.
 */
export function growPane(options?: { keepFocus?: boolean; carry?: boolean }): 'ok' | 'max' | 'narrow' | 'short' {
  if (!app.tree) return 'narrow';
  if (app.panes.length >= MAX_LEAVES) {
    if (!options?.keepFocus) toast(workMiscText('workMisc.state.maxPanels', { max: MAX_LEAVES }), 2500);
    return 'max';
  }
  const box = paneGridBox();
  if (!box) return 'short';
  const id = nextPaneId();
  const auto = autoLayout();
  const gap = dividerPx();
  const next = auto ? autoPaneTree([...leaves(app.tree), id]) : growTree(app.tree, id, box, gap);
  if (!next || (auto && !leavesFitBox(next, box, gap))) return 'short';
  const focusedBefore = app.focusedId;
  const added = createPane(true, id, options?.carry);
  app.tree = next;
  finishAddedPane(added.id, options?.keepFocus ? [focusedBefore] : [added.id], options?.keepFocus);
  hooks.syncComposer();
  scheduleRender();
  scheduleLayoutSave();
  return 'ok';
}

function finishAddedPane(id: string, requiredIds: string[], keepFocus = false): void {
  orderPanes();
  resetDisplay(requiredIds);
  if (!keepFocus) setFocusedId(id);
}

/** Create a new chat pane at the specified edge. */
export function dockSessionAt(targetId: string, edge: DockEdge, sessionId: string): boolean {
  const tree = app.tree;
  if (!inputOpen() || !tree || app.soloId || app.display.narrow || app.panes.length >= MAX_LEAVES) return false;
  if (paneShowing(sessionId) || setsLink?.heldInOtherSet(sessionId) || app.snapshot?.sessions.find(item => item.id === sessionId)?.terminal) return false;
  const box = paneGridBox();
  if (!box) return false;
  const gap = dividerPx();
  const id = nextPaneId(false);
  if (!dockNewFits(tree, targetId, edge, box, gap, id)) return false;
  peekPane?.peek.close();
  const dir = edge === 'left' || edge === 'right' ? 'h' : 'v';
  const split = splitLeaf(tree, targetId, dir, id);
  markManualLayout();
  app.tree = equalizeSizes(moveLeaf(split, id, targetId, edge), box, gap);
  const pane = createPane(false, id, false);
  attachSession(pane, sessionId, null);
  setDisplayWidth(box.width);
  finishAddedPane(id, [targetId, id]);
  hooks.syncComposer();
  scheduleRender();
  void refreshPane(pane);
  flushLayoutSave();
  noteLayoutChanged();
  return true;
}

/** Split vertically. splitPane checks height and reports insufficient space. */
export function splitVertically(pane: Pane) {
  const status = splitPane(pane.id, 'v');
  if (status === 'short') toast(panesText('panes.host.tooShort'), 2500);
  return status === 'ok';
}

/**
 * Prompt before closing terminals running programs beyond the shell, such as development servers or CLIs. Closing terminates the shell and its descendants.
 * Skip prompting when only the shell awaits input.
 */
export async function confirmCloseTerminals(panes: readonly Pick<Pane, 'terminal'>[]): Promise<boolean> {
  // Use hook status for engine terminals. Prompt during work or approval waits, but skip while awaiting input. Conversations remain listed for resumption.
  // Prompt on unknown status such as Claude or Grok without Windows hooks. Never assume idle input.
  const working: string[] = [];
  const unknown: string[] = [];
  for (const pane of panes) {
    const terminal = pane.terminal;
    if (!terminal?.sessionId || terminal.status !== 'running') continue;
    const summary = app.snapshot?.sessions.find(item => item.id === terminal.sessionId);
    const state = summary?.terminal?.state;
    if (state === 'working' || state === 'asking') working.push(terminal.shellLabel || workMiscText('workMisc.state.engineFallback'));
    else if (state === undefined && summary) unknown.push(terminal.shellLabel || workMiscText('workMisc.state.engineFallback'));
  }
  if (working.length || unknown.length) {
    const names = [...new Set(working.length ? working : unknown)].slice(0, 3).join(', ');
    const body = working.length ? workMiscText('workMisc.state.close.working', { names }) : workMiscText('workMisc.state.close.unknown', { names });
    const ok = await confirmDialog({ title: workMiscText('workMisc.state.close.title'), body, confirmLabel: workMiscText('workMisc.state.close.confirm'), cancelLabel: workMiscText('workMisc.state.close.back'), danger: true });
    if (!ok) return false;
  }
  const busy = await busyTerminals(panes.flatMap(pane => pane.terminal && !pane.terminal.sessionId ? [pane.terminal] : []));
  if (!busy.size) return true;
  const names = [...new Set(busy.values())].slice(0, 3).join(', ');
  return confirmDialog({ title: workMiscText('workMisc.state.close.title'), body: workMiscText('workMisc.state.close.busy', { names, count: busy.size }),
    confirmLabel: workMiscText('workMisc.state.close.confirm'), cancelLabel: workMiscText('workMisc.state.close.back'), danger: true });
}

/**
 * Close a pane and give its sibling the space and focus. Prompt first for running terminal programs.
 * With keepFocus move focus only when closing the focused pane to preserve the user's active pane during AI closures and sync.
 */
export function closePane(pane: Pane, options?: { keepFocus?: boolean }): 'ok' | 'last' | 'missing' | 'terminal' {
  if (pane === peekPane) { peekPane.peek.close(); return 'ok'; }
  const keepFocus = options?.keepFocus === true;
  if (pane.terminal) {
    void confirmCloseTerminals([pane]).then(ok => { if (ok && app.panes.includes(pane)) closePaneNow(pane, keepFocus); });
    return 'terminal';
  }
  return closePaneNow(pane, keepFocus);
}

/**
 * Close terminals without an extra prompt because the AI approval card replaces confirmCloseTerminals. Close attached panes
 * and terminate their shells. For detached terminals only request termination. Async termination leaves completion unknown.
 */
export function closeTerminalNow(id: string): 'pane' | 'kill' {
  const pane = app.panes.find(item => item.terminal?.id === id);
  if (pane && closePaneNow(pane, true) === 'ok') return 'pane';
  void window.lair.terminal.kill(id).catch(() => undefined);
  return 'kill';
}

/** Convert the sole remaining terminal pane to a new chat instead of closing it. */
function closePaneNow(pane: Pane, keepFocus = false): 'ok' | 'last' | 'missing' {
  if (!app.panes.includes(pane)) return 'missing';
  if (pane.terminal && app.panes.length === 1 && app.panes[0] === pane) {
    missingTerminals.delete(pane);
    if (!keepFocus) peekPane?.peek.close();
    document.dispatchEvent(new CustomEvent('lair:pane-change'));
    disposeTerminal(pane.terminal);
    pane.terminal = undefined;
    pane.host?.remove();
    pane.dispose?.();
    pane.host = null;
    showNewChat(pane);
    return 'ok';
  }
  if (!app.tree || app.panes.length < 2) return 'last';
  // Children opened and closed before saving never reach the confirmed copy, so layout comparison cannot detect manual closure.
  const childId = !keepFocus && (pane.terminal?.sessionId ?? (!pane.showingNew && pane.sessionId));
  if (childId && !seenAsTemporary(childId)) {
    const loaded = paneSession(pane);
    if (loaded ? loaded.parent : app.snapshot?.sessions.some(item => item.id === childId && item.parentId)) {
      setsLink?.closeChild(childId);
    }
  }
  const next = siblingFirstLeaf(app.tree, pane.id);
  app.tree = autoLayout() ? autoPaneTree(leaves(app.tree).filter(id => id !== pane.id)) : removeLeaf(app.tree, pane.id);
  if (!keepFocus) peekPane?.peek.close();
  document.dispatchEvent(new CustomEvent('lair:pane-change', { detail: keepFocus ? { sessionId: paneTargetSession(pane) } : null }));
  dropPane(pane);
  orderPanes();
  resetDisplay(null);
  // With keepFocus during AI operations or sync, focus the sibling only when closing the focused pane. Otherwise preserve the user's pane.
  if (!keepFocus || app.focusedId === pane.id || !app.panes.some(other => other.id === app.focusedId)) {
    setFocusedId(next && app.panes.some(other => other.id === next) ? next : app.panes[0].id);
    hooks.syncComposer();
  }
  scheduleRender();
  scheduleLayoutSave();
  return 'ok';
}

/**
 * Swap two panes by dragging a title. Sizes and split directions stay fixed while conversations, drafts and scrolling follow panes.
 * Keep focus on the dragged pane and save immediately because the layout change completes in one action.
 * keepFocus preserves the focused pane during AI swaps.
 */
export function swapPanes(sourceId: string, targetId: string, options?: { keepFocus?: boolean }) {
  if (!app.tree) return;
  const next = swapLeaves(app.tree, sourceId, targetId);
  if (next === app.tree) return;
  markManualLayout();
  app.tree = next;
  orderPanes();
  if (!options?.keepFocus) {
    setFocusedId(sourceId);
    hooks.syncComposer();
  }
  scheduleRender();
  flushLayoutSave();
  noteLayoutChanged(); // Notify the set overview to redraw even for immediately saved changes.
}

/** AI passes id to undoPaneMoveById. afterShape and afterSizes capture structure and ratios immediately after moving. Block undo if either changed, ignoring property order. */
interface MoveMemo { id: string; setId: string | undefined; before: TreeNode; afterShape: string; afterSizes: number[] }
const MOVE_MEMO_MAX = 5;
/** Keep the latest MOVE_MEMO_MAX pre-move layouts in window memory only. Undo notifications and IDs reference these records. */
const moveMemos: MoveMemo[] = [];

/**
 * Move the source beside the target edge. Change layout only, retaining pane ID, conversation and draft.
 * Block in narrow and solo modes. Reject with 'tooSmall' for unknown area dimensions or any resulting pane below minimum size.
 * keepFocus controls only focus. Record moves and show undo notifications even for AI calls. undo identifies the record.
 * For unchanged structure, return ok without changing ratios or anything else. Omit notification, history and undo.
 */
export function movePanes(sourceId: string, targetId: string, edge: DockEdge, options?: { keepFocus?: boolean; quiet?: boolean }): { ok: true; undo?: string } | { ok: false; reason: 'same' | 'missing' | 'narrow' | 'solo' | 'tooSmall' } {
  if (sourceId === targetId) return { ok: false, reason: 'same' };
  if (!app.tree) return { ok: false, reason: 'missing' };
  const box = paneGridBox();
  if (box?.visible && app.display.narrow) return { ok: false, reason: 'narrow' };
  if (app.soloId) return { ok: false, reason: 'solo' };
  const ids = leaves(app.tree);
  if (ids.length < 2 || !ids.includes(sourceId) || !ids.includes(targetId)) return { ok: false, reason: 'missing' };
  const before = app.tree;
  const moved = moveLeaf(before, sourceId, targetId, edge);
  if (moved === before) return { ok: false, reason: 'missing' };
  if (treeFingerprint(moved) === treeFingerprint(before)) return { ok: true };
  // Skip moves if the area is unrendered or zero because minimum sizes cannot be verified. Reuse one measurement for checks and ratio calculations.
  if (!box) return { ok: false, reason: 'tooSmall' };
  const gap = dividerPx();
  if (!box.visible && treeRequiredWidth(before, gap) > box.width) return { ok: false, reason: 'narrow' };
  if (!dockFits(before, sourceId, targetId, edge, box, gap)) return { ok: false, reason: 'tooSmall' };
  // Split evenly for the area dimensions because preserving ratios could shrink the moved pane below minimum height.
  const next = equalizeSizes(moved, box, gap);
  markManualLayout();
  app.tree = next;
  // Apply measured width immediately and reset hysteresis so first render matches validation. Stale debounced width or 24px margin could hide a pane.
  setDisplayWidth(box.width);
  markDisplayReset();
  orderPanes();
  if (!options?.keepFocus) {
    setFocusedId(sourceId);
    hooks.syncComposer();
  }
  // Grid keys omit ratios. Force a rebuild even when only ratios changed.
  resetGrid();
  scheduleRender();
  flushLayoutSave();
  noteLayoutChanged();
  const memo = moveMemo(before, next);
  moveMemos.push(memo);
  if (moveMemos.length > MOVE_MEMO_MAX) moveMemos.shift();
  if (!options?.quiet) toast(panesText('panes.dock.moved'), 6000, undefined, { label: panesText('panes.dock.undo'), run: () => { if (restoreMove(memo) !== 'restored') toast(panesText('panes.dock.undoChanged'), 4000); } });
  return { ok: true, undo: memo.id };
}

function moveMemo(before: TreeNode, after: TreeNode): MoveMemo {
  return { id: newMoveMemoId(), setId: setsLink?.currentSetId(), before, afterShape: treeFingerprint(after), afterSizes: splitSizes(after) };
}

let hiddenMove: { memo: MoveMemo; after: TreeNode } | undefined;

function notePaneAssignment() {
  moveMemos.length = 0;
  hiddenMove = undefined;
  bumpPaneAssignment();
}

export function hiddenMoveBefore(before: TreeNode | null): TreeNode | null {
  return hiddenMove && hiddenMove.after === before && hiddenMove.memo.setId === setsLink?.currentSetId() ? hiddenMove.memo.before : null;
}

export function rememberHiddenMove(before: TreeNode | null): { available: () => boolean; run: (settle: (id: string) => Promise<boolean>) => Promise<boolean> } | undefined {
  hiddenMove = undefined;
  const after = app.tree;
  if (!before || !after) return;
  const ids = new Set(leaves(before));
  const nextIds = leaves(after);
  if (ids.size !== nextIds.length || nextIds.some(id => !ids.has(id))) return;
  const memo = moveMemo(before, after);
  hiddenMove = { memo, after };
  const available = () => hiddenMove?.memo === memo && app.tree === after && setsLink?.currentSetId() === memo.setId;
  return { available, run: async settle => {
    if (!available()) return false;
    if (!await settle(memo.setId ?? '')) return false;
    return available() && restoreMove(memo) === 'restored';
  } };
}

function newMoveMemoId(): string {
  let id = '';
  do { id = Math.random().toString(36).slice(2, 8); } while (!id || moveMemos.some(memo => memo.id === id));
  return id;
}

/** Undo a pane move by ID with the same checks as the notification button. 'changed' means layout changed or no longer fits. 'missing' means no record. */
export function undoPaneMoveById(undo: string): 'restored' | 'changed' | 'missing' {
  const memo = moveMemos.find(item => item.id === undo);
  return memo ? restoreMove(memo) : 'missing';
}

function restoreMove(memo: MoveMemo): 'restored' | 'changed' | 'missing' {
  const index = moveMemos.indexOf(memo);
  if (index < 0 && hiddenMove?.memo !== memo) return 'missing';
  if (memo.setId !== setsLink?.currentSetId()) return 'changed';
  if (!app.tree || treeFingerprint(app.tree) !== memo.afterShape || !sameSizes(splitSizes(app.tree), memo.afterSizes)) return 'changed';
  // Skip restoring if reduced area height or width makes saved ratios violate minimum sizes.
  // Do not undo without a measurable grid because minimum sizes cannot be verified.
  const box = paneGridBox();
  if (!box) return 'changed';
  const gap = dividerPx();
  if (treeRequiredWidth(memo.before, gap) > box.width || treeRequiredHeight(memo.before, gap) > box.height || !leavesFitBox(memo.before, box, gap)) return 'changed';
  if (index >= 0) moveMemos.splice(index, 1);
  hiddenMove = undefined;
  app.tree = memo.before;
  setDisplayWidth(box.width);
  markDisplayReset();
  orderPanes();
  resetGrid();
  scheduleRender();
  flushLayoutSave();
  noteLayoutChanged(); // Redraw the restored layout in the overview and sidebar.
  return 'restored';
}

/**
 * Apply a new AI layout tree to the current set. Include all existing pane IDs to preserve panes, drafts and terminals.
 * Create empty new chat panes for new IDs. Preserve focus. The caller checks narrow and solo modes, dragging and minimum sizes.
 * Apply the freshly measured area width directly as display width as in movePanes.
 */
export function arrangePanes(tree: TreeNode, width?: number): void {
  const had = new Set(app.panes.map(pane => pane.id));
  const added = leaves(tree).filter(id => !had.has(id));
  for (const id of added) createPane(true, id, false);
  markManualLayout();
  app.tree = tree;
  orderPanes();
  if (width !== undefined) setDisplayWidth(width);
  resetDisplay(null);
  if (added.length) hooks.syncComposer();
  // Grid keys omit ratios. Force a rebuild even when only ratios changed.
  resetGrid();
  scheduleRender();
  flushLayoutSave();
  noteLayoutChanged();
}

interface SizeMemo { id: string; fingerprint: string; before: number[]; after: number[] }
const SIZE_MEMO_MAX = 10;
/** Keep the latest SIZE_MEMO_MAX ratios before equalizing panes in window memory only. Look up by undo ID. */
const sizeMemos: SizeMemo[] = [];

/** Is the pane resize undo record for this ID still in view memory? */
export function hasPaneSizeMemo(id: string): boolean {
  return sizeMemos.some(memo => memo.id === id);
}

function newSizeMemoId(): string {
  let id = '';
  do { id = Math.random().toString(36).slice(2, 8); } while (!id || sizeMemos.some(memo => memo.id === id));
  return id;
}

function sameSizes(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) < 1e-9);
}

/** Render ratio-only changes with one grid rebuild and reuse existing panes. Save via the standard 300 ms delay. */
export function applyTreeSizes(tree: TreeNode) {
  markManualLayout();
  app.tree = tree;
  resetGrid();
  scheduleRender();
  scheduleLayoutSave();
}

/**
 * Equalize consecutive same-direction splits as siblings, including terminals, for equal row heights and equal widths within rows. Require two or more panes outside narrow and solo modes.
 * Pass the undo ID to restorePaneSizes.
 */
export function equalizePanes(): { ok: true; undo: string } | { ok: false; reason: 'hidden' } {
  if (!app.tree || app.display.narrow || app.soloId || app.panes.length < 2) return { ok: false, reason: 'hidden' };
  const box = paneGridBox();
  const next = equalizeSizes(app.tree, box ?? undefined, dividerPx());
  const memo: SizeMemo = { id: newSizeMemoId(), fingerprint: treeFingerprint(app.tree), before: splitSizes(app.tree), after: splitSizes(next) };
  sizeMemos.push(memo);
  if (sizeMemos.length > SIZE_MEMO_MAX) sizeMemos.shift();
  applyTreeSizes(next);
  return { ok: true, undo: memo.id };
}

/**
 * Restore ratios only if structure and ratios still match the equalized layout. Reuse panes to avoid restarting terminals.
 * Return 'changed' for subsequent layout changes or 'missing' without a record.
 */
export function restorePaneSizes(undo: string): 'restored' | 'changed' | 'missing' {
  const index = sizeMemos.findIndex(memo => memo.id === undo);
  if (index < 0) return 'missing';
  const memo = sizeMemos[index];
  if (!app.tree || treeFingerprint(app.tree) !== memo.fingerprint || !sameSizes(splitSizes(app.tree), memo.after)) return 'changed';
  const restored = withSplitSizes(app.tree, memo.before);
  if (!restored) return 'changed';
  sizeMemos.splice(index, 1);
  applyTreeSizes(restored);
  return 'restored';
}

/** Keep one pane. Prefer the focused pane with a conversation, then the first conversation pane, then the focused pane. */
export function collapseToOne(preferChat = false, keepPane?: Pane) {
  if (!app.tree || app.panes.length < 2) return;
  peekPane?.peek.close();
  const focused = layoutFocus();
  const chat = (pane: Pane) => !pane.terminal && !pane.showingNew && Boolean(pane.sessionId);
  const opened = (pane: Pane) => preferChat ? chat(pane) : Boolean(pane.terminal) || chat(pane);
  const keep = keepPane && app.panes.includes(keepPane) ? keepPane
    : opened(focused) ? focused : app.panes.find(opened) || (preferChat ? app.panes.find(pane => !pane.terminal) : undefined) || focused;
  const dropped = app.panes.filter(pane => pane !== keep);
  if (dropped.some(pane => pane.terminal)) {
    void confirmCloseTerminals(dropped).then(ok => { if (ok && app.panes.includes(keep)) collapseTo(keep); });
    return;
  }
  collapseTo(keep);
}

/** Layout immediately before the last collapse. Omit terminal IDs because collapse ends terminals and restoration opens new shells. */
let collapseMemo: { tree: TreeNode; focusedId: string; panes: SavedLayout['panes']; keepId: string } | null = null;

function collapseTo(keep: Pane) {
  if (!app.tree) return;
  const saved = layoutPanes(app.panes);
  for (const id of Object.keys(saved)) {
    const terminal = saved[id].terminal;
    if (terminal) { const { id: _ended, ...rest } = terminal; saved[id] = { ...saved[id], terminal: rest }; }
  }
  // layoutPanes removes temporary conversation IDs for disk persistence. Retain them in this memory-only record.
  for (const pane of app.panes) if (!pane.terminal && saved[pane.id]) saved[pane.id] = { ...saved[pane.id], sessionId: pane.showingNew ? null : (pane.sessionId ?? null) };
  collapseMemo = { tree: app.tree, focusedId: app.focusedId, panes: saved, keepId: keep.id };
  const closed = app.panes.length - 1;
  for (const pane of [...app.panes]) if (pane !== keep) dropPane(pane);
  app.tree = createLeaf(keep.id);
  resetDisplay(null);
  setFocusedId(keep.id);
  hooks.syncComposer();
  scheduleRender();
  scheduleLayoutSave();
  toast(workMiscText('workMisc.state.collapsed', { n: closed }), 8000, undefined, { label: workMiscText('workMisc.state.collapseUndo'), run: undoCollapse });
}

/** Restore collapsed splits only while the layout still contains the same sole remaining pane. Open fresh shells for terminals. */
function undoCollapse() {
  const memo = collapseMemo;
  if (!memo) return;
  if (app.panes.length !== 1 || app.panes[0].id !== memo.keepId || app.tree?.type !== 'leaf' || app.tree.paneId !== memo.keepId) { collapseMemo = null; return; }
  collapseMemo = null;
  // If the surviving pane opened a collapsed conversation, restore its old slot as a new chat to avoid duplicate conversations.
  const keptSessionId = app.panes[0].sessionId;
  const panes = { ...memo.panes };
  for (const [id, entry] of Object.entries(panes)) {
    const sessionId = entry.terminal?.sessionId ?? entry.sessionId;
    if (id !== memo.keepId && sessionId && (sessionId === keptSessionId || setsLink?.heldInOtherSet(sessionId))) panes[id] = { sessionId: null };
  }
  const before = new Set(app.panes);
  const built = panesFromLayout({ v: 1, tree: memo.tree, focusedPaneId: memo.focusedId, panes });
  app.tree = built.tree;
  // Use the surviving pane as the previous pane so restored focus does not point to itself as the previous pane.
  setFocusedId(built.focusedId);
  orderPanes();
  resetDisplay(null);
  hooks.syncComposer();
  scheduleRender();
  scheduleLayoutSave();
  // Explicitly load newly created conversation panes because their session is empty.
  for (const pane of app.panes) {
    if (before.has(pane) || pane.terminal || !pane.sessionId) continue;
    void refreshPane(pane, pane.id !== built.focusedId && lightRefreshMarked(pane), undefined, true);
  }
}

// Pane set integration. pane-sets.ts handles switching. Only app mutations live here.

/** Generate an unused pane ID to replace a saved ID colliding with a pane parked in another set. */
export function newPaneId(): string { return nextPaneId(); }

/** Return the current layout in storage format for the set list without checking save timing. Return null before layout exists. */
export function currentLayout(): SavedLayout | null {
  if (!app.tree) return null;
  return { v: 1, tree: app.tree, focusedPaneId: layoutFocus().id, panes: layoutPanes(app.panes) };
}

/**
 * Detach and return all current panes on set switch without stopping terminals. Invalidate late responses via ticket and clean up observers, timers and pane elements.
 * Preserve pane objects with conversation history and terminals for attachPanes. Recreate pane elements on attachment. Terminal state owns terminal elements.
 * With keepView retain multi-send selections when reattaching the same set after another window's layout changes. normalizeMultiPanes drops missing panes after attachPanes.
 */
export function detachPanes(retained?: readonly Pane[]): Pane[] {
  const panes = app.panes;
  app.panes = [];
  for (const pane of panes) {
    if (retained?.includes(pane)) continue;
    missingTerminals.delete(pane);
    drafts.flushScheduled(pane.sessionId);
    ++pane.ticket;
    clearTimeout(pane.paceTimer);
    pane.paceTimer = undefined; pane.paceWant = undefined; pane.refreshWant = undefined; pane.refreshFull = false; pane.draftStale = true;
    clearNavPending(pane.id);
    // Preserve conversation elements, render caches and observers like hidden panes to retain reading positions. Detach only pane elements. Before detaching, pane-sets.ts
    // saved positions via holdPaneViews in panes.ts. Clean up only on actual disposal via discardPane.
    if (retained && pane.host?.isConnected) {
      // For content-only changes in the same layout, replace just this slot without detaching the grid or surviving panes.
      const slot = document.createElement('div');
      slot.dataset.replacePane = pane.id;
      slot.style.cssText = pane.host.style.cssText;
      pane.host.replaceWith(slot);
    } else pane.host?.remove();
    if (pane.terminal) {
      setTerminalVisible(pane.terminal, false);
      if (retained) {
        // Park a replaced terminal in the same set under a new pane ID to free its grid slot.
        const terminal = pane.terminal;
        pane.terminal = undefined;
        discardPane(pane);
        pane.id = nextPaneId();
        pane.terminal = terminal;
      }
    }
  }
  if (!retained) {
    app.multiPanes.clear();
    app.multiGeneration += 1;
  }
  notePaneAssignment(); invalidateNav();
  return panes;
}

/**
 * Populate panes from detached keep entries and the saved layout on set switch. Create missing panes before fetching conversations.
 * Return newly created panes. Every keep ID must occur in layout. Reset solo and previous pane state.
 * New empty panes saved by other sets or windows leave closed pane text for the next new chat the user explicitly opens.
 * With keepView preserve solo mode if the enlarged pane survives reattachment of the same set.
 */
export function attachPanes(layout: SavedLayout, keep: Pane[], keepView = false, restoreFresh?: (fresh: readonly Pane[]) => void): Pane[] {
  hiddenMove = undefined;
  const kept = new Set(keep);
  const solo = keepView && app.soloId && keep.some(pane => pane.id === app.soloId) ? app.soloId : null;
  app.panes = keep.slice();
  if (!keepView) for (const pane of keep) ++pane.ticket;
  const built = panesFromLayout(layout, false);
  const sameGrid = keepView && canon(app.tree) === canon(built.tree);
  app.tree = built.tree;
  orderPanes();
  app.focusedId = app.panes.some(pane => pane.id === built.focusedId) ? built.focusedId : app.panes[0].id;
  app.previousFocusedId = '';
  app.lastChatId = '';
  resetDisplay(null);
  if (solo && app.panes.length > 1) app.soloId = solo;
  const fresh = app.panes.filter(pane => !kept.has(pane));
  // Restore the earlier history range before the composer requests conversation state.
  restoreFresh?.(fresh);
  hooks.syncComposer();
  resetGrid(sameGrid ? fresh : undefined);
  scheduleRender();
  scheduleLayoutSave();
  return fresh;
}

/** Discard a detached pane on set switch. Clean up conversation elements, observers and render caches or terminate the terminal shell. */
/** Set endTerminal only when also stopping engine terminals, such as user-confirmed set deletion. Otherwise only detach conversation-bound engine terminals. */
export function discardPane(pane: Pane, endTerminal = false) {
  missingTerminals.delete(pane);
  noteNewEnded(pane);
  ++pane.ticket;
  closeAnchor(pane);
  clearTimeout(pane.paceTimer);
  pane.paceTimer = undefined;
  pane.dispose?.();
  pane.dispose = undefined;
  pane.host?.remove();
  pane.host = null;
  pane.renderedKey = ''; pane.renderedInputs = null; pane.turnNodes.clear(); pane.rowNodes.clear();
  app.budgetChoice.delete(`pane:${pane.id}`);
  // Only detach conversation-bound engine terminals during layout or set sync to preserve CLIs shared across windows or devices. Stop only on confirmed closure or conversation deletion.
  if (pane.terminal) disposeTerminal(pane.terminal, pane.terminal.sessionId && !endTerminal ? 'detach' : 'kill');
}

/** Take the terminal off a detached pane so discarding the pane leaves the shell running. */
export function unseatTerminal(pane: Pane) {
  pane.terminal = undefined;
}

/** Transfer matching terminal state parked by another set into the newly created destination pane. Discard its unopened initial state. */
export function adoptTerminal(pane: Pane, held: Pane) {
  if (!held.terminal) return;
  notePaneAssignment();
  pane.terminal = held.terminal;
  held.terminal = undefined;
  discardPane(held);
  scheduleRender();
}

/** Header split button splits a single pane side by side or collapses multiple panes to one. Leave unchanged while limited width hides panes. */
export function toggleSplit() {
  if (!app.tree || app.display.narrow) return;
  if (app.panes.length === 1) splitPane(app.panes[0].id, 'h');
  else collapseToOne();
}
