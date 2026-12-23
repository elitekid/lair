// Native Messaging host for the Chrome extension, built as dist/desktop/browser-bridge-host.cjs.
// Chrome starts the manifest launcher written by register.ts in the data directory. It runs this file via the app executable with ELECTRON_RUN_AS_NODE=1.
// Bridge Chrome standard I/O and the local Lair socket without interpreting payloads.
// Read the supplied user-only browser-bridge.json rewritten each launch, connect and send the secret in the first frame.
// After authentication the app sends bridge.status {app:connected} first. Forward socket bytes unchanged to stdout.
// When unavailable send bridge.status {app:not_running} and reconnect every 2 seconds. Drop extension messages except the latest hello, replayed on each connection.
// Exit when Chrome closes the port and stdin ends.
// Use Node built-ins only without backend or desktop imports.
import { readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { createFrameReader, encodeFrame, frameOf } from './wire';

const RETRY_MS = 2000;
/** Inspect only extension messages below this size for hello to skip large screen frames. */
const PEEK_LIMIT = 64 * 1024;

const bridgeFile = process.argv[2];
let socket: Socket | null = null;
let pausedBy: Socket | null = null;
let live = false;
let lastHello: Buffer | null = null;
let told: 'connected' | 'not_running' | null = null;
let retry: NodeJS.Timeout | null = null;
let ending = false;

function toChrome(frame: Buffer): void {
  if (!process.stdout.write(frame) && socket && live) {
    socket.pause();
    process.stdout.once('drain', () => socket?.resume());
  }
}

function tellNotRunning(): void {
  if (told === 'not_running') return;
  told = 'not_running';
  toChrome(encodeFrame({ v: 1, type: 'evt', method: 'bridge.status', params: { app: 'not_running' } }));
}

function scheduleRetry(): void {
  if (ending || retry) return;
  retry = setTimeout(() => { retry = null; attach(); }, RETRY_MS);
}

function readBridge(): { socket: string; secret: string } | null {
  if (!bridgeFile) return null;
  try {
    const parsed = JSON.parse(readFileSync(bridgeFile, 'utf8')) as { socket?: unknown; secret?: unknown };
    return typeof parsed.socket === 'string' && typeof parsed.secret === 'string' ? { socket: parsed.socket, secret: parsed.secret } : null;
  } catch { return null; }
}

function resumeInput(): void {
  if (!pausedBy) return;
  pausedBy = null;
  if (!ending) process.stdin.resume();
}

function attach(): void {
  if (ending) return;
  const bridge = readBridge();
  if (!bridge) { tellNotRunning(); scheduleRetry(); return; }
  const next = connect(bridge.socket);
  socket = next;
  live = false;
  resumeInput();
  next.on('connect', () => {
    next.write(encodeFrame({ v: 1, type: 'auth', secret: bridge.secret, hostPid: process.pid }));
    live = true;
    told = 'connected';
    if (lastHello) next.write(frameOf(lastHello));
  });
  // Forward matching frames intact without parsing so mid-frame socket loss cannot corrupt Chrome's stream.
  const fromApp = createFrameReader(body => toChrome(frameOf(body)), () => next.destroy());
  next.on('data', chunk => fromApp(chunk));
  next.on('drain', () => {
    if (pausedBy === next) resumeInput();
  });
  next.on('error', () => { /* Handle on close. */ });
  next.on('close', () => {
    if (socket !== next) return;
    socket = null;
    live = false;
    if (pausedBy === next) resumeInput();
    tellNotRunning();
    scheduleRetry();
  });
}

const fromChrome = createFrameReader(body => {
  if (body.length < PEEK_LIMIT) {
    try {
      const message = JSON.parse(body.toString('utf8')) as { type?: unknown; method?: unknown };
      if (message.type === 'req' && message.method === 'hello') lastHello = body;
    } catch { /* Forward unchanged without parsing. */ }
  }
  if (!socket || !live) return;
  if (!socket.write(frameOf(body))) {
    pausedBy = socket;
    process.stdin.pause();
  }
}, () => { ending = true; process.exit(1); });

process.stdin.on('data', chunk => fromChrome(chunk));
process.stdin.on('end', () => { ending = true; socket?.destroy(); process.exit(0); });
process.stdout.on('error', () => { ending = true; process.exit(0); });
attach();
