// Desktop secure storage (src/desktop/mcp-secrets.ts) and backend validation (src/backend/inputs/accounts.ts) share MCP secret key formats and value limits.
// The oauth token and client keys are reserved for the backend.

// eslint-disable-next-line no-control-regex
export const MCP_SECRET_KEY = /^(?:[A-Za-z0-9_-]{1,64}\/(?:(?:env|header)\/[^\u0000-\u001f\u007f/\\]{1,64}|oauth\/(?:token|client|client-secret)))$/;
export const MCP_OAUTH_KEY = /\/oauth\/(?:token|client|client-secret)$/;
export const MCP_SECRET_MAX_BYTES = 8192;
export const MCP_OAUTH_SECRET_MAX_BYTES = 16384;
/** Values cannot contain NUL or line breaks. Limit values to 16 KB for keys matching MCP_OAUTH_KEY and 8 KB otherwise. */
// eslint-disable-next-line no-control-regex
export const MCP_SECRET_BAD_CHAR = /[\u0000\r\n]/;

export function validMcpSecretKey(value: unknown): value is string { return typeof value === 'string' && MCP_SECRET_KEY.test(value); }

/** Renderer IPC can write environment, header and oauth/client-secret keys. Only the backend can write oauth/token and oauth/client. */
export function screenMcpSecretKey(value: unknown): value is string {
  return validMcpSecretKey(value) && (!MCP_OAUTH_KEY.test(value) || value.endsWith('/oauth/client-secret'));
}
