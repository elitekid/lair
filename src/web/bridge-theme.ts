// Web access to host custom themes via window.lair.theme.custom and window.lair.themeWrite.
// Share the host's theme catalog and assets. Store only the active selection (viewer) in this browser's localStorage.
// Include viewer in remote:theme-read and remote:theme-request. Refresh subscribers on payload-free host broadcasts, connection or reconnection, and storage events from other tabs.
// Publish successful write snapshots immediately using the read sequence. Reject byte fields locally because web requests use only host-staged assetId values.
// The desktop renderer/theme-custom.ts module applies themes and skips unchanged revisions. No timers or polling.
import { buildThemeApply } from '../logic/theme-apply';
import { sendWithFontCheck } from '../logic/theme-font-check';
import type { ThemeApplyList, ThemeRequest, ThemeResult, ThemeSnapshot, ThemeViewer } from '../shared/theme-catalog';
import { THEME_PACKAGE, type ThemePackageExportResult, type ThemePackageFailure, type ThemePackageImportResult } from '../shared/theme-catalog';
import { uploadThemePackage } from './bridge-files';
import { triggerBrowserDownload } from './util';
import type { UiThemeBridge } from '../shared/ui-theme-types';

export type WebThemeCustom = NonNullable<UiThemeBridge['custom']>;

export interface WebThemeBridge {
  custom: WebThemeCustom;
  /** On a host change notification or new connection, refresh the snapshot once if anyone is subscribed. */
  refresh(): void;
  /** Send one window.lair.themeWrite.request, converting the browser's epoch deadline in ms to remaining ms. */
  write(request: ThemeRequest, deadline?: number): Promise<ThemeResult>;
}

export interface WebThemeDeps {
  call(channel: string, args: unknown[], options?: { mutate: boolean; long?: boolean }): Promise<unknown>;
  /** Host ID for storage keys, empty if unknown. */
  hostId(): string;
  canUsePackage?(): boolean;
  pickPackage?(): Promise<File | undefined>;
}

/** localStorage key prefix for the last applied list (append :hostId) and character limit matching the desktop 24KB window argument cap. */
const LIST_KEY = 'lair-web-theme-list';
const LIST_MAX_CHARS = 24 * 1024;

/** Reject byte fields on the web. Use an assetId for a temporary host asset. */
const BAD_REQUEST: ThemeResult = { ok: false, code: 'bad-request' };

function hasBytes(request: ThemeRequest): boolean {
  const fields = request as unknown as Record<string, unknown>;
  return fields.image instanceof Uint8Array || fields.data instanceof Uint8Array || fields.notice instanceof Uint8Array || (fields.fontAssets !== undefined && fields.fontAssets !== null);
}

/**
 * Reads and applied writes share a sequence. Drop late reads once a newer operation starts or applies so stale lists cannot overwrite permission changes.
 * A discarded initial read rejects and the caller silently ignores it.
 */
