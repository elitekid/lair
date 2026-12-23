import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import type { HostPickPurpose, Snapshot } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { PICK_PURPOSES } from '../host/remote-channels/files';
import { wireRefusal as doorRefusal, type RemoteChannel } from '../host/remote-channels/common';
import { browseHostFolder } from './host-folder-browser';

export interface RemoteBrowseDeps {
  /** Backend call. Read a snapshot for the current workspace when browsing new conversation folders. */
  callBackend(request: unknown): Promise<unknown>;
}

/** Before remote selection require the new conversation folder to be the local app workspace or a descendant. */
export function createBeforePick(deps: RemoteBrowseDeps): (real: string, purpose: string) => Promise<void> {
  return async (real, purpose) => {
    if (purpose !== 'new-chat') return;
    const workspace = (await deps.callBackend({ kind: 'snapshot' }) as Snapshot).workspace.path;
    const root = workspace ? realpathSync(workspace) : null;
    if (!root || (real !== root && !real.startsWith(root + sep))) throw doorRefusal('rejected', wire('wireRemote.refuse.newChatOutsideWorkspace'), '새 대화 폴더는 연결한 컴퓨터의 앱 작업 폴더 안에서 골라 줘.');
  };
}

/** Host folder browsing (remote:browse) shows only directories and accepts requests with matching purposes. */
export function createRemoteBrowseChannel(deps: RemoteBrowseDeps): Record<'remote:browse', RemoteChannel> {
  return {
    'remote:browse': { run: async (_origin, [value]) => {
      const { path, purpose, hidden } = (value ?? {}) as { path?: unknown; purpose?: unknown; hidden?: unknown };
      if (!PICK_PURPOSES.includes(purpose as HostPickPurpose)) throw doorRefusal('invalid-args', wire('wireRemote.refuse.browsePurposeCheck'), '둘러볼 목적을 확인해 줘.');
      const state = purpose === 'new-chat' ? await deps.callBackend({ kind: 'snapshot' }) as Snapshot : null;
      return await browseHostFolder(path, purpose as HostPickPurpose, state?.workspace.path ?? null, hidden === true);
    } },
  };
}
