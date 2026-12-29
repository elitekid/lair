// Preserve the BOM, line endings and everything outside the block.
import { agentTools } from './agent-tools-native';

export const RULES_END = '<!-- lair:rules:end -->';
/** Common rules text limit, matching the default limit for combined AGENTS.md files in Codex. */
export const COMMON_RULES_LIMIT = 32 * 1024;

export function normalizeBody(body: string): string {
  return agentTools().normalizeBody(body);
}
