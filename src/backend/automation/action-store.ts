import { TASK_ACTION_DEFAULTS, type TaskEvent } from '../../shared/task-actions';
import { sqliteError, type SessionDb } from '../store-native';
import { actionCells, autoCall } from '../store-native-auto';
import type { ActionStore, BootReport } from './action-types';
import { eventRetention } from '../store-automation';

export function createActionStore(db: SessionDb): ActionStore {
  const retention = JSON.stringify(eventRetention);
  return {
    settings(scheduleId) {
      return autoCall<ReturnType<ActionStore['settings']>>(db, 'saSettings', { scheduleId });
    },
    setSettings(scheduleId, settings) {
      autoCall(db, 'saSetSettings', { scheduleId, settings });
    },
    removeAction(scheduleId) {
      autoCall(db, 'saRemoveAction', { scheduleId, ...eventRetention });
    },
    lastEvent(scheduleId) {
      return autoCall<ReturnType<ActionStore['lastEvent']>>(db, 'saLastEvent', { scheduleId });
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
      return { valid: kind !== 'invalid', matches: kind === 'eligible', cap, note };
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
    claim(key, scheduleId, action) {
      return autoCall<ReturnType<ActionStore['claim']>>(db, 'saClaim', { key, scheduleId, action, at: new Date().toISOString() });
    },
    settleClaim(key, state) {
      autoCall(db, 'saSettleClaim', { key, state });
    },
    releaseClaim(key) {
      autoCall(db, 'saReleaseClaim', { key });
    },
    answer(scheduleId, eventId, values, resumed) {
      return autoCall<ReturnType<ActionStore['answer']>>(db, 'saAnswer', { scheduleId, eventId, values, resumed });
    },
  };
}
