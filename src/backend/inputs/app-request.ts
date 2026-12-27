import { TRANSFER_INPUTS } from "./transfer";
// Validate app request shapes independently of service and runtime modules.
import type { AppRequest } from '../../shared/contracts';
import { WireError, wire } from '../../shared/i18n/wire';
import { rejectInput, type RequestInputContext } from './common';
import { ACCOUNTS_INPUTS } from './accounts';
import { ATTACHMENT_CLIP_INPUTS } from './attachment-clips';
import { AUTO_COMPACT_INPUTS } from './auto-compact';
import { BROWSER_ORIGINS_INPUTS } from './browser-origins';
import { BUDGET_INPUTS } from './budget';
import { CLI_INPUTS } from './cli';
import { COMMAND_ALLOWS_INPUTS } from './command-allows';
import { FILE_FAVORITE_INPUTS } from './file-favorites';
import { REPLY_PATH_INPUTS } from './reply-paths';
import { CONVERSATION_TAGS_INPUTS } from './conversation-tags';
import { ENGINE_IMPORT_INPUTS } from './engine-import';
import { ENGINES_INPUTS } from './engines';
import { FOLDERS_INPUTS } from './folders';
import { MCP_INPUTS } from './mcp';
import { MIGRATE_INPUTS } from './migrate';
import { PANE_SETS_INPUTS } from './pane-sets';
import { PROJECT_GROUPS_INPUTS } from './project-groups';
import { REPLY_SUMMARY_INPUTS } from './reply-summary';
import { SCHEDULES_INPUTS } from './schedules';
import { DELEGATION_INPUTS } from './delegation';
import { REWIND_INPUTS } from './rewind';
import { SESSION_APPROVAL_INPUTS } from './session-approval';
import { MULTI_SEND_INPUTS } from './multi-send';
import { SESSION_PARENT_INPUTS } from './session-parent';
import { SESSION_LIST_INPUTS } from './session-list';
import { SESSION_RUN_INPUTS } from './session-run';
import { SESSIONS_INPUTS } from './sessions';
import { SETTINGS_INPUTS } from './settings';
import { SETTINGS_COMPARE_INPUTS } from './settings-compare';
import { SKILLS_INPUTS } from './skills';
import { SYSTEM_RESOURCES_INPUTS } from './system-resources';
import { TRASH_INPUTS } from './trash';
import { AUTO_BACKUP_INPUTS } from './auto-backup';
import { ARCHIVE_INPUTS } from './archive';
import { VIEWS_INPUTS } from './views';
import { WORKTREES_INPUTS } from './worktrees';

export type { RequestInputContext } from './common';

/** Complete mapping from request kind to reader. */
const INPUT_READERS: Readonly<Record<string, (r: Readonly<Record<string, unknown>>, input: RequestInputContext) => ServiceAppRequest | undefined>> = {
  ...TRANSFER_INPUTS, ...SETTINGS_COMPARE_INPUTS, ...SETTINGS_INPUTS, ...ACCOUNTS_INPUTS, ...ENGINES_INPUTS, ...SKILLS_INPUTS, ...MCP_INPUTS, ...SCHEDULES_INPUTS,
  ...SESSION_RUN_INPUTS, ...SESSION_LIST_INPUTS, ...DELEGATION_INPUTS, ...SESSIONS_INPUTS, ...FOLDERS_INPUTS, ...VIEWS_INPUTS,
  ...WORKTREES_INPUTS, ...REWIND_INPUTS, ...BROWSER_ORIGINS_INPUTS, ...COMMAND_ALLOWS_INPUTS, ...CLI_INPUTS,
  ...ENGINE_IMPORT_INPUTS, ...SESSION_APPROVAL_INPUTS, ...SESSION_PARENT_INPUTS, ...MULTI_SEND_INPUTS, ...BUDGET_INPUTS, ...CONVERSATION_TAGS_INPUTS, ...FILE_FAVORITE_INPUTS, ...REPLY_PATH_INPUTS,
  ...ATTACHMENT_CLIP_INPUTS, ...MIGRATE_INPUTS, ...PROJECT_GROUPS_INPUTS, ...REPLY_SUMMARY_INPUTS, ...PANE_SETS_INPUTS, ...SYSTEM_RESOURCES_INPUTS, ...TRASH_INPUTS, ...AUTO_BACKUP_INPUTS, ...ARCHIVE_INPUTS, ...AUTO_COMPACT_INPUTS,
};

export { RESTART_DOCUMENT_LIMIT } from './session-run';
// Expose the shared search name limit rejection through this entry point for service reuse.
export { SEARCH_NAME_MAX, refuseSearchName } from './common';

/** Requests handled by the service. runtime.ts routes worktree lists and effect log reads directly to history handlers. */
export type ServiceAppRequest = Exclude<AppRequest, { kind: 'worktree-list' | 'list-effects' }>;

export function readAppRequest(value: unknown, input: RequestInputContext): ServiceAppRequest {
  if (!value || typeof value !== 'object') throw new WireError(wire('wireWork.request.invalid'), '잘못된 요청이야.');
  const r = value as Record<string, unknown>;
  if (typeof r.kind === 'string' && Object.hasOwn(INPUT_READERS, r.kind)) return INPUT_READERS[r.kind](r, input) ?? rejectInput(r);
  return rejectInput(r);
}
