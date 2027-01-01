// Values for the delivery record calls (store_dispatch.pruv). Pruv judges the attempts and marks; this splices them.
import type { Session, Turn } from '../shared/contracts';
import { applyDeliveryEdits } from './delegation-state';
import { childResultsOf } from './live-copies';
import { editChildResult, setChildResults } from './queue-state';
import type { SessionStore } from './store';
import { DELIVERED_KEPT } from './store-child';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { applySettlement, order, type Settlement, type SettlementInput } from './store-settlement';
import { applySteerFields, attemptRows, type AttemptRow } from './store-steer';

type Edit = { index: number; fields: { name: string; value: string }[] };
interface DispatchChanges { records: Edit[]; children: Edit[]; kept: number[] }

function dispatchInput(session: Session, turn: Turn, slot: string, applyOnly?: ReadonlySet<string>) {
  const carried = turn.delivery!.delegationIds;
  const children = childResultsOf(session) ?? [];
  return {
    carried, recovery: turn.recovery?.kind ?? '', deliverySlot: turn.recovery?.deliverySlot ?? '', slot,
    turn: turn.id, at: turn.dispatchedAt!, rows: attemptRows(session, carried, applyOnly),
    children: children.map(item => ({ id: item.id, deliveredTurn: item.deliveredTurnId ?? '', dropped: !!item.droppedAt })),
    childOrders: children.map(item => ({ keys: order(item) })), keep: DELIVERED_KEPT,
    headOrder: Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key)),
  };
}

interface DispatchNative {
  swDispatch(db: SessionDb, input: ReturnType<typeof dispatchInput>, save: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; changes: DispatchChanges };
  wlUnconfirmed(input: SettlementInput, rows: AttemptRow[], turn: string, at: string, status: string): { records: Edit[]; changes: Settlement };
}
const dispatchNative = () => storeNative<DispatchNative>();

/** Save a dispatched turn. Delivery marks it carries are judged and saved in the same call, and applied only when that succeeds. */
export function saveDispatch(store: SessionStore, session: Session, turn: Turn, slot: string, applyOnly?: ReadonlySet<string>): void {
  if (!turn.delivery?.delegationIds.length) return store.save(session);
  const input = dispatchInput(session, turn, slot, applyOnly);
  let changes: DispatchChanges | undefined;
  store.writeSessionWith(session, (db, save, ...rows) => {
    const result = dispatchNative().swDispatch(db, input, save, ...rows);
    changes = result.changes;
    return result.saved;
  });
  const { records, children, kept } = changes!;
  applyDeliveryEdits(session, records);
  const results = childResultsOf(session);
  for (const { index, fields } of children) editChildResult(session, index, child => applySteerFields(child, fields));
  if (children.length && kept.length < results!.length) setChildResults(session, kept.map(index => results![index]!));
}

/** Record the attempt of a follow-up left unconfirmed and hold its results. Both stay even if the turn's save fails. */
export function holdUnconfirmed(session: Session, input: SettlementInput, turnId: string, at: string, status: string,
  applyOnly?: ReadonlySet<string>): void {
  const { records, changes } = dispatchNative().wlUnconfirmed(input, attemptRows(session, input.requested, applyOnly), turnId, at, status);
  applyDeliveryEdits(session, records);
  applySettlement(session, changes, input);
}
