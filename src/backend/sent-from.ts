// One rule for "the same sender", shared with queue batch selection (store_queue_flow.pruv wf_sender).
import type { SentFrom } from '../shared/contracts';
import { storeNative } from './store-native';

export function senderRow(sender: SentFrom | undefined) {
  const remote = sender?.via === 'remote' ? sender : undefined;
  const ai = sender?.via === 'ai' ? sender : undefined;
  return {
    via: sender?.via ?? '', scheduled: sender?.via === 'local' && !!sender.scheduled,
    device: remote?.deviceId ?? '', ai: !!remote?.ai, title: JSON.stringify(remote?.ai?.sessionTitle) ?? '',
    session: ai?.sessionId ?? '', turn: ai?.turnId ?? '', chain: ai?.chainId ?? '', position: ai?.chainCount ?? 0,
  };
}

/** Two unknown origins match. A single unknown prevents merging or injecting messages. */
export function sameSentFrom(a: SentFrom | undefined, b: SentFrom | undefined): boolean {
  return storeNative<{ wfSender(a: ReturnType<typeof senderRow>, b: ReturnType<typeof senderRow>): boolean }>().wfSender(senderRow(a), senderRow(b));
}
