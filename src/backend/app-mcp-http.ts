// Expose app tools over MCP Streamable HTTP on one port at 127.0.0.1.
// ACP clients such as Grok open one server per attempt and close it afterward. Only options identify the configuration.
// Authenticate with a per-attempt secret. Never log secrets or request bodies.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AppTool, McpRelay } from './engine-contract';
import { wire, WireError } from '../shared/i18n/wire';
import { taskIngest } from './automation/ingest-port';
import { TASK_EVENT_LIMITS } from '../shared/task-actions';

const MAX_BODY = 1024 * 1024;
const HEADERS_TIMEOUT = 10_000;
const BODY_TIMEOUT = 30_000;
/** Maximum connections receiving bodies at once. */
const MAX_RECEIVING = 4;
/** Maximum concurrent tool calls. */
const MAX_CALLS = 8;
const DEFAULT_PROTOCOL = '2025-06-18';

type RecordValue = Record<string, unknown>;
type RpcId = string | number;

export interface AppMcpHttpOptions {
  serverName: string;
  /** Usage instructions for the initialize response. */
  instructions?: string;
  /** If set, omit images and append this text for engines without image support. */
  imageText?: string;
  /** MCP server relays served at /mcp/<slug>. */
  relays?: McpRelay[];
}

export interface AppMcpHttp {
  url: string;
  /** Authorization header value ("Bearer <secret>"). */
  authorization: string;
  /** Raw secret following Bearer. */
  token: string;
  /** URL of one relay (/mcp/<slug>). */
  relayUrl(slug: string): string;
  /** Relay names of the form `lair_${slug}`. */
  relayNames: ReadonlySet<string>;
  /** Exact tool names of the form `${serverName}__${toolName}`. */
  names: ReadonlySet<string>;
  /** Swap handlers and relays for the next request on a persistent connection. Throw if tool names or relay slugs differ from startup. Cancel previous calls and discard late responses. */
  attach(tools: AppTool[], relays?: McpRelay[]): void;
  /** Cancel calls and reject local and relayed tools/call with JSON-RPC errors until attach. Use startup definitions for initialize and tools/list. Relay lists use the last successful result or return an error. */
  detach(): void;
  /** Block new requests, cancel active calls and close the server. Safe to repeat. */
  stop(): void;
}

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

