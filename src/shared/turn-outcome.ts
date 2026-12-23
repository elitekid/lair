// Shared completion checks for progress chips, tool rows and result cards.
// Derive display status while preserving raw engine status and exitCode.
import type { Activity, Turn } from './contracts';
import { t as resultText } from './i18n/result';

const SEARCH_PROGRAMS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'findstr']);
/** Shell syntax disabling the exit 1 no-match exception includes pipes, chaining, redirects, command substitution and newlines. */
const SHELL_SYNTAX = /[|;&<>`\n\r]|\$\(|\$\{/;

function unquote(value: string): string {
  const quote = value[0];
  return value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value;
}

// Keep PowerShell -Command and cmd /c wrapped and ineligible because shells can remap external exit codes.
const SHELLS = new Set(['sh', 'bash', 'zsh']);
const WRAPPER = /^\s*("[^"]+"|'[^']+'|\S+)\s+(?:-[A-Za-z]+\s+)*?-[A-Za-z]*c\s+([\s\S]+?)\s*$/;

/** Strip one sh, bash or zsh -c or -lc wrapper from the app server command. Leave other commands intact. */
function unwrapShell(command: string): string {
  const match = WRAPPER.exec(command);
  if (!match || !SHELLS.has(baseName(match[1]))) return command.trim();
  return unquote(match[2].trim());
}

function baseName(token: string): string {
  return (unquote(token).split(/[\\/]/).at(-1) ?? '').toLowerCase().replace(/\.exe$/, '');
}

/**
 * Check for direct search programs where exit 1 means no matches (grep, rg, git grep, findstr and ag).
 * Use the original app server command. Exclude pipes, semicolons, &&, ||, redirects, command substitution and unresolved shell wrappers.
 */
export function isPlainSearchCommand(command: string | undefined): boolean {
  if (!command) return false;
  const inner = unwrapShell(command);
  if (!inner || SHELL_SYNTAX.test(inner)) return false;
  const tokens = inner.split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const first = baseName(tokens[0]);
  if (first === 'git') return tokens[1] === 'grep';
  return SEARCH_PROGRAMS.has(first);
}

export type ActivityOutcome = 'running' | 'ok' | 'no-result' | 'failed' | 'declined';

/**
 * Classify progress entries for display in this order.
 * Exclude rejected entries from failures, then treat searchExempt exit 1 as no matches even on failed entries.
 * Otherwise a failed status or nonzero exit code means failure. Legacy entries without searchExempt get no exception.
 */
export function activityOutcome(activity: Pick<Activity, 'kind' | 'status' | 'exitCode' | 'searchExempt'>): ActivityOutcome {
  if (activity.status === 'declined') return 'declined';
  if (activity.kind === 'command' && activity.searchExempt === true && activity.exitCode === 1) return 'no-result';
  if (activity.status === 'failed' || (activity.exitCode !== undefined && activity.exitCode !== 0)) return 'failed';
  return activity.status === 'running' ? 'running' : 'ok';
}

/** Collect only failed commands, excluding rejections and empty search results. */
export function failedCommands(turn: Pick<Turn, 'activity'>): Activity[] {
  return (turn.activity ?? []).filter(entry => entry.kind === 'command' && activityOutcome(entry) === 'failed');
}

export type FinishedTone = 'ok' | 'warn' | 'error' | 'stopped';
export interface FinishedState {
  /** Completed, failed, interrupted or awaiting verification. */
  label: string;
  tone: FinishedTone;
  failedCommands: number;
}

/** Status label and color for finished requests, undefined while running. */
export function finishedState(turn: Pick<Turn, 'status' | 'activity'>): FinishedState | undefined {
  switch (turn.status) {
    case 'running': case 'waiting-approval': case 'stopping': return undefined;
    case 'failed': return { label: resultText('result.outcome.failed'), tone: 'error', failedCommands: 0 };
    case 'interrupted': return { label: resultText('result.outcome.interrupted'), tone: 'stopped', failedCommands: 0 };
    case 'unknown': return { label: resultText('result.outcome.unknown'), tone: 'warn', failedCommands: 0 };
    default:
      // Report failed command counts while preserving the completed request's label and color.
      return { label: resultText('result.outcome.done'), tone: 'ok', failedCommands: failedCommands(turn).length };
  }
}
