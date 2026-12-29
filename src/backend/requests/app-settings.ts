// App settings for notifications, tool prompts, features, auto-compaction, automatic restart, answer language and new chat defaults.
// Accept settings writes during storage errors or pending workspace restarts. appSettingHandlers accesses service state only through deps.
import type { SubSessionRunning } from '../../shared/sub-session-types';
import { markQuickSetup } from '../settings-assistant';
import { forgetUserConsent, keepUserConsent } from '../settings-commit';
import { engineEnabledMap, publicScheduleDefault } from '../../logic/engines';
import { ENGINE_IDS, ENGINE_LABELS, type ApprovalMode, type AutoCompactTokens, type EngineId, type EngineInfo, type Snapshot } from '../../shared/contracts';
import { autoCompactOfRequest, autoCompactToPhone, effectiveAutoCompact } from '../context-cap';
import { ENGINE_SWITCH_REFUSALS } from '../../shared/engine-switch';
import { assertEngineOn, assertPublicEngine } from '../engine-switch';
import { LOCAL_MODELS_PUBLIC } from '../../shared/engine-release-data';
import { explicitSpeed, keepSpeed, type SpeedLists } from './session-model';
import type { AnswerLanguageSetting } from '../../shared/engine-text';
import { MENTION_KINDS, VIEW_OPTION_DEFAULTS, type ViewOptions } from '../../shared/requests/view-options';
import type { BudgetLimits } from '../../shared/request-budget';
import { wire, WireError, type WireText } from '../../shared/i18n/wire';
import type { ScheduleDefault } from '../../shared/new-chat-default';
import type { AppSettings } from '../store';
import type { ScheduleStartOptions } from '../schedules';
import type { StartAccountDeps } from '../start-account';
import type { AppRequestHandlers } from './types';
import { recheckCodexAccountCleanup } from '../codex-home';
import { checkSaveRoot } from '../save-locations';
import { bindComputerSettings } from '../computer-tool';
import type { ComputerUseChoice, ComputerUseEngine } from '../../shared/computer-use';

/** Editable settings fields in the commitSettings draft. */
export type AppSettingDraft = Pick<AppSettings, 'osNotifications' | 'appActionsEnabled' | 'computerUse' | 'autoCompactTokens' | 'outputFolderOff' | 'outputRoot' | 'worktreeRoot' | 'answerLanguage' | 'changeMarks' | 'tokenUsage' | 'emptyPaneOpen' | 'scheduleDefault' | 'newChat' | 'approvalConsent' | 'quickSetup' | 'engineEnabled' | 'engineAutoUpdate' | 'subSessionRunning' | 'requestBudget' | 'releaseNotes'>;

/** Call service-supplied arrow functions on demand. */
export interface AppSettingDeps {
  /** Read-only view of relevant settings. */
  settings(): Readonly<Pick<AppSettings, 'newChat' | 'scheduleDefault' | 'approvalConsent' | 'quickSetup' | 'engineEnabled' | 'engineAutoUpdate' | 'releaseNotes' | 'computerUse'>>;
  /**
   * Apply edit to a fresh copy of current settings and persist it before updating memory.
   * Failure leaves memory unchanged. Replace nested objects and arrays instead of mutating them.
   */
  commitSettings(edit: (draft: AppSettingDraft) => void): void;
  /** Notify via changed() without arguments. */
  /** Use settings notifications only for changes unrelated to phone lists. Otherwise refresh everything. */
  changed(scope?: 'settings'): void;
  /** Current snapshot() without arguments. */
  snapshot(): Snapshot;
  /** Throw the service error for login, logout, deletion or uncertain cleanup blocks. */
  assertAccountPickable(account: string): void;
  /** Engine from accountById, or undefined for missing accounts or local connections hidden in release builds. */
  accountEngine(account: string): EngineId | undefined;
  /** Target rejection reason from engineLoginBlocked for removed logins. */
  removedLoginReason(engine: EngineId): { text: string; i18n: WireText } | undefined;
  /** Resolve outgoing effort via explicitEffort with unchanged arguments. */
  explicitEffort(engine: EngineId, model: string, effort: string | null | undefined, account: string | undefined, strict: boolean): string | null;
  /** Current newChatDefault engine. */
  newChatEngine(): EngineId;
  /** Account and engine lists used by speedsOf in session-model.ts. */
  speedLists(): SpeedLists;
  /** Engine-reported defaultModel when no model is saved. */
  defaultModel(engine: EngineId): string;
  /** Reevaluate all pending requests via wakeFolderWaiters when the app-wide concurrency limit changes. */
  subSessionLimitChanged(): void;
  /** App data directory used to detect storage path overlap. */
  dataDirectory(): string;
}

