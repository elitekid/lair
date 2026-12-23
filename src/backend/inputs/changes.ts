// Validate change view requests independently of services, runtime and storage classes.
// Schemas check shape via fits and readers build results. All rejections share one message.
import * as v from 'valibot';
import type { ChangesAction, FileVersionAction, GithubAction } from '../../shared/contracts';
import { WireError, wire } from '../../shared/i18n/wire';
import { fits, idSchema, noNulTextSchema, plainObjectSchema } from './common';

const reject = () => new WireError(wire('wireWork.request.changesInvalid'), '변경 보기 요청을 확인할 수 없어.');

type ChangesRequest = ChangesAction | GithubAction | FileVersionAction;
/** Reader for one kind. undefined means rejection. */
type ChangesReader = (r: Record<string, unknown>) => ChangesRequest | undefined;

// Nonempty text without NUL. Limit paths and folders to 4096 characters and names other than conversation and request IDs to 128 or 255.
const pathSchema = noNulTextSchema(4096);
const text128Schema = noNulTextSchema(128);
const text255Schema = noNulTextSchema(255);
const host253Schema = noNulTextSchema(253);
const user100Schema = noNulTextSchema(100);
/** Search query up to 2000 characters without NUL. May be empty. */
const searchSchema = noNulTextSchema(2000, true);
/** Setting value up to 4096 characters without NUL. May be empty. */
const settingsTextSchema = noNulTextSchema(4096, true);
/** Nonempty text without newlines or NUL. */
const plainTextSchema = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max), v.check(value => !/[\0\r\n]/.test(value)));
const plain255Schema = plainTextSchema(255);
const plain4096Schema = plainTextSchema(4096);

/** Lowercase 64-character hash or empty version for deleted or nontext files. */
const versionOrEmptySchema = v.pipe(v.string(), v.regex(/^(?:[a-f\d]{64})?$/));
/** Commit ID of 40 or 64 hexadecimal characters. */
const oidSchema = v.pipe(v.string(), v.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
/** Issue or PR number. */
const countSchema = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(2_147_483_647));
const digitsSchema = v.pipe(v.string(), v.regex(/^\d{1,20}$/));
const skipSchema = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10_000_000));
// Check Array.isArray, length and entries in order. every skips holes.
const tipsSchema = v.custom<string[]>(value => Array.isArray(value) && value.length >= 1 && value.length <= 2000 && value.every(item => fits(oidSchema, item)));
const ignoredPathsSchema = v.custom<string[]>(value => Array.isArray(value) && value.length <= 200 && value.every(item => fits(pathSchema, item)));
const pushUrlsSchema = v.custom<string[]>(value => Array.isArray(value) && value.length <= 32 && value.every(item => fits(plain4096Schema, item)));

// Common base for requests with folders. Invalid folders always receive the same rejection.
const folderRequestSchema = v.object({ folder: pathSchema });
const folderPathSchema = v.object({ folder: pathSchema, path: pathSchema });

const saveBrowserRecordSchema = v.object({ sessionId: idSchema, turnId: idSchema });
const generatedImageSchema = v.object({ sessionId: idSchema, turnId: idSchema, path: pathSchema });
const generatedAttachTargetSchema = v.object({ targetSessionId: idSchema });
const attachmentAttachSchema = v.object({ sessionId: idSchema, attachmentId: idSchema, targetSessionId: idSchema });
const readGitSettingsSchema = v.object({
  folder: v.optional(pathSchema),
  refresh: v.optional(v.boolean()),
  part: v.optional(v.picklist(['local', 'services'])),
});
const gitSettingsAuthorSchema = v.object({
  folder: v.optional(pathSchema),
  scope: v.picklist(['global', 'local']),
  name: v.optional(settingsTextSchema),
  email: v.optional(settingsTextSchema),
  clear: v.optional(v.boolean()),
});
const gitSettingsGhSchema = v.object({ op: v.picklist(['switch', 'logout']), host: host253Schema, user: user100Schema });
const gitSettingsCheckSchema = v.object({ host: host253Schema });
const gitSettingsInstallSchema = v.object({ tool: v.picklist(['git', 'gh']) });
const gitSettingsGhLinkSchema = v.object({ host: host253Schema, undo: v.optional(v.boolean()) });

