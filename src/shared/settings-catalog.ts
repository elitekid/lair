import type { EngineId } from './core-types';
import { EMPTY_PANE_OPENS } from './requests/view-options';

/**
 * AI settings assistant catalog.
 *
 * The app exposes only item IDs, allowed values, current values and caution flags. The model can only propose changes via propose_settings.
 * When the user clicks the card, the backend runs the existing setting request below through normal validation. The model never edits files directly.
 * The backend rejects unlisted items and disallowed values at proposal time.
 *
 * Names, summaries, opening explanations and value labels live under settingsAi.item.<id>.* and settingsAi.value.* in src/shared/i18n/settings-ai.ts.
 * Keep UI strings out of this file.
 */

/** Card actions apply directly ('request') or open a settings field ('open'). */
export const SETTING_IDS = [
  // App-wide settings applied directly.
  'answer-language',
  'change-marks',
  'token-usage',
  'empty-pane-open',
  'new-chat-model',
  'approval',
  'notifications',
  'auto-compact',
  'recovery-auto-resume',
  'recovery-on-limit',
  'recovery-overload-fallback',
  'delegation',
  'delegation-preset',
  'claude-user-mcp',
  'codex-user-mcp',
  // Session and project settings only when opened for a specific session via a composer command.
  'project-delegation-preset',
  'session-delegation-preset',
  'session-memory',
  // Open settings for secrets, login, device display preferences and changes requiring restart or separate consent.
  'engine-login',
  'remote-door',
  'mcp-servers',
  'workspace',
  'folder-root',
  'save-locations',
  'theme',
  'ui-language',
  'terminal',
  'speech',
  'common-rules',
  'delegation-models',
  'recovery-order',
  'skills',
  'app-actions',
  'computer-use',
] as const;
export type SettingId = typeof SETTING_IDS[number];
export type SettingScope = 'global' | 'project' | 'session';
/** Enums use strings and toggles use booleans. 'open' items have no value. */
export type SettingValue = string | boolean;
/** normal supports bulk application. caution requires individual clicks with a short explanation of what opens. */
export type SettingRisk = 'normal' | 'caution';
/** Settings destinations from SettingsPage in src/renderer/settings-view.ts. */
export type SettingPage = 'general' | 'ai-instructions' | 'engines' | 'mcp' | 'skills' | 'mcp-skills' | 'conversation' | 'delegation' | 'workspace' | 'terminal' | 'speech' | 'remote' | 'notify';

export interface SettingDef {
  id: SettingId;
  scope: SettingScope;
  apply: 'request' | 'open';
  type: 'enum' | 'bool' | 'none';
  /** Fixed enum values. The backend builds dynamic lists such as available models at runtime. */
  values?: readonly string[];
  /**
   * New session defaults combine engine, model and effort as "engine/model" or "engine/model|effort". Omission uses model default effort.
   * The backend derives allowed values from ready engines' model lists and reported effort levels.
   */
  dynamic?: 'new-chat-model';
  page: SettingPage;
  /** Row ID to highlight. Omit to open the page alone. */
  row?: string;
}

export const ANSWER_LANGUAGE_VALUES = ['screen', 'written', 'ko', 'en', 'ja', 'zh'] as const;
export const APPROVAL_VALUES = ['ask', 'workspace', 'full'] as const;
/** Suggested thresholds. off is the engine default. The auto-compact item also accepts any whole number within AUTO_COMPACT_MIN_TOKENS and AUTO_COMPACT_MAX_TOKENS. */
export const AUTO_COMPACT_VALUES = ['off', '150000', '200000', '300000'] as const;
export const ON_LIMIT_VALUES = ['stop', 'wait', 'fallback'] as const;
/** Delegation preset none clears this scope (no global policy or inheritance for projects and sessions). custom is display-only and cannot be proposed. */
export const PRESET_VALUES = ['none', 'save', 'balanced', 'best', 'lair-dev'] as const;
/** Separator between model and effort in new session defaults. */
export const NEW_CHAT_EFFORT_SEP = '|';

const def = (id: SettingId, scope: SettingScope, apply: 'request' | 'open', type: SettingDef['type'], page: SettingPage, row?: string,
  extra: Partial<Pick<SettingDef, 'values' | 'dynamic'>> = {}): SettingDef => ({ id, scope, apply, type, page, ...(row ? { row } : {}), ...extra });

