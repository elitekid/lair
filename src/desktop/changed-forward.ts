import { GLOBAL_CHANGED_PACE_MS, createChangedPacer } from '../remote/changed-pacer';
import type { ChangeScope, ChangeStamp } from '../shared/change-stamp';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { BackendMessage } from './backend-process';
import type { RemoteHost } from './remote-host';

/**
 * Forward runtime 'changed' notifications to windows and remote events.
 * Send conversation-specific updates immediately. For global window updates send the first immediately and the latest every 500 ms thereafter.
 * Monotonic sequence numbers make the latest the highest. The remote runtime already batches remote events.
 */
export interface ChangedForward {
  forward(message: BackendMessage): void;
  /** Cancel batching and discard pending updates on runtime restart or app exit. */
  dispose(): void;
}

export function createChangedForward(deps: {
  /** Send to all window pages bound to 'local'. */
  toLocal: (channel: IpcEventChannel, args: unknown[]) => unknown;
  remoteHost: () => Pick<RemoteHost, 'sendAppEvent'> | undefined;
}): ChangedForward {
  // Batch scoped updates separately from 'all' to avoid overwriting each other.
  const pacer = createChangedPacer<{ stamp: ChangeStamp | undefined; scope: ChangeScope | undefined }>(({ stamp, scope }) => {
    if (scope === 'git') {
      deps.toLocal('lair:git-changed', []);
      deps.remoteHost()?.sendAppEvent('lair:git-changed', []);
    } else {
      deps.toLocal('lair:changed', scope ? [null, stamp, scope] : [null, stamp]);
    }
  }, GLOBAL_CHANGED_PACE_MS);
  return {
    forward(message) {
      if (message.scope === 'git') {
        pacer.push('git', { stamp: undefined, scope: 'git' });
        return;
      }
      const stamp: ChangeStamp | undefined = typeof message.changeEpoch === 'string' && typeof message.changeSeq === 'number'
        ? { changeEpoch: message.changeEpoch, changeSeq: message.changeSeq } : undefined;
      // A conversation ID limits changes to that conversation.
      if (typeof message.sessionId === 'string') deps.toLocal('lair:changed', [message.sessionId, stamp]);
      else if (message.scope === 'list' || message.scope === 'pane-sets' || message.scope === 'schedules') pacer.push(message.scope, { stamp, scope: message.scope });
      else pacer.push('all', { stamp, scope: undefined });
      // Send temporary conversation IDs only to remote connections allowed to view them.
      if (typeof message.sessionId === 'string') deps.remoteHost()?.sendAppEvent('lair:changed', stamp ? [message.sessionId, stamp] : [message.sessionId], undefined, undefined, message.temporary === true ? {} : undefined);
      // Include scope for set lists and local task history. Older clients refresh everything. Keep 'list' unscoped.
      else deps.remoteHost()?.sendAppEvent('lair:changed', message.scope === 'pane-sets' || message.scope === 'schedules' || message.scope === 'settings' ? [null, stamp ?? null, message.scope] : stamp ? [null, stamp] : [null]);
    },
    dispose: () => pacer.dispose(),
  };
}
