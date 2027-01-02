import { SPEECH_LOCAL_CHANGES as speechChange } from '../shared/speech-types';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { APP_COMMANDS, MAIN_COMMANDS, type AppCommand, type AppRequest, type AttentionEvent, type AttentionTarget, type FindAction, type LairBridge, type RecordsPhase, type SpeechStatus, type TerminalBridge, type TerminalScreen, type UiThemeState, type UpdateStatus } from '../shared/contracts';
import type { MdDiffBridge, IpcChannel, IpcEventChannel, IpcInvokeChannel, IpcSendChannel } from '../shared/ipc-channels';
import type { IpcArgs, IpcResult } from '../shared/ipc-bridge';
import type { McpAddLink, PrefillNew } from '../shared/cli-bridge';
import type { KeybindingOverrides } from '../shared/keybindings';
import type { ComputerEntry, TargetSwitchOutcome, TargetWindowOpened, WindowChromeBridge } from '../shared/window-bridge';
import type { TransferProgress } from '../shared/requests/transfer';
import type { ThemeApplyList, ThemeRequest, ThemeResult } from '../shared/theme-catalog';
import type { ThemeWriteBridge } from '../shared/ui-theme-types';
import { sendWithFontCheck } from '../logic/theme-font-check';
import type { TerminalPortInbound, TerminalPortOutbound } from '../shared/terminal-protocol';
import type { ScreenCommandCall, ScreenCommandResult } from '../shared/app-action-wire';
import { parseScreenCommandCall } from '../logic/screen-command-call';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { PREVIEW_HISTORY_CHANGE_KINDS } from '../shared/preview-tab';
import { PREVIEW_ATTACH_CHECK_STATES, type PreviewAttachCheckEntry, type PreviewAttachCheckState } from '../shared/preview-bridge';
import type { RemoteConnection, RemoteStatus } from '../remote/shared';
import type { RemoteCloudflareStatus, RemoteSshStateEvent } from '../remote/shared';
import { setUiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop';
import { wireLocal, type WireText } from '../shared/i18n/wire';
import { localizeMarkedMessage, wireOfMarkedMessage } from './marked-errors';
import { STARTUP_STALL_MS, STARTUP_WATCH_MS, UPGRADE_STEPS, type UpgradeStep } from '../shared/startup-record';
import { copiesToHost } from './targets/storage-copy-keys';

/**
 * Invoke main-process handlers. Strip ipc-errors.ts wire markers from rejection messages, localize and rethrow.
 * contextBridge drops custom Error properties, so keep text in message and preserve machine prefixes such as LAIR_SEND_REJECTED:.
 */
function invoke<C extends IpcInvokeChannel>(channel: C, ...args: IpcArgs<C>): IpcResult<C> {
  return ipcRenderer.invoke(channel, ...args).catch((error: unknown) => {
    if (!(error instanceof Error) || !error.message.includes('LAIR_I18N:')) throw error;
    throw new Error(localizeMarkedMessage(error.message));
  }) as unknown as IpcResult<C>;
}

// Accept only channels from src/shared/ipc-channels.ts. Send via IPC_CHANNELS send entries and receive via IPC_EVENTS.
const send = (channel: IpcSendChannel, ...args: unknown[]): void => ipcRenderer.send(channel, ...args);
const listenEvent = (channel: IpcEventChannel, listener: Parameters<typeof ipcRenderer.on>[1]): void => { ipcRenderer.on(channel, listener); };
const unlistenEvent = (channel: IpcEventChannel, listener: Parameters<typeof ipcRenderer.on>[1]): void => { ipcRenderer.removeListener(channel, listener); };

// The main process supplies remote mode and host OS at window creation.
const argValue = (name: string) => process.argv.find(item => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const remoteMode: 'local' | 'remote' = argValue('lair-remote-mode') === 'remote' ? 'remote' : 'local';
const hostPlatform = argValue('lair-host-platform') || process.platform;
const remoteHostId = /^[0-9a-f-]{36}$/i.test(argValue('lair-remote-host') ?? '') ? argValue('lair-remote-host')! : null;

// Both sides of the one-time target session storage copy run in preload before renderer scripts read storage.
// In dump mode a hidden default-session page sends only host-suffixed and device settings keys, then stops loading. Keep originals.
// With lair-storage-only, send just the named host-suffixed key for legacy pane set recovery.
const storageDumpHost = argValue('lair-storage-dump');
const storageDumpOnly = argValue('lair-storage-only');
if (storageDumpHost && /^[0-9a-f-]{36}$/i.test(storageDumpHost)) {
  const items: Record<string, string> = {};
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      const value = key === null ? null : localStorage.getItem(key);
      if (key !== null && value !== null && copiesToHost(key, storageDumpHost) && (!storageDumpOnly || key === `${storageDumpOnly}@${storageDumpHost}`)) items[key] = value;
    }
  } catch { /* Finish with an empty copy if storage is unreadable. */ }
  const dumpChannel: IpcChannel = 'lair:storage-dump';
  ipcRenderer.sendSync(dumpChannel, items);
  window.stop();
} else if (argValue('lair-storage-seed') === '1') {
  // Seed the first page of a new target session with the main-process copy, preserving existing keys.
  try {
    const seedChannel: IpcChannel = 'lair:storage-seed';
    const seed = ipcRenderer.sendSync(seedChannel) as Record<string, unknown> | null;
    if (seed && typeof seed === 'object') for (const [key, value] of Object.entries(seed)) if (typeof value === 'string' && localStorage.getItem(key) === null) localStorage.setItem(key, value);
  } catch { /* Start this host's UI with defaults if copying fails. */ }
}

// Apply the local theme to the document root before first paint. Doing this in preload avoids
// relaxing the renderer CSP for inline scripts. Wait for the root if it does not exist yet.
// Mutation observers run after the parser inserts the root and before first paint.
const themeListeners = new Set<(theme: UiThemeState) => void>();
const updateListeners = new Set<(status: UpdateStatus) => void>();
listenEvent('lair:update-changed', (_event, status: UpdateStatus) => { for (const listener of updateListeners) listener(status); });
let currentTheme = argValue('lair-theme') === 'light' ? 'light' : 'dark';
// Always apply data-conv-color-style and strength. Start with short lowercase window arguments, let CSS default unknown values and sync updates below.
const argLetters = (name: string, fallback: string): string => { const value = argValue(name); return value && /^[a-z]{1,16}$/.test(value) ? value : fallback; };
// Decode the --lair-theme-custom window argument (encodeURIComponent over JSON) into theme.custom.initial for pre-paint variables.
// Uncustomized themes omit the argument. Return null for malformed data and keep defaults until a read or broadcast.
const isStringMap = (value: unknown): value is Record<string, string> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => typeof item === 'string');
function readCustomInitial(): ThemeApplyList | null {
  const raw = argValue('lair-theme-custom');
  if (!raw) return null;
  try {
    const list = JSON.parse(decodeURIComponent(raw)) as Partial<ThemeApplyList> | null;
    const attrs = list?.attrs;
    if (!list || typeof list.revision !== 'number' || typeof list.themeId !== 'string' || !isStringMap(list.light) || !isStringMap(list.dark)) return null;
    if (!attrs || typeof attrs.layers !== 'boolean' || typeof attrs.windowImage !== 'boolean' || typeof attrs.title !== 'boolean' || typeof attrs.text !== 'boolean' || typeof attrs.setImage !== 'boolean') return null;
    if (!(list.terminalFont === null || typeof list.terminalFont === 'string') || typeof list.colorKey !== 'string') return null;
    // Discard only invalid imported icon pack URLs and use the remaining values for first paint. Older lists may omit this field.
    const pack = list.iconPack;
    if (pack !== undefined && pack !== null) {
      const fits = typeof pack === 'object' && typeof pack.url === 'string' && pack.url.startsWith('lair-theme://icons/') && Number.isInteger(pack.count);
      if (!fits) list.iconPack = null;
    }
    list.iconSet = 'regular';
    return list as ThemeApplyList;
  } catch { return null; }
}
const customInitial = readCustomInitial();
let currentConvStyle = argValue('lair-conv-color-style') === 'background' ? 'background' : 'header';
let currentConvStrength = argLetters('lair-conv-color-strength', 'medium');
function markTheme(effective: string, convStyle: string = currentConvStyle, convStrength: string = currentConvStrength): void {
  currentTheme = effective;
  currentConvStyle = convStyle;
  currentConvStrength = convStrength;
  const root = document.documentElement;
  if (root && root.dataset.theme !== effective) root.dataset.theme = effective;
  if (root && root.dataset.uiStyle !== 'main') root.dataset.uiStyle = 'main';
  if (root && root.dataset.convColorStyle !== convStyle) root.dataset.convColorStyle = convStyle;
  if (root && root.dataset.convColorStrength !== convStrength) root.dataset.convColorStrength = convStrength;
  // Mark remote windows before first paint so the left header group starts compact.
  if (root && remoteMode === 'remote') root.classList.add('lair-remote-window');
}
if (document.documentElement) markTheme(currentTheme);
else {
  const watcher = new MutationObserver(() => { if (document.documentElement) { markTheme(currentTheme); watcher.disconnect(); } });
  watcher.observe(document, { childList: true });
}
// Window arguments can go stale after theme changes and a renderer reload. Fetch current values again.
void invoke('lair:ui-theme').then((theme: UiThemeState) => { if (theme?.effective === 'light' || theme?.effective === 'dark') markTheme(theme.effective, theme.convColor?.style, theme.convColor?.strength); }, () => undefined);
listenEvent('lair:ui-theme', (_event, theme: UiThemeState) => {
  if (theme?.effective !== 'light' && theme?.effective !== 'dark') return;
  markTheme(theme.effective, theme.convColor?.style, theme.convColor?.strength);
  for (const listener of themeListeners) listener(theme);
});

