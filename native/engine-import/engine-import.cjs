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

async function nativeFile(native, bytes, signal) {
  signal?.throwIfAborted();
  const job = native.createJob();
  const abort = () => job.cancel();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const flags = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    return await job.run(bytes, flags);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

exports.createReader = (limits, ImportError) => {
  let native;
  try {
    native = require(join(__dirname, 'native', `engine-import-${process.platform}-${process.arch}.node`));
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
    fileJob(request, signal) {
      const bytes = Buffer.from(JSON.stringify({ ...request, win: windows, now: Date.now() }));
      return nativeFile(native, bytes, signal);
    },
  };
};
