// Engine locations for skills, commands, subagents and hooks. Only data and types belong here. native/checkpoints/checkup_extras.pruv evaluates them.
// Official sources
//   Claude  https://code.claude.com/docs/en/skills
//           https://code.claude.com/docs/en/sub-agents
//           https://code.claude.com/docs/en/hooks
//           https://code.claude.com/docs/en/settings
//           https://code.claude.com/docs/en/permissions
//   Codex   https://learn.chatgpt.com/docs/build-skills
//           https://learn.chatgpt.com/docs/hooks
//           https://learn.chatgpt.com/docs/custom-prompts
//           https://learn.chatgpt.com/docs/agent-configuration/subagents
//   Grok    https://raw.githubusercontent.com/xai-org/grok-build/main/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md
//           https://docs.x.ai/build/features/hooks
//           https://docs.x.ai/build/features/subagents
//   OpenCode https://opencode.ai/docs/skills/
//           https://opencode.ai/docs/commands/
//           https://opencode.ai/docs/agents/
//           https://raw.githubusercontent.com/anomalyco/opencode/v1.19.5/packages/opencode/src/skill/index.ts
//   Qwen    https://qwenlm.github.io/qwen-code-docs/en/users/features/commands/
//           https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/
//           Tests with Qwen 0.24.7 and 0.26.7 show that project .qwen/skills, .agents/skills and .qwen/commands
//           are read only in the starting folder, without Git root discovery. reader.parent excludes repo ancestors. Qwen reads all three paths under home.
//           It skips .claude/skills and reads user hooks from settings.json hooks. Project hooks are uncertain (trust) because 0.26.7 requires explicit trust.
// EXT_ENGINE_ORDER uses Record<EngineImportEngine, ...> so tsc flags missing engines.
import type { EngineImportEngine } from '../../shared/engine-import';
import type { CheckupExtKind, CheckupExtState, CheckupExtWhy } from '../../shared/requests/migrate';

/** Engine order for UI chips. Record enforces coverage when engines are added. */
export const EXT_ENGINE_ORDER: Record<EngineImportEngine, number> = { claude: 0, codex: 1, grok: 2, opencode: 3, qwen: 4, agy: 5 };

/** Layouts include skill folders, recursive .md, single-level .md/.toml/.json, Claude settings JSON, Codex hooks.json and config.toml. */
export type ExtShape = 'skill-dirs' | 'md-tree' | 'md-flat' | 'toml-flat' | 'json-flat' | 'claude-settings' | 'codex-hooks-json' | 'codex-config';

/** repo searches up to the Git root (current folder only outside Git), folder stays local, claude-local checks Claude local settings folders root first. */
export type ExtWalk = 'repo' | 'folder' | 'claude-local';

/** User path bases include Claude home, Codex home, the home folder, OpenCode config and the global Qwen folder. */
export type ExtBase = 'claude-home' | 'codex-home' | 'home' | 'opencode-config' | 'qwen-home';

export interface ExtReader {
  state: CheckupExtState;
  why?: CheckupExtWhy;
  /** Verdict for locations found in ancestor folders. */
  parent?: { state: CheckupExtState; why: CheckupExtWhy };
}

export interface ExtLocation {
  kind: CheckupExtKind;
  /** Path relative to the base folder using / separators. */
  rel: string;
  scope: 'project' | 'user';
  /** User scope base folder (absent for project scope). */
  base?: ExtBase;
  shape: ExtShape;
  walk: ExtWalk;
  /** Inside this engine's account folder, so additional accounts do not inherit it. */
  accountBound?: EngineImportEngine;
  /** Readers and verdicts. Unlisted engines skip this location. */
  readers: Partial<Record<EngineImportEngine, ExtReader>>;
}

const grokTrust: ExtReader = { state: 'unknown', why: 'trust' };
const grokHome: ExtReader = { state: 'unknown', why: 'app-home' };
const grokHookOff: ExtReader = { state: 'unread', why: 'app-off' };
const codexTrust: ExtReader = { state: 'unknown', why: 'trust' };
const codexLegacy: ExtReader = { state: 'unknown', why: 'legacy' };
const claudeReads: ExtReader = { state: 'reads' };
const opencodeReads: ExtReader = { state: 'reads' };
const qwenReads: ExtReader = { state: 'reads' };
/** Qwen reads only the starting folder and skips locations found in ancestors. */
const qwenFolderOnly: ExtReader = { state: 'reads', parent: { state: 'unread', why: 'parent' } };

