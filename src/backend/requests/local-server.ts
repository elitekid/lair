// List, add, download, remove, start and stop local models with the pruv-localmodel helper shipped in dist/local-model.
// The running server joins the existing local model flow as a Codex local account whose address follows each start.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { basename, join } from 'node:path';
import type { EngineAccount, ProviderConfig } from '../../shared/contracts';
import { OWN_LOCAL_ACCOUNT_NAME } from '../../shared/local-model-ports';
import type { LocalModelStatus, LocalRepository, LocalRepositoryFile, LocalServerFound, LocalServerModel, LocalServerRequest, LocalServerState } from '../../shared/requests/local-server';
import { accountName } from '../accounts';
import { contextFits } from '../local-context';
import { setManagedServer } from '../local-server-managed';
import { registerRedactedValue } from '../provider-accounts';
import type { AppRequestHandlers } from './types';

export type LocalServerKind = LocalServerRequest['kind'];

type HelperEvent = { event: string; [field: string]: unknown };
interface HelperOptions { model?: string; repository?: string; file?: string; path?: string; query?: string; memory?: number; signal?: AbortSignal; onEvent?: (event: HelperEvent) => void }
/** The part of the shipped client/index.js used here (see its index.d.ts). */
interface Helper {
  list(options: HelperOptions): Promise<{ platform: string; models: HelperEvent[] }>;
  install(options: HelperOptions): Promise<unknown>;
  add(options: HelperOptions): Promise<unknown>;
  search(options: HelperOptions): Promise<HelperEvent[]>;
  files(options: HelperOptions): Promise<{ repository?: unknown; files: HelperEvent[] }>;
  remove(options: HelperOptions): Promise<unknown>;
  serve(options: HelperOptions): Promise<{ ready: HelperEvent; done: Promise<unknown>; stop(): Promise<unknown> }>;
}

export interface LocalServerDeps {
  /** App data directory. Models and the server live in local-models under it. */
  directory: string;
  /** Reject a server edition or a computer where Codex cannot take another account. */
  assertCodex(): void;
  accounts(): EngineAccount[];
  createAccount(name: string, provider: ProviderConfig): Promise<unknown>;
  /** Move the app's own local account to the address and model of this start. */
  moveAccount(id: string, baseUrl: string, models: string[]): void;
  changed(): void;
}

const ACCOUNT_FILE = 'lair-account';
/** A search or file listing is given up after this long. */
const FIND_TIMEOUT_MS = 30_000;

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'failed';
};

const modelOf = (event: HelperEvent): LocalServerModel => ({
  id: String(event.id), name: String(event.name), bytes: Number(event.bytes), licence: String(event.licence), memoryGb: Number(event.memory_gb),
  status: event.status as LocalServerModel['status'], listed: event.listed === true, installed: event.installed === true,
  source: event.source === 'huggingface' || event.source === 'file' ? event.source : 'list',
  tools: event.tools === 'yes' || event.tools === 'no' ? event.tools : 'unknown',
  ...(typeof event.repository === 'string' ? { repository: event.repository } : {}),
  ...(typeof event.path === 'string' ? { path: event.path } : {}),
});

const repositoryOf = (event: HelperEvent): LocalRepository => ({
  repository: String(event.repository), downloads: Number(event.downloads), likes: Number(event.likes), gated: event.gated === true,
  licence: typeof event.licence === 'string' ? event.licence : '',
});

const fileOf = (event: HelperEvent): LocalRepositoryFile => ({
  file: String(event.file), bytes: Number(event.bytes), usable: event.usable === true,
  ...(typeof event.memory_gb === 'number' ? { memoryGb: event.memory_gb } : {}),
  ...(typeof event.status === 'string' ? { status: event.status as LocalModelStatus } : {}),
});

