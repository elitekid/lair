import { SCHEDULE_MODEL_TIERS } from '../shared/schedules';
import { PROJECT_FILTER_ACTIVITIES, PROJECT_FILTER_MAX, PROJECT_FILTER_STATES, PROJECT_GROUP_MAX, PROJECT_GROUP_NAME_MAX, PROJECT_GROUP_NONE } from '../shared/requests/project-groups';
import { CONVERSATION_TAG_MAX, CONVERSATION_TAG_NAME_MAX, CONVERSATION_COLORS, CONVERSATION_LEGACY_COLORS } from '../shared/conversation-color';
import { SHELL_SCRIPT_MAX, SHELL_SCRIPT_NAME } from '../shared/delegation-types';
import { BROWSER_ACTION_RISKS } from '../shared/browser-origins';
import { BUDGET_UNIT_RANGE } from '../shared/request-budget';
import { SUB_SESSION_LIMITS, SUB_SESSION_UNLIMITED } from '../shared/sub-session-types';
import { AUTO_COMPACT_MAX_TOKENS, AUTO_COMPACT_MIN_TOKENS, ENGINE_IDS, RULE_SCOPES, LOCAL_PROVIDER_KINDS, RETIRED_ENGINE_IDS } from '../shared/contracts';
import { ROLE_IDS, ROLE_USES, ROLE_POLICY_MAX_BYTES, PRESET_IDS } from '../shared/role-policy';
import { QUICK_SETUP_IDS } from '../shared/settings-catalog';
import { MAX_ACCOUNTS } from './accounts';
import { ANSWER_LANGUAGE_SETTINGS } from '../shared/engine-text';
import { ANSWER_DETAILS } from '../shared/requests/answer-detail';
import { EMPTY_PANE_OPENS, MENTION_KINDS } from '../shared/requests/view-options';
import { TRASH_KEEP_DAYS } from '../shared/requests/trash';
import { AUTO_BACKUP_DAYS, AUTO_BACKUP_KEEP } from '../shared/requests/auto-backup';
import { ARCHIVE_DAYS_MAX } from '../shared/requests/archive';
import { MCP_PRESETS } from '../shared/mcp-presets';
import { FORBIDDEN_HEADERS, MAX_MCP_SERVERS } from '../shared/mcp-field-rules';
import { MCP_SOURCES } from '../shared/mcp-types';
import { MCP_ENGINE_IDS } from '../shared/mcp-engines';
import { MAX_PROVIDER_MODELS, MAX_PROVIDER_URL, DEFAULT_LOCAL_URL } from './provider-accounts';

export const SKILL_TRANSLATION_LIMIT = 5000;
export const SKILL_TRANSLATION_TEXT_MAX = 2000;
const SKILL_TRANSLATE_CODES = new Set(['delegation-off', 'policy-invalid', 'no-worker', 'installing', 'login-required', 'usage-limit', 'engine-missing', 'engine-unsupported', 'model-unknown', 'not-allowed',
  'account-unavailable', 'target-changed', 'stopped', 'timeout', 'engine-failed', 'busy', 'closing', 'list-stale', 'nothing', 'save-failed', 'save-limit', 'no-target']);
export const MAX_FOLDER_ROOT_HISTORY = 200;

