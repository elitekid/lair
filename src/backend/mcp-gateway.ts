// ---- MCP gateway definitions, validation, discovery results and user selections for mcp_find and mcp_call. ----
// The model discovers and calls servers on demand without per-server engine relays. createMcpRequests in requests/mcp.ts handles connections, decisions, approvals and logging.
// Avoid cyclic imports by letting that module call these functions with only the required callbacks and values.
import type { AppTool } from './engine-contract';
import type { EngineId, McpAuthState, McpServerConfig } from '../shared/contracts';
import { MCP_MENTION_SOURCE } from '../shared/mcp-mention';
import { engineText, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { redactProviderKeys } from './provider-accounts';
import { toolInfo } from './mcp-client';

/** Candidate name limit for gateway server listings and tool descriptions. */
export const GATEWAY_NAME_LIMIT = 20;
/** Tool listing description length based on the first line. */
export const GATEWAY_DESCRIPTION_CHARS = 200;
/** Tools per listing. Report excess via omitted and narrow with query without pagination. */
export const GATEWAY_TOOL_LIMIT = 100;

/** Reason code for server unavailability in this conversation and engine. */
export type GatewayReason = 'disabled' | 'engine-off' | 'chat-off' | 'out-of-scope' | 'not-found';

/** Conversation and request data used to check server availability. */
export interface GatewayWhere {
  engine: EngineId;
  /** Server IDs disabled for this conversation (session.mcpOff). */
  mcpOff: readonly string[];
  projectId: string | undefined;
}

/** Preserve mcpRelaysFor checks for enabled, engine, conversation exclusions and scope. Return undefined if available or a reason otherwise. Keep missing-secret candidates and report at call time. */
export function gatewayReason(server: McpServerConfig | undefined, where: GatewayWhere): GatewayReason | undefined {
  if (!server) return 'not-found';
  if (!server.enabled) return 'disabled';
  if (!server.engines[where.engine]) return 'engine-off';
  if (where.mcpOff.includes(server.id)) return 'chat-off';
  if (server.scope.kind !== 'all' && !(where.projectId !== undefined && server.scope.projectId === where.projectId)) return 'out-of-scope';
  return undefined;
}

/** Extract distinct server IDs in order from user mentions `@[name](mcp:serverId)` only when invoking the gateway. */
export function pinnedServerIds(prompt: string | undefined): string[] {
  if (!prompt) return [];
  const found: string[] = [];
  for (const match of prompt.matchAll(new RegExp(MCP_MENTION_SOURCE, 'g'))) {
    const id = match[2];
    if (id !== undefined && !found.includes(id)) found.push(id);
  }
  return found;
}

/**
 * Resolve server IDs or names against all registrations first, checking ID, name, slug and case-insensitive name in order.
 * Never substitute for a matched server that is disabled, forbidden or out of scope. Only without an exact match accept a unique partial candidate name.
 */
export function matchServer<T extends Pick<McpServerConfig, 'id' | 'label' | 'slug'>>(reference: string, candidates: readonly T[], all: readonly Pick<McpServerConfig, 'id' | 'label' | 'slug'>[]): T | undefined {
  const lower = reference.toLowerCase();
  const exact = all.find(item => item.id === reference) ?? all.find(item => item.label === reference) ?? all.find(item => item.slug === reference)
    ?? all.find(item => item.label.toLowerCase() === lower);
  if (exact) return candidates.find(item => item.id === exact.id);
  return onlyMatch(candidates, item => item.label.toLowerCase().includes(lower));
}

/** Select a server only for a unique match, including partial names supplied by the model. */
function onlyMatch<T>(servers: readonly T[], test: (item: T) => boolean): T | undefined {
  const found = servers.filter(test);
  return found.length === 1 ? found[0] : undefined;
}

/** Model-visible server name on one line within 40 characters, with registered secrets masked. */
function shownLabel(label: string): string {
  return redactProviderKeys(label).replace(/\s+/g, ' ').slice(0, 40).replace(/[\uD800-\uDBFF]$/, '');
}

/** List comma-separated `name(id)` candidates up to GATEWAY_NAME_LIMIT in tool descriptions, then indicate how many more remain. */
export function candidateLine(language: InstructionLanguage, candidates: readonly Pick<McpServerConfig, 'id' | 'label'>[]): string {
  const shown = candidates.slice(0, GATEWAY_NAME_LIMIT).map(item => `${shownLabel(item.label)}(${item.id})`).join(', ');
  const rest = candidates.length - GATEWAY_NAME_LIMIT;
  return rest > 0 ? shown + engineText(SERVICE_ENGINE_TEXT.mcpFindTool, language).more(rest) : shown;
}

export interface GatewayFindInput { server?: string; tool?: string; query?: string }
export interface GatewayCallInput { server: string; tool: string; arguments: Record<string, unknown> }
type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string };

