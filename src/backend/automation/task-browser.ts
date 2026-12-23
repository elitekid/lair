// Runner side of task tab communication.
// Match replies by callId and serialize calls per task. Timeouts preserve the hidden tab lease.
import { randomUUID } from 'node:crypto';
import { TASK_NATIVE_OPS, TASK_OP_MUTATES, TASK_READ_LIMITS, type TaskHandoff, type TaskHandoffClosed, type TaskNativeRelease, type TaskOp, type TaskOpCall, type TaskOpCancel, type TaskOpError, type TaskOpResult } from '../../shared/automation-ops';
import type { TaskBrowser } from './action-types';

/** Timeout for short operations. Allow extra page load time for navigation. */
const OP_TIMEOUT_MS = 30_000;
const GOTO_TIMEOUT_MS = 60_000;
/** Additional wait after mutation deadlines for desktop dispatch confirmation. */
const REPLY_GRACE_MS = 5000;

type Outgoing = TaskOpCall | TaskOpCancel | TaskHandoff | TaskNativeRelease;

export function createTaskOpExchange() {
  let sender: ((message: Outgoing) => void) | null = null;
  const waits = new Map<string, { id: string; mutating: boolean; posted: boolean; finish(result: TaskOpResult): void }>();
  const closedListeners = new Set<(scheduleId: string) => void>();
  const failed = (callId: string, error: TaskOpError, sent: TaskOpResult['sent']): TaskOpResult => ({ kind: 'task-op-result', callId, ok: false, error, sent });
  /** Tell the desktop to suppress further dispatch of this call. */
  const abandon = (callId: string): void => { try { sender?.({ kind: 'task-op-call', cancel: true, callId }); } catch { /* Disconnected */ } };
  /** Settle pending calls. Delivery of mutations already sent may be unknown. */
  const cancel = (scheduleId?: string): void => {
    for (const [callId, wait] of waits) {
      if (scheduleId && wait.id !== scheduleId) continue;
      abandon(callId);
      wait.finish(failed(callId, 'closing', wait.mutating && wait.posted ? 'unknown' : false));
    }
  };
  return {
    bind(send: typeof sender): void { if (!send) cancel(); sender = send; },
    cancel,
    /** Release native read state only. Preserve the lease on tabs shown to users. */
    releaseNative(scheduleId: string): void {
      try {
        sender?.({ kind: 'task-op-call', callId: randomUUID(), scheduleId, url: '', folder: '', op: { op: 'native-release' }, deadline: Date.now() + OP_TIMEOUT_MS });
      } catch { /* Disconnected */ }
    },
    /** Hide the task tab and cancel pending display calls. */
    handoff(message: TaskHandoff): void {
      cancel(message.scheduleId);
      try { sender?.(message); } catch { /* Disconnected */ }
    },
    /** Register a task-handoff-closed handler and return its unsubscribe function. */
    onHandoffClosed(listener: (scheduleId: string) => void): () => void {
      closedListeners.add(listener);
      return () => { closedListeners.delete(listener); };
    },
    receive(data: unknown): void {
      const closed = data as TaskHandoffClosed | null;
      if (closed?.kind === 'task-handoff-closed') {
        if (typeof closed.scheduleId === 'string') for (const listener of closedListeners) { try { listener(closed.scheduleId); } catch { /* Isolate listener errors */ } }
        return;
      }
      const r = data as TaskOpResult | null;
      if (!r || r.kind !== 'task-op-result' || typeof r.callId !== 'string' || typeof r.ok !== 'boolean') return;
      const sent = r.sent === true || r.sent === false || r.sent === 'unknown' ? r.sent : 'unknown';
      waits.get(r.callId)?.finish({ ...r, sent });
    },
    call(input: Omit<TaskOpCall, 'kind' | 'callId' | 'deadline'>, signal?: AbortSignal): Promise<TaskOpResult> {
      const callId = randomUUID();
      if (!sender) return Promise.resolve(failed(callId, 'no-desktop', false));
      if (signal?.aborted) return Promise.resolve(failed(callId, 'closing', false));
      const op = input.op.op;
      // Treat wait expressions as mutations because they execute in the page and may modify it.
      const mutating = TASK_OP_MUTATES[op] || (input.op.op === 'wait' && input.op.expression !== undefined);
      // Honor wait timeouts over 30 seconds and allow the desktop time to report timeout first.
      const ms = input.op.op === 'wait' ? (input.op.timeoutMs ?? TASK_READ_LIMITS.waitMs) + REPLY_GRACE_MS
        : op === 'goto' || op === 'handoff-show' ? GOTO_TIMEOUT_MS : OP_TIMEOUT_MS;
      return new Promise(resolve => {
        const wait = { id: input.scheduleId, mutating, posted: false, finish: (_result: TaskOpResult) => undefined as void };
        // Cancel mutations and await desktop confirmation to detect late clicks.
        const abort = () => {
          abandon(callId);
          if (!mutating) wait.finish(failed(callId, 'closing', false));
        };
        const timer = setTimeout(() => {
          abandon(callId);
          wait.finish(failed(callId, 'timeout', mutating ? 'unknown' : false));
        }, ms + (mutating ? REPLY_GRACE_MS : 0));
        timer.unref();
        wait.finish = (result: TaskOpResult) => {
          if (!waits.delete(callId)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          resolve(result);
        };
        waits.set(callId, wait);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          sender!({ ...input, kind: 'task-op-call', callId, deadline: Date.now() + ms });
          wait.posted = true;
        } catch { wait.finish(failed(callId, 'no-desktop', false)); }
      });
    },
  };
}
export const taskOpsExchange = createTaskOpExchange();

/**
 * Serialize tab operations per task. target holds the cached URL, profile and directory. held blocks operations during human waits.
 */
export function createTaskBrowser(deps: {
  target(scheduleId: string): { url: string; profile?: string; folder: string } | undefined;
  held(scheduleId: string): boolean;
  exchange?: Pick<ReturnType<typeof createTaskOpExchange>, 'call'>;
}): TaskBrowser {
  const exchange = deps.exchange ?? taskOpsExchange;
  const queues = new Map<string, Promise<unknown>>();
  return {
    op(scheduleId: string, op: TaskOp, signal?: AbortSignal): Promise<TaskOpResult> {
      const before = queues.get(scheduleId) ?? Promise.resolve();
      const next = before.catch(() => undefined).then((): Promise<TaskOpResult> | TaskOpResult => {
        const callId = randomUUID();
        const refused = (error: TaskOpError): TaskOpResult => ({ kind: 'task-op-result', callId, ok: false, error, sent: false });
        if (signal?.aborted) return refused('closing');
        // Send window, clipboard and shortcut reads even without a tab or starting URL.
        const target = deps.target(scheduleId) ?? (op.op in TASK_NATIVE_OPS ? { url: '', folder: '' } : undefined);
        if (!target) return refused('not-found');
        if (deps.held(scheduleId)) return refused('waiting-human');
        return exchange.call({ scheduleId, url: target.url, ...(target.profile ? { profile: target.profile } : {}), folder: target.folder, op }, signal);
      });
      queues.set(scheduleId, next);
      // Remove the completed call if still last in its queue so deleted tasks leave no map entries.
      void next.finally(() => { if (queues.get(scheduleId) === next) queues.delete(scheduleId); }).catch(() => undefined);
      return next;
    },
  };
}
