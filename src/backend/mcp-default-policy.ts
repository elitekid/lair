import type { McpDefaultPolicy } from '../shared/mcp-types';

/** Read the stored default policy as is, honoring legacy allow decisions. */
export function readMcpDefaultPolicy(value: unknown): McpDefaultPolicy | undefined {
  if (value === 'allow' || value === 'ask' || value === 'deny') return value;
  return undefined;
}
