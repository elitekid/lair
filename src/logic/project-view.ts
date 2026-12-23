// Pure project aggregation and filtering functions shared by the UI and mobile remote handlers.
import type { Project, SessionSummary } from '../shared/contracts';
import type { AttentionItem } from '../shared/attention';
import { PROJECT_GROUP_NONE, type ProjectFilterRule } from '../shared/requests/project-groups';

// ---- Project totals ----

/** Per-project totals. lastActive is the latest chat updatedAt in ms, or the project's createdAt if empty. */
export interface ProjectStat { count: number; attention: number; running: number; unread: number; failed: number; lastActive: number }
const BUSY_STATUS = new Set(['running', 'waiting-approval', 'stopping']);

/**
 * Map project IDs to totals in one pass over chats.
 * Include empty projects and use '' for unassigned chats in the chat workspace.
 * As in newsByWorkspace, exclude temporary chats from busy, attention and unread counts. Result notices do not require attention and delegation alone does not count as busy.
 * homeOf returns the chat's project ID or '' if unassigned.
 */
export function computeProjectStats(sessions: SessionSummary[], projects: Project[], attention: AttentionItem[], homeOf: (summary: SessionSummary) => string): Map<string, ProjectStat> {
  const map = new Map<string, ProjectStat>();
  const entry = (id: string): ProjectStat => {
    let found = map.get(id);
    if (!found) { found = { count: 0, attention: 0, running: 0, unread: 0, failed: 0, lastActive: 0 }; map.set(id, found); }
    return found;
  };
  const home = new Map<string, string>();
  for (const summary of sessions) {
    if (summary.temporary) continue;
    const id = homeOf(summary);
    home.set(summary.id, id);
    const stat = entry(id);
    stat.count += 1;
    if (BUSY_STATUS.has(summary.status) || summary.compacting || summary.terminal?.state === 'working') stat.running += 1;
    if (summary.unread) stat.unread += 1;
    if (summary.status === 'failed') stat.failed += 1;
    const at = Date.parse(summary.updatedAt);
    if (at > stat.lastActive) stat.lastActive = at;
  }
  for (const item of attention) {
    const id = item.kind !== 'result' ? home.get(item.sessionId) : undefined;
    if (id !== undefined) entry(id).attention += 1;
  }
  for (const project of projects) {
    const stat = entry(project.id);
    if (!stat.count) stat.lastActive = Date.parse(project.createdAt) || 0;
  }
  return map;
}

// ---- Filter matching ----

/** Return the project's group ID or PROJECT_GROUP_NONE if absent from the current groupIds. */
export function groupOfProject(project: Project, groupIds: ReadonlySet<string>): string {
  return project.groupId && groupIds.has(project.groupId) ? project.groupId : PROJECT_GROUP_NONE;
}

/** Compute cutoffs once per render. Today starts at local midnight. The 7- and 30-day windows span N × 24 hours back from now. */
export interface ViewClock { now: number; dayStart: number }
const DAY_MS = 86_400_000;
export function viewClock(): ViewClock {
  const date = new Date();
  const now = date.getTime();
  date.setHours(0, 0, 0, 0);
  return { now, dayStart: date.getTime() };
}

/** Does the rule have no conditions and show everything? */
export function ruleIsEmpty(rule: ProjectFilterRule): boolean {
  return !rule.states?.length && !rule.activity && !rule.groupIds?.length;
}

/** Remove obsolete group IDs but keep 'none'. Empty fields impose no conditions. */
export function effectiveRule(rule: ProjectFilterRule, groupIds: ReadonlySet<string>): ProjectFilterRule {
  const kept = rule.groupIds?.filter(id => id === PROJECT_GROUP_NONE || groupIds.has(id));
  return { ...(rule.states?.length ? { states: rule.states } : {}), ...(rule.activity ? { activity: rule.activity } : {}), ...(kept?.length ? { groupIds: kept } : {}) };
}

/** Pure rule evaluation using current groupIds, OR within fields and AND across fields. */
export function projectMatches(rule: ProjectFilterRule, project: Project, stat: ProjectStat | undefined, clock: ViewClock, groupIds: ReadonlySet<string>): boolean {
  if (rule.states?.length) {
    if (!stat) return false;
    const hit = rule.states.some(state => (state === 'attention' ? stat.attention : state === 'running' ? stat.running : state === 'unread' ? stat.unread : stat.failed) > 0);
    if (!hit) return false;
  }
  if (rule.activity) {
    const since = rule.activity === 'today' ? clock.dayStart : clock.now - (rule.activity === '7d' ? 7 : 30) * DAY_MS;
    if ((stat?.lastActive ?? 0) < since) return false;
  }
  if (rule.groupIds?.length && !rule.groupIds.includes(groupOfProject(project, groupIds))) return false;
  return true;
}
