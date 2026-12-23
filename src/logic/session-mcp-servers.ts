// Shared rules for app MCP server eligibility in a chat and switch locking in the model picker.
// The desktop UI (session-mcp.ts and model-picker.ts) and mobile session.mcpServers (phone-chat-more.ts) pass server and chat data to pure functions without UI or IPC imports.
import { ENGINE_IDS, type EngineId, type McpServerSummary } from '../shared/contracts';
import { isRetiredEngine } from './engines';

/**
 * Legacy records without an engine field use Codex. Unknown engines also display as Codex, but the runtime blocks sending.
 * Preserve retired IDs cast to EngineId. Check isRetiredEngine before looking up per-engine tables.
 */
export function engineIdOf(value: unknown): EngineId {
  if (isRetiredEngine(value)) return value as unknown as EngineId;
  return typeof value === 'string' && (ENGINE_IDS as readonly string[]).includes(value) ? value as EngineId : 'codex';
}

/** Eligible servers must be enabled globally and for this engine, with scope covering all projects or this project. */
export function usableMcpServers(servers: readonly McpServerSummary[], engine: EngineId, projectId: string | undefined): McpServerSummary[] {
  // All engines with app tools use the mcp_find and mcp_call gateway.
  return servers.filter(server => server.enabled && server.engines[engine]
    && (server.scope.kind === 'all' || (Boolean(projectId) && server.scope.projectId === projectId)));
}

/** List eligible app MCP servers regardless of mcpOff. As in the backend gateway, missing and temporary chats get no servers. */
export function sessionMcpServersOf(servers: readonly McpServerSummary[], session: { engine?: unknown; projectId?: string; temporary?: boolean } | null): McpServerSummary[] {
  if (!session || session.temporary === true) return [];
  return usableMcpServers(servers, engineIdOf(session.engine), session.projectId);
}

/**
 * The model picker locks MCP switches during a running request while keeping server rows visible.
 */
export function sessionMcpLocked(session: { turns?: ReadonlyArray<{ status?: string }> } | null): boolean {
  const status = session?.turns?.at(-1)?.status;
  return status === 'running' || status === 'waiting-approval' || status === 'stopping';
}
