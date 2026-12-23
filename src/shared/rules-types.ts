import type { EngineId } from './core-types';
import type { WireText } from './i18n/wire';

/**
 * Rule file read result. realPath resolves links. Large or non-text files return notice without text.
 * Save checks the content SHA-256 in version against the read version. lock explains why editing is disabled.
 */
export interface RuleFileView { path: string; realPath: string; size: number; text?: string; notice?: string; noticeI18n?: WireText; version?: string; editable?: boolean; lock?: string; lockI18n?: WireText }

/** If the rule file changed since reading, return current contents as conflict without writing. */
export type RuleFileSave = { kind: 'saved' | 'conflict'; view: RuleFileView };

/** Common rule scope across this computer or the app working directory. */
export type RuleScope = 'user' | 'workspace';
export const RULE_SCOPES: readonly RuleScope[] = ['user', 'workspace'];
/**
 * Current common rule target. path is the engine path and realPath resolves links or identifies where to create the file.
 * plain has no section, block has an intact app section, drift has external edits and broken indicates an unreadable file or malformed section.
 */
export interface CommonRulesTarget {
  engine: EngineId; path: string; realPath: string; exists: boolean;
  state: 'missing' | 'plain' | 'block' | 'drift' | 'broken' | 'unavailable';
  /** Whether the first write was confirmed. */
  consented: boolean;
  note?: string;
  noteI18n?: WireText;
  /** Externally edited section body shown before import. */
  blockBody?: string;
}
export interface CommonRuleBlock { projectId?: string; imported?: boolean; sourceSessionId?: string; title?: string; text: string; engines: EngineId[]; enabled: boolean }
/** revision increments on each write and defaults to 0 in older settings JSON. Save and undo send the read revision as expectedRevision. */
export interface CommonRulesScopeView { links?: Partial<Record<EngineId, string>>; blocks: CommonRuleBlock[]; text: string; engines: EngineId[]; updatedAt?: string; pending?: boolean; revision: number; targets: CommonRulesTarget[] }
export interface CommonRulesResult {
  engine: EngineId; path: string;
  action: 'created' | 'inserted' | 'updated' | 'removed' | 'same' | 'drift' | 'skipped' | 'none';
  note?: string; noteI18n?: WireText;
}
/** Initial file contents. block contains the entire section to insert. */
export interface CommonRulesConsent { engine: EngineId; path: string; realPath: string; create: boolean; block: string }
export const COMMON_RULE_TITLE_LIMIT = 160;
export const COMMON_RULE_FILE_TEXT_LIMIT = 2_097_152;
export interface NewChatPreview {
  webOff?: boolean;
  projectId?: string; projectPath?: string; temporary?: boolean; memoryOff?: boolean; account?: string; model?: string;
}
export interface InstructionFile {
  path: string; realPath: string; text: string; version: string; scope: RuleScope; linked?: boolean;
  /** Original text for viewing and editing when engine limits or disabled sources omit portions. */
  fileText?: string;
  canTidy?: boolean;
  marked?: string;
  outside?: string;
  omitted?: boolean;
  /** File outside the session working directory, including files found in ancestors such as a home CLAUDE.md even in working directory scope. */
  outsideFolder?: true;
  /** Remote access outside the working directory is disabled for this user-scope or outsideFolder file. Strip text, marked, outside and fileText content and send text as an empty string. */
  withheld?: true;
}
export interface InstructionPreview {
  base: string;
  answer?: string;
  memoryText?: string;
  ruleText?: string;
  sources: InstructionFile[];
  globalPath: string;
  creationPath?: string;
  defaultPath: string;
  link?: string;
  linkEngines?: EngineId[];
  duplicates: Record<RuleScope, number[]>;
  text: string;
  included: Record<RuleScope, number[]>;
  files: string[];
  memories: Array<{ scope: 'global' | 'project' | 'session'; text: string; expiresAt?: string | null }>;
  reused: boolean;
  memoryExcluded: boolean;
  withdrawal?: string;
}
export interface CommonRulesView { preview?: InstructionPreview; scopes: Record<RuleScope, CommonRulesScopeView>; results?: CommonRulesResult[]; consent?: CommonRulesConsent[] }
/** Automatic memory file listing. type and description come from front matter. */
export interface MemoryFileItem { name: string; size: number; modifiedAt: string; type?: string; description?: string }
export interface MemoryFolderView { dir: string; exists: boolean; files: MemoryFileItem[] }
export type MemoryAction =
  | { kind: 'list'; sessionId: string; turnId: string }
  | { kind: 'read'; sessionId: string; turnId: string; name: string;
      /** UTF-16 offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true;
      /** Previous version when continuing. If the current file version differs, return the first page with changed. */
      version?: string }
  | { kind: 'write'; sessionId: string; turnId: string; name: string; version: string; text: string }
  /** Remove the index entry and delete the file only if the version is unchanged. */
  | { kind: 'forget'; sessionId: string; turnId: string; name: string; version: string };
