// Package, preview and request types for transfers between computers.
// src/backend/transfer/ determines status, defaults and copy names. Session transfers extend TransferKind and the manifest.
import type { BoardCardKind, BoardCardSource, BoardChange } from '../board-types';
import type { NoteSummary } from './note-model';
import type { ThemeFile, ThemePackageError, ThemePackageFailure, ThemePackagePreview } from '../theme-catalog';
import type { BoardClipInfo } from '../board-video';

/** 'sessions' copies chats, 'pane-sets' includes referenced chats, 'folder' transfers directories using machinery shared with 'skills' (actual folders) and 'mcp' (server definitions without values). */
export const TRANSFER_KINDS = ['notes', 'boards', 'sessions', 'pane-sets', 'folder', 'skills', 'mcp', 'themes'] as const;
export type TransferKind = typeof TRANSFER_KINDS[number];

/** Package format version. Readers reject newer versions than they support. */
export const TRANSFER_PACKAGE_VERSION = 1;
/** Byte limit for the entire package including header and all blobs. */
export const TRANSFER_PACKAGE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** computerId persists in the sender's Lair data folder and forms half the key for detecting repeat transfers. */
export interface TransferSource { computerId: string; computerName: string; sentAt: number; appVersion: string }

/** One appended file. offset counts from the first byte after the manifest header. */
export interface TransferBlob { name: string; offset: number; bytes: number; sha256: string }

export interface TransferNote { sourceId: string; title: string; body: string; createdAt: number; updatedAt: number }

/** Board card. files lists blob names ending in the original card filenames (e.g. <version>-original.png). */
export interface TransferBoardCard {
  sourceId: string; kind: BoardCardKind;
  x: number; y: number; w: number; h: number; z: number;
  text: string; version: number; pxW: number; pxH: number; bytes: number; hasThumb: boolean;
  source: BoardCardSource; createdAt: number; updatedAt: number; clip?: BoardClipInfo;
  files: string[];
}

/** Include the board name even for selected cards so the receiver can choose a default board. */
export interface TransferBoard { sourceId: string; name: string; whole: boolean; cards: TransferBoardCard[] }

/** Exclusions include default skips (node_modules, .lair-worktrees, build caches), optional .git omission, links outside the folder, special files like devices or sockets, unselected subfolders and secrets (skill login or secret files, or MCP servers with suspicious arguments and server name as path). */
export interface TransferFolderExcluded { path: string; reason: 'default' | 'git' | 'outside-link' | 'special' | 'not-chosen' | 'secret' }

/** Preflight sizes. Above limitBytes, return only this scan without building a package. subfolders lists top-level directory sizes after default exclusions. */
export interface TransferFolderScan {
  rootName: string; totalBytes: number; fileCount: number; limitBytes: number;
  subfolders: { path: string; bytes: number; files: number }[];
  /** Always include root files even when resending selected subfolders. Add them to UI totals separately from subfolder sizes. */
  rootFiles: { bytes: number; files: number };
  /** Size of .git if present, regardless of inclusion. */
  gitBytes: number | null;
}

/** Archived delegation text (result, partial result and full task) copied verbatim from the separate table. */
export interface TransferDelegationText { delegationId: string; result?: string; partialResult?: string; task?: string }

/** Copied attachment. blob names the entry as <session sourceId>/<attachment id>/<filename>. Reference attachments retain only the path in the turn. */
export interface TransferAttachmentFile { turnId: string; attachmentId: string; blob: string }

/** Receiver status. received means the same source computer and original ID were imported and remain unchanged. received-changed indicates a source edit. */
/** Folder files only. here-newer defaults to skip, here-older to overwrite. identical matches size and content and allows only skip. blocked gives the reason placement failed. */
export type TransferItemState = 'new' | 'same-name' | 'received' | 'received-changed' | 'here-newer' | 'here-older' | 'identical' | 'blocked';
/**
 * create applies only to new items. copy appends the sending computer in parentheses. overwrite replaces the item and records undo data.
 * Sessions support append instead of overwrite. It adds only missing turns and defaults on for received and received-changed.
 */
export type TransferChoice = 'create' | 'copy' | 'skip' | 'overwrite' | 'append';

/** Validated backgrounds for contrast checks. Older previews can omit them. */
export type ThemeImportPreview = ThemePackagePreview & { backgrounds?: ThemeFile['backgrounds'] };

export type ThemeExportError = ThemePackageError | 'export-unconfirmed' | 'export-conflict';
export type ThemeExportFailure = Omit<ThemePackageFailure, 'code'> & { code: ThemeExportError };

