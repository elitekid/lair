// Fetch the update feed, verify its signature and check for a newer build.
import { UPDATE_CHANNEL, type AppBuildInfo, type LinkAssetKey, type SignedFeed, type ServerAssetKey, type UpdateAsset, type UpdateInfo, type UpdatePlatform, SERVER_ASSET_KEYS } from './types';
import { DESKTOP_ASSET_KEYS, LINK_ASSET_KEYS } from './asset-keys';
import { requireAssets, withVerifier, type FeedFacts } from '../assets-native';
import { UPDATE_PUBLIC_KEYS } from './keys';
import { t } from '../../shared/i18n/desktop-system';
import { RELEASE_NOTE_KIND_ORDER, type ReleaseNoteItem } from '../../shared/release-notes';

const FEED_LIMIT = 1024 * 1024;
const FEED_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;

export function allowedUrl(text: unknown, api = requireAssets()): boolean {
  if (typeof text !== 'string') return false;
  let url: URL;
  try { url = new URL(text); } catch { return false; }
  return api.urlAllowed(url.protocol, url.hostname, !!(url.username || url.password));
}

export function redirectAction(status: number, location: string | null | undefined, hop: number, api = requireAssets()): number {
  return api.redirect(status, !!location, hop, MAX_REDIRECTS);
}

/** Follow redirects manually and check URL rules at every hop. */
export async function fetchChecked(url: string, init: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
  const api = requireAssets();
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!allowedUrl(current, api)) throw new Error(t('desktopSystem.update.urlNotAllowed', { url: current }));
    const response = await fetch(current, { ...init, redirect: 'manual' });
    const location = response.headers.get('location');
    const action = redirectAction(response.status, location, hop, api);
    if (action !== 0) {
      void response.body?.cancel().catch(() => undefined);
      if (!location) throw new Error(t('desktopSystem.update.redirectNoLocation', { status: response.status }));
      current = new URL(location, current).toString();
      if (action === 3) break;
      continue;
    }
    return response;
  }
  throw new Error(t('desktopSystem.update.redirectTooMany'));
}

