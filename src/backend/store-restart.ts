// Values for the restart save (store_restart.pruv). Pruv marks and settles announced deliveries, places the next instruction and saves.
import type { Session, Turn } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { applyDeliveryEdits } from './delegation-state';
import { queueOf } from './live-copies';
import { applySettledQueue, placedQueue, replaceQueue } from './queue-state';
import { restartUserInput } from './restart-tool';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { nextValues, settleRows, type NextInstruction, type SettledEntry } from './store-queue-rules';
import { order } from './store-settlement';

/** The AI's next instruction after a successful restart or a failed automatic one. */
export type RestartNext = Pick<NextInstruction, 'id' | 'text' | 'continuation'> & {
  owner: Turn | undefined;
  /** Delegations announced in the instruction. They are marked delivered by owner and leave their delivery entries. */
  noticed?: string[];
};

function restartInput(session: Session, next: RestartNext) {
  const { noticed, ...instruction } = next;
  const queue = queueOf(session) ?? [];
  return {
    rows: settleRows(queue),
    noticed: noticed ?? [],
    place: nextValues({ ...instruction,
      queue: queue.map(item => ({ id: item.id, user: restartUserInput(item) })),
      hold: { reason: '사용자 글이 먼저 와서 멈춰 두었어', i18n: wire('wireWork.held.userFirst') },
    }),
    bare: queue.map(item => ({ id: item.id, user: restartUserInput({ ...item, delivery: undefined }) })),
    headOrder: Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key)),
    records: noticed?.length ? (session.delegations ?? []).map(item => ({ id: item.id, order: order(item) })) : [],
    turn: next.owner?.id ?? '',
  };
}

interface RestartChange {
  settled: SettledEntry[]; placed: { from: number[]; item: string };
  marks: { index: number; fields: { name: string; value: string }[] }[];
}
interface RestartNative {
  wnPlan(input: ReturnType<typeof restartInput>): RestartChange;
  wnNextSave(db: SessionDb, input: ReturnType<typeof restartInput>, save: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; change: RestartChange };
}
const restartNative = () => storeNative<RestartNative>();

/**
 * Save a restart whose other changes the caller already made on session. With a next instruction the queue change is
 * judged and saved in one native call. It is applied to session even when the save fails, and the failure is thrown:
 * a caller working on a copy drops it, one working on the live conversation keeps it.
 */
export function saveRestart(store: SessionStore, session: Session, next: RestartNext | undefined): void {
  if (!next) return store.save(session);
  const input = restartInput(session, next);
  let change: RestartChange | undefined;
  try {
    store.writeSessionWith(session, (db, save, ...rows) => {
      const result = restartNative().wnNextSave(db, input, save, ...rows);
      change = result.change;
      return result.saved;
    });
  } finally {
    // A failure before the native call leaves no answer, so judge without saving.
    const { settled, placed, marks } = change ?? restartNative().wnPlan(input);
    applyDeliveryEdits(session, marks);
    applySettledQueue(session, settled);
    replaceQueue(session, placedQueue(queueOf(session)!, placed.from, JSON.parse(placed.item)));
  }
}
