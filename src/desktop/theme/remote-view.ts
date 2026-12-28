/**
 * Host theme view for windows connected to another computer.
 * Connected windows list both local and host themes. Either selection applies only to windows viewing that host.
 * Keep one selection per host, like the web workspace viewer, preserving both computers' active themes.
 * Route edits to the viewed host theme to its host. Keep theme creation and target backgrounds local.
 * Cache one snapshot per host to merge local changes offline. Persist only the selection and its theme file
 * so first paint and first read agree after restart, even before reconnecting.
 */
import { rename, writeFile } from 'node:fs/promises';
import { readStoredJson, StoredFileUnreadableError } from '../../backend/stored-file';
import { buildThemeApply } from '../../logic/theme-apply';
import { isThemeId } from '../../logic/theme-values';
import { requireAssets } from '../assets-native';
import { THEME_HOST_REQUEST_MAX_MS, type ThemeApplyList, type ThemeRequest, type ThemeResult, type ThemeSnapshot } from '../../shared/theme-catalog';

type HostCall = (channel: string, args: unknown[], options: { mutate: boolean; long?: boolean }) => Promise<unknown>;

export interface ThemeRemoteViewDeps {
  /** Selection file in the data directory. */
  file: string;
  /** Host connection call or null when disconnected. */
  callOf(hostId: string): HostCall | null;
  /** Host name and connection status, or null for an unregistered host. */
  hostOf(hostId: string): { name: string; connected: boolean } | null;
  /** Latest local store snapshot, read on a cache miss. */
  local(active?: string | null): Promise<ThemeSnapshot>;
  /** Send the merged snapshot to windows viewing this host. */
  sendTo(hostId: string, snapshot: ThemeSnapshot): void;
  /** Target IDs with open windows, possibly including 'local'. */
  shownTargets(): string[];
  log(line: string): void;
}

/** current holds the last received theme file or null. Use it while disconnected and after restart. */
interface Saved { source: 'local' | 'host'; active: string | null; current: ThemeSnapshot['current'] }
/** A null cached snapshot indicates a host without connected-window theme reads (older or server builds). */
interface HostEntry { snapshot: ThemeSnapshot | null; sequence: number }

// Four Pruv-generated slots per request indexed by target reset and explicit theme selection.
// 0 local, 1 viewed side, 2 side owning the specified theme.
const viewRoutes = {
  "set": "1212", "background": "1111", "target-background": "0000", "target-forget": "0000",
  "undo": "1100", "reset": "1111", "create": "0000", "switch": "0000",
  "rename": "2222", "delete": "2222", "icons": "1212", "scene": "1212"
} satisfies Record<ThemeRequest['op'], string>;

// Pruv tables for saving, responding and selecting views. Leftmost conditions are high bits.
const savedView = '0000000000003434001212120000343400003434000034340000343400003434';
const viewAccept = '11100000';
const viewSettle = '0000000000001102';
const viewPick = '0433043322221111';
const viewSwitch = '00000000111122441344134413441344';

const FILE_FORMAT = 3;
/** Hide the group when the host lacks support (rejected on older builds, pc-only on servers). Keep cached data on other failures such as disconnects and timeouts. */
const UNSUPPORTED_CODES: ReadonlySet<string> = new Set(['rejected', 'invalid-args', 'pc-only', 'unsupported', 'unknown-action']);
const codeOf = (error: unknown): string | null => { const code = (error as { code?: unknown } | null)?.code; return typeof code === 'string' ? code : null; };
const unreachable: ThemeResult = { ok: false, code: 'host-unreachable' };

