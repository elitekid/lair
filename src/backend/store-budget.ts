// What a request budget changes in one conversation is decided by native/checkpoints/store_budget.pruv.
// Project the conversation for it, save what it decided and publish the same changes to memory.
import { randomUUID } from 'node:crypto';
import type { Delegation, Session, Turn } from '../shared/contracts';
import { wireKo, type WireText } from '../shared/i18n/wire';
import type { BudgetRef } from '../shared/request-budget';
import { delegationBudgetRef } from './budget-ref';
import { markBudgetEnded, transferBudget } from './delegation-state';
import { applyDeliveryChanges, replaceOrDeleteQueue } from './queue-state';
import { queueOf } from './live-copies';
import { SaveRows, commitSaveRows, type SaveResult } from './store-delegations';
import { NEED_DETAILS, NEED_FULL, runSessionRows, writeSession, type SaveState } from './store-native-save';
import { storeNative, type SessionDb } from './store-native';
import { order } from './store-settlement';
import { unreadFacts } from './turn-facts';
import { setBudget } from './turn-state';

export interface BudgetCommand {
  kind: 'halt' | 'release' | 'carry' | 'continue' | 'drop' | 'restore' | 'stale' | 'leave';
  /** The conversation owning the budget the command is about. For 'leave', the removed lender. */
  owner?: string;
  budgetId?: string;
  /** The reference to assign. A 'leave' sets it once something turns out to be under way. */
  ref?: BudgetRef;
  /** Queued items the halted budget blocks right now. */
  blocked?: string[];
  /** Held reason this command may give. */
  reason?: WireText;
  /** Continuation text. */
  text?: string;
  at?: string;
  /** When the carried budget opened. */
  opened?: string;
  /** For 'restore'. */
  lender?: (sessionId: string) => Session | undefined;
  /** For 'stale'. */
  halted?: (ref: BudgetRef) => boolean;
}

export interface BudgetChanges {
  changed: boolean; edits: { index: number; fields: { name: string; value: string }[] }[];
  replaced: boolean; from: number[]; additions: string[];
  ended: number[]; moved: number[]; turns: number[]; dropped: string[]; notify: string[];
  moving: boolean; active: number[]; running: number[];
}

interface BudgetNative {
  wbAct(input: BudgetInput): BudgetChanges;
  wbTurnsPossible(unread: boolean, updated: string, opened: string): boolean;
  swBudget(db: SessionDb, input: BudgetInput, head: string[], notice: string[], cold: string[], compact: string[],
    ids: string[], texts: string[], plan: number[]): { saved: SaveResult; changes: BudgetChanges };
}
export const budgetNative = () => storeNative<BudgetNative>();

/** Only rows that may be affected are looked up, so a conversation with none keeps its requests unread. */
export function budgetInput(session: Session, command: BudgetCommand) {
  const { kind, budgetId, owner } = command;
  const queue = queueOf(session) ?? [];
  const delegations = session.delegations ?? [];
  const unread = !!unreadFacts(session);
  const working = delegations.some(item => item.status === 'running');
  let turns: Array<{ turn: Turn; index: number }> = [];
  if (kind === 'carry' && (!unread || budgetNative().wbTurnsPossible(unread, session.updatedAt, command.opened!))) {
    turns = session.turns.flatMap((turn, index) => turn.budget?.budgetId === budgetId ? [{ turn, index }] : []);
  } else if (kind === 'leave' && (!unread || working)) {
    turns = session.turns.flatMap((turn, index) => turn.budget?.sessionId === owner ? [{ turn, index }] : []);
  }
  // Reading a delegation's reference may read the requests.
  const named: ((item: Delegation) => boolean) | undefined = kind === 'carry' || kind === 'drop' ? item => item.budgetId === budgetId
    : kind === 'restore' || (kind === 'leave' && (!unread || working || queue.some(item => item.budget?.sessionId === owner))) ? item => !!item.budgetId
      : undefined;
  const rows = named ? delegations.flatMap((item, index) => named(item) ? [{ item, index }] : []) : [];
  // Reversed so that the first of two turns with one id wins, as find did.
  const turnOf = rows.length ? new Map([...session.turns].reverse().map(turn => [turn.id, turn])) : undefined;
  return {
    kind, session: session.id, parent: session.parent?.sessionId ?? '', owner: owner ?? '', budgetId: budgetId ?? '',
    reference: JSON.stringify(command.ref) ?? '', blocked: command.blocked ?? [], unread,
    reason: command.reason ? JSON.stringify(wireKo(command.reason)) : '', i18n: JSON.stringify(command.reason) ?? '',
    text: JSON.stringify(command.text) ?? '', id: kind === 'continue' ? randomUUID() : '', at: command.at ?? '',
    // Key orders are read by the save alone, from what it serializes (commitBudget).
    headOrder: [] as string[],
    queue: queue.map(item => ({
      id: item.id, state: item.state, delivery: !!item.delivery, ids: item.delivery ?? [], content: !!item.text || !!item.attachments?.length,
      ai: item.sentFrom?.via === 'ai', sender: item.sentFrom?.via === 'ai' ? item.sentFrom.sessionId : '',
      budget: !!item.budget, owner: item.budget?.sessionId ?? '', budgetId: item.budget?.budgetId ?? '',
      key: item.heldReasonI18n?.key ?? '', halted: !!item.budget && !!command.halted?.(item.budget), order: [] as string[],
    })),
    rows: rows.map(({ item, index }) => {
      const turn = turnOf!.get(item.turnId) ?? null;
      const ref = command.lender ? delegationBudgetRef(session, item, turn) : undefined;
      const lender = ref ? command.lender!(ref.sessionId) : undefined;
      return {
        index, id: item.id, turn: item.turnId, budget: item.budgetId ?? '', owner: item.budgetOwner ?? '',
        from: !!turn?.budget, fromOwner: turn?.budget?.sessionId ?? '', fromBudget: turn?.budget?.budgetId ?? '',
        ended: !!item.budgetEnded, running: item.status === 'running',
        lender: !!lender, current: lender?.budget?.id ?? '', follows: lender?.budget?.follows ?? '', how: lender?.budget?.ended?.how ?? '',
        order: [] as string[],
      };
    }),
    turns: turns.map(({ turn, index }) => ({
      index, id: turn.id, status: turn.status, owner: turn.budget?.sessionId ?? '', budgetId: turn.budget?.budgetId ?? '',
    })),
  };
}