/** The UI displays the status, default, choices and copy name supplied by the backend. */
export interface TransferPreviewItem {
  key: string;
  itemKind: 'note' | 'board' | 'card' | 'session' | 'paneSet' | 'file' | 'dir' | 'link' | 'skill' | 'mcp' | 'theme';
  theme?: ThemeImportPreview;
  title: string;
  bytes: number;
  /** Sets only. At the destination limit of 9 sets, skip is the only choice. */
  overLimit?: boolean;
  /** Sessions only. running means active and empty means no finished turns. Older senders omit the reason. Only skip is available for excluded sessions. */
  excluded?: 'running' | 'empty';
  /** Sets only. Total pane count and count referencing sessions in this package. */
  paneCount?: number; sessionPaneCount?: number;
  /** Boards only. Number of cards included. */
  cardCount?: number;
  /** Sessions only. Included turns, new turns on append and parent row key within this package. */
  turnCount?: number; newTurnCount?: number; parentKey?: string;
  updatedAt: number;
  state: TransferItemState;
  defaultChoice: TransferChoice;
  choices: TransferChoice[];
  /** Existing destination item for same-name or received*. */
  existing?: { id: string; title: string; updatedAt: number };
  /** Name for copy (folder name for skills, server name for MCP). */
  copyTitle: string;
  /** Blocked folder or skill rows. case-conflict indicates a case-only collision, bad-name an invalid OS name, long-path a destination path limit, type-conflict a file/directory mismatch and no-engine a missing Claude or Codex installation for the skill. */
  blocked?: 'case-conflict' | 'bad-name' | 'long-path' | 'type-conflict' | 'no-engine';
  /** MCP only. command-missing warns that the stdio command is absent from the destination PATH without blocking import. */
  warning?: 'command-missing';
}

/** Folder destination. defaultPath combines the receiver's working root and source folder name. Paths outside root, links and files set problem and block import. */
export interface TransferFolderTarget { path: string; defaultPath: string; root: string; exists: boolean; problem?: 'outside-root' | 'not-folder' | 'link' }

/** The backend defaults to a matching board name or 'new' to create a board. */
export interface TransferBoardTargets { options: { id: string; name: string }[]; defaultTarget: string | 'new' }

/**
 * Destination working directory. options lists registered projects and 'none' uses the app default without a project.
 * The backend defaults to a matching project name or 'none' for new and copied sessions. Append preserves the existing directory.
 */
export interface TransferProjectTargets { options: { id: string; name: string; path: string }[]; defaultTarget: string | 'none'; sourceProjectName?: string; sourcePath: string }

export interface TransferPreview {
  packageId: string; kind: TransferKind; source: TransferSource;
  items: TransferPreviewItem[]; totalBytes: number;
  boardTargets?: TransferBoardTargets;
  /** Folder packages only. */
  folderTarget?: TransferFolderTarget;
  /** Folder and skill exclusions as reported by the sender. Skills use '<folder name>/<path>'. */
  excluded?: TransferFolderExcluded[];
  /** Empty folders to create for folder packages. A positive count allows import even with no items. */
  folders?: number;
  projectTargets?: TransferProjectTargets;
  /** Session and set packages cannot create sessions under an untrusted destination working root (write-failed on apply). */
  untrusted?: boolean;
  needsValue: string[];
}

/** Select individual notes or all notes with folders, or one entire board or selected cards from it. */
export type TransferSelection =
  | { kind: 'notes'; ids: string[] | 'all' }
  | { kind: 'boards'; boardId: string; cardIds?: string[] }
  /** Absolute source path under the working root. include restricts subfolders by relative path. git=false excludes .git. */
  | { kind: 'folder'; path: string; include?: string[]; git: boolean; /** Transfer ID for cancelling packaging (transfer-export-cancel). */ exportId?: string }
  /** Selected sessions plus children linked by the parent field if withChildren is set. Exclude active sessions and those with running delegations. */
  | { kind: 'sessions'; ids: string[]; withChildren?: boolean }
  /** Absolute source skill directory paths, each containing SKILL.md under a parent named skills. */
  | { kind: 'skills'; folders: string[] }
  /** Source MCP server IDs. Environment, header and secret values are omitted. */
  | { kind: 'mcp'; ids: string[] }
  | { kind: 'themes'; ids: string[] }
  /** Selected pane_sets IDs and directly referenced local sessions without children. Terminal panes transfer as empty panes. */
  | { kind: 'pane-sets'; ids: string[] };

