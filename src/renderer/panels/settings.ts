// Settings rendering, terminal appearance, delegation, language, workspace restart and persistence.
import { renderAcpEngines } from '../acp-engines-view.js';
import { isPublicEngine } from '../../logic/engines.js';
import { openSettingsAssistant } from '../quick-setup.js';
import { t as quickText } from '../../shared/i18n/quick-setup.js';
import { renderRolePolicy } from '../role-policy-view.js';
import { AUTO_COMPACT_LEGACY, AUTO_COMPACT_MAX_TOKENS, AUTO_COMPACT_MIN_TOKENS, COMMAND_CONSENT_VERSION, ENGINE_LABELS, type AutoCompactTokens, type EngineId, type Snapshot } from '../../shared/contracts.js';
import { compactChoices, exactTokens, freeCompactSupported, globalAutoCompact, readCompactInput, renderCompactRanges } from '../auto-compact-settings.js';
import type { AnswerLanguageSetting } from '../../shared/engine-text.js';
import type { AnswerDetail } from '../../shared/requests/answer-detail.js';
import { type EmptyPaneOpen, type MentionKind } from '../../shared/requests/view-options.js';
import { renderSpeechSettings } from '../dictation.js';
import { renderReadSettings } from '../read-aloud.js';
import { isWebClient, setWebNotify, webNotifyOn, webNotifyPermission } from '../web-notify.js';
import { renderAccountDetail, wireAccounts } from '../accounts-view.js';
import { refreshMcpSkills, renderMcpSkills, wireMcpSkills } from '../mcp-skills-view.js';
import { renderMigrate, wireMigrate } from '../migrate-view.js';
import { isUiLanguageSetting, UI_LANGUAGE_NATIVE_NAMES, uiLocale, type UiLanguageSetting } from '../../shared/i18n/core.js';
import { t as shellText } from '../../shared/i18n/shell.js';
import { t as composerText } from '../../shared/i18n/composer.js';
import { t as appActionsText } from '../../shared/i18n/app-actions.js';
import { t as spText } from '../../shared/i18n/settings-panels.js';
import { SHELL_SCRIPT_MAX, SHELL_SCRIPT_NAME } from '../../shared/delegation-types.js';
import { SUB_SESSION_LIMITS } from '../../shared/sub-session-types.js';
import { BUDGET_PRESETS, BUDGET_UNIT_RANGE, type BudgetLimits, type BudgetPresetId, type BudgetUnit } from '../../shared/request-budget.js';
import { t as budgetText } from '../../shared/i18n/budget.js';
import { confirmDialog, toast } from '../modals.js';
import { inputBlockReason, inputOpen, onInputOpenChange, remoteGuestWindow } from '../view-only.js';
import { hostSupports } from '../host-features.js';
import { GUEST_FEATURE_OUTPUT_FOLDER, GUEST_FEATURE_REMOTE_NOTIFY, GUEST_FEATURE_SAVE_LOCATIONS } from '../../remote/shared.js';
import { delegationChangeBlock } from '../direct-delegation.js';
import { preferSetOnClick, savePreferSet } from '../experiments.js';
import { setSuggestionsEnabled, suggestionsEnabled } from '../result-card.js';
import { acceptSnapshot, app, openSession, refreshAllAndWait, scheduleRender, setBusy, setNewChatProjectPath, type BusyFlag } from '../state.js';
import { createBusy, SLOW_CHECK_DELAY } from '../busy.js';
import { t as engineText } from '../../shared/i18n/engines.js';
import { escapeHtml, messageOf, node } from '../util.js';
import { newChatMemoryOff, newChatWeb, renderDefaultPicker, renderFolderRoot, wireDefaultPicker } from '../model-picker.js';
import { renderSaveLocations, wireSaveLocations } from '../save-locations.js';
import { renderRecoverySettings } from '../recovery-view.js';
import { clearRowSave, paintRowSaves, runRowSave, settleRowSave, type RowSaveOptions } from '../inline-save.js';
import { descNodes } from '../frame.js';
import { renderDiagnostics, wireDiagnostics } from '../diagnostics.js';
import { refreshRestoreLeftovers } from '../restore-leftovers.js';
import { enterTrashSettings, renderTrashSettings, wireTrashSettings } from '../trash-settings.js';
import { enterAutoBackupSettings, renderAutoBackupSettings, wireAutoBackupSettings } from '../auto-backup-settings.js';
import { enterArchiveSettings, renderArchiveSettings, wireArchiveSettings } from '../archive-settings.js';
import { openImportedFolders } from '../imported-folders.js';
export { newChatMemoryOff, newChatWeb, afterLeavingSettings, onSettingsPageVisibility, onSettingsShown, onSettingsClose, openSettings, settingsPageNow, settingsPageVisible, registerSettingsDraft };
import { wireInstructions } from '../common-rules.js';
import { saveTerminalSettings, terminalColors, terminalSettings, terminalShells } from '../terminal.js';
import { renderRemoteSettings, wireRemoteSettings } from '../remote-settings.js';
import { colorTheme, effectiveColorTheme, TERMINAL_COLOR_THEMES, TERMINAL_LOOKS, terminalLook, type TerminalLookId, type TerminalThemeId } from '../terminal-styles.js';
import { chooseFolder } from '../host-folder.js';
import { reloadReplySummarySettings, renderReplySummarySettings, wireReplySummarySettings } from '../reply-summary-settings.js';
import { t as settingsText } from '../../shared/i18n/settings.js';
import { afterLeavingSettings, onSettingsClose, onSettingsOpen, openSettings, onSettingsPageVisibility, onSettingsShown, registerSettingsDraft, revealSetting, settingsPageNow, settingsPageVisible } from '../settings-view.js';
import { wireCliSettings } from '../cli-settings.js';
import { clearLanguageReload, markLanguageReload } from '../reload-intent.js';
import { discardReloadSnapshot } from '../reload-snapshot.js';
import { el } from './viewer.js';
import { openAppInstructions } from './text-panels.js';
import { renderUpdate } from './update.js';
// Let the viewer sync the settings indicator without a circular dependency on update.ts.
export { syncUpdateDot } from './update.js';
import { renderReleaseNotesAbout } from '../release-notes-view.js';

/**
 * Progress for Check all in the engine header. The button is fixed. Attach status text once on the header's right.
 * Batch-aware connections already show checking progress n/m in the header. Avoid duplicate text.
 */
const recheckBusy = createBusy(() => document.getElementById('engine-recheck'), {
  status: () => app.snapshot?.engineUpdates ? null : document.getElementById('engine-recheck')?.parentElement ?? null,
  delay: SLOW_CHECK_DELAY,
});

type RowBusy = 'subSessionRunning' | 'answerLanguage' | 'answerDetail' | 'changeMarks' | 'emptyPaneOpen' | 'mentionHidden' | 'appActions' | 'approvalConsent' | 'notifyHost' | 'requestBudget' | 'releaseNotesAfter';
// Track pending saves for settings rows without global busy names to avoid reverting new choices during saves.
const rowSaving = new Set<RowBusy>();

/** Five request budget fields use budget.counter.* labels except time, which uses a settings key. */
const BUDGET_FIELDS = [
  { key: 'timeMinutes', id: 'request-budget-time', name: 'budget.settings.minutes' },
  { key: 'delegations', id: 'request-budget-delegations', name: 'budget.counter.delegations' },
  { key: 'commands', id: 'request-budget-commands', name: 'budget.counter.commands' },
  { key: 'reviews', id: 'request-budget-reviews', name: 'budget.counter.reviews' },
  { key: 'checks', id: 'request-budget-checks', name: 'budget.counter.checks' },
] as const satisfies readonly { key: keyof BudgetLimits; id: string; name: string }[];
/** Preserve numeric fields against snapshot updates during editing or before saving. */
let budgetDraftDirty = false;
/** Typed auto-compaction threshold not saved yet. */
let compactDraftDirty = false;

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** Validate ranges for all five fields. Return the first invalid field's guidance as error or limits if all pass. */
function readBudgetFields(): { limits: BudgetLimits } | { error: string } {
  const limits: Partial<Record<keyof BudgetLimits, number>> = {};
  for (const field of BUDGET_FIELDS) {
    const raw = el<HTMLInputElement>(field.id).value.trim();
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const { min, max } = BUDGET_UNIT_RANGE[field.key];
    if (!Number.isSafeInteger(value) || value < min || value > max) return { error: budgetText('budget.settings.invalid', { name: budgetText(field.name), min, max }) };
    limits[field.key] = value;
  }
  return { limits: limits as BudgetLimits };
}

function sameBudgetLimits(a: BudgetLimits | undefined, b: BudgetLimits): boolean {
  return Boolean(a) && BUDGET_FIELDS.every(field => a?.[field.key] === b[field.key]);
}

/** A null target matches only unlimited defaults. Numeric targets require enabled limits and all five matching values. */
function sameBudgetTarget(current: BudgetUnit | undefined, target: BudgetLimits | null): boolean {
  if (!current) return false;
  return target === null ? Boolean(current.defaultUnlimited) : !current.defaultUnlimited && sameBudgetLimits(current, target);
}

const PRESET_NAMES = {
  light: 'budget.settings.presetLight',
  standard: 'budget.settings.presetStandard',
  long: 'budget.settings.presetLong',
} as const satisfies Record<BudgetPresetId, string>;

