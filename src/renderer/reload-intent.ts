// Use the one-shot recovery bundle only for reloads triggered by UI language changes.
// Shutdown preparation also runs on exit and remote switches. Without this marker settings could reopen automatically after switching to a remote view.
const KEY = 'lair.reloadIntent';
const MAX_AGE_MS = 60_000;

// Also keep an in-memory marker for windows without storage access. Reload clears it.
let markedAt = 0;

function storage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

export function markLanguageReload(): void {
  markedAt = Date.now();
  try { storage()?.setItem(KEY, String(Date.now())); } catch { /* Recovery is best effort. */ }
}

export function clearLanguageReload(): void {
  markedAt = 0;
  try { storage()?.removeItem(KEY); } catch { /* Absent */ }
}

/** True for a present, fresh marker. Consume on read. */
export function takeLanguageReload(): boolean {
  const memory = markedAt;
  markedAt = 0;
  const fresh = (at: number) => Number.isFinite(at) && at > 0 && Date.now() - at >= 0 && Date.now() - at <= MAX_AGE_MS;
  const store = storage();
  let stored = 0;
  try { if (store) { stored = Number(store.getItem(KEY)); store.removeItem(KEY); } } catch { /* Storage unavailable */ }
  return fresh(memory) || fresh(stored);
}

// Exclude new chat text and terminal input preserved by one-shot recovery from unsaved text because reload restores them.
let preserved: string[] = [];
export function setReloadPreserved(texts: string[]): void { preserved = [...texts]; }
/** Remove one occurrence of each preserved text and return the remainder. */
export function withoutReloadPreserved(texts: string[]): string[] {
  if (!preserved.length) return texts;
  const left = [...preserved];
  return texts.filter(text => {
    const at = left.indexOf(text);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
}

/** Match panes by type and chat ID only. Match terminal IDs separately per pane. */
export interface PaneKey { id: string; kind: 'chat' | 'new' | 'terminal'; key: string }
/** Sign layouts by pane order, ID, type and chat ID. Discard all per-pane entries on any mismatch after reload. */
export function layoutSignature(keys: PaneKey[]): string {
  return JSON.stringify(keys.map(item => [item.id, item.kind, item.key]));
}
