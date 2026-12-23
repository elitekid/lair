/**
 * Development routing override: LAIR_REMOTE_CONNECT_TO="host:port=127.0.0.1:port[,host:port=127.0.0.1:port…]". When userspace tailscaled or similar setups
 * prevent direct tailnet access, route the connection through a relay. Preserve the original TLS name check and Host header.
 * Comma-separated rules support testing multiple hosts. Guest connections and host address checks share them.
 */
export function connectOverride(url: URL): { host: string; port: number } | null {
  const rules = process.env.LAIR_REMOTE_CONNECT_TO;
  if (!rules) return null;
  const port = url.port || '443';
  for (const rule of rules.split(',')) {
    const [from, to] = rule.trim().split('=');
    if (from !== `${url.hostname}:${port}` || !to) continue;
    const [host, target] = to.split(':');
    return { host, port: Number(target) };
  }
  return null;
}
