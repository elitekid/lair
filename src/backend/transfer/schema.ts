import { THEME_LIMITS } from '../../shared/theme-catalog';
import { basename, isAbsolute } from 'node:path';
import * as v from 'valibot';
import { BOARD_TEXT_MAX_CHARS, ENGINE_IDS, NOTE_MAX_CHARS, type Turn } from '../../shared/contracts';
import { TRANSFER_KINDS, TRANSFER_PACKAGE_VERSION, type TransferBlob } from '../../shared/requests/transfer';
import type { TransferSession } from '../../shared/requests/transfer-package';
import { paneSetCopySchema } from '../inputs/pane-sets';
import { PANE_SETS_MAX } from '../../shared/pane-sets-policy';
import { SCENE_KINDS } from '../../shared/schedule-lists';
import { SKILL_FOLDER_NAME } from '../lair-custom-skills';

/** Package ID format for source sessions, turns, delegations, attachments and computers. Shared with package.ts and sessions.ts. */
export const ID = /^[a-zA-Z0-9_-]{1,200}$/;
export const idSchema = v.pipe(v.string(), v.regex(ID));
const text = v.pipe(v.string(), v.maxLength(500));
const integer = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const coordinate = v.pipe(v.number(), v.minValue(-1_000_000), v.maxValue(1_000_000));
const BOARD_FILE = /^[a-zA-Z0-9_-]+\/[0-9]+-(?:original\.png|thumb\.webp|clip\.(?:webm|mp4)|frame-[0-7]\.jpg)$/;
const file = v.pipe(v.string(), v.regex(BOARD_FILE));

/** Invalid Windows names include forbidden characters (<>:"|?*, controls and separators), trailing dots or spaces and reserved device names such as CON, NUL and COM1 even with extensions. */
const UNSAFE_CHARS = /[<>:"|?*\\/\u0000-\u001f]/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** Require a single attachment filename valid across all supported operating systems including Windows. */
export function plainFileName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && name !== '.' && name !== '..' && !UNSAFE_CHARS.test(name) && !/[. ]$/.test(name) && !RESERVED.test(name) && basename(name) === name;
}
/** Sanitize names on the sender. Replace invalid characters with '_', strip trailing dots and spaces and prefix reserved names with '_'. Preserve valid names. */
export function transferFileName(name: string): string {
  if (plainFileName(name)) return name;
  let out = name.replace(new RegExp(UNSAFE_CHARS, 'g'), '_').replace(/[. ]+$/, '');
  if (out === '' || out === '.' || out === '..') out = 'file';
  if (RESERVED.test(out)) out = `_${out}`;
  return out.slice(0, 255).replace(/[. ]+$/, '') || 'file';
}
/** Attachment blob format <session sourceId>/<attachment id>/<filename>. Reject absolute paths, backslashes and '..'. Require filenames to equal their basename. */
export function sessionBlobName(name: string): boolean {
  if (name.length > 700 || name.includes('\\') || isAbsolute(name)) return false;
  const parts = name.split('/');
  return parts.length === 3 && ID.test(parts[0]) && ID.test(parts[1]) && plainFileName(parts[2]);
}
const blobName = v.pipe(v.string(), v.maxLength(700), v.check(name => BOARD_FILE.test(name) || sessionBlobName(name)));
// Skill blob names use s<skill index>f<number>. validateSkills in skills.ts checks path semantics.
const skillBlob = v.pipe(v.string(), v.regex(/^s[0-9]{1,4}f[0-9]{1,9}$/));
const sha256 = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
export const SKILLS_MAX = 64;
export const SKILL_ENTRIES_MAX = 100_000;
const skillPath = v.pipe(v.string(), v.minLength(1), v.maxLength(4096));
const skill = v.object({
  name: v.pipe(v.string(), v.maxLength(200)), folderName: v.pipe(v.string(), v.regex(SKILL_FOLDER_NAME)), projectName: v.optional(text), contentHash: sha256,
  entries: v.pipe(v.array(v.object({ path: skillPath, type: v.picklist(['file', 'dir']), bytes: integer, executable: v.boolean(), blob: v.optional(skillBlob) })), v.maxLength(SKILL_ENTRIES_MAX)),
  excluded: v.pipe(v.array(v.object({ path: skillPath, reason: v.picklist(['outside-link', 'special', 'secret']) })), v.maxLength(SKILL_ENTRIES_MAX)),
});
// MCP packages contain definitions only. v.object rejects value fields. prepareMcpServer in mcp-registry validates field names, addresses and commands on receipt.
const mcpFieldName = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const mcpServer = v.object({
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(40)), slug: v.pipe(v.string(), v.regex(/^[a-z0-9_]{1,24}$/)),
  transport: v.variant('kind', [
    v.object({ kind: v.literal('stdio'), command: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)), args: v.pipe(v.array(v.pipe(v.string(), v.maxLength(4096))), v.maxLength(64)) }),
    v.object({ kind: v.literal('http'), url: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)) }),
  ]),
  engines: v.pipe(v.record(v.pipe(v.string(), v.maxLength(40)), v.boolean()), v.check(value => Object.keys(value).length <= 32)),
  defaultPolicy: v.picklist(['allow', 'ask', 'deny']), confirmWrites: v.optional(v.boolean()), projectName: v.optional(text),
  env: v.pipe(v.array(mcpFieldName), v.maxLength(32)), headers: v.pipe(v.array(mcpFieldName), v.maxLength(32)),
});
const MCP_SERVERS_MAX = 32;
/** Only MCP packages populate needsValue (up to 32 servers × 64 fields). */
const NEEDS_VALUE_MAX = MCP_SERVERS_MAX * 64;

