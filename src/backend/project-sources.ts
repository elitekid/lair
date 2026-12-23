import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DOC_LIMITS } from '../documents/types';
import { PROJECT_SOURCE_LIMIT, type DocKindView, type Project, type ProjectSourceList } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { samePath, withinPath } from './path-compare';
import type { ProjectSourceRecord } from './store';
import type { DomainHandlers } from './requests/types';

/**
 * Add project sources.
 * Receive only the required functions via deps, without the service object.
 */
export interface ProjectSourceAddDeps {
  /** Sources already added to this project. */
  readProjectSources(projectId: string): ProjectSourceRecord[];
  saveProjectSource(record: ProjectSourceRecord, options: { limit: number }): void;
  /** Determine document type by filename. */
  kindOf(name: string): string;
  /** File information with the path verified relative to the project directory. */
  fileInfo(root: string, path: string): Promise<{ path: string }>;
  checkedProject(path: string): string;
  projectSourceFolder(projectId: string, sourceId: string): string;
  kickProjectRead(record: ProjectSourceRecord): Promise<void>;
  changed(): void;
  projectSourceList(projectId: string, kick: boolean): Promise<ProjectSourceList>;
  /** App data directory containing temporary remote uploads under remote/uploads. */
  directory: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Internal input for adding an upload as a source. Only the remote gateway sends it on confirmation. */
export interface UploadedSource { file: string; name: string; uploadId: string }

export function createProjectSourceAdd(deps: ProjectSourceAddDeps) {
  // Track work by upload ID so retries after timeouts wait for the original operation. Remove on completion.
  const uploading = new Map<string, Promise<ProjectSourceList>>();
  // Checks shared by add and uploaded sources. Preserve wording alongside wire keys.
  function checkKind(name: string): void {
    if (deps.kindOf(name) === 'unsupported') throw new WireError(wire('wireWork.sources.unsupported'), '이 형식은 아직 읽지 않아. 프로젝트 자료로 넣지 않았어.');
  }
  function checkCount(existing: ProjectSourceRecord[]): void {
    if (existing.length >= PROJECT_SOURCE_LIMIT) throw new WireError(wire('wireWork.sources.limit', { limit: PROJECT_SOURCE_LIMIT }), `프로젝트 자료는 ${PROJECT_SOURCE_LIMIT}개까지 둘 수 있어. 안 쓰는 자료를 빼 줘.`);
  }
  async function checkRegularFile(real: string): Promise<void> {
    const info = await lstat(real);
    if (!info.isFile()) throw new WireError(wire('wireWork.sources.notFile'), '고른 것이 일반 파일이 아니야.');
    if (info.size > DOC_LIMITS.fileBytes) throw new WireError(wire('wireWork.sources.tooBig'), '100 MiB를 넘는 파일은 자료로 넣을 수 없어.');
  }

  /** Copy an external file into the source directory and register it. Remove the directory if registration fails. */
  async function addCopy(project: Project, id: string, real: string, name: string, now: string): Promise<ProjectSourceList> {
    const folder = deps.projectSourceFolder(project.id, id);
    const dest = join(folder, name);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    let record: ProjectSourceRecord;
    try {
      await copyFile(real, dest, fsConstants.COPYFILE_EXCL);
      await chmod(dest, 0o600).catch(() => undefined);
      record = { id, projectId: project.id, name, path: dest, mode: 'copy', from: name, kind: deps.kindOf(name) as DocKindView, addedAt: now };
      deps.saveProjectSource(record, { limit: PROJECT_SOURCE_LIMIT });
    } catch (error) { await rm(folder, { recursive: true, force: true }).catch(() => undefined); throw error; }
    void deps.kickProjectRead(record);
    deps.changed();
    return deps.projectSourceList(project.id, false);
  }

  async function add(project: Project, requested: string, remote: boolean): Promise<ProjectSourceList> {
    const root = deps.checkedProject(project.path);
    const real = await realpath(requested).catch(() => { throw new WireError(wire('wireWork.sources.notFound'), '고른 파일을 찾을 수 없어.'); });
    const name = basename(real).slice(0, 300);
    checkKind(name);
    const insideRoot = await realpath(root).catch(() => root);
    const inside = withinPath(insideRoot, real, false);
    // Only a local window may copy files from outside the project here. Remote uploads of external files are handled separately below.
    if (!inside && remote) throw new WireError(wire('wireWork.sources.outsideDesktopOnly'), '프로젝트 폴더 밖 파일은 이 컴퓨터의 Lair 창에서만 자료로 넣을 수 있어.');
    const existing = deps.readProjectSources(project.id);
    checkCount(existing);
    const id = randomUUID();
    const now = new Date().toISOString();
    if (!inside) {
      await checkRegularFile(real);
      return addCopy(project, id, real, name, now);
    }
    if (existing.some(item => item.mode === 'reference' && samePath(item.path, real))) throw new WireError(wire('wireWork.sources.alreadyAdded'), '이미 프로젝트 자료로 넣은 파일이야.');
    const info = await deps.fileInfo(insideRoot, real);
    // After reading, record size and modification time as observed at read time for change detection.
    const record: ProjectSourceRecord = { id, projectId: project.id, name, path: info.path, mode: 'reference', kind: deps.kindOf(name) as DocKindView, addedAt: now };
    deps.saveProjectSource(record, { limit: PROJECT_SOURCE_LIMIT });
    void deps.kickProjectRead(record);
    deps.changed();
    return deps.projectSourceList(project.id, false);
  }

  /**
   * Copy a web upload as a source. Use the upload ID as source ID to prevent duplicates on reconnect immediately after confirmation.
   * Verify file is a regular file under remote/uploads in the data directory even when supplied by the remote gateway.
   */
  async function addUploaded(project: Project, input: UploadedSource): Promise<ProjectSourceList> {
    const invalid = () => new WireError(wire('wireWork.sources.uploadInvalid'), '올린 파일을 자료로 넣을 수 없어. 다시 올려 줘.');
    const id = typeof input.uploadId === 'string' && UUID.test(input.uploadId) ? input.uploadId.toLowerCase() : '';
    if (!id || typeof input.file !== 'string' || typeof input.name !== 'string') throw invalid();
    const running = uploading.get(id);
    if (running) return running;
    const work = addUploadedOnce(project, input, id, invalid);
    uploading.set(id, work);
    try { return await work; } finally { uploading.delete(id); }
  }

  async function addUploadedOnce(project: Project, input: UploadedSource, id: string, invalid: () => WireError): Promise<ProjectSourceList> {
    const existing = deps.readProjectSources(project.id);
    // On repeated confirmation, return the existing list if the source is already registered.
    if (existing.some(item => item.id === id)) return deps.projectSourceList(project.id, false);
    const uploads = await realpath(join(deps.directory, 'remote', 'uploads')).catch(() => { throw invalid(); });
    const linked = await lstat(input.file).catch(() => { throw invalid(); });
    if (!linked.isFile()) throw invalid();
    const real = await realpath(input.file).catch(() => { throw invalid(); });
    if (!withinPath(uploads, real, false) || basename(dirname(real)) !== id) throw invalid();
    const name = basename(input.name).slice(0, 300);
    if (!name || name.startsWith('.')) throw invalid();
    checkKind(name);
    checkCount(existing);
    await checkRegularFile(real);
    // Recreate orphan directories left by interruptions before registration. Concurrent work for the same ID was coalesced above.
    await rm(deps.projectSourceFolder(project.id, id), { recursive: true, force: true });
    return addCopy(project, id, real, name, new Date().toISOString());
  }

  return { add, addUploaded };
}

export type ProjectSourceAdd = ReturnType<typeof createProjectSourceAdd>;

export type SourceKind = 'source-add-upload';

/** Internal request table excluded from AppRequest and request policy so devices cannot send it directly. Only the remote gateway sends it on upload confirmation. */
export function sourceHandlers(sources: ProjectSourceAdd, project: (projectId: string) => Project | undefined): DomainHandlers<SourceKind> {
  return {
    'source-add-upload': request => {
      const found = typeof request.projectId === 'string' ? project(request.projectId) : undefined;
      if (!found) throw new WireError(wire('wireWork.sources.projectMissing'), '프로젝트를 찾을 수 없어.');
      return sources.addUploaded(found, { file: request.file as string, name: request.name as string, uploadId: request.uploadId as string });
    },
  };
}
