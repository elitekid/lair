// Shared migration checks for work-checkup.ts and work-checkup-extras.ts, preserving the original work-checkup.ts behavior.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

/** Read limit for Claude settings*.json, Codex hooks.json and Codex config.toml. */
export const CLAUDE_SETTINGS_LIMIT = 1024 * 1024;
export const HOOKS_JSON_LIMIT = 1024 * 1024;
export const CODEX_TOML_LIMIT = 4 * 1024 * 1024;

export type TextRead = { state: 'ok'; text: string } | { state: 'missing' } | { state: 'failed' };

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
export const keyOf = (path: string): string => createHash('sha256').update(path).digest('hex').slice(0, 32);

/** Read a regular file within the limit. Return missing if absent and failed for read errors, oversized files or nonregular files. */
export async function readLimited(path: string, limit: number): Promise<TextRead> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > limit) return { state: 'failed' };
    const text = await readFile(path, 'utf8');
    return text.length > limit ? { state: 'failed' } : { state: 'ok', text };
  } catch (error) { return { state: errorCode(error) === 'ENOENT' ? 'missing' : 'failed' }; }
}
