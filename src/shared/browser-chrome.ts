// Types and extension identifiers shared by the Chrome tab view and desktop via the Lair Browser Bridge extension.

/** Canonical extension IDs used to generate allowed_origins in the host manifest. */
export const BRIDGE_EXTENSIONS = {
  /** Development build pinned by the extension manifest key. */
  dev: 'jkpjkanbkakbokpgcodgcnpjcebhiaen',
  /** Chrome Web Store for Chrome, Brave, Chromium and Naver Whale. */
  chromeStore: 'kcchknnonmbecahnfaagciofpcgfljkh',
  /** Microsoft Edge Add-ons(Store ID 0RDCKFNXN46T) */
  edgeStore: 'kfmkbmkhaoepedjfbgoedaeohipnkmfn',
} as const;

/** Public store link for installation. While null pending publication, show development installation instructions. */
export const BRIDGE_STORE_PAGE: string | null = null;
/** Development installation guide before store publication. */
export const BRIDGE_DEV_INSTALL_PAGE = 'https://github.com/elitekid/lair-browser-bridge';

/** connected means attached now, extension_missing means never connected in this data folder and app_only means previously connected but currently absent. */
/** unavailable hides the Chrome section when the view is unsupported, including web hosts without remote-browser-chrome. */
export type ChromeBridgeStatus = 'connected' | 'extension_missing' | 'app_only' | 'unavailable';

/** Chrome view event names shared by local window IPC and remote web connections. */
export const CHROME_EVENT_CHANNELS = {
  changed: 'lair:browser-chrome-changed',
  frame: 'lair:browser-chrome-frame',
  stalled: 'lair:browser-chrome-stalled',
  pointer: 'lair:browser-chrome-pointer',
  activated: 'lair:browser-chrome-activated',
} as const;
export type ChromeEventChannel = typeof CHROME_EVENT_CHANNELS[keyof typeof CHROME_EVENT_CHANNELS];

/** pageAccess records the latest AI access issue for this tab. Omit before evaluation or on success and clear on URL changes. */
/** agentSessionId identifies the opening chat and agentSeq increments on each open. agentRemote means a connected window, web client or phone initiated the request and displays the tab. */
export interface ChromeBridgeTab {
  id: string;
  url: string;
  title: string;
  browser: string;
  /** Whether the extension remains attached. Never reopen automatically after a user disconnects. */
  attached?: boolean;
  pageAccess?: import('./preview-agent').PageAccess;
  handoff?: { callId: string; reason: string };
  canInput?: boolean;
  openerId?: string;
  /** Times a person reopened this popup from its opener while watching it in the panel. */
  raised?: number;
  /** Dialog open on the page. seq numbers dialogs so a late answer cannot reach the next one. */
  dialog?: ChromeDialog;
  agentSessionId?: string;
  agentProjectHash?: string;
  transferred?: boolean;
  /** Desktop menu action. detach leaves attached tabs open and close closes Lair-created tabs. Omit to hide the menu. */
  drop?: ChromeDropAction;
  agentSeq?: number;
  agentRemote?: true;
  /** Request and action that actually operated the tab independently of the opening chat. Excludes input values. */
  activity?: ChromeActivity;
}

export type ChromeDialog = NonNullable<import('./preview-tab').PreviewTab['dialog']> & { seq: number };

export type ChromeDropAction = 'detach' | 'close';

export interface ChromeActivity {
  sessionId: string;
  turnId: string;
  op: string;
  step: number;
  start: number;
  phase: 'running' | 'done' | 'stopped';
}

export interface ChromeActivityChange { id: string; activity?: ChromeActivity }

export interface ChromeBridgeState {
  computerName?: string;
  viewOnly?: boolean;
  status: ChromeBridgeStatus;
  /** Version of an incompatible connected extension for the update prompt. */
  updateNeeded: string | null;
  /** listed false means no tab list has arrived since connection. An empty display does not imply closed tabs. outdated marks an extension too old to report dialogs and popups. */
  browsers: Array<{ browserId: string; name: string; version: string; listed?: false; outdated?: true }>;
  /** Tabs opened by Lair or attached to it. */
  tabs: ChromeBridgeTab[];
  /** Panel tabs disconnected in the last minute via the debugging banner or extension popup. seq increments per disconnect so the UI notifies once each. */
  canceled?: Array<{ id: string; title: string; seq: number }>;
}

