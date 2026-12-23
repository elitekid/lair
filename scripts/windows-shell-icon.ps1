# Update Windows shortcut icons for this release. Both the installer and the verified new version during in-app updates call this script.
# Packaging places this script and Lair-<hash>.ico (named by icon content) in app\resources\app\shell\.
# Windows caches Start menu and pinned or running taskbar icons by path, so shortcuts to Lair.exe can retain the previous icon.
# Changing the icon changes the filename and cache key. Update only shortcuts targeting this Lair.exe and preserve other properties.
$ErrorActionPreference = 'Stop'
$exe = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\Lair.exe'))
$icons = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'Lair-*.ico')
if ($icons.Count -ne 1) { throw 'SHELL_ICON_MISSING' }
$icon = $icons[0].FullName + ',0'
$shell = Add-Type -PassThru -Namespace LairShellIcon -Name Shell -MemberDefinition '[DllImport("shell32.dll", EntryPoint = "SHChangeNotify", CharSet = CharSet.Unicode)] public static extern void Item(int id, uint flags, string item, IntPtr unused); [DllImport("shell32.dll", EntryPoint = "SHChangeNotify")] public static extern void All(int id, uint flags, IntPtr first, IntPtr second);'
$links = @((Join-Path ([Environment]::GetFolderPath('Programs')) 'Lair.lnk'), (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Lair.lnk'))
$pinned = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
if (Test-Path -LiteralPath $pinned) { $links += @(Get-ChildItem -LiteralPath $pinned -Filter '*.lnk' | ForEach-Object { $_.FullName }) }
$wsh = New-Object -ComObject WScript.Shell
$changed = $false
foreach ($path in $links) {
  if (-not (Test-Path -LiteralPath $path)) { continue }
  $link = $wsh.CreateShortcut($path)
  if ($link.TargetPath -ine $exe -or $link.IconLocation -ieq $icon) { continue }
  $link.IconLocation = $icon
  $link.Save()
  $changed = $true
  # SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSH
  $shell::Item(0x2000, 0x1005, $path, [IntPtr]::Zero)
}
# SHCNE_ASSOCCHANGED, SHCNF_IDLIST | SHCNF_FLUSH
$shell::All(0x08000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)
# In VM tests, Start's Recommended section kept stale icons after these notifications. Restart this session's Start menu only after shortcut changes.
# Windows relaunches it immediately, leaving Explorer and the taskbar running.
if ($changed) {
  $session = (Get-Process -Id $PID).SessionId
  Get-Process -Name StartMenuExperienceHost -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session } | Stop-Process -Force -ErrorAction SilentlyContinue
}
