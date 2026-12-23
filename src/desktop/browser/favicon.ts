// Fetch favicons through the tab session as data: URLs because the UI CSP allows only img-src 'self' data:.
// No subscriptions or timers. Timeout signals end pending requests and closed tabs discard results.
export const FAVICON_MAX_BYTES = 8 * 1024;
const FETCH_MS = 5000;
const CACHE_LIMIT = 4;

export interface FaviconDeps {
  fetchIcon(url: string, init: { signal: AbortSignal; credentials: 'omit' }): Promise<Response>;
  isClosed(): boolean;
  /** Set the favicon to a data: URL or clear it with undefined. */
  apply(icon: string | undefined): void;
}

async function readLimited(response: Response): Promise<Uint8Array | null> {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > FAVICON_MAX_BYTES) return null;
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > FAVICON_MAX_BYTES) { void reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Remember a few fetched URLs per tab to avoid duplicate favicon requests. */
export function createFavicon(deps: FaviconDeps) {
  const cache = new Map<string, string>();
  let round = 0;
  let current: string | undefined;
  const set = (icon: string | undefined): void => { current = icon; deps.apply(icon); };
  return {
    /** Fetch the first HTTP(S) URL from page-favicon-updated or use the first data: URL directly if at most 8 KB. */
    update(icons: string[]): void {
      const web = icons.find(icon => /^https?:\/\//i.test(icon));
      const inline = web ? undefined : icons.find(icon => icon.startsWith('data:image/'));
      if (inline) { if (inline.length <= FAVICON_MAX_BYTES && inline !== current) { round++; set(inline); } return; }
      if (!web || web === current) return;
      const cached = cache.get(web);
      if (cached) { round++; set(cached); return; }
      const mine = ++round;
      void (async () => {
        const response = await deps.fetchIcon(web, { signal: AbortSignal.timeout(FETCH_MS), credentials: 'omit' });
        const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!response.ok || (type && !type.startsWith('image/'))) return;
        const bytes = await readLimited(response);
        if (!bytes || !bytes.byteLength || deps.isClosed() || mine !== round) return;
        const icon = `data:${type || 'image/x-icon'};base64,${Buffer.from(bytes).toString('base64')}`;
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
        cache.set(web, icon);
        set(icon);
      })().catch(() => undefined);
    },
    /** On document change, clear the favicon and discard pending results. */
    clear(): void {
      round++;
      if (current !== undefined) set(undefined);
    },
  };
}