const prepareCloseListeners = new Set<() => Promise<void>>();
let preparingClose = false;
listenEvent('lair:prepare-close', (_event, id: unknown) => {
  if (typeof id !== 'string' || preparingClose) return;
  preparingClose = true;
  void (async () => {
    try {
      const results = await Promise.allSettled([...prepareCloseListeners].map(listener => Promise.resolve().then(() => listener())));
      const errors = results.flatMap(result => result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
      const error = errors.find(message => message.startsWith('LAIR_SEND_PENDING:')) ?? errors[0];
      if (error !== undefined) send('lair:close-ready', id, error.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''));
      else send('lair:close-ready', id);
    } catch (error) {
      send('lair:close-ready', id, (error instanceof Error ? error.message : String(error)).slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''));
    } finally { preparingClose = false; }
  })();
});

// Notification clicks may navigate before a new window is ready. Keep only the last destination until registration.
const openTargetListeners = new Set<(target: AttentionTarget) => void>();
let heldTarget: AttentionTarget | null = null;
listenEvent('lair:open-target', (_event, target: AttentionTarget) => {
  if (!target || typeof target !== 'object' || typeof target.sessionId !== 'string') return;
  if (!openTargetListeners.size) { heldTarget = target; return; }
  for (const listener of openTargetListeners) listener(target);
});

// A menu diagnostics request can precede new window readiness. Deliver it once on registration.
const diagnosticsListeners = new Set<() => void>();
let heldDiagnostics = false;
listenEvent('lair:show-diagnostics', () => {
  if (!diagnosticsListeners.size) { heldDiagnostics = true; return; }
  for (const listener of diagnosticsListeners) listener();
});

// Deliver path matching from the previous app's import result dialog once on registration, like diagnostics.
const importedFoldersListeners = new Set<() => void>();
let heldImportedFolders = false;
listenEvent('lair:show-imported-folders', () => {
  if (!importedFoldersListeners.size) { heldImportedFolders = true; return; }
  for (const listener of importedFoldersListeners) listener();
});

// Forward only validated history backup, restore and import status events. Drop events received before registration.
const recordsPhaseListeners = new Set<(phase: RecordsPhase) => void>();
let recordsPhaseSeq = 0;
const asRecordsPhase = (value: unknown): RecordsPhase | null => {
  if (!value || typeof value !== 'object') return null;
  const { kind, step, active } = value as { kind?: unknown; step?: unknown; active?: unknown };
  if (kind !== 'backup' && kind !== 'restore' && kind !== 'import') return null;
  if (step !== 'inspect' && step !== 'run' && step !== null) return null;
  if (typeof active !== 'boolean') return null;
  return { kind, step, active };
};
listenEvent('lair:records-phase', (_event, value: unknown) => {
  recordsPhaseSeq += 1;
  const phase = asRecordsPhase(value);
  if (!phase) return;
  for (const listener of recordsPhaseListeners) listener(phase);
});

// Track the step of a startup that updates the records.
const formatUpgradeListeners = new Set<(step: UpgradeStep) => void>();
const asUpgradeStep = (value: unknown): UpgradeStep => UPGRADE_STEPS.find(step => step === value) ?? '';
let formatUpgradeSeq = 0;
listenEvent('lair:format-upgrade', (_event, value: unknown) => {
  formatUpgradeSeq += 1;
  for (const listener of formatUpgradeListeners) listener(asUpgradeStep(value));
});

// Menu commands can open a window. Retain only the last command until registration.
// notKey marks mouse selections so the browser panel intercepts only keyboard shortcuts.
const commandListeners = new Set<Parameters<LairBridge['onCommand']>[0]>();
let heldCommand: { command: AppCommand; notKey: boolean; destination?: 'capture-shortcut' } | null = null;
listenEvent('lair:command', (_event, command: unknown, notKey: unknown, row: unknown) => {
  if (!(APP_COMMANDS as readonly unknown[]).includes(command)) return;
  const destination = command === 'settings-general' && row === 'capture-shortcut' ? row : undefined;
  if (!commandListeners.size) { heldCommand = { command: command as AppCommand, notKey: notKey === true, destination }; return; }
  for (const listener of commandListeners) listener(command as AppCommand, notKey === true, destination);
});

/**
 * Forward main-process AI screen commands only to subscribed renderers.
 * Reply not-ready immediately before subscription to prevent stale execution later.
 * Expose on local and remote windows for execution at the origin. Access narrowly outside LairBridge like chooseSourceFiles.
 */
const appCommandListeners = new Set<(call: ScreenCommandCall) => void>();
const replyAppCommand = (callId: string, result: ScreenCommandResult): Promise<void> =>
  invoke('lair:app-command-reply', { callId, result }).then(() => undefined, () => undefined);
listenEvent('lair:app-command', (_event, value: unknown) => {
  // Drop malformed calls without reshaping. Validate and forward deadlineAt and remainingMs too.
  const accepted = parseScreenCommandCall(value);
  if (!accepted) return;
  if (!appCommandListeners.size) {
    void replyAppCommand(accepted.callId, { ok: false, code: 'not-ready', message: 'screen command listener is not ready' });
    return;
  }
  for (const listener of appCommandListeners) listener(accepted);
});
const onAppCommand = (listener: (call: ScreenCommandCall) => void): (() => void) => {
  appCommandListeners.add(listener);
  return () => { appCommandListeners.delete(listener); };
};
// Near the reply deadline, send only callId so the recipient ends that command's wait.
const appCommandHurryListeners = new Set<(callId: string) => void>();
listenEvent('lair:app-command-hurry', (_event, callId: unknown) => {
  if (typeof callId === 'string') for (const listener of appCommandHurryListeners) listener(callId);
});
const onAppCommandHurry = (listener: (callId: string) => void): (() => void) => {
  appCommandHurryListeners.add(listener);
  return () => { appCommandHurryListeners.delete(listener); };
};

/** Extra window.lair APIs for screen commands and multiple folder selection outside contracts.ts LairBridge. */
export interface AppCommandBridge {
  onAppCommand(listener: (call: ScreenCommandCall) => void): () => void;
  /** Receive callId for commands nearing the reply deadline in local windows only. */
  onAppCommandHurry(listener: (callId: string) => void): () => void;
  replyAppCommand(callId: string, result: ScreenCommandResult): Promise<void>;
  /** Pick multiple project folders locally. Return an empty array on cancellation. */
  chooseFolders(purpose: 'project'): Promise<string[]>;
}

/**
 * Only the renderer can check {local} font availability with queryLocalFonts. Import src/logic/theme-font-check.ts
 * directly into isolated preload so page scripts cannot replace the validator. Use the same document's window.queryLocalFonts.
 * Public theme.custom.request calls main only here. Keep raw invoke private to this closure.
 * Skip enumeration without {local} references. Keep rejected values marked preRejected so main skips saving them and retains staged assets.
 */
async function themeRequest(request: ThemeRequest, deadline?: number): Promise<ThemeResult> {
  // Only private screen commands supply deadlines. Discard public deadline values. Main checks on enqueue, before commit and during remote asset chunk reception.
  const { deadline: _own, ...plain } = request;
  const sent: ThemeRequest = deadline === undefined ? plain : { ...plain, deadline };
  return sendWithFontCheck(sent, deadline, checked => invoke('lair:theme-request', checked));
}

/**
 * Keep the terminal MessagePort in the isolated world and expose only functions.
 * Passing the port to the renderer could let another frame such as an HTML canvas inject a fake port.
 * Request a port on first send and queue messages until it arrives. Drop it on helper exit and request another on the next send.
 * For remote windows the guest main process connects the same port to the host terminal stream.
 */
function terminalBridge(): TerminalBridge {
  let port: MessagePort | null = null;
  let connecting = false;
  let queue: TerminalPortInbound[] = [];
  const screenListeners = new Set<(id: string, screen: TerminalScreen) => void>();
  const dataListeners = new Set<(id: string, data: string) => void>();
  const sizeListeners = new Set<(id: string, cols: number, rows: number) => void>();
  const exitListeners = new Set<(id: string, code: number, signal: number, rested: boolean) => void>();
  const goneListeners = new Set<(id: string) => void>();
  const refusedListeners = new Set<(id: string, message: string) => void>();
  const resetListeners = new Set<() => void>();
  listenEvent('lair:terminal-port', event => {
    const next = event.ports[0];
    if (!next) return;
    port?.close();
    port = next;
    connecting = false;
    port.onmessage = message => {
      const value = message.data as TerminalPortOutbound | { t: 'refused'; id: string; message?: string };
      if (!value || typeof value.id !== 'string') return;
      if (value.t === 'out' && typeof value.d === 'string') for (const listener of dataListeners) listener(value.id, value.d);
      else if (value.t === 'screen' && typeof value.d === 'string') {
        const screen: TerminalScreen = { seq: Number(value.seq), cols: Number(value.cols), rows: Number(value.rows), data: value.d, title: String(value.title ?? ''),
          label: String(value.label ?? ''),
          ...(value.ended ? { ended: { code: Number(value.ended.code), signal: Number(value.ended.signal) } } : {}) };
        for (const listener of screenListeners) listener(value.id, screen);
      } else if (value.t === 'size') for (const listener of sizeListeners) listener(value.id, Number(value.cols), Number(value.rows));
      else if (value.t === 'exit') for (const listener of exitListeners) listener(value.id, Number(value.code), Number(value.signal), value.reason === 'rested');
      else if (value.t === 'gone') for (const listener of goneListeners) listener(value.id);
      else if (value.t === 'refused') for (const listener of refusedListeners) listener(value.id, String(value.message ?? ''));
    };
    port.start();
    const waiting = queue;
    queue = [];
    for (const item of waiting) port.postMessage(item);
  });
  listenEvent('lair:terminal-reset', () => {
    port?.close();
    port = null;
    connecting = false;
    queue = [];
    for (const listener of resetListeners) listener();
  });
  const post = (message: TerminalPortInbound) => {
    if (port) { port.postMessage(message); return; }
    if (queue.length < 2000) queue.push(message);
    if (!connecting) { connecting = true; send('lair:terminal-connect'); }
  };
  const listen = <T>(set: Set<T>, listener: T) => { set.add(listener); return () => { set.delete(listener); }; };
  return {
    shells: () => invoke('lair:terminal-shells'),
    create: (id, request) => invoke('lair:terminal-create', id, request),
    command: (shellId, command) => invoke('lair:terminal-command', shellId, command),
    attach: (id, visible) => post({ t: 'attach', id, visible }),
    detach: id => post({ t: 'detach', id }),
    visible: (id, visible) => post({ t: 'visible', id, visible }),
    write: (id, data) => post({ t: 'in', id, d: data }),
    resize: (id, cols, rows) => post({ t: 'resize', id, cols, rows }),
    ack: (id, count) => post({ t: 'ack', id, n: count }),
    colors: colors => post({ t: 'colors', colors }),
    shown: shown => post({ t: 'shown', shown }),
    kill: id => invoke('lair:terminal-kill', id),
    status: () => invoke('lair:terminal-status'),
    list: () => invoke('lair:terminal-list'),
    onScreen: listener => listen(screenListeners, listener),
    onData: listener => listen(dataListeners, listener),
    onSize: listener => listen(sizeListeners, listener),
    onExit: listener => listen(exitListeners, listener),
    onGone: listener => listen(goneListeners, listener),
    onRefused: listener => listen(refusedListeners, listener),
    onReset: listener => listen(resetListeners, listener),
    filePaths: files => files.map(file => { try { return webUtils.getPathForFile(file); } catch { return ''; } }).filter(Boolean),
    copyToHost: paths => invoke('lair:terminal-copies', paths),
    openLink: url => invoke('lair:open-link', url),
  };
}

