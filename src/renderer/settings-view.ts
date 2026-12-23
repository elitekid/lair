import { t as quickText } from '../shared/i18n/quick-setup.js';
import { t as policyText } from '../shared/i18n/policy.js';
import { t as appActionsText } from '../shared/i18n/app-actions.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { t as settingsText } from '../shared/i18n/settings.js';
import { PRIVACY_URL, TERMS_URL } from './legal-links.js';
import { t as startText } from '../shared/i18n/start.js';
import { t as commonText } from '../shared/i18n/common.js';
/**
 * Settings covers everything below the header. Manage navigation, search, remote target selection, routing,
 * unsaved edits, inert underlying panes and the active region of the remote error overlay.
 * Keep open state, target, last page per target and narrow list/content mode separate from right panel state (app.panel).
 * Other views such as remote settings and panels call this module. Stopping dictation is the only outgoing view call.
 */
import type { EngineId } from '../shared/contracts.js';
import { t } from '../shared/i18n/shell.js';
import { t as mcpSkillsText } from '../shared/i18n/mcp-skills.js';
import { t as migrateText } from '../shared/i18n/migrate.js';
import { t as recoveryText } from '../shared/i18n/recovery.js';
import { t as gitText } from '../shared/i18n/git-settings.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { t as keyboardText } from '../shared/i18n/keyboard.js';
import { GUEST_FEATURE_GIT_SETTINGS, GUEST_FEATURE_HOST_ADMIN, GUEST_FEATURE_MIGRATE_SCAN, GUEST_FEATURE_OUTPUT_FOLDER, GUEST_FEATURE_SAVE_LOCATIONS } from '../remote/shared.js';
import { hostLibraryAvailable } from './browser-web-library.js';
import { stopDictationForSettings } from './dictation.js';
import { endVoiceChat } from './voice-chat.js';
import { hostSupports, onHostFeaturesChange } from './host-features.js';
import { wireGitSettings } from './git-settings-view.js';
import { icon } from './icon-render.js';
import { setInert } from './inert.js';
import { wireSettingsCompare } from './settings-compare.js';
import { confirmDialog, setActionGate, setModalFocusReturn, toast } from './modals.js';
import { closeRemoteScreen, onRemoteScreenClosed, onRemoteScreenOpened, remoteScreenOpen } from './remote-screen.js';
import { START_GATED, startBlocked, startFocus, startGateClosed } from './start-gate.js';
import { messageOf, node } from './util.js';
import { inputOpen, } from './view-only.js';
import { isWebClient } from './web-notify.js';

type Target = 'host' | 'device';
type Key = 'local' | Target;
export type SettingsPage = 'general' | 'ai-instructions' | 'engines' | 'mcp' | 'skills' | 'mcp-skills' | 'migrate' | 'conversation' | 'delegation' | 'workspace' | 'git' | 'browser' | 'terminal' | 'speech' | 'remote' | 'remote-device' | 'notify'
  | 'remote-pair' | 'remote-devices' | 'remote-route' | 'remote-screen' | 'remote-keep' | 'remote-help' | 'remote-connect'
  | 'data-backup' | 'data-diagnostics' | 'data-about' | 'about-device' | 'keyboard';

interface TocEntry { id: string; label: string; icon: string; pages: Array<{ page: SettingsPage; label: string }> }
const entry = (id: string, label: string, iconName: string, ...pages: Array<{ page: SettingsPage; label: string }>): TocEntry => ({ id, label, icon: iconName, pages });
const one = (id: string, label: string, iconName: string, page: SettingsPage) => entry(id, label, iconName, { page, label });
const SUPPORT_URL = 'https://lair.one/support';
const DISCORD_INVITE_URL = 'https://discord.gg/puGfRaHfBb';
/**
 * Nine navigation entries grouped by target in remote windows. Generate labels at use time for localization.
 * Eight remote subpages locally. Remote windows have one page per target.
 */
function buildToc(): Record<Key, TocEntry[]> {
  // Data and About have no subpages. Diagnostics moved to Report an issue in About. PAGE_ALIAS redirects data-diagnostics there.
  const data = one('data', t('shell.dataBackup'), 'package', 'data-backup');
  const about = one('data-info', t('shell.dataAbout'), 'info', 'data-about');
  // Keep all subpages locally. hostRemoteEntries checks individual capabilities for connected windows.
  const remote = entry('remote', t('shell.remote'), 'monitor', { page: 'remote', label: t('shell.toc.overview') }, { page: 'remote-devices', label: t('shell.remoteDevices') },
    { page: 'remote-screen', label: t('shell.remoteScreen') }, { page: 'remote-keep', label: t('shell.remoteKeep') }, { page: 'remote-help', label: t('shell.remoteHelp') });
  const connect = one('remote-connect', t('shell.remoteConnectTitle'), 'arrow-square-out', 'remote-connect');
  return {
    local: [one('general', t('shell.general'), 'gear-six', 'general'), one('keyboard', keyboardText('keyboard.title'), 'keyboard', 'keyboard'), one('engines', t('shell.engines'), 'sparkle', 'engines'), one('ai-instructions', t('shell.aiInstructions'), 'file-text', 'ai-instructions'), one('mcp-skills', mcpSkillsText('mcpSkills.title'), 'puzzle-piece', 'mcp-skills'), one('migrate', migrateText('migrate.title'), 'download-simple', 'migrate'), one('conversation', t('shell.conversation'), 'chat-circle', 'conversation'), one('delegation', t('shell.delegation'), 'flow-arrow', 'delegation'),
      one('workspace', t('shell.workspace'), 'folder', 'workspace'), one('git', gitText('gitSettings.title'), 'git-branch', 'git'), one('browser', browserText('browser.settings.title'), 'globe', 'browser'),
      one('terminal', t('shell.terminal'), 'terminal-window', 'terminal'), one('speech', t('shell.speech'), 'microphone', 'speech'),
      remote, connect, one('notify', t('shell.notify'), 'bell', 'notify'), data, about],
    // Hide Git unless the connected host advertises git-settings. Local hostSupports always returns true.
    // Show Browser only where host storage can open, including enabled web windows and connected windows with the host capability.
    host: [one('engines', t('shell.engines'), 'sparkle', 'engines'), one('ai-instructions', t('shell.aiInstructions'), 'file-text', 'ai-instructions'), one('mcp-skills', mcpSkillsText('mcpSkills.title'), 'puzzle-piece', 'mcp-skills'), one('migrate', migrateText('migrate.title'), 'download-simple', 'migrate'), one('conversation', t('shell.conversation'), 'chat-circle', 'conversation'), one('delegation', t('shell.delegation'), 'flow-arrow', 'delegation'),
      one('workspace', t('shell.workspace'), 'folder', 'workspace'), ...(gitAvailable() ? [one('git', gitText('gitSettings.title'), 'git-branch', 'git')] : []),
      ...(hostLibraryAvailable() ? [one('browser', browserText('browser.settings.title'), 'globe', 'browser')] : []),
      one('remote', t('shell.remote'), 'monitor', 'remote'), data, about],
    device: [one('general', t('shell.general'), 'gear-six', 'general'), one('keyboard', keyboardText('keyboard.title'), 'keyboard', 'keyboard'), one('terminal', t('shell.terminal'), 'terminal-window', 'terminal'), one('speech', t('shell.speech'), 'microphone', 'speech'),
      one('remote', t('shell.remoteConnectTitle'), 'arrow-square-out', 'remote-device'), one('notify', t('shell.notify'), 'bell', 'notify'), one('about', t('shell.dataAbout'), 'info', 'about-device')],
  };
}
/** Allow Git locally or when the connected computer advertises git-settings during handshake. */
const gitAvailable = (): boolean => window.lair.remote.mode !== 'remote' || hostSupports(GUEST_FEATURE_GIT_SETTINGS);
// Exclude local-only remote-help from HOST_PAGES because connected windows lack it in host settings.
const HOST_PAGES = new Set<SettingsPage>(['engines', 'ai-instructions', 'mcp-skills', 'migrate', 'conversation', 'delegation', 'workspace', 'git', 'browser', 'remote', 'data-backup', 'data-diagnostics', 'data-about']);
// Redirect old new-device and connection route IDs to their merged getting started page (remote).
const PAGE_ALIAS: Partial<Record<SettingsPage, SettingsPage>> = { mcp: 'mcp-skills', skills: 'mcp-skills', 'data-diagnostics': 'data-about', 'remote-pair': 'remote', 'remote-route': 'remote' };
/**
 * These pages appear locally and on web with storage enabled. Redirect direct opens from AI cards, commands or search to General in unsupported web or remote windows lacking the entry.
 * Include only pages whose navigation availability varies by window.
 */
const TOC_GATED_PAGES = new Set<SettingsPage>(['browser', 'migrate']);
const normalizePage = (page: SettingsPage): SettingsPage => {
  const normal = PAGE_ALIAS[page] ?? page;
  return TOC_GATED_PAGES.has(normal) && !settingsHasPage(normal) ? 'general' : normal;
};
const pageTarget = (page: SettingsPage): Target => HOST_PAGES.has(page) ? 'host' : 'device';

/**
 * Static search index. Never read rendered text or include runtime accounts, addresses, paths or host names.
 * When mode is specified show only in that window type.
 */
