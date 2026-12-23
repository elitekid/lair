import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { IpcRegister } from '../ipc-register';
import type { createTransferCoordinator } from './coordinator';
import type { TransferFlowStart, TransferFlowApply, TransferFlowRetarget } from '../../shared/requests/transfer';

export function registerTransferIpc(deps: {
  handle: IpcRegister['handle'];
  transfer: ReturnType<typeof createTransferCoordinator>;
  senderTarget(event: IpcMainInvokeEvent): string | null;
}): () => void {
  const owners = new Map<WebContents, () => void>();
  /** Map flow owner keys to originating windows. Send progress only to that window and remove the mapping on close. */
  const windows = new Map<string, WebContents>();
  const owner = (event: IpcMainInvokeEvent): string => {
    const contents = event.sender;
    const key = `window:${contents.id}`;
    if (!owners.has(contents)) {
      const closed = () => { owners.delete(contents); windows.delete(key); void deps.transfer.cancelOwner(key); };
      contents.once('destroyed', closed);
      owners.set(contents, closed);
    }
    windows.set(key, contents);
    return key;
  };
  const stopProgress = deps.transfer.onProgress((key, progress) => {
    const contents = windows.get(key);
    if (contents && !contents.isDestroyed()) contents.send('lair:transfer-progress', progress);
  });
  const stops = [
    deps.handle('lair:transfer-peers', () => deps.transfer.peers()),
    deps.handle('lair:transfer-start', (event, input: TransferFlowStart) => deps.transfer.start(owner(event), input, deps.senderTarget(event) ?? undefined)),
    deps.handle('lair:transfer-retarget', (event, input: TransferFlowRetarget) => deps.transfer.retarget(owner(event), input)),
    deps.handle('lair:transfer-apply', (event, input: TransferFlowApply) => deps.transfer.apply(owner(event), input)),
    deps.handle('lair:transfer-cancel', (event, input: { flowId: string }) => deps.transfer.cancel(owner(event), input?.flowId)),
    deps.handle('lair:transfer-undo', (event, input: { flowId: string; undoId: string }) => deps.transfer.undo(owner(event), input)),
  ];
  return () => {
    stopProgress();
    for (const stop of stops) stop();
    for (const [contents, closed] of owners) contents.removeListener('destroyed', closed);
    owners.clear();
    windows.clear();
    void deps.transfer.dispose();
  };
}
