// Text checks on Claude rule files shared with requests/rules. Rule target selection is in native/checkpoints/work_rules.pruv.
import { migrateNative } from './native';

/** Text excluding lines in triple-backtick or triple-tilde code fences. */
export const outsideFences = (text: string): string => {
  const out = migrateNative().cwOutside(text);
  return out === '\r' ? text : out;
};

/**
 * Does the Claude file at declaringRel import this folder's AGENTS.md? Accept only imports resolving to that file.
 * CLAUDE.md accepts @AGENTS.md or @./AGENTS.md and .claude/CLAUDE.md accepts @../AGENTS.md. Exclude other AGENTS files.
 * Ignore fenced and inline code when detecting imports. The rule check reads it in the same native module.
 */
export const hasAgentsLink = (text: string, declaringRel: string): boolean => migrateNative().cwAgentsLink(text, declaringRel);