/** k selects settings.search.<k>.words containing Korean and English terms and the corresponding .title. Use inline title for product names alone. */
type SearchKey = 'theme' | 'themeMotion' | 'themeMotionBattery' | 'themeVideo' | 'iconSet' | 'style' | 'sidebarMode' | 'suggest' | 'answerLanguage' | 'answerDetail' | 'changeMarks' | 'emptyPaneOpen' | 'replySummaryModel' | 'codex' | 'claude' | 'grok' | 'userMcp' | 'codexUserMcp' | 'mcpList' | 'skills' | 'moreEngines'
  | 'accountsCodex' | 'accountsClaude' | 'accountsGrok' | 'accountsAgy'
  | 'autoCompact' | 'subSessionRunning' | 'requestBudget' | 'recoveryResume' | 'recoveryLimit' | 'recoveryOverload' | 'recoveryOrder' | 'delegation' | 'workspace' | 'outputFolder' | 'commonRules' | 'appInstructions' | 'moreRules'
  | 'terminalShell' | 'terminalLook' | 'terminalTheme' | 'terminalFont' | 'terminalComposer' | 'speechRunner' | 'speechMicrophone' | 'speechLanguage' | 'speechModel' | 'readVoice' | 'readRate'
  | 'remoteDoor' | 'remoteCheck' | 'remoteOutside' | 'remotePair' | 'remoteDevices' | 'remoteAddress' | 'remoteName' | 'remotePassword' | 'remoteTailscale' | 'remoteCloudflare' | 'remoteScreen'
  | 'remoteLogin' | 'remoteSleep' | 'remoteRestart' | 'remoteHosts' | 'remoteConnectCard' | 'remoteConnected' | 'remoteHostsDevice'
  | 'remoteConnectCardDevice' | 'remoteReturn' | 'notifyOs' | 'notifyHost' | 'phonePush' | 'backup' | 'autoBackup' | 'archive' | 'trash' | 'restore' | 'import' | 'restoreLeftovers' | 'diagnostics' | 'about' | 'update'
  | 'privacy' | 'terms' | 'support' | 'moreAbout' | 'aboutDevice' | 'updateDevice' | 'deviceLogs'
  | 'uiLanguage' | 'closeBehavior' | 'statusBar' | 'captureShortcut' | 'folderRoot' | 'outputRoot' | 'worktreeRoot' | 'newChatApproval' | 'browser' | 'migrate';
type TitledKey = Exclude<SearchKey, 'codex' | 'claude' | 'grok'>;
interface IndexItem { page: SettingsPage; row?: string; k?: SearchKey; /** Product name only. */ title?: string; mode?: 'local' | 'remote';
  /** Navigate to the target computer, engines page and engine account details, then focus the row. */ detail?: EngineId }
