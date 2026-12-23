// Pane set limits shared by src/renderer/pane-sets.ts and the AI command table in screen-ai-commands.ts.
/** localStorage cache key shared by the UI and main process for legacy reads. Connected windows append '@<host ID>' via storage-scope.ts. */
export const PANE_SETS_STORAGE_KEY = 'lair-next.paneSets.v1';
export const PANE_SET_LAST_CHOSEN_KEY = 'lair-next.paneSets.lastChosen';
/** Set limit matching Cmd/Ctrl+1–9. */
export const PANE_SETS_MAX = 9;
/** Cap sets and IDs per legacy read or request. Backend validation and UI legacy reads allow more than 9 to filter only oversized corrupt data. */
export const PANE_SETS_IMPORT_MAX = 64;
/** Maximum set name length in characters. */
export const PANE_SET_NAME_MAX = 40;
/** Maximum JSON characters per backend set record. Return oversized sets in overflow without saving them. */
export const PANE_SET_RECORD_MAX = 256 * 1024;
