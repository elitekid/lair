import type { RequestSourceFields } from './request-source';
// Session execution and attachment eligibility types and fixed field data.
import type { BoardClipFrameKind } from './board-video';
import type { RequestExecution, SentFrom } from './core-types';
import type { WireText, WireTexts } from './i18n/wire';

/** Maximum attachments per request. */
export const ATTACHMENTS_PER_REQUEST = 16;
/** Cap Session.excludedScenes at 16×8. Enforce on exclusion requests, the only way to grow the list. */
export const EXCLUDED_SCENES_MAX = 128;
/** Shared limit for split pane trees and multi-session send targets. */
export const PANES_MAX = 16;
/** Files per terminal drop on desktop and web, independent of request attachment limits. */
export const TERMINAL_COPIES_PER_DROP = 16;

// result-unknown is no longer produced. Kept because older hosts still send it.
export const SESSION_RUN_BLOCK_CODES = ['foreign', 'restart-required', 'folder', 'engine-retired', 'engine-unknown', 'result-unknown', 'ending', 'storage'] as const;
export type SessionRunBlockCode = typeof SESSION_RUN_BLOCK_CODES[number];

export interface SessionRunBlock {
  /** Block reason category. */
  code: SessionRunBlockCode;
  /** Backend message. */
  text: string;
  /** Optional localization key and arguments. */
  i18n?: WireText;
}

export interface SessionRun {
  /** Reason blocking new submissions and attachments. Otherwise accept requests even during execution. */
  block?: SessionRunBlock;
  /** Whether the actual target engine accepts attachments mid-run. */
  steerFiles: boolean;
  /** Remaining pending attachment slots in the composer. */
  attachSlots: number;
}

// Reading status for documents, project materials and pending attachments.

export type DocKindView = 'pdf' | 'docx' | 'xlsx' | 'csv' | 'text' | 'image' | 'unknown' | 'unsupported';
/** Pending, reading, read, partially read, failed or unsupported. */
export type DocStateName = 'queued' | 'reading' | 'done' | 'partial' | 'failed' | 'unsupported';
/** Source location for chunks and evidence. PDF page, DOCX block, XLSX/CSV sheet and cell range (1-based rows and columns), text line or entire image. */
export type DocLocView =
  | { kind: 'page'; page: number }
  | { kind: 'block'; from: number; to: number }
  | { kind: 'cells'; sheet: string; range: string; row1: number; row2: number; col1: number; col2: number }
  | { kind: 'lines'; from: number; to: number }
  | { kind: 'image' };

/**
 * Transient display status for pending and submitted attachments keyed by ID in Snapshot.documents.attachments,
 * or ProjectSourceView.read for project materials. Cleared on restart while Turn.evidence persists.
 */
export interface DocStateView {
  state: DocStateName;
  kind: DocKindView;
  /** Display key unitI18n falls back to unit. */
  progress?: { done: number; total: number; unit: string; unitI18n?: WireText };
  /** Human-readable unread ranges for partial results. */
  missing: string[];
  /** Display keys parallel to missing, with null for unkeyed items. Fall back to original text on length mismatch. */
  missingI18n?: WireTexts;
  /** Reading notes such as image counts per page or low confidence. */
  notes: string[];
  /** Display keys for notes following missingI18n rules. */
  notesI18n?: WireTexts;
  /** Reason for failed, unsupported or partial status. */
  reason?: string;
  /** Localization key and arguments for app-defined reasons only. Fall back to reason. */
  reasonI18n?: WireText;
  chunkCount?: number;
  charCount?: number;
  pages?: number;
  lines?: number;
  blocks?: number;
  sheets?: Array<{ name: string; rows: number; cols: number }>;
  /** OCR page or image count, mean confidence (0–100) and low-confidence count. */
  ocr?: { units: number; confidence: number; blurry: number };
  /** Returned directly from cache. */
  reused?: boolean;
  cancelled?: boolean;
  finishedAt?: number;
}

/** Connection window upload committed but the session list response failed. Include committed attachment IDs so queued sends wait until they appear in the list. */
export interface AttachConfirmed {
  attachmentIds: string[];
  /** Reason sequential attachment commits failed. attachmentIds includes earlier successes so the UI avoids marking them failed or retrying them. */
  failed?: string;
}

// Session request attachments and mid-run instructions.
export interface Attachment {
  id: string;
  name: string;
  path: string;
  mode: 'reference' | 'copy';
  size: number;
  sha256?: string;
  createdAt: string;
  /** Ordinary video duration in milliseconds from mp4, mov or m4v headers at attachment time. Absent for legacy or unreadable formats. */
  durationMs?: number;
  /** Remote upload ID saved with the attachment to avoid duplicates on repeated confirmation. */
  uploadId?: string;
  /** Video capture scenes share a clipId within each group. Absent for ordinary attachments. */
  scene?: AttachmentScene;
  /** Scene sheet metadata generated only for engine delivery, never persisted (src/backend/clip-sheets.ts). */
  sheet?: AttachmentSheet;
  /** 'ai' identifies AI app action attachments. Missing means user upload for compatibility with older records. */
  origin?: 'ai';
}

