/**
 * lair-scene://<theme ID>/<relative scene path> serves only files listed in the active theme's scene.
 * Always send a sandbox CSP to isolate scene documents with a null origin and block external URLs.
 * Enable Access-Control-Allow-Origin only for this scheme so isolated documents can fetch scene files, fonts and WebGL textures. Support video range reads.
 * Append a color-scheme reset to the entry document because Chromium paints an opaque iframe when schemes differ. Serve other bytes unchanged.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { CustomScheme, Protocol } from 'electron';
import type { ThemeFileOpen } from '../../host/theme-file';
import { openThemeScene, sceneTables } from '../../host/theme-scene-file';
import { sceneCsp, themeStreamPlan, withSceneTail } from '../../host/theme-stream';
import { isScenePath } from '../../logic/theme-scene';
import { isThemeId } from '../../logic/theme-values';
import { fetchThemeFallback, type ThemeFileFallback } from './remote-file';

export const SCENE_SCHEME = 'lair-scene';
export const SCENE_SCHEME_PRIVILEGES: CustomScheme = { scheme: SCENE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } };

const HEADERS = {
  'Content-Security-Policy': sceneCsp("'none'"),
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
const refused = (status: number): Response => new Response(null, { status, headers: HEADERS });

/** Serve an open file for HEAD or range requests. Append transparent background styles to entry HTML. */
export async function serveThemeStream(file: ThemeFileOpen, request: Request, base: Record<string, string>, entry = false): Promise<Response> {
  const { status, range, headers } = themeStreamPlan(file.size, request.headers.get('range'), entry);
  const options = { status, headers: { ...base, ...headers, 'Content-Type': file.type } };
  if (request.method === 'HEAD' || status === 416 || (!entry && !file.size)) {
    await file.handle.close().catch(() => undefined);
    return new Response(null, options);
  }
  const source = file.handle.createReadStream(range ?? {});
  const body = Readable.toWeb(entry ? withSceneTail(source) : source) as WebReadableStream<Uint8Array>;
  return new Response(body as unknown as BodyInit, options);
}

/** Local windows read only the active scene. Connected windows can read local or host scenes. */
export function handleSceneProtocol(target: Pick<Protocol, 'handle'>, themesRoot: string, remote?: {
  selected(): { active: string | null; source: 'local' | 'host' };
  fetch: ThemeFileFallback;
}): void {
  const tableOf = sceneTables(themesRoot, !remote);
  target.handle(SCENE_SCHEME, async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return refused(405);
    try {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname.slice(1));
      if (!isThemeId(url.hostname) || !isScenePath(path)) return refused(404);
      const selected = remote?.selected();
      if (selected && selected.active !== url.hostname) return refused(404);
      const headers = { ...HEADERS, 'Content-Security-Policy': sceneCsp(`${SCENE_SCHEME}://${url.hostname}`) };
      if (selected?.source === 'host') {
        return await fetchThemeFallback(remote?.fetch, `/lair/theme/scene/${url.hostname}/${path}`, request, headers) ?? refused(404);
      }
      const file = await openThemeScene(themesRoot, tableOf, url.hostname, path);
      return file ? serveThemeStream(file, request, headers, file.entry) : refused(404);
    } catch { return refused(404); }
  });
}
