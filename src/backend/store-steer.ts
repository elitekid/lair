import { DEFERRED_DETAIL_KEY } from './turn-detail';
import type { Delegation, QueuedRequest, Session, Turn } from '../shared/contracts';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { order, type Settlement, type SettlementInput } from './store-settlement';
import { delegationsOf } from './live-copies';

type Field = { name: string; value: string };
type Edit = { index: number; fields: Field[] };

function target(engine?: string, model?: string, account?: string) {
  return { engine: engine ?? '', model: JSON.stringify(model) ?? '', account: JSON.stringify(account) ?? '' };
}

export function runningTarget(turn?: Turn) {
  return target(turn?.execution?.engine, turn?.execution?.model, turn?.execution?.account?.id);
}

export function pickedTarget(pick?: QueuedRequest['execution']) {
  return target(pick?.engine, pick?.model, pick?.account);
}

export function steerItem(item: QueuedRequest, refused?: ReadonlySet<string>) {
  return {
    id: item.id, state: item.state, continuation: !!item.continuation, refused: !!refused?.has(item.id),
    target: pickedTarget(item.execution), text: !!item.text, nonblank: !!item.text.trim(),
    files: !!item.attachments?.length, ids: item.delivery ?? [],
  };
}

type Target = ReturnType<typeof target>;
export interface SteerBatch {
  manual: boolean; wanted: string; available: boolean; blocked: boolean; files: boolean;
  run: Target; items: ReturnType<typeof steerItem>[]; via: string; sender: string; cut: boolean;
}
export interface SteerPlan {
  refusal: number; selected: number[]; keys: string[]; groups: { before: number; ids: string[] }[];
}
export interface SteerMessage { group: number; id: string; included: string[]; sources: string }
export interface StepFacts {
  original: Partial<QueuedRequest>; id: string; seq: number; item: boolean; body: string; order: string[]; delivery: boolean; ids: string[];
  fresh: string; matches: boolean; agy: boolean; cancelled: boolean; status: string; created: string;
}
/** What an attempt and a mark are judged on (WsAttempt in store_steer.pruv), for the named delegations. */
export function attemptRows(session: Session, ids: readonly string[], applyOnly?: ReadonlySet<string>) {
  if (!ids.length) return [];
  const wanted = new Set(ids);
  return (delegationsOf(session) ?? []).flatMap((item: Delegation, index) => !wanted.has(item.id) ? [] : [{
    index, delivered: !!item.deliveredTurnId, corrected: item.correctedAt !== undefined,
    sent: item.correctionDeliveredTurnId !== undefined, applyOnly: !!applyOnly?.has(item.id),
    prior: (item.delivery?.attempts ?? []).map(attempt => JSON.stringify(attempt)), order: order(item),
  }]);
}
export type AttemptRow = ReturnType<typeof attemptRows>[number];
export interface SteerInput {
  kind: 'batch' | 'reply' | 'event' | 'release'; now: string; turn: string; position: number;
  turnOrder: string[]; headOrder: string[]; childOrders: { keys: string[] }[];
  batch: SteerBatch[]; expected: SteerPlan[]; messages: SteerMessage[]; users: string[];
  status: string; index: number; steerOrder: string[]; outcome: string; unsent: boolean;
  active: boolean; current: boolean; adopt: string; quiet: boolean; parent: boolean; clears: boolean; restart: string; cut: string;
  delivery: boolean; ids: string[]; at: string; ack: SettlementInput[];
  attempts: AttemptRow[];
  queue: { seq: number; delivery: boolean; ids: string[] }[]; steps: StepFacts[]; claim: number;
}
export interface SteerChanges {
  refusal: number; changed: boolean; notify: boolean; after: boolean; updated: string; replaceQueue: boolean;
  queue: { source: number; step: number; fields: Field[]; delivery: boolean; ids: string[] }[];
  writes: { item: number; message: number; record: string }[]; own: Field[]; dropIds: string[];
  steer: Field[]; turn: Field[]; early: Field[]; failed: Field[];
  retry: boolean; refused: string; claim: number; restored: { id: string; seq: number }[]; behind: number[];
  children: Edit[]; records: Edit[]; ack: Settlement;
}

export function steerTurnOrder(turn: Turn) {
  return Object.keys(turn).filter(key => key !== DEFERRED_DETAIL_KEY).map(key => JSON.stringify(key));
}

export function steerInput(kind: SteerInput['kind'], session: Session, turn: Turn | undefined, id?: string): SteerInput {
  const index = id === undefined ? -1 : turn?.steers?.findIndex(entry => entry.id === id) ?? -1;
  const steer = turn?.steers?.[index];
  return {
    kind, now: new Date().toISOString(), turn: turn?.id ?? '', position: turn ? session.turns.indexOf(turn) : -1,
    turnOrder: turn ? steerTurnOrder(turn) : [],
    headOrder: [], childOrders: [], batch: [], expected: [], messages: [], users: [],
    status: steer?.status ?? '', index, steerOrder: order(steer ?? {}), outcome: '', unsent: false,
    active: false, current: false, adopt: '', quiet: false, parent: false, clears: false, restart: '', cut: '',
    delivery: !!steer?.delivery, ids: steer?.delivery ?? [], at: '', ack: [],
    attempts: [], queue: [], steps: [], claim: 0,
  };
}

export type SteerSave = 'none' | 'single' | 'full';
export type SteerCommit = (session: Session, input: SteerInput, mode: SteerSave,
  publish?: (changes: SteerChanges) => void) => { changes: SteerChanges; error?: unknown };

interface SteerNative {
  wsSameTarget(run: Target, pick: Target): boolean;
  wsPlan(batch: SteerBatch): SteerPlan;
  swSteer(db: SessionDb, input: SteerInput, save: boolean, single: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; changes: SteerChanges };
}
export const steerNative = () => storeNative<SteerNative>();

export function applySteerFields(target: object, fields: Field[]): void {
  for (const { name, value } of fields) {
    if (value) Reflect.set(target, name, JSON.parse(value));
    else Reflect.deleteProperty(target, name);
  }
}