/** Use recovery.settings.* titles for all four reconnection rows to match displayed labels. */
const RECOVERY_TITLES: Partial<Record<SearchKey, 'recovery.settings.resume.label' | 'recovery.settings.limit.label' | 'recovery.settings.overload.label' | 'recovery.settings.order.label'>> = {
  recoveryResume: 'recovery.settings.resume.label', recoveryLimit: 'recovery.settings.limit.label', recoveryOverload: 'recovery.settings.overload.label', recoveryOrder: 'recovery.settings.order.label',
};
/** Read both model picker rows' titles and keywords from localized models.search.* entries. */
const modelRowText = (row: string | undefined, part: 'Title' | 'Words'): string | undefined => row === 'row-new-chat-model' ? modelsText(`models.search.newChat${part}`) : row === 'row-delegation-models' ? modelsText(`models.search.delegation${part}`) : undefined;
/** Read titles and keywords for the four Git sections from gitSettings.search.* entries. */
const GIT_ROWS: Record<string, 'comm' | 'cred' | 'author' | 'services' | 'ai'> = { 'row-git-comm': 'comm', 'row-git-cred': 'cred', 'row-git-author': 'author', 'row-git-services': 'services', 'row-git-ai': 'ai' };
const gitRowText = (row: string | undefined, part: 'title' | 'words'): string | undefined => {
  const area = row ? GIT_ROWS[row] : undefined;
  return area ? gitText(`gitSettings.search.${area}.${part}`) : undefined;
};
function indexTitle(item: IndexItem): string {
  if (item.row === 'row-settings-assistant') return quickText('quickSetup.title');
  if (item.row === 'row-keyboard') return keyboardText('keyboard.search.title');
  const gitTitle = gitRowText(item.row, 'title');
  if (gitTitle) return gitTitle;
  if (item.row === 'row-notify-os' && isWebClient()) return t('shell.rowNotifyOs.spLabelWeb');
  if (item.row === 'row-ui-motion') return t('shell.rowUiMotion.spLabel');
  if (item.row === 'row-set-peek') return t('shell.rowSetPeek.spLabel');
  if (item.row === 'row-conv-color') return t('shell.rowConvColor.spLabel');
  const modelTitle = modelRowText(item.row, 'Title');
  if (modelTitle) return modelTitle;
  if (item.row === 'row-role-policy') return policyText('policy.heading');
  if (item.row === 'row-app-actions') return appActionsText('appActions.search.title');
  const recovery = item.k ? RECOVERY_TITLES[item.k] : undefined;
  if (recovery) return recoveryText(recovery);
  if (item.title) return item.title;
  return item.k ? settingsText(`settings.search.${item.k as TitledKey}.title`) : '';
}
/** Include Korean and English terms for searches in either language regardless of display language. */
function indexWords(item: IndexItem): string {
  if (item.row === 'row-settings-assistant') return quickText('quickSetup.search');
  if (item.row === 'row-keyboard') return keyboardText('keyboard.search.words');
  if (item.row === 'row-ui-motion') return [t('shell.rowUiMotion.spLabel'), t('shell.rowUiMotion.spDesc'), settingsText('settings.search.uiMotion.words')].join(' ');
  if (item.row === 'row-set-peek') return [t('shell.rowSetPeek.spLabel'), t('shell.rowSetPeek.spDesc'), t('shell.rowSetPeek.click'), t('shell.rowSetPeek.always'), t('shell.rowSetPeek.prefer')].join(' ');
  // Index chat color indicators by localized name, description and mode names without separate search dictionary keys.
  if (item.row === 'row-conv-color') return [t('shell.rowConvColor.spLabel'), t('shell.rowConvColor.spDesc'), t('shell.rowConvColor.header'), t('shell.rowConvColor.background'), t('shell.rowConvColor.accent'), t('shell.rowConvColor.gradient')].join(' ');
  const gitWords = gitRowText(item.row, 'words');
  if (gitWords) return gitWords;
  const modelWords = modelRowText(item.row, 'Words');
  if (modelWords) return modelWords;
  if (item.row === 'row-role-policy') return policyText('policy.search');
  if (item.row === 'row-app-actions') return appActionsText('appActions.search.words');
  const words = item.k ? settingsText(`settings.search.${item.k}.words`) : '';
  return item.row === 'row-notify-os' && isWebClient() ? `${words} ${t('shell.rowNotifyOs.spLabelWeb')}` : words;
}
const INDEX: IndexItem[] = [
  { page: 'conversation', row: 'row-settings-assistant' },
  { page: 'general', row: 'row-ui-language', k: 'uiLanguage' },
  { page: 'general', row: 'row-theme', k: 'theme' },
  { page: 'general', row: 'row-ui-motion' },
  { page: 'general', row: 'row-theme-motion', k: 'themeMotion' },
  { page: 'general', row: 'row-theme-motion-battery', k: 'themeMotionBattery' },
  { page: 'general', row: 'row-style', k: 'style' },
  { page: 'general', row: 'row-conv-color' },
  { page: 'general', row: 'row-theme-video', k: 'themeVideo' },
  { page: 'general', row: 'row-icon-set', k: 'iconSet' },
  { page: 'general', row: 'row-close-behavior', k: 'closeBehavior' },
  { page: 'general', row: 'row-sidebar-mode', k: 'sidebarMode' },
  { page: 'general', row: 'row-status-bar', k: 'statusBar' },
  { page: 'general', row: 'row-capture-shortcut', k: 'captureShortcut' },
  { page: 'general', row: 'row-suggest', k: 'suggest' },
  { page: 'general', row: 'row-set-peek' },
  { page: 'keyboard', row: 'row-keyboard' },
  { page: 'conversation', row: 'row-answer-language', k: 'answerLanguage' },
  { page: 'conversation', row: 'row-answer-detail', k: 'answerDetail' },
  { page: 'conversation', row: 'row-change-marks', k: 'changeMarks' },
  { page: 'conversation', row: 'row-empty-pane-open', k: 'emptyPaneOpen' },
  { page: 'conversation', row: 'row-reply-summary-model', k: 'replySummaryModel' },
  { page: 'engines', row: 'row-codex', k: 'codex', title: 'Codex' },
  { page: 'engines', row: 'row-claude', k: 'claude', title: 'Claude' },
  { page: 'engines', row: 'row-grok', k: 'grok', title: 'Grok' },
  { page: 'mcp-skills', row: 'row-user-mcp', k: 'userMcp' },
  { page: 'mcp-skills', row: 'row-codex-user-mcp', k: 'codexUserMcp' },
  { page: 'mcp-skills', row: 'mcp-list', k: 'mcpList' },
  { page: 'mcp-skills', row: 'skills-list', k: 'skills' },
  // searchable excludes migration from searches in view-only windows where it is absent from navigation.
  { page: 'migrate', row: 'migrate-root', k: 'migrate' },
  { page: 'engines', row: 'more-engines', k: 'moreEngines' },
  { page: 'engines', detail: 'codex', row: 'eng-detail-list', k: 'accountsCodex' },
  { page: 'engines', detail: 'claude', row: 'eng-detail-list', k: 'accountsClaude' },
  { page: 'engines', detail: 'grok', row: 'eng-detail-list', k: 'accountsGrok' },
  { page: 'engines', detail: 'agy', row: 'eng-detail-list', k: 'accountsAgy' },
  { page: 'conversation', row: 'row-new-chat-model' },
  { page: 'conversation', row: 'row-auto-compact', k: 'autoCompact' },
  { page: 'workspace', row: 'row-folder-root', k: 'folderRoot' },
  { page: 'conversation', row: 'row-new-chat-approval', k: 'newChatApproval' },
  { page: 'delegation', row: 'row-sub-session-running', k: 'subSessionRunning' },
  { page: 'delegation', row: 'row-request-budget', k: 'requestBudget' },
  { page: 'conversation', row: 'row-app-actions' },
  { page: 'conversation', row: 'row-recovery-resume', k: 'recoveryResume' },
  { page: 'conversation', row: 'row-recovery-limit', k: 'recoveryLimit' },
  { page: 'conversation', row: 'row-recovery-overload', k: 'recoveryOverload' },
  { page: 'conversation', row: 'row-recovery-order', k: 'recoveryOrder' },
  { page: 'delegation', row: 'row-delegation', k: 'delegation' },
  { page: 'delegation', row: 'row-role-policy' },
  { page: 'delegation', row: 'row-delegation-models' },
  { page: 'workspace', row: 'row-workspace', k: 'workspace' },
  { page: 'workspace', row: 'row-output-folder', k: 'outputFolder' },
  { page: 'workspace', row: 'row-output-root', k: 'outputRoot' },
  { page: 'workspace', row: 'row-worktree-root', k: 'worktreeRoot' },
  { page: 'ai-instructions', row: 'row-common-rules', k: 'commonRules' },
  { page: 'workspace', row: 'row-app-instructions', k: 'appInstructions' },
  { page: 'workspace', row: 'more-rules', k: 'moreRules' },
  { page: 'git', row: 'row-git-comm' },
  { page: 'git', row: 'row-git-cred' },
  { page: 'git', row: 'row-git-author' },
  { page: 'git', row: 'row-git-services' },
  { page: 'git', row: 'row-git-ai' },
  // searchable limits Browser to local windows and web with storage enabled. settings-browser.ts renders storage mode immediately on display.
  { page: 'browser', row: 'row-browser-storage', k: 'browser' },
  { page: 'terminal', row: 'row-terminal-shell', k: 'terminalShell' },
  { page: 'terminal', row: 'row-terminal-look', k: 'terminalLook' },
  { page: 'terminal', row: 'row-terminal-theme', k: 'terminalTheme' },
  { page: 'terminal', row: 'row-terminal-font', k: 'terminalFont' },
  { page: 'terminal', row: 'row-terminal-composer', k: 'terminalComposer' },
  { page: 'speech', row: 'speech-microphone-row', k: 'speechMicrophone' },
  { page: 'speech', row: 'speech-runner-row', mode: 'remote', k: 'speechRunner' },
  { page: 'speech', row: 'speech-language-row', k: 'speechLanguage' },
  { page: 'speech', row: 'row-speech-model', k: 'speechModel' },
  { page: 'speech', row: 'read-voice-row', k: 'readVoice' },
  { page: 'speech', row: 'read-rate-row', k: 'readRate' },
  // Index remote subpages and rows without runtime addresses or names.
  { page: 'remote', row: 'row-remote-door', mode: 'local', k: 'remoteDoor' },
  { page: 'remote-help', row: 'remote-check', mode: 'local', k: 'remoteCheck' },
  { page: 'remote', row: 'row-remote-outside', mode: 'local', k: 'remoteOutside' },
  { page: 'remote', row: 'row-remote-pair', mode: 'local', k: 'remotePair' },
  { page: 'remote-devices', row: 'row-remote-devices', mode: 'local', k: 'remoteDevices' },
  { page: 'remote', row: 'row-remote-address', mode: 'local', k: 'remoteAddress' },
  { page: 'remote', row: 'row-remote-name', mode: 'local', k: 'remoteName' },
  { page: 'remote', row: 'row-remote-password', mode: 'local', k: 'remotePassword' },
  // Only one of Tailscale and Cloudflare guidance appears for the selected method. Route search to the always-present method selector.
  { page: 'remote', row: 'remote-route-pick', mode: 'local', k: 'remoteTailscale' },
  { page: 'remote', row: 'remote-route-pick', mode: 'local', k: 'remoteCloudflare' },
  { page: 'remote-screen', row: 'row-remote-screen', mode: 'local', k: 'remoteScreen' },
  { page: 'remote-keep', row: 'row-remote-login', mode: 'local', k: 'remoteLogin' },
  { page: 'remote-keep', row: 'row-remote-sleep', mode: 'local', k: 'remoteSleep' },
  { page: 'remote-keep', row: 'row-remote-restart', mode: 'local', k: 'remoteRestart' },
  { page: 'remote-connect', row: 'remote-hosts', mode: 'local', k: 'remoteHosts' },
  { page: 'remote-connect', row: 'remote-connect-card', mode: 'local', k: 'remoteConnectCard' },
  { page: 'remote', mode: 'remote', k: 'remoteConnected' },
  { page: 'remote-device', row: 'remote-hosts', mode: 'remote', k: 'remoteHostsDevice' },
  { page: 'remote-device', row: 'remote-connect-card', mode: 'remote', k: 'remoteConnectCardDevice' },
  { page: 'remote-device', row: 'row-remote-return', mode: 'remote', k: 'remoteReturn' },
  { page: 'notify', row: 'row-notify-os', k: 'notifyOs' },
  { page: 'notify', row: 'row-notify-host', mode: 'remote', k: 'notifyHost' },
  { page: 'notify', row: 'row-phone-push', k: 'phonePush' },
  { page: 'data-backup', row: 'row-backup', k: 'backup' },
  { page: 'data-backup', row: 'row-restore', k: 'restore' },
  { page: 'data-backup', row: 'row-auto-backup', k: 'autoBackup' },
  { page: 'data-backup', row: 'row-archive-after', k: 'archive' },
  { page: 'data-backup', row: 'row-trash-keep', k: 'trash' },
  { page: 'data-backup', row: 'row-import', k: 'import' },
  { page: 'data-backup', row: 'restore-leftovers-card', k: 'restoreLeftovers' },
  { page: 'data-about', row: 'row-about', k: 'about' },
  { page: 'data-about', row: 'update-card', k: 'update' },
  { page: 'data-about', row: 'row-privacy-policy', k: 'privacy' },
  { page: 'data-about', row: 'row-terms', k: 'terms' },
  { page: 'data-about', row: 'row-support', k: 'support' },
  { page: 'data-about', row: 'row-report', k: 'diagnostics' },
  { page: 'data-about', row: 'more-about', k: 'moreAbout' },
  { page: 'about-device', row: 'row-about-device', mode: 'remote', k: 'aboutDevice' },
  { page: 'about-device', row: 'upd2-row-state', mode: 'remote', k: 'updateDevice' },
  { page: 'about-device', row: 'row-device-privacy-policy', mode: 'remote', k: 'privacy' },
  { page: 'about-device', row: 'row-device-terms', mode: 'remote', k: 'terms' },
  { page: 'about-device', row: 'row-device-support', mode: 'remote', k: 'support' },
  { page: 'about-device', row: 'row-device-logs', mode: 'remote', k: 'deviceLogs' },
];

/**
 * Each module registers settings edits with explicit save buttons. dirty indicates a difference from saved values and saving indicates a pending save or registration
 * without a known result. On leaving settings neither prompt nor discard pending edits because results return to their fields. Count them on app exit.
 */
export interface SettingsDraft { name: string; dirty(): boolean; discard(): void; saving?(): boolean; waitForSave?: boolean }
const drafts: SettingsDraft[] = [];
export function registerSettingsDraft(draft: SettingsDraft): void { drafts.push(draft); }
const unsettled = (item: SettingsDraft) => item.dirty() && !item.saving?.();
/**
 * Draft names for exit prompts. Count pending edits even when apparently equal to saved values, including resaving the same value
 * or registration still pending after leaving cleared a code field. After exit no view can receive the result.
 */
export function settingsDraftNames(): string[] {
  return drafts.filter(item => item.dirty() || item.saving?.()).map(item => item.saving?.() ? settingsText('settings.draft.saving', { name: item.name }) : item.name);
}

const remoteWindow = () => window.lair.remote.mode === 'remote';
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
const view = () => $('settings-panel');
const narrowQuery = window.matchMedia('(max-width: 859px)');

let open = false;
let target: Target = 'host';
const lastPage: Record<Key, SettingsPage> = { local: 'general', host: 'engines', device: 'general' };
/** Whether narrow windows show content. Unused in wide windows. */
let showingPage = false;
/** Engine with open account details. Clear when switching computers or closing settings. */
let engineDetail: EngineId | null = null;
let returnFocus: HTMLElement | null = null;
/** Whether the remote error overlay is visible and settings sit above it at 905. */
let blocked = false;
let aboveBlock = false;
let blockReturnFocus: HTMLElement | null = null;
let hostName = '';
/** Connected computer name with a localized fallback while unknown. */
const hostLabel = (): string => hostName || t('shell.settings.targetHostFallback');
let leaving: Promise<boolean> | null = null;

export function settingsOpen(): boolean { return open; }
/** Open settings page for reload recovery, or null when closed. */
export function settingsPageNow(): SettingsPage | null { return open ? currentPage() : null; }
/** Whether settings are open with content visible. False for navigation alone in narrow windows. */
export function settingsPageVisible(): boolean { return open && (!narrowQuery.matches || showingPage); }
/**
 * Chats are covered by settings, remote errors, the remote screen or startup including preparation. Never count covered chats
 * as visible for marking read or suppressing in-window notifications.
 */
