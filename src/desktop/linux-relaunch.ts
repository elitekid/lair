// On Linux the Electron app.relaunch helper sets PR_SET_NO_NEW_PRIVS, which the new app inherits.
// This disables setuid chrome-sandbox and causes trap int3. Node child_process children of the main process have NoNewPrivs 0.
// Prepare an ELECTRON_RUN_AS_NODE helper before shutdown. Once cleanup commits, wait for the old app to exit before relaunching.
// Linux libuv spawn leaves non-stdio FDs open, passing sockets and pipes without O_CLOEXEC to the new app.
// The parent supplies a descriptor list. The helper closes only matching sockets and pipes.
// Verify each descriptor number, target and flags before closing it.
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { t } from '../shared/i18n/desktop';
import { appExecutable } from './app-executable';

export interface LinuxRelaunch {
  /** Commit to launching after all listed PIDs exit. Always list the parent PID first. */
  commit(waitPids: number[]): Promise<void>;
  /** Stop the helper without launching anything. */
  cancel(): void;
}

export interface LinuxRelaunchOptions {
  args: string[];
  launchId: string;
  logPath: string;
  log: (line: string) => void;
}

const READY_WAIT_MS = 5000;
const COMMIT_WAIT_MS = 3000;

export type StatRead = { result: 'alive'; start: string } | { result: 'gone' } | { result: 'unknown' };

// Embed procStatOf, parseFdFlags and closeInheritedFds via toString in both this helper and the helper-linux.ts updater.
// Pass dependencies explicitly and avoid outer references and nested functions to prevent minifier renaming and keepNames annotations.

/** In /proc/<pid>/stat after the last ')', [0] is state and [19] is start time. ENOENT, ESRCH and zombies mean gone. Other read or parse errors mean unknown. */
export function procStatOf(read: (path: string) => string, pid: number): StatRead {
  let text: string;
  try {
    text = read('/proc/' + pid + '/stat');
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === 'ENOENT' || code === 'ESRCH' ? { result: 'gone' } : { result: 'unknown' };
  }
  const close = text.lastIndexOf(')');
  if (close < 0) return { result: 'unknown' };
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  const start = fields[19];
  if (!state || !start) return { result: 'unknown' };
  if (state === 'Z') return { result: 'gone' };
  return { result: 'alive', start: start };
}

function readStat(pid: number): StatRead {
  return procStatOf(path => readFileSync(path, 'utf8'), pid);
}

const O_CLOEXEC = 0o2000000;
const CLOSABLE_TARGET = /^(socket|pipe):\[\d+\]$/;

export interface InheritedFd { fd: number; target: string }
export interface InheritScan { scanned: number; other: number; failed: number; ms: number; error?: string }

/** Parse /proc/self/fdinfo flags only if entirely octal. Return null for missing or malformed flags to distinguish zero. */
export function parseFdFlags(text: string): number | null {
  const match = /^flags:\s*([0-7]+)\s*$/m.exec(text);
  if (!match) return null;
  const value = Number.parseInt(match[1], 8);
  return Number.isNaN(value) ? null : value;
}

/** fs subset used by closeInheritedFds. */
export interface FdCloseFs {
  readlinkSync(path: string): string;
  readFileSync(path: string, encoding: 'utf8'): string;
  closeSync(fd: number): void;
}

/**
 * Close only unique parent-listed FDs >= 4 whose socket or pipe target still matches and whose flags exclude O_CLOEXEC.
 * Both the relaunch helper and helper-linux.ts embed this function verbatim.
 */
export function closeInheritedFds(fs: FdCloseFs, list: unknown, parseFlags: (text: string) => number | null): { closed: string[]; skipped: string[] } {
  const closed: string[] = [];
  const skipped: string[] = [];
  const seen = new Set<number>();
  const items: unknown[] = Array.isArray(list) ? list : [];
  for (const item of items) {
    const fd = (item as { fd?: unknown } | null)?.fd;
    try {
      if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 4) { skipped.push(String(fd) + /* i18n-keep: relaunch.log and helper.log record */ ':번호 이상'); continue; }
      if (seen.has(fd)) { skipped.push(fd + /* i18n-keep: relaunch.log and helper.log record */ ':중복'); continue; }
      seen.add(fd);
      const target = (item as { target?: unknown }).target;
      if (typeof target !== 'string' || !/^(socket|pipe):\[\d+\]$/.test(target)) { skipped.push(fd + /* i18n-keep: relaunch.log and helper.log record */ ':대상 형식'); continue; }
      if (fs.readlinkSync('/proc/self/fd/' + fd) !== target) { skipped.push(fd + /* i18n-keep: relaunch.log and helper.log record */ ':대상 다름'); continue; }
      const flags = parseFlags(fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8'));
      if (flags === null) { skipped.push(fd + /* i18n-keep: relaunch.log and helper.log record */ ':플래그 해석 실패'); continue; }
      if (flags & 0o2000000) { skipped.push(fd + /* i18n-keep: relaunch.log and helper.log record */ ':O_CLOEXEC 있음'); continue; }
      fs.closeSync(fd);
      closed.push(fd + ':' + target);
    } catch (error) {
      skipped.push(String(fd) + ':' + ((error as { code?: unknown } | null)?.code || /* i18n-keep: relaunch.log and helper.log record */ '읽기·닫기 실패'));
    }
  }
  return { closed: closed, skipped: skipped };
}