// Read local UI language synchronously from main-process memory on startup, including for guests. Fall back to Korean and system settings.
const uiLanguageState = ((): { language: 'ko' | 'en'; setting: 'system' | 'ko' | 'en'; system: 'ko' | 'en' } => {
  try {
    const channel: IpcChannel = 'lair:ui-language-get';
    const value = ipcRenderer.sendSync(channel) as { language?: unknown; system?: unknown; setting?: unknown } | null;
    return { language: value?.language === 'en' ? 'en' : 'ko', setting: value?.setting === 'ko' || value?.setting === 'en' ? value.setting : 'system', system: value?.system === 'en' ? 'en' : 'ko' };
  } catch { return { language: 'ko', setting: 'system', system: 'ko' }; }
})();
// Use the same dictionary language in this bundle for errors thrown via t().
setUiLanguage(uiLanguageState.language);

/** Extract OS paths from pasted files, skipping pathless items such as copied screenshots. */
function pastedOsPaths(files: File[] | undefined): string[] {
  if (!Array.isArray(files)) return [];
  const paths: string[] = [];
  for (const file of files) {
    try { const path = webUtils.getPathForFile(file); if (path) paths.push(path); } catch { /* Web-created files have no path. */ }
  }
  return paths;
}

const bridge: LairBridge = {
  uiLanguage: uiLanguageState.language,
  uiLanguageSetting: uiLanguageState.setting,
  uiLanguageSystem: uiLanguageState.system,
  setUiLanguage: setting => invoke('lair:ui-language-set', setting),
  wireOfError: wireOfMarkedMessage,
  // Shortcuts are device-local, so remote windows use the same API.
  keybindings: {
    get: () => invoke('lair:keybindings-get'),
    set: (next: KeybindingOverrides, base?: KeybindingOverrides) => invoke('lair:keybindings-set', next, base),
    subscribe: (listener: (value: KeybindingOverrides) => void) => {
      const handler = (_event: unknown, value: KeybindingOverrides) => { if (value?.v === 1) listener(value); };
      listenEvent('lair:keybindings-changed', handler);
      return () => unlistenEvent('lair:keybindings-changed', handler);
    },
  },
  request: (request: AppRequest) => invoke('lair:request', request),
  speechStatus: () => invoke('lair:speech', { kind: 'status' }),
  speechSetModel: model => invoke('lair:speech', { kind: speechChange.model, model }),
  speechSetTidy: tidy => invoke('lair:speech', { kind: speechChange.tidy, tidy }),
  speechSetWords: words => invoke('lair:speech', { kind: speechChange.words, words }),
  speechDownload: model => invoke('lair:speech', { kind: speechChange.download, model }),
  speechCancelDownload: model => invoke('lair:speech', { kind: speechChange.cancel, model }),
  speechSetRunner: choice => invoke('lair:speech', { kind: 'set-runner', choice }),
  speechDelete: model => invoke('lair:speech', { kind: speechChange.delete, model }),
  live: ((request: unknown) => invoke('lair:live', request)) as LairBridge['live'],
  onLive(listener) {
    const handler = (_event: unknown, message: Parameters<typeof listener>[0]) => listener(message);
    listenEvent('lair:live-event', handler);
    return () => unlistenEvent('lair:live-event', handler);
  },
  providerKey: {
    status: () => invoke('lair:provider-key-status'),
    set: (accountId, key) => invoke('lair:provider-key-set', accountId, key),
    clear: accountId => invoke('lair:provider-key-clear', accountId),
  },
  mcpSecret: {
    status: () => invoke('lair:mcp-secret-status'),
    set: (key, value) => invoke('lair:mcp-secret-set', key, value),
    clear: key => invoke('lair:mcp-secret-clear', key),
  },
  speechSetLanguage: language => invoke('lair:speech', { kind: 'set-language', language }),
  speechPrepare: () => invoke('lair:speech', { kind: 'prepare' }),
  speechTranscribe(pcm, prompt, onPartial, preview) {
    // Omit id and partial for requests without a callback.
    if (typeof onPartial !== 'function') return invoke('lair:speech', { kind: 'transcribe', pcm, prompt, ...(preview ? { preview } : {}) });
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const handler = (_event: unknown, message: { id?: unknown; text?: unknown }) => {
      if (message?.id === id && typeof message.text === 'string') onPartial(message.text);
    };
    listenEvent('lair:speech-partial', handler);
    const release = () => unlistenEvent('lair:speech-partial', handler);
    return invoke('lair:speech', { kind: 'transcribe', pcm, prompt, id, partial: true }).finally(release);
  },
  speechCopy: text => invoke('lair:speech', { kind: 'copy', text }),
  voice: {
    status: () => invoke('lair:voice', { kind: 'status' }),
    check: (target, server) => invoke('lair:voice', { kind: 'check', target, server }),
    use: (target, server) => invoke('lair:voice', { kind: 'use', target, server }),
    read: reader => invoke('lair:voice', { kind: 'read', reader }),
    best: action => invoke('lair:voice', { kind: action }),
    warm: () => invoke('lair:voice', { kind: 'warm' }),
    say: (text, options) => invoke('lair:voice', { kind: 'say', text, ...options }),
    sayStop: () => invoke('lair:voice', { kind: 'say-stop' }),
  },
  onSpeechStatus(listener) {
    const handler = (_event: unknown, status: SpeechStatus) => { if (status && typeof status.state === 'string') listener(status); };
    listenEvent('lair:speech-status', handler);
    return () => unlistenEvent('lair:speech-status', handler);
  },
  chooseFolder: purpose => invoke('lair:choose-folder', purpose),
  chooseEngineBinary: purpose => invoke('lair:choose-engine-binary', purpose),
  chooseFiles: sessionId => invoke('lair:choose-files', sessionId),
  dropFiles: async (sessionId: string, files: File[]) => {
    if (!Array.isArray(files) || files.length < 1 || files.length > ATTACHMENTS_PER_REQUEST) throw new Error(t('desktop.drop.count', { max: ATTACHMENTS_PER_REQUEST }));
    const paths = files.map(file => {
      // Never assign OS paths to web-created files or strings.
      let path: string;
      try { path = webUtils.getPathForFile(file); }
      catch { throw new Error(t('desktop.drop.osOnly')); }
      if (!path) throw new Error(t('desktop.drop.diskOnly'));
      return path;
    });
    return invoke('lair:drop-files', sessionId, paths);
  },
  // Attach clipboard files with OS paths through the drop handler. Otherwise paste the clipboard image.
  pasteImage: (sessionId: string, files?: File[]) => {
    const paths = pastedOsPaths(files);
    return paths.length ? invoke('lair:drop-files', sessionId, paths) : invoke('lair:paste-image', sessionId);
  },
  stageFiles: async (stageId: string, method: 'choose' | 'drop' | 'paste', files?: File[]) => {
    if (method === 'paste') {
      const pasted = pastedOsPaths(files);
      return pasted.length ? invoke('lair:stage-files', stageId, 'drop', pasted as unknown as File[]) : invoke('lair:stage-files', stageId, method);
    }
    if (method !== 'drop') return invoke('lair:stage-files', stageId, method);
    if (!Array.isArray(files) || files.length < 1 || files.length > ATTACHMENTS_PER_REQUEST) throw new Error(t('desktop.drop.count', { max: ATTACHMENTS_PER_REQUEST }));
    const paths = files.map(file => {
      // As in dropFiles, never assign OS paths to web-created files or strings.
      let path: string;
      try { path = webUtils.getPathForFile(file); }
      catch { throw new Error(t('desktop.drop.osOnly')); }
      if (!path) throw new Error(t('desktop.drop.diskOnly'));
      return path;
    });
    // Send extracted paths (string[]). Assert once because IpcBridgeMethods models the renderer's File[] argument.
    return invoke('lair:stage-files', stageId, method, paths as unknown as File[]);
  },
  attachText: (sessionId: string, name: string, text: string) => invoke('lair:attach-text', sessionId, name, text),
  saveDraft: (sessionId, text, expectedRevision) => invoke('lair:save-draft', sessionId, text, expectedRevision),
  listNotes: () => invoke('lair:notes-list'),
  readNote: id => invoke('lair:note-read', id),
  // Preserve conflict messages ('LAIR_NOTE_CONFLICT:' + JSON) verbatim.
  saveNote: (id, body, expectedRevision) => invoke('lair:note-save', id, body, expectedRevision),
  deleteNote: id => invoke('lair:note-delete', id),
  searchNotes: query => invoke('lair:notes-search', query),
  exportNote: id => invoke('lair:note-export', id),
  // Create lair-board image URLs synchronously. The main process opens the fixed path.
  listBoards: language => invoke('lair:boards-list', language ?? uiLanguageState.language),
  readBoard: boardId => invoke('lair:board-read', boardId),
  createBoard: (name, language) => invoke('lair:board-create', name, language ?? uiLanguageState.language),
  renameBoard: (boardId, name) => invoke('lair:board-rename', boardId, name),
  duplicateBoard: (boardId, language) => invoke('lair:board-duplicate', boardId, language ?? uiLanguageState.language),
  deleteBoard: boardId => invoke('lair:board-delete', boardId),
  addBoardText: (boardId, input) => invoke('lair:board-add-text', boardId, input),
  addBoardImage: (boardId, input) => invoke('lair:board-add-image', boardId, input),
  moveBoardCards: (boardId, cards) => invoke('lair:board-move', boardId, cards),
  saveBoardText: (cardId, text) => invoke('lair:board-save-text', cardId, text),
  deleteBoardCards: (boardId, cardIds) => invoke('lair:board-delete-cards', boardId, cardIds),
  restoreBoardCards: (boardId, cardIds) => invoke('lair:board-restore-cards', boardId, cardIds),
  transferBoardCards: (fromBoardId, toBoardId, cardIds) => invoke('lair:board-transfer', fromBoardId, toBoardId, cardIds),
  boardAttach: (sessionId, cardIds) => invoke('lair:board-attach', sessionId, cardIds),
  boardAttachImage: (sessionId, png, name) => invoke('lair:board-attach-image', sessionId, png, name),
  boardImageUrl: (cardId, version, size) => `lair-board://c/${cardId}/${version}/${size}`,
  // Remote windows save thumbnails on the host. guest-mode.ts uses base64 only in transit.
  setBoardThumb: (cardId: string, version: number, thumb: Uint8Array) => invoke('lair:board-set-thumb', cardId, version, thumb),
  // Capture, recording and drag use the device's screen and browser even in remote windows. Main uploads results to the host board.
  boardCaptureBrowser: (boardId: string) => invoke('lair:board-capture-browser', boardId),
  boardPickBrowserArea: (boardId: string) => invoke('lair:board-pick-browser-area', boardId),
  startBoardDrag: (items: { cardId: string; version: number }[], icon?: string) => {
    if (typeof icon === 'string') send('lair:board-start-drag', items, icon);
    else send('lair:board-start-drag', items);
  },
  // Remote windows asynchronously fetch the host original before dragging. Local windows finish immediately.
  boardPrepareDrag: (items: { cardId: string; version: number }[]) => invoke('lair:board-prepare-drag', items),
  // Use this device's OS screen, window and region capture and global shortcuts.
  boardCaptureScreen: (boardId: string, kind: 'area' | 'window' | 'display', sourceId?: string) => invoke('lair:board-capture-screen', boardId, kind, sourceId),
  boardListWindows: (forRecord?: boolean) => invoke('lair:board-list-windows', forRecord === true ? true : undefined),
  // boardRecord waits until video saving completes.
  boardRecord: (boardId: string, kind: 'area' | 'window' | 'display', sourceId?: string) => invoke('lair:board-record', boardId, kind, sourceId),
  boardRecordStatus: () => invoke('lair:board-record-status'),
  boardRecordStop: startedAt => invoke('lair:board-record-stop', startedAt),
  boardRecordCancel: () => invoke('lair:board-record-cancel'),
  boardRecordSystemPicker: () => invoke('lair:board-record-system-picker'),
  boardCapturePermission: () => invoke('lair:board-capture-permission'),
  openBoardCapturePermission: () => invoke('lair:board-open-capture-permission'),
  setBoardCaptureTarget: (boardId: string) => { send('lair:board-capture-target', boardId); },
  captureShortcut: {
    get: () => invoke('lair:capture-shortcut-get'),
    set: (input: { enabled: boolean; accelerator: string }) => invoke('lair:capture-shortcut-set', input),
  },
  onPrepareClose(listener) {
    prepareCloseListeners.add(listener);
    return () => { prepareCloseListeners.delete(listener); };
  },
  onFlushDrafts(listener) {
    listenEvent('lair:flush-drafts', listener);
    return () => unlistenEvent('lair:flush-drafts', listener);
  },
  onGitChanged(listener) {
    listenEvent('lair:git-changed', listener);
    return () => unlistenEvent('lair:git-changed', listener);
  },
  previewFile: target => invoke('lair:preview-file', target),
  fileThumbnail: target => invoke('lair:file-thumbnail', target),
  fileInfo: target => invoke('lair:file-info', target),
  fileMedia: target => invoke('lair:file-media', target),
  fileAudioData: url => invoke('lair:file-audio-data', url),
  fileCanvas: target => invoke('lair:file-canvas', target),
  setCanvasInternet: (address, on) => invoke('lair:canvas-internet', address, on),
  onCanvasBlocked(listener) {
    const handler = (_event: unknown, info: { token?: unknown; url?: unknown }) => {
      if (typeof info?.token === 'string' && typeof info.url === 'string') listener({ token: info.token, url: info.url });
    };
    listenEvent('lair:canvas-blocked', handler);
    return () => unlistenEvent('lair:canvas-blocked', handler);
  },
  readHandoff: (sessionId, turnId) => invoke('lair:read-handoff', sessionId, turnId),
  readCompaction: (sessionId, compactionId) => invoke('lair:read-compaction', sessionId, compactionId),
  readRuleFile: (sessionId, turnId, path) => invoke('lair:read-rule-file', sessionId, turnId, path),
  writeRuleFile: (sessionId, turnId, path, version, text) => invoke('lair:write-rule-file', sessionId, turnId, path, version, text),
  commonRules: action => invoke('lair:common-rules', action),
  memory: action => invoke('lair:memory', action),
  commonMemory: action => invoke('lair:common-memory', action),
  projectRules: action => invoke('lair:project-rules', action),
  changes: action => invoke('lair:changes', action),
  editors: () => invoke('lair:editors'),
  openInEditor: request => invoke('lair:open-in-editor', request),
  projectFiles: action => invoke('lair:project-files', action),
  readDelegation: (sessionId, delegationId) => invoke('lair:read-delegation', sessionId, delegationId),
  readDelivery: (sessionId, turnId) => invoke('lair:read-delivery', sessionId, turnId),
  searchSessions: query => invoke('lair:search-sessions', query),
  findInSession: (sessionId, query) => invoke('lair:find-in-session', sessionId, query),
  saveFileCopy: target => invoke('lair:save-file-copy', target),
  copyImage: target => invoke('lair:copy-image', target),
  copyCapture: ref => invoke('lair:copy-capture', ref),
  saveCapture: (ref, suggestedName) => invoke('lair:save-capture', ref, suggestedName),
  saveVersionCopy: (folder, path, id) => invoke('lair:save-version-copy', folder, path, id),
  exportSession: sessionId => invoke('lair:export-session', sessionId),
  exportDelegation: (sessionId, delegationId) => invoke('lair:delegation-export', sessionId, delegationId),
  buildDiagnostics: sections => invoke('lair:build-diagnostics', sections),
  saveDiagnostics: id => invoke('lair:save-diagnostics', id),
  openLogFolder: which => invoke('lair:open-log-folder', which === 'this' || which === 'host' ? which : undefined),
  records: kind => invoke('lair:records', kind),
  copyText: text => invoke('lair:copy-text', text),
  listWorkspaceFiles: (scope, query) => invoke('lair:list-workspace-files', scope, query),
  watchWorkspace: scope => invoke('lair:watch-workspace', scope),
  watchFile: target => invoke('lair:watch-file', target),
  listSessionFiles: (sessionId, filter) => invoke('lair:list-session-files', sessionId, filter),
  removeUnusedFiles: targets => invoke('lair:remove-unused-files', targets),
  listRestoreLeftovers: () => invoke('lair:list-restore-leftovers'),
  removeRestoreLeftover: name => invoke('lair:remove-restore-leftover', name),
  listFileSessions: () => invoke('lair:list-file-sessions'),
  attachWorkspaceFiles: (sessionId, paths) => invoke('lair:attach-workspace-files', sessionId, paths),
  listFolder: request => invoke('lair:list-folder', request),
  attachFolderFiles: (sessionId, root, paths) => invoke('lair:attach-folder-files', sessionId, root, paths),
  sessionState: (sessionId, turnLimit, known, records, recordScope, localKnown) => {
    if (localKnown) return invoke('lair:session-state', sessionId, turnLimit, known, records, recordScope, localKnown);
    return recordScope !== undefined ? invoke('lair:session-state', sessionId, turnLimit, known, records, recordScope) : known === undefined ? invoke('lair:session-state', sessionId, turnLimit) : records === undefined ? invoke('lair:session-state', sessionId, turnLimit, known) : invoke('lair:session-state', sessionId, turnLimit, known, records);
  },
  // Channel argument types follow the last overload (withRecords: true). An omitted third argument becomes undefined and only true is accepted.
  sessionTurns: ((sessionId: string, turnIds: string[], withRecords?: true) => invoke('lair:session-turns', sessionId, turnIds, withRecords as true)) as unknown as LairBridge['sessionTurns'],
  restart: () => invoke('lair:restart'),
  onChanged(listener) {
    // Forward the backend change sequence in argument two only for string IDs and finite integer sequences.
    const handler = (_event: unknown, sessionId: unknown, change?: { changeEpoch?: unknown; changeSeq?: unknown } | null, scope?: unknown) => listener(typeof sessionId === 'string' ? sessionId : undefined,
      typeof change?.changeEpoch === 'string' && Number.isInteger(change.changeSeq) ? { changeEpoch: change.changeEpoch, changeSeq: change.changeSeq as number } : undefined, ...(scope === 'list' ? ['list' as const] : scope === 'pane-sets' ? ['pane-sets' as const] : scope === 'schedules' ? ['schedules' as const] : []));
    listenEvent('lair:changed', handler);
    return () => unlistenEvent('lair:changed', handler);
  },
  onFileChanged(listener) {
    const handler = (_event: unknown, path: unknown) => { if (typeof path === 'string') listener(path); };
    listenEvent('lair:file-changed', handler);
    return () => unlistenEvent('lair:file-changed', handler);
  },
  onWorkspaceChanged(listener) {
    const handler = (_event: unknown, stopped: unknown) => listener(stopped === true);
    listenEvent('lair:workspace-changed', handler);
    return () => unlistenEvent('lair:workspace-changed', handler);
  },
  onBackendError(listener) {
    // Localize backend notification wire text from the third argument.
    // The fourth argument identifies the notification. 'update-updated' prevents overlap with the release notes card.
    const handler = (_event: unknown, message: string, unavailable: boolean, i18n?: unknown, kind?: unknown) => listener(wireLocal(i18n, message), unavailable === true, kind === 'update-updated' ? kind : undefined);
    listenEvent('lair:error', handler);
    return () => unlistenEvent('lair:error', handler);
  },
  onOpenTarget(listener) {
    openTargetListeners.add(listener);
    if (heldTarget) { const target = heldTarget; heldTarget = null; queueMicrotask(() => listener(target)); }
    return () => { openTargetListeners.delete(listener); };
  },
  onAttention(listener) {
    const handler = (_event: unknown, value: AttentionEvent) => { if (value && typeof value.sessionId === 'string') listener(value); };
    listenEvent('lair:attention', handler);
    return () => unlistenEvent('lair:attention', handler);
  },
  onFind(listener) {
    const handler = (_event: unknown, action: FindAction) => { if (action === 'open' || action === 'next' || action === 'previous') listener(action); };
    listenEvent('lair:find', handler);
    return () => unlistenEvent('lair:find', handler);
  },
  onShowDiagnostics(listener) {
    diagnosticsListeners.add(listener);
    if (heldDiagnostics) { heldDiagnostics = false; queueMicrotask(() => listener()); }
    return () => { diagnosticsListeners.delete(listener); };
  },
  onShowImportedFolders(listener) {
    importedFoldersListeners.add(listener);
    if (heldImportedFolders) { heldImportedFolders = false; queueMicrotask(() => listener()); }
    return () => { importedFoldersListeners.delete(listener); };
  },
  onRecordsPhase(listener) {
    recordsPhaseListeners.add(listener);
    // Query status on reload because long requests delay updates. Discard the reply if a newer event arrives first.
    const asked = recordsPhaseSeq;
    invoke('lair:records-phase').then((value: unknown) => {
      if (asked !== recordsPhaseSeq || !recordsPhaseListeners.has(listener)) return;
      const phase = asRecordsPhase(value);
      if (phase) listener(phase);
    }, () => undefined);
    return () => { recordsPhaseListeners.delete(listener); };
  },
  onFormatUpgrade(listener) {
    formatUpgradeListeners.add(listener);
    // Query once for events missed before subscription. Discard the reply if a newer event arrives first.
    const asked = formatUpgradeSeq;
    invoke('lair:format-upgrade').then((value: unknown) => {
      if (asked !== formatUpgradeSeq || !formatUpgradeListeners.has(listener)) return;
      listener(asUpgradeStep(value));
    }, () => undefined);
    return () => { formatUpgradeListeners.delete(listener); };
  },
  platform: process.platform,
  hostPlatform,
  onDraftChanged(listener) {
    const handler = (_event: unknown, sessionId: unknown, draft: { text?: unknown; revision?: unknown }) => {
      if (typeof sessionId === 'string' && draft && typeof draft.text === 'string' && typeof draft.revision === 'number') listener(sessionId, { text: draft.text, revision: draft.revision });
    };
    listenEvent('lair:draft-changed', handler);
    return () => unlistenEvent('lair:draft-changed', handler);
  },
  onNotesChanged(listener) {
    const handler = (_event: unknown, change: { kind?: unknown; note?: { id?: unknown }; id?: unknown }) => {
      if (change && ((change.kind === 'saved' && change.note && typeof change.note.id === 'string') || (change.kind === 'deleted' && typeof change.id === 'string'))) {
        listener(change as Parameters<typeof listener>[0]);
      }
    };
    listenEvent('lair:notes-changed', handler);
    return () => unlistenEvent('lair:notes-changed', handler);
  },
  onBoardsChanged(listener) {
    const handler = (_event: unknown, change: { boardId?: unknown; revision?: unknown; cardIds?: unknown }) => {
      if (change && (change.boardId === null || typeof change.boardId === 'string') && typeof change.revision === 'number') {
        listener(change as Parameters<typeof listener>[0]);
      }
    };
    listenEvent('lair:boards-changed', handler);
    return () => unlistenEvent('lair:boards-changed', handler);
  },
  onWindowState(listener) {
    const handler = (_event: unknown, state: { fullscreen?: unknown; maximized?: unknown }) => {
      if (typeof state?.fullscreen === 'boolean') listener({ fullscreen: state.fullscreen, ...(typeof state.maximized === 'boolean' ? { maximized: state.maximized } : {}) });
    };
    listenEvent('lair:window-state', handler);
    return () => unlistenEvent('lair:window-state', handler);
  },
  onCommand(listener) {
    commandListeners.add(listener);
    if (heldCommand) { const held = heldCommand; heldCommand = null; queueMicrotask(() => listener(held.command, held.notKey, held.destination)); }
    return () => { commandListeners.delete(listener); };
  },
  onUpdateRestarting(listener) {
    const handler = (_event: unknown, on?: unknown) => listener(on === true);
    listenEvent('lair:update-restarting', handler);
    return () => unlistenEvent('lair:update-restarting', handler);
  },
  startupUpdate: argValue('lair-startup-update') === '1',
  deferWindowLayout(resume: () => void) {
    if (waitingForActivation) activateLayout = resume;
    return waitingForActivation;
  },
  windowLayoutSaved: () => send('lair:window-layout-saved'),
  windowSlot: /^[1-9]\d*$/.test(argValue('lair-window-slot') ?? '') && Number.isSafeInteger(Number(argValue('lair-window-slot'))) ? Number(argValue('lair-window-slot')) : undefined,
  windowStart: argValue('lair-window-start') === 'restored' ? 'restored' : argValue('lair-window-start') === 'fresh' ? 'fresh' : undefined,
  closeWindow: () => send('lair:close-window'),
  switchTarget: (targetId, callId) => invoke('lair:window-switch-target', { targetId, ...(typeof callId === 'string' ? { callId } : {}) }) as Promise<TargetSwitchOutcome | void>,
  openTargetWindow: (targetId, options) => invoke('lair:window-open-target', { targetId, ...(typeof options?.waitMs === 'number' ? { waitMs: options.waitMs } : {}) }) as Promise<TargetWindowOpened | void>,
  computers: () => invoke('lair:computers') as Promise<ComputerEntry[]>,
  disconnectComputer: hostId => invoke('lair:computer-disconnect', { hostId }).then(() => undefined),
  paneSetsLegacy: () => invoke('lair:pane-sets-legacy') as ReturnType<NonNullable<WindowChromeBridge['paneSetsLegacy']>>,
  transferPeers: () => invoke('lair:transfer-peers') as ReturnType<NonNullable<WindowChromeBridge['transferPeers']>>,
  transferStart: input => invoke('lair:transfer-start', input) as ReturnType<NonNullable<WindowChromeBridge['transferStart']>>,
  transferApply: input => invoke('lair:transfer-apply', input) as ReturnType<NonNullable<WindowChromeBridge['transferApply']>>,
  transferCancel: input => invoke('lair:transfer-cancel', input) as ReturnType<NonNullable<WindowChromeBridge['transferCancel']>>,
  transferUndo: input => invoke('lair:transfer-undo', input) as ReturnType<NonNullable<WindowChromeBridge['transferUndo']>>,
  settingsComparePeers: () => invoke('lair:settings-compare-peers') as ReturnType<NonNullable<WindowChromeBridge['settingsComparePeers']>>,
  settingsCompare: input => invoke('lair:settings-compare', input) as ReturnType<NonNullable<WindowChromeBridge['settingsCompare']>>,
  settingsApply: input => invoke('lair:settings-apply', input) as ReturnType<NonNullable<WindowChromeBridge['settingsApply']>>,
  transferRetarget: input => invoke('lair:transfer-retarget', input) as ReturnType<NonNullable<WindowChromeBridge['transferRetarget']>>,
  onTransferProgress(listener) {
    const handler = (_event: unknown, progress: TransferProgress) => listener(progress);
    listenEvent('lair:transfer-progress', handler);
    return () => unlistenEvent('lair:transfer-progress', handler);
  },
  computerSessions: (hostId, query) => invoke('lair:computer-sessions', { hostId, query }) as ReturnType<NonNullable<WindowChromeBridge['computerSessions']>>,
  computerSend: (hostId, sessionId, text) => invoke('lair:computer-send', { hostId, sessionId, text }) as ReturnType<NonNullable<WindowChromeBridge['computerSend']>>,
  computerResources: (hostId, request) => invoke('lair:computer-resources', { hostId, request }) as ReturnType<NonNullable<WindowChromeBridge['computerResources']>>,
  onComputersChanged(listener) {
    const handler = () => listener();
    listenEvent('lair:computers-changed', handler);
    return () => unlistenEvent('lair:computers-changed', handler);
  },
  onWindowSwitchState(listener) {
    const handler = (_event: unknown, state: { targetId?: unknown; phase?: unknown; message?: unknown }) => {
      if (typeof state?.targetId === 'string' && (state.phase === 'connecting' || state.phase === 'loading' || state.phase === 'failed')) {
        listener({ targetId: state.targetId, phase: state.phase, ...(typeof state.message === 'string' ? { message: state.message } : {}) });
      }
    };
    listenEvent('lair:window-switch-state', handler);
    return () => unlistenEvent('lair:window-switch-state', handler);
  },
  setWindowButtonsHidden: hidden => send('lair:window-buttons-hidden', hidden),
  windowControl: action => { if (action === 'minimize' || action === 'toggle-maximize') send('lair:window-control', action); },
  // Send only main-process command IDs listed in commands.ts.
  runMenuCommand: command => { if ((MAIN_COMMANDS as readonly unknown[]).includes(command)) send('lair:run-menu-command', command); },
  quitApp: () => send('lair:quit-app'),
  rendererReady: () => { send('lair:renderer-ready'); setTimeout(() => longTasks.disconnect(), STARTUP_WATCH_MS); },
  // Subscribe to lair command and link prefills, then send cliReady once to start delivery.
  onPrefillNew(listener) {
    const handler = (_event: unknown, value: PrefillNew) => { if (value && typeof value === 'object' && (value.source === 'link' || value.source === 'cli' || value.source === 'browser')) listener(value); };
    listenEvent('lair:prefill-new', handler);
    return () => unlistenEvent('lair:prefill-new', handler);
  },
  onMcpAddLink(listener) {
    const handler = (_event: unknown, value: McpAddLink) => {
      const transport = value && typeof value === 'object' ? value.transport : null;
      if (transport && typeof transport === 'object' && (transport.kind === 'http' || transport.kind === 'stdio') && Array.isArray(value.envNames) && Array.isArray(value.headerNames)) listener(value);
    };
    listenEvent('lair:mcp-add-link', handler);
    return () => unlistenEvent('lair:mcp-add-link', handler);
  },
  cliReady: () => send('lair:cli-ready'),
  cliTicketDone: done => send('lair:cli-ticket-done', done),
  mcpLinkDone: id => send('lair:mcp-link-done', id),
  cliInstallStatus: () => invoke('lair:cli-install-status'),
  cliInstall: () => invoke('lair:cli-install'),
  cliUninstall: () => invoke('lair:cli-uninstall'),
  linkHandlerStatus: () => invoke('lair:link-handler-status'),
  linkHandlerSet: () => invoke('lair:link-handler-set'),
  appInfo: { version: argValue('lair-app-version') ?? '', build: argValue('lair-app-build') ?? '', packaged: argValue('lair-app-packaged') === '1' },
  pseudoLocale: argValue('lair-pseudo-locale') === '1' && argValue('lair-app-packaged') !== '1',
  theme: {
    get: () => invoke('lair:ui-theme'),
    set: preference => invoke('lair:set-ui-theme', preference),
    setConvColor: display => invoke('lair:set-ui-theme', null, display),
    onChange: listener => { themeListeners.add(listener); return () => themeListeners.delete(listener); },
    custom: {
      initial: customInitial,
      // Use themeId as the lair:theme-read viewer argument for a one-time read. Otherwise omit arguments.
      read: options => (typeof options?.themeId === 'string' ? invoke('lair:theme-read', { active: options.themeId }) : invoke('lair:theme-read')),
      request: request => themeRequest(request),
      exportThemeFile: (themeId, source) => invoke('lair:theme-export-file', themeId, source),
      inspectThemeFile: () => invoke('lair:theme-import-file-inspect'),
      importThemeFile: (packageId, name) => invoke('lair:theme-import-file', packageId, name),
      discardThemeImport: packageId => invoke('lair:theme-import-file-discard', packageId),
      pickThemeVideo: () => invoke('lair:theme-video-pick'),
      onChange: listener => {
        const handler = (_event: unknown, snapshot: Parameters<typeof listener>[0]) => listener(snapshot);
        listenEvent('lair:theme-custom', handler);
        return () => unlistenEvent('lair:theme-custom', handler);
      },
    },
  },
  update: {
    status: () => invoke('lair:update-status'),
    check: () => invoke('lair:update-check'),
    download: () => invoke('lair:update-download'),
    cancel: () => invoke('lair:update-cancel'),
    apply: () => invoke('lair:update-apply'),
    setAutoCheck: on => invoke('lair:update-auto', on),
    openFolder: () => invoke('lair:update-open-folder'),
    onStatus: listener => { updateListeners.add(listener); return () => updateListeners.delete(listener); },
  },
  closeBehavior: {
    get: () => invoke('lair:close-behavior'),
    set: mode => invoke('lair:set-close-behavior', mode),
  },
  // Remote windows also use local app zoom via src/desktop/ui-zoom.ts.
  uiZoom: {
    get: () => invoke('lair:ui-zoom-get'),
    set: factor => send('lair:ui-zoom-set', factor),
    onChange(listener) {
      const handler = (_event: unknown, factor: unknown) => { if (typeof factor === 'number' && Number.isFinite(factor)) listener(factor); };
      listenEvent('lair:ui-zoom', handler);
      return () => unlistenEvent('lair:ui-zoom', handler);
    },
  },
  terminal: terminalBridge(),
  browser: {
    // Delay tab queries until activation attaches the staged page's browser to avoid a spurious unavailable-browser banner.
    tabs: (projectKey, options?: { restore?: boolean }) => (waitingForActivation ? activated : Promise.resolve()).then(() => invoke('lair:browser-tabs', projectKey, options)),
    open: (projectKey, folder, url, focus) => invoke('lair:browser-open', projectKey, folder, url, focus === true),
    navigate: (tabId, target) => invoke('lair:browser-navigate', tabId, target),
    navHistory: tabId => invoke('lair:browser-nav-history', tabId),
    navigateHistory: (tabId, offset, url) => invoke('lair:browser-navigate', tabId, { action: 'history', offset, url }),
    close: tabId => invoke('lair:browser-close', tabId),
    pin: (tabId, on) => invoke('lair:browser-pin', tabId, on),
    mute: (tabId, on) => invoke('lair:browser-mute', tabId, on),
    move: (tabId, toIndex) => invoke('lair:browser-move', tabId, toIndex),
    duplicate: tabId => invoke('lair:browser-duplicate', tabId),
    reopenClosed: (projectKey, folder) => invoke('lair:browser-reopen', projectKey, folder),
    show: (tabId, bounds, gen) => send('lair:browser-show', tabId, bounds, gen),
    setPanelActive: active => send('lair:browser-panel-active', active),
    cover: (tabId, gen) => invoke('lair:browser-cover', tabId, gen),
    console: tabId => invoke('lair:browser-console', tabId),
    answerDialog: (tabId, accept, text, seq) => invoke('lair:browser-answer-dialog', tabId, accept, text, seq),
    continueCertificate: tabId => invoke('lair:browser-continue-certificate', tabId),
    clearData: (projectKey, expected) => invoke('lair:browser-clear-data', projectKey, expected),
    storageMode: () => invoke('lair:browser-storage-mode'),
    setStorageMode: mode => invoke('lair:browser-set-storage-mode', mode),
    devtools: tabId => invoke('lair:browser-devtools', tabId),
    downloadCancel: tabId => invoke('lair:browser-download-cancel', tabId),
    downloadShow: tabId => invoke('lair:browser-download-show', tabId),
    openExternal: tabId => invoke('lair:browser-open-external', tabId),
    share: (tabId, sessionId) => invoke('lair:browser-share', tabId, sessionId),
    takeover: (tabId, on) => invoke('lair:browser-takeover', tabId, on),
    keep: (tabId, on) => invoke('lair:browser-keep', tabId, on),
    dismissBlocked: (tabId, id) => invoke('lair:browser-dismiss-blocked', tabId, id),
    allowBlockedOrigin: (tabId, id, scope) => invoke('lair:browser-allow-blocked', tabId, id, scope),
    thumb: tabId => invoke('lair:browser-thumb', tabId),
    onTidied(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { projectKey?: unknown; sessionId?: unknown; count?: unknown } | null;
        if (item && typeof item.projectKey === 'string' && typeof item.sessionId === 'string' && typeof item.count === 'number') listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-tidied', handler);
      return () => unlistenEvent('lair:browser-tidied', handler);
    },
    candidates: (projectKey, folder, ports) => invoke('lair:browser-candidates', projectKey, folder, ports),
    pick: (tabId, on) => invoke('lair:browser-pick', tabId, on),
    onPick(listener) {
      const handler = (_event: unknown, value: unknown) => { if (value && typeof (value as { tabId?: unknown }).tabId === 'string') listener(value as Parameters<typeof listener>[0]); };
      listenEvent('lair:browser-pick', handler);
      return () => unlistenEvent('lair:browser-pick', handler);
    },
    onChoice(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { tabId?: unknown; sessionId?: unknown; label?: unknown } | null;
        if (item && typeof item.tabId === 'string' && typeof item.sessionId === 'string' && typeof item.label === 'string') listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-choice', handler);
      return () => unlistenEvent('lair:browser-choice', handler);
    },
    onPickEnd(listener) {
      const handler = (_event: unknown, value: unknown) => { if (typeof value === 'string') listener(value); };
      listenEvent('lair:browser-pick-end', handler);
      return () => unlistenEvent('lair:browser-pick-end', handler);
    },
    area: (tabId, on) => invoke('lair:browser-area', tabId, on),
    onArea(listener) {
      const handler = (_event: unknown, value: unknown) => { if (value && typeof (value as { tabId?: unknown }).tabId === 'string') listener(value as Parameters<typeof listener>[0]); };
      listenEvent('lair:browser-area', handler);
      return () => unlistenEvent('lair:browser-area', handler);
    },
    onPickToggle(listener) {
      const handler = (_event: unknown, value: unknown) => { if (typeof value === 'string') listener(value); };
      listenEvent('lair:browser-pick-toggle', handler);
      return () => unlistenEvent('lair:browser-pick-toggle', handler);
    },
    onReopenShortcut(listener) {
      const handler = (_event: unknown, value: unknown) => { if (typeof value === 'string') listener(value); };
      listenEvent('lair:browser-reopen-shortcut', handler);
      return () => unlistenEvent('lair:browser-reopen-shortcut', handler);
    },
    onBookmarkShortcut(listener) {
      const handler = (_event: unknown, value: unknown) => { if (typeof value === 'string') listener(value); };
      listenEvent('lair:browser-bookmark-shortcut', handler);
      return () => unlistenEvent('lair:browser-bookmark-shortcut', handler);
    },
    setWidth: (tabId, width) => invoke('lair:browser-width', tabId, width),
    // Basic user controls are available only on the local desktop.
    zoom: (tabId, step) => invoke('lair:browser-zoom', tabId, step),
    find: (tabId, text, options) => invoke('lair:browser-find', tabId, text, options),
    stopFind: tabId => invoke('lair:browser-find-stop', tabId),
    pageAction: (tabId, token, action) => invoke('lair:browser-page-action', tabId, token, action),
    print: tabId => invoke('lair:browser-print', tabId),
    savePdf: tabId => invoke('lair:browser-pdf', tabId),
    answerPermission: (tabId, id, answer) => invoke('lair:browser-permission-answer', tabId, id, answer),
    sitePermissions: projectKey => invoke('lair:browser-site-permissions', projectKey),
    removeSitePermission: (projectKey, origin, kind) => invoke('lair:browser-site-permission-remove', projectKey, origin, kind),
    downloads: (projectKey, check) => invoke('lair:browser-downloads', projectKey, check === true),
    downloadControl: (projectKey, id, action) => invoke('lair:browser-download-control', projectKey, id, action),
    onDownloadsChanged(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { projectKey?: unknown; entry?: { id?: unknown } | null; removed?: unknown } | null;
        if (!item || typeof item.projectKey !== 'string') return;
        const entry = item.entry && typeof item.entry.id === 'string';
        const removed = Array.isArray(item.removed) && item.removed.every(id => typeof id === 'string');
        if (entry || removed) listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-downloads-changed', handler);
      return () => unlistenEvent('lair:browser-downloads-changed', handler);
    },
    history: (projectKey, query) => invoke('lair:browser-history', projectKey, query),
    historyDelete: (projectKey, target) => invoke('lair:browser-history-delete', projectKey, target),
    historySuggest: (projectKey, text) => invoke('lair:browser-history-suggest', projectKey, text),
    bookmarks: projectKey => invoke('lair:browser-bookmarks', projectKey),
    bookmarkControl: (projectKey, action) => invoke('lair:browser-bookmark-control', projectKey, action),
    // Login vault operations are user-only. Events report this tab's saved login count and save prompts.
    vaultList: projectKey => invoke('lair:browser-vault-list', projectKey),
    vaultDelete: (projectKey, ids) => invoke('lair:browser-vault-delete', projectKey, ids),
    vaultForget: (projectKey, origins) => invoke('lair:browser-vault-forget', projectKey, origins),
    vaultFill: (tabId, id, part) => invoke('lair:browser-vault-fill', tabId, id, part),
    vaultCode: (projectKey, input) => invoke('lair:browser-vault-code', projectKey, input),
    vaultCodeCancel: () => invoke('lair:browser-vault-code-cancel'),
    vaultCodeRemove: (projectKey, id) => invoke('lair:browser-vault-code-remove', projectKey, id),
    vaultCodeCopy: (projectKey, id) => invoke('lair:browser-vault-code-copy', projectKey, id),
    importSources: projectKey => invoke('lair:browser-import-sources', projectKey),
    importPick: projectKey => invoke('lair:browser-import-pick', projectKey),
    importStart: (projectKey, input) => invoke('lair:browser-import-start', projectKey, input),
    importCancel: () => invoke('lair:browser-import-cancel'),
    importDeleteFile: token => invoke('lair:browser-import-delete-file', token),
    onImportProgress(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { phase?: unknown; read?: unknown; saved?: unknown } | null;
        if (item && typeof item.phase === 'string' && typeof item.read === 'number' && typeof item.saved === 'number') listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-import-progress', handler);
      return () => unlistenEvent('lair:browser-import-progress', handler);
    },
    profileGet: (projectKey, id) => invoke('lair:browser-profile-get', projectKey, id),
    profileSave: (projectKey, input) => invoke('lair:browser-profile-save', projectKey, input),
    profileRemove: (projectKey, ids) => invoke('lair:browser-profile-remove', projectKey, ids),
    profileFillPreview: (tabId, profileId) => invoke('lair:browser-profile-fill-preview', tabId, profileId),
    profileFill: (tabId, planId, section, on) => invoke('lair:browser-profile-fill', tabId, planId, section, on),
    loginAnswer: (tabId, offerId, answer) => invoke('lair:browser-login-answer', tabId, offerId, answer),
    loginStates: () => invoke('lair:browser-login-states'),
    onLogin(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { tabId?: unknown; logins?: unknown; offer?: unknown } | null;
        if (item && typeof item.tabId === 'string' && typeof item.logins === 'number' && (item.offer === null || typeof item.offer === 'object')) listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-login', handler);
      return () => unlistenEvent('lair:browser-login', handler);
    },
    onHistoryChanged(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { projectKey?: unknown; kind?: unknown } | null;
        if (item && typeof item.projectKey === 'string' && (PREVIEW_HISTORY_CHANGE_KINDS as readonly unknown[]).includes(item.kind)) listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-history-changed', handler);
      return () => unlistenEvent('lair:browser-history-changed', handler);
    },
    onBookmarksChanged(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { projectKey?: unknown; bookmarks?: unknown } | null;
        if (item && typeof item.projectKey === 'string' && Array.isArray(item.bookmarks)) listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-bookmarks-changed', handler);
      return () => unlistenEvent('lair:browser-bookmarks-changed', handler);
    },
    onFound(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { tabId?: unknown; gen?: unknown; active?: unknown; matches?: unknown } | null;
        if (item && typeof item.tabId === 'string' && typeof item.gen === 'number' && typeof item.active === 'number' && typeof item.matches === 'number') listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-found', handler);
      return () => unlistenEvent('lair:browser-found', handler);
    },
    onFindShortcut(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { tabId?: unknown; action?: unknown } | null;
        if (item && typeof item.tabId === 'string' && (item.action === 'open' || item.action === 'next' || item.action === 'previous')) listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-find-shortcut', handler);
      return () => unlistenEvent('lair:browser-find-shortcut', handler);
    },
    onFocusAddress(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { tabId?: unknown } | null;
        if (item && typeof item.tabId === 'string') listener(item.tabId);
      };
      listenEvent('lair:browser-focus-address', handler);
      return () => unlistenEvent('lair:browser-focus-address', handler);
    },
    onTabKey(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { tabId?: unknown; action?: unknown; tab?: unknown } | null;
        if (!item || typeof item.tabId !== 'string') return;
        const numbered = item.action === 'select-tab' && (item.tab === 'last' || (typeof item.tab === 'number' && Number.isInteger(item.tab) && item.tab >= 1 && item.tab <= 8));
        if (numbered || item.action === 'show-tab' || item.action === 'new-tab' || item.action === 'close-tab' || item.action === 'next-tab' || item.action === 'previous-tab') listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-tab-key', handler);
      return () => unlistenEvent('lair:browser-tab-key', handler);
    },
    onPageMenu(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { tabId?: unknown; token?: unknown; gen?: unknown; x?: unknown; y?: unknown; items?: unknown } | null;
        if (item && typeof item.tabId === 'string' && typeof item.token === 'string' && typeof item.gen === 'number' && typeof item.x === 'number' && typeof item.y === 'number' && Array.isArray(item.items)) listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-page-menu', handler);
      return () => unlistenEvent('lair:browser-page-menu', handler);
    },
    attachImage: (sessionId, source) => invoke('lair:browser-attach-image', sessionId, source),
    attachTab: (sessionId, tabId, language) => invoke('lair:browser-attach-tab', sessionId, tabId, language),
    attachCheck: async (sessionId, attachmentIds) => {
      const raw = await invoke('lair:browser-attach-check', sessionId, attachmentIds) as Record<string, unknown> | null;
      const checked: Record<string, PreviewAttachCheckEntry> = {};
      for (const [id, value] of Object.entries(raw ?? {})) {
        const item = value as { state?: unknown; tabId?: unknown; url?: unknown; title?: unknown } | null;
        if (!item || typeof item !== 'object' || typeof item.tabId !== 'string' || typeof item.url !== 'string' || typeof item.title !== 'string') continue;
        if (!(PREVIEW_ATTACH_CHECK_STATES as readonly unknown[]).includes(item.state)) continue;
        checked[id] = { state: item.state as PreviewAttachCheckState, tabId: item.tabId, url: item.url, title: item.title };
      }
      return checked;
    },
    onDetected(listener) {
      const handler = (_event: unknown, value: unknown) => {
        const item = value as { terminalId?: unknown; folder?: unknown; url?: unknown } | null;
        if (item && typeof item.terminalId === 'string' && typeof item.folder === 'string' && typeof item.url === 'string') listener(item as Parameters<typeof listener>[0]);
      };
      listenEvent('lair:browser-detected', handler);
      return () => unlistenEvent('lair:browser-detected', handler);
    },
    onTab(listener) {
      const handler = (_event: unknown, value: unknown) => { if (value && typeof (value as { id?: unknown }).id === 'string') listener(value as Parameters<typeof listener>[0]); };
      listenEvent('lair:browser-tab', handler);
      return () => unlistenEvent('lair:browser-tab', handler);
    },
    // Local desktop Chrome extension connection via src/desktop/browser/chrome/door.ts.
    chrome: {
      state: () => invoke('lair:browser-chrome-state'),
      onChanged(listener) {
        const handler = (_event: unknown, change?: Parameters<typeof listener>[0]) => listener(change);
        listenEvent('lair:browser-chrome-changed', handler);
        return () => unlistenEvent('lair:browser-chrome-changed', handler);
      },
      view: input => invoke('lair:browser-chrome-view', input),
      stream: (streamId, op, frameId) => send('lair:browser-chrome-stream', { streamId, op, frameId }),
      input: input => send('lair:browser-chrome-input', input),
      showWindow: id => invoke('lair:browser-chrome-show-window', { id }),
      disconnect: (id, action) => invoke('lair:browser-chrome-disconnect', { id, action }),
      onFrame(listener) {
        const handler = (_event: unknown, frame: unknown) => { if (frame && typeof (frame as { streamId?: unknown }).streamId === 'string') listener(frame as Parameters<typeof listener>[0]); };
        listenEvent('lair:browser-chrome-frame', handler);
        return () => unlistenEvent('lair:browser-chrome-frame', handler);
      },
      onStalled(listener) {
        const handler = (_event: unknown, value: unknown) => { if (value && typeof (value as { streamId?: unknown }).streamId === 'string') listener(value as Parameters<typeof listener>[0]); };
        listenEvent('lair:browser-chrome-stalled', handler);
        return () => unlistenEvent('lair:browser-chrome-stalled', handler);
      },
      onPointer(listener) {
        const handler = (_event: unknown, value: unknown) => { if (value && typeof (value as { streamId?: unknown }).streamId === 'string') listener(value as Parameters<typeof listener>[0]); };
        listenEvent('lair:browser-chrome-pointer', handler);
        return () => unlistenEvent('lair:browser-chrome-pointer', handler);
      },
      onActivated(listener) {
        const handler = (_event: unknown, value: unknown) => { if (value && typeof (value as { streamId?: unknown }).streamId === 'string') listener(value as Parameters<typeof listener>[0]); };
        listenEvent('lair:browser-chrome-activated', handler);
        return () => unlistenEvent('lair:browser-chrome-activated', handler);
      },
    },
    // Detached windows are local desktop only.
    window: {
      state: () => invoke('lair:browser-window-state'),
      request: restore => invoke('lair:browser-window-request', restore),
      ready: () => invoke('lair:browser-window-ready'),
      giveBack: () => invoke('lair:browser-window-give-back'),
      front: () => invoke('lair:browser-window-front'),
      toPrimary: () => invoke('lair:browser-window-to-primary'),
      onSurface(handler) {
        const listener = (_event: unknown, value: unknown) => {
          const state = value as { surface?: unknown; gen?: unknown } | null;
          if (state && (state.surface === 'panel' || state.surface === 'window') && typeof state.gen === 'number') handler(value as Parameters<typeof handler>[0]);
        };
        listenEvent('lair:browser-surface', listener);
        return () => unlistenEvent('lair:browser-surface', listener);
      },
      onRelayout(handler) {
        const listener = () => handler();
        listenEvent('lair:browser-relayout', listener);
        return () => unlistenEvent('lair:browser-relayout', listener);
      },
    },
  },
  remote: {
    mode: remoteMode,
    hostId: remoteMode === 'remote' ? remoteHostId : null,
    connect: params => invoke('lair:remote-connect', params),
    guest: action => invoke('lair:remote-guest', action),
    sshConnect: params => invoke('lair:remote-ssh-connect', params),
    ssh: params => invoke('lair:remote-ssh', params),
    onSshState(listener) {
      const handler = (_event: unknown, state: RemoteSshStateEvent) => { if (state && typeof state.state === 'string') listener(state); };
      listenEvent('lair:remote-ssh-state', handler);
      return () => unlistenEvent('lair:remote-ssh-state', handler);
    },
    cloudflare: params => invoke('lair:remote-cloudflare', params),
    onCloudflareState(listener) {
      const handler = (_event: unknown, status: RemoteCloudflareStatus) => { if (status && typeof status === 'object' && typeof status.binary === 'object') listener(status); };
      listenEvent('lair:remote-cloudflare-state', handler);
      return () => unlistenEvent('lair:remote-cloudflare-state', handler);
    },
    // Local windows have no host greeting. Remote windows return greeting capabilities from guest status.
    hostFeatures: async () => {
      if (remoteMode !== 'remote') return null;
      const state = await invoke('lair:remote-guest', { kind: 'state' }) as { hostFeatures?: unknown } | null;
      return Array.isArray(state?.hostFeatures) ? state.hostFeatures.filter((item): item is string => typeof item === 'string') : null;
    },
    onConnection(listener) {
      const handler = (_event: unknown, state: RemoteConnection) => { if (state && typeof state.phase === 'string') listener(state); };
      listenEvent('lair:remote-connection', handler);
      return () => unlistenEvent('lair:remote-connection', handler);
    },
    onEvent(listener) {
      const handler = (_event: unknown, channel: unknown, value: unknown) => { if (typeof channel === 'string') listener(channel, value); };
      listenEvent('lair:remote-event', handler);
      return () => unlistenEvent('lair:remote-event', handler);
    },
    // Send the high-volume remote screen port directly via the lair-screen-port window message to avoid bridge copies.
    screen: () => send('lair:screen-connect'),
    host: action => invoke('lair:remote-host', action),
    onHostStatus(listener) {
      const handler = (_event: unknown, status: RemoteStatus) => { if (status && typeof status.state === 'string') listener(status); };
      listenEvent('lair:remote-status', handler);
      return () => unlistenEvent('lair:remote-status', handler);
    },
  },
};

