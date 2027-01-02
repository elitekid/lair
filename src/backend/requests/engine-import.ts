// List external terminal engine sources and conversations and open them in Lair.
// Inject only EngineImportDeps. Accept registered source IDs and read within those sources without path input.
// src/host/request-gate.ts limits access to local UI and full-access remote clients.
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { threadSlot } from '../../logic/records';
import type { SentFrom, Session, Turn } from '../../shared/contracts';
import type { EngineImportEngine, EngineImportListResult, EngineImportOpenRequest, EngineImportOpenResult, EngineImportSourcesResult, ExternalThread } from '../../shared/engine-import';
import type { EngineThread } from '../../shared/engine-thread';
import { WireError, wire } from '../../shared/i18n/wire';
import {
  EngineImportError, IMPORT_LIMITS, copyGrokSession as copySession, findSource, grokLoadCheck, importSources, listExternal,
  makeCodexRunDeps, readExternal, boundSessionIndex,
  type ImportReadOptions, type ImportSource, type ImportSourceDeps,
} from '../engine-import';
import { accountHome } from '../accounts';
import { agyHomeOf } from '../agy-home';
import { locateAcp } from '../engine-locate';
import { DEFAULT_ACCOUNT } from '../role-policy-resolve';
import { isPublicEngine } from '../../logic/engines';
import { assertPublicEngine } from '../engine-switch';
import type { ImportedThreads } from '../store-live';
import type { AppRequestHandlers } from './types';

export type EngineImportKind = 'engine-import-sources' | 'engine-import-list' | 'engine-import-open';

/** Populate the imported requests and return bindings and origin for the same save. */
export interface EngineImportSeed {
  engine: EngineImportEngine;
  account?: string;
  model: string;
  folder: string;
  fill(session: Session): ImportedThreads;
}

/** Call service-supplied arrow functions on demand. */
export interface EngineImportDeps extends ImportSourceDeps {
  /** Additional Grok accounts. */
  grokAccounts(): Array<{ id: string; name: string }>;
  /** Iterate sessions.values() without copying. */
  sessionList(): Iterable<Session>;
  /** Check store.isTemporary. */
  isTemporary(id: string): boolean;
  /** Validate the workspace like checkedProject. Return its real path or throw outside scope. */
  checkFolder(path: string): string;
  /** Use wanted if listed for the engine and account, otherwise the default model. */
  modelFor(engine: EngineImportEngine, account: string | undefined, wanted?: string): string;
  /** Create and save a conversation from the seed and return its ID. */
  createImported(seed: EngineImportSeed): string;
  /** Create and return this launch's temporary root for OpenCode exports. */
  tempRoot(): Promise<string>;
  /** Target or default Grok account's GROK_HOME, executable and environment for copy verification. Throw if the executable is missing. */
  grokHomeFor(account?: string): Promise<{ home: string; binary: string; env: NodeJS.ProcessEnv }>;
}

/** Convert EngineImportError codes and timeouts to localized errors. Rethrow other errors unchanged. */
function importFailure(error: unknown): never {
  if ((error as Error | undefined)?.name === 'AbortError') throw new WireError(wire('wireWork.engineImport.timeout'), '터미널 대화를 읽는 데 시간이 너무 오래 걸렸어.');
  if (error instanceof EngineImportError) {
    switch (error.code) {
      case 'not-found': throw new WireError(wire('wireWork.engineImport.notFound'), '터미널 대화를 찾을 수 없어.');
      case 'codex-unsupported': throw new WireError(wire('wireWork.engineImport.codexUnsupported'), '이 Codex 버전은 외부 대화 읽기를 지원하지 않아.');
      case 'grok-exists': throw new WireError(wire('wireWork.engineImport.grokExists'), 'Lair 의 Grok 폴더에 같은 번호의 대화가 이미 있어.');
      case 'grok-load-failed': throw new WireError(wire('wireWork.engineImport.grokLoadFailed'), '복사한 Grok 대화를 열지 못했어.');
      case 'timeout': throw new WireError(wire('wireWork.engineImport.timeout'), '터미널 대화를 읽는 데 시간이 너무 오래 걸렸어.');
      case 'engine-missing': throw new WireError(wire('wireWork.engineImport.engineMissing'), '이 엔진을 찾을 수 없어.');
      case 'read-failed': throw new WireError(wire('wireWork.engineImport.readFailed'), '터미널 대화 기록을 읽지 못했어.');
    }
  }
  throw error;
}

