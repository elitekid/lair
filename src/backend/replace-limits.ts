// Share project replacement limits between preview (project-files.ts) and apply validation (inputs/project-files.ts) so validation accepts what preview allows.
// Keep only constants here to avoid loading file or command handlers during input validation.
export const REPLACE_FILES = 2000;
export const REPLACE_MATCHES = 20000;
/** Maximum match length preview can send. Skip files containing longer matches. */
export const REPLACE_MATCH_TEXT = 10000;
