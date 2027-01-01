// Values for the child result calls (store_child.pruv). The judgment, the change and the save are native.
import { randomUUID } from 'node:crypto';
import type { ChildResult, Session } from '../shared/contracts';
import { applyDeliveryChanges, setChildResults } from './queue-state';
import { childResultsOf } from './live-copies';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { settlementInput, type Hold, type SettlementInput } from './store-settlement';
import { sessionHead } from './turn-facts';

/** Delivered or canceled child results retained on the parent. store_child.pruv never removes undelivered ones. */
export const DELIVERED_KEPT = 50;

export interface ChildReport {
  child: Session;
  parent: Session;
  turnId: string;
  status: string;
  at: string;
  /** Absent when the parent already retained this turn's result. */
  result?: ChildResult;
  boot: boolean;
  /** Why a result found at startup is held. */
  restart: Hold;
}

export interface ChildChanges { changed: boolean; known: boolean; keep: number[]; additions: string[] }

export function reportInput(command: ChildReport) {
  const { child, parent, result } = command;
  // A retained result queues nothing, so the parent's turns stay unread then.
  const queue = settlementInput(result ? parent : { ...sessionHead(parent), turns: [] }, { kind: 'enqueue', ids: result ? [result.id] : [], restored: command.restart });
  // The judgment sees the new result after the retained ones.
  if (result) queue.children.push({ id: result.id, delivered: false, dropped: false });
  return {
    report: {
      child: child.id, parent: parent.id, status: command.status, turn: command.turnId, reported: child.parent!.reportedTurnId ?? '',
      at: JSON.stringify(command.at), result: result ? JSON.stringify(result) : '', boot: command.boot,
      knownTurns: childResultsOf(parent)?.map(item => item.childTurnId) ?? [], limit: DELIVERED_KEPT,
    },
    queue,
  };
}

export function childRows(session: Session) {
  return (childResultsOf(session) ?? []).map(item => ({ id: item.id, delivered: !!item.deliveredTurnId, dropped: !!item.droppedAt }));
}

export function requeueInput(session: Session, holds: { restart: Hold; unconfirmed: Hold }): SettlementInput {
  const input = settlementInput(session, { kind: 'enqueue', ids: [], restored: holds.restart, interrupted: holds.unconfirmed });
  // One entry for results of uncertain delivery and one for the rest.
  input.fresh = [randomUUID(), randomUUID()];
  return input;
}

type Rows = ReturnType<SaveRows['sessionValues']>;
interface ChildNative {
  wcKind(status: string, turn: string, reported: string): ChildResult['kind'] | '';
  wcKnown(turns: string[], turn: string): boolean;
  wcRecoverNeeded(children: ReturnType<typeof childRows>, limit: number): boolean;
  wcReportSave(db: SessionDb, report: ReturnType<typeof reportInput>['report'], queue: SettlementInput, save: boolean,
    ...rows: Rows): { saved: SaveResult; changes: ChildChanges };
  wcRequeueSave(db: SessionDb, input: SettlementInput, limit: number, save: boolean,
    ...rows: Rows): { saved: SaveResult; changes: ChildChanges };
}
export const childNative = () => storeNative<ChildNative>();

/** Publish the parent's committed list and queue. keep addresses the retained results followed by the added one. */
function publishRows(session: Session, changes: ChildChanges, added?: ChildResult): void {
  const all = added ? [...childResultsOf(session) ?? [], added] : childResultsOf(session)!;
  if (added || changes.keep.length !== all.length) setChildResults(session, changes.keep.map(index => all[index]!));
  applyDeliveryChanges(session, { edits: [], additions: changes.additions });
}

export function publishReport(command: ChildReport, changes: ChildChanges): void {
  if (!changes.changed) return;
  command.child.parent = { ...command.child.parent!, reportedTurnId: command.turnId, reportedAt: command.at };
  if (!changes.known) publishRows(command.parent, changes, command.result);
}

export function publishRequeue(session: Session, changes: ChildChanges): void {
  if (changes.changed) publishRows(session, changes);
}