export function workspaceCovered(): boolean { return open || blocked || Boolean(document.querySelector('.lair-screen')) || startGateClosed(); }
/**
 * Settings handle Esc, Command-W and Find only when open and active above remote errors and uncovered by the remote screen.
 * Keys go to the host while its screen is open.
 */
export function settingsActive(): boolean { return open && (!blocked || aboveBlock) && !document.querySelector('.lair-screen'); }
/** Run on each settings open, including refreshing older records after restoration. */
const openHooks: Array<() => void> = [];
const removeHook = (hooks: Array<() => void>, run: () => void): (() => void) => () => {
  const at = hooks.indexOf(run);
  if (at >= 0) hooks.splice(at, 1);
};
/** Return an unsubscribe function. */
export function onSettingsOpen(run: () => void): () => void { openHooks.push(run); return removeHook(openHooks, run); }
/** Run on settings exit. Treat pending confirmations such as delegation consent as canceled. */
const closeHooks: Array<() => void> = [];
export function onSettingsClose(run: () => void): () => void { closeHooks.push(run); return removeHook(closeHooks, run); }
/** Run after actually rendering the page and target. Resync timers for newly visible fields. */
const shownHooks: Array<() => void> = [];
export function onSettingsShown(run: () => void): () => void { shownHooks.push(run); return removeHook(shownHooks, run); }
/**
 * Run on content visibility changes alone, including narrow navigation, search transitions and resizing.
 * The shown hook also retriggers remote sync and login checks. Use only this lightweight hook on hide to limit side effects.
 */
const pageVisibilityHooks: Array<() => void> = [];
export function onSettingsPageVisibility(run: () => void): () => void { pageVisibilityHooks.push(run); return removeHook(pageVisibilityHooks, run); }
const notifyPageVisibility = (): void => { for (const run of pageVisibilityHooks) { try { run(); } catch { /* Let other callbacks continue. */ } } };
const key = (): Key => remoteWindow() ? target : 'local';
const currentPage = (): SettingsPage => normalizePage(lastPage[key()]);
/** Engine for visible account details, absent outside the engines page. */
export function engineDetailNow(): EngineId | null { return open && currentPage() === 'engines' ? engineDetail : null; }
/** Shared account row DOM ID for all references. Use 'default' instead of accountId for engine login. */
export function engineAccountRowId(engine: EngineId, accountId: string): string { return `account-row-${engine}-${accountId}`; }
/** Connected computer name for remote detail headings and confirmations. Empty locally. */
export function connectedComputerName(): string { return remoteWindow() ? hostLabel() : ''; }
/** Use the account detail heading when open, otherwise the page heading. */
function titleElement(): HTMLElement | null {
  if (currentPage() === 'engines' && engineDetail) return $('eng-detail-title');
  return document.querySelector<HTMLElement>(`#settings-panel .sv-page[data-page="${currentPage()}"] .sv-page-title`);
}
/** Give handlers such as open rename fields first chance at Esc. If handled, settings take no further action. */
const escapeHooks: Array<() => boolean> = [];
export function onSettingsEscape(run: () => boolean): void { escapeHooks.push(run); }

/** On web without host dictation support exclude only dictation from search. Retain read-aloud under voice. */
const webClient = () => window.lair.appInfo.version === 'web';
const DICTATION_ROWS = new Set(['speech-runner-row', 'speech-microphone-row', 'speech-language-row', 'row-speech-model']);
/**
 * Migration reads external personal history on this computer. Hide it in view-only, pending-permission and disconnected windows.
 * The engine-import entry in new-open-menu.ts uses the same inputOpen check.
 */
const gateMigrate = (list: TocEntry[]): TocEntry[] => inputOpen() && hostSupports(GUEST_FEATURE_MIGRATE_SCAN) ? list : list.filter(item => item.id !== 'migrate');
function tocFor(keyName: Key): TocEntry[] {
  const toc = buildToc();

  if (keyName !== 'host' || !webClient()) return gateMigrate(toc[keyName]);
  return gateMigrate(toc[keyName].flatMap(item => item.id === 'remote' ? [one('remote', t('shell.remote'), 'monitor', 'remote')] : [item]));
}
function tocEntries(): TocEntry[] { return tocFor(key()); }

function renderToc(): void {
  const list = $('sv-toc');
  if (!list) return;
  const page = currentPage();
  const items: HTMLElement[] = [];
  for (const item of tocEntries()) {
    const li = node('li', 'sv-toc-li');
    const selected = item.pages.some(entry => entry.page === page);
    const main = node('button', `sv-toc-item${selected ? ' is-selected' : ''}`);
    main.type = 'button';
    main.dataset.page = item.pages[0]!.page;
    main.innerHTML = icon(item.icon, 16, 'sv-toc-icon');
    main.append(node('span', 'sv-toc-label', item.label));
    if (selected && item.pages.length === 1) main.setAttribute('aria-current', 'page');
    main.tabIndex = selected && item.pages.length === 1 ? 0 : -1;
    li.append(main);
    // Expand only children of the selected group.
    if (selected && item.pages.length > 1) {
      const sub = node('ul', 'sv-toc-sub');
      for (const entry of item.pages) {
        const button = node('button', `sv-toc-item sv-toc-subitem${entry.page === page ? ' is-selected' : ''}`, entry.label);
        button.type = 'button';
        button.dataset.page = entry.page;
        button.tabIndex = entry.page === page ? 0 : -1;
        if (entry.page === page) button.setAttribute('aria-current', 'page');
        const subLi = node('li');
        subLi.append(button);
        sub.append(subLi);
      }
      li.append(sub);
    }
    items.push(li);
  }
  list.replaceChildren(...items);
}

function renderTarget(): void {
  const group = $('sv-target');
  if (!group) return;
  group.hidden = !remoteWindow();
  if (!remoteWindow()) return;
  const name = $('sv-target-host');
  if (name) name.textContent = hostLabel();
  for (const button of Array.from(group.querySelectorAll<HTMLButtonElement>('[data-sv-target]'))) {
    const on = button.dataset.svTarget === target;
    button.setAttribute('aria-checked', String(on));
    button.tabIndex = on ? 0 : -1;
    // Host settings are unavailable during the overlay.
    const off = button.dataset.svTarget === 'host' && blocked;
    button.setAttribute('aria-disabled', String(off));
    button.title = off ? settingsText('settings.hostBlocked') : '';
  }
}

/** Breadcrumbs above page headings for engines and accounts, chat defaults and About. Create once and update changed text only. Account details use eng-detail-crumb. */
function renderPageCrumbs(): void {
  const root = settingsText('settings.crumb.root');
  const paths: Array<[SettingsPage, string[]]> = [
    ['general', [root, settingsText('settings.crumb.general')]],
    ['keyboard', [root, keyboardText('keyboard.title')]],
    ['ai-instructions', [root, settingsText('settings.ai.title')]],
    ['engines', [root, settingsText('settings.crumb.engines')]],
    ['mcp-skills', [root, mcpSkillsText('mcpSkills.title')]],
    ['migrate', [root, migrateText('migrate.title')]],
    ['conversation', [root, settingsText('settings.crumb.conversation')]],
    ['delegation', [root, settingsText('settings.crumb.delegation')]],
    ['workspace', [root, settingsText('settings.crumb.workspace')]],
    ['git', [root, gitText('gitSettings.title')]],
    ['browser', [root, settingsText('settings.crumb.browser')]],
    ['terminal', [root, settingsText('settings.crumb.terminal')]],
    ['speech', [root, settingsText('settings.crumb.speech')]],
    ['notify', [root, settingsText('settings.crumb.notify')]],
    // Desktop remote host settings lack remote subpages and stop at Settings / Use on other devices. Web adds Getting started.
    ['remote', remoteWindow() && !webClient() ? [root, t('shell.remote')] : [root, t('shell.remote'), t('shell.toc.overview')]],
    ['remote-devices', [root, t('shell.remote'), t('shell.remoteDevices')]],
    ['remote-screen', [root, t('shell.remote'), t('shell.remoteScreen')]],
    ['remote-keep', [root, t('shell.remote'), t('shell.remoteKeep')]],
    ['remote-help', [root, t('shell.remote'), t('shell.remoteHelp')]],
    ['remote-connect', [root, t('shell.remoteConnectTitle')]],
    ['remote-device', [root, t('shell.remoteConnectTitle')]],
    ['data-backup', [root, t('shell.dataBackup')]],
    ['data-about', [root, settingsText('settings.crumb.about')]],
    ['about-device', [root, settingsText('settings.crumb.about')]],
  ];
  for (const [page, parts] of paths) {
    const section = document.querySelector<HTMLElement>(`#settings-panel .sv-page[data-page="${page}"]`);
    const head = section?.querySelector(':scope > .sv-page-head');
    if (!section || !head) continue;
    let crumb = section.querySelector<HTMLElement>(':scope > .sv2-crumb[data-page-crumb]');
    if (!crumb) {
      crumb = node('nav', 'sv2-crumb');
      crumb.dataset.pageCrumb = '';
      section.insertBefore(crumb, head);
    }
    const label = settingsText('settings.crumb.label');
    if (crumb.getAttribute('aria-label') !== label) crumb.setAttribute('aria-label', label);
    const text = parts.join('/');
    if (crumb.dataset.text === text) continue;
    crumb.dataset.text = text;
    const items: HTMLElement[] = [];
    parts.forEach((part, index) => {
      if (index) { const sep = node('span', 'sv2-crumb-sep', '/'); sep.setAttribute('aria-hidden', 'true'); items.push(sep); }
      const item = node('span', 'sv2-crumb-item', part);
      if (index === parts.length - 1) item.setAttribute('aria-current', 'page');
      items.push(item);
    });
    crumb.replaceChildren(...items);
  }
}

