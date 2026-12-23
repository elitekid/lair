/** Delegations time out after 15 minutes, allow unlimited concurrency and include up to 80,000 result characters per delivery. */
/** Command delegations default to 60 minutes (1–180), allow 8,000 characters and unlimited concurrency, and flag review at 30 minutes. */
export const COMMAND_DEFAULT_MINUTES = 60;
/** Data subdirectory containing output files by delegation ID. */
export const OUTPUT_FOLDER = 'delegation-output';
/** Worktree setup timeout in minutes and trailing output lines retained on failure. */
export const SETUP_MINUTES = 30;
export const SETUP_TAIL_LINES = 200;
/** Process and result file recheck interval in ms for unknown outcomes. */
export const UNKNOWN_RECHECK_MS = 30_000;
/** Result file monitoring window in ms after gone or user release ends process checks. Exceeds supervisor cleanup (~22 seconds). Always read once at startup. */
export const UNKNOWN_RESULT_WATCH_MS = 10 * 60_000;
