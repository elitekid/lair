// Node owns processes, descriptors and promises. The Pruv kernel chooses the
// operation, validates the source and decides how to finish an owned copy.
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { randomBytes } = require('node:crypto');
const { mkdtemp, open, rm, rmdir, unlink } = require('node:fs/promises');
const { join } = require('node:path');
/** Define all read limits for this feature here. */

const IMPORT_LIMITS = Object.freeze({
  /** Window read from the end of a file */
  window: 8 * 1024 * 1024,
  /** Entire official OpenCode export file */
  exportBytes: 32 * 1024 * 1024,
  /** Single line. Discard longer lines without parsing. */
  line: 1024 * 1024,
  /** Request count */
  turns: 200,
  /** Single response */
  reply: 32 * 1024,
  /** Total imported text including user messages */
  total: 2 * 1024 * 1024,
  /** List entry count */
  list: 50,
  /** Head and tail of each file read for listing */
  edge: 64 * 1024,
  /** Concurrent open files and requests */
  parallel: 4,
  /** Child process communication timeout */
  rpcMs: 20_000,
});

/** Import error with only a code for callers. Reserve detail for diagnostics. */
class EngineImportError extends Error {
  constructor(code, detail, options) {
    super(detail ? `${code}: ${detail}` : code, options);
    this.name = 'EngineImportError';
    this.code = code;
  }
}

function rethrow(error) {
  if (error instanceof EngineImportError || error?.name === 'AbortError') throw error;
  throw new EngineImportError('read-failed', error instanceof Error ? error.message : undefined, { cause: error });
}

/** The peer returned a JSON-RPC error. */
class RpcResponseError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RpcResponseError';
    this.code = code;
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function str(value) {
  return typeof value === 'string' ? value : undefined;
}

/** Run up to limit async tasks concurrently and return results in input order. */
async function mapLimit(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  const runner = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return out;
}