/** Fetch feed text with a 1 MB limit and 20-second timeout. */
export async function fetchFeed(url: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(FEED_TIMEOUT_MS);
  const joined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetchChecked(url, { signal: joined });
    if (!response.ok) throw new Error(t('desktopSystem.update.feedHttp', { status: response.status }));
    if (!response.body) throw new Error(t('desktopSystem.update.feedEmpty'));
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    let text = '';
    let total = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      joined.throwIfAborted();
      total += chunk.byteLength;
      if (total > FEED_LIMIT) throw new Error(t('desktopSystem.update.feedTooBig'));
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    if (timeout.aborted && !signal?.aborted) throw new Error(t('desktopSystem.update.feedTimeout'));
    throw error;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CHANGES_MAX_ITEMS = 30;
const CHANGES_MAX_TEXT = 300;
const APP_KEYS = [...DESKTOP_ASSET_KEYS, ...LINK_ASSET_KEYS] as const;

function assetFacts(raw: unknown): FeedFacts['assets'][number] {
  const shape = isObject(raw);
  const item = shape ? raw : {};
  return {
    shape, allowed: allowedUrl(item.url),
    sha: typeof item.sha256 === 'string' ? item.sha256 : '',
    size: typeof item.size === 'number' ? item.size : -1,
    build: typeof item.build === 'string' && !!item.build,
    bundle: item.bundleId === undefined || typeof item.bundleId === 'string',
    executable: item.executable === undefined || typeof item.executable === 'string',
  };
}

function inspectFeed(facts: FeedFacts) {
  return requireAssets().feedPlan(facts, RELEASE_NOTE_KIND_ORDER, CHANGES_MAX_ITEMS, CHANGES_MAX_TEXT);
}

// Decode only the known keys, and keep the original JS strings for the result.
// Unpaired surrogates and UTF-16 limits must survive the native boundary.
function checkInfo(value: unknown): UpdateInfo {
  const raw = isObject(value) ? value : {};
  const app = isObject(raw.assets) ? raw.assets : undefined;
  const server = isObject(raw.serverAssets) ? raw.serverAssets : undefined;
  const names: (UpdatePlatform | LinkAssetKey | ServerAssetKey)[] = [];
  const assets: FeedFacts['assets'] = [];
  for (const key of APP_KEYS) {
    if (app?.[key] === undefined) continue;
    names.push(key);
    assets.push(assetFacts(app[key]));
  }
  const split = names.length;
  for (const key of SERVER_ASSET_KEYS) {
    if (server?.[key] === undefined) continue;
    names.push(key);
    assets.push(assetFacts(server[key]));
  }
  const changes = raw.changes;
  const items: unknown[] = isObject(changes) && changes.version === raw.version && Array.isArray(changes.items)
    && changes.items.length <= CHANGES_MAX_ITEMS ? changes.items : [];
  const result = inspectFeed({
    format: raw.format === 1, channel: typeof raw.channel === 'string' && !!raw.channel,
    release: typeof raw.release === 'number' ? raw.release : -1,
    fields: typeof raw.version === 'string' && typeof raw.publishedAt === 'string' && typeof raw.notes === 'string',
    store: typeof raw.storeVersion === 'number' ? raw.storeVersion : -1,
    desktop: !!app, server: raw.serverAssets === undefined || !!server, split, assets,
    notes: items.map(item => {
      const n = isObject(item) ? item : {};
      return {
        kind: typeof n.kind === 'string' ? n.kind : '',
        ko: typeof n.ko === 'string' ? n.ko.length : 0,
        en: typeof n.en === 'string' ? n.en.length : 0,
      };
    }),
  });
  const name = names[result.index];
  switch (result.code) {
    case 0: break;
    case 2: throw new Error(t('desktopSystem.update.feedChannel'));
    case 3: throw new Error(t('desktopSystem.update.feedRelease'));
    case 4: throw new Error(t('desktopSystem.update.feedFields'));
    case 5: throw new Error(t('desktopSystem.update.feedStoreVersion'));
    case 6: throw new Error(t('desktopSystem.update.feedNoAssets'));
    case 7: throw new Error(t('desktopSystem.update.feedServerAssets'));
    case 8: throw new Error(t('desktopSystem.update.assetShape', { name }));
    case 9: throw new Error(t('desktopSystem.update.assetUrl', { name }));
    case 10: throw new Error(t('desktopSystem.update.assetSha', { name }));
    case 11: throw new Error(t('desktopSystem.update.assetSize', { name }));
    case 12: throw new Error(t('desktopSystem.update.assetBuild', { name }));
    case 13: throw new Error(t('desktopSystem.update.assetBundleId', { name }));
    case 14: throw new Error(t('desktopSystem.update.assetExecutable', { name }));
    default: throw new Error(t('desktopSystem.update.feedFormat'));
  }
  const { channel, release, version, storeVersion, publishedAt, notes } = value as UpdateInfo;
  const checked: UpdateInfo['assets'] = {};
  const checkedServer: NonNullable<UpdateInfo['serverAssets']> = {};
  for (const [i, key] of names.entries()) {
    const { url, sha256, size, build, bundleId, executable } = (i < split ? app : server)![key] as UpdateAsset;
    const asset = { url, sha256, size, build, ...(bundleId !== undefined ? { bundleId } : {}), ...(executable !== undefined ? { executable } : {}) };
    if (i < split) checked[key as UpdatePlatform | LinkAssetKey] = asset;
    else checkedServer[key as ServerAssetKey] = asset;
  }
  const validChanges = result.changes && {
    version, items: (items as ReleaseNoteItem[]).map(({ kind, ko, en }) => ({ kind, ko, en })),
  };
  return { format: 1, channel, release, version, storeVersion, publishedAt, notes,
    ...(validChanges ? { changes: validChanges } : {}), assets: checked, ...(server ? { serverAssets: checkedServer } : {}) };
}

/** Parse the inner JSON only after successful signature verification. */
function envelope(text: string, keys: Readonly<Record<string, string>>) {
  let outer: unknown;
  try { outer = JSON.parse(text); } catch { throw new Error(t('desktopSystem.update.feedUnreadable')); }
  const fields = isObject(outer) ? outer : {};
  const id = typeof fields.keyId === 'string' ? fields.keyId : undefined;
  const encoded = id !== undefined && Object.prototype.hasOwnProperty.call(keys, id) ? keys[id] : undefined;
  const format = typeof fields.format === 'number' ? fields.format : -1;
  const payload = typeof fields.payload === 'string';
  const signature = typeof fields.signature === 'string';
  const status = requireAssets().feedEnvelope(format, id !== undefined, payload, signature, !!encoded);
  if (status === 1) throw new Error(t('desktopSystem.update.feedOuter'));
  if (status === 2 || !encoded) throw new Error(t('desktopSystem.update.feedKeyUnknown'));
  const feed = outer as SignedFeed;
  return { feed, der: Buffer.from(encoded, 'base64'), signature: Buffer.from(feed.signature, 'base64') };
}

function authenticate({ feed }: ReturnType<typeof envelope>, good: boolean | undefined): UpdateInfo {
  if (!good) throw new Error(t('desktopSystem.update.feedSignature'));
  let payload: unknown;
  try { payload = JSON.parse(feed.payload); } catch { throw new Error(t('desktopSystem.update.feedPayload')); }
  return checkInfo(payload);
}

export function parseSignedFeed(text: string, keys: Readonly<Record<string, string>> = UPDATE_PUBLIC_KEYS): UpdateInfo {
  const value = envelope(text, keys);
  const api = requireAssets();
  let good: boolean;
  try {
    good = api.signedBy(value.der, Buffer.from(value.feed.payload, 'utf8'), value.signature);
  } catch {
    // Treat invalid keys or signatures as standard signature verification failures.
    good = false;
  }
  return authenticate(value, good);
}

export async function readSignedFeed(url: string, signal: AbortSignal): Promise<UpdateInfo> {
  const value = envelope(await fetchFeed(url, signal), UPDATE_PUBLIC_KEYS);
  const good = value.signature.length === 64 && await withVerifier('', signal, (reader, stop) =>
    reader.verifySignature(stop, value.der, value.feed.payload, value.signature));
  signal.throwIfAborted();
  return authenticate(value, good);
}

function keyFor<K extends string>(platform: NodeJS.Platform, arch: string, keys: readonly K[], prefix = '', suffix = ''): K | null {
  const index = requireAssets().platformKey(platform, arch, prefix, suffix, keys);
  return keys[index] ?? null;
}

export function platformKey(platform: NodeJS.Platform, arch: string, suffix: '' | '-appimage' = ''): UpdatePlatform | null {
  return keyFor(platform, arch, DESKTOP_ASSET_KEYS, '', suffix);
}

export function linkKey(platform: NodeJS.Platform, arch: string, kind: 'deb' | 'rpm' = 'deb'): LinkAssetKey | null {
  return keyFor(platform, arch, LINK_ASSET_KEYS, '', `-${kind}`);
}

export function serverAssetKey(platform: NodeJS.Platform, arch: string): ServerAssetKey | null {
  return keyFor(platform, arch, SERVER_ASSET_KEYS, 'server-');
}

function newer(info: UpdateInfo, current: number | undefined): boolean {
  if (typeof current !== 'number') return false;
  return requireAssets().newer(info.channel, UPDATE_CHANNEL, info.release, current);
}

export function pickUpdate(info: UpdateInfo, platform: UpdatePlatform | LinkAssetKey, current: AppBuildInfo): UpdateAsset | null {
  return newer(info, current.release) ? info.assets[platform] ?? null : null;
}

export function pickServerUpdate(info: UpdateInfo, key: ServerAssetKey, current: { release?: number }): UpdateAsset | null {
  return newer(info, current.release) ? info.serverAssets?.[key] ?? null : null;
}
