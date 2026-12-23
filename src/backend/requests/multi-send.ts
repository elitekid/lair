// Send the same text to multiple split-pane conversations through injected functions and values.
// Staging belongs to no conversation. Copy into <data directory>/multi-send-staging and hard-link into target stores on send.
// The service routes directly outside domainRequests. Main-process-only stage-files envelopes enter through stageFiles.
import { mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Attachment, SentFrom, Session } from '../../shared/contracts';
import { SCREEN_CODES, WireError, wire, wireOf } from '../../shared/i18n/wire';
import type { MultiSendRequest, MultiSendResult, MultiSendTarget, MultiSendTargetResult, StagedFile } from '../../shared/requests/multi-send';
import { leanScope } from '../app-actions';
import { FileAccess } from '../files';
import { withinPath } from '../path-compare';
import { ATTACH_LIMIT_TEXT, ATTACH_LIMIT_WIRE, ATTACHMENTS_PER_REQUEST } from '../session-run';
import { identifier, message } from './common';

export interface MultiSendDeps {
  /** App data directory containing staging and host terminal copy directories. */
  dataDirectory: string;
  /** Writable conversation file store, temporary for temporary conversations. */
  writableFiles(sessionId: string): Promise<Pick<FileAccess, 'linkStaged' | 'copyStaged' | 'removeCopy'>>;
  session(id: string): Session | undefined;
  /** Call service handleRequest so each target undergoes normal send validation. */
  send(value: unknown, remote: boolean, tempVisible: boolean, sentFrom?: SentFrom): Promise<unknown>;
  /** Map request IDs to linked attachments. The service consults this before ordinary pending attachments. */
  shared: Map<string, Attachment[]>;
  /** Whether the request ID entered conversation requests, the queue or steers. */
  received(session: Session, requestId: string): boolean;
  closing(): boolean;
}

/** Main-process-only stage-files payload with local paths or pasted PNG bytes. */
export interface StageFilesInput { stageId: unknown; paths?: unknown; bytes?: unknown; name?: unknown }

const STAGING_FOLDER = 'multi-send-staging';
/** Maximum simultaneous host stages. Remove the oldest stage's files on overflow. */
const STAGES_MAX = 32;

/** Linking result with files only when a store was obtained, error on failure and toCopy for files requiring send-time copies. */
interface LinkedTarget { files?: Pick<FileAccess, 'linkStaged' | 'copyStaged' | 'removeCopy'>; linked: Attachment[]; toCopy: readonly Attachment[]; error?: unknown }

const view = (list: readonly Attachment[] | undefined): StagedFile[] => (list ?? []).map(file => ({ id: file.id, name: file.name, size: file.size }));

function failure(sessionId: string, error: unknown): MultiSendTargetResult {
  const code = (error as { code?: unknown } | null)?.code;
  const i18n = wireOf(error);
  return { sessionId, ok: false, message: message(error), ...(typeof code === 'string' && SCREEN_CODES.has(code) ? { code } : {}), ...(i18n ? { i18n } : {}) };
}

