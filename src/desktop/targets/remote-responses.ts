import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

// Convert host responses for lair-media and lair-board in connected sessions. Fail on missing connections or errors without falling back to local files.

const fail = (status: number): Response => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

/** Convert the gateway's Node HTTP response for the renderer. Stream the body directly and cancel host reads when the renderer disconnects. */
export function responseOfIncoming(upstream: IncomingMessage, extra: Record<string, string> = {}, head = false): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(', '));
  }
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  const status = upstream.statusCode ?? 502;
  // Omit bodies for statuses that require none.
  if (head || status === 204 || status === 205 || status === 304) { upstream.resume(); return new Response(null, { status, headers }); }
  return new Response(Readable.toWeb(upstream) as unknown as ReadableStream<Uint8Array>, { status, headers });
}

export interface RemoteMediaDeps {
  /** File target from this host's ID table or undefined if unknown. */
  target(token: string): unknown;
  /** Fetch file bytes over this host's connection. Return null if disconnected. */
  fetchFile(target: unknown, range: string | null, ifRange: string | undefined, signal: AbortSignal): Promise<IncomingMessage> | null;
}

/**
 * For lair-media://v/<id> in connected windows, look up IDs exclusively in that host's table.
 * Return a failure response on disconnection or host refusal without consulting local files.
 */
export function createRemoteMediaHandler(deps: RemoteMediaDeps): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'GET') return fail(405);
    let token = '';
    try { const url = new URL(request.url); token = url.hostname === 'v' ? url.pathname.slice(1) : ''; } catch { return fail(404); }
    const target = token ? deps.target(token) : undefined;
    if (target === undefined) return fail(404);
    const pending = deps.fetchFile(target, request.headers.get('range'), request.headers.get('if-range') ?? undefined, request.signal);
    if (!pending) return fail(503);
    try {
      const upstream = await pending;
      const status = upstream.statusCode ?? 502;
      if (status !== 200 && status !== 206 && status !== 416) { upstream.resume(); return fail(status === 404 ? 404 : 502); }
      return responseOfIncoming(upstream, { 'Cache-Control': 'no-store' });
    } catch { return fail(502); }
  };
}
