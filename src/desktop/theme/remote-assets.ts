/**
 * Fetch staged theme assets (images, icons, fonts and notices) from the connected window's host.
 * IDs live only in the issuing host's memory. The main process fetches 1 MiB chunks over the authenticated internal remote:theme-asset-read channel outside the general allowlist and app action dispatcher.
 * Validate the first chunk's total size and fill one allocation directly. Return bad-request for inconsistent chunk size, remaining length or total.
 * Distinguish asset-expired from host-unreachable so AI can restage or check connectivity. Fetch each ID once per request.
 */
import { requireAssets } from '../assets-native';
import { cleanVideoName } from '../../logic/theme-values';
import { THEME_LIMITS, THEME_SCENE_LIMITS, type ThemeAssetKind } from '../../shared/theme-catalog';
import type { ThemeAssetReadResult, ThemePeekResult } from '../../host/theme-assets';

export type RemoteCall = (channel: string, args: unknown[], options: { mutate: false; long?: boolean }) => Promise<unknown>;

const MAX_BYTES = Math.max(THEME_LIMITS.imageSourceBytes, THEME_LIMITS.fontFileBytes, THEME_SCENE_LIMITS.totalBytes + THEME_SCENE_LIMITS.headBytes + 4);

/**
 * Release consumed assets through the read channel's release argument. The host deletes only assets staged by the matching sessionId.
 * Release failures leave the request result intact. The host expires leftovers after 10 minutes.
 */
export async function remoteRelease(call: RemoteCall, assetIds: string[], sessionId: string | undefined): Promise<void> {
  await Promise.all(assetIds.map(assetId => call('remote:theme-asset-read', [assetId, null, 0, sessionId, true], { mutate: false }).catch(() => undefined)));
}

/**
 * Create a per-request host peek. The host requires sessionId to match the staging conversation.
 * Check the optional deadline (epoch ms) before each chunk. On expiry, return timed-out immediately to release the save queue.
 * Wait only for the remaining time and discard late responses.
 */
export function remotePeek(call: RemoteCall, sessionId?: string, deadline?: number): (assetId: unknown, kind: ThemeAssetKind) => Promise<ThemePeekResult> {
  const memo = new Map<string, Promise<ThemePeekResult>>();
  const fetchAll = async (assetId: string, kind: ThemeAssetKind): Promise<ThemePeekResult> => {
    let bytes: Buffer | null = null;
    let offset = 0;
    let name: string | null = null;
    const chunk = THEME_LIMITS.assetChunkBytes;
    const api = requireAssets();
    for (;;) {
      const left = deadline === undefined ? Infinity : deadline - Date.now();
      if (left <= 0) return { ok: false, code: 'timed-out' };
      let answer: ThemeAssetReadResult | null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const asked = call('remote:theme-asset-read', [assetId, kind, offset, sessionId], { mutate: false });
        if (left === Infinity) answer = await asked as ThemeAssetReadResult | null;
        else {
          // Discard this chunk if the deadline wins and ignore subsequent call failures.
          asked.catch(() => undefined);
          const raced = await Promise.race([asked, new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), Math.min(left, 2_147_483_647)); })]);
          if (raced === 'late') return { ok: false, code: 'timed-out' };
          answer = raced as ThemeAssetReadResult | null;
        }
      } catch { return { ok: false, code: 'host-unreachable' }; } finally { if (timer) clearTimeout(timer); }
      if (!answer || typeof answer !== 'object') return { ok: false, code: 'host-unreachable' };
      if (!answer.ok) return answer.code === 'asset-expired' || answer.code === 'bad-request' ? { ok: false, code: answer.code } : { ok: false, code: 'bad-request' };
      const { total, data } = answer;
      if (typeof data !== 'string' || typeof total !== 'number') return { ok: false, code: 'bad-request' };
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
      // Validate only the first chunk natively before allocation. Write subsequent chunks directly into the allocated buffer.
      let expected: number;
      if (!bytes) {
        expected = api.assetStart(
          total, data.length, padding, chunk, kind === 'video', MAX_BYTES, THEME_LIMITS.videoFileBytes,
        );
        if (expected < 0) return { ok: false, code: 'bad-request' };
      } else {
        if (bytes.byteLength !== total) return { ok: false, code: 'bad-request' };
        expected = Math.ceil(data.length / 4) * 3 - padding;
        if (expected > chunk || expected > total - offset || (!expected && total)) return { ok: false, code: 'bad-request' };
      }
      bytes ??= Buffer.allocUnsafe(total);
      name ??= cleanVideoName(answer.name);
      const written = expected ? bytes.write(data, offset, expected, 'base64') : 0;
      if (written !== expected) return { ok: false, code: 'bad-request' };
      offset += written;
      if (offset === total) break;
    }
    return { ok: true, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), ...(name ? { name } : {}) };
  };
  return (assetId, kind) => {
    if (typeof assetId !== 'string') return Promise.resolve({ ok: false, code: 'asset-expired' });
    const key = `${kind}:${assetId}`;
    let pending = memo.get(key);
    if (!pending) { pending = fetchAll(assetId, kind).catch((): ThemePeekResult => ({ ok: false, code: 'host-unreachable' })); memo.set(key, pending); }
    return pending;
  };
}
