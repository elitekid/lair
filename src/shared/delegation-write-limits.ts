// Shared write delegation limits.
/** Candidate cap, default and maximum timeout in minutes, and limit on ignored new paths. */
export const WRITE_ATTEMPTS_MAX = 3;
export const WRITE_TIMEOUT_DEFAULT = 30;
export const WRITE_TIMEOUT_MAX = 120;
export const WRITE_IGNORED_NEW_MAX = 20;
/** Maximum apply and undo records per write delegation. Storage drops the oldest first. */
export const WRITE_OPS_MAX = 40;
/** Maximum changed files per candidate. Treat overflow as an unavailable list and block application. */
export const WRITE_FILES_MAX = 3000;
/** Raw blocked and filesError message limit. Truncate oversized values on reload to preserve the block. */
export const WRITE_BLOCKED_MAX = 2000;
export const WRITE_FILES_ERROR_MAX = 1000;
