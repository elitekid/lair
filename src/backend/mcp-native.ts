// MCP stdio servers run by native/checkpoints/mcp_stdio.pruv. A state takes one call at a time.
import { checkpoints } from './checkpoint-native';
import { toolCall, type Stop, type ToolCall } from './github-native';

interface McpState { readonly __mcpStdio: never }
/** kind: MCP_STEP. */
interface McpStep { kind: number; lines: string[] }
/** code below 0 is a signal. err is the end of the standard error. */
interface McpEnd { known: boolean; code: number; err: string }

interface McpNative {
  PruvCancel: new () => Stop;
  mcpNew(): McpState;
  mcpStart(state: McpState, flag: Stop, call: ToolCall, args: string[]): Promise<number>;
  mcpSend(state: McpState, send: Uint8Array): number;
  mcpNext(state: McpState, flag: Stop, limit: number): Promise<McpStep>;
  mcpLeave(state: McpState, flag: Stop): Promise<boolean>;
  mcpEnd(state: McpState, ms: number): Promise<McpEnd>;
}

const native = (): McpNative => checkpoints() as unknown as McpNative;

export const MCP_START = { ok: 0, input: 1, failed: 2, notFound: 3 } as const;
export const MCP_STEP = { lines: 0, end: 1, long: 2, readError: 3 } as const;

export const mcpNative = {
  create: (): McpState => native().mcpNew(),
  flag: (): Stop => new (native().PruvCancel)(),
  start: (state: McpState, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> =>
    native().mcpStart(state, mcpNative.flag(), toolCall(command, cwd, env), args),
  /** Queue send for standard input. Returns the unsent bytes. Not while a next call is pending. */
  send: (state: McpState, send: Uint8Array): number => native().mcpSend(state, send),
  /** Wait for lines. Cancel the flag to get the call back early. */
  next: (state: McpState, flag: Stop, limit: number): Promise<McpStep> => native().mcpNext(state, flag, limit),
  /** Close standard input and wait until flag is cancelled for the server to exit. True when it has. */
  leave: (state: McpState, flag: Stop): Promise<boolean> => native().mcpLeave(state, flag),
  /** End the server. A live one gets ms to leave. */
  end: (state: McpState, ms: number): Promise<McpEnd> => native().mcpEnd(state, ms),
};
