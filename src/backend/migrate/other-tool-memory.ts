// Memory file locations for other tools, with enumeration, reading, section extraction and memory setting checks.
// Use asynchronous reads only. Never write or delete memories. Return codes for the UI to interpret.
// Engine homes are sensitive. As with user rules, require a regular file without symlinks whose real path stays within the resolved memory folder.
// The resolved memory folder must be inside engine home or outside sensitive locations.
// Official sources for confirmed file-based locations
//   Claude Code uses <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded folder or repo>/memory/*.md (MEMORY.md index and topic files) and autoMemoryDirectory. https://code.claude.com/docs/en/memory
//   Codex uses <CODEX_HOME or ~/.codex>/memories/memory_summary.md, falling back to memories_v2/memory_summary.md. Skip raw_memories and rollout_summaries.
//                https://learn.chatgpt.com/docs/customization/memories , https://raw.githubusercontent.com/openai/codex/main/codex-rs/memories/write/templates/memories/consolidation_v2.md
//   Qwen Code uses <QWEN_HOME or ~/.qwen>/memories/*.md, <runtime>/projects/<folder name>/memory/*.md (QWEN_RUNTIME_DIR, QWEN_HOME, then ~/.qwen), local .qwen/team-memory/*.md and global QWEN.md's ## Qwen Added Memories section.
//                https://qwenlm.github.io/qwen-code-docs/en/users/features/memory/ , https://qwenlm.github.io/qwen-code-docs/en/developers/tools/memory/
//   Gemini CLI uses only ## Gemini Added Memories in ~/.gemini/GEMINI.md and local GEMINI.md. The remaining text belongs to rules.
//                https://geminicli.com/docs/tools/memory/ , https://google-gemini.github.io/gemini-cli/docs/tools/memory.html
//   Grok Build uses ~/.grok/memory/*.md without recursion. https://x.ai/news/grok-build-memory , https://raw.githubusercontent.com/xai-org/grok-build/main/crates/codegen/xai-grok-shell/README.md
//   Windsurf files at ~/.codeium/windsurf/memories/*.pb are binary. Show one notice without reading them. https://www.reddit.com/r/Codeium/comments/1id4ih8/
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SHORT_MEMORY_LIMIT, memoryChars } from '../../shared/common-memory';
import { singleLineMemory } from '../../logic/memory-line';
import type { MemoryGuide, MemoryToolId } from '../../shared/requests/migrate';
import { claudeProjectName, NAME_PREFIX, qwenGlobalDir, qwenProjectName, qwenRuntimeDir } from '../engine-import';
import { samePath, withinPath } from '../path-compare';
import { splitMemoryText, type MemorySplitItem } from './memory-split';
import { READ_TOTAL_LIMIT, RULE_FILE_LIMIT, TOOL_FILES_LIMIT, ENTRY_LIMIT, gitRootOf, splitFrontmatter } from './other-tool-rules';

const SETTINGS_LIMIT = 1024 * 1024;
const LINE_BREAK = /\r\n|\r|\n/;
const QWEN_SECTION = 'Qwen Added Memories';
const GEMINI_SECTION = 'Gemini Added Memories';

export interface MemoryCollectInput {
  folder: string;
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Claude home (CLAUDE_CONFIG_DIR or ~/.claude) and Codex home (CODEX_HOME or ~/.codex). */
  claudeHome: string;
  codexHome: string;
  /** Is the real path sensitive? */
  sensitive(realPath: string): boolean;
}

/** Entries extracted from one file. */
export interface MemoryFileSource {
  tool: MemoryToolId;
  /** repo covers folder and Git root memories, user covers personal memories. */
  scope: 'repo' | 'user';
  /** Display path relative to the folder or prefixed with ~/ under home. */
  display: string;
  items: MemorySplitItem[];
  /** Truncated after 200 entries. */
  more: boolean;
  /** Does the engine currently read this file? Claude uses only autoMemoryDirectory when set, otherwise the default. */
  engineReads: boolean;
}

