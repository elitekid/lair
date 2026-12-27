// Engine installation, updates and status checks.
// engineHandlers dispatches requests through narrow deps callbacks.
import type { AppRequestHandlers } from './types';
import { type WireText, WireError, t, wire, wireKo, wireLocal, wireOf } from '../../shared/i18n/wire';
import type { EngineEnabled } from '../../shared/engine-release-data';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, sep } from 'node:path';
import { ENGINE_IDS, ENGINE_LABELS, type EngineAccount, type EngineId, type EngineInfo, type EngineInstallPhase, type EngineInstallView, type EngineModel, type Session, type Snapshot } from '../../shared/contracts';
import { withJosa } from '../../shared/i18n/core';
import { engineChoice, locateView } from '../engine-choice';
import { enginePathText, probeEngineBinary } from '../engine-path-probe';
import { EnginePathWriteError, setEnginePath, withEnginePathLock } from '../engine-paths';
import type { EngineBinaryPath, EnginePathReason, EnginePathRejected, EnginePathResult } from '../../shared/contracts';
import type { CodingEngine } from '../engine-contract';
import type { EngineUpdateNote } from '../../shared/contracts';
import type { EngineAutoUpdateState } from '../../shared/engine-setup-types';
import { createEngineUpdateBatch } from '../engine-update-batch';
import { installingError, allowInstallCheck, beginEngineInstall, beginEngineUpdateIfIdle, endEngineInstall, engineChildCount, engineChildCounts, engineGeneration, engineInstallJob, engineLocked, engineUpdateReserved, onEngineChildrenChange, releaseEngineUpdate, reserveEngineUpdate } from '../engine-children';
import { compareVersions, fetchEngineLatest } from '../engine-latest';
import { engineSourceIdentity, resolveEngineSource, type EngineUpdateMaterial } from '../engine-source';
import { assertPublicEngine } from '../engine-switch';
import { engineHasLeftoverInstall, JOB_OBJECT_FALLBACK, notFoundDetail, notFoundWire, OUTPUT_OMITTED_NOTE, runEngineInstall, runEngineUpdate, type InstallResult, type UpdatePlan } from '../engine-install';
import { invalidateEngineSearch } from '../engine-locate';
import { recordGrokConfirmedChannel } from '../grok-engine';
import { message } from './common';
import { engineEnabledMap, isEngineOn } from '../../logic/engines';
import type { AppSettings } from '../store';
import { createEngineAutoUpdate, reasonKeyOf } from '../engine-auto-update';
import { checkedLimitsInfo } from '../limits';
import { bindAcpRunModels } from '../acp/engine';
import { createCheckSlots } from '../check-slots';
import { createEngineModelCache, type EngineModelStore } from '../engine-model-cache';

/** Shared checking state for service initialization and checkEngine startup. */
export const checkingEngineInfo = (id: EngineId) => ({ available: false, state: 'checking' as const, detail: `${ENGINE_LABELS[id]} 상태를 확인하고 있어.`,
  detailI18n: wire('wireEngine.detail.engineChecking', { name: ENGINE_LABELS[id] }) });

/** Progress tail fields. Include keys and arguments for app notices about job object fallback or omitted output. Preserve raw installer output. */
function tailFields(tail: string | undefined): { tail?: string; tailBody?: string; tailI18n?: WireText; tailNoteI18n?: WireText } {
  if (!tail) return {};
  if (tail === JOB_OBJECT_FALLBACK) return { tail, tailI18n: wire('wireSetup.install.jobFallback') };
  // Keep notices in tail for older clients. Send the body separately as tailBody.
  if (tail.endsWith(OUTPUT_OMITTED_NOTE)) return { tail, tailBody: tail.slice(0, -OUTPUT_OMITTED_NOTE.length), tailNoteI18n: wire('wireSetup.install.outputOmitted') };
  return { tail };
}

/** Legacy text of a failure that ran on the job object fallback. */
function noteFallback(outcome: InstallResult, detail: string): string {
  return outcome.jobFallback && !detail.includes(outcome.jobFallback) ? `${detail} ${outcome.jobFallback}`.trim() : detail;
}

/** The screen renders the key instead of detail, so the fallback note has to be part of the key's text. `of` keeps the reason's own key. */
function notedWire(outcome: InstallResult, reason: WireText): WireText {
  if (!outcome.jobFallback) return reason;
  // Separate arguments: the phone cuts a reason at its first path, and the note has to survive that.
  const render = (part: WireText, language: 'ko' | 'en') => wireLocal(part, '', language);
  const note = wire('wireSetup.install.jobFallback');
  // The company advice of a Policy reason ends it, after output that may hold a path. It goes with the note to survive too.
  const plain = reason.key.endsWith('Policy') ? { ...reason, key: reason.key.slice(0, -'Policy'.length) } as WireText : reason;
  const parts = (language: 'ko' | 'en') => {
    const text = render(plain, language);
    return { text, note: `${render(note, language)}${render(reason, language).slice(text.length)}` };
  };
  const ko = parts('ko'), en = parts('en');
  // The engine row picks failures by key prefix and leaves out cancellations.
  const key = reason.key.startsWith('wireEngine.install.fail.cancel') ? 'wireEngine.install.fail.cancelJobFallback' : 'wireEngine.install.fail.jobFallback';
  return wire(key, { text: ko.text, textEn: en.text, note: ko.note, noteEn: en.note, of: reason.key } as { text: string; note: string });
}

/** A failed update that ran on the job object fallback says so too, also when the installer itself succeeded. */
function notedUpdate(outcome: InstallResult, note: EngineUpdateNote): EngineUpdateNote {
  if (note.ok || !outcome.jobFallback) return note;
  return { ...note, text: noteFallback(outcome, note.text), ...(note.textI18n ? { textI18n: notedWire(outcome, note.textI18n) } : {}) };
}

/** Render searched locations in Korean and English, strip template prefixes and join with ', '. Return undefined if any fragment fails. */
function searchedArg(parts: WireText[] | undefined, language: 'ko' | 'en'): string | undefined {
  const shown = parts?.map(part => wireLocal(part, '', language));
  return shown && shown.length && shown.every(Boolean) ? shown.join(', ').replace(/^(?:찾아본 곳|Places checked): /, '') : undefined;
}

/** Shared status and progress message for processes left after cleanup. */
const LEFTOVER_TEXT = /* i18n-keep: Legacy fallback rendered via detailI18n and tailI18n */ '정리 못 한 프로세스가 남음';

/** Replace the progress tail with the leftover process notice and clear any output omission notice. */
function leftoverInstall(install: EngineInstallView): EngineInstallView {
  const { tailNoteI18n: _note, tailBody: _body, ...rest } = install;
  return { ...rest, tail: LEFTOVER_TEXT, tailI18n: wire('wireSetup.install.leftover') };
}

// Custom engine executable paths.
/** Bound the post-save engine check so success returns within the 60-second request timeout. */
const ENGINE_PATH_CHECK_WAIT_MS = 45_000;

/** Trim pasted paths, remove one enclosing quote pair and expand a leading tilde against the local home directory. */
function tidyEnginePath(pasted: string): string {
  let value = pasted.trim();
  const first = value[0];
  if (value.length >= 2 && (first === '"' || first === "'") && value.endsWith(first)) value = value.slice(1, -1).trim();
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) return `${homedir().replace(/[\\/]+$/, '')}${sep}${value.slice(2)}`;
  return value;
}

interface EngineUpdateSlot { jobId: string; phase: 'waiting' | 'running'; cancelled: boolean; wake?: () => void; handle?: { cancel(): void };
  /** Interrupting npm, brew or winget during file changes can break installation. Clear this flag on completion. */
  mutating?: boolean;
  /** Delayed shutdown cancellation timer for updates modifying files. Clear on completion. */
  graceTimer?: NodeJS.Timeout }

/** Shutdown grace period for npm, brew and winget writes, shorter than the 8-second installation cleanup limit. */
const UPDATE_CLOSE_GRACE_MS = 6_000;