/** Consent attribution (by), capped at 80 characters and defaulting to this computer. */
const consentBy = (by?: string): string => (by?.trim() || '이 컴퓨터').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');

function newChatEngine(settings: Readonly<Pick<AppSettings, 'newChat' | 'engineEnabled'>>) {
  const on = engineEnabledMap(settings.engineEnabled);
  const saved = settings.newChat?.engine;
  const stored = saved && on[saved] ? saved : undefined;
  return { engine: stored ?? ENGINE_IDS.find(id => on[id]) ?? 'codex', saved: Boolean(stored) };
}

export function createScheduleStartOptions(
  settings: () => Readonly<Pick<AppSettings, 'newChat' | 'engineEnabled' | 'scheduleDefault' | 'accounts' | 'recovery'>>,
  engineDefaultModel: (engine: EngineId) => string,
  accounts: StartAccountDeps,
  accountInfo: (id: string) => EngineInfo,
): ScheduleStartOptions {
  return {
    defaultEngine: () => newChatEngine(settings()).engine,
    // Fall back to the public new chat default for unavailable scheduled engines. Keep the saved choice for when it returns.
    scheduleEngine: () => publicScheduleDefault(settings().scheduleDefault)?.engine,
    defaultModel: engine => settings().newChat?.models[engine] ?? engineDefaultModel(engine),
    engineDefaultModel,
    preferredAccount: engine => {
      const { newChat, accounts } = settings();
      const id = newChat?.accounts?.[engine];
      // Ignore saved local defaults in builds that hide local connections, preserving stored values.
      return id && accounts?.some(account => account.engine === engine && account.id === id && (LOCAL_MODELS_PUBLIC || account.provider?.kind !== 'local')) ? id : undefined;
    },
    recoveryOrder: () => settings().recovery?.order ?? [],
    startFallback: () => settings().recovery?.startFallback,
    accountSwitch: () => settings().recovery?.chatAccountSwitch === true,
    accounts,
    models: engine => {
      const ids = new Set(accounts.engineInfo(engine).models?.map(model => model.id));
      for (const id of accounts.accountIds(engine)) {
        for (const model of accountInfo(id).models ?? []) ids.add(model.id);
      }
      return Array.from(ids, id => ({ id }));
    },
  };
}

