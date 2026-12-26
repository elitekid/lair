import { timingSafeEqual } from 'node:crypto';
import { chmodSync, constants, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { TerminalMessagePort } from '../terminal/runtime';

const MAX_SOCK_PATH = process.platform === 'darwin' ? 104 : 108;
const MAX_FRAME = 8 * 1024 * 1024;
const HANDSHAKE_MS = 5_000;
const MAX_PENDING = 4;
const MAX_QUEUE_BYTES = 8 * 1024 * 1024;

export interface TerminalOutputSocketOptions {
  socketPath: string;
  bootSecret: string;
  bootEpoch: number;
}

function assertDir(path: string): void {
  if (Buffer.byteLength(path, 'utf8') > MAX_SOCK_PATH) throw new Error(`터미널 출력 소켓 경로가 너무 깁니다(${Buffer.byteLength(path, 'utf8')} > ${MAX_SOCK_PATH}).`);
  const dir = dirname(path);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('터미널 출력 소켓 폴더가 올바르지 않습니다.');
  if ((stat.mode & 0o777) !== 0o700) throw new Error('터미널 출력 소켓 폴더 권한이 0700이 아닙니다.');
  const expectedUid = process.getuid?.();
  if (expectedUid !== undefined && stat.uid !== expectedUid) throw new Error('터미널 출력 소켓 폴더 소유자가 현재 사용자와 다릅니다.');
}

function assertSocketFile(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error('터미널 출력 소켓 경로에 심볼릭 링크가 있습니다.');
  if ((stat.mode & constants.S_IFMT) !== constants.S_IFSOCK) throw new Error('터미널 출력 소켓 파일 종류가 맞지 않습니다.');
  if ((stat.mode & 0o777) !== 0o600) throw new Error('터미널 출력 소켓 권한이 0600이 아닙니다.');
  const expectedUid = process.getuid?.();
  if (expectedUid !== undefined && stat.uid !== expectedUid) throw new Error('터미널 출력 소켓 소유자가 현재 사용자와 다릅니다.');
}

function removeStaleSocket(path: string): void {
  try {
    assertSocketFile(path);
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function secretsMatch(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

interface ActiveClient {
  socket: Socket;
  buffer: string;
  queue: string[];
  queuedBytes: number;
  draining: boolean;
  closed: boolean;
  handshakeTimer: NodeJS.Timeout;
  handshook: boolean;
}

/** The terminal helper listens on a private Unix socket. The remote worker connects under the same UID using the remote-port protocol. */
export function openTerminalOutputSocket(options: TerminalOutputSocketOptions): {
  port: TerminalMessagePort;
  close(): Promise<void>;
  whenListening(): Promise<void>;
} {
  const { socketPath, bootSecret, bootEpoch } = options;
  assertDir(socketPath);
  removeStaleSocket(socketPath);

  let active: ActiveClient | null = null;
  const pending = new Set<ActiveClient>();
  let started = false;
  let closed = false;
  let server: Server | null = null;
  let messageListener: ((data: unknown) => void) | undefined;
  let closeListener: (() => void) | undefined;
  let listenPromise: Promise<void> | null = null;
  let closePromise: Promise<void> | null = null;

  const dropClient = (client: ActiveClient, notify = true) => {
    if (client.closed) return;
    client.closed = true;
    clearTimeout(client.handshakeTimer);
    pending.delete(client);
    client.queue = [];
    client.queuedBytes = 0;
    try { client.socket.destroy(); } catch { /* Already disconnected */ }
    if (active === client) {
      active = null;
      if (notify) closeListener?.();
    }
  };

  const flushQueue = (client: ActiveClient) => {
    if (client.closed || client.draining) return;
    while (client.queue.length) {
      const frame = client.queue[0];
      const ok = client.socket.write(frame);
      client.queue.shift();
      client.queuedBytes -= Buffer.byteLength(frame, 'utf8');
      if (!ok) {
        client.draining = true;
        client.socket.once('drain', () => { client.draining = false; flushQueue(client); });
        return;
      }
    }
  };

  const enqueue = (client: ActiveClient, frame: string) => {
    if (client.closed) return;
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (bytes > MAX_FRAME || client.queuedBytes + bytes > MAX_QUEUE_BYTES) { dropClient(client); return; }
    client.queue.push(frame);
    client.queuedBytes += bytes;
    flushQueue(client);
  };

  const onData = (client: ActiveClient, chunk: string) => {
    client.buffer += chunk;
    let index = client.buffer.indexOf('\n');
    while (index >= 0) {
      const frame = client.buffer.slice(0, index);
      client.buffer = client.buffer.slice(index + 1);
      index = client.buffer.indexOf('\n');
      if (!frame) continue;
      if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME) { dropClient(client); return; }
      let message: unknown;
      try { message = JSON.parse(frame); } catch { dropClient(client); return; }
      messageListener?.(message);
    }
    if (Buffer.byteLength(client.buffer, 'utf8') > MAX_FRAME) dropClient(client);
  };

  const finishHandshake = (client: ActiveClient) => {
    if (client.closed || client.handshook) return;
    pending.delete(client);
    clearTimeout(client.handshakeTimer);
    client.handshook = true;
    if (active && active !== client) dropClient(active);
    active = client;
    enqueue(client, '{"t":"ok"}\n');
    client.socket.removeAllListeners('data');
    client.socket.on('data', chunk => onData(client, typeof chunk === 'string' ? chunk : chunk.toString('utf8')));
    if (client.buffer) {
      const remainder = client.buffer;
      client.buffer = '';
      onData(client, remainder);
    }
  };

  const tryHandshake = (client: ActiveClient) => {
    const index = client.buffer.indexOf('\n');
    if (index < 0) {
      if (Buffer.byteLength(client.buffer, 'utf8') > MAX_FRAME) dropClient(client, false);
      return;
    }
    const line = client.buffer.slice(0, index);
    client.buffer = client.buffer.slice(index + 1);
    if (Buffer.byteLength(line, 'utf8') > MAX_FRAME) { dropClient(client, false); return; }
    let payload: unknown;
    try { payload = JSON.parse(line); } catch { dropClient(client, false); return; }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) { dropClient(client, false); return; }
    const hello = payload as { t?: unknown; secret?: unknown; epoch?: unknown };
    if (hello.t !== 'hello' || typeof hello.secret !== 'string' || hello.epoch !== bootEpoch || !secretsMatch(hello.secret, bootSecret)) {
      dropClient(client, false);
      return;
    }
    finishHandshake(client);
  };

  const accept = (socket: Socket) => {
    if (pending.size >= MAX_PENDING) {
      try { socket.destroy(); } catch { /* Rejected */ }
      return;
    }
    const client: ActiveClient = {
      socket, buffer: '', queue: [], queuedBytes: 0, draining: false, closed: false, handshook: false,
      handshakeTimer: setTimeout(() => dropClient(client, false), HANDSHAKE_MS),
    };
    pending.add(client);
    socket.setEncoding('utf8');
    socket.on('data', chunk => { if (!client.handshook) { client.buffer += chunk; tryHandshake(client); } });
    socket.on('close', () => dropClient(client, active === client));
    socket.on('error', () => dropClient(client, active === client));
  };

  const whenListening = (): Promise<void> => {
    if (closed) return Promise.reject(new Error('터미널 출력 소켓이 이미 닫혔습니다.'));
    if (listenPromise) return listenPromise;
    listenPromise = new Promise<void>((resolve, reject) => {
      const next = createServer(accept);
      server = next;
      next.once('error', error => {
        listenPromise = null;
        server = null;
        reject(error);
      });
      next.listen(socketPath, () => {
        try {
          chmodSync(socketPath, 0o600);
          assertSocketFile(socketPath);
          resolve();
        } catch (error) {
          listenPromise = null;
          reject(error);
        }
      });
    });
    return listenPromise;
  };

  const closeBinding = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      for (const client of [...pending]) dropClient(client, false);
      if (active) dropClient(active, true);
      const srv = server;
      server = null;
      messageListener = undefined;
      closeListener = undefined;
      if (srv) {
        await new Promise<void>((resolve, reject) => {
          srv.close(error => {
            if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
            else resolve();
          });
        });
      }
      try { removeStaleSocket(socketPath); } catch { /* Already gone */ }
    })();
    return closePromise;
  };

  const port: TerminalMessagePort = {
    postMessage: message => {
      if (!active || active.closed || !active.handshook) return;
      const frame = `${JSON.stringify(message)}\n`;
      if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME) return;
      enqueue(active, frame);
    },
    onMessage: callback => { messageListener = callback; },
    onClose: callback => { closeListener = callback; },
    start: () => {
      if (started) return;
      started = true;
      void whenListening();
    },
    close: () => { void closeBinding(); },
  };

  return { port, close: closeBinding, whenListening };
}