function renderPages(): void {
  renderPageCrumbs();
  const page = currentPage();
  for (const section of Array.from(document.querySelectorAll<HTMLElement>('#settings-panel .sv-page'))) section.hidden = section.dataset.page !== page;
  // Engine overview and account details form two levels. Collapse the page heading in details and use the detail title.
  const detail = page === 'engines' ? engineDetail : null;
  const overview = $('eng-overview');
  if (overview) overview.hidden = Boolean(detail);
  const detailBox = $('eng-detail');
  if (detailBox) detailBox.hidden = !detail;
  document.querySelector('#settings-panel .sv-page[data-page="engines"]')?.classList.toggle('is-detail', Boolean(detail));
  const banner = $('sv-banner');
  if (banner) {
    const show = remoteWindow() && target === 'host';
    banner.hidden = !show;
    if (show) {
      banner.replaceChildren();
      banner.insertAdjacentHTML('afterbegin', icon('monitor', 15, 'sv-banner-icon'));
      const text = node('span', 'sv-banner-text', settingsText('settings.banner.before'));
      text.append(node('strong', '', hostLabel()), settingsText('settings.banner.after'));
      banner.append(text);
    }
  }
  view()?.classList.toggle('show-page', showingPage);
}

function renderAll(): void {
  // Leave Git if the connected computer no longer advertises it, such as after switching hosts.
  if (lastPage[key()] === 'git' && !gitAvailable()) lastPage[key()] = key() === 'host' ? 'engines' : 'general';
  if (lastPage[key()] === 'browser' && !settingsHasPage('browser')) lastPage[key()] = key() === 'host' ? 'engines' : 'general';
  if (lastPage[key()] === 'migrate' && !settingsHasPage('migrate')) lastPage[key()] = key() === 'host' ? 'engines' : 'general';

  renderTarget(); renderToc(); renderPages();
  for (const run of shownHooks) { try { run(); } catch { /* Let other callbacks continue. */ } }
}

/** Regions hidden via content-visibility:hidden during settings require separate focus checks because they lack inert. */
let covered: HTMLElement[] = [];
/** Check content-visibility:hidden support once per module. Older browsers fall back to inert. */
const HIDES_CONTENT = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('content-visibility', 'hidden');

/** Manage inert and stacking with one active region. Keep header, confirmations and notifications reachable. */
function applyLayers(): void {
  const panel = view();
  const block = $('remote-block');
  const cover = open || blocked;
  // Combine inert requests by owner so modal and background locks cannot release each other. Block chats and settings beneath remote screens because keys go to the host.
  const screen = remoteScreenOpen();
  // Block startup beneath settings too. Only settings remain active above startup.
  // While open, fixed .settings-view in app.css covers everything between header and status bar, including narrow and web layouts.
  // Hide underlying content via content-visibility:hidden to avoid document-wide style recalculation on inert changes. Hidden descendants neither render
  // nor receive focus. Keep inert for overlays with settings closed.
  covered = [];
  for (const id of ['workspace', 'sidebar', 'sidebar-overlay', 'start-view']) {
    const element = $(id);
    if (!element) continue;
    setInert(element, 'screen', screen);
    if (open && HIDES_CONTENT) {
      // Release inert before hiding because changing it while hidden defers recalculation until reveal.
      setInert(element, 'settings', false);
      if (element.style.contentVisibility !== 'hidden') element.style.contentVisibility = 'hidden';
      covered.push(element);
    } else {
      // Restore before moving focus. closeNow calls this first. Fall back to inert where unsupported.
      if (HIDES_CONTENT && element.style.contentVisibility) element.style.contentVisibility = '';
      setInert(element, 'settings', cover);
    }
  }
  if (panel) {
    panel.classList.toggle('hidden', !open);
    panel.classList.toggle('above-block', open && aboveBlock);
    setInert(panel, 'settings', open && blocked && !aboveBlock);
    setInert(panel, 'screen', screen);
  }
  if (block) setInert(block, 'settings', open && aboveBlock);
  document.getElementById('settings-btn')?.classList.toggle('active', open);
}

/** While confirmations, rename, folder picker, Quick Open or remote screen are active, only they are reachable. Leave focus alone. */
function modalOpen(): boolean {
  return Boolean(document.querySelector('.modal-overlay:not(.hidden), .rename-modal-overlay, .folder-picker-overlay:not(.hidden), .quick-open-overlay, dialog[open], .lair-screen'));
}

/**
 * Without settings or overlays prefer the composer. If blocked, as for terminals without composer input, try the selected terminal,
 * then the pane's first control.
 */
function workspaceFocus(): HTMLElement | null {
  // During startup use its last focused control or the first choice button.
  const start = startFocus();
  if (start) return start;
  // Select only unblocked controls with rendered boxes. Skip .hidden buttons.
  const shown = (element: HTMLElement | null | undefined): element is HTMLElement => usable(element) && !(element as HTMLButtonElement).disabled && element.getClientRects().length > 0;
  const input = document.getElementById('prompt-input');
  if (shown(input)) return input;
  const pane = document.querySelector<HTMLElement>('[data-pane-id].focused');
  const terminal = pane?.querySelector<HTMLElement>('.xterm-helper-textarea');
  if (terminal && usable(terminal)) return terminal;
  return Array.from(pane?.querySelectorAll<HTMLElement>('textarea, input, button') ?? []).find(shown) ?? null;
}

/** Check that focus targets are attached, enabled, visible and outside regions hidden beneath settings. */
const usable = (element: HTMLElement | null | undefined): element is HTMLElement => Boolean(element?.isConnected && !element.closest('[inert], .hidden, [hidden]')
  && !covered.some(area => area.contains(element)));

/**
 * On confirmation close restore focus within the current active region. Reuse the previous element if still available.
 * If blocked or removed, choose the first overlay button, settings heading or composer as appropriate.
 */
function modalReturn(previous: HTMLElement | null): HTMLElement | null {
  applyLayers();
  if (usable(previous)) return previous;
  // Without settings or overlays use the composer if the opener disappeared during redraw.
  if (!open && !blocked) return workspaceFocus();
  if (blocked && !(open && aboveBlock)) return $('remote-block')?.querySelector<HTMLElement>('input, button, [tabindex]:not([tabindex="-1"])') ?? null;
  if (open) {
    if (narrowQuery.matches && !showingPage) {
      // In narrow list mode focus the visible search field when searching hides navigation.
      const toc = $('sv-toc');
      if (!toc || toc.hidden) return $('sv-search');
      return toc.querySelector<HTMLElement>('[aria-current="page"]') ?? toc.querySelector<HTMLElement>('.sv-toc-item') ?? null;
    }
    return titleElement();
  }
  return workspaceFocus();
}

function focusTitle(): void {
  requestAnimationFrame(() => {
    if (modalOpen()) return;
    const title = titleElement();
    if (narrowQuery.matches && !showingPage) { focusToc(); return; }
    title?.focus({ preventScroll: true });
  });
}

function focusToc(): void {
  const current = $('sv-toc')?.querySelector<HTMLElement>('[aria-current="page"]') ?? $('sv-toc')?.querySelector<HTMLElement>('.sv-toc-item');
  current?.focus();
}

function hideNotes(): void {
  for (const id of ['sv-page-note', 'sv-nav-note']) { const note = $(id); if (note) note.hidden = true; }
}

function showPage(page: SettingsPage, focus = true): void {
  page = normalizePage(page);
  if (remoteWindow()) target = pageTarget(page);
  lastPage[key()] = page;
  // Reselecting a navigation entry exits details and returns to the page top.
  engineDetail = null;
  showingPage = true;
  hideNotes();
  renderAll();
  $('settings-panel-body')?.scrollTo({ top: 0 });
  if (focus) focusTitle();
}

function setTarget(next: Target, focus = true): boolean {
  if (!remoteWindow() || next === target) return true;
  if (next === 'host' && blocked) return false;
  target = next;
  // Clear details on target change to avoid displaying another computer's accounts.
  engineDetail = null;
  showingPage = false;
  hideNotes();
  renderAll();
  if (focus) $('sv-target')?.querySelector<HTMLElement>(`[data-sv-target="${next}"]`)?.focus();
  return true;
}

/** auto indicates automatic opening for workspace attention. Leave the remote screen open. */
export interface SettingsPlace { page?: SettingsPage; row?: string; target?: Target; reason?: string; auto?: boolean; /** Open this engine's account details within the engines page. */ detail?: EngineId }

/**
 * Open settings or navigate within them. Select target then page, expand enclosing details and after rendering scroll to, highlight and focus the row.
 * During remote errors open only local device settings above the overlay.
 */
