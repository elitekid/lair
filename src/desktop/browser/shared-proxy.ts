import type { Session } from 'electron';
import { startPreviewProxy, type PreviewProxy, type TunnelInfo } from '../preview-proxy';

// Guest windows share one reference-counted proxy per session partition.
// The first window sets the session proxy address once. Keep it open while other windows hold references.
// Close on last release, or immediately after creation if still pending.

type Opener = Parameters<PreviewProxy['setOpener']>[0];
interface Shared { refs: number; ready: Promise<PreviewProxy | null> }

const shared = new Map<string, Shared>();

function drop(partition: string, entry: Shared): void {
  entry.refs -= 1;
  if (entry.refs > 0) return;
  if (shared.get(partition) === entry) shared.delete(partition);
  void entry.ready.then(proxy => proxy?.close());
}

/** Proxy references held by one window. */
export interface ProxyLease {
  /** Acquire one shared reference per window and partition. Return null on failure. */
  acquire(partition: string): Promise<PreviewProxy | null>;
  /** Set the session proxy once per window and partition. Return false if unavailable. */
  route(partition: string, ses: Session): Promise<boolean>;
  /** Find the proxy held on this port for session proxy authentication. */
  find(port: number): PreviewProxy | undefined;
  info(port: number): TunnelInfo | undefined;
  /** Rebind the tunnel opener on held proxies when host connectivity changes. */
  relink(): void;
  /** Release all window references and close proxies with no remaining references. */
  release(): void;
}

export function createProxyLease(log: (line: string) => void, opener: () => Opener, onInfo: (port: number) => void): ProxyLease {
  const held = new Map<string, { entry: Shared; ready: Promise<PreviewProxy | null> }>();
  const live = new Set<PreviewProxy>();
  const unsubscribe: Array<() => void> = [];
  const routed = new Set<string>();
  let released = false;

  const lease: ProxyLease = {
    acquire(partition) {
      if (released) return Promise.resolve(null);
      const mine = held.get(partition);
      if (mine) return mine.ready;
      let entry = shared.get(partition);
      if (!entry) {
        const created: Shared = { refs: 0, ready: Promise.resolve(null) };
        created.ready = startPreviewProxy(log).then(started => started, error => {
          log(`미리보기 프록시를 열지 못했어 · ${(error as Error)?.message ?? error}`);
          // Remove failed entries so the next acquire retries.
          if (shared.get(partition) === created) shared.delete(partition);
          return null;
        });
        shared.set(partition, created);
        entry = created;
      }
      entry.refs += 1;
      const target = entry;
      const ready = target.ready.then(proxy => {
        if (!proxy) { if (held.get(partition)?.entry === target) held.delete(partition); drop(partition, target); return null; }
        if (!released && !live.has(proxy)) {
          live.add(proxy);
          proxy.setOpener(opener());
          unsubscribe.push(proxy.onInfo(port => { if (!released) onInfo(port); }));
        }
        return proxy;
      });
      held.set(partition, { entry: target, ready });
      return ready;
    },
    async route(partition, ses) {
      const proxy = await lease.acquire(partition);
      if (!proxy) return false;
      if (!routed.has(partition)) {
        await ses.setProxy({ proxyRules: `http://127.0.0.1:${proxy.port}`, proxyBypassRules: '<-loopback>' });
        routed.add(partition);
      }
      return true;
    },
    find(port) { for (const proxy of live) if (proxy.port === port) return proxy; return undefined; },
    info(port) { for (const proxy of live) { const found = proxy.info(port); if (found) return found; } return undefined; },
    relink() { for (const proxy of live) proxy.setOpener(opener()); },
    release() {
      released = true;
      for (const off of unsubscribe) off();
      unsubscribe.length = 0;
      for (const [partition, { entry }] of held) drop(partition, entry);
      held.clear();
      live.clear();
    },
  };
  return lease;
}
