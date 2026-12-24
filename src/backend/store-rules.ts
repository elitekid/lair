import { AUTO_COMPACT_MAX_TOKENS, AUTO_COMPACT_MIN_TOKENS, DELEGATION_TIMEOUT_MAX, ENGINE_IDS, RETIRED_ENGINE_IDS } from '../shared/contracts';
import { PROJECT_FOLDER_LIMIT } from '../shared/project';
import { ACTIVITY_DETAIL_LIMITS, ACTIVITY_READ_PATHS_MAX, ATTACHMENTS_PER_REQUEST, EXCLUDED_SCENES_MAX } from '../shared/session-run';
import { DELEGATION_ACTIVITY_MAX, DELEGATION_ACTIVITY_OUTPUT_MAX, DELEGATION_ACTIVITY_TARGET_MAX, FOLLOWUP_LIMIT } from '../shared/delegation-types';
import { WRITE_ATTEMPTS_MAX, WRITE_BLOCKED_MAX, WRITE_FILES_ERROR_MAX, WRITE_FILES_MAX, WRITE_IGNORED_NEW_MAX, WRITE_OPS_MAX, WRITE_TIMEOUT_MAX } from '../shared/delegation-write-limits';
import { ROLE_IDS } from '../shared/role-policy';
import { APP_ACTION_EFFECTS, APP_ACTION_OUTCOMES, BROWSER_ACTION_RISKS, BROWSER_APPROVAL_OPS, BROWSER_GIVE_BACK_AUTOS, BROWSER_ORIGIN_SCOPES, BUDGET_COUNTERS, BUDGET_SIZES, BUDGET_STATES, COMMAND_ALLOW_TOOLS, WORKER_ACTIVITY_KINDS, WORKER_ACTIVITY_STATES } from '../shared/schedule-lists';
import { BUDGET_COUNT_KEYS } from '../shared/request-budget';
import { BROWSER_FILL_LIMITS, BROWSER_FILL_SECTIONS, BROWSER_PROFILE_KINDS } from '../shared/browser-origins';
import { BROWSER_WAIT_LIMIT } from '../shared/browser-wait';
import { APP_ACTION_RECORDS_PER_TURN } from '../shared/app-action-wire';
import { COMMAND_ALLOWS_MAX, COMMAND_ALLOW_COMMAND_MAX } from '../shared/requests/command-allows';
import { REMOTE_AI_TITLE_MAX } from '../shared/core-types';
import { IMPORT_SUMMARY_CONFIRMED_LIMIT } from '../shared/handoff-record';
import { FAILURE_CAUSES } from '../shared/turn-parts';
import { ANSWER_LANGUAGE_NAMES, ENGINE_LANGUAGES, INSTRUCTION_LANGUAGES } from '../shared/engine-text';
import { ENGINE_IMPORT_ENGINES, LAST_PLAN_LIMITS } from '../shared/engine-import';
import { EVIDENCE_LIMITS as evidence, WEB_EVIDENCE_LIMITS as web } from '../shared/evidence-types';
import { PATH_MAX } from '../shared/input-limits';
import { ELICITATION_TEXT } from '../logic/elicitation';
import { settingsRuleValues } from './store-settings-rules';
import { ACTIVITY_LIMIT } from './engine-contract';
import { CROSS_EDIT_LIMIT } from './checkpoint-size-policy';
import { ELICITATION_FIELDS, ELICITATION_OPTIONS } from './approval-shapes';
import { ID_TEXT, SCOPES, VERSION } from './common-memory-store';
import { MAX_EXPIRY_MS, MIN_EXPIRY_MS } from './expiry';
import { COMMON_MEMORY_LIMITS } from '../shared/common-memory';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Local minute intervals and UTC offsets copied from OS time zone data. Each row stores start and end minutes (YYYYMMDDhhmm) and offset seconds plus 100000 (six digits).
// Scan only 1800 through 2487. Earlier times use one local mean time and later rules repeat every 400 years. Use 2088–2487 because some zones have explicit transitions through 2087. See m_local in shape_memory.pruv for boundaries.
// Scan every six days. The shortest offset interval is 6.96 days (Asia/Gaza, tz 2026e). Results match daily scans across 424 zones in Node 26 and Electron 45. Year-type reduction from 2088 also matches all zones in Node on macOS/Linux and Electron on macOS.
// Compare tables in fresh processes because a warm V8 date cache misses short intervals such as America/Fortaleza in October 2000.
const zoneOffset = (date: Date, at: number) => { date.setTime(at * 1000); return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()) / 1000 - at; };
const ZONE_STEP = 6 * 86400;
export function expiryZoneTable(): string {
  const date = new Date(0);
  const offset = (at: number) => zoneOffset(date, at);
  const minute = (seconds: number) => new Date(Math.ceil(seconds / 60) * 60000).toISOString().slice(0, 16).replace(/\D/g, '');
  const first = MIN_EXPIRY_MS / 1000 - 86400, from = Date.UTC(1800, 0, 1) / 1000, yearly = Date.UTC(2088, 0, 1) / 1000;
  const text = (value: number) => String(100000 + value).padStart(6, '0');
  let zone = 0, minutes = 0, seconds = 0;
  const settle = (at: number) => { zone = offset(at); minutes = date.getTimezoneOffset(); seconds = ((zone % 60) + 60) % 60; };
  // Samples fall on whole UTC minutes, so compare minute differences and seconds to detect offset changes. Local mean time has second precision.
  const moved = (at: number) => { date.setTime(at * 1000); return date.getTimezoneOffset() !== minutes || date.getSeconds() !== seconds; };
  settle(first);
  const scan = (day: number, end: number, changed: (at: number, before: number, after: number) => void) => {
    for (let last = day - ZONE_STEP; ; last = day, day = Math.min(day + ZONE_STEP, end)) {
      if (moved(day)) {
        let lo = last, hi = day;
        while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (offset(mid) === zone) lo = mid; else hi = mid; }
        const before = zone; settle(hi); changed(hi, before, zone);
      }
      if (day === end) return;
    }
  };
  let result = minute(first + zone);
  scan(!moved(from) ? from : first + 86400, yearly, (at, before, after) => { result += minute(at + before) + text(before) + minute(at + after); });
  // From 2088 annual rules repeat, so transition dates depend only on the weekday of January 1 and leap status. Scan one year per type (14 total) and substitute years.
  const kinds: string[][] = [];
  for (let year = 2088; year < 2488; year++) {
    const start = Date.UTC(year, 0, 1), end = Date.UTC(year + 1, 0, 1), kind = new Date(start).getUTCDay() * 2 + (end - start > 365 * 86400000 ? 1 : 0);
    let parts = kinds[kind];
    if (!parts) {
      const found = parts = kinds[kind] = [''];
      scan(start / 1000, end / 1000, (at, before, after) => { found.push(minute(at + before).slice(4) + text(before), minute(at + after).slice(4)); });
    }
    result += parts.join(String(year));
  }
  result += '999999999999' + text(zone);
  return String(new Date(MIN_EXPIRY_MS).getUTCFullYear()) + new Date(MAX_EXPIRY_MS).getUTCFullYear() + result;
}