export interface MemoryFound {
  sources: MemoryFileSource[];
  /** Unsupported format notice (Windsurf .pb). */
  guides: MemoryGuide[];
  /** Unreadable files. */
  problems: Array<{ tool: MemoryToolId; display: string; code: 'too-large' | 'not-utf8' | 'unreadable' }>;
  /** More may exist after reaching 40 files per tool, 8 MiB total or 2,000 inspected entries. */
  more: boolean;
}

/** Memory usage is on, off or unknown if settings could not be read. */
export interface MemoryFacts {
  claude: 'on' | 'off' | 'unknown';
  codex: 'on' | 'off' | 'unknown';
  /** Claude user autoMemoryDirectory as an absolute path with ~/ expanded. */
  autoMemoryDirectory?: string;
}

const slash = (path: string): string => path.split(sep).join('/');
const errorCodeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

// Check whether engines use memory

type Bounded = { state: 'ok'; text: string } | { state: 'missing' } | { state: 'failed' };

/** Read a regular file as text within the limit. Return missing if absent and failed for links, oversized files or read errors. */
async function readBounded(path: string, limit: number): Promise<Bounded> {
  let info;
  try { info = await lstat(path); } catch (error) { return errorCodeOf(error) === 'ENOENT' || errorCodeOf(error) === 'ENOTDIR' ? { state: 'missing' } : { state: 'failed' }; }
  if (!info.isFile() || info.size > limit) return { state: 'failed' };
  try { return { state: 'ok', text: await readFile(path, 'utf8') }; } catch { return { state: 'failed' }; }
}

/** Expand ~/ under home. Return undefined for nonabsolute paths. */
function expandHome(value: string, home: string): string | undefined {
  const given = value.trim();
  const full = given === '~' ? home : given.startsWith('~/') || given.startsWith('~\\') ? join(home, given.slice(2)) : given;
  return full !== '' && isAbsolute(full) ? full : undefined;
}

/**
 * Read Claude auto memory status and user autoMemoryDirectory. CLAUDE_CODE_DISABLE_AUTO_MEMORY overrides settings with 1 for off
 * and 0 for on. Missing settings default to on. Unreadable settings give unknown.
 */
async function readClaudeFacts(input: Pick<MemoryCollectInput, 'env' | 'home' | 'claudeHome'>): Promise<Pick<MemoryFacts, 'claude' | 'autoMemoryDirectory'>> {
  const flag = input.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY?.trim().toLowerCase();
  const forced: 'on' | 'off' | undefined = flag === '1' || flag === 'true' ? 'off' : flag === '0' || flag === 'false' ? 'on' : undefined;
  const read = await readBounded(join(input.claudeHome, 'settings.json'), SETTINGS_LIMIT);
  let enabled: boolean | undefined;
  let directory: string | undefined;
  let failed = read.state === 'failed';
  if (read.state === 'ok') {
    try {
      const value = JSON.parse(read.text.charCodeAt(0) === 0xfeff ? read.text.slice(1) : read.text) as unknown;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const settings = value as Record<string, unknown>;
        if (typeof settings.autoMemoryEnabled === 'boolean') enabled = settings.autoMemoryEnabled;
        if (typeof settings.autoMemoryDirectory === 'string') directory = expandHome(settings.autoMemoryDirectory, input.home);
      } else failed = true;
    } catch { failed = true; }
  }
  const claude: MemoryFacts['claude'] = forced ?? (enabled === false ? 'off' : failed ? 'unknown' : 'on');
  return { claude, ...(directory ? { autoMemoryDirectory: directory } : {}) };
}

/** Codex config.toml [features] memories. Missing files default to off and unreadable files give unknown. */
async function readCodexMemories(codexHome: string): Promise<MemoryFacts['codex']> {
  const read = await readBounded(join(codexHome, 'config.toml'), SETTINGS_LIMIT);
  if (read.state === 'missing') return 'off';
  if (read.state === 'failed') return 'unknown';
  let table = '';
  let found: boolean | undefined;
  for (const raw of read.text.split(LINE_BREAK)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const end = line.indexOf(']');
      table = line.slice(line.startsWith('[[') ? 2 : 1, end < 0 ? undefined : end).trim();
      continue;
    }
    const key = /^(features\s*\.\s*)?memories\s*=\s*(true|false)\b/.exec(line);
    if (key && ((key[1] === undefined && table === 'features') || (key[1] !== undefined && table === ''))) { found = key[2] === 'true'; continue; }
    if (table === '') {
      const inline = /^features\s*=\s*\{[^}]*\bmemories\s*=\s*(true|false)\b/.exec(line);
      if (inline) found = inline[1] === 'true';
    }
  }
  return found === true ? 'on' : 'off';
}

