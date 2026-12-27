// Linux update helper (Node CommonJS). Match helper-win.ts stages and records including job.json, move-log.json, result.json reason chains, health and failure markers and data-copies rollback.
// apply.ts detaches the current executable with ELECTRON_RUN_AS_NODE=1. Arguments are the work directory and optional job ID.
// Use w() for result codes. Embed the original functions for start values (owner.ts), /proc stat parsing and inherited FD cleanup (linux-relaunch.ts).
// Double backslashes in the TypeScript template and reserve backticks and interpolation syntax for embedded functions.
import { js, helperLimit, stage } from './helper-policy';
import type { UpdateWhyCode } from '../../shared/app-update';
import { closeInheritedFds, parseFdFlags, procStatOf } from '../linux-relaunch';
import { appImageMounts } from '../app-executable';
import { linuxStartOf } from './owner';
import { linuxRegistrationsScript } from './registrations';
import { BRIDGE_HOST_PATH, BRIDGE_HOST_SCRIPT } from './bridge-host';

const w = (code: UpdateWhyCode): string => code;

/** Linux CommonJS helper script taking the work directory and job ID. */
export function linuxHelperScript(): string {
  const SCRIPT =
  /* i18n-keep: Preserve legacy helper reason identifiers, comments and logs. The UI maps reasons via updateReasonText in backend-text.ts. */ `'use strict';
// Lair update helper. Swap, launch and check health. Roll back on failure.
// After interruption, use move-log.json and actual install, previous, staged and failed paths to resume or roll back.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const procStatOf = (${procStatOf.toString()});
const linuxStartOf = (${linuxStartOf.toString()});
const appImageMounts = (${appImageMounts.toString()});
const parseFdFlags = (${parseFdFlags.toString()});
const closeInheritedFds = (${closeInheritedFds.toString()});

// Close inherited FDs first using the launcher-provided environment list. Log once the path is known.
let FdCleanup = null;
try {
  const listText = process.env.LAIR_UPDATE_HELPER_FDS;
  if (listText) FdCleanup = closeInheritedFds(fs, JSON.parse(listText), parseFdFlags);
} catch (error) { FdCleanup = { closed: [], skipped: ['목록 해석 실패 ' + (error && error.message || error)] }; }
delete process.env.LAIR_UPDATE_HELPER_FDS;

const WorkDir = path.resolve(process.argv[2] || '.');
const ArgJobId = process.argv[3] || '';
const jobFile = path.join(WorkDir, 'job.json');
const SANDBOX = 'chrome-sandbox';
let LogPath = path.join(WorkDir, 'logs', 'helper.log');
let JobId = '';
let RbWhy = null;
let ClaimOk = false;
let ClaimHold = false;
let ClaimText = '';
let OwnStart = null;
let job = null;
let AppImage = false;
const OldAppDir = process.env.LAIR_UPDATE_HELPER_APPDIR;
let Install = '';
let Staged = '';
let Staging = '';
let PrevPath = '';
let FailedPath = '';
let Zip = '';
let ManifestSha = '';
let DataDir = '';
let FromExe = '';
let ToExe = '';
let LaunchArgs = [];
let WaitExit = 0;
let HealthTimeout = 0;
let Observe = 0;
let HealthFile = '';
let FailFile = '';
let StartGrace = ${helperLimit.grace};
let FailExitWait = ${helperLimit.failExit};
let Stale = '';
let Carry = false;
let Aside = '';
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms) { Atomics.wait(sleeper, 0, 0, ms); }
function getNow() { return new Date().toISOString(); }
function clock() { const at = performance.now(); return function () { return (performance.now() - at) / 1000; }; }
function readText(file) { return fs.readFileSync(file, 'utf8'); }
function writeLog(line) {
  try {
    fs.mkdirSync(path.dirname(LogPath), { recursive: true });
    fs.appendFileSync(LogPath, getNow() + ' ' + line + '\\n');
  } catch (error) { }
}
function message(error) { return String(error && error.message || error); }
function exists(file) { try { fs.lstatSync(file); return true; } catch (error) { return false; } }
function isFile(file) { try { return fs.statSync(file).isFile(); } catch (error) { return false; } }
function envInt(name, fallback) {
  const raw = process.env[name];
  return raw && /^[0-9]+$/.test(raw) ? Number(raw) : fallback;
}
// Bound memory when rechecking an entire AppImage.
function sha256(file) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// Return null for missing, empty or invalid JSON.
function readJson(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch (error) { return null; }
}
// Write JSON via a temporary sibling and rename. Return a boolean without throwing. Try up to three times, 200ms apart.
function writeJson(file, value) {
  const temp = file + '.' + process.pid + '.tmp';
  for (let attempt = 1; attempt <= ${helperLimit.write}; attempt++) {
    try {
      fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
      fs.renameSync(temp, file);
      return true;
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch (removeError) { }
      if (attempt >= ${helperLimit.write}) { writeLog('파일을 쓰지 못했어 ' + file + ' : ' + message(error)); return false; }
      sleep(${helperLimit.interval});
    }
  }
  return false;
}

// Reread job.json immediately before writing. Return the matching job, exit without writing on ID mismatch or return null if unreadable.
function jobForWrite() {
  const current = readJson(jobFile);
  if (!current) { writeLog('job.json 을 읽지 못했어'); return null; }
  if (String(current.jobId) !== JobId) {
    writeLog('job.json 의 작업 번호가 달라졌어. 아무것도 쓰지 않고 끝내');
    process.exit(2);
  }
  return current;
}
function setStage(stage) {
  const current = jobForWrite();
  if (current) {
    current.stage = stage;
    if (!current.stamps || typeof current.stamps !== 'object') current.stamps = {};
    current.stamps[stage] = getNow();
    if (writeJson(jobFile, current)) { writeLog('단계 ' + stage); return true; }
  }
  writeLog('단계 ' + stage + ' 을 job.json 에 쓰지 못했어');
  return false;
}
// On resume, update job.helperPid only if the job ID still matches.
function setHelperPid() {
  const current = jobForWrite();
  if (!current) { writeLog('job.helperPid 를 쓰지 못했어'); return; }
  if (Number(current.helperPid) === process.pid) return;
  current.helperPid = process.pid;
  if (writeJson(jobFile, current)) writeLog('job.helperPid 를 내 pid(' + process.pid + ')로 다시 씀'); else writeLog('job.helperPid 를 쓰지 못했어');
}
// Record before and after each move in move-log.json separately from job.stage.
function addMoveMark(name) {
  const current = jobForWrite();
  if (current) {
    const file = path.join(WorkDir, 'move-log.json');
    let log = readJson(file);
    if (!log || String(log.jobId) !== String(current.jobId) || !log.steps || typeof log.steps !== 'object') {
      log = { jobId: String(current.jobId), steps: {}, last: '' };
    }
    log.steps[name] = getNow();
    log.last = name;
    if (writeJson(file, log)) { writeLog('이동 기록 ' + name); return true; }
  }
  writeLog('이동 기록 ' + name + ' 을 쓰지 못했어');
  return false;
}
function testMoveMark(name) {
  const log = readJson(path.join(WorkDir, 'move-log.json'));
  if (!log || String(log.jobId) !== JobId || !log.steps || typeof log.steps !== 'object') return false;
  return Boolean(log.steps[name]);
}
function testResultDone() {
  const done = readJson(path.join(WorkDir, 'result.json'));
  return Boolean(done && String(done.jobId) === JobId);
}

// Log rollback record failures in the log and rollback-note.txt. Never block moves or relaunch of the old app.
function addRollbackNote(text) {
  writeLog('되돌림 기록 실패(계속 진행): ' + text);
  try { fs.appendFileSync(path.join(WorkDir, 'rollback-note.txt'), getNow() + ' job=' + JobId + ' ' + text + '\\n'); } catch (error) { }
}
function addRbMark(name) {
  if (!addMoveMark(name)) addRollbackNote('이동 기록 ' + name + ' 을 쓰지 못했어');
}

// Reason object { code, args?, inner? }. All argument values are strings.
function newWhy(code, params) {
  const why = { code: code };
  if (params && Object.keys(params).length > 0) why.args = params;
  return why;
}

// For result.json, callers supply the previous path only if the previous version exists.
function writeResult(outcome, reason, previous, why) {
  const current = jobForWrite();
  if (!current) return false;
  const result = { jobId: String(current.jobId), outcome: outcome, fromBuild: current.fromBuild, toBuild: current.toBuild, at: getNow() };
  if (reason) result.reason = reason;
  if (current.logPath) result.logPath = String(current.logPath);
  if (previous) result.previousPath = previous;
  if (why) result.why = why;
  return writeJson(path.join(WorkDir, 'result.json'), result);
}

// ---- Directory and process utilities never throw.
function newFolder(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); return true; }
  catch (error) { writeLog('폴더를 만들지 못했어 ' + dir + ' : ' + message(error)); return false; }
}
function removeFolder(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); return true; }
  catch (error) { writeLog('폴더를 지우지 못했어 ' + dir + ' : ' + message(error)); return false; }
}
// Never rename over an existing target, even an empty directory or file. Try up to five times, one second apart.
function movePath(from, to) {
  if (exists(to)) { writeLog('대상이 이미 있어 옮기지 않아: ' + to); return false; }
  for (let attempt = 1; attempt <= ${helperLimit.move}; attempt++) {
    if (!exists(from)) { writeLog('옮길 원본이 없어: ' + from); return false; }
    try {
      fs.renameSync(from, to);
      return true;
    } catch (error) {
      writeLog('이동 실패(' + attempt + '/${helperLimit.move}): ' + from + ' -> ' + to + ' ' + message(error));
      if (attempt >= ${helperLimit.move}) break;
      sleep(1000);
      if (${js.when('helperMoveStop', 'exists(from)', 'exists(to)')}) return false;
    }
  }
  return false;
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error && error.code === 'EPERM'); }
}
function exeOf(pid) {
  try { return fs.readlinkSync('/proc/' + pid + '/exe'); } catch (error) { return null; }
}
function under(file, dir) { return Boolean(dir) && file.indexOf(dir + '/') === 0; }
// The mount this process runs from if it is one of this app's images. The old mount stays listed for hosts Chrome started there.
function imageDir(exe, oldDir) {
  if (!exe) return null;
  if (under(exe, oldDir)) return oldDir;
  try { return appImageMounts(Install, readText('/proc/mounts')).find(function (dir) { return under(exe, dir); }) || null; } catch (error) { return null; }
}
// Check for executables under the install or previous directory. /proc reflects directory renames.
// Exclude zombies and other users' processes with unreadable exe links.
function installProcess(pid) {
  const exe = exeOf(pid);
  if (AppImage) return !!imageDir(exe, OldAppDir);
  return ${js.when('helperProcess', 'exe !== null', 'under(exe, Install)', 'under(exe, PrevPath)')};
}
// Chrome extension hosts take the absolute path to this install's ${BRIDGE_HOST_SCRIPT} as argument one. installProcess checks the executable.
// Stop hosts after swapping without waiting for them as apps. Reject unreadable arguments, other paths and later matches such as CLI arguments.
function bridgeHost(pid) {
  const dir = AppImage ? imageDir(exeOf(pid), OldAppDir) : Install;
  if (!dir) return false;
  try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0')[1] === path.join(dir, ${JSON.stringify(BRIDGE_HOST_PATH.join('/'))}); } catch (error) { return false; }
}
// Check for app processes excluding this helper and extension hosts. Assume busy if enumeration fails to avoid premature swaps.
function appRunning() {
  let names;
  try { names = fs.readdirSync('/proc'); } catch (error) { writeLog('프로세스 목록을 얻지 못해 남아 있는 것으로 봐'); return true; }
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (${js.when('helperBridge', 'installProcess(pid)', 'bridgeHost(pid)')}) return true;
  }
  return false;
}
// List extension host PIDs running installed executables, including the previous directory after swapping. Return an empty list on read failure.
function bridgeHostPids() {
  let names;
  try { names = fs.readdirSync('/proc'); } catch (error) { return []; }
  const pids = [];
  for (const name of names) {
    if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
    const pid = Number(name);
    if (${js.when('helperHost', 'installProcess(pid)', 'bridgeHost(pid)')}) pids.push(pid);
  }
  return pids;
}
// Stop only listed PIDs still running extension hosts. The wrapper uses the new installed executable on restart.
function stopBridgeHosts(pids) {
  for (const pid of pids) {
    if (!(${js.when('helperHost', 'installProcess(pid)', 'bridgeHost(pid)')})) continue;
    try { process.kill(pid, 'SIGTERM'); writeLog('브라우저 확장 연결 호스트(pid ' + pid + ')를 껐어'); } catch (error) { /* Already exited or owned by another user. */ }
  }
}

// Prefer the new executable name if present at the install path, otherwise the old one. Check disk even before swapping, after rollback or on resume.
function installedExe() {
  return exists(path.join(Install, ToExe)) ? ToExe : FromExe;
}

// Return launch success as a boolean. Skip running apps to avoid duplicates on resume.
// Build the new app path from the install directory and executable name. process.execPath may point to the previous version after swapping.
function startApp() {
  if (appRunning()) { writeLog('앱이 이미 떠 있어 켜지 않아'); return true; }
  try {
    const file = AppImage ? Install : path.join(Install, installedExe());
    const real = fs.realpathSync(file);
    if (real !== path.resolve(file)) throw new Error('EXECUTABLE_PATH_CHANGED');
    if (!fs.statSync(real).isFile()) throw new Error('EXECUTABLE_NOT_FILE');
    fs.accessSync(real, fs.constants.X_OK);
    // Inherit display and XDG settings. The new runtime supplies its own mount.
    const env = Object.assign({}, process.env);
    if (AppImage) for (const key of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']) delete env[key];
    for (const key of Object.keys(env)) {
      if (key === 'ELECTRON_RUN_AS_NODE' || key.indexOf('LAIR_UPDATE_HELPER_') === 0 || key.indexOf('NODE_CHANNEL_') === 0) delete env[key];
    }
    writeLog('spawn ' + file);
    const child = cp.spawn(file, LaunchArgs, { detached: true, stdio: 'ignore', cwd: WorkDir, env: env });
    child.on('error', function (error) { writeLog('켜기 오류: ' + message(error)); });
    if (child.pid === undefined) throw new Error('SPAWN_NO_PID');
    child.unref();
    return true;
  } catch (error) { writeLog('켜기 실패: ' + message(error)); return false; }
}

// Accept health only from a live process matching the job, build, executable and exact start time.
function testHealth() {
  try {
    const mark = readJson(HealthFile);
    if (${js.when('helperHealth', 'mark', 'String(mark.jobId) === JobId', 'String(mark.build) === String(job.toBuild)', "typeof mark.start === 'number'")}) return false;
    const pid = Number(mark.pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    const found = linuxStartOf(readText, pid, procStatOf);
    if (found.kind !== 'start' || found.ms !== mark.start) return false;
    const exe = exeOf(pid);
    if (AppImage) return pid !== process.pid && !!imageDir(exe);
    return exe !== null && exe === fs.realpathSync(path.join(Install, ToExe));
  } catch (error) { return false; }
}

// ---- Finalization functions below all exit.
// Take outcome, message, launch flag and reason. Commit stage, write result with previous path if present, then launch if requested.
function completeJob(outcome, reason, launch, why) {
  const previous = exists(PrevPath) ? PrevPath : '';
  // Always commit a terminal job.json stage. Use failed for unknown because JobStage lacks unknown.
  let final;
  ${js.choose('helperFinish', ["outcome === 'updated'", "outcome === 'rolled-back'", "outcome === 'held'"],
    ["final = 'failed';", "final = 'healthy';", "final = 'rolled-back';", "final = 'held';"])}
  const current = readJson(jobFile);
  if (${js.when('helperWriteStage', 'current', 'String(current.stage) === final')}) {
    if (!setStage(final) && outcome === 'rolled-back') addRollbackNote('단계 rolled-back 을 job.json 에 쓰지 못했어');
  }
  if (!writeResult(outcome, reason, previous, why)) {
    writeLog('result.json 을 쓰지 못했어');
    if (outcome === 'rolled-back') addRollbackNote('result.json 을 쓰지 못했어');
  }
  writeLog('끝 결과=' + outcome + ' 이유=' + reason);
  if (launch) {
    // Test only. Interrupt after committing the result but before launch.
    if (process.env.LAIR_UPDATE_HELPER_DIE_AT === 'after-result') { writeLog('시험 전용: 결과 쓴 뒤 켜기 전에 끊김'); process.exit(137); }
    // Record old-launch:done separately from the result and launch:done so interrupted old app launches can resume.
    if (startApp()) addMoveMark('old-launch:done'); else writeLog('켜기에 실패했어');
  }
  process.exit(0);
}
// Cannot proceed. Set stage failed and outcome unknown.
function stopStuck(reason, why) { completeJob('unknown', reason, false, why); }
// Wrap the rollback reason in stuck during rollback.
function stopStuckRb(reason, why) {
  if (RbWhy) why.inner = RbWhy;
  completeJob('unknown', reason, false, why);
}
// Before swapping or after undoing a swap, record held before launching the old app.
function stopHeld(reason, why) {
  setStage('held');
  completeJob('held', reason, true, why);
}

function propertyPath(value, key) {
  for (const part of key.split('.')) { if (value === null || typeof value !== 'object') return null; value = value[part]; }
  return value;
}

// For non-DB files, archive and restore the backup only if the current version exceeds the old one. Safe to repeat.
// If the current file is missing but newer and the backup exist, finish the interrupted copy from backup.
function restoreDataFiles() {
  const copies = path.join(WorkDir, 'data-copies', JobId);
  const manifest = readJson(path.join(copies, 'manifest.json'));
  if (!manifest || !DataDir) { writeLog('DB 밖 파일 사본 없음'); return; }
  const items = Array.isArray(manifest.items) ? manifest.items : [];
  for (const item of items) {
    const rel = item && typeof item.path === 'string' ? item.path : '';
    if (!rel) continue;
    const key = item.versionKey ? String(item.versionKey) : '';
    const current = path.join(DataDir, rel);
    const saved = path.join(copies, 'files', rel);
    const keep = path.join(copies, 'newer', rel);
    try {
      if (${js.when('helperSaved', 'key', 'isFile(saved)')}) { writeLog('DB 밖 파일 그대로 둠: ' + rel); continue; }
      ${js.choose('helperCopy', ['isFile(current)', 'isFile(keep)'], [
        '',
        /* i18n-keep: Helper recovery log. */ `
          fs.mkdirSync(path.dirname(current), { recursive: true });
          fs.copyFileSync(saved, current);
          writeLog('DB 밖 파일 사본을 제자리로 복사(이어 하기): ' + rel);
          continue;`,
        /* i18n-keep: Helper recovery log. */ "writeLog('DB 밖 파일 그대로 둠: ' + rel); continue;",
      ])}
      const nowVersion = propertyPath(readJson(current), key);
      const savedVersion = propertyPath(readJson(saved), key);
      if (${js.when('helperNewer', "typeof nowVersion === 'number'", "typeof savedVersion === 'number'", 'nowVersion > savedVersion')}) {
        fs.mkdirSync(path.dirname(keep), { recursive: true });
        fs.renameSync(current, keep);
        fs.copyFileSync(saved, current);
        writeLog('DB 밖 파일 되돌림: ' + rel + ' (새 쪽은 ' + path.join(copies, 'newer') + ' 에 보관)');
      } else writeLog('DB 밖 파일 버전 번호가 올라가지 않아 그대로 둠: ' + rel);
    } catch (error) { writeLog('DB 밖 파일 되돌리기 실패: ' + rel + ' ' + message(error)); }
  }
}

${linuxRegistrationsScript}

// ---- Carry the old root-owned setuid chrome-sandbox into the new version by rename when job.carrySandbox is set.
// Move the staged chrome-sandbox to Aside in staging. Check actual paths so interrupted operations can resume.
function sandboxSame(oldDir) {
  try {
    const old = path.join(oldDir, SANDBOX);
    const staged = path.join(Staged, SANDBOX);
    if (!fs.lstatSync(old).isFile() || !fs.lstatSync(staged).isFile()) { writeLog('chrome-sandbox 가 일반 파일이 아니야'); return false; }
    const same = sha256(old) === sha256(staged);
    if (!same) writeLog('chrome-sandbox 내용이 옛 버전과 새 버전에서 달라');
    return same;
  } catch (error) { writeLog('chrome-sandbox 를 대조하지 못했어: ' + message(error)); return false; }
}
// Restore pre-swap locations, old chrome-sandbox in oldDir and new in staging. Skip if nothing was set aside.
function sandboxBack(oldDir) {
  if (!Carry || !exists(Aside)) return true;
  const old = path.join(oldDir, SANDBOX);
  const staged = path.join(Staged, SANDBOX);
  let ok = true;
  if (${js.when('helperSandbox', 'exists(old)', 'exists(staged)')}) ok = movePath(staged, old);
  if (${js.when('helperAside', 'ok', 'exists(staged)')}) ok = movePath(Aside, staged);
  if (ok) addMoveMark('sandbox:back'); else writeLog('chrome-sandbox 를 교체 전 자리로 돌리지 못했어');
  return ok;
}
// On rollback, return the old chrome-sandbox from the failed version to the previous one. Leave the new one aside in staging.
// Use the install path if the previous version is already back there. Return true if it has the old chrome-sandbox.
function sandboxToOld() {
  if (!Carry) return true;
  // The prevMissing branch below handles a missing previous version.
  let dir;
  ${js.choose('helperSandboxTarget', ['exists(PrevPath)', "testMoveMark('back:prev-moved')"],
    ['return true;', 'dir = PrevPath;', 'dir = Install;'])}
  const from = path.join(FailedPath, SANDBOX);
  const to = path.join(dir, SANDBOX);
  if (exists(to)) return true;
  if (!exists(from)) { writeLog('이전 버전에 넣을 chrome-sandbox 가 없어: ' + from); return false; }
  addRbMark('back:sandbox-moving');
  if (movePath(from, to)) { addRbMark('back:sandbox-moved'); return true; }
  writeLog('chrome-sandbox 를 이전 버전에 다시 넣지 못했어');
  return false;
}
// If rollback fails and we reinstall the new version, return chrome-sandbox from the previous one. Return true if the new version has it.
function putNewBack() {
  let ok = true;
  const dir = exists(FailedPath) ? FailedPath : Install;
  if (${js.when('helperCarry', 'Carry', 'exists(dir)', 'exists(path.join(dir, SANDBOX))')}) {
    ok = movePath(path.join(PrevPath, SANDBOX), path.join(dir, SANDBOX));
    if (!ok) writeLog('chrome-sandbox 를 새 버전에 돌려주지 못했어');
  }
  if (exists(FailedPath)) movePath(FailedPath, Install);
  return ok;
}
// Locate chrome-sandbox for logging and diagnostics.
function sandboxPlaces() {
  const found = [];
  for (const dir of [Install, PrevPath, FailedPath, Staged]) { if (exists(path.join(dir, SANDBOX))) found.push(path.join(dir, SANDBOX)); }
  if (exists(Aside)) found.push(Aside);
  return found.length > 0 ? found.join(', ') : '찾지 못함';
}
// Clear the move log marker only if the job ID matches.
function dropMoveMarks(names) {
  const current = jobForWrite();
  const file = path.join(WorkDir, 'move-log.json');
  const log = readJson(file);
  if (!current || !log || String(log.jobId) !== String(current.jobId) || !log.steps || typeof log.steps !== 'object') return;
  let changed = false;
  for (const name of names) { if (log.steps[name]) { delete log.steps[name]; changed = true; } }
  if (changed) { if (writeJson(file, log)) writeLog('이동 기록 지움 ' + names.join(', ')); else writeLog('이동 기록을 지우지 못했어'); }
}
// If chrome-sandbox is misplaced, log its location and clear completion so retries recheck disk. Return a reason suffix.
function sandboxLost() {
  const where = sandboxPlaces();
  writeLog('chrome-sandbox 가 제자리에 없어. 있는 자리: ' + where);
  dropMoveMarks(['sandbox:back', 'back:sandbox-moved']);
  return '(chrome-sandbox 위치 ' + where + ')';
}
// If the app directory is installed but chrome-sandbox is misplaced, hold without confirming success or rollback.
function stopSandboxHeld(lead, inner) {
  const why = newWhy(inner ? '${w('sandboxRestore')}' : '${w('sandboxMove')}');
  if (inner) why.inner = inner;
  stopHeld(lead + ' ' + sandboxLost(), why);
}

function failedKept(rbWhy) {
  const why = newWhy('${w('failedKept')}', { a: String(FailedPath) });
  if (rbWhy) why.inner = rbWhy;
  return why;
}
// Finalize non-DB files, external registrations, stage and result before launching the old app. Nest the supplied reason in failedKept.
function completeRollback(reason, rbWhy) {
  RbWhy = rbWhy;
  restoreDataFiles();
  // Restore external registrations before launching the old app. Skip absent records. Safe to repeat.
  restoreRegistrations();
  if (!setStage('rolled-back')) addRollbackNote('단계 rolled-back 을 job.json 에 쓰지 못했어');
  completeJob('rolled-back', reason + ' (실패한 새 버전은 ' + FailedPath + ' 에 있어)', true, failedKept(rbWhy));
}

// ---- Rollback moves the installed new version aside as failed and restores the previous one. Check actual paths at each step for safe retries.
// Arguments are message, exit wait in seconds (normally 30), whether the new app reported failure, and rollback reason.
function invokeRollback(reason, wait, announced, rbWhy) {
  RbWhy = rbWhy;
  writeLog('되돌림 시작: ' + reason);
  if (!testMoveMark('back:begin')) addRbMark('back:begin');
  for (let i = 0; i < wait; i++) { if (!appRunning()) break; sleep(1000); }
  if (appRunning()) {
    writeLog('새 앱 프로세스가 끝나지 않아 되돌리지 않아');
    if (announced) stopStuckRb('새 버전이 실패를 알렸지만 끝나지 않았어(' + reason + ')', newWhy('${w('failedNotEnded')}'));
    stopStuckRb('새 앱 프로세스가 끝나지 않아 되돌리지 못했어(' + reason + ')', newWhy('${w('notEnded')}'));
  }
  // If restoring the previous version failed and reinstalling the new one was interrupted, preserve the intended outcome. Do not report a completed rollback.
  if (${js.when('helperStranded', "testMoveMark('back:new-restored')", "testMoveMark('back:prev-moved')")}) {
    writeLog('새 버전을 다시 놓은 기록이 있어 되돌림을 마치지 못한 결과로 끝내');
    // If the install path is empty and the new version is in the failed directory, finish reinstalling it. Continue even on failure.
    let lost = '';
    if ((${js.when('helperPutBack', 'exists(Install)', 'exists(FailedPath)')}) && !putNewBack()) lost = ' ' + sandboxLost();
    if (!exists(PrevPath)) stopStuck('이전 버전을 찾지 못해 되돌리지 못했어(이전 버전 자리 ' + PrevPath + ')' + lost, newWhy('${w('prevMissing')}', { a: String(PrevPath) }));
    stopStuckRb('이전 버전을 제자리로 옮기지 못했어(' + reason + ')' + lost, newWhy('${w('prevMoveFail')}'));
  }
  // (1) Move the new version to the failed path unless already there.
  if (${js.when('helperClear', "testMoveMark('back:failed-moved')", 'exists(FailedPath)', 'exists(Install)')}) {
    if (!newFolder(path.dirname(FailedPath))) stopStuckRb('실패한 새 버전 보관 폴더를 만들지 못했어(' + reason + ')', newWhy('${w('failedFolder')}'));
    addRbMark('back:failed-moving');
    if (!movePath(Install, FailedPath)) stopStuckRb('새 앱을 치우지 못해 되돌리지 못했어(' + reason + ')', newWhy('${w('clearNew')}'));
  }
  writeLog('새 앱을 ' + FailedPath + ' 로 옮김');
  addRbMark('back:failed-moved');
  // (1-2) Return the carried chrome-sandbox to the previous version. On failure still restore that version and hold below.
  const sandboxOk = sandboxToOld();
  // (2) Restore the previous version. On failure record back:new-restored just before reinstalling the new one.
  if (${js.when('helperRestore', "testMoveMark('back:prev-moved')", 'exists(Install)')}) {
    if (!exists(PrevPath)) {
      addRbMark('back:new-restored');
      const lost = putNewBack() ? '' : ' ' + sandboxLost();
      stopStuck('이전 버전을 찾지 못해 되돌리지 못했어(이전 버전 자리 ' + PrevPath + ')' + lost, newWhy('${w('prevMissing')}', { a: String(PrevPath) }));
    }
    addRbMark('back:prev-moving');
    if (!movePath(PrevPath, Install)) {
      writeLog('이전 버전을 제자리로 못 옮겨 새 앱을 다시 놓아');
      let lost = '';
      if (exists(FailedPath)) { addRbMark('back:new-restored'); if (!putNewBack()) lost = ' ' + sandboxLost(); }
      stopStuckRb('이전 버전을 제자리로 옮기지 못했어(' + reason + ')' + lost, newWhy('${w('prevMoveFail')}'));
    }
  }
  writeLog('이전 버전을 ' + Install + ' 로 되돌림');
  addRbMark('back:prev-moved');
  // Do not confirm rollback without the old chrome-sandbox in the previous version. Match non-DB files to the old version.
  if (!sandboxOk) {
    restoreDataFiles();
    restoreRegistrations();
    stopSandboxHeld('이전 버전을 제자리로 옮겼지만 chrome-sandbox 를 넣지 못해 되돌림을 마치지 못했어(' + reason + ', 실패한 새 버전은 ' + FailedPath + ' 에 있어)', failedKept(rbWhy));
  }
  completeRollback(reason, rbWhy);
}

// Read only reason from the failure marker, never raw JSON. Return empty text for unreadable or non-string values.
function failReason() {
  const mark = readJson(FailFile);
  if (mark && typeof mark.reason === 'string') return mark.reason.replace(/\\s+/g, ' ').slice(0, ${helperLimit.reason}).replace(/[\\uD800-\\uDBFF]$/, '');
  return '';
}
// Roll back with the prefix followed by a colon and the failure marker reason. Use only the prefix if unreadable.
function invokeRollbackFailed(lead, plainCode, detailCode, wait) {
  const text = failReason();
  if (text) invokeRollback(lead + ': ' + text, wait, true, newWhy(detailCode, { a: String(text) }));
  invokeRollback(lead, wait, true, newWhy(plainCode));
}

function removeOwnLock() {
  try {
    const lockPath = path.join(WorkDir, 'lock');
    const lock = readJson(lockPath);
    if (lock && Number(lock.pid) === process.pid) fs.unlinkSync(lockPath);
  } catch (error) { }
}
function lockOwner() {
  const lock = readJson(path.join(WorkDir, 'lock'));
  const pid = lock ? Number(lock.pid) : 0;
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}
function writeOwnLock() {
  if (writeJson(path.join(WorkDir, 'lock'), { pid: process.pid, startedAt: getNow() })) writeLog('잠금 파일을 내 pid(' + process.pid + ')로 다시 씀');
  else writeLog('잠금 파일을 쓰지 못했어(계속)');
}

// Only the exclusive creator of helper.claim ({pid, start}) may run. EEXIST signals contention.
// Link a fully written temporary file so contents appear atomically. Fall back to wx if links are unsupported.
// Node lacks flock, so claims survive owner death. Check start time as in owner.ts claimState and let only the reap lock holder remove stale claims.
function holderState(text) {
  let claim = null;
  try { claim = JSON.parse(text); } catch (error) { return 'unknown'; }
  const pid = claim && claim.pid;
  if (${js.when('helperClaimInvalid', "typeof pid === 'number'", 'Number.isInteger(pid)', 'pid > 0', "typeof claim.start === 'number'")}) return 'unknown';
  const found = linuxStartOf(readText, pid, procStatOf);
  ${js.choose('helperClaimOwner', ["found.kind === 'gone'", "found.kind === 'start'", 'found.ms === claim.start'],
    ["return 'unknown';", "return 'free';", "return 'held';"])}
}
// Exclusively create a claim or reap lock with ClaimText. Return ok, exists or error.
function makeClaim(file) {
  const text = ClaimText;
  const temp = file + '.' + process.pid + '.tmp';
  try {
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (error) { writeLog('도우미 표지 파일을 만들지 못했어(' + path.basename(file) + ', 교체하지 않음): ' + message(error)); return 'error'; }
  try {
    try {
      fs.linkSync(temp, file);
    } catch (error) {
      const code = error && error.code;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS' && code !== 'EXDEV') throw error;
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    return 'ok';
  } catch (error) {
    if (error && error.code === 'EEXIST') return 'exists';
    writeLog('도우미 표지 파일을 만들지 못했어(' + path.basename(file) + ', 교체하지 않음): ' + message(error));
    return 'error';
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { }
  }
}
// Only the exclusive creator of helper.claim.reap-<hash> may remove the dead owner's claim (dead).
// If the lock owner also died, leave its lock intact and include its contents in the next lock name hash. Never move or delete another owner's live claim or lock.
// Dead claim text cannot recur. Only one live lock holder may delete it, and only after rereading identical text under lock.
// Return ok for our new claim, retry for a changed claim, error if creation failed or lost for lost contention.
function reapClaim(claim, dead) {
  let chain = dead;
  for (let depth = 0; depth < 3; depth++) {
    const reap = claim + '.reap-' + crypto.createHash('sha256').update(chain).digest('hex').slice(0, 32);
    const made = makeClaim(reap);
    if (made === 'error') return 'lost';
    if (made === 'exists') {
      let text;
      try { text = fs.readFileSync(reap, 'utf8'); } catch (error) { return error && error.code === 'ENOENT' ? 'retry' : 'lost'; }
      // Yield to a live or unknown reaper. Try the next name only for a dead owner.
      if (holderState(text) !== 'free') return 'lost';
      chain = chain + '\\n' + text;
      continue;
    }
    let result = 'retry';
    try {
      let now = null;
      try { now = fs.readFileSync(claim, 'utf8'); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
      if (now === dead) {
        fs.unlinkSync(claim);
        writeLog('죽은 도우미의 표지를 치웠어');
        const again = makeClaim(claim);
        result = again === 'exists' ? 'retry' : again;
      }
    } catch (error) { writeLog('죽은 도우미 표지를 치우지 못했어: ' + message(error)); result = 'lost'; }
    // Release only our own reap lock. No one can replace it while we live.
    try { fs.unlinkSync(reap); } catch (error) { }
    return result;
  }
  return 'lost';
}
// Exit 3 without writing anything if another live helper holds the claim or ownership is unknown.
// On other creation errors return without a claim (ClaimOk stays false). The caller moves nothing.
function openHelperClaim() {
  const mine = linuxStartOf(readText, process.pid, procStatOf);
  if (mine.kind !== 'start') { writeLog('내 시작 값을 읽지 못해 도우미 표지 없이 가(교체하지 않음)'); return; }
  OwnStart = mine.ms;
  ClaimText = JSON.stringify({ pid: process.pid, start: OwnStart });
  const claim = path.join(WorkDir, 'helper.claim');
  for (let attempt = 0; attempt < ${helperLimit.claimTries}; attempt++) {
    const made = makeClaim(claim);
    if (made === 'ok') { ClaimOk = true; return; }
    if (made === 'error') return;
    let text;
    try { text = fs.readFileSync(claim, 'utf8'); } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      writeLog('도우미 표지를 읽지 못해 아무것도 쓰지 않고 끝내: ' + message(error));
      process.exit(3);
    }
    const state = holderState(text);
    if (state === 'held') { writeLog('다른 도우미가 이 작업 폴더를 쥐고 있어 아무것도 쓰지 않고 끝내'); process.exit(3); }
    if (state === 'unknown') { writeLog('도우미 표지 주인을 확인하지 못해 아무것도 쓰지 않고 끝내'); process.exit(3); }
    // Only the reap lock holder may remove the dead owner's claim and create ours.
    const reaped = reapClaim(claim, text);
    if (reaped === 'ok') { ClaimOk = true; return; }
    if (reaped === 'error') return;
    if (reaped === 'lost') { writeLog('죽은 도우미 표지 회수를 다른 도우미가 맡았거나 확인하지 못해 아무것도 쓰지 않고 끝내'); process.exit(3); }
  }
  writeLog('도우미 표지를 잡지 못해 아무것도 쓰지 않고 끝내');
  process.exit(3);
}
// Remove only our own claim on exit.
function removeOwnClaim() {
  if (!ClaimOk) return;
  const claim = path.join(WorkDir, 'helper.claim');
  try { if (fs.readFileSync(claim, 'utf8') === ClaimText) fs.unlinkSync(claim); } catch (error) { }
}

// After claiming, keep our lock or write our PID for a missing or dead owner. Exclusive ownership prevents conflicting writes.
// If another live owner is an installed app shutting down, wait for exit and retry takeover.
// Treat a process outside the install as PID reuse. Overwrite with our PID only while holding the claim.
function initializeLock() {
  let waited = false;
  let owner = 0;
  for (let round = 0; round < ${helperLimit.lockRounds}; round++) {
    owner = lockOwner();
    if (owner === process.pid) return;
    if (${js.when('helperOwner', 'owner <= 0', 'pidAlive(owner)')}) { writeOwnLock(); return; }
    if (!installProcess(owner)) {
      if (ClaimOk) {
        writeLog('잠금 주인(pid ' + owner + ')이 이 설치본 앱이 아니라 다시 쓰인 pid 로 보고 내 pid 로 다시 써');
        writeOwnLock();
      } else writeLog('표지 없이 살아 있는 잠금 주인(pid ' + owner + ')은 덮지 않아');
      return;
    }
    if (!waited) {
      waited = true;
      writeLog('잠금 주인(pid ' + owner + ')이 설치 자리 안 앱이라 끝나기를 기다려');
      const elapsed = clock();
      while (${js.when('helperWaitOwner', 'elapsed() < WaitExit', 'pidAlive(owner)')}) sleep(1000);
    }
  }
  writeLog('잠금 주인(pid ' + owner + ')이 아직 살아 있지만 잠금은 그대로 두고 계속해');
}

function run() {
  // Acquire the exclusive helper claim first. Handle failure after logging initial state and before lock takeover.
  openHelperClaim();
  // Read the job and briefly wait for the launcher to write our PID to job.helperPid to avoid racing writes. If absent, write it ourselves below.
  const first = readJson(jobFile);
  if (first && first.logPath) LogPath = String(first.logPath);
  if (FdCleanup) writeLog('물려받은 FD 정리 · 닫음 ' + FdCleanup.closed.length + '(' + FdCleanup.closed.join(', ') + ') · 건너뜀 ' + FdCleanup.skipped.length + '(' + FdCleanup.skipped.join(', ') + ')');
  // An environment variable signals app launch. App-launched helpers wait up to 40s for handoff.
  const managed = process.env.LAIR_UPDATE_HELPER_MANAGED === '1';
  delete process.env.LAIR_UPDATE_HELPER_MANAGED;
  const tries = managed ? ${helperLimit.managed} : ${helperLimit.handover};
  let handedOver = false;
  for (let i = 0; i < tries; i++) {
    const probe = readJson(jobFile);
    if (probe && Number(probe.helperPid) === process.pid) { handedOver = true; break; }
    sleep(${helperLimit.interval});
  }
  if (${js.when('helperHandoff', 'managed', 'handedOver')}) {
    writeLog('앱이 도우미 pid 를 넘겨받았다고 적지 않아 아무것도 쓰지 않고 끝내');
    process.exit(4);
  }
  job = readJson(jobFile);
  if (!job) { writeLog('job.json 을 읽지 못해 아무것도 하지 않고 끝내'); process.exit(1); }
  JobId = job.jobId ? String(job.jobId) : '';
  if (${js.when('helperMismatch', 'ArgJobId', 'JobId === ArgJobId')}) {
    writeLog('인자의 작업 번호(' + ArgJobId + ')와 job.json 의 작업 번호(' + JobId + ')가 달라 아무것도 쓰지 않고 끝내');
    process.exit(2);
  }
  const stage0 = String(job.stage || '');
  const text = function (value) { return typeof value === 'string' ? value : ''; };
  const trim = function (value) { return value.length > 1 ? value.replace(/\\/+$/, '') : value; };
  AppImage = text(job.platform).endsWith('-appimage');
  Install = trim(text(job.installPath));
  Staged = trim(text(job.stagedApp));
  Staging = trim(text(job.stagingDir));
  PrevPath = trim(text(job.previousPath));
  FailedPath = trim(text(job.failedPath));
  Zip = text(job.zipPath);
  ManifestSha = text(job.manifestSha256);
  DataDir = text(job.dataDir);
  // Legacy jobs use executable for both from and to.
  FromExe = text(job.fromExecutable) || text(job.executable);
  ToExe = text(job.toExecutable) || text(job.executable);
  if (${js.when('helperMissing', 'JobId', 'Install', 'Staged', 'PrevPath', 'FailedPath')}) {
    writeLog('job.json 에서 필요한 값을 읽지 못해 아무것도 하지 않고 끝내');
    process.exit(1);
  }
  // If unspecified, use the current executable name since it runs this helper.
  if (!FromExe) FromExe = path.basename(process.execPath);
  if (!ToExe) ToExe = path.basename(process.execPath);
  LaunchArgs = job.launch && Array.isArray(job.launch.args) ? job.launch.args.map(function (value) { return String(value); }) : [];
  WaitExit = Number(job.waitExitSeconds) || 0;
  HealthTimeout = Number(job.healthTimeoutSeconds) || 0;
  Observe = Number(job.observeSeconds) || 0;
  HealthFile = path.join(WorkDir, 'health-' + JobId + '.json');
  FailFile = path.join(WorkDir, 'fail-' + JobId + '.json');
  StartGrace = envInt('LAIR_UPDATE_HELPER_START_GRACE', ${helperLimit.grace});
  FailExitWait = envInt('LAIR_UPDATE_HELPER_FAIL_EXIT_WAIT', ${helperLimit.failExit});
  Stale = PrevPath + '.old';
  Carry = !AppImage && job.carrySandbox === true;
  Aside = path.join(Staging || path.dirname(Staged), SANDBOX + '.lair-new');
  writeLog('도우미 시작 job=' + JobId + ' 단계=' + stage0 + ' install=' + Install + ' staged=' + Staged + ' from=' + FromExe + ' to=' + ToExe + (Carry ? ' chrome-sandbox 잇기' : ''));

  // ---- Resume by checking actual paths for signs of interruption.
  let resume = 'normal';
  const I = exists(Install) ? 1 : 0;
  const P = exists(PrevPath) ? 1 : 0;
  const S = exists(Staged) ? 1 : 0;
  const F = exists(FailedPath) ? 1 : 0;
  writeLog('시작 상태: 설치본=' + I + ' 이전판=' + P + ' 준비=' + S + ' 실패판=' + F);

  // Without the exclusive claim, move nothing. On first run wait for the old app to exit, then hold and relaunch it.
  if (!ClaimOk) {
    if (stage0 === '${stage.defer}') ClaimHold = true;
    else if (${js.when('helperClaim', `${JSON.stringify(stage.terminal)}.indexOf(stage0) >= 0`, 'testResultDone()')}) { }
    else {
      writeLog('도우미 표지 없이 이어 하기를 하지 않고 끝내(단계 ' + stage0 + ')');
      process.exit(1);
    }
  }

  initializeLock();
  setHelperPid();

  if (stage0 === '${stage.done}') resume = 'done';
  else if (${JSON.stringify(stage.terminal)}.indexOf(stage0) >= 0) {
    if (testResultDone()) {
      writeLog('이미 끝난 작업이야(' + stage0 + ')');
      // A committed result may precede an interrupted launch. Without a launch marker, launch only after checking for running processes.
      if (${js.when('helperReopen', `stage0 === '${stage.failed}'`, "testMoveMark('old-launch:done')")}) {
        if (startApp()) addMoveMark('old-launch:done'); else writeLog('켜기에 실패했어');
      }
      process.exit(0);
    }
    if (stage0 === '${stage.rollback}') completeRollback('도우미가 끊겨 마무리만 이어 했어', newWhy('${w('resumeTail')}'));
    if (stage0 === '${stage.hold}') completeJob('held', '도우미가 끝나기 전에 끊겨 멈춘 것으로 마무리했어', true, newWhy('${w('heldCut')}'));
    completeJob('unknown', '도우미가 끊겨 마무리하지 못했어(단계 ' + stage0 + ')', false, newWhy('${w('helperCut')}', { a: String(stage0) }));
  }

  if (resume === 'normal') {
    let nextMove;
    ${js.choose('helperProceed', [
      "testMoveMark('back:begin')",
      'false',
      'I',
      js.when('helperResume', 'S', "testMoveMark('swap:new-moving')", 'false', `stage0 === '${stage.swapped}'`, `stage0 === '${stage.watch}'`),
    ], ["nextMove = 'normal';", "nextMove = 'back';", "nextMove = 'exchange';", "nextMove = 'restore';", "nextMove = 'resume';"])}
    if (nextMove === 'back') {
      writeLog('되돌림 도중 끊긴 기록이 있어 되돌림을 이어');
      invokeRollback('이전 도우미가 되돌리다 끊겨 이어 했어', ${helperLimit.rollback}, false, newWhy('${w('prevHelperCut')}'));
    } else if (nextMove === 'restore') {
      if (${js.when('helperRecover', 'P === 1', "testMoveMark('swap:old-moving')")}) {
        writeLog('교체 도중 끊겨 설치본 자리가 비었어. 이전 버전을 제자리로 돌려');
        const sandboxOk = sandboxBack(PrevPath);
        if (movePath(PrevPath, Install)) {
          if (!sandboxOk) stopSandboxHeld('교체 도중 끊겨 이전 버전을 제자리로 돌렸지만 chrome-sandbox 를 돌리지 못했어', newWhy('${w('swapInterrupted')}'));
          stopHeld('교체 도중 끊겨 이전 버전을 제자리로 돌렸어', newWhy('${w('swapInterrupted')}'));
        }
        stopStuck('교체 도중 끊긴 뒤 이전 버전을 제자리로 돌리지 못했어(이전 버전 위치 ' + PrevPath + ')' + (sandboxOk ? '' : ' ' + sandboxLost()), newWhy('${w('swapCutNoRestore')}', { a: String(PrevPath) }));
      }
      stopStuck('설치본 자리가 비었고 이전 버전도 찾지 못했어(이전 버전 자리 ' + PrevPath + ', 준비 ' + Staged + ', 실패 버전 ' + FailedPath + ')', newWhy('${w('emptyInstall')}', { a: String(PrevPath), b: String(Staged), c: String(FailedPath) }));
    } else if (nextMove === 'resume') {
      // The new version is already installed.
      resume = stage0 === '${stage.watch}' ? 'health' : 'launch';
      writeLog('새 버전이 이미 설치본 자리에 있어 이어: ' + resume);
    }
  }

  // On resume after swap, pre-swap hosts are indistinguishable. Stop hosts from both install and previous paths since the new app has not started.
  if (resume === 'launch') stopBridgeHosts(bridgeHostPids());

  if (resume === 'normal') {
    // ---- (1) Wait for old app processes except this helper to exit.
    if (!setStage('waiting-exit')) stopHeld('단계를 기록하지 못해 아무것도 바꾸지 않았어', newWhy('${w('stageNotWritten')}'));
    const waitClock = clock();
    while (appRunning()) {
      if (waitClock() >= WaitExit) {
        writeLog('옛 앱 프로세스가 ' + WaitExit + ' 초 안에 끝나지 않았어');
        stopHeld('앱 프로그램이 아직 남아 있어', newWhy('${w('appStillRunning')}'));
      }
      sleep(1000);
    }
    writeLog('옛 앱 프로세스 없음');
    if (ClaimHold) stopHeld('작업 폴더 표지를 잡지 못해 아무것도 바꾸지 않았어', newWhy('${w('helperClaim')}'));

    // ---- (2) Recheck the signed image or the verified package manifest immediately before swapping.
    let manifestFile = Staged;
    if (!AppImage) {
      const candidates = [path.join(Staged, 'package-manifest.json'), path.join(path.dirname(Staged), 'package-manifest.json')];
      if (Staging) candidates.push(path.join(Staging, 'package-manifest.json'));
      manifestFile = candidates.find(isFile);
      if (!manifestFile) stopHeld('package-manifest.json 을 찾지 못했어', newWhy('${w('manifestMissing')}'));
    }
    let actualSha = '';
    try {
      if (!AppImage || fs.lstatSync(Staged).isFile()) actualSha = sha256(manifestFile);
    } catch (error) { writeLog('해시를 읽지 못했어: ' + message(error)); }
    if (${js.when('helperManifest', 'actualSha', 'actualSha === ManifestSha.toLowerCase()')}) {
      if (AppImage) stopHeld('AppImage 해시 불일치', newWhy('${w('appFileHash')}', { a: path.basename(Staged) }));
      stopHeld('확인표가 검증 때와 달라(package-manifest.json 해시 불일치)', newWhy('${w('manifestHash')}'));
    }
    writeLog('재검증 통과');

    // ---- (3) Record before and after each swap move. If the first record fails, hold without moving.
    // Record extension hosts just before swapping. Stop only those afterward, leaving hosts started with the new executable alone.
    const oldHosts = bridgeHostPids();
    if (!newFolder(path.dirname(PrevPath))) stopHeld('이전 버전 보관 폴더를 만들지 못했어', newWhy('${w('prevFolderMake')}'));
    // If carrying chrome-sandbox, restore any interrupted aside move and check it before moving anything else.
    if (Carry) {
      if (!sandboxBack(Install)) stopSandboxHeld('chrome-sandbox 를 새 버전에 옮기지 못했어', null);
      if (!sandboxSame(Install)) stopHeld('chrome-sandbox 가 옛 버전과 새 버전에서 달라', newWhy('${w('sandboxMismatch')}'));
    }
    // Set aside any older backup and delete it only after the new backup is in place.
    if (exists(PrevPath)) {
      if (path.basename(path.dirname(PrevPath)) !== '.lair-previous') stopHeld('이전 버전 자리가 예상한 곳이 아니야(' + PrevPath + ')', newWhy('${w('prevUnexpected')}', { a: String(PrevPath) }));
      if (exists(Stale)) removeFolder(Stale);
      if (!addMoveMark('swap:stale-moving')) stopHeld('이동 기록을 쓰지 못해 아무것도 옮기지 않았어', newWhy('${w('moveLogNothing')}'));
      if (!movePath(PrevPath, Stale)) stopHeld('옛 이전 버전을 치우지 못했어', newWhy('${w('stalePrev')}'));
    }
    if (!addMoveMark('swap:old-moving')) stopHeld('이동 기록을 쓰지 못해 아무것도 옮기지 않았어', newWhy('${w('moveLogNothing')}'));
    writeLog('이동 전: ' + Install + ' -> ' + PrevPath);
    if (!movePath(Install, PrevPath)) {
      if (${js.when('helperStale', 'exists(Stale)', 'exists(PrevPath)')}) movePath(Stale, PrevPath);
      stopHeld('설치 폴더를 이전 버전 자리로 옮기지 못했어', newWhy('${w('installToPrev')}'));
    }
    writeLog('이동 후: 설치본이 ' + PrevPath + ' 에 있음');
    if (process.env.LAIR_UPDATE_HELPER_DIE_AT === 'after-old-move') { writeLog('시험 전용: 여기서 끊김'); process.exit(137); }
    // On mid-swap hold, restore pre-swap chrome-sandbox locations and return the previous version to the install path.
    // If chrome-sandbox restoration fails, hold with sandboxRestore wrapping the original reason.
    const holdBack = function (reason, why, stuckReason, stuckWhy) {
      const sandboxOk = sandboxBack(PrevPath);
      if (movePath(PrevPath, Install)) {
        if (!sandboxOk) stopSandboxHeld(reason + ', chrome-sandbox 를 이전 버전에 돌리지 못했어', why);
        stopHeld(reason, why);
      }
      stopStuck(stuckReason + (sandboxOk ? '' : ' ' + sandboxLost()), stuckWhy);
    };
    const logLost = function () {
      holdBack('이동 기록을 쓰지 못해 이전 버전을 제자리로 돌렸어', newWhy('${w('moveLogRestored')}'),
        '이동 기록을 쓰지 못했고 이전 버전도 제자리로 돌리지 못했어(이전 버전 위치 ' + PrevPath + ')', newWhy('${w('moveLogNoRestore')}', { a: String(PrevPath) }));
    };
    if (!addMoveMark('swap:old-moved')) logLost();
    // (3-2) Recheck contents just before moving, set the new chrome-sandbox aside and rename the old one into place preserving ownership and setuid.
    if (Carry) {
      const sandboxFail = function (reason, code) {
        holdBack(reason, newWhy(code), '교체 도중 실패했고 이전 버전도 되돌리지 못했어(이전 버전 위치 ' + PrevPath + ')', newWhy('${w('swapFailedNoRestore')}', { a: String(PrevPath) }));
      };
      if (!sandboxSame(PrevPath)) sandboxFail('chrome-sandbox 가 옛 버전과 새 버전에서 달라', '${w('sandboxMismatch')}');
      if (!addMoveMark('sandbox:new-aside-moving')) logLost();
      if (!movePath(path.join(Staged, SANDBOX), Aside)) sandboxFail('chrome-sandbox 를 새 버전에 옮기지 못했어', '${w('sandboxMove')}');
      if (!addMoveMark('sandbox:old-moving')) logLost();
      if (!movePath(path.join(PrevPath, SANDBOX), path.join(Staged, SANDBOX))) sandboxFail('chrome-sandbox 를 새 버전에 옮기지 못했어', '${w('sandboxMove')}');
      addMoveMark('sandbox:old-moved');
    }
    if (!addMoveMark('swap:new-moving')) logLost();
    writeLog('이동 전: ' + Staged + ' -> ' + Install);
    if (!movePath(Staged, Install)) {
      writeLog('새 앱을 설치 자리로 옮기지 못해 이전 버전을 되돌려');
      holdBack('새 앱을 설치 자리로 옮기지 못했어', newWhy('${w('newToInstall')}'),
        '교체 도중 실패했고 이전 버전도 되돌리지 못했어(이전 버전 위치 ' + PrevPath + ')', newWhy('${w('swapFailedNoRestore')}', { a: String(PrevPath) }));
    }
    writeLog('이동 후: 새 앱이 ' + Install + ' 에 있음');
    addMoveMark('swap:new-moved');
    // Stop surviving extension hosts including those under the previous path after swapping. Earlier shutdown would allow restarts with the old executable during revalidation.
    stopBridgeHosts(oldHosts);
    // Delete the older backup only after installing the new version to avoid lengthy deletion while the install path is empty.
    if (exists(Stale)) removeFolder(Stale);
    if (!setStage('swapped')) invokeRollback('교체 뒤 단계를 기록하지 못했어', ${helperLimit.rollback}, false, newWhy('${w('stageSwapped')}'));
    resume = 'launch';
  }

  // ---- (4) Commit launched before starting the new app so it recognizes a trial launch.
  if (resume === 'launch') {
    // If the executable name changes, update autostart and lair:// handler desktop entries before launch.
    // Return immediately for identical executable names. Skip on resume if reg:applied exists.
    const registrationFail = applyRegistrations();
    if (registrationFail) invokeRollback('바깥 등록을 새 실행 파일로 바꾸지 못했어(' + registrationFail + ')', ${helperLimit.rollback}, false, newWhy('${w('registrationsFailed')}', { a: String(registrationFail) }));
    if (!setStage('launched')) invokeRollback('켜기 전에 단계를 기록하지 못했어', ${helperLimit.rollback}, false, newWhy('${w('stageLaunch')}'));
    // Skip launch if a user launch during swapped already produced a health or failure marker. Avoid restarting a failed app.
    if (${js.when('helperReady', 'testHealth()', 'isFile(FailFile)')}) writeLog('새 앱이 이미 건강·실패 표시를 남겨 켜지 않아');
    else if (startApp()) addMoveMark('launch:done'); else writeLog('새 앱 켜기 명령이 실패했어(프로세스 관찰로 이어 판단)');
  } else if (${js.when('helperRetryLaunch', "resume === 'health'", "testMoveMark('launch:done')", 'testHealth()', 'isFile(FailFile)')}) {
    // Interruption may follow launched but precede startup. Launch only if the process check finds no instance.
    if (startApp()) addMoveMark('launch:done'); else writeLog('새 앱 켜기 명령이 실패했어(프로세스 관찰로 이어 판단)');
  }

  if (resume !== 'done') {
    // ---- (5) Check health.
    const healthClock = clock();
    let seen = false;
    while (healthClock() < HealthTimeout) {
      ${js.choose('helperWatch', ['isFile(FailFile)', 'testHealth()', 'appRunning()', 'seen', 'healthClock() >= StartGrace'], [
        '',
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `invokeRollbackFailed('새 앱이 실패를 알렸어', '${w('reported')}', '${w('reportedDetail')}', FailExitWait);`,
        `break;`,
        `seen = true;`,
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `invokeRollback('새 앱이 건강 표시 전에 끝났어', ${helperLimit.rollback}, false, newWhy('${w('endBeforeHealth')}'));`,
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `invokeRollback('새 앱 프로세스가 뜨지 않았어', ${helperLimit.rollback}, false, newWhy('${w('notStarted')}'));`,
      ])}
      sleep(2000);
    }

    ${js.choose('helperTimeout', ['testHealth()', 'appRunning()'], [
      '',
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `writeLog('건강 표시는 없지만 새 앱이 살아 있어 죽이지 않고 끝내'); completeJob('unknown', '건강 표시를 ' + HealthTimeout + ' 초 안에 보지 못했지만 새 앱은 켜져 있어', false, newWhy('${w('healthMissed')}', { a: String(HealthTimeout) }));`,
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `invokeRollback('건강 표시 없이 새 앱이 끝났어', ${helperLimit.rollback}, false, newWhy('${w('endNoHealth')}'));`,
    ])}
    writeLog('건강 표시 확인, ' + Observe + ' 초 관찰');
    const observeClock = clock();
    while (observeClock() < Observe) {
      // Even after health confirmation, roll back on reported failure. Wait for the new app to exit on its own.
      ${js.choose('helperObserve', ['isFile(FailFile)', 'testHealth()'], [
        '',
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `invokeRollbackFailed('관찰 중 새 앱이 실패를 알렸어', '${w('obsReported')}', '${w('obsReportedDetail')}', FailExitWait);`,
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `invokeRollback('관찰 중 새 앱이 끝났어', ${helperLimit.rollback}, false, newWhy('${w('obsEnded')}'));`,
      ])}
      sleep(1000);
    }
    if (isFile(FailFile)) invokeRollback('관찰 끝에 새 앱이 실패 표시를 남겼어', FailExitWait, true, newWhy('${w('obsMark')}'));
  }

  setStage('healthy');
  // Remove staging leftovers including the reserved chrome-sandbox and downloaded package. Keep .lair-previous for manual rollback.
  if (${js.when('helperCleanup', 'Staging', "path.basename(Staging).indexOf('.lair-update-') === 0")}) removeFolder(Staging);
  try { if (${js.when('helperCleanZip', 'Zip', 'isFile(Zip)')}) fs.unlinkSync(Zip); } catch (error) { writeLog('받은 꾸러미를 지우지 못했어'); }
  completeJob('updated', '', false, null);
}

// On every exit remove the lock only for our PID and the claim only if ours.
process.on('exit', function () { removeOwnLock(); removeOwnClaim(); });
try {
  run();
} catch (error) {
  writeLog('예상 못 한 예외: ' + message(error));
  process.exit(1);
}
`;
  return SCRIPT;
}