function renderBudgetSettings(snapshot: typeof app.snapshot): void {
  const unit = snapshot?.budgetUnit;
  // Hide this section on older hosts lacking the value.
  el('cv-request-budget').hidden = Boolean(snapshot) && !unit;
  setText(el('cv-h-budget'), budgetText('budget.settings.title'));
  setText(el('request-budget-title'), budgetText('budget.settings.rowTitle'));
  setText(el('request-budget-hint'), budgetText('budget.settings.hint'));
  const saving = rowSaving.has('requestBudget');
  // Set read-only locks and titles together for connections without input permission. Write only changes to avoid unlocking and relocking on every render.
  const open = inputOpen();
  const locked = !snapshot || app.backendUnavailable || saving || !open;
  const why = open ? '' : inputBlockReason();
  const settle = (control: HTMLElement & { disabled: boolean }) => {
    if (control.disabled !== locked) control.disabled = locked;
    if (control.title !== why) control.title = why;
  };
  for (const field of BUDGET_FIELDS) {
    const { min, max } = BUDGET_UNIT_RANGE[field.key];
    const input = el<HTMLInputElement>(field.id);
    setText(el(`${field.id}-name`), budgetText(field.name));
    setText(el(`${field.id}-range`), budgetText('budget.settings.range', { min, max }));
    // Set min and max once in wireSettingsWorkspace. Update aria-label only when its localized value changes.
    const label = budgetText(field.name);
    if (input.getAttribute('aria-label') !== label) input.setAttribute('aria-label', label);
    if (!budgetDraftDirty && !saving && unit && input.value !== String(unit[field.key])) input.value = String(unit[field.key]);
    settle(input);
  }
  const presets = el('request-budget-presets');
  const presetsLabel = budgetText('budget.settings.presets');
  if (presets.getAttribute('aria-label') !== presetsLabel) presets.setAttribute('aria-label', presetsLabel);
  // Mark unlimited for unlimited defaults or the preset matching all five values. Write only changes.
  const paint = (id: string, name: Parameters<typeof budgetText>[0], pressed: boolean) => {
    const button = el<HTMLButtonElement>(id);
    setText(button, budgetText(name));
    const value = String(pressed);
    if (button.getAttribute('aria-pressed') !== value) button.setAttribute('aria-pressed', value);
    settle(button);
  };
  paint('request-budget-preset-unlimited', 'budget.settings.presetUnlimited', Boolean(unit?.defaultUnlimited));
  for (const preset of BUDGET_PRESETS) {
    paint(`request-budget-preset-${preset.id}`, PRESET_NAMES[preset.id], Boolean(unit) && !unit?.defaultUnlimited && sameBudgetLimits(unit, preset.limits));
  }
}
/** Displayed UI language. Keep the new choice after a switch attempt since it saves even if close preparation is denied. */
let uiLanguageChosen: UiLanguageSetting | null = null;
let uiLanguageSaving = false;

/** Mark manual workspace edits only on folder selection or input. Clear on successful save or revert. */
let workspaceEdited = false;

/** Compare against the exact saved path string normalized by the backend. An initial suggestion alone does not count as saved. */
function workspaceAlreadySaved(workspace: { path?: string | null; pendingPath?: string | null } | null | undefined, value: string): boolean {
  if (!workspace || !value) return false;
  const saved = workspace.pendingPath || workspace.path || '';
  return saved !== '' && value === saved;
}

