// Queue popup tabs, AI download starts and completions and tab closures per conversation for the next browser result.
// Enqueue on occurrence and drain once per result without timers or watchers.
import { engineText, type EngineLanguage } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { formatBytes } from './format';

/** Per-conversation limit. Drop and count oldest events on overflow. */
const EVENT_LIMIT = 20;
/** Bound URL length so one event cannot exhaust the 8KB budget and block later events. */
const EVENT_URL_CHARS = 500;

/** Pin conversation ownership at creation. Store structured events and format lines on retrieval. */
export type AgentEvent =
  | { kind: 'opened'; projectKey: string; tabId: string; openerTabId: string; url: string }
  | { kind: 'download'; projectKey: string; name: string; state: 'started' | 'done' | 'failed' | 'cancelled' | 'limit'; bytes: number; path?: string }
  | { kind: 'closed'; projectKey: string; tabId: string; reason: 'room' | 'user' | 'agent' | 'other' };

export interface AgentEvents {
  note(sessionId: string, event: AgentEvent): void;
  /** Drain and format matching conversation and project events within maxBytes UTF-8 including header. Keep overflow queued, discard other projects and return an empty array if none. */
  drain(sessionId: string, projectKey: string, language: EngineLanguage, maxBytes: number): string[];
  forget(match: (sessionId: string) => boolean): void;
}

interface Queue { events: AgentEvent[]; omitted: number }

export function createAgentEvents(): AgentEvents {
  const queues = new Map<string, Queue>();

  const line = (event: AgentEvent, language: EngineLanguage): string => {
    if (event.kind === 'opened') return engineText(RT.eventOpened, language)(event.tabId, event.url.slice(0, EVENT_URL_CHARS), event.openerTabId);
    if (event.kind === 'closed') {
      const reason = { room: RT.eventReasonRoom, user: RT.eventReasonUser, agent: RT.eventReasonOther, other: RT.eventReasonOther }[event.reason];
      return engineText(RT.eventTabClosed, language)(event.tabId, engineText(reason, language));
    }
    if (event.state === 'started') return engineText(RT.eventDownloadStarted, language)(event.name);
    if (event.state === 'done') return engineText(RT.eventDownloadDone, language)(event.name, formatBytes(event.bytes), event.path ? ` · ${event.path}` : '');
    const failure = { failed: RT.eventDownloadFailed, cancelled: RT.eventDownloadCancelled, limit: RT.eventDownloadLimit }[event.state];
    return engineText(failure, language)(event.name);
  };

  return {
    note(sessionId, event) {
      const queue = queues.get(sessionId) ?? { events: [], omitted: 0 };
      queues.set(sessionId, queue);
      queue.events.push(event);
      while (queue.events.length > EVENT_LIMIT) {
        queue.events.shift();
        queue.omitted++;
      }
    },
    drain(sessionId, projectKey, language, maxBytes) {
      const queue = queues.get(sessionId);
      if (!queue) return [];
      queue.events = queue.events.filter(event => event.projectKey === projectKey);
      if (!queue.events.length) { queues.delete(sessionId); return []; }
      const out = [engineText(RT.eventsHead, language), ...(queue.omitted ? [engineText(RT.eventOmitted, language)(queue.omitted)] : [])];
      // Count newline-joined UTF-8 bytes. Reserve lines that do not fit for the next result.
      let used = out.reduce((sum, text) => sum + Buffer.byteLength(text) + 1, -1);
      let taken = 0;
      for (const event of queue.events) {
        const text = line(event, language);
        const cost = Buffer.byteLength(text) + 1;
        if (used + cost > maxBytes) break;
        out.push(text);
        used += cost;
        taken++;
      }
      if (!taken) return [];
      queue.events.splice(0, taken);
      queue.omitted = 0;
      if (!queue.events.length) queues.delete(sessionId);
      return out;
    },
    forget(match) {
      for (const sessionId of [...queues.keys()]) if (match(sessionId)) queues.delete(sessionId);
    },
  };
}