export function createAppSettingRequests(deps: AppSettingDeps) {
  bindComputerSettings(deps.settings);
  return {
    /** New chats default to Codex and the engine's default model when no preference is saved. */
    newChatDefault(): Snapshot['newChatDefault'] {
      const { newChat: saved } = deps.settings();
      const scheduleDefault = publicScheduleDefault(deps.settings().scheduleDefault);
      const models = Object.fromEntries(ENGINE_IDS.map(id => [id, saved?.models[id] ?? deps.defaultModel(id)])) as Record<EngineId, string>;
      // For disabled defaults, return the first enabled engine in ENGINE_IDS order without overwriting settings.
      const choice = newChatEngine(deps.settings());
      const engine = choice.engine;
      // Include only listed accounts belonging to the corresponding engine.
      // Preserve null to indicate no default.
      // Like preferredAccount, accountEngine treats hidden local accounts as missing while preserving stored defaults.
      const accounts = Object.fromEntries(Object.entries(saved?.accounts ?? {})
        .filter(([eng, account]) => account === null || deps.accountEngine(account) === eng)) as Partial<Record<EngineId, string | null>>;
      return { engine, model: models[engine], models, ...(scheduleDefault ? { scheduleDefault } : {}), saved: choice.saved, accounts, ...(saved?.loginPicked?.length ? { loginPicked: [...saved.loginPicked] } : {}), approval: saved?.approval ?? 'full', ...(saved?.efforts && Object.keys(saved.efforts).length ? { efforts: { ...saved.efforts } } : {}),
        ...(saved?.speeds && Object.keys(saved.speeds).length ? { speeds: { ...saved.speeds } } : {}) };
    },

    setScheduleDefault(value: ScheduleDefault | null): Snapshot {
      if (value?.engine) assertEngineOn(value.engine, engineEnabledMap(deps.settings().engineEnabled));
      deps.commitSettings(draft => {
        if (value?.engine || value?.any) draft.scheduleDefault = { ...value };
        else delete draft.scheduleDefault;
      });
      deps.changed();
      return deps.snapshot();
    },

    /** Set the selected engine and its model as defaults for new chats. Preserve existing conversations. */
    setNewChatDefault(engine: EngineId, model: string, account?: string | null, effort?: string | null, strict = false, speed?: string | null): Snapshot {
      assertEngineOn(engine, engineEnabledMap(deps.settings().engineEnabled));
      if (typeof account === 'string') {
        deps.assertAccountPickable(account);
        if (deps.accountEngine(account) !== engine) throw new WireError(wire('wireEngine.account.defaultPickNotFound'), '새 대화 기본으로 고른 계정을 찾을 수 없어.');
      }
      const settings = deps.settings();
      const current = settings.newChat;
      // A null account restores the engine's default account for new chats. Omission leaves it unchanged.
      const accounts = { ...(current?.accounts ?? {}) };
      if (account === null) delete accounts[engine];
      else if (account) accounts[engine] = account;
      // Reject defaults that select a removed engine login. Preserve stored null for no default.
      if (accounts[engine] === undefined) {
        const removed = deps.removedLoginReason(engine);
        if (removed) throw new WireError(removed.i18n, removed.text);
      }
      // Accept only effort levels advertised by the selected model. Retain omitted effort only when supported.
      const efforts = { ...(current?.efforts ?? {}) };
      const kept = deps.explicitEffort(engine, model, effort === undefined ? efforts[engine] : effort, accounts[engine] ?? undefined, strict && effort !== undefined);
      if (kept) efforts[engine] = kept; else delete efforts[engine];
      // Check speeds only against the chosen account's list. Reject unsupported explicit values and clear stale omitted values after revalidation.
      const speeds = { ...(current?.speeds ?? {}) };
      const keptSpeed = speed === undefined ? keepSpeed(deps.speedLists(), engine, model, speeds[engine], accounts[engine] ?? undefined)
        : explicitSpeed(deps.speedLists(), engine, model, speed, accounts[engine] ?? undefined);
      if (keptSpeed) speeds[engine] = keptSpeed; else delete speeds[engine];
      deps.commitSettings(draft => {
        draft.newChat = { engine, models: { ...(current?.models ?? {}), [engine]: model },
          ...(Object.keys(accounts).length ? { accounts } : {}), ...(Object.keys(efforts).length ? { efforts } : {}), ...(Object.keys(speeds).length ? { speeds } : {}),
          ...(current?.approval ? { approval: current.approval } : {}) };
        markQuickSetup(draft, 'engine');
      });
      deps.changed();
      return deps.snapshot();
    },

    /** Skip unchanged settings and reject disabling the last enabled engine with last-engine. Preserve conversations and schedules. */
    setEngineEnabled(engine: EngineId, enabled: boolean): Snapshot {
      // Reject enabling hidden engines with engine-hidden. Disabling one returns unchanged below.
      if (enabled) assertPublicEngine(engine);
      const on = engineEnabledMap(deps.settings().engineEnabled);
      if (on[engine] === enabled) return deps.snapshot();
      if (!enabled && !ENGINE_IDS.some(id => id !== engine && on[id])) {
        throw new WireError(wire('wireEngine.switch.lastEngine', { engine: ENGINE_LABELS[engine] }), '켜진 엔진이 하나뿐이라 끌 수 없어.', ENGINE_SWITCH_REFUSALS.last);
      }
      deps.commitSettings(draft => { draft.engineEnabled = { ...draft.engineEnabled, [engine]: enabled }; });
      deps.changed();
      return deps.snapshot();
    },

    /**
     * Update only supplied auto-update fields (global on or engine and enabled). Omit defaults of global off and per-engine on.
     * Skip unchanged writes. Engine requests read saved preferences and handle checks and upgrades separately.
     * Call afterSave before building the snapshot so it reflects cleared pending updates.
     */
    setEngineAutoUpdate(change: { on?: boolean; engine?: EngineId; enabled?: boolean }, afterSave: () => void = () => undefined): Snapshot {
      const current = deps.settings().engineAutoUpdate ?? { on: false, engines: {} };
      const engines = { ...current.engines };
      if (change.engine !== undefined && change.enabled !== undefined) { if (change.enabled) delete engines[change.engine]; else engines[change.engine] = false; }
      const next = { on: change.on ?? current.on, engines };
      if (next.on === current.on && JSON.stringify(next.engines) === JSON.stringify(current.engines)) return deps.snapshot();
      deps.commitSettings(draft => { if (!next.on && !Object.keys(next.engines).length) delete draft.engineAutoUpdate; else draft.engineAutoUpdate = next; });
      afterSave();
      deps.changed();
      return deps.snapshot();
    },

    /** Store any of the three new chat approval modes as supplied. Seed missing defaults from the current view. */
    setNewChatApproval(approval: ApprovalMode, consent = false, by?: string): Snapshot {
      const settings = deps.settings();
      // Save first consent in the same write when supplied. Preserve existing by and at.
      const consentNow = consent && !settings.approvalConsent;
      // Full-access consent requires human confirmation by dialog, phone or card. Record even existing consent for the OS user.
      if (approval === 'full' && consent && settings.approvalConsent) keepUserConsent(settings.approvalConsent);
      if (settings.newChat?.approval === approval && !consentNow && settings.quickSetup?.answered?.includes('work-style')) return deps.snapshot();
      const current = settings.newChat ?? { engine: deps.newChatEngine(), models: {} };
      const { approval: _old, ...rest } = current;
      deps.commitSettings(draft => {
        draft.newChat = { ...rest, approval };
        if (consentNow) draft.approvalConsent = { at: new Date().toISOString(), by: consentBy(by) };
        markQuickSetup(draft, 'work-style');
      });
      deps.changed();
      return deps.snapshot();
    },

    approvalConsented: (): boolean => Boolean(deps.settings().approvalConsent),

    /**
     * Enabling app action consent makes full access the new chat default and skips approval cards for AI app actions.
     * Preserve existing at and by on repeated enablement and record consent for the OS user.
     * Disabling clears consent and the OS user record and changes full-access defaults to ask. Preserve per-chat overrides.
     * Use the gateway's device name for people and ai:<conversation ID> for AI app actions.
     */
    setApprovalConsent(on: boolean, by?: string): Snapshot {
      const settings = deps.settings();
      if (!on) {
        // Unsaved defaults imply full access, so switch those to ask too.
        if (!settings.approvalConsent && (settings.newChat?.approval ?? 'full') !== 'full') { forgetUserConsent(); return deps.snapshot(); }
        deps.commitSettings(draft => {
          delete draft.approvalConsent;
          if ((draft.newChat?.approval ?? 'full') === 'full') draft.newChat = { ...draft.newChat, models: draft.newChat?.models ?? {}, approval: 'ask' };
          markQuickSetup(draft, 'work-style');
        });
        forgetUserConsent();
        deps.changed();
        return deps.snapshot();
      }
      if (settings.approvalConsent) keepUserConsent(settings.approvalConsent);
      if (settings.approvalConsent && settings.quickSetup?.answered?.includes('work-style')) return deps.snapshot();
      deps.commitSettings(draft => {
        draft.approvalConsent = settings.approvalConsent ?? { at: new Date().toISOString(), by: consentBy(by) };
        markQuickSetup(draft, 'work-style');
      });
      deps.changed();
      return deps.snapshot();
    },

    /** Auto-compaction token threshold (null uses the engine default, stored as 0). Apply at the next evaluation and pass to the engine at next launch. */
    setAutoCompact(tokens: AutoCompactTokens | null): Snapshot {
      deps.commitSettings(draft => {
        draft.autoCompactTokens = tokens ?? 0;
      });
      deps.changed('settings');
      return deps.snapshot();
    },

    /** Separate output directories for source conversations apply from the next request. Store only deviations from enabled. */
    setOutputFolder(enabled: boolean): Snapshot {
      deps.commitSettings(draft => {
        if (enabled) delete draft.outputFolderOff;
        else draft.outputFolderOff = true;
      });
      deps.changed('settings');
      return deps.snapshot();
    },

    /**
     * Update supplied output and new worktree locations only. Null or empty resets to default. Require existing validated directories.
     * Apply to future requests and worktrees without moving existing directories.
     */
    setSaveLocations(request: { outputRoot?: string | null; worktreeRoot?: string | null }): Snapshot {
      const next = (value: string | null | undefined) => value === undefined ? undefined : value ? checkSaveRoot(value, deps.dataDirectory()) : null;
      const output = next(request.outputRoot), worktree = next(request.worktreeRoot);
      deps.commitSettings(draft => {
        if (output === null) delete draft.outputRoot; else if (output) draft.outputRoot = output;
        if (worktree === null) delete draft.worktreeRoot; else if (worktree) draft.worktreeRoot = worktree;
      });
      deps.changed('settings');
      return deps.snapshot();
    },

    /** Current snapshot without saving or notifying, for deprecated requests. */
    unchanged: (): Snapshot => deps.snapshot(),

    /** Apply supplied display settings immediately and omit defaults. */
    setViewOptions(changes: Partial<Pick<ViewOptions, 'changeMarks' | 'tokenUsage' | 'emptyPaneOpen'>>): Snapshot {
      deps.commitSettings(draft => {
        if (changes.changeMarks === true) delete draft.changeMarks;
        else if (changes.changeMarks === false) draft.changeMarks = false;
        if (changes.tokenUsage === true) delete draft.tokenUsage;
        else if (changes.tokenUsage === false) draft.tokenUsage = false;
        if (changes.emptyPaneOpen === 'grow') delete draft.emptyPaneOpen;
        else if (changes.emptyPaneOpen) draft.emptyPaneOpen = changes.emptyPaneOpen;
      });
      deps.changed('settings');
      return deps.snapshot();
    },

    /**
     * Apply answer language from the next request. Omit the default of following the UI language.
     * Derive UI language from the OS via LAIR_NEXT_LOCALE, passing app.getLocale to the runtime.
     */
    setAnswerLanguage(value: AnswerLanguageSetting): Snapshot {
      deps.commitSettings(draft => {
        if (value === 'screen') delete draft.answerLanguage;
        else draft.answerLanguage = value;
        markQuickSetup(draft, 'answer-language');
      });
      deps.changed();
      return deps.snapshot();
    },

    /**
     * Limit concurrent child conversations per parent. inputs/settings.ts and storage reads accept 'unlimited' or whole numbers from SUB_SESSION_LIMITS.runningMin.
     * Reevaluate waiters after saving. Increases admit queued children immediately and decreases delay only new starts.
     */
    setSubSessionRunning(limit: SubSessionRunning): Snapshot {
      deps.commitSettings(draft => { draft.subSessionRunning = limit; });
      deps.subSessionLimitChanged();
      deps.changed();
      return deps.snapshot();
    },

    /**
     * Validate request budget increments in inputs/settings.ts and again when reading storage.
     * Apply to new budgets and extension increments only. Preserve existing budget caps.
     */
    setRequestBudget(limits: BudgetLimits | null): Snapshot {
      deps.commitSettings(draft => { if (limits === null) delete draft.requestBudget; else draft.requestBudget = limits; });
      deps.changed();
      return deps.snapshot();
    },

    /** Record the version whose release notes appeared per data directory. Validate input format and skip unchanged writes. */
    setReleaseNotesSeen(version: string): Snapshot {
      const current = deps.settings().releaseNotes;
      if (current?.seen === version) return deps.snapshot();
      deps.commitSettings(draft => { draft.releaseNotes = { ...current, seen: version }; });
      deps.changed('settings');
      return deps.snapshot();
    },

    /** Show release notes after updates by default. Store only the disabled setting. */
    setReleaseNotesAfterUpdate(enabled: boolean): Snapshot {
      const { showAfterUpdate: _old, ...rest } = deps.settings().releaseNotes ?? {};
      deps.commitSettings(draft => {
        const next = enabled ? rest : { ...rest, showAfterUpdate: false };
        if (Object.keys(next).length) draft.releaseNotes = next; else delete draft.releaseNotes;
      });
      deps.changed('settings');
      return deps.snapshot();
    },

    setNotifications(os: boolean): Snapshot {
      deps.commitSettings(draft => { draft.osNotifications = os; });
      deps.changed('settings');
      return deps.snapshot();
    },

    setAppActions(enabled: boolean): Snapshot {
      deps.commitSettings(draft => {
        if (enabled) delete draft.appActionsEnabled; else draft.appActionsEnabled = false;
      });
      deps.changed();
      return deps.snapshot();
    },

    setComputerUse(engine: ComputerUseEngine, choice: ComputerUseChoice): Snapshot {
      deps.commitSettings(draft => { draft.computerUse = { ...draft.computerUse, [engine]: choice }; });
      deps.changed();
      return deps.snapshot();
    },
  };
}

