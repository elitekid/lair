// Shared policy limits for browser_read and tab copy attachments.
// Inject these desktop-only values into page scripts to avoid duplicating numbers.

/** Frame count and depth per read, with the top document at depth 0. */
export const FRAME_LIMIT = 10;
export const FRAME_DEPTH = 3;

/** Output bytes per read including headers for tree, diff, Markdown pages and network lists. */
export const READ_OUTPUT_BYTES = 8192;
/** Total time budget in ms for Markdown reads inside frames. */
export const MD_FRAMES_MS = 4000;

/** Markdown traversal stops at element visit, output character or elapsed time (ms) limits. */
export const MD_MAX_VISITS = 30_000;
export const MD_MAX_CHARS = 200_000;
export const MD_MAX_MS = 1500;
/** Markdown limits for URL length, table columns and rows, list indentation, pre text and cell characters. */
export const MD_URL_CHARS = 300;
export const MD_TABLE_COLS = 20;
export const MD_TABLE_ROWS = 200;
export const MD_LIST_DEPTH = 6;
export const MD_PRE_CHARS = 20_000;
export const MD_CELL_CHARS = 300;

/** Omit diff baselines exceeding row count or key byte limits. */
export const DIFF_MAX_LINES = 3000;
export const DIFF_MAX_BYTES = 256 * 1024;

/** Per-read limits for draggable and focus-only auxiliary rows. Exclude auxiliary rows from baseline count and bytes to preserve existing rows. */
export const DRAGGABLE_LIMIT = 60;
export const AUX_LINE_LIMIT = 100;

/** Tab copy body limit in bytes. */
export const COPY_BODY_BYTES = 64 * 1024;
/** Copies retained per conversation and conversations retained in the table. */
export const COPY_TABLE_PER_SESSION = 32;
export const COPY_TABLE_SESSIONS = 50;
/** Copies to fingerprint again before sending and time per copy in ms. */
export const COPY_CHECK_COUNT = 5;
export const COPY_CHECK_MS = 1000;
/** Copy read timeout and document readiness wait after restoring suspended tabs, both in ms. */
export const COPY_READ_MS = 8000;
export const COPY_READY_MS = 5000;

/** Shared browser_screenshot limits for manual and task tabs, including longest image and thumbnail edges in px and JPEG bytes. */
export const SHOT_LONG_SIDE = 1280;
export const SHOT_THUMB_SIDE = 320;
export const SHOT_BYTES = 400 * 1024;
