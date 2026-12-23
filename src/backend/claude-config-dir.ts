import { homedir } from 'node:os';
import { join } from 'node:path';

/** Resolve Claude home as the engine does via CLAUDE_CONFIG_DIR or ~/.claude. This dependency-free module avoids cycles between engine and skill imports. */
export function claudeConfigDir(): string { return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'); }