export type BudgetInput = ReturnType<typeof budgetInput>;

/** Items change in place. Removal and addition replace the array. */
export function publishBudgetQueue(session: Session, changes: BudgetChanges): void {
  applyDeliveryChanges(session, { edits: changes.edits, additions: [] });
  if (changes.replaced) replaceOrDeleteQueue(session, changes.from.map(index => queueOf(session)![index]!));
  applyDeliveryChanges(session, { edits: [], additions: changes.additions });
}

export function publishBudgetDelegations(session: Session, changes: BudgetChanges, ref: BudgetRef | undefined): void {
  for (const index of changes.ended) markBudgetEnded(session.delegations![index]!);
  for (const index of changes.moved) transferBudget(session.delegations![index]!, ref!, session.id);
}

export function publishBudget(session: Session, changes: BudgetChanges, ref: BudgetRef | undefined): void {
  publishBudgetQueue(session, changes);
  publishBudgetDelegations(session, changes, ref);
  for (const index of changes.turns) setBudget(session.turns[index]!, { ...ref! });
}

/**
 * Save the conversation with the changes of this command. publish runs exactly once, also when saving fails:
 * the change stays in memory and the error is thrown.
 */
export function commitBudget(db: SessionDb, ctx: SaveState, session: Session, input: BudgetInput, publish: () => void): void {
  let published = false;
  const apply = () => {
    if (published) return;
    published = true;
    publish();
  };
  try {
    if (ctx.isTemporary(session.id) || ctx.removed.has(session.id)) return;
    // Packed requests are never written. Publishing first makes the save refuse a change to them.
    if (ctx.packs.has(session.id) && budgetNative().wbAct(input).turns.length) apply();
    // Orders must match the rows: a budget opened or a hold made since the judgment adds keys.
    input.headOrder = Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key));
    input.queue.forEach((row, index) => { const item = queueOf(session)?.[index]; row.order = item ? order(item) : []; });
    for (const row of input.rows) row.order = order(session.delegations![row.index]!);
    const rows = new SaveRows();
    writeSession(db, ctx, session, false, undefined, rows);
    try {
      const saved = runSessionRows(db, ctx, rows, () => {
        const result = budgetNative().swBudget(db, input, ...rows.sessionValues()).saved;
        if (result.code === NEED_FULL || result.code === NEED_DETAILS) return result;
        // Synchronous task-ingest callbacks must observe the same row as the database.
        apply();
        return commitSaveRows(result);
      });
      if (saved.code === NEED_FULL || saved.code === NEED_DETAILS) throw new Error(saved.message);
    } catch (error) {
      for (const id of rows.targets) ctx.forget(id);
      throw error;
    }
  } finally {
    apply();
  }
}
