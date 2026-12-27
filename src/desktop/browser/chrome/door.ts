// Desktop startup, cleanup and UI routing for the Chrome extension connection.
// Start the socket server, register the native host and connect AI tools (tabs.ts) and the Chrome panel view for status, streaming and input.
// ChromeOwner recipients are local WebContents or remote web connections (remote.ts). A new extension stream replaces the previous stream for that tab.
// Share one stream across viewers of the same tab, forward frames to each and stop only when the last viewer leaves.
import { app, BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { CLI_DEFAULT_DATA_DIR_NAME, CLI_LEGACY_DATA_DIR_NAME } from '../../../shared/cli-door';
import { CHROME_PENDING_STREAM_ID, type AgentPointerAction, type ChromeBridgeState, type ChromeBridgeTab, type ChromeDropAction, type ChromeEventChannel, type ChromeInput, type ChromeViewStart } from '../../../shared/browser-chrome';
import { appImagePath } from '../../app-executable';
import type { IpcRegister } from '../../ipc-register';
import { redactAgentTitle, redactAgentUrl } from '../net-redact';
import { uploadCopies } from '../upload-copies';
import { createChromeDialogs } from './dialogs';
import { registerBridgeHost } from './register';
import { BRIDGE_HOST_SCRIPT } from '../../update/bridge-host';
import { receiveShare, type BrowserPrefillCall } from './share';
import { startBridgeServer, type BridgeConnectionInfo, type BridgeServer } from './server';
import { type TabInfo, settleChromeConnection, chromeOwnerSession, chromeHandoff, returnChromeHandoff, chromeTabCanceled, chromeTabDetached, chromeDialogOpened, chromeActivity, chromeAgentMark, chromeBrowserUsed, chromeTabId, chromeTabListMark, chromeTabMoved, chromeVerdict, forgetChromeBrowser, hasChromeHandoffs, keepListedChromeTabs, forgetChromeTab, parseChromeTabId, setChromeBridge, setChromeVerdictListener, setChromeDoorProbe } from './tabs';

export interface ChromeDoorDeps {
  browserPrefill: BrowserPrefillCall;
  dataDirectory: string;
  log(line: string): void;
  ipc: Pick<IpcRegister, 'handle' | 'on'>;
}

/** One local window or remote web recipient. Stable object identity determines stream ownership. */
export interface ChromeOwner {
  /** Send one event. Change signals have no payload. */
  send(channel: ChromeEventChannel, payload?: unknown): void;
  /** Whether the recipient can still receive events. */
  alive(): boolean;
  /** Register and remove recipient shutdown callbacks. */
  onGone(listener: () => void): void;
  offGone(listener: () => void): void;
  /** True for remote web or connected windows when reporting visibility to AI tools. */
  remote?: true;
  /** Whether a local window is visible, excluding minimized or hidden windows. Absent remotely. */
  shown?(): boolean;
}

export interface ChromeDoor {
  /** Connection status and tabs opened or attached by Lair. Subscribe the caller to changes. */
  state(owner: ChromeOwner): Promise<ChromeBridgeState>;
  /** Open a stream bound to the recipient. Activate the tab first for front. */
  view(owner: ChromeOwner, input: ChromeViewStart): Promise<{ ok: boolean; streamId?: string }>;
  /** Acknowledge a frame or stop a stream opened by this recipient. */
  stream(owner: ChromeOwner, streamId: string, op: 'ack' | 'stop', frameId?: number): void;
  /** Route human input to the tab determined by the recipient's stream. */
  input(owner: ChromeOwner, input: ChromeInput): void;
  /** Whether the tab is listed as opened or attached by Lair. */
  listed(id: string): boolean;
  /** Stop recipient streams and unsubscribe from changes. Send screencast.stop as a request because the extension ignores notifications. */
  release(owner: ChromeOwner): void;
  dispose(): void;
}

/** One extension stream shared by recipient streams viewing the same tab. */
interface Shared {
  connection: BridgeConnectionInfo;
  remoteId: string;
  /** Tab ID (chrome:<browserId>:<tabId>). */
  id: string;
  /** Recipient stream IDs sharing this extension stream. */
  streams: Set<string>;
  /** Last frame acknowledged to the extension. Acknowledge once per frame on first render by any recipient. */
  acked: number;
  /** Replay the latest frame to new viewers so their acknowledgment can resume streaming if the previous viewer left before acknowledging. */
  last: { frameId: number; data: unknown; meta: unknown; source: unknown } | null;
  /** The extension reported a pause due to occlusion or minimization and no frame has arrived since. Try showing Chrome once on AI interaction. */
  stalled?: boolean;
}
interface Stream {
  inputWritten(error?: Error | null): void;
  owner: ChromeOwner;
  shared: Shared;
  id: string;
  closed: () => void;
}

interface TabCache {
  tabs: ChromeBridgeTab[];
  /** Map listed tab IDs to Chrome window IDs to follow activation in the same window when the previous tab ID is absent. */
  windows: Map<string, number>;
  /** Share one pending tabs.list request per connection across concurrent callers. */
  inflight: Promise<void> | null;
  /** More tab changes arrived after the latest request started. */
  dirty: boolean;
  /** Timestamp of last applied list for reusing unchanged results during status bursts. */
  listedAt: number;
  /** Increment on close so earlier replies cannot resurrect closed tabs. */
  epoch: number;
}

/** Coalesce status notifications so event bursts trigger one UI query. */
const CHANGED_DELAY_MS = 300;
/** Reuse tabs.list within this interval without tab changes, including access-only changes and simultaneous views. */
const LIST_FRESH_MS = 1000;
/** Retention and count limits for browser-side user disconnect notices. */
const CANCELED_MS = 60_000;
const CANCELED_KEEP = 8;
/** Attribute disconnect events within this interval after Lair disconnect to Lair for that tab. */
const DROP_ECHO_MS = 5000;
/** A closed dialog sends no event, so relist this often while one is open in a watched panel. */
const DIALOG_CHECK_MS = 1000;
/** A popup loading this soon after a press on its opener was reopened by that press. */
const REOPEN_PRESS_MS = 2500;
const SEEN_FILE = 'seen.json';
/** Accept only these agent.pointer actions. */
const POINTER_ACTIONS: ReadonlySet<string> = new Set<AgentPointerAction>(['move', 'click', 'type', 'scroll', 'press']);

function flagValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length) || undefined;
}