export function renderSettings() {
  const snapshot = app.snapshot;
  // Even with settings open skip hidden pages until onSettingsShown renders them once on visibility. Render all for unknown page (null).
  const page = settingsPageNow();
  const on = (...pages: string[]) => page === null || pages.includes(page);
  // Read-only remote devices cannot change host settings. Disable changes and explain in title.
  const open = inputOpen();
  const why = open ? '' : inputBlockReason();
  renderRowDescriptions();
  const lockWhy = (control: HTMLElement & { disabled: boolean }) => { if (!open) control.disabled = true; control.title = why; };
  // Conversation page
  if (on('conversation')) {
    // Settings assistant shortcut and access state.
    el<HTMLButtonElement>('settings-assistant-open').textContent = quickText('quickSetup.title');
    const lock = el('conversation-lock');
    if (lock.textContent !== why) lock.textContent = why;
    lock.hidden = open;
    el<HTMLButtonElement>('settings-assistant-open').disabled = app.backendUnavailable;
    lockWhy(el<HTMLButtonElement>('settings-assistant-open'));
    // Use the button description as title when unlocked.
    if (open) el<HTMLButtonElement>('settings-assistant-open').title = quickText('quickSetup.desc');
  }
  // Delegation page
  if (on('delegation')) {
    const delegationLock = el('delegation-lock');
    if (delegationLock.textContent !== why) delegationLock.textContent = why;
    delegationLock.hidden = open;
    // Build concurrent sub-conversation choices once from SUB_SESSION_LIMITS. Hide the row on older hosts missing the value.
    const subRunning = el<HTMLSelectElement>('sub-session-running');
    if (!subRunning.options.length) {
      for (let value = SUB_SESSION_LIMITS.runningMin; value <= SUB_SESSION_LIMITS.runningMax; value++) subRunning.add(new Option(String(value), String(value)));
    }
    el('row-sub-session-running').hidden = Boolean(snapshot) && snapshot?.subSessionRunning === undefined;
    if (!snapshot) subRunning.value = '';
    else if (!rowSaving.has('subSessionRunning') && snapshot?.subSessionRunning !== undefined) subRunning.value = String(snapshot.subSessionRunning);
    subRunning.disabled = !snapshot || app.backendUnavailable || rowSaving.has('subSessionRunning');
    lockWhy(subRunning);
    renderBudgetSettings(snapshot);
    renderDelegationSettings();
    renderRolePolicy();
  }

  const workspace = snapshot?.workspace;
  const restart = el<HTMLButtonElement>('workspace-restart');
  // Workspace page
  if (on('workspace')) {
    const workspaceLock = el('workspace-lock');
    if (workspaceLock.textContent !== why) workspaceLock.textContent = why;
    workspaceLock.hidden = open;
    const path = el<HTMLInputElement>('workspace-path');
    // Fill untouched fields with the saved real path reported by the host. Preserve edited fields.
    if (workspace) {
      const saved = workspace.pendingPath || workspace.path || workspace.suggestedPath || '';
      if (!workspaceEdited) path.value = saved;
    }
    el('workspace-current').textContent = workspace?.path ? spText('settingsPanels.workspace.current', { path: workspace.path }) : spText('settingsPanels.workspace.none');
    el('workspace-inside-app').hidden = !workspace?.insideApp;
    el('workspace-status').textContent = workspace?.problem || (workspace?.restartRequired
      ? spText('settingsPanels.workspace.pending', { path: workspace.pendingPath || '' })
      : workspace?.path ? spText('settingsPanels.workspace.restartNeeded') : spText('settingsPanels.workspace.confirmToUse'));
    el('workspace-status').classList.toggle('is-pending', Boolean(workspace?.restartRequired) && !workspace?.problem);
    restart.hidden = !workspace?.restartRequired;
    // Create outputs in a separate folder. Preserve new choices during saving.
    const outputFolder = el<HTMLInputElement>('output-folder');
    el('row-output-folder').hidden = !hostSupports(GUEST_FEATURE_OUTPUT_FOLDER);
    if (!app.outputFolderSaving) outputFolder.checked = snapshot?.outputFolderOff !== true;
    outputFolder.disabled = !snapshot || app.backendUnavailable || app.outputFolderSaving;
    lockWhy(outputFolder);
    const changing = app.workspaceChoosing || app.workspaceSaving || app.restarting || app.backendUnavailable;
    el<HTMLButtonElement>('workspace-choose').disabled = changing || !snapshot;
    lockWhy(el<HTMLButtonElement>('workspace-choose'));
    const saveButton = el<HTMLButtonElement>('workspace-save');
    // Disable when matching the next-start folder or current workspace if none is pending. Main process validation accepts only paths selected this run.
    const alreadySaved = workspaceAlreadySaved(workspace, path.value);
    saveButton.disabled = changing || !snapshot || !path.value || alreadySaved;
    saveButton.title = alreadySaved ? (workspace?.pendingPath ? spText('settingsPanels.workspace.savedPending') : spText('settingsPanels.workspace.savedAlready')) : '';
    if (!open) { saveButton.disabled = true; saveButton.title = why; }
    saveButton.textContent = app.workspaceSaving ? shellText('shell.workspaceSaving') : shellText('shell.workspaceSave');
    restart.disabled = changing || Boolean(snapshot?.storage.error || snapshot?.storage.pendingResults);
    lockWhy(restart);
    // Restart in a remote window restarts the host. Name the target before the verb.
    restart.textContent = app.restarting ? shellText('shell.workspaceRestarting') : window.lair.remote.mode === 'remote' ? shellText('shell.workspaceRestartRemote') : shellText('shell.workspaceRestart');
    // Instructions appended by the app to every request
    const instructions = snapshot?.appInstructions;
    el('app-instructions-desc').textContent = spText('settingsPanels.instructions.desc') + (instructions ? spText('settingsPanels.instructions.version', { version: String(instructions.version), chars: instructions.chars.toLocaleString(uiLocale()) }) : '');
    el<HTMLButtonElement>('app-instructions-open').disabled = app.backendUnavailable || app.restarting;
    renderFolderRoot();
    for (const id of ['row-output-root', 'row-worktree-root']) el(id).hidden = !hostSupports(GUEST_FEATURE_SAVE_LOCATIONS);
    renderSaveLocations();
  }
  // Backup page
  if (on('data-backup')) {
    // Show path matching only for conversations imported from earlier Lair versions.
    el('row-import-folders').hidden = !snapshot?.sessions.some(session => session.fromLair);
    // Disable imported folder matching in read-only mode because it changes the connected computer too.
    const importFolders = el<HTMLButtonElement>('records-import-folders');
    importFolders.disabled = false;
    lockWhy(importFolders);
    renderAutoBackupSettings();
    renderArchiveSettings();
    renderTrashSettings();
  }
  // acp-engines-view renders engine summaries, other engines and details. accounts-view renders account details.
  // Grok engine-login now sits in the engine login row under Grok account details. Capabilities and permissions moved into collapsed details.
  const claude = snapshot?.engines?.claude;
  const grok = snapshot?.engines?.grok;
  if (on('engines')) {
    renderAcpEngines();
    renderAccountDetail();
  }
  if (on('mcp-skills')) renderMcpSkills(el('mcp-skills-root'));
  if (on('migrate')) renderMigrate(el('migrate-root'));
  if (on('general')) {
    el<HTMLInputElement>(preferSetOnClick() ? 'set-peek-prefer' : 'set-peek-always').checked = true;
    el<HTMLInputElement>('suggest-toggle').checked = suggestionsEnabled();
    renderUiLanguage();
  }
  if (on('terminal')) renderTerminalSettings();
  if (on('conversation')) {
    // Preserve the selected auto-compaction threshold during saving.
    const compactTokens = autoCompactNow(snapshot), compactNow = String(compactTokens ?? ''), choices = compactChoices(), compactFree = freeCompactSupported();
    document.querySelectorAll<HTMLButtonElement>('[data-auto-compact]').forEach(button => {
      if (!app.autoCompactSaving) {
        const active = button.dataset.autoCompact === compactNow;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      }
      button.disabled = !snapshot || app.backendUnavailable || app.autoCompactSaving;
      button.hidden = Boolean(button.dataset.autoCompact) && !choices.includes(Number(button.dataset.autoCompact));
      lockWhy(button);
    });
    // Older hosts take only the listed thresholds.
    const compactInput = el<HTMLInputElement>('auto-compact-custom');
    el('auto-compact-custom-field').hidden = !compactFree;
    el('auto-compact-ranges').hidden = !compactFree;
    if (!compactDraftDirty && !app.autoCompactSaving && compactInput.value !== compactNow) compactInput.value = compactNow;
    compactInput.disabled = !snapshot || app.backendUnavailable || app.autoCompactSaving;
    lockWhy(compactInput);
    setText(el('auto-compact-custom-range'), shellText('shell.autoCompact.custom.range', { min: exactTokens(AUTO_COMPACT_MIN_TOKENS), max: exactTokens(AUTO_COMPACT_MAX_TOKENS) }));
    if (compactFree) renderCompactRanges(el('auto-compact-range-list'), compactTokens);
    // Render resume after interruption separately for inline editing.
    renderRecoverySettings();
    // Preserve answer language selection during saving. Show the effective language in the current value field.
    // Hide and safely clear this row on older snapshots missing the field.
    const answerState = snapshot?.answerLanguage;
    const answerLanguage = el<HTMLSelectElement>('answer-language');
    el('row-answer-language').hidden = Boolean(snapshot) && !answerState;
    if (!rowSaving.has('answerLanguage')) answerLanguage.value = answerState?.setting ?? 'screen';
    answerLanguage.disabled = !answerState || app.backendUnavailable || rowSaving.has('answerLanguage');
    lockWhy(answerLanguage);
    el('answer-language-state').textContent = !answerState ? ''
      : answerState.setting === 'written' ? shellText('shell.answerLanguage.nowWritten', { name: answerState.current.name })
        : answerState.setting === 'screen' ? shellText('shell.answerLanguage.nowScreen', { name: answerState.current.name })
          : shellText('shell.answerLanguage.now', { name: answerState.current.name });
    // Reply detail level is a backend app setting shared by desktop, web and connected computers. Default to standard.
    const answerDetail = el<HTMLSelectElement>('answer-detail');
    if (!rowSaving.has('answerDetail')) answerDetail.value = snapshot?.answerDetail ?? 'simple';
    answerDetail.disabled = !snapshot || app.backendUnavailable || rowSaving.has('answerDetail');
    lockWhy(answerDetail);
    // Read display preferences only from snapshot.viewOptions and preserve new choices during saving.
    const changeMarks = el<HTMLInputElement>('change-marks');
    if (!rowSaving.has('changeMarks')) changeMarks.checked = snapshot?.viewOptions?.changeMarks !== false;
    changeMarks.disabled = !snapshot || app.backendUnavailable || rowSaving.has('changeMarks');
    lockWhy(changeMarks);
    const emptyPaneOpen = el<HTMLSelectElement>('empty-pane-open');
    if (!rowSaving.has('emptyPaneOpen')) emptyPaneOpen.value = snapshot?.viewOptions?.emptyPaneOpen ?? 'grow';
    emptyPaneOpen.disabled = !snapshot || app.backendUnavailable || rowSaving.has('emptyPaneOpen');
    lockWhy(emptyPaneOpen);
    // Checked @ mention kinds are visible. Read only snapshot.viewOptions.mentionHidden, defaulting to all visible. Allow hiding all.
    const mentionHidden = snapshot?.viewOptions?.mentionHidden ?? [];
    document.querySelectorAll<HTMLInputElement>('[data-mention-kind]').forEach(box => {
      if (!rowSaving.has('mentionHidden')) box.checked = !mentionHidden.includes(box.dataset.mentionKind as MentionKind);
      box.disabled = !snapshot || app.backendUnavailable || rowSaving.has('mentionHidden');
      lockWhy(box);
    });
    renderDefaultPicker();
    // Allow AI to use app features as tools by default. Preserve new choices during saving.
    const appActions = el<HTMLInputElement>('app-actions');
    if (!rowSaving.has('appActions')) appActions.checked = snapshot?.appActionsEnabled !== false;
    appActions.disabled = !snapshot || app.backendUnavailable || rowSaving.has('appActions');
    lockWhy(appActions);
    // App action consent suppresses confirmation cards for AI app actions when enabled.
    const consent = el<HTMLInputElement>('approval-consent');
    if (!rowSaving.has('approvalConsent')) consent.checked = Boolean(snapshot?.approvalConsented);
    consent.disabled = !snapshot || app.backendUnavailable || rowSaving.has('approvalConsent');
    lockWhy(consent);
  }
  renderRemoteSettings();
  // Diagnostics expand below Report a problem in About. Redirect the old data-diagnostics route there.
  if (on('data-about')) renderDiagnostics();
  if (on('speech')) {
    renderSpeechSettings();
    renderReadSettings();
  }
  // Version and updates
  // Show version and build for device and host separately in remote windows. Snapshot information belongs to the host.
  const about = snapshot?.about;
  const mine = window.lair.appInfo;
  const remote = window.lair.remote.mode === 'remote';
  // About describes this app locally and the host app in remote host settings. Device settings have a separate About page for the device version.
  const unknownVersion = spText('settingsPanels.about.unknownVersion');
  const unknownBuild = spText('settingsPanels.about.unknownBuild');
  const kindOf = (packaged: boolean) => spText(packaged ? 'settingsPanels.about.packaged' : 'settingsPanels.about.dev');
  if (on('data-about')) {
    // The logo names the app, so start the card with Version N only. renderUpdate fills the later release number. Keep build, storage format and paths in advanced details.
    const shownVersion = remote ? about?.version : about?.version || mine.version;
    el('about-name').textContent = shownVersion ? spText('settingsPanels.about.name', { version: shownVersion }) : remote && !about ? spText('settingsPanels.about.checking') : unknownVersion;
    const release = about?.update?.current.release;
    el('about-build').textContent = remote && !about ? spText('settingsPanels.about.checking') : spText('settingsPanels.about.advanced', {
      build: about?.build || (remote ? unknownBuild : mine.build || unknownBuild),
      kind: kindOf(about?.packaged ?? (remote ? false : mine.packaged)),
      release: release === null || release === undefined ? spText('settingsPanels.update.noRelease') : spText('settingsPanels.update.release', { n: release }),
      storage: about ? String(about.storeVersion) : unknownBuild,
    });
    el('about-data-dir').textContent = about?.dataDir ?? '';
    el('about-backup-dir').textContent = about?.upgradeBackups ?? '';
    // Show the post-update changes toggle and per-version release history in connected windows as on web.
    // seen and showAfterUpdate reside in the connected computer's data folder. Changes here affect that computer. Version history ships with this app.
    const releaseNotes = snapshot?.releaseNotes;
    // For older web hosts missing this snapshot field hide only the toggle.
    el('row-release-notes-after').hidden = Boolean(snapshot) && !releaseNotes;
    const afterUpdate = el<HTMLInputElement>('rn-after');
    if (!rowSaving.has('releaseNotesAfter')) afterUpdate.checked = releaseNotes?.showAfterUpdate !== false;
    afterUpdate.disabled = !snapshot || app.backendUnavailable || rowSaving.has('releaseNotesAfter');
    lockWhy(afterUpdate);
    renderReleaseNotesAbout(shownVersion || undefined, false);
  }
  if (on('about-device')) {
    el('about-device-version').textContent = isWebClient()
      ? spText('settingsPanels.about.web', { version: about?.version || unknownVersion, build: about?.build || unknownBuild })
      : spText('settingsPanels.about.device', { version: mine.version || unknownVersion, build: mine.build || unknownBuild, kind: kindOf(mine.packaged) });
  }
  // Sync the settings indicator and periodic update checks on every page because other callers depend on them.
  renderUpdate(about?.update, about?.version);
  if (on('data-backup')) {
    // Show one automatic backup made on record format changes or indicate none. Manual backups reside in the chosen folder.
    el('backup-state').textContent = about ? (about.upgradeBackup
      ? spText('settingsPanels.backup.latest', { name: about.upgradeBackup.name, from: about.upgradeBackup.from, to: about.upgradeBackup.to })
      : spText('settingsPanels.backup.none')) : '';
  }
  if (on('mcp-skills')) {
    // Preserve the newly selected Claude Code MCP option during saving.
    const userMcp = document.getElementById('claude-user-mcp') as HTMLInputElement | null;
    if (userMcp) {
      if (!app.userMcpSaving) userMcp.checked = Boolean(snapshot?.claudeUserMcp);
      userMcp.disabled = !snapshot || app.backendUnavailable || app.userMcpSaving;
      lockWhy(userMcp);
    }
  }
  renderReplySummarySettings();
  if (on('notify')) {
  const notify = el<HTMLInputElement>('notify-os');
  // Keep the user's new value while saving.
  if (isWebClient()) {
    // On web show this browser's notification preference independently of host OS notifications.
    if (!app.notificationsSaving) notify.checked = webNotifyOn() && webNotifyPermission() === 'granted';
    notify.disabled = app.notificationsSaving;
    // Web-only permission status. Skip identical text writes.
    const permission = webNotifyPermission();
    const hintText = permission === 'denied' ? spText('settingsPanels.notify.denied')
      : permission === 'unsupported' ? spText('settingsPanels.notify.unsupported') : '';
    const hint = el('notify-web-hint');
    if (hint.textContent !== hintText) hint.textContent = hintText;
  } else {
    if (!app.notificationsSaving) notify.checked = Boolean(snapshot?.notifications.os);
    notify.disabled = !snapshot || app.backendUnavailable || app.notificationsSaving;
    const hint = el('notify-web-hint');
    if (hint.textContent) hint.textContent = '';
  }
  // Connected computer notifications appear only remotely. Web lacks a host field and notifications itself holds the connected computer's value.
  const notifyHost = el<HTMLInputElement>('notify-host');
  el('row-notify-host').hidden = !remoteGuestWindow() || !hostSupports(GUEST_FEATURE_REMOTE_NOTIFY);
  if (!rowSaving.has('notifyHost')) notifyHost.checked = Boolean(snapshot?.notifications.host?.os ?? snapshot?.notifications.os);
  notifyHost.disabled = !snapshot || app.backendUnavailable || rowSaving.has('notifyHost') || !inputOpen();
  notifyHost.title = inputOpen() ? '' : inputBlockReason();
  // Show a lock explanation below the group header only for a visible connected computer row with input disabled. Skip identical text writes.
  const notifyLocked = !el('row-notify-host').hidden && !inputOpen();
  const notifyLock = el('notify-lock');
  const notifyLockText = notifyLocked ? inputBlockReason() : '';
  if (notifyLock.textContent !== notifyLockText) notifyLock.textContent = notifyLockText;
  notifyLock.hidden = !notifyLocked;
  }
  if (on('engines')) {
    const recheck = el<HTMLButtonElement>('engine-recheck');
    const checking = app.engineChecking || Boolean(snapshot?.engineUpdates?.check) || snapshot?.engine.state === 'checking' || claude?.state === 'checking' || grok?.state === 'checking';
    recheck.disabled = checking || app.backendUnavailable || !snapshot;
    lockWhy(recheck);
    recheck.textContent = checking ? shellText('shell.engineRechecking') : shellText('shell.engineRecheck');
  }
  paintRowSaves();
}

