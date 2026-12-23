// Rule files read by each engine. This table contains data and types only. work-checkup.ts evaluates them.
// Record<EngineId, ...> makes tsc flag missing engines. Official sources follow.
//   Claude   https://code.claude.com/docs/en/memory
//   Codex    https://learn.chatgpt.com/docs/agent-configuration/agents-md
//   Grok     https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/README.md
//   agy      https://antigravity.google/docs/customization-discovery?tab=cli
//   OpenCode https://opencode.ai/docs/rules/
//            https://raw.githubusercontent.com/anomalyco/opencode/v1.19.5/packages/opencode/src/session/instruction.ts
//            OpenCode searches up to the worktree and skips CLAUDE.md if AGENTS.md exists. Outside Git it searches to the filesystem root, but the table checks only the current folder.
//   Kiro     https://kiro.dev/docs/steering/
//   Qwen     https://qwenlm.github.io/qwen-code-docs/en/users/features/memory/
//            Qwen 0.24.7 and 0.26.7 read both QWEN.md and AGENTS.md up to the Git root and skip CLAUDE.md and GEMINI.md.
//            Version 0.26.7 stops at the Git root as modeled here. Version 0.24.7 searches higher. Both read .qwen/QWEN.local.md only at the root.
//            The per-folder lookup in this table cannot express that subfolders are skipped for this file.
import type { EngineId } from '../../shared/core-types';
import { COMMON_RULES_LIMIT } from '../common-rules';

/**
 * Folder search scope.
 * root searches to the filesystem root, git to the Git root (current folder only outside Git), and folder only in the current folder.
 */
export type RuleWalk = 'root' | 'git' | 'folder';

/** For files of the same kind in one folder, all reads every file and first reads the first in table order, shadowing the rest. */
export type RulePick = 'all' | 'first';

/** User rules under engine home. dir is relative to engine home with / separators. */
export interface EngineHomeRules {
  files: readonly string[];
  /** Rules directory under home, searched recursively. */
  folders: readonly string[];
  pick: RulePick;
}

export interface EngineRuleFiles {
  walk: RuleWalk;
  /** Files per folder in priority order, relative to that folder with / separators. */
  files: readonly string[];
  pick: RulePick;
  /** Fallback files used only if none of the above exist here or in searched ancestors (empty list if absent). */
  fallback: readonly string[];
  /** Rule directories containing .md files, checked only here and at the Git root. */
  ruleFolders: readonly string[];
  /** Engine home rules, or undefined if absent. */
  home?: EngineHomeRules;
  /** Entries in files and ruleFolders read only at the Git root (current folder outside Git). */
  rootOnly?: readonly string[];
  /** Combined byte limit for the first file per folder starting at the Git root. Files beyond it may be skipped. Omit for unlimited reads. */
  combinedLimit?: number;
}

export const ENGINE_RULE_FILES: Record<EngineId, EngineRuleFiles> = {
  claude: {
    walk: 'root',
    files: ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'],
    pick: 'all',
    fallback: ['AGENTS.md', '.claude/AGENTS.md'],
    ruleFolders: ['.claude/rules'],
    home: { files: ['CLAUDE.md'], folders: ['rules'], pick: 'all' },
  },
  codex: {
    walk: 'git',
    files: ['AGENTS.override.md', 'AGENTS.md'],
    pick: 'first',
    fallback: [],
    ruleFolders: [],
    home: { files: ['AGENTS.override.md', 'AGENTS.md'], folders: [], pick: 'first' },
    combinedLimit: COMMON_RULES_LIMIT,
  },
  grok: {
    walk: 'git',
    files: ['AGENTS.md', 'Agents.md', 'AGENT.md', 'CLAUDE.md', 'Claude.md', '.claude/CLAUDE.md'],
    pick: 'all',
    fallback: [],
    ruleFolders: [],
  },
  agy: {
    walk: 'git',
    files: ['AGENTS.md', 'GEMINI.md', '.agents/AGENTS.md', '.agents/GEMINI.md'],
    pick: 'all',
    fallback: [],
    ruleFolders: ['.agents/rules'],
  },
  opencode: {
    walk: 'git',
    files: ['AGENTS.md'],
    pick: 'all',
    fallback: ['CLAUDE.md'],
    ruleFolders: [],
    home: { files: ['AGENTS.md'], folders: [], pick: 'first' },
  },
  kiro: {
    walk: 'folder',
    files: ['AGENTS.md'],
    pick: 'all',
    fallback: [],
    ruleFolders: ['.kiro/steering'],
    home: { files: ['AGENTS.md'], folders: ['steering'], pick: 'all' },
  },
  qwen: {
    walk: 'git',
    files: ['QWEN.md', 'AGENTS.md', '.qwen/QWEN.local.md'],
    pick: 'all',
    fallback: [],
    ruleFolders: ['.qwen/rules'],
    rootOnly: ['.qwen/QWEN.local.md', '.qwen/rules'],
    home: { files: ['QWEN.md', 'AGENTS.md'], folders: ['rules'], pick: 'all' },
  },
  // The next three entries are provisional. Include only widely known files without assuming confirmed support from documentation or testing.
  gemini: {
    walk: 'git',
    files: ['GEMINI.md'],
    pick: 'all',
    fallback: [],
    ruleFolders: [],
  },
  copilot: {
    walk: 'git',
    files: ['AGENTS.md', '.github/copilot-instructions.md'],
    pick: 'all',
    fallback: [],
    ruleFolders: [],
  },
  cursor: {
    walk: 'git',
    files: ['AGENTS.md'],
    pick: 'all',
    fallback: [],
    ruleFolders: ['.cursor/rules'],
  },
};
