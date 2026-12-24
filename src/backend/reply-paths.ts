// Pure functions moved from service.ts for resolving paths in replies to local absolute paths.
import { existsSync, lstatSync, readdirSync, realpathSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Delegation, Session, Turn } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { workerDirectory } from './delegation-write';
import { OUTPUT_FOLDER_PARENT, ownOutputFolder } from './output-folder';
import { pathStateSync, samePath, withinPath } from './path-compare';

/**
 * Check that form occurs as a whole path. Reject substrings adjacent to path continuation characters
 * such as ~/a/notes.txt in ~/a/notes.txt.bak or /etc/x.txt in src/etc/x.txt. Trailing :line, #fragment, ?query, grammatical particles and punctuation are boundaries.
 */
export function appearsAsPath(text: string, form: string): boolean {
  for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
    const before = at > 0 ? text[at - 1] : '';
    const after = text[at + form.length] ?? '';
    const afterNext = text[at + form.length + 1] ?? '';
    // Allow underscore as an emphasis boundary (_path_). Reject a preceding colon because the UI does not recognize paths there.
    if (/[A-Za-z0-9.~\-/\\%:]/.test(before)) continue;
    if (/[A-Za-z0-9\-/\\%]/.test(after) || (after === '.' && /[A-Za-z0-9]/.test(afterNext))) continue;
    return true;
  }
  return false;
}

/** Reject network locations (\\server\share, //host, Windows \\?\UNC\) before filesystem calls because opening them contacts the host. */
export const NETWORK_PATH = /^[\\/]{2}/;

/**
 * Resolve replyPath to a local absolute path.
 * Require a whole path or its encodeURI form in the request's reply, intermediate text or question card. The caller handles opening, scope and sensitive location checks.
 */
export function replyPathAbsolute(turn: Turn, value: unknown, project: string): string {
  // Include only Markdown bubble content (reply, intermediate text, activity notes, question cards and AI follow-up instructions). Exclude command output and tool results.
  const texts: string[] = [turn.reply, turn.progress, turn.continuation ? turn.prompt : ''];
  for (const item of turn.activity ?? []) if (item.kind === 'note') texts.push(item.title, item.detail ?? '');
  for (const approval of turn.approvals ?? []) {
    for (const item of approval.questions ?? []) texts.push(item.question, item.header, ...item.options.flatMap(option => [option.label, option.description]));
  }
  return pathInTexts(texts, value, project);
}

/** Resolve replyPath with delegationId only if present in that delegation's result or partial reply. Resolve relative paths against its working directory. */
export function delegationPathAbsolute(item: Delegation, value: unknown): string {
  return pathInTexts([item.result ?? '', item.partialResult ?? ''], value, item.directory);
}

/** Additional search locations include local child chats, writable delegation copies and delegation working directories. Exclude the chat's own working directory. */
export function replyPathRoots(session: Session, all: Iterable<Session>, delegationId?: string): string[] {
  const roots = new Set<string>();
  // Prefer the delegation's own copy and working directory for links on its result card.
  const own = delegationId ? session.delegations?.find(entry => entry.id === delegationId) : undefined;
  if (own) {
    for (const attempt of own.write?.attempts ?? []) if (attempt.place && !attempt.placeRemoved) roots.add(workerDirectory(attempt.place, own.write!));
    if (own.directory) roots.add(own.directory);
  }
  for (const other of all) if (other.parent?.sessionId === session.id) roots.add(other.projectPath);
  for (const item of session.delegations ?? []) {
    for (const attempt of item.write?.attempts ?? []) if (attempt.place && !attempt.placeRemoved) roots.add(workerDirectory(attempt.place, item.write!));
    if (item.directory) roots.add(item.directory);
  }
  roots.delete(session.projectPath);
  return [...roots];
}

/** Check whether relative() points outside the base by testing for a first component of .., allowing valid names like ..draft.md. */
export const outsideRel = (rel: string): boolean => rel.split(/[\\/]/)[0] === '..' || isAbsolute(rel);

// Never select another chat's output by suffix even when the working directory is the app work root.
const outputParent = OUTPUT_FOLDER_PARENT.toLowerCase();
// Explicit absolute paths must match the chat-specific subdirectory of outputFolderPath too.
// Continue opening ordinary same-named directories such as archive/Lair Outputs/manual.pdf.
const outputAt = (parts: string[], requireSession: boolean) => parts.findIndex((part, index) =>
  part.toLowerCase() === outputParent && (!requireSession || /^\d{4}-\d{2}-\d{2} [a-f0-9]{8}$/i.test(parts[index + 1] ?? '')));
const inOutputs = (path: string, requireSession = false) => outputAt(path.split(sep), requireSession) >= 0;