/** Call service-supplied arrow functions on demand. */
export interface EngineRequestDeps {
  /** Read engineInfo[id] through deps.engineInfo(id) each time to avoid stale entries. */
  engineInfo(id: EngineId): EngineInfo;
  /** Read-only settings. Resolve engineEnabled here and leave engineAutoUpdate to the updater. */
  settings(): Readonly<Pick<AppSettings, 'engineEnabled' | 'engineAutoUpdate'>>;
  /** Replace the entire service engineInfo[id] entry. */
  setEngineInfo(id: EngineId, info: EngineInfo): void;
  /** Called after a check result of the default login is applied. */
  checkApplied(id: EngineId): void;
  closing(): boolean;
  changed(): void;
  dataDir: string;
  /** Use the engine instance for inspect and runtime model list callbacks. Call methods on it to preserve this. */
  engine(id: EngineId): CodingEngine;
  /** Model cache rows accessed through SessionStore engine_models methods. */
  modelStore: EngineModelStore;
  /** Whether settings.engineLogins[id].removed is set. */
  loginRemoved(id: EngineId): boolean;
  accounts(engine?: EngineId): readonly Pick<EngineAccount, 'id' | 'engine'>[];
  /** Wait for a startup concurrency slot for boot checks. */
  checkAccount(id: string, notify?: () => void, boot?: boolean): Promise<void>;
  refreshAccount(id: string): void;
  engineDeletingAccount(id: EngineId): boolean;
  wakeFolderWaiters(): void;
  snapshot(): Snapshot;
  /** Active request count for this engine (engineActiveCount). */
  activeCount(id: EngineId): number;
  /** Close and block retained connections for this engine or account via keepalive.hold. Call the returned function to release. */
  holdEngines(match: { engine: EngineId; accountId?: string | null }): Promise<() => void>;
}