/** Limit each read or check to 20 seconds. The caller maps errors through importFailure. */
async function timed<T>(work: (signal: AbortSignal) => Promise<T>, cancel?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const onCancel = (): void => controller.abort();
  if (cancel?.aborted) controller.abort(); else cancel?.addEventListener('abort', onCancel, { once: true });
  const timer = setTimeout(() => controller.abort(), IMPORT_LIMITS.rpcMs);
  try { return await work(controller.signal); } finally { clearTimeout(timer); cancel?.removeEventListener('abort', onCancel); }
}

function sourceOf(deps: EngineImportDeps, source: string): ImportSource {
  const found = findSource(importSources(deps), source);
  if (!found) throw new WireError(wire('wireWork.engineImport.sourceUnknown'), '고를 수 없는 출처야.');
  return found;
}

function folderOf(deps: EngineImportDeps, folder: string): string {
  try { return deps.checkFolder(folder); } catch (error) {
    throw new WireError(wire('wireWork.engineImport.folder'), error instanceof Error ? error.message : '이 폴더는 쓸 수 없어.');
  }
}

/** Use the source owner for Claude and Codex, or the selected target account for Grok and agy, falling back to default. */
function accountOf(deps: EngineImportDeps, source: ImportSource, target: string | undefined): string | undefined {
  if (source.engine !== 'grok' && source.engine !== 'agy') return source.account;
  if (!target || target === DEFAULT_ACCOUNT) return undefined;
  if (!(source.engine === 'agy' ? deps.accounts('agy') : deps.grokAccounts()).some(account => account.id === target)) throw new WireError(wire('wireWork.engineImport.accountUnknown'), '고른 계정을 찾을 수 없어.');
  return target;
}

/** Set withBinary only for OpenCode export reads when opening. Leave a missing binary unset so reads report engine-missing. */
async function readOptions(deps: EngineImportDeps, source: ImportSource, signal: AbortSignal, withBinary = false): Promise<ImportReadOptions> {
  const opencode = source.engine === 'opencode' && withBinary ? (await locateAcp('opencode')).binary : undefined;
  return { signal, env: deps.env, ...(source.engine === 'codex' ? { codex: await makeCodexRunDeps(source, deps.dataDir) } : {}), ...(opencode ? { opencode: { binary: opencode, tempRoot: await deps.tempRoot() } } : {}) };
}

