# Runs inside the test VM (as its signed-in user's account): builds probe.cs with the .NET Framework compiler,
# runs it in the interactive session through a scheduled task and prints its result.
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$dir = 'C:\cu\probe'
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $csc /nologo /target:winexe /platform:x64 /out:$dir\probe.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll $dir\windows.cs
if ($LASTEXITCODE -ne 0) { throw 'compile failed' }
Remove-Item "$dir\result.json" -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute "$dir\probe.exe" -WorkingDirectory $dir
$principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$env:USERNAME" -LogonType Interactive
Register-ScheduledTask -TaskName 'lair-cu-probe' -Action $action -Principal $principal -Force | Out-Null
try {
  Start-ScheduledTask -TaskName 'lair-cu-probe'
  $end = (Get-Date).AddMinutes(5)
  while (-not (Test-Path "$dir\result.json")) { if ((Get-Date) -gt $end) { throw 'no result in 5 minutes' }; Start-Sleep -Seconds 2 }
  Start-Sleep -Milliseconds 500
  Get-Content "$dir\result.json" -Raw
} finally {
  Unregister-ScheduledTask -TaskName 'lair-cu-probe' -Confirm:$false
}