const listHistorySchema = v.object({
  folder: pathSchema,
  oid: v.optional(oidSchema),
  skip: skipSchema,
  scope: v.optional(v.picklist(['head', 'related', 'all'])),
  tips: v.optional(tipsSchema),
  base: v.optional(text255Schema),
  probe: v.optional(v.boolean()),
});
const readCommitSchema = v.object({ folder: pathSchema, oid: oidSchema, parent: v.optional(oidSchema) });
const readCommitFileSchema = v.object({ folder: pathSchema, oid: oidSchema, parent: v.optional(oidSchema), path: pathSchema, oldPath: v.optional(pathSchema) });
const readGithubSchema = v.object({ folder: pathSchema, refresh: v.optional(v.boolean()), seen: v.optional(v.boolean()) });
const readPrDraftSchema = v.object({ folder: pathSchema, base: v.optional(text255Schema), sessionId: v.optional(text128Schema) });
const readIssuesSchema = v.object({ folder: pathSchema, search: v.optional(searchSchema) });
const issueNumberSchema = v.object({ folder: pathSchema, number: countSchema });
const linkIssueSchema = v.object({ folder: pathSchema, sessionId: text128Schema, number: countSchema });
const readCheckLogSchema = v.object({ folder: pathSchema, number: countSchema, runId: digitsSchema, jobId: digitsSchema });
// Accept the head shown in the creation dialog (repository, branch and 40- or 64-digit hex OID). Accept arrays as objects like v.object.
const expectNameSchema = plainTextSchema(512);
const prExpectSchema = v.object({
  headRepo: expectNameSchema,
  headBranch: expectNameSchema,
  headOid: v.pipe(v.string(), v.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)),
});
const prCreateSchema = v.object({
  folder: pathSchema,
  base: text255Schema,
  title: v.pipe(v.string(), v.maxLength(4096)),
  body: v.pipe(v.string(), v.maxLength(65536)),
  draft: v.boolean(),
  sessionId: v.optional(text128Schema),
  expect: prExpectSchema,
});
const readFileVersionSchema = v.object({ folder: pathSchema, path: pathSchema, id: text128Schema, base: v.optional(text128Schema) });
const versionAttachSchema = v.object({ folder: pathSchema, path: pathSchema, id: text128Schema, sessionId: idSchema });
const pushTargetSchema = v.object({
  remote: v.pipe(plain255Schema, v.check(value => !value.startsWith('-'))),
  branch: plain255Schema,
  oid: oidSchema,
  urls: pushUrlsSchema,
});
const pullSchema = v.object({ folder: pathSchema, expect: v.object({ head: oidSchema, upstream: oidSchema }) });
const checkIgnoredSchema = v.object({ folder: pathSchema, paths: ignoredPathsSchema });
const commitSchema = v.object({
  folder: pathSchema,
  message: v.pipe(v.string(), v.check(value => value.trim().length > 0), v.maxLength(20000), v.check(value => !value.includes('\0'))),
});
// For toolbar read-remote light mode, empty fetchUrls, pushUrls and push.urls and omit lastFetch. Preserve other fields (readRemote in git-changes.ts).
// Set versionsOnly for indexVersion and fileVersion alone. Omit diff content and kind (read in git-changes.ts).
const readSchema = v.object({ folder: pathSchema, path: pathSchema, group: v.picklist(['unstaged', 'staged']), versionsOnly: v.optional(v.boolean()) });
const stageFileSchema = v.object({ folder: pathSchema, path: pathSchema, version: v.optional(versionOrEmptySchema) });
const writeSchema = v.object({
  folder: pathSchema,
  path: pathSchema,
  text: v.pipe(v.string(), v.maxLength(2 * 1024 * 1024)),
  version: v.pipe(v.string(), v.regex(/^[a-f\d]{40,64}$/)),
});

