import { folderCheckNative } from './checkpoint-native';
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse } from 'node:path';
import { wire, wireKo, wireLocal, wireOf, WireError, type WireText } from '../shared/i18n/wire';
import { canonicalPath, checkBroad, folded, inside, resolved, systemFolderOf, type BroadCheckOptions } from './broad-scope';
import { newPathMemo } from './checkpoint-native';
import { CASE_MESSAGE, hasLinkPieceSync, samePath, withinPath, type PathMemo } from './path-compare';
import { message } from './requests/common';
import { sensitiveFolderCheck } from './sensitive-paths';
import { wireReason } from './wire-reason';

/** Check containment after normalizing long-path prefixes, drive letters and NFC. Include equal paths. */
export function within(root: string, candidate: string): boolean {
  return withinPath(root, candidate);
}

type Problem = 'missing' | 'moved' | 'denied' | 'other' | 'outside';

/** Conversation workspace lock message arguments. file indicates a file in place of a folder, canonical the changed destination, caseOnly a case mismatch,
 * foreign a path written by another system and code the OS error code. */
interface Where { path: string; code?: string; canonical?: string; file?: boolean; caseOnly?: boolean; foreign?: boolean }

const SESSION_FOLDER = '이 대화의 작업 폴더';

/**
 * Describe the folder problem and path in the app's language instead of displaying the OS error.
 * Let the conversation lock notice add actions because advice to resume sending does not apply to new conversations.
 */
class FolderProblem extends Error {
  /** i18n key for fixed app messages from planned project path checks only. Display message verbatim if absent. */
  constructor(message: string, readonly problem: Problem, readonly session = false, readonly i18n?: WireText, readonly where?: Where) { super(message); }
  /** Missing conversation or target folders are expected refusals, not app errors. */
  get code(): string | undefined { return this.session && this.problem === 'missing' ? 'folder-missing' : undefined; }
}

/** Folder kinds with localization keys, specified by planned project path checks. Calls without a kind return raw text only. */
type FolderKind = 'project' | 'root';

/** Classify filesystem errors as folder problems. Preserve existing FolderProblem instances. */
function problemOf(error: unknown, path: string, name: string, label?: FolderKind): FolderProblem {
  if (error instanceof FolderProblem) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new FolderProblem(`${name}를 찾을 수 없어(${path}). 지워졌거나 옮겨졌거나 이름이 바뀌었을 수 있고, 외장 디스크라면 연결이 끊겼을 수 있어.`, 'missing', false,
      label ? wire(`wireWork.folder.${label}.missing` as const, { path }) : wire('wireWork.folder.generic.missing', { path }), { path });
  }
  if (code === 'EACCES' || code === 'EPERM') return new FolderProblem(`${name}에 접근할 권한이 없어(${path}).`, 'denied', false, label ? wire(`wireWork.folder.${label}.denied` as const, { path }) : wire('wireWork.folder.generic.denied', { path }), { path });
  return new FolderProblem(`${name}를 확인하지 못했어(${path}${code ? `, ${code}` : ''}).`, 'other', false,
    label ? wire(`wireWork.folder.${label}.other` as const, { path, code: code ? `, ${code}` : '' }) : wire('wireWork.folder.generic.other', { path, code: code ? `, ${code}` : '' }), { path, ...(code ? { code } : {}) });
}

export interface PathChecks {
  /** Cache link status per component, starting with the first component check. */
  memo?: PathMemo;
  canonical?(path: string): string;
  isDirectory?(canonical: string): boolean;
}

/** Classify component check errors the same way as folder validation errors. */
function linked(path: string, name: string, label?: FolderKind, checks?: PathChecks): boolean {
  try { return hasLinkPieceSync(path, undefined, checks ? checks.memo ??= newPathMemo() : undefined); } catch (error) { throw problemOf(error, path, name, label); }
}

/** Discard resolved path and link checks after one synchronous snapshot. Classify errors where checks occur. */
export class SnapshotPathChecks implements PathChecks {
  memo?: PathMemo;
  private readonly reals = new Map<string, string>();
  private readonly directories = new Set<string>();

  canonical(path: string): string {
    const known = this.reals.get(path);
    if (known !== undefined) return known;
    const real = canonicalPath(path);
    this.reals.set(path, real);
    return real;
  }