export function openSettings(rawPlace: SettingsPlace = {}): void {
  // Route legacy data-diagnostics and diagnostics-card links to row-report in About.
  const place = rawPlace.page === 'data-diagnostics' || rawPlace.row === 'diagnostics-card'
    ? { ...rawPlace, row: !rawPlace.row || rawPlace.row === 'diagnostics-card' ? 'row-report' : rawPlace.row }
    : rawPlace;
  // Automatic opening preserves the current settings page so early manual opens cannot jump to workspace settings on initial state.
  if (place.auto && open) return;
  // Explicit settings requests from the header, menu or direct links close the remote screen first to avoid focusing covered settings.
  // Automatic opening leaves settings beneath the remote screen with focus unchanged until the screen closes.
  if (!place.auto) leaveRemoteScreen();
  const wanted = normalizePage(place.page ?? currentPage());
  const wantTarget = place.target ?? (remoteWindow() ? pageTarget(wanted) : undefined);
  if (!open) {
    const active = document.activeElement as HTMLElement | null;
    returnFocus = active && active !== document.body && !view()?.contains(active) ? active : null;
    open = true;
    // Stop recording and insert dictated text to prevent invisible recording into a covered field.
    // Revoke automatic sending first. Subsequent recording cleanup inserts transcription without sending.
    endVoiceChat(true);
    stopDictationForSettings();
    for (const run of openHooks) { try { run(); } catch { /* Let other callbacks continue. */ } }
  }
  // Opening settings from the overlay's device settings button, header or direct links raises settings above the overlay.
  // This also applies if the overlay appeared over already open settings.
  if (blocked) aboveBlock = true;
  if (remoteWindow()) {
    let next = wantTarget ?? target;
    if (next === 'host' && blocked) next = 'device';
    target = next;
  }
  let page = normalizePage(wanted);
  if (remoteWindow() && pageTarget(page) !== target) page = normalizePage(lastPage[target]);
  showingPage = !narrowQuery.matches || Boolean(place.page);
  lastPage[key()] = page;
  // Explicit destinations open their details or page top. Unspecified destinations preserve open details.
  if (place.detail) engineDetail = place.detail;
  else if (place.page || place.row) engineDetail = null;
  if (page !== 'engines') engineDetail = null;
  applyLayers();
  renderAll();
  if (place.row) revealRow(place.row, place.reason);
  else {
    if (place.reason) showNote(place.reason);
    focusTitle();
  }
}

/** Single line visible when settings are foremost, such as when blocked by the startup gate. */
export function noteInSettings(text: string): void { if (open) showNote(text); }

/** Show the reason at page top and above navigation in narrow list mode where content is hidden. */
function showNote(text: string): void {
  const note = $('sv-page-note');
  if (note) { note.textContent = text; note.hidden = false; }
  const navNote = $('sv-nav-note');
  if (navNote) {
    const list = narrowQuery.matches && !showingPage;
    navNote.textContent = list ? text : '';
    navNote.hidden = !list;
  }
}

function revealRow(id: string, reason?: string): void {
  const row = document.getElementById(id);
  const section = row?.closest<HTMLElement>('.sv-page');
  // Pre-restore records stay hidden until queried on Data. Show only the page and defer missing-item notices until lookup determines availability.
  const leftovers = document.getElementById('data-leftovers');
  if (id === 'restore-leftovers-card' && row?.closest('#data-leftovers[hidden]') && leftovers && !leftovers.dataset.queried) {
    focusTitle();
    // On the one-time restore-leftovers.ts completion signal continue to the row only if still on Data. Unsubscribe on receipt.
    leftovers.addEventListener('leftovers-queried', () => { if (currentPage() === 'data-backup') revealRow(id, reason); }, { once: true });
    return;
  }
  if (!row || !section || section.dataset.page !== currentPage() || row.closest('[hidden]')) {
    showNote(reason ?? settingsText('settings.notHere'));
    focusTitle();
    return;
  }
  for (let parent = row.parentElement; parent; parent = parent.parentElement) if (parent instanceof HTMLDetailsElement) parent.open = true;
  if (row instanceof HTMLDetailsElement) row.open = true;
  // Navigate to the row after rendering over the next two frames.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    row.scrollIntoView({ block: 'center' });
    row.classList.remove('sv-flash');
    void row.offsetWidth;
    row.classList.add('sv-flash');
    // Leave focus with confirmations or Quick Open if opened meanwhile.
    if (modalOpen()) return;
    // Prefer visible controls over description disclosures. Skip hidden buttons and fall back to the disclosure if needed.
    const candidates = Array.from(row.querySelectorAll<HTMLElement>('input:not([type="hidden"]), select, button, summary, textarea, [tabindex]:not([tabindex="-1"])'))
      .filter(item => item.getClientRects().length > 0);
    const controls = candidates.filter(item => !item.closest('.cv-desc'));
    const control = controls.length ? controls.find(item => !item.hasAttribute('disabled')) : candidates[0];
    if (control && !control.hasAttribute('disabled')) control.focus({ preventScroll: true });
    else { if (!row.hasAttribute('tabindex')) row.tabIndex = -1; row.focus({ preventScroll: true }); }
  }));
}

/** Open a row directly via its containing page. */
export function revealSetting(place: SettingsPlace): void { openSettings(place); }

/** Build navigation once for command search using identical order, labels and legacy addresses. */
export const connectSettingsPage = () => remoteWindow() ? 'remote-device' as const : 'remote-connect' as const;

export function settingsDestinations() {
  const items = remoteWindow() ? [...tocFor('host'), ...tocFor('device')] : tocFor('local');
  const pages = new Map<SettingsPage, { order: number; label: string }>();
  items.forEach((item, order) => {
    for (const { page } of item.pages) pages.set(page, { order, label: item.label });
  });
  return (page: SettingsPage) => pages.get(PAGE_ALIAS[page] ?? page);
}

/** Check this window's settings navigation so the command palette omits unavailable categories. */
export function settingsHasPage(page: SettingsPage): boolean {
  // Apply the same tocFor web filtering as navigation and resolve old addresses through aliases.
  const wanted = PAGE_ALIAS[page] ?? page;
  const keys: Key[] = remoteWindow() ? ['host', 'device'] : ['local'];
  return keys.some(key => tocFor(key).some(item => item.pages.some(entry => entry.page === wanted)));
}

function closeNow(): void {
  // Focus just before closing for detecting subsequent focus changes.
  const before = document.activeElement;
  open = false;
  aboveBlock = false;
  showingPage = false;
  engineDetail = null;
  clearSearch();
  hideNotes();
  applyLayers();
  for (const run of closeHooks) { try { run(); } catch { /* Let other callbacks continue. */ } }
  const back = returnFocus;
  returnFocus = null;
  if (blocked) { focusBlock(true); return; }
  requestAnimationFrame(() => {
    if (modalOpen()) return;
    // Respect focus moved by subsequent Quick Open or new pane actions. Restore unchanged focus such as the header button or focus inside hidden settings.
    const now = document.activeElement;
    if (now && now !== document.body && now !== before && !view()?.contains(now)) return;
    // When closing over startup restore its last focused control even if the header settings button opened settings.
    const start = startFocus();
    if (start) { start.focus(); return; }
    if (usable(back)) back.focus();
    else workspaceFocus()?.focus();
  });
}

/**
 * Prompt for unsaved edits before leaving, defaulting to return. Close on departure. Concurrent calls await the same decision.
 * Return true immediately if settings are closed.
 */
export function leaveSettings(): Promise<boolean> {
  if (!open) return Promise.resolve(true);
  if (leaving) return leaving;
  leaving = (async () => {
    // Neither prompt nor discard pending saves. Leave success or failure feedback in the field.
    // Discard only edits listed in the confirmation. Keep edits newly unsaved due to failures while the dialog was open.
    // Views releasing editors on close evaluate drafts only after receiving save results.
    const pending = () => drafts.find(item => item.waitForSave && item.saving?.());
    const busy = pending();
    if (busy) {
      toast(settingsText('settings.draft.saving', { name: busy.name }));
      return false;
    }
    const listed = drafts.filter(unsettled);
    if (listed.length) {
      const ok = await confirmDialog({ title: settingsText('settings.leave.title'), body: settingsText('settings.leave.body', { names: listed.map(item => item.name).join(', ') }),
        confirmLabel: settingsText('settings.leave.confirm'), cancelLabel: settingsText('settings.leave.cancel'), defaultCancel: true });
      if (!ok) return false;
      if (pending()) return false;
      for (const item of listed) if (unsettled(item)) item.discard();
    }
    if (open) closeNow();
    return true;
  })().finally(() => { leaving = null; });
  return leaving;
}

/**
 * Allow chat pane actions over settings only after the leave check passes. Reject new actions while confirmation is pending.
 * Allow only one continuation after leaving.
 */
export function afterLeavingSettings(run: () => void): void {
  // Block during startup before checking departure. Preserve settings and drafts.
  if (startBlocked()) return;
  if (!open) { run(); return; }
  if (leaving) return;
  void leaveSettings().then(ok => { if (ok) run(); });
}

/**
 * For user actions from header, app menu, palette or notifications while the host screen is foreground, close that screen first and proceed normally.
 * Prevent hidden chat or settings changes and leave prompts for covered settings.
 */
export function leaveRemoteScreen(): void { if (remoteScreenOpen()) closeRemoteScreen(); }

/** Header settings button raises blocked settings above the overlay as local device settings without closing them. */
export function toggleSettings(): void {
  const showing = open && (!blocked || aboveBlock);
  // With the remote screen in front reveal settings without closing them. Preserve the underlying page and drafts.
  if (showing && remoteScreenOpen()) { leaveRemoteScreen(); focusTitle(); return; }
  if (showing) void leaveSettings();
  else openSettings(blocked ? { target: 'device' } : {});
}

/** Esc priority is rename, clear search, return from account details to engines, return from narrow content to list, then close settings. */
export function settingsEscape(): void {
  for (const run of escapeHooks) if (run()) return;
  const search = $<HTMLInputElement>('sv-search');
  if (search && search.value) { clearSearch(); search.focus(); return; }
  if (engineDetail && currentPage() === 'engines') { closeEngineDetail(); return; }
  if (narrowQuery.matches && showingPage) { backToList(); return; }
  void leaveSettings();
}