function abortError() {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

const NAME_PREFIX = 200;

exports.createHost = ({
  load, homedir, accountHome, codexAccountFolder, hostCodexHome, prepareCodexAccount,
  childEnvironment, findCodex, spawnEngine, systemTaskkillPath, planLimits,
}) => {
  let reader;
  const actions = new Map();
  function childAction(name, rpc, group, success) {
    const key = name + (rpc ? 1 : 0) + (group ? 1 : 0) + (success ? 1 : 0);
    let action = actions.get(key);
    if (!action) {
      action = reader.childEvent(name, rpc, group, process.platform === 'win32', success);
      actions.set(key, action);
    }
    return action;
  }
  function historyReader() {
    if (reader) return reader;
    const { window, line, turns, reply, total, edge, exportBytes } = IMPORT_LIMITS;
    reader = load().createReader(
      [window, line, turns, reply, total, edge, planLimits.items, planLimits.text, exportBytes],
      EngineImportError,
    );
    for (const name of ['abort', 'finish', 'close']) for (const group of [false, true]) childAction(name, true, group, false);
    reader.createDialogue('read', true, '', '', 1).cancel();
    // Warm up cancellation once per process with a real abort signal and a mock child so the first cancellation skips JS compilation delays.
    const child = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null });
    const controller = new AbortController();
    controller.abort();
    const job = observeChild(child, controller.signal, IMPORT_LIMITS.rpcMs, false, () => undefined);
    job.event('finish');
    child.emit('close', 0);
    return reader;
  }

  /** Clean up only this request's children and timers in the shutdown order specified by Pruv. */
  function observeChild(child, signal, timeout, group, fail) {
    historyReader();
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    let done = false;
    let timer;
    let failure;
    const abort = () => event('abort');
    function event(name, code, cause) {
      if (done) return;
      const action = childAction(name, !!fail, group, code === 0);
      if (action.error && !failure) {
        const exit = fail ? 'exited' : `exit ${code}`;
        const detail = cause?.message ?? (name === 'close' ? exit : name === 'finish' ? 'finished' : undefined);
        failure = action.error === 'abort' ? abortError() : new EngineImportError(action.error, detail, { cause });
        fail?.(failure);
      }
      if (action.done || action.next || action.error) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
      if (action.done) {
        done = true;
        resolveClosed();
      }
      if (action.next) timer = setTimeout(event, action.delay, action.next);
      if (!action.signal || child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (action.target === 'tree') {
          if (child.pid) spawn(systemTaskkillPath(), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
        } else if (action.target === 'group' && child.pid) process.kill(-child.pid, action.signal);
        else child.kill(action.signal);
      } catch { /* Already finished */ }
    }
    child.once('error', error => event('error', undefined, error));
    child.once('close', code => event('close', code));
    timer = setTimeout(event, timeout, 'timeout');
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    return { event, closed, get failure() { return failure; } };
  }

  async function waitExport(child, signal) {
    const job = observeChild(child, signal, IMPORT_LIMITS.rpcMs, true);
    await job.closed;
    if (job.failure) throw job.failure;
  }

  async function runChild(options, dialogue, onPage) {
    if (options.signal.aborted) throw abortError();
    let child;
    try {
      child = spawnEngine(options.engine, options.binary, options.args, {
        cwd: options.cwd, env: options.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        detached: options.detached === true && process.platform !== 'win32',
      });
    } catch (error) {
      throw new EngineImportError('engine-missing', error instanceof Error ? error.message : String(error), { cause: error });
    }
    const pending = Promise.withResolvers();
    let cancelled = false;
    function fail(error) {
      cancelled = true;
      dialogue.cancel();
      pending.reject(error);
    }
    const job = observeChild(child, options.signal, options.timeoutMs, options.detached === true, fail);
    async function execute(chunk) {
      try {
        let step = chunk === undefined ? dialogue.start() : dialogue.feed(chunk);
        if (step.heavy) {
          child.stdout.pause();
          try { step = await dialogue.work(); }
          finally { child.stdout.resume(); }
          if (cancelled) return;
        }
        if (step.write) {
          if (!child.stdin.writable) throw new EngineImportError('read-failed', 'closed');
          child.stdin.write(step.write);
        }
        if (step.rows) onPage(step.rows);
        if (step.error) {
          const cause = new RpcResponseError(step.detail, step.rpcCode);
          if (step.error === 'rpc') throw cause;
          throw new EngineImportError(step.error, step.detail, step.rpc ? { cause } : undefined);
        }
        if (step.done) pending.resolve(step.history ?? step.list);
      } catch (error) {
        fail(error?.message === 'invalid history'
          ? new EngineImportError('read-failed', error.message, { cause: error })
          : error);
      }
    }
    child.stdout.on('data', execute);
    child.stdout.on('error', error => fail(new EngineImportError('read-failed', error.message, { cause: error })));
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    try {
      execute();
      return await pending.promise;
    } finally {
      child.stdout.off('data', execute);
      try { child.stdin.end(); } catch { /* Already closed */ }
      job.event('finish');
      await job.closed;
    }
  }

  async function fileJob(request, signal) {
    let result;
    try {
      result = await historyReader().fileJob({ ...request, limit: IMPORT_LIMITS.list }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new EngineImportError('read-failed', undefined, { cause: error });
    }
    if (!result.owned) signal?.throwIfAborted();
    if (result.error) throw new EngineImportError(result.error);
    return result;
  }

  /** Use the same link and file identity checks for scanning and listing. */
  async function plainDir(home) {
    return !!(await fileJob({ op: 'directory', home })).path;
  }

  /** Candidate file for scanning previous work. The worker rechecks even large inode numbers without rounding. */
  async function plainFileIn(homeReal, path) {
    const { size, identity } = await fileJob({ op: 'probe', home: homeReal, path });
    if (identity && size !== undefined) return { size, identity };
  }

  function folderKey(folder) {
    return historyReader().folderKey(folder);
  }

  async function readSmallJson(homeReal, path) {
    try {
      const { sample } = await fileJob({ op: 'sample', home: homeReal, path });
      if (sample) return record(JSON.parse(sample));
    } catch { return; }
  }

  function boundSessionIndex(sessions, isTemporary, target) {
    const out = new Map();
    const batch = [];
    function flush() {
      if (!batch.length) return;
      const bytes = Buffer.from(JSON.stringify(batch.map(({ engine, externalThread, terminal, engineThreads }, i) => ({
        id: String(i), engine,
        externalThread: externalThread && { engine: externalThread.engine, thread: externalThread.thread, forks: externalThread.forks },
        terminal: terminal && { cliSession: terminal.cliSession },
        engineThreads: engineThreads && Object.fromEntries(Object.entries(engineThreads).map(([slot, t]) => [slot, { threadId: t?.threadId }])),
      }))));
      if (bytes.length > IMPORT_LIMITS.exportBytes) throw new EngineImportError('read-failed');
      // Pruv selected the first occurrence of each ID per batch. Preserve IDs found in earlier batches too.
      for (const { key, session } of historyReader().bindings(bytes)) {
        if (!out.has(key)) out.set(key, batch[Number(session)].id);
      }
      batch.length = 0;
    }
    for (const session of sessions) {
      if (session.temporary === true || isTemporary(session.id)) continue;
      batch.push(session);
      if (batch.length === 128) {
        flush();
        if (target && out.has(target)) break;
      }
    }
    flush();
    return out;
  }

  function boundThreadIndex(sessions, isTemporary) {
    return new Set(boundSessionIndex(sessions, isTemporary).keys());
  }

  function importSources(deps) {
    function accounts(engine) {
      return deps.accounts(engine).flatMap(({ id, name }) => {
        try {
          const home = accountHome(deps.dataDir, engine, id);
          return [{ id, name, home: engine === 'codex' ? codexAccountFolder(deps.dataDir, { id, home }) : home }];
        } catch { return []; }
      });
    }
    return historyReader().sources({
      root: homedir(), claude: accounts('claude'), codexHome: hostCodexHome(), codex: accounts('codex'),
    }, deps.env);
  }

  /** Look up a registered source by ID. Return undefined if missing. */
  function findSource(sources, source) {
    return sources.find(entry => entry.source === source);
  }

  async function makeCodexRunDeps(source, dataDir) {
    let install;
    try { install = await findCodex(); } catch (error) {
      throw new EngineImportError('engine-missing', error instanceof Error ? error.message : String(error), { cause: error });
    }
    const base = childEnvironment(install);
    if (historyReader().route('codex', source.kind, '', !!source.account) === 'prepare') {
      const prepared = await prepareCodexAccount(dataDir, { id: source.account, home: accountHome(dataDir, 'codex', source.account) }, base);
      return { binary: install.binary, env: prepared.env, args: prepared.args };
    }
    return { binary: install.binary, env: { ...base, CODEX_HOME: source.home }, args: [] };
  }

  /**
   * Capture `opencode --pure export <id>` in a file because version 1.19.5 truncates piped output at 196,608 bytes yet exits with code 0.
   * Read and delete the file in an mkdtemp directory under app temporary storage (0700, cleaned on exit or next launch). Skip oversized files and open without the prefix.
   */
  async function runExport(binary, tempRoot, thread, home, env, signal, title) {
    if (signal.aborted) throw abortError();
    const dir = await mkdtemp(join(tempRoot, 'opencode-'));
    const path = join(dir, 'export.json');
    let result;
    try {
      if (signal.aborted) throw abortError();
      const out = await open(path, 'wx', 0o600);
      try {
        if (signal.aborted) throw abortError();
        const launch = historyReader().launch('opencode');
        let child;
        try {
          child = spawnEngine('opencode', binary, [...launch.args, thread], {
            cwd: home, env, shell: false, windowsHide: true, stdio: ['ignore', out.fd, 'ignore'], detached: launch.detached && process.platform !== 'win32',
          });
        } catch (error) {
          throw new EngineImportError('engine-missing', error instanceof Error ? error.message : String(error), { cause: error });
        }
        await waitExport(child, signal);
      } finally { await out.close(); }
      if (signal.aborted) throw abortError();
      result = await fileJob({ engine: 'opencode', op: 'export', path, title }, signal);
    } finally {
      try {
        await unlink(path);
        await rmdir(dir);
      } catch {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    if (signal.aborted) throw abortError();
    return result.history;
  }

  // File work runs off the JS thread. Only launch a child when the kernel requests
  // it. In particular a failed lookup must never run OpenCode in the project.
  async function run({ engine, home }, op, folder, thread, options, onPage) {
    const { signal, env = process.env, codex, opencode, grok } = options;
    try {
      const reader = historyReader();
      const action = reader.route(engine, op, thread, !!codex);
      switch (action) {
        case 'rpc': {
          const { homeKey, ...launch } = reader.launch(engine);
          const child = grok ?? codex;
          return await runChild({
            ...launch, engine, binary: child.binary, args: [...launch.args, ...(child.args ?? [])],
            env: homeKey ? { ...child.env, [homeKey]: home } : child.env,
            cwd: homeKey ? folder : homedir(), signal, timeoutMs: options.timeoutMs ?? IMPORT_LIMITS.rpcMs,
          }, reader.createDialogue(op, launch.jsonrpc, folder, thread, IMPORT_LIMITS.list), onPage);
        }
        case 'lookup': {
          const row = await fileJob({ op: action, engine, home, folder, thread, db: env.OPENCODE_DB }, signal);
          const next = reader.route(engine, action, '', !!(opencode?.binary && opencode.tempRoot));
          if (next !== 'export') throw new EngineImportError(next);
          return await runExport(opencode.binary, opencode.tempRoot, thread, home, env, signal, row.title ?? '');
        }
        case 'list':
        case 'read':
        case 'scan': {
          const result = await fileJob({
            op: action, engine, home, folder, thread, prefix: NAME_PREFIX,
            fixed: env.CLAUDE_CODE_PROJECT_DIR_NAME, db: env.OPENCODE_DB,
          }, signal);
          if (action === 'list') return result.list;
          if (action === 'scan') return result.rows;
          return result.history;
        }
        default: throw new EngineImportError(action);
      }
    } catch (error) {
      if (grok) throw error;
      rethrow(error);
    }
  }

  async function copyGrokSession({ engine, home }, folder, thread, dest, verify, signal) {
    const request = { engine, home, folder, thread, dest };
    const { copyNext } = historyReader();
    const { path, skipped, identity, owned } = await fileJob({ ...request, op: 'copy', suffix: randomBytes(6).toString('hex') }, signal);
    const rollback = () => fileJob({ ...request, op: 'undo', identity }).then(() => undefined, () => undefined);
    let action = copyNext(owned, false, false, !!signal?.aborted);
    let cause;
    if (action === 'verify') {
      try {
        await verify(dest);
        action = copyNext(true, true, false, !!signal?.aborted);
      } catch (error) {
        cause = error;
        action = copyNext(true, true, true, !!signal?.aborted || error?.name === 'AbortError');
      }
    }
    if (action === 'commit') return { path, skipped, rollback };
    if (owned) await rollback();
    signal?.throwIfAborted();
    if (action === 'abort') throw cause;
    throw new EngineImportError(action, undefined, { cause });
  }

  async function removeGrokCopy(dest, home, folder, thread) {
    try {
      await fileJob({ engine: 'grok', op: 'undo', home, folder, thread, dest });
      return true;
    } catch { return false; }
  }

  return {
    EngineImportError, RpcResponseError, IMPORT_LIMITS, NAME_PREFIX,
    importSources, findSource, makeCodexRunDeps, boundSessionIndex, boundThreadIndex,
    listExternal: (source, folder, options) => run(source, 'list', folder, '', options),
    readExternal: (source, folder, thread, options) => run(source, 'read', folder, thread, options),
    copyGrokSession, removeGrokCopy,
    grokLoadCheck: (grok, home, folder, thread, signal) => run({ engine: 'grok', home }, 'grok', folder, thread, { signal, grok }),
    scanCodexPages: (options, onPage) => run({ engine: 'codex' }, 'scan', '', '', options, onPage),
    readOpencodeRows: (home, env, signal) => run({ engine: 'opencode', home }, 'scan', '', '', { env, signal }),
    readAgyRows: (home, signal) => run({ engine: 'agy', home }, 'scan', '', '', { signal }),
    opencodeDataDir: env => historyReader().home('opencode', homedir(), env),
    readEdge: (engine, path, identity) => fileJob({ op: 'head', engine, path, identity }),
    readRollout: (path, signal) => fileJob({ op: 'rollout', path }, signal),
    claudeProjectName: (folder, env) => historyReader().projectName(folder, env.CLAUDE_CODE_PROJECT_DIR_NAME ?? ''),
    qwenGlobalDir: (env, root) => historyReader().home('qwen-global', root, env),
    qwenRuntimeDir: (env, root) => historyReader().home('qwen', root, env),
    qwenProjectName: (folder, platform) => historyReader().qwenProjectName(folder, platform === 'win32'),
    validThread: thread => historyReader().validThread(thread),
    folderKey, isoOf: value => historyReader().isoOf(value),
    readSmallJson, plainDir, plainFileIn, mapLimit, record, str,
  };
};