export const SETTINGS: Readonly<Record<SettingId, SettingDef>> = {
  'answer-language': def('answer-language', 'global', 'request', 'enum', 'conversation', 'row-answer-language', { values: ANSWER_LANGUAGE_VALUES }),
  'change-marks': def('change-marks', 'global', 'request', 'bool', 'conversation', 'row-change-marks'),
  'token-usage': def('token-usage', 'global', 'request', 'bool', 'conversation', 'row-token-usage'),
  'empty-pane-open': def('empty-pane-open', 'global', 'request', 'enum', 'conversation', 'row-empty-pane-open', { values: EMPTY_PANE_OPENS }),
  'new-chat-model': def('new-chat-model', 'global', 'request', 'enum', 'conversation', 'row-new-chat-model', { dynamic: 'new-chat-model' }),
  'approval': def('approval', 'global', 'request', 'enum', 'conversation', 'row-new-chat-approval', { values: APPROVAL_VALUES }),
  'notifications': def('notifications', 'global', 'request', 'bool', 'notify', 'row-notify-os'),
  'auto-compact': def('auto-compact', 'global', 'request', 'enum', 'conversation', 'row-auto-compact', { values: AUTO_COMPACT_VALUES }),
  'recovery-auto-resume': def('recovery-auto-resume', 'global', 'request', 'bool', 'conversation', 'row-recovery-resume'),
  'recovery-on-limit': def('recovery-on-limit', 'global', 'request', 'enum', 'conversation', 'row-recovery-limit', { values: ON_LIMIT_VALUES }),
  'recovery-overload-fallback': def('recovery-overload-fallback', 'global', 'request', 'bool', 'conversation', 'row-recovery-overload'),
  'delegation': def('delegation', 'global', 'request', 'bool', 'delegation', 'row-delegation'),
  'delegation-preset': def('delegation-preset', 'global', 'request', 'enum', 'delegation', 'row-role-policy', { values: PRESET_VALUES }),
  'claude-user-mcp': def('claude-user-mcp', 'global', 'request', 'bool', 'mcp-skills', 'row-user-mcp'),
  'codex-user-mcp': def('codex-user-mcp', 'global', 'request', 'bool', 'mcp-skills', 'row-codex-user-mcp'),
  'project-delegation-preset': def('project-delegation-preset', 'project', 'request', 'enum', 'delegation', 'row-role-policy', { values: PRESET_VALUES }),
  'session-delegation-preset': def('session-delegation-preset', 'session', 'request', 'enum', 'delegation', 'row-role-policy', { values: PRESET_VALUES }),
  'session-memory': def('session-memory', 'session', 'request', 'bool', 'conversation'),
  'engine-login': def('engine-login', 'global', 'open', 'none', 'engines'),
  'remote-door': def('remote-door', 'global', 'open', 'none', 'remote', 'row-remote-door'),
  'mcp-servers': def('mcp-servers', 'global', 'open', 'none', 'mcp-skills'),
  'workspace': def('workspace', 'global', 'open', 'none', 'workspace', 'row-workspace'),
  'folder-root': def('folder-root', 'global', 'open', 'none', 'workspace', 'row-folder-root'),
  'save-locations': def('save-locations', 'global', 'open', 'none', 'workspace', 'row-output-root'),
  'theme': def('theme', 'global', 'open', 'none', 'general', 'row-theme'),
  'ui-language': def('ui-language', 'global', 'open', 'none', 'general', 'row-ui-language'),
  'terminal': def('terminal', 'global', 'open', 'none', 'terminal'),
  'speech': def('speech', 'global', 'open', 'none', 'speech'),
  'common-rules': def('common-rules', 'global', 'open', 'none', 'ai-instructions', 'row-common-rules'),
  'delegation-models': def('delegation-models', 'global', 'open', 'none', 'delegation', 'row-delegation-models'),
  'recovery-order': def('recovery-order', 'global', 'open', 'none', 'conversation', 'row-recovery-order'),
  'skills': def('skills', 'global', 'open', 'none', 'mcp-skills'),
  // Only open the settings location because applying from a card requires a backend connection.
  'app-actions': def('app-actions', 'global', 'open', 'none', 'conversation', 'row-app-actions'),
  'computer-use': def('computer-use', 'global', 'open', 'none', 'conversation', 'row-computer-use'),
};

export function isSettingId(value: unknown): value is SettingId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SETTINGS, value);
}

/** First-run questions. The backend omits questions already answered. */
export const QUICK_SETUP_IDS = ['work-style', 'engine', 'delegation-preset', 'remote', 'answer-language'] as const;
export type QuickSetupId = typeof QUICK_SETUP_IDS[number];
/** Confirmation-first maps to ask and autonomous to full. Preserve tool prompts already saved by onboarding. */
export type WorkStyle = 'review' | 'autonomous';
/** Apply only supplied first-run answers. */
export interface QuickSetupAnswers {
  workStyle?: WorkStyle;
  engine?: EngineId;
  delegationPreset?: 'none' | 'save' | 'balanced' | 'best' | 'lair-dev';
  remote?: boolean;
  answerLanguage?: typeof ANSWER_LANGUAGE_VALUES[number];
}

/** Phone Settings.quickSetup.items option, no longer sent by desktop. Engine options provide engine without labelKey for callers to display. */
export interface QuickSetupOption {
  value: string | boolean;
  labelKey?: string;
  engine?: EngineId;
  /** Description key appended to the two work mode choices. */
  descriptionKey?: string;
}

/** Phone Settings.quickSetup.items question, no longer sent by desktop. */
export interface QuickSetupItem {
  id: QuickSetupId;
  /** QuickSetupAnswers field name used as the quickSetup answer key. */
  answerKey: keyof QuickSetupAnswers;
  questionKey: string;
  descriptionKey?: string;
  options: QuickSetupOption[];
  /** No selectable answers available. */
  disabled?: true;
  /** Guidance key below the question for unavailable engines or disabled delegation. */
  noteKey?: string;
}