export function createThemeRemoteView(deps: ThemeRemoteViewDeps) {
  const views = new Map<string, Saved>();
  const hosts = new Map<string, HostEntry>();
  const switching = new Map<string, Promise<ThemeResult>>();
  const selectionEpochs = new Map<string, number>();
  let readSequence = 0;
  let loaded: Promise<void> | null = null;
  let writing: Promise<void> = Promise.resolve();

  /** False once the saved file was not read in full. Saving would then replace selections that were never loaded. */
  let complete = true;
  const incomplete = (): void => {
    complete = false;
    void new StoredFileUnreadableError(deps.file);
  };

  const load = (): Promise<void> => (loaded ??= Promise.resolve().then(() => {
    const raw = readStoredJson(deps.file);
    if (raw === undefined) return;
    const parsed = raw as { format?: unknown; hosts?: Record<string, { source?: unknown; active?: unknown; current?: unknown }> } | null;
    // Format 1 is discarded on purpose.
    if (parsed?.format === 1) return;
    if (!parsed || (parsed.format !== 2 && parsed.format !== FILE_FORMAT) || !parsed.hosts || typeof parsed.hosts !== 'object' || Array.isArray(parsed.hosts)) { incomplete(); return; }
    for (const [hostId, item] of Object.entries(parsed.hosts)) {
      if (parsed.format === 2 && item == null) { incomplete(); break; }
      const active = item?.active;
      const body = item?.current;
      const matching = !!body && typeof body === 'object' && (body as { id?: unknown }).id === active;
      const row = Number(parsed.format === 2) * 32 + Number(item?.source === 'local') * 16 + Number(item?.source === 'host') * 8
        + Number(isThemeId(active)) * 4 + Number(active === null) * 2 + Number(matching);
      const choice = Number(savedView[row]);
      if (choice === 0) {
        // A skipped row without any selected theme loses nothing.
        if (active !== null) incomplete();
        continue;
      }
      const current = choice % 2 === 0 ? body as ThemeSnapshot['current'] : null;
      views.set(hostId, { source: choice <= 2 ? 'local' : 'host', active: active as string | null, current });
    }
  }).catch(() => { complete = false; }));

  /** Run only after changes. Wait for prior writes, then write a temporary file and rename it. */
  function save(): void {
    const body = JSON.stringify({ format: FILE_FORMAT, hosts: Object.fromEntries(views) });
    writing = writing.then(async () => {
      const temp = `${deps.file}.tmp`;
      await writeFile(temp, body, 'utf8');
      await rename(temp, deps.file);
    }).catch(error => deps.log(`연결 창 테마 보기를 저장하지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
  }

  function setView(hostId: string, next: Saved | undefined): void {
    if (!complete) return;
    const before = views.get(hostId);
    const same = before?.source === next?.source && before?.active === next?.active;
    const stale = same && (before?.current?.revision ?? -1) >= (next?.current?.revision ?? -1);
    if (viewAccept[Number(same) * 2 + Number(stale)] === '0') return;
    if (next) views.set(hostId, next);
    else views.delete(hostId);
    save();
  }

  /** Keep local theme IDs out of host requests. */
  function hostedActive(hostId: string): string | null {
    const view = views.get(hostId);
    return view?.source === 'host' ? view.active : null;
  }

  /** Prevent late responses and older revisions of the same theme from overwriting the latest view. */
  function rememberHost(hostId: string, sequence: number, snapshot: ThemeSnapshot | null): boolean {
    const entry = hosts.get(hostId);
    const before = entry?.snapshot?.current;
    const next = snapshot?.current;
    const late = !!entry && sequence < entry.sequence;
    const same = !!before && !!next && before.id === next.id;
    const older = !late && same && before.revision > next.revision;
    if (viewAccept[Number(late) * 4 + Number(same) * 2 + Number(older)] === '0') return false;
    hosts.set(hostId, { sequence, snapshot });
    return true;
  }

  /** Fetch and cache the host snapshot for the viewed theme. Retain previous data if disconnected or the request fails. */
  async function refresh(hostId: string): Promise<void> {
    const call = deps.callOf(hostId);
    if (!call || !deps.hostOf(hostId)?.connected) return;
    const viewer = { active: hostedActive(hostId) };
    const sequence = ++readSequence;
    try {
      const snapshot = await call('remote:theme-read', [null, viewer], { mutate: false }) as ThemeSnapshot | null;
      if (!snapshot || !Array.isArray(snapshot.themes)) { rememberHost(hostId, sequence, null); return; }
      if (rememberHost(hostId, sequence, snapshot) && viewer.active === hostedActive(hostId)) settleView(hostId, snapshot);
    } catch (error) {
      if (UNSUPPORTED_CODES.has(codeOf(error) ?? '')) rememberHost(hostId, sequence, null);
      else deps.log(`연결한 컴퓨터 테마를 읽지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Clear the selection if the theme disappeared from the host list. Otherwise synchronize applied values. */
  function settleView(hostId: string, snapshot: ThemeSnapshot): void {
    const viewed = hostedActive(hostId);
    // Preserve the selection through host read failures such as load-failed, even with an empty list, so it returns on recovery.
    const healthy = snapshot.status === 'ok';
    const listed = !!viewed && healthy && snapshot.themes.some(entry => entry.id === viewed);
    const step = viewSettle[Number(!!viewed) * 8 + Number(healthy) * 4 + Number(listed) * 2 + Number(snapshot.current?.id === viewed)];
    if (step === '1') setView(hostId, undefined);
    else if (step === '2') setView(hostId, { source: 'host', active: viewed, current: snapshot.current });
  }

  /** Merge both computers' lists with the saved selection. */
  async function compose(local: ThemeSnapshot, hostId: string): Promise<ThemeSnapshot> {
    const host = deps.hostOf(hostId);
    const snapshot = hosts.get(hostId)?.snapshot;
    const saved = views.get(hostId);
    const viewed = saved?.active ?? null;
    let viewing: Pick<ThemeSnapshot, 'active' | 'current' | 'historyCount'> | undefined;
    if (saved) {
      const here = saved.source === 'local';
      const missing = here && !!viewed && local.status === 'ok' && !local.themes.some(entry => entry.id === viewed);
      const fresh = !here && snapshot?.current?.id === viewed && snapshot.current.revision >= (saved.current?.revision ?? -1);
      const pick = viewPick[Number(here) * 8 + Number(missing) * 4 + Number(fresh) * 2 + Number(!!saved.current)];
      if (pick === '1') {
        setView(hostId, { source: 'local', active: null, current: null });
        viewing = { active: null, current: null, historyCount: 0 };
      } else if (pick === '2') {
        const selected = viewed === local.active ? local : await deps.local(viewed);
        if (views.get(hostId) !== saved) return compose(await deps.local(), hostId);
        viewing = { active: selected.active, current: selected.current, historyCount: selected.historyCount };
        if (selected.active === viewed && selected.status === 'ok') setView(hostId, { source: 'local', active: viewed, current: selected.current });
      } else if (pick === '3') viewing = snapshot!;
      else if (pick === '4') viewing = { active: viewed, current: saved.current, historyCount: 0 };
    }
    const themes = [...local.themes];
    if (host?.connected && snapshot?.themes.length) {
      const localIds = local.themes.map(entry => entry.id);
      const rows = requireAssets().remoteRows(localIds, snapshot.themes.map(entry => entry.id));
      for (const index of rows) themes.push({ ...snapshot.themes[index], remote: true });
    }
    return {
      ...local,
      themes,
      ...(viewing ? { active: viewing.active, current: viewing.current, historyCount: viewing.historyCount } : {}),
      ...(host && (snapshot !== null || !host.connected) ? { remoteHost: { name: host.name, reachable: host.connected && snapshot !== undefined } } : {}),
    };
  }

  /** Send the current merged snapshot to windows viewing this host. */
  async function push(hostId: string, local?: ThemeSnapshot): Promise<ThemeSnapshot> {
    const snapshot = await compose(local ?? await deps.local(), hostId);
    deps.sendTo(hostId, snapshot);
    return snapshot;
  }

  /** Identify remote rows by theme ID. Local IDs take precedence on collisions, as in the list. */
  function isHosted(hostId: string, local: ThemeSnapshot, id: string): boolean {
    return !local.themes.some(entry => entry.id === id)
      && Boolean(hosts.get(hostId)?.snapshot?.themes.some(entry => entry.id === id));
  }

  /** Decide whether to route to the host. Target backgrounds, their resets and new themes always stay local. */
  function goesToHost(hostId: string, request: ThemeRequest, local: ThemeSnapshot): boolean {
    const id = 'themeId' in request ? request.themeId : undefined;
    const targets = request.op === 'undo' && request.of === 'targets';
    const index = Number(targets) * 2 + Number(typeof id === 'string');
    const route = typeof request.op === 'string' && Object.hasOwn(viewRoutes, request.op) ? viewRoutes[request.op][index] : '1';
    if (route === '0') return false;
    if (route === '2') return typeof id === 'string' && isHosted(hostId, local, id);
    return views.get(hostId)?.source === 'host';
  }

  async function toHost(hostId: string, request: ThemeRequest): Promise<ThemeResult> {
    const call = deps.callOf(hostId);
    if (!call || !deps.hostOf(hostId)?.connected) return unreachable;
    const { deadline, ...body } = request;
    const remaining = typeof deadline === 'number' && Number.isFinite(deadline) ? Math.max(deadline - Date.now(), 0) : THEME_HOST_REQUEST_MAX_MS;
    let result: ThemeResult;
    // Allow a longer initial wait for the host to move a background video and extract its first frame.
    const before = views.get(hostId);
    const sequence = ++readSequence;
    const long = body.op === 'background' && body.media === 'video' && Boolean(body.assetId);
    try { result = await call('remote:theme-request', [body, { active: hostedActive(hostId) }, remaining], { mutate: true, long }) as ThemeResult; } catch { return unreachable; }
    if (!result || typeof result !== 'object') return unreachable;
    if (result.snapshot) {
      const snapshot = result.snapshot;
      if (rememberHost(hostId, sequence, snapshot) && before?.source === 'host' && views.get(hostId) === before) settleView(hostId, snapshot);
    }
    return result.snapshot ? { ...result, snapshot: await push(hostId) } : result;
  }

  async function switchView(hostId: string, themeId: string | null): Promise<ThemeResult> {
    if (themeId !== null && !isThemeId(themeId)) return { ok: false, code: 'unknown-theme' };
    // The selection cannot be saved, so report the failure instead of success.
    if (!complete) return { ok: false, code: 'load-failed' };
    if (!hosts.has(hostId)) await refresh(hostId);
    const local = await deps.local();
    if (themeId === null || local.themes.some(entry => entry.id === themeId)) {
      const selected = themeId === local.active ? local : await deps.local(themeId);
      if (selected.active !== themeId || (themeId !== null && !selected.current)) return { ok: false, code: 'load-failed' };
      setView(hostId, { source: 'local', active: themeId, current: selected.current });
      return { ok: true, themeId, snapshot: await push(hostId, local) };
    }
    if (!hosts.get(hostId)?.snapshot?.themes.some(entry => entry.id === themeId)) return { ok: false, code: 'unknown-theme' };
    const call = deps.callOf(hostId);
    if (!call || !deps.hostOf(hostId)?.connected) return unreachable;
    // Switch only after reading the selected theme and receiving its file. Preserve the previous view on failure.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sequence = ++readSequence;
      let snapshot: ThemeSnapshot | null;
      try { snapshot = await call('remote:theme-read', [null, { active: themeId }], { mutate: false }) as ThemeSnapshot | null; } catch { return unreachable; }
      if (!snapshot || !Array.isArray(snapshot.themes)) return unreachable;
      const accepted = rememberHost(hostId, sequence, snapshot);
      const latest = accepted ? snapshot : hosts.get(hostId)?.snapshot;
      const listed = !accepted && !!latest?.themes.some(theme => theme.id === themeId);
      const step = viewSwitch[Number(accepted) * 16 + Number(!!latest) * 8 + Number(listed) * 4
        + Number(latest?.current?.id === themeId) * 2 + Number(latest?.status === 'load-failed')];
      if (step === '0') return unreachable;
      if (step === '1') return { ok: false, code: 'unknown-theme' };
      if (step === '2') continue;
      if (step === '3') return { ok: false, code: 'load-failed' };
      setView(hostId, { source: 'host', active: themeId, current: latest!.current });
      return { ok: true, themeId, snapshot: await push(hostId) };
    }
    return unreachable;
  }

  return {
    ready: load,
    /** First-paint values for new windows viewing a host theme. Return undefined to use local values otherwise. */
    windowApply(hostId: string): ThemeApplyList | null | undefined {
      const saved = views.get(hostId);
      return saved ? saved.current ? buildThemeApply(saved.current) : null : undefined;
    },
    /** Read the host once and merge for a connected window. */
    async read(hostId: string): Promise<ThemeSnapshot> {
      await load();
      await refresh(hostId);
      return compose(await deps.local(), hostId);
    },
    /** One-off AI read with a host theme selected. Return null for other IDs so the local store handles them. */
    async readAs(hostId: string, themeId: string): Promise<ThemeSnapshot | null> {
      await load();
      if (!hosts.has(hostId)) await refresh(hostId);
      const call = deps.callOf(hostId);
      if (!call || !isHosted(hostId, await deps.local(), themeId)) return null;
      const snapshot = await call('remote:theme-read', [null, { active: themeId }], { mutate: false }) as ThemeSnapshot;
      return { ...await compose(await deps.local(), hostId), active: snapshot.active, current: snapshot.current, historyCount: snapshot.historyCount };
    },
    /**
     * Return the result for host or window-only writes and null for requests handled by the local store.
     * Activating a host theme changes only the window's selection without writing to the host.
     */
    async request(hostId: string, request: ThemeRequest): Promise<ThemeResult | null> {
      await load();
      if (!request || typeof request !== 'object') return null;
      if (request.op === 'switch') {
        selectionEpochs.set(hostId, (selectionEpochs.get(hostId) ?? 0) + 1);
        const pending = (switching.get(hostId) ?? Promise.resolve()).catch(() => undefined).then(() => switchView(hostId, request.themeId));
        switching.set(hostId, pending);
        try { return await pending; }
        finally { if (switching.get(hostId) === pending) switching.delete(hostId); }
      }
      if (!hosts.has(hostId)) await refresh(hostId);
      return goesToHost(hostId, request, await deps.local()) ? toHost(hostId, request) : null;
    },
    localViewer(hostId: string): { active: string | null } | null {
      const saved = views.get(hostId);
      return saved?.source === 'local' ? { active: saved.active } : null;
    },
    selection: (hostId: string): Saved | undefined => views.get(hostId),
    selectionEpoch: (hostId: string): number => selectionEpochs.get(hostId) ?? 0,
    /** Select a new theme only on the originating target. Broadcast changes to local themes to everyone. */
    async localDone(hostId: string, result: ThemeResult, selectionEpoch: number): Promise<ThemeResult> {
      if (!result.snapshot) return result;
      if (result.created && selectionEpoch === (selectionEpochs.get(hostId) ?? 0)) {
        setView(hostId, { source: 'local', active: result.created.id, current: result.snapshot.current });
        return { ...result, snapshot: await push(hostId) };
      }
      return { ...result, snapshot: await compose(await deps.local(), hostId) };
    },
    localChanged(local: ThemeSnapshot): void {
      for (const hostId of new Set(deps.shownTargets())) {
        if (hostId !== 'local') void push(hostId, local).catch(error => deps.log(String(error)));
      }
    },
    /** On host theme or connection changes, refresh and broadcast only if windows are viewing that host. */
    hostChanged(hostId: string): void {
      if (!deps.shownTargets().includes(hostId)) return;
      void load().then(() => refresh(hostId)).then(() => push(hostId)).catch(error => deps.log(`연결 창 테마를 다시 보내지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
    },
  };
}
