/**
 * Run readiness checks in the host main process only on user request.
 * Read Tailscale status and Serve configuration to check forwarding from the saved address to the remote door over HTTP on IPv4 127.0.0.1 at the configured port.
 * Send an unauthenticated /lair/hello request to each saved address locally and classify the response shape. A 401 alone does not establish success.
 * Use fixed absolute Tailscale paths and arguments without route changes. Request only saved addresses without credentials, cookies or redirects.
 * Verify TLS names. Limit connection through response completion to 8 seconds and 64KB. The remote door may schedule temporary file cleanup for this request.
 */
import { processes } from '../backend/process-native';
import type { HostRoute } from '../backend/process-native-host-settings';
import type { RemoteCheck, RemoteSettings } from '../remote/shared';
import { connectOverride } from './connect-override';
import { t } from '../shared/i18n/desktop-remote';
import { probe } from '../remote/reach-probe';
import { readTailscaleJson as readJson, tailscaleBinary } from '../remote/tailscale-cli';

type RouteItem = RemoteCheck['route']['items'][number];

function routeItem(address: string, entry: HostRoute, port: number): RouteItem {
  let checked = entry;
  let proxy = '';
  if (checked.reason === 'parse') {
    proxy = JSON.parse(entry.arg) as string;
    let target: URL | undefined;
    try { target = new URL(proxy); } catch { /* An empty protocol signals a parse failure. */ }
    checked = processes().hostSettingsTarget(entry.hostPort, port, target?.protocol ?? '', target?.hostname ?? '',
      target?.port ?? '', target?.pathname ?? '', target?.search ?? '', target?.hash ?? '');
  }
  const { result, reason, arg } = checked;
  const item = (detail: string): RouteItem => ({ address, result, detail });
  switch (reason) {
    case 'notSelf': return item(t('desktopRemote.check.notSelf', { self: arg }));
    case 'notServed': return item(t('desktopRemote.check.notServed', { hostPort: arg }));
    case 'notHttps': return item(t('desktopRemote.check.notHttps', { port: arg }));
    case 'notProxy': return item(t('desktopRemote.check.notProxy'));
    case 'targetUnparsable': return item(t('desktopRemote.check.targetUnparsable', { target: proxy.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') }));
    case 'notHttp': return item(t('desktopRemote.check.notHttp', { protocol: arg }));
    case 'localhost': return item(t('desktopRemote.check.localhost'));
    case 'ipv6': return item(t('desktopRemote.check.ipv6'));
    case 'otherHost': return item(t('desktopRemote.check.otherHost', { host: arg }));
    case 'noTargetPort': return item(t('desktopRemote.check.noTargetPort'));
    case 'wrongPort': return item(t('desktopRemote.check.wrongPort', { target: arg, port }));
    case 'hasPath': return item(t('desktopRemote.check.hasPath', { path: arg }));
    case 'match': return item(`${arg} → 127.0.0.1:${port}`);
  }
}

async function routeCheck(settings: RemoteSettings): Promise<RemoteCheck['route']> {
  const urls = settings.addresses.map(address => { try { return new URL(address); } catch { return undefined; } });
  const hosts = urls.map(url => url?.hostname.toLowerCase() ?? '');
  const { indices, reason } = processes().hostSettingsTargets(settings.tailscale.enabled, hosts);
  if (reason) return { result: 'none', detail: t(`desktopRemote.check.${reason}`), items: [] };
  const targets = indices.map(index => settings.addresses[index]);
  const unknown = (detail: string): RemoteCheck['route'] => ({ result: 'unknown', detail, items: targets.map(address => ({ address, result: 'unknown', detail })) });
  if (!tailscaleBinary()) return unknown(t('desktopRemote.check.noTailscale'));
  let self = '';
  try {
    const status = await readJson(['status', '--self', '--json']) as { Self?: { DNSName?: unknown } };
    self = String(status.Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
  } catch (error) { return unknown(t('desktopRemote.check.statusFailed', { reason: error instanceof Error ? error.message : String(error) })); }
  if (!self) return unknown(t('desktopRemote.check.noSelfName'));
  let serve: Record<string, unknown>;
  try { serve = await readJson(['serve', 'status', '--json']); }
  catch (error) { return unknown(t('desktopRemote.check.serveFailed', { reason: error instanceof Error ? error.message : String(error) })); }
  const routes = processes().hostSettingsRoutes(JSON.stringify(serve), self, indices.map(i => hosts[i]), indices.map(i => urls[i]!.port));
  const items = targets.map((address, i) => routeItem(address, routes.items[i], settings.tailscale.port));
  const summary = processes().hostSettingsSummary(true, items.map(item => item.result));
  const first = items[summary.index];
  const detail = summary.reason === 'someMatch' ? t('desktopRemote.check.someMatch', { total: items.length, matched: summary.hits }) : first.detail;
  return { result: first.result, detail, items };
}

async function reachCheck(settings: RemoteSettings): Promise<RemoteCheck['reach']> {
  const addresses = settings.addresses.slice(0, 8);
  const items = await Promise.all(addresses.map(address => probe(address, connectOverride)));
  const { reason, index, hits } = processes().hostSettingsSummary(false, items.map(item => item.result));
  if (reason === 'noAddress') return { result: 'none', detail: t('desktopRemote.check.noAddress'), items };
  const first = items[index];
  if (reason === 'someLair') return { result: first.result, detail: t('desktopRemote.check.someLair', { total: items.length, hits }), items };
  return { result: first.result, detail: first.detail, ...(first.detailI18n ? { detailI18n: first.detailI18n } : {}), items };
}

/** Run one readiness check and include the settings captured at start. */
export async function runRemoteCheck(settings: RemoteSettings): Promise<RemoteCheck> {
  const basis = { addresses: [...settings.addresses], tailscale: { enabled: settings.tailscale.enabled, port: settings.tailscale.port },
    cloudflare: { enabled: settings.cloudflare.enabled, port: settings.cloudflare.port } };
  const [route, reach] = await Promise.all([routeCheck(settings), reachCheck(settings)]);
  return { at: new Date().toISOString(), basis, route, reach };
}
