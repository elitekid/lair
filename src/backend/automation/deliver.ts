// TaskActionSettings.deliver sends one message per event to the configured conversation.
// Deduplicate via deliver:<task>:<event key or id> and a deterministic request ID. Backend send accepts matching IDs and text (judgeSendBeforeRun in run-record.ts).
import type { RequestSource } from '../../shared/request-source';
import { requestTitle } from '../request-source';
import type { TaskDeliver, TaskEvent } from '../../shared/task-actions';
import type { ActionStore } from './action-types';

/** Message limit below the 50,000-character send limit. */
const DELIVER_TEXT_MAX = 40_000;

/** Build deterministic text for the receiving AI using only event data. Omit times and attempt counts so duplicate IDs match. */
export function deliveryText(event: TaskEvent, prefix: string | undefined): string {
  const data = event.data;
  // Periodic events without data include only task and event IDs.
  const lines = [`[lair task event: ${data?.kind ?? 'tick'}]`];
  if (!data) lines.push(`task: ${event.scheduleId}`, `event: ${event.id}`);
  else switch (data.kind) {
    case 'delegation': lines.push(`delegation: ${data.delegationId} (${data.state})`, ...(data.title ? [`title: ${data.title}`] : []), '', data.excerpt); break;
    case 'task': lines.push(`task: ${data.scheduleId}`, `event: ${data.eventId}`, `result: ${data.result}`); break;
    case 'webhook': lines.push(...(data.contentType ? [`content-type: ${data.contentType}`] : []), '', data.body); break;
    case 'connector': lines.push(`id: ${data.id}`, '', JSON.stringify(data.data) ?? 'null'); break;
  }
  const head = prefix?.trim() ? prefix.trim() + '\n\n' : '';
  return (head + lines.join('\n')).slice(0, DELIVER_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

export interface DeliverDeps {
  actions: Pick<ActionStore, 'beginDelivery' | 'finishDelivery'>;
  /** The delivery writes its own effect row. A failure there is logged, never thrown. */
  effectFailed(): void;
  /** Local backend send accepts a previous submission with matching ID and text. */
  send(sessionId: string, requestId: string, text: string, source: RequestSource): Promise<void>;
}

/** Return true for current or prior delivery or acceptance. Release failed keys to retry with the same ID. */
export function createDeliver(deps: DeliverDeps) {
  return async (scheduleId: string, deliver: TaskDeliver, event: TaskEvent): Promise<boolean> => {
    const delivery = deps.actions.beginDelivery(scheduleId, deliver.sessionId, event);
    if (!delivery) return true;
    const { requestId, claimKey, effectId } = delivery;
    if (delivery.effectFailed) deps.effectFailed();
    let sent = false;
    try {
      await deps.send(deliver.sessionId, requestId, deliveryText(event, deliver.prefix), {
        kind: 'schedule', id: scheduleId, title: requestTitle(event.note || deliver.prefix || ''),
      });
      sent = true;
    } catch { /* Release the key so a retry can send the same request id. */ }
    const result = deps.actions.finishDelivery(claimKey, effectId, sent);
    if (result.effectFailed) deps.effectFailed();
    if (result.claimError) throw result.claimError;
    return sent;
  };
}
