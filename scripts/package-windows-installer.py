#!/usr/bin/env python3
"""Wrap an existing Windows x64 or ARM64 package in a per-user NSIS installer EXE. Build, sign and publish the app separately."""

import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile


def packaging_module():
    # Keep the system PowerShell path in the shared Windows packaging module (package-windows-preview.py).
    spec = importlib.util.spec_from_file_location("windows_packaging", Path(__file__).with_name("package-windows-preview.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def nsis_string(value):
    if any(ord(char) < 32 for char in value):
        raise ValueError("NSIS 설정에 제어 문자를 넣을 수 없어.")
    # Prevent NSIS from interpreting user input as variables or preprocessor directives.
    return value.replace("$", "$$").replace('"', '$\\"')


def extract_zip(source, target):
    with zipfile.ZipFile(source) as archive:
        seen = set()
        for entry in archive.infolist():
            parts = PurePosixPath(entry.filename).parts
            mode = entry.external_attr >> 16
            if (not parts or entry.filename.startswith("/") or any(
                    part in (".", "..") or part.endswith((".", " ")) or
                    re.search(r'[\x00-\x1f\\:"<>|?*]', part) for part in parts)
                    or stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR)):
                raise ValueError(f"ZIP 경로나 파일 종류가 안전하지 않아: {entry.filename!r}")
            key = "/".join(parts).casefold()
            if key in seen:
                raise ValueError(f"ZIP 경로가 중복돼: {entry.filename}")
            seen.add(key)
        archive.extractall(target)


def payload_root(source):
    candidates = [source] if (source / "Lair.exe").is_file() else [
        child for child in source.iterdir() if child.is_dir() and (child / "Lair.exe").is_file()]
    if len(candidates) != 1:
        raise ValueError("Lair.exe가 있는 실행 폴더 하나가 필요해.")
    root = candidates[0]
    for path in [root, *root.rglob("*")]:
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError(f"실행 폴더에 링크나 특수 파일이 있어: {path}")
    pack = packaging_module()
    arch = pack.pe_arch(root / "Lair.exe")
    pack.check_natives(root / "resources/app", f"win32-{arch}")
    package = json.loads((root / "resources/app/package.json").read_text(encoding="utf-8"))
    version = package.get("version", "")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?", version):
        raise ValueError("입력 꾸러미의 앱 버전이 올바르지 않아.")
    return root, version, arch


def build(args):
    source = args.input.resolve(strict=True)
    output = args.output_dir.resolve()
    if source.is_dir() and output.is_relative_to(source):
        raise ValueError("출력 폴더를 입력 실행 폴더 안에 둘 수 없어.")
    publisher = args.publisher.strip()
    if not publisher:
        raise ValueError("게시자 표시 이름을 명시해 줘.")
    nsis_string(publisher)
    signer = args.uninstaller_sign_command
    if signer and ("%1" not in signer or "'" in signer or any(ord(char) < 32 for char in signer)):
        raise ValueError("제거기 서명 명령에는 %1 파일 자리표시자가 필요하고 작은따옴표·제어 문자는 쓸 수 없어.")
    compiler = None if args.prepare_only else find_makensis(args.makensis)
    with tempfile.TemporaryDirectory(prefix="lair-installer-") as temporary:
        unpacked = Path(temporary).resolve()
        if source.is_file():
            extract_zip(source, unpacked)
        else:
            unpacked = source
        root, version, arch = payload_root(unpacked)
        output.mkdir(parents=True, exist_ok=False)
        shutil.copytree(root, output / "payload")
    # Limit the install path so all files fit within Windows limits (259 characters for files, 247 for directories).
    entries = list((output / "payload").rglob("*"))
    longest_file = max(len(path.relative_to(output / "payload").as_posix()) for path in entries if path.is_file())
    longest_dir = max(len(path.relative_to(output / "payload").as_posix()) for path in entries if path.is_dir())
    max_instdir = min(259 - longest_file, 247 - longest_dir) - len("\\app\\")
    installer = output / f"Lair-{version}-win32-{arch}-setup.exe"
    common_defines = write_nsis_inputs(output)
    defines = {
        **common_defines, "MAX_INSTDIR_LENGTH": str(max_instdir),
        "OUTPUT": installer.name, "PAYLOAD": "payload", "APP_VERSION": version, "PUBLISHER": publisher,
    }
    lines = [f'!define {key} "{nsis_string(value)}"' for key, value in defines.items()]
    if arch == "arm64":
        lines.append("!define LAIR_ARM64")
    if signer:
        lines.append(f'!define UNINSTALLER_SIGN_COMMAND "{nsis_string(signer)}"')
    lines.append('!include "windows-installer.nsi"')
    script = output / "setup.nsi"
    script.write_text("\n".join(lines) + "\n", encoding="utf-8-sig")
    if compiler:
        run_makensis(compiler, script)
    result = {
        "stage": "prepared" if args.prepare_only else "compiled-awaiting-signature",
        "script": str(script), "installer": str(installer), "version": version,
        "payloadSignature": "not-verified", "installerSignature": "not-verified",
        "uninstallerSigningCommandProvided": bool(signer),
        # This is the default. The installer records the chosen path in the InstallLocation registry value.
        "defaultInstallRoot": r"%LOCALAPPDATA%\Programs\Lair", "installRootSelectable": True,
        "updateTarget": r"<InstallLocation>\app", "uninstaller": r"<InstallLocation>\Uninstall.exe",
        "next": "앱 서명은 포장 전에, 제거기 서명은 NSIS 생성 중, 설치 EXE 서명·검증은 생성 후에 한다. 마지막에 finalize로 최종 바이트 해시를 만든다.",
    }
    (output / "installer-build.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return result


def run_makensis(compiler, script, *, creationflags=0):
    if os.name == "nt":
        subprocess.run([compiler, "/P2", str(script)], cwd=script.parent, check=True,
                       creationflags=creationflags | subprocess.NORMAL_PRIORITY_CLASS)
    else:
        subprocess.run([compiler, str(script)], cwd=script.parent, check=True)


def find_makensis(name):
    # Locate makensis the same way for installer EXEs and update package uninstallers.
    found = shutil.which(name)
    if not found:
        raise ValueError("makensis가 없어. NSIS 3을 준비하거나 --prepare-only로 입력만 생성해 줘.")
    return str(Path(found).resolve())


# Query status only. Block installation on permission or query errors with a distinct exit code.
# Return 0 for idle, 10 for a running app, 11 for the updater (powershell running %LOCALAPPDATA%\Lair Updates\...\helper-<job>.ps1), or 20 for query failure.
# Check the updater first so 11 takes priority even when the app is running. It may be moving the app folder,
# so StopRunningApp launches the binary to request shutdown only for code 10.
# Check both Lair and LairPreview to cover 0.4.x installations.
PROCESS_PROBE = ("try { if (Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" -ErrorAction Stop | "
                 "Where-Object CommandLine -match 'Lair Updates.*helper-') { exit 11 }; "
                 "if (Get-Process -ErrorAction Stop | Where-Object ProcessName -match '^Lair(Preview)?$') { exit 10 }; exit 0 } catch { exit 20 }")
# Pass the shortcut path and expected target via the environment to keep them out of PowerShell syntax.
# Return 10 for this installation, 11 for another target, 12 for a missing shortcut or 20 for query failure.
# Treat 0.4.x shortcuts to app\LairPreview.exe as ours so the installer can update their target.
SHORTCUT_PROBE = (
    "try { $p = $env:LAIR_SHORTCUT_FILE; "
    "if (-not (Test-Path -LiteralPath $p)) { exit 12 }; "
    "$t = (New-Object -ComObject WScript.Shell).CreateShortcut($p).TargetPath; "
    "if (($t -replace 'LairPreview\\.exe$','Lair.exe') -ieq $env:LAIR_SHORTCUT_EXPECTED) { exit 10 }; exit 11 } catch { exit 20 }"
)
# Check the install path using environment variables LAIR_DIR and LAIR_MODE (install|uninstall).
# Allow in-place upgrades over an intact installation (Uninstall.exe and either app\Lair.exe or app\LairPreview.exe).
# Codes are 0 valid, 10 missing Uninstall.exe or app, 20 invalid or protected path, 21 reparse point, 22 unrelated files or missing marker, 23 unwritable, 24 query failure.
DIR_PROBE = r"""$ErrorActionPreference='Stop'
try{
$p=$env:LAIR_DIR;$m=$env:LAIR_MODE
if($p -notmatch '^[A-Za-z]:\\[^\\]' -or $p -match '[<>"|?*]|\\\\|\\$|(^|\\)\.\.?(\\|$)|[. ]\\|[. ]$'){exit 20}
$f=[IO.Path]::GetFullPath($p);if($f -ne $p){exit 20}
foreach($x in @($env:SystemRoot,$env:ProgramFiles,$env:ProgramW6432,${env:ProgramFiles(x86)},$env:ProgramData,$env:USERPROFILE,$env:LOCALAPPDATA,$env:APPDATA,"$env:LOCALAPPDATA\Programs",[Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('MyDocuments'))){if($x){$x=$x.TrimEnd('\');if($f -ieq $x -or $x.StartsWith($f+'\',[StringComparison]::OrdinalIgnoreCase)){exit 20}}}
$e=$null
for($d=$f;$d;$d=([IO.Directory]::GetParent($d)).FullName){if(Test-Path -LiteralPath $d){$i=Get-Item -LiteralPath $d -Force;if($i.Attributes -band 1024){exit 21};if(-not $i.PSIsContainer){exit 22};if(-not $e){$e=$d}}}
if(-not $e){exit 23}
$n=(Test-Path -LiteralPath "$f\app\Lair.exe") -or (Test-Path -LiteralPath "$f\app\LairPreview.exe")
if($m -eq 'uninstall'){
if(-not((Test-Path -LiteralPath "$f\Uninstall.exe") -and $n)){exit 22}
$r=@(Get-ChildItem -LiteralPath $f -Force|Where-Object{$_.Name -match '^\.lair-(previous$|install-old$|(update|failed)-.{36}$)'})
if(@(Get-Item -LiteralPath "$f\app" -Force;Get-ChildItem -LiteralPath "$f\app" -Recurse -Force;$r;$r|Where-Object{$_.PSIsContainer}|ForEach-Object{Get-ChildItem -LiteralPath $_.FullName -Recurse -Force})|Where-Object{$_.Attributes -band 1024}){exit 21}
exit 0}
if($e -eq $f){
$u=Test-Path -LiteralPath "$f\Uninstall.exe";$a=Test-Path -LiteralPath "$f\app"
if($u -or $a){
if(-not($u -and $n)){exit 10}
if(@(Get-Item -LiteralPath "$f\app" -Force;Get-ChildItem -LiteralPath "$f\app" -Recurse -Force)|Where-Object{$_.Attributes -band 1024}){exit 21}
}elseif(@(Get-ChildItem -LiteralPath $f -Force|Where-Object{$_.Name -notmatch '^\.lair-(previous|install-old|update-|failed-)'}).Count){exit 22}}
$t=Join-Path $e ('.lair-'+[guid]::NewGuid().ToString('N'))
try{New-Item -ItemType File -Path $t -ErrorAction Stop|Out-Null;Remove-Item -LiteralPath $t -Force}catch{exit 23}
exit 0
}catch{exit 24}"""


# Silent uninstall only, with LAIR_DIR and LAIR_MODE (check|stop). Extension hosts are identified as in the update helper:
# an executable under this install's app folder whose first argument is its host program. Codes are 0 only such hosts
# (or nothing) remain, 10 another Lair process is running, 20 query or stop failure. "stop" ends those hosts only when 0.
BRIDGE_HOSTS_PROBE = r"""$ErrorActionPreference='Stop'
try{
$a=$env:LAIR_DIR+'\app\'
$s=[regex]::Escape($a+'resources\app\dist\desktop\browser-bridge-host.cjs')
$r='^\s*(?:"[^"]*"|[^\s"]+)\s+(?:"'+$s+'"|'+$s+')(?:\s|$)'
$all=@(Get-CimInstance Win32_Process -Filter "Name='Lair.exe' OR Name='LairPreview.exe'")
$h=@($all|Where-Object{$_.ExecutablePath -and $_.ExecutablePath.StartsWith($a,[StringComparison]::OrdinalIgnoreCase) -and $_.CommandLine -match $r})
if($all.Count -ne $h.Count){exit 10}
if($env:LAIR_MODE -eq 'stop'){foreach($x in $h){$p=Get-Process -Id $x.ProcessId -ErrorAction SilentlyContinue
if($p){Stop-Process -InputObject $p -Force -ErrorAction SilentlyContinue;if(-not $p.WaitForExit(3000)){exit 20}}}}
exit 0
}catch{exit 20}"""


def write_nsis_inputs(output):
    """Create windows-installer.nsi inputs (app.ico, logo-*.bmp, path-check.ps1, bridge-hosts.ps1 and an NSI copy) in output and return shared defines.
    Both installer EXE packaging (build) and update uninstaller creation (finalize-windows-update.py) use these inputs."""
    # Base64-encoded UTF-16 expands by about 2.67x. Limit the source to 330 characters to fit the NSIS limit of 1024.
    if len(PROCESS_PROBE) > 330:
        raise ValueError("실행 상태 확인 명령이 NSIS 문자열 한도를 넘어.")
    if len(SHORTCUT_PROBE) > 330:
        raise ValueError("바로 가기 소유 확인 명령이 NSIS 문자열 한도를 넘어.")
    # Copy the app icon into the output directory as a standalone NSIS installer input.
    shutil.copyfile(Path(__file__).resolve().parent.parent / "assets/icon/generated/app.ico", output / "app.ico")
    # The NSI script loads the welcome logo (assets/logo/SOURCE.md) from a relative logo-<DPI>.bmp path.
    for dpi in (96, 120, 144, 168, 192):
        shutil.copyfile(Path(__file__).resolve().parent.parent / f"assets/logo/installer-{dpi}.bmp", output / f"logo-{dpi}.bmp")
    # Include a script file because a long EncodedCommand would exceed the 1024-character NSIS limit.
    (output / "path-check.ps1").write_text(DIR_PROBE + "\n", encoding="utf-8-sig")
    (output / "bridge-hosts.ps1").write_text(BRIDGE_HOSTS_PROBE + "\n", encoding="utf-8-sig")
    template = Path(__file__).with_name("windows-installer.nsi").read_text(encoding="utf-8")
    (output / "windows-installer.nsi").write_text(template, encoding="utf-8-sig")
    return {
        "ICON_FILE": "app.ico", "INSTALL_DIR_CHECK_FILE": "path-check.ps1", "BRIDGE_HOSTS_FILE": "bridge-hosts.ps1",
        "PROCESS_CHECK": base64.b64encode(PROCESS_PROBE.encode("utf-16le")).decode("ascii"),
        "SHORTCUT_OWNED_CHECK": base64.b64encode(SHORTCUT_PROBE.encode("utf-16le")).decode("ascii"),
    }


def build_uninstaller(target, arch, makensis="makensis"):
    """On Windows, compile and run the minimal LAIR_UNINSTALLER_ONLY installer once to write Uninstall.exe to target."""
    if os.name != "nt":
        raise ValueError("제거기 만들기는 Windows에서 실행해 줘.")
    compiler = find_makensis(makensis)
    target = Path(target).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        raise ValueError(f"이미 있는 파일을 덮어쓰지 않아: {target}")
    with tempfile.TemporaryDirectory(prefix="lair-uninstaller-") as temporary:
        work = Path(temporary)
        defines = {**write_nsis_inputs(work), "OUTPUT": "uninstaller-writer.exe"}
        lines = [f'!define {key} "{nsis_string(value)}"' for key, value in defines.items()]
        if arch == "arm64":
            lines.append("!define LAIR_ARM64")
        lines += ["!define LAIR_UNINSTALLER_ONLY", '!include "windows-installer.nsi"']
        script = work / "uninstaller-only.nsi"
        script.write_text("\n".join(lines) + "\n", encoding="utf-8-sig")
        run_makensis(compiler, script, creationflags=subprocess.CREATE_NO_WINDOW)
        result = subprocess.run([str(work / "uninstaller-writer.exe")], cwd=work, timeout=120,
                                env={**os.environ, "LAIR_UNINSTALLER_OUT": str(target)},
                                creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode or not target.is_file():
            raise ValueError(f"제거기를 만들지 못했어(종료 {result.returncode}).")


def finalize(args):
    installer = args.installer.resolve(strict=True)
    if not installer.is_file() or installer.suffix.lower() != ".exe":
        raise ValueError("설치 EXE 파일을 지정해 줘.")
    if os.name != "nt":
        raise ValueError("최종 서명 확인과 해시는 Windows에서 실행해 줘.")
    thumbprint = args.publisher_thumbprint.replace(" ", "").upper()
    if not re.fullmatch(r"[0-9A-F]{40}", thumbprint):
        raise ValueError("허용한 게시자 인증서의 SHA-1 지문 40자리를 지정해 줘.")
    # Pass paths via the environment so PowerShell treats them as data.
    command = "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:LAIR_INSTALLER_FILE; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Thumbprint -ne $env:LAIR_INSTALLER_SIGNER -or $null -eq $s.TimeStamperCertificate) { throw '설치 EXE의 서명, 게시자 또는 타임스탬프 확인 실패' }"
    subprocess.run([packaging_module().system_powershell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
                   env={**os.environ, "LAIR_INSTALLER_FILE": str(installer), "LAIR_INSTALLER_SIGNER": thumbprint},
                   creationflags=subprocess.CREATE_NO_WINDOW, check=True)
    digest = hashlib.sha256()
    with installer.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    sidecar = installer.with_name(installer.name + ".sha256")
    with sidecar.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(f"{digest.hexdigest()}  {installer.name}\n")
    return {"installer": str(installer), "sha256": digest.hexdigest(), "sha256File": str(sidecar),
            "installerSignature": "valid-with-timestamp", "publisherThumbprint": thumbprint,
            "payloadAndUninstallerSignatures": "별도 확인 필요", "installation": "not-tested"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("build", help="기존 폴더/ZIP에서 NSIS 입력과 설치 EXE를 만든다")
    prepare.add_argument("--input", type=Path, required=True)
    prepare.add_argument("--output-dir", type=Path, required=True, help="아직 없는 새 출력 폴더")
    prepare.add_argument("--publisher", required=True, help="확정된 게시자 표시 이름(서명 신원 검증과 별개)")
    prepare.add_argument("--prepare-only", action="store_true", help="NSIS 입력만 생성하며 EXE·서명·해시는 만들지 않는다")
    prepare.add_argument("--makensis", default="makensis")
    prepare.add_argument("--uninstaller-sign-command", help='NSIS !uninstfinalize 명령. 예: signtool sign ... "%%1". 생략하면 제거기는 미서명')
    finish = commands.add_parser("finalize", help="서명된 설치 EXE의 게시자·타임스탬프 확인 뒤 SHA-256 생성")
    finish.add_argument("--installer", type=Path, required=True)
    finish.add_argument("--publisher-thumbprint", required=True)
    args = parser.parse_args()
    print(json.dumps(build(args) if args.command == "build" else finalize(args), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        print(f"Windows 설치 포장을 중단했어: {error}", file=sys.stderr)
        sys.exit(1)
