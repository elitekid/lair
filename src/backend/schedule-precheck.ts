import { SHELL_DIAGNOSTIC, runLocalCommand, type PrecheckOutcome } from './automation/local-command';

/**
 * Run a single-line scheduled precheck in the schedule directory with the user's shell.
 * Classify the result by exit code. Call automation/local-command.ts with a 60-second timeout.
 * The caller redacts secrets and truncates text. Never log the original command.
 */
export const PRECHECK_TIMEOUT_MS = 60_000;
export { PRECHECK_COLLECT_BYTES, TERMINATE_CAP_MS, precheckEnvironment, type PrecheckOutcome } from './automation/local-command';

/**
 * Redact commands echoed by the shell on syntax errors. Replace occurrences of the trimmed command with '…'
 * and drop entire lines containing it. For commands under 12 characters only replace matches to avoid dropping ordinary output.
 */
export function redactCommandEcho(text: string, command: string): string {
  // Drop entire shell diagnostic lines (bash: -c:, bash: eval:, zsh:1:, (eval):1:) because they may echo command fragments.
  text = text.split('\n').filter(line => !SHELL_DIAGNOSTIC.test(line)).join('\n');
  const needle = command.trim();
  if (!needle || !text.includes(needle)) return text;
  if (needle.length < 12) return text.split(needle).join('…');
  return text.split('\n').filter(line => !line.includes(needle)).join('\n');
}

export function runPrecheck(command: string, cwd: string, signal?: AbortSignal): Promise<PrecheckOutcome> {
  return runLocalCommand(command, cwd, PRECHECK_TIMEOUT_MS, signal);
}
