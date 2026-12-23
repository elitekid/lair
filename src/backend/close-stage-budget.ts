import { CLOSE_AUTH_WAIT_MS, CLOSE_BACKUP_WAIT_MS } from '../shared/close-budget';

/**
 * Add sequential shutdown waits for backup (15 seconds from the start of waiting) and authentication tasks (12 seconds).
 * The desktop uses this for its overall timeout. Exclude cancellation, result persistence, other stages and runtime exit confirmation.
 */
export function closeStageBudgetMs(): { backup: number; authWait: number; total: number } {
  const backup = CLOSE_BACKUP_WAIT_MS;
  const authWait = CLOSE_AUTH_WAIT_MS;
  return { backup, authWait, total: backup + authWait };
}
