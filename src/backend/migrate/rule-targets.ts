// Pure target selection for rule migration, independent of the filesystem and UI wording.
// Use row engines, local files, ancestor Claude files and link status with the engine-rule-files.ts lookup table.
import type { EngineImportEngine } from '../../shared/engine-import';
import type { RuleNoteCode, RuleWriteAction } from '../../shared/requests/migrate';

/** Possible target names within the folder. */
export type TargetRel = 'AGENTS.md' | 'AGENTS.override.md' | 'CLAUDE.md' | '.claude/CLAUDE.md' | 'QWEN.md';

/** Local file presence includes dangling links. The reader checks writability. */
export interface TargetFolderFacts { agents: boolean; override: boolean; claude: boolean; claudeNested: boolean; /** QWEN.md exists. */ qwen?: boolean; /** CLAUDE.local.md counts as a Claude file but is never a target. */ claudeLocal?: boolean;
  /** OpenCode ancestor lookup up to the Git root, excluding this folder. Use agents for AGENTS.md, otherwise claude for CLAUDE.md. */
  opencodeAbove?: 'agents' | 'claude' }

export interface TargetInput {
  /** Engines on this row. */
  engines: readonly EngineImportEngine[];
  has: TargetFolderFacts;
  /** An ancestor contains CLAUDE.md, .claude/CLAUDE.md or CLAUDE.local.md. Claude reads ancestor rules too. */
  claudeAbove: boolean;
  /** Local Claude rules already import AGENTS.md (hasAgentsLink). */
  linked: boolean;
  /** Claude settings changed default AGENTS.md loading (changed). */
  claudeChanged: boolean;
}

/** body appends migrated text and link appends one @AGENTS.md import line. */
export interface TargetFile {
  rel: TargetRel;
  role: 'body' | 'link';
  action: RuleWriteAction;
  /** Line to write for link. */
  line?: string;
}

export interface TargetPlan { files: TargetFile[]; notes: RuleNoteCode[] }

const existsOf = (has: TargetFolderFacts, rel: TargetRel): boolean => (rel === 'AGENTS.md' ? has.agents : rel === 'AGENTS.override.md' ? has.override : rel === 'CLAUDE.md' ? has.claude : rel === 'QWEN.md' ? has.qwen === true : has.claudeNested);

/** Prefer local CLAUDE.md, then .claude/CLAUDE.md. Create CLAUDE.md if neither exists. */
export function claudeFileOf(has: TargetFolderFacts): TargetRel {
  return !has.claude && has.claudeNested ? '.claude/CLAUDE.md' : 'CLAUDE.md';
}

/** Import AGENTS.md via @AGENTS.md from the folder or @../AGENTS.md from .claude. */
export const linkLineOf = (rel: TargetRel): string => (rel === '.claude/CLAUDE.md' ? '@../AGENTS.md' : '@AGENTS.md');

/**
 * Targets for tool candidates.
 * Without Claude files here or above and without override, use AGENTS.md alone for all three engines. Report link-unknown if Claude settings changed.
 * For Claude alone or with Grok and existing Claude rules, use local CLAUDE.md or .claude/CLAUDE.md. Create a local file if only ancestors have rules.
 * With Codex and Claude files, use AGENTS.md or override. For Claude also add a link in CLAUDE.md, or copy the body there when Claude cannot read override.
 * Codex alone prefers override then AGENTS.md. Grok alone prefers AGENTS.md then CLAUDE.md, defaulting to AGENTS.md.
 * If local Claude rules already import AGENTS.md, put the body there without adding a link.
 * For Qwen add a missing AGENTS.md body because Qwen skips CLAUDE.md. Use QWEN.md if a new AGENTS.md would shadow OpenCode's CLAUDE.md. Link candidates already have an AGENTS.md body for Codex.
 */
