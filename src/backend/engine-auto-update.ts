// Schedule automatic updates, deferrals and retries. When enabled, force a latest-version check for each engine every six hours.
// Start individual updates for idle engines with a newer version and source.update.by set to app. Update independent engines concurrently.
// Inject only required functions and values, including the starter, without importing requests/engines.ts or accepting entire service or settings objects.
// Keep state in memory only. Send no notifications.
import { ENGINE_IDS, type EngineId, type EngineUpdateNote } from '../shared/contracts';
import type { EngineAutoUpdateItem, EngineAutoUpdateView } from '../shared/engine-setup-types';
import { wireOf } from '../shared/i18n/wire';

/** Latest-version check interval. */
export const AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Delay the first check so startup engine status checks can finish first. */
const STARTUP_DELAY_MS = 5 * 60 * 1000;
/** Delay before checking after enablement. */
const SOON_MS = 1000;
/** After this many consecutive failures for one version, wait for a newer release. */
const MAX_FAILURES = 2;
/** Recheck engines deferred by use or installation frequently. Retained connections suppress child-count notifications at turn end, so poll briefly to update promptly. Each pass only counts per engine. */
const RETRY_MS = 5 * 1000;
/**
 * Result keys classified as files in use by classifyUpdateFailure in engine-install. Defer these updates.
 * permission covers EACCES and EPERM. Defer only on Windows, where locked binaries can yield EPERM. Count actual permission failures elsewhere.
 */
const HELD_KEYS: ReadonlySet<string> = new Set(['wireEngine.update.busy', ...(process.platform === 'win32' ? ['wireEngine.update.permission'] : [])]);

/** The key of a result's reason, also when a fallback note wraps it. */
export function reasonKeyOf(note: EngineUpdateNote | undefined): string | undefined {
  return note?.textI18n && String(note.textI18n.args?.of ?? note.textI18n.key);
}

export interface EngineAutoUpdateDeps {
  /** Saved settings. Treat engines missing from engines as enabled. */
  settings(): { on: boolean; engines: Partial<Record<EngineId, boolean>> };
  /** Whether the engine is enabled for use. */
  engineOn(id: EngineId): boolean;
  /** Installation source's update method (by), comparison (compare) and latest version. */
  read(id: EngineId): { by?: string; compare?: string; latest?: string };
  /** Engines sharing an installation channel cannot update concurrently. Independent installers return undefined. */
  lane(id: EngineId): string | undefined;
  /** Reread the installed version in case a terminal updated it while waiting. Return success as a boolean without throwing. */
  recheck(id: EngineId): Promise<boolean>;
  /** Refresh installed and latest versions. force bypasses the cache. Never throw on failure. */
  fillSource(id: EngineId, force: boolean): Promise<void>;
  /** Reserve and immediately start one update. Throw if unable to start. done resolves after the entire process finishes. */
  begin(id: EngineId): { jobId: string; done: Promise<void> };
  /** Cancel a started update. Throw if the installer is changing files. */
  cancel(id: EngineId, jobId: string): void;
  /** Last update result line for this engine. */
  note(id: EngineId): EngineUpdateNote | undefined;
  /** Whether this engine is installing, updating or checking installation prerequisites. */
  busy(id: EngineId): boolean;
  /** Whether an update of all engines is running. */
  batchActive(): boolean;
  /** Active turns and terminals using this engine, excluding connections retained after turn completion. */
  childCount(id: EngineId): number;
  /** Subscribe to engine child-count changes. Call the returned function to unsubscribe. */
  onChildren(listener: (id: EngineId) => void): () => void;
  closing(): boolean;
  now(): number;
  changed(): void;
}