// Shared folder-only reader for list, list-marks, unstage-all and fetch.
const folderOnly: ChangesReader = r => {
  if (!fits(folderRequestSchema, r)) return undefined;
  return { kind: r.kind as 'list' | 'list-marks' | 'unstage-all' | 'fetch', folder: r.folder as string };
};
// Folder and path requests for locate, unstage-file and revert-file.
const folderAndPath: ChangesReader = r => {
  if (!fits(folderPathSchema, r)) return undefined;
  return { kind: r.kind as 'locate' | 'unstage-file' | 'revert-file', folder: r.folder as string, path: r.path as string };
};
const readGeneratedCommon: ChangesReader = r => {
  if (!fits(generatedImageSchema, r)) return undefined;
  if (r.kind === 'save-generated-image') return { kind: 'save-generated-image', sessionId: r.sessionId as string, turnId: r.turnId as string, path: r.path as string };
  if (fits(generatedAttachTargetSchema, r)) {
    return { kind: 'generated-attach', sessionId: r.sessionId as string, turnId: r.turnId as string, path: r.path as string, targetSessionId: r.targetSessionId as string };
  }
  return undefined;
};
const readIssueNumber: ChangesReader = r => {
  if (!fits(issueNumberSchema, r)) return undefined;
  return { kind: r.kind as 'read-issue' | 'read-pr-reviews', folder: r.folder as string, number: r.number as number };
};
const readFileVersion: ChangesReader = r => {
  if (!fits(readFileVersionSchema, r)) return undefined;
  return { kind: r.kind as 'read-file-version' | 'read-file-version-image', folder: r.folder as string, path: r.path as string, id: r.id as string,
    ...(r.base !== undefined ? { base: r.base as string } : {}) };
};
const readWrite: ChangesReader = r => {
  if (!fits(writeSchema, r)) return undefined;
  return { kind: r.kind as 'write-index' | 'write-file', folder: r.folder as string, path: r.path as string, text: r.text as string, version: r.version as string };
};
// Return only the folder when optional target and versions fields are absent.
const readPush: ChangesReader = r => {
  if (!fits(folderRequestSchema, r)) return undefined;
  const folder = r.folder as string;
  if (r.target === undefined) return { kind: 'push', folder };
  // Check remote hash, name and URL formats. git-changes.ts revalidates them.
  if (!fits(pushTargetSchema, r.target)) return undefined;
  const t = r.target as Record<string, unknown>;
  return { kind: 'push', folder, target: { remote: t.remote as string, branch: t.branch as string, oid: t.oid as string, urls: t.urls as string[] } };
};
const readStageAll: ChangesReader = r => {
  if (!fits(folderRequestSchema, r)) return undefined;
  const folder = r.folder as string;
  if (r.versions === undefined) return { kind: 'stage-all', folder };
  // Versions shown in file diffs. The handler rechecks each path.
  if (!fits(plainObjectSchema, r.versions)) return undefined;
  const entries = Object.entries(r.versions as Record<string, unknown>);
  if (entries.length > 5000 || !entries.every(([path, version]) => fits(pathSchema, path) && fits(versionOrEmptySchema, version))) return undefined;
  return { kind: 'stage-all', folder, versions: Object.fromEntries(entries) as Record<string, string> };
};
// Accept up to 2000 paths for the whole turn using stage-file and stage-all shapes. git-changes.ts rechecks each path.
const readStageFiles: ChangesReader = r => {
  if (!fits(folderRequestSchema, r)) return undefined;
  const paths = r.paths;
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 2000 || !paths.every(path => fits(pathSchema, path))) return undefined;
  const folder = r.folder as string;
  if (r.versions === undefined) return { kind: 'stage-files', folder, paths: paths as string[] };
  if (!fits(plainObjectSchema, r.versions)) return undefined;
  const entries = Object.entries(r.versions as Record<string, unknown>);
  if (entries.length > 2000 || !entries.every(([path, version]) => fits(pathSchema, path) && fits(versionOrEmptySchema, version))) return undefined;
  return { kind: 'stage-files', folder, paths: paths as string[], versions: Object.fromEntries(entries) as Record<string, string> };
};

