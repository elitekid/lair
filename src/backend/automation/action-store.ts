import { TASK_ACTION_DEFAULTS, type TaskEvent } from '../../shared/task-actions';
import { sqliteError, type SessionDb } from '../store-native';
import { actionCells, autoCall } from '../store-native-auto';
import type { ActionStore, BootReport } from './action-types';
import { effectLimits, eventRetention } from '../store-automation';

export function createActionStore(db: SessionDb): ActionStore {
  const retention = JSON.stringify(eventRetention);
  return {
    settings(scheduleId) {
      return autoCall<ReturnType<ActionStore['settings']>>(db, 'saSettings', { scheduleId });
    },
    exportSettings(ids) {
      const cells = actionCells(native => native.saExportSettings(db, JSON.stringify(ids)));
      return ids.map((_, index) => ({
        needsSession: cells[2 * index] === '1',
        action: JSON.parse(cells[2 * index + 1]) ?? undefined,
      }));
    },
    setSettings(scheduleId, settings) {
      autoCall(db, 'saSetSettings', { scheduleId, settings });
    },
    removeAction(scheduleId) {
      autoCall(db, 'saRemoveAction', { scheduleId, ...eventRetention });
    },
    retry(scheduleId, expected, waiting) {
      const args = JSON.stringify({ scheduleId, ...eventRetention });
      const [kind, id, text] = actionCells(native => native.saRetry(db, args, expected ?? '', waiting ?? ''));
      if (kind === 'invalid') JSON.parse(text);
      return { kind: kind as ReturnType<ActionStore['retry']>['kind'], id };
    },
    resume(scheduleId, waiting, person) {
      const args = JSON.stringify({ scheduleId, waiting, person, ...eventRetention });
      const [kind, , text, code] = actionCells(native => native.saResume(db, args));
      return kind === 'error' ? sqliteError({ value: Number(code), message: text }) : undefined;
    },
    openEvent(scheduleId) {
      return autoCall<ReturnType<ActionStore['openEvent']>>(db, 'saOpenEvent', { scheduleId });
    },
    insertEvent(event) {
      return autoCall<ReturnType<ActionStore['insertEvent']>>(db, 'saInsertEvent', { event, scheduleId: event.scheduleId });
    },
    updateEvent(event) {
      autoCall(db, 'saUpdateEvent', { event, scheduleId: event.scheduleId, ...eventRetention });
    },
    closeEvents(scheduleId, states, note) {
      return autoCall<ReturnType<ActionStore['closeEvents']>>(db, 'saCloseEvents', { scheduleId, states, note, ...eventRetention });
    },
    voidJudges(scheduleId, exceptEventId) {
      autoCall(db, 'saVoidJudges', { scheduleId, exceptEventId });
    },
    aiAccept(scheduleId, eventId, day) {
      return autoCall<ReturnType<ActionStore['aiAccept']>>(db, 'saAiAccept', { scheduleId, eventId, day });
    },
    aiAccepted(eventId) {
      return autoCall<ReturnType<ActionStore['aiAccepted']>>(db, 'saAiAccepted', { eventId });
    },
    judgeGate(scheduleId, day, events) {
      const [kind, id, text, count] = actionCells(native => native.saJudgeGate(db, scheduleId, 'resume', day, '', events));
      if (kind === 'error') return { discarded: Number(id), error: sqliteError({ value: Number(count), message: text }) };
      if (kind === 'missing') return { discarded: 0, missing: true };
      if (kind === 'limited') return { discarded: 0, limited: Number(id) };
      if (kind === 'ready') return { discarded: Number(count), ready: { eventId: id, closedAt: text } };
      return { discarded: Number(count) };
    },
    inspectJudge(scheduleId, eventId) {
      const [kind, cap, note] = actionCells(native => native.saJudgeGate(db, scheduleId, 'inspect', '', '', [eventId]));
      // The note cell is JSON text, filled only for an eligible event.
      return { valid: kind !== 'invalid', matches: kind === 'eligible', cap, note: (note ? JSON.parse(note) as string | null : null) ?? '' };
    },
    launchJudge(scheduleId, eventId, day, cap) {
      const [kind, max] = actionCells(native => native.saJudgeGate(db, scheduleId, 'launch', day, cap, [eventId]));
      return { accepted: kind === 'accepted', limited: max === '' ? undefined : Number(max) };
    },
    recoverJudge(scheduleId, once) {
      return autoCall<ReturnType<ActionStore['recoverJudge']>>(db, 'saRecoverJudge', { scheduleId, once });
    },
    taskState(scheduleId, day, detail) {
      const [event, used, max] = actionCells(native => native.saTaskState(db, scheduleId, day, detail, String(TASK_ACTION_DEFAULTS.aiDailyMax)));
      return { ...(event ? { event: JSON.parse(event) } : {}), aiUsedToday: Number(used), aiDailyMax: Number(max) };
    },
    actionBoot(tasks) {
      const input = tasks.flatMap(({ id, enabled, cached }) => [id, enabled ? '1' : '0', cached === undefined ? '' : cached ? 'on' : 'off']);
      const cells = actionCells(native => native.saActionBoot(db, retention, input));
      const reports: BootReport[] = [];
      for (let i = 0; i < cells.length; i += 4) {
        const [kind, id, text, code] = cells.slice(i, i + 4);
        if (kind === 'error') reports.push({ kind, id, error: sqliteError({ value: Number(code), message: text }) });
        else if (kind === 'settings') {
          try { reports.push({ kind, id, settings: JSON.parse(text) }); }
          catch (error) { reports.push({ kind: 'error', id, error: error as Error }); }
        } else if (kind === 'waiting') reports.push({ kind, id, eventId: text });
        else if (kind === 'arm') reports.push({ kind, id, nextAt: text });
      }
      return reports;
    },
    pumpHead(scheduleId, manual, blocked, now) {
      const [kind, cause, text, code] = actionCells(native => native.saPumpHead(db, scheduleId, String(now), manual, blocked, retention));
      if (!kind) return undefined;
      if (kind === 'error') return { kind, error: sqliteError({ value: Number(code), message: text }) };
      if (kind === 'interrupted') return { kind, cause: cause as NonNullable<TaskEvent['cause']>, at: text };
      if (kind === 'waiting') return { kind, eventId: text };
      if (kind === 'later') return { kind, nextAt: text };
      if (kind === 'blocked') return { kind };
      return { kind: 'run', event: JSON.parse(text) };
    },
    removeSchedule(scheduleId) {
      autoCall(db, 'saRemoveActionSchedule', { scheduleId });
    },
    beginDelivery(scheduleId, sessionId, { id, key, rootId, depth }) {
      const args = JSON.stringify({
        scheduleId, sessionId, eventId: id, key, rootId, depth,
        at: new Date().toISOString(),
        ...effectLimits,
      });
      const [requestId, claimKey, text, code] = actionCells(native => native.saBeginDelivery(db, args));
      if (!requestId) return undefined;
      // The third cell is the effect id, or a diagnostic when the effect could not be written.
      return code === '0' ? { requestId, claimKey, effectId: text } : { requestId, claimKey, effectId: '', effectFailed: true };
    },
    finishDelivery(claimKey, effectId, sent) {
      const cells = actionCells(native => native.saFinishDelivery(db, claimKey, effectId, sent));
      const result: ReturnType<ActionStore['finishDelivery']> = {};
      for (let i = 0; i < cells.length; i += 4) {
        if (cells[i] === 'effect') result.effectFailed = true;
        else result.claimError = sqliteError({ value: Number(cells[i + 3]), message: cells[i + 2] });
      }
      return result;
    },
    answer(scheduleId, eventId, values, resumed) {
      return autoCall<ReturnType<ActionStore['answer']>>(db, 'saAnswer', { scheduleId, eventId, values, resumed });
    },
  };
}
