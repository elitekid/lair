// TypeScript bindings for native/checkpoints/{other_tool,other_tool_memory,memory_split,checkup*}.pruv.
import { checkpoints } from '../checkpoint-native';

interface Stop { cancel(): void }

/** Pruv platform codes: 0 POSIX, 1 macOS, 2 Windows. */
export const platformCode = (platform: NodeJS.Platform): number => (platform === 'win32' ? 2 : platform === 'darwin' ? 1 : 0);


export interface NativeRulePlace { tool: string; judge: string; shape: number; suffix: string[]; depth: number; base: string; path: string }
export interface NativeRulesAsk {
  folder: string; home: string; platform: number; places: NativeRulePlace[]; hasAllowed: boolean;
  fileLimit: number; toolLimit: number; entryLimit: number; totalLimit: number; gitDepth: number;
}
export interface NativeRuleFile {
  tool: string; user: boolean; path: string; base: string; rel: string; judge: string; mode: string; link: boolean;
  size: number; problem: number; text: string; hasText: boolean;
}
export interface NativeRulesStep { done: boolean; paths: string[]; checks: boolean[]; files: NativeRuleFile[]; problemTools: string[]; problemPaths: string[]; more: boolean }
export interface NativeRules { readonly __otRules: unique symbol }
export interface NativeRuleBlock { text: string; engines: string[]; enabled: boolean; project: string; hasProject: boolean }
export interface NativeRuleMember { engine: string; path: string; real: string; hasReal: boolean; present: boolean; state: string; consented: boolean }
/** Local file presence includes dangling links. above: 0 none, 1 AGENTS.md, 2 CLAUDE.md found by the OpenCode ancestor lookup. */
export interface NativeRuleHas { agents: boolean; extra: boolean; claude: boolean; nested: boolean; qwen: boolean; local: boolean; above: number }
export interface NativeRulePlanAsk {
  folder: string; home: string; platform: number; salt: string; engines: string[]; claudeOn: boolean; codexOn: boolean;
  commonOn: boolean; revision: number; blocks: NativeRuleBlock[]; members: NativeRuleMember[];
  has: NativeRuleHas; claudeAbove: boolean; linked: boolean; claudeChanged: boolean; agentsShadowed: boolean; codexUnread: boolean; codexAbove: number;
  fileLimit: number; codexLimit: number; itemLimit: number; scopeLimit: number; detailLimit: number;
  fileNames: string[]; filePrefixes: string[]; dirFragments: string[]; dirPrefixes: string[];
  previewKey: string; hasPreview: boolean; wantBody: boolean; keep: boolean;
}
/** op: 0 unchanged, 1 append the body with a source comment, 2 append the line, 3 keep only the line and the managed block. */
export interface NativeRuleWrite {
  path: string; display: string; action: string; addedLines: number; removedLines: number; present: boolean; version: string; hasVersion: boolean;
  op: number; from: string; hasFrom: boolean; line: string; before: string; after: string;
}
export interface NativeRulePlan {
  key: string; kind: string; tool: string; scope: string; display: string; verdict: string; refused: string; condition: string; detail: string;
  size: number; lines: number; excerpt: string; notes: Array<{ code: string; count: number }>; writes: NativeRuleWrite[];
  hasCommon: boolean; commonAdded: number; group: string; sourceEngine: string; added: string; body: string; commonAfter: string; covered: string[];
}
/** ran is false when the folder itself cannot be resolved. paths holds two entries per target. */
export interface NativeRulePaths { ran: boolean; paths: string[]; checks: boolean[] }
export interface NativeRulePlanResult { plans: NativeRulePlan[]; problems: Array<{ tool: string; display: string }>; failed: string }
export interface NativeRulePlanner { readonly __wrState: unique symbol }

export interface NativeMemoryAsk {
  folder: string; home: string; platform: number; claudeHome: string; codexHome: string; autoDir: string;
  claudeNames: string[]; namePrefix: number; qwenHome: string; qwenRuntime: string; qwenNames: string[]; repoBases: string[];
  fileLimit: number; toolLimit: number; entryLimit: number; totalLimit: number; shortLimit: number; itemLimit: number;
}
export interface NativeMemory { readonly __omCollector: unique symbol }

