// Determine eligibility, compute paths, check overlap and create separate output directories for source sessions.
// Accept only necessary values. Keep separate from workspace changes in chat-folder.ts.
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { wire, type WireText } from '../shared/i18n/wire';
import { broadKind, inside, pseudoFilesystemOf, resolved } from './broad-scope';
import { CHAT_FOLDER_PARENT, LEGACY_CHAT_FOLDER_PARENT } from './chat-folder';
import { prepareOutputNative } from './checkpoint-native';
import { pathStateSync, samePath, withinPath } from './path-compare';
import { FOLDER_ENGINES } from './project-folders';
import { sensitiveFolderCheck } from './sensitive-paths';
import { WORKTREE_FOLDER } from './worktrees';

/** Directory directly below the app workspace root containing output directories */
export const OUTPUT_FOLDER_PARENT = 'Lair Outputs';

/** App-managed directories within user-configured output or new worktree locations. Allow session work paths there even outside the workspace root, limited to managed directories within user-selected locations. */
export function saveRootScope(settings: { outputRoot?: string; worktreeRoot?: string }, path: string): { path: string } | undefined {
  const scopes = [settings.outputRoot && join(settings.outputRoot, OUTPUT_FOLDER_PARENT), settings.worktreeRoot && join(settings.worktreeRoot, WORKTREE_FOLDER)];
  const scope = scopes.find((item): item is string => Boolean(item) && withinPath(item as string, path, true));
  return scope ? { path: scope } : undefined;
}

/** <workspace root>/Lair Outputs/<first 10 createdAt characters> <first 8 session ID characters>. Omit mutable titles and recompute from the ID without storing in session history. */
export function outputFolderPath(root: string, sessionId: string, createdAt: string): string {
  return join(root, OUTPUT_FOLDER_PARENT, `${createdAt.slice(0, 10)} ${sessionId.slice(0, 8)}`);
}

/**
 * Real location of a session output directory the user moved elsewhere, leaving a link or Windows junction in its place. Undefined if it is not such a link or is refused.
 * Same rule as followOutputLink in reply-paths.ts. Callers pass only this session's own directory at a configured root or one recorded on its turns.
 * Links above it stay refused here, links below it are refused by the usual checks on the real location.
 * Engines write here and can replace the directory with a link themselves, so the target must keep the directory's name, which they cannot create outside it.
 * Also refuse network, pseudo, broad, system and sensitive locations, app data and any folder that contains the link itself.
 */
function linkedOutputFolder(folder: string, dataDirectory: string): string | undefined {
  try {
    const parent = dirname(folder);
    if (basename(parent) !== OUTPUT_FOLDER_PARENT || !lstatSync(folder).isSymbolicLink() || pathStateSync(parent) !== 'ok') return undefined;
    const real = realpathSync.native(folder);
    if (/^[\\/]{2}/.test(real) || !samePath(basename(real), basename(folder)) || !statSync(real).isDirectory()) return undefined;
    const data = resolved(dataDirectory);
    if (inside(real, folder) || inside(real, data) || inside(data, real) || pseudoFilesystemOf(real)) return undefined;
    return broadKind(real, dataDirectory, sensitiveFolderCheck({ dataDir: dataDirectory })) ? undefined : real;
  } catch { return undefined; }
}

/** Only fields required to prepare output directories from service and session state. */
export interface OutputFolderInput {
  preview?: boolean;
  /** App workspace root. Skip if absent. */
  workspacePath: string | null | undefined;
  /** Configured output location overrides the workspace root. Require an existing directory and never create a missing location. */
  outputRoot?: string;
  /** Look up the previous turn's output directory in memory before native evaluation. Reuse valid directories across settings changes to keep session outputs together. */
  previous?: () => string | undefined;
  /** App data directory */
  dataDirectory: string;
  /** Disabled in settings (outputFolderOff)? */
  off: boolean;
  engine: string;
  sessionId: string;
  createdAt: string;
  /** Turn working directory (session projectPath) */
  projectPath: string;
  temporary: boolean;
  terminal: boolean;
  settingsAssistant: boolean;
  /** Original path of the session's registered project or undefined */
  projectOrigin: string | undefined;
  /** Additional project directories */
  extraFolders: string[];
  /** Is the workspace itself the working directory eligible for automatic session folders? Called only when real paths match. */
  isChatFolderRoot: () => boolean;
}

