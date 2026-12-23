// McpEngineSet keys for engines that support app MCP tools. Keep only data here.
// Shared by backend storage reads (mcp-registry.ts) and the UI (mcp-view.ts).
import { ACP_ENGINE_IDS } from './contracts';
import type { McpEngineSet } from './mcp-types';

export const MCP_ENGINE_IDS: readonly (keyof McpEngineSet)[] = ['claude', 'codex', 'grok', 'agy', ...ACP_ENGINE_IDS];