function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textField(args: Record<string, unknown>, name: string, required: boolean): Parsed<string | undefined> {
  const value = args[name];
  if (value === undefined || value === null) return required ? { ok: false, detail: `${name} is required` } : { ok: true, value: undefined };
  if (typeof value !== 'string' || !value.trim()) return { ok: false, detail: `${name} must be a non-empty string` };
  const trimmed = value.trim().slice(0, 200);
  return { ok: true, value: name === 'query' ? trimmed.replace(/[\uD800-\uDBFF]$/, '') : trimmed };
}

export function parseFindInput(args: unknown): Parsed<GatewayFindInput> {
  const source = plain(args) ? args : {};
  const server = textField(source, 'server', false);
  if (!server.ok) return server;
  const tool = textField(source, 'tool', false);
  if (!tool.ok) return tool;
  const query = textField(source, 'query', false);
  if (!query.ok) return query;
  if (tool.value !== undefined && server.value === undefined) return { ok: false, detail: 'tool needs server' };
  // For query without server, return the short server list for the model to choose from.
  return { ok: true, value: { ...(server.value !== undefined ? { server: server.value } : {}), ...(tool.value !== undefined ? { tool: tool.value } : {}), ...(query.value !== undefined ? { query: query.value } : {}) } };
}

export function parseCallInput(args: unknown): Parsed<GatewayCallInput> {
  const source = plain(args) ? args : {};
  const server = textField(source, 'server', true);
  if (!server.ok) return server;
  const tool = textField(source, 'tool', true);
  if (!tool.ok) return tool;
  const given = source.arguments;
  if (given !== undefined && given !== null && !plain(given)) return { ok: false, detail: 'arguments must be an object' };
  return { ok: true, value: { server: server.value!, tool: tool.value!, arguments: plain(given) ? given : {} } };
}

