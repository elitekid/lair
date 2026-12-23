/**
 * Serve only manifest-allowlisted browser assets. Reject traversal, symlinks, source maps and dist/data exposure.
 */
import { createHash } from 'node:crypto';
import { constants, existsSync, readFileSync } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';

export type WebStaticAccess = 'public' | 'session';

export interface WebStaticManifestEntry {
  file: string;
  hash?: string;
  access?: WebStaticAccess;
  compressed?: { source: string; br: string; gzip: string };
}

export interface WebStaticRoot {
  root: string;
  manifest: Record<string, WebStaticManifestEntry>;
}

/** Only registration assets (index and app) are public. Workspace and renderer assets require a session cookie. */
export const WEB_PUBLIC_STATIC_KEYS = new Set(['index.html', 'app.css', 'app.js', 'theme-init.js', 'icons/favicon.ico', 'icons/icon.svg', 'icons/apple-touch-icon.png', 'icons/notification-badge.png']);

/** Apply the shared shell policy to index.html because DOMParser imports only #app from work.html. */
const REGISTRATION_HTML_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; frame-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const WORK_HTML_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; connect-src 'self' ws: wss: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
/** Allow the workspace to frame and probe the dedicated canvas origin when canvasOriginOf in src/remote/web-auth.ts provides one. */
function withCanvasOrigin(csp: string, canvasOrigin: string | null | undefined): string {
  return canvasOrigin ? csp.replace("frame-src 'self'", `frame-src 'self' ${canvasOrigin}`).replace("connect-src 'self'", `connect-src 'self' ${canvasOrigin}`) : csp;
}
const INLINE_CSP = "default-src 'none'; sandbox; script-src 'none'; style-src 'none'; img-src 'none'; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function webStaticAccess(relKey: string, entry?: WebStaticManifestEntry): WebStaticAccess {
  if (entry?.access === 'public' || entry?.access === 'session') return entry.access;
  if (WEB_PUBLIC_STATIC_KEYS.has(relKey)) return 'public';
  if (relKey === 'work.html' || relKey === 'work.css' || relKey === 'work.js' || relKey === 'code-view.js' || relKey.startsWith('renderer/')) return 'session';
  return 'session';
}
const BLOCKED_KEYS = new Set(['manifest.json', 'dist', 'data']);

function rootPrefix(root: string): string {
  const abs = resolve(root);
  return abs.endsWith(sep) ? abs : `${abs}${sep}`;
}

export function loadWebStaticRoot(root: string): WebStaticRoot | null {
  const manifestPath = join(root, 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, WebStaticManifestEntry>;
    return { root: resolve(root), manifest };
  } catch { return null; }
}

function safePublicPath(root: string, urlPath: string): string | null {
  const clean = urlPath.replace(/\\/g, '/');
  if (!clean.startsWith('/lair/web/')) return null;
  const rel = clean.slice('/lair/web/'.length);
  if (!rel || rel.includes('..') || rel.includes('\0')) return null;
  const segments = rel.split('/').filter(Boolean);
  if (!segments.length || segments.some(part => part === '.' || part === '..')) return null;
  if (segments.some(part => part.endsWith('.map'))) return null;
  if (segments.some(part => BLOCKED_KEYS.has(part))) return null;
  const prefix = rootPrefix(root);
  const abs = resolve(root, ...segments);
  if (!abs.startsWith(prefix)) return null;
  return abs;
}

async function isSafeFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch { return false; }
}

function cacheControl(relKey: string, entry?: WebStaticManifestEntry): string {
  if (/\.(html?)$/i.test(relKey)) return 'no-store';
  // Revalidate hashed files with ETag. Keep unhashed files uncached.
  return entry?.hash ? 'private, no-cache' : 'no-store';
}

/** Exclude precompressed formats such as PNG, WOFF2 and ICO. */
const COMPRESSIBLE_EXTS = new Set(['.js', '.css', '.html', '.svg', '.json', '.ttf', '.txt']);

