// User confirmation for browser login storage (per project or shared) and clearing site data.
// Shared by the panel menu and settings. Keep a single mode cache, switching flag and clear lock here.
// Callers supply panel tab checks, remote forwarding and repaint callbacks.
import type { BrowserStorageMode } from '../shared/browser-origins.js';
import { t } from '../shared/i18n/browser.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { clearBrowserData, librarySideHost, previewBridge } from './browser-bridge.js';
import { ReasonText } from './screen-ai-result.js';
import { notifyBrowserManaged } from './browser-manage-sync.js';
import { confirmDialog, toast } from './modals.js';
import { webChangeBlock, webLibrary } from './browser-web-library.js';

/** Login mode per side (own for local, host for connected), initially null. Read on panel open and after changes to avoid IPC during menu construction. */
const modeNow: { own: BrowserStorageMode | null; host: BrowserStorageMode | null } = { own: null, host: null };
const sideNow = (): 'own' | 'host' => (librarySideHost() ? 'host' : 'own');
/** True throughout a mode change, including confirmation. */
let switching = false;
/** True throughout clearing, including confirmation and AI clears. Menu actions lack a button so only prevent overlap. */
let clearing = false;

export const storageModeNow = (): BrowserStorageMode | null => modeNow[sideNow()];
export const storageSwitching = (): boolean => switching;
export const dataClearing = (): boolean => clearing;

/**
 * Reading requires a bridge and, on the host side, host library support. Web windows always use the host,
 * as do connected windows targeting its store. Unmarked connections and views without a bridge have no source.
 */
export const storageReadable = (): boolean => Boolean(window.lair.browser) && (!(window.lair.browser?.relay || librarySideHost()) || webLibrary());

/**
 * Read the mode for this window's browser (local, or host on web). Capture the side before reading and update only that slot
 * so late replies cannot overwrite another side. Return null without a source or the last known value (initially null) on failure.
 */
export async function loadStorageMode(): Promise<BrowserStorageMode | null> {
  const bridge = previewBridge();
  if (!storageReadable() || !bridge) return null;
  const side = sideNow();
  try { modeNow[side] = await bridge.storageMode(); } catch { /* Keep the previous value on failure. */ }
  return modeNow[side];
}

/**
 * Confirm before switching storage. The desktop rejects changes while an agent uses the browser (busy).
 * On success update the cache, emit 'storage', then call onDone. Forward exceptions to onFail.
 */
export function switchStorage(next: BrowserStorageMode, doc: Document, onDone?: () => void, onFail?: (reason: unknown) => void): void {
  const bridge = previewBridge();
  if (switching || !bridge) return;
  // Skip even the confirmation dialog on read-only web clients.
  const viewOnly = webChangeBlock();
  if (viewOnly) { toast(viewOnly, 5000, undefined, undefined, undefined, doc); return; }
  // Prevent overlap before prompting.
  switching = true;
  const on = next === 'shared';
  // Web prompts refer to the host. Refresh before prompting and skip switching if already in that mode.
  const web = webLibrary();
  const body = web ? t(on ? 'browser.storage.confirmBodyOnWeb' : 'browser.storage.confirmBodyOffWeb') : t(on ? 'browser.storage.confirmBodyOn' : 'browser.storage.confirmBodyOff');
  void (web ? loadStorageMode() : Promise.resolve(null))
    .then(read => {
      if (web && read === next) { onDone?.(); return false; }
      return confirmDialog({ title: t(on ? 'browser.storage.confirmTitleOn' : 'browser.storage.confirmTitleOff'), body,
        confirmLabel: t(on ? 'browser.storage.confirmOn' : 'browser.storage.confirmOff'), defaultCancel: true, doc });
    })
    .then(async ok => {
      if (!ok) return;
      // Recheck immediately before switching in case access became read-only during confirmation.
      const late = webChangeBlock();
      if (late) { toast(late, 5000, undefined, undefined, undefined, doc); return; }
      const side = sideNow();
      const result = await bridge.setStorageMode(next);
      if (!result.ok) { toast(t('browser.storage.busy'), 5000, undefined, undefined, undefined, doc); return; }
      modeNow[side] = next;
      notifyBrowserManaged({ kind: 'storage', key: '' });
      onDone?.();
    }).catch(reason => { onFail?.(reason); })
    .finally(() => { switching = false; });
}

/**
 * Confirm user clears. With remote=true the host clears data. If its mode is inaccessible (older connections or host tabs in another computer's window),
 * warn that all project logins may be cleared. Web windows with web library support can read host mode and use the local flow even remotely.
 * Where readable, base the prompt and expected value on the mode at confirmation so later changes prevent clearing. Block before prompting if reading fails.
 * On web, refresh before prompting and check read-only access before prompting and immediately before clearing. Return true only if cleared.
 */
export async function confirmClearData(options: { key: string; doc: Document; remote: boolean; tabId?: string; onFail?: (reason: unknown) => void }): Promise<boolean> {
  const { key, doc, remote, tabId } = options;
  if (clearing) return false;
  const viewOnly = webChangeBlock();
  if (viewOnly) { toast(viewOnly, 5000, undefined, undefined, undefined, doc); return false; }
  // Lock before prompting so reopening the menu cannot launch another dialog.
  clearing = true;
  try {
    // Separate remote targeting from mode readability. When readable use the confirmed mode for both text and expected.
    const known = !remote || webLibrary();
    // Read an unknown mode once (always refresh on web). Block if still unknown because the scope cannot be explained.
    const shown = !known ? null : webLibrary() ? await loadStorageMode() : storageModeNow() ?? await loadStorageMode();
    if (known && shown === null) {
      toast(t('browser.storage.unknown'), 5000, undefined, undefined, undefined, doc);
      return false;
    }
    const body = !known ? `${t('browser.panel.clearBodyRemote')}\n${key}`
      : shown === 'shared' ? t('browser.panel.clearBodyShared') : `${t('browser.panel.clearBody')}\n${key}`;
    const ok = await confirmDialog({ title: t('browser.panel.clearTitle'), body, confirmLabel: t('browser.panel.clearConfirm'), danger: true, defaultCancel: true, doc });
    if (!ok) return false;
    // Recheck immediately before clearing in case access became read-only during confirmation.
    const late = webChangeBlock();
    if (late) { toast(late, 5000, undefined, undefined, undefined, doc); return false; }
    // Send the confirmed mode for the desktop to verify at deletion time, covering switches since lookup.
    if (!await clearBrowserData(key, tabId, known ? shown ?? undefined : undefined)) {
      toast(t('browser.panel.clearModeChanged'), 5000, undefined, undefined, undefined, doc);
      return false;
    }
    // Cookies, storage, cache and device permissions were cleared. App storage is unchanged so refresh only device permissions. For shared storage the receiver checks all projects via sameStore.
    if (!remote) notifyBrowserManaged({ kind: 'clear', key });
    return true;
  } catch (reason) {
    options.onFail?.(reason);
    return false;
  } finally {
    clearing = false;
  }
}

/** Share the user lock with unprompted clears such as AI actions. Throw if already clearing. */
export async function runClearLocked(run: () => Promise<void>): Promise<void> {
  if (clearing) throw new ReasonText(language => contextText.in(language, 'contextMenu.blocked.busy'));
  clearing = true;
  try { await run(); } finally { clearing = false; }
}
