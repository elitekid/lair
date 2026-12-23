# Rebuild the Windows x64 whisper.cpp Node CPU addon (@fugood/whisper.node 1.1.3) with the compute window patch
# and AVX2, then replace vendor/whisper/win32-x64/index.node.
# Requires git, Node, npm and VS 2022 C++ build tools with CMake. Run powershell -ExecutionPolicy Bypass -File scripts\build-whisper-windows.ps1
# The npm CPU build uses a cross-compilation toolchain that disables AVX and AVX2 in ggml (55 s per chunk). Enable AVX2, FMA, F16C and BMI2.
# This addon crashes without AVX2. Dictation still works with a supported GPU because the app prefers Vulkan.
# Disable OpenMP because Windows lacks the MSVC OpenMP runtime (vcomp140.dll) by default. Bundle the C runtime as upstream does (cmake-js default).
$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
$patch = Join-Path $root 'vendor\whisper\whisper-node-audio-ctx.patch'
$target = Join-Path $root 'vendor\whisper\win32-x64\index.node'
# Errors (__FILE__) embed the build path. Use a fixed directory under C:\ instead of C:\Users\<name>\AppData\Local\Temp
# to keep usernames out of the binary and make the build path reproducible.
$work = 'C:\whisper-node-build'
if (Test-Path $work) {
  # Delete only a directory left by this script (a whisper.node clone).
  if (-not (Test-Path "$work\src\.git")) { throw "$work 가 이미 있고 이 스크립트의 빌드 폴더가 아니다. 옮기거나 지운 뒤 다시 실행한다." }
  Remove-Item -Recurse -Force $work
}
function Check([string]$step) { if ($LASTEXITCODE -ne 0) { throw "$step 실패(종료 코드 $LASTEXITCODE)" } }
try {
  git -c core.autocrlf=false clone --quiet --depth 1 --branch 1.1.3 --recurse-submodules --shallow-submodules `
    https://github.com/mybigday/whisper.node.git "$work\src"; Check 'clone'
  Set-Location "$work\src"
  git apply $patch; Check 'patch'
  npm install --ignore-scripts --no-audit --no-fund; Check 'npm install'
  $vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * `
    -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  $env:PATH = "$vs\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin;$env:PATH"
  $env:CMAKE_BUILD_PARALLEL_LEVEL = [Environment]::ProcessorCount
  npx cmake-js rebuild -a x64 --CDGGML_NATIVE=OFF --CDGGML_AVX=ON --CDGGML_AVX2=ON --CDGGML_BMI2=ON --CDGGML_OPENMP=OFF; Check 'build'
  New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
  Copy-Item build\Release\index.node $target -Force
  (Get-FileHash $target -Algorithm SHA256).Hash.ToLower()
} finally {
  Set-Location $root
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
