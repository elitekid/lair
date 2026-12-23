// Backend-only remote transfer manifest. Session and turn types would create a cycle in transfer.ts, which contracts imports.
import type { Session, Turn } from '../contracts';
import type { Delegation } from '../delegation-types';
import type { PaneSetRecord } from './pane-sets';
import type { TransferAttachmentFile, TransferBlob, TransferBoard, TransferDelegationText, TransferFolderExcluded, TransferKind, TransferNote, TransferSource } from './transfer';

/**
 * One session. turns includes only finished turns (completed, failed, stopped or unknown) with activity, approvals and forwarded text merged in.
 * Excludes engine threads, always-allowed commands, execution accounts, queues and pending attachments. The receiver assigns new IDs and starts the first request with a handoff summary.
 */
export interface TransferSession {
  sourceId: string;
  /** Parent sourceId if the parent is in this package. */
  parentSourceId?: string;
  /** Delegated screen work of that parent. Versions that do not know this field import it as an ordinary sub-conversation. */
  parentRole?: 'screen';
  title: string; customTitle?: boolean;
  /** Preview exclusion code. running indicates an active or queued turn or active delegation. empty means no finished turns. The receiver selects the message. */
  excluded?: 'running' | 'empty';
  tag?: { name: string; color?: string };
  folderName?: string;
  /** Source project name for suggesting a matching destination project and working directory path for display. */
  projectName?: string; projectPath: string;
  /** Whether the source session lacked a working directory. Preserve that if the receiver selects no project. */
  noFolder?: true;
  engine?: Session['engine']; model?: Session['model']; effort?: Session['effort'];
  createdAt: number; updatedAt: number;
  turns: Turn[];
  delegations: Delegation[];
  delegationTexts: TransferDelegationText[];
  attachments: TransferAttachmentFile[];
}

/** Folder package entry. path is relative to the folder and uses '/' separators. */
export interface TransferFolderEntry {
  path: string; type: 'file' | 'dir' | 'link';
  bytes: number; mtime: number; executable: boolean;
  /** Literal link target. Only relative links pointing inside the folder are included. */
  linkTarget?: string;
  blob?: string;
}
export interface TransferFolder { rootName: string; git: boolean; entries: TransferFolderEntry[]; excluded: TransferFolderExcluded[] }

/** Skill entry with a '/'-separated path relative to the skill folder. Links and special files go in excluded. */
export interface TransferSkillEntry { path: string; type: 'file' | 'dir'; bytes: number; executable: boolean; blob?: string }
/** contentHash compares a skill with a same-named destination folder using entry paths, types, sizes and file SHA-256 hashes, excluding permission bits. */
export interface TransferSkill {
  /** Name from SKILL.md front matter, falling back to the folder name. */
  name: string; folderName: string;
  /** Source project name for project skills, used to suggest a matching destination project. */
  projectName?: string;
  contentHash: string;
  entries: TransferSkillEntry[];
  excluded: TransferFolderExcluded[];
}

/** MCP server definition. env and headers contain names only regardless of secret flags. Excludes cwd, auth, tool rules, last test and origin. */
export type TransferMcpTransport = { kind: 'stdio'; command: string; args: string[] } | { kind: 'http'; url: string };
export interface TransferMcpServer {
  label: string; slug: string;
  transport: TransferMcpTransport;
  /** Engine key to enabled flag. */
  engines: Record<string, boolean>;
  defaultPolicy: 'allow' | 'ask' | 'deny';
  confirmWrites?: boolean;
  /** Project name for project scope. */
  projectName?: string;
  /** Field names only. */
  env: string[]; headers: string[];
}

/**
 * Pane set with pane_sets fields and sourceId in place of id. layout.panes[*].sessionId retains source IDs.
 * The receiver remaps only IDs in this package's sessions. The sender clears terminal panes and removes dest.
 */
export type TransferPaneSet = Omit<PaneSetRecord, 'id'> & { sourceId: string };

/**
 * Package layout in order: 8-byte 'LAIRPKG1', 4-byte big-endian header length, this UTF-8 JSON header and concatenated blobs.
 * Exclude secrets (API keys, MCP environment values, login files, remote passwords, device and vault keys). needsValue lists missing names only.
 */
export interface TransferManifest {
  format: 'lair-transfer'; version: number; kind: TransferKind; source: TransferSource;
  notes?: TransferNote[]; boards?: TransferBoard[]; sessions?: TransferSession[]; folder?: TransferFolder;
  skills?: TransferSkill[]; mcp?: TransferMcpServer[];
  /** 'pane-sets' packages include sets and their referenced sessions in the usual sessions format. */
  paneSets?: TransferPaneSet[];
  themes?: string[];
  blobs: TransferBlob[];
  /** MCP only. 'server name: field name' identifies values the receiver must reenter. */
  needsValue: string[];
  /** MCP only, when present. Servers omitted for potentially secret arguments use the server name as path and 'secret' as reason. Values are never included. */
  excluded?: TransferFolderExcluded[];
}
