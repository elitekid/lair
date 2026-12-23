// Offer remote addresses only for enabled transports with listening ports.
import { resolveWebBindings, sshHttpMode, tunnelOfAddress, type RemoteSettings, type Tunnel } from './shared.js';

const LOCAL_ORIGIN = /^https?:\/\/(?:127\.|localhost|\[::1\])/i;

// A non-null listen status means the transport failed to open its port.
export function listenFailed(listening: Record<Tunnel, unknown>): Record<Tunnel, boolean> {
  return { tailscale: listening.tailscale !== null, cloudflare: listening.cloudflare !== null };
}

// An enabled transport is usable unless its port failed.
export function usable(settings: Pick<RemoteSettings, 'tailscale' | 'cloudflare'>, failed: Record<Tunnel, boolean>, tunnel: Tunnel): boolean {
  return settings[tunnel].enabled && !failed[tunnel];
}

// Filter current host webOrigins by enabled, listening transport. Put local addresses (127., localhost, [::1]) last. The host accounts for the app edition.
export function reachableWebOrigins(settings: Pick<RemoteSettings, 'addresses' | 'tailscale' | 'cloudflare' | 'web'>, failed: Record<Tunnel, boolean>, webOrigins: readonly string[], packaged = false): string[] {
  const resolved = resolveWebBindings(settings.web?.bindings, settings.addresses, settings.tailscale.port, settings.cloudflare.port, packaged, sshHttpMode(settings));
  if (!resolved.ok) return [];
  const origins: string[] = [];
  for (const binding of resolved.bindings) {
    if (!usable(settings, failed, binding.tunnel)) continue;
    if (!webOrigins.includes(binding.channelOrigin)) continue;
    if (!origins.includes(binding.channelOrigin)) origins.push(binding.channelOrigin);
  }
  return [...origins.filter(item => !LOCAL_ORIGIN.test(item)), ...origins.filter(item => LOCAL_ORIGIN.test(item))];
}

// Identify the current web origin's transport to report only its failure reason.
export function webOriginTunnels(settings: Pick<RemoteSettings, 'addresses' | 'tailscale' | 'cloudflare' | 'web'>, webOrigins: readonly string[], packaged = false): Tunnel[] {
  const resolved = resolveWebBindings(settings.web?.bindings, settings.addresses, settings.tailscale.port, settings.cloudflare.port, packaged, sshHttpMode(settings));
  if (!resolved.ok) return [];
  return [...new Set(resolved.bindings.filter(binding => webOrigins.includes(binding.channelOrigin)).map(binding => binding.tunnel))];
}

// Transport associated with a saved address.
export function addressTunnels(settings: Pick<RemoteSettings, 'addresses'>): Tunnel[] {
  return [...new Set(settings.addresses.map(tunnelOfAddress).filter((tunnel): tunnel is Tunnel => tunnel !== null))];
}

// Preserve saved order for device links and pairing codes, keeping only enabled transports with listening ports.
export function reachableAddresses(settings: Pick<RemoteSettings, 'addresses' | 'tailscale' | 'cloudflare'>, failed: Record<Tunnel, boolean>): string[] {
  const ssh = sshHttpMode(settings);
  return settings.addresses.filter(address => {
    const tunnel = tunnelOfAddress(address);
    if (ssh && tunnel === 'cloudflare') return false;
    return tunnel !== null && usable(settings, failed, tunnel);
  });
}