// Validate the saved table against runtime local offsets at each interval's start, midpoint and just before its end.
// The first interval's second-precision local mean time distinguishes zones, filtering other tables except aliases sharing the same data.
function zoneTableFits(table: string): boolean {
  const date = new Date(0);
  const utc = (at: number, zone: number) => Date.UTC(Number(table.slice(at, at + 4)), Number(table.slice(at + 4, at + 6)) - 1, Number(table.slice(at + 6, at + 8)), Number(table.slice(at + 8, at + 10)), Number(table.slice(at + 10, at + 12))) / 1000 - zone;
  for (let row = 8; row < table.length; row += 30) {
    const zone = Number(table.slice(row + 24, row + 30)) - 100000, start = utc(row, zone);
    if (zoneOffset(date, start) !== zone) return false;
    if (table.startsWith('999999999999', row + 12)) continue;
    const stop = utc(row + 12, zone) - 60;
    if (zoneOffset(date, stop) !== zone || zoneOffset(date, Math.floor((start + stop) / 2)) !== zone) return false;
  }
  return true;
}

// On macOS and Linux ICU also uses the zone file targeted by this link. Skip interval checks if the link matches too.
// For copies or Windows the link value is empty, so check each interval.
function hostZone(): string {
  if (process.platform === 'win32') return '';
  try { const file = realpathSync.native('/etc/localtime'); return file.includes('/zoneinfo') ? file : ''; } catch { return ''; }
}

