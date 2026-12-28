// External registration snippets embedded verbatim by helper-mac.ts, helper-win.ts and helper-linux.ts.
// Only when executable names change (from != to), update registered paths before launch and restore old values on rollback.
// Back up files on macOS and Linux or shortcuts and items.json on Windows under registrations-<job ID>/ in the work directory. Mark reg:applied only after all changes.
// Generate scripts and function source without importing Electron. Escape shell interpolation markers and double backslashes in TypeScript templates.
import { js, ps, sh, registrationChars } from './helper-policy';
import identity from '../../shared/app-identity.json';

// Embed the same Pruv character table in the standalone helper and the autostart and handler writers.
// Double backslashes in arguments and strings. Escape percent signs and control characters only in strings.
// Embed source verbatim with toString(). Bundled keepNames can inject naming calls into nested declarations and arrows,
// causing ReferenceError in the standalone helper. Use method shorthand to avoid injection.
function desktopEntry(chars: string) {
  return {
    desktopExecArgument(value: string): string {
      let result = '"';
      let start = 0;
      for (let i = 0; i < value.length; i++) {
        const kind = chars[value.charCodeAt(i)];
        if (!kind || kind === '0' || kind === '6') continue;
        result += value.slice(start, i);
        if (kind === '1') result += '\\\\' + (value[i] === '\\' ? '\\\\' : value[i]);
        else if (kind === '2') result += '%%';
        else result += kind === '3' ? '\\n' : kind === '4' ? '\\r' : '\\t';
        start = i + 1;
      }
      return result + value.slice(start) + '"';
    },

    execToken(path: string): string | null {
      let quoted = false;
      for (let i = 0; i < path.length; i++) {
        const kind = chars[path.charCodeAt(i)];
        if (kind === '0') continue;
        if (kind && kind < '5') return null;
        if (kind || /\s/.test(path[i])) quoted = true;
      }
      return quoted ? '"' + path + '"' : path;
    },
  };
}

export const { desktopExecArgument, execToken } = desktopEntry(registrationChars);

/**
 * Insert this macOS zsh snippet after JOBID, WORK, INSTALL, FROM_EXE, TO_EXE, LAUNCH_*, log, mark, mhas and rb_note.
 * apply_registrations returns 0 for success including no changes, or 1 after undoing changes and setting REG_FAIL to the failed target.
 * restore_registrations rolls back recorded changes only. launch_app calls reg_load_target to reload the unloaded kickstart target.
 */
