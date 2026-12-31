import { addAbortListener } from 'node:events';
import { t } from '../shared/i18n/desktop-system';
import { network, type NetworkSettings } from '../host/network';
import type { PathReader } from '../logic/icon-pack';
import { requireAssets, type StopFlag, type UpdateReply, type Verifier } from '../host/assets-native';
export { requireAssets, type FeedFacts } from '../host/assets-native';

// Full, unsatisfiable range and partial responses in Pruv receive order.
export const responseCodes = [200, 416, 206];

// Wait for native close even on cancellation. A download may be resumed immediately afterwards.
export async function updateRequest(
  signal: AbortSignal | undefined,
  kind: 'feed' | 'asset',
  run: (stop: StopFlag, net: NetworkSettings) => Promise<UpdateReply>,
): Promise<UpdateReply> {
  signal?.throwIfAborted();
  const stop = new (requireAssets().PruvCancel)();
  const subscription = signal && addAbortListener(signal, () => stop.cancel());
  try {
    const reply = await run(stop, network());
    signal?.throwIfAborted();
    const { code, status, url } = reply;
    const feed = kind === 'feed';
    switch (code) {
      case 0: return reply;
      case 1: throw new Error(t('desktopSystem.update.downloadStopped'));
      case 2: throw new Error(t(feed ? 'desktopSystem.update.feedTimeout' : 'desktopSystem.update.stalled'));
      case 3: case 18: case 19: {
        const message = t(code === 18 ? 'desktopSystem.update.certificate' : code === 19 ? 'desktopSystem.update.proxy'
          : feed ? 'desktopSystem.update.feedUnreachable' : 'desktopSystem.update.connectionLost');
        throw feed ? new TypeError(message) : new Error(message);
      }
      case 4: throw new Error(t('desktopSystem.update.urlNotAllowed', { url }));
      case 5: throw new Error(t('desktopSystem.update.redirectNoLocation', { status }));
      case 6: throw new Error(t('desktopSystem.update.redirectTooMany'));
      case 7: {
        const message = t('desktopSystem.update.redirectBad');
        throw feed ? new TypeError(message) : new Error(message);
      }
      case 8: throw new Error(t(feed ? 'desktopSystem.update.feedHttp' : 'desktopSystem.update.assetHttp', { status }));
      case 9: throw new Error(t(feed ? 'desktopSystem.update.feedTooBig' : 'desktopSystem.update.receivedTooBig'));
      case 10: throw new Error(t('desktopSystem.update.feedEmpty'));
      case 11: throw new Error(t('desktopSystem.update.partMismatch'));
      case 12: throw new Error(t('desktopSystem.update.rangeMismatch'));
      case 13: throw new Error(t('desktopSystem.update.lengthMismatch'));
      case 14: case 15: case 16: case 17: if (!feed) return reply;
    }
    throw new Error(t('desktopSystem.update.connectionLost'));
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

// Within one import, share only identical paths across original, normalized and pre-save stages.
export function iconPathReader(reuse = true): PathReader {
  const api = requireAssets();
  const seen = reuse ? new Map<string, boolean>() : undefined;
  const reader: PathReader = (text, limit, arity) => {
    const valid = api.svg(text, limit, arity);
    seen?.set(text, valid);
    return valid;
  };
  if (seen) reader.cache = seen;
  reader.paths = api.iconPaths;
  reader.documents = api.iconDocuments;
  return reader;
}

// Only the update manager owns the staging lock and can defer its cleanup.
const updates = new WeakMap<AbortSignal, UpdateAbortController>();
export class UpdateAbortController extends AbortController {
  private flag?: StopFlag;
  private activeWorkers = 0;
  private readonly stopped = new DOMException('This operation was aborted', 'AbortError');
  private reads?: Map<Promise<unknown>, (reason: unknown) => void>;

  constructor() {
    super();
    updates.set(this.signal, this);
  }

  // Parallel checks share one flag. A later host-only walk has no worker to wake.
  workerFlag(assets: Verifier): StopFlag {
    this.flag ??= new assets.PruvCancel();
    this.activeWorkers++;
    return this.flag;
  }

  workerDone(): void {
    this.activeWorkers--;
  }

  override abort(reason: unknown = this.stopped): void {
    if (this.signal.aborted) return;
    try {
      if (this.activeWorkers) this.flag?.cancel();
    } finally {
      super.abort(reason);
      if (this.reads?.size) this.reads.forEach(notify => notify(reason));
    }
  }

  read<T>(start: () => Promise<T>): Promise<T> {
    // Skip opening the file if cancellation arrives in the initiating turn.
    const task = Promise.resolve().then(() => {
      this.signal.throwIfAborted();
      return start();
    });
    return new Promise<T>((resolve, reject) => {
      const reads = (this.reads ??= new Map());
      reads.set(task, reject);
      task.then(value => {
        reads.delete(task);
        resolve(value);
      }, error => {
        reads.delete(task);
        reject(error);
      });
      if (this.signal.aborted) reject(this.signal.reason);
    });
  }

  async drain(): Promise<void> {
    if (this.reads?.size) await Promise.allSettled(this.reads.keys());
  }
}

// Notify immediately for read-only staging checks. Other callers still wait for close.
export function stagingRead<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
  return (signal && updates.get(signal))?.read(start) ?? start();
}

export async function withVerifier<T>(path: string, signal: AbortSignal | undefined, run: (reader: Verifier, signal: StopFlag) => Promise<T>): Promise<T | undefined> {
  signal?.throwIfAborted();
  const assets = requireAssets();
  if (/[\0\uD800-\uDFFF]/u.test(path)) return;
  let result: T | undefined;
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const update = signal && updates.get(signal);
  let flag: StopFlag | undefined;
  try {
    flag = update?.workerFlag(assets) ?? new assets.PruvCancel();
    if (signal && !update) subscription = addAbortListener(signal, flag.cancel.bind(flag));
    result = await run(assets, flag);
  } catch {
    // A native failure permits replay only while the caller still wants the result.
  } finally {
    if (update && flag) update.workerDone();
    subscription?.[Symbol.dispose]();
  }
  signal?.throwIfAborted();
  return result;
}

/** Turn the flat name and value pairs of a native response decision into headers. */
export function headerRecord(pairs: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (let index = 0; index + 1 < pairs.length; index += 2) headers[pairs[index]] = pairs[index + 1];
  return headers;
}

/** Flags of native preview reads still running. Process exit waits for them, so quit cleanup cancels them first. */
const reading = new Set<StopFlag>();
let readsStopped = false;
export function stopPreviewReads(): void {
  readsStopped = true;
  for (const flag of reading) flag.cancel();
}
export async function whileReading<T>(start: (flag: StopFlag) => Promise<T>): Promise<T> {
  const flag = new (requireAssets().PruvCancel)();
  // Exit can be delayed after cleanup, so a read still queued then starts already cancelled.
  if (readsStopped) flag.cancel();
  reading.add(flag);
  try { return await start(flag); } finally { reading.delete(flag); }
}

export function assetDigest(bytes: Uint8Array): string {
  return requireAssets().digestBytes(bytes);
}

export function assetHasher(): { update(data: Uint8Array): void; finish(): string } {
  const assets = requireAssets();
  return new assets.Sha256();
}
