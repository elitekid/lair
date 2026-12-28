import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readStoredJson, StoredFileUnreadableError } from '../../backend/stored-file';
import { t } from '../../shared/i18n/desktop';
import { WireError, wire } from '../../shared/i18n/wire';
import { PREVIEW_SITE_PERMISSION_KINDS, type PreviewPermissionAnswer, type PreviewSitePermission, type PreviewSitePermissionKind } from '../../shared/preview-tab';

/**
 * Per-site device permissions use a single local store (browser-permissions.json)
 * and a prompt manager per browser for one-time grants, pending requests and partition generations.
 * The allowed and request handlers read memory only. Write to disk only on allow, block or removal decisions.
 */

const FILE_NAME = 'browser-permissions.json';
const WAITING_LIMIT = 20;

type Kind = PreviewSitePermissionKind;
type Value = PreviewSitePermission['value'];

const isKind = (value: unknown): value is Kind => typeof value === 'string' && (PREVIEW_SITE_PERMISSION_KINDS as readonly string[]).includes(value);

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

const stores = new Map<string, SitePermissionStore>();

/** One per data directory. Read once, consult memory thereafter and write atomically only on decisions. */
export function sitePermissionStore(dataDirectory: string, log: (line: string) => void = () => undefined): SitePermissionStore {
  const existing = stores.get(dataDirectory);
  if (existing) return existing;
  const filePath = join(dataDirectory, FILE_NAME);
  const rows = new Map<string, StoredRow>();
  const keyOf = (partition: string, origin: string, kind: Kind): string => `${partition}\n${origin}\n${kind}`;
  /** The existing file is unreadable or damaged. Decisions stay in memory and the file is never replaced. */
  let broken = false;
  try {
    const stored = readStoredJson(filePath);
    if (stored !== undefined) {
      const raw = stored as { version?: unknown; entries?: unknown } | null;
      if (raw?.version === 1 && Array.isArray(raw.entries)) {
        for (const item of raw.entries as Array<Partial<StoredRow> | null>) {
          if (item && typeof item.partition === 'string' && typeof item.origin === 'string' && isKind(item.kind) && (item.value === 'allow' || item.value === 'block')) {
            const key = keyOf(item.partition, item.origin, item.kind);
            if (rows.has(key)) broken = true;
            rows.set(key, { partition: item.partition, origin: item.origin, kind: item.kind, value: item.value });
          } else broken = true;
        }
      } else broken = true;
      if (broken) log(new StoredFileUnreadableError(filePath).message);
    }
  } catch (error) {
    broken = true;
    log(`사이트 권한 기억을 읽지 못해 원본을 지키려고 저장하지 않아 · ${(error as Error)?.message ?? error}`);
  }
  /** Return true on save. Log failures and return false (checked only for removal). Refuse to replace a broken file. */
  const save = (): boolean => {
    if (broken) return false;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const temporary = `${filePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, entries: [...rows.values()] }), { mode: 0o600 });
      renameSync(temporary, filePath);
      return true;
    } catch (error) {
      log(`사이트 권한 기억을 쓰지 못했어 · ${(error as Error)?.message ?? error}`);
      return false;
    }
  };
  const store: SitePermissionStore = {
    get: (partition, origin, kind) => rows.get(keyOf(partition, origin, kind))?.value,
    set(partition, origin, kind, value) {
      rows.set(keyOf(partition, origin, kind), { partition, origin, kind, value });
      save();
    },
    remove(partition, origin, kind) {
      const key = keyOf(partition, origin, kind);
      const row = rows.get(key);
      if (!row) return false;
      rows.delete(key);
      if (!save()) {
        // Restore the in-memory row and throw on save failure to avoid reporting success.
        rows.set(key, row);
        throw new Error(t('desktop.browser.sitePermissionSaveFailed'));
      }
      return true;
    },
    clearPartition(partition) {
      let removed = false;
      for (const [key, row] of rows) if (row.partition === partition) { rows.delete(key); removed = true; }
      if (removed) save();
    },
    list: partition => [...rows.values()].filter(row => row.partition === partition).map(row => ({ origin: row.origin, kind: row.kind, value: row.value })),
  };
  stores.set(dataDirectory, store);
  return store;
}

/** Request accepted by the shared gate in preview-browser.ts. partition is the tab's full partition string. */
export interface PermissionRequest { tabId: string; doc: number; partition: string; origin: string; kinds: Kind[] }
export interface PermissionPrompt { id: string; origin: string; kinds: Kind[] }

interface Waiter { request: PermissionRequest; gen: number; callback: (granted: boolean) => void }
interface Active { id: string; gen: number; partition: string; doc: number; origin: string; kinds: Kind[]; key: string }
interface Queue { waiters: Waiter[]; prompt: Active | null }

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
  /** Permission generation per partition, incremented on each site data clear. */
  const generations = new Map<string, number>();
  const generationOf = (partition: string): number => generations.get(partition) ?? 0;
  /** Tab → "partition\ndocument\norigin\nkind" → partition generation at grant time. */
  const once = new Map<string, Map<string, number>>();
  const queues = new Map<string, Queue>();
  const onceKey = (partition: string, doc: number, origin: string, kind: Kind): string => `${partition}\n${doc}\n${origin}\n${kind}`;

  type Decision = { result: 'allow' | 'block' } | { result: 'ask'; kinds: Kind[] };
  function decide(request: PermissionRequest, gen: number): Decision {
    const undecided: Kind[] = [];
    for (const kind of request.kinds) {
      const stored = store.get(request.partition, request.origin, kind);
      if (stored === 'block') return { result: 'block' };
      if (stored === 'allow' || once.get(request.tabId)?.get(onceKey(request.partition, request.doc, request.origin, kind)) === gen) continue;
      undecided.push(kind);
    }
    return undecided.length ? { result: 'ask', kinds: undecided } : { result: 'allow' };
  }
  const askKey = (request: PermissionRequest, kinds: Kind[]): string => `${request.partition}\n${request.origin}\n${kinds.join(',')}`;
  const callOnce = (callback: (granted: boolean) => void): ((granted: boolean) => void) => {
    let called = false;
    return granted => {
      if (called) return;
      called = true;
      try { callback(granted); } catch (error) { deps.log(`사이트 권한 답을 돌려주지 못했어 · ${(error as Error)?.message ?? error}`); }
    };
  };

  /** Reevaluate the queue, answer resolved requests and prompt for the first remaining request. */
  function settle(tabId: string): void {
    const queue = queues.get(tabId);
    if (!queue) return;
    const answers: Array<() => void> = [];
    const remaining: Array<{ waiter: Waiter; key: string; kinds: Kind[] }> = [];
    for (const waiter of queue.waiters) {
      const gen = generationOf(waiter.request.partition);
      if (waiter.gen !== gen) { answers.push(() => waiter.callback(false)); continue; }
      const decision = decide(waiter.request, gen);
      if (decision.result === 'ask') remaining.push({ waiter, key: askKey(waiter.request, decision.kinds), kinds: decision.kinds });
      else answers.push(() => waiter.callback(decision.result === 'allow'));
    }
    queue.waiters = remaining.map(item => item.waiter);
    const before = queue.prompt;
    const head = remaining[0];
    if (!head) queue.prompt = null;
    else if (!before || !remaining.some(item => item.key === before.key)) {
      queue.prompt = { id: randomUUID(), gen: head.waiter.gen, partition: head.waiter.request.partition, doc: head.waiter.request.doc, origin: head.waiter.request.origin, kinds: head.kinds, key: head.key };
    }
    if (!queue.prompt) queues.delete(tabId);
    for (const answerWaiter of answers) answerWaiter();
    if (before?.id !== queue.prompt?.id) deps.changed(tabId);
  }

  return {
    allowed: request => decide(request, generationOf(request.partition)).result === 'allow',
    request(request, callback) {
      const gen = generationOf(request.partition);
      const done = callOnce(callback);
      const decision = decide(request, gen);
      if (decision.result !== 'ask') { done(decision.result === 'allow'); return; }
      let queue = queues.get(request.tabId);
      if (queue && queue.waiters.length >= WAITING_LIMIT) { done(false); return; }
      if (!queue) { queue = { waiters: [], prompt: null }; queues.set(request.tabId, queue); }
      queue.waiters.push({ request, gen, callback: done });
      settle(request.tabId);
    },
    answer(tabId, id, answer) {
      const queue = queues.get(tabId);
      const prompt = queue?.prompt;
      if (!queue || !prompt || prompt.id !== id || prompt.gen !== generationOf(prompt.partition)) {
        throw new WireError(wire('wireExtra.browser.staleTarget'), undefined, 'stale');
      }
      if (answer === 'allow' || answer === 'block') {
        for (const kind of prompt.kinds) store.set(prompt.partition, prompt.origin, kind, answer);
      } else if (answer === 'once') {
        const marks = once.get(tabId) ?? new Map<string, number>();
        once.set(tabId, marks);
        for (const kind of prompt.kinds) marks.set(onceKey(prompt.partition, prompt.doc, prompt.origin, kind), prompt.gen);
      } else {
        // Deny only requests tied to this prompt without storing a decision. Keep prompt so settle detects the change and resends tab info.
        const refused: Waiter[] = [];
        queue.waiters = queue.waiters.filter(waiter => {
          const decision = decide(waiter.request, waiter.gen);
          if (decision.result === 'ask' && askKey(waiter.request, decision.kinds) === prompt.key) { refused.push(waiter); return false; }
          return true;
        });
        for (const waiter of refused) waiter.callback(false);
      }
      settle(tabId);
      return true;
    },
    reset(tabId) {
      once.delete(tabId);
      const queue = queues.get(tabId);
      if (!queue) return;
      queues.delete(tabId);
      for (const waiter of queue.waiters) waiter.callback(false);
      if (queue.prompt) deps.changed(tabId);
    },
    invalidate(partition) {
      generations.set(partition, generationOf(partition) + 1);
      store.clearPartition(partition);
      for (const [tabId, queue] of [...queues]) {
        if (!queue.waiters.some(waiter => waiter.request.partition === partition)) continue;
        const refused = queue.waiters.filter(waiter => waiter.request.partition === partition);
        queue.waiters = queue.waiters.filter(waiter => waiter.request.partition !== partition);
        if (queue.prompt?.partition === partition) queue.prompt = null;
        for (const waiter of refused) waiter.callback(false);
        settle(tabId);
        deps.changed(tabId);
      }
    },
    prompt(tabId) {
      const prompt = queues.get(tabId)?.prompt;
      return prompt ? { id: prompt.id, origin: prompt.origin, kinds: [...prompt.kinds] } : undefined;
    },
    list: partition => store.list(partition),
    remove(partition, origin, kind) {
      // Revoke matching partition/origin/kind grants across tabs even without a saved decision. Revoke before handling storage errors.
      const suffix = `\n${origin}\n${kind}`;
      const prefix = `${partition}\n`;
      for (const marks of once.values()) {
        for (const key of [...marks.keys()]) if (key.startsWith(prefix) && key.endsWith(suffix)) marks.delete(key);
      }
      return store.remove(partition, origin, kind);
    },
  };
}
