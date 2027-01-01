// Disposable read-only projections of the main store's live table.
import type { ChildResult, Delegation, PendingRecovery, QueuedRequest } from '../shared/contracts';

export interface LiveRead {
  code: number;
  rev: number;
  queueSet: boolean;
  queue: string[];
  childResults: string;
  recovery: string;
}

interface Copy {
  raw: LiveRead;
  stale: boolean;
  queue?: QueuedRequest[];
  childResults?: ChildResult[];
  recovery?: PendingRecovery;
}

const copies = new Map<string, Copy>();
let source: ((id: string, knownRev: number) => LiveRead) | undefined;

export function dropLive(): void { copies.clear(); }

export function installLive(read: NonNullable<typeof source>): () => void {
  dropLive();
  source = read;
  return () => {
    if (source !== read) return;
    source = undefined;
    dropLive();
  };
}

export function touchLive(id: string): void {
  const copy = copies.get(id);
  if (copy) copy.stale = true;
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

// The delegation records still live on the session object. Read them through these so their owner can move.
export function delegationsOf(session: { id: string; delegations?: Delegation[] }): Delegation[] | undefined { return session.delegations; }
export function delegationOf(session: { id: string; delegations?: Delegation[] } | undefined, id: string | undefined): Delegation | undefined {
  return session ? delegationsOf(session)?.find(item => item.id === id) : undefined;
}
