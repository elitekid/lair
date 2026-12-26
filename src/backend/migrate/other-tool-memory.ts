// Memory file locations for other tools and memory setting checks. Enumeration, reading, section extraction and the settings
// parsing are in native/checkpoints/other_tool_memory.pruv. Never write or delete memories. Return codes for the UI to interpret.
// Engine homes are sensitive. As with user rules, require a regular file without symlinks whose real path stays within the resolved memory folder.
// The resolved memory folder must be inside engine home or outside sensitive locations.
// Official sources for confirmed file-based locations
//   Claude Code uses <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded folder or repo>/memory/*.md (MEMORY.md index and topic files) and autoMemoryDirectory. https://code.claude.com/docs/en/memory
//   Codex uses <CODEX_HOME or ~/.codex>/memories/memory_summary.md, falling back to memories_v2/memory_summary.md. Skip raw_memories and rollout_summaries.
//                https://learn.chatgpt.com/docs/customization/memories , https://raw.githubusercontent.com/openai/codex/main/codex-rs/memories/write/templates/memories/consolidation_v2.md
//   Qwen Code uses <QWEN_HOME or ~/.qwen>/memories/*.md, <runtime>/projects/<folder name>/memory/*.md (QWEN_RUNTIME_DIR, QWEN_HOME, then ~/.qwen), local .qwen/team-memory/*.md and global QWEN.md's ## Qwen Added Memories section.
//                https://qwenlm.github.io/qwen-code-docs/en/users/features/memory/ , https://qwenlm.github.io/qwen-code-docs/en/developers/tools/memory/
//   Gemini CLI uses only ## Gemini Added Memories in ~/.gemini/GEMINI.md and local GEMINI.md. The remaining text belongs to rules.
//                https://geminicli.com/docs/tools/memory/ , https://google-gemini.github.io/gemini-cli/docs/tools/memory.html
//   Grok Build uses ~/.grok/memory/*.md without recursion. https://x.ai/news/grok-build-memory , https://raw.githubusercontent.com/xai-org/grok-build/main/crates/codegen/xai-grok-shell/README.md
//   Windsurf files at ~/.codeium/windsurf/memories/*.pb are binary. Show one notice without reading them. https://www.reddit.com/r/Codeium/comments/1id4ih8/
import { join, resolve } from 'node:path';
import { SHORT_MEMORY_LIMIT } from '../../shared/common-memory';
import { MIGRATE_RUN_LIMITS } from '../../shared/requests/migrate';
import { claudeProjectName, NAME_PREFIX, qwenGlobalDir, qwenProjectName, qwenRuntimeDir } from '../engine-import';
import { migrateNative, platformCode } from './native';
import { ENTRY_LIMIT, GIT_ROOT_DEPTH, READ_TOTAL_LIMIT, RULE_FILE_LIMIT, TOOL_FILES_LIMIT } from './other-tool-rules';

const SETTINGS_LIMIT = 1024 * 1024;

export interface MemoryCollectInput {
  folder: string;
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Claude home (CLAUDE_CONFIG_DIR or ~/.claude) and Codex home (CODEX_HOME or ~/.codex). */
  claudeHome: string;
  codexHome: string;
  /** Is the real path sensitive? */
  sensitive(realPath: string): boolean;
}

/** Memory usage is on, off or unknown if settings could not be read. */
export interface MemoryFacts {
  claude: 'on' | 'off' | 'unknown';
  codex: 'on' | 'off' | 'unknown';
  /** Claude user autoMemoryDirectory as an absolute path with ~/ expanded. */
  autoMemoryDirectory?: string;
}

const STATES = ['on', 'off', 'unknown'] as const;

/** Determine engine memory usage from just two settings files. CLAUDE_CODE_DISABLE_AUTO_MEMORY overrides settings. */
export async function readMemoryFacts(input: Pick<MemoryCollectInput, 'env' | 'home' | 'claudeHome' | 'codexHome'>): Promise<MemoryFacts> {
  const native = migrateNative();
  const facts = await native.memoryFacts(new native.PruvCancel(), input.claudeHome, input.codexHome, input.home, input.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? '', SETTINGS_LIMIT);
  return { claude: STATES[facts.claude]!, codex: STATES[facts.codex]!, ...(facts.autoDir ? { autoMemoryDirectory: facts.autoDir } : {}) };
}

/** Folder names that can be one path component. */
const component = (name: string) => name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);

/**
 * Plan the collection of other tools' memory files without writing. work_memory.pruv reads and splits them, setting more on
 * overflow (40 files per tool, 256 KiB each, 8 MiB total, 2,000 entries inspected).
 * For Claude check both the row folder and Git root (main repository folder for worktrees).
 */
export async function startToolMemories(input: MemoryCollectInput, facts: MemoryFacts) {
  const native = migrateNative();
  const flag = new native.PruvCancel();
  const platform = platformCode(input.platform);
  const { bases, repo } = await native.memoryBases(flag, resolve(input.folder), input.home, platform, GIT_ROOT_DEPTH);
  // Check Qwen team-memory and Gemini GEMINI.md only in the row folder and Git root. Only Claude shares memory with the main worktree.
  const repoBases = bases.slice(0, repo);
  const state = native.omMemoryNew({
    folder: input.folder, home: input.home, platform, claudeHome: input.claudeHome, codexHome: input.codexHome, autoDir: facts.autoMemoryDirectory ?? '',
    claudeNames: [...new Set(bases.map(base => claudeProjectName(base, input.env)))].filter(component), namePrefix: NAME_PREFIX,
    qwenHome: qwenGlobalDir(input.env, input.home), qwenRuntime: qwenRuntimeDir(input.env, input.home),
    qwenNames: [...new Set(repoBases.map(base => qwenProjectName(base, input.platform)))].filter(component), repoBases,
    fileLimit: RULE_FILE_LIMIT, toolLimit: TOOL_FILES_LIMIT, entryLimit: ENTRY_LIMIT, totalLimit: READ_TOTAL_LIMIT,
    shortLimit: SHORT_MEMORY_LIMIT, itemLimit: MIGRATE_RUN_LIMITS.memoryCandidates,
  });
  return { state, flag };
}