/** Determine engine memory usage from just two settings files. */
export async function readMemoryFacts(input: Pick<MemoryCollectInput, 'env' | 'home' | 'claudeHome' | 'codexHome'>): Promise<MemoryFacts> {
  const [claude, codex] = await Promise.all([readClaudeFacts(input), readCodexMemories(input.codexHome)]);
  return { ...claude, codex };
}

// Pure text operations

/** Body under ## title up to the next heading of equal or higher rank. Return undefined if absent. */
export function sectionOf(text: string, title: string): string | undefined {
  const wanted = title.trim().toLowerCase();
  let inside = false;
  const out: string[] = [];
  for (const line of text.split(LINE_BREAK)) {
    const trimmed = line.trim();
    let level = 0;
    while (trimmed[level] === '#') level += 1;
    if (level > 0 && level <= 6 && (trimmed[level] === ' ' || trimmed[level] === '\t')) {
      let name = trimmed.slice(level).trim();
      while (name.endsWith('#')) name = name.slice(0, -1);
      if (inside && level <= 2) break;
      if (!inside && level === 2 && name.trim().toLowerCase() === wanted) { inside = true; continue; }
    }
    if (inside) out.push(line);
  }
  return inside ? out.join('\n') : undefined;
}

/** Detect a link to another .md file in a Claude MEMORY.md index line. Check only 300 characters after each ]( to avoid backtracking. */
function linksToMarkdown(line: string): boolean {
  let from = 0;
  for (;;) {
    const at = line.indexOf('](', from);
    if (at < 0) return false;
    const rest = line.slice(at + 2, at + 302);
    const end = rest.indexOf(')');
    if (end >= 0) {
      const target = (rest.slice(0, end).split('#')[0] ?? '').trim();
      if (target.toLowerCase().endsWith('.md') && !/^[a-z][a-z0-9+.-]*:/i.test(target)) return true;
    }
    from = at + 2;
  }
}

/** Remove index lines linking to other files from MEMORY.md. */
export function dropIndexLines(text: string): string {
  return text.split(LINE_BREAK).filter(line => !linksToMarkdown(line)).join('\n');
}

/** Strip the first-line version marker (HTML comment or version/v2 form) from Codex memory_summary.md. */
export function dropVersionLine(text: string): string {
  const lines = text.split(LINE_BREAK);
  const at = lines.findIndex(line => line.trim() !== '');
  if (at < 0) return '';
  const first = lines[at]!.trim();
  const marker = (first.startsWith('<!--') && first.endsWith('-->')) || /^\[?(?:memory[_ -]?summary[ _:=-]*)?v(?:ersion)?[ _:=-]*[0-9][\w.]*\]?$/i.test(first) || /^version\s*[:=]\s*\S+$/i.test(first);
  return marker ? lines.slice(at + 1).join('\n') : text;
}

/** Strip Claude topic front matter (name, description, type). Keep bodies up to 500 characters as one entry and split longer ones. */
export function topicItems(raw: string): { items: MemorySplitItem[]; more: boolean } {
  const split = splitFrontmatter(raw);
  const nameValue = split.front?.values.name;
  const name = typeof nameValue === 'string' && nameValue.trim() ? clip(nameValue.trim(), 80) : undefined;
  const body = split.body;
  if (body.trim() === '') return { items: [], more: false };
  const flat = singleLineMemory(clip(body, SHORT_MEMORY_LIMIT * 4));
  if (flat !== undefined && memoryChars(flat) <= SHORT_MEMORY_LIMIT && body.length <= SHORT_MEMORY_LIMIT * 4) return { items: [{ text: flat, ...(name ? { section: name } : {}) }], more: false };
  const result = splitMemoryText(body);
  return { items: result.items.map(item => (item.section || !name ? item : { ...item, section: name })), more: result.more };
}