/** path gives the real new or existing output directory. skip includes source overlap and silently uses the working directory. problem means preparation failed and the turn runs without an output directory. */
export type OutputFolderResult = { path: string } | { skip: true } | { problem: { text: string; i18n: WireText } };

const PROBLEM = { text: /* i18n-keep: original text for legacy connections, UI uses the i18n key */ '결과 폴더를 준비하지 못해 이번 요청은 작업 폴더에 결과물을 만들 수 있어. 앱 작업 루트가 소스 폴더 안에 있거나 쓸 수 없는지 확인해 줘.', i18n: wire('wireWork.notice.outputFolderSkipped') };

const missingProblem = (path: string) => ({ text: /* i18n-keep: original text for legacy connections */ `지정한 결과 폴더 위치(${path})를 쓸 수 없어 이번 요청은 결과 폴더 없이 진행해. 폴더가 있는지, 외장 디스크가 연결됐는지 확인해 줘.`, i18n: wire('wireWork.notice.outputFolderMissing', { path }) });

/** Native code requests automatic session directory status only for matching roots. */
export async function prepareOutputFolder(input: OutputFolderInput): Promise<OutputFolderResult> {
  let previous: string;
  try {
    previous = input.previous?.() ?? '';
  } catch {
    return { problem: PROBLEM };
  }
  // Native code refuses every link. For a moved directory it checks eligibility at the link's place without creating anything, and overlap is checked below at the real location.
  const root = input.outputRoot ?? input.workspacePath;
  let place = root ? outputFolderPath(root, input.sessionId, input.createdAt) : '';
  let real = place ? linkedOutputFolder(place, input.dataDirectory) : undefined;
  if (!real && previous) {
    place = previous;
    real = linkedOutputFolder(place, input.dataDirectory);
  }
  const ask = {
    off: input.off,
    workspacePath: input.workspacePath ?? '',
    engine: input.engine,
    folderEngines: FOLDER_ENGINES,
    temporary: input.temporary,
    terminal: input.terminal,
    settingsAssistant: input.settingsAssistant,
    projectPath: input.projectPath,
    projectOrigin: input.projectOrigin ?? '',
    extraFolders: input.extraFolders,
    dataDirectory: input.dataDirectory,
    outputRoot: input.outputRoot ?? '',
    hasOutputRoot: input.outputRoot != null,
    outputParent: OUTPUT_FOLDER_PARENT,
    chatParent: CHAT_FOLDER_PARENT,
    legacyChatParent: LEGACY_CHAT_FOLDER_PARENT,
    sessionId: input.sessionId,
    createdAt: input.createdAt,
    previous,
    preview: input.preview ?? false,
    chatRootChecked: false,
    chatRoot: false,
    ...(real ? { outputRoot: dirname(dirname(place)), hasOutputRoot: true, previous: '', preview: true } : {}),
  };
  let reply = await prepareOutputNative(ask);
  if (reply.code === 4) {
    try {
      ask.chatRoot = input.isChatFolderRoot();
    } catch {
      return { problem: PROBLEM };
    }
    ask.chatRootChecked = true;
    reply = await prepareOutputNative(ask);
  }
  if (reply.code === 0 && real) {
    const target = real;
    const overlaps = (path: string) => { const other = resolved(path); return inside(target, other) || inside(other, target); };
    if ([input.projectPath, input.projectOrigin, ...input.extraFolders].some(path => path && overlaps(path))) return { skip: true };
    // Pin the real location so a link changed during the request cannot redirect engine writes or automatic approval.
    return { path: target };
  }
  if (reply.code === 0) return { path: reply.path };
  if (reply.code === 1) return { skip: true };
  if (reply.code === 3) return { problem: missingProblem(ask.outputRoot) };
  return { problem: PROBLEM };
}

