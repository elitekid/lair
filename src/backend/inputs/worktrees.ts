// Validate nine worktree, branch and copy requests. Schemas check shape (fits). Readers build results.
import * as v from 'valibot';
import { PATH_MAX, filePathSchema, fits, idSchema, noNulTextSchema, sha256Schema, type InputReaders } from './common';

type WorktreesInputKind = 'worktree-status' | 'worktree-prep-view' | 'worktree-prep' | 'worktree-merge-view' | 'worktree-merge' | 'copy-view'
  | 'copy-change' | 'branch-view' | 'branch-change';

/** Folder path string (1 to PATH_MAX characters, no NUL). */
const prepPathSchema = noNulTextSchema(PATH_MAX);
const worktreeSchema = v.object({ worktreeId: idSchema });
const branchNameSchema = v.pipe(v.string(), v.maxLength(300));

// Worktree preparation requests
const prepSourceViewSchema = v.object({ action: v.picklist(['settings', 'preview']), sourceRoot: prepPathSchema });
const prepOutputViewSchema = v.object({ action: v.literal('output'), worktreeId: idSchema });
const prepEnvViewSchema = v.object({ action: v.literal('env'), cwd: prepPathSchema });

const prepSaveCommandSchema = v.object({
  action: v.literal('save-command'),
  sourceRoot: prepPathSchema,
  command: noNulTextSchema(10_000, true),
});
const prepApproveSchema = v.object({ action: v.literal('approve'), sourceRoot: prepPathSchema, hash: sha256Schema });
const prepRerunSchema = v.object({ action: v.picklist(['rerun', 'skip']), worktreeId: idSchema });

const copyViewSchema = v.object({ action: v.picklist(['apply', 'clean']), worktreeId: idSchema });
const copyApplySchema = v.object({ action: v.literal('apply'), expect: sha256Schema });
const copyCleanSchema = v.object({ action: v.literal('clean'), discard: v.boolean() });

const mergeViewSchema = v.object({ action: v.picklist(['merge', 'clean']), worktreeId: idSchema });
const mergeRunSchema = v.object({
  action: v.literal('merge'),
  method: v.picklist(['squash', 'merge']),
  message: noNulTextSchema(4000, true),
  expectHead: v.pipe(v.string(), v.regex(/^[\da-f]{40,64}$/i)),
});
const mergeSyncSchema = v.object({ action: v.picklist(['sync-base', 'recheck']) });
const mergeCleanSchema = v.object({ action: v.literal('clean'), discard: v.boolean(), deleteBranch: v.boolean() });

// Branch requests
const branchListSchema = v.object({ action: v.literal('list'), folder: prepPathSchema });
const branchBaseFilesSchema = v.object({ action: v.literal('base-files'), worktreeId: idSchema });
const branchBaseFileSchema = v.object({ action: v.literal('base-file'), worktreeId: idSchema, path: filePathSchema });
const branchCompareFilesSchema = v.object({ action: v.literal('compare-files'), sessionId: idSchema, turnId: v.optional(idSchema) });
const branchCompareFileSchema = v.object({ action: v.literal('compare-file'), sessionId: idSchema, after: idSchema, path: filePathSchema });
const branchDelegationFilesSchema = v.object({ action: v.literal('delegation-files'), sessionId: idSchema, delegationId: idSchema, attemptId: idSchema });
const branchDelegationFileSchema = v.object({
  action: v.literal('delegation-file'),
  sessionId: idSchema,
  delegationId: idSchema,
  attemptId: idSchema,
  path: filePathSchema,
});

const branchChangeSchema = v.object({ folder: prepPathSchema, name: branchNameSchema });
const branchSwitchSchema = v.object({ action: v.picklist(['create', 'switch']) });
const branchRenameSchema = v.object({ action: v.literal('rename'), from: v.optional(branchNameSchema) });