export function createEngineRequests(input: EngineRequestDeps) {
  // Read the current enablement table through deps.engineEnabled() on demand.
  const deps: EngineRequestDeps & { engineEnabled(): EngineEnabled } = { ...input, engineEnabled: () => engineEnabledMap(input.settings().engineEnabled) };
  const engineChecks = new Map<EngineId, Promise<void>>();
  const engineAborts = new Map<EngineId, AbortController>();
  /** Track quiet checks until completion. Run another check afterward if a non-quiet caller joins. */
  const quietChecks = new Set<EngineId>();
  /** Active official installs. Release locks only after owned children exit. */
  const installs = new Map<EngineId, { cancel(): void; done: Promise<void> }>();
  /** Track updates from scheduling through final verification and remove on completion. */
  const updates = new Map<EngineId, EngineUpdateSlot>();
  /** Keep the last update summary separate from status so internal checks preserve it. Clear on manual recheck. */
  const updateNotes = new Map<EngineId, EngineUpdateNote>();
  /** Discover installations and latest versions in the background after status checks. Updates wait for version lookup. */
  const engineFills = new Map<EngineId, Promise<void>>();
  /** Increment per-engine lookup IDs on start and apply results only if still current. */
  const latestSeq = new Map<EngineId, number>();
  /** Cache installation identity by path so post-update comparisons use the same supplemental directories as detection. */
  const sourceIdentity = new Map<EngineId, { path: string; identity: string }>();
  /** Prevent duplicate starts while checking installation eligibility. */
  const installStarting = new Set<EngineId>();
  /** User canceled post-install verification. Stop only that check. */
  const installCheckStop = new Set<EngineId>();
  /** Per-engine and per-account model cache shared with account status. */
  const models = createEngineModelCache(deps.modelStore);
  /** Shared startup slots for engine and additional account checks. Clear on shutdown. */
  const bootSlots = createCheckSlots();
  // Engines without a list command (Qwen) use models from runtime ACP responses. Detach on shutdown.
  for (const id of ENGINE_IDS) bindAcpRunModels(deps.engine(id), list => requests.liveModels(id, list));

  /** Use a fresh progress object per manual check-all run so late completions cannot affect later runs. Clear on completion. */
  let checkRound: { done: number; total: number } | undefined;
  /** Coordinate all updates by starting beginEngineUpdate sequentially and awaiting completion. */
  /** Include installs, updates, eligibility checks, leftover installers and reservations. */
  const engineBusy = (id: EngineId) => installStarting.has(id) || Boolean(engineInstallJob(id)) || engineHasLeftoverInstall(id) || engineUpdateReserved(id);
  const batch = createEngineUpdateBatch({
    begin: id => { const started = requests.beginEngineUpdate(id); autoUpdate.manualStarted(id); return started; },
    cancel: (id, jobId) => { requests.cancelEngineUpdate(id, jobId); },
    note: id => updateNotes.get(id),
    info: id => deps.engineInfo(id),
    enabled: () => deps.engineEnabled(),
    busy: engineBusy,
    closing: () => deps.closing(),
    changed: () => deps.changed(),
  });
  /** Automatic updates cover periodic checks, idle upgrades and retries. Start in startup and stop in shutdownInstalls without notifications. */
  /** Count accepted runs, delegated work and engine terminals as active for automatic updates. */
  const autoBusyCount = (id: EngineId): number => deps.activeCount(id) + engineChildCounts(id).terminals;
  const autoUpdate = createEngineAutoUpdate({
    settings: () => ({ on: deps.settings().engineAutoUpdate?.on === true, engines: deps.settings().engineAutoUpdate?.engines ?? {} }),
    engineOn: id => isEngineOn(id, deps.engineEnabled()),
    read: id => {
      const info = deps.engineInfo(id);
      return { by: info.source?.update.by, compare: info.latest?.compare, latest: info.latest?.version };
    },
    // Serialize Homebrew installs because brew fails immediately on lock contention.
    // Allow concurrent global npm installs and WinGet updates. npm changes only the requested package and WinGet waits for process locks.
    lane: id => deps.engineInfo(id).source?.kind === 'brew' ? 'brew' : undefined,
    recheck: id => requests.checkEngine(id, false, false, true).then(() => Boolean(deps.engineInfo(id).version), () => false),
    fillSource: (id, force) => requests.fillEngineSource(id, engineGeneration(id), force),
    // Clear completed batch results as for individual updates to avoid duplicate update indicators.
    begin: id => { const started = requests.beginEngineUpdate(id); batch.clearFinished(); return started; },
    cancel: (id, jobId) => { requests.cancelEngineUpdate(id, jobId); },
    note: id => updateNotes.get(id),
    busy: engineBusy,
    batchActive: () => batch.active(),
    // Ignore retained connections from finished requests. runEngineUpdateFlow closes them via holdEngines as for manual updates.
    childCount: autoBusyCount,
    onChildren: onEngineChildrenChange,
    closing: () => deps.closing(),
    now: () => Date.now(),
    changed: () => deps.changed(),
  });

  const requests = {
    /**
     * Share active startup and repeat checks without calling a model.
     * Quiet auth and terminal rechecks preserve visible status until results arrive and skip installation and latest version discovery.
     * Register boot checks before waiting for a startup slot. Skip waiting if a non-boot caller joins.
     */
    checkEngine(id: EngineId, duringInstall = false, force = false, quiet = false, notify: () => void = () => deps.changed(), boot = false): Promise<void> {
      if (!duringInstall && engineInstallJob(id)) return Promise.reject(installingError(id));
      const running = engineChecks.get(id);
      if (!boot) bootSlots.promote(id);
      if (running) {
        // Follow a quiet check joined by a manual request with a full check to populate installation and version data.
        if (!quiet && quietChecks.has(id)) return running.catch(() => undefined).then(() => (deps.closing() ? undefined : requests.checkEngine(id, duringInstall, force, false, notify)));
        return running;
      }
      const label = ENGINE_LABELS[id];
      const seen = engineGeneration(id);
      const controller = new AbortController();
      const unknown = (detail: string, detailI18n?: WireText): EngineInfo => ({ available: true, state: 'unknown', detail, ...(detailI18n ? { detailI18n } : {}),
        minimumVersion: deps.engineInfo(id).minimumVersion, checkedAt: new Date().toISOString() });
      engineAborts.set(id, controller);
      if (!quiet) {
        const before = deps.engineInfo(id);
        const checking = checkingEngineInfo(id);
        deps.setEngineInfo(id, { ...before, ...checking });
        // Skip unchanged checking notifications. Compare key and args because wire() creates new objects.
        if (before.available !== checking.available || before.state !== checking.state || before.detail !== checking.detail
          || before.detailI18n?.key !== checking.detailI18n.key || JSON.stringify(before.detailI18n?.args) !== JSON.stringify(checking.detailI18n.args)) notify();
      }
      // Preserve previous limits when readiness omits them, as for Claude.
      const keep = (found: EngineInfo): EngineInfo => {
        let info = found;
        // Discard the previous account's limits on logout so a new login cannot inherit them.
        const previous = found.state === 'login-required' ? undefined : deps.engineInfo(id).limits;
        // Keep installation, latest version and update results until background refresh. Manual checks clear the summary.
        const before = deps.engineInfo(id);
        const carried: Partial<EngineInfo> = {
          ...(before.source ? { source: before.source } : {}), ...(before.latest ? { latest: before.latest } : {}),
          ...(updateNotes.has(id) ? { update: updateNotes.get(id)! } : {}),
        };
        info = { ...carried, ...info };
        // Active limit evidence keeps usage-limit even when readiness reports ready.
        return checkedLimitsInfo(info, previous, true);
      };
      const apply = (found: EngineInfo) => {
        // Discard late checks started before installation advanced the generation.
        if (engineGeneration(id) !== seen) return;
        // For removed logins, retain installation and version results but omit account and limit data.
        const { account: _account, limits: _limits, limitResetsAt: _resets, ...installOnly } = found;
        // Cache model lists only after generation validation. Supply cached lists when absent.
        const info: EngineInfo = models.applied(id, requests.withBinaryPath(id, deps.loginRemoved(id) ? installOnly : found));
        const install = engineInstallJob(id) || updates.has(id) ? deps.engineInfo(id).install : undefined;
        deps.setEngineInfo(id, install ? { ...info, install } : info);
        deps.checkApplied(id);
      };
      const engine = deps.engine(id);
      const inspect = () => engine.inspect(controller.signal);
      const check = (boot ? bootSlots.run(id, controller.signal, inspect) : inspect())
        .then(info => {
          if (duringInstall && controller.signal.aborted) installCheckStop.add(id);
          if (!quiet || !controller.signal.aborted) apply(keep(controller.signal.aborted ? unknown(`${label} 상태 확인을 멈췄어. 다시 확인해 줘.`, wire('wireEngine.detail.engineCheckStopped', { name: label })) : info));
        })
        .catch(error => {
          if (duringInstall && controller.signal.aborted) installCheckStop.add(id);
          if (!quiet) apply(keep(controller.signal.aborted ? unknown(`${label} 상태 확인을 멈췄어. 다시 확인해 줘.`, wire('wireEngine.detail.engineCheckStopped', { name: label }))
            : unknown(`${label} 상태를 확인하지 못했어. ${message(error)}`, wireOf(error) ?? wire('wireEngine.detail.engineCheckFailed', { name: label, reason: message(error) }))));
        })
        .finally(() => {
          if (engineChecks.get(id) === check) { engineChecks.delete(id); quietChecks.delete(id); }
          if (engineAborts.get(id) === controller) engineAborts.delete(id);
          if (!deps.closing()) notify();
          // Populate installation and latest version asynchronously after status resolution.
          if (!deps.closing() && !controller.signal.aborted && !quiet) {
            const fill = requests.fillEngineSource(id, seen, force, notify);
            engineFills.set(id, fill);
            void fill.finally(() => { if (engineFills.get(id) === fill) engineFills.delete(id); });
          }
        });
      engineChecks.set(id, check);
      if (quiet) quietChecks.add(id); else quietChecks.delete(id);
      return check;
    },

    /**
     * Set or reset the engine executable unless installation is active or an environment variable overrides it.
     * Probe only the candidate with --version without changing global or engine state. Save on success and follow check-engine.
     * Clear discovery, check the engine and then its additional accounts. Serialize requests per engine.
     */
    setEnginePathRequest(id: EngineId, pasted: string | null): Promise<EnginePathResult> {
      const name = ENGINE_LABELS[id];
      const rejected = (reason: EnginePathReason, extra: { path?: string; version?: string; minimum?: string; env?: string; cause?: string } = {}): EnginePathRejected =>
        ({ rejected: true, engine: id, reason, ...enginePathText(reason, { name, ...extra }) });
      const installing = () => engineInstallJob(id) || installStarting.has(id) || engineLocked(id);
      if (installing()) return Promise.resolve(rejected('installing'));
      const envName = `LAIR_NEXT_${id.toUpperCase()}_BIN`;
      if (process.env[envName]?.trim()) return Promise.resolve(rejected('env-locked', { env: envName }));
      // Return a recoverable rejection for cleaned paths that remain relative instead of a format error.
      const path = pasted === null ? null : tidyEnginePath(pasted);
      if (path !== null && !isAbsolute(path)) return Promise.resolve(rejected('not-absolute', { path }));
      return withEnginePathLock(id, async () => {
        let warning: 'version-folder' | undefined;
        if (path !== null) {
          const probe = await probeEngineBinary(id, path);
          if (!probe.ok) return rejected(probe.reason, { path, ...(probe.version ? { version: probe.version } : {}), ...(probe.minimum ? { minimum: probe.minimum } : {}) });
          warning = probe.warning;
        }
        // Close and block retained engine connections before saving. Release afterward.
        const releaseKept = await deps.holdEngines({ engine: id });
        try {
          // Skip saving if installation or an update started during validation.
          if (installing()) return rejected('installing');
          try { await setEnginePath(id, path); }
          catch (error) {
            if (error instanceof EnginePathWriteError) return rejected('write-failed', { cause: error.cause });
            throw error;
          }
        } finally { releaseKept(); }
        // The path is saved. Return success with the current snapshot even if checks throw or run past the response deadline.
        updateNotes.delete(id);
        // An active check uses the old path. Await it, ignoring failure, before starting a fresh check.
        // Limit waiting to 10 seconds within the 60-second request timeout. On timeout, checkEngine joins the active check.
        const waitUntil = Date.now() + 10_000;
        for (let turn = 0; turn < 3; turn += 1) {
          const running = engineChecks.get(id);
          const left = waitUntil - Date.now();
          if (!running || left <= 0) break;
          let waitTimer: NodeJS.Timeout | undefined;
          await Promise.race([running.catch(() => undefined), new Promise<void>(done => { waitTimer = setTimeout(done, left); waitTimer.unref?.(); })]);
          clearTimeout(waitTimer);
        }
        if (!deps.closing()) {
          invalidateEngineSearch([id]);
          let timer: NodeJS.Timeout | undefined;
          const checked = requests.checkEngine(id, false, true).catch(error => { console.error(`[lair-engine] 경로를 저장한 뒤 ${id} 확인을 하지 못했어. ${message(error)}`); });
          const limit = new Promise<void>(resolvePromise => { timer = setTimeout(resolvePromise, ENGINE_PATH_CHECK_WAIT_MS); timer.unref?.(); });
          await Promise.race([checked, limit]);
          clearTimeout(timer);
          // Refresh additional accounts in the background and notify through changed on completion.
          for (const item of deps.accounts().filter(account => account.engine === id)) {
            void deps.checkAccount(item.id).catch(error => { console.error(`[lair-engine] 경로를 저장한 뒤 ${id} 추가 계정 확인을 하지 못했어. ${message(error)}`); });
          }
        }
        const snapshot = deps.snapshot();
        if (!warning) return snapshot;
        const { text, textI18n } = enginePathText('version-folder', { name });
        return { ...snapshot, warning: { reason: 'version-folder' as const, text, textI18n } };
      });
    },

    /**
     * Include the executable and source in EngineInfo.binaryPath. Add localized guidance and discovery diagnostics for failed overrides.
     * Use the discovery result recorded by this check.
     */
    withBinaryPath(id: EngineId, info: EngineInfo): EngineInfo {
      const choice = engineChoice(id);
      if (!choice) return info;
      let next = info;
      if (choice.explicitUnusable && choice.detailI18n && info.detail === choice.detail && !info.detailI18n) next = { ...next, detailI18n: choice.detailI18n };
      const view = choice.explicitUnusable && !next.locate ? locateView(choice) : undefined;
      if (view) next = { ...next, locate: view };
      const from: EngineBinaryPath['from'] = choice.source === 'env' ? 'env' : choice.source === 'setting' ? 'setting' : 'auto';
      const path = from === 'auto' ? choice.binary : choice.chosenPath ?? choice.binary;
      if (path) next = { ...next, binaryPath: { path, from } };
      return next;
    },

    /** Resolve installation type after checking status and fetch the latest version asynchronously. Discard stale generations or paths. */
    async fillEngineSource(id: EngineId, seen: number, force: boolean, notify: () => void = () => deps.changed()): Promise<void> {
      try {
        const info = deps.engineInfo(id);
        const found = await resolveEngineSource(id, info.channel);
        if (deps.closing() || engineGeneration(id) !== seen) return;
        const current = deps.engineInfo(id);
        if (!found) {
          if (current.source || current.latest) {
            const { source: _source, latest: _latest, ...rest } = current;
            deps.setEngineInfo(id, rest);
            notify();
          }
          return;
        }
        const path = found.view.path;
        // Discard the previous installation's latest version when installation changes.
        const samePath = current.source?.path === path && current.source.kind === found.view.kind;
        const { latest: oldLatest, ...withoutLatest } = current;
        deps.setEngineInfo(id, { ...(samePath && oldLatest ? current : withoutLatest), source: found.view });
        if (found.identity) sourceIdentity.set(id, { path, identity: found.identity });
        // Skip UI updates if serialized installation data matches and the latest version remains valid.
        if (!(JSON.stringify(current.source) === JSON.stringify(found.view) && (!oldLatest || samePath))) notify();
        if (!current.version) return;
        // Skip network version lookups for disabled engines.
        if (!isEngineOn(id, deps.engineEnabled())) return;
        const ticket = (latestSeq.get(id) ?? 0) + 1;
        latestSeq.set(id, ticket);
        const startedVersion = current.versionFull ?? current.version;
        const latest = await fetchEngineLatest({
          engine: id, target: found.latest, current: startedVersion,
          ...(current.channel ? { channel: current.channel } : {}), force,
        });
        // Discard results after a newer lookup starts or installation, version or channel changes.
        const now = deps.engineInfo(id);
        if (deps.closing() || engineGeneration(id) !== seen || latestSeq.get(id) !== ticket
          || now.source?.path !== path || now.source.kind !== found.view.kind
          || (now.versionFull ?? now.version) !== startedVersion || now.channel !== current.channel) return;
        deps.setEngineInfo(id, { ...now, latest });
        // Skip notifications for changes to checkedAt alone.
        const { checkedAt: _was, ...wasRest } = now.latest ?? { checkedAt: '' };
        const { checkedAt: _is, ...isRest } = latest;
        if (!now.latest || JSON.stringify(wasRest) !== JSON.stringify(isRest)) notify();
      } catch { /* Optional installation and version metadata failures leave status unchanged. */ }
    },

    /**
     * Recheck status before official installation. Return a job ID immediately only if installation remains necessary and no engine children exist.
     * Return before installer completion and release the lock only after the owned child exits.
     */
    async startEngineInstall(id: EngineId): Promise<Snapshot> {
      if (!isEngineOn(id, deps.engineEnabled())) throw new WireError(wire('wireEngine.engine.disabledNoInstall'), '꺼진 엔진은 설치하거나 업데이트하지 않습니다. 먼저 엔진을 켜 주세요.');
      if (batch.active()) throw new WireError(wire('wireEngine.batch.running'));
      if (deps.engineDeletingAccount(id)) throw new WireError(wire('wireEngine.engine.installDeleting'), '계정 폴더를 지우는 중이야. 끝난 뒤 설치해 줘.');
      if (installStarting.has(id) || engineInstallJob(id) || engineHasLeftoverInstall(id) || engineUpdateReserved(id)) throw installingError(id);
      installStarting.add(id);
      try {
        const inflight = engineChecks.get(id);
        if (inflight) await inflight;
        if (deps.closing()) throw new WireError(wire('wireEngine.engine.installClosing'), '앱 종료를 준비하고 있어.');
        invalidateEngineSearch([id]);
        await requests.checkEngine(id);
        const info = deps.engineInfo(id);
        if (info.locate?.explicitUnusable) throw new WireError(wire('wireEngine.engine.installExplicitUnusable'), '지정한 실행 파일 경로를 쓸 수 없어.');
        if (info.state !== 'missing') throw new WireError(wire('wireEngine.engine.installNotNeeded', { name: ENGINE_LABELS[id] }), `${withJosa(ENGINE_LABELS[id], '은/는')} 설치가 필요하지 않아.`);
        if (info.locate?.hideInstall) throw info.detailI18n ? new WireError(info.detailI18n, info.detail) : new Error(info.detail);
        if (engineChildCount(id) > 0) throw new WireError(wire('wireEngine.engine.installRunning', { name: ENGINE_LABELS[id] }), `${withJosa(ENGINE_LABELS[id], '이/가')} 아직 동작 중이야. 끝난 뒤 설치해 줘.`);
        const jobId = randomUUID();
        beginEngineInstall(id, jobId);
        const beforeInstall = deps.engineInfo(id);
        deps.setEngineInfo(id, { ...beforeInstall, install: { jobId, phase: 'receiving' } });
        let handle: ReturnType<typeof runEngineInstall>;
        try {
          handle = runEngineInstall(id, jobId, (phase, tail) => {
            if (engineInstallJob(id) !== jobId) return;
            deps.setEngineInfo(id, { ...deps.engineInfo(id), install: { jobId, phase, ...tailFields(tail) } });
            if (!deps.closing()) deps.changed();
          }, () => {
            if (engineInstallJob(id) !== jobId) return;
            const install = deps.engineInfo(id).install;
            deps.setEngineInfo(id, { ...deps.engineInfo(id), detail: LEFTOVER_TEXT, detailI18n: wire('wireSetup.install.leftover'),
              ...(install ? { install: leftoverInstall(install) } : {}) });
            if (!deps.closing()) deps.changed();
          });
        } catch (error) {
          deps.setEngineInfo(id, beforeInstall);
          endEngineInstall(id, jobId);
          throw error;
        }
        const done = requests.finishEngineInstall(id, jobId, handle.done);
        installs.set(id, { cancel: () => handle.cancel(), done });
        deps.changed();
        return deps.snapshot();
      } finally {
        installStarting.delete(id);
      }
    },

    /** Cancel only matching job IDs. finishEngineInstall unlocks after child exit. */
    cancelEngineInstall(id: EngineId, jobId: string): Snapshot {
      if (engineInstallJob(id) !== jobId) return deps.snapshot();
      installs.get(id)?.cancel();
      // During verification stop only the status check. Canceling the installer handle cannot affect a finished child.
      engineAborts.get(id)?.abort();
      return deps.snapshot();
    },

    async finishEngineInstall(id: EngineId, jobId: string, done: Promise<InstallResult>): Promise<void> {
      let outcome: InstallResult;
      let recheckAfterCancel = false;
      try {
        outcome = await done;
      } catch (error) {
        outcome = { ok: false, kind: 'execute', detail: `실행 실패. ${message(error)}`, detailI18n: wire('wireEngine.install.fail.execute', { lines: ` ${message(error)}` }), tail: '' };
      }
      if (engineInstallJob(id) !== jobId) return;
      try {
        if (deps.closing()) return;
        if (!outcome.ok) {
          const failedInfo: EngineInfo = { ...deps.engineInfo(id), detail: noteFallback(outcome, outcome.detail) };
          if (outcome.detailI18n) failedInfo.detailI18n = notedWire(outcome, outcome.detailI18n); else delete failedInfo.detailI18n;
          deps.setEngineInfo(id, failedInfo);
          return;
        }
        deps.setEngineInfo(id, { ...deps.engineInfo(id), install: { jobId, phase: 'checking', ...tailFields(outcome.tail) } });
        deps.changed();
        invalidateEngineSearch([id]);
        await allowInstallCheck(id, () => requests.checkEngine(id, true));
        recheckAfterCancel = installCheckStop.has(id);
        if (engineInstallJob(id) !== jobId || deps.closing()) return;
        const info = deps.engineInfo(id);
        if (!recheckAfterCancel && info.state === 'missing') {
          const locate = info.locate ? { ...info.locate, reveal: true } : { searched: '', lines: [], reveal: true };
          const notFound = notFoundDetail(id, outcome.tail);
          const notFoundInfo: EngineInfo = { ...info, detail: noteFallback(outcome, notFound), locate };
          notFoundInfo.detailI18n = notedWire(outcome, notFoundWire(id, outcome.tail));
          deps.setEngineInfo(id, notFoundInfo);
        }
      } finally {
        if (engineInstallJob(id) !== jobId) return;
        const { install: _install, ...rest } = deps.engineInfo(id);
        deps.setEngineInfo(id, rest);
        endEngineInstall(id, jobId);
        if (!deps.closing()) {
          for (const account of deps.accounts(id)) deps.refreshAccount(account.id);
        }
        installs.delete(id);
        installCheckStop.delete(id);
        if (!deps.closing()) deps.changed();
        if (recheckAfterCancel && !deps.closing()) await requests.checkEngine(id);
      }
    },

    // Engine updates.

    /**
     * Reserve the engine and publish progress synchronously so no new run can intervene.
     * Allow new runs while waiting. Start updating at zero children. Only then does startTurn queue new runs.
     */
    startEngineUpdate(id: EngineId): Snapshot {
      // Block individual starts during batch updates. The batch calls beginEngineUpdate directly.
      if (batch.active()) throw new WireError(wire('wireEngine.batch.running'));
      requests.beginEngineUpdate(id);
      autoUpdate.manualStarted(id);
      // Clear stale batch results, including startup failures, when an individual update starts.
      batch.clearFinished();
      return deps.snapshot();
    },

    /** Return the individual job ID and the same done promise stored in installs, resolved after the entire flow. */
    beginEngineUpdate(id: EngineId): { jobId: string; done: Promise<void> } {
      if (!isEngineOn(id, deps.engineEnabled())) throw new WireError(wire('wireEngine.engine.disabledNoInstall'), '꺼진 엔진은 설치하거나 업데이트하지 않습니다. 먼저 엔진을 켜 주세요.');
      if (deps.engineDeletingAccount(id)) throw new WireError(wire('wireEngine.engine.updateDeleting'), '계정 폴더를 지우는 중이야. 끝난 뒤 올려 줘.');
      if (deps.closing()) throw new WireError(wire('wireEngine.engine.installClosing'), '앱 종료를 준비하고 있어.');
      if (installStarting.has(id) || engineInstallJob(id) || engineHasLeftoverInstall(id) || engineUpdateReserved(id)) throw installingError(id);
      const update = deps.engineInfo(id).source?.update;
      if (!update) throw new WireError(wire('wireEngine.engine.updateNotChecked', { name: ENGINE_LABELS[id] }), `${ENGINE_LABELS[id]} 설치본을 아직 확인하지 못했어. 잠시 뒤 다시 눌러 줘.`);
      if (update.by !== 'app') {
        const message = `${update.text}${update.command ? `\n${update.command}` : ''}`;
        const guide = update.textI18n;
        if (!guide) throw new Error(message);
        if (!update.command) throw new WireError(guide, message);
        // Append the command verbatim without translating or executing it. Render wire guidance in both languages as in alreadyAppended.
        if (!t.has(guide.key)) throw new Error(message);
        const render = (language: 'ko' | 'en') => (t.in as (language: 'ko' | 'en', key: string, args?: Record<string, string | number>) => string)(language, guide.key, guide.args);
        const guideArgs = { text: render('ko'), textEn: render('en'), command: update.command };
        throw new WireError(wire('wireEngine.engine.updateGuideCommand', guideArgs), message);
      }
      const jobId = randomUUID();
      const slot: EngineUpdateSlot = { jobId, phase: 'waiting', cancelled: false };
      // Clear the previous summary on update start.
      updateNotes.delete(id);
      const { update: _earlier, ...withoutNote } = deps.engineInfo(id);
      deps.setEngineInfo(id, withoutNote);
      reserveEngineUpdate(id);
      updates.set(id, slot);
      requests.setUpdateView(id, jobId, 'waiting');
      const done = requests.runEngineUpdateFlow(id, slot);
      installs.set(id, { cancel: () => {
        // Outside shutdown, apply update cancellation rules even to install cancellation requests. Reject during file changes.
        if (!deps.closing()) { requests.cancelEngineUpdate(id, jobId); return; }
        slot.cancelled = true;
        slot.wake?.();
        // Allow file changes to finish within the shutdown grace period before interrupting.
        if (slot.mutating && slot.handle) {
          const handle = slot.handle;
          slot.graceTimer = setTimeout(() => handle.cancel(), UPDATE_CLOSE_GRACE_MS);
          slot.graceTimer.unref();
        } else slot.handle?.cancel();
      }, done });
      deps.changed();
      return { jobId, done };
    },

    /** Fix batch targets and return immediately. Return current state if already active. */
    startEngineUpdateAll(engines?: EngineId[]): Snapshot {
      batch.start(engines);
      return deps.snapshot();
    },

    cancelEngineUpdateAll(batchId: string): Snapshot {
      batch.cancel(batchId);
      return deps.snapshot();
    },

    /** Batch check and update status for snapshots. */
    updatesView() {
      return { ...batch.view(checkRound ? { done: checkRound.done, total: checkRound.total } : undefined), auto: autoUpdate.view() };
    },

    /** Summarize automatic update settings and status with codes and keys only, omitting output. */
    autoUpdateState(): EngineAutoUpdateState {
      const view = autoUpdate.view();
      return {
        on: view.on,
        ...(view.lastCheckAt !== undefined ? { lastCheckAt: view.lastCheckAt } : {}),
        ...(view.nextCheckAt !== undefined ? { nextCheckAt: view.nextCheckAt } : {}),
        engines: ENGINE_IDS.map(id => {
          const info = deps.engineInfo(id);
          const updateBy = info.source?.update.by;
          const item = view.items[id];
          const reasonCode = item?.code ?? item?.note?.code;
          const reasonKey = reasonKeyOf(item?.note);
          return {
            engine: id,
            enabled: isEngineOn(id, deps.engineEnabled()),
            included: view.engines[id] !== false,
            ...(updateBy ? { updateBy } : {}),
            ...(info.version ? { installed: info.version } : {}),
            ...(info.latest?.version ? { latest: info.latest.version } : {}),
            ...(info.latest?.compare ? { compare: info.latest.compare } : {}),
            ...(item ? { state: item.state } : {}),
            ...(item?.waitReason ? { waitReason: item.waitReason } : {}),
            // Count current usage on read because the UI field refreshes only when the reason changes.
            ...(item?.state === 'waiting' ? { busyCount: autoBusyCount(id) } : {}),
            ...(item?.at !== undefined ? { at: item.at } : {}),
            ...(reasonCode ? { reasonCode } : {}),
            ...(reasonKey ? { reasonKey } : {}),
          };
        }),
      };
    },

    /** App settings handlers call this after saving automatic update settings. */
    autoUpdateSettingsChanged(): void {
      autoUpdate.settingsChanged();
    },

    /** Include progress in engine status. While waiting, include active requests and open engine terminals. */
    setUpdateView(id: EngineId, jobId: string, phase: EngineInstallPhase, tail?: string): void {
      const waiting = phase === 'waiting' ? engineChildCounts(id) : undefined;
      deps.setEngineInfo(id, { ...deps.engineInfo(id), install: { jobId, phase, action: 'update',
        ...(waiting ? { waitingFor: Math.max(waiting.requests, deps.activeCount(id)), ...(waiting.terminals ? { waitingTerminals: waiting.terminals } : {}) } : {}),
        ...tailFields(tail) } });
    },

    /** For matching job IDs, release pending reservations and wake waiters or stop active owned processes as for installation. */
    cancelEngineUpdate(id: EngineId, jobId: string): Snapshot {
      const slot = updates.get(id);
      if (!slot || slot.jobId !== jobId) return deps.snapshot();
      // Reject cancellation during npm, Homebrew and WinGet writes to avoid corruption. Enforce the UI rule for web and remote requests too.
      if (slot.phase !== 'waiting' && slot.mutating) throw new WireError(wire('wireSetup.update.cancelMutating'), '파일을 바꾸는 중이라 끝날 때까지 기다려 줘.');
      slot.cancelled = true;
      if (slot.phase === 'waiting') slot.wake?.();
      else {
        slot.handle?.cancel();
        // During final verification stop only the status check.
        engineAborts.get(id)?.abort();
      }
      return deps.snapshot();
    },

    /** Lock synchronously at zero children and return true. Return false on cancellation or shutdown. Refresh counts while waiting. */
    waitEngineIdle(id: EngineId, slot: EngineUpdateSlot): Promise<boolean> {
      return new Promise(resolve => {
        let timer: NodeJS.Timeout | undefined;
        let off: (() => void) | undefined;
        const stop = () => { if (timer) clearInterval(timer); off?.(); delete slot.wake; };
        const attempt = () => {
          // Treat engine disablement during the wait as user cancellation.
          if (!slot.cancelled && !isEngineOn(id, deps.engineEnabled())) slot.cancelled = true;
          if (slot.cancelled || deps.closing()) { stop(); resolve(false); return; }
          // Count accepted requests before engine launch too. Locking based only on child count could cause these requests to fail.
          if (deps.activeCount(id) === 0 && beginEngineUpdateIfIdle(id, slot.jobId)) {
            // Update progress in the same synchronous section as locking.
            stop();
            slot.phase = 'running';
            requests.setUpdateView(id, slot.jobId, 'installing');
            deps.changed();
            resolve(true);
            return;
          }
          requests.setUpdateView(id, slot.jobId, 'waiting');
          deps.changed();
        };
        slot.wake = attempt;
        off = onEngineChildrenChange(engine => { if (engine === id) attempt(); });
        // Recheck occasionally for changes without notifications, such as leftover installer processes.
        timer = setInterval(attempt, 1_000);
        timer.unref();
        attempt();
      });
    },

    async runEngineUpdateFlow(id: EngineId, slot: EngineUpdateSlot): Promise<void> {
      const jobId = slot.jobId;
      let note: EngineUpdateNote | undefined;
      let recheckAfterCancel = false;
      let releaseKept: (() => void) | undefined;
      try {
        // Close and block retained connections before waiting. Release in finally on completion, cancellation or failure.
        releaseKept = await deps.holdEngines({ engine: id });
        if (!await requests.waitEngineIdle(id, slot)) {
          // Record cancellation while waiting before locking. Omit waits ended by shutdown.
          if (slot.cancelled && !deps.closing()) note = { ok: false, code: 'cancelled', text: '업데이트를 취소했어.', textI18n: wire('wireWork.update.cancelled') };
          return;
        }
        let before: EngineInfo = deps.engineInfo(id);
        let beforeIdentity: string | undefined;
        let outcome: InstallResult | undefined;
        // Record the app-specified official installer channel on success.
        let passedChannel: 'stable' | 'alpha' | undefined;
        try {
          // Clear discovery and recheck status immediately before classification. Follow the current installation if it changed since selection.
          invalidateEngineSearch([id]);
          const earlier = engineChecks.get(id);
          if (earlier) await earlier.catch(() => undefined);
          await allowInstallCheck(id, () => requests.checkEngine(id, true));
          before = deps.engineInfo(id);
          if (!isEngineOn(id, deps.engineEnabled())) slot.cancelled = true;
          if (slot.cancelled) outcome = { ok: false, kind: 'cancel', detail: '업데이트를 취소했어.', detailI18n: wire('wireWork.update.cancelled'), tail: '' };
          else {
            const found = await resolveEngineSource(id, before.channel);
            beforeIdentity = found?.identity;
            const view = found?.view;
            const appCommand = view?.update.by === 'app' ? view.update.command : undefined;
            if (!found || !view || appCommand === undefined || !found.material) {
              const guide = view?.update.by === 'guide' ? view.update : undefined;
              // Render guidance in both languages as in updateGuideCommand. Omit unknown guidance keys and arguments.
              const guideI18n = guide?.textI18n && t.has(guide.textI18n.key) ? guide.textI18n : undefined;
              const guideIn = (language: 'ko' | 'en') => guideI18n
                ? (t.in as (language: 'ko' | 'en', key: string, args?: Record<string, string | number>) => string)(language, guideI18n.key, guideI18n.args) : '';
              outcome = { ok: false, kind: 'execute', tail: '', detail: guide
                ? `올리기 직전에 설치본이 달라져 여기서 올리지 않아. ${guide.text}`
                : `올리기 직전에 설치본을 확인하지 못해 올리지 않았어.`,
              detailI18n: guide ? (guideI18n ? wire('wireSetup.update.changedBeforeRaise', { text: guideIn('ko'), textEn: guideIn('en') } as { text: string }) : undefined) : wire('wireSetup.update.unverifiedBeforeRaise'),
              ...(guide?.command ? { command: guide.command } : {}) };
            } else if (slot.cancelled || !isEngineOn(id, deps.engineEnabled())) outcome = { ok: false, kind: 'cancel', detail: '업데이트를 취소했어.', detailI18n: wire('wireWork.update.cancelled'), tail: '' };
            else if (deps.closing()) outcome = { ok: false, kind: 'cancel', detail: '앱 종료를 준비하고 있어 올리지 않았어.', detailI18n: wire('wireWork.update.closing'), tail: '' };
            else {
              const plan = requests.updatePlan(id, found.material, appCommand);
              const given = plan.installer ? plan.env.GROK_CHANNEL : undefined;
              if (id === 'grok' && (given === 'stable' || given === 'alpha')) passedChannel = given;
              const handle = runEngineUpdate(plan, jobId, (phase, tail) => {
                if (engineInstallJob(id) !== jobId) return;
                requests.setUpdateView(id, jobId, phase, tail);
                if (!deps.closing()) deps.changed();
              }, () => {
                if (engineInstallJob(id) !== jobId) return;
                const install = deps.engineInfo(id).install;
                deps.setEngineInfo(id, { ...deps.engineInfo(id), detail: LEFTOVER_TEXT, detailI18n: wire('wireSetup.install.leftover'),
                  ...(install ? { install: leftoverInstall(install) } : {}) });
                if (!deps.closing()) deps.changed();
              });
              slot.handle = handle;
              slot.mutating = found.material.type === 'npm' || found.material.type === 'brew' || found.material.type === 'winget';
              // Honor cancellation received during startup.
              if (slot.cancelled) handle.cancel();
              try { outcome = await handle.done; } finally { slot.mutating = false; if (slot.graceTimer) clearTimeout(slot.graceTimer); }
            }
          }
        } catch (error) {
          outcome = { ok: false, kind: 'execute', detail: `실행 실패. ${message(error)}`, detailI18n: wire('wireEngine.update.failed', { lines: ` ${message(error)}` }), tail: '' };
        }
        if (deps.closing()) return;
        // After owned processes exit on any outcome, clear discovery and refresh status, models and the latest version.
        requests.setUpdateView(id, jobId, 'checking', outcome.tail);
        deps.changed();
        invalidateEngineSearch([id]);
        const inflight = engineChecks.get(id);
        if (inflight) await inflight.catch(() => undefined);
        await allowInstallCheck(id, () => requests.checkEngine(id, true, true));
        await engineFills.get(id);
        recheckAfterCancel = installCheckStop.has(id);
        if (deps.closing()) return;
        // On successful app-directed Grok updates, record the channel with the current executable and refresh channel-dependent status.
        // Preserve the update result even if recording fails.
        if (outcome.ok && passedChannel) {
          const target = deps.engineInfo(id);
          const installed = target.versionFull ?? target.version;
          // Record only for matching installations to avoid associating the channel with a different executable.
          const identities = requests.updateIdentities(id, before, target, beforeIdentity);
          const sameInstall = Boolean(before.source && target.source && identities.earlierIdentity === identities.afterIdentity);
          if (installed && sameInstall && target.source) {
            const wrote = await recordGrokConfirmedChannel(deps.dataDir, passedChannel, installed, target.source.path).catch(error => { console.error(`[lair-engine] Grok 채널 기록을 쓰지 못했어. ${message(error)}`); return false; });
            if (wrote && target.channel !== passedChannel && !deps.closing()) {
              await allowInstallCheck(id, () => requests.checkEngine(id, true, true));
              await engineFills.get(id);
              recheckAfterCancel = recheckAfterCancel || installCheckStop.has(id);
              if (deps.closing()) return;
            }
          }
        }
        note = notedUpdate(outcome, requests.updateResult(id, outcome, before, deps.engineInfo(id), beforeIdentity));
      } finally {
        // Stamp completion once for every outcome, including cancellation and failure, so the UI can identify past results.
        if (note) {
          const base = note.textI18n ?? wire('wireWork.update.result.detail', { text: note.text });
          note = { ...note, textI18n: { key: base.key, args: { ...base.args, at: new Date().toISOString() } } };
        }
        if (engineInstallJob(id) === jobId) {
          const { install: _install, ...rest } = deps.engineInfo(id);
          deps.setEngineInfo(id, note ? { ...rest, update: note } : rest);
          endEngineInstall(id, jobId);
        } else if (deps.engineInfo(id).install?.jobId === jobId) {
          // Waiting ended before locking due to cancellation or shutdown.
          const { install: _install, ...rest } = deps.engineInfo(id);
          deps.setEngineInfo(id, note ? { ...rest, update: note } : rest);
        }
        if (note) updateNotes.set(id, note);
        releaseEngineUpdate(id);
        releaseKept?.();
        updates.delete(id);
        installs.delete(id);
        installCheckStop.delete(id);
        if (!deps.closing()) {
          // Wake queued work after additional account checks and post-cancellation rechecks. Early wakeups can leave work on hold for unready accounts.
          const checks = deps.accounts(id).map(account => deps.checkAccount(account.id));
          deps.changed();
          await Promise.allSettled(checks);
          if (recheckAfterCancel && !deps.closing()) await requests.checkEngine(id).catch(() => undefined);
          // startTurn requeues only during active updates, excluding reservations still waiting.
          if (!deps.closing()) deps.wakeFolderWaiters();
        }
      }
    },

    /** Build one execution plan from detected installation data for macOS, Linux and Windows monitoring and fallback execution. */
    updatePlan(id: EngineId, material: EngineUpdateMaterial, command: string): UpdatePlan {
      if (material.type === 'installer') return { engine: id, file: '', args: [], env: material.env, installer: true, command };
      if (material.type === 'self-update') return { engine: id, file: material.binary, args: ['update'], env: {}, installer: false, command };
      return { engine: id, file: material.exec.file, args: material.exec.args, env: material.env ?? {}, installer: false, command };
    },

    /** Compare installation identity before and after updates consistently for summaries and Grok channel storage. */
    updateIdentities(id: EngineId, before: EngineInfo, after: EngineInfo, beforeIdentity?: string): { earlierIdentity: string | undefined; afterIdentity: string | undefined } {
      const known = sourceIdentity.get(id);
      const afterIdentity = after.source && known?.path === after.source.path ? known.identity : after.source ? engineSourceIdentity(id, after.source) : undefined;
      const earlierIdentity = beforeIdentity ?? (before.source ? engineSourceIdentity(id, before.source) : undefined);
      return { earlierIdentity, afterIdentity };
    },

    /** Classify results by installation type and root, semver direction and latest version verification. */
    updateResult(id: EngineId, outcome: InstallResult, before: EngineInfo, after: EngineInfo, beforeIdentity?: string): EngineUpdateNote {
      if (!outcome.ok) return { ok: false, code: outcome.kind === 'cancel' ? 'cancelled' : 'failed', text: outcome.detail, ...(outcome.detailI18n ? { textI18n: outcome.detailI18n } : {}), ...(outcome.command ? { command: outcome.command } : {}) };
      const from = before.versionFull ?? before.version;
      const to = after.versionFull ?? after.version;
      const view = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
      // Compare installations before versions. Use type and root because official and Homebrew updates can change executable paths.
      // Reuse identity computed with detection's supplemental login shell PATH directories. Compute here if absent.
      const { earlierIdentity, afterIdentity } = requests.updateIdentities(id, before, after, beforeIdentity);
      if (after.source && before.source && earlierIdentity !== afterIdentity) {
        const searched = after.locate?.searched;
        const searchedKo = searchedArg(after.locate?.searchedI18n, 'ko');
        const searchedEn = searchedArg(after.locate?.searchedI18n, 'en');
        return { ok: false, code: 'failed', ...view, text: /* i18n-keep: Legacy fallback rendered via textI18n */ `올린 뒤 다른 설치본이 잡혔어(${after.source.path}).${searched ? /* i18n-keep: Legacy fallback rendered via textI18n */ ` 찾아본 곳: ${searched}` : /* i18n-keep: Legacy fallback rendered via textI18n */ ' 자세히를 봐 줘.'}`,
          textI18n: searched ? (searchedKo && searchedEn ? wire('wireSetup.update.otherInstallSearched', { path: after.source.path, searched: searchedKo, searchedEn } as { path: string; searched: string })
            : wire('wireWork.update.result.otherInstallSearched', { path: after.source.path, searched })) : wire('wireWork.update.result.otherInstall', { path: after.source.path }) };
      }
      if (!to) return { ok: false, code: 'unverified', ...view, text: '올린 뒤 엔진 버전을 확인하지 못했어. 다시 확인해 줘.', textI18n: wire('wireWork.update.result.versionUnknown') };
      // Compare versionFull including suffixes when valid semver, falling back to the three numeric version components.
      const comparable = (info: EngineInfo): string | undefined => compareVersions(info.versionFull, info.versionFull) !== undefined ? info.versionFull : info.version;
      const order = compareVersions(comparable(before), comparable(after));
      if (order !== undefined && order < 0) return { ok: true, code: 'updated', ...view, text: `${from} 에서 ${to} 로 올렸어.`, textI18n: wire('wireWork.update.result.raised', { from: from ?? '', to }) };
      if (order !== undefined && order > 0) return { ok: false, code: 'failed', ...view, text: `${from} 에서 ${to} 로 내려갔어. 받은 채널을 자세히에서 봐 줘.`, textI18n: wire('wireWork.update.result.lowered', { from: from ?? '', to }) };
      if (order === undefined && from && from !== to) return { ok: true, code: 'updated', ...view, text: `버전이 ${from} 에서 ${to} 로 바뀌었어.`, textI18n: wire('wireWork.update.result.changed', { from, to }) };
      // Compare the unchanged version with the latest release.
      const latest = after.latest;
      if (latest?.version && !latest.problem) {
        const against = compareVersions(comparable(after), latest.version);
        if (against === 0) return { ok: true, code: 'latest', ...view, text: `이미 최신이야(${latest.version}).`, textI18n: wire('wireWork.update.result.alreadyLatest', { latest: latest.version }) };
        if (against !== undefined && against > 0) return { ok: true, code: 'latest', ...view, text: `지금 버전(${to})이 채널 최신(${latest.version})보다 높아서 그대로 뒀어.`, textI18n: wire('wireWork.update.result.aboveLatest', { to, latest: latest.version }) };
        if (against !== undefined) return { ok: false, code: 'failed', ...view, text: '올렸는데 버전이 그대로야. 다른 설치본이 먼저 잡히는지 자세히를 봐 줘.', textI18n: wire('wireWork.update.result.stillOld') };
      }
      // Report unsupported engines or installation methods separately from failed, unknown or incomparable lookups. Use neutral styling for both.
      const unsupportedKeys = ['wireEngine.latest.unknownHere', 'wireEngine.latest.kiroUnsupported'];
      if (latest?.problemI18n && unsupportedKeys.includes(latest.problemI18n.key)) {
        const unsupported = wire('wireWork.update.result.unchangedUnsupported', { to });
        return { ok: true, code: 'unverified', ...view, text: wireKo(unsupported), textI18n: unsupported };
      }
      return { ok: true, code: 'unverified', ...view, text: `버전이 그대로야(${to}). 최신인지는 확인하지 못했어.`, textI18n: wire('wireWork.update.result.unchangedUnverified', { to }) };
    },

    /** Reject check-engine during installation. Clear manual recheck summaries, invalidate discovery and snapshot after engine and account checks. */
    async checkEngineRequest(engine: EngineId | undefined): Promise<Snapshot> {
      // Recheck additional accounts too.
      const engines: readonly EngineId[] = engine ? [engine] : ENGINE_IDS;
      if (engine && (engineInstallJob(engine) || installStarting.has(engine))) {
        throw installingError(engine);
      }
      const checkable = engines.filter(id => !engineInstallJob(id) && !installStarting.has(id));
      // Only manual rechecks clear the update summary.
      for (const id of checkable) updateNotes.delete(id);
      if (checkable.length) invalidateEngineSearch(checkable);
      // Batch notifications only for untargeted requests. Notify at checking start, after all status checks and after remaining installation and version lookups settle.
      const batched = !engine;
      const hold = batched ? () => undefined : undefined;
      // Advance batch progress per engine after status and metadata finish. Targeted checks also await metadata.
      const round = batched ? { done: 0, total: checkable.length } : undefined;
      if (round) { checkRound = round; batch.clearFinished(); }
      const checkAndFill = async (id: EngineId) => {
        try {
          await requests.checkEngine(id, false, true, false, hold);
          await engineFills.get(id);
        } finally {
          if (round) { round.done += 1; if (checkRound === round && !deps.closing()) deps.changed(); }
        }
      };
      const checks = [...checkable.map(checkAndFill),
        ...deps.accounts().filter(item => checkable.includes(item.engine)).map(item => deps.checkAccount(item.id, hold))];
      if (batched) deps.changed();
      const settled = await Promise.allSettled(checks);
      if (round && checkRound === round) checkRound = undefined;
      if (batched && !deps.closing()) deps.changed();
      const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
      if (failed) throw failed.reason;
      return deps.snapshot();
    },

    /** Model cache shared by account status and ai_targets. */
    models,
    /** Startup slots shared with account status checks. */
    bootSlots,

    /**
     * At startup, preload cached lists once without changing status and register engine and additional account checks with concurrency 3.
     * Prioritize engines and accounts from recently edited conversations. Other paths handle skipped engines.
     * Pass account IDs to prefillAccounts before registering account checks.
     */
    startup(sessions: Iterable<Pick<Session, 'engine' | 'account' | 'updatedAt'>>, skip: readonly EngineId[], prefillAccounts: (ids: readonly string[]) => void): void {
      const accounts = deps.accounts();
      models.load(accounts.map(account => account.id));
      for (const id of ENGINE_IDS) {
        const before = deps.engineInfo(id);
        const filled = models.withSaved(id, before);
        if (filled !== before) deps.setEngineInfo(id, filled);
      }
      prefillAccounts(accounts.map(account => account.id));
      // Track latest conversation modification per engine and account. Keep unused entries last in original order.
      const recent = new Map<string, string>();
      for (const session of sessions) {
        for (const key of [session.engine ?? 'codex', ...(session.account ? [`account:${session.account}`] : [])]) {
          const at = recent.get(key);
          if (!at || at < session.updatedAt) recent.set(key, session.updatedAt);
        }
      }
      const order = <T>(items: readonly T[], key: (item: T) => string) => items.map((item, index) => ({ item, index, at: recent.get(key(item)) ?? '' }))
        .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? 1 : -1)).map(entry => entry.item);
      // Register engine checks before account checks. Group accounts in engine order.
      const engines = order(ENGINE_IDS.filter(id => !skip.includes(id)), id => id);
      const rank = new Map<string, number>(order(ENGINE_IDS, id => id).map((id, index) => [id, index]));
      const byEngine = [...accounts].sort((a, b) => (rank.get(a.engine) ?? 0) - (rank.get(b.engine) ?? 0));
      for (const id of engines) void requests.checkEngine(id, false, false, false, undefined, true).catch(() => undefined);
      for (const account of order(byEngine, account => `account:${account.id}`)) void deps.checkAccount(account.id, undefined, true).catch(() => undefined);
      autoUpdate.start();
    },

    /**
     * For engines without list commands, replace, persist and announce changed lists from runtime ACP responses.
     * Defer to the next check during installation, updates or shutdown.
     */
    liveModels(id: EngineId, list: EngineModel[]): void {
      if (deps.closing() || !list.length || engineInstallJob(id) || updates.has(id)) return;
      const current = deps.engineInfo(id);
      models.remember(id, list, current.version);
      if (JSON.stringify(current.models ?? []) === JSON.stringify(list)) return;
      deps.setEngineInfo(id, { ...current, models: list });
      deps.changed();
    },

    /** Return the existing check promise or undefined synchronously without starting another check. */
    pendingCheck(id: EngineId): Promise<void> | undefined {
      return engineChecks.get(id);
    },

    checkCount(): number {
      return engineChecks.size;
    },

    /** Await current readiness, ignoring rejection. Return immediately if idle without starting a check. */
    engineCheckSettled(id: EngineId): Promise<void> {
      return (engineChecks.get(id) ?? Promise.resolve()).catch(() => undefined);
    },

    /** Whether installation eligibility is being checked. */
    isInstallStarting(id: EngineId): boolean {
      return installStarting.has(id);
    },

    installCount(): number {
      return installs.size;
    },

    /** Cancel checks, clear the startup queue and detach runtime list callbacks on shutdown. */
    abortChecksForClose(): void {
      for (const controller of engineAborts.values()) controller.abort();
      bootSlots.clear();
      for (const id of ENGINE_IDS) bindAcpRunModels(deps.engine(id), undefined);
    },

    /** Cancel and await installs and updates during shutdown via the service's runInstallShutdown callback. */
    async shutdownInstalls(): Promise<void> {
      autoUpdate.stop();
      for (const job of installs.values()) job.cancel();
      await Promise.all([...installs.values()].map(job => job.done));
    },

    /** Collect status checks to await at shutdown when called. */
    pendingChecks(): Promise<void>[] {
      return [...engineChecks.values()];
    },
  };
  return requests;
}