type WebEncoding = 'br' | 'gzip';

/** Parse Accept-Encoding case-insensitively with q values and '*'. Return null for the original if neither encoding qualifies. */
function pickEncoding(header: string | string[] | undefined): WebEncoding | null {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return null;
  const q = new Map<string, number>();
  for (const part of raw.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    let value = 1;
    for (const param of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (m) { const parsed = Number(m[1]); value = Number.isFinite(parsed) ? parsed : 0; }
    }
    q.set(name.trim(), value);
  }
  const star = q.get('*') ?? 0;
  const weight = (coding: string): number => q.get(coding) ?? star;
  const br = weight('br');
  const gzipWeight = weight('gzip');
  if (br <= 0 && gzipWeight <= 0) return null;
  // Prefer the higher q value and break ties in favor of the smaller br representation.
  return br >= gzipWeight ? 'br' : 'gzip';
}

/** Use weak comparison for If-None-Match, including lists, W/ prefixes and '*'. */
function etagMatches(header: string | string[] | undefined, hash: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  const tag = `"${hash}"`;
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (item === '*') return true;
    if ((item.startsWith('W/') ? item.slice(2) : item) === tag) return true;
  }
  return false;
}

class WebStaticHashMismatch extends Error {}

/**
 * The compressed asset cache assumes runtime.ts loads a stable root once at gateway startup via loadWebStaticRoot.
 * Reloading creates a new root object and cache. Store only compressed promises without retaining original Buffers.
 */
interface CompressedEntry { hash: string; br?: Promise<Buffer>; gzip?: Promise<Buffer> }
const compressedCache = new WeakMap<WebStaticRoot, Map<string, CompressedEntry>>();

async function readVerified(path: string, hash: string | undefined, fullHash = false): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const fileData = await handle.readFile();
    if (hash && createHash('sha256').update(fileData).digest('hex').slice(0, fullHash ? 64 : 16) !== hash) throw new WebStaticHashMismatch();
    return fileData;
  } finally { await handle.close(); }
}

export function compressBuffer(data: Buffer, encoding: WebEncoding, ext: string): Promise<Buffer> {
  return new Promise((resolveCompressed, reject) => {
    const done = (error: Error | null, result: Buffer): void => { if (error) reject(error); else resolveCompressed(result); };
    if (encoding === 'br') {
      brotliCompress(data, { params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: data.length,
        ...(ext === '.ttf' ? {} : { [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT }),
      } }, done);
    } else {
      gzip(data, { level: 6 }, done);
    }
  });
}

async function readCompressed(path: string, ext: string, hash: string, encoding: WebEncoding, packed: WebStaticManifestEntry['compressed']): Promise<Buffer> {
  const source = readVerified(path, hash);
  const digest = packed?.source === hash ? packed[encoding] : undefined;
  if (!digest) return compressBuffer(await source, encoding, ext);

  // Derive compressed paths only from validated originals. Propagate original file errors unchanged.
  const side = path + '.' + encoding;
  const [data, compressed] = await Promise.all([
    source,
    isSafeFile(side).then(safe => safe ? readVerified(side, digest, true) : null).catch(() => null),
  ]);
  return compressed ?? compressBuffer(data, encoding, ext);
}

function compressedFor(staticRoot: WebStaticRoot, relKey: string, path: string, ext: string, hash: string, encoding: WebEncoding): Promise<Buffer> {
  let entries = compressedCache.get(staticRoot);
  if (!entries) { entries = new Map(); compressedCache.set(staticRoot, entries); }
  let entry = entries.get(relKey);
  if (!entry || entry.hash !== hash) { entry = { hash }; entries.set(relKey, entry); }
  const existing = entry[encoding];
  if (existing) return existing;
  const owner = entry;
  const made = readCompressed(path, ext, hash, encoding, staticRoot.manifest[relKey].compressed);
  owner[encoding] = made;
  // Evict failed entries so the next request retries.
  made.catch(() => { if (entries.get(relKey) === owner) entries.delete(relKey); });
  return made;
}

