/**
 * The guest browser session uses this proxy to preserve URLs. Route local names
 * (localhost, *.localhost, 127.0.0.0/8 and [::1]) through a remote tunnel to the host and connect directly elsewhere.
 * Keeping the host URL (http://localhost:4100) preserves the origin for absolute URLs, redirects and HMR WebSockets.
 * Listen only on 127.0.0.1 and require Basic proxy authentication with a random guest app secret unavailable to other local programs.
 */
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { connect as netConnect, isIPv4, type Socket } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { t } from '../shared/i18n/desktop-browser';

export interface TunnelLink { stream: Duplex; process: string | null }
/** Open a tunnel to a host loopback port. Throw a user-facing reason on refusal. */
export type TunnelOpen = (name: string, port: number) => Promise<TunnelLink>;
export interface TunnelInfo { process?: string; refused?: string }

export interface PreviewProxy {
  readonly port: number;
  readonly username: string;
  readonly password: string;
  /** Supply the tunnel opener while connected. On disconnect pass null to close all tunnels and reject local names. */
  setOpener(open: TunnelOpen | null): void;
  /** Last known host listener name or refusal reason for this port. */
  info(port: number): TunnelInfo | undefined;
  onInfo(listener: (port: number) => void): () => void;
  close(): void;
}

const USERNAME = 'lair';
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** Match local names like isLocalUrl in preview-browser.ts. Accept bracketed and unbracketed hosts. */
export function isLocalName(host: string): boolean {
  let name = host.trim().toLowerCase();
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  if (name.endsWith('.')) name = name.slice(0, -1);
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || (isIPv4(name) && name.startsWith('127.'));
}

/** Split a CONNECT host:port target or return null if malformed. */
function splitAuthority(text: string): { host: string; port: number } | null {
  const match = /^(\[[^\]]+\]|[^:\[\]]+):(\d{1,5})$/.exec(text.trim());
  if (!match) return null;
  const port = Number(match[2]);
  return port > 0 && port < 65536 ? { host: match[1]!, port } : null;
}

function addShims(stream: Duplex): Duplex {
  // http.request accepts non-socket streams via createConnection but may call socket configuration methods. Provide no-ops.
  const shim = stream as Duplex & Record<string, unknown>;
  for (const method of ['setNoDelay', 'setKeepAlive', 'setTimeout', 'ref', 'unref']) if (typeof shim[method] !== 'function') shim[method] = () => stream;
  return stream;
}

