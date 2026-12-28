// Settings field extracted unchanged from remoteMeta in service.ts.
import { ENGINE_IDS, type Session, type Snapshot, type UpdateStatus, type WorkspaceState } from '../shared/contracts';
import type { InstructionLanguage } from '../shared/engine-text';
import { SUB_SESSION_LIMITS, SUB_SESSION_UNLIMITED } from '../shared/sub-session-types';
import { stricterApprovalCount } from '../logic/approval-override';
import { budgetDefaultSize } from '../logic/budget-display';
import { engineEnabledMap, isPublicEngine, publicScheduleDefault } from '../logic/engines';
import { budgetUnitOf } from './request-budget';
import { appInstructionsInfo } from './app-rules-delivery';
import { upgradeBackupFolder } from './backup';
import type { ChangeStampFields } from './change-stamps';
import { releaseNotesView } from './release-notes-state';
import { runningSettingOf } from './sub-sessions';
import { autoCompactToPhone, effectiveAutoCompact } from './context-cap';
import { STORE_VERSION, recoverySettingsOf, type AppSettings } from './store';

/** Accept only values and callbacks needed for settings, excluding full service and settings objects. */
export interface RemoteMetaSettingsDeps {
  settings: Pick<AppSettings, 'newChat' | 'scheduleDefault' | 'engineLogins' | 'approvalConsent' | 'autoCompactTokens' | 'claudeUserMcp' | 'osNotifications' | 'tags'
    | 'answerDetail' | 'subSessionRunning' | 'outputFolderOff' | 'recovery' | 'engineEnabled' | 'releaseNotes' | 'projectGroups' | 'projectFilters'
    | 'requestBudget'>;
  workspaceState: () => WorkspaceState;
  sessions: () => Iterable<Pick<Session, 'approvalOverride' | 'settingsAssistant'>>;
  newChatDefault: () => Snapshot['newChatDefault'];
  delegationSetting: () => Snapshot['delegation'];
  /** Preview actual engine instructions in the engine language without a conversation. */
  engineLanguageOf: (session: undefined) => InstructionLanguage;
  appActionsOn: () => boolean;
  /** Same as snapshot mcp (server summaries and Codex user MCP switch, excluding secrets, commands and URLs). */
  mcpView: () => Snapshot['mcp'];
  answerLanguageView: () => Snapshot['answerLanguage'];
  stampFields: () => ChangeStampFields;
  storeDirectory: string;
  upgradeFolder: string;
  upgradeBackup: Snapshot['about']['upgradeBackup'];
  appUpdate: UpdateStatus | undefined;
  storageError: string;
  storageErrorI18n: Snapshot['storage']['errorI18n'];
  pendingResults: number;
}

export function remoteMetaSettings(deps: RemoteMetaSettingsDeps) {
  const { settings } = deps;
  const engineOn = engineEnabledMap(settings.engineEnabled);
  // Mobile clients refetch on commonMemoryStamp changes (writes and boundaries) without knowing boundary counts. Keep new fields out of the mobile header.
  const { commonMemoryEdges: _edges, ...stamps } = deps.stampFields();
  // Phones built for the 1-8 range read numbers only, so max stays at that range or the chosen number, and no limit adds a flag.
  const running = runningSettingOf(settings);
  const unlimited = running === SUB_SESSION_UNLIMITED;
  const runningValue = unlimited ? SUB_SESSION_LIMITS.legacyRunningMax : running;
  // Compute one budget unit once for both base size (budget-parts) and value (request-budget-settings).
  const budgetUnit = budgetUnitOf(settings.requestBudget);
  const { scheduleDefault: _scheduleDefault, ...newChatDefault } = deps.newChatDefault();
  return {
    // Seven common-settings values and ranges follow desktop snapshot logic, SUB_SESSION_LIMITS, recoverySettingsOf and engineEnabledMap.
    answerDetail: settings.answerDetail ?? 'simple',
    subSessionRunning: { value: runningValue, min: SUB_SESSION_LIMITS.runningMin, max: Math.max(SUB_SESSION_LIMITS.legacyRunningMax, runningValue), ...(unlimited ? { unlimited } : {}) },
    outputFolderEnabled: settings.outputFolderOff !== true, recovery: recoverySettingsOf(settings.recovery),
    // Mobile engine switches include only released engines (PUBLIC_ENGINE_IDS), excluding retired engines.
    engineEnabled: ENGINE_IDS.filter(engine => isPublicEngine(engine)).map(engine => ({ engine, enabled: engineOn[engine] })),
    // mcp-manage summaries match snapshot mcp and exclude commands, URLs, environment, headers and secrets.
    mcp: deps.mcpView(),
    workspace: deps.workspaceState(), newChatDefault: { ...newChatDefault, efforts: { ...(settings.newChat?.efforts ?? {}) }, speeds: { ...(settings.newChat?.speeds ?? {}) } },
    ...(publicScheduleDefault(settings.scheduleDefault) ? { scheduleDefault: settings.scheduleDefault } : {}),
    ...(settings.engineLogins ? { engineLogins: settings.engineLogins } : {}),
    approvalConsented: Boolean(settings.approvalConsent),
    approvalOverriddenChats: stricterApprovalCount(deps.sessions()),
    // Desktop budget-display pure functions determine budget-parts base size. Send only values to mobile.
    budgetDefaultSize: budgetDefaultSize(budgetUnit), budgetUnit,
    // Preserve legacy mobile values (50 and 70). Centralize token conversion in context-cap.ts.
    autoCompact: autoCompactToPhone(effectiveAutoCompact(settings.autoCompactTokens)), claudeUserMcp: settings.claudeUserMcp === true, delegation: deps.delegationSetting(),
    notifications: { os: settings.osNotifications }, tags: settings.tags ?? [], projectGroups: settings.projectGroups ?? [], projectFilters: settings.projectFilters ?? [], appInstructions: { ...appInstructionsInfo(deps.engineLanguageOf(undefined), deps.appActionsOn()), language: deps.engineLanguageOf(undefined), codex: appInstructionsInfo(deps.engineLanguageOf(undefined), deps.appActionsOn(), { engine: 'codex' }) },
    appActionsEnabled: deps.appActionsOn(), answerLanguage: deps.answerLanguageView(),
    ...stamps,
    about: { version: process.env.LAIR_NEXT_APP_VERSION ?? '', build: process.env.LAIR_NEXT_APP_BUILD ?? '', packaged: process.env.LAIR_NEXT_PACKAGED === '1', storeVersion: STORE_VERSION,
      dataDir: deps.storeDirectory, upgradeBackups: deps.upgradeFolder || upgradeBackupFolder(deps.storeDirectory), upgradeBackup: deps.upgradeBackup,
      ...(deps.appUpdate ? { update: deps.appUpdate } : {}) },
    storage: { error: deps.storageError, pendingResults: deps.pendingResults, ...(deps.storageErrorI18n ? { errorI18n: deps.storageErrorI18n } : {}) } };
}
