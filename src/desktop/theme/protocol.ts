/** lair-theme: serves only theme and target images, fonts, imported icon sets and window background videos. Return 404 for malformed names or links. */
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { protocol, type CustomScheme, type Protocol } from 'electron';
import { openThemeFile, themeFileTarget, themeVideoTarget, type ThemeFileTarget } from '../../host/theme-file';
import { handleSceneProtocol, SCENE_SCHEME_PRIVILEGES, serveThemeStream } from './scene-protocol';
import { fetchThemeFallback, type ThemeFileFallback } from './remote-file';
import { openVideoProbe } from './video';

export const THEME_SCHEME = 'lair-theme';
const THEME_SCHEME_PRIVILEGES: CustomScheme = { scheme: THEME_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } };
/** Register lair-theme: for images, fonts and icons and lair-scene: for scenes at startup. */
export const THEME_SCHEMES: readonly CustomScheme[] = [THEME_SCHEME_PRIVILEGES, SCENE_SCHEME_PRIVILEGES];
const notFound = (): Response => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });

/** Map a URL to a data-directory relative path using the host as the type. Return null for invalid URLs. */
function relativePath(url: URL): ThemeFileTarget | null {
  return themeFileTarget(url.hostname, url.pathname.split('/').filter(Boolean));
}

const SERVED_HEADERS = { 'Cache-Control': 'max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*' };

async function serve(root: string, target: ThemeFileTarget, url: URL, request: Request, fallback?: ThemeFileFallback): Promise<Response> {
  const file = await openThemeFile(root, target);
  if (!file) {
    if (url.hostname === 'target') return notFound();
    return await fetchThemeFallback(fallback, `/lair/theme/${url.hostname}${url.pathname}`, request, SERVED_HEADERS) ?? notFound();
  }
  try {
    const headers = { 'Content-Type': file.type, 'Content-Length': String(file.size), ...SERVED_HEADERS };
    if (!file.size) { await file.handle.close().catch(() => undefined); return new Response(null, { status: 200, headers }); }
    // The stream closes the file handle via autoClose.
    const stream = Readable.toWeb(file.handle.createReadStream()) as WebReadableStream<Uint8Array>;
    return new Response(stream as unknown as BodyInit, { status: 200, headers });
  } catch { await file.handle.close().catch(() => undefined); return notFound(); }
}

/**
 * Support range reads at lair-theme://video/<theme ID>/<hash>.<extension>. Connected windows request missing local files by range from the host.
 * probe/<random name> is a temporary file used during poster extraction (video.ts).
 */
async function serveVideo(root: string, url: URL, request: Request, fallback?: ThemeFileFallback): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean);
  const probe = parts.length === 2 && parts[0] === 'probe';
  const target = probe ? null : themeVideoTarget(parts);
  const file = probe ? await openVideoProbe(parts[1]) : target ? await openThemeFile(root, target) : null;
  if (!file) return target ? await fetchThemeFallback(fallback, `/lair/theme/video/${parts.join('/')}`, request, { ...SERVED_HEADERS, 'Cache-Control': 'no-store' }) ?? notFound() : notFound();
  return serveThemeStream(file, request, probe ? { ...SERVED_HEADERS, 'Cache-Control': 'no-store' } : SERVED_HEADERS);
}

/**
 * Attach the theme directory handler to the global protocol for the default session or to the target session's protocol for connected windows.
 * Target sessions serve local files first. When viewing a host theme, fetch missing files from the host via fallback.
 * The registering caller must unhandle THEME_SCHEME.
 */
export function handleThemeProtocol(target: Pick<Protocol, 'handle'>, themesRoot: string, fallback?: ThemeFileFallback): void {
  target.handle(THEME_SCHEME, async request => {
    let url: URL;
    let found: ReturnType<typeof relativePath>;
    try { url = new URL(request.url); found = relativePath(url); } catch { return notFound(); }
    const video = url.hostname === 'video';
    if (request.method !== 'GET' && !(video && request.method === 'HEAD')) return new Response(null, { status: 405, headers: { 'Cache-Control': 'no-store' } });
    if (video) return serveVideo(themesRoot, url, request, fallback).catch(notFound);
    return found ? serve(themesRoot, found, url, request, fallback) : notFound();
  });
}

let ready = false;
export function registerThemeProtocol(themesRoot: string): void {
  if (ready) return;
  ready = true;
  handleThemeProtocol(protocol, themesRoot);
  handleSceneProtocol(protocol, themesRoot);
}
