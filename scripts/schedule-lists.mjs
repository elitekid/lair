// Generate src/shared/schedule-lists.ts constants from src/remote/phone-contract.ts to avoid bundling contract schemas and valibot. src/shared/schedules.ts derives schedule types from these lists.
// Also emit FILE_FILTER_SOURCES and ROW_PREVIEW_KINDS (workspace-files-types.ts, session-preview.ts), APP_ACTION_*, WORK_CARD_* and WORKER_ACTIVITY_* (app-action-wire, request-budget, delegation-types), SCENE_KINDS (board-video.ts), five FILE_VERSION_* lists (file-version-types.ts) and desktop DELEGATION_*, PROJECT_FILES_DISABLED, SESSION_FILE_VIAS, OPEN_ON_PC_SOURCES, GIT_*, WORKTREE_MERGE_* and GITHUB_* values. Include the output in the remote fingerprint because it defines type semantics.
// Builds call writeScheduleLists before fingerprinting. Structural checks use checkScheduleLists to compare without writing.
// checkEngineIds separately verifies that phone engines equal active app engines plus retired engines.
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = 'src/shared/schedule-lists.ts';
const NAMES = ['SCHEDULE_REPEAT_KINDS', 'SCHEDULE_GITHUB_EVENTS', 'SCHEDULE_DONE_REASONS', 'SCHEDULE_RUN_PHASES', 'SCHEDULE_SKIP_REASONS', 'SCHEDULE_RUN_TRIGGERS', 'SCHEDULE_PRECHECK_FAILS', 'SCHEDULE_GITHUB_ERRORS', 'SCHEDULE_AUTO_RESULTS', 'SCHEDULE_AUTO_GAP_CAUSES', 'FILE_FILTER_SOURCES', 'ROW_PREVIEW_KINDS',
  'APP_ACTION_OUTCOMES', 'APP_ACTION_EFFECTS', 'WORK_CARD_VERIFY_STATUSES', 'WORK_CARD_STATES', 'WORKER_ACTIVITY_KINDS', 'WORKER_ACTIVITY_STATES',
  'SCENE_KINDS', 'FILE_VERSION_KINDS', 'FILE_VERSION_STATES', 'FILE_VERSION_FLAGS', 'FILE_VERSION_FILE_KINDS', 'FILE_VERSION_NOW_STATES',
  'BROWSER_ORIGIN_SCOPES', 'BROWSER_ACTION_RISKS', 'BROWSER_APPROVAL_OPS',
  'ELICITATION_MODES', 'ELICITATION_FIELD_TYPES', 'ELICITATION_FIELD_FORMATS', 'BROWSER_WAIT_KINDS', 'BROWSER_WAIT_STATES',
  'BUDGET_SIZES', 'BUDGET_STATES', 'BUDGET_COUNTERS', 'BUDGET_PART_KINDS', 'BUDGET_UNIT_MIN', 'BUDGET_UNIT_MAX', 'COMMAND_ALLOW_TOOLS', 'BROWSER_GIVE_BACK_AUTOS',
  // Desktop delegation-types, project-files-types, contracts, worktree-types, git-history-types, git-remote-types, github-types and renderer file-open-actions derive delegation, file and Git types from these lists.
  'DELEGATION_CHANGE_OUTCOMES', 'DELEGATION_PREVIEW_ACTIONS', 'DELEGATION_PREVIEW_STATES', 'DELEGATION_MAIN_APPLY_STATES', 'DELEGATION_MAIN_APPLY_BY', 'DELEGATION_HANDOFF_CAUSES',
  'PROJECT_FILES_DISABLED', 'SESSION_FILE_VIAS', 'OPEN_ON_PC_SOURCES',
  'GIT_HISTORY_SCOPES', 'GIT_HISTORY_STATES', 'GIT_HISTORY_REF_KINDS', 'GIT_COMMIT_FILE_KINDS', 'GIT_BASE_CHANGE_KINDS', 'GIT_FAILURE_CODES', 'WORKTREE_MERGE_METHODS', 'WORKTREE_MERGE_OUTCOMES',
  'GITHUB_STATUS_KINDS', 'GITHUB_PR_STATES', 'GITHUB_CHECK_KINDS', 'GITHUB_CHECK_BUCKETS', 'GITHUB_CHECKS_SUMMARIES', 'GITHUB_CHECK_LOG_KINDS',
  // Allowed values for the sidebar-layout AI command handler.
  'SIDEBAR_MODES',
  // Desktop connections, web clients and the remote gateway share video headers, frame kinds, text limits and close codes, including numbers and objects.
  'REMOTE_SCREEN_FRAME_HEADER', 'REMOTE_SCREEN_FRAME_KIND', 'REMOTE_SCREEN_TEXT_MAX', 'REMOTE_SCREEN_CLIPBOARD_MAX', 'REMOTE_SCREEN_CLOSE'];
