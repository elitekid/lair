// List and unload models on local servers (currently Ollama). Both operations share request in local-providers.ts.
import { LOCAL_PORT_PRODUCTS } from '../../shared/local-model-ports';
import type { LocalProviderSetting } from '../../shared/contracts';
import type { SystemResourcesRequest } from '../../shared/requests/system-resources';
import { processes } from '../process-native';
import { listOllamaLoaded, unloadOllamaModel, type OllamaLoadedModel } from '../local-providers';

const DEFAULT_PORT = LOCAL_PORT_PRODUCTS.find(([, product]) => product === 'ollama')?.[0] ?? 11434;
/** Default Ollama address when OLLAMA_HOST is absent or nonlocal. Match the default port in local-model-ports. */
const OLLAMA_DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

// Pass only standard URL parser output. Select and validate environment candidates across the server list.
function urlParts(address: string): string {
  const url = URL.parse(address);
  if (!url) return '\t\t\t\t\t';
  return `${url.protocol}\t${url.hostname}\t${url.port}\t${url.pathname}\t${url.username}${url.password}${url.search}${url.hash}\t`;
}

const defaultParts = urlParts(OLLAMA_DEFAULT_URL);

function servers(host: string | undefined, providers: readonly LocalProviderSetting[] | null, target?: string): string[] {
  const raw = host?.trim() ?? '';
  let parts = target === undefined ? '' : urlParts(target);
  if (raw) parts += urlParts(raw) + urlParts(`http://${raw}`) + urlParts(`http://127.0.0.1${raw}`);
  parts += defaultParts;
  for (const provider of providers ?? []) {
    if (provider.kind === 'ollama') parts += urlParts(provider.baseUrl);
  }
  const result = processes().ollamaServers(raw, parts, String(DEFAULT_PORT), target !== undefined);
  return result ? result.split('\n') : [];
}

let cached: { host?: string; addresses: string[]; urls: string[] } | undefined;

function sameAddresses(providers: readonly LocalProviderSetting[] | null, addresses: string[]): boolean {
  let i = 0;
  if (providers) for (const provider of providers) {
    if (provider.kind === 'ollama' && provider.baseUrl !== addresses[i++]) return false;
  }
  return i === addresses.length;
}

/** Use the default address if the environment address is missing or outside loopback. */
export function ollamaUrl(host: string | undefined = process.env.OLLAMA_HOST): string {
  return servers(host, null)[0];
}

/** Query each loopback address once in order of environment, default and registered Ollama servers. */
export function localOllamaUrls(providers: readonly LocalProviderSetting[] | null = null): string[] {
  const host = process.env.OLLAMA_HOST;
  if (!cached || cached.host !== host || !sameAddresses(providers, cached.addresses)) {
    const addresses: string[] = [];
    if (providers) for (const provider of providers) if (provider.kind === 'ollama') addresses.push(provider.baseUrl);
    cached = { host, addresses, urls: servers(host, providers) };
  }
  return cached.urls.slice();
}

/** Keep model listing timeouts short for responsive status updates. AbortSignal.timeout timers clear automatically. */
const LIST_LIMIT_MS = 1_500;
const UNLOAD_LIMIT_MS = 3_000;

/** Return only loopback HTTP(S) origins including 0.0.0.0. Reject other hosts, paths, credentials or queries with undefined. Default to ollamaUrl(). */
export function localOllamaUrl(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return ollamaUrl();
  return processes().ollamaServers('', urlParts(baseUrl), String(DEFAULT_PORT), false) || undefined;
}

/** Loaded model and reporting server address. */
export interface LoadedLocalModel extends OllamaLoadedModel { baseUrl: string }

/** Models loaded at one address. Return an empty list for offline or slow servers. */
async function loadedAt(baseUrl: string): Promise<LoadedLocalModel[]> {
  try { return (await listOllamaLoaded(baseUrl, AbortSignal.timeout(LIST_LIMIT_MS))).map(model => ({ ...model, baseUrl })); } catch { return []; }
}

/** Query local addresses in parallel and deduplicate loaded models by address and name. Preserve identical names on different servers. */
export async function loadedOllamaModels(providers: readonly LocalProviderSetting[] | null): Promise<LoadedLocalModel[]> {
  const lists = await Promise.all(localOllamaUrls(providers).map(loadedAt));
  const models = lists.flat();
  return modelIndices(models).map(i => models[i]);
}

function modelIndices(models: LoadedLocalModel[], request?: string): number[] {
  return processes().resourceModels(models.map(item => item.baseUrl), models.map(item => JSON.stringify(item.name)),
    request !== undefined, JSON.stringify(request ?? ''));
}

/**
 * Unload one model. Return ok false for non-loopback addresses, addresses outside localOllamaUrls, absent models or server failures.
 * Unload only on the requested server, preserving same-name models elsewhere.
 */
export async function unloadLocalModel(request: Extract<SystemResourcesRequest, { kind: 'local-model-unload' }>, providers: readonly LocalProviderSetting[] | null): Promise<{ ok: boolean }> {
  const target = servers(process.env.OLLAMA_HOST, providers, request.baseUrl)[0];
  if (target === undefined) return { ok: false };
  if (!modelIndices(await loadedAt(target), request.model).length) return { ok: false };
  try {
    await unloadOllamaModel(target, request.model, AbortSignal.timeout(UNLOAD_LIMIT_MS));
    return { ok: true };
  } catch { return { ok: false }; }
}
