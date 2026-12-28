import type { SchedulePrecheckFail } from '../shared/contracts';
import { RAN, RAN_FAIL, precheckCommand, shellCall } from './automation/command-native';
import { precheckEnvironment } from './automation/local-command';

/**
 * Run a single-line scheduled precheck in the schedule directory with the user's shell.
 * Classify the result by exit code. The texts no longer hold the command the shell repeats in its messages.
 * The caller redacts secrets and truncates text. Never log the original command.
 */
const PRECHECK_TIMEOUT_MS = 60_000;
export { TERMINATE_CAP_MS } from './automation/local-command';

export type PrecheckOutcome =
  /** Empty texts unless output is attached. A stdout over stdoutLimitBytes keeps only that much from its start, plus its end. */
  | { kind: 'run'; stdout: string; stdoutLimitBytes: number; stdoutTail?: string; stdoutOmittedBytes?: number }
  | { kind: 'empty' }
  | { kind: 'fail'; fail: SchedulePrecheckFail; exitCode?: number; stderr: string }
  /** Cancelled at shutdown. Skip execution and leave the run for startup reconciliation. */
  | { kind: 'aborted' };

export async function runPrecheck(command: string, cwd: string, attach: boolean, signal?: AbortSignal): Promise<PrecheckOutcome> {
  const ran = await precheckCommand(shellCall(cwd, precheckEnvironment()), command, PRECHECK_TIMEOUT_MS, attach, signal);
  if (ran.kind === RAN.aborted) return { kind: 'aborted' };
  if (ran.kind === RAN.ok) return { kind: 'run', stdout: ran.out, stdoutLimitBytes: ran.limit, ...(ran.cut ? { stdoutTail: ran.tail, stdoutOmittedBytes: ran.omitted } : {}) };
  if (ran.kind === RAN.empty) return { kind: 'empty' };
  return { kind: 'fail', fail: RAN_FAIL[ran.kind], ...(ran.kind === RAN.exit ? { exitCode: ran.code } : {}), stderr: ran.err };
}
