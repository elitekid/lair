import { join } from 'node:path';
import { writeIoError } from './checkpoint-native';

/** Cancel flag passed to file calls. */
export interface Stop { cancel(): void }

/** One skill to locate (native/agent-tools/skill-find.pruv). kind 0 searches folders, 1 the project chain of cwd, 2 the groups of each folder. */
export interface SkillAsk { kind: number; name: string; folders: string[] }

/** One candidate rule file (native/agent-tools/rule-files.pruv). real is empty when the path cannot be resolved, and when foreign: it resolves to a name that is not text. */
export interface RuleSpot { real: string; file: boolean; size: number; stamp: string; foreign: boolean }

/** Skill copies, skill paths, rule file lookups and browser files (native/agent-tools/skills.pruv, skill-find.pruv, rule-files.pruv, browser-files.pruv). */
export interface FileFailure { code: number; os: number; name: string; path: string }
export interface SkillSlot { dest: string; boundary: string; hash: string; dev: number; ino: number; account: string; codex: boolean }
interface SkillEnv { locale: string; platform: number }
interface SkillReply { issue: FileFailure; slots: SkillSlot[]; folder: string; title: string; state: number }
interface SkillRequest {
  global: boolean; project: string; source: string; absolute: string; staging: string; full: boolean;
  same: string[]; other: string[]; homes: Array<{ home: string; account: string; codex: boolean; extra: boolean }>;
}
interface UploadAsk {
  work: string; paths: string[]; dest: string; platform: number; linux: boolean; nofollow: boolean; limit: number;
}
export interface UploadCandidate { code: number; mode: string; size: number; hash: string; resolved: string }
export interface UploadProgress {
  code: number; index: number; work: string; file: string; real: string; files: string[]; total: number;
  meta: Array<{ size: number; hash: string }>; taken: Array<{ text: string; high: number }>;
}
interface RecordText {
  language: string; title: string; warn: string; prev: string; play: string; next: string;
  texts: string; dropped: string; erased: string; excess: string;
}
interface RecordStep { head: string; tail: string; id: string; reason: string }
/** MCP settings of other tools (native/agent-tools/mcp-import.pruv). The state keeps the parsed servers with their values. */
export interface McpScanState { readonly __mcpScan: unique symbol }
export interface McpScanAsk {
  folder: string; home: string; platform: number; appData: string; xdg: string; copilot: string; cline: string; kiro: string;
  opencodeDir: string; qwenDir: string; sensitive: string[]; claudeFile: string; sharedFile: string; codexConfig: string;
  fileLimit: number; import: boolean;
}
export interface McpFileRow { kind: string; path: string; base: string; link: boolean; problem: number; names: string[]; live: boolean[] }
export interface McpKnownServer { label: string; transport: string; kind: string; name: string; path: string }
interface AgentFiles {
  mcpScanFiles(scan: McpScanState, stop: Stop, ask: McpScanAsk): Promise<McpFileRow[]>;
  mcpScanCodex(scan: McpScanState, stop: Stop, output: string): Promise<number>;
  skillRegister(env: SkillEnv, ask: SkillRequest): Promise<SkillReply>;
  skillVerify(env: SkillEnv, slot: SkillSlot, expected: string, strict: boolean): Promise<SkillReply>;
  skillCommit(env: SkillEnv, items: SkillSlot[]): Promise<SkillReply>;
  skillRollback(env: SkillEnv, items: SkillSlot[]): Promise<FileFailure>;
  skillRoots(paths: string[]): Promise<string[]>;
  skillAccountCopy(env: SkillEnv, home: string, folder: string, staging: string, candidates: SkillSlot[]): Promise<SkillReply>;
  skillRemove(env: SkillEnv, slot: SkillSlot): Promise<FileFailure>;
  skillNames(stop: Stop, targets: Array<{ destPath: string; root: string; folderName: string }>, platform: number): Promise<string[]>;
  skillPaths(stop: Stop, cwd: string, asks: SkillAsk[]): Promise<string[]>;
  skillText(path: string, limit: number): Promise<{ state: number; issue: FileFailure; path: string; name: string; text: string; truncated: boolean }>;
  ruleSpots(paths: string[]): Promise<RuleSpot[]>;
  ruleMarked(paths: string[]): Promise<number>;
  captureWrite(folder: string, full: string, temp: string, data: Buffer, thumb: string, preview: string, small: Buffer): Promise<FileFailure>;
  captureRead(path: string): Promise<Uint8Array | null>;
  browserFolders(root: string, downloads: boolean): Promise<Array<{ path: string; bytes: number; newest: number }>>;
  browserRemove(path: string, downloads: boolean, session: boolean): Promise<FileFailure>;
  uploadCopy(stop: Stop, ask: UploadAsk, previous: UploadProgress, candidates: UploadCandidate[]): Promise<UploadProgress>;
  uploadDiscard(files: string[]): Promise<void>;
  recordHtml(folder: string, steps: RecordStep[], words: RecordText, limit: number): Promise<Uint8Array>;
  PruvCancel: new () => Stop;
}
/** Shared rules and MCP settings (native/agent-tools/rules.pruv, mcp.pruv). */
interface AgentText {
  mcpScanNew(): McpScanState;
  mcpScanArgs(scan: McpScanState): string[];
  mcpScanFinish(scan: McpScanState, keyed: boolean[], servers: McpKnownServer[], labelLimit: number, salt: Buffer): string;
  mcpUrlProblem(url: string): number;
  mcpSlugBase(label: string): string;
  normalizeBody(text: string): string;
  rulesFind(text: string): { code: number; startLine: number; endLine: number; body: string };
  rulesRemove(text: string): { code: number; text: string };
  mcpTables(file: string, path: string, slash: string): { user: string; project: string };
  codexFileNames(file: string): string[];
  mcpNameUsed(claude: string, shared: string, codex: string, path: string, slash: string, name: string): boolean;
  codexTableNames(text: string): string[];
  toolFingerprint(text: string): string;
}