/**
 * Users move chat output folders to another disk and leave a link or Windows junction behind. If the chat's output folder itself is that link,
 * return the path at its real location so opening, sensitive location and outside checks all judge the real file.
 * known confirms the folder belongs to this app, since a cloned repository can contain a link with the same name shape.
 * Links above the folder or below it, and links to network locations, stay unresolved and are refused at open.
 */
export function followOutputLink(abs: string, known: (folder: string) => boolean): string {
  const parts = resolve(abs).split(sep);
  const at = outputAt(parts, true);
  if (at < 0) return abs;
  const folder = parts.slice(0, at + 2).join(sep);
  try {
    if (!lstatSync(folder).isSymbolicLink() || !known(folder) || pathStateSync(dirname(folder)) !== 'ok') return abs;
    const real = realpathSync.native(folder);
    return NETWORK_PATH.test(real) ? abs : join(real, ...parts.slice(at + 2));
  } catch { return abs; }
}
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'build', '.cache']);

/** Highest score and number of regular files with that name and score. Multiple matches are ambiguous. */
type SuffixBest = { path?: string; score: number; tie: boolean };

/** Search root for same-named regular files to depth six with budget.left shared across roots. Track candidates matching the most trailing rel components in best. */
function findBySuffix(root: string, parts: string[], best: SuffixBest, budget: { left: number }): void {
  const name = parts[parts.length - 1];
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || budget.left <= 0) return;
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (--budget.left <= 0) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && entry.name.toLowerCase() !== outputParent) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || entry.name !== name) continue;
      const have = full.split(/[\\/]/);
      let score = 0;
      while (score < parts.length && have[have.length - 1 - score] === parts[parts.length - 1 - score]) score += 1;
      if (best.path === undefined || score > best.score) { best.path = full; best.score = score; best.tie = false; }
      else if (score === best.score && full !== best.path) best.tie = true;
    }
  };
  walk(root, 0);
}

