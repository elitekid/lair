import { requireAssets, responseCodes } from '../assets-native';

/** Fetch files over the existing device-authenticated theme route and apply the calling handler's policy to desktop responses. */
export type ThemeFileFallback = (path: string, request: Request) => Promise<Response | null>;

export async function fetchThemeFallback(
  fallback: ThemeFileFallback | undefined, path: string, request: Request, extra: Record<string, string>,
): Promise<Response | null> {
  const upstream = await fallback?.(path, request).catch(() => null);
  if (!upstream) return null;
  // The requester interprets ranges. Forward success (0) and out-of-range (2) unchanged.
  const action = requireAssets().receive(upstream.status, false, true, false, responseCodes);
  const allowed = action === 0 || action === 2;
  if (!allowed) {
    await upstream.body?.cancel().catch(() => undefined);
    return null;
  }
  const headers = new Headers(upstream.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(upstream.body, { status: upstream.status, headers });
}