const HEADER = [
  '// Generated file. Do not edit manually. Regenerate with node scripts/build.mjs.',
  '// The source of truth is the constant of the same name in the phone contract src/remote/phone-contract.ts (generator: scripts/schedule-lists.mjs).',
].join('\n');

async function load(contents) {
  const bundled = await build({
    stdin: { contents, resolveDir: root, loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
}

async function expected() {
  const lists = await load(`export { ${NAMES.join(', ')} } from './src/remote/phone-contract';`);
  // Emit numbers such as BUDGET_SIZES 1, 2, 4 and 8 unquoted. Preserve standalone remote screen numbers and objects.
  const item = value => typeof value === 'number' ? String(value) : `'${value}'`;
  const literal = value => Array.isArray(value) ? `[${value.map(item).join(', ')}]`
    : typeof value === 'object' ? `{ ${Object.entries(value).map(([key, inner]) => `${key}: ${item(inner)}`).join(', ')} }` : item(value);
  const lines = NAMES.map(name => `export const ${name} = ${literal(lists[name])} as const;`);
  const body = `${HEADER}\n${lines.join('\n')}\n`;
  const before = existsSync(join(root, OUT)) ? await readFile(join(root, OUT), 'utf8') : '';
  return { body, before };
}

export async function writeScheduleLists() {
  const { body, before } = await expected();
  if (before !== body) {
    await writeFile(join(root, OUT), body);
    console.log(`예약 형식 목록을 새로 썼어: ${OUT}`);
  }
}

/** Compare generated lists with the phone contract, ignoring CRLF differences. */
export async function checkScheduleLists() {
  const { body, before } = await expected();
  return before.replace(/\r\n/g, '\n') === body
    ? { ok: true }
    : { ok: false, problem: `${OUT} 가 폰 계약(src/remote/phone-contract.ts)의 예약 형식 목록과 달라. node scripts/build.mjs 로 다시 만들어 줘.` };
}

/** Check phone ENGINE_IDS against app ENGINE_IDS plus RETIRED_ENGINE_IDS, ignoring order and rejecting duplicates. */
export async function checkEngineIds() {
  const phone = await load("export { ENGINE_IDS } from './src/remote/phone-contract';");
  const app = await load("export { ENGINE_IDS, RETIRED_ENGINE_IDS } from './src/shared/contracts';");
  const phoneIds = [...phone.ENGINE_IDS];
  const appIds = [...app.ENGINE_IDS, ...app.RETIRED_ENGINE_IDS];
  const dupes = (list, label) => list.filter((id, index) => list.indexOf(id) !== index).map(id => `${label} 에 ${id} 가 두 번 있어.`);
  const problems = [...dupes(phoneIds, '폰 ENGINE_IDS'), ...dupes(appIds, '앱 ENGINE_IDS·RETIRED_ENGINE_IDS')];
  const onlyPhone = phoneIds.filter(id => !appIds.includes(id));
  const onlyApp = appIds.filter(id => !phoneIds.includes(id));
  if (onlyPhone.length) problems.push(`폰 계약 ENGINE_IDS 에만 있어: ${onlyPhone.join(', ')}`);
  if (onlyApp.length) problems.push(`앱 ENGINE_IDS·RETIRED_ENGINE_IDS 에만 있어: ${onlyApp.join(', ')}`);
  return problems.length ? { ok: false, problem: `엔진 목록이 폰 계약과 앱이 달라. ${problems.join(' ')}` } : { ok: true };
}