export function startPreviewProxy(log: (line: string) => void): Promise<PreviewProxy> {
  const password = randomBytes(24).toString('hex');
  const expected = Buffer.from(`Basic ${Buffer.from(`${USERNAME}:${password}`).toString('base64')}`);
  const infos = new Map<number, TunnelInfo>();
  const listeners = new Set<(port: number) => void>();
  const open = new Set<Duplex>();
  let opener: TunnelOpen | null = null;
  let closed = false;

  const setInfo = (port: number, info: TunnelInfo): void => {
    const before = infos.get(port);
    if (before?.process === info.process && before?.refused === info.refused) return;
    infos.set(port, info);
    for (const listener of listeners) listener(port);
  };
  const authorized = (headers: IncomingHttpHeaders): boolean => {
    const given = Buffer.from(headers['proxy-authorization'] ?? '');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const track = (stream: Duplex): void => {
    open.add(stream);
    stream.once('close', () => open.delete(stream));
  };

  /** Tunnel local names through the host and connect directly to other destinations. */
  async function dial(host: string, port: number): Promise<Duplex> {
    if (!isLocalName(host)) {
      return new Promise<Socket>((resolve, reject) => {
        const socket = netConnect({ host: host.replace(/^\[|\]$/g, ''), port });
        socket.once('connect', () => { socket.removeAllListeners('error'); resolve(socket); });
        socket.once('error', reject);
      });
    }
    if (!opener) throw new Error(t('desktopBrowser.hostGone'));
    try {
      const link = await opener(host, port);
      setInfo(port, link.process ? { process: link.process } : {});
      if (!opener) { link.stream.destroy(); throw new Error(t('desktopBrowser.hostGone')); }
      track(link.stream);
      return link.stream;
    } catch (error) {
      setInfo(port, { refused: reason(error) });
      throw error;
    }
  }

  const deny = (response: ServerResponse): void => {
    response.writeHead(407, { 'proxy-authenticate': 'Basic realm="lair"', 'content-length': '0', connection: 'close' });
    response.end();
  };
  const reason = (error: unknown): string => (error as Error)?.message || (error as { code?: string })?.code || String(error);
  const fail = (response: ServerResponse, error: unknown): void => {
    const text = t('desktopBrowser.proxy.error', { reason: reason(error) });
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text), connection: 'close' });
    response.end(text);
  };

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (!authorized(request.headers)) { deny(response); return; }
    let target: URL;
    try { target = new URL(request.url ?? ''); } catch { response.writeHead(400, { connection: 'close' }); response.end(); return; }
    // HTTPS, WS and WSS use CONNECT. Accept absolute-form requests only for HTTP and reject upgrades.
    if (target.protocol !== 'http:' || request.headers.upgrade) { response.writeHead(501, { connection: 'close' }); response.end(); return; }
    const port = Number(target.port || 80);
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(request.headers)) if (!HOP_BY_HOP.has(name)) headers[name] = value;
    void (async () => {
      let stream: Duplex;
      try { stream = await dial(target.hostname, port); } catch (error) { fail(response, error); return; }
      addShims(stream);
      // Destinations can change on keep-alive connections. Create a fresh stream per request and omit agent entirely.
      // Even agent=false makes Node ignore createConnection and attempt real TCP on port 80 by default, causing an empty ECONNREFUSED message.
      const upstream = httpRequest({ method: request.method, path: `${target.pathname}${target.search}`, headers, createConnection: () => stream as Socket }, answer => {
        const reply: OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(answer.headers)) if (!HOP_BY_HOP.has(name)) reply[name] = value;
        response.writeHead(answer.statusCode ?? 502, answer.statusMessage, reply);
        answer.pipe(response);
        answer.on('error', () => response.destroy());
      });
      upstream.on('error', error => { stream.destroy(); fail(response, error); });
      response.on('close', () => { if (!response.writableFinished) upstream.destroy(); });
      request.pipe(upstream);
    })();
  });

  server.on('connect', (request: IncomingMessage, client: Duplex, head: Buffer) => {
    const done = (line: string): void => { client.end(`HTTP/1.1 ${line}\r\nconnection: close\r\n\r\n`); };
    client.on('error', () => client.destroy());
    if (!authorized(request.headers)) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\nproxy-authenticate: Basic realm="lair"\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'); return; }
    const target = splitAuthority(request.url ?? '');
    if (!target) { done('400 Bad Request'); return; }
    void dial(target.host, target.port).then(stream => {
      if (client.destroyed) { stream.destroy(); return; }
      stream.on('error', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) stream.write(head);
      stream.pipe(client);
      client.pipe(stream);
      client.once('close', () => stream.destroy());
      stream.once('close', () => client.destroy());
    }, error => {
      const text = t('desktopBrowser.proxy.error', { reason: reason(error) });
      client.end(`HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`);
    });
  });
  server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n'); else socket.destroy(); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      server.on('error', error => log(`미리보기 프록시 오류 · ${error.message}`));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port, username: USERNAME, password,
        setOpener(next) {
          if (closed) return;
          opener = next;
          if (!next) for (const stream of [...open]) stream.destroy();
        },
        info: port => infos.get(port),
        onInfo(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        close() {
          if (closed) return;
          closed = true;
          opener = null;
          for (const stream of [...open]) stream.destroy();
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}