export async function startAppMcpHttp(tools: AppTool[], options: AppMcpHttpOptions): Promise<AppMcpHttp> {
  const secret = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${secret}`);
  // Each attach replaces byName and liveRelays. The original tools and relays last for the server's lifetime.
  let byName = new Map<string, AppTool>(tools.map(tool => [tool.name, tool]));
  const relays = new Map((options.relays ?? []).map(relay => [relay.slug, relay]));
  let liveRelays = relays;
  const openToolNames = new Set(tools.map(tool => tool.name));
  // App tool definitions are fixed at startup. Reuse only the response bytes after the request-specific id.
  let toolListSuffix: Buffer | undefined;
  const calls = new Map<string, { cancel(): void }>();
  /** Active relay tools/list requests outside the calls map. Cancel them on generation changes too. */
  const listings = new Set<{ cancel(): void }>();
  /** Last successful tools/list result per relay, served while detached. */
  const lastRelayList = new Map<string, Record<string, unknown>[]>();
  /** Increment on every attach and detach. Calls can respond only within their starting generation. */
  let generation = 0;
  let attached = true;
  const sockets = new Set<Socket>();
  let receiving = 0;
  let stopped = false;
  let host = '';

  const send = (res: ServerResponse, status: number, body?: unknown) => {
    if (res.headersSent || res.destroyed) return;
    if (body === undefined) { res.writeHead(status, { 'Content-Length': '0' }); res.end(); return; }
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  };
  const rpcError = (id: RpcId | null, code: number, reason: string) => ({ jsonrpc: '2.0', id, error: { code, message: reason } });
  const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
  const idKey = (id: RpcId) => `${typeof id}:${id}`;

  /** Read a bounded body. Send 413 and return null on overflow. */
  const readBody = (req: IncomingMessage, res: ServerResponse): Promise<string | null> => new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const end = (value: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off('data', onData);
      resolve(value);
    };
    const timer = setTimeout(() => { send(res, 408); req.destroy(); end(null); }, BODY_TIMEOUT);
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) { send(res, 413); res.once('finish', () => req.destroy()); end(null); return; }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', () => end((chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString('utf8')));
    req.once('error', () => end(null));
    req.once('close', () => end(null));
  });

  const toolResult = async (tool: AppTool, args: RecordValue, signal: AbortSignal): Promise<RecordValue> => {
    try {
      const out = await tool.call(args, signal);
      if (out.mcpResult) return out.mcpResult;
      const content: RecordValue[] = [];
      let body = out.text;
      if (out.images?.length && options.imageText) body = `${body}\n\n${options.imageText}`;
      content.push({ type: 'text', text: body });
      if (out.images?.length && !options.imageText) {
        for (const image of out.images) content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
      }
      return { content, ...(out.isError ? { isError: true } : {}) };
    } catch (error) {
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  };

  const relayResult = async (relay: McpRelay, name: string, args: RecordValue, signal: AbortSignal): Promise<RecordValue> => {
    try {
      return await relay.call(name, args, signal);
    } catch (error) {
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (stopped) { send(res, 503); return; }
    // Capture the generation before reading so a detach and reattach during the read cannot route an old request to new handlers.
    const gen = generation;
    const path = (req.url ?? '').split('?')[0]!;
    let relay: McpRelay | undefined;
    if (path !== '/mcp') {
      relay = path.startsWith('/mcp/') ? relays.get(path.slice('/mcp/'.length)) : undefined;
      if (!relay) { send(res, 404); return; }
    }
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); send(res, 405); return; }
    if (req.headers.host !== host || req.headers.origin !== undefined) { send(res, 403); return; }
    const given = Buffer.from(req.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) { send(res, 401); return; }
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') { send(res, 415); return; }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) { send(res, 413); res.once('finish', () => req.destroy()); return; }
    if (receiving >= MAX_RECEIVING) { send(res, 503); return; }
    receiving++;
    let raw: string | null;
    try { raw = await readBody(req, res); } finally { receiving--; }
    if (raw === null || stopped) { if (stopped) send(res, 503); return; }

    let message: unknown;
    // Only the model sees the protocol errors below. Use English because the conversation language is unknown.
    try { message = JSON.parse(raw); } catch { send(res, 400, rpcError(null, -32700, 'Body is not JSON.')); return; }
    const body = object(message);
    const method = body && typeof body.method === 'string' ? body.method : undefined;
    if (!body || body.jsonrpc !== '2.0' || !method) { send(res, 400, rpcError(null, -32600, 'Not a valid JSON-RPC request.')); return; }
    if (body.id === undefined) {
      if (method === 'notifications/cancelled' && gen === generation) {
        const target = object(body.params)?.requestId;
        if (typeof target === 'string' || typeof target === 'number') calls.get(`${path}|${idKey(target)}`)?.cancel();
      }
      send(res, 202);
      return;
    }
    if (typeof body.id !== 'string' && typeof body.id !== 'number') { send(res, 400, rpcError(null, -32600, 'Invalid id.')); return; }
    const id = body.id;
    const params = object(body.params);

    if (method === 'initialize') {
      const version = typeof params?.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL;
      send(res, 200, rpcResult(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } },
        serverInfo: { name: relay ? `lair_${relay.slug}` : options.serverName, version: '1' },
        ...(!relay && options.instructions ? { instructions: options.instructions } : {}) }));
    } else if (method === 'ping') {
      send(res, 200, rpcResult(id, {}));
    } else if (relay && method === 'tools/list') {
      // Relay calls may wait for approval indefinitely. Cancel on disconnect.
      const slug = relay.slug;
      if (!attached || gen !== generation) {
        const cached = lastRelayList.get(slug);
        send(res, 200, cached ? rpcResult(id, { tools: cached }) : rpcError(id, -32603, 'The tool list is not available right now.'));
        return;
      }
      const live = liveRelays.get(slug) ?? relay;
      const controller = new AbortController();
      // As with calls, send an empty 204 on generation changes unless the connection has closed.
      const onClose = () => { if (!res.writableFinished) entry.cancel(); };
      const entry = {
        cancel() {
          listings.delete(entry);
          res.off('close', onClose);
          controller.abort();
          if (!res.headersSent && !res.destroyed) { res.writeHead(204); res.end(); }
        },
      };
      listings.add(entry);
      res.once('close', onClose);
      try {
        const listed = await live.listTools(controller.signal);
        if (!controller.signal.aborted && gen === generation) {
          lastRelayList.set(slug, listed);
          send(res, 200, rpcResult(id, { tools: listed }));
        }
      } catch (error) {
        if (!controller.signal.aborted && gen === generation) send(res, 200, rpcError(id, -32603, error instanceof Error ? error.message : String(error)));
      } finally {
        listings.delete(entry);
        res.off('close', onClose);
      }
    } else if (method === 'tools/list') {
      if (res.headersSent || res.destroyed) return;
      if (!toolListSuffix) {
        const result = { tools: tools.map(({ name, description, inputSchema, annotations }) => ({
          name, description, inputSchema, ...(annotations ? { annotations } : {}),
        })) };
        toolListSuffix = Buffer.from(`,"result":${JSON.stringify(result)}}`);
      }
      const prefix = `{"jsonrpc":"2.0","id":${JSON.stringify(id)}`;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(prefix) + toolListSuffix.length });
      res.write(prefix);
      res.end(toolListSuffix);
    } else if (method === 'tools/call') {
      if (!attached || gen !== generation) { send(res, 200, rpcError(id, -32000, 'App tools are not available right now.')); return; }
      const tool = relay ? undefined : typeof params?.name === 'string' ? byName.get(params.name) : undefined;
      if (!tool && !(relay && typeof params?.name === 'string')) { send(res, 200, rpcError(id, -32602, 'Unknown tool.')); return; }
      if (params!.arguments !== undefined && !object(params!.arguments)) { send(res, 200, rpcError(id, -32602, 'arguments must be an object.')); return; }
      const key = `${path}|${idKey(id)}`;
      if (calls.has(key)) { send(res, 400, rpcError(id, -32600, 'A call with the same id is still running.')); return; }
      if (calls.size >= MAX_CALLS) { send(res, 200, rpcResult(id, { content: [{ type: 'text', text: 'Too many app tools called at once.' }], isError: true })); return; }
      const controller = new AbortController();
      // Cancellation by notification, disconnect or stop immediately frees the slot and listeners. Send an empty 204 if still connected and unanswered.
      const onClose = () => { if (!res.writableFinished) entry.cancel(); };
      const entry = {
        cancel() {
          if (calls.get(key) === entry) calls.delete(key);
          res.off('close', onClose);
          controller.abort();
          if (!res.headersSent && !res.destroyed) { res.writeHead(204); res.end(); }
        },
      };
      calls.set(key, entry);
      res.once('close', onClose);
      try {
        const args = object(params!.arguments) ?? {};
        const result = relay
          ? await relayResult(liveRelays.get(relay.slug) ?? relay, params!.name as string, args, controller.signal)
          : await toolResult(tool!, args, controller.signal);
        if (!controller.signal.aborted && gen === generation) send(res, 200, rpcResult(id, result));
      } finally {
        if (calls.get(key) === entry) calls.delete(key);
        res.off('close', onClose);
      }
    } else {
      send(res, 200, rpcError(id, -32601, 'Method not supported.'));
    }
  };

  /** Cancel all active tool calls and relay tools/list requests on generation changes. */
  const cancelRunning = () => {
    for (const entry of [...calls.values()]) entry.cancel();
    for (const entry of [...listings]) entry.cancel();
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => send(res, 500));
  });
  server.headersTimeout = HEADERS_TIMEOUT;
  server.requestTimeout = BODY_TIMEOUT;
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('clientError', (_error, socket) => { try { socket.destroy(); } catch { /* Already disconnected. */ } });

  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(0, '127.0.0.1', () => { server.off('error', bad); ok(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new WireError(wire('wireMcp.app.portUnknown'), '앱 도구 문의 포트를 알 수 없어.'); }
  host = `127.0.0.1:${address.port}`;
  server.on('error', () => { /* Errors after startup affect individual requests. */ });

  return {
    url: `http://${host}/mcp`,
    authorization: `Bearer ${secret}`,
    token: secret,
    relayUrl: (slug: string) => `http://${host}/mcp/${slug}`,
    relayNames: new Set([...relays.keys()].map(slug => `lair_${slug}`)),
    names: new Set(tools.map(tool => `${options.serverName}__${tool.name}`)),
    attach(nextTools: AppTool[], nextRelays?: McpRelay[]) {
      const nextByName = new Map(nextTools.map(tool => [tool.name, tool]));
      const nextLive = new Map((nextRelays ?? []).map(relay => [relay.slug, relay]));
      if (nextByName.size !== openToolNames.size || [...nextByName.keys()].some(name => !openToolNames.has(name))) {
        throw new Error(/* i18n-keep: internal invariant violation hidden from users */ '앱 도구 이름 집합이 문을 열 때와 달라.');
      }
      if (nextLive.size !== relays.size || [...nextLive.keys()].some(slug => !relays.has(slug))) {
        throw new Error(/* i18n-keep: internal invariant violation hidden from users */ '중계 slug 집합이 문을 열 때와 달라.');
      }
      generation++;
      cancelRunning();
      byName = nextByName;
      liveRelays = nextLive;
      attached = true;
    },
    detach() {
      generation++;
      cancelRunning();
      attached = false;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      for (const entry of [...calls.values()]) entry.cancel();
      calls.clear();
      try { server.close(); } catch { /* Already closed. */ }
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
    },
  };
}

