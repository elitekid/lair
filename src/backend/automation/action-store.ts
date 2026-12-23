import type { SessionDb } from '../store-native';
import { autoCall } from '../store-native-auto';
import type { ActionStore } from './action-types';
import { eventRetention } from '../store-automation';

export function createActionStore(db: SessionDb): ActionStore {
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
    aiUsed(scheduleId, day) {
      return autoCall<ReturnType<ActionStore['aiUsed']>>(db, 'saAiUsed', { scheduleId, day });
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
