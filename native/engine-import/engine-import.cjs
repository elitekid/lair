const { join } = require('node:path');
const fs = require('node:fs');
const { availableParallelism } = require('node:os');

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

// Pruv supplies the lane path, tickets, timeouts and wakeups. Keep only the
// JS handles here. No work is submitted to a thread until the last grant.
function scanJobs(slots) {
  const waiters = [];
  return function scanJob(kind, signal, job) {
    const route = slots.route(kind);
    return enter(0);

    async function enter(index) {
      const lane = route[index];
      const pending = waiters[lane] ??= new Map();
      let grant = slots.enter(lane);
      while (grant.ticket >= 0) {
        await new Promise(resolve => pending.set(grant.ticket, resolve));
        grant = slots.enter(lane);
      }
      const update = done => {
        const ticket = slots.update(lane, grant.place, done);
        if (ticket < 0) return;
        const wake = pending.get(ticket);
        pending.delete(ticket);
        wake();
      };
      let timer;
      try {
        if (grant.delay) timer = setTimeout(update, grant.delay, false);
        if (index + 1 < route.length) return await enter(index + 1);
        // A cancelled waiter still takes its turn, but never starts the job.
        signal?.throwIfAborted();
        return await job();
      } finally {
        clearTimeout(timer);
        update(true);
      }
    }
  };
}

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
    if (typeof native.qwenProjectName !== 'function' || typeof native.createScanSlots !== 'function'
        || native.configure(limits.slice(0, 8)).join() !== limits.join()) {
      throw new Error('incompatible engine-import addon');
    }
  } catch (cause) {
    throw new ImportError('read-failed', cause.message, { cause });
  }
  const control = nativeControl(native);
  const scanJob = scanJobs(native.createScanSlots(availableParallelism(), windows));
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
    scanJob,
    createScanner(engine, home, bound) {
      const scanner = native.createScanner(engine, home, bound);
      return {
        handle: scanner,
        walk(kind, name, part = 0, parts = 1) {
          const walk = scanner.walk(kind, name, part, parts);
          return { step: signal => scanJob(kind, signal, () => walk.step(openFlags())) };
        },
        threads: (rows, board, suggested) => scanner.threads(rows, board, suggested),
        cancel: () => scanner.cancel(),
      };
    },
    createBoard: native.createBoard,
    createSuggested: native.createSuggested,
    scanGuides: (home, kiro) => native.scanGuides(home, kiro, openFlags()),
    inspectFolder: (folder, roots, signal) => scanJob('inspect', signal, () => native.inspectFolder(folder, roots, openFlags())),
  };
};