export const EXT_LOCATIONS: readonly ExtLocation[] = [
  // Project skills
  { kind: 'skill', rel: '.claude/skills', scope: 'project', shape: 'skill-dirs', walk: 'repo', readers: { claude: claudeReads, grok: grokTrust, opencode: opencodeReads } },
  { kind: 'skill', rel: '.agents/skills', scope: 'project', shape: 'skill-dirs', walk: 'repo', readers: { codex: { state: 'reads' }, grok: grokTrust, opencode: opencodeReads, qwen: qwenFolderOnly } },
  { kind: 'skill', rel: '.qwen/skills', scope: 'project', shape: 'skill-dirs', walk: 'folder', readers: { qwen: qwenReads } },
  { kind: 'skill', rel: '.grok/skills', scope: 'project', shape: 'skill-dirs', walk: 'repo', readers: { grok: grokTrust } },
  { kind: 'skill', rel: '.opencode/skills', scope: 'project', shape: 'skill-dirs', walk: 'repo', readers: { opencode: opencodeReads } },
  // Project commands
  { kind: 'command', rel: '.claude/commands', scope: 'project', shape: 'md-tree', walk: 'repo', readers: { claude: { state: 'reads', parent: { state: 'unknown', why: 'parent' } }, grok: grokTrust } },
  { kind: 'command', rel: '.agents/commands', scope: 'project', shape: 'md-flat', walk: 'repo', readers: { grok: grokTrust } },
  { kind: 'command', rel: '.grok/commands', scope: 'project', shape: 'md-flat', walk: 'repo', readers: { grok: grokTrust } },
  { kind: 'command', rel: '.opencode/commands', scope: 'project', shape: 'md-tree', walk: 'repo', readers: { opencode: opencodeReads } },
  { kind: 'command', rel: '.qwen/commands', scope: 'project', shape: 'md-tree', walk: 'folder', readers: { qwen: qwenReads } },
  // Project subagents
  { kind: 'agent', rel: '.claude/agents', scope: 'project', shape: 'md-tree', walk: 'repo', readers: { claude: claudeReads, grok: grokTrust } },
  { kind: 'agent', rel: '.codex/agents', scope: 'project', shape: 'toml-flat', walk: 'repo', readers: { codex: codexTrust } },
  { kind: 'agent', rel: '.grok/agents', scope: 'project', shape: 'md-flat', walk: 'repo', readers: { grok: grokTrust } },
  { kind: 'agent', rel: '.opencode/agents', scope: 'project', shape: 'md-tree', walk: 'repo', readers: { opencode: opencodeReads } },
  { kind: 'agent', rel: '.qwen/agents', scope: 'project', shape: 'md-flat', walk: 'folder', readers: { qwen: qwenReads } },
  // Project hooks
  { kind: 'hook', rel: '.claude/settings.json', scope: 'project', shape: 'claude-settings', walk: 'folder', readers: { claude: claudeReads, grok: grokHookOff } },
  { kind: 'hook', rel: '.claude/settings.local.json', scope: 'project', shape: 'claude-settings', walk: 'claude-local', readers: { claude: claudeReads, grok: grokHookOff } },
  { kind: 'hook', rel: '.codex/hooks.json', scope: 'project', shape: 'codex-hooks-json', walk: 'repo', readers: { codex: codexTrust } },
  { kind: 'hook', rel: '.codex/config.toml', scope: 'project', shape: 'codex-config', walk: 'repo', readers: { codex: codexTrust } },
  { kind: 'hook', rel: '.grok/hooks', scope: 'project', shape: 'json-flat', walk: 'repo', readers: { grok: grokTrust } },
  { kind: 'hook', rel: '.qwen/settings.json', scope: 'project', shape: 'claude-settings', walk: 'folder', readers: { qwen: { state: 'unknown', why: 'trust' } } },

  // User scope, Claude home (account folder)
  { kind: 'skill', rel: 'skills', scope: 'user', base: 'claude-home', shape: 'skill-dirs', walk: 'folder', accountBound: 'claude', readers: { claude: claudeReads, grok: grokHome } },
  { kind: 'command', rel: 'commands', scope: 'user', base: 'claude-home', shape: 'md-tree', walk: 'folder', accountBound: 'claude', readers: { claude: claudeReads, grok: grokHome } },
  { kind: 'agent', rel: 'agents', scope: 'user', base: 'claude-home', shape: 'md-tree', walk: 'folder', accountBound: 'claude', readers: { claude: claudeReads, grok: grokHome } },
  { kind: 'hook', rel: 'settings.json', scope: 'user', base: 'claude-home', shape: 'claude-settings', walk: 'folder', accountBound: 'claude', readers: { claude: claudeReads, grok: grokHookOff } },
  // OpenCode reads ~/.claude/skills regardless of CLAUDE_CONFIG_DIR. With the default Claude home the check merges both paths into one row.
  { kind: 'skill', rel: '.claude/skills', scope: 'user', base: 'home', shape: 'skill-dirs', walk: 'folder', readers: { opencode: opencodeReads } },
  // Shared user folder ~/.agents outside account directories
  { kind: 'skill', rel: '.agents/skills', scope: 'user', base: 'home', shape: 'skill-dirs', walk: 'folder', readers: { codex: { state: 'reads' }, grok: grokHome, opencode: opencodeReads, qwen: qwenReads } },
  { kind: 'command', rel: '.agents/commands', scope: 'user', base: 'home', shape: 'md-flat', walk: 'folder', readers: { grok: grokHome } },
  // User scope, Codex home (account folder)
  { kind: 'agent', rel: 'agents', scope: 'user', base: 'codex-home', shape: 'toml-flat', walk: 'folder', accountBound: 'codex', readers: { codex: { state: 'reads' } } },
  { kind: 'hook', rel: 'hooks.json', scope: 'user', base: 'codex-home', shape: 'codex-hooks-json', walk: 'folder', accountBound: 'codex', readers: { codex: codexTrust } },
  { kind: 'hook', rel: 'config.toml', scope: 'user', base: 'codex-home', shape: 'codex-config', walk: 'folder', accountBound: 'codex', readers: { codex: codexTrust } },
  { kind: 'skill', rel: 'skills', scope: 'user', base: 'codex-home', shape: 'skill-dirs', walk: 'folder', accountBound: 'codex', readers: { codex: codexLegacy } },
  { kind: 'command', rel: 'prompts', scope: 'user', base: 'codex-home', shape: 'md-flat', walk: 'folder', accountBound: 'codex', readers: { codex: codexLegacy } },
  // User folder ~/.grok
  { kind: 'skill', rel: '.grok/skills', scope: 'user', base: 'home', shape: 'skill-dirs', walk: 'folder', readers: { grok: grokHome } },
  { kind: 'command', rel: '.grok/commands', scope: 'user', base: 'home', shape: 'md-flat', walk: 'folder', readers: { grok: grokHome } },
  { kind: 'agent', rel: '.grok/agents', scope: 'user', base: 'home', shape: 'md-flat', walk: 'folder', readers: { grok: grokHome } },
  { kind: 'hook', rel: '.grok/hooks', scope: 'user', base: 'home', shape: 'json-flat', walk: 'folder', readers: { grok: grokHome } },
  // Shared OpenCode config folder (XDG_CONFIG_HOME/opencode) outside account directories
  { kind: 'skill', rel: 'skills', scope: 'user', base: 'opencode-config', shape: 'skill-dirs', walk: 'folder', readers: { opencode: opencodeReads } },
  { kind: 'command', rel: 'commands', scope: 'user', base: 'opencode-config', shape: 'md-tree', walk: 'folder', readers: { opencode: opencodeReads } },
  { kind: 'agent', rel: 'agents', scope: 'user', base: 'opencode-config', shape: 'md-tree', walk: 'folder', readers: { opencode: opencodeReads } },
  // Global Qwen folder (QWEN_HOME or ~/.qwen) outside account directories
  { kind: 'skill', rel: 'skills', scope: 'user', base: 'qwen-home', shape: 'skill-dirs', walk: 'folder', readers: { qwen: qwenReads } },
  { kind: 'command', rel: 'commands', scope: 'user', base: 'qwen-home', shape: 'md-tree', walk: 'folder', readers: { qwen: qwenReads } },
  { kind: 'agent', rel: 'agents', scope: 'user', base: 'qwen-home', shape: 'md-flat', walk: 'folder', readers: { qwen: qwenReads } },
  { kind: 'hook', rel: 'settings.json', scope: 'user', base: 'qwen-home', shape: 'claude-settings', walk: 'folder', readers: { qwen: qwenReads } },
];
