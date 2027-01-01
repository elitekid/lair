// Write claims and what ran beside each request. native/checkpoints/write_holds.pruv holds them; nothing is kept here and every read
// asks the book again.
import { checkpoints, platformCode } from './checkpoint-native';
import { CONCURRENT_LIMIT, type ConcurrentHold } from './checkpoint-turn';
import type { WriteHold } from './folder-wait';

interface HoldBook { readonly __holdBook: unique symbol }
interface NativeHold { id: string; kind: WriteHold['kind']; sessionId: string; key: string; at: number; unconfirmed: boolean; temporary: boolean }
type NativePeer = Omit<ConcurrentHold, 'temporary'> & { temporary: boolean };
interface HoldNative {
  whNew(): HoldBook;
  whReserve(book: HoldBook, ask: NativeHold, limit: number, platform: number): NativeHold | null;
  whPut(book: HoldBook, hold: NativeHold): void;
  whGet(book: HoldBook, id: string): NativeHold | null;
  whList(book: HoldBook): NativeHold[];
  whMarkUnconfirmed(book: HoldBook, id: string): NativeHold | null;
  whRelease(book: HoldBook, id: string): NativeHold | null;
  whDropSession(book: HoldBook, sessionId: string, turnIds: string[]): void;
  whForgetTurn(book: HoldBook, turnId: string): void;
  whPeers(book: HoldBook, sessionId: string, key: string, platform: number): NativeHold[];
  whMixedAt(book: HoldBook, turnId: string, key: string, ignore: string, platform: number): boolean;
  whConcurrentOf(book: HoldBook, turnId: string): { peers: NativePeer[]; overflow: boolean };
}

const api = (): HoldNative => checkpoints() as unknown as HoldNative;

function holdOf({ kind, sessionId, key, at, unconfirmed }: NativeHold): WriteHold {
  return { kind, sessionId, key, at, ...(unconfirmed ? { unconfirmed: true as const } : {}) };
}

/** Claims by request, delegation or terminal run ID, in the order they were made. Writers go through the named methods. */
export class WriteHolds implements ReadonlyMap<string, WriteHold> {
  private readonly book = api().whNew();

  /** temporary tells whether a claiming session is temporary, which the notes of other requests keep after it closes. */
  constructor(private readonly temporary: (sessionId: string) => boolean) {}

  /** Check overlap and register in one step. Return the blocking admin or, for an admin claim, any overlapping claim without registering. */
  reserve(id: string, kind: WriteHold['kind'], sessionId: string, key: string): WriteHold | undefined {
    const ask = this.native(id, { kind, sessionId, key, at: Date.now() });
    const blocker = api().whReserve(this.book, ask, CONCURRENT_LIMIT, platformCode(process.platform));
    return blocker == null ? undefined : holdOf(blocker);
  }

  /** Register or replace a claim without checking overlap. */
  put(id: string, hold: WriteHold): void {
    api().whPut(this.book, this.native(id, hold));
  }

  /** Keep the claim until restart because the end of its work could not be verified. */
  markUnconfirmed(id: string): WriteHold | undefined {
    const marked = api().whMarkUnconfirmed(this.book, id);
    return marked == null ? undefined : holdOf(marked);
  }

  release(id: string): WriteHold | undefined {
    const gone = api().whRelease(this.book, id);
    return gone == null ? undefined : holdOf(gone);
  }

  dropSession(sessionId: string, turnIds: Iterable<string>): void {
    api().whDropSession(this.book, sessionId, [...turnIds]);
  }

  /** Forget what ran beside a finished request. */
  forgetTurn(turnId: string): void {
    api().whForgetTurn(this.book, turnId);
  }

  /** Overlapping claims of other sessions, management claims excluded. */
  peers(sessionId: string, key: string): WriteHold[] {
    return api().whPeers(this.book, sessionId, key, platformCode(process.platform)).map(holdOf);
  }

  /** Did another claim on the scope (same-session command or terminal, or a management claim other than ignore) mix changes into the request? */
  mixedAt(turnId: string, key: string, ignore = ''): boolean {
    return api().whMixedAt(this.book, turnId, key, ignore, platformCode(process.platform));
  }

  /** Other sessions' claims that ran beside the request, by claim ID, and whether some were left out. */
  concurrentOf(turnId: string): { peers: Map<string, ConcurrentHold>; overflow: boolean } {
    const { peers, overflow } = api().whConcurrentOf(this.book, turnId);
    return { peers: new Map(peers.map(({ temporary, ...peer }) => [peer.holdId, { ...peer, ...(temporary ? { temporary: true as const } : {}) }])), overflow };
  }

  get(id: string): WriteHold | undefined {
    const hold = api().whGet(this.book, id);
    return hold == null ? undefined : holdOf(hold);
  }

  has(id: string): boolean { return api().whGet(this.book, id) != null; }
  get size(): number { return api().whList(this.book).length; }
  entries() { return this.copy().entries(); }
  keys() { return this.copy().keys(); }
  values() { return this.copy().values(); }
  [Symbol.iterator]() { return this.copy().entries(); }
  forEach(visit: (hold: WriteHold, id: string, holds: ReadonlyMap<string, WriteHold>) => void): void {
    this.copy().forEach((hold, id) => visit(hold, id, this));
  }

  private copy(): Map<string, WriteHold> {
    return new Map(api().whList(this.book).map(hold => [hold.id, holdOf(hold)]));
  }

  private native(id: string, hold: WriteHold): NativeHold {
    return { id, kind: hold.kind, sessionId: hold.sessionId, key: hold.key, at: hold.at, unconfirmed: hold.unconfirmed === true,
      temporary: this.temporary(hold.sessionId) };
  }
}