/** Collect inheritable socket and pipe FDs without O_CLOEXEC for relaunch and apply.ts updates. Count disappearing FDs as read failures due to normal races. */
export function collectInheritable(): InheritScan & { list: InheritedFd[] } {
  const started = Date.now();
  const list: InheritedFd[] = [];
  let scanned = 0;
  let other = 0;
  let failed = 0;
  let names: string[];
  try {
    names = readdirSync('/proc/self/fd');
  } catch (error) {
    return { list, scanned, other, failed, ms: Date.now() - started, error: describe(error) };
  }
  const seen = new Set<number>();
  for (const name of names) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 4 || seen.has(fd)) continue;
    seen.add(fd);
    scanned += 1;
    let target: string;
    let flags: number | null;
    try {
      target = readlinkSync(`/proc/self/fd/${fd}`);
      flags = parseFdFlags(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'));
    } catch {
      failed += 1;
      continue;
    }
    if (flags === null) { failed += 1; continue; }
    if (flags & O_CLOEXEC) continue;
    if (CLOSABLE_TARGET.test(target)) list.push({ fd, target });
    else other += 1;
  }
  return { list, scanned, other, failed, ms: Date.now() - started };
}

/** Pure Node CommonJS helper using only require. Run via the app executable with ELECTRON_RUN_AS_NODE=1. */
const HELPER_SOURCE = /* i18n-keep: Source of the relaunch helper program. Its Korean text only goes to relaunch.log; failure reasons shown on screen are sent as codes that the parent translates. */ `
'use strict';
const fs = require('fs');
const cp = require('child_process');
const READY_WAIT_MS = 300000;
const COMMIT_LIMIT_MS = 30000;
const POLL_MS = 100;
const WATCH_MS = 10000;
let info = null;
let logFd = -1;
let committed = false;
let launched = false;
let finished = false;
let newPid = null;
const timers = new Set();
let readyTimer = null;

function later(fn, ms) {
  const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
  timers.add(timer);
  return timer;
}
function record(result) {
  if (logFd < 0) return;
  const line = new Date().toISOString() + ' | ' + (info ? info.launchId : '-') + ' | 부모 ' + (info ? info.parentPid : '-')
    + ' | 새 앱 ' + (newPid === null ? '-' : newPid) + ' | ' + result + '\\n';
  try { fs.writeSync(logFd, line); } catch (error) { /* Skip if the log cannot be written. */ }
}
function finish(code) {
  if (finished) return;
  finished = true;
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  if (logFd >= 0) { try { fs.closeSync(logFd); } catch (error) { /* Already closed. */ } logFd = -1; }
  try { if (process.connected) process.disconnect(); } catch (error) { /* Already disconnected. */ }
  process.exit(code);
}
function send(message) {
  try { process.send(message); } catch (error) { /* The parent already disconnected. */ }
}
const procStatOf = (${procStatOf.toString()});
const parseFdFlags = (${parseFdFlags.toString()});
const closeInheritedFds = (${closeInheritedFds.toString()});
function readStat(pid) {
  return procStatOf(function (path) { return fs.readFileSync(path, 'utf8'); }, pid);
}
function isGone(entry) {
  const read = readStat(entry.pid);
  if (read.result === 'gone') return true;
  if (read.result === 'alive' && entry.start !== null && read.start !== entry.start) return true;
  return false;
}
function stage(code, fn) {
  try {
    fn();
  } catch (error) {
    const failure = new Error(error && error.message || '');
    failure.failCode = code;
    throw failure;
  }
}
function fdFlags(fd) {
  return parseFdFlags(fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8'));
}
function closeInherited(list) {
  return closeInheritedFds(fs, list, parseFdFlags);
}
function describeOpenFds() {
  let names;
  try {
    names = fs.readdirSync('/proc/self/fd');
  } catch (error) {
    return '목록을 읽지 못함 · ' + (error && error.code || error);
  }
  const parts = [];
  for (const name of names) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 3 || fd === logFd) continue;
    try {
      const target = fs.readlinkSync('/proc/self/fd/' + fd);
      let flags = null;
      try { flags = fdFlags(fd); } catch (error) { flags = null; }
      if (flags !== null && (flags & 0o2000000)) continue;
      parts.push(fd + ':' + (target.charAt(0) === '/' ? '파일' : target) + (flags === null ? '(플래그 ?)' : ''));
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      parts.push(fd + ':?');
    }
  }
  return parts.length ? parts.join(', ') : '없음';
}
function ensureDisconnected(next) {
  let proceeded = false;
  const go = () => {
    if (proceeded) return;
    proceeded = true;
    next();
  };
  if (!process.connected) { go(); return; }
  process.once('disconnect', go);
  later(() => {
    if (proceeded) return;
    record('IPC 끊김을 2초 안에 확인하지 못함');
    go();
  }, 2000);
  try { process.disconnect(); } catch (error) { /* If already disconnected, proceed after the time limit. */ }
}
function prepare(message) {
  info = message;
  const cleanup = closeInherited(message.inherited);
  stage('parent', () => {
    if (process.ppid !== message.parentPid) throw new Error('');
    const parent = readStat(message.parentPid);
    if (parent.result !== 'alive' || parent.start !== message.parentStart) throw new Error('');
  });
  stage('exec', () => { fs.accessSync(message.exec, fs.constants.X_OK); });
  stage('cwd', () => { if (!fs.statSync(message.cwd).isDirectory()) throw new Error(''); });
  stage('log', () => { logFd = fs.openSync(message.logPath, 'a'); });
  const scan = message.inheritScan || {};
  record('물려받은 FD 정리 · 닫음 ' + cleanup.closed.length + '(' + cleanup.closed.join(', ') + ') · 건너뜀 ' + cleanup.skipped.length
    + '(' + cleanup.skipped.join(', ') + ') · 부모 조사 후보 ' + (Array.isArray(message.inherited) ? message.inherited.length : '?')
    + ' 그 밖 ' + scan.other + ' 읽기 실패 ' + scan.failed + ' ' + scan.ms + 'ms'
    + (scan.error ? ' · 부모가 FD 목록을 읽지 못함 · ' + scan.error : ''));
}
function launch() {
  if (launched) return;
  launched = true;
  const env = Object.assign({}, process.env);
  if (info.exec === env.APPIMAGE) {
    for (const key of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']) delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key === 'ELECTRON_RUN_AS_NODE' || key.indexOf('NODE_CHANNEL_') === 0) delete env[key];
  }
  record('새 앱에 넘어갈 수 있는 FD · ' + describeOpenFds());
  let child;
  try {
    child = cp.spawn(info.exec, info.args, { detached: true, cwd: info.cwd, stdio: ['ignore', logFd, logFd], env: env });
  } catch (error) {
    record('새 앱을 띄우지 못함 · ' + (error && error.message || error));
    finish(1);
    return;
  }
  newPid = child.pid === undefined ? null : child.pid;
  record('새 앱을 띄움');
  child.on('error', (error) => {
    record('새 앱 오류 · ' + (error && error.message || error));
    finish(1);
  });
  child.on('exit', (code, signal) => {
    record('새 앱이 10초 안에 끝남 · 코드 ' + code + ' · 신호 ' + signal);
    finish(1);
  });
  later(() => {
    record('10초 생존(준비 확인 아님)');
    child.unref();
    finish(0);
  }, WATCH_MS);
}
function waitThenLaunch(wait) {
  const deadline = Date.now() + COMMIT_LIMIT_MS;
  const poll = () => {
    if (wait.every(isGone)) { ensureDisconnected(() => launch()); return; }
    if (Date.now() > deadline) {
      record('기다리던 프로세스가 30초 안에 끝나지 않아 띄우지 않음');
      finish(1);
      return;
    }
    later(poll, POLL_MS);
  };
  poll();
}

process.on('uncaughtException', (error) => {
  record('도우미 예외 · ' + (error && error.stack || error) + (launched ? '' : ' · 띄우지 않음'));
  finish(1);
});
process.on('disconnect', () => {
  if (committed) return;
  record('확정 전에 연결이 끊겨 띄우지 않음');
  finish(1);
});
process.on('message', (message) => {
  if (!message || typeof message.type !== 'string') return;
  if (message.type === 'prepare' && !info) {
    try {
      prepare(message);
    } catch (error) {
      const failCode = error && error.failCode || 'other';
      const failDetail = error && error.message ? String(error.message) : '';
      record('준비 실패 · ' + failCode + ' · ' + failDetail);
      send({ type: 'fail', code: failCode, detail: failDetail });
      finish(1);
      return;
    }
    readyTimer = later(() => { record('5분 안에 확정이 없어 띄우지 않음'); finish(1); }, READY_WAIT_MS);
    send({ type: 'ready' });
  } else if (message.type === 'commit' && info && !committed) {
    committed = true;
    if (readyTimer) { clearTimeout(readyTimer); timers.delete(readyTimer); readyTimer = null; }
    const wait = Array.isArray(message.wait) ? message.wait : [];
    send({ type: 'committed' });
    waitThenLaunch(wait);
  } else if (message.type === 'cancel') {
    record('취소되어 띄우지 않음');
    finish(0);
  }
});
`;