/** Extract only a whole absolute path from a reply. Preserve spaces in folder names. Outside quotes, whitespace after the final separator also bounds the path. */
function replyFolders(text: string, allowed: readonly string[]): Set<string> | undefined {
  const folders = new Set<string>();
  const start = /(?<![^\s(\[<"'“‘`])(?:[a-zA-Z]:)?[\\/](?![\\/])/g;
  for (const match of text.matchAll(start)) {
    const at = match.index!;
    const quote = text[at - 1];
    const sample = text.slice(at, at + 4097);
    const end = /["'“‘`]/.test(quote) ? sample.indexOf(quote === '“' ? '”' : quote === '‘' ? '’' : quote)
      : sample.search(/[\r\n\t"'”’`<>,;)}\]]|(?<=[\\/]) | (?=(?:[a-zA-Z]:)?[\\/])/);
    const raw = (end < 0 ? sample : sample.slice(0, end)).trimEnd();
    if (raw.length > 4096 || /[\0\r\n]/.test(raw) || raw.split(/[\\/]/).includes('..')) continue;
    const folder = raw.replace(/[\\/]/g, sep);
    if (isAbsolute(folder) && allowed.some(root => withinPath(root, folder, false))) folders.add(resolve(folder));
    if (folders.size > 32) return; // Limit synchronous display lookups. Never infer uniqueness from a partial scan.
  }
  return folders;
}

/** Prefer the working directory. Require exact image candidates and use the existing suffix search only on link clicks. */
export function replyPathElsewhere(abs: string, project: string, source: unknown, session: Session, turn: Turn | undefined,
  roots: () => readonly string[], image = false, viewedImage?: () => boolean): string {
  const relativeSource = typeof source === 'string' && !/^(?:[\\/]|~[\\/]|[a-zA-Z]:|file:)/i.test(source);
  if (relativeSource && source.split(/[\\/]/).includes('..')) {
    throw new WireError(wire('wireExtra.files.replyPathParent'), '답에 적힌 경로에 상위 폴더(..)가 들어 있어 열지 않았어.');
  }
  // Open other chats' outputs only via a link with the full path in the reply or an image actually viewed in this request.
  // Never guess one from a relative path. Inline images load without a click, so the full path alone is not enough for them.
  const checkOwner = inOutputs(abs, !relativeSource);
  const directImage = image && !relativeSource;
  if (!checkOwner && (directImage || existsSync(abs))) return abs;
  const recorded = ownOutputFolder(session, turn?.execution?.outputFolder);
  const output = recorded && isAbsolute(recorded) && !NETWORK_PATH.test(recorded) ? recorded : undefined;
  const allowed = (path: string) => !inOutputs(path) || (output !== undefined && withinPath(output, path));
  if (checkOwner) {
    if (!allowed(abs)) {
      // Names such as C:name, or x:/name outside Windows, resolve against the working directory, so they are not full paths either.
      const fullPath = typeof source === 'string' && (isAbsolute(source) || /^(?:~[\\/]|file:\/\/)/i.test(source));
      if (!fullPath || (image && !viewedImage?.())) throw new WireError(wire('wireExtra.files.replyPathOtherChat'), '다른 대화의 결과 파일이라 열지 않았어. 답에 전체 경로가 적힌 링크만 열 수 있어.');
      return abs;
    }
    if (directImage || existsSync(abs)) return abs;
  }
  const rel = relative(project, abs).replace(/[\\/]/g, sep);
  if (rel === '' || outsideRel(rel)) return abs;
  const local = resolve(project, rel);
  if (!withinPath(project, local, false)) return abs;
  if (local !== abs && allowed(local) && existsSync(local)) return local;
  const list = roots().filter(root => isAbsolute(root) && !NETWORK_PATH.test(root) && allowed(root));
  // For absolute paths inside the working directory retain only existing child chat and delegation searches.
  const exact = relativeSource && output ? [...list, output] : list;
  const folders = relativeSource ? replyFolders(turn?.reply ?? '', [project, ...exact]) : [];
  if (!folders) return abs;
  let found: string | undefined;
  for (const root of new Set([...exact, ...folders])) {
    const listed = resolve(root, rel);
    if (!withinPath(root, listed, false) || !allowed(listed)) continue;
    try {
      const hit = followOutputLink(listed, folder => output !== undefined && samePath(folder, output));
      if (!lstatSync(hit, { throwIfNoEntry: false })?.isFile() || pathStateSync(hit) !== 'ok') continue;
      if (!relativeSource) return hit;
      if (found && !samePath(found, hit)) return abs;
      found = hit;
    } catch { /* Try the next candidate. */ }
  }
  if (found || image) return found ?? abs;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (!parts.length) return abs;
  const best: SuffixBest = { score: 0, tie: false };
  const budget = { left: 20000 }; // Share one limit across all candidate folders because I/O is synchronous.
  for (const root of new Set([project, ...list])) {
    try { if (pathStateSync(root) !== 'ok') continue; } catch { continue; }
    findBySuffix(root, parts, best, budget);
  }
  // Reject ambiguous ties and filename-only matches for paths containing directories to avoid choosing the wrong file.
  if (budget.left <= 0 || best.path === undefined || best.tie || // Exhausting the budget before finishing leaves uniqueness unknown.
     (parts.length > 1 && best.score < 2)) return abs;
  return best.path;
}

/** Verify that value occurs as a whole path in texts and resolve it against project. */
function pathInTexts(texts: string[], value: unknown, project: string): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) throw new WireError(wire('wireExtra.files.replyPathInvalid'), '답에 적힌 경로를 확인해 줘.');
  const decoded = (() => { try { return decodeURI(value); } catch { return value; } })();
  const forms = [...new Set([value, decoded, encodeURI(value)])];
  const found = texts.find(text => typeof text === 'string' && forms.some(form => appearsAsPath(text, form)));
  if (found === undefined) throw new WireError(wire('wireExtra.files.replyPathNotFound'), '이 요청의 답에 적힌 경로가 아니야.');
  // Use the spelling present in the text, including decoded text for encoded Markdown link targets.
  // Use the UI's value if it appears directly or encoded. Use decoded only when the decoded form alone appears.
  const literal = appearsAsPath(found, value) || appearsAsPath(found, encodeURI(value)) ? value : decoded;
  let abs: string;
  if (/^file:\/\//i.test(literal)) {
    if (!/^file:\/\/(?:\/|localhost\/)/i.test(literal)) throw new WireError(wire('wireExtra.files.remoteFileUrlDenied'), '다른 컴퓨터의 파일 주소는 열지 않아.');
    try { abs = fileURLToPath(literal); }
    catch { throw new WireError(wire('wireExtra.files.replyFileUrlInvalid'), '답에 적힌 파일 주소를 열 수 없어.'); }
  } else if (/^~[\\/]/.test(literal)) abs = resolve(homedir(), literal.slice(2));
  else {
    if (NETWORK_PATH.test(literal)) throw new WireError(wire('wireExtra.files.networkPathDenied'), '다른 컴퓨터의 공유 폴더 경로는 열지 않아.');
    abs = isAbsolute(literal) ? resolve(literal) : resolve(project, literal);
  }
  if (NETWORK_PATH.test(abs)) throw new WireError(wire('wireExtra.files.networkPathDenied'), '다른 컴퓨터의 공유 폴더 경로는 열지 않아.');
  return abs;
}