// Enumerate and read files

interface Ctx {
  input: MemoryCollectInput;
  sources: MemoryFileSource[];
  guides: MemoryGuide[];
  problems: MemoryFound['problems'];
  more: boolean;
  examined: number;
  read: number;
  perTool: Map<MemoryToolId, number>;
  seen: Set<string>;
}

const foldPath = (path: string, platform: NodeJS.Platform): string => (platform === 'darwin' || platform === 'win32' ? path.toLowerCase() : path);

/** Display paths relative to the folder, with ~/ under home, or unchanged elsewhere. */
function displayOf(path: string, input: MemoryCollectInput): string {
  if (withinPath(input.folder, path, false, input.platform)) return slash(relative(input.folder, path));
  const part = relative(input.home, path);
  if (part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)) return `~/${slash(part)}`;
  return path;
}

/**
 * Return the resolved memory folder only if it falls under resolved engine home or outside sensitive locations, even for links.
 * Return undefined for missing paths and non-directories.
 */
async function allowedDir(ctx: Ctx, dir: string, engineHome: string | undefined): Promise<string | undefined> {
  let real: string;
  try {
    real = await realpath(dir);
    if (!(await lstat(real)).isDirectory()) return undefined;
  } catch { return undefined; }
  if (engineHome !== undefined) {
    try { if (withinPath(await realpath(engineHome), real, true, ctx.input.platform)) return real; } catch { /* Check sensitivity below if engine home is absent. */ }
  }
  return ctx.input.sensitive(real) ? undefined : real;
}

type FileRead = { text: string } | { problem: 'too-large' | 'not-utf8' | 'unreadable' } | 'budget' | undefined;

/** Read a regular non-symlink file resolved inside the memory folder, up to 256 KiB per file and 8 MiB total. */
async function takeFile(ctx: Ctx, tool: MemoryToolId, realDir: string, name: string): Promise<FileRead> {
  const path = join(realDir, name);
  let info;
  try { info = await lstat(path); } catch { return undefined; }
  if (info.isSymbolicLink() || !info.isFile()) return undefined;
  try { if (!withinPath(realDir, await realpath(path), false, ctx.input.platform)) return undefined; } catch { return { problem: 'unreadable' }; }
  if (info.size > RULE_FILE_LIMIT) return { problem: 'too-large' };
  if ((ctx.perTool.get(tool) ?? 0) >= TOOL_FILES_LIMIT || ctx.read + info.size > READ_TOTAL_LIMIT) { ctx.more = true; return 'budget'; }
  ctx.read += info.size;
  let bytes: Buffer;
  try { bytes = await readFile(path); } catch { return { problem: 'unreadable' }; }
  if (bytes.length > RULE_FILE_LIMIT) return { problem: 'too-large' };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
  } catch { return { problem: 'not-utf8' }; }
}

/** Read each real path once and collect entries produced by convert. */
async function addFile(
  ctx: Ctx, tool: MemoryToolId, scope: 'repo' | 'user', realDir: string, name: string,
  convert: (text: string) => { items: MemorySplitItem[]; more: boolean }, engineReads = true,
): Promise<void> {
  const path = join(realDir, name);
  const key = foldPath(path, ctx.input.platform);
  if (ctx.seen.has(key)) return;
  const display = displayOf(path, ctx.input);
  const got = await takeFile(ctx, tool, realDir, name);
  if (got === undefined || got === 'budget') return;
  ctx.seen.add(key);
  if ('problem' in got) { ctx.problems.push({ tool, display, code: got.problem }); return; }
  ctx.perTool.set(tool, (ctx.perTool.get(tool) ?? 0) + 1);
  const made = convert(got.text);
  if (made.items.length) ctx.sources.push({ tool, scope, display, items: made.items, more: made.more, engineReads });
}

const plainItems = (text: string): { items: MemorySplitItem[]; more: boolean } => {
  const result = splitMemoryText(text);
  return { items: result.items, more: result.more };
};