export const WORKTREES_INPUTS = {
  'worktree-status': r => {
    if (!fits(worktreeSchema, r)) return undefined;
    return { kind: 'worktree-status', worktreeId: r.worktreeId as string };
  },
  'worktree-prep-view': r => {
    if (fits(prepSourceViewSchema, r)) return { kind: 'worktree-prep-view', action: r.action as 'settings' | 'preview', sourceRoot: r.sourceRoot as string };
    if (fits(prepOutputViewSchema, r)) return { kind: 'worktree-prep-view', action: 'output', worktreeId: r.worktreeId as string };
    if (fits(prepEnvViewSchema, r)) return { kind: 'worktree-prep-view', action: 'env', cwd: r.cwd as string };
    return undefined;
  },
  'worktree-prep': r => {
    if (fits(prepSaveCommandSchema, r)) return { kind: 'worktree-prep', action: 'save-command', sourceRoot: r.sourceRoot as string, command: r.command as string };
    if (fits(prepApproveSchema, r)) return { kind: 'worktree-prep', action: 'approve', sourceRoot: r.sourceRoot as string, hash: r.hash as string };
    if (fits(prepRerunSchema, r)) return { kind: 'worktree-prep', action: r.action as 'rerun' | 'skip', worktreeId: r.worktreeId as string };
    return undefined;
  },
  'worktree-merge-view': r => {
    if (!fits(mergeViewSchema, r)) return undefined;
    return { kind: 'worktree-merge-view', action: r.action as 'merge' | 'clean', worktreeId: r.worktreeId as string };
  },
  'worktree-merge': r => {
    if (!fits(worktreeSchema, r)) return undefined;
    const worktreeId = r.worktreeId as string;
    // drivePlan in app-actions.ts adds this one-time marker only to this step to check the merge lock exemption. The AI list omits fields outside the contract.
    const stepToken = typeof r.planStepToken === 'string' && /^[\da-f-]{36}$/i.test(r.planStepToken) ? { planStepToken: r.planStepToken } : {};
    if (fits(mergeRunSchema, r)) {
      return { kind: 'worktree-merge', action: 'merge', worktreeId, method: r.method as 'squash' | 'merge', message: r.message as string, expectHead: r.expectHead as string, ...stepToken };
    }
    if (fits(mergeSyncSchema, r)) return { kind: 'worktree-merge', action: r.action as 'sync-base' | 'recheck', worktreeId, ...stepToken };
    if (fits(mergeCleanSchema, r)) return { kind: 'worktree-merge', action: 'clean', worktreeId, discard: r.discard as boolean, deleteBranch: r.deleteBranch as boolean, ...stepToken };
    return undefined;
  },
  'copy-view': r => {
    if (!fits(copyViewSchema, r)) return undefined;
    return { kind: 'copy-view', action: r.action as 'apply' | 'clean', worktreeId: r.worktreeId as string };
  },
  'copy-change': r => {
    if (!fits(worktreeSchema, r)) return undefined;
    const worktreeId = r.worktreeId as string;
    if (fits(copyApplySchema, r)) return { kind: 'copy-change', action: 'apply', worktreeId, expect: r.expect as string };
    if (fits(copyCleanSchema, r)) return { kind: 'copy-change', action: 'clean', worktreeId, discard: r.discard as boolean };
    return undefined;
  },
  'branch-view': r => {
    if (fits(branchListSchema, r)) return { kind: 'branch-view', action: 'list', folder: r.folder as string };
    if (fits(branchBaseFilesSchema, r)) return { kind: 'branch-view', action: 'base-files', worktreeId: r.worktreeId as string };
    if (fits(branchBaseFileSchema, r)) return { kind: 'branch-view', action: 'base-file', worktreeId: r.worktreeId as string, path: r.path as string };
    if (fits(branchCompareFilesSchema, r)) {
      return { kind: 'branch-view', action: 'compare-files', sessionId: r.sessionId as string, ...(r.turnId !== undefined ? { turnId: r.turnId as string } : {}) };
    }
    if (fits(branchCompareFileSchema, r)) {
      return { kind: 'branch-view', action: 'compare-file', sessionId: r.sessionId as string, path: r.path as string, after: r.after as string };
    }
    if (fits(branchDelegationFilesSchema, r)) {
      return { kind: 'branch-view', action: 'delegation-files', sessionId: r.sessionId as string, delegationId: r.delegationId as string, attemptId: r.attemptId as string };
    }
    if (fits(branchDelegationFileSchema, r)) {
      return { kind: 'branch-view', action: 'delegation-file', sessionId: r.sessionId as string, delegationId: r.delegationId as string, attemptId: r.attemptId as string, path: r.path as string };
    }
    return undefined;
  },
  'branch-change': r => {
    if (!fits(branchChangeSchema, r)) return undefined;
    if (fits(branchSwitchSchema, r)) return { kind: 'branch-change', action: r.action as 'create' | 'switch', folder: r.folder as string, name: r.name as string };
    if (fits(branchRenameSchema, r)) {
      return { kind: 'branch-change', action: 'rename', folder: r.folder as string, name: r.name as string, ...(r.from !== undefined ? { from: r.from as string } : {}) };
    }
    return undefined;
  },
} satisfies InputReaders<WorktreesInputKind>;
