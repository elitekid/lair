// Discover running local servers and model names for connection forms and account status rows.
// Read only via fetchProviderModels as for account models. Leave server lifecycle, installation and storage untouched.
import { WireError } from '../../shared/i18n/wire';
import type { AppRequest, EngineId } from '../../shared/contracts';
import type { LocalModelScanResult } from '../../shared/requests/account-credits';
import { LOCAL_LOOPBACK_HOSTS, LOCAL_PORT_PRODUCTS, LOCAL_SCAN_MAX_URLS } from '../../shared/local-model-ports';
import { fetchProviderModels, normalizeLocalUrl, normalizeProviderUrl } from '../provider-accounts';

/** Timeout per address or port. Closed ports reject immediately and active servers should return lists within this interval. */
export const SCAN_TIMEOUT_MS = 3_000;

/** Only connection failures and timeouts indicate a down server. HTTP and JSON failures still indicate reachability. */
const UNREACHABLE_KEYS: readonly string[] = ['wireEngine.provider.fetchConnect', 'wireEngine.provider.fetchTimeout'];
/** True only for unreachable servers. */
export const unreachable = (error: unknown): boolean => error instanceof WireError && UNREACHABLE_KEYS.includes(error.i18n.key);

/** List model names at the server root. Throw on timeout or connection failure. */
export const listModels = (engine: EngineId, baseUrl: string, timeoutMs?: number): Promise<string[]> =>
  fetchProviderModels(engine, { name: 'local', config: { kind: 'local', baseUrl, models: [], needsKey: false } }, timeoutMs);

/** Per-address result with models, down or neither when reachable without a list. */
type Probe = { url: string; models?: string[]; down?: true };
const probeAll = (engine: EngineId, urls: readonly string[]): Promise<Probe[]> =>
  Promise.all(urls.map(url => listModels(engine, url, SCAN_TIMEOUT_MS).then((models): Probe => ({ url, models }), (error): Probe => unreachable(error) ? { url, down: true } : { url })));
const listed = (items: Probe[]): { url: string; models: string[] }[] => items.flatMap(item => item.models ? [{ url: item.url, models: item.models }] : []);

/** Check addresses concurrently and return servers providing lists in input order. */
export async function probeServers(engine: EngineId, urls: readonly string[]): Promise<{ url: string; models: string[] }[]> {
  return listed(await probeAll(engine, urls));
}

/**
 * Without baseUrls return known ports in order, including empty lists. Otherwise normalize via normalizeLocalUrl or normalizeProviderUrl for exact, deduplicate and cap at LOCAL_SCAN_MAX_URLS.
 * Include reachable addresses without lists in failed. Omit invalid addresses and identify products only via LOCAL_PORT_PRODUCTS.
 */
export async function scanLocalModels(request: Extract<AppRequest, { kind: 'local-model-scan' }>): Promise<LocalModelScanResult> {
  const { engine } = request;
  // Identify products only on known local ports because remote ports may serve other products.
  const withProduct = (item: { url: string; models: string[] }) => {
    const url = new URL(item.url);
    const product = LOCAL_LOOPBACK_HOSTS.includes(url.hostname.toLowerCase()) && url.pathname === '/' ? LOCAL_PORT_PRODUCTS.find(([port]) => String(port) === url.port)?.[1] : undefined;
    return { baseUrl: item.url, ...(product ? { product } : {}), models: item.models };
  };
  if (request.baseUrls === undefined) {
    // Require a model list to exclude unrelated programs on known ports such as system services on port 5000.
    return { servers: listed(await probeAll(engine, LOCAL_PORT_PRODUCTS.map(([port]) => `http://localhost:${port}`))).map(withProduct) };
  }
  const urls: string[] = [];
  // For exact saved addresses, validate as for account creation and preserve /v1 so the UI can match stored /path/v1 rows.
  const normalize = request.exact ? normalizeProviderUrl : normalizeLocalUrl;
  for (const raw of request.baseUrls) {
    const parsed = normalize(raw);
    if ('error' in parsed || urls.includes(parsed.url)) continue;
    urls.push(parsed.url);
    if (urls.length >= LOCAL_SCAN_MAX_URLS) break;
  }
  const found = await probeAll(engine, urls);
  const failed = found.filter(item => !item.models && !item.down).map(item => item.url);
  return { servers: listed(found).map(withProduct), ...(failed.length ? { failed } : {}) };
}
