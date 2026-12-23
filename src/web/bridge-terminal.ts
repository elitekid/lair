/** Browser terminal at /lair/web/terminal. Restore attachments, size and colors, never replay in/ack after disconnect, and notify subscribers of host resets. */
import type { TerminalBridge, TerminalScreen } from '../shared/contracts';
import type { IpcChannel } from '../shared/ipc-channels';
import { WEB_CONTRACT } from '../remote/shared';
import { t } from '../shared/i18n/web';
import { TERMINAL_COPIES_PER_DROP } from '../shared/session-run';
import { uploadTerminalCopy } from './bridge-files';

export function createWebTerminalBridge(call: (channel: IpcChannel, args: unknown[], options: { mutate: boolean; long?: boolean }) => Promise<unknown>,
  terminalPath: string, blockReason: () => string = () => ''): TerminalBridge {
  let socket: WebSocket | null = null;
  let viewer = '';
  let stopped = false;
  let backoff = 1000;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let lastMessageAt = 0;
  const attached = new Map<string, boolean>();
  const sizes = new Map<string, { cols: number; rows: number }>();
  let lastColors: unknown = null;
  const screenListeners = new Set<(id: string, screen: TerminalScreen) => void>();
  const dataListeners = new Set<(id: string, data: string) => void>();
  const sizeListeners = new Set<(id: string, cols: number, rows: number) => void>();
  const exitListeners = new Set<(id: string, code: number, signal: number, rested: boolean) => void>();
  const goneListeners = new Set<(id: string) => void>();
  const refusedListeners = new Set<(id: string, message: string) => void>();
  const resetListeners = new Set<() => void>();
  /** Browsers lack file paths. Map dropped Files to string tokens until upload to preserve the path-string contract. */
  const dropped = new Map<string, File>();
  let droppedSeq = 0;

  const deliver = (message: Record<string, unknown>) => {
    const id = message.id;
    if (typeof id !== 'string') return;
    if (message.t === 'out' && typeof message.d === 'string') for (const listener of dataListeners) listener(id, String(message.d));
    else if (message.t === 'screen' && typeof message.d === 'string') {
      const screen: TerminalScreen = { seq: Number(message.seq), cols: Number(message.cols), rows: Number(message.rows), data: String(message.d),
        title: String(message.title ?? ''), label: String(message.label ?? ''),
        ...(message.ended ? { ended: { code: Number((message.ended as { code: number }).code), signal: Number((message.ended as { signal: number }).signal) } } : {}) };
      for (const listener of screenListeners) listener(id, screen);
    } else if (message.t === 'size') for (const listener of sizeListeners) listener(id, Number(message.cols), Number(message.rows));
    else if (message.t === 'exit') for (const listener of exitListeners) listener(id, Number(message.code), Number(message.signal), message.reason === 'rested');
    else if (message.t === 'gone') { attached.delete(id); sizes.delete(id); for (const listener of goneListeners) listener(id); }
    else if (message.t === 'refused') for (const listener of refusedListeners) listener(id, String(message.message ?? ''));
  };

  const restoreAttach = () => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (lastColors !== null) socket.send(JSON.stringify({ t: 'colors', colors: lastColors, v: viewer }));
    for (const [id, visible] of attached) {
      socket.send(JSON.stringify({ t: 'attach', id, visible, v: viewer }));
      const size = sizes.get(id);
      if (size) socket.send(JSON.stringify({ t: 'resize', id, ...size, v: viewer }));
    }
  };

  const connect = () => {
    if (stopped || socket) return;
    viewer = crypto.randomUUID();
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${scheme}//${location.host}${terminalPath}`, WEB_CONTRACT);
    socket = ws;
    ws.onopen = () => {
      backoff = 1000;
      lastMessageAt = Date.now();
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (Date.now() - lastMessageAt > 60000) { ws.close(); return; }
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'ping', v: viewer }));
      }, 25000);
      restoreAttach();
    };
    ws.onmessage = event => {
      lastMessageAt = Date.now();
      let message: Record<string, unknown>;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.t === 'pong') return;
      if (message.t === 'reset') {
        // The host terminal helper exited. Clear attachments so the UI marks remaining terminals as ended.
        attached.clear();
        sizes.clear();
        for (const listener of resetListeners) listener();
        return;
      }
      deliver(message);
    };
    ws.onclose = () => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (socket === ws) socket = null;
      if (!stopped) {
        const jitter = Math.floor(Math.random() * 200);
        reconnectTimer = setTimeout(connect, backoff + jitter);
        backoff = Math.min(backoff * 2, 15000);
      }
    };
  };

  const send = (message: Record<string, unknown>): boolean => {
    if (stopped) return false;
    if (message.t === 'attach' && typeof message.id === 'string') attached.set(message.id, message.visible === true);
    else if (message.t === 'detach' && typeof message.id === 'string') { attached.delete(message.id); sizes.delete(message.id); }
    else if (message.t === 'resize' && typeof message.id === 'string') sizes.set(message.id, { cols: Number(message.cols), rows: Number(message.rows) });
    else if (message.t === 'colors') lastColors = message.colors;
    else if (message.t === 'visible' && typeof message.id === 'string' && attached.has(message.id)) attached.set(message.id, message.visible === true);
    if (!socket) connect();
    if (socket?.readyState === WebSocket.OPEN) { socket.send(JSON.stringify({ ...message, v: viewer })); return true; }
    return false;
  };

  const listen = <T>(set: Set<T>, listener: T) => { set.add(listener); return () => { set.delete(listener); }; };

  return {
    shells: () => call('lair:terminal-shells', [], { mutate: false }) as Promise<{ shells: import('../shared/terminal-protocol').TerminalShell[]; defaultId: string }>,
    create: (id, request) => call('lair:terminal-create', [id, request], { mutate: true }) as Promise<{ id: string; pid: number; shell: import('../shared/terminal-protocol').TerminalShell; resumed?: boolean }>,
    command: (shellId, command) => call('lair:terminal-command', [shellId, command], { mutate: false }) as Promise<string>,
    attach: (id, visible) => { send({ t: 'attach', id, visible }); },
    detach: id => { send({ t: 'detach', id }); },
    visible: (id, visible) => { send({ t: 'visible', id, visible }); },
    // In read-only mode, with unknown permissions or during reconnect, report the reason and withhold terminal input.
    write: (id, data) => {
      const reason = blockReason();
      if (reason) { for (const listener of refusedListeners) listener(id, reason); return; }
      if (!send({ t: 'in', id, d: data })) for (const listener of refusedListeners) listener(id, t('web.bridge.terminalOffline'));
    },
    resize: (id, cols, rows) => { send({ t: 'resize', id, cols, rows }); },
    ack: (id, count) => { send({ t: 'ack', id, n: count }); },
    colors: colors => { send({ t: 'colors', colors }); },
    shown: shown => { send({ t: 'shown', shown }); },
    kill: id => { attached.delete(id); sizes.delete(id); return call('lair:terminal-kill', [id], { mutate: true }) as Promise<void>; },
    status: () => call('lair:terminal-status', [], { mutate: false }) as Promise<import('../shared/terminal-protocol').TerminalStatus[]>,
    list: () => call('lair:terminal-list', [], { mutate: false }) as Promise<import('../shared/terminal-protocol').TerminalInfo[]>,
    onScreen: listener => listen(screenListeners, listener),
    onData: listener => listen(dataListeners, listener),
    onSize: listener => listen(sizeListeners, listener),
    onExit: listener => listen(exitListeners, listener),
    onGone: listener => listen(goneListeners, listener),
    onRefused: listener => listen(refusedListeners, listener),
    onReset: listener => listen(resetListeners, listener),
    filePaths: files => files.map(file => { const token = `lair-web-file:${++droppedSeq}`; dropped.set(token, file); return token; }),
    copyToHost: async tokens => {
      const files = tokens.map(token => dropped.get(token));
      for (const token of tokens) dropped.delete(token);
      if (files.length < 1 || files.length > TERMINAL_COPIES_PER_DROP || files.some(file => !file)) throw new Error(t('web.files.dropMissing'));
      const reason = blockReason();
      if (reason) throw new Error(reason);
      const paths: string[] = [];
      for (const file of files as File[]) paths.push(await uploadTerminalCopy(file));
      return paths;
    },
    // With noopener, window.open always returns null, masking blocked popups. Clear opener after opening.
    openLink: async url => {
      const opened = window.open(url, '_blank');
      if (!opened) throw new Error(t('web.files.popupBlocked'));
      try { opened.opener = null; } catch { /* Already detached. */ }
    },
  };
}