export function createMultiSendRequests(deps: MultiSendDeps) {
  const stageRoot = join(deps.dataDirectory, STAGING_FOLDER);
  const copiesRoot = join(deps.dataDirectory, 'remote', 'terminal-copies');
  /** Map stage IDs to uploaded files. Restart with an empty map and clear the directory. */
  const staged = new Map<string, Attachment[]>();
  // Remove prior staging directories once asynchronously after service creation. Create the store only after cleanup.
  const swept = rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
  let store: Promise<FileAccess> | undefined;
  const stageStore = (): Promise<FileAccess> => {
    store ??= (async () => {
      await swept;
      await mkdir(stageRoot, { recursive: true, mode: 0o700 });
      return new FileAccess(stageRoot, deps.dataDirectory);
    })().catch(error => { store = undefined; throw error; });
    return store;
  };

  function refuseClosing(): void {
    if (deps.closing()) throw new WireError(wire('wireRequests.service.appClosingNoNew'), '앱 종료를 준비하고 있어. 새 요청은 받지 않아.');
  }
  function stageId(value: unknown): string {
    if (typeof value !== 'string' || !identifier.test(value)) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
    return value;
  }
  function stageOf(id: string): Attachment[] {
    const list = staged.get(id);
    if (!list) throw new WireError(wire('wireRequests.service.multiSendStageMissing'), '보낼 파일 목록을 찾을 수 없어. 파일을 다시 올려 줘.');
    return list;
  }

  /** Add the copy to staging. If another call reached capacity meanwhile, discard the new copy and reject. */
  async function accept(id: string, files: FileAccess, added: Attachment[]): Promise<StagedFile[]> {
    const current = staged.get(id) ?? [];
    if (current.length + added.length > ATTACHMENTS_PER_REQUEST) {
      for (const file of added) await files.removeCopy(id, file.id, file.name, false).catch(() => undefined);
      throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
    }
    const next = [...current, ...added];
    const created = !staged.has(id);
    staged.set(id, next);
    // Evict oldest stages on overflow to prevent abandoned windows from accumulating files.
    if (created) {
      for (const oldest of [...staged.keys()]) {
        if (staged.size <= STAGES_MAX) break;
        if (oldest !== id) await clearStage(oldest);
      }
    }
    return view(next);
  }

  /** Remove a stage and its files for both multi-stage-clear and age-based cleanup. */
  async function clearStage(id: string): Promise<void> {
    const list = staged.get(id) ?? [];
    staged.delete(id);
    for (const [index, file] of list.entries()) await removeOne(id, file, index === list.length - 1);
  }

  async function addPaths(id: string, paths: string[]): Promise<StagedFile[]> {
    if (paths.length < 1 || (staged.get(id)?.length ?? 0) + paths.length > ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
    const files = await stageStore();
    return accept(id, files, await files.import(stageRoot, id, paths));
  }

  async function removeOne(id: string, file: Attachment, last: boolean): Promise<void> {
    const files = await stageStore();
    await files.removeCopy(id, file.id, file.name, last).catch(() => undefined);
  }

  /** Link one target's staged files into its store. Return failures in error and preserve completed links in linked without throwing. */
  async function linkOne(target: MultiSendTarget, list: readonly Attachment[]): Promise<LinkedTarget> {
    const linked: Attachment[] = [];
    if (!deps.session(target.sessionId)) return { linked, toCopy: [], error: new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.') };
    let files: Pick<FileAccess, 'linkStaged' | 'copyStaged' | 'removeCopy'>;
    try {
      files = await deps.writableFiles(target.sessionId);
    } catch (error) {
      return { linked, toCopy: [], error };
    }
    let toCopy: readonly Attachment[] = [];
    try {
      for (const [index, file] of list.entries()) {
        const link = await files.linkStaged(target.sessionId, file);
        if (!link) { toCopy = list.slice(index); break; }
        linked.push(link);
      }
    } catch (error) {
      return { files, linked, toCopy: [], error };
    }
    return { files, linked, toCopy };
  }

  /** After linking, use normal send for conversation targets or return paths only for CLI targets. Throw on failure. */
  async function sendOne(target: MultiSendTarget, prepared: LinkedTarget, text: string, remote: boolean, tempVisible: boolean, sentFrom?: SentFrom): Promise<MultiSendTargetResult> {
    if (prepared.error !== undefined) throw prepared.error;
    const { files, linked, toCopy } = prepared;
    // Copy files that could not be linked. Read-only source access allows concurrent sends and copies for other targets.
    if (files) for (const file of toCopy) linked.push(await files.copyStaged(target.sessionId, file));
    if (target.terminal) return { sessionId: target.sessionId, ok: true, paths: linked.map(file => file.path) };
    try {
      if (linked.length) deps.shared.set(target.requestId, linked);
      await leanScope.run(() => deps.send({ kind: 'send', sessionId: target.sessionId, requestId: target.requestId, text, attachmentIds: linked.map(file => file.id),
        ...(target.budgetSize ? { budgetSize: target.budgetSize } : {}) }, remote, tempVisible, sentFrom));
      return { sessionId: target.sessionId, ok: true };
    } finally { deps.shared.delete(target.requestId); }
  }

  /** Clean failed targets' links unless the request entered conversation history. Always remove failed CLI links. */
  async function cleanOne(target: MultiSendTarget, prepared: LinkedTarget): Promise<void> {
    const { files, linked } = prepared;
    if (!files) return;
    const current = deps.session(target.sessionId);
    if (target.terminal || !current || !deps.received(current, target.requestId)) {
      for (const file of linked) await files.removeCopy(target.sessionId, file.id, file.name, false).catch(() => undefined);
    }
  }

  return {
    /** Stage local paths or pasted PNGs through the main-process-only stage-files envelope. Return the entire stage. */
    async stageFiles(input: StageFilesInput): Promise<StagedFile[]> {
      refuseClosing();
      const id = stageId(input.stageId);
      if (input.bytes !== undefined) {
        if ((staged.get(id)?.length ?? 0) >= ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
        const files = await stageStore();
        return accept(id, files, [await files.importImage(stageRoot, id, input.bytes, input.name)]);
      }
      if (!Array.isArray(input.paths) || !input.paths.every(path => typeof path === 'string')) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
      return addPaths(id, input.paths as string[]);
    },

    async handle(request: MultiSendRequest, remote: boolean, tempVisible: boolean, sentFrom?: SentFrom): Promise<StagedFile[] | MultiSendResult> {
      refuseClosing();
      if (request.kind === 'multi-stage-add') {
        // Accept only remote or web terminal uploads whose resolved paths lie within the host copy directory.
        const root = await realpath(copiesRoot).catch(() => undefined);
        const real: string[] = [];
        for (const path of request.paths) {
          const resolved = await realpath(path).catch(() => undefined);
          if (!root || !resolved || !withinPath(root, resolved, false)) throw new WireError(wire('wireRequests.service.notAllowedRequest'), '허용되지 않은 요청이야.');
          real.push(resolved);
        }
        return addPaths(stageId(request.stageId), real);
      }
      if (request.kind === 'multi-stage-remove') {
        const list = stageOf(request.stageId);
        const file = list.find(item => item.id === request.attachmentId);
        if (!file) return view(list);
        const rest = list.filter(item => item !== file);
        staged.set(request.stageId, rest);
        await removeOne(request.stageId, file, rest.length === 0);
        return view(rest);
      }
      if (request.kind === 'multi-stage-clear') {
        await clearStage(request.stageId);
        return [];
      }
      const list = request.stageId === undefined ? [] : stageOf(request.stageId);
      // Creating and removing links changes inode ctime. Avoid overlapping these operations with attachment checks.
      // Finish all links before sending and clean up after all sends. Read-only copies can run concurrently during each target's send.
      const prepared: LinkedTarget[] = [];
      for (const target of request.targets) prepared.push(await linkOne(target, list));
      const settled = await Promise.allSettled(request.targets.map((target, index) => sendOne(target, prepared[index], request.text, remote, tempVisible, sentFrom)));
      for (const [index, outcome] of settled.entries()) {
        if (outcome.status === 'rejected') await cleanOne(request.targets[index], prepared[index]);
      }
      return { results: settled.map((outcome, index) => outcome.status === 'fulfilled' ? outcome.value : failure(request.targets[index].sessionId, outcome.reason)) };
    },
  };
}

export type MultiSendRequests = ReturnType<typeof createMultiSendRequests>;
