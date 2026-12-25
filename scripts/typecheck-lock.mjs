// Serialize type checks per user across worktrees even when TMPDIR differs.
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Use the pinned package's platform path because 7.0.2 also names its executable tsc in .bin.
const { default: getExePath } = await import(new URL('lib/getExePath.js', import.meta.resolve('tsgo/package.json')));

const windows = process.platform === 'win32';
const lock = join(homedir(), '.lair-typecheck.lock');
const queue = join(homedir(), '.lair-typecheck.queue');
mkdirSync(queue, { recursive: true, mode: 0o700 });
let owner = `${Date.now()}-${process.pid}`;
const pending = join(queue, owner);

// Delete only the previous owner's unique file. A directory claimed by another waiter will be nonempty.
function release(dir, name) {
  if (name) {
    try { unlinkSync(join(dir, name)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  try { rmdirSync(dir); }
  catch (error) {
    // Windows cannot remove the running checker's current directory.
    if (windows && dir === lock && ['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) return;
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function alive(name) {
  const pid = Number(name.split('-')[1]);
  if (pid === process.pid) return name === owner;
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code !== 'EPERM') throw error;
  }
  return true;
}

function acquire() {
  // Queue by registration time, breaking ties within a millisecond by PID string.
  for (const ahead of readdirSync(queue).sort()) {
    if (ahead === owner) break;
    if (!/^\d+-[1-9]\d*$/.test(ahead)) continue;
    if (alive(ahead)) return false;
    release(join(queue, ahead), ahead);
  }
  try {
    // Publish the directory atomically after filling in owner information.
    renameSync(pending, lock);
    return true;
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    let current;
    try { [current] = readdirSync(lock); }
    catch (readError) {
      if (readError.code === 'ENOENT') return false;
      throw readError;
    }
    if (current && !/^\d+-[1-9]\d*$/.test(current)) throw error;
    if (!current || !alive(current)) release(lock, current);
    return false;
  }
}

mkdirSync(pending, { mode: 0o700 });
let acquired = false;
process.on('exit', () => release(acquired ? lock : pending, owner));
writeFileSync(join(pending, owner), '');
let checker;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (!checker) process.exit(1);
    checker.kill(signal);
  });
}
if (!acquire()) {
  console.error('다른 타입 검사가 끝날 때까지 기다립니다.');
  do { await delay(500); } while (!acquire());
}
acquired = true;

// Each worktree remembers its last result under the ignored .local folder. CI and check:full start from scratch.
const memory = process.env.CI ? [] : ['--incremental', '--tsBuildInfoFile', join(process.cwd(), '.local', 'typecheck.tsbuildinfo')];
const args = ['--noEmit', '-p', process.cwd(), '--checkers', '2', ...memory, ...process.argv.slice(2)];
// Windows holds the lock directory from creation. Unix calls exec with the same PID after ownership transfer.
// If the parent dies before transfer, the pipe closes, read fails and the checker never starts.
checker = windows
  ? spawn(getExePath(), args, { cwd: lock, stdio: 'inherit' })
  : spawn('/bin/sh', ['-c', 'read -r start && exec "$@"', 'check', getExePath(), ...args], {
    stdio: ['pipe', 'inherit', 'inherit'],
  });
checker.on('exit', code => { process.exitCode ??= code ?? 1; });
if (checker.pid) {
  const childOwner = `${Date.now()}-${checker.pid}`;
  try {
    renameSync(join(lock, owner), join(lock, childOwner));
    owner = childOwner;
    checker.stdin?.end('start\n');
  } catch (error) {
    checker.kill();
    console.error(error);
    process.exitCode = 1;
  }
}