/** Scene sheet image metadata. cells follows sheet order with 1-based numbering. */
export interface AttachmentSheet {
  clipId: string;
  durationMs: number;
  video?: string;
  cardId?: string;
  cells: Array<{ number: number; ms: number; kind: BoardClipFrameKind; name: string; path: string }>;
}

/** Video scene group. Each board insertion generates a fresh clipId UUID per card. */
export interface AttachmentScene {
  clipId: string;
  /** Position in the video (ms). */
  ms: number;
  kind: BoardClipFrameKind;
  /** Total video duration (ms). */
  durationMs: number;
  /** Source video card ID at attachment time, absent from older attachments. */
  cardId?: string;
  /** Absolute source video path at attachment time, absent from older attachments. */
  video?: string;
}

// Activity entries.
/** Shared creation, storage validation and truncation limits. chars counts detail characters, items counts detailItemsI18n entries and itemRaw counts raw characters per entry. */
/** Read activity path limit and result file types prioritized before truncation. */
export const ACTIVITY_READ_PATHS_MAX = 20;
export const RESULT_PRIORITY_KINDS: readonly string[] = ['image', 'doc'];
export const ACTIVITY_DETAIL_LIMITS = { chars: 4000, items: 30, itemRaw: 500 } as const;
/** 200 entries of 2,000 characters can reach 400,000. Ordinary requests stay far below 200,000. */
export const TURN_ACTIVITY_DETAIL_LIMIT = 200_000;
/**
 * One engine-reported action during a request.
 * note describes progress, reasoning summarizes reasoning, plan lists steps, command runs a command and file-change records edits.
 * tool covers MCP and dynamic tools, web-search searches the web, image views images, agent represents assistants and notice reports retries, model changes or context compaction.
 */
export interface Activity {
  id: string;
  kind: 'note' | 'reasoning' | 'plan' | 'command' | 'file-change' | 'tool' | 'web-search' | 'image' | 'agent' | 'notice';
  /** Engine interpretation of a command, present only for reads, searches and file listings. */
  action?: 'read' | 'search' | 'list';
  /** First 20 engine-reported file paths for read actions. Count files read by path, falling back to the command title. */
  readPaths?: string[];
  status: 'running' | 'completed' | 'failed' | 'declined';
  /** Single-line title such as the first description line, command, path, tool name or query. */
  title: string;
  /** Localization key and arguments for app notices and progress. Fall back to title. */
  titleI18n?: WireText;
  /** Expanded output, changes, arguments and results, full description or plan steps. */
  detail?: string;
  detailI18n?: WireText;
  /** First 30 logical detail lines. raw holds original text, text the display key and label the untranslated source prefix displayed as "label: text". detail joins raw lines. */
  detailItemsI18n?: Array<{ raw: string; text?: WireText; label?: string }>;
  /** Title or content truncated to fit. */
  truncated?: boolean;
  exitCode?: number;
  durationMs?: number;
  /** Added and deleted lines counted from the full change before truncation. */
  diffStat?: { added: number; removed: number };
  /** Direct search invocation where exit 1 means no matches. Determine once from the original app server command when logging. Absent means no exception. */
  searchExempt?: boolean;
  /** Name of another AI engine CLI invoked to run a model or a registered delegation script. Detect once from the original shell command when logging. Absent otherwise. */
  shellDelegation?: string;
  /** Command title lost trailing content to a length or first-line limit. Older records omit this when unknown. */
  titleCut?: boolean;
  /** Description appeared only in progress. If absent, older records or engines lacking phase data may have included it in the reply. */
  progressOnly?: boolean;
  /** Description ID for the tool's message. Multiple Claude tools can precede one description. Absent for unknown groupings in older records or other engines. */
  noteId?: string;
  /** For question cards, plan handoffs and scheduled restarts, keep preceding text expanded. Fall back to title for older records or engines omitting this flag. */
  asksUser?: boolean;
  /** Image path opened or read by AI for thumbnail previews in progress history. Maximum 4,096 characters. */
  imagePath?: string;
  /** Other session ID referenced by a start notice, used to add a navigation button. */
  sessionId?: string;
  startedAt: string;
  completedAt?: string;
}

export type KeptState = { kind: 'absent' } | { kind: 'file' | 'exec' | 'link'; blob: string; size: number } | { kind: 'skipped'; why: 'tooBig' | 'notFile' | 'limit' | 'unreadable' };
/** path uses '/' relative to slot.dir. before captures first approval in this request and after captures completion if known. blob is the hex SHA-256 of contents. */
export interface KeptEntry { path: string; before: KeptState; after?: KeptState }
export interface KeptFiles { entries: KeptEntry[]; dropped?: number }

/**
 * Request checkpoint with before and after snapshot IDs or reasons for missing snapshots.
 * Freeze the original key and working directory. Overlap includes same-session delegated commands, engine terminals or unverified commands occupying the same scope.
 */
