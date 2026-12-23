// apply.ts writes this macOS update helper to the work directory and launches it detached.
// Pass the work directory and optional job ID. Use only osascript (JXA) for job.json, result.json and move-log.json because macOS may lack python3.
// Write commands return MISMATCH without writing for a different job ID. Exit codes indicate write failures.
// Escape shell interpolation markers and double backslashes in this TypeScript template.
// Record both human-readable reason and why code in the result file. Use w() exclusively so tsc catches invalid codes.
import { js, sh, helperLimit, stage } from './helper-policy';
import type { UpdateWhyCode } from '../../shared/app-update';
import { macRegistrationsScript } from './registrations';
import { BRIDGE_HOST_SCRIPT, MAC_BRIDGE_HOST_PATH } from './bridge-host';

const w = (code: UpdateWhyCode): string => code;

/** macOS zsh helper script requiring the work directory argument. */
export function macHelperScript(): string {
  const JXA_SOURCE =
  /* i18n-keep: Preserve legacy helper reason identifiers, comments and logs. The UI maps reasons via updateReasonText in backend-text.ts. */ `ObjC.import('Foundation');
function readText(path) {
  var s = $.NSString.stringWithContentsOfFileEncodingError($(path), $.NSUTF8StringEncoding, $());
  return s.isNil() ? null : ObjC.unwrap(s);
}
function writeText(path, text) {
  var ok = $(text).writeToFileAtomicallyEncodingError($(path), true, $.NSUTF8StringEncoding, $());
  if (!ok) throw new Error('파일을 쓰지 못했어 ' + path);
  $.NSFileManager.defaultManager.setAttributesOfItemAtPathError($({ NSFilePosixPermissions: 384 }), $(path), $());
}
function readJson(path) {
  var t = readText(path);
  if (t === null) return null;
  try { return JSON.parse(t); } catch (e) { return null; }
}
function pick(object, key) {
  var parts = String(key).split('.');
  for (var i = 0; i < parts.length; i++) { if (object === null || object === undefined) return undefined; object = object[parts[i]]; }
  return object;
}
// The shell passes reasons without building JSON. Each argv[start..] group gives count n, n words and the remaining nested reason.
// Words are code followed by name/value pairs. Append WHY_IN after WHY and repeat for deeper reasons. Zero means no reason.
function whyChain(items, start) {
  if (start >= items.length) return undefined;
  var n = Number(items[start]);
  if (!(n >= 1)) return undefined;
  var end = start + 1 + n;
  var node = { code: items[start + 1] };
  var args = {}, any = false;
  for (var i = start + 2; i + 1 < end; i += 2) { args[items[i]] = items[i + 1]; any = true; }
  if (any) node.args = args;
  var inner = whyChain(items, end);
  if (inner) node.inner = inner;
  return node;
}
function run(argv) {
  var op = argv[0], dir = argv[1];
  var jobPath = dir + '/job.json';
  var job = readJson(jobPath);
  if (job === null) throw new Error('job.json 을 읽지 못했어');
  if (op === 'get') {
    var value = pick(job, argv[2]);
    if (value === undefined || value === null) return '';
    if (Array.isArray(value)) return value.join('\\n');
    return String(value);
  }
  // Write commands take the original job ID in argv[2]. Never write on mismatch.
  if (op === 'stage' || op === 'result' || op === 'mark' || op === 'pid') {
    if (job.jobId !== argv[2]) return 'MISMATCH';
  }
  if (op === 'stage') {
    job.stage = argv[3];
    job.stamps = job.stamps || {};
    job.stamps[argv[3]] = new Date().toISOString();
    writeText(jobPath, JSON.stringify(job, null, 2));
    return '';
  }
  if (op === 'pid') {
    // On resume write the new PID only after matching the job ID.
    job.helperPid = Number(argv[3]);
    writeText(jobPath, JSON.stringify(job, null, 2));
    return '';
  }
  if (op === 'mark') {
    // Record before and after each move in move-log.json separately from job.stage.
    var log = readJson(dir + '/move-log.json');
    if (log === null || log.jobId !== job.jobId) log = { jobId: job.jobId, steps: {}, last: '' };
    log.steps[argv[3]] = new Date().toISOString();
    log.last = argv[3];
    writeText(dir + '/move-log.json', JSON.stringify(log, null, 2));
    return '';
  }
  if (op === 'mhas') {
    var seen = readJson(dir + '/move-log.json');
    return (seen !== null && seen.jobId === argv[2] && seen.steps && seen.steps[argv[3]]) ? 'yes' : 'no';
  }
  if (op === 'rhas') {
    var done = readJson(dir + '/result.json');
    return (done !== null && done.jobId === argv[2]) ? 'yes' : 'no';
  }
  if (op === 'result') {
    var result = { jobId: job.jobId, outcome: argv[3], fromBuild: job.fromBuild, toBuild: job.toBuild, at: new Date().toISOString() };
    if (argv[4]) result.reason = argv[4];
    if (job.logPath) result.logPath = job.logPath;
    if (argv[5]) result.previousPath = argv[5];
    var why = whyChain(argv, 6);
    if (why) result.why = why;
    writeText(dir + '/result.json', JSON.stringify(result, null, 2));
    return '';
  }
  if (op === 'failreason') {
    // Read only the failure marker reason field, never raw JSON.
    var fail = readJson(argv[2]);
    return (fail !== null && typeof fail.reason === 'string') ? fail.reason.replace(/\\s+/g, ' ').slice(0, ${helperLimit.reason}).replace(/[\\uD800-\\uDBFF]$/, '') : '';
  }
  if (op === 'items') {
    var manifest = readJson(dir + '/data-copies/' + job.jobId + '/manifest.json');
    var lines = [];
    var items = manifest && manifest.items ? manifest.items : [];
    for (var i = 0; i < items.length; i++) lines.push(items[i].path + '\\t' + (items[i].versionKey || ''));
    return lines.join('\\n');
  }
  if (op === 'newer') {
    var now = readJson(argv[2]), old = readJson(argv[3]);
    if (now === null || old === null || !argv[4]) return 'no';
    var a = pick(now, argv[4]), b = pick(old, argv[4]);
    return (${js.when('helperNewer', "typeof a === 'number'", "typeof b === 'number'", 'a > b')}) ? 'yes' : 'no';
  }
  if (op === 'appcheck') {
    // Before applying, compare the staged app (argv[3]) to the manifest (argv[2]) and write checks to argv[4]. No job ID check since job.json is untouched.
    return appCheck(argv[2], argv[3], argv[4]);
  }
  if (op === 'exchange') {
    // Atomically swap argv[2] and argv[3] via renamex_np (RENAME_SWAP=2). Return text 0 for success or -1 for failure. No job ID check since job.json is untouched.
    ObjC.import('stdio');
    return String($.renamex_np(argv[2], argv[3], 2));
  }
  throw new Error('모르는 명령 ' + op);
}
// Return the NSFileType string without following links, or null for unreadable or missing paths.
function fileKind(path) {
  var attrs = $.NSFileManager.defaultManager.attributesOfItemAtPathError($(path), $());
  if (attrs.isNil()) return null;
  return String(ObjC.unwrap(attrs.objectForKey($('NSFileType'))));
}
// Recurse with contentsOfDirectory since enumerator misses errors. Return false on listing failure.
// Collect regular files in st.files. Stop at the first other non-directory entry and store it in st.extra.
function walkApp(root, rel, st) {
  var names = $.NSFileManager.defaultManager.contentsOfDirectoryAtPathError($(rel ? root + '/' + rel : root), $());
  if (names.isNil()) return false;
  var list = ObjC.deepUnwrap(names).map(String).sort();
  for (var i = 0; i < list.length; i++) {
    var childRel = rel ? rel + '/' + list[i] : list[i];
    var kind = fileKind(root + '/' + childRel);
    if (kind === null) return false;
    if (kind === 'NSFileTypeDirectory') {
      if (!walkApp(root, childRel, st)) return false;
    } else if (kind === 'NSFileTypeRegular') {
      st.files.push(childRel);
    } else {
      st.extra = childRel;
    }
    if (st.extra !== null) return true;
  }
  return true;
}
function appCheck(manifestPath, staged, listPath) {
  var manifest = readJson(manifestPath);
  var sha = manifest !== null && typeof manifest === 'object' ? manifest.app_sha256 : null;
  if (sha === null || sha === undefined || typeof sha !== 'object' || Array.isArray(sha)) return 'UNREADABLE';
  var keys = Object.keys(sha);
  if (keys.length === 0) return 'UNREADABLE';
  var wanted = Object.create(null);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    if (${js.when('helperKey', "key === ''", 'false', "key.charAt(0) === '/'", '/[\\\\\\r\\n\\u0000]/.test(key)', '/[^\\x20-\\x7E]/.test(key)')}) return 'UNREADABLE';
    var parts = key.split('/');
    for (var j = 0; j < parts.length; j++) { if (${js.when('helperPart', "parts[j] === ''", "parts[j] === '.'", "parts[j] === '..'")}) return 'UNREADABLE'; }
    if (${js.when('helperDigest', 'false', "typeof sha[key] === 'string'", '/^[0-9a-f]{64}$/.test(sha[key].toLowerCase())')}) return 'UNREADABLE';
    wanted[key] = sha[key].toLowerCase();
  }
  var chain = [staged, staged + '/Contents', staged + '/Contents/Resources', staged + '/Contents/Resources/app'];
  for (var c = 0; c < chain.length; c++) { if (fileKind(chain[c]) !== 'NSFileTypeDirectory') return 'UNREADABLE'; }
  var st = { files: [], extra: null };
  if (!walkApp(chain[3], '', st)) return 'UNREADABLE';
  if (st.extra !== null) return 'EXTRA\\t' + st.extra;
  var present = Object.create(null);
  for (var f = 0; f < st.files.length; f++) {
    present[st.files[f]] = true;
    if (wanted[st.files[f]] === undefined) return 'EXTRA\\t' + st.files[f];
  }
  keys.sort();
  for (var m = 0; m < keys.length; m++) { if (present[keys[m]] !== true) return 'MISSING\\t' + keys[m]; }
  var out = '';
  for (var n = 0; n < keys.length; n++) out += wanted[keys[n]] + '  ./' + keys[n] + '\\n';
  writeText(listPath, out);
  return 'OK';
}
`;

  const SCRIPT =
  /* i18n-keep: Preserve legacy helper reason identifiers, comments and logs. The UI maps reasons via updateReasonText in backend-text.ts. */ `#!/bin/zsh
# Lair macOS updater takes a job directory and optional job ID. Swap, launch and check health. Roll back on failure.
# After interruption, use move-log.json and actual install, previous, staged and failed paths to resume or roll back.
set -u
# Reason arrays hold code and name/value pairs. WHY describes the result, WHY_IN nests reasons per JXA whyChain (count, words, next reason), and RB_WHY describes rollback.
typeset -a WHY=() WHY_IN=() RB_WHY=()
WORK="\${1:?작업 폴더 인자가 없어}"
ARG_JOBID="\${2:-}"
LOG="$WORK/logs/helper.log"

JXA=$(cat <<'LAIR_JXA_END'
@@JXA@@
LAIR_JXA_END
)

jx() { /usr/bin/osascript -l JavaScript -e "$JXA" "$@" }
jget() { jx get "$WORK" "$1" 2>/dev/null }

mkdir -p "$WORK/logs"
LOGPATH=$(jget logPath)
[[ -n "$LOGPATH" ]] && LOG="$LOGPATH" && mkdir -p "\${LOG:h}"
log() { print -r -- "$(date '+%Y-%m-%dT%H:%M:%S%z') $*" >> "$LOG" }

# On every exit remove the lock file only if it holds our PID.
lock_release() {
  local owner
  owner=$(/usr/bin/sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$WORK/lock" 2>/dev/null | /usr/bin/head -1)
  [[ "$owner" == "$$" ]] && /bin/rm -f "$WORK/lock"
  return 0
}
trap lock_release EXIT

# Hold an OS lock on helper.claim in the job directory for exclusive execution. The OS releases it even on forced exit.
# Create before locking and never reopen helper.claim in this shell. Closing another descriptor in the same process releases macOS fcntl locks.
# Wait 10s to tolerate overlap with the app probe holding the lock for 0.1s.
# Exit without writing if another helper holds it. On other failures move nothing. See CLAIM branches below.
CLAIM=ok
CLAIM_HOLD=0
: >> "$WORK/helper.claim" 2>/dev/null
if zmodload zsh/system 2>/dev/null; then
  zsystem flock -t ${helperLimit.claim} -f CLAIM_FD -- "$WORK/helper.claim" 2>>"$LOG"
  CLAIM_RC=$?
  if (( CLAIM_RC == 2 )); then
    log "다른 도우미가 이 작업 폴더를 쥐고 있어 아무것도 쓰지 않고 끝내"
    exit 3
  elif (( CLAIM_RC != 0 )); then
    CLAIM=fail
    log "도우미 표지를 잡지 못했어(종료 코드 $CLAIM_RC)"
  fi
else
  CLAIM=fail
  log "zsh/system 모듈을 올리지 못해 도우미 표지를 잡지 못했어"
fi

# Briefly wait for the launcher to write our PID to job.helperPid to avoid racing writes. If absent, write it ourselves below.
for i in {1..${helperLimit.handover}}; do
  [[ "$(jget helperPid)" == "$$" ]] && break
  sleep ${helperLimit.interval / 1000}
done

JOBID=$(jget jobId)
if ${sh.when('helperMismatch', '[[ -n "$ARG_JOBID" ]]', '[[ "$ARG_JOBID" == "$JOBID" ]]')}; then
  log "인자의 작업 번호($ARG_JOBID)와 job.json 의 작업 번호($JOBID)가 달라 아무것도 쓰지 않고 끝내"
  exit 2
fi
STAGE0=$(jget stage)
INSTALL=$(jget installPath)
STAGED=$(jget stagedApp)
STAGING=$(jget stagingDir)
PREV=$(jget previousPath)
FAILED=$(jget failedPath)
ZIP=$(jget zipPath)
MANIFEST_SHA=$(jget manifestSha256)
TEAM=$(jget team)
BUNDLE_ID=$(jget bundleId)
# Legacy jobs use executable for both from and to.
OLD_EXE=$(jget executable)
FROM_EXE=$(jget fromExecutable)
[[ -z "$FROM_EXE" ]] && FROM_EXE="$OLD_EXE"
TO_EXE=$(jget toExecutable)
[[ -z "$TO_EXE" ]] && TO_EXE="$OLD_EXE"
DATADIR=$(jget dataDir)
LAUNCH_KIND=$(jget launch.kind)
LAUNCH_TARGET=$(jget launch.target)
WAIT_EXIT=$(jget waitExitSeconds)
HEALTH_TIMEOUT=$(jget healthTimeoutSeconds)
OBSERVE=$(jget observeSeconds)
typeset -a LAUNCH_ARGS
LAUNCH_ARGS=("\${(@f)$(jget launch.args)}")
LAUNCH_ARGS=("\${(@)LAUNCH_ARGS:#}")
[[ -z "$FROM_EXE" ]] && FROM_EXE="\${INSTALL:t:r}"
[[ -z "$TO_EXE" ]] && TO_EXE="\${INSTALL:t:r}"
HEALTH="$WORK/health-$JOBID.json"
FAIL="$WORK/fail-$JOBID.json"
START_GRACE="\${LAIR_UPDATE_HELPER_START_GRACE:-${helperLimit.grace}}"
FAIL_EXIT_WAIT="\${LAIR_UPDATE_HELPER_FAIL_EXIT_WAIT:-${helperLimit.failExit}}"
STALE="\${PREV}.old"

if ${sh.when('helperMissing', '[[ -n "$JOBID" ]]', '[[ -n "$INSTALL" ]]', '[[ -n "$STAGED" ]]', '[[ -n "$PREV" ]]', '[[ -n "$FAILED" ]]')}; then
  log "job.json 에서 필요한 값을 읽지 못해 아무것도 하지 않고 끝내"
  exit 1
fi
log "도우미 시작 job=$JOBID 단계=$STAGE0 install=$INSTALL staged=$STAGED"

# Test only. Substitute a process listing command where ps is blocked. Preserve PID and executable path format.
ps_list() {
  if [[ -n "\${LAIR_UPDATE_HELPER_PS_CMD:-}" ]]; then \${=LAIR_UPDATE_HELPER_PS_CMD}; else LC_ALL=en_US.UTF-8 /bin/ps -axo pid=,comm=; fi
}

# List installed PIDs separated by commas or empty if none. With prev include previous paths for old executables after swap. Return 1 on listing failure.
install_pids() {
  local out line pid comm
  local -a list
  out=$(ps_list 2>/dev/null) || return 1
  while IFS= read -r line; do
    read -r pid comm <<< "$line"
    if ${sh.when('helperBridgePath', '[[ "$comm" == "$INSTALL/"* ]]', '[[ "${1:-}" == prev ]]', '[[ -n "$PREV" ]]', '[[ "$comm" == "$PREV/"* ]]')}; then list+=("$pid"); fi
  done <<< "$out"
  print -r -- "\${(j:,:)list}"
}
# Batch read PID and arguments. Exited PIDs disappear even if ps exits 1. Output is empty if all exited.
# Return 1 if ps cannot run or prints errors, which do not start with a PID.
pid_args() {
  local out rc
  out=$(LC_ALL=en_US.UTF-8 /bin/ps -ww -o pid=,args= -p "$1" 2>&1); rc=$?
  (( rc == 0 || rc == 1 )) || return 1
  local line
  for line in "\${(@f)out}"; do
    [[ -z "\${line//[[:space:]]/}" || "$line" =~ '^[[:space:]]*[0-9]+[[:space:]]' ]] || return 1
  done
  print -r -- "$out"
}
# Chrome extension hosts have the absolute path to this install's ${BRIDGE_HOST_SCRIPT} immediately after the actual Contents/MacOS executable.
# Stop hosts after swapping without waiting for them as apps. Reject other paths and later matches such as CLI arguments.
bridge_args() {
  local rest script exe
  rest=\${1#"$INSTALL/Contents/MacOS/"}
  [[ "$rest" != "$1" ]] || return 1
  script="$INSTALL/${MAC_BRIDGE_HOST_PATH}"
  [[ "$rest" == *" $script" || "$rest" == *" $script "* ]] || return 1
  exe=\${rest%%" $script"*}
  # Intervening arguments like lair.cjs or --inspect invalidate the executable name. Check the previous path after swapping.
  [[ -n "$exe" && "$exe" != */* ]] || return 1
  [[ -f "$INSTALL/Contents/MacOS/$exe" || ( -n "$PREV" && -f "$PREV/Contents/MacOS/$exe" ) ]]
}
# Return 0 for installed processes excluding extension hosts. Assume busy on listing failure to avoid premature swaps.
app_running() {
  local pids out line pid args
  pids=$(install_pids) || { log "프로세스 목록을 얻지 못해 남아 있는 것으로 봐"; return 0 }
  [[ -n "$pids" ]] || return 1
  out=$(pid_args "$pids") || { log "프로세스 인자를 얻지 못해 남아 있는 것으로 봐"; return 0 }
  while IFS= read -r line; do
    [[ -n "\${line//[[:space:]]/}" ]] || continue
    read -r pid args <<< "$line"
    bridge_args "$args" || return 0
  done <<< "$out"
  return 1
}
# List installed extension host PIDs separated by commas, including previous paths with prev. Return empty if absent or unreadable.
bridge_host_pids() {
  local pids out line pid args
  local -a list
  pids=$(install_pids "\${1:-}") || return 0
  [[ -n "$pids" ]] || return 0
  out=$(pid_args "$pids") || return 0
  while IFS= read -r line; do
    [[ -n "\${line//[[:space:]]/}" ]] || continue
    read -r pid args <<< "$line"
    bridge_args "$args" && list+=("$pid")
  done <<< "$out"
  print -r -- "\${(j:,:)list}"
}
# Stop only listed PIDs still running extension hosts. The wrapper uses the new installed executable on restart.
stop_bridge_hosts() {
  local out line pid args
  [[ -n "\${1:-}" ]] || return 0
  out=$(pid_args "$1") || return 0
  while IFS= read -r line; do
    [[ -n "\${line//[[:space:]]/}" ]] || continue
    read -r pid args <<< "$line"
    if bridge_args "$args"; then
      kill -TERM "$pid" 2>/dev/null && log "브라우저 확장 연결 호스트(pid $pid)를 껐어"
    fi
  done <<< "$out"
  return 0
}

# Attempt one write. Exit without writing if the job ID changed. Return 1 on write failure.
jw() {
  local out rc
  out=$(jx "$1" "$WORK" "$JOBID" "\${(@)argv[2,-1]}" 2>>"$LOG"); rc=$?
  if [[ "$out" == MISMATCH* ]]; then
    log "job.json 의 작업 번호가 달라졌어. 아무것도 쓰지 않고 끝내"
    exit 2
  fi
  return $rc
}
# Return 0 for installed PIDs or failed enumeration since waiting is safer. Read as in app_running.
owner_in_install() {
  local out line pid comm
  out=$(ps_list 2>/dev/null) || return 0
  while IFS= read -r line; do
    read -r pid comm <<< "$line"
    [[ "$pid" == "$1" && "$comm" == "$INSTALL/"* ]] && return 0
  done <<< "$out"
  return 1
}
# Write our PID via a temporary file and mv. Continue on failure.
write_lock() {
  printf '{"pid": %s, "startedAt": "%s"}' "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$WORK/lock.$$.tmp" && /bin/mv -f "$WORK/lock.$$.tmp" "$WORK/lock" \\
    && log "잠금 파일을 내 pid($$)로 다시 씀" || log "잠금 파일을 쓰지 못했어(계속)"
}
# On resume update the lock and job.helperPid with the new PID. On job ID mismatch jw exits without writing.
# Keep our lock or rewrite for absent or dead owners. A live process outside the install indicates PID reuse.
# The claim excludes other helpers, leaving only app instances as candidates. Never overwrite a live owner without a claim.
# Wait for an installed owner shutting down and recheck. Measure date +%s differences independently of later SECONDS waits.
adopt_pid() {
  local owner round waited=0 t0
  for round in {1..${helperLimit.lockRounds}}; do
    owner=$(/usr/bin/sed -n 's/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p' "$WORK/lock" 2>/dev/null | /usr/bin/head -1)
    [[ "$owner" == "$$" ]] && break
    if ${sh.when('helperOwner', '[[ -z "$owner" ]]', 'kill -0 "$owner" 2>/dev/null')}; then write_lock; break; fi
    if ! owner_in_install "$owner"; then
      if [[ "$CLAIM" == ok ]]; then
        log "잠금 주인(pid $owner)이 이 설치본 앱이 아니라 다시 쓰인 pid 로 보고 내 pid 로 다시 써"
        write_lock
      else
        log "표지 없이 살아 있는 잠금 주인(pid $owner)은 덮지 않아"
      fi
      break
    fi
    if (( waited )); then
      log "잠금 주인(pid $owner)이 아직 살아 있지만 잠금은 그대로 두고 계속해"
      break
    fi
    waited=1
    log "잠금 주인(pid $owner)이 설치본 안 앱이라 끝나기를 기다려"
    t0=$(date +%s)
    while ${sh.when('helperWaitPid', 'kill -0 "$owner" 2>/dev/null', '(( $(date +%s) - t0 < ${WAIT_EXIT:-0} ))')}; do sleep 1; done
  done
  if [[ "$(jget helperPid)" != "$$" ]]; then jw pid "$$" && log "job.helperPid 를 내 pid($$)로 다시 씀" || log "job.helperPid 를 쓰지 못했어"; fi
}
stage() { if jw stage "$1"; then log "단계 $1"; return 0; fi; log "단계 $1 을 job.json 에 쓰지 못했어"; return 1 }
mark() { if jw mark "$1"; then log "이동 기록 $1"; return 0; fi; log "이동 기록 $1 을 쓰지 못했어"; return 1 }
mhas() { [[ "$(jx mhas "$WORK" "$JOBID" "$1" 2>/dev/null)" == yes ]] }
rhas() { [[ "$(jx rhas "$WORK" "$JOBID" 2>/dev/null)" == yes ]] }

# Atomic exchange via renamex_np RENAME_SWAP moves inodes with contents. Check the installed inode to detect completion.
ino_of() { /usr/bin/stat -f %i "$1" 2>/dev/null }
# Return 0 if the installed inode matches marker file $1.
inode_marked() {
  local now saved
  now=$(ino_of "$INSTALL")
  saved=$(/bin/cat "$1" 2>/dev/null)
  [[ -n "$now" && "$now" == "$saved" ]]
}
# Swap $1 and $2. Return 0 for success, 1 for unchanged or 2 for unknown (no output or execution error). On 2 the caller checks inodes.
exchange_apps() {
  local out
  out=$(jx exchange "$WORK" "$1" "$2" 2>>"$LOG")
  case "$out" in
    0) return 0 ;;
    -1) return 1 ;;
  esac
  log "교환 결과를 알 수 없어(출력: \${out[1,100]})"
  return 2
}

# Never let rollback record failures block moves or launch. Restoring the old app takes priority.
# Log failures and write rollback-note.txt in the job directory. Resume from actual paths, independent of records.
rb_note() {
  log "되돌림 기록 실패(계속 진행): $*"
  print -r -- "$(date '+%Y-%m-%dT%H:%M:%S%z') job=$JOBID $*" >> "$WORK/rollback-note.txt" 2>/dev/null
  return 0
}
rbmark() { mark "$1" || rb_note "이동 기록 $1 을 쓰지 못했어"; return 0 }

# Prefer the new executable name if present at the install path, otherwise the old one. Check disk even before swapping, after rollback or on resume.
installed_exe() {
  if [[ -e "$INSTALL/Contents/MacOS/$TO_EXE" ]]; then print -r -- "$TO_EXE"; else print -r -- "$FROM_EXE"; fi
}

launch_app() {
  # Skip launch if already running to prevent duplicate instances on resume.
  if app_running; then log "앱이 이미 떠 있어 켜지 않아"; return 0; fi
  # Test only. Launch the executable directly.
  if [[ -n "\${LAIR_UPDATE_HELPER_LAUNCH_DIRECT:-}" ]]; then
    local exe_now
    exe_now=$(installed_exe)
    log "직접 실행(시험 전용) $INSTALL/Contents/MacOS/$exe_now"
    nohup "$INSTALL/Contents/MacOS/$exe_now" "\${LAUNCH_ARGS[@]}" >/dev/null 2>&1 &
    disown
    return 0
  fi
  if ${sh.when('helperLauncher', '[[ "$LAUNCH_KIND" == "kickstart" ]]', '[[ -n "$LAUNCH_TARGET" ]]')}; then
    reg_load_target || log "로그인 항목을 다시 싣지 못했어"
    log "launchctl kickstart $LAUNCH_TARGET"
    /bin/launchctl kickstart "$LAUNCH_TARGET" >> "$LOG" 2>&1
  else
    log "open -n $INSTALL"
    /usr/bin/open -n "$INSTALL" --args "\${LAUNCH_ARGS[@]}" >> "$LOG" 2>&1
  fi
  local code=$?
  (( code != 0 )) && log "켜기 명령이 $code 로 끝났어"
  return $code
}

finish() {
  # Take outcome, message, launch flag (0|1) and optional reason code with name/value pairs. Write result including previous path if present, optionally launch, then exit.
  # Callers set the nested reason in WHY_IN beforehand.
  local previous=""
  WHY=()
  if (( $# >= 4 )); then WHY=("\${(@)argv[4,-1]}"); fi
  # Omit the previous path if rollback left the failed new version there (FAILED_AT).
  ${sh.when('helperPrevious', '[[ -e "$PREV" ]]', '[[ "$PREV" == "${FAILED_AT:-}" ]]')} && previous="$PREV"
  # Always commit a terminal job.json stage. Use failed for unknown because JobStage lacks unknown.
  local final
  ${sh.choose('helperFinish', ['[[ "$1" == updated ]]', '[[ "$1" == rolled-back ]]', '[[ "$1" == held ]]'],
    ['final=failed', 'final=healthy', 'final=rolled-back', 'final=held'])}
  if [[ "$(jget stage)" != "$final" ]]; then
    stage "$final" || { [[ "$1" == rolled-back ]] && rb_note "단계 rolled-back 을 job.json 에 쓰지 못했어"; }
  fi
  jw result "$1" "\${2:-}" "$previous" "\${#WHY}" "\${(@)WHY}" "\${(@)WHY_IN}" || { log "result.json 을 쓰지 못했어"; [[ "$1" == rolled-back ]] && rb_note "result.json 을 쓰지 못했어"; }
  log "끝 결과=$1 이유=\${2:-}"
  if (( \${3:-0} )); then
    # Test only. Interrupt after committing the result but before launch.
    [[ "\${LAIR_UPDATE_HELPER_DIE_AT:-}" == after-result ]] && { log "시험 전용: 결과 쓴 뒤 켜기 전에 끊김"; exit 137 }
    # Record old-launch:done separately from the result and launch:done so interrupted old app launches can resume.
    if launch_app; then mark old-launch:done; else log "켜기에 실패했어"; fi
  fi
  exit 0
}

# Cannot proceed. Use stage failed and outcome unknown. Take a message including paths, reason code and optional name/value pairs.
stuck() {
  WHY_IN=()
  finish unknown "$1" 0 "\${(@)argv[2,-1]}"
}
# During rollback, stuck wraps the rollback reason ($reason) with RB_WHY as the inner reason.
stuck_rb() {
  WHY_IN=("\${#RB_WHY}" "\${(@)RB_WHY}")
  finish unknown "$1" 0 "\${(@)argv[2,-1]}"
}

hold() {
  # Before swapping or after undoing a swap, write held before launching the old app. Take message, reason code and optional name/value pairs.
  # Restore the older backup from .old on hold or the next swap will delete it while the previous path is empty.
  if ${sh.when('helperStale', '[[ -e "$STALE" ]]', '[[ -e "$PREV" ]]')}; then
    /bin/mv "$STALE" "$PREV" && log "옛 이전 버전을 제자리로 돌림($PREV)" || log "옛 이전 버전을 제자리로 돌리지 못했어($STALE)"
  fi
  stage held
  WHY_IN=()
  finish held "$1" 1 "\${(@)argv[2,-1]}"
}

# For non-DB files, archive and restore the backup only if the current version exceeds the old one. Safe to repeat.
restore_data_files() {
  local copies="$WORK/data-copies/$JOBID" line rel key now saved
  [[ -f "$copies/manifest.json" && -n "$DATADIR" ]] || { log "DB 밖 파일 사본 없음"; return 0 }
  while IFS=$'\\t' read -r rel key; do
    [[ -n "$rel" ]] || continue
    now="$DATADIR/$rel"
    saved="$copies/files/$rel"
    if ${sh.when('helperMissingData', '[[ -n "$key" ]]', '[[ -f "$saved" ]]', '[[ -e "$now" ]]', '[[ -f "$copies/newer/$rel" ]]')}; then
      # Resume the interrupted backup copy after archiving the newer file.
      mkdir -p "\${now:h}" && /bin/cp -p "$saved" "$now" && log "DB 밖 파일 되돌림 이어 함: $rel" || log "DB 밖 파일 되돌림 이어 하기 실패: $rel"
      continue
    fi
    if ${sh.when('helperDataSkip', '[[ -n "$key" ]]', '[[ -f "$saved" ]]', '[[ -f "$now" ]]')}; then log "DB 밖 파일 그대로 둠: $rel"; continue; fi
    if [[ "$(jx newer "$WORK" "$now" "$saved" "$key" 2>>"$LOG")" == "yes" ]]; then
      mkdir -p "$copies/newer/\${rel:h}" && /bin/mv "$now" "$copies/newer/$rel" && /bin/cp -p "$saved" "$now" \\
        && log "DB 밖 파일 되돌림: $rel (새 쪽은 $copies/newer 에 보관)" || log "DB 밖 파일 되돌리기 실패: $rel"
    else
      log "DB 밖 파일 버전 번호가 올라가지 않아 그대로 둠: $rel"
    fi
  done <<< "$(jx items "$WORK" 2>>"$LOG")"
}

${macRegistrationsScript}

# Finalize non-DB files, external registrations, stage and result before launching the old app.
# Take message, actual failed version path, reason code and optional name/value pairs. Store the reason as RB_WHY nested in failedKept.
rollback_tail() {
  local where="$2"
  RB_WHY=("\${(@)argv[3,-1]}")
  # If interrupted after rollback exchange but before moving the new version to the failed path, locate it again on disk.
  if [[ ! -e "$where" ]] && mhas back:exchanged; then
    if [[ -e "$PREV" ]]; then
      where="$PREV"
    elif [[ -e "$STAGED" ]] && mhas swap:exchanged; then
      where="$STAGED"
    fi
  fi
  FAILED_AT="$where"
  restore_data_files
  # Restore external registrations before launching the old app. Skip absent records. Safe to repeat.
  restore_registrations
  stage rolled-back || rb_note "단계 rolled-back 을 job.json 에 쓰지 못했어"
  WHY_IN=("\${#RB_WHY}" "\${(@)RB_WHY}")
  finish rolled-back "$1 (실패한 새 버전은 $where 에 있어)" 1 ${w('failedKept')} a "$where"
}

# After rollback exchange the old version is installed and the new one is at the previous path. Move it to the failed path and finish.
# If the move fails, leave the new version at the previous path and report that location. Never return.
# Take message, reason code and optional name/value pairs.
rollback_exchanged() {
  local kept="$FAILED"
  if [[ -e "$PREV" && ! -e "$FAILED" ]]; then
    if mkdir -p "\${FAILED:h}" && /bin/mv "$PREV" "$FAILED"; then
      log "새 앱을 $FAILED 로 옮김"
    else
      log "새 앱을 실패 자리로 옮기지 못해 $PREV 에 그대로 둬"
      kept="$PREV"
    fi
  elif [[ -e "$PREV" ]]; then
    log "실패 자리가 이미 차 있어 새 앱을 $PREV 에 그대로 둬"
    kept="$PREV"
  fi
  rbmark back:failed-moved
  rbmark back:prev-moved
  log "이전 버전을 $INSTALL 로 되돌림"
  rollback_tail "$1" "$kept" "\${(@)argv[2,-1]}"
}

# ---- Rollback moves the installed new version aside as failed and restores the previous one. Check actual paths at each step for safe retries.
# Take message, exit wait in seconds (normally 30), failure report flag (1 if reported, else 0), reason code and optional name/value pairs.
rollback() {
  local reason="$1" wait="\${2:-${helperLimit.rollback}}" announced="\${3:-0}" i xrc backino="$WORK/back-$JOBID.ino"
  RB_WHY=("\${(@)argv[4,-1]}")
  log "되돌림 시작: $reason"
  if ! mhas back:begin; then rbmark back:begin; fi
  # If moving the old version failed during swap recovery, use its staging path when the previous path is empty.
  if ${sh.when('helperParkExchanged', '[[ -e "$PREV" ]]', '[[ -e "$STAGED" ]]', 'mhas swap:exchanged')}; then
    log "이전 버전 자리가 비어 있어 준비 자리($STAGED)를 이전 버전으로 써"
    PREV="$STAGED"
  fi
  for (( i = 0; i < wait; i++ )); do app_running || break; sleep 1; done
  if app_running; then
    log "새 앱 프로세스가 끝나지 않아 되돌리지 않아"
    if (( announced )); then stuck_rb "새 버전이 실패를 알렸지만 끝나지 않았어($reason)" ${w('failedNotEnded')}; fi
    stuck_rb "새 앱 프로세스가 끝나지 않아 되돌리지 못했어($reason)" ${w('notEnded')}
  fi
  # A previous marker matching the installed inode confirms rollback exchange. Also finish here if interrupted after restoring via two moves.
  # Check before new-restored and moves (1) and (2) to avoid moving the restored version to the failed path.
  if ${sh.when('helperBackExchange', 'mhas back:exchanging', 'mhas back:prev-moved', 'inode_marked "$backino"')}; then
    log "되돌림 교환이 이미 끝났어. 새 버전을 실패 자리로 옮기는 일부터 이어"
    mhas back:exchanged || rbmark back:exchanged
    rollback_exchanged "$reason" "\${(@)RB_WHY}"
  fi
  # After checking process exit for safety, return the prior result without repeating moves if interrupted after reinstalling the new version.
  if ${sh.when('helperStranded', 'mhas back:new-restored', 'mhas back:prev-moved')}; then
    # If the install path is empty and the new version is in the failed directory, finish reinstalling it. Continue even on failure.
    if ${sh.when('helperPutBack', '[[ -e "$INSTALL" ]]', '[[ -e "$FAILED" ]]')}; then
      /bin/mv "$FAILED" "$INSTALL" || log "새 버전을 다시 놓지 못했어: $FAILED -> $INSTALL"
    fi
    if [[ ! -e "$PREV" ]]; then
      stuck "이전 버전을 찾지 못해 되돌리지 못했어(이전 버전 자리 $PREV)" ${w('prevMissing')} a "$PREV"
    fi
    stuck_rb "이전 버전을 제자리로 옮기지 못했어($reason)" ${w('prevMoveFail')}
  fi
  # (0) If installed and previous paths exist and the failed path is vacant, swap atomically to keep the install path occupied.
  # Fall back to moves (1) and (2) if exchange fails or its result is unknown and the install is unchanged.
  if ${sh.when('helperBackSwap', 'mhas back:failed-moved', 'mhas back:prev-moved', '[[ -e "$INSTALL" ]]', '[[ -e "$PREV" ]]', '[[ -e "$FAILED" ]]')}; then
    if ino_of "$PREV" > "$backino" 2>/dev/null && [[ -s "$backino" ]] && mark back:exchanging; then
      log "되돌림 교환 전: $PREV <-> $INSTALL"
      exchange_apps "$PREV" "$INSTALL"; xrc=$?
      if (( xrc == 2 )); then
        if inode_marked "$backino"; then
          log "교환 결과를 받지 못했지만 설치 자리가 이전 버전이라 교환된 것으로 봐"
          xrc=0
        else
          xrc=1
        fi
      fi
      if (( xrc == 0 )); then
        rbmark back:exchanged
        log "되돌림 교환 후: 이전 버전이 $INSTALL 에 있고 새 버전이 $PREV 에 있음"
        rollback_exchanged "$reason" "\${(@)RB_WHY}"
      fi
      log "되돌림 교환을 하지 못해 두 이동으로 물러서"
    else
      rb_note "되돌림 교환 표시를 쓰지 못해 두 이동으로 되돌려"
    fi
  fi
  # (1) Move the new version to the failed path unless already there.
  if ${sh.when('helperClear', 'mhas back:failed-moved', '[[ -e "$FAILED" ]]', '[[ -e "$INSTALL" ]]')}; then
    mkdir -p "\${FAILED:h}" || stuck_rb "실패한 새 버전 보관 폴더를 만들지 못했어($reason)" ${w('failedFolder')}
    rbmark back:failed-moving
    /bin/mv "$INSTALL" "$FAILED" || stuck_rb "새 앱을 치우지 못해 되돌리지 못했어($reason)" ${w('clearNew')}
  fi
  log "새 앱을 $FAILED 로 옮김"
  rbmark back:failed-moved
  # (2) Restore the previous version.
  if ${sh.when('helperRestore', 'mhas back:prev-moved', '[[ -e "$INSTALL" ]]')}; then
    if [[ ! -e "$PREV" ]]; then
      rbmark back:new-restored
      [[ -e "$FAILED" ]] && /bin/mv "$FAILED" "$INSTALL"
      stuck "이전 버전을 찾지 못해 되돌리지 못했어(이전 버전 자리 $PREV)" ${w('prevMissing')} a "$PREV"
    fi
    rbmark back:prev-moving
    if ! /bin/mv "$PREV" "$INSTALL"; then
      log "이전 버전을 제자리로 못 옮겨 새 앱을 다시 놓아"
      rbmark back:new-restored
      [[ -e "$FAILED" ]] && /bin/mv "$FAILED" "$INSTALL"
      stuck_rb "이전 버전을 제자리로 옮기지 못했어($reason)" ${w('prevMoveFail')}
    fi
  fi
  log "이전 버전을 $INSTALL 로 되돌림"
  rbmark back:prev-moved
  rollback_tail "$reason" "$FAILED" "\${(@)RB_WHY}"
}

# Read the failure marker reason in a subshell. Roll back outside it using prefix plus colon and reason, or prefix alone if unreadable.
# Arguments are prefix, code without detail, code with detail (a holds the text), and wait seconds.
rollback_failed() {
  local r
  r=$(jx failreason "$WORK" "$FAIL" 2>/dev/null)
  if [[ -n "$r" ]]; then rollback "$1: $r" "$4" 1 "$3" a "$r"; else rollback "$1" "$4" 1 "$2"; fi
}

# ---- Resume by checking actual paths for signs of interruption.
RESUME=normal
I=0; P=0; S=0; F=0
[[ -e "$INSTALL" ]] && I=1
[[ -e "$PREV" ]] && P=1
[[ -e "$STAGED" ]] && S=1
[[ -e "$FAILED" ]] && F=1
log "시작 상태: 설치본=$I 이전판=$P 준비=$S 실패판=$F"

# Without the exclusive claim, move nothing. On first run wait for the old app to exit, then hold and relaunch it.
# Allow launch-only recovery of completed jobs. Defer resumes involving moves, rollback or new app launch until next startup.
if [[ "$CLAIM" != ok ]]; then
  if [[ "$STAGE0" == ${stage.defer} ]]; then
    CLAIM_HOLD=1
  elif ${sh.when('helperClaim', `[[ "$STAGE0" == (${stage.terminal.join('|')}) ]]`, 'rhas')}; then
    :
  else
    log "도우미 표지 없이 이어 하기를 하지 않고 끝내(단계 $STAGE0)"
    exit 1
  fi
fi

# Claim failure paths have already exited without writing the lock or helperPid.
adopt_pid

case "$STAGE0" in
  ${stage.done}) RESUME=done ;;
  ${stage.terminal.join('|')})
    if rhas; then
      log "이미 끝난 작업이야($STAGE0)"
      # A committed result may precede an interrupted launch. Without a launch marker, launch only after checking for running processes.
      if ${sh.when('helperReopen', `[[ "$STAGE0" == ${stage.failed} ]]`, 'mhas old-launch:done')}; then
        if launch_app; then mark old-launch:done; else log "켜기에 실패했어"; fi
      fi
      exit 0
    fi
    if [[ "$STAGE0" == ${stage.rollback} ]]; then rollback_tail "도우미가 끊겨 마무리만 이어 했어" "$FAILED" ${w('resumeTail')}; fi
    # Both direct finish calls below have no inner reason.
    WHY_IN=()
    if [[ "$STAGE0" == ${stage.hold} ]]; then finish held "도우미가 끝나기 전에 끊겨 멈춘 것으로 마무리했어" 1 ${w('heldCut')}; fi
    finish unknown "도우미가 끊겨 마무리하지 못했어(단계 $STAGE0)" 0 ${w('helperCut')} a "$STAGE0" ;;
esac

if [[ "$RESUME" == normal ]]; then
  ${sh.choose('helperProceed', [
    "mhas back:begin",
    sh.when('helperExchange', 'mhas swap:exchanging', 'mhas swap:old-moving', 'mhas swap:new-moved', 'inode_marked "$WORK/swap-$JOBID.ino"'),
    '(( I ))',
    sh.when('helperResume', '(( S ))', 'mhas swap:new-moving', 'mhas swap:new-moved', `[[ "$STAGE0" == ${stage.swapped} ]]`, `[[ "$STAGE0" == ${stage.watch} ]]`),
  ], ["NEXT_MOVE=normal", "NEXT_MOVE=back", "NEXT_MOVE=exchange", "NEXT_MOVE=restore", "NEXT_MOVE=resume"])}
  if [[ "$NEXT_MOVE" == back ]]; then
    # Rollback was interrupted.
    log "되돌림 도중 끊긴 기록이 있어 되돌림을 이어"
    rollback "이전 도우미가 되돌리다 끊겨 이어 했어" ${helperLimit.rollback} 0 ${w('prevHelperCut')}
  elif [[ "$NEXT_MOVE" == exchange ]]; then
    # A staged marker matching the installed inode confirms exchange. Restart from scratch if missing or different since interruption preceded exchange.
    # On resume the app may be running. Never swap back if moving the old version fails.
    log "교환 뒤 끊겼어. 설치 자리가 새 버전이야"
    mhas swap:exchanged || mark swap:exchanged
    if ${sh.when('helperPark', '[[ -e "$STAGED" ]]', '[[ -e "$PREV" ]]')}; then
      mark swap:old-parking
      if /bin/mv "$STAGED" "$PREV"; then
        log "옛 버전을 $PREV 로 옮김"
        mark swap:new-moved
      else
        log "옛 버전을 이전 버전 자리로 옮기지 못했어. 앱이 떠 있을 수 있어 다시 교환하지 않고 계속해($STAGED -> $PREV)"
      fi
    elif [[ -e "$STAGED" ]]; then
      log "이전 버전 자리가 차 있어 옛 버전은 준비 자리($STAGED)에 그대로 둬"
    elif (( P )); then
      log "옛 버전은 이미 이전 버전 자리에 있어"
      mhas swap:new-moved || mark swap:new-moved
    fi
    if ${sh.when('helperSwapped', `[[ "$STAGE0" == ${stage.swapped} ]]`, `[[ "$STAGE0" == ${stage.watch} ]]`)}; then
      stage swapped || rollback "교체 뒤 단계를 기록하지 못했어" ${helperLimit.rollback} 0 ${w('stageSwapped')}
    fi
    if [[ "$STAGE0" == ${stage.watch} ]]; then RESUME=health; else RESUME=launch; fi
    log "교환이 끝난 새 버전이 설치본 자리에 있어 이어: $RESUME"
  elif [[ "$NEXT_MOVE" == restore ]]; then
    if ${sh.when('helperRecover', '(( P ))', 'mhas swap:old-moving')}; then
      log "교체 도중 끊겨 설치본 자리가 비었어. 이전 버전을 제자리로 돌려"
      if /bin/mv "$PREV" "$INSTALL"; then
        hold "교체 도중 끊겨 이전 버전을 제자리로 돌렸어" ${w('swapInterrupted')}
      fi
      stuck "교체 도중 끊긴 뒤 이전 버전을 제자리로 돌리지 못했어(이전 버전 위치 $PREV)" ${w('swapCutNoRestore')} a "$PREV"
    fi
    stuck "설치본 자리가 비었고 이전 버전도 찾지 못했어(이전 버전 자리 $PREV, 준비 $STAGED, 실패 버전 $FAILED)" ${w('emptyInstall')} a "$PREV" b "$STAGED" c "$FAILED"
  elif [[ "$NEXT_MOVE" == resume ]]; then
    # The new version is already installed.
    if [[ "$STAGE0" == ${stage.watch} ]]; then RESUME=health; else RESUME=launch; fi
    log "새 버전이 이미 설치본 자리에 있어 이어: $RESUME"
  fi
fi

# On resume after swap, pre-swap hosts are indistinguishable. Stop hosts from both install and previous paths since the new app has not started.
[[ "$RESUME" == launch ]] && stop_bridge_hosts "$(bridge_host_pids prev)"

if [[ "$RESUME" == normal ]]; then
  # ---- (1) Wait for old app processes to exit.
  stage waiting-exit || hold "단계를 기록하지 못해 아무것도 바꾸지 않았어" ${w('stageNotWritten')}
  SECONDS=0
  while app_running; do
    if (( SECONDS >= WAIT_EXIT )); then
      log "옛 앱 프로세스가 $WAIT_EXIT 초 안에 끝나지 않았어"
      hold "앱 프로그램이 아직 남아 있어" ${w('appStillRunning')}
    fi
    sleep 1
  done
  log "옛 앱 프로세스 없음"
  (( CLAIM_HOLD )) && hold "작업 폴더 표지를 잡지 못해 아무것도 바꾸지 않았어" ${w('helperClaim')}

  # ---- (2) Revalidate immediately before applying.
  MANIFEST_FILE=""
  for candidate in "\${STAGED:h}/package-manifest.json" "$STAGING/package-manifest.json"; do
    [[ -f "$candidate" ]] && { MANIFEST_FILE="$candidate"; break }
  done
  if [[ -z "$MANIFEST_FILE" ]]; then hold "package-manifest.json 을 찾지 못했어" ${w('manifestMissing')}; fi
  ACTUAL_SHA=$(/usr/bin/shasum -a 256 "$MANIFEST_FILE" | /usr/bin/awk '{print $1}')
  if [[ "$ACTUAL_SHA" != "$MANIFEST_SHA" ]]; then hold "확인표가 검증 때와 달라(package-manifest.json 해시 불일치)" ${w('manifestHash')}; fi
  # Even when skipping signatures, check extra and missing files with JXA and verify all hashes in one shasum call.
  APP_LIST="$WORK/app-check.sha256"
  app_hold() { /bin/rm -f "$APP_LIST"; hold "$@" }
  APP_OUT=$(jx appcheck "$WORK" "$MANIFEST_FILE" "$STAGED" "$APP_LIST" 2>>"$LOG") || APP_OUT=UNREADABLE
  APP_KIND="\${APP_OUT%%$'\\t'*}"
  APP_NAME="\${APP_OUT#*$'\\t'}"
  APP_NAME="\${APP_NAME%%$'\\n'*}"
  APP_NAME="\${APP_NAME[1,${helperLimit.display}]}"
  case "$APP_KIND" in
    OK) ;;
    EXTRA) log "확인표 밖 앱 파일: $APP_NAME"; app_hold "새 앱 파일이 확인표에 없어($APP_NAME)" ${w('appFileExtra')} a "$APP_NAME" ;;
    MISSING) log "확인표에 있는 앱 파일이 없음: $APP_NAME"; app_hold "확인표에 있는 새 앱 파일이 없어($APP_NAME)" ${w('appFileMissing')} a "$APP_NAME" ;;
    *) log "앱 폴더를 확인표와 대조하지 못했어"; app_hold "새 앱 폴더를 확인표와 대조하지 못했어" ${w('appCheckUnreadable')} ;;
  esac
  SHA_OUT=$( cd "$STAGED/Contents/Resources/app" && /usr/bin/shasum -a 256 --strict -c --quiet "$APP_LIST" 2>&1 )
  if (( $? != 0 )); then
    SHA_LINE=$(print -r -- "$SHA_OUT" | /usr/bin/grep -E -m1 ': FAILED( open or read)?$')
    # Strip only one matching suffix to preserve filenames ending in ': FAILED'.
    if [[ "$SHA_LINE" == *": FAILED open or read" ]]; then APP_NAME="\${SHA_LINE%: FAILED open or read}"; else APP_NAME="\${SHA_LINE%: FAILED}"; fi
    APP_NAME="\${APP_NAME#./}"
    APP_NAME="\${APP_NAME[1,${helperLimit.display}]}"
    log "앱 파일 해시가 확인표와 달라: $APP_NAME"
    app_hold "새 앱 파일의 해시가 확인표와 달라($APP_NAME)" ${w('appFileHash')} a "$APP_NAME"
  fi
  /bin/rm -f "$APP_LIST"
  if [[ -n "\${LAIR_UPDATE_HELPER_SKIP_CODESIGN:-}" ]]; then
    # Test only. Skip signature checks for unsigned mock apps.
    log "서명 검사 건너뜀(시험 전용)"
  else
    CS_OUT=$(/usr/bin/codesign --verify --deep --strict "$STAGED" 2>&1) || hold "새 앱 서명 검사 실패: \${CS_OUT[1,${helperLimit.display}]}" ${w('signFail')} a "\${CS_OUT[1,${helperLimit.display}]}"
    CS_INFO=$(/usr/bin/codesign -dv "$STAGED" 2>&1)
    GOT_TEAM=$(print -r -- "$CS_INFO" | /usr/bin/sed -n 's/^TeamIdentifier=//p' | /usr/bin/head -1)
    GOT_ID=$(print -r -- "$CS_INFO" | /usr/bin/sed -n 's/^Identifier=//p' | /usr/bin/head -1)
    if ${sh.when('helperMismatch', '[[ -n "$TEAM" ]]', '[[ "$GOT_TEAM" == "$TEAM" ]]')}; then hold "새 앱 팀 번호가 달라($GOT_TEAM)" ${w('teamMismatch')} a "$GOT_TEAM"; fi
    if ${sh.when('helperMismatch', '[[ -n "$BUNDLE_ID" ]]', '[[ "$GOT_ID" == "$BUNDLE_ID" ]]')}; then hold "새 앱 식별자가 달라($GOT_ID)" ${w('idMismatch')} a "$GOT_ID"; fi
  fi
  log "재검증 통과"

  # ---- (3) Record before and after each swap move. If the first record fails, hold without moving.
  # Record extension hosts just before swapping. Stop only those afterward, leaving hosts started with the new executable alone.
  OLD_HOSTS=$(bridge_host_pids)
  mkdir -p "\${PREV:h}" || hold "이전 버전 보관 폴더를 만들지 못했어" ${w('prevFolderMake')}
  # Set aside any older backup and delete it only after the new backup is in place.
  if [[ -e "$PREV" ]]; then
    [[ "\${PREV:h:t}" == ".lair-previous" ]] || hold "이전 버전 자리가 예상한 곳이 아니야($PREV)" ${w('prevUnexpected')} a "$PREV"
    [[ -e "$STALE" ]] && /bin/rm -rf "$STALE"
    mark swap:stale-moving || hold "이동 기록을 쓰지 못해 아무것도 옮기지 않았어" ${w('moveLogNothing')}
    /bin/mv "$PREV" "$STALE" || hold "옛 이전 버전을 치우지 못했어" ${w('stalePrev')}
  fi
  # Atomically exchange staging and install paths via renamex_np RENAME_SWAP to keep the install path occupied.
  # Record the staged inode first so the installed inode reveals completion after any interruption.
  # On volumes without exchange support fall back to two moves starting at swap:old-moving.
  SWAPINO="$WORK/swap-$JOBID.ino"
  SWAP_DONE=0
  ino_of "$STAGED" > "$SWAPINO" 2>/dev/null && [[ -s "$SWAPINO" ]] || hold "이동 기록을 쓰지 못해 아무것도 옮기지 않았어" ${w('moveLogNothing')}
  mark swap:exchanging || hold "이동 기록을 쓰지 못해 아무것도 옮기지 않았어" ${w('moveLogNothing')}
  log "교환 전: $STAGED <-> $INSTALL"
  exchange_apps "$STAGED" "$INSTALL"; SWAP_RC=$?
  if (( SWAP_RC == 2 )); then
    # On unknown results, check the installed inode. A match confirms exchange. Otherwise stop without falling back.
    if inode_marked "$SWAPINO"; then
      log "교환 결과를 받지 못했지만 설치 자리가 준비 앱이라 교환된 것으로 봐"
      SWAP_RC=0
    else
      hold "교환이 됐는지 알 수 없고 설치 자리가 그대로야" ${w('newToInstall')}
    fi
  fi
  if (( SWAP_RC == 0 )); then
    SWAP_DONE=1
    log "교환 후: 새 앱이 $INSTALL 에 있고 옛 버전이 $STAGED 에 있음"
    mark swap:exchanged
    if mark swap:old-parking && /bin/mv "$STAGED" "$PREV"; then
      log "옛 버전을 $PREV 로 옮김"
    else
      log "옛 버전을 이전 버전 자리로 옮기지 못해 다시 교환해 되돌려"
      exchange_apps "$STAGED" "$INSTALL"; UNDO_RC=$?
      if (( UNDO_RC == 2 )); then
        # After undoing the exchange the installed inode must differ from the staged marker.
        if inode_marked "$SWAPINO"; then UNDO_RC=1; else UNDO_RC=0; fi
      fi
      if (( UNDO_RC == 0 )); then
        ${sh.when('helperStale', '[[ -e "$STALE" ]]', '[[ -e "$PREV" ]]')} && /bin/mv "$STALE" "$PREV"
        hold "옛 버전을 이전 버전 자리로 옮기지 못해 교환을 되돌렸어" ${w('installToPrev')}
      fi
      stuck "교체 도중 실패했고 교환도 되돌리지 못했어(옛 버전 위치 $STAGED)" ${w('swapFailedNoRestore')} a "$STAGED"
    fi
  else
    log "교환을 하지 못해(이 볼륨이 지원하지 않을 수 있어) 두 이동으로 물러서"
  fi
  if (( ! SWAP_DONE )); then
    mark swap:old-moving || hold "이동 기록을 쓰지 못해 아무것도 옮기지 않았어" ${w('moveLogNothing')}
    log "이동 전: $INSTALL -> $PREV"
    if ! /bin/mv "$INSTALL" "$PREV"; then
      ${sh.when('helperStale', '[[ -e "$STALE" ]]', '[[ -e "$PREV" ]]')} && /bin/mv "$STALE" "$PREV"
      hold "설치본을 이전 버전 자리로 옮기지 못했어" ${w('installToPrev')}
    fi
    log "이동 후: 설치본이 $PREV 에 있음"
    [[ "\${LAIR_UPDATE_HELPER_DIE_AT:-}" == after-old-move ]] && { log "시험 전용: 여기서 끊김"; exit 137 }
    if ! mark swap:old-moved; then
      # Recording failed before the next move. Restore the previous version and hold.
      if /bin/mv "$PREV" "$INSTALL"; then hold "이동 기록을 쓰지 못해 이전 버전을 제자리로 돌렸어" ${w('moveLogRestored')}; fi
      stuck "이동 기록을 쓰지 못했고 이전 버전도 제자리로 돌리지 못했어(이전 버전 위치 $PREV)" ${w('moveLogNoRestore')} a "$PREV"
    fi
    mark swap:new-moving || {
      if /bin/mv "$PREV" "$INSTALL"; then hold "이동 기록을 쓰지 못해 이전 버전을 제자리로 돌렸어" ${w('moveLogRestored')}; fi
      stuck "이동 기록을 쓰지 못했고 이전 버전도 제자리로 돌리지 못했어(이전 버전 위치 $PREV)" ${w('moveLogNoRestore')} a "$PREV"
    }
    log "이동 전: $STAGED -> $INSTALL"
    if ! /bin/mv "$STAGED" "$INSTALL"; then
      log "새 앱을 설치 자리로 옮기지 못해 이전 버전을 되돌려"
      if /bin/mv "$PREV" "$INSTALL"; then
        hold "새 앱을 설치 자리로 옮기지 못했어" ${w('newToInstall')}
      fi
      stuck "교체 도중 실패했고 이전 버전도 되돌리지 못했어(이전 버전 위치 $PREV)" ${w('swapFailedNoRestore')} a "$PREV"
    fi
    log "이동 후: 새 앱이 $INSTALL 에 있음"
  fi
  mark swap:new-moved
  # Stop surviving extension hosts after swapping. Earlier shutdown would allow restarts with the old executable during revalidation.
  stop_bridge_hosts "$OLD_HOSTS"
  [[ -e "$STALE" ]] && /bin/rm -rf "$STALE"
  stage swapped || rollback "교체 뒤 단계를 기록하지 못했어" ${helperLimit.rollback} 0 ${w('stageSwapped')}
  RESUME=launch
fi

# ---- (4) Commit launched before starting the new app so it recognizes a trial launch.
if [[ "$RESUME" == launch ]]; then
  # Update login items before launch if the executable name changes. Return immediately if from == to and skip on resume if reg:applied exists.
  apply_registrations || rollback "바깥 등록을 새 실행 파일로 바꾸지 못했어($REG_FAIL)" ${helperLimit.rollback} 0 ${w('registrationsFailed')} a "$REG_FAIL"
  stage launched || rollback "켜기 전에 단계를 기록하지 못했어" ${helperLimit.rollback} 0 ${w('stageLaunch')}
  # Skip launch if a user launch during swapped already produced a health or failure marker. Avoid restarting a failed app.
  if ${sh.when('helperReady', '[[ -f "$HEALTH" ]]', '[[ -f "$FAIL" ]]')}; then log "새 앱이 이미 건강·실패 표시를 남겨 켜지 않아"
  elif launch_app; then mark launch:done; else log "새 앱 켜기 명령이 실패했어(프로세스 관찰로 이어 판단)"; fi
elif ${sh.when('helperRetryLaunch', '[[ "$RESUME" == health ]]', 'mhas launch:done', '[[ -f "$HEALTH" ]]', '[[ -f "$FAIL" ]]')}; then
  # Interruption may follow launched but precede startup. Launch only if the process check finds no instance.
  if launch_app; then mark launch:done; else log "새 앱 켜기 명령이 실패했어(프로세스 관찰로 이어 판단)"; fi
fi

if [[ "$RESUME" != done ]]; then
  # ---- (5) Check health.
  SECONDS=0
  SEEN=0
  while (( SECONDS < HEALTH_TIMEOUT )); do
    ${sh.choose('helperWatch', ['[[ -f "$FAIL" ]]', '[[ -f "$HEALTH" ]]', 'app_running', '(( SEEN == 1 ))', '(( SECONDS >= START_GRACE ))'], [
      '',
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `rollback_failed "새 앱이 실패를 알렸어" ${w('reported')} ${w('reportedDetail')} "$FAIL_EXIT_WAIT"`,
      `break`,
      `SEEN=1`,
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `rollback "새 앱이 건강 표시 전에 끝났어" ${helperLimit.rollback} 0 ${w('endBeforeHealth')}`,
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `rollback "새 앱 프로세스가 뜨지 않았어" ${helperLimit.rollback} 0 ${w('notStarted')}`,
    ])}
    sleep 2
  done

  ${sh.choose('helperTimeout', ['[[ -f "$HEALTH" ]]', 'app_running'], [
    '',
    /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `log "건강 표시는 없지만 새 앱이 살아 있어 죽이지 않고 끝내"
      WHY_IN=()
      finish unknown "건강 표시를 $HEALTH_TIMEOUT 초 안에 보지 못했지만 새 앱은 켜져 있어" 0 ${w('healthMissed')} a "$HEALTH_TIMEOUT"`,
    /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `rollback "건강 표시 없이 새 앱이 끝났어" ${helperLimit.rollback} 0 ${w('endNoHealth')}`,
  ])}
  log "건강 표시 확인, $OBSERVE 초 관찰"
  SECONDS=0
  while (( SECONDS < OBSERVE )); do
    # Even after health confirmation, roll back on reported failure. Wait for the new app to exit on its own.
    ${sh.choose('helperObserve', ['[[ -f "$FAIL" ]]', 'app_running'], [
      '',
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `rollback_failed "관찰 중 새 앱이 실패를 알렸어" ${w('obsReported')} ${w('obsReportedDetail')} "$FAIL_EXIT_WAIT"`,
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `rollback "관찰 중 새 앱이 끝났어" ${helperLimit.rollback} 0 ${w('obsEnded')}`,
    ])}
    sleep 1
  done
  [[ -f "$FAIL" ]] && rollback "관찰 끝에 새 앱이 실패 표시를 남겼어" "$FAIL_EXIT_WAIT" 1 ${w('obsMark')}
fi

stage healthy
# If swap recovery left the old version in staging, retry moving it to the previous path. On failure preserve staging as the only previous copy.
KEEP_STAGING=0
if ${sh.when('helperParkAfter', '[[ -e "$STAGED" ]]', '[[ -e "$PREV" ]]', 'mhas swap:exchanged')}; then
  if mkdir -p "\${PREV:h}" && /bin/mv "$STAGED" "$PREV"; then
    log "준비 자리에 남은 옛 버전을 $PREV 로 옮김"
    mhas swap:new-moved || mark swap:new-moved
  else
    KEEP_STAGING=1
    log "준비 자리에 남은 옛 버전을 옮기지 못해 준비 폴더를 지우지 않아($STAGED)"
  fi
fi
# Remove staging leftovers and the downloaded ZIP. Keep .lair-previous for manual rollback.
${sh.when('helperStaged', '(( KEEP_STAGING ))', '[[ "${STAGING:t}" == .lair-update-* ]]')} && /bin/rm -rf "$STAGING"
${sh.when('helperCleanZip', '[[ -n "$ZIP" ]]', '[[ -f "$ZIP" ]]')} && /bin/rm -f "$ZIP"
finish updated "" 0
`;
  return SCRIPT.replace('@@JXA@@', () => JXA_SOURCE.trimEnd());
}
