// Disposable read-only projections of the main store's live table.
import type { ChildResult, Delegation, PendingRecovery, QueuedRequest, Session } from '../shared/contracts';

export interface LiveRead {
  code: number;
  rev: number;
  queueSet: boolean;
  queue: string[];
  childResults: string;
  recovery: string;
}

export interface DelegationRead {
  code: number;
  rev: number;
  set: boolean;
  order: string[];
  rows: { id: string; raw: string }[];
}

interface DelegationCopy {
  rev: number;
  stale: boolean;
  list?: Delegation[];
  byId: Map<string, Delegation>;
}

const delegationCopies = new Map<string, DelegationCopy>();
let delegationSource: ((id: string, knownRev: number) => DelegationRead) | undefined;

interface Copy {
  raw: LiveRead;
  stale: boolean;
  queue?: QueuedRequest[];
  childResults?: ChildResult[];
  recovery?: PendingRecovery;
}

const copies = new Map<string, Copy>();
let source: ((id: string, knownRev: number) => LiveRead) | undefined;

export function dropLive(): void { copies.clear(); delegationCopies.clear(); }

export function installLive(read: NonNullable<typeof source>, readDelegations: NonNullable<typeof delegationSource>): () => void {
  dropLive();
  source = read;
  delegationSource = readDelegations;
  return () => {
    if (source !== read) return;
    source = undefined;
    delegationSource = undefined;
    dropLive();
  };
}

export function touchLive(id: string): void {
  const copy = copies.get(id);
  if (copy) copy.stale = true;
  const records = delegationCopies.get(id);
  if (records) records.stale = true;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) freeze(entry);
    Object.freeze(value);
  }
  return value;
}

function read(id: string): Copy {
  const prior = copies.get(id);
  if (prior && !prior.stale) return prior;
  if (!source) throw new Error('Live session store is closed');
  const raw = source(id, prior?.raw.rev ?? 0);
  if (raw.code) throw new Error(`lvRead failed (${raw.code})`);
  if (prior && raw.rev === prior.raw.rev) {
    prior.stale = false;
    return prior;
  }
  const copy: Copy = { raw, stale: false };
  if (raw.queueSet) {
    if (prior?.queue && prior.queue.length === raw.queue.length && raw.queue.every((text, i) => prior.raw.queue[i] === text)) {
      copy.queue = prior.queue;
    } else {
      const old = new Map(prior?.queue?.map((item, i) => [prior.raw.queue[i], item] as const));
      copy.queue = freeze(raw.queue.map(text => old.get(text) ?? JSON.parse(text)));
    }
  }
  if (raw.childResults) {
    if (raw.childResults === prior?.raw.childResults) copy.childResults = prior.childResults;
    else {
      const old = new Map(prior?.childResults?.map(item => [JSON.stringify(item), item] as const));
      const children: ChildResult[] = JSON.parse(raw.childResults);
      copy.childResults = freeze(children.map(item => old.get(JSON.stringify(item)) ?? item));
    }
  }
  if (raw.recovery) copy.recovery = raw.recovery === prior?.raw.recovery ? prior.recovery : freeze(JSON.parse(raw.recovery));
  copies.set(id, copy);
  return copy;
}

export function queueOf(session: { id: string }): QueuedRequest[] | undefined { return read(session.id).queue; }
export function childResultsOf(session: { id: string }): ChildResult[] | undefined { return read(session.id).childResults; }
export function recoveryOf(session: { id: string }): PendingRecovery | undefined { return read(session.id).recovery; }
export function budgetOf(session: Pick<Session, 'id' | 'budget'> | undefined): Session['budget'] { return session?.budget; }

export function forgetCopies(id: string): void {
  copies.delete(id);
  delegationCopies.delete(id);
}

function readDelegations(id: string): DelegationCopy {
  const prior = delegationCopies.get(id);
  if (prior && !prior.stale) return prior;
  if (!delegationSource) throw new Error('Live session store is closed');
  const view = delegationSource(id, prior?.rev ?? 0);
  if (view.code) throw new Error(`dlRead failed (${view.code})`);
  if (prior && view.rev === prior.rev) {
    prior.stale = false;
    return prior;
  }
  const byId = new Map<string, Delegation>();
  for (const row of view.rows) byId.set(row.id, freeze(JSON.parse(row.raw)));
  const copy: DelegationCopy = { rev: view.rev, stale: false, byId };
  if (view.set) {
    copy.list = view.order.map(key => {
      const item = byId.get(key) ?? prior?.byId.get(key);
      if (!item) throw new Error(`Missing delegation row: ${key}`);
      byId.set(key, item);
      return item;
    });
    Object.freeze(copy.list);
  }
  delegationCopies.set(id, copy);
  return copy;
}

export function delegationsOf(session: { id: string }): Delegation[] | undefined { return readDelegations(session.id).list; }
export function delegationOf(session: { id: string } | undefined, id: string | undefined): Delegation | undefined {
  return session && id !== undefined ? readDelegations(session.id).byId.get(id) : undefined;
}