/**
 * Split localized conversation default descriptions at the first period followed by a space. Show the first sentence
 * and collapse the rest under More details. Reuse unchanged localized content to preserve expansion.
 */
function renderRowDescriptions(): void {
  const remote = window.lair.remote.mode === 'remote';
  const web = window.lair.appInfo.version === 'web';
  document.querySelectorAll<HTMLElement>('[data-cv-desc]').forEach(host => {
    const key = (web && host.dataset.cvDescWeb) || (remote && host.dataset.cvDescRemote) || host.dataset.cvDesc || '';
    const text = key.startsWith('composer.') ? composerText(key as Parameters<typeof composerText>[0])
      : key.startsWith('appActions.') ? appActionsText(key as Parameters<typeof appActionsText>[0]) : shellText(key as Parameters<typeof shellText>[0]);
    const more = shellText('shell.cv.descMore');
    const signature = `${text}\n${more}`;
    if (host.dataset.cvRendered === signature) return;
    const wasOpen = host.querySelector('details')?.open ?? false;
    host.dataset.cvRendered = signature;
    host.replaceChildren(...descNodes(text, more, wasOpen));
  });
}

/** Shell list states progress from idle through loading to ok or failed. Retry failures once on settings reopen instead of every render. */
let terminalShellsState: 'idle' | 'loading' | 'ok' | 'failed' = 'idle';
/** When shell retrieval fails or returns nothing, show one disabled notice in the picker. */
function lockShellSelect(shell: HTMLSelectElement, textKey: 'settingsPanels.terminal.shellsFailed' | 'settingsPanels.terminal.shellsNone') {
  const option = node('option', '', spText(textKey));
  option.value = '';
  option.disabled = true;
  shell.replaceChildren(option);
  shell.selectedIndex = 0;
  shell.disabled = true;
}
/** Store terminal settings only on this computer. Exclude them from records. */
function renderTerminalSettings() {
  const settings = terminalSettings();
  const shell = el<HTMLSelectElement>('terminal-shell');
  if (terminalShellsState === 'idle') {
    terminalShellsState = 'loading';
    void terminalShells().then(({ shells, defaultId }) => {
      terminalShellsState = 'ok';
      if (!shells.length) { lockShellSelect(shell, 'settingsPanels.terminal.shellsNone'); return; }
      shell.replaceChildren(...shells.map(item => {
        const option = node('option', '', item.id === defaultId ? spText('settingsPanels.terminal.defaultShell', { label: item.label }) : item.label);
        option.value = item.id;
        return option;
      }));
      shell.disabled = false;
      shell.value = shells.some(item => item.id === terminalSettings().shellId) ? terminalSettings().shellId : defaultId;
    }, () => { terminalShellsState = 'failed'; lockShellSelect(shell, 'settingsPanels.terminal.shellsFailed'); });
  } else if (terminalShellsState === 'ok' && !shell.disabled &&settings.shellId && shell.value !== settings.shellId && Array.from(shell.options).some(option => option.value === settings.shellId)) shell.value = settings.shellId;
  const look = el<HTMLSelectElement>('terminal-look');
  if (!look.options.length) look.replaceChildren(...TERMINAL_LOOKS.map(item => {
    const option = node('option', '', item.label);
    option.value = item.id;
    return option;
  }));
  look.value = settings.look;
  el('terminal-look-desc').textContent = terminalLookNote(terminalLook(settings.look).id);
  renderTerminalTheme();
  el<HTMLSelectElement>('terminal-font-size').value = String(settings.fontSize);
  el<HTMLInputElement>('terminal-composer').checked = settings.composer;
}

let themeSwatchKey = '';

/** Append the current appearance's color name to the first default theme option. Preview effective app-themed colors in a small strip below. */
function renderTerminalTheme() {
  const settings = terminalSettings();
  const select = el<HTMLSelectElement>('terminal-theme');
  const autoLabel = spText('settingsPanels.terminal.autoTheme', { name: colorTheme(terminalLook(settings.look).colors)!.label });
  if (!select.options.length) select.replaceChildren(node('option', '', autoLabel), ...TERMINAL_COLOR_THEMES.map(item => {
    const option = node('option', '', item.label);
    option.value = item.id;
    return option;
  }));
  select.options[0].value = 'auto';
  select.options[0].textContent = autoLabel;
  select.value = settings.theme;
  const light = document.documentElement.dataset.theme === 'light';
  // Reuse swatches for unchanged color theme, appearance, theme selection, brightness and screen style. Reading color variables forces document style recalculation.
  const key = `${effectiveColorTheme(settings.look, settings.theme).id}|${settings.look}|${settings.theme}|${light}|${document.documentElement.dataset.uiStyle ?? ''}`;
  if (key === themeSwatchKey && el('terminal-theme-swatch').childElementCount) return;
  themeSwatchKey = key;
  // Resolve colors like the actual terminal, using --ui-term-* styles for app colors.
  const colors = terminalColors(settings);
  const sample = node('span', 'terminal-theme-sample', spText('settingsPanels.terminal.sample'));
  sample.style.background = colors.background ?? '';
  sample.style.color = colors.foreground ?? '';
  el('terminal-theme-swatch').replaceChildren(sample, ...[colors.red, colors.green, colors.yellow, colors.blue, colors.magenta, colors.cyan].map(color => {
    const dot = node('span', 'terminal-theme-dot');
    dot.style.background = color ?? '';
    return dot;
  }));
}

let delegationKey = '';
/** Preserve unfinished shell delegation script text across renders until saving succeeds. */
let shellScriptsDraft: string | null = null;
/** Preserve shell delegation script section expansion across renders. */
let shellScriptsOpen = false;

/**
 * Show consent first when enabling delegation. There is no default target picker. Unassigned roles use
 * the main conversation's target. Configure role targets in delegation policy.
 */
function renderDelegationSettings() {
  const setting = app.snapshot?.delegation;
  const toggle = el<HTMLInputElement>('delegation-toggle');
  // request-gate rejects read-only changes. Disable enablement, command delegation and model controls and explain in title.
  const blockWhy = delegationChangeBlock();
  const busy = !setting || app.backendUnavailable || app.delegationSaving || Boolean(blockWhy);
  // Show enabled only after confirmation and successful saving. Keep displaying the saved off state during confirmation.
  if (!app.delegationSaving) toggle.checked = Boolean(setting?.enabled);
  toggle.disabled = busy;
  toggle.title = blockWhy;
  // If delegation is enabled without a command delegation consent version, request separate consent.
  const commandOn = (setting?.commandConsentVersion ?? 0) >= COMMAND_CONSENT_VERSION;
  const commandOpen = el<HTMLButtonElement>('delegation-command-open');
  commandOpen.hidden = !setting?.enabled || commandOn;
  commandOpen.disabled = busy;
  commandOpen.title = blockWhy;
  el('delegation-state').textContent = !setting ? '' : setting.enabled
    ? `${spText('settingsPanels.delegation.on')}${commandOn ? spText('settingsPanels.delegation.commandOn') : ''}`
    : spText('settingsPanels.delegation.off');
  const host = el('delegation-models');
  const key = JSON.stringify([setting, busy, blockWhy]);
  if (key === delegationKey) return;
  delegationKey = key;
  if (!setting) { host.replaceChildren(); return; }
  host.title = blockWhy;
  host.innerHTML = `<p class="sp-note">${escapeHtml(spText('settingsPanels.delegation.autoNote'))}</p>${blockWhy ? `<p class="sp-note">${escapeHtml(blockWhy)}</p>` : ''}`
    + `<details class="cv-more" data-cv-scripts${shellScriptsOpen ? ' open' : ''}><summary>${escapeHtml(spText('settingsPanels.delegation.scripts.label'))}</summary>`
    + `<div class="sp-stack"><div class="sp-label"><label for="delegation-scripts-input">${escapeHtml(spText('settingsPanels.delegation.scripts.inputLabel'))}</label>`
    + `<span class="sp-desc">${escapeHtml(spText('settingsPanels.delegation.scripts.hint'))}</span></div>`
    + `<input id="delegation-scripts-input" class="lair-input" type="text" spellcheck="false" autocomplete="off" value="${escapeHtml(shellScriptsDraft ?? (setting.shellScripts ?? []).join(', '))}"`
    + ` placeholder="${escapeHtml(spText('settingsPanels.delegation.scripts.placeholder'))}"${busy ? ' disabled' : ''} />`
    + `<div class="lair-settings-actions"><button type="button" class="btn btn-primary delegation-scripts-save"${busy ? ' disabled' : ''}>${escapeHtml(spText('settingsPanels.delegation.scripts.save'))}</button></div></div></details>`;
}