export function createLocalServer(deps: LocalServerDeps, folder = join(__dirname, '..', 'local-model')) {
  const root = join(deps.directory, 'local-models');
  let loaded: Helper | undefined;
  /** Models of the last list. Dropped after a download so that installed is read again. */
  let models: LocalServerModel[] | undefined;
  let busy: (NonNullable<LocalServerState['busy']> & { abort: AbortController }) | undefined;
  let running: { model: string; account: string; stop(): Promise<unknown> } | undefined;
  let error: LocalServerState['error'];

  const helper = (): Helper | undefined => {
    const client = join(folder, 'client', 'index.js');
    if (!loaded && existsSync(client)) {
      const executable = join(folder, process.platform === 'win32' ? 'pruv-localmodel.exe' : 'pruv-localmodel');
      loaded = (require(client) as { createHelper(options: { root: string; executable: string }): Helper }).createHelper({ root, executable });
    }
    return loaded;
  };

  const state = async (): Promise<LocalServerState> => {
    const own = helper();
    if (own && !models) {
      try {
        const listed = await own.list({ memory: totalmem() });
        if (listed.platform !== 'unsupported') models = listed.models.map(modelOf);
        if (error?.model === '') error = undefined;
      } catch (failure) { error = { code: errorCode(failure), model: '' }; }
    }
    return { available: Boolean(models), models: models ?? [],
      ...(busy ? { busy: { action: busy.action, model: busy.model, ...(busy.total ? { done: busy.done, total: busy.total } : {}) } } : {}),
      ...(running ? { running: { model: running.model, account: running.account } } : {}), ...(error ? { error } : {}) };
  };

  /** Reuse the account made by an earlier start, so that conversations keep pointing at it. */
  const account = async (baseUrl: string, model: string): Promise<string> => {
    const file = join(root, ACCOUNT_FILE);
    const saved = await readFile(file, 'utf8').catch(() => '');
    if (deps.accounts().some(item => item.id === saved && item.provider?.kind === 'local')) {
      deps.moveAccount(saved, baseUrl, [model]);
      return saved;
    }
    const taken = new Set(deps.accounts().map(item => item.name.toLowerCase()));
    let name = OWN_LOCAL_ACCOUNT_NAME;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${OWN_LOCAL_ACCOUNT_NAME} ${n}`;
    await deps.createAccount(accountName(name) ?? name, { kind: 'local', baseUrl, models: [model], needsKey: false });
    const made = deps.accounts().find(item => item.name === name && item.provider?.baseUrl === baseUrl);
    if (!made) throw new Error('account was not created');
    await mkdir(root, { recursive: true });
    await writeFile(file, made.id);
    return made.id;
  };

  /** The last shutdown. A start waits for it, since the old server holds the folder until it has ended. */
  let stopping: Promise<unknown> = Promise.resolve();
  const turnOff = (): Promise<unknown> => {
    if (running) {
      stopping = running.stop().catch(() => {});
      running = undefined;
      setManagedServer(undefined);
    }
    return stopping;
  };

  /** Run one job in the background. Its failure stays in the state until the next one. */
  const begin = (action: NonNullable<LocalServerState['busy']>['action'], model: string, work: (signal: AbortSignal) => Promise<void>): void => {
    const job = { action, model, abort: new AbortController() };
    busy = job;
    error = undefined;
    void work(job.abort.signal).catch(failure => { if (!job.abort.signal.aborted) error = { code: errorCode(failure), model }; })
      .finally(() => { if (busy === job) busy = undefined; models = undefined; deps.changed(); });
  };

  const install = (own: Helper, model: string): void => begin('install', model, async signal => {
    await own.install({ model, signal, onEvent: event => {
      if (event.event === 'progress' && busy) { busy.done = Number(event.bytes); busy.total = Number(event.total); }
    } });
  });

  const start = (own: Helper, model: string): void => begin('start', model, async signal => {
    await turnOff();
    const server = await own.serve({ model, signal });
    try {
      const { base_url, api_key, codex_catalog, context } = server.ready;
      const baseUrl = String(base_url).replace(/\/v1\/?$/, '');
      // Short of memory the helper starts with a smaller context, which Codex cannot work in.
      if (!contextFits('codex', Number(context))) throw Object.assign(new Error('context is too small'), { code: 'no_memory' });
      registerRedactedValue(String(api_key));
      setManagedServer({ baseUrl, apiKey: String(api_key), catalog: String(codex_catalog), context: Number(context) });
      const id = await account(baseUrl, String(server.ready.model));
      signal.throwIfAborted();
      running = { model, account: id, stop: server.stop };
      // The server can end on its own (crash or another process stopping it).
      const gone = (failure?: unknown) => {
        if (running?.stop !== server.stop) return;
        running = undefined;
        setManagedServer(undefined);
        if (failure) error = { code: errorCode(failure), model };
        deps.changed();
      };
      void server.done.then(() => gone(), gone);
    } catch (failure) {
      setManagedServer(undefined);
      await server.stop().catch(() => {});
      throw failure;
    }
  });

  const add = (own: Helper, source: { repository: string; file: string } | { path: string }): void =>
    begin('add', 'path' in source ? basename(source.path) : source.file, async signal => { await own.add({ ...source, signal }); });

  const remove = (own: Helper, model: string): void => begin('remove', model, async signal => {
    await own.remove({ model, signal });
  });

  return {
    state,
    async run(request: Extract<LocalServerRequest, { kind: 'local-server-run' }>): Promise<LocalServerState> {
      const { action, model, repository, file, path } = request;
      const own = helper();
      if (action === 'stop') {
        // A late press names its model, so it never ends another one's job or server.
        if (busy && (!model || busy.model === model)) busy.abort.abort();
        else if (!model || running?.model === model) await turnOff();
        error = undefined;
      } else if (own && !busy) {
        deps.assertCodex();
        if (action === 'add') {
          if (path) add(own, { path });
          else if (repository && file) add(own, { repository: repository.trim(), file: file.trim() });
        }
        else if (!model) return state();
        else if (action === 'install') install(own, model);
        else if (action === 'remove') remove(own, model);
        else if (running?.model !== model) start(own, model);
      }
      return state();
    },
    async find({ query, repository }: Extract<LocalServerRequest, { kind: 'local-server-find' }>): Promise<LocalServerFound> {
      const own = helper();
      if (!own) return { error: 'failed' };
      const signal = AbortSignal.timeout(FIND_TIMEOUT_MS);
      try {
        if (repository?.trim()) {
          const found = await own.files({ repository: repository.trim(), memory: totalmem(), signal });
          signal.throwIfAborted();
          return { repository: String(found.repository), files: found.files.map(fileOf) };
        }
        const repositories = query?.trim() ? (await own.search({ query: query.trim(), signal })).map(repositoryOf) : [];
        signal.throwIfAborted();
        return { repositories };
      } catch (failure) { return { error: signal.aborted ? 'cancelled' : errorCode(failure) }; }
    },
    /** Cancel what is in progress and turn the server off. The helper also ends when its input closes with the app. */
    close(): void {
      busy?.abort.abort();
      void turnOff();
    },
  };
}

export type LocalServer = ReturnType<typeof createLocalServer>;

/** The request gate rejects both while local connections are hidden from the release. */
export function localServerHandlers(server: LocalServer, assertPublic: () => void): AppRequestHandlers<LocalServerKind> {
  return {
    'local-server-state': () => { assertPublic(); return server.state(); },
    'local-server-run': request => { assertPublic(); return server.run(request); },
    'local-server-find': request => { assertPublic(); return server.find(request); },
  };
}