/** Register with user Chrome only for default data directories in installed builds. Test --data-dir requires --browser-bridge-hosts-dir. */
function isCustomData(dataDirectory: string): boolean {
  const appData = app.getPath('appData');
  return ![CLI_DEFAULT_DATA_DIR_NAME, CLI_LEGACY_DATA_DIR_NAME].some(name => resolve(join(appData, name)) === resolve(dataDirectory));
}

/** One recipient per local window, removed on close. */
const localOwners = new WeakMap<WebContents, ChromeOwner>();
function localOwner(contents: WebContents): ChromeOwner {
  const known = localOwners.get(contents);
  if (known) return known;
  // Release document streams and subscriptions on window close or reload, including language changes.
  const gone = new Set<() => void>();
  const fire = (): void => { const listeners = [...gone]; gone.clear(); for (const listener of listeners) listener(); };
  contents.once('destroyed', fire);
  // Cancelled will-navigate leaves the document visible. End only on did-navigate replacing the main frame document.
  contents.on('did-navigate', fire);
  // Track window.open children on creation and close to avoid scanning windows per visibility check. Listeners expire with the page.
  const aux = new Set<BrowserWindow>();
  const keep = (child: BrowserWindow): void => { aux.add(child); child.once('closed', () => { aux.delete(child); }); };
  contents.on('did-create-window', keep);
  // Discover existing detached windows once on first use.
  const frame = contents.mainFrame;
  for (const item of BrowserWindow.getAllWindows()) {
    const opener = item.isDestroyed() ? null : item.webContents.opener;
    if (opener && opener.processId === frame.processId && opener.routingId === frame.routingId) keep(item);
  }
  const owner: ChromeOwner = {
    send: (channel, payload) => {
      if (contents.isDestroyed()) return;
      if (payload === undefined) contents.send(channel);
      else contents.send(channel, payload);
    },
    alive: () => !contents.isDestroyed(),
    shown: () => {
      if (contents.isDestroyed()) return false;
      // Use detached window visibility when the browser panel is detached. It is the only window opened by the main renderer via window.open.
      const win = [...aux].pop() ?? BrowserWindow.fromWebContents(contents);
      return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
    },
    onGone: listener => { gone.add(listener); },
    offGone: listener => { gone.delete(listener); },
  };
  localOwners.set(contents, owner);
  return owner;
}

