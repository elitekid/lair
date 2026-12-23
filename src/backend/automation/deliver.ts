// TaskActionSettings.deliver sends one message per event to the configured conversation.
// Deduplicate via deliver:<task>:<event key or id> and a deterministic request ID. Backend send accepts matching IDs and text (judgeSendBeforeRun in run-record.ts).
import type { RequestSource } from '../../shared/request-source';
import { requestTitle } from '../request-source';
import { createHash } from 'node:crypto';
import type { TaskDeliver, TaskEvent } from '../../shared/task-actions';
import type { AutoDeliveryRow } from '../store-automation';
import type { ActionStore, EffectIntent } from './action-types';

/** Message limit below the 50,000-character send limit. */
const DELIVER_TEXT_MAX = 40_000;

/**
 * Use the first 32 SHA-256 characters of task ID plus event key. send requires a UUID-shaped ID (idSchema in inputs/common).
 * Group characters as 8-4-4-4-12 without an auto- prefix.
 */
export function deliveryRequestId(scheduleId: string, eventKey: string): string {
  const hex = createHash('sha256').update(scheduleId + eventKey).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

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
  claims: Pick<ActionStore, 'claim' | 'settleClaim' | 'releaseClaim'>;
  intent: EffectIntent;
  /** Local backend send accepts a previous submission with matching ID and text. */
  send(sessionId: string, requestId: string, text: string, source: RequestSource): Promise<void>;
  saveDelivery(row: AutoDeliveryRow): void;
}

/** Return true for current or prior delivery or acceptance. Release failed keys to retry with the same ID. */
export function createDeliver(deps: DeliverDeps) {
  return async (scheduleId: string, deliver: TaskDeliver, event: TaskEvent): Promise<boolean> => {
    const eventKey = event.key ?? event.id;
    const claimKey = `deliver:${scheduleId}:${eventKey}`;
    const claimed = deps.claims.claim(claimKey, scheduleId, 'task-deliver');
    // Skip done. Resend pending, unknown (interrupted delivery) and failed with the same ID for recipient deduplication.
    if (!claimed.fresh && claimed.state === 'done') return true;
    const requestId = deliveryRequestId(scheduleId, eventKey);
    // Record lineage before sending so resulting delegations inherit it. Keep the first entry per ID.
    deps.saveDelivery({ requestId, scheduleId, eventId: event.id, rootId: event.rootId ?? event.id, depth: event.depth ?? 0, sessionId: deliver.sessionId, at: new Date().toISOString() });
    const settle = deps.intent({ actor: { kind: 'task', scheduleId, runId: event.id }, action: 'task-deliver', target: deliver.sessionId });
    try {
      await deps.send(deliver.sessionId, requestId, deliveryText(event, deliver.prefix), {
        kind: 'schedule', id: scheduleId, title: requestTitle(event.note || deliver.prefix || ''),
      });
    } catch {
      settle('failed');
      deps.claims.releaseClaim(claimKey);
      return false;
    }
    settle('done');
    deps.claims.settleClaim(claimKey, 'done');
    return true;
  };
}