export interface NativeMemoryOwner { owner: string; text: string; counted: boolean; chars: number }
export interface NativeMemoryCandidateAsk {
  salt: string; claude: boolean; codex: boolean; qwen: boolean; grok: boolean; claudeState: number; codexState: number;
  project: string; hasProject: boolean; memories: NativeMemoryOwner[]; projects: Array<{ id: string; name: string }>; shortLimit: number; limit: number;
}
export interface NativeMemoryCandidate {
  key: string; text: string; chars: number; tool: string; app: string; display: string; section: string; state: number;
  group: number; usedBy: string; usedUnknown: string; hidden: boolean; link: boolean; inProject: boolean;
}
export interface NativeMemoryRow {
  done: boolean; paths: string[]; candidates: NativeMemoryCandidate[]; scopes: Array<{ project: string; name: string; used: number }>;
  tools: Array<{ tool: string; count: number; ready: number; inUse: number }>; pending: number; inUse: number;
  windsurf: boolean; problems: number; truncated: boolean; dropped: number;
}
export interface NativeMemoryApplyItem {
  key: string; found: boolean; hasText: boolean; text: string; project: boolean; owner: string; confirm: boolean; sensitive: boolean;
}
export interface NativeMemoryAction {
  op: number; at: number; seq: number; code: string; results: Array<{ key: string; result: string; code: string; memory: string }>;
  wrote: boolean; ran: boolean; inserted: number;
}
export interface NativeMemoryApply { readonly __wmApply: unique symbol }

export interface NativeRuleRun { readonly __wrRun: unique symbol }
export interface NativeRuleRef { key: string; display: string; tool: string; lost: boolean }
export interface NativeRuleAction {
  op: number; path: string; version: string; hasVersion: boolean; next: string; hasNext: boolean; seq: number; pairs: number[];
  shared: boolean; title: string; act: string; sources: NativeRuleRef[]; outcome: string; code: string; target: string; detail: boolean;
  blocks: Array<{ engines: string[]; text: string }>;
  results: Array<{ key: string; result: string; code: string; lost: boolean; writes: string[] }>; ran: boolean; inserted: number;
}

export interface NativeCheckEngine {
  name: string; walk: number; files: string[]; first: boolean; fallback: string[]; folders: string[]; rootOnly: string[];
  hasLimit: boolean; limit: number; hasHome: boolean; home: string; homeFiles: string[]; homeFolders: string[]; homeFirst: boolean;
}
export interface NativeExtLoc { kind: number; label: string; rel: string; user: boolean; base: number; shape: number; walk: number; account: string }
export interface NativeExtReader { loc: number; engine: string; state: string; why: string; hasParent: boolean; parentState: string; parentWhy: string }
export interface NativeCheckAsk {
  mode: number; folder: string; platform: number; line: string[]; engines: NativeCheckEngine[];
  claudeHome: string; codexHome: string; userHome: string; keys: string[]; fresh: string[]; hasFresh: boolean;
  textLimit: number; ruleLimit: number; codexLimit: number; claudeNames: string[]; claudeFailed: boolean;
  opencodeHome: string; qwenHome: string; locs: NativeExtLoc[]; readers: NativeExtReader[]; sortedLine: string[]; safe: boolean; skillsOff: string[];
}
export interface NativeCheckFile {
  key: string; user: boolean; path: string; display: string; above: boolean; inFolder: boolean; link: boolean; problem: number;
  hasSize: boolean; size: number; verdict: number; states: number[]; home: string;
}
export interface NativeExtLine {
  key: string; kind: string; user: boolean; path: string; display: string; above: boolean; link: boolean; count: number; countMore: boolean;
  names: string[]; problem: string; account: string; verdict: string; states: string[]; whys: string[];
}
export interface NativeCheckOut {
  problem: number; needFresh: boolean; mode: number; files: NativeCheckFile[]; filesMore: number; verdicts: number[];
  claudeFailed: boolean; claudeServers: number; codexState: number; codexText: string;
  agents: boolean; overrideFile: boolean; claude: boolean; nested: boolean; local: boolean; qwen: boolean; opencodeAbove: number;
  claudeAbove: boolean; linked: boolean; agentsClaude: number; codexAbove: number; extras: NativeExtLine[]; extrasMore: number;
}
export interface NativeClaudeNames {
  state: number; unchanged: boolean; mtime: number; size: number; user: string[]; projects: string[]; names: string[]; ends: number[];
}