listenEvent('lair:screen-port', event => { window.postMessage('lair-screen-port', '*', event.ports); });

// Signal after painting the input lock and masking secrets. Remote streaming starts only after this signal.
// Let UI subscribers mask first and wait two paints. Signal immediately for hidden windows.
listenEvent('lair:remote-status', (_event, status: { controlLocked?: unknown } | null, seq?: unknown) => {
  // Toggle the lock independently of Settings rendering. Even when input focus suppresses rerendering, CSS must mask
  // the connection code and QR (data-secret) before signaling. On unlock, remove the marker and return.
  document.documentElement?.classList.toggle('lair-control-locked', status?.controlLocked === true);
  if (!status?.controlLocked || typeof seq !== 'number') return;
  const shown = () => send('lair:remote-status-shown', seq);
  if (document.visibilityState === 'visible') requestAnimationFrame(() => requestAnimationFrame(shown)); else shown();
});

// Signal after first paint when idle so starting remote access in the main process does not delay startup.
// Hidden windows have nothing to paint and signal immediately.
window.addEventListener('load', () => {
  const painted = () => send('lair:first-paint');
  if (document.visibilityState === 'visible') requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(painted, { timeout: 2000 })));
  else painted();
}, { once: true });

// Report long pauses of this page for the startup record. The main process drops them once startup is over.
const longTasks = new PerformanceObserver(list => {
  for (const { startTime, duration } of list.getEntries()) {
    if (duration > STARTUP_STALL_MS) send('lair:startup-stall', Math.round(performance.timeOrigin + startTime), Math.round(duration));
  }
});
longTasks.observe({ type: 'longtask', buffered: true });
// rendererReady releases it earlier; this also covers a first screen that never becomes ready.
setTimeout(() => longTasks.disconnect(), STARTUP_WATCH_MS * 2);