  isDirectory(canonical: string): boolean {
    if (this.directories.has(canonical)) return true;
    if (!statSync(canonical).isDirectory()) return false;
    this.directories.add(canonical);
    return true;
  }
}

function directory(path: string, name: string, label?: FolderKind, checks?: PathChecks): string {
  if (typeof path !== 'string' || !path || !isAbsolute(path)) throw new WireError(wire('wireWork.folder.absoluteRequired'), '작업 폴더는 전체 경로로 선택해 줘.');
  try {
    const canonical = checks?.canonical?.(path) ?? canonicalPath(path);
    if (checks?.isDirectory?.(canonical) ?? statSync(canonical).isDirectory()) return canonical;
  } catch (error) { throw problemOf(error, path, name, label); }
  throw new FolderProblem(`${name} 자리에 폴더가 아닌 파일이 있어(${path}).`, 'missing', false, label ? wire(`wireWork.folder.${label}.notDir` as const, { path }) : wire('wireWork.folder.generic.notDir', { path }), { path, file: true });
}

/** Canonicalize an existing user-selected folder for storage. */
export function validateWorkspace(path: string, name = '고른 폴더', label?: FolderKind, checks?: PathChecks): string {
  const canonical = directory(path, name, label, checks);
  const home = checks?.canonical?.(homedir()) ?? canonicalPath(homedir());
  if (canonical === parse(canonical).root || within(canonical, home)) {
    throw new WireError(wire('wireWork.folder.homeNotAllowed'), '홈 폴더 전체나 그 상위 폴더는 앱 작업 폴더로 사용할 수 없어. 작업 전용 폴더를 선택해 줘.');
  }
  return canonical;
}

const ROOT_FIX: Record<Problem, string> = {
  missing: '폴더를 같은 경로에 되돌리거나', moved: '원래 폴더를 같은 경로에 되돌리거나',
  denied: '이 앱이 그 폴더를 열 수 있게 허용하거나', other: '폴더를 확인하거나', outside: '',
};

/** Append actions for app workspace problems. Include a bilingual composite key only when both cause and action have keys, following wireWork.worktree.mergeBlockedSource. */
function rootFixed(error: FolderProblem): FolderProblem {
  const inner = error.i18n;
  const problem = error.problem;
  const args = inner ? { reason: wireLocal(inner, error.message, 'ko'), reasonEn: wireLocal(inner, error.message, 'en') } : undefined;
  const i18n = args && (problem === 'missing' || problem === 'denied' || problem === 'other')
    ? wire(`wireWork.folder.rootFix.${problem}` as const, args) : undefined;
  return new FolderProblem(`${error.message} ${ROOT_FIX[problem]} 설정에서 앱 작업 폴더를 다시 골라 줘.`, problem, false, i18n);
}

/** Reject execution if the stored path was replaced or escapes the root. */
export function sessionPathWithin(root: string, path: string, name = SESSION_FOLDER, label?: FolderKind, checks?: PathChecks): string {
  let canonicalRoot: string;
  try { canonicalRoot = validateWorkspace(root, '앱 작업 폴더', 'root', checks); }
  catch (error) {
    if (!(error instanceof FolderProblem)) throw error;
    throw rootFixed(error);
  }
  const rootLinked = (() => {
    try { return linked(root, '앱 작업 폴더', 'root', checks); }
    catch (error) {
      if (!(error instanceof FolderProblem)) throw error;
      throw rootFixed(error);
    }
  })();
  const rootState = folderCheckNative(canonicalRoot, root, rootLinked);
  if (rootState === 1) {
    throw new FolderProblem(`${CASE_MESSAGE} ${ROOT_FIX.moved} 설정에서 앱 작업 폴더를 다시 골라 줘.`, 'moved', false, wire('wireWork.folder.rootCaseMismatch'));
  }
  if (rootState !== 0) {
    throw new FolderProblem(`앱 작업 폴더 경로가 다른 폴더를 가리키게 바뀌었어(${root} → ${canonicalRoot}). ${ROOT_FIX.moved} 설정에서 앱 작업 폴더를 다시 골라 줘.`, 'moved', false, wire('wireWork.folder.rootChanged', { root, canonical: canonicalRoot }));
  }
  return folderWithin(canonicalRoot, path, name, '앱 작업 폴더', label, checks);
}