export interface NativeUndoItem {
  seq: number; file: boolean; link: boolean; hasPath: boolean; existed: boolean; undoing: boolean; afterHash: string;
  beforeHash: string; hasBefore: boolean; hasAfterRev: boolean; afterRev: number; beforeRev: number; sources: number[]; pairs: number[];
}
export interface NativeUndoAction { op: number; item: number; hash: string; code: string; mark: number; undoing: boolean; undone: number; skipped: number }
export interface NativeUndoRules { readonly __wuRules: unique symbol }
export interface NativeUndoRow { kind: string; created: boolean; undone: boolean; gone: boolean }

interface Native {
  PruvCancel: new () => Stop;
  cwCheck(flag: Stop, ask: NativeCheckAsk): Promise<NativeCheckOut>;
  cwFolderState(flag: Stop, folder: string, platform: number, keys: string[]): Promise<number>;
  cwFolderFiles(flag: Stop, folder: string): Promise<{ paths: string[]; rels: string[] }>;
  cwClaudeNames(flag: Stop, path: string, cached: boolean, mtime: number, size: number): Promise<NativeClaudeNames>;
  cwOutside(text: string): string;
  cwAgentsLink(text: string, rel: string): boolean;
  otRulesNew(ask: NativeRulesAsk): NativeRules;
  otRulesStep(state: NativeRules, flag: Stop, allowed: boolean[], sensitive: boolean[]): Promise<NativeRulesStep>;
  wrNew(): NativeRulePlanner;
  wrGather(state: NativeRulePlanner, flag: Stop, ask: NativeRulePlanAsk, project: boolean): Promise<NativeRulePaths>;
  wrPlan(state: NativeRulePlanner, flag: Stop, ask: NativeRulePlanAsk, files: NativeRuleFile[], problemTools: string[], problemPaths: string[], allowed: boolean[], sensitive: boolean[]): Promise<NativeRulePlanResult>;
  wrApplyStart(state: NativeRulePlanner, keys: string[], requested: string[], enabled: string[]): NativeRuleRun;
  wrApplyFirst(run: NativeRuleRun): NativeRuleAction;
  wrApplyRead(run: NativeRuleRun, present: boolean, real: boolean, size: number, hash: string, text: string, textOk: boolean, bom: boolean, limit: number): NativeRuleAction;
  wrApplyCommon(run: NativeRuleRun, status: number, revision: number, planned: number, blocks: Array<{ text: string; project: string; hasProject: boolean }>, enabled: string[], item: number, scope: number): NativeRuleAction;
  wrApplyNext(run: NativeRuleRun, status: number): NativeRuleAction;
  memoryBases(flag: Stop, folder: string, home: string, platform: number, depth: number): Promise<{ bases: string[]; repo: number }>;
  memoryFacts(flag: Stop, claudeHome: string, codexHome: string, home: string, forced: string, limit: number): Promise<{ claude: number; codex: number; autoDir: string }>;
  omMemoryNew(ask: NativeMemoryAsk): NativeMemory;
  wmRow(state: NativeMemory, flag: Stop, sensitive: boolean[], ask: NativeMemoryCandidateAsk): Promise<NativeMemoryRow>;
  wmScopes(ask: NativeMemoryCandidateAsk): NativeMemoryRow['scopes'];
  wmPaste(app: string, text: string, pasteLimit: number, ask: NativeMemoryCandidateAsk): NativeMemoryRow;
  wmPasteItems(salt: string, app: string, text: string, pasteLimit: number, limit: number): Array<{ key: string; text: string; section: string; noise: boolean }>;
  wmApplyNew(items: NativeMemoryApplyItem[], projects: string[], shortLimit: number): NativeMemoryApply;
  wmApplyNext(state: NativeMemoryApply, status: number, value: string): NativeMemoryAction;
  wuRulesStart(items: NativeUndoItem[], judgeOnly: boolean): NativeUndoRules;
  wuRulesNext(state: NativeUndoRules, status: number, revision: number, hash: string, matches: boolean): NativeUndoAction;
  wuRulesVerdicts(state: NativeUndoRules): Array<{ seq: number; code: string }>;
  wuOutside(now: string, before: string): number;
  wuSelect(rows: NativeUndoRow[], preview: boolean): { ordered: number[]; rules: number[] };
  wuPreviewOrder(rows: Array<{ kind: string; skip: boolean }>): { order: number[]; undo: number[]; skip: number[] };
  wuJudge(kind: number, stage: number, answer: number): number;
}

export const migrateNative = () => checkpoints() as unknown as Native;
