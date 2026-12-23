// Project group and saved filter types and limits. The backend validates input.

/** Maximum trimmed group or filter name length in characters. */
export const PROJECT_GROUP_NAME_MAX = 40;
/** Maximum project groups. */
export const PROJECT_GROUP_MAX = 64;
/** Maximum saved filters. */
export const PROJECT_FILTER_MAX = 32;

/** Single-level named project group in sidebar array order. */
export interface ProjectGroup { id: string; name: string }

/** Allowed project state filters in display order. */
export const PROJECT_FILTER_STATES = ['attention', 'running', 'unread', 'failed'] as const;
/** attention means pending approval or questions, running active work, unread unseen replies and failed a conversation whose latest request failed. */
export type ProjectFilterState = typeof PROJECT_FILTER_STATES[number];
/** Allowed activity ranges in display order. */
export const PROJECT_FILTER_ACTIVITIES = ['today', '7d', '30d'] as const;
/** today starts at host midnight. 7d and 30d cover N × 24 hours back from now. Use the latest conversation updatedAt or project createdAt with no conversations. */
export type ProjectFilterActivity = typeof PROJECT_FILTER_ACTIVITIES[number];
/** groupIds value for ungrouped projects. */
export const PROJECT_GROUP_NONE = 'none';

/** OR within fields and AND across fields. Empty fields impose no condition. */
export interface ProjectFilterRule {
  states?: ProjectFilterState[];
  activity?: ProjectFilterActivity;
  /** Group ID or PROJECT_GROUP_NONE. */
  groupIds?: string[];
}

/** Named saved filter in view menu array order. */
export interface ProjectFilter { id: string; name: string; rule: ProjectFilterRule }

/** UI fields inherited by Snapshot in contracts.ts. */
export interface ProjectGroupFields {
  /** App-wide project groups in display order. */
  projectGroups: ProjectGroup[];
  /** App-wide saved project filters. */
  projectFilters: ProjectFilter[];
}

/**
 * Create up to 64 groups with trimmed names of 1–40 characters, unique ignoring case. If supplied, move projectId into the new group immediately. Return Snapshot.
 */
export type CreateProjectGroupRequest = { kind: 'create-project-group'; name: string; projectId?: string };

/**
 * Supply name, move or both to rename a group or shift one position (-1 up, 1 down). Stop at list boundaries. Return Snapshot.
 */
export type UpdateProjectGroupRequest = { kind: 'update-project-group'; groupId: string; name?: string; move?: -1 | 1 };

/**
 * Delete the group and retain its projects as ungrouped. Return Snapshot.
 */
export type DeleteProjectGroupRequest = { kind: 'delete-project-group'; groupId: string };

/**
 * Move one project to an existing groupId or pass null to ungroup. Allow only one group per project and reject unknown IDs. Return Snapshot.
 */
export type SetProjectGroupRequest = { kind: 'set-project-group'; projectId: string; groupId: string | null };

/**
 * Save up to 32 filters with unique names of 1–40 characters. Require at least one condition. rule.states accepts attention, running, unread and failed, rule.activity one of today, 7d or 30d, and rule.groupIds multiple IDs or 'none' for ungrouped. Combine with OR within fields and AND across fields. Return Snapshot.
 */
export type CreateProjectFilterRequest = { kind: 'create-project-filter'; name: string; rule: ProjectFilterRule };

/**
 * Update name, rule or both using create-project-filter constraints. Replace the entire rule when supplied. Return Snapshot.
 */
export type UpdateProjectFilterRequest = { kind: 'update-project-filter'; filterId: string; name?: string; rule?: ProjectFilterRule };

/**
 * Delete a saved filter while preserving projects and groups. Return Snapshot.
 */
export type DeleteProjectFilterRequest = { kind: 'delete-project-filter'; filterId: string };

/** Combine all seven group and filter requests into one AppRequest member. */
export type ProjectGroupRequest =
  | CreateProjectGroupRequest
  | UpdateProjectGroupRequest
  | DeleteProjectGroupRequest
  | SetProjectGroupRequest
  | CreateProjectFilterRequest
  | UpdateProjectFilterRequest
  | DeleteProjectFilterRequest;