const note = v.object({ sourceId: idSchema, title: text, body: v.pipe(v.string(), v.maxLength(NOTE_MAX_CHARS)), createdAt: integer, updatedAt: integer });
const card = v.object({
  sourceId: idSchema, kind: v.picklist(['image', 'text', 'video']),
  x: coordinate, y: coordinate, w: coordinate, h: coordinate, z: coordinate,
  text: v.pipe(v.string(), v.maxLength(BOARD_TEXT_MAX_CHARS)), version: integer,
  pxW: integer, pxH: integer, bytes: integer, hasThumb: v.boolean(),
  source: v.picklist(['browser', 'screen', 'window', 'display', 'paste', 'file', 'text']),
  createdAt: integer, updatedAt: integer, files: v.pipe(v.array(file), v.maxLength(32)),
  clip: v.optional(v.object({ mime: v.picklist(['video/webm', 'video/mp4']), durationMs: integer,
    frames: v.pipe(v.array(v.object({ ms: integer, kind: v.picklist(SCENE_KINDS), score: v.number(), bytes: integer })), v.maxLength(8)) })),
});
// Folder file blobs use f<number>. validateFolder in folder.ts checks path semantics including '..' and absolute paths.
const folderPath = v.pipe(v.string(), v.minLength(1), v.maxLength(4096));
/** Entry limit for entries and excluded. Also bounds transfer-apply choices. */
export const FOLDER_ENTRIES_MAX = 500_000;
const folderBlob = v.pipe(v.string(), v.regex(/^f[0-9]{1,9}$/));
const folder = v.object({
  rootName: v.pipe(v.string(), v.maxLength(1024)), git: v.boolean(),
  entries: v.pipe(v.array(v.object({ path: folderPath, type: v.picklist(['file', 'dir', 'link']), bytes: integer, mtime: integer, executable: v.boolean(),
    linkTarget: v.optional(folderPath), blob: v.optional(folderBlob) })), v.maxLength(FOLDER_ENTRIES_MAX)),
  excluded: v.pipe(v.array(v.object({ path: folderPath, reason: v.picklist(['default', 'git', 'outside-link', 'special', 'not-chosen']) })), v.maxLength(FOLDER_ENTRIES_MAX)),
});