export const macRegistrationsScript =
  /* i18n-keep: Developer comments and logs embedded in the macOS helper script. */ `# ---- macOS registrations. Update login plist ProgramArguments.0 from the old executable to the new one. Return immediately if from == to.
# Save original plists and index.tsv (tab-separated copy name, plist path and label per row) in registrations-<job ID>/mac for rollback.
# Save, bootout if loaded, then edit a temporary copy and mv. Editing a loaded plist has caused subsequent bootout and bootstrap to fail with error 5.
# Reload only the kickstart target in launch_app (reg_load_target). RunAtLoad would start extra instances for other labels. launchd reads those plists at next login.
REG_DIR="$WORK/registrations-$JOBID/mac"
REG_INDEX="$REG_DIR/index.tsv"
REG_FAIL=""
LAUNCHCTL="\${LAIR_UPDATE_HELPER_LAUNCHCTL:-/bin/launchctl}"
reg_loaded() { "$LAUNCHCTL" print "gui/$UID/$1" >/dev/null 2>&1 }
reg_arg0() { /usr/bin/plutil -extract ProgramArguments.0 raw -o - "$1" 2>/dev/null }
reg_label() { /usr/bin/plutil -extract Label raw -o - "$1" 2>/dev/null }
# Unload if loaded, otherwise return 0.
reg_unload() {
  reg_loaded "$1" || return 0
  log "launchctl bootout gui/$UID/$1"
  "$LAUNCHCTL" bootout "gui/$UID/$1" >> "$LOG" 2>&1
}
# Retry up to five times at one-second intervals since work may still be in progress just after bootout.
reg_load() {
  local i
  for i in 1 2 3 4 5; do
    log "launchctl bootstrap gui/$UID $1 ($i/5)"
    "$LAUNCHCTL" bootstrap "gui/$UID" "$1" >> "$LOG" 2>&1 && return 0
    (( i < 5 )) && sleep 1
  done
  return 1
}
# Before kickstart, launch_app reloads the target service unloaded here. RunAtLoad starts the app.
# Loading during apply or rollback would start the app and let it read the job before launched or rolled-back is committed.
reg_load_target() {
  local label="\${LAUNCH_TARGET##*/}" plist
  plist="$HOME/Library/LaunchAgents/$label.plist"
  reg_loaded "$label" && return 0
  [[ -f "$plist" ]] || return 0
  reg_load "$plist"
}
# Replace plist $1 with file $2 via a temporary sibling and mv. If supplied, set ProgramArguments.0 in the copy to $3.
reg_swap_in() {
  local tmp="$1.lair-reg.$$"
  /bin/cp -p "$2" "$tmp" || return 1
  if [[ -n "\${3:-}" ]]; then
    # plutil -replace actually inserts before the array item. Remove it and insert at the same index.
    { /usr/bin/plutil -remove ProgramArguments.0 "$tmp" && /usr/bin/plutil -insert ProgramArguments.0 -string "$3" "$tmp" } >> "$LOG" 2>&1 || { /bin/rm -f "$tmp"; return 1 }
  fi
  /bin/mv -f "$tmp" "$1" || { /bin/rm -f "$tmp"; return 1 }
}

apply_registrations() {
  ${sh.choose('registrationStart', ['[[ "$FROM_EXE" == "$TO_EXE" ]]', 'mhas reg:applied'],
    ['', 'return 0', /* i18n-keep: Helper registration log. */ 'log "바깥 등록은 이미 바꿨어"; return 0'])}
  local old="$INSTALL/Contents/MacOS/$FROM_EXE" new="$INSTALL/Contents/MacOS/$TO_EXE"
  local plist name label line arg0 row
  local -a rows
  REG_FAIL=""
  # (1) Back up only entries pointing to the old executable. Never overwrite backups with new values.
  for plist in "$HOME/Library/LaunchAgents"/com.lair.next.host*.plist(N); do
    arg0=$(reg_arg0 "$plist")
    [[ "$arg0" == "$old" ]] || continue
    label=$(reg_label "$plist")
    if [[ -z "$label" ]]; then log "라벨을 읽지 못해 건드리지 않아: $plist"; continue; fi
    name="\${plist:t}"
    if ! mkdir -p "$REG_DIR"; then REG_FAIL="$plist"; restore_registrations; return 1; fi
    if [[ ! -e "$REG_DIR/$name" ]]; then
      if ! { /bin/cp -p "$plist" "$REG_DIR/$name.tmp" && /bin/mv -f "$REG_DIR/$name.tmp" "$REG_DIR/$name" }; then
        log "옛 plist 사본을 저장하지 못했어: $plist"
        /bin/rm -f "$REG_DIR/$name.tmp"
        REG_FAIL="$plist"; restore_registrations; return 1
      fi
    fi
    row="$name"$'\\t'"$plist"$'\\t'"$label"
    if ! /usr/bin/grep -Fxq -- "$row" "$REG_INDEX" 2>/dev/null; then
      if ! print -r -- "$row" >> "$REG_INDEX"; then log "기록 index 를 쓰지 못했어"; REG_FAIL="$plist"; restore_registrations; return 1; fi
    fi
  done
  [[ -f "$REG_INDEX" ]] || { log "바꿀 바깥 등록이 없어"; mark reg:applied || log "이동 기록 reg:applied 를 쓰지 못했어(다시 불려도 같은 결과라 계속)"; return 0 }
  rows=("\${(@f)$(/bin/cat "$REG_INDEX")}")
  # (2) Run bootout if loaded, then edit a temporary copy and mv.
  for line in "\${rows[@]}"; do
    [[ -n "$line" ]] || continue
    IFS=$'\\t' read -r name plist label <<< "$line"
    arg0=$(reg_arg0 "$plist")
    [[ "$arg0" == "$old" ]] || continue
    if ! reg_unload "$label"; then log "launchctl bootout 실패: $label"; REG_FAIL="$plist"; restore_registrations; return 1; fi
    if ! reg_swap_in "$plist" "$plist" "$new"; then log "plist 를 새 실행 파일로 바꾸지 못했어: $plist"; REG_FAIL="$plist"; restore_registrations; return 1; fi
    log "로그인 항목을 새 실행 파일로 바꿈: $plist"
  done
  mark reg:applied || log "이동 기록 reg:applied 를 쓰지 못했어(다시 불려도 같은 결과라 계속)"
  return 0
}

# Rollback is idempotent. For each recorded plist, bootout if loaded and restore the original. launch_app reloads via reg_load_target.
# Report errors via rb_note without stopping rollback.
restore_registrations() {
  local line name plist label saved
  local -a rows
  [[ -f "$REG_INDEX" ]] || return 0
  rows=("\${(@f)$(/bin/cat "$REG_INDEX")}")
  for line in "\${rows[@]}"; do
    [[ -n "$line" ]] || continue
    IFS=$'\\t' read -r name plist label <<< "$line"
    saved="$REG_DIR/$name"
    if [[ ! -f "$saved" ]]; then rb_note "바깥 등록 사본이 없어 되돌리지 못했어: $plist"; continue; fi
    if ! /usr/bin/cmp -s "$saved" "$plist"; then
      reg_unload "$label" || rb_note "launchctl bootout 실패: $label"
      if reg_swap_in "$plist" "$saved"; then log "로그인 항목을 옛 값으로 되돌림: $plist"; else rb_note "plist 를 옛 값으로 되돌리지 못했어: $plist"; continue; fi
    fi
  done
  return 0
}
`;

