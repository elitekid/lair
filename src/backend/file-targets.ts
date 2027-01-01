import { existsSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { wire, WireError, wireOf } from '../shared/i18n/wire';
import type { Attachment, FileInfo, FilePreview, Session, ThumbnailSource, Turn } from '../shared/contracts';
import { noFolderPath } from './no-folder';
import { queueOf } from './live-copies';
import { attachmentBaseNative, replySourceNative, replyBaseNative, targetRouteNative, targetResultAbsoluteNative, targetMediaNative } from './checkpoint-native';
import { outputFolderPath, ownOutputFolder } from './output-folder';
import { samePath, withinPath } from './path-compare';
import { entersOtherOutput, followOutputLink, replyImageElsewhere, replyPathAbsolute, replyPathGate, replyPathRoots } from './reply-paths';
import { folderEntry, folderPreview, locateCache, locateReplyPath, missingFilePreview, openableFolder, pathExists, throughFolderLinks, type LocateCache } from './reply-locate';
import { identifier } from './requests/common';
import type { KeptFiles } from './store';
import { generatedImagesRoot, resolveReplyImage, systemTopLink, type FileAccess } from './files';

/** Reject missing workspaces. Preserve the message and use no-workspace for UI and lock guidance. */
export const noWorkspaceError = (): WireError => new WireError(wire('wireWork.workspace.noneChosen'), '먼저 앱에서 사용할 작업 폴더를 선택하고 확인해 줘.', 'no-workspace');

/**
 * Resolved file target. Open via fileRoot(file) when root is absent.
 * svgCandidate flags a possible SVG reply image requiring a full read for thumbnail and preview detection.
 */
export interface ResolvedFileTarget { sessionId: string | null; file: Attachment | { path: string }; root?: string; bytes?: true; svgCandidate?: true }

/** Only the service data needed to resolve file targets. */
export interface FileTargetDeps {
  workspacePath(): string | null;
  /** Configured output location, if any. */
  outputRoot(): string | undefined;
  session(id: string): Session | undefined;
  kept(id: string): KeptFiles | undefined;
  checkedProject(path: string): string;
  dataDir(): string;
  codexHome(turn: Turn): string;
  fillTurn(session: Session, turn: Turn): void;
  replyPathOf(session: Session, delegationId: unknown, turnId: string, replyPath: unknown): string;
  /** Select a child conversation when searching alternate locations for a file mentioned in a reply. */
  sessionList(): Iterable<Session>;
  projectSourceTarget(value: object): Promise<ResolvedFileTarget>;
  copyRecorded(sessionId: string, attachmentId: string): boolean;
  describeCopy(sessionId: string, attachmentId: string): Promise<Attachment>;
  files(sessionId: string | null): FileAccess;
  fileRoot(file: Attachment | { path: string }): string;
  closing(): boolean;
}

/** Until an app workspace is selected, use the conversation's neutral folder only for attachments in folderless conversations. */
export function attachmentRoot(deps: Pick<FileTargetDeps, 'workspacePath' | 'session' | 'dataDir'>, sessionId: string): string {
  const root = deps.workspacePath();
  const base = attachmentBaseNative(!!root, !root && !!deps.session(sessionId)?.noFolder);
  if (base === 1) return root!;
  if (base === 0) throw noWorkspaceError();
  return noFolderPath(deps.dataDir(), sessionId);
}

function routeOf(deps: FileTargetDeps, value: unknown, resolved: boolean, view: boolean, copy: boolean) {
  const objectValue = value !== null && typeof value === 'object';
  const v = (objectValue ? value : {}) as Record<string, unknown>;
  const text = (field: unknown) => typeof field === 'string' ? field : '';
  const id = text(v.sessionId);
  const session = id ? deps.session(id) : undefined;
  const kept = id && !session ? deps.kept(id) : undefined;
  const attachment = 'attachmentId' in v;
  const workspace = session?.noFolder && attachment && deps.workspacePath();
  // Input order for paths.pruv target_route. Field presence and string validity are separate checks.
  const flags = (objectValue ? 1 : 0) | (resolved ? 2 : 0) | ('projectId' in v ? 4 : 0) | (v.loose === true ? 8 : 0)
    | ('workspacePath' in v ? 16 : 0) | (v.turnId !== undefined ? 32 : 0) | (attachment ? 64 : 0)
    | ('generatedPath' in v ? 128 : 0) | ('replyImage' in v ? 256 : 0) | ('replyPath' in v ? 512 : 0)
    | (v.delegationId ? 1024 : 0) | (view ? 2048 : 0) | (copy ? 4096 : 0) | (session ? 8192 : 0)
    | (kept ? 16384 : 0) | (session?.noFolder ? 32768 : 0) | (workspace ? 65536 : 0)
    | (identifier.test(id) ? 131072 : 0) | (identifier.test(text(v.turnId)) ? 262144 : 0)
    | (identifier.test(text(v.attachmentId)) ? 524288 : 0) | (identifier.test(text(v.transferPackage)) ? 1048576 : 0);
  const route = targetRouteNative(flags, text(v.workspacePath));
  return { route, session, kept };
}

/** Resolve only the links Lair trusts: an OS top-level link and a chat output folder moved elsewhere. Any other link is refused when opening. */
const openablePath = (deps: Pick<FileTargetDeps, 'workspacePath' | 'outputRoot' | 'sessionList'>, path: string): string => followOutputLink(systemTopLink(path), folder => {
  if ([deps.workspacePath(), deps.outputRoot()].some(root => root && samePath(dirname(dirname(folder)), root))) return true;
  // Folders in an earlier location are recognized by the conversation they are named after.
  for (const session of deps.sessionList()) if (basename(outputFolderPath('', session.id, session.createdAt)) === basename(folder)) return true;
  return false;
});

/** copy is true only when saving a copy (file info lookup then save). Allow reply images for this flow as well as previews. */
export function fileTarget(deps: FileTargetDeps, value: unknown, view = false, copy = false): ResolvedFileTarget {
  return openTarget(deps, value, routeOf(deps, value, false, view, copy));
}

function openTarget(deps: FileTargetDeps, value: unknown, { route, session, kept }: ReturnType<typeof routeOf>): ResolvedFileTarget {
  const target = value as Record<string, string>;
  if (route.kind === 0) throw new WireError(wire('wireExtra.files.openCheckFile'), '열 파일을 확인해 줘.');
  if (route.kind === 3) {
    const root = join(deps.dataDir(), 'transfer', 'out');
    return { sessionId: null, file: { path: join(root, target.transferPackage) }, root, bytes: true };
  }
  if (route.kind === 4 || route.kind === 11) {
    // For workspace files in the library, recheck at open that the file is regular and inside the work root or a trusted registered project. Check links and path swaps again.
    const path = target.workspacePath;
    if (route.kind === 11) throw new WireError(wire('wireExtra.files.openCheckPath'), '열 파일의 경로를 확인해 줘.');
    if (!deps.workspacePath()) throw noWorkspaceError();
    return { sessionId: null, file: { path } };
  }
  if (route.kind === 12) throw new WireError(wire('wireExtra.files.badRequestNumber'), '파일 요청 번호가 올바르지 않아.');
  const context = route.context;
  if (!session) {
    // Open attachment copies retained after conversation deletion from the library's unused files view.
    if (context === 1 || !kept) throw new WireError(wire('wireExtra.files.conversationMissing'), '대화를 찾을 수 없어.');
    if (context === 2) throw new WireError(wire('wireExtra.files.badAttachmentNumber'), '첨부 번호가 올바르지 않아.');
    const file = kept.files.find(file => file.id === target.attachmentId);
    if (!file) throw new WireError(wire('wireExtra.files.keptCopyMissing'), '남겨 둔 첨부 사본을 찾을 수 없어.');
    return { sessionId: target.sessionId, file };
  }
  const neutralAttachment = context === 4;
  if (!neutralAttachment) deps.checkedProject(session.projectPath);
  const turn = target.turnId ? session.turns.find(turn => turn.id === target.turnId) : undefined;
  if (route.missingTurn && !turn) throw new WireError(wire('wireExtra.files.requestMissing'), '파일이 연결된 요청을 찾을 수 없어.');
  if (route.kind === 5) {
    if (!route.validId) throw new WireError(wire('wireExtra.files.badAttachmentNumber'), '첨부 번호가 올바르지 않아.');
    // Without a request ID, search outgoing attachments first, then queued request attachments.
    const matches = (file: Attachment) => file.id === target.attachmentId;
    let file = turn ? turn.attachments?.find(matches)
      : session.pendingAttachments?.find(matches) ?? session.excludedScenes?.find(matches);
    if (!file) {
      for (const item of (turn ? turn.steers : queueOf(session)) ?? []) {
        file = item.attachments?.find(matches);
        if (file) break;
      }
    }
    if (!file) throw new WireError(wire('wireExtra.files.attachmentMissing'), '이 요청의 첨부를 찾을 수 없어.');
    if (neutralAttachment) return { sessionId: session.id, file, root: noFolderPath(deps.dataDir(), session.id) };
    return { sessionId: session.id, file };
  }
  if (route.kind === 6) {
    // Allow only this request's generated images. Open under the real generated_images directory in that Codex home, outside the workspace root logic.
    const found = turn?.generated?.find(item => item.path === target.generatedPath);
    if (!turn || !found) throw new WireError(wire('wireExtra.files.notMadeImage'), '이 요청에서 만든 그림이 아니야.');
    const root = generatedImagesRoot(deps.codexHome(turn));
    if (!root) throw new WireError(wire('wireExtra.files.codexImageFolder'), 'Codex 그림 폴더를 열 수 없어.');
    return { sessionId: session.id, file: { path: found.path }, root, bytes: true };
  }
  if (route.kind === 7) {
    // Allow reply images only for previews, thumbnails and saved copies via resolveReplyImage. Allow saving copies even outside the workspace. Reject attachments.
    if (route.denied) throw new Error('답 안 그림은 미리보기나 사본 저장으로만 열 수 있습니다.');
    if (!turn) throw new WireError(wire('wireExtra.files.requestMissing'), '파일이 연결된 요청을 찾을 수 없어.');
    const project = turn.execution?.projectPath ?? session.projectPath;
    const found = resolveReplyImage(project, target.replyImage, deps.dataDir(),
      (abs, src) => openablePath(deps, replyImageElsewhere(abs, project, src, session, turn, () => replyPathRoots(session, deps.sessionList()), () => {
        if (!replySourceNative(src, typeof target.replyImage === 'string' ? target.replyImage : '')) return false;
        if (!turn.activity) deps.fillTurn(session, turn);
        return turn.activity?.some(entry => entry.status === 'completed' && entry.imagePath === src) ?? false;
      })));
    return { sessionId: session.id, file: { path: found.path }, root: found.root, bytes: true, ...(found.svg ? { svgCandidate: true as const } : {}) };
  }
  // Reply paths search folders, so only resolvedTarget answers them.
  if (route.kind === 8) throw new WireError(wire('wireExtra.files.openCheckFile'));
  // Also allow non-deleted files changed in the request checkpoint beyond engine-reported results. Recheck workspace boundaries and reject links at open.
  const path = target.resultPath;
  const found = typeof path === 'string' && (turn?.resultFiles?.some(file => file.path === path)
    || turn?.checkpoint?.files?.some(file => file.kind !== 'deleted' && file.path === path));
  if (!found) throw new WireError(wire('wireExtra.files.notResultFile'), '이 요청에 연결된 결과 파일이 아니야.');
  // Engines may report external results via OS-provided top-level links like macOS /tmp. Resolve only that level and a moved output folder as for reply images.
  // Continue to reject links in lower components or the file itself when opening.
  return { sessionId: session.id, file: { path: targetResultAbsoluteNative(path) ? openablePath(deps, path) : path }, bytes: true };
}

/** Turns that may name the folder of a short path, newest first. Bounded because old replies are read from storage; folders are often named early. */
const mentionTurns = (turns: readonly Turn[]): Turn[] => turns.length > 220 ? [...turns.slice(-200).reverse(), ...turns.slice(0, 20)] : [...turns].reverse();

/** Likewise allow reply paths only for previews, thumbnails and copies. Reject attachments. */
async function replyPathTarget(deps: FileTargetDeps, value: unknown, { route, session }: ReturnType<typeof routeOf>, cache: LocateCache): Promise<ResolvedFileTarget> {
  const target = value as Record<string, string>;
  if (route.denied) throw new Error('답에 적힌 경로는 미리보기나 사본 저장으로만 열 수 있습니다.');
  if (!session) throw new WireError(wire('wireExtra.files.conversationMissing'), '대화를 찾을 수 없어.');
  deps.checkedProject(session.projectPath);
  const turn = target.turnId ? session.turns.find(turn => turn.id === target.turnId) : undefined;
  if (!turn && !route.delegate) throw new WireError(wire('wireExtra.files.requestMissing'), '파일이 연결된 요청을 찾을 수 없어.');
  if (turn && !route.delegate) deps.fillTurn(session, turn); // Reply paths read activity, so populate partial turns.
  const project = turn?.execution?.projectPath ?? session.projectPath;
  const found = route.delegate || !turn ? deps.replyPathOf(session, target.delegationId, target.turnId, target.replyPath) : replyPathAbsolute(turn, target.replyPath, project);
  // If missing in the workspace, search child worktrees and delegation copies. Prioritize the corresponding folder and copy for delegation result cards.
  const own = route.delegate ? session.delegations?.find(entry => entry.id === target.delegationId) : undefined;
  const base = own?.directory && replyBaseNative(relative(own.directory, found)) ? own.directory : project;
  const gate = replyPathGate(found, base, target.replyPath, session, own ? undefined : turn, () => {
    const list = replyPathRoots(session, deps.sessionList(), own?.id);
    return base === project ? list : [...list, project];
  });
  const key = `${session.id} ${target.turnId} ${own?.id ?? ''}`;
  const abs = await locateReplyPath(found, gate, { project: base, answer: { key, texts: () => {
    if (turn) deps.fillTurn(session, turn);
    return [own?.result ?? '', turn?.reply ?? ''];
  } }, real: folder => throughFolderLinks(folder, deps.dataDir()), mentioned: [
    { key, texts: () => {
      if (turn) deps.fillTurn(session, turn);
      return [own?.result ?? '', turn?.reply ?? '', turn?.prompt ?? '', ...(turn?.resultFiles ?? []).map(file => file.path),
        ...(turn?.activity ?? []).flatMap(entry => [...(entry.readPaths ?? []), entry.title, entry.detail ?? ''])];
    } },
    { key: session.id, texts: () => mentionTurns(session.turns)
      .flatMap(other => [other.reply, other.prompt, ...(other.resultFiles ?? []).map(file => file.path)]) },
  ] }, cache);
  if (abs === null) throw new WireError(wire('wireExtra.files.replyPathAmbiguous'), '같은 이름의 파일이 여러 곳에 있어 하나로 정하지 못했어.');
  if (!await pathExists(cache, abs)) throw new WireError(wire('wireExtra.files.replyPathMissing', { path: abs }), `답에 적힌 파일을 찾지 못했어: ${abs}`, 'file-missing');
  // Replies often use OS-provided top-level links such as /tmp and /var on macOS. Resolve only that first level and a moved output folder.
  // Linked folders above the file are followed to their real location. A link at the file itself is rejected when opening.
  const opened = openablePath(deps, abs);
  const path = await throughFolderLinks(opened, deps.dataDir());
  if (path !== opened && gate.foreign?.(path)) throw new WireError(wire('wireExtra.files.replyPathOtherChat'), '다른 대화의 결과 파일이라 열지 않았어. 답에 전체 경로가 적힌 링크만 열 수 있어.');
  const { entries, insideOnly } = value as { entries?: unknown; insideOnly?: unknown };
  if (entries === undefined) return { sessionId: session.id, file: { path }, bytes: true };
  // A caller limited to the workspace gets one answer for every item of an outside folder, so names there cannot be probed.
  if (insideOnly === true && outsideFolder(deps, path)) throw new WireError(wire('wireRemote.refuse.outsideFilesOff'), '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.');
  // An item picked from the listing of the written folder. The file checks that follow judge it like any other reply path.
  const inner = await folderEntry(path, entries, deps.dataDir());
  if (entersOtherOutput(path, inner, ownOutputFolder(session, turn?.execution?.outputFolder))) {
    throw new WireError(wire('wireExtra.files.replyPathOtherChat'), '다른 대화의 결과 파일이라 열지 않았어. 답에 전체 경로가 적힌 링크만 열 수 있어.');
  }
  return { sessionId: session.id, file: { path: inner }, bytes: true };
}

/**
 * Validate untracked copies in place and create attachment records. Otherwise follow fileTarget.
 * Reject attempts to open tracked copies as untracked.
 */
export async function resolvedTarget(deps: FileTargetDeps, value: unknown, view = false, copy = false, cache: LocateCache = locateCache()): Promise<ResolvedFileTarget> {
  const plan = routeOf(deps, value, true, view, copy);
  const { route } = plan;
  if (route.kind === 1) return deps.projectSourceTarget(value as object);
  if (route.kind === 8) return replyPathTarget(deps, value, plan, cache);
  if (route.kind !== 2) return openTarget(deps, value, plan);
  const target = value as { sessionId: string; attachmentId: string };
  if (deps.copyRecorded(target.sessionId, target.attachmentId)) throw new WireError(wire('wireExtra.files.recordedCopy'), '기록이 있는 사본이야. 목록을 새로 고친 뒤 다시 열어 줘.');
  return { sessionId: target.sessionId, file: await deps.describeCopy(target.sessionId, target.attachmentId) };
}

function media(value: unknown, preview: boolean, name = '', svg = false, bytes = false, requested = false) {
  const v = value && typeof value === 'object' ? value : {};
  return targetMediaNative({ image: 'generatedPath' in v || 'replyImage' in v, named: 'resultPath' in v || 'attachmentId' in v,
    name, svg, bytes, requested, preview });
}

/** The same boundary as opening a file, so a connected computer refuses names from folders whose files it may not open. */
export const outsideFolder = (deps: Pick<FileTargetDeps, 'workspacePath' | 'fileRoot'>, folder: string): boolean =>
  !deps.workspacePath() || !withinPath(deps.fileRoot({ path: join(folder, 'file') }), folder);

export async function previewFile(deps: FileTargetDeps, value: unknown): Promise<FilePreview> {
  let resolved: ResolvedFileTarget;
  try { resolved = await resolvedTarget(deps, value, true); } catch (error) {
    // A path link stays on screen after its file is removed. Show what is left of its folder.
    const text = wireOf(error);
    const gone = text?.key === 'wireExtra.files.replyPathMissing' ? await missingFilePreview(String(text.args?.path ?? ''), deps.dataDir(),
      folder => outsideFolder(deps, folder)) : undefined;
    if (gone) return gone;
    throw error;
  }
  const { sessionId, file, root, svgCandidate } = resolved;
  // Only written reply paths show folders.
  if (value && typeof value === 'object' && 'replyPath' in value && await openableFolder(file.path, deps.dataDir())) {
    return folderPreview(file.path, deps.dataDir(), folder => outsideFolder(deps, folder));
  }
  const preview = await deps.files(sessionId).preview(root ?? deps.fileRoot(file), sessionId, file, svgCandidate === true);
  // Refuse generated or reply image targets that are no longer images after the header check.
  if (media(value, preview.kind === 'image').reject) throw new WireError(wire('wireExtra.files.notImage'), '그림 파일이 아니야.');
  return preview;
}

export async function fileInfo(deps: FileTargetDeps, value: unknown): Promise<FileInfo> {
  if (deps.closing()) throw new WireError(wire('wireExtra.files.closing'), '앱 종료를 준비하고 있어.');
  // Saving a copy starts with this lookup, so allow reply images after the same resolveReplyImage checks.
  const { sessionId, file, root } = await resolvedTarget(deps, value, false, true);
  return deps.files(sessionId).info(root ?? deps.fileRoot(file), sessionId, file);
}

/** Return only the thumbnail source path validated as for file info and the type detected from header bytes. */
export async function thumbnailSource(deps: FileTargetDeps, value: unknown, imageBytes = false): Promise<ThumbnailSource> {
  if (deps.closing()) throw new WireError(wire('wireExtra.files.closing'), '앱 종료를 준비하고 있어.');
  const resolved = await resolvedTarget(deps, value, true);
  const { sessionId, file, root, bytes } = resolved;
  // Treat .svg results and attachments as SVG candidates only for thumbnails. Leave previews unchanged. files enforces size limits on the same handle.
  const plan = media(value, true, 'name' in file ? file.name : basename(file.path), resolved.svgCandidate, bytes, imageBytes);
  // Read entire SVG candidates for detection only on explicit byte requests (desktop thumbnail cache misses).
  // A missing thumbnail source is an expected rejection.
  const source = await deps.files(sessionId).thumbnailSource(root ?? deps.fileRoot(file), sessionId, file, plan.readBytes, plan.candidate,
    plan.byName ? { svgByName: true } : plan.explicit ? { explicitBytes: true } : {}).catch((error: unknown) => {
    const text = wireOf(error);
    throw text?.key === 'wireWork.file.missing' ? new WireError(text, (error as Error).message, 'file-missing') : error;
  });
  if (media(value, source.media === 'image').reject) throw new WireError(wire('wireExtra.files.notImage'), '그림 파일이 아니야.');
  return source;
}

/** Write working files from changes and project views using the instruction editor's safe overwrite. Track conflict-free writes as app versions. */
export function createWorkFileWriter(files: Pick<FileAccess, 'writeRuleFile'>, recordAppWrite: (path: string, version: string | undefined) => Promise<void>) {
  return async (path: string, version: string, text: string) => {
    const result = await files.writeRuleFile(path, version, text, 'file');
    if (!result.conflict) await recordAppWrite(path, result.view.version);
    return { conflict: result.conflict, ...(result.view.version ? { version: result.view.version } : {}) };
  };
}
