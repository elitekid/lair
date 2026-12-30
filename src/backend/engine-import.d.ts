// Values exchanged with the import helper. Keep execution rules and limits at their source.
import type { Session } from '../shared/contracts';
import type { EngineImportEngine, EngineImportListResult, LastPlan } from '../shared/engine-import';
import type { WorkScanEngineCount, WorkScanView } from '../shared/requests/migrate';

export const IMPORT_LIMITS: Readonly<{
  window: number; exportBytes: number; line: number; turns: number; reply: number;
  total: number; list: number; edge: number; parallel: number; rpcMs: number;
}>;
export const NAME_PREFIX: number;
export type EngineImportErrorCode =
  | 'not-found' | 'codex-unsupported' | 'grok-exists' | 'grok-load-failed' | 'timeout' | 'read-failed' | 'engine-missing';

export class EngineImportError extends Error {
  readonly code: EngineImportErrorCode;
  constructor(code: EngineImportErrorCode, detail?: string, options?: ErrorOptions);
}
/** One registered source. Never send the backend-only absolute home path to the UI. */
export interface ImportSource {
  source: string;
  engine: EngineImportEngine;
  /** Additional account number when kind is account. */
  account?: string;
  home: string;
  kind: 'home' | 'account';
  accountName?: string;
}

/** Settings for launching a one-off Codex app-server. */
export interface CodexRunDeps {
  binary: string;
  env: NodeJS.ProcessEnv;
  args: string[];
}

export type ImportListItem = Omit<EngineImportListResult['items'][number], 'boundSessionId'> & {
  entrypoint?: string;
  origin?: 'lair' | 'other';
};

export interface ExternalTurn {
  prompt: string;
  reply: string;
  createdAt?: string;
  completedAt?: string;
  tools: number;
  clipped?: true;
}

export interface ExternalRecord {
  turns: ExternalTurn[];
  omittedBefore: boolean;
  model?: string;
  title?: string;
  lastPlan?: LastPlan;
}

export interface ImportSourceDeps {
  dataDir: string;
  env: NodeJS.ProcessEnv;
  /** Additional accounts for this engine. */
  accounts(engine: 'claude' | 'codex' | 'agy'): Array<{ id: string; name: string }>;
}

export interface OpencodeRun {
  binary: string;
  /** App temp root for export directories. Clean up on exit or at next startup if anything remains. */
  tempRoot: string;
}

export interface ImportReadOptions {
  signal: AbortSignal;
  codex?: CodexRunDeps;
  opencode?: OpencodeRun;
  env?: NodeJS.ProcessEnv;
}

export interface GrokCopyResult {
  /** Final copy path (Grok directory or agy database). */
  path: string;
  /** Count of names skipped because they were outside the allowlist or were not regular files. */
  skipped: number;
  /** Roll back only this copy even on failure between opening and saving. */
  rollback(): Promise<void>;
}

export function importSources(deps: ImportSourceDeps): ImportSource[];
export function findSource(sources: readonly ImportSource[], source: string): ImportSource | undefined;
export function makeCodexRunDeps(source: ImportSource, dataDir: string): Promise<CodexRunDeps>;
export function listExternal(source: ImportSource, folder: string, options: ImportReadOptions): Promise<ImportListItem[]>;
export function readExternal(source: ImportSource, folder: string, thread: string, options: ImportReadOptions): Promise<ExternalRecord>;
export function boundSessionIndex(sessions: Iterable<Session>, isTemporary: (id: string) => boolean, target?: string): Map<string, string>;
export function boundThreadIndex(sessions: Iterable<Session>, isTemporary: (id: string) => boolean): Set<string>;
export function copyGrokSession(
  source: ImportSource, folder: string, thread: string, targetHome: string, verify: (home: string) => Promise<void>, signal?: AbortSignal,
): Promise<GrokCopyResult>;
export function grokLoadCheck(
  deps: { binary: string; env: NodeJS.ProcessEnv }, home: string, folder: string, thread: string, signal: AbortSignal,
): Promise<void>;
export function removeGrokCopy(targetHome: string, sourceHome: string, folder: string, thread: string): Promise<boolean>;