export type ThemeTransferRequest =
  | { kind: 'reserve'; packageId: string; ids: string[] }
  | { kind: 'export'; packageId: string; ids: string[] }
  | { kind: 'export-file'; packageId: string; ids: string[] }
  | { kind: 'inspect'; packageId: string }
  | { kind: 'apply'; packageId: string; choices: TransferApplyChoice[]; confirmed: true }
  | { kind: 'status'; packageId: string }
  | { kind: 'discard'; packageId: string; side: 'in' | 'out' }
  | { kind: 'candidates' };

export interface TransferApplyChoice { key: string; choice: TransferChoice }
export interface ThemeTransferChoice { key: string; choice: 'create' | 'copy' | 'skip' }

/** Notes and boards changed by import or undo. The receiving desktop uses these to notify open note and capture board views. */
export interface TransferChanges { notes: NoteSummary[]; boards: BoardChange[]; sessions?: string[] }

export interface TransferApplyResult {
  packageId: string;
  changes: TransferChanges;
  counts: Record<TransferChoice, number>;
  items: { key: string; choice: TransferChoice; localId: string | null; errorCode?: 'missing-file' | 'hash-mismatch' | 'limit' | 'write-failed' }[];
  /** Undo ID for transfer-undo on the receiver if any item was overwritten. */
  undoId: string | null;
}

/** MCP only. excluded lists names of servers omitted for potentially secret arguments. */
export interface TransferExportResult { packageId: string; bytes: number; itemCount: number; excluded?: TransferFolderExcluded[] }

/** Window IPC between UI and desktop coordinator. send goes to the peer and import comes from the connection window's peer. */
export type TransferDirection = 'send' | 'import';
/** online=false means disconnected with version unknown. supported=false means the connected peer runs an older Lair without the transfer capability. */
export interface TransferPeer { computer: string; name: string; online: boolean; supported: boolean;
  /** Kinds the peer can receive based on capabilities. Empty when disconnected. */
  kinds: TransferKind[] }
/** Omit computer on import to use the connection window's peer. */
export interface TransferFlowStart { kind: TransferKind; direction: TransferDirection; computer?: string; selection: TransferSelection;
  /** Absolute destination for folders only. Defaults to the receiver's working root plus the source folder name. */
  target?: string }
export type TransferFlowError = 'peer-outdated' | 'peer-offline' | 'denied' | 'too-large' | 'not-found' | 'undo-blocked' | 'failed';
export type TransferFlowStartResult =
  | { ok: true; flowId: string; preview: TransferPreview; fromName: string; toName: string }
  | { ok: false; error: TransferFlowError;
      /** Subfolder sizes for UI selection when the folder exceeds the limit ('too-large'). */
      scan?: TransferFolderScan };
/** Preview a different destination without resending the package. */
export interface TransferFlowRetarget { flowId: string; target: string }
/** Transfer progress through packing, resumable sending or receiving (moving), and import (applying). Unknown total is 0. */
export interface TransferProgress { flowId: string; phase: 'packing' | 'moving' | 'applying'; done: number; total: number }
export interface TransferFlowApply { flowId: string; choices: TransferApplyChoice[]; boardTarget?: string | 'new'; projectTarget?: string | 'none' }
export type TransferFlowApplyResult = { ok: true; result: TransferApplyResult } | { ok: false; error: TransferFlowError };
export type TransferFlowUndoResult = { ok: true; restored: number; restoredSets?: number; restoredSessions?: number } | { ok: false; error: TransferFlowError };

/**
 * Backend requests run locally. The desktop coordinator sends identical requests to the remote backend via lair:request.
 * Internal UI and desktop steps export, inspect and discard are unavailable to AI, which uses TransferAppAction below.
 */
export type TransferRequest =
  /** Package the selected scope under <app data>/transfer/out/<packageId>. Return TransferExportResult. Delete after 24 hours or on discard. */
  | { kind: 'transfer-export'; selection: TransferSelection }
  /** Open the received package at <app data>/transfer/in/<packageId> and return a TransferPreview without changes. target is the destination for folder packages. */
  | { kind: 'transfer-inspect'; packageId: string; target?: string }
  /** Apply preview selections, defaulting items omitted from choices. Return TransferApplyResult and delete the received package on completion. target is the destination for folder packages. */
  | { kind: 'transfer-apply'; packageId: string; choices: TransferApplyChoice[]; boardTarget?: string | 'new'; projectTarget?: string | 'none'; target?: string; confirmed: true }
  /** Delete an outgoing or incoming package after cancellation or failure. */
  | { kind: 'transfer-discard'; packageId: string; side: 'in' | 'out' }
  /** Cancel folder packaging in progress and delete partial files. Use the exportId from the transfer-export folder selection. Return null and ignore unknown IDs. */
  | { kind: 'transfer-export-cancel'; exportId: string }
  /** Undo one overwrite by restoring notes and cards to their previous contents. Return { restored: number; changes: TransferChanges }. */
  | { kind: 'transfer-undo'; undoId: string }
  /** List exportable local skill folders without changes. Return TransferSkillCandidate[]. Match query against name or path substrings before limiting results. */
  | { kind: 'transfer-skill-candidates'; query?: string };

