// Shared app MCP server eligibility for model-picker.ts rows and mention.ts candidates.
// Read only the existing snapshot without IPC or disk access. Match requests/mcp.ts gatewayTools.
// Pass app.snapshot to src/logic/session-mcp-servers.ts, also used by mobile session.mcpServers.
import type { McpServerSummary, Session } from '../shared/contracts.js';
import { sessionMcpServersOf, usableMcpServers } from '../logic/session-mcp-servers.js';
import { engineIdOf } from './engine-label.js';
import { app, type Pane } from './state.js';

/** Include enabled servers supporting the enabled session engine with global or matching project scope. Return none without a session (see newChatMentionableMcpServers). Ignore mcpOff here. */
export function sessionMcpServers(session: Session | null): McpServerSummary[] {
  return sessionMcpServersOf(app.snapshot?.mcp?.servers ?? [], session);
}

/** Mention candidates exclude mcpOff servers. Return none for setup assistant sessions because the backend gateway blocks them. */
export function mentionableMcpServers(session: Session | null): McpServerSummary[] {
  if (session?.settingsAssistant) return [];
  const off = new Set(session?.mcpOff ?? []);
  return sessionMcpServers(session).filter(server => !off.has(server.id));
}

/** Use the new pane's selected engine and destination project to allow first-message mentions. Return none for temporary sessions. */
export function newChatMentionableMcpServers(pane: Pick<Pane, 'newTemporary' | 'dest' | 'newChoice'>): McpServerSummary[] {
  const chat = pane.newChoice ?? app.newChat;
  if (pane.newTemporary === true) return [];
  return usableMcpServers(app.snapshot?.mcp?.servers ?? [], engineIdOf(chat.engine), pane.dest?.projectId);
}