// Reuse the same path and file checks for discovering existing work and migrating settings.
export function claudeProjectName(folder: string, env: NodeJS.ProcessEnv): string;
export function qwenGlobalDir(env: NodeJS.ProcessEnv, home: string): string;
export function qwenRuntimeDir(env: NodeJS.ProcessEnv, home: string): string;
export function qwenProjectName(folder: string, platform: NodeJS.Platform): string;
export interface CodexScanRow {
  id: string;
  cwd: string;
  ephemeral: boolean;
  updatedAt?: string;
  originator?: string;
  /** Represent every non-string source value as true. */
  source?: string | true;
}
export function scanCodexPages(options: ImportReadOptions & { timeoutMs: number }, onPage: (rows: CodexScanRow[]) => void): Promise<void>;
export function folderKey(folder: string): string;
export function validThread(thread: string): boolean;
export function isoOf(value: unknown): string | undefined;
export function str(value: unknown): string | undefined;
export function record(value: unknown): Record<string, unknown> | undefined;
export function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]>;

// Previous-work scan. Walk steps run on worker threads; rows stay in the native board.
/** Folder counts for the board. A folder may appear repeatedly. */
export interface ScanAdd {
  folder: string;
  count: number;
  moveCount: number;
  approx: boolean;
  /** Count already bound to Lair conversations. */
  lair: number;
  /** Count classified as opened by a person. */
  human: number;
  lastMs?: number;
}
/** Opaque native batch. The board reads the packed folder names and counts directly. */
declare const scanEntries: unique symbol;
export interface ScanAdds { readonly [scanEntries]: readonly ScanAdd[] }
/** One bounded slice of a walk. spent counts entries examined, for the budget. */
export interface ScanSlice { spent: number; done: boolean; names: string[]; adds: ScanAdds }
export interface ScanWalk { step(signal: AbortSignal): Promise<ScanSlice> }
/** A Codex app server thread reduced to the fields counted. */
export interface ScanThread {
  id: string;
  cwd: string;
  ephemeral: boolean;
  time: number;
  originator?: string;
  source?: string;
  /** A source value that is not a string. */
  other: boolean;
}
export interface Scanner {
  handle: unknown;
  /** Newest project folders, one folder, Codex day folders or one day. A day walk can be split into parts. */
  walk(kind: 'folders' | 'folder' | 'days' | 'day', name: string, part?: number, parts?: number): ScanWalk;
  /** Tally app server rows straight into the board. */
  threads(rows: ScanThread[], board: ScanBoard, suggested: Suggested): ScanBatch;
  /** Stop every walk at its next entry. */
  cancel(): void;
}
/** bound holds the engine:thread keys of Lair conversations. */
export function createScanner(engine: EngineImportEngine, home: string, bound: Iterable<string>): Scanner;
/** agy and OpenCode databases, counted by folder. count is the number of rows read. */
export function scanRows(
  source: ImportSource, scanner: Scanner, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<{ count: number; adds: ScanAdds }>;

export interface ScanRepo { key: string; root: string; name: string }
export interface ScanFacts { other?: 'unknown' | 'temporary' | 'missing'; branch?: string; repo?: ScanRepo }
/** Classify a folder and read the .git directly inside it. roots are the resolved temporary folders. */
export function inspectFolder(folder: string, roots: readonly string[], signal?: AbortSignal): Promise<ScanFacts>;
export function readScanGuides(home: string, kiroHome: string): Promise<{ kiro: boolean; folders: string[] }>;

export interface ScanRow {
  id: string;
  folder: string;
  name: string;
  lastMs?: number;
  engines: WorkScanEngineCount[];
  moveCount: number;
  lairCount: number;
  branch?: string;
  repo?: ScanRepo;
  other?: 'unknown' | 'temporary' | 'missing' | 'automated';
  broad?: true;
}
export interface ScanPage { rows: ScanRow[]; end: number; more: boolean; total: number; folded: number }
/** New lines to inspect and the totals after a batch. conversations is absent when nothing was added. */
export interface ScanBatch { fresh: number[]; folders: number; conversations?: number }
export interface ScanBoard {
  addAll(engine: EngineImportEngine, adds: ScanAdds, suggested: Suggested): ScanBatch;
  inspected(line: number, other: string | undefined, branch: string | undefined, repo: ScanRepo | undefined, broad: boolean, suggested: Suggested): void;
  folderOf(line: number): string;
  moveTotals(): Pick<WorkScanView, 'moveCount' | 'moveFolders' | 'moveApprox'>;
  page(offset: number): ScanPage;
  mainPage(offset: number): ScanPage;
  /** The row after inspection only. */
  lineOf(id: number): ScanRow | null;
}
export function createScanBoard(): ScanBoard;
/** Folders suggested as projects, by comparison key, oldest evicted first. */
export interface Suggested { remember(folder: string): void; has(folder: string): boolean }
export function createSuggested(): Suggested;
/** Read the native addon off the main thread ahead of its first use. */
export function warmReader(): Promise<void>;
