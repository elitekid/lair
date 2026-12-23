// Assemble service.ts dependencies for skill and MCP packages here.
// Avoid package.ts and requests.ts imports to prevent cycles. Delegate decisions to skills.ts and mcp.ts.
import type { TransferMcpDeps } from './mcp';
import type { TransferSkillDeps, TransferSkillEngine } from './skills';

interface TransferExtrasSource {
  projects(): ReadonlyArray<{ id: string; name: string; path: string }>;
  /** Enabled, visible engine IDs on the receiving device. Filter to Claude and Codex for skill installation. */
  visibleEngines(): readonly string[];
  skills: TransferSkillDeps['skills'];
  mcp: TransferMcpDeps['mcp'];
  /** Read mcpServers from settings. */
  servers(): unknown;
}

const SKILL_ENGINES: readonly TransferSkillEngine[] = ['claude', 'codex'];

export function transferExtras(source: TransferExtrasSource): { skills: TransferSkillDeps; mcp: TransferMcpDeps } {
  return {
    skills: { projects: () => source.projects(), engines: () => SKILL_ENGINES.filter(engine => source.visibleEngines().includes(engine)), skills: source.skills },
    mcp: { servers: () => source.servers(), projects: () => source.projects().map(({ id, name }) => ({ id, name })), mcp: source.mcp },
  };
}
