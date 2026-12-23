// MCP connection request types validated by the backend.
import type { UiLanguage } from '../i18n/core';
import type { EngineId } from '../core-types';
import type { McpDefaultPolicy, McpPolicy, McpServerInput } from '../mcp-types';

// MCP @ candidates for the phone picker only. AI uses gateway mcp_find for the same list.
// Apply conversation engine, project and exclusions when given an ID, otherwise use new-chat engine and projectId. Return { servers: [{ id, label, loginRequired? }] }.
export type McpMentionableRequest =
  | { kind: 'mcp-mentionable'; sessionId: string }
  | { kind: 'mcp-mentionable'; engine: EngineId; projectId?: string };
// mcp-mentionable exposes names and login requirements without commands, URLs, secrets or tool lists.
export type McpMentionableResult = { servers: Array<{ id: string; label: string; loginRequired?: true }> };

/** All MCP request variants form one AppRequest member. */
export type McpRequest =
  | McpMentionableRequest
  | { kind: 'mcp-save'; server: McpServerInput }
  | { kind: 'mcp-delete'; id: string }
  | { kind: 'mcp-set-enabled'; id: string; enabled: boolean }
  | { kind: 'mcp-set-policy'; id: string; defaultPolicy?: McpDefaultPolicy; tool?: string; policy?: McpPolicy | null }
  | { kind: 'mcp-get'; id: string }
  | { kind: 'mcp-test'; id: string }
  | { kind: 'mcp-import-scan'; projectId?: string }
  | { kind: 'mcp-import'; keys: string[]; projectId?: string }
  /** Remote MCP OAuth. The mcp- prefix blocks requests from remote clients. */
  | { kind: 'mcp-login'; id: string; language?: UiLanguage }
  /** A remote device completes a pending login by pasting the full browser redirect URL after authorization (127.0.0.1:port/oauth/callback?...). Return a snapshot without logging the URL or code. */
  | { kind: 'mcp-login-finish'; id: string; url: string }
  | { kind: 'mcp-login-cancel'; id: string }
  | { kind: 'mcp-logout'; id: string }
  | { kind: 'mcp-calls'; id: string; limit?: number }
  /** Assign a redirect port if absent or replace it with change. Return { port }. */
  | { kind: 'mcp-oauth-port'; change?: boolean };