// Pick project material files locally and return only paths. The renderer accesses this narrowly outside LairBridge.
const chooseSourceFiles = (): Promise<string[] | null> => invoke('lair:choose-source-files');
// Likewise return only local paths for archive additions. The renderer skips this picker in remote mode.
const chooseArchiveFiles = (): Promise<string[] | null> => invoke('lair:choose-archive-files');
const chooseFolders = async (purpose: 'project'): Promise<string[]> => {
  const picked = await invoke('lair:choose-folders', purpose);
  return Array.isArray(picked) ? picked.filter((item: unknown): item is string => typeof item === 'string') : [];
};
const appCommandBridge: Pick<AppCommandBridge, 'onAppCommand' | 'onAppCommandHurry' | 'replyAppCommand'> = { onAppCommand, onAppCommandHurry, replyAppCommand };
const themeWriteBridge: { themeWrite: ThemeWriteBridge } = { themeWrite: { request: (request, deadline) => themeRequest(request, typeof deadline === 'number' ? deadline : undefined) } };
// Release deferred restore writes on staged page activation or active page reload.
let waitingForActivation = argValue('lair-window-staged') === '1';
let activateLayout: (() => void) | undefined;
let markActivated: () => void = () => undefined;
const activated = new Promise<void>(resolve => { markActivated = resolve; });
if (waitingForActivation) {
  const release = (): void => {
    unlistenEvent('lair:window-state', stateChanged);
    window.removeEventListener('pagehide', release);
  };
  const stateChanged = (_event: unknown, state: { active?: boolean }): void => {
    if (!state?.active) return;
    release();
    waitingForActivation = false;
    markActivated();
    activateLayout?.();
    activateLayout = undefined;
  };
  listenEvent('lair:window-state', stateChanged);
  window.addEventListener('pagehide', release, { once: true });
}
const mdDiff: MdDiffBridge = {
  compareCodeLines: (texts, labels) => invoke('lair:md-code-diff', texts, labels),
  alignMdBlocks: (a, b) => invoke('lair:md-diff', a, b),
};
contextBridge.exposeInMainWorld('lair', Object.freeze({
  ...mdDiff,
  ...bridge,
  ...themeWriteBridge,
  chooseSourceFiles,
  chooseArchiveFiles,
  ...appCommandBridge,
  ...(remoteMode === 'local' ? {
    chooseFolders,
    editSessions: (items: import('../shared/change-stamp').SessionEdit<import('../shared/contracts').AppRequest>[]) => invoke('lair:request', { kind: 'session-edits', items } satisfies import('../shared/change-stamp').SessionEditsRequest<import('../shared/contracts').AppRequest>),
  } : {}),
}));
