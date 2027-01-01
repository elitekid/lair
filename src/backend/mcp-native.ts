// MCP stdio servers run by native/checkpoints/mcp_stdio.pruv, the HTTP exchange by native/checkpoints/mcp_http.pruv.
// A state takes one call at a time.
import { checkpoints } from './checkpoint-native';
import type { NetworkSettings } from '../host/network';
import { toolCall, type Stop, type ToolCall } from './github-native';

interface McpState { readonly __mcpStdio: never }
/** kind: MCP_STEP. message is the JSON text of the server's reply to request id. */
interface McpStep { kind: number; replies: { id: number; message: string }[] }
/** code below 0 is a signal. err is the end of the standard error. */
interface McpEnd { known: boolean; code: number; err: string }

interface McpHttpState { readonly __mcpHttp: never }
/** fail: MCP_HTTP. message is the JSON of the reply with the asked id; scope and error come from WWW-Authenticate;
 * idle is how many ms the kept connection may wait, 0 when none is kept. */
export interface McpHttpReply { fail: number; status: number; session: string; scope: string; error: string; message: string; idle: number }

interface McpNative {
  mhNew(): McpHttpState;
  mhDrop(state: McpHttpState): Promise<boolean>;
  mhCall(state: McpHttpState, flag: Stop, net: NetworkSettings, url: string, headers: string[], body: string, mode: number, id: number,
    unsupported: string, follow: boolean): Promise<McpHttpReply>;
  PruvCancel: new () => Stop;
  mcpNew(): McpState;
  mcpStart(state: McpState, flag: Stop, call: ToolCall, args: string[]): Promise<number>;
  mcpSend(state: McpState, send: Uint8Array): number;
  mcpNext(state: McpState, flag: Stop, limit: number, unsupported: string): Promise<McpStep>;
  mcpLeave(state: McpState, flag: Stop): Promise<boolean>;
  mcpEnd(state: McpState, ms: number): Promise<McpEnd>;
}

const native = (): McpNative => checkpoints() as unknown as McpNative;

export const MCP_START = { ok: 0, input: 1, failed: 2, notFound: 3 } as const;
export const MCP_STEP = { replies: 0, end: 1, long: 2, readError: 3 } as const;

export const MCP_HTTP = { ok: 0, cancelled: 1, connect: 2, read: 3, tooBig: 4, notJson: 5, noAnswer: 6 } as const;
/** What a call sends: a request whose reply is read, a message whose reply head is enough, or the end of the session. */
export const MCP_SEND = { request: 0, message: 1, end: 2 } as const;

export const mcpHttp = {
  create: (): McpHttpState => native().mhNew(),
  /** Close the connection a state keeps. Not while a call is pending. */
  drop: (state: McpHttpState): Promise<boolean> => native().mhDrop(state),
  /** headers are name, value pairs. The same flag has to be passed for the state to reuse its connection. */
  call: (state: McpHttpState, flag: Stop, net: NetworkSettings, url: string, headers: string[], body: string, mode: number, id: number,
    unsupported: string, follow: boolean): Promise<McpHttpReply> => native().mhCall(state, flag, net, url, headers, body, mode, id, unsupported, follow),
};

export const mcpNative = {
  create: (): McpState => native().mcpNew(),
  flag: (): Stop => new (native().PruvCancel)(),
  start: (state: McpState, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> =>
    native().mcpStart(state, mcpNative.flag(), toolCall(command, cwd, env), args),
  /** Queue send for standard input. Returns the unsent bytes. Not while a next call is pending. */
  send: (state: McpState, send: Uint8Array): number => native().mcpSend(state, send),
  /** Wait for replies. Requests of the server are answered on the way, with unsupported as the error for all but a ping.
   * Cancel the flag to get the call back early. */
  next: (state: McpState, flag: Stop, limit: number, unsupported: string): Promise<McpStep> => native().mcpNext(state, flag, limit, unsupported),
  /** Close standard input and wait until flag is cancelled for the server to exit. True when it has. */
  leave: (state: McpState, flag: Stop): Promise<boolean> => native().mcpLeave(state, flag),
  /** End the server. A live one gets ms to leave. */
  end: (state: McpState, ms: number): Promise<McpEnd> => native().mcpEnd(state, ms),
};