// For session turns and delegations validate only IDs, status, references and required fields here. Reject malformed packages.
// On import records.ts rebuilds other fields using type checks and an allowlist, dropping unknown and mistyped optional fields.
const attachment = v.looseObject({
  id: idSchema, name: v.pipe(v.string(), v.maxLength(255)), path: v.pipe(v.string(), v.maxLength(4096)),
  mode: v.picklist(['reference', 'copy']), size: integer, sha256: v.optional(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))), createdAt: v.string(),
});
const turn = v.looseObject({
  id: idSchema, status: v.picklist(['completed', 'failed', 'interrupted', 'unknown']),
  prompt: v.string(), reply: v.string(), createdAt: v.string(),
  attachments: v.optional(v.pipe(v.array(attachment), v.maxLength(1000))),
  delivery: v.optional(v.looseObject({ delegationIds: v.pipe(v.array(idSchema), v.maxLength(10000)), chars: integer, childIds: v.optional(v.array(idSchema)) })),
});
const delegation = v.looseObject({
  id: idSchema, turnId: idSchema, status: v.picklist(['completed', 'failed', 'timeout', 'stopped', 'interrupted', 'unknown']),
  mode: v.picklist(['research', 'generate', 'command', 'write', 'check']), directory: v.string(), task: v.string(), createdAt: v.string(),
  deliveredTurnId: v.optional(idSchema), correctionDeliveredTurnId: v.optional(idSchema), retryOf: v.optional(idSchema), followupOf: v.optional(idSchema),
});
const session = v.object({
  sourceId: idSchema, parentSourceId: v.optional(idSchema), parentRole: v.optional(v.literal('screen')),
  title: v.pipe(v.string(), v.maxLength(2000)), customTitle: v.optional(v.boolean()), excluded: v.optional(v.picklist(['running', 'empty'])),
  tag: v.optional(v.object({ name: text, color: v.optional(v.pipe(v.string(), v.maxLength(40))) })),
  folderName: v.optional(text), projectName: v.optional(text), projectPath: v.pipe(v.string(), v.maxLength(4096)), noFolder: v.optional(v.literal(true)),
  engine: v.optional(v.picklist(ENGINE_IDS)), model: v.optional(v.pipe(v.string(), v.maxLength(200))),
  effort: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(100)))),
  createdAt: integer, updatedAt: integer,
  turns: v.pipe(v.array(turn), v.maxLength(100_000)),
  delegations: v.pipe(v.array(delegation), v.maxLength(100_000)),
  delegationTexts: v.pipe(v.array(v.object({ delegationId: idSchema, result: v.optional(v.string()), partialResult: v.optional(v.string()), task: v.optional(v.string()) })), v.maxLength(100_000)),
  attachments: v.pipe(v.array(v.object({ turnId: idSchema, attachmentId: idSchema, blob: v.pipe(v.string(), v.check(sessionBlobName)) })), v.maxLength(100_000)),
});

/**
 * Check references after shape validation. Require parents first to prevent cycles and require delegations, task text and attachments to reference turns or delegations in the same session.
 * Require attachment blobs named <session>/<attachment>/<attachment name>, every blob referenced and every copied attachment backed by a physical entry with a single filename.
 */