type AgentTools = AgentFiles & AgentText;
const FILES: (keyof AgentFiles)[] = [
  'PruvCancel', 'skillRegister', 'skillVerify', 'skillCommit', 'skillRollback', 'skillRoots',
  'skillAccountCopy', 'skillRemove', 'skillNames', 'skillPaths', 'skillText', 'ruleSpots', 'ruleMarked', 'captureWrite', 'captureRead', 'browserFolders', 'browserRemove',
  'uploadCopy', 'uploadDiscard', 'recordHtml', 'mcpScanFiles', 'mcpScanCodex',
];
const TEXT: (keyof AgentText)[] = ['normalizeBody', 'rulesFind', 'rulesRemove', 'mcpTables', 'codexFileNames', 'mcpNameUsed', 'codexTableNames', 'toolFingerprint', 'mcpScanNew', 'mcpScanArgs', 'mcpScanFinish', 'mcpUrlProblem', 'mcpSlugBase'];

let loaded: AgentTools | undefined;
/** Native agent tools module (native/agent-tools). Throw if missing or incompatible. No TypeScript fallback. */
export function agentTools(): AgentTools {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `agent-tools-${process.platform}-${process.arch}.node`);
  const api: AgentTools = require(file);
  if ([...FILES, ...TEXT].some(name => typeof api[name] !== 'function')) throw new Error(`Invalid agent-tools module ${file}`);
  return loaded = api;
}

export function checkFileError(issue: FileFailure, dest?: string): void {
  if (!issue.code) return;
  const syscall = ['', 'open', 'read', 'write', 'close', 'rename', 'mkdir', 'rmdir', 'realpath', 'lstat', 'scandir', 'chmod', 'mkdtemp', 'copyfile'][issue.code];
  const [path, target] = issue.path.split('\0');
  const error = writeIoError({ os: issue.os, errorName: issue.name }, syscall, path);
  if (issue.code === 13) dest = target;
  if ((issue.code === 5 || issue.code === 13) && dest) {
    error.message += ` -> '${dest}'`;
    Object.assign(error, { dest });
  }
  throw error;
}
