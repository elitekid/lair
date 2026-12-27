const { join } = require('node:path');
const fs = require('node:fs');

const windows = process.platform === 'win32';

function nativeControl(native) {
  const names = native.settingNames();
  function settings(env = {}) {
    const out = {};
    for (const key of names) {
      if (typeof env[key] === 'string') out[key] = env[key];
    }
    return out;
  }
  return {
    home: (engine, root, env) => native.home(engine, root, settings(env)),
    sources: (bytes, env) => native.sources(bytes, settings(env)),
    route: native.route,
    copyNext: native.copyNext,
    launch: engine => JSON.parse(native.launch(engine)),
  };
}

const openFlags = () => (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

async function nativeFile(native, bytes, signal, scanner) {
  signal?.throwIfAborted();
  const job = native.createJob();
  const abort = () => job.cancel();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await job.run(bytes, openFlags(), scanner);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

const addonPath = () => join(__dirname, 'native', `engine-import-${process.platform}-${process.arch}.node`);

// A cold require pages the addon in on the calling thread. Reading it first leaves only cache hits.
// On Windows that showed no gain and slightly slower file requests, so it is skipped there.
// A read failure is left to createReader, which reports it.
exports.warm = () => windows ? Promise.resolve() : fs.promises.readFile(addonPath()).then(() => undefined, () => undefined);

exports.createReader = (limits, ImportError) => {
  let native;
  try {
    native = require(addonPath());
    if (typeof native.qwenProjectName !== 'function' || native.configure(limits.slice(0, 8)).join() !== limits.join()) {
      throw new Error('incompatible engine-import addon');
    }
  } catch (cause) {
    throw new ImportError('read-failed', cause.message, { cause });
  }
  const control = nativeControl(native);
  return {
    ...control,
    isoOf: value => (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string'
      ? native.isoOf(String(value)) ?? undefined : undefined,
    folderKey: native.folderKey,
    sources: (input, env) => control.sources(Buffer.from(JSON.stringify(input)), env),
    bindings: native.bindings,
    childEvent: native.childEvent,
    projectName: native.projectName,
    qwenProjectName: native.qwenProjectName,
    validThread: native.validThread,
    shorten: native.shorten,
    createDialogue: (mode, jsonrpc, folder, thread, limit) =>
      native.createDialogue(mode, jsonrpc, folder, thread, limit, windows),
    fileJob(request, signal, scanner) {
      const bytes = Buffer.from(JSON.stringify({ ...request, scanner: undefined, win: windows, now: Date.now() }));
      return nativeFile(native, bytes, signal, scanner);
    },
    // Previous-work scan. Each walk step is one bounded slice on a worker thread.
    createScanner(engine, home, bound) {
      const scanner = native.createScanner(engine, home, bound);
      return {
        handle: scanner,
        walk(kind, name, part = 0, parts = 1) {
          const walk = scanner.walk(kind, name, part, parts);
          return { step: () => walk.step(openFlags()) };
        },
        threads: (rows, board, suggested) => scanner.threads(rows, board, suggested),
        cancel: () => scanner.cancel(),
      };
    },
    createBoard: native.createBoard,
    createSuggested: native.createSuggested,
    scanGuides: (home, kiro) => native.scanGuides(home, kiro, openFlags()),
    inspectFolder: (folder, roots) => native.inspectFolder(folder, roots, openFlags()),
  };
};