// Check restrictions, handle unchanged values, mark busy, save, then refresh on success or failure before clearing busy and rendering even if refresh fails.
// Clearing early lets stale snapshots revert new choices and incorrectly skip intervening clicks as unchanged.
async function saveSetting(spec: {
  row: string;
  busy: { flag: BusyFlag } | { row: RowBusy };
  blocked: () => boolean;
  same?: () => boolean;
  task: () => Promise<unknown>;
  retry: () => unknown;
  refresh?: boolean;
  done?: () => void;
  options?: RowSaveOptions;
}): Promise<void> {
  const { row, busy, blocked, same, task, retry, refresh = true, done, options } = spec;
  const isBusy = () => 'flag' in busy ? app[busy.flag] : rowSaving.has(busy.row);
  const setOn = (on: boolean) => {
    if ('flag' in busy) setBusy(busy.flag, on);
    else if (on) rowSaving.add(busy.row);
    else rowSaving.delete(busy.row);
  };
  if (blocked() || isBusy()) return;
  if (same?.()) { settleRowSave(row); return; }
  setOn(true); scheduleRender();
  await runRowSave(row, task, async () => {
    try { if (refresh) await refreshAllAndWait(); } finally { setOn(false); scheduleRender(); }
    done?.();
  }, retry, options);
}

async function saveDelegation(enabled: boolean, acceptCommandConsent?: number, shellScripts?: string[]) {
  // Show inline save status on the script row for shell scripts and the delegation row for toggles and command delegation.
  const rowId = shellScripts ? 'row-delegation-models' : 'row-delegation';
  // Retry through the same entry point. For scripts reread saved enablement at retry time. Retain original intent for toggles and command delegation.
  const retry = () => saveDelegation(rowId === 'row-delegation-models' ? app.snapshot?.delegation.enabled ?? enabled : enabled, acceptCommandConsent, shellScripts);
  await saveSetting({
    row: rowId,
    busy: { flag: 'delegationSaving' },
    blocked: () => app.backendUnavailable || !inputOpen() || Boolean(delegationChangeBlock()),
    task: async () => {
      await window.lair.request({ kind: 'set-delegation', enabled,
        ...(acceptCommandConsent !== undefined ? { acceptCommandConsent } : {}), ...(shellScripts ? { shellScripts } : {}) });
      if (shellScripts) shellScriptsDraft = null;
    },
    retry,
    options: { keptDraft: Boolean(shellScripts) },
  });
}

// Share conversation default save handlers between listeners and inline retries to centralize locking, permissions and unchanged value checks.
/** Read current auto-compaction tokens via AUTO_COMPACT_LEGACY for older hosts sending only autoCompact without autoCompactTokens. */
function autoCompactNow(snapshot: Snapshot | null | undefined): number | null {
  return globalAutoCompact(snapshot);
}

