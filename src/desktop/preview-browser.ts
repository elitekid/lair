import { WireError } from '../shared/i18n/wire';
import { SECRET_NODE_SCRIPT } from './browser/sensitive-field';
import { confirmDocument, recordNet, NET_POST_LIMIT, type NetRecord } from './browser/network-records';
import { app, clipboard, dialog, nativeImage, screen, session, shell, WebContentsView, type BrowserWindow, type Session, type WebContents } from 'electron';
import { randomBytes, randomUUID } from 'node:crypto';
import { previewPartitionOf } from './browser/task-lease';
import { stepClean, stepUrl, stepName, type StepName } from './browser/step-label-text';
import { stepOpLabel } from './browser/step-op-label';
import { siteDataForAgent } from './browser/site-data';
import { statSync, unlinkSync } from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { withinPath } from '../backend/path-compare';
import { ENGINE_TEXT, engineText } from '../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../shared/engine-text-browser-results';
import { uiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop-browser';
import { encodePng } from './board-png';
import { browserStorage, isBrowserStorageMode, type BrowserStorageMode, type BrowserStorageSwitch } from './browser-storage-mode';
import { type TunnelLink } from './preview-proxy';
import { createProxyLease } from './browser/shared-proxy';
import { collectionNote, createDomainLeases, type DomainLeases } from './browser/debugger-domains';
import { createRiskTokens } from './browser/action-risk';
import { createRiskGate } from './browser/risk-gate';
import { createFavicon } from './browser/favicon';
import { keepOnScreen, primaryFit } from './browser/aux-place';
import { keySpec, NAMED_KEYS, parseKey } from './browser/keys';
import { createAgentType, FILL_SETTER_TYPES, FILL_TEXT_TYPES, FOCUS_SCRIPT } from './browser/agent-type';
import { createFileChooser } from './browser/file-chooser';
import { createAgentUpload } from './browser/upload';
import { createAgentWait } from './browser/agent-wait';
import { onCertificateError } from './browser/certificate-error';
import { createBrowserImportMethods } from './browser/import/job';
import { createVaultProfileMethods } from './browser/vault-profile-methods';
import type { BrowserImportInput, BrowserImportPicked, BrowserImportResult, BrowserImportSources } from '../shared/browser-import';
import type { Baseline } from './browser/read-diff';
import { createTreeReader } from './browser/read-tree';
import { createAgentDownloads } from './browser/agent-downloads';
import { createAgentEvents } from './browser/agent-events';
import { createAgentAttempts, type Attempt } from './browser/agent-attempts';
import { AgentAbort, createAgentContext, type AgentContextOf, type Run } from './browser/agent-context';
import { createAgentViewport, type ViewState } from './browser/agent-viewport';
import { createFrameSessions, frameOrigin, refOf, type AimResult, type FrameFact, type InputRoute, type FrameRef, type FrameSend, type FrameSessions } from './browser/frames';
import { readHeadText } from './browser/read-head';
import { markdownScript, mdCopyFits, mdPage, parseMarkdownRead, settleMarkdownUrls, type MdCopy } from './browser/read-markdown';
import { COPY_READY_MS, FRAME_DEPTH, FRAME_LIMIT, MD_FRAMES_MS, MD_MAX_CHARS, MD_MAX_MS, READ_OUTPUT_BYTES, SHOT_BYTES, SHOT_LONG_SIDE,
  SHOT_THUMB_SIDE } from './browser/read-limits';
import { protectCopyView, type CopyTab } from './browser/tab-copy';
import { createPageBasics, type RemotePageApi } from './browser/page-basics';
import { createPageWheel } from './browser/page-wheel';
import { areaScript, PICK_COLLECT, PICK_SCRIPT, PICK_WORLD } from './browser/pick-script';
import { createBrowserChoice } from './browser/choice';
import { createPickDrain } from './browser/pick-drain';
import { createRemoteView } from './browser/remote-view';
import { SECRET_CAPTURE_UNAVAILABLE, createTabCapture } from './browser/capture';
import { handlePopup, type PopupDeps } from './browser/popup';
import { createNavGuard, originOf } from './browser/nav-guard';
import { createBlockedOrigin, type BlockedOriginSend } from './browser/blocked-origin';
import { createShownText, PANEL_WAIT_MS } from './browser/shown-text';
import { annotateResult, clearDocumentState, DOWNLOAD_RESULT_WAIT_MS } from './browser/agent-annotate';
import type { FinishOptions } from './browser/finish-options';
import { openedPendingText, waitOpened } from './browser/open-text';
import { createHumanInput } from './browser/human-input';
import { createPageKeys } from './browser/page-keys';
import { type HumanBasis, type PageMenuRecord } from './browser/page-menu';
import { createPermissionBroker, sitePermissionStore, type PermissionBroker } from './browser/site-permissions';
import { createSessionOwner } from './browser/session-owner';
import type { SessionRuntime } from './browser/session-runtime';
import type { SharedStoresHub } from './browser/shared-stores';
import { countConsoleErrors, createTabStore, restoreOrder } from './browser/tab-store';
import { createSuspender, suspendConfig, type SuspendInput } from './browser/tab-suspend';
import { createTabRevive } from './browser/tab-revive';
import { beginAgentInput, createTabView, endAgentInput } from './browser/tab-view';
import { createThumbs } from './browser/thumbs';
import { createLastTabs, createTurnTidy } from './browser/tab-tidy';
import { headerLines, NET_BODY_FETCH, overNetLimit, redactNetBody, redactNetUrl, redactPasswordQuery, redactText, redactAgentText, redactAgentTitle, redactAgentUrl, redactUrl } from './browser/net-redact';
export { redactUrl } from './browser/net-redact';
import { BrowserInputError, isLocalUrl, normalizeAddress, openAddress, localizeBrowserInputError, tabMissingError, imageAttachError } from './browser/address';
import { fileInside, isFileUrl } from './browser/local-file';
import { probePort } from './browser/probe-port';
import { describeError } from './browser/describe-error';
import { DebuggerTimeout, RENDERER_START_MS, withTimeout } from './browser/debugger-timeout';
export { isLocalUrl, BrowserInputError, localizeBrowserInputError, normalizeAddress } from './browser/address';
import { createClosedTabs, tabDenied as tabDeniedIn, tabUsable, unusableTabText, type ClosedReason } from './browser/closed-tabs';
import { createLibraryMethods, relayDetected, type LibraryRemoteOptions, type PreviewLibraryMethods } from './browser/library-stores';
import { createNavHistoryMethods, navigateAction, type NavigateAction, type PreviewNavHistoryMethods } from './browser/nav-history';
import { releaseSecretCaptureHandles, markMarkdownFields, beginSecretAwareEvaluate, clearAttemptSecrets, EVALUATE_AFTER_FILL, forgetSecretDocument, forgetSecretFrame, navigateSecretDocument, RESTORED_SECRET_DOCUMENT, networkSecretRedactor, redactSecretText, secretRevision, unknownSecretNodes } from './browser/secret-guard';
import { cutBytes, EVAL_ERROR_BYTES, EVAL_VALUE_BYTES, evalWrapper } from './browser/evaluate-result';
import { createAutofill } from './browser/autofill';
import { createLoginCapture } from './browser/login-capture';
import { createQrReader } from './browser/qr-read';
import { parseTotp, totpCode } from './browser/totp';
import { createVaultState } from './browser/vault-state';
import { isStorableOrigin } from './browser/app-vault';
import { beginHandoff, beginTakeover, endHandoff, endTakeover, takeoverBlocks, takeoverStale, type TakeoverDeps, type TakeoverEnd } from './browser/takeover';
import { sameZoom, stepZoom } from './browser/zoom';
import { zoomTargetTab } from './browser/zoom-target';
import { createPark } from './browser/park';
import { formatBytes, safeDownloadName } from './browser/format';
import { reserveFile } from './browser/download-file';
import { newView, openTyped } from './browser/new-view';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { PreviewCodeInput, PreviewCodeResult, PreviewFillPreview, PreviewFillResult, PreviewLoginState, PreviewProfileInput, PreviewProfileSaveResult, PreviewProfileValues, PreviewVaultList } from '../shared/preview-tab';
import { PREVIEW_WIDTHS } from '../shared/preview-tab';
import type { PreviewFindOptions, PreviewPageActionResult, PreviewPageMenuItem, PreviewPermissionAnswer, PreviewSitePermission, PreviewSitePermissionKind, PreviewZoomStep } from '../shared/preview-tab';
import { fitImage } from './browser/fit-image';
import { screenContentsOf, screenHostOf } from './targets/screen-page';
import type { PreviewBounds, PreviewCandidates, PreviewConsoleEntry, PreviewPick, PreviewSurfaceState, PreviewTab, RemoteBrowserCapture, RemoteBrowserInput, RemoteBrowserPickAt, RemoteBrowserRect, SentFrom } from '../shared/contracts';
import { type BrowserAction, type BrowserCall, type BrowserCancel, type BrowserForget, type BrowserOutcome, type BrowserPoint, type BrowserResult, type BrowserStepNoImage, type BrowserStepReport } from '../shared/preview-agent';
import type { BrowserHumanNote } from '../shared/browser-wait';

/**
 * Attach a WebContentsView per preview tab to the main window and show one at a time.
 * Detached views stop rendering, so keep live tabs attached. Remote guest windows use this device's browser too.
 * Move views directly to a separate browser window when available. host() returns the current browser window.
 */

const CONSOLE_LIMIT = 200;
const REQUEST_URL_LIMIT = 500;
const TEXT_LIMIT = 2000;
const NOTIFY_MS = 100;
const PROBE_BASES = 8;
import { WINDOW_DEFAULT, WINDOW_MIN, WINDOW_NAME_PREFIX, WINDOW_SAVE_MS, WINDOW_WAIT_MS } from './browser/window-file';
const RELAYOUT_MS = 30;
const AGENT_OP_MS = 15000;
const SETTLE_MIN_MS = 300;
const SETTLE_MAX_MS = 5000;
const POLL_MS = 50;
const STEP_IMAGE_SIDE = 1280;
const STEP_IMAGE_BYTES = 250 * 1024;
const STEP_IMAGE_MS = 1500;
const STEP_LABEL_MAX = 120;
const ATTEMPT_LIMIT = 500;
const INPUT_GRACE_MS = 50;
const PICK_POLL_MS = 150;
const PICK_IMAGE_SIDE = 800;
const ATTACH_IMAGE_SIDE = 1600;
const DATA_IMAGE_BYTES = 8 * 1024 * 1024;
/** Isolated world for reading tab attachments without a debugger, distinct from picker 1700 and menu 1701 (page-basics.ts). */
const COPY_WORLD = 1702;
const AREA_PNG_BYTES = 5 * 1024 * 1024;
const WIDTHS: number[] = Object.values(PREVIEW_WIDTHS);
const DETECTED_PER_TERMINAL = 5;
const DETECTED_TERMINALS = 50;
const DETECTED_LIMIT = 10;
// Network, form and download limits
const NET_LIST_LIMIT = 50;
const NET_BODY_SHOW = 6 * 1024;
const NET_TEXT_MIME = /json|text\/|javascript|xml|x-www-form-urlencoded/i;
const FILL_LIMIT = 20;
const DOWNLOAD_MS = 500;
// Evaluation, cleanup and drag timing
const EVAL_MS = 10000;
const EVAL_OP_MS = 13000;
const CLEANUP_MS = 2000;
const DRAG_STEPS = 10;
const DRAG_STEP_MS = 16;
/** Local panel highlight (CDP Overlay) duration and side length of the coordinate highlight square in CSS px. */
const GLOW_MS = 800;
const GLOW_BOX = 24;
const DL_DIRECTORY = 'browser-downloads';
/** Lifetime of a user navigation mark between loadURL and navigation start. */
const NEXT_MARK_MS = 5000;

/** Only framed elements carry a frame. Its session and document generation scope backendNodeId and invalidate the ref on document change. */
interface RefEntry { backendNodeId: number; doc: number; read: number; frame?: FrameRef }

/** Navigation checks use only the active agent call's conversation, attempt and allowed origins (project plus one-time grants). */
interface Guard { sessionId: string; key: string; origins: Set<string>; autoApproveOrigins?: boolean }

type AgentContext = AgentContextOf<Tab, StepNote>;

type StepPoint = { x: number; y: number };
interface StepNote {
  name?: StepName;
  name2?: StepName;
  /** Actual CSS coordinates sent, viewport (including to for drags) and URL at the time. */
  point?: StepPoint;
  to?: StepPoint;
  view?: Omit<ShotBase, 'imageW' | 'imageH'>;
  url?: string;
  /** Document generation immediately before input. */
  doc?: number;
  /** Document generation and optional viewport key (viewKeyOf) when deciding to include coordinates. */
  key?: { doc: number; viewKey?: string };
}

/** One local highlight per tab. A positive paused count hides it during capture. */
interface Glow { method: 'Overlay.highlightNode' | 'Overlay.highlightRect'; params: Record<string, unknown>; at: number; doc: number; paused: number; timer: NodeJS.Timeout }

const STEP_SECRET_NAME = /비밀번호|암호|password|passcode|token|secret|otp|인증\s*코드|코드|code|pin|cvc|cvv/i;

/** Limit step labels to 120 characters. Include only lengths for typed text, fill values, scripts and dialog text. */
function stepLabel(call: BrowserCall, ctx: AgentContext, value: BrowserResult): string {
  let label = stepOpLabel(call.action, ctx.note, value);
  for (const started of ctx.run?.started ?? []) label += ` · ${t('desktopBrowser.step.download', { name: stepClean(started) })}`;
  return redactAgentText(ctx.tab ? redactSecretText(ctx.tab, label) : label).slice(0, STEP_LABEL_MAX).replace(/[\uD800-\uDBFF]$/, ''); // Truncate after redaction.
}

/** Last capture for this conversation and tab. Coordinate clicks and drags require a matching current state. */
interface ShotBase { doc: number; imageW: number; imageH: number; viewW: number; viewH: number; scrollX: number; scrollY: number; width: number | null; parked: boolean; surfaceGen: number }

/** Active attempts known to the desktop, recorded on command receipt and cleared by browser-cancel or forget. */
interface LiveAttempt { sessionId: string; turnId: string; attemptId: string; agentDownloads: boolean }

interface Tab {
  info: PreviewTab;
  view: WebContentsView;
  partition: string;
  /** Pending URL from a new tab, address bar or agent. Reopen it if storage changes mid-load and clear it after loading. */
  opening?: string;
  entries: PreviewConsoleEntry[];
  seq: number;
  /** Request URLs from requestWillBeSent for failure entries. */
  requests: Map<string, string>;
  /** Local origins the user allowed once in this tab. */
  allowedCertificates: Set<string>;
  timer: NodeJS.Timeout | null;
  closed: boolean;
  /** Flag page load failure notices without comparing text. */
  loadFailed?: boolean;
  /** Cumulative errors, exceptions and failed requests, including evicted entries, for before/after comparisons. */
  errorTotal: number;
  /** Document generation increments on each top-level did-navigate. */
  doc: number;
  readSeq: number;
  refs: Map<string, RefEntry>;
  /** Line keys from the last tree/diff read (read-diff.ts). 'over' means too large to retain. Clear on navigation, suspension, close or sharing changes. */
  readBase: Baseline | 'over' | null;
  /** Immutable initial Markdown snapshot for continuation slices (read-markdown.ts). Clear on navigation, suspension, close or a new initial read. */
  mdCopy: MdCopy | null;
  /** Restore generation increments on revival for baseline and tab copy checks. */
  restoreGen: number;
  /** Active agent call. Clear when sharing changes or stops, or the attempt stops. */
  guard: Guard | null;
  /** Sharing generation increments on target changes. Queued commands check it just before execution. */
  shareGen: number;
  /** Resolve all running and queued agent commands as canceled when sharing stops or changes. */
  running: Set<AbortController>;
  /** Commands run serially in queue order. */
  tail: Promise<void>;
  active: number;
  run: Run | null;
  blocked: number;
  lastBlock: { url: string; at: number } | null;
  /** User interacted directly with an agent-controlled tab. A read clears this flag. */
  userTurn: boolean;
  /** Raised while processing app input to distinguish it from user input. */
  dispatching: number;
  /** Cross-process frame input route for this call. Send Input.* to its session in frame coordinates. Reset at call start. */
  inputRoute: InputRoute | null;
  /** Document generation (doc) of user typing. Keep that document awake. */
  typedDoc: number | null;
  blankPending: boolean;
  /** Last line seen by each conversation's previous console call. */
  cursors: Map<string, number>;
  /** show() placed the view in position. isVisible() separately checks user visibility. */
  shown: boolean;
  /** Moved at full size to a window corner while covered by an app menu or similar UI. */
  covered: boolean;
  /** Last setVisible value applied to the view. */
  viewVisible: boolean;
  /** Parked visibly in a 1x1 area at the main window's bottom right with emulated page size for background commands and captures. */
  parked: boolean;
  /** Debugger page size emulation is active. Clear it when shown in place. */
  emulated: boolean;
  /** Parking failed to emulate size. Retry on the next parking check. */
  emuRetry: boolean;
  /** Last size shown in place (window DIP). */
  lastSize: { width: number; height: number } | null;
  /** Treat element picking as the user's turn to prevent overlapping agent commands. */
  picking: boolean;
  /** Selected tab width in CSS px. null means full width, the default on restart. */
  width: number | null;
  /** Last bounds passed to show() in window DIP. */
  lastBounds: { x: number; y: number; width: number; height: number } | null;
  /** Debugger-emulated page size while parked (CSS px). */
  emuSize: { width: number; height: number } | null;
  pickTimer: NodeJS.Timeout | null;
  pickBusy: boolean;
  /** Remote viewing lease expires 15 seconds after the last capture or input. Keep parked while leased. */
  remoteLease: NodeJS.Timeout | null;
  /** User turn handed off by the agent. key identifies the attempt. Persists past request completion until user return or backend handoff-end. */
  human: { sessionId: string; reason: string; key: string; callId: string } | null;
  /** Increment on direct user input, takeover or handoff start/end, user turn activation and sharing changes. */
  humanGen: number;
  /** Request ring in oldest-first order, ID index, character total, next sequence, last network read per conversation and CDP main frame ID. */
  net: NetRecord[];
  netById: Map<string, NetRecord>;
  netBytes: number;
  netSeq: number;
  netCursors: Map<string, number>;
  mainFrameId: string | null;
  /** Current main frame document loaderId from Page.frameNavigated. */
  docLoaderId: string | null;
  /** Concurrent downloads run independently. info.download shows only the latest. */
  dls: Set<{ id: string; item: Electron.DownloadItem; path: string }>;
  /** Main frame default contexts by frame ID, tracked via Created, Destroyed and Cleared. */
  contexts: Map<string, { id: number; uniqueId?: string }>;
  /** Reuse the top-level lair-agent isolated world per document generation and frame. Clear when the context disappears. */
  isoWorld: { doc: number; frameId: string; id: number } | null;
  /** Last capture baseline per conversation. */
  shots: Map<string, ShotBase>;
  /** Debugger round increments on attach and detach. */
  attachRound: number;
  /** Page.enable completed for this round and CDP dialog events can arrive. */
  pageEnabled: boolean;
  /** One-shot Electron callback for a dialog deferred by the app handler, or null. */
  dialogCallback: ((accept: boolean, text: string) => void) | null;
  /** Per-tab sequence number for agentOp updates. */
  opSeq: number;
  /** Current request (attempt) key and action count for the tab's step indicator. Reset to zero on key change. */
  stepKey?: string;
  stepCount?: number;
  /** Active highlight or null. */
  glow: Glow | null;
  /** Debugger round that enabled Overlay and DOM. Re-enable if it differs from attachRound. */
  overlayRound: number;
  /** Activation reasons and collection intervals by domain (debugger-domains.ts). */
  domains: DomainLeases;
  /** Child sessions for cross-process frames and frame document generations (frames.ts). Enable auto-attach only for cross-process reads. */
  frames: FrameSessions;
  /** Increment when Network toggles to determine whether recorded request bodies remain available. */
  netEpoch: number;
  /** Suspended logical tab (tab-suspend.ts). Its discarded view is closed, so revive before accessing webContents. */
  suspended: boolean;
  /** Concurrent revival requests share this promise. */
  reviving: Promise<void> | null;
  /** Creating the tab before the initial URL load. */
  starting: boolean;
  /** Outstanding agent calls targeting this tab, including pre-queue and restoration work. */
  calls: number;
  /** Active screen and board capture count. */
  capturing: number;
  /** Resolves when debugger capture finishes (browser/capture.ts). Mouse input waits for it. */
  shooting?: Promise<void>;
  /** Media playing between media-started-playing and media-paused. */
  media: boolean;
  /** User zoom (1 = 100%). Duplicates inherit it but it is not persisted. */
  userZoom: number;
  /** Active findInPage requestId, starting document generation and UI search generation. */
  finding: { requestId: number; doc: number; gen: number; owner: string } | null;
  /** Evidence of a direct right-click or menu key, valid for one second and cleared when agent input starts. */
  humanRight: HumanBasis | null;
  /** Token for the last page menu opened. */
  menu: PageMenuRecord | null;
  /** Increment at the start of each app input to detect intervening agent input during async page menu work. */
  agentInputs: number;
  /** History marks for the next user navigation, current navigation and first visit passed from a new window. */
  nextMark: VisitMark | null;
  /** Time nextMark was set. Discard stale marks when navigation was blocked or canceled before starting. */
  nextMarkAt: number;
  navMark: VisitMark | null;
  firstMark: VisitMark | null;
  /** Mark consumed on same-document navigation start. did-navigate-in-page uses and clears it before the next regular navigation. */
  sameMark: VisitMark | null;
}

/** Visit actor and conversation ID for visibility checks. */
interface VisitMark { who: 'user' | 'agent'; sid?: string }

/** Board capture returns the original PNG, a null thumbnail (the UI builds and saves it) and pixel dimensions from the PNG header. */
export interface BoardBrowserShot { original: Uint8Array; thumb: Uint8Array | null; pxW: number; pxH: number }

/**
 * Optional browser_screenshot boardId callback supplied by main.ts to reuse the pre-save origin check,
 * temporary file transfer, failure cleanup and board change notifications without module globals.
 * sentFrom comes from BrowserCall.sentFrom. Return refused with model-facing text on origin denial or null if the board is unready.
 */
export type BoardShotSink = (boardId: string, shot: BoardBrowserShot, sentFrom: SentFrom | undefined, callId: string) => Promise<{ cardId: string } | { refused: { ko: string; en: string } } | null>;

/** Include occlusion in this window's bounds so revived tabs use the same placement. */
export interface PreviewPlacement extends PreviewBounds { covered?: boolean }

export interface PreviewBrowser extends PreviewLibraryMethods, PreviewNavHistoryMethods {
  /** Restore project tabs by default. With options.restore false return only existing tabs. */
  tabs(projectKey: string, options?: { restore?: boolean }): Promise<PreviewTab[]>;
  /** Currently open tabs across projects for remote reads without restoration. */
  allTabs(): PreviewTab[];
  /** Check tab records without snapshots to determine browser_list ownership across windows for this project and conversation. */
  hasUsableTab(call: Pick<BrowserCall, 'projectKey' | 'sessionId'>): boolean;
  open(projectKey: string, folder: string, url: string, focus?: boolean): Promise<PreviewTab>;
  navigate(tabId: string, target: { url: string; focus?: boolean } | NavigateAction): Promise<void>;
  close(tabId: string): Promise<void>;
  /** Pinning and unpinning reorder tabs. move stays within a project and respects the pinned boundary. */
  pin(tabId: string, on: boolean): Promise<void>;
  mute(tabId: string, on: boolean): Promise<void>;
  move(tabId: string, toIndex: number): Promise<void>;
  /** Open a user tab immediately to the right with the same URL and the same permission and limit checks as open. */
  duplicate(tabId: string): Promise<PreviewTab>;
  /** Reopen the project's most recent user-closed user tab with a web URL, or return null. */
  reopenClosed(projectKey: string, folder: string): Promise<PreviewTab | null>;
  /** Ignore late messages from old documents when gen differs from the current surface generation. Accept missing gen. */
  show(tabId: string | null, bounds?: PreviewPlacement, gen?: number): void;
  /** Track panel activity via 'lair:browser-panel-active' and page webContents focus for the window lifetime. Clear on dispose. */
  setPanelActive(active: boolean): void;
  /** Zoom the visible tab one step and return true when the panel is active. Otherwise return false for app zoom. */
  zoomActivePanel(step: PreviewZoomStep, auxOnly?: boolean): boolean | null;
  cover(tabId: string, gen?: number): Promise<string | null>;
  console(tabId: string): Promise<PreviewConsoleEntry[]>;
  answerDialog(tabId: string, accept: boolean, text?: string): Promise<void>;
  continueCertificate(tabId: string): Promise<void>;
  /** Return false without clearing during a mode switch or if the confirmed expected mode differs. Ignore invalid expected values. */
  clearData(projectKey: string, expected?: unknown): Promise<boolean>;
  /** Local storage mode, per project or shared. */
  storageMode(): BrowserStorageMode;
  /** Close and reopen all tabs in the new storage mode. Return busy during agent browser calls and throw on invalid arguments. */
  setStorageMode(mode: unknown): Promise<BrowserStorageSwitch>;
  devtools(tabId: string): Promise<void>;
  /** Cancel an active download in this tab. */
  downloadCancel(tabId: string): Promise<void>;
  /** Reveal the downloaded file in its folder. */
  downloadShow(tabId: string): Promise<void>;
  openExternal(tabId: string): Promise<void>;
  candidates(projectKey: string, folder: string, ports?: number[]): Promise<PreviewCandidates>;
  /** Toggle element picking. Emit 'lair:browser-pick' for a selection and 'lair:browser-pick-end' on completion. */
  pick(tabId: string, on: boolean): Promise<void>;
  /** Toggle area picking. On release crop the rectangle, emit 'lair:browser-area' ({ tabId, image? }) then 'lair:browser-pick-end'. */
  area(tabId: string, on: boolean): Promise<void>;
  /** Tab width (null for full, 390 or 768). Center narrower pages and zoom wider pages out to fit. */
  setWidth(tabId: string, width: number | null): Promise<void>;
  /** Convert the viewport (PNG up to 1600px on the long side) or a JPEG/PNG data URL up to 8MB to PNG bytes for import-image. */
  imageBytes(source: { tabId: string; rect?: RemoteBrowserRect } | { dataUrl: string }): Promise<Uint8Array>;
  /**
   * Capture the current browser panel viewport in this window via debugger Page.captureScreenshot.
   * The tab renderer crops and encodes. Serialize captures per tab and fail if none is visible.
   */
  boardCapture(): Promise<BoardBrowserShot>;
  /** Pick a board area and pass the same capture to done, null on cancellation or error on failure. Only startup errors throw. */
  boardArea(done: (shot: BoardBrowserShot | null, error?: unknown) => void): Promise<void>;
  /** Remote JPEG up to 1280px on the long side, or 2560px with view matching viewer pixels and parked size. Return only same if unchanged since. Renew the 15s lease. */
  remoteCapture(tabId: string, since?: string, owner?: string, view?: { width: number; height: number; scale: number }): Promise<RemoteBrowserCapture>;
  /** Remote board PNG at native resolution, optionally cropped to normalized rect (0–1). Reject missing or closed tabs. */
  remoteBoardShot(tabId: string, rect?: RemoteBrowserRect): Promise<BoardBrowserShot>;
  /** Remote input uses 0–1 coordinates relative to the last image and renews the lease. Return selected text on copy or cut. */
  remoteInput(tabId: string, input: RemoteBrowserInput): Promise<string | undefined>;
  /** Read an element at normalized image coordinates without overlay or user turn (peek returns tag and box only). Return null for dialogs or no match. */
  remotePickAt(tabId: string, x: number, y: number, peek?: boolean): Promise<RemoteBrowserPickAt | null>;
  /** Return the displayed download's file only if its id matches and it finished, otherwise null. */
  downloadFile(tabId: string, id: string): { path: string; name: string } | null;
  /** End remote viewing, release the lease and unpark. */
  remoteViewEnd(tabId: string): void;
  /** Remote find, page menu and PDF operations implemented in browser/page-basics.ts. */
  remotePage: RemotePageApi;
  /** Remember local URLs detected in terminal output and notify the UI. */
  noteDetected(event: { terminalId: string; folder: string; url: string }): void;
  /** Share a user tab with this conversation or disable with null, invalidating all refs. Agent tabs throw. */
  share(tabId: string, sessionId: string | null): Promise<void>;
  /**
   * Take over an agent-controlled tab (on) or return it (off). Enabling throws for other tabs and does nothing if already taken over
   * or handed to the user. Interrupt running actions and wait up to 3 seconds for mouse release before returning.
   */
  takeover(tabId: string, on: boolean): Promise<void>;
  /** Toggle retention beyond request completion for tabs opened by the agent. */
  keep(tabId: string, on: boolean): Promise<void>;
  /** Dismiss tab.info.blocked only if the current id matches. Preserve newer blocks and ignore missing tabs. */
  dismissBlocked(tabId: string, id: number): Promise<void>;
  /** Allow a blocked origin (browser/blocked-origin.ts). Use the main process's backend browser-origins send callback with tab and live attempt data. */
  allowBlockedOrigin(tabId: string, id: number, scope: 'once' | 'project', send: BlockedOriginSend): Promise<void>;
  /** Conversation chip thumbnail (320px wide JPEG data URL) and capture-time agentOp sequence. Return null during suspension, takeover, user turn, handoff, closure or failure. */
  thumb(tabId: string): Promise<{ image: string; seq: number } | null>;
  /** Minimal view for tab attachments (browser/tab-copy.ts), or null for missing or closed tabs. */
  copyView?(tabId: string): CopyTab | null;
  /**
   * zoom adjusts tab zoom one step. find requires a visible tab and rejects active agent operations unless the user has taken over.
   * Results arrive via 'lair:browser-found'. next continues forward/backward for the same text or starts fresh if false. stopFind also works on hidden tabs.
   * pageAction requires a token and item from 'lair:browser-page-menu'. savePdf returns the saved path or null on cancellation/failure. answerPermission uses permission.id.
   */
  zoom?(tabId: string, step: PreviewZoomStep): Promise<void>;
  find?(tabId: string, text: string, options: PreviewFindOptions): Promise<void>;
  stopFind?(tabId: string): Promise<void>;
  pageAction?(tabId: string, token: string, action: PreviewPageMenuItem): Promise<PreviewPageActionResult>;
  print?(tabId: string, silent?: boolean): Promise<{ ok: boolean; reason?: string } | undefined>;
  savePdf?(tabId: string): Promise<string | null>;
  answerPermission?(tabId: string, id: string, answer: PreviewPermissionAnswer): Promise<void>;
  sitePermissions?(projectKey: string): Promise<PreviewSitePermission[]>;
  removeSitePermission?(projectKey: string, origin: string, kind: PreviewSitePermissionKind): Promise<void>;
  /**
   * Login vault calls require a local UI user and throw in guest windows.
   * vaultFill uses the user actor and throws a reason on failure. loginAnswer responds to a save prompt.
   */
  vaultList?(projectKey: string): Promise<PreviewVaultList>;
  vaultDelete?(projectKey: string, ids: string[]): Promise<void>;
  vaultForget?(projectKey: string, origins: string[]): Promise<void>;
  vaultFill?(tabId: string, id: string, part?: 'login' | 'code'): Promise<void>;
  /**
   * Two-factor codes and profiles require local user calls. Keep values, codes and keys out of the UI except for
   * profileGet returning editable profile values. profileFillPreview retains a plan for two minutes for one use by profileFill.
   */
  vaultCode?(projectKey: string, input: PreviewCodeInput, filePath?: string): Promise<PreviewCodeResult>;
  /** Cancel pending code registration (QR scanning) when the registration window closes. */
  vaultCodeCancel?(): Promise<void>;
  /** Reject deletion failures (corrupt vault or write failure). The same applies to profileRemove. */
  vaultCodeRemove?(projectKey: string, id: string): Promise<void>;
  vaultCodeCopy?(projectKey: string, id: string): Promise<{ ok: boolean }>;
  /** User-only login import from another browser. importStart also takes the sender window for progress events. */
  importSources?(projectKey: string): Promise<BrowserImportSources>;
  importPick?(projectKey: string): Promise<BrowserImportPicked | null>;
  importStart?(projectKey: string, input: BrowserImportInput, sender: WebContents): Promise<BrowserImportResult>;
  importCancel?(): Promise<void>;
  importDeleteFile?(token: string, report?: (code: string) => void): Promise<boolean>;
  profileGet?(projectKey: string, id: string): Promise<PreviewProfileValues | null>;
  profileSave?(projectKey: string, input: PreviewProfileInput): Promise<PreviewProfileSaveResult>;
  profileRemove?(projectKey: string, ids: string[]): Promise<void>;
  profileFillPreview?(tabId: string, profileId: string): Promise<PreviewFillPreview | { error: string }>;
  profileFill?(tabId: string, planId: string, section: number, on: number[]): Promise<PreviewFillResult>;
  loginAnswer?(tabId: string, offerId: string, answer: 'save' | 'skip' | 'never'): Promise<void>;
  /** In-memory vault state for all open tabs fills gaps from events missed during UI startup. */
  loginStates?(offersOnly?: boolean): Promise<PreviewLoginState[]>;
  /** After confirmed conversation deletion, worktree cleanup or project removal, close affected agent tabs and disable sharing. */
  forget(message: BrowserForget): void;
  /** Always return a result for each backend agent command. */
  agent(call: BrowserCall): Promise<BrowserResult>;
  /** Cancel commands for this attempt. */
  cancel(message: BrowserCancel): void;
  /** Cancel all attempts' commands when the runtime exits or restarts. */
  cancelAll(): void;
  /** Report host connectivity in guest windows. On disconnect close all local-name channels and notify tabs. Ignore in local windows. */
  hostLink(connected: boolean): void;
  /** Separate window operations for main.ts IPC and window-open handlers. Guest windows cannot open one. */
  surface: {
    state(): PreviewSurfaceState;
    /** Issue a single-use window name or null if a separate window exists or is being prepared. */
    request(restore?: boolean): { name: string } | null;
    /** For setWindowOpenHandler, consume a matching issued name for about:blank and return window options, otherwise null. */
    claimOpen(frameName: string, url: string): Electron.BrowserWindowConstructorOptions | null;
    /** Register the did-create-window child as pending. */
    adopt(child: BrowserWindow): void;
    ready(): PreviewSurfaceState | null;
    giveBack(): void;
    front(): void;
    toPrimary(): void;
    /** Main window close confirmed (false if canceled). Save separate window state and position first and skip the return to panel. */
    closing(on: boolean): void;
  };
  /** Flush writes and close all tabs on window close or app exit. */
  dispose(): void;
}

export interface PreviewBrowserOptions extends LibraryRemoteOptions {
  window: BrowserWindow;
  dataDirectory: string;
  log: (line: string) => void;
  /** Session manager (one handler per partition) and shared store hub, each supplied once per app by main-window.ts. */
  sessions: SessionRuntime;
  shared: SharedStoresHub;
  /** Lowest free window number starting at 1, used in tab and separate window storage keys. */
  windowSlot: number;
  /** Notify only the original renderer page while alive. Never redirect to a replacement page in the same window. */
  send: (channel: IpcEventChannel, payload: unknown) => void;
  /** Guest host for scoping storage and saved state. Install a session proxy to route local names to that host. */
  guest?: { hostId: string; openTunnel(name: string, port: number): Promise<TunnelLink> };
  /** Reject AI board image saves (board-shot) if this callback is absent. */
  boardShot?: BoardShotSink;
  /** Optionally notify the backend when a handoff or takeover ends the user's turn. */
  humanNote?: (note: BrowserHumanNote) => void;
}

const isWebUrl = (url: string): boolean => /^https?:\/\//i.test(url);
const clip = (text: string): string => text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/, '') : text;