function backToList(): void {
  showingPage = false;
  renderPages();
  notifyPageVisibility();
  focusToc();
}

/** Manage accounts opens details and focuses the heading. onSettingsShown handles redraw. */
export function openEngineDetail(engine: EngineId): void {
  engineDetail = engine;
  showingPage = true;
  hideNotes();
  renderAll();
  $('settings-panel-body')?.scrollTo({ top: 0 });
  focusTitle();
}

/** Return to engines and refocus the original Manage accounts button or the page heading if missing. */
export function closeEngineDetail(): void {
  const engine = engineDetail;
  if (!engine) return;
  engineDetail = null;
  renderAll();
  requestAnimationFrame(() => {
    if (modalOpen()) return;
    const button = document.querySelector<HTMLElement>(`#eng-overview [data-eng-manage="${engine}"]`);
    if (button && usable(button)) { button.focus(); button.scrollIntoView({ block: 'nearest' }); }
    else titleElement()?.focus({ preventScroll: true });
  });
}

/** Command-F focuses settings search while settings are foreground. Leave everything unchanged during confirmation. */
export function focusSettingsSearch(): void {
  if (modalOpen() || !settingsActive()) return;
  if (narrowQuery.matches) { showingPage = false; renderPages(); notifyPageVisibility(); }
  const search = $<HTMLInputElement>('sv-search');
  search?.focus();
  search?.select();
}

// ---------------------------------------------------------------------------
// Remote settings signals when it draws or removes the remote error overlay.
// ---------------------------------------------------------------------------

function focusBlock(preferSettingsButton = false): void {
  requestAnimationFrame(() => {
    if (modalOpen()) return;
    const block = $('remote-block');
    if (!block) return;
    if (block.contains(document.activeElement) && !preferSettingsButton) return;
    const first = (preferSettingsButton ? block.querySelector<HTMLElement>('[data-role="device-settings"]') : null)
      ?? block.querySelector<HTMLElement>('input, button, [tabindex]:not([tabindex="-1"])');
    first?.focus();
  });
}

/** Handle overlay appearance and disappearance. Preserve active region and focus on repeated identical state. */
export function setRemoteBlocked(next: boolean): void {
  if (next === blocked) return;
  blocked = next;
  if (blocked) {
    const active = document.activeElement as HTMLElement | null;
    blockReturnFocus = active && active !== document.body ? active : null;
    // An overlay appearing over open settings takes priority. Its button can raise local device settings again.
    aboveBlock = false;
    if (open && target === 'host') renderTarget();
    applyLayers();
    focusBlock();
    return;
  }
  const wasAbove = aboveBlock;
  aboveBlock = false;
  applyLayers();
  renderTarget();
  if (open) {
    // Keep settings active with local page and drafts intact. Only unblock host selection without switching to the host.
    // If focus was outside settings, focus the heading unless a confirmation is open.
    if (!wasAbove || !view()?.contains(document.activeElement)) focusTitle();
    return;
  }
  const back = blockReturnFocus;
  blockReturnFocus = null;
  requestAnimationFrame(() => {
    if (modalOpen()) return;
    if (back && back.isConnected && !back.closest('[inert], .hidden, [hidden]')) back.focus();
    else workspaceFocus()?.focus();
  });
}

/** Local device settings button on the overlay. */
export function openDeviceSettingsOverBlock(): void { openSettings({ target: 'device', page: lastPage.device }); }

export function setSettingsHostName(name: string): void {
  if (!name || name === hostName) return;
  hostName = name;
  if (open) renderAll();
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

let results: IndexItem[] = [];

/** Exclude potentially hidden rows from search to avoid missing-item notices. Older connected computers have no trash, automatic backups or archive. */
const MAYBE_HIDDEN_ROWS = new Set(['row-close-behavior', 'row-capture-shortcut', 'restore-leftovers-card', 'row-auto-backup', 'row-archive-after', 'row-trash-keep']);
/** Check hidden attributes from the row through ancestors immediately under .sv-page. Ignore page-level hiding above. */
function rowHidden(row: string | undefined): boolean {
  if (!row || !MAYBE_HIDDEN_ROWS.has(row)) return false;
  // Keep pre-restore records eligible until queried. restore-leftovers.ts sets data-queried afterward.
  if (row === 'restore-leftovers-card' && !document.getElementById('data-leftovers')?.dataset.queried) return false;
  for (let element = document.getElementById(row); element && !element.classList.contains('sv-page'); element = element.parentElement) if (element.hidden) return true;
  return false;
}

function searchable(): IndexItem[] {
  const remote = remoteWindow();
  return INDEX.filter(item => !item.mode || item.mode === (remote ? 'remote' : 'local'))
    .filter(item => !rowHidden(item.row))
    .filter(item => remote || (item.page !== 'remote-device' && item.page !== 'about-device'))
    .filter(item => !webClient() || hostSupports('dictation') || item.page !== 'speech' || !DICTATION_ROWS.has(item.row ?? ''))
    .filter(item => item.row !== 'row-output-folder' || hostSupports(GUEST_FEATURE_OUTPUT_FOLDER))
    .filter(item => (item.row !== 'row-output-root' && item.row !== 'row-worktree-root') || hostSupports(GUEST_FEATURE_SAVE_LOCATIONS))
    .filter(item => !webClient() || item.row !== 'row-device-logs')
    .filter(item => item.row !== 'row-notify-host' || !document.getElementById('row-notify-host')?.hidden)
    .filter(item => item.page !== 'git' || gitAvailable())
    .filter(item => item.page !== 'browser' || !remote || hostLibraryAvailable())
    .filter(item => item.page !== 'migrate' || settingsHasPage('migrate'));
}

function pageLabel(page: SettingsPage): string {
  const keyName: Key = remoteWindow() ? pageTarget(page) : 'local';
  for (const item of tocFor(keyName)) {
    const found = item.pages.find(entry => entry.page === page);
    if (found) return item.pages.length > 1 ? `${item.label} › ${found.label}` : item.label;
  }
  return '';
}

function clearSearch(): void {
  const search = $<HTMLInputElement>('sv-search');
  if (search) search.value = '';
  results = [];
  const box = $('sv-results');
  if (box) { box.hidden = true; box.replaceChildren(); }
  const toc = $('sv-toc');
  if (toc) toc.hidden = false;
}

/** For account queries move the engine's account management result immediately before its engine row. Preserve other result ordering. */
function accountFirst(found: IndexItem[], words: string[]): IndexItem[] {
  const known = settingsText('settings.search.accountWords').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.some(word => known.some(item => word.includes(item)))) return found;
  const rest = found.filter(item => !item.detail || !found.some(other => other.row === `row-${item.detail}`));
  const ordered: IndexItem[] = [];
  for (const item of rest) {
    ordered.push(...found.filter(other => other.detail && item.row === `row-${other.detail}`), item);
  }
  return ordered;
}

function runSearch(query: string): void {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const box = $('sv-results');
  const toc = $('sv-toc');
  if (!box || !toc) return;
  if (!words.length) { clearSearch(); return; }
  results = accountFirst(searchable().filter(item => { const hay = `${indexTitle(item)} ${indexWords(item)}`.toLowerCase(); return words.every(word => hay.includes(word)); }), words);
  const navNote = $('sv-nav-note');
  if (navNote) navNote.hidden = true;
  toc.hidden = true;
  box.hidden = false;
  if (!results.length) { box.replaceChildren(node('p', 'sv-results-empty', settingsText('settings.search.empty'))); return; }
  box.replaceChildren(...results.map((item, index) => {
    const button = node('button', 'sv-result');
    button.type = 'button';
    button.setAttribute('role', 'option');
    button.dataset.index = String(index);
    const where = node('span', 'sv-result-where', pageLabel(item.page));
    if (remoteWindow()) where.append(node('span', `sv-result-target${pageTarget(item.page) === 'host' ? ' is-host' : ''}`, pageTarget(item.page) === 'host' ? t('shell.settings.targetHostFallback') : settingsText('settings.search.thisDevice')));
    button.append(node('span', 'sv-result-title', indexTitle(item)), where);
    return button;
  }));
}

function openResult(index: number): void {
  const item = results[index];
  if (!item) return;
  const wantHost = remoteWindow() && pageTarget(item.page) === 'host';
  if (wantHost && blocked) { showNote(settingsText('settings.hostBlocked')); return; }
  clearSearch();
  openSettings({ page: item.page, ...(item.row ? { row: item.row } : {}), ...(item.detail ? { detail: item.detail } : {}) });
}

// ---------------------------------------------------------------------------
// Fixed About links for privacy, terms and support. Append no queries.
// ---------------------------------------------------------------------------

function openExternalLink(url: string): void {
  void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(commonText('common.toast.openLinkFailed', { reason: messageOf(reason) }), 4000));
}

function aboutLinkRow(id: string, label: string, desc: string, url: string, notices: string[] = []): HTMLElement {
  const row = node('div', 'sp-row');
  row.id = id;
  const text = node('div', 'sp-label');
  text.append(node('span', 'cv-name', label), node('span', 'cv-desc', desc));
  for (const notice of notices) text.append(node('span', 'cv-desc lair-wrap', notice));
  const button = node('button', 'btn btn-ghost lair-engine-recheck', settingsText('settings.about.openInBrowser'));
  button.type = 'button';
  button.addEventListener('click', () => openExternalLink(url));
  const side = node('div', 'lair-setup-side');
  side.append(button);
  row.append(text, side);
  return row;
}

