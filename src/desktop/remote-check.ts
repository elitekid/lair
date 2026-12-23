/**
 * Run readiness checks in the host main process only on user request.
 * Read Tailscale status and Serve configuration to check forwarding from the saved address to the remote door over HTTP on IPv4 127.0.0.1 at the configured port.
 * Send an unauthenticated /lair/hello request to each saved address locally and classify the response shape. A 401 alone does not establish success.
 * Use fixed absolute Tailscale paths and arguments without route changes. Request only saved addresses without credentials, cookies or redirects.
 * Verify TLS names. Limit connection through response completion to 8 seconds and 64KB. The remote door may schedule temporary file cleanup for this request.
 */
import type { ReachResult, RemoteCheck, RemoteSettings, RouteResult } from '../remote/shared';
import { connectOverride } from './connect-override';
import { t } from '../shared/i18n/desktop-remote';
import { probe } from '../remote/reach-probe';
import { readTailscaleJson as readJson, tailscaleBinary } from '../remote/tailscale-cli';

type RouteItem = RemoteCheck['route']['items'][number];
type ServeConfig = { TCP?: Record<string, { HTTPS?: boolean }>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown }> }>; Foreground?: Record<string, ServeConfig> };

/** Check forwarding from one saved Tailscale address to the remote door. */
function routeItem(address: string, self: string, serve: ServeConfig, port: number): RouteItem {
  const item = (result: RouteResult, detail: string): RouteItem => ({ address, result, detail });
  const url = new URL(address);
  const name = url.hostname.toLowerCase();
  const servePort = url.port || '443';
  const hostPort = `${name}:${servePort}`;
  if (name !== self) return item('mismatch', t('desktopRemote.check.notSelf', { self }));
  const configs = [serve, ...Object.values(serve.Foreground ?? {})];
  const web = configs.map(config => config?.Web?.[hostPort]).find(Boolean);
  if (!web) return item('mismatch', t('desktopRemote.check.notServed', { hostPort }));
  if (!configs.some(config => config?.TCP?.[servePort]?.HTTPS === true)) return item('mismatch', t('desktopRemote.check.notHttps', { port: servePort }));
  const proxy = web.Handlers?.['/']?.Proxy;
  if (typeof proxy !== 'string') return item('unknown', t('desktopRemote.check.notProxy'));
  let target: URL;
  try { target = new URL(proxy); } catch { return item('unknown', t('desktopRemote.check.targetUnparsable', { target: proxy.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') })); }
  // Match only the remote door's IPv4 HTTP listener on 127.0.0.1.
  if (target.protocol !== 'http:') return item('mismatch', t('desktopRemote.check.notHttp', { protocol: target.protocol.replace(/:$/, '') }));
  if (target.hostname === 'localhost') return item('unknown', t('desktopRemote.check.localhost'));
  if (target.hostname === '[::1]' || target.hostname === '::1') return item('mismatch', t('desktopRemote.check.ipv6'));
  if (target.hostname !== '127.0.0.1') return item('mismatch', t('desktopRemote.check.otherHost', { host: target.hostname }));
  if (!target.port) return item('mismatch', t('desktopRemote.check.noTargetPort'));
  if (Number(target.port) !== port) return item('mismatch', t('desktopRemote.check.wrongPort', { target: target.port, port }));
  if ((target.pathname !== '/' && target.pathname !== '') || target.search || target.hash) return item('mismatch', t('desktopRemote.check.hasPath', { path: target.pathname }));
  return item('match', `${hostPort} → 127.0.0.1:${port}`);
}

async function routeCheck(settings: RemoteSettings): Promise<RemoteCheck['route']> {
  if (!settings.tailscale.enabled) return { result: 'none', detail: t('desktopRemote.check.tunnelOff'), items: [] };
  const targets = settings.addresses.filter(address => { try { return new URL(address).hostname.toLowerCase().endsWith('.ts.net'); } catch { return false; } });
  if (!targets.length) return { result: 'none', detail: t('desktopRemote.check.noTailscaleAddress'), items: [] };
  const unknown = (detail: string): RemoteCheck['route'] => ({ result: 'unknown', detail, items: targets.map(address => ({ address, result: 'unknown', detail })) });
  const file = tailscaleBinary();
  if (!file) return unknown(t('desktopRemote.check.noTailscale'));
  let self = '';
  try {
    const status = await readJson(file, ['status', '--self', '--json']) as { Self?: { DNSName?: unknown } };
    self = String(status.Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
  } catch (error) { return unknown(t('desktopRemote.check.statusFailed', { reason: error instanceof Error ? error.message : String(error) })); }
  if (!self) return unknown(t('desktopRemote.check.noSelfName'));
  let serve: ServeConfig;
  try { serve = await readJson(file, ['serve', 'status', '--json']) as ServeConfig; }
  catch (error) { return unknown(t('desktopRemote.check.serveFailed', { reason: error instanceof Error ? error.message : String(error) })); }
  const items = targets.map(address => routeItem(address, self, serve, settings.tailscale.port));
  const matched = items.filter(item => item.result === 'match');
  if (matched.length) return { result: 'match', detail: items.length > 1 ? t('desktopRemote.check.someMatch', { total: items.length, matched: matched.length }) : matched[0].detail, items };
  const first = items.find(item => item.result === 'mismatch') ?? items[0];
  return { result: first.result, detail: first.detail, items };
}

async function reachCheck(settings: RemoteSettings): Promise<RemoteCheck['reach']> {
  const addresses = settings.addresses.slice(0, 8);
  if (!addresses.length) return { result: 'none', detail: t('desktopRemote.check.noAddress'), items: [] };
  const items = await Promise.all(addresses.map(address => probe(address, connectOverride)));
  const order: ReachResult[] = ['lair', 'guarded', 'other', 'none'];
  const best = order.find(result => items.some(item => item.result === result)) ?? 'none';
  const hits = items.filter(item => item.result === best);
  if (best === 'lair' && items.length > 1) return { result: best, detail: t('desktopRemote.check.someLair', { total: items.length, hits: hits.length }), items };
  return { result: best, detail: hits[0].detail, ...(hits[0].detailI18n ? { detailI18n: hits[0].detailI18n } : {}), items };
}

/** Run one readiness check and include the settings captured at start. */
export async function runRemoteCheck(settings: RemoteSettings): Promise<RemoteCheck> {
  const basis = { addresses: [...settings.addresses], tailscale: { enabled: settings.tailscale.enabled, port: settings.tailscale.port },
    cloudflare: { enabled: settings.cloudflare.enabled, port: settings.cloudflare.port } };
  const [route, reach] = await Promise.all([routeCheck(settings), reachCheck(settings)]);
  return { at: new Date().toISOString(), basis, route, reach };
}
