// TypeScript bindings for native/checkpoints/{other_tool,other_tool_memory,memory_split}.pruv.
import { checkpoints } from '../checkpoint-native';

interface Stop { cancel(): void }

/** Pruv platform codes: 0 POSIX, 1 macOS, 2 Windows. */
export const platformCode = (platform: NodeJS.Platform): number => (platform === 'win32' ? 2 : platform === 'darwin' ? 1 : 0);

export interface NativeFrontValue { key: string; list: boolean; items: string[]; value: string }
/** bodyUnits is the length of the body, which is always the end of the input. */
export interface NativeFrontSplit { found: boolean; broken: boolean; values: NativeFrontValue[]; bodyUnits: number }
export interface NativeMemoryItem { text: string; section: string; noise: boolean }
export interface NativeMemorySplit { items: NativeMemoryItem[]; dropped: number; more: boolean }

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

export interface NativeMemoryAsk {
  folder: string; home: string; platform: number; claudeHome: string; codexHome: string; autoDir: string;
  claudeNames: string[]; namePrefix: number; qwenHome: string; qwenRuntime: string; qwenNames: string[]; repoBases: string[];
  fileLimit: number; toolLimit: number; entryLimit: number; totalLimit: number; shortLimit: number; itemLimit: number;
}
export interface NativeMemorySource { tool: string; user: boolean; display: string; items: NativeMemoryItem[]; more: boolean; engineReads: boolean }
export interface NativeMemoryStep {
  done: boolean; paths: string[]; sources: NativeMemorySource[]; windsurf: boolean;
  problemTools: string[]; problemDisplays: string[]; problemCodes: number[]; more: boolean;
}
export interface NativeMemory { readonly __omCollector: unique symbol }

interface Native {
  PruvCancel: new () => Stop;
  frontSplit(raw: string): NativeFrontSplit;
  memorySplit(input: string, limit: number): NativeMemorySplit;
  otRulesNew(ask: NativeRulesAsk): NativeRules;
  otRulesStep(state: NativeRules, flag: Stop, allowed: boolean[], sensitive: boolean[]): Promise<NativeRulesStep>;
  memoryBases(flag: Stop, folder: string, home: string, platform: number, depth: number): Promise<{ bases: string[]; repo: number }>;
  memoryFacts(flag: Stop, claudeHome: string, codexHome: string, home: string, forced: string, limit: number): Promise<{ claude: number; codex: number; autoDir: string }>;
  omMemoryNew(ask: NativeMemoryAsk): NativeMemory;
  omMemoryStep(state: NativeMemory, flag: Stop, sensitive: boolean[]): Promise<NativeMemoryStep>;
}

export const migrateNative = () => checkpoints() as unknown as Native;