export function createWebThemeBridge(deps: WebThemeDeps): WebThemeBridge {
  const listeners = new Set<(snapshot: ThemeSnapshot) => void>();
  /** Sequence of the most recently started read. */
  let started = 0;
  /** Last applied read sequence. Advance to the latest start when the last subscriber leaves to discard in-flight reads. */
  let shown = 0;

  const storageKey = (): string => `lair-web-custom-theme:${deps.hostId()}`;
  /** When localStorage is blocked or full, prefer this tab's choice over stale storage. Clear it on successful save. */
  let unsaved: ThemeViewer | undefined;
  /** Count storage events from other tabs. If the count changed after dispatch, preserve the other tab's choice over this write result. */
  let external = 0;
  /**
   * This tab's viewer. Missing or malformed keys yield null to follow the host's active theme.
   * Keep missing IDs because a read failure can temporarily hide a theme. The host falls back to its active theme.
   */
  const readViewer = (): ThemeViewer | null => {
    if (unsaved) return unsaved;
    try {
      const value = JSON.parse(localStorage.getItem(storageKey()) ?? 'null') as { active?: unknown } | null;
      return value && (typeof value.active === 'string' || value.active === null) ? { active: value.active } : null;
    } catch { return null; }
  };
  const writeViewer = (active: string | null): void => {
    try { localStorage.setItem(storageKey(), JSON.stringify({ active })); unsaved = undefined; } catch { unsaved = { active }; }
  };

  /** Per-host cache of the last rendered list. Apply as initial before first paint on the next visit. */
  const listKey = (): string => `${LIST_KEY}:${deps.hostId()}`;
  const readList = (): ThemeApplyList | null => {
    try {
      const text = localStorage.getItem(listKey());
      if (!text || text.length > LIST_MAX_CHARS) return null;
      const value = JSON.parse(text) as ThemeApplyList | null;
      // Check structure only. theme-custom.ts validates variable names and values against the same table on application.
      return value && typeof value.revision === 'number' && typeof value.light === 'object' && value.light !== null
        && typeof value.dark === 'object' && value.dark !== null && typeof value.attrs === 'object' && value.attrs !== null ? { ...value, iconSet: 'regular' } : null;
    } catch { return null; }
  };
  /** Cache the list from the displayed snapshot. Clear it for no customization or above 24KB. A failed save simply leaves the default look on the next visit. */
  let savedStamp: string | null = null;
  const saveList = (snapshot: ThemeSnapshot): void => {
    try {
      const file = snapshot?.current ?? null;
      // Every read and write response passes here. Skip rebuilding, serializing and saving for the same host, theme ID and revision.
      const stamp = `${listKey()}|${file ? `${file.id}@${file.revision}` : ''}`;
      if (stamp === savedStamp) return;
      const text = file ? JSON.stringify(buildThemeApply(file, true)) : '';
      if (text && text.length <= LIST_MAX_CHARS) localStorage.setItem(listKey(), text);
      else localStorage.removeItem(listKey());
      savedStamp = stamp;
    } catch { /* Storage blocked or full. */ }
  };

  const sequenced = (): Promise<ThemeSnapshot> => {
    started += 1;
    const mine = started;
    return (deps.call('remote:theme-read', [null, readViewer()]) as Promise<ThemeSnapshot>).then(snapshot => {
      if (mine <= shown) throw new Error('superseded');
      shown = mine;
      saveList(snapshot);
      return snapshot;
    });
  };

  const refresh = (): void => {
    if (!listeners.size) return;
    sequenced().then(snapshot => {
      for (const listener of [...listeners]) listener(snapshot);
    }, () => undefined);
  };

  /** Another tab changed storage. A null key means it cleared all storage. */
  const onStorage = (event: StorageEvent): void => {
    if (event.storageArea !== localStorage || (event.key !== null && event.key !== storageKey())) return;
    external += 1;
    refresh();
  };

  const write = async (request: ThemeRequest, deadline?: number): Promise<ThemeResult> => {
    if (hasBytes(request)) return BAD_REQUEST;
    const { deadline: own, ...body } = request;
    const limit = deadline ?? own;
    // Assign the sequence at dispatch so a late write result cannot overwrite an applied later read, such as another tab's selection.
    started += 1;
    const mine = started;
    const before = readViewer();
    const seen = external;
    // Check installed fonts in this browser using the desktop helper. Calculate remaining time at dispatch after the check.
    const result = await sendWithFontCheck(body, typeof limit === 'number' ? limit : undefined, checked =>
      deps.call('remote:theme-request', [checked, before, typeof limit === 'number' ? Math.max(0, limit - Date.now()) : null]) as Promise<ThemeResult>);
    if (!result.ok) return result;
    // Preserve any other tab's choice made since dispatch. The host replies to this tab's consecutive writes in order.
    if (seen === external) {
      if (request.op === 'switch') writeViewer(request.themeId);
      else if (result.created) writeViewer(result.created.id);
      else if (request.op === 'delete' && before?.active === request.themeId) writeViewer(result.themeId ?? null);
    }
    const snapshot = result.snapshot;
    if (snapshot && mine > shown && seen === external) {
      shown = mine;
      saveList(snapshot);
      for (const listener of [...listeners]) listener(snapshot);
    } else if (snapshot) refresh(); // A competing tab selection or newer read won. Refetch once with the stored value in this rare race.
    return result;
  };

  const packageCall = (args: unknown[]) =>
    deps.call('remote:theme-package', args, { mutate: true, long: true }).catch((error: unknown): ThemePackageFailure => {
      const code = (error as { code?: unknown } | null)?.code;
      return { ok: false, code: code === 'unsupported' || code === 'pc-only' || code === 'view-only' ? 'unavailable' : 'internal' };
    });

  const exportThemeFile: NonNullable<WebThemeCustom['exportThemeFile']> = async themeId => {
    const result = await packageCall(['export', themeId]) as ThemePackageExportResult & { downloadId?: string; name?: string };
    if (!result.ok) return result;
    if (!result.downloadId || !result.name) return { ok: false, code: 'internal' };
    triggerBrowserDownload('/lair/web/download/' + encodeURIComponent(result.downloadId), result.name);
    return { ok: true };
  };

  const inspectThemeFile: NonNullable<WebThemeCustom['inspectThemeFile']> = async () => {
    const file = await deps.pickPackage?.();
    if (!file) return { ok: false, code: 'cancelled' };
    if (file.size > THEME_PACKAGE.inputBytes) return { ok: false, code: 'too-large' };
    if (!deps.canUsePackage?.()) return { ok: false, code: 'unavailable' };
    try {
      return await uploadThemePackage(file);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return { ok: false, code: code === 'too-large' ? code : code === 'unsupported' ? 'unavailable' : 'internal' };
    }
  };

  const importThemeFile: NonNullable<WebThemeCustom['importThemeFile']> = (id, name) =>
    packageCall(['import', id, name]) as Promise<ThemePackageImportResult>;
  const discardThemeImport: NonNullable<WebThemeCustom['discardThemeImport']> = id =>
    packageCall(['discard', id]) as Promise<{ ok: true } | ThemePackageFailure>;

  const custom: WebThemeCustom = {
    get exportThemeFile() { return deps.canUsePackage?.() ? exportThemeFile : undefined; },
    get inspectThemeFile() { return deps.canUsePackage?.() ? inspectThemeFile : undefined; },
    get importThemeFile() { return deps.canUsePackage?.() ? importThemeFile : undefined; },
    get discardThemeImport() { return deps.canUsePackage?.() ? discardThemeImport : undefined; },
    // wireThemeCustom reads the cached list once before first paint. Without it, use defaults until the host responds.
    get initial(): ThemeApplyList | null { return readList(); },
    // With themeId, read once using that viewer without touching the stored selection, last list, read sequence or subscribers.
    read: options => (typeof options?.themeId === 'string'
      ? deps.call('remote:theme-read', [null, { active: options.themeId }]) as Promise<ThemeSnapshot>
      : sequenced()),
    request: request => write(request),
    pickThemeVideo: async () => ({ ok: false, code: 'unavailable' }),
    onChange: listener => {
      listeners.add(listener);
      if (listeners.size === 1) window.addEventListener('storage', onStorage);
      return () => {
        if (!listeners.delete(listener)) return;
        if (!listeners.size) {
          window.removeEventListener('storage', onStorage);
          shown = started;
        }
      };
    },
  };
  return { custom, refresh, write };
}
