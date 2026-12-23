// Claude requires mcp__lair_app__<name>. Bare names in prompts lead to failed calls.
import type { EngineId } from '../shared/core-types';

/** Engine adapters register app tools under this MCP server name. */
export const APP_MCP_SERVER = 'lair_app';

/** Use bare names for unlisted engines where prefixes are unnecessary or unverified. */
const APP_TOOL_PREFIX: Partial<Record<EngineId, string>> = {
  claude: `mcp__${APP_MCP_SERVER}__`,
  grok: `${APP_MCP_SERVER}__`,
};

/** Tool name for prompts. Use the bare name when the engine is unknown, as in direct delegation. */
export function appToolName(engine: EngineId | undefined, tool: 'delegate' | 'apply_delegation' | 'work_card'): string {
  return `${engine ? APP_TOOL_PREFIX[engine] ?? '' : ''}${tool}`;
}