export interface TurnCheckpoint {
  /** Legacy only. Large folder caused the initial snapshot to be skipped. */
  large?: true;
  /** Initial snapshot omitted for a broad directory such as home. The UI uses this category to select guidance. */
  broad?: true;
  /** Legacy files saved just before approved edits in large folders. Read only for undo. */
  kept?: KeptFiles;
  key: string;
  dir: string;
  worktreeId?: string;
  before?: string;
  after?: string;
  beforeMissing?: string;
  afterMissing?: string;
  /** UI localization metadata for existing beforeMissing text. Ignored by decisions and hashing. */
  beforeMissingI18n?: WireText;
  /** UI localization metadata for existing afterMissing text. Ignored by decisions and hashing. */
  afterMissingI18n?: WireText;
  mixed?: true;
  /** Other sessions holding overlapping write access during this request. Legacy records omit this, so absence cannot establish exclusive execution. */
  concurrent?: Array<{ sessionId: string; holdId: string; kind: 'request' | 'command' | 'terminal'; key: string; temporary?: true }>;
  /** More than 50 concurrent entries. Assume additional peers and mark shared as if peers were present. */
  concurrentOverflow?: true;
  /** Completion warning for concurrent edits. both means both engines reported the file, unsure means direct comparison only, command, terminal and temporary lack per-file evidence. paths lists the first 5 absolute paths and more counts the rest. */
  crossEdits?: Array<{ sessionId: string; turnId?: string; title: string; kind: 'both' | 'unsure' | 'command' | 'terminal' | 'temporary'; /** Peer session is temporary regardless of kind. Absent in older records. */ temporary?: true; paths?: string[]; more?: number }>;
  /**
   * For Git folders at initial snapshot time, record HEAD if committed and the path relative to the repository root.
   * Older records lack this data, preventing comparisons with other model runs.
   */
  git?: { head?: string; rel: string };
  /**
   * Determine checkpoint file changes from the final snapshot's before-to-after history. yes means paths changed,
   * no means continuous history without changes. Missing means unknown (missing snapshot, uncertain result, gap or legacy). Includes shell edits beyond Turn.changes.
   */
  changed?: 'yes' | 'no';
  /**
   * Result card files observed once at completion. Directory changes during a request do not prove engine authorship.
   * Already merged with Turn.changes. Build only for continuous records matching this session and request. Otherwise the card uses the engine summary.
   */
  files?: CheckpointFile[];
  /** Number omitted beyond 100 displayed files, without an exact total. */
  filesDropped?: number;
  /** Truncated exclusion manifest prevented verifying some additions or deletions. */
  filesPartial?: true;
  noRestorableChanges?: true;
  restoreNotice?: 'missing' | 'disk' | 'silent';
}

/**
 * Checkpoint change with an absolute path using the working directory spelling at recording time.
 * both appears in engine and checkpoint summaries, observed only in the checkpoint, engine outside checkpoint coverage with engine line counts.
 * Missing added or removed indicates unknown line counts (binary or counting failure).
 */
export interface CheckpointFile {
  path: string;
  kind: 'added' | 'deleted' | 'modified';
  added?: number;
  removed?: number;
  source: 'both' | 'observed' | 'engine';
  /** Direct comparison found a path unreported by this engine. Another concurrent session may have changed it. */
  uncertain?: true;
}

/** Insertion point for mid-run instructions. reply captures the response then and messageId is Claude's chain message ID. */
export interface SteerCut { at: string; reply?: string; messageId?: string }

/** Additional instruction inserted into the running request. */
export interface Steer extends RequestSourceFields {
  id: string;
  text: string;
  createdAt: string;
  /** sending is in transit, accepted acknowledges receipt, delivered confirms insertion into the conversation and unknown indicates no response. */
  status: 'sending' | 'accepted' | 'delivered' | 'unknown';
  /** Delegation IDs for batched results. Leave text empty and rebuild it from delegation records. */
  delivery?: string[];
  /** Whether long delegation results were truncated based on app action availability. Replay this option to display the exact sent content. Legacy records use current settings. */
  deliveryCut?: boolean;
  /** Attachments added with this instruction on supported engines. */
  attachments?: Attachment[];
  /** Topic ID if an AI settings topic chip sent this instruction. */
  settingsTopic?: string;
  /** Kept from the queued item so it can go back to the queue unchanged: whether its result goes to the parent chat, and the engine it named. */
  parentReport?: true;
  execution?: RequestExecution;
  /** Origin recorded per inserted instruction. Absent for legacy entries or delegation result steps. */
  sentFrom?: SentFrom;
  /** Engine insertion point for cancelling only this instruction. Absent if unknown. */
  cut?: SteerCut;
  /** Engine reported cancellation on interruption before inclusion in the reply. Keep status 'accepted' because a new value would break store.ts STEER_STATUS validation, older versions and sync. */
  cancelled?: true;
}