/** Start a stream sized to the viewport. id follows chrome:<browserId>:<tabId>. */
/** front marks explicit user selection (by:user). Activate the tab in its Chrome window before streaming. Omit on resize restarts. */
/** streamId for stopping a pending start before receiving its ID. Cancels all pending starts on the receiver. */
export const CHROME_PENDING_STREAM_ID = 'pending';
export interface ChromeViewStart { id: string; maxWidth: number; maxHeight: number; front?: boolean }

export interface ChromeFrameMeta { deviceWidth: number; deviceHeight: number; pageScaleFactor: number; offsetTop: number; scrollOffsetX: number; scrollOffsetY: number; timestamp: number }
export interface ChromeFrame { streamId: string; id: string; frameId: number; data: string; meta: ChromeFrameMeta; source?: 'screencast' | 'screenshot' }
/** ended means extension termination or disconnection (reason replaced, tab_closed, detached or disconnected). Reopen the same tab. */
export interface ChromeStalled { streamId: string; reason: 'input_failed' | 'hidden' | 'minimized' | 'unknown' | 'replaced' | 'tab_closed' | 'detached' | 'disconnected'; ended?: boolean }
/** Text length per user input message. The UI chunks longer input because remote access rejects oversized messages. */
export const CHROME_TEXT_MAX = 4000;
/** agent.pointer before AI actions. Coordinates and boxes use page CSS pixels. Only the window streaming that tab receives it. */
export type AgentPointerAction = 'move' | 'click' | 'type' | 'scroll' | 'press';
/** The user changed Chrome's active tab while the stream showed the previous active tab in that window. id identifies the newly active listed tab. */
export interface ChromeActivated { streamId: string; id: string }
export interface ChromePointer { streamId: string; x: number; y: number; action: AgentPointerAction; box?: { x: number; y: number; w: number; h: number } }

/** User input params mirror input.mouse, input.key and input.text without tabId. Coordinates use page CSS pixels. */
/** streamId identifies the sending view. Verify stream ownership by window or connection and target the stream's tab, using id only for cross-checking. */
export type ChromeInput =
  | { id: string; streamId: string; kind: 'return'; params: { callId: string } }
  | { id: string; streamId: string; kind: 'dialog'; params: { seq: number; accept: boolean; text?: string } }
  | { id: string; streamId: string; kind: 'mouse'; params: { kind: 'move' | 'down' | 'up' | 'wheel'; x: number; y: number; button?: 'left' | 'right' | 'middle' | 'none'; clickCount?: number; deltaX?: number; deltaY?: number; modifiers?: number } }
  | { id: string; streamId: string; kind: 'key'; params: { kind: 'down' | 'up'; key: string; code: string; text?: string; modifiers?: number } }
  | { id: string; streamId: string; kind: 'text'; params: { text: string } };

/** Chrome panel bridge for local desktop and web workspaces. Unavailable on phones. */
export interface ChromeBridgeApi {
  /** Whether to show the Chrome window button and menu item. Defaults to true. On web the window belongs to the computer hosting the panel. */
  canShowWindow?: boolean;
  /** Web reconnection dropped all streams. Reopen any viewed tab's stream. Skip unsupported implementations. */
  onReset?(listener: () => void): () => void;
  state(): Promise<ChromeBridgeState>;
  /** State or tab changes reach only windows that have called state(). */
  /** An argument indicates only that tab's activity changed. Skip reloading the full list. */
  onChanged(listener: (change?: ChromeActivityChange) => void): () => void;
  view(input: ChromeViewStart): Promise<{ ok: boolean; streamId?: string }>;
  /** Acknowledge a received frame or stop streaming. */
  stream(streamId: string, op: 'ack' | 'stop', frameId?: number): void;
  input(input: ChromeInput): void;
  /** Reveal an obscured or minimized dedicated Chrome window to recover a stalled stream. */
  showWindow(id: string): Promise<{ ok: boolean }>;
  /** Whether to show the disconnect menu item. Defaults to true. */
  canDisconnect?: boolean;
  /** Detach user-attached tabs without closing them and close Lair-created tabs. Desktop rejects a menu action inconsistent with current state. Omitted action defaults to the current state. */
  disconnect(id: string, action?: ChromeDropAction): Promise<{ ok: boolean }>;
  onFrame(listener: (frame: ChromeFrame) => void): () => void;
  onStalled(listener: (stalled: ChromeStalled) => void): () => void;
  onPointer(listener: (pointer: ChromePointer) => void): () => void;
  onActivated(listener: (activated: ChromeActivated) => void): () => void;
}