export function targetsFor(input: TargetInput): TargetPlan {
  const { engines, has } = input;
  const claude = engines.includes('claude');
  const codex = engines.includes('codex');
  const grok = engines.includes('grok');
  const opencode = engines.includes('opencode');
  const qwen = engines.includes('qwen');
  const family = has.claude || has.claudeNested || has.claudeLocal === true || input.claudeAbove;
  const claudeFile = claudeFileOf(has);
  const body = new Set<TargetRel>();
  const notes: RuleNoteCode[] = [];
  let link: TargetRel | undefined;
  if (!family && !has.override) {
    body.add('AGENTS.md');
    if (claude && input.claudeChanged) notes.push('link-unknown');
  } else {
    if (codex) body.add(has.override ? 'AGENTS.override.md' : 'AGENTS.md');
    if (claude) {
      if (!family) {
        // With only override and no Claude rules, Claude falls back to AGENTS.md.
        body.add('AGENTS.md');
        if (input.claudeChanged) notes.push('link-unknown');
      } else if (input.linked) body.add('AGENTS.md');
      else if (codex && !has.override) link = claudeFile;
      else body.add(claudeFile);
    }
    // Grok reads both AGENTS.md and Claude rules. Choose a Grok-readable file if neither receives the body.
    if (grok && !link && ![...body].some(rel => rel !== 'AGENTS.override.md')) {
      body.add(has.agents ? 'AGENTS.md' : has.claude ? 'CLAUDE.md' : has.claudeNested ? '.claude/CLAUDE.md' : 'AGENTS.md');
    }
    // OpenCode reads CLAUDE.md only without AGENTS.md here or above. It skips .claude/CLAUDE.md, CLAUDE.local.md and override.
    // OpenCode shares AGENTS.md bodies written for other engines. Otherwise use an active CLAUDE.md to avoid shadowing it with a new AGENTS.md.
    if (opencode && !body.has('AGENTS.md')) {
      body.add(has.agents || input.has.opencodeAbove === 'agents' ? 'AGENTS.md' : has.claude || input.has.opencodeAbove === 'claude' ? 'CLAUDE.md' : 'AGENTS.md');
    }
  }
  // Tests confirm Qwen reads AGENTS.md and QWEN.md but skips CLAUDE.md. Add a missing AGENTS.md body unless it would shadow OpenCode's CLAUDE.md, then use QWEN.md.
  if (qwen && !body.has('AGENTS.md')) body.add(body.has('CLAUDE.md') && opencode ? 'QWEN.md' : 'AGENTS.md');
  if (body.size === 0 && !link) body.add('AGENTS.md');
  const files: TargetFile[] = [...body].map(rel => ({ rel, role: 'body', action: existsOf(has, rel) ? 'append' : 'create' }));
  if (link) files.push({ rel: link, role: 'link', action: existsOf(has, link) ? 'link-append' : 'link-create', line: linkLineOf(link) });
  return { files, notes };
}

/** Link targets prefer CLAUDE.md then .claude/CLAUDE.md. Create CLAUDE.md if neither exists. Never write CLAUDE.local.md. */
export function linkTargetOf(has: TargetFolderFacts): TargetFile {
  const rel = claudeFileOf(has);
  return { rel, role: 'link', action: existsOf(has, rel) ? 'link-append' : 'link-create', line: linkLineOf(rel) };
}

/** Copy or move from local CLAUDE.md, then .claude/CLAUDE.md. Return undefined if neither exists. */
export function bridgeSourceOf(has: TargetFolderFacts): TargetRel | undefined {
  return has.claude ? 'CLAUDE.md' : has.claudeNested ? '.claude/CLAUDE.md' : undefined;
}

/** Text excluding lines in triple-backtick or triple-tilde code fences. */
export function outsideFences(text: string): string {
  const out: string[] = [];
  let fence: { char: string; size: number } | undefined;
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (fence) {
      const close = new RegExp(`^ {0,3}\\${fence.char}{${fence.size},}[ \\t]*$`).exec(line);
      if (close) fence = undefined;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) { fence = { char: open[1]![0]!, size: open[1]!.length }; continue; }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Does the Claude file at declaringRel import this folder's AGENTS.md? Accept only imports resolving to that file.
 * CLAUDE.md accepts @AGENTS.md or @./AGENTS.md and .claude/CLAUDE.md accepts @../AGENTS.md. Exclude other AGENTS files.
 * Ignore fenced and inline code when detecting imports.
 */
export function hasAgentsLink(text: string, declaringRel: string): boolean {
  const path = declaringRel === 'CLAUDE.md' ? '(?:\\./)?' : declaringRel === '.claude/CLAUDE.md' ? '\\.\\./' : undefined;
  if (path === undefined) return false;
  const visible = outsideFences(text).replace(/`[^`\n]*`/g, '');
  return new RegExp(`(?:^|[^\\w@/.-])@${path}AGENTS\\.md(?![\\w.-])`, 'm').test(visible);
}
