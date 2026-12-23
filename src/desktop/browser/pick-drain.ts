import type { WebContents } from 'electron';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { PreviewPick } from '../../shared/contracts';
import { readComponent, type ComponentProbe } from './component-probe';
import { redactText, redactUrl } from './net-redact';
import { PICK_WORLD } from './pick-script';

/**
 * Drain the isolated pick queue once. Notify the UI of element details and forward region and end signals to caller callbacks.
 * Accept only the structural tab fields used here.
 */
export interface PickDrainTab {
  picking: boolean;
  pickBusy: boolean;
  closed: boolean;
  view: { webContents: WebContents };
  info: { id: string };
}

export interface PickDrainDeps<T extends PickDrainTab> {
  send(channel: IpcEventChannel, payload: unknown): void;
  endPick(tab: T): void;
  finishArea(tab: T, area: { x: number; y: number; width: number; height: number }): Promise<void>;
  pickImage(tab: T, rect: PreviewPick['rect']): Promise<string | undefined>;
}

export function createPickDrain<T extends PickDrainTab>(deps: PickDrainDeps<T>) {
  const { send, endPick, finishArea, pickImage } = deps;

  async function drainPicks(tab: T): Promise<void> {
    if (tab.pickBusy || !tab.picking || tab.closed) return;
    const contents = tab.view.webContents;
    if (contents.isDestroyed()) { endPick(tab); return; }
    tab.pickBusy = true;
    try {
      const raw = await contents.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: 'window.__lairPick ? window.__lairPick.drain() : null' }]) as unknown;
      if (!tab.picking) return;
      if (!Array.isArray(raw)) { endPick(tab); return; }
      for (const item of raw as Array<Record<string, unknown>>) {
        if (item?.end === true) { endPick(tab); return; }
        const area = item?.area as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | undefined;
        if (area) {
          if ([area.x, area.y, area.width, area.height].every(value => typeof value === 'number' && Number.isFinite(value))) { await finishArea(tab, area as { x: number; y: number; width: number; height: number }); return; }
          continue;
        }
        const rect = item?.rect as PreviewPick['rect'] | undefined;
        if (!rect || typeof item.selector !== 'string' || typeof item.tag !== 'string') continue;
        const [found, image] = await Promise.all([typeof item.probe === 'string' ? readComponent(contents, item.probe) : Promise.resolve<ComponentProbe>({}), pickImage(tab, rect)]);
        if (!tab.picking) return;
        const source = typeof item.source === 'string' ? item.source : found.source && redactText(found.source);
        const pick: PreviewPick = {
          tabId: tab.info.id, url: redactUrl(contents.getURL()), at: Date.now(), selector: item.selector, tag: item.tag,
          text: redactText(String(item.text ?? '').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')), html: redactText(String(item.html ?? '').slice(0, 2048).replace(/[\uD800-\uDBFF]$/, '')),
          styles: (item.styles ?? {}) as Record<string, string>, rect,
          ...(source ? { source } : {}), ...(found.component ? { component: redactText(found.component) } : {}), ...(image ? { image } : {}),
        };
        send('lair:browser-pick', pick);
      }
    } catch { endPick(tab); }
    finally { tab.pickBusy = false; }
  }

  return { drainPicks };
}
