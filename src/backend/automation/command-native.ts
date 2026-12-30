// Shell commands of native/checkpoints/commands.pruv, connector.pruv and script.pruv. Pruv runs them and ends their process group.
// The command and precheck texts come back without the command the shell repeats.
import type { SchedulePrecheckFail } from '../../shared/contracts';
import { checkpoints } from '../checkpoint-native';
import { toolCall, withStop, type Stop, type ToolCall } from '../github-native';

/** kind: 0 exit 0, 1 exit 1 without a shell error, 2 other exit code, 3 signal, 4 time limit, 5 not started, 6 cancelled. code is -1 when there is none. */
interface Observed { kind: number; code: number; hash: string; head: string }
interface Prechecked { kind: number; code: number; out: string; tail: string; cut: boolean; omitted: number; limit: number; err: string }

/** Limits and lists that native/checkpoints/script_calls.pruv checks script lines against. */
export interface ScriptRules {
  selectorMax: number; selectors: number; attrs: number; attrMax: number; perSelector: number; offsetMax: number; coord: number; index: number;
  label: number; urlIncludes: number; expressionMax: number; waitMs: number; headers: number; headerName: number; headerValue: number;
  bodyMax: number; titleIncludes: number; includes: number; accelerator: number; needsMax: number; needNameMax: number;
  needLabelMax: number; progressNoteMax: number; results: string[]; progress: string[]; methods: string[]; siteKinds: string[];
}

/** Running command of one connector task, with the output read so far and the next restart delay. */
export interface ConnectorState { readonly __connector: never }
/** kind: 0 events, 1 the command ended, 2 stopped. rows holds a key and the event data as JSON for each event. */
interface ConnectorStep { kind: number; rows: string[] }

/** Running command of one script task, with the replies it has not taken and the output of an unfinished line. */
export interface ScriptState { readonly __script: never }
/**
 * kind: 0 text holds whole lines, or the unsent replies fell under the limit. 1 the output ended and the shell exited.
 * 2 woken by the flag. 3 the shell exited while something else holds the output. 4 a line is too long.
 */
interface ScriptStep { kind: number; text: string; pending: number }
/** err is the end of the standard error. rest is output that was read after the last whole line. */
interface ScriptEnd { err: string; rest: string }

interface CommandNative {
  PruvCancel: new () => Stop;
  connectorNew(): ConnectorState;
  connectorStart(state: ConnectorState, flag: Stop, call: ToolCall, command: string): Promise<boolean>;
  connectorNext(state: ConnectorState, flag: Stop): Promise<ConnectorStep>;
  connectorPause(last: number, ran: number): number;
  observeCommand(flag: Stop, call: ToolCall, command: string, ms: number): Promise<Observed>;
  precheckCommand(flag: Stop, call: ToolCall, command: string, ms: number, attach: boolean): Promise<Prechecked>;
  scriptNew(): ScriptState;
  scriptStart(state: ScriptState, flag: Stop, call: ToolCall, command: string): Promise<boolean>;
  scriptSend(state: ScriptState, send: Uint8Array): number;
  scriptNext(state: ScriptState, flag: Stop, mode: number, close: boolean): Promise<ScriptStep>;
  scriptEnd(state: ScriptState, ms: number): Promise<ScriptEnd>;
  scriptMessage(line: string, url: string, dryRun: boolean, rules: ScriptRules): { kind: number; value: string };
  scriptReason(text: string): string;
}

export const RAN = { ok: 0, empty: 1, exit: 2, signal: 3, timeout: 4, spawn: 5, aborted: 6 } as const;
export const RAN_FAIL: Record<number, SchedulePrecheckFail> = { 2: 'exit', 3: 'signal', 4: 'timeout', 5: 'spawn' };

const native = (): CommandNative => checkpoints() as unknown as CommandNative;

export function shellCall(cwd: string, env: NodeJS.ProcessEnv): ToolCall {
  return toolCall(process.env.SHELL || '/bin/sh', cwd, env);
}

export function observeCommand(call: ToolCall, command: string, ms: number, signal: AbortSignal): Promise<Observed> {
  return withStop(signal, flag => native().observeCommand(flag, call, command, ms));
}

export function precheckCommand(call: ToolCall, command: string, ms: number, attach: boolean, signal?: AbortSignal): Promise<Prechecked> {
  return withStop(signal, flag => native().precheckCommand(flag, call, command, ms, attach));
}

export const connectorNative = {
  create: (): ConnectorState => native().connectorNew(),
  flag: (): Stop => new (native().PruvCancel)(),
  start: (state: ConnectorState, flag: Stop, call: ToolCall, command: string): Promise<boolean> => native().connectorStart(state, flag, call, command),
  next: (state: ConnectorState, flag: Stop): Promise<ConnectorStep> => native().connectorNext(state, flag),
  /** Milliseconds until the next start, from the previous delay (0 for the first) and the length of the run. */
  pause: (last: number, ran: number): number => native().connectorPause(last, ran),
};

export const SCRIPT_STEP = { lines: 0, end: 1, woken: 2, held: 3, long: 4 } as const;
export const SCRIPT_MODE = { read: 0, hold: 1, drop: 2 } as const;
/** kind of a script output line: 0 ignored, 1 call, 2 progress, 3 result, 4 result with an unknown value. value is JSON. */
export const SCRIPT_LINE = { ignored: 0, call: 1, progress: 2, result: 3, invalidResult: 4 } as const;

export const scriptNative = {
  create: (): ScriptState => native().scriptNew(),
  flag: (): Stop => new (native().PruvCancel)(),
  start: (state: ScriptState, flag: Stop, call: ToolCall, command: string): Promise<boolean> => native().scriptStart(state, flag, call, command),
  /** Queue send for standard input. Returns the unsent bytes. Not while a next call is pending. */
  send: (state: ScriptState, send: Uint8Array): number => native().scriptSend(state, send),
  /** Wait for output. Cancel the flag to get the call back early. */
  next: (state: ScriptState, flag: Stop, mode: number, close: boolean): Promise<ScriptStep> => native().scriptNext(state, flag, mode, close),
  /** End the command. A live command gets ms to leave. */
  end: (state: ScriptState, ms: number): Promise<ScriptEnd> => native().scriptEnd(state, ms),
  /** Read one output line and check its arguments. url is the task address, or empty. */
  line: (line: string, url: string, dryRun: boolean, rules: ScriptRules): { kind: number; value: string } => native().scriptMessage(line, url, dryRun, rules),
  /** The line that explains a failed run, from its masked standard error. Empty when there is none. */
  reason: (stderr: string): string => native().scriptReason(stderr),
};
