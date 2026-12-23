// MCP environment variable and header name rules shared by backend validation and link parsing.
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
export const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set(['host', 'content-length', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version']);
/** MCP server limit shared by registration, import and storage rules. */
export const MAX_MCP_SERVERS = 32;