// Scanning centuries day by day is too expensive at every startup. Cache the initial table in the current user's temporary directory.
// Reuse it for matching runtime zone data (tz and icu), TZ, time zone link and expiration range. Require zoneTableFits if the link is unknown. Avoid querying Intl for the zone name
// because initial Intl.DateTimeFormat wakes ICU and adds 10–20 ms to startup. Keep the table out of app data and backups.
// Use private user directories only (macOS TMPDIR, Windows TEMP, Linux XDG_RUNTIME_DIR or the user cache for services missing those variables).
// Avoid shared /tmp from os.tmpdir() to prevent trusting files planted by others. Rebuild on read or write failure or if no location is available.
function cachedZoneTable(): string {
  const { env } = process;
  const folder = process.platform === 'win32' ? env.TEMP || env.LOCALAPPDATA
    : process.platform === 'linux' ? env.XDG_RUNTIME_DIR || env.XDG_CACHE_HOME || (env.HOME && join(env.HOME, '.cache'))
      : env.TMPDIR || (env.HOME && join(env.HOME, 'Library', 'Caches'));
  if (!folder) return expiryZoneTable();
  const zone = hostZone();
  const key = ['3', process.env.TZ ?? '', zone, process.version, process.versions.electron, process.versions.tz, process.versions.icu, MIN_EXPIRY_MS, MAX_EXPIRY_MS].join('|');
  const file = join(folder, 'lair-expiry-zone.json');
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { key?: unknown; table?: unknown };
    if (saved.key === key && typeof saved.table === 'string' && /^\d{8}(?:\d{30})+$/.test(saved.table)) {
      if (zone || zoneTableFits(saved.table)) return saved.table;
      // Verification warmed the date cache, so this process may miss short intervals. Delete the cache without saving a replacement and let the next fresh process rebuild it.
      try { unlinkSync(file); } catch { /* Ignore absence. */ }
      return expiryZoneTable();
    }
  } catch { /* Rebuild if missing or corrupt. */ }
  const table = expiryZoneTable();
  const temporary = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try { mkdirSync(folder, { recursive: true, mode: 0o700 }); writeFileSync(temporary, JSON.stringify({ key, table }), { mode: 0o600, flag: 'wx' }); renameSync(temporary, file); }
  catch { try { unlinkSync(temporary); } catch { /* Ignore absence. */ } }
  return table;
}
const repeat = (pattern: RegExp, at: RegExp) => Number(pattern.source.match(at)?.[1]);

// Receive internal store.ts constants when opening the connection to avoid circular imports.
type LocalRules = Record<'ACTIVITY_KINDS' | 'ACTIVITY_STATUS' | 'CHANGE_KINDS' | 'STEER_STATUS' | 'COMPACTION_STATUS' | 'NATIVE_STATES' | 'CHAT_REF_MISSING' | 'FAILURE_KINDS' | 'RECOVERY_ENDS' | 'RECOVERY_KINDS' | 'RULE_KINDS' | 'ASK_STATES' | 'BUDGET_ORIGINS' | 'DOC_KINDS' | 'ATTEMPT_STATUS' | 'DELEGATION_STATUS' | 'FILE_CHANGE_KINDS' | 'OP_STAGES' | 'OP_RESULTS' | 'TERMINAL', ReadonlySet<string>>
  & Record<'STORED_PATH_MAX' | 'CHANGES_LIMIT' | 'MAX_RESTART_DOCUMENTS' | 'DELIVERY_IDS_MAX' | 'DELIVERY_TEXT_MAX', number>;

