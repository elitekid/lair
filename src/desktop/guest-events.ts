// Forward host events only to windows viewing that host. Create one dispatcher per connection.
import type { AttentionEvent } from '../shared/contracts';
import { CHROME_EVENT_CHANNELS } from '../shared/browser-chrome';
import { REMOTE_LIBRARY_EVENT_CHANNELS } from '../shared/ipc-channels';

const FORWARD_TO_WINDOW = new Set(['lair:changed', 'lair:error', 'lair:draft-changed', 'lair:notes-changed', 'lair:boards-changed', 'lair:file-changed', 'lair:workspace-changed']);

const REMOTE_LIBRARY_EVENTS: ReadonlySet<string> = new Set(REMOTE_LIBRARY_EVENT_CHANNELS);
/** Forward host Chrome tab view events remotely to distinguish them from identically named local events. */
const CHROME_EVENTS: ReadonlySet<string> = new Set(Object.values(CHROME_EVENT_CHANNELS));

export interface GuestEventDependencies {
  attention(event: AttentionEvent): void;
  attentionCount(count: number): void;
  speechChanged(): void;
  /** Synchronize permissions with the latest connection state and redraw the menu. */
  permissionChanged(): void;
  /** Send renderer channel events to windows viewing this host. Skip delivery if none exist. */
  toTarget(channel: string, args: unknown[]): void;
  /** Execute host AI commands (lair:app-command) in a window viewing this host and reply to the host. */
  appCommand(call: unknown): void;
  /** On remote:theme-changed resend the host theme list to windows viewing it. */
  themeChanged(): void;
}

export function createGuestEventHandler(deps: GuestEventDependencies): (channel: string, args: unknown[]) => void {
  return (channel, args) => {
    if (channel === 'lair:attention') { deps.attention(args[0] as AttentionEvent); return; }
    if (channel === 'remote:attention-count') { deps.attentionCount(Number(args[0]) || 0); return; }
    if (channel === 'remote:speech-status') { deps.speechChanged(); return; }
    if (channel === 'lair:app-command') { deps.appCommand(args[0]); return; }
    if (channel === 'remote:theme-changed') { deps.themeChanged(); return; }
    // Forward only greetings, permission changes and device list changes to the renderer. Exclude security log events.
    if (channel === 'remote:hello' || channel === 'remote:permission' || channel === 'remote:devices-changed' || channel === 'remote:restarting') {
      // Resync with the connection's latest state because permission changes can arrive separately before status events.
      if (channel === 'remote:permission') deps.permissionChanged();
      deps.toTarget('lair:remote-event', [channel, args[0]]);
      return;
    }
    // Forward host library changes as remote events (channel and value) to avoid collisions with local browser channels.
    if (REMOTE_LIBRARY_EVENTS.has(channel) || CHROME_EVENTS.has(channel)) { deps.toTarget('lair:remote-event', [channel, args[0]]); return; }
    if (FORWARD_TO_WINDOW.has(channel)) deps.toTarget(channel, args);
  };
}