/** Translate helper failure codes and append the system error detail verbatim. */
function helperFailureText(code: unknown, detail: unknown): string {
  const text = code === 'parent' ? t('desktop.restart.helperCheckParent')
    : code === 'exec' ? t('desktop.restart.helperCheckExec')
    : code === 'cwd' ? t('desktop.restart.helperCheckCwd')
    : code === 'log' ? t('desktop.restart.helperCheckLog')
    : t('desktop.restart.helperCheckOther');
  return typeof detail === 'string' && detail ? `${text} (${detail})` : text;
}

/** Bound readiness checks by waiting for one message. Reject on error, exit or timeout. */
function waitFor(child: ChildProcess, type: 'ready' | 'committed', ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => settle(new Error(t('desktop.restart.helperNoReply', { seconds: ms / 1000 }))), ms);
    const onMessage = (message: unknown): void => {
      const body = message as { type?: unknown; code?: unknown; detail?: unknown } | null;
      if (body?.type === type) settle();
      else if (body?.type === 'fail') settle(new Error(helperFailureText(body.code, body.detail)));
    };
    const onError = (error: Error): void => settle(error);
    const onExit = (code: number | null, signal: string | null): void => settle(new Error(t('desktop.restart.helperExited', { code: String(code), signal: String(signal) })));
    const settle = (error?: Error): void => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      if (error) reject(error); else resolve();
    };
    child.on('message', onMessage);
    child.on('error', onError);
    child.on('exit', onExit);
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function prepareLinuxRelaunch(options: LinuxRelaunchOptions): Promise<LinuxRelaunch> {
  const { args, launchId, logPath, log } = options;
  const exec = appExecutable();
  const own = readStat(process.pid);
  if (own.result !== 'alive') throw new Error(t('desktop.restart.helperOwnStart'));
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, 'a', 0o600);
  const inherit = collectInheritable();
  const { list: inherited, ...inheritScan } = inherit;
  log(inherit.error
    ? `다시 시작 도우미에 넘길 FD 목록을 읽지 못함 · ${inherit.error}`
    : `다시 시작 도우미에 넘길 FD 조사 · 정리 후보 ${inherited.length} · 그 밖의 O_CLOEXEC 없음 ${inherit.other} · 읽기 실패 ${inherit.failed} · ${inherit.ms}ms`);
  let child: ChildProcess;
  try {
    child = spawn(exec, ['-e', HELPER_SOURCE], {
      detached: true,
      stdio: ['ignore', 'ignore', fd, 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      cwd: process.cwd(),
    });
  } finally {
    closeSync(fd);
  }
  // A late error without an 'error' listener would crash the app.
  child.on('error', error => log(`다시 시작 도우미 오류 · ${describe(error)}`));
  const abandon = (): void => {
    try { child.kill(); } catch { /* Already exited. */ }
    try { child.disconnect(); } catch { /* Already disconnected. */ }
    child.unref();
  };
  try {
    const ready = waitFor(child, 'ready', READY_WAIT_MS);
    child.send({ type: 'prepare', parentPid: process.pid, parentStart: own.start, exec, args, cwd: process.cwd(), logPath, launchId, inherited, inheritScan });
    await ready;
  } catch (error) {
    abandon();
    throw error;
  }
  log(`다시 시작 도우미 준비 · 도우미 PID ${child.pid ?? '?'}`);
  const release = (): void => {
    try { child.disconnect(); } catch { /* Already disconnected. */ }
    child.unref();
  };
  return {
    async commit(waitPids: number[]): Promise<void> {
      const wait: Array<{ pid: number; start: string | null }> = [{ pid: process.pid, start: own.start }];
      for (const pid of waitPids) {
        if (pid === process.pid) continue;
        const read = readStat(pid);
        if (read.result === 'gone') continue;
        wait.push({ pid, start: read.result === 'alive' ? read.start : null });
      }
      try {
        const committed = waitFor(child, 'committed', COMMIT_WAIT_MS);
        child.send({ type: 'commit', wait });
        await committed;
      } catch (error) {
        abandon();
        throw error;
      }
      release();
    },
    cancel(): void {
      try { child.send({ type: 'cancel' }); } catch { /* Helper already exited. */ }
      release();
    },
  };
}
