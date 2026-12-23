/**
 * Per-stage runner close budgets shared by the backend and desktop main process.
 * Add backup and authentication waits because they may run consecutively. Budget other stages such as stopping active work and saving results separately.
 * These budgets cover closing and reclaiming one runner. Total app shutdown may take longer
 * because terminal cleanup (up to 8 seconds) and remote endpoint shutdown follow in sequence.
 */
export const CLOSE_BACKUP_WAIT_MS = 15_000;
export const CLOSE_AUTH_WAIT_MS = 12_000;
export const CLOSE_OTHER_STAGES_MS = 13_000;
/** Total runner close reply timeout. Reclaim the runner on expiry. Other app shutdown stages have separate budgets. */
export const BACKEND_CLOSE_RESPONSE_LIMIT_MS = CLOSE_BACKUP_WAIT_MS + CLOSE_AUTH_WAIT_MS + CLOSE_OTHER_STAGES_MS;
/** Wait for voluntary runner exit after its close reply. */
export const BACKEND_CLOSE_EXIT_WAIT_MS = 5_000;
/** Wait for exit confirmation after forced termination. */
export const BACKEND_CLOSE_KILL_CONFIRM_MS = 3_000;
