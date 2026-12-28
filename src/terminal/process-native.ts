/** Terminal and worker plans exposed by the processes module. */
export interface TerminalNative {
  terminationPlan(pid: number, recorded: string | null): Uint8Array;
  signalRun(pids: Float64Array, root: number, verified: boolean, signal: number): void;
  macBootId(output: string, unknown: string): string;
  readReservedPs(args: readonly string[], deadline: number, now: number, wall: number, cap: number, platform: string, tracking: boolean): Promise<Uint8Array | null>;
  workerPlan(): readonly number[];
  adoptRun(ps: Uint8Array, root: number, self: number, starts: readonly string[]): Float64Array;
  screenOrphans(plan: Float64Array, parsed: readonly number[]): number;
  terminalInputPlan(): Float64Array;
  terminalEvent(rows: Float64Array, kind: number, viewer: number, x: number, y: number, text: string, urls: Float64Array): number;
  hiddenExpirations(times: Float64Array, now: number): number;
  hiddenOutput(text: string, units: number, left: number, cuts: Float64Array): number;
  cleanupSummary(rows: Float64Array, extra: boolean): number;
}

export const TERMINAL_NATIVE: readonly (keyof TerminalNative)[] = [
  'terminationPlan', 'signalRun', 'macBootId', 'readReservedPs', 'workerPlan', 'adoptRun', 'screenOrphans',
  'terminalInputPlan', 'terminalEvent', 'hiddenExpirations', 'hiddenOutput', 'cleanupSummary',
];
