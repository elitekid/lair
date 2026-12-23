// Helpers for consistent account, MCP and skill management in remote and local windows.
// Share access checks, secret storage (remote secret-store requests or local IPC) and browser links. Never render secret values.
import { GUEST_FEATURE_REMOTE_TEMP } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { inputOpen } from './view-only.js';
import { escapeHtml, node } from './util.js';
import { t } from '../shared/i18n/engines.js';

type SecretStoreRequest =
  | { kind: 'secret-store'; target: 'provider'; accountId: string; value: string }
  | { kind: 'secret-store'; target: 'mcp'; key: string; value: string };
type Status = { available: boolean; reason?: string };

/** Is this a remote window? */
export function remoteWindow(): boolean {
  return window.lair.remote.mode === 'remote';
}

/**
 * Enable remote account, MCP and skill actions only when the host advertises 'remote-accounts' and input is enabled.
 * Always false locally since local actions are already enabled and bypass this check.
 */
export function remoteAccountsOpen(): boolean {
  return window.lair.remote.mode === 'remote' && hostSupports('remote-accounts') && inputOpen();
}

/**
 * Check access to temporary conversations, worktree preparation settings, schedule preflight editing and conversation folder project cleanup.
 * Always allow locally. Remote windows require advertised 'remote-temp' support and enabled input, excluding read-only and older connections.
 */
export function remoteTempOpen(): boolean {
  return window.lair.remote.mode !== 'remote' || (hostSupports(GUEST_FEATURE_REMOTE_TEMP) && inputOpen());
}

async function storeSecret(request: SecretStoreRequest): Promise<void> {
  await window.lair.request(request as unknown as Parameters<typeof window.lair.request>[0]);
}

/** Store a connected account key, requesting host secure storage remotely. Empty values delete the key. */
export async function storeProviderKey(accountId: string, value: string): Promise<void> {
  if (remoteWindow()) { await storeSecret({ kind: 'secret-store', target: 'provider', accountId, value }); return; }
  if (value) await window.lair.providerKey.set(accountId, value);
  else await window.lair.providerKey.clear(accountId);
}

/** Store MCP secrets for server fields and OAuth clients via secret-store when remote. */
export async function storeMcpSecret(key: string, value: string): Promise<void> {
  if (remoteWindow()) { await storeSecret({ kind: 'secret-store', target: 'mcp', key, value }); return; }
  await window.lair.mcpSecret.set(key, value);
}

/** Clear MCP secrets remotely with an empty secret-store value. */
export async function clearMcpSecret(key: string): Promise<void> {
  if (remoteWindow()) { await storeSecret({ kind: 'secret-store', target: 'mcp', key, value: '' }); return; }
  await window.lair.mcpSecret.clear(key);
}

/** Treat MCP secret storage as available when remote actions are enabled since the host handles it. Report any failure on save. */
export async function mcpSecretStatus(): Promise<Status> {
  if (remoteWindow() && remoteAccountsOpen()) return { available: true };
  return await window.lair.mcpSecret.status();
}

/** Return only HTTPS URLs for links. Return null for empty values, HTTP or other schemes. */
export function httpsAddress(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch { return null; }
}

/** Render links only on remote web screens. Remote desktop app windows block new windows and open their own browser directly. */
function webRemote(): boolean {
  return remoteWindow() && window.lair.appInfo?.version === 'web';
}

/** Link to open in this device's browser. Return null outside remote web screens or for non-HTTPS URLs. */
export function browserLink(url: string | undefined, className = 'btn btn-ghost sp-ap-btn'): HTMLAnchorElement | null {
  const href = webRemote() ? httpsAddress(url) : null;
  if (!href) return null;
  const link = node('a', className, t('engines.remote.openHere'));
  link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer';
  return link;
}

/** Render the same link as innerHTML for account rows with the URL escaped. */
export function browserLinkHtml(url: string | undefined, className = 'btn btn-ghost sp-ap-btn'): string {
  const href = webRemote() ? httpsAddress(url) : null;
  if (!href) return '';
  return `<a class="${escapeHtml(className)}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('engines.remote.openHere'))}</a>`;
}