/** List .md names alphabetically. Set more if over 2,000 entries need inspection. */
async function markdownNames(ctx: Ctx, realDir: string): Promise<string[]> {
  let names: string[];
  try { names = (await readdir(realDir)).filter(name => name.toLowerCase().endsWith('.md')).sort(); } catch { return []; }
  const room = Math.max(0, ENTRY_LIMIT - ctx.examined);
  if (names.length > room) { ctx.more = true; names = names.slice(0, room); }
  ctx.examined += names.length;
  return names;
}

async function addDirectory(
  ctx: Ctx, tool: MemoryToolId, scope: 'repo' | 'user', dir: string, engineHome: string | undefined,
  convert: (name: string, text: string) => { items: MemorySplitItem[]; more: boolean }, engineReads = true,
): Promise<void> {
  const real = await allowedDir(ctx, dir, engineHome);
  if (!real) return;
  for (const name of await markdownNames(ctx, real)) await addFile(ctx, tool, scope, real, name, text => convert(name, text), engineReads);
}

/** Collect only the requested section of a named file in the folder. */
async function addSection(ctx: Ctx, tool: MemoryToolId, scope: 'repo' | 'user', dir: string, name: string, engineHome: string | undefined, title: string): Promise<void> {
  const real = await allowedDir(ctx, dir, engineHome);
  if (!real) return;
  await addFile(ctx, tool, scope, real, name, text => {
    const section = sectionOf(text, title);
    return section === undefined ? { items: [], more: false } : plainItems(section);
  });
}

/** Follow a worktree's .git file to the shared repository's main folder using two small reads. Return undefined outside linked worktrees. */
async function mainRepoOf(root: string): Promise<string | undefined> {
  const dotGit = join(root, '.git');
  try {
    const info = await lstat(dotGit);
    if (!info.isFile() || info.size > 4096) return undefined;
    const match = /^gitdir:[ \t]*(\S[^\r\n]*)/m.exec(await readFile(dotGit, 'utf8'));
    if (!match) return undefined;
    const gitDir = resolve(root, match[1]!.trim());
    const common = await readBounded(join(gitDir, 'commondir'), 512);
    if (common.state !== 'ok') return undefined;
    const commonDir = resolve(gitDir, common.text.trim());
    return basename(commonDir) === '.git' ? dirname(commonDir) : undefined;
  } catch { return undefined; }
}

/** Claude memory candidates use encoded names for the row folder and Git root (main folder for worktrees), plus the configured directory. Deduplicate by real path. */
async function claudeMemoryDirs(ctx: Ctx, bases: string[], facts: MemoryFacts): Promise<Array<{ dir: string; engineReads: boolean }>> {
  const { input } = ctx;
  const projects = join(input.claudeHome, 'projects');
  const names = [...new Set(bases.map(base => claudeProjectName(base, input.env)))].filter(name => name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name));
  const dirs: string[] = [];
  let listed: string[] | undefined;
  for (const name of names) {
    if (name.length <= NAME_PREFIX) { dirs.push(join(projects, name, 'memory')); continue; }
    // Match the first 200 characters because Claude truncates long names and appends a hash.
    listed ??= await readdir(projects).catch(() => [] as string[]);
    const prefix = name.slice(0, NAME_PREFIX);
    for (const entry of listed) if (entry.startsWith(prefix) && !/[\\/\0]/.test(entry)) dirs.push(join(projects, entry, 'memory'));
  }
  if (facts.autoMemoryDirectory) dirs.push(facts.autoMemoryDirectory);
  const real = new Map<string, string>();
  for (const dir of dirs) {
    try { const found = await realpath(dir); real.set(foldPath(found, input.platform), dir); } catch { /* Skip missing folders. */ }
  }
  // Claude reads only the custom folder if set. It wins real-path ties. Otherwise Claude reads the default location.
  return [...real.values()].map(dir => ({ dir, engineReads: !facts.autoMemoryDirectory || dir === facts.autoMemoryDirectory }));
}

/**
 * List and split other tools' memory files without writing. Set more on overflow (40 files per tool, 256 KiB each, 8 MiB total, 2,000 entries inspected).
 * For Claude check both the row folder and Git root (main repository folder for worktrees).
 */
