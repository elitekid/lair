// Data-only action table for remote:host-admin, which exposes selected host settings to the connection window.
// Limit access to these actions to avoid exposing all of remote.host. Read-only connections can use view. change requires full access.
export const HOST_ADMIN_ACTIONS = {
  status: 'view',
  'host-options': 'change',
  // Use the settings handlers for revoking all devices, registration codes, Tailscale access and installing the lair command.
  'revoke-all': 'change',
  'pairing-code': 'change',
  'tailscale-serve-state': 'view',
  'tailscale-serve': 'change',
  'cli-status': 'view',
  'cli-install': 'change',
  'cli-uninstall': 'change',
} as const;

export type HostAdminKind = keyof typeof HOST_ADMIN_ACTIONS;