/**
 * Insert this Windows PowerShell 5.1 snippet after Write-Log, Test-MoveMark, Add-MoveMark, Add-RollbackNote, Read-Json, Write-Json and Get-TrustedPublisher.
 * Update-Registrations returns empty text on success or the target name after undoing changes on failure. Restore-Registrations rolls back. Install-NewUninstaller runs after confirmation without rollback.
 * Update Programs and Desktop Lair.lnk shortcuts, uninstall DisplayIcon, lair:// handler command and login entry only if they reference this installation's old executable.
 */
export const winRegistrationsScript =
  /* i18n-keep: Developer comments and logs embedded in the Windows helper script. */ `# ---- Windows registrations. Update shortcuts, uninstall entries, the lair:// handler and startup entries. Return immediately if FromExe == ToExe.
# For rollback, save shortcut copies under shortcuts and old registry values ({kind, key, name, old, type}) in items.json under registrations-<job ID>.
# Return the install root only if the installer EXE uninstall entry matches this install (as in Update-InstalledVersion), otherwise an empty string.
function Get-OwnUninstallRoot($Key) {
  $root = [string]$Key.GetValue('InstallLocation')
  if (${ps.when('helperUninstall', '[string]::IsNullOrWhiteSpace($root)', "$Install -ieq (Join-Path $root 'app')",
    "Test-FileExists (Join-Path $root 'Uninstall.exe')", `[string]$Key.GetValue('UninstallString') -ieq ('"' + (Join-Path $root 'Uninstall.exe') + '"')`)}) { return '' }
  return $root
}
function Get-RegistrationsDir { return (Join-Path $WorkDir ('registrations-' + $script:JobId)) }
function Open-UserHive { return [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64) }
function Get-RegistryRaw($Key, [string]$Name) { return $Key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
# Labels and paths for both shortcuts
function Get-ShortcutPaths {
  return @(
    @{ tag = 'Programs'; path = (Join-Path ([Environment]::GetFolderPath('Programs')) 'Lair.lnk') },
    @{ tag = 'Desktop'; path = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Lair.lnk') }
  )
}
# Match the old path case-insensitively as a whole token. A trailing filename character indicates a different path.
function Get-OldPathPattern([string]$OldFile) { return ([regex]::Escape($OldFile) + '(?=$|[\\s"'',])') }

function Update-Registrations {
  ${ps.choose('registrationStart', ['$FromExe -ieq $ToExe', "Test-MoveMark 'reg:applied'"],
    ['', "return ''", /* i18n-keep: Helper registration log. */ "Write-Log '바깥 등록은 이미 바꿨어'; return ''"])}
  $old = Join-Path $Install $FromExe
  $new = Join-Path $Install $ToExe
  $dir = Get-RegistrationsDir
  $shortDir = Join-Path $dir 'shortcuts'
  $itemsFile = Join-Path $dir 'items.json'
  $pattern = Get-OldPathPattern $old
  $what = '외부 등록'
  $hive = $null
  $shell = $null
  try {
    $hive = Open-UserHive
    # (1) Save missing shortcut backups and old registry values. Preserve originals already in items.json.
    $shell = New-Object -ComObject WScript.Shell
    foreach ($s in (Get-ShortcutPaths)) {
      $what = $s.tag + ' 바로가기'
      if (-not (Test-FileExists $s.path)) { continue }
      $link = $shell.CreateShortcut($s.path)
      if ([string]$link.TargetPath -ine $old) { continue }
      $copy = Join-Path $shortDir ($s.tag + '-Lair.lnk')
      if (-not (Test-FileExists $copy)) {
        if (-not (New-Folder $shortDir)) { throw 'SHORTCUT_COPY_FOLDER' }
        Copy-Item -LiteralPath $s.path -Destination $copy
      }
    }
    $items = New-Object System.Collections.ArrayList
    $saved = Read-Json $itemsFile
    if ($null -ne $saved) { foreach ($entry in @($saved)) { [void]$items.Add($entry) } }
    $found = New-Object System.Collections.ArrayList
    $what = '프로그램 제거 항목 아이콘'
    $uninstallPath = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Lair'
    $k = $hive.OpenSubKey($uninstallPath, $false)
    if ($null -ne $k) {
      try {
        if (${ps.when('registrationOwn', 'Get-OwnUninstallRoot $k', "[string]$k.GetValue('DisplayIcon') -ieq ($old + ',0')")}) {
          [void]$found.Add([ordered]@{ kind = 'uninstall-icon'; key = $uninstallPath; name = 'DisplayIcon'; old = [string](Get-RegistryRaw $k 'DisplayIcon'); type = [string]$k.GetValueKind('DisplayIcon') })
        }
      } finally { $k.Dispose() }
    }
    $what = 'lair:// 링크 연결'
    $handlerPath = 'Software\\Classes\\lair\\shell\\open\\command'
    $k = $hive.OpenSubKey($handlerPath, $false)
    if ($null -ne $k) {
      try {
        $value = [string](Get-RegistryRaw $k '')
        if (${ps.when('registrationValue', '$value', "[regex]::IsMatch($value, $pattern, 'IgnoreCase')")}) {
          [void]$found.Add([ordered]@{ kind = 'protocol-handler'; key = $handlerPath; name = ''; old = $value; type = [string]$k.GetValueKind('') })
        }
      } finally { $k.Dispose() }
    }
    $what = '로그인 시 자동 실행'
    $runPath = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run'
    $k = $hive.OpenSubKey($runPath, $false)
    if ($null -ne $k) {
      try {
        foreach ($valueName in $k.GetValueNames()) {
          $kind = $k.GetValueKind($valueName)
          if (${ps.when('registrationType', '$kind -eq [Microsoft.Win32.RegistryValueKind]::String', '$kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString')}) { continue }
          $value = [string](Get-RegistryRaw $k $valueName)
          if (${ps.when('registrationValue', '$value', "[regex]::IsMatch($value, $pattern, 'IgnoreCase')")}) {
            [void]$found.Add([ordered]@{ kind = 'login-run'; key = $runPath; name = [string]$valueName; old = $value; type = [string]$kind })
          }
        }
      } finally { $k.Dispose() }
    }
    $added = $false
    foreach ($candidate in $found) {
      $have = $false
      foreach ($entry in $items) { if (${ps.when('registrationEntry', "[string]$entry.key -ceq $candidate['key']", "[string]$entry.name -ceq $candidate['name']")}) { $have = $true; break } }
      if (-not $have) { [void]$items.Add($candidate); $added = $true }
    }
    if ($added) {
      $what = '이전 레지스트리 값 저장'
      if (-not (New-Folder $dir)) { throw 'ITEMS_FOLDER' }
      if (-not (Write-Json $itemsFile $items.ToArray())) { throw 'ITEMS_WRITE' }
    }
    # (2) Update only values still containing the old path. Leave updated values alone.
    foreach ($s in (Get-ShortcutPaths)) {
      $what = $s.tag + ' 바로가기'
      if (-not (Test-FileExists $s.path)) { continue }
      $link = $shell.CreateShortcut($s.path)
      if ([string]$link.TargetPath -ine $old) { continue }
      $link.TargetPath = $new
      $icon = [string]$link.IconLocation
      if (${ps.when('registrationIcon', "$icon -match '^(.*),(-?[0-9]+)$'", '$Matches[1] -ieq $old')}) { $link.IconLocation = ($new + ',' + $Matches[2]) }
      elseif ($icon -ieq $old) { $link.IconLocation = $new }
      $link.Save()
      Write-Log "바로가기를 새 실행 파일로 바꿈: $($s.path)"
    }
    $replacement = $new.Replace('$', '$$')
    foreach ($entry in $items) {
      $what = [string]$entry.kind
      $k = $hive.OpenSubKey([string]$entry.key, $true)
      if ($null -eq $k) { continue }
      try {
        $current = [string](Get-RegistryRaw $k ([string]$entry.name))
        if (-not (${ps.when('registrationValue', '$current', "[regex]::IsMatch($current, $pattern, 'IgnoreCase')")})) { continue }
        $next = [regex]::Replace($current, $pattern, $replacement, 'IgnoreCase')
        $type = [Microsoft.Win32.RegistryValueKind]::String
        if ([string]$entry.type -ceq 'ExpandString') { $type = [Microsoft.Win32.RegistryValueKind]::ExpandString }
        $k.SetValue([string]$entry.name, $next, $type)
        Write-Log "레지스트리 값을 새 실행 파일로 바꿈: $($entry.key) $($entry.name)"
      } finally { $k.Dispose() }
    }
    if (-not (Add-MoveMark 'reg:applied')) { Write-Log '이동 기록 reg:applied 를 쓰지 못했어(다시 불려도 같은 결과라 계속)' }
    return ''
  } catch {
    Write-Log "바깥 등록을 바꾸지 못했어($what): $($_.Exception.Message)"
    Restore-Registrations
    return $what
  } finally {
    if ($null -ne $shell) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { } }
    if ($null -ne $hive) { $hive.Dispose() }
  }
}

# Rollback restores recorded values and shortcuts. Safe to repeat. Skip if no records exist and log errors without stopping.
function Restore-Registrations {
  $dir = Get-RegistrationsDir
  if (-not (Test-Exists $dir)) { return }
  $shortDir = Join-Path $dir 'shortcuts'
  foreach ($s in (Get-ShortcutPaths)) {
    $copy = Join-Path $shortDir ($s.tag + '-Lair.lnk')
    if (-not (Test-FileExists $copy)) { continue }
    try {
      if (${ps.when('registrationBackup', 'Test-FileExists $s.path', '(Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash -ceq (Get-FileHash -LiteralPath $s.path -Algorithm SHA256).Hash')}) { continue }
      $temp = $s.path + '.' + $PID + '.lair-reg'
      try {
        Copy-Item -LiteralPath $copy -Destination $temp -Force
        Move-Item -LiteralPath $temp -Destination $s.path -Force
      } catch { try { if (Test-Exists $temp) { Remove-Item -LiteralPath $temp -Force } } catch { }; throw }
      Write-Log "바로가기를 옛 값으로 되돌림: $($s.path)"
    } catch { Add-RollbackNote "바로가기를 되돌리지 못했어 $($s.path): $($_.Exception.Message)" }
  }
  $saved = Read-Json (Join-Path $dir 'items.json')
  if ($null -eq $saved) { return }
  $hive = $null
  try {
    $hive = Open-UserHive
    foreach ($entry in @($saved)) {
      try {
        $k = $hive.OpenSubKey([string]$entry.key, $true)
        if ($null -eq $k) { Add-RollbackNote "레지스트리 키가 없어 되돌리지 못했어 $($entry.key)"; continue }
        try {
          $current = [string](Get-RegistryRaw $k ([string]$entry.name))
          if ($current -ceq [string]$entry.old) { continue }
          $type = [Microsoft.Win32.RegistryValueKind]::String
          if ([string]$entry.type -ceq 'ExpandString') { $type = [Microsoft.Win32.RegistryValueKind]::ExpandString }
          $k.SetValue([string]$entry.name, [string]$entry.old, $type)
          Write-Log "레지스트리 값을 옛 값으로 되돌림: $($entry.key) $($entry.name)"
        } finally { $k.Dispose() }
      } catch { Add-RollbackNote "레지스트리 값을 되돌리지 못했어 $($entry.key) $($entry.name): $($_.Exception.Message)" }
    }
  } catch { Add-RollbackNote "레지스트리를 열지 못해 되돌리지 못했어: $($_.Exception.Message)" }
  finally { if ($null -ne $hive) { $hive.Dispose() } }
}

# Replace the external uninstaller only after confirmed success, without rollback. Call even if FromExe == ToExe. Skip if no new file exists.
# Skip missing files, unmatched uninstall entries (including ZIP installs) or different signing publishers. On failure remove the temp file and log only, preserving the old file and update result.
function Install-NewUninstaller {
  $source = Join-Path $Install 'resources\\installer\\Uninstall.exe'
  if (-not (Test-FileExists $source)) { return }
  $hive = $null
  $key = $null
  $temp = ''
  try {
    $hive = Open-UserHive
    $key = $hive.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Lair', $false)
    if ($null -eq $key) { return }
    $root = Get-OwnUninstallRoot $key
    if (-not $root) { return }
    if ((Get-TrustedPublisher $source) -cne [string]$job.windowsPublisher) { Write-Log '새 제거 프로그램의 게시자가 달라 바꾸지 않아'; return }
    $target = Join-Path $root 'Uninstall.exe'
    $temp = Join-Path $root ('Uninstall.exe.' + $PID + '.tmp')
    Copy-Item -LiteralPath $source -Destination $temp -Force
    Move-Item -LiteralPath $temp -Destination $target -Force
    Write-Log "제거 프로그램을 새 버전 것으로 바꿈: $target"
  } catch {
    Write-Log "제거 프로그램을 바꾸지 못했어(옛 것 유지): $($_.Exception.Message)"
    try { if ($temp -and (Test-Exists $temp)) { Remove-Item -LiteralPath $temp -Force } } catch { }
  } finally {
    if ($null -ne $key) { $key.Dispose() }
    if ($null -ne $hive) { $hive.Dispose() }
  }
}
`;

