// Pure functions moved from service.ts for resolving paths in replies to local absolute paths.
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Delegation, Session, Turn } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { workerDirectory } from './delegation-write';
import { delegationOf, delegationsOf } from './live-copies';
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
  const own = delegationId ? delegationOf(session, delegationId) : undefined;
  if (own) {
    for (const attempt of own.write?.attempts ?? []) if (attempt.place && !attempt.placeRemoved) roots.add(workerDirectory(attempt.place, own.write!));
    if (own.directory) roots.add(own.directory);
  }
  for (const other of all) if (other.parent?.sessionId === session.id) roots.add(other.projectPath);
  for (const item of delegationsOf(session) ?? []) {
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
/**
 * Does walking from a listed folder down to path step into a chat output folder the listed folder was not already in?
 * Only this chat's own output folder may be entered that way. Others open through a full path written in the reply.
 */
export function entersOtherOutput(folder: string, path: string, own: string | undefined): boolean {
  const parts = path.split(sep);
  const at = outputAt(parts, true);
  if (at < 0) return false;
  return !withinPath(parts.slice(0, at + 2).join(sep), folder) && !(own !== undefined && withinPath(own, path));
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

/** Places a written path may mean, in the order they are tried. Shared by reply images and path links. */
export interface ReplyPathGate {
  /** The first of these that exists is the file. */
  first: string[];
  /** A file name written without folders. A folder the reply names may hold it. */
  bare?: boolean;
  /** Does a followed link lead a relative path into another chat's output folder? */
  foreign?(real: string): boolean;
  /** Absent when nothing else may be searched. */
  search?: () => {
    rel: string; relativeSource: boolean; output?: string; list: string[];
    /** Folders where rel is looked up as written. */
    exact: string[];
    allowed(path: string): boolean;
  } | undefined;
}

export function replyPathGate(abs: string, project: string, source: unknown, session: Session, turn: Turn | undefined,
  roots: () => readonly string[], image = false, viewedImage?: () => boolean): ReplyPathGate {
  const relativeSource = typeof source === 'string' && !/^(?:[\\/]|~[\\/]|[a-zA-Z]:|file:)/i.test(source);
  if (relativeSource && source.split(/[\\/]/).includes('..')) {
    throw new WireError(wire('wireExtra.files.replyPathParent'), '답에 적힌 경로에 상위 폴더(..)가 들어 있어 열지 않았어.');
  }
  // Open other chats' outputs only via a link with the full path in the reply or an image actually viewed in this request.
  // Never guess one from a relative path. Inline images load without a click, so the full path alone is not enough for them.
  const checkOwner = inOutputs(abs, !relativeSource);
  const directImage = image && !relativeSource;
  if (!checkOwner && directImage) return { first: [abs] };
  const recorded = ownOutputFolder(session, turn?.execution?.outputFolder);
  const output = recorded && isAbsolute(recorded) && !NETWORK_PATH.test(recorded) ? recorded : undefined;
  const allowed = (path: string) => !inOutputs(path) || (output !== undefined && withinPath(output, path));
  const foreign = (real: string) => relativeSource && !allowed(real);
  const bare = relativeSource && !/[\\/]/.test(source);
  if (checkOwner) {
    if (!allowed(abs)) {
      // Names such as C:name, or x:/name outside Windows, resolve against the working directory, so they are not full paths either.
      const fullPath = typeof source === 'string' && (isAbsolute(source) || /^(?:~[\\/]|file:\/\/)/i.test(source));
      // A full path in the reply means that very file, so nothing else is searched.
      if (!fullPath || (image && !viewedImage?.())) throw new WireError(wire('wireExtra.files.replyPathOtherChat'), '다른 대화의 결과 파일이라 열지 않았어. 답에 전체 경로가 적힌 링크만 열 수 있어.');
      return { first: [abs] };
    }
    if (directImage) return { first: [abs] };
  }
  // One word such as README or docs means that name in the working folder only. It is not searched for elsewhere.
  if (bare && !source.includes('.')) return { first: [abs], foreign };
  const rel = relative(project, abs).replace(/[\\/]/g, sep);
  if (rel === '' || outsideRel(rel)) return { first: [abs], foreign };
  const local = resolve(project, rel);
  if (!withinPath(project, local, false)) return { first: [abs], foreign };
  return {
    first: local !== abs && allowed(local) ? [abs, local] : [abs],
    bare, foreign,
    search: () => {
      const list = roots().filter(root => isAbsolute(root) && !NETWORK_PATH.test(root) && allowed(root));
      // For absolute paths inside the working directory retain only existing child chat and delegation searches.
      const exact = relativeSource && output ? [...list, output] : list;
      const folders = relativeSource ? replyFolders(turn?.reply ?? '', [project, ...exact]) : [];
      return folders && { rel, relativeSource, output, list, exact: [...new Set([...exact, ...folders])], allowed };
    },
  };
}

/** Reply images accept only exact places. They load without a click, so nothing is guessed from a file name. */
export function replyImageElsewhere(abs: string, project: string, source: unknown, session: Session, turn: Turn | undefined,
  roots: () => readonly string[], viewedImage?: () => boolean): string {
  const gate = replyPathGate(abs, project, source, session, turn, roots, true, viewedImage);
  if (!gate.search && gate.first.length === 1) return abs;
  const hit = gate.first.find(path => existsSync(path));
  if (hit) return hit;
  const search = gate.search?.();
  if (!search) return abs;
  let found: string | undefined;
  for (const root of search.exact) {
    const listed = resolve(root, search.rel);
    if (!withinPath(root, listed, false) || !search.allowed(listed)) continue;
    try {
      const file = followOutputLink(listed, folder => search.output !== undefined && samePath(folder, search.output));
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || pathStateSync(file) !== 'ok') continue;
      if (!search.relativeSource) return file;
      if (found && !samePath(found, file)) return abs;
      found = file;
    } catch { /* Try the next candidate. */ }
  }
  return found ?? abs;
}

const GROUP_LIMIT = 16;
/** Paths written as one group, such as docs/{ko,en}.md or a/{x,y}/{1,2}.txt. Empty without a group or past the limit. */
export function expandPathGroups(path: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(path);
  if (!group) return [];
  const all: string[] = [];
  for (const choice of group[1].split(',')) {
    const next = path.slice(0, group.index) + choice.trim() + path.slice(group.index + group[0].length);
    const deeper = expandPathGroups(next);
    all.push(...(deeper.length ? deeper : [next]));
    if (all.length > GROUP_LIMIT) return [];
  }
  return all;
}

/** A path from a group counts as written when the text holds that group. */
function writtenInGroup(text: string, forms: string[]): boolean {
  if (!text.includes('{')) return false;
  // A code span is one token too, so a folder name with spaces stays in front of its group.
  const spans = [...text.matchAll(/(?<=`)[^`\n]+(?=`)/g)].filter(([span]) => /\{[^{}\n]*\}/.test(span));
  for (const [token] of [...text.matchAll(/[^\s"'`<>|()\[\]{}]*(?:\{[^{}\n]*,[^{}\n]*\}[^\s"'`<>|()\[\]{}]*)+/g), ...spans]) {
    if (expandPathGroups(token).some(one => forms.some(form => appearsAsPath(one, form)))) return true;
  }
  return false;
}

/** Is value a Markdown link target of text, read as the screen reads it: percent-decoded, without query, anchor or line number? */
function linkedTarget(text: string, value: string): boolean {
  if (!text.includes('%')) return false;
  for (const [, target] of text.matchAll(/\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\))+)/g)) {
    let decoded = target;
    try { decoded = decodeURI(target); } catch { /* Compare as written. */ }
    if (decoded.replace(/[?#].*$/, '').replace(/(?:(?::\d+(?:-\d+)?){1,2})$/, '') === value) return true;
  }
  return false;
}

/** Verify that value occurs as a whole path in texts and resolve it against project. */
function pathInTexts(texts: string[], value: unknown, project: string): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) throw new WireError(wire('wireExtra.files.replyPathInvalid'), '답에 적힌 경로를 확인해 줘.');
  const decoded = (() => { try { return decodeURI(value); } catch { return value; } })();
  const forms = [...new Set([value, decoded, encodeURI(value)])];
  const found = texts.find(text => typeof text === 'string' && forms.some(form => appearsAsPath(text, form)))
    ?? texts.find(text => typeof text === 'string' && writtenInGroup(text, forms))
    ?? texts.find(text => typeof text === 'string' && linkedTarget(text, value));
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