/**
 * Path inside a trusted project outside the app workspace. The project path was stored in canonical form at registration.
 * If the project folder disappears or is replaced, missing or redirected paths inside trigger a conversation folder block.
 */
export function pathWithinProject(project: string, path: string, name = SESSION_FOLDER, checks?: PathChecks): string {
  return folderWithin(project, path, name, '프로젝트 폴더', undefined, checks);
}

/**
 * Resolve and validate the delegation target relative to the session workspace. Require link-free components, an exact canonical spelling match
 * and containment in the session workspace. Call immediately before execution and throw with a reason on failure.
 */
export function delegationFolder(sessionFolder: string, path: string): string {
  return folderWithin(sessionFolder, path, '위임 폴더', SESSION_FOLDER);
}

function folderWithin(root: string, path: string, name: string, rootName: string, label?: FolderKind, checks?: PathChecks): string {
  let canonical: string;
  const mine = (where?: Where) => name === SESSION_FOLDER ? where : undefined;
  // A Windows path restored on macOS or Linux names no folder here, so the conversation can only move elsewhere.
  if (name === SESSION_FOLDER && !isAbsolute(path) && /^(?:[A-Za-z]:|\\\\)/.test(path)) {
    const text = wire('wireWork.folder.foreign', { path });
    throw new FolderProblem(wireKo(text), 'missing', true, text, { path, foreign: true });
  }
  try { canonical = directory(path, name, label, checks); }
  catch (error) { throw error instanceof FolderProblem ? new FolderProblem(error.message, error.problem, true, error.i18n, mine(error.where)) : error; }
  let pathLinked: boolean;
  try { pathLinked = linked(path, name, label, checks); }
  catch (error) { throw error instanceof FolderProblem ? new FolderProblem(error.message, error.problem, true, error.i18n, mine(error.where)) : error; }
  const state = folderCheckNative(canonical, path, pathLinked, root);
  if (state === 1 || state === 2) {
    const caseOnly = state === 1;
    const reason = caseOnly ? CASE_MESSAGE : `${name} 경로가 다른 폴더를 가리키게 바뀌었어(${path} → ${canonical}).`;
    throw new FolderProblem(reason, 'moved', true, caseOnly ? wire('wireRequests.folder.caseOnly') : label === 'project' ? wire('wireWork.folder.project.moved', { path, canonical }) : wire('wireRequests.folder.moved', { path, canonical }), mine({ path, canonical, caseOnly }));
  }
  if (state === 3) throw new FolderProblem(`${name}가 ${rootName} 밖에 있어(${path}).`, 'outside', true, wire('wireRequests.folder.outside', { path }), mine({ path }));
  return canonical;
}

/** Detect blocks solely for being outside the app workspace (folder exists and path is unchanged). External project registration proceeds to trust confirmation. */
export function outsideProblem(error: unknown): boolean {
  return error instanceof FolderProblem && error.problem === 'outside';
}

/**
 * Canonicalize an external project folder for trusted registration outside the app workspace.
 * Always reject overlaps with pseudo-filesystems and app data. Broad locations (drives, home and its ancestors, OS and sensitive folders)
 * require explicit broad.consent through the shared checkBroad check.
 */
export function validateOutsideProject(path: string, dataDirectory: string, broad: Omit<BroadCheckOptions, 'dataDirectory'> = {}): string {
  const canonical = directory(path, '프로젝트 폴더', 'project');
  checkBroad(canonical, { dataDirectory, ...broad });
  return canonical;
}

/**
 * New folder location must be absolute, link-free, disjoint from app data and neither an entire drive nor home nor a parent of home.
 * If missing with a valid immediate parent, return the path unchanged with exists false for creation on first use.
 */