export function createEngineAutoUpdate(deps: EngineAutoUpdateDeps) {
  /** Per-engine UI state. */
  const items = new Map<EngineId, EngineAutoUpdateItem>();
  /** Engines selected for update and waiting for idle time. */
  const waiting = new Set<EngineId>();
  /** Consecutive failures for the same version, excluding deferrals. */
  const failures = new Map<EngineId, { version: string; count: number }>();
  /** Engines eligible under previous settings. Check sooner if any become eligible. */
  let activeBefore = new Set<EngineId>();
  let timer: NodeJS.Timeout | undefined;
  /** Keep a recheck timer only while deferred engines are waiting. */
  let retry: NodeJS.Timeout | undefined;
  let unlisten: (() => void) | undefined;
  let stopped = false;
  let checking = false;
  /** Track updates from the preflight check through completion. */
  const running = new Map<EngineId, { id: EngineId; jobId?: string }>();
  let lastCheckAt: number | undefined;
  let nextCheckAt: number | undefined;

  const wanted = (id: EngineId): boolean => {
    const setting = deps.settings();
    return setting.on && setting.engines[id] !== false;
  };
  /** Require global and per-engine updates enabled, engine use enabled, app-managed updates and a newer version. */
  const eligible = (id: EngineId): boolean => {
    if (!wanted(id) || !deps.engineOn(id)) return false;
    const read = deps.read(id);
    return read.by === 'app' && read.compare === 'newer';
  };
  /** Has this engine hit the failure limit and paused until a newer version arrives? */
  const stoppedByFailures = (id: EngineId): boolean => {
    const failed = failures.get(id);
    return Boolean(failed && failed.count >= MAX_FAILURES && failed.version === (deps.read(id).latest ?? ''));
  };
  /** Check for an update of all engines, installation of this engine or another update on its channel before checking use. Ignore its own running entry. */
  const blockOf = (id: EngineId): 'in-use' | 'other-update' | undefined => {
    if (deps.batchActive() || deps.busy(id)) return 'other-update';
    const lane = deps.lane(id);
    if (lane !== undefined && ENGINE_IDS.some(other => other !== id && deps.lane(other) === lane && (deps.busy(other) || running.has(other)))) return 'other-update';
    return deps.childCount(id) > 0 ? 'in-use' : undefined;
  };

  function setItem(id: EngineId, item: EngineAutoUpdateItem): void {
    items.set(id, item);
    if (!deps.closing()) deps.changed();
  }
  /** Show the wait reason. Redraw only if the reason or busy state changes, ignoring count-only changes.
   * Send busyCount separately because older UIs without waitReason infer use solely from the count. */
  function hold(id: EngineId, waitReason: 'in-use' | 'other-update' | 'soon', carryFrom = items.get(id)): void {
    const item = items.get(id);
    const count = deps.childCount(id);
    if (item?.state === 'waiting' && item.waitReason === waitReason && (item.busyCount ?? 0) > 0 === count > 0) return;
    const carried = carryFrom && (carryFrom.state === 'waiting' || carryFrom.state === 'failed' || carryFrom.state === 'held') && carryFrom.note ? { note: carryFrom.note } : {};
    setItem(id, { state: 'waiting', ...carried, waitReason, ...(count > 0 ? { busyCount: count } : {}) });
  }
  function clear(id: EngineId): void {
    waiting.delete(id);
    if (items.get(id)?.state !== 'done' && items.delete(id) && !deps.closing()) deps.changed();
  }

  function schedule(delay: number): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void cycle(); }, delay);
    timer.unref();
    nextCheckAt = deps.now() + delay;
  }

  /** Force latest-version checks for eligible engines each cycle, select updates and start immediately when idle. */
  async function cycle(): Promise<void> {
    if (stopped || deps.closing() || checking) return;
    nextCheckAt = undefined;
    if (!deps.settings().on) { waiting.clear(); return; }
    checking = true;
    lastCheckAt = deps.now();
    try {
      for (const id of ENGINE_IDS) {
        if (stopped || deps.closing()) return;
        if (!wanted(id) || !deps.engineOn(id)) { clear(id); continue; }
        // Leave engines installing, updating or in preflight alone. Check versions when they finish.
        if (deps.busy(id) || running.has(id)) continue;
        await deps.fillSource(id, true);
        if (stopped || deps.closing()) return;
        // Preserve the update indicator if the engine became idle and started updating during the check.
        if (running.has(id)) continue;
        const previous = items.get(id);
        if (!eligible(id)) { clear(id); continue; }
        if (stoppedByFailures(id)) { waiting.delete(id); continue; }
        waiting.add(id);
        // Keep the previous failure or deferral visible while waiting. Show the current blocker since pump runs only after the cycle's checks finish.
        hold(id, blockOf(id) ?? 'soon', previous);
      }
    } finally {
      checking = false;
      if (!stopped && !deps.closing() && deps.settings().on) schedule(AUTO_UPDATE_INTERVAL_MS);
      if (!deps.closing()) deps.changed();
    }
    pump();
  }

  /** Start every unblocked pending update and refresh reasons for blocked ones. */
  function pump(): void {
    if (stopped || deps.closing() || !waiting.size) return;
    for (const id of [...waiting]) if (!running.has(id) && !eligible(id)) clear(id);
    // raise adds to running synchronously, immediately blocking later engines on the same channel this pass.
    for (const id of ENGINE_IDS) if (waiting.has(id) && !running.has(id) && !blockOf(id)) void raise(id);
    // Compute reasons after all starts to include newly started updates.
    let blocked = false;
    for (const id of ENGINE_IDS) {
      if (!waiting.has(id) || running.has(id)) continue;
      const reason = blockOf(id);
      if (!reason) continue;
      blocked = true;
      hold(id, reason);
    }
    // Recheck periodically since turns, other installations or updates of all engines may finish without a zero-child notification.
    // Keep any scheduled recheck instead of rescheduling on every child-count change.
    if (!blocked || retry) return;
    retry = setTimeout(() => { retry = undefined; pump(); }, RETRY_MS);
    retry.unref();
  }

  async function raise(id: EngineId): Promise<void> {
    const slot: { id: EngineId; jobId?: string } = { id };
    running.set(id, slot);
    setItem(id, { state: 'running', at: deps.now() });
    let target = '';
    try {
      // Recheck installed and latest versions just before updating. Silently clear pending updates already applied by the engine or via a terminal.
      // If the installed version is unreadable, retry next cycle. Never update from a stale comparison.
      const read = await deps.recheck(id);
      if (stopped || deps.closing()) return;
      if (!read) { clear(id); return; }
      await deps.fillSource(id, true);
      if (stopped || deps.closing()) return;
      if (!eligible(id)) { clear(id); return; }
      // Resume waiting if use or a conflicting installation or update began during the check.
      const block = blockOf(id);
      if (block) { hold(id, block); return; }
      target = deps.read(id).latest ?? '';
      waiting.delete(id);
      const { jobId, done } = deps.begin(id);
      slot.jobId = jobId;
      await done;
      if (stopped || deps.closing()) return;
      settle(id, target, deps.note(id));
    } catch (error) {
      if (stopped || deps.closing()) return;
      waiting.delete(id);
      const reason = wireOf(error);
      fail(id, target, { code: 'start-failed', note: { ok: false, code: 'failed', text: error instanceof Error ? error.message : String(error), ...(reason ? { textI18n: reason } : {}) } });
    } finally {
      if (running.get(id) === slot) running.delete(id);
      if (!deps.closing()) deps.changed();
      pump();
    }
  }

  /** Derive state from the completed update's result line. */
  function settle(id: EngineId, target: string, note: EngineUpdateNote | undefined): void {
    if (note?.ok && note.code === 'updated') {
      failures.delete(id);
      setItem(id, { state: 'done', at: deps.now(), note });
    } else if (note?.ok && note.code === 'latest') {
      // Clear silently if the engine updated itself or is already current.
      failures.delete(id);
      clear(id);
    } else if (note?.code === 'cancelled') {
      clear(id);
    } else if (note && !note.ok && HELD_KEYS.has(reasonKeyOf(note) ?? '')) {
      // File in use. Retry next cycle without counting a failure.
      setItem(id, { state: 'held', at: deps.now(), note });
    } else fail(id, target, note ? { note } : { code: 'no-result' });
  }

  function fail(id: EngineId, target: string, reason: Pick<EngineAutoUpdateItem, 'note' | 'code'>): void {
    const before = failures.get(id);
    failures.set(id, { version: target, count: before && before.version === target ? before.count + 1 : 1 });
    setItem(id, { state: 'failed', at: deps.now(), ...reason });
  }

  function listen(delay: number): void {
    stopped = false;
    unlisten = deps.onChildren(() => pump());
    activeBefore = new Set(ENGINE_IDS.filter(wanted));
    if (deps.settings().on) schedule(delay);
  }
  /** Reschedule checks if a save error cancels shutdown and the app keeps running. */
  function resumeIfReopened(): void {
    if (stopped && started && !deps.closing()) listen(SOON_MS);
  }
  let started = false;

  return {
    /** Subscribe and schedule the first check if enabled. */
    start(): void {
      if (started) return;
      started = true;
      listen(STARTUP_DELAY_MS);
    },

    /** On settings changes, check newly eligible engines sooner. If disabled, clear timers and pending updates and cancel started updates before the installer changes files. */
    settingsChanged(): void {
      resumeIfReopened();
      if (stopped || deps.closing()) return;
      const active = new Set(ENGINE_IDS.filter(wanted));
      const added = [...active].some(id => !activeBefore.has(id));
      activeBefore = active;
      if (!deps.settings().on) {
        if (timer) { clearTimeout(timer); timer = undefined; }
        nextCheckAt = undefined;
      } else if (added && !checking) schedule(SOON_MS);
      for (const slot of running.values()) {
        if (!slot.jobId || wanted(slot.id)) continue;
        try { deps.cancel(slot.id, slot.jobId); } catch { /* Let file changes finish. */ }
      }
      for (const id of [...items.keys()]) if (!wanted(id)) clear(id);
      waiting.forEach(id => { if (!wanted(id)) waiting.delete(id); });
      deps.changed();
    },

    /** A manual individual or global update started for this engine. Unless an automatic update is running, clear automatic wait and result lines to show the new version result. */
    manualStarted(id: EngineId): void {
      if (running.has(id)) return;
      waiting.delete(id);
      if (items.delete(id) && !deps.closing()) deps.changed();
    },

    /** Release timers and subscriptions on shutdown. Installation shutdown handles active updates. If shutdown is canceled, the next view or settingsChanged reschedules checks. */
    stop(): void {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (retry) { clearTimeout(retry); retry = undefined; }
      unlisten?.();
      unlisten = undefined;
      waiting.clear();
      nextCheckAt = undefined;
    },

    /** Automatic update settings and status for the snapshot. */
    view(): EngineAutoUpdateView {
      resumeIfReopened();
      const setting = deps.settings();
      return { on: setting.on, engines: { ...setting.engines }, ...(lastCheckAt !== undefined ? { lastCheckAt } : {}),
        ...(nextCheckAt !== undefined ? { nextCheckAt } : {}), items: Object.fromEntries([...items].map(([id, item]) => [id, { ...item }])) };
    },
  };
}

export type EngineAutoUpdate = ReturnType<typeof createEngineAutoUpdate>;
