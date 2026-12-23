// Local windows can use all host features. Remote guest and web windows use only features advertised during the host handshake.
// Omit controls for unadvertised features. Fetch and cache the list asynchronously and rerender on changes.
import { scheduleRender } from './state.js';

const listeners = new Set<() => void>();
let known: string[] | null = null;
let loading = false;
let asked = false;

function refresh(): void {
  if (loading) return;
  loading = true;
  asked = true;
  void window.lair.remote.hostFeatures().then(list => {
    const next = list ? [...list].sort() : null;
    if (JSON.stringify(next) === JSON.stringify(known)) return;
    known = next;
    for (const listener of [...listeners]) listener();
    scheduleRender();
  }, () => { /* Assume no features if fetching fails. */ }).finally(() => { loading = false; });
}

let wired = false;
function wire(): void {
  if (wired) return;
  wired = true;
  window.lair.remote.onConnection(() => { refresh(); });
  // Host browser library updates including download progress also arrive here. Skip refetching because they cannot affect features.
  window.lair.remote.onEvent(channel => { if (!channel.startsWith('lair:browser-')) refresh(); });
}

/** Notify open views such as search forms and tree menus to reevaluate when features change. Call the returned function to unsubscribe. */
export function onHostFeaturesChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Whether features have arrived. Always true locally. Distinguish an empty list from one still pending. */
export function hostFeaturesKnown(): boolean {
  if (window.lair.remote.mode === 'local') return true;
  wire();
  if (!asked) refresh();
  return known !== null;
}

/** Allow name locally or when explicitly advertised by a remote host. Return false remotely before the handshake. */
export function hostSupports(name: string): boolean {
  if (window.lair.remote.mode === 'local') return true;
  wire();
  if (!asked) refresh();
  return Boolean(known?.includes(name));
}