export function checkFolderRoot(path: string, dataDirectory: string): { path: string; exists: boolean } {
  if (typeof path !== 'string' || !path || !isAbsolute(path)) throw new WireError(wire('wireWork.folderRoot.absoluteRequired'), '새 폴더 위치는 전체 경로로 정해 줘.');
  const name = '새 폴더 위치';
  let canonical: string;
  let exists = true;
  try {
    canonical = canonicalPath(path);
    if (!statSync(canonical).isDirectory()) throw new FolderProblem(`${name} 자리에 폴더가 아닌 파일이 있어(${path}).`, 'missing', false, wire('wireWork.folder.generic.notDir', { path }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw problemOf(error, path, name);
    const parent = parse(path).dir;
    if (!parent || parent === path) throw problemOf(error, path, name);
    let parentCanonical: string;
    try {
      parentCanonical = canonicalPath(parent);
      if (!statSync(parentCanonical).isDirectory()) throw new Error('not directory');
    } catch { throw problemOf(error, path, name); }
    if (linked(parent, name) || !samePath(parentCanonical, parent)) throw new WireError(wire('wireWork.folderRoot.parentLinked', { parent }), `${name}의 위 폴더가 링크이거나 다른 폴더를 가리켜(${parent}).`);
    canonical = join(parentCanonical, basename(path));
    exists = false;
  }
  if (exists && (linked(path, name) || !samePath(canonical, path))) {
    throw new WireError(wire('wireWork.folderRoot.linkPath', { path }), `링크를 거치는 폴더는 새 폴더 위치로 쓸 수 없어(${path}). 실제 폴더를 골라 줘.`);
  }
  const home = canonicalPath(homedir());
  const volume = process.platform === 'darwin' && /^\/volumes(\/[^/]+)?\/?$/.test(folded(canonical));
  if (canonical === parse(canonical).root || volume || inside(canonical, home)) {
    throw new WireError(wire('wireWork.folderRoot.tooWide'), '드라이브 전체나 홈 폴더 전체, 그 상위 폴더는 새 폴더 위치로 쓸 수 없어. 폴더 하나를 골라 줘.');
  }
  // New folders outside the app workspace require project registration. OS directories cannot be registered, so repeated failures would leave empty folders.
  // Reject them at location selection and again immediately before creation by calling this function again.
  const system = systemFolderOf(canonical);
  if (system) throw new WireError(wire('wireWork.folderRoot.systemFolder', { system }), `운영체제가 쓰는 폴더(${system}) 안은 새 폴더 위치로 쓸 수 없어. 사용자 폴더 아래 같은 곳을 골라 줘.`);
  // Also block sensitive folders, descendants and ancestors in advance. New folders are checked without broad consent and would always fail there.
  if (sensitiveFolderCheck()(canonical)) throw new WireError(wire('wireWork.folderRoot.secret', { path: canonical }));
  const data = resolved(dataDirectory);
  if (inside(data, canonical) || inside(canonical, data)) throw new WireError(wire('wireWork.folderRoot.dataFolder', { data }), `앱이 기록을 두는 데이터 폴더(${data})와 겹치는 폴더는 새 폴더 위치로 쓸 수 없어.`);
  return { path: canonical, exists };
}

/** Derive a filesystem folder name from the display name. */
export function realFolderName(display: string): string {
  let name = display.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').replace(/[. ]+$/, '');
  // Reserved names remain reserved with extensions such as CON.txt. Add an underscore to the stem before the first dot.
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.exec(name);
  if (reserved) name = `${reserved[1]}_${reserved[2] ?? ''}`;
  return name || 'folder';
}

/**
 * Create a folder from its display name under the selected location and return its canonical path. Revalidate the location immediately before creation.
 * If absent, create just that directory. Create nonrecursively and retry with -2, -3, etc. only on already-exists errors. Never overwrite or reuse.
 * Report the confirmed location via rememberFolderRoot. The caller saves history.
 */
export function createRealFolder(display: string, folderRoot: string, dataDirectory: string, rememberFolderRoot: (path: string) => void): string {
  let root = checkFolderRoot(folderRoot, dataDirectory);
  if (!root.exists) {
    try { mkdirSync(root.path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WireError(wire('wireRequests.service.folderRootCreateFailed', { path: root.path, ...wireReason(error) }), `새 폴더 위치(${root.path})를 만들지 못했어. ${message(error)}`);
    }
    root = checkFolderRoot(root.path, dataDirectory);
  }
  rememberFolderRoot(root.path);
  const base = realFolderName(display);
  for (let number = 1; number <= 1000; number++) {
    const target = join(root.path, number === 1 ? base : `${base}-${number}`);
    try { mkdirSync(target); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw new WireError(wire('wireRequests.service.realFolderCreateFailed', { path: target, ...wireReason(error) }), `실제 폴더를 만들지 못했어(${target}). ${message(error)}`);
    }
    try {
      if (!lstatSync(target).isDirectory()) throw new WireError(wire('wireRequests.service.folderNotDirectory'), '폴더가 아니야.');
      return realpathSync(target);
    } catch (error) { throw new WireError(wire('wireRequests.service.folderVerifyFailed', { path: target, ...wireReason(error) }), `만든 폴더를 확인하지 못했어(${target}). ${message(error)}`); }
  }
  throw new WireError(wire('wireRequests.service.folderRootTooManySame', { path: root.path }), `새 폴더 위치(${root.path})에 같은 이름의 폴더가 너무 많아. 정리하거나 다른 이름을 입력해 줘.`);
}

// Also explain how to move to another folder and continue.
const MOVE = " 입력칸 위 '다른 폴더로 옮기기'로 앱 작업 폴더나 등록한 프로젝트 안의 다른 폴더에 옮겨 이어 갈 수도 있어.";
const SESSION_FIX: Record<Problem, string> = {
  missing: `폴더를 같은 경로에 되돌린 뒤 목록에서 이 대화를 다시 누르면 이어서 보낼 수 있어.${MOVE}`,
  moved: `원래 폴더를 같은 경로에 되돌린 뒤 목록에서 이 대화를 다시 누르면 이어서 보낼 수 있어.${MOVE}`,
  denied: `이 앱이 그 폴더를 열 수 있게 허용한 뒤 목록에서 이 대화를 다시 누르면 이어서 보낼 수 있어.${MOVE}`,
  other: `폴더를 확인한 뒤 목록에서 이 대화를 다시 누르면 이어서 보낼 수 있어.${MOVE}`,
  // External folders become usable after trusted project registration.
  outside: `사이드바 프로젝트 고르기의 '+ 프로젝트 등록'에서 이 폴더를 믿고 등록하면 이어서 보낼 수 있어.${MOVE}`,
};

/** Identify conversation-specific workspace problems separately from app workspace issues to determine which conversations can move. */
export function sessionFolderProblem(error: unknown): boolean {
  return error instanceof FolderProblem && error.session;
}

/** Lock notice for conversations blocked by folder validation. Include available actions and what remains intact. */
export function folderLockReason(error: unknown): string {
  // The foreign path key states the cause, the one action left and that history stays.
  if (error instanceof FolderProblem && error.where?.foreign) return wireKo(wire('wireWork.lock.folder.foreign', { path: error.where.path }));
  const text = error instanceof Error ? error.message : String(error);
  const fix = error instanceof FolderProblem && error.session ? ` ${SESSION_FIX[error.problem]}` : '';
  return `${text}${fix} 기록은 그대로 남아 있어.`;
}

/** Lock text and localization key. Use one key per conversation folder problem (cause, action and history retention). Reuse the existing key for an unselected app workspace. */
export function folderLock(error: unknown): { text: string; i18n?: WireText } {
  const text = folderLockReason(error);
  if (error instanceof WireError && error.code === 'no-workspace') return { text, i18n: wire('wireWork.lock.noWorkspace') };
  const where = error instanceof FolderProblem && error.session ? error.where : undefined;
  if (!where) {
    const own = wireOf(error);
    return own ? { text, i18n: own } : { text };
  }
  const { path, canonical = '' } = where;
  const i18n = where.foreign ? wire('wireWork.lock.folder.foreign', { path })
    : error instanceof FolderProblem && error.problem === 'moved'
    ? (where.caseOnly ? wire('wireWork.lock.folder.caseDiffers') : wire('wireWork.lock.folder.moved', { path, canonical }))
    : error instanceof FolderProblem && error.problem === 'missing' ? (where.file ? wire('wireWork.lock.folder.notDir', { path }) : wire('wireWork.lock.folder.missing', { path }))
    : error instanceof FolderProblem && error.problem === 'denied' ? wire('wireWork.lock.folder.denied', { path })
    : error instanceof FolderProblem && error.problem === 'other' ? wire('wireWork.lock.folder.other', { path, code: where.code ? `, ${where.code}` : '' })
    : error instanceof FolderProblem && error.problem === 'outside' ? wire('wireWork.lock.folder.outside', { path }) : undefined;
  return i18n ? { text, i18n } : { text };
}
