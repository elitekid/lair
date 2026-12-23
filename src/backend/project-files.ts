// Project files support one-level tree reads, quick open, content search and quick editor text reads and writes.
// The executor verifies the real folder path is inside the app workspace. Never follow links or access .git or paths outside the open folder.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, lstat, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { textDecodeNative, textPatternNative, textFindNative, directoryNative, previewPathsNative, rankAdd, rankBegin, rankEnd, projectExistingNative, writeIoError, projectRequestNative, type ProjectReply } from './checkpoint-native.js';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ProjectFileEntry, ProjectFilesAction, ProjectFilesResult, ProjectReplacePreviewFile, ProjectReplaceTarget, ProjectScript, ProjectScripts, ProjectSearchHit } from '../shared/contracts.js';
import { wire, WireError, wireKo, wireOf, type WireText } from '../shared/i18n/wire.js';
import { blockedPathIn, childSkip, isBroadRoot, isNeutralFolder } from './broad-scope.js';
import { withEngineFolders } from './engine-path.js';
import { findGit, GIT_LONG_PATHS } from './git-changes.js';
import { withinPath } from './path-compare.js';
import { pathMatcher, searchTokens } from '../logic/search-match.js';
import { REPLACE_FILES, REPLACE_MATCHES, REPLACE_MATCH_TEXT } from './replace-limits.js';

const TEXT_LIMIT = 2 * 1024 * 1024;
const SEARCH_FILE_LIMIT = 1024 * 1024;
const SEARCH_HITS = 500;
const SEARCH_MS = 8000;
const searchTimeout = (): WireText => wire('wireWork.projectFiles.truncated.timeout', { seconds: SEARCH_MS / 1000 });
const regexBudget = (): WireText => wire('wireWork.projectFiles.skip.regexBudget');
const SEARCH_OUTPUT = 4 * 1024 * 1024;
const QUICK_FILES = 50000;
const QUICK_CACHE_MS = 10_000;
const QUICK_RESULTS = 50;
const SKIPPED = new Set(['.git', 'node_modules', '__pycache__', 'venv', '.venv']);
const REPLACE_OUTPUT = 4 * 1024 * 1024;
const SCRIPT_FILE_LIMIT = 1024 * 1024;
const SCRIPT_LIMIT = 200;
/** Script and target names safe to type verbatim in a shell. */
const SAFE_SCRIPT = /^[A-Za-z0-9][\w:.\-/@+]{0,99}$/;

/** Use the instruction editor's safe overwrite for working files. */
export interface ProjectFileWriter { writeText(path: string, version: string, text: string): Promise<{ conflict: boolean; version?: string }> }

function fileVersion(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

async function checkPattern(query: string, global: boolean, sensitive: boolean) {
  const code = await textPatternNative(query, global, sensitive);
  if (code === 2 || code === 4) throw new WireError(searchTimeout(), wireKo(searchTimeout()));
  if (code !== 0 && code !== 1) throw new WireError(wire('wireExtra.files.regexInvalid'), '정규식이 맞지 않아. 식을 확인해 줘.');
}

/** Split comma-separated patterns while preserving commas inside braces. */
function splitGlobList(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '{') depth++;
    else if (char === '}' && depth > 0) depth--;
    if (char === ',' && depth === 0) { out.push(current); current = ''; } else current += char;
  }
  out.push(current);
  return out.map(item => item.trim()).filter(Boolean);
}

/** Convert glob fragments to regex source with VS Code semantics for /, *, **, ?, [...] and {a,b}. */
function globSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        const before = i === 0 || glob[i - 1] === '/';
        if (before && glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else if (i > 0 && glob[i - 1] === '/' && i + 2 >= glob.length) { out = out.slice(0, -1) + '(?:/.*)?'; i += 1; }
        else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (char === '?') out += '[^/]';
    else if (char === '[') {
      const close = glob.indexOf(']', i + 2);
      if (close < 0) { out += '\\['; continue; }
      let body = glob.slice(i + 1, close);
      const negate = body[0] === '!' || body[0] === '^';
      if (negate) body = body.slice(1);
      out += `[${negate ? '^' : ''}${body.replace(/[\\\]^]/g, '\\$&')}]`;
      i = close;
    } else if (char === '{') {
      let depth = 0; let close = -1;
      for (let j = i; j < glob.length; j++) {
        if (glob[j] === '{') depth++;
        else if (glob[j] === '}' && --depth === 0) { close = j; break; }
      }
      if (close < 0) { out += '\\{'; continue; }
      const alternatives: string[] = []; let part = ''; depth = 0;
      for (const inner of glob.slice(i + 1, close)) {
        if (inner === '{') depth++;
        else if (inner === '}') depth--;
        if (inner === ',' && depth === 0) { alternatives.push(part); part = ''; } else part += inner;
      }
      alternatives.push(part);
      out += `(?:${alternatives.map(globSource).join('|')})`;
      i = close;
    } else out += char.replace(/[.+^$()|\\{}\]]/g, '\\$&');
  }
  return out;
}

