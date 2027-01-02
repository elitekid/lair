// Thread edits and cumulative totals are applied to the native live table (store_threads.pruv).
import type { EngineThread, Session, Turn, Usage } from '../shared/contracts';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { threadsOf } from './live-copies';
import { liveCall } from './store-live';
import { sqliteError, storeNative, type SessionDb } from './store-native';
import { setCostUsd, setUsage } from './turn-state';

type SavedEdit =
  | { kind: 'bind'; thread: string; turn: Turn }
  | { kind: 'browser' | 'rewound' | 'lost' };
type MemoryEdit =
  | { kind: 'compacted' }
  | { kind: 'shrunk'; thread: string; total?: number }
  | { kind: 'result'; thread: string; turn: Turn; total?: number; usage?: Usage; before?: EngineThread; sentContext: string };

function threadEdit(session: string, slot: string, edit: SavedEdit | MemoryEdit) {
  const turn = 'turn' in edit ? edit.turn : undefined;
  const total = 'total' in edit ? edit.total : undefined;
  return {
    session, kind: edit.kind, slot, thread: 'thread' in edit ? edit.thread : '',
    turn: turn?.id ?? '', sent: turn?.dispatch === 'sent', effort: turn?.execution?.effort ?? '',
    hasTotal: total !== undefined, total: total ?? 0, totalRaw: JSON.stringify(total) ?? '',
    usage: edit.kind === 'result' ? JSON.stringify(edit.usage) ?? '' : '',
    before: edit.kind === 'result' ? JSON.stringify(edit.before) ?? '' : '',
    sentContext: edit.kind === 'result' ? edit.sentContext : '',
  };
}

interface Native {
  swThreads(db: SessionDb, edit: ReturnType<typeof threadEdit>, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): {
    saved: SaveResult; changed: boolean; costKnown: boolean; costShare: number; usageKnown: boolean; usage: string;
  };
}

/** Engine events repeat what is already bound. Skip those before serializing the conversation. A lost thread always saves its handoff. */
function unchanged(session: Session, slot: string, edit: SavedEdit): boolean {
  const binding = threadsOf(session)?.[slot];
  if (edit.kind === 'bind') return !!session.temporary || binding?.threadId === edit.thread;
  if (edit.kind === 'browser') return !binding?.threadId || !!binding.browserTools;
  return edit.kind === 'rewound' && !binding?.rewind;
}

/**
 * Engine events survive a failed save. Losing a thread must commit together with its replacement handoff.
 * turnId limits the save to the running turn and the head. Omit it to save the whole conversation.
 */
export function saveThread(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, slot: string, edit: SavedEdit, turnId?: string): void {
  if (unchanged(session, slot, edit)) return;
  const input = threadEdit(session.id, slot, edit);
  store.writeSessionWith(session, (db, save, ...rows) => storeNative<Native>().swThreads(db, input, save, ...rows).saved, edit.kind !== 'lost', turnId);
}

/** The next head save carries these changes. Shares can be known even when the binding did not change. */
export function updateThread(store: Pick<SessionStore, 'writeMemory'>, session: Session, slot: string, edit: MemoryEdit): void {
  const input = threadEdit(session.id, slot, edit);
  const result = store.writeMemory(session, (db, save, ...rows) =>
    liveCall(session.id, () => storeNative<Native>().swThreads(db, input, save, ...rows)));
  if (result.saved.code) throw sqliteError(result.saved);
  if (edit.kind === 'result') {
    if (result.costKnown) setCostUsd(edit.turn, result.costShare);
    if (result.usageKnown) setUsage(edit.turn, JSON.parse(result.usage));
  }
}