/** Clean partial files once per process so late guest windows cannot delete active downloads. */
let downloadsSweptFlag = false;

export function createPreviewBrowser(options: PreviewBrowserOptions): PreviewBrowser {
  const { window, dataDirectory, log, guest, boardShot: agentBoardSink, send } = options;
  /** Guest proxy reference shared per partition (browser/shared-proxy.ts) and host connection state. */
  let linked = false;
  const proxies = guest ? createProxyLease(log, () => linked ? guest.openTunnel : null, port => { for (const tab of tabs.values()) if (tunnelPort(tab.info.url) === port) changed(tab); }) : null;
  /** One local owner persists the mode. Cache the mode used by these tabs until switching completes to avoid per-call file reads. */
  const storage = browserStorage(dataDirectory, log);
  let mode: BrowserStorageMode = storage.mode();
  /** Block new tabs, popups, restores and agent calls during storage switches. */
  let switching = false;
  /** Outstanding agent browser calls, including queued calls and those yet to create a tab. */
  let agentCalls = 0;
  /** Storage switching waits for these tabs to finish creation before closing them. */
  const creating = new Set<Promise<unknown>>();
  /** Shared storage uses a fixed input distinct from projects. Hash the guest host ID too to isolate guest and local storage. */
  const partitionOf = (projectKey: string): string => previewPartitionOf(projectKey, mode, guest?.hostId);
  const scopeKey = (projectKey: string): string => guest ? `${guest.hostId}\n${projectKey}` : projectKey;
  /** Port for guest local-name URLs routed to the host, otherwise 0. */
  function tunnelPort(url: string): number {
    if (!guest || !isWebUrl(url) || !isLocalUrl(url)) return 0;
    try { const parsed = new URL(url); return Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80); } catch { return 0; }
  }
  /** One local owner persists site device permissions. This instance tracks queued prompts, one-time grants and storage generation. */
  const permissions: PermissionBroker = createPermissionBroker({
    store: sitePermissionStore(dataDirectory, log),
    log,
    changed: tabId => {
      const tab = tabs.get(tabId);
      if (!tab || tab.closed) return;
      const prompt = permissions.prompt(tabId);
      if (prompt) tab.info.permission = prompt; else delete tab.info.permission;
      changed(tab);
    },
  });
  /**
   * Windows share downloads, history, bookmarks, login vault and file writer (browser/shared-stores.ts). Subscribe here and unsubscribe on dispose.
   * Scope the vault by cookie partition (partitionOf) and disable it in guest windows.
   * Notify tabs in all windows sharing the vault scope on changes. createVaultState builds this window's ownLogins notifier below.
   */
  const shared = options.shared.join({ targetId: guest?.hostId ?? 'local', send, libraryEvent: options.libraryEvent, refreshLogins: partition => ownLogins(partition), permissions }, DOWNLOAD_MS);
  const { downloadList, historyStore, bookmarkStore, send: librarySend, vault } = shared;
  // tab-store owns tabs, order, pinning and persistence. Use its read table and methods here. One shared writer keys records by window number.
  const tabStore = createTabStore<Tab>({
    file: shared.tabFile, slot: options.windowSlot, scopeKey, isWebUrl, isSwitching: () => switching, log,
    notify: tab => changed(tab),
  });
  const { tabs, restored, unrestored, record, saveTabs, rememberRecent, find } = tabStore;
  /** In-memory tab lookup for session handlers. Register new webContents when reopening a view. */
  const tabByContents = new WeakMap<WebContents, Tab>();
  /** Last vault state sent per tab to suppress duplicate updates. */
  const loginSent = new Map<string, string>();
  /** Send CDP commands by tab ID for login capture and page wheel handling. Reject missing or closed tabs. */
  function sendById(tabId: string, method: string, params?: Params): Promise<Params> {
    const tab = tabs.get(tabId);
    if (!tab || tab.closed || !tab.view.webContents || tab.view.webContents.isDestroyed()) return Promise.reject(new Error('gone'));
    return sendOn(tab, method, params);
  }
  const loginCapture = createLoginCapture({
    send: sendById,
    partitionOf: tabId => { const tab = tabs.get(tabId); return !guest && tab && !tab.closed ? tab.partition : null; },
    inputBusy: tabId => (tabs.get(tabId)?.dispatching ?? 0) > 0,
    agentInputs: tabId => tabs.get(tabId)?.agentInputs ?? 0,
    changed: tabId => { const tab = tabs.get(tabId); if (tab) sendLogin(tab); },
    vault,
    log,
  });
  /** Ctrl+wheel zoom (browser/page-wheel.ts) accumulates deltaY times zoom for one step per notch. step skips remotely leased tabs. */
  const pageWheel = createPageWheel({
    send: sendById,
    zoom: tabId => { const tab = tabs.get(tabId); return tab && !tab.closed && tab.view.webContents && !tab.view.webContents.isDestroyed() ? tab.view.webContents.getZoomFactor() : 1; },
    step: (tabId, direction) => {
      const tab = tabs.get(tabId);
      if (tab && !tab.closed && !tab.remoteLease) void setUserZoom(tab, stepZoom(tab.userZoom, direction > 0 ? 'in' : 'out'));
    },
    log,
  });
  /** Partition references held by this window and their readiness promises. Release all on dispose. */
  const acquired = new Map<string, Promise<void>>();
  const restoring = new Map<string, Promise<void>>();
  /** A single increasing read counter keeps refs unique across tabs. */
  let readCounter = 0;
  let disposed = false;
  /** UI notifications toggle panel activity and page focus activates it. */
  let panelActive = false;
  /** First observed backend generation. cancelAll clears it on restart to accept a new value. */
  let generation: string | null = null;
  /** Commands for this conversation, request and attempt number. Keep aborted entries to cancel late arrivals too. */
  const { attempts, getAttempt, abortAttempt } = createAgentAttempts(ATTEMPT_LIMIT);
  /** Map attemptKey to live attempts on command receipt. Clear on browser-cancel without callId or on forget. */
  const liveAttempts = new Map<string, LiveAttempt>();
  const requestKeyOf = (value: { sessionId: string; turnId: string }): string => `${value.sessionId}|${value.turnId}`;
  const liveAttemptOf = (sessionId: string): LiveAttempt | null => {
    let found: LiveAttempt | null = null;
    for (const live of liveAttempts.values()) if (live.sessionId === sessionId) found = live;
    return found;
  };
  /** Bind up to 32 risky-action approval tokens to attempt, tab, document generation, frame and user intervention generation. Expire after 10 minutes or on attempt cancellation. */
  const riskTokens = createRiskTokens({ now: Date.now, newToken: randomUUID });
  /** Login autofill wrappers resolve later declarations at call time. */
  const autofill = createAutofill<Tab>({
    guest: !!guest,
    sendOn: (tab, method, params) => sendOn(tab, method, params),
    riskTokens,
    originOf: url => originOf(url),
    attemptKeyOf: value => attemptKeyOf(value),
    result: (call, outcome, body, extra) => result(call, outcome, body, extra),
    vault,
    inputGraceMs: INPUT_GRACE_MS,
    uiLanguage: () => uiLanguage(),
  });
  /** Scan one two-factor QR code at a time in a worker thread. Cancel on window or browser cleanup. */
  const qrReader = createQrReader({ workerPath: join(__dirname, 'qr-worker.cjs'), log });
  /**
   * Track the registration tab and increment the generation per request. Cancel scanning and advance on dialog close, new request, tab close or dispose.
   * If the generation changed after decoding, return cancelled just before saving and skip the write.
   */
  let codeGen = 0;
  let codeTabId: string | null = null;
  function cancelCodeRegistration(): void {
    codeGen++;
    // Unlink the previous tab so closing it later cannot cancel the new registration.
    codeTabId = null;
    qrReader.cancel();
  }
  /** Last tab used per attempt key, retained as the result tab during end-of-turn cleanup. */
  const lastTabs = createLastTabs();
  const closedTabs = createClosedTabs();
  const agentEvents = createAgentEvents();
  /** Conversation chip thumbnails (thumbs.ts). Resolve the suspender lazily because it is created below. */
  const { thumbOf, drop: dropThumb } = createThumbs<Tab>({
    tab: tabId => tabs.get(tabId),
    grab: tab => grab(tab),
    requestSuspend: () => suspender.request(),
  });
  /** Map callId to controllers for individual cancellation and track cancellations arriving before calls. */
  const callControllers = new Map<string, AbortController>();
  const cancelledCalls = new Set<string>();
  /** Drop the old image on a new image request or uncovering. Keep it for position changes under the same cover. */
  let showGen = 0;
  /** Local URLs detected in each terminal's output, newest first. */
  const detected = new Map<string, { folder: string; urls: string[]; at: number }>();
  /** Last visible bounds size for emulating parked pages. */
  let lastPlaceholder: { width: number; height: number } | null = null;
  /** Replay the last show() request after revival because the UI skips unchanged bounds. Also protect its target from suspension. */
  let lastShow: { tabId: string | null; bounds?: PreviewPlacement; gen?: number } = { tabId: null };
  /** Moving to a separate window while awaiting creation after name consumption or waiting for readiness. */
  const windowMoving = (): boolean => claimed !== null || (aux !== null && !aux.ready);
  // When hidden live tabs exceed budget, discard only old unprotected views (tab-suspend.ts). Read environment settings once at creation.
  const suspender = createSuspender({
    config: suspendConfig(process.env),
    now: Date.now,
    ready: () => !disposed && !switching && !windowMoving() && restoring.size === 0,
    idle: () => {
      const found: SuspendInput[] = [];
      for (const tab of tabs.values()) if (!tab.closed && !tab.suspended && !tab.shown) found.push({ id: tab.info.id, lastUsed: tab.info.lastUsed, agent: agentUses(tab), blocked: suspendBlock(tab) !== null });
      return found;
    },
    suspend: id => { const tab = tabs.get(id); if (tab) suspendTab(tab); },
  });
  const touch = (tab: Tab): void => { tab.info.lastUsed = Date.now(); };

  // Separate window states are absent, pending and confirmed. window always denotes the main window and host() locates the browser.

  interface AuxWindow { win: BrowserWindow; ready: boolean; restore: boolean; timer: NodeJS.Timeout }
  type Rect = Electron.Rectangle;
  let aux: AuxWindow | null = null;
  /** One-time name issued by request and consumed by the window-open handler. */
  let pendingName: { name: string; restore: boolean; timer: NodeJS.Timeout } | null = null;
  /** Name consumed and opening allowed. Track whether the pending did-create-window is a restore. */
  let claimed: { restore: boolean } | null = null;
  let surface: 'panel' | 'window' = 'panel';
  let surfaceGen = 0;
  /** Main window closure confirmed. Skip returning to the panel on separate window close and closed events. */
  let closingWindow = false;
  const savedWindow = guest ? { open: false, bounds: null } : shared.windowFile.read(options.windowSlot);
  let restoreOffered = !guest && savedWindow.open;
  let lastWindowBounds: Rect | null = savedWindow.bounds;
  let windowSaveTimer: NodeJS.Timeout | null = null;
  let relayoutTimer: NodeJS.Timeout | null = null;
  let watched: BrowserWindow | null = null;

  /** Window hosting the tab views, either the confirmed separate window or the main window. */
  function host(): BrowserWindow {
    return aux && aux.ready && !aux.win.isDestroyed() ? aux.win : window;
  }
  /** Cache normal bounds in DIP for the separate window and reuse them if the window is gone. */
  function captureBounds(): void {
    const win = aux?.ready ? aux.win : null;
    if (!win || win.isDestroyed()) return;
    try { lastWindowBounds = win.getNormalBounds(); } catch { /* Use cached bounds. */ }
  }
  function writeWindowState(open: boolean): void {
    if (guest) return;
    if (windowSaveTimer) { clearTimeout(windowSaveTimer); windowSaveTimer = null; }
    captureBounds();
    try {
      let displayId: number | undefined;
      if (lastWindowBounds) { try { displayId = screen.getDisplayMatching(lastWindowBounds).id; } catch { /* Save without a display ID. */ } }
      shared.windowFile.write(options.windowSlot, { open, bounds: lastWindowBounds, ...(displayId !== undefined ? { displayId } : {}) });
    } catch (error) { log(`별도 창 상태 저장 실패 · ${(error as Error)?.message ?? error}`); }
  }
  /** Batch move and resize writes. */
  function scheduleWindowSave(): void {
    if (windowSaveTimer || closingWindow || disposed) return;
    windowSaveTimer = setTimeout(() => { windowSaveTimer = null; if (aux?.ready && !closingWindow) writeWindowState(true); }, WINDOW_SAVE_MS);
  }
  /** Coalesce requests for fresh UI bounds after host movement, resize or scale changes. */
  function scheduleRelayout(): void {
    if (relayoutTimer || disposed) return;
    relayoutTimer = setTimeout(() => { relayoutTimer = null; send('lair:browser-relayout', undefined); }, RELAYOUT_MS);
  }
  const onHostResize = (): void => { reparkAll(tabs.values()); scheduleRelayout(); };
  const onHostMove = (): void => { scheduleRelayout(); };
  /** Move parking corner and bounds refresh subscriptions to the current host(). */
  function watchHost(): void {
    const target = host();
    if (watched === target) return;
    if (watched) {
      try { watched.removeListener('resize', onHostResize); watched.removeListener('move', onHostMove); } catch { /* Window already destroyed. */ }
    }
    watched = target;
    target.on('resize', onHostResize);
    target.on('move', onHostMove);
  }
  watchHost();

  function surfaceState(): PreviewSurfaceState {
    return { surface, gen: surfaceGen, preparing: pendingName !== null || (aux !== null && !aux.ready) };
  }
  const sendSurface = (): void => send('lair:browser-surface', surfaceState());

  /** Move to the primary display (toPrimary) when forced or when the strip is offscreen after monitor removal or restoration. */
  function placeAux(force: boolean): void {
    const win = aux?.ready ? aux.win : null;
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    try {
      if (force && win.isMaximized()) win.unmaximize();
      const bounds = win.getBounds();
      const next = force ? primaryFit(bounds) : keepOnScreen(bounds);
      if (next !== bounds) win.setBounds(next);
    } catch (error) { log(`별도 창 위치 보정 실패 · ${(error as Error)?.message ?? error}`); }
  }
  /** Use saved bounds adjusted to fit onscreen, otherwise center on the main window's display. */
  function auxBounds(): Rect {
    if (lastWindowBounds) {
      const sized = { ...lastWindowBounds, width: Math.max(WINDOW_MIN.width, lastWindowBounds.width), height: Math.max(WINDOW_MIN.height, lastWindowBounds.height) };
      return keepOnScreen(sized);
    }
    const area = screen.getDisplayMatching(window.getBounds()).workArea;
    const width = Math.min(WINDOW_DEFAULT.width, area.width);
    const height = Math.min(WINDOW_DEFAULT.height, area.height);
    return { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height };
  }

  /** Move live views directly to target. Clear placement until the renderer resends bounds and park tabs running commands, picking or leased remotely. */
  function moveViews(target: BrowserWindow): void {
    for (const tab of tabs.values()) {
      if (tab.closed || tab.suspended) continue;
      try { rehostView(tab, target); } catch (error) { log(`탭 뷰를 옮기지 못했어 · ${(error as Error)?.message ?? error}`); }
      if (tab.shown) touch(tab); // Count the minimum suspension delay from last visibility.
      tab.shown = false;
      tab.covered = false;
      if (tab.active > 0 || tab.picking || tab.remoteLease) {
        // Reposition parked tabs or park them for the first time in the new window's corner.
        if (tab.parked) { parkCorner(tab); setViewVisible(tab, true); } else void park(tab);
      } else if (tab.parked) {
        // Only reposition temporarily parked captures. unpark releases them on completion.
        parkCorner(tab);
      } else setViewVisible(tab, false);
    }
    suspender.request(); // Run the deferred suspension check after moving.
  }

  /** Return the previous separate window on panel return, close or closed. Do nothing if already in panel mode. */
  function returnToPanel(): BrowserWindow | null {
    const current = aux;
    if (!current || closingWindow) return null;
    clearTimeout(current.timer);
    if (!current.ready) {
      // Pending window disappeared before the views left the main window.
      aux = null;
      sendSurface();
      return current.win;
    }
    captureBounds();
    aux = null;
    surface = 'panel';
    surfaceGen++;
    if (!window.isDestroyed()) moveViews(window);
    watchHost();
    writeWindowState(false);
    sendSurface();
    return current.win;
  }

  /** Discard a pending window if it fails to become ready in 15 seconds. */
  function abandonAux(current: AuxWindow): void {
    if (aux !== current) return;
    clearTimeout(current.timer);
    aux = null;
    try { if (!current.win.isDestroyed()) current.win.destroy(); } catch { /* Already closed. */ }
    sendSurface();
    suspender.request();
  }

  const surfaceApi: PreviewBrowser['surface'] = {
    state() {
      const state = surfaceState();
      if (restoreOffered) {
        restoreOffered = false;
        if (surface === 'panel' && !aux && !pendingName) return { ...state, restore: true };
      }
      return state;
    },
    request(restore) {
      if (disposed || closingWindow || window.isDestroyed() || aux || pendingName) return null;
      restoreOffered = false;
      const name = `${WINDOW_NAME_PREFIX}${randomBytes(16).toString('hex')}`;
      const timer = setTimeout(() => { if (pendingName?.name === name) { pendingName = null; sendSurface(); } }, WINDOW_WAIT_MS);
      pendingName = { name, restore: restore === true, timer };
      return { name };
    },
    claimOpen(frameName, url) {
      const pending = pendingName;
      if (!pending || aux || claimed || closingWindow || disposed || frameName !== pending.name || url !== 'about:blank') return null;
      clearTimeout(pending.timer);
      pendingName = null;
      claimed = { restore: pending.restore };
      let backgroundColor: string | undefined;
      try { backgroundColor = window.getBackgroundColor(); } catch { /* Use the default color. */ }
      return { title: t('desktopBrowser.window.title'), minWidth: WINDOW_MIN.width, minHeight: WINDOW_MIN.height, show: false, ...auxBounds(),
        ...(backgroundColor ? { backgroundColor } : {}), ...(process.platform !== 'darwin' ? { autoHideMenuBar: true } : {}) };
    },
    adopt(child) {
      const claim = claimed;
      claimed = null;
      if (!claim || aux || disposed || closingWindow || child.isDestroyed()) { try { if (!child.isDestroyed()) child.destroy(); } catch { /* Already closed. */ } return; }
      const current: AuxWindow = { win: child, ready: false, restore: claim.restore, timer: setTimeout(() => abandonAux(current), WINDOW_WAIT_MS) };
      aux = current;
      if (process.platform !== 'darwin') { try { child.removeMenu(); } catch { /* No menu. */ } }
      // The main renderer draws the separate document. Block child-initiated navigation and window creation.
      child.webContents.on('will-navigate', event => event.preventDefault());
      child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      child.on('close', () => { if (aux === current) returnToPanel(); });
      child.on('closed', () => { if (aux === current) returnToPanel(); });
      const onBounds = (): void => { if (aux === current && current.ready) scheduleWindowSave(); };
      child.on('move', onBounds);
      child.on('resize', onBounds);
      sendSurface();
    },
    ready() {
      const current = aux;
      if (!current || current.ready || current.win.isDestroyed() || disposed || closingWindow) return null;
      clearTimeout(current.timer);
      current.ready = true;
      surface = 'window';
      surfaceGen++;
      placeAux(false);
      moveViews(current.win);
      watchHost();
      try { if (current.restore) current.win.showInactive(); else current.win.show(); } catch (error) { log(`별도 창을 보이지 못했어 · ${(error as Error)?.message ?? error}`); }
      writeWindowState(true);
      sendSurface();
      return surfaceState();
    },
    giveBack() {
      const old = returnToPanel();
      // The close event has no effect once back in panel mode.
      try { if (old && !old.isDestroyed()) old.close(); } catch { /* Already closed. */ }
    },
    front() {
      const win = aux?.ready ? aux.win : null;
      if (!win || win.isDestroyed()) return;
      try {
        if (win.isMinimized()) win.restore();
        win.showInactive();
        win.moveTop();
      } catch { /* Window gone. */ }
    },
    toPrimary() {
      placeAux(true);
      scheduleWindowSave();
      scheduleRelayout();
    },
    closing(on) {
      if (guest || on === closingWindow) return;
      if (on) {
        // Persist open state and position before skipping panel return on subsequent close and closed events.
        if (aux?.ready) writeWindowState(true);
        closingWindow = true;
      } else {
        closingWindow = false;
        // If shutdown was canceled after the separate window closed, perform the skipped panel return now.
        if (aux?.win.isDestroyed()) returnToPanel();
      }
    },
  };
  // Renderer reload breaks the child document link, so return to the panel.
  if (!guest) {
    screenContentsOf(window).on('did-start-navigation', details => {
      if (!details.isMainFrame || details.isSameDocument || !aux) return;
      const old = returnToPanel();
      try { if (old && !old.isDestroyed()) old.close(); } catch { /* Already closed. */ }
    });
  }
  const onDisplayRemoved = (): void => { placeAux(false); scheduleRelayout(); };
  const onDisplayMetrics = (_event: unknown, _display: unknown, changedMetrics: string[]): void => {
    if (changedMetrics.includes('bounds') || changedMetrics.includes('workArea')) placeAux(false);
    scheduleRelayout();
  };
  if (!guest) {
    screen.on('display-removed', onDisplayRemoved);
    screen.on('display-metrics-changed', onDisplayMetrics);
  }

  function snapshot(tab: Tab): PreviewTab {
    // Suspended tabs have no view, so info is authoritative.
    const contents = tab.suspended ? null : tab.view.webContents;
    if (contents && !contents.isDestroyed()) {
      tab.info.url = contents.getURL();
      if (tab.opening && !contents.isLoading()) tab.opening = undefined;
      tab.info.title = redactSecretText(tab, contents.getTitle());
      tab.info.loading = contents.isLoading();
      tab.info.canGoBack = contents.navigationHistory.canGoBack();
      tab.info.canGoForward = contents.navigationHistory.canGoForward();
    }
    tab.info.errors = countConsoleErrors(tab.entries);
    const lastEntry = tab.entries[tab.entries.length - 1];
    if (lastEntry) tab.info.consoleSeq = lastEntry.seq;
    else delete tab.info.consoleSeq;
    tab.info.agentActive = tab.active > 0 ? true : undefined;
    tab.info.userTurn = tab.userTurn && (agentUses(tab) || tab.run) ? true : undefined;
    const port = tunnelPort(tab.info.url);
    if (port) tab.info.tunnel = linked ? { port, ...proxies?.info(port) } : { port, refused: t('desktopBrowser.hostGone') };
    else delete tab.info.tunnel;
    return { ...tab.info };
  }
  function setViewVisible(tab: Tab, visible: boolean): void {
    tab.viewVisible = visible;
    if (visible && isVisible(tab)) noteSeen(tab);
    tab.view.setVisible(visible);
  }
  /**
   * User visibility requires placement (shown), no cover or pending move, a visible view and a visible, unminimized host().
   * Use placement (shown) alone when deciding whether to skip parking.
   */
  function isVisible(tab: Tab): boolean {
    if (!tab.shown || tab.covered || tab.closed || !tab.viewVisible) return false;
    if (aux && !aux.ready) return false;
    const target = host();
    try { return !target.isDestroyed() && target.isVisible() && !target.isMinimized(); } catch { return false; }
  }
  const { shownText, shownShortText, tabListLine, noteSeen } = createShownText<Tab>({ surface: () => surface, isVisible, allTabs: () => tabs.values(), hostMinimized: () => host().isMinimized(), remoteShown: tab => remoteShown(tab), replaced: unknownSecretNodes });
  /** Batch tab updates over 100ms. */
  function changed(tab: Tab): void {
    if (tab.closed || tab.timer) return;
    tab.timer = setTimeout(() => {
      tab.timer = null;
      if (!tab.closed) send('lair:browser-tab', snapshot(tab));
    }, NOTIFY_MS);
  }
  function notice(tab: Tab, text: string, loadFailed = false): void { tab.info.notice = text; tab.loadFailed = loadFailed; changed(tab); }
  /** Enable userTurn. Advance the user intervention generation and notify only on transition. */
  function raiseUserTurn(tab: Tab): void {
    if (tab.userTurn) return;
    tab.userTurn = true;
    void clearFilled(tab);
    tab.humanGen++;
    changed(tab);
  }

  function push(tab: Tab, level: PreviewConsoleEntry['level'], text: string, url?: string, line?: number): void {
    if (url?.startsWith('node:electron')) return;
    const entry: PreviewConsoleEntry = { seq: ++tab.seq, at: Date.now(), level, text: clip(redactText(redactSecretText(tab, overNetLimit(text) ? '' : text))) };
    if (url) entry.url = redactUrl(redactSecretText(tab, overNetLimit(url) ? '' : url));
    if (typeof line === 'number') entry.line = line;
    tab.entries.push(entry);
    if (level !== 'warning') tab.errorTotal++;
    if (tab.entries.length > CONSOLE_LIMIT) tab.entries.shift();
    changed(tab);
  }

  type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Empty sessionId means top level. Route child events only to frame session management, excluding tab console, request and dialog logs. */
  function onDebuggerMessage(tab: Tab, method: string, params: Params, sessionId: string): void {
    if (sessionId !== '' || method.startsWith('Target.') || method === 'Page.frameNavigated' || method === 'Page.frameDetached') tab.frames.onMessage(method, params, sessionId);
    chooser.onMessage(tab, method, params, sessionId);
    if (sessionId !== '') return;
    if (method === 'Page.frameNavigated' && params.frame) {
      if (params.frame.parentId) forgetSecretFrame(tab, params.frame.id, params.frame.loaderId);
      else navigateSecretDocument(tab, params.type === 'BackForwardCacheRestore', params.frame.loaderId, params.frame.url);
    }
    if (method === 'Page.frameDetached' && params.reason === 'remove') forgetSecretFrame(tab, params.frameId);
    if (method === 'Runtime.bindingCalled') pageWheel.onMessage(tab.info.id, method, params);
    if (!guest && (method.startsWith('Runtime.execution') || method === 'Runtime.bindingCalled' || method === 'Page.frameNavigated' || method === 'Page.frameDetached' || method === 'Page.navigatedWithinDocument')) loginCapture.onMessage(tab.info.id, method, params);
    if (method.startsWith('Network.') || method === 'Page.frameNavigated') recordNet(tab, method, params);
    if (method === 'Runtime.executionContextCreated') {
      const context = (params.context ?? {}) as Params;
      if (context.auxData?.isDefault === true && typeof context.auxData.frameId === 'string' && typeof context.id === 'number') {
        tab.contexts.set(context.auxData.frameId, { id: context.id, ...(typeof context.uniqueId === 'string' ? { uniqueId: context.uniqueId } : {}) });
      }
    } else if (method === 'Runtime.executionContextDestroyed') {
      if (tab.isoWorld && tab.isoWorld.id === params.executionContextId) tab.isoWorld = null;
      for (const [frameId, context] of tab.contexts) {
        if ((typeof params.executionContextUniqueId === 'string' && context.uniqueId === params.executionContextUniqueId) || context.id === params.executionContextId) tab.contexts.delete(frameId);
      }
    } else if (method === 'Runtime.executionContextsCleared') {
      tab.contexts.clear();
      tab.isoWorld = null;
    } else if (method === 'Runtime.consoleAPICalled') {
      const level = params.type === 'error' || params.type === 'assert' ? 'error' : params.type === 'warning' ? 'warning' : null;
      if (!level) return;
      const text = ((params.args ?? []) as Params[]).map(arg => arg.value !== undefined ? String(arg.value) : String(arg.description ?? arg.type ?? '')).join(' ');
      const frame = params.stackTrace?.callFrames?.[0] as Params | undefined;
      push(tab, level, text, frame?.url || undefined, typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : undefined);
    } else if (method === 'Runtime.exceptionThrown') {
      const details = (params.exceptionDetails ?? {}) as Params;
      push(tab, 'exception', String(details.exception?.description ?? details.text ?? t('desktopBrowser.console.unhandled')), details.url || undefined,
        typeof details.lineNumber === 'number' ? details.lineNumber + 1 : undefined);
    } else if (method === 'Log.entryAdded') {
      const entry = (params.entry ?? {}) as Params;
      if (entry.level !== 'error' && entry.level !== 'warning') return;
      // Network events already count failed requests when enabled. This log is the sole source on user tabs with Network disabled.
      if (entry.source === 'network' && tab.domains.isOn('Network')) return;
      push(tab, entry.level, String(entry.text ?? ''), entry.url || undefined, typeof entry.lineNumber === 'number' ? entry.lineNumber + 1 : undefined);
    } else if (method === 'Network.requestWillBeSent') {
      if (typeof params.requestId !== 'string' || typeof params.request?.url !== 'string') return;
      tab.requests.set(params.requestId, tab.netById.get(params.requestId)?.url ?? params.request.url);
      if (tab.requests.size > REQUEST_URL_LIMIT) tab.requests.delete(tab.requests.keys().next().value as string);
    } else if (method === 'Network.loadingFailed') {
      if (params.canceled === true) return;
      push(tab, 'network', String(params.errorText ?? t('desktopBrowser.console.requestFailed')), tab.requests.get(params.requestId));
    } else if (method === 'Network.responseReceived') {
      const response = (params.response ?? {}) as Params;
      if (typeof response.status === 'number' && response.status >= 400) push(tab, 'network', `HTTP ${response.status} ${response.statusText ?? ''}`.trim(), response.url);
    } else if (method === 'Page.javascriptDialogOpening') {
      const type = params.type === 'confirm' || params.type === 'prompt' || params.type === 'beforeunload' ? params.type : 'alert';
      const detail = { message: String(params.message ?? ''), ...(typeof params.defaultPrompt === 'string' ? { defaultPrompt: params.defaultPrompt } : {}) };
      tab.info.dialog = { type, ...detail };
      changed(tab);
    } else if (method === 'Page.javascriptDialogClosed') {
      // Normal closure. CDP already handled the reply, so drop the callback without calling it.
      tab.dialogCallback = null;
      tab.info.dialog = undefined;
      changed(tab);
    }
  }

  /** Cancel the saved dialog callback once with (false, '') and return true if one existed. */
  function cancelStoredDialog(tab: Tab): boolean {
    const callback = tab.dialogCallback;
    tab.dialogCallback = null;
    if (!callback) return false;
    try { callback(false, ''); } catch (error) { log(`미리보기 확인창 콜백 취소 실패 · ${(error as Error)?.message ?? error}`); }
    return true;
  }

  /**
   * Replace Electron's native '-run-dialog' handler with the app handler. This internal event is untyped.
   * Replace only a single handler and forward unexpected arguments unchanged to the original.
   */
  function replaceDialogHandler(tab: Tab): void {
    const emitter = tab.view.webContents as unknown as NodeJS.EventEmitter;
    const originals = emitter.listeners('-run-dialog') as Array<(...args: unknown[]) => void>;
    if (originals.length !== 1) { log(`미리보기 확인창 처리기가 ${originals.length}개라 바꾸지 않아 · 기존 동작 유지`); return; }
    const original = originals[0]!;
    emitter.removeListener('-run-dialog', original);
    emitter.on('-run-dialog', function (this: unknown, ...args: unknown[]) {
      const [info, callback] = args;
      const type = (info as { dialogType?: unknown } | null)?.dialogType;
      if (typeof info !== 'object' || info === null || typeof type !== 'string' || typeof callback !== 'function') {
        log('미리보기 확인창 인자가 예상과 달라 원래 처리기에 넘겨');
        original.apply(this, args);
        return;
      }
      if (type !== 'alert' && type !== 'confirm') { original.apply(this, args); return; }
      const reply = callback as (accept: boolean, text: string) => void;
      if (tab.closed || !tab.pageEnabled || !tab.view.webContents.debugger.isAttached()) {
        try { reply(false, ''); } catch (error) { log(`미리보기 확인창 콜백 취소 실패 · ${(error as Error)?.message ?? error}`); }
        notice(tab, t('desktopBrowser.notice.dialogCanceled'));
        return;
      }
      cancelStoredDialog(tab);
      tab.dialogCallback = reply;
    });
  }

  const { callOrigins, callAllows, originAllowed, humanControl, agentUses, agentBusy, findBlocked, humanDownloads, markOf, navigationAllowed, framePasses, recordBlocked, blockedKeyOf } = createNavGuard({
    isWebUrl, isLocalUrl, hasLiveAttempt: sessionId => liveAttemptOf(sessionId) !== null,
    fileInside: (url, folder) => !guest && fileInside(url, folder) !== null,
  });
  const allowBlockedOrigin = createBlockedOrigin<Tab>({ find: tabId => tabs.get(tabId), liveAttempts, attemptKeyOf: value => attemptKeyOf(value), changed, blockedKeyOf, notice: (tab, text) => notice(tab, text) });
  /** Mark the next navigation initiated from the user interface. */
  function userMark(tab: Tab): VisitMark {
    const sid = tab.info.ownerSessionId ?? tab.info.sharedSessionId;
    return sid ? { who: 'user', sid } : { who: 'user' };
  }
  /** Consume the user navigation mark once. Discard after NEXT_MARK_MS if navigation never started. */
  function freshNextMark(tab: Tab): VisitMark | null {
    const mark = tab.nextMark && Date.now() - tab.nextMarkAt <= NEXT_MARK_MS ? tab.nextMark : null;
    tab.nextMark = null;
    return mark;
  }
  /** Record a top-level visit. History filters for HTTP and HTTPS. */
  function recordVisit(tab: Tab, url: string, mark: VisitMark): void {
    if (tab.closed || disposed) return;
    const contents = tab.view.webContents;
    historyStore.visit(scopeKey(tab.info.projectKey), tab.info.projectKey, tab.info.id, { url: redactPasswordQuery(url), title: contents.isDestroyed() ? '' : redactPasswordQuery(redactSecretText(tab, contents.getTitle())), ...mark });
  }
  /**
   * Both permission handlers first require a known tab, recognized type and requesting frame origin matching the top-level origin.
   * Use memory only. Return null to deny failed checks. Deny agent-controlled tabs without takeover silently because only users can decide.
   */
  function permissionGate(contents: WebContents | null, requesting: string, kinds: PreviewSitePermissionKind[] | null): { tab: Tab; origin: string; kinds: PreviewSitePermissionKind[]; agent: boolean } | null {
    if (!contents || !kinds || !kinds.length) return null;
    const tab = tabByContents.get(contents);
    if (!tab || tab.closed || tab.suspended || tab.view.webContents !== contents || contents.isDestroyed()) return null;
    const top = originOf(contents.getURL());
    if (!top || !isWebUrl(top) || originOf(requesting) !== top) return null;
    return { tab, origin: top, kinds, agent: agentBusy(tab) };
  }

  /** Register this window's permission, file request and download handlers with browser/session-runtime.ts for its own tabs only. */
  const sessionOwner = createSessionOwner<Tab, LiveAttempt>({
    tabByContents, guest: Boolean(guest), gate: permissionGate, permissions, notice, humanDownloads, startDownload, liveAttemptOf,
    startAgentDownload: (tab, item, name, live) => agentDownloads.startAgentDownload(tab, item, name, live),
  });
  /** Hold one reference per partition per window. Session handlers install once per partition and concurrent callers share setup. */
  function configureSession(partition: string): Promise<void> {
    if (disposed) return Promise.resolve();
    let ready = acquired.get(partition);
    if (!ready) {
      // In guest windows, <-loopback> disables automatic bypass so one proxy rule covers local names over http, https, ws and wss.
      // Refuse tab creation if the proxy fails to prevent local names from reaching this machine.
      // Reapply this window's proxy even when existing or pending session setup skips prepare. The previous proxy may have closed.
      const route = proxies ? async (ses: Session) => { if (!await proxies.route(partition, ses)) throw new BrowserInputError('proxyDown', {}); } : undefined;
      ready = options.sessions.acquire(partition, sessionOwner, route).then(() => route?.(session.fromPartition(partition)));
      acquired.set(partition, ready);
      const pending = ready;
      ready.catch(() => { if (acquired.get(partition) === pending) acquired.delete(partition); });
    }
    return ready;
  }

  /** Reserve an empty named file in Downloads for user downloads. Never open it automatically. */
  function startDownload(tab: Tab, item: Electron.DownloadItem, rawName: string): void {
    const base = safeDownloadName(rawName);
    let target = '';
    try {
      target = reserveFile(app.getPath('downloads'), rawName);
    } catch (error) {
      item.cancel();
      log(`내려받기 자리를 잡지 못했어 · ${(error as Error)?.message ?? error}`);
      tab.info.download = { id: randomUUID(), name: base, received: 0, state: 'failed' };
      changed(tab);
      return;
    }
    if (!target) { item.cancel(); tab.info.download = { id: randomUUID(), name: base, received: 0, state: 'failed' }; changed(tab); return; }
    item.setSavePath(target);
    const id = randomUUID();
    const name = basename(target);
    // Track every state in the list independently of the tab's single status line.
    // Mirror list changes in the tab's halted flag and preserve it from current item state during progress updates.
    const haltedNow = (): { halted?: 'paused' | 'interrupted' } => item.getState() === 'interrupted' ? { halted: 'interrupted' } : item.isPaused() ? { halted: 'paused' } : {};
    downloadList.begin(scopeKey(tab.info.projectKey), tab.info.projectKey, item, { name, path: target, url: item.getURL(), tabId: tab.info.id, sessionId: tab.info.ownerSessionId ?? tab.info.sharedSessionId }, entry => {
      const shown = tab.info.download;
      if (tab.closed || shown?.id !== id) return;
      const next = { ...shown };
      delete next.halted;
      if (entry.state === 'paused' || entry.state === 'interrupted') next.halted = entry.state;
      tab.info.download = next;
      changed(tab);
    });
    const total = (): number | undefined => item.getTotalBytes() > 0 ? item.getTotalBytes() : undefined;
    const mine = { id, item, path: target };
    tab.dls.add(mine);
    tab.info.download = { id, name, received: 0, total: total(), state: 'progress' };
    changed(tab);
    let last = 0;
    item.on('updated', () => {
      const now = Date.now();
      if (now - last < DOWNLOAD_MS || tab.info.download?.id !== id) return;
      last = now;
      tab.info.download = { id, name, received: item.getReceivedBytes(), total: total(), state: 'progress', ...haltedNow() };
      changed(tab);
    });
    item.once('done', (_event, state) => {
      if (state !== 'completed') { try { if (statSync(target).size === 0) unlinkSync(target); } catch { /* Already gone. */ } }
      tab.dls.delete(mine);
      suspender.request();
      if (tab.info.download?.id !== id) return;
      tab.info.download = state === 'completed' ? { id, name, received: item.getReceivedBytes(), total: total(), state: 'done', path: target }
        : { id, name, received: item.getReceivedBytes(), total: total(), state: state === 'cancelled' ? 'cancelled' : 'failed' };
      changed(tab);
    });
  }

  /** On startup remove leftover .crdownload and zero-byte files once, ignoring failures. In tasks remove only .crdownload because completed files may be empty. */
  async function sweepDownloads(): Promise<void> {
    const root = join(dataDirectory, DL_DIRECTORY);
    // Never follow or delete symlinks at the root, conversation or request directory.
    const isRealDirectory = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null))?.isDirectory() === true;
    if (!await isRealDirectory(root)) return;
    for (const session of await readdir(root).catch(() => [] as string[])) {
      if (!await isRealDirectory(join(root, session))) continue;
      for (const turn of await readdir(join(root, session)).catch(() => [] as string[])) {
        const folder = join(root, session, turn);
        if (!await isRealDirectory(folder)) continue;
        for (const name of await readdir(folder).catch(() => [] as string[])) {
          const path = join(folder, name);
          try {
            const info = await lstat(path);
            if (info.isFile() && (name.endsWith('.crdownload') || (info.size === 0 && session !== 'tasks'))) await unlink(path);
          } catch { /* Ignore cleanup failure. */ }
        }
      }
    }
  }
  if (!downloadsSweptFlag) { downloadsSweptFlag = true; void sweepDownloads().catch(() => undefined); }

  function attachEvents(tab: Tab): void {
    const contents = tab.view.webContents;
    const refresh = () => changed(tab);
    for (const name of ['did-start-loading', 'did-stop-loading', 'did-navigate-in-page', 'page-title-updated'] as const) contents.on(name as 'did-stop-loading', refresh);
    // Fetch favicons via the tab session and keep data: URLs. The listener ends with webContents in removeTab.
    const favicon = createFavicon({
      fetchIcon: (url, init) => contents.session.fetch(url, init),
      isClosed: () => tab.closed || contents.isDestroyed(),
      apply: icon => { if (icon) tab.info.favicon = icon; else delete tab.info.favicon; changed(tab); },
    });
    contents.on('page-favicon-updated', (_event, icons) => favicon.update(icons));
    contents.on('audio-state-changed', () => {
      const audible = !contents.isDestroyed() && contents.isCurrentlyAudible();
      if (Boolean(tab.info.audible) === audible) return;
      if (audible) tab.info.audible = true; else delete tab.info.audible;
      changed(tab);
      if (!audible) suspender.request();
    });
    // Protect loading and playing tabs, including silent video, from suspension. Recheck when done. Listeners end with webContents.
    contents.on('media-started-playing', () => { tab.media = true; });
    contents.on('media-paused', () => { tab.media = false; suspender.request(); });
    contents.on('did-stop-loading', () => suspender.request());
    // Install the mockup choice collector (browser/choice.ts) after each load. Release waiters on navigation or close. Listeners end with webContents.
    contents.on('did-finish-load', () => { void choice.attach(tab); });
    contents.on('did-navigate', (_event, url) => {
      choice.release(tab);
      favicon.clear();
      tab.doc++;
      tab.menu = null;
      clearDocumentState(tab.info); // Clear blocked navigation, access decisions and load errors on URL change. changed notifies below.
      glowOff(tab);
      tab.refs.clear();
      tab.readBase = null;
      tab.mdCopy = null;
      tab.frames.reset();
      // On commit read the current loaderId and advance only the matching main document request to the new generation.
      const gen = tab.doc;
      if (contents.debugger.isAttached()) {
        (contents.debugger.sendCommand('Page.getFrameTree') as Promise<Params>).then(tree => {
          const loaderId = tree.frameTree?.frame?.loaderId;
          if (tab.closed || tab.doc !== gen || typeof loaderId !== 'string') return;
          tab.docLoaderId = loaderId;
          confirmDocument(tab);
        }).catch(() => undefined);
      }
      if (tab.picking) endPick(tab);
      // Reapply zoom after navigation because Chromium remembers it per host.
      if (tab.shown) applyLayout(tab);
      // Remove the initial about:blank entry on the first real commit to keep Back disabled in a new tab.
      if (tab.blankPending && (isWebUrl(url) || isFileUrl(url))) {
        tab.blankPending = false;
        try { contents.navigationHistory.clear(); } catch { /* Back stays enabled if clearing fails. */ }
      }
      // Only successful document commits emit did-navigate. Connection refusals emit did-fail-load and did-finish-load. Clear prior failures here for UI, model and page navigation. did-fail-load restores them.
      if (tab.loadFailed) { tab.info.notice = undefined; tab.loadFailed = false; }
      changed(tab);
      sendLogin(tab);
      // Store the committed URL before saving new tabs because changed() delays snapshot() by 100ms. Preserve suspended URLs across non-web commits like about:blank during revival.
      if (!tab.suspended || isWebUrl(url) || isFileUrl(url)) tab.info.url = url;
      saveTabs(tab.info.projectKey);
      // Record history with the current mark or infer the actor now, then clear the mark.
      const mark = tab.navMark ?? markOf(tab);
      tab.navMark = null;
      recordVisit(tab, url, mark);
    });
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      // Prefer the mark consumed at same-document navigation start, otherwise infer now.
      const mark = tab.sameMark ?? markOf(tab);
      tab.sameMark = null;
      recordVisit(tab, url, mark);
    });
    contents.on('page-title-updated', (_event, title) => {
      if (!tab.closed && !disposed) historyStore.title(scopeKey(tab.info.projectKey), tab.info.id, redactPasswordQuery(redactSecretText(tab, title)), redactPasswordQuery(contents.getURL()));
    });
    // browser/page-keys.ts handles picking, reopening closed tabs and page shortcuts.
    // Redirect stray keys on hidden tabs to the main window by restoring focus (browser/human-input.ts).
    contents.on('before-input-event', (event, input) => {
      if (humanInput.strayKey(tab, event, input)) return;
      pageKeys(tab, event, input);
    });
    // Direct mouse and keyboard input starts the user's turn. browser/human-input.ts handles movement and automatic takeover on presses.
    contents.on('input-event', (_event, input) => humanInput.input(tab, input));
    // User controls have the same listener lifetime as the tab's webContents.
    // On main document navigation start, stop finding, reset counts and deny pending site permission prompts exactly once.
    contents.on('did-start-navigation', details => {
      if (!details.isMainFrame) return;
      if (details.isSameDocument) {
        // Consume user marks even for same-document navigation so the next AI navigation cannot inherit them.
        if (isWebUrl(details.url)) {
          tab.sameMark = tab.firstMark ?? freshNextMark(tab);
          tab.firstMark = null;
          tab.nextMark = null;
        }
        return;
      }
      // Determine the actor at web navigation start. A new tab's about:blank load preserves the first visit mark.
      if (isWebUrl(details.url)) {
        tab.navMark = tab.firstMark ?? freshNextMark(tab) ?? markOf(tab);
        tab.firstMark = null;
        tab.nextMark = null;
      }
      // Reset even when idle because the find bar may have unsent input.
      if (tab.finding) stopFinding(tab, true);
      else send('lair:browser-found', { tabId: tab.info.id, gen: 0, active: 0, matches: 0, reset: true });
      permissions.reset(tab.info.id);
    });
    contents.on('found-in-page', (_event, found) => foundInPage(tab, found));
    // Ctrl+wheel reports direction only, so move one step. Pinch zoom remains disabled.
    contents.on('zoom-changed', (_event, direction) => { if (!tab.remoteLease) void setUserZoom(tab, stepZoom(tab.userZoom, direction)); });
    // Page focus activates this window's browser panel. A UI notification deactivates it.
    contents.on('focus', () => { if (!disposed) panelActive = true; });
    // Return keyboard focus from hidden tabs to the main window.
    contents.on('focus', () => humanInput.focus(tab));
    contents.on('context-menu', (_event, params) => { void openPageMenu(tab, params); });
    // Clear failed navigation marks. Skip superseded loads (-3) to preserve the new navigation's mark.
    // Expire unstarted user marks via freshNextMark because did-stop-loading may belong to a previous navigation.
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) { tab.nextMark = null; tab.navMark = null; tab.sameMark = null; }
      if (isMainFrame && code !== -3) {
        // The panel selects an error screen by this code.
        tab.info.loadError = { code, description };
        notice(tab, t('desktopBrowser.notice.loadFailed', { reason: description }), true);
      }
    });
    const guard = (event: Electron.Event<{ url: string; isMainFrame?: boolean }>, kind: 'navigate' | 'redirect') => {
      if (event.isMainFrame === false || navigationAllowed(tab, event.url, kind)) return;
      event.preventDefault();
      recordBlocked(tab, event.url, kind);
      changed(tab);
    };
    contents.on('will-navigate', event => guard(event, 'navigate'));
    contents.on('will-frame-navigate', event => { if (event.isMainFrame) guard(event, 'navigate'); });
    contents.on('will-redirect', event => guard(event, 'redirect'));
    contents.setWindowOpenHandler(details => handlePopup(popupDeps, tab, details.url));
    contents.on('login', (event, _details, auth, callback) => {
      event.preventDefault();
      // Supply credentials only for guest proxy authentication. Cancel all other HTTP authentication.
      const proxy = auth.isProxy && auth.host === '127.0.0.1' ? proxies?.find(auth.port) : undefined;
      if (proxy) { callback(proxy.username, proxy.password); return; }
      callback();
      notice(tab, t('desktopBrowser.notice.httpAuth'));
    });
    contents.on('certificate-error', (event, url, error, _certificate, callback) => onCertificateError(event, url, callback, {
      isLocal: isLocalUrl,
      allowed: origin => tab.allowedCertificates.has(origin),
      askLocal: () => { tab.info.certificate = { url, error }; changed(tab); },
      rejectRemote: () => notice(tab, t('desktopBrowser.notice.certificate', { url: url.slice(0, 200) })),
      log,
    }));
    contents.debugger.on('message', (_event, method, params, sessionId) => onDebuggerMessage(tab, method, params as Params, typeof sessionId === 'string' ? sessionId : ''));
    replaceDialogHandler(tab);
    // Debugger detach prevents CDP replies. Cancel deferred dialogs to avoid freezing the page indefinitely.
    contents.debugger.on('detach', () => {
      releaseSecretCaptureHandles(tab);
      tab.attachRound++;
      tab.pageEnabled = false;
      tab.domains.detached();
      tab.frames.reset();
      chooser.drop(tab);
      if (!cancelStoredDialog(tab)) return;
      tab.info.dialog = undefined;
      changed(tab);
      notice(tab, t('desktopBrowser.notice.dialogCanceled'));
    });
    // On renderer crash discard unusable callbacks without invoking them and clear dialog state.
    contents.on('render-process-gone', () => {
      tab.dialogCallback = null;
      if (tab.info.dialog) { tab.info.dialog = undefined; changed(tab); }
    });
  }

  /** Attach the debugger after the first page loads because earlier commands hang. */
  async function attachDebugger(tab: Tab): Promise<void> {
    const contents = tab.view.webContents;
    const round = ++tab.attachRound;
    tab.pageEnabled = false;
    try {
      contents.debugger.attach('1.3');
      // Enable Runtime, Log and Page on attach for contexts, console error counts, dialogs and document attribution. Enable Network only for agent-controlled tabs.
      for (const domain of ['Runtime', 'Log', 'Page'] as const) tab.domains.hold(domain, 'attach');
      await tab.domains.resync();
      if (tab.attachRound === round && tab.domains.isOn('Page')) tab.pageEnabled = true;
      // Register save prompt detection once on local user tabs. Guest windows do not use the vault.
      if (!guest) await loginCapture.install(tab.info.id);
      await pageWheel.install(tab.info.id);
      const frameTree = await withTimeout(contents.debugger.sendCommand('Page.getFrameTree') as Promise<Params>, 'Page.getFrameTree');
      if (typeof frameTree.frameTree?.frame?.id === 'string') tab.mainFrameId = frameTree.frameTree.frame.id;
    } catch (error) { log(`미리보기 브라우저 디버거 연결 실패 · ${(error as Error)?.message ?? error}`); }
  }

  /** Enable Network only on agent-owned or shared tabs. The single 'agent' reason outlives individual AI requests. */
  const syncAgentNetwork = (tab: Tab): Promise<boolean> => {
    if (agentUses(tab)) return tab.domains.acquire('Network', 'agent');
    // Frame auto-attach ('frames') has the same lifetime. Disable and discard frame sessions when the agent releases the tab.
    tab.frames.release('frames');
    return tab.domains.release('Network', 'agent');
  };

  interface CreateOptions { owner?: string; opener?: string; guard?: Guard; check?: () => void; restoring?: boolean; reopen?: boolean; firstMark?: VisitMark; view?: WebContentsView; focus?: boolean }

  /** During storage switches allow only reopen tabs. Track pending creations so switching can wait. */
  async function createTab(projectKey: string, folder: string, url: string, options: CreateOptions = {}): Promise<Tab> {
    if (switching && !options.reopen) throw new Error(t('desktopBrowser.error.storageSwitching'));
    const making = createTabNow(projectKey, folder, url, options);
    creating.add(making);
    try { return await making; } finally { creating.delete(making); }
  }
  async function createTabNow(projectKey: string, folder: string, url: string, options: CreateOptions): Promise<Tab> {
    const target = url.trim() ? openAddress(url, folder, Boolean(guest)) : '';
    const full = makeRoom(projectKey, Boolean(options.restoring));
    if (full) throw new BrowserInputError(full.kind, { max: full.max });
    const partition = partitionOf(projectKey);
    // For existing popup views, run synchronously through mountView before the first await so Electron keeps the connection. Skip session setup waits.
    if (!options.view) await configureSession(partition);
    const view = options.view ?? newView(partition);
    const tab: Tab = { view, partition, entries: [], seq: 0, requests: new Map(), allowedCertificates: new Set(), timer: null, closed: false,
      errorTotal: 0, doc: 0, readSeq: 0, refs: new Map(), readBase: null, mdCopy: null, restoreGen: 0, guard: options.guard ?? null, shareGen: 0, running: new Set(),
      tail: Promise.resolve(), active: 0, run: null, blocked: 0, lastBlock: null, userTurn: false,
      dispatching: 0, inputRoute: null, typedDoc: null, blankPending: true, cursors: new Map(), shown: false, covered: false, viewVisible: false, parked: false, emulated: false, emuRetry: false, lastSize: null, width: null, lastBounds: null, emuSize: null, picking: false, pickTimer: null, pickBusy: false, remoteLease: null,
      human: null, humanGen: 0, net: [], netById: new Map(), netBytes: 0, netSeq: 0, netCursors: new Map(), mainFrameId: null, docLoaderId: null, dls: new Set(), contexts: new Map(), isoWorld: null, shots: new Map(),
      attachRound: 0, pageEnabled: false, dialogCallback: null, opSeq: 0, glow: null, overlayRound: -1, netEpoch: 0,
      suspended: false, reviving: null, starting: true, calls: 0, capturing: 0, media: false, userZoom: 1, finding: null, humanRight: null, menu: null, agentInputs: 0, nextMark: null, nextMarkAt: 0, navMark: null, firstMark: options.firstMark ?? null, sameMark: null,
      // Always use the current tab.view because revival replaces it.
      domains: createDomainLeases({
        send: method => withTimeout(tab.view.webContents.debugger.sendCommand(method), method),
        // Old suspended views expose undefined webContents.
        attached: () => { const contents = tab.view.webContents as Electron.WebContents | undefined; return Boolean(contents) && !contents!.isDestroyed() && contents!.debugger.isAttached(); },
        round: () => tab.attachRound,
        log,
        // Drop pending request pairs and body lookup baselines when collection stops or restarts.
        changed: domain => { if (domain === 'Network') { tab.netEpoch++; tab.requests.clear(); } },
      }),
      frames: createFrameSessions({
        // Event and cleanup calls use timeouts only, without abort checks. Suspended views expose undefined webContents.
        send: async (method, params, sessionId) => sendOn(tab, method, params, sessionId),
        attached: () => { const contents = tab.view.webContents as Electron.WebContents | undefined; return Boolean(contents) && !contents!.isDestroyed() && contents!.debugger.isAttached(); },
        round: () => tab.attachRound,
        mainFrameId: () => tab.mainFrameId,
        fatal: error => error instanceof AgentAbort || error instanceof DebuggerTimeout,
        dialogCanceled: () => notice(tab, t('desktopBrowser.notice.dialogCanceled')),
        log,
      }),
      info: { id: randomUUID(), projectKey, folder, url: '', title: '', loading: false, canGoBack: false, canGoForward: false, errors: 0, lastUsed: Date.now() } };
    if (options.owner) tab.info.ownerSessionId = options.owner;
    if (options.opener) tab.info.openerTabId = options.opener;
    tabStore.add(tab);
    mountView(tab);
    try {
      if (!options.view || target) await withTimeout(view.webContents.loadURL('about:blank'), RT.labelBlankRead, RENDERER_START_MS);
      await attachDebugger(tab);
      // Finish setting up Network collection before the first command on agent-opened tabs.
      if (!await syncAgentNetwork(tab)) throw new Error(t('desktopBrowser.error.networkUnavailable'));
    } catch (error) {
      removeTab(tab);
      send('lair:browser-tab', { id: tab.info.id, closed: true });
      throw new BrowserInputError('tabCreateFailed', { reason: String((error as Error)?.message ?? error) }, error);
    }
    try { options.check?.(); } catch (error) {
      removeTab(tab);
      send('lair:browser-tab', { id: tab.info.id, closed: true });
      throw error;
    }
    if (target) {
      if (!tab.info.ownerSessionId) rememberRecent(projectKey, target);
      tab.opening = target;
      openTyped(view.webContents, target, options.focus === true);
    }
    tab.starting = false;
    saveTabs(projectKey);
    suspender.request();
    return tab;
  }

  const popupDeps: PopupDeps<Tab, Guard, VisitMark> = {
    isWebUrl, markOf, humanControl, newView, createTab, notice,
    blocked: (tab, url) => { recordBlocked(tab, url, 'popup'); changed(tab); },
    admit: (tab, url) => originAllowed(tab, url) || navigationAllowed(tab, url, 'popup'),
    errorText: error => (localizeBrowserInputError(error) as Error).message,
    announce: created => send('lair:browser-tab', snapshot(created)),
    opened: (sessionId, created, openerTabId, url) => {
      const opener = tabs.get(openerTabId);
      agentEvents.note(sessionId, { kind: 'opened', projectKey: created.info.projectKey, tabId: created.info.id, openerTabId,
        url: redactAgentUrl(opener ? redactSecretText(opener, url) : url) });
    },
  };
  // tab-view.ts manages attachment and detachment. Close any tab here when its view is destroyed, including via window.close.
  const { mountView, dropView, gone: viewGone, rehostView } = createTabView<Tab>({
    host, tabByContents, attachEvents,
    ending: () => disposed || closingWindow || host().isDestroyed(),
    gone: tab => { removeTab(tab); send('lair:browser-tab', { id: tab.info.id, closed: true }); saveTabs(tab.info.projectKey); },
  });
  const openTab = async (projectKey: string, folder: string, url: string, focus = false): Promise<PreviewTab> => snapshot(await createTab(projectKey, folder, url, { focus }));

  function removeTab(tab: Tab, reason: ClosedReason = 'other'): void {
    if (tab.closed) return;
    closedTabs.note(tab.info, reason);
    // Notify the owning or sharing conversation on close. Exclude browser_close ('agent') reported by its result, end-of-request cleanup ('tidy') and app exit (disposed).
    const eventSession = tab.info.ownerSessionId ?? tab.info.sharedSessionId;
    if (eventSession && reason !== 'agent' && reason !== 'tidy' && !disposed && !tab.starting) agentEvents.note(eventSession, { kind: 'closed', projectKey: tab.info.projectKey, tabId: tab.info.id, reason });
    // Stop finding while the view lives and deny each pending site permission once.
    stopFinding(tab, true);
    tab.closed = true;
    forgetSecretDocument(tab, true);
    choice.release(tab);
    tab.readBase = null;
    tab.mdCopy = null;
    tab.frames.reset();
    chooser.drop(tab);
    historyStore.tabClosed(scopeKey(tab.info.projectKey), tab.info.id);
    // Clear pending save candidates and their timers here too.
    loginCapture.drop(tab.info.id);
    pageWheel.drop(tab.info.id);
    autofill.dropPlans(tab.info.id);
    if (codeTabId === tab.info.id) cancelCodeRegistration();
    loginSent.delete(tab.info.id);
    permissions.reset(tab.info.id);
    tab.menu = null;
    tab.humanRight = null;
    tab.dialogCallback = null;
    tab.domains.clear();
    glowOff(tab);
    clearHuman(tab, 'closed');
    clearTakeover(tab, 'closed');
    riskTokens.clear(record => record.tabId === tab.info.id);
    dropThumb(tab.info.id);
    for (const download of [...tab.dls]) { try { download.item.cancel(); } catch { /* Already finished. */ } }
    tab.dls.clear();
    if (tab.timer) { clearTimeout(tab.timer); tab.timer = null; }
    if (tab.pickTimer) { clearInterval(tab.pickTimer); tab.pickTimer = null; }
    if (tab.remoteLease) { clearTimeout(tab.remoteLease); tab.remoteLease = null; }
    tabStore.remove(tab);
    dropView(tab);
    // Stop the suspension timer on last tab close.
    if (tabs.size === 0) suspender.cancel();
  }

  /** When sharing changes or stops, clear the prior conversation's refs and origins and cancel running and queued commands. */
  function unshare(tab: Tab): void {
    void clearFilled(tab);
    tab.shareGen++;
    tab.humanGen++;
    tab.refs.clear();
    tab.readBase = null;
    if (tab.userTurn) { tab.userTurn = false; changed(tab); }
    tab.guard = null;
    clearHuman(tab, 'unshared');
    clearTakeover(tab, 'unshared');
    for (const controller of [...tab.running]) controller.abort('cancelled');
  }
  // browser/takeover.ts handles takeover start and end. Record live attempt keys for the conversation using this tab at takeover start.
  const takeoverDeps: TakeoverDeps<Tab> = {
    agentUses, glowOff, changed, log, nextRead: () => ++readCounter, resetPermissions: id => permissions.reset(id), suspend: () => suspender.request(),
    liveKey: sessionId => { const live = liveAttemptOf(sessionId); return live ? attemptKeyOf(live) : null; },
    human: note => options.humanNote?.(note),
  };
  const clearTakeover = (tab: Tab, why: TakeoverEnd): void => endTakeover(tab, why, takeoverDeps);
  const startTakeover = async (tab: Tab): Promise<void> => {
    await beginTakeover(tab, takeoverDeps);
    if (tab.info.takeover) await clearFilled(tab);
  };
  const humanInput = createHumanInput<Tab>({
    remoteSending: tab => remoteSending(tab), glowOff, agentUses, raiseUserTurn, startTakeover,
    // Ignore input on hidden parked tabs. Check placement because panel tabs remain visible during separate window setup.
    seen: tab => tab.shown && !tab.covered && tab.viewVisible, host: () => screenHostOf(host()),
    takeoverFailed: (tab, error) => {
      log(`자동 넘겨받기 실패 · ${tab.info.id} · ${(error as Error)?.message ?? error}`);
      notice(tab, (localizeBrowserInputError(error) as Error).message);
    },
  });
  // endHandoff in browser/takeover.ts ends the user's turn.
  function clearHuman(tab: Tab, why: 'returned' | 'closed' | 'unshared' | 'ended' | null): void { endHandoff(tab, why, takeoverDeps); }

  /** Merge saved user tabs even if an agent already opened tabs. Preserve the saved list until restoration completes. */
  function restore(projectKey: string, folder: string): Promise<void> {
    const scope = scopeKey(projectKey);
    if (restored.has(scope) || switching) return Promise.resolve();
    let pending = restoring.get(scope);
    if (!pending) {
      pending = (async () => {
        const present = new Set([...tabs.values()].filter(tab => tab.info.projectKey === projectKey && !tab.info.ownerSessionId).map(tab => tab.info.url));
        const saved = record(projectKey);
        for (const [index, url] of restoreOrder(saved)) {
          if (present.has(url)) continue;
          try {
            const opened = await createTab(projectKey, folder, url, { restoring: true });
            // Saved pins and active are indices into tabs. Older files omit them (tab-active.ts).
            tabStore.reopened(projectKey, opened, index, saved);
          } catch (error) {
            log(`미리보기 탭을 되살리지 못했어 · ${(error as Error).message}`);
            unrestored.set(scope, [...(unrestored.get(scope) ?? []), url]);
          }
        }
        restored.add(scope);
        restoring.delete(scope);
        tabStore.restoreDone(projectKey);
        suspender.request();
      })();
      // With nothing to restore, the function finishes synchronously and sets restored. Adding a pending entry then would block suspension readiness forever.
      if (!restored.has(scope)) restoring.set(scope, pending);
    }
    return pending;
  }

  // Suspension and revival preserve the logical tab in tab-store while discarding only its live view.

  // tab-revive.ts handles protection, suspension and revival. Resolve later declarations parking, boardAreas and stopFinding lazily.
  const { block: suspendBlock, suspend: suspendTab, revive } = createTabRevive<Tab>({
    disposed: () => disposed,
    switching: () => switching,
    lastShow: () => lastShow,
    nextReadSeq: () => ++readCounter,
    creating,
    windowMoving,
    parking: { has: tab => parking.has(tab) },
    boardAreas: { has: tab => boardAreas.has(tab) },
    permissions: { reset: tabId => permissions.reset(tabId) },
    suspender: { request: () => suspender.request() },
    windowWaitMs: WINDOW_WAIT_MS,
    pollMs: POLL_MS,
    agentOpMs: AGENT_OP_MS,
    isVisible,
    isWebUrl,
    snapshot,
    stopFinding: (tab, reset) => stopFinding(tab, reset),
    glowOff,
    dropView: tab => {
      forgetSecretDocument(tab);
      choice.release(tab);
      dropView(tab);
    },
    gone: viewGone,
    newView,
    mountView,
    configureSession,
    attachDebugger,
    syncAgentNetwork,
    withTimeout,
    send,
    touch,
    revived(tab) {
      changed(tab);
      // After repeated resizes apply only the final request once revival finishes.
      if (lastShow.tabId === tab.info.id && lastShow.bounds) browser.show(tab.info.id, lastShow.bounds, lastShow.gen);
    },
    notice,
    log,
  });

  /** Minimal view for tab attachments (browser/tab-copy.ts). Read in a webContents isolated world without a debugger. */
  function copyViewOf(tab: Tab): CopyTab {
    return protectCopyView(tab, {
      id: tab.info.id,
      now() {
        const live = !tab.closed && !tab.suspended && !tab.view.webContents.isDestroyed();
        return { closed: tab.closed, suspended: tab.suspended, doc: tab.doc, restoreGen: tab.restoreGen, projectKey: tab.info.projectKey,
          ownerSessionId: tab.info.ownerSessionId, sharedSessionId: tab.info.sharedSessionId,
          url: live ? tab.view.webContents.getURL() : tab.info.url, title: live ? tab.view.webContents.getTitle() : tab.info.title };
      },
      async wake() {
        await revive(tab);
        const contents = tab.view.webContents;
        if (tab.closed || contents.isDestroyed()) throw tabMissingError();
        // Wait for loading to finish, then fall back to the current document on timeout.
        if (contents.isLoading()) {
          await new Promise<void>(done => {
            const end = (): void => { clearTimeout(timer); contents.removeListener('did-stop-loading', end); done(); };
            const timer = setTimeout(end, COPY_READY_MS);
            contents.once('did-stop-loading', end);
          });
        }
      },
      hold() {
        tab.calls++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          tab.calls = Math.max(0, tab.calls - 1);
          if (!tab.closed) { touch(tab); suspender.request(); }
        };
      },
      async run(script) {
        const contents = tab.view.webContents;
        if (tab.closed || tab.suspended || contents.isDestroyed()) throw tabMissingError();
        return await contents.executeJavaScriptInIsolatedWorld(COPY_WORLD, [{ code: script }]);
      },
    });
  }

  // browser/park.ts handles parking and placement. Pass a getter because lastPlaceholder is reassigned.
  const { parking, parkCorner, reparkAll, applyLayout, park, unpark, clearEmulation } = createPark<Tab>({
    host, setViewVisible, glowOff, log,
    lastPlaceholder: () => lastPlaceholder,
    requestSuspend: () => suspender.request(),
  });

  // Element picking

  /** Report user zoom via tab info. Reposition visible tabs immediately and re-emulate parked tabs with the new CSS size. */
  async function setUserZoom(tab: Tab, value: number): Promise<void> {
    if (tab.closed || sameZoom(tab.userZoom, value)) return;
    tab.userZoom = value;
    if (sameZoom(value, 1)) { tab.userZoom = 1; delete tab.info.zoom; } else tab.info.zoom = value;
    glowOff(tab);
    if (tab.shown) applyLayout(tab);
    else if (tab.parked) { tab.parked = false; await park(tab); }
    changed(tab);
  }

  // Page shortcuts, find, page menu, printing and PDF

  // page-basics.ts implements these controls. Only openDevtools needs lazy resolution. Other dependencies are declared above or hoisted.
  const { agentInput, pageShortcut, stopFinding, startFinding, foundInPage, printable, printNow, savePdfOf, openPageMenu, runPageAction, remotePageOf, pageRemote } = createPageBasics<Tab>({
    send,
    notice,
    changed,
    touch,
    setUserZoom,
    agentBusy: findBlocked,
    humanDownloads,
    userMark,
    createTab,
    tabStore: { move: (tab, toIndex) => tabStore.move(tab, toIndex) },
    snapshot,
    host,
    surfaceGen: () => surfaceGen,
    openDevtools: tab => openDevtools(tab),
    isWebUrl,
    safeDownloadName,
    originOf,
  });
  const pageKeys = createPageKeys<Tab>({ pageShortcut, send });

  /** Completion handlers for board area selections by tab. Fall back to the attachment path when absent. */
  const boardAreas = new WeakMap<Tab, (shot: BoardBrowserShot | null, error?: unknown) => void>();
  /** Serialize board captures per tab. */
  const boardQueues = new WeakMap<Tab, Promise<unknown>>();

  function endPick(tab: Tab, quiet = false): void {
    // Treat premature termination of board area selection as cancellation and add nothing.
    const boardDone = boardAreas.get(tab);
    if (boardDone) { boardAreas.delete(tab); boardDone(null); }
    if (!tab.picking) return;
    tab.picking = false;
    if (tab.pickTimer) { clearInterval(tab.pickTimer); tab.pickTimer = null; }
    const contents = tab.view.webContents;
    if (!contents.isDestroyed()) contents.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: 'window.__lairPick && window.__lairPick.stop()' }]).catch(() => undefined);
    unpark(tab);
    if (!quiet) send('lair:browser-pick-end', tab.info.id);
  }

  async function pickImage(tab: Tab, rect: PreviewPick['rect']): Promise<string | undefined> {
    try {
      const image = await cropCss(tab, rect);
      if (image.isEmpty()) return undefined;
      return `data:image/jpeg;base64,${fitImage(image, PICK_IMAGE_SIDE).toJPEG(80).toString('base64')}`;
    } catch { return undefined; }
  }

  /** Most recently used visible tab placed in this window. Throw if none. */
  function visibleTab(): Tab {
    let best: Tab | undefined;
    for (const tab of tabs.values()) {
      if (tab.closed || tab.suspended || tab.view.webContents.isDestroyed() || !tab.shown) continue;
      if (!best || tab.info.lastUsed > best.info.lastUsed) best = tab;
    }
    if (!best) throw new Error(t('desktopBrowser.error.boardNoTab'));
    return best;
  }

  /** If the board just opened the browser panel, wait up to two seconds for tab placement once per user click. */
  async function waitVisibleTab(): Promise<Tab> {
    for (let waited = 0; ; waited += 50) {
      try { return visibleTab(); }
      catch (error) { if (waited >= 2000) throw error; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  /** Serialize board captures per tab and continue after failures. */
  function queueBoardShot(tab: Tab, area?: { x: number; y: number; width: number; height: number }): Promise<BoardBrowserShot> {
    tab.capturing++;
    const run = (boardQueues.get(tab) ?? Promise.resolve()).then(() => boardShot(tab, area));
    // Keep a completion signal without retaining image data. Prevent suspension while captures are queued.
    const settled = run.then(() => undefined, () => undefined);
    boardQueues.set(tab, settled);
    void settled.then(() => { tab.capturing--; suspender.request(); });
    return run;
  }

  /** On release crop the selection and notify the UI. Send completion without image if capture fails. */
  async function finishArea(tab: Tab, area: { x: number; y: number; width: number; height: number }): Promise<void> {
    const boardDone = boardAreas.get(tab);
    if (boardDone) {
      // For boards capture card data via the debugger instead of an attachment data URL. Send only completion to the panel.
      boardAreas.delete(tab);
      let shot: BoardBrowserShot | null = null;
      let failure: unknown;
      try { shot = await queueBoardShot(tab, area); } catch (error) { failure = error; }
      boardDone(tab.picking ? shot : null, failure);
      if (!tab.picking) return;
      send('lair:browser-area', { tabId: tab.info.id });
      endPick(tab);
      return;
    }
    let image: string | undefined;
    try {
      const cropped = await cropCss(tab, area);
      if (!cropped.isEmpty()) {
        const fitted = fitImage(cropped, ATTACH_IMAGE_SIDE);
        const png = fitted.toPNG();
        image = png.length <= AREA_PNG_BYTES ? `data:image/png;base64,${png.toString('base64')}` : `data:image/jpeg;base64,${fitted.toJPEG(90).toString('base64')}`;
      }
    } catch { /* Finish without an image if cropping fails. */ }
    if (!tab.picking) return;
    send('lair:browser-area', { tabId: tab.info.id, ...(image ? { image } : {}) });
    endPick(tab);
  }

  // pick-drain.ts reads the picker queue and choice.ts collects mockup choices. All functions used here are hoisted.
  const { drainPicks } = createPickDrain<Tab>({ send, endPick, finishArea, pickImage });
  const choice = createBrowserChoice<Tab>({ send });

  async function startPick(tab: Tab, script = PICK_SCRIPT): Promise<void> {
    if (tab.picking) return;
    tab.picking = true;
    raiseUserTurn(tab);
    try {
      await park(tab);
      if (!tab.picking) return;
      await tab.view.webContents.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: script }]);
    } catch (error) {
      endPick(tab);
      throw new Error(t('desktopBrowser.error.pickFailed', { reason: String((error as Error)?.message ?? error) }));
    }
    if (tab.picking) tab.pickTimer = setInterval(() => { void drainPicks(tab); }, PICK_POLL_MS);
  }

  // capture.ts implements capture. Dependencies are declared above or hoisted.
  const { grab, grabRemote, grabJpeg, captureTab, coverImage, cropCss, boardShot: tabBoardShot, panelBoardShot: boardShot } = createTabCapture<Tab>({
    revive,
    park,
    unpark,
    withoutGlow,
    withTimeout,
    fitImage,
    cssViewport: (tab): Promise<{ width: number; height: number }> => cssViewport(tab),
    suspender,
    ATTACH_IMAGE_SIDE,
  });

  // Remote browser viewing

  // remote-view.ts implements remote viewing. Dependencies are declared above or hoisted.
  const { remoteCapture, remoteInput, remotePickAt, remoteCrop, cssViewport, downloadFile, remoteViewEnd, remoteSending, holdRemote, remoteShown } = createRemoteView<Tab>({
    find,
    tabs,
    touch,
    revive,
    park,
    unpark,
    clearEmulation,
    grab: grabRemote,
    grabJpeg,
    viewKeyOf,
    attachDebugger,
    glowOff,
    raiseUserTurn,
    startTakeover,
    agentUses,
    snapshot,
    pageRemote,
    suspender: { request: () => suspender.request() },
    withTimeout,
    fitImage,
    cropCss,
    pickImage,
    keySpec,
    redactUrl,
    redactText,
    PICK_COLLECT,
    PICK_WORLD,
    ATTACH_IMAGE_SIDE,
    BrowserInputError,
    DebuggerTimeout,
  });

  // Agent commands

  const attemptKeyOf = (value: { sessionId: string; turnId: string; attemptId: string }): string => `${value.sessionId}|${value.turnId}|${value.attemptId}`;
  const text8k = (value: string): string => Buffer.byteLength(value) <= READ_OUTPUT_BYTES ? value : Buffer.from(value).subarray(0, READ_OUTPUT_BYTES).toString('utf8').replace(/�+$/, '');
  const dialogText = (dialog: NonNullable<PreviewTab['dialog']>, language: BrowserCall['language']): string => engineText(RT.dialogOpen, language)(dialog.type, dialog.message.slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''));

  /** Cancel open dialogs on tabs owned or shared by this conversation. */
  function closeDialog(tab: Tab): void {
    if (!tab.info.dialog || tab.closed) return;
    tab.view.webContents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: false }).catch(() => undefined);
  }
  // null covers all agent and shared tabs for cancelAll. Leave user-only dialogs alone.
  function closeDialogs(sessionId: string | null): void {
    for (const tab of tabs.values()) {
      if (sessionId === null ? !agentUses(tab) : tab.info.ownerSessionId !== sessionId && tab.info.sharedSessionId !== sessionId) continue;
      closeDialog(tab);
    }
  }

  const result = (call: BrowserCall, outcome: BrowserOutcome, body: string, extra: Partial<BrowserResult> = {}): BrowserResult => {
    const tab = extra.tabId ? tabs.get(extra.tabId) : undefined;
    if (tab) {
      body = unknownSecretNodes(tab) ? engineText(RESTORED_SECRET_DOCUMENT, call.language) : redactSecretText(tab, body);
      if (extra.origin) extra.origin = redactSecretText(tab, extra.origin);
    }
    // Include the URL on the backend approval card even for needs-origin responses before tab creation.
    if (extra.url) extra.url = redactAgentUrl(tab ? redactSecretText(tab, extra.url) : extra.url);
    return { kind: 'browser-result', callId: call.callId, outcome, text: text8k(redactAgentText(body)), ...extra };
  };

  const agentDownloads = createAgentDownloads({
    dataDirectory, reserveFile, log, notice, changed, suspender, requestKeyOf, attemptKeyOf, result, DOWNLOAD_MS, DL_DIRECTORY,
    events: agentEvents,
  });

  function pageOf(tab: Tab, ctx?: AgentContext): NonNullable<BrowserResult['page']> {
    const contents = tab.view.webContents as WebContents | undefined;
    const alive = contents !== undefined && !contents.isDestroyed();
    const mask = (value: string): string => redactAgentUrl(redactSecretText(tab, value));
    return { url: mask(alive ? contents.getURL() : tab.info.url), title: redactAgentTitle(mask(alive ? contents.getTitle() : tab.info.title)),
      newErrors: Math.max(0, tab.errorTotal - (ctx?.run?.startErrors ?? tab.errorTotal)) };
  }

  const makeContext = (attempt: Attempt, call: BrowserCall): AgentContext => createAgentContext<Tab, StepNote>(attempt, call.language, call.remote === true, {}, changed);

  /** Reply without executing during takeover. This applies across requests until the user returns the tab. */
  const takeoverActiveResult = (call: BrowserCall, tab: Tab): BrowserResult =>
    result(call, 'user', engineText(RT.takeoverActive, call.language), { tabId: tab.info.id, takeover: 'active' });
  /** Reason this conversation cannot use the tab now, or null if available (browser/closed-tabs.ts). */
  const tabDenied = (call: BrowserCall, tab: Tab): string | null => tabDeniedIn({ closed: closedTabs, callAllows, isWebUrl, fileInside: (url, folder) => !guest && fileInside(url, folder) !== null }, call, tab);

  const downloadWait = (action: BrowserAction): number => {
    const value = action.op === 'downloads' && typeof action.wait === 'number' && Number.isFinite(action.wait) ? Math.round(action.wait) : 0;
    return Math.min(15, Math.max(0, value));
  };
  const waitSeconds = (action: BrowserAction): number => {
    const value = action.op === 'wait' && typeof action.seconds === 'number' && Number.isFinite(action.seconds) ? Math.round(action.seconds) : 5;
    return Math.min(15, Math.max(1, value));
  };

  // Action steps with labels, images and coordinates

  /** Track successful handoff-start tabs per request. Suppress step images for the rest of the request after any user turn. */
  const humanTurns = new Set<string>();
  const humanKeyOf = (call: { sessionId: string; turnId: string }, tabId: string): string => `${requestKeyOf(call)}|${tabId}`;
  const emptyDocument = (url: string): boolean => url === '' || url === 'about:blank' || url === 'about:srcdoc';
  /** True only if the top document and every descendant frame are local or blank. */
  function framesLocal(tab: Tab): boolean {
    try {
      const contents = tab.view.webContents;
      if (!isLocalUrl(contents.getURL())) return false;
      return contents.mainFrame.framesInSubtree.every(frame => emptyDocument(frame.url) || isLocalUrl(frame.url));
    } catch { return false; }
  }
  const frameUrls = (tab: Tab): string => {
    try { return tab.view.webContents.mainFrame.framesInSubtree.map(frame => frame.url).join('\n'); } catch { return '?'; }
  };
  /** Compare document generation, URL, frame URLs, sharing generation, user turn, interaction and turn history around capture. */
  const stepSnap = (call: BrowserCall, tab: Tab): string => {
    try { return `${tab.doc}|${tab.view.webContents.getURL()}|${frameUrls(tab)}|${tab.shareGen}|${tab.human ? 1 : 0}|${tab.userTurn || tab.picking ? 1 : 0}|${humanTurns.has(humanKeyOf(call, tab.info.id)) ? 1 : 0}`; } catch { return 'gone'; }
  };
  /** Common checks for automatic images and capture reuse. Return the blocking reason or null. */
  function captureBlock(call: BrowserCall, tab: Tab): BrowserStepNoImage | null {
    try {
      if (tab.closed || tab.view.webContents.isDestroyed()) return 'closed';
      if (tab.info.ownerSessionId !== call.sessionId) return 'user-tab';
      if (tab.human || humanTurns.has(humanKeyOf(call, tab.info.id))) return 'human';
      if (tab.info.dialog) return 'dialog';
      if (tab.userTurn || tab.picking) return 'changed';
      if (!framesLocal(tab)) return 'external';
      return null;
    } catch { return 'failed'; }
  }
  const ratio = (value: number, size: number): number => Math.min(1, Math.max(0, Math.round(value / Math.max(1, size) * 10000) / 10000));

  /** Element label data or undefined on read failure. Mark secret fields as secret without exposing the name. */
  async function labelOf(tab: Tab, ctx: AgentContext, backendNodeId: number): Promise<StepName | undefined> {
    try {
      const partial = await withAccessibility(tab, () => cdp(tab, ctx, 'Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false }));
      const node = ((partial.nodes ?? []) as Params[])[0];
      const role = String(node?.role?.value ?? '');
      const text = redactSecretText(tab, String(node?.name?.value ?? ''));
      const state = await callOnRef(tab, ctx, backendNodeId, SECRET_NODE_SCRIPT);
      if (!state) return undefined;
      if (state.secret === true || STEP_SECRET_NAME.test(text)) return { secret: true, role, text: '' };
      return { secret: false, role, text };
    } catch (error) { rethrowAbort(error); return undefined; }
  }
  /** Skip the label on lookup failure or timeout. */
  const NAME_MS = 300;
  /** Allow 300ms for element labels. Discard late results and propagate aborts. */
  async function nameWithin(tab: Tab, ctx: AgentContext, backendNodeId: number | undefined): Promise<StepName | undefined> {
    if (backendNodeId === undefined) return undefined;
    try {
      const got = await within(labelOf(tab, ctx, backendNodeId), NAME_MS, () => ctx.controller.signal.aborted || tab.closed);
      return got?.value;
    } catch (error) { rethrowAbort(error); return undefined; }
  }
  /** Before input synchronously record sent CSS coordinates, URL and document without reading names or viewport. */
  function notePoint(tab: Tab, ctx: AgentContext, point: StepPoint): void {
    ctx.note.point = point; ctx.note.url = tab.view.webContents.getURL(); ctx.note.doc = tab.doc;
  }

  // Local highlights via CDP Overlay leave the page DOM untouched.

  const GLOW_FILL = { r: 59, g: 130, b: 246, a: 0.22 };
  const GLOW_LINE = { r: 59, g: 130, b: 246, a: 0.9 };
  /** Once Overlay is known to be unavailable, skip future attempts. */
  let glowBroken = false;
  let glowReported = false;

  /**
   * Derive a rounded widthxheight@scrollX,scrollY key from CDP layout metrics to prevent page spoofing. Return undefined on failure.
   * agentOp and remote capture responses share this function.
   */
  async function viewKeyOf(tab: Tab): Promise<string | undefined> {
    try {
      const contents = tab.view.webContents;
      if (tab.closed || contents.isDestroyed() || !contents.debugger.isAttached()) return undefined;
      const got = await within(contents.debugger.sendCommand('Page.getLayoutMetrics', {}) as Promise<Params>, 500, () => tab.closed);
      const layout = got?.value.cssLayoutViewport;
      const visual = got?.value.cssVisualViewport ?? layout;
      const values = [visual?.clientWidth, visual?.clientHeight, layout?.pageX, layout?.pageY];
      if (!values.every(value => typeof value === 'number' && Number.isFinite(value))) return undefined;
      const [w, h, x, y] = (values as number[]).map(value => Math.round(value));
      return `${w}x${h}@${x},${y}`;
    } catch { return undefined; }
  }

  async function glowHide(tab: Tab): Promise<void> {
    try {
      const contents = tab.view.webContents;
      if (contents.isDestroyed() || !contents.debugger.isAttached() || tab.overlayRound !== tab.attachRound) return;
      await contents.debugger.sendCommand('Overlay.hideHighlight');
    } catch { /* Ignore hide failures. */ }
  }
  /** Cancel the highlight timer and hide without waiting. */
  function glowOff(tab: Tab): void {
    const glow = tab.glow;
    if (!glow) return;
    clearTimeout(glow.timer);
    tab.glow = null;
    void glowHide(tab);
  }
  /** Send a highlight command. Enable DOM and Overlay once per debugger round. Log only the first failure and otherwise fail silently. */
  async function glowSend(tab: Tab, glow: Glow): Promise<void> {
    let phase = 'enable';
    try {
      const contents = tab.view.webContents;
      if (tab.closed || contents.isDestroyed() || !contents.debugger.isAttached()) return;
      if (tab.overlayRound !== tab.attachRound) {
        const round = tab.attachRound;
        await contents.debugger.sendCommand('DOM.enable');
        await contents.debugger.sendCommand('Overlay.enable');
        tab.overlayRound = round;
      }
      // Skip if hidden or capture started while waiting. Restore for the remaining duration after capture.
      if (tab.glow !== glow || glow.paused > 0 || contents.isDestroyed()) return;
      phase = glow.method;
      await contents.debugger.sendCommand(glow.method, glow.params);
    } catch (error) {
      // Missing nodes commonly break node highlights. Disable only on activation or rectangle highlight failure for this app run.
      if (phase === 'enable' || glow.method === 'Overlay.highlightRect') glowBroken = true;
      if (!glowReported) { glowReported = true; log(`미리보기 탭 강조 실패(${phase}) · ${(error as Error)?.message ?? error}`); }
    }
  }
  function glowOn(tab: Tab, method: Glow['method'], params: Record<string, unknown>): void {
    if (glowBroken || tab.closed) return;
    glowOff(tab);
    const glow: Glow = { method, params, at: Date.now(), doc: tab.doc, paused: 0, timer: setTimeout(() => glowOff(tab), GLOW_MS) };
    tab.glow = glow;
    void glowSend(tab, glow);
  }
  const glowNode = (tab: Tab, backendNodeId: number): void => glowOn(tab, 'Overlay.highlightNode', { backendNodeId, highlightConfig: { contentColor: GLOW_FILL, borderColor: GLOW_LINE } });
  const glowRect = (tab: Tab, point: StepPoint): void => glowOn(tab, 'Overlay.highlightRect', {
    x: Math.round(point.x - GLOW_BOX / 2), y: Math.round(point.y - GLOW_BOX / 2), width: GLOW_BOX, height: GLOW_BOX, color: GLOW_FILL, outlineColor: GLOW_LINE });
  /**
   * Hide during capture. Restore the same highlight for the remainder of 800ms only if the document and viewport are unchanged.
   * Document changes, resize and user input already clear state via glowOff, preventing restoration.
   */
  async function withoutGlow<T>(tab: Tab, work: () => Promise<T>): Promise<T> {
    const glow = tab.glow;
    if (!glow) return await work();
    glow.paused++;
    const keyBefore = await viewKeyOf(tab);
    await glowHide(tab);
    try { return await work(); } finally {
      glow.paused--;
      if (tab.glow === glow && glow.paused === 0 && !tab.closed && tab.doc === glow.doc && Date.now() - glow.at < GLOW_MS) {
        void viewKeyOf(tab).then(keyAfter => {
          if (tab.glow === glow && glow.paused === 0 && keyBefore !== undefined && keyBefore === keyAfter) void glowSend(tab, glow);
        });
      }
    }
  }

  /** Measure the viewport within 300ms after input. Omit coordinates on failure and retain the pre-input document to detect navigation. */
  async function noteView(tab: Tab, ctx: AgentContext): Promise<void> {
    try {
      const got = await within(measureView(tab, ctx), NAME_MS, () => ctx.controller.signal.aborted || tab.closed);
      const view = got?.value;
      if (view) ctx.note.view = { ...view, doc: ctx.note.doc ?? view.doc };
    } catch (error) { rethrowAbort(error); }
  }

  /** Wait up to ms for work. Return null immediately on timeout or stop() and discard late values. */
  function within<T>(work: Promise<T>, ms: number, stop: () => boolean): Promise<{ value: T } | null> {
    work.catch(() => undefined);
    return new Promise(resolve => {
      let settled = false;
      const end = (value: { value: T } | null): void => { if (settled) return; settled = true; clearTimeout(timer); clearInterval(poll); resolve(value); };
      const timer = setTimeout(() => end(null), ms);
      const poll = setInterval(() => { if (stop()) end(null); }, 50);
      work.then(value => end({ value }), () => end(null));
    });
  }

  /** Record steps for acted calls, successful opens and screenshots returning images. Exclude user turn actions. */
  function wantsStep(call: BrowserCall, value: BrowserResult): boolean {
    const op = call.action.op;
    if (op === 'handoff-start' || op === 'handoff-end') return false;
    return value.acted === true || (op === 'open' && (value.outcome === 'done' || value.outcome === 'navigated')) || (op === 'screenshot' && value.image !== undefined);
  }
  /** Attach only a label on timeout, cancellation or error. */
  const labelOnly = (call: BrowserCall, ctx: AgentContext, value: BrowserResult): BrowserResult => {
    if (!wantsStep(call, value)) return value;
    try { return { ...value, step: { label: stepLabel(call, ctx, value), noImage: 'failed' } }; } catch { return value; }
  };

  /**
   * Build the step label, coordinates and image after finalizing the result. The caller cleared the action timeout. Allow 1.5 seconds separately for the image.
   * Image failure or abandonment only sets a noImage reason. Preserve the result and never throw.
   */
  async function stepped(call: BrowserCall, ctx: AgentContext, value: BrowserResult, attempt: Attempt, gen: number): Promise<BrowserResult> {
    let step: BrowserStepReport;
    try { step = { label: stepLabel(call, ctx, value) }; } catch { return value; }
    try {
      const op = call.action.op;
      const tab = ctx.tab;
      const alive = !!tab && !tab.closed && !tab.view.webContents.isDestroyed();
      let reason: BrowserStepNoImage | null = null;
      if (op !== 'screenshot' && call.stepImage !== true) reason = 'limit';
      else if (!tab || !alive) reason = 'closed';
      else if (tab.info.ownerSessionId !== call.sessionId) reason = 'user-tab';
      else if (tab.human || humanTurns.has(humanKeyOf(call, tab.info.id))) reason = 'human';
      else if (tab.info.dialog) reason = 'dialog';
      else if (!framesLocal(tab)) reason = 'external';
      const aborted = (): boolean => ctx.controller.signal.aborted || attempt.aborted || cancelledCalls.has(call.callId);
      if (reason === null && aborted()) reason = 'failed';
      if (reason) step.noImage = reason;
      if (op === 'screenshot' && reason === null) {
        // Reuse a model screenshot only when shoot verified the state before and after grab.
        if (ctx.captureOk === true && tab && tab.shareGen === gen && captureBlock(call, tab) === null) step.useCapture = true;
        else step.noImage = 'changed';
      }
      if (!tab || !alive || tab.human) return { ...value, step };

      // Send normalized coordinates only if the document, URL and viewport still match after the action.
      const note = ctx.note;
      if (note.point && note.view) {
        const view = note.view;
        const dialog = tab.info.dialog !== undefined;
        const measured = await within(dialog ? Promise.resolve(null) : measureView(tab, ctx), 500, () => aborted() || tab.closed);
        const now = measured?.value ?? null;
        const same = tab.doc === view.doc && tab.view.webContents.getURL() === note.url
          && (dialog || (now !== null && sameView(view, now)));
        if (measured && same) {
          step.point = { x: ratio(note.point.x, view.viewW), y: ratio(note.point.y, view.viewH) };
          if (note.to) step.to = { x: ratio(note.to.x, view.viewW), y: ratio(note.to.y, view.viewH) };
          // Capture the document generation and viewport key for agentOp at the same decision point as the coordinates. Omit the key if the document changes during measurement.
          const docAt = tab.doc;
          const viewKey = await viewKeyOf(tab);
          note.key = { doc: docAt, ...(viewKey !== undefined && tab.doc === docAt ? { viewKey } : {}) };
        } else {
          if (measured) step.moved = true;
          glowOff(tab);
        }
      }
      if (reason !== null || op === 'screenshot') return { ...value, step };

      // Compare document, URL, sharing, user turn, interaction and cancellation before and after capture.
      const contents = tab.view.webContents;
      const snap = (): string => stepSnap(call, tab);
      if (tab.userTurn || tab.picking || (op !== 'open' && tab.shareGen !== gen)) { step.noImage = 'changed'; return { ...value, step }; }
      const before = snap();
      const encode = async (): Promise<{ data: string; width: number; height: number } | null> => {
        // Open starts without a tab, so execute skipped parking. Park hidden tabs to avoid blank capturePage images. park retries failed size emulation.
        await park(tab);
        const captured = await grab(tab);
        if (captured.isEmpty()) return null;
        let current = fitImage(captured, STEP_IMAGE_SIDE);
        let jpeg = current.toJPEG(60);
        if (jpeg.length > STEP_IMAGE_BYTES) jpeg = current.toJPEG(40);
        for (let round = 0; round < 4 && jpeg.length > STEP_IMAGE_BYTES; round++) {
          const size = current.getSize();
          current = current.resize({ width: Math.max(1, Math.round(size.width * 0.75)), height: Math.max(1, Math.round(size.height * 0.75)), quality: 'good' });
          jpeg = current.toJPEG(40);
        }
        if (jpeg.length > STEP_IMAGE_BYTES) return null;
        const size = current.getSize();
        return { data: jpeg.toString('base64'), width: size.width, height: size.height };
      };
      const shot = await within(encode(), STEP_IMAGE_MS, () => aborted() || tab.closed || tab.info.dialog !== undefined);
      if (tab.info.dialog) step.noImage = 'dialog';
      else if (!shot || !shot.value || aborted() || tab.closed) step.noImage = 'failed';
      else if (snap() !== before || tab.info.dialog) step.noImage = 'changed';
      else if (!framesLocal(tab)) step.noImage = 'external';
      else step.image = shot.value;
    } catch {
      step.noImage = step.noImage ?? 'failed';
      delete step.image;
    }
    return { ...value, step };
  }

  /** Report page changes and screen checks via agentOp. Exclude user turns, close, wait and downloads. */
  const AGENT_OP_OPS = new Set(['click', 'type', 'press', 'hover', 'scroll', 'fill', 'drag', 'upload', 'dialog', 'resize', 'navigate', 'evaluate', 'open', 'read', 'screenshot', 'console', 'network']);
  /**
   * After finalizing a call report the executed action in the tab update. Use only points and to accepted by stepped's same check for the step.
   * Reuse doc and viewKey from ctx.note.key at that decision without rechecking. Return the original result.
   */
  function recordAgentOp(call: BrowserCall, ctx: AgentContext, value: BrowserResult, force?: 'failed'): BrowserResult {
    const tab = ctx.tab;
    // Actions awaiting approval have not run. Skip logging and advancing the tab sequence.
    if (!tab || tab.closed || !AGENT_OP_OPS.has(call.action.op) || value.outcome === 'needs-approval') return value;
    try {
      // Count dispatched actions (acted) as successful even with dialogs or blocked external navigation. Only pre-dispatch blocks are refusals.
      const outcome: 'done' | 'failed' | 'refused' = force ?? (value.outcome === 'done' || value.outcome === 'navigated' ? 'done'
        : value.outcome === 'timeout' || value.outcome === 'cancelled' ? 'failed'
        : (value.outcome === 'dialog' || value.outcome === 'blocked') && value.acted === true ? 'done' : 'refused');
      const step = value.step;
      const key = attemptKeyOf(call);
      if (tab.stepKey !== key) { tab.stepKey = key; tab.stepCount = 0; }
      tab.stepCount = (tab.stepCount ?? 0) + 1;
      const entry: NonNullable<PreviewTab['agentOp']> = { sessionId: call.sessionId, op: call.action.op, label: (step?.label ?? stepLabel(call, ctx, value)).slice(0, STEP_LABEL_MAX).replace(/[\uD800-\uDBFF]$/, ''), outcome, seq: ++tab.opSeq, at: Date.now(), step: tab.stepCount };
      if (step?.moved) entry.moved = true;
      else if (outcome === 'done' && step?.point) {
        entry.point = { ...step.point };
        if (step.to) entry.to = { ...step.to };
        const key = ctx.note.key;
        if (key) { entry.doc = key.doc; if (key.viewKey !== undefined) entry.viewKey = key.viewKey; }
      }
      tab.info.agentOp = entry;
      changed(tab);
    } catch { /* Preserve the action result if notification fails. */ }
    return value;
  }

  /** Queue commands per tab with cancellation, activity status and a 15-second timeout (seconds + 2 for wait). */
  async function execute(call: BrowserCall, tab: Tab | null, work: (ctx: AgentContext) => Promise<BrowserResult>): Promise<BrowserResult> {
    const attempt = getAttempt(attemptKeyOf(call));
    const ctx = makeContext(attempt, call);
    let release: () => void = () => undefined;
    let timer: NodeJS.Timeout | null = null;
    let nowTab: Tab | null = null;
    let nowEntry: NonNullable<PreviewTab['agentNow']> | null = null;
    const gen = tab?.shareGen ?? 0;
    const limit = call.action.op === 'wait' ? (waitSeconds(call.action) + 2) * 1000
      : call.action.op === 'evaluate' ? EVAL_OP_MS
        : call.action.op === 'downloads' ? (downloadWait(call.action) + 5) * 1000 : AGENT_OP_MS;
    const annotate = (value: BrowserResult): Promise<BrowserResult> => annotateResult({
      ctx, call, limit, pollMs: POLL_MS,
      tabOf: id => tabs.get(id),
      allTabs: () => tabs.values(),
      remoteShown, isVisible,
      anyRunning: ids => agentDownloads.anyRunning(ids),
      drainEvents: (sessionId, projectKey, language, maxBytes) => agentEvents.drain(sessionId, projectKey, language, maxBytes),
      viewportNotice, shownText, text8k,
      evalIso: (shown, expression) => evalIso(shown, ctx, expression),
      setAccess: (shown, access) => {
        if (shown.info.pageAccess === access) return;
        shown.info.pageAccess = access;
        changed(shown);
      },
    }, value);
    callControllers.set(call.callId, ctx.controller);
    tab?.running.add(ctx.controller);
    try {
      if (tab) {
        const previous = tab.tail;
        const mine = new Promise<void>(done => { release = done; });
        tab.tail = previous.then(() => mine);
        await Promise.race([previous, ctx.abortion]);
        // Skip calls withdrawn before dequeue, including handoff-start withdrawn on backend timeout.
        if (ctx.controller.signal.aborted || cancelledCalls.has(call.callId)) return result(call, 'cancelled', engineText(RT.cancelledCommand, ctx.language));
        if (tab.closed) return result(call, 'refused', engineText(RT.tabClosedList, ctx.language));
        // Recheck sharing and possible navigation to unauthorized external URLs immediately before execution.
        if (tab.shareGen !== gen) return result(call, 'cancelled', engineText(RT.shareChanged, ctx.language));
        // If the user took over while queued, return the takeover response without executing.
        if (tab.info.takeover && takeoverBlocks(call.action.op)) return takeoverActiveResult(call, tab);
        const denied = tabDenied(call, tab);
        if (denied) return result(call, 'refused', denied, { tabId: tab.info.id });
        if (tab.human) return result(call, 'refused', engineText(RT.humanWaiting, ctx.language), { tabId: tab.info.id });
        tab.guard = { sessionId: call.sessionId, key: attemptKeyOf(call), origins: callOrigins(call), autoApproveOrigins: call.riskModes?.autoApproveOrigins };
      }
      ctx.check();
      timer = setTimeout(() => ctx.controller.abort('timeout'), limit);
      ctx.armedAt = Date.now();
      // Show the running action without entered text because agentOp supplies its name only after completion.
      // Set this on attachment to include tabs created mid-action by operations like open.
      const attachTab = ctx.attach.bind(ctx);
      ctx.attach = (target: Tab) => {
        // Remember the last tab used by this attempt for retention as the result at turn end.
        lastTabs.note(attemptKeyOf(call), target.info.id);
        if (!nowEntry && !target.closed && AGENT_OP_OPS.has(call.action.op)) {
          const key = attemptKeyOf(call);
          const done = target.stepKey === key ? target.stepCount ?? 0 : 0;
          nowTab = target;
          nowEntry = { sessionId: call.sessionId, op: call.action.op, at: Date.now(), step: done + 1 };
          target.info.agentNow = nowEntry;
        }
        attachTab(target);
      };
      if (tab) { ctx.attach(tab); if (call.action.op !== 'handoff-start') await Promise.race([park(tab), ctx.abortion]); }
      const finished = await Promise.race([work(ctx), ctx.abortion]);
      const done = await annotate(finished);
      if (!wantsStep(call, done)) return recordAgentOp(call, ctx, done);
      // With the result final, replace the action timeout with a separate image limit. Release the tab queue after capture in finally.
      if (timer) { clearTimeout(timer); timer = null; }
      const withStep = await stepped(call, ctx, done, attempt, gen);
      return recordAgentOp(call, ctx, withStep);
    } catch (error) {
      const extra: Partial<BrowserResult> = {};
      if (ctx.tab && !ctx.tab.closed) { extra.tabId = ctx.tab.info.id; extra.page = pageOf(ctx.tab, ctx); }
      if (ctx.acted) extra.acted = true;
      if (error instanceof AgentAbort) {
        if (error.why === 'handed') return recordAgentOp(call, ctx, labelOnly(call, ctx, result(call, 'cancelled', engineText(RT.handedOver, ctx.language), extra)));
        // User takeover interrupted this action. Leave dispatched input intact and never resend it.
        if (error.why === 'user') return recordAgentOp(call, ctx, labelOnly(call, ctx, result(call, 'user', engineText(RT.takeoverActive, ctx.language), { ...(tab ? { tabId: tab.info.id } : {}), ...extra, takeover: 'active' })));
        return recordAgentOp(call, ctx, labelOnly(call, ctx, await annotate(error.why === 'timeout'
          ? result(call, 'timeout', engineText(RT.limitTimeout, ctx.language)(limit / 1000), extra)
          : result(call, 'cancelled', engineText(RT.cancelledCommand, ctx.language), extra))));
      }
      // Record thrown errors as failures while keeping the result outcome refused.
      const detail = describeError(error, ctx.language);
      const reason = error instanceof WireError && error.code === SECRET_CAPTURE_UNAVAILABLE ? `${error.code}: ${detail}` : detail;
      return recordAgentOp(call, ctx, labelOnly(call, ctx, await annotate(result(call, 'refused', engineText(RT.actionFailed, ctx.language)(reason), extra))), 'failed');
    } finally {
      if (timer) clearTimeout(timer);
      // Hold the tab queue until cleanup (stop commands and mouse release) completes or fails.
      if (ctx.holds.length) await Promise.allSettled(ctx.holds);
      attempt.controllers.delete(ctx.controller);
      if (callControllers.get(call.callId) === ctx.controller) callControllers.delete(call.callId);
      tab?.running.delete(ctx.controller);
      // Clear only this call's own value because the next call may already have set one.
      // Type narrowing cannot see assignments to nowTab and nowEntry inside ctx.attach.
      const marked = nowTab as Tab | null;
      if (marked && nowEntry && marked.info.agentNow === nowEntry) {
        marked.info.agentNow = undefined;
        if (!marked.closed && marked !== ctx.tab) changed(marked);
      }
      if (ctx.tab) {
        ctx.tab.active = Math.max(0, ctx.tab.active - 1);
        if (ctx.tab.active === 0) ctx.tab.run = null;
        if (attempt.aborted) unpark(ctx.tab);
        touch(ctx.tab);
        changed(ctx.tab);
        suspender.request();
      }
      release();
    }
  }

  const cdp = (tab: Tab, ctx: AgentContext, method: string, params?: Params): Promise<Params> => {
    ctx.check();
    return withTimeout(tab.view.webContents.debugger.sendCommand(method, params) as Promise<Params>, method);
  };
  /** Time out a single debugger command. Pass the session argument only for child session commands. */
  const sendOn = (tab: Tab, method: string, params?: Params, sessionId?: string): Promise<Params> =>
    withTimeout((sessionId ? tab.view.webContents.debugger.sendCommand(method, params, sessionId) : tab.view.webContents.debugger.sendCommand(method, params)) as Promise<Params>, method);
  const clearFilled = (tab: Tab, attempt?: string): Promise<void> =>
    clearAttemptSecrets(tab, async (method, params) => sendOn(tab, method, params), attempt);
  /** Frame commands include a session argument and use per-call abort checks and timeouts like cdp. */
  const frameSend = (tab: Tab, ctx: AgentContext): FrameSend => (method, params, sessionId) => {
    ctx.check();
    return sendOn(tab, method, params, sessionId);
  };
  /** Propagate aborts and timeouts. */
  const isFatal = (error: unknown): boolean => error instanceof AgentAbort || error instanceof DebuggerTimeout;
  /** Enable Accessibility per read with independent reasons until the last overlapping read finishes. backendNodeId refs survive toggles. */
  let axReads = 0;
  async function withAccessibility<T>(tab: Tab, work: () => Promise<T>): Promise<T> {
    const reason = `read:${++axReads}`;
    await tab.domains.acquire('Accessibility', reason);
    try { return await work(); } finally { void tab.domains.release('Accessibility', reason); }
  }
  /** Keep app input marked briefly after completion to distinguish it from user input. */
  async function input(tab: Tab, ctx: AgentContext, method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent' | 'Input.insertText', params: Params): Promise<void> {
    beginAgentInput(tab);
    tab.agentInputs++;
    agentInput(tab); // Agent input invalidates user right-click evidence, remote presses and menus.
    try {
      if (method === 'Input.dispatchMouseEvent') while (tab.shooting) await tab.shooting;
      // A press that opens a dialog waits for dismissal before replying. Treat dialog appearance as input completion.
      let answered = false;
      // Route cross-process frame input to the frame session in frame coordinates (InputRoute).
      const route = tab.inputRoute;
      const routed = route && typeof params.x === 'number' && typeof params.y === 'number'
        ? { ...params, x: (params.x - route.ax) / route.bx, y: (params.y - route.ay) / route.by } : params;
      const sent = (route ? frameSend(tab, ctx)(method, routed, route.sessionId) : cdp(tab, ctx, method, params)).finally(() => { answered = true; });
      sent.catch(() => undefined);
      const dialogShown = (async () => { while (!answered && !tab.info.dialog) await ctx.sleep(50); })();
      dialogShown.catch(() => undefined);
      await Promise.race([sent, dialogShown]);
    } finally { setTimeout(() => endAgentInput(tab), INPUT_GRACE_MS); }
  }
  const isTimeoutError = (error: unknown): boolean => error instanceof DebuggerTimeout;

  /** Wait 300ms after dispatch and up to 5 seconds total if loading. Stop immediately for dialogs and return true if over 5 seconds. */
  async function settle(tab: Tab, ctx: AgentContext): Promise<boolean> {
    const started = Date.now();
    for (;;) {
      await ctx.sleep(POLL_MS);
      if (tab.info.dialog) return false;
      // Stop waiting if the page closes itself, such as after saving. Destroyed views expose undefined webContents.
      const contents = tab.view.webContents as WebContents | undefined;
      if (tab.closed || !contents || contents.isDestroyed()) return false;
      const elapsed = Date.now() - started;
      if (elapsed >= SETTLE_MIN_MS && !contents.isLoading()) return false;
      if (elapsed >= SETTLE_MAX_MS) return true;
    }
  }

  /** Report a brief factual result in Korean, prioritizing dialog, timeout, blocked navigation, URL change unless loading failed, then completion. */
  function finish(call: BrowserCall, tab: Tab, ctx: AgentContext, options: FinishOptions): BrowserResult {
    const page = pageOf(tab, ctx);
    const dialog = tab.info.dialog;
    const blockedCount = Math.max(0, tab.blocked - (ctx.run?.startBlocked ?? tab.blocked));
    const live = tab.view.webContents as WebContents | undefined;
    const moved = options.alwaysNavigated === true || (live && !live.isDestroyed() ? live.getURL() : tab.info.url) !== options.startUrl;
    const url = page.url;
    // Never report successful navigation on URL change while a main document load failure remains.
    const failedNow = !dialog && !options.timedOut && tab.loadFailed && !!tab.info.notice;
    let outcome: BrowserOutcome;
    let body: string;
    if (dialog) { outcome = 'dialog'; body = dialogText(dialog, ctx.language); }
    else if (options.timedOut) { outcome = 'timeout'; body = engineText(RT.unconfirmedRetry, ctx.language); }
    else if (blockedCount > 0) { outcome = 'blocked'; body = moved && !failedNow ? `${options.navigated} · ${url}` : options.done; }
    else if (moved && !failedNow) { outcome = 'navigated'; body = `${options.navigated} · ${url}${page.title ? ` · ${page.title}` : ''}`; }
    else { outcome = 'done'; body = failedNow && url ? `${options.done} · ${url}` : options.done; }
    // Omit outstanding failures on timeout because loading status alone cannot link them to this navigation's commit.
    if (failedNow) body += ` · ${tab.info.notice}`;
    // Report success and closure if the page closed itself after the action.
    if (tab.closed || !live || live.isDestroyed()) { outcome = 'done'; body = `${options.done} · ${engineText(RT.tabClosedList, ctx.language)}`; }
    if (blockedCount > 0) {
      const urls = ctx.run?.blockedUrls ?? [];
      body += engineText(RT.outsideBlocked, ctx.language)(urls[0] ?? '');
    }
    return result(call, outcome, body, { tabId: tab.info.id, page, ...(options.opened ? {} : { acted: true }), ...(blockedCount > 0 ? { blocked: blockedCount } : {}) });
  }

  const pageResult = (call: BrowserCall, tab: Tab, ctx: AgentContext, outcome: BrowserOutcome, body: string): BrowserResult =>
    result(call, outcome, body, { tabId: tab.info.id, page: pageOf(tab, ctx), ...(ctx.acted ? { acted: true } : {}) });

  /** URL and title header shared by tree, diff and Markdown reads. */
  const readHeadOf = (tab: Tab, language: BrowserCall['language']): string => readHeadText(pageOf(tab), language); // pageOf redacts once.

  /** Accessibility tree and diff reads are implemented in browser/read-tree.ts. */
  const readTreeLines = createTreeReader<Tab, AgentContext>({
    nextRead: () => ++readCounter, cdp, frameSend, withAccessibility, isFatal, framePasses, readHeadOf, staleFrames, sendQuiet: sendOn,
    refEntry: (tab, ref) => refEntry(tab, ref),
    pageResult,
  });

  /** Read the top frame accessibility tree as indented lines and rebuild the ref table. */
  async function readTree(call: BrowserCall, tab: Tab, ctx: AgentContext): Promise<BrowserResult> {
    const mode = call.action.op === 'read' ? call.action.mode ?? 'tree' : 'tree';
    if (unknownSecretNodes(tab)) return pageResult(call, tab, ctx, 'refused', engineText(RESTORED_SECRET_DOCUMENT, ctx.language));
    if (mode === 'markdown') return readMarkdown(call, tab, ctx);
    return readTreeLines(call, tab, ctx);
  }

  /**
   * Recheck participating frames before returning. Require unchanged document generations and sessions and actual origins still allowed by navigation rules.
   * Return mismatched frame IDs including their descendants. Treat all as mismatched if the frame list cannot be refreshed.
   */
  async function staleFrames(tab: Tab, ctx: AgentContext, refs: readonly FrameRef[]): Promise<Set<string>> {
    const stale = new Set<string>();
    if (!refs.length) return stale;
    let facts: Map<string, FrameFact> | null = null;
    try { facts = await tab.frames.scan(frameSend(tab, ctx)); } catch (error) { if (isFatal(error)) throw error; }
    const known = facts;
    for (const ref of refs) {
      const fact = known?.get(ref.frameId);
      const origin = fact && known ? frameOrigin(fact, known) : null;
      if (!fact || !tab.frames.valid(ref) || fact.frameDoc !== ref.frameDoc || fact.targetGen !== ref.targetGen || fact.sessionId !== ref.sessionId
        || origin === null || !framePasses(tab, origin)) stale.add(ref.frameId);
    }
    if (known) {
      for (const ref of refs) {
        for (let parent = known.get(ref.frameId)?.parentId ?? null, hops = 0; parent !== null && hops < 16; parent = known.get(parent)?.parentId ?? null, hops++) {
          if (stale.has(parent)) { stale.add(ref.frameId); break; }
        }
      }
    }
    return stale;
  }

  /**
   * Append Markdown sections headed by frame origin. Run the same traversal in each eligible frame session's isolated world under the same origin rules.
   * Limit to 10 frames, depth 3 and 4 seconds total. Skip frame listing without top-level iframes. unread counts iframes in read documents minus frames read.
   */
  async function markdownFrames(tab: Tab, ctx: AgentContext, whole: boolean, topFrames: number): Promise<{ parts: Array<{ ref: FrameRef; text: string }>; truncated: boolean; unread: number }> {
    if (topFrames <= 0) return { parts: [], truncated: false, unread: 0 };
    const send = frameSend(tab, ctx);
    const word = engineText(RT.mdWord, ctx.language)('frame');
    const deadline = Date.now() + MD_FRAMES_MS;
    const refs: FrameRef[] = [];
    const seen = new Set<string>();
    const parts: Array<{ ref: FrameRef; text: string }> = [];
    let truncated = false;
    let total = topFrames;
    let facts = await tab.frames.scan(send);
    for (let pass = 0; pass < 2; pass++) {
      const candidates = [...facts.values()].filter(fact => fact.frameId !== tab.mainFrameId && fact.depth >= 1 && fact.depth <= FRAME_DEPTH);
      for (const fact of candidates) {
        if (seen.has(fact.frameId)) continue;
        seen.add(fact.frameId);
        const origin = frameOrigin(fact, facts);
        const left = deadline - Date.now();
        if (refs.length >= FRAME_LIMIT || origin === null || !framePasses(tab, origin) || left < 300) continue;
        let parsed: ReturnType<typeof parseMarkdownRead> = null;
        const ref = refOf(fact);
        try {
          const evaluated = await tab.frames.evaluate(send, ref, markdownScript({ whole, frames: false, protectedRevision: secretRevision(tab), language: ctx.language, ms: Math.min(MD_MAX_MS, left - 200) }));
          parsed = parseMarkdownRead(evaluated?.result?.value);
        } catch (error) { if (isFatal(error)) throw error; }
        if (!parsed) continue;
        refs.push(ref);
        parts.push({ ref, text: `\n\n## ${word}: ${origin}\n\n${parsed.text}` });
        truncated ||= parsed.truncated;
        total += parsed.frames;
      }
      // Extra iframes beyond known frames indicate cross-process frames. Enable auto-attach and retry discovery once.
      if (pass === 0 && total > candidates.length && await tab.frames.acquire('frames')) { facts = await tab.frames.scan(send); continue; }
      break;
    }
    return { parts, truncated, unread: Math.max(0, total - refs.length) };
  }

  /**
   * For absent or zero offset, traverse the lair-agent isolated world, cache an immutable Markdown snapshot on the tab and return page one.
   * Slice only that snapshot for offsets. Require a restart if missing or conversation, document generation, whole or frame set differs. Append only origin-approved frames.
   */
  async function readMarkdown(call: BrowserCall, tab: Tab, ctx: AgentContext): Promise<BrowserResult> {
    const action = call.action;
    if (action.op !== 'read') return pageResult(call, tab, ctx, 'refused', engineText(RT.mdFailed, ctx.language));
    const doc = tab.doc;
    const revision = secretRevision(tab);
    const key = { sessionId: call.sessionId, doc, secretRevision: revision, whole: action.whole === true };
    const head = readHeadOf(tab, ctx.language);
    const offset = action.offset ?? 0;
    if (offset > 0) {
      const copy = tab.mdCopy;
      // Reject snapshots if a contributing frame changed documents or lost its session (frame set key).
      return pageResult(call, tab, ctx, 'done', mdCopyFits(copy, key) && (copy.frameRefs ?? []).every(ref => tab.frames.valid(ref))
        ? mdPage(copy, offset, head, ctx.language) : engineText(RT.mdRestart, ctx.language));
    }
    tab.mdCopy = null;
    await markMarkdownFields(tab, frameSend(tab, ctx));
    const read = parseMarkdownRead(await evalIso(tab, ctx, markdownScript({ whole: key.whole, frames: false, protectedRevision: secretRevision(tab), language: ctx.language })));
    if (!read) return pageResult(call, tab, ctx, 'refused', engineText(RT.mdFailed, ctx.language));
    if (tab.doc !== doc) return pageResult(call, tab, ctx, 'done', engineText(RT.mdRestart, ctx.language));
    const framed = await markdownFrames(tab, ctx, key.whole, read.frames);
    if (tab.doc !== doc) return pageResult(call, tab, ctx, 'done', engineText(RT.mdRestart, ctx.language));
    // Recheck all participating frames just before caching. Replace each mismatched frame's text with a single line.
    const stale = await staleFrames(tab, ctx, framed.parts.map(part => part.ref));
    if (tab.doc !== doc) return pageResult(call, tab, ctx, 'done', engineText(RT.mdRestart, ctx.language));
    if (secretRevision(tab) !== revision) return pageResult(call, tab, ctx, 'stale', engineText(RT.mdRestart, ctx.language));
    const kept = framed.parts.filter(part => !stale.has(part.ref.frameId));
    const framesText = framed.parts.map(part => stale.has(part.ref.frameId) ? `\n\n${engineText(RT.mdFrameStale, ctx.language)}` : part.text).join('');
    const joined = settleMarkdownUrls(redactSecretText(tab, read.text + framesText), redactUrl, redactText); // Redact URLs separately from other text before truncation.
    const cut = joined.length > MD_MAX_CHARS;
    const copy: MdCopy = { ...key, area: read.area, text: cut ? joined.slice(0, MD_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '') : joined, truncated: read.truncated || framed.truncated || cut,
      frames: framed.unread, frameRefs: kept.map(part => part.ref) };
    tab.mdCopy = copy;
    return pageResult(call, tab, ctx, 'done', mdPage(copy, 0, head, ctx.language));
  }

  /** Accept only refs in the current read and document table. Framed refs also require unchanged frame generation and session. */
  const refEntry = (tab: Tab, ref: string): RefEntry | null => {
    const entry = tab.refs.get(ref);
    if (!entry || entry.doc !== tab.doc || entry.read !== tab.readSeq) return null;
    return entry.frame && !tab.frames.valid(entry.frame) ? null : entry;
  };
  /** Top-session node IDs for step labels and highlights exclude child frames with separate ID spaces. */
  const topNodeOf = (entry: RefEntry | null): number | undefined => entry && entry.frame?.sessionId === undefined ? entry.backendNodeId : undefined;
  /** Send commands to the ref's frame session or the top session for unframed elements. */
  const cdpAt = (tab: Tab, ctx: AgentContext, entry: RefEntry, method: string, params?: Params): Promise<Params> => {
    ctx.check();
    return sendOn(tab, method, params, entry.frame?.sessionId);
  };
  /** Read window.origin and location.href in the element's frame world. A null origin means the read was inconclusive. */
  const FRAME_WHERE_SCRIPT = `function () { const w = this.ownerDocument && this.ownerDocument.defaultView; return w ? { origin: String(w.origin), href: String(w.location.href) } : null; }`;
  async function frameWhere(tab: Tab, ctx: AgentContext, entry: RefEntry): Promise<{ origin: string | null; url: string }> {
    const got = await callOnRef(tab, ctx, entry, FRAME_WHERE_SCRIPT);
    const origin = typeof got?.origin === 'string' && /^https?:\/\/[^/]+$/i.test(got.origin) ? got.origin.toLowerCase() : null;
    return { origin, url: typeof got?.href === 'string' ? got.href : '' };
  }
  /** Refs targeted by the action for frame checks. */
  const frameRefsOf = (action: BrowserAction): Array<string | undefined> => {
    switch (action.op) {
      case 'click': case 'hover': case 'scroll': case 'type': case 'upload': case 'wait': return [action.ref];
      case 'fill': return Array.isArray(action.fields) ? action.fields.map(field => field?.ref) : [];
      case 'drag': return [action.from?.ref, action.to?.ref];
      default: return [];
    }
  };
  /**
   * Immediately before acting on framed refs, verify the frame document and check its actual origin against navigation rules.
   * Deny unreadable or opaque origins. Return the blocking result or null.
   */
  async function frameRefGate(call: BrowserCall, tab: Tab, ctx: AgentContext, refs: ReadonlyArray<string | undefined>): Promise<BrowserResult | null> {
    for (const ref of refs) {
      if (ref === undefined) continue;
      const entry = refEntry(tab, ref);
      if (!entry?.frame) continue;
      const where = await frameWhere(tab, ctx, entry);
      if (where.url === '') return pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
      if (where.origin === null) return pageResult(call, tab, ctx, 'refused', engineText(RT.frameOriginDenied, ctx.language)('null'));
      if (!framePasses(tab, where.origin)) return pageResult(call, tab, ctx, 'refused', engineText(RT.frameOriginDenied, ctx.language)(where.origin));
    }
    return null;
  }
  /** Check whether the top activeElement is an iframe or frame immediately before input to avoid sending keys into frames. */
  async function focusInFrame(tab: Tab, ctx: AgentContext): Promise<boolean> {
    const frameTree = await cdp(tab, ctx, 'Page.getFrameTree');
    const world = await cdp(tab, ctx, 'Page.createIsolatedWorld', { frameId: frameTree.frameTree?.frame?.id, worldName: 'lair-agent' });
    const evaluated = await cdp(tab, ctx, 'Runtime.evaluate', { expression: `(() => { const a = document.activeElement; return Boolean(a) && /^(IFRAME|FRAME)$/i.test(a.tagName); })()`,
      contextId: world.executionContextId, returnByValue: true });
    return evaluated.exceptionDetails ? true : evaluated.result?.value === true;
  }

  /** Resolve element center coordinates or return a stale or refused result. */
  async function targetPoint(call: BrowserCall, tab: Tab, ctx: AgentContext, ref: string | undefined, selector: string | undefined, scroll = true): Promise<{ x: number; y: number } | BrowserResult> {
    if (ref) {
      const entry = refEntry(tab, ref);
      if (!entry) return pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
      if (entry.frame) {
        const aimed = await frameAim(tab, ctx, entry, scroll, false);
        if (!aimed.ok) { tab.inputRoute = null; return pageResult(call, tab, ctx, aimed.why === 'stale' ? 'stale' : 'refused', aimMessage(aimed.why, ctx)); }
        tab.inputRoute = aimed.route;
        return aimed.point;
      }
      tab.inputRoute = null;
      let quads: number[][];
      try {
        if (scroll) await cdp(tab, ctx, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendNodeId });
        quads = ((await cdp(tab, ctx, 'DOM.getContentQuads', { backendNodeId: entry.backendNodeId })).quads ?? []) as number[][];
      } catch (error) {
        if (error instanceof AgentAbort || isTimeoutError(error)) throw error;
        return pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
      }
      const quad = quads[0];
      if (!quad || quad.length < 8) return pageResult(call, tab, ctx, 'refused', engineText(RT.notVisibleHidden, ctx.language));
      return { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
    }
    if (selector) {
      const frameTree = await cdp(tab, ctx, 'Page.getFrameTree');
      const world = await cdp(tab, ctx, 'Page.createIsolatedWorld', { frameId: frameTree.frameTree?.frame?.id, worldName: 'lair-agent' });
      const expression = `(() => { const list = document.querySelectorAll(${JSON.stringify(selector.slice(0, 1000))}); if (Array.from(list).some(e => /^(IFRAME|FRAME)$/i.test(e.tagName))) return { n: list.length, frame: true }; if (list.length !== 1) return { n: list.length };`
        + ` const el = list[0];`
        + ` ${scroll ? `el.scrollIntoView({ block: 'center', inline: 'center' }); ` : ''}const r = el.getBoundingClientRect();`
        + ` return { n: 1, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`;
      const evaluated = await cdp(tab, ctx, 'Runtime.evaluate', { expression, contextId: world.executionContextId, returnByValue: true });
      const value = evaluated.result?.value as { n: number; frame?: boolean; x?: number; y?: number; w?: number; h?: number } | undefined;
      if (evaluated.exceptionDetails || !value) return pageResult(call, tab, ctx, 'refused', engineText(RT.selectorUnreadable, ctx.language));
      if (value.frame) return pageResult(call, tab, ctx, 'refused', engineText(RT.frameNoOperate, ctx.language));
      if (value.n !== 1) return pageResult(call, tab, ctx, 'refused', engineText(RT.selectorCount, ctx.language)(value.n));
      if (!value.w || !value.h) return pageResult(call, tab, ctx, 'refused', engineText(RT.notVisibleNoSize, ctx.language));
      return { x: value.x as number, y: value.y as number };
    }
    return pageResult(call, tab, ctx, 'refused', engineText(RT.needsRefOrSelector, ctx.language));
  }

  const HIT_SCRIPT = `function (x, y) {
    let a = document.elementFromPoint(x, y);
    if (!a) return { ok: false };
    for (let depth = 0; depth < 20 && a.shadowRoot; depth++) {
      const inner = a.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === a) break;
      a = inner;
    }
    for (let node = a; node; node = node.parentNode || node.host) if (node === this) return { ok: true };
    for (let root = this.getRootNode(); root && root.host; root = root.host.getRootNode()) if (root.host === a) return { ok: true };
    return { ok: false };
  }`;
  /** Hit-test the center of the target's first box in its own frame document using HIT_SCRIPT rules with this as target. */
  const FRAME_SELF_HIT_SCRIPT = `function () {
    const rects = this.getClientRects();
    const r = rects.length ? rects[0] : this.getBoundingClientRect();
    return (${HIT_SCRIPT}).call(this, r.left + r.width / 2, r.top + r.height / 2);
  }`;
  /** Get top-level coordinates and hit-test the framed ref center. Treat lost frames as stale except on abort or timeout. */
  async function frameAim(tab: Tab, ctx: AgentContext, entry: RefEntry, scroll: boolean, hit: boolean): Promise<AimResult> {
    const frame = entry.frame;
    if (!frame) return { ok: false, why: 'stale' };
    try {
      return await tab.frames.aim(frameSend(tab, ctx), frame, entry.backendNodeId, { scroll, hit: hit ? { owner: HIT_SCRIPT, self: FRAME_SELF_HIT_SCRIPT } : null });
    } catch (error) {
      if (isFatal(error)) throw error;
      return { ok: false, why: 'stale' };
    }
  }
  const aimMessage = (why: 'stale' | 'hidden' | 'tilted' | 'covered', ctx: AgentContext): string =>
    why === 'tilted' ? engineText(RT.frameTransformed, ctx.language) : why === 'covered' ? engineText(RT.covered, ctx.language)
      : why === 'hidden' ? engineText(RT.notVisibleHidden, ctx.language) : engineText(RT.staleRef, ctx.language);
  /** Require a hit on the target or descendant at top-level (x, y). For framed refs test each owning iframe through the target and require matching remeasured top coordinates. */
  async function hitsTarget(tab: Tab, ctx: AgentContext, ref: string | undefined, selector: string | undefined, point: { x: number; y: number }): Promise<boolean> {
    if (ref) {
      const entry = refEntry(tab, ref);
      if (!entry) return false;
      if (entry.frame) {
        const aimed = await frameAim(tab, ctx, entry, false, true);
        return aimed.ok && Math.abs(aimed.point.x - point.x) < 2 && Math.abs(aimed.point.y - point.y) < 2;
      }
      const hit = await callOnRef(tab, ctx, entry, HIT_SCRIPT, [point.x, point.y]);
      return hit?.ok === true;
    }
    const expression = `(() => { const list = document.querySelectorAll(${JSON.stringify((selector ?? '').slice(0, 1000))}); if (list.length !== 1) return false;`
      + ` return ((${HIT_SCRIPT}).call(list[0], ${point.x}, ${point.y})).ok === true; })()`;
    try { return await evalIso(tab, ctx, expression) === true; } catch (error) {
      if (error instanceof AgentAbort || isTimeoutError(error)) throw error;
      return false;
    }
  }
  /**
   * Before pressing or hovering, move to the center, wait one frame (50ms), remeasure and reposition if shifted, up to three times.
   * This catches layout shifts when movement closes hover menus. Reject unless the point still hits the target or a descendant immediately before pressing.
   * The mouse ends at the returned coordinates.
   */
  async function aimAt(call: BrowserCall, tab: Tab, ctx: AgentContext, ref: string | undefined, selector: string | undefined): Promise<{ x: number; y: number } | BrowserResult> {
    let point = await targetPoint(call, tab, ctx, ref, selector);
    if ('kind' in point) return point;
    let settled = false;
    for (let move = 0; move < 3 && !settled; move++) {
      // Mark before the first mouseMoved so acted survives stale or covered results during remeasurement.
      ctx.acted = true;
      await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await ctx.sleep(50);
      const again = await targetPoint(call, tab, ctx, ref, selector);
      if ('kind' in again) return again;
      settled = Math.abs(again.x - point.x) < 1 && Math.abs(again.y - point.y) < 1;
      point = again;
    }
    if (!settled || !await hitsTarget(tab, ctx, ref, selector, point)) return pageResult(call, tab, ctx, 'refused', engineText(RT.covered, ctx.language));
    return point;
  }

  async function keyStroke(tab: Tab, ctx: AgentContext, spec: { key: string; code: string; vk: number; text?: string; modifiers?: number; commands?: string[] }): Promise<void> {
    const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, modifiers: spec.modifiers ?? 0 };
    await input(tab, ctx, 'Input.dispatchKeyEvent', { ...base, type: spec.text ? 'keyDown' : 'rawKeyDown', ...(spec.text ? { text: spec.text } : {}), ...(spec.commands ? { commands: spec.commands } : {}) });
    await input(tab, ctx, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  async function shoot(call: BrowserCall, tab: Tab, ctx: AgentContext): Promise<BrowserResult> {
    ctx.check();
    const before = await measureView(tab, ctx);
    // Before reusing a model screenshot for a step, compare the same state around grab as for automatic images.
    const gateBefore = captureBlock(call, tab) === null ? stepSnap(call, tab) : null;
    const genBefore = tab.shareGen;
    const captured = await grab(tab);
    ctx.captureOk = gateBefore !== null && stepSnap(call, tab) === gateBefore && tab.shareGen === genBefore
      && captureBlock(call, tab) === null && !ctx.controller.signal.aborted && !cancelledCalls.has(call.callId);
    if (captured.isEmpty()) return pageResult(call, tab, ctx, 'refused', engineText(RT.emptyCapture, ctx.language));
    const fit = (image: Electron.NativeImage, side: number): Electron.NativeImage => {
      const size = image.getSize();
      const long = Math.max(size.width, size.height);
      if (long <= side) return image;
      const scale = side / long;
      return image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'best' });
    };
    let current = fit(captured, SHOT_LONG_SIDE);
    let jpeg: Buffer = Buffer.alloc(0);
    for (let round = 0; round < 5; round++) {
      for (const quality of [80, 60, 40]) { jpeg = current.toJPEG(quality); if (jpeg.length <= SHOT_BYTES) break; }
      if (jpeg.length <= SHOT_BYTES) break;
      const size = current.getSize();
      current = current.resize({ width: Math.max(1, Math.round(size.width * 0.75)), height: Math.max(1, Math.round(size.height * 0.75)), quality: 'good' });
    }
    if (jpeg.length > SHOT_BYTES) return pageResult(call, tab, ctx, 'refused', engineText(RT.captureTooBig, ctx.language));
    const size = current.getSize();
    const thumb = fit(current, SHOT_THUMB_SIDE).toJPEG(70);
    // Save a conversation baseline for coordinate clicks and drags only if capture state stayed stable. Use actual JPEG dimensions.
    const after = await measureView(tab, ctx);
    const jpegSize = nativeImage.createFromBuffer(jpeg).getSize();
    let note = '';
    if (before && after && sameView(before, after) && jpegSize.width > 0 && jpegSize.height > 0) {
      tab.shots.set(call.sessionId, { ...after, imageW: jpegSize.width, imageH: jpegSize.height });
      if (tab.shots.size > 20) tab.shots.delete(tab.shots.keys().next().value as string);
    } else {
      tab.shots.delete(call.sessionId);
      note = engineText(RT.captureChangedNote, ctx.language);
    }
    return result(call, 'done', engineText(RT.shotTaken, ctx.language)(size.width, size.height, Math.ceil(jpeg.length / 1024), note),
      { tabId: tab.info.id, page: pageOf(tab, ctx), image: { data: jpeg.toString('base64'), width: size.width, height: size.height, thumb: thumb.toString('base64') } });
  }

  // Isolated world helpers

  const topLocal = (tab: Tab): boolean => isLocalUrl(tab.view.webContents.getURL());
  /** Reuse the top document's isolated world per generation and frame to save frame tree and world creation round trips on every click. */
  async function isolatedWorld(tab: Tab, ctx: AgentContext): Promise<number> {
    const cached = tab.isoWorld;
    if (cached && cached.doc === tab.doc && tab.mainFrameId !== null && cached.frameId === tab.mainFrameId) return cached.id;
    const doc = tab.doc;
    const frameTree = await cdp(tab, ctx, 'Page.getFrameTree');
    const frameId = frameTree.frameTree?.frame?.id;
    const world = await cdp(tab, ctx, 'Page.createIsolatedWorld', { frameId, worldName: 'lair-agent' });
    const id = world.executionContextId as number;
    if (typeof frameId === 'string' && doc === tab.doc) tab.isoWorld = { doc, frameId, id };
    return id;
  }
  /** Recreate a missing reused world once and retry. Propagate aborts and timeouts. */
  async function inIsoWorld<R>(tab: Tab, ctx: AgentContext, run: (contextId: number) => Promise<R>): Promise<R> {
    const reused = tab.isoWorld !== null;
    try { return await run(await isolatedWorld(tab, ctx)); } catch (error) {
      // Retry only CDP errors for lost reused contexts. Propagate other errors such as removed nodes.
      const gone = error instanceof Error && /context/i.test(error.message) && /(find|destroyed|not found|no such)/i.test(error.message);
      if (!reused || !gone || error instanceof AgentAbort || isTimeoutError(error)) throw error;
      tab.isoWorld = null;
      return await run(await isolatedWorld(tab, ctx));
    }
  }
  /** Evaluate an expression in the top document's isolated world. */
  async function evalIso(tab: Tab, ctx: AgentContext, expression: string): Promise<unknown> {
    const evaluated = await inIsoWorld(tab, ctx, contextId => cdp(tab, ctx, 'Runtime.evaluate', { expression, contextId, returnByValue: true }));
    if (evaluated.exceptionDetails) throw new Error(engineText(RT.pageValueUnread, ctx.language));
    return evaluated.result?.value;
  }
  /** Run a single-value function on the ref in its session's isolated world, including framed refs. Return null if the element disappeared. */
  async function callOnRef(tab: Tab, ctx: AgentContext, target: number | RefEntry, fn: string, args: unknown[] = []): Promise<Params | null> {
    if (typeof target !== 'number' && target.frame) return tab.frames.callOn(frameSend(tab, ctx), target.frame, target.backendNodeId, fn, args);
    const backendNodeId = typeof target === 'number' ? target : target.backendNodeId;
    let objectId: string | undefined;
    try { objectId = (await inIsoWorld(tab, ctx, id => cdp(tab, ctx, 'DOM.resolveNode', { backendNodeId, executionContextId: id }))).object?.objectId; } catch (error) {
      if (error instanceof AgentAbort || isTimeoutError(error)) throw error;
      return null;
    }
    if (!objectId) return null;
    const called = await cdp(tab, ctx, 'Runtime.callFunctionOn', { objectId, functionDeclaration: fn, arguments: args.map(value => ({ value })), returnByValue: true });
    return called.exceptionDetails ? null : (called.result?.value ?? null) as Params | null;
  }

  /**
   * Check focus immediately before typing. Reject if a specified target lacks focus.
   * Return the refusal text or null to proceed.
   */
  async function focusGuard(tab: Tab, ctx: AgentContext, target: RefEntry | null): Promise<string | null> {
    // For framed elements skip the check only if the actual frame origin is local too.
    if (topLocal(tab) && (!target?.frame || isLocalUrl((await frameWhere(tab, ctx, target)).origin ?? ''))) return null;
    const state = target ? await callOnRef(tab, ctx, target, FOCUS_SCRIPT) : await evalIso(tab, ctx, `(${FOCUS_SCRIPT}).call(document)`) as Params | null;
    if (!state) return engineText(RT.focusMoved, ctx.language);
    if (target && state.same !== true) return engineText(RT.focusMoved, ctx.language);
    return null;
  }

  // Login vault state and autofill

  // vault-state.ts handles vault UI, QR images and save errors. Earlier vault, loginCapture and autofill callbacks defer access until initialization.
  const { loginState, sendLogin, refreshLogins: ownLogins, captureForQr, SAVE_FAILED } = createVaultState<Tab>({
    tabs,
    guest: !!guest,
    disposed: () => disposed,
    loginSent,
    loginCapture: {
      stateOf: tabId => loginCapture.stateOf(tabId),
    },
    vault: {
      count: (partition, origin) => vault.count(partition, origin),
      codeCount: (partition, origin) => vault.codeCount(partition, origin),
      profileCount: partition => vault.profileCount(partition),
    },
    send,
    originOf,
    withTimeout,
  });
  const refreshLogins = (partition: string): void => shared.vaultChanged(partition);
  /** Reject vault IPC in guest windows. */
  const vaultGuard = (): void => { if (guest) throw new Error(t('desktopBrowser.vault.unsupported')); };

  async function applyWidth(tab: Tab, width: number | null): Promise<void> {
    tab.width = width;
    glowOff(tab);
    if (width === null) delete tab.info.width; else tab.info.width = width;
    if (tab.shown) applyLayout(tab);
    else if (tab.parked) { tab.parked = false; await park(tab); }
    changed(tab);
  }

  // Capture baselines, coordinate clicks, evaluation and dragging

  const rethrowAbort = (error: unknown): void => { if (error instanceof AgentAbort) throw error; };

  const { measureView, sameView, shotPoint, viewportNotice } = createAgentViewport<Tab, AgentContext>({
    evalIso, viewportExpression: () => VIEWPORT_EXPRESSION, rethrowAbort, surfaceGen: () => surfaceGen, pageResult,
  });

  /** Node at main frame CSS coordinates (backendNodeId and frameId), or null. */
  async function nodeAt(tab: Tab, ctx: AgentContext, point: { x: number; y: number }): Promise<{ backendNodeId: number; frameId?: string } | null> {
    const params = { x: Math.round(point.x), y: Math.round(point.y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false };
    let found: Params;
    try { found = await cdp(tab, ctx, 'DOM.getNodeForLocation', params); } catch (error) {
      rethrowAbort(error);
      if (!/enabled|document/i.test((error as Error)?.message ?? '')) return null;
      // Enable the DOM agent if disabled and retry once.
      try { await cdp(tab, ctx, 'DOM.enable'); found = await cdp(tab, ctx, 'DOM.getNodeForLocation', params); } catch (again) { rethrowAbort(again); return null; }
    }
    return typeof found.backendNodeId === 'number' ? { backendNodeId: found.backendNodeId, ...(typeof found.frameId === 'string' ? { frameId: found.frameId } : {}) } : null;
  }
  /** Reject interaction outside the main frame or with iframe, frame, embed or object nodes. */
  async function inFrame(tab: Tab, ctx: AgentContext, node: { backendNodeId: number; frameId?: string }): Promise<boolean> {
    if (node.frameId && tab.mainFrameId && node.frameId !== tab.mainFrameId) return true;
    try {
      const described = await cdp(tab, ctx, 'DOM.describeNode', { backendNodeId: node.backendNodeId });
      return /^(IFRAME|FRAME|EMBED|OBJECT)$/i.test(String(described.node?.nodeName ?? ''));
    } catch (error) { rethrowAbort(error); return true; }
  }
  /** One-line element summary with tag, role and first 80 characters of the accessible name. */
  async function describeNode(tab: Tab, ctx: AgentContext, backendNodeId: number): Promise<string> {
    let tag = '';
    let role = '';
    let name = '';
    try { tag = String((await cdp(tab, ctx, 'DOM.describeNode', { backendNodeId })).node?.nodeName ?? '').toLowerCase(); } catch (error) { rethrowAbort(error); }
    try {
      const partial = await withAccessibility(tab, () => cdp(tab, ctx, 'Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false }));
      const node = ((partial.nodes ?? []) as Params[])[0];
      role = String(node?.role?.value ?? '');
      name = String(node?.name?.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
    } catch (error) { rethrowAbort(error); }
    return `<${tag || '?'}>${role && role !== 'generic' && role !== 'none' ? ` ${role}` : ''}${name ? ` "${name}"` : ''}`;
  }

  /** Check baseline, changes and main frame, send mouseMoved, wait 50ms and verify the same node. Leave the mouse at that point. */
  async function aimAtShot(call: BrowserCall, tab: Tab, ctx: AgentContext, x: unknown, y: unknown): Promise<{ point: { x: number; y: number }; line: string } | BrowserResult> {
    const point = await shotPoint(call, tab, ctx, x, y);
    if ('kind' in point) return point;
    const node = await nodeAt(tab, ctx, point);
    if (!node) return pageResult(call, tab, ctx, 'refused', engineText(RT.noElementAtSpot, ctx.language));
    if (await inFrame(tab, ctx, node)) return pageResult(call, tab, ctx, 'refused', engineText(RT.frameNoOperate, ctx.language));
    ctx.acted = true;
    await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await ctx.sleep(50);
    const again = await nodeAt(tab, ctx, point);
    if (!again || again.backendNodeId !== node.backendNodeId) return pageResult(call, tab, ctx, 'refused', engineText(RT.spotChanged, ctx.language));
    if (await inFrame(tab, ctx, again)) return pageResult(call, tab, ctx, 'refused', engineText(RT.frameNoOperate, ctx.language));
    return { point, line: await describeNode(tab, ctx, again.backendNodeId) };
  }

  // Script evaluation

  /** During cleanup send one debugger command without ctx.check with a 2-second limit. Return true if sent. */
  function rawSend(tab: Tab, method: string, params?: Params): Promise<boolean> {
    return new Promise<boolean>(done => {
      const contents = tab.view.webContents;
      try {
        if (tab.closed || contents.isDestroyed() || !contents.debugger.isAttached()) { done(false); return; }
        const timer = setTimeout(() => done(false), CLEANUP_MS);
        (contents.debugger.sendCommand(method, params) as Promise<unknown>).then(() => { clearTimeout(timer); done(true); }, () => { clearTimeout(timer); done(false); });
      } catch { done(false); }
    });
  }

  function evalExceptionText(details: Params, language: BrowserCall['language']): string {
    const exception = (details.exception ?? {}) as Params;
    const lines = String(exception.description ?? exception.value ?? details.text ?? engineText(RT.evalExceptionName, language)).slice(0, 8192).replace(/[\uD800-\uDBFF]$/, '').split('\n');
    const at = lines.slice(1).find(line => /^\s*at /.test(line))?.trim() ?? (details.url ? `at ${details.url}:${(Number(details.lineNumber) || 0) + 1}` : '');
    return cutBytes(`${lines[0] ?? engineText(RT.evalExceptionName, language)}${at ? ` ${at}` : ''}`, EVAL_ERROR_BYTES);
  }

  /** Evaluate one expression in the agent tab's main frame main world. */
  async function evaluateTab(call: BrowserCall, tab: Tab, ctx: AgentContext, action: Extract<BrowserAction, { op: 'evaluate' }>): Promise<BrowserResult> {
    const expression = typeof action.expression === 'string' ? action.expression : '';
    if (!expression || expression.length > 10000) return pageResult(call, tab, ctx, 'refused', engineText(RT.evalExprLength, ctx.language));
    if (tab.info.ownerSessionId !== call.sessionId) return pageResult(call, tab, ctx, 'refused', engineText(RT.evalUserTab, ctx.language));
    const context = tab.mainFrameId ? tab.contexts.get(tab.mainFrameId) : undefined;
    if (!context) return pageResult(call, tab, ctx, 'refused', engineText(RT.evalNoContext, ctx.language));
    const contents = tab.view.webContents;
    const doc = tab.doc;
    const startUrl = contents.getURL();
    // Allow external URLs too. Recheck only for document changes.
    const moved = (): boolean => tab.doc !== doc;
    const movedResult = (): BrowserResult => pageResult(call, tab, ctx, 'navigated', engineText(RT.evalNavigated, ctx.language));
    const wrapped = evalWrapper(expression, ctx.language);
    const params = { expression: wrapped, ...(context.uniqueId ? { uniqueContextId: context.uniqueId } : { contextId: context.id }),
      returnByValue: true, awaitPromise: true, userGesture: false, generatePreview: false, timeout: EVAL_MS };
    const releaseHold = ctx.hold();
    try {
      ctx.check();
      // Recheck document generation immediately before evaluation.
      if (moved()) return movedResult();
      if (unknownSecretNodes(tab)) return pageResult(call, tab, ctx, 'refused', engineText(RESTORED_SECRET_DOCUMENT, ctx.language));
      if (!beginSecretAwareEvaluate(tab)) return pageResult(call, tab, ctx, 'refused', engineText(EVALUATE_AFTER_FILL, ctx.language));
      ctx.acted = true;
      const sent = contents.debugger.sendCommand('Runtime.evaluate', params) as Promise<Params>;
      sent.catch(() => undefined);
      type Outcome = { kind: 'value'; evaluated: Params } | { kind: 'error'; error: unknown } | { kind: 'wall' } | { kind: 'abort' };
      let wall: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const outcome = await new Promise<Outcome>(done => {
        wall = setTimeout(() => done({ kind: 'wall' }), EVAL_MS);
        onAbort = () => done({ kind: 'abort' });
        if (ctx.controller.signal.aborted) onAbort(); else ctx.controller.signal.addEventListener('abort', onAbort, { once: true });
        sent.then(evaluated => done({ kind: 'value', evaluated }), error => done({ kind: 'error', error }));
      });
      if (wall) clearTimeout(wall);
      if (onAbort) ctx.controller.signal.removeEventListener('abort', onAbort);
      if (outcome.kind === 'abort' || outcome.kind === 'wall') {
        // Send the stop command during cleanup and hold the tab queue until success or failure. releaseHold runs in finally.
        const stopped = await rawSend(tab, 'Runtime.terminateExecution');
        if (outcome.kind === 'abort') throw new AgentAbort('cancelled');
        if (tab.info.dialog) return pageResult(call, tab, ctx, 'dialog', dialogText(tab.info.dialog, ctx.language));
        return pageResult(call, tab, ctx, 'timeout', stopped
          ? engineText(RT.evalStopSent, ctx.language)
          : engineText(RT.evalStopFailed, ctx.language));
      }
      if (outcome.kind === 'error') {
        if (moved()) return movedResult();
        const message = (outcome.error as Error)?.message ?? String(outcome.error);
        if (/context|Cannot find|destroyed/i.test(message)) return pageResult(call, tab, ctx, 'refused', engineText(RT.evalNoContext, ctx.language));
        return pageResult(call, tab, ctx, 'refused', engineText(RT.evalRunFailed, ctx.language)(cutBytes(message, EVAL_ERROR_BYTES)));
      }
      const evaluated = outcome.evaluated;
      // Recheck document generation and local origin just before returning.
      if (moved()) return movedResult();
      let body: string;
      if (evaluated.exceptionDetails) {
        // Last resort for exceptions outside the wrapper such as synchronous interruption. Truncate the received text.
        const details = evaluated.exceptionDetails as Params;
        const raw = `${details.text ?? ''} ${String(details.exception?.description ?? '').slice(0, 512).replace(/[\uD800-\uDBFF]$/, '')}`;
        if (/execution was terminated|script execution timed out/i.test(raw)) {
          return pageResult(call, tab, ctx, 'timeout', engineText(RT.evalSyncCut, ctx.language));
        }
        body = `${engineText(RT.evalHead, ctx.language)}\n${engineText(RT.evalThrew, ctx.language)(evalExceptionText(details, ctx.language))}`;
      } else {
        let packed: { ok: boolean; text: string } = { ok: true, text: engineText(RT.evalNoValue, ctx.language) };
        const rawValue = evaluated.result?.value;
        if (typeof rawValue === 'string') {
          try {
            const parsed = JSON.parse(cutBytes(rawValue, EVAL_VALUE_BYTES * 2)) as { ok?: unknown; text?: unknown };
            packed = { ok: parsed.ok === true, text: cutBytes(redactSecretText(tab, String(parsed.text ?? '')), EVAL_VALUE_BYTES) };
          } catch { packed = { ok: true, text: cutBytes(rawValue, EVAL_VALUE_BYTES) }; }
        }
        body = packed.ok ? `${engineText(RT.evalHead, ctx.language)}\n${packed.text}` : `${engineText(RT.evalHead, ctx.language)}\n${engineText(RT.evalThrew, ctx.language)(cutBytes(packed.text, EVAL_ERROR_BYTES))}`;
      }
      const unsettled = await settle(tab, ctx);
      // Recheck after settling. Discard on navigation including same-URL reloads because did-navigate increments document generation.
      if (moved()) return movedResult();
      return finish(call, tab, ctx, { startUrl, timedOut: false, done: unsettled ? engineText(RT.evalUnsettled, ctx.language)(body) : body, navigated: body });
    } finally { releaseHold(); }
  }

  // Dragging

  /** Measure one drag endpoint's center without scrolling. Return refusal text if outside the viewport. */
  async function dragEndpoint(call: BrowserCall, tab: Tab, ctx: AgentContext, end: BrowserPoint | undefined, view: ViewState): Promise<{ x: number; y: number } | BrowserResult> {
    const byPoint = end?.x !== undefined || end?.y !== undefined;
    if (!end || [end.ref !== undefined, end.selector !== undefined, byPoint].filter(Boolean).length !== 1) return pageResult(call, tab, ctx, 'refused', engineText(RT.dragEndpoint, ctx.language));
    const found = byPoint ? await shotPoint(call, tab, ctx, end.x, end.y) : await targetPoint(call, tab, ctx, end.ref, end.selector, false);
    if ('kind' in found) return found;
    if (found.x < 0 || found.y < 0 || found.x >= view.viewW || found.y >= view.viewH) return pageResult(call, tab, ctx, 'refused', engineText(RT.dragOffscreen, ctx.language));
    return found;
  }
  /** Require an unobstructed main frame node at the endpoint, matching the element or descendant for refs and selectors. Otherwise return refusal text. */
  async function dragCheck(tab: Tab, ctx: AgentContext, end: BrowserPoint, point: { x: number; y: number }): Promise<{ node: { backendNodeId: number }; framed?: RefEntry } | { text: string }> {
    // Hit-test each owning iframe through the framed endpoint because top-level nodeAt cannot identify inner nodes.
    const framedEntry = end.ref ? refEntry(tab, end.ref) : null;
    if (framedEntry?.frame) {
      return await hitsTarget(tab, ctx, end.ref, undefined, point) ? { node: { backendNodeId: framedEntry.backendNodeId }, framed: framedEntry } : { text: engineText(RT.covered, ctx.language) };
    }
    const node = await nodeAt(tab, ctx, point);
    if (!node) return { text: engineText(RT.covered, ctx.language) };
    if (await inFrame(tab, ctx, node)) return { text: engineText(RT.frameNoOperate, ctx.language) };
    if ((end.ref || end.selector) && !await hitsTarget(tab, ctx, end.ref, end.selector, point)) return { text: engineText(RT.covered, ctx.language) };
    return { node };
  }
  async function dragTab(call: BrowserCall, tab: Tab, ctx: AgentContext, action: Extract<BrowserAction, { op: 'drag' }>): Promise<BrowserResult> {
    const from = action.from;
    const to = action.to;
    if (!from || !to) return pageResult(call, tab, ctx, 'refused', engineText(RT.dragNeedsFromTo, ctx.language));
    const view = await measureView(tab, ctx);
    if (!view) return pageResult(call, tab, ctx, 'refused', engineText(RT.viewSizeUnread, ctx.language));
    const start = await dragEndpoint(call, tab, ctx, from, view);
    if ('kind' in start) return start;
    const end = await dragEndpoint(call, tab, ctx, to, view);
    if ('kind' in end) return end;
    // Record existing coordinates and viewport synchronously. Read names only from nodes verified after release.
    ctx.note.view = view; ctx.note.point = start; ctx.note.to = end; ctx.note.url = tab.view.webContents.getURL();
    let liftId: number | undefined;
    let dropId: number | undefined;
    const doc = tab.doc;
    const contents = tab.view.webContents;
    const startUrl = contents.getURL();
    const state: { data: Params | null } = { data: null };
    const listener = (_event: unknown, method: string, params: Params): void => { if (method === 'Input.dragIntercepted') state.data = (params.data ?? {}) as Params; };
    const releaseHold = ctx.hold();
    let pressed = false;
    let intercepting = false;
    // Release during cleanup at the last dispatched position. Never move to an unverified destination.
    let lastSent = { x: start.x, y: start.y };
    // Last HTML5 dragEnter position for cleanup dragCancel, or null after drop.
    let dragEntered: { x: number; y: number } | null = null;
    let done = '';
    contents.debugger.on('message', listener as never);
    beginAgentInput(tab);
    tab.agentInputs++;
    agentInput(tab);
    try {
      ctx.check();
      // Check both endpoints for occlusion and frames before pressing.
      const early = await dragCheck(tab, ctx, to, end);
      if ('text' in early) return pageResult(call, tab, ctx, 'refused', early.text);
      // Register the listener before enabling drag interception.
      intercepting = true;
      await cdp(tab, ctx, 'Input.setInterceptDrags', { enabled: true });
      ctx.acted = true;
      await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y });
      await ctx.sleep(50);
      const lift = await dragCheck(tab, ctx, from, start);
      if ('text' in lift) return pageResult(call, tab, ctx, 'refused', lift.text);
      liftId = lift.framed ? topNodeOf(lift.framed) : lift.node.backendNodeId;
      pressed = true;
      await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1 });
      // Send the last step to the destination only after verification.
      for (let step = 1; step < DRAG_STEPS; step++) {
        const x = start.x + (end.x - start.x) * step / DRAG_STEPS;
        const y = start.y + (end.y - start.y) * step / DRAG_STEPS;
        await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
        lastSent = { x, y };
        await ctx.sleep(DRAG_STEP_MS);
      }
      await ctx.sleep(50);
      if (tab.doc !== doc) return pageResult(call, tab, ctx, 'navigated', engineText(RT.dragNavigated, ctx.language));
      // Check destination document, origin, occlusion and frame before release.
      const verify = async (): Promise<{ node: { backendNodeId: number }; framed?: RefEntry } | { text: string }> => {
        if (tab.doc !== doc) return { text: engineText(RT.dragNavigated, ctx.language) };
        return await dragCheck(tab, ctx, to, end);
      };
      const drop = await verify();
      if ('text' in drop) return pageResult(call, tab, ctx, 'refused', drop.text);
      dropId = drop.framed ? topNodeOf(drop.framed) : drop.node.backendNodeId;
      const data = state.data;
      if (data) {
        // For HTML5 drags send dragEnter and dragOver with intercepted data and recheck immediately before drop.
        if (Array.isArray(data.files) && data.files.length > 0) return pageResult(call, tab, ctx, 'refused', engineText(RT.dragHasFiles, ctx.language));
        dragEntered = { x: end.x, y: end.y };
        for (const type of ['dragEnter', 'dragOver']) await cdp(tab, ctx, 'Input.dispatchDragEvent', { type, x: end.x, y: end.y, data });
        const last = await verify();
        if ('text' in last) return pageResult(call, tab, ctx, 'refused', last.text);
        await cdp(tab, ctx, 'Input.dispatchDragEvent', { type: 'drop', x: end.x, y: end.y, data });
        dragEntered = null;
        lastSent = { x: end.x, y: end.y };
        await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1 });
        pressed = false;
        done = engineText(RT.dropHtml5, ctx.language)(drop.framed ? engineText(RT.frameElement, ctx.language) : await describeNode(tab, ctx, drop.node.backendNodeId));
      } else {
        // For pointer drags move to the verified destination, repeat checks after moving and release.
        await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: end.x, y: end.y, button: 'left', buttons: 1 });
        lastSent = { x: end.x, y: end.y };
        await ctx.sleep(DRAG_STEP_MS);
        // Skip this path if the final move triggered HTML5 interception. Clean up without drop.
        // On mismatch release at the origin verified at pickup to avoid an unverified destination.
        if (state.data) { lastSent = { x: start.x, y: start.y }; return pageResult(call, tab, ctx, 'refused', engineText(RT.dragBecameHtml5, ctx.language)); }
        const last = await verify();
        if ('text' in last) { lastSent = { x: start.x, y: start.y }; return pageResult(call, tab, ctx, 'refused', last.text); }
        await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1 });
        pressed = false;
        // Mouse moves and presses clear Overlay highlights, so highlight the destination after release.
        glowRect(tab, end);
        done = engineText(RT.dropPointer, ctx.language)(drop.framed ? engineText(RT.frameElement, ctx.language) : await describeNode(tab, ctx, drop.node.backendNodeId));
      }
      ctx.note.name = await nameWithin(tab, ctx, liftId);
      ctx.note.name2 = await nameWithin(tab, ctx, dropId);
    } finally {
      // Always release the mouse and remove interception and listeners, including on cancellation or timeout.
      // Normal release already finished above. Cleanup never sends drop or moves or releases at an unverified destination.
      try {
        if (dragEntered) await rawSend(tab, 'Input.dispatchDragEvent', { type: 'dragCancel', x: dragEntered.x, y: dragEntered.y, data: state.data ?? {} });
        if (pressed) await rawSend(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: lastSent.x, y: lastSent.y, button: 'left', buttons: 0, clickCount: 1 });
        if (intercepting) await rawSend(tab, 'Input.setInterceptDrags', { enabled: false });
        try { contents.debugger.removeListener('message', listener as never); } catch { /* Already closed. */ }
      } finally {
        setTimeout(() => endAgentInput(tab), INPUT_GRACE_MS);
        releaseHold();
      }
    }
    const stable = await settle(tab, ctx);
    return finish(call, tab, ctx, { startUrl, timedOut: stable, done, navigated: done });
  }

  // ---- scroll ----

  interface Viewport { w: number; h: number; x: number; y: number; sh: number; sw: number }
  const VIEWPORT_EXPRESSION = `({ w: window.innerWidth, h: window.innerHeight, x: Math.round(window.scrollX), y: Math.round(window.scrollY), sh: document.documentElement.scrollHeight, sw: document.documentElement.scrollWidth })`;
  async function scrollTab(call: BrowserCall, tab: Tab, ctx: AgentContext, action: Extract<BrowserAction, { op: 'scroll' }>): Promise<BrowserResult> {
    if (!action.ref && !action.direction) return pageResult(call, tab, ctx, 'refused', engineText(RT.scrollNeeds, ctx.language));
    if (action.direction && !['up', 'down', 'left', 'right'].includes(action.direction)) return pageResult(call, tab, ctx, 'refused', engineText(RT.scrollDirection, ctx.language));
    const startUrl = tab.view.webContents.getURL();
    const pages = Math.min(10, Math.max(0.1, typeof action.pages === 'number' && Number.isFinite(action.pages) ? action.pages : 1));
    let point: { x: number; y: number } | null = null;
    if (action.ref) {
      ctx.note.name = await nameWithin(tab, ctx, topNodeOf(refEntry(tab, action.ref)));
      const found = action.direction ? await aimAt(call, tab, ctx, action.ref, undefined) : await targetPoint(call, tab, ctx, action.ref, undefined);
      if ('kind' in found) return found;
      point = found;
      ctx.acted = true;
    }
    if (action.direction) {
      const view = await evalIso(tab, ctx, VIEWPORT_EXPRESSION) as Viewport;
      const vertical = action.direction === 'up' || action.direction === 'down';
      const amount = (vertical ? view.h : view.w) * pages * (action.direction === 'up' || action.direction === 'left' ? -1 : 1);
      const at = point ?? { x: view.w / 2, y: view.h / 2 };
      ctx.note.view = { doc: tab.doc, viewW: view.w, viewH: view.h, scrollX: view.x, scrollY: view.y, width: tab.width, parked: tab.parked, surfaceGen };
      ctx.note.point = at; ctx.note.url = tab.view.webContents.getURL();
      const scrollNode = action.ref ? topNodeOf(refEntry(tab, action.ref)) : undefined;
      // Highlight scrolling only with refs that follow nodes. Fixed rectangles would highlight unrelated content after scrolling.
      if (scrollNode !== undefined) glowNode(tab, scrollNode);
      ctx.acted = true;
      await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: vertical ? 0 : amount, deltaY: vertical ? amount : 0 });
      await ctx.sleep(150);
    }
    const timedOut = await settle(tab, ctx);
    let where: string = engineText(RT.scrollPositionUnread, ctx.language);
    try {
      const view = await evalIso(tab, ctx, VIEWPORT_EXPRESSION) as Viewport;
      where = engineText(RT.scrollPosition, ctx.language)(view.x, view.y, view.sh, view.h);
    } catch (error) { if (error instanceof AgentAbort || isTimeoutError(error)) throw error; }
    return finish(call, tab, ctx, { startUrl, timedOut, done: engineText(RT.scrolled, ctx.language)(where), navigated: engineText(RT.scrollMoved, ctx.language) });
  }

  // ---- fill ----

  const KIND_SCRIPT = `function () {
    if (!this.isConnected) return { kind: 'gone' };
    const tag = this.tagName;
    const locked = Boolean(this.disabled || this.readOnly);
    if (tag === 'INPUT') {
      const type = (this.type || 'text').toLowerCase();
      return { kind: type === 'checkbox' ? 'checkbox' : type === 'radio' ? 'radio' : type === 'file' ? 'file' : 'text', type, locked, multiple: Boolean(this.multiple), checked: Boolean(this.checked) };
    }
    if (tag === 'TEXTAREA') return { kind: 'text', type: 'textarea', locked };
    if (tag === 'SELECT') return { kind: 'select', multiple: Boolean(this.multiple), locked };
    if (this.isContentEditable) return { kind: 'editable', locked: false };
    return { kind: 'other' };
  }`;
  const READ_SCRIPT = `function () {
    if (this.tagName === 'SELECT') return { selected: Array.from(this.selectedOptions).map(o => o.value) };
    if (this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio')) return { checked: this.checked };
    if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') return { value: this.value };
    return { value: this.textContent || '' };
  }`;
  const SET_SCRIPT = `function (value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, value);
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  }`;
  const SELECT_SCRIPT = `function (wanted) {
    const options = Array.from(this.options);
    const picks = [];
    for (const item of wanted) {
      const option = options.find(o => !o.disabled && o.value === item) || options.find(o => !o.disabled && o.text.trim() === String(item).trim());
      if (!option) return { ok: false, why: 'missing' };
      picks.push(option);
    }
    if (!this.multiple && picks.length !== 1) return { ok: false, why: 'many' };
    for (const option of options) option.selected = picks.includes(option);
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selected: picks.map(o => o.value) };
  }`;
  const sameText = (a: string, b: string): boolean => a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');
  const squash = (value: string): string => value.replace(/\s+/g, ' ').trim();

  /** Recheck and fill each field in order. Stop on first failure, navigation or document change without retries. Never echo values in results. */
  async function fillTab(call: BrowserCall, tab: Tab, ctx: AgentContext, action: Extract<BrowserAction, { op: 'fill' }>): Promise<BrowserResult> {
    const fields = action.fields;
    if (!Array.isArray(fields) || fields.length < 1 || fields.length > FILL_LIMIT) return pageResult(call, tab, ctx, 'refused', engineText(RT.fillRange, ctx.language)(FILL_LIMIT));
    const contents = tab.view.webContents;
    const startUrl = contents.getURL();
    const doc = tab.doc;
    const filled: number[] = [];
    const stop = (outcome: BrowserOutcome, index: number, why: string): BrowserResult =>
      pageResult(call, tab, ctx, outcome, engineText(RT.fillStopped, ctx.language)(index + 1, why, filled.length ? filled.join(', ') : engineText(RT.none, ctx.language)));
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]!;
      ctx.check();
      if (tab.info.dialog) return stop('dialog', index, dialogText(tab.info.dialog, ctx.language));
      if (tab.userTurn || tab.picking) return stop('user', index, engineText(RT.userTouched, ctx.language));
      if (tab.doc !== doc || contents.getURL() !== startUrl) return stop('navigated', index, engineText(RT.pageChanged, ctx.language));
      const entry = typeof field?.ref === 'string' ? refEntry(tab, field.ref) : null;
      if (!entry) return stop('stale', index, engineText(RT.staleRef, ctx.language));
      const info = await callOnRef(tab, ctx, entry, KIND_SCRIPT);
      if (!info || info.kind === 'gone') return stop('stale', index, engineText(RT.staleRef, ctx.language));
      if (info.locked === true) return stop('refused', index, engineText(RT.fieldLocked, ctx.language));
      const kind = String(info.kind);
      const type = String(info.type ?? '');
      const read = async (): Promise<Params | null> => callOnRef(tab, ctx, entry, READ_SCRIPT);
      if (kind === 'file') return stop('refused', index, engineText(RT.fileFieldUpload, ctx.language));
      if (kind === 'text' || kind === 'editable') {
        if (typeof field.value !== 'string') return stop('refused', index, engineText(RT.needsValue, ctx.language));
        const value = field.value;
        if (kind === 'text' && !FILL_TEXT_TYPES.has(type)) return stop('refused', index, engineText(RT.useClickType, ctx.language));
        // Direct date assignment requires the same focus, frame and document checks as typing.
        try { await cdpAt(tab, ctx, entry, 'DOM.focus', { backendNodeId: entry.backendNodeId }); } catch (error) {
          if (error instanceof AgentAbort || isTimeoutError(error)) throw error;
          return stop('stale', index, engineText(RT.staleRef, ctx.language));
        }
        if (entry.frame) {
          if ((await callOnRef(tab, ctx, entry, FOCUS_SCRIPT))?.same !== true) return stop('refused', index, engineText(RT.focusMoved, ctx.language));
        } else if (await focusInFrame(tab, ctx)) return stop('refused', index, engineText(RT.frameNoOperate, ctx.language));
        const unfocused = await focusGuard(tab, ctx, entry);
        if (unfocused) return stop('refused', index, unfocused);
        if (kind === 'text' && FILL_SETTER_TYPES.has(type)) {
          ctx.acted = true;
          if (!await callOnRef(tab, ctx, entry, SET_SCRIPT, [value])) return stop('stale', index, engineText(RT.staleRef, ctx.language));
        } else {
          ctx.acted = true;
          await keyStroke(tab, ctx, { key: 'a', code: 'KeyA', vk: 65, modifiers: process.platform === 'darwin' ? 4 : 2, commands: ['selectAll'] });
          if (value) {
            const again = await focusGuard(tab, ctx, entry);
            if (again) return stop('refused', index, again);
            await input(tab, ctx, 'Input.insertText', { text: value });
          } else await keyStroke(tab, ctx, NAMED_KEYS.delete!);
        }
        const after = await read();
        const actual = after && typeof after.value === 'string' ? after.value : null;
        if (actual === null || !(kind === 'editable' ? squash(actual) === squash(value) : sameText(actual, value))) return stop('refused', index, engineText(RT.valueMismatch, ctx.language));
        filled.push(index + 1);
      } else if (kind === 'checkbox' || kind === 'radio') {
        if (field.value !== 'true' && field.value !== 'false') return stop('refused', index, engineText(RT.boolValue, ctx.language));
        if (kind === 'radio' && field.value === 'false') return stop('refused', index, engineText(RT.radioNoUncheck, ctx.language));
        const want = field.value === 'true';
        if ((info.checked === true) !== want) {
          const point = await aimAt(call, tab, ctx, field.ref, undefined);
          if ('kind' in point) return stop(point.outcome, index, point.text);
          ctx.acted = true;
          await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
          await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
          await ctx.sleep(50);
          filled.push(index + 1);
        }
        const after = await read();
        if (!after || (after.checked === true) !== want) return stop('refused', index, engineText(RT.stateMismatch, ctx.language));
      } else if (kind === 'select') {
        const wanted = Array.isArray(field.values) ? field.values.filter((item): item is string => typeof item === 'string') : typeof field.value === 'string' ? [field.value] : [];
        if (!wanted.length) return stop('refused', index, engineText(RT.selectNeedsValue, ctx.language));
        ctx.acted = true;
        const picked = await callOnRef(tab, ctx, entry, SELECT_SCRIPT, [wanted]);
        if (!picked) return stop('stale', index, engineText(RT.staleRef, ctx.language));
        if (picked.ok !== true) return stop('refused', index, picked.why === 'many' ? engineText(RT.selectMultiple, ctx.language) : engineText(RT.selectNoMatch, ctx.language));
        const after = await read();
        const expected = [...(picked.selected as string[])].sort().join('\u0000');
        if (!after || !Array.isArray(after.selected) || [...(after.selected as string[])].sort().join('\u0000') !== expected) return stop('refused', index, engineText(RT.selectMismatch, ctx.language));
        filled.push(index + 1);
      } else return stop('refused', index, engineText(RT.useClickType, ctx.language));
    }
    if (!ctx.acted) return pageResult(call, tab, ctx, 'done', engineText(RT.fillAlready, ctx.language));
    return finish(call, tab, ctx, { startUrl, timedOut: await settle(tab, ctx), done: engineText(RT.fillDone, ctx.language)(filled.length ? filled.join(', ') : engineText(RT.none, ctx.language)), navigated: engineText(RT.fillNavigated, ctx.language) });
  }

  // ---- network ----

  function netLine(record: NetRecord, language: BrowserCall['language']): string {
    const failure = record.failureCode === 'canceled' ? engineText(RT.netCanceled, language) : record.failureCode === 'failed' ? engineText(RT.netFailed, language) : record.failure;
    const state = failure ? engineText(RT.netFailure, language)(failure) : record.status !== undefined ? String(record.status) : engineText(RT.netInProgress, language);
    return `#${record.n} ${record.method} ${state} ${redactNetUrl(record.url).slice(0, 200)}${record.redirects ? engineText(RT.netRedirects, language)(record.redirects) : ''} · ${record.type ?? '?'}${record.mime ? ` · ${record.mime}` : ''}`
      + `${record.ms !== undefined ? ` · ${record.ms}ms` : ''}${record.size !== undefined ? ` · ${formatBytes(record.size)}` : ''}${record.main ? '' : engineText(RT.netSubframe, language)} [id ${record.id}]`;
  }
  async function networkTab(call: BrowserCall, tab: Tab, ctx: AgentContext, action: Extract<BrowserAction, { op: 'network' }>): Promise<BrowserResult> {
    if (action.requestId) {
      const wanted = action.requestId.replace(/^#/, '');
      const record = tab.netById.get(action.requestId) ?? tab.net.find(item => String(item.n) === wanted);
      if (!record) return pageResult(call, tab, ctx, 'refused', engineText(RT.netNotFound, ctx.language));
      const head = [engineText(RT.netNote, ctx.language), netLine(record, ctx.language), engineText(RT.netReqHead, ctx.language), ...headerLines(record.reqHeaders)].join('\n').slice(0, 1500).replace(/[\uD800-\uDBFF]$/, '');
      const response = record.resHeaders ? [engineText(RT.netResHead, ctx.language), ...headerLines(record.resHeaders)].join('\n').slice(0, 1500).replace(/[\uD800-\uDBFF]$/, '') : engineText(RT.netResHeadNone, ctx.language);
      let post = '';
      if (record.post) {
        const masked = redactNetBody(record.post, record.reqHeaders['Content-Type'] ?? record.reqHeaders['content-type'] ?? '', record.postCut === true, networkSecretRedactor(tab));
        post = engineText(RT.netPostHead, ctx.language)(NET_POST_LIMIT / 1024, masked === null ? engineText(RT.netPostMasked, ctx.language) : masked.slice(0, 700).replace(/[\uD800-\uDBFF]$/, ''));
      }
      let body: string;
      if (!(record.doc === tab.doc && record.main && topLocal(tab) && isLocalUrl(record.url))) body = engineText(RT.netBodyLocalOnly, ctx.language);
      else if (record.epoch !== tab.netEpoch) body = engineText(RT.netBodyUnavailable, ctx.language);
      else if (record.failure || record.status === undefined) body = engineText(RT.netBodyNone, ctx.language);
      else if (record.size === undefined) body = engineText(RT.netBodyPending, ctx.language);
      else if (record.size > NET_BODY_FETCH || record.received > NET_BODY_FETCH) body = engineText(RT.netBodyTooBig, ctx.language)(formatBytes(Math.max(record.size, record.received)));
      else if (!NET_TEXT_MIME.test(record.mime ?? '')) body = engineText(RT.netBodyNotText, ctx.language)(record.mime || engineText(RT.netUnknown, ctx.language), formatBytes(record.size));
      else {
        try {
          const revision = secretRevision(tab);
          const got = await cdp(tab, ctx, 'Network.getResponseBody', { requestId: record.id });
          if (record.doc !== tab.doc || revision !== secretRevision(tab)) return pageResult(call, tab, ctx, 'stale', engineText(RT.netBodyUnavailable, ctx.language));
          if (got.base64Encoded === true) body = engineText(RT.netBodyBinary, ctx.language)(formatBytes(Buffer.from(String(got.body ?? ''), 'base64').length));
          else {
            const raw = String(got.body ?? '');
            const masked = redactNetBody(raw, record.mime ?? '', false, networkSecretRedactor(tab));
            if (Buffer.byteLength(raw) > NET_BODY_FETCH) body = engineText(RT.netBodyTooBig, ctx.language)(formatBytes(Buffer.byteLength(raw)));
            else if (masked === null) body = engineText(RT.netBodyMasked, ctx.language);
            else {
              const used = Buffer.byteLength([head, response, post].join('\n')) + 100;
              const room = Math.max(0, Math.min(NET_BODY_SHOW, READ_OUTPUT_BYTES - used));
              const bytes = Buffer.from(masked);
              body = `${engineText(RT.netBodyHead, ctx.language)(bytes.length > room ? formatBytes(room) : '')}${bytes.subarray(0, room).toString('utf8').replace(/�+$/, '')}`;
            }
          }
        } catch (error) {
          if (error instanceof AgentAbort) throw error;
          body = engineText(RT.netBodyUnavailable, ctx.language);
        }
      }
      return pageResult(call, tab, ctx, 'done', [head, response, post, body].filter(Boolean).join('\n'));
    }
    const cursor = action.all ? 0 : tab.netCursors.get(call.sessionId) ?? 0;
    const firstSeq = tab.net[0]?.n ?? tab.netSeq + 1;
    const lost = Math.max(0, firstSeq - 1 - cursor);
    const needle = typeof action.contains === 'string' ? action.contains.toLowerCase() : '';
    const lines: string[] = [];
    let seen = cursor;
    let more = false;
    // Advance only through complete entries fitting the byte budget after reserving space for header and footer.
    let bytes = Buffer.byteLength(engineText(RT.netNote, ctx.language)) + 300;
    for (const record of tab.net) {
      if (record.n <= cursor) continue;
      const hit = (!action.failedOnly || record.failure !== undefined || (record.status ?? 0) >= 400) && (!needle || redactNetUrl(record.url).toLowerCase().includes(needle));
      if (hit) {
        const line = netLine(record, ctx.language);
        const size = Buffer.byteLength(line) + 1;
        if (lines.length >= NET_LIST_LIMIT || bytes + size > READ_OUTPUT_BYTES) { more = true; break; }
        bytes += size;
        lines.push(line);
      }
      seen = record.n;
    }
    // all starts at the beginning of the retained ring and preserves the cursor unless truncated, then advances through displayed entries.
    if (!action.all || more) tab.netCursors.set(call.sessionId, seen);
    const gap = collectionNote(tab.domains, 'Network');
    const notes = [lost > 0 && !action.all ? engineText(RT.netLost, ctx.language)(lost) : '', gap ? engineText(RT.netGap, ctx.language)(gap.since, gap.gaps) : '', more ? (action.all ? engineText(RT.netMoreAll, ctx.language) : engineText(RT.netMore, ctx.language)) : ''].filter(Boolean);
    if (!lines.length) return pageResult(call, tab, ctx, 'done', [engineText(RT.netNote, ctx.language), engineText(RT.netNone, ctx.language), ...notes].join('\n'));
    return pageResult(call, tab, ctx, 'done', [engineText(RT.netNote, ctx.language), ...lines, ...notes].join('\n'));
  }

  // browser/agent-wait.ts implements wait. perform checks framed refs via frameRefsOf first.

  const { waitTab } = createAgentWait<Tab, AgentContext, RefEntry>({ waitSeconds, evalIso, refEntry, callOnRef, isAbort: error => error instanceof AgentAbort, pageResult });

  // User turn

  /** End queued commands, hand the tab to the user and reply immediately. */
  function handoffStart(call: BrowserCall, tab: Tab, ctx: AgentContext, action: Extract<BrowserAction, { op: 'handoff-start' }>): BrowserResult {
    ctx.check();
    if (tab.human) return result(call, 'refused', engineText(RT.humanWaiting, ctx.language), { tabId: tab.info.id });
    // An agent must wait for a taken-over tab to be returned before handing it off again.
    if (tab.info.takeover) return takeoverActiveResult(call, tab);
    for (const controller of [...tab.running]) if (controller !== ctx.controller) controller.abort('handed');
    const reason = String(action.reason ?? '').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
    beginHandoff(tab, { sessionId: call.sessionId, reason, key: attemptKeyOf(call), callId: call.callId }, takeoverDeps);
    void clearFilled(tab);
    humanTurns.add(humanKeyOf(call, tab.info.id));
    if (humanTurns.size > ATTEMPT_LIMIT) humanTurns.delete(humanTurns.values().next().value as string);
    changed(tab);
    return result(call, 'done', engineText(RT.handoffStarted, ctx.language), { tabId: tab.info.id, page: pageOf(tab, ctx) });
  }
  /** Backend turn completion can arrive after request end. Match by conversation and release its handoff (human) or takeover. */
  function handoffEnd(call: BrowserCall, tab: Tab, action: Extract<BrowserAction, { op: 'handoff-end' }>): BrowserResult {
    if (!tab.human && tab.info.takeover?.sessionId === call.sessionId) {
      clearTakeover(tab, 'ended');
      return result(call, 'done', engineText(RT.handoffAbandoned, call.language), { tabId: tab.info.id, handoff: 'ended' });
    }
    if (!tab.human || tab.human.sessionId !== call.sessionId) return result(call, 'refused', engineText(RT.notHumanTurn, call.language), { tabId: tab.info.id });
    const contents = tab.view.webContents;
    const url = contents.isDestroyed() ? tab.info.url : contents.getURL();
    const shown = pageOf(tab); // Redact outgoing URL and title after checking the raw url above.
    let text: string;
    if (action.result === 'done' || action.result === 'agent') {
      // clearHuman invalidates old refs by advancing document and read generations. agent means the user delegated to AI.
      tab.userTurn = false;
      text = engineText(action.result === 'agent' ? RT.handoffToAgent : RT.handoffUserDone, call.language)(shown.url || engineText(RT.blankTab, call.language), shown.title);
      if (isWebUrl(url) && !callAllows(call, url)) text += engineText(RT.handoffOutside, call.language);
    } else text = engineText(RT.handoffAbandoned, call.language);
    clearHuman(tab, 'ended');
    return result(call, 'done', text, { tabId: tab.info.id, page: { url: shown.url, title: shown.title, newErrors: 0 }, handoff: 'ended' });
  }

  // Risky action checks

  // risk-gate.ts implements the checks. Only suspender needs lazy resolution. Other functions are declared earlier or hoisted.
  const { captchaGate, riskGate, gateUpload, buttonClickRisks } = createRiskGate<Tab, AgentContext, RefEntry>({
    riskTokens,
    isWebUrl,
    isLocalUrl,
    redactUrl,
    originOf,
    attemptKeyOf,
    fitImage,
    stepImageSide: STEP_IMAGE_SIDE,
    stepImageBytes: STEP_IMAGE_BYTES,
    stepImageMs: STEP_IMAGE_MS,
    evalIso,
    callOnRef,
    refEntry,
    frameWhere,
    shotPoint,
    rethrowAbort,
    grab,
    requestSuspend: () => suspender.request(),
    within,
    pageResult,
    pageOf,
    result,
  });
  const { typeTab } = createAgentType<Tab, AgentContext, RefEntry>({
    refEntry, cdpAt, callOnRef, evalIso, focusInFrame, focusGuard, keyStroke, input, nameWithin, topNodeOf, glowNode, isFatal, pageResult,
  });
  const chooser = createFileChooser<Tab, AgentContext>({ send: sendOn, refEntry, pageResult, mainFrameId: tab => tab.mainFrameId, frameValid: (tab, frame) => tab.frames.valid(frame), clip });
  const { uploadTab } = createAgentUpload<Tab, AgentContext, RefEntry>({
    pageResult, refEntry, callOnRef, cdpAt, finish, settle, gateUpload, buttonRisks: buttonClickRisks, chooser, aimAt, input, clip, KIND_SCRIPT,
  });

  async function perform(call: BrowserCall, tab: Tab, ctx: AgentContext): Promise<BrowserResult> {
    const action = call.action;
    const contents = tab.view.webContents;
    // Clear the previous call's frame route. targetPoint sets it again for framed refs.
    tab.inputRoute = null;
    if (action.op === 'read' && tab.userTurn) { tab.userTurn = false; changed(tab); }
    const pending = tab.info.dialog;
    if (pending && action.op !== 'dialog' && action.op !== 'console' && action.op !== 'screenshot' && action.op !== 'network' && action.op !== 'close') return pageResult(call, tab, ctx, 'dialog', dialogText(pending, ctx.language));
    if ((tab.userTurn || tab.picking) && ['click', 'type', 'press', 'dialog', 'hover', 'scroll', 'fill', 'upload', 'resize', 'drag', 'evaluate'].includes(action.op)) {
      // Discard any attached approval token to prevent reuse after user intervention.
      if ('grant' in action && action.grant !== undefined) riskTokens.drop(action.grant);
      return pageResult(call, tab, ctx, 'user', engineText(RT.userTouched, ctx.language));
    }
    // Before risk checks require an unchanged frame document and allowed actual origin for framed refs.
    const framedRefs = frameRefsOf(action);
    if (framedRefs.length) {
      const refused = await frameRefGate(call, tab, ctx, framedRefs);
      if (refused) {
        if ('grant' in action && action.grant !== undefined) riskTokens.drop(action.grant);
        return refused;
      }
    }
    if (action.op === 'click' || action.op === 'press' || action.op === 'type' || action.op === 'dialog') {
      const held = await riskGate(call, tab, ctx);
      if (held) return held;
    }
    const startUrl = contents.getURL();
    const stable = async (done: string, navigated: string): Promise<BrowserResult> => finish(call, tab, ctx, { startUrl, timedOut: await settle(tab, ctx), done, navigated });
    const doneText = engineText(RT.sentCheck, ctx.language);
    switch (action.op) {
      case 'read': return readTree(call, tab, ctx);
      case 'screenshot': return shoot(call, tab, ctx);
      case 'console': {
        const cursor = tab.cursors.get(call.sessionId) ?? 0;
        const fresh = tab.entries.filter(entry => entry.seq > cursor);
        tab.cursors.set(call.sessionId, tab.seq);
        const gap = collectionNote(tab.domains, 'Network');
        const gapLine = gap ? `\n${engineText(RT.consoleNetGap, ctx.language)(gap.since, gap.gaps)}` : '';
        if (!fresh.length) return pageResult(call, tab, ctx, 'done', `${engineText(RT.consoleNone, ctx.language)}${gapLine}`);
        return pageResult(call, tab, ctx, 'done', `${fresh.map(entry => `[${entry.level}] ${entry.text}${entry.url ? ` (${entry.url}${entry.line ? `:${entry.line}` : ''})` : ''}`).join('\n')}${gapLine}`);
      }
      case 'devtools': {
        // The agent entry point already handled lookup, tabDenied, queueing and user turn refusal. Window opening shares the UI button handler.
        ctx.check();
        openDevtools(tab);
        return pageResult(call, tab, ctx, 'done', engineText(ENGINE_TEXT.browserDevtoolsOpened, ctx.language));
      }
      case 'navigate': {
        const docBefore = tab.doc;
        if (action.url !== undefined) {
          let url: string;
          try { url = openAddress(action.url, tab.info.folder, Boolean(guest)); } catch (error) { return pageResult(call, tab, ctx, 'refused', describeError(error, ctx.language)); }
          if (!isFileUrl(url) && !callAllows(call, url)) return result(call, 'needs-origin', engineText(RT.needsOrigin, ctx.language)(originOf(url)), { tabId: tab.info.id, origin: originOf(url), url });
          ctx.acted = true;
          tab.opening = url;
          contents.loadURL(url).catch(() => undefined);
        } else if (action.action === 'reload' || action.action === 'reload-hard') { ctx.acted = true; if (action.action === 'reload') contents.reload(); else contents.reloadIgnoringCache(); }
        else if (action.action === 'back' || action.action === 'forward') {
          const history = contents.navigationHistory;
          const back = action.action === 'back';
          if (!(back ? history.canGoBack() : history.canGoForward())) return pageResult(call, tab, ctx, 'refused', back ? engineText(RT.noBack, ctx.language) : engineText(RT.noForward, ctx.language));
          const entry = history.getEntryAtIndex(history.getActiveIndex() + (back ? -1 : 1));
          if (isWebUrl(entry.url) && !callAllows(call, entry.url)) {
            return pageResult(call, tab, ctx, 'refused', engineText(RT.historyBlocked, ctx.language)(back, redactAgentUrl(entry.url).slice(0, 200)));
          }
          ctx.acted = true;
          if (back) history.goBack(); else history.goForward();
        } else return pageResult(call, tab, ctx, 'refused', engineText(RT.navigateNeeds, ctx.language));
        const timedOut = await settle(tab, ctx);
        // Report even a same-URL reload as navigation if a new document committed during the call without another load failure.
        return finish(call, tab, ctx, { startUrl, timedOut, done: engineText(RT.navigateStarted, ctx.language), navigated: engineText(RT.navigated, ctx.language), alwaysNavigated: tab.doc !== docBefore && !tab.loadFailed });
      }
      case 'click': {
        let done: string = doneText;
        let point: { x: number; y: number };
        // Read names only from refs before targeting. Coordinate and selector clicks omit names.
        if (action.ref && action.x === undefined && action.y === undefined) ctx.note.name = await nameWithin(tab, ctx, topNodeOf(refEntry(tab, action.ref)));
        if (action.x !== undefined || action.y !== undefined) {
          if (action.ref || action.selector) return pageResult(call, tab, ctx, 'refused', engineText(RT.oneOfRefSelectorXY, ctx.language));
          const aimed = await aimAtShot(call, tab, ctx, action.x, action.y);
          if ('kind' in aimed) return aimed;
          point = aimed.point;
          done = `${doneText}${engineText(RT.clickedElement, ctx.language)(aimed.line)}`;
        } else {
          const aimed = await aimAt(call, tab, ctx, action.ref, action.selector);
          if ('kind' in aimed) return aimed;
          point = aimed;
        }
        notePoint(tab, ctx, point);
        ctx.acted = true;
        const button = action.button === 'right' ? 'right' : 'left';
        const mask = button === 'right' ? { buttons: 2 } : {};
        for (let count = 1; count <= (action.double ? 2 : 1); count++) {
          await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button, clickCount: count, ...mask });
          await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button, clickCount: count });
        }
        // Highlight ref nodes or a rectangle around coordinate and selector points after release because moves and presses clear Overlay highlights.
        const clickNode = action.x === undefined && action.y === undefined && action.ref ? topNodeOf(refEntry(tab, action.ref)) : undefined;
        if (clickNode !== undefined) glowNode(tab, clickNode); else glowRect(tab, point);
        await noteView(tab, ctx);
        return stable(done, engineText(RT.clickNavigated, ctx.language));
      }
      case 'evaluate': return evaluateTab(call, tab, ctx, action);
      case 'drag': return dragTab(call, tab, ctx, action);
      case 'type': return typeTab(call, tab, ctx, action, stable);
      case 'press': {
        const spec = parseKey(action.key, process.platform === 'darwin');
        if (!spec) return pageResult(call, tab, ctx, 'refused', engineText(RT.keyUnusable, ctx.language)(action.key.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')));
        if (spec.clipboard) return pageResult(call, tab, ctx, 'refused', engineText(RT.clipboardKey, ctx.language));
        if (await focusInFrame(tab, ctx)) return pageResult(call, tab, ctx, 'refused', engineText(RT.frameNoOperate, ctx.language));
        if (spec.text) {
          const unfocused = await focusGuard(tab, ctx, null);
          if (unfocused) return pageResult(call, tab, ctx, 'refused', unfocused);
        }
        ctx.acted = true;
        await keyStroke(tab, ctx, spec);
        return stable(doneText, engineText(RT.keyNavigated, ctx.language));
      }
      case 'dialog': {
        if (!pending) return pageResult(call, tab, ctx, 'refused', engineText(RT.noDialog, ctx.language));
        ctx.acted = true;
        await cdp(tab, ctx, 'Page.handleJavaScriptDialog', { accept: action.accept, ...(typeof action.text === 'string' ? { promptText: action.text } : {}) });
        tab.info.dialog = undefined;
        return stable(engineText(RT.dialogAnswered, ctx.language), engineText(RT.dialogNavigated, ctx.language));
      }
      case 'hover': {
        if (action.ref) ctx.note.name = await nameWithin(tab, ctx, topNodeOf(refEntry(tab, action.ref)));
        const point = await aimAt(call, tab, ctx, action.ref, action.selector);
        if ('kind' in point) return point;
        notePoint(tab, ctx, point);
        const hoverNode = action.ref ? topNodeOf(refEntry(tab, action.ref)) : undefined;
        if (hoverNode !== undefined) glowNode(tab, hoverNode); else glowRect(tab, point);
        await noteView(tab, ctx);
        ctx.acted = true;
        return stable(engineText(RT.hovered, ctx.language), engineText(RT.hoverNavigated, ctx.language));
      }
      case 'scroll': return scrollTab(call, tab, ctx, action);
      case 'fill': return fillTab(call, tab, ctx, action);
      case 'upload': return uploadTab(call, tab, ctx, action);
      case 'network': return networkTab(call, tab, ctx, action);
      case 'wait': return waitTab(call, tab, ctx, action);
      case 'resize': {
        const width = action.width === 'phone' ? PREVIEW_WIDTHS.phone : action.width === 'tablet' ? PREVIEW_WIDTHS.tablet : action.width === 'desktop' ? PREVIEW_WIDTHS.desktop : action.width === 'full' ? null : undefined;
        if (width === undefined) return pageResult(call, tab, ctx, 'refused', engineText(RT.widthChoice, ctx.language));
        ctx.acted = true;
        await applyWidth(tab, width);
        return pageResult(call, tab, ctx, 'done', engineText(RT.widthChanged, ctx.language)(width === null ? engineText(RT.widthFull, ctx.language) : `${width}px`));
      }
      case 'close': {
        if (tab.info.ownerSessionId !== call.sessionId) return pageResult(call, tab, ctx, 'refused', engineText(RT.userTabNoClose, ctx.language));
        closeDialog(tab);
        for (const controller of [...tab.running]) if (controller !== ctx.controller) controller.abort('cancelled');
        removeTab(tab, 'agent');
        send('lair:browser-tab', { id: tab.info.id, closed: true });
        saveTabs(tab.info.projectKey);
        return result(call, 'done', engineText(RT.tabClosed, ctx.language), { tabId: tab.info.id, acted: true });
      }
      default: return pageResult(call, tab, ctx, 'refused', engineText(RT.opNotAllowedHere, ctx.language));
    }
  }

  async function openForAgent(call: BrowserCall, ctx: AgentContext, rawUrl: string): Promise<BrowserResult> {
    let url: string;
    try { url = openAddress(rawUrl, call.folder, Boolean(guest), call.outputFolder); } catch (error) { return result(call, 'refused', describeError(error, ctx.language)); }
    if (!isFileUrl(url) && !callAllows(call, url)) return result(call, 'needs-origin', engineText(RT.needsOrigin, ctx.language)(originOf(url)), { origin: originOf(url), url });
    let tab: Tab;
    try {
      tab = await createTab(call.projectKey, call.outputFolder && isFileUrl(url) && fileInside(url, call.folder) === null ? call.outputFolder : call.folder, url, { owner: call.sessionId, guard: { sessionId: call.sessionId, key: attemptKeyOf(call), origins: callOrigins(call), autoApproveOrigins: call.riskModes?.autoApproveOrigins }, check: () => ctx.check() });
    } catch (error) { if (error instanceof AgentAbort) throw error; return result(call, 'refused', describeError(error, ctx.language)); }
    try { ctx.check(); } catch (error) {
      removeTab(tab);
      send('lair:browser-tab', { id: tab.info.id, closed: true });
      throw error;
    }
    // Keep tabs opened with the agent's keep request after the request ends.
    if (call.action.op === 'open' && call.action.keep === true) tab.info.keep = true;
    ctx.attach(tab);
    send('lair:browser-tab', snapshot(tab));
    const contents = tab.view.webContents;
    const timedOut = await waitOpened({ sleep: ms => ctx.sleep(ms), pollMs: POLL_MS, dialog: () => Boolean(tab.info.dialog), loading: () => contents.isLoading(), url: () => contents.getURL(),
      deadline: ctx.armedAt + AGENT_OP_MS - DOWNLOAD_RESULT_WAIT_MS - PANEL_WAIT_MS - POLL_MS });
    const loading = timedOut && !tab.closed && !contents.isDestroyed();
    const openedText = (tab.loadFailed ? null : openedPendingText(ctx.language, tab.info.id, tab.closed || contents.isDestroyed() ? tab.info.url : contents.getURL(), url)) ?? (loading ? engineText(RT.openedLoading, ctx.language)(tab.info.id) : engineText(RT.opened, ctx.language));
    return finish(call, tab, ctx, { startUrl: '', timedOut: timedOut && !loading, done: openedText, navigated: openedText, alwaysNavigated: true, opened: true });
  }

  async function listForAgent(call: BrowserCall, candidates = false): Promise<BrowserResult> {
    const candidateText = candidates ? await candidatesText(call) : '';
    const mine = [...tabs.values()].filter(tab => tab.info.projectKey === call.projectKey && (tab.info.ownerSessionId === call.sessionId || tab.info.sharedSessionId === call.sessionId));
    const lines = mine.map(tab => tabListLine(tab, snapshot(tab), call, text => redactSecretText(tab, text)));
    // For hidden tabs mention where to find this conversation's group in the tab strip.
    const hint = mine.some(tab => !isVisible(tab)) ? `\n${engineText(RT.findHint, call.language)}` : '';
    const text = lines.length ? `${lines.join('\n')}${hint}` : engineText(RT.noTabs, call.language);
    return { kind: 'browser-result', callId: call.callId, outcome: 'done', text: text8k(candidates ? `${text}\n${redactAgentText(candidateText)}` : text) };
  }

  /** browser_list uses UI candidate discovery and formats the first 10 per list. Check ports against the backend conversation worktree port matching browserTarget().port. */
  async function candidatesText(call: BrowserCall): Promise<string> {
    const found = await candidatesOf(call.projectKey, call.folder, call.port !== undefined ? [call.port] : undefined);
    const sections = ([[RT.candDetected, found.detected], [RT.candPorts, found.ports], [RT.candRecent, found.recent]] as const)
      .filter(([, list]) => list.length)
      .map(([label, list]) => `${engineText(label, call.language)}: ${list.slice(0, 10).map(item => redactAgentUrl(item)).join(', ')}`);
    return sections.length ? sections.join('\n') : engineText(RT.candNone, call.language);
  }

  /** download-cancel uses the UI cancellation function for active downloads on the checked tab. */
  async function downloadCancelForAgent(call: BrowserCall, tab: Tab, ctx: AgentContext): Promise<BrowserResult> {
    ctx.check();
    const stopped = cancelShownDownload(tab);
    return pageResult(call, tab, ctx, 'done', engineText(stopped ? RT.dlCancelSent : RT.dlCancelNone, ctx.language));
  }

  /** board-shot captures the checked tab as an original PNG board card without reselecting a visible tab. */
  async function boardShotForAgent(call: BrowserCall, tab: Tab, ctx: AgentContext, boardId: string): Promise<BrowserResult> {
    ctx.check();
    if (!agentBoardSink) return pageResult(call, tab, ctx, 'refused', engineText(RT.boardNone, ctx.language));
    const pending = tab.info.dialog;
    if (pending) return pageResult(call, tab, ctx, 'dialog', dialogText(pending, ctx.language));
    const image = await grab(tab);
    if (image.isEmpty()) return pageResult(call, tab, ctx, 'refused', engineText(RT.emptyCapture, ctx.language));
    const size = image.getSize(Math.max(1, ...image.getScaleFactors()));
    const original = await encodePng(image);
    ctx.check();
    try {
      const added = await agentBoardSink(boardId, { original, thumb: null, pxW: size.width, pxH: size.height }, call.sentFrom, call.callId);
      if (!added) return pageResult(call, tab, ctx, 'refused', engineText(RT.boardNone, ctx.language));
      if ('refused' in added) return pageResult(call, tab, ctx, 'refused', engineText(added.refused, ctx.language));
      return pageResult(call, tab, ctx, 'done', engineText(RT.boardShotAdded, ctx.language)(added.cardId));
    } catch (error) {
      return pageResult(call, tab, ctx, 'refused', engineText(RT.boardShotFailed, ctx.language)((error as Error)?.message ?? String(error)));
    }
  }

  /** Open detached developer tools for the tab from the UI button or browser_console devtools. */
  function openDevtools(tab: Tab): void {
    tab.view.webContents.openDevTools({ mode: 'detach' });
  }

  /** Cancel active tab downloads and return whether there were any. */
  function cancelShownDownload(tab: Tab): boolean {
    const shown = tab.info.download;
    if (shown?.state !== 'progress') return false;
    for (const download of tab.dls) if (download.id === shown.id) { try { download.item.cancel(); } catch { /* Already finished. */ } }
    return true;
  }

  /** Preview URL candidates shared by browser-candidates and browser_list. */
  async function candidatesOf(projectKey: string, folder: string, ports?: number[]): Promise<PreviewCandidates> {
    const bases = [...new Set((ports ?? []).filter(value => Number.isInteger(value) && value >= 1024 && value <= 65526))].slice(0, PROBE_BASES);
    // Guest ports belong to the host. Skip local probes and offer only the first port in the group.
    const range = guest ? [] : bases.flatMap(base => Array.from({ length: 10 }, (_item, index) => base + index));
    const open = guest ? bases : await Promise.all(range.map(async port => (await probePort(port)) ? port : 0));
    const found = [...detected.values()].filter(item => withinPath(projectKey, item.folder) || (folder && withinPath(folder, item.folder))).sort((a, b) => b.at - a.at)
      .flatMap(item => item.urls);
    return { detected: [...new Set(found)].slice(0, DETECTED_LIMIT), ports: open.filter(Boolean).map(port => `http://localhost:${port}`), recent: [...record(projectKey).recent] };
  }

  // End-of-turn cleanup

  // createTurnTidy in tab-tidy.ts takes parking and boardAreas directly and a getter for the reassigned lastShow.
  const { planTurnTidy, runTidy, makeRoom } = createTurnTidy<Tab>({
    tabs,
    liveAttempts,
    lastTabs,
    riskTokens,
    lastShow: () => lastShow,
    parking,
    boardAreas,
    isVisible,
    isWebUrl,
    tabStore,
    removeTab,
    send,
    saveTabs,
  });

  // Subscribe to storage mode changes from the single local persistence owner.

  /** Switch only when idle with no registered, queued or running agent calls, including calls awaiting tab creation. */
  const storageIdle = (): boolean => !switching && agentCalls === 0 && ![...tabs.values()].some(tab => tab.run !== null || tab.running.size > 0);
  async function applyStorageMode(next: BrowserStorageMode): Promise<void> {
    if (next === mode) return;
    switching = true;
    const reopen = new Map<string, { folders: string[]; urls: string[]; active: number; pins: number[] }>();
    try {
      // Wait for reviving tabs in creating before closing them too.
      await Promise.allSettled([...creating, ...restoring.values()]);
      // Preserve user tab URLs and the active visible tab per project. Back history and unfinished input are lost.
      // Include suspended tabs by recorded URL. Preserve logical order and pins but never transfer sharing grants.
      for (const tab of [...tabs.values()].sort((a, b) => (a.info.order ?? 0) - (b.info.order ?? 0))) {
        if (tab.info.ownerSessionId) continue;
        // Prefer opening during loads because getURL() may still return about:blank or the previous URL.
        const contents = tab.view.webContents;
        const live = tab.suspended || contents.isDestroyed() ? '' : contents.getURL();
        const address = tab.opening ?? (isWebUrl(live) || isFileUrl(live) ? live : tab.info.url);
        const item = reopen.get(tab.info.projectKey) ?? { folders: [], urls: [], active: -1, pins: [] };
        if (tab.shown) item.active = item.urls.length;
        if (tab.info.pinned) item.pins.push(item.urls.length);
        item.folders.push(tab.info.folder);
        item.urls.push(isWebUrl(address) || isFileUrl(address) ? address : '');
        reopen.set(tab.info.projectKey, item);
      }
      // Close all tabs including agent tabs, releasing shared refs, allowed origins and user turns.
      for (const tab of [...tabs.values()]) {
        closeDialog(tab);
        for (const controller of [...tab.running]) controller.abort('cancelled');
        tab.guard = null;
        removeTab(tab);
        send('lair:browser-tab', { id: tab.info.id, closed: true });
      }
      mode = next;
      // Reopen within limits using new storage. createTab attaches via host() to any separate window.
      for (const [projectKey, item] of reopen) {
        const scope = scopeKey(projectKey);
        let active: Tab | null = null;
        for (const [index, url] of item.urls.entries()) {
          try {
            const created = await createTab(projectKey, item.folders[index], url, { restoring: true, reopen: true });
            if (index === item.active) active = created;
            if (item.pins.includes(index)) tabStore.setPinned(created, true);
            send('lair:browser-tab', snapshot(created));
          } catch (error) {
            log(`저장 공간을 바꾸며 미리보기 탭을 다시 열지 못했어 · ${(error as Error)?.message ?? error}`);
            // Keep failed URLs on the restore list.
            const left = unrestored.get(scope) ?? [];
            if (isWebUrl(url) && !left.includes(url)) unrestored.set(scope, [...left, url]);
          }
        }
        if (active && !active.closed) { active.info.lastUsed = Date.now(); changed(active); }
      }
    } finally {
      switching = false;
      for (const projectKey of reopen.keys()) saveTabs(projectKey);
      scheduleRelayout();
      suspender.request();
    }
  }
  const leaveStorage = [storage.gate(storageIdle), storage.subscribe(applyStorageMode)];

  const browser: PreviewBrowser = {
    async tabs(projectKey, options) {
      if (options?.restore !== false) await restore(projectKey, projectKey);
      return tabStore.list(projectKey).map(snapshot);
    },
    // Used for remote reads.
    allTabs() { return [...tabs.values()].map(snapshot); },
    hasUsableTab(call) {
      for (const tab of tabs.values()) if (tabUsable(call, tab)) return true;
      return false;
    },
    open: openTab,
    async navigate(tabId, target) {
      const tab = find(tabId);
      await revive(tab); // Revive suspended tabs under the same ID first.
      touch(tab);
      const contents: WebContents = tab.view.webContents;
      tab.info.notice = undefined;
      tab.loadFailed = false;
      // Attribute this UI-initiated visit to the user.
      if (!('action' in target) || target.action !== 'stop') { tab.nextMark = userMark(tab); tab.nextMarkAt = Date.now(); }
      if (!('action' in target)) {
        const url = openAddress(target.url, tab.info.folder, Boolean(guest));
        rememberRecent(tab.info.projectKey, url);
        tab.opening = url;
        openTyped(contents, url, target.focus === true);
      } else navigateAction(contents, target, () => { tab.nextMark = null; });
      changed(tab);
    },
    async close(tabId) {
      const tab = find(tabId);
      // Remember web URLs closed by the user, including AI tabs, for reopening as new user tabs. Exclude app cleanup such as storage switches and popup dismissal.
      const contents = tab.view.webContents;
      const address = tab.opening ?? (tab.suspended ? tab.info.url : contents.isDestroyed() ? '' : contents.getURL());
      if (isWebUrl(address) || isFileUrl(address) || address === '' || address === 'about:blank') tabStore.rememberClosed(tab, isWebUrl(address) || isFileUrl(address) ? address : '');
      removeTab(tab, 'user');
      send('lair:browser-tab', { id: tab.info.id, closed: true });
      saveTabs(tab.info.projectKey);
    },
    async pin(tabId, on) { tabStore.setPinned(find(tabId), on); },
    async mute(tabId, on) {
      const tab = find(tabId);
      const contents = tab.view.webContents;
      // For suspended tabs update only the record and apply mute on revival.
      if (!tab.suspended) {
        if (contents.isDestroyed()) return;
        contents.setAudioMuted(on);
      }
      if (on) tab.info.muted = true; else delete tab.info.muted;
      changed(tab);
    },
    async move(tabId, toIndex) { tabStore.move(find(tabId), toIndex); },
    async duplicate(tabId) {
      const source = find(tabId);
      const contents = source.view.webContents;
      // Duplicate suspended tabs from the recorded URL without reviving the original view.
      const address = source.opening ?? (source.suspended ? source.info.url : contents.isDestroyed() ? '' : contents.getURL());
      // Reuse normal opening for URL permissions and tab limits. Duplicating an agent tab also creates a user tab.
      const opened = await openTab(source.info.projectKey, source.info.folder, isWebUrl(address) || isFileUrl(address) ? address : '');
      const created = tabs.get(opened.id);
      if (!created) return opened;
      tabStore.move(created, (source.info.order ?? 0) + 1);
      // Duplicates inherit user zoom.
      if (!sameZoom(source.userZoom, 1)) await setUserZoom(created, source.userZoom);
      return snapshot(created);
    },
    async reopenClosed(projectKey, folder) {
      const entry = tabStore.takeClosed(projectKey);
      if (!entry) return null;
      let opened: PreviewTab;
      try { opened = await openTab(projectKey, entry.folder ?? folder, entry.url); } catch (error) { tabStore.returnClosed(projectKey, entry); throw error; }
      const created = tabs.get(opened.id);
      if (!created) return opened;
      if (entry.pinned) tabStore.setPinned(created, true);
      tabStore.move(created, entry.index);
      return snapshot(created);
    },
    setPanelActive(active) { panelActive = active === true && !disposed; },
    zoomActivePanel(step, auxOnly) {
      // browser/zoom-target.ts prioritizes the focused separate window's tab even if UI notifications lag.
      const auxFront = aux !== null && aux.ready && !aux.win.isDestroyed() && aux.win.isFocused();
      const shown = disposed || (auxOnly && !auxFront) ? undefined : zoomTargetTab(tabs.values(), panelActive || auxFront, host() === window ? window : null);
      if (!shown) return auxOnly && auxFront ? null : false;
      void setUserZoom(shown, stepZoom(shown.userZoom, step));
      return true;
    },
    show(tabId, bounds, gen) {
      // Ignore late messages from a previous surface before moving. Accept missing generations.
      if (gen !== undefined && gen !== surfaceGen) return;
      // Save the latest request for placement after revival and suspension protection of the last show target.
      const covered = bounds?.covered === true;
      if (!covered || lastShow.tabId !== tabId) showGen++;
      lastShow = { tabId, ...(bounds ? { bounds } : {}), ...(gen !== undefined ? { gen } : {}) };
      // Apply host webContents zoom once without multiplying by display scaleFactor again.
      const target = host();
      const zoom = target.isDestroyed() ? 1 : screenContentsOf(target).getZoomFactor();
      const shown = tabId ? tabs.get(tabId) : undefined;
      const x = bounds ? Math.round(bounds.x * zoom) : 0;
      const y = bounds ? Math.round(bounds.y * zoom) : 0;
      const width = bounds ? Math.round(bounds.width * zoom) : 0;
      const height = bounds ? Math.round(bounds.height * zoom) : 0;
      const visible = Boolean(shown && bounds && width >= 1 && height >= 1);
      for (const tab of tabs.values()) {
        if (tab.suspended) continue;
        if (visible && tab === shown) {
          const wasShown = tab.shown;
          tab.shown = true;
          tab.covered = covered;
          tab.parked = false;
          tab.emuRetry = false;
          tab.lastBounds = { x, y, width, height };
          // Clear emulation on hidden-to-visible transitions regardless of emulated because timed-out requests can apply late. Skip repeated show calls for visible tabs.
          if (!wasShown || tab.emulated) clearEmulation(tab); // clearEmulation also handles placement.
          else applyLayout(tab);
          setViewVisible(tab, true);
          if (!wasShown && !target.isDestroyed()) target.contentView.addChildView(tab.view);
          tab.lastSize = { width, height };
          lastPlaceholder = tab.lastSize;
          tabStore.shown(tab); // Last use time and last active tab per window.
        } else {
          // End picking on displaced visible tabs. Keep tabs running commands or picking in the corner parked.
          if (tab.picking && tab.shown) endPick(tab);
          if (tab.shown) touch(tab); // Count the minimum suspension delay from last visibility.
          tab.shown = false;
          // Keep hidden tabs parked during remote image leases as in unpark.
          if (tab.parked && (tab.active > 0 || tab.picking || tab.remoteLease)) parkCorner(tab);
          else { tab.parked = false; setViewVisible(tab, false); }
        }
      }
      if (visible && shown?.suspended && !shown.reviving) {
        void revive(shown).catch(() => undefined); // reviveNow reports failures through tab notifications.
      }
      suspender.request();
    },
    async cover(tabId, surfaceAt) {
      if (surfaceAt !== undefined && surfaceAt !== surfaceGen) return null;
      const tab = find(tabId);
      const gen = ++showGen;
      const surfaceBefore = surfaceGen;
      try {
        // If occlusion changed during revival capture only the latest request.
        if (tab.reviving) await tab.reviving;
        if (tab.suspended || gen !== showGen || surfaceBefore !== surfaceGen) return null;
        const image = await coverImage(tab);
        if (showGen === gen && surfaceGen === surfaceBefore && !image.isEmpty()) return `data:image/jpeg;base64,${image.toJPEG(70).toString('base64')}`;
      } catch { /* Return null if capture fails. */ }
      return null;
    },
    remoteCapture,
    remoteInput,
    remotePickAt,
    remoteBoardShot(tabId, rect) {
      const tab = find(tabId);
      if (tab.closed) throw tabMissingError();
      return tabBoardShot(tab, rect);
    },
    downloadFile,
    remoteViewEnd,
    async console(tabId) {
      const tab = find(tabId);
      return tab.entries.map(entry => ({ ...entry }));
    },
    async answerDialog(tabId, accept, text) {
      const tab = find(tabId);
      await tab.view.webContents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept, ...(typeof text === 'string' ? { promptText: text } : {}) });
    },
    async continueCertificate(tabId) {
      const tab = find(tabId);
      const pending = tab.info.certificate;
      if (!pending) return;
      tab.allowedCertificates.add(new URL(pending.url).origin);
      tab.info.certificate = undefined;
      tab.view.webContents.loadURL(pending.url).catch(() => undefined);
      changed(tab);
    },
    // Clear only the current shared or project partition. Preserve storage from previous modes.
    // Skip clearing during switching or on confirmed mode mismatch. Check and select the target in the same turn.
    async clearData(projectKey, expected) {
      if (switching || (isBrowserStorageMode(expected) && expected !== mode)) return false;
      const partition = partitionOf(projectKey);
      // Pin the partition at start, invalidate persistent and one-time grants and pending requests, and notify other windows sharing it. Generation checks discard late replies.
      shared.invalidatePermissions(partition);
      await options.sessions.clearData(partition);
      return true;
    },
    storageMode() { return storage.mode(); },
    setStorageMode(next) {
      if (!isBrowserStorageMode(next)) return Promise.reject(new Error('invalid storage mode'));
      return storage.set(next);
    },
    async devtools(tabId) { const tab = find(tabId); await revive(tab); openDevtools(tab); },
    async downloadCancel(tabId) { cancelShownDownload(find(tabId)); },
    async downloadShow(tabId) {
      const download = find(tabId).info.download;
      if (download?.state === 'done' && download.path) shell.showItemInFolder(download.path);
    },
    async openExternal(tabId) {
      const tab = find(tabId);
      const url = tab.suspended ? tab.info.url : tab.view.webContents.getURL();
      if (isWebUrl(url)) await shell.openExternal(url);
    },
    candidates: candidatesOf,
    async pick(tabId, on) {
      const tab = find(tabId);
      if (on) { await revive(tab); await startPick(tab); } else endPick(tab);
    },
    async area(tabId, on) {
      const tab = find(tabId);
      if (!on) { endPick(tab); return; }
      await revive(tab);
      // Replace active element picking silently to preserve UI state.
      if (tab.picking) {
        endPick(tab, true);
        await tab.view.webContents.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: 'window.__lairPick && window.__lairPick.stop()' }]).catch(() => undefined);
      }
      await startPick(tab, areaScript());
    },
    async boardCapture() {
      // After the UI opens the browser panel, briefly await a visible tab and capture without parking.
      return await queueBoardShot(await waitVisibleTab());
    },
    async boardArea(done) {
      const tab = await waitVisibleTab();
      // Replace element picking silently and cancel any previous board area selection.
      if (tab.picking) {
        endPick(tab, true);
        await tab.view.webContents.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: 'window.__lairPick && window.__lairPick.stop()' }]).catch(() => undefined);
      }
      boardAreas.set(tab, done);
      try { await startPick(tab, areaScript()); }
      catch (error) { boardAreas.delete(tab); throw error; }
    },
    async setWidth(tabId, width) {
      const tab = find(tabId);
      if (width !== null && !WIDTHS.includes(width)) throw new Error(t('desktopBrowser.error.widthChoice'));
      await applyWidth(tab, width);
    },
    async imageBytes(source) {
      if ('tabId' in source) return source.rect ? remoteCrop(find(source.tabId), source.rect) : captureTab(find(source.tabId));
      const match = /^data:image\/(?:jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(source.dataUrl);
      if (!match || match[1]!.length > Math.ceil(DATA_IMAGE_BYTES / 3) * 4) throw imageAttachError('tooBig');
      const bytes = Buffer.from(match[1]!, 'base64');
      if (!bytes.length || bytes.length > DATA_IMAGE_BYTES) throw imageAttachError('tooBig');
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) throw imageAttachError('unreadable');
      return new Uint8Array(fitImage(image, ATTACH_IMAGE_SIDE).toPNG());
    },
    noteDetected(event) {
      let url: string;
      try { url = normalizeAddress(event.url); } catch { return; }
      if (!isLocalUrl(url)) return;
      const item = detected.get(event.terminalId) ?? { folder: event.folder, urls: [], at: 0 };
      item.folder = event.folder;
      item.at = Date.now();
      item.urls = [url, ...item.urls.filter(value => value !== url)].slice(0, DETECTED_PER_TERMINAL);
      detected.delete(event.terminalId);
      detected.set(event.terminalId, item);
      if (detected.size > DETECTED_TERMINALS) detected.delete(detected.keys().next().value as string);
      relayDetected(send, options.libraryEvent, { terminalId: event.terminalId, folder: event.folder, url });
    },
    async share(tabId, sessionId) {
      const tab = find(tabId);
      if (tab.info.ownerSessionId) throw new Error(t('desktopBrowser.error.agentTabShare'));
      // Finish enabling Network collection before sharing and the first agent command.
      if (sessionId) {
        // Revive suspended tabs first because they lack a debugger. If revive throws, sharing stays unchanged.
        await revive(tab);
        if (tab.closed) return;
        const ready = await tab.domains.acquire('Network', 'agent');
        if (tab.closed) return;
        if (!ready) {
          // Restore the newly added reason to match unchanged sharing. Only log restoration failures.
          syncAgentNetwork(tab).catch(error => log(`미리보기 Network 되돌리기 실패 · ${(error as Error)?.message ?? error}`));
          throw new Error(t('desktopBrowser.error.networkUnavailable'));
        }
      }
      const before = tab.info.sharedSessionId;
      if (sessionId) tab.info.sharedSessionId = sessionId; else delete tab.info.sharedSessionId;
      if (before !== tab.info.sharedSessionId) unshare(tab);
      // Reconcile with current state even after intervening share calls. Disable if unshared and unowned.
      await syncAgentNetwork(tab);
      changed(tab);
    },
    async takeover(tabId, on) {
      const tab = find(tabId);
      if (on) { await startTakeover(tab); return; }
      if (tab.human) clearHuman(tab, 'returned');
      clearTakeover(tab, 'returned');
    },
    async keep(tabId, on) {
      const tab = find(tabId);
      if (!tab.info.ownerSessionId) throw new Error(t('desktopBrowser.error.keepNotAgentTab'));
      if (Boolean(tab.info.keep) === on) return;
      if (on) tab.info.keep = true; else delete tab.info.keep;
      changed(tab);
    },
    async dismissBlocked(tabId, id) {
      const tab = tabs.get(tabId);
      if (tab && !tab.closed && tab.info.blocked?.id === id) {
        delete tab.info.blocked;
        changed(tab);
      }
    },
    allowBlockedOrigin,
    thumb: thumbOf,
    ...createNavHistoryMethods({ find }),
    copyView(tabId) {
      const tab = tabs.get(tabId);
      return tab && !tab.closed ? copyViewOf(tab) : null;
    },
    async zoom(tabId, step) {
      const tab = find(tabId);
      await setUserZoom(tab, stepZoom(tab.userZoom, step));
    },
    async find(tabId, text, options) { startFinding(find(tabId), text, options); },
    async stopFind(tabId) { stopFinding(find(tabId), false, 'local'); },
    remotePage: remotePageOf(find, holdRemote),
    async pageAction(tabId, token, action) { return await runPageAction(find(tabId), token, action); },
    async print(tabId, silent) {
      const tab = find(tabId);
      if (!printable(tab)) throw new Error(t('desktopBrowser.error.printUnavailable'));
      return silent ? printNow(tab, true) : void printNow(tab);
    },
    savePdf: async tabId => await savePdfOf(find(tabId)),
    async answerPermission(tabId, id, answer) {
      const tab = find(tabId);
      // Recheck before applying answers. Deny all pending prompts on suspension or close. Accept answers during AI control too.
      if (tab.closed || tab.suspended) permissions.reset(tab.info.id); // After clearing, answer throws stale. IPC silently handles local user calls.
      permissions.answer(tab.info.id, id, answer);
    },
    async sitePermissions(projectKey) { return permissions.list(partitionOf(projectKey)); },
    async removeSitePermission(projectKey, origin, kind) { shared.removePermission(partitionOf(projectKey), origin, kind); },
    ...createLibraryMethods({
      downloadList,
      historyStore,
      bookmarkStore,
      scopeKey,
      pruneRecent: (projectKey, keep) => tabStore.pruneRecent(projectKey, keep),
      send: librarySend,
      isDisposed: () => disposed,
    }),
    // Accept vault requests only from local UI users and reject guest windows.
    async vaultList(projectKey) {
      vaultGuard();
      return await vault.list(partitionOf(projectKey));
    },
    async vaultDelete(projectKey, ids) {
      vaultGuard();
      const partition = partitionOf(projectKey);
      await vault.remove(partition, ids);
      refreshLogins(partition);
    },
    async vaultForget(projectKey, origins) {
      vaultGuard();
      const partition = partitionOf(projectKey);
      await vault.forget(partition, origins);
      refreshLogins(partition);
    },
    async vaultFill(tabId, id, part = 'login') {
      vaultGuard();
      // This handler alone initiates user fills, so set actor here and ignore caller values.
      const tab = find(tabId);
      const done = part === 'code' ? await autofill.fillCode(tab, id, 'human') : await autofill.fillLogin(tab, id, 'human');
      if (!done.ok) throw new Error(autofill.failedText(done.code));
    },
    // Two-factor code and profile calls come from local UI users only.
    async vaultCode(projectKey, input, filePath) {
      vaultGuard();
      // Cancel the previous request and proceed without returning busy. Save this generation and recheck just before writing.
      cancelCodeRegistration();
      const gen = codeGen;
      const partition = partitionOf(projectKey);
      try {
        await vault.load(partition);
        const item = input.itemId !== undefined ? vault.find(partition, input.itemId) : null;
        if (input.itemId !== undefined && !item) return { ok: false, reason: 'not-found' };
        let tab: Tab | null = null;
        if (input.tabId !== undefined) {
          try { tab = find(input.tabId); } catch { return { ok: false, reason: 'bad-origin' }; }
          if (tab.partition !== partition) return { ok: false, reason: 'bad-origin' };
          codeTabId = tab.info.id;
        }
        // Use the selected entry's origin, matching the displayed origin if provided. Otherwise use the current top-level HTTP or HTTPS origin
        // and require it to match the displayed origin.
        let origin = item?.origin ?? '';
        if (item) {
          if (input.origin !== undefined && input.origin !== item.origin) return { ok: false, reason: 'changed' };
        } else {
          origin = tab ? await autofill.topOrigin(tab) : '';
          if (!isStorableOrigin(origin)) return { ok: false, reason: 'bad-origin' };
          if (input.origin !== origin) return { ok: false, reason: 'changed' };
        }
        if (gen !== codeGen) return { ok: false, reason: 'cancelled' };
        let text: string;
        if (input.source === 'text') {
          text = input.text ?? '';
        } else {
          let outcome: Awaited<ReturnType<typeof qrReader.fromFile>>;
          if (input.source === 'tab') {
            if (!tab || tab.closed || tab.suspended) return { ok: false, reason: 'no-qr' };
            const shown = await autofill.topOrigin(tab);
            // After awaiting, verify current registration before a canceled operation can touch the QR worker slot.
            if (gen !== codeGen) return { ok: false, reason: 'cancelled' };
            // Recheck origin just before capture and skip reading if it changed.
            if (!item && shown !== origin) return { ok: false, reason: 'changed' };
            const image = await captureForQr(tab);
            if (gen !== codeGen) return { ok: false, reason: 'cancelled' };
            outcome = image ? await qrReader.fromImage(image) : { ok: false, reason: 'no-qr' };
          } else {
            const options = {
              title: t('desktopBrowser.code.openTitle'),
              properties: ['openFile' as const],
              filters: [{ name: t('desktopBrowser.code.imageFilter'), extensions: ['png', 'jpg', 'jpeg'] }],
            };
            const owner = host();
            const chosen = filePath ? { canceled: false, filePaths: [filePath] } : owner.isDestroyed() ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(owner, options);
            const picked = chosen.filePaths[0];
            if (chosen.canceled || !picked || gen !== codeGen) return { ok: false, reason: 'cancelled' };
            outcome = await qrReader.fromFile(picked);
          }
          if (!outcome.ok) return { ok: false, reason: outcome.reason === 'failed' ? 'no-qr' : outcome.reason };
          // Accept only otpauth QR URLs. Reject bare keys.
          if (!/^otpauth:\/\//i.test(outcome.text.trim())) return { ok: false, reason: 'not-totp' };
          text = outcome.text;
        }
        const parsed = parseTotp(text);
        if (!parsed.ok) return { ok: false, reason: parsed.reason };
        // Before saving recheck the origin for tab QR codes. Skip writes on generation change from cancellation, replacement or tab close.
        // Recheck valid inside the save function after encryption and queueing, immediately before mutation.
        const nowOrigin = tab && !item ? await autofill.topOrigin(tab) : origin;
        if (gen !== codeGen) return { ok: false, reason: 'cancelled' };
        if (nowOrigin !== origin) return { ok: false, reason: 'changed' };
        const saved = await vault.saveCode(partition, { ...(item ? { itemId: item.id } : { origin }), username: input.username || parsed.account, config: parsed.config,
          valid: () => gen === codeGen });
        if (!saved.ok) return { ok: false, reason: saved.reason === 'too-long' ? 'save-failed' : saved.reason };
        refreshLogins(partition);
        return { ok: true, id: saved.id, issuer: parsed.issuer, account: parsed.account };
      } finally {
        if (gen === codeGen) codeTabId = null;
      }
    },
    async vaultCodeCancel() {
      vaultGuard();
      cancelCodeRegistration();
    },
    async vaultCodeRemove(projectKey, id) {
      vaultGuard();
      const partition = partitionOf(projectKey);
      const removed = await vault.removeCode(partition, id);
      refreshLogins(partition);
      if (!removed) throw new Error(t('desktopBrowser.vault.removeFailed'));
    },
    async vaultCodeCopy(projectKey, id) {
      vaultGuard();
      const partition = partitionOf(projectKey);
      await vault.load(partition);
      const item = vault.find(partition, id);
      if (!item || !item.code) return { ok: false };
      const revealed = await vault.revealCode(partition, id, item.rev);
      if (!revealed.ok) return { ok: false };
      // User-directed export cannot revoke copies retained by other clipboard managers or history.
      // Omit Windows history and cloud exclusion formats because Electron cannot write them alongside text. writeBuffer replaces prior contents.
      // Leave the Linux primary selection untouched.
      const code = totpCode(revealed.config, Date.now());
      // Share the copy generation and one 60-second timer across windows to prevent stale timers clearing identical text copied elsewhere.
      const generation = shared.copy.begin();
      await clipboard.writeText(code);
      if (disposed || !shared.copy.current(generation)) return { ok: true };
      // After 60 seconds try clearing only the same copy with matching text. Recheck generation after Electron 44's asynchronous read.
      shared.copy.later(() => {
        if (!shared.copy.current(generation)) return;
        void clipboard.readText().then(text => {
          if (shared.copy.current(generation) && text === code) return clipboard.clear();
          return undefined;
        }).catch(() => undefined);
      }, 60_000);
      return { ok: true };
    },
    ...createVaultProfileMethods({ vault, partitionOf, vaultGuard, refreshLogins }),
    // Track browser login import in creating so storage switching waits for completion.
    ...createBrowserImportMethods({
      dataDirectory, vault, vaultGuard, partitionOf, refreshLogins, log, isSwitching: () => switching, isShared: () => mode === 'shared',
      hold: work => { creating.add(work); void work.finally(() => creating.delete(work)); }, sessionOf: partition => session.fromPartition(partition),
      pickWindow: host, sweep: !guest,
    }),
    async profileFillPreview(tabId, profileId) {
      vaultGuard();
      return await autofill.profileFillPreview(find(tabId), profileId);
    },
    async profileFill(tabId, planId, section, on) {
      vaultGuard();
      return await autofill.profileFill(find(tabId), planId, section, on);
    },
    async loginAnswer(tabId, offerId, answer) {
      vaultGuard();
      const tab = find(tabId);
      const done = await loginCapture.answer(tab.info.id, offerId, answer);
      refreshLogins(tab.partition);
      if (done === 'gone') throw new Error(t('desktopBrowser.vault.gone'));
      if (done !== 'saved' && done !== 'skipped' && done !== 'never') throw new Error(SAVE_FAILED[done]());
    },
    async loginStates(offersOnly) {
      vaultGuard();
      const states: PreviewLoginState[] = [];
      for (const tab of tabs.values()) {
        if (tab.closed) continue;
        const state = loginState(tab, offersOnly);
        // Record the value returned to the UI as last sent to suppress duplicate events.
        if (!offersOnly) loginSent.set(tab.info.id, JSON.stringify(state));
        states.push(state);
      }
      return states;
    },
    forget(message) {
      const sessions = new Set(message.sessionIds);
      for (const [key, attempt] of attempts) if ([...sessions].some(id => key.startsWith(`${id}|`))) abortAttempt(attempt);
      // Clear live conversation attempts and cancel agent downloads. done removes partial files and refreshes the list before disposal.
      for (const [key, live] of liveAttempts) if (sessions.has(live.sessionId)) liveAttempts.delete(key);
      riskTokens.clear(record => sessions.has(record.attempt.split('|')[0] ?? ''));
      agentDownloads.cancelAgentDownloads(entry => sessions.has(entry.sessionId));
      agentDownloads.retireLists(key => [...sessions].some(id => key.startsWith(`${id}|`)));
      for (const tab of [...tabs.values()]) {
        if (tab.info.sharedSessionId && sessions.has(tab.info.sharedSessionId)) {
          closeDialog(tab);
          delete tab.info.sharedSessionId;
          unshare(tab);
          void syncAgentNetwork(tab);
          changed(tab);
          continue;
        }
        const owner = tab.info.ownerSessionId;
        if (!owner) continue;
        if (!sessions.has(owner) && !message.folders.some(folder => withinPath(folder, tab.info.folder)) && !message.projectKeys.includes(tab.info.projectKey)) continue;
        closeDialog(tab);
        for (const controller of [...tab.running]) controller.abort('cancelled');
        removeTab(tab);
        send('lair:browser-tab', { id: tab.info.id, closed: true });
      }
      // Also clear close events just added by tab cleanup.
      agentEvents.forget(id => sessions.has(id));
    },
    async agent(call) {
      if (disposed) return result(call, 'refused', engineText(RT.noWindow, call.language));
      if (generation === null) generation = call.generation;
      else if (generation !== call.generation) return result(call, 'cancelled', engineText(RT.hostRestarted, call.language));
      const key = attemptKeyOf(call);
      const action: BrowserAction = call.action;
      // Backend handoff-end can arrive after request completion, so skip the finished-attempt check.
      if (action.op !== 'handoff-end' && (getAttempt(key).aborted || cancelledCalls.has(call.callId))) return result(call, 'cancelled', engineText(RT.attemptEnded, call.language));
      if (action.op !== 'handoff-end') {
        liveAttempts.set(key, { sessionId: call.sessionId, turnId: call.turnId, attemptId: call.attemptId, agentDownloads: call.agentDownloads === true });
      }
      if (liveAttempts.size > ATTEMPT_LIMIT) liveAttempts.delete(liveAttempts.keys().next().value as string);
      if (action.op === 'list') return execute(call, null, () => listForAgent(call, action.candidates === true));
      if (action.op === 'downloads') return execute(call, null, ctx => agentDownloads.downloadsForAgent(call, ctx, downloadWait(action)));
      if (action.op === 'open') { const url = action.url; return execute(call, null, ctx => openForAgent(call, ctx, url)); }
      const tab = tabs.get(action.tabId);
      if (!tab) {
        if (action.op === 'handoff-end') return result(call, 'refused', engineText(RT.handoffTabClosed, call.language), { handoff: 'closed' });
        return result(call, 'refused', unusableTabText(closedTabs, call, action.tabId));
      }
      // For a different attempt key or missing takeover record, return the tab and proceed normally with origin checks below.
      if (action.op !== 'handoff-end' && tabUsable(call, tab) && takeoverStale(tab, key)) clearTakeover(tab, 'taken');
      // Skip all actions including reads during user takeover. Report takeover only for tabs available to this conversation.
      if (tab.info.takeover && tabUsable(call, tab) && takeoverBlocks(action.op)) return takeoverActiveResult(call, tab);
      const denied = tabDenied(call, tab);
      if (denied) return result(call, 'refused', denied, tab.closed ? {} : { tabId: tab.info.id });
      // Prevent suspension throughout calls targeting this tab, including before queueing and during revival.
      tab.calls++;
      try {
        // End user turns immediately without queueing.
        if (action.op === 'handoff-end') return handoffEnd(call, tab, action);
        if (tab.human) return result(call, 'refused', engineText(RT.humanWaiting, call.language), { tabId: tab.info.id });
        if (action.op === 'close' && tab.info.ownerSessionId !== call.sessionId) return result(call, 'refused', engineText(RT.userTabNoClose, call.language), { tabId: tab.info.id });
        // Close suspended tabs by deleting their records only. Otherwise revive with the same ID and invalidate old refs.
        if (action.op === 'close' && tab.suspended) {
          removeTab(tab, 'agent');
          send('lair:browser-tab', { id: tab.info.id, closed: true });
          saveTabs(tab.info.projectKey);
          return result(call, 'done', engineText(RT.tabClosed, call.language), { tabId: tab.info.id, acted: true });
        }
        const revived = tab.suspended;
        if (revived) {
          try { await revive(tab); } catch (error) {
            return result(call, 'refused', engineText(RT.actionFailed, call.language)(describeError(error, call.language)), { tabId: tab.info.id });
          }
        }
        const run = (): Promise<BrowserResult> => {
          if (action.op === 'handoff-start') return execute(call, tab, async ctx => handoffStart(call, tab, ctx, action));
          if (action.op === 'board-shot') { const { boardId } = action; return execute(call, tab, ctx => boardShotForAgent(call, tab, ctx, boardId)); }
          if (action.op === 'download-cancel') return execute(call, tab, ctx => downloadCancelForAgent(call, tab, ctx));
          if (action.op === 'logins') return execute(call, tab, ctx => autofill.loginsForAgent(call, tab, ctx));
          if (action.op === 'fill-login') { const fill = action; return execute(call, tab, ctx => autofill.fillLoginForAgent(call, tab, ctx, fill)); }
          if (action.op === 'profiles') return execute(call, tab, ctx => autofill.profilesForAgent(call, tab, ctx));
          if (action.op === 'cookies' || action.op === 'clear-site-data') return execute(call, tab, async ctx =>
            result(call, 'done', await siteDataForAgent(action, tab.view.webContents, ctx), { tabId: tab.info.id }));
          if (action.op === 'fill-profile') { const fill = action; return execute(call, tab, ctx => autofill.fillProfileForAgent(call, tab, ctx, fill)); }
          return execute(call, tab, async ctx => await captchaGate(call, tab, ctx, frameRefsOf(action)) ?? chooser.around(call, tab, ctx, () => perform(call, tab, ctx)));
        };
        const out = await run();
        return revived ? { ...out, text: text8k(`${out.text}${engineText(RT.tabRevived, call.language)}`) } : out;
      } finally { tab.calls--; touch(tab); suspender.request(); }
    },
    cancel(message) {
      if (message.callId) {
        // On engine withdrawal release only that call from the queue or active wait. Remember withdrawals arriving before calls.
        const controller = callControllers.get(message.callId);
        if (controller) controller.abort('cancelled');
        else if ([...tabs.values()].some(tab => tab.human?.callId === message.callId)) {
          // Release the user turn created by a completed handoff-start if that call is withdrawn.
          for (const tab of tabs.values()) if (tab.human?.callId === message.callId) clearHuman(tab, null);
        } else {
          cancelledCalls.add(message.callId);
          if (cancelledCalls.size > ATTEMPT_LIMIT) cancelledCalls.delete(cancelledCalls.values().next().value as string);
        }
        return;
      }
      const key = attemptKeyOf(message);
      // Select tabs to close before canceling downloads, releasing user turns, closing dialogs and clearing tokens.
      const tidying = message.reason === 'ended' ? planTurnTidy(message, key) : [];
      abortAttempt(getAttempt(key));
      // On request completion or stop remove the live attempt and cancel its agent downloads.
      liveAttempts.delete(key);
      // Clear pending approval tokens for this attempt.
      riskTokens.clear(record => record.attempt === key);
      agentDownloads.cancelAgentDownloads(entry => entry.sessionId === message.sessionId && entry.turnId === message.turnId && entry.attemptId === message.attemptId);
      // After completion or stop with no other live attempts for the request, clean up active downloads and discard the request list.
      if (message.reason === 'ended' || message.reason === 'stopped' || message.reason === 'user') {
        const requestKey = requestKeyOf(message);
        if (![...liveAttempts.values()].some(live => requestKeyOf(live) === requestKey)) {
          agentDownloads.cancelAgentDownloads(entry => requestKeyOf(entry) === requestKey);
          agentDownloads.retireLists(listKey => listKey === requestKey);
          for (const key of [...humanTurns]) if (key.startsWith(`${requestKey}|`)) humanTurns.delete(key);
        }
      }
      for (const tab of tabs.values()) {
        void clearFilled(tab, key);
        if (tab.guard?.key === key) {
          tab.guard = null;
          // Omit the allow button for blocks from finished attempts.
          if (tab.info.blocked?.canAllow) {
            delete tab.info.blocked.canAllow;
            changed(tab);
          }
        }
        if (tab.info.ownerSessionId === message.sessionId || tab.info.sharedSessionId === message.sessionId) unpark(tab);
      }
      closeDialogs(message.sessionId);
      if (message.reason === 'ended') lastTabs.forget(key);
      if (tidying.length) runTidy(message.sessionId, tidying);
    },
    cancelAll() {
      for (const attempt of attempts.values()) abortAttempt(attempt);
      attempts.clear();
      liveAttempts.clear();
      riskTokens.clear(() => true);
      lastTabs.clear();
      agentDownloads.cancelAgentDownloads(() => true);
      agentEvents.forget(() => true);
      generation = null;
      for (const tab of tabs.values()) {
        void clearFilled(tab);
        tab.guard = null;
        clearHuman(tab, null);
        unpark(tab);
      }
      closeDialogs(null);
    },
    hostLink(connected) {
      if (!guest || disposed || linked === connected) return;
      linked = connected;
      proxies?.relink();
      for (const tab of tabs.values()) {
        if (tab.closed || !tunnelPort(tab.info.url)) continue;
        if (!connected) { tab.info.notice = t('desktopBrowser.hostGone'); tab.loadFailed = false; }
        changed(tab);
      }
    },
    surface: surfaceApi,
    dispose() {
      if (disposed) return;
      panelActive = false;
      for (const leave of leaveStorage) leave();
      suspender.dispose();
      proxies?.release();
      tabStore.dispose();
      // Unsubscribe from shared stores and release session references, preserving handlers used elsewhere. Save and dispose stores on last window exit.
      shared.leave();
      for (const partition of acquired.keys()) options.sessions.release(partition, sessionOwner);
      acquired.clear();
      // Cancel active QR reads. Clipboard removal is best effort. Shared cleanup releases the timer on last window exit.
      cancelCodeRegistration();
      autofill.dispose();
      // Browser lifetime follows the main window. Preserve open state and skip panel return even when closing confirmation was bypassed.
      if (aux?.ready && !closingWindow) writeWindowState(true);
      closingWindow = true;
      disposed = true;
      if (windowSaveTimer) { clearTimeout(windowSaveTimer); windowSaveTimer = null; }
      if (relayoutTimer) { clearTimeout(relayoutTimer); relayoutTimer = null; }
      if (pendingName) { clearTimeout(pendingName.timer); pendingName = null; }
      try {
        watched?.removeListener('resize', onHostResize);
        watched?.removeListener('move', onHostMove);
      } catch { /* Window already destroyed. */ }
      watched = null;
      if (!guest) {
        screen.removeListener('display-removed', onDisplayRemoved);
        screen.removeListener('display-metrics-changed', onDisplayMetrics);
      }
      for (const tab of [...tabs.values()]) removeTab(tab);
      // Close any remaining separate window after tab cleanup.
      const left = aux;
      aux = null;
      if (left) {
        clearTimeout(left.timer);
        try { if (!left.win.isDestroyed()) left.win.destroy(); } catch { /* Already closed. */ }
      }
    },
  };
  // Count agent calls from entry to completion so switches reject queued and pre-tab calls too. Reject incoming calls while switching.
  const runAgent = browser.agent;
  browser.agent = async call => {
    if (switching) return result(call, 'refused', engineText(RT.storageSwitching, call.language));
    agentCalls++;
    try { return await runAgent(call); } finally { agentCalls--; }
  };
  return browser;
}