/**
 * Insert the Linux CommonJS snippet at top level after fs, path, writeLog, exists, isFile, message, readJson, writeJson, addMoveMark, testMoveMark, addRollbackNote, WorkDir, JobId, AppImage, Install, FromExe and ToExe.
 * applyRegistrations returns empty text on success or the target path after undoing changes on failure. restoreRegistrations rolls back recorded changes only.
 * Only tar installations change desktop entries. AppImage keeps its filename and system packages skip in-app updates.
 */
export const linuxRegistrationsScript =
  /* i18n-keep: Developer comments and logs embedded in the Linux helper script. */ `// ---- Linux tar registrations. Update Exec in autostart and lair:// handler desktop entries. Return immediately if FromExe === ToExe.
// Save originals and index.json ({name, file, handler}) under registrations-<job ID>/linux for rollback.
const { desktopExecArgument, execToken } = (${desktopEntry.toString()})('${registrationChars}');
// Derive the handler desktop filename from appId in app-identity.json as for DESKTOP_FILE in capture-overlay.ts.
const RegHandlerDesktop = ${JSON.stringify(`${identity.appId}.desktop`)};
function regDir() { return path.join(WorkDir, 'registrations-' + JobId, 'linux'); }
// Follow XDG. Use absolute environment paths only, otherwise default under home.
function regHome(envName, fallback) {
  const value = process.env[envName];
  return value && path.isAbsolute(value) ? value : path.join(require('os').homedir(), fallback);
}
// Replace the old Exec path in either quoted desktopExecArgument or handler form, preserving the form. Return null if neither matches.
function regConvertExec(value, oldFile, newFile) {
  const quotedOld = desktopExecArgument(oldFile);
  if (value.indexOf(quotedOld) >= 0) return value.split(quotedOld).join(desktopExecArgument(newFile));
  // Skip the bare handler form if execToken is null since no handler file is written for such paths.
  const plainOld = execToken(oldFile);
  const plainNew = execToken(newFile);
  if (${js.when('registrationExec', 'plainOld !== null', 'plainNew !== null', 'value.indexOf(plainOld) === 0')}) {
    const rest = value.slice(plainOld.length);
    if (${js.when('registrationBoundary', "rest === ''", '/^\\s/.test(rest)')}) return plainNew + rest;
  }
  return null;
}
// Return rewritten file text or null if no Exec= line changed. Also change Icon=lair-preview to Icon=lair for handlers.
function regConvertText(text, oldFile, newFile, handler) {
  const lines = text.split('\\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('Exec=') !== 0) continue;
    const next = regConvertExec(lines[i].slice(5), oldFile, newFile);
    if (next !== null) { lines[i] = 'Exec=' + next; changed = true; }
  }
  ${js.choose('registrationChange', ['changed', 'handler'], [
    '', 'return null;',
    `for (let i = 0; i < lines.length; i++) lines[i] = lines[i].replace(/^Icon=lair-preview(\\s*)$/, 'Icon=lair$1');`,
  ])}
  return lines.join('\\n');
}
function regTargets() {
  const list = [];
  const autostart = path.join(regHome('XDG_CONFIG_HOME', '.config'), 'autostart');
  try {
    for (const name of fs.readdirSync(autostart).sort()) {
      if (${js.when('registrationAuto', "name.indexOf('dev.lair.next.host') === 0", "name.slice(-8) === '.desktop'")}) list.push({ file: path.join(autostart, name), handler: false });
    }
  } catch (error) { }
  list.push({ file: path.join(regHome('XDG_DATA_HOME', path.join('.local', 'share')), 'applications', RegHandlerDesktop), handler: true });
  return list;
}

function applyRegistrations() {
  if (AppImage) return '';
  ${js.choose('registrationStart', ['FromExe === ToExe', "testMoveMark('reg:applied')"],
    ['', "return '';", /* i18n-keep: Helper registration log. */ "writeLog('바깥 등록은 이미 바꿨어'); return '';"])}
  const oldFile = path.join(Install, FromExe);
  const newFile = path.join(Install, ToExe);
  const dir = regDir();
  const indexFile = path.join(dir, 'index.json');
  let index = readJson(indexFile);
  if (!Array.isArray(index)) index = [];
  // (1) Back up only files pointing to the old path. Never overwrite backups with new values.
  for (const target of regTargets()) {
    let text;
    try { text = fs.readFileSync(target.file, 'utf8'); } catch (error) { continue; }
    if (regConvertText(text, oldFile, newFile, target.handler) === null) continue;
    const name = (target.handler ? 'handler-' : 'autostart-') + path.basename(target.file);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const copy = path.join(dir, name);
      if (!exists(copy)) {
        const temp = copy + '.' + process.pid + '.tmp';
        fs.copyFileSync(target.file, temp);
        fs.renameSync(temp, copy);
      }
      if (!index.some(function (entry) { return entry && entry.name === name; })) {
        index.push({ name: name, file: target.file, handler: target.handler });
        if (!writeJson(indexFile, index)) throw new Error('index.json 을 쓰지 못했어');
      }
    } catch (error) {
      writeLog('옛 파일 사본을 저장하지 못했어 ' + target.file + ' : ' + message(error));
      restoreRegistrations();
      return target.file;
    }
  }
  // (2) Rename temporary files into place, preserving permissions.
  for (const entry of index) {
    if (${js.when('registrationItem', 'entry', "typeof entry.file === 'string'")}) continue;
    const temp = entry.file + '.' + process.pid + '.lair-reg';
    try {
      const next = regConvertText(fs.readFileSync(entry.file, 'utf8'), oldFile, newFile, entry.handler === true);
      if (next === null) continue;
      const mode = fs.statSync(entry.file).mode & 0o7777;
      fs.writeFileSync(temp, next, { mode: mode });
      fs.chmodSync(temp, mode);
      fs.renameSync(temp, entry.file);
      writeLog('바깥 등록을 새 실행 파일로 바꿈: ' + entry.file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch (removeError) { }
      writeLog('바깥 등록을 바꾸지 못했어 ' + entry.file + ' : ' + message(error));
      restoreRegistrations();
      return entry.file;
    }
  }
  if (!addMoveMark('reg:applied')) writeLog('이동 기록 reg:applied 를 쓰지 못했어(다시 불려도 같은 결과라 계속)');
  return '';
}

// Restore backups via temporary files and rename. Skip identical files or missing records. Log errors and continue.
function restoreRegistrations() {
  if (AppImage) return;
  const dir = regDir();
  const index = readJson(path.join(dir, 'index.json'));
  if (!Array.isArray(index)) return;
  for (const entry of index) {
    if (${js.when('registrationRecord', 'entry', "typeof entry.name === 'string'", "typeof entry.file === 'string'")}) continue;
    const temp = entry.file + '.' + process.pid + '.lair-reg';
    try {
      const copy = path.join(dir, entry.name);
      if (!isFile(copy)) { addRollbackNote('바깥 등록 사본이 없어 되돌리지 못했어 ' + entry.file); continue; }
      let same = false;
      try { same = fs.readFileSync(copy).equals(fs.readFileSync(entry.file)); } catch (error) { }
      if (same) continue;
      fs.copyFileSync(copy, temp);
      fs.renameSync(temp, entry.file);
      writeLog('바깥 등록을 옛 값으로 되돌림: ' + entry.file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch (removeError) { }
      addRollbackNote('바깥 등록을 되돌리지 못했어 ' + entry.file + ' : ' + message(error));
    }
  }
}
`;
