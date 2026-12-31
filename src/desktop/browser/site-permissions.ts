import { randomUUID } from 'node:crypto';
import { browserNative, fileError } from './library-native';
import { StoredFileUnreadableError } from '../../backend/stored-file';
import { t } from '../../shared/i18n/desktop';
import { WireError, wire } from '../../shared/i18n/wire';
import { PREVIEW_SITE_PERMISSION_KINDS, type PreviewPermissionAnswer, type PreviewSitePermission, type PreviewSitePermissionKind } from '../../shared/preview-tab';

/**
 * Per-site device permissions use a single local store (browser-permissions.json)
 * and a prompt manager per browser for one-time grants, pending requests and partition generations.
 * The allowed and request handlers read memory only. Write to disk only on allow, block or removal decisions.
 */

type Kind = PreviewSitePermissionKind;
type Value = PreviewSitePermission['value'];

/** Map request permissions (mediaTypes for media) to kinds. Return null for unknown or unprompted permissions. */
export function kindsOfRequest(permission: string, mediaTypes?: readonly string[]): Kind[] | null {
  if (permission === 'media') {
    if (!mediaTypes?.length) return null;
    const kinds: Kind[] = [];
    for (const type of mediaTypes) {
      const kind: Kind | null = type === 'video' ? 'camera' : type === 'audio' ? 'microphone' : null;
      if (!kind) return null;
      if (!kinds.includes(kind)) kinds.push(kind);
    }
    return kinds;
  }
  // Chromium requests midiSysex even for navigator.requestMIDIAccess() without sysex (observed in Electron 44). Prompt and remember as MIDI.
  if (permission === 'midi' || permission === 'midiSysex') return ['midi'];
  return permission === 'geolocation' || permission === 'notifications' || permission === 'clipboard-read' ? [permission] : null;
}

/** Map a check permission (mediaType for media) to one kind, or null if unknown. */
export function kindOfCheck(permission: string, mediaType?: string): Kind | null {
  if (permission === 'media') return mediaType === 'video' ? 'camera' : mediaType === 'audio' ? 'microphone' : null;
  return kindsOfRequest(permission)?.[0] ?? null;
}

export interface SitePermissionStore {
  get(partition: string, origin: string, kind: Kind): Value | undefined;
  set(partition: string, origin: string, kind: Kind, value: Value): void;
  remove(partition: string, origin: string, kind: Kind): boolean;
  /** Forget all decisions for the partition when clearing site data. */
  clearPartition(partition: string): void;
  list(partition: string): PreviewSitePermission[];
}

interface StoredRow { partition: string; origin: string; kind: Kind; value: Value }
interface Lookup extends Omit<StoredRow, 'value'> { value: Value | '' }
interface Write { removed: boolean; failed: boolean; error: string }
interface Batch {
  stale: boolean; settle: boolean; changed: boolean;
  calls: Array<{ id: string; granted: boolean }>; writes: StoredRow[];
}

interface PermissionEntries {
  spOpen(dir: string, kinds: readonly Kind[]): object;
  spStatus(store: object): number;
  spPath(store: object): string;
  spGet(store: object, partition: string, origin: string, kind: Kind): Value | '';
  spSet(store: object, partition: string, origin: string, kind: Kind, value: Value): Write;
  spRemove(store: object, partition: string, origin: string, kind: Kind): Write;
  spClear(store: object, partition: string): Write;
  spList(store: object, partition: string): PreviewSitePermission[];
  spBroker(): object;
  spAllowed(state: object, request: PermissionRequest, saved: Lookup[]): boolean;
  spRequest(state: object, request: PermissionRequest, id: string, saved: Lookup[]): Batch;
  spQueries(state: object, tab: string): Lookup[];
  spSettle(state: object, tab: string, promptId: string, saved: Lookup[]): Batch;
  spAnswer(state: object, tab: string, id: string, answer: PreviewPermissionAnswer, saved: Lookup[]): Batch;
  spReset(state: object, tab: string, all: boolean, partition: string): Batch;
  spInvalidate(state: object, partition: string): string[];
  spForget(state: object, partition: string, origin: string, kind: Kind): void;
  spPrompt(state: object, tab: string): PermissionPrompt | null;
}

const stores = new Map<string, SitePermissionStore>();

