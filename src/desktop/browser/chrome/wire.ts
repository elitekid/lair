// Chrome Native Messaging and the host-app socket share a 4-byte little-endian length followed by UTF-8 JSON.
// Shared by the native host (host.ts) and app socket (server.ts).
// Use Node built-ins only. The host runs as a single bundle under the app executable in Node mode.

/** Chrome limits extension-to-host frames to 64 MiB. Treat larger lengths as malformed. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export function encodeFrame(message: unknown): Buffer {
  const body = JSON.stringify(message);
  const size = Buffer.byteLength(body);
  const frame = Buffer.allocUnsafe(4 + size);
  frame.writeUInt32LE(size, 0);
  frame.write(body, 4, 'utf8');
  return frame;
}

/**
 * Collect chunks and emit one frame at a time. Even for frames of hundreds of KB, concatenate only once when complete.
 * onFrame receives the payload Buffer without its length prefix. On oversized lengths, call onError and stop reading.
 */
export function createFrameReader(
  onFrame: (body: Buffer) => void | false,
  onError: (reason: string) => void,
  limit: () => number = () => MAX_FRAME_BYTES,
): (chunk: Buffer) => void {
  let chunks: Buffer[] = [];
  let size = 0;
  let need = -1;
  let broken = false;
  const take = (count: number): Buffer => {
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
    const out = all.subarray(0, count);
    const rest = all.subarray(count);
    chunks = rest.length ? [rest] : [];
    size = rest.length;
    return out;
  };
  return chunk => {
    if (broken) return;
    chunks.push(chunk);
    size += chunk.length;
    for (;;) {
      if (need < 0) {
        if (size < 4) return;
        need = take(4).readUInt32LE(0);
        if (need > limit()) {
          broken = true;
          chunks = [];
          size = 0;
          onError('frame_too_large');
          return;
        }
      }
      if (size < need) return;
      const body = Buffer.from(take(need));
      need = -1;
      if (onFrame(body) === false) {
        broken = true;
        chunks = [];
        size = 0;
        return;
      }
    }
  };
}

/** Restore the length prefix for host forwarding without parsing the payload Buffer. */
export function frameOf(body: Buffer): Buffer {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}
