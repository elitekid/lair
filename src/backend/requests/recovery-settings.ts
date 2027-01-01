// Read and patch recovery settings (recovery-read, set-recovery) via narrow dependencies without importing the service or runtime.
// Keep omitted fields unchanged. Replace the whole order or edit rows with orderAdd and orderRemove.
// Row edits preserve untouched rows and account IDs across concurrent desktop or phone edits, even when the AI lacks account IDs.
import { WireError, wire } from '../../shared/i18n/wire';
import type { PendingRecovery, RecoveryPatch, RecoveryReadResult, RecoverySettings, Snapshot, StartFallbackNote } from '../../shared/contracts';
import { recoveryOf } from '../live-copies';
import { RECOVERY_ORDER_MAX } from '../../shared/recovery-types';
import { prepareRecoverySetting, recoverySettingsOf, type AppSettings } from '../store';
import type { AppRequestHandlers } from './types';

export type RecoverySettingsKind = 'recovery-read';

/** For enabled startup fallback, report no-target for an empty order, single-engine for one engine, otherwise nothing. */
export function startFallbackNoteOf(recovery: RecoverySettings): StartFallbackNote | undefined {
  if (!recovery.startFallback) return undefined;
  const engines = new Set(recovery.order.map(step => step.engine));
  return engines.size === 0 ? 'no-target' : engines.size === 1 ? 'single-engine' : undefined;
}

/** Expand stored settings and add the startup fallback code for UI snapshots. */
export function recoveryWithNote(recovery: AppSettings['recovery']): RecoverySettings {
  const open = recoverySettingsOf(recovery);
  const note = startFallbackNoteOf(open);
  return note ? { ...open, startFallbackNote: note } : open;
}

export function recoveryPlanKey(recovery: RecoverySettings, failure?: import('../../shared/contracts').Turn['failure']): string {
  // Changing only account switching excludes only the ongoing limit handoff from reassessment. Continue checking wait times.
  const switching = failure === 'usage-limit' && recovery.onLimit === 'fallback';
  return JSON.stringify({ ...recovery, chatAccountSwitch: switching ? recovery.chatAccountSwitch === true : undefined });
}

/** Apply the patch. Remove the first engine/model match or reject if missing. Reject order combined with row edits. recoverySettingsOrder checks row count and shape before saving. */
export function applyRecoveryPatch(current: RecoverySettings, patch: RecoveryPatch): RecoverySettings {
  const lineProblem = () => new WireError(wire('wireWork.recovery.orderLineCheck'), '넘길 순서의 줄을 확인해 줘.');
  if (patch.order && (patch.orderAdd || patch.orderRemove)) throw lineProblem();
  let order = patch.order ?? current.order;
  for (const gone of patch.orderRemove ?? []) {
    const hits = order.filter(step => step.engine === gone.engine && step.model === gone.model);
    // Reject ambiguous matches differing only by account. Use order to replace the whole list.
    if (hits.length === 0 || hits.some(step => step.account !== hits[0]!.account)) throw lineProblem();
    const at = order.indexOf(hits[0]!);
    order = order.filter((_, index) => index !== at);
  }
  if (patch.orderAdd) order = [...order, ...patch.orderAdd];
  return {
    autoResume: patch.autoResume ?? current.autoResume,
    onLimit: patch.onLimit ?? current.onLimit,
    overloadFallback: patch.overloadFallback ?? current.overloadFallback,
    startFallback: patch.startFallback ?? current.startFallback,
    chatAccountSwitch: patch.chatAccountSwitch ?? current.chatAccountSwitch,
    order,
  };
}

export interface RecoverySettingsDeps<S extends { recovery?: PendingRecovery }> {
  /** Current saved app settings (service settings). */
  settings(): AppSettings;
  /** Persist to disk via store.saveSettings and propagate errors. */
  saveSettings(next: AppSettings): void;
  /** Update in-memory settings after saving. */
  replaceSettings(next: AppSettings): void;
  /** Clear pending recovery decisions on settings changes (planning.clear). */
  clearPlanning(): void;
  sessions(): Iterable<S>;
  /** Drop scheduled recovery and record cancellation (dropRecovery). */
  dropRecovery(session: S): void;
  changed(): void;
  snapshot(): Snapshot;
}

export function createRecoverySettingsRequests<S extends { recovery?: PendingRecovery }>(deps: RecoverySettingsDeps<S>) {
  /** Read only, omitting account IDs from order rows. */
  function read(): RecoveryReadResult {
    const now = recoverySettingsOf(deps.settings().recovery);
    const note = startFallbackNoteOf(now);
    return {
      autoResume: now.autoResume, onLimit: now.onLimit, overloadFallback: now.overloadFallback, startFallback: now.startFallback === true, chatAccountSwitch: now.chatAccountSwitch === true,
      order: now.order.map((step, index) => ({ index, engine: step.engine, model: step.model, accountSet: step.account !== undefined })),
      orderMax: RECOVERY_ORDER_MAX,
      ...(note ? { startFallbackNote: note } : {}),
    };
  }

  /** Patch recovery settings and include the startup fallback code in the resulting snapshot. */
  function save(patch: RecoveryPatch): Snapshot & { startFallbackNote?: StartFallbackNote } {
    // With no fields supplied, return the current snapshot without saving or clearing scheduled recovery.
    if (Object.values(patch).every(field => field === undefined || (Array.isArray(field) && field.length === 0))) {
      const kept = startFallbackNoteOf(recoverySettingsOf(deps.settings().recovery));
      return kept ? { ...deps.snapshot(), startFallbackNote: kept } : deps.snapshot();
    }
    const before = recoveryPlanKey(recoverySettingsOf(deps.settings().recovery));
    const { stored, stale } = prepareRecoverySetting(applyRecoveryPatch(recoverySettingsOf(deps.settings().recovery), patch), deps.settings().recovery);
    const next: AppSettings = { ...deps.settings() };
    if (stored) next.recovery = stored; else delete next.recovery;
    deps.saveSettings(next);
    deps.replaceSettings(next);
    // Clear decisions only when relevant values change. The phone may resend every field unchanged.
    if (recoveryPlanKey(recoverySettingsOf(stored)) !== before) deps.clearPlanning();
    for (const session of [...deps.sessions()]) { const pending = recoveryOf(session); if (pending && stale.has(pending.kind)) deps.dropRecovery(session); }
    deps.changed();
    const note = startFallbackNoteOf(recoverySettingsOf(stored));
    return note ? { ...deps.snapshot(), startFallbackNote: note } : deps.snapshot();
  }

  return { read, save };
}

export type RecoverySettingsRequests = ReturnType<typeof createRecoverySettingsRequests>;

/** Handlers for recovery-read. The service's set-recovery branch calls save. */
export function recoverySettingsHandlers(x: RecoverySettingsRequests): AppRequestHandlers<RecoverySettingsKind> {
  return { 'recovery-read': () => x.read() };
}