export type AppSettingRequests = ReturnType<typeof createAppSettingRequests>;
// Re-export settings comparison and synchronization here to keep service.ts within its line limit.
export { createSettingsCompareRequests, settingsCompareHandlers, type SettingsCompareKind } from '../settings-compare/requests';

/** Resolve saved display settings with defaults for missing fields. */
export function viewOptionsOf(settings: Pick<AppSettings, 'changeMarks' | 'tokenUsage' | 'emptyPaneOpen' | 'mentionHidden'>): ViewOptions {
  return {
    changeMarks: settings.changeMarks !== false,
    tokenUsage: settings.tokenUsage !== false,
    emptyPaneOpen: settings.emptyPaneOpen ?? VIEW_OPTION_DEFAULTS.emptyPaneOpen,
    mentionHidden: MENTION_KINDS.filter(kind => settings.mentionHidden?.includes(kind)),
  };
}

/** Fields spread into Snapshot. Include the fully resolved engineEnabled table. */
export function appSettingViews(settings: Pick<AppSettings, 'autoCompactTokens' | 'outputFolderOff' | 'outputRoot' | 'worktreeRoot' | 'changeMarks' | 'tokenUsage' | 'emptyPaneOpen' | 'mentionHidden' | 'engineEnabled' | 'scheduleDefault'>) {
  return {
    ...(publicScheduleDefault(settings.scheduleDefault) ? { scheduleDefault: settings.scheduleDefault } : {}),
    viewOptions: viewOptionsOf(settings),
    engineEnabled: engineEnabledMap(settings.engineEnabled),
    autoCompactTokens: effectiveAutoCompact(settings.autoCompactTokens), autoCompact: autoCompactToPhone(effectiveAutoCompact(settings.autoCompactTokens)),
    outputFolderOff: settings.outputFolderOff === true,
    ...(settings.outputRoot ? { outputRoot: settings.outputRoot } : {}), ...(settings.worktreeRoot ? { worktreeRoot: settings.worktreeRoot } : {}),
  };
}

