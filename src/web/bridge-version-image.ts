/** For side-by-side image comparisons, create a temporary file via remote:version-copy and use its same-origin download URL as the image source. */
import type { ChangesResult, FileVersionAction, VersionImageSide } from '../shared/contracts';
import { plainWebError } from './util';
import type { WebFileBridgeDeps } from './bridge-files';

type ImageAction = Extract<FileVersionAction, { kind: 'read-file-version-image' }>;

/** URL cache lifetime and size limit to avoid duplicate copies. Host files remain downloadable for one hour. */
const REMEMBER_MS = 50 * 60 * 1000;
const REMEMBER_MAX = 32;

export function createVersionImageBridge(deps: Pick<WebFileBridgeDeps, 'call'>): (action: ImageAction) => Promise<ChangesResult> {
  const remembered = new Map<string, { side: VersionImageSide; until: number }>();

  async function sideOf(folder: string, path: string, id: string): Promise<VersionImageSide> {
    // Skip caching 'now' because the current file on disk can change.
    const key = id === 'now' ? '' : JSON.stringify([folder, path, id]);
    const hit = key ? remembered.get(key) : undefined;
    if (hit && hit.until > Date.now()) return hit.side;
    if (key) remembered.delete(key);
    try {
      const made = await deps.call('remote:version-copy', [{ folder, path, id }], { mutate: false, long: true }) as { downloadId?: unknown; size?: unknown } | null;
      if (!made || typeof made.downloadId !== 'string' || !made.downloadId) throw new Error('');
      const side: VersionImageSide = { dataUrl: `/lair/web/download/${encodeURIComponent(made.downloadId)}`, size: Number(made.size) || 0 };
      if (key) {
        remembered.set(key, { side, until: Date.now() + REMEMBER_MS });
        while (remembered.size > REMEMBER_MAX) {
          const oldest = remembered.keys().next().value;
          if (oldest === undefined) break;
          remembered.delete(oldest);
        }
      }
      return side;
    } catch (error) {
      return { reason: plainWebError(error) };
    }
  }

  return async action => {
    const [image, baseImage] = await Promise.all([
      sideOf(action.folder, action.path, action.id),
      action.base ? sideOf(action.folder, action.path, action.base) : Promise.resolve(undefined),
    ]);
    return { versionImage: { image, ...(baseImage ? { baseImage } : {}) } };
  };
}
