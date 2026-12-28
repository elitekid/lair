import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync,
  rmdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

function cacheRoot() {
  const { LAIR_BUILD_CACHE, LOCALAPPDATA, XDG_CACHE_HOME } = process.env;
  if (LAIR_BUILD_CACHE) return resolve(LAIR_BUILD_CACHE);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'lair-build');
  if (process.platform === 'win32') return join(LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'lair-build');
  return join(isAbsolute(XDG_CACHE_HOME || '') ? XDG_CACHE_HOME : join(homedir(), '.cache'), 'lair-build');
}

function compilerKey(root, digest, sourceDigest) {
  const files = [];
  if (existsSync(join(root, 'stdlib'))) {
    for (const file of readdirSync(join(root, 'stdlib'), { recursive: true })) {
      if (statSync(join(root, 'stdlib', file)).isFile()) files.push('stdlib/' + file.replaceAll('\\', '/'));
    }
  }
  if (existsSync(join(root, 'pruvc/runtime.c'))) files.push('pruvc/runtime.c');
  return createHash('sha256').update(JSON.stringify([
    digest, sourceDigest(root, files), process.platform + '-' + process.arch,
    process.env.RUSTFLAGS, process.env.CARGO_ENCODED_RUSTFLAGS,
  ])).digest('hex').slice(0, 16);
}

// If a new owner has moved in, rmdir fails because it removes only empty directories.
function release(dir, owner) {
  if (owner) {
    try { unlinkSync(join(dir, owner)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  try { rmdirSync(dir); }
  catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function acquire(pending, lock) {
  try {
    renameSync(pending, lock);
    return true;
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    let owner;
    try { [owner] = readdirSync(lock); }
    catch (readError) {
      if (readError.code === 'ENOENT') return false;
      throw readError;
    }
    if (owner) {
      if (!/^\d+-[1-9]\d*$/.test(owner)) throw error;
      const pid = Number(owner.split('-')[1]);
      if (pid !== process.pid) {
        try { process.kill(pid, 0); return false; }
        catch (probe) {
          if (probe.code === 'EPERM') return false;
          if (probe.code !== 'ESRCH') throw probe;
        }
      }
    }
    release(lock, owner);
    return false;
  }
}

function withLock(lock, build) {
  const pending = mkdtempSync(lock + '-');
  const owner = Date.now() + '-' + process.pid;
  let acquired = false;
  try {
    writeFileSync(join(pending, owner), '');
    if (!acquire(pending, lock)) {
      console.error('다른 pruvc 빌드나 증명이 끝날 때까지 기다립니다. 잠금: ' + lock);
      const wait = new Int32Array(new SharedArrayBuffer(4));
      do { Atomics.wait(wait, 0, 0, 500); } while (!acquire(pending, lock));
    }
    acquired = true;
    return build();
  } finally {
    release(acquired ? lock : pending, owner);
  }
}

// pruvc reads its proof cache when it starts, so work folders proving one module at the same time repeat each other's work.
// Builds with unproven sources take turns. The marker lets already proven sources build without waiting.
export function proveOnce(proofCache, name, digest, build) {
  const done = join(proofCache, 'done');
  const marker = join(done, name + '-' + digest);
  if (!existsSync(marker)) {
    mkdirSync(done, { recursive: true });
    const built = withLock(join(proofCache, name + '.lock'), () => {
      if (existsSync(marker)) return false;
      build();
      writeFileSync(marker, '');
      return true;
    });
    if (built) return;
  }
  build();
}

// With llvm enabled, build a separate LLVM-backed pruvc for static libraries (macOS Vision helper). Share the proof cache.
export function sharedCompiler(pruv, digest, sourceDigest, cargo, needOrderTool, llvm = undefined) {
  const root = resolve(pruv, '..');
  const bins = needOrderTool ? ['pruvc', 'pruv-order'] : ['pruvc'];
  const name = bin => process.platform === 'win32' ? bin + '.exe' : bin;
  const key = compilerKey(root, digest, sourceDigest);
  const cache = cacheRoot();
  const tools = join(cache, 'pruvc');
  const dir = join(tools, llvm ? key + '-llvm' : key);
  const result = { root, binary: join(dir, name('pruvc')), proofCache: join(cache, 'proof', key) };
  // Add only the required executables to the same fingerprint directory so different executable lists share the proof cache.
  const missing = () => bins.filter(bin => !statSync(join(dir, name(bin)), { throwIfNoEntry: false })?.isFile());
  if (!missing().length) return result;
  mkdirSync(tools, { recursive: true });
  return withLock(dir + '.lock', () => {
    const wanted = missing();
    if (!wanted.length) return result;
    const target = dir + '.build';
    const temp = join(dir, '.tmp-' + process.pid);
    try {
      cargo(pruv, target, [...(llvm ? [] : ['--no-default-features']), '-p', 'pruvc', ...wanted.flatMap(bin => ['--bin', bin])],
        llvm && { LLVM_SYS_221_PREFIX: llvm });
      mkdirSync(dir, { recursive: true });
      for (const bin of wanted) {
        copyFileSync(join(target, 'release', name(bin)), temp);
        renameSync(temp, join(dir, name(bin)));
      }
      return result;
    } finally {
      rmSync(temp, { force: true });
      rmSync(target, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
