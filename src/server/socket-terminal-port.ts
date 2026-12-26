import { createConnection, type Socket } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import type { DoorPort } from '../remote/runtime';

const MAX_FRAME = 8 * 1024 * 1024;

function secretsMatch(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/** Connect to the terminal output Unix socket as a client and wrap it in a DoorPort. Call only after listen completes. */
export async function connectTerminalSocketPort(options: {
  socketPath: string;
  bootSecret: string;
  bootEpoch: number;
  /** Cancellation immediately closes the socket and fails the connection attempt. */
  signal?: AbortSignal;
}): Promise<{ port: DoorPort; close(): Promise<void> }> {
  const client = createConnection({ path: options.socketPath });
  // Release the socket on failure or cancellation during connection or handshake.
  const onAbort = () => { client.destroy(new Error('연결 시도가 취소되었습니다.')); };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await establish(client, options);
  } catch (error) {
    client.destroy();
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function establish(client: Socket, options: { bootSecret: string; bootEpoch: number; signal?: AbortSignal }): Promise<{ port: DoorPort; close(): Promise<void> }> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('터미널 출력 소켓 연결 시간이 초과되었습니다.')), 10_000);
    client.once('error', error => { clearTimeout(timer); reject(error); });
    client.once('close', () => { clearTimeout(timer); reject(new Error('터미널 출력 소켓이 연결 전에 닫혔습니다.')); });
    client.once('connect', () => { clearTimeout(timer); resolve(); });
  });

  const hello = `${JSON.stringify({ t: 'hello', secret: options.bootSecret, epoch: options.bootEpoch })}\n`;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('터미널 출력 소켓의 연결 확인 시간이 초과되었습니다.')), 5_000);
    let buffer = '';
    client.setEncoding('utf8');
    client.once('error', error => { clearTimeout(timer); reject(error); });
    client.once('close', () => { clearTimeout(timer); reject(new Error('터미널 출력 소켓이 연결 확인 전에 닫혔습니다.')); });
    client.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const line = buffer.slice(0, buffer.indexOf('\n'));
      clearTimeout(timer);
      client.removeAllListeners('data');
      try {
        const payload = JSON.parse(line) as { t?: string };
        if (payload.t !== 'ok') { reject(new Error('터미널 출력 소켓의 연결 확인이 거부되었습니다.')); return; }
        resolve();
      } catch { reject(new Error('터미널 출력 소켓의 연결 확인 응답 형식이 올바르지 않습니다.')); }
    });
    client.write(hello);
  });

  let active = true;
  let buffer = '';
  let messageListener: ((data: unknown) => void) | undefined;
  let closeListener: (() => void) | undefined;

  client.on('data', chunk => {
    if (!active) return;
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!frame) continue;
      if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME) { active = false; client.destroy(); return; }
      try { messageListener?.(JSON.parse(frame)); } catch { active = false; client.destroy(); return; }
    }
    if (Buffer.byteLength(buffer, 'utf8') > MAX_FRAME) { active = false; client.destroy(); }
  });
  client.on('close', () => { active = false; closeListener?.(); });
  client.on('error', () => { active = false; closeListener?.(); });

  const port: DoorPort = {
    postMessage: message => {
      if (!active) return;
      const frame = `${JSON.stringify(message)}\n`;
      if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME) return;
      try { client.write(frame); } catch { active = false; }
    },
    onMessage: callback => { messageListener = callback; },
    onClose: callback => { closeListener = callback; },
    start: () => undefined,
    close: () => { active = false; try { client.destroy(); } catch { /* Already disconnected */ } },
  };

  return {
    port,
    close: () => new Promise(resolve => {
      active = false;
      client.end(() => { try { client.destroy(); } catch { /* ignore */ } resolve(); });
    }),
  };
}
