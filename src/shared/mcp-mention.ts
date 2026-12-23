// MCP server mentions use `@[name](mcp:serverId)`. The composer inserts them and src/backend/mcp-gateway.ts reads turn.prompt.
// As in `@[title](chat:id)`, escape backslashes and square brackets in names with a backslash.
// Keep syntax data here and leave matching and formatting to callers.

/** Link prefix (`mcp:`). */
export const MCP_MENTION_SCHEME = 'mcp';

/** Server ID pattern matching mcp-registry storage validation (`[A-Za-z0-9-]{8,64}`). */
export const MCP_MENTION_ID = '[A-Za-z0-9-]{8,64}';

/** Compile with `new RegExp(MCP_MENTION_SOURCE, 'g')`. Group 1 captures the escaped name and group 2 the server ID. */
export const MCP_MENTION_SOURCE = `@\\[((?:\\\\[\\\\\\[\\]]|[^\\\\\\[\\]\\n])*)\\]\\(${MCP_MENTION_SCHEME}:(${MCP_MENTION_ID})\\)`;