/** Path regexes per pattern. Anchor ./ at the root. Otherwise match anywhere with a double-star slash prefix, both with and without a trailing slash and double star. */
function globRegexes(pattern: string): RegExp[] {
  const rooted = pattern.startsWith('./') || pattern.startsWith('/');
  let body = pattern.replace(/^\.?\//, '').replace(/\/+$/, '');
  if (!body) return [];
  if (!rooted && !body.startsWith('**/')) body = `**/${body}`;
  return [new RegExp(`^${globSource(body)}$`), new RegExp(`^${globSource(`${body}/**`)}$`)];
}

/** Shared include/exclude matcher for git grep output, direct scans and replacement previews. */
export interface PathFilter {
  /** Whether a file path matches includes and avoids exclusions. */
  allows(path: string): boolean;
  /** Whether exclusions block directory traversal. Includes never block directories. */
  excludesDir(path: string): boolean;
  readonly active: boolean;
}
export function pathFilter(include?: string, exclude?: string): PathFilter {
  const compile = (text?: string) => (text ? splitGlobList(text).flatMap(globRegexes) : []);
  const inc = compile(include);
  const exc = compile(exclude);
  // Simple extensions and directory names can match ancestors too. Use existing glob rules for line separators.
  const suffix = include?.match(/^\*(\.[\w.-]+)$/)?.[1];
  const folder = exclude && /^[\w.-]+$/.test(exclude) ? exclude : undefined;
  const inside = folder && '/' + folder + '/';
  const excluded = (path: string) => {
    if (!inside || /[\n\r\u2028\u2029]/.test(path)) return exc.some(re => re.test(path));
    return path === folder || path.startsWith(folder + '/') || path.endsWith('/' + folder) || path.includes(inside);
  };
  return {
    allows: path => !excluded(path) && (!inc.length || (suffix && !/[\n\r\u2028\u2029]/.test(path)
      ? path.endsWith(suffix) || path.includes(suffix + '/') : inc.some(re => re.test(path)))),
    excludesDir: excluded,
    active: inc.length > 0 || exc.length > 0,
  };
}

async function projectPath(folder: string, kind: Parameters<typeof projectRequestNative>[0]['kind'], path: string,
  { dir = false, to = '', blocked = false }: { dir?: boolean; to?: string; blocked?: boolean } = {}): Promise<ProjectReply> {
  const result = await projectRequestNative({ folder, kind, path, dir, to, blocked });
  switch (result.status) {
    case 'pathInvalid': throw new WireError(wire('wireExtra.files.pathInvalid'), '쓸 수 없는 경로야.');
    case 'nameInvalid': throw new WireError(wire('wireExtra.files.nameInvalid'), '쓸 수 없는 이름이야. 빈 이름, ., .., \\ , .git 은 안 돼.');
    case 'pathUnverifiable': throw new WireError(wire('wireExtra.files.pathUnverifiable'), '파일 경로를 확인할 수 없어.');
    case 'outsideOpen': throw new WireError(wire('wireExtra.files.outsideOpen'), '연 폴더 밖을 가리키는 경로라 열지 않아.');
    case 'nameExists': throw new WireError(wire('wireExtra.files.nameExists'), '같은 이름이 이미 있어.');
    case 'linkParentNoCreate': throw new WireError(wire('wireExtra.files.linkParentNoCreate'), '링크이거나 폴더가 아닌 경로 안에는 만들지 않아.');
    case 'outsideCreate': throw new WireError(wire('wireExtra.files.outsideCreate'), '연 폴더 밖을 가리키는 경로라 만들지 않아.');
    case 'fileMoved': throw new WireError(wire('wireExtra.files.fileMoved'), '파일이 옮겨졌거나 없어졌어.');
    case 'linkParentNoManage': throw new WireError(wire('wireExtra.files.linkParentNoManage'), '링크이거나 폴더가 아닌 경로 안은 다루지 않아.');
    case 'outsideManage': throw new WireError(wire('wireExtra.files.outsideManage'), '연 폴더 밖을 가리키는 경로라 다루지 않아.');
    case 'linkNoRename': throw new WireError(wire('wireExtra.files.linkNoRename'), '링크는 이름을 바꾸거나 고치지 않아.');
    case 'renameSameFolder': throw new WireError(wire('wireExtra.files.renameSameFolder'), '이름 바꾸기는 같은 폴더 안에서만 해.');
    case 'nameUnchanged': throw new WireError(wire('wireExtra.files.nameUnchanged'), '이름이 그대로야.');
    case 'outsideEdit': throw new WireError(wire('wireExtra.files.outsideEdit'), '연 폴더 밖을 가리키는 경로라 고치지 않아.');
    case 'folderMoved': throw new WireError(wire('wireExtra.files.folderMoved'), '폴더가 옮겨졌거나 없어졌어.');
    case 'notRegularFile': throw new WireError(wire('wireExtra.files.notRegularFile'), '일반 파일이 아니야.');
    case 'notRegularNoEdit': throw new WireError(wire('wireExtra.files.notRegularNoEdit'), '일반 파일이 아니라 고치지 않아.');
    case 'blocked': throw new WireError(wire('wireWork.broadScope.blockedPath'));
    case 'mkdir':
    case 'open':
    case 'realpath': throw writeIoError(result, result.status, result.abs);
    case 'ok':
    case 'link':
    case 'skip':
    case 'tooLarge':
    case 'notFile': return result;
    default: throw new Error(result.status);
  }
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...withEngineFolders(process.env) };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']) delete env[key];
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', LC_ALL: 'C' };
}

/** Collect bounded Git output. Stop on timeout or maxLines and return results received so far. */
function git(gitPath: string, cwd: string, args: string[], limit: number, timeoutMs: number, maxLines = Infinity, keepLine?: (line: Buffer) => boolean): Promise<{ code: number; stdout: Buffer; cut: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(gitPath, [...GIT_LONG_PATHS, '-c', 'core.quotepath=false', '--no-pager', ...args], { cwd, env: gitEnvironment(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let lines = 0;
    let cut = false;
    let pending = Buffer.alloc(0);
    const timer = setTimeout(() => { cut = true; child.kill(); }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (cut) return;
      size += chunk.length;
      if (size > limit) { cut = true; child.kill(); return; }
      if (keepLine) {
        // Count only retained lines and stop at maxLines after applying includes and exclusions.
        pending = Buffer.concat([pending, chunk]);
        for (let at = pending.indexOf(10); at >= 0; at = pending.indexOf(10)) {
          const line = pending.subarray(0, at);
          pending = pending.subarray(at + 1);
          if (!keepLine(line)) continue;
          chunks.push(Buffer.concat([line, Buffer.from('\n')]));
          if (++lines >= maxLines) { cut = true; child.kill(); return; }
        }
        return;
      }
      chunks.push(chunk);
      if (maxLines === Infinity) return;
      for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, at + 1)) lines++;
      if (lines >= maxLines) { cut = true; child.kill(); }
    });
    child.on('error', error => { clearTimeout(timer); rejectPromise(error); });
    child.on('close', code => { clearTimeout(timer); resolvePromise({ code: code ?? -1, stdout: Buffer.concat(chunks), cut }); });
  });
}

/** Return the enclosing Git root and folder-relative path unless outside a repository or ignored by the parent repository. */
/** Include Git detection in any deadline for expensive mobile reads. Treat expiry as outside a repository. */
async function repoOf(gitPath: string, folder: string, deadline?: number): Promise<{ top: string; prefix: string } | null> {
  const left = () => deadline === undefined ? 5000 : Math.min(5000, deadline - Date.now());
  if (left() <= 0) return null;
  const where = await git(gitPath, folder, ['rev-parse', '--show-toplevel'], 64 * 1024, left()).catch(() => null);
  if (!where || where.code !== 0) return null;
  const top = await realpath(where.stdout.toString('utf8').trim()).catch(() => '');
  if (!top) return null;
  const prefix = relative(top, folder).split(sep).join('/');
  if (prefix.startsWith('..') || isAbsolute(prefix)) return null;
  if (prefix) {
    if (deadline !== undefined && left() <= 0) return null;
    const ignored = await new Promise<boolean>(done => {
      const child = spawn(gitPath, [...GIT_LONG_PATHS, 'check-ignore', '-q', '--', prefix], { cwd: top, env: { ...gitEnvironment(), GIT_LITERAL_PATHSPECS: '0' }, stdio: 'ignore', windowsHide: true });
      // Stop unfinished checks at the deadline and treat the folder as outside a repository.
      const timer = deadline === undefined ? null : setTimeout(() => { child.kill(); done(true); }, Math.max(1, left()));
      child.on('error', () => { if (timer) clearTimeout(timer); done(false); });
      child.on('close', code => { if (timer) clearTimeout(timer); done(code === 0); });
    });
    if (ignored) return null;
  }
  return { top, prefix };
}

// Isolate the fill loop to avoid optimizing and deoptimizing just that loop inside the caller.
function scoreQuick(score: (path: string) => number, paths: readonly string[]): void {
  for (let i = 0; i < paths.length; i++) {
    const value = score(paths[i]);
    if (value >= 0) rankAdd(i, value, paths[i].length);
  }
}

export class ProjectFiles {
  private readonly quick = new Map<string, { files: string[]; at: number; cut: boolean }>();
  /** Perl-compatible regex support (-P) per Git executable path. */
  private readonly perl = new Map<string, boolean>();
  /** Deadline for temporarily disabling list reuse after trash approval for a folder. */
  private readonly noCacheUntil = new Map<string, number>();

  constructor(private readonly writer: ProjectFileWriter, private readonly dataDirectory: string, private readonly renamed?: (from: string, to: string) => void) {}

  async handle(action: ProjectFilesAction, folder: string): Promise<ProjectFilesResult> {
    if (isNeutralFolder(folder)) return { disabled: 'broad' };
    switch (action.kind) {
      case 'list-dir': return this.listDir(folder, action.path);
      case 'read-text': return this.readText(folder, action.path);
      case 'write-text': return this.writeText(folder, action.path, action.text, action.version);
      case 'search':
        if (isBroadRoot(folder)) return { disabled: 'broad' };
        return this.search(folder, action.query, Boolean(action.caseSensitive), Boolean(action.regex), pathFilter(action.include, action.exclude), action.budgetMs);
      case 'quick-open':
        if (isBroadRoot(folder)) return { disabled: 'broad' };
        return this.quickOpen(folder, action.query, action.budgetMs, action.folders);
      case 'create': return this.create(folder, await projectPath(folder, action.kind, action.path, { dir: action.dir }), action.dir);
      case 'rename': return this.renamePath(folder, action.from, action.to);
      case 'trash': return this.trash(folder, await projectPath(folder, action.kind, action.path));
      case 'replace':
        if (isBroadRoot(folder)) return { disabled: 'broad' };
        return action.mode === 'preview' ? this.replacePreview(folder, action) : this.replaceApply(folder, action);
      case 'locate': return { abs: (await projectPath(folder, action.kind, action.path)).abs };
      case 'exists': return { existing: (await projectExistingNative(folder, action.paths)).paths };
      case 'scripts': return { scripts: await this.scripts(folder) };
    }
  }

  /** Read immediate package.json scripts and Makefile targets. Select the package manager by packageManager, then lockfile. */
  private async scripts(folder: string): Promise<ProjectScripts> {
    const items: ProjectScript[] = [];
    const problems: string[] = [];
    const problemsI18n: WireText[] = [];
    const small = async (name: string): Promise<string | null> => {
      const abs = join(folder, name);
      const info = await lstat(abs).catch(() => undefined);
      if (!info?.isFile() || info.size > SCRIPT_FILE_LIMIT) return null;
      return readFile(abs, 'utf8').catch(() => null);
    };
    let packageManager: ProjectScripts['packageManager'];
    const pkg = await small('package.json');
    if (pkg !== null) {
      let parsed: { scripts?: unknown; packageManager?: unknown } | undefined;
      try { parsed = JSON.parse(pkg.replace(/^\uFEFF/, '')) as { scripts?: unknown; packageManager?: unknown }; }
      catch { problems.push('package.json을 읽지 못했어(JSON 형식이 맞지 않아).'); problemsI18n.push(wire('wireWork.projectFiles.scripts.invalidJson')); }
      if (parsed) {
        const declared = typeof parsed.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(parsed.packageManager)?.[1] : undefined;
        const lock = async (name: string) => Boolean(await lstat(join(folder, name)).catch(() => undefined));
        packageManager = (declared as ProjectScripts['packageManager'])
          ?? (await lock('pnpm-lock.yaml') ? 'pnpm' : await lock('yarn.lock') ? 'yarn' : await lock('bun.lockb') || await lock('bun.lock') ? 'bun' : 'npm');
        const scripts = parsed.scripts && typeof parsed.scripts === 'object' ? parsed.scripts as Record<string, unknown> : {};
        for (const [name, body] of Object.entries(scripts).slice(0, SCRIPT_LIMIT)) {
          if (typeof body !== 'string') continue;
          items.push({ source: 'package', name, detail: body.slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''), ...(SAFE_SCRIPT.test(name) ? { command: `${packageManager} run ${name}` } : {}) });
        }
      }
    }
    for (const name of ['GNUmakefile', 'makefile', 'Makefile']) {
      const text = await small(name);
      if (text === null) continue;
      const seen = new Set<string>();
      for (const line of text.split(/\r?\n/)) {
        // Targets start with a letter or digit. Exclude := assignments, double-colon rules, % patterns and special dot-prefixed targets.
        const match = /^([A-Za-z0-9][\w.\-/ ]*?)\s*:(?![=:])/.exec(line);
        if (!match) continue;
        for (const target of match[1].split(/\s+/)) {
          if (!target || target.includes('%') || seen.has(target) || !SAFE_SCRIPT.test(target)) continue;
          seen.add(target);
          if (seen.size > SCRIPT_LIMIT) break;
          items.push({ source: 'make', name: target, detail: name, command: `make ${target}` });
        }
      }
      break;
    }
    return { ...(packageManager ? { packageManager } : {}), items, problems, ...(problemsI18n.length ? { problemsI18n } : {}) };
  }

  /** Discard the folder's quick-open list after writing. */
  private changed(folder: string): void { this.quick.delete(folder); }

  /** On moves, clear quick-open caches and trash reuse deadlines for the folder and its descendants. */
  invalidateFolder(folder: string): void {
    for (const key of [...this.quick.keys()]) if (withinPath(folder, key)) this.changed(key);
    for (const key of [...this.noCacheUntil.keys()]) if (withinPath(folder, key)) this.noCacheUntil.delete(key);
  }

  /** Create nested files or folders using / in names. Reject existing targets via wx or mkdir. Apply identical checks to intermediate folders. */
  private create(folder: string, result: ProjectReply, dir: boolean): ProjectFilesResult {
    this.changed(folder);
    return { created: { path: result.rel, dir } };
  }

  /** Rename within one parent using non-overwriting operations only. Path-based checks still leave a final race. */
  private async renamePath(folder: string, from: string, to: string): Promise<ProjectFilesResult> {
    const source = await projectPath(folder, 'rename', from, { to });
    const { destination } = source;
    if (source.direct) {
      await rename(source.abs, destination);
    } else {
      try {
        await link(source.abs, destination);
        await unlink(source.abs);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw new WireError(wire('wireExtra.files.nameExists'), '같은 이름이 이미 있어.');
        // On volumes without hard links, verify absence then rename directly.
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS' && code !== 'EXDEV' && code !== 'EMLINK') throw error;
        if (await lstat(destination).catch(() => undefined)) throw new WireError(wire('wireExtra.files.nameExists'), '같은 이름이 이미 있어.');
        await rename(source.abs, destination);
      }
    }
    this.changed(folder);
    // Updating favorites is optional. A failed update leaves a missing favorite without turning a completed rename into a failure.
    try { this.renamed?.(source.abs, destination); } catch (error) { console.warn('[lair] favorite rename follow failed', error); }
    return { renamed: { from: source.rel, to: source.to } };
  }

  /** Only validate trash targets and return approval (path, real parent path, dev and ino). The main process moves them. */
  private trash(folder: string, { abs, parentReal, dev, ino, until }: ProjectReply): ProjectFilesResult {
    this.changed(folder);
    this.noCacheUntil.set(folder, until);
    return { trash: { abs, parentReal, dev, ino } };
  }

  /** Preview replacements by applying include/exclude filters and finding every match per line using the same computation as apply. */
  private async replacePreview(folder: string, action: Extract<ProjectFilesAction, { kind: 'replace'; mode: 'preview' }>): Promise<ProjectFilesResult> {
    if (action.replacement.includes('\r')) throw new WireError(wire('wireExtra.files.replacementCr'), '바꿀 글에 줄 첫머리로 돌아가는 문자(CR)는 넣을 수 없어.');
    const regex = Boolean(action.regex);
    const sensitive = Boolean(action.caseSensitive);
    if (regex) await checkPattern(action.query, true, sensitive);
    const filter = pathFilter(action.include, action.exclude);
    const started = Date.now();
    const listing = await this.fileList(folder, SEARCH_MS, filter.excludesDir, filter.allows);
    const files: ProjectReplacePreviewFile[] = [];
    const skipped: { path: string; reason: string; reasonI18n?: WireText }[] = [];
    let matchTotal = 0; let output = 0; let empty = 0;
    let truncatedReason: string | undefined;
    let truncatedI18n: WireText | undefined;
    for (const path of previewPathsNative(listing.files)) {
      if (truncatedReason) break;
      if (!filter.allows(path)) continue;
      if (Date.now() - started > SEARCH_MS) { truncatedI18n = searchTimeout(); truncatedReason = wireKo(truncatedI18n); break; }
      const abs = join(folder, ...path.split('/'));
      const { status } = await projectPath(folder, 'preview', abs);
      if (status === 'skip') continue;
      if (status === 'link') { skipped.push({ path, reason: '링크 파일이라 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.link') }); continue; }
      if (status === 'tooLarge') { skipped.push({ path, reason: '1 MiB를 넘는 파일이라 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.tooLarge') }); continue; }
      const result = await textFindNative({ mode: 1, path: abs, regex, sensitive, limit: SEARCH_FILE_LIMIT,
        room: REPLACE_MATCHES - matchTotal, output: REPLACE_OUTPUT - output, longest: REPLACE_MATCH_TEXT }, action.query, action.replacement, undefined, started + SEARCH_MS);
      const { code, tooLong, matches: found, output: fileOutput } = result;
      if (code === 2) { skipped.push({ path, reason: wireKo(regexBudget()), reasonI18n: regexBudget() }); continue; }
      if (code === 4) { truncatedI18n = searchTimeout(); truncatedReason = wireKo(truncatedI18n); break; }
      if (code === 6) { skipped.push({ path, reason: '텍스트 파일이 아니라 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.notText') }); continue; }
      if (code === 8) { truncatedReason = `일치가 ${REPLACE_MATCHES}곳을 넘었어.`; truncatedI18n = wire('wireWork.projectFiles.truncated.matchesExceeded', { count: REPLACE_MATCHES }); break; }
      if (code === 9) { truncatedReason = '결과가 너무 커서 일부만 보여.'; truncatedI18n = wire('wireWork.projectFiles.truncated.outputExceeded'); break; }
      if (code) continue;
      empty += result.empty;
      if (tooLong) { skipped.push({ path, reason: `일치한 글이 ${REPLACE_MATCH_TEXT}자를 넘어 건너뜀`, reasonI18n: wire('wireWork.projectFiles.skip.matchTooLong', { count: REPLACE_MATCH_TEXT }) }); continue; }
      if (!found.length) continue;
      // List mixed-line-ending files as skipped only if they match.
      if (result.mixed) { skipped.push({ path, reason: '줄바꿈이 섞인 파일이라 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.mixedEol') }); continue; }
      files.push({ path, version: result.version, matches: found });
      matchTotal += found.length;
      output += fileOutput;
      if (matchTotal >= REPLACE_MATCHES) { truncatedReason = `일치가 ${REPLACE_MATCHES}곳에 닿았어.`; truncatedI18n = wire('wireWork.projectFiles.truncated.matchesReached', { count: REPLACE_MATCHES }); }
      else if (files.length >= REPLACE_FILES) { truncatedReason = `파일이 ${REPLACE_FILES}개에 닿았어.`; truncatedI18n = wire('wireWork.projectFiles.truncated.filesReached', { count: REPLACE_FILES }); }
    }
    // On size or time truncation show partial results and disable only replace-all.
    if (!truncatedReason && listing.cut) { truncatedReason = '파일 목록이 한도나 시간에 걸려 일부만 봤어.'; truncatedI18n = wire('wireWork.projectFiles.truncated.list'); }
    if (!matchTotal && empty && !truncatedReason) throw new WireError(wire('wireExtra.files.emptyRegexMatch'), '빈 글과 맞는 식은 바꿀 수 없어.');
    return { replacePreview: { files, skipped, truncated: Boolean(truncatedReason), ...(truncatedReason ? { truncatedReason, ...(truncatedI18n ? { truncatedReasonI18n: truncatedI18n } : {}) } : {}) } };
  }

  /**
   * Apply replacements only when the file version matches the preview and the text at each line position still matches.
   * Reuse file saving to preserve BOM and CRLF, check versions and rename a temporary file.
   */
  private async replaceApply(folder: string, action: Extract<ProjectFilesAction, { kind: 'replace'; mode: 'apply' }>): Promise<ProjectFilesResult> {
    if (action.replacement.includes('\r')) throw new WireError(wire('wireExtra.files.replacementCr'), '바꿀 글에 줄 첫머리로 돌아가는 문자(CR)는 넣을 수 없어.');
    const regex = Boolean(action.regex);
    const sensitive = Boolean(action.caseSensitive);
    if (regex) await checkPattern(action.query, true, sensitive);
    const done: { path: string; count: number }[] = [];
    const skipped: { path: string; line?: number; reason: string; reasonI18n?: WireText }[] = [];
    for (const target of action.targets) {
      try {
        const count = await this.applyFile(folder, target, action.query, regex, sensitive, action.replacement, skipped);
        if (count) done.push({ path: target.path, count });
      } catch (error) {
        const reasonI18n = wireOf(error);
        skipped.push({ path: target.path, reason: error instanceof Error ? error.message : String(error), ...(reasonI18n ? { reasonI18n } : {}) });
      }
    }
    this.changed(folder);
    return { replaced: { files: done, skipped } };
  }

  private async applyFile(folder: string, target: ProjectReplaceTarget, query: string, regex: boolean, sensitive: boolean, replacement: string,
    skipped: { path: string; line?: number; reason: string; reasonI18n?: WireText }[]): Promise<number> {
    const { rel, abs, status, size } = await projectPath(folder, 'apply', target.path);
    if (status === 'notFile') { skipped.push({ path: rel, reason: '일반 파일이 아니라 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.notFile') }); return 0; }
    if (size > TEXT_LIMIT) { skipped.push({ path: rel, reason: '그사이 바뀜', reasonI18n: wire('wireWork.projectFiles.skip.changed') }); return 0; }
    const { code, error, mixed, count, text, bom, skipped: issues } = await textFindNative(
      { mode: 2, path: abs, regex, sensitive, limit: TEXT_LIMIT }, query, replacement, target);
    if (code === 2) { skipped.push({ path: rel, reason: wireKo(regexBudget()), reasonI18n: regexBudget() }); return 0; }
    if (code === 4) { skipped.push({ path: rel, reason: wireKo(searchTimeout()), reasonI18n: searchTimeout() }); return 0; }
    if (code === 1) throw writeIoError(error, 'read', abs);
    if (code === 6 || mixed) {
      skipped.push({ path: rel, reason: mixed && code !== 6 ? '줄바꿈이 섞인 파일이라 건너뜀' : '텍스트 파일이 아니라 건너뜀',
        reasonI18n: wire(mixed && code !== 6 ? 'wireWork.projectFiles.skip.mixedEol' : 'wireWork.projectFiles.skip.notText') });
      return 0;
    }
    if (code && code !== 10) { skipped.push({ path: rel, reason: '그사이 바뀜', reasonI18n: wire('wireWork.projectFiles.skip.changed') }); return 0; }
    const missingLine = (line: number) => skipped.push({ path: rel, line, reason: '그 줄이 없어 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.lineMissing') });
    const changedMatch = (line: number) => skipped.push({ path: rel, line, reason: '그 자리의 글이 달라 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.matchChanged') });
    for (const issue of issues) {
      if (issue.code === 1) missingLine(issue.line);
      else changedMatch(issue.line);
    }
    if (!count) return 0;
    if (code === 10 || Buffer.byteLength(text, 'utf8') + bom > TEXT_LIMIT) { skipped.push({ path: rel, reason: '바꾼 결과가 저장 한도(2 MiB)를 넘어 건너뜀', reasonI18n: wire('wireWork.projectFiles.skip.outputTooLarge') }); return 0; }
    const result = await this.writer.writeText(abs, target.version, text);
    if (result.conflict) { skipped.push({ path: rel, reason: '그사이 바뀜', reasonI18n: wire('wireWork.projectFiles.skip.changed') }); return 0; }
    return count;
  }

  /** One tree level sorted by name with directories first and .git excluded. */
  private async listDir(folder: string, path: string): Promise<ProjectFilesResult> {
    const broad = isBroadRoot(folder);
    const { rel, abs } = await projectPath(folder, 'list-dir', path, {
      blocked: broad && blockedPathIn(folder, path, this.dataDirectory),
    });
    const { names, values, dropped, limited } = await directoryNative(abs, broad, 1500);
    const entries = names.map((name, i): ProjectFileEntry => {
      const kind = values[i] === 2 ? 'dir' : values[i] === 3 ? 'link' : 'file';
      const skip = broad && kind === 'dir' ? childSkip(abs, name, this.dataDirectory) : null;
      return { name, path: rel ? rel + '/' + name : name, kind, ...(skip ? { skip } : {}) };
    });
    return broad ? { entries, dropped, broad, ...(limited ? { limited } : {}) } : { entries, dropped };
  }

  private async readText(folder: string, path: string): Promise<ProjectFilesResult> {
    const { rel, abs, status, size } = await projectPath(folder, 'read-text', path);
    if (status === 'link') return { text: { path: rel, abs, text: '', version: '', size: 0, editable: false, reason: '링크 파일이라 열지 않아.', reasonI18n: wire('wireWork.projectFiles.text.link') } };
    if (size > TEXT_LIMIT) return { text: { path: rel, abs, text: '', version: '', size, editable: false, reason: '2 MiB를 넘는 파일이라 편집기로 열지 않아. 외부 편집기로 열어 줘.', reasonI18n: wire('wireWork.projectFiles.text.tooLarge') } };
    const bytes = await readFile(abs);
    const decoded = await textDecodeNative(bytes);
    if (!decoded) return { text: { path: rel, abs, text: '', version: '', size: bytes.length, editable: false, reason: '텍스트 파일이 아니라 편집기로 열지 않아.', reasonI18n: wire('wireWork.projectFiles.text.notText') } };
    return { text: { path: rel, abs, text: decoded.text, version: fileVersion(bytes), size: bytes.length, editable: !decoded.mixed,
      ...(decoded.mixed ? { reason: '줄바꿈이 섞인 파일이라 읽기만 해. 고치려면 외부 편집기로 열어 줘.', reasonI18n: wire('wireWork.projectFiles.text.mixedEol') } : {}) } };
  }

  private async writeText(folder: string, path: string, text: string, version: string): Promise<ProjectFilesResult> {
    const { abs } = await projectPath(folder, 'write-text', path);
    const current = await textDecodeNative(await readFile(abs));
    if (current?.mixed) throw new WireError(wire('wireExtra.files.mixedLineEndings'), '줄바꿈이 섞인 파일은 고치지 않아.');
    const result = await this.writer.writeText(abs, version, text);
    this.changed(folder);
    return { saved: { conflict: result.conflict, ...(result.version ? { version: result.version } : {}) } };
  }

  /**
   * Quick open reuses the list (Git ls-files in repositories) for ten seconds and returns up to 50 ordered name-fragment matches.
   * Never reuse a list truncated by mobile budgetMs so the app window cannot receive partial results.
   */
  private async quickOpen(folder: string, query: string, budgetMs?: number, folders = false): Promise<ProjectFilesResult> {
    let cached = this.quick.get(folder);
    if (!cached || Date.now() - cached.at > QUICK_CACHE_MS) {
      const fresh = { ...await this.fileList(folder, budgetMs), at: Date.now() };
      cached = fresh;
      if (budgetMs && fresh.cut) return this.quickResults(fresh, query, folders);
      // Immediately after trash approval avoid reusing lists from before the move completed.
      if (Date.now() < (this.noCacheUntil.get(folder) ?? 0)) return this.quickResults(fresh, query, folders);
      this.quick.set(folder, fresh);
      // Discard expired lists to release memory for large repositories.
      setTimeout(() => { if (this.quick.get(folder) === fresh) this.quick.delete(folder); }, QUICK_CACHE_MS).unref?.();
    }
    return this.quickResults(cached, query, folders);
  }

  /** With folders enabled, score parent folders the same way and include them with types in entries. files still contains only files. */
  private quickResults(listing: { files: string[]; cut: boolean }, query: string, folders = false): ProjectFilesResult {
    const tokens = searchTokens(query);
    let paths = listing.files;
    if (folders) {
      const dirs = new Set<string>();
      for (const path of listing.files) for (let at = path.indexOf('/'); at >= 0; at = path.indexOf('/', at + 1)) dirs.add(path.slice(0, at));
      paths = [...paths, ...dirs];
    }
    // Collect only matching path indices and scores. Avoid allocating objects for paths outside the results.
    rankBegin(QUICK_RESULTS, false);
    scoreQuick(pathMatcher(tokens), paths);
    const { order } = rankEnd(i => paths[i]);
    const top = order.map(i => ({ path: paths[i], kind: i < listing.files.length ? 'file' as const : 'dir' as const }));
    return { files: top.filter(item => item.kind === 'file').map(item => item.path), ...(folders ? { entries: top.map(item => ({ name: item.path.slice(item.path.lastIndexOf('/') + 1), path: item.path, kind: item.kind })) } : {}),
      total: listing.files.length, cut: listing.cut };
  }

  /**
   * Mobile quick open must fit Git detection and listing within budgetMs.
   * Without a budget, app windows retain eight seconds for ls-files and three seconds after detection for direct scans.
   */
  private async fileList(folder: string, budgetMs?: number, prune?: (dir: string) => boolean, allows?: (path: string) => boolean): Promise<{ files: string[]; cut: boolean }> {
    const deadline = budgetMs ? Date.now() + budgetMs : undefined;
    const gitPath = await findGit();
    const repo = gitPath ? await repoOf(gitPath, folder, deadline) : null;
    if (deadline !== undefined && Date.now() >= deadline) return { files: [], cut: true };
    if (gitPath && repo) {
      const listed = await git(gitPath, repo.top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', repo.prefix || '.'], 32 * 1024 * 1024,
        deadline === undefined ? 8000 : Math.max(1, deadline - Date.now()));
      if (listed.code === 0 || listed.cut) {
        const strip = repo.prefix ? repo.prefix.length + 1 : 0;
        // Filter before truncation so narrow matches in large repositories survive the limit.
        const data = listed.stdout.toString('utf8');
        const unique = new Set<string>();
        const files: string[] = [];
        for (let from = 0, end; from < data.length; from = end + 1) {
          end = data.indexOf('\0', from);
          if (end < 0) end = data.length;
          if (from === end) continue;
          const path = data.slice(from + strip, end);
          // Check includes and exclusions once per path even across multiple conflict stages.
          const before = unique.size;
          unique.add(path);
          if (unique.size === before || (allows && !allows(path))) continue;
          if (files.length === QUICK_FILES) return { files, cut: true };
          files.push(path);
        }
        return { files, cut: listed.cut };
      }
    }
    // Outside Git scan directly, skipping hidden and dependency directories without following links.
    const files: string[] = [];
    const queue = [''];
    const walkUntil = deadline ?? Date.now() + 3000;
    let cut = false;
    while (queue.length) {
      if (files.length >= QUICK_FILES || Date.now() > walkUntil) { cut = true; break; }
      const rel = queue.shift()!;
      const entries = await readdir(rel ? join(folder, ...rel.split('/')) : folder, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { if (!SKIPPED.has(entry.name) && !prune?.(path)) queue.push(path); }
        else if (entry.isFile() && (!allows || allows(path))) files.push(path);
      }
    }
    return { files, cut };
  }

  /** Search with git grep in repositories (tracked and nonignored untracked files, excluding binaries) or scan directly. Limit to 500 hits and eight seconds (budgetMs on mobile). */
  private async search(folder: string, query: string, caseSensitive: boolean, regex: boolean, filter: PathFilter, budgetMs?: number): Promise<ProjectFilesResult> {
    if (regex) await checkPattern(query, false, caseSensitive);
    // Mobile budgetMs starts with Git detection. Without a budget, the app window retains eight seconds after detection.
    const deadline = budgetMs ? Date.now() + Math.min(SEARCH_MS, budgetMs) : undefined;
    const gitPath = await findGit();
    const repo = gitPath ? await repoOf(gitPath, folder, deadline) : null;
    const started = Date.now();
    const limit = deadline === undefined ? SEARCH_MS : deadline - started;
    if (limit <= 0) return { hits: [], cut: true, ms: 0 };
    if (gitPath && repo) {
      // Use Perl-compatible regexes (-P) for JavaScript scan syntax (\d, \w, (?:), etc.). Use extended regexes (-E) only when Git lacks -P.
      const strip = repo.prefix ? repo.prefix.length + 1 : 0;
      // GIT_LITERAL_PATHSPECS=1 makes paths literal. Filter output paths with the matcher before stopping at SEARCH_HITS.
      const keep = filter.active ? (line: Buffer) => { const end = line.indexOf(0); return end > 0 && filter.allows(line.subarray(0, end).toString('utf8').slice(strip)); } : undefined;
      const run = (mode: string) => git(gitPath, repo.top, ['grep', '-n', '--column', '-I', '--no-color', '--full-name', '--untracked', '-z', ...(caseSensitive ? [] : ['-i']),
        mode, '-e', query, '--', repo.prefix || '.'], SEARCH_OUTPUT, deadline === undefined ? Math.max(1000, limit - (Date.now() - started)) : Math.max(1, limit - (Date.now() - started)), SEARCH_HITS, keep);
      const perl = regex && this.perl.get(gitPath) !== false;
      let found = await run(regex ? (perl ? '-P' : '-E') : '-F');
      if (perl && found.code === 128 && !found.cut) {
        found = await run('-E');
        if (found.code <= 1) this.perl.set(gitPath, false);
      } else if (perl && found.code <= 1) this.perl.set(gitPath, true);
      // Exit 1 means no matches. Report other failures without falling back to a direct scan.
      if (found.code > 1 && !found.cut) throw new WireError(wire(regex ? 'wireWork.file.grepRegexInvalid' : 'wireWork.file.grepFailed'), regex ? 'Git이 이 정규식을 읽지 못했어.' : 'Git 찾기가 실패했어.');
      const hits: ProjectSearchHit[] = [];
      // -z emits path\0line\0column\0text\n
      for (const line of found.stdout.toString('utf8').split('\n')) {
        if (hits.length >= SEARCH_HITS) break;
        const parts = line.split('\0');
        if (parts.length < 4) continue;
        const [path, lineNo, column, ...rest] = parts;
        hits.push({ path: path.slice(strip), line: Number(lineNo), column: Number(column), text: rest.join('\0').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') });
      }
      return { hits, cut: found.cut || hits.length >= SEARCH_HITS, ms: Date.now() - started };
    }
    return this.walkSearch(folder, query, caseSensitive, regex, filter, started, limit);
  }

  private async walkSearch(folder: string, query: string, caseSensitive: boolean, regex: boolean, filter: PathFilter, started: number, limit: number): Promise<ProjectFilesResult> {
    const hits: ProjectSearchHit[] = [];
    const queue = [''];
    let cut = false;
    let timedOut = false;
    while (queue.length && !cut) {
      if (hits.length >= SEARCH_HITS || Date.now() - started > limit) { cut = true; break; }
      const rel = queue.shift()!;
      const entries = await readdir(rel ? join(folder, ...rel.split('/')) : folder, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        // Check every entry so even a single large directory stays within limits.
        if (Date.now() - started > limit) { cut = true; break; }
        if (entry.isSymbolicLink()) continue;
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { if (!SKIPPED.has(entry.name) && !entry.name.startsWith('.') && !filter.excludesDir(path)) queue.push(path); continue; }
        if (!entry.isFile() || !filter.allows(path)) continue;
        const abs = join(folder, ...path.split('/'));
        const result = await textFindNative({ mode: 3, path: abs, regex, sensitive: caseSensitive,
          limit: SEARCH_FILE_LIMIT, room: SEARCH_HITS - hits.length }, query, '', undefined, started + limit);
        if (result.code === 2) { timedOut = true; continue; }
        if (result.code === 4) { cut = true; break; }
        for (const hit of result.hits) hits.push({ path, ...hit });
        if (hits.length >= SEARCH_HITS) { cut = true; break; }
      }
    }
    return { hits, cut: cut || timedOut || hits.length >= SEARCH_HITS, ms: Date.now() - started };
  }
}
