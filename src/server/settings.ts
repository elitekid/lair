import { processes } from '../backend/process-native.js';
import { effectiveWebOrigins, type RemoteSettings } from '../remote/shared.js';

export function serverAdmin<T>(action: string, directory: string, input: unknown = {}): T {
  const reply = JSON.parse(processes().serverAdmin(action, directory, JSON.stringify(input))) as { value: T } | { error: string };
  if ('error' in reply) throw new Error(reply.error);
  return reply.value;
}

/**
 * The native checks do not parse URLs. effectiveWebOrigins does and throws on an address the gateway cannot use.
 * The server resolves web origins in packaged mode.
 */
function usable(settings: RemoteSettings): RemoteSettings {
  effectiveWebOrigins(settings, true);
  return settings;
}

export function peekRemoteSettings(directory: string, hostId: string, hostName: string): RemoteSettings {
  return usable(serverAdmin('peek', directory, { hostId, hostName }));
}

/** Only call while holding the data lock. Loading may publish assigned origin IDs. */
export function loadRemoteSettings(directory: string, hostId: string, hostName: string): RemoteSettings {
  // Refuse an unusable address before loading can rewrite the file. Other failures come from the load itself.
  try { peekRemoteSettings(directory, hostId, hostName); }
  catch (error) { if (error instanceof TypeError) throw error; }
  return serverAdmin('load', directory, { hostId, hostName });
}

export function saveRemoteSettings(directory: string, settings: RemoteSettings, dropBindings: string[] = []): void {
  // Removing a binding can expose an unusable address, so check what will be written.
  const bindings = settings.web?.bindings?.filter(item => !dropBindings.includes(item.channelOrigin));
  usable({ ...settings, web: { ...settings.web, bindings } });
  const saved = serverAdmin<RemoteSettings>('save', directory, { settings, dropBindings });
  if (saved.web) settings.web = saved.web;
  else delete settings.web;
}