async function saveAutoCompact(tokens: number | null): Promise<void> {
  await saveSetting({
    row: 'row-auto-compact',
    busy: { flag: 'autoCompactSaving' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => autoCompactNow(app.snapshot) === tokens,
    // Send legacy {percent} to hosts without autoCompactTokens.
    task: () => window.lair.request(app.snapshot?.autoCompactTokens === undefined
      ? { kind: 'set-auto-compact', percent: tokens === null ? null : (AUTO_COMPACT_LEGACY.find(([, value]) => value === tokens)?.[0] ?? AUTO_COMPACT_LEGACY[0][0]) }
      : { kind: 'set-auto-compact', tokens: tokens as AutoCompactTokens | null }),
    retry: () => saveAutoCompact(tokens),
  });
}

async function saveOutputFolder(enabled: boolean): Promise<void> {
  await saveSetting({
    row: 'row-output-folder',
    busy: { flag: 'outputFolderSaving' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => (app.snapshot ? app.snapshot.outputFolderOff !== true : null) === enabled,
    task: () => window.lair.request({ kind: 'set-output-folder', enabled }),
    retry: () => saveOutputFolder(enabled),
  });
}

async function saveSubSessionRunning(limit: number): Promise<void> {
  await saveSetting({
    row: 'row-sub-session-running',
    busy: { row: 'subSessionRunning' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => app.snapshot?.subSessionRunning === limit,
    task: () => window.lair.request({ kind: 'set-sub-session-running', limit }),
    retry: () => saveSubSessionRunning(limit),
  });
}

/** Save null for unlimited or all five validated values. Affect only new budgets and extension increments. Keep open budgets unchanged. */
async function saveRequestBudget(limits: BudgetLimits | null): Promise<void> {
  await saveSetting({
    row: 'row-request-budget',
    busy: { row: 'requestBudget' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => {
      const unchanged = sameBudgetTarget(app.snapshot?.budgetUnit, limits);
      if (unchanged) budgetDraftDirty = false;
      return unchanged;
    },
    task: () => window.lair.request({ kind: 'set-request-budget', limits }),
    retry: () => saveRequestBudget(limits),
    done: () => { if (sameBudgetTarget(app.snapshot?.budgetUnit, limits)) budgetDraftDirty = false; scheduleRender(); },
    options: { keptDraft: true },
  });
}

/** Validate inputs before submission. For out-of-range values show guidance only. */
function submitRequestBudget(): void {
  const error = el('request-budget-error');
  const read = readBudgetFields();
  if ('error' in read) {
    error.textContent = read.error;
    error.hidden = false;
    return;
  }
  error.hidden = true;
  void saveRequestBudget(read.limits);
}

async function saveAnswerLanguage(value: AnswerLanguageSetting): Promise<void> {
  await saveSetting({
    row: 'row-answer-language',
    busy: { row: 'answerLanguage' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => app.snapshot?.answerLanguage?.setting === value,
    task: () => window.lair.request({ kind: 'set-answer-language', value }),
    retry: () => saveAnswerLanguage(value),
  });
}

async function saveAnswerDetail(value: AnswerDetail): Promise<void> {
  await saveSetting({
    row: 'row-answer-detail',
    busy: { row: 'answerDetail' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => (app.snapshot?.answerDetail ?? 'standard') === value,
    task: () => window.lair.request({ kind: 'set-answer-detail', value }),
    retry: () => saveAnswerDetail(value),
  });
}

async function saveChangeMarks(enabled: boolean): Promise<void> {
  await saveSetting({
    row: 'row-change-marks',
    busy: { row: 'changeMarks' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => (app.snapshot ? app.snapshot.viewOptions?.changeMarks !== false : null) === enabled,
    task: () => window.lair.request({ kind: 'set-view-options', changeMarks: enabled }),
    retry: () => saveChangeMarks(enabled),
  });
}

async function saveEmptyPaneOpen(value: EmptyPaneOpen): Promise<void> {
  await saveSetting({
    row: 'row-empty-pane-open',
    busy: { row: 'emptyPaneOpen' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => (app.snapshot?.viewOptions?.emptyPaneOpen ?? 'grow') === value,
    task: () => window.lair.request({ kind: 'set-view-options', emptyPaneOpen: value }),
    retry: () => saveEmptyPaneOpen(value),
  });
}

/**
 * Build the full hidden kinds list from checkboxes and save it only if changed.
 * Preserve settings for kinds without checkboxes such as board and clipboard. Retry failures with the originally intended value.
 */
async function saveMentionHidden(value?: MentionKind[]): Promise<void> {
  const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('[data-mention-kind]'));
  const onScreen = new Set(boxes.map(box => box.dataset.mentionKind));
  const hidden = value ?? [
    ...boxes.filter(box => !box.checked).map(box => box.dataset.mentionKind as MentionKind),
    ...(app.snapshot?.viewOptions?.mentionHidden ?? []).filter(kind => !onScreen.has(kind)),
  ];
  await saveSetting({
    row: 'row-mention-kinds',
    busy: { row: 'mentionHidden' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => {
      const saved = app.snapshot?.viewOptions?.mentionHidden ?? [];
      return Boolean(app.snapshot) && saved.length === hidden.length && hidden.every(kind => saved.includes(kind));
    },
    task: () => window.lair.request({ kind: 'set-view-options', mentionHidden: hidden }),
    retry: () => saveMentionHidden(hidden),
  });
}

async function saveAppActions(enabled: boolean): Promise<void> {
  await saveSetting({
    row: 'row-app-actions',
    busy: { row: 'appActions' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => (app.snapshot ? app.snapshot.appActionsEnabled !== false : null) === enabled,
    task: () => window.lair.request({ kind: 'set-app-actions', enabled }),
    retry: () => saveAppActions(enabled),
  });
}

/** Toggle app action consent. Confirm only on enablement and revert the checkbox on cancellation. */
async function saveApprovalConsent(on: boolean): Promise<void> {
  const box = el<HTMLInputElement>('approval-consent');
  if (on && !app.snapshot?.approvalConsented) {
    const ok = await confirmDialog({ title: appActionsText('appActions.consent.confirmTitle'), body: appActionsText('appActions.consent.confirmBody'), defaultCancel: true, confirmLabel: appActionsText('appActions.consent.confirm') });
    if (!ok) { box.checked = false; return; }
  }
  await saveSetting({
    row: 'row-approval-consent',
    busy: { row: 'approvalConsent' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => (app.snapshot ? Boolean(app.snapshot.approvalConsented) : null) === on,
    task: () => window.lair.request({ kind: 'set-approval-consent', on }),
    retry: () => saveApprovalConsent(on),
  });
}

/** Toggle post-update changes in app settings, enabled by default. */
async function saveReleaseNotesAfter(enabled: boolean): Promise<void> {
  await saveSetting({
    row: 'row-release-notes-after',
    busy: { row: 'releaseNotesAfter' },
    blocked: () => app.backendUnavailable || !inputOpen(),
    same: () => (app.snapshot?.releaseNotes ? app.snapshot.releaseNotes.showAfterUpdate : null) === enabled,
    task: () => window.lair.request({ kind: 'set-release-notes-after-update', enabled }),
    retry: () => saveReleaseNotesAfter(enabled),
  });
}

/**
 * Share OS notification saving between change events and inline retries. Web uses this browser's notifications.
 * Show success, off and failure inline. Keep a toast only for enabled notifications that cannot be delivered.
 */
async function saveNotifyOs(os: boolean): Promise<void> {
  if (isWebClient()) {
    await saveSetting({
      row: 'row-notify-os',
      busy: { flag: 'notificationsSaving' },
      blocked: () => false,
      same: () => (webNotifyOn() && webNotifyPermission() === 'granted') === os,
      task: async () => {
        const result = await setWebNotify(os);
        if (os && !result.on) throw new Error(result.problem ?? '');
      },
      retry: () => saveNotifyOs(os),
      refresh: false,
      options: { retryClosed: () => null },
    });
    return;
  }
  if (app.backendUnavailable || app.notificationsSaving) { scheduleRender(); return; }
  let problem = '';
  await saveSetting({
    row: 'row-notify-os',
    busy: { flag: 'notificationsSaving' },
    blocked: () => app.backendUnavailable,
    same: () => Boolean(app.snapshot?.notifications.os) === os,
    task: async () => {
      const value = await window.lair.request({ kind: 'set-notifications', os });
      problem = os ? value.notifications.problem ?? '' : '';
    },
    retry: () => saveNotifyOs(os),
    done: () => { if (problem) toast(spText('settingsPanels.notify.osOnProblem', { problem }), 9000); },
    options: { retryClosed: () => app.backendUnavailable ? inputBlockReason() : null },
  });
}

/** Save connected computer notifications in remote windows only. Explain blocked input in the lock banner below the group header. */
async function saveNotifyHost(os: boolean): Promise<void> {
  if (!remoteGuestWindow() || !hostSupports(GUEST_FEATURE_REMOTE_NOTIFY)) return;
  if (!inputOpen()) { scheduleRender(); return; }
  let problem = '';
  await saveSetting({
    row: 'row-notify-host',
    busy: { row: 'notifyHost' },
    blocked: () => app.backendUnavailable,
    same: () => Boolean(app.snapshot?.notifications.host?.os ?? app.snapshot?.notifications.os) === os,
    task: async () => {
      const value = await window.lair.request({ kind: 'set-notifications', os, target: 'host' });
      problem = os ? value.notifications.host?.problem ?? value.notifications.problem ?? '' : '';
    },
    retry: () => saveNotifyHost(os),
    done: () => { if (problem) toast(spText('settingsPanels.notify.hostOnProblem', { problem }), 9000); },
  });
}

/** Insert a small green heading before the created dialog title since confirmDialog lacks a slot there. */
function dialogEyebrow(title: string, eyebrow: string): void {
  const modal = Array.from(document.querySelectorAll<HTMLElement>('.modal-overlay[data-confirm] .modal')).find(item => item.getAttribute('aria-label') === title);
  if (!modal) return;
  modal.insertBefore(node('div', 'cv-dialog-eyebrow', eyebrow), modal.firstChild);
}

/** Build one <ol class="cv-dialog-items"> from [subtitle, sentence] pairs. */
function dialogItems(items: Array<[string, string]>): HTMLElement {
  const list = node('ol', 'cv-dialog-items');
  for (const [label, body] of items) {
    const item = node('li');
    item.append(node('b', '', label), body);
    list.append(item);
  }
  return list;
}

/** Recipient companies by engine for delegation confirmation in display order. Omit OpenCode because its recipient depends on the provider. */
const ENGINE_COMPANIES: Record<Exclude<EngineId, 'opencode'>, string> = { claude: 'Anthropic', codex: 'OpenAI', agy: 'Google', gemini: 'Google', grok: 'xAI', copilot: 'GitHub', cursor: 'Anysphere', kiro: 'AWS', qwen: 'Alibaba Cloud' };
/** Group engines by recipient in ENGINE_COMPANIES order, such as Google (Antigravity and Gemini CLI). */
function delegationCompanies(): string {
  const groups = new Map<string, string[]>();
  for (const [engine, company] of Object.entries(ENGINE_COMPANIES) as Array<[EngineId, string]>) {
    if (!isPublicEngine(engine)) continue;
    groups.set(company, [...groups.get(company) ?? [], ENGINE_LABELS[engine]]);
  }
  return [...groups].map(([company, engines]) => shellText('shell.delegationDialog.company', { company, engines: engines.join('·') })).join(', ');
}

/** Confirm delegation or command delegation enablement using the same save request. Cancel or Escape saves nothing and restores switch focus. */
async function confirmDelegation(command: boolean): Promise<void> {
  const title = shellText(command ? 'shell.delegationCommandDialog.title' : 'shell.delegationDialog.title');
  const commandItem: [string, string] = [shellText('shell.delegationDialog.commandLabel'), shellText('shell.delegationDialog.commandBody')];
  const items: Array<[string, string]> = command ? [commandItem] : [
    [shellText('shell.delegationDialog.sentLabel'), shellText('shell.delegationDialog.sentBody', { companies: delegationCompanies() })],
    [shellText('shell.delegationDialog.usageLabel'), shellText('shell.delegationDialog.usageBody')],
    commandItem,
  ];
  const pending = confirmDialog({
    title, body: '', defaultCancel: true, content: dialogItems(items),
    confirmLabel: shellText(command ? 'shell.delegationCommandOk' : 'shell.delegationConsentOk'),
  });
  dialogEyebrow(title, shellText(command ? 'shell.delegationCommandDialog.eyebrow' : 'shell.delegationDialog.eyebrow'));
  const confirmed = await pending;
  if (confirmed) await saveDelegation(true, COMMAND_CONSENT_VERSION);
  el<HTMLInputElement>('delegation-toggle').focus();
}

/** Use shared shell delegation script name and count rules matching backend set-delegation and storage reads. Return an error reason or deduplicated names. */
function parseShellScripts(text: string): { names: string[] } | { error: string } {
  const names = [...new Set(text.split(/[,\s]+/).filter(Boolean))];
  const bad = names.find(name => !SHELL_SCRIPT_NAME.test(name));
  if (bad !== undefined) return { error: spText('settingsPanels.delegation.scripts.invalid', { name: bad }) };
  if (names.length > SHELL_SCRIPT_MAX) return { error: spText('settingsPanels.delegation.scripts.tooMany', { max: SHELL_SCRIPT_MAX }) };
  return { names };
}

function submitShellScripts(): void {
  const setting = app.snapshot?.delegation;
  const input = document.getElementById('delegation-scripts-input') as HTMLInputElement | null;
  if (!setting || !input || input.disabled) return;
  const parsed = parseShellScripts(input.value);
  if ('error' in parsed) { toast(parsed.error, 5000); return; }
  void saveDelegation(setting.enabled, undefined, parsed.names);
}

/**
 * Keep UI language flags, storage and recovery unchanged. Show save results inline.
 * Use runRowSave failure UI with shell.language.failed and same-value retry. Show deferred application below the row.
 * Indicate success only for application without reload since reload replaces the screen.
 */
async function saveUiLanguage(value: UiLanguageSetting): Promise<void> {
  const outcome = await commitUiLanguage(value);
  if (outcome.kind === 'failed') { const reason = outcome.reason; void runRowSave('row-ui-language', () => Promise.reject(new Error(reason)), undefined, () => saveUiLanguage(value)); }
  else if (outcome.kind === 'saved' && outcome.applied && !outcome.reload) void runRowSave('row-ui-language', () => Promise.resolve(), undefined, () => saveUiLanguage(value));
}

/** Language save outcomes include same (AI checks only), busy while saving and saved with applied false for application next run. */
export type UiLanguageOutcome =
  | { kind: 'same' | 'busy' }
  | { kind: 'failed'; reason: string; reasonKey?: string }
  | { kind: 'saved'; applied: boolean; reload: boolean };

/** Current UI language setting including pending selection. */
export function uiLanguageSettingNow(): UiLanguageSetting { return uiLanguageChosen ?? window.lair.uiLanguageSetting; }

/** Share UI language saving between settings and AI commands (screen-ai-commands.ts). The main process reloads. */
export async function commitUiLanguage(value: UiLanguageSetting, options: { skipSame?: boolean } = {}): Promise<UiLanguageOutcome> {
  if (uiLanguageSaving) return { kind: 'busy' };
  if (options.skipSame && value === uiLanguageSettingNow()) return { kind: 'same' };
  const select = el<HTMLSelectElement>('ui-language');
  const note = document.querySelector<HTMLElement>('#row-ui-language .cv-lang-note');
  // On failure restore both selection and the previous deferral notice.
  const previousNote = note && !note.hidden ? note.textContent ?? '' : '';
  if (note) { note.textContent = ''; note.hidden = true; }
  clearRowSave('row-ui-language');
  const previous = uiLanguageChosen ?? window.lair.uiLanguageSetting;
  uiLanguageSaving = true; uiLanguageChosen = value; scheduleRender();
  // Flag one-time UI restoration only for reloads (reload-intent.ts).
  markLanguageReload();
  let failed: string | null = null; let failedKey: string | undefined;
  let outcome: UiLanguageOutcome = { kind: 'saved', applied: true, reload: false };
  try {
    const result = await window.lair.setUiLanguage(value);
    // Immediately clear the flag and stored recovery bundle without reload (same resolved language or deferred application).
    if (!result.reload) { clearLanguageReload(); discardReloadSnapshot(); }
    if (!result.applied && result.message && note) { note.textContent = result.message; note.hidden = false; }
    outcome = { kind: 'saved', applied: result.applied, reload: result.reload };
  } catch (error) {
    // Prefer actual error text to avoid duplicating retry instructions beside the retry button. Fall back to existing wording.
    failed = messageOf(error); failedKey = (error as { reasonKey?: string } | null)?.reasonKey; if (!failed) { failed = shellText('shell.language.failed'); failedKey = 'shell.language.failed'; }
    clearLanguageReload(); discardReloadSnapshot(); uiLanguageChosen = previous; select.value = previous;
    if (note && previousNote) { note.textContent = previousNote; note.hidden = false; }
  } finally { uiLanguageSaving = false; scheduleRender(); }
  return failed !== null ? { kind: 'failed', reason: failed, ...(failedKey ? { reasonKey: failedKey } : {}) } : outcome;
}

/** UI language at the top of General belongs to this computer or web browser independently of connected host snapshots. */
function renderUiLanguage(): void {
  const select = el<HTMLSelectElement>('ui-language');
  const setting = uiLanguageChosen ?? window.lair.uiLanguageSetting;
  // The main process resolves system language and stores it on the window. Web uses the browser language list.
  const system = window.lair.uiLanguageSystem;
  const labels: Record<UiLanguageSetting, string> = {
    system: shellText('shell.language.system', { language: UI_LANGUAGE_NATIVE_NAMES[system] }),
    ko: UI_LANGUAGE_NATIVE_NAMES.ko,
    en: UI_LANGUAGE_NATIVE_NAMES.en,
  };
  for (const option of Array.from(select.options)) if (isUiLanguageSetting(option.value) && option.textContent !== labels[option.value]) option.textContent = labels[option.value];
  select.value = setting;
  select.disabled = uiLanguageSaving;
  const answerLink = document.getElementById('ui-language-answer-link');
  if (answerLink && answerLink.hidden !== false) answerLink.hidden = false;
  // Answer language descriptions refer to different baselines for local app windows and connected computers including web.
  const answerDesc = document.querySelector<HTMLElement>('#row-answer-language .sp-desc[data-i18n]');
  if (answerDesc) {
    const text = shellText(window.lair.remote.mode === 'remote' ? 'shell.rowAnswerLanguage.spDescRemote' : 'shell.rowAnswerLanguage.spDesc');
    if (answerDesc.textContent !== text) answerDesc.textContent = text;
  }
}

/** Use one dictionary key per terminal appearance ID for descriptions. */
const LOOK_NOTES = {
  lair: () => shellText('shell.terminalLookNote.lair'),
  editor: () => shellText('shell.terminalLookNote.editor'),
  card: () => shellText('shell.terminalLookNote.card'),
  minimal: () => shellText('shell.terminalLookNote.minimal'),
  wt: () => shellText('shell.terminalLookNote.wt'),
  d2coding: () => shellText('shell.terminalLookNote.d2coding'),
} satisfies Record<TerminalLookId, () => string>;
function terminalLookNote(id: string): string {
  return (LOOK_NOTES[id as TerminalLookId] ?? LOOK_NOTES.lair)();
}

/** Call run once on first page visibility per settings opening, including unknown pages (null). Skip repeat visits until reopened. */
function onSettingsPageFirstShown(page: NonNullable<ReturnType<typeof settingsPageNow>>, run: () => void): void {
  let done = false;
  const stopOpen = onSettingsOpen(() => { done = false; });
  const stopShown = onSettingsShown(() => {
    if (done) return;
    // In narrow windows showing only navigation, page contents remain hidden.
    if (!settingsPageVisible()) return;
    const now = settingsPageNow();
    if (now !== null && now !== page) return;
    done = true;
    run();
  });
  window.addEventListener('pagehide', () => { stopOpen(); stopShown(); }, { once: true });
}

/** Call run each time the page becomes visible, including returns from another page. */
function onSettingsPageEntered(page: NonNullable<ReturnType<typeof settingsPageNow>>, run: () => void): void {
  let inside = false;
  const check = () => {
    const now = settingsPageVisible() && settingsPageNow() === page;
    const entered = now && !inside;
    inside = now;
    if (entered) run();
  };
  const stops = [onSettingsShown(check), onSettingsPageVisibility(check), onSettingsClose(check)];
  window.addEventListener('pagehide', event => { if (!event.persisted) for (const stop of stops) stop(); });
}

export function wireSettingsControls() {
  wireDefaultPicker();
  wireSaveLocations();
  wireAccounts(el('eng-detail'));
  wireDiagnostics();
  wireRemoteSettings();
  // Query CLI installation and link handlers only on the first General page visit per opening.
  wireCliSettings(run => onSettingsPageFirstShown('general', run));
  // Revert the switch and confirm before saving enablement. Save disabling immediately.
  el<HTMLInputElement>('delegation-toggle').addEventListener('change', event => {
    const toggle = event.currentTarget as HTMLInputElement;
    if (toggle.checked) { toggle.checked = false; void confirmDelegation(false); return; }
    void saveDelegation(false);
  });
  el('delegation-command-open').addEventListener('click', () => { void confirmDelegation(true); });
  el('delegation-models').addEventListener('input', event => {
    const target = event.target as HTMLElement;
    if (target.id === 'delegation-scripts-input') shellScriptsDraft = (target as HTMLInputElement).value;
  });
  // Capture non-bubbling details toggle events to preserve expansion across renders.
  el('delegation-models').addEventListener('toggle', event => {
    const details = event.target as HTMLElement;
    if (details.matches('[data-cv-scripts]')) shellScriptsOpen = (details as HTMLDetailsElement).open;
  }, true);
  el('delegation-models').addEventListener('click', event => {
    if ((event.target as HTMLElement).closest('.delegation-scripts-save')) submitShellScripts();
  });
}

export function wireSettingsOpen() {
  // Check whether settings can be left before opening app instructions in the right pane.
  // Restore focus to the header settings button on close.
  // Redraw settings without reload when switching between read-only and full access.
  onInputOpenChange(() => { scheduleRender(); });
  el('settings-assistant-open').addEventListener('click', () => { void openSettingsAssistant(); });
  el('app-instructions-open').addEventListener('click', () => afterLeavingSettings(() => openAppInstructions(el('settings-btn'))));
  wireInstructions();
  el('records-import-folders').addEventListener('click', () => { void openImportedFolders(); });
  // Recursively scan old record folders after restoration only on first Data and Backup page visibility per opening.
  onSettingsPageFirstShown('data-backup', () => { void refreshRestoreLeftovers(); });
  wireAutoBackupSettings();
  wireTrashSettings();
  // Both sections go right below the backup group, so the archive wired last ends up above the trash.
  wireArchiveSettings();
  onSettingsPageEntered('data-backup', () => { void enterAutoBackupSettings(); void enterArchiveSettings(); enterTrashSettings(); });
  // Retry failed shell list reads once on settings reopen before rendering below.
  onSettingsOpen(() => { if (terminalShellsState === 'failed') terminalShellsState = 'idle'; });
  // Render skipped settings once on opening or page visibility via renderPanels.
  // Use the visibility hook because the page is still unknown at open time.
  onSettingsShown(() => { renderSettings(); });
}

export function wireSettingsWorkspace() {
  onSettingsOpen(refreshMcpSkills);
  onSettingsOpen(reloadReplySummarySettings);
  onSettingsShown(() => renderMcpSkills(el('mcp-skills-root')));
  // The workspace field has its own Save button. Baseline priority is pending next-start path, current scope, then suggestion.
  const savedWorkspace = () => { const workspace = app.snapshot?.workspace; return workspace ? workspace.pendingPath || workspace.path || workspace.suggestedPath || '' : ''; };
  // Count saving until the outcome is known, including refresh after failure. Skip leave prompts but count during app quit preparation.
  registerSettingsDraft({
    name: spText('settingsPanels.workspace.draftName'),
    // Mark unsaved only for user edits differing from the saved real path, including clearing. On success clear the edit flag and use the returned real path.
    dirty: () => { const value = el<HTMLInputElement>('workspace-path').value; return Boolean(app.snapshot?.workspace) && workspaceEdited && value !== savedWorkspace(); },
    saving: () => app.workspaceSaving,
    discard: () => { workspaceEdited = false; el<HTMLInputElement>('workspace-path').value = savedWorkspace(); clearRowSave('row-workspace'); scheduleRender(); },
  });
  // Each choice stores '' (engine default) or a token count. Lock during saving and restore the refreshed value on failure.
  document.querySelectorAll<HTMLButtonElement>('[data-auto-compact]').forEach(button => button.addEventListener('click', () => {
    compactDraftDirty = false;
    el('auto-compact-error').hidden = true;
    if (button.getAttribute('aria-pressed') === 'true') { scheduleRender(); return; }
    void saveAutoCompact(button.dataset.autoCompact ? Number(button.dataset.autoCompact) : null);
  }));
  const compactInput = el<HTMLInputElement>('auto-compact-custom');
  compactInput.min = String(AUTO_COMPACT_MIN_TOKENS);
  compactInput.max = String(AUTO_COMPACT_MAX_TOKENS);
  compactInput.addEventListener('input', () => { compactDraftDirty = true; el('auto-compact-error').hidden = true; });
  compactInput.addEventListener('change', () => {
    // Clearing the field returns to the saved value.
    if (!compactInput.value && !compactInput.validity.badInput) { compactDraftDirty = false; scheduleRender(); return; }
    const read = readCompactInput(compactInput.value);
    if ('error' in read) { setText(el('auto-compact-error'), read.error); el('auto-compact-error').hidden = false; return; }
    compactDraftDirty = false;
    void saveAutoCompact(read.tokens);
  });
  el<HTMLInputElement>('output-folder').addEventListener('change', () => { void saveOutputFolder(el<HTMLInputElement>('output-folder').checked); });
  el<HTMLSelectElement>('sub-session-running').addEventListener('change', () => {
    const limit = Number(el<HTMLSelectElement>('sub-session-running').value);
    if (Number.isInteger(limit)) void saveSubSessionRunning(limit);
  });
  for (const field of BUDGET_FIELDS) {
    const input = el<HTMLInputElement>(field.id);
    const { min, max } = BUDGET_UNIT_RANGE[field.key];
    input.min = String(min);
    input.max = String(max);
    input.setAttribute('aria-label', budgetText(field.name));
    input.addEventListener('input', () => { budgetDraftDirty = true; el('request-budget-error').hidden = true; });
    input.addEventListener('change', submitRequestBudget);
  }
  el('request-budget-preset-unlimited').addEventListener('click', () => {
    el('request-budget-error').hidden = true;
    // Discard numeric edits. Even if already unlimited and saving is skipped, the next render restores current increments.
    budgetDraftDirty = false;
    scheduleRender();
    void saveRequestBudget(null);
  });
  for (const preset of BUDGET_PRESETS) {
    el(`request-budget-preset-${preset.id}`).addEventListener('click', () => {
      for (const field of BUDGET_FIELDS) el<HTMLInputElement>(field.id).value = String(preset.limits[field.key]);
      el('request-budget-error').hidden = true;
      budgetDraftDirty = true;
      void saveRequestBudget({ ...preset.limits });
    });
  }
  el<HTMLInputElement>('app-actions').addEventListener('change', () => { void saveAppActions(el<HTMLInputElement>('app-actions').checked); });
  el<HTMLInputElement>('approval-consent').addEventListener('change', () => { void saveApprovalConsent(el<HTMLInputElement>('approval-consent').checked); });
  el<HTMLInputElement>('rn-after').addEventListener('change', () => { void saveReleaseNotesAfter(el<HTMLInputElement>('rn-after').checked); });
  el<HTMLSelectElement>('ui-language').addEventListener('change', () => {
    const select = el<HTMLSelectElement>('ui-language');
    if (!isUiLanguageSetting(select.value)) { select.value = uiLanguageChosen ?? window.lair.uiLanguageSetting; return; }
    void saveUiLanguage(select.value);
  });
  // Remote conversation defaults belong to the connected computer. Explain connection problems when unreachable instead of reporting a missing item.
  el('ui-language-answer-link').addEventListener('click', () => revealSetting({ page: 'conversation', row: 'row-answer-language', ...(window.lair.remote.mode === 'remote' ? { reason: settingsText('settings.hostBlocked') } : {}) }));
  el<HTMLSelectElement>('answer-language').addEventListener('change', () => { void saveAnswerLanguage(el<HTMLSelectElement>('answer-language').value as AnswerLanguageSetting); });
  el<HTMLSelectElement>('answer-detail').addEventListener('change', () => { void saveAnswerDetail(el<HTMLSelectElement>('answer-detail').value as AnswerDetail); });
  el<HTMLInputElement>('change-marks').addEventListener('change', () => { void saveChangeMarks(el<HTMLInputElement>('change-marks').checked); });
  document.querySelectorAll<HTMLInputElement>('[data-mention-kind]').forEach(box => box.addEventListener('change', () => { void saveMentionHidden(); }));
  el<HTMLSelectElement>('empty-pane-open').addEventListener('change', () => { void saveEmptyPaneOpen(el<HTMLSelectElement>('empty-pane-open').value as EmptyPaneOpen); });
  el<HTMLInputElement>('workspace-path').addEventListener('input', () => { workspaceEdited = true; scheduleRender(); });
  el('workspace-choose').addEventListener('click', async () => {
    if (app.backendUnavailable || app.workspaceChoosing || app.workspaceSaving || app.restarting) return;
    setBusy('workspaceChoosing', true); scheduleRender();
    try { const path = await chooseFolder('workspace', spText('settingsPanels.workspace.chooseTitle')); if (path) { el<HTMLInputElement>('workspace-path').value = path; workspaceEdited = true; clearRowSave('row-workspace'); } }
    catch (reason) { toast(spText('settingsPanels.workspace.chooseFailed', { reason: messageOf(reason) })); }
    finally { setBusy('workspaceChoosing', false); scheduleRender(); }
  });
  // Show save success or failure inline. Keep selected paths on failure and retry through this handler.
  const saveWorkspace = async (): Promise<void> => {
    const pathInput = el<HTMLInputElement>('workspace-path');
    const sentPath = pathInput.value;
    if (app.backendUnavailable || !sentPath || app.workspaceSaving || app.workspaceChoosing || app.restarting) return;
    if (workspaceAlreadySaved(app.snapshot?.workspace, sentPath)) { settleRowSave('row-workspace'); return; }
    setBusy('workspaceSaving', true); scheduleRender();
    let confirmedPath: string | undefined;
    await runRowSave('row-workspace', async () => {
      const snapshot = await window.lair.request({ kind: 'set-workspace', path: sentPath });
      const workspace = snapshot.workspace;
      confirmedPath = workspace.pendingPath || workspace.path || workspace.suggestedPath || '';
      setNewChatProjectPath('');
      // Keep settings open to show any required restart notice and button on this screen.
    }, async () => {
      try {
        await refreshAllAndWait();
        // On success sync the field to the backend realpath. Preserve intervening draft edits and refresh discrepancies.
        if (confirmedPath !== undefined && pathInput.value === sentPath && savedWorkspace() === confirmedPath) { workspaceEdited = false; pathInput.value = confirmedPath; }
      } finally {
        setBusy('workspaceSaving', false); scheduleRender();
      }
    }, () => saveWorkspace(), { keptDraft: true });
  };
  el('workspace-save').addEventListener('click', () => { void saveWorkspace(); });
  el('workspace-restart').addEventListener('click', () => { void restartForWorkspace(); });
  el('engine-recheck').addEventListener('click', async () => {
    if (app.backendUnavailable || app.engineChecking) return;
    setBusy('engineChecking', true); scheduleRender();
    try {
      // Apply the response snapshot immediately without a full query. Clear progress before resetting engineChecking and rendering.
      await recheckBusy.run(async step => {
        try { await step(engineText('engines.progress.checking'), window.lair.request({ kind: 'check-engine' }).then(snapshot => { acceptSnapshot(snapshot); })); }
        catch (reason) { toast(spText('settingsPanels.engine.recheckFailed', { reason: messageOf(reason) }), 5000); }
      }, { manual: true });
    } finally { setBusy('engineChecking', false); scheduleRender(); }
  });
}

export function wireSettingsNotify() {
  el('set-peek-options').onchange = () => {
    savePreferSet(el<HTMLInputElement>('set-peek-prefer').checked);
    scheduleRender();
  };
  el<HTMLInputElement>('suggest-toggle').addEventListener('change', event => setSuggestionsEnabled((event.currentTarget as HTMLInputElement).checked));
  // Keep terminal settings local. Apply default shell to future shell terminals and font size immediately to open terminals too.
  el<HTMLSelectElement>('terminal-shell').addEventListener('change', event => saveTerminalSettings({ shellId: (event.currentTarget as HTMLSelectElement).value }));
  el<HTMLSelectElement>('terminal-look').addEventListener('change', event => {
    const id = terminalLook((event.currentTarget as HTMLSelectElement).value).id;
    saveTerminalSettings({ look: id });
    el('terminal-look-desc').textContent = terminalLookNote(terminalLook(id).id);
    renderTerminalTheme();
  });
  el<HTMLSelectElement>('terminal-theme').addEventListener('change', event => {
    const value = (event.currentTarget as HTMLSelectElement).value;
    saveTerminalSettings({ theme: colorTheme(value) ? value as TerminalThemeId : 'auto' });
    renderTerminalTheme();
  });
  el<HTMLSelectElement>('terminal-font-size').addEventListener('change', event => saveTerminalSettings({ fontSize: Number((event.currentTarget as HTMLSelectElement).value) }));
  el<HTMLInputElement>('terminal-composer').addEventListener('change', event => { saveTerminalSettings({ composer: (event.currentTarget as HTMLInputElement).checked }); scheduleRender(); });
  wireMcpSkills();
  wireMigrate(el('migrate-root'), {
    onClose: onSettingsClose,
    onShown: onSettingsShown,
    onVisibility: onSettingsPageVisibility,
    pageActive: () => settingsPageVisible() && settingsPageNow() === 'migrate',
    openSession: sessionId => afterLeavingSettings(() => { openSession(sessionId, undefined, 'human'); scheduleRender(); }),
    openEngines: () => openSettings({ page: 'engines' }),
    openSkills: () => openSettings({ page: 'mcp-skills' }),
  });
  document.getElementById('claude-user-mcp')?.addEventListener('change', async event => {
    // Capture the choice before awaiting to preserve it through redraws.
    const enabled = (event.currentTarget as HTMLInputElement).checked;
    if (app.backendUnavailable || app.userMcpSaving) return;
    setBusy('userMcpSaving', true); scheduleRender();
    try {
      await window.lair.request({ kind: 'set-claude-user-mcp', enabled });
      toast(spText(enabled ? 'settingsPanels.mcp.userOn' : 'settingsPanels.mcp.userOff'), 3500);
    } catch (reason) { toast(spText('settingsPanels.mcp.saveFailed', { reason: messageOf(reason) }), 5000); }
    finally { await refreshAllAndWait(); setBusy('userMcpSaving', false); scheduleRender(); }
  });
  wireReplySummarySettings();
  // Toggle OS notifications. The main process shows one confirmation notification when enabled.
  el<HTMLInputElement>('notify-os').addEventListener('change', event => {
    // Capture the choice before awaiting to preserve it through redraws.
    void saveNotifyOs((event.currentTarget as HTMLInputElement).checked);
  });
  // Toggle notifications on the connected computer by changing its settings.
  el<HTMLInputElement>('notify-host').addEventListener('change', event => {
    void saveNotifyHost((event.currentTarget as HTMLInputElement).checked);
  });
}

/** Restart to apply the saved workspace. Shared by settings and startup guidance. */
export async function restartForWorkspace() {
  if (!inputOpen()) { toast(inputBlockReason()); return; }
  const snapshot = app.snapshot;
  if (app.backendUnavailable || app.restarting || app.workspaceSaving || app.workspaceChoosing || !snapshot?.workspace.restartRequired
    || snapshot.storage.error || snapshot.storage.pendingResults) return;
  setBusy('restarting', true); scheduleRender();
  try { await window.lair.restart(); }
  catch (reason) { toast(spText('settingsPanels.workspace.restartFailed', { reason: messageOf(reason) }), 5000); }
  finally { setBusy('restarting', false); scheduleRender(); }
}
