// Values for the restart save (store_restart.pruv). Pruv marks and settles announced deliveries, places the next instruction and saves.
import type { Session, Turn } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { delegationsOf, queueOf } from './live-copies';
import { restartUserInput } from './restart-tool';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { nextValues, settleRows, type NextInstruction } from './store-queue-rules';

/** The AI's next instruction after a successful restart or a failed automatic one. */
export type RestartNext = Pick<NextInstruction, 'id' | 'text' | 'continuation'> & {
  owner: Turn | undefined;
  /** Delegations announced in the instruction. They are marked delivered by owner and leave their delivery entries. */
  noticed?: string[];
};

function restartInput(session: Session, next: RestartNext = { id: '', text: '', continuation: '', owner: undefined }) {
  const { noticed, ...instruction } = next;
  const queue = next.id ? queueOf(session) ?? [] : [];
  return {
    session: session.id, rows: settleRows(queue),
    noticed: noticed ?? [],
    place: nextValues({ ...instruction,
      queue: queue.map(item => ({ id: item.id, user: restartUserInput(item) })),
      hold: { reason: '사용자 글이 먼저 와서 멈춰 두었어', i18n: wire('wireWork.held.userFirst') },
    }),
    bare: queue.map(item => ({ id: item.id, user: restartUserInput({ ...item, delivery: undefined }) })),
    headOrder: [] as string[],
    records: noticed?.length ? (delegationsOf(session) ?? []).map(item => ({ id: item.id })) : [],
    turn: next.owner?.id ?? '',
  };
}

interface RestartNative {
  wnNextSave(db: SessionDb, input: ReturnType<typeof restartInput>, save: boolean, keepOnError: boolean, clearThreads: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): SaveResult;
}
const restartNative = () => storeNative<RestartNative>();

/**
 * Save the restart and its next instruction together. Only a live restart keeps
 * the native queue change on failure. Delivery marks follow the same policy.
 */
export function saveRestart(store: SessionStore, session: Session, next: RestartNext | undefined, clearThreads: boolean, keepOnError = false): void {
  if (!next && !clearThreads) return store.save(session);
  const input = restartInput(session, next);
  store.writeSessionWith(session, (db, save, ...rows) => restartNative().wnNextSave(db, input, save, keepOnError, clearThreads, ...rows), keepOnError);
}
