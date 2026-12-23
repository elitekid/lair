import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { t } from '../shared/i18n/desktop';
import type { Origin } from '../host/request-gate';
import type { RemoteResolve } from '../shared/contracts';
import type { BackendStatus } from './backend-link';

/** Keep scheduled shutdown in memory only. Skip execution when status lookup fails. */
export type DeferredRestartReceipt = { scheduled: true; outcome: 'accepted'; id: string; replaced?: string };
type Reservation = { id: string; run(id: string): Promise<void> };
let pending: Reservation | null = null;
let applying = false;
let timer: NodeJS.Timeout | undefined;
let status: (() => Promise<BackendStatus>) | undefined;
export type DeferredRestartContext = { origin: Origin; consent: RemoteResolve };
let restart: ((context: DeferredRestartContext) => Promise<void>) | undefined;
let update: { ready(): boolean; run(context: DeferredRestartContext): Promise<void> } | undefined;
let restore: ((origin: Origin, path: unknown) => Promise<DeferredRestartReceipt>) | undefined;
let report: (line: string) => void = () => undefined;

let notifyFailure: (id: string, error: unknown) => void = () => undefined;

export function cancelDeferredRestart(): { cancelled: boolean } {
  const cancelled = pending;
  pending = null;
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (cancelled) report(`종료 예약 취소 · ${cancelled.id}`);
  return { cancelled: cancelled !== null };
}

function dispose(): void {
  cancelDeferredRestart();
  app.removeListener('will-quit', dispose);
  status = undefined;
  restart = undefined;
  update = undefined;
  restore = undefined;
}

export function configureDeferredRestart(read: () => Promise<BackendStatus>, run: (context: DeferredRestartContext) => Promise<void>, log: (line: string) => void, notify: typeof notifyFailure): void {
  dispose();
  status = read;
  restart = run;
  report = log;
  notifyFailure = notify;
  app.once('will-quit', dispose);
}

export function configureDeferredUpdate(value: NonNullable<typeof update>): void { update = value; }

/** Defer the first check until the next timer tick. active remains set until the call returns and its AI request ends. */
export function scheduleAfterRequests(run: Reservation['run']): DeferredRestartReceipt {
  const read = status;
  if (!read) throw new Error('restart-unavailable');
  if (applying) throw new Error(t('desktop.close.alreadyPreparing'));
  const replaced = pending?.id;
  cancelDeferredRestart();
  const reservation = { id: randomUUID(), run };
  const { id } = reservation;
  const log = report;
  const notify = notifyFailure;
  pending = reservation;
  log(`종료 예약 접수 · ${id}`);
  let delay = 1000;
  let failedSince: number | undefined;

  const poll = async (): Promise<void> => {
    timer = undefined;
    let state: BackendStatus | undefined;
    try {
      state = await read();
      delay = 1000;
      failedSince = undefined;
    } catch (error) {
      if (pending !== reservation) return;
      failedSince ??= Date.now();
      if (Date.now() - failedSince >= 120_000) {
        pending = null;
        log(`종료 예약 상태 조회 실패 · ${id}`);
        notify(id, error);
        return;
      }
      delay = Math.min(delay * 2, 10_000);
    }
    if (pending !== reservation) return;
    if (!state || state.active || state.delegations || state.ending) {
      timer = setTimeout(() => { void poll(); }, delay);
      return;
    }

    pending = null;
    applying = true;
    try {
      if (state.storageError) throw new Error(t('desktop.restart.saveFirst'));
      await reservation.run(id);
      log(`종료 예약 적용 · ${id}`);
    } catch (error) {
      log(`종료 예약 실패 · ${id} · ${error instanceof Error ? error.message : String(error)}`);
      notify(id, error);
    } finally {
      applying = false;
    }
  };
  timer = setTimeout(() => { void poll(); }, delay);
  return { scheduled: true, outcome: 'accepted', id, ...(replaced ? { replaced } : {}) };
}

export function scheduleRestart(kind: 'restart' | 'update-apply', context: DeferredRestartContext = { origin: { kind: 'window' }, consent: {} }): DeferredRestartReceipt {
  if (kind === 'update-apply') {
    const manager = update;
    if (!manager?.ready()) throw new Error('update-not-ready');
    return scheduleAfterRequests(() => manager.run(context));
  }
  if (!restart) throw new Error('restart-unavailable');
  const run = restart;
  return scheduleAfterRequests(() => run(context));
}

export function configureDeferredRestore(run: (origin: Origin, path: unknown) => Promise<DeferredRestartReceipt>): void { restore = run; }

export async function scheduleRecordsRestore(origin: Origin, path: unknown): Promise<DeferredRestartReceipt> {
  if (!restore) throw new Error('restore-unavailable');
  return restore(origin, path);
}
