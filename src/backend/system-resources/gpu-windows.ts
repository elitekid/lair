// Read vendor-independent Windows GPU performance counters via CIM classes in one PowerShell invocation.
// CIM class and property names are locale-independent. Localized Get-Counter names fail on Korean and German Windows.
// - Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine: Name "pid_<pid>_luid_0x<hi>_0x<lo>_phys_<n>_eng_<n>_engtype_<type>", UtilizationPercentage
// - ..._GPUAdapterMemory: Name "luid_0x<hi>_0x<lo>_phys_<n>", DedicatedUsage (bytes)
// - ..._GPUProcessMemory: Name "pid_<pid>_luid_..._phys_<n>", DedicatedUsage (bytes)
// - Read adapter name, vendor and dedicated memory capacity from AdapterLuid, VendorId, DedicatedVideoMemory and Description under HKLM\SOFTWARE\Microsoft\DirectX\<GUID>.
// On failure return empty data (gpuKnown false) and wait 30 seconds before relaunching PowerShell. Reuse successful results for 4 seconds.
// Output one record per line: "E;<engine Name>;<utilization>", "M;<adapter memory Name>;<dedicated usage>", "P;<process memory Name>;<dedicated usage>", "D;<AdapterLuid (signed 64-bit)>;<VendorId>;<DedicatedVideoMemory>;<Description>".
// Integer strings keep all numeric output locale-independent.
const SCRIPT = [
  "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop | ForEach-Object { 'E;' + $_.Name + ';' + [int64]$_.UtilizationPercentage }",
  "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue | ForEach-Object { 'M;' + $_.Name + ';' + [int64]$_.DedicatedUsage }",
  "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction SilentlyContinue | ForEach-Object { 'P;' + $_.Name + ';' + [int64]$_.DedicatedUsage }",
].join('; ');
const INVENTORY_SCRIPT = "Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\DirectX' -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue; if ($p -and $null -ne $p.AdapterLuid) { 'D;' + [int64]$p.AdapterLuid + ';' + [int64]$p.VendorId + ';' + [int64]$p.DedicatedVideoMemory + ';' + $p.Description } }";

export const WINDOWS_GPU_SCRIPTS = [SCRIPT, INVENTORY_SCRIPT];