/** Exportable skill folder. Pass the absolute path in folders for transfer-export. */
export interface TransferSkillCandidate { id: string; title: string; path: string; scope: 'global' | 'project'; projectId?: string; /** Only on the first item when the count limit truncated the list. */ truncated?: true }

/**
 * The desktop main process routes AI app actions (request.<kind>) to the coordinator. The backend rejects them. computer is the history.list-computers computer value or registered name.
 * inspect stages a package at the destination and returns a preview. Applying its packageId always requires a user confirmation card.
 */
export type TransferAppAction =
  /** Preview themes before sending or importing. Pass the resulting packageId to request.transfer-themes. */
  | { kind: 'transfer-themes-inspect'; computer: string; direction: TransferDirection;
      /** Theme IDs on the sender. */
      ids: string[] }
  /** Save previewed themes as new themes on the receiving computer. Allow only create, copy and skip in choices. */
  | { kind: 'transfer-themes'; computer: string; direction: TransferDirection; packageId: string;
      /** Per-item selection using the preview key and a choice of create, copy or skip. */
      choices?: ThemeTransferChoice[] }
  /** Preview notes before sending to (send) or importing from (import) another computer. Omit ids for all notes. Pass the resulting packageId to request.transfer-notes. */
  | { kind: 'transfer-notes-inspect'; computer: string; direction: 'send' | 'import';
      /** Note IDs to send. Omit for all notes. */
      ids?: string[] }
  /** Apply the previewed notes on the receiver. Items omitted from choices use preview defaults (copy on name collision). Preserve originals. */
  | { kind: 'transfer-notes'; computer: string; direction: 'send' | 'import'; packageId: string;
      /** Per-item selection using the preview key and a choice of create, copy, skip or overwrite. */
      choices?: TransferApplyChoice[] }
  /** Preview one capture board before sending or importing. Supply cardIds to restrict the preview to those cards. Pass the resulting packageId to request.transfer-boards. */
  | { kind: 'transfer-boards-inspect'; computer: string; direction: 'send' | 'import'; boardId: string;
      /** Selected card IDs. Omit for the entire board. */
      cardIds?: string[] }
  /** Apply the previewed board package on the receiver. Set boardTarget to a destination board ID or 'new'. Omit for the preview default. */
  | { kind: 'transfer-boards'; computer: string; direction: 'send' | 'import'; packageId: string;
      /** Per-item selection. */
      choices?: TransferApplyChoice[];
      /** Destination board ID or 'new'. */
      boardTarget?: string }
  /** Measure and preview a folder before sending to (send) or importing from (import) another computer. Above 2 GiB, use returned subfolder sizes (scan) to narrow include and retry. Pass the resulting packageId to request.transfer-folder. */
  | { kind: 'transfer-folder-inspect'; computer: string; direction: 'send' | 'import';
      /** Absolute source folder path under the sender's working root. */
      path: string;
      /** Absolute destination path. Defaults to the folder name under the receiver's working root. */
      target?: string;
      /** Whether to include .git. Included by default. */
      git?: boolean;
      /** Send only these subfolders by relative path. */
      include?: string[] }
  /** Apply the previewed folder package on the receiver. Files omitted from choices use preview defaults (skip newer destination files). Overwrites can be undone. */
  | { kind: 'transfer-folder'; computer: string; direction: 'send' | 'import'; packageId: string;
      /** Destination shown on the confirmation card. Use target from the preview unchanged. */
      target: string;
      /** Preview revision. Use previewRevision from the preview unchanged. */
      expectedRevision: number;
      /** Per-file selection using the preview key and a choice of create, copy, skip or overwrite. */
      choices?: TransferApplyChoice[] }
  /** Preview actual skill folders before sending (send) or importing (import). Pass the resulting packageId to request.transfer-skills. */
  | { kind: 'transfer-skills-inspect'; computer: string; direction: 'send' | 'import';
      /** Absolute paths to skill folders containing SKILL.md on the sender. */
      folders: string[] }
  /** Register the previewed skills on the receiver. Copy or skip name collisions without overwriting. */
  | { kind: 'transfer-skills'; computer: string; direction: 'send' | 'import'; packageId: string;
      /** Per-item selection using the preview key and a choice of create, copy or skip. */
      choices?: TransferApplyChoice[] }
  /** Preview MCP server definitions without values before sending or importing. Pass the resulting packageId to request.transfer-mcp. */
  | { kind: 'transfer-mcp-inspect'; computer: string; direction: 'send' | 'import';
      /** Server IDs on the sender. */
      ids: string[] }
  /** Save previewed MCP servers disabled on the receiver. A person supplies environment and header values in the MCP UI. Copy or skip name collisions without overwriting. */
  | { kind: 'transfer-mcp'; computer: string; direction: 'send' | 'import'; packageId: string;
      /** Per-item selection using the preview key and a choice of create, copy or skip. */
      choices?: TransferApplyChoice[] }
  /** Preview chats and optionally child chats before sending or importing. Include completed turns, copied attachments, delegation result text, titles, tags and organizational folders. Pass the resulting packageId to request.transfer-sessions. */
  | { kind: 'transfer-sessions-inspect'; computer: string; direction: 'send' | 'import';
      /** Chat IDs to send. */
      ids: string[];
      /** Include child chats. */
      withChildren?: boolean }
  /** Apply the previewed chat package on the receiver. Default to adding only new turns (append) for previously received chats. Preserve originals. */
  | { kind: 'transfer-sessions'; computer: string; direction: 'send' | 'import'; packageId: string;
      /** Per-item selection using the preview key and a choice of create, copy, append or skip. */
      choices?: TransferApplyChoice[];
      /** Destination project ID or 'none' for the app's default working directory. Omit for the preview default. */
      projectTarget?: string }
  /** Preview split pane sets and their referenced chats before sending or importing. Pass the resulting packageId to request.transfer-pane-sets. */
  | { kind: 'transfer-pane-sets-inspect'; computer: string; direction: 'send' | 'import';
      /** Set IDs to send. */
      ids: string[] }
  /** Apply the previewed sets on the receiver. Always create new sets without overwriting and skip those exceeding the nine-set limit. Chat rows use the same choices as transfer-sessions. */
  | { kind: 'transfer-pane-sets'; computer: string; direction: 'send' | 'import'; packageId: string;
      /** Use each preview key with create or skip for sets and create, copy, append or skip for chats. */
      choices?: TransferApplyChoice[];
      /** Destination project ID or 'none'. Omit for the preview default. */
      projectTarget?: string }
  /** Undo a copy that overwrote data. computer identifies the overwritten side (remote for send, 'local' for import). */
  | { kind: 'transfer-undo-copy'; computer: string; undoId: string }
  /** Cancel this chat's transfers with that computer before application (packaging, sending or previewed only). Delete temporary packages on both sides. Leave active and completed applications intact. Use transfer-undo-copy for undo. */
  | { kind: 'transfer-cancel'; computer: string;
      /** packageId to cancel. Omit for all transfers between this chat and that computer that have yet to start applying. */
      packageId?: string }
  /** Preview a folder copy again with a different destination without rebuilding or resending the package. Call transfer-folder with the same packageId to apply at the new location. */
  | { kind: 'transfer-folder-retarget'; computer: string; packageId: string;
      /** Absolute destination path inside the receiver's working root. */
      target: string }
  /** Continue reading preview entries truncated by inspect. Pass nextOffset as offset when present. */
  | { kind: 'transfer-preview'; computer: string; packageId: string;
      /** List to read. Defaults to items. Use excluded for exclusions, needsValue for missing values, projects for candidate projects or boards for candidate boards. */
      part?: 'items' | 'excluded' | 'needsValue' | 'projects' | 'boards';
      /** Item offset. Pass nextOffset from the result. */
      offset?: number }
  /** List import candidates on another computer (notes, capture boards, split pane sets, MCP servers, registered project folders and skill folders). Pass id or path to the corresponding inspect action. Find chats via bridge.searchSessions with computer. Narrow query if truncated indicates the result limit omitted entries. */
  | { kind: 'transfer-candidates'; computer: string;
      /** Candidate type (notes, boards for capture boards, pane-sets for split pane sets, mcp for MCP servers, folder for registered project folders, skills for skill folders or themes). */
      itemKind: 'notes' | 'boards' | 'pane-sets' | 'mcp' | 'folder' | 'skills' | 'themes';
      /** Case-insensitive substring of a name or path. */
      query?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number };