/** Kind registry. Missing kinds and undefined reader results share one rejection. */
const CHANGES_READERS: Record<string, ChangesReader> = {
  // Save browser activity using only conversation and request IDs. The handler rechecks both.
  'save-browser-record': r => {
    if (!fits(saveBrowserRecordSchema, r)) return undefined;
    return { kind: 'save-browser-record', sessionId: r.sessionId as string, turnId: r.turnId as string };
  },
  // Save or attach Codex images using conversation, request and image path in place of folder. The handler rechecks them.
  'save-generated-image': readGeneratedCommon,
  'generated-attach': readGeneratedCommon,
  // Reattach archived copies using conversation, attachment and destination IDs only. The handler resolves them again.
  'attachment-attach': r => {
    if (!fits(attachmentAttachSchema, r)) return undefined;
    return { kind: 'attachment-attach', sessionId: r.sessionId as string, attachmentId: r.attachmentId as string, targetSessionId: r.targetSessionId as string };
  },
  // Git settings accept an optional folder. git-settings.ts rechecks value length and newlines.
  'read-git-settings': r => {
    if (!fits(readGitSettingsSchema, r)) return undefined;
    const settingsFolder: { folder?: string } = r.folder !== undefined ? { folder: r.folder as string } : {};
    return { kind: 'read-git-settings', ...settingsFolder, ...(r.refresh !== undefined ? { refresh: r.refresh as boolean } : {}),
      ...(r.part !== undefined ? { part: r.part as 'local' | 'services' } : {}) };
  },
  'git-settings-author': r => {
    if (!fits(gitSettingsAuthorSchema, r)) return undefined;
    if (!(r.scope === 'global' || r.folder !== undefined)) return undefined;
    const settingsFolder: { folder?: string } = r.folder !== undefined ? { folder: r.folder as string } : {};
    return { kind: 'git-settings-author', scope: r.scope as 'global' | 'local', ...settingsFolder, ...(r.name !== undefined ? { name: r.name as string } : {}),
      ...(r.email !== undefined ? { email: r.email as string } : {}), ...(r.clear !== undefined ? { clear: r.clear as boolean } : {}) };
  },
  'git-settings-gh': r => {
    if (!fits(gitSettingsGhSchema, r)) return undefined;
    return { kind: 'git-settings-gh', op: r.op as 'switch' | 'logout', host: r.host as string, user: r.user as string };
  },
  // For connection tests, installation help, GitHub login and public keys, the handler rechecks host format.
  'git-settings-check': r => {
    if (!fits(gitSettingsCheckSchema, r)) return undefined;
    return { kind: 'git-settings-check', host: r.host as string };
  },
  'git-settings-install': r => {
    if (!fits(gitSettingsInstallSchema, r)) return undefined;
    return { kind: 'git-settings-install', tool: r.tool as 'git' | 'gh' };
  },
  'git-settings-gh-link': r => {
    if (!fits(gitSettingsGhLinkSchema, r)) return undefined;
    return { kind: 'git-settings-gh-link', host: r.host as string, ...(r.undo !== undefined ? { undo: r.undo as boolean } : {}) };
  },
  'git-settings-ssh-key': () => ({ kind: 'git-settings-ssh-key' }),
  'stage-all': readStageAll,
  'stage-files': readStageFiles,
  // Check hex IDs and folder-relative path shapes for history reads. git-history.ts validates again.
  // git-history.ts rechecks names for view scope, pinned starting hashes and worktree base branches.
  'list-history': r => {
    if (!fits(listHistorySchema, r)) return undefined;
    return { kind: 'list-history', folder: r.folder as string, ...(r.oid !== undefined ? { oid: r.oid as string } : {}), skip: r.skip as number,
      ...(r.scope !== undefined ? { scope: r.scope as 'head' | 'related' | 'all' } : {}), ...(r.tips !== undefined ? { tips: r.tips as string[] } : {}),
      ...(r.base !== undefined ? { base: r.base as string } : {}), ...(r.probe === true ? { probe: true } : {}) };
  },
  'read-commit': r => {
    if (!fits(readCommitSchema, r)) return undefined;
    return { kind: 'read-commit', folder: r.folder as string, oid: r.oid as string, ...(r.parent !== undefined ? { parent: r.parent as string } : {}) };
  },
  'read-commit-file': r => {
    if (!fits(readCommitFileSchema, r)) return undefined;
    return { kind: 'read-commit-file', folder: r.folder as string, oid: r.oid as string, path: r.path as string, ...(r.parent !== undefined ? { parent: r.parent as string } : {}),
      ...(r.oldPath !== undefined ? { oldPath: r.oldPath as string } : {}) };
  },
  // GitHub PR reads accept only folder and refresh. Exclude repository, host and gh arguments.
  'read-github': r => {
    if (!fits(readGithubSchema, r)) return undefined;
    return { kind: 'read-github', folder: r.folder as string, ...(r.refresh !== undefined ? { refresh: r.refresh as boolean } : {}), ...(r.seen !== undefined ? { seen: r.seen as boolean } : {}) };
  },
  // PR previews and creation exclude repository, host and head. github.ts rechecks title and body lengths.
  'read-pr-draft': r => {
    if (!fits(readPrDraftSchema, r)) return undefined;
    return { kind: 'read-pr-draft', folder: r.folder as string, ...(r.base !== undefined ? { base: r.base as string } : {}),
      ...(r.sessionId !== undefined ? { sessionId: r.sessionId as string } : {}) };
  },
  // For issues, links, failure logs and reviews, check numeric issue, run and job IDs only. Exclude repository, host and gh arguments.
  'read-issues': r => {
    if (!fits(readIssuesSchema, r)) return undefined;
    return { kind: 'read-issues', folder: r.folder as string, ...(r.search !== undefined ? { search: r.search as string } : {}) };
  },
  'read-issue': readIssueNumber,
  'read-pr-reviews': readIssueNumber,
  'link-issue': r => {
    if (!fits(linkIssueSchema, r)) return undefined;
    return { kind: 'link-issue', folder: r.folder as string, sessionId: r.sessionId as string, number: r.number as number };
  },
  'read-check-log': r => {
    if (!fits(readCheckLogSchema, r)) return undefined;
    return { kind: 'read-check-log', folder: r.folder as string, number: r.number as number, runId: r.runId as string, jobId: r.jobId as string,
      ...(r.forAi === true ? { forAi: true as const } : {}), ...(Number.isSafeInteger(r.offset) && (r.offset as number) >= 0 ? { offset: r.offset as number } : {}) };
  },
  'pr-create': r => {
    if (!fits(prCreateSchema, r)) return undefined;
    const expect = r.expect as { headRepo: string; headBranch: string; headOid: string };
    return { kind: 'pr-create', folder: r.folder as string, base: r.base as string, title: r.title as string, body: r.body as string, draft: r.draft as boolean,
      ...(r.sessionId !== undefined ? { sessionId: r.sessionId as string } : {}),
      expect: { headRepo: expect.headRepo, headBranch: expect.headBranch, headOid: expect.headOid } };
  },
  // Result versions use an app checkpoint ID or 'now'. The handler confirms file membership.
  'list-file-versions': r => {
    if (!fits(folderPathSchema, r)) return undefined;
    return { kind: 'list-file-versions', folder: r.folder as string, path: r.path as string };
  },
  'read-file-version': readFileVersion,
  'read-file-version-image': readFileVersion,
  'version-attach': r => {
    if (!fits(versionAttachSchema, r)) return undefined;
    return { kind: 'version-attach', folder: r.folder as string, path: r.path as string, id: r.id as string, sessionId: r.sessionId as string };
  },
  'list-file-history': r => {
    if (!fits(folderPathSchema, r)) return undefined;
    return { kind: 'list-file-history', folder: r.folder as string, path: r.path as string };
  },
  'push': readPush,
  'pull': r => {
    if (!fits(pullSchema, r)) return undefined;
    const e = r.expect as Record<string, unknown>;
    return { kind: 'pull', folder: r.folder as string, expect: { head: e.head as string, upstream: e.upstream as string } };
  },
  'list': folderOnly,
  'list-marks': folderOnly,
  'unstage-all': folderOnly,
  'read-remote': r => {
    if (!fits(folderRequestSchema, r)) return undefined;
    return { kind: 'read-remote', folder: r.folder as string, ...(r.light === true ? { light: true } : {}), ...(typeof r.reuse === 'boolean' ? { reuse: r.reuse } : {}) };
  },
  'read-badge': r => {
    if (!fits(folderRequestSchema, r)) return undefined;
    return { kind: 'read-badge', folder: r.folder as string, ...(typeof r.reuse === 'boolean' ? { reuse: r.reuse } : {}) };
  },
  'fetch': folderOnly,
  'check-ignored': r => {
    if (!fits(checkIgnoredSchema, r)) return undefined;
    return { kind: 'check-ignored', folder: r.folder as string, paths: r.paths as string[] };
  },
  'commit': r => {
    if (!fits(commitSchema, r)) return undefined;
    return { kind: 'commit', folder: r.folder as string, message: r.message as string };
  },
  'read': r => {
    if (!fits(readSchema, r)) return undefined;
    return {
      kind: 'read',
      folder: r.folder as string,
      path: r.path as string,
      group: r.group as 'unstaged' | 'staged',
      ...(r.versionsOnly === true ? { versionsOnly: true } : {}),
    };
  },
  'locate': folderAndPath,
  'unstage-file': folderAndPath,
  'revert-file': folderAndPath,
  // Acceptance may include the working file version shown in the diff. Deleted or nontext files use empty versions.
  'stage-file': r => {
    if (!fits(stageFileSchema, r)) return undefined;
    const folder = r.folder as string;
    const path = r.path as string;
    if (r.version === undefined) return { kind: 'stage-file', folder, path };
    return { kind: 'stage-file', folder, path, version: r.version as string };
  },
  'write-index': readWrite,
  'write-file': readWrite,
};

/** Check path and version shapes for change views. The handler revalidates folder and file locations. */
export function changesAction(value: unknown): ChangesAction | GithubAction | FileVersionAction {
  const r = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  if (r && typeof r.kind === 'string' && Object.hasOwn(CHANGES_READERS, r.kind)) {
    const action = CHANGES_READERS[r.kind](r);
    if (action) return action;
  }
  throw reject();
}