/** One per data directory. Read once, consult memory thereafter and write atomically only on decisions. */
export function sitePermissionStore(dataDirectory: string, log: (line: string) => void = () => undefined): SitePermissionStore {
  const existing = stores.get(dataDirectory);
  if (existing) return existing;
  const native = browserNative<PermissionEntries>();
  const state = native.spOpen(dataDirectory, PREVIEW_SITE_PERMISSION_KINDS);
  const status = native.spStatus(state);
  if (status) {
    const { message } = new StoredFileUnreadableError(native.spPath(state));
    log(status === 1 ? `사이트 권한 기억을 읽지 못해 원본을 지키려고 저장하지 않아 · ${message}` : message);
  }
  function report(result: Write): Write {
    if (result.error) log(`사이트 권한 기억을 쓰지 못했어 · ${fileError(result.error)}`);
    return result;
  }
  const store: SitePermissionStore = {
    get: (partition, origin, kind) => native.spGet(state, partition, origin, kind) || undefined,
    set(partition, origin, kind, value) { report(native.spSet(state, partition, origin, kind, value)); },
    remove(partition, origin, kind) {
      const result = report(native.spRemove(state, partition, origin, kind));
      if (result.failed) throw new Error(t('desktop.browser.sitePermissionSaveFailed'));
      return result.removed;
    },
    clearPartition(partition) { report(native.spClear(state, partition)); },
    list: partition => native.spList(state, partition),
  };
  stores.set(dataDirectory, store);
  return store;
}

/** Request accepted by the shared gate in preview-browser.ts. partition is the tab's full partition string. */
export interface PermissionRequest { tabId: string; doc: number; partition: string; origin: string; kinds: Kind[] }
export interface PermissionPrompt { id: string; origin: string; kinds: Kind[] }

export interface PermissionBroker {
  /** Check memory for a persistent grant or a one-time grant for this tab and document. */
  allowed(request: PermissionRequest): boolean;
  /** Resolve remembered decisions or one-time grants immediately, otherwise queue a tab prompt. Call callback exactly once. */
  request(request: PermissionRequest, callback: (granted: boolean) => void): void;
  /** Accept only the current prompt ID and generation. Return false for late replies. */
  answer(tabId: string, id: string, answer: PreviewPermissionAnswer): boolean;
  /** On close, partition switch, suspension or main navigation, deny each pending tab request once and clear one-time grants. */
  reset(tabId: string): void;
  /** Clearing site data invalidates persistent decisions, one-time grants and pending partition requests. */
  invalidate(partition: string): void;
  prompt(tabId: string): PermissionPrompt | undefined;
  list(partition: string): PreviewSitePermission[];
  remove(partition: string, origin: string, kind: Kind): boolean;
}

export interface PermissionBrokerDeps {
  store: SitePermissionStore;
  /** The tab prompt changed. Resend tab information. */
  changed(tabId: string): void;
  log(line: string): void;
}

export function createPermissionBroker(deps: PermissionBrokerDeps): PermissionBroker {
  const { store } = deps;
  const native = browserNative<PermissionEntries>();
  const state = native.spBroker();
  const callbacks = new Map<string, (granted: boolean) => void>();

  // The injected store may be shared with another broker. Read its current answers for every decision.
  function lookup({ partition, origin, kind }: Omit<Lookup, 'value'>): Lookup {
    return { partition, origin, kind, value: store.get(partition, origin, kind) ?? '' };
  }
  function saved({ partition, origin, kinds }: PermissionRequest): Lookup[] {
    return kinds.map(kind => lookup({ partition, origin, kind }));
  }
  function queued(tab: string): Lookup[] { return native.spQueries(state, tab).map(lookup); }

  function deliver(tab: string, batch: Batch): void {
    if (batch.stale) throw new WireError(wire('wireExtra.browser.staleTarget'), undefined, 'stale');
    for (const row of batch.writes) store.set(row.partition, row.origin, row.kind, row.value);
    for (const { id, granted } of batch.calls) {
      const callback = callbacks.get(id);
      callbacks.delete(id);
      try { callback?.(granted); } catch (error) { deps.log(`사이트 권한 답을 돌려주지 못했어 · ${(error as Error)?.message ?? error}`); }
    }
    if (batch.settle) deliver(tab, native.spSettle(state, tab, randomUUID(), queued(tab)));
    if (batch.changed) deps.changed(tab);
  }

  return {
    allowed: request => native.spAllowed(state, request, saved(request)),
    request(request, callback) {
      const id = randomUUID();
      const batch = native.spRequest(state, request, id, saved(request));
      callbacks.set(id, callback);
      deliver(request.tabId, batch);
    },
    answer(tabId, id, answer) {
      deliver(tabId, native.spAnswer(state, tabId, id, answer, queued(tabId)));
      return true;
    },
    reset(tabId) { deliver(tabId, native.spReset(state, tabId, true, '')); },
    invalidate(partition) {
      const tabs = native.spInvalidate(state, partition);
      store.clearPartition(partition);
      for (const tab of tabs) deliver(tab, native.spReset(state, tab, false, partition));
    },
    prompt: tabId => native.spPrompt(state, tabId) ?? undefined,
    list: partition => store.list(partition),
    remove(partition, origin, kind) {
      native.spForget(state, partition, origin, kind);
      return store.remove(partition, origin, kind);
    },
  };
}