/** Request kinds matching appSettingHandlers entries. */
export type AppSettingKind = 'set-notifications' | 'set-app-actions' | 'set-computer-use' | 'set-auto-compact' | 'set-output-folder' | 'set-save-locations' | 'set-answer-language' | 'set-answer-detail' | 'set-view-options' | 'set-new-chat-default' | 'new-chat-default-read' | 'set-engine-enabled' | 'set-engine-auto-update' | 'set-new-chat-approval' | 'set-approval-consent' | 'set-sub-session-running' | 'set-request-budget' | 'release-notes-seen' | 'set-release-notes-after-update';

/**
 * checkEngine starts a background version check on enablement because disabled engines skip checks.
 * autoUpdateChanged notifies the updater after saving to expedite newly enabled checks and clear waits for disabled engines.
 */
export function appSettingHandlers(a: AppSettingRequests, checkEngine: (engine: EngineId) => Promise<void>, autoUpdateChanged: () => void, clearSessionApprovals: () => Snapshot): AppRequestHandlers<AppSettingKind> {
  return {
    'set-notifications': request => a.setNotifications(request.os),
    'set-app-actions': request => a.setAppActions(request.enabled),
    'set-computer-use': request => a.setComputerUse(request.engine, request.choice),
    'set-auto-compact': request => a.setAutoCompact(autoCompactOfRequest(request)),
    'set-output-folder': request => a.setOutputFolder(request.enabled),
    'set-save-locations': request => a.setSaveLocations(request),
    'set-answer-language': request => a.setAnswerLanguage(request.value),
    // Deprecated: change nothing for older views and phones.
    'set-answer-detail': () => a.unchanged(),
    'set-view-options': request => a.setViewOptions({ changeMarks: request.changeMarks, tokenUsage: request.tokenUsage, emptyPaneOpen: request.emptyPaneOpen }),
    // Before selection, recheck lingering Codex processes only for recorded cleanup failures. Otherwise just look up the Map.
    'set-new-chat-default': async request => {
      if (request.scheduleDefault !== undefined) return a.setScheduleDefault(request.scheduleDefault);
      if (typeof request.account === 'string') await recheckCodexAccountCleanup(request.account);
      return a.setNewChatDefault(request.engine, request.model, request.account, request.effort, request.effortStrict === true, request.speed);
    },
    // Return the current NewChatDefaultSnapshot unchanged.
    'new-chat-default-read': () => a.newChatDefault(),
    'set-engine-enabled': request => {
      const snapshot = a.setEngineEnabled(request.engine, request.enabled);
      if (request.enabled) void checkEngine(request.engine).catch(() => undefined);
      return snapshot;
    },
    'set-engine-auto-update': request => a.setEngineAutoUpdate({ on: request.on, engine: request.engine, enabled: request.enabled }, autoUpdateChanged),
    // Honor applyAll only with saved full access and recorded consent. Save first so retrying can finish partial cleanup.
    'set-new-chat-approval': (request, _remote, _temp, caller) => {
      const snapshot = a.setNewChatApproval(request.approval, request.consent === true, caller?.via === 'ai' ? `ai:${caller.sessionId}` : request.by);
      // AI app actions receive an abbreviated snapshot that cannot establish consent.
      if (!request.applyAll || request.approval !== 'full' || !a.approvalConsented()) return snapshot;
      return clearSessionApprovals();
    },
    // Attribute AI actions to the calling conversation because the gateway labels local requests as this computer.
    'set-approval-consent': (request, _remote, _temp, caller) => a.setApprovalConsent(request.on !== false, caller?.via === 'ai' ? `ai:${caller.sessionId}` : request.by),
    'set-sub-session-running': request => a.setSubSessionRunning(request.limit),
    'set-request-budget': request => a.setRequestBudget(request.limits),
    'release-notes-seen': request => a.setReleaseNotesSeen(request.version),
    'set-release-notes-after-update': request => a.setReleaseNotesAfterUpdate(request.enabled),
  };
}
