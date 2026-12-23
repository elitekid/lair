// Validate MCP server requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import type { EngineId, McpPolicy, McpServerInput } from '../../shared/contracts';
import type { UiLanguage } from '../../shared/i18n/core';
import type { McpKind } from '../requests/mcp';
import { engineSchema, fits, idSchema, plainObjectSchema, type InputReaders } from './common';

// Register set-session-mcp separately because the service handles it outside McpKind.
type McpInputKind = McpKind | 'set-session-mcp';

/** MCP login completion URL length limit distinct from path limits. */
const MCP_URL_MAX = 8192;

/** MCP server ID of 1–64 characters. */
const mcpIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(64));
const policySchema = v.picklist(['allow', 'ask', 'deny']);

const enabledSchema = v.object({ enabled: v.boolean() });
const mcpSaveSchema = v.object({ server: plainObjectSchema });
const setSessionMcpSchema = v.object({ sessionId: idSchema, serverId: mcpIdSchema, off: v.boolean() });
const mcpCallsSchema = v.object({ id: mcpIdSchema, limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100))) });
const mcpLoginFinishSchema = v.object({ id: mcpIdSchema, url: v.pipe(v.string(), v.minLength(1), v.maxLength(MCP_URL_MAX)) });
const mcpOauthPortSchema = v.object({ change: v.optional(v.boolean()) });
const mcpIdRequestSchema = v.object({ id: mcpIdSchema });
const mcpLoginSchema = v.object({ id: mcpIdSchema, language: v.optional(v.picklist(['ko', 'en'])) });
const mcpSetEnabledSchema = v.object({ id: mcpIdSchema, enabled: v.boolean() });
const mcpSetPolicySchema = v.object({
  id: mcpIdSchema,
  defaultPolicy: v.optional(policySchema),
  tool: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  policy: v.optional(v.nullable(policySchema)),
});
const mcpMentionableSessionSchema = v.object({ sessionId: idSchema });
const mcpMentionableNewSchema = v.object({ engine: engineSchema, projectId: v.optional(idSchema) });
const mcpImportScanSchema = v.object({ projectId: v.optional(idSchema) });
// Check length before entries using every to skip sparse holes instead of v.array.
export const mcpImportKeysSchema = v.custom<string[]>(value => Array.isArray(value) && value.length >= 1 && value.length <= 64
  && value.every(key => typeof key === 'string' && key.length >= 1 && key.length <= 1200));
const mcpImportSchema = v.object({ keys: mcpImportKeysSchema, projectId: v.optional(idSchema) });

export const MCP_INPUTS = {
  'set-claude-user-mcp': r => {
    if (!fits(enabledSchema, r)) return undefined;
    return { kind: 'set-claude-user-mcp', enabled: r.enabled as boolean };
  },
  'set-codex-user-mcp': r => {
    if (!fits(enabledSchema, r)) return undefined;
    return { kind: 'set-codex-user-mcp', enabled: r.enabled as boolean };
  },
  'mcp-save': r => {
    if (!fits(mcpSaveSchema, r)) return undefined;
    return { kind: 'mcp-save', server: r.server as McpServerInput };
  },
  'set-session-mcp': r => {
    if (!fits(setSessionMcpSchema, r)) return undefined;
    return { kind: 'set-session-mcp', sessionId: r.sessionId as string, serverId: r.serverId as string, off: r.off as boolean };
  },
  'mcp-calls': r => {
    if (!fits(mcpCallsSchema, r)) return undefined;
    return { kind: 'mcp-calls', id: r.id as string, ...(r.limit !== undefined ? { limit: r.limit as number } : {}) };
  },
  'mcp-login-finish': r => {
    if (!fits(mcpLoginFinishSchema, r)) return undefined;
    return { kind: 'mcp-login-finish', id: r.id as string, url: r.url as string };
  },
  'mcp-oauth-port': r => {
    if (!fits(mcpOauthPortSchema, r)) return undefined;
    return { kind: 'mcp-oauth-port', ...(r.change !== undefined ? { change: r.change as boolean } : {}) };
  },
  'mcp-delete': r => {
    if (!fits(mcpIdRequestSchema, r)) return undefined;
    return { kind: 'mcp-delete', id: r.id as string };
  },
  'mcp-get': r => {
    if (!fits(mcpIdRequestSchema, r)) return undefined;
    return { kind: 'mcp-get', id: r.id as string };
  },
  // Check conversation ID first, then new conversation fields (engine, mode and projectId).
  'mcp-mentionable': r => {
    if (fits(mcpMentionableSessionSchema, r)) return { kind: 'mcp-mentionable', sessionId: r.sessionId as string };
    if (!fits(mcpMentionableNewSchema, r)) return undefined;
    return { kind: 'mcp-mentionable', engine: r.engine as EngineId,
      ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}) };
  },
  'mcp-test': r => {
    if (!fits(mcpIdRequestSchema, r)) return undefined;
    return { kind: 'mcp-test', id: r.id as string };
  },
  'mcp-login': r => {
    if (!fits(mcpLoginSchema, r)) return undefined;
    return { kind: 'mcp-login', id: r.id as string, ...(r.language !== undefined ? { language: r.language as UiLanguage } : {}) };
  },
  'mcp-login-cancel': r => {
    if (!fits(mcpIdRequestSchema, r)) return undefined;
    return { kind: 'mcp-login-cancel', id: r.id as string };
  },
  'mcp-logout': r => {
    if (!fits(mcpIdRequestSchema, r)) return undefined;
    return { kind: 'mcp-logout', id: r.id as string };
  },
  'mcp-set-enabled': r => {
    if (!fits(mcpSetEnabledSchema, r)) return undefined;
    return { kind: 'mcp-set-enabled', id: r.id as string, enabled: r.enabled as boolean };
  },
  'mcp-set-policy': r => {
    if (!fits(mcpSetPolicySchema, r)) return undefined;
    return { kind: 'mcp-set-policy', id: r.id as string, ...(r.defaultPolicy !== undefined ? { defaultPolicy: r.defaultPolicy as McpPolicy } : {}),
      ...(r.tool !== undefined ? { tool: r.tool as string } : {}), ...(r.policy !== undefined ? { policy: r.policy as McpPolicy | null } : {}) };
  },
  'mcp-import-scan': r => {
    if (!fits(mcpImportScanSchema, r)) return undefined;
    return { kind: 'mcp-import-scan', ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}) };
  },
  'mcp-import': r => {
    if (!fits(mcpImportSchema, r)) return undefined;
    return { kind: 'mcp-import', keys: r.keys as string[], ...(r.projectId !== undefined ? { projectId: r.projectId as string } : {}) };
  },
} satisfies InputReaders<McpInputKind>;