export function checkSessions(sessions: readonly TransferSession[], blobs: readonly TransferBlob[]): void {
  const blobNames = new Set(blobs.map(blob => blob.name));
  const used = new Set<string>();
  const seen = new Set<string>();
  for (const session of sessions) {
    // Treat IDs differing only by case as identical on case-insensitive Windows and macOS volumes.
    if (seen.has(session.sourceId.toLowerCase())) throw new Error('transfer-duplicate-item');
    if (session.parentSourceId !== undefined && !seen.has(session.parentSourceId.toLowerCase())) throw new Error('transfer-invalid-parent');
    seen.add(session.sourceId.toLowerCase());
    const turns = new Map<string, Turn>();
    for (const turn of session.turns) {
      if (turns.has(turn.id)) throw new Error('transfer-duplicate-item');
      if (turn.attachments?.some(item => item.mode === 'copy' && !plainFileName(item.name))) throw new Error('transfer-invalid-file');
      turns.set(turn.id, turn);
    }
    const delegations = new Set<string>();
    for (const item of session.delegations) {
      if (delegations.has(item.id) || !turns.has(item.turnId)) throw new Error('transfer-invalid-delegation');
      delegations.add(item.id);
    }
    if (session.delegationTexts.some(item => !delegations.has(item.delegationId))) throw new Error('transfer-invalid-delegation');
    const blobOf = new Map<string, string>();
    const carried = new Set<string>();
    const folders = new Map<string, string>();
    for (const entry of session.attachments) {
      const folder = folders.get(entry.attachmentId.toLowerCase());
      if (folder !== undefined && folder !== entry.attachmentId) throw new Error('transfer-duplicate-item');
      folders.set(entry.attachmentId.toLowerCase(), entry.attachmentId);
      const attachment = turns.get(entry.turnId)?.attachments?.find(item => item.id === entry.attachmentId && item.mode === 'copy');
      if (!attachment || !blobNames.has(entry.blob) || entry.blob !== `${session.sourceId}/${entry.attachmentId}/${attachment.name}`
        || (blobOf.get(entry.attachmentId) ?? entry.blob) !== entry.blob) throw new Error('transfer-invalid-file');
      blobOf.set(entry.attachmentId, entry.blob);
      carried.add(`${entry.turnId}/${entry.attachmentId}`);
      used.add(entry.blob);
    }
    // Conversely, require an entry and blob for each copied attachment on a turn. The sender downgrades missing copies to references.
    for (const turn of session.turns) {
      if (turn.attachments?.some(item => item.mode === 'copy' && !carried.has(`${turn.id}/${item.id}`))) throw new Error('transfer-invalid-file');
    }
  }
  if (blobs.some(blob => !used.has(blob.name))) throw new Error('transfer-invalid-blob');
}

// For split pane sets check only that layout is an object. The UI interprets it and pane-sets.ts remaps IDs.
const paneSet = v.object({
  sourceId: idSchema, name: v.pipe(v.string(), v.maxLength(200)),
  layout: v.custom<object>(value => value !== null && typeof value === 'object' && !Array.isArray(value)),
  auto: v.optional(v.number()),
  manual: v.optional(v.boolean()),
  copy: v.optional(paneSetCopySchema),
});
/** Reject duplicate set IDs. */
export function checkPaneSets(paneSets: readonly { sourceId: string }[]): void {
  if (new Set(paneSets.map(item => item.sourceId)).size !== paneSets.length) throw new Error('transfer-duplicate-item');
}

export const manifestSchema = v.pipe(v.object({
  format: v.literal('lair-transfer'), version: v.literal(TRANSFER_PACKAGE_VERSION), kind: v.picklist(TRANSFER_KINDS),
  source: v.object({ computerId: idSchema, computerName: text, sentAt: integer, appVersion: text }),
  notes: v.optional(v.array(note)),
  boards: v.optional(v.pipe(v.array(v.object({ sourceId: idSchema, name: text, whole: v.boolean(), cards: v.array(card) })), v.maxLength(1))),
  sessions: v.optional(v.pipe(v.array(session), v.maxLength(10_000))),
  paneSets: v.optional(v.pipe(v.array(paneSet), v.maxLength(PANE_SETS_MAX))),
  folder: v.optional(folder),
  skills: v.optional(v.pipe(v.array(skill), v.maxLength(SKILLS_MAX))),
  mcp: v.optional(v.pipe(v.array(mcpServer), v.maxLength(MCP_SERVERS_MAX))),
  themes: v.optional(v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(THEME_LIMITS.maxThemes))),
  blobs: v.array(v.object({ name: v.union([blobName, folderBlob, skillBlob, v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]{1,200}\.lairtheme$/))]), offset: integer, bytes: integer, sha256 })),
  needsValue: v.pipe(v.array(text), v.maxLength(NEEDS_VALUE_MAX)),
  excluded: v.optional(v.pipe(v.array(v.object({ path: text, reason: v.literal('secret') })), v.maxLength(MCP_SERVERS_MAX))),
}), v.check(manifest => manifest.kind === 'mcp' || (manifest.needsValue.length === 0 && !manifest.excluded)));
