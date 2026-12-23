// Localize remote gateway status text.
import type { RemoteStatus } from '../remote/shared.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { wireLocal } from '../shared/i18n/wire.js';

export function remoteBlockedText(status: RemoteStatus): string {
  return status.blocked ? wireLocal(status.blocked.detailI18n, status.blocked.detail) : '';
}

export function remoteProblemText(status: RemoteStatus): string | null {
  return status.blocked ? remoteBlockedText(status) : status.problem;
}

export function remoteListenText(status: RemoteStatus, tunnel: 'tailscale' | 'cloudflare'): string | null {
  const raw = status.listening[tunnel];
  return raw ? wireLocal(status.listeningI18n?.[tunnel], raw) : null;
}

// Report enabled tunnels that failed to open ports using only field nullness. Restrict to tunnels when supplied.
export function remoteListenFailures(status: RemoteStatus, tunnels: readonly ('tailscale' | 'cloudflare')[] = ['tailscale', 'cloudflare']): string[] {
  if (status.state !== 'on') return [];
  const out: string[] = [];
  for (const tunnel of ['tailscale', 'cloudflare'] as const) {
    if (!tunnels.includes(tunnel)) continue;
    if (!status.settings[tunnel].enabled || status.listening[tunnel] === null) continue;
    const text = remoteListenText(status, tunnel);
    if (text !== null) out.push(text);
  }
  return out;
}

export function remoteEnableNotice(status: RemoteStatus): string | null {
  const failures = remoteListenFailures(status);
  if (failures.length === 0) return null;
  return `${panesText('panes.remote.listenFailedTitle')} · ${failures.join(' · ')}`;
}
