// Shell commands of native/checkpoints/commands.pruv and connector.pruv. Pruv runs them, ends their process group and removes echoed commands from the texts.
import type { SchedulePrecheckFail } from '../../shared/contracts';
import { checkpoints } from '../checkpoint-native';
import { toolCall, withStop, type Stop, type ToolCall } from '../github-native';

/** kind: 0 exit 0, 1 exit 1 without a shell error, 2 other exit code, 3 signal, 4 time limit, 5 not started, 6 cancelled. code is -1 when there is none. */
interface Observed { kind: number; code: number; hash: string; head: string }
interface Prechecked { kind: number; code: number; out: string; tail: string; cut: boolean; omitted: number; limit: number; err: string }

/** Running command of one connector task, with the output read so far and the next restart delay. */
export interface ConnectorState { readonly __connector: never }
/** kind: 0 events, 1 the command ended, 2 stopped. rows holds a key and the event data as JSON for each event. */
interface ConnectorStep { kind: number; rows: string[] }

interface CommandNative {
  PruvCancel: new () => Stop;
  connectorNew(): ConnectorState;
  connectorStart(state: ConnectorState, flag: Stop, call: ToolCall, command: string): Promise<boolean>;
  connectorNext(state: ConnectorState, flag: Stop): Promise<ConnectorStep>;
  connectorPause(last: number, ran: number): number;
  observeCommand(flag: Stop, call: ToolCall, command: string, ms: number): Promise<Observed>;
  precheckCommand(flag: Stop, call: ToolCall, command: string, ms: number, attach: boolean): Promise<Prechecked>;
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