// ---- Webhooks for monitoring tasks ----
// MCP servers last one attempt. A separate listener on 127.0.0.1 lasts for the backend's lifetime and authenticates solely with per-task URL secrets independent of MCP bearer tokens.
// POST /hooks/<taskId>/<secret>. Never log bodies or secrets.

// TASK_EVENT_LIMITS sets the body byte limit (webhookBodyMax) and X-Lair-Event-Id length limit (eventKeyMax).
const HOOK_CONTENT_TYPE_MAX = 200;
/** Maximum webhook connections receiving bodies at once. */
const HOOK_RECEIVING_MAX = 8;
const HOOK_PATH = /^\/hooks\/([^/]+)\/([^/]+)$/;

let hookDoor: Promise<number> | undefined;

/** Bind a free port on 127.0.0.1 on first use. Retry on the next call after failure. The port may change on restart. */
export function webhookPort(): Promise<number> {
  if (!hookDoor) {
    hookDoor = openHookDoor();
    hookDoor.catch(() => { hookDoor = undefined; });
  }
  return hookDoor;
}

async function openHookDoor(): Promise<number> {
  let port = 0;
  let receiving = 0;
  const reply = (res: ServerResponse, status: number) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'Content-Length': '0' });
    res.end();
  };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const match = HOOK_PATH.exec((req.url ?? '').split('?')[0]!);
    if (!match) { reply(res, 404); return; }
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); reply(res, 405); return; }
    // Reject other hostnames to prevent DNS rebinding.
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) { reply(res, 403); return; }
    const eventHeader = req.headers['x-lair-event-id'];
    if (Array.isArray(eventHeader) || (eventHeader !== undefined && (!eventHeader.trim() || eventHeader.length > TASK_EVENT_LIMITS.eventKeyMax))) { reply(res, 400); return; }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > TASK_EVENT_LIMITS.webhookBodyMax) { reply(res, 413); res.once('finish', () => req.destroy()); return; }
    if (receiving >= HOOK_RECEIVING_MAX) { reply(res, 503); return; }
    receiving++;
    let body: string | null;
    try {
      body = await new Promise<string | null>(resolve => {
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const end = (value: string | null) => { if (done) return; done = true; clearTimeout(timer); req.off('data', onData); resolve(value); };
        const timer = setTimeout(() => { reply(res, 408); req.destroy(); end(null); }, BODY_TIMEOUT);
        const onData = (chunk: Buffer) => {
          size += chunk.length;
          if (size > TASK_EVENT_LIMITS.webhookBodyMax) { reply(res, 413); res.once('finish', () => req.destroy()); end(null); return; }
          chunks.push(chunk);
        };
        req.on('data', onData);
        req.once('end', () => end(Buffer.concat(chunks).toString('utf8')));
        req.once('error', () => end(null));
        req.once('close', () => end(null));
      });
    } finally { receiving--; }
    if (body === null) return;
    let scheduleId: string;
    let secret: string;
    try { scheduleId = decodeURIComponent(match[1]!); secret = decodeURIComponent(match[2]!); } catch { reply(res, 404); return; }
    const ingest = taskIngest();
    if (!ingest) { reply(res, 503); return; }
    const type = req.headers['content-type'];
    const contentType = typeof type === 'string' && type.length <= HOOK_CONTENT_TYPE_MAX ? type : undefined;
    const result = ingest.webhook(scheduleId, secret, eventHeader?.trim(), body, contentType);
    reply(res, result === 'not-found' ? 404 : 202);
  };
  const server: Server = createServer((req, res) => { handle(req, res).catch(() => reply(res, 500)); });
  server.headersTimeout = HEADERS_TIMEOUT;
  server.requestTimeout = BODY_TIMEOUT;
  server.on('clientError', (_error, socket) => { try { socket.destroy(); } catch { /* Already disconnected. */ } });
  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(0, '127.0.0.1', () => { server.off('error', bad); ok(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new WireError(wire('wireMcp.app.portUnknown'), '웹훅 문의 포트를 알 수 없어.'); }
  port = address.port;
  server.on('error', () => { /* Errors after startup affect individual requests. */ });
  // Let the backend exit even while the webhook listener is open.
  server.unref();
  return port;
}
