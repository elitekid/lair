// Windows update helper (PowerShell 5.1) following the macOS stages in helper-mac.ts.
// Verify Windows signing and hardware separately. Pass -WorkDir <work directory> and optionally -JobId <job ID>.
// Write human-readable reason and why code to the result file. Use w() so tsc catches invalid codes. All argument values are [string].
// Double PowerShell backslashes in the TypeScript template and avoid backticks and interpolation markers.
// Follow macOS decisions using Windows tools. Writes return $true or $false without throwing so callers can branch like the macOS stage-or-hold check.
import { ps, helperLimit, stage } from './helper-policy';
import type { UpdateWhyCode } from '../../shared/app-update';
import { winRegistrationsScript } from './registrations';
import { WINDOWS_REAL_PATH_PS, WINDOWS_TRUST_PS } from './windows';
import { BRIDGE_HOST_PATH, BRIDGE_HOST_SCRIPT } from './bridge-host';

const w = (code: UpdateWhyCode): string => code;

/** Windows PowerShell helper script taking -WorkDir <work directory>. */
export function windowsHelperScript(): string {
  const SCRIPT =
  /* i18n-keep: Preserve legacy helper reason identifiers, comments and logs. The UI maps reasons via updateReasonText in backend-text.ts. */ `param([Parameter(Mandatory = $true)][string]$WorkDir, [string]$JobId = '')
# Lair update helper. Swap, launch and check health. Roll back on failure.
# After interruption, use move-log.json and actual install, previous, staged and failed paths to resume or roll back.
$ErrorActionPreference = 'Stop'
${WINDOWS_TRUST_PS}
${WINDOWS_REAL_PATH_PS}
$jobFile = Join-Path $WorkDir 'job.json'
$script:Log = Join-Path $WorkDir 'logs\\helper.log'
# Save the argument before assignment since script-level $JobId and $script:JobId are the same variable.
$ArgJobId = $JobId
$script:JobId = ''
$script:RbWhy = $null
$script:ExeNames = $null
$script:Claim = $null
$script:ClaimOk = $false
$script:ClaimHold = $false
# Helper session ID or $null. For profile installs, skip unreadable paths in other sessions and limit prelaunch checks to this session.
$script:MySession = $null
try { $script:MySession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId } catch { }

function Get-Now { return (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture) }
function Write-Log([string]$Line) {
  try {
    $dir = Split-Path -Parent $script:Log
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    # The launcher opened this log for helper stdout. Share ReadWrite to coexist with its writer since Add-Content may fail.
    $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
    $stream = New-Object System.IO.FileStream($script:Log, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, $share)
    try {
      $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes(("{0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $Line) + [System.Environment]::NewLine)
      $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
  } catch { }
}
function Test-Exists([string]$Path) { try { return [bool](Test-Path -LiteralPath $Path) } catch { return $false } }
function Test-FileExists([string]$Path) { try { return [bool](Test-Path -LiteralPath $Path -PathType Leaf) } catch { return $false } }
# Use native CNG hashing because managed SHA256 in PS 5.1 Get-FileHash is slow. Propagate errors.
# Ignore load errors at startup so hashing throws during revalidation and the update is held.
try { Add-Type -AssemblyName System.Core } catch { }
# Prefix long absolute paths for traversal and hashing to avoid the 260-character limit.
function Get-LongPath([string]$Path) {
  if ($Path.Length -lt 248 -or $Path.StartsWith('\\\\?\\')) { return $Path }
  if ($Path.StartsWith('\\\\')) { return '\\\\?\\UNC\\' + $Path.Substring(2) }
  return '\\\\?\\' + $Path
}
function Get-Sha256Hex([string]$Path) {
  if ($null -eq $script:Sha256Hasher) { $script:Sha256Hasher = [System.Security.Cryptography.SHA256Cng]::new() }
  $Path = Get-LongPath $Path
  $stream = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read, 1048576, [System.IO.FileOptions]::SequentialScan)
  try { $bytes = $script:Sha256Hasher.ComputeHash($stream) } finally { $stream.Dispose() }
  return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
}
function Get-EnvInt([string]$Name, [int]$Default) {
  try { $raw = [System.Environment]::GetEnvironmentVariable($Name); if ($raw -match '^[0-9]+$') { return [int]$raw } } catch { }
  return $Default
}

# Return null for missing, empty or invalid JSON.
function Read-Json([string]$Path) {
  try {
    if (-not (Test-FileExists $Path)) { return $null }
    $text = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($text)) { return $null }
    return ($text | ConvertFrom-Json)
  } catch { return $null }
}
# Replace JSON via a temporary sibling in UTF-8 without BOM. Return a boolean without throwing.
# Antivirus or indexing may hold files briefly. Try the entire write and replace up to three times, 200ms apart. Log only the final failure.
function Write-Json([string]$Path, $Object) {
  $temp = "$Path.$PID.tmp"
  for ($attempt = 1; $attempt -le ${helperLimit.write}; $attempt++) {
    try {
      $text = ConvertTo-Json -InputObject $Object -Depth 10
      [System.IO.File]::WriteAllText($temp, $text, (New-Object System.Text.UTF8Encoding($false)))
      # Pass [NullString]::Value since a string parameter converts $null to empty text and Replace throws.
      if (Test-Exists $Path) { [System.IO.File]::Replace($temp, $Path, [NullString]::Value) } else { [System.IO.File]::Move($temp, $Path) }
      return $true
    } catch {
      $message = $_.Exception.Message
      try { if (Test-Exists $temp) { Remove-Item -LiteralPath $temp -Force } } catch { }
      if ($attempt -ge ${helperLimit.write}) { Write-Log "파일을 쓰지 못했어 $Path : $message"; return $false }
      Start-Sleep -Milliseconds ${helperLimit.interval}
    }
  }
  return $false
}

# Reread job.json immediately before writing. Return the matching job, exit without writing on ID mismatch or return null if unreadable.
function Get-JobForWrite {
  $job = Read-Json $jobFile
  if ($null -eq $job) { Write-Log 'job.json 을 읽지 못했어'; return $null }
  if ([string]$job.jobId -cne $script:JobId) {
    Write-Log 'job.json 의 작업 번호가 달라졌어. 아무것도 쓰지 않고 끝내'
    exit 2
  }
  return $job
}

function Set-Stage([string]$Stage) {
  $job = Get-JobForWrite
  if ($null -ne $job) {
    $job | Add-Member -NotePropertyName stage -NotePropertyValue $Stage -Force
    if ($null -eq $job.stamps) { $job | Add-Member -NotePropertyName stamps -NotePropertyValue ([pscustomobject]@{}) -Force }
    $job.stamps | Add-Member -NotePropertyName $Stage -NotePropertyValue (Get-Now) -Force
    if (Write-Json $jobFile $job) { Write-Log "단계 $Stage"; return $true }
  }
  Write-Log "단계 $Stage 을 job.json 에 쓰지 못했어"
  return $false
}
# On resume, update job.helperPid only if the job ID still matches.
function Set-HelperPid {
  $job = Get-JobForWrite
  if ($null -eq $job) { Write-Log 'job.helperPid 를 쓰지 못했어'; return }
  if ([int]$job.helperPid -eq $PID) { return }
  $job | Add-Member -NotePropertyName helperPid -NotePropertyValue $PID -Force
  if (Write-Json $jobFile $job) { Write-Log "job.helperPid 를 내 pid($PID)로 다시 씀" } else { Write-Log 'job.helperPid 를 쓰지 못했어' }
}
# Record before and after each move in move-log.json separately from job.stage.
function Add-MoveMark([string]$Name) {
  $job = Get-JobForWrite
  if ($null -ne $job) {
    $path = Join-Path $WorkDir 'move-log.json'
    $log = Read-Json $path
    if ($null -eq $log -or [string]$log.jobId -cne [string]$job.jobId -or $null -eq $log.steps) {
      $log = [pscustomobject]@{ jobId = [string]$job.jobId; steps = ([pscustomobject]@{}); last = '' }
    }
    $log.steps | Add-Member -NotePropertyName $Name -NotePropertyValue (Get-Now) -Force
    $log | Add-Member -NotePropertyName last -NotePropertyValue $Name -Force
    if (Write-Json $path $log) { Write-Log "이동 기록 $Name"; return $true }
  }
  Write-Log "이동 기록 $Name 을 쓰지 못했어"
  return $false
}
function Test-MoveMark([string]$Name) {
  try {
    $log = Read-Json (Join-Path $WorkDir 'move-log.json')
    if ($null -eq $log -or [string]$log.jobId -cne $script:JobId -or $null -eq $log.steps) { return $false }
    $entry = $log.steps.PSObject.Properties[$Name]
    return [bool]($null -ne $entry -and $entry.Value)
  } catch { return $false }
}
function Test-ResultDone {
  $done = Read-Json (Join-Path $WorkDir 'result.json')
  return [bool]($null -ne $done -and [string]$done.jobId -ceq $script:JobId)
}

# Never let rollback record failures block moves or launch. Restoring the old app takes priority.
# Log failures and write rollback-note.txt in the job directory. Resume from actual paths, independent of records.
function Add-RollbackNote([string]$Text) {
  Write-Log "되돌림 기록 실패(계속 진행): $Text"
  try { Add-Content -LiteralPath (Join-Path $WorkDir 'rollback-note.txt') -Value ("{0} job={1} {2}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $script:JobId, $Text) -Encoding UTF8 } catch { }
}
function Add-RbMark([string]$Name) {
  if (-not (Add-MoveMark $Name)) { Add-RollbackNote "이동 기록 $Name 을 쓰지 못했어" }
}

# Reason object { code, args?, inner? }. All argument values are strings.
function New-Why([string]$Code, [hashtable]$Params = $null) {
  $why = [ordered]@{ code = $Code }
  if ($null -ne $Params -and $Params.Count -gt 0) { $why['args'] = $Params }
  return $why
}

# For result.json, callers supply the previous path only if the previous version exists.
function Write-Result([string]$Outcome, [string]$Reason, [string]$Previous, $Why) {
  $job = Get-JobForWrite
  if ($null -eq $job) { return $false }
  $result = [ordered]@{ jobId = [string]$job.jobId; outcome = $Outcome; fromBuild = $job.fromBuild; toBuild = $job.toBuild; at = (Get-Now) }
  if ($Reason) { $result['reason'] = $Reason }
  if ($job.logPath) { $result['logPath'] = [string]$job.logPath }
  if ($Previous) { $result['previousPath'] = $Previous }
  if ($null -ne $Why) { $result['why'] = $Why }
  return (Write-Json (Join-Path $WorkDir 'result.json') $result)
}

# ---- Directory and process utilities never throw.
function New-Folder([string]$Path) {
  try { [void][System.IO.Directory]::CreateDirectory($Path); return $true }
  catch { Write-Log "폴더를 만들지 못했어 $Path : $($_.Exception.Message)"; return $false }
}
function Remove-Folder([string]$Path) {
  try { if (Test-Exists $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }; return $true }
  catch { Write-Log "폴더를 지우지 못했어 $Path : $($_.Exception.Message)"; return $false }
}
# Use atomic same-volume Directory.Move since Move-Item can partially move locked trees. Skip existing targets. Try up to five times one second apart for antivirus or indexing locks.
function Move-Folder([string]$From, [string]$To) {
  if (Test-Exists $To) { Write-Log "대상이 이미 있어 옮기지 않아: $To"; return $false }
  for ($attempt = 1; $attempt -le ${helperLimit.move}; $attempt++) {
    if (-not (Test-Exists $From)) { Write-Log "옮길 원본이 없어: $From"; return $false }
    # Chrome extension hosts may lock the installed executable and block directory renames. Stop them just before moving.
    Stop-BridgeHosts
    try {
      [System.IO.Directory]::Move($From, $To)
      return $true
    } catch {
      Write-Log "폴더 이동 실패($attempt/${helperLimit.move}): $From -> $To $($_.Exception.Message)"
      if ($attempt -ge ${helperLimit.move}) { break }
      Start-Sleep -Seconds 1
      if (${ps.when('helperMoveStop', 'Test-Exists $From', 'Test-Exists $To')}) { return $false }
    }
  }
  return $false
}
# Read only a bare or double-quoted first argument after the executable. The host wrapper quotes both.
# As in bridge-host.ts windowsLeadingArgs, reject non-wrapper forms like text touching a closing quote. Return empty text for non-hosts.
function Get-FirstArg([string]$Line) {
  $rest = $Line.TrimStart()
  for ($i = 0; $i -lt 2; $i++) {
    if ($rest.StartsWith('"')) {
      $end = $rest.IndexOf('"', 1); if ($end -lt 0) { return '' }
      $token = $rest.Substring(1, $end - 1); $rest = $rest.Substring($end + 1)
      if ($rest -and -not [char]::IsWhiteSpace($rest[0])) { return '' }
    } else {
      $end = $rest.IndexOfAny([char[]]@([char]32, [char]9)); if ($end -lt 0) { $token = $rest; $rest = '' } else { $token = $rest.Substring(0, $end); $rest = $rest.Substring($end) }
      if ($token.Contains('"')) { return '' }
    }
    if ($i -eq 1) { return $token }
    $rest = $rest.TrimStart()
    if (-not $rest) { return '' }
  }
  return ''
}
# Map candidate installed PIDs to Chrome extension hosts only when argument one is the absolute path to this install's ${BRIDGE_HOST_SCRIPT}.
# Reject other paths and later matches such as CLI arguments. Query only candidates, skip unreadable rows and return an empty map on failure so we wait as for apps.
function Get-BridgeHostIds([int[]]$Ids) {
  $hosts = @{}
  if (-not $Ids -or $Ids.Count -eq 0) { return $hosts }
  $rows = @()
  try { $rows = @(Get-CimInstance Win32_Process -Filter (($Ids | ForEach-Object { "ProcessId = $_" }) -join ' OR ') -ErrorAction Stop) } catch { return $hosts }
  foreach ($row in $rows) {
    try {
      $cmd = [string]$row.CommandLine
      if ($cmd -and (Get-FirstArg $cmd) -ieq $script:BridgeHostScript) { $hosts[[int]$row.ProcessId] = $true }
    } catch { }
  }
  return $hosts
}
# Just before moving directories, stop only extension hosts with verified installed executable paths and wait briefly for exit.
# If the extension restarts a host, the wrapper uses the executable at the install path.
function Stop-BridgeHosts {
  $procs = @{}
  try {
    foreach ($proc in @(Get-Process -ErrorAction Stop)) {
      if ($null -ne $script:ExeNames -and -not $script:ExeNames.Contains(([string]$proc.ProcessName).ToLowerInvariant())) { continue }
      $path = $null
      try { $path = [LairUpdatePath]::Real($proc.Path) } catch { }
      if ($path -and $path.StartsWith($script:InstallPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { $procs[[int]$proc.Id] = $proc }
    }
  } catch { return }
  $hosts = Get-BridgeHostIds ([int[]]@($procs.Keys))
  foreach ($id in @($hosts.Keys)) {
    $proc = $procs[$id]
    try { Stop-Process -Id $id -Force -ErrorAction Stop; Write-Log "브라우저 확장 연결 호스트(pid $id)를 껐어" } catch { continue }
    try { [void]$proc.WaitForExit(3000) } catch { }
  }
}
function Get-LiveProcess([int]$ProcessId) {
  try { return (Get-Process -Id $ProcessId -ErrorAction Stop) } catch { return $null }
}
# Match readable executable paths under the install directory across all sessions since sessions can share an install.
# For unreadable paths, match executable names. Skip other sessions only for installs under this user profile. Shared installs must block on other accounts too.
function Test-InstallProcess($Proc) {
  $path = $null
  try {
    $start = $Proc.StartTime.ToUniversalTime().Ticks
    $path = [LairUpdatePath]::Real($Proc.Path)
    if ($Proc.HasExited -or $Proc.StartTime.ToUniversalTime().Ticks -ne $start) { return $false }
  } catch { }
  if ($path) { return $path.StartsWith($script:InstallPrefix, [System.StringComparison]::OrdinalIgnoreCase) }
  if ($script:InstallProfileOnly -and $null -ne $script:MySession) {
    $session = $null
    try { $session = $Proc.SessionId } catch { }
    if ($null -ne $session -and [int]$session -ne [int]$script:MySession) { return $false }
  }
  return [bool]($Proc.ProcessName -ieq $script:FromExeName -or $Proc.ProcessName -ieq $script:ToExeName)
}
# Return $true for installed processes. Assume busy if enumeration fails to avoid premature swaps.
# If the executable name set exists, skip unmatched processes before reading .Path. Otherwise check all.
# -OwnSession limits prelaunch checks to this session so other accounts using a shared install do not prevent relaunch.
function Test-AppRunning([switch]$OwnSession) {
  try {
    $found = @()
    foreach ($proc in @(Get-Process -ErrorAction Stop)) {
      if ($null -ne $script:ExeNames -and -not $script:ExeNames.Contains(([string]$proc.ProcessName).ToLowerInvariant())) { continue }
      if ($OwnSession -and $null -ne $script:MySession) {
        $session = $null
        try { $session = $proc.SessionId } catch { }
        if ($null -ne $session -and [int]$session -ne [int]$script:MySession) { continue }
      }
      if (Test-InstallProcess $proc) { $found += [int]$proc.Id }
    }
    if ($found.Count -eq 0) { return $false }
    # Extension hosts are not app instances. Batch command-line reads only for detected install PIDs.
    $hosts = Get-BridgeHostIds ([int[]]$found)
    foreach ($id in $found) { if (-not $hosts.ContainsKey($id)) { return $true } }
    return $false
  } catch { Write-Log '프로세스 목록을 얻지 못해 남아 있는 것으로 봐'; return $true }
}

# Quote each argument per CommandLineToArgvW. Passing an array directly splits arguments containing spaces.
function ConvertTo-CommandLineArg([string]$Value) {
  if ($Value.Length -gt 0 -and $Value.IndexOfAny([char[]]@([char]32, [char]9, [char]34)) -lt 0) { return $Value }
  $builder = New-Object System.Text.StringBuilder
  [void]$builder.Append([char]34)
  $slashes = 0
  foreach ($ch in $Value.ToCharArray()) {
    if ($ch -eq [char]92) { $slashes++; continue }
    if ($ch -eq [char]34) { [void]$builder.Append([char]92, $slashes * 2 + 1); [void]$builder.Append([char]34) }
    else {
      if ($slashes -gt 0) { [void]$builder.Append([char]92, $slashes) }
      [void]$builder.Append($ch)
    }
    $slashes = 0
  }
  if ($slashes -gt 0) { [void]$builder.Append([char]92, $slashes * 2) }
  [void]$builder.Append([char]34)
  return $builder.ToString()
}
# Prefer the new executable name if present at the install path, otherwise the old one. Check disk even before swapping, after rollback or on resume.
function Get-InstalledExe {
  if (Test-FileExists (Join-Path $Install $ToExe)) { return $ToExe }
  return $FromExe
}
# Return launch success as a boolean. Skip running apps to avoid duplicates on resume.
function Start-App {
  if (Test-AppRunning -OwnSession) { Write-Log '앱이 이미 떠 있어 켜지 않아'; return $true }
  try {
    $file = Join-Path $Install (Get-InstalledExe)
    if ((Get-TrustedPublisher $file) -cne [string]$job.windowsPublisher) { throw 'AUTHENTICODE_PUBLISHER_MISMATCH' }
    $realExe = [LairUpdatePath]::Real($file)
    if ($realExe -ine [System.IO.Path]::GetFullPath($file)) { throw 'EXECUTABLE_PATH_CHANGED' }
    Write-Log "Start-Process $file"
    if ($LaunchArgs.Count -gt 0) { Start-Process -FilePath $file -ArgumentList ($LaunchArgs -join ' ') -WorkingDirectory $Install | Out-Null }
    else { Start-Process -FilePath $file -WorkingDirectory $Install | Out-Null }
    return $true
  } catch { Write-Log "켜기 실패: $($_.Exception.Message)"; return $false }
}

# Accept health only from a live process matching the job, build, executable and exact start time.
function Test-Health {
  try {
    $mark = Read-Json $HealthFile
    if (${ps.when('helperHealth', '$null -ne $mark', '[string]$mark.jobId -ceq $script:JobId', '[string]$mark.build -ceq [string]$job.toBuild', '$null -ne $mark.start')}) { return $false }
    $proc = Get-Process -Id ([int]$mark.pid) -ErrorAction Stop
    $start = [DateTimeOffset]::new($proc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
    if ([Math]::Abs($start - [double]$mark.start) -gt ${helperLimit.startTolerance}) { return $false }
    if ([LairUpdatePath]::Real($proc.Path) -ine [LairUpdatePath]::Real((Join-Path $Install $ToExe))) { return $false }
    return (-not $proc.HasExited)
  } catch { return $false }
}

# Update only this user's matching EXE install using the registered InstallLocation, including custom paths. Never create keys for ZIP installs.
function Update-InstalledVersion {
  $key = $null
  $hive = $null
  try {
    $hive = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
    $key = $hive.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Lair', $true)
    if ($null -eq $key) { return }
    if (-not (Get-OwnUninstallRoot $key)) { return }
    $package = Read-Json (Join-Path $Install 'resources\\app\\package.json')
    if ($null -eq $package -or [string]$package.version -notmatch '^[0-9]+\\.[0-9]+\\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$') { throw 'PACKAGE_VERSION_INVALID' }
    $key.SetValue('DisplayVersion', [string]$package.version, [Microsoft.Win32.RegistryValueKind]::String)
  } catch { Write-Log "제거 등록 버전을 갱신하지 못했어: $($_.Exception.Message)" }
  finally { if ($null -ne $key) { $key.Dispose() }; if ($null -ne $hive) { $hive.Dispose() } }
}

# ---- Finalization functions below all exit.
# Take outcome, message, launch flag and reason. Commit stage, write result with previous path if present, then launch if requested.
function Complete-Job([string]$Outcome, [string]$Reason, [bool]$Launch, $Why) {
  if (${ps.when('helperVersion', "$Outcome -eq 'updated'", "$Outcome -eq 'rolled-back'")}) { Update-InstalledVersion }
  $previous = ''
  if (Test-Exists $PrevPath) { $previous = $PrevPath }
  # Always commit a terminal job.json stage. Use failed for unknown because JobStage lacks unknown.
  ${ps.choose('helperFinish', ["$Outcome -eq 'updated'", "$Outcome -eq 'rolled-back'", "$Outcome -eq 'held'"],
    ["$final = 'failed'", "$final = 'healthy'", "$final = 'rolled-back'", "$final = 'held'"])}
  $current = Read-Json $jobFile
  if (${ps.when('helperWriteStage', '$null -ne $current', '[string]$current.stage -ceq $final')}) {
    if (-not (Set-Stage $final)) { if ($Outcome -eq 'rolled-back') { Add-RollbackNote '단계 rolled-back 을 job.json 에 쓰지 못했어' } }
  }
  if (-not (Write-Result $Outcome $Reason $previous $Why)) {
    Write-Log 'result.json 을 쓰지 못했어'
    if ($Outcome -eq 'rolled-back') { Add-RollbackNote 'result.json 을 쓰지 못했어' }
  }
  Write-Log "끝 결과=$Outcome 이유=$Reason"
  if ($Launch) {
    # Test only. Interrupt after committing the result but before launch.
    if ($env:LAIR_UPDATE_HELPER_DIE_AT -eq 'after-result') { Write-Log '시험 전용: 결과 쓴 뒤 켜기 전에 끊김'; exit 137 }
    # Record old-launch:done separately from the result and launch:done so interrupted old app launches can resume.
    if (Start-App) { [void](Add-MoveMark 'old-launch:done') } else { Write-Log '켜기에 실패했어' }
  }
  exit 0
}
# Cannot proceed. Set stage failed and outcome unknown.
function Stop-Stuck([string]$Reason, $Why) { Complete-Job 'unknown' $Reason $false $Why }
# Wrap the rollback reason in stuck during rollback.
function Stop-StuckRb([string]$Reason, $Why) {
  if ($null -ne $script:RbWhy) { $Why['inner'] = $script:RbWhy }
  Complete-Job 'unknown' $Reason $false $Why
}
# Before swapping or after undoing a swap, record held before launching the old app.
function Stop-Held([string]$Reason, $Why) {
  [void](Set-Stage 'held')
  Complete-Job 'held' $Reason $true $Why
}

function Get-PropertyPath($Object, [string]$Key) {
  foreach ($part in $Key.Split('.')) { if ($null -eq $Object) { return $null }; $Object = $Object.$part }
  return $Object
}
function Test-Number($Value) { return [bool]($Value -is [int] -or $Value -is [long] -or $Value -is [double] -or $Value -is [decimal]) }

# For non-DB files, archive and restore the backup only if the current version exceeds the old one. Safe to repeat.
# If the current file is missing but newer and the backup exist, finish the interrupted copy from backup.
function Restore-DataFiles {
  $copies = Join-Path (Join-Path $WorkDir 'data-copies') $script:JobId
  $manifest = Read-Json (Join-Path $copies 'manifest.json')
  if ($null -eq $manifest -or -not $DataDir) { Write-Log 'DB 밖 파일 사본 없음'; return }
  $items = @()
  if ($null -ne $manifest.items) { $items = @($manifest.items) }
  foreach ($item in $items) {
    $rel = [string]$item.path
    if (-not $rel) { continue }
    $key = [string]$item.versionKey
    $now = Join-Path $DataDir $rel
    $saved = Join-Path (Join-Path $copies 'files') $rel
    $keep = Join-Path (Join-Path $copies 'newer') $rel
    try {
      if (${ps.when('helperSaved', '$key', 'Test-FileExists $saved')}) { Write-Log "DB 밖 파일 그대로 둠: $rel"; continue }
      ${ps.choose('helperCopy', ['Test-FileExists $now', 'Test-FileExists $keep'], [
        '',
        /* i18n-keep: Helper recovery log. */ `
          [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $now))
          Copy-Item -LiteralPath $saved -Destination $now -Force
          Write-Log "DB 밖 파일 사본을 제자리로 복사(이어 하기): $rel"
          continue`,
        /* i18n-keep: Helper recovery log. */ 'Write-Log "DB 밖 파일 그대로 둠: $rel"; continue',
      ])}
      $nowVersion = Get-PropertyPath (Read-Json $now) $key
      $savedVersion = Get-PropertyPath (Read-Json $saved) $key
      if (${ps.when('helperNewer', 'Test-Number $nowVersion', 'Test-Number $savedVersion', '$nowVersion -gt $savedVersion')}) {
        [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $keep))
        Move-Item -LiteralPath $now -Destination $keep -Force
        Copy-Item -LiteralPath $saved -Destination $now -Force
        Write-Log "DB 밖 파일 되돌림: $rel (새 쪽은 $copies\\newer 에 보관)"
      } else { Write-Log "DB 밖 파일 버전 번호가 올라가지 않아 그대로 둠: $rel" }
    } catch { Write-Log "DB 밖 파일 되돌리기 실패: $rel $($_.Exception.Message)" }
  }
}

${winRegistrationsScript}

# Finalize non-DB files, external registrations, stage and result before launching the old app. Nest the supplied reason in failedKept.
function Complete-Rollback([string]$Reason, $RbWhy) {
  $script:RbWhy = $RbWhy
  Restore-DataFiles
  # Restore external registrations before launching the old app. Skip absent records. Safe to repeat.
  Restore-Registrations
  if (-not (Set-Stage 'rolled-back')) { Add-RollbackNote '단계 rolled-back 을 job.json 에 쓰지 못했어' }
  $why = New-Why '${w('failedKept')}' @{ a = [string]$FailedPath }
  if ($null -ne $RbWhy) { $why['inner'] = $RbWhy }
  Complete-Job 'rolled-back' ($Reason + " (실패한 새 버전은 $FailedPath 에 있어)") $true $why
}

# ---- Rollback moves the installed new version aside as failed and restores the previous one. Check actual paths at each step for safe retries.
# Arguments are message, exit wait in seconds (normally 30), whether the new app reported failure, and rollback reason.
function Invoke-Rollback([string]$Reason, [int]$Wait, [bool]$Announced, $RbWhy) {
  $script:RbWhy = $RbWhy
  Write-Log "되돌림 시작: $Reason"
  if (-not (Test-MoveMark 'back:begin')) { Add-RbMark 'back:begin' }
  for ($i = 0; $i -lt $Wait; $i++) { if (-not (Test-AppRunning)) { break }; Start-Sleep -Seconds 1 }
  if (Test-AppRunning) {
    Write-Log '새 앱 프로세스가 끝나지 않아 되돌리지 않아'
    if ($Announced) { Stop-StuckRb "새 버전이 실패를 알렸지만 끝나지 않았어($Reason)" (New-Why '${w('failedNotEnded')}') }
    Stop-StuckRb "새 앱 프로세스가 끝나지 않아 되돌리지 못했어($Reason)" (New-Why '${w('notEnded')}')
  }
  # If restoring the previous version failed and reinstalling the new one was interrupted, preserve the intended outcome. Do not report a completed rollback.
  if (${ps.when('helperStranded', "Test-MoveMark 'back:new-restored'", "Test-MoveMark 'back:prev-moved'")}) {
    Write-Log '새 버전을 다시 놓은 기록이 있어 되돌림을 마치지 못한 결과로 끝내'
    # If the install path is empty and the new version is in the failed directory, finish reinstalling it. Continue even on failure.
    if (${ps.when('helperPutBack', 'Test-Exists $Install', 'Test-Exists $FailedPath')}) { [void](Move-Folder $FailedPath $Install) }
    if (-not (Test-Exists $PrevPath)) { Stop-Stuck "이전 버전을 찾지 못해 되돌리지 못했어(이전 버전 자리 $PrevPath)" (New-Why '${w('prevMissing')}' @{ a = [string]$PrevPath }) }
    Stop-StuckRb "이전 버전을 제자리로 옮기지 못했어($Reason)" (New-Why '${w('prevMoveFail')}')
  }
  # (1) Move the new version to the failed path unless already there.
  if (${ps.when('helperClear', "Test-MoveMark 'back:failed-moved'", 'Test-Exists $FailedPath', 'Test-Exists $Install')}) {
    if (-not (New-Folder (Split-Path -Parent $FailedPath))) { Stop-StuckRb "실패한 새 버전 보관 폴더를 만들지 못했어($Reason)" (New-Why '${w('failedFolder')}') }
    Add-RbMark 'back:failed-moving'
    if (-not (Move-Folder $Install $FailedPath)) { Stop-StuckRb "새 앱을 치우지 못해 되돌리지 못했어($Reason)" (New-Why '${w('clearNew')}') }
  }
  Write-Log "새 앱을 $FailedPath 로 옮김"
  Add-RbMark 'back:failed-moved'
  # (2) Restore the previous version. On failure record back:new-restored just before reinstalling the new one.
  if (${ps.when('helperRestore', "Test-MoveMark 'back:prev-moved'", 'Test-Exists $Install')}) {
    if (-not (Test-Exists $PrevPath)) {
      Add-RbMark 'back:new-restored'
      if (Test-Exists $FailedPath) { [void](Move-Folder $FailedPath $Install) }
      Stop-Stuck "이전 버전을 찾지 못해 되돌리지 못했어(이전 버전 자리 $PrevPath)" (New-Why '${w('prevMissing')}' @{ a = [string]$PrevPath })
    }
    Add-RbMark 'back:prev-moving'
    if (-not (Move-Folder $PrevPath $Install)) {
      Write-Log '이전 버전을 제자리로 못 옮겨 새 앱을 다시 놓아'
      if (Test-Exists $FailedPath) { Add-RbMark 'back:new-restored'; [void](Move-Folder $FailedPath $Install) }
      Stop-StuckRb "이전 버전을 제자리로 옮기지 못했어($Reason)" (New-Why '${w('prevMoveFail')}')
    }
  }
  Write-Log "이전 버전을 $Install 로 되돌림"
  Add-RbMark 'back:prev-moved'
  Complete-Rollback $Reason $RbWhy
}

# Read only reason from the failure marker, never raw JSON. Return empty text for unreadable or non-string values.
function Get-FailReason {
  try {
    $mark = Read-Json $FailFile
    if ($null -ne $mark -and $mark.reason -is [string]) {
      $text = ($mark.reason -replace '\\s+', ' ')
      if ($text.Length -gt ${helperLimit.reason}) { $text = $text.Substring(0, ${helperLimit.reason}) -replace '[\\uD800-\\uDBFF]$', '' }
      return $text
    }
  } catch { }
  return ''
}
# Roll back with the prefix followed by a colon and the failure marker reason. Use only the prefix if unreadable.
# Arguments are prefix, code without detail, code with detail (a holds the text), and wait seconds.
function Invoke-RollbackFailed([string]$Lead, [string]$PlainCode, [string]$DetailCode, [int]$Wait) {
  $text = Get-FailReason
  if ($text) { Invoke-Rollback ($Lead + ': ' + $text) $Wait $true (New-Why $DetailCode @{ a = [string]$text }) }
  Invoke-Rollback $Lead $Wait $true (New-Why $PlainCode)
}

function Remove-OwnLock {
  try {
    $lockPath = Join-Path $WorkDir 'lock'
    $lock = Read-Json $lockPath
    if ($null -ne $lock -and [int]$lock.pid -eq $PID) { Remove-Item -LiteralPath $lockPath -Force }
  } catch { }
}
function Get-LockOwner {
  try { $lock = Read-Json (Join-Path $WorkDir 'lock'); if ($null -eq $lock) { return 0 }; return [int]$lock.pid } catch { return 0 }
}
# Hold helper.claim exclusively until exit. The OS releases the handle even on forced exit,
# avoiding delete/create races. If another helper holds it, exit 3 without writing anything.
# App probes may briefly cause sharing violations. Retry every 200ms for up to 10s, then assume another helper holds it.
# On other open errors return without a claim ($script:ClaimOk remains false). The caller must move nothing.
function Open-HelperClaim {
  $path = Join-Path $WorkDir 'helper.claim'
  for ($attempt = 0; $attempt -lt ${helperLimit.claim * 1000 / helperLimit.interval}; $attempt++) {
    try {
      $script:Claim = [System.IO.File]::Open($path, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $script:ClaimOk = $true
      return
    } catch {
      $ex = $_.Exception
      if ($null -ne $ex.InnerException) { $ex = $ex.InnerException }
      if ($ex -is [System.IO.IOException] -and ($ex.HResult -band 0xFFFF) -eq 32) {
        if ($attempt -lt ${helperLimit.claim * 1000 / helperLimit.interval - 1}) { Start-Sleep -Milliseconds ${helperLimit.interval}; continue }
        Write-Log '다른 도우미가 이 작업 폴더를 쥐고 있어 아무것도 쓰지 않고 끝내'
        exit 3
      }
      Write-Log "도우미 표지 파일을 열지 못했어(교체하지 않음): $($ex.Message)"
      return
    }
  }
}
# After claiming, keep our lock or write our PID for a missing or dead owner. Exclusive ownership prevents conflicting writes.
# If another live owner is an installed app shutting down, wait for exit and retry takeover.
# Treat a process outside the install as PID reuse. Overwrite with our PID only while holding the claim.
function Initialize-Lock {
  $waited = $false
  for ($round = 0; $round -lt ${helperLimit.lockRounds}; $round++) {
    $owner = Get-LockOwner
    if ($owner -eq $PID) { return }
    $alive = $null
    if ($owner -gt 0) { $alive = Get-LiveProcess $owner }
    if ($null -eq $alive) {
      # Continue even if writing fails, as with the claim above.
      if (Write-Json (Join-Path $WorkDir 'lock') ([ordered]@{ pid = $PID; startedAt = (Get-Now) })) { Write-Log "잠금 파일을 내 pid($PID)로 다시 씀" } else { Write-Log '잠금 파일을 쓰지 못했어(계속)' }
      return
    }
    if (-not (Test-InstallProcess $alive)) {
      if ($script:ClaimOk) {
        Write-Log "잠금 주인(pid $owner)이 이 설치본 앱이 아니라 다시 쓰인 pid 로 보고 내 pid 로 다시 써"
        if (Write-Json (Join-Path $WorkDir 'lock') ([ordered]@{ pid = $PID; startedAt = (Get-Now) })) { Write-Log "잠금 파일을 내 pid($PID)로 다시 씀" } else { Write-Log '잠금 파일을 쓰지 못했어(계속)' }
      } else {
        Write-Log "표지 없이 살아 있는 잠금 주인(pid $owner)은 덮지 않아"
      }
      return
    }
    if (-not $waited) {
      $waited = $true
      Write-Log "잠금 주인(pid $owner)이 설치 폴더 안 앱이라 끝나기를 기다려"
      $clock = [System.Diagnostics.Stopwatch]::StartNew()
      while (${ps.when('helperWaitOwner', '$clock.Elapsed.TotalSeconds -lt $WaitExit', '$null -ne (Get-LiveProcess $owner)')}) { Start-Sleep -Seconds 1 }
    }
  }
  Write-Log "잠금 주인(pid $owner)이 아직 살아 있지만 잠금은 그대로 두고 계속해"
}

try {
  # Switch to the work directory since Windows refuses to move the helper's current directory.
  try { [System.Environment]::CurrentDirectory = $WorkDir } catch { Write-Log "현재 폴더를 작업 폴더로 옮기지 못했어: $($_.Exception.Message)" }
  # Acquire the exclusive helper claim first. Handle failure after logging initial state and before lock takeover.
  Open-HelperClaim
  # Read the job and briefly wait for the launcher to write our PID to job.helperPid to avoid racing writes. If absent, write it ourselves below.
  $first = Read-Json $jobFile
  if ($null -ne $first -and $first.logPath) { $script:Log = [string]$first.logPath }
  # Signal app launch via the environment since mismatched parameters between old apps and new scripts can break PowerShell argument binding.
  $Managed = ($env:LAIR_UPDATE_HELPER_MANAGED -eq '1')
  if ($Managed) { Remove-Item Env:LAIR_UPDATE_HELPER_MANAGED -ErrorAction SilentlyContinue }
  # Wait up to 40s for app launches to outlast the 20s launcher timeout.
  $Tries = ${helperLimit.handover}
  if ($Managed) { $Tries = ${helperLimit.managed} }
  $HandedOver = $false
  for ($i = 0; $i -lt $Tries; $i++) {
    $probe = Read-Json $jobFile
    if ($null -ne $probe -and [int]$probe.helperPid -eq $PID) { $HandedOver = $true; break }
    Start-Sleep -Milliseconds ${helperLimit.interval}
  }
  if (${ps.when('helperHandoff', '$Managed', '$HandedOver')}) {
    Write-Log '앱이 도우미 pid 를 넘겨받았다고 적지 않아 아무것도 쓰지 않고 끝내'
    exit 4
  }
  $job = Read-Json $jobFile
  if ($null -eq $job) { Write-Log 'job.json 을 읽지 못해 아무것도 하지 않고 끝내'; exit 1 }
  $script:JobId = [string]$job.jobId
  if (${ps.when('helperMismatch', '$ArgJobId', '$script:JobId -ceq $ArgJobId')}) {
    Write-Log "인자의 작업 번호($ArgJobId)와 job.json 의 작업 번호($($script:JobId))가 달라 아무것도 쓰지 않고 끝내"
    exit 2
  }
  $Stage0 = [string]$job.stage
  $Install = [string]$job.installPath
  $Staged = [string]$job.stagedApp
  $Staging = [string]$job.stagingDir
  $PrevPath = [string]$job.previousPath
  $FailedPath = [string]$job.failedPath
  $Zip = [string]$job.zipPath
  $ManifestSha = [string]$job.manifestSha256
  $DataDir = [string]$job.dataDir
  # Use legacy executable for both from and to, falling back to the install directory name plus .exe.
  $FromExe = [string]$job.fromExecutable
  if (-not $FromExe) { $FromExe = [string]$job.executable }
  $ToExe = [string]$job.toExecutable
  if (-not $ToExe) { $ToExe = [string]$job.executable }
  if (${ps.when('helperMissing', '$script:JobId', '$Install', '$Staged', '$PrevPath', '$FailedPath')}) {
    Write-Log 'job.json 에서 필요한 값을 읽지 못해 아무것도 하지 않고 끝내'
    exit 1
  }
  $DefaultExe = (Split-Path -Leaf $Install.TrimEnd('\\')) + '.exe'
  if (-not $FromExe) { $FromExe = $DefaultExe }
  if (-not $ToExe) { $ToExe = $DefaultExe }
  $script:FromExeName = [System.IO.Path]::GetFileNameWithoutExtension($FromExe)
  $script:ToExeName = [System.IO.Path]::GetFileNameWithoutExtension($ToExe)
  $InstallPrefix = $Install.TrimEnd('\\') + '\\'
  # Absolute path of the installed extension host script passed first by the wrapper.
  $script:BridgeHostScript = [System.IO.Path]::Combine($Install, ${BRIDGE_HOST_PATH.map(part => `'${part}'`).join(', ')})
  # As in otherWindowsLairRunning, ignore unreadable paths in other sessions only for profile installs inaccessible to other Windows users.
  # Compare both real paths after resolving junctions as the app does. Block if uncertain.
  $script:InstallProfileOnly = $false
  try {
    $profileDir = [LairUpdatePath]::RealDir([System.Environment]::GetFolderPath('UserProfile')).TrimEnd('\\') + '\\'
    $realInstall = [LairUpdatePath]::RealDir($Install).TrimEnd('\\') + '\\'
    $script:InstallProfileOnly = ($profileDir.Length -gt 1) -and $realInstall.StartsWith($profileDir, [System.StringComparison]::OrdinalIgnoreCase)
  } catch { }
  # Cache lowercase .exe names under install and staging once. On failure keep $null and check all processes.
  $script:ExeNames = $null
  try {
    $names = New-Object 'System.Collections.Generic.HashSet[string]'
    [void]$names.Add($script:FromExeName.ToLowerInvariant())
    [void]$names.Add($script:ToExeName.ToLowerInvariant())
    foreach ($folder in @($Install, $Staged)) {
      if (-not (Test-Exists $folder)) { continue }
      $listErrors = $null
      $files = @(Get-ChildItem -LiteralPath $folder -Filter *.exe -Recurse -File -ErrorAction SilentlyContinue -ErrorVariable listErrors)
      # Discard potentially incomplete sets if any subdirectory was unreadable. Check all processes.
      if ($null -ne $listErrors -and @($listErrors).Count -gt 0) { throw "실행 파일 목록 일부를 읽지 못했어($(@($listErrors).Count)건)" }
      foreach ($file in $files) {
        [void]$names.Add([System.IO.Path]::GetFileNameWithoutExtension($file.Name).ToLowerInvariant())
      }
    }
    $script:ExeNames = $names
  } catch { Write-Log "실행 파일 이름 집합을 만들지 못해 모든 프로세스를 봐: $($_.Exception.Message)" }
  $LaunchArgs = @()
  if ($null -ne $job.launch -and $null -ne $job.launch.args) { $LaunchArgs = @($job.launch.args | ForEach-Object { ConvertTo-CommandLineArg ([string]$_) }) }
  $WaitExit = [int]$job.waitExitSeconds
  $HealthTimeout = [int]$job.healthTimeoutSeconds
  $Observe = [int]$job.observeSeconds
  $HealthFile = Join-Path $WorkDir ("health-{0}.json" -f $script:JobId)
  $FailFile = Join-Path $WorkDir ("fail-{0}.json" -f $script:JobId)
  $StartGrace = Get-EnvInt 'LAIR_UPDATE_HELPER_START_GRACE' ${helperLimit.grace}
  $FailExitWait = Get-EnvInt 'LAIR_UPDATE_HELPER_FAIL_EXIT_WAIT' ${helperLimit.failExit}
  $Stale = "$PrevPath.old"
  Write-Log "도우미 시작 job=$($script:JobId) 단계=$Stage0 install=$Install staged=$Staged from=$FromExe to=$ToExe"

  # ---- Resume by checking actual paths for signs of interruption.
  $resume = 'normal'
  $I = 0; $P = 0; $S = 0; $F = 0
  if (Test-Exists $Install) { $I = 1 }
  if (Test-Exists $PrevPath) { $P = 1 }
  if (Test-Exists $Staged) { $S = 1 }
  if (Test-Exists $FailedPath) { $F = 1 }
  Write-Log "시작 상태: 설치본=$I 이전판=$P 준비=$S 실패판=$F"

  # Without the exclusive claim, move nothing. On first run wait for the old app to exit, then hold and relaunch it.
  # Allow launch-only recovery of completed jobs. Defer resumes involving moves, rollback or new app launch until next startup.
  if (-not $script:ClaimOk) {
    if ($Stage0 -ceq '${stage.defer}') { $script:ClaimHold = $true }
    elseif (${ps.when('helperClaim', `@('${stage.terminal.join("', '")}') -contains $Stage0`, 'Test-ResultDone')}) { }
    else {
      Write-Log "도우미 표지 없이 이어 하기를 하지 않고 끝내(단계 $Stage0)"
      exit 1
    }
  }

  # Claim failure paths have already exited without writing the lock or helperPid.
  Initialize-Lock
  Set-HelperPid

  if ($Stage0 -ceq '${stage.done}') { $resume = 'done' }
  elseif (@('${stage.terminal.join("', '")}') -contains $Stage0) {
    if (Test-ResultDone) {
      Write-Log "이미 끝난 작업이야($Stage0)"
      # A committed result may precede an interrupted launch. Without a launch marker, launch only after checking for running processes.
      if (${ps.when('helperReopen', `$Stage0 -ceq '${stage.failed}'`, "Test-MoveMark 'old-launch:done'")}) {
        if (Start-App) { [void](Add-MoveMark 'old-launch:done') } else { Write-Log '켜기에 실패했어' }
      }
      exit 0
    }
    if ($Stage0 -ceq '${stage.rollback}') { Complete-Rollback '도우미가 끊겨 마무리만 이어 했어' (New-Why '${w('resumeTail')}') }
    if ($Stage0 -ceq '${stage.hold}') { Complete-Job 'held' '도우미가 끝나기 전에 끊겨 멈춘 것으로 마무리했어' $true (New-Why '${w('heldCut')}') }
    Complete-Job 'unknown' "도우미가 끊겨 마무리하지 못했어(단계 $Stage0)" $false (New-Why '${w('helperCut')}' @{ a = [string]$Stage0 })
  }

  if ($resume -eq 'normal') {
    ${ps.choose('helperProceed', [
      "Test-MoveMark 'back:begin'",
      '$false',
      '$I',
      ps.when('helperResume', '$S', "Test-MoveMark 'swap:new-moving'", '$false', `$Stage0 -ceq '${stage.swapped}'`, `$Stage0 -ceq '${stage.watch}'`),
    ], ["$nextMove = 'normal'", "$nextMove = 'back'", "$nextMove = 'exchange'", "$nextMove = 'restore'", "$nextMove = 'resume'"])}
    if ($nextMove -eq 'back') {
      # Rollback was interrupted.
      Write-Log '되돌림 도중 끊긴 기록이 있어 되돌림을 이어'
      Invoke-Rollback '이전 도우미가 되돌리다 끊겨 이어 했어' ${helperLimit.rollback} $false (New-Why '${w('prevHelperCut')}')
    } elseif ($nextMove -eq 'restore') {
      if (${ps.when('helperRecover', '$P -eq 1', "Test-MoveMark 'swap:old-moving'")}) {
        Write-Log '교체 도중 끊겨 설치본 자리가 비었어. 이전 버전을 제자리로 돌려'
        if (Move-Folder $PrevPath $Install) { Stop-Held '교체 도중 끊겨 이전 버전을 제자리로 돌렸어' (New-Why '${w('swapInterrupted')}') }
        Stop-Stuck "교체 도중 끊긴 뒤 이전 버전을 제자리로 돌리지 못했어(이전 버전 위치 $PrevPath)" (New-Why '${w('swapCutNoRestore')}' @{ a = [string]$PrevPath })
      }
      Stop-Stuck "설치본 자리가 비었고 이전 버전도 찾지 못했어(이전 버전 자리 $PrevPath, 준비 $Staged, 실패 버전 $FailedPath)" (New-Why '${w('emptyInstall')}' @{ a = [string]$PrevPath; b = [string]$Staged; c = [string]$FailedPath })
    } elseif ($nextMove -eq 'resume') {
      # The new version is already installed.
      if ($Stage0 -ceq '${stage.watch}') { $resume = 'health' } else { $resume = 'launch' }
      Write-Log "새 버전이 이미 설치본 자리에 있어 이어: $resume"
    }
  }

  if ($resume -eq 'normal') {
    # ---- (1) Wait for old app processes to exit.
    if (-not (Set-Stage 'waiting-exit')) { Stop-Held '단계를 기록하지 못해 아무것도 바꾸지 않았어' (New-Why '${w('stageNotWritten')}') }
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    while (Test-AppRunning) {
      if ($clock.Elapsed.TotalSeconds -ge $WaitExit) {
        Write-Log "옛 앱 프로세스가 $WaitExit 초 안에 끝나지 않았어"
        Stop-Held '앱 프로그램이 아직 남아 있어' (New-Why '${w('appStillRunning')}')
      }
      Start-Sleep -Seconds 1
    }
    Write-Log '옛 앱 프로세스 없음'
    if ($script:ClaimHold) { Stop-Held '작업 폴더 표지를 잡지 못해 아무것도 바꾸지 않았어' (New-Why '${w('helperClaim')}') }

    # ---- (2) Just before applying, recheck Windows trust and compare against the installed certificate fingerprint.
    try {
      if ([string]$job.windowsPublisher -cnotmatch '^[0-9A-F]{40}$') { throw 'AUTHENTICODE_CURRENT_PUBLISHER_REQUIRED' }
      if (${ps.when('helperPublisher', '(Get-TrustedPublisher (Join-Path $Install $FromExe)) -ceq [string]$job.windowsPublisher', '(Get-TrustedPublisher (Join-Path $Staged $ToExe)) -ceq [string]$job.windowsPublisher')}) { throw 'AUTHENTICODE_PUBLISHER_MISMATCH' }
    } catch { Stop-Held 'Windows 서명·게시자·타임스탬프를 확인하지 못했어' (New-Why '${w('signFail')}' @{ a = [string]$_.Exception.Message }) }
    $manifestFile = ''
    $candidates = @((Join-Path $Staged 'package-manifest.json'), (Join-Path (Split-Path -Parent $Staged) 'package-manifest.json'))
    # Omit this candidate for empty staging paths since Join-Path would throw.
    if ($Staging) { $candidates += (Join-Path $Staging 'package-manifest.json') }
    foreach ($candidate in $candidates) {
      if (Test-FileExists $candidate) { $manifestFile = $candidate; break }
    }
    if (-not $manifestFile) { Stop-Held 'package-manifest.json 을 찾지 못했어' (New-Why '${w('manifestMissing')}') }
    $actualSha = ''
    try { $actualSha = Get-Sha256Hex $manifestFile } catch { Write-Log "확인표 해시를 읽지 못했어: $($_.Exception.Message)" }
    if ($actualSha -cne $ManifestSha.ToLowerInvariant()) { Stop-Held '확인표가 검증 때와 달라(package-manifest.json 해시 불일치)' (New-Why '${w('manifestHash')}') }
    # ---- Recheck app files. Validate manifest keys, scan staging rejecting links, compare file sets and hash each file.
    $appKeys = $null
    try {
      $manifestObject = (Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8) | ConvertFrom-Json
      $shaObject = $manifestObject.package_sha256
      if ($shaObject -is [System.Management.Automation.PSCustomObject]) { $appKeys = @($shaObject.PSObject.Properties) }
    } catch { Write-Log "확인표 package_sha256 을 읽지 못했어: $($_.Exception.Message)" }
    if (${ps.when('helperFiles', '$null -ne $appKeys', '$appKeys.Count -ne 0')}) { Stop-Held '새 앱 폴더를 확인표와 대조하지 못했어' (New-Why '${w('appCheckUnreadable')}') }
    $expected = [System.Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($prop in $appKeys) {
      $key = [string]$prop.Name
      $value = $prop.Value
      $badKey = ${ps.when('helperKey', '$key.Length -eq 0', "$key.Contains(':')", "$key.StartsWith('/', [System.StringComparison]::Ordinal)", '$key.IndexOfAny([char[]]@([char]92, [char]13, [char]10, [char]0)) -ge 0', "$key -cmatch '[^\\x20-\\x7E]'")}
      if (-not $badKey) {
        foreach ($part in $key.Split('/')) { if (${ps.when('helperPart', "$part -ceq ''", "$part -ceq '.'", "$part -ceq '..'")}) { $badKey = $true } }
      }
      if (${ps.when('helperDigest', '$badKey', '$value -is [string]', "$value.ToLowerInvariant() -cmatch '^[0-9a-f]{64}$'")}) {
        Stop-Held '새 앱 폴더를 확인표와 대조하지 못했어' (New-Why '${w('appCheckUnreadable')}')
      }
      $expected[$key] = $value.ToLowerInvariant()
    }
    $stagedFull = ''
    $rootItem = $null
    try {
      $stagedFull = [System.IO.Path]::GetFullPath($Staged).TrimEnd('\\')
      $rootItem = Get-Item -LiteralPath $Staged -Force
    } catch { Write-Log "새 앱 폴더를 읽지 못했어: $($_.Exception.Message)" }
    if ($null -eq $rootItem -or -not $rootItem.PSIsContainer) { Stop-Held '새 앱 폴더를 확인표와 대조하지 못했어' (New-Why '${w('appCheckUnreadable')}') }
    if (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { Stop-Held '새 앱 폴더가 링크라 쓰지 않아' (New-Why '${w('appFileExtra')}' @{ a = [string]'.' }) }
    $appRoot = $stagedFull
    $presentFiles = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    # List immediate children per directory. Reject links before descending since Get-ChildItem -Recurse follows junctions and directory links.
    $pending = [System.Collections.Generic.Queue[string]]::new()
    $pending.Enqueue('')
    $scanFailed = $false
    while ($pending.Count -gt 0 -and -not $scanFailed) {
      $relDir = $pending.Dequeue()
      $dirPath = $stagedFull
      if ($relDir -ne '') { $dirPath = Join-Path $stagedFull ($relDir -replace '/', '\\') }
      $children = $null
      $dirErrors = $null
      try {
        $children = @(Get-ChildItem -LiteralPath (Get-LongPath $dirPath) -Force -ErrorAction SilentlyContinue -ErrorVariable dirErrors)
      } catch { Write-Log "새 앱 폴더를 훑지 못했어: $($_.Exception.Message)"; $scanFailed = $true; continue }
      # Fail closed on any read error since the list may be incomplete.
      if ($null -ne $dirErrors -and @($dirErrors).Count -gt 0) { $scanFailed = $true; continue }
      foreach ($item in $children) {
        $relName = [string]$item.Name
        if ($relDir -ne '') { $relName = $relDir + '/' + [string]$item.Name }
        $shownRel = $relName
        if ($shownRel.Length -gt ${helperLimit.display}) { $shownRel = $shownRel.Substring(0, ${helperLimit.display}) }
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { Stop-Held "새 앱 폴더에 링크가 있어($shownRel)" (New-Why '${w('appFileExtra')}' @{ a = [string]$shownRel }) }
        if ($item.PSIsContainer) {
          $pending.Enqueue($relName)
        } elseif ($relName -cne 'package-manifest.json') {
          [void]$presentFiles.Add($relName)
        }
      }
    }
    if ($scanFailed) { Stop-Held '새 앱 폴더를 확인표와 대조하지 못했어' (New-Why '${w('appCheckUnreadable')}') }
    foreach ($dirPath in @((Join-Path $stagedFull 'resources'), $appRoot)) {
      $dirItem = $null
      try { $dirItem = Get-Item -LiteralPath $dirPath -Force } catch { }
      if (${ps.when('helperFolder', '$null -ne $dirItem', '$dirItem.PSIsContainer', '($dirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0')}) {
        Stop-Held '새 앱 폴더를 확인표와 대조하지 못했어' (New-Why '${w('appCheckUnreadable')}')
      }
    }
    foreach ($name in @($presentFiles | Sort-Object)) {
      if (-not $expected.ContainsKey($name)) {
        $shown = [string]$name
        if ($shown.Length -gt ${helperLimit.display}) { $shown = $shown.Substring(0, ${helperLimit.display}) }
        Stop-Held "새 앱 파일이 확인표에 없어($shown)" (New-Why '${w('appFileExtra')}' @{ a = [string]$shown })
      }
    }
    foreach ($name in @($expected.Keys | Sort-Object)) {
      if (-not $presentFiles.Contains($name)) {
        $shown = [string]$name
        if ($shown.Length -gt ${helperLimit.display}) { $shown = $shown.Substring(0, ${helperLimit.display}) }
        Stop-Held "확인표에 있는 새 앱 파일이 없어($shown)" (New-Why '${w('appFileMissing')}' @{ a = [string]$shown })
      }
    }
    foreach ($name in @($expected.Keys | Sort-Object)) {
      $gotSha = $null
      try { $gotSha = Get-Sha256Hex (Join-Path $appRoot ($name -replace '/', '\\')) } catch { Write-Log "앱 파일 해시를 읽지 못했어 $name : $($_.Exception.Message)" }
      if (${ps.when('helperFileHash', '$null -ne $gotSha', '$gotSha -ceq $expected[$name]')}) {
        $shown = [string]$name
        if ($shown.Length -gt ${helperLimit.display}) { $shown = $shown.Substring(0, ${helperLimit.display}) }
        Stop-Held "새 앱 파일의 해시가 확인표와 달라($shown)" (New-Why '${w('appFileHash')}' @{ a = [string]$shown })
      }
    }
    Write-Log '재검증 통과'

    # ---- (3) Record before and after each swap move. If the first record fails, hold without moving.
    if (-not (New-Folder (Split-Path -Parent $PrevPath))) { Stop-Held '이전 버전 보관 폴더를 만들지 못했어' (New-Why '${w('prevFolderMake')}') }
    # Set aside any older backup and delete it only after the new backup is in place.
    if (Test-Exists $PrevPath) {
      if ((Split-Path -Leaf (Split-Path -Parent $PrevPath)) -cne '.lair-previous') { Stop-Held "이전 버전 자리가 예상한 곳이 아니야($PrevPath)" (New-Why '${w('prevUnexpected')}' @{ a = [string]$PrevPath }) }
      if (Test-Exists $Stale) { [void](Remove-Folder $Stale) }
      if (-not (Add-MoveMark 'swap:stale-moving')) { Stop-Held '이동 기록을 쓰지 못해 아무것도 옮기지 않았어' (New-Why '${w('moveLogNothing')}') }
      if (-not (Move-Folder $PrevPath $Stale)) { Stop-Held '옛 이전 버전을 치우지 못했어' (New-Why '${w('stalePrev')}') }
    }
    if (-not (Add-MoveMark 'swap:old-moving')) { Stop-Held '이동 기록을 쓰지 못해 아무것도 옮기지 않았어' (New-Why '${w('moveLogNothing')}') }
    Write-Log "이동 전: $Install -> $PrevPath"
    if (-not (Move-Folder $Install $PrevPath)) {
      if (${ps.when('helperStale', 'Test-Exists $Stale', 'Test-Exists $PrevPath')}) { [void](Move-Folder $Stale $PrevPath) }
      Stop-Held '설치 폴더를 이전 버전 자리로 옮기지 못했어' (New-Why '${w('installToPrev')}')
    }
    Write-Log "이동 후: 설치본이 $PrevPath 에 있음"
    if ($env:LAIR_UPDATE_HELPER_DIE_AT -eq 'after-old-move') { Write-Log '시험 전용: 여기서 끊김'; exit 137 }
    if (-not (Add-MoveMark 'swap:old-moved')) {
      # Recording failed before the next move. Restore the previous version and hold.
      if (Move-Folder $PrevPath $Install) { Stop-Held '이동 기록을 쓰지 못해 이전 버전을 제자리로 돌렸어' (New-Why '${w('moveLogRestored')}') }
      Stop-Stuck "이동 기록을 쓰지 못했고 이전 버전도 제자리로 돌리지 못했어(이전 버전 위치 $PrevPath)" (New-Why '${w('moveLogNoRestore')}' @{ a = [string]$PrevPath })
    }
    if (-not (Add-MoveMark 'swap:new-moving')) {
      if (Move-Folder $PrevPath $Install) { Stop-Held '이동 기록을 쓰지 못해 이전 버전을 제자리로 돌렸어' (New-Why '${w('moveLogRestored')}') }
      Stop-Stuck "이동 기록을 쓰지 못했고 이전 버전도 제자리로 돌리지 못했어(이전 버전 위치 $PrevPath)" (New-Why '${w('moveLogNoRestore')}' @{ a = [string]$PrevPath })
    }
    Write-Log "이동 전: $Staged -> $Install"
    if (-not (Move-Folder $Staged $Install)) {
      Write-Log '새 앱을 설치 자리로 옮기지 못해 이전 버전을 되돌려'
      if (Move-Folder $PrevPath $Install) { Stop-Held '새 앱을 설치 자리로 옮기지 못했어' (New-Why '${w('newToInstall')}') }
      Stop-Stuck "교체 도중 실패했고 이전 버전도 되돌리지 못했어(이전 버전 위치 $PrevPath)" (New-Why '${w('swapFailedNoRestore')}' @{ a = [string]$PrevPath })
    }
    Write-Log "이동 후: 새 앱이 $Install 에 있음"
    [void](Add-MoveMark 'swap:new-moved')
    # Delete the older backup only after installing the new version to avoid lengthy deletion while the install path is empty.
    if (Test-Exists $Stale) { [void](Remove-Folder $Stale) }
    if (-not (Set-Stage 'swapped')) { Invoke-Rollback '교체 뒤 단계를 기록하지 못했어' ${helperLimit.rollback} $false (New-Why '${w('stageSwapped')}') }
    $resume = 'launch'
  }

  # ---- (4) Commit launched before starting the new app so it recognizes a trial launch.
  if ($resume -eq 'launch') {
    # If the executable name changes, update shortcuts, uninstall entries, the lair:// handler and startup entries before launch.
    # Return immediately for identical executable names. Skip on resume if reg:applied exists.
    $registrationFail = Update-Registrations
    if ($registrationFail) { Invoke-Rollback "바깥 등록을 새 실행 파일로 바꾸지 못했어($registrationFail)" ${helperLimit.rollback} $false (New-Why '${w('registrationsFailed')}' @{ a = [string]$registrationFail }) }
    if (-not (Set-Stage 'launched')) { Invoke-Rollback '켜기 전에 단계를 기록하지 못했어' ${helperLimit.rollback} $false (New-Why '${w('stageLaunch')}') }
    # Skip launch if a user launch during swapped already produced a health or failure marker. Avoid restarting a failed app.
    if (${ps.when('helperReady', 'Test-Health', 'Test-FileExists $FailFile')}) { Write-Log '새 앱이 이미 건강·실패 표시를 남겨 켜지 않아' }
    elseif (Start-App) { [void](Add-MoveMark 'launch:done') } else { Write-Log '새 앱 켜기 명령이 실패했어(프로세스 관찰로 이어 판단)' }
  } elseif (${ps.when('helperRetryLaunch', "$resume -eq 'health'", "Test-MoveMark 'launch:done'", 'Test-Health', 'Test-FileExists $FailFile')}) {
    # Interruption may follow launched but precede startup. Launch only if the process check finds no instance.
    if (Start-App) { [void](Add-MoveMark 'launch:done') } else { Write-Log '새 앱 켜기 명령이 실패했어(프로세스 관찰로 이어 판단)' }
  }

  if ($resume -ne 'done') {
    # ---- (5) Check health.
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $seen = $false
    while ($clock.Elapsed.TotalSeconds -lt $HealthTimeout) {
      ${ps.choose('helperWatch', ['Test-FileExists $FailFile', 'Test-Health', 'Test-AppRunning', '$seen', '$clock.Elapsed.TotalSeconds -ge $StartGrace'], [
        '',
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `Invoke-RollbackFailed '새 앱이 실패를 알렸어' '${w('reported')}' '${w('reportedDetail')}' $FailExitWait`,
        `break`,
        `$seen = $true`,
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `Invoke-Rollback '새 앱이 건강 표시 전에 끝났어' ${helperLimit.rollback} $false (New-Why '${w('endBeforeHealth')}')`,
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `Invoke-Rollback '새 앱 프로세스가 뜨지 않았어' ${helperLimit.rollback} $false (New-Why '${w('notStarted')}')`,
      ])}
      Start-Sleep -Seconds 2
    }

    ${ps.choose('helperTimeout', ['Test-Health', 'Test-AppRunning'], [
      '',
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `Write-Log '건강 표시는 없지만 새 앱이 살아 있어 죽이지 않고 끝내'; Complete-Job 'unknown' "건강 표시를 $HealthTimeout 초 안에 보지 못했지만 새 앱은 켜져 있어" $false (New-Why '${w('healthMissed')}' @{ a = [string]$HealthTimeout })`,
      /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `Invoke-Rollback '건강 표시 없이 새 앱이 끝났어' ${helperLimit.rollback} $false (New-Why '${w('endNoHealth')}')`,
    ])}
    Write-Log "건강 표시 확인, $Observe 초 관찰"
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt $Observe) {
      # Even after health confirmation, roll back on reported failure. Wait for the new app to exit on its own.
      ${ps.choose('helperObserve', ['Test-FileExists $FailFile', 'Test-Health'], [
        '',
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `Invoke-RollbackFailed '관찰 중 새 앱이 실패를 알렸어' '${w('obsReported')}' '${w('obsReportedDetail')}' $FailExitWait`,
        /* i18n-keep: Legacy helper reasons and diagnostic logs. */ `Invoke-Rollback '관찰 중 새 앱이 끝났어' ${helperLimit.rollback} $false (New-Why '${w('obsEnded')}')`,
      ])}
      Start-Sleep -Seconds 1
    }
    if (Test-FileExists $FailFile) { Invoke-Rollback '관찰 끝에 새 앱이 실패 표시를 남겼어' $FailExitWait $true (New-Why '${w('obsMark')}') }
  }

  [void](Set-Stage 'healthy')
  # Remove staging leftovers and the downloaded ZIP. Keep .lair-previous for manual rollback.
  if (${ps.when('helperCleanup', '$Staging', "(Split-Path -Leaf $Staging) -like '.lair-update-*'")}) { [void](Remove-Folder $Staging) }
  try { if (${ps.when('helperCleanZip', '$Zip', 'Test-FileExists $Zip')}) { Remove-Item -LiteralPath $Zip -Force } } catch { Write-Log '받은 ZIP 을 지우지 못했어' }
  # After confirmed success replace the uninstaller even for unchanged executable names. Never roll back or change updated on failure.
  Install-NewUninstaller
  Complete-Job 'updated' '' $false $null
} catch {
  Write-Log "예상 못 한 예외: $($_.Exception.Message)"
  exit 1
} finally {
  # On every exit remove the lock only for our PID and release the claim handle, leaving its file in place.
  Remove-OwnLock
  if ($null -ne $script:Claim) { try { $script:Claim.Dispose() } catch { } }
}
`;
  return SCRIPT;
}