/** Memory results use folder for listing, view for reading, save for writing (as for rules), and forgot (removed index lines) or conflict on version change for forgetting. */
export interface MemoryResult { folder?: MemoryFolderView; view?: RuleFileView; save?: RuleFileSave; forgot?: { name: string; indexLines: number }; conflict?: RuleFileView }

export type CommonRulesAction =
  | { kind: 'read';
      /** Omit for revision and blockCount summaries by scope. Specify to read text at blockIndex in pages. */
      scope?: RuleScope;
      engine?: EngineId; sessionId?: string; newChat?: NewChatPreview;
      /** Zero-based index. Defaults to 0. */
      blockIndex?: number;
      offset?: number; forAi?: true;
      /** Previous revision when continuing. If it changed, start over with changed. */
      revision?: number }
  /** Save the scope's block list without modifying engine files. */
  | { kind: 'save'; scope: RuleScope;
      /** Send the complete ordered list. engines defaults to all engines and enabled defaults to true. */
      blocks?: Array<{ title?: string; text: string; engines?: EngineId[]; enabled?: boolean; projectId?: string }>;
      /** Link a global file. An empty path leaves only files read directly. */
      link?: { engines: EngineId[]; path: string };
      /** Create a global file (null) or edit the revision read earlier. For cleanup, supply keep and blockIndex instead of text. */
      file?: { engine: EngineId; account?: string; path: string; realPath?: string; projectId?: string; version: string | null; text?: string; keep?: 'file' | 'rule'; blockIndex?: number };
      /** For older UIs, supplying text and engines together instead of blocks updates only the first block. */
      text?: string; engines?: EngineId[];
      expectedRevision: number | null };

/** Project instruction filenames. Always show the first two and show others only when present. */
export const CREATABLE_PROJECT_RULES = ['CLAUDE.md', 'AGENTS.md'] as const;
export const PROJECT_RULE_NAMES = [...CREATABLE_PROJECT_RULES, 'CLAUDE.local.md', '.claude/CLAUDE.md', 'AGENTS.override.md'] as const;
export type ProjectRuleName = typeof PROJECT_RULE_NAMES[number];
/** Instruction file entry with its reading engine, size in bytes if present and resolved path for links. */
export interface ProjectRuleItem { name: ProjectRuleName; engine: EngineId; exists: boolean; size?: number; link?: string; problem?: string; problemI18n?: WireText }
export type ProjectRulesAction =
  | { kind: 'list'; projectId: string }
  | { kind: 'read'; projectId: string; name: ProjectRuleName;
      /** UTF-16 offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true;
      /** Previous version when continuing. If the current file version differs, return the first page with changed. */
      version?: string }
  /** Read a missing file as the empty file version. Saving against that version creates it. */
  | { kind: 'write'; projectId: string; name: ProjectRuleName; version: string; text: string };
export interface ProjectRulesResult { files?: ProjectRuleItem[]; view?: RuleFileView; save?: RuleFileSave }