/** MCP-shaped rejection or failure returned to the model via mcp_call's mcpResult field. */
export function mcpErrorResult(text: string): Record<string, unknown> {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Server row built from configuration and last test data without starting the server. */
export interface GatewayServerEntry {
  id: string;
  label: string;
  pinned: boolean;
  /** Undefined without sign-in configuration. */
  login: McpAuthState | undefined;
  /** Tool count from the last test, undefined if never tested. */
  toolCount: number | undefined;
  secretMissing: boolean;
}

/** Unavailable user-selected servers and reasons. */
export interface GatewayUnavailablePin { id: string; label: string | undefined; reason: GatewayReason }

/** For mcp_find without server, put user-selected servers first in stable candidate order and flag them as user-selected. */
export function serverListText(language: InstructionLanguage, entries: readonly GatewayServerEntry[], unavailable: readonly GatewayUnavailablePin[]): string {
  const text = engineText(SERVICE_ENGINE_TEXT.mcpGateway, language);
  const ordered = [...entries.filter(item => item.pinned), ...entries.filter(item => !item.pinned)];
  return JSON.stringify({
    servers: ordered.map(item => ({
      id: item.id, name: shownLabel(item.label), ...(item.pinned ? { pinned: text.pinned } : {}),
      loginRequired: item.login !== undefined && item.login !== 'signed-in', ...(item.login !== undefined ? { loginState: item.login } : {}),
      ...(item.toolCount !== undefined ? { toolCount: item.toolCount } : {}), ...(item.secretMissing ? { secretMissing: true } : {}),
    })),
    ...(unavailable.length ? { pinnedUnavailable: unavailable.map(item => ({ id: item.id, ...(item.label !== undefined ? { name: shownLabel(item.label) } : {}), reason: text.reasons[item.reason] })) } : {}),
    ...(!ordered.length ? { note: text.noServers } : {}),
  });
}

/** Limit the first tool description line to GATEWAY_DESCRIPTION_CHARS characters. */
function firstLineOf(description: string): string {
  const line = description.split(/\r?\n/).find(item => item.trim()) ?? '';
  return line.trim().slice(0, GATEWAY_DESCRIPTION_CHARS).replace(/[\uD800-\uDBFF]$/, '');
}

/** mcp_find with server receives tools already filtered by policy and name with secrets masked. Match query against name or description by case-insensitive substring. */
export function toolListText(language: InstructionLanguage, server: Pick<McpServerConfig, 'id' | 'label'> & { pinned: boolean }, tools: readonly Record<string, unknown>[], query: string | undefined): string {
  const text = engineText(SERVICE_ENGINE_TEXT.mcpGateway, language);
  const needle = query?.toLowerCase();
  const rows: Array<{ name: string; description: string; readOnly: boolean }> = [];
  for (const raw of tools) {
    const info = toolInfo(raw);
    if (!info) continue;
    if (needle && !info.name.toLowerCase().includes(needle) && !(info.description ?? '').toLowerCase().includes(needle)) continue;
    rows.push({ name: info.name, description: firstLineOf(info.description ?? ''), readOnly: info.readOnly === true });
  }
  return JSON.stringify({
    server: { id: server.id, name: shownLabel(server.label), ...(server.pinned ? { pinned: text.pinned } : {}) },
    tools: rows.slice(0, GATEWAY_TOOL_LIMIT), matched: rows.length, ...(rows.length > GATEWAY_TOOL_LIMIT ? { omitted: rows.length - GATEWAY_TOOL_LIMIT } : {}),
  });
}

/** With server and tool, mcp_find returns the full actual input schema from the filtered tool definition. */
export function toolSchemaText(server: Pick<McpServerConfig, 'id' | 'label'>, raw: Record<string, unknown>): string {
  const info = toolInfo(raw);
  return JSON.stringify({
    server: { id: server.id, name: shownLabel(server.label) },
    tool: { name: info?.name ?? raw.name, ...(info?.description ? { description: info.description.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') } : {}), readOnly: info?.readOnly === true, inputSchema: plain(raw.inputSchema) ? raw.inputSchema : { type: 'object' } },
  });
}

/** requests/mcp.ts supplies gateway operations and handles connections and decisions. Define and validate inputs here. */
export interface GatewayOperations {
  language: InstructionLanguage;
  /** Candidate servers for this request, named in tool descriptions. */
  candidates: readonly Pick<McpServerConfig, 'id' | 'label'>[];
  find(input: GatewayFindInput, signal: AbortSignal): Promise<{ text: string; isError?: boolean }>;
  /** Return an MCP result object, using isError objects for rejections and failures too. */
  call(input: GatewayCallInput, signal: AbortSignal): Promise<Record<string, unknown>>;
}

/** Define mcp_find and mcp_call without deferLoading so the model knows MCP is available. */
export function gatewayToolDefinitions(operations: GatewayOperations): AppTool[] {
  const find = engineText(SERVICE_ENGINE_TEXT.mcpFindTool, operations.language);
  const call = engineText(SERVICE_ENGINE_TEXT.mcpCallTool, operations.language);
  const gateway = engineText(SERVICE_ENGINE_TEXT.mcpGateway, operations.language);
  return [
    {
      name: 'mcp_find', description: find.description(candidateLine(operations.language, operations.candidates)),
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        server: { type: 'string', description: find.server }, tool: { type: 'string', description: find.tool }, query: { type: 'string', description: find.query } } },
      annotations: { readOnlyHint: true },
      call: async (args, signal) => {
        const parsed = parseFindInput(args);
        if (!parsed.ok) return { text: gateway.badInput(parsed.detail), isError: true };
        return operations.find(parsed.value, signal);
      },
    },
    {
      name: 'mcp_call', description: call.description,
      inputSchema: { type: 'object', additionalProperties: false, required: ['server', 'tool'], properties: {
        server: { type: 'string', description: call.server }, tool: { type: 'string', description: call.tool }, arguments: { type: 'object', description: call.arguments } } },
      call: async (args, signal) => {
        const parsed = parseCallInput(args);
        if (!parsed.ok) return { text: '', mcpResult: mcpErrorResult(gateway.badInput(parsed.detail)) };
        return { text: '', mcpResult: await operations.call(parsed.value, signal) };
      },
    },
  ];
}
