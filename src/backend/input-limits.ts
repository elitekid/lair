// Only limits and format constants shared by input validation and processing.
export const ENGINE_PATH_MAX = 4096;
/** Path field length limit re-exported by src/backend/inputs/common.ts. */
export { PATH_MAX } from '../shared/input-limits';
/** Longest command and file change text an approval card accepts. */
export const APPROVAL_COMMAND_MAX = 65536;
export const APPROVAL_DETAILS_MAX = 512 * 1024;
/** Device ID format for remote requests. */
export const AUDIT_ID_TEXT = /^[A-Za-z0-9._:-]{1,120}$/;
/** Lair user skill ID (randomUUID). */
export const CUSTOM_SKILL_ID = /^[a-f0-9-]{36}$/i;
