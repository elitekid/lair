// Validate seven project group and saved filter requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import { WireError, wire } from '../../shared/i18n/wire';
import { PROJECT_FILTER_ACTIVITIES, PROJECT_FILTER_STATES, PROJECT_GROUP_NAME_MAX, PROJECT_GROUP_NONE, type ProjectFilterRule } from '../../shared/requests/project-groups';
import { CONTROL_CHARS, fits, idSchema, type InputReaders } from './common';

type ProjectGroupsInputKind = 'create-project-group' | 'update-project-group' | 'delete-project-group' | 'set-project-group'
  | 'create-project-filter' | 'update-project-filter' | 'delete-project-filter';

const createGroupSchema = v.object({ name: v.string(), projectId: v.optional(idSchema) });
const updateGroupSchema = v.object({ groupId: idSchema, name: v.optional(v.string()), move: v.optional(v.union([v.literal(-1), v.literal(1)])) });
const deleteGroupSchema = v.object({ groupId: idSchema });
// Require groupId. Null means no group.
const setGroupSchema = v.object({ projectId: idSchema, groupId: v.nullable(idSchema) });
const ruleSchema = v.object({
  states: v.optional(v.array(v.picklist(PROJECT_FILTER_STATES))),
  activity: v.optional(v.picklist(PROJECT_FILTER_ACTIVITIES)),
  groupIds: v.optional(v.array(v.union([v.literal(PROJECT_GROUP_NONE), idSchema]))),
});
const createFilterSchema = v.object({ name: v.string(), rule: ruleSchema });
const updateFilterSchema = v.object({ filterId: idSchema, name: v.optional(v.string()), rule: v.optional(ruleSchema) });
const deleteFilterSchema = v.object({ filterId: idSchema });

/** Return trimmed group or filter names after checking for controls and a length of 1–PROJECT_GROUP_NAME_MAX characters. */
function groupName(value: string): string {
  const name = value.trim();
  if (CONTROL_CHARS.test(value) || name.length < 1 || name.length > PROJECT_GROUP_NAME_MAX) {
    throw new WireError(wire('wireWork.request.projectGroupName', { max: PROJECT_GROUP_NAME_MAX }), `이름은 앞뒤 공백을 제외한 1~${PROJECT_GROUP_NAME_MAX}자로 입력해 줘. 줄바꿈이나 제어 문자는 사용할 수 없어.`);
  }
  return name;
}

/** Deduplicate valid conditions and omit empty arrays. The handler checks whether any conditions remain. */
function readRule(rule: ProjectFilterRule): ProjectFilterRule {
  const states = [...new Set(rule.states ?? [])];
  const groupIds = [...new Set(rule.groupIds ?? [])];
  return { ...(states.length ? { states } : {}), ...(rule.activity ? { activity: rule.activity } : {}), ...(groupIds.length ? { groupIds } : {}) };
}

export const PROJECT_GROUPS_INPUTS = {
  'create-project-group': r => {
    if (!fits(createGroupSchema, r)) return undefined;
    return { kind: 'create-project-group', name: groupName(r.name as string), ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}) };
  },
  'update-project-group': r => {
    if (!fits(updateGroupSchema, r)) return undefined;
    if (r.name === undefined && r.move === undefined) throw new WireError(wire('wireWork.request.projectGroupChange'), '그룹의 이름을 바꾸거나 순서를 옮겨 줘(name, move 중 하나 이상).');
    return { kind: 'update-project-group', groupId: r.groupId as string, ...(r.name !== undefined ? { name: groupName(r.name as string) } : {}),
      ...(r.move !== undefined ? { move: r.move as -1 | 1 } : {}) };
  },
  'delete-project-group': r => {
    if (!fits(deleteGroupSchema, r)) return undefined;
    return { kind: 'delete-project-group', groupId: r.groupId as string };
  },
  'set-project-group': r => {
    if (!fits(setGroupSchema, r) || !('groupId' in r)) return undefined;
    return { kind: 'set-project-group', projectId: r.projectId as string, groupId: r.groupId as string | null };
  },
  'create-project-filter': r => {
    if (!fits(createFilterSchema, r)) return undefined;
    return { kind: 'create-project-filter', name: groupName(r.name as string), rule: readRule(r.rule as ProjectFilterRule) };
  },
  'update-project-filter': r => {
    if (!fits(updateFilterSchema, r)) return undefined;
    if (r.name === undefined && r.rule === undefined) throw new WireError(wire('wireWork.request.projectFilterChange'), '필터의 이름이나 조건을 바꿔 줘(name, rule 중 하나 이상).');
    return { kind: 'update-project-filter', filterId: r.filterId as string, ...(r.name !== undefined ? { name: groupName(r.name as string) } : {}),
      ...(r.rule !== undefined ? { rule: readRule(r.rule as ProjectFilterRule) } : {}) };
  },
  'delete-project-filter': r => {
    if (!fits(deleteFilterSchema, r)) return undefined;
    return { kind: 'delete-project-filter', filterId: r.filterId as string };
  },
} satisfies InputReaders<ProjectGroupsInputKind>;