export function storeRuleValues(local: LocalRules): string {
  const compact = ['|', [0], { n: [AUTO_COMPACT_MIN_TOKENS, AUTO_COMPACT_MAX_TOKENS] }];
  return JSON.stringify({
    AUTO_COMPACT_TOKENS: compact, T_AUTO_COMPACT: compact, FOLDERS: PROJECT_FOLDER_LIMIT, ATTACHMENTS: ATTACHMENTS_PER_REQUEST,
    STORED_PATH_MAX: local.STORED_PATH_MAX,
    CHANGES_LIMIT: local.CHANGES_LIMIT,
    MAX_RESTART_DOCUMENTS: local.MAX_RESTART_DOCUMENTS,
    DELIVERY_IDS_MAX: local.DELIVERY_IDS_MAX,
    DELIVERY_TEXT_MAX: local.DELIVERY_TEXT_MAX,
    ACTIVITY_KINDS: [...local.ACTIVITY_KINDS],
    ACTIVITY_STATUS: [...local.ACTIVITY_STATUS],
    CHANGE_KINDS: [...local.CHANGE_KINDS],
    STEER_STATUS: [...local.STEER_STATUS],
    COMPACTION_STATUS: [...local.COMPACTION_STATUS],
    NATIVE_STATES: [...local.NATIVE_STATES],
    CHAT_REF_MISSING: [...local.CHAT_REF_MISSING],
    FAILURE_KINDS: [...local.FAILURE_KINDS],
    RECOVERY_ENDS: [...local.RECOVERY_ENDS],
    RECOVERY_KINDS: [...local.RECOVERY_KINDS],
    RULE_KINDS: [...local.RULE_KINDS],
    ASK_STATES: [...local.ASK_STATES],
    BUDGET_ORIGINS: [...local.BUDGET_ORIGINS],
    DOC_KIND_VALUES: [...local.DOC_KINDS],
    ACTIVITY_LIMIT, CROSS_EDIT_LIMIT, ACTIVITY_READ_PATHS_MAX, ATTACHMENTS_PER_REQUEST, EXCLUDED_SCENES_MAX,
    DELEGATION_ACTIVITY_MAX, DELEGATION_ACTIVITY_TARGET_MAX, DELEGATION_ACTIVITY_OUTPUT_MAX,
    WORKER_ACTIVITY_KINDS, WORKER_ACTIVITY_STATES, BUDGET_SIZES, BUDGET_STATES, BUDGET_COUNTERS,
    BUDGET_COUNTS: { o: Object.fromEntries(BUDGET_COUNT_KEYS.map(key => ['!' + key, 'count'])) },
    COMMAND_ALLOW_TOOLS, APP_ACTION_EFFECTS, APP_ACTION_OUTCOMES, BROWSER_GIVE_BACK_AUTOS, BROWSER_ACTION_RISKS,
    BROWSER_APPROVAL_OPS, REMOTE_AI_TITLE_MAX, IMPORT_SUMMARY_CONFIRMED_LIMIT, FAILURE_CAUSES, INSTRUCTION_LANGUAGES,
    T_LANGUAGE_NAME: { map: ANSWER_LANGUAGE_NAMES, t: ['|'] }, ENGINE_LANGUAGES, ENGINE_IDS,
    COMMAND_ALLOW_COMMAND_MAX, COMMAND_ALLOWS_MAX, PATH_MAX, BROWSER_PROFILE_KINDS, BROWSER_FILL_SECTIONS,
    APP_ACTION_RECORDS_PER_TURN, BROWSER_WAIT_LIMIT,
    ACTIVITY_ITEMS: ACTIVITY_DETAIL_LIMITS.items, ACTIVITY_RAW: ACTIVITY_DETAIL_LIMITS.itemRaw,
    FILL_FIELDS: BROWSER_FILL_LIMITS.fields, FILL_PROFILES: BROWSER_FILL_LIMITS.profiles,
    PLAN_ITEMS: LAST_PLAN_LIMITS.items, PLAN_TEXT: LAST_PLAN_LIMITS.text,
    EV_SOURCES: evidence.sources, EV_ITEMS: evidence.items, EV_CITED: evidence.cited, EV_UNKNOWN: evidence.unknown,
    EV_SKIPPED: evidence.skipped, EV_EXCERPT: evidence.excerpt * 2,
    WEB_QUERY: web.query, WEB_ERROR: web.error, WEB_URL: web.url, WEB_TITLE: web.title, WEB_SNIPPET: web.snippet,
    WEB_SEARCHES: web.searches, WEB_SOURCES: web.sources, WEB_CITED: web.cited, WEB_SITES: web.sites, WEB_BYTES: web.bytes,
    // Local lists from importEngine and normalizeWebEvidence in store.ts.
    IMPORT_ENGINES: [...ENGINE_IMPORT_ENGINES],
    WEB_STATUS: ['ok', 'empty', 'failed', 'unknown'],
    WEB_STATES: ['opened', 'listed', 'open-failed', 'open-unknown', 'same-host', 'trimmed', 'unknown'],
    RISK_MAX: BROWSER_ACTION_RISKS.length, PROFILE_MAX: BROWSER_PROFILE_KINDS.length,
    wEngines: ENGINE_IDS, wTimeout: DELEGATION_TIMEOUT_MAX, wRoles: ROLE_IDS, wRemoteTitle: REMOTE_AI_TITLE_MAX,
    wAttempts: WRITE_ATTEMPTS_MAX, wIgnored: WRITE_IGNORED_NEW_MAX, wFiles: WRITE_FILES_MAX, wOps: WRITE_OPS_MAX,
    wBlocked: WRITE_BLOCKED_MAX, wFilesError: WRITE_FILES_ERROR_MAX, wWriteTimeout: WRITE_TIMEOUT_MAX,
    wAttemptStatus: [...local.ATTEMPT_STATUS], wStatus: [...local.DELEGATION_STATUS], wChanges: [...local.FILE_CHANGE_KINDS],
    wStages: [...local.OP_STAGES], wResults: [...local.OP_RESULTS],
    wActivityMax: DELEGATION_ACTIVITY_MAX, wTargetMax: DELEGATION_ACTIVITY_TARGET_MAX,
    wTailMax: DELEGATION_ACTIVITY_OUTPUT_MAX, wFollowup: FOLLOWUP_LIMIT,
    wKinds: WORKER_ACTIVITY_KINDS, wStates: WORKER_ACTIVITY_STATES,
    wTerminalStates: [...local.TERMINAL], wSteerStatus: [...local.STEER_STATUS],
    wExecutionEngines: [...ENGINE_IDS, ...RETIRED_ENGINE_IDS], wFolders: PROJECT_FOLDER_LIMIT, wAttachmentMax: ATTACHMENTS_PER_REQUEST,
    wScopes: BROWSER_ORIGIN_SCOPES, wRisks: BROWSER_ACTION_RISKS, wBrowserOps: BROWSER_APPROVAL_OPS,
    wProfiles: BROWSER_PROFILE_KINDS, wSections: BROWSER_FILL_SECTIONS,
    wFillFields: BROWSER_FILL_LIMITS.fields, wFillProfiles: BROWSER_FILL_LIMITS.profiles,
    wText: ELICITATION_TEXT, wRiskCount: BROWSER_ACTION_RISKS.length, wProfileCount: BROWSER_PROFILE_KINDS.length,
    wFields: ELICITATION_FIELDS, wOptions: ELICITATION_OPTIONS,
    // For normalizeTurnMemory and normalizeMemoryCandidates in common-memory-store.ts, append values to the function name because the hook cannot see values.
    mIdMax: repeat(ID_TEXT, /,(\d+)\}/), mVersionLength: repeat(VERSION, /\{(\d+)\}/), mScopes: SCOPES,
    mKeys: Array.from({ length: 99 }, (_, i) => 'm' + (i + 1)),
    mStates: ['sent', 'withdrawn', 'off'], mReasons: ['temporary', 'session-off', 'empty'],
    mTextCheck: { o: {}, fn: 'm-text-' + COMMON_MEMORY_LIMITS.item },
    mExpiryCheck: { o: {}, fn: 'm-expiry-' + cachedZoneTable() },
    ...settingsRuleValues(),
  });
}