export function startChromeDoor(deps: ChromeDoorDeps): ChromeDoor {
  const folder = join(deps.dataDirectory, 'browser-bridge');
  const seenPath = join(folder, SEEN_FILE);
  let everSeen = false;
  try { everSeen = JSON.parse(readFileSync(seenPath, 'utf8'))?.seen === true; } catch { everSeen = false; }
  let server: BridgeServer | null = null;
  let disposed = false;
  let changedTimer: ReturnType<typeof setTimeout> | null = null;
  let mismatch: string | null = null;
  const streams = new Map<string, Stream>();
  /** Map keys track live connections via onConnections. */
  const tabLists = new Map<BridgeConnectionInfo, TabCache>();
  /** Retain up to 8 panel tabs disconnected in the browser within the last minute for one-time UI notices. Exclude Lair disconnects. */
  let canceled: Array<{ id: string; title: string; seq: number; at: number }> = [];
  let canceledSeq = 0;
  /** Record Lair disconnect times to suppress subsequent tab.detached notices for the same tab. */
  const dropping = new Map<string, number>();
  /** Index shared streams by browserId and remote stream ID to avoid per-frame scans. Remove on last departure or extension termination. */
  const remoteStreams = new Map<string, Map<string, Shared>>();
  /** Share pending screencast.start by tab ID so concurrent views cannot terminate each other's streams. */
  const starting = new Map<string, Promise<Shared | null>>();
  /** Map recipients to cancellation functions for pending view starts. */
  const waiting = new Map<ChromeOwner, Set<() => void>>();
  /** Keep the latest frame preceding start acknowledgment for each browserId and extension stream ID. Transfer to the group on startup and clear when no starts remain. */
  const earlyFrames = new Map<string, NonNullable<Shared['last']> | { ended: Record<string, unknown> }>();
  /** Notify only status subscribers (windows or web connections with open browser panels). Remove on recipient closure. */
  const watchers = new Map<ChromeOwner, () => void>();
  const dialogs = createChromeDialogs();
  let dialogTimer: ReturnType<typeof setTimeout> | null = null;
  /** Latest press by a person through a panel. One press reopens at most one popup. */
  let pressed: { id: string; at: number } | null = null;
  /** Reopen counts by popup tab ID. */
  const raised = new Map<string, number>();

  const changed = (): void => {
    if (changedTimer || disposed) return;
    changedTimer = setTimeout(() => {
      changedTimer = null;
      for (const owner of watchers.keys()) if (owner.alive()) owner.send('lair:browser-chrome-changed');
    }, CHANGED_DELAY_MS);
  };
  const markSeen = (): void => {
    if (everSeen) return;
    everSeen = true;
    try { mkdirSync(folder, { recursive: true, mode: 0o700 }); writeFileSync(seenPath, JSON.stringify({ seen: true }), { mode: 0o600 }); } catch { /* Retry writing on next launch. */ }
  };
  const forgetShared = (group: Shared): void => {
    const byRemote = remoteStreams.get(group.connection.browserId);
    if (byRemote?.get(group.remoteId) !== group) return;
    byRemote.delete(group.remoteId);
    if (!byRemote.size) remoteStreams.delete(group.connection.browserId);
  };
  /** Remove a recipient stream. On last departure remove the extension stream too and request stop if tell is set. */
  const dropStream = (streamId: string, tell: boolean): void => {
    const stream = streams.get(streamId);
    if (!stream) return;
    streams.delete(streamId);
    stream.owner.offGone(stream.closed);
    const group = stream.shared;
    group.streams.delete(streamId);
    if (group.streams.size) return;
    forgetShared(group);
    if (tell && server && tabLists.has(group.connection)) {
      void server.request(group.connection.browserId, 'screencast.stop', { streamId: group.remoteId }, 3000).catch(() => undefined);
    }
  };
  const sendFrame = (streamId: string, group: Shared): void => {
    if (group.last) send(streamId, 'lair:browser-chrome-frame', { streamId, id: group.id, ...group.last });
  };
  const send = (streamId: string, channel: 'lair:browser-chrome-frame' | 'lair:browser-chrome-stalled' | 'lair:browser-chrome-pointer' | 'lair:browser-chrome-activated', payload: unknown): void => {
    const owner = streams.get(streamId)?.owner;
    if (owner?.alive()) owner.send(channel, payload);
  };

  /** Forward AI pointers only to viewers of that tab. Drop if unwatched. */
  const pointer = (browserId: string, params: Record<string, unknown>): void => {
    const num = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
    if (!num(params.tabId) || !num(params.x) || !num(params.y) || typeof params.action !== 'string' || !POINTER_ACTIONS.has(params.action)) return;
    const id = chromeTabId(browserId, params.tabId);
    const raw = params.box as Record<string, unknown> | undefined;
    const box = raw && num(raw.x) && num(raw.y) && num(raw.w) && num(raw.h) ? { x: raw.x, y: raw.y, w: raw.w, h: raw.h } : undefined;
    for (const [streamId, stream] of streams) {
      if (stream.shared.connection.browserId === browserId && stream.id === id) send(streamId, 'lair:browser-chrome-pointer', { streamId, x: params.x, y: params.y, action: params.action, ...(box ? { box } : {}) });
    }
  };
  /** On manual Chrome activation (byLair:false), tell only viewers of the previous tab to follow the new listed tab. Ignore unlisted tabs and avoid calling tabs.activate again.
   * Without a previous ID after close or move, follow from listed tabs in the same Chrome window. */
  const follow = (browserId: string, params: Record<string, unknown>): void => {
    if (params.byLair !== false || !Number.isSafeInteger(params.tabId)) return;
    const id = chromeTabId(browserId, params.tabId as number);
    const before = Number.isSafeInteger(params.previousTabId) ? chromeTabId(browserId, params.previousTabId as number) : null;
    const windowId = Number.isSafeInteger(params.windowId) ? params.windowId as number : null;
    if (before === null && windowId === null) return;
    let cache: TabCache | undefined;
    for (const [connection, item] of tabLists) if (connection.browserId === browserId) cache = item;
    if (!cache?.tabs.some(tab => tab.id === id)) return;
    for (const [streamId, stream] of streams) {
      if (stream.shared.connection.browserId !== browserId || stream.id === id) continue;
      const same = before !== null ? stream.id === before : cache.windows.get(stream.id) === windowId;
      if (same) send(streamId, 'lair:browser-chrome-activated', { streamId, id });
    }
  };
  const onEvent = (browserId: string, method: string, params: Record<string, unknown>): void => {
    if (method === 'input.failed') {
      if (!Number.isSafeInteger(params.tabId)) return;
      const id = chromeTabId(browserId, params.tabId as number);
      // The click that opened a dialog fails too. The dialog is what the viewer needs to see.
      if (dialogs.get(id)) return;
      for (const [streamId, stream] of streams) {
        if (stream.id === id && stream.shared.remoteId === params.streamId) {
          send(streamId, 'lair:browser-chrome-stalled', { streamId, reason: 'input_failed' });
        }
      }
      return;
    }
    if (method === 'screencast.frame' || method === 'screencast.stalled' || method === 'screencast.ended') {
      if (typeof params.streamId !== 'string') return;
      const group = remoteStreams.get(browserId)?.get(params.streamId);
      // A frame arriving in the same chunk as the start reply is processed first. Buffer only while starts are pending.
      if (!group) {
        if (!starting.size) return;
        const key = `${browserId}\n${params.streamId}`;
        if (method === 'screencast.ended') earlyFrames.set(key, { ended: params });
        else if (method === 'screencast.frame' && typeof params.frameId === 'number') {
          earlyFrames.set(key, { frameId: params.frameId, data: params.data, meta: params.meta, source: params.source });
        }
        return;
      }
      const ids = [...group.streams];
      if (method === 'screencast.frame') {
        if (typeof params.frameId !== 'number') return;
        group.last = { frameId: params.frameId, data: params.data, meta: params.meta, source: params.source };
        group.stalled = false;
        for (const streamId of ids) sendFrame(streamId, group);
        return;
      }
      // Skip stop for ended streams. Refresh attachment state before reopening.
      const ended = method === 'screencast.ended';
      if (!ended) group.stalled = true;
      for (const streamId of ids) send(streamId, 'lair:browser-chrome-stalled', { streamId, reason: params.reason, ...(ended ? { ended: true } : {}) });
      if (ended) {
        const cache = tabLists.get(group.connection);
        if (cache) {
          cache.dirty = true;
          cache.epoch += 1;
          for (const tab of cache.tabs) if (tab.id === group.id) tab.attached = false;
        }
        for (const streamId of ids) dropStream(streamId, false);
      }
    } else if (method === 'agent.pointer') {
      pointer(browserId, params);
    } else if (method === 'page.dialogOpening' && Number.isSafeInteger(params.tabId)) {
      const id = chromeTabId(browserId, params.tabId as number);
      chromeDialogOpened(id);
      dialogs.opened(id, params);
      for (const [connection, cache] of tabLists) if (connection.browserId === browserId) cache.dirty = true;
      changed();
    } else if (method === 'tabs.activated') {
      follow(browserId, params);
    } else if (method === 'tabs.updated' || method === 'tabs.removed' || method === 'tab.detached') {
      const removedId = method === 'tabs.removed' && Number.isSafeInteger(params.tabId) ? chromeTabId(browserId, params.tabId as number) : null;
      if (removedId) { forgetChromeTab(removedId); dialogs.forget(removedId); raised.delete(removedId); }
      if (method === 'tab.detached' && Number.isSafeInteger(params.tabId)) {
        const id = chromeTabId(browserId, params.tabId as number);
        chromeTabDetached(id, params.reason);
        dialogs.forget(id);
        const ours = Date.now() - (dropping.get(id) ?? 0) < DROP_ECHO_MS;
        dropping.delete(id);
        if (params.reason === 'canceled_by_user' && !ours) noteCanceled(browserId, id);
      }
      // Release upload copies only on actual tab close. Navigation including pushState and disconnection leave files in the tab.
      if (removedId) uploadCopies.release(removedId);
      const moved = method === 'tabs.updated' ? params.tab as { tabId?: unknown; url?: unknown; status?: unknown; openerTabId?: unknown } | undefined : undefined;
      if (moved && Number.isSafeInteger(moved.tabId)) {
        const id = chromeTabId(browserId, moved.tabId as number);
        chromeTabMoved(id, moved.url);
        if (moved.status === 'loading') noteReopened(browserId, id, moved.openerTabId);
      }
      for (const [connection, cache] of tabLists) {
        if (connection.browserId !== browserId) continue;
        cache.dirty = true;
        if (removedId) {
          cache.tabs = cache.tabs.filter(tab => tab.id !== removedId);
          cache.windows.delete(removedId);
          cache.epoch += 1;
        }
        break;
      }
      changed();
    }
  };

  void startBridgeServer({
    dataDirectory: deps.dataDirectory, appVersion: app.getVersion(), log: deps.log, onEvent,
    async onShare(connection, params, expiresAt) {
      if (!server || disposed) throw new Error('no_connection');
      await receiveShare(server, connection, params, deps.browserPrefill, expiresAt);
      const cache = tabLists.get(connection);
      if (cache && params.kind === 'page') { cache.dirty = true; changed(); }
    },
    onConnections: list => {
      if (list.length) markSeen();
      const connected = new Set(list);
      for (const connection of tabLists.keys()) {
        if (connected.has(connection)) continue;
        tabLists.delete(connection);
        forgetChromeBrowser(connection.browserId);
        dialogs.forgetBrowser(connection.browserId);
      }
      for (const connection of connected) {
        settleChromeConnection(connection);
        const cache = tabLists.get(connection);
        if (!cache) {
          const fresh = { tabs: [], windows: new Map(), inflight: null, dirty: false, listedAt: 0, epoch: 0 };
          tabLists.set(connection, fresh);
          if (server && hasChromeHandoffs(connection.browserId)) void refresh(server, connection, fresh);
        }
        // Refresh cached browser names on the next status query if a subsequent hello changed them.
        else if (cache.tabs.some(tab => tab.browser !== connection.browser.name)) cache.dirty = true;
      }
      // Notify viewers when extension disconnection ends streams.
      for (const [streamId, stream] of streams) {
        if (connected.has(stream.shared.connection)) continue;
        send(streamId, 'lair:browser-chrome-stalled', { streamId, reason: 'disconnected', ended: true });
        dropStream(streamId, false);
      }
      changed();
    },
    onVersionMismatch: version => { mismatch = version; changed(); },
  }).then(async started => {
    if (disposed) { void started.close(); return; }
    server = started;
    setChromeBridge(started);
    setChromeVerdictListener(changed);
    setChromeDoorProbe({
      viewers, revive, updateNeeded: () => (server?.connections().length ? null : mismatch),
      activityChanged(id) {
        const change = { id, activity: chromeActivity(id) };
        for (const owner of watchers.keys()) if (owner.alive()) owner.send('lair:browser-chrome-changed', change);
      },
    });
    const extra = flagValue('browser-bridge-extension-id');
    const result = await registerBridgeHost({ dataDirectory: deps.dataDirectory, executable: process.execPath, hostScript: join(__dirname, BRIDGE_HOST_SCRIPT),
      appImageMount: appImagePath() ? realpathSync(process.env.APPDIR!) : undefined,
      customData: isCustomData(deps.dataDirectory), hostsDirOverride: flagValue('browser-bridge-hosts-dir'), extraExtensionIds: extra ? [extra] : [] }, started.bridgeFile);
    deps.log(`browser bridge host registered in ${result.places} places${result.errors.length ? ` · failed ${result.errors.join('; ')}` : ''}`);
  }).catch(error => deps.log(`browser bridge server failed to start · ${error instanceof Error ? error.message : String(error)}`));

  /** Run tabs.list once. Return true if successfully applied. */
  async function listOnce(current: BridgeServer, connection: BridgeConnectionInfo, cache: TabCache): Promise<boolean> {
    cache.dirty = false;
    const epoch = cache.epoch;
    const mark = chromeTabListMark(connection);
    const dialogMark = dialogs.mark();
    try {
      const result = await current.request(connection.browserId, 'tabs.list', {}, 3000) as { tabs?: TabInfo[] };
      if (tabLists.get(connection) !== cache || !Array.isArray(result.tabs)) return false;
      // A tab closed after dispatch makes this reply stale. dirty triggers another query soon.
      if (epoch !== cache.epoch) return true;
      // Release copies and human control for tabs closed while disconnected. The list covers the entire browser.
      keepListedChromeTabs(connection.browserId, result.tabs, mark);
      const shown = result.tabs.filter(tab => tab.lairOwned || tab.attached);
      for (const tab of shown) dialogs.listed(chromeTabId(connection.browserId, tab.tabId), tab.dialog, dialogMark);
      cache.tabs = shown.map(tab => ({
        id: chromeTabId(connection.browserId, tab.tabId),
        url: redactAgentUrl(tab.url),
        title: redactAgentTitle(tab.title),
        attached: tab.attached,
        ...(dropOf(tab) ? { drop: dropOf(tab) } : {}),
        canInput: connection.capabilities.includes('input'),
        ...(Number.isSafeInteger(tab.openerTabId) ? { openerId: chromeTabId(connection.browserId, tab.openerTabId!) } : {}),
        ...(tab.conversation ? {
          agentSessionId: chromeOwnerSession(tab.conversation),
          agentProjectHash: tab.conversation.slice(chromeOwnerSession(tab.conversation).length + 1) || undefined,
          transferred: tab.transferred,
        } : {}),
        browser: connection.browser.name,
      }));
      cache.windows = new Map(shown.flatMap(tab => typeof tab.windowId === 'number' ? [[chromeTabId(connection.browserId, tab.tabId), tab.windowId] as const] : []));
      cache.listedAt = Date.now();
      return true;
    } catch { return false; /* Retain the last successful list. */ }
  }

  /** Share one list request per connection. Query once more after completion if further changes arrived. */
  function refresh(current: BridgeServer, connection: BridgeConnectionInfo, cache: TabCache): Promise<void> {
    if (cache.inflight) return cache.inflight;
    if (!cache.dirty && Date.now() - cache.listedAt < LIST_FRESH_MS) return Promise.resolve();
    const run = (async () => {
      try {
        const ok = await listOnce(current, connection, cache);
        if (ok && cache.dirty && !disposed && tabLists.get(connection) === cache) await listOnce(current, connection, cache);
      } finally {
        cache.inflight = null;
        // If changes continue during retry, notify the UI to refresh on its next status query.
        if (cache.dirty && !disposed && tabLists.get(connection) === cache) changed();
      }
    })();
    cache.inflight = run;
    return run;
  }

  /** Panel status includes connections and Lair-opened or attached tabs. One tabs.list per connection with a 3-second limit. */
  const computerName = hostname();
  /** Record a disconnect notice for panel tabs using the listed title. */
  function noteCanceled(browserId: string, id: string): void {
    let tab: ChromeBridgeTab | undefined;
    for (const [connection, cache] of tabLists) if (connection.browserId === browserId) tab = cache.tabs.find(item => item.id === id);
    if (!tab) return;
    canceled = [...canceled.filter(item => item.id !== id), { id, title: tab.title || tab.url, seq: ++canceledSeq, at: Date.now() }].slice(-CANCELED_KEEP);
  }

  /** Reusing a named window opens no tab. It shows only as the popup loading right after a press on its opener. */
  function noteReopened(browserId: string, id: string, openerTabId: unknown): void {
    if (!pressed || Date.now() - pressed.at > REOPEN_PRESS_MS) return;
    let known: ChromeBridgeTab | undefined;
    for (const [connection, cache] of tabLists) if (connection.browserId === browserId) known = cache.tabs.find(tab => tab.id === id);
    const openerId = known?.openerId ?? (Number.isSafeInteger(openerTabId) ? chromeTabId(browserId, openerTabId as number) : undefined);
    if (openerId !== pressed.id) return;
    pressed = null;
    // The panel follows new popups by itself.
    if (known) raised.set(id, (raised.get(id) ?? 0) + 1);
  }

  /** While a dialog is open, notice when it is answered in Chrome itself or by AI. */
  function watchDialogs(): void {
    if (dialogTimer || disposed || !watchers.size || !dialogs.signature()) return;
    dialogTimer = setTimeout(async () => {
      const before = dialogs.signature();
      const current = server;
      if (current) await Promise.all([...tabLists].filter(([connection]) => dialogs.inBrowser(connection.browserId)).map(([connection, cache]) => {
        cache.dirty = true;
        return refresh(current, connection, cache);
      }));
      dialogTimer = null;
      if (dialogs.signature() !== before) changed();
      watchDialogs();
    }, DIALOG_CHECK_MS);
  }

  async function readState(): Promise<ChromeBridgeState> {
    const current = server;
    if (current) {
      await Promise.all(current.connections().map(connection => {
        const cache = tabLists.get(connection);
        return cache ? refresh(current, connection, cache) : undefined;
      }));
    }
    const list = disposed ? [] : server?.connections() ?? [];
    const status = list.length ? 'connected' : everSeen ? 'app_only' : 'extension_missing';
    // Include AI access assessments such as blocking or login for cards matching Lair tabs.
    // Attach the opening conversation and sequence to AI tabs so matching views can follow them as with new Lair tabs.
    const tabs = list.flatMap(connection => tabLists.get(connection)?.tabs ?? []).map(tab => {
      const pageAccess = chromeVerdict(tab.id);
      const opened = chromeAgentMark(tab.id);
      const mark = tab.agentSessionId && tab.agentSessionId !== opened?.sessionId ? undefined : opened;
      const activity = chromeActivity(tab.id);
      const handoff = chromeHandoff(tab.id);
      const dialog = dialogs.get(tab.id);
      const reopened = raised.get(tab.id);
      if (!pageAccess && !mark && !activity && !handoff && !dialog && !reopened) return tab;
      return {
        ...tab,
        ...(dialog ? { dialog } : {}),
        ...(reopened ? { raised: reopened } : {}),
        ...(handoff ? { handoff } : {}),
        ...(activity ? { activity } : {}),
        ...(pageAccess ? { pageAccess } : {}),
        ...(mark ? { agentSessionId: mark.sessionId, agentSeq: mark.seq, ...(mark.remote ? { agentRemote: true as const } : {}) } : {}),
      };
    });
    watchDialogs();
    const now = Date.now();
    canceled = canceled.filter(item => now - item.at < CANCELED_MS);
    const notes = canceled.length ? { canceled: canceled.map(({ id, title, seq }) => ({ id, title, seq })) } : {};
    return { status, computerName, updateNeeded: mismatch, browsers: list.map(item => ({ browserId: item.browserId, name: item.browser.name, version: item.browser.version, ...(tabLists.get(item)?.listedAt ? {} : { listed: false as const }), ...(item.capabilities.includes('readSelector') ? {} : { outdated: true as const }) })), tabs, ...notes };
  }

  function state(owner: ChromeOwner): Promise<ChromeBridgeState> {
    if (!watchers.has(owner) && owner.alive()) {
      const gone = () => { watchers.delete(owner); };
      owner.onGone(gone);
      watchers.set(owner, gone);
    }
    return readState();
  }

  async function view(owner: ChromeOwner, input: ChromeViewStart): Promise<{ ok: boolean; streamId?: string }> {
    const target = parseChromeTabId(input?.id);
    const current = server;
    if (!current || !target || !owner.alive()) return { ok: false };
    const connection = current.connections().find(item => item.browserId === target.browserId);
    if (!connection) return { ok: false };
    // Track document close, reload or recipient cancellation while waiting to prevent attaching a stream afterward.
    let ended = false;
    const end = (): void => { ended = true; };
    owner.onGone(end);
    const mine = waiting.get(owner) ?? new Set<() => void>();
    mine.add(end);
    waiting.set(owner, mine);
    try { return await openView(owner, input, target, current, connection, () => ended); } finally {
      owner.offGone(end);
      mine.delete(end);
      if (!mine.size) waiting.delete(owner);
    }
  }

  async function openView(owner: ChromeOwner, input: ChromeViewStart, target: NonNullable<ReturnType<typeof parseChromeTabId>>, current: NonNullable<typeof server>, connection: ReturnType<NonNullable<typeof server>['connections']>[number], ended: () => boolean): Promise<{ ok: boolean; streamId?: string }> {
    // Activate user-selected tabs when hello advertises support since background tabs drop to about 1 fps. Avoid window focus and open the view even on failure.
    if (input.front === true && connection.capabilities.includes('activate')) await current.request(target.browserId, 'tabs.activate', { tabId: target.tabId, by: 'user' }, 3000).catch(() => undefined);
    if (disposed || ended() || !owner.alive() || !current.connections().includes(connection)) return { ok: false };
    // Share existing or pending extension streams for this tab at the first viewer's size.
    let group = findShared(connection, input.id);
    if (!group) {
      let pending = starting.get(input.id);
      if (!pending) {
        const started = startShared(current, connection, target.tabId, input);
        pending = started;
        starting.set(input.id, started);
        // Use one cleanup on success and failure to avoid unhandled rejections. Let all waiting viewers attach before stopping unused streams.
        const settle = (group: Shared | null): void => {
          if (starting.get(input.id) === started) starting.delete(input.id);
          if (starting.size === 0) earlyFrames.clear();
          if (group) setImmediate(() => {
            if (group.streams.size || findShared(group.connection, group.id) !== group) return;
            forgetShared(group);
            if (server && tabLists.has(group.connection)) void server.request(group.connection.browserId, 'screencast.stop', { streamId: group.remoteId }, 3000).catch(() => undefined);
          });
        };
        started.then(settle, () => settle(null));
      }
      group = await pending.catch(() => null) ?? findShared(connection, input.id);
    }
    // Skip attachment if the recipient ended while waiting. Cleanup above stops unused streams.
    if (!group || disposed || ended() || !owner.alive() || !current.connections().includes(connection)) return { ok: false };
    const streamId = randomUUID();
    const closed = () => dropStream(streamId, true);
    owner.onGone(closed);
    const inputWritten = (error?: Error | null) => {
      if (error) send(streamId, 'lair:browser-chrome-stalled', { streamId, reason: 'input_failed' });
    };
    streams.set(streamId, { owner, shared: group, id: input.id, closed, inputWritten });
    group.streams.add(streamId);
    // Replay the latest frame to new viewers. The UI briefly buffers early frames. New acknowledgments can replace missed ones.
    if (group.last) sendFrame(streamId, group);
    // Update last-used browser only for user-selected tabs (front), excluding automatic views.
    if (input.front === true) chromeBrowserUsed(target.browserId);
    return { ok: true, streamId };
  }

  function findShared(connection: BridgeConnectionInfo, id: string): Shared | undefined {
    for (const group of remoteStreams.get(connection.browserId)?.values() ?? []) if (group.connection === connection && group.id === id) return group;
    return undefined;
  }

  /** Send one screencast.start and register without recipients on reply. Calling views attach shortly afterward. */
  async function startShared(current: BridgeServer, connection: BridgeConnectionInfo, tabId: number, input: ChromeViewStart): Promise<Shared | null> {
    const fit = (value: unknown, fallback: number) => typeof value === 'number' && value >= 100 && value <= 4000 ? Math.round(value) : fallback;
    const { streamId: remoteId } = await current.request(connection.browserId, 'screencast.start', {
      tabId, maxWidth: fit(input.maxWidth, 1280), maxHeight: fit(input.maxHeight, 800),
      // Preserve small text strokes. The extension reduces quality or dimensions for large frames to fit transport limits.
      quality: 84, everyNthFrame: 1, maxFps: 15,
    });
    if (typeof remoteId !== 'string' || !remoteId || disposed || !current.connections().includes(connection)) return null;
    if (remoteStreams.get(connection.browserId)?.has(remoteId)) return null;
    const earlyKey = `${connection.browserId}\n${remoteId}`;
    const early = earlyFrames.get(earlyKey);
    const group: Shared = { connection, remoteId, id: input.id, streams: new Set(), acked: -1, last: early && !('ended' in early) ? early : null };
    // Forward same-chunk termination only after registering all waiting views.
    if (early && 'ended' in early) setImmediate(() => {
      if (remoteStreams.get(connection.browserId)?.get(remoteId) === group) onEvent(connection.browserId, 'screencast.ended', early.ended);
    });
    earlyFrames.delete(earlyKey);
    const byRemote = remoteStreams.get(connection.browserId) ?? new Map<string, Shared>();
    byRemote.set(remoteId, group);
    remoteStreams.set(connection.browserId, byRemote);
    return group;
  }

  function stream(owner: ChromeOwner, streamId: string, op: 'ack' | 'stop', frameId?: number): void {
    // On stop before ID assignment cancel all starts for this recipient. openView cleanup sends screencast.stop for late streams.
    if (op === 'stop' && streamId === CHROME_PENDING_STREAM_ID) {
      for (const end of waiting.get(owner) ?? []) end();
      return;
    }
    const found = typeof streamId === 'string' ? streams.get(streamId) : undefined;
    if (!found || found.owner !== owner || !server || !tabLists.has(found.shared.connection)) return;
    if (op === 'stop') dropStream(streamId, true);
    else if (op === 'ack' && typeof frameId === 'number' && Number.isSafeInteger(frameId) && frameId > found.shared.acked && frameId <= (found.shared.last?.frameId ?? -1)) {
      // Acknowledge only delivered frames once each on shared streams. The first renderer requests the next frame.
      found.shared.acked = frameId;
      server.notify(found.shared.connection.browserId, 'screencast.ack', { streamId: found.shared.remoteId, frameId });
    }
  }

  function chromeInput(owner: ChromeOwner, input: ChromeInput): void {
    // Allow handback after confirmation in the connected browser even if streaming stalls.
    if (input?.kind === 'return') {
      if (watchers.has(owner) && owner.alive() && typeof input.params?.callId === 'string') returnChromeHandoff(input.id, input.params.callId);
      return;
    }
    // A dialog can stall the stream, so accept answers from subscribers like handbacks.
    if (input?.kind === 'dialog') {
      if (watchers.has(owner) && owner.alive()) void answerDialog(input);
      return;
    }
    // Resolve the tab through a stream opened by the sender. Never trust the supplied ID alone.
    const found = typeof input?.streamId === 'string' ? streams.get(input.streamId) : undefined;
    if (!server || !found || found.owner !== owner || found.id !== input.id || !input.params || typeof input.params !== 'object') return;
    const target = parseChromeTabId(found.id);
    if (!target) return;
    // The page takes no input until its dialog is answered.
    if (dialogs.get(found.id)) return;
    const method = input.kind === 'mouse' ? 'input.mouse' : input.kind === 'key' ? 'input.key' : input.kind === 'text' ? 'input.text' : null;
    if (!method) return;
    if (!found.shared.connection.capabilities.includes('input') || !server.notify(target.browserId, method, { ...input.params, tabId: target.tabId }, found.inputWritten)) {
      send(input.streamId, 'lair:browser-chrome-stalled', { streamId: input.streamId, reason: 'input_failed' });
      return;
    }
    // Only clicks, key presses and text entry update last-used browser. Ignore movement, wheel and releases including automatic releases on departure.
    if (input.kind === 'text' || input.params.kind === 'down') {
      chromeBrowserUsed(target.browserId);
      pressed = { id: found.id, at: Date.now() };
    }
  }

  async function answerDialog({ id, params }: Extract<ChromeInput, { kind: 'dialog' }>): Promise<void> {
    const target = parseChromeTabId(id);
    if (!server || !target || !listed(id) || !params || !dialogs.claim(id, params.seq)) return;
    pressed = { id, at: Date.now() };
    const answered = await server.request(target.browserId, 'page.dialog', { tabId: target.tabId, accept: params.accept === true, ...(typeof params.text === 'string' ? { text: params.text } : {}) }, 5000).then(() => true, () => false);
    dialogs.settle(id, params.seq, answered);
    for (const [connection, cache] of tabLists) if (connection.browserId === target.browserId) cache.dirty = true;
    changed();
  }

  function listed(id: string): boolean {
    if (disposed) return false;
    for (const cache of tabLists.values()) if (cache.tabs.some(tab => tab.id === id)) return true;
    return false;
  }

  /** Check local or remote viewers by scanning open streams. Without an ID check any Chrome tab. */
  function viewers(id?: string): { local: boolean; remote: boolean } {
    let local = false;
    let remote = false;
    for (const item of streams.values()) {
      // Exclude streams awaiting a first frame and minimized or hidden windows from visibility.
      if ((id !== undefined && item.id !== id) || !item.owner.alive() || !item.shared.last) continue;
      if (item.owner.remote) remote = true;
      else if (item.owner.shown?.() !== false) local = true;
    }
    return { local, remote };
  }

  /** Activate the tab and show its Chrome window, including user windows for attached tabs. Fall back to the dedicated Lair window if missing. */
  async function showWindow(id: string | undefined): Promise<{ ok: boolean }> {
    const target = parseChromeTabId(id);
    const current = server;
    if (!current || !target) return { ok: false };
    const connection = current.connections().find(item => item.browserId === target.browserId);
    const listed = await current.request(target.browserId, 'tabs.list', {}, 3000).catch(() => undefined) as { tabs?: TabInfo[] } | undefined;
    const tab = listed?.tabs?.find(item => item.tabId === target.tabId);
    if (tab && connection?.capabilities.includes('activate')) await current.request(target.browserId, 'tabs.activate', { tabId: target.tabId, by: 'user' }, 3000).catch(() => undefined);
    const windowId = typeof tab?.windowId === 'number' ? tab.windowId : (await current.request(target.browserId, 'window.ensure', {}) as { windowId: number }).windowId;
    await current.request(target.browserId, 'window.show', { windowId });
    return { ok: true };
  }

  /** Close only Lair-opened tabs without conversation handoff. Detach other connected tabs following tabs.ts lairOwned rules. */
  function dropOf(tab: TabInfo): ChromeDropAction | undefined {
    if (tab.lairOwned && !tab.transferred) return 'close';
    return tab.attached ? 'detach' : undefined;
  }

  /** Disconnect user-attached tabs by detaching the debugger and letting the extension clear tab and handoff markers. Close Lair-opened tabs. Report manual disconnection on later AI access. */
  async function disconnect(id: string | undefined, action: unknown): Promise<{ ok: boolean }> {
    const target = parseChromeTabId(id);
    const current = server;
    if (!current || !target || !id) return { ok: false };
    let cache: TabCache | undefined;
    for (const [connection, item] of tabLists) if (connection.browserId === target.browserId) cache = item;
    // Refresh state to avoid closing user tabs from stale lists. Require the action shown in the menu.
    const listed = await current.request(target.browserId, 'tabs.list', {}, 3000).catch(() => undefined) as { tabs?: TabInfo[] } | undefined;
    const tab = listed?.tabs?.find(item => item.tabId === target.tabId);
    const drop = tab ? dropOf(tab) : undefined;
    // With chrome.disconnect(id) alone use the current default. Otherwise require the supplied action to match the menu.
    if (!drop || (action !== undefined && drop !== action)) return { ok: false };
    const detach = drop === 'detach';
    if (detach) dropping.set(id, Date.now());
    if (dropping.size > CANCELED_KEEP) dropping.delete(dropping.keys().next().value!);
    try {
      await current.request(target.browserId, detach ? 'tab.detach' : 'tabs.close', { tabId: target.tabId }, 5000);
    } catch {
      dropping.delete(id);
      return { ok: false };
    }
    forgetChromeTab(id);
    if (detach) chromeTabCanceled(id);
    if (cache) { cache.dirty = true; cache.epoch += 1; }
    changed();
    return { ok: true };
  }

  /** On AI interaction with a paused view, show the window like a manual request once until the next pause. */
  function revive(id: string): void {
    let stuck = false;
    for (const group of remoteStreams.values()) for (const item of group.values()) {
      if (item.id === id && item.stalled && item.streams.size) { item.stalled = false; stuck = true; }
    }
    if (stuck) void showWindow(id).catch(() => undefined);
  }

  function release(owner: ChromeOwner): void {
    for (const [streamId, item] of streams) if (item.owner === owner) dropStream(streamId, true);
    const gone = watchers.get(owner);
    if (!gone) return;
    watchers.delete(owner);
    owner.offGone(gone);
  }

  const stops = [
    deps.ipc.handle('lair:browser-chrome-state', (event: IpcMainInvokeEvent) => state(localOwner(event.sender))),
    deps.ipc.handle('lair:browser-chrome-view', (event: IpcMainInvokeEvent, input: ChromeViewStart) => view(localOwner(event.sender), input)),
    deps.ipc.handle('lair:browser-chrome-show-window', (_event: IpcMainInvokeEvent, input: { id: string }) => showWindow(input?.id)),
    deps.ipc.handle('lair:browser-chrome-disconnect', (_event: IpcMainInvokeEvent, input: { id: string; action: unknown }) => disconnect(input?.id, input?.action)),
    deps.ipc.on('lair:browser-chrome-stream', (event: IpcMainEvent, input: { streamId: string; op: 'ack' | 'stop'; frameId?: number }) => {
      if (input && typeof input === 'object') stream(localOwner(event.sender), input.streamId, input.op, input.frameId);
    }),
    deps.ipc.on('lair:browser-chrome-input', (event: IpcMainEvent, input: ChromeInput) => chromeInput(localOwner(event.sender), input)),
  ];

  return {
    state,
    view,
    stream,
    input: chromeInput,
    listed,
    release,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (changedTimer) clearTimeout(changedTimer);
      if (dialogTimer) clearTimeout(dialogTimer);
      for (const stop of stops) stop();
      for (const streamId of [...streams.keys()]) dropStream(streamId, true);
      remoteStreams.clear();
      tabLists.clear();
      for (const [owner, gone] of watchers) owner.offGone(gone);
      watchers.clear();
      setChromeVerdictListener(null);
      setChromeDoorProbe(null);
      setChromeBridge(null);
      void server?.close();
    },
  };
}
