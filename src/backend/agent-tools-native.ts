import { join } from 'node:path';
import { inspect } from 'node:util';
import { writeIoError } from './checkpoint-native';

/** Cancel flag passed to file calls. */
export interface Stop { cancel(): void }
interface ConfirmState { readonly __confirmState: unique symbol }
type ConfirmKind = 'install' | 'force-quit';

/** Search folders (0), cwd ancestors (1), synced groups (2), or plugin installs under one Claude config (3). */
export interface SkillAsk { kind: number; name: string; folders: string[] }

/** Skill copies, skill paths, rule file lookups and browser files (native/agent-tools/skills.pruv, skill-find.pruv, rules.pruv, browser-files.pruv). */
export interface FileFailure { code: number; os: number; name: string; path: string }
export interface SkillSlot { dest: string; boundary: string; hash: string; dev: number; ino: number; account: string; codex: boolean }
export interface StagedSkill { slot: SkillSlot; expected: string }
interface SkillStageReply { issue: FileFailure; staged: StagedSkill[]; preserved: boolean }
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
  appActionCatalog(paths: string[], visible: readonly string[], engines: readonly string[], hidden: readonly string[]): Promise<string>;
  writeCodexConfirmRules(state: ConfirmState, stop: Stop, home: string, key: string, managed: boolean): Promise<FileFailure>;
  mcpScanFiles(scan: McpScanState, stop: Stop, ask: McpScanAsk): Promise<McpFileRow[]>;
  mcpScanCodex(scan: McpScanState, stop: Stop, output: string): Promise<number>;
  skillRegister(env: SkillEnv, ask: SkillRequest): Promise<SkillReply>;
  skillStage(env: SkillEnv, global: boolean, folder: string, items: SkillSlot[], uuids: string[]): Promise<SkillStageReply>;
  skillRestore(staged: StagedSkill[]): Promise<FileFailure>;
  skillCommit(env: SkillEnv, items: SkillSlot[]): Promise<SkillReply>;
  skillRollback(env: SkillEnv, items: SkillSlot[]): Promise<FileFailure>;
  skillAccountCopy(env: SkillEnv, home: string, folder: string, staging: string, candidates: SkillSlot[]): Promise<SkillReply>;
  skillRemove(env: SkillEnv, slot: SkillSlot): Promise<FileFailure>;
  skillNames(stop: Stop, targets: Array<{ destPath: string; root: string; folderName: string }>, platform: number): Promise<string[]>;
  skillPaths(stop: Stop, cwd: string, asks: SkillAsk[]): Promise<string[]>;
  skillText(path: string, limit: number): Promise<{ state: number; issue: FileFailure; path: string; name: string; text: string; truncated: boolean }>;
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
  confirmStateNew(): ConfirmState;
  confirmKind(command: string): ConfirmKind | '';
  mcpScanNew(): McpScanState;
  mcpScanArgs(scan: McpScanState): string[];
  mcpScanFinish(scan: McpScanState, keyed: boolean[], servers: McpKnownServer[], labelLimit: number, salt: Buffer): string;
  mcpUrlProblem(url: string): number;
  mcpSlugBase(label: string): string;
  normalizeBody(text: string): string;
  mcpTables(file: string, path: string, slash: string): { user: string; project: string };
  codexFileNames(file: string): string[];
  mcpNameUsed(claude: string, shared: string, codex: string, path: string, slash: string, name: string): boolean;
  codexTableNames(text: string): string[];
  toolFingerprint(text: string): string;
  /** 1 to 200 UTF-16 units without control characters or line separators. */
  mcpUsableName(name: string): boolean;
  /** Policies and the verdict: 0 none or hidden, 1 allow, 2 ask, 3 deny. */
  mcpToolVerdict(named: boolean, rule: number, same: boolean, fallback: number, confirmWrites: boolean, readOnly: boolean): { verdict: number; changed: boolean; writeConfirm: boolean };
}

type AgentTools = AgentFiles & AgentText;
const FILES: (keyof AgentFiles)[] = [
  'writeCodexConfirmRules', 'appActionCatalog',
  'PruvCancel', 'skillRegister', 'skillStage', 'skillRestore', 'skillCommit', 'skillRollback',
  'skillAccountCopy', 'skillRemove', 'skillNames', 'skillPaths', 'skillText', 'captureWrite', 'captureRead', 'browserFolders', 'browserRemove',
  'uploadCopy', 'uploadDiscard', 'recordHtml', 'mcpScanFiles', 'mcpScanCodex',
];
const TEXT: (keyof AgentText)[] = ['confirmStateNew', 'confirmKind', 'normalizeBody', 'mcpTables', 'codexFileNames', 'mcpNameUsed', 'codexTableNames', 'toolFingerprint', 'mcpScanNew', 'mcpScanArgs', 'mcpScanFinish', 'mcpUrlProblem', 'mcpSlugBase', 'mcpUsableName', 'mcpToolVerdict'];

let loaded: AgentTools | undefined;
/** Native agent tools module (native/agent-tools). Throw if missing or incompatible. No TypeScript fallback. */
export function agentTools(): AgentTools {
  if (loaded) return loaded;
  const file = join(__dirname, '../documents/native', `agent-tools-${process.platform}-${process.arch}.node`);
  const api: AgentTools = require(file);
  if ([...FILES, ...TEXT].some(name => typeof api[name] !== 'function')) throw new Error(`Invalid agent-tools module ${file}`);
  return loaded = api;
}

export function confirmKind(command: string): ConfirmKind | undefined {
  return typeof command === 'string' ? agentTools().confirmKind(command) || undefined : undefined;
}

// N-API permits only one outstanding borrow of an opaque state. One state per home keeps a stalled home from holding up the others.
const confirmLeases = new Map<string, Promise<ConfirmState>>();
export async function writeCodexConfirmRules(codexHome: string, managed: boolean): Promise<boolean> {
  try {
    const api = agentTools();
    const lease = confirmLeases.get(codexHome) ?? Promise.resolve(api.confirmStateNew());
    const result = lease.then(state => api.writeCodexConfirmRules(state, new api.PruvCancel(), codexHome, JSON.stringify(codexHome), managed));
    confirmLeases.set(codexHome, result.then(() => lease, () => lease));
    const issue = await result;
    if (issue.name === 'ERR_INVALID_ARG_VALUE') {
      const value = inspect(issue.path);
      throw new TypeError(`The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received ${value.length > 128 ? value.slice(0, 128) + '...' : value}`);
    }
    checkFileError(issue);
    return true;
  } catch (error) {
    console.error(`Codex 확인 규칙 파일을 쓰지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function checkFileError(issue: FileFailure, dest?: string): void {
  if (!issue.code) return;
  // The last link check before staging carries the path_state error kind in os.
  if (issue.code === 62) throw writeIoError(issue.os, 'lstat', issue.path, true);
  const syscall = ['', 'open', 'read', 'write', 'close', 'rename', 'mkdir', 'rmdir', 'realpath', 'lstat', 'scandir', 'chmod', 'mkdtemp', 'copyfile'][issue.code];
  const [path, target] = issue.path.split('\0');
  const error = writeIoError({ os: issue.os, errorName: issue.name }, syscall, path);
  if (issue.code === 13 || (issue.code === 5 && target !== undefined)) dest = target;
  if ((issue.code === 5 || issue.code === 13) && dest) {
    error.message += ` -> '${dest}'`;
    Object.assign(error, { dest });
  }
  throw error;
}