export async function collectToolMemories(input: MemoryCollectInput, facts: MemoryFacts): Promise<MemoryFound> {
  const ctx: Ctx = { input, sources: [], guides: [], problems: [], more: false, examined: 0, read: 0, perTool: new Map(), seen: new Set() };
  const folder = resolve(input.folder);
  const bases = [folder];
  const root = await gitRootOf(folder, input.home, input.platform);
  if (root && !samePath(root, folder, input.platform)) bases.push(root);
  // Check Qwen team-memory and Gemini GEMINI.md only in the row folder and Git root. Only Claude shares memory with the main worktree.
  const repoBases = [...bases];
  const main = root ? await mainRepoOf(root) : undefined;
  if (main && !bases.some(base => samePath(base, main, input.platform))) bases.push(main);

  // For Claude remove links to other files from MEMORY.md and strip front matter from topic files.
  for (const { dir, engineReads } of await claudeMemoryDirs(ctx, bases, facts)) {
    await addDirectory(ctx, 'claude', 'repo', dir, input.claudeHome, (name, text) => (name === 'MEMORY.md' ? plainItems(dropIndexLines(text)) : topicItems(text)), engineReads);
  }
  // Read Codex memory_summary.md, falling back to memories_v2. Strip the first-line version marker.
  for (const sub of ['memories', 'memories_v2']) {
    const before = ctx.sources.length;
    const real = await allowedDir(ctx, join(input.codexHome, sub), input.codexHome);
    if (real) await addFile(ctx, 'codex', 'user', real, 'memory_summary.md', text => plainItems(dropVersionLine(text)));
    if (ctx.sources.length > before) break;
  }
  // Check Qwen user memories, team-memory at the folder and Git root, and the QWEN.md section.
  const qwenHome = qwenGlobalDir(input.env, input.home);
  await addDirectory(ctx, 'qwen', 'user', join(qwenHome, 'memories'), qwenHome, (_name, text) => plainItems(text));
  // Per-folder project memory lives at <runtime>/projects/<folder name>/memory. Custom runtimeOutputDir settings are unsupported.
  const qwenRuntime = qwenRuntimeDir(input.env, input.home);
  const qwenNames = new Set(repoBases.map(base => qwenProjectName(base, input.platform)).filter(name => name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name)));
  for (const name of qwenNames) await addDirectory(ctx, 'qwen', 'repo', join(qwenRuntime, 'projects', name, 'memory'), qwenRuntime, (_name, text) => plainItems(text));
  for (const base of repoBases) await addDirectory(ctx, 'qwen', 'repo', join(base, '.qwen', 'team-memory'), undefined, (_name, text) => plainItems(text));
  await addSection(ctx, 'qwen', 'user', qwenHome, 'QWEN.md', qwenHome, QWEN_SECTION);
  // Read only Gemini Added Memories in user, folder and Git root GEMINI.md files.
  const geminiHome = join(input.home, '.gemini');
  await addSection(ctx, 'gemini', 'user', geminiHome, 'GEMINI.md', geminiHome, GEMINI_SECTION);
  for (const base of repoBases) await addSection(ctx, 'gemini', 'repo', base, 'GEMINI.md', undefined, GEMINI_SECTION);
  // Read the Grok user memory folder without recursion.
  const grokHome = join(input.home, '.grok');
  await addDirectory(ctx, 'grok', 'user', join(grokHome, 'memory'), grokHome, (_name, text) => plainItems(text));
  // Show a notice for Windsurf .pb files without reading them.
  const windsurfHome = join(input.home, '.codeium');
  const pbDir = await allowedDir(ctx, join(windsurfHome, 'windsurf', 'memories'), windsurfHome);
  if (pbDir) {
    try { if ((await readdir(pbDir)).some(name => name.toLowerCase().endsWith('.pb'))) ctx.guides.push({ tool: 'windsurf', reason: 'unreadable-format' }); } catch { /* No notice. */ }
  }
  return { sources: ctx.sources, guides: ctx.guides, problems: ctx.problems, more: ctx.more };
}