/** Prepare the output directory from session and settings at service turn startup. */
export function prepareSessionOutputFolder(session: Parameters<typeof previousOutputFolder>[0] & { id: string; createdAt: string; projectPath: string; temporary?: unknown; terminal?: unknown; settingsAssistant?: unknown },
  ctx: { preview?: boolean; workspacePath: string | null | undefined; outputRoot?: string; dataDirectory: string; off: boolean; engine: string; project?: { path: string; folders?: { path: string }[] }; isChatFolderRoot: () => boolean }): Promise<OutputFolderResult> {
  const { project, ...rest } = ctx;
  return prepareOutputFolder({ ...rest, previous: () => previousOutputFolder(session).previous, sessionId: session.id, createdAt: session.createdAt, projectPath: session.projectPath, temporary: Boolean(session.temporary), terminal: Boolean(session.terminal),
    settingsAssistant: Boolean(session.settingsAssistant), projectOrigin: project?.path, extraFolders: project?.folders?.map(folder => folder.path) ?? [] });
}

/** Check source overlap before reserving writes. Preview uses the same checks without creating directories. */
export function createOutputResolver(current: () => {
  workspacePath: string | null | undefined; outputRoot?: string; dataDirectory: string; off: boolean;
  project(id: string): Parameters<typeof prepareSessionOutputFolder>[1]['project'];
  isRoot(path: string): boolean;
}) {
  return (session: Parameters<typeof prepareSessionOutputFolder>[0] & { projectId?: string }, engine: string, preview = false) => {
    const { project, isRoot, ...settings } = current();
    return prepareSessionOutputFolder(session, { ...settings, engine, preview,
      project: session.projectId ? project(session.projectId) : undefined, isChatFolderRoot: () => isRoot(session.projectPath) });
  };
}

/** Append output after extra project directories for engine input and main automatic approval without mutating stored folders. Return undefined if neither exists. */
export function runFoldersOf(execution: { folders?: string[]; outputFolder?: string } | undefined): string[] | undefined {
  if (!execution) return undefined;
  const list = [...(execution.folders ?? []), ...(execution.outputFolder ? [execution.outputFolder] : [])];
  return list.length ? list : undefined;
}

// Ignore original session output directories on turns copied into a branch.
export function ownOutputFolder(session: { id: string; createdAt: string; turns: ReadonlyArray<{ execution?: { outputFolder?: string } }> }, recorded?: string): string | undefined {
  const output = recorded ?? previousOutputFolder(session).previous;
  return output && basename(output) === basename(outputFolderPath('', session.id, session.createdAt)) ? output : undefined;
}

/**
 * Use this session's own output directory as delegation base for targets at or below it. Otherwise use the working directory.
 * Other sessions' outputs are absent from these turns and cannot serve as bases. delegationFolder checks link components and canonical paths against the selected base.
 * For a moved output directory, targets given through its link or at its real location both resolve to the real location.
 */
export function delegationBase(session: { id: string; createdAt: string; projectPath: string; turns: ReadonlyArray<{ execution?: { outputFolder?: string } }> }, target: string, dataDirectory: string): { base: string; target: string } {
  const output = ownOutputFolder(session);
  if (!output) return { base: session.projectPath, target };
  const base = linkedOutputFolder(output, dataDirectory) ?? output;
  if (withinPath(base, target, true)) return { base, target };
  // Earlier turns recorded the link's place. Accept it only while it leads to the current output directory.
  for (const { execution } of session.turns) {
    const place = execution?.outputFolder && ownOutputFolder(session, execution.outputFolder);
    if (!place || !withinPath(place, target, true)) continue;
    const real = linkedOutputFolder(place, dataDirectory);
    if (real && samePath(real, base)) return { base, target: join(base, relative(place, target)) };
  }
  return { base: session.projectPath, target };
}

/**
 * Pass the most recent recorded output directory as previous to prepareOutputFolder to keep outputs together after settings changes. Return an empty object if absent.
 * Skip directories not named after this session, such as outputs of a branch's original.
 */
export function previousOutputFolder(session: { id: string; createdAt: string; turns: ReadonlyArray<{ execution?: { outputFolder?: string } }> }): { previous?: string } {
  const name = basename(outputFolderPath('', session.id, session.createdAt));
  for (let index = session.turns.length - 1; index >= 0; index--) {
    const folder = session.turns[index].execution?.outputFolder;
    if (folder && basename(folder) === name) return { previous: folder };
  }
  return {};
}