export interface ServeWebStaticOptions {
  /** Valid WEB_DEVICE_COOKIE session. Return 401 for session assets when false. */
  session?: boolean;
  /** Dedicated canvas origin for this request's workspace origin, or null. */
  canvasOrigin?: string | null;
}

export async function serveWebStatic(staticRoot: WebStaticRoot | null, request: IncomingMessage, response: ServerResponse, urlPath: string, opts?: ServeWebStaticOptions): Promise<boolean> {
  if (!staticRoot) return false;
  const abs = safePublicPath(staticRoot.root, urlPath);
  if (!abs) return false;
  const relKey = urlPath.replace(/^\/lair\/web\//, '');
  const manifestEntry = staticRoot.manifest[relKey];
  if (!manifestEntry?.file) { response.writeHead(404); response.end(); return true; }
  if (webStaticAccess(relKey, manifestEntry) === 'session' && !opts?.session) { response.writeHead(401); response.end(); return true; }
  const expected = resolve(staticRoot.root, manifestEntry.file);
  const prefix = rootPrefix(staticRoot.root);
  if (!expected.startsWith(prefix)) { response.writeHead(403); response.end(); return true; }
  if (!(await isSafeFile(expected))) { response.writeHead(404); response.end(); return true; }
  const method = request.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') { response.writeHead(405, { allow: 'GET, HEAD' }); response.end(); return true; }
  if (request.headers.range) { response.writeHead(416); response.end(); return true; }
  const ext = extname(expected).toLowerCase();
  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf' };
  const type = types[ext] ?? 'application/octet-stream';
  const isHtml = ext === '.html';
  const hash = manifestEntry.hash;
  const compressible = !!hash && COMPRESSIBLE_EXTS.has(ext);
  const baseHeaders: Record<string, string | number> = {
    'cache-control': cacheControl(relKey, manifestEntry),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': isHtml
      ? withCanvasOrigin(relKey === 'work.html' ? WORK_HTML_CSP : REGISTRATION_HTML_CSP, opts?.canvasOrigin)
      : INLINE_CSP,
  };
  if (compressible) baseHeaders.vary = 'Accept-Encoding';
  if (hash && !isHtml) {
    baseHeaders.etag = `W/"${hash}"`;
    if (etagMatches(request.headers['if-none-match'], hash)) {
      // Finish without reading or hashing the file body.
      response.writeHead(304, baseHeaders);
      response.end();
      return true;
    }
  }
  const encoding = compressible ? pickEncoding(request.headers['accept-encoding']) : null;
  try {
    let data: Buffer;
    if (encoding && hash) {
      // Always check the original HTML even when serving compressed content.
      data = isHtml
        ? await readCompressed(expected, ext, hash, encoding, manifestEntry.compressed)
        : await compressedFor(staticRoot, relKey, expected, ext, hash, encoding);
    } else {
      data = await readVerified(expected, hash);
    }
    const headers: Record<string, string | number> = { 'content-type': type, ...baseHeaders, 'content-length': data.length };
    if (encoding) headers['content-encoding'] = encoding;
    response.writeHead(200, headers);
    response.end(method === 'HEAD' ? undefined : data);
    return true;
  } catch (error) {
    if (!(error instanceof WebStaticHashMismatch)) throw error;
    response.writeHead(503);
    response.end();
    return true;
  }
}

export async function readWebAppHtml(staticRoot: WebStaticRoot | null): Promise<string | null> {
  if (!staticRoot) return null;
  const entry = staticRoot.manifest['index.html']?.file ?? 'index.html';
  const path = resolve(staticRoot.root, entry);
  const prefix = rootPrefix(staticRoot.root);
  if (!path.startsWith(prefix) || !(await isSafeFile(path))) return null;
  return readFile(path, 'utf8');
}