export type EngineRequests = ReturnType<typeof createEngineRequests>;

export type EngineKind = 'check-engine' | 'engine-path' | 'engine-install' | 'engine-install-cancel' | 'engine-update' | 'engine-update-cancel' | 'engine-update-all' | 'engine-update-all-cancel' | 'engine-auto-update-state';

/** Nine engine request handlers preserve handleRequestCore ordering, expressions and synchronous results. */
export function engineHandlers(engines: EngineRequests): AppRequestHandlers<EngineKind> {
  return {
    'check-engine': request => engines.checkEngineRequest(request.engine),
    'engine-path': request => engines.setEnginePathRequest(request.engine, request.path),
    // Reject new installations outside PUBLIC_ENGINE_IDS with engine-hidden.
    'engine-install': request => { assertPublicEngine(request.engine); return engines.startEngineInstall(request.engine); },
    'engine-install-cancel': request => engines.cancelEngineInstall(request.engine, request.jobId),
    'engine-update': request => engines.startEngineUpdate(request.engine),
    'engine-update-cancel': request => engines.cancelEngineUpdate(request.engine, request.jobId),
    'engine-update-all': request => engines.startEngineUpdateAll(request.engines),
    'engine-update-all-cancel': request => engines.cancelEngineUpdateAll(request.batchId),
    'engine-auto-update-state': () => engines.autoUpdateState(),
  };
}
