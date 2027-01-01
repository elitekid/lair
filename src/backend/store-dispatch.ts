// Values for the delivery record calls (store_dispatch.pruv). Pruv judges and records attempts and marks.
import type { Session, Turn } from '../shared/contracts';
import { childResultsOf } from './live-copies';
import { DELIVERED_KEPT } from './store-child';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { order, type Settlement, type SettlementInput } from './store-settlement';
import { checkLive, liveCall } from './store-live';
import { attemptRows, type AttemptRow } from './store-steer';

function dispatchInput(session: Session, turn: Turn, slot: string, applyOnly?: ReadonlySet<string>) {
  const carried = turn.delivery!.delegationIds;
  const children = childResultsOf(session) ?? [];
  return {
    session: session.id, carried, recovery: turn.recovery?.kind ?? '', deliverySlot: turn.recovery?.deliverySlot ?? '', slot,
    turn: turn.id, at: turn.dispatchedAt!, rows: attemptRows(session, carried, applyOnly),
    children: children.map(item => ({ id: item.id, deliveredTurn: item.deliveredTurnId ?? '', dropped: !!item.droppedAt })),
    childOrders: children.map(item => ({ keys: order(item) })), keep: DELIVERED_KEPT,
    headOrder: [] as string[],
  };
}

interface DispatchStore {
  save(session: Session): void;
  writeSessionWith(session: Session, run: (db: SessionDb, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>) => SaveResult): void;
}

interface DispatchNative {
  swDispatch(db: SessionDb, input: ReturnType<typeof dispatchInput>, save: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): SaveResult;
  wlLiveUnconfirmed(db: SessionDb, input: SettlementInput, rows: AttemptRow[], turn: string, at: string, status: string): { code: number; changes: Settlement };
}
const dispatchNative = () => storeNative<DispatchNative>();

/** Save a dispatched turn. Delivery marks it carries are judged and saved in the same call, and applied only when that succeeds. */
export function saveDispatch(store: DispatchStore, session: Session, turn: Turn, slot: string, applyOnly?: ReadonlySet<string>): void {
  if (!turn.delivery?.delegationIds.length) return store.save(session);
  const input = dispatchInput(session, turn, slot, applyOnly);
  store.writeSessionWith(session, (db, save, ...rows) => dispatchNative().swDispatch(db, input, save, ...rows));
}

/** Record the attempt of a follow-up left unconfirmed and hold its results. Both stay even if the turn's save fails. */
export function holdUnconfirmed(db: SessionDb, session: Session, input: SettlementInput, turnId: string, at: string, status: string,
  applyOnly?: ReadonlySet<string>): void {
  const rows = attemptRows(session, input.requested, applyOnly);
  const { code } = liveCall(session.id, () => dispatchNative().wlLiveUnconfirmed(db, input, rows, turnId, at, status));
  checkLive(code);
}