/** Convert the first request to plain title text by stripping Markdown fences, headings, quotes, lists, emphasis, inline code and links. */
function plainTitle(text: string): string {
  return text.slice(0, 1000).split('\n').filter(row => !/^\s*(```|~~~)/.test(row)).map(row => row
    .replace(/^\s*#{1,6}\s+/, '').replace(/^\s*>\s?/, '').replace(/^\s*[-*+]\s+(\[[ xX]\]\s+)?/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/(^|[\s(])([*_])([^*_\s][^*_]*?)\2(?=$|[\s).,!?])/g, '$1$3')
    .replace(/`+([^`]*)`+/g, '$1')).join(' ');
}

/** Handlers by kind. inputs/engine-import.ts validates text length, absolute paths and modes. */
export function engineImportHandlers(deps: EngineImportDeps): AppRequestHandlers<EngineImportKind> & { readonly 'engine-import-open': (request: EngineImportOpenRequest, remote: boolean, tempVisible: boolean, caller?: SentFrom, cancel?: AbortSignal) => Promise<EngineImportOpenResult> } {
  /** Track active opens by engine and external ID to prevent simultaneous opens of the same conversation. */
  const opening = new Set<string>();
  return {
    'engine-import-sources': (): EngineImportSourcesResult => ({
      // Omit home paths. Use account names as labels and leave default sources blank for UI localization.
      // Omit sources outside PUBLIC_ENGINE_IDS for this build.
      sources: importSources(deps).filter(entry => isPublicEngine(entry.engine)).map(entry => ({ source: entry.source, engine: entry.engine, ...(entry.account ? { account: entry.account } : {}),
        label: entry.kind === 'account' ? entry.accountName ?? '' : '' })),
    }),
    'engine-import-list': async (request): Promise<EngineImportListResult> => {
      const source = sourceOf(deps, request.source);
      const folder = folderOf(deps, request.folder);
      try {
        const items = await timed(async signal => listExternal(source, folder, await readOptions(deps, source, signal)));
        const bindings = boundSessionIndex(deps.sessionList(), deps.isTemporary);
        const titles = new Map<string, string>();
        for (const session of deps.sessionList()) titles.set(session.id, session.title);
        return { items: items.map(item => {
          const bound = bindings.get(`${source.engine}:${item.thread}`);
          // Use linked Lair titles because engine history often starts with app context that obscures the request.
          const title = bound ? titles.get(bound) || item.title : item.title;
          return { thread: item.thread, title, ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
            ...(item.size !== undefined ? { size: item.size } : {}), ...(item.messages !== undefined ? { messages: item.messages } : {}),
            ...(item.path !== undefined ? { path: item.path } : {}), ...(bound ? { boundSessionId: bound } : {}), ...(item.maybeOpen ? { maybeOpen: true as const } : {}) };
        }) };
      } catch (error) { return importFailure(error); }
    },
    'engine-import-open': async (request, _remote, _tempVisible, _caller, cancel?: AbortSignal): Promise<EngineImportOpenResult> => {
      const source = sourceOf(deps, request.source);
      const folder = folderOf(deps, request.folder);
      const engine = source.engine;
      assertPublicEngine(engine);
      // Resume the same ID only for public default Claude and Codex sources. Apply the same approval and consent checks to AI and human actions.
      if (request.mode === 'same') {
        if (engine === 'grok' || engine === 'agy' || source.kind !== 'home') throw new WireError(wire('wireWork.engineImport.sameRefused'), '원래 대화에 그대로 이어 쓰기는 기본 Claude·Codex 에서만 돼.');
      }
      const account = accountOf(deps, source, request.targetAccount);
      const key = `${engine}:${request.thread}`;
      const known = boundSessionIndex(deps.sessionList(), deps.isTemporary, key).get(key);
      if (known) return { sessionId: known, existing: true };
      if (opening.has(key)) throw new WireError(wire('wireWork.engineImport.busy'), '같은 터미널 대화를 이미 여는 중이야.');
      opening.add(key);
      let copied: Awaited<ReturnType<typeof copySession>> | undefined;
      try {
        const external = await timed(async signal => readExternal(source, folder, request.thread, await readOptions(deps, source, signal, true)), cancel);
        if (engine === 'agy') {
          const home = account ? accountHome(deps.dataDir, engine, account) : agyHomeOf(deps.dataDir);
          // agy cannot verify loading without calling a model, so rely on the file copy result.
          copied = await copySession(source, folder, request.thread, home, async () => {}, cancel);
        } else if (engine === 'grok') {
          const target = await deps.grokHomeFor(account).catch((error: unknown) => { throw new EngineImportError('engine-missing', error instanceof Error ? error.message : undefined, { cause: error }); });
          const check = { binary: target.binary, env: target.env };
          copied = await copySession(source, folder, request.thread, target.home, home => timed(signal => grokLoadCheck(check, home, folder, request.thread, signal), cancel), cancel);
        }
        // Repeat the check after asynchronous work just before saving. If linked meanwhile, remove only the new copy and redirect to the linked conversation.
        if (cancel?.aborted) throw cancel.reason;
        const raced = boundSessionIndex(deps.sessionList(), deps.isTemporary, key).get(key);
        if (raced) {
          if (copied) await copied.rollback();
          return { sessionId: raced, existing: true };
        }
        const now = new Date().toISOString();
        const turns: Turn[] = external.turns.map(item => ({
          id: randomUUID(), prompt: item.prompt, reply: item.reply, progress: '', status: 'completed' as const, usage: null,
          createdAt: item.createdAt ?? now, ...(item.completedAt !== undefined ? { completedAt: item.completedAt } : {}),
          imported: { engine, ...(item.tools > 0 ? { tools: item.tools } : {}), ...(item.clipped ? { clipped: true as const } : {}) },
        }));
        const lastTurnId = turns.at(-1)?.id;
        const bound: EngineThread = { threadId: request.thread, ...(lastTurnId ? { lastTurnId } : {}), ...(engine !== 'grok' && engine !== 'agy' && request.mode === 'fork' ? { fork: true as const } : {}) };
        const origin: ExternalThread = { engine, source: source.source, thread: request.thread, mode: request.mode, importedAt: now,
          ...(external.omittedBefore ? { omittedBefore: true as const } : {}),
          ...(external.lastPlan ? { lastPlan: external.lastPlan } : {}) };
        // Fall back to the first user message when the engine provides no title to distinguish conversations in the same directory.
        const title = (external.title || plainTitle(external.turns[0]?.prompt || '')).replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') || basename(folder) || folder;
        const sessionId = deps.createImported({ engine, ...(account ? { account } : {}), model: deps.modelFor(engine, account, external.model), folder,
          fill: session => {
            session.title = title;
            session.turns = turns;
            return { externalThread: origin, engineThreads: { [threadSlot(engine, account)]: bound } };
          } });
        copied = undefined;
        return { sessionId };
      } catch (error) {
        if (copied) await copied.rollback();
        if (cancel?.aborted) throw cancel.reason;
        return importFailure(error);
      } finally { opening.delete(key); }
    },
  };
}