export function settingsRuleValues(): Record<string, unknown> {
  return {
    S_SCHEDULE_MODEL_TIERS: SCHEDULE_MODEL_TIERS,
    S_PROJECT_FILTER_ACTIVITIES: PROJECT_FILTER_ACTIVITIES,
    S_PROJECT_FILTER_MAX: PROJECT_FILTER_MAX,
    S_PROJECT_FILTER_STATES: PROJECT_FILTER_STATES,
    S_PROJECT_GROUP_MAX: PROJECT_GROUP_MAX,
    S_PROJECT_GROUP_NAME_MAX: PROJECT_GROUP_NAME_MAX,
    S_CONVERSATION_TAG_MAX: CONVERSATION_TAG_MAX,
    S_CONVERSATION_TAG_NAME_MAX: CONVERSATION_TAG_NAME_MAX,
    S_SHELL_SCRIPT_NAME: SHELL_SCRIPT_NAME.source,
    S_MAX_PROVIDER_URL: MAX_PROVIDER_URL,
    S_SHELL_SCRIPT_MAX: SHELL_SCRIPT_MAX,
    S_BROWSER_ACTION_RISKS: BROWSER_ACTION_RISKS,
    S_AUTO_COMPACT_TOKENS: { n: [AUTO_COMPACT_MIN_TOKENS, AUTO_COMPACT_MAX_TOKENS] },
    S_TRASH_KEEP_DAYS: TRASH_KEEP_DAYS, S_AUTO_BACKUP_DAYS: AUTO_BACKUP_DAYS, S_AUTO_BACKUP_KEEP: AUTO_BACKUP_KEEP,
    S_ARCHIVE_DAYS_MAX: ARCHIVE_DAYS_MAX,
    S_ENGINE_IDS: ENGINE_IDS,
    S_RULE_SCOPES: RULE_SCOPES,
    S_ROLE_IDS: ROLE_IDS,
    S_ROLE_USES: ROLE_USES,
    S_ROLE_POLICY_MAX_BYTES: ROLE_POLICY_MAX_BYTES,
    S_PRESET_IDS: PRESET_IDS,
    S_QUICK_SETUP_IDS: QUICK_SETUP_IDS,
    S_MAX_ACCOUNTS: MAX_ACCOUNTS,
    S_ANSWER_LANGUAGE_SETTINGS: ANSWER_LANGUAGE_SETTINGS,
    S_ANSWER_DETAILS: ANSWER_DETAILS,
    S_EMPTY_PANE_OPENS: EMPTY_PANE_OPENS,
    S_MENTION_KINDS: MENTION_KINDS,
    S_LOCAL_PROVIDER_KINDS: LOCAL_PROVIDER_KINDS,
    S_RETIRED_ENGINE_IDS: RETIRED_ENGINE_IDS,
    S_CONVERSATION_COLORS: CONVERSATION_COLORS,
    S_CONVERSATION_LEGACY_COLORS: CONVERSATION_LEGACY_COLORS,
    S_MCP_ENGINE_IDS: MCP_ENGINE_IDS,
    S_MAX_PROVIDER_MODELS: MAX_PROVIDER_MODELS,
    S_DEFAULT_LOCAL_URL: DEFAULT_LOCAL_URL,
    S_MAX_MCP_SERVERS: MAX_MCP_SERVERS,
    S_SKILL_TRANSLATION_LIMIT: SKILL_TRANSLATION_LIMIT,
    S_SKILL_TRANSLATION_TEXT_MAX: SKILL_TRANSLATION_TEXT_MAX,
    S_MAX_FOLDER_ROOT_HISTORY: MAX_FOLDER_ROOT_HISTORY,
    S_SKILL_TRANSLATE_CODES: [...SKILL_TRANSLATE_CODES],
    S_MCP_PRESETS: MCP_PRESETS.map(item => item.id),
    S_MCP_SOURCES: Object.keys(MCP_SOURCES),
    S_FORBIDDEN_HEADERS: [...FORBIDDEN_HEADERS],
    S_PROJECT_GROUP_NONE: [PROJECT_GROUP_NONE],
    S_MIN: SUB_SESSION_LIMITS.runningMin,
    S_MAX: SUB_SESSION_LIMITS.runningMax,
    S_UNLIMITED: [SUB_SESSION_UNLIMITED],
    S_timeMinutes_min: BUDGET_UNIT_RANGE.timeMinutes.min,
    S_timeMinutes_max: BUDGET_UNIT_RANGE.timeMinutes.max,
    S_delegations_min: BUDGET_UNIT_RANGE.delegations.min,
    S_delegations_max: BUDGET_UNIT_RANGE.delegations.max,
    S_commands_min: BUDGET_UNIT_RANGE.commands.min,
    S_commands_max: BUDGET_UNIT_RANGE.commands.max,
    S_reviews_min: BUDGET_UNIT_RANGE.reviews.min,
    S_reviews_max: BUDGET_UNIT_RANGE.reviews.max,
    S_checks_min: BUDGET_UNIT_RANGE.checks.min,
    S_checks_max: BUDGET_UNIT_RANGE.checks.max,
  };
}