function wireAboutLinks(): void {
  const engineNotices = [
    startText('start.board.toolsNotice'),
    startText('start.board.loginNotice'),
    startText('start.board.apiKeyNotice'),
    startText('start.board.deviceNotice'),
    startText('start.board.usageNotice'),
    startText('start.board.limitsNotice'),
  ];
  // Place privacy, terms and support before Report an issue in the help card.
  const helpCard = $('about-help-card');
  if (helpCard && !helpCard.querySelector('#row-privacy-policy')) {
    const report = $('row-report');
    if (DISCORD_INVITE_URL) {
      const link = node('button', 'sv2-link', t('shell.diagnosticsReportBug'));
      link.type = 'button';
      link.addEventListener('click', () => openExternalLink(DISCORD_INVITE_URL));
      $('diagnostics-open')?.after(link);
    }
    helpCard.insertBefore(aboutLinkRow('row-privacy-policy', settingsText('settings.about.privacyTitle'), settingsText('settings.about.privacyDesc'), PRIVACY_URL), report);
    helpCard.insertBefore(aboutLinkRow('row-terms', settingsText('settings.about.termsTitle'), settingsText('settings.about.termsDesc'), TERMS_URL, engineNotices), report);
    helpCard.insertBefore(aboutLinkRow('row-support', settingsText('settings.about.supportTitle'), settingsText('settings.about.supportDesc'), SUPPORT_URL), report);
  }
  const deviceCard = $('about-device-card');
  if (deviceCard && !deviceCard.querySelector('#row-device-privacy-policy')) {
    const logs = $('row-device-logs');
    deviceCard.insertBefore(aboutLinkRow('row-device-privacy-policy', settingsText('settings.about.privacyTitle'), settingsText('settings.about.privacyDesc'), PRIVACY_URL), logs);
    deviceCard.insertBefore(aboutLinkRow('row-device-terms', settingsText('settings.about.termsTitle'), settingsText('settings.about.termsDesc'), TERMS_URL), logs);
    deviceCard.insertBefore(aboutLinkRow('row-device-support', settingsText('settings.about.supportTitle'), settingsText('settings.about.supportDesc'), SUPPORT_URL), logs);
  }
}

// ---------------------------------------------------------------------------
// Rendering from panel rendering and event wiring
// ---------------------------------------------------------------------------

/** Build information below navigation. Remote windows show local and host lines with host version from the snapshot. */
export function renderSettingsView(about?: { version?: string; build?: string } | null): void {
  // Hide the local log folder row on web where no such folder exists.
  const deviceLogs = document.getElementById('row-device-logs');
  if (deviceLogs && webClient()) deviceLogs.hidden = true;
  const build = $('sv-build');
  if (build) {
    const mine = window.lair.appInfo;
    const unknownVersion = settingsText('settings.build.unknownVersion');
    const unknown = settingsText('settings.build.unknown');
    const lines = remoteWindow()
      ? [webClient() ? settingsText('settings.build.web') : settingsText('settings.build.device', { version: mine.version || unknownVersion, build: mine.build || unknown }),
        settingsText('settings.build.host', { version: about?.version || unknownVersion, build: about?.build || unknown })]
      : [settingsText('settings.build.plain', { version: mine.version || unknownVersion, build: mine.build || unknown })];
    const text = lines.join('\n');
    if (build.textContent !== text) build.textContent = text;
  }
}

function wireKeys(): void {
  // Use one roving tab stop on the selected navigation entry. Support Up, Down, Home and End outside Korean composition.
  $('sv-toc')?.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    const items = Array.from($('sv-toc')!.querySelectorAll<HTMLButtonElement>('.sv-toc-item'));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    let next = -1;
    if (event.key === 'ArrowDown') next = Math.min(items.length - 1, at + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, at - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next < 0) return;
    event.preventDefault();
    items.forEach((item, index) => { item.tabIndex = index === next ? 0 : -1; });
    items[next]!.focus();
  });
  $('sv-toc')?.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('.sv-toc-item');
    if (!button?.dataset.page) return;
    showPage(button.dataset.page as SettingsPage);
  });
  // Target radiogroup supports clicks and arrow keys.
  const group = $('sv-target');
  group?.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-sv-target]');
    if (!button) return;
    const next = button.dataset.svTarget as Target;
    if (!setTarget(next, false)) { showNote(settingsText('settings.hostBlocked')); return; }
    focusTitle();
  });
  group?.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key) || event.isComposing) return;
    event.preventDefault();
    const next: Target = target === 'host' ? 'device' : 'host';
    if (!setTarget(next)) showNote(settingsText('settings.hostBlocked'));
  });
  // In search, Down focuses the first result, Enter opens it and Esc clears. Ignore during Korean composition.
  const search = $<HTMLInputElement>('sv-search');
  search?.addEventListener('input', () => runSearch(search.value));
  search?.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') { const first = $('sv-results')?.querySelector<HTMLElement>('.sv-result'); if (first) { event.preventDefault(); first.focus(); } }
    else if (event.key === 'Enter') { if (results.length) { event.preventDefault(); openResult(0); } }
    else if (event.key === 'Escape' && search.value) { event.preventDefault(); event.stopPropagation(); clearSearch(); }
  });
  const box = $('sv-results');
  box?.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLElement>('.sv-result');
    if (button) openResult(Number(button.dataset.index));
  });
  box?.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    const buttons = Array.from(box.querySelectorAll<HTMLElement>('.sv-result'));
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowDown' && at >= 0) { event.preventDefault(); buttons[Math.min(buttons.length - 1, at + 1)]!.focus(); }
    else if (event.key === 'ArrowUp' && at >= 0) { event.preventDefault(); if (at === 0) search?.focus(); else buttons[at - 1]!.focus(); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); clearSearch(); search?.focus(); }
  });
}

/** Run original header chat pane actions only after the leave check passes. */
function wireHeaderGate(): void {
  const header = document.getElementById('header');
  const GATED = '#sidebar-toggle, #git-btn, #browser-btn, #attention-btn, #file-btn, #pane-split-btn, #new-chat-btn, .logo';
  header?.addEventListener('click', event => {
    // During startup block chat pane buttons including the palette before checking settings departure.
    if ((event.target as Element | null)?.closest(START_GATED) && startBlocked()) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    const button = (event.target as Element | null)?.closest<HTMLElement>(GATED);
    if (!button) return;
    // Close a foreground remote screen first. The header remains clickable above it.
    leaveRemoteScreen();
    if (!open) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    afterLeavingSettings(() => button.click());
  }, true);
  header?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const logo = (event.target as Element | null)?.closest<HTMLElement>('.logo');
    if (!logo) return;
    if (startBlocked()) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    leaveRemoteScreen();
    if (!open) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    afterLeavingSettings(() => logo.click());
  }, true);
}

export function wireSettingsView(): void {
  const remote = remoteWindow();
  // Tailor descriptions to the window and identify host actions on remote host pages.
  for (const element of Array.from(document.querySelectorAll<HTMLElement>('#settings-panel [data-desc-local]'))) {
    element.textContent = remote ? element.dataset.descRemote ?? element.dataset.descLocal ?? '' : element.dataset.descLocal ?? '';
  }
  target = 'host';
  lastPage.host = 'engines';
  lastPage.device = 'general';
  $('settings-panel-close')?.addEventListener('click', () => { void leaveSettings(); });
  // Step back one level at a time in narrow windows from details to engines to navigation.
  $('sv-list-back')?.addEventListener('click', () => { if (engineDetailNow()) closeEngineDetail(); else backToList(); });
  $('eng-detail-back')?.addEventListener('click', closeEngineDetail);
  wireAboutLinks();
  wireGitSettings();
  wireSettingsCompare();
  // Resync Git navigation when handshake capabilities arrive late or change.
  onHostFeaturesChange(() => { if (open) renderAll(); });
  wireKeys();
  wireHeaderGate();
  // Check notification actions such as restoring deleted chats too. Notifications attach to the body outside blocked regions.
  // Notification clicks and buttons count as user actions. Close the remote screen before checking settings departure.
  setActionGate(run => { leaveRemoteScreen(); afterLeavingSettings(run); });
  // Restore focus to the currently active region on confirmation close.
  setModalFocusReturn(modalReturn);
  // Resync underlying blocking when the remote screen opens or closes.
  // Remember the host screen opener in the header or connected host view. Closing via the screen bar removes the focused button,
  // so restore the opener unless subsequent actions moved focus. Fall back to settings heading, overlay or composer.
  let screenReturn: HTMLElement | null = null;
  onRemoteScreenOpened(() => {
    const active = document.activeElement;
    screenReturn = active instanceof HTMLElement && active !== document.body ? active : null;
    applyLayers();
  });
  onRemoteScreenClosed(() => {
    applyLayers();
    const back = screenReturn;
    screenReturn = null;
    requestAnimationFrame(() => {
      if (modalOpen()) return;
      const now = document.activeElement;
      if (now && now !== document.body) return;
      // Use fallback focus if the opener is disabled, such as the header host screen button during reconnection.
      modalReturn(back instanceof HTMLButtonElement && back.disabled ? null : back)?.focus();
    });
  });
  narrowQuery.addEventListener('change', () => {
    if (!open) return;
    // Infer prior content visibility from whether the window was wide before the change. A current matches value of true means it was false.
    const wasVisible = narrowQuery.matches ? true : showingPage;
    showingPage = !narrowQuery.matches || showingPage;
    // Also run the shown hook when content becomes visible.
    if (!wasVisible && settingsPageVisible()) renderAll();
    else { renderPages(); notifyPageVisibility(); }
  });
  renderAll();
  applyLayers();
}
