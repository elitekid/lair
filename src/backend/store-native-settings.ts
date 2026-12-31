import { isAbsolute } from 'node:path';
import type { SessionDb } from './store-native';
import type { AppSettings, KeptFiles, FirstRunRecord, WorkspaceSetting } from './store-types';
import type { Schedule, LocalProviderSetting, McpCallRecord, SkillTranslations } from '../shared/contracts';
import type { BrowserActionRisk } from '../shared/browser-origins';
import type { BudgetLimits } from '../shared/request-budget';
import type { RolePolicy } from '../shared/role-policy';
import { logLine } from './app-log';
export { MAX_FOLDER_ROOT_HISTORY, SKILL_TRANSLATION_LIMIT, SKILL_TRANSLATION_TEXT_MAX } from './store-settings-rules';
import { calls } from './store-native-settings-calls';
export { calls, TemporaryWriteError } from './store-native-settings-calls';

export function readKept(db: SessionDb): Map<string, KeptFiles> {
  const rows = calls.readKept<Array<{ sessionId: string; kept: KeptFiles }>>(db, {});
  return new Map(rows.map(({ sessionId, kept }) => [sessionId, kept] as const));
}

export interface TemporaryState {
  temporaryIds: ReadonlySet<string>;
  endedTemporaryIds: ReadonlySet<string>;
}
function temporary(state: TemporaryState): string[] {
  return [...state.temporaryIds, ...state.endedTemporaryIds];
}

export function updateKept(db: SessionDb, changes: Array<{ sessionId: string; kept: KeptFiles | null }>, state: TemporaryState): void {
  calls.updateKept(db, { changes, temporary: temporary(state) });
}

export function readBrowserOrigins(db: SessionDb, projectKey: string): string[] {
  return calls.readBrowserOrigins(db, { projectKey });
}

export function readBrowserActionGrants(db: SessionDb, projectKey: string): Array<{ origin: string; risk: BrowserActionRisk }> {
  return calls.readBrowserActionGrants(db, { projectKey });
}

export function addBrowserOrigin(db: SessionDb, projectKey: string, origin: string): void {
  calls.addBrowserOrigin(db, { projectKey, origin, now: new Date().toISOString() });
}

export function removeBrowserOrigin(db: SessionDb, projectKey: string, origin: string): void {
  calls.removeBrowserOrigin(db, { projectKey, origin });
}

export function addBrowserActionGrant(db: SessionDb, projectKey: string, origin: string, risk: BrowserActionRisk): void {
  calls.addBrowserActionGrant(db, { projectKey, origin, risk, now: new Date().toISOString() });
}

export function removeBrowserActionGrant(db: SessionDb, projectKey: string, origin: string, risk: BrowserActionRisk): void {
  calls.removeBrowserActionGrant(db, { projectKey, origin, risk });
}

export function readRemovedImports(db: SessionDb): Set<string> {
  return new Set(calls.readRemovedImports<string[]>(db, {}));
}

export function addMcpCall(db: SessionDb, call: Omit<McpCallRecord, 'seq' | 'at' | 'sessionTitle'> & { at?: string }, state: TemporaryState): void {
  try {
    calls.addMcpCall(db, { ...call, now: new Date().toISOString(), temporary: temporary(state) });
  } catch (error) { logLine('backend', `MCP 호출 기록을 저장하지 못했어: ${error instanceof Error ? calls.normalize<{ message: string }>('sLog', { message: error.message }).message : 'unknown'}`); }
}

export function mcpCalls(db: SessionDb, serverId: string, limit: number): McpCallRecord[] {
  return calls.mcpCalls(db, { serverId, limit });
}

export function mcpCallExists(db: SessionDb, serverId: string): boolean {
  return calls.mcpCallExists(db, { serverId });
}

export function removeMcpCalls(db: SessionDb, serverId: string): void {
  try { calls.removeMcpCalls(db, { serverId }); }
  catch (error) { logLine('backend', `MCP 호출 기록을 지우지 못했어: ${error instanceof Error ? calls.normalize<{ message: string }>('sLog', { message: error.message }).message : 'unknown'}`); }
}

/** A Windows folder restored on macOS or Linux cannot be the workspace here, so it reads as not chosen yet. */
export function readWorkspace(db: SessionDb): WorkspaceSetting | null {
  const saved = calls.readWorkspace<WorkspaceSetting | null>(db, {});
  return saved && isAbsolute(saved.path) ? saved : null;
}

export function saveWorkspace(db: SessionDb, value: WorkspaceSetting): void {
  calls.saveWorkspace(db, value);
}

export function readSchedules(db: SessionDb): Schedule[] {
  const { schedules, logs } = calls.readSchedules<{ schedules: Schedule[]; logs: string[] }>(db, { now: new Date().toISOString() });
  for (const message of logs) logLine('backend', message);
  return schedules;
}

export function saveSchedule(db: SessionDb, schedule: Schedule): void {
  calls.saveSchedule(db, schedule);
}

export function removeSchedule(db: SessionDb, id: string): void {
  calls.removeSchedule(db, { id });
}

export function readScheduleClock(db: SessionDb): string | undefined {
  return calls.readScheduleClock<string | null>(db, {}) ?? undefined;
}

export function saveScheduleClock(db: SessionDb, lastTickAt: string): void {
  calls.saveScheduleClock(db, { lastTickAt });
}

export function readFirstRun(db: SessionDb): FirstRunRecord | null {
  return calls.readFirstRun(db, {});
}

export function saveFirstRun(db: SessionDb, value: FirstRunRecord, state: TemporaryState): void {
  calls.saveFirstRun(db, { value, temporary: temporary(state) });
}

export function saveSettings(db: SessionDb, value: AppSettings): void {
  calls.saveSettings(db, value);
}

export function writeSettings(db: SessionDb, value: AppSettings): void {
  calls.writeSettings(db, value);
}

export function saveLocalProviders(db: SessionDb, value: LocalProviderSetting[] | null): AppSettings {
  return calls.saveLocalProviders(db, value);
}

export function readSettings(db: SessionDb): AppSettings {
  return calls.readSettings(db, {});
}

export type RolePolicyReadState = 'ok' | 'retired' | 'unknown' | 'invalid';
export interface RolePolicyRead { policy?: RolePolicy; state: RolePolicyReadState }

export function readRolePolicyWithState(value: unknown): RolePolicyRead {
  return calls.normalize('sPolicyRead', { policy: value });
}

export function readRolePolicy(value: unknown, strict = false): RolePolicy | undefined {
  return calls.normalize<RolePolicyRead>('sPolicyRead', { policy: value, strict }).policy;
}

export function approvalConsentOf(value: unknown): { at: string; by: string } | undefined {
  return calls.normalize('sConsent', value);
}

export function readRequestBudget(value: unknown): BudgetLimits | undefined {
  return calls.normalize('sBudget', value);
}

export function readRecoverySetting(value: unknown): { recovery?: NonNullable<AppSettings['recovery']> } {
  return calls.normalize('sRecoveryRead', { recovery: value });
}

export function readSkillTranslations(value: unknown): SkillTranslations | undefined {
  return calls.normalize('sTranslations', value);
}
